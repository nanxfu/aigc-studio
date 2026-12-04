"""Isolated LTX-2.5 cloud benchmark worker; no product runtime changes.

Runs inside the pinned Salad ComfyUI image on Vast or Salad. The control server
reports initialization separately from inference and never exposes credentials.
"""
import base64
import asyncio
import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path('/opt/ComfyUI')
WORK = Path('/tmp/ltx25-bench')
WORK.mkdir(exist_ok=True)
TOKEN = os.environ['LTX_BENCH_TOKEN']
STATE = {'phase': 'starting', 'started_at': time.time(), 'stages': [], 'downloads': []}
JOBS = {}
LOG = WORK / 'prepare.log'
REV = 'ac3c540c6025903784336e99b2dc179385c4c3b7'
TE_REV = '108a952406e7eaf38761f13652f5700d69f05138'
ASSETS = [
    ('distilled/ltx-2.5-22b-distilled-UD-Q4_K_XL.gguf', 'diffusion_models', 14000234880, '55442750eb0013d94fffaa4dadb577c5f4dc07107ec04389d41444f6e517d980'),
    ('vae/ltx-2.5-video-vae-conv-bf16.safetensors', 'vae', 1452269922, '685b06ee3d9b2039647698fc4ea33175112462fc374e2777312c907897dfce8d'),
    ('vae/ltx-2.5-audio-vae-bf16.safetensors', 'vae', 364866540, 'c52733d37f6a7fb7949c3dc0fb468c6cb2169e4d836983a73babb9f0d54837a5'),
    ('latent_upscale_models/ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0.safetensors', 'latent_upscale_models', 995778752, 'eb5a71fe4068ee87ccdb1c3aa635e547ca76bd2d30ae20ae889f2c325c0677e8'),
]


def stage(name, function):
    STATE['phase'] = name
    start = time.monotonic()
    result = function()
    STATE['stages'].append({'name': name, 'seconds': round(time.monotonic() - start, 3)})
    return result


def command(args, cwd=ROOT):
    with LOG.open('a') as log:
        subprocess.run(args, cwd=cwd, stdout=log, stderr=log, check=True, timeout=600)


def download(url, target, expected_size, expected_hash):
    target.parent.mkdir(parents=True, exist_ok=True)
    item = {'file': target.name, 'bytes': expected_size, 'cached': target.exists()}
    start = time.monotonic()
    if not target.exists():
        part = target.with_suffix(target.suffix + '.part')
        sha = hashlib.sha256()
        workers = max(1, min(8, int(os.environ.get('LTX_DOWNLOAD_WORKERS', '1'))))
        if workers > 1:
            download_ranges(url, part, expected_size, target.name, workers)
            with part.open('rb') as stream:
                for chunk in iter(lambda: stream.read(8 * 1024 * 1024), b''):
                    sha.update(chunk)
        else:
            with urllib.request.urlopen(url, timeout=120) as response, part.open('wb') as stream:
                while True:
                    chunk = response.read(8 * 1024 * 1024)
                    if not chunk:
                        break
                    stream.write(chunk)
                    sha.update(chunk)
                    STATE['download_progress'] = {'file': target.name, 'received': stream.tell(), 'total': expected_size}
        if part.stat().st_size != expected_size or sha.hexdigest() != expected_hash:
            raise ValueError(f'Download checksum/size mismatch: {target.name}')
        part.replace(target)
    item['seconds'] = round(time.monotonic() - start, 3)
    STATE['downloads'].append(item)


def download_ranges(url, part, expected_size, name, workers):
    """Bounded parallel HTTP ranges, with strict range and final SHA checks.

    A bitmap permits retrying a failed process without re-downloading completed
    blocks. Each block retries at most twice. No second full copy is created.
    """
    block_size = 64 * 1024 * 1024
    spans = [(a, min(expected_size - 1, a + block_size - 1))
             for a in range(0, expected_size, block_size)]
    bitmap = part.with_suffix(part.suffix + '.json')
    done = set()
    if part.exists() and bitmap.exists():
        saved = json.loads(bitmap.read_text())
        if saved.get('url') == url and saved.get('size') == expected_size:
            done.update(saved.get('done', []))
    fd = os.open(str(part), os.O_CREAT | os.O_RDWR | getattr(os, 'O_BINARY', 0), 0o600)
    os.ftruncate(fd, expected_size)
    lock = threading.Lock()
    received = sum(b - a + 1 for a, b in spans if a in done)

    def fetch(span):
        nonlocal received
        a, b = span
        if a in done:
            return
        for attempt in range(3):
            try:
                request = urllib.request.Request(url + '?download=true&range=' + str(a),
                                                 headers={'Range': f'bytes={a}-{b}'})
                with urllib.request.urlopen(request, timeout=90) as response:
                    if response.status != 206 or response.headers.get('Content-Range') != f'bytes {a}-{b}/{expected_size}':
                        raise ValueError('Server did not honor requested byte range')
                    pos = a
                    while True:
                        chunk = response.read(4 * 1024 * 1024)
                        if not chunk:
                            break
                        if pos + len(chunk) > b + 1:
                            raise ValueError('Range response exceeded requested length')
                        if hasattr(os, 'pwrite'):
                            os.pwrite(fd, chunk, pos)
                        else:
                            with lock:
                                os.lseek(fd, pos, os.SEEK_SET)
                                os.write(fd, chunk)
                        pos += len(chunk)
                    if pos != b + 1:
                        raise ValueError('Truncated range response')
                with lock:
                    done.add(a)
                    received += b - a + 1
                    bitmap.write_text(json.dumps({'url': url, 'size': expected_size, 'done': sorted(done)}))
                    STATE['download_progress'] = {'file': name, 'received': received, 'total': expected_size, 'workers': workers}
                return
            except Exception:
                if attempt == 2:
                    raise
                time.sleep(1 + attempt)
    try:
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            list(pool.map(fetch, spans))
    finally:
        os.close(fd)
    bitmap.unlink(missing_ok=True)


def local(path, data=None):
    request = urllib.request.Request('http://127.0.0.1:8188' + path,
                                     data=None if data is None else json.dumps(data).encode(),
                                     headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response)


def prepare():
    try:
        def source():
            command(['git', 'fetch', '--depth', '1', 'origin', '8211077f111dec73ff98be20e77e88b928072f1b'])
            command(['git', 'checkout', '--detach', '8211077f111dec73ff98be20e77e88b928072f1b'])
            gguf = ROOT / 'custom_nodes/ComfyUI-GGUF'
            if not gguf.exists():
                command(['git', 'clone', '--depth', '1', 'https://github.com/city96/ComfyUI-GGUF.git', str(gguf)])
            command(['git', 'fetch', '--depth', '1', 'origin', '6ea2651e7df66d7585f6ffee804b20e92fb38b8a'], gguf)
            command(['git', 'checkout', '--detach', '6ea2651e7df66d7585f6ffee804b20e92fb38b8a'], gguf)
            # Three raw BF16 parameters are consumed directly by LTXAV, outside
            # linear custom ops. Decode these to logical shape at load time.
            loader = gguf / 'loader.py'
            text = loader.read_text()
            anchor = '        # keep track of loaded tensor types'
            patch = '''        if tensor.tensor_type == gguf.GGMLQuantizationType.BF16 and any(sd_key.endswith(x) for x in ("audio_embeddings_connector.learnable_registers", "video_embeddings_connector.learnable_registers", "keyframes_abs_pos_embedding")):
            state_dict[sd_key] = dequantize_tensor(state_dict[sd_key], dtype=torch.float32)

'''
            assert anchor in text
            if patch not in text:
                loader.write_text(text.replace(anchor, patch + anchor))
        stage('source_setup', source)

        def deps():
            pins = WORK / 'torch-pin.txt'
            import importlib.metadata
            pins.write_text('\n'.join(f'{x}=={importlib.metadata.version(x)}' for x in ['torch', 'torchvision', 'torchaudio']))
            installer = [shutil.which('uv'), 'pip', 'install', '--system'] if shutil.which('uv') else [sys.executable, '-m', 'pip', 'install']
            command(installer + ['-c', str(pins), '-r', str(ROOT / 'requirements.txt'), 'gguf==0.19.0'])
        stage('dependency_setup', deps)

        def models():
            for filename, folder, size, sha in ASSETS:
                download(f'https://huggingface.co/unsloth/LTX-2.5-GGUF/resolve/{REV}/{filename}', ROOT / 'models' / folder / Path(filename).name, size, sha)
            if os.environ.get('LTX_PREPARE_TEXT') == '1':
                filename = 'gemma4-12b-ltx25-comfy-w4a8.safetensors'
                download(f'https://huggingface.co/robertbschuette/LTX-2.5-Quantized/resolve/{TE_REV}/{filename}', ROOT / 'models/text_encoders' / filename, 10604342914, 'bdd2d205d795b9692d2beea357dd28f3c530cccadcdf88ce64f5d978e3573a68')
        stage('model_download_verify', models)

        def server():
            out = (WORK / 'comfy.log').open('a')
            args = [sys.executable, '-u', 'main.py', '--listen', '127.0.0.1', '--port', '8188', '--disable-auto-launch', '--preview-method', 'none', '--disable-product-tips', '--disable-all-custom-nodes', '--whitelist-custom-nodes', 'ComfyUI-GGUF']
            process = subprocess.Popen(args, cwd=ROOT, stdout=out, stderr=out)
            STATE['comfy_pid'] = process.pid
            end = time.monotonic() + 180
            while time.monotonic() < end:
                if process.poll() is not None:
                    raise RuntimeError('ComfyUI exited; inspect comfy.log')
                try:
                    STATE['system'] = local('/system_stats')
                    return
                except Exception:
                    time.sleep(2)
            raise TimeoutError('ComfyUI boot deadline')
        stage('comfy_start', server)
        STATE['phase'] = 'ready'
        STATE['ready_at'] = time.time()
    except Exception as error:
        STATE['phase'] = 'error'
        STATE['error'] = f'{type(error).__name__}: {error}'


def run_job(job_id, prompt):
    job = JOBS[job_id]

    async def run():
        import aiohttp
        import psutil
        started = time.monotonic()
        client_id = uuid.uuid4().hex
        job.update(status='running', started_at=time.time(), nodes=[], gpu_peak_mib=0, rss_peak_mib=0)
        async with aiohttp.ClientSession() as session:
            async with session.ws_connect(f'http://127.0.0.1:8188/ws?clientId={client_id}') as ws:
                submitted = local('/prompt', {'prompt': prompt, 'client_id': client_id})
                if not submitted.get('prompt_id'):
                    raise RuntimeError(str(submitted))
                prompt_id = submitted['prompt_id']
                job['prompt_id'] = prompt_id
                current_node, node_started = None, started
                while time.monotonic() - started < 1800:
                    try:
                        proc = psutil.Process(STATE['comfy_pid'])
                        job['rss_peak_mib'] = max(job['rss_peak_mib'], proc.memory_info().rss / 2**20)
                        job['system_available_mib'] = psutil.virtual_memory().available / 2**20
                        cgroup = Path('/sys/fs/cgroup/memory.current')
                        if cgroup.exists():
                            job['cgroup_peak_mib'] = max(job.get('cgroup_peak_mib', 0), int(cgroup.read_text()) / 2**20)
                        smi = subprocess.check_output(['nvidia-smi', '--query-gpu=memory.used', '--format=csv,noheader,nounits'], text=True, timeout=5)
                        job['gpu_peak_mib'] = max(job['gpu_peak_mib'], float(smi.strip().splitlines()[0]))
                    except Exception:
                        pass
                    try:
                        msg = await ws.receive(timeout=1)
                    except asyncio.TimeoutError:
                        continue
                    if msg.type != aiohttp.WSMsgType.TEXT:
                        continue
                    event = json.loads(msg.data)
                    kind, data = event.get('type'), event.get('data', {})
                    if data.get('prompt_id') != prompt_id:
                        continue
                    if kind == 'executing':
                        now = time.monotonic()
                        if current_node is not None:
                            job['nodes'].append({'id': current_node, 'type': prompt[current_node]['class_type'], 'seconds': round(now - node_started, 3)})
                        current_node, node_started = data.get('node'), now
                    if kind == 'execution_error':
                        raise RuntimeError(data.get('exception_message', str(data)))
                    if kind == 'execution_success':
                        break
                else:
                    raise TimeoutError('inference exceeded 30 minutes')
                job['history'] = local('/history/' + prompt_id)
                job['seconds'] = round(time.monotonic() - started, 3)
                job['status'] = 'done'

    try:
        asyncio.run(run())
    except Exception as exc:
        job.update(status='error', error=f'{type(exc).__name__}: {exc}')


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, value, status=200, binary=False):
        body = value if binary else json.dumps(value).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/octet-stream' if binary else 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def authorized(self):
        return self.headers.get('Authorization') == 'Bearer ' + TOKEN

    def do_GET(self):
        parts = urllib.parse.urlsplit(self.path)
        if parts.path == '/healthz':
            return self.reply({'ok': True})
        if not self.authorized():
            return self.reply({'error': 'unauthorized'}, 401)
        if parts.path == '/state':
            return self.reply(STATE)
        if parts.path == '/logs':
            return self.reply({p.name: p.read_text(errors='replace')[-30000:] for p in WORK.glob('*.log')})
        if parts.path == '/jobs':
            return self.reply(JOBS)
        if parts.path in ['/object_info', '/history', '/queue', '/system_stats']:
            return self.reply(local(self.path))
        if parts.path == '/file':
            params = urllib.parse.parse_qs(parts.query)
            filename = params.get('filename', [''])[0]
            path = (ROOT / 'output' / filename).resolve()
            if path.is_relative_to((ROOT / 'output').resolve()) and path.is_file():
                return self.reply(path.read_bytes(), binary=True)
        return self.reply({'error': 'not_found'}, 404)

    def do_POST(self):
        if not self.authorized():
            return self.reply({'error': 'unauthorized'}, 401)
        data = json.loads(self.rfile.read(int(self.headers.get('Content-Length', '0'))))
        if self.path == '/prompt':
            return self.reply(local('/prompt', data))
        if self.path == '/run':
            if STATE['phase'] != 'ready' or any(j.get('status') == 'running' for j in JOBS.values()):
                return self.reply({'error': 'not_ready_or_busy'}, 409)
            job_id = data['job_id']
            if job_id in JOBS:
                return self.reply({'job_id': job_id, 'status': JOBS[job_id]['status']})
            JOBS[job_id] = {'status': 'queued'}
            threading.Thread(target=run_job, args=(job_id, data['prompt']), daemon=True).start()
            return self.reply({'job_id': job_id})
        if self.path == '/embedding':
            name = Path(data['filename']).name
            path = ROOT / 'models/embeddings' / name
            path.parent.mkdir(exist_ok=True, parents=True)
            path.write_bytes(base64.b64decode(data['data']))
            return self.reply({'ok': True, 'bytes': path.stat().st_size})
        return self.reply({'error': 'not_found'}, 404)


class DualStackServer(ThreadingHTTPServer):
    address_family = socket.AF_INET6


threading.Thread(target=prepare, daemon=True).start()
DualStackServer(('::', 8765), Handler).serve_forever()

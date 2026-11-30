"""One-time CPU Lotus-D normal quality reference. Weights stay in the ignored research folder."""
import hashlib
import json
import os
import sys
import time
from pathlib import Path

root = Path(__file__).resolve().parents[2]
out = root / '.tmp/relight-normal-diagnostics-2026-11-29'
sys.path.insert(0, str(out / 'python-deps'))
sys.path.insert(0, str(out / 'lotus-source'))
os.environ.setdefault('HF_HUB_DISABLE_XET', '1')
os.environ.setdefault('HF_HUB_DOWNLOAD_TIMEOUT', '120')
os.environ.setdefault('USE_TF', '0')
import numpy as np
import torch
from PIL import Image
from huggingface_hub import snapshot_download

repo, revision = 'jingheya/lotus-normal-d-v1-1', '1d4d52149432060efabb0827e0a9fe4a0b63e817'
model_dir = out / 'lotus-model'
if '--download-only' in sys.argv:
    print(json.dumps({'phase': 'download', 'repo': repo, 'revision': revision}), flush=True)
    snapshot_download(repo, revision=revision, local_dir=model_dir, allow_patterns=['*.json', '*.txt', 'tokenizer/*', '*.safetensors'], max_workers=3)
    checks = []
    for file in model_dir.rglob('*.safetensors'):
        digest = hashlib.sha256()
        with file.open('rb') as handle:
            for chunk in iter(lambda: handle.read(8 * 1024 * 1024), b''):
                digest.update(chunk)
        checks.append({'file': file.relative_to(model_dir).as_posix(), 'bytes': file.stat().st_size, 'sha256': digest.hexdigest()})
    (out / 'lotus-weights.json').write_text(json.dumps({'repo': repo, 'revision': revision, 'weights': checks}, indent=2))
    print(json.dumps({'phase': 'downloaded', 'weights': checks}), flush=True)
    sys.exit(0)

from pipeline import LotusDPipeline
torch.set_num_threads(8)
torch.set_num_interop_threads(1)
print(json.dumps({'phase': 'loading', 'torch': torch.__version__, 'cpuThreads': 8}), flush=True)
started = time.perf_counter()
pipe = LotusDPipeline.from_pretrained(str(model_dir), torch_dtype=torch.float32, local_files_only=True).to('cpu')
pipe.set_progress_bar_config(disable=True)
report = {'repo': repo, 'revision': revision, 'device': 'CPU', 'dtype': 'float32', 'cpuThreads': 8, 'loadMs': (time.perf_counter() - started) * 1000, 'samples': [], 'scope': 'Slower one-time quality reference. CPU cost does not establish the 1s interactive preview target; original official regression pipeline is used.'}
prepared = json.loads((out / 'prepared.json').read_text())
samples = prepared['fixtures'][:1] if '--portrait-only' in sys.argv else prepared['fixtures']
synthetic = '--synthetic-only' in sys.argv
if synthetic:
    # A matte sphere has an independently known outward normal field.
    width = height = 512
    y, x = np.mgrid[:height, :width].astype(np.float32)
    nx = (x + .5 - width / 2) / 180
    ny = -(y + .5 - height / 2) / 180
    radius = nx * nx + ny * ny
    mask = radius < 1
    nz = np.sqrt(np.maximum(0, 1 - radius))
    ground_truth = np.stack([nx, ny, nz], axis=-1)
    light = np.array([.6, .4, .7], np.float32)
    light /= np.linalg.norm(light)
    diffuse = np.maximum(ground_truth @ light, 0)
    linear = .65 * (.20 + .8 * diffuse)
    rgb = np.full((height, width, 3), .82, np.float32)
    rgb[mask] = (linear[mask] ** (1 / 2.2))[:, None]
    sphere_file = out / 'analytic-sphere.png'
    Image.fromarray((rgb * 255).round().astype(np.uint8)).save(sphere_file)
    ground_truth.astype(np.float32).tofile(out / 'analytic-sphere-gt.f32')
    samples = [{'name': 'analytic-sphere', 'source': str(sphere_file.relative_to(root))}]
for sample in samples:
    for resolution in ([256] if synthetic else [256, 512] if sample['name'] == 'portrait' else [512]):
        torch.manual_seed(12345)
        with Image.open(root / sample['source']) as original:
            rgb = np.asarray(original.convert('RGB')).copy()
        tensor = torch.tensor(rgb, dtype=torch.float32).permute(2, 0, 1).unsqueeze(0) / 127.5 - 1
        task = torch.tensor([[1., 0.]])
        task = torch.cat([torch.sin(task), torch.cos(task)], dim=-1)
        print(json.dumps({'phase': 'inference', 'name': sample['name'], 'resolution': resolution}), flush=True)
        started = time.perf_counter()
        with torch.inference_mode():
            pred = pipe(rgb_in=tensor, prompt='', num_inference_steps=1, timesteps=[999], task_emb=task, processing_res=resolution, match_input_res=False, resample_method='bilinear', output_type='np').images[0]
        elapsed = (time.perf_counter() - started) * 1000
        assert pred.ndim == 3 and pred.shape[-1] == 3 and np.isfinite(pred).all(), pred.shape
        normal = pred * 2 - 1
        normal /= np.maximum(np.linalg.norm(normal, axis=-1, keepdims=True), 1e-8)
        name = f'{sample["name"]}-lotus-{resolution}'
        normal.astype(np.float32).tofile(out / f'{name}.f32')
        Image.fromarray(np.clip((normal + 1) * 127.5, 0, 255).round().astype(np.uint8)).save(out / f'{name}-normal.png')
        row = {'name': sample['name'], 'resolution': resolution, 'width': int(normal.shape[1]), 'height': int(normal.shape[0]), 'file': f'{name}.f32', 'elapsedMs': elapsed, 'negativeZFraction': float((normal[:, :, 2] < 0).mean()), 'sha256': hashlib.sha256((out / f'{name}.f32').read_bytes()).hexdigest()}
        if synthetic:
            channels = [np.asarray(Image.fromarray(ground_truth[:, :, c]).resize((normal.shape[1], normal.shape[0]), Image.Resampling.BILINEAR)) for c in range(3)]
            gt = np.stack(channels, axis=-1)
            gt /= np.maximum(np.linalg.norm(gt, axis=-1, keepdims=True), 1e-8)
            validity = np.asarray(Image.fromarray((radius < .75).astype(np.uint8)).resize((normal.shape[1], normal.shape[0]), Image.Resampling.NEAREST)) > 0
            row['conventionChecks'] = []
            for convention, signs in [('native', [1, 1, 1]), ('flip-x', [-1, 1, 1]), ('flip-y', [1, -1, 1]), ('flip-xy', [-1, -1, 1])]:
                angle = np.arccos(np.clip(np.sum(normal * signs * gt, axis=-1), -1, 1)) * 180 / np.pi
                row['conventionChecks'].append({'convention': convention, 'medianAngleDegrees': float(np.median(angle[validity])), 'meanAngleDegrees': float(np.mean(angle[validity]))})
        report['samples'].append(row)
        (out / ('lotus-synthetic-report.json' if synthetic else 'lotus-report.json')).write_text(json.dumps(report, indent=2))
        print(json.dumps({'phase': 'complete', **row}), flush=True)
    del tensor

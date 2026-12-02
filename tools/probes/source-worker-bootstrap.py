"""Start a checksum-verified local source bundle on an isolated rented node.

No model weights are embedded. The authenticated status endpoint is available
while dependencies install; the normal Worker replaces it after CUDA checks.
"""
import base64
import hashlib
import http.server
import io
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import threading
import time
import zipfile

state = {"phase": "bootstrap", "stage": "unpacking", "lines": []}
token = os.environ["AIGC_WORKER_TOKEN"]


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != "/healthz" and self.headers.get("Authorization") != "Bearer " + token:
            self.send_response(401)
            self.end_headers()
            return
        data = json.dumps({"ok": True} if self.path == "/healthz" else state).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *_):
        pass


class DualServer(http.server.ThreadingHTTPServer):
    address_family = socket.AF_INET6

    def server_bind(self):
        self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
        super().server_bind()


try:
    server = DualServer(("::", 8765), Handler)
except OSError:
    server = http.server.ThreadingHTTPServer(("0.0.0.0", 8765), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
threading.Timer(7000, lambda: os._exit(124)).start()
try:
    packed = base64.b64decode("".join(os.environ.pop("AIGC_BUNDLE_" + str(i))
                                     for i in range(int(os.environ.pop("AIGC_BUNDLE_PARTS")))))
    if hashlib.sha256(packed).hexdigest() != os.environ.pop("AIGC_BUNDLE_SHA256"):
        raise RuntimeError("Source bundle checksum mismatch")
    root = Path("/tmp/aigc-benchmark-worker")
    root.mkdir(exist_ok=True)
    with zipfile.ZipFile(io.BytesIO(packed)) as archive:
        # The bundle was constructed from repository sources, not remote code.
        archive.extractall(root)
    state["stage"] = "dependencies"
    requirements = [line.strip() for line in (root / "probe-requirements.txt").read_text().splitlines()
                    if line.strip() and not line.startswith("#")]
    for args in [[sys.executable, "-m", "pip", "uninstall", "-y", "torchao"],
                 [sys.executable, "-m", "pip", "install", "--disable-pip-version-check",
                  "--no-cache-dir", *requirements]]:
        process = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        for line in process.stdout:
            state["lines"] = (state["lines"] + [line.strip()])[-35:]
        if process.wait():
            raise RuntimeError("Dependency installation failed")
    state["stage"] = "cuda-check"
    import torch
    a = torch.ones((256, 256), device="cuda", dtype=torch.bfloat16)
    b = a @ a
    torch.cuda.synchronize()
    if b[0, 0].item() != 256:
        raise RuntimeError("CUDA matrix check failed")
    state["cuda"] = {"torch": torch.__version__, "cuda": torch.version.cuda,
                     "kernel": os.uname().release, "allocator": os.environ.get("PYTORCH_CUDA_ALLOC_CONF"),
                     "nvidia_smi": subprocess.run(["nvidia-smi", "--query-gpu=name,driver_version,memory.total",
                                                  "--format=csv,noheader"], capture_output=True, text=True).stdout.strip()}
    del a, b
    torch.cuda.empty_cache()
    state["stage"] = "cuda-passed"
    # Give the monitor time to retain the hardware/allocator evidence.
    time.sleep(8)
    server.shutdown()
    server.server_close()
    os.chdir(root)
    os.execv(sys.executable, [sys.executable, str(root / "worker/worker_server.py"), "--host", "auto",
                            "--port", "8765", "--no-install", "--idle-timeout", "1200", "--allow-shutdown"])
except Exception as error:
    import traceback
    state.update(phase="error", error=str(error), traceback=traceback.format_exc())
    while True:
        time.sleep(10)

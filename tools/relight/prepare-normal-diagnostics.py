"""Freeze CPU normal diagnostics, including mirror TTA; do not alter prior evidence."""
import hashlib
import json
import sys
import time
from pathlib import Path

import numpy as np
import onnxruntime as ort
from PIL import Image
from scipy.ndimage import gaussian_filter, median_filter

root = Path(__file__).resolve().parents[2]
out = root / '.tmp/relight-normal-diagnostics-2026-11-29'
out.mkdir(parents=True, exist_ok=True)
previous = root / '.tmp/workshop-spatial-research-2026-11-27'
evidence = json.loads((root / '.tmp/relight-research-2026-11-29/browser-report.json').read_text())
model = previous / 'shadenet5_mix_refined.onnx'
assert hashlib.sha256(model.read_bytes()).hexdigest() == 'f273b36084478f6294f9acb7ec6bae50aacf973b4881e97aabdc35ed32ce2b3d'
options = ort.SessionOptions()
options.intra_op_num_threads = 8
options.inter_op_num_threads = 1
session = ort.InferenceSession(str(model), sess_options=options, providers=['CPUExecutionProvider'])
report = {'modelHash': hashlib.sha256(model.read_bytes()).hexdigest(), 'runtime': ort.__version__, 'threads': 8, 'fixtures': [], 'scope': 'CPU geometry diagnostic; inferred normals have no scene ground truth; cached original prediction and a fresh mirrored prediction.'}

def unit(v):
    return v / np.maximum(np.linalg.norm(v, axis=-1, keepdims=True), 1e-8)

def stats(v):
    horizontal = np.arccos(np.clip(np.sum(v[:, 1:] * v[:, :-1], -1), -1, 1)) * 180 / np.pi
    vertical = np.arccos(np.clip(np.sum(v[1:] * v[:-1], -1), -1, 1)) * 180 / np.pi
    gradients = np.concatenate([horizontal.flatten(), vertical.flatten()])
    low = unit(gaussian_filter(v, sigma=(3, 3, 0)))
    residual = np.arccos(np.clip(np.sum(v * low, -1), -1, 1)) * 180 / np.pi
    return {'negativeZFraction': float((v[:, :, 2] < 0).mean()), 'zP01': float(np.quantile(v[:, :, 2], .01)), 'neighborAngleMedian': float(np.median(gradients)), 'neighborAngleP95': float(np.quantile(gradients, .95)), 'highFrequencyAngleMean': float(residual.mean())}

for fixture in evidence['fixtures']:
    name = fixture['name']
    for item in fixture['hashes']:
        assert hashlib.sha256((root / item['file']).read_bytes()).hexdigest() == item['sha256']
    with Image.open(root / fixture['source']) as image:
        width, height = image.size
    scale = 448 / max(width, height)
    w, h = round(width * scale), round(height * scale)
    left, top = (448 - w) // 2, (448 - h) // 2
    raw = np.fromfile(previous / f'{name}-output.f32', np.float32).reshape(7, 448, 448)
    input_rgb = np.fromfile(previous / f'{name}-input.f32', np.float32).reshape(1, 3, 448, 448)
    started = time.perf_counter()
    mirrored = session.run(None, {'input_rgb': np.ascontiguousarray(input_rgb[:, :, :, ::-1])})[0][0, :, :, ::-1].copy()
    mirror_ms = (time.perf_counter() - started) * 1000
    mirrored[4] *= -1  # reflect the camera-space normal x component back
    normal = unit(raw[4:7, top:top+h, left:left+w].transpose(1, 2, 0))
    averaged = unit((raw[4:7] + mirrored[4:7])[:, top:top+h, left:left+w].transpose(1, 2, 0))
    smoothed = unit(gaussian_filter(normal, sigma=(3, 3, 0)))
    robust = unit(median_filter(normal, size=(5, 5, 1)))
    # Directional consistency: large normal curl violates a local height-field prior,
    # but this diagnostic is not an absolute accuracy score for a perspective image.
    variants = {'raw': normal, 'gaussian': smoothed, 'median': robust, 'mirror-tta': averaged}
    maps = []
    for variant, values in variants.items():
        filename = f'{name}-{variant}.f32'
        values.astype(np.float32).tofile(out / filename)
        Image.fromarray(np.clip((values + 1) * 127.5, 0, 255).round().astype(np.uint8)).save(out / f'{name}-{variant}-normal.png')
        maps.append({'name': variant, 'file': filename, 'sha256': hashlib.sha256((out / filename).read_bytes()).hexdigest(), **stats(values)})
    row = {**fixture, 'mapWidth': w, 'mapHeight': h, 'mirrorForwardMs': mirror_ms, 'maps': maps}
    report['fixtures'].append(row)
    print(json.dumps({'name': name, 'mirrorForwardMs': mirror_ms, 'raw': stats(normal), 'smoothed': stats(smoothed)}), flush=True)
(out / 'prepared.json').write_text(json.dumps(report, indent=2), encoding='utf-8')

"""One-time automatic subject matte and source-color decomposition for relighting research."""
import hashlib
import json
import time
from pathlib import Path

import numpy as np
import onnxruntime as ort
from PIL import Image
from pymatting import estimate_alpha_cf, estimate_foreground_ml
from scipy.ndimage import binary_erosion

root = Path(__file__).resolve().parents[2]
out = root / '.tmp/relight-mixed-boundaries-2026-11-30'
(out / 'assets').mkdir(parents=True, exist_ok=True)
previous = root / '.tmp/relight-quality-preview-2026-11-30'
manifest = json.loads((previous / 'manifest.json').read_text())
model = root / '.aigc-studio-data/models/rmbg-1.4/model_fp16.onnx'
model_hash = hashlib.sha256(model.read_bytes()).hexdigest()
assert model_hash == '9fdfdb41866d872e0acf4a010c35c1a8547bf0eebe0d1544406bbf1c824cb59d'
options = ort.SessionOptions()
options.intra_op_num_threads = 8
options.inter_op_num_threads = 1
started = time.perf_counter()
session = ort.InferenceSession(str(model), sess_options=options, providers=['CPUExecutionProvider'])
report = {'runtime': ort.__version__, 'provider': session.get_providers(), 'modelSha256': model_hash, 'modelBytes': model.stat().st_size, 'sessionMs': (time.perf_counter() - started) * 1000, 'input': {'name': session.get_inputs()[0].name, 'type': session.get_inputs()[0].type, 'shape': session.get_inputs()[0].shape}, 'real': [], 'errors': [], 'scope': 'Existing noncommercial RMBG weight used for isolated research. Automatic trimap + classical matting do not recover full scene layers or true albedo.'}
try:
    for fixture in [f for f in manifest['fixtures'] if f['name'] in ['portrait', 'diorama']]:
        name, width, height = fixture['name'], fixture['width'], fixture['height']
        rgba = np.fromfile(previous / fixture['files']['rgba']['file'], np.uint8).reshape(height, width, 4)
        rgb = rgba[:, :, :3].astype(np.float64) / 255
        model_image = Image.fromarray(rgba[:, :, :3]).resize((1024, 1024), Image.Resampling.BILINEAR)
        tensor = (np.asarray(model_image, np.float32) / 255 - .5).transpose(2, 0, 1)[None]
        if session.get_inputs()[0].type == 'tensor(float16)':
            tensor = tensor.astype(np.float16)
        started = time.perf_counter()
        output = session.run(None, {session.get_inputs()[0].name: np.ascontiguousarray(tensor)})[0]
        model_ms = (time.perf_counter() - started) * 1000
        assert output.size == 1024 * 1024 and np.isfinite(output).all(), output.shape
        mask = np.clip(output.squeeze().astype(np.float32), 0, 1)
        mask = np.asarray(Image.fromarray(mask).resize((width, height), Image.Resampling.BILINEAR)).copy()
        foreground = binary_erosion(mask > .98, iterations=3, border_value=0)
        background = binary_erosion(mask < .02, iterations=3, border_value=0)
        assert foreground.mean() > .01 and background.mean() > .01
        trimap = np.full((height, width), .5)
        trimap[foreground] = 1
        trimap[background] = 0
        source_linear = rgb ** 2.2
        print(json.dumps({'phase': 'matting', 'name': name, 'modelMs': model_ms, 'unknownFraction': float((trimap == .5).mean())}), flush=True)
        started = time.perf_counter()
        alpha = estimate_alpha_cf(source_linear, trimap, cg_kwargs={'maxiter': 1500, 'rtol': 1e-6})
        alpha_ms = (time.perf_counter() - started) * 1000
        started = time.perf_counter()
        f, b = estimate_foreground_ml(source_linear, alpha, return_background=True)
        color_ms = (time.perf_counter() - started) * 1000
        reconstructed = alpha[:, :, None] * f + (1 - alpha[:, :, None]) * b
        band = (alpha > .02) & (alpha < .98)
        files = {}
        for key, data in {'alpha': alpha, 'mask': mask, 'foreground': f, 'background': b}.items():
            file = out / 'assets' / f'{name}-{key}.f32'
            data.astype(np.float32).tofile(file)
            files[key] = {'file': f'assets/{file.name}', 'bytes': file.stat().st_size, 'sha256': hashlib.sha256(file.read_bytes()).hexdigest()}
        for key, data in {'mask': mask, 'trimap': trimap, 'alpha': alpha}.items():
            Image.fromarray((np.clip(data, 0, 1) * 255).round().astype(np.uint8)).save(out / f'{name}-{key}.png')
        for key, data in {'foreground': f, 'background': b, 'reconstructed': reconstructed}.items():
            Image.fromarray((np.clip(data, 0, 1) ** (1 / 2.2) * 255).round().astype(np.uint8)).save(out / f'{name}-{key}.png')
        row = {'name': name, 'width': width, 'height': height, 'source': fixture, 'modelMs': model_ms, 'alphaMs': alpha_ms, 'colorMs': color_ms, 'unknownFraction': float((trimap == .5).mean()), 'mixedFraction': float(band.mean()), 'sourceReconstructionLinearMae': float(np.abs(reconstructed - source_linear).mean()), 'mixedReconstructionLinearMae': float(np.abs(reconstructed - source_linear)[band].mean()), 'files': files}
        report['real'].append(row)
        (out / 'prepared.json').write_text(json.dumps(report, indent=2))
        print(json.dumps({k: v for k, v in row.items() if k not in ['source', 'files']}), flush=True)
except Exception as error:
    report['errors'].append(repr(error))
    raise
finally:
    (out / 'prepared.json').write_text(json.dumps(report, indent=2))

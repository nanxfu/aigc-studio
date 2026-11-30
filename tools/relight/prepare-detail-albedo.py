"""Preserve source high frequencies; constrain a low-frequency intrinsic correction."""
import hashlib
import json
import time
from pathlib import Path

import numpy as np
from PIL import Image
from scipy.ndimage import gaussian_filter

root = Path(__file__).resolve().parents[2]
out = root / '.tmp/relight-normal-diagnostics-2026-11-29'
prepared = json.loads((out / 'prepared.json').read_text())
rows = []
for fixture in prepared['fixtures']:
    started = time.perf_counter()
    width, height = fixture['mapWidth'], fixture['mapHeight']
    left, top = (448 - width) // 2, (448 - height) // 2
    raw = np.fromfile(root / '.tmp/workshop-spatial-research-2026-11-27' / f'{fixture["name"]}-output.f32', np.float32).reshape(7, 448, 448)
    albedo = np.clip((raw[:3, top:top+height, left:left+width].transpose(1, 2, 0) + 1) / 2, 0, 1) ** 2.2
    with Image.open(root / fixture['source']) as original:
        original = original.convert('RGB')
        image = np.asarray(original.resize((width, height), Image.Resampling.BICUBIC), np.float32) / 255
        full = np.asarray(original, np.float32) / 255
    source = image ** 2.2
    weights = np.array([.2126, .7152, .0722], np.float32)
    source_luma = source @ weights
    albedo_luma = albedo @ weights
    # Smooth in log illumination space, not RGB appearance. Luminance-only avoids
    # transferring the intrinsic predictor's color shifts into the source texture.
    log_ratio = np.log((albedo_luma + .025) / (source_luma + .025))
    low = gaussian_filter(log_ratio, sigma=8)
    correction = np.clip(np.exp(low), .7, 1.8)
    # Reproject only the correction, keeping native source details exactly available.
    gain = np.asarray(Image.fromarray(correction.astype(np.float32)).resize((full.shape[1], full.shape[0]), Image.Resampling.BILINEAR))
    corrected_linear = full ** 2.2 * gain[:, :, None]
    corrected = np.clip(corrected_linear, 0, 1) ** (1 / 2.2)
    file = out / f'{fixture["name"]}-detail-albedo.png'
    Image.fromarray((corrected * 255).round().astype(np.uint8)).save(file)
    rows.append({'name': fixture['name'], 'file': file.name, 'width': full.shape[1], 'height': full.shape[0], 'correctionMin': float(gain.min()), 'correctionMax': float(gain.max()), 'prepareMs': (time.perf_counter() - started) * 1000, 'sha256': hashlib.sha256(file.read_bytes()).hexdigest()})
(out / 'detail-albedo-report.json').write_text(json.dumps({'rows': rows, 'scope': 'Bounded low-frequency luminance correction from approximate intrinsic output. Preserves source texture; hard shadows, colored lighting and clipped highlights cannot be fully recovered.'}, indent=2))
print(json.dumps(rows), flush=True)

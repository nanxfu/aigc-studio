"""Match directional illumination amplitude before comparing mottling; real scenes have no target truth."""
import json
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageOps
from scipy.ndimage import gaussian_filter

root = Path(__file__).resolve().parents[2]
previous = root / '.tmp/relight-normal-diagnostics-2026-11-29'
out = root / '.tmp/relight-strength-matched-2026-11-29'
(out / 'renders').mkdir(parents=True, exist_ok=True)
report = json.loads((previous / 'report.json').read_text())
weights = np.array([.2126, .7152, .0722], np.float32)
variants = ['raw', 'smooth', 'lotus', 'relative-lotus']
targets = [.15, .35]
rows = []

def image(file):
    return np.asarray(Image.open(file).convert('RGB'), np.float32) / 255

def save(linear, file):
    Image.fromarray((np.clip(linear, 0, 1) ** (1 / 2.2) * 255).round().astype(np.uint8)).save(file)

for fixture in report['real']:
    name = fixture['name']
    source = image(previous / 'renders' / f'{name}-source.png')
    source_linear = source ** 2.2
    luma = source_linear @ weights
    valid = (luma > .03) & (luma < .75)
    # Masks are specified before inspecting matched outputs. Only bowl center is
    # approximately a smooth material; real details in other scenes are not noise.
    yy, xx = np.mgrid[:source.shape[0], :source.shape[1]]
    u, v = (xx + .5) / source.shape[1], (yy + .5) / source.shape[0]
    roi = ((u > .34) & (u < .65) & (v > .66) & (v < .76)) if name == 'diorama' else valid
    source_file = out / 'renders' / f'{name}-source.png'
    save(source_linear, source_file)
    for variant in variants:
        right = image(previous / 'renders' / f'{name}-right-{variant}.png') ** 2.2
        left = image(previous / 'renders' / f'{name}-left-{variant}.png') ** 2.2
        # Half log-ratio cancels static appearance; this is an amplitude-matched
        # diagnostic of the saved direction response, not inferred source lighting.
        field = .5 * np.log2(((right @ weights) + 1e-4) / ((left @ weights) + 1e-4))
        field -= float(np.mean(field[valid]))
        raw_rms = float(np.sqrt(np.mean(field[valid] ** 2)))
        for target in targets:
            low, high = 0., 64.
            for _ in range(40):
                scale = (low + high) / 2
                candidate = np.clip(field * scale, -1.25, 1.25)
                rms = float(np.sqrt(np.mean(candidate[valid] ** 2)))
                if rms < target:
                    low = scale
                else:
                    high = scale
            scale = (low + high) / 2
            matched = np.clip(field * scale, -1.25, 1.25)
            actual_rms = float(np.sqrt(np.mean(matched[valid] ** 2)))
            high_frequency = matched - gaussian_filter(matched, sigma=4)
            residual = float(np.sqrt(np.mean(high_frequency[roi] ** 2)))
            gain = 2 ** matched
            corrected = source_linear * gain[:, :, None]
            file = f'{name}-{variant}-{target:.2f}.png'
            save(corrected, out / 'renders' / file)
            rows.append({'name': name, 'variant': variant, 'targetStopsRms': target, 'matchedStopsRms': actual_rms, 'rawDirectionalStopsRms': raw_rms, 'scale': scale, 'gainClampFraction': float((np.abs(matched) >= 1.249).mean()), 'pixelClipFraction': float((corrected.max(axis=-1) > 1).mean()), 'roiHighFrequencyStopsRms': residual, 'roiScope': 'fixed smooth bowl-center ROI' if name == 'diorama' else 'all moderate-luminance pixels; structure is not necessarily an artifact', 'file': file})
            assert abs(actual_rms - target) < .0001, (name, variant, target, actual_rms)

font = ImageFont.truetype('C:/Windows/Fonts/msyh.ttc', 18)
small = ImageFont.truetype('C:/Windows/Fonts/msyh.ttc', 14)
labels = [('source', '原图'), ('raw', 'ShadeNet 原法线'), ('smooth', 'ShadeNet 平滑'), ('lotus', 'Lotus'), ('relative-lotus', '原相对光方案')]
for target in targets:
    canvas = Image.new('RGB', (1350, 1194), '#f5f5f6')
    draw = ImageDraw.Draw(canvas)
    draw.text((12, 10), f'方向变化幅度匹配 · {target:.2f} stops RMS', fill='#141416', font=font)
    draw.text((12, 39), '从左右灯位响应提取空间变化，统一增益幅度后乘回原图。用于排除“效果更弱所以更干净”。', fill='#52525b', font=small)
    for x, (_, label) in enumerate(labels):
        draw.text((12 + x * 267, 68), label, fill='#141416', font=small)
    for y, fixture in enumerate(report['real']):
        name = fixture['name']
        for x, (variant, _) in enumerate(labels):
            file = f'{name}-source.png' if variant == 'source' else f'{name}-{variant}-{target:.2f}.png'
            with Image.open(out / 'renders' / file) as source:
                tile = ImageOps.contain(source, (256, 256))
                canvas.paste(tile, (12 + x * 267 + (256 - tile.width) // 2, 94 + y * 275))
    canvas.save(out / f'matched-{target:.2f}-sheet.png')

# A fixed bowl crop is more diagnostic than a whole-image score.
canvas = Image.new('RGB', (1320, 244), '#f5f5f6')
draw = ImageDraw.Draw(canvas)
draw.text((12, 10), '同等变化强度 · 光滑碗面局部（0.35 stops RMS）', fill='#141416', font=font)
for x, (variant, label) in enumerate(labels):
    draw.text((12 + x * 261, 44), label, fill='#141416', font=small)
    file = 'diorama-source.png' if variant == 'source' else f'diorama-{variant}-0.35.png'
    with Image.open(out / 'renders' / file) as source:
        box = (round(source.width * .23), round(source.height * .54), round(source.width * .80), round(source.height * .86))
        tile = ImageOps.contain(source.crop(box), (250, 320))
        canvas.paste(tile, (12 + x * 261, 78))
canvas.save(out / 'matched-bowl-crop.png')
(out / 'report.json').write_text(json.dumps({'rows': rows, 'scope': 'Matched directional log-luminance response from saved left/right images. All variants preserve the same source texture and use the same gain RMS; no target-light truth, absolute physical accuracy or identity claim.'}, indent=2))
print(json.dumps({'out': str(out), 'rows': len(rows), 'bowl': [row for row in rows if row['name'] == 'diorama' and row['targetStopsRms'] == .35]}, indent=2))

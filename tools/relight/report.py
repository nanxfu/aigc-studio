"""Contact sheet for the CPU-reference material ablations; no inferred quality score."""
import json
import sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont, ImageOps

root = Path(__file__).resolve().parents[2]
out = (root / (sys.argv[1] if len(sys.argv) > 1 else '.tmp/relight-research-2026-11-29')).resolve()
report = json.loads((out / 'browser-report.json').read_text(encoding='utf-8'))
assert not report['errors'], report['errors']
columns = [('source', '原图'), ('fast', '现行极速'), ('normal-only', '仅换法线'), ('albedo-only', '仅去光底色'), ('albedo-normal-no-bump', '底色 + 法线'), ('albedo-normal-gi', '底色 + 法线 + GI')]
font_path = Path('C:/Windows/Fonts/msyh.ttc')
font = ImageFont.truetype(str(font_path), 18) if font_path.exists() else ImageFont.load_default()
small = ImageFont.truetype(str(font_path), 14) if font_path.exists() else ImageFont.load_default()
width, cell, gap, label, top = 1500, 240, 8, 28, 86
sheet = Image.new('RGB', (width, top + 4 * (cell + label + gap) + 28), '#f5f5f6')
draw = ImageDraw.Draw(sheet)
draw.text((12, 10), '轻量本征模型小步实验 · 固定 DA3 深度与右上灯位', fill='#141416', font=font)
draw.text((12, 39), '使用已验证的 CPU 模型通道；浏览器模型数值检查仍失败。四张仓库样图，无目标光照真值。', fill='#52525b', font=small)
for x, (_, title) in enumerate(columns):
    draw.text((12 + x * (cell + gap), 62), title, fill='#141416', font=small)
for y, fixture in enumerate(report['fixtures']):
    for x, (name, _) in enumerate(columns):
        file = out / 'renders' / f'{fixture["name"]}-{name}.png'
        with Image.open(file) as image:
            tile = ImageOps.contain(image.convert('RGB'), (cell, cell))
            px, py = 12 + x * (cell + gap), top + y * (cell + label + gap)
            sheet.paste(tile, (px + (cell - tile.width) // 2, py + (cell - tile.height) // 2))
        if x == 0:
            draw.text((px, py + cell + 3), fixture['name'], fill='#52525b', font=small)
sheet.save(out / 'contact-sheet.png')
print(out / 'contact-sheet.png')

# Explicitly distinguish a geometry change from the renderer's PBR gain switch.
control_columns = [
    ('fast', '右灯 · 现行'), ('gain-only', '右灯 · 仅改增益'), ('normal-only', '右灯 · 模型法线'),
    ('left-fast', '左灯 · 现行'), ('left-gain-only', '左灯 · 仅改增益'), ('left-normal-only', '左灯 · 模型法线'),
]
control = Image.new('RGB', sheet.size, '#f5f5f6')
control_draw = ImageDraw.Draw(control)
control_draw.text((12, 10), '法线对照 · 左右等幅灯位与增益控制', fill='#141416', font=font)
control_draw.text((12, 39), '仅改增益仍使用深度法线；模型法线使用相同增益。全部使用原图底色，未启用 GI。', fill='#52525b', font=small)
for x, (_, title) in enumerate(control_columns):
    control_draw.text((12 + x * (cell + gap), 62), title, fill='#141416', font=small)
for y, fixture in enumerate(report['fixtures']):
    for x, (name, _) in enumerate(control_columns):
        with Image.open(out / 'renders' / f'{fixture["name"]}-{name}.png') as image:
            tile = ImageOps.contain(image.convert('RGB'), (cell, cell))
            px, py = 12 + x * (cell + gap), top + y * (cell + label + gap)
            control.paste(tile, (px + (cell - tile.width) // 2, py + (cell - tile.height) // 2))
        if x == 0:
            control_draw.text((px, py + cell + 3), fixture['name'], fill='#52525b', font=small)
control.save(out / 'normal-control-sheet.png')
print(out / 'normal-control-sheet.png')

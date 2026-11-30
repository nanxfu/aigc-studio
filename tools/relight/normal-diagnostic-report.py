"""Render diagnostic contact sheets and texture-free normal crops."""
import json
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont, ImageOps

root = Path(__file__).resolve().parents[2]
out = root / '.tmp/relight-normal-diagnostics-2026-11-29'
report = json.loads((out / 'report.json').read_text())
assert not report['errors'], report['errors']
font = ImageFont.truetype('C:/Windows/Fonts/msyh.ttc', 18)
small = ImageFont.truetype('C:/Windows/Fonts/msyh.ttc', 14)

def sheet(filename, title, subtitle, columns):
    size, gap, top = 230, 8, 84
    image = Image.new('RGB', (12 + len(columns) * (size + gap), top + 4 * (size + 32)), '#f5f5f6')
    draw = ImageDraw.Draw(image)
    draw.text((12, 8), title, fill='#141416', font=font)
    draw.text((12, 37), subtitle, fill='#52525b', font=small)
    for x, (_, label) in enumerate(columns):
        draw.text((12 + x * (size + gap), 61), label, fill='#141416', font=small)
    for y, row in enumerate(report['real']):
        for x, (name, _) in enumerate(columns):
            with Image.open(out / 'renders' / f'{row["name"]}-{name}.png') as source:
                tile = ImageOps.contain(source.convert('RGB'), (size, size))
                px, py = 12 + x * (size + gap), top + y * (size + 32)
                image.paste(tile, (px + (size - tile.width) // 2, py + (size - tile.height) // 2))
            if x == 0:
                draw.text((px, py + size + 4), row['name'], fill='#52525b', font=small)
    image.save(out / filename)
    print(out / filename)

sheet('effect-diagnostic-sheet.png', '换法线后的“脏”从哪里来', '固定右灯位；逐项关闭效果。去除光效仍出现的明暗起伏，属于输入几何或旧光影叠加。', [
    ('source', '原图'), ('right-raw', '上轮原始法线'), ('right-raw-no-bump', '关闭微凹凸'),
    ('right-raw-no-specular', '再关闭高光'), ('right-raw-diffuse-only', '仅漫反射 + 环境光'),
    ('right-clay-raw', '灰材质 · 仅漫反射'),
])
sheet('candidate-sheet.png', '法线与预览方式的新一轮对照', '原图纹理保持；限制法线改变量和光照增益。相对光照仍保留旧硬阴影，并非去光照模型。', [
    ('source', '原图'), ('right-baseline', '现行深度法线'), ('right-raw', '上轮原始模型法线'),
    ('right-smooth', '平滑法线'), ('right-mirror-tta', '镜像平均法线'),
    ('right-guarded', '深度 + 平滑法线'), ('right-relative', '受限相对光照'),
])
if report.get('lotusReport'):
    sheet('lotus-sheet.png', '独立高质量法线对照 · Lotus-D', '所有候选使用相同原图与右灯；Lotus 需一次 CPU 预处理。坐标转换与最终效果分别检查。', [
        ('source', '原图'), ('right-raw', 'ShadeNet 原法线'), ('right-smooth', 'ShadeNet 平滑'),
        ('right-lotus-native', 'Lotus 原坐标'), ('right-lotus', 'Lotus 坐标转换'),
        ('right-lotus-guarded', '深度 + Lotus'), ('right-relative', '受限相对光照'),
    ])
    sheet('clay-lotus-sheet.png', '去掉颜色与旧光影 · 检查几何本身', '统一灰材质，仅漫反射与环境光；平滑不能证明恢复了真实几何。', [
        ('right-clay-raw', '右灯 · ShadeNet'), ('right-clay-smooth', '右灯 · 平滑'), ('right-clay-lotus', '右灯 · Lotus'),
        ('left-clay-raw', '左灯 · ShadeNet'), ('left-clay-smooth', '左灯 · 平滑'), ('left-clay-lotus', '左灯 · Lotus'),
    ])
    if report.get('detailAlbedoReport'):
        sheet('texture-lighting-sheet.png', '保留原图纹理后的光照对照', '低频底色校正与相对照明均有限制；检查改善是否来自仅减弱效果，不能据此宣称完整去光照。', [
            ('source', '原图'), ('right-raw', '上轮 ShadeNet'), ('right-lotus', 'Lotus 直接着色'),
            ('right-detail-albedo-lotus', '低频底色校正'), ('right-relative-lotus', 'Lotus 相对照明'),
            ('right-detail-relative-lotus', '底色校正 + 相对光'),
        ])

# Fixed enlarged crops expose mottled geometry, instead of hiding it in thumbnails.
regions = {'portrait': (.27, .11, .76, .65), 'diorama': (.18, .47, .82, .88), 'scene': (.25, .28, .83, .72)}
columns = [('right-clay-raw', '灰材质 / 原始法线'), ('right-clay-smooth', '灰材质 / 平滑法线'), ('right-raw', '原始法线'), ('right-guarded', '限制法线变化'), ('right-relative', '受限相对光照')]
crop_sheet = Image.new('RGB', (5 * 266 + 12, 3 * 288 + 76), '#f5f5f6')
draw = ImageDraw.Draw(crop_sheet)
draw.text((12, 10), '固定局部放大 · 检查起伏、斑驳与纹理', fill='#141416', font=font)
for x, (_, label) in enumerate(columns):
    draw.text((12 + x * 266, 44), label, fill='#141416', font=small)
for y, (name, region) in enumerate(regions.items()):
    for x, (variant, _) in enumerate(columns):
        with Image.open(out / 'renders' / f'{name}-{variant}.png') as source:
            box = tuple(round(value * (source.width if index % 2 == 0 else source.height)) for index, value in enumerate(region))
            tile = ImageOps.contain(source.crop(box).convert('RGB'), (258, 258))
            crop_sheet.paste(tile, (12 + x * 266, 76 + y * 288))
        if x == 0:
            draw.text((12, 76 + y * 288 + 261), name, fill='#52525b', font=small)
crop_sheet.save(out / 'crop-sheet.png')
print(out / 'crop-sheet.png')

if report.get('lotusReport'):
    summary_columns = [('source', '原图'), ('right-raw', '旧模型法线'), ('right-lotus', 'Lotus 直接着色'), ('right-relative-lotus', 'Lotus 相对照明')]
    summary = Image.new('RGB', (1080, 656), '#f5f5f6')
    summary_draw = ImageDraw.Draw(summary)
    summary_draw.text((12, 10), '同图同灯位 · 法线与照明方式对照', fill='#141416', font=font)
    summary_draw.text((12, 38), '相对照明保留纹理，但更保守、仍保留旧光影。所有图均为本轮实际输出。', fill='#52525b', font=small)
    for x, (_, label) in enumerate(summary_columns):
        summary_draw.text((12 + x * 266, 66), label, fill='#141416', font=small)
    for y, name in enumerate(['portrait', 'diorama']):
        for x, (variant, _) in enumerate(summary_columns):
            with Image.open(out / 'renders' / f'{name}-{variant}.png') as source:
                summary.paste(source.convert('RGB').resize((256, 256), Image.Resampling.LANCZOS), (12 + x * 266, 92 + y * 282))
        summary_draw.text((12, 92 + y * 282 + 260), name, fill='#52525b', font=small)
    summary.save(out / 'summary-sheet.png')
    print(out / 'summary-sheet.png')

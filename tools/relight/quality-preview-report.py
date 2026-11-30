"""Contact sheets and fixed edge crops for protected CPU-worker relighting."""
import json
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont, ImageOps

root=Path(__file__).resolve().parents[2]
out=root/'.tmp/relight-quality-preview-2026-11-30'
report=json.loads((out/'report.json').read_text())
assert not report['errors'],report['errors']
font=ImageFont.truetype('C:/Windows/Fonts/msyh.ttc',18)
small=ImageFont.truetype('C:/Windows/Fonts/msyh.ttc',14)
columns=[('source','原图'),('right-unprotected-ev0','旧光补偿 / 无保护'),('right-highlight-only-ev0','只保护高亮'),('right-protected-ev0','高亮 + 边缘保护'),('right-unprotected-ev1','+1EV / 无保护'),('right-protected-ev1','+1EV / 完整保护')]
canvas=Image.new('RGB',(1608,1190),'#f5f5f6')
draw=ImageDraw.Draw(canvas)
draw.text((12,10),'浏览器 CPU 后台线程实际打光 · 高亮与边缘保护',fill='#141416',font=font)
draw.text((12,39),'同一源图和已缓存几何，亮部统一 RGB 比例压缩。保护可能减弱高光变化，需和原图一同判断。',fill='#52525b',font=small)
for x,(_,label) in enumerate(columns):draw.text((12+x*266,68),label,fill='#141416',font=small)
for y,row in enumerate(report['real']):
    for x,(variant,_) in enumerate(columns):
        with Image.open(out/'renders'/f'{row["name"]}-{variant}.png') as source:
            tile=ImageOps.contain(source,(256,256))
            canvas.paste(tile,(12+x*266+(256-tile.width)//2,94+y*274))
canvas.save(out/'quality-preview-sheet.png')

regions={'portrait':(.15,.03,.52,.47),'diorama':(.12,.49,.82,.83),'scene':(.37,.14,.94,.61)}
columns=[('source','原图'),('right-unprotected-ev1','强光 / 无保护'),('right-protected-ev1','强光 / 完整保护'),('left-protected-ev0','左灯 / 完整保护')]
canvas=Image.new('RGB',(1080,970),'#f5f5f6');draw=ImageDraw.Draw(canvas)
draw.text((12,10),'固定边缘与高亮局部 · 检查光晕和纹理',fill='#141416',font=font)
for x,(_,label) in enumerate(columns):draw.text((12+x*266,44),label,fill='#141416',font=small)
for y,(name,region) in enumerate(regions.items()):
    for x,(variant,_) in enumerate(columns):
        with Image.open(out/'renders'/f'{name}-{variant}.png') as source:
            box=tuple(round(v*(source.width if i%2==0 else source.height))for i,v in enumerate(region))
            tile=ImageOps.contain(source.crop(box),(256,270))
            canvas.paste(tile,(12+x*266,75+y*292))
canvas.save(out/'quality-edge-crops.png')
compact=Image.new('RGB',(1080,652),'#f5f5f6');draw=ImageDraw.Draw(compact)
draw.text((12,10),'实际浏览器预览 · 保留纹理与高亮',fill='#141416',font=font)
compact_columns=[('source','原图'),('right-unprotected-ev1','强光 / 无保护'),('right-protected-ev1','强光 / 保护高亮'),('left-protected-ev0','左灯 / 完整保护')]
for x,(_,label)in enumerate(compact_columns):draw.text((12+x*266,44),label,fill='#141416',font=small)
for y,name in enumerate(['portrait','diorama']):
    for x,(variant,_)in enumerate(compact_columns):
        with Image.open(out/'renders'/f'{name}-{variant}.png')as original:
            compact.paste(original.resize((256,256),Image.Resampling.LANCZOS),(12+x*266,76+y*282))
compact.save(out/'quality-summary.png')
print(out/'quality-preview-sheet.png')
print(out/'quality-edge-crops.png')
print(out/'quality-summary.png')

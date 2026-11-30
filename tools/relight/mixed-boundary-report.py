"""Decode test artifacts, show analytic truth and fixed real hair-edge crops."""
import json
import sys
from pathlib import Path
import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageOps

root=Path(__file__).resolve().parents[2]
out=root/'.tmp/relight-mixed-boundaries-2026-11-30'
if '--decode-inputs' in sys.argv:
    for name in ['portrait','diorama']:
        for direction in ['left','right']:
            file=root/'.tmp/relight-quality-preview-2026-11-30/renders'/f'{name}-{direction}-protected-ev0.png'
            np.asarray(Image.open(file).convert('RGBA')).tofile(out/'assets'/f'{name}-{direction}-direct.rgba')
    sys.exit(0)

report=json.loads((out/'report.json').read_text())
prepared=json.loads((out/'prepared.json').read_text())
font=ImageFont.truetype('C:/Windows/Fonts/msyh.ttc',18)
small=ImageFont.truetype('C:/Windows/Fonts/msyh.ttc',14)
def load(spec):
    raw=np.fromfile(out/spec['file'],np.uint8).reshape(spec['height'],spec['width'],4)
    return Image.fromarray(raw,'RGBA').convert('RGB')

columns=[('source','源图'),('direct','直接照混合像素'),('corrected','前景/背景分别调光'),('target','独立目标真值')]
sheet=Image.new('RGB',(1080,1160),'#f5f5f6');draw=ImageDraw.Draw(sheet)
draw.text((12,10),'混合边缘解析实验 · 与旧轮廓光、旧阴影分开检验',fill='#141416',font=font)
draw.text((12,38),'层颜色保留旧光。前四例检验混合误差；后两例说明分层本身不能消除已烘焙的光照。',fill='#52525b',font=small)
for x,(_,label)in enumerate(columns):draw.text((12+x*266,67),label,fill='#141416',font=small)
for y,row in enumerate(report['synthetic']):
    for x,(key,_)in enumerate(columns):
        sheet.paste(load(row[key]),(12+x*266,94+y*176))
    draw.text((12,94+y*176+160),row['name'],fill='#52525b',font=small)
sheet.save(out/'synthetic-boundary-sheet.png')

sheet=Image.new('RGB',(1080,1030),'#f5f5f6');draw=ImageDraw.Draw(sheet)
draw.text((12,10),'实际图像边缘 · 自动软分层与颜色恢复',fill='#141416',font=font)
columns=[('source','源图'),('alpha','估计软透明度'),('direct','原预览'),('corrected','混合边缘修正')]
for x,(_,label)in enumerate(columns):draw.text((12+x*266,44),label,fill='#141416',font=small)
regions={'portrait':(.15,.01,.56,.49),'diorama':(.1,.47,.85,.85)}
for y,(name,region)in enumerate(regions.items()):
    real=next(row for row in report['real']if row['name']==name)
    for k,direction in enumerate(['left','right']):
        row=next(row for row in real['rows']if row['direction']==direction)
        source=Image.open(root/'.tmp/relight-quality-preview-2026-11-30/renders'/f'{name}-source.png').convert('RGB')
        alpha=Image.open(out/f'{name}-alpha.png').convert('RGB')
        for x,(variant,_)in enumerate(columns):
            image=source if variant=='source' else alpha if variant=='alpha' else load(row[variant])
            box=tuple(round(v*(image.width if i%2==0 else image.height))for i,v in enumerate(region))
            tile=ImageOps.contain(image.crop(box),(256,220))
            sheet.paste(tile,(12+x*266,75+(y*2+k)*236))
        draw.text((12,75+(y*2+k)*236+221),f'{name} / {direction}',fill='#52525b',font=small)
sheet.save(out/'real-boundary-crops.png')
print(out/'synthetic-boundary-sheet.png')
print(out/'real-boundary-crops.png')

"""One compact visual makes the resolution correction and retained failure explicit."""
import json
from pathlib import Path
from PIL import Image,ImageDraw,ImageFont,ImageOps

root=Path(__file__).resolve().parents[2]
out=root/'.tmp/relight-intrinsic-lighting-2026-11-30'
font=ImageFont.truetype('C:/Windows/Fonts/msyh.ttc',18)
small=ImageFont.truetype('C:/Windows/Fonts/msyh.ttc',14)
columns=[
    ('analytic-shadow-texture-source.png','输入：棋盘 + 硬阴影'),
    ('analytic-shadow-texture-estimated-albedo.png','256px / 4步底色'),
    ('analytic-shadow-texture-estimated-albedo-steps20.png','256px / 20步底色'),
    ('analytic-shadow-texture-estimated-albedo-res768.png','768px / 4步底色'),
    ('analytic-shadow-texture-true-albedo.png','材质真值'),
]
canvas=Image.new('RGB',(1350,390),'#f5f5f6');draw=ImageDraw.Draw(canvas)
draw.text((12,10),'同模型不同配置 · 处理分辨率比增加步数更关键（本解析样本）',fill='#141416',font=font)
draw.text((12,39),'图像内容相同，768px是模型处理尺寸；结果统一回到256px评估。保留低分辨率失败例。',fill='#52525b',font=small)
for x,(file,label)in enumerate(columns):
    draw.text((12+x*267,68),label,fill='#141416',font=small)
    with Image.open(out/file)as image:canvas.paste(image.convert('RGB').resize((256,256)),(12+x*267,94))
metrics=[json.loads((out/f'synthetic-evaluation{suffix}.json').read_text())for suffix in ['','-steps20','-res768']]
for x,m in enumerate(metrics,1):
    draw.text((12+x*267,355),f'目标重打光线性 MAE {m["targetRelightLinearMae"]:.4f}',fill='#52525b',font=small)
canvas.save(out/'resolution-comparison.png')
print(out/'resolution-comparison.png')

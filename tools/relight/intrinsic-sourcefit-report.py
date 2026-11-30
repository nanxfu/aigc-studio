"""Same-kernel intrinsic comparison with fixed real hair and bowl crops."""
import json
import sys
from pathlib import Path
import numpy as np
from PIL import Image,ImageDraw,ImageFont,ImageOps
root=Path(__file__).resolve().parents[2]
out=root/'.tmp/relight-intrinsic-lighting-2026-11-30'
suffix='-res768'if '--res768'in sys.argv else''
report=json.loads((out/f'sourcefit-comparison{suffix}.json').read_text())
font=ImageFont.truetype('C:/Windows/Fonts/msyh.ttc',18)
small=ImageFont.truetype('C:/Windows/Fonts/msyh.ttc',14)
columns=[('source','原图'),('left-fit-shadenet','左灯 / ShadeNet 底色'),('left-fit-marigold','左灯 / Marigold 底色'),('right-fit-marigold','右灯 / Marigold 底色')]
canvas=Image.new('RGB',(1080,660),'#f5f5f6');draw=ImageDraw.Draw(canvas)
draw.text((12,10),'固定法线与打光核心，只替换旧光估计的底色来源',fill='#141416',font=font)
draw.text((12,39),'输出仍保留原图纹理；模型底色只参与旧光拟合。比较旧光去除收益与身份/细节风险。',fill='#52525b',font=small)
for x,(_,label)in enumerate(columns):draw.text((12+x*266,68),label,fill='#141416',font=small)
for y,name in enumerate(['portrait','diorama']):
    for x,(variant,_)in enumerate(columns):
        if variant=='source':
            image=Image.open(root/'.tmp/relight-quality-preview-2026-11-30/renders'/f'{name}-source.png').convert('RGB')
        else:
            row=next(row for row in report['rows']if row['file']==f'renders/{name}-{variant}{suffix}.rgba')
            image=Image.fromarray(np.fromfile(out/row['file'],np.uint8).reshape(row['height'],row['width'],4),'RGBA').convert('RGB')
        canvas.paste(ImageOps.contain(image,(256,256)),(12+x*266,94+y*282))
canvas.save(out/f'same-kernel-albedo-sheet{suffix}.png')
print(out/f'same-kernel-albedo-sheet{suffix}.png')

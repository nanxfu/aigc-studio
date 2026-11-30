"""Compare real intrinsic estimates without confusing display maps and linear buffers."""
import json
import sys
import time
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageOps
from scipy.optimize import nnls

root=Path(__file__).resolve().parents[2]
out=root/'.tmp/relight-intrinsic-lighting-2026-11-30'
(out/'renders').mkdir(parents=True,exist_ok=True)
suffix='-res768'if '--res768'in sys.argv else''
model_report=json.loads((out/f'report{suffix}.json').read_text())
preview_dir=root/'.tmp/relight-quality-preview-2026-11-30'
manifest=json.loads((preview_dir/'manifest.json').read_text())
weights=np.array([.2126,.7152,.0722],np.float32)
rows=[]

def shoulder(source_linear, gain):
    peak=source_linear.max(-1)
    g=gain.copy()
    bright=g>1
    g[bright]=g[bright]/(1+peak[bright]*(g[bright]-1))
    return source_linear*g[:,:,None]

def save(image,file):
    file=Path(file)
    actual=f'{file.stem}{suffix}{file.suffix}'
    Image.fromarray((np.clip(image,0,1)**(1/2.2)*255).round().astype(np.uint8)).save(out/'renders'/actual)
    return actual

for sample in model_report['samples']:
    name=sample['name']
    fixture=next(row for row in manifest['fixtures']if row['name']==name)
    width,height=fixture['width'],fixture['height']
    source=(np.fromfile(preview_dir/fixture['files']['rgba']['file'],np.uint8).reshape(height,width,4)[:,:,:3]/255)**2.2
    normal=np.fromfile(preview_dir/fixture['files']['normals']['file'],np.float32).reshape(height,width,3)
    maps={}
    for key,spec in sample['files'].items():
        assert spec['width']==width and spec['height']==height
        maps[key]=np.fromfile(out/spec['file'],np.float32).reshape(height,width,3)
    A,S,R=maps['albedo'],maps['shading'],maps['residual']
    lum=source@weights
    valid=(lum>.025)&(lum<.8)&(normal[:,:,2]>.1)
    idx=np.flatnonzero(valid)
    rng=np.random.default_rng(12345)
    idx=rng.choice(idx,min(16000,len(idx)),replace=False)
    predictors=np.stack([(A*S).reshape(-1,3)[idx].flatten(),R.reshape(-1,3)[idx].flatten()],axis=-1)
    target=source.reshape(-1,3)[idx].flatten()
    scale,_=nnls(predictors.astype(np.float64),target.astype(np.float64))
    reconstruction=A*S*scale[0]+R*scale[1]
    shading=np.maximum((S@weights)*scale[0],.05)
    shading/=max(float(np.median(shading[valid])),1e-6)
    row={'name':name,'diffuseScale':float(scale[0]),'residualScale':float(scale[1]),'reconstructionLinearMae':float(np.abs(reconstruction-source).mean()),'albedo':sample['files']['albedo'],'variants':[]}
    save(source,f'{name}-source.png')
    save(A,f'{name}-albedo.png')
    save(reconstruction,f'{name}-reconstructed.png')
    for direction,lx in [('left',-.7),('right',.7)]:
        light=np.array([lx,.25,.65],np.float32);light/=np.linalg.norm(light)
        new_shading=.28+.95*np.maximum((normal@light+.2)/1.2,0)
        new_shading/=max(float(np.median(new_shading[valid])),1e-6)
        for method in ['direct-albedo','shading-ratio','residual-subtracted']:
            started=time.perf_counter()
            if method=='direct-albedo':
                result=A*new_shading[:,:,None]
                result*=max(float(np.median(lum[valid])),1e-6)/max(float(np.median((A@weights)[valid])),1e-6)
                # A common per-pixel shoulder on the actual proposed color, not
                # a source gain, because this branch replaces appearance.
                result=result/(1+np.maximum(result.max(-1)-.8,0)[:,:,None])
            elif method=='shading-ratio':
                stops=np.log2(np.maximum(new_shading/shading,1e-6))
                gain=2**(1.5*np.tanh(.9*stops/1.5))
                result=shoulder(source,gain)
            else:
                # Removing the predicted non-diffuse residual is an explicit
                # ablation; it can also erase genuine emission or highlights.
                diffuse=np.maximum(source-R*scale[1],0)
                old=np.maximum(S*scale[0],.08)
                estimate=diffuse/old
                estimate*=max(float(np.median(lum[valid])),1e-6)/max(float(np.median((estimate@weights)[valid])),1e-6)
                proposed=estimate*new_shading[:,:,None]
                ratio=np.maximum((proposed@weights)+.01,.01)/(lum+.01)
                gain=2**(1.5*np.tanh(.9*np.log2(np.maximum(ratio,1e-6))/1.5))
                result=shoulder(source,gain)
            file=f'{name}-{direction}-{method}.png'
            file=save(result,file)
            row['variants'].append({'direction':direction,'method':method,'file':file,'updateAndEncodeMs':(time.perf_counter()-started)*1000,'newClipFraction':float((result.max(-1)>1+1e-6).mean()),'sourceLumaChangeRms':float(np.sqrt(np.mean(np.log2(((result@weights)[valid]+.001)/(lum[valid]+.001))**2)))})
    rows.append(row)

font=ImageFont.truetype('C:/Windows/Fonts/msyh.ttc',18)
small=ImageFont.truetype('C:/Windows/Fonts/msyh.ttc',14)
columns=[('source','原图'),('albedo','Marigold 去光底色'),('left-direct-albedo','左灯 / 直接底色'),('left-shading-ratio','左灯 / 光照比值'),('left-residual-subtracted','左灯 / 减残差再调光')]
canvas=Image.new('RGB',(1350,654),'#f5f5f6');draw=ImageDraw.Draw(canvas)
draw.text((12,10),'实际本征模型对照 · albedo / diffuse shading / residual',fill='#141416',font=font)
draw.text((12,39),'原始线性输出参与计算，显示图只用于查看。去光底色更干净不等于身份与纹理无损。',fill='#52525b',font=small)
for x,(_,label)in enumerate(columns):draw.text((12+x*267,68),label,fill='#141416',font=small)
for y,row in enumerate(rows):
    for x,(key,_)in enumerate(columns):
        with Image.open(out/'renders'/f'{row["name"]}-{key}{suffix}.png')as image:
            tile=ImageOps.contain(image,(256,256));canvas.paste(tile,(12+x*267,94+y*275))
canvas.save(out/f'intrinsic-lighting-sheet{suffix}.png')
(out/f'comparison{suffix}.json').write_text(json.dumps({'rows':rows,'processingResolution':model_report['processingResolution'],'scope':'Two actual predicted decompositions, scale fitted against source. No true target relight. Removing residual can erase genuine emission; gain routes preserve source texture but may retain baked light.'},indent=2))
print(json.dumps({'rows':rows},indent=2))

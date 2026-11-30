"""Known shadow/reflectance test; no invented metrics for real images."""
import json
import sys
from pathlib import Path
import numpy as np
from scipy.optimize import nnls
from PIL import Image,ImageDraw,ImageFont,ImageOps
root=Path(__file__).resolve().parents[2]
out=root/'.tmp/relight-intrinsic-lighting-2026-11-30'
suffix=('-steps20'if '--steps20'in sys.argv else'')+('-res768'if '--res768'in sys.argv else'')
report=json.loads((out/f'synthetic-model-report{suffix}.json').read_text())
sample=report['samples'][0]
truth=np.load(out/'analytic-shadow-texture-truth.npz')
source,albedo,normal,target,shadow,inside=[truth[key]for key in ['source','albedo','normal','target','shadow','inside']]
maps={key:np.fromfile(out/spec['file'],np.float32).reshape(spec['height'],spec['width'],3)for key,spec in sample['files'].items()}
A,S,R=maps['albedo'],maps['shading'],maps['residual']
paint_luma=albedo@np.array([.2126,.7152,.0722],np.float32)
pred_luma=A@np.array([.2126,.7152,.0722],np.float32)
valid=inside&(shadow>.9)
scale=float(np.median(paint_luma[valid]/np.maximum(pred_luma[valid],1e-5)))
scaled=A*scale
light=np.array([.65,.1,.7],np.float32);light/=np.linalg.norm(light)
target_shading=.25+.75*np.maximum(normal@light,0)
direct=source.copy();direct[inside]=(scaled*target_shading[:,:,None])[inside]
shaded=inside&(shadow<.5)
unshaded=inside&(shadow>.9)
metrics={'steps':report['steps'],'processingResolution':report['processingResolution'],'albedoScale':scale,'albedoLinearMaeInShadow':float(np.abs(scaled-albedo)[shaded].mean()),'albedoLinearMaeOutsideShadow':float(np.abs(scaled-albedo)[unshaded].mean()),'targetRelightLinearMae':float(np.abs(direct-target)[inside].mean()),'scope':'Known synthetic textured sphere, true geometry used to render predicted albedo. Target error measures this controlled example, not general model performance.'}
high=(paint_luma>np.median(paint_luma[inside]))&unshaded
low=(paint_luma<np.median(paint_luma[inside]))&unshaded
metrics['truePaintContrast']=float(np.mean(paint_luma[high])-np.mean(paint_luma[low]))
metrics['predictedPaintContrast']=float(np.mean(pred_luma[high])*scale-np.mean(pred_luma[low])*scale)
# Additional paths use only the input image to fit arbitrary shading/residual scales.
# Known target geometry/light is supplied equally to every rendering path.
indexes=np.flatnonzero(inside)
predictors=np.stack([(A*S).reshape(-1,3)[indexes].flatten(),R.reshape(-1,3)[indexes].flatten()],axis=-1)
fit_scale,_=nnls(predictors.astype(np.float64),source.reshape(-1,3)[indexes].flatten().astype(np.float64))
ratio_gain=target_shading[:,:,None]/np.maximum(S*fit_scale[0],.05)
ratio_output=source*ratio_gain
residual_output=np.maximum(source-R*fit_scale[1],0)*ratio_gain
metrics['sourceShadingRatioTargetMae']=float(np.abs(ratio_output-target)[inside].mean())
metrics['residualSubtractedTargetMae']=float(np.abs(residual_output-target)[inside].mean())
def save(data,file):Image.fromarray((np.clip(data,0,1)**(1/2.2)*255).round().astype(np.uint8)).save(out/file)
save(direct,f'analytic-shadow-texture-relit{suffix}.png')
gt=source.copy();gt[inside]=albedo[inside]
save(gt,'analytic-shadow-texture-true-albedo.png')
scaled_display=source.copy();scaled_display[inside]=scaled[inside]
save(scaled_display,f'analytic-shadow-texture-estimated-albedo{suffix}.png')
font=ImageFont.truetype('C:/Windows/Fonts/msyh.ttc',18)
small=ImageFont.truetype('C:/Windows/Fonts/msyh.ttc',14)
columns=[('analytic-shadow-texture-source.png','输入：纹理 + 硬阴影'),('analytic-shadow-texture-true-albedo.png','真值：材质纹理'),(f'analytic-shadow-texture-estimated-albedo{suffix}.png','模型去光底色'),(f'analytic-shadow-texture-relit{suffix}.png','已知法线 + 预测底色'),('analytic-shadow-texture-target.png','目标真值')]
canvas=Image.new('RGB',(1350,362),'#f5f5f6');draw=ImageDraw.Draw(canvas)
draw.text((12,10),f'去阴影与保纹理的解析检验 · Marigold {report["steps"]}步 / {report["processingResolution"]}px处理',fill='#141416',font=font)
draw.text((12,39),'预测底色仅用未遮阴区域标定统一尺度，未按像素使用真值修正。',fill='#52525b',font=small)
for x,(file,label)in enumerate(columns):
    draw.text((12+x*267,68),label,fill='#141416',font=small)
    canvas.paste(Image.open(out/file).convert('RGB').resize((256,256)),(12+x*267,94))
canvas.save(out/f'synthetic-intrinsic-sheet{suffix}.png')
(out/f'synthetic-evaluation{suffix}.json').write_text(json.dumps(metrics,indent=2))
print(json.dumps(metrics,indent=2))

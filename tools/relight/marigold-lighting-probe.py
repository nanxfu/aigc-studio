"""Pinned official intrinsic lighting model, used as a slow one-time CPU quality reference."""
import hashlib
import json
import os
import sys
import time
from pathlib import Path
from urllib.request import urlopen

root = Path(__file__).resolve().parents[2]
out = root / '.tmp/relight-intrinsic-lighting-2026-11-30'
out.mkdir(parents=True, exist_ok=True)
sys.path.insert(0, str(root / '.tmp/relight-normal-diagnostics-2026-11-29/python-deps'))
os.environ.setdefault('USE_TF', '0')
os.environ.setdefault('HF_HUB_DISABLE_XET', '1')
os.environ.setdefault('HF_HUB_DOWNLOAD_TIMEOUT', '120')
import numpy as np
import torch
from PIL import Image
from huggingface_hub import snapshot_download

repo, revision = 'prs-eth/marigold-iid-lighting-v1-1', '08c3930bb641abf786ba44ce92547507ebefbc16'
steps=int(sys.argv[sys.argv.index('--steps')+1])if '--steps'in sys.argv else 4
assert 1<=steps<=50
resolution_override=int(sys.argv[sys.argv.index('--resolution')+1])if '--resolution'in sys.argv else None
assert resolution_override is None or resolution_override in [256,512,768]
suffix=(f'-steps{steps}'if steps!=4 else'')+(f'-res{resolution_override}'if resolution_override is not None else'')
model_dir = out / 'model'
if '--download-only' in sys.argv:
    print(json.dumps({'phase':'download','repo':repo,'revision':revision}),flush=True)
    snapshot_download(repo,revision=revision,local_dir=model_dir,allow_patterns=['*.json','*.txt','README.md','tokenizer/*','*.fp16.safetensors'],max_workers=3)
    with urlopen(f'https://huggingface.co/api/models/{repo}/revision/{revision}?blobs=true',timeout=30)as response:
        metadata=json.load(response)
    checks=[]
    for file in model_dir.rglob('*.safetensors'):
        digest=hashlib.sha256()
        with file.open('rb')as handle:
            for chunk in iter(lambda:handle.read(8*1024*1024),b''):digest.update(chunk)
        name=file.relative_to(model_dir).as_posix()
        remote=next(item for item in metadata['siblings']if item['rfilename']==name)
        assert digest.hexdigest()==remote['lfs']['sha256']and file.stat().st_size==remote['size']
        checks.append({'file':name,'bytes':file.stat().st_size,'sha256':digest.hexdigest(),'pinnedLfsMatches':True})
    (out/'weights.json').write_text(json.dumps({'repo':repo,'revision':revision,'license':metadata.get('cardData',{}).get('license'),'weights':checks},indent=2))
    print(json.dumps({'phase':'downloaded','weights':checks}),flush=True)
    sys.exit(0)

from diffusers import MarigoldIntrinsicsPipeline
torch.set_num_threads(8)
torch.set_num_interop_threads(1)
started=time.perf_counter()
print(json.dumps({'phase':'loading','device':'CPU','dtype':'float32 from published fp16 variant'}),flush=True)
pipe=MarigoldIntrinsicsPipeline.from_pretrained(str(model_dir),variant='fp16',torch_dtype=torch.float32,local_files_only=True).to('cpu')
pipe.set_progress_bar_config(disable=True)
manifest=json.loads((root/'.tmp/relight-quality-preview-2026-11-30/manifest.json').read_text())
report={'repo':repo,'revision':revision,'device':'CPU','dtype':'float32','weightVariant':'fp16','threads':8,'steps':steps,'processingResolution':512,'loadMs':(time.perf_counter()-started)*1000,'targetProperties':pipe.target_properties,'samples':[],'scope':'Actual official intrinsic model used once per image as a quality reference; not within a 1-second first preparation budget. Raw linear outputs, not display visualisations, drive relighting.'}
if resolution_override is not None:report['processingResolution']=resolution_override
synthetic='--synthetic-only'in sys.argv
fixtures=[f for f in manifest['fixtures']if f['name']in ['portrait','diorama']]
if synthetic:
    size=256
    y,x=np.mgrid[:size,:size].astype(np.float32)
    u,v=(x+.5)/size,(y+.5)/size
    nx=(u-.5)/.34;ny=-(v-.5)/.34
    rr=nx*nx+ny*ny
    inside=rr<1
    normal=np.stack([nx,ny,np.sqrt(np.maximum(0,1-rr))],axis=-1)
    light=np.array([-.5,.4,.7],np.float32);light/=np.linalg.norm(light)
    target_light=np.array([.65,.1,.7],np.float32);target_light/=np.linalg.norm(target_light)
    old=.25+.75*np.maximum(normal@light,0)
    target_shading=.25+.75*np.maximum(normal@target_light,0)
    # Distinct known paint pattern plus a cast-shadow strip. Flat source RGB
    # alone cannot guarantee that a dark strip means shadow rather than paint.
    shadow=np.where((u>.40)&(u<.57),.28,1)
    paint=np.where(((np.floor(u*38)+np.floor(v*38))%2)==0,.72,1)
    albedo=np.stack([.46*paint,.29*paint,.13*paint],axis=-1)
    source=np.full((size,size,3),.7,np.float32)
    source[inside]=(albedo*old[:,:,None]*shadow[:,:,None])[inside]
    truth=np.full_like(source,.7)
    truth[inside]=(albedo*target_shading[:,:,None])[inside]
    source_path=out/'analytic-shadow-texture-source.png'
    Image.fromarray((np.clip(source,0,1)**(1/2.2)*255).round().astype(np.uint8)).save(source_path)
    Image.fromarray((np.clip(truth,0,1)**(1/2.2)*255).round().astype(np.uint8)).save(out/'analytic-shadow-texture-target.png')
    np.savez(out/'analytic-shadow-texture-truth.npz',source=source,albedo=albedo,normal=normal,target=truth,shadow=shadow,inside=inside)
    fixtures=[{'name':'analytic-shadow-texture','source':str(source_path.relative_to(root))}]
    report['processingResolution']=resolution_override or 256
for fixture in fixtures:
    name=fixture['name']
    with Image.open(root/fixture['source'])as original:image=original.convert('RGB')
    resolution=report['processingResolution']
    print(json.dumps({'phase':'inference','name':name,'steps':steps,'resolution':resolution}),flush=True)
    started=time.perf_counter()
    with torch.inference_mode():
        prediction=pipe(image,num_inference_steps=steps,ensemble_size=1,processing_resolution=resolution,match_input_resolution=synthetic or resolution_override is not None,generator=torch.Generator(device='cpu').manual_seed(12345)).prediction
    elapsed=(time.perf_counter()-started)*1000
    assert prediction.ndim==4 and prediction.shape[0]==3 and prediction.shape[-1]==3 and np.isfinite(prediction).all(),prediction.shape
    files={}
    for c,key in enumerate(pipe.target_properties['target_names']):
        values=prediction[c].astype(np.float32)
        file=out/f'{name}-{key}{suffix}.f32';values.tofile(file)
        files[key]={'file':file.name,'width':values.shape[1],'height':values.shape[0],'bytes':file.stat().st_size,'sha256':hashlib.sha256(file.read_bytes()).hexdigest(),'min':float(values.min()),'max':float(values.max())}
        display=values/max(float(values.max()),1e-6)if pipe.target_properties[key].get('up_to_scale')else values
        Image.fromarray((np.clip(display,0,1)**(1/2.2)*255).round().astype(np.uint8)).save(out/f'{name}-{key}{suffix}.png')
    row={'name':name,'source':fixture['source'],'elapsedMs':elapsed,'files':files}
    report['samples'].append(row)
    (out/(f'synthetic-model-report{suffix}.json'if synthetic else f'report{suffix}.json')).write_text(json.dumps(report,indent=2))
    print(json.dumps({'phase':'complete','name':name,'elapsedMs':elapsed,'shape':list(prediction.shape)}),flush=True)

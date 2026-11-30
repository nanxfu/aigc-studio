"""Build alignment-checked browser tensors from the already frozen model predictions."""
import hashlib
import json
from pathlib import Path

import numpy as np
from PIL import Image

root = Path(__file__).resolve().parents[2]
previous = root / '.tmp/relight-normal-diagnostics-2026-11-29'
out = root / '.tmp/relight-quality-preview-2026-11-30'
(out / 'assets').mkdir(parents=True, exist_ok=True)
report = json.loads((previous / 'report.json').read_text())
fixtures = []

def sha(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()

for fixture in report['prepared']['fixtures']:
    name = fixture['name']
    spec = next(row for row in report['lotusReport']['samples'] if row['name'] == name and row['resolution'] == 512)
    assert sha(previous / spec['file']) == spec['sha256']
    assert sha(root / fixture['source']) == fixture['hashes'][0]['sha256']
    width, height = spec['width'], spec['height']
    with Image.open(root / fixture['source']) as original:
        rgba = np.asarray(original.convert('RGBA').resize((width, height), Image.Resampling.BILINEAR)).copy()
    normal = np.fromfile(previous / spec['file'], np.float32).reshape(height, width, 3).copy()
    normal[:, :, 0] *= -1
    raw = np.fromfile(root / '.tmp/workshop-spatial-research-2026-11-27' / f'{name}-output.f32', np.float32).reshape(7, 448, 448)
    w, h = fixture['mapWidth'], fixture['mapHeight']
    left, top = (448-w)//2, (448-h)//2
    raw_albedo = np.clip((raw[:3, top:top+h, left:left+w].transpose(1,2,0) + 1) / 2, 0, 1)
    # Match the preceding source-fit prototype's quantized albedo preprocessing.
    albedo = (np.asarray(Image.fromarray((raw_albedo*255).round().astype(np.uint8)).resize((width,height),Image.Resampling.BILINEAR),np.float32)/255)**2.2
    depth = np.fromfile(root / '.tmp/spatial-e0-e2-2026-11-27/references' / f'{fixture["id"]}-da3-depth.f32',np.float32).reshape(fixture['depthHeight'],fixture['depthWidth'])
    depth = np.asarray(Image.fromarray(depth).resize((width,height),Image.Resampling.BILINEAR)).copy()
    buffers = {'rgba':rgba, 'normals':normal, 'albedo':albedo, 'depth':depth}
    files = {}
    for channel, data in buffers.items():
        file = out / 'assets' / f'{name}-{channel}.bin'
        data.tofile(file)
        files[channel] = {'file':f'assets/{file.name}', 'bytes':file.stat().st_size, 'sha256':sha(file)}
    fixtures.append({'name':name,'width':width,'height':height,'source':fixture['source'],'sourceSha256':fixture['hashes'][0]['sha256'],'normalRevision':report['lotusReport']['revision'],'normalConvention':'Lotus x reversed to x-right/y-up/z-viewer diagnostic convention','files':files})
(out / 'manifest.json').write_text(json.dumps({'version':1,'fixtures':fixtures,'scope':'Four frozen repository illustrations. Source/normal/albedo/depth aligned to the Lotus processing resolution. Inference time is excluded from cached browser preparation.'},indent=2))
print(json.dumps({'out':str(out),'fixtures':[{'name':f['name'],'width':f['width'],'height':f['height']} for f in fixtures]}))

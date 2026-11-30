"""Robust low-order source-illumination estimate; keep all source texture in the output."""
import json
import time
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageOps

root = Path(__file__).resolve().parents[2]
previous = root / '.tmp/relight-normal-diagnostics-2026-11-29'
out = root / '.tmp/relight-sourcefit-2026-11-30'
(out / 'renders').mkdir(parents=True, exist_ok=True)
report = json.loads((previous / 'report.json').read_text())
weights = np.array([.2126, .7152, .0722], np.float32)
rows = []

def linear(file, size):
    with Image.open(file) as image:
        return (np.asarray(image.convert('RGB').resize(size, Image.Resampling.BILINEAR), np.float32) / 255) ** 2.2

def save(image, filename):
    Image.fromarray(np.clip(image, 0, 1).__pow__(1 / 2.2).__mul__(255).round().astype(np.uint8)).save(out / 'renders' / filename)

def basis(normals):
    x, y, z = normals.transpose(2, 0, 1)
    return np.stack([np.ones_like(x), x, y, z, x*y, x*z, y*z, x*x-y*y, 3*z*z-1], axis=-1)

def fit_coefficients(X, Y):
    coefficients = np.zeros(9)
    coefficients[0] = np.median(Y)
    for _ in range(6):
        residual = Y - X @ coefficients
        scale = max(float(np.median(np.abs(residual))) * 1.4826, .05)
        robust_weights = np.minimum(1, 1.5 * scale / np.maximum(np.abs(residual), 1e-6))
        ridge = np.diag([.01] + [25.] * 3 + [80.] * 5)
        coefficients = np.linalg.solve(X.T @ (robust_weights[:,None] * X) + ridge, X.T @ (robust_weights * Y))
    return coefficients

# Independent controlled case: known surface, reflectance, old light and target.
# It tests the correction algebra; it does not validate monocular scene estimates.
rng = np.random.default_rng(12345)
z = rng.uniform(.15,1,16000)
phi = rng.uniform(-np.pi,np.pi,16000)
r = np.sqrt(1-z*z)
known_normals = np.stack([r*np.cos(phi),r*np.sin(phi),z],axis=-1).reshape(100,160,3)
known_basis = basis(known_normals).reshape(-1,9)
old_coefficients = np.array([.75,.20,-.12,.10,0,0,0,.04,0])
target_coefficients = np.array([.75,-.20,.12,.10,0,0,0,.04,0])
old_shading = known_basis @ old_coefficients
new_shading = known_basis @ target_coefficients
estimated_coefficients = fit_coefficients(known_basis, old_shading)
estimated_shading = np.clip(known_basis @ estimated_coefficients,.2,3)
known_albedo = rng.uniform(.1,.5,(16000,3))
captured = known_albedo*old_shading[:,None]
expected = known_albedo*new_shading[:,None]
naive = captured*new_shading[:,None]
corrected = captured*(new_shading/estimated_shading)[:,None]
analytic = {'sourceLightFitMae':float(np.abs(estimated_shading-old_shading).mean()),'naiveTargetLinearRgbMae':float(np.abs(naive-expected).mean()),'correctedTargetLinearRgbMae':float(np.abs(corrected-expected).mean()),'scope':'Known geometry/albedo, illumination within the fitted nine-coefficient family; only validates correction and fitting algebra.'}
assert analytic['correctedTargetLinearRgbMae'] < analytic['naiveTargetLinearRgbMae']*.1, analytic

for fixture in report['prepared']['fixtures']:
    name = fixture['name']
    spec = next(item for item in report['lotusReport']['samples'] if item['name'] == name and item['resolution'] == 512)
    width, height = spec['width'], spec['height']
    source = linear(root / fixture['source'], (width, height))
    normal = np.fromfile(previous / spec['file'], np.float32).reshape(height, width, 3).copy()
    normal[:, :, 0] *= -1
    # Source/estimated-albedo ratio remains an uncertain cue. Fit only nine smooth
    # coefficients; do not copy the intrinsic model's spatial blotches to the source.
    raw = np.fromfile(root / '.tmp/workshop-spatial-research-2026-11-27' / f'{name}-output.f32', np.float32).reshape(7, 448, 448)
    w, h = fixture['mapWidth'], fixture['mapHeight']
    left, top = (448-w)//2, (448-h)//2
    albedo = np.clip((raw[:3, top:top+h, left:left+w].transpose(1,2,0) + 1) / 2, 0, 1)
    albedo = (np.asarray(Image.fromarray((albedo * 255).round().astype(np.uint8)).resize((width,height), Image.Resampling.BILINEAR), np.float32) / 255) ** 2.2
    started = time.perf_counter()
    source_luma, albedo_luma = source @ weights, albedo @ weights
    design = basis(normal)
    ratio = np.clip((source_luma + .02) / (albedo_luma + .02), .15, 4)
    valid = (source_luma > .035) & (source_luma < .75) & (albedo_luma > .04) & (normal[:,:,2] > .15)
    indexes = np.flatnonzero(valid)
    rng = np.random.default_rng(12345)
    indexes = rng.choice(indexes, min(len(indexes), 16000), replace=False)
    X = design.reshape(-1,9)[indexes].astype(np.float64)
    Y = ratio.reshape(-1)[indexes].astype(np.float64)
    coefficients = fit_coefficients(X,Y)
    fitted = np.clip(design @ coefficients, .2, 3)
    fitted /= max(float(np.median(fitted[valid])), 1e-5)
    fit_ms = (time.perf_counter()-started)*1000
    for direction, lx in [('right',.7),('left',-.7)]:
        started = time.perf_counter()
        light = np.array([lx,.25,.65],np.float32)
        light /= np.linalg.norm(light)
        target = .28 + .95*np.maximum((normal @ light + .2) / 1.2,0)
        target /= max(float(np.median(target[valid])),1e-5)
        target_compute_ms = (time.perf_counter()-started)*1000
        # Separate a fit-based correction from a target-only control at equal targets.
        for method in ['target-only','source-fit']:
            method_started = time.perf_counter()
            gain = target if method == 'target-only' else target / fitted
            gain = np.clip(gain,.5,2)
            result = source * gain[:,:,None]
            filename = f'{name}-{direction}-{method}.png'
            save(result,filename)
            rows.append({'name':name,'direction':direction,'method':method,'file':filename,'fitMs':fit_ms,'targetComputeMs':target_compute_ms,'updateAndEncodeMs':target_compute_ms+(time.perf_counter()-method_started)*1000,'fitValidFraction':float(valid.mean()),'fitSamples':len(indexes),'gainClipFraction':float(((gain<=.5001)|(gain>=1.999)).mean()),'highlightClipFraction':float((result.max(-1)>1).mean()),'sourceFitCoefficients':coefficients.tolist()})
    save(source,f'{name}-source.png')
    # Source shading visualisation isolates the globally fitted correction.
    save(np.repeat(np.clip(fitted[:,:,None]*.35,0,1),3,axis=-1),f'{name}-source-shading.png')

font=ImageFont.truetype('C:/Windows/Fonts/msyh.ttc',18)
small=ImageFont.truetype('C:/Windows/Fonts/msyh.ttc',14)
columns=[('source','原图'),('source-shading','拟合旧光照（灰）'),('right-target-only','右灯 / 不抵消旧光'),('right-source-fit','右灯 / 抵消拟合旧光'),('left-source-fit','左灯 / 抵消拟合旧光')]
canvas=Image.new('RGB',(1350,1194),'#f5f5f6')
draw=ImageDraw.Draw(canvas)
draw.text((12,10),'一次估计旧光照，再连续改灯 · 九系数低频模型',fill='#141416',font=font)
draw.text((12,39),'使用近似底色与 Lotus 法线拟合；仍有分解歧义、透明材质和旧硬阴影限制，保留失败例。',fill='#52525b',font=small)
for x,(_,label) in enumerate(columns):
    draw.text((12+x*267,68),label,fill='#141416',font=small)
for y,fixture in enumerate(report['real']):
    for x,(variant,_) in enumerate(columns):
        with Image.open(out/'renders'/f'{fixture["name"]}-{variant}.png') as original:
            tile=ImageOps.contain(original,(256,256))
            canvas.paste(tile,(12+x*267+(256-tile.width)//2,94+y*275))
canvas.save(out/'source-fit-sheet.png')
(out/'report.json').write_text(json.dumps({'rows':rows,'analytic':analytic,'scope':'Robust regularized nine-coefficient irradiance fit using estimated normals and approximate albedo. No target-light ground truth. Timings are CPU sample measurements, not warm p95 or GPU inference speed.'},indent=2))
print(json.dumps({'out':str(out),'analytic':analytic,'fits':[{'name':row['name'],'fitMs':row['fitMs'],'updateAndEncodeMs':row['updateAndEncodeMs'],'highlightClipFraction':row['highlightClipFraction']} for row in rows if row['direction']=='right' and row['method']=='source-fit']},indent=2))

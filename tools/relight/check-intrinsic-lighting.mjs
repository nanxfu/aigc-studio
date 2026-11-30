/** Validate pinned actual inference evidence, linear channels and same-kernel comparison. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..')
const out=path.join(root,'.tmp/relight-intrinsic-lighting-2026-11-30')
const hash=data=>createHash('sha256').update(data).digest('hex')
const weights=JSON.parse(await readFile(path.join(out,'weights.json'),'utf8'))
const report=JSON.parse(await readFile(path.join(out,'report.json'),'utf8'))
const compare=JSON.parse(await readFile(path.join(out,'comparison.json'),'utf8'))
const fit=JSON.parse(await readFile(path.join(out,'sourcefit-comparison.json'),'utf8'))
assert.equal(weights.revision,'08c3930bb641abf786ba44ce92547507ebefbc16')
assert.equal(weights.weights.length,3)
assert.ok(weights.weights.every(row=>row.pinnedLfsMatches&&row.bytes>0))
assert.equal(report.samples.length,2)
assert.deepEqual(report.targetProperties.target_names,['albedo','shading','residual'])
assert.ok(Object.values(report.targetProperties).filter(row=>typeof row==='object'&&!Array.isArray(row)).every(row=>row.prediction_space==='linear'))
for(const sample of report.samples){
  assert.ok(sample.elapsedMs>1000)
  for(const file of Object.values(sample.files)){
    const data=await readFile(path.join(out,file.file))
    assert.equal(data.length,file.width*file.height*3*4)
    assert.equal(hash(data),file.sha256)
    const values=new Float32Array(data.buffer.slice(data.byteOffset,data.byteOffset+data.byteLength))
    assert.ok(values.every(value=>Number.isFinite(value)&&value>=0&&value<=1))
  }
}
assert.equal(compare.rows.length,2)
for(const row of compare.rows){
  assert.equal(row.variants.length,6)
  assert.ok(row.reconstructionLinearMae>.001,'Predicted decomposition is not exact source truth')
  assert.ok(row.variants.filter(v=>v.method!=='direct-albedo').every(v=>v.newClipFraction===0))
}
assert.equal(fit.rows.length,8)
assert.equal(hash(await readFile(path.join(root,'tools/relight/source-light-preview.mjs'))),fit.kernelSha256)
for(const row of fit.rows){
  assert.equal((await readFile(path.join(out,row.file))).length,row.width*row.height*4)
  assert.equal(row.stats.clippedPixels,0)
  assert.ok(row.fitSamples>=16)
}
const synthetic=[]
for(const suffix of ['','-steps20','-res768']){
  const model=JSON.parse(await readFile(path.join(out,`synthetic-model-report${suffix}.json`),'utf8'))
  const evaluation=JSON.parse(await readFile(path.join(out,`synthetic-evaluation${suffix}.json`),'utf8'))
  assert.equal(model.samples.length,1)
  for(const spec of Object.values(model.samples[0].files))assert.equal(hash(await readFile(path.join(out,spec.file))),spec.sha256)
  assert.ok(Number.isFinite(evaluation.targetRelightLinearMae)&&evaluation.targetRelightLinearMae>=0)
  assert.ok(Number.isFinite(evaluation.predictedPaintContrast))
  synthetic.push({steps:model.steps,resolution:model.processingResolution,error:evaluation.targetRelightLinearMae})
}
const model768=JSON.parse(await readFile(path.join(out,'report-res768.json'),'utf8'))
const compare768=JSON.parse(await readFile(path.join(out,'comparison-res768.json'),'utf8'))
const fit768=JSON.parse(await readFile(path.join(out,'sourcefit-comparison-res768.json'),'utf8'))
assert.equal(model768.processingResolution,768)
assert.equal(model768.samples.length,2)
assert.equal(fit768.rows.length,8)
for(const sample of model768.samples)for(const file of Object.values(sample.files)){
  assert.equal(hash(await readFile(path.join(out,file.file))),file.sha256)
  assert.equal(file.width,512,'Recommended processing resolution is resized back to native input dimensions')
}
for(const row of [...compare.rows,...compare768.rows])for(const variant of row.variants){
  const png=await readFile(path.join(out,'renders',variant.file))
  assert.equal(png.subarray(1,4).toString(),'PNG')
}
const low=JSON.parse(await readFile(path.join(out,'synthetic-evaluation.json'),'utf8'))
const recommended=JSON.parse(await readFile(path.join(out,'synthetic-evaluation-res768.json'),'utf8'))
assert.ok(recommended.targetRelightLinearMae<low.targetRelightLinearMae*.6,'Recommended-resolution diagnostic must support the recorded improvement')
console.log(JSON.stringify({verified:true,pinnedWeights:3,actualRealInferences:4,rawLinearChannels:12,intrinsicRelightAblations:24,sameKernelRelights:16,synthetic,scope:'Correct evidence and channel handling; no real target truth or identity guarantee'}))

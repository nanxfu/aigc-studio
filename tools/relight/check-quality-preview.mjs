/** Frozen evidence checks for the actual preview worker and protected output. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..')
const out=path.join(root,'.tmp/relight-quality-preview-2026-11-30')
const report=JSON.parse(await readFile(path.join(out,'report.json'),'utf8'))
const digest=data=>createHash('sha256').update(data).digest('hex')
assert.deepEqual(report.errors,[])
assert.equal(report.real.length,4)
for(const source of report.sources)assert.equal(digest(await readFile(path.join(root,source.file))),source.sha256,'Changed implementation invalidates saved measurements')
for(const fixture of report.manifest.fixtures){
  assert.equal(digest(await readFile(path.join(root,fixture.source))),fixture.sourceSha256)
  for(const file of Object.values(fixture.files)){
    const data=await readFile(path.join(out,file.file))
    assert.equal(data.length,file.bytes)
    assert.equal(digest(data),file.sha256)
  }
}
let renders=0,trajectorySteps=0
for(const fixture of report.real){
  assert.ok(fixture.prepareRoundtripMs>0)
  assert.ok(fixture.prepared.fitSamples>=16)
  assert.ok(fixture.prepared.coefficients.every(Number.isFinite))
  assert.equal(fixture.rows.length,16)
  for(const row of fixture.rows){
    assert.equal(row.alphaChanges,0)
    assert.ok(row.computeMs>0&&row.roundtripMs>=row.computeMs)
    assert.ok(Number.isFinite(row.sourceChangeStopsRms)&&row.sourceChangeStopsRms>.01,'Protected result must still change the light')
    if(row.name!=='unprotected'){
      assert.equal(row.clippedPixels,0)
      assert.equal(row.newSaturatedFraction,0)
    }
    const image=await readFile(path.join(out,'renders',`${fixture.name}-${row.direction}-${row.name}-ev${row.exposure}.png`))
    assert.equal(image.subarray(1,4).toString(),'PNG')
    assert.equal(image.readUInt32BE(16),fixture.prepared.width)
    assert.equal(image.readUInt32BE(20),fixture.prepared.height)
    renders++
  }
  assert.ok(fixture.rows.some(row=>row.name==='unprotected'&&row.exposure===1&&row.clippedPixels>0),'Stress condition must actually overflow without protection')
  assert.equal(fixture.trajectory.length,24)
  assert.ok(fixture.trajectory.every(row=>Number.isFinite(row.meanRedByteDelta)&&row.maxRedByteDelta<32),'No abrupt large step in this fixed smooth light trajectory')
  trajectorySteps+=fixture.trajectory.length
  assert.ok(fixture.timing.roundtripP95Ms<1000,'Current sample must support the stated per-update budget')
  assert.ok(fixture.timing.rAFIntervalP95Ms<50)
  assert.equal(fixture.queue.inputs,30)
  assert.equal(fixture.queue.maxActive,1)
  assert.equal(fixture.queue.started.length,2)
  assert.equal(fixture.queue.published.length,1)
  assert.equal(fixture.queue.published[0].value,29)
}
console.log(JSON.stringify({verified:true,protectedAblationRenders:renders,lightTrajectorySteps:trajectorySteps,actualQueuedInputs:120,actualPublishedLatestResults:4,scope:'Four cached-geometry images in installed Chromium. No broad quality approval, model-runtime or complete UI latency claim.'}))

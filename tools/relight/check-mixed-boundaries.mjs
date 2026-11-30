/** Verify mixed-pixel algebra and explicitly retained baked-light failure cases. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..')
const out=path.join(root,'.tmp/relight-mixed-boundaries-2026-11-30')
const hash=data=>createHash('sha256').update(data).digest('hex')
const prepared=JSON.parse(await readFile(path.join(out,'prepared.json'),'utf8'))
const report=JSON.parse(await readFile(path.join(out,'report.json'),'utf8'))
assert.deepEqual(prepared.errors,[])
assert.equal(prepared.real.length,2)
assert.equal(report.synthetic.length,6)
assert.equal(report.real.length,2)
assert.equal(hash(await readFile(path.join(root,'tools/relight/mixed-boundary-relight.mjs'))),report.implementationSha256)
for(const fixture of prepared.real)for(const file of Object.values(fixture.files)){
  const bytes=await readFile(path.join(out,file.file))
  assert.equal(bytes.length,file.bytes)
  assert.equal(hash(bytes),file.sha256)
}
for(const fixture of report.synthetic){
  for(const key of ['source','direct','corrected','target']){
    const spec=fixture[key]
    assert.equal((await readFile(path.join(out,spec.file))).length,spec.width*spec.height*4)
  }
  if(['soft-disc','strands','fence','low-contrast'].includes(fixture.name)){
    assert.ok(fixture.stats.extended.mixedLinearMae<fixture.stats.direct.mixedLinearMae*.2)
  }else{
    assert.ok(fixture.stats.knownLayerGains.opaqueForegroundLinearMae>.01,'Baked-light failure must not be hidden by evaluating only mixed pixels')
  }
}
for(const fixture of report.real)for(const row of fixture.rows){
  assert.equal(row.alphaChanges,0)
  assert.equal(row.purePixels,row.unchangedPure)
  assert.equal(row.stats.negativeValues,0)
  assert.equal(row.stats.clippedValues,0)
  assert.ok(row.ms>0)
  assert.equal(hash(await readFile(path.join(out,row.direct.file))),row.directInputSha256)
}
console.log(JSON.stringify({verified:true,analyticScenes:6,realFixtures:2,realRelights:4,scope:'Mixed-edge improvement and baked-light limitations verified; no real relight ground truth'}))

/** Validate diagnostic evidence without treating the absence of ground truth as a quality pass. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const out = path.join(root, '.tmp/relight-normal-diagnostics-2026-11-29')
const hash = buffer => createHash('sha256').update(buffer).digest('hex')
const report = JSON.parse(await readFile(path.join(out, 'report.json'), 'utf8'))
assert.deepEqual(report.errors, [])
assert.equal(hash(await readFile(path.join(root, report.sourceFile))), report.originalHash, 'Production renderer differs from the verified baseline')
assert.equal(report.shaderChecks.length, 6)
assert.ok(report.shaderChecks.every(row => row.pass && row.maxByteError <= 1))
assert.equal(report.real.length, 4)
for (const fixture of report.prepared.fixtures) {
  for (const map of fixture.maps) {
    const data = await readFile(path.join(out, map.file))
    assert.equal(data.length, fixture.mapWidth * fixture.mapHeight * 3 * 4)
    assert.equal(hash(data), map.sha256)
  }
}
let renderedImages = 0
for (const row of report.real) {
  assert.equal(row.reproductionMae, 0, 'The original dirty result must reproduce before drawing causal conclusions')
  assert.equal(row.rows.length, 42)
  for (const direction of ['left', 'right']) {
    const rows = row.rows.filter(item => item.direction === direction)
    assert.equal(rows.length, 21)
    assert.equal(new Set(rows.map(item => item.name)).size, rows.length)
    for (const item of rows) {
      const image = await readFile(path.join(out, 'renders', `${row.name}-${direction}-${item.name}.png`))
      assert.equal(image.subarray(1, 4).toString(), 'PNG')
      assert.ok(image.readUInt32BE(16) > 100 && image.readUInt32BE(20) > 100)
      if ('minGain' in item) assert.ok(item.minGain >= .7724 && item.maxGain <= 1.2926)
      renderedImages++
    }
  }
}
assert.equal(report.lotusReport.samples.length, 5)
for (const row of report.lotusReport.samples) {
  const data = await readFile(path.join(out, row.file))
  assert.equal(data.length, row.width * row.height * 3 * 4)
  assert.equal(hash(data), row.sha256)
  assert.ok(row.elapsedMs > 1000, 'This CPU experiment is one-time preparation, not a 1s-per-image performance result')
}
for (const row of report.detailAlbedoReport.rows) assert.equal(hash(await readFile(path.join(out, row.file))), row.sha256)
const synthetic = JSON.parse(await readFile(path.join(out, 'lotus-synthetic-report.json'), 'utf8'))
const conventions = synthetic.samples[0].conventionChecks
assert.equal(conventions.length, 4)
assert.equal([...conventions].sort((a, b) => a.meanAngleDegrees - b.meanAngleDegrees)[0].convention, 'flip-x')
assert.ok(conventions.every(row => row.meanAngleDegrees > 10), 'A convention preference does not establish physically exact predicted normals')
const queue = JSON.parse(await readFile(path.join(out, 'queue-report.json'), 'utf8'))
assert.equal(queue.verified, true)
assert.equal(queue.scenarios[0].uiUpdates, 50)
assert.equal(queue.scenarios[0].computeCalls, 2)
assert.equal(queue.scenarios[0].maximumConcurrent, 1)
console.log(JSON.stringify({ verified: true, analyticShaderCases: 6, diagnosticRenders: renderedImages, lotusRealPredictions: 5, reproducedOldImages: 4, schedulingScenarios: queue.scenarios.length, scope: 'Evidence complete; no all-scene quality or 1s CPU model claim' }))

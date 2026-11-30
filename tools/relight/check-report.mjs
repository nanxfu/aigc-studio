/** Verify experiment evidence, including intended failure findings and harness dimensions. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const out = path.resolve(root, process.argv[2] || '.tmp/relight-research-2026-11-29')
const report = JSON.parse(await readFile(path.join(out, 'browser-report.json'), 'utf8'))
assert.deepEqual(report.errors, [])
assert.equal(report.fixtures.length, 4)
for (const fixture of report.fixtures) for (const input of fixture.hashes) {
  const sha = createHash('sha256').update(await readFile(path.join(root, input.file))).digest('hex')
  assert.equal(sha, input.sha256, `Changed cached input: ${input.file}`)
}
assert.equal(report.modelChecks.length, 2)
for (const check of report.modelChecks) {
  assert.ok(!check.error, check.error)
  assert.equal(check.pass, false, 'This recorded experiment found numerical incompatibility; revise the report if it now passes')
  assert.equal(check.samples.length, check.version === '1.22.0' ? 1 : 4)
  for (const sample of check.samples) {
    assert.deepEqual(sample.dims, [1, 7, 448, 448])
    assert.equal(sample.finiteFraction, 1)
    assert.ok(sample.mae > 0.4, 'Numerical failure finding changed')
    assert.equal(sample.channels.length, 7)
    assert.ok(sample.times.every(ms => Number.isFinite(ms) && ms > 0))
  }
}
assert.equal(report.materialAblations.length, 4)
let renderCount = 0
for (const fixture of report.materialAblations) {
  assert.equal(fixture.rows.length, 14)
  for (const direction of ['left', 'right']) {
    const rows = fixture.rows.filter(row => row.direction === direction)
    assert.equal(rows.length, 7)
    assert.equal(new Set(rows.map(row => row.variant)).size, 7)
    const fast = rows.find(row => row.variant === 'fast')
    const gain = rows.find(row => row.variant === 'gain-only')
    const normal = rows.find(row => row.variant === 'normal-only')
    assert.equal(fast.options.hasPbrNormal, false)
    assert.equal(gain.options.hasPbrNormal, true)
    assert.equal(normal.options.hasPbrNormal, true)
    for (const row of rows) {
      assert.equal(row.options.lightX, direction === 'left' ? 0.14 : 0.86)
      assert.equal(row.options.lightY, 0.28)
      if (row.materialWidth) {
        assert.equal(row.materialWidth, row.width, 'Material must not silently fall back because of a size mismatch')
        assert.equal(row.materialHeight, row.height)
      }
      const name = direction === 'right' ? row.variant : `left-${row.variant}`
      const image = await readFile(path.join(out, 'renders', `${fixture.name}-${name}.png`))
      assert.equal(image.subarray(1, 4).toString(), 'PNG')
      assert.equal(image.readUInt32BE(16), row.width)
      assert.equal(image.readUInt32BE(20), row.height)
      renderCount++
    }
  }
}
assert.equal(report.performance.length, 12)
for (const row of report.performance) {
  assert.equal(row.width, row.edge)
  assert.equal(row.height, row.edge)
  assert.equal(row.frames, 20)
  assert.equal(row.times.length, 24)
  assert.ok(row.p95Ms >= row.medianMs && row.medianMs > 0)
}
for (const sheet of ['contact-sheet.png', 'normal-control-sheet.png']) {
  const image = await readFile(path.join(out, sheet))
  assert.equal(image.readUInt32BE(16), 1500)
  assert.ok(image.readUInt32BE(20) > 1000)
}
console.log(JSON.stringify({ verified: true, fixtures: 4, materialRenders: renderCount, modelComparisons: 5, performanceVariants: 12, modelOutcome: 'numeric incompatibility preserved as a finding' }))

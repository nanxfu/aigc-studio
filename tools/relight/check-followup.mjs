/** Verify equal-amplitude comparisons, analytic correction and real-browser queue evidence. */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const matchedDir = path.join(root, '.tmp/relight-strength-matched-2026-11-29')
const fitDir = path.join(root, '.tmp/relight-sourcefit-2026-11-30')
const matched = JSON.parse(await readFile(path.join(matchedDir, 'report.json'), 'utf8'))
assert.equal(matched.rows.length, 32)
for (const row of matched.rows) {
  assert.ok(Math.abs(row.matchedStopsRms - row.targetStopsRms) < .0001)
  assert.ok(Number.isFinite(row.scale) && row.scale > 0)
  assert.ok(row.pixelClipFraction >= 0 && row.pixelClipFraction <= 1)
  const image = await readFile(path.join(matchedDir, 'renders', row.file))
  assert.equal(image.subarray(1, 4).toString(), 'PNG')
}
const bowl = matched.rows.filter(row => row.name === 'diorama' && row.targetStopsRms === .35)
assert.equal(bowl.length, 4)
const raw = bowl.find(row => row.variant === 'raw')
const lotus = bowl.find(row => row.variant === 'lotus')
assert.ok(lotus.roiHighFrequencyStopsRms < raw.roiHighFrequencyStopsRms, 'The recorded same-amplitude bowl finding must still be supported')
const fit = JSON.parse(await readFile(path.join(fitDir, 'report.json'), 'utf8'))
assert.equal(fit.rows.length, 16)
assert.ok(fit.analytic.correctedTargetLinearRgbMae < fit.analytic.naiveTargetLinearRgbMae * .1)
for (const row of fit.rows) {
  assert.equal(row.sourceFitCoefficients.length, 9)
  assert.ok(row.sourceFitCoefficients.every(Number.isFinite))
  assert.ok(row.fitSamples > 0 && row.updateAndEncodeMs > 0)
  const image = await readFile(path.join(fitDir, 'renders', row.file))
  assert.equal(image.subarray(1, 4).toString(), 'PNG')
}
const browser = JSON.parse(await readFile(path.join(matchedDir, 'browser-load-report.json'), 'utf8'))
assert.deepEqual(browser.errors, [])
assert.equal(browser.scenarios.length, 3)
const rapid = browser.scenarios[0]
assert.equal(rapid.events.length, 50)
assert.equal(rapid.started.length, 2)
assert.equal(rapid.maxActive, 1)
assert.equal(rapid.published.length, 1)
assert.equal(rapid.published[0].value, 49)
assert.ok(rapid.published[0].workMs >= 1000)
assert.ok(rapid.rafP95Ms < 50)
assert.equal(browser.scenarios[1].published[0].context, 'source-b')
assert.equal(browser.scenarios[2].published.length, 0)
console.log(JSON.stringify({ verified: true, matchedRenders: 32, sourceFitRenders: 16, analyticCorrectionCheck: true, browserScenarios: 3, browser: browser.browser, finalInputToVisibleMs: rapid.finalInputToVisibleMs, scope: 'Specific fixed fixtures and workload; no target-light truth for real scenes' }))

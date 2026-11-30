/** Independent behavioral checks for correction, clipping, monotonicity and alpha. */
import assert from 'node:assert/strict'
import { fitSourceCoefficients, prepareSourceLightPreview, renderSourceLightPreview } from './source-light-preview.mjs'

const width = 96, height = 64, count = width * height
const rgba = new Uint8ClampedArray(count * 4), normals = new Float32Array(count * 3), albedo = new Float32Array(count * 3), depth = new Float32Array(count).fill(.3)
for (let i = 0; i < count; i++) {
  const x = i % width, y = Math.floor(i / width), j = i * 3, p = i * 4
  rgba[p] = 30 + x * 2; rgba[p + 1] = 25 + x; rgba[p + 2] = 40 + x
  rgba[p + 3] = Math.round(y / (height - 1) * 255)
  normals[j] = 0; normals[j + 1] = 0; normals[j + 2] = 1
  for (let c = 0; c < 3; c++) albedo[j + c] = (rgba[p + c] / 255) ** 2.2
}
const asset = prepareSourceLightPreview({ width, height, rgba, normals, albedo, depth })
assert.deepEqual(rgba,asset.source,'Preparing an asset copies rather than mutates source pixels')
assert.deepEqual(renderSourceLightPreview(asset, { amount: 0 }).data, rgba, 'Zero effect must recover every source byte including hidden RGB')
for (const exposure of [-2, 0, 2, 8]) {
  const result = renderSourceLightPreview(asset, { exposure, amount: 1, maxStops: 8 })
  assert.equal(result.stats.clippedPixels, 0, 'Protected RGB must remain within the linear display domain')
  for (let i = 0; i < count; i++) assert.equal(result.data[i * 4 + 3], rgba[i * 4 + 3], 'Soft alpha must remain exact')
}
const dark = renderSourceLightPreview(asset, { exposure: -1, amount: 1 })
const bright = renderSourceLightPreview(asset, { exposure: 1, amount: 1 })
for (let i = 0; i < count; i++) for (let c = 0; c < 3; c++) assert.ok(bright.data[i * 4 + c] >= dark.data[i * 4 + c], 'More exposure cannot darken a source channel')
const unsafe = renderSourceLightPreview(asset, { exposure: 8, amount: 1, maxStops: 8, highlightProtection: false })
assert.ok(unsafe.stats.clippedPixels > count / 2, 'The test must contain a real highlight-clipping case')
const invalidIndex = width * 32 + 10
const invalid = new Float32Array(normals); invalid.fill(NaN, invalidIndex * 3, invalidIndex * 3 + 3); invalid[(invalidIndex + 1) * 3 + 2] = -1
const invalidAsset = prepareSourceLightPreview({ width, height, rgba, normals: invalid, albedo, depth })
const invalidRender = renderSourceLightPreview(invalidAsset, { exposure: 2 })
assert.ok(rgba[invalidIndex * 4 + 3] > 0, 'Invalid-normal test must exercise visible, partially transparent pixels')
assert.deepEqual(invalidRender.data.slice(invalidIndex * 4, invalidIndex * 4 + 8), rgba.slice(invalidIndex * 4, invalidIndex * 4 + 8), 'Invalid/backward normals preserve the source under confidence protection')
assert.throws(() => renderSourceLightPreview(asset, { exposure: NaN }), /Non-finite/)
assert.throws(() => prepareSourceLightPreview({ width, height, rgba, normals: new Float32Array(1), albedo, depth }), /Misaligned/)
const first=renderSourceLightPreview(asset,{exposure:.5}),second=renderSourceLightPreview(asset,{exposure:.5})
assert.deepEqual(first.data,second.data,'Identical lighting on the same immutable asset is deterministic')
assert.deepEqual(asset.source,rgba,'Rendering cannot bake edits back into the source or accumulate version drift')

// Known first-order illumination fit. Compare held-out directions rather than the training data.
const samples = [], known = [.8, .12, -.09, .15, 0, 0, 0, 0, 0]
const features = (x, y, z) => [1, x, y, z, x*y, x*z, y*z, x*x-y*y, 3*z*z-1]
for (let i = 0; i < 12000; i++) {
  const z = .1 + .9 * ((i * .61803398875) % 1), angle = i * 2.3999632297, r = Math.sqrt(1-z*z)
  const b = features(r*Math.cos(angle), r*Math.sin(angle), z)
  samples.push({ basis: b, value: b.reduce((sum,v,c) => sum + v*known[c],0) })
}
const coeff = fitSourceCoefficients(samples)
let heldoutMae = 0
for (let i = 0; i < 1000; i++) {
  const z = .12 + .85 * ((i * .754877666) % 1), angle = i * 1.836, r = Math.sqrt(1-z*z)
  const b = features(r*Math.cos(angle), r*Math.sin(angle), z)
  heldoutMae += Math.abs(b.reduce((sum,v,c) => sum + v*(coeff[c]-known[c]),0))
}
heldoutMae /= 1000
assert.ok(heldoutMae < .01, 'Held-out analytic illumination must remain accurate with ridge fitting')
console.log(JSON.stringify({ verified: true, cases: ['zero effect identity','soft alpha','highlight bound','exposure monotonicity','invalid geometry fallback','misaligned inputs','held-out illumination fit'], heldoutMae }))

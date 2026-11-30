/** Quality-first research preview. Prepare geometry/source light once, relight cached RGB. */
const clamp = (v, a, b) => Math.max(a, Math.min(b, v))
const smooth = (a, b, v) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t) }
const luma = (r, g, b) => r * .2126 + g * .7152 + b * .0722
const basis = (x, y, z) => [1, x, y, z, x * y, x * z, y * z, x * x - y * y, 3 * z * z - 1]
const median = values => { const v = [...values].sort((a, b) => a - b); return v.length ? v[Math.floor(v.length / 2)] : 1 }
const dot = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0)

function solve(matrix, rhs) {
  const a = matrix.map((row, i) => [...row, rhs[i]])
  for (let c = 0; c < 9; c++) {
    let pivot = c
    for (let r = c + 1; r < 9; r++) if (Math.abs(a[r][c]) > Math.abs(a[pivot][c])) pivot = r
    ;[a[c], a[pivot]] = [a[pivot], a[c]]
    if (Math.abs(a[c][c]) < 1e-10) return [1, 0, 0, 0, 0, 0, 0, 0, 0]
    const divisor = a[c][c]
    for (let k = c; k <= 9; k++) a[c][k] /= divisor
    for (let r = 0; r < 9; r++) if (r !== c) {
      const factor = a[r][c]
      for (let k = c; k <= 9; k++) a[r][k] -= factor * a[c][k]
    }
  }
  return a.map(row => row[9])
}

/** Robust ridge fit also exported for independent known-geometry verification. */
export function fitSourceCoefficients(samples) {
  if (samples.length < 16) return [1, 0, 0, 0, 0, 0, 0, 0, 0]
  let coefficients = [median(samples.map(s => s.value)), 0, 0, 0, 0, 0, 0, 0, 0]
  for (let iteration = 0; iteration < 6; iteration++) {
    const residuals = samples.map(s => s.value - dot(s.basis, coefficients))
    const scale = Math.max(median(residuals.map(Math.abs)) * 1.4826, .05)
    const matrix = Array.from({ length: 9 }, () => Array(9).fill(0)), rhs = Array(9).fill(0)
    for (let i = 0; i < samples.length; i++) {
      const weight = Math.min(1, 1.5 * scale / Math.max(Math.abs(residuals[i]), 1e-6))
      const sample = samples[i]
      for (let r = 0; r < 9; r++) {
        rhs[r] += sample.basis[r] * weight * sample.value
        for (let c = 0; c < 9; c++) matrix[r][c] += sample.basis[r] * weight * sample.basis[c]
      }
    }
    for (let r = 0; r < 9; r++) matrix[r][r] += r === 0 ? .01 : r <= 3 ? 25 : 80
    coefficients = solve(matrix, rhs)
  }
  return coefficients
}

/** normals: float xyz in x-right/y-up/z-viewer coordinates; albedo: linear float RGB. */
export function prepareSourceLightPreview({ width, height, rgba, normals, albedo, depth, smoothNormals = true }) {
  const count = width * height
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || count > 4096 * 4096) throw new Error('Invalid dimensions')
  if (rgba?.length !== count * 4 || normals?.length !== count * 3 || albedo?.length !== count * 3 || depth?.length !== count) throw new Error('Misaligned preview inputs')
  const linear = new Float32Array(count * 3), normal = new Float32Array(count * 3)
  const confidence = new Float32Array(count), emission = new Float32Array(count), sourceLight = new Float32Array(count)
  const boundaryRisk = new Float32Array(count)
  const source = new Uint8ClampedArray(rgba), validNormals = new Uint8Array(count)
  for (let i = 0; i < count; i++) {
    const j = i * 3, p = i * 4
    for (let c = 0; c < 3; c++) linear[j + c] = (source[p + c] / 255) ** 2.2
    const x = normals[j], y = normals[j + 1], z = normals[j + 2], len = Math.hypot(x, y, z)
    validNormals[i] = Number.isFinite(len) && len > .1 && z > 0 && Number.isFinite(depth[i]) ? 1 : 0
    normal[j] = validNormals[i] ? x / len : 0
    normal[j + 1] = validNormals[i] ? y / len : 0
    normal[j + 2] = validNormals[i] ? z / len : 1
    const mx = Math.max(source[p], source[p + 1], source[p + 2]) / 255
    const mn = Math.min(source[p], source[p + 1], source[p + 2]) / 255
    emission[i] = smooth(.68, .96, luma(source[p] / 255, source[p + 1] / 255, source[p + 2] / 255)) * smooth(.2, .6, (mx - mn) / Math.max(mx, 1e-6))
  }
  const filtered = new Float32Array(normal)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = y * width + x, j = i * 3
    if (!validNormals[i]) continue
    let sx = 0, sy = 0, sz = 0, sum = 0, variance = 0, depthJump = 0, normalJump = 0
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      const xx = x + dx, yy = y + dy
      if (xx < 0 || xx >= width || yy < 0 || yy >= height) continue
      const k = yy * width + xx, q = k * 3
      if (!validNormals[k] || source[k * 4 + 3] < 16) {
        if (Math.abs(dx) + Math.abs(dy) === 1) boundaryRisk[i] = 1
        continue
      }
      const dd = Math.abs(depth[k] - depth[i])
      if (Math.abs(dx) + Math.abs(dy) === 1) depthJump = Math.max(depthJump, dd)
      const nd = clamp(normal[j] * normal[q] + normal[j + 1] * normal[q + 1] + normal[j + 2] * normal[q + 2], -1, 1)
      if (Math.abs(dx) + Math.abs(dy) === 1) normalJump = Math.max(normalJump, 1 - nd)
      const weight = Math.exp(-(dx * dx + dy * dy) / 6 - (dd / .025) ** 2 - ((1 - nd) / .15) ** 2)
      sx += normal[q] * weight; sy += normal[q + 1] * weight; sz += normal[q + 2] * weight; sum += weight
      variance += (1 - nd) * weight
    }
    const len = Math.hypot(sx, sy, sz)
    if (smoothNormals && len > 1e-6) { filtered[j] = sx / len; filtered[j + 1] = sy / len; filtered[j + 2] = sz / len }
    confidence[i] = smooth(.04, .22, normal[j + 2]) * (1 - .7 * smooth(.035, .13, depthJump)) * (1 - .65 * smooth(.03, .15, variance / Math.max(sum, 1e-6)))
    boundaryRisk[i] = Math.max(boundaryRisk[i], smooth(.035, .12, depthJump), smooth(.04, .2, normalJump), 1 - smooth(16, 250, source[i * 4 + 3]))
  }
  // Expand uncertain silhouettes before feathering. A single-pixel confidence
  // dip leaves a bright/dark rim when adjacent geometry is inconsistently lit.
  const expanded = new Float32Array(count), feathered = new Float32Array(count)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    let risk = 0
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      const xx = clamp(x + dx, 0, width - 1), yy = clamp(y + dy, 0, height - 1)
      risk = Math.max(risk, boundaryRisk[yy * width + xx])
    }
    expanded[y * width + x] = risk
  }
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    let sum = 0, total = 0
    for (let dx = -3; dx <= 3; dx++) { const weight = 4 - Math.abs(dx); sum += expanded[y * width + clamp(x + dx, 0, width - 1)] * weight; total += weight }
    feathered[y * width + x] = sum / total
  }
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    let sum = 0, total = 0
    for (let dy = -3; dy <= 3; dy++) { const weight = 4 - Math.abs(dy); sum += feathered[clamp(y + dy, 0, height - 1) * width + x] * weight; total += weight }
    boundaryRisk[y * width + x] = clamp(sum / total, 0, 1)
  }
  const samples = [], stride = Math.max(1, Math.ceil(count / 16000)), neutralValues = []
  for (let i = 0; i < count; i += stride) {
    const j = i * 3, p = i * 4
    const lum = luma(linear[j], linear[j + 1], linear[j + 2])
    const aLum = luma(albedo[j], albedo[j + 1], albedo[j + 2])
    if (!Number.isFinite(aLum) || lum < .035 || lum > .75 || aLum <= .04 || source[p + 3] < 250 || confidence[i] < .55 || emission[i] > .3) continue
    const features = basis(filtered[j], filtered[j + 1], filtered[j + 2])
    samples.push({ basis: features, value: clamp((lum + .02) / (aLum + .02), .15, 4) })
    neutralValues.push(.28 + .95 * clamp((filtered[j + 2] + .2) / 1.2, 0, 1))
  }
  const coefficients = fitSourceCoefficients(samples), fittedValues = []
  for (let i = 0; i < count; i++) {
    const j = i * 3
    sourceLight[i] = clamp(dot(basis(filtered[j], filtered[j + 1], filtered[j + 2]), coefficients), .2, 3)
    if (i % stride === 0 && confidence[i] > .55 && source[i * 4 + 3] > 250) fittedValues.push(sourceLight[i])
  }
  const fitScale = median(fittedValues)
  for (let i = 0; i < count; i++) sourceLight[i] /= Math.max(fitScale, 1e-6)
  return { width, height, source, linear, normals: filtered, confidence, boundaryRisk, depth: new Float32Array(depth), validNormals, emission, sourceLight, coefficients, fitSamples: samples.length, neutralScale: median(neutralValues), version: 3 }
}

export function renderSourceLightPreview(asset, { lightX = .7, lightY = .25, lightZ = .65, exposure = 0, amount = .8, maxStops = 1, highlightProtection = true, confidenceProtection = true, compensateSource = true, edgeGainFilter = true } = {}) {
  for (const v of [lightX, lightY, lightZ, exposure, amount, maxStops]) if (!Number.isFinite(v)) throw new Error('Non-finite light parameter')
  const data = new Uint8ClampedArray(asset.source), count = asset.width * asset.height
  if (amount <= 0) return { width: asset.width, height: asset.height, data, stats: { clippedPixels: 0 } }
  const length = Math.hypot(lightX, lightY, lightZ)
  if (length < 1e-8) throw new Error('Zero light direction')
  const lx = lightX / length, ly = lightY / length, lz = lightZ / length
  let clippedPixels = 0, compressedPixels = 0, maxGain = 0, minGain = Infinity
  const gainStops = new Float32Array(count)
  for (let i = 0; i < count; i++) {
    const j = i * 3
    const ndl = asset.normals[j] * lx + asset.normals[j + 1] * ly + asset.normals[j + 2] * lz
    const target = (.28 + .95 * clamp((ndl + .2) / 1.2, 0, 1)) / Math.max(asset.neutralScale, 1e-6)
    const sourceLight = compensateSource ? asset.sourceLight[i] : 1
    const confidence = confidenceProtection ? asset.confidence[i] * (1 - .8 * asset.emission[i]) : 1
    gainStops[i] = (Math.log2(Math.max(target / sourceLight, 1e-6)) + exposure) * clamp(amount, 0, 2) * confidence
  }
  for (let i = 0; i < count; i++) {
    const j = i * 3, p = i * 4
    if (data[p + 3] === 0) continue
    let stops = gainStops[i]
    if (edgeGainFilter && confidenceProtection && asset.validNormals[i] && asset.boundaryRisk[i] > .02) {
      const x = i % asset.width, y = Math.floor(i / asset.width)
      let sum = 0, total = 0
      // Interpolate illumination, never source RGB. Similar source colors can
      // share a gain even when mixed boundary pixels have unreliable depth.
      for (let dy = -5; dy <= 5; dy++) for (let dx = -5; dx <= 5; dx++) {
        const xx = x + dx, yy = y + dy
        if (xx < 0 || xx >= asset.width || yy < 0 || yy >= asset.height) continue
        const k = yy * asset.width + xx
        if (!asset.validNormals[k] || asset.source[k * 4 + 3] === 0) continue
        const dr = (asset.source[k * 4] - asset.source[p]) / 255
        const dg = (asset.source[k * 4 + 1] - asset.source[p + 1]) / 255
        const db = (asset.source[k * 4 + 2] - asset.source[p + 2]) / 255
        const weight = Math.exp(-(dx * dx + dy * dy) / 24 - (dr * dr + dg * dg + db * db) / .04) * (.1 + asset.confidence[k])
        sum += gainStops[k] * weight; total += weight
      }
      if (total > 1e-6) stops += (sum / total - stops) * asset.boundaryRisk[i] * .8
    }
    const limit = Math.max(.01, maxStops)
    const requestedGain = 2 ** (limit * Math.tanh(stops / limit))
    let gain = requestedGain
    const peak = Math.max(asset.linear[j], asset.linear[j + 1], asset.linear[j + 2])
    // Hue-preserving rational shoulder, exact identity at gain=1 and monotonic
    // in both source brightness and requested brightening. No per-frame exposure fit.
    if (highlightProtection && gain > 1) gain = gain / (1 + peak * (gain - 1))
    if (gain + 1e-6 < requestedGain) compressedPixels++
    maxGain = Math.max(maxGain, gain); minGain = Math.min(minGain, gain)
    let clipped = false
    for (let c = 0; c < 3; c++) {
      const value = asset.linear[j + c] * gain
      if (value > 1 + 1e-6) clipped = true
      data[p + c] = Math.round(clamp(value, 0, 1) ** (1 / 2.2) * 255)
    }
    if (clipped) clippedPixels++
  }
  return { width: asset.width, height: asset.height, data, stats: { clippedPixels, compressedPixels, minGain, maxGain } }
}

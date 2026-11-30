/** Research-only mixed-pixel compositing. Layer colors are source-lit, not albedo. */
import { pullPush } from '../spatial/soft-ldi.mjs'
const clamp = (v, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, v))
const luminance = (r, g, b) => .2126 * r + .7152 * g + .0722 * b

/** Derive layer gain extensions from confident pure pixels, without true alpha or light access. */
export function prepareLayerGains({ width, height, source, relit, alpha, trusted = .98 }) {
  const n = width * height, gains = new Float32Array(n), fw = new Float32Array(n), bw = new Float32Array(n)
  if (source.length !== n * 4 || relit.length !== n * 4 || alpha.length !== n) throw new Error('Misaligned gain inputs')
  let fgCount = 0, bgCount = 0
  for (let i = 0; i < n; i++) {
    const j = i * 4
    const src = luminance((source[j] / 255) ** 2.2, (source[j+1] / 255) ** 2.2, (source[j+2] / 255) ** 2.2)
    const dst = luminance((relit[j] / 255) ** 2.2, (relit[j+1] / 255) ** 2.2, (relit[j+2] / 255) ** 2.2)
    gains[i] = clamp((dst + 1e-5) / (src + 1e-5), .25, 4)
    if (alpha[i] >= trusted && src > .01) { fw[i] = 1; fgCount++ }
    if (alpha[i] <= 1 - trusted && src > .01) { bw[i] = 1; bgCount++ }
  }
  // No confident layer => preserve the direct result instead of inventing one.
  if (!fgCount || !bgCount) return null
  return { foreground: pullPush(gains, fw, width, height, 1), background: pullPush(gains, bw, width, height, 1), direct: gains, fgCount, bgCount }
}

export function relightMixedBoundary({ width, height, source, direct, alpha, foreground, background, gains }) {
  const n = width * height
  if (source.length !== n*4 || direct.length !== n*4 || foreground.length !== n*3 || background.length !== n*3 || alpha.length !== n) throw new Error('Misaligned layer inputs')
  const data = new Uint8ClampedArray(direct)
  let changedPixels = 0, negativeValues = 0, clippedValues = 0, residualLimitedPixels = 0
  if (!gains) return { width, height, data, stats: { changedPixels, fallback: true } }
  for (let i = 0; i < n; i++) {
    const a = clamp(alpha[i]), j = i * 3, p = i * 4
    if (a <= .001 || a >= .999 || source[p+3] === 0) continue
    let changed = false
    const base = [], residuals = []
    let residualAmount = 1
    for (let c = 0; c < 3; c++) {
      const f = foreground[j+c], b = background[j+c]
      base[c] = a*f*gains.foreground[i] + (1-a)*b*gains.background[i]
      residuals[c] = ((source[p+c]/255)**2.2 - (a*f+(1-a)*b))*gains.direct[i]
      // Bound residual correction as a scalar, avoiding channel-specific clipping.
      if (residuals[c] < 0) residualAmount = Math.min(residualAmount, base[c] / Math.max(-residuals[c],1e-8))
      if (residuals[c] > 0) residualAmount = Math.min(residualAmount, (1-base[c]) / residuals[c])
    }
    residualAmount = clamp(residualAmount)
    if (residualAmount < .9999) residualLimitedPixels++
    for (let c = 0; c < 3; c++) {
      // Keep the decomposition residual so imperfect F/B estimates do not change
      // the source at unit gain. Gains are applied to each source-lit layer.
      const value = base[c] + residuals[c]*residualAmount
      if (value < -1e-6) negativeValues++
      if (value > 1+1e-6) clippedValues++
      const byte = Math.round(clamp(value) ** (1/2.2) * 255)
      changed ||= byte !== data[p+c]
      data[p+c] = byte
    }
    data[p+3] = source[p+3]
    if (changed) changedPixels++
  }
  return { width, height, data, stats: { changedPixels, negativeValues, clippedValues, residualLimitedPixels, fallback: false } }
}

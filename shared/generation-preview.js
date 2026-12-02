/** Bounded, transient JPEG/PNG thumbnails from Worker or the local engine. */
export function generationPreviewOf(value) {
  if (!value || typeof value !== 'object') return null
  const encoded = typeof value.image_b64 === 'string' ? value.image_b64 : ''
  const mime = value.mime === 'image/png' ? 'image/png' : 'image/jpeg'
  const url = encoded ? `data:${mime};base64,${encoded}` : value.url
  if (typeof url !== 'string') return null
  // Native sd.cpp projections are lossless PNGs (up to 256²), unlike the Worker's JPEGs.
  const maxLength = url.startsWith('data:image/png;') ? 384_000 : 48_000
  if (url.length > maxLength || !/^data:image\/(?:jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/.test(url)) return null
  const { width, height, step, steps } = value
  if (![width, height, step, steps].every(Number.isFinite)
    || width < 1 || height < 1 || width > 256 || height > 256 || steps < 1 || step < 1 || step > steps) return null
  return { url, width, height, step, steps }
}

import { prepareSourceLightPreview, renderSourceLightPreview } from './source-light-preview.mjs'
let asset = null
self.onmessage = ({ data }) => {
  const started = performance.now()
  try {
    if (data.op === 'prepare') {
      asset = prepareSourceLightPreview(data.asset)
      self.postMessage({ id: data.id, ok: true, prepared: { fitSamples: asset.fitSamples, coefficients: asset.coefficients, width: asset.width, height: asset.height, lowConfidenceFraction: asset.confidence.reduce((sum,v) => sum + (v < .5 ? 1 : 0),0) / asset.confidence.length }, computeMs: performance.now()-started })
    } else if (data.op === 'render') {
      if (!asset) throw new Error('Prepare source first')
      const image = renderSourceLightPreview(asset, data.options)
      self.postMessage({ id: data.id, ok: true, image, computeMs: performance.now()-started }, [image.data.buffer])
    } else if (data.op === 'release') {
      asset = null
      self.postMessage({ id: data.id, ok: true, computeMs: performance.now()-started })
    } else throw new Error('Unknown operation')
  } catch (error) { self.postMessage({ id: data.id, ok: false, error: String(error.stack || error) }) }
}

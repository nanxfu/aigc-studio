/** Pixel decoding and deterministic local previews for the asset workshop. */

import React from 'react'

import {
  blendSeamEdgesSafe,
  canUseCanvas,
  canvasDataUrl,
  createCanvas,
  detectPixelGridSafe,
  drawPixels,
  pixelsOfUrl,
  seamMaeSafe,
  sliceSpriteFramesSafe,
  snapPixelArtSafe,
} from './pixels.js'

export function useWorkshopPixels({
  sourceUrl,
  selectedKey,
  testPixels,
  workspaceKey,
  tool,
  params,
  setParams,
  pixelCellPinnedRef,
}) {
  const [detected, setDetected] = React.useState(null)
  const [loadedPixels, setLoadedPixels] = React.useState(null)
  const [pixelLoadFailed, setPixelLoadFailed] = React.useState(false)
  const [spriteFrames, setSpriteFrames] = React.useState(null)
  const [seam, setSeam] = React.useState(null)
  const [livePixelPreview, setLivePixelPreview] = React.useState('')
  const [liveTilePreview, setLiveTilePreview] = React.useState('')
  const [liveTileSeam, setLiveTileSeam] = React.useState(null)

  const sourcePixels = loadedPixels
    && loadedPixels.key === selectedKey
    && loadedPixels.url === sourceUrl
    && loadedPixels.testPixels === testPixels
    ? loadedPixels.pixels
    : null

  /** Pure async decode: leave UI switches alone; only provide RGBA to local operators. */
  React.useEffect(() => {
    setSpriteFrames(null)
    setSeam(null)
    setDetected(null)
    setLivePixelPreview('')
    setLiveTilePreview('')
    setLiveTileSeam(null)
    if (testPixels) {
      setPixelLoadFailed(false)
      setLoadedPixels({ key: selectedKey, url: sourceUrl, testPixels, pixels: testPixels })
      return undefined
    }
    if (!sourceUrl) {
      setPixelLoadFailed(false)
      setLoadedPixels(null)
      return undefined
    }
    setPixelLoadFailed(false)
    setLoadedPixels(null)
    let alive = true
    pixelsOfUrl(sourceUrl, { namespace: workspaceKey }).then((pixels) => {
      if (!alive) return
      if (!pixels) {
        setPixelLoadFailed(true)
        return
      }
      setLoadedPixels({ key: selectedKey, url: sourceUrl, testPixels: null, pixels })
    }, () => {
      if (alive) setPixelLoadFailed(true)
    })
    return () => {
      alive = false
    }
  }, [sourceUrl, selectedKey, testPixels, workspaceKey])

  /** Pixel-aligned live preview (180ms debounce). */
  const pixelParams = params.pixel
  React.useEffect(() => {
    if (tool !== 'pixel-snap' || !sourcePixels || !canUseCanvas()) {
      setLivePixelPreview('')
      return undefined
    }
    let alive = true
    const timer = setTimeout(() => {
      if (!alive) return
      const snapped = snapPixelArtSafe(sourcePixels, { ...pixelParams })
      if (!snapped) return
      const canvas = createCanvas(snapped.width, snapped.height)
      if (!canvas || !drawPixels(canvas, { width: snapped.width, height: snapped.height, data: snapped.data })) return
      const url = canvasDataUrl(canvas)
      if (alive && url) setLivePixelPreview(url)
    }, 180)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [
    tool,
    sourcePixels,
    pixelParams,
  ])

  /** Auto-detect the pixel grid only while the user has not pinned cell size. */
  const pinnedRefBox = React.useRef(pixelCellPinnedRef)
  pinnedRefBox.current = pixelCellPinnedRef
  const pixelAlphaThreshold = params.pixel.alphaThreshold
  React.useEffect(() => {
    if (!sourcePixels || tool !== 'pixel-snap') return
    const grid = detectPixelGridSafe(sourcePixels, { alphaCut: pixelAlphaThreshold })
    setDetected(grid)
    if (grid && grid.cell > 1 && grid.confidence >= 0.55 && !pinnedRefBox.current?.current) {
      setParams((previous) => (previous.pixel.cell === grid.cell
        ? previous
        : { ...previous, pixel: { ...previous.pixel, cell: grid.cell } }))
    }
  }, [sourcePixels, tool, pixelAlphaThreshold, setParams])

  /** Tile seam readout. */
  React.useEffect(() => {
    if (!sourcePixels || tool !== 'tile') return
    setSeam(seamMaeSafe(sourcePixels))
  }, [sourcePixels, tool])

  /** Edge-blend preview with a short debounce. */
  React.useEffect(() => {
    if (tool !== 'tile' || !params.tile.blend || !sourcePixels || !canUseCanvas()) {
      setLiveTilePreview('')
      setLiveTileSeam(null)
      return undefined
    }
    let alive = true
    const timer = setTimeout(() => {
      if (!alive) return
      const processed = blendSeamEdgesSafe(sourcePixels, { borderRatio: params.tile.blendRatio })
      if (!processed) return
      const nextSeam = seamMaeSafe(processed)
      const canvas = createCanvas(processed.width, processed.height)
      if (!canvas || !drawPixels(canvas, { width: processed.width, height: processed.height, data: processed.data })) return
      const url = canvasDataUrl(canvas)
      if (alive) {
        if (url) setLiveTilePreview(url)
        if (nextSeam) setLiveTileSeam(nextSeam)
      }
    }, 120)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [tool, sourcePixels, params.tile.blend, params.tile.blendRatio])

  /** Sprite sheet slicing. */
  React.useEffect(() => {
    if (!sourcePixels || tool !== 'sprite-slice') return
    setSpriteFrames(sliceSpriteFramesSafe(sourcePixels, {
      rows: params.sprite.rows,
      cols: params.sprite.cols,
      trimAlpha: params.sprite.trimAlpha,
    }))
  }, [sourcePixels, tool, params.sprite.rows, params.sprite.cols, params.sprite.trimAlpha])

  return {
    detected,
    setDetected,
    sourcePixels,
    pixelLoadFailed,
    spriteFrames,
    setSpriteFrames,
    seam,
    setSeam,
    livePixelPreview,
    liveTilePreview,
    liveTileSeam,
  }
}

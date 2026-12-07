/**
 * 成图舞台归因热力图 Canvas 叠层（M3）：
 *  - 编辑器悬停词/短语 → 叠加一层纯 Canvas 渲染的安全灯橙（`#e6613e`）柔光热力蒙版；
 *  - 按住 Alt 或开启「检视归因」点击画面区域 → 反向计算该像素响应 Top-3 词，回调高亮左侧编辑器 span。
 */

import React from 'react'

/** 解码 `64×64 uint8` base64 热力图为 Uint8Array。 */
export function decodeHeatmapBase64(b64) {
  if (typeof b64 !== 'string' || !b64) return null
  try {
    const bin = atob(b64)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i)
    return out
  } catch {
    return null
  }
}

/** 计算归一化画布坐标 `(nx, ny) ∈ [0, 1]^2` 上响应最高的 Top-K 词。 */
export function topTokensAtPoint(tokens, nx, ny, grid = 64, limit = 3) {
  if (!Array.isArray(tokens) || tokens.length === 0) return []
  const gx = Math.max(0, Math.min(grid - 1, Math.floor(nx * grid)))
  const gy = Math.max(0, Math.min(grid - 1, Math.floor(ny * grid)))
  const idx = gy * grid + gx
  const scored = []
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]
    const buf = tok?._decoded || decodeHeatmapBase64(tok?.map)
    if (!buf || idx >= buf.length) continue
    const val = buf[idx] / 255
    if (val <= 0.05) continue
    scored.push({ token: tok, index: i, score: val })
  }
  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, limit)
}

export function AttributionOverlay({
  attribution,
  activeTokenIndex = -1,
  inspectMode = false,
  onPickTokens,
  className = '',
}) {
  const canvasRef = React.useRef(null)
  const grid = Number(attribution?.grid) || 64
  const tokens = React.useMemo(() => {
    const list = Array.isArray(attribution?.tokens) ? attribution.tokens : []
    return list.map((tok) => ({
      ...tok,
      _decoded: decodeHeatmapBase64(tok?.map),
    }))
  }, [attribution])

  React.useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null
    if (!ctx) return
    ctx.clearRect(0, 0, grid, grid)
    if (activeTokenIndex < 0 || activeTokenIndex >= tokens.length) return
    const buf = tokens[activeTokenIndex]?._decoded
    if (!buf || buf.length < grid * grid) return

    const imageData = ctx.createImageData(grid, grid)
    const data = imageData.data
    // 安全灯橙 `#e6613e` = rgb(230, 97, 62)，低阈值以下透明保持画面干净。
    for (let i = 0; i < grid * grid; i += 1) {
      const v = buf[i] / 255
      const alpha = v < 0.22 ? 0 : Math.min(185, Math.round(((v - 0.22) / 0.78) * 185))
      const o = i * 4
      data[o] = 230
      data[o + 1] = 97
      data[o + 2] = 62
      data[o + 3] = alpha
    }
    ctx.putImageData(imageData, 0, 0)
  }, [activeTokenIndex, grid, tokens])

  if (!attribution || tokens.length === 0) return null

  function handlePointer(event) {
    if (!inspectMode && !event.altKey) return
    event.stopPropagation()
    event.preventDefault()
    if (typeof onPickTokens !== 'function') return
    const rect = event.currentTarget.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    const nx = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width))
    const ny = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height))
    const hits = topTokensAtPoint(tokens, nx, ny, grid, 3)
    if (hits.length > 0) onPickTokens(hits)
  }

  return (
    <canvas
      ref={canvasRef}
      width={grid}
      height={grid}
      className={`ofs-attribution-overlay${inspectMode ? ' is-inspect' : ''}${className ? ` ${className}` : ''}`}
      onClick={handlePointer}
      aria-hidden={!inspectMode}
    />
  )
}

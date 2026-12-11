/**
 * 成图舞台白盒归因热力图叠层：
 *  - 编辑器悬停/定位词/短语 → 叠加一层纯 Canvas 渲染的安全灯橙（`#e6613e`）柔光热力蒙版；
 *  - 按住 Alt 或开启「检视归因」点击画面 → 反向计算该像素响应 Top-3 词，回调高亮编辑器 span。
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
export function topTokensAtPoint(tokens, nx, ny, grid = 64, limit = 3, minScore = 0.05) {
  if (!Array.isArray(tokens) || tokens.length === 0) return []
  const gx = Math.max(0, Math.min(grid - 1, Math.floor(nx * grid)))
  const gy = Math.max(0, Math.min(grid - 1, Math.floor(ny * grid)))
  const idx = gy * grid + gx
  const scored = []
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]
    const buf = tok?._decoded || decodeHeatmapBase64(tok?.map)
    if (!buf || idx >= buf.length) continue
    // 乘以该词的相对响应权重，避免低贡献词的独立归一化噪声抢占高命中词。
    const weight = Number.isFinite(Number(tok?.peak)) ? Math.max(0.1, Math.min(1, Number(tok.peak))) : 1
    const val = (buf[idx] / 255) * weight
    if (val <= minScore) continue
    scored.push({ token: tok, index: i, score: val })
  }
  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, limit)
}

/** 预解码 `attribution.tokens` 的 base64 热力图，供叠层绘制与画布 hover 查询复用。 */
export function decodeAttributionTokens(attribution) {
  const list = Array.isArray(attribution?.tokens) ? attribution.tokens : []
  return list.map((tok) => ({
    ...tok,
    _decoded: decodeHeatmapBase64(tok?.map),
  }))
}

export function AttributionOverlay({
  attribution,
  activeTokenIndex = -1,
  inspectMode = false,
  className = '',
}) {
  const canvasRef = React.useRef(null)
  const grid = Number(attribution?.grid) || 64
  const tokens = React.useMemo(() => decodeAttributionTokens(attribution), [attribution])

  React.useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null
    if (!ctx) return

    ctx.clearRect(0, 0, canvas.width, canvas.height)
    if (!inspectMode || activeTokenIndex < 0 || activeTokenIndex >= tokens.length) return
    const activeToken = tokens[activeTokenIndex]
    const buf = activeToken?._decoded
    if (!buf || buf.length < grid * grid) return
    const strength = Number.isFinite(Number(activeToken?.peak))
      ? Math.max(0.28, Math.min(1, Number(activeToken.peak)))
      : 1
    const imageData = ctx.createImageData(grid, grid)
    const data = imageData.data
    // 安全灯橙 `#e6613e` = rgb(230, 97, 62)：对主分布做伽马提亮，避免个别极值像素压暗大片主体热力区。
    for (let i = 0; i < grid * grid; i += 1) {
      const v = buf[i] / 255
      const norm = v < 0.14 ? 0 : Math.pow((v - 0.14) / 0.86, 0.65)
      const alpha = norm <= 0 ? 0 : Math.min(200, Math.round(norm * 200 * strength))
      const o = i * 4
      data[o] = 230
      data[o + 1] = 97
      data[o + 2] = 62
      data[o + 3] = alpha
    }
    ctx.putImageData(imageData, 0, 0)
  }, [activeTokenIndex, grid, inspectMode, tokens])

  if (tokens.length === 0) return null

  return (
    <canvas
      ref={canvasRef}
      width={grid}
      height={grid}
      className={`ofs-attribution-overlay${inspectMode ? ' is-inspect' : ''}${className ? ` ${className}` : ''}`}
      aria-hidden="true"
    />
  )
}

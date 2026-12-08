/**
 * 成图舞台归因叠层（M5）：
 *  - **白盒热力图**：编辑器悬停词/短语 → 叠加一层纯 Canvas 渲染的安全灯橙（`#e6613e`）柔光热力蒙版；
 *    按住 Alt 或开启「检视归因」点击画面 → 反向计算该像素响应 Top-3 词，回调高亮编辑器 span；
 *  - **VLM 框选**：没有白盒数据（云端 API 成图 / 旧图）时，渲染 VLM 返回的 2D BBox，
 *    让「悬停从句 → 画面定位」这条交互在任何算力来源下都成立。
 *
 * 两种模式共用同一块 Canvas：热力图是 64×64 的位图蒙版，BBox 是矢量矩形，
 * 混在一起画会让 `putImageData` 冲掉矢量层，因此按 `mode` 分派而不是叠加绘制。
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

/** 视觉状态 → 框线颜色。漏画用红、部分/画歪用琥珀、命中用安全灯橙与既有热力图同色。 */
export function bboxColorOf(status) {
  if (status === 'miss') return '#e04747'
  if (status === 'partial' || status === 'distorted') return '#e6a13e'
  return '#e6613e'
}

export function AttributionOverlay({
  attribution,
  boxes = [],
  activeBoxIndex = -1,
  activeTokenIndex = -1,
  inspectMode = false,
  onPickTokens,
  className = '',
  width = 0,
  height = 0,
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

  // 有热力图时画位图蒙版；否则退到 VLM 的 BBox 矢量层。
  // 保留原始从句下标 `origIndex`，避免过滤掉 `bbox === null` 的项后导致 `activeBoxIndex` 错位。
  const heatmapMode = tokens.length > 0
  const visibleBoxes = React.useMemo(
    () =>
      Array.isArray(boxes)
        ? boxes
            .map((box, origIndex) => ({ box, origIndex }))
            .filter(({ box }) => Array.isArray(box?.bbox) && box.bbox.length === 4)
        : [],
    [boxes],
  )

  React.useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null
    if (!ctx) return

    if (heatmapMode) {
      ctx.clearRect(0, 0, canvas.width, canvas.height)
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
      return
    }

    // BBox 模式：按归一化 0..1000 坐标换算到画布像素，逐框描边。
    const w = canvas.width
    const h = canvas.height
    ctx.clearRect(0, 0, w, h)
    for (let i = 0; i < visibleBoxes.length; i += 1) {
      const { box, origIndex } = visibleBoxes[i]
      const [x1, y1, x2, y2] = box.bbox
      const px = (x1 / 1000) * w
      const py = (y1 / 1000) * h
      const pw = ((x2 - x1) / 1000) * w
      const ph = ((y2 - y1) / 1000) * h
      if (pw <= 0 || ph <= 0) continue
      const active = origIndex === activeBoxIndex
      ctx.lineWidth = active ? Math.max(3, Math.min(w, h) / 180) : Math.max(2, Math.min(w, h) / 300)
      ctx.strokeStyle = bboxColorOf(box.visualStatus)
      ctx.globalAlpha = active ? 1 : 0.55
      // 描边路径半像素对齐，避免细线被抗锯齿糊成两像素灰边。
      ctx.strokeRect(px + 0.5, py + 0.5, pw - 1, ph - 1)
      if (active) {
        ctx.globalAlpha = 0.12
        ctx.fillStyle = bboxColorOf(box.visualStatus)
        ctx.fillRect(px, py, pw, ph)
      }
    }
    ctx.globalAlpha = 1
  }, [heatmapMode, activeTokenIndex, activeBoxIndex, grid, tokens, visibleBoxes])

  const hasAnything = heatmapMode || visibleBoxes.length > 0
  if (!hasAnything) return null

  // 画布分辨率跟随显示尺寸，否则 BBox 描边在 1024 宽的图上会糊成一团。
  const canvasWidth = heatmapMode ? grid : Math.max(64, Math.round(width || 512))
  const canvasHeight = heatmapMode ? grid : Math.max(64, Math.round(height || 512))

  function handlePointer(event) {
    if (!inspectMode && !event.altKey) return
    event.stopPropagation()
    event.preventDefault()
    if (typeof onPickTokens !== 'function') return
    const rect = event.currentTarget.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    const nx = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width))
    const ny = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height))
    if (heatmapMode) {
      const hits = topTokensAtPoint(tokens, nx, ny, grid, 3)
      if (hits.length > 0) onPickTokens(hits)
      return
    }
    // BBox 模式反查：按包含点击点且面积最小的框优先，方便在嵌套框里精准选中局部元素。
    const px = nx * 1000
    const py = ny * 1000
    const hits = visibleBoxes
      .filter(({ box }) => {
        const [x1, y1, x2, y2] = box.bbox
        return px >= x1 && px <= x2 && py >= y1 && py <= y2
      })
      .map(({ box, origIndex }) => {
        const [x1, y1, x2, y2] = box.bbox
        return { token: box, index: origIndex, score: box.score ?? 1, area: (x2 - x1) * (y2 - y1) }
      })
      .sort((a, b) => a.area - b.area)
      .slice(0, 3)
    if (hits.length > 0) onPickTokens(hits)
  }

  return (
    <canvas
      ref={canvasRef}
      width={canvasWidth}
      height={canvasHeight}
      className={`ofs-attribution-overlay${inspectMode ? ' is-inspect' : ''}${heatmapMode ? '' : ' is-boxes'}${className ? ` ${className}` : ''}`}
      onClick={handlePointer}
      aria-hidden={!inspectMode}
    />
  )
}

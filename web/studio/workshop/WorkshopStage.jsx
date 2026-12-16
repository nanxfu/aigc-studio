/**
 * 工坊预览画布：静态预览（原图 / 工具结果 / 通道 / SVG / 2×2 平铺）与序列帧动画播放。
 *
 * 所有 canvas / Image / requestAnimationFrame 操作都在 useEffect 内，并对环境做判空：
 * Node 渲染测试里没有真实 canvas 时组件照常挂载、结构照常渲染，只是不绘制。
 */

import React from 'react'

import {
  canUseCanvas,
  canvasDataUrl,
  context2d,
  createCanvas,
  drawImage,
  loadImage,
} from './pixels.js'
import { formatText } from '../../logic/format.js'
import { resourceFetch } from '../../api.js'
import { filesOf, hasFilePayload } from '../drag.js'
import { Icon } from '../icons.jsx'
import { CompareSlider } from '../stage/CompareSlider.jsx'
import { useSwapMotion } from '../hooks/useSwapMotion.js'
import { useSlidingThumb } from '../hooks/useSlidingThumb.js'
import { motionAllowed } from '../workMotion.js'
import { SpritePlayer } from './SpritePlayer.jsx'
import { MaterialPreview, materialChannelsOf } from './MaterialPreview.jsx'

/** 预览画布的长边上限：大图按比例缩到可交互尺寸，避免上屏几千万像素。 */
const MAX_PREVIEW_EDGE = 1600
const MIN_ZOOM = 0.5
const MAX_ZOOM = 4
const ZOOM_STEP = 1.2
const FIT_ZOOM = { scale: 1, x: 0, y: 0 }

function isInteractiveShortcutTarget(target) {
  if (!target || typeof target !== 'object') return false
  const tag = String(target.tagName || '').toUpperCase()
  if (['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A'].includes(tag)) return true
  if (target.isContentEditable === true) return true
  return target.getAttribute?.('role') === 'slider'
}

/** 取图片自然尺寸；加载失败 / 环境不支持时为 0。 */
function naturalSizeOf(image) {
  return {
    width: Number(image && (image.naturalWidth || image.width)) || 0,
    height: Number(image && (image.naturalHeight || image.height)) || 0,
  }
}

export function WorkshopStage(props) {
  const {
    t,
    tool,
    preview,
    repeat,
    playing,
    canPlay,
    onTogglePlay,
    channelList,
    activeChannel,
    onChannel,
    tilePreview,
    canTile,
    onToggleTilePreview,
    cell,
    rows,
    cols,
    spriteFrames,
    frameMs,
    sourceWidth,
    sourceHeight,
    sourceUrl,
    originalUrl,
    sourcePath,
    svgStats,
    canCompareSvg,
    compareSvg,
    onToggleCompareSvg,
    onCopySvg,
    previewRatio,
    spatialInteraction,
    spatialCompareUrl,
    canCompareSpatial,
    compareSpatial,
    onToggleCompareSpatial,
    canShowDepth,
    showDepthPreview,
    onToggleDepthPreview,
    onDropFile,
    // 画面下方操作区左侧的接力节点（`Workshop` 决定是否出现、出现哪一个）。
    handoff,
    // 画面上方的轻提示（例如「完整画作可回创作台精修」），由宿主决定是否渲染。
    notice,
  } = props
  const canvasRef = React.useRef(null)
  const stageRef = React.useRef(null)
  const canvasBoxRef = React.useRef(null)
  const svgRef = React.useRef(null)
  const spatialPointerRef = React.useRef(false)
  const spatialLayerRef = React.useRef(null)
  const pointerFrameRef = React.useRef(null)
  const pendingPointRef = React.useRef(null)
  const pointerCallbackRef = React.useRef(null)
  pointerCallbackRef.current = spatialInteraction?.onPointer
  const [jsonText, setJsonText] = React.useState('')
  const [canvasDims, setCanvasDims] = React.useState(null)
  const [zoom, setZoom] = React.useState(FIT_ZOOM)
  const zoomRef = React.useRef(zoom)
  zoomRef.current = zoom
  const [spaceHeld, setSpaceHeld] = React.useState(false)
  const spaceHeldRef = React.useRef(false)
  spaceHeldRef.current = spaceHeld
  const [panning, setPanning] = React.useState(false)
  const panRef = React.useRef(null)
  const [brushCursor, setBrushCursor] = React.useState(null)
  const [draggingFile, setDraggingFile] = React.useState(false)
  const dragDepthRef = React.useRef(0)
  const [tileCompareUrls, setTileCompareUrls] = React.useState(null)
  const viewContext = `${sourcePath || sourceUrl || ''}:${tool}`
  const [materialOwner, setMaterialOwner] = React.useState(null)
  const [spriteView, setSpriteView] = React.useState(null)
  const materialMaps = tool === 'pbr' ? materialChannelsOf(channelList) : null
  const showMaterial = Boolean(materialOwner === viewContext && materialMaps && preview?.type !== 'json')
  const hasSprite = Boolean(tool === 'sprite-slice' && canPlay && spriteFrames?.frames?.length && preview?.type !== 'json')
  const spriteMode = spriteView?.context === viewContext ? spriteView.mode : 'frames'
  const showSprite = hasSprite && spriteMode === 'frames'
  const spriteModeRef = React.useRef(null)
  useSlidingThumb(spriteModeRef, spriteMode)
  React.useEffect(() => { void viewContext; setMaterialOwner(null) }, [viewContext])
  React.useEffect(() => {
    void viewContext
    void activeChannel
    setZoom(FIT_ZOOM)
    panRef.current = null
    setPanning(false)
  }, [viewContext, activeChannel])
  const animateSwap = useSwapMotion()
  // 调参重绘保持即时；只在换作品、通道或平铺视图时确认画面已经切换。
  const previewContext = `${sourceUrl || ''}:${activeChannel || ''}:${Number(repeat) || 1}:${showDepthPreview ? 'depth' : 'main'}`
  const paintedContextRef = React.useRef(null)
  React.useEffect(() => () => {
    if (pointerFrameRef.current !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(pointerFrameRef.current)
  }, [])
  React.useEffect(() => {
    void sourceUrl
    void tool
    void spatialInteraction?.mode
    void spatialInteraction?.brushMode
    spatialPointerRef.current = false
    pendingPointRef.current = null
    setBrushCursor(null)
    spatialLayerRef.current?.removeAttribute('data-interacting')
    if (pointerFrameRef.current !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(pointerFrameRef.current)
    pointerFrameRef.current = null
  }, [sourceUrl, tool, spatialInteraction?.mode, spatialInteraction?.brushMode])

  const previewUrl = preview?.url
  const previewCanvas = preview?.canvas
  const previewFrame = preview?.frame
  const previewType = preview?.type

  // 静态预览：原图 / 工具结果 / 通道图 / 平铺 / GPU 离屏画布直绘。
  React.useEffect(() => {
    void previewFrame
    void sourcePath
    if (!canUseCanvas() || !previewType || previewType === 'empty') return undefined
    if (previewType === 'svg' || previewType === 'json') return undefined
    const canvas = canvasRef.current
    if (!canvas || playing || showSprite || showMaterial) return undefined
    let alive = true
    const changed = paintedContextRef.current !== previewContext
    let cleared = false
    // 切换不同画幅的作品时先清掉旧画布位图，避免新画幅容器框套着旧图像素短暂拉伸。
    if (changed && paintedContextRef.current && canvas.width > 1 && canvas.height > 1) {
      const targetRatio = Number(previewRatio) > 0 ? Number(previewRatio) : 1
      const currentRatio = canvas.width / canvas.height
      if (Math.abs(currentRatio - targetRatio) > 0.01) {
        context2d(canvas)?.clearRect(0, 0, canvas.width, canvas.height)
        cleared = true
      }
    }
    const paintSource = (image) => {
      if (!alive || !image) return
      const size = naturalSizeOf(image)
      if (!size.width || !size.height) return
      const tileRepeat = Math.max(1, Math.floor(Number(repeat) || 1))
      const ratio = Math.min(1, (MAX_PREVIEW_EDGE / tileRepeat) / Math.max(size.width, size.height))
      const tileW = Math.max(1, Math.round(size.width * ratio))
      const tileH = Math.max(1, Math.round(size.height * ratio))
      const nextW = tileW * tileRepeat
      const nextH = tileH * tileRepeat
      let previousFrame = null
      // 同画幅通道切换保留旧像素叠化；调参不复制画布，也不延迟绘制。
      if (changed && !cleared && paintedContextRef.current && canvas.width === nextW && canvas.height === nextH) {
        previousFrame = canvas.cloneNode(false)
        previousFrame.className = 'ofs-workshop-canvas-previous'
        previousFrame.setAttribute('aria-hidden', 'true')
        previousFrame.removeAttribute('aria-label')
        context2d(previousFrame)?.drawImage(canvas, 0, 0)
      }
      const smoothing = !['pixel-snap', 'sprite-slice'].includes(tool)
      if (drawImage(canvas, image, { width: tileW, height: tileH, repeat: tileRepeat, smoothing })) {
        setCanvasDims((prev) => (
          prev && prev.context === previewContext && prev.width === nextW && prev.height === nextH
            ? prev
            : { context: previewContext, width: nextW, height: nextH }
        ))
        if (changed) {
          if (paintedContextRef.current) {
            animateSwap(canvas.parentElement, previousFrame)
          } else if (motionAllowed() && typeof canvas.animate === 'function') {
            canvas.animate(
              [{ opacity: 0 }, { opacity: 1 }],
              { duration: 180, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
            )
          }
        }
        paintedContextRef.current = previewContext
      }
    }
    if (previewType === 'canvas' && previewCanvas) {
      paintSource(previewCanvas)
    } else if (previewUrl) {
      loadImage(previewUrl).then(paintSource)
    }
    return () => {
      alive = false
    }
  }, [previewUrl, previewCanvas, previewFrame, previewType, repeat, playing, previewContext, previewRatio, sourcePath, tool, animateSwap, showSprite, showMaterial])

  // JSON 通道预览（如 atlas.json）：按 URL 拉取格式化展示，不进 <canvas>。
  React.useEffect(() => {
    if (previewType !== 'json' || !previewUrl || typeof fetch !== 'function') {
      setJsonText('')
      return undefined
    }
    let alive = true
    resourceFetch(previewUrl)
      .then((res) => (res.ok ? res.text() : ''))
      .then((raw) => {
        if (!alive) return
        try {
          setJsonText(JSON.stringify(JSON.parse(raw), null, 2))
        } catch {
          setJsonText(raw || '')
        }
      })
      .catch(() => {
        if (alive) setJsonText('')
      })
    return () => {
      alive = false
    }
  }, [previewType, previewUrl])

  const compareBeforeBase = originalUrl || sourceUrl || ''
  const compareAfterImage = spatialCompareUrl || (preview && preview.type === 'image' ? preview.url : '') || ''
  const showGrid = (tool === 'pixel-snap' || (tool === 'sprite-slice' && !playing)) && preview?.type !== 'json'
  const showChannels = Array.isArray(channelList) && channelList.length > 1
  const showSvgCompare = Boolean(compareSvg && canCompareSvg && compareBeforeBase && preview && preview.type === 'svg')
  const showSpatialCompare = Boolean(compareSpatial && canCompareSpatial && compareBeforeBase && compareAfterImage)
  const showCompare = showSvgCompare || showSpatialCompare
  const hideCanvas = Boolean(showSprite || showMaterial || showCompare || (preview && (preview.type === 'svg' || preview.type === 'json' || preview.type === 'empty')))
  const canZoom = Boolean(!showCompare && !showSprite && !showMaterial && preview && !['empty', 'json'].includes(preview.type))
  const showTileCrosshair = tool === 'tile' && Number(repeat) > 1 && !hideCanvas
  const activeDims = canvasDims && canvasDims.context === previewContext ? canvasDims : null
  const boxRatio = activeDims && activeDims.height > 0
    ? activeDims.width / activeDims.height
    : (Number(previewRatio) > 0 ? Number(previewRatio) : 1)

  React.useEffect(() => {
    const tileRepeat = Math.max(1, Math.floor(Number(repeat) || 1))
    if (!showSpatialCompare || tool !== 'tile' || tileRepeat <= 1 || !canUseCanvas() || !compareBeforeBase || !compareAfterImage) {
      setTileCompareUrls(null)
      return undefined
    }
    let alive = true
    const key = `${compareBeforeBase}\u0000${compareAfterImage}\u0000${tileRepeat}`
    const renderRepeated = (url) => loadImage(url).then((img) => {
      const size = naturalSizeOf(img)
      if (!size.width || !size.height) return ''
      const edgeRatio = Math.min(1, (MAX_PREVIEW_EDGE / tileRepeat) / Math.max(size.width, size.height))
      const w = Math.max(1, Math.round(size.width * edgeRatio))
      const h = Math.max(1, Math.round(size.height * edgeRatio))
      const c = createCanvas(w * tileRepeat, h * tileRepeat)
      if (!c || !drawImage(c, img, { width: w, height: h, repeat: tileRepeat, smoothing: true })) return ''
      return canvasDataUrl(c)
    })
    Promise.all([renderRepeated(compareBeforeBase), renderRepeated(compareAfterImage)])
      .then(([beforeUrl, afterUrl]) => {
        if (alive && beforeUrl && afterUrl) setTileCompareUrls({ key, beforeUrl, afterUrl })
      })
      .catch(() => {
        if (alive) setTileCompareUrls(null)
      })
    return () => {
      alive = false
    }
  }, [showSpatialCompare, tool, repeat, compareBeforeBase, compareAfterImage])

  const constrainZoom = React.useCallback((next) => {
    const scale = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number(next.scale) || 1))
    if (scale <= 1) return { scale, x: 0, y: 0 }
    const stage = stageRef.current
    const box = previewType === 'svg' ? svgRef.current : canvasBoxRef.current
    if (!stage || !box || !box.offsetWidth || !box.offsetHeight) {
      return { scale, x: Number(next.x) || 0, y: Number(next.y) || 0 }
    }
    const maxX = Math.max(48, (box.offsetWidth * scale - stage.clientWidth) / 2 + 48)
    const maxY = Math.max(48, (box.offsetHeight * scale - stage.clientHeight) / 2 + 48)
    return {
      scale,
      x: Math.max(-maxX, Math.min(maxX, Number(next.x) || 0)),
      y: Math.max(-maxY, Math.min(maxY, Number(next.y) || 0)),
    }
  }, [previewType])

  const stagePointOf = React.useCallback((event) => {
    const stage = stageRef.current
    if (!stage || typeof stage.getBoundingClientRect !== 'function') return null
    const rect = stage.getBoundingClientRect()
    if (!rect.width || !rect.height) return null
    return {
      x: event.clientX - rect.left - rect.width / 2,
      y: event.clientY - rect.top - rect.height / 2,
    }
  }, [])

  const zoomTo = React.useCallback((nextScale, point = null) => {
    const prev = zoomRef.current
    const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(nextScale * 100) / 100))
    if (Math.abs(clamped - 1) < 0.02) {
      setZoom(FIT_ZOOM)
      return
    }
    if (clamped <= 1) {
      setZoom({ scale: clamped, x: 0, y: 0 })
      return
    }
    const ratio = clamped / prev.scale
    const anchor = point || { x: 0, y: 0 }
    setZoom(constrainZoom({
      scale: clamped,
      x: anchor.x - (anchor.x - prev.x) * ratio,
      y: anchor.y - (anchor.y - prev.y) * ratio,
    }))
  }, [constrainZoom])

  React.useEffect(() => {
    const stage = stageRef.current
    if (!stage || !canZoom) return undefined
    const onWheel = (event) => {
      if (!event.deltaY) return
      event.preventDefault()
      const factor = event.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP
      zoomTo(zoomRef.current.scale * factor, stagePointOf(event))
    }
    stage.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      stage.removeEventListener('wheel', onWheel)
    }
  }, [canZoom, zoomTo, stagePointOf])

  React.useEffect(() => {
    if (!canZoom) {
      setSpaceHeld(false)
      return undefined
    }
    const onKeyDown = (event) => {
      if (event.key !== ' ' || event.repeat) return
      if (zoomRef.current.scale <= 1) return
      if (isInteractiveShortcutTarget(event.target)) return
      event.preventDefault()
      setSpaceHeld(true)
    }
    const onKeyUp = (event) => {
      if (event.key === ' ') setSpaceHeld(false)
    }
    const resetSpace = () => setSpaceHeld(false)
    const onVisibility = () => { if (document.hidden) resetSpace() }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', resetSpace)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', resetSpace)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [canZoom])

  function handleStagePointerDownCapture(event) {
    if (!canZoom || zoomRef.current.scale <= 1 || panRef.current) return
    const isMiddle = event.button === 1
    const isSpacePan = event.button === 0 && spaceHeldRef.current
    if (!isMiddle && !isSpacePan) return
    event.preventDefault()
    event.stopPropagation()
    panRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      baseX: zoomRef.current.x,
      baseY: zoomRef.current.y,
    }
    setPanning(true)
    try { event.currentTarget.setPointerCapture?.(event.pointerId) } catch {}
  }

  function handleStagePointerMoveCapture(event) {
    const pan = panRef.current
    if (!pan || pan.pointerId !== event.pointerId) return
    event.preventDefault()
    event.stopPropagation()
    setZoom(constrainZoom({
      scale: zoomRef.current.scale,
      x: pan.baseX + (event.clientX - pan.startX),
      y: pan.baseY + (event.clientY - pan.startY),
    }))
  }

  function endStagePan(event) {
    const pan = panRef.current
    if (!pan || (event && pan.pointerId !== event.pointerId)) return
    panRef.current = null
    setPanning(false)
    if (event?.currentTarget && typeof event.currentTarget.hasPointerCapture === 'function') {
      try {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId)
        }
      } catch {}
    }
  }

  function handleCanvasDragEnter(event) {
    if (!hasFilePayload(event) || typeof onDropFile !== 'function') return
    event.preventDefault()
    event.stopPropagation()
    dragDepthRef.current += 1
    if (!draggingFile) setDraggingFile(true)
  }

  function handleCanvasDragOver(event) {
    if (!hasFilePayload(event) || typeof onDropFile !== 'function') return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
  }

  function handleCanvasDragLeave(event) {
    if (!hasFilePayload(event) || typeof onDropFile !== 'function') return
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0 && draggingFile) setDraggingFile(false)
  }

  function handleCanvasDrop(event) {
    if (!hasFilePayload(event) || typeof onDropFile !== 'function') return
    event.preventDefault()
    event.stopPropagation()
    dragDepthRef.current = 0
    if (draggingFile) setDraggingFile(false)
    const files = filesOf(event.dataTransfer)
    const file = files.find((item) => item && (!item.type || item.type.startsWith('image/'))) || files[0] || null
    if (file) onDropFile(file)
  }
  const cellPx = Math.max(1, Number(cell) || 1)
  const pixelCols = Number(sourceWidth) > 0 ? Number(sourceWidth) / cellPx : 0
  const pixelRows = Number(sourceHeight) > 0 ? Number(sourceHeight) / cellPx : 0
  const gridMode = tool === 'sprite-slice'
    ? 'sprite'
    : (pixelCols > 0 && pixelRows > 0 ? 'pixel-ratio' : 'pixel')
  const gridStyle = tool === 'sprite-slice'
    ? {
        '--ofs-sprite-rows': String(Math.max(1, Number(rows) || 1)),
        '--ofs-sprite-cols': String(Math.max(1, Number(cols) || 1)),
      }
    : (gridMode === 'pixel-ratio'
      ? {
          '--ofs-pixel-cols': String(pixelCols),
          '--ofs-pixel-rows': String(pixelRows),
        }
      : { '--ofs-workshop-cell': `${cellPx}px` })

  function spatialPointOf(event) {
    const target = event?.currentTarget
    if (!target || typeof target.getBoundingClientRect !== 'function') return null
    const rect = target.getBoundingClientRect()
    if (!rect.width || !rect.height) return null
    return {
      x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)),
    }
  }

  function positionSpatialMarker(point) {
    const marker = spatialLayerRef.current?.querySelector('.ofs-workshop-spatial-light, .ofs-workshop-spatial-focus')
    if (!marker) return
    marker.style.left = `${point.x * 100}%`
    marker.style.top = `${point.y * 100}%`
  }

  function flushSpatialMove() {
    pointerFrameRef.current = null
    const point = pendingPointRef.current
    pendingPointRef.current = null
    if (point) pointerCallbackRef.current?.(point, 'move')
  }

  function handleSpatialDown(event) {
    if (!spatialInteraction?.onPointer || (event.button !== undefined && event.button !== 0) || spatialPointerRef.current || spaceHeldRef.current) return
    const point = spatialPointOf(event)
    if (!point) return
    event.preventDefault()
    const anchorTarget = event.target && typeof event.target.closest === 'function'
      ? event.target.closest('[data-anchor-index]')
      : null
    const anchorIndex = anchorTarget ? Number(anchorTarget.getAttribute('data-anchor-index')) : -1
    const meta = anchorIndex >= 0 ? { anchorIndex } : undefined
    spatialPointerRef.current = { id: event.pointerId, target: event.currentTarget, meta }
    event.currentTarget?.setAttribute?.('data-interacting', 'true')
    positionSpatialMarker(point)
    if (typeof event.currentTarget?.setPointerCapture === 'function') {
      try { event.currentTarget.setPointerCapture(event.pointerId) } catch {}
    }
    spatialInteraction.onPointer(point, 'down', meta)
  }

  function handleSpatialMove(event) {
    if (!spatialInteraction) return
    const point = spatialPointOf(event)
    if (!point) return
    if (spatialInteraction.mode === 'fog' && spatialInteraction.brushMode) {
      setBrushCursor(point)
    }
    if (!spatialPointerRef.current || !spatialInteraction?.onPointer) return
    if (event.pointerId !== spatialPointerRef.current.id) return
    event.preventDefault()
    positionSpatialMarker(point)
    pendingPointRef.current = point
    if (pointerFrameRef.current !== null) return
    if (typeof requestAnimationFrame === 'function') pointerFrameRef.current = requestAnimationFrame(flushSpatialMove)
    else flushSpatialMove()
  }

  function handleSpatialUp(event) {
    if (!spatialPointerRef.current) return
    if (event.pointerId !== spatialPointerRef.current.id) return
    if (pointerFrameRef.current !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(pointerFrameRef.current)
    flushSpatialMove()
    const target = spatialPointerRef.current.target
    const meta = spatialPointerRef.current.meta
    spatialPointerRef.current = false
    target?.removeAttribute?.('data-interacting')
    const point = spatialPointOf(event)
    if (point && spatialInteraction?.onPointer) spatialInteraction.onPointer(point, 'up', meta)
    if (typeof target?.hasPointerCapture === 'function' && target.hasPointerCapture(event.pointerId)) {
      try { target.releasePointerCapture(event.pointerId) } catch {}
    }
  }

  const keyboardSpatial = ['relight', 'dof'].includes(spatialInteraction?.mode)
  function handleSpatialKey(event) {
    if (!keyboardSpatial || !spatialInteraction?.onPointer) return
    const delta = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key]
    if (!delta && event.key !== 'Home') return
    event.preventDefault()
    const light = spatialInteraction.mode === 'relight'
    const x = (light ? spatialInteraction.lightX : spatialInteraction.focusX) ?? 0.5
    const y = (light ? spatialInteraction.lightY : spatialInteraction.focusY) ?? 0.5
    const step = event.shiftKey ? 0.1 : 0.02
    spatialInteraction.onPointer(event.key === 'Home' ? { x: 0.5, y: 0.5 } : {
      x: Math.max(0, Math.min(1, x + delta[0] * step)),
      y: Math.max(0, Math.min(1, y + delta[1] * step)),
    }, 'down')
  }

  const anchors = Array.isArray(spatialInteraction?.anchors) ? spatialInteraction.anchors : []
  const isZoomed = zoom.scale !== 1 || zoom.x !== 0 || zoom.y !== 0
  const transformStyle = canZoom && isZoomed
    ? { transform: `translate3d(${zoom.x}px, ${zoom.y}px, 0) scale(${zoom.scale})` }
    : undefined
  const activeTileCompareKey = `${compareBeforeBase}\u0000${compareAfterImage}\u0000${Math.max(1, Math.floor(Number(repeat) || 1))}`
  const resolvedBeforeUrl = showSvgCompare
    ? compareBeforeBase
    : (tool === 'tile' && Number(repeat) > 1 && tileCompareUrls?.key === activeTileCompareKey
      ? tileCompareUrls.beforeUrl
      : compareBeforeBase)
  const resolvedAfterUrl = showSvgCompare
    ? preview.url
    : (tool === 'tile' && Number(repeat) > 1 && tileCompareUrls?.key === activeTileCompareKey
      ? tileCompareUrls.afterUrl
      : compareAfterImage)

  return (
    <div className="ofs-workshop-preview" data-tool={tool} data-repeat={String(repeat)}>
      <div
        className={draggingFile ? 'ofs-workshop-canvas is-drop-active' : 'ofs-workshop-canvas'}
        data-playing={playing ? 'true' : undefined}
        onDragEnter={handleCanvasDragEnter}
        onDragOver={handleCanvasDragOver}
        onDragLeave={handleCanvasDragLeave}
        onDrop={handleCanvasDrop}
      >
        {notice || null}
        <div
          ref={stageRef}
          className="ofs-workshop-canvas-stage"
          data-zoomed={zoom.scale > 1 ? 'true' : undefined}
          data-pan-ready={canZoom && zoom.scale > 1 && spaceHeld ? 'true' : undefined}
          data-panning={panning ? 'true' : undefined}
          onPointerDownCapture={handleStagePointerDownCapture}
          onPointerMoveCapture={handleStagePointerMoveCapture}
          onPointerUpCapture={endStagePan}
          onPointerCancelCapture={endStagePan}
          onLostPointerCapture={endStagePan}
          onDoubleClick={(event) => {
            if (!canZoom || spatialInteraction) return
            if (event.target && typeof event.target.closest === 'function' && event.target.closest('button, .ofs-workshop-canvas-hint')) {
              return
            }
            zoomTo(isZoomed ? 1 : 2, stagePointOf(event))
          }}
        >
          <div className="ofs-workshop-checker" aria-hidden="true" />
          {hasSprite ? <SpritePlayer key={`${sourceUrl}:${rows}:${cols}`} t={t} frames={spriteFrames.frames} sourceUrl={sourceUrl}
            sourceWidth={sourceWidth} sourceHeight={sourceHeight} playing={playing && showSprite} frameMs={frameMs}
            hidden={!showSprite} onTogglePlay={onTogglePlay} /> : null}
          {showMaterial ? <MaterialPreview key={JSON.stringify(materialMaps)} t={t} maps={materialMaps} namespace={sourcePath} /> : null}
          <div
            ref={canvasBoxRef}
            className="ofs-workshop-canvas-box"
            style={{ '--ofs-canvas-r': String(boxRatio), ...transformStyle }}
            hidden={hideCanvas}
          >
            <canvas
              ref={canvasRef}
              className="ofs-workshop-canvas-el"
              width={1}
              height={1}
              hidden={hideCanvas}
              aria-label={t('studio.workshop.previewAlt')}
            />
            {spatialInteraction && !hideCanvas ? (
              <div
                ref={spatialLayerRef}
                className="ofs-workshop-spatial-layer"
                data-mode={spatialInteraction.mode}
                data-ai={spatialInteraction.mode === 'relight' && spatialInteraction.ai ? 'true' : undefined}
                data-brush={spatialInteraction.brushMode ? 'true' : undefined}
                role="group"
                tabIndex={keyboardSpatial ? 0 : undefined}
                aria-description={keyboardSpatial ? t('studio.workshop.spatial.keyboardHint') : undefined}
                onKeyDown={handleSpatialKey}
                aria-label={t(spatialInteraction.mode === 'relight'
                  ? 'studio.workshop.tool.relight'
                  : `studio.workshop.depthFx.mode.${spatialInteraction.mode || 'fog'}`)}
                onPointerDown={handleSpatialDown}
                onPointerMove={handleSpatialMove}
                onPointerUp={handleSpatialUp}
                onPointerCancel={handleSpatialUp}
                onPointerLeave={() => setBrushCursor(null)}
                onLostPointerCapture={handleSpatialUp}
              >
                {spatialInteraction.mode === 'fog' ? anchors.map((anchor, index) => {
                  const isSelected = spatialInteraction.selectedAnchorIndex === index
                  return (
                    <div
                      key={`${index}-${anchor.mode}`}
                      className={isSelected ? 'ofs-workshop-spatial-anchor is-selected' : 'ofs-workshop-spatial-anchor'}
                      data-kind={anchor.mode === 'subtract' ? 'subtract' : 'add'}
                      data-selected={isSelected ? 'true' : undefined}
                      style={{
                        left: `${(Number(anchor.x) || 0) * 100}%`,
                        top: `${(Number(anchor.y) || 0) * 100}%`,
                        '--ofs-anchor-radius': `${Math.max(8, (Number(anchor.radius) || 0.22) * 100)}%`,
                      }}
                    >
                      <button
                        type="button"
                        className="ofs-workshop-spatial-anchor-pin"
                        data-anchor-index={index}
                        aria-label={formatText(t('studio.workshop.depthFx.anchorLabel'), { index: index + 1 })}
                        aria-pressed={isSelected ? 'true' : 'false'}
                        onContextMenu={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          spatialInteraction.onDeleteAnchor?.(index)
                        }}
                        onKeyDown={(event) => {
                          if (event.key === 'Delete' || event.key === 'Backspace') {
                            event.preventDefault()
                            event.stopPropagation()
                            spatialInteraction.onDeleteAnchor?.(index)
                          } else if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault()
                            event.stopPropagation()
                            if (isSelected) spatialInteraction.onDeleteAnchor?.(index)
                            else spatialInteraction.onSelectAnchor?.(index)
                          }
                        }}
                      />
                      {isSelected ? (
                        <button
                          type="button"
                          className="ofs-workshop-spatial-anchor-remove"
                          aria-label={formatText(t('studio.workshop.depthFx.anchorDelete'), { index: index + 1 })}
                          onPointerDown={(event) => event.stopPropagation()}
                          onClick={(event) => {
                            event.stopPropagation()
                            spatialInteraction.onDeleteAnchor?.(index)
                          }}
                        >
                          <Icon name="close" size={9} />
                        </button>
                      ) : null}
                    </div>
                  )
                }) : null}
                {spatialInteraction.mode === 'fog' && spatialInteraction.brushMode && brushCursor ? (
                  <span
                    className="ofs-workshop-brush-ring"
                    data-kind={spatialInteraction.anchorMode === 'subtract' ? 'subtract' : 'add'}
                    style={{
                      left: `${brushCursor.x * 100}%`,
                      top: `${brushCursor.y * 100}%`,
                      '--ofs-brush-diameter': `${Math.max(4, (Number(spatialInteraction.brushRadius) || 0.08) * 200)}%`,
                    }}
                    aria-hidden="true"
                  />
                ) : null}
                {spatialInteraction.mode === 'dof' ? (
                  <span
                    className="ofs-workshop-spatial-focus"
                    style={{
                      left: `${(spatialInteraction.focusX ?? 0.5) * 100}%`,
                      top: `${(spatialInteraction.focusY ?? 0.5) * 100}%`,
                    }}
                    aria-hidden="true"
                  />
                ) : null}
                {spatialInteraction.mode === 'relight' ? (
                  <span
                    className="ofs-workshop-spatial-light"
                    data-ai={spatialInteraction.ai ? 'true' : undefined}
                    style={{
                      left: `${(spatialInteraction.lightX ?? 0.5) * 100}%`,
                      top: `${(spatialInteraction.lightY ?? 0.5) * 100}%`,
                    }}
                    aria-hidden="true"
                  >
                    <span />
                  </span>
                ) : null}
              </div>
            ) : null}
            {showGrid ? (
              <div
                className="ofs-workshop-grid"
                data-mode={gridMode}
                aria-hidden="true"
                style={gridStyle}
              />
            ) : null}
            {showTileCrosshair ? <div className="ofs-workshop-tile-crosshair" aria-hidden="true" /> : null}
          </div>
          {showCompare ? (
            <CompareSlider
              key={showSvgCompare ? preview.url : `${tool}:${sourcePath || sourceUrl || ''}`}
              t={t}
              beforeUrl={resolvedBeforeUrl}
              afterUrl={resolvedAfterUrl}
              beforeLabel={showSvgCompare ? t('studio.workshop.vector.compareBefore') : t('studio.compare.before')}
              afterLabel={showSvgCompare ? t('studio.workshop.vector.compareAfter') : t('studio.compare.after')}
              ratio={previewRatio || 1}
            />
          ) : null}
          {preview && preview.type === 'svg' && !showCompare ? (
            <img
              ref={svgRef}
              key={preview.url}
              className="ofs-workshop-canvas-svg"
              style={{ '--ofs-canvas-r': String(previewRatio || 1), ...transformStyle }}
              src={preview.url}
              alt={t('studio.workshop.previewAlt')}
              draggable={false}
            />
          ) : null}
          {preview && preview.type === 'json' ? (
            <div className="ofs-workshop-json-wrap" key={preview.url}>
              <div className="ofs-workshop-json-head">{preview.label || 'JSON'}</div>
              <pre className="ofs-workshop-json">{jsonText || '…'}</pre>
            </div>
          ) : null}
          {!preview || preview.type === 'empty' ? (
            <p className="ofs-workshop-canvas-empty">{t('studio.workshop.statusNoSource')}</p>
          ) : null}
          {draggingFile ? (
            <div className="ofs-workshop-drop-overlay" aria-hidden="true">
              <div className="ofs-workshop-drop-pill">
                <Icon name="image" size={18} />
                <span>{t('studio.import.dropHint')}</span>
              </div>
            </div>
          ) : null}
        </div>
        <div className="ofs-workshop-canvas-actions">
          {hasSprite ? (
            <div ref={spriteModeRef} className="ofs-seg ofs-workshop-preview-modes" role="group" aria-label={t('studio.workshop.sprite.view')}>
              <span className="ofs-seg-thumb" aria-hidden="true" />
              {['atlas', 'frames'].map(mode => (
                <button key={mode} type="button" data-thumb-key={mode} className={spriteMode === mode ? 'is-on' : undefined}
                  aria-pressed={spriteMode === mode} onClick={() => {
                    if (playing && mode === 'atlas') onTogglePlay()
                    setSpriteView({ context: viewContext, mode })
                  }}>{t(`studio.workshop.sprite.view.${mode}`)}</button>
              ))}
            </div>
          ) : null}
          {materialMaps ? <button type="button" className="ofs-workshop-action-pill ofs-material-toggle" aria-pressed={showMaterial}
            onClick={() => setMaterialOwner(showMaterial ? null : viewContext)}><Icon name="sun" size={13} />{t('studio.workshop.material.toggle')}</button> : null}
          {keyboardSpatial && !hideCanvas ? (
            <span className="ofs-workshop-spatial-cue">
              <Icon name={spatialInteraction.mode === 'relight' ? 'sun' : 'focus'} size={13} />
              {t(spatialInteraction.mode === 'relight' ? 'studio.workshop.spatial.dragLight' : 'studio.workshop.spatial.pickFocus')}
            </span>
          ) : null}
          {handoff || null}
          {svgStats && preview && preview.type === 'svg' ? (
            <span className="ofs-workshop-svg-pill">
              {formatText(t('studio.workshop.vector.stats'), svgStats)}
            </span>
          ) : null}
          {preview && preview.type === 'svg' && typeof onCopySvg === 'function' ? (
            <button
              type="button"
              className="ofs-workshop-action-pill ofs-workshop-copy-svg"
              onClick={onCopySvg}
            >
              <Icon name="copy" size={12} />
              {t('studio.workshop.vector.copy')}
            </button>
          ) : null}
          {canCompareSvg && preview && preview.type === 'svg' ? (
            <button
              type="button"
              className={compareSvg ? 'ofs-workshop-action-pill ofs-workshop-compare-toggle is-on' : 'ofs-workshop-action-pill ofs-workshop-compare-toggle'}
              aria-pressed={compareSvg ? 'true' : 'false'}
              onClick={onToggleCompareSvg}
            >
              <Icon name="compare" size={12} />
              {t('studio.workshop.vector.compareToggle')}
            </button>
          ) : null}
          {canShowDepth && typeof onToggleDepthPreview === 'function' ? (
            <button
              type="button"
              className={showDepthPreview ? 'ofs-workshop-action-pill ofs-workshop-depth-preview is-on' : 'ofs-workshop-action-pill ofs-workshop-depth-preview'}
              aria-pressed={showDepthPreview ? 'true' : 'false'}
              onClick={onToggleDepthPreview}
            >
              <Icon name="mountains" size={12} />
              {t('studio.workshop.spatial.viewDepth')}
            </button>
          ) : null}
          {canCompareSpatial && typeof onToggleCompareSpatial === 'function' ? (
            <button
              type="button"
              className={compareSpatial ? 'ofs-workshop-action-pill ofs-workshop-spatial-compare is-on' : 'ofs-workshop-action-pill ofs-workshop-spatial-compare'}
              aria-pressed={compareSpatial ? 'true' : 'false'}
              onClick={onToggleCompareSpatial}
            >
              <Icon name="compare" size={12} />
              {t('studio.workshop.spatial.compare')}
            </button>
          ) : null}
          {canPlay && !hasSprite ? <button
            type="button"
            className={playing ? 'ofs-workshop-play is-on' : 'ofs-workshop-play'}
            aria-pressed={playing ? 'true' : 'false'}
            onClick={onTogglePlay}
          >
            <Icon name={playing ? 'pause' : 'play'} size={13} />
            {playing ? t('studio.workshop.pause') : t('studio.workshop.play')}
          </button> : null}
          {canTile ? (
            <button
              type="button"
              className={tilePreview ? 'ofs-workshop-tile-toggle is-on' : 'ofs-workshop-tile-toggle'}
              aria-pressed={tilePreview ? 'true' : 'false'}
              onClick={onToggleTilePreview}
            >
              <Icon name="images" size={13} />
              {t('studio.workshop.tileToggle')}
            </button>
          ) : null}
          {canZoom ? (
            <div className="ofs-workshop-zoom-group" role="group" aria-label={t('studio.workshop.zoom.controls')}>
              <button
                type="button"
                className="ofs-workshop-zoom-btn"
                disabled={zoom.scale <= MIN_ZOOM}
                aria-label={t('studio.stage.zoomOut')}
                title={t('studio.stage.zoomOut')}
                onClick={() => zoomTo(zoomRef.current.scale / ZOOM_STEP)}
              >
                <Icon name="minus" size={11} />
              </button>
              <button
                type="button"
                className="ofs-workshop-zoom-readout"
                aria-label={t('studio.workshop.zoom.toggle')}
                title={t('studio.workshop.zoom.panHint')}
                onClick={() => zoomTo(isZoomed ? 1 : 2)}
              >
                {`${Math.round(zoom.scale * 100)}%`}
              </button>
              <button
                type="button"
                className="ofs-workshop-zoom-btn"
                disabled={zoom.scale >= MAX_ZOOM}
                aria-label={t('studio.stage.zoomIn')}
                title={t('studio.stage.zoomIn')}
                onClick={() => zoomTo(zoomRef.current.scale * ZOOM_STEP)}
              >
                <Icon name="plus" size={11} />
              </button>
              {isZoomed ? (
                <button
                  type="button"
                  className="ofs-workshop-zoom-fit"
                  title={t('studio.stage.fit')}
                  onClick={() => setZoom(FIT_ZOOM)}
                >
                  {t('studio.stage.fit')}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>

        {showChannels ? (
          <div className="ofs-workshop-channels" role="group" aria-label={t('studio.workshop.channels')}>
            {channelList.map((channel) => (
              <button
                key={channel.role}
                type="button"
                className={channel.role === activeChannel && !showMaterial ? 'ofs-workshop-channel is-on' : 'ofs-workshop-channel'}
                data-role={channel.role}
                aria-pressed={channel.role === activeChannel && !showMaterial ? 'true' : 'false'}
                onClick={() => {
                  setMaterialOwner(null)
                  setSpriteView({ context: viewContext, mode: 'atlas' })
                  onChannel(channel.role)
                }}
              >
                {channel.thumb ? (
                  channel.role === 'tile' ? (
                    <span
                      className="ofs-workshop-channel-tile"
                      style={{ backgroundImage: `url("${channel.thumb}")` }}
                    >
                      <img src={channel.thumb} alt="" draggable={false} />
                    </span>
                  ) : (
                    <img src={channel.thumb} alt="" draggable={false} />
                  )
                ) : (
                  <span className="ofs-workshop-channel-badge">
                    {String(channel.format || 'file').toUpperCase()}
                  </span>
                )}
                <span>{channel.label}</span>
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  )
}

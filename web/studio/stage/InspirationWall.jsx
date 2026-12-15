/**
 * 草稿舞台的视觉灵感墙（InspirationWall）：
 *  - 从宿主代理拉取公开生图作品流，按原图宽高比排布多列瀑布流；
 *  - 点击任意画面弹出沉浸式大图预览（左图右词、支持键盘左右翻页），一键「做同款」直接带入左栏表单；
 *  - 持久缓存上次列表，过期时先展示再后台更新，网络异常仍可继续浏览；
 *  - 离线或上游异常时优雅降级为重试 + 本地文字灵感（InspirationPicker）。
 */

import React from 'react'
import { createPortal } from 'react-dom'

import {
  flattenInspirations,
  useInspirationsInfiniteQuery,
  useInspirationTagSuggestionsQuery,
} from '../../query/useInspirationQueries.ts'
import { formatText } from '../../logic/format.js'
import { extractSuggestedTags, matchPresetForInspiration, matchRatioIdForDimensions } from '../../logic/inspiration.js'
import { inspirationCache } from '../../logic/inspirationCache.js'
import { Icon } from '../icons.jsx'
import { useFocusTrap } from '../hooks/useFocusTrap.js'
import { motionAllowed } from '../workMotion.js'
import { InspirationPicker } from './InspirationPicker.jsx'

const SORT_OPTIONS = [
  { id: 'Most Reactions', labelKey: 'studio.inspire.sort.hot' },
  { id: 'Most Collected', labelKey: 'studio.inspire.sort.collected' },
  { id: 'Newest', labelKey: 'studio.inspire.sort.newest' },
]

const PERIOD_OPTIONS = [
  { id: 'Day', labelKey: 'studio.inspire.period.day' },
  { id: 'Week', labelKey: 'studio.inspire.period.week' },
  { id: 'Month', labelKey: 'studio.inspire.period.month' },
  { id: 'AllTime', labelKey: 'studio.inspire.period.all' },
]

const RATING_OPTIONS = [
  { id: 'sfw', labelKey: 'studio.inspire.rating.sfw' },
  { id: 'nsfw', labelKey: 'studio.inspire.rating.nsfw' },
]

const SKELETON_RATIOS = [0.75, 1, 0.67, 1.33, 0.8, 0.72, 1.25, 0.75]

function formatReactions(count) {
  const n = Number(count) || 0
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`
  return String(n)
}

function columnCountForWidth(width) {
  if (!Number.isFinite(width) || width <= 0) return 3
  if (width >= 1160) return 4
  if (width >= 780) return 3
  if (width >= 480) return 2
  return 2
}

/** 最短列分配算法：追加下一页时既有卡片列位零跳动。 */
function distributeColumns(items, columnCount) {
  const count = Math.max(1, columnCount)
  const columns = Array.from({ length: count }, () => [])
  const heights = new Array(count).fill(0)
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]
    let shortest = 0
    for (let c = 1; c < count; c += 1) {
      if (heights[c] < heights[shortest]) shortest = c
    }
    columns[shortest].push({ item, index: i })
    const ratio = (Number(item.height) || 1024) / Math.max(1, Number(item.width) || 1024)
    heights[shortest] += Math.min(2.1, Math.max(0.45, ratio)) + 0.14
  }
  return columns
}

function InspirationCard({
  item,
  t,
  applied,
  hoverPlaying = false,
  onHoverChange,
  onOpen,
  onQuickUse,
}) {
  const isVideo = item.mediaType === 'video'
  const posterSrc = item.posterUrl || item.thumbUrl || item.previewUrl || item.originalUrl || ''
  const [loaded, setLoaded] = React.useState(false)
  const [failed, setFailed] = React.useState(!posterSrc)
  const [src, setSrc] = React.useState(posterSrc)
  const [videoReady, setVideoReady] = React.useState(false)
  const imageRef = React.useRef(null)
  const allowHoverVideo = isVideo && motionAllowed()

  React.useLayoutEffect(() => {
    void item.id
    const nextSrc = item.posterUrl || item.thumbUrl || item.previewUrl || item.originalUrl || ''
    setSrc(nextSrc)
    // 命中浏览器图片缓存时可能早于 effect 完成加载，直接读取解码状态避免重复显影。
    const image = imageRef.current
    setLoaded(Boolean(nextSrc && image?.getAttribute('src') === nextSrc && image.complete && image.naturalWidth > 0))
    setFailed(!nextSrc)
  }, [item.id, item.posterUrl, item.thumbUrl, item.previewUrl, item.originalUrl])

  React.useEffect(() => {
    void item.id
    if (!hoverPlaying) setVideoReady(false)
  }, [hoverPlaying, item.id])

  const ratio = `${Math.max(1, Math.round(item.width || 1024))} / ${Math.max(1, Math.round(item.height || 1024))}`
  const modelTag = item.baseModel || item.modelName || ''

  return (
    <article
      className={`ofs-inspire-card${loaded ? ' is-loaded' : ''}${applied ? ' is-applied' : ''}${isVideo ? ' is-video' : ''}${hoverPlaying && videoReady ? ' is-playing' : ''}`}
      onMouseEnter={allowHoverVideo ? () => onHoverChange?.(item.id) : undefined}
      onMouseLeave={allowHoverVideo ? () => onHoverChange?.('') : undefined}
      onFocus={allowHoverVideo ? () => onHoverChange?.(item.id) : undefined}
      onBlur={allowHoverVideo ? (event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) onHoverChange?.('')
      } : undefined}
    >
      <div className="ofs-inspire-card-media" style={{ aspectRatio: ratio }}>
        <button
          type="button"
          className="ofs-inspire-card-open"
          aria-label={`${t(isVideo ? 'studio.inspire.videoPreviewModalTitle' : 'studio.inspire.previewModalTitle')}: ${item.prompt.slice(0, 80)}`}
          aria-haspopup="dialog"
          onClick={() => onOpen(item)}
        >
          {src ? (
            <img
              ref={imageRef}
              src={src}
              alt={item.prompt.slice(0, 120)}
              loading="lazy"
              decoding="async"
              referrerPolicy="no-referrer"
              onLoad={() => setLoaded(true)}
              onError={() => {
                if (!isVideo && src !== item.originalUrl && item.originalUrl) {
                  setSrc(item.originalUrl)
                } else {
                  setFailed(true)
                }
              }}
            />
          ) : null}
          {allowHoverVideo && hoverPlaying && item.videoUrl ? (
            <video
              className={`ofs-inspire-card-video${videoReady ? ' is-ready' : ''}`}
              src={item.videoUrl}
              poster={src || undefined}
              muted
              loop
              autoPlay
              playsInline
              preload="metadata"
              onCanPlay={() => setVideoReady(true)}
              onError={() => setVideoReady(false)}
            />
          ) : null}
          {isVideo ? (
            <span className="ofs-inspire-video-badge" aria-hidden="true">
              <Icon name="film" size={11} />
              <span>{t('studio.inspire.videoBadge')}</span>
            </span>
          ) : null}
          {failed ? (
            <span className="ofs-inspire-image-error">
              <Icon name={isVideo ? 'film' : 'image'} size={20} />{t('studio.inspire.imageFailed')}
            </span>
          ) : null}
        </button>
        {applied ? (
          <span className="ofs-inspire-applied-pill" aria-hidden="true">
            <Icon name="check" size={11} />
            <span>{t('studio.inspire.appliedShort')}</span>
          </span>
        ) : null}
        <div className="ofs-inspire-card-overlay">
          <div className="ofs-inspire-card-meta">
            {modelTag ? <span className="ofs-inspire-model-pill">{modelTag}</span> : <span />}
            {item.reactions > 0 ? (
              <span className="ofs-inspire-stat">
                <Icon name="starFilled" size={11} />
                {formatReactions(item.reactions)}
              </span>
            ) : null}
          </div>
          <div className="ofs-inspire-card-foot">
            <p className="ofs-inspire-card-prompt">{item.prompt}</p>
            <button
              type="button"
              className={`ofs-inspire-quick-btn${applied ? ' is-applied' : ''}`}
              onClick={(event) => {
                event.stopPropagation()
                onQuickUse(item)
              }}
            >
              <Icon name={applied ? 'check' : 'sparkles'} size={12} />
              <span>{applied ? t('studio.inspire.appliedShort') : t('studio.inspire.useNow')}</span>
            </button>
          </div>
        </div>
      </div>
    </article>
  )
}

const MODAL_MAX_SCALE = 4
const MODAL_ZOOM_STEP = 1.25
const MODAL_FIT = { scale: 1, x: 0, y: 0 }
const MODAL_TAG_LIMIT = 12

function InspirationPreviewModal({
  t,
  item,
  index,
  total,
  presets,
  provider,
  frameBusy = false,
  includeTerms = [],
  excludeTerms = [],
  onClose,
  onPrev,
  onNext,
  onApply,
  onApplyWithFirstFrame,
  onPrefetchMore,
  onToggleIncludeTag,
}) {
  const isVideo = item.mediaType === 'video'
  const initialImgSrc = item.previewUrl || item.originalUrl || ''
  const [imgSrc, setImgSrc] = React.useState(initialImgSrc)
  const [imgLoaded, setImgLoaded] = React.useState(false)
  const [copyState, setCopyState] = React.useState('')
  const [imgFailed, setImgFailed] = React.useState(!isVideo && !initialImgSrc)
  const panelRef = React.useRef(null)
  const closeRef = React.useRef(null)
  const returnFocusRef = React.useRef(typeof document !== 'undefined' ? document.activeElement : null)
  const copyTimerRef = React.useRef(null)
  const copyRequestRef = React.useRef(0)
  const imageRef = React.useRef(null)
  const viewportRef = React.useRef(null)
  const contentRef = React.useRef(null)
  const imageMotionRef = React.useRef(null)
  const lastIndexRef = React.useRef(index)
  const directionRef = React.useRef(0)
  const dragRef = React.useRef(null)
  const [view, setView] = React.useState(MODAL_FIT)
  const viewRef = React.useRef(view)
  const [dragging, setDragging] = React.useState(false)
  const [tagsExpanded, setTagsExpanded] = React.useState(false)

  function constrainView(next) {
    const viewport = viewportRef.current
    const img = imageRef.current
    if (!viewport || !img) return next
    const maxX = Math.max(0, (img.offsetWidth * next.scale - viewport.clientWidth) / 2)
    const maxY = Math.max(0, (img.offsetHeight * next.scale - viewport.clientHeight) / 2)
    return {
      scale: next.scale,
      x: Math.max(-maxX, Math.min(maxX, next.x)),
      y: Math.max(-maxY, Math.min(maxY, next.y)),
    }
  }

  const updateView = React.useCallback((next) => {
    viewRef.current = next
    setView(next)
  }, [])

  function pointOf(event) {
    const rect = viewportRef.current?.getBoundingClientRect()
    if (!rect) return { x: 0, y: 0 }
    return { x: event.clientX - rect.left - rect.width / 2, y: event.clientY - rect.top - rect.height / 2 }
  }

  function zoomTo(scale, point) {
    imageMotionRef.current?.cancel()
    const prev = viewRef.current
    const nextScale = Math.max(1, Math.min(MODAL_MAX_SCALE, scale))
    if (nextScale <= 1.01) {
      updateView(MODAL_FIT)
      return
    }
    const ratio = nextScale / prev.scale
    const anchor = point || { x: 0, y: 0 }
    updateView(constrainView({
      scale: nextScale,
      x: anchor.x - (anchor.x - prev.x) * ratio,
      y: anchor.y - (anchor.y - prev.y) * ratio,
    }))
  }

  const zoomHandlersRef = React.useRef({ zoomTo, pointOf, updateView, constrainView })
  zoomHandlersRef.current = { zoomTo, pointOf, updateView, constrainView }

  React.useEffect(() => {
    if (panelRef.current && !panelRef.current.open) panelRef.current.showModal()
    return () => {
      clearTimeout(copyTimerRef.current)
      copyRequestRef.current += 1
      imageMotionRef.current?.cancel()
    }
  }, [])
  useFocusTrap({ panelRef, initialFocusRef: closeRef, returnFocusRef, onClose })

  React.useLayoutEffect(() => {
    void item.id
    directionRef.current = Math.sign(index - lastIndexRef.current)
    lastIndexRef.current = index
    imageMotionRef.current?.cancel()
    const nextImgSrc = item.previewUrl || item.originalUrl || ''
    setImgSrc(nextImgSrc)
    const image = imageRef.current
    const alreadyLoaded = !isVideo && Boolean(nextImgSrc && image?.getAttribute('src') === nextImgSrc && image.complete && image.naturalWidth > 0)
    setImgLoaded(alreadyLoaded)
    setCopyState('')
    copyRequestRef.current += 1
    setImgFailed(!isVideo && !nextImgSrc)
    clearTimeout(copyTimerRef.current)
    updateView(MODAL_FIT)
    setDragging(false)
    setTagsExpanded(false)
    dragRef.current = null
    if (contentRef.current) contentRef.current.scrollTop = 0
  }, [item.id, item.previewUrl, item.originalUrl, index, isVideo, updateView])

  React.useEffect(() => {
    if (index >= total - 3 && typeof onPrefetchMore === 'function') onPrefetchMore()
  }, [index, total, onPrefetchMore])

  function toggleZoom(event) {
    const anchor = event?.clientX != null ? pointOf(event) : { x: 0, y: 0 }
    zoomTo(viewRef.current.scale > 1 ? 1 : 2, anchor)
  }

  function endDrag(event) {
    const drag = dragRef.current
    if (!drag || drag.id !== event.pointerId) return
    dragRef.current = null
    setDragging(false)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
  }

  React.useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return undefined
    function onWheel(event) {
      if (isVideo || !event.deltaY) return
      event.preventDefault()
      const { zoomTo: zoomAt, pointOf: getPoint } = zoomHandlersRef.current
      zoomAt(viewRef.current.scale * (event.deltaY < 0 ? MODAL_ZOOM_STEP : 1 / MODAL_ZOOM_STEP), getPoint(event))
    }
    viewport.addEventListener('wheel', onWheel, { passive: false })
    const observer = typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => {
          const { updateView: applyView, constrainView: clampView } = zoomHandlersRef.current
          applyView(clampView(viewRef.current))
          dragRef.current = null
          setDragging(false)
        })
      : null
    if (observer) observer.observe(viewport)
    return () => {
      viewport.removeEventListener('wheel', onWheel)
      if (observer) observer.disconnect()
    }
  }, [isVideo])

  React.useEffect(() => {
    function handleKey(event) {
      if (event.target.closest?.('input, textarea, [contenteditable="true"]') || window.getSelection()?.toString()) return
      if (event.key === 'ArrowLeft' && index > 0) {
        event.preventDefault()
        onPrev()
      } else if (event.key === 'ArrowRight' && index < total - 1) {
        event.preventDefault()
        onNext()
      }
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [index, total, onPrev, onNext])

  const matchedPreset = React.useMemo(
    () => matchPresetForInspiration({
      baseModel: item.baseModel,
      modelName: item.modelName,
      mediaType: isVideo ? 'video' : 'image',
      rating: item.rating,
    }, presets, provider),
    [item.baseModel, item.modelName, item.rating, isVideo, presets, provider],
  )
  const matchedRatio = React.useMemo(
    () => matchRatioIdForDimensions(
      item.width,
      item.height,
      isVideo ? (matchedPreset?.video?.ratios || ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9']) : null,
    ),
    [item.width, item.height, isVideo, matchedPreset],
  )

  async function copyPrompt() {
    const request = ++copyRequestRef.current
    try {
      await navigator.clipboard.writeText(item.prompt)
      if (request !== copyRequestRef.current) return
      setCopyState('copied')
    } catch {
      if (request !== copyRequestRef.current) return
      setCopyState('failed')
    }
    clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => setCopyState(''), 2400)
  }

  const specParts = [
    item.width && item.height ? `${item.width} × ${item.height}` : '',
    matchedRatio ? matchedRatio : '',
    item.steps ? formatText(t('studio.inspire.steps'), { count: item.steps }) : '',
    item.cfgScale !== null && item.cfgScale !== undefined ? `CFG ${item.cfgScale}` : '',
  ].filter(Boolean)

  const node = (
    <dialog
      ref={panelRef}
      className="ofs-inspire-modal-backdrop"
      aria-modal="true"
      aria-label={t('studio.inspire.previewModalTitle')}
      onCancel={(event) => { event.preventDefault(); onClose() }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="ofs-inspire-modal">
        <button
          type="button"
          ref={closeRef}
          className="ofs-inspire-modal-close"
          aria-label={t('studio.guidance.close')}
          onClick={onClose}
        >
          <Icon name="close" size={16} />
        </button>

        <div className="ofs-inspire-modal-stage" data-zoomed={(!isVideo && view.scale > 1) || undefined} data-dragging={(!isVideo && dragging) || undefined}>
          <div className="ofs-inspire-modal-viewport" ref={viewportRef}>
          {isVideo ? (
            <>
              <video
                key={`${item.id}:${item.videoUrl || item.originalUrl}`}
                className={`ofs-inspire-modal-video${imgLoaded ? ' is-loaded' : ''}`}
                src={item.videoUrl || item.originalUrl}
                poster={item.posterUrl || item.thumbUrl || undefined}
                controls
                autoPlay
                loop
                muted
                playsInline
                onLoadedData={() => {
                  setImgLoaded(true)
                  setImgFailed(false)
                }}
                onError={() => {
                  setImgFailed(true)
                }}
              />
              {!imgLoaded ? <div className="ofs-inspire-modal-image-status" role="status">
                <Icon name="film" size={24} />
                <span>{t(imgFailed ? 'studio.inspire.videoFailed' : 'studio.inspire.videoLoading')}</span>
              </div> : null}
            </>
          ) : (
            <>
                <img
                key={`${item.id}:${imgSrc}`}
                ref={imageRef}
                className={`ofs-inspire-modal-img${imgLoaded ? ' is-loaded' : ''}`}
                src={imgSrc}
                alt={item.prompt.slice(0, 120)}
                referrerPolicy="no-referrer"
                draggable={false}
                style={{ transform: `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.scale})` }}
                onDoubleClick={toggleZoom}
                onPointerDown={(event) => {
                  if (viewRef.current.scale <= 1 || event.button !== 0 || dragRef.current) return
                  event.preventDefault()
                  imageMotionRef.current?.cancel()
                  dragRef.current = { id: event.pointerId, x: event.clientX, y: event.clientY, view: viewRef.current }
                  event.currentTarget.setPointerCapture(event.pointerId)
                  setDragging(true)
                }}
                onPointerMove={(event) => {
                  const drag = dragRef.current
                  if (!drag || drag.id !== event.pointerId) return
                  updateView(constrainView({
                    scale: drag.view.scale,
                    x: drag.view.x + event.clientX - drag.x,
                    y: drag.view.y + event.clientY - drag.y,
                  }))
                }}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
                onLostPointerCapture={() => { dragRef.current = null; setDragging(false) }}
                onLoad={(event) => {
                  setImgLoaded(true)
                  setImgFailed(false)
                  updateView(constrainView(viewRef.current))
                  const image = event.currentTarget
                  if (motionAllowed() && typeof image.animate === 'function') {
                    imageMotionRef.current?.cancel()
                    imageMotionRef.current = image.animate([
                      { opacity: 0.6, transform: `translateX(${directionRef.current * 12}px) scale(0.99)` },
                      { opacity: 1, transform: 'translateX(0) scale(1)' },
                    ], { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' })
                  }
                }}
                onError={() => {
                  if (imgSrc !== item.originalUrl && item.originalUrl) {
                    setImgSrc(item.originalUrl)
                  } else {
                    setImgFailed(true)
                  }
                }}
              />
              {!imgLoaded ? <div className="ofs-inspire-modal-image-status" role="status">
                <Icon name="image" size={24} />
                <span>{t(imgFailed ? 'studio.inspire.imageFailed' : 'studio.inspire.imageLoading')}</span>
                {imgFailed ? <button type="button" className="ofs-inspire-image-retry" onClick={() => {
                  setImgFailed(false)
                  if (imageRef.current) imageRef.current.src = imgSrc
                }}><Icon name="refresh" size={14} />{t('studio.inspire.retry')}</button> : null}
              </div> : null}
            </>
          )}
          </div>

          <div className="ofs-inspire-view-tools">
            <span className="ofs-inspire-view-hint">
              {t(isVideo
                ? 'studio.inspire.videoInspectHint'
                : (view.scale > 1 ? 'studio.inspire.dragHint' : 'studio.inspire.inspectHint'))}
            </span>
            <div className="ofs-inspire-pagination" role="group" aria-label={t('studio.inspire.browse')}>
              <button type="button" className="ofs-inspire-modal-nav" aria-label={t('studio.inspire.prev')} title={t('studio.inspire.prev')} disabled={index === 0} onClick={onPrev}>
                <Icon name="chevronLeft" size={18} />
              </button>
              <span className="ofs-inspire-modal-position" aria-live="polite" aria-atomic="true">{index + 1} / {total}</span>
              <button type="button" className="ofs-inspire-modal-nav" aria-label={t('studio.inspire.next')} title={t('studio.inspire.next')} disabled={index === total - 1} onClick={onNext}>
                <Icon name="chevronRight" size={18} />
              </button>
            </div>
            {!isVideo ? (
              <button
                type="button"
                className="ofs-inspire-zoom-btn"
                aria-label={t(view.scale > 1 ? 'studio.stage.fit' : 'studio.stage.zoomIn')}
                title={t(view.scale > 1 ? 'studio.stage.fit' : 'studio.stage.zoomIn')}
                aria-pressed={view.scale > 1}
                disabled={!imgLoaded || imgFailed}
                onClick={() => toggleZoom()}
              >
                <Icon name="expand" size={15} />
                <span>{view.scale > 1 ? `${Math.round(view.scale * 100)}%` : t('studio.inspire.detail')}</span>
              </button>
            ) : <span aria-hidden="true" />}
          </div>
        </div>

        <aside className="ofs-inspire-modal-side">
          <div className="ofs-inspire-modal-content" ref={contentRef}>
            <div className="ofs-inspire-modal-head">
              <h2 className="ofs-inspire-detail-heading">
                {t(isVideo ? 'studio.inspire.videoPreviewModalTitle' : 'studio.inspire.previewModalTitle')}
              </h2>
              <div className="ofs-inspire-modal-badges">
                {item.baseModel ? <span className="ofs-inspire-badge is-primary">{item.baseModel}</span> : null}
                {item.modelName && item.modelName !== item.baseModel ? (
                  <span className="ofs-inspire-badge">{item.modelName}</span>
                ) : null}
              </div>
              {item.author ? (
                <p className="ofs-inspire-modal-author">@{item.author}</p>
              ) : null}
            </div>

            {specParts.length > 0 ? (
              <div className="ofs-inspire-modal-specs">
                {specParts.map((part) => (
                  <span key={part} className="ofs-inspire-spec-chip">{part}</span>
                ))}
              </div>
            ) : null}

            <div className="ofs-inspire-modal-block">
              <div className="ofs-inspire-modal-block-head">
                <span>{t('studio.prompt')}</span>
                <button
                  type="button"
                  className={`ofs-inspire-copy-btn${copyState === 'copied' ? ' is-copied' : copyState === 'failed' ? ' is-failed' : ''}`}
                  onClick={copyPrompt}
                >
                  <Icon name={copyState === 'copied' ? 'check' : 'copy'} size={12} />
                  <span aria-live="polite">{t(copyState === 'copied' ? 'studio.inspire.copied' : copyState === 'failed' ? 'studio.inspire.copyFailed' : 'studio.inspire.copyPrompt')}</span>
                </button>
              </div>
              <div className="ofs-inspire-prompt-box">{item.prompt}</div>
            </div>

            {item.negativePrompt ? (
              <details key={item.id} className="ofs-inspire-negative">
                <summary tabIndex={0}><span>{t('studio.inspire.negativePrompt')}</span><Icon name="chevronDown" size={14} /></summary>
                <div className="ofs-inspire-prompt-box is-negative">{item.negativePrompt}</div>
              </details>
            ) : null}

            {(() => {
              const rawTags = Array.isArray(item.tags) ? item.tags : []
              const tags = []
              const seen = new Set()
              for (const raw of rawTags) {
                const tag = String(raw || '').trim()
                const key = tag.toLowerCase()
                if (!tag || seen.has(key)) continue
                seen.add(key)
                tags.push(tag)
              }
              if (tags.length === 0) return null
              const visibleTags = tagsExpanded ? tags : tags.slice(0, MODAL_TAG_LIMIT)
              const hasMoreTags = tags.length > MODAL_TAG_LIMIT
              return (
                <div className="ofs-inspire-modal-block ofs-inspire-modal-tags">
                  <div className="ofs-inspire-modal-block-head">
                    <span>{t('studio.inspire.tags')}</span>
                    {hasMoreTags ? (
                      <button
                        type="button"
                        className="ofs-inspire-tags-more"
                        onClick={() => setTagsExpanded((prev) => !prev)}
                      >
                        {tagsExpanded
                          ? t('studio.inspire.tagsCollapse')
                          : formatText(t('studio.inspire.tagsShowAll'), { count: tags.length })}
                      </button>
                    ) : null}
                  </div>
                  <div className="ofs-inspire-tag-list">
                    {visibleTags.map((tag) => {
                      const lower = tag.toLowerCase()
                      const included = includeTerms.includes(lower)
                      const excluded = excludeTerms.includes(lower)
                      return typeof onToggleIncludeTag === 'function' ? (
                        <button
                          key={lower}
                          type="button"
                          className={`ofs-inspire-tag-chip${included ? ' is-included' : ''}${excluded ? ' is-excluded' : ''}`}
                          aria-pressed={included}
                          title={t(included ? 'studio.inspire.filterTagActiveHint' : 'studio.inspire.filterTagHint')}
                          onClick={() => onToggleIncludeTag(lower)}
                        >
                          {included ? <Icon name="check" size={11} /> : null}
                          <span>{tag}</span>
                        </button>
                      ) : (
                        <span key={lower} className="ofs-inspire-tag-chip">{tag}</span>
                      )
                    })}
                  </div>
                </div>
              )
            })()}

            <div className="ofs-inspire-modal-match">
              <Icon name="sparkles" size={13} />
              <span>
                {matchedPreset
                  ? formatText(t('studio.inspire.willMatchModel'), {
                      model: matchedPreset.short || matchedPreset.label || matchedPreset.id,
                    })
                  : t('studio.inspire.keepCurrentModel')}
              </span>
            </div>
          </div>

          <div className="ofs-inspire-modal-actions">
            <button
              type="button"
              className="ofs-inspire-cta-primary"
              disabled={frameBusy}
              onClick={() => onApply(item, { switchModel: true, applyFrame: true })}
            >
              <Icon name="sparkles" size={14} />
              <span>{t('studio.inspire.applyAll')}</span>
            </button>
            {isVideo && typeof onApplyWithFirstFrame === 'function' && (item.posterUrl || item.thumbUrl) ? (
              <button
                type="button"
                className="ofs-inspire-cta-secondary ofs-inspire-cta-frame"
                disabled={frameBusy}
                onClick={() => onApplyWithFirstFrame(item)}
              >
                <Icon name="image" size={14} />
                <span>{t(frameBusy ? 'studio.inspire.applyingCoverFrame' : 'studio.inspire.applyWithCoverFrame')}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="ofs-inspire-cta-secondary"
              disabled={frameBusy}
              onClick={() => onApply(item, { switchModel: false, applyFrame: false })}
            >
              {t('studio.inspire.applyPromptOnly')}
            </button>
          </div>
        </aside>
      </div>
    </dialog>
  )

  const portalHost = typeof document !== 'undefined'
    ? (document.querySelector('.ofs-root') || document.body)
    : null
  return portalHost ? createPortal(node, portalHost) : node
}

function FilterTermField({
  label,
  terms,
  value,
  onChange,
  onAdd,
  onRemove,
  placeholder,
  rating,
  localTags,
  isExclude = false,
  t,
}) {
  const [focused, setFocused] = React.useState(false)
  const [dropdownDismissed, setDropdownDismissed] = React.useState(false)
  const [debouncedQuery, setDebouncedQuery] = React.useState('')
  const [activeIndex, setActiveIndex] = React.useState(-1)
  const inputRef = React.useRef(null)
  const listRef = React.useRef(null)
  const listboxId = React.useId()

  React.useEffect(() => {
    const q = value.trim().toLowerCase()
    if (!q) {
      setDebouncedQuery('')
      return undefined
    }
    const timer = setTimeout(() => setDebouncedQuery(q), 180)
    return () => clearTimeout(timer)
  }, [value])

  const remoteQuery = useInspirationTagSuggestionsQuery({
    q: debouncedQuery,
    rating,
    enabled: focused && !dropdownDismissed && debouncedQuery.length >= 1,
  })

  const candidates = React.useMemo(() => {
    const q = value.trim().toLowerCase()
    if (!q) return []
    const taken = new Set(terms)
    const out = []
    const seen = new Set()
    const pushIfMatch = (tag) => {
      if (!tag || taken.has(tag) || seen.has(tag) || !tag.includes(q)) return
      seen.add(tag)
      out.push(tag)
    }
    for (const { tag } of localTags) pushIfMatch(tag)
    for (const tag of remoteQuery.data || []) pushIfMatch(tag)
    return out.sort((a, b) => {
      const aPre = a.startsWith(q) ? 0 : 1
      const bPre = b.startsWith(q) ? 0 : 1
      return (aPre - bPre) || (a.length - b.length)
    }).slice(0, 8)
  }, [value, terms, localTags, remoteQuery.data])

  React.useEffect(() => {
    setActiveIndex(-1)
  }, [candidates.length, value])

  React.useEffect(() => {
    if (activeIndex < 0 || !listRef.current) return
    const option = listRef.current.children[activeIndex]
    if (option && typeof option.scrollIntoView === 'function') {
      option.scrollIntoView({ block: 'nearest' })
    }
  }, [activeIndex])

  const showDropdown = focused && !dropdownDismissed && value.trim().length > 0 && (candidates.length > 0 || remoteQuery.isFetching)
  const activeOptionId = showDropdown && activeIndex >= 0 && candidates[activeIndex]
    ? `${listboxId}-opt-${activeIndex}`
    : undefined

  return (
    <div className="ofs-inspire-filter-group">
      <span className="ofs-inspire-filter-label">{label}</span>
      <div className="ofs-inspire-filter-field-wrap">
        <div
          className="ofs-inspire-filter-field"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              event.preventDefault()
              inputRef.current?.focus()
            }
          }}
        >
          {terms.map((term) => (
            <span key={term} className={`ofs-inspire-filter-chip${isExclude ? ' is-exclude' : ''}`}>
              <span>{term}</span>
              <button
                type="button"
                className="ofs-inspire-filter-chip-x"
                aria-label={`${t('studio.inspire.filterRemove')} ${term}`}
                onClick={() => onRemove(term)}
              >
                <Icon name="close" size={11} />
              </button>
            </span>
          ))}
          <input
            ref={inputRef}
            type="text"
            className="ofs-inspire-filter-input"
            value={value}
            placeholder={placeholder}
            aria-label={label}
            role="combobox"
            aria-expanded={showDropdown}
            aria-autocomplete="list"
            aria-controls={showDropdown ? listboxId : undefined}
            aria-activedescendant={activeOptionId}
            onFocus={() => {
              setFocused(true)
              setDropdownDismissed(false)
            }}
            onBlur={() => {
              setFocused(false)
              setActiveIndex(-1)
            }}
            onChange={(e) => {
              setDropdownDismissed(false)
              onChange(e.target.value)
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent?.isComposing || e.keyCode === 229) return
              if (e.key === 'ArrowDown' && candidates.length > 0) {
                e.preventDefault()
                setDropdownDismissed(false)
                setActiveIndex((idx) => (idx + 1) % candidates.length)
              } else if (e.key === 'ArrowUp' && candidates.length > 0) {
                e.preventDefault()
                setDropdownDismissed(false)
                setActiveIndex((idx) => (idx <= 0 ? candidates.length - 1 : idx - 1))
              } else if (e.key === 'Escape') {
                if (showDropdown) {
                  e.preventDefault()
                  setDropdownDismissed(true)
                  setActiveIndex(-1)
                }
              } else if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
                e.preventDefault()
                if (activeIndex >= 0 && candidates[activeIndex]) {
                  onAdd(candidates[activeIndex])
                } else {
                  onAdd(value)
                }
                setActiveIndex(-1)
              } else if (e.key === 'Backspace' && !value && terms.length > 0) {
                onRemove(terms[terms.length - 1])
              }
            }}
          />
          {value.trim() ? (
            <button
              type="button"
              className="ofs-inspire-filter-add"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onAdd(value)}
            >
              {t('studio.inspire.filterAdd')}
            </button>
          ) : null}
        </div>
        {showDropdown ? (
          <ul ref={listRef} id={listboxId} className="ofs-inspire-filter-dropdown" role="listbox">
            {candidates.map((tag, idx) => (
              <li
                key={tag}
                id={`${listboxId}-opt-${idx}`}
                role="option"
                aria-selected={idx === activeIndex}
                className={`ofs-inspire-filter-option${idx === activeIndex ? ' is-active' : ''}`}
                onMouseEnter={() => setActiveIndex(idx)}
                onMouseDown={(e) => {
                  e.preventDefault()
                  onAdd(tag)
                  setActiveIndex(-1)
                }}
              >
                <span>{tag}</span>
              </li>
            ))}
            {candidates.length === 0 && remoteQuery.isFetching ? (
              <li className="ofs-inspire-filter-option is-hint">{t('studio.inspire.filterSearchingTags')}</li>
            ) : null}
          </ul>
        ) : null}
      </div>
    </div>
  )
}

export function InspirationWall({
  t,
  mediaType = 'image',
  stopped = false,
  fallbackKeys = [],
  presets = [],
  provider = '',
  onUseText,
  onApplyItem,
  onApplyWithFirstFrame,
  onToast,
}) {
  const feedType = mediaType === 'video' ? 'video' : 'image'
  const [initial] = React.useState(() => {
    const selection = inspirationCache.selection(feedType)
    const savedFilters = inspirationCache.filters()
    const includeStr = savedFilters.include.join(',')
    const excludeStr = savedFilters.exclude.join(',')
    return {
      ...selection,
      savedFilters,
      bucket: inspirationCache.read(selection.sort, selection.period, feedType, 'sfw', includeStr, excludeStr),
    }
  })
  const [rating, setRating] = React.useState('sfw')
  const [sort, setSort] = React.useState(initial.sort)
  const [period, setPeriod] = React.useState(initial.period)
  const [includeTerms, setIncludeTerms] = React.useState(initial.savedFilters.include)
  const [excludeTerms, setExcludeTerms] = React.useState(initial.savedFilters.exclude)
  const [includeInput, setIncludeInput] = React.useState('')
  const [excludeInput, setExcludeInput] = React.useState('')
  const [filtersOpen, setFiltersOpen] = React.useState(
    () => initial.savedFilters.include.length > 0 || initial.savedFilters.exclude.length > 0,
  )
  const [previewIndex, setPreviewIndex] = React.useState(-1)
  const [hoveredId, setHoveredId] = React.useState('')
  const [frameBusy, setFrameBusy] = React.useState(false)
  const [appliedId, setAppliedId] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [columnCount, setColumnCount] = React.useState(3)
  const noticeTimerRef = React.useRef(null)
  const prevFeedTypeRef = React.useRef(feedType)
  const forceRefreshRef = React.useRef(false)
  const includeParam = React.useMemo(() => includeTerms.join(','), [includeTerms])
  const excludeParam = React.useMemo(() => excludeTerms.join(','), [excludeTerms])
  const activeFilterCount = includeTerms.length + excludeTerms.length
  // 冷启动首帧：宿主还没响应时先用本地缓存填充，和迁移前的「缓存先行」一致（仅 SFW 默认流）。
  const initialItems = rating === 'sfw' && sort === initial.sort && period === initial.period && initial.bucket
    ? initial.bucket.items
    : []

  React.useEffect(() => () => {
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
  }, [])

  const gridRef = React.useRef(null)
  const scrollRef = React.useRef(null)
  const sentinelRef = React.useRef(null)
  // 监听容器宽度动态调整瀑布流列数。
  React.useEffect(() => {
    const node = gridRef.current
    if (!node || typeof ResizeObserver !== 'function') return undefined
    const update = () => setColumnCount(columnCountForWidth(node.clientWidth))
    update()
    const observer = new ResizeObserver(update)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const feed = useInspirationsInfiniteQuery(
    { type: feedType, rating, sort, period, include: includeParam, exclude: excludeParam },
    { forceRefreshRef },
  )
  const fetchedItems = React.useMemo(() => flattenInspirations(feed.data), [feed.data])
  const items = feed.data ? fetchedItems : initialItems
  const nextCursor = feed.hasNextPage ? (feed.data?.pages.at(-1)?.nextCursor ?? null) : null
  const loading = feed.isPending && initialItems.length === 0
  const refreshing = feed.isFetching && !feed.isFetchingNextPage
  const busy = loading || refreshing
  const loadingMore = feed.isFetchingNextPage
  const error = feed.isError ? feed.error.message || t('studio.inspire.loadFailed') : ''
  const nextPageError = Boolean(error && items.length > 0 && feed.isFetchNextPageError)
  const showingCached = Boolean(feed.data?.pages[0]?.fromCache) && Boolean(error) && !nextPageError

  const prefetchMore = React.useCallback(() => {
    if (nextCursor && !feed.isFetchingNextPage && !error) void feed.fetchNextPage()
  }, [nextCursor, feed, error])

  /** 手动刷新：翻页游标一并重置，从第一页重新取。 */
  const reload = React.useCallback(
    (options = {}) => {
      if (options.reset !== false && scrollRef.current) scrollRef.current.scrollTop = 0
      if (options.force) forceRefreshRef.current = true
      void feed.refetch()
    },
    [feed],
  )

  // 媒体类型、分级或筛选变化时在绘制前切换桶，避免短暂显示上一模式/筛选的卡片。
  React.useLayoutEffect(() => {
    if (prevFeedTypeRef.current !== feedType) {
      prevFeedTypeRef.current = feedType
      const saved = inspirationCache.selection(feedType)
      setSort(saved.sort)
      setPeriod(saved.period)
      setHoveredId('')
      setAppliedId('')
    } else {
      inspirationCache.select(sort, period, feedType)
    }
    setHoveredId('')
    setPreviewIndex(-1)
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }, [feedType, rating, sort, period, includeParam, excludeParam])

  // 滚到底部自动翻页。
  React.useEffect(() => {
    const sentinel = sentinelRef.current
    if (!sentinel || !nextCursor || loading || loadingMore || error || typeof IntersectionObserver !== 'function') {
      return undefined
    }
    const observer = new IntersectionObserver((entries) => {
      if (!feed.isFetchingNextPage && entries.some((entry) => entry.isIntersecting)) {
        void feed.fetchNextPage()
      }
    }, { root: scrollRef.current, rootMargin: '320px 0px' })
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [nextCursor, loading, loadingMore, error, feed])

  const columns = React.useMemo(() => distributeColumns(items, columnCount), [items, columnCount])
  const suggestedTags = React.useMemo(
    () => extractSuggestedTags(items, { include: includeTerms, exclude: excludeTerms, limit: 14 }),
    [items, includeTerms, excludeTerms],
  )
  const activePreviewItem = previewIndex >= 0 && previewIndex < items.length ? items[previewIndex] : null

  // 每取到新页就同步本地缓存：冷启动（宿主未起来）时用它做首帧，与迁移前一致。
  React.useEffect(() => {
    if (!feed.data || items.length === 0) return
    const at = feed.data.pages[0]?.cachedAt || Date.now()
    inspirationCache.write(sort, period, items, nextCursor, at, feedType, rating, includeParam, excludeParam)
  }, [feed.data, items, nextCursor, sort, period, feedType, rating, includeParam, excludeParam])

  function commitFilterTerms(nextInclude, nextExclude) {
    setIncludeTerms(nextInclude)
    setExcludeTerms(nextExclude)
    inspirationCache.setFilters({ include: nextInclude, exclude: nextExclude })
  }

  function addFilterTerm(kind, rawValue) {
    const parts = String(rawValue || '').split(/[,，\n]+/).map(s => s.trim().toLowerCase()).filter(Boolean)
    if (parts.length === 0) return
    const current = kind === 'include' ? includeTerms : excludeTerms
    const merged = [...current]
    for (const part of parts) {
      if (part.length <= 48 && !merged.includes(part) && merged.length < 20) merged.push(part)
    }
    if (kind === 'include') {
      commitFilterTerms(merged, excludeTerms)
      setIncludeInput('')
    } else {
      commitFilterTerms(includeTerms, merged)
      setExcludeInput('')
    }
  }

  function removeFilterTerm(kind, term) {
    if (kind === 'include') {
      commitFilterTerms(includeTerms.filter(tItem => tItem !== term), excludeTerms)
    } else {
      commitFilterTerms(includeTerms, excludeTerms.filter(tItem => tItem !== term))
    }
  }

  function clearAllFilterTerms() {
    setIncludeInput('')
    setExcludeInput('')
    commitFilterTerms([], [])
  }

  function showApplyNotice(outcome) {
    if (!outcome) return
    const modelLabel = outcome.matchedPreset
      ? (outcome.matchedPreset.short || outcome.matchedPreset.label || outcome.matchedPreset.id)
      : ''
    let message = t('studio.inspire.appliedPromptOnly')
    if (outcome.attachedFirstFrame) {
      message = modelLabel
        ? formatText(t('studio.inspire.appliedWithCoverFrameModel'), { model: modelLabel })
        : t('studio.inspire.appliedWithCoverFrame')
    } else if (modelLabel && outcome.ratioId) {
      message = formatText(t('studio.inspire.appliedWithModelRatio'), { model: modelLabel, ratio: outcome.ratioId })
    } else if (modelLabel) {
      message = formatText(t('studio.inspire.appliedWithModel'), { model: modelLabel })
    } else if (outcome.ratioId) {
      message = formatText(t('studio.inspire.appliedWithRatio'), { ratio: outcome.ratioId })
    }
    setNotice(message)
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = setTimeout(() => setNotice(''), 3800)
    if (typeof onToast === 'function') onToast(message)
  }

  function handleApply(item, options) {
    if (typeof onApplyItem !== 'function') return
    const outcome = onApplyItem(item, options)
    setAppliedId(item.id)
    setPreviewIndex(-1)
    showApplyNotice(outcome)
  }

  async function handleApplyWithFirstFrame(item) {
    if (typeof onApplyWithFirstFrame !== 'function' || frameBusy) return
    setFrameBusy(true)
    try {
      const outcome = await onApplyWithFirstFrame(item)
      if (!outcome) return
      setAppliedId(item.id)
      setPreviewIndex(-1)
      showApplyNotice(outcome)
    } finally {
      setFrameBusy(false)
    }
  }

  return (
    <div className="ofs-inspire-wall" ref={gridRef}>
      <header className="ofs-inspire-bar">
        <div className="ofs-inspire-bar-title">
          <h2 className="ofs-inspire-heading">
            {t(feedType === 'video' ? 'studio.inspire.videoWallTitle' : 'studio.inspire.wallTitle')}
          </h2>
          <p className="ofs-inspire-sub" aria-live="polite">
            {notice ? (
              <span className="ofs-inspire-notice" role="status">
                <Icon name="check" size={12} />
                {notice}
              </span>
            ) : (stopped ? t('studio.stage.stoppedHint') : t(feedType === 'video' ? 'studio.inspire.videoWallSubtitle' : 'studio.inspire.wallSubtitle'))}
          </p>
        </div>

        <div className="ofs-inspire-controls">
          <div className="ofs-inspire-seg is-sort" role="group" aria-label={t('studio.inspire.sortLabel')}>
            {SORT_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                aria-pressed={sort === opt.id}
                className={`ofs-inspire-seg-btn${sort === opt.id ? ' is-on' : ''}`}
                onClick={() => setSort(opt.id)}
              >
                {t(opt.labelKey)}
              </button>
            ))}
          </div>

          <div className="ofs-inspire-seg" role="group" aria-label={t('studio.inspire.periodLabel')}>
            {PERIOD_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                aria-pressed={period === opt.id}
                className={`ofs-inspire-seg-btn${period === opt.id ? ' is-on' : ''}`}
                onClick={() => setPeriod(opt.id)}
              >
                {t(opt.labelKey)}
              </button>
            ))}
          </div>

          <div className="ofs-inspire-seg is-rating" role="group" aria-label={t('studio.inspire.ratingLabel')}>
            {RATING_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                aria-pressed={rating === opt.id}
                className={`ofs-inspire-seg-btn${opt.id === 'nsfw' ? ' is-nsfw' : ''}${rating === opt.id ? ' is-on' : ''}`}
                onClick={() => setRating(opt.id)}
              >
                {t(opt.labelKey)}
              </button>
            ))}
          </div>

          <button
            type="button"
            className={`ofs-inspire-filter-btn${filtersOpen || activeFilterCount > 0 ? ' is-on' : ''}`}
            aria-expanded={filtersOpen}
            aria-label={t('studio.inspire.filterToggle')}
            title={t('studio.inspire.filterToggle')}
            onClick={() => setFiltersOpen((prev) => !prev)}
          >
            <Icon name="sliders" size={14} />
            <span>{t('studio.inspire.filter')}</span>
            {activeFilterCount > 0 ? (
              <span className="ofs-inspire-filter-badge">{activeFilterCount}</span>
            ) : null}
          </button>

          <button
            type="button"
            className={`ofs-inspire-refresh${busy ? ' is-spinning' : ''}`}
            title={t('studio.inspire.refresh')}
            aria-label={t('studio.inspire.refresh')}
            disabled={busy}
            onClick={() => reload({ force: true })}
          >
            <Icon name="refresh" size={14} />
          </button>
        </div>

        {filtersOpen ? (
          <div className="ofs-inspire-filter-bar" role="region" aria-label={t('studio.inspire.filterToggle')}>
            <FilterTermField
              label={t('studio.inspire.filterInclude')}
              terms={includeTerms}
              value={includeInput}
              onChange={setIncludeInput}
              onAdd={(val) => addFilterTerm('include', val)}
              onRemove={(term) => removeFilterTerm('include', term)}
              placeholder={t('studio.inspire.filterIncludePlaceholder')}
              rating={rating}
              localTags={suggestedTags}
              t={t}
            />

            <FilterTermField
              label={t('studio.inspire.filterExclude')}
              terms={excludeTerms}
              value={excludeInput}
              onChange={setExcludeInput}
              onAdd={(val) => addFilterTerm('exclude', val)}
              onRemove={(term) => removeFilterTerm('exclude', term)}
              placeholder={t('studio.inspire.filterExcludePlaceholder')}
              rating={rating}
              localTags={suggestedTags}
              isExclude
              t={t}
            />

            {activeFilterCount > 0 ? (
              <button
                type="button"
                className="ofs-inspire-filter-clear"
                onClick={clearAllFilterTerms}
              >
                {t('studio.inspire.filterClear')}
              </button>
            ) : null}

            {suggestedTags.length > 0 ? (
              <div className="ofs-inspire-filter-suggestions">
                <span className="ofs-inspire-filter-label">{t('studio.inspire.filterSuggested')}</span>
                <div className="ofs-inspire-suggest-list">
                  {suggestedTags.map(({ tag }) => (
                    <span key={tag} className="ofs-inspire-suggest-pill">
                      <button
                        type="button"
                        className="ofs-inspire-suggest-inc"
                        title={t('studio.inspire.filterSuggestedIncludeHint')}
                        onClick={() => addFilterTerm('include', tag)}
                      >
                        + {tag}
                      </button>
                      <button
                        type="button"
                        className="ofs-inspire-suggest-exc"
                        aria-label={`${t('studio.inspire.filterExclude')} ${tag}`}
                        title={t('studio.inspire.filterSuggestedExcludeHint')}
                        onClick={() => addFilterTerm('exclude', tag)}
                      >
                        −
                      </button>
                    </span>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
        {busy ? <span className="ofs-inspire-progress" aria-hidden="true" /> : null}
      </header>

      <div className="ofs-inspire-scroll" ref={scrollRef} aria-busy={busy || loadingMore}>
        {error && items.length > 0 && !nextPageError ? (
          <div className="ofs-inspire-inline-error" role="alert">
            <Icon name="alert" size={14} />
            <span className="ofs-inspire-inline-error-text">{showingCached ? t('studio.inspire.cachedFallback') : error}</span>
            <button
              type="button"
              className="ofs-inspire-inline-retry"
              onClick={() => reload({ force: true })}
            >
              <Icon name="refresh" size={12} />
              <span>{t('studio.inspire.retry')}</span>
            </button>
          </div>
        ) : null}
        {loading && items.length === 0 ? (
          <div className="ofs-inspire-skeleton" style={{ '--ofs-inspire-cols': String(columnCount) }} aria-busy="true">
            {SKELETON_RATIOS.map((ratio, idx) => (
              <div key={idx} className="ofs-inspire-skeleton-card" style={{ aspectRatio: String(ratio) }} />
            ))}
          </div>
        ) : error && items.length === 0 ? (
          <div className="ofs-inspire-fallback" role="status">
            <div className="ofs-inspire-error-box">
              <Icon name="alert" size={18} />
              <p className="ofs-inspire-error-title">{t('studio.inspire.loadFailedTitle')}</p>
              <p className="ofs-inspire-error-msg">{error}</p>
              <button
                type="button"
                className="ofs-inspire-retry-btn"
                onClick={() => reload({ force: true })}
              >
                <Icon name="refresh" size={13} />
                <span>{t('studio.inspire.retry')}</span>
              </button>
            </div>
            {fallbackKeys.length > 0 && typeof onUseText === 'function' ? (
              <div className="ofs-inspire-local-wrap">
                <InspirationPicker t={t} keys={fallbackKeys} onUse={onUseText} />
              </div>
            ) : null}
          </div>
        ) : !loading && items.length === 0 ? (
          <div className="ofs-inspire-fallback" role="status">
            <div className="ofs-inspire-error-box">
              <Icon name={feedType === 'video' ? 'film' : 'image'} size={24} />
              <p className="ofs-inspire-error-title">{t('studio.inspire.emptyTitle')}</p>
              <p className="ofs-inspire-error-msg">
                {t(activeFilterCount > 0 ? 'studio.inspire.emptyFilteredHint' : 'studio.inspire.emptyHint')}
              </p>
              <div className="ofs-inspire-empty-actions">
                {activeFilterCount > 0 ? (
                  <button
                    type="button"
                    className="ofs-inspire-retry-btn"
                    onClick={clearAllFilterTerms}
                  >
                    <Icon name="close" size={12} />
                    <span>{t('studio.inspire.filterClear')}</span>
                  </button>
                ) : null}
                {nextCursor ? (
                  <button
                    type="button"
                    className="ofs-inspire-retry-btn"
                    disabled={loadingMore}
                    onClick={() => { if (!feed.isFetchingNextPage) void feed.fetchNextPage() }}
                  >
                    <Icon name="refresh" size={13} />
                    <span>{t(loadingMore ? 'studio.inspire.loadingMore' : 'studio.inspire.scanNextPage')}</span>
                  </button>
                ) : null}
              </div>
            </div>
            {fallbackKeys.length > 0 && typeof onUseText === 'function' ? (
              <div className="ofs-inspire-local-wrap"><InspirationPicker t={t} keys={fallbackKeys} onUse={onUseText} /></div>
            ) : null}
          </div>
        ) : (
          <>
            <div className="ofs-inspire-masonry" style={{ '--ofs-inspire-cols': String(columnCount) }}>
              {columns.map((col, colIndex) => (
                <div key={colIndex} className="ofs-inspire-col">
                  {col.map(({ item, index }) => (
                    <InspirationCard
                      key={item.id}
                      item={item}
                      t={t}
                      applied={appliedId === item.id}
                      hoverPlaying={previewIndex < 0 && hoveredId === item.id}
                      onHoverChange={setHoveredId}
                      onOpen={() => {
                        setHoveredId('')
                        setPreviewIndex(index)
                      }}
                      onQuickUse={(picked) => handleApply(picked, { switchModel: true, applyFrame: true })}
                    />
                  ))}
                </div>
              ))}
            </div>

            <div className="ofs-inspire-footer" ref={sentinelRef}>
              {loadingMore ? (
                <span className="ofs-inspire-more-hint">{t('studio.inspire.loadingMore')}</span>
              ) : nextPageError ? (
                <div className="ofs-inspire-footer-error" role="alert">
                  <span className="ofs-inspire-more-hint">{error}</span>
                  <button
                    type="button"
                    className="ofs-inspire-inline-retry"
                    onClick={() => { if (!feed.isFetchingNextPage) void feed.fetchNextPage() }}
                  >
                    <Icon name="refresh" size={12} />
                    <span>{t('studio.inspire.retry')}</span>
                  </button>
                </div>
              ) : nextCursor ? (
                <button
                  type="button"
                  className="ofs-inspire-more-btn"
                  disabled={busy}
                  onClick={() => { if (!feed.isFetchingNextPage) void feed.fetchNextPage() }}
                >
                  {t('studio.inspire.loadMore')}
                </button>
              ) : items.length > 0 ? (
                <span className="ofs-inspire-more-hint">{t('studio.inspire.noMore')}</span>
              ) : null}
            </div>
          </>
        )}
      </div>

      {activePreviewItem ? (
        <InspirationPreviewModal
          t={t}
          item={activePreviewItem}
          index={previewIndex}
          total={items.length}
          presets={presets}
          provider={provider}
          frameBusy={frameBusy}
          includeTerms={includeTerms}
          excludeTerms={excludeTerms}
          onClose={() => setPreviewIndex(-1)}
          onPrev={() => setPreviewIndex((i) => Math.max(0, i - 1))}
          onNext={() => setPreviewIndex((i) => Math.min(items.length - 1, i + 1))}
          onApply={handleApply}
          onApplyWithFirstFrame={feedType === 'video' ? handleApplyWithFirstFrame : undefined}
          onPrefetchMore={prefetchMore}
          onToggleIncludeTag={(tag) => {
            if (includeTerms.includes(tag)) {
              removeFilterTerm('include', tag)
            } else {
              const nextInclude = includeTerms.length < 20 ? [...includeTerms, tag] : includeTerms
              const nextExclude = excludeTerms.filter(tItem => tItem !== tag)
              commitFilterTerms(nextInclude, nextExclude)
              setFiltersOpen(true)
            }
            setPreviewIndex(-1)
          }}
        />
      ) : null}
    </div>
  )
}

/**
 * 草稿舞台的视觉灵感墙（InspirationWall）：
 *  - 从宿主代理拉取公开生图作品流，按原图宽高比排布多列瀑布流；
 *  - 点击任意画面弹出沉浸式大图预览（左图右词、支持键盘左右翻页），一键「做同款」直接带入左栏表单；
 *  - 持久缓存上次列表，过期时先展示再后台更新，网络异常仍可继续浏览；
 *  - 离线或上游异常时优雅降级为重试 + 本地文字灵感（InspirationPicker）。
 */

import React from 'react'
import { createPortal } from 'react-dom'

import { fetchInspirations } from '../../api/resources.js'
import { formatText } from '../../logic/format.js'
import { matchPresetForInspiration, matchRatioIdForDimensions } from '../../logic/inspiration.js'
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
  const posterSrc = item.posterUrl || item.thumbUrl || item.previewUrl || item.originalUrl
  const [loaded, setLoaded] = React.useState(false)
  const [failed, setFailed] = React.useState(false)
  const [src, setSrc] = React.useState(posterSrc)
  const [videoReady, setVideoReady] = React.useState(false)
  const imageRef = React.useRef(null)

  React.useLayoutEffect(() => {
    const nextSrc = item.posterUrl || item.thumbUrl || item.previewUrl || item.originalUrl
    setSrc(nextSrc)
    // 命中浏览器图片缓存时可能早于 effect 完成加载，直接读取解码状态避免重复显影。
    const image = imageRef.current
    setLoaded(Boolean(image?.getAttribute('src') === nextSrc && image.complete && image.naturalWidth > 0))
    setFailed(false)
  }, [item.id, item.posterUrl, item.thumbUrl, item.previewUrl, item.originalUrl])

  React.useEffect(() => {
    if (!hoverPlaying) setVideoReady(false)
  }, [hoverPlaying, item.id])

  const ratio = `${Math.max(1, Math.round(item.width || 1024))} / ${Math.max(1, Math.round(item.height || 1024))}`
  const modelTag = item.baseModel || item.modelName || ''

  return (
    <article
      className={`ofs-inspire-card${loaded ? ' is-loaded' : ''}${applied ? ' is-applied' : ''}${isVideo ? ' is-video' : ''}${hoverPlaying && videoReady ? ' is-playing' : ''}`}
      onMouseEnter={isVideo ? () => onHoverChange?.(item.id) : undefined}
      onMouseLeave={isVideo ? () => onHoverChange?.('') : undefined}
      onFocus={isVideo ? () => onHoverChange?.(item.id) : undefined}
      onBlur={isVideo ? (event) => {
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
          {isVideo && hoverPlaying && item.videoUrl ? (
            <video
              className={`ofs-inspire-card-video${videoReady ? ' is-ready' : ''}`}
              src={item.videoUrl}
              poster={src}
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
              className="ofs-inspire-quick-btn"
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

function InspirationPreviewModal({
  t,
  item,
  index,
  total,
  presets,
  provider,
  frameBusy = false,
  onClose,
  onPrev,
  onNext,
  onApply,
  onApplyWithFirstFrame,
}) {
  const isVideo = item.mediaType === 'video'
  const [imgSrc, setImgSrc] = React.useState(item.previewUrl || item.originalUrl)
  const [imgLoaded, setImgLoaded] = React.useState(false)
  const [copyState, setCopyState] = React.useState('')
  const [imgFailed, setImgFailed] = React.useState(false)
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
  const [view, setView] = React.useState({ scale: 1, x: 0, y: 0 })
  const [dragging, setDragging] = React.useState(false)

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
    directionRef.current = Math.sign(index - lastIndexRef.current)
    lastIndexRef.current = index
    imageMotionRef.current?.cancel()
    setImgSrc(item.previewUrl || item.originalUrl)
    setImgLoaded(false)
    setCopyState('')
    copyRequestRef.current += 1
    setImgFailed(false)
    clearTimeout(copyTimerRef.current)
    setView({ scale: 1, x: 0, y: 0 })
    setDragging(false)
    dragRef.current = null
    if (contentRef.current) contentRef.current.scrollTop = 0
  }, [item.id, item.previewUrl, item.originalUrl, index])

  function toggleZoom() {
    imageMotionRef.current?.cancel()
    setView((prev) => ({ scale: prev.scale > 1 ? 1 : 2, x: 0, y: 0 }))
  }

  function endDrag(event) {
    dragRef.current = null
    setDragging(false)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
  }

  React.useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport || typeof ResizeObserver !== 'function') return undefined
    const observer = new ResizeObserver(() => {
      setView({ scale: 1, x: 0, y: 0 })
      dragRef.current = null
      setDragging(false)
    })
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [])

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
  }, [index, total, onClose, onPrev, onNext])

  const matchedPreset = React.useMemo(
    () => matchPresetForInspiration({
      baseModel: item.baseModel,
      modelName: item.modelName,
      mediaType: isVideo ? 'video' : 'image',
    }, presets, provider),
    [item.baseModel, item.modelName, isVideo, presets, provider],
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
                  if (view.scale <= 1 || event.button !== 0 || dragRef.current) return
                  event.preventDefault()
                  dragRef.current = { id: event.pointerId, x: event.clientX, y: event.clientY, view }
                  event.currentTarget.setPointerCapture(event.pointerId)
                  setDragging(true)
                }}
                onPointerMove={(event) => {
                  const drag = dragRef.current
                  const viewport = viewportRef.current
                  if (!drag || drag.id !== event.pointerId || !viewport) return
                  const maxX = Math.max(0, (event.currentTarget.offsetWidth * drag.view.scale - viewport.clientWidth) / 2)
                  const maxY = Math.max(0, (event.currentTarget.offsetHeight * drag.view.scale - viewport.clientHeight) / 2)
                  setView({ scale: drag.view.scale,
                    x: Math.max(-maxX, Math.min(maxX, drag.view.x + event.clientX - drag.x)),
                    y: Math.max(-maxY, Math.min(maxY, drag.view.y + event.clientY - drag.y)),
                  })
                }}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
                onLostPointerCapture={() => { dragRef.current = null; setDragging(false) }}
                onLoad={(event) => {
                  setImgLoaded(true)
                  setImgFailed(false)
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
                onClick={toggleZoom}
              >
                <Icon name="expand" size={15} />
                <span>{view.scale > 1 ? '200%' : t('studio.inspire.detail')}</span>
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
                <button type="button" className={`ofs-inspire-copy-btn${copyState === 'copied' ? ' is-copied' : ''}`} onClick={copyPrompt}>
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
    return { ...selection, bucket: inspirationCache.read(selection.sort, selection.period, feedType) }
  })
  const [sort, setSort] = React.useState(initial.sort)
  const [period, setPeriod] = React.useState(initial.period)
  const initialBucket = initial.bucket
  const [items, setItems] = React.useState(initialBucket ? initialBucket.items : [])
  const [nextCursor, setNextCursor] = React.useState(initialBucket ? initialBucket.nextCursor : null)
  const [loading, setLoading] = React.useState(!initialBucket)
  const [loadingMore, setLoadingMore] = React.useState(false)
  const [error, setError] = React.useState('')
  const [showingCached, setShowingCached] = React.useState(Boolean(initialBucket?.stale))
  const [previewIndex, setPreviewIndex] = React.useState(-1)
  const [hoveredId, setHoveredId] = React.useState('')
  const [frameBusy, setFrameBusy] = React.useState(false)
  const [appliedId, setAppliedId] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [columnCount, setColumnCount] = React.useState(3)
  const noticeTimerRef = React.useRef(null)
  const prevFeedTypeRef = React.useRef(feedType)

  React.useEffect(() => () => {
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
  }, [])

  const gridRef = React.useRef(null)
  const scrollRef = React.useRef(null)
  const sentinelRef = React.useRef(null)
  const requestSeqRef = React.useRef(0)
  const abortRef = React.useRef(null)
  const itemsRef = React.useRef(items)
  const bucketAtRef = React.useRef(initialBucket?.at)
  const pendingRef = React.useRef(false)
  const tRef = React.useRef(t)
  tRef.current = t

  React.useEffect(() => () => {
    requestSeqRef.current += 1
    abortRef.current?.abort()
  }, [])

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

  const loadPage = React.useCallback(async ({
    targetType = feedType,
    targetSort,
    targetPeriod,
    cursor = '',
    append = false,
    refresh = false,
    background = false,
  }) => {
    if (append && pendingRef.current) return
    const seq = ++requestSeqRef.current
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    pendingRef.current = true

    if (append) {
      setLoadingMore(true)
    } else {
      setLoading(true)
      setLoadingMore(false)
      setError('')
      setShowingCached(itemsRef.current.length > 0)
      if (!background && scrollRef.current) {
        scrollRef.current.scrollTo({ top: 0, behavior: 'instant' })
      }
    }

    let res = await fetchInspirations({
      type: targetType,
      sort: targetSort,
      period: targetPeriod,
      cursor: cursor || undefined,
      limit: 24,
      refresh,
      signal: controller.signal,
    })
    if (seq !== requestSeqRef.current || controller.signal.aborted) return

    // 新端口 / 新进程下先拿宿主磁盘缓存，再异步请求新内容，旧卡片始终可操作。
    if (!append && !refresh && res.ok && res.data?.stale && Array.isArray(res.data.items)) {
      const cached = res.data
      itemsRef.current = cached.items
      bucketAtRef.current = cached.cachedAt
      setItems(cached.items)
      setNextCursor(cached.nextCursor || null)
      setShowingCached(true)
      inspirationCache.write(targetSort, targetPeriod, cached.items, cached.nextCursor, cached.cachedAt, targetType)
      background = true
      res = await fetchInspirations({
        type: targetType,
        sort: targetSort,
        period: targetPeriod,
        limit: 24,
        refresh: true,
        signal: controller.signal,
      })
      if (seq !== requestSeqRef.current || controller.signal.aborted) return
    }
    pendingRef.current = false

    if (!res.ok || !res.data || !Array.isArray(res.data.items)) {
      setError(res.message || tRef.current('studio.inspire.loadFailed'))
      setLoading(false)
      setLoadingMore(false)
      return
    }

    const incoming = res.data.items
    const next = typeof res.data.nextCursor === 'string' ? res.data.nextCursor : null
    const previousItems = itemsRef.current
    const seen = new Set(append ? previousItems.map(entry => entry.id) : [])
    const merged = append ? [...previousItems] : []
    for (const entry of incoming) {
      if (seen.has(entry.id)) continue
      seen.add(entry.id)
      merged.push(entry)
    }
    itemsRef.current = merged
    // 翻页不能让首屏的旧数据重新变为新鲜。
    const at = append ? bucketAtRef.current : (res.data.cachedAt || Date.now())
    bucketAtRef.current = at
    inspirationCache.write(targetSort, targetPeriod, merged, next, at, targetType)
    setItems(merged)
    setNextCursor(next)
    setShowingCached(false)
    if (!append) setPreviewIndex(previous => {
      const id = previousItems[previous]?.id
      return background && id ? merged.findIndex(entry => entry.id === id) : -1
    })
    setError('')
    setLoading(false)
    setLoadingMore(false)
  }, [feedType])

  // 媒体类型或筛选变化时在绘制前切换桶，避免短暂显示上一模式/筛选的卡片。
  React.useLayoutEffect(() => {
    let activeSort = sort
    let activePeriod = period
    if (prevFeedTypeRef.current !== feedType) {
      prevFeedTypeRef.current = feedType
      const saved = inspirationCache.selection(feedType)
      activeSort = saved.sort
      activePeriod = saved.period
      setSort(saved.sort)
      setPeriod(saved.period)
      setHoveredId('')
      setAppliedId('')
    } else {
      inspirationCache.select(activeSort, activePeriod, feedType)
    }
    requestSeqRef.current += 1
    abortRef.current?.abort()
    pendingRef.current = false
    setPreviewIndex(-1)
    const hit = inspirationCache.read(activeSort, activePeriod, feedType)
    itemsRef.current = hit?.items || []
    bucketAtRef.current = hit?.at
    setShowingCached(Boolean(hit?.stale))
    setError('')
    setLoadingMore(false)
    if (scrollRef.current) scrollRef.current.scrollTop = 0
    if (hit) {
      setItems(hit.items)
      setNextCursor(hit.nextCursor)
      setLoading(false)
      if (hit.stale) void loadPage({ targetType: feedType, targetSort: activeSort, targetPeriod: activePeriod, refresh: true, background: true })
      return
    }
    setItems([])
    setNextCursor(null)
    void loadPage({ targetType: feedType, targetSort: activeSort, targetPeriod: activePeriod, append: false })
  }, [feedType, sort, period, loadPage])

  // 滚到底部自动翻页。
  React.useEffect(() => {
    const sentinel = sentinelRef.current
    if (!sentinel || !nextCursor || loading || loadingMore || error || typeof IntersectionObserver !== 'function') {
      return undefined
    }
    const observer = new IntersectionObserver((entries) => {
      if (!pendingRef.current && entries.some((entry) => entry.isIntersecting)) {
        void loadPage({ targetType: feedType, targetSort: sort, targetPeriod: period, cursor: nextCursor, append: true })
      }
    }, { root: scrollRef.current, rootMargin: '320px 0px' })
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [nextCursor, loading, loadingMore, error, feedType, sort, period, loadPage])

  const columns = React.useMemo(() => distributeColumns(items, columnCount), [items, columnCount])
  const activePreviewItem = previewIndex >= 0 && previewIndex < items.length ? items[previewIndex] : null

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
          <p className="ofs-inspire-sub">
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

          <button
            type="button"
            className={`ofs-inspire-refresh${loading ? ' is-spinning' : ''}`}
            title={t('studio.inspire.refresh')}
            aria-label={t('studio.inspire.refresh')}
            disabled={loading}
            onClick={() => void loadPage({ targetType: feedType, targetSort: sort, targetPeriod: period, append: false, refresh: true })}
          >
            <Icon name="refresh" size={14} />
          </button>
        </div>
        {loading ? <span className="ofs-inspire-progress" aria-hidden="true" /> : null}
      </header>

      <div className="ofs-inspire-scroll" ref={scrollRef} aria-busy={loading || loadingMore}>
        {error && items.length > 0 ? (
          <div className="ofs-inspire-inline-error" role="alert">
            <Icon name="alert" size={14} />
            <span className="ofs-inspire-inline-error-text">{showingCached ? t('studio.inspire.cachedFallback') : error}</span>
            <button
              type="button"
              className="ofs-inspire-inline-retry"
              onClick={() => void loadPage({ targetType: feedType, targetSort: sort, targetPeriod: period, append: false, refresh: true })}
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
                onClick={() => void loadPage({ targetType: feedType, targetSort: sort, targetPeriod: period, append: false, refresh: true })}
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
              <p className="ofs-inspire-error-msg">{t('studio.inspire.emptyHint')}</p>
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
              ) : nextCursor ? (
                <button
                  type="button"
                  className="ofs-inspire-more-btn"
                  disabled={loading}
                  onClick={() => void loadPage({ targetType: feedType, targetSort: sort, targetPeriod: period, cursor: nextCursor, append: true })}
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
          onClose={() => setPreviewIndex(-1)}
          onPrev={() => setPreviewIndex((i) => Math.max(0, i - 1))}
          onNext={() => setPreviewIndex((i) => Math.min(items.length - 1, i + 1))}
          onApply={handleApply}
          onApplyWithFirstFrame={feedType === 'video' ? handleApplyWithFirstFrame : undefined}
        />
      ) : null}
    </div>
  )
}

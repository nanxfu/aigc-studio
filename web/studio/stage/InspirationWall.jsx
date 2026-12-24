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
  LORA_SCALE_BOUNDS,
  loraFamilyLabel,
  loraFamilyOf,
  supportsStyleLora,
} from '../../../shared/game-styles.js'
import { customModelToPreset, parseBaseModelUrl } from '../../../shared/custom-models.js'
import { buildCivitaiDownloadUrl, familiesCompatible } from '../../../shared/lora-card.js'
import { buildRecipeFromInspirationResource } from '../../../shared/lora-recipes.js'
import {
  flattenInspirations,
  useInspirationBookmarksQuery,
  useInspirationsInfiniteQuery,
  useInspirationTagSuggestionsQuery,
  useToggleInspirationBookmarkMutation,
} from '../../query/useInspirationQueries.ts'
import {
  useImportLoraFromUrlMutation,
  useInspectLoraUrlMutation,
  useSaveLoraRecipeMutation,
} from '../../query/useLoraLibraryQueries.ts'
import { formatText } from '../../logic/format.js'
import {
  extractSuggestedTags,
  matchesInspirationFilterTerms,
  matchRatioIdForDimensions,
  resolvePresetMatchForInspiration,
} from '../../logic/inspiration.js'
import { providerLabelOf } from '../../logic/status.js'
import {
  getCachedInspirationBookmarkThumbUrl,
  loadInspirationBookmarkThumbUrl,
} from '../../logic/inspirationBookmarkThumb.ts'
import { inspirationCache } from '../../logic/inspirationCache.js'
import { Icon } from '../icons.jsx'
import { useFocusTrap } from '../hooks/useFocusTrap.js'
import { motionAllowed } from '../workMotion.js'
import { InspirationPicker } from './InspirationPicker.jsx'
import { InspirationResourceCard, InspirationResourceDetailView } from './InspirationResourceCard.jsx'
import { CustomModelModal } from '../modelPicker/CustomModelModal.jsx'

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

const INCLUDE_MODE_OPTIONS = [
  {
    id: 'and',
    labelKey: 'studio.inspire.filterMatchAnd',
    hintKey: 'studio.inspire.filterMatchAndHint',
  },
  {
    id: 'or',
    labelKey: 'studio.inspire.filterMatchOr',
    hintKey: 'studio.inspire.filterMatchOrHint',
  },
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
function distributeColumns(items, columnCount, startIndex = 0) {
  const count = Math.max(1, columnCount)
  const columns = Array.from({ length: count }, () => [])
  const heights = new Array(count).fill(0)
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]
    let shortest = 0
    for (let c = 1; c < count; c += 1) {
      if (heights[c] < heights[shortest]) shortest = c
    }
    columns[shortest].push({ item, index: startIndex + i })
    const ratio = (Number(item.height) || 1024) / Math.max(1, Number(item.width) || 1024)
    heights[shortest] += Math.min(2.1, Math.max(0.45, ratio)) + 0.14
  }
  return columns
}

function InspirationCard({
  item,
  t,
  applied,
  bookmarked = false,
  preferLocalThumb = false,
  hoverPlaying = false,
  onHoverChange,
  onOpen,
  onQuickUse,
  onToggleBookmark,
}) {
  const isVideo = item.mediaType === 'video'
  const posterSrc = item.posterUrl || item.thumbUrl || item.previewUrl || item.originalUrl || ''
  const cachedLocalSrc = bookmarked && preferLocalThumb && item.hasLocalThumb
    ? getCachedInspirationBookmarkThumbUrl(item.id)
    : ''
  const initialSrc = cachedLocalSrc || posterSrc
  const [loaded, setLoaded] = React.useState(false)
  const [failed, setFailed] = React.useState(!initialSrc)
  const [src, setSrc] = React.useState(initialSrc)
  const [localFallbackTried, setLocalFallbackTried] = React.useState(Boolean(cachedLocalSrc))
  const [videoReady, setVideoReady] = React.useState(false)
  const imageRef = React.useRef(null)
  const allowHoverVideo = isVideo && motionAllowed()

  React.useLayoutEffect(() => {
    void item.id
    const memLocal = bookmarked && preferLocalThumb && item.hasLocalThumb
      ? getCachedInspirationBookmarkThumbUrl(item.id)
      : ''
    const nextSrc = memLocal || item.posterUrl || item.thumbUrl || item.previewUrl || item.originalUrl || ''
    setSrc(nextSrc)
    setLocalFallbackTried(Boolean(memLocal))
    // 命中浏览器图片缓存时可能早于 effect 完成加载，直接读取解码状态避免重复显影。
    const image = imageRef.current
    setLoaded(Boolean(nextSrc && image?.getAttribute('src') === nextSrc && image.complete && image.naturalWidth > 0))
    setFailed(!nextSrc)
  }, [item.id, item.posterUrl, item.thumbUrl, item.previewUrl, item.originalUrl, bookmarked, preferLocalThumb, item.hasLocalThumb])

  React.useEffect(() => {
    if (!bookmarked || !preferLocalThumb || !item.hasLocalThumb) return undefined
    let cancelled = false
    loadInspirationBookmarkThumbUrl(item.id)
      .then((objectUrl) => {
        if (cancelled || !objectUrl) return
        setSrc(objectUrl)
        setFailed(false)
        setLocalFallbackTried(true)
      })
      .catch(() => {
        // 本地缩略图拉取失败时保留远程 URL。
      })
    return () => { cancelled = true }
  }, [item.id, bookmarked, preferLocalThumb, item.hasLocalThumb])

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
                if (!isVideo && src !== item.originalUrl && item.originalUrl && !src.startsWith('blob:')) {
                  setSrc(item.originalUrl)
                } else if (bookmarked && !localFallbackTried) {
                  setLocalFallbackTried(true)
                  loadInspirationBookmarkThumbUrl(item.id)
                    .then((objectUrl) => {
                      if (objectUrl) {
                        setSrc(objectUrl)
                        setFailed(false)
                      } else {
                        setFailed(true)
                      }
                    })
                    .catch(() => setFailed(true))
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
        ) : bookmarked ? (
          <span className="ofs-inspire-bookmarked-pill" aria-hidden="true">
            <Icon name="bookmarkFilled" size={11} />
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
            <div className="ofs-inspire-card-actions">
              {typeof onToggleBookmark === 'function' ? (
                <button
                  type="button"
                  className={`ofs-inspire-bookmark-btn${bookmarked ? ' is-bookmarked' : ''}`}
                  aria-pressed={bookmarked}
                  aria-label={t(bookmarked ? 'studio.inspire.bookmarkRemove' : 'studio.inspire.bookmarkAdd')}
                  title={t(bookmarked ? 'studio.inspire.bookmarkRemove' : 'studio.inspire.bookmarkAdd')}
                  onClick={(event) => {
                    event.stopPropagation()
                    onToggleBookmark(item)
                  }}
                >
                  <Icon name={bookmarked ? 'bookmarkFilled' : 'bookmark'} size={13} />
                </button>
              ) : null}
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
  activePreset = null,
  provider,
  configuredProviders = [],
  bookmarked = false,
  frameBusy = false,
  includeTerms = [],
  excludeTerms = [],
  adjacentPreviewUrls = [],
  onClose,
  onPrev,
  onNext,
  onApply,
  onApplyWithFirstFrame,
  onApplyLora,
  onSelectPreset,
  onSwitchProvider,
  onCatalogChanged,
  onCustomPresetRegistered,
  onOpenSettings,
  onPrefetchMore,
  onToggleIncludeTag,
  onToggleBookmark,
}) {
  const isVideo = item.mediaType === 'video'
  const initialImgSrc = item.previewUrl || item.originalUrl || ''
  const [imgSrc, setImgSrc] = React.useState(initialImgSrc)
  const [imgLoaded, setImgLoaded] = React.useState(false)
  const [copyState, setCopyState] = React.useState('')
  const [imgFailed, setImgFailed] = React.useState(!isVideo && !initialImgSrc)
  const [localFallbackTried, setLocalFallbackTried] = React.useState(false)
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
  const [loraState, setLoraState] = React.useState({
    busyId: '',
    message: '',
    error: false,
    authRequired: false,
    appliedVersionId: '',
    downloadedVersionId: '',
    activeLora: null,
  })
  const [detailResource, setDetailResource] = React.useState(null)
  const [recipeState, setRecipeState] = React.useState({
    busyId: '',
    message: '',
    error: false,
    savedVersionId: '',
  })
  const inspectLoraMutation = useInspectLoraUrlMutation()
  const importLoraMutation = useImportLoraFromUrlMutation()
  const saveLoraRecipeMutation = useSaveLoraRecipeMutation()

  React.useEffect(() => {
    setDetailResource(null)
    setLoraState({
      busyId: '',
      message: '',
      error: false,
      authRequired: false,
      appliedVersionId: '',
      downloadedVersionId: '',
      activeLora: null,
    })
    setRecipeState({ busyId: '', message: '', error: false, savedVersionId: '' })
  }, [item.id])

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
    setLocalFallbackTried(false)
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

  React.useEffect(() => {
    if (typeof Image === 'undefined' || adjacentPreviewUrls.length === 0) return undefined
    const loaders = adjacentPreviewUrls.map((url) => {
      const img = new Image()
      img.referrerPolicy = 'no-referrer'
      img.src = url
      return img
    })
    return () => {
      for (const img of loaders) img.src = ''
    }
  }, [adjacentPreviewUrls])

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
      } else if ((event.key === 'b' || event.key === 'B') && !event.metaKey && !event.ctrlKey && !event.altKey && typeof onToggleBookmark === 'function') {
        event.preventDefault()
        onToggleBookmark(item)
      }
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [index, total, onPrev, onNext, onToggleBookmark, item])

  const matchResult = React.useMemo(
    () => resolvePresetMatchForInspiration({
      baseModel: item.baseModel,
      modelName: item.modelName,
      mediaType: isVideo ? 'video' : 'image',
      rating: item.rating,
      resources: item.resources,
    }, presets, provider, {
      configuredProviders,
      currentPresetId: activePreset?.id || '',
    }),
    [
      item.baseModel,
      item.modelName,
      item.rating,
      item.resources,
      isVideo,
      presets,
      provider,
      configuredProviders,
      activePreset?.id,
    ],
  )
  const matchedPreset = matchResult.preset
  const targetPresetForLora = matchedPreset || activePreset
  const targetLoraSupported = !targetPresetForLora || supportsStyleLora(targetPresetForLora, provider)
  const loraApplyBlocked = Boolean(targetPresetForLora && !targetLoraSupported && provider !== 'cloud-api')
  const registeredVersionIds = React.useMemo(() => {
    const ids = new Set()
    for (const preset of Array.isArray(presets) ? presets : []) {
      if (!preset?.isCustom) continue
      for (const rawUrl of [
        preset.customMeta?.sourceUrl,
        preset.customMeta?.downloadUrl,
        preset.pipeline?.singleFileUrl,
        preset.video?.customBackboneUrl,
      ]) {
        const parsed = typeof rawUrl === 'string' && rawUrl ? parseBaseModelUrl(rawUrl) : null
        if (parsed?.versionId) ids.add(String(parsed.versionId))
      }
    }
    return ids
  }, [presets])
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

  const loraResources = React.useMemo(
    () =>
      Array.isArray(item.resources)
        ? item.resources.filter(
            (r) =>
              r &&
              ['lora', 'locon', 'dora'].includes(String(r.type || '').toLowerCase()) &&
              r.modelVersionId,
          )
        : [],
    [item.resources],
  )

  const checkpointResources = React.useMemo(
    () =>
      Array.isArray(item.resources)
        ? item.resources.filter(
            (r) =>
              r &&
              String(r.type || '').toLowerCase() === 'checkpoint' &&
              r.modelVersionId,
          )
        : [],
    [item.resources],
  )

  const [registerModelUrl, setRegisterModelUrl] = React.useState('')

  async function handleApplyLoraResource(res) {
    if (!res?.modelVersionId || typeof onApplyLora !== 'function' || loraState.busyId) return
    const versionId = String(res.modelVersionId)
    const targetUrl = buildCivitaiDownloadUrl(versionId, { nsfw: item.rating === 'nsfw' })
    const targetPreset = matchedPreset || activePreset
    const targetFamily = loraFamilyOf(targetPreset)
    setLoraState((prev) => ({
      ...prev,
      busyId: versionId,
      message: '',
      error: false,
      authRequired: false,
    }))
    try {
      const data = await inspectLoraMutation.mutateAsync({
        url: targetUrl,
        family: targetFamily,
        saveCard: true,
      })
      const info = data?.inspected || {}
      const inspectedFamily = info?.card?.family || info?.family || ''
      if (inspectedFamily && targetFamily && !familiesCompatible(inspectedFamily, targetFamily)) {
        setLoraState((prev) => ({
          ...prev,
          busyId: '',
          error: true,
          authRequired: false,
          message: formatText(t('studio.inspire.loraIncompatible'), {
            expected: loraFamilyLabel(inspectedFamily) || inspectedFamily,
            current: loraFamilyLabel(targetFamily) || targetFamily,
          }),
        }))
        return
      }
      const range =
        info?.weightRange &&
        Number.isFinite(info.weightRange.min) &&
        Number.isFinite(info.weightRange.max)
          ? info.weightRange
          : null
      const suggestedScale = Number.isFinite(Number(res.weight))
        ? Number(res.weight)
        : range
          ? Math.round(((range.min + range.max) / 2) * 100) / 100
          : LORA_SCALE_BOUNDS.default
      const trigger =
        info?.card?.requiredTriggers?.[0] ||
        info?.card?.triggers?.[0] ||
        info?.trigger ||
        res?.triggers?.[0] ||
        ''
      const nextLora = {
        id: 'custom',
        source: 'url',
        provider: info?.provider || 'civitai',
        url: info?.url || targetUrl,
        downloadUrl: info?.downloadUrl || targetUrl,
        name: info?.card?.name || res.modelName || res.name || '',
        family: inspectedFamily || targetFamily,
        compatibleModes: ['fast', 'quality'],
        scale: suggestedScale,
        trigger,
        ...(info?.bytes ? { bytes: info.bytes } : {}),
        ...(info?.sha256 ? { sha256: info.sha256 } : {}),
        ...(range ? { weightRange: range } : {}),
        ...(info?.card ? { card: info.card } : {}),
      }
      let switchedModel = false
      if (
        matchedPreset
        && matchedPreset.id !== activePreset?.id
        && typeof onSelectPreset === 'function'
        && (matchResult.availableOnCurrentProvider || matchResult.matchTier === 'exact_custom')
      ) {
        onSelectPreset(matchedPreset)
        switchedModel = true
      }
      onApplyLora(nextLora)
      setLoraState({
        busyId: '',
        message: switchedModel
          ? formatText(t('studio.inspire.loraAppliedWithModel'), {
              model: matchedPreset.short || matchedPreset.label || matchedPreset.id,
            })
          : t('studio.inspire.loraApplied'),
        error: false,
        authRequired: false,
        appliedVersionId: versionId,
        downloadedVersionId: '',
        activeLora: nextLora,
      })
    } catch (err) {
      const authRequired =
        err?.code === 'auth_required' || err?.status === 401 || err?.status === 403
      setLoraState((prev) => ({
        ...prev,
        busyId: '',
        error: true,
        authRequired,
        message: err?.message || t('studio.inspire.loraInspectFailed'),
      }))
    }
  }

  async function handleSaveLoraRecipeResource(res, detail = null) {
    if (!res?.modelVersionId || recipeState.busyId) return
    const versionId = String(res.modelVersionId)
    const targetPreset = matchedPreset || activePreset
    if (!targetPreset?.id) {
      setRecipeState({
        busyId: '',
        message: t('studio.inspire.recipeNeedsBaseModel'),
        error: true,
        savedVersionId: '',
      })
      return
    }
    const targetUrl = buildCivitaiDownloadUrl(versionId, { nsfw: item.rating === 'nsfw' })
    const targetFamily = loraFamilyOf(targetPreset)
    setRecipeState({ busyId: versionId, message: '', error: false, savedVersionId: '' })
    try {
      const data = await inspectLoraMutation.mutateAsync({
        url: targetUrl,
        family: targetFamily,
        saveCard: true,
      })
      const info = data?.inspected || {}
      const inspectedFamily = info?.card?.family || info?.family || ''
      if (inspectedFamily && targetFamily && !familiesCompatible(inspectedFamily, targetFamily)) {
        setRecipeState({
          busyId: '',
          message: formatText(t('studio.inspire.loraIncompatible'), {
            expected: loraFamilyLabel(inspectedFamily) || inspectedFamily,
            current: loraFamilyLabel(targetFamily) || targetFamily,
          }),
          error: true,
          savedVersionId: '',
        })
        return
      }
      const draft = buildRecipeFromInspirationResource({
        resource: res,
        detail: detail || detailResource?.detail || null,
        inspected: info,
        preset: targetPreset,
        rating: item.rating,
      })
      if (!draft.ok) {
        setRecipeState({
          busyId: '',
          message: draft.message || t('studio.style.recipeSaveFailed'),
          error: true,
          savedVersionId: '',
        })
        return
      }
      const saved = await saveLoraRecipeMutation.mutateAsync(draft.value)
      setRecipeState({
        busyId: '',
        message: formatText(t('studio.inspire.recipeSaved'), {
          name: saved.recipe?.name || draft.value.name,
        }),
        error: false,
        savedVersionId: versionId,
      })
    } catch (err) {
      setRecipeState({
        busyId: '',
        message: err?.message || t('studio.style.recipeSaveFailed'),
        error: true,
        savedVersionId: '',
      })
    }
  }

  async function handleDownloadLoraResource(res) {
    if (!res?.modelVersionId || !loraState.activeLora || loraState.busyId) return
    const versionId = String(res.modelVersionId)
    const lora = loraState.activeLora
    setLoraState((prev) => ({
      ...prev,
      busyId: `dl:${versionId}`,
      message: '',
      error: false,
      authRequired: false,
    }))
    try {
      const data = await importLoraMutation.mutateAsync({
        downloadUrl: lora.downloadUrl || lora.url,
        url: lora.url || '',
        family: lora.family || '',
        name: lora.name || '',
        card: lora.card || null,
        trigger: lora.trigger || '',
        weightRange: lora.weightRange || null,
        bytes: lora.bytes || null,
        sha256: lora.sha256 || '',
        allowRemoteLookup: true,
      })
      if (data?.lora && typeof onApplyLora === 'function') {
        onApplyLora({
          ...data.lora,
          compatibleModes: ['fast', 'quality'],
          scale: lora.scale ?? LORA_SCALE_BOUNDS.default,
          trigger: lora.trigger || data.lora.trigger || '',
        })
      }
      setLoraState((prev) => ({
        ...prev,
        busyId: '',
        message: t('studio.style.downloadedToLocal'),
        error: false,
        authRequired: false,
        downloadedVersionId: versionId,
      }))
    } catch (err) {
      const authRequired =
        err?.code === 'auth_required' || err?.status === 401 || err?.status === 403
      setLoraState((prev) => ({
        ...prev,
        busyId: '',
        error: true,
        authRequired,
        message: err?.message || t('studio.style.downloadFailed'),
      }))
    }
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
              {!imgLoaded && !imgFailed && item.thumbUrl && item.thumbUrl !== imgSrc ? (
                <img
                  className="ofs-inspire-modal-thumb"
                  src={item.thumbUrl}
                  alt=""
                  aria-hidden="true"
                  referrerPolicy="no-referrer"
                />
              ) : null}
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
                  if (imgSrc !== item.originalUrl && item.originalUrl && !imgSrc.startsWith('blob:')) {
                    setImgSrc(item.originalUrl)
                  } else if (bookmarked && !localFallbackTried) {
                    setLocalFallbackTried(true)
                    loadInspirationBookmarkThumbUrl(item.id)
                      .then((objectUrl) => {
                        if (objectUrl) {
                          setImgSrc(objectUrl)
                          setImgFailed(false)
                        } else {
                          setImgFailed(true)
                        }
                      })
                      .catch(() => setImgFailed(true))
                  } else {
                    setImgFailed(true)
                  }
                }}
              />
              {!imgLoaded && (imgFailed || !item.thumbUrl) ? <div className="ofs-inspire-modal-image-status" role="status">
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
          {detailResource ? (() => {
            const targetRes = detailResource.resource || {}
            const targetVersionId = String(targetRes.modelVersionId || '')
            const isLoraDetail = detailResource.kind === 'lora'
            const isBusy = loraState.busyId === targetVersionId
            const isDownloading = loraState.busyId === `dl:${targetVersionId}`
            const isApplied = loraState.appliedVersionId === targetVersionId
            const isDownloaded = loraState.downloadedVersionId === targetVersionId
            const modelUrl = buildCivitaiDownloadUrl(targetVersionId, { nsfw: item.rating === 'nsfw' })
            const alreadyRegistered = registeredVersionIds.has(targetVersionId)
            const statusMessage = recipeState.message || loraState.message
            const statusError = recipeState.message ? recipeState.error : loraState.error
            return (
              <InspirationResourceDetailView
                target={detailResource}
                rating={item.rating === 'nsfw' ? 'nsfw' : 'sfw'}
                t={t}
                onBack={() => setDetailResource(null)}
                statusNode={
                  isLoraDetail && statusMessage ? (
                    <p
                      className={`ofs-inspire-lora-status${statusError ? ' is-error' : ''}`}
                      role="status"
                    >
                      {statusMessage}
                    </p>
                  ) : null
                }
                actions={
                  isLoraDetail ? (
                    <>
                      <button
                        type="button"
                        className="ofs-inspire-cta-primary"
                        disabled={Boolean(loraState.busyId) || loraApplyBlocked}
                        onClick={() => void handleApplyLoraResource(targetRes)}
                      >
                        <Icon name={isApplied ? 'check' : 'sparkles'} size={14} />
                        <span>
                          {t(
                            isBusy
                              ? 'studio.inspire.applyingLora'
                              : isApplied
                                ? 'studio.inspire.loraAppliedBtn'
                                : 'studio.inspire.applyLora',
                          )}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="ofs-inspire-cta-secondary"
                        disabled={Boolean(loraState.busyId) || Boolean(recipeState.busyId) || loraApplyBlocked}
                        onClick={() => void handleSaveLoraRecipeResource(targetRes, detailResource.detail)}
                      >
                        <Icon
                          name={recipeState.savedVersionId === targetVersionId ? 'check' : 'bookmark'}
                          size={14}
                        />
                        <span>
                          {t(
                            recipeState.busyId === targetVersionId
                              ? 'studio.inspire.savingRecipe'
                              : recipeState.savedVersionId === targetVersionId
                                ? 'studio.inspire.recipeSavedBtn'
                                : 'studio.inspire.saveAsRecipe',
                          )}
                        </span>
                      </button>
                      {provider === 'local-gpu' && isApplied && !isDownloaded ? (
                        <button
                          type="button"
                          className="ofs-inspire-cta-secondary"
                          disabled={Boolean(loraState.busyId)}
                          onClick={() => void handleDownloadLoraResource(targetRes)}
                        >
                          <Icon name="download" size={14} />
                          <span>
                            {t(
                              isDownloading
                                ? 'studio.style.downloadingToLocal'
                                : 'studio.inspire.downloadLoraLocal',
                            )}
                          </span>
                        </button>
                      ) : null}
                    </>
                  ) : (
                    <>
                      {alreadyRegistered ? (
                        <span className="ofs-inspire-lora-badge">
                          <Icon name="check" size={11} />
                          <span>{t('studio.customModels.alreadyRegistered')}</span>
                        </span>
                      ) : null}
                      <button
                        type="button"
                        className="ofs-inspire-cta-primary"
                        onClick={() => setRegisterModelUrl(modelUrl)}
                      >
                        <Icon name="plus" size={14} />
                        <span>{t('studio.customModels.registerFromInspiration')}</span>
                      </button>
                    </>
                  )
                }
              />
            )
          })() : (
          <>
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

            {loraResources.length > 0 && typeof onApplyLora === 'function' ? (
              <div className="ofs-inspire-modal-block">
                <div className="ofs-inspire-modal-block-head">
                  <span>{t('studio.inspire.loraResourcesTitle')}</span>
                </div>
                {matchResult.crossArchitecture && matchedPreset ? (
                  <p className="ofs-inspire-lora-hint is-warning" role="note">
                    {formatText(t('studio.inspire.loraCrossArchWarning'), {
                      model: matchedPreset.short || matchedPreset.label || matchedPreset.id,
                    })}
                  </p>
                ) : targetPresetForLora && !targetLoraSupported && provider !== 'cloud-api' ? (
                  <p className="ofs-inspire-lora-hint" role="note">
                    {formatText(t('studio.inspire.loraUnsupportedOnModel'), {
                      model: targetPresetForLora.short || targetPresetForLora.label || targetPresetForLora.id,
                    })}
                  </p>
                ) : null}
                <div className="ofs-inspire-lora-list">
                  {loraResources.map((res) => {
                    const versionId = String(res.modelVersionId)
                    const isBusy = loraState.busyId === versionId
                    const isDownloading = loraState.busyId === `dl:${versionId}`
                    const isApplied = loraState.appliedVersionId === versionId
                    const isDownloaded = loraState.downloadedVersionId === versionId
                    return (
                      <InspirationResourceCard
                        key={versionId}
                        resource={res}
                        kind="lora"
                        rating={item.rating === 'nsfw' ? 'nsfw' : 'sfw'}
                        t={t}
                        onOpenDetail={setDetailResource}
                        badge={
                          isApplied ? (
                            <span className="ofs-inspire-lora-badge">
                              <Icon name="check" size={10} />
                              <span>{t('studio.inspire.loraAppliedBtn')}</span>
                            </span>
                          ) : null
                        }
                        actions={
                          <>
                            <button
                              type="button"
                              className={`ofs-chip${isApplied ? ' is-on' : ''}`}
                              disabled={Boolean(loraState.busyId) || loraApplyBlocked}
                              title={
                                loraApplyBlocked && targetPresetForLora
                                  ? formatText(t('studio.inspire.loraUnsupportedOnModel'), {
                                      model: targetPresetForLora.short || targetPresetForLora.label || targetPresetForLora.id,
                                    })
                                  : undefined
                              }
                              onClick={() => void handleApplyLoraResource(res)}
                            >
                              <Icon name={isApplied ? 'check' : 'sparkles'} size={12} />
                              <span>
                                {t(
                                  isBusy
                                    ? 'studio.inspire.applyingLora'
                                    : isApplied
                                      ? 'studio.inspire.loraAppliedBtn'
                                      : 'studio.inspire.applyLora',
                                )}
                              </span>
                            </button>
                            {provider === 'local-gpu' && isApplied && !isDownloaded ? (
                              <button
                                type="button"
                                className="ofs-chip"
                                disabled={Boolean(loraState.busyId)}
                                onClick={() => void handleDownloadLoraResource(res)}
                              >
                                <Icon name="download" size={12} />
                                <span>
                                  {t(
                                    isDownloading
                                      ? 'studio.style.downloadingToLocal'
                                      : 'studio.inspire.downloadLoraLocal',
                                  )}
                                </span>
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="ofs-chip"
                              disabled={Boolean(loraState.busyId) || Boolean(recipeState.busyId) || loraApplyBlocked}
                              onClick={() => void handleSaveLoraRecipeResource(res)}
                            >
                              <Icon
                                name={recipeState.savedVersionId === versionId ? 'check' : 'bookmark'}
                                size={12}
                              />
                              <span>
                                {t(
                                  recipeState.busyId === versionId
                                    ? 'studio.inspire.savingRecipe'
                                    : recipeState.savedVersionId === versionId
                                      ? 'studio.inspire.recipeSavedBtn'
                                      : 'studio.inspire.saveAsRecipe',
                                )}
                              </span>
                            </button>
                          </>
                        }
                      />
                    )
                  })}
                </div>
                {loraState.message || recipeState.message ? (
                  <p
                    className={`ofs-inspire-lora-status${
                      (recipeState.message ? recipeState.error : loraState.error) ? ' is-error' : ''
                    }`}
                    role="status"
                  >
                    {recipeState.message || loraState.message}
                  </p>
                ) : null}
                {loraState.authRequired && typeof onOpenSettings === 'function' ? (
                  <button
                    type="button"
                    className="ofs-chip"
                    onClick={() => onOpenSettings(null, 'compute', { field: 'civitaiApiKey' })}
                  >
                    <Icon name="settings" size={12} />
                    <span>{t('studio.style.openCivitaiSettings')}</span>
                  </button>
                ) : null}
              </div>
            ) : null}

            {checkpointResources.length > 0 ? (
              <div className="ofs-inspire-modal-block">
                <div className="ofs-inspire-modal-block-head">
                  <span>{t('studio.customModels.checkpointResourcesTitle')}</span>
                </div>
                <div className="ofs-inspire-lora-list">
                  {checkpointResources.map((res) => {
                    const versionId = String(res.modelVersionId)
                    const modelUrl = buildCivitaiDownloadUrl(versionId, { nsfw: item.rating === 'nsfw' })
                    const alreadyRegistered = registeredVersionIds.has(versionId)
                    return (
                      <InspirationResourceCard
                        key={versionId}
                        resource={res}
                        kind="checkpoint"
                        rating={item.rating === 'nsfw' ? 'nsfw' : 'sfw'}
                        t={t}
                        onOpenDetail={setDetailResource}
                        badge={
                          alreadyRegistered ? (
                            <span className="ofs-inspire-lora-badge">
                              <Icon name="check" size={10} />
                              <span>{t('studio.customModels.alreadyRegistered')}</span>
                            </span>
                          ) : null
                        }
                        actions={
                          <button
                            type="button"
                            className="ofs-chip"
                            onClick={() => setRegisterModelUrl(modelUrl)}
                          >
                            <Icon name="plus" size={12} />
                            <span>{t('studio.customModels.registerFromInspiration')}</span>
                          </button>
                        }
                      />
                    )
                  })}
                </div>
              </div>
            ) : null}

            <div className={`ofs-inspire-modal-match${matchResult.crossArchitecture ? ' is-cross-arch' : matchResult.isCustom ? ' is-custom' : ''}`}>
              <Icon name="sparkles" size={13} />
              <div className="ofs-inspire-modal-match-body">
                <span>
                  {matchedPreset
                    ? formatText(
                        t(
                          matchResult.matchTier === 'exact_custom'
                            ? 'studio.inspire.willMatchCustomExact'
                            : matchResult.matchTier === 'subtype_custom'
                              ? 'studio.inspire.willMatchCustomSubtype'
                              : matchResult.crossArchitecture
                                ? 'studio.inspire.willMatchCrossArch'
                                : 'studio.inspire.willMatchModel',
                        ),
                        {
                          model: matchedPreset.short || matchedPreset.label || matchedPreset.id,
                        },
                      )
                    : t('studio.inspire.keepCurrentModel')}
                </span>
                {matchedPreset && !matchResult.availableOnCurrentProvider && matchResult.recommendedProvider ? (
                  <div className="ofs-inspire-modal-match-provider">
                    <span>
                      {formatText(t('studio.inspire.needsProviderSwitch'), {
                        provider: providerLabelOf(t, matchResult.recommendedProvider) || matchResult.recommendedProvider,
                      })}
                    </span>
                    {typeof onSwitchProvider === 'function' ? (
                      <button
                        type="button"
                        className="ofs-chip"
                        onClick={() => void onSwitchProvider(matchResult.recommendedProvider)}
                      >
                        <span>{t('studio.inspire.switchProviderNow')}</span>
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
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
            <div className="ofs-inspire-modal-secondary-row">
              <button
                type="button"
                className="ofs-inspire-cta-secondary"
                disabled={frameBusy}
                onClick={() => onApply(item, { switchModel: false, applyFrame: false })}
              >
                {t('studio.inspire.applyPromptOnly')}
              </button>
              {typeof onToggleBookmark === 'function' ? (
                <button
                  type="button"
                  className={`ofs-inspire-cta-secondary ofs-inspire-cta-bookmark${bookmarked ? ' is-bookmarked' : ''}`}
                  aria-pressed={bookmarked}
                  onClick={() => onToggleBookmark(item)}
                >
                  <Icon name={bookmarked ? 'bookmarkFilled' : 'bookmark'} size={14} />
                  <span>{t(bookmarked ? 'studio.inspire.bookmarked' : 'studio.inspire.bookmarkAdd')}</span>
                </button>
              ) : null}
            </div>
          </div>
          </>
          )}
          <CustomModelModal
            open={Boolean(registerModelUrl)}
            t={t}
            provider={provider}
            initialUrl={registerModelUrl}
            onClose={() => setRegisterModelUrl('')}
            onSaved={async (savedModel, meta = {}) => {
              const customPreset = savedModel?.id ? customModelToPreset(savedModel) : null
              if (customPreset) onCustomPresetRegistered?.(customPreset)
              await onCatalogChanged?.()
              let switched = false
              if (customPreset && typeof onSelectPreset === 'function') {
                onSelectPreset(customPreset)
                switched = true
              }
              if (savedModel?.name || savedModel?.id) {
                const messageKey = meta?.downloadStarted && switched
                  ? 'studio.customModels.registeredAndDownloading'
                  : switched
                    ? 'studio.customModels.registeredAndSwitched'
                    : 'studio.customModels.registeredHint'
                setLoraState((prev) => ({
                  ...prev,
                  error: false,
                  message: formatText(
                    t(messageKey),
                    { model: savedModel.name || savedModel.id },
                  ),
                }))
              }
            }}
            onOpenSettings={
              typeof onOpenSettings === 'function'
                ? (_target, tab, meta) => onOpenSettings(null, tab || 'compute', meta || { field: 'civitaiApiKey' })
                : null
            }
          />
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
                  e.stopPropagation()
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
  activePreset = null,
  provider = '',
  configuredProviders = [],
  onUseText,
  onApplyItem,
  onApplyWithFirstFrame,
  onApplyLora,
  onSelectPreset,
  onSwitchProvider,
  onCatalogChanged,
  onOpenSettings,
  onToast,
}) {
  const feedType = mediaType === 'video' ? 'video' : 'image'
  const [initial] = React.useState(() => {
    const savedRating = inspirationCache.rating()
    const selection = inspirationCache.selection(feedType)
    const savedFilters = inspirationCache.filters(feedType)
    const includeStr = savedFilters.include.join(',')
    const excludeStr = savedFilters.exclude.join(',')
    const includeMode = savedFilters.includeMode === 'or' ? 'or' : 'and'
    return {
      feedType,
      rating: savedRating,
      ...selection,
      savedFilters,
      includeStr,
      excludeStr,
      includeMode,
      bucket: inspirationCache.read(selection.sort, selection.period, feedType, savedRating, includeStr, excludeStr, includeMode),
    }
  })
  const [prevFeedType, setPrevFeedType] = React.useState(feedType)
  const [viewMode, setViewMode] = React.useState('feed')
  const [rating, setRating] = React.useState(initial.rating)
  const [sort, setSort] = React.useState(initial.sort)
  const [period, setPeriod] = React.useState(initial.period)
  const [includeTerms, setIncludeTerms] = React.useState(initial.savedFilters.include)
  const [excludeTerms, setExcludeTerms] = React.useState(initial.savedFilters.exclude)
  const [includeMode, setIncludeMode] = React.useState(initial.includeMode)
  const [includeInput, setIncludeInput] = React.useState('')
  const [excludeInput, setExcludeInput] = React.useState('')
  const [filtersOpen, setFiltersOpen] = React.useState(false)
  const [periodOpen, setPeriodOpen] = React.useState(false)
  const [previewIndex, setPreviewIndex] = React.useState(-1)
  const [hoveredId, setHoveredId] = React.useState('')
  const [frameBusy, setFrameBusy] = React.useState(false)
  const [appliedId, setAppliedId] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [columnCount, setColumnCount] = React.useState(3)
  const [registeredCustomPresets, setRegisteredCustomPresets] = React.useState([])
  const noticeTimerRef = React.useRef(null)
  const forceRefreshRef = React.useRef(false)

  const effectivePresets = React.useMemo(() => {
    const base = Array.isArray(presets) ? presets : []
    if (registeredCustomPresets.length === 0) return base
    const seen = new Set(base.map((p) => p?.id).filter(Boolean))
    const extras = registeredCustomPresets.filter((p) => p?.id && !seen.has(p.id))
    return extras.length > 0 ? [...base, ...extras] : base
  }, [presets, registeredCustomPresets])

  const handleCustomPresetRegistered = React.useCallback((customPreset) => {
    if (!customPreset?.id) return
    setRegisteredCustomPresets((prev) => {
      const rest = prev.filter((p) => p?.id !== customPreset.id)
      return [...rest, customPreset]
    })
  }, [])

  // 从图片切到视频（或反向）时，在首次提交请求前同步切换该媒体类型专属的排序、时间范围与筛选词。
  if (prevFeedType !== feedType) {
    setPrevFeedType(feedType)
    const saved = inspirationCache.selection(feedType)
    const savedFilters = inspirationCache.filters(feedType)
    setSort(saved.sort)
    setPeriod(saved.period)
    setIncludeTerms(savedFilters.include)
    setExcludeTerms(savedFilters.exclude)
    setIncludeMode(savedFilters.includeMode === 'or' ? 'or' : 'and')
    setIncludeInput('')
    setExcludeInput('')
    setHoveredId('')
    setAppliedId('')
    setPreviewIndex(-1)
  }

  const includeParam = React.useMemo(() => includeTerms.join(','), [includeTerms])
  const excludeParam = React.useMemo(() => excludeTerms.join(','), [excludeTerms])
  const activeFilterCount = includeTerms.length + excludeTerms.length
  const isBookmarksView = viewMode === 'bookmarks'
  // 冷启动首帧：宿主还没响应时先用本地缓存填充，仅在媒体类型、分级与筛选条件完全匹配时复用，避免切模式或筛选时串台。
  const initialItems = !isBookmarksView
    && feedType === initial.feedType
    && rating === initial.rating
    && sort === initial.sort
    && period === initial.period
    && includeParam === initial.includeStr
    && excludeParam === initial.excludeStr
    && includeMode === initial.includeMode
    && initial.bucket
    ? initial.bucket.items
    : []

  React.useEffect(() => () => {
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
  }, [])

  const gridRef = React.useRef(null)
  const scrollRef = React.useRef(null)
  const sentinelRef = React.useRef(null)
  const filterTriggerRef = React.useRef(null)
  const filterPopoverRef = React.useRef(null)
  const periodMenuRef = React.useRef(null)
  // 点击外部或按 Escape 时收起时间下拉与筛选浮层。
  React.useEffect(() => {
    if (!filtersOpen && !periodOpen) return undefined
    const handlePointerDown = (event) => {
      const target = event.target
      if (periodOpen && periodMenuRef.current && !periodMenuRef.current.contains(target)) {
        setPeriodOpen(false)
      }
      if (
        filtersOpen
        && filterPopoverRef.current
        && !filterPopoverRef.current.contains(target)
        && !(filterTriggerRef.current && filterTriggerRef.current.contains(target))
      ) {
        setFiltersOpen(false)
      }
    }
    const handleKeyDown = (event) => {
      if (event.key !== 'Escape') return
      if (periodOpen) setPeriodOpen(false)
      if (filtersOpen) setFiltersOpen(false)
    }
    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [filtersOpen, periodOpen])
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

  const bookmarksQuery = useInspirationBookmarksQuery()
  const toggleBookmarkMutation = useToggleInspirationBookmarkMutation()
  const allBookmarks = bookmarksQuery.data?.items ?? []
  const bookmarkMap = React.useMemo(
    () => new Map(allBookmarks.map((b) => [b.id, b])),
    [allBookmarks],
  )
  const scopedBookmarks = React.useMemo(
    () => allBookmarks.filter((b) => (b.mediaType || 'image') === feedType && (b.rating || 'sfw') === rating),
    [allBookmarks, feedType, rating],
  )
  const filteredBookmarks = React.useMemo(
    () => (activeFilterCount > 0
      ? scopedBookmarks.filter((b) => matchesInspirationFilterTerms(b, { include: includeTerms, exclude: excludeTerms, includeMode }))
      : scopedBookmarks),
    [scopedBookmarks, activeFilterCount, includeTerms, excludeTerms, includeMode],
  )
  const activeBookmarkCount = scopedBookmarks.length

  const feed = useInspirationsInfiniteQuery(
    { type: feedType, rating, sort, period, include: includeParam, exclude: excludeParam, includeMode },
    { enabled: !isBookmarksView, forceRefreshRef },
  )
  const fetchedItems = React.useMemo(() => flattenInspirations(feed.data), [feed.data])
  const feedItems = feed.data ? fetchedItems : initialItems
  const items = isBookmarksView ? filteredBookmarks : feedItems
  const nextCursor = !isBookmarksView && feed.hasNextPage ? (feed.data?.pages.at(-1)?.nextCursor ?? null) : null
  const loading = isBookmarksView
    ? (bookmarksQuery.isPending && allBookmarks.length === 0)
    : (feed.isPending && initialItems.length === 0)
  const refreshing = isBookmarksView
    ? false
    : (feed.isFetching && !feed.isFetchingNextPage)
  const busy = loading || refreshing
  const loadingMore = !isBookmarksView && feed.isFetchingNextPage
  const error = isBookmarksView
    ? (bookmarksQuery.isError ? bookmarksQuery.error.message || t('studio.inspire.loadFailed') : '')
    : (feed.isError ? feed.error.message || t('studio.inspire.loadFailed') : '')
  const nextPageError = !isBookmarksView && Boolean(error && feedItems.length > 0 && feed.isFetchNextPageError)
  const showingCached = !isBookmarksView && Boolean(feed.data?.pages[0]?.fromCache) && Boolean(error) && !nextPageError

  const prefetchMore = React.useCallback(() => {
    if (!isBookmarksView && nextCursor && !feed.isFetchingNextPage && !error) void feed.fetchNextPage()
  }, [isBookmarksView, nextCursor, feed, error])

  /** 手动刷新：翻页游标一并重置，从第一页重新取。 */
  const reload = React.useCallback(
    (options = {}) => {
      if (isBookmarksView) {
        void bookmarksQuery.refetch()
        return
      }
      if (options.reset !== false && scrollRef.current) scrollRef.current.scrollTop = 0
      if (options.force) forceRefreshRef.current = true
      void feed.refetch()
    },
    [isBookmarksView, bookmarksQuery, feed],
  )

  // 媒体类型、视图、分级或筛选变化时在绘制前重置滚动与交互焦点；同步保存当前类型的排序与分级。
  React.useLayoutEffect(() => {
    void viewMode
    void includeParam
    void excludeParam
    void includeMode
    inspirationCache.select(sort, period, feedType)
    inspirationCache.setRating(rating)
    setHoveredId('')
    setPreviewIndex(-1)
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }, [feedType, viewMode, rating, sort, period, includeParam, excludeParam, includeMode])

  React.useEffect(() => {
    if (previewIndex >= items.length) {
      setPreviewIndex(items.length - 1)
    }
  }, [previewIndex, items.length])

  // 滚到底部提前翻页（放大视口缓冲以掩盖上游网络延迟）。
  React.useEffect(() => {
    const sentinel = sentinelRef.current
    if (!sentinel || !nextCursor || loading || loadingMore || error || typeof IntersectionObserver !== 'function') {
      return undefined
    }
    const observer = new IntersectionObserver((entries) => {
      if (!feed.isFetchingNextPage && entries.some((entry) => entry.isIntersecting)) {
        void feed.fetchNextPage()
      }
    }, { root: scrollRef.current, rootMargin: '1200px 0px' })
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [nextCursor, loading, loadingMore, error, feed])

  // NSFW 或带筛选条件首屏就绪后，静默预取下一页，缩短用户下划等待时间。
  React.useEffect(() => {
    if (rating !== 'nsfw' && activeFilterCount === 0) return
    if (feed.data?.pages.length === 1 && nextCursor && !feed.isFetching && !error) {
      void feed.fetchNextPage()
    }
  }, [rating, activeFilterCount, feed, nextCursor, error])

  const allTimeStartIndex = React.useMemo(() => {
    if (isBookmarksView || period === 'AllTime') return -1
    return items.findIndex((item) => item?.periodScope === 'alltime')
  }, [isBookmarksView, period, items])
  const periodColumns = React.useMemo(() => {
    if (allTimeStartIndex < 0) return distributeColumns(items, columnCount, 0)
    if (allTimeStartIndex === 0) return []
    return distributeColumns(items.slice(0, allTimeStartIndex), columnCount, 0)
  }, [items, columnCount, allTimeStartIndex])
  const fallbackColumns = React.useMemo(() => {
    if (allTimeStartIndex < 0) return []
    return distributeColumns(items.slice(allTimeStartIndex), columnCount, allTimeStartIndex)
  }, [items, columnCount, allTimeStartIndex])
  const suggestedTags = React.useMemo(
    () => extractSuggestedTags(items, { include: includeTerms, exclude: excludeTerms, limit: 10 }),
    [items, includeTerms, excludeTerms],
  )
  const activePreviewItem = previewIndex >= 0 && previewIndex < items.length ? items[previewIndex] : null
  const adjacentPreviewUrls = React.useMemo(() => {
    if (previewIndex < 0) return []
    const urls = []
    for (const offset of [1, 2, -1]) {
      const target = items[previewIndex + offset]
      if (!target || target.mediaType === 'video') continue
      const u = target.previewUrl || target.originalUrl
      if (u) urls.push(u)
    }
    return urls
  }, [items, previewIndex])

  // 每取到新页就同步本地缓存：冷启动（宿主未起来）时用它做首帧，与迁移前一致（收藏视图不写入信息流缓存）。
  React.useEffect(() => {
    if (isBookmarksView || !feed.data || feedItems.length === 0) return
    const at = feed.data.pages[0]?.cachedAt || Date.now()
    inspirationCache.write(sort, period, feedItems, nextCursor, at, feedType, rating, includeParam, excludeParam, includeMode)
  }, [isBookmarksView, feed.data, feedItems, nextCursor, sort, period, feedType, rating, includeParam, excludeParam, includeMode])

  function commitFilterTerms(nextInclude, nextExclude, nextMode = includeMode) {
    const normalizedMode = nextMode === 'or' ? 'or' : 'and'
    setIncludeTerms(nextInclude)
    setExcludeTerms(nextExclude)
    setIncludeMode(normalizedMode)
    inspirationCache.setFilters({ include: nextInclude, exclude: nextExclude, includeMode: normalizedMode }, feedType)
  }

  function addFilterTerm(kind, rawValue) {
    const parts = String(rawValue || '').split(/[,，\n]+/).map(s => s.trim().toLowerCase()).filter(Boolean)
    if (parts.length === 0) return
    const current = kind === 'include' ? includeTerms : excludeTerms
    const merged = [...current]
    for (const part of parts) {
      if (part.length <= 48 && !merged.includes(part) && merged.length < 20) merged.push(part)
    }
    const addedSet = new Set(parts)
    if (kind === 'include') {
      // 加入包含词时同步移除屏蔽列表中的同名项，避免自相冲突导致空结果。
      commitFilterTerms(merged, excludeTerms.filter(tItem => !addedSet.has(tItem)))
      setIncludeInput('')
    } else {
      commitFilterTerms(includeTerms.filter(tItem => !addedSet.has(tItem)), merged)
      setExcludeInput('')
    }
  }

  function setFilterIncludeMode(nextMode) {
    const normalized = nextMode === 'or' ? 'or' : 'and'
    if (normalized === includeMode) return
    commitFilterTerms(includeTerms, excludeTerms, normalized)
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
    } else if (modelLabel && outcome.availableOnCurrentProvider === false && outcome.recommendedProvider) {
      message = formatText(t('studio.inspire.appliedWithModelProvider'), {
        model: modelLabel,
        provider: providerLabelOf(t, outcome.recommendedProvider) || outcome.recommendedProvider,
      })
    } else if (modelLabel && outcome.crossArchitecture) {
      message = formatText(
        t(outcome.ratioId ? 'studio.inspire.appliedWithCrossArchRatio' : 'studio.inspire.appliedWithCrossArch'),
        { model: modelLabel, ...(outcome.ratioId ? { ratio: outcome.ratioId } : {}) },
      )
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
    const normalized = { ...item, mediaType: item.mediaType || feedType, rating: item.rating || rating }
    const nextOptions = registeredCustomPresets.length > 0
      ? { ...(options || {}), extraPresets: registeredCustomPresets }
      : options
    const outcome = onApplyItem(normalized, nextOptions)
    setAppliedId(item.id)
    setPreviewIndex(-1)
    showApplyNotice(outcome)
  }

  async function handleApplyWithFirstFrame(item) {
    if (typeof onApplyWithFirstFrame !== 'function' || frameBusy) return
    setFrameBusy(true)
    try {
      const normalized = { ...item, mediaType: item.mediaType || feedType, rating: item.rating || rating }
      const outcome = await onApplyWithFirstFrame(normalized)
      if (!outcome) return
      setAppliedId(item.id)
      setPreviewIndex(-1)
      showApplyNotice(outcome)
    } finally {
      setFrameBusy(false)
    }
  }

  function flashNotice(message) {
    if (!message) return
    setNotice(message)
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = setTimeout(() => setNotice(''), 3800)
    if (typeof onToast === 'function') onToast(message)
  }

  async function handleToggleBookmark(item) {
    if (!item?.id) return
    const wasBookmarked = bookmarkMap.has(item.id)
    try {
      await toggleBookmarkMutation.mutateAsync({
        item: { ...item, mediaType: item.mediaType || feedType, rating: item.rating || rating },
        bookmarked: wasBookmarked,
      })
      flashNotice(t(wasBookmarked ? 'studio.inspire.bookmarkRemovedNotice' : 'studio.inspire.bookmarkAddedNotice'))
    } catch {
      flashNotice(t('studio.inspire.bookmarkFailedNotice'))
    }
  }

  const activePeriodOption = PERIOD_OPTIONS.find((opt) => opt.id === period) || PERIOD_OPTIONS[PERIOD_OPTIONS.length - 1]
  const headingSubtitle = isBookmarksView
    ? t('studio.inspire.bookmarksSubtitle')
    : t(feedType === 'video' ? 'studio.inspire.videoWallSubtitle' : 'studio.inspire.wallSubtitle')

  return (
    <div className="ofs-inspire-wall" ref={gridRef}>
      <header className="ofs-inspire-bar">
        <div className="ofs-inspire-bar-row">
          <div className="ofs-inspire-bar-lead">
            <h2 className="ofs-inspire-heading" title={headingSubtitle}>
              {isBookmarksView
                ? t('studio.inspire.bookmarksTitle')
                : t(feedType === 'video' ? 'studio.inspire.videoWallTitle' : 'studio.inspire.wallTitle')}
            </h2>

            <button
              type="button"
              className={`ofs-inspire-filter-btn ofs-inspire-bookmark-tab${isBookmarksView ? ' is-on' : ''}`}
              aria-pressed={isBookmarksView}
              aria-label={t('studio.inspire.bookmarksToggleHint')}
              title={t('studio.inspire.bookmarksToggleHint')}
              onClick={() => setViewMode((prev) => (prev === 'bookmarks' ? 'feed' : 'bookmarks'))}
            >
              <Icon name={isBookmarksView ? 'bookmarkFilled' : 'bookmark'} size={14} />
              <span>{t('studio.inspire.bookmarks')}</span>
              {activeBookmarkCount > 0 ? (
                <span className="ofs-inspire-filter-badge">{activeBookmarkCount}</span>
              ) : null}
            </button>

            {notice ? (
              <span className="ofs-inspire-status-pill is-notice" role="status" aria-live="polite">
                <Icon name="check" size={12} />
                <span>{notice}</span>
              </span>
            ) : stopped ? (
              <span className="ofs-inspire-status-pill is-stopped" aria-live="polite">
                {t('studio.stage.stoppedHint')}
              </span>
            ) : null}
          </div>

          <div className="ofs-inspire-controls">
            {!isBookmarksView ? (
              <div className="ofs-inspire-control-cluster">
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

                <div className="ofs-inspire-period" ref={periodMenuRef}>
                  <button
                    type="button"
                    className={`ofs-inspire-period-btn${periodOpen ? ' is-open' : ''}`}
                    aria-haspopup="listbox"
                    aria-expanded={periodOpen}
                    aria-label={`${t('studio.inspire.periodLabel')}: ${t(activePeriodOption.labelKey)}`}
                    title={t('studio.inspire.periodLabel')}
                    onClick={() => {
                      setFiltersOpen(false)
                      setPeriodOpen((prev) => !prev)
                    }}
                  >
                    <span>{t(activePeriodOption.labelKey)}</span>
                    <Icon name="chevronDown" size={12} />
                  </button>
                  {periodOpen ? (
                    <ul className="ofs-inspire-period-menu" role="listbox" aria-label={t('studio.inspire.periodLabel')}>
                      {PERIOD_OPTIONS.map((opt) => (
                        <li
                          key={opt.id}
                          role="option"
                          aria-selected={period === opt.id}
                          className={`ofs-inspire-period-option${period === opt.id ? ' is-selected' : ''}`}
                          onClick={() => {
                            setPeriod(opt.id)
                            setPeriodOpen(false)
                          }}
                        >
                          <span>{t(opt.labelKey)}</span>
                          {period === opt.id ? <Icon name="check" size={12} /> : null}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              </div>
            ) : null}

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
              ref={filterTriggerRef}
              type="button"
              className={`ofs-inspire-filter-btn${filtersOpen || activeFilterCount > 0 ? ' is-on' : ''}`}
              aria-expanded={filtersOpen}
              aria-label={t('studio.inspire.filterToggle')}
              title={t('studio.inspire.filterToggle')}
              onClick={() => {
                setPeriodOpen(false)
                setFiltersOpen((prev) => !prev)
              }}
            >
              <Icon name="sliders" size={14} />
              <span>{t('studio.inspire.filter')}</span>
              {activeFilterCount > 0 ? (
                <span className="ofs-inspire-filter-badge">{activeFilterCount}</span>
              ) : null}
            </button>

            {!isBookmarksView ? (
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
            ) : null}
          </div>
        </div>

        {!filtersOpen && activeFilterCount > 0 ? (
          <div className="ofs-inspire-active-strip" role="region" aria-label={t('studio.inspire.filterToggle')}>
            <div className="ofs-inspire-active-chips">
              {includeTerms.length >= 2 ? (
                <button
                  type="button"
                  className="ofs-inspire-mode-chip"
                  title={t('studio.inspire.filterMatchModeToggleHint')}
                  aria-label={`${t('studio.inspire.filterMatchMode')}: ${t(includeMode === 'or' ? 'studio.inspire.filterMatchOr' : 'studio.inspire.filterMatchAnd')}`}
                  onClick={() => setFilterIncludeMode(includeMode === 'or' ? 'and' : 'or')}
                >
                  {t(includeMode === 'or' ? 'studio.inspire.filterMatchOr' : 'studio.inspire.filterMatchAnd')}
                </button>
              ) : null}
              {includeTerms.map((term) => (
                <span key={`inc-${term}`} className="ofs-inspire-filter-chip">
                  <span>+ {term}</span>
                  <button
                    type="button"
                    className="ofs-inspire-filter-chip-x"
                    aria-label={`${t('studio.inspire.filterRemove')} ${term}`}
                    onClick={() => removeFilterTerm('include', term)}
                  >
                    <Icon name="close" size={11} />
                  </button>
                </span>
              ))}
              {excludeTerms.map((term) => (
                <span key={`exc-${term}`} className="ofs-inspire-filter-chip is-exclude">
                  <span>− {term}</span>
                  <button
                    type="button"
                    className="ofs-inspire-filter-chip-x"
                    aria-label={`${t('studio.inspire.filterRemove')} ${term}`}
                    onClick={() => removeFilterTerm('exclude', term)}
                  >
                    <Icon name="close" size={11} />
                  </button>
                </span>
              ))}
            </div>
            <button
              type="button"
              className="ofs-inspire-filter-clear"
              onClick={clearAllFilterTerms}
            >
              {t('studio.inspire.filterClear')}
            </button>
          </div>
        ) : null}

        {filtersOpen ? (
          <div
            ref={filterPopoverRef}
            className="ofs-inspire-filter-popover"
            role="region"
            aria-label={t('studio.inspire.filterToggle')}
          >
            <div className="ofs-inspire-filter-popover-head">
              <span className="ofs-inspire-filter-popover-title">{t('studio.inspire.filterToggle')}</span>
              {activeFilterCount > 0 ? (
                <button
                  type="button"
                  className="ofs-inspire-filter-clear"
                  onClick={clearAllFilterTerms}
                >
                  {t('studio.inspire.filterClear')}
                </button>
              ) : null}
            </div>

            <div className="ofs-inspire-filter-fields">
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

              <div className="ofs-inspire-mode-row">
                <span className="ofs-inspire-mode-label">{t('studio.inspire.filterMatchMode')}</span>
                <div
                  className="ofs-inspire-seg ofs-inspire-mode-seg"
                  role="group"
                  aria-label={t('studio.inspire.filterMatchMode')}
                >
                  {INCLUDE_MODE_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      aria-pressed={includeMode === opt.id}
                      title={t(opt.hintKey)}
                      className={`ofs-inspire-seg-btn ofs-inspire-mode-btn${includeMode === opt.id ? ' is-on' : ''}`}
                      onClick={() => setFilterIncludeMode(opt.id)}
                    >
                      {t(opt.labelKey)}
                    </button>
                  ))}
                </div>
                <span className="ofs-inspire-mode-hint">
                  {t(includeMode === 'or' ? 'studio.inspire.filterMatchOrHint' : 'studio.inspire.filterMatchAndHint')}
                </span>
              </div>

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
            </div>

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
                        <Icon name="minus" size={11} />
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
              <span className="ofs-inspire-state-icon is-error" aria-hidden="true">
                <Icon name="alert" size={20} />
              </span>
              <h3 className="ofs-inspire-error-title">{t('studio.inspire.loadFailedTitle')}</h3>
              <p className="ofs-inspire-error-msg">{error}</p>
              <div className="ofs-inspire-empty-actions">
                <button
                  type="button"
                  className="ofs-inspire-retry-btn is-primary"
                  onClick={() => reload({ force: true })}
                >
                  <Icon name="refresh" size={13} />
                  <span>{t('studio.inspire.retry')}</span>
                </button>
              </div>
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
              <span className="ofs-inspire-state-icon" aria-hidden="true">
                <Icon
                  name={activeFilterCount > 0 ? 'search' : isBookmarksView ? 'bookmark' : (feedType === 'video' ? 'film' : 'image')}
                  size={20}
                />
              </span>
              <h3 className="ofs-inspire-error-title">
                {t(activeFilterCount > 0
                  ? 'studio.inspire.emptyFilteredTitle'
                  : (isBookmarksView ? 'studio.inspire.bookmarksEmptyTitle' : 'studio.inspire.emptyTitle'))}
              </h3>
              <p className="ofs-inspire-error-msg">
                {t(activeFilterCount > 0
                  ? 'studio.inspire.emptyFilteredHint'
                  : (isBookmarksView ? 'studio.inspire.bookmarksEmptyHint' : 'studio.inspire.emptyHint'))}
              </p>
              <div className="ofs-inspire-empty-actions">
                {activeFilterCount > 0 ? (
                  <button
                    type="button"
                    className="ofs-inspire-retry-btn is-primary"
                    onClick={clearAllFilterTerms}
                  >
                    <Icon name="close" size={12} />
                    <span>{t('studio.inspire.filterClear')}</span>
                  </button>
                ) : null}
                {isBookmarksView ? (
                  <button
                    type="button"
                    className={`ofs-inspire-retry-btn${activeFilterCount === 0 ? ' is-primary' : ''}`}
                    onClick={() => setViewMode('feed')}
                  >
                    <Icon name="sparkles" size={13} />
                    <span>{t('studio.inspire.bookmarksBackToFeed')}</span>
                  </button>
                ) : (
                  <>
                    {period !== 'AllTime' && activeFilterCount === 0 ? (
                      <button
                        type="button"
                        className="ofs-inspire-retry-btn is-primary"
                        onClick={() => setPeriod('AllTime')}
                      >
                        <Icon name="clock" size={13} />
                        <span>{t('studio.inspire.showAllTime')}</span>
                      </button>
                    ) : null}
                    {nextCursor ? (
                      <button
                        type="button"
                        className={`ofs-inspire-retry-btn${activeFilterCount === 0 && period === 'AllTime' ? ' is-primary' : ''}`}
                        disabled={loadingMore}
                        onClick={() => { if (!feed.isFetchingNextPage) void feed.fetchNextPage() }}
                      >
                        <Icon name="refresh" size={13} className={loadingMore ? 'is-spinning' : undefined} />
                        <span>{t(loadingMore ? 'studio.inspire.loadingMore' : 'studio.inspire.scanNextPage')}</span>
                      </button>
                    ) : null}
                    {activeFilterCount === 0 && period === 'AllTime' && !nextCursor ? (
                      <button
                        type="button"
                        className="ofs-inspire-retry-btn is-primary"
                        disabled={busy}
                        onClick={() => reload({ force: true })}
                      >
                        <Icon name="refresh" size={13} />
                        <span>{t('studio.inspire.refresh')}</span>
                      </button>
                    ) : null}
                  </>
                )}
              </div>
            </div>
            {!isBookmarksView && fallbackKeys.length > 0 && typeof onUseText === 'function' ? (
              <div className="ofs-inspire-local-wrap"><InspirationPicker t={t} keys={fallbackKeys} onUse={onUseText} /></div>
            ) : null}
          </div>
        ) : (
          <>
            {periodColumns.length > 0 ? (
              <div className="ofs-inspire-masonry" style={{ '--ofs-inspire-cols': String(columnCount) }}>
                {periodColumns.map((col, colIndex) => (
                  <div key={colIndex} className="ofs-inspire-col">
                    {col.map(({ item, index }) => {
                      const bookmarkedEntry = bookmarkMap.get(item.id)
                      const cardItem = bookmarkedEntry && isBookmarksView ? bookmarkedEntry : item
                      return (
                        <InspirationCard
                          key={cardItem.id}
                          item={cardItem}
                          t={t}
                          applied={appliedId === cardItem.id}
                          bookmarked={Boolean(bookmarkedEntry)}
                          preferLocalThumb={isBookmarksView}
                          hoverPlaying={previewIndex < 0 && hoveredId === cardItem.id}
                          onHoverChange={setHoveredId}
                          onOpen={() => {
                            setHoveredId('')
                            setPreviewIndex(index)
                          }}
                          onQuickUse={(picked) => handleApply(picked, { switchModel: true, applyFrame: true })}
                          onToggleBookmark={handleToggleBookmark}
                        />
                      )
                    })}
                  </div>
                ))}
              </div>
            ) : null}

            {allTimeStartIndex >= 0 ? (
              <div
                className={`ofs-inspire-period-divider${allTimeStartIndex === 0 ? ' is-top' : ''}`}
                role="separator"
                title={formatText(
                  t(allTimeStartIndex === 0 ? 'studio.inspire.periodFallbackDividerOnly' : 'studio.inspire.periodFallbackDividerHint'),
                  { period: t(activePeriodOption.labelKey) },
                )}
              >
                <span className="ofs-inspire-period-divider-label">
                  <Icon name="clock" size={12} />
                  <span>
                    {allTimeStartIndex === 0
                      ? formatText(t('studio.inspire.periodFallbackDividerOnly'), { period: t(activePeriodOption.labelKey) })
                      : t('studio.inspire.periodFallbackDivider')}
                  </span>
                </span>
              </div>
            ) : null}

            {fallbackColumns.length > 0 ? (
              <div className="ofs-inspire-masonry" style={{ '--ofs-inspire-cols': String(columnCount) }}>
                {fallbackColumns.map((col, colIndex) => (
                  <div key={`fb-${colIndex}`} className="ofs-inspire-col">
                    {col.map(({ item, index }) => {
                      const bookmarkedEntry = bookmarkMap.get(item.id)
                      const cardItem = bookmarkedEntry && isBookmarksView ? bookmarkedEntry : item
                      return (
                        <InspirationCard
                          key={cardItem.id}
                          item={cardItem}
                          t={t}
                          applied={appliedId === cardItem.id}
                          bookmarked={Boolean(bookmarkedEntry)}
                          preferLocalThumb={isBookmarksView}
                          hoverPlaying={previewIndex < 0 && hoveredId === cardItem.id}
                          onHoverChange={setHoveredId}
                          onOpen={() => {
                            setHoveredId('')
                            setPreviewIndex(index)
                          }}
                          onQuickUse={(picked) => handleApply(picked, { switchModel: true, applyFrame: true })}
                          onToggleBookmark={handleToggleBookmark}
                        />
                      )
                    })}
                  </div>
                ))}
              </div>
            ) : null}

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
              ) : items.length > 0 && !isBookmarksView ? (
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
          presets={effectivePresets}
          activePreset={activePreset}
          provider={provider}
          configuredProviders={configuredProviders}
          bookmarked={bookmarkMap.has(activePreviewItem.id)}
          frameBusy={frameBusy}
          includeTerms={includeTerms}
          excludeTerms={excludeTerms}
          adjacentPreviewUrls={adjacentPreviewUrls}
          onClose={() => setPreviewIndex(-1)}
          onPrev={() => setPreviewIndex((i) => Math.max(0, i - 1))}
          onNext={() => setPreviewIndex((i) => Math.min(items.length - 1, i + 1))}
          onApply={handleApply}
          onApplyWithFirstFrame={feedType === 'video' ? handleApplyWithFirstFrame : undefined}
          onApplyLora={onApplyLora}
          onSelectPreset={onSelectPreset}
          onSwitchProvider={onSwitchProvider}
          onCatalogChanged={onCatalogChanged}
          onCustomPresetRegistered={handleCustomPresetRegistered}
          onOpenSettings={onOpenSettings}
          onPrefetchMore={prefetchMore}
          onToggleBookmark={handleToggleBookmark}
          onToggleIncludeTag={(tag) => {
            if (includeTerms.includes(tag)) {
              removeFilterTerm('include', tag)
            } else {
              const nextInclude = includeTerms.length < 20 ? [...includeTerms, tag] : includeTerms
              const nextExclude = excludeTerms.filter(tItem => tItem !== tag)
              commitFilterTerms(nextInclude, nextExclude)
            }
            setPreviewIndex(-1)
          }}
        />
      ) : null}
    </div>
  )
}

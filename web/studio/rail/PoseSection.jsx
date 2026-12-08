/**
 * 左栏「姿势」小节：内联人物姿势卡片轮播 + 视角 / 贴合度控制。
 *
 * 交互结构：
 *  1. 顶部常驻精选姿势卡片轮播（支持左右翻页、横向滑动与一键切换/取消，末尾衔接全部姿势库）；
 *  2. 选中任意姿势（或自定义深度图）后，下方展开当前姿势的 5 视角快捷切换与三档贴合度控制；
 *  3. 底层自动拉取对应高清深度图并复用 SDXL ControlNet Union ProMax (`mode='depth'`)。
 */

import React from 'react'

import { request, resourceFetch, routePath } from '../../api.js'
import {
  controlFeatureEnabled,
  controlStateOf,
  POSE_ADHERENCE_LEVELS,
  poseAdherenceParamsOf,
  renderControlImage,
} from '../../logic/control.js'
import { formatText } from '../../logic/format.js'
import { Icon } from '../icons.jsx'
import { Fieldset } from './Fieldset.jsx'
import { PoseImage } from './PoseImage.jsx'
import { PosePickerModal } from './PosePickerModal.jsx'
import {
  getCachedPoseCatalog,
  loadPoseCatalog,
  pickFeaturedPoses,
  poseAssetUrl,
} from './poseCatalog.js'

const ACCEPT = 'image/png,image/jpeg,image/webp'
const FEATURED_LIMIT = 8
const SKELETON_COUNT = 4
const AUTOPLAY_SPEED_PX = 24
const AUTOPLAY_EDGE_PAUSE_MS = 900

const ADHERENCE_KEYS = {
  loose: 'studio.pose.adherence.loose',
  balanced: 'studio.pose.adherence.balanced',
  strict: 'studio.pose.adherence.strict',
}

function readBlobDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '')
    reader.onerror = () => reject(reader.error || new Error('read failed'))
    reader.readAsDataURL(blob)
  })
}

function prefersReducedMotion() {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

export function PoseSection({
  t,
  preset,
  control,
  targetWidth = 0,
  targetHeight = 0,
  disabled = false,
  busy = false,
  provider = '',
  changed = false,
  actions,
}) {
  const [modalOpen, setModalOpen] = React.useState(false)
  const [modalInitialGroup, setModalInitialGroup] = React.useState(null)
  const [activeGroup, setActiveGroup] = React.useState(null)
  const [catalog, setCatalog] = React.useState(() => getCachedPoseCatalog(true))
  const [allCatalog, setAllCatalog] = React.useState(() => getCachedPoseCatalog(false))
  const [catalogLoading, setCatalogLoading] = React.useState(() => !getCachedPoseCatalog(true))
  const [catalogError, setCatalogError] = React.useState('')
  const [processing, setProcessing] = React.useState(false)
  const [pendingKey, setPendingKey] = React.useState('')
  const [error, setError] = React.useState('')
  const [weight, setWeight] = React.useState(null)
  const [weightBusy, setWeightBusy] = React.useState(false)
  const [carouselPaused, setCarouselPaused] = React.useState(false)
  const [navState, setNavState] = React.useState({
    canPrev: false,
    canNext: false,
    progress: 0,
  })
  const inputRef = React.useRef(null)
  const trackRef = React.useRef(null)
  const scrollTargetRef = React.useRef(null)
  const smoothRafRef = React.useRef(0)

  const enabled = Boolean(controlFeatureEnabled() && preset && preset.supportsControlNet === true)
  const rawControl = controlStateOf(control)
  // 姿势库只认领 depth 控制图，避免线稿/草图参考（lineart / scribble / canny）误触发自定义深度面板。
  const current = rawControl?.mode === 'depth' ? rawControl : null
  const adherence = current?.adherence || 'balanced'

  const fetchCatalog = React.useCallback(
    (force = false) => {
      let alive = true
      if (!force) {
        const cached = getCachedPoseCatalog(true)
        if (cached) {
          setCatalog(cached)
          setCatalogLoading(false)
          setCatalogError('')
          return () => {
            alive = false
          }
        }
      }
      setCatalogLoading(true)
      setCatalogError('')
      loadPoseCatalog({ sfw: true, force })
        .then((data) => {
          if (!alive) return
          setCatalog(data)
          setCatalogError('')
        })
        .catch((err) => {
          if (!alive) return
          setCatalogError(String(err?.message || t('studio.pose.loadFailed')))
        })
        .finally(() => {
          if (alive) setCatalogLoading(false)
        })
      return () => {
        alive = false
      }
    },
    [t],
  )

  React.useEffect(() => {
    if (!enabled) return undefined
    return fetchCatalog(false)
  }, [enabled, fetchCatalog])

  React.useEffect(() => {
    if (!enabled || provider !== 'local-gpu') return undefined
    let alive = true
    request(`${routePath('localGpuControlNet')}?presetId=${encodeURIComponent(preset.id || '')}`, {
      method: 'GET',
    })
      .then((result) => {
        if (alive && result?.ok && result.data?.controlNet) setWeight(result.data.controlNet)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [enabled, provider, preset?.id])

  const resolvedGroup = React.useMemo(() => {
    if (!current?.poseGroupKey) return null
    if (activeGroup && activeGroup.key === current.poseGroupKey) return activeGroup
    const fromSfw = catalog?.groups?.find((group) => group.key === current.poseGroupKey)
    if (fromSfw) return fromSfw
    const fromAll = (allCatalog || getCachedPoseCatalog(false))?.groups?.find(
      (group) => group.key === current.poseGroupKey,
    )
    return fromAll || null
  }, [activeGroup, allCatalog, catalog, current?.poseGroupKey])

  // 回填的姿势可能来自全量（含 NSFW）姿势库：默认 SFW 目录找不到分组时按需拉一次全量目录。
  React.useEffect(() => {
    if (!enabled || !current?.poseGroupKey || resolvedGroup || !catalog || allCatalog) return undefined
    let alive = true
    loadPoseCatalog({ sfw: false })
      .then((data) => {
        if (alive) setAllCatalog(data)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [enabled, current?.poseGroupKey, resolvedGroup, catalog, allCatalog])

  const featuredGroups = React.useMemo(
    () =>
      pickFeaturedPoses(catalog?.groups, {
        limit: FEATURED_LIMIT,
        activeGroup: resolvedGroup,
      }),
    [catalog, resolvedGroup],
  )

  const syncTrackNav = React.useCallback(() => {
    const el = trackRef.current
    if (!el) return
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth)
    const left = el.scrollLeft
    setNavState({
      canPrev: left > 4,
      canNext: maxScroll - left > 4,
      progress: maxScroll > 0 ? Math.min(1, Math.max(0, left / maxScroll)) : 0,
    })
  }, [])

  const stopSmoothScroll = React.useCallback(() => {
    scrollTargetRef.current = null
    if (smoothRafRef.current) {
      window.cancelAnimationFrame(smoothRafRef.current)
      smoothRafRef.current = 0
    }
  }, [])

  const animateScrollTo = React.useCallback(
    (rawTarget) => {
      const el = trackRef.current
      if (!el) return
      const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth)
      const clamped = Math.min(maxScroll, Math.max(0, rawTarget))
      if (prefersReducedMotion() || typeof window === 'undefined') {
        stopSmoothScroll()
        el.scrollLeft = clamped
        return
      }
      scrollTargetRef.current = clamped
      if (smoothRafRef.current) return
      let lastTime = performance.now()
      let floatLeft = el.scrollLeft
      const step = (now) => {
        const node = trackRef.current
        const target = scrollTargetRef.current
        if (!node || target === null) {
          smoothRafRef.current = 0
          return
        }
        const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000))
        lastTime = now
        const diff = target - floatLeft
        if (Math.abs(diff) <= 0.6) {
          node.scrollLeft = target
          scrollTargetRef.current = null
          smoothRafRef.current = 0
          return
        }
        const factor = 1 - Math.exp(-13 * dt)
        floatLeft += diff * factor
        node.scrollLeft = floatLeft
        smoothRafRef.current = window.requestAnimationFrame(step)
      }
      smoothRafRef.current = window.requestAnimationFrame(step)
    },
    [stopSmoothScroll],
  )

  React.useEffect(() => () => stopSmoothScroll(), [stopSmoothScroll])

  React.useEffect(() => {
    if (!enabled) return undefined
    const el = trackRef.current
    if (!el) return undefined
    syncTrackNav()
    const onScroll = () => syncTrackNav()
    const onWheel = (event) => {
      const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth)
      if (maxScroll <= 1) return
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return
      const scale =
        event.deltaMode === 1 ? 24 : event.deltaMode === 2 ? Math.max(120, el.clientWidth) : 1
      const delta = event.deltaY * scale
      if (delta === 0) return
      const base = scrollTargetRef.current ?? el.scrollLeft
      const canScrollRight = delta > 0 && base < maxScroll - 1
      const canScrollLeft = delta < 0 && base > 1
      if (!canScrollRight && !canScrollLeft) return
      event.preventDefault()
      animateScrollTo(base + delta)
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    el.addEventListener('wheel', onWheel, { passive: false })
    let observer = null
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(() => syncTrackNav())
      observer.observe(el)
    }
    return () => {
      el.removeEventListener('scroll', onScroll)
      el.removeEventListener('wheel', onWheel)
      observer?.disconnect()
    }
  }, [enabled, syncTrackNav, animateScrollTo])

  React.useEffect(() => {
    if (
      !enabled ||
      carouselPaused ||
      modalOpen ||
      Boolean(current) ||
      featuredGroups.length <= 3 ||
      prefersReducedMotion()
    ) {
      return undefined
    }
    let rafId = 0
    let lastTime = performance.now()
    let floatLeft = trackRef.current ? trackRef.current.scrollLeft : 0
    let pauseUntil = 0
    let returning = false

    const tick = (now) => {
      const el = trackRef.current
      const dt = Math.min(0.05, Math.max(0, (now - lastTime) / 1000))
      lastTime = now

      if (
        el &&
        !(typeof document !== 'undefined' && document.hidden) &&
        scrollTargetRef.current === null
      ) {
        const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth)
        if (maxScroll > 4 && now >= pauseUntil) {
          if (Math.abs(el.scrollLeft - floatLeft) > 2) {
            floatLeft = el.scrollLeft
          }
          if (returning) {
            const factor = 1 - Math.exp(-7 * dt)
            floatLeft += (0 - floatLeft) * factor
            if (floatLeft <= 0.8) {
              floatLeft = 0
              returning = false
              pauseUntil = now + AUTOPLAY_EDGE_PAUSE_MS
            }
            el.scrollLeft = floatLeft
          } else {
            floatLeft += AUTOPLAY_SPEED_PX * dt
            if (floatLeft >= maxScroll - 0.5) {
              floatLeft = maxScroll
              returning = true
              pauseUntil = now + AUTOPLAY_EDGE_PAUSE_MS
            }
            el.scrollLeft = floatLeft
          }
        }
      }
      rafId = window.requestAnimationFrame(tick)
    }

    rafId = window.requestAnimationFrame(tick)
    return () => window.cancelAnimationFrame(rafId)
  }, [enabled, carouselPaused, modalOpen, current, featuredGroups.length])

  React.useEffect(() => {
    if (!enabled) return undefined
    const count = featuredGroups.length
    if (catalogLoading && count === 0) return undefined
    const raf =
      typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame(() => syncTrackNav())
        : null
    if (raf === null) syncTrackNav()
    return () => {
      if (raf !== null) window.cancelAnimationFrame(raf)
    }
  }, [enabled, featuredGroups.length, catalogLoading, syncTrackNav])

  React.useEffect(() => {
    if (!enabled || !current?.poseGroupKey) return
    const el = trackRef.current
    if (!el) return
    const activeTile = el.querySelector('[data-pose-active="true"]')
    if (!activeTile || typeof activeTile.scrollIntoView !== 'function') return
    activeTile.scrollIntoView({
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      block: 'nearest',
      inline: 'nearest',
    })
  }, [enabled, current?.poseGroupKey])

  if (!enabled) return null

  function scrollTrack(direction) {
    const el = trackRef.current
    if (!el) return
    const step = Math.max(168, Math.round(el.clientWidth * 0.78))
    const base = scrollTargetRef.current ?? el.scrollLeft
    animateScrollTo(base + direction * step)
  }

  function openLibraryModal(initialGroup = null) {
    setModalInitialGroup(initialGroup)
    setModalOpen(true)
  }

  async function prepareWeight() {
    setWeightBusy(true)
    setError('')
    try {
      const result = await request(routePath('localGpuControlNet'), {
        method: 'POST',
        body: JSON.stringify({ presetId: preset.id }),
      })
      if (!result?.ok) throw new Error(result?.message || t('studio.pose.engineFailed'))
      setWeight(result.data?.controlNet || { ready: true })
    } catch (err) {
      setError(String(err?.message || err))
    } finally {
      setWeightBusy(false)
    }
  }

  async function applyDepthDataUrl(depthDataUrl, meta = {}) {
    setProcessing(true)
    setError('')
    try {
      const rendered = await renderControlImage(depthDataUrl, {
        mode: 'depth',
        invert: false,
        targetWidth,
        targetHeight,
      })
      if (!rendered) throw new Error(t('studio.control.processFailed'))
      const nextAdherence = meta.adherence || adherence
      const params = poseAdherenceParamsOf(nextAdherence, preset)
      actions?.setControl?.({
        mode: 'depth',
        image: rendered.image,
        source: depthDataUrl,
        invert: false,
        autoInvert: false,
        strength: params.strength,
        end: params.end,
        adherence: params.adherence,
        width: rendered.width,
        height: rendered.height,
        poseId: meta.poseId || '',
        poseName: meta.poseName || '',
        poseAngle: meta.poseAngle || '',
        poseGroupKey: meta.poseGroupKey || '',
        preview: meta.preview || '',
      })
    } catch (err) {
      setError(String(err?.message || err))
    } finally {
      setProcessing(false)
      setPendingKey('')
    }
  }

  async function selectLibraryPose(group, angleItem) {
    if (!group || !angleItem?.id || processing) return
    setModalOpen(false)
    setModalInitialGroup(null)
    setActiveGroup(group)
    setPendingKey(group.key)
    setProcessing(true)
    setError('')
    try {
      const response = await resourceFetch(poseAssetUrl(angleItem.id, 'depth'))
      if (!response.ok) throw new Error(t('studio.pose.depthFetchFailed'))
      const blob = await response.blob()
      const depthDataUrl = await readBlobDataUrl(blob)
      await applyDepthDataUrl(depthDataUrl, {
        poseId: angleItem.id,
        poseName: group.name,
        poseAngle: angleItem.angle,
        poseGroupKey: group.key,
        preview: poseAssetUrl(angleItem.id, 'thumb'),
      })
    } catch (err) {
      setProcessing(false)
      setPendingKey('')
      setError(String(err?.message || err))
    }
  }

  function handleTileClick(group) {
    if (disabled || isWorking) return
    if (current?.poseGroupKey && current.poseGroupKey === group.key) {
      handleClear()
      return
    }
    const primary =
      group.angles?.[0] ||
      (group.defaultId ? { id: group.defaultId, angle: group.defaultAngle } : null)
    if (primary) selectLibraryPose(group, primary)
  }

  async function onUploadFile(event) {
    const file = event?.target?.files?.[0]
    if (event?.target) event.target.value = ''
    if (!file) return
    if (!ACCEPT.split(',').includes(file.type)) {
      setError(t('studio.control.invalidType'))
      return
    }
    setModalOpen(false)
    setModalInitialGroup(null)
    setActiveGroup(null)
    setPendingKey('__custom__')
    setProcessing(true)
    try {
      const source = await readBlobDataUrl(file)
      await applyDepthDataUrl(source, {
        poseName: file.name || t('studio.pose.customLabel'),
      })
    } catch (err) {
      setProcessing(false)
      setPendingKey('')
      setError(String(err?.message || err))
    }
  }

  function changeAdherence(nextLevel) {
    if (!current || processing) return
    const params = poseAdherenceParamsOf(nextLevel, preset)
    actions?.setControl?.({
      ...current,
      adherence: params.adherence,
      strength: params.strength,
      end: params.end,
    })
  }

  function handleClear() {
    setActiveGroup(null)
    setPendingKey('')
    setError('')
    actions?.clearControl?.()
  }

  const isWorking = busy || processing || weightBusy
  const groupAngles =
    resolvedGroup && Array.isArray(resolvedGroup.angles) ? resolvedGroup.angles : []
  const isCustomDepth = Boolean(current && !current.poseId)
  const previewSrc = current
    ? current.preview || (current.poseId ? poseAssetUrl(current.poseId, 'thumb') : '') || current.image
    : ''
  const totalGroups = catalog?.totalGroups || 0

  return (
    <div className="ofs-control-section ofs-pose-section">
      <Fieldset
        title={t('studio.pose.title')}
        changed={changed}
        action={
          current ? (
            <span className="ofs-control-state">{t('studio.control.active')}</span>
          ) : (
            <button
              type="button"
              className="ofs-pose-head-link"
              disabled={disabled || isWorking}
              onClick={() => openLibraryModal(null)}
            >
              <span>
                {totalGroups > 0
                  ? formatText(t('studio.pose.browseAllCount'), { total: totalGroups })
                  : t('studio.pose.openLibrary')}
              </span>
              <Icon name="chevronRight" size={12} />
            </button>
          )
        }
      >
        {catalogError && featuredGroups.length === 0 ? (
          <div className="ofs-pose-fallback">
            <span className="ofs-pose-fallback-text">{catalogError}</span>
            <div className="ofs-pose-fallback-actions">
              <button
                type="button"
                className="ofs-text-action"
                disabled={disabled || isWorking}
                onClick={() => fetchCatalog(true)}
              >
                {t('studio.pose.retry')}
              </button>
              <button
                type="button"
                className="ofs-text-action"
                disabled={disabled || isWorking}
                onClick={() => inputRef.current?.click()}
              >
                {t('studio.pose.uploadCustom')}
              </button>
            </div>
          </div>
        ) : (
          <div
            className={`ofs-pose-carousel${navState.canPrev ? ' has-prev' : ''}${navState.canNext ? ' has-next' : ''}`}
            onMouseEnter={() => setCarouselPaused(true)}
            onMouseLeave={() => setCarouselPaused(false)}
            onFocusCapture={() => setCarouselPaused(true)}
            onBlurCapture={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) {
                setCarouselPaused(false)
              }
            }}
          >
            <button
              type="button"
              className="ofs-pose-nav is-prev"
              aria-label={t('studio.pose.prevPoses')}
              disabled={!navState.canPrev}
              tabIndex={navState.canPrev ? 0 : -1}
              onClick={() => scrollTrack(-1)}
            >
              <Icon name="chevronLeft" size={14} />
            </button>

            <div
              ref={trackRef}
              className="ofs-pose-track"
              role="region"
              aria-label={t('studio.pose.carouselLabel')}
            >
              {catalogLoading && featuredGroups.length === 0 ? (
                Array.from({ length: SKELETON_COUNT }, (_, idx) => (
                  <div key={idx} className="ofs-pose-tile is-skeleton" aria-hidden="true">
                    <div className="ofs-pose-tile-thumb" />
                    <span className="ofs-pose-tile-name" />
                  </div>
                ))
              ) : (
                <>
                  {featuredGroups.map((group) => {
                    const isSelected = Boolean(
                      current?.poseGroupKey && current.poseGroupKey === group.key,
                    )
                    const isPending = processing && pendingKey === group.key
                    const thumbId = isSelected && current?.poseId ? current.poseId : group.defaultId
                    const angleCount = Array.isArray(group.angles) ? group.angles.length : 0
                    return (
                      <button
                        key={group.key}
                        type="button"
                        className={`ofs-pose-tile${isSelected ? ' is-active' : ''}${isPending ? ' is-pending' : ''}`}
                        data-pose-active={isSelected ? 'true' : undefined}
                        aria-pressed={isSelected}
                        disabled={disabled || isWorking}
                        title={
                          isSelected
                            ? formatText(t('studio.pose.activeTileTitle'), {
                                name: group.name,
                                angle: current?.poseAngle || group.defaultAngle || '',
                              })
                            : group.name
                        }
                        onClick={() => handleTileClick(group)}
                      >
                        <div className="ofs-pose-tile-thumb">
                          <PoseImage id={thumbId} kind="thumb" alt={group.name} />
                          {isSelected ? (
                            <span className="ofs-pose-tile-check" aria-hidden="true">
                              <Icon name="check" size={10} />
                            </span>
                          ) : angleCount > 1 ? (
                            <span className="ofs-pose-tile-count" aria-hidden="true">
                              {angleCount}
                            </span>
                          ) : null}
                          {isPending ? (
                            <span className="ofs-pose-tile-loading">
                              {t('studio.control.processing')}
                            </span>
                          ) : null}
                        </div>
                        <span className="ofs-pose-tile-name">{group.name}</span>
                      </button>
                    )
                  })}

                  <button
                    type="button"
                    className="ofs-pose-tile is-more"
                    disabled={disabled || isWorking}
                    onClick={() => openLibraryModal(null)}
                  >
                    <div className="ofs-pose-tile-more-box">
                      <Icon name="grid" size={16} />
                      <span className="ofs-pose-tile-more-label">{t('studio.pose.moreLabel')}</span>
                      {totalGroups > 0 ? (
                        <span className="ofs-pose-tile-more-sub">
                          {formatText(t('studio.pose.totalGroups'), { total: totalGroups })}
                        </span>
                      ) : null}
                    </div>
                  </button>
                </>
              )}
            </div>

            <button
              type="button"
              className="ofs-pose-nav is-next"
              aria-label={t('studio.pose.nextPoses')}
              disabled={!navState.canNext}
              tabIndex={navState.canNext ? 0 : -1}
              onClick={() => scrollTrack(1)}
            >
              <Icon name="chevronRight" size={14} />
            </button>

            {navState.canPrev || navState.canNext ? (
              <div className="ofs-pose-progress" aria-hidden="true">
                <span
                  className="ofs-pose-progress-thumb"
                  style={{ '--pose-progress': navState.progress }}
                />
              </div>
            ) : null}
          </div>
        )}

        {current ? (
          <div className="ofs-pose-active-panel">
            <div className="ofs-pose-active-head">
              {isCustomDepth && previewSrc ? (
                <div className="ofs-pose-custom-thumb">
                  <img
                    src={previewSrc}
                    alt={current.poseName || t('studio.pose.previewAlt')}
                    draggable={false}
                  />
                </div>
              ) : null}

              <div className="ofs-pose-active-meta">
                <span
                  className="ofs-pose-selected-name"
                  title={current.poseName || t('studio.pose.customLabel')}
                >
                  {current.poseName || t('studio.pose.customLabel')}
                </span>
                {current.poseAngle ? (
                  <span className="ofs-pose-selected-angle">{current.poseAngle}</span>
                ) : null}
              </div>

              <div className="ofs-pose-active-actions">
                {resolvedGroup ? (
                  <button
                    type="button"
                    className="ofs-text-action"
                    disabled={disabled || isWorking}
                    onClick={() => openLibraryModal(resolvedGroup)}
                  >
                    {t('studio.pose.inspectAngles')}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="ofs-text-action"
                    disabled={disabled || isWorking}
                    onClick={() => openLibraryModal(null)}
                  >
                    {t('studio.control.replace')}
                  </button>
                )}
                <button
                  type="button"
                  className="ofs-text-action"
                  disabled={disabled || isWorking}
                  onClick={handleClear}
                >
                  {t('studio.control.remove')}
                </button>
              </div>
            </div>

            {groupAngles.length > 1 ? (
              <div
                className="ofs-pose-angles"
                role="group"
                aria-label={t('studio.pose.angleLabel')}
              >
                {groupAngles.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={item.id === current.poseId ? 'is-active' : ''}
                    disabled={disabled || isWorking}
                    onClick={() => selectLibraryPose(resolvedGroup, item)}
                  >
                    {item.angle}
                  </button>
                ))}
              </div>
            ) : null}

            <div className="ofs-pose-adherence">
              <div
                className="ofs-control-modes"
                role="group"
                aria-label={t('studio.pose.adherenceLabel')}
              >
                {POSE_ADHERENCE_LEVELS.map((level) => (
                  <button
                    key={level}
                    type="button"
                    className={level === adherence ? 'is-active' : ''}
                    disabled={disabled || isWorking}
                    onClick={() => changeAdherence(level)}
                  >
                    {t(ADHERENCE_KEYS[level])}
                  </button>
                ))}
              </div>
            </div>
          </div>
        ) : null}

        {error ? <p className="ofs-hint is-left ofs-control-error">{error}</p> : null}

        {provider === 'local-gpu' && weight && !weight.ready ? (
          <div className="ofs-pose-engine-row">
            <button
              type="button"
              className="ofs-text-action"
              disabled={weightBusy}
              onClick={prepareWeight}
            >
              {weightBusy ? t('studio.pose.enginePreparing') : t('studio.pose.enginePrepare')}
            </button>
          </div>
        ) : null}

        <input
          ref={inputRef}
          className="ofs-ref-input"
          type="file"
          accept={ACCEPT}
          hidden
          onChange={onUploadFile}
        />
      </Fieldset>

      <PosePickerModal
        t={t}
        open={modalOpen}
        initialGroup={modalInitialGroup}
        selectedPoseId={current?.poseId || ''}
        busy={isWorking}
        onClose={() => {
          setModalOpen(false)
          setModalInitialGroup(null)
        }}
        onSelectPose={selectLibraryPose}
        onUploadCustom={() => inputRef.current?.click()}
      />
    </div>
  )
}

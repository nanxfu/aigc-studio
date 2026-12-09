/**
 * 模型选择卡左侧悬浮的极简暗房样片预览面板（Contact Sheet）。
 *
 * 设计克制原则：
 *  - 画面为主角（占比 ≥80%），无多余徽标、文字药丸与底栏废话；
 *  - 默认「大主图 + 底部一行 9 格真图胶片条」，悬停/点击胶片条或滚动滚轮即可丝滑切题；
 *  - 右上角提供极轻的 3×3 九宫格全景切换，点击任意格即放大回单图。
 */

import React from 'react'

import { formatSeconds } from '../logic/format.js'
import { imageRect, motionAllowed } from './workMotion.js'

function shortOf(preset) {
  return preset?.short || preset?.label || preset?.id || ''
}

function dimShortOf(dim, isEn) {
  return isEn ? dim.shortEn : dim.shortZh
}

function dimTitleOf(dim, isEn) {
  return isEn ? dim.titleEn : dim.titleZh
}

export function ModelSamplePreview({
  t,
  isEn,
  preset,
  samples,
  dims,
  selectedDimId,
  onSelectDim,
  viewMode,
  onViewModeChange,
  onMouseEnter,
}) {
  const [gridHoverDimId, setGridHoverDimId] = React.useState(null)
  // 保留上一张已经加载的样片，新图加载后覆盖淡入，快速掠过时不闪空白。
  const [displayedSample, setDisplayedSample] = React.useState(null)
  const [previousSample, setPreviousSample] = React.useState(null)
  const displayedRef = React.useRef(null)
  const previewRef = React.useRef(null)
  const pendingMotion = React.useRef(null)
  const activeMotion = React.useRef(null)
  const targetRef = React.useRef(null)
  const keyboardFocus = React.useRef(false)
  const presetId = preset?.id || ''
  const stopMotion = React.useCallback(() => {
    const running = activeMotion.current
    activeMotion.current = null
    running?.animation.cancel()
    running?.overlay.remove()
    if (running?.destination) running.destination.style.visibility = ''
  }, [])
  React.useEffect(() => {
    void presetId
    return () => stopMotion()
  }, [stopMotion, presetId])
  React.useLayoutEffect(() => {
    const pending = pendingMotion.current
    if (!pending || pending.presetId !== presetId) { pendingMotion.current = null; return }
    const root = previewRef.current
    const destination = viewMode === 'grid'
      ? Array.from(root?.querySelectorAll('.ofs-model-preview-cell') || []).find(node => node.dataset.dim === pending.dimId)?.querySelector('img')
      : root?.querySelector('.ofs-model-preview-image')
    if (viewMode !== 'grid' && displayedSample?.key !== pending.key) return
    const to = imageRect(destination)
    const bounds = imageRect(root)
    if (!to || !bounds) return
    pendingMotion.current = null
    stopMotion()
    if (keyboardFocus.current) {
      const focusTarget = viewMode === 'grid' ? destination.closest('button') : root.querySelector('.ofs-model-preview-thumb.is-on')
      focusTarget?.focus({ preventScroll: true })
    }
    if (!motionAllowed() || typeof destination.animate !== 'function') return
    const overlay = destination.ownerDocument.createElement('img')
    overlay.src = pending.url
    overlay.alt = ''
    overlay.setAttribute('aria-hidden', 'true')
    overlay.className = 'ofs-model-preview-morph'
    Object.assign(overlay.style, { left: `${to.left - bounds.left}px`, top: `${to.top - bounds.top}px`,
      width: `${to.width}px`, height: `${to.height}px` })
    root.append(overlay)
    destination.style.visibility = 'hidden'
    const from = pending.rect
    const animation = overlay.animate([
      { transform: `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width}, ${from.height / to.height})`, borderRadius: viewMode === 'grid' ? '10px' : '7px' },
      { transform: 'none', borderRadius: viewMode === 'grid' ? '7px' : '10px' },
    ], { duration: 260, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' })
    activeMotion.current = { animation, overlay, destination }
    animation.onfinish = stopMotion
  }, [viewMode, displayedSample, presetId, stopMotion])
  React.useEffect(() => {
    if (!previousSample) return undefined
    const timer = setTimeout(() => setPreviousSample(null), 180)
    return () => clearTimeout(timer)
  }, [previousSample])

  if (!preset || !samples || typeof samples !== 'object') return null
  const availableDims = dims.filter((dim) => Boolean(samples[dim.id]))
  if (availableDims.length === 0) return null

  const activeDim =
    availableDims.find((dim) => dim.id === selectedDimId) || availableDims[0]
  const activeSample = samples[activeDim.id]
  const isGrid = viewMode === 'grid'
  const targetSample = {
    key: `${preset.id}:${activeDim.id}`,
    url: activeSample.url,
    alt: `${shortOf(preset)} · ${dimTitleOf(activeDim, isEn)}`,
    name: shortOf(preset), dim: activeDim, seconds: activeSample.seconds,
  }
  targetRef.current = targetSample

  function showLoadedSample() {
    if (targetRef.current?.key !== targetSample.key || targetRef.current?.url !== targetSample.url
      || (displayedRef.current?.key === targetSample.key && displayedRef.current?.url === targetSample.url)) return
    stopMotion()
    setPreviousSample(displayedRef.current)
    displayedRef.current = targetSample
    setDisplayedSample(targetSample)
  }

  const headerDim = (!isGrid && displayedSample?.dim) ||
    (isGrid && gridHoverDimId && availableDims.find((d) => d.id === gridHoverDimId)) ||
    activeDim
  const headerSample = !isGrid && displayedSample ? displayedSample : (headerDim ? samples[headerDim.id] : activeSample)
  const headerName = !isGrid && displayedSample ? displayedSample.name : shortOf(preset)

  function changeView(next, dimId = activeDim.id, source, event) {
    stopMotion()
    setGridHoverDimId(null)
    // A selection may still be loading; return the picture that is actually visible.
    if (next === 'grid' && displayedSample?.dim) dimId = displayedSample.dim.id
    const element = source || previewRef.current?.querySelector('.ofs-model-preview-image')
    const rect = imageRect(element)
    pendingMotion.current = rect ? { rect, url: element.currentSrc || element.src, presetId,
      dimId, key: `${presetId}:${dimId}` } : null
    keyboardFocus.current = event?.detail === 0
    if (next === 'detail') {
      onSelectDim(dimId)
      const dim = availableDims.find(option => option.id === dimId)
      const sample = samples[dimId]
      if (element?.complete && element.naturalWidth && dim && sample) {
        const loaded = { key: `${presetId}:${dimId}`, url: sample.url,
          alt: `${shortOf(preset)} · ${dimTitleOf(dim, isEn)}`, name: shortOf(preset), dim, seconds: sample.seconds }
        displayedRef.current = loaded
        setPreviousSample(null)
        setDisplayedSample(loaded)
      }
    }
    onViewModeChange(next)
  }

  function stepDim(delta) {
    if (availableDims.length <= 1) return
    const idx = availableDims.findIndex((d) => d.id === activeDim.id)
    const nextIdx = (idx + delta + availableDims.length) % availableDims.length
    onSelectDim(availableDims[nextIdx].id)
  }

  return (
    <div
      className="ofs-model-preview"
      ref={previewRef}
      role="region"
      aria-label={`${shortOf(preset)} ${t('studio.preset.previewTitle')}`}
      onMouseEnter={onMouseEnter}
      onMouseDown={(event) => { if (!event.target?.closest?.('button')) event.preventDefault() }}
      onWheel={(event) => {
        if (isGrid || Math.abs(event.deltaY) < 4) return
        event.preventDefault()
        event.stopPropagation()
        stepDim(event.deltaY > 0 ? 1 : -1)
      }}
    >
      <div className="ofs-model-preview-head">
        <div className="ofs-model-preview-title">
          <span className="ofs-model-preview-name">{headerName}</span>
          <span className="ofs-model-preview-sep" aria-hidden="true">·</span>
          <span className="ofs-model-preview-dim">{dimShortOf(headerDim, isEn)}</span>
        </div>
        <div className="ofs-model-preview-actions">
          {Number.isFinite(Number(headerSample?.seconds)) ? (
            <span className="ofs-model-preview-sec">
              {formatSeconds(t, headerSample.seconds)}
            </span>
          ) : null}
          <button
            type="button"
            className={`ofs-model-preview-toggle${isGrid ? ' is-on' : ''}`}
            aria-pressed={isGrid ? 'true' : 'false'}
            aria-label={isGrid ? t('studio.preset.previewDetail') : t('studio.preset.previewGrid')}
            title={isGrid ? t('studio.preset.previewDetail') : t('studio.preset.previewGrid')}
            onClick={(event) => changeView(isGrid ? 'detail' : 'grid', activeDim.id,
              isGrid ? previewRef.current?.querySelector('.ofs-model-preview-cell.is-on img') : null, event)}
          >
            <svg width="13" height="13" viewBox="0 0 14 14" fill="none" aria-hidden="true">
              <rect x="1.5" y="1.5" width="3" height="3" rx="0.6" stroke="currentColor" strokeWidth="1.25" />
              <rect x="5.5" y="1.5" width="3" height="3" rx="0.6" stroke="currentColor" strokeWidth="1.25" />
              <rect x="9.5" y="1.5" width="3" height="3" rx="0.6" stroke="currentColor" strokeWidth="1.25" />
              <rect x="1.5" y="5.5" width="3" height="3" rx="0.6" stroke="currentColor" strokeWidth="1.25" />
              <rect x="5.5" y="5.5" width="3" height="3" rx="0.6" stroke="currentColor" strokeWidth="1.25" />
              <rect x="9.5" y="5.5" width="3" height="3" rx="0.6" stroke="currentColor" strokeWidth="1.25" />
              <rect x="1.5" y="9.5" width="3" height="3" rx="0.6" stroke="currentColor" strokeWidth="1.25" />
              <rect x="5.5" y="9.5" width="3" height="3" rx="0.6" stroke="currentColor" strokeWidth="1.25" />
              <rect x="9.5" y="9.5" width="3" height="3" rx="0.6" stroke="currentColor" strokeWidth="1.25" />
            </svg>
          </button>
        </div>
      </div>

      {isGrid ? (
        <div
          className="ofs-model-preview-matrix"
          key={`grid:${preset.id}`}
          onMouseLeave={() => setGridHoverDimId(null)}
        >
          {dims.map((dim, index) => {
            const sample = samples[dim.id]
            if (!sample) {
              return <div key={dim.id} className="ofs-model-preview-cell is-empty" aria-hidden="true" />
            }
            const isCurrent = dim.id === activeDim.id
            return (
              <button
                key={dim.id}
                data-dim={dim.id}
                type="button"
                className={`ofs-model-preview-cell${isCurrent ? ' is-on' : ''}`}
                style={{ '--ofs-stagger': `${Math.min(index, 4) * 16}ms` }}
                aria-label={dimTitleOf(dim, isEn)}
                title={dimTitleOf(dim, isEn)}
                onMouseEnter={() => setGridHoverDimId(dim.id)}
                onFocus={() => setGridHoverDimId(dim.id)}
                onClick={(event) => changeView('detail', dim.id, event.currentTarget.querySelector('img'), event)}
              >
                <img
                  src={sample.url}
                  alt={`${shortOf(preset)} · ${dimTitleOf(dim, isEn)}`}
                  loading="lazy"
                  draggable="false"
                />
              </button>
            )
          })}
        </div>
      ) : (
        <>
          <div className="ofs-model-preview-stage" key="detail">
            {previousSample ? (
              <img className="ofs-model-preview-previous" src={previousSample.url} alt="" aria-hidden="true" draggable="false" />
            ) : null}
            {displayedSample ? (
              <img key={`display:${displayedSample.key}`} className="ofs-model-preview-image" src={displayedSample.url} alt={displayedSample.alt} draggable="false" />
            ) : null}
            <img
              key={`load:${targetSample.key}`}
              className="ofs-model-preview-loader"
              src={activeSample.url}
              alt=""
              aria-hidden="true"
              onLoad={showLoadedSample}
              draggable="false"
            />
          </div>
          <div
            className="ofs-model-preview-strip"
            role="tablist"
            aria-label={t('studio.preset.previewDims')}
            onKeyDown={(event) => {
              const current = availableDims.findIndex(dim => dim.id === activeDim.id)
              const index = event.key === 'Home' ? 0 : event.key === 'End' ? availableDims.length - 1
                : event.key === 'ArrowRight' ? (current + 1) % availableDims.length
                : event.key === 'ArrowLeft' ? (current + availableDims.length - 1) % availableDims.length : -1
              if (index < 0) return
              event.preventDefault()
              const dim = availableDims[index]
              onSelectDim(dim.id)
              Array.from(event.currentTarget.querySelectorAll('button')).find(node => node.dataset.dim === dim.id)?.focus()
            }}
          >
            {dims.map((dim) => {
              const sample = samples[dim.id]
              const isCurrent = dim.id === activeDim.id
              return (
                <button
                  key={dim.id}
                  data-dim={dim.id}
                  type="button"
                  role="tab"
                  disabled={!sample}
                  aria-selected={isCurrent ? 'true' : 'false'}
                  aria-label={dimTitleOf(dim, isEn)}
                  tabIndex={isCurrent ? 0 : -1}
                  className={`ofs-model-preview-thumb${isCurrent ? ' is-on' : ''}`}
                  title={dimTitleOf(dim, isEn)}
                  onMouseEnter={() => {
                    if (sample) onSelectDim(dim.id)
                  }}
                  onClick={() => {
                    if (sample) onSelectDim(dim.id)
                  }}
                >
                  {sample ? (
                    <img src={sample.url} alt="" loading="lazy" draggable="false" />
                  ) : null}
                </button>
              )
            })}
          </div>
        </>
      )}
    </div>
  )
}

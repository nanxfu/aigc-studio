/**
 * 原图 / 当前图的拉帘对比（阶段十五 Phase A3）。
 *
 * 用于带 `sourceImage` 的派生作品：左半边是原图（before），右半边是当前图（after），
 * 中间一条可拖动的分隔线。交互方式：
 *  - 指针：在画面上按下并拖动；双击回到 50%；按住底部按钮临时看完整原图；
 *  - 键盘：聚焦后 ← / → 微调（4%），Home / End 到两端，按住空格查看原图；
 *  - ARIA：容器是 `role="slider"`，`aria-valuenow` 报告分隔线百分比。
 *
 * props：{ t, beforeUrl, afterUrl, beforeContent?, beforeLabel?, afterLabel?, ratio?, initialPosition? }
 *  - ratio：画面宽高比（默认按 1:1 画）；
 *  - beforeContent：扩图产物的原图内容框（归一化 0~1，`outpaintContent`）。有值时底图不再
 *    铺满对比框，而是按该矩形放回它在扩图画布里的真实位置（`object-fit: fill` 不变形），
 *    新增区域露出对比框的纸面背景；缺省时保持「底图铺满」的既有行为；
 *  - beforeLabel / afterLabel：缺省用字典 `studio.compare.before` / `studio.compare.after`。
 */

import React from 'react'
import { formatText } from '../../logic/format.js'

/** 每次键盘微调的步长（百分比）；够细又不至于要按很多下。 */
const KEY_STEP = 0.04

function clampPosition(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return 0.5
  return Math.min(1, Math.max(0, number))
}

function ratioOf(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return 1
  return number
}

/**
 * 原图内容框归一：只接受四个有限数、面积为正的矩形；其余按「缺省」处理（底图铺满）。
 * 越界不在渲染层兜（历史数据由 `normalizeOutpaintContent()` 清洗），这里只防脏数据崩布局。
 */
function regionOf(value) {
  const source = value && typeof value === 'object' ? value : null
  if (!source) return null
  const keys = ['x', 'y', 'width', 'height']
  for (const key of keys) {
    if (typeof source[key] !== 'number' || !Number.isFinite(source[key])) return null
  }
  if (!(source.width > 0) || !(source.height > 0)) return null
  return {
    x: Math.min(1, Math.max(0, source.x)),
    y: Math.min(1, Math.max(0, source.y)),
    width: Math.min(1, source.width),
    height: Math.min(1, source.height),
  }
}

export function CompareSlider(props) {
  const { t, beforeUrl, afterUrl, beforeContent, beforeLabel, afterLabel, ratio, initialPosition } = props
  const [position, setPosition] = React.useState(() => clampPosition(initialPosition ?? 0.5))
  const [dragging, setDragging] = React.useState(false)
  const [peeking, setPeeking] = React.useState(false)
  const trackRef = React.useRef(null)
  const helpId = React.useId()

  React.useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
    const release = () => setPeeking(false)
    const releaseSpace = (event) => { if (event.key === ' ') release() }
    const onVisibility = () => { if (document.hidden) release() }
    window.addEventListener('keyup', releaseSpace)
    window.addEventListener('blur', release)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('keyup', releaseSpace)
      window.removeEventListener('blur', release)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  const label = typeof t === 'function' ? t : (key) => key
  const beforeText = beforeLabel || label('studio.compare.before')
  const afterText = afterLabel || label('studio.compare.after')
  const percent = Math.round(position * 100)
  const frameRatio = ratioOf(ratio)
  // 扩图产物：底图按内容框定位；无值（普通派生作品）时保持整幅铺满。
  const baseRegion = regionOf(beforeContent)
  const baseClass = baseRegion ? 'ofs-compare-base is-region' : 'ofs-compare-base'
  const baseStyle = baseRegion
    ? {
        left: `${baseRegion.x * 100}%`,
        top: `${baseRegion.y * 100}%`,
        width: `${baseRegion.width * 100}%`,
        height: `${baseRegion.height * 100}%`,
      }
    : undefined

  /** 指针横坐标 → 0..1；取不到布局时返回 null（不强行跳位置）。 */
  function positionOfPointer(event) {
    const track = trackRef.current
    if (!track || typeof track.getBoundingClientRect !== 'function') return null
    const rect = track.getBoundingClientRect()
    if (!rect || !Number.isFinite(rect.width) || rect.width <= 0) return null
    const clientX = Number(event && event.clientX)
    if (!Number.isFinite(clientX)) return null
    return clampPosition((clientX - rect.left) / rect.width)
  }

  function onPointerDown(event) {
    if (event && event.button !== undefined && event.button !== 0) return
    if (typeof event.preventDefault === 'function') event.preventDefault()
    trackRef.current?.focus?.({ preventScroll: true })
    setDragging(true)
    const next = positionOfPointer(event)
    if (next !== null) setPosition(next)
    const target = event && event.currentTarget
    if (target && typeof target.setPointerCapture === 'function' && event.pointerId !== undefined) {
      try {
        target.setPointerCapture(event.pointerId)
      } catch {
        // 某些环境（测试替身 / 旧浏览器）没有指针捕获：退化为普通 move 事件，不影响拖动。
      }
    }
  }

  function onPointerMove(event) {
    if (!dragging) return
    const next = positionOfPointer(event)
    if (next !== null) setPosition(next)
  }

  function onPointerUp(event) {
    setDragging(false)
    const target = event && event.currentTarget
    if (target && typeof target.releasePointerCapture === 'function' && event.pointerId !== undefined) {
      try {
        target.releasePointerCapture(event.pointerId)
      } catch {
        // 捕获可能早已释放：忽略。
      }
    }
  }

  function onKeyDown(event) {
    const key = event && event.key
    if (key === ' ' && !event.isComposing) {
      event.preventDefault?.()
      setPeeking(true)
      return
    }
    if (key === 'Home') {
      setPosition(0)
      if (event.preventDefault) event.preventDefault()
      return
    }
    if (key === 'End') {
      setPosition(1)
      if (event.preventDefault) event.preventDefault()
      return
    }
    if (key !== 'ArrowLeft' && key !== 'ArrowRight') return
    const delta = key === 'ArrowRight' ? KEY_STEP : -KEY_STEP
    setPosition((prev) => clampPosition(prev + delta))
    if (event.preventDefault) event.preventDefault()
  }

  function onDoubleClick() {
    setPosition(0.5)
  }

  const dividerStyle = { left: `${position * 100}%` }
  // 当前图铺在右侧：裁掉分隔线左边的部分，左半边继续露出底下的原图。
  const overlayStyle = { clipPath: `inset(0 0 0 ${position * 100}%)` }

  return (
    <div className="ofs-compare-shell" style={{ '--ofs-compare-r': String(frameRatio) }}>
      <div
        ref={trackRef}
        className={`ofs-compare${dragging ? ' is-dragging' : ''}`}
        data-peeking={peeking ? 'true' : undefined}
        style={{ '--ofs-compare-r': String(frameRatio) }}
        role="slider"
        tabIndex={0}
        aria-label={label('studio.compare.hint')}
        aria-describedby={helpId}
        aria-orientation="horizontal"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={peeking ? 100 : percent}
        aria-valuetext={peeking ? label('studio.compare.originalShown') : formatText(label('studio.compare.value'), { before: percent, after: 100 - percent })}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onKeyDown={onKeyDown}
        onKeyUp={(event) => { if (event.key === ' ') setPeeking(false) }}
        onBlur={() => setPeeking(false)}
        onLostPointerCapture={() => setDragging(false)}
        onDoubleClick={onDoubleClick}
      >
        <img className={baseClass} style={baseStyle} src={beforeUrl} alt={beforeText} draggable={false} />
        <div className="ofs-compare-overlay" style={overlayStyle}>
          <img className="ofs-compare-image" src={afterUrl} alt={afterText} draggable={false} />
        </div>

        <span
          className="ofs-compare-tag ofs-compare-tag--before"
          data-edge-near={position < 0.16 ? 'true' : undefined}
        >
          {beforeText}
        </span>
        <span
          className="ofs-compare-tag ofs-compare-tag--after"
          data-edge-near={position > 0.84 ? 'true' : undefined}
        >
          {afterText}
        </span>

        <div className="ofs-compare-divider" style={dividerStyle} aria-hidden="true">
          <span className="ofs-compare-handle">
            <span className="ofs-compare-arrow is-back">‹</span>
            <span className="ofs-compare-arrow is-forward">›</span>
          </span>
        </div>
      </div>
      <button
        type="button"
        className="ofs-compare-peek"
        aria-label={label(peeking ? 'studio.compare.release' : 'studio.compare.hold')}
        aria-pressed={peeking}
        onPointerDown={(event) => {
          if (event.button !== 0) return
          event.currentTarget.focus?.({ preventScroll: true })
          setPeeking(true)
          try { event.currentTarget.setPointerCapture(event.pointerId) } catch {}
        }}
        onPointerUp={() => setPeeking(false)}
        onPointerCancel={() => setPeeking(false)}
        onLostPointerCapture={() => setPeeking(false)}
        onBlur={() => setPeeking(false)}
        onKeyDown={(event) => {
          if (event.key !== ' ' && event.key !== 'Enter') return
          event.preventDefault()
          setPeeking(true)
        }}
        onKeyUp={(event) => {
          if (event.key !== ' ' && event.key !== 'Enter') return
          event.preventDefault()
          setPeeking(false)
        }}
        onClick={(event) => { if (event.detail === 0) setPeeking((value) => !value) }}
      >
        <span className="ofs-compare-peek-copy">
          <span aria-hidden="true">{label('studio.compare.hold')}</span>
          <span aria-hidden="true">{label('studio.compare.release')}</span>
          <span>{label(peeking ? 'studio.compare.release' : 'studio.compare.hold')}</span>
        </span>
        <kbd aria-hidden="true">{label('studio.compare.space')}</kbd>
      </button>
      <span id={helpId} className="ofs-compare-help">{label('studio.compare.keyboardHint')}</span>
    </div>
  )
}

/**
 * 轻量悬浮提示。
 *
 * 触发方式：鼠标悬停、键盘聚焦、触屏点击；Esc 或点击别处关闭已固定的提示。
 * 弹层用 `position: fixed`，但固定包含块是带 backdrop-filter 的外壳，
 * 所以位置由 logic/tooltip.js 统一换算，避免被外壳裁掉。
 *
 * 用法：<Tooltip text={t('studio.stepsTooltip')} />
 *      tone = 'info' 显示 (i)，tone = 'warn' 显示 (!)
 */

import React from 'react'
import { createPortal } from 'react-dom'

import { tooltipPlacement } from '../logic/tooltip.js'

// 弹层的期望宽度上限：实际宽度由内容决定，定位时按上限夹在容器内。
const POPUP_MAX = 248

export function Tooltip(props) {
  const { text, tone = 'info', side = 'top' } = props
  const [open, setOpen] = React.useState(false)
  const [pinned, setPinned] = React.useState(false)
  const [pos, setPos] = React.useState(null)
  const triggerRef = React.useRef(null)
  const popupId = React.useId()

  const close = React.useCallback(() => {
    setPinned(false)
    setOpen(false)
  }, [])

  const measure = React.useCallback(() => {
    const node = triggerRef.current
    if (!node) return
    const anchor = node.getBoundingClientRect()
    const frame =
      Number(window.innerWidth) > 0
        ? { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }
        : null
    setPos(tooltipPlacement({ anchor, frame, width: POPUP_MAX, preferBelow: side === 'bottom' }))
  }, [side])

  React.useEffect(() => {
    if (!open) return undefined
    measure()
    const remeasure = () => measure()
    const onKey = (event) => {
      if (event.key === 'Escape') close()
    }
    window.addEventListener('scroll', remeasure, true)
    window.addEventListener('resize', remeasure)
    document.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('scroll', remeasure, true)
      window.removeEventListener('resize', remeasure)
      document.removeEventListener('keydown', onKey)
    }
  }, [open, measure, close])

  React.useEffect(() => {
    if (!pinned) return undefined
    const onDown = (event) => {
      const node = triggerRef.current
      if (node && event && event.target && node.contains(event.target)) return
      close()
    }
    document.addEventListener('pointerdown', onDown)
    return () => document.removeEventListener('pointerdown', onDown)
  }, [pinned, close])

  if (!text) return null

  const popupStyle = pos
    ? { left: `${pos.left}px`, top: `${pos.top}px`, maxWidth: `${pos.maxWidth}px` }
    : undefined

  const popup =
    open && pos ? (
      <span
        id={popupId}
        role="tooltip"
        className={pos.below ? 'ofs-tip-pop is-below' : 'ofs-tip-pop'}
        style={popupStyle}
      >
        {text}
      </span>
    ) : null

  const portalHost =
    popup && typeof document !== 'undefined'
      ? (triggerRef.current?.closest('dialog[open]')
        || triggerRef.current?.closest('.ofs-root')
        || document.querySelector('.ofs-root')
        || document.body)
      : null

  return (
    <span className={`ofs-tip ofs-tip--${tone}${open ? ' is-open' : ''}`}>
      <button
        ref={triggerRef}
        type="button"
        className="ofs-tip-trigger"
        aria-label={text}
        aria-describedby={text ? popupId : undefined}
        onMouseEnter={() => setOpen(true)}
        onMouseLeave={() => {
          if (!pinned) setOpen(false)
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => {
          if (!pinned) setOpen(false)
        }}
        onClick={(event) => {
          event.preventDefault()
          event.stopPropagation()
          if (pinned) close()
          else {
            setPinned(true)
            setOpen(true)
          }
        }}
      >
        <span aria-hidden="true">{tone === 'warn' ? '!' : 'i'}</span>
      </button>
      {popup ? (portalHost ? createPortal(popup, portalHost) : popup) : null}
    </span>
  )
}

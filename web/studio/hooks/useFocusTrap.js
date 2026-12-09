/**
 * 弹层 / 抽屉焦点陷阱：打开时将焦点移至指定初始元素，Esc 关闭，Tab/Shift+Tab 在容器内循环；
 * 可选在关闭或卸载时把焦点还给打开前的触发元素。
 *
 * onClose 通过 ref 持有，避免父组件轮询或定时刷新传入新闭包时重复抢夺焦点。
 */

import React from 'react'

/** 弹层内可聚焦元素选择器。 */
export const FOCUSABLE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'

/** 只用 display/visibility 判可见，不依赖布局；jsdom 里 getClientRects 恒为空。 */
function isRendered(node) {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return true
  const style = window.getComputedStyle(node)
  if (!style) return true
  if (style.display === 'none' || style.visibility === 'hidden') return false
  const parent = node.parentElement
  return parent ? isRendered(parent) : true
}

export function useFocusTrap({ active = true, panelRef, initialFocusRef, returnFocusRef, onClose }) {
  // onClose 每次父渲染都可能变化；用 ref 持有，避免轮询或局部状态变化时重复抢焦点。
  const onCloseRef = React.useRef(onClose)
  onCloseRef.current = onClose

  React.useEffect(() => {
    if (!active) return undefined
    // 没有显式回焦引用时，记住打开瞬间的焦点位置：关闭后自动归位。
    const explicitOpener = returnFocusRef ? returnFocusRef.current : null
    const openerAtOpen = returnFocusRef ? null : document.activeElement
    const initial = initialFocusRef && initialFocusRef.current
    if (initial && typeof initial.focus === 'function') initial.focus()

    function onKey(event) {
      if (event.key === 'Escape') {
        if (typeof event.preventDefault === 'function') event.preventDefault()
        if (typeof event.stopPropagation === 'function') event.stopPropagation()
        if (typeof onCloseRef.current === 'function') onCloseRef.current()
        return
      }
      if (event.key !== 'Tab') return
      const panel = panelRef && panelRef.current
      if (!panel || typeof panel.querySelectorAll !== 'function') return
      const nodes = Array.prototype.slice
        .call(panel.querySelectorAll(FOCUSABLE))
        .filter((node) => !node.disabled
          && (!node.matches || !node.matches(':disabled'))
          && (!node.getAttribute || node.getAttribute('aria-hidden') !== 'true')
          && (!node.closest || !node.closest('[hidden], [aria-hidden="true"]'))
          // 用计算样式判可见：getClientRects 在 jsdom 里恒为空，会把整组节点滤掉。
          && isRendered(node))
      if (nodes.length === 0) return
      const first = nodes[0]
      const last = nodes[nodes.length - 1]
      const current = document.activeElement
      const outside = !panel.contains || !panel.contains(current)
      if (event.shiftKey && (current === first || outside)) {
        if (event.preventDefault) event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && (current === last || outside)) {
        if (event.preventDefault) event.preventDefault()
        first.focus()
      }
    }

    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      const opener = explicitOpener || openerAtOpen
      if (returnFocusRef) returnFocusRef.current = null
      if (opener && typeof opener.focus === 'function' && opener.isConnected !== false) opener.focus()
    }
  }, [active, panelRef, initialFocusRef, returnFocusRef])
}

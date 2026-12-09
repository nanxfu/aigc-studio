import React from 'react'

import { imageRect, motionAllowed } from '../workMotion.js'

/** Keep keyed items continuous even when the masonry moves them between columns. */
export function useLayoutMotion(containerRef, signature, selector) {
  const previous = React.useRef(new Map())
  const running = React.useRef(new Map())
  const mounted = React.useRef(false)

  React.useLayoutEffect(() => {
    void signature
    const container = containerRef.current
    if (!container?.querySelectorAll) return
    const scrollTop = container.scrollTop || 0
    const interrupted = new Map()
    for (const [key, { element, animation }] of running.current) {
      interrupted.set(key, imageRect(element))
      animation.cancel()
    }
    running.current.clear()
    const next = new Map()
    const bounds = imageRect(container)
    let animated = 0
    for (const element of container.querySelectorAll(selector)) {
      const key = element.getAttribute('data-motion-key')
      const rect = imageRect(element)
      if (!key || !rect) continue
      const itemScroll = key.startsWith('picked:') ? 0 : scrollTop
      next.set(key, { rect, scrollTop: itemScroll })
      if (!mounted.current || !motionAllowed() || !element.animate || !bounds
        || rect.top + rect.height < bounds.top || rect.top > bounds.top + bounds.height || ++animated > 60) continue
      const old = previous.current.get(key)
      const visual = interrupted.get(key)
      const from = visual || (old && { ...old.rect, top: old.rect.top + old.scrollTop - itemScroll })
      const dx = from ? from.left - rect.left : 0
      const dy = from ? from.top - rect.top : 0
      if (from && Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue
      const animation = element.animate(from ? [
        { transform: `translate(${dx}px, ${dy}px)`, transformOrigin: 'top left' },
        { transform: 'translate(0, 0)', transformOrigin: 'top left' },
      ] : [{ opacity: 0, transform: 'scale(0.94)' }, { opacity: 1, transform: 'scale(1)' }], {
        duration: from ? 260 : 180, easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
      })
      running.current.set(key, { element, animation })
      animation.onfinish = () => { if (running.current.get(key)?.animation === animation) running.current.delete(key) }
    }
    previous.current = next
    mounted.current = true
  }, [containerRef, signature, selector])

  React.useEffect(() => () => {
    for (const { animation } of running.current.values()) animation.cancel()
    running.current.clear()
  }, [])
}

/** One short-lived handoff between views. Pixels never leave the current document. */
let handoff = null

export function motionAllowed() {
  return typeof document !== 'undefined'
    && !document.hidden
    && typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && !window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

export function imageRect(element) {
  if (!element || typeof element.getBoundingClientRect !== 'function') return null
  const rect = element.getBoundingClientRect()
  if (!rect.width || !rect.height) return null
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
}

export function captureWorkMotion(path, element) {
  handoff = null
  if (!path || !motionAllowed()) return
  const rect = imageRect(element)
  if (rect) handoff = { path, rect, createdAt: performance.now() }
}

export function takeWorkMotion(path) {
  const current = handoff
  handoff = null
  return current && current.path === path && performance.now() - current.createdAt < 1800
    ? current.rect : null
}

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

const MOTION_FREQ_WINDOW_MS = 800
const motionTicksByChannel = new Map()

/**
 * 高频交互动效降级（Frequency-gated motion）：
 * 连续快速翻图或切页时逐步压缩时长，避免动效滞后于操作意图。
 */
export function motionDurationFor(channel, baseMs) {
  if (!motionAllowed() || !(baseMs > 0)) return 0
  const key = typeof channel === 'string' && channel ? channel : 'default'
  const now = typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
  const recent = (motionTicksByChannel.get(key) || []).filter((ts) => now - ts <= MOTION_FREQ_WINDOW_MS)
  recent.push(now)
  motionTicksByChannel.set(key, recent)
  if (recent.length >= 4) return 0
  if (recent.length === 3) return Math.max(50, Math.round(baseMs * 0.45))
  return baseMs
}

export function resetMotionFrequency(channel) {
  if (channel) motionTicksByChannel.delete(channel)
  else motionTicksByChannel.clear()
}

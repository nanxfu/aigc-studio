/**
 * 意图预取（Prefetch on intent）：
 * 指针悬停或键盘聚焦缩略图时提前触发浏览器解码缓存，降低切图与放大预览的感知延迟。
 */

const MAX_PREFETCHED_URLS = 120
const prefetched = new Set()

export function prefetchImageUrl(url) {
  if (typeof url !== 'string') return false
  const normalized = url.trim()
  if (!normalized || prefetched.has(normalized)) return false
  if (typeof Image !== 'function') return false
  if (prefetched.size >= MAX_PREFETCHED_URLS) {
    const oldest = prefetched.values().next().value
    if (oldest !== undefined) prefetched.delete(oldest)
  }
  prefetched.add(normalized)
  try {
    const img = new Image()
    img.decoding = 'async'
    img.src = normalized
    return true
  } catch {
    return false
  }
}

export function clearPrefetchedUrls() {
  prefetched.clear()
}

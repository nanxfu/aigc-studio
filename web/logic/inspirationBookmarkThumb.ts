/**
 * 灵感收藏本地缩略图缓存读取：
 * 走 `resourceFetch` 携带 Bearer Token 请求 `/api/inspirations/bookmarks/thumb`，
 * 转成 ObjectURL 后做 LRU 内存缓存，支持离线回退与取消收藏时即时释放。
 */

import { resourceFetch } from '../api.ts'
import { inspirationBookmarkThumbUrl } from '../api/core.ts'

const thumbObjectUrls = new Map<string, string>()
const inflightRequests = new Map<string, Promise<string>>()
const MAX_THUMB_OBJECT_URLS = 300

export function getCachedInspirationBookmarkThumbUrl(id: string): string {
  if (!id) return ''
  return thumbObjectUrls.get(id) || ''
}

export function invalidateInspirationBookmarkThumb(id: string): void {
  if (!id) return
  const existing = thumbObjectUrls.get(id)
  if (existing) {
    thumbObjectUrls.delete(id)
    URL.revokeObjectURL(existing)
  }
}

export async function loadInspirationBookmarkThumbUrl(id: string): Promise<string> {
  if (!id) return ''
  const cached = thumbObjectUrls.get(id)
  if (cached) {
    // 刷新 LRU 顺序
    thumbObjectUrls.delete(id)
    thumbObjectUrls.set(id, cached)
    return cached
  }
  const inflight = inflightRequests.get(id)
  if (inflight) return inflight

  const promise = resourceFetch(inspirationBookmarkThumbUrl(id))
    .then(async (response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const blob = await response.blob()
      const objectUrl = URL.createObjectURL(blob)
      if (thumbObjectUrls.size >= MAX_THUMB_OBJECT_URLS) {
        const oldestKey = thumbObjectUrls.keys().next().value
        if (oldestKey) {
          const oldestUrl = thumbObjectUrls.get(oldestKey)
          thumbObjectUrls.delete(oldestKey)
          if (oldestUrl) URL.revokeObjectURL(oldestUrl)
        }
      }
      thumbObjectUrls.set(id, objectUrl)
      return objectUrl
    })
    .finally(() => {
      inflightRequests.delete(id)
    })

  inflightRequests.set(id, promise)
  return promise
}

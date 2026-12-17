/** 列表缓存的新鲜期与保留期分开：过期内容可先展示，成功更新才重置时间。 */
export const INSPIRATION_TYPES = Object.freeze(['image', 'video'])
export const INSPIRATION_RATINGS = Object.freeze(['sfw', 'nsfw'])
export const INSPIRATION_INCLUDE_MODES = Object.freeze(['and', 'or'])
export const INSPIRATION_PERIOD_SCOPES = Object.freeze(['period', 'alltime'])

export function normalizeInspirationType(value) {
  return value === 'video' ? 'video' : 'image'
}

export function normalizeInspirationRating(value) {
  if (value === true || value === '1' || value === 'true' || value === 'nsfw') return 'nsfw'
  return 'sfw'
}

export function normalizeInspirationIncludeMode(value) {
  return String(value || '').trim().toLowerCase() === 'or' ? 'or' : 'and'
}

export const INSPIRATION_CACHE = Object.freeze({
  freshMs: 3 * 60 * 1000,
  retainMs: 24 * 60 * 60 * 1000,
  maxBuckets: 24,
  maxItems: 120,
  maxStorageChars: 1_000_000,
})

export function inspirationCacheAge(at, now = Date.now()) {
  if (!Number.isFinite(at) || at <= 0 || at > now) return Infinity
  return now - at
}

/** 缓存损坏时丢弃该条记录，避免持久化数据让卡片渲染失败。 */
export function validInspirationItems(items) {
  return Array.isArray(items) && items.every(item => (
    item && typeof item.id === 'string' && item.id
    && typeof item.prompt === 'string' && item.prompt.trim()
    && typeof item.originalUrl === 'string' && item.originalUrl
    && (item.mediaType == null || INSPIRATION_TYPES.includes(item.mediaType))
    && (item.rating == null || INSPIRATION_RATINGS.includes(item.rating))
    && (item.thumbUrl == null || typeof item.thumbUrl === 'string')
    && (item.previewUrl == null || typeof item.previewUrl === 'string')
    && (item.posterUrl == null || typeof item.posterUrl === 'string')
    && (item.videoUrl == null || typeof item.videoUrl === 'string')
    && (item.periodScope == null || INSPIRATION_PERIOD_SCOPES.includes(item.periodScope))
  ))
}

import {
  INSPIRATION_CACHE,
  INSPIRATION_INCLUDE_MODES,
  INSPIRATION_RATINGS,
  inspirationCacheAge,
  normalizeInspirationIncludeMode,
  normalizeInspirationRating,
  normalizeInspirationType,
  validInspirationItems,
} from '../../shared/inspiration-cache.js'

export const INSPIRATION_STORAGE_KEY = 'aigc-studio:inspiration-feed:v1'
const SORTS = ['Most Reactions', 'Most Collected', 'Newest']
const PERIODS = ['Day', 'Week', 'Month', 'AllTime']
const sortTermsKey = (raw) => String(raw || '').split(/[,，\n]+/).map(s => s.trim().toLowerCase()).filter(Boolean).sort().join(',')
const keyOf = (mediaType, sort, period, rating = 'sfw', include = '', exclude = '', includeMode = 'and') => (
  `${normalizeInspirationType(mediaType)}|${normalizeInspirationRating(rating)}|${sort}|${period}|${normalizeInspirationIncludeMode(includeMode)}|${sortTermsKey(include)}|${sortTermsKey(exclude)}`
)
const validFilter = (sort, period) => SORTS.includes(sort) && PERIODS.includes(period)
function normalizeTerms(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const raw of list) {
    const term = String(raw || '').trim().toLowerCase()
    if (!term || term.length > 48 || seen.has(term)) continue
    seen.add(term)
    out.push(term)
    if (out.length >= 20) break
  }
  return out
}

function browserStorage() {
  try { return window.localStorage } catch { return null }
}

/** 浏览器缓存用于首帧恢复；桌面跨端口的恢复由本地服务的磁盘缓存兜底。 */
export function createInspirationCache({ storage = browserStorage(), now = Date.now } = {}) {
  const buckets = new Map()
  const persistedBuckets = new Map()
  const selections = {
    image: { sort: SORTS[0], period: 'Month' },
    video: { sort: SORTS[0], period: 'Month' },
  }
  let savedRating = 'sfw'
  const termFiltersByType = {
    image: { include: [], exclude: [], includeMode: 'and' },
    video: { include: [], exclude: [], includeMode: 'and' },
  }
  try {
    const text = storage?.getItem(INSPIRATION_STORAGE_KEY)
    const saved = text && text.length <= INSPIRATION_CACHE.maxStorageChars ? JSON.parse(text) : null
    if (saved?.version === 1 && Array.isArray(saved.buckets)) {
      if (validFilter(saved.sort, saved.period)) selections.image = { sort: saved.sort, period: saved.period }
      if (saved.rating === 'nsfw' || saved.rating === 'sfw') savedRating = saved.rating
      if (saved.selections && typeof saved.selections === 'object') {
        for (const mediaType of ['image', 'video']) {
          const picked = saved.selections[mediaType]
          if (picked && validFilter(picked.sort, picked.period)) {
            selections[mediaType] = { sort: picked.sort, period: picked.period }
          }
        }
      }
      if (saved.termFiltersByType && typeof saved.termFiltersByType === 'object') {
        for (const mediaType of ['image', 'video']) {
          const picked = saved.termFiltersByType[mediaType]
          if (picked && typeof picked === 'object') {
            termFiltersByType[mediaType] = {
              include: normalizeTerms(picked.include),
              exclude: normalizeTerms(picked.exclude),
              includeMode: normalizeInspirationIncludeMode(picked.includeMode),
            }
          }
        }
      } else if (saved.termFilters && typeof saved.termFilters === 'object') {
        termFiltersByType.image = {
          include: normalizeTerms(saved.termFilters.include),
          exclude: normalizeTerms(saved.termFilters.exclude),
          includeMode: normalizeInspirationIncludeMode(saved.termFilters.includeMode),
        }
      }
      for (const entry of saved.buckets.slice(-INSPIRATION_CACHE.maxBuckets)) {
        if (!entry || !validFilter(entry.sort, entry.period)
          || inspirationCacheAge(entry.at, now()) > INSPIRATION_CACHE.retainMs
          || (entry.rating != null && !INSPIRATION_RATINGS.includes(entry.rating))
          || !validInspirationItems(entry.items) || entry.items.length > INSPIRATION_CACHE.maxItems
          || (entry.nextCursor !== null && typeof entry.nextCursor !== 'string')) continue
        const mediaType = normalizeInspirationType(entry.mediaType)
        const rating = normalizeInspirationRating(entry.rating)
        const include = typeof entry.include === 'string' ? entry.include : ''
        const exclude = typeof entry.exclude === 'string' ? entry.exclude : ''
        // 丢弃未记录 includeMode 的旧版筛选缓存，避免旧 OR 结果在默认 AND 下串台。
        if ((include || exclude) && !INSPIRATION_INCLUDE_MODES.includes(entry.includeMode)) continue
        const includeMode = normalizeInspirationIncludeMode(entry.includeMode)
        const normalized = { ...entry, mediaType, rating, include, exclude, includeMode }
        const key = keyOf(mediaType, entry.sort, entry.period, rating, include, exclude, includeMode)
        buckets.set(key, normalized)
        persistedBuckets.set(key, normalized)
      }
    }
  } catch { /* 存储禁用 / JSON 损坏时使用内存缓存。 */ }

  function persist() {
    try {
      const entries = [...persistedBuckets.values()].filter(entry => inspirationCacheAge(entry.at, now()) <= INSPIRATION_CACHE.retainMs)
      let text
      do {
        text = JSON.stringify({
          version: 1,
          ...selections.image,
          rating: savedRating,
          selections,
          termFiltersByType,
          buckets: entries,
        })
        if (text.length <= INSPIRATION_CACHE.maxStorageChars) break
        entries.shift()
      } while (true)
      storage?.setItem(INSPIRATION_STORAGE_KEY, text)
    } catch { /* 配额不足不影响当前浏览与翻页。 */ }
  }

  return {
    selection: (mediaType = 'image') => ({ ...selections[normalizeInspirationType(mediaType)] }),
    select(sort, period, mediaType = 'image') {
      const type = normalizeInspirationType(mediaType)
      if (!validFilter(sort, period) || (selections[type].sort === sort && selections[type].period === period)) return
      selections[type] = { sort, period }
      persist()
    },
    rating: () => savedRating,
    setRating(nextRating) {
      const normalized = normalizeInspirationRating(nextRating)
      if (savedRating === normalized) return
      savedRating = normalized
      persist()
    },
    filters: (mediaType = 'image') => {
      const type = normalizeInspirationType(mediaType)
      return {
        include: [...termFiltersByType[type].include],
        exclude: [...termFiltersByType[type].exclude],
        includeMode: normalizeInspirationIncludeMode(termFiltersByType[type].includeMode),
      }
    },
    setFilters(next = {}, mediaType) {
      const applyTo = (type) => {
        const current = termFiltersByType[type]
        termFiltersByType[type] = {
          include: normalizeTerms(next.include),
          exclude: normalizeTerms(next.exclude),
          includeMode: next.includeMode !== undefined
            ? normalizeInspirationIncludeMode(next.includeMode)
            : normalizeInspirationIncludeMode(current.includeMode),
        }
      }
      if (mediaType === 'image' || mediaType === 'video') {
        applyTo(mediaType)
      } else {
        applyTo('image')
        applyTo('video')
      }
      persist()
    },
    read(sort, period, mediaType = 'image', rating = 'sfw', include = '', exclude = '', includeMode = 'and') {
      const key = keyOf(mediaType, sort, period, rating, include, exclude, includeMode)
      const entry = buckets.get(key)
      if (!entry) return null
      const age = inspirationCacheAge(entry.at, now())
      if (age > INSPIRATION_CACHE.retainMs) {
        buckets.delete(key)
        persistedBuckets.delete(key)
        return null
      }
      // 最近访问的筛选最后淘汰。
      buckets.delete(key)
      buckets.set(key, entry)
      if (persistedBuckets.has(key)) {
        const saved = persistedBuckets.get(key)
        persistedBuckets.delete(key)
        persistedBuckets.set(key, saved)
      }
      return { ...entry, stale: age > INSPIRATION_CACHE.freshMs }
    },
    write(sort, period, items, nextCursor, at = now(), mediaType = 'image', rating = 'sfw', include = '', exclude = '', includeMode = 'and') {
      const type = normalizeInspirationType(mediaType)
      const normalizedRating = normalizeInspirationRating(rating)
      const normalizedMode = normalizeInspirationIncludeMode(includeMode)
      if (!validFilter(sort, period) || !validInspirationItems(items)) return
      const key = keyOf(type, sort, period, normalizedRating, include, exclude, normalizedMode)
      buckets.delete(key)
      const entry = {
        mediaType: type,
        rating: normalizedRating,
        include,
        exclude,
        includeMode: normalizedMode,
        sort,
        period,
        at,
        items,
        nextCursor: nextCursor || null,
      }
      buckets.set(key, entry)
      // 深翻页仍保留内存完整列表，磁盘保留最近一次未超限的快照与对应游标。
      if (items.length <= INSPIRATION_CACHE.maxItems) persistedBuckets.set(key, entry)
      if (buckets.size > INSPIRATION_CACHE.maxBuckets) {
        const oldest = buckets.keys().next().value
        buckets.delete(oldest)
        persistedBuckets.delete(oldest)
      }
      persist()
    },
  }
}

export const inspirationCache = createInspirationCache()

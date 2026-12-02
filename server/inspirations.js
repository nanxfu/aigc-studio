/**
 * 第三方灵感提示词聚合服务（当前接入 Civitai Public REST API）。
 *
 * 设计要点：
 *  - 严格 SFW（`nsfw=None`），并且过滤掉视频与缺少 prompt 元数据的条目；
 *  - 利用 Civitai CDN 的宽度变换参数生成轻量缩略图（width=450）与高清预览图（width=1280）；
 *  - 内置短时 TTL 内存缓存（默认 3 分钟），减少切页与反复筛选对上游的冲击；
 *  - 返回结构与具体第三方解耦，便于未来接入更多公开图源。
 */

const CIVITAI_IMAGES_ENDPOINT = 'https://civitai.com/api/v1/images'
const CACHE_TTL_MS = 3 * 60 * 1000
const CACHE_MAX_ENTRIES = 40
const FETCH_TIMEOUT_MS = 12_000

export const INSPIRATION_SORTS = ['Most Reactions', 'Most Collected', 'Newest']
export const INSPIRATION_PERIODS = ['Day', 'Week', 'Month', 'AllTime']

const cache = new Map()

function readPositiveNumber(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : null
}

function readFiniteNumber(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

/**
 * 将 Civitai 图片原图 URL 转为指定宽度的缩略/预览 URL。
 * 例：`.../original=true/xxx.jpeg` -> `.../width=450/xxx.jpeg`
 */
export function buildCivitaiSizedUrl(rawUrl, width) {
  const url = typeof rawUrl === 'string' ? rawUrl.trim() : ''
  if (!url) return ''
  const targetWidth = Math.max(120, Math.round(Number(width) || 450))
  if (/\/original=true\//.test(url)) {
    return url.replace('/original=true/', `/width=${targetWidth}/`)
  }
  if (/\/width=\d+\//.test(url)) {
    return url.replace(/\/width=\d+\//, `/width=${targetWidth}/`)
  }
  return url
}

/**
 * 清洗单条 Civitai 图像记录；非静态图或无有效提示词时返回 null。
 */
export function normalizeCivitaiItem(raw) {
  if (!raw || typeof raw !== 'object') return null
  if (raw.type && raw.type !== 'image') return null
  if (raw.nsfw === true || (raw.nsfwLevel && raw.nsfwLevel !== 'None')) return null

  const meta = raw.meta && typeof raw.meta === 'object' ? raw.meta : null
  const prompt = typeof meta?.prompt === 'string' ? meta.prompt.trim() : ''
  if (!prompt) return null

  const originalUrl = typeof raw.url === 'string' ? raw.url.trim() : ''
  if (!originalUrl) return null

  const width = readPositiveNumber(raw.width) || 1024
  const height = readPositiveNumber(raw.height) || 1024
  const negativePrompt = typeof meta?.negativePrompt === 'string' ? meta.negativePrompt.trim() : ''
  const stats = raw.stats && typeof raw.stats === 'object' ? raw.stats : {}
  const reactions = (Number(stats.heartCount) || 0)
    + (Number(stats.likeCount) || 0)
    + (Number(stats.laughCount) || 0)

  const id = String(raw.id ?? '')
  if (!id) return null

  return {
    id,
    source: 'civitai',
    thumbUrl: buildCivitaiSizedUrl(originalUrl, 480),
    previewUrl: buildCivitaiSizedUrl(originalUrl, 1280),
    originalUrl,
    width,
    height,
    prompt,
    negativePrompt,
    baseModel: typeof raw.baseModel === 'string' ? raw.baseModel.trim() : '',
    modelName: typeof meta?.Model === 'string' ? meta.Model.trim() : '',
    steps: readPositiveNumber(meta?.steps),
    cfgScale: readFiniteNumber(meta?.cfgScale),
    sampler: typeof meta?.sampler === 'string' ? meta.sampler.trim() : '',
    seed: meta?.seed !== undefined && meta?.seed !== null && String(meta.seed).trim() !== ''
      ? String(meta.seed).trim()
      : '',
    author: typeof raw.username === 'string' ? raw.username.trim() : '',
    reactions,
    postUrl: `https://civitai.com/images/${id}`,
  }
}

function cacheKeyOf({ sort, period, cursor, limit }) {
  return `${sort}|${period}|${cursor}|${limit}`
}

function getCached(key, now = Date.now()) {
  const entry = cache.get(key)
  if (!entry) return null
  if (now - entry.at > CACHE_TTL_MS) {
    cache.delete(key)
    return null
  }
  return entry.value
}

function setCached(key, value, now = Date.now()) {
  if (cache.size >= CACHE_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value
    if (oldestKey !== undefined) cache.delete(oldestKey)
  }
  cache.set(key, { at: now, value })
}

export function clearInspirationsCache() {
  cache.clear()
}

/**
 * 拉取一页灵感提示词流。
 *
 * @param {object} [options]
 * @param {string} [options.sort]
 * @param {string} [options.period]
 * @param {string} [options.cursor]
 * @param {number} [options.limit]
 * @param {boolean} [options.refresh]
 * @param {typeof fetch} [options.fetchImpl]
 */
export async function fetchInspirationFeed(options = {}) {
  const sort = INSPIRATION_SORTS.includes(options.sort) ? options.sort : 'Most Reactions'
  const period = INSPIRATION_PERIODS.includes(options.period) ? options.period : 'Month'
  const cursor = typeof options.cursor === 'string' ? options.cursor.trim() : ''
  const desired = Math.min(48, Math.max(8, Math.round(Number(options.limit) || 24)))
  const refresh = options.refresh === true
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch

  const key = cacheKeyOf({ sort, period, cursor, limit: desired })
  if (!refresh) {
    const hit = getCached(key)
    if (hit) return { ...hit, cached: true }
  }

  // 上游约 65%~85% 条目含 prompt，多拉一部分保证过滤后每页足够饱满。
  const upstreamLimit = Math.min(100, Math.max(40, Math.ceil(desired * 1.6)))
  const url = new URL(CIVITAI_IMAGES_ENDPOINT)
  url.searchParams.set('limit', String(upstreamLimit))
  url.searchParams.set('sort', sort)
  url.searchParams.set('period', period)
  url.searchParams.set('nsfw', 'None')
  url.searchParams.set('withMeta', 'true')
  if (cursor) url.searchParams.set('cursor', cursor)

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  let response
  try {
    response = await fetchImpl(url.toString(), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'aigc-studio-inspirations/1.0',
      },
      signal: controller.signal,
    })
  } catch (error) {
    const err = new Error(error?.name === 'AbortError' ? '灵感源请求超时' : (error?.message || '无法连接灵感源'))
    err.code = 'inspirations_upstream_failed'
    throw err
  } finally {
    clearTimeout(timer)
  }

  if (!response.ok) {
    const err = new Error(`灵感源返回状态码 ${response.status}`)
    err.code = 'inspirations_upstream_failed'
    err.upstreamStatus = response.status
    throw err
  }

  const payload = await response.json()
  const rawItems = Array.isArray(payload?.items) ? payload.items : []
  const seen = new Set()
  const items = []
  for (const raw of rawItems) {
    const normalized = normalizeCivitaiItem(raw)
    if (!normalized || seen.has(normalized.id)) continue
    seen.add(normalized.id)
    items.push(normalized)
  }

  const nextCursor = typeof payload?.metadata?.nextCursor === 'string'
    ? payload.metadata.nextCursor
    : null

  const result = {
    source: 'civitai',
    sort,
    period,
    items,
    nextCursor,
  }
  setCached(key, result)
  return { ...result, cached: false }
}

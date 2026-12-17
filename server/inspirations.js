/**
 * 第三方灵感提示词聚合服务（当前接入 Civitai Public REST API）。
 *
 * 设计要点：
 *  - 默认严格 SFW（`civitai.com` + `nsfw=None`），显式切换 `rating=nsfw` 时切至 `civitai.red`（`browsingLevel=28`），过滤视频或缺少 prompt 元数据的条目；
 *  - 利用 Civitai CDN 的宽度变换参数生成轻量缩略图（width=480）与高清预览图（width=1280）；
 *  - 列表缓存 3 分钟内直接复用，24 小时内的旧数据先返回，由客户端后台更新，SFW / NSFW 缓存桶隔离；
 *  - 桌面端持久化到应用数据目录，跨服务重启 / 本地端口变化仍然可用；
 *  - 返回结构与具体第三方解耦，便于未来接入更多公开图源。
 */

import { readFile, stat } from 'node:fs/promises'

import {
  INSPIRATION_CACHE,
  INSPIRATION_RATINGS,
  INSPIRATION_TYPES,
  inspirationCacheAge,
  normalizeInspirationRating,
  normalizeInspirationType,
  validInspirationItems,
} from '../shared/inspiration-cache.js'
import { createSerialQueue, writeFileAtomic } from './fs-atomic.js'

const CIVITAI_IMAGES_ENDPOINT = 'https://civitai.com/api/v1/images'
const CIVITAI_RED_IMAGES_ENDPOINT = 'https://civitai.red/api/v1/images'
const CIVITAI_MODELS_ENDPOINT = 'https://civitai.com/api/v1/models'
const CIVITAI_RED_MODELS_ENDPOINT = 'https://civitai.red/api/v1/models'
const CIVITAI_TAGS_ENDPOINT = 'https://civitai.com/api/v1/tags'
const CIVITAI_RED_TAGS_ENDPOINT = 'https://civitai.red/api/v1/tags'
const CIVITAI_RED_NSFW_BROWSING_LEVEL = '28'
const CACHE_MAX_ENTRIES = 60
const CACHE_MAX_BYTES = 4 * 1024 * 1024
const FETCH_TIMEOUT_MS = 18_000
const FILTER_BUDGET_MS = 18_000
const TAG_SUGGEST_TIMEOUT_MS = 6_000
const TAG_SUGGEST_TTL_MS = 5 * 60 * 1000
const DISK_CACHE_VERSION = 2
const MODEL_CURSOR_PREFIX = 'm:'

export const INSPIRATION_SORTS = ['Most Reactions', 'Most Collected', 'Newest']
export const INSPIRATION_PERIODS = ['Day', 'Week', 'Month', 'AllTime']
export { INSPIRATION_RATINGS, INSPIRATION_TYPES, normalizeInspirationRating, normalizeInspirationType }

function readPositiveNumber(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : null
}

function readFiniteNumber(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

export function normalizeFilterTerms(value) {
  const raw = Array.isArray(value)
    ? value
    : (typeof value === 'string' ? value.split(/[,，\n]+/) : [])
  const seen = new Set()
  const out = []
  for (const part of raw) {
    const term = String(part || '').trim().toLowerCase()
    if (!term || term.length > 48 || seen.has(term)) continue
    seen.add(term)
    out.push(term)
    if (out.length >= 20) break
  }
  return out
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function textMatchesTerm(text, term) {
  const source = typeof text === 'string' ? text.toLowerCase() : ''
  if (!source || !term) return false
  if (/^[a-z0-9 _-]+$/i.test(term)) {
    return new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(term)}(?:$|[^a-z0-9])`, 'i').test(source)
  }
  return source.includes(term)
}

function itemMatchesTerm(item, term) {
  const tags = Array.isArray(item.tags) ? item.tags : []
  if (tags.some(tag => tag === term || textMatchesTerm(tag, term))) return true
  return textMatchesTerm(item.prompt, term)
}

export function matchesInspirationTerms(item, { includeTerms = [], excludeTerms = [] } = {}) {
  if (excludeTerms.length > 0 && excludeTerms.some(term => itemMatchesTerm(item, term))) {
    return false
  }
  if (includeTerms.length > 0 && !includeTerms.some(term => itemMatchesTerm(item, term))) {
    return false
  }
  return true
}

/**
 * 将 Civitai 图片原图 URL 转为指定宽度的缩略/预览 URL，并开启 CDN `optimized=true`（自动输出 WebP/AVIF，体积减少约 55%~65%）。
 * 例：`.../original=true/xxx.jpeg` -> `.../width=480,optimized=true/xxx.jpeg`
 */
export function buildCivitaiSizedUrl(rawUrl, width) {
  const url = typeof rawUrl === 'string' ? rawUrl.trim() : ''
  if (!url) return ''
  const targetWidth = Math.max(120, Math.round(Number(width) || 450))
  const segment = `/width=${targetWidth},optimized=true/`
  if (/\/original=true\//.test(url)) {
    return url.replace('/original=true/', segment)
  }
  if (/\/width=\d+(?:,[^/]*)?\//.test(url)) {
    return url.replace(/\/width=\d+(?:,[^/]*)?\//, segment)
  }
  return url
}

function extractCivitaiResources(raw, meta) {
  const list = Array.isArray(meta?.civitaiResources) ? meta.civitaiResources : []
  if (list.length === 0) return []
  const out = []
  const seen = new Set()
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue
    const rawType = typeof entry.type === 'string' ? entry.type.trim().toLowerCase() : ''
    if (!rawType) continue
    const versionId =
      entry.modelVersionId !== undefined && entry.modelVersionId !== null
        ? String(entry.modelVersionId).trim()
        : ''
    if (!/^\d+$/.test(versionId)) continue
    const key = `${rawType}:${versionId}`
    if (seen.has(key)) continue
    seen.add(key)
    const weight = readFiniteNumber(entry.weight)
    const triggers = Array.isArray(entry.trainedWords)
      ? entry.trainedWords
          .map((t) => (typeof t === 'string' ? t.trim() : ''))
          .filter(Boolean)
          .slice(0, 12)
      : []
    out.push({
      type: rawType,
      modelVersionId: versionId,
      modelName: typeof entry.modelName === 'string' ? entry.modelName.trim().slice(0, 120) : '',
      versionName: typeof entry.versionName === 'string' ? entry.versionName.trim().slice(0, 80) : '',
      weight: weight !== null ? Math.round(weight * 100) / 100 : null,
      baseModel:
        typeof entry.baseModel === 'string'
          ? entry.baseModel.trim().slice(0, 60)
          : typeof raw.baseModel === 'string'
            ? raw.baseModel.trim().slice(0, 60)
            : '',
      triggers,
    })
    if (out.length >= 16) break
  }
  return out
}

/**
 * 清洗单条 Civitai 作品记录（静态图或视频）；类型不符、分级不符或无有效提示词时返回 null。
 */
export function normalizeCivitaiItem(raw, options = {}) {
  if (!raw || typeof raw !== 'object') return null
  const mediaType = normalizeInspirationType(options?.mediaType ?? options?.type)
  const rating = normalizeInspirationRating(options?.rating ?? options?.nsfw)
  if (mediaType === 'video') {
    if (raw.type !== 'video') return null
  } else if (raw.type && raw.type !== 'image') {
    return null
  }
  const isNsfw = raw.nsfw === true || (Boolean(raw.nsfwLevel) && raw.nsfwLevel !== 'None')
  if (rating === 'sfw') {
    if (isNsfw) return null
  } else if (!isNsfw || raw.nsfwLevel === 'None') {
    return null
  }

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

  const rawPoster = typeof raw.thumbnail?.url === 'string' ? raw.thumbnail.url.trim() : ''
  if (mediaType === 'video' && !rawPoster) return null

  const thumbUrl = mediaType === 'video' ? rawPoster : buildCivitaiSizedUrl(originalUrl, 480)
  const previewUrl = mediaType === 'video' ? rawPoster : buildCivitaiSizedUrl(originalUrl, 1280)

  const postOrigin = rating === 'nsfw' ? 'https://civitai.red' : 'https://civitai.com'
  const tags = Array.isArray(raw.tags)
    ? raw.tags
        .map(t => (typeof t === 'string' ? t : t?.name))
        .map(name => (typeof name === 'string' ? name.trim().toLowerCase() : ''))
        .filter(Boolean)
    : []

  const resources = extractCivitaiResources(raw, meta)

  return {
    id,
    source: 'civitai',
    mediaType,
    rating,
    thumbUrl,
    previewUrl,
    posterUrl: mediaType === 'video' ? rawPoster : '',
    videoUrl: mediaType === 'video' ? originalUrl : '',
    originalUrl,
    width,
    height,
    prompt,
    negativePrompt,
    tags,
    baseModel: typeof raw.baseModel === 'string' ? raw.baseModel.trim() : '',
    modelName: typeof meta?.Model === 'string' ? meta.Model.trim() : '',
    ...(resources.length > 0 ? { resources } : {}),
    steps: readPositiveNumber(meta?.steps),
    cfgScale: readFiniteNumber(meta?.cfgScale),
    sampler: typeof meta?.sampler === 'string' ? meta.sampler.trim() : '',
    seed: meta?.seed !== undefined && meta?.seed !== null && String(meta.seed).trim() !== ''
      ? String(meta.seed).trim()
      : '',
    author: typeof raw.username === 'string' ? raw.username.trim() : '',
    reactions,
    postUrl: `${postOrigin}/images/${id}`,
  }
}

function cacheKeyOf({ mediaType, rating, sort, period, cursor, limit, includeTerms = [], excludeTerms = [] }) {
  const inc = includeTerms.join(',')
  const exc = excludeTerms.join(',')
  return `${mediaType}|${rating}|${sort}|${period}|${cursor}|${limit}|${inc}|${exc}`
}

/** 每个宿主独立缓存；相同分页的并发请求合并，失败与损坏缓存均不影响下一次重试。 */
export function createInspirationFeed({ cacheFile, now = Date.now } = {}) {
  const cache = new Map()
  const pending = new Map()
  const serialize = createSerialQueue()
  const ready = (async () => {
    if (!cacheFile) return
    try {
      const info = await stat(cacheFile)
      if (!info.isFile() || info.size > CACHE_MAX_BYTES) return
      const saved = JSON.parse(await readFile(cacheFile, 'utf8'))
      if (saved?.version !== DISK_CACHE_VERSION || !Array.isArray(saved.entries)) return
      for (const entry of saved.entries.slice(-CACHE_MAX_ENTRIES)) {
        const value = entry?.value
        if (typeof entry?.key !== 'string' || inspirationCacheAge(entry.at, now()) > INSPIRATION_CACHE.retainMs
          || !INSPIRATION_SORTS.includes(value?.sort) || !INSPIRATION_PERIODS.includes(value?.period)
          || (value?.mediaType != null && !INSPIRATION_TYPES.includes(value.mediaType))
          || (value?.rating != null && !INSPIRATION_RATINGS.includes(value.rating))
          || !validInspirationItems(value.items) || value.items.length > 100
          || (value.nextCursor !== null && typeof value.nextCursor !== 'string')) continue
        const mediaType = normalizeInspirationType(value.mediaType)
        const rating = normalizeInspirationRating(value.rating)
        const key = /^(?:image|video)\|(?:sfw|nsfw)\|/.test(entry.key)
          ? entry.key
          : cacheKeyOf({
              mediaType,
              rating,
              sort: value.sort,
              period: value.period,
              cursor: '',
              limit: entry.key.split('|').at(-1) || 24,
            })
        cache.set(key, { at: entry.at, value: { ...value, mediaType, rating } })
      }
    } catch { /* 缓存缺失、损坏或不可读均回落到网络。 */ }
  })()

  async function persist() {
    if (!cacheFile) return
    await serialize(async () => {
      const entries = [...cache].filter(([, entry]) => inspirationCacheAge(entry.at, now()) <= INSPIRATION_CACHE.retainMs)
        .map(([key, entry]) => ({ key, ...entry }))
      let text
      do {
        text = JSON.stringify({ version: DISK_CACHE_VERSION, entries })
        if (Buffer.byteLength(text) <= CACHE_MAX_BYTES) break
        entries.shift()
      } while (true)
      await writeFileAtomic(cacheFile, text, { ensureDir: true, fileMode: 0o600 })
    }).catch(() => {})
  }

  return {
    clear: () => cache.clear(),
    async fetch(options = {}) {
      await ready
      const mediaType = normalizeInspirationType(options.mediaType ?? options.type)
      const rating = normalizeInspirationRating(options.rating ?? options.nsfw)
      const sort = INSPIRATION_SORTS.includes(options.sort) ? options.sort : 'Most Reactions'
      const period = INSPIRATION_PERIODS.includes(options.period) ? options.period : 'Month'
      const cursor = typeof options.cursor === 'string' ? options.cursor.trim() : ''
      const limit = Math.min(48, Math.max(8, Math.round(Number(options.limit) || 24)))
      const includeTerms = normalizeFilterTerms(options.include)
      const excludeTerms = normalizeFilterTerms(options.exclude)
      const key = cacheKeyOf({ mediaType, rating, sort, period, cursor, limit, includeTerms, excludeTerms })
      const hit = cache.get(key)
      const age = hit ? inspirationCacheAge(hit.at, now()) : Infinity
      if (!options.refresh && age <= INSPIRATION_CACHE.retainMs) {
        cache.delete(key)
        cache.set(key, hit)
        return { ...hit.value, cached: true, cachedAt: hit.at, stale: age > INSPIRATION_CACHE.freshMs }
      }
      if (age > INSPIRATION_CACHE.retainMs) cache.delete(key)
      if (pending.has(key)) return pending.get(key)
      const task = (async () => {
        const value = await fetchUpstream({
          ...options,
          mediaType,
          rating,
          sort,
          period,
          cursor,
          limit,
          includeTerms,
          excludeTerms,
        })
        const at = now()
        cache.delete(key)
        cache.set(key, { at, value })
        if (cache.size > CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value)
        await persist()
        return { ...value, cached: false, cachedAt: at, stale: false }
      })()
      pending.set(key, task)
      try { return await task } finally { pending.delete(key) }
    },
  }
}

const defaultFeed = createInspirationFeed()
export const fetchInspirationFeed = options => defaultFeed.fetch(options)
export const clearInspirationsCache = () => defaultFeed.clear()

function encodeModelCursor(state) {
  return `${MODEL_CURSOR_PREFIX}${encodeURIComponent(JSON.stringify(state))}`
}

function decodeModelCursor(cursor) {
  if (typeof cursor !== 'string' || !cursor.startsWith(MODEL_CURSOR_PREFIX)) return null
  try {
    const parsed = JSON.parse(decodeURIComponent(cursor.slice(MODEL_CURSOR_PREFIX.length)))
    if (!parsed || !Array.isArray(parsed.ids) || parsed.ids.length === 0) return null
    const ids = parsed.ids.map(n => Number(n)).filter(n => Number.isFinite(n) && n > 0)
    const idx = Math.max(0, Math.min(ids.length - 1, Number(parsed.idx) || 0))
    const c = typeof parsed.c === 'string' ? parsed.c : ''
    if (ids.length === 0) return null
    return { ids, idx, c }
  } catch {
    return null
  }
}

const VIDEO_MODEL_BASE_RE = /\b(wan|hunyuan\s*video|ltxv?|ltx-?\d|minimax|hailuo|kling|veo|sora|seedance|cogvideo\w*|mochi|svd|animatediff|framepack|skyreels|cosmos|video|i2v|t2v)\b/i

async function searchModelsForTerms({ terms, excludeTerms = [], rating, mediaType = 'image', fetchImpl }) {
  const endpoint = rating === 'nsfw' ? CIVITAI_RED_MODELS_ENDPOINT : CIVITAI_MODELS_ENDPOINT
  const queries = terms.slice(0, 2)
  const settled = await Promise.allSettled(
    queries.map(async (term) => {
      const url = new URL(endpoint)
      url.searchParams.set('query', term)
      url.searchParams.set('limit', '6')
      url.searchParams.set('sort', 'Most Downloaded')
      url.searchParams.set('nsfw', rating === 'nsfw' ? 'true' : 'false')
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 8_000)
      try {
        const res = await fetchImpl(url.toString(), {
          method: 'GET',
          headers: { Accept: 'application/json', 'User-Agent': 'aigc-studio-inspirations/1.0' },
          signal: controller.signal,
        })
        if (!res.ok) return []
        const data = await res.json()
        return Array.isArray(data?.items) ? data.items : []
      } finally {
        clearTimeout(timer)
      }
    }),
  )
  const scored = []
  const seen = new Set()
  for (const entry of settled) {
    if (entry.status !== 'fulfilled') continue
    for (const model of entry.value) {
      const versionId = Number(model?.modelVersions?.[0]?.id)
      if (!Number.isFinite(versionId) || versionId <= 0 || seen.has(versionId)) continue
      if (mediaType === 'video') {
        const baseModel = typeof model?.modelVersions?.[0]?.baseModel === 'string'
          ? model.modelVersions[0].baseModel
          : ''
        if (!VIDEO_MODEL_BASE_RE.test(baseModel)) continue
      }
      const modelName = typeof model?.name === 'string' ? model.name : ''
      // 只认模型名整词命中的记录，避免 Civitai 子串检索把 "female" 或通用大模型当成 "male"。
      const nameHitCount = terms.filter(t => textMatchesTerm(modelName, t)).length
      if (nameHitCount === 0) continue
      const modelTags = Array.isArray(model?.tags)
        ? model.tags.map(t => (typeof t === 'string' ? t : t?.name || '')).filter(Boolean)
        : []
      if (excludeTerms.length > 0 && excludeTerms.some(exc => (
        textMatchesTerm(modelName, exc) || modelTags.some(tag => textMatchesTerm(tag, exc))
      ))) continue
      seen.add(versionId)
      scored.push({ versionId, nameHitCount })
    }
  }
  scored.sort((a, b) => b.nameHitCount - a.nameHitCount)
  return scored.slice(0, 6).map(x => x.versionId)
}

const tagSuggestCache = new Map()

export async function suggestInspirationTags({ query = '', rating = 'sfw', limit = 10, fetchImpl = fetch } = {}) {
  const q = String(query || '').trim().toLowerCase()
  const normalizedRating = normalizeInspirationRating(rating)
  const cappedLimit = Math.min(20, Math.max(1, Math.round(Number(limit) || 10)))
  if (!q) return []

  const cacheKey = `${normalizedRating}|${q}|${cappedLimit}`
  const hit = tagSuggestCache.get(cacheKey)
  if (hit && Date.now() - hit.at <= TAG_SUGGEST_TTL_MS) {
    return hit.tags
  }

  const endpoint = normalizedRating === 'nsfw' ? CIVITAI_RED_TAGS_ENDPOINT : CIVITAI_TAGS_ENDPOINT
  const url = new URL(endpoint)
  url.searchParams.set('query', q)
  url.searchParams.set('limit', String(cappedLimit))

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TAG_SUGGEST_TIMEOUT_MS)
  try {
    const res = await fetchImpl(url.toString(), {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'aigc-studio-inspirations/1.0' },
      signal: controller.signal,
    })
    if (!res.ok) return []
    const payload = await res.json()
    const raw = Array.isArray(payload?.items) ? payload.items : []
    const seen = new Set()
    const tags = []
    for (const item of raw) {
      const name = String(typeof item === 'string' ? item : item?.name || '').trim().toLowerCase()
      if (!name || name.length < 2 || /[^a-z0-9\s_-]/i.test(name) || seen.has(name)) continue
      seen.add(name)
      tags.push(name)
      if (tags.length >= cappedLimit) break
    }
    if (tagSuggestCache.size > 120) tagSuggestCache.delete(tagSuggestCache.keys().next().value)
    tagSuggestCache.set(cacheKey, { at: Date.now(), tags })
    return tags
  } catch {
    return []
  } finally {
    clearTimeout(timer)
  }
}

async function fetchUpstreamPage({
  endpoint,
  upstreamLimit,
  sort,
  period,
  rating,
  mediaType,
  cursor,
  modelVersionId,
  withTags,
  fetchImpl,
}) {
  const url = new URL(endpoint)
  url.searchParams.set('limit', String(upstreamLimit))
  url.searchParams.set('sort', sort)
  url.searchParams.set('period', period)
  if (rating === 'nsfw') {
    url.searchParams.set('browsingLevel', CIVITAI_RED_NSFW_BROWSING_LEVEL)
  } else {
    url.searchParams.set('nsfw', 'None')
  }
  url.searchParams.set('withMeta', 'true')
  if (withTags) url.searchParams.set('withTags', 'true')
  url.searchParams.set('type', mediaType)
  if (modelVersionId) url.searchParams.set('modelVersionId', String(modelVersionId))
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

  return response.json()
}

async function fetchUpstream(options = {}) {
  const mediaType = normalizeInspirationType(options.mediaType ?? options.type)
  const rating = normalizeInspirationRating(options.rating ?? options.nsfw)
  const sort = INSPIRATION_SORTS.includes(options.sort) ? options.sort : 'Most Reactions'
  const period = INSPIRATION_PERIODS.includes(options.period) ? options.period : 'Month'
  let cursor = typeof options.cursor === 'string' ? options.cursor.trim() : ''
  const desired = Math.min(48, Math.max(8, Math.round(Number(options.limit) || 24)))
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch
  const includeTerms = Array.isArray(options.includeTerms)
    ? options.includeTerms
    : normalizeFilterTerms(options.include)
  const excludeTerms = Array.isArray(options.excludeTerms)
    ? options.excludeTerms
    : normalizeFilterTerms(options.exclude)
  const hasFilter = includeTerms.length > 0 || excludeTerms.length > 0
  const endpoint = rating === 'nsfw' ? CIVITAI_RED_IMAGES_ENDPOINT : CIVITAI_IMAGES_ENDPOINT
  const startedAt = Date.now()
  const seen = new Set()
  const items = []

  // 两步式通用检索：当存在 include 关键词时，优先通过 /models?query= 定位名称整词命中的模型流。
  let modelState = decodeModelCursor(cursor)
  const startedFromInitial = !cursor
  if (!modelState && !cursor && includeTerms.length > 0) {
    const modelIds = await searchModelsForTerms({ terms: includeTerms, excludeTerms, rating, mediaType, fetchImpl })
    if (modelIds.length > 0) {
      modelState = { ids: modelIds, idx: 0, c: '' }
    }
  }

  const minFilteredReady = hasFilter ? Math.min(desired, 12) : desired

  if (modelState) {
    let { ids, idx, c } = modelState
    let nextModelCursor = null
    let stepped = 0
    const modelBudgetMs = startedFromInitial ? Math.min(FILTER_BUDGET_MS, 9_000) : FILTER_BUDGET_MS
    while (idx < ids.length && stepped < 4 && items.length < minFilteredReady) {
      if (stepped > 0 && Date.now() - startedAt >= modelBudgetMs) {
        nextModelCursor = encodeModelCursor({ ids, idx, c })
        break
      }
      if (stepped >= 2 && items.length > 0) {
        nextModelCursor = encodeModelCursor({ ids, idx, c })
        break
      }
      stepped += 1
      let payload
      try {
        payload = await fetchUpstreamPage({
          endpoint,
          upstreamLimit: 60,
          sort,
          period: 'AllTime',
          rating,
          mediaType,
          cursor: c,
          modelVersionId: ids[idx],
          withTags: true,
          fetchImpl,
        })
      } catch (error) {
        if (items.length > 0) {
          nextModelCursor = encodeModelCursor({ ids, idx, c })
          break
        }
        if (idx + 1 < ids.length) {
          idx += 1
          c = ''
          continue
        }
        throw error
      }
      const rawItems = Array.isArray(payload?.items) ? payload.items : []
      for (const raw of rawItems) {
        const normalized = normalizeCivitaiItem(raw, { mediaType, rating })
        if (!normalized || seen.has(normalized.id)) continue
        if (!matchesInspirationTerms(normalized, { includeTerms, excludeTerms })) continue
        seen.add(normalized.id)
        items.push(normalized)
      }
      const nextC = typeof payload?.metadata?.nextCursor === 'string' && payload.metadata.nextCursor
        ? payload.metadata.nextCursor
        : ''
      if (nextC) {
        c = nextC
        nextModelCursor = encodeModelCursor({ ids, idx, c })
      } else if (idx + 1 < ids.length) {
        idx += 1
        c = ''
        nextModelCursor = encodeModelCursor({ ids, idx, c })
      } else {
        nextModelCursor = null
        break
      }
    }
    const shouldFallbackGlobal = startedFromInitial
      && (items.length === 0 || (items.length < minFilteredReady && !nextModelCursor))
    if (!shouldFallbackGlobal && (items.length > 0 || !startedFromInitial)) {
      return {
        source: 'civitai',
        mediaType,
        rating,
        sort,
        period,
        items,
        nextCursor: nextModelCursor,
      }
    }
    cursor = ''
  }

  // 视频条目带 prompt 的比例约 40%~50%（静态图约 65%~85%），启用关键词筛选时放大单页拉取量并降低首返门槛，避免多次串行等待。
  const upstreamLimit = hasFilter
    ? (rating === 'nsfw' ? 80 : 60)
    : (mediaType === 'video'
        ? Math.min(100, Math.max(64, Math.ceil(desired * 2.5)))
        : Math.min(100, Math.max(40, Math.ceil(desired * 1.6))))
  const maxPages = hasFilter ? 3 : 1
  let nextCursor = null

  for (let page = 0; page < maxPages; page++) {
    if (page > 0 && Date.now() - startedAt >= FILTER_BUDGET_MS) break
    let payload
    try {
      payload = await fetchUpstreamPage({
        endpoint,
        upstreamLimit,
        sort,
        period,
        rating,
        mediaType,
        cursor,
        withTags: true,
        fetchImpl,
      })
    } catch (error) {
      if (page > 0) break
      throw error
    }
    const rawItems = Array.isArray(payload?.items) ? payload.items : []
    for (const raw of rawItems) {
      const normalized = normalizeCivitaiItem(raw, { mediaType, rating })
      if (!normalized || seen.has(normalized.id)) continue
      if (!matchesInspirationTerms(normalized, { includeTerms, excludeTerms })) continue
      seen.add(normalized.id)
      items.push(normalized)
    }
    nextCursor = typeof payload?.metadata?.nextCursor === 'string' && payload.metadata.nextCursor
      ? payload.metadata.nextCursor
      : null
    if (!nextCursor || items.length >= minFilteredReady || (hasFilter && page >= 1 && items.length > 0)) break
    cursor = nextCursor
  }

  return {
    source: 'civitai',
    mediaType,
    rating,
    sort,
    period,
    items,
    nextCursor,
  }
}

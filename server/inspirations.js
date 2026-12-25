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
  INSPIRATION_INCLUDE_MODES,
  INSPIRATION_RATINGS,
  INSPIRATION_TYPES,
  inspirationCacheAge,
  normalizeInspirationIncludeMode,
  normalizeInspirationRating,
  normalizeInspirationType,
  validInspirationItems,
} from '../shared/inspiration-cache.js'
import { splitTriggerWords } from '../shared/lora-card.js'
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
const FILTER_BUDGET_MS = 45_000
const MODEL_STAGE_BUDGET_MS = 16_000
const TAG_SUGGEST_TIMEOUT_MS = 6_000
const TAG_SUGGEST_TTL_MS = 5 * 60 * 1000
const DISK_CACHE_VERSION = 3
const MODEL_CURSOR_PREFIX = 'm:'
const FILTER_STAGES = Object.freeze(['model-period', 'global-period', 'model-alltime', 'global-alltime'])
const MAX_CURSOR_SEEN_IDS = 160
const FILTER_UPSTREAM_LIMIT = 100
const MAX_MODEL_STEPS_PER_STAGE = 6
const MAX_GLOBAL_PERIOD_PAGES = 4
const MAX_GLOBAL_ALLTIME_PAGES = 6

export const INSPIRATION_SORTS = ['Most Reactions', 'Most Collected', 'Newest']
export const INSPIRATION_PERIODS = ['Day', 'Week', 'Month', 'AllTime']
export {
  INSPIRATION_INCLUDE_MODES,
  INSPIRATION_RATINGS,
  INSPIRATION_TYPES,
  normalizeInspirationIncludeMode,
  normalizeInspirationRating,
  normalizeInspirationType,
}

function readPositiveNumber(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : null
}

function readFiniteNumber(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null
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

export function matchesInspirationTerms(item, { includeTerms = [], excludeTerms = [], includeMode = 'and' } = {}) {
  if (excludeTerms.length > 0 && excludeTerms.some(term => itemMatchesTerm(item, term))) {
    return false
  }
  if (includeTerms.length > 0) {
    const mode = normalizeInspirationIncludeMode(includeMode)
    const matched = mode === 'or'
      ? includeTerms.some(term => itemMatchesTerm(item, term))
      : includeTerms.every(term => itemMatchesTerm(item, term))
    if (!matched) return false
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

export function normalizeInspirationResources(list, { fallbackBaseModel = '' } = {}) {
  if (!Array.isArray(list) || list.length === 0) return []
  const fallbackBase = typeof fallbackBaseModel === 'string' ? fallbackBaseModel.trim().slice(0, 60) : ''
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
    const rawTriggers = Array.isArray(entry.trainedWords)
      ? entry.trainedWords
      : Array.isArray(entry.triggers)
        ? entry.triggers
        : []
    const triggers = rawTriggers.length > 0 ? splitTriggerWords(rawTriggers, 12) : []
    out.push({
      type: rawType,
      modelVersionId: versionId,
      modelName: typeof entry.modelName === 'string' ? entry.modelName.trim().slice(0, 120) : '',
      versionName: typeof entry.versionName === 'string' ? entry.versionName.trim().slice(0, 80) : '',
      weight: weight !== null ? Math.round(weight * 100) / 100 : null,
      baseModel:
        typeof entry.baseModel === 'string' && entry.baseModel.trim()
          ? entry.baseModel.trim().slice(0, 60)
          : fallbackBase,
      triggers,
    })
    if (out.length >= 16) break
  }
  return out
}

function extractCivitaiResources(raw, meta) {
  return normalizeInspirationResources(meta?.civitaiResources, {
    fallbackBaseModel: typeof raw?.baseModel === 'string' ? raw.baseModel : '',
  })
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

function cacheKeyOf({
  mediaType,
  rating,
  sort,
  period,
  cursor,
  limit,
  includeTerms = [],
  excludeTerms = [],
  includeMode = 'and',
}) {
  const mode = normalizeInspirationIncludeMode(includeMode)
  const inc = [...includeTerms].sort().join(',')
  const exc = [...excludeTerms].sort().join(',')
  return `${mediaType}|${rating}|${sort}|${period}|${cursor}|${limit}|${mode}|${inc}|${exc}`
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
        if (!/^(?:image|video)\|(?:sfw|nsfw)\|[^|]*\|[^|]*\|[^|]*\|[^|]*\|(?:and|or)\|/.test(entry.key)) continue
        cache.set(entry.key, { at: entry.at, value: { ...value, mediaType, rating } })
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
      const includeMode = normalizeInspirationIncludeMode(options.includeMode)
      const key = cacheKeyOf({ mediaType, rating, sort, period, cursor, limit, includeTerms, excludeTerms, includeMode })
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
          includeMode,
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

function encodeSeenId(id) {
  const raw = String(id ?? '').trim()
  if (!raw) return ''
  if (/^\d+$/.test(raw)) {
    try {
      return BigInt(raw).toString(36)
    } catch {
      return `~${raw}`
    }
  }
  return `~${raw}`
}

function decodeSeenId(token) {
  if (typeof token !== 'string' || !token) return ''
  if (token.startsWith('~')) return token.slice(1)
  if (/^[0-9a-z]+$/i.test(token)) {
    try {
      let value = 0n
      for (const ch of token.toLowerCase()) {
        const digit = parseInt(ch, 36)
        if (!Number.isFinite(digit) || digit < 0) return ''
        value = value * 36n + BigInt(digit)
      }
      return value.toString(10)
    } catch {
      return ''
    }
  }
  return ''
}

function encodeModelCursor(state) {
  const payload = {
    s: FILTER_STAGES.includes(state.s) ? state.s : 'model-alltime',
    ids: Array.isArray(state.ids) ? state.ids : [],
    idx: Math.max(0, Number(state.idx) || 0),
    c: typeof state.c === 'string' ? state.c : '',
  }
  if (state.seen && state.seen.size > 0) {
    const encoded = []
    for (const id of state.seen) {
      const token = encodeSeenId(id)
      if (token) encoded.push(token)
      if (encoded.length >= MAX_CURSOR_SEEN_IDS) break
    }
    if (encoded.length > 0) payload.seen = encoded
  }
  return `${MODEL_CURSOR_PREFIX}${encodeURIComponent(JSON.stringify(payload))}`
}

function decodeModelCursor(cursor) {
  if (typeof cursor !== 'string' || !cursor.startsWith(MODEL_CURSOR_PREFIX)) return null
  try {
    const parsed = JSON.parse(decodeURIComponent(cursor.slice(MODEL_CURSOR_PREFIX.length)))
    if (!parsed || typeof parsed !== 'object') return null
    // 兼容旧版 m: 游标（无 s 字段时视作 model-alltime）。
    const s = FILTER_STAGES.includes(parsed.s) ? parsed.s : 'model-alltime'
    const ids = Array.isArray(parsed.ids)
      ? parsed.ids.map(n => Number(n)).filter(n => Number.isFinite(n) && n > 0)
      : []
    const isModelStage = s === 'model-period' || s === 'model-alltime'
    if (isModelStage && ids.length === 0) return null
    const idx = isModelStage ? Math.max(0, Math.min(ids.length - 1, Number(parsed.idx) || 0)) : 0
    const c = typeof parsed.c === 'string' ? parsed.c : ''
    const seen = new Set()
    if (Array.isArray(parsed.seen)) {
      for (const token of parsed.seen) {
        const decoded = decodeSeenId(token)
        if (decoded) seen.add(decoded)
        if (seen.size >= MAX_CURSOR_SEEN_IDS) break
      }
    }
    return { s, ids, idx, c, seen }
  } catch {
    return null
  }
}

function buildFilterPipeline(ids, selectedPeriod) {
  const hasModels = ids.length > 0
  const hasPeriodStage = selectedPeriod !== 'AllTime'
  const pipeline = []
  if (hasModels && hasPeriodStage) pipeline.push('model-period')
  if (hasPeriodStage) pipeline.push('global-period')
  if (hasModels) pipeline.push('model-alltime')
  pipeline.push('global-alltime')
  return pipeline
}

function nextStageInPipeline(pipeline, currentStage) {
  const pos = pipeline.indexOf(currentStage)
  if (pos < 0 || pos + 1 >= pipeline.length) return null
  return pipeline[pos + 1]
}

const VIDEO_MODEL_BASE_RE = /\b(wan|hunyuan\s*video|ltxv?|ltx-?\d|minimax|hailuo|kling|veo|sora|seedance|cogvideo\w*|mochi|svd|animatediff|framepack|skyreels|cosmos|video|i2v|t2v)\b/i

async function searchModelsForTerms({
  terms,
  excludeTerms = [],
  rating,
  mediaType = 'image',
  includeMode = 'and',
  fetchImpl,
}) {
  const mode = normalizeInspirationIncludeMode(includeMode)
  const endpoint = rating === 'nsfw' ? CIVITAI_RED_MODELS_ENDPOINT : CIVITAI_MODELS_ENDPOINT
  const querySet = new Set()
  if (mode === 'and' && terms.length >= 2) {
    // 组合检索优先找出同时包含多个关键词的专攻模型，再补前两个单词检索。
    querySet.add(terms.slice(0, 3).join(' '))
    for (const term of terms.slice(0, 2)) querySet.add(term)
  } else {
    for (const term of terms.slice(0, 3)) querySet.add(term)
  }
  const queries = [...querySet]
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
      const matchedTerms = terms.filter(t => textMatchesTerm(modelName, t))
      const nameHitCount = matchedTerms.length
      if (nameHitCount === 0) continue
      const modelTags = Array.isArray(model?.tags)
        ? model.tags.map(t => (typeof t === 'string' ? t : t?.name || '')).filter(Boolean)
        : []
      if (excludeTerms.length > 0 && excludeTerms.some(exc => (
        textMatchesTerm(modelName, exc) || modelTags.some(tag => textMatchesTerm(tag, exc))
      ))) continue
      seen.add(versionId)
      scored.push({ versionId, nameHitCount, firstTerm: matchedTerms[0] })
    }
  }
  if (mode === 'and' && terms.length >= 2) {
    // AND 模式下只采纳同时命中多个关键词的模型，避免单关键词大模型稀释召回并浪费翻页预算。
    const allMatch = scored.filter(entry => entry.nameHitCount === terms.length)
    if (allMatch.length > 0) {
      return allMatch.slice(0, 6).map(x => x.versionId)
    }
    if (terms.length >= 3) {
      const multiMatch = scored
        .filter(entry => entry.nameHitCount >= 2)
        .sort((a, b) => b.nameHitCount - a.nameHitCount)
      if (multiMatch.length > 0) return multiMatch.slice(0, 6).map(x => x.versionId)
    }
    return []
  }

  // OR 模式：高命中数优先；命中数相同时按首发匹配词轮询交错，防止单个热门词垄断前 6 个模型。
  const byHitCount = new Map()
  for (const entry of scored) {
    if (!byHitCount.has(entry.nameHitCount)) byHitCount.set(entry.nameHitCount, new Map())
    const termBuckets = byHitCount.get(entry.nameHitCount)
    if (!termBuckets.has(entry.firstTerm)) termBuckets.set(entry.firstTerm, [])
    termBuckets.get(entry.firstTerm).push(entry)
  }
  const ordered = []
  for (const hitCount of [...byHitCount.keys()].sort((a, b) => b - a)) {
    const termBuckets = byHitCount.get(hitCount)
    const keys = terms.filter(term => termBuckets.has(term))
    let round = 0
    while (ordered.length < 6) {
      let picked = false
      for (const key of keys) {
        const list = termBuckets.get(key)
        if (round < list.length) {
          ordered.push(list[round].versionId)
          picked = true
          if (ordered.length >= 6) break
        }
      }
      if (!picked) break
      round += 1
    }
    if (ordered.length >= 6) break
  }
  return ordered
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
  const cursor = typeof options.cursor === 'string' ? options.cursor.trim() : ''
  const desired = Math.min(48, Math.max(8, Math.round(Number(options.limit) || 24)))
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch
  const includeTerms = Array.isArray(options.includeTerms)
    ? options.includeTerms
    : normalizeFilterTerms(options.include)
  const excludeTerms = Array.isArray(options.excludeTerms)
    ? options.excludeTerms
    : normalizeFilterTerms(options.exclude)
  const includeMode = normalizeInspirationIncludeMode(options.includeMode)
  const hasFilter = includeTerms.length > 0 || excludeTerms.length > 0
  const endpoint = rating === 'nsfw' ? CIVITAI_RED_IMAGES_ENDPOINT : CIVITAI_IMAGES_ENDPOINT

  if (!hasFilter) {
    // 视频条目带 prompt 的比例约 40%~50%（静态图约 65%~85%），未筛选时按单页放大拉取量以保证首屏饱满。
    const upstreamLimit = mediaType === 'video'
      ? Math.min(100, Math.max(64, Math.ceil(desired * 2.5)))
      : Math.min(100, Math.max(40, Math.ceil(desired * 1.6)))
    const payload = await fetchUpstreamPage({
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
    const seen = new Set()
    const items = []
    const rawItems = Array.isArray(payload?.items) ? payload.items : []
    for (const raw of rawItems) {
      const normalized = normalizeCivitaiItem(raw, { mediaType, rating })
      if (!normalized || seen.has(normalized.id)) continue
      seen.add(normalized.id)
      items.push(normalized)
    }
    const nextCursor = typeof payload?.metadata?.nextCursor === 'string' && payload.metadata.nextCursor
      ? payload.metadata.nextCursor
      : null
    return {
      source: 'civitai',
      mediaType,
      rating,
      sort,
      period,
      includeMode,
      items,
      nextCursor,
      periodFallbackUsed: false,
    }
  }

  // 四阶段优先瀑布：model-period -> global-period -> model-alltime -> global-alltime
  // 确保始终先展示当前时间范围内的匹配作品，不足或耗尽后再平滑补充 AllTime 并去重。
  const startedAt = Date.now()
  const minFilteredReady = Math.min(desired, 18)
  const periodKeepThreshold = Math.min(minFilteredReady, Math.max(6, Math.ceil(desired * 0.5)))

  let modelState = decodeModelCursor(cursor)
  let ids = modelState ? modelState.ids : []
  let idx = modelState ? modelState.idx : 0
  let c = modelState ? modelState.c : cursor
  let pipeline = buildFilterPipeline(ids, period)
  let stage = modelState
    ? (pipeline.includes(modelState.s) ? modelState.s : pipeline[0])
    : null

  if (!modelState && !cursor && includeTerms.length > 0) {
    ids = await searchModelsForTerms({
      terms: includeTerms,
      excludeTerms,
      rating,
      mediaType,
      includeMode,
      fetchImpl,
    })
    pipeline = buildFilterPipeline(ids, period)
    stage = pipeline[0]
    idx = 0
    c = ''
  } else if (!stage) {
    // 兼容非 m: 前缀的普通续页游标。
    stage = period === 'AllTime' ? 'global-alltime' : 'global-period'
  }

  const periodSeen = new Set(modelState?.seen ? modelState.seen : [])
  const seen = new Set(periodSeen)
  const items = []
  let periodFallbackUsed = false
  let anyRequestSucceeded = false
  let lastError = null
  let nextCursor = null

  const rememberSeen = (id, isPeriodStage) => {
    seen.add(id)
    if (isPeriodStage || periodSeen.size < MAX_CURSOR_SEEN_IDS) {
      periodSeen.add(id)
    }
  }

  while (stage && items.length < minFilteredReady) {
    if (Date.now() - startedAt >= FILTER_BUDGET_MS && anyRequestSucceeded) {
      nextCursor = encodeModelCursor({ s: stage, ids, idx, c, seen: periodSeen })
      break
    }

    const isModelStage = stage === 'model-period' || stage === 'model-alltime'
    const isPeriodStage = stage === 'model-period' || stage === 'global-period'
    const isFallbackStage = period !== 'AllTime' && !isPeriodStage
    const stagePeriod = isPeriodStage ? period : 'AllTime'
    const stageStartedAt = Date.now()
    const stageItemsStart = items.length

    if (isModelStage) {
      let stepped = 0
      let pausedWithCursor = false
      while (idx < ids.length && stepped < MAX_MODEL_STEPS_PER_STAGE && items.length < minFilteredReady) {
        if (stepped > 0 && (Date.now() - stageStartedAt >= MODEL_STAGE_BUDGET_MS || Date.now() - startedAt >= FILTER_BUDGET_MS)) {
          // 若当前模型阶段已拿到足够多条目，保留游标续翻；否则转入下一阶段（如全局流）兜底。
          if (items.length > stageItemsStart) {
            nextCursor = encodeModelCursor({ s: stage, ids, idx, c, seen: periodSeen })
            pausedWithCursor = true
          }
          break
        }
        stepped += 1
        let payload
        try {
          payload = await fetchUpstreamPage({
            endpoint,
            upstreamLimit: FILTER_UPSTREAM_LIMIT,
            sort,
            period: stagePeriod,
            rating,
            mediaType,
            cursor: c,
            modelVersionId: ids[idx],
            withTags: true,
            fetchImpl,
          })
          anyRequestSucceeded = true
        } catch (error) {
          lastError = error
          if (idx + 1 < ids.length) {
            idx += 1
            c = ''
            continue
          }
          break
        }

        const rawItems = Array.isArray(payload?.items) ? payload.items : []
        for (const raw of rawItems) {
          const normalized = normalizeCivitaiItem(raw, { mediaType, rating })
          if (!normalized || seen.has(normalized.id)) continue
          if (!matchesInspirationTerms(normalized, { includeTerms, excludeTerms, includeMode })) continue
          rememberSeen(normalized.id, isPeriodStage)
          if (isFallbackStage) {
            periodFallbackUsed = true
            items.push({ ...normalized, periodScope: 'alltime' })
          } else if (period !== 'AllTime') {
            items.push({ ...normalized, periodScope: 'period' })
          } else {
            items.push(normalized)
          }
        }

        const rawNextC = typeof payload?.metadata?.nextCursor === 'string' && payload.metadata.nextCursor
          ? payload.metadata.nextCursor
          : ''
        const nextC = rawNextC && rawNextC !== c ? rawNextC : ''

        if (nextC) {
          c = nextC
          if (items.length >= minFilteredReady) {
            nextCursor = encodeModelCursor({ s: stage, ids, idx, c, seen: periodSeen })
            pausedWithCursor = true
            break
          }
        } else if (idx + 1 < ids.length) {
          idx += 1
          c = ''
          if (items.length >= minFilteredReady) {
            nextCursor = encodeModelCursor({ s: stage, ids, idx, c, seen: periodSeen })
            pausedWithCursor = true
            break
          }
        } else {
          c = ''
          idx = ids.length
          break
        }
      }

      if (pausedWithCursor) break
      if (items.length >= minFilteredReady) {
        if (idx < ids.length) {
          nextCursor = encodeModelCursor({ s: stage, ids, idx, c, seen: periodSeen })
        } else {
          const following = nextStageInPipeline(pipeline, stage)
          nextCursor = following
            ? encodeModelCursor({ s: following, ids, idx: 0, c: '', seen: periodSeen })
            : null
        }
        break
      }
      if (idx < ids.length && stepped >= MAX_MODEL_STEPS_PER_STAGE && items.length >= periodKeepThreshold) {
        nextCursor = encodeModelCursor({ s: stage, ids, idx, c, seen: periodSeen })
        break
      }
      // 本模型阶段已耗尽或命中偏少，进入下一阶段（优先 global-period，再 AllTime）。
      stage = nextStageInPipeline(pipeline, stage)
      idx = 0
      c = ''
      continue
    }

    // 全局 /images 阶段（global-period 或 global-alltime）
    const maxPages = isPeriodStage ? MAX_GLOBAL_PERIOD_PAGES : MAX_GLOBAL_ALLTIME_PAGES
    let stageExhausted = false
    let page = 0
    for (; page < maxPages && items.length < minFilteredReady; page += 1) {
      if (page > 0 && Date.now() - startedAt >= FILTER_BUDGET_MS) break
      let payload
      try {
        payload = await fetchUpstreamPage({
          endpoint,
          upstreamLimit: FILTER_UPSTREAM_LIMIT,
          sort,
          period: stagePeriod,
          rating,
          mediaType,
          cursor: c,
          withTags: true,
          fetchImpl,
        })
        anyRequestSucceeded = true
      } catch (error) {
        lastError = error
        if (!anyRequestSucceeded && isPeriodStage) throw error
        stageExhausted = true
        break
      }

      const rawItems = Array.isArray(payload?.items) ? payload.items : []
      for (const raw of rawItems) {
        const normalized = normalizeCivitaiItem(raw, { mediaType, rating })
        if (!normalized || seen.has(normalized.id)) continue
        if (!matchesInspirationTerms(normalized, { includeTerms, excludeTerms, includeMode })) continue
        rememberSeen(normalized.id, isPeriodStage)
        if (isFallbackStage) {
          periodFallbackUsed = true
          items.push({ ...normalized, periodScope: 'alltime' })
        } else if (period !== 'AllTime') {
          items.push({ ...normalized, periodScope: 'period' })
        } else {
          items.push(normalized)
        }
      }

      const rawNextC = typeof payload?.metadata?.nextCursor === 'string' && payload.metadata.nextCursor
        ? payload.metadata.nextCursor
        : ''
      if (!rawNextC || rawNextC === c) {
        c = ''
        stageExhausted = true
        break
      }
      c = rawNextC
    }

    if (items.length >= minFilteredReady) {
      if (!stageExhausted && c) {
        nextCursor = encodeModelCursor({ s: stage, ids, idx: 0, c, seen: periodSeen })
      } else {
        const following = nextStageInPipeline(pipeline, stage)
        nextCursor = following
          ? encodeModelCursor({ s: following, ids, idx: 0, c: '', seen: periodSeen })
          : null
      }
      break
    }

    if (isPeriodStage && !stageExhausted && c) {
      // 当前时间范围已扫完多页仍有后续游标：命中足够时保留在当前时间范围续翻，过少时平滑补充 AllTime。
      if (items.length >= periodKeepThreshold) {
        nextCursor = encodeModelCursor({ s: stage, ids, idx: 0, c, seen: periodSeen })
        break
      }
      stage = nextStageInPipeline(pipeline, stage)
      idx = 0
      c = ''
      continue
    }

    if (!isPeriodStage && !stageExhausted && c) {
      // global-alltime 达本轮页数/时间预算但仍有后续游标。
      nextCursor = encodeModelCursor({ s: stage, ids, idx: 0, c, seen: periodSeen })
      break
    }

    // 当前阶段已耗尽，尝试进入下一阶段。
    stage = nextStageInPipeline(pipeline, stage)
    idx = 0
    c = ''
  }

  if (!anyRequestSucceeded && lastError) {
    throw lastError
  }

  return {
    source: 'civitai',
    mediaType,
    rating,
    sort,
    period,
    includeMode,
    items,
    nextCursor,
    periodFallbackUsed,
  }
}

const RESOURCE_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const RESOURCE_CACHE_MAX_ENTRIES = 300
const RESOURCE_FETCH_TIMEOUT_MS = 12_000

function stripHtmlText(raw, maxLen = 640) {
  if (typeof raw !== 'string' || !raw.trim()) return ''
  const cleaned = raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
  if (cleaned.length <= maxLen) return cleaned
  return `${cleaned.slice(0, maxLen).trimEnd()}…`
}

function isResourceImageAllowed(img, rating) {
  if (!img || typeof img !== 'object') return false
  const url = typeof img.url === 'string' ? img.url.trim() : ''
  if (!url) return false
  if (img.type && String(img.type).toLowerCase() !== 'image') return false
  if (rating === 'nsfw') return true
  if (img.nsfw === true) return false
  const level = img.nsfwLevel
  if (typeof level === 'number') return level <= 1
  if (typeof level === 'string' && level.trim()) {
    return level.trim().toLowerCase() === 'none'
  }
  return true
}

function normalizeCivitaiResourceDetail(
  versionData,
  modelData,
  { versionId, rating, origin: originOverride },
) {
  const origin =
    originOverride || (rating === 'nsfw' ? 'https://civitai.red' : 'https://civitai.com')
  const modelId = versionData?.modelId ?? modelData?.id ?? ''
  const modelName = typeof versionData?.model?.name === 'string'
    ? versionData.model.name.trim()
    : (typeof modelData?.name === 'string' ? modelData.name.trim() : '')
  const versionName = typeof versionData?.name === 'string' ? versionData.name.trim() : ''
  const type = typeof versionData?.model?.type === 'string'
    ? versionData.model.type.trim()
    : (typeof modelData?.type === 'string' ? modelData.type.trim() : '')
  const baseModel = typeof versionData?.baseModel === 'string' ? versionData.baseModel.trim() : ''
  const trainedWords = Array.isArray(versionData?.trainedWords)
    ? splitTriggerWords(versionData.trainedWords, 16)
    : []

  const rawImages = Array.isArray(versionData?.images) ? versionData.images : []
  const gallery = []
  for (const img of rawImages) {
    if (!isResourceImageAllowed(img, rating)) continue
    const originalUrl = img.url.trim()
    const meta = img.meta && typeof img.meta === 'object' ? img.meta : null
    gallery.push({
      thumbUrl: buildCivitaiSizedUrl(originalUrl, 240),
      previewUrl: buildCivitaiSizedUrl(originalUrl, 640),
      width: readPositiveNumber(img.width) || 512,
      height: readPositiveNumber(img.height) || 512,
      sampler: typeof meta?.sampler === 'string' ? meta.sampler.trim() : '',
      cfgScale: readFiniteNumber(meta?.cfgScale),
      steps: readPositiveNumber(meta?.steps),
    })
    if (gallery.length >= 6) break
  }

  const versionStats = versionData?.stats && typeof versionData.stats === 'object' ? versionData.stats : {}
  const modelStats = modelData?.stats && typeof modelData.stats === 'object' ? modelData.stats : {}
  const downloads = readFiniteNumber(modelStats.downloadCount ?? versionStats.downloadCount)
  const favorites = readFiniteNumber(modelStats.favoriteCount ?? versionStats.favoriteCount)
  const thumbsUp = readFiniteNumber(modelStats.thumbsUpCount ?? versionStats.thumbsUpCount)
  const score = readFiniteNumber(modelStats.rating ?? versionStats.rating)

  const description = stripHtmlText(versionData?.description || modelData?.description || '')
  const author = typeof modelData?.creator?.username === 'string' ? modelData.creator.username.trim() : ''
  const publishedAt = typeof versionData?.publishedAt === 'string' ? versionData.publishedAt.trim() : ''
  const pageUrl = modelId
    ? `${origin}/models/${encodeURIComponent(String(modelId))}?modelVersionId=${encodeURIComponent(versionId)}`
    : `${origin}/models?modelVersionId=${encodeURIComponent(versionId)}`

  return {
    modelVersionId: versionId,
    modelId: modelId ? String(modelId) : '',
    modelName,
    versionName,
    type,
    baseModel,
    posterUrl: gallery[0]?.thumbUrl || '',
    gallery,
    trainedWords,
    description,
    author,
    publishedAt,
    stats: {
      downloads: downloads !== null && downloads >= 0 ? Math.round(downloads) : null,
      favorites: favorites !== null && favorites >= 0 ? Math.round(favorites) : null,
      thumbsUp: thumbsUp !== null && thumbsUp >= 0 ? Math.round(thumbsUp) : null,
      rating: score !== null && score > 0 ? Math.round(score * 10) / 10 : null,
    },
    pageUrl,
  }
}

async function fetchJsonWithTimeout(url, fetchImpl, timeoutMs = RESOURCE_FETCH_TIMEOUT_MS) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'aigc-studio-inspirations/1.0' },
      signal: controller.signal,
    })
    if (!res.ok) {
      const err = new Error(`Civitai resource HTTP ${res.status}`)
      err.upstreamStatus = res.status
      err.code = 'inspirations_upstream_failed'
      throw err
    }
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 懒加载 Civitai 资源（LoRA / Checkpoint）详情缓存：
 *  - 按 `${rating}:${versionId}` 隔离缓存，避免 SFW/NSFW 封面串桶；
 *  - 24 小时 TTL + 并发请求合并，降低限流风险。
 */
export function createInspirationResourceCache({ now = Date.now } = {}) {
  const cache = new Map()
  const pending = new Map()

  return {
    clear: () => cache.clear(),
    async fetch({ versionId, rating = 'sfw', fetchImpl = globalThis.fetch } = {}) {
      const normalizedId = String(versionId ?? '').trim()
      if (!/^\d+$/.test(normalizedId)) {
        const err = new Error('无效的模型版本 ID')
        err.status = 400
        err.code = 'invalid_request'
        throw err
      }
      const normalizedRating = normalizeInspirationRating(rating)
      const key = `${normalizedRating}:${normalizedId}`
      const hit = cache.get(key)
      if (hit && now() - hit.at <= RESOURCE_CACHE_TTL_MS) {
        cache.delete(key)
        cache.set(key, hit)
        return { resource: hit.value, cached: true }
      }
      if (hit) cache.delete(key)
      if (pending.has(key)) return pending.get(key)

      const task = (async () => {
        const primaryOrigin =
          normalizedRating === 'nsfw' ? 'https://civitai.red' : 'https://civitai.com'
        const fallbackOrigin =
          normalizedRating === 'nsfw' ? 'https://civitai.com' : 'https://civitai.red'
        const candidateOrigins = [primaryOrigin, fallbackOrigin]
        let versionData = null
        let resolvedOrigin = primaryOrigin
        let lastError = null
        for (let i = 0; i < candidateOrigins.length; i += 1) {
          const candidateOrigin = candidateOrigins[i]
          try {
            versionData = await fetchJsonWithTimeout(
              `${candidateOrigin}/api/v1/model-versions/${encodeURIComponent(normalizedId)}`,
              fetchImpl,
            )
            resolvedOrigin = candidateOrigin
            break
          } catch (err) {
            lastError = err
            const status = err?.upstreamStatus
            const canFallback = i === 0 && (status === 404 || status === 403)
            if (!canFallback) throw err
          }
        }
        if (!versionData) throw lastError
        let modelData = null
        const modelId = versionData?.modelId
        if (modelId && /^\d+$/.test(String(modelId))) {
          try {
            modelData = await fetchJsonWithTimeout(
              `${resolvedOrigin}/api/v1/models/${encodeURIComponent(String(modelId))}`,
              fetchImpl,
              8_000,
            )
          } catch {
            // model 详情仅用于补充简介/统计/作者，失败时仍保留 version 结果。
          }
        }
        const resource = normalizeCivitaiResourceDetail(versionData, modelData, {
          versionId: normalizedId,
          rating: normalizedRating,
          origin: resolvedOrigin,
        })
        cache.delete(key)
        cache.set(key, { at: now(), value: resource })
        if (cache.size > RESOURCE_CACHE_MAX_ENTRIES) {
          cache.delete(cache.keys().next().value)
        }
        return { resource, cached: false }
      })()

      pending.set(key, task)
      try {
        return await task
      } finally {
        pending.delete(key)
      }
    },
  }
}

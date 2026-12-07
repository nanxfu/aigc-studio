/**
 * 第三方灵感提示词聚合服务（当前接入 Civitai Public REST API）。
 *
 * 设计要点：
 *  - 严格 SFW（`nsfw=None`），并且过滤掉视频与缺少 prompt 元数据的条目；
 *  - 利用 Civitai CDN 的宽度变换参数生成轻量缩略图（width=480）与高清预览图（width=1280）；
 *  - 列表缓存 3 分钟内直接复用，24 小时内的旧数据先返回，由客户端后台更新；
 *  - 桌面端持久化到应用数据目录，跨服务重启 / 本地端口变化仍然可用；
 *  - 返回结构与具体第三方解耦，便于未来接入更多公开图源。
 */

import { readFile, stat } from 'node:fs/promises'

import {
  INSPIRATION_CACHE,
  INSPIRATION_TYPES,
  inspirationCacheAge,
  normalizeInspirationType,
  validInspirationItems,
} from '../shared/inspiration-cache.js'
import { createSerialQueue, writeFileAtomic } from './fs-atomic.js'

const CIVITAI_IMAGES_ENDPOINT = 'https://civitai.com/api/v1/images'
const CACHE_MAX_ENTRIES = 60
const CACHE_MAX_BYTES = 4 * 1024 * 1024
const FETCH_TIMEOUT_MS = 12_000

export const INSPIRATION_SORTS = ['Most Reactions', 'Most Collected', 'Newest']
export const INSPIRATION_PERIODS = ['Day', 'Week', 'Month', 'AllTime']
export { INSPIRATION_TYPES, normalizeInspirationType }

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
 * 清洗单条 Civitai 作品记录（静态图或视频）；类型不符、非 SFW 或无有效提示词时返回 null。
 */
export function normalizeCivitaiItem(raw, options = {}) {
  if (!raw || typeof raw !== 'object') return null
  const mediaType = normalizeInspirationType(options?.mediaType ?? options?.type)
  if (mediaType === 'video') {
    if (raw.type !== 'video') return null
  } else if (raw.type && raw.type !== 'image') {
    return null
  }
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

  const rawPoster = typeof raw.thumbnail?.url === 'string' ? raw.thumbnail.url.trim() : ''
  if (mediaType === 'video' && !rawPoster) return null

  const thumbUrl = mediaType === 'video' ? rawPoster : buildCivitaiSizedUrl(originalUrl, 480)
  const previewUrl = mediaType === 'video' ? rawPoster : buildCivitaiSizedUrl(originalUrl, 1280)

  return {
    id,
    source: 'civitai',
    mediaType,
    thumbUrl,
    previewUrl,
    posterUrl: mediaType === 'video' ? rawPoster : '',
    videoUrl: mediaType === 'video' ? originalUrl : '',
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

function cacheKeyOf({ mediaType, sort, period, cursor, limit }) {
  return `${mediaType}|${sort}|${period}|${cursor}|${limit}`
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
      if (saved?.version !== 1 || !Array.isArray(saved.entries)) return
      for (const entry of saved.entries.slice(-CACHE_MAX_ENTRIES)) {
        const value = entry?.value
        if (typeof entry?.key !== 'string' || inspirationCacheAge(entry.at, now()) > INSPIRATION_CACHE.retainMs
          || !INSPIRATION_SORTS.includes(value?.sort) || !INSPIRATION_PERIODS.includes(value?.period)
          || (value?.mediaType != null && !INSPIRATION_TYPES.includes(value.mediaType))
          || !validInspirationItems(value.items) || value.items.length > 100
          || (value.nextCursor !== null && typeof value.nextCursor !== 'string')) continue
        const mediaType = normalizeInspirationType(value.mediaType)
        const key = entry.key.startsWith('image|') || entry.key.startsWith('video|')
          ? entry.key
          : `${mediaType}|${entry.key}`
        cache.set(key, { at: entry.at, value: { ...value, mediaType } })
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
        text = JSON.stringify({ version: 1, entries })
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
      const sort = INSPIRATION_SORTS.includes(options.sort) ? options.sort : 'Most Reactions'
      const period = INSPIRATION_PERIODS.includes(options.period) ? options.period : 'Month'
      const cursor = typeof options.cursor === 'string' ? options.cursor.trim() : ''
      const limit = Math.min(48, Math.max(8, Math.round(Number(options.limit) || 24)))
      const key = cacheKeyOf({ mediaType, sort, period, cursor, limit })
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
        const value = await fetchUpstream({ ...options, mediaType, sort, period, cursor, limit })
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

async function fetchUpstream(options = {}) {
  const mediaType = normalizeInspirationType(options.mediaType ?? options.type)
  const sort = INSPIRATION_SORTS.includes(options.sort) ? options.sort : 'Most Reactions'
  const period = INSPIRATION_PERIODS.includes(options.period) ? options.period : 'Month'
  const cursor = typeof options.cursor === 'string' ? options.cursor.trim() : ''
  const desired = Math.min(48, Math.max(8, Math.round(Number(options.limit) || 24)))
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch

  // 视频条目带 prompt 的比例约 40%~50%（静态图约 65%~85%），多拉一部分保证过滤后每页足够饱满。
  const upstreamLimit = mediaType === 'video'
    ? Math.min(100, Math.max(64, Math.ceil(desired * 2.5)))
    : Math.min(100, Math.max(40, Math.ceil(desired * 1.6)))
  const url = new URL(CIVITAI_IMAGES_ENDPOINT)
  url.searchParams.set('limit', String(upstreamLimit))
  url.searchParams.set('sort', sort)
  url.searchParams.set('period', period)
  url.searchParams.set('nsfw', 'None')
  url.searchParams.set('withMeta', 'true')
  url.searchParams.set('type', mediaType)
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
    const normalized = normalizeCivitaiItem(raw, { mediaType })
    if (!normalized || seen.has(normalized.id)) continue
    seen.add(normalized.id)
    items.push(normalized)
  }

  const nextCursor = typeof payload?.metadata?.nextCursor === 'string'
    ? payload.metadata.nextCursor
    : null

  const result = {
    source: 'civitai',
    mediaType,
    sort,
    period,
    items,
    nextCursor,
  }
  return result
}

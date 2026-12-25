/**
 * 全局灵感收藏（书签）持久化与本地缩略图缓存服务。
 *
 * 设计要点：
 *  - 全局级落盘至 `<appConfig.root>/cache/inspiration-bookmarks.json`，不随工作区切换丢失；
 *  - 收藏时保存清洗后的完整作品快照（prompt / negativePrompt / tags / 模型 / 尺寸等），离线仍可查词与做同款；
 *  - 同步在后台将缩略图（视频取封面 posterUrl）异步缓存到 `<appConfig.root>/cache/inspiration-thumbs/`，
 *    取消收藏时自动清理对应缩略图文件；
 *  - 所有写盘操作串行化并使用原子写，防止并发覆盖或损坏。
 */

import { mkdir, readdir, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'

import {
  normalizeInspirationRating,
  normalizeInspirationType,
} from '../shared/inspiration-cache.js'
import { createSerialQueue, writeFileAtomic } from './fs-atomic.js'
import {
  matchesInspirationTerms,
  normalizeFilterTerms,
  normalizeInspirationResources,
} from './inspirations.js'

const BOOKMARKS_VERSION = 1
const MAX_BOOKMARKS = 2000
const THUMB_FETCH_TIMEOUT_MS = 12_000
const THUMB_MAX_BYTES = 8 * 1024 * 1024
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/

const EXT_TO_MIME = Object.freeze({
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
})

const KNOWN_EXTS = Object.keys(EXT_TO_MIME)

function isHttpUrl(value) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed) return false
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

function cleanHttpUrl(value) {
  return isHttpUrl(value) ? String(value).trim() : ''
}

function readPositiveInt(value, fallback = null) {
  const n = Math.round(Number(value))
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function readFiniteNumber(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function extFromContentType(contentType, url = '') {
  const ct = String(contentType || '').split(';')[0].trim().toLowerCase()
  if (ct === 'image/webp') return '.webp'
  if (ct === 'image/jpeg' || ct === 'image/jpg') return '.jpg'
  if (ct === 'image/png') return '.png'
  if (ct === 'image/gif') return '.gif'
  if (ct === 'image/avif') return '.avif'
  const lowerUrl = String(url || '').toLowerCase()
  if (lowerUrl.includes('.png')) return '.png'
  if (lowerUrl.includes('.webp')) return '.webp'
  if (lowerUrl.includes('.gif')) return '.gif'
  if (lowerUrl.includes('.avif')) return '.avif'
  return '.jpg'
}

export function isValidBookmarkId(id) {
  return typeof id === 'string' && SAFE_ID_RE.test(id)
}

export function normalizeBookmarkItem(raw, { now = Date.now, preserveBookmarkedAt } = {}) {
  if (!raw || typeof raw !== 'object') return null
  const id = String(raw.id ?? '').trim()
  if (!isValidBookmarkId(id)) return null

  const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : ''
  if (!prompt) return null

  const originalUrl = cleanHttpUrl(raw.originalUrl)
  if (!originalUrl) return null

  const mediaType = normalizeInspirationType(raw.mediaType)
  const rating = normalizeInspirationRating(raw.rating)

  const rawTags = Array.isArray(raw.tags) ? raw.tags : []
  const seenTags = new Set()
  const tags = []
  for (const t of rawTags) {
    const clean = String(typeof t === 'string' ? t : t?.name || '').trim().toLowerCase()
    if (!clean || clean.length > 64 || seenTags.has(clean)) continue
    seenTags.add(clean)
    tags.push(clean)
    if (tags.length >= 40) break
  }

  const baseModel = typeof raw.baseModel === 'string' ? raw.baseModel.trim() : ''
  const resources = normalizeInspirationResources(raw.resources, { fallbackBaseModel: baseModel })

  const savedAt = readPositiveInt(preserveBookmarkedAt, null)
    ?? readPositiveInt(raw.bookmarkedAt, null)
    ?? now()

  return {
    id,
    source: typeof raw.source === 'string' && raw.source.trim() ? raw.source.trim() : 'civitai',
    mediaType,
    rating,
    thumbUrl: cleanHttpUrl(raw.thumbUrl),
    previewUrl: cleanHttpUrl(raw.previewUrl),
    posterUrl: cleanHttpUrl(raw.posterUrl),
    videoUrl: cleanHttpUrl(raw.videoUrl),
    originalUrl,
    width: readPositiveInt(raw.width, 1024),
    height: readPositiveInt(raw.height, 1024),
    prompt,
    negativePrompt: typeof raw.negativePrompt === 'string' ? raw.negativePrompt.trim() : '',
    tags,
    baseModel,
    modelName: typeof raw.modelName === 'string' ? raw.modelName.trim() : '',
    ...(resources.length > 0 ? { resources } : {}),
    steps: readPositiveInt(raw.steps, null),
    cfgScale: readFiniteNumber(raw.cfgScale),
    sampler: typeof raw.sampler === 'string' ? raw.sampler.trim() : '',
    seed: raw.seed !== undefined && raw.seed !== null && String(raw.seed).trim() !== ''
      ? String(raw.seed).trim()
      : '',
    author: typeof raw.author === 'string' ? raw.author.trim() : '',
    reactions: Math.max(0, readPositiveInt(raw.reactions, 0) ?? 0),
    postUrl: cleanHttpUrl(raw.postUrl),
    bookmarkedAt: savedAt,
  }
}

function computeCounts(items) {
  const counts = {
    total: items.length,
    image: { sfw: 0, nsfw: 0, total: 0 },
    video: { sfw: 0, nsfw: 0, total: 0 },
  }
  for (const item of items) {
    const bucket = item.mediaType === 'video' ? counts.video : counts.image
    if (item.rating === 'nsfw') bucket.nsfw += 1
    else bucket.sfw += 1
    bucket.total += 1
  }
  return counts
}

export function createInspirationBookmarks({
  file,
  thumbDir,
  fetchImpl = fetch,
  now = Date.now,
} = {}) {
  const serialize = createSerialQueue()
  const inflightThumbs = new Map()
  let items = []

  const ready = (async () => {
    if (!file) return
    try {
      const text = await readFile(file, 'utf8')
      const parsed = JSON.parse(text)
      if (parsed?.version !== BOOKMARKS_VERSION || !Array.isArray(parsed.items)) return
      const seen = new Set()
      const loaded = []
      for (const raw of parsed.items) {
        const normalized = normalizeBookmarkItem(raw, { now })
        if (!normalized || seen.has(normalized.id)) continue
        seen.add(normalized.id)
        loaded.push(normalized)
        if (loaded.length >= MAX_BOOKMARKS) break
      }
      loaded.sort((a, b) => b.bookmarkedAt - a.bookmarkedAt)
      items = loaded
    } catch {
      // 文件不存在或损坏时从空集合起步。
    }
  })()

  async function persist() {
    if (!file) return
    const snapshot = items.slice(0, MAX_BOOKMARKS)
    await serialize(async () => {
      const payload = JSON.stringify({ version: BOOKMARKS_VERSION, items: snapshot })
      await writeFileAtomic(file, payload, { ensureDir: true, fileMode: 0o600 })
    })
  }

  async function scanCachedThumbIds() {
    const cached = new Set()
    if (!thumbDir) return cached
    try {
      const entries = await readdir(thumbDir)
      for (const name of entries) {
        const dot = name.lastIndexOf('.')
        if (dot <= 0) continue
        const stem = name.slice(0, dot)
        const ext = name.slice(dot).toLowerCase()
        if (isValidBookmarkId(stem) && KNOWN_EXTS.includes(ext)) {
          cached.add(stem)
        }
      }
    } catch {
      // 缩略图目录尚未创建时返回空集合。
    }
    return cached
  }

  async function findLocalThumb(id) {
    if (!thumbDir || !isValidBookmarkId(id)) return null
    for (const ext of KNOWN_EXTS) {
      const target = join(thumbDir, `${id}${ext}`)
      try {
        const buffer = await readFile(target)
        if (buffer.length > 0) {
          return { buffer, contentType: EXT_TO_MIME[ext] || 'image/jpeg', path: target }
        }
      } catch {
        // 继续尝试下一个扩展名。
      }
    }
    return null
  }

  async function removeLocalThumb(id) {
    if (!thumbDir || !isValidBookmarkId(id)) return
    await Promise.all(
      KNOWN_EXTS.map(ext => unlink(join(thumbDir, `${id}${ext}`)).catch(() => {})),
    )
  }

  async function cacheThumbForItem(item, customFetch = fetchImpl) {
    if (!thumbDir || !item || !isValidBookmarkId(item.id)) return false
    const existing = await findLocalThumb(item.id)
    if (existing) return true

    if (inflightThumbs.has(item.id)) {
      return inflightThumbs.get(item.id)
    }

    const sourceUrl = [item.posterUrl, item.thumbUrl, item.previewUrl, item.originalUrl].find(isHttpUrl)
    if (!sourceUrl) return false

    const task = (async () => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), THUMB_FETCH_TIMEOUT_MS)
      try {
        const res = await customFetch(sourceUrl, {
          method: 'GET',
          headers: {
            Accept: 'image/webp,image/avif,image/apng,image/*,*/*;q=0.8',
            'User-Agent': 'aigc-studio-inspirations/1.0',
          },
          signal: controller.signal,
        })
        if (!res.ok) return false
        const contentType = res.headers?.get?.('content-type') || ''
        if (contentType && !contentType.toLowerCase().startsWith('image/')) {
          return false
        }
        const declaredLen = Number(res.headers?.get?.('content-length') || 0)
        if (declaredLen > THUMB_MAX_BYTES) return false

        const arrayBuffer = await res.arrayBuffer()
        const buffer = Buffer.from(arrayBuffer)
        if (buffer.length === 0 || buffer.length > THUMB_MAX_BYTES) return false

        const ext = extFromContentType(contentType, sourceUrl)
        await mkdir(thumbDir, { recursive: true })
        await writeFileAtomic(join(thumbDir, `${item.id}${ext}`), buffer, {
          ensureDir: true,
          fileMode: 0o600,
        })
        return true
      } catch {
        return false
      } finally {
        clearTimeout(timer)
      }
    })().finally(() => {
      inflightThumbs.delete(item.id)
    })

    inflightThumbs.set(item.id, task)
    return task
  }

  return {
    async list({ mediaType, rating, include, exclude, includeMode } = {}) {
      await ready
      const cachedThumbs = await scanCachedThumbIds()
      const hasTypeFilter = mediaType === 'image' || mediaType === 'video'
      const hasRatingFilter = rating === 'sfw' || rating === 'nsfw'
      const includeTerms = normalizeFilterTerms(include)
      const excludeTerms = normalizeFilterTerms(exclude)
      const hasTermFilter = includeTerms.length > 0 || excludeTerms.length > 0

      const filtered = []
      for (const item of items) {
        if (hasTypeFilter && item.mediaType !== mediaType) continue
        if (hasRatingFilter && item.rating !== rating) continue
        if (hasTermFilter && !matchesInspirationTerms(item, { includeTerms, excludeTerms, includeMode })) continue
        filtered.push({
          ...item,
          hasLocalThumb: cachedThumbs.has(item.id),
        })
      }

      return {
        items: filtered,
        counts: computeCounts(items),
      }
    },

    async add(rawItem, { fetchImpl: customFetch } = {}) {
      await ready
      const existing = rawItem && typeof rawItem === 'object'
        ? items.find(entry => entry.id === String(rawItem.id ?? '').trim())
        : null
      const normalized = normalizeBookmarkItem(rawItem, {
        now,
        preserveBookmarkedAt: existing?.bookmarkedAt,
      })
      if (!normalized) {
        const err = new Error('收藏的灵感条目缺少有效编号、提示词或图片地址')
        err.status = 400
        err.code = 'invalid_request'
        throw err
      }

      const next = items.filter(entry => entry.id !== normalized.id)
      next.unshift(normalized)
      if (next.length > MAX_BOOKMARKS) next.length = MAX_BOOKMARKS
      items = next
      await persist()

      // 后台异步预热缩略图，不阻塞收藏响应。
      void cacheThumbForItem(normalized, customFetch || fetchImpl)

      const hasLocalThumb = Boolean(await findLocalThumb(normalized.id))
      return {
        item: { ...normalized, hasLocalThumb },
        added: !existing,
        counts: computeCounts(items),
      }
    },

    async remove(rawId) {
      await ready
      const id = String(rawId ?? '').trim()
      if (!isValidBookmarkId(id)) {
        const err = new Error('无效的灵感收藏编号')
        err.status = 400
        err.code = 'invalid_request'
        throw err
      }
      const prevLen = items.length
      items = items.filter(entry => entry.id !== id)
      const removed = items.length !== prevLen
      if (removed) {
        await persist()
      }
      await removeLocalThumb(id)
      return {
        id,
        removed,
        counts: computeCounts(items),
      }
    },

    async getThumb({ id: rawId, fetchImpl: customFetch } = {}) {
      await ready
      const id = String(rawId ?? '').trim()
      if (!isValidBookmarkId(id)) {
        const err = new Error('无效的灵感缩略图编号')
        err.status = 400
        err.code = 'invalid_request'
        throw err
      }
      const local = await findLocalThumb(id)
      if (local) {
        return { buffer: local.buffer, contentType: local.contentType, cached: true }
      }
      const item = items.find(entry => entry.id === id)
      if (!item) {
        const err = new Error('未找到对应的灵感收藏')
        err.status = 404
        err.code = 'not_found'
        throw err
      }
      const ok = await cacheThumbForItem(item, customFetch || fetchImpl)
      if (ok) {
        const fetched = await findLocalThumb(id)
        if (fetched) {
          return { buffer: fetched.buffer, contentType: fetched.contentType, cached: false }
        }
      }
      const err = new Error('缩略图暂不可用')
      err.status = 502
      err.code = 'inspirations_upstream_failed'
      throw err
    },
  }
}

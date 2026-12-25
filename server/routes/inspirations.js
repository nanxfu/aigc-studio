/**
 * 灵感提示词路由：代理拉取公开生图作品流与提示词元数据，以及全局灵感收藏与缩略图缓存。
 *
 * 路径与方法取自 `shared/contract.js` 的 ROUTES（唯一来源）。
 */

import { ROUTES } from '../../shared/contract.js'
import { methodNotAllowed, readJsonBody, sendError, sendJson } from '../http.js'
import { createInspirationBookmarks } from '../inspiration-bookmarks.js'
import {
  createInspirationFeed,
  createInspirationResourceCache,
  suggestInspirationTags,
} from '../inspirations.js'

const THUMB_CACHE_CONTROL = 'private, max-age=86400'

export function createInspirationRoutes({
  log,
  fetchImpl,
  cacheFile,
  bookmarksFile,
  bookmarkThumbDir,
} = {}) {
  const feed = createInspirationFeed({ cacheFile })
  const resourceCache = createInspirationResourceCache()
  const bookmarks = createInspirationBookmarks({
    file: bookmarksFile,
    thumbDir: bookmarkThumbDir,
    fetchImpl,
  })
  return [
    {
      name: 'inspirations',
      path: ROUTES.inspirations.path,
      method: ROUTES.inspirations.method,
      async handler(req, res) {
        const url = new URL(req.url || '/', 'http://127.0.0.1')
        const rating = url.searchParams.get('rating') ?? url.searchParams.get('nsfw') ?? undefined
        const suggestQuery = url.searchParams.get('suggest')
        if (suggestQuery !== null) {
          const limit = url.searchParams.get('limit') || undefined
          const tags = await suggestInspirationTags({ query: suggestQuery, rating, limit, fetchImpl })
          sendJson(res, 200, { ok: true, tags })
          return
        }
        const mediaType = url.searchParams.get('type') || url.searchParams.get('mediaType') || undefined
        const sort = url.searchParams.get('sort') || undefined
        const period = url.searchParams.get('period') || undefined
        const cursor = url.searchParams.get('cursor') || undefined
        const limit = url.searchParams.get('limit') || undefined
        const include = url.searchParams.get('include') || undefined
        const exclude = url.searchParams.get('exclude') || undefined
        const includeMode = url.searchParams.get('includeMode') || undefined
        const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true'
        try {
          const data = await feed.fetch({ mediaType, rating, sort, period, cursor, limit, include, exclude, includeMode, refresh, fetchImpl })
          sendJson(res, 200, { ok: true, ...data })
        } catch (error) {
          log?.warn?.('inspirations.fetch_failed', {
            message: error?.message || String(error),
            upstreamStatus: error?.upstreamStatus ?? null,
          })
          sendError(res, 502, error?.code || 'inspirations_upstream_failed', error?.message || '灵感加载失败')
        }
      },
    },
    {
      name: 'inspirationBookmarks',
      path: ROUTES.inspirationBookmarks.path,
      method: [
        ROUTES.inspirationBookmarks.method,
        ROUTES.inspirationBookmarkSave.method,
        ROUTES.inspirationBookmarkDelete.method,
      ],
      async handler(req, res) {
        const url = new URL(req.url || '/', 'http://127.0.0.1')
        if (req.method === ROUTES.inspirationBookmarks.method) {
          const mediaType = url.searchParams.get('type') || url.searchParams.get('mediaType') || undefined
          const rating = url.searchParams.get('rating') ?? url.searchParams.get('nsfw') ?? undefined
          const include = url.searchParams.get('include') || undefined
          const exclude = url.searchParams.get('exclude') || undefined
          const includeMode = url.searchParams.get('includeMode') || undefined
          const data = await bookmarks.list({ mediaType, rating, include, exclude, includeMode })
          sendJson(res, 200, { ok: true, ...data })
          return
        }
        if (req.method === ROUTES.inspirationBookmarkSave.method) {
          let body
          try {
            body = await readJsonBody(req, { strictObject: true })
          } catch (error) {
            sendError(res, 400, 'invalid_request', error?.message || '请求体格式无效')
            return
          }
          try {
            const payload = body?.item && typeof body.item === 'object' ? body.item : body
            const result = await bookmarks.add(payload, { fetchImpl })
            sendJson(res, 200, { ok: true, ...result })
          } catch (error) {
            sendError(
              res,
              error?.status || 400,
              error?.code || 'invalid_request',
              error?.message || '收藏失败',
            )
          }
          return
        }
        if (req.method === ROUTES.inspirationBookmarkDelete.method) {
          let id = url.searchParams.get('id') || ''
          if (!id) {
            try {
              const body = await readJsonBody(req)
              id = typeof body?.id === 'string' ? body.id : ''
            } catch {
              // ignore
            }
          }
          try {
            const result = await bookmarks.remove(id)
            sendJson(res, 200, { ok: true, ...result })
          } catch (error) {
            sendError(
              res,
              error?.status || 400,
              error?.code || 'invalid_request',
              error?.message || '取消收藏失败',
            )
          }
          return
        }
        methodNotAllowed(res, 'GET, POST, DELETE')
      },
    },
    {
      name: 'inspirationBookmarkThumb',
      path: ROUTES.inspirationBookmarkThumb.path,
      method: ['GET', 'HEAD'],
      async handler(req, res) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          methodNotAllowed(res, 'GET, HEAD')
          return
        }
        const url = new URL(req.url || '/', 'http://127.0.0.1')
        const id = (url.searchParams.get('id') || '').trim()
        try {
          const { buffer, contentType } = await bookmarks.getThumb({ id, fetchImpl })
          res.writeHead(200, {
            'content-type': contentType,
            'content-length': String(buffer.length),
            'cache-control': THUMB_CACHE_CONTROL,
          })
          if (req.method === 'HEAD') {
            res.end()
            return
          }
          res.end(buffer)
        } catch (error) {
          const status = error?.status || 502
          const code = error?.code || 'inspirations_upstream_failed'
          if (status >= 500) {
            log?.warn?.('inspirations.bookmark_thumb_failed', {
              id,
              message: error?.message || String(error),
            })
          }
          sendError(res, status, code, error?.message || '缩略图加载失败')
        }
      },
    },
    {
      name: 'inspirationResource',
      path: ROUTES.inspirationResource.path,
      method: ROUTES.inspirationResource.method,
      async handler(req, res) {
        if (req.method !== 'GET') {
          methodNotAllowed(res, 'GET')
          return
        }
        const url = new URL(req.url || '/', 'http://127.0.0.1')
        const versionId = (url.searchParams.get('versionId') || '').trim()
        const rating = url.searchParams.get('rating') ?? undefined
        try {
          const data = await resourceCache.fetch({ versionId, rating, fetchImpl })
          sendJson(res, 200, { ok: true, ...data })
        } catch (error) {
          const status = error?.status || 502
          const code = error?.code || 'inspirations_upstream_failed'
          if (status >= 500) {
            log?.warn?.('inspirations.resource_failed', {
              versionId,
              message: error?.message || String(error),
              upstreamStatus: error?.upstreamStatus ?? null,
            })
          }
          sendError(res, status, code, error?.message || '模型详情加载失败')
        }
      },
    },
  ]
}

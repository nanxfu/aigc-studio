/**
 * 灵感提示词路由：代理拉取公开生图作品流与提示词元数据。
 *
 * 路径与方法取自 `shared/contract.js` 的 ROUTES（唯一来源）。
 */

import { ROUTES } from '../../shared/contract.js'
import { sendError, sendJson } from '../http.js'
import { createInspirationFeed } from '../inspirations.js'

export function createInspirationRoutes({ log, fetchImpl, cacheFile } = {}) {
  const feed = createInspirationFeed({ cacheFile })
  return [
    {
      name: 'inspirations',
      path: ROUTES.inspirations.path,
      method: ROUTES.inspirations.method,
      async handler(req, res) {
        const url = new URL(req.url || '/', 'http://127.0.0.1')
        const mediaType = url.searchParams.get('type') || url.searchParams.get('mediaType') || undefined
        const sort = url.searchParams.get('sort') || undefined
        const period = url.searchParams.get('period') || undefined
        const cursor = url.searchParams.get('cursor') || undefined
        const limit = url.searchParams.get('limit') || undefined
        const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true'
        try {
          const data = await feed.fetch({ mediaType, sort, period, cursor, limit, refresh, fetchImpl })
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
  ]
}

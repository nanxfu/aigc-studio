/**
 * 姿势库代理与按需缓存路由（目录聚合 + 素体缩略图 / 高清深度图）。
 *
 * 路径与方法取自 `shared/contract.js` 的 ROUTES（唯一来源）。
 */

import { ROUTES } from '../../shared/contract.js'
import { sendError, sendJson } from '../http.js'
import { createPoseLibrary } from '../poses.js'

const ASSET_CACHE_CONTROL = 'public, max-age=86400'

export function createPoseRoutes({ log, fetchImpl, cacheDir } = {}) {
  const library = createPoseLibrary({ cacheDir, fetchImpl })
  return [
    {
      name: 'posesCatalog',
      path: ROUTES.posesCatalog.path,
      method: ROUTES.posesCatalog.method,
      async handler(req, res) {
        const url = new URL(req.url || '/', 'http://127.0.0.1')
        const rawSfw = url.searchParams.get('sfw')
        const sfw = !(rawSfw === '0' || rawSfw === 'false')
        const refresh =
          url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true'
        try {
          const data = await library.getCatalog({ sfw, refresh, fetchImpl })
          sendJson(res, 200, { ok: true, ...data })
        } catch (error) {
          log?.warn?.('poses.catalog_failed', {
            message: error?.message || String(error),
            upstreamStatus: error?.upstreamStatus ?? null,
          })
          sendError(
            res,
            502,
            error?.code || 'poses_upstream_failed',
            error?.message || '姿势库加载失败',
          )
        }
      },
    },
    {
      name: 'posesAsset',
      path: ROUTES.posesAsset.path,
      method: ROUTES.posesAsset.method,
      async handler(req, res) {
        const url = new URL(req.url || '/', 'http://127.0.0.1')
        const id = (url.searchParams.get('id') || '').trim()
        const kind = (url.searchParams.get('kind') || 'thumb').trim()
        try {
          const { buffer, contentType } = await library.getAsset({ id, kind, fetchImpl })
          res.writeHead(200, {
            'content-type': contentType,
            'content-length': String(buffer.length),
            'cache-control': ASSET_CACHE_CONTROL,
          })
          res.end(buffer)
        } catch (error) {
          const status = error?.status === 400 ? 400 : 502
          const code = error?.code || (status === 400 ? 'invalid_request' : 'poses_upstream_failed')
          if (status >= 500) {
            log?.warn?.('poses.asset_failed', {
              id,
              kind,
              message: error?.message || String(error),
              upstreamStatus: error?.upstreamStatus ?? null,
            })
          }
          sendError(res, status, code, error?.message || '姿势素材加载失败')
        }
      },
    },
  ]
}

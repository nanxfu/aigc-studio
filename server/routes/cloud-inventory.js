/**
 * 云端付费算力控制面路由：
 *  - `GET /api/cloud/inventory`（可选 `?refresh=1` 触发实时拉取）；
 *  - `POST /api/cloud/inventory/sync`（立即向已配置云厂商控制面同步受管资源清单）；
 *  - `POST /api/cloud/inventory/destroy`（销毁单个 `{ provider, resourceId }` 或全部 `{ all: true, provider? }` 并在控制面复验）。
 *
 * @module server/routes/cloud-inventory
 */

import { ROUTES, TIMEOUTS } from '../../shared/contract.js'
import { readJsonBody, sendError, sendJson } from '../http.js'

/**
 * @param {{ cloudInventory?: object, log?: object }} deps
 */
export function createCloudInventoryRoutes({ cloudInventory = null, log = null } = {}) {
  return [
    {
      name: 'cloud-inventory',
      path: ROUTES.cloudInventory.path,
      method: ROUTES.cloudInventory.method,
      async handler(req, res) {
        if (!cloudInventory) {
          return sendJson(res, 200, { ok: true, inventory: null })
        }
        let refresh = false
        try {
          const url = new URL(req.url || ROUTES.cloudInventory.path, 'http://localhost')
          refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true'
        } catch {}
        const inventory = refresh
          ? await cloudInventory.sync({ force: true })
          : cloudInventory.snapshot()
        sendJson(res, 200, { ok: true, inventory })
      },
    },
    {
      name: 'cloud-inventory-sync',
      path: ROUTES.cloudInventorySync.path,
      method: ROUTES.cloudInventorySync.method,
      async handler(req, res) {
        if (!cloudInventory) {
          return sendJson(res, 200, { ok: true, inventory: null })
        }
        let body = {}
        try {
          body = await readJsonBody(req, { maxBytes: TIMEOUTS.bodyMaxBytes, allowEmpty: true, strictObject: true })
        } catch (error) {
          log?.warn?.('云端账本同步请求体非法', error?.message ?? error)
          return sendError(res, 400, 'invalid_request', '请求体必须是合法 JSON 对象')
        }
        const providers = Array.isArray(body?.providers) ? body.providers : null
        const inventory = await cloudInventory.sync({ force: true, providers })
        sendJson(res, 200, { ok: true, inventory })
      },
    },
    {
      name: 'cloud-inventory-destroy',
      path: ROUTES.cloudInventoryDestroy.path,
      method: ROUTES.cloudInventoryDestroy.method,
      async handler(req, res) {
        if (!cloudInventory) {
          return sendError(res, 503, 'internal_error', '云端算力控制面未初始化')
        }
        let body
        try {
          body = await readJsonBody(req, { maxBytes: TIMEOUTS.bodyMaxBytes, strictObject: true })
        } catch (error) {
          log?.warn?.('云端实例销毁请求体非法', error?.message ?? error)
          return sendError(res, 400, 'invalid_request', '请求体必须是合法 JSON 对象')
        }
        if (body?.all === true) {
          const provider = typeof body.provider === 'string' && body.provider.trim() ? body.provider.trim() : null
          const result = await cloudInventory.destroyAll({ provider })
          return sendJson(res, 200, result)
        }
        const provider = typeof body?.provider === 'string' ? body.provider.trim() : ''
        const resourceId = typeof body?.resourceId === 'string' || typeof body?.resourceId === 'number'
          ? String(body.resourceId).trim()
          : ''
        if (!provider || !resourceId) {
          return sendError(res, 400, 'invalid_request', '请提供 provider 与 resourceId，或传 all: true')
        }
        const result = await cloudInventory.destroyResource({ provider, resourceId })
        sendJson(res, 200, result)
      },
    },
  ]
}

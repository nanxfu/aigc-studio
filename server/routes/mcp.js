/**
 * 桌面端 MCP 接入中心路由：状态自检与主流客户端配置合并写入 / 移除。
 */

import { ROUTES } from '../../shared/contract.js'
import { readJsonBody, sendError, sendJson } from '../http.js'
import { parseQuery } from '../route-kit.js'

/**
 * @param {{ mcpBridge: object, log?: object }} deps
 */
export function createMcpRoutes({ mcpBridge, log }) {
  if (!mcpBridge) return []
  return [
    {
      name: 'mcp-status',
      path: ROUTES.mcpStatus.path,
      method: ROUTES.mcpStatus.method,
      async handler(req, res) {
        const refresh = parseQuery(req, log).get('refresh') === '1'
        const status = await mcpBridge.getStatus({ refresh })
        sendJson(res, 200, { ok: true, ...status })
      },
    },
    {
      name: 'mcp-install',
      path: ROUTES.mcpInstall.path,
      method: ROUTES.mcpInstall.method,
      async handler(req, res) {
        let body
        try {
          body = await readJsonBody(req, { strictObject: true })
        } catch (error) {
          return sendError(res, 400, 'invalid_body', String(error?.message ?? error))
        }
        const clientId = typeof body?.clientId === 'string' ? body.clientId.trim() : ''
        const action = body?.action === 'remove' ? 'remove' : 'install'
        const result = await mcpBridge.configureClient({ clientId, action })
        if (!result.ok) {
          return sendError(res, 400, result.code || 'invalid_request', result.message || '操作失败')
        }
        log?.info?.(`mcp_config_updated client=${clientId} action=${action}`)
        sendJson(res, 200, { ok: true, ...result.status })
      },
    },
  ]
}

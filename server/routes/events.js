/**
 * SSE 增量事件流路由（GET /api/events）。
 */

import { PROTOCOL_VERSION, ROUTES } from '../../shared/contract.js'
import { methodNotAllowed } from '../http.js'

export function createEventsRoutes({ eventBus, workspaceManager = null } = {}) {
  return [
    {
      name: 'events',
      path: ROUTES.events.path,
      method: ROUTES.events.method,
      handler(req, res) {
        if (req.method !== 'GET') return methodNotAllowed(res, 'GET')
        eventBus.subscribe(req, res, {
          protocolVersion: PROTOCOL_VERSION,
          workspace: workspaceManager?.current?.() ?? '',
        })
      },
    },
  ]
}

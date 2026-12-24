/**
 * 本地受限遥测中继路由：`POST /api/telemetry-event`。
 *
 * 仅供本机前端（新手引导 / 反馈打开）与 Electron 主进程（更新检查结果）
 * 复用 `server/telemetry.js` 的单一隐私门禁（开关、环境隔离、脱敏与 4 KiB 限制）。
 */

import { ROUTES } from '../../shared/contract.js'
import { readJsonBody, sendError, sendJson } from '../http.js'

const MAX_BODY_BYTES = 4096

export const ALLOWED_CLIENT_TELEMETRY_EVENTS = new Set([
  'update_check_result',
  'onboarding_shown',
  'onboarding_choice',
  'auth_modal_opened',
  'auth_modal_cancelled',
  'auth_check_result',
  'feedback_opened',
])

export function createTelemetryRoutes({ onTelemetry = null } = {}) {
  return [
    {
      name: 'telemetry-event',
      path: ROUTES.telemetryEvent.path,
      method: ROUTES.telemetryEvent.method,
      async handler(req, res) {
        let body
        try {
          body = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES, strictObject: true })
        } catch {
          return sendError(res, 400, 'invalid_request', '请求体必须是合法 JSON 对象')
        }
        const event = typeof body?.event === 'string' ? body.event.trim() : ''
        if (!ALLOWED_CLIENT_TELEMETRY_EVENTS.has(event)) {
          return sendError(res, 400, 'invalid_request', '不支持的遥测事件')
        }
        const props = body?.props && typeof body.props === 'object' && !Array.isArray(body.props)
          ? body.props
          : {}
        try {
          onTelemetry?.(event, props)
        } catch {}
        return sendJson(res, 200, { ok: true })
      },
    },
  ]
}

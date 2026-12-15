/**
 * 本地 Host 用户反馈路由：`POST /api/feedback`。
 *
 * 负责读取与校验请求体并委托 `submitFeedback()` 脱敏装配后转发至云端。
 */

import { ROUTES } from '../../shared/contract.js'
import { submitFeedback } from '../feedback.js'
import { readJsonBody, sendError, sendJson } from '../http.js'

const MAX_FEEDBACK_REQUEST_BYTES = 16 * 1024

export function createFeedbackRoutes({
  ctx = null,
  appConfig = null,
  config = {},
  settings = null,
  session = null,
  appVersion = '',
  log = null,
  endpoint = '',
  sender = null,
} = {}) {
  const getLang = () => appConfig?.publicSettingsView?.().ui?.lang ?? ''

  return [
    {
      name: 'feedback',
      path: ROUTES.feedback.path,
      method: ROUTES.feedback.method,
      async handler(req, res) {
        let body
        try {
          body = await readJsonBody(req, { maxBytes: MAX_FEEDBACK_REQUEST_BYTES, strictObject: true })
        } catch {
          return sendError(res, 400, 'invalid_request', '请求体必须是合法 JSON 对象')
        }

        const result = await submitFeedback(
          {
            ctx,
            appConfig,
            config,
            settings,
            session,
            appVersion,
            getLang,
            endpoint,
            sender,
            log,
          },
          body,
        )

        if (!result.ok) {
          return sendError(res, result.status || 400, result.code || 'feedback_rejected', result.message)
        }
        return sendJson(res, 200, result)
      },
    },
  ]
}

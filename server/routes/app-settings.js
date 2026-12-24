/**
 * 全局应用设置路由：读取脱敏视图 / 合并保存白名单字段。
 *
 * 协议（docs/MIGRATION_SPEC.md §2.4，前端按 `web/logic/appSettings.js` 消费）：
 *   GET  /api/app-settings → `{ ok: true, settings: { ui, onboarding, llm, update, worker, workspace, version } }`
 *   POST /api/app-settings  body 白名单 `{ ui?, onboarding?, llm?, clearLlmApiKey?, workspace?, update?, worker?, imageApi?, salad? }` → 同 GET
 *   `worker` 只接受 `{ endpointUrl?, token?, clearToken? }`，Token 落加密凭据，永不回传。
 *   `imageApi` 只接受 `{ vendor?, model?, baseUrl?, apiKey?, clearApiKey? }`，Key 按服务商落加密凭据。
 *
 * 安全约束：
 *  - LLM Key 永不回传原文，只回 `hasApiKey` / `apiKeySource`；
 *  - 日志只记字段名与结果，不记请求体原文；
 *  - 工作区字段（若用户显式提交）委托 WorkspaceManager，与 `/api/workspace` 同一套校验；
 *  - `update` 段（updateCheck / autoHotUpdate / updateSource / updateMirrorUrl）由 app-config 严格校验后落盘，
 *    保存成功后回调 `onUpdateChanged`，让服务端只读检查器立即按新源排期。
 */

import { ROUTES, TIMEOUTS } from '../../shared/contract.js'
import { readJsonBody, sendError, sendJson } from '../http.js'

/** 白名单字段（用于日志记录字段名；其余字段由归一化函数忽略）。 */
const KNOWN_FIELDS = ['ui', 'onboarding', 'llm', 'clearLlmApiKey', 'workspace', 'update', 'telemetry', 'experimental', 'autoWarmupAssets', 'worker', 'imageApi', 'salad', 'vast']

function fieldNamesOf(body) {
  return KNOWN_FIELDS.filter((name) => Object.hasOwn(body, name)).join(',')
}

/**
 * @param {{ appConfig?: object, workspaceManager?: object, session?: object,
 *           queue?: object, switcher?: { switchTo: (path: string) => Promise<object> },
 *           version?: string | null, log?: object,
 *           onUpdateChanged?: () => void,
 *           onTelemetry?: (event: string, props?: object) => void }} deps
 */
export function createAppSettingsRoutes({
  appConfig,
  workspaceManager,
  session,
  queue,
  switcher = null,
  version = null,
  log,
  onUpdateChanged = null,
  onImageApiChanged = null,
  onTelemetry = null,
} = {}) {
  if (!appConfig) return []

  function workspaceView() {
    const snapshot = workspaceManager?.snapshot?.() ?? { current: null, recent: [] }
    const busy = (() => {
      try {
        if (session?.isActive) return true
        const stats = queue?.queueStats?.() ?? null
        if (stats && (stats.running || (Number(stats.pending) || 0) > 0)) return true
      } catch {}
      return false
    })()
    return {
      current: snapshot.current ?? null,
      recent: Array.isArray(snapshot.recent) ? snapshot.recent : [],
      switchable: !busy,
    }
  }

  function view() {
    return {
      ...appConfig.publicSettingsView(),
      workspace: workspaceView(),
      version: typeof version === 'string' && version ? version : null,
    }
  }

  async function readSettings(req, res) {
    await appConfig.whenReady()
    sendJson(res, 200, { ok: true, settings: view() })
  }

  async function saveSettings(req, res) {
    let body
    try {
      body = await readJsonBody(req, { maxBytes: TIMEOUTS.bodyMaxBytes, strictObject: true })
    } catch (error) {
      log?.warn?.('应用设置请求体不是合法 JSON', error?.message ?? error)
      return sendError(res, 400, 'invalid_request', '请求体必须是合法 JSON 对象')
    }

    await appConfig.whenReady()

    // 工作区字段：可选，提交时等价于一次工作区切换（同一套忙碌 / 路径校验）。
    if (Object.hasOwn(body, 'workspace')) {
      if (!workspaceManager) {
        return sendError(res, 400, 'invalid_request', '当前不支持切换工作区')
      }
      const requested =
        typeof body.workspace === 'string'
          ? body.workspace
          : typeof body.workspace?.current === 'string'
            ? body.workspace.current
            : typeof body.workspace?.path === 'string'
              ? body.workspace.path
              : ''
      if (!requested.trim()) return sendError(res, 400, 'invalid_request', 'workspace 必须是绝对路径')
      if (!switcher) return sendError(res, 500, 'internal_error', '工作区切换服务未装配')
      const switched = await switcher.switchTo(requested)
      if (!switched?.ok) {
        return sendError(res, switched?.status ?? 500, switched?.code ?? 'internal_error', switched?.message || '工作区切换失败')
      }
    }

    // 私有 Worker 连接配置（M3.1）：地址与 Token 分仓存储，API 只回 tokenConfigured。
    if (Object.hasOwn(body, 'worker')) {
      const workerResult = await appConfig.saveWorkerSettings(body.worker)
      if (!workerResult.ok) {
        const code = workerResult.code === 'internal_error' ? 'internal_error' : 'invalid_request'
        const status = code === 'internal_error' ? 500 : 400
        log?.info?.(`app_settings_rejected code=${code} fields=worker`)
        return sendError(res, status, code, workerResult.message)
      }
    }

    // 商业生图 API（M3.5 Phase A）：服务商 / 模型 / 端点 / Key 分仓存储。
    if (Object.hasOwn(body, 'imageApi')) {
      const imageResult = await appConfig.saveImageApiSettings(body.imageApi)
      if (!imageResult.ok) {
        const code = imageResult.code === 'internal_error' ? 'internal_error' : 'invalid_request'
        const status = code === 'internal_error' ? 500 : 400
        log?.info?.(`app_settings_rejected code=${code} fields=imageApi`)
        return sendError(res, status, code, imageResult.message)
      }
    }

    // SaladCloud（M3.6）：org / project / 档位落全局配置，API Key 落独立加密凭据。
    if (Object.hasOwn(body, 'salad')) {
      const saladResult = await appConfig.saveSaladSettings(body.salad)
      if (!saladResult.ok) {
        const code = saladResult.code === 'internal_error' ? 'internal_error' : 'invalid_request'
        const status = code === 'internal_error' ? 500 : 400
        log?.info?.(`app_settings_rejected code=${code} fields=salad`)
        return sendError(res, status, code, saladResult.message)
      }
    }

    // Vast.ai（M3.7）：偏好 / 预算 / 使用方式落全局配置，API Key 落独立加密凭据。
    if (Object.hasOwn(body, 'vast')) {
      const vastResult = await appConfig.saveVastSettings(body.vast)
      if (!vastResult.ok) {
        const code = vastResult.code === 'internal_error' ? 'internal_error' : 'invalid_request'
        const status = code === 'internal_error' ? 500 : 400
        log?.info?.(`app_settings_rejected code=${code} fields=vast`)
        return sendError(res, status, code, vastResult.message)
      }
    }

    const patch = {}
    if (Object.hasOwn(body, 'ui')) patch.ui = body.ui
    if (Object.hasOwn(body, 'onboarding')) patch.onboarding = body.onboarding
    if (Object.hasOwn(body, 'llm')) patch.llm = body.llm
    if (Object.hasOwn(body, 'update')) patch.update = body.update
    if (Object.hasOwn(body, 'telemetry')) patch.telemetry = body.telemetry
    if (Object.hasOwn(body, 'experimental')) patch.experimental = body.experimental
    // 顶层 clearLlmApiKey 与 llm.clearLlmApiKey 等价。
    if (body.clearLlmApiKey === true) patch.clearLlmApiKey = true

    const result = await appConfig.saveSettings(patch)
    if (!result.ok) {
      const code = result.code === 'internal_error' ? 'internal_error' : 'invalid_request'
      const status = code === 'internal_error' ? 500 : 400
      log?.info?.(`app_settings_rejected code=${code} fields=${fieldNamesOf(body) || 'none'}`)
      return sendError(res, status, code, result.message)
    }
    if (Object.hasOwn(patch, 'update')) {
      // 只读检查器按新配置重新排期（源变更时旧缓存作废并立即检查）。
      try {
        onUpdateChanged?.()
      } catch (error) {
        log?.warn?.('应用更新配置后刷新检查器失败（忽略）', error?.message ?? error)
      }
    }
    const savedView = view()
    if (Object.hasOwn(body, 'worker') && savedView.worker?.endpointUrl) {
      onTelemetry?.('provider_configured', { provider: 'private-worker' })
    }
    if (Object.hasOwn(body, 'imageApi')) {
      const vendor = typeof body.imageApi?.vendor === 'string' ? body.imageApi.vendor : savedView.imageApi?.vendor || ''
      onImageApiChanged?.()
      if (savedView.imageApi?.hasApiKey === true) {
        onTelemetry?.('provider_configured', { provider: 'cloud-api', ...(vendor ? { vendor } : {}) })
      }
    }
    if (Object.hasOwn(body, 'salad') && savedView.salad?.org && savedView.salad?.hasApiKey === true) {
      onTelemetry?.('provider_configured', { provider: 'salad' })
    }
    if (Object.hasOwn(body, 'vast') && savedView.vast?.hasApiKey === true) {
      onTelemetry?.('provider_configured', { provider: 'vast' })
    }
    log?.info?.(`app_settings_saved fields=${fieldNamesOf(body) || 'none'}`)
    sendJson(res, 200, { ok: true, settings: savedView })
  }

  return [
    {
      name: 'app-settings',
      path: ROUTES.appSettings.path,
      method: [ROUTES.appSettings.method, ROUTES.appSettingsSave.method],
      handler(req, res) {
        if (req.method === ROUTES.appSettingsSave.method) return saveSettings(req, res)
        return readSettings(req, res)
      },
    },
  ]
}

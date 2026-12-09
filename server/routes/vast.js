/**
 * Vast.ai 主机选择器实时预览（只读）：`POST /api/vast/preview`。
 *
 * 入参 `{ apiKey?, presetId?, variantId?, workloadId?, preference?, maxHourlyBudget?,
 * sessionMode?, minReliability?, allow48GbUpgrade?, excludeCountries?, preferredCountries?, topK? }`。
 *
 * 只读：只调用 Vast `/api/v0/bundles/` 拉取在租库存并跑本地选机打分，不创建实例、不产生费用。
 * 失败仍返回 HTTP 200 + `ok:false`，便于设置抽屉直接展示空池反推预算或网络错误。
 */

import { ROUTES, TIMEOUTS, VAST } from '../../shared/contract.js'
import { readJsonBody, sendError, sendJson } from '../http.js'
import { previewVastHosts } from '../providers/vast-host-selector.js'

/**
 * @param {{ appConfig?: object, ctx?: object, log?: object, endpoint?: string }} [deps]
 */
export function createVastRoutes({ appConfig = null, ctx = null, log = null, endpoint = undefined } = {}) {
  return [
    {
      name: 'vast-preview',
      path: ROUTES.vastPreview.path,
      method: ROUTES.vastPreview.method,
      async handler(req, res) {
        let body
        try {
          body = await readJsonBody(req, { maxBytes: TIMEOUTS.bodyMaxBytes, strictObject: true })
        } catch (error) {
          log?.warn?.('Vast 预览请求体不是合法 JSON', error?.message ?? error)
          return sendError(res, 400, 'invalid_request', '请求体必须是合法 JSON 对象')
        }

        let apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
        if (apiKey.length > VAST.apiKeyMaxChars) {
          return sendError(res, 400, 'invalid_request', `apiKey 不能超过 ${VAST.apiKeyMaxChars} 字符`)
        }
        if (!apiKey) {
          const savedKey = appConfig?.getVastConfig?.()?.apiKey
          if (typeof savedKey === 'string' && savedKey.trim()) apiKey = savedKey.trim()
        }

        const preview = await previewVastHosts({
          apiKey,
          presetId: typeof body.presetId === 'string' ? body.presetId.trim() : '',
          variantId: typeof body.variantId === 'string' ? body.variantId.trim() : '',
          workloadId: typeof body.workloadId === 'string' ? body.workloadId.trim() : '',
          quantTier: typeof body.quantTier === 'string' ? body.quantTier.trim() : '',
          options: {
            preference: body.preference,
            maxHourlyBudget: body.maxHourlyBudget,
            sessionMode: body.sessionMode,
            minReliability: body.minReliability,
            allow48GbUpgrade: body.allow48GbUpgrade,
            preferDirectPort: body.preferDirectPort,
            verifiedOnly: body.verifiedOnly,
            excludeCountries: body.excludeCountries,
            preferredCountries: body.preferredCountries,
            blockedHostIds: body.blockedHostIds,
            blockedMachineIds: body.blockedMachineIds,
            preferredMachineId: body.preferredMachineId,
            topK: body.topK,
          },
          ctx,
          ...(endpoint ? { endpoint } : {}),
        })

        log?.info?.(
          `vast_preview workload=${preview.workload?.id ?? 'unknown'} ` +
            `tier=${preview.workload?.quantTier ?? '-'} ok=${preview.ok} ` +
            `matched=${preview.matchedCount ?? 0} pool=${preview.tier ?? 'none'} ` +
            `code=${preview.error?.code ?? preview.hint?.reason ?? 'none'}`,
        )
        sendJson(res, 200, { ok: preview.ok, preview })
      },
    },
  ]
}

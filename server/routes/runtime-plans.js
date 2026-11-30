import { ROUTES, TIMEOUTS, PROVIDER_IDS } from '../../shared/contract.js'
import { readJsonBody, sendError, sendJson } from '../http.js'
import { presetById } from '../presets.js'
import { previewHostRuntimePlan } from '../runtime-plans.js'

export function createRuntimePlanRoutes({ environment, getProvider, defaultPreset }) {
  return [{
    name: 'runtime-plan-preview', path: ROUTES.runtimePlanPreview.path, method: ROUTES.runtimePlanPreview.method,
    async handler(req, res) {
      let body
      try { body = await readJsonBody(req, { maxBytes: TIMEOUTS.bodyMaxBytes, strictObject: true }) }
      catch (error) { return sendError(res, 400, 'invalid_body', error.message) }
      const id = body.presetId ?? defaultPreset
      const model = presetById(id)
      if (model.id !== id || !model.runtimePlans) return sendError(res, 400, 'invalid_request', '未知或尚未维护执行方案的模型')
      const provider = body.provider ?? getProvider()
      if (!PROVIDER_IDS.includes(provider)) return sendError(res, 400, 'invalid_request', '未知算力来源')
      const facts = await environment.inspect(provider, model)
      const result = previewHostRuntimePlan(model, body, provider, facts)
      sendJson(res, 200, { ...result, observedAt: facts.observedAt ?? null })
    },
  }]
}

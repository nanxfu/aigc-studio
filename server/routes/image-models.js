import { ROUTES } from '../../shared/contract.js'
import { sendJson } from '../http.js'

export function createImageModelRoutes({ catalog, appConfig, statePayload }) {
  return [{
    name: 'image-models-refresh',
    path: ROUTES.imageModelsRefresh.path,
    method: ROUTES.imageModelsRefresh.method,
    async handler(_req, res) {
      await appConfig?.whenReady?.()
      await catalog.refresh({ force: true })
      sendJson(res, 200, { ok: true, presets: statePayload().presets })
    },
  }]
}

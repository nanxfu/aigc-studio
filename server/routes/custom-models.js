/**
 * 多源自定义底模管理路由（`/api/custom-models*`）。
 *
 * @module server/routes/custom-models
 */

import { ROUTES } from '../../shared/contract.js'
import { readJsonBody, sendError, sendJson } from '../http.js'
import { inspectCustomBaseModel } from '../local-gpu/model-reader.js'

function errorStatusOf(error) {
  if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 600) {
    return error.status
  }
  if (error?.code === 'not_found' || error?.code === 'model_file_missing') return 404
  if (error?.code === 'auth_required') return 401
  if (error?.code === 'api_rate_limited') return 429
  return 400
}

function errorCodeOf(error) {
  const known = new Set([
    'invalid_request',
    'invalid_body',
    'invalid_model_type',
    'unsupported_architecture',
    'unsafe_model_format',
    'model_scan_failed',
    'model_file_missing',
    'sha256_mismatch',
    'auth_required',
    'api_rate_limited',
    'insufficient_disk',
    'not_found',
  ])
  return known.has(error?.code) ? error.code : 'invalid_request'
}

export function createCustomModelsRoutes({
  customModels,
  getHfToken = () => '',
  getCivitaiApiKey = () => '',
  onChanged = null,
  log = null,
} = {}) {
  return [
    {
      name: 'custom-models',
      path: ROUTES.customModelsList.path,
      method: [ROUTES.customModelsList.method, ROUTES.customModelsSave.method],
      async handler(req, res) {
        if (req.method === ROUTES.customModelsList.method) {
          if (!customModels) return sendJson(res, 200, { ok: true, models: [] })
          return sendJson(res, 200, { ok: true, models: customModels.list() })
        }
        if (!customModels) {
          return sendError(res, 404, 'invalid_request', '当前运行模式不支持自定义模型管理')
        }
        let body
        try {
          body = await readJsonBody(req, { maxBytes: 32 * 1024, strictObject: true })
        } catch (error) {
          return sendError(res, 400, 'invalid_body', error.message)
        }
        try {
          const card = await customModels.save(body?.card ?? body)
          onChanged?.()
          return sendJson(res, 200, { ok: true, model: card, models: customModels.list() })
        } catch (error) {
          return sendError(res, errorStatusOf(error), errorCodeOf(error), error?.message || '保存自定义模型失败')
        }
      },
    },
    {
      name: 'custom-models-inspect',
      path: ROUTES.customModelsInspect.path,
      method: ROUTES.customModelsInspect.method,
      async handler(req, res) {
        let body
        try {
          body = await readJsonBody(req, { maxBytes: 16 * 1024, strictObject: true })
        } catch (error) {
          return sendError(res, 400, 'invalid_body', error.message)
        }
        try {
          const inspected = await inspectCustomBaseModel(
            { url: body?.url, path: body?.path },
            {
              hfToken: String(getHfToken?.() || '').trim(),
              civitaiApiKey: String(getCivitaiApiKey?.() || '').trim(),
            },
          )
          return sendJson(res, 200, { ok: true, inspected })
        } catch (error) {
          return sendError(res, errorStatusOf(error), errorCodeOf(error), error?.message || '解析自定义模型失败')
        }
      },
    },
    {
      name: 'custom-models-delete',
      path: ROUTES.customModelsDelete.path,
      method: ROUTES.customModelsDelete.method,
      async handler(req, res) {
        if (!customModels) {
          return sendError(res, 404, 'invalid_request', '当前运行模式不支持自定义模型管理')
        }
        let body
        try {
          body = await readJsonBody(req, { maxBytes: 4096, strictObject: true })
        } catch (error) {
          return sendError(res, 400, 'invalid_body', error.message)
        }
        const id = String(body?.id || body?.presetId || '').trim()
        if (!id) return sendError(res, 400, 'invalid_request', '缺少自定义模型 id')
        try {
          const result = await customModels.remove(id, { deleteFiles: body?.deleteFiles === true })
          onChanged?.()
          return sendJson(res, 200, { ...result, models: customModels.list() })
        } catch (error) {
          return sendError(res, errorStatusOf(error), errorCodeOf(error), error?.message || '删除自定义模型失败')
        }
      },
    },
    {
      name: 'custom-models-download',
      path: ROUTES.customModelsDownload.path,
      method: ROUTES.customModelsDownload.method,
      async handler(req, res) {
        if (!customModels) {
          return sendError(res, 404, 'invalid_request', '当前运行模式不支持自定义模型下载')
        }
        let body
        try {
          body = await readJsonBody(req, { maxBytes: 4096, strictObject: true })
        } catch (error) {
          return sendError(res, 400, 'invalid_body', error.message)
        }
        const id = String(body?.id || body?.presetId || '').trim()
        if (!id) return sendError(res, 400, 'invalid_request', '缺少自定义模型 id')
        const target = customModels.get(id)
        if (!target) return sendError(res, 404, 'not_found', '未找到对应的自定义模型')
        // 异步启动下载并立即返回当前队列态，前端通过轮询获取进度与失败详情
        void customModels.downloadModel(id).catch((error) => {
          log?.warn?.(`custom_model_download_failed id=${id} message=${error?.message ?? error}`)
        }).finally(() => {
          onChanged?.()
        })
        return sendJson(res, 200, { ok: true, model: customModels.publicCardOf(target), models: customModels.list() })
      },
    },
    {
      name: 'custom-models-download-cancel',
      path: ROUTES.customModelsDownloadCancel.path,
      method: ROUTES.customModelsDownloadCancel.method,
      async handler(req, res) {
        if (!customModels) {
          return sendError(res, 404, 'invalid_request', '当前运行模式不支持自定义模型下载')
        }
        let body = {}
        try {
          body = await readJsonBody(req, { maxBytes: 2048, strictObject: true })
        } catch {}
        const id = String(body?.id || body?.presetId || '').trim()
        customModels.cancelDownload(id)
        return sendJson(res, 200, { ok: true, models: customModels.list() })
      },
    },
  ]
}

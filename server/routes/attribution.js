/**
 * 成图归因热力图与生效度复盘路由（M5）：
 *  - `GET /api/outputs/attribution?path=`：读取 `<stem>.attr.json.gz` 热力图 sidecar；
 *  - `POST /api/outputs/evaluate`：触发按需成图后复盘（VLM 验真 + 白盒因果 2×2 诊断）。
 *
 * `vlm` 由装配层注入：只有权重、mmproj 与 llama.cpp 运行时就绪时它才会真正拉起服务；
 * 未就绪时路由必须如实报告 `vlmAvailable: false`，让前端展示下载引导而不是给出低准确率误报。
 */

import { ROUTES } from '../../shared/contract.js'
import { sendError, sendJson } from '../http.js'
import { resolveOutputPath } from '../paths.js'
import { evaluatePostGeneration, readAttributionSidecar } from '../prompt-engine/post-eval.js'
import { parseQuery, readBodyOr } from '../route-kit.js'

export function createAttributionRoutes({ ctx, log, modelsDir, vlm, causal } = {}) {
  return [
    {
      name: 'output-attribution',
      path: ROUTES.outputAttribution.path,
      method: ROUTES.outputAttribution.method,
      async handler(req, res) {
        const query = parseQuery(req, log)
        const relPath = query.get('path') ?? ''
        if (!relPath) {
          sendError(res, 400, 'invalid_body', '缺少 path')
          return
        }
        const found = await resolveOutputPath(ctx, relPath).catch(() => null)
        if (!found) {
          sendError(res, 404, 'not_found', '成品图不存在')
          return
        }
        const sidecar = await readAttributionSidecar(found.absolute)
        // `isAvailable()` 才反映权重是否真的下载就绪；函数本身总是存在。
        const vlmAvailable =
          typeof vlm?.isAvailable === 'function'
            ? Boolean(await vlm.isAvailable().catch(() => false))
            : typeof vlm === 'function'
        sendJson(res, 200, {
          ok: true,
          available: Boolean(sidecar),
          attribution: sidecar,
          // 前端据此在「白盒热力图」与「VLM 复盘」两条能力间选择引导文案；只报布尔，不暴露路径。
          vlmAvailable,
        })
      },
    },
    {
      name: 'output-evaluate',
      path: ROUTES.outputEvaluate.path,
      method: ROUTES.outputEvaluate.method,
      async handler(req, res) {
        const body = await readBodyOr(req, {}, log)
        const relPath = typeof body?.path === 'string' ? body.path.trim() : ''
        if (!relPath) {
          sendError(res, 400, 'invalid_body', '缺少 path')
          return
        }
        const found = await resolveOutputPath(ctx, relPath).catch(() => null)
        if (!found) {
          sendError(res, 404, 'not_found', '成品图不存在')
          return
        }
        const prompt = typeof body?.prompt === 'string' ? body.prompt.slice(0, 16000) : ''
        const imagePath = found.absolute
        const result = await evaluatePostGeneration({
          imagePath,
          prompt,
          family: typeof body?.family === 'string' ? body.family : '',
          presetId: typeof body?.presetId === 'string' ? body.presetId : '',
          modelsDir,
          vlmScorer: typeof vlm === 'function' ? (input) => vlm(input) : null,
          causalScorer: typeof causal === 'function' ? (input) => causal({ ...input, imagePath }) : null,
        })
        sendJson(res, 200, { ok: true, ...result })
      },
    },
  ]
}

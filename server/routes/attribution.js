/**
 * 成图白盒归因热力图与生效度复盘路由：
 *  - `GET /api/outputs/attribution?path=`：读取 `<stem>.attr.json.gz` 热力图 sidecar；
 *  - `POST /api/outputs/evaluate`：触发按需成图后白盒归因复盘（热力图峰值 / IoU 串色 + 因果差分 Δε）。
 */

import { ROUTES } from '../../shared/contract.js'
import { sendError, sendJson } from '../http.js'
import { resolveOutputPath } from '../paths.js'
import { evaluatePostGeneration, readAttributionSidecar } from '../prompt-engine/post-eval.js'
import { parseQuery, readBodyOr } from '../route-kit.js'

export function createAttributionRoutes({ ctx, log, modelsDir, causal } = {}) {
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
        sendJson(res, 200, {
          ok: true,
          available: Boolean(sidecar),
          attribution: sidecar,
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
        // `req` 的 'close' 在请求体读完后就会触发，不能当断线信号；响应流关闭且尚未
        // 正常结束时，才是客户端真的走了。取消要传到打分器，才能停掉后续探针步。
        const controller = new AbortController()
        const onClientGone = () => {
          if (!res.writableEnded) controller.abort(new Error('client_closed'))
        }
        req.once('aborted', onClientGone)
        res.once('close', onClientGone)
        try {
          const result = await evaluatePostGeneration({
            imagePath,
            prompt,
            family: typeof body?.family === 'string' ? body.family : '',
            presetId: typeof body?.presetId === 'string' ? body.presetId : '',
            modelsDir,
            force: body?.force === true,
            signal: controller.signal,
            causalScorer:
              typeof causal === 'function'
                ? (input) => causal({ ...input, imagePath })
                : null,
          })
          if (controller.signal.aborted || res.writableEnded) return
          sendJson(res, 200, { ok: true, ...result })
        } finally {
          req.off('aborted', onClientGone)
          res.off('close', onClientGone)
        }
      },
    },
  ]
}

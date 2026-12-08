/**
 * M3 成图归因热力图与黑盒细粒度复盘路由：
 *  - `GET /api/outputs/attribution?path=`：读取 `<stem>.attr.json.gz` 热力图 sidecar；
 *  - `POST /api/outputs/evaluate`：触发按需成图后生效度复盘与交叉根因诊断。
 */

import { ROUTES } from '../../shared/contract.js'
import { sendError, sendJson } from '../http.js'
import { resolveOutputPath } from '../paths.js'
import { evaluatePostGeneration, readAttributionSidecar } from '../prompt-engine/post-eval.js'
import { parseQuery, readBodyOr } from '../route-kit.js'

export function createAttributionRoutes({ ctx, log, modelsDir, localScorer } = {}) {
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
        // `createFgClipScorer()` 总是返回函数；必须询问 `isAvailable()` 才能反映
        // 1.5 GB 权重是否真的已下载就绪，否则前端会误以为黑盒复盘随时可用。
        const localScorerAvailable =
          typeof localScorer?.isAvailable === 'function'
            ? Boolean(await localScorer.isAvailable().catch(() => false))
            : typeof localScorer === 'function'
        sendJson(res, 200, {
          ok: true,
          available: Boolean(sidecar),
          attribution: sidecar,
          // 前端用这个字段决定「白盒热力图」与「黑盒复盘」两种能力的引导文案；
          // 只报布尔，不暴露模型路径。
          localScorerAvailable,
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
        const result = await evaluatePostGeneration({
          imagePath: found.absolute,
          prompt: typeof body?.prompt === 'string' ? body.prompt.slice(0, 16000) : '',
          family: typeof body?.family === 'string' ? body.family : '',
          presetId: typeof body?.presetId === 'string' ? body.presetId : '',
          modelsDir,
          localScorer,
        })
        sendJson(res, 200, { ok: true, ...result })
      },
    },
  ]
}

/**
 * 出图任务相关路由：提交、单任务查询、取消、任务列表、历史扫描。
 *
 * 路径与方法取自 `shared/contract.js` 的 ROUTES（唯一来源）。
 */

import { ERROR_CODES, JOB_CANCEL, LIMITS, MESH3D, TIMEOUTS, ROUTES } from '../../shared/contract.js'
import { readJsonBody, sendError, sendJson } from '../http.js'
import { scanHistory, scanHistoryTree } from '../output.js'
import { parseQuery, toInt } from '../route-kit.js'
import { saveMesh3dPreview } from '../mesh3d-preview.js'
import { optimizeMesh3dWork } from '../mesh3d-optimize.js'

/**
 * 出图请求体上限：图生图参考图与局部重绘蒙版都以 base64 上传，体积约为原始字节的 4/3，
 * 因此放宽到「（参考图上限 + 蒙版上限）× 4/3 + 文本参数余量」，其余路由仍用契约默认的 256 KiB。
 * 两项必须一起算：只按参考图推导时，「参考图顶格 + 蒙版」的合法请求会在路由层就被
 * `invalid_body` 拒掉，根本到不了 validator 的体积预检。
 */
const GENERATE_BODY_MAX_BYTES = Math.max(
  TIMEOUTS.bodyMaxBytes,
  Math.ceil(((LIMITS.reference.maxBytes + LIMITS.mask.maxBytes) * 4) / 3) + 64 * 1024,
  // 已有网格贴 PBR（tool=mesh3d-paint）会把 48 MB 的 GLB 以 base64 一起上传：
  // base64 膨胀 4/3，再给源图与参数留余量。只放行这一条路由，其余仍按上面的公式。
  Math.ceil((MESH3D.paint.maxMeshBytes * 4) / 3) + 2 * 1024 * 1024,
)

/**
 * 后处理错误码 → HTTP 状态：与 `shared/contract.js` 的 `ERROR_CODES[code].status` 同源。
 * 契约里没有登记 status 的码（`mesh3d_invalid` 归为无状态码的宿主错误）按 500 兜底。
 */
function mesh3dOptimizeStatus(code) {
  return ERROR_CODES[code]?.status ?? 500
}

/**
 * @param {{ ctx: object, queue: object, log: object }} deps
 */
export function createJobRoutes({ ctx, queue, log, eventBus = null }) {
  function operation(run, { batch = false, retry = false } = {}) {
    return async (req, res) => {
      let body
      try { body = await readJsonBody(req, { maxBytes: batch ? GENERATE_BODY_MAX_BYTES : TIMEOUTS.bodyMaxBytes, strictObject: true }) }
      catch (error) { return sendError(res, 400, 'invalid_body', String(error.message)) }
      const result = await run(body, { source: req.headers?.['x-aigc-client'] === 'mcp' ? 'mcp' : 'studio' })
      if (!result.ok) return sendError(res, result.code === 'not_found' ? 404 : 400, result.code, result.message)
      eventBus?.emit('job.updated', { jobId: String(result.job?.id ?? body?.id ?? ''), status: result.job?.status ?? 'updated' })
      sendJson(res, 200, retry ? result.job : result)
    }
  }
  return [
    { name: 'queue-control', path: ROUTES.queueControl.path, method: ROUTES.queueControl.method, handler: operation(body => queue.control(body)) },
    { name: 'job-reorder', path: ROUTES.jobReorder.path, method: ROUTES.jobReorder.method, handler: operation(body => queue.reorder(body)) },
    { name: 'job-retry', path: ROUTES.jobRetry.path, method: ROUTES.jobRetry.method, handler: operation((body, meta) => queue.retryPrepared(body.id, body, meta), { retry: true }) },
    { name: 'queue-recovery', path: ROUTES.queueRecovery.path, method: ROUTES.queueRecovery.method, handler: operation(body => queue.recovery(body)) },
    { name: 'jobs-batch', path: ROUTES.jobsBatch.path, method: ROUTES.jobsBatch.method, handler: operation((body, meta) => queue.submitBatch(body, meta), { batch: true }) },
    { name: 'job-group-action', path: ROUTES.jobGroupAction.path, method: ROUTES.jobGroupAction.method, handler: operation(body => queue.groupAction(body)) },
    {
      name: 'mesh3d-preview', path: ROUTES.mesh3dPreview.path, method: ROUTES.mesh3dPreview.method,
      async handler(req, res) {
        let body
        try { body = await readJsonBody(req, { maxBytes: 2 * 1024 * 1024, strictObject: true }) }
        catch (error) { return sendError(res, 400, 'invalid_body', String(error.message)) }
        const result = await saveMesh3dPreview(ctx, body)
        if (!result.ok) return sendError(res, 400, 'invalid_request', result.message)
        sendJson(res, 200, result)
      },
    },
    {
      // 3D 游戏引擎交付后处理（Phase 1.3）：纯 CPU 清理 + 减面 + 底面归零，产出派生作品。
      // 只收标量参数与源作品路径：不接二进制，GB 级模型始终在对内路径上读，不过 HTTP。
      name: 'mesh3d-optimize', path: ROUTES.mesh3dOptimize.path, method: ROUTES.mesh3dOptimize.method,
      async handler(req, res) {
        let body
        try { body = await readJsonBody(req, { maxBytes: TIMEOUTS.bodyMaxBytes, strictObject: true }) }
        catch (error) { return sendError(res, 400, 'invalid_body', String(error.message)) }
        const result = await optimizeMesh3dWork(ctx, body)
        if (!result.ok) {
          log?.warn?.(`mesh3d_optimize_failed code=${result.code} message=${String(result.message).slice(0, 300)}`)
          return sendError(res, mesh3dOptimizeStatus(result.code), result.code, result.message)
        }
        sendJson(res, 200, { ok: true, entry: result.entry, report: result.report })
      },
    },
    {
      name: 'generate',
      path: ROUTES.generate.path,
      method: ROUTES.generate.method,
      async handler(req, res) {
        // 出图主路径：坏 JSON 必须明确报 400，不像其余路由那样用兜底值继续。
        let body
        try {
          body = await readJsonBody(req, GENERATE_BODY_MAX_BYTES)
        } catch (error) {
          return sendError(res, 400, 'invalid_body', String(error?.message ?? error))
        }
        const source = req.headers?.['x-aigc-client'] === 'mcp' ? 'mcp' : 'studio'
        const result = await (queue.submitPrepared ? queue.submitPrepared(body, { source }) : queue.submit(body, { source }))
        if (!result.ok) return sendError(res, 400, result.code, result.message)
        const waitSeconds = Number(body.waitSeconds) || 0
        const job = waitSeconds > 0 ? await queue.waitFor(result.job.id, waitSeconds) : result.job
        eventBus?.emit('job.updated', { jobId: String(job?.id ?? ''), status: job?.status ?? 'queued' })
        sendJson(res, 200, job)
      },
    },
    {
      name: 'job',
      path: ROUTES.job.path,
      method: ROUTES.job.method,
      handler(req, res) {
        const id = parseQuery(req, log).get('id') ?? ''
        const job = queue.get(id)
        if (!job) return sendError(res, 404, 'not_found', '任务不存在')
        sendJson(res, 200, job)
      },
    },
    {
      // 取消任务：queued / waiting-session 立即出队失效，running 合作式停止。
      // 取消语义（disposition 取值域）由契约 JOB_CANCEL 定义，这里只做透传与校验。
      name: 'job-cancel',
      path: ROUTES.jobCancel.path,
      method: ROUTES.jobCancel.method,
      async handler(req, res) {
        // 与 /generate 一致：坏 JSON 明确报 400 invalid_body，不静默当成缺失参数。
        let body
        try {
          body = await readJsonBody(req)
        } catch (error) {
          return sendError(res, 400, 'invalid_body', String(error?.message ?? error))
        }
        const id = typeof body?.id === 'string' ? body.id.trim() : ''
        const result = queue.cancel(id)
        if (!result.ok) return sendError(res, 404, result.code, '任务不存在')
        // disposition 不在契约取值域内说明队列实现漂移；按 internal_error 报出，不新增错误码。
        if (!JOB_CANCEL.dispositions.includes(result.disposition)) {
          return sendError(res, 500, 'internal_error', '取消结果缺少 disposition')
        }
        eventBus?.emit('job.updated', { jobId: String(result.job?.id ?? id), status: result.job?.status ?? 'cancelled' })
        sendJson(res, 200, { ok: true, job: result.job, disposition: result.disposition })
      },
    },
    {
      name: 'jobs',
      path: ROUTES.jobs.path,
      method: ROUTES.jobs.method,
      handler(req, res) {
        const limit = toInt(parseQuery(req, log).get('limit'), LIMITS.jobs.defaultLimit, 1, LIMITS.jobs.maxLimit)
        sendJson(res, 200, { jobs: queue.list(limit), queue: queue.queueStats() })
      },
    },
    {
      name: 'history',
      path: ROUTES.history.path,
      method: ROUTES.history.method,
      async handler(req, res) {
        const query = parseQuery(req, log)
        const limit = toInt(query.get('limit'), LIMITS.history.defaultLimit, 1, LIMITS.history.maxLimit)
        // offset 是非负整数；非法（非数字/负数）一律按 0 处理。
        const offset = toInt(query.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER)
        const page = await scanHistory(ctx, { limit, offset })
        // items 保持数组（旧客户端只读 items，向后兼容）；limit/offset/hasMore 供分页客户端使用。
        sendJson(res, 200, { items: page.items, limit, offset, hasMore: page.hasMore })
      },
    },
    {
      // 版本树：按根作品路径返回整棵派生树，跨 /history 分页。
      // root 是工作区相对图片路径（outputs/<目录>/<文件>）；空/越界一律 400 invalid_request。
      // 旧宿主没有该路由，客户端按 404 降级为「仅用已加载分页」并在版本面板提示不可用。
      name: 'history-tree',
      path: ROUTES.historyTree.path,
      method: ROUTES.historyTree.method,
      async handler(req, res) {
        const query = parseQuery(req, log)
        const requestedRoot = (query.get('root') ?? '').trim()
        if (!requestedRoot) return sendError(res, 400, 'invalid_request', 'root 不能为空')
        const limit = toInt(query.get('limit'), LIMITS.history.pageSize, 1, LIMITS.history.maxLimit)
        const tree = await scanHistoryTree(ctx, { root: requestedRoot, limit })
        if (!tree.ok) return sendError(res, 400, tree.code, tree.message)
        // 只回 root / items / hasMore：items 与 /history 同形，客户端可复用同一套解析。
        sendJson(res, 200, { root: tree.root, items: tree.items, hasMore: tree.hasMore })
      },
    },
  ]
}

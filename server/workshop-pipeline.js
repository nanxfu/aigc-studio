/**
 * 工坊批量流水线执行器（Phase 1.1）。
 *
 * 一条流水线 = 对每张图按顺序执行 `WORKSHOP_PIPELINE.presets[].steps`，前一阶段的产物作为
 * 后一阶段的输入。单图任一步失败只淘汰该图，不阻断同批其余图片。
 *
 * 为什么执行器在 Host 而不是只在客户端：
 *  - 内置创作助手（`server/tools.js`）与外部 MCP Server 都要能跑同一条流水线，
 *    两边各写一份「先跑这个再跑那个」的编排必然漂移；
 *  - 客户端只需要一张薄封装（`web/api/workshop.ts` 的 `runWorkshopPipeline`）来驱动进度条。
 *
 * 链式语义：
 *  - GPU 算子（cutout / pbr / depth / relight）走串行任务队列，只返回 `jobId`。
 *    要把它接到下一步，必须先等任务产出真实图片路径 —— Host 侧有 `queue.waitFor`，
 *    因此这里等任务完成后取 `output.images[0].path` 作为下一阶段的输入。
 *  - `vectorize` 是本机 WASM，产出 SVG 文本而不是新的 `outputs/` 作品，
 *    所以它必须是**最后一步**：后面没有可继续传递的路径。
 *  - 等待预算（`waitSeconds`）是整批共享的。预算用尽时停止推进后续图片，
 *    已提交的任务仍在后台继续，结果里会带 `jobId` 供调用方轮询。
 */

import { LIMITS, WORKSHOP_PIPELINE } from '../shared/contract.js'
import { submitWorkshopOp, vectorizeImage } from './workshop.js'
import { toInt } from './route-kit.js'

/** 流水线步骤工具 id → 队列算子名（来自 `shared/contract.js` 单源定义）。 */
const STEP_OP_OF_TOOL = WORKSHOP_PIPELINE.stepOpOfTool

/** 该步骤是否是 GPU 算子（`vectorize` 是本机 WASM，不在其中）。 */
const GPU_OPS = new Set(Object.keys(STEP_OP_OF_TOOL))

/**
 * 校验流水线形状：步数、算子取值、终止步约束。
 *
 * @param {object} preset 契约里的预设对象
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
export function validatePipelinePreset(preset) {
  if (!preset || !Array.isArray(preset.steps) || preset.steps.length === 0) {
    return { ok: false, message: '流水线预设未定义任何步骤' }
  }
  if (preset.steps.length > WORKSHOP_PIPELINE.maxSteps) {
    return { ok: false, message: `流水线最多 ${WORKSHOP_PIPELINE.maxSteps} 步，当前 ${preset.steps.length} 步` }
  }
  const unknown = preset.steps.find((step) => !GPU_OPS.has(step.op) && step.op !== 'vectorize')
  if (unknown) return { ok: false, message: `流水线包含未知算子 ${unknown.op}` }
  const vectorizeIndex = preset.steps.findIndex((step) => step.op === 'vectorize')
  if (vectorizeIndex !== -1 && vectorizeIndex !== preset.steps.length - 1) {
    return { ok: false, message: 'vectorize 必须是流水线的最后一步（它产出 SVG 文本，不生成新的作品路径）' }
  }
  return { ok: true }
}

/** 朴素文本汇总：每张图一行结论，附带失败阶段与原因。 */
function summarize({ preset, results, deadlineHit }) {
  const lines = [`流水线「${preset.label?.zh || preset.id}」：${results.length} 张`]
  for (const item of results) {
    if (item.ok) {
      const produced = item.svg
        ? `SVG（${item.width}×${item.height}，${item.bytes} B）`
        : item.producedPath
          ? `${item.producedPath}`
          : `任务 ${item.jobId} 已提交`
      lines.push(`- ${item.path}：${produced}`)
    } else {
      lines.push(`- ${item.path}：失败于 ${item.stage}（${item.message}）`)
    }
  }
  if (deadlineHit) lines.push('（等待预算用尽，未完成的任务仍在后台继续，可用 jobId 轮询）')
  return lines.join('\n')
}

/**
 * 执行一条批量流水线。
 *
 * @param {object} ctx 宿主上下文
 * @param {{
 *   preset: object,
 *   paths: string[],
 *   execution?: 'local'|'cloud',
 *   waitSeconds?: number,
 *   queue: object,
 *   submitOp?: (ctx: object, body: object, queue: object) => Promise<{ ok: boolean, jobId?: string, message?: string }>,
 *   vectorizeOp?: (ctx: object, body: object) => Promise<object>,
 * }} options
 *   `submitOp` / `vectorizeOp` 可注入：离线测试用替身验证链式语义，
 *   生产路径缺省走真实的 `submitWorkshopOp` / `vectorizeImage`。
 * @returns {Promise<{ ok: boolean, text: string, data: object }>}
 */
export async function runPipeline(ctx, options = {}) {
  const preset = options.preset
  const shape = validatePipelinePreset(preset)
  if (!shape.ok) return { ok: false, text: shape.message, data: { error: shape.message } }

  const submitOp = options.submitOp ?? submitWorkshopOp
  const vectorizeOp = options.vectorizeOp ?? vectorizeImage

  const paths = [...new Set((Array.isArray(options.paths) ? options.paths : [])
    .map((item) => String(item ?? '').trim())
    .filter(Boolean))]
  if (paths.length === 0) return { ok: false, text: 'paths 不能为空', data: { error: 'paths 不能为空' } }
  if (paths.length > WORKSHOP_PIPELINE.maxImages) {
    const message = `单次流水线最多 ${WORKSHOP_PIPELINE.maxImages} 张作品（收到 ${paths.length} 张）`
    return { ok: false, text: message, data: { error: message } }
  }

  const waitSeconds = toInt(options.waitSeconds, LIMITS.waitSeconds.default, LIMITS.waitSeconds.min, LIMITS.waitSeconds.max)
  const deadline = Date.now() + waitSeconds * 1000
  const results = []
  let deadlineHit = false

  for (const imagePath of paths) {
    if (deadlineHit) break
    let currentPath = imagePath
    const jobIds = []
    let record = null

    for (const step of preset.steps) {
      if (step.op === 'vectorize') {
        const vectorized = await vectorizeOp(ctx, { path: currentPath })
        record = vectorized.ok
          ? {
              path: imagePath,
              ok: true,
              stage: 'vectorize',
              svg: vectorized.svg,
              width: vectorized.width,
              height: vectorized.height,
              bytes: vectorized.bytes,
              jobIds,
            }
          : { path: imagePath, ok: false, stage: 'vectorize', message: vectorized.message, jobIds }
        break
      }

      const body = { op: STEP_OP_OF_TOOL[step.op], path: currentPath }
      if (options.execution === 'local' || options.execution === 'cloud') body.execution = options.execution
      const submitted = await submitOp(ctx, body, options.queue)
      if (!submitted.ok) {
        record = { path: imagePath, ok: false, stage: step.op, message: submitted.message, jobIds }
        break
      }
      jobIds.push(submitted.jobId)

      // 需要接下一步（或需要汇报产物路径）时等任务完成；预算不够就停在这里，
      // 已经提交的任务照常跑完，调用方可用 jobId 轮询。
      const remainMs = deadline - Date.now()
      if (remainMs <= 0) {
        deadlineHit = true
        record = {
          path: imagePath,
          ok: false,
          stage: step.op,
          message: `任务 ${submitted.jobId} 未在等待预算内产出图片`,
          jobId: submitted.jobId,
          jobIds,
          pending: true,
        }
        break
      }
      const remainSec = Math.max(1, Math.ceil(remainMs / 1000))
      const job = typeof options.queue?.waitFor === 'function'
        ? await options.queue.waitFor(submitted.jobId, remainSec)
        : null
      const produced = job?.output?.images?.[0]?.path
      if (job?.status === 'failed' || job?.status === 'cancelled') {
        record = {
          path: imagePath,
          ok: false,
          stage: step.op,
          message: job?.error?.message || `任务 ${submitted.jobId} ${job.status}`,
          jobId: submitted.jobId,
          jobIds,
        }
        break
      }
      if (!produced) {
        // 预算用尽（任务仍在跑）或任务没有产物：都不能把不存在的路径交给下一步。
        deadlineHit = true
        record = {
          path: imagePath,
          ok: false,
          stage: step.op,
          message: `任务 ${submitted.jobId} 未在等待预算内产出图片`,
          jobId: submitted.jobId,
          jobIds,
        }
        break
      }
      currentPath = produced
      record = { path: imagePath, ok: true, stage: step.op, jobId: submitted.jobId, jobIds, producedPath: produced }
    }

    results.push(record ?? { path: imagePath, ok: false, stage: 'init', message: '流水线没有可执行步骤', jobIds })
  }

  // 预算用尽提前收尾时，把尚未处理的图片记成「未开始」，避免结果看起来像全部成功。
  for (const imagePath of paths.slice(results.length)) {
    results.push({ path: imagePath, ok: false, stage: 'skipped', message: '等待预算用尽，未开始处理', jobIds: [] })
  }

  const succeeded = results.filter((item) => item.ok)
  return {
    ok: true,
    text: summarize({ preset, results, deadlineHit }),
    data: {
      presetId: preset.id,
      total: results.length,
      succeeded: succeeded.length,
      failed: results.length - succeeded.length,
      deadlineHit,
      results,
    },
  }
}

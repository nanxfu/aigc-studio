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

import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, extname } from 'node:path'

import { LIMITS, UPSCALE, WORKSHOP_PIPELINE } from '../shared/contract.js'
import { parseImageHeader } from './image-meta.js'
import { resolveOutputPath, resolveWorkspaceWritePath } from './paths.js'
import { submitWorkshopOp, vectorizeImage } from './workshop.js'
import { toInt } from './route-kit.js'

/** 流水线步骤工具 id → 队列算子名（来自 `shared/contract.js` 单源定义）。 */
const STEP_OP_OF_TOOL = WORKSHOP_PIPELINE.stepOpOfTool

/** 该步骤是否是工坊 GPU 算子（`vectorize` 是本机 WASM，`upscale` 走通用超分通道）。 */
const GPU_OPS = new Set(Object.keys(STEP_OP_OF_TOOL))
const ALLOWED_OPS = new Set([...GPU_OPS, 'upscale', 'vectorize'])

/**
 * 校验流水线形状：步数、算子取值、终止步约束。
 *
 * @param {object} preset 契约里的预设对象或自定义步骤对象
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
export function validatePipelinePreset(preset) {
  if (!preset || !Array.isArray(preset.steps) || preset.steps.length === 0) {
    return { ok: false, message: '流水线预设未定义任何步骤' }
  }
  if (preset.steps.length > WORKSHOP_PIPELINE.maxSteps) {
    return { ok: false, message: `流水线最多 ${WORKSHOP_PIPELINE.maxSteps} 步，当前 ${preset.steps.length} 步` }
  }
  const unknown = preset.steps.find((step) => !step || !ALLOWED_OPS.has(step.op))
  if (unknown) return { ok: false, message: `流水线包含未知算子 ${unknown?.op ?? ''}` }
  const vectorizeIndex = preset.steps.findIndex((step) => step.op === 'vectorize')
  if (vectorizeIndex !== -1 && vectorizeIndex !== preset.steps.length - 1) {
    return { ok: false, message: 'vectorize 必须是流水线的最后一步（它产出 SVG 文本，不生成新的作品路径）' }
  }
  return { ok: true }
}

/**
 * 解析并校验 `presetId` 或自定义 `steps`。
 *
 * @param {{ presetId?: string, steps?: Array<string|{ op: string }> }} args
 * @returns {{ ok: true, preset: object } | { ok: false, message: string }}
 */
export function resolvePipelinePlan(args = {}) {
  const presetId = typeof args.presetId === 'string' ? args.presetId.trim() : ''
  const hasSteps = Array.isArray(args.steps) && args.steps.length > 0
  if (presetId && hasSteps) {
    return { ok: false, message: 'presetId 与 steps 互斥，每次请二选一' }
  }
  if (presetId) {
    const preset = WORKSHOP_PIPELINE.presets.find((item) => item.id === presetId)
    if (!preset) {
      return {
        ok: false,
        message: `未知流水线预设 ${presetId}（可用：${WORKSHOP_PIPELINE.presets.map((p) => p.id).join(' / ')}）`,
      }
    }
    const shape = validatePipelinePreset(preset)
    return shape.ok ? { ok: true, preset } : shape
  }
  if (hasSteps) {
    const steps = args.steps.map((raw) => {
      const op = typeof raw === 'string' ? raw.trim() : (typeof raw?.op === 'string' ? raw.op.trim() : '')
      return { op, needsInput: null }
    })
    const custom = {
      id: 'custom',
      label: { zh: steps.map((s) => s.op).join(' → '), en: steps.map((s) => s.op).join(' -> ') },
      steps,
    }
    const shape = validatePipelinePreset(custom)
    return shape.ok ? { ok: true, preset: custom } : shape
  }
  return { ok: false, message: '请提供 presetId 或 steps' }
}

/** 为批次内第 index 个（共 total 个）产物派生不冲突的工作区 saveTo 相对路径。 */
function numberedSaveTo(baseSaveTo, index, total, channel = '', defaultExtension = '') {
  const cleanChannel = typeof channel === 'string' && channel.trim() ? `-${channel.trim()}` : ''
  const rawExt = extname(baseSaveTo)
  const ext = rawExt || (defaultExtension ? `.${defaultExtension}` : '')
  if (total <= 1 && !cleanChannel) return rawExt ? baseSaveTo : `${baseSaveTo}${ext}`
  const stem = rawExt ? baseSaveTo.slice(0, -rawExt.length) : baseSaveTo
  const seq = total > 1 ? `-${String(index + 1).padStart(2, '0')}` : ''
  return `${stem}${seq}${cleanChannel}${ext}`
}

/** 默认的 upscale 提交实现：校验源图尺寸并按通用超分通道入队。 */
async function defaultUpscaleOp(ctx, { path: requested }, queue) {
  const source = await resolveOutputPath(ctx, requested)
  if (!source) return { ok: false, code: 'not_found', message: `源图不存在或不在 outputs/ 内（${requested}）` }
  let info = null
  try {
    info = parseImageHeader(await readFile(source.absolute))
  } catch {
    info = null
  }
  if (!info) return { ok: false, code: 'invalid_request', message: '源图不是可识别的 PNG / JPEG' }
  const longEdge = Math.max(info.width, info.height)
  if (longEdge > UPSCALE.maxInputEdge) {
    return { ok: false, code: 'invalid_request', message: `源图长边 ${longEdge}px 超过 ${UPSCALE.maxInputEdge}px 上限` }
  }
  const submitted = queue.submit({
    tool: 'upscale',
    prompt: '',
    width: info.width,
    height: info.height,
    reference: { path: source.relative },
    autoStart: true,
  })
  if (!submitted.ok) return { ok: false, code: submitted.code, message: submitted.message }
  return { ok: true, jobId: submitted.job.id }
}

/** 默认交付实现：把最终 SVG 文本或输出图片落盘到工作区内的 `saveTo` 路径。 */
async function defaultDeliverToWorkspace(ctx, { saveTo, defaultExtension, svg, sourcePath }) {
  const resolved = await resolveWorkspaceWritePath(ctx, saveTo, { defaultExtension })
  if (!resolved.ok) return { ok: false, message: resolved.message }
  await mkdir(dirname(resolved.absolute), { recursive: true })
  if (typeof svg === 'string') {
    await writeFile(resolved.absolute, svg, 'utf8')
    return { ok: true, relative: resolved.relative }
  }
  const src = await resolveOutputPath(ctx, sourcePath)
  if (!src?.absolute) return { ok: false, message: `找不到待交付产物：${sourcePath}` }
  await copyFile(src.absolute, resolved.absolute)
  return { ok: true, relative: resolved.relative }
}

/** 朴素文本汇总：每张图一行结论，附带失败阶段、原因与交付路径。 */
function summarize({ preset, results, deadlineHit }) {
  const lines = [`流水线「${preset.label?.zh || preset.id}」：${results.length} 张`]
  for (const item of results) {
    if (item.ok) {
      const produced = item.svg
        ? `SVG（${item.width}×${item.height}，${item.bytes} B）`
        : Array.isArray(item.producedPaths) && item.producedPaths.length > 1
          ? item.producedPaths.join('、')
          : item.producedPath
            ? `${item.producedPath}`
            : `任务 ${item.jobId} 已提交`
      const delivered = Array.isArray(item.deliveredPaths) && item.deliveredPaths.length > 0
        ? `（已交付：${item.deliveredPaths.join('、')}）`
        : item.deliveredPath
          ? `（已交付：${item.deliveredPath}）`
          : ''
      lines.push(`- ${item.path}：${produced}${delivered}`)
    } else {
      lines.push(`- ${item.path}：失败于 ${item.stage}（${item.message}）`)
    }
  }
  if (deadlineHit) lines.push('（等待预算用尽，未完成的任务仍在后台继续，可用 jobId 轮询）')
  return lines.join('\n')
}

/**
 * 执行一条批量流水线（支持从已有 `paths` 起步，或由 `generate` 生图后串联后处理并按需交付 `saveTo`）。
 *
 * @param {object} ctx 宿主上下文
 * @param {{
 *   preset: object,
 *   paths?: string[],
 *   generate?: object,
 *   execution?: 'local'|'cloud',
 *   saveTo?: string,
 *   waitSeconds?: number,
 *   queue: object,
 *   submitOp?: (ctx: object, body: object, queue: object) => Promise<{ ok: boolean, jobId?: string, message?: string }>,
 *   upscaleOp?: (ctx: object, body: object, queue: object) => Promise<{ ok: boolean, jobId?: string, message?: string }>,
 *   vectorizeOp?: (ctx: object, body: object) => Promise<object>,
 *   generateSources?: (ctx: object, generate: object, opts: { queue: object, deadline: number }) => Promise<object>,
 *   deliverToWorkspace?: (ctx: object, input: object) => Promise<{ ok: boolean, relative?: string, message?: string }>,
 * }} options
 * @returns {Promise<{ ok: boolean, text: string, data: object }>}
 */
export async function runPipeline(ctx, options = {}) {
  const preset = options.preset
  const shape = validatePipelinePreset(preset)
  if (!shape.ok) return { ok: false, text: shape.message, data: { error: shape.message } }

  const submitOp = options.submitOp ?? submitWorkshopOp
  const upscaleOp = options.upscaleOp ?? defaultUpscaleOp
  const vectorizeOp = options.vectorizeOp ?? vectorizeImage
  const deliverToWorkspace = options.deliverToWorkspace ?? defaultDeliverToWorkspace

  const hasGenerate = Boolean(options.generate && typeof options.generate === 'object' && !Array.isArray(options.generate))
  const rawPaths = [...new Set((Array.isArray(options.paths) ? options.paths : [])
    .map((item) => String(item ?? '').trim())
    .filter(Boolean))]

  if (hasGenerate && rawPaths.length > 0) {
    const message = 'paths 与 generate 互斥，每次只能传入其中一种起点'
    return { ok: false, text: message, data: { error: message } }
  }
  if (!hasGenerate && rawPaths.length === 0) {
    return { ok: false, text: 'paths 或 generate 必须提供其一', data: { error: 'paths 或 generate 必须提供其一' } }
  }
  if (rawPaths.length > WORKSHOP_PIPELINE.maxImages) {
    const message = `单次流水线最多 ${WORKSHOP_PIPELINE.maxImages} 张作品（收到 ${rawPaths.length} 张）`
    return { ok: false, text: message, data: { error: message } }
  }

  const saveTo = typeof options.saveTo === 'string' && options.saveTo.trim() ? options.saveTo.trim() : ''
  if (saveTo) {
    const defaultExtension = preset.steps.at(-1)?.op === 'vectorize' ? 'svg' : 'png'
    const saveCheck = await resolveWorkspaceWritePath(ctx, saveTo, { defaultExtension })
    if (!saveCheck.ok) return { ok: false, text: saveCheck.message, data: { error: saveCheck.message } }
  }

  const waitSeconds = toInt(options.waitSeconds, LIMITS.waitSeconds.default, LIMITS.waitSeconds.min, LIMITS.waitSeconds.max)
  const deadline = Date.now() + waitSeconds * 1000
  const results = []
  let deadlineHit = false
  let paths = rawPaths
  const generatedJobIds = []

  if (hasGenerate) {
    if (typeof options.generateSources !== 'function') {
      return { ok: false, text: '当前流水线未装配生图执行器', data: { error: 'generate_unsupported' } }
    }
    const gen = await options.generateSources(ctx, options.generate, { queue: options.queue, deadline })
    if (!gen?.ok) {
      return { ok: false, text: gen?.message || '生成起点提交失败', data: { error: gen?.message || '生成起点提交失败' } }
    }
    if (Array.isArray(gen.jobIds)) generatedJobIds.push(...gen.jobIds)
    if (Array.isArray(gen.failedRecords)) {
      for (const rec of gen.failedRecords) {
        results.push({
          path: rec.label || rec.path || '#generate',
          ok: false,
          stage: 'generate',
          message: rec.message || '生成失败',
          ...(rec.jobId ? { jobId: rec.jobId } : {}),
          jobIds: rec.jobId ? [rec.jobId] : [],
        })
      }
    }
    if (gen.deadlineHit) deadlineHit = true
    paths = Array.isArray(gen.paths) ? gen.paths : []
  }

  const processedResults = []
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

      let submitted
      if (step.op === 'upscale') {
        submitted = await upscaleOp(ctx, { path: currentPath }, options.queue)
      } else {
        const body = { op: STEP_OP_OF_TOOL[step.op], path: currentPath }
        if (options.execution === 'local' || options.execution === 'cloud') body.execution = options.execution
        submitted = await submitOp(ctx, body, options.queue)
      }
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
      const outputImages = Array.isArray(job?.output?.images) ? job.output.images : []
      const produced = outputImages[0]?.path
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
      const producedPaths = outputImages.map((img) => img?.path).filter(Boolean)
      record = {
        path: imagePath,
        ok: true,
        stage: step.op,
        jobId: submitted.jobId,
        jobIds,
        producedPath: produced,
        ...(producedPaths.length > 1 ? { producedPaths, outputImages } : {}),
      }
    }

    processedResults.push(record ?? { path: imagePath, ok: false, stage: 'init', message: '流水线没有可执行步骤', jobIds })
  }

  // 预算用尽提前收尾时，把尚未处理的图片记成「未开始」，避免结果看起来像全部成功。
  for (const imagePath of paths.slice(processedResults.length)) {
    processedResults.push({ path: imagePath, ok: false, stage: 'skipped', message: '等待预算用尽，未开始处理', jobIds: [] })
  }

  // 工作区交付（saveTo）：全部成功步骤完成后统一落盘，多图自动编号。
  if (saveTo) {
    const succeededProcessed = processedResults.filter((item) => item.ok)
    const totalSucceeded = succeededProcessed.length
    for (let idx = 0; idx < succeededProcessed.length; idx += 1) {
      const item = succeededProcessed[idx]
      if (typeof item.svg === 'string') {
        const targetRel = numberedSaveTo(saveTo, idx, totalSucceeded, '', 'svg')
        const saved = await deliverToWorkspace(ctx, { saveTo: targetRel, defaultExtension: 'svg', svg: item.svg })
        if (saved.ok) item.deliveredPath = saved.relative
      } else if (Array.isArray(item.outputImages) && item.outputImages.length > 1) {
        const deliveredPaths = []
        for (const img of item.outputImages) {
          if (!img?.path) continue
          const targetRel = numberedSaveTo(saveTo, idx, totalSucceeded, img.channel || '', 'png')
          const saved = await deliverToWorkspace(ctx, { saveTo: targetRel, defaultExtension: 'png', sourcePath: img.path })
          if (saved.ok) deliveredPaths.push(saved.relative)
        }
        if (deliveredPaths.length > 0) {
          item.deliveredPaths = deliveredPaths
          item.deliveredPath = deliveredPaths[0]
        }
      } else if (item.producedPath) {
        const targetRel = numberedSaveTo(saveTo, idx, totalSucceeded, '', 'png')
        const saved = await deliverToWorkspace(ctx, { saveTo: targetRel, defaultExtension: 'png', sourcePath: item.producedPath })
        if (saved.ok) item.deliveredPath = saved.relative
      }
    }
  }

  results.push(...processedResults)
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
      ...(generatedJobIds.length > 0 ? { generatedJobIds } : {}),
      results,
    },
  }
}

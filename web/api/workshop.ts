/**
 * 资产工坊（M4.2a / M4.2b）的 Host 接口访问层。
 *
 * 与 web/api/resources.js 同约定：只拼 URL / 方法 / 请求体，失败不抛异常；路径唯一来源是
 * shared/contract.js 的 ROUTES，这里不写路径字面量。
 */

import { LIMITS, WORKSHOP, WORKSHOP_PIPELINE } from '../../shared/contract.js'
import { type ApiFailure, apiUrl, request, resourceFetch, routePath } from '../api.ts'
import { fetchJob, missingRoute, optionalRoutePath } from './core.ts'

/** 从错误响应里提取 Host 的错误码，缺省按 HTTP 状态码兜底。 */
function failureOf(result: Partial<ApiFailure> | null | undefined): ApiFailure {
  const status = result && Number.isFinite(Number(result.status)) ? Number(result.status) : 0
  return {
    ok: false,
    status,
    code: (result && result.code) || (status ? `http_${status}` : 'network'),
    message: (result && result.message) || '',
  }
}

/** 保存工坊产物为复合资产作品：`POST /api/workshop/save`。 */
export async function saveWorkshopAsset(body: Record<string, unknown>) {
  const result = await request(routePath('workshopSave'), {
    method: 'POST',
    body: JSON.stringify(body && typeof body === 'object' ? body : {}),
  })
  if (!result.ok) return failureOf(result)
  const payload = result.data && typeof result.data === 'object' ? result.data : {}
  const entry = payload.entry && payload.entry.image ? payload.entry : null
  if (!entry) {
    return {
      ok: false as const,
      status: result.status,
      code: 'invalid_response',
      message: '保存响应缺少 entry',
    }
  }
  return { ok: true as const, status: result.status, entry }
}

/** SVG 矢量化：`POST /api/workshop/vectorize`，返回 `{ ok, svg, width, height, bytes }`。 */
export async function vectorizeWorkshopImage(body: Record<string, unknown>) {
  const result = await request(routePath('workshopVectorize'), {
    method: 'POST',
    body: JSON.stringify(body && typeof body === 'object' ? body : {}),
  })
  if (!result.ok) return failureOf(result)
  const payload = result.data && typeof result.data === 'object' ? result.data : {}
  const svg = typeof payload.svg === 'string' ? payload.svg : ''
  if (!svg) {
    return {
      ok: false as const,
      status: result.status,
      code: 'invalid_response',
      message: '矢量化响应缺少 svg',
    }
  }
  return {
    ok: true as const,
    status: result.status,
    svg,
    width: Number(payload.width) || 0,
    height: Number(payload.height) || 0,
    bytes: Number(payload.bytes) || svg.length,
  }
}

/** 提交 GPU 后处理算子（remove-bg / pbr）：`POST /api/workshop/op`，返回 `{ ok, jobId }`。 */
export async function submitWorkshopOp(body: Record<string, unknown>) {
  const result = await request(routePath('workshopOp'), {
    method: 'POST',
    body: JSON.stringify(body && typeof body === 'object' ? body : {}),
  })
  if (!result.ok) return failureOf(result)
  const payload = result.data && typeof result.data === 'object' ? result.data : {}
  const jobId = typeof payload.jobId === 'string' ? payload.jobId.trim() : ''
  if (!jobId) {
    return {
      ok: false as const,
      status: result.status,
      code: 'invalid_response',
      message: '任务响应缺少 jobId',
    }
  }
  return { ok: true as const, status: result.status, jobId }
}

/** L2 视觉感知：`POST /api/workshop/perceive`。 */
export async function perceiveWorkshopVision(
  pixels: { width: number; height: number; data: string } | null | undefined,
  options: { signal?: AbortSignal } = {},
) {
  if (
    !pixels ||
    Number(pixels.width) !== WORKSHOP.vision.imageSize ||
    Number(pixels.height) !== WORKSHOP.vision.imageSize ||
    typeof pixels.data !== 'string'
  ) {
    return {
      ok: false as const,
      status: 0,
      code: 'invalid_request',
      message: '视觉输入必须是 256×256 RGB base64',
    }
  }
  const result = await request(routePath('workshopPerceive'), {
    method: 'POST',
    signal: options.signal,
    body: JSON.stringify({ pixels }),
  })
  if (!result.ok) return failureOf(result)
  const payload = result.data && typeof result.data === 'object' ? result.data : {}
  const perception = payload.perception
  if (!perception || typeof perception !== 'object' || !WORKSHOP.scenes.includes(perception.scene)) {
    return {
      ok: false as const,
      status: result.status,
      code: 'invalid_response',
      message: '视觉感知响应缺少有效 perception',
    }
  }
  return { ok: true as const, status: result.status, perception }
}

/** 持久化一张作品的感知标签：`POST /api/workshop/tags`。 */
export async function saveWorkshopPerceptionTag(body: { path: string; tag: Record<string, unknown> }) {
  const result = await request(routePath('workshopTag'), {
    method: 'POST',
    body: JSON.stringify(body && typeof body === 'object' ? body : {}),
  })
  if (!result.ok) return failureOf(result)
  const payload = result.data && typeof result.data === 'object' ? result.data : {}
  return {
    ok: true as const,
    status: result.status,
    tag: payload.tag && typeof payload.tag === 'object' ? payload.tag : null,
    skipped: payload.skipped === true,
  }
}

/**
 * 3D 网格游戏级交付后处理（Phase 1.3）：`POST /api/mesh3d/optimize`。
 *
 * 纯 CPU 子进程处理，通常数秒返回；失败时返回 Host 已登记的错误码
 * （`invalid_request` / `invalid_path` / `mesh3d_invalid` / `mesh3d_optimize_failed`）。
 */
export async function optimizeMesh3dWork(body: Record<string, unknown>) {
  const path = optionalRoutePath('mesh3dOptimize')
  if (!path) return missingRoute('mesh3dOptimize')
  const result = await request(path, {
    method: 'POST',
    body: JSON.stringify(body && typeof body === 'object' ? body : {}),
  })
  if (!result.ok) return failureOf(result)
  const payload = result.data && typeof result.data === 'object' ? result.data : {}
  const entry = payload.entry && payload.entry.image ? payload.entry : null
  if (!entry) {
    return {
      ok: false as const,
      status: result.status,
      code: 'invalid_response',
      message: '优化响应缺少 entry',
    }
  }
  return {
    ok: true as const,
    status: result.status,
    entry,
    report: payload.report && typeof payload.report === 'object' ? payload.report : null,
  }
}

/** 导出 ZIP 的完整 URL：`GET /api/workshop/export?path=<作品目录或图片路径>`。 */
export function exportWorkZipUrl(path: string): string {
  const target = typeof path === 'string' ? path.trim() : ''
  return `${apiUrl(routePath('workshopExport'))}?path=${encodeURIComponent(target)}`
}

/** 从 content-disposition 里取文件名；没有时按作品路径兜底。 */
function zipNameFrom(disposition: string | null | undefined, path: string, stamp: string): string {
  const header = typeof disposition === 'string' ? disposition : ''
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header)
  if (encoded?.[1]) {
    try {
      return decodeURIComponent(encoded[1].trim().replace(/^"|"$/g, ''))
    } catch {
      // 非法百分号编码：继续按普通文件名解析。
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header)
  if (plain?.[1]) return plain[1].trim()
  const base =
    String(path || '')
      .split(/[\\/]/)
      .filter(Boolean)
      .pop() || 'work'
  return `${base.replace(/\.[a-z0-9]+$/i, '')}-${stamp || ''}.zip`.replace(/-$/, '.zip')
}

/** 下载作品目录的 ZIP：fetch 二进制 → Blob → 隐藏的 `<a download>`。 */
export async function downloadWorkZip(path: string) {
  const target = typeof path === 'string' ? path.trim() : ''
  if (!target) {
    return { ok: false as const, status: 0, code: 'invalid_path', message: '缺少作品路径' }
  }
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof Blob === 'undefined') {
    return {
      ok: false as const,
      status: 0,
      code: 'download_unavailable',
      message: '当前环境不支持文件下载',
    }
  }
  try {
    const response = await resourceFetch(exportWorkZipUrl(target), {
      method: 'GET',
    })
    if (!response.ok) {
      let payload: { error?: { code?: string; message?: string } } | null = null
      try {
        payload = (await response.json()) as { error?: { code?: string; message?: string } }
      } catch {
        payload = null
      }
      const envelope = payload && payload.error ? payload.error : null
      return {
        ok: false as const,
        status: response.status,
        code: (envelope && envelope.code) || `http_${response.status}`,
        message: (envelope && envelope.message) || `HTTP ${response.status}`,
      }
    }
    const blob = await response.blob()
    const name = zipNameFrom(
      typeof response.headers?.get === 'function' ? response.headers.get('content-disposition') : '',
      target,
      String(Date.now()),
    )
    const href = URL.createObjectURL(blob)
    try {
      const link = document.createElement('a')
      link.href = href
      link.download = name
      link.rel = 'noopener'
      link.style.display = 'none'
      document.body.appendChild(link)
      link.click()
      document.body.removeChild(link)
    } finally {
      setTimeout(() => URL.revokeObjectURL(href), 10_000)
    }
    return { ok: true as const, status: response.status, name, bytes: blob.size }
  } catch (cause: unknown) {
    const err = cause as { message?: string } | null
    return {
      ok: false as const,
      status: 0,
      code: 'network',
      message: String((err && err.message) || cause || 'network error'),
    }
  }
}

export type WorkshopBatchOp = 'cutout' | 'pbr' | 'depth' | 'relight' | 'vectorize'

export interface WorkshopBatchItemResult {
  path: string
  ok: boolean
  jobId?: string
  svg?: string
  width?: number
  height?: number
  bytes?: number
  code?: string
  message?: string
}

export interface WorkshopBatchProgress {
  completed: number
  succeeded: number
  failed: number
  total: number
  cancelled: boolean
  currentPath: string
  results: WorkshopBatchItemResult[]
}

/**
 * 批量提交工坊算子（顺序执行、单张失败隔离、支持 AbortSignal 取消剩余项）。
 * 复用现有 `submitWorkshopOp` 与 `vectorizeWorkshopImage`，不新增后端路由。
 */
export async function runWorkshopBatchOps(options: {
  op: WorkshopBatchOp
  paths: string[]
  model?: string
  execution?: 'local' | 'cloud'
  signal?: AbortSignal
  onProgress?: (progress: WorkshopBatchProgress) => void
}): Promise<WorkshopBatchProgress> {
  const uniquePaths = Array.from(
    new Set((Array.isArray(options.paths) ? options.paths : []).map((p) => String(p || '').trim()).filter(Boolean)),
  )
  const total = uniquePaths.length
  const results: WorkshopBatchItemResult[] = []
  let succeeded = 0
  let failed = 0
  let cancelled = false

  const emit = (currentPath: string) => {
    options.onProgress?.({
      completed: results.length,
      succeeded,
      failed,
      total,
      cancelled,
      currentPath,
      results: [...results],
    })
  }

  for (const path of uniquePaths) {
    if (options.signal?.aborted) {
      cancelled = true
      emit('')
      break
    }
    emit(path)
    try {
      if (options.op === 'vectorize') {
        const res = await vectorizeWorkshopImage({ path })
        if (res.ok) {
          succeeded += 1
          results.push({ path, ok: true, svg: res.svg, width: res.width, height: res.height, bytes: res.bytes })
        } else {
          failed += 1
          results.push({ path, ok: false, code: res.code, message: res.message || '矢量化失败' })
        }
      } else {
        const body: Record<string, unknown> = { op: options.op, path }
        if (options.model) body.model = options.model
        if (options.execution) body.execution = options.execution
        const res = await submitWorkshopOp(body)
        if (res.ok) {
          succeeded += 1
          results.push({ path, ok: true, jobId: res.jobId })
        } else {
          failed += 1
          results.push({ path, ok: false, code: res.code, message: res.message || '提交失败' })
        }
      }
    } catch (error: unknown) {
      const err = error as { message?: string } | null
      failed += 1
      results.push({ path, ok: false, code: 'exception', message: String(err?.message || error || 'unknown error') })
    }
    emit(path)
  }

  return {
    completed: results.length,
    succeeded,
    failed,
    total,
    cancelled,
    currentPath: '',
    results,
  }
}

/** 工坊工具 id → Host 提交算子名（来自 `shared/contract.js` 单源定义）。 */
const GPU_STEP_OPS = WORKSHOP_PIPELINE.stepOpOfTool

type GpuStepOp = keyof typeof GPU_STEP_OPS

export type WorkshopPipelineStepOp = GpuStepOp | 'vectorize'

function isGpuStepOp(op: string): op is GpuStepOp {
  return Object.hasOwn(GPU_STEP_OPS, op)
}

/** 流水线单步结果：`input` 说明该步读的是哪一版图。 */
export interface WorkshopPipelineStepResult {
  op: WorkshopPipelineStepOp
  ok: boolean
  /**
   * `source`：读的是原始作品；`upstream`：读的是上一步 GPU 任务的产物。
   * GPU 步的产物路径要等任务结束才有，所以非末位的 GPU 步会先轮询 `/api/job`。
   */
  input: 'source' | 'upstream'
  jobId?: string
  /** GPU 步产出的作品路径（末位步不轮询，因此可能缺省）。 */
  producedPath?: string
  svg?: string
  width?: number
  height?: number
  bytes?: number
  code?: string
  message?: string
}

export interface WorkshopPipelineItemResult extends WorkshopBatchItemResult {
  steps?: WorkshopPipelineStepResult[]
  /** 任务已入队但等不到产物：该图不算失败，也不算完成，`jobId` 保留给调用方自行跟进。 */
  pending?: boolean
}

export interface WorkshopPipelineProgress extends WorkshopBatchProgress {
  results: WorkshopPipelineItemResult[]
}

/** 流水线返回：进度对象 + 整体成败（预设非法 / 超量时 `ok: false`，不带结果）。 */
export type WorkshopPipelineOutcome = WorkshopPipelineProgress & {
  ok: boolean
  presetId: string
  code?: string
  message?: string
}

/** 流水线整体失败：保持进度对象形状，调用方不必判空。 */
function pipelineFailure(
  presetId: string,
  code: string,
  message: string,
  total = 0,
): WorkshopPipelineOutcome {
  return {
    ok: false,
    presetId,
    code,
    message,
    completed: 0,
    succeeded: 0,
    failed: 0,
    total,
    cancelled: false,
    currentPath: '',
    results: [],
  }
}

/**
 * 校验预设形状：步数上限、算子取值、`vectorize` 的终止位置。
 *
 * GPU→GPU 链是允许的（契约预设 pixel-ready 就是 cutout → pbr）：非末位的 GPU 步会先轮询
 * 任务、取到产物路径再喂给下一步，与 Host 执行器 `server/workshop-pipeline.js` 同一口径。
 * `vectorize` 必须是最后一步：它产出 SVG 文本，不写新的 `outputs/` 作品路径，后面接不了。
 */
function validatePipelineSteps(
  steps: readonly { op: string }[],
): { ok: true } | { ok: false; code: string; message: string } {
  if (steps.length === 0) {
    return { ok: false, code: 'invalid_preset', message: '流水线预设不合法：至少包含一步' }
  }
  const maxSteps = Number(WORKSHOP_PIPELINE.maxSteps) || 0
  if (maxSteps > 0 && steps.length > maxSteps) {
    return {
      ok: false,
      code: 'invalid_preset',
      message: `流水线预设不合法：最多 ${maxSteps} 步，该预设 ${steps.length} 步`,
    }
  }
  for (const [index, step] of steps.entries()) {
    if (step.op === 'vectorize') {
      if (index !== steps.length - 1) {
        return {
          ok: false,
          code: 'invalid_preset',
          message: '流水线预设不合法：`vectorize` 直接产出 SVG，必须是最后一步',
        }
      }
      continue
    }
    if (!isGpuStepOp(step.op)) {
      return {
        ok: false,
        code: 'invalid_preset',
        message: `流水线预设不合法：未知算子 ${step.op}`,
      }
    }
  }
  return { ok: true }
}

/** 任务终态：这三个之外都算「还在跑」。 */
const TERMINAL_JOB_STATUSES = new Set(['done', 'failed', 'cancelled'])

/** 轮询 `/api/job` 的间隔；1 s 与 Host 侧 `queue.waitFor` 的轮询节奏同量级。 */
const JOB_POLL_INTERVAL_MS = 1000

/** 从任务快照里取产物路径（`output.images[0].path`，与 Host 执行器取同一个字段）。 */
function producedPathOf(job: unknown): string {
  const output = job && typeof job === 'object' ? (job as { output?: unknown }).output : null
  const images = output && typeof output === 'object' ? (output as { images?: unknown }).images : null
  const first = Array.isArray(images) ? images[0] : null
  const path = first && typeof first === 'object' ? (first as { path?: unknown }).path : ''
  return typeof path === 'string' ? path.trim() : ''
}

/** 任务失败原因：优先 `error.message`，其次状态本身。 */
function jobFailureMessageOf(job: unknown): string {
  const error = job && typeof job === 'object' ? (job as { error?: unknown }).error : null
  const message = error && typeof error === 'object' ? (error as { message?: unknown }).message : ''
  const status = job && typeof job === 'object' ? (job as { status?: unknown }).status : ''
  return typeof message === 'string' && message.trim()
    ? message.trim()
    : `上游任务未成功（${typeof status === 'string' ? status : 'unknown'}）`
}

type JobWaitOutcome =
  | { kind: 'produced'; path: string }
  | { kind: 'failed'; message: string }
  | { kind: 'timeout' }
  | { kind: 'aborted' }

/**
 * 等一个 GPU 任务产出作品路径：轮询 `fetchJob`，到终态或预算耗尽即返回。
 *
 * 预算按单步 `waitSeconds` 计的墙钟时间，不是轮询次数；`signal` 中止后立即返回，
 * 剩余图片也不再执行。任何一次轮询失败都不当成任务失败——网络抖动一次不代表任务挂了，
 * 继续在同一预算内轮询直到超时。
 */
async function waitForJobPath(
  jobId: string,
  waitSeconds: number,
  signal: AbortSignal | undefined,
  fetchJobFn: (id: string) => Promise<{ ok: boolean; data?: unknown }>,
): Promise<JobWaitOutcome> {
  const deadline = Date.now() + Math.max(0, waitSeconds) * 1000
  for (;;) {
    if (signal?.aborted) return { kind: 'aborted' }
    const result = await fetchJobFn(jobId)
    if (result.ok) {
      const job = result.data
      const status = job && typeof job === 'object' ? (job as { status?: unknown }).status : ''
      if (typeof status === 'string' && TERMINAL_JOB_STATUSES.has(status)) {
        if (status !== 'done') return { kind: 'failed', message: jobFailureMessageOf(job) }
        const path = producedPathOf(job)
        // 任务 done 但没有产物路径：当成失败，绝不把空路径喂给下一步。
        if (!path) return { kind: 'failed', message: '上游任务没有产出作品路径' }
        return { kind: 'produced', path }
      }
    }
    const remain = deadline - Date.now()
    if (remain <= 0) return { kind: 'timeout' }
    const slept = await sleepAbortable(Math.min(JOB_POLL_INTERVAL_MS, remain), signal)
    if (!slept) return { kind: 'aborted' }
  }
}

/** 可被 AbortSignal 打断的 sleep：中止时立刻返回 false，不必等到超时。 */
function sleepAbortable(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      resolve(false)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** 单步执行：`vectorize` 走本机 WASM 同步出 SVG，GPU 算子只入队。 */
async function runPipelineStep(
  op: WorkshopPipelineStepOp,
  path: string,
  input: WorkshopPipelineStepResult['input'],
  execution: 'local' | 'cloud' | undefined,
): Promise<WorkshopPipelineStepResult> {
  if (op === 'vectorize') {
    const res = await vectorizeWorkshopImage({ path })
    if (!res.ok) {
      return { op, ok: false, input, code: res.code, message: res.message || '矢量化失败' }
    }
    return {
      op,
      ok: true,
      input,
      svg: res.svg,
      width: res.width,
      height: res.height,
      bytes: res.bytes,
    }
  }
  const body: Record<string, unknown> = { op: GPU_STEP_OPS[op], path }
  if (execution) body.execution = execution
  const res = await submitWorkshopOp(body)
  if (!res.ok) {
    return { op, ok: false, input, code: res.code, message: res.message || '提交失败' }
  }
  return { op, ok: true, input, jobId: res.jobId }
}

/**
 * 顺序执行一条工坊算子链（Phase 1.1「工坊批量流水线」）。
 *
 * 与 `runWorkshopBatchOps` 同约定：顺序执行、单图失败隔离、支持 AbortSignal 取消剩余项、
 * 不抛异常（预设非法 / 超量 / 取消全部走返回对象）。预设取自 `WORKSHOP_PIPELINE.presets`。
 *
 * GPU 步的产物路径：末位 GPU 步只提交、立刻返回 `jobId`（与单步批量一致，不额外等待）；
 * 非末位 GPU 步必须等任务产出真实作品路径，才能把它当作下一步的输入——否则下一步会
 * 悄悄又处理一遍原图。等待预算由 `options.waitSeconds` 控制，超时则整张图标为
 * `pending`（保留 `jobId`），不再往下跑。
 *
 * 取消语义：在某张图的步骤之间取消时，该图不入结果（保持
 * `completed === succeeded + failed` 不变式），剩余图片不再执行，`cancelled: true`。
 */
export async function runWorkshopPipeline(options: {
  presetId: string
  paths: string[]
  execution?: 'local' | 'cloud'
  /** 非末位 GPU 步的等待预算（秒），缺省 `LIMITS.waitSeconds.default`。 */
  waitSeconds?: number
  signal?: AbortSignal
  onProgress?: (progress: WorkshopPipelineProgress) => void
  /** 轮询任务快照；测试注入用，缺省走 `fetchJob`。 */
  jobPoll?: (id: string) => Promise<{ ok: boolean; data?: unknown }>
}): Promise<WorkshopPipelineOutcome> {
  const presetId = typeof options.presetId === 'string' ? options.presetId.trim() : ''
  const presets: readonly { id: string; steps: readonly { op: string }[] }[] =
    WORKSHOP_PIPELINE.presets
  const preset = presets.find((item) => item.id === presetId)
  if (!preset) {
    return pipelineFailure(
      presetId,
      'unknown_preset',
      `未知流水线预设：${presetId || '(空)'}；可用值 ${presets.map((item) => item.id).join(' / ')}`,
    )
  }

  const uniquePaths = Array.from(
    new Set(
      (Array.isArray(options.paths) ? options.paths : [])
        .map((p) => String(p || '').trim())
        .filter(Boolean),
    ),
  )
  const maxImages = Number(WORKSHOP_PIPELINE.maxImages) || 0
  if (maxImages > 0 && uniquePaths.length > maxImages) {
    return pipelineFailure(
      preset.id,
      'too_many',
      `单次流水线最多 ${maxImages} 张作品，当前选中 ${uniquePaths.length} 张`,
      uniquePaths.length,
    )
  }
  if (uniquePaths.length === 0) {
    return pipelineFailure(preset.id, 'invalid_path', '没有可处理的图片路径')
  }

  const shape = validatePipelineSteps(preset.steps)
  if (!shape.ok) return pipelineFailure(preset.id, shape.code, shape.message, uniquePaths.length)

  const steps = preset.steps
  const jobPoll = options.jobPoll ?? fetchJob
  const rawWait = Number(options.waitSeconds)
  const waitSeconds =
    Number.isFinite(rawWait) && rawWait > 0 ? rawWait : LIMITS.waitSeconds.default
  const total = uniquePaths.length
  const results: WorkshopPipelineItemResult[] = []
  let succeeded = 0
  let failed = 0
  let cancelled = false

  const emit = (currentPath: string) => {
    options.onProgress?.({
      completed: results.length,
      succeeded,
      failed,
      total,
      cancelled,
      currentPath,
      results: [...results],
    })
  }

  for (const path of uniquePaths) {
    if (options.signal?.aborted) {
      cancelled = true
      emit('')
      break
    }
    emit(path)
    const stepResults: WorkshopPipelineStepResult[] = []
    // 下一步的输入路径：首步是原图，之后是上游 GPU 任务的产物。
    let currentPath = path
    let pending = false
    try {
      for (const [index, step] of steps.entries()) {
        if (options.signal?.aborted) {
          cancelled = true
          break
        }
        const op = step.op as WorkshopPipelineStepOp
        const input: WorkshopPipelineStepResult['input'] = index === 0 ? 'source' : 'upstream'
        const result = await runPipelineStep(op, currentPath, input, options.execution)
        stepResults.push(result)
        // 单图内某步失败即淘汰该图，不再继续后续步骤。
        if (!result.ok) break

        // 末位步不需要把产物喂给下一步：只提交就返回，保持单步预设的响应速度。
        // `vectorize` 已由 validatePipelineSteps 保证只出现在末位，因此这里不需要单独分流。
        if (index === steps.length - 1) break

        const wait = await waitForJobPath(result.jobId ?? '', waitSeconds, options.signal, jobPoll)
        if (wait.kind === 'aborted') {
          cancelled = true
          break
        }
        if (wait.kind === 'failed') {
          // 上游任务失败：把这一步改判为失败，该图淘汰，后续步骤不跑。
          stepResults[stepResults.length - 1] = {
            ...result,
            ok: false,
            code: 'upstream_failed',
            message: wait.message,
          }
          break
        }
        if (wait.kind === 'timeout') {
          // 任务已入队但等不到产物路径：不喂假路径给下一步，整图标 pending。
          pending = true
          break
        }
        stepResults[stepResults.length - 1] = { ...result, producedPath: wait.path }
        currentPath = wait.path
      }
    } catch (error: unknown) {
      const err = error as { message?: string } | null
      stepResults.push({
        op: (steps[0]?.op ?? 'cutout') as WorkshopPipelineStepOp,
        ok: false,
        input: 'source',
        code: 'exception',
        message: String(err?.message || error || 'unknown error'),
      })
    }

    // 中途取消的那张图不入结果，保持 completed === succeeded + failed。
    if (cancelled) break

    const failedStep = stepResults.find((step) => !step.ok)
    const jobStep = stepResults.find((step) => step.jobId)
    const svgStep = stepResults.find((step) => step.svg)
    const item: WorkshopPipelineItemResult = {
      path,
      ok: !failedStep && !pending,
      steps: stepResults,
    }
    if (jobStep?.jobId) item.jobId = jobStep.jobId
    if (pending) item.pending = true
    if (svgStep) {
      item.svg = svgStep.svg
      item.width = svgStep.width
      item.height = svgStep.height
      item.bytes = svgStep.bytes
    }
    if (failedStep) {
      item.code = failedStep.code
      item.message = failedStep.message
      failed += 1
    } else if (pending) {
      // 已入队但未完成：既不算成功也不算失败，调用方按 jobId 自行跟进。
      item.message = '任务已入队，等待产物超时'
    } else {
      succeeded += 1
    }
    results.push(item)
    emit(path)
  }

  return {
    ok: true,
    presetId: preset.id,
    completed: results.length,
    succeeded,
    failed,
    total,
    cancelled,
    currentPath: '',
    results,
  }
}

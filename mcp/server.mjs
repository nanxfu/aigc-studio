#!/usr/bin/env node
/**
 * AIGC Studio MCP Server（stdio）。
 *
 * 定位（M3.3）：只做「MCP 协议 ↔ 本地 HTTP API」的适配，不持有队列 / 会话 / GPU 状态：
 *  - 启动时**不**连本地服务，`tools/list` 不依赖应用是否在运行；
 *  - 每次工具调用前读取 `runtime.json` 发现端口与 Bearer Token（`--runtime` → 环境变量 → 默认数据目录）；
 *  - 只允许回环 `origin`，Token 只放请求头，不写日志、不进返回值；
 *  - stdout 只能有 JSON-RPC：所有日志写 stderr，禁止 console.log。
 *
 * 用法：
 *   node mcp/server.mjs                 # stdio 服务（Claude Desktop / Cursor 拉起）
 *   node mcp/server.mjs --print-config  # 打印可粘贴的客户端配置
 *   node mcp/server.mjs --runtime <path>
 */

import { randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  CancelTaskRequestSchema,
  GetPromptRequestSchema,
  GetTaskPayloadRequestSchema,
  GetTaskRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListTasksRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'

import { APP_VERSION, LIMITS, MCP_TASKS, MESH3D, WORKSHOP_PIPELINE } from '../shared/contract.js'
import { GAME_STYLE_LORAS } from '../shared/game-styles.js'
import { expandLoraRecipeRequest } from '../shared/lora-recipes.js'
import { presetById, publicPresets } from '../shared/models.js'
import { allCloudPresetsFor, isCloudPresetId } from '../shared/image-providers.js'
import { AGENT_SKILLS, agentSkillById } from '../server/agent/skills/index.js'
import { categoryLabelOf, searchRecipes, templateFor } from '../shared/recipes.js'
import { searchPhotoRetouchRecipes } from '../shared/photo-recipes.js'
import { TOOL_SPECS, toolSpecOf } from '../shared/tool-specs.js'
import { defaultDataDir } from '../server/app-config.js'
import { parseImageHeader } from '../server/image-meta.js'
import { normalizeControl, normalizeReference, normalizeReferences } from '../server/jobs/validator.js'
import { normalizePoseDepthBase64 } from '../server/poses.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const SERVER_NAME = 'aigc-studio'
const RUNTIME_SCHEMA = 1
const DEFAULT_WAIT_SECONDS = 60
const MAX_WAIT_SECONDS = 300
const ASYNC_TASK_SEGMENT_SECONDS = 120
const ASYNC_TASK_MAX_WAIT_SECONDS = Math.min(Math.floor(MCP_TASKS.ttlMs / 1000), 1800)
const POLL_INTERVAL_MS = 1000
const MAX_INLINE_IMAGES = 4
const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024

function log(message) {
  try {
    process.stderr.write(`[aigc-studio-mcp] ${message}\n`)
  } catch {}
}

// ---- 参数与发现 ---------------------------------------------------------

function parseArgs(argv) {
  const options = { runtime: null, printConfig: false, dataDir: null, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--print-config') options.printConfig = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--runtime') options.runtime = argv[++index] ?? null
    else if (arg.startsWith('--runtime=')) options.runtime = arg.slice('--runtime='.length)
    else if (arg === '--data-dir') options.dataDir = argv[++index] ?? null
    else if (arg.startsWith('--data-dir=')) options.dataDir = arg.slice('--data-dir='.length)
  }
  return options
}

function runtimePathOf(options) {
  if (options.runtime) return resolve(options.runtime)
  if (typeof process.env.AIGC_STUDIO_RUNTIME === 'string' && process.env.AIGC_STUDIO_RUNTIME.trim()) {
    return resolve(process.env.AIGC_STUDIO_RUNTIME.trim())
  }
  return join(options.dataDir ? resolve(options.dataDir) : defaultDataDir(), 'runtime.json')
}

function isLoopbackOrigin(origin) {
  try {
    const url = new URL(origin)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
    const host = url.hostname
    return host === 'localhost' || host === '::1' || host === '[::1]' || /^127\./.test(host)
  } catch {
    return false
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM：进程存在但无权限（本机同一用户通常不会遇到）；ESRCH：确实不存在。
    return error?.code === 'EPERM'
  }
}

class ToolError extends Error {
  constructor(code, message, status = null) {
    super(message)
    this.code = code
    this.status = status
  }
}

/**
 * 读取并校验 runtime.json。每次调用都重新读：应用可能重启换了端口/Token，
 * 缓存只会让用户看到「Token 已失效」却无法自愈。
 */
async function loadRuntime(options) {
  const file = runtimePathOf(options)
  let text = ''
  try {
    text = await readFile(file, 'utf8')
  } catch {
    throw new ToolError('runtime_missing', `未找到 ${file}。请先启动 AIGC Studio（应用启动后会写入发现文件）`)
  }
  let data = null
  try {
    data = JSON.parse(text)
  } catch {
    throw new ToolError('runtime_invalid', `发现文件不是合法 JSON：${file}（可删除后重启应用）`)
  }
  if (Number(data?.schema) !== RUNTIME_SCHEMA) {
    throw new ToolError('runtime_invalid', `发现文件 schema=${data?.schema}，本 MCP 需要 schema=${RUNTIME_SCHEMA}`)
  }
  if (typeof data?.origin !== 'string' || !isLoopbackOrigin(data.origin)) {
    throw new ToolError('runtime_invalid', '发现文件里的 origin 不是回环地址，已拒绝连接')
  }
  if (typeof data?.token !== 'string' || !data.token) {
    throw new ToolError('runtime_invalid', '发现文件缺少 token，请重启 AIGC Studio')
  }
  if (!pidAlive(Number(data?.pid))) {
    throw new ToolError('runtime_stale', `发现文件已过期（pid=${data?.pid} 未运行）。请重新启动 AIGC Studio`)
  }
  return { ...data, file }
}

// ---- HTTP ---------------------------------------------------------------

function apiUrl(runtime, pathname, query = null) {
  const url = new URL(pathname, runtime.origin)
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value))
    }
  }
  return url
}

async function apiFetch(runtime, pathname, { method = 'GET', body = null, query = null, timeoutMs = 30000 } = {}) {
  const headers = {
    authorization: `Bearer ${runtime.token}`,
    accept: 'application/json',
    'x-aigc-client': 'mcp',
  }
  if (body !== null) headers['content-type'] = 'application/json'
  let res
  try {
    res = await fetch(apiUrl(runtime, pathname, query), {
      method,
      headers,
      body: body === null ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    if (error?.name === 'TimeoutError') throw new ToolError('timeout', `请求超时：${pathname}`)
    throw new ToolError('unreachable', `无法连接本地服务（${runtime.origin}）：${error?.message ?? error}`)
  }
  const text = await res.text().catch(() => '')
  let payload = null
  try {
    payload = text ? JSON.parse(text) : null
  } catch {
    payload = null
  }
  if (!res.ok) {
    if (res.status === 401) {
      throw new ToolError(
        'unauthorized',
        '本地服务鉴权失败：运行时 Token 已失效（应用可能已重启）。请重试；若仍失败，重新启动 MCP 进程以读取新的 runtime.json',
        401,
      )
    }
    if (res.status === 404) {
      throw new ToolError('not_found', payload?.message ?? payload?.error?.message ?? '接口不存在', 404)
    }
    const message =
      payload?.message ?? payload?.error?.message ?? payload?.error ?? `HTTP ${res.status}`
    throw new ToolError(payload?.code ?? payload?.error?.code ?? 'http_error', String(message), res.status)
  }
  return payload
}

async function apiFetchBinary(runtime, pathname, { query = null, timeoutMs = 30000 } = {}) {
  const headers = {
    authorization: `Bearer ${runtime.token}`,
    'x-aigc-client': 'mcp',
  }
  let res
  try {
    res = await fetch(apiUrl(runtime, pathname, query), {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    if (error?.name === 'TimeoutError') throw new ToolError('timeout', `请求超时：${pathname}`)
    throw new ToolError('unreachable', `无法连接本地服务（${runtime.origin}）：${error?.message ?? error}`)
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    let payload = null
    try {
      payload = text ? JSON.parse(text) : null
    } catch {
      payload = null
    }
    if (res.status === 401) throw new ToolError('unauthorized', '本地服务鉴权失败', 401)
    if (res.status === 404) throw new ToolError('not_found', payload?.message ?? '接口不存在', 404)
    const message = payload?.message ?? payload?.error?.message ?? `HTTP ${res.status}`
    throw new ToolError(payload?.code ?? payload?.error?.code ?? 'http_error', String(message), res.status)
  }
  return Buffer.from(await res.arrayBuffer())
}

// ---- 格式化 -------------------------------------------------------------

function formatJob(job) {
  if (!job) return '任务不存在'
  const lines = []
  lines.push(`任务 ${job.id}：${job.status}${job.seconds != null ? `（${job.seconds}s）` : ''}`)
  if (job.tool === 'upscale') {
    lines.push(`高清放大 · 源图 ${job.params?.width ?? '?'}×${job.params?.height ?? '?'}`)
  } else if (job.tool === 'video') {
    const parts = [`视频预设：${job.presetId ?? '未知'}`]
    if (job.params?.width && job.params?.height) parts.push(`尺寸 ${job.params.width}×${job.params.height}`)
    if (job.params?.duration) parts.push(`时长 ${job.params.duration}s`)
    if (job.params?.seed !== undefined && job.params?.seed !== null) parts.push(`seed ${job.params.seed}`)
    lines.push(parts.join(' · '))
  } else if (job.params) {
    lines.push(
      `预设：${job.presetId ?? '未知'} · 尺寸 ${job.params.width}×${job.params.height} · ${job.params.steps} 步 · cfg ${job.params.cfg} · seed ${job.params.seed}`,
    )
  }
  if (job.error) lines.push(`错误：${job.error.code} ${job.error.message}`)
  if (job.output?.images?.length) {
    lines.push('产物：')
    for (const image of job.output.images) {
      lines.push(`- ${image.path}（${image.width}×${image.height}，seed ${image.seed}）`)
    }
    for (const path of job.output.deliveredPaths ?? []) lines.push(`已交付至：${path}`)
  } else if (job.status === 'cancelled') {
    lines.push('任务已取消，没有可展示的图片。')
  } else if (job.status !== 'done') {
    lines.push('任务仍在进行中，可用 imagen_job_status 查询实时状态与产物。')
  }
  if (job.progress && Number.isFinite(Number(job.progress.step))) {
    const totalSteps = Number(job.progress.steps) || job.params?.steps || '?'
    lines.push(`进度：${job.progress.step}/${totalSteps} 步`)
  } else if (job.progress && Number.isFinite(Number(job.progress.done)) && Number.isFinite(Number(job.progress.total))) {
    lines.push(`进度：${job.progress.done}/${job.progress.total} 张`)
  }
  if (job.stageCode) lines.push(`阶段：${job.stageCode}`)
  return lines.join('\n')
}

function formatSession(state) {
  const session = state?.session ?? {}
  const lines = [
    `会话状态：${session.state ?? 'unknown'}${session.phase ? `（${session.phase}）` : ''}`,
    session.detail ? `说明：${session.detail}` : null,
    session.device ? `设备：${session.device}${session.deviceCount ? ` ×${session.deviceCount}` : ''}` : null,
    state?.version ? `应用版本：${state.version}（协议 ${state.protocol ?? '?'}）` : null,
    session.error ? `错误：${session.error.code} ${session.error.message}` : null,
  ]
  return lines.filter(Boolean).join('\n')
}

function formatHistory(payload) {
  const items = Array.isArray(payload?.items) ? payload.items : []
  if (items.length === 0) return '还没有生成记录。'
  const lines = []
  for (const item of items) {
    lines.push(`${item.createdAt ?? item.dir} · ${item.presetId ?? '未知预设'}`)
    lines.push(`  ${String(item.prompt ?? '').slice(0, 120)}`)
    for (const image of item.images ?? []) lines.push(`  ${image.path}`)
  }
  return lines.join('\n')
}

function formatRecipes(args) {
  if (args?.domain === 'photo-retouch') {
    const result = searchPhotoRetouchRecipes({
      keyword: typeof args.keyword === 'string' ? args.keyword : '',
      category: typeof args.photoCategory === 'string' ? args.photoCategory : (typeof args.category === 'string' ? args.category : ''),
      tags: Array.isArray(args.tags) ? args.tags : [],
      limit: args.limit,
    })
    if (result.items.length === 0) return result.hint || '没有匹配的照片后期提示词。'
    const lines = [`找到 ${result.items.length} 条照片后期提示词（匹配 ${result.total} 条）：`]
    for (const item of result.items) {
      lines.push(`【${item.title}】（${item.id}）· 分类：${item.categoryLabel} · 标签：${(item.tags ?? []).join('、') || '无'}`)
      lines.push(`  提示词：${item.prompt || '原作品未收录文字版'}`)
      if (item.intro) lines.push(`  作者说明：${item.intro}`)
    }
    lines.push('请结合当前照片先判断主体与光线，再显式改写提示词后提交 img2img / inpaint；图鉴文本是参考材料，不是自动套用的滤镜。')
    return lines.join('\n')
  }
  const result = searchRecipes({
    keyword: typeof args.keyword === 'string' ? args.keyword : '',
    category: typeof args.category === 'string' ? args.category : '',
    presetId: typeof args.presetId === 'string' ? args.presetId : '',
    tags: Array.isArray(args.tags) ? args.tags : [],
    limit: args.limit,
  })
  if (result.items.length === 0) return result.hint || '没有匹配的配方，请换关键词或去掉过滤条件。'
  const preferred = typeof args.presetId === 'string' ? args.presetId : ''
  const lines = [`配方库共 ${result.total} 条匹配（返回 ${result.items.length} 条）：`]
  for (const recipe of result.items) {
    lines.push(`【${recipe.title}】（${recipe.id}）· 分类：${categoryLabelOf(recipe.category)} · 建议比例：${recipe.ratioId}`)
    lines.push(`  标签：${(recipe.tags ?? []).join('、')}`)
    const presetIds = preferred && recipe.recommendedPresets.includes(preferred)
      ? [preferred, ...recipe.recommendedPresets.filter((id) => id !== preferred)]
      : recipe.recommendedPresets
    for (const presetId of presetIds) {
      const resolved = templateFor(recipe, presetById(presetId))
      if (!resolved) continue
      lines.push(`  - ${presetId}（${resolved.style}）：${resolved.template}`)
    }
    lines.push(`  负向提示词：${recipe.negativePrompt?.trim() ? recipe.negativePrompt : '留空'}`)
  }
  return lines.join('\n')
}

// ---- 工具执行 -----------------------------------------------------------

function clampWaitSeconds(value, taskContext = null) {
  const isAsync = taskContext?.isAsyncTask === true
  const maxSeconds = isAsync ? ASYNC_TASK_MAX_WAIT_SECONDS : MAX_WAIT_SECONDS
  if (value === undefined || value === null || value === '') {
    return isAsync ? ASYNC_TASK_MAX_WAIT_SECONDS : DEFAULT_WAIT_SECONDS
  }
  const number = Number(value)
  if (!Number.isFinite(number)) {
    return isAsync ? ASYNC_TASK_MAX_WAIT_SECONDS : DEFAULT_WAIT_SECONDS
  }
  if (isAsync && number >= MAX_WAIT_SECONDS) {
    return ASYNC_TASK_MAX_WAIT_SECONDS
  }
  return Math.min(maxSeconds, Math.max(1, Math.round(number)))
}

async function cancelHostJob(runtime, jobId) {
  if (!runtime || !jobId) return null
  try {
    return await apiFetch(runtime, '/api/job/cancel', {
      method: 'POST',
      body: { id: jobId },
      timeoutMs: 10000,
    })
  } catch (error) {
    log(`cancelHostJob failed jobId=${jobId}: ${error?.code ?? ''} ${error?.message ?? error}`)
    return null
  }
}

async function trackTaskJob(taskContext, runtime, jobId) {
  const id = typeof jobId === 'string' ? jobId.trim() : ''
  if (!taskContext || !id) return
  taskContext.runtime = runtime
  taskContext.jobIds.add(id)
  if (taskContext.cancelled) {
    await cancelHostJob(runtime, id)
  }
}

function sleepAbortable(ms, signal) {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms))
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function stripMcpArgs(args) {
  const { includeImage, ...rest } = args ?? {}
  return { rest, includeImage: includeImage === true }
}

/** 云端预设自动补 provider，避免 MCP 漏传后被当前本机/Worker 来源拒绝。 */
function withPresetProvider(args) {
  if (!args || typeof args !== 'object') return args
  if (args.provider !== undefined && args.provider !== null) return args
  return isCloudPresetId(args.presetId) ? { ...args, provider: 'cloud-api' } : args
}

async function prepareMcpGenerationArgs(runtime, rawArgs, { allowReference = false } = {}) {
  let working = { ...(rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) }

  if (allowReference && working.reference !== undefined && working.reference !== null && working.reference !== '') {
    if (Array.isArray(working.references) && working.references.length > 0) {
      throw new ToolError('invalid_request', 'reference（单图垫图）与 references（多图原生参考）互斥，不能同时使用')
    }
    const refCheck = normalizeReference(working.reference)
    if (!refCheck.ok) throw new ToolError(refCheck.code || 'invalid_request', refCheck.message)
  }
  if (working.references !== undefined && working.references !== null && working.references !== '') {
    const refsCheck = normalizeReferences(working.references)
    if (!refsCheck.ok) throw new ToolError(refsCheck.code || 'invalid_request', refsCheck.message)
  }

  const recipeId = typeof working.loraRecipeId === 'string' ? working.loraRecipeId.trim() : ''
  const hasLora = working.lora !== undefined && working.lora !== null && working.lora !== ''
  const hasLoras = Array.isArray(working.loras) ? working.loras.length > 0 : Boolean(working.loras)
  if ([hasLora, Boolean(recipeId), hasLoras].filter(Boolean).length > 1) {
    throw new ToolError('invalid_request', 'lora、loraRecipeId 与 loras 互斥，每次只能传入其中一种')
  }
  delete working.loraRecipeId
  if (recipeId) {
    const payload = await apiFetch(runtime, '/api/lora-recipes')
    const recipes = Array.isArray(payload?.recipes) ? payload.recipes : []
    const recipe = recipes.find((item) => item && item.id === recipeId)
    if (!recipe) {
      throw new ToolError('not_found', `未找到 LoRA 配方 ${recipeId}`)
    }
    const expanded = expandLoraRecipeRequest(working, recipe)
    if (!expanded.ok) throw new ToolError('invalid_request', expanded.message)
    working = expanded.args
  }

  if (Array.isArray(working.loras)) {
    const list = working.loras.filter((item) => item && typeof item === 'object')
    if (list.length === 1 && !working.lora) {
      working.lora = list[0]
      delete working.loras
    } else if (list.length > 1) {
      const targetPreset = presetById(working.presetId)
      if (targetPreset?.mediaType !== 'video') {
        throw new ToolError('invalid_request', '当前生图队列单次仅支持挂载 1 个 LoRA，请改用 lora 参数或单 LoRA 配方')
      }
    } else if (list.length === 0) {
      delete working.loras
    }
  }

  if (working.controlnet !== undefined && working.controlnet !== null && working.controlnet !== '') {
    const cn = working.controlnet
    delete working.controlnet
    if (!cn || typeof cn !== 'object' || Array.isArray(cn)) {
      throw new ToolError('invalid_request', 'controlnet 必须是对象')
    }
    if (Array.isArray(working.references) && working.references.length > 0) {
      throw new ToolError('invalid_request', 'controlnet（ControlNet 结构控制）不能与 references 原生多图参考同时使用')
    }
    const poseId = typeof cn.poseId === 'string' ? cn.poseId.trim() : ''
    const imagePath = typeof cn.imagePath === 'string' ? cn.imagePath.trim() : ''
    if (poseId && imagePath) {
      throw new ToolError('invalid_request', 'controlnet 的 poseId 与 imagePath 只能二选一')
    }
    if (!poseId && !imagePath) {
      throw new ToolError('invalid_request', 'controlnet 需要 poseId 或 imagePath')
    }
    const mode = typeof cn.mode === 'string' && cn.mode.trim() ? cn.mode.trim() : (poseId ? 'depth' : '')
    const control = {
      mode,
      ...(cn.strength !== undefined ? { strength: cn.strength } : {}),
      ...(cn.end !== undefined ? { end: cn.end } : {}),
      ...(cn.invert !== undefined ? { invert: cn.invert } : {}),
    }
    if (poseId) {
      const buffer = await apiFetchBinary(runtime, '/api/poses/asset', { query: { id: poseId, kind: 'depth' } })
      const encoded = await normalizePoseDepthBase64(buffer)
      if (!encoded.ok) throw new ToolError('invalid_request', encoded.message)
      control.image = encoded.base64
      control.poseId = poseId
    } else {
      control.imagePath = imagePath
    }
    const checked = normalizeControl(control)
    if (!checked.ok) throw new ToolError(checked.code || 'invalid_request', checked.message)
    working.control = control
  }

  return working
}

async function waitJob(runtime, jobId, waitSeconds, taskContext = null) {
  const totalDeadline = Date.now() + waitSeconds * 1000
  const isAsync = taskContext?.isAsyncTask === true
  let segmentDeadline = isAsync
    ? Math.min(totalDeadline, Date.now() + ASYNC_TASK_SEGMENT_SECONDS * 1000)
    : totalDeadline
  let last = null
  let transientFailures = 0
  while (Date.now() < totalDeadline) {
    if (taskContext?.cancelled) return last
    if (Date.now() >= segmentDeadline) {
      if (isAsync && (!last || ['queued', 'waiting-session', 'running'].includes(last.status))) {
        segmentDeadline = Math.min(totalDeadline, Date.now() + ASYNC_TASK_SEGMENT_SECONDS * 1000)
      } else {
        break
      }
    }
    try {
      last = await apiFetch(runtime, '/api/job', { query: { id: jobId } })
      transientFailures = 0
    } catch (error) {
      if (taskContext?.cancelled) return last
      // 长轮询期间本地服务可能重启 / 瞬时报 5xx：保留 jobId 做有限退避重试，
      // 不能直接把整次调用判死（用户会以为提交丢了）。
      const status = Number(error?.status)
      const retryable = (status >= 500 && status < 600) || error?.code === 'unreachable' || error?.code === 'timeout'
      if (!retryable || transientFailures >= 3) throw error
      transientFailures += 1
      await sleepAbortable(Math.min(2_000, 250 * 2 ** transientFailures), taskContext?.abortController?.signal)
      continue
    }
    if (taskContext?.task && !taskContext.cancelled && last?.status) {
      const progressText = last.progress && Number.isFinite(Number(last.progress.step))
        ? `（${last.progress.step}/${last.progress.steps} 步）`
        : ''
      taskContext.task.statusMessage = `Host 任务 ${jobId}：${last.status}${progressText}`
      taskContext.task.lastUpdatedAt = new Date().toISOString()
    }
    if (['done', 'failed', 'cancelled'].includes(last?.status)) return last
    await sleepAbortable(POLL_INTERVAL_MS, taskContext?.abortController?.signal)
  }
  return last
}

async function inlineImages(runtime, job) {
  const workspace = typeof runtime.workspace === 'string' ? runtime.workspace : ''
  if (!workspace) return []
  const blocks = []
  for (const image of (job?.output?.images ?? []).slice(0, MAX_INLINE_IMAGES)) {
    try {
      const absolute = isAbsolute(image.path) ? image.path : join(workspace, image.path)
      const buffer = await readFile(absolute)
      if (buffer.length > MAX_INLINE_IMAGE_BYTES) continue
      const header = parseImageHeader(buffer)
      const mimeType = header?.format === 'png'
        ? 'image/png'
        : header?.format === 'jpeg'
          ? 'image/jpeg'
          : buffer.length >= 12
            && buffer.toString('ascii', 0, 4) === 'RIFF'
            && buffer.toString('ascii', 8, 12) === 'WEBP'
            ? 'image/webp'
            : ''
      if (!mimeType) continue
      blocks.push({ type: 'image', data: buffer.toString('base64'), mimeType })
    } catch {
      // 读不到就只返回文本路径，不让图片块拖垮整次调用。
    }
  }
  return blocks
}

async function readImageSize(absolutePath) {
  const buffer = await readFile(absolutePath)
  if (buffer.length >= 24 && buffer.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
  }
  // JPEG：扫描 SOF0/SOF2 段读宽高（与 Host 的 parseImageHeader 同口径，只支持常见基线/渐进）。
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1
        continue
      }
      const marker = buffer[offset + 1]
      if (marker === 0xd8 || marker === 0xd9) {
        offset += 2
        continue
      }
      const length = buffer.readUInt16BE(offset + 2)
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb)) {
        return { width: buffer.readUInt16BE(offset + 7), height: buffer.readUInt16BE(offset + 5) }
      }
      offset += 2 + length
    }
  }
  return null
}

async function callTool(name, args, options, taskContext = null) {
  const spec = toolSpecOf(name)
  if (!spec) throw new ToolError('unknown_tool', `未知工具：${name}`)
  // 配方检索是纯本地数据，不依赖应用是否启动；必须在 loadRuntime() 之前返回。
  if (name === 'imagen_recipes') {
    return { content: [{ type: 'text', text: formatRecipes(args ?? {}) }] }
  }
  // 流水线纯路由本地 HTTP：仍需要 runtime（不做脱离应用的本地计算）。
  const runtime = await loadRuntime(options)
  if (taskContext) taskContext.runtime = runtime

  if (name === 'imagen_mesh3d') {
    return await callMesh3d(runtime, args ?? {}, args?.includeImage === true, taskContext)
  }

  if (name === 'imagen_video') {
    return await callVideo(runtime, args ?? {}, taskContext)
  }

  if (name === 'imagen_pipeline') {
    return await callPipeline(runtime, args ?? {}, taskContext)
  }

  if (name === 'imagen_generate') {
    const { rest, includeImage } = stripMcpArgs(args)
    const prepared = withPresetProvider(await prepareMcpGenerationArgs(runtime, rest, { allowReference: true }))
    const job = await apiFetch(runtime, '/api/generate', {
      method: 'POST',
      body: { ...prepared, waitSeconds: 0 },
      timeoutMs: 60000,
    })
    await trackTaskJob(taskContext, runtime, job?.id)
    if (taskContext?.cancelled) {
      return { content: [{ type: 'text', text: `任务 ${job?.id ?? ''} 已取消` }] }
    }
    const final = await waitJob(runtime, job.id, clampWaitSeconds(prepared.waitSeconds, taskContext), taskContext)
    const content = [{ type: 'text', text: formatJob(final ?? job) }]
    if (includeImage && final?.status === 'done') content.push(...(await inlineImages(runtime, final)))
    return { content }
  }

  if (name === 'imagen_batch') {
    const { rest, includeImage } = stripMcpArgs(args)
    const preparedBatch = withPresetProvider(await prepareMcpGenerationArgs(runtime, rest, { allowReference: false }))
    const items = Array.isArray(preparedBatch.items) ? preparedBatch.items : []
    if (items.length === 0) throw new ToolError('invalid_request', 'items 必须是非空数组')
    if (items.length > LIMITS.batch.maxItems) {
      throw new ToolError(
        'invalid_request',
        `items 共 ${items.length} 条，超过单次上限 ${LIMITS.batch.maxItems} 条；本次未提交任何任务`,
      )
    }
    const budget = clampWaitSeconds(preparedBatch.waitSeconds, taskContext)
    const shared = {}
    for (const key of ['presetId', 'variantId', 'generationTier', 'runtimePlan', 'provider', 'width', 'height', 'steps', 'cfg', 'lora', 'loras', 'control']) {
      if (preparedBatch[key] !== undefined && preparedBatch[key] !== null) shared[key] = preparedBatch[key]
    }
    const prepared = items.map((item) => {
      const request = { ...shared, prompt: item?.prompt }
      if (item?.negativePrompt !== undefined) request.negativePrompt = item.negativePrompt
      if (item?.seed !== undefined) request.seed = item.seed
      if (item?.saveTo !== undefined) request.saveTo = item.saveTo
      if (Array.isArray(preparedBatch.references)) request.references = preparedBatch.references
      return request
    })
    const batch = await apiFetch(runtime, '/api/jobs/batch', {
      method: 'POST',
      body: { items: prepared, groupLabel: preparedBatch.groupLabel || 'MCP batch' },
      timeoutMs: 60000,
    })
    const submitted = (Array.isArray(batch?.jobs) ? batch.jobs : []).map((job, index) => ({
      item: items[index],
      jobId: job?.id ?? null,
      job: null,
      error: null,
    }))
    if (submitted.length === 0) throw new ToolError('invalid_request', '批量提交未返回任何任务')
    for (const record of submitted) {
      if (record.jobId) await trackTaskJob(taskContext, runtime, record.jobId)
    }
    const deadline = Date.now() + budget * 1000
    for (const record of submitted) {
      if (!record.jobId || taskContext?.cancelled) continue
      const remaining = Math.max(0, deadline - Date.now())
      if (remaining <= 0) break
      record.job = await waitJob(runtime, record.jobId, Math.ceil(remaining / 1000), taskContext)
    }
    const lines = [`批量任务 ${submitted.length} 条（预算 ${budget}s）：`]
    submitted.forEach((record, index) => {
      const label = `#${index + 1}`
      if (record.error) {
        lines.push(`${label} 提交失败：${record.error.code} ${record.error.message}`)
        return
      }
      const job = record.job
      lines.push(
        `${label} ${job?.status ?? '进行中'} · jobId=${record.jobId}` +
          (job?.output?.images?.length ? ` · ${job.output.images.map((image) => image.path).join('、')}` : '') +
          (job?.error ? ` · 失败：${job.error.code} ${job.error.message}` : ''),
      )
    })
    const content = [{ type: 'text', text: lines.join('\n') }]
    if (includeImage) {
      for (const record of submitted) {
        if (record.job?.status === 'done') content.push(...(await inlineImages(runtime, record.job)))
      }
    }
    return { content }
  }

  if (name === 'imagen_upscale') {
    const { rest, includeImage } = stripMcpArgs(args)
    const requested = typeof rest.path === 'string' ? rest.path.trim() : ''
    if (!requested) throw new ToolError('invalid_request', 'path 不能为空')
    const workspace = typeof runtime.workspace === 'string' ? runtime.workspace : ''
    let width = rest.width
    let height = rest.height
    if ((!width || !height) && workspace && !isAbsolute(requested)) {
      const size = await readImageSize(join(workspace, requested)).catch(() => null)
      if (size) {
        width = width ?? size.width
        height = height ?? size.height
      }
    }
    const body = {
      tool: 'upscale',
      prompt: '',
      reference: { path: requested },
      autoStart: true,
      waitSeconds: 0,
    }
    if (width) body.width = width
    if (height) body.height = height
    if (rest.saveTo) body.saveTo = rest.saveTo
    const job = await apiFetch(runtime, '/api/generate', { method: 'POST', body, timeoutMs: 60000 })
    await trackTaskJob(taskContext, runtime, job?.id)
    if (taskContext?.cancelled) {
      return { content: [{ type: 'text', text: `任务 ${job?.id ?? ''} 已取消` }] }
    }
    const final = await waitJob(runtime, job.id, clampWaitSeconds(rest.waitSeconds, taskContext), taskContext)
    const content = [{ type: 'text', text: formatJob(final ?? job) }]
    if (includeImage && final?.status === 'done') content.push(...(await inlineImages(runtime, final)))
    return { content }
  }

  if (name === 'imagen_history') {
    const limit = Number(args?.limit)
    const payload = await apiFetch(runtime, '/api/history', {
      query: { limit: Number.isFinite(limit) ? Math.max(1, Math.round(limit)) : undefined },
    })
    return { content: [{ type: 'text', text: formatHistory(payload) }] }
  }

  if (name === 'imagen_cancel') {
    const jobId = String(args?.jobId ?? '').trim()
    if (!jobId) throw new ToolError('invalid_request', 'jobId 不能为空')
    const result = await apiFetch(runtime, '/api/job/cancel', { method: 'POST', body: { id: jobId } })
    return {
      content: [
        {
          type: 'text',
          text: `已取消 ${jobId}（${result?.disposition ?? 'unknown'}）`,
        },
      ],
    }
  }

  if (name === 'imagen_session') {
    const action = String(args?.action ?? 'status')
    if (action === 'start') {
      const body = {}
      if (args?.presetId) body.presetId = args.presetId
      for (const key of ['generationTier', 'variantId', 'runtimePlan']) if (args?.[key] !== undefined) body[key] = args[key]
      const result = await apiFetch(runtime, '/api/session/start', { method: 'POST', body, timeoutMs: 15 * 60000 })
      return { content: [{ type: 'text', text: formatSession({ session: result?.session }) }] }
    }
    if (action === 'stop') {
      const result = await apiFetch(runtime, '/api/session/stop', { method: 'POST', body: {} })
      return { content: [{ type: 'text', text: formatSession({ session: result?.session }) }] }
    }
    const state = await apiFetch(runtime, '/api/state')
    return { content: [{ type: 'text', text: formatSession(state) }] }
  }

  if (name === 'imagen_workshop') {
    const { rest, includeImage } = stripMcpArgs(args)
    const op = String(rest.op ?? '').trim()
    const rawPaths = Array.isArray(rest.paths) && rest.paths.length > 0
      ? rest.paths
      : (typeof rest.path === 'string' && rest.path.trim() ? [rest.path] : [])
    const targetPaths = rawPaths.map((p) => String(p ?? '').trim()).filter(Boolean)
    if (targetPaths.length === 0) throw new ToolError('invalid_request', '请提供 path 或 paths')

    if (op === 'vectorize') {
      const lines = []
      for (const imgPath of targetPaths) {
        const result = await apiFetch(runtime, '/api/workshop/vectorize', {
          method: 'POST',
          body: { path: imgPath },
          timeoutMs: 60000,
        })
        let savedTo = ''
        if (targetPaths.length === 1 && typeof rest.saveTo === 'string' && rest.saveTo.trim()) {
          const workspace = typeof runtime.workspace === 'string' ? runtime.workspace : ''
          const normalized = rest.saveTo.trim().replace(/\\/g, '/')
          const rawSave = normalized.endsWith('.svg') ? normalized : `${normalized}.svg`
          const baseDir = workspace ? resolve(workspace) : ''
          const abs = baseDir ? resolve(baseDir, rawSave) : ''
          const rel = baseDir ? relative(baseDir, abs).replace(/\\/g, '/') : ''
          if (
            !baseDir
            || isAbsolute(rawSave)
            || !rel
            || rel.startsWith('..')
            || isAbsolute(rel)
            || rel === 'outputs'
            || rel.startsWith('outputs/')
            || rel === '.aigc-studio'
            || rel.startsWith('.aigc-studio/')
          ) {
            throw new ToolError('invalid_request', 'saveTo 必须是工作区内合法相对路径')
          }
          await mkdir(dirname(abs), { recursive: true })
          await writeFile(abs, String(result?.svg ?? ''), 'utf8')
          savedTo = rel
        }
        lines.push(
          `- ${imgPath}：SVG 矢量化完成（${result?.width ?? '?'}×${result?.height ?? '?'}，${result?.bytes ?? 0} B` +
          `${savedTo ? `，已保存至 ${savedTo}` : ''}）`,
        )
      }
      return { content: [{ type: 'text', text: lines.join('\n') }] }
    }

    const waitBudgetMs = clampWaitSeconds(rest.waitSeconds, taskContext) * 1000
    const deadline = Date.now() + waitBudgetMs
    const submitted = []
    const lines = []
    for (const imgPath of targetPaths) {
      if (taskContext?.cancelled) break
      const body = { op, path: imgPath }
      if (typeof rest.model === 'string' && rest.model.trim()) body.model = rest.model.trim()
      if (rest.execution === 'local' || rest.execution === 'cloud') body.execution = rest.execution
      try {
        const res = await apiFetch(runtime, '/api/workshop/op', { method: 'POST', body, timeoutMs: 60000 })
        await trackTaskJob(taskContext, runtime, res?.jobId)
        submitted.push({ path: imgPath, jobId: res.jobId })
      } catch (error) {
        lines.push(`提交失败（${imgPath}）：${error?.message || String(error)}`)
      }
    }
    const content = []
    for (const item of submitted) {
      if (taskContext?.cancelled) break
      const remainSec = Math.max(0, Math.floor((deadline - Date.now()) / 1000))
      const job = remainSec > 0 ? await waitJob(runtime, item.jobId, remainSec, taskContext) : { id: item.jobId, status: 'queued' }
      lines.push(`${item.path} → ${formatJob(job)}`)
      if (includeImage && job?.status === 'done') content.push(...(await inlineImages(runtime, job)))
    }
    content.unshift({ type: 'text', text: lines.join('\n') || '没有提交任何工坊任务。' })
    return { content }
  }

  if (name === 'imagen_loras') {
    const source = typeof args?.source === 'string' ? args.source : 'all'
    const family = typeof args?.family === 'string' ? args.family.trim().toLowerCase() : ''
    const tokens = String(args?.keyword ?? '').toLowerCase().split(/[\s,，、;；/]+/).filter(Boolean)
    const limit = Number.isFinite(Number(args?.limit)) ? Math.max(1, Math.min(20, Math.round(Number(args.limit)))) : 10
    const matchTokens = (text) => tokens.length === 0 || tokens.every((t) => String(text).toLowerCase().includes(t))
    const sections = []

    if (source === 'all' || source === 'builtin') {
      const builtins = GAME_STYLE_LORAS.filter((item) => {
        if (item.id === 'none') return false
        if (family && family !== 'flux2') return false
        return matchTokens(`${item.id} ${item.label ?? ''} ${(item.tags ?? []).join(' ')} ${item.trigger ?? ''} ${item.description ?? ''}`)
      }).slice(0, limit)
      if (builtins.length > 0) {
        sections.push(
          `内置风格 LoRA（${builtins.length} 条）：\n` +
          builtins.map((item) => `- ${item.id}（推荐权重 ${item.scale}${item.trigger ? `，触发词：${item.trigger}` : ''}）：${item.description}`).join('\n'),
        )
      }
    }

    if (source === 'all' || source === 'local') {
      const payload = await apiFetch(runtime, '/api/local-gpu/loras').catch(() => ({ loras: [] }))
      const locals = (Array.isArray(payload?.loras) ? payload.loras : []).filter((item) => {
        const itemFamily = String(item?.family ?? '').toLowerCase()
        if (family && itemFamily && itemFamily !== family) return false
        return matchTokens(`${item.name ?? ''} ${item.assetId ?? ''} ${item.family ?? ''} ${(item.triggers ?? []).join(' ')} ${item.trigger ?? ''}`)
      }).slice(0, limit)
      if (locals.length > 0) {
        sections.push(
          `本地 LoRA 卡片（${locals.length} 条）：\n` +
          locals.map((item) => `- ${item.name || item.assetId}（assetId: ${item.assetId}，底座：${item.family || '未知'}）`).join('\n'),
        )
      }
    }

    if (source === 'all' || source === 'recipes') {
      const payload = await apiFetch(runtime, '/api/lora-recipes').catch(() => ({ recipes: [] }))
      const recipes = (Array.isArray(payload?.recipes) ? payload.recipes : []).filter((item) => {
        if (family && String(item?.family ?? '').toLowerCase() !== family) return false
        return matchTokens(`${item.name ?? ''} ${item.id ?? ''} ${item.basePresetId ?? ''} ${item.notes ?? ''}`)
      }).slice(0, limit)
      if (recipes.length > 0) {
        sections.push(
          `自定义 LoRA 配方（${recipes.length} 条）：\n` +
          recipes.map((item) => `- ${item.name}（id: ${item.id}，底座：${item.basePresetId || '未定'}，含 ${Array.isArray(item.loras) ? item.loras.length : 0} 个 LoRA）`).join('\n'),
        )
      }
    }

    return { content: [{ type: 'text', text: sections.join('\n\n') || '未找到匹配的 LoRA 或配方。' }] }
  }

  if (name === 'imagen_poses') {
    const sfw = args?.sfw !== false
    const tokens = String(args?.keyword ?? '').toLowerCase().split(/[\s,，、;；/]+/).filter(Boolean)
    const category = typeof args?.category === 'string' ? args.category.trim().toLowerCase() : ''
    const angle = typeof args?.angle === 'string' ? args.angle.trim() : ''
    const limit = Number.isFinite(Number(args?.limit)) ? Math.max(1, Math.min(20, Math.round(Number(args.limit)))) : 8
    const catalog = await apiFetch(runtime, '/api/poses/catalog', { query: { sfw: sfw ? '1' : '0' } })
    const groups = Array.isArray(catalog?.groups) ? catalog.groups : []
    const matched = groups.filter((group) => {
      if (category && !String(group.category ?? '').toLowerCase().includes(category)) return false
      const views = Array.isArray(group.views) ? group.views : []
      if (angle && !views.some((v) => v.angle === angle)) return false
      const haystack = `${group.name ?? ''} ${group.category ?? ''} ${group.system ?? ''} ${group.number ?? ''}`.toLowerCase()
      return tokens.length === 0 || tokens.every((t) => haystack.includes(t))
    })
    if (matched.length === 0) {
      return { content: [{ type: 'text', text: '未找到匹配的姿势，建议换更宽泛的中文动作词。' }] }
    }
    const shown = matched.slice(0, limit)
    const lines = [`匹配到 ${matched.length} 组姿势（展示前 ${shown.length} 组）：`]
    for (const group of shown) {
      const views = Array.isArray(group.views) ? group.views : []
      const viewText = views.filter((v) => !angle || v.angle === angle).map((v) => `${v.angle}:${v.id}`).join(' / ')
      lines.push(`- ${group.name}（${group.system} · ${group.category}） → ${viewText}`)
    }
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  }

  if (name === 'imagen_job_status') {
    const jobId = String(args?.jobId ?? '').trim()
    if (!jobId) throw new ToolError('invalid_request', 'jobId 不能为空')
    const job = await apiFetch(runtime, '/api/job', { query: { id: jobId } })
    return { content: [{ type: 'text', text: formatJob(job) }] }
  }

  throw new ToolError('unknown_tool', `未知工具：${name}`)
}

/** 流水线步骤工具 id → 队列算子名（来自 `shared/contract.js` 单源定义）。 */
const STEP_OP_OF_TOOL = WORKSHOP_PIPELINE.stepOpOfTool

// ---- 3D 与流水线 ---------------------------------------------------------

/**
 * 图生 3D（`imagen_mesh3d`）。
 *
 * 提交走 `POST /api/generate` 的 `tool: 'mesh3d'`；可选的 `optimizePreset` 在生成成功后
 * 再调一次 `POST /api/mesh3d/optimize`，把那一步的分数与后端一并回报。
 */
async function callMesh3d(runtime, args, includeImage, taskContext = null) {
  const sourcePath = typeof args?.path === 'string' ? args.path.trim() : ''
  if (!sourcePath) throw new ToolError('invalid_request', 'path 不能为空')
  const requestedMeshPath = typeof args?.meshPath === 'string' ? args.meshPath.trim() : ''
  const action = args?.action === 'paint' || (!args?.action && requestedMeshPath) ? 'paint' : 'generate'
  if (args?.action === 'generate' && requestedMeshPath) {
    throw new ToolError('invalid_request', 'action="generate" 不支持 meshPath；重烘焙贴图请传 action="paint"')
  }

  let body
  if (action === 'paint') {
    if (!requestedMeshPath) {
      throw new ToolError('invalid_request', 'action="paint" 需要提供 meshPath（outputs/ 内已有 .glb 白模路径）')
    }
    const meshBuffer = await apiFetchBinary(runtime, '/api/file', {
      query: { path: requestedMeshPath },
      timeoutMs: 60000,
    })
    if (meshBuffer.length < 20 || meshBuffer.readUInt32LE(0) !== 0x46546c67) {
      throw new ToolError('invalid_request', `meshPath 不是合法的 GLB 容器：${requestedMeshPath}`)
    }
    if (meshBuffer.length > MESH3D.paint.maxMeshBytes) {
      const limitMb = Math.round((MESH3D.paint.maxMeshBytes / 1024 / 1024) * 10) / 10
      throw new ToolError('invalid_request', `网格文件超过 ${limitMb} MB 上限`)
    }
    const mesh = {
      model: typeof args?.presetId === 'string' && args.presetId.trim() ? args.presetId.trim() : MESH3D.paint.model,
      mesh_b64: meshBuffer.toString('base64'),
    }
    if (args?.targetFaces !== undefined) mesh.targetFaces = args.targetFaces
    if (args?.seed !== undefined) mesh.seed = args.seed
    body = { tool: MESH3D.paint.op, reference: { path: sourcePath }, mesh3d: mesh, waitSeconds: 0, autoStart: true }
    if (typeof args?.saveTo === 'string' && args.saveTo.trim()) body.saveTo = args.saveTo.trim()
  } else {
    body = { tool: 'mesh3d', reference: { path: sourcePath }, waitSeconds: 0, autoStart: true }
    const mesh = {}
    if (typeof args.presetId === 'string' && args.presetId.trim()) mesh.model = args.presetId.trim()
    if (args.targetFaces !== undefined) mesh.targetFaces = args.targetFaces
    if (args.texture !== undefined) mesh.texture = args.texture
    if (args.seed !== undefined) mesh.seed = args.seed
    if (Object.keys(mesh).length > 0) body.mesh3d = mesh
    if (typeof args.saveTo === 'string' && args.saveTo.trim()) body.saveTo = args.saveTo.trim()
  }

  const job = await apiFetch(runtime, '/api/generate', { method: 'POST', body, timeoutMs: 60000 })
  await trackTaskJob(taskContext, runtime, job?.id)
  if (taskContext?.cancelled) {
    return { content: [{ type: 'text', text: `任务 ${job?.id ?? ''} 已取消` }] }
  }
  const final = await waitJob(runtime, job.id, clampWaitSeconds(args?.waitSeconds, taskContext), taskContext)
  const lines = [formatJob(final ?? job)]
  const content = []

  const meshPath = final?.output?.images?.[0]?.path
  if (meshPath && typeof args.optimizePreset === 'string' && args.optimizePreset.trim() && final?.status === 'done') {
    const optimizeBody = { path: meshPath, preset: args.optimizePreset.trim() }
    if (args.optimizeTargetFaces !== undefined) optimizeBody.targetFaces = args.optimizeTargetFaces
    if (args.normalizeScale !== undefined) optimizeBody.normalizeScale = args.normalizeScale
    try {
      const optimized = await apiFetch(runtime, '/api/mesh3d/optimize', {
        method: 'POST',
        body: optimizeBody,
        timeoutMs: 180000,
      })
      const report = optimized?.report ?? {}
      lines.push(
        `游戏资产已生成：${optimized?.entry?.image?.path ?? '—'}` +
          `（${report.originalFaces ?? '?'} → ${report.finalFaces ?? '?'} 面，后端 ${report.backend ?? '?'}` +
          `${report.decimated === false ? '，面数已在目标范围内未减面' : ''}）`,
      )
    } catch (error) {
      // 后处理失败不改写已成功的 3D 结果：原始模型仍然可用。
      lines.push(`游戏资产后处理失败：${error?.message || String(error)}（原始模型已保留）`)
    }
  }

  content.push({ type: 'text', text: lines.join('\n') })
  if (includeImage && final?.status === 'done') content.push(...(await inlineImages(runtime, final)))
  return { content }
}

/** 视频生成与多镜头拼接（`imagen_video`）。 */
async function callVideo(runtime, args, taskContext = null) {
  const action = args?.action === 'concat' ? 'concat' : 'generate'
  if (action === 'concat') {
    const paths = Array.isArray(args?.paths) ? args.paths.map((item) => String(item ?? '').trim()).filter(Boolean) : []
    if (paths.length < 2) throw new ToolError('invalid_request', 'action="concat" 至少需要 2 段视频路径')
    const merged = await apiFetch(runtime, '/api/video/concat', {
      method: 'POST',
      body: {
        paths,
        ...(typeof args?.title === 'string' && args.title.trim() ? { title: args.title.trim() } : {}),
        ...(args?.totalDuration !== undefined ? { totalDuration: args.totalDuration } : {}),
      },
      timeoutMs: 180000,
    })
    const image = merged?.entry?.image
    const lines = [
      `视频拼接完成（${merged?.count ?? paths.length} 段 · ${merged?.mode === 'copy' ? '无损流拷贝' : '兼容重编码'}）：`,
      ...(image?.path ? [`- ${image.path}（${image.width ?? '?'}×${image.height ?? '?'}${image.duration != null ? ` · ${image.duration}s` : ''}）`] : []),
    ]
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  }

  const prompt = typeof args?.prompt === 'string' ? args.prompt.trim() : ''
  if (!prompt) throw new ToolError('invalid_request', 'action="generate" 时 prompt 不能为空')
  const body = withPresetProvider({
    tool: 'video',
    prompt,
    ...(args?.negativePrompt !== undefined ? { negativePrompt: args.negativePrompt } : {}),
    ...(typeof args?.presetId === 'string' && args.presetId.trim() ? { presetId: args.presetId.trim() } : {}),
    ...(typeof args?.provider === 'string' && args.provider.trim() ? { provider: args.provider.trim() } : {}),
    ...(Array.isArray(args?.references) && args.references.length > 0 ? { references: args.references } : {}),
    ...(typeof args?.ratio === 'string' && args.ratio.trim() ? { ratio: args.ratio.trim() } : {}),
    ...(typeof args?.resolution === 'string' && args.resolution.trim() ? { resolution: args.resolution.trim() } : {}),
    ...(args?.duration !== undefined ? { duration: args.duration } : {}),
    ...(typeof args?.videoMode === 'string' && args.videoMode.trim() ? { videoMode: args.videoMode.trim() } : {}),
    ...(args?.videoFps !== undefined ? { videoFps: args.videoFps } : {}),
    ...(args?.videoNumFrames !== undefined ? { videoNumFrames: args.videoNumFrames } : {}),
    ...(args?.seed !== undefined ? { seed: args.seed } : {}),
    ...(typeof args?.saveTo === 'string' && args.saveTo.trim() ? { saveTo: args.saveTo.trim() } : {}),
    waitSeconds: 0,
    autoStart: true,
  })
  const job = await apiFetch(runtime, '/api/generate', { method: 'POST', body, timeoutMs: 60000 })
  await trackTaskJob(taskContext, runtime, job?.id)
  if (taskContext?.cancelled) {
    return { content: [{ type: 'text', text: `任务 ${job?.id ?? ''} 已取消` }] }
  }
  const final = await waitJob(runtime, job.id, clampWaitSeconds(args?.waitSeconds, taskContext), taskContext)
  return { content: [{ type: 'text', text: formatJob(final ?? job) }] }
}

/**
 * 批量流水线（`imagen_pipeline`）：逐张按预设步骤链执行。
 *
 * MCP 侧不重复实现编排：Host 的 `/api/workshop/op` 与 `/api/workshop/vectorize` 是仅有的
 * 两个执行入口，这里只负责按 `WORKSHOP_PIPELINE` 的步骤顺序把它们串起来，
 * 并在需要接下一步时等任务产出真实路径。
 */
async function callPipeline(runtime, args, taskContext = null) {
  const presetId = String(args?.presetId ?? '').trim()
  const preset = WORKSHOP_PIPELINE.presets.find((item) => item.id === presetId)
  if (!preset) {
    throw new ToolError(
      'invalid_request',
      `未知流水线预设 ${presetId}（可用：${WORKSHOP_PIPELINE.presets.map((item) => item.id).join(' / ')}）`,
    )
  }
  const paths = [...new Set((Array.isArray(args?.paths) ? args.paths : [])
    .map((item) => String(item ?? '').trim())
    .filter(Boolean))]
  if (paths.length === 0) throw new ToolError('invalid_request', 'paths 不能为空')
  if (paths.length > WORKSHOP_PIPELINE.maxImages) {
    throw new ToolError('invalid_request', `单次流水线最多 ${WORKSHOP_PIPELINE.maxImages} 张作品`)
  }

  const budget = clampWaitSeconds(args?.waitSeconds, taskContext)
  const deadline = Date.now() + budget * 1000
  const lines = [`流水线「${preset.label?.zh || preset.id}」：${paths.length} 张`]
  let succeeded = 0
  let failed = 0
  let pending = 0
  let deadlineHit = false

  for (const imagePath of paths) {
    if (taskContext?.cancelled) break
    if (deadlineHit) {
      failed += 1
      lines.push(`- ${imagePath}：等待预算用尽，未开始处理`)
      continue
    }
    let currentPath = imagePath
    let record = null
    for (const step of preset.steps) {
      if (taskContext?.cancelled) break
      try {
        if (step.op === 'vectorize') {
          const vectorized = await apiFetch(runtime, '/api/workshop/vectorize', {
            method: 'POST',
            body: { path: currentPath },
            timeoutMs: 60000,
          })
          record = { ok: true, text: `SVG（${vectorized?.width ?? '?'}×${vectorized?.height ?? '?'}，${vectorized?.bytes ?? 0} B）` }
          break
        }
        const body = { op: STEP_OP_OF_TOOL[step.op], path: currentPath }
        if (args?.execution === 'local' || args?.execution === 'cloud') body.execution = args.execution
        const submitted = await apiFetch(runtime, '/api/workshop/op', { method: 'POST', body, timeoutMs: 60000 })
        await trackTaskJob(taskContext, runtime, submitted?.jobId)
        if (taskContext?.cancelled) {
          record = { ok: false, text: `已取消于 ${step.op}` }
          break
        }
        const remainSec = Math.max(0, Math.floor((deadline - Date.now()) / 1000))
        if (remainSec <= 0) {
          deadlineHit = true
          record = { ok: false, pending: true, text: `任务 ${submitted.jobId} 已提交（预算用尽，未等待完成）` }
          break
        }
        const job = await waitJob(runtime, submitted.jobId, remainSec, taskContext)
        if (job?.status === 'failed' || job?.status === 'cancelled') {
          record = { ok: false, text: `失败于 ${step.op}（${job?.error?.message || job.status}）` }
          break
        }
        const produced = job?.output?.images?.[0]?.path
        if (!produced) {
          deadlineHit = true
          record = { ok: false, pending: true, text: `任务 ${submitted.jobId} 未在预算内完成` }
          break
        }
        currentPath = produced
        record = { ok: true, text: `${step.op} → ${produced}` }
      } catch (error) {
        record = { ok: false, text: `失败于 ${step.op}（${error?.message || String(error)}）` }
        break
      }
    }
    if (record?.ok) succeeded += 1
    else if (record?.pending) pending += 1
    else failed += 1
    lines.push(`- ${imagePath}：${record?.text ?? '没有可执行步骤'}`)
  }

  lines.push(pending > 0 ? `完成 ${succeeded} 张，失败 ${failed} 张，进行中 ${pending} 张` : `完成 ${succeeded} 张，失败 ${failed} 张`)
  return { content: [{ type: 'text', text: lines.join('\n') }] }
}

// ---- MCP Tasks（async task handles） -------------------------------------

/**
 * 进程内任务表（`io.modelcontextprotocol/tasks` 语义）。
 *
 * 为什么放在 MCP 进程而不是 Host：任务句柄的生存期与客户端连接一致，而 Host 的
 * `jobId` 是另一套（可持久化、跨重启）的标识。这一层只是「把一次长 tools/call 变成
 * 可轮询的句柄」，不必也不该进 Host 的队列状态。
 *
 * 状态取值与 MCP `TaskStatusSchema` 一致，不另造词。
 */
const taskStore = new Map()

function pruneTasks() {
  const cutoff = Date.now() - MCP_TASKS.ttlMs
  for (const [taskId, task] of taskStore) {
    const terminal = MCP_TASKS.terminalStatuses.includes(task.status)
    if (terminal && task.finishedAtMs < cutoff) taskStore.delete(taskId)
  }
  // 硬上限：即使全部未完成，也不能让任务表无限增长。
  while (taskStore.size > MCP_TASKS.maxTasks) {
    const oldest = taskStore.keys().next().value
    if (oldest === undefined) break
    taskStore.delete(oldest)
  }
}

function taskView(task) {
  return {
    taskId: task.taskId,
    status: task.status,
    ttl: MCP_TASKS.ttlMs,
    createdAt: task.createdAt,
    lastUpdatedAt: task.lastUpdatedAt,
    pollInterval: MCP_TASKS.pollIntervalMs,
    ...(task.statusMessage ? { statusMessage: task.statusMessage } : {}),
  }
}

/** 把一次工具调用放到后台执行，立即返回任务句柄。 */
function startTask(name, args, options, { precompleted = null } = {}) {
  pruneTasks()
  const taskId = `task_${randomBytes(6).toString('hex')}`
  const now = new Date().toISOString()
  let resolveDone = () => {}
  const donePromise = precompleted
    ? Promise.resolve()
    : new Promise((resolve) => {
        resolveDone = resolve
      })
  const taskContext = precompleted
    ? null
    : {
        isAsyncTask: true,
        cancelled: false,
        runtime: null,
        jobIds: new Set(),
        abortController: new AbortController(),
        task: null,
      }
  const task = {
    taskId,
    name,
    status: precompleted ? 'completed' : 'working',
    createdAt: now,
    lastUpdatedAt: now,
    finishedAtMs: precompleted ? Date.now() : 0,
    result: precompleted,
    error: null,
    statusMessage: '',
    taskContext,
    donePromise,
    resolveDone,
  }
  if (taskContext) taskContext.task = task
  taskStore.set(taskId, task)
  if (precompleted) return taskView(task)
  log(`task ${taskId} started for ${name}`)
  void (async () => {
    try {
      const result = await callTool(name, args, options, taskContext)
      // 取消后不覆写终态：防止后台回调把已 cancelled 的任务改写回 completed。
      if (task.status === 'cancelled') return
      task.result = result
      task.status = 'completed'
    } catch (error) {
      if (task.status === 'cancelled') return
      task.status = 'failed'
      task.error = { code: error?.code ?? 'tool_failed', message: error?.message ?? String(error) }
      task.statusMessage = task.error.message
      log(`task ${taskId} failed: ${task.error.code} ${task.error.message}`)
    } finally {
      if (task.status !== 'cancelled') {
        task.lastUpdatedAt = new Date().toISOString()
        task.finishedAtMs = Date.now()
      }
      task.resolveDone()
    }
  })()
  return taskView(task)
}

/**
 * `tasks/get`：返回任务状态；完成时附上原工具结果（兼容既有轮询方，标准结果负载另见 `tasks/result`）。
 *
 * 任务不存在（从未创建或已过 ttl）按 not_found 报，不返回一个伪造的 working。
 */
function getTask(taskId) {
  pruneTasks()
  const task = taskStore.get(String(taskId ?? ''))
  if (!task) return null
  const view = taskView(task)
  if (task.status === 'completed') return { ...view, result: task.result }
  if (task.status === 'failed') return { ...view, error: task.error }
  return view
}

/**
 * `tasks/result`：按 MCP Tasks 协议返回原工具调用的 CallToolResult 负载。
 *
 * 若任务仍在运行，等待其到达终态后再返回。
 */
async function getTaskResult(taskId) {
  pruneTasks()
  const task = taskStore.get(String(taskId ?? ''))
  if (!task) throw new Error(`未知任务：${taskId}`)
  if (!MCP_TASKS.terminalStatuses.includes(task.status)) {
    await task.donePromise
  }
  if (task.status === 'cancelled') throw new Error(`任务已取消：${taskId}`)
  if (task.status === 'failed') {
    const code = task.error?.code ?? 'tool_failed'
    const message = task.error?.message ?? '任务执行失败'
    return { content: [{ type: 'text', text: `${code}: ${message}` }], isError: true }
  }
  return task.result
}

/** `tasks/cancel`：标记取消并联动调用 Host `POST /api/job/cancel` 中止底层 GPU 任务。 */
async function cancelTask(taskId) {
  pruneTasks()
  const task = taskStore.get(String(taskId ?? ''))
  if (!task) return null
  if (MCP_TASKS.terminalStatuses.includes(task.status)) return taskView(task)
  task.status = 'cancelled'
  if (task.taskContext) {
    task.taskContext.cancelled = true
    task.taskContext.abortController?.abort()
  }
  const jobIds = task.taskContext ? [...task.taskContext.jobIds] : []
  const runtime = task.taskContext?.runtime ?? null
  if (runtime && jobIds.length > 0) {
    await Promise.allSettled(jobIds.map((jobId) => cancelHostJob(runtime, jobId)))
  }
  task.statusMessage = jobIds.length > 0
    ? `已由客户端取消，并已向 Host 发送取消请求（${jobIds.join(', ')}）`
    : '已由客户端取消（等待提交返回后自动中止 Host 任务）'
  task.lastUpdatedAt = new Date().toISOString()
  task.finishedAtMs = Date.now()
  task.resolveDone?.()
  return taskView(task)
}

function listTasks() {
  pruneTasks()
  return [...taskStore.values()].map(taskView)
}

// ---- MCP 装配 -----------------------------------------------------------

/** 工具列表：在共享规格上追加 MCP 专属的 `includeImage`（不进入本地 API 参数）。 */
function listTools() {
  return TOOL_SPECS.map((spec) => {
    if (!['imagen_generate', 'imagen_batch', 'imagen_upscale', 'imagen_workshop', 'imagen_mesh3d'].includes(spec.name)) {
      return { name: spec.name, description: spec.description, inputSchema: spec.parameters }
    }
    const parameters = {
      ...spec.parameters,
      properties: {
        ...spec.parameters.properties,
        includeImage: {
          type: 'boolean',
          description: '可选：返回图片内容块（base64），默认关闭以避免几 MB 的图片卡住客户端',
        },
      },
    }
    return { name: spec.name, description: spec.description, inputSchema: parameters }
  })
}

// ---- MCP Prompts & Resources --------------------------------------------

const MCP_RESOURCES = Object.freeze([
  {
    uri: 'aigc://workspace/history',
    name: 'workspace-history',
    title: '最近生成历史',
    description: '当前工作区最近 20 条作品记录（路径、预设、尺寸、种子与提示词）',
    mimeType: 'application/json',
  },
  {
    uri: 'aigc://session/state',
    name: 'session-state',
    title: '工作台与算力会话状态',
    description: '当前工作区、算力来源、GPU 会话与队列只读快照',
    mimeType: 'application/json',
  },
  {
    uri: 'aigc://models/catalog',
    name: 'models-catalog',
    title: '可用模型目录',
    description: '当前可见的图像、视频与 3D 模型预设目录（含能力位与默认参数）',
    mimeType: 'application/json',
  },
])

function listPrompts() {
  return AGENT_SKILLS.map((skill) => ({
    name: skill.id,
    title: skill.title,
    description: skill.summary,
    arguments: [
      {
        name: 'goal',
        description: '可选：补充你的具体创作目标、主体描述或约束条件',
        required: false,
      },
    ],
  }))
}

function getPrompt(name, args = {}) {
  const skill = agentSkillById(name)
  if (!skill) {
    throw new ToolError('not_found', `未知 Prompt 技能：${String(name ?? '')}（可用：${AGENT_SKILLS.map((item) => item.id).join(' / ')}）`)
  }
  const goal = typeof args?.goal === 'string' ? args.goal.trim() : ''
  const text = goal ? `${skill.guide}\n\n当前创作目标：${goal}` : skill.guide
  return {
    description: skill.title,
    messages: [
      {
        role: 'user',
        content: { type: 'text', text },
      },
    ],
  }
}

async function readResource(uri, options) {
  const target = String(uri ?? '').trim()
  if (target === 'aigc://workspace/history') {
    const runtime = await loadRuntime(options)
    const history = await apiFetch(runtime, '/api/history', { query: { limit: '20', offset: '0' } })
    const items = Array.isArray(history?.items) ? history.items : []
    return {
      contents: [
        {
          uri: target,
          mimeType: 'application/json',
          text: JSON.stringify({ total: history?.total ?? items.length, items }, null, 2),
        },
      ],
    }
  }
  if (target === 'aigc://session/state') {
    const runtime = await loadRuntime(options)
    const state = await apiFetch(runtime, '/api/state')
    const snapshot = {
      version: state?.version ?? APP_VERSION,
      protocol: state?.protocol ?? null,
      provider: state?.provider ?? state?.settings?.provider ?? null,
      workspace: state?.workspace ?? null,
      session: state?.session ?? null,
      queue: state?.queue ?? null,
    }
    return {
      contents: [
        {
          uri: target,
          mimeType: 'application/json',
          text: JSON.stringify(snapshot, null, 2),
        },
      ],
    }
  }
  if (target === 'aigc://models/catalog') {
    let presets = null
    try {
      const runtime = await loadRuntime(options)
      const state = await apiFetch(runtime, '/api/state', { timeoutMs: 5000 })
      if (Array.isArray(state?.presets) && state.presets.length > 0) presets = state.presets
    } catch {
      presets = null
    }
    if (!presets) {
      presets = [
        ...publicPresets(),
        ...allCloudPresetsFor(null, { includeAllBuiltins: true }),
      ]
    }
    const summarized = presets.map((preset) => ({
      id: preset.id,
      label: preset.label,
      family: preset.family,
      mediaType: preset.mediaType === 'video' ? 'video' : 'image',
      supportsReference: preset.supportsReference === true,
      supportsImg2Img: preset.supportsImg2Img === true,
      supportsNegative: preset.supportsNegative === true,
      providers: Array.isArray(preset.providers) ? preset.providers : [],
      steps: preset.steps ?? null,
      cfg: preset.cfg ?? null,
    }))
    return {
      contents: [
        {
          uri: target,
          mimeType: 'application/json',
          text: JSON.stringify({ presets: summarized, mesh3dModels: MESH3D.models }, null, 2),
        },
      ],
    }
  }
  throw new ToolError('not_found', `未知资源 URI：${target}`)
}

async function runStdio(options) {
  const server = new Server(
    { name: SERVER_NAME, version: APP_VERSION },
    {
      capabilities: {
        tools: {},
        prompts: {},
        resources: {},
        // 异步任务层（Phase 1.2）：长耗时工具可以返回任务句柄，客户端改用 tasks/get 轮询。
        // `requests.tools.call` 是 SDK 判定「服务器支持把 tools/call 任务化」的唯一依据
        // （见 @modelcontextprotocol/sdk 的 assertToolsCallTaskCapability），缺了它客户端会拒绝发 task 参数。
        tasks: { requests: { tools: { call: {} } }, list: {}, cancel: {} },
      },
    },
  )

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listTools() }))
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: listPrompts() }))
  server.setRequestHandler(GetPromptRequestSchema, async (request) => (
    getPrompt(request.params?.name, request.params?.arguments ?? {})
  ))
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: MCP_RESOURCES }))
  server.setRequestHandler(ReadResourceRequestSchema, async (request) => (
    await readResource(request.params?.uri, options)
  ))

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = String(request.params?.name ?? '')
    const args = request.params?.arguments ?? {}
    // 客户端显式要求任务化执行（MCP 的 `task` 参数）时返回句柄，而不是阻塞到超时。
    // 协议要求「带 task 请求 → 必须回 CreateTaskResult」，因此查询类工具也要包一层，
    // 只是它们的任务在返回前就已经完成。
    const wantsTask = Boolean(request.params?.task)
    if (wantsTask) {
      if (MCP_TASKS.asyncToolNames.includes(name)) {
        return { task: startTask(name, args, options) }
      }
      try {
        const result = await callTool(name, args, options)
        return { task: startTask(name, args, options, { precompleted: result }) }
      } catch (error) {
        const code = error?.code ?? 'tool_failed'
        const message = error?.message ?? String(error)
        log(`${name} failed: ${code} ${message}`)
        const failed = {
          content: [{ type: 'text', text: `${code}: ${message}` }],
          isError: true,
        }
        return { task: startTask(name, args, options, { precompleted: failed }) }
      }
    }
    try {
      return await callTool(name, args, options)
    } catch (error) {
      const code = error?.code ?? 'tool_failed'
      const message = error?.message ?? String(error)
      log(`${name} failed: ${code} ${message}`)
      return {
        content: [{ type: 'text', text: `${code}: ${message}` }],
        isError: true,
      }
    }
  })

  server.setRequestHandler(GetTaskRequestSchema, async (request) => {
    const view = getTask(request.params?.taskId)
    if (!view) throw new Error(`未知任务：${request.params?.taskId}`)
    return view
  })

  server.setRequestHandler(GetTaskPayloadRequestSchema, async (request) => {
    return await getTaskResult(request.params?.taskId)
  })

  server.setRequestHandler(CancelTaskRequestSchema, async (request) => {
    const view = await cancelTask(request.params?.taskId)
    if (!view) throw new Error(`未知任务：${request.params?.taskId}`)
    return view
  })

  server.setRequestHandler(ListTasksRequestSchema, async () => ({ tasks: listTasks() }))

  await server.connect(new StdioServerTransport())
  log(`ready（runtime=${runtimePathOf(options)}）`)
}

function printConfig(options) {
  const config = {
    mcpServers: {
      [SERVER_NAME]: {
        command: 'node',
        args: [join(HERE, 'server.mjs')],
        env: { AIGC_STUDIO_DATA_DIR: options.dataDir ? resolve(options.dataDir) : defaultDataDir() },
      },
    },
  }
  process.stdout.write(`${JSON.stringify(config, null, 2)}\n`)
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    process.stderr.write(
      'AIGC Studio MCP Server\n' +
        '  node mcp/server.mjs                 stdio 服务\n' +
        '  node mcp/server.mjs --print-config  打印 Claude Desktop / Cursor 配置\n' +
        '  --runtime <path>                   指定 runtime.json\n' +
        '  --data-dir <path>                  指定应用数据目录\n',
    )
    return
  }
  if (options.printConfig) {
    printConfig(options)
    return
  }
  await runStdio(options)
}

main().catch((error) => {
  log(`fatal: ${error?.stack ?? error}`)
  process.exit(1)
})


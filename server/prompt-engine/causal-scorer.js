/**
 * 白盒单步因果差分 `Δε` 宿主客户端。
 *
 * 职责：
 *  - 接收 `post-eval.js` 传入的从句列表；
 *  - 读取同目录 `meta.json` 识别图片来源（Diffusers Worker 还是本机 `sd-server`）；
 *  - 构造删词提示词 `ablated_prompts`（P \ c_i），按通道分别请求：
 *    1. Diffusers Worker：`POST /attribution_delta`；
 *    2. 本机 `sd-server`：检查探针潜变量文件是否存在，存在时调用 `POST /sdcpp/v1/attribution/delta`
 *       执行单步因果差分（底层复用 DGL 组件缓存与 `attribution::causal_delta` 算子）；
 *  - 复用 `shouldYield` 显存让路机制：生图队列运行中时直接跳过并返回 `null`；
 *  - 支持外部 `AbortSignal`：客户端断开后停止发起下一步，并丢弃在途响应；
 *  - 任何不可用情况（`LatentsUnavailable`、快照缺失/过期、Worker 离线、未打补丁 `sd-server`、
 *    HTTP/网络异常、分母退化）均优雅返回 `null`，由 `post-eval.js` 自动回退热力图峰值或跳过。
 *
 * @module server/prompt-engine/causal-scorer
 */

import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'

import { createLogger } from '../log.js'
import { getActiveLocalGpuEndpoint } from '../providers/local-gpu.js'

const defaultLog = createLogger({ scope: 'prompt-causal-scorer' })

/** Worker 与 sd.cpp 补丁共同约定的单次删词上限。 */
export const MAX_ABLATED_CLAUSES = 8

/**
 * 本机 `sd-server`（尤其 Intel/AMD 核显 + `--params-backend disk`）单次归因预算。
 *
 * 每个探针步都会先编码 P / P\c_i，再为每条删词各跑一次完整 UNet 前向；
 * 2 步 × 8 段在核显上就是 3–6 分钟的后台计算。默认只取离成品最近的一个探针步、
 * 最多 4 段从句，把单次点击压到可取消、可等待的量级；需要更细粒度时由调用方显式提高。
 *
 * 断开 HTTP 只能让 Host 停止等待并丢弃结果；已经进入 DGL 算子的当前单步仍会跑完，
 * 因为 C++ `run_causal_delta` 内部没有协作取消点。预算缩小后，最坏残留从“多步 × 8 段”
 * 降为“单步 × 4 段”；要提前中断当前单步，需要在补丁里轮询取消标志并重编 `sd-server`。
 */
export const LOCAL_SD_SERVER_PROBE_STEPS = 1
export const LOCAL_MAX_ABLATED_CLAUSES = 4

const DEFAULT_TIMEOUT_MS = 30_000
const LOCAL_SD_SERVER_TIMEOUT_MS = 180_000
const WORKER_PROVIDERS = new Set(['kaggle', 'colab', 'worker', 'salad', 'vast'])
const NON_WHITEBOX_PROVIDERS = new Set(['image-api', 'import'])
const STEP_INDEX_RE = /\.step(\d+)\.latents\.bin$/i

/**
 * 构造删词提示词列表（P \ c_i），保持与原从句下标的映射。
 *
 * Worker 与 sd.cpp 都拒绝空字符串；当整条提示词只有 1 段从句时，删词后为空串
 * （此时 P \ c_0 = ∅，无法再做有效差分），直接跳过该条。
 */
export function buildAblatedPrompts(clauses, allClauses = [], fallbackPrompt = '') {
  if (!Array.isArray(clauses) || clauses.length === 0) return []
  const fullList = Array.isArray(allClauses) ? allClauses : []
  const rawPrompt = String(fallbackPrompt ?? '')
  const targets = []

  for (const clause of clauses) {
    if (targets.length >= MAX_ABLATED_CLAUSES) break
    if (!clause || !Number.isFinite(Number(clause.index))) continue
    const clauseIndex = Number(clause.index)
    let ablated = ''

    if (fullList.length > 0) {
      ablated = fullList
        .filter((_, idx) => idx !== clauseIndex)
        .map((item) => String(item?.text ?? '').trim())
        .filter(Boolean)
        .join(', ')
    } else if (rawPrompt && Number.isFinite(clause.from) && Number.isFinite(clause.to)) {
      const before = rawPrompt.slice(0, clause.from).replace(/[\s,，]+$/, '')
      const after = rawPrompt.slice(clause.to).replace(/^[\s,，]+/, '')
      ablated = [before, after].filter(Boolean).join(', ')
    }

    const trimmed = ablated.trim()
    if (!trimmed) continue
    targets.push({ clauseIndex, ablatedPrompt: trimmed })
  }

  return targets
}

/** 读取图片同目录 `meta.json`；不存在或损坏时返回 `null`。 */
export async function readImageMeta(imagePath) {
  if (typeof imagePath !== 'string' || !imagePath) return null
  const metaPath = join(dirname(imagePath), 'meta.json')
  try {
    const raw = await readFile(metaPath, 'utf8')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/** 根据 `meta.json` 识别图片来源通道：`local-gpu` / `worker` / `none`。 */
export function detectSourceKind(meta) {
  if (!meta || typeof meta !== 'object') return 'none'
  if (meta.imported === true || meta.source === 'import') return 'none'
  const provider = typeof meta.provider === 'string' ? meta.provider.trim().toLowerCase() : ''
  if (provider === 'local-gpu') return 'local-gpu'
  if (NON_WHITEBOX_PROVIDERS.has(provider)) return 'none'
  if (WORKER_PROVIDERS.has(provider)) return 'worker'
  if (typeof meta.jobId === 'string' && meta.jobId.trim()) return 'worker'
  return 'none'
}

/** 在 `meta.images` 里定位当前成品图的序号与记录。 */
function locateImageRecord(imagePath, meta) {
  const file = basename(imagePath)
  const list = Array.isArray(meta?.images) ? meta.images : []
  const idx = list.findIndex((item) => item && item.file === file)
  if (idx >= 0) return { taskIndex: idx, record: list[idx] }
  return { taskIndex: 0, record: list[0] ?? null }
}

/** 从文件名里提取探针步号用于升序排列（early 在前，mid/late 在后）。 */
function stepSortKey(filePath) {
  const match = STEP_INDEX_RE.exec(basename(filePath))
  return match ? Number(match[1]) : 0
}

/**
 * 查找本机 `sd-server` 探针潜变量文件（`*.latents.bin`）。
 *
 * 查找顺序：
 *  1. `meta.json` 或当前图片记录里显式登记的 `latentsPaths` / `latentsPath`；
 *  2. 成品图同目录及 `attribution-latents/` 子目录下的 `*.latents.bin`
 *     （优先匹配 `<stem>.` 或 `<jobId>.` 前缀，否则收录同 job 目录下的探针文件）。
 * 最多返回 2 个时间步（首尾，对应 early / mid）。
 */
export async function findSdCppProbeLatents(imagePath, meta = null) {
  if (typeof imagePath !== 'string' || !imagePath) return []
  const { record } = locateImageRecord(imagePath, meta)
  const explicit = []
  for (const source of [record?.latentsPaths, meta?.latentsPaths]) {
    if (Array.isArray(source)) {
      for (const item of source) {
        if (typeof item === 'string' && item.trim() && existsSync(item.trim())) {
          explicit.push(item.trim())
        }
      }
    }
  }
  for (const single of [record?.latentsPath, meta?.latentsPath]) {
    if (typeof single === 'string' && single.trim() && existsSync(single.trim())) {
      explicit.push(single.trim())
    }
  }
  if (explicit.length > 0) {
    const unique = [...new Set(explicit)].sort((a, b) => stepSortKey(a) - stepSortKey(b))
    return unique.length > 2 ? [unique[0], unique[unique.length - 1]] : unique
  }

  const dir = dirname(imagePath)
  const stem = basename(imagePath, extname(imagePath))
  const jobId = typeof meta?.jobId === 'string' ? meta.jobId.trim() : ''
  const searchDirs = [dir, join(dir, 'attribution-latents')]
  const allFound = []

  for (const folder of searchDirs) {
    if (!existsSync(folder)) continue
    let entries = []
    try {
      entries = await readdir(folder)
    } catch {
      continue
    }
    for (const name of entries) {
      if (name.toLowerCase().endsWith('.latents.bin')) {
        allFound.push(join(folder, name))
      }
    }
  }

  if (allFound.length === 0) return []
  const prefixes = [stem, jobId].filter(Boolean).map((p) => `${p.toLowerCase()}.`)
  const matched = allFound.filter((filePath) => {
    const lower = basename(filePath).toLowerCase()
    return prefixes.some((prefix) => lower.startsWith(prefix))
  })
  const picked = (matched.length > 0 ? matched : allFound).sort((a, b) => stepSortKey(a) - stepSortKey(b))
  return picked.length > 2 ? [picked[0], picked[picked.length - 1]] : picked
}

/** 将 DGL 算子返回的 64×64 浮点差分图（值域 0..1）量化为 uint8 base64。 */
export function encodeFloatGridToBase64(mapValue) {
  if (typeof mapValue === 'string') return mapValue
  const raw = Array.isArray(mapValue)
    ? mapValue.flat(Infinity)
    : Array.isArray(mapValue?.data)
      ? mapValue.data
      : null
  if (!raw || raw.length === 0) return ''
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i += 1) {
    const n = Number(raw[i])
    const clamped = Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0
    bytes[i] = Math.round(clamped * 255)
  }
  return Buffer.from(bytes).toString('base64')
}

/** 构造发往 `sd-server` `POST /sdcpp/v1/attribution/delta` 的请求体。 */
export function buildSdCppDglRequest({
  prompt,
  negativePrompt = '',
  ablatedPrompts,
  cfgScale = 1.0,
  width = 1024,
  height = 1024,
  latentsPath,
}) {
  return {
    prompt: String(prompt ?? ''),
    negative_prompt: String(negativePrompt ?? ''),
    ablated_prompts: [...ablatedPrompts],
    cfg_scale: Number.isFinite(Number(cfgScale)) ? Number(cfgScale) : 1.0,
    width: Number.isFinite(Number(width)) && Number(width) > 0 ? Number(width) : 1024,
    height: Number.isFinite(Number(height)) && Number(height) > 0 ? Number(height) : 1024,
    latents: String(latentsPath ?? ''),
  }
}

/** 解析 `sd-server` DGL `attribution::causal_delta` 响应；退化或结构不符时返回 `null`。 */
export function parseSdCppDglResponse(payload, targets) {
  if (!payload || typeof payload !== 'object') return null
  const container = payload.result ?? payload.outputs?.delta ?? payload.delta ?? payload
  if (!container || typeof container !== 'object') return null
  if (container.degenerate === true) return null
  const rawResults = Array.isArray(container.results) ? container.results : null
  if (!rawResults || rawResults.length === 0) return null

  const out = []
  for (const item of rawResults) {
    if (!item || typeof item !== 'object') continue
    const localIdx = Number(item.index)
    if (!Number.isInteger(localIdx) || localIdx < 0 || localIdx >= targets.length) continue
    const score = Number(item.causal_score ?? item.causalScore)
    if (!Number.isFinite(score)) continue
    const map_b64 = typeof item.map_b64 === 'string' && item.map_b64
      ? item.map_b64
      : encodeFloatGridToBase64(item.map)
    out.push({
      index: targets[localIdx].clauseIndex,
      causalScore: score,
      earlyScore: Number.isFinite(Number(item.early_score ?? item.earlyScore))
        ? Number(item.early_score ?? item.earlyScore)
        : score,
      midScore: Number.isFinite(Number(item.mid_score ?? item.midScore))
        ? Number(item.mid_score ?? item.midScore)
        : score,
      map_b64,
    })
  }
  return out.length > 0 ? out : null
}

/** 把单个或多个探针步的 `sd-server` 差分结果合并成统一口径。 */
function mergeStepSnapshots(snapshots) {
  if (!Array.isArray(snapshots) || snapshots.length === 0) return null
  if (snapshots.length === 1) return snapshots[0]
  const earlyByIndex = new Map(snapshots[0].map((item) => [item.index, item]))
  const midByIndex = new Map(snapshots[snapshots.length - 1].map((item) => [item.index, item]))
  const allIndices = [...new Set([...earlyByIndex.keys(), ...midByIndex.keys()])]
  const merged = []
  for (const index of allIndices) {
    const early = earlyByIndex.get(index)
    const mid = midByIndex.get(index)
    const scores = [early?.causalScore, mid?.causalScore].filter((v) => Number.isFinite(v))
    if (scores.length === 0) continue
    const causalScore = scores.reduce((sum, v) => sum + v, 0) / scores.length
    merged.push({
      index,
      causalScore,
      earlyScore: early?.causalScore ?? causalScore,
      midScore: mid?.causalScore ?? causalScore,
      map_b64: mid?.map_b64 || early?.map_b64 || '',
    })
  }
  return merged.length > 0 ? merged : null
}

/** 带超时与外部取消的 JSON POST；任何网络/超时/非 2xx 错误统一返回 `{ ok: false }`。 */
async function postJsonSafe(
  url,
  {
    body,
    headers = {},
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
    signal = null,
  } = {},
) {
  if (typeof fetchImpl !== 'function') return { ok: false, status: 0, data: null }
  if (signal?.aborted) return { ok: false, status: 0, data: null, aborted: true }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('causal_delta_timeout')), timeoutMs)
  const forwardAbort = () => controller.abort(signal.reason ?? new Error('causal_delta_aborted'))
  signal?.addEventListener('abort', forwardAbort, { once: true })
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        ...headers,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    const text = await response.text().catch(() => '')
    let data = null
    try {
      data = text ? JSON.parse(text) : null
    } catch {
      data = null
    }
    return { ok: response.ok, status: response.status, data }
  } catch {
    return { ok: false, status: 0, data: null, aborted: Boolean(signal?.aborted) }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', forwardAbort)
  }
}

/**
 * 创建白盒因果差分打分器，供 `server/app.js` 注入 `routes/attribution.js` → `evaluatePostGeneration`。
 *
 * @param {{
 *   remoteSession?: { connection?: () => { endpoint?: string|null, token?: string|null } } | null,
 *   getWorkerConnection?: () => ({ endpoint?: string|null, token?: string|null } | null),
 *   getLocalGpuEndpoint?: () => (string | null),
 *   shouldYield?: () => (string | boolean),
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   localProbeSteps?: number,
 *   localMaxAblatedClauses?: number,
 *   logger?: object,
 * }} options
 */
export function createCausalScorer({
  remoteSession = null,
  getWorkerConnection = null,
  getE2ee = null,
  getLocalGpuEndpoint = getActiveLocalGpuEndpoint,
  shouldYield = () => false,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  localTimeoutMs = Math.max(timeoutMs, LOCAL_SD_SERVER_TIMEOUT_MS),
  localProbeSteps = LOCAL_SD_SERVER_PROBE_STEPS,
  localMaxAblatedClauses = LOCAL_MAX_ABLATED_CLAUSES,
  logger = defaultLog,
} = {}) {
  function resolveWorkerConnection() {
    if (typeof getWorkerConnection === 'function') return getWorkerConnection()
    if (typeof remoteSession?.connection === 'function') return remoteSession.connection()
    return null
  }

  async function scoreViaWorker({ meta, taskIndex, prompt, negativePrompt, cfgScale, targets, signal }) {
    const jobId = typeof meta?.jobId === 'string' ? meta.jobId.trim() : ''
    if (!jobId) return null
    const conn = resolveWorkerConnection()
    const endpoint = typeof conn?.endpoint === 'string' ? conn.endpoint.trim().replace(/\/+$/, '') : ''
    if (!endpoint) return null

    const headers = {}
    if (typeof conn?.token === 'string' && conn.token.trim()) {
      headers.authorization = `Bearer ${conn.token.trim()}`
    }

    // E2EE（阶段 3）：Worker 声明 v1 时请求体与响应都走加密信封。归因失败本来就
    // 只降级为 vlm_only，所以这里任何握手异常都不往外抛。
    let e2eeSession = null
    let envelope = null
    try {
      e2eeSession = await getE2ee?.()?.session?.()
      if (e2eeSession) {
        envelope = e2eeSession.sealJson('POST', '/attribution_delta', {
          jobId,
          taskIndex,
          prompt,
          negativePrompt,
          ablatedPrompts: targets.map((item) => item.ablatedPrompt),
          cfgScale,
        })
      }
    } catch (error) {
      logger?.debug?.(`E2EE 会话不可用，归因请求降级为明文：${error?.message ?? error}`)
      e2eeSession = null
      envelope = null
    }
    if (e2eeSession) {
      headers['x-aigc-e2ee'] = 'v1'
      headers['x-aigc-e2ee-kid'] = e2eeSession.kid
    }

    const res = await postJsonSafe(`${endpoint}/attribution_delta`, {
      body: envelope ?? {
        jobId,
        taskIndex,
        prompt,
        negativePrompt,
        ablatedPrompts: targets.map((item) => item.ablatedPrompt),
        cfgScale,
      },
      headers,
      timeoutMs,
      fetchImpl,
      signal,
    })
    if (res.aborted || signal?.aborted) return null

    let data = res.data
    if (e2eeSession && data?.e2ee === 'v1') {
      try {
        data = e2eeSession.openJson(data, 'POST', '/attribution_delta')
      } catch (error) {
        logger?.debug?.(`归因响应解密失败，跳过因果差分：${error?.message ?? error}`)
        return null
      }
    }

    if (!res.ok || !data || data.ok !== true || data.degenerate === true) {
      const code = data?.error?.code
      if (res.status === 404 || code === 'latents_not_found') {
        logger?.debug?.(`Worker 潜变量快照不可用（jobId=${jobId}），跳过因果差分`)
      } else if (res.status !== 0) {
        logger?.debug?.(`Worker attribution_delta 返回 ${res.status}，跳过因果差分`)
      }
      return null
    }

    const rawResults = Array.isArray(data.results) ? data.results : []
    const mapped = []
    for (const item of rawResults) {
      if (!item || typeof item !== 'object') continue
      const localIdx = Number(item.index)
      if (!Number.isInteger(localIdx) || localIdx < 0 || localIdx >= targets.length) continue
      const causalScore = Number(item.causal_score ?? item.causalScore)
      if (!Number.isFinite(causalScore)) continue
      const earlyScore = Number(item.early_score ?? item.earlyScore)
      const midScore = Number(item.mid_score ?? item.midScore)
      mapped.push({
        index: targets[localIdx].clauseIndex,
        causalScore,
        earlyScore: Number.isFinite(earlyScore) ? earlyScore : causalScore,
        midScore: Number.isFinite(midScore) ? midScore : causalScore,
        map_b64: typeof item.map_b64 === 'string' ? item.map_b64 : '',
      })
    }
    return mapped.length > 0 ? mapped : null
  }

  function yieldNow() {
    return typeof shouldYield === 'function' ? shouldYield() : false
  }

  async function scoreViaSdServer({
    imagePath,
    meta,
    prompt,
    negativePrompt,
    cfgScale,
    targets,
    signal,
  }) {
    const latentFiles = await findSdCppProbeLatents(imagePath, meta)
    if (latentFiles.length === 0) return null
    if (signal?.aborted) return null

    const rawBase = typeof getLocalGpuEndpoint === 'function' ? getLocalGpuEndpoint() : null
    const baseUrl = typeof rawBase === 'string' ? rawBase.trim().replace(/\/+$/, '') : ''
    if (!baseUrl) return null

    const stepBudget = Number.isFinite(Number(localProbeSteps))
      ? Math.max(1, Math.min(latentFiles.length, Math.floor(Number(localProbeSteps))))
      : LOCAL_SD_SERVER_PROBE_STEPS
    const clauseBudget = Number.isFinite(Number(localMaxAblatedClauses))
      ? Math.max(1, Math.min(MAX_ABLATED_CLAUSES, Math.floor(Number(localMaxAblatedClauses))))
      : LOCAL_MAX_ABLATED_CLAUSES
    // 单步取离成品最近的探针（排序后的最后一个），比早期步更接近最终构图。
    const probeFiles = latentFiles.slice(-stepBudget)
    const localTargets = targets.slice(0, clauseBudget)
    if (localTargets.length === 0) return null

    const { record } = locateImageRecord(imagePath, meta)
    const width = Number(record?.width ?? meta?.params?.width) || 1024
    const height = Number(record?.height ?? meta?.params?.height) || 1024
    const ablatedPrompts = localTargets.map((item) => item.ablatedPrompt)
    const snapshots = []

    for (const latentsPath of probeFiles) {
      if (signal?.aborted) return null
      const yieldReason = yieldNow()
      if (yieldReason) {
        logger?.info?.(`归因差分让路（${yieldReason}），停止后续探针步`)
        break
      }
      const body = buildSdCppDglRequest({
        prompt,
        negativePrompt,
        ablatedPrompts,
        cfgScale,
        width,
        height,
        latentsPath,
      })
      const res = await postJsonSafe(`${baseUrl}/sdcpp/v1/attribution/delta`, {
        body,
        timeoutMs: localTimeoutMs,
        fetchImpl,
        signal,
      })
      if (res.aborted || signal?.aborted) return null
      if (!res.ok || !res.data) {
        const detail = typeof res.data?.error === 'string' ? res.data.error : ''
        if (res.status === 404 || res.status === 400) {
          logger?.debug?.(`本机 sd-server 不支持 /sdcpp/v1/attribution/delta（HTTP ${res.status}）${detail ? `: ${detail}` : ''}`)
        } else {
          logger?.warn?.(`本机 sd-server 归因差分失败（HTTP ${res.status}）${detail ? `: ${detail}` : ''}`)
        }
        if (snapshots.length === 0) return null
        break
      }
      const parsed = parseSdCppDglResponse(res.data, localTargets)
      if (!parsed) {
        if (snapshots.length === 0) return null
        break
      }
      snapshots.push(parsed)
      if (signal?.aborted) return null
      const afterYield = yieldNow()
      if (afterYield) {
        logger?.info?.(`归因差分让路（${afterYield}），停止后续探针步`)
        break
      }
    }

    return mergeStepSnapshots(snapshots)
  }

  /**
   * 契约：`causalScorer({ imagePath, clauses, allClauses, signal })` →
   * `[{ index, causalScore, earlyScore, midScore, map_b64 }]` 或 `null`。
   */
  async function scoreCausal({ imagePath, clauses, allClauses = [], signal = null } = {}) {
    if (signal?.aborted) return null
    const yieldReason = yieldNow()
    if (yieldReason) {
      logger?.info?.(`跳过白盒因果差分（${yieldReason}）`)
      return null
    }
    if (!imagePath || !Array.isArray(clauses) || clauses.length === 0) return null

    const meta = await readImageMeta(imagePath)
    if (signal?.aborted) return null
    const sourceKind = detectSourceKind(meta)
    if (sourceKind === 'none') return null

    const { taskIndex, record } = locateImageRecord(imagePath, meta)
    const prompt = String(
      record?.prompt
        || meta?.params?.prompt
        || (Array.isArray(allClauses) ? allClauses.map((c) => c?.text ?? '').filter(Boolean).join(', ') : ''),
    ).trim()
    if (!prompt) return null

    const negativePrompt = String(record?.negativePrompt ?? meta?.params?.negativePrompt ?? '').trim()
    const rawCfg = meta?.params?.cfg
    const cfgScale = Number.isFinite(Number(rawCfg)) && Number(rawCfg) >= 0 ? Number(rawCfg) : 1.0

    const targets = buildAblatedPrompts(clauses, allClauses, prompt)
    if (targets.length === 0) return null

    try {
      if (sourceKind === 'local-gpu') {
        return await scoreViaSdServer({
          imagePath,
          meta,
          prompt,
          negativePrompt,
          cfgScale,
          targets,
          signal,
        })
      }
      return await scoreViaWorker({
        meta,
        taskIndex,
        prompt,
        negativePrompt,
        cfgScale,
        targets,
        signal,
      })
    } catch (error) {
      logger?.warn?.(`白盒因果差分异常，已跳过：${error?.message ?? error}`)
      return null
    }
  }

  return scoreCausal
}

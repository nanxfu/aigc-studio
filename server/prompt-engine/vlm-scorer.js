/**
 * 端侧 / 创作助手 VLM 复盘打分器（M5.1 黑盒主判官装配层）。
 *
 * 职责：
 *  - 支持两条黑盒视觉通道并自动协同：
 *    1. **本机无审查 VLM（`llama-server` + GGUF）**：按需拉起、空闲回收、生图期间自动让路；
 *    2. **复用创作助手视觉模型（`invokeLlm`）**：当本机权重未下载、或显式开启 `preferAssistant`
 *       时复用用户已配置的创作助手 LLM/VLM；若触发内容审核拒答则自动回落至本机无审查 VLM；
 *  - 契约：`scorer({ imagePath, prompt })` 返回 `{ clauses, tier, provider, elapsedMs }` 或 `null`。
 *    返回 `null` 表示这条链路这次不可用，上层据此降级到白盒，而**不是**把从句判成漏画。
 *
 * @module server/prompt-engine/vlm-scorer
 */

import { access, mkdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { localModelById, localModelsForTask, VLM_DEFAULT_TIER, vlmTierEntries } from '../../shared/local-models.js'
import { hasConfiguredLlm, invokeLlm } from '../host-llm.js'
import { createLogger } from '../log.js'
import { ASSISTANT_VLM_MAX_EDGE, evaluateWithVlm, LOCAL_VLM_MAX_EDGE } from './vlm-eval.js'
import { extractVlmEngine, VlmRuntime } from './vlm-runtime.js'

const log = createLogger({ scope: 'prompt-vlm-scorer' })

/** 引擎解压目录：与登记项 `file` 的目录一致（`vlm-engine/`）。 */
export function engineDirOf(modelsDir) {
  return join(modelsDir, 'vlm-engine')
}

/** 解压后 `llama-server` 的可执行文件绝对路径。 */
export function engineBinaryPath(modelsDir, spec) {
  return join(engineDirOf(modelsDir), spec?.engineBinary || 'llama-server.exe')
}

/** 把 `data:image/...;base64,...` 拆成 `invokeLlm` 接受的 `{ data, mimeType }` 块。 */
function parseImageDataUrl(dataUrl) {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(String(dataUrl ?? ''))
  if (!match) return null
  return { mimeType: match[1].toLowerCase(), data: match[2] }
}

/**
 * 把宿主创作助手（`server/host-llm.js`）包装成与 `VlmRuntime` 同形的 `{ chat }` 接口。
 * 内容审核拒答通过 `onFinish` 透出，方便上层自动回落至本机无审查 VLM。
 */
function createAssistantVlmRuntime(ctx, logger, onContentFilter) {
  return {
    async chat({ imageDataUrl, systemPrompt, userPrompt, maxTokens = 2048 }) {
      const image = parseImageDataUrl(imageDataUrl)
      if (!image) return ''
      return invokeLlm(ctx, {
        log: logger,
        purpose: 'imagen-prompt-eval',
        systemPrompt,
        maxTokens,
        timeoutMs: 45_000,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image', data: image.data, mimeType: image.mimeType },
              { type: 'text', text: userPrompt },
            ],
          },
        ],
        onFinish(finish) {
          if (finish?.kind === 'content-filter') onContentFilter?.()
        },
        fallbackMessage: '创作助手视觉核查不可用',
      })
    },
  }
}

/**
 * 创建 VLM 打分器。
 *
 * @param {{
 *   localModels?: object,
 *   ctx?: object,
 *   runtime?: object,
 *   shouldYield?: () => string | boolean,
 *   tier?: string,
 *   preferAssistant?: boolean,
 *   logger?: object,
 * }} options
 */
export function createVlmScorer({
  localModels = null,
  ctx = null,
  runtime = null,
  shouldYield = () => false,
  tier = '',
  preferAssistant = false,
  logger = log,
} = {}) {
  // 档位可在运行时被设置页改写；'' 表示跟随默认档。
  let activeTier = tier || ''
  let useAssistantFirst = Boolean(preferAssistant)
  const engine = runtime ?? new VlmRuntime({ log: logger, idleMs: 120_000 })

  /** 读取清单并把「某档位三个条目是否都 ready」解析出来；未就绪返回 null。 */
  async function resolveSpec(wantedTier) {
    if (!localModels || typeof localModels.listModels !== 'function') return null
    const listing = await localModels.listModels().catch(() => null)
    if (!listing || !Array.isArray(listing.models)) return null
    const byId = new Map(listing.models.map((item) => [item.id, item]))
    const modelsDir = listing.dir || ''

    // 档位解析：显式档位 → 默认档 → 任意一个三件套齐全的档位。
    const candidates = wantedTier ? [wantedTier] : [VLM_DEFAULT_TIER, 'precision', 'lite']
    for (const candidate of candidates) {
      const entries = vlmTierEntries(candidate)
      if (!entries) continue
      const ready = entries.ids.every((id) => {
        const model = byId.get(id)
        return model && model.status === 'ready' && !model.disabled && model.path
      })
      if (!ready) continue
      const engineEntry = byId.get(entries.engine.id)
      const weightsEntry = byId.get(entries.weights.id)
      const mmprojEntry = byId.get(entries.mmproj.id)
      return {
        tier: candidate,
        modelsDir,
        serverPath: engineBinaryPath(modelsDir, localModelById(entries.engine.id)),
        archivePath: engineEntry.path,
        modelPath: weightsEntry.path,
        mmprojPath: mmprojEntry.path,
      }
    }
    return null
  }

  function assistantAvailable() {
    return Boolean(ctx && hasConfiguredLlm(ctx))
  }

  async function isAvailable() {
    if (await resolveSpec(activeTier)) return true
    return assistantAvailable()
  }

  /** 校验/解压引擎目录；已解压且二进制存在时直接复用。 */
  async function ensureEngine(spec) {
    const binary = spec.serverPath
    const present = await access(binary)
      .then(() => true)
      .catch(() => false)
    if (present) return binary
    const archive = await stat(spec.archivePath).catch(() => null)
    if (!archive?.isFile()) {
      throw Object.assign(new Error('llama.cpp 运行时压缩包缺失'), { code: 'vlm_not_installed' })
    }
    await mkdir(dirname(binary), { recursive: true })
    logger?.info?.(`解压 llama.cpp 运行时至 ${dirname(binary)}`)
    await extractVlmEngine(spec.archivePath, dirname(binary))
    const after = await access(binary)
      .then(() => true)
      .catch(() => false)
    if (!after) {
      throw Object.assign(new Error('llama.cpp 运行时解压后缺少 llama-server'), { code: 'vlm_broken_engine' })
    }
    return binary
  }

  async function runLocalVlm({ imagePath, prompt }) {
    const yieldReason = typeof shouldYield === 'function' ? shouldYield() : false
    if (yieldReason) {
      logger?.info?.(`跳过本机 VLM 复盘（${yieldReason}）`)
      return null
    }
    const spec = await resolveSpec(activeTier)
    if (!spec) return null
    try {
      const serverPath = await ensureEngine(spec)
      await engine.ensureRunning({
        serverPath,
        modelPath: spec.modelPath,
        mmprojPath: spec.mmprojPath,
        tier: spec.tier,
      })
    } catch (error) {
      logger?.warn?.(`VLM 服务拉起失败：${error?.message ?? error}`)
      await engine.stop().catch(() => {})
      return null
    }
    const result = await evaluateWithVlm({
      imagePath,
      prompt,
      runtime: engine,
      maxClauses: 24,
      maxEdge: LOCAL_VLM_MAX_EDGE,
      format: 'compact',
    }).catch((error) => {
      logger?.warn?.(`本机 VLM 核查失败：${error?.message ?? error}`)
      return null
    })
    if (!result || !Array.isArray(result.clauses)) {
      if (result) logger?.warn?.(`本机 VLM 输出无法解析：${String(result.raw ?? '').slice(0, 300)}`)
      return null
    }
    return { clauses: result.clauses, tier: spec.tier, provider: 'local', elapsedMs: result.elapsedMs }
  }

  async function runAssistantVlm({ imagePath, prompt }) {
    if (!assistantAvailable()) return null
    let filtered = false
    const assistantRuntime = createAssistantVlmRuntime(ctx, logger, () => {
      filtered = true
    })
    const result = await evaluateWithVlm({
      imagePath,
      prompt,
      runtime: assistantRuntime,
      maxClauses: 24,
      maxEdge: ASSISTANT_VLM_MAX_EDGE,
      format: 'json',
    }).catch((error) => {
      logger?.warn?.(`创作助手 VLM 核查失败：${error?.message ?? error}`)
      return null
    })
    if (filtered) {
      logger?.info?.('创作助手视觉通道触发内容过滤，准备回落本机无审查 VLM')
      return null
    }
    if (!result || !Array.isArray(result.clauses)) {
      if (result) logger?.warn?.(`创作助手 VLM 输出无法解析：${String(result.raw ?? '').slice(0, 300)}`)
      return null
    }
    return { clauses: result.clauses, tier: 'assistant', provider: 'assistant', elapsedMs: result.elapsedMs }
  }

  /**
   * 单图核查：按偏好顺序在「本机无审查 VLM」与「创作助手视觉模型」间自动回落。
   * @returns {Promise<{ clauses: Array, tier: string, provider: string, elapsedMs: number } | null>}
   */
  async function scoreClauses({ imagePath, prompt, preferAssistant: overridePrefer } = {}) {
    if (!imagePath || !String(prompt ?? '').trim()) return null
    const assistantFirst = typeof overridePrefer === 'boolean' ? overridePrefer : useAssistantFirst
    const runners = assistantFirst ? [runAssistantVlm, runLocalVlm] : [runLocalVlm, runAssistantVlm]
    for (const run of runners) {
      const outcome = await run({ imagePath, prompt })
      if (outcome) return outcome
    }
    return null
  }

  async function dispose() {
    await engine.stop().catch(() => {})
  }

  scoreClauses.isAvailable = isAvailable
  scoreClauses.dispose = dispose
  scoreClauses.setTier = (next) => {
    const value = typeof next === 'string' ? next.trim() : ''
    activeTier = value
    return activeTier
  }
  scoreClauses.setPreferAssistant = (next) => {
    useAssistantFirst = Boolean(next)
    return useAssistantFirst
  }
  scoreClauses.tier = () => activeTier || VLM_DEFAULT_TIER
  scoreClauses.runtime = engine
  scoreClauses.resolveSpec = resolveSpec
  return scoreClauses
}

/** 设置页/新手引导用：当前可下载的 VLM 条目 id 列表（按档位）。 */
export function vlmModelIdsForTier(tier) {
  const entries = vlmTierEntries(tier)
  return entries ? [...entries.ids] : []
}

/** 全部 VLM 复盘条目（供设置页一次性渲染）。 */
export function vlmModelEntries() {
  return localModelsForTask('prompt-eval')
}

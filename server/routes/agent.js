/**
 * 创作 Agent 路由（基于 `@earendil-works/pi-agent-core` 工具循环 + SSE 流式输出）。
 *
 * 协议：
 *   POST /api/agent/chat
 *   body: { messages: [{role,content}], system?, stream?, stage?, references?, locale?, presetId?, cfg? }
 *   - stage：当前舞台选中图摘要 `{ imagePath, presetId, width, height, seed, prompt }`，
 *     用于「把当前这张图…」这类指令；服务端拼进 system prompt，并供 imagen_stage_context 读取；
 *   - references：本次待生成的模型原生参考图路径列表（与舞台焦点是两种对象，M2.7）；
 *     服务端宽松归一（非法项丢弃）后写进 Layer 2，供 Agent 选支持参考的模型；
 *   - locale / presetId / cfg：UI 语言、当前模型与 CFG，决定提示词语言、参考能力与负向词说明；
 *   - 后端凭据账本与会话状态由装配层注入（`getBackends` / `getSession` / `getHfTokenConfigured`）。
 *
 *   - stream !== false：返回 text/event-stream，事件 data 为 JSON：
 *       { type:'text-delta', step, text }
 *       { type:'reasoning-delta', step, text }
 *       { type:'text', step, text }
 *       { type:'tool-start', step, toolCallId, name, arguments }
 *       { type:'tool-result', step, toolCallId, name, ok, text, images? }
 *       { type:'proposal', step, toolCallId?, summaryZh, prompt, negativePrompt?, presetId, ratioId?, ... }
 *       { type:'clarify', step, toolCallId?, question, dimensions, options }
 *       { type:'explore', step, toolCallId?, strategy, maxRounds, maxImages, estCost, ... }  (M3.5 Phase C)
 *       { type:'job-bound', step, toolCallId, jobId, presetId, count, prompt }
 *       { type:'explore-progress', step, produced, maxImages, maxRounds }  (M3.5 Phase C)
 *       { type:'budget-exhausted', step, produced, maxImages }  (M3.5 Phase C)
 *       { type:'done', steps, stopReason, text, images, pending? }
 *       { type:'error', code, message }
 *   - stream === false：等循环结束返回 { text, steps, stopReason, toolResults, images, pending }
 *
 * 无 LLM Key 的静默降级：不再返回 503，而是复用 `server/intent.js` 的本地解析生成一张
 * 提案卡（source='local'），让「没配模型也能出图」的既有体验在单轨助手里延续。
 *
 * 鉴权与其它 /api 路由一致（由 http-server 层统一校验 Bearer Token）。
 */

import { LIMITS, ROUTES } from '../../shared/contract.js'
import { presetById, publicPresets } from '../../shared/models.js'
import { presetAvailableForProvider, supportsReferenceOf } from '../../shared/models-guide.js'
import { resolveVariant } from '../../shared/variants.js'
import { historyMessages } from '../../shared/validation.js'
import { buildAgentSystemPrompt } from '../agent/prompt.js'
import { requestedModelOf } from '../agent/model-selection.js'
import { parseIntent } from '../intent.js'
import { readJsonBody, sendError, sendJson } from '../http.js'
import { normalizeReferences } from '../jobs/validator.js'
import { createLogger } from '../log.js'

const log = createLogger({ scope: 'agent-route' })

/** 请求体上限：对话历史不需要大到能撑爆内存。 */
const MAX_BODY_MESSAGES = 40

function workshopPerceptionOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const scene = typeof value.scene === 'string' ? value.scene.trim().slice(0, 64) : ''
  if (!scene) return null
  const recommendedTools = Array.isArray(value.recommendedTools)
    ? [...new Set(value.recommendedTools
      .filter((item) => typeof item === 'string' && item.trim())
      .map((item) => item.trim().slice(0, 40)))].slice(0, 6)
    : []
  const score = Number(value.professionalScore)
  const source = typeof value.source === 'string' ? value.source.trim().slice(0, 32) : ''
  return {
    scene,
    ...(recommendedTools.length > 0 ? { recommendedTools } : {}),
    ...(Number.isFinite(score) && score >= 0 && score <= 1 ? { professionalScore: Math.round(score * 1000) / 1000 } : {}),
    ...(source ? { source } : {}),
  }
}

/** 读客户端上报的舞台焦点：只保留白名单字段，其它一律丢弃。 */
function stageOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const imagePath = typeof value.imagePath === 'string' ? value.imagePath.trim().slice(0, 500) : ''
  if (!imagePath) return null
  const width = Number(value.width)
  const height = Number(value.height)
  const seed = Number(value.seed)
  const workshopPerception = workshopPerceptionOf(value.workshopPerception)
  return {
    imagePath,
    presetId: typeof value.presetId === 'string' ? value.presetId.trim().slice(0, 80) : '',
    width: Number.isFinite(width) && width > 0 ? Math.round(width) : null,
    height: Number.isFinite(height) && height > 0 ? Math.round(height) : null,
    seed: Number.isFinite(seed) && seed >= 0 ? Math.trunc(seed) : null,
    prompt: typeof value.prompt === 'string' ? value.prompt.trim().slice(0, LIMITS.prompt.maxChars) : '',
    ...(workshopPerception ? { workshopPerception } : {}),
  }
}

/**
 * 读参考图槽：宽松归一（逐项校验、非法项丢弃），不因一张脏路径把整轮对话打回 400。
 *
 * 路径规则与出图请求完全同一口径（`normalizeReferences` 单张校验），只保留
 * `outputs/` 或旧工作区 `imagen-output/` 内的工作区相对路径；去重后按契约上限裁剪。
 *
 * @returns {string[]}
 */
function referencesOf(value) {
  if (!Array.isArray(value)) return []
  const max = Number(LIMITS.referenceImages && LIMITS.referenceImages.maxCount) || 0
  const paths = []
  const seen = new Set()
  for (const [index, raw] of value.entries()) {
    if (typeof raw !== 'string') continue
    const checked = normalizeReferences([raw])
    if (!checked.ok) {
      log.warn(`agent_reference_ignored index=${index} code=${checked.code}`)
      continue
    }
    for (const path of checked.value || []) {
      if (seen.has(path)) continue
      seen.add(path)
      paths.push(path)
      if (max > 0 && paths.length >= max) return paths
    }
  }
  return paths
}

/** 读 CFG：只接受有限数字；缺失/非法返回 undefined（交给 parseIntent 回落预设推荐值）。 */
function readCfg(value) {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN
  return Number.isFinite(number) ? number : undefined
}

function writeEvent(res, payload) {
  if (res.writableEnded || res.destroyed) return
  res.write(`data: ${JSON.stringify(payload)}\n\n`)
}

/** 最后一条 user 消息的纯文本（本地兜底解析的输入）。 */
function lastUserText(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!message || message.role !== 'user') continue
    if (typeof message.content === 'string' && message.content.trim()) return message.content.trim()
    if (Array.isArray(message.content)) {
      const text = message.content
        .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('')
        .trim()
      if (text) return text
    }
  }
  return ''
}

/**
 * 本地兜底的目标预设：参考图非空且当前模型接不了参考时，优先改选当前后端能跑的
 * 「支持原生参考图」模型——与 Layer 2 的决策目标同口径，不静默丢掉用户挂的图。
 *
 * @returns {{ presetId: string, switched: boolean }}
 */
function localProposalPreset({ presetId, references, provider, presets }) {
  const current = presetById(presetId)
  const currentId = current && current.id ? current.id : ''
  if (!Array.isArray(references) || references.length === 0) {
    return { presetId: currentId, switched: false }
  }
  if (supportsReferenceOf(current)) return { presetId: currentId, switched: false }
  const list = Array.isArray(presets) && presets.length > 0 ? presets : publicPresets()
  const candidate = list.find((preset) => (
    preset
    && preset.id
    && preset.inpaintOnly !== true
    && supportsReferenceOf(preset)
    && presetAvailableForProvider(preset, provider)
  ))
  if (!candidate) return { presetId: currentId, switched: false }
  return { presetId: candidate.id, switched: true }
}

/**
 * 无 LLM Key 的本地兜底：复用意图解析的本地分支，产出一张可编辑的提案卡。
 *
 * @returns {Promise<object|null>} proposal payload；输入为空时返回 null
 */
async function localProposal({ llm, messages, locale, presetId, cfg, provider, references, presets, requestedModelId }) {
  if (Array.isArray(presets) && !presets.some((item) => item.id === presetId)) return null
  const text = lastUserText(messages)
  if (!text) return null
  const history = historyMessages(
    messages
      .filter((message) => message && (message.role === 'user' || message.role === 'assistant'))
      .slice(0, -1)
      .map((message) => ({
        role: message.role,
        content: typeof message.content === 'string' ? message.content : '',
      })),
  )
  const result = await parseIntent(
    { get: (name) => (name === 'llm' ? llm : null) },
    { text, locale, presetId, cfg, provider, history },
  )
  const target = requestedModelId ? { presetId: requestedModelId, switched: false }
    : localProposalPreset({ presetId, references, provider, presets })
  const targetPreset = presetById(target.presetId)
  const targetLabel = targetPreset ? (targetPreset.label || targetPreset.id) : ''
  const variant = provider === 'local-gpu' && targetPreset ? resolveVariant(targetPreset, 'full', provider) : null
  const baseNotes = locale === 'en'
    ? 'Local mode: configure a model for richer plans.'
    : '本地模式：配置模型后可获得更完整的创作方案。'
  const notes = target.switched && targetLabel
    ? (locale === 'en'
      ? `Local mode: switched to ${targetLabel} for native reference support. Configure a model for richer plans.`
      : `本地模式：已为参考图改选支持原生参考的「${targetLabel}」；配置模型后可获得更完整的创作方案。`)
    : baseNotes
  return {
    type: 'proposal',
    summaryZh: result.summary || text,
    prompt: result.prompt || text,
    negativePrompt: result.negative || '',
    presetId: target.presetId,
    ...(variant?.ok ? { variantId: variant.id, steps: variant.steps, cfg: variant.cfg } : {}),
    ratioId: result.ratioId || '',
    count: 1,
    seed: null,
    notes,
    source: 'local',
    modelHint: result.modelHint ?? null,
  }
}

/**
 * @param {{ llm: object, tools: object, runtime?: object, getProvider?: () => string,
 *           getSession?: () => object|null, getQueue?: () => object|null,
 *           getBackends?: () => Array<{id: string, configured: boolean, note?: string}>,
 *           getHfTokenConfigured?: () => boolean, getLocalGpu?: () => object,
 *           getCloudVendors?: () => string[],
 *           getLoraRecipes?: () => Array<object>,
 *           getCollections?: () => Promise<Array<object>>|Array<object> }} deps
 */
export function createAgentRoutes({ llm, tools, runtime, getProvider, getSession, getQueue, getBackends, getHfTokenConfigured, getPresets, getLocalGpu, getCloudVendors, preparePresets, getLoraRecipes, getCollections }) {
  if (!llm || !tools) return []
  let cachedRuntime = runtime ?? null
  async function getRuntime() {
    if (cachedRuntime) return cachedRuntime
    const { createAgentRuntime } = await import('../agent/runtime.js')
    cachedRuntime = createAgentRuntime({ llm, tools, log })
    return cachedRuntime
  }

  return [
    {
      name: 'agentChat',
      path: ROUTES.agentChat.path,
      method: ROUTES.agentChat.method,
      async handler(req, res) {
        let body = null
        try {
          body = await readJsonBody(req)
        } catch {
          return sendError(res, 400, 'invalid_body', '请求体不是合法 JSON')
        }
        const messages = Array.isArray(body?.messages) ? body.messages.slice(-MAX_BODY_MESSAGES) : []
        if (messages.length === 0) {
          return sendError(res, 400, 'invalid_request', 'messages 不能为空')
        }
        await preparePresets?.()
        const provider = typeof getProvider === 'function' ? getProvider() : undefined
        const locale = body?.locale === 'en' ? 'en' : 'zh'
        // 当前来源可用的模型目录：商业 API 下由装配层下发云端预设，本地预设不参与。
        const availablePresets = (() => {
          try {
            const value = typeof getPresets === 'function' ? getPresets() : null
            return Array.isArray(value) && value.length > 0 ? value : publicPresets()
          } catch {
            return publicPresets()
          }
        })()
        // 商业 API 模型目录按「已填 Key 的厂商」过滤：没配 Key 的云端模型出现在提示词里，
        // 只会诱导模型推荐一个提交必然失败的模型。`/api/state.presets` 仍保留全量供设置页浏览。
        const cloudVendors = (() => {
          try {
            const value = typeof getCloudVendors === 'function' ? getCloudVendors() : []
            return Array.isArray(value) ? value.filter((id) => typeof id === 'string' && id) : []
          } catch {
            return []
          }
        })()
        const promptPresets = availablePresets
          .filter((item) => !item || !item.cloud || cloudVendors.includes(item.cloud.vendor))
          .filter((item) => !item?.cloud?.availability || item.cloud.availability.status === 'available')
        const requestedModelId = requestedModelOf(messages, availablePresets)
        const requestedPresetId = requestedModelId || (typeof body?.presetId === 'string' ? body.presetId : '')
        const presetId = promptPresets.some((item) => item.id === requestedPresetId)
          ? requestedPresetId : promptPresets[0]?.id || ''
        const preset = promptPresets.find((item) => item.id === presetId) ?? null
        const cfg = readCfg(body?.cfg)
        const stage = stageOf(body?.stage)
        const references = referencesOf(body?.references)
        // M3.5 Phase C：探索授权后客户端下发硬预算，运行时据此放大步数上限并强制计数收敛。
        const exploreBudget = (() => {
          const raw = body?.exploreBudget
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
          const maxImages = Number(raw.maxImages)
          const maxRounds = Number(raw.maxRounds)
          if (!Number.isFinite(maxImages) || !Number.isFinite(maxRounds)) return undefined
          return {
            maxImages: Math.max(1, Math.min(16, Math.trunc(maxImages))),
            maxRounds: Math.max(1, Math.min(4, Math.trunc(maxRounds))),
          }
        })()
        const pipelineBudget = (() => {
          const raw = body?.pipelineBudget
          if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            const stepCount = Number(raw.steps)
            if (Number.isFinite(stepCount) && stepCount > 0) {
              return { steps: Math.max(1, Math.min(6, Math.trunc(stepCount))) }
            }
          }
          if (lastUserText(messages).startsWith('直接执行已确认的流水线')) {
            return { steps: 4 }
          }
          return undefined
        })()
        const backends = await (async () => {
          try {
            const value = typeof getBackends === 'function' ? await getBackends() : []
            return Array.isArray(value) ? value : []
          } catch {
            return []
          }
        })()
        const hfTokenConfigured = (() => {
          try {
            return typeof getHfTokenConfigured === 'function' ? getHfTokenConfigured() : null
          } catch {
            return null
          }
        })()
        const sessionSnapshot = (() => {
          try {
            return typeof getSession === 'function' ? getSession() : null
          } catch {
            return null
          }
        })()
        const queueSnapshot = (() => {
          try {
            return typeof getQueue === 'function' ? getQueue() : null
          } catch {
            return null
          }
        })()
        const loraRecipes = (() => {
          try {
            const value = typeof getLoraRecipes === 'function' ? getLoraRecipes() : []
            return Array.isArray(value) ? value : []
          } catch {
            return []
          }
        })()
        const collections = await (async () => {
          try {
            const value = typeof getCollections === 'function' ? await getCollections() : []
            return Array.isArray(value) ? value : []
          } catch {
            return []
          }
        })()
        const catalogWarning = availablePresets.some((item) => item.cloud?.availability?.status === 'unknown')
          ? '\n部分商业 API 模型可用性未验证，已从自动选型目录排除；需要时请用户在模型卡刷新状态，不要擅自切换到其他算力来源。' : ''
        const system = (typeof body?.system === 'string' && body.system.trim()
          ? body.system
          : buildAgentSystemPrompt({
              locale,
              provider,
              requestedModelId,
              backends,
              hfTokenConfigured,
              presetId,
              preset,
              references,
              presets: promptPresets,
              localGpu: typeof getLocalGpu === 'function' ? getLocalGpu() : null,
              session: sessionSnapshot,
              queue: queueSnapshot,
              stage,
              loraRecipes,
              collections,
              ...(exploreBudget ? { exploreBudget } : {}),
            })) + catalogWarning
        const wantsStream = body?.stream !== false

        // 未配置模型：走本地兜底（同一个端点、同一张卡片），不再把用户挡在 503 后面。
        const configured = Boolean(llm.getSelection && llm.getSelection())
        if (!configured) {
          let proposal = null
          try {
            proposal = await localProposal({ llm, messages, locale, presetId, cfg, provider, references, presets: promptPresets, requestedModelId })
          } catch (error) {
            log.warn(`agent_local_fallback_failed detail=${String(error?.message ?? error).slice(0, 200)}`)
          }
          const text = proposal
            ? (locale === 'en'
              ? 'No model configured yet — here is a quick draft you can edit and generate.'
              : '还没有配置模型，先按本地规则整理了一版草稿，可直接修改后生成。')
            : ''
          if (!wantsStream) {
            if (!proposal) return sendError(res, 400, 'invalid_request', 'messages 里没有可用的用户输入')
            return sendJson(res, 200, {
              text,
              steps: 1,
              stopReason: 'awaiting-user',
              toolResults: [],
              images: [],
              pending: proposal,
            })
          }
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-store',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
          })
          try {
            if (proposal) {
              writeEvent(res, { type: 'text', step: 1, text })
              writeEvent(res, { type: 'proposal', step: 1, ...proposal })
              writeEvent(res, {
                type: 'done',
                steps: 1,
                stopReason: 'awaiting-user',
                text,
                images: [],
                pending: proposal,
              })
            } else {
              writeEvent(res, { type: 'error', code: 'invalid_request', message: 'messages 里没有可用的用户输入' })
            }
          } finally {
            if (!res.writableEnded) res.end()
          }
          return
        }

        const agent = await getRuntime()
        if (!wantsStream) {
          try {
            const result = await agent.run({
              messages,
              system,
              stage,
              locale,
              provider,
              exploreBudget,
              ...(pipelineBudget ? { pipelineBudget } : {}),
              requestedModelId,
              allowedPresetIds: promptPresets.map((item) => item.id),
            })
            return sendJson(res, 200, result)
          } catch (error) {
            const code = typeof error?.code === 'string' ? error.code : 'agent_failed'
            return sendError(res, 502, code, String(error?.message ?? error))
          }
        }

        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        })
        const abortController = new AbortController()
        let closed = false
        const abortIfDisconnected = () => {
          if (!res.writableFinished && !closed) {
            closed = true
            abortController.abort()
          }
        }
        res.on('close', abortIfDisconnected)
        if (res.destroyed) abortIfDisconnected()
        try {
          const result = await agent.run({
            messages,
            system,
            stage,
            locale,
            provider,
            requestedModelId,
            allowedPresetIds: promptPresets.map((item) => item.id),
            exploreBudget,
            ...(pipelineBudget ? { pipelineBudget } : {}),
            signal: abortController.signal,
            onEvent(event) {
              if (!closed) writeEvent(res, event)
            },
          })
          if (!closed) {
            writeEvent(res, {
              type: 'done',
              steps: result.steps,
              stopReason: result.stopReason,
              text: result.text,
              images: result.images ?? [],
              ...(result.pending ? { pending: result.pending } : {}),
            })
          }
        } catch (error) {
          log.warn(`agent_chat_failed detail=${String(error?.message ?? error)}`)
          if (!closed) {
            writeEvent(res, {
              type: 'error',
              code: typeof error?.code === 'string' ? error.code : 'agent_failed',
              message: String(error?.message ?? error).slice(0, 500),
            })
          }
        } finally {
          if (!res.writableEnded) res.end()
        }
      },
    },
  ]
}

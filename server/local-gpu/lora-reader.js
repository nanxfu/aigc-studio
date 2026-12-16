/**
 * LoRA 读卡器第 2 层（SHA-256 哈希反查 + URL 抓卡）与第 3 层（AI 语义读卡）。
 *
 * 工程红线：
 *  1. 隐私边界：`allowRemoteLookup === false` 时绝不向 Civitai / HF 外发任何哈希或请求；
 *  2. 原词锁定：AI 语义读卡的提示词与后处理合并（`mergeLoraCard`）双重约束，禁止改写触发词；
 *  3. 未配置跳过：未配置外部 LLM 时静默跳过第 3 层，绝不降级编造卡片内容；
 *  4. 零全量下载：HF / ModelScope `.safetensors` 链接通过 HTTP Range 只拉文件头（8B + header）。
 */

import { basename } from 'node:path'

import {
  civitaiVersionToCard,
  mergeLoraCard,
  parseLoraUrl,
  readLoraHeader,
  stripHtmlToText,
} from '../../shared/lora-card.js'
import { hasConfiguredLlm, invokeLlm } from '../host-llm.js'
import { extractJsonObject } from '../json.js'
import { createLogger } from '../log.js'

const log = createLogger({ scope: 'lora-reader' })

const CIVITAI_API_BASE = 'https://civitai.com/api/v1'
const DEFAULT_HTTP_TIMEOUT_MS = 8000
const MAX_REMOTE_HEADER_BYTES = 4 * 1024 * 1024

function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms)
  }
  return undefined
}

async function fetchJson(
  url,
  { fetchImpl = fetch, headers = {}, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS } = {},
) {
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: { Accept: 'application/json', ...headers },
    signal: timeoutSignal(timeoutMs),
  })
  if (response.status === 404) return { ok: false, status: 404, reason: 'not_found' }
  if (!response.ok) {
    const retryAfter = response.headers?.get?.('retry-after') || ''
    return {
      ok: false,
      status: response.status,
      reason: `http_${response.status}`,
      ...(retryAfter ? { retryAfter } : {}),
    }
  }
  const data = await response.json().catch(() => null)
  if (!data || typeof data !== 'object')
    return { ok: false, status: response.status, reason: 'invalid_json' }
  return { ok: true, status: response.status, data }
}

function parseRetryAfterSeconds(raw) {
  const n = Number(raw)
  if (Number.isFinite(n) && n > 0) return Math.ceil(n)
  return 30
}

function civitaiHttpFailure(res, hasKey) {
  if (res.status === 429) {
    const waitSec = parseRetryAfterSeconds(res.retryAfter)
    return {
      ok: false,
      status: 429,
      reason: 'rate_limited',
      retryAfter: waitSec,
      message: `Civitai 请求过于频繁，请等待 ${waitSec} 秒后重试`,
    }
  }
  if (res.status === 401 || (res.status === 403 && !hasKey)) {
    return {
      ok: false,
      status: res.status,
      reason: 'auth_required',
      message: '该模型需要 Civitai 登录鉴权，请在设置中填入 Civitai API Key 后重试',
    }
  }
  if (res.status === 403) {
    return {
      ok: false,
      status: 403,
      reason: 'forbidden',
      message: '该模型可能处于 Early Access（需支持者会员）或受访问限制，当前 API Key 无权下载',
    }
  }
  return null
}

/**
 * 第 2 层：按 SHA-256 向 Civitai 反查 LoRA 元数据。
 *
 * @param {string} sha256 64 位小写或大写十六进制哈希
 * @param {{ fetchImpl?: Function, allowRemoteLookup?: boolean, timeoutMs?: number, log?: object }} [options]
 */
export async function lookupLoraByHash(sha256, options = {}) {
  if (options.allowRemoteLookup === false) {
    return { ok: false, skipped: true, reason: 'privacy_disabled' }
  }
  const normalized = String(sha256 || '')
    .trim()
    .toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(normalized)) {
    return { ok: false, skipped: true, reason: 'invalid_hash' }
  }
  const logger = options.log ?? log
  try {
    const res = await fetchJson(
      `${CIVITAI_API_BASE}/model-versions/by-hash/${normalized.toUpperCase()}`,
      {
        fetchImpl: options.fetchImpl ?? fetch,
        timeoutMs: options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
      },
    )
    if (!res.ok) return { ok: false, reason: res.reason }
    let card = civitaiVersionToCard(res.data)
    if (!card.ok && card.reason === 'unknown_model_type' && res.data.modelId) {
      const modelRes = await fetchJson(`${CIVITAI_API_BASE}/models/${res.data.modelId}`, {
        fetchImpl: options.fetchImpl ?? fetch,
        timeoutMs: options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
      })
      if (modelRes.ok) card = civitaiVersionToCard(res.data, modelRes.data)
    }
    return card.ok ? card : { ...card, message: civitaiTypeMessage(card.reason, card.modelType) }
  } catch (error) {
    logger?.warn?.(`lora_hash_lookup_failed detail=${String(error?.message || error)}`)
    return { ok: false, reason: 'network_error' }
  }
}

export function civitaiTypeMessage(reason, modelType = '') {
  if (reason === 'checkpoint' || /^checkpoint$/i.test(String(modelType || ''))) {
    return '这是完整底座模型（Checkpoint），不是 LoRA。请在模型选择器中添加底座模型。'
  }
  if (reason === 'unknown_model_type') {
    return 'Civitai 未返回模型类型，无法确认它是 LoRA；请使用明确标注为 LoRA 的版本。'
  }
  if (reason === 'no_lora_weights') {
    return '这个 Civitai LoRA 版本没有可用的 .safetensors 权重文件。'
  }
  if (reason === 'not_lora') {
    return `Civitai 模型类型${modelType ? `「${modelType}」` : ''}不是 LoRA。请使用 LoRA 类型的资源。`
  }
  return '无法从该 Civitai 资源读取 LoRA 信息。'
}

/**
 * 通过 HTTP Range 请求只读取远端 `.safetensors` 文件头（0 全量下载），直接喂给第 1 层读卡器。
 */
export async function readRemoteSafetensorsHeader(downloadUrl, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? 10000
  const headers = options.hfToken ? { Authorization: `Bearer ${options.hfToken}` } : {}
  try {
    const prefixRes = await fetchImpl(downloadUrl, {
      method: 'GET',
      headers: { ...headers, Range: 'bytes=0-7' },
      signal: timeoutSignal(timeoutMs),
    })
    if (!prefixRes.ok && prefixRes.status !== 206) {
      return { ok: false, reason: `http_${prefixRes.status}` }
    }
    const prefixBuf = Buffer.from(await prefixRes.arrayBuffer())
    if (prefixBuf.length < 8) return { ok: false, reason: 'invalid_header' }
    const headerBytes = Number(prefixBuf.readBigUInt64LE(0))
    if (
      !Number.isSafeInteger(headerBytes) ||
      headerBytes < 2 ||
      headerBytes > MAX_REMOTE_HEADER_BYTES
    ) {
      return { ok: false, reason: 'invalid_header' }
    }

    const headerRes = await fetchImpl(downloadUrl, {
      method: 'GET',
      headers: { ...headers, Range: `bytes=8-${7 + headerBytes}` },
      signal: timeoutSignal(timeoutMs),
    })
    if (!headerRes.ok && headerRes.status !== 206) {
      return { ok: false, reason: `http_${headerRes.status}` }
    }
    const headerBuf = Buffer.from(await headerRes.arrayBuffer())
    const headerText = headerBuf.subarray(0, headerBytes).toString('utf8')
    return readLoraHeader(headerText, {
      fileName: options.fileName || basename(downloadUrl.split('?')[0]),
      declaredFamily: options.declaredFamily || '',
    })
  } catch (error) {
    options.log?.warn?.(`lora_remote_header_failed detail=${String(error?.message || error)}`)
    return { ok: false, reason: 'network_error' }
  }
}

/** 第 3 层 AI 语义读卡 system prompt。 */
function semanticReaderSystemPrompt(locale = 'zh') {
  const lang = locale === 'en' ? 'English' : '简体中文'
  return [
    '你是 AIGC LoRA 模型能力卡提取助手。',
    '根据提供的 LoRA 名称、已知触发词与作者说明原文，提炼结构化能力卡 JSON。',
    '',
    '【硬性原则】',
    '1. 原词锁定：requiredTriggers 与 optionalTriggers 必须原样取自已知触发词或作者说明原文，严禁翻译、改写或编造近义词！',
    '2. 不编造参数：只有当作者说明里明确提到推荐权重（如 0.6-0.8、weight 0.7）时才填 weightRange；否则填 null。',
    '3. conflicts 只列出明确与该 LoRA 风格冲突的英文标签（如写实 LoRA 冲突 anime），不确定则留空数组。',
    `4. summary 用一句话（${lang}，不超过 40 字）概括该 LoRA 的核心风格/角色/动作定位。`,
    '',
    '只输出一个 JSON 对象，不要解释、不要 Markdown 围栏：',
    '{"summary":"一句话定位","requiredTriggers":[],"optionalTriggers":[],"weightRange":{"min":0.6,"max":0.9},"conflicts":[],"strongTags":[]}',
  ].join('\n')
}

/**
 * 第 3 层：AI 语义读卡（复用 `server/host-llm.js`）。
 * 未配置外部 LLM 时静默跳过，绝不编造。
 */
export async function enrichLoraCardWithLlm({
  name = '',
  family = '',
  triggers = [],
  description = '',
  ctx = null,
  locale = 'zh',
  hasConfiguredLlmImpl = hasConfiguredLlm,
  invokeLlmImpl = invokeLlm,
  log: logger = log,
} = {}) {
  if (!ctx || !hasConfiguredLlmImpl(ctx)) {
    return { ok: false, skipped: true, reason: 'llm_unconfigured' }
  }
  const cleanDesc = stripHtmlToText(description, 3200)
  const knownTriggers = Array.isArray(triggers)
    ? triggers.filter((t) => typeof t === 'string' && t.trim()).slice(0, 12)
    : []
  if (!cleanDesc && knownTriggers.length === 0) {
    return { ok: false, skipped: true, reason: 'no_source_text' }
  }

  const userLines = [
    name ? `LoRA 名称：${name}` : '',
    family ? `底座家族：${family}` : '',
    knownTriggers.length > 0 ? `已知触发词（原词锁定）：${knownTriggers.join(', ')}` : '',
    cleanDesc ? `作者说明原文：\n${cleanDesc}` : '',
  ].filter(Boolean)

  try {
    const raw = await invokeLlmImpl(ctx, {
      systemPrompt: semanticReaderSystemPrompt(locale),
      prompt: userLines.join('\n\n'),
      maxTokens: 450,
      timeoutMs: 15000,
      purpose: 'imagen-lora-card',
      log: logger,
      fallbackMessage: 'LoRA AI 语义读卡失败，保留确定性读卡结果',
    })
    if (!raw || typeof raw !== 'string') return { ok: false, reason: 'empty_llm_reply' }
    const parsed = extractJsonObject(raw)
    if (!parsed || typeof parsed !== 'object') return { ok: false, reason: 'invalid_llm_json' }
    return {
      ok: true,
      layer: 'ai_semantic',
      summary: typeof parsed.summary === 'string' ? parsed.summary.trim() : '',
      requiredTriggers: Array.isArray(parsed.requiredTriggers) ? parsed.requiredTriggers : [],
      optionalTriggers: Array.isArray(parsed.optionalTriggers) ? parsed.optionalTriggers : [],
      weightRange:
        parsed.weightRange && typeof parsed.weightRange === 'object' ? parsed.weightRange : null,
      conflicts: Array.isArray(parsed.conflicts) ? parsed.conflicts : [],
      strongTags: Array.isArray(parsed.strongTags) ? parsed.strongTags : [],
    }
  } catch (error) {
    logger?.warn?.(`lora_ai_card_failed detail=${String(error?.message || error)}`)
    return { ok: false, reason: 'llm_error' }
  }
}

/** 拉取 HF 仓库 README 原文（可选，失败静默忽略）。 */
async function fetchHfReadme(
  repo,
  revision,
  { fetchImpl = fetch, hfToken = '', timeoutMs = 6000 } = {},
) {
  const url = `https://huggingface.co/${repo}/raw/${revision || 'main'}/README.md`
  const headers = hfToken ? { Authorization: `Bearer ${hfToken}` } : {}
  try {
    const res = await fetchImpl(url, { method: 'GET', headers, signal: timeoutSignal(timeoutMs) })
    if (!res.ok) return ''
    const body = await res.text()
    return body.slice(0, 4000)
  } catch {
    return ''
  }
}

/**
 * 通过粘贴 Civitai / HuggingFace / ModelScope URL 生成 LoRA 能力卡。
 */
export async function inspectLoraUrl(rawUrl, options = {}) {
  const parsed = parseLoraUrl(rawUrl)
  if (!parsed.ok) {
    return {
      ok: false,
      reason: parsed.reason,
      message: '不支持的 LoRA 链接，请粘贴 Civitai、HuggingFace 或 ModelScope 链接',
    }
  }
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? 10000
  const allowLlm = options.allowLlm !== false

  if (parsed.provider === 'civitai') {
    const civitaiApiKey = typeof options.civitaiApiKey === 'string' ? options.civitaiApiKey.trim() : ''
    const hasKey = Boolean(civitaiApiKey)
    const primaryOrigin =
      parsed.origin === 'https://civitai.red' ? 'https://civitai.red' : 'https://civitai.com'
    const fallbackOrigin =
      primaryOrigin === 'https://civitai.red' ? 'https://civitai.com' : 'https://civitai.red'
    const civitaiHeaders = hasKey ? { Authorization: `Bearer ${civitaiApiKey}` } : {}
    const fetchCivitaiJson = async (apiPath) => {
      const first = await fetchJson(`${primaryOrigin}/api/v1${apiPath}`, {
        fetchImpl,
        headers: civitaiHeaders,
        timeoutMs,
      })
      if (first.ok) return first
      if (first.status === 404 || first.status === 403) {
        const second = await fetchJson(`${fallbackOrigin}/api/v1${apiPath}`, {
          fetchImpl,
          headers: civitaiHeaders,
          timeoutMs,
        })
        if (second.ok) return second
        return second.status === 401 || second.status === 403 || second.status === 429 ? second : first
      }
      return first
    }

    let versionPayload = null
    let modelPayload = null
    if (parsed.versionId) {
      const res = await fetchCivitaiJson(`/model-versions/${parsed.versionId}`)
      if (!res.ok) {
        return (
          civitaiHttpFailure(res, hasKey) || {
            ok: false,
            reason: res.reason,
            message: '无法从 Civitai 读取该模型版本信息',
          }
        )
      }
      versionPayload = res.data
    } else if (parsed.modelId) {
      const res = await fetchCivitaiJson(`/models/${parsed.modelId}`)
      if (!res.ok) {
        return (
          civitaiHttpFailure(res, hasKey) || {
            ok: false,
            reason: res.reason,
            message: '无法从 Civitai 读取该模型信息',
          }
        )
      }
      modelPayload = res.data
      const versions = Array.isArray(res.data?.modelVersions) ? res.data.modelVersions : []
      versionPayload = versions[0] || null
      if (!versionPayload)
        return { ok: false, reason: 'no_versions', message: '该 Civitai 模型没有可用版本' }
    }
    let typePayload = null
    if (!modelPayload && versionPayload && !versionPayload.model?.type && versionPayload.modelId) {
      const modelRes = await fetchCivitaiJson(`/models/${versionPayload.modelId}`)
      if (modelRes.ok) typePayload = modelRes.data
    }
    const layer2 = civitaiVersionToCard(versionPayload, modelPayload || typePayload)
    if (!layer2.ok) {
      return {
        ok: false,
        reason: layer2.reason,
        modelType: layer2.modelType || '',
        message: civitaiTypeMessage(layer2.reason, layer2.modelType),
      }
    }

    const layer3 = allowLlm
      ? await enrichLoraCardWithLlm({
          name: layer2.name,
          family: layer2.family,
          triggers: layer2.triggers,
          description: layer2.description,
          ctx: options.ctx,
          locale: options.locale,
          hasConfiguredLlmImpl: options.hasConfiguredLlmImpl,
          invokeLlmImpl: options.invokeLlmImpl,
          log: options.log,
        })
      : null

    const card = mergeLoraCard(null, layer2, layer3)
    return {
      ok: true,
      provider: 'civitai',
      url: parsed.url,
      repo: '',
      weight: layer2.fileName || '',
      downloadUrl: layer2.downloadUrl || '',
      sha256: layer2.sha256 || '',
      bytes: layer2.bytes || 0,
      card,
      trigger: card.requiredTriggers?.[0] || card.triggers?.[0] || '',
      weightRange: card.weightRange,
    }
  }

  // HuggingFace / ModelScope
  let layer1 = null
  if (parsed.downloadUrl && parsed.weight) {
    layer1 = await readRemoteSafetensorsHeader(parsed.downloadUrl, {
      fetchImpl,
      hfToken: options.hfToken || '',
      fileName: basename(parsed.weight),
      declaredFamily: options.declaredFamily || '',
      timeoutMs,
      log: options.log,
    })
  }
  const readme =
    parsed.provider === 'huggingface'
      ? await fetchHfReadme(parsed.repo, parsed.revision, {
          fetchImpl,
          hfToken: options.hfToken || '',
          timeoutMs: 6000,
        })
      : ''

  const layer2 = {
    ok: true,
    layer: 'hash_lookup',
    provider: parsed.provider,
    name: parsed.weight ? `${parsed.repo} / ${basename(parsed.weight)}` : parsed.repo,
    family: layer1?.ok ? layer1.family : options.declaredFamily || '',
    baseModel: '',
    triggers: [],
    description: readme,
    nsfw: false,
    previewUrl: '',
    sourceUrl: parsed.url,
    downloadUrl: parsed.downloadUrl || '',
    sha256: '',
  }

  const layer3 = allowLlm
    ? await enrichLoraCardWithLlm({
        name: layer2.name,
        family: layer1?.family || layer2.family,
        triggers: layer1?.triggers || [],
        description: readme,
        ctx: options.ctx,
        locale: options.locale,
        hasConfiguredLlmImpl: options.hasConfiguredLlmImpl,
        invokeLlmImpl: options.invokeLlmImpl,
        log: options.log,
      })
    : null

  const card = mergeLoraCard(layer1, layer2, layer3)
  if (!card.ok) {
    return {
      ok: false,
      reason: card.reason || 'not_lora',
      message:
        card.reason === 'not_lora'
          ? '这个 safetensors 文件不包含 LoRA 张量，看起来是完整底座模型（Checkpoint）或其他非 LoRA 权重，不能作为 LoRA 加载。'
          : civitaiTypeMessage(card.reason, card.modelType),
    }
  }
  return {
    ok: true,
    provider: parsed.provider,
    url: parsed.url,
    repo: parsed.repo,
    weight: parsed.weight || '',
    downloadUrl: parsed.downloadUrl || '',
    sha256: '',
    card,
    trigger: card.requiredTriggers?.[0] || card.triggers?.[0] || '',
    weightRange: card.weightRange,
  }
}

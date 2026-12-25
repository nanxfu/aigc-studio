/**
 * LoRA 读卡器第 1 层：从 `.safetensors` 文件头确定性提取能力信息（0 算力、0 网络）。
 *
 * 输入是已经读到的 JSON 头文本（二进制读取由调用方完成），输出结构化卡片：
 *   - 架构指纹：由 tensor key 前缀 + `ss_network_module` 推断 SDXL / FLUX / Wan / LTX；
 *   - 网络类型与维度：`ss_network_module` / `ss_network_dim` / `ss_network_alpha`；
 *   - 训练词频：`ss_tag_frequency` → 高频触发词（原词锁定，不改写）；
 *   - 建议权重区间：训练时的 `ss_learning_rate` / 网络类型给出的保守区间。
 *
 * 这是 Phase 1（自定义 LoRA 卡）的第一层；SHA-256 反查与 AI 语义读卡在后续层叠加，
 * 但「原词锁定」红线从这里就生效：`triggers` 只做去空白，绝不做近义词改写。
 */

/** 支持的底座家族（与运行时加载器一致）。 */
export const LORA_FAMILIES = Object.freeze(['sdxl', 'flux2', 'zimage', 'chroma', 'wan', 'ltx'])

/** 单次读卡最多保留的触发词数量。 */
const MAX_TRIGGERS = 12

/** 权重建议区间的保守兜底：多数社区 LoRA 在 0.6~0.9 之间稳定。 */
const DEFAULT_WEIGHT_RANGE = Object.freeze({ min: 0.5, max: 0.9 })

function text(value, limit) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : ''
}

const LORA_MODEL_TYPE_RE = /^(lora|locon|dora)$/i

/**
 * 判断一条卡片或 LoRA 规格是否明确属于非 LoRA 资产（Checkpoint / VAE / Embedding 等）。
 * LoRA 卡片库只收纳合法 LoRA；明确非 LoRA 的条目禁止入库也禁止加载。
 */
export function isNonLoraAsset(entry) {
  if (!entry || typeof entry !== 'object') return false
  const card = entry.card && typeof entry.card === 'object' ? entry.card : null
  const assetType = text(entry.assetType || card?.assetType, 32).toLowerCase()
  const reason = text(entry.invalidReason || card?.reason, 32).toLowerCase()
  const modelType = text(entry.modelType || card?.modelType, 60)

  if (
    assetType === 'checkpoint' ||
    assetType === 'base_model' ||
    assetType === 'not_lora' ||
    reason === 'checkpoint' ||
    reason === 'not_lora'
  ) {
    return true
  }
  return Boolean(modelType && !LORA_MODEL_TYPE_RE.test(modelType))
}

/**
 * 历史遗留的 Civitai 卡片（保存时未记录 assetType / modelType）在首次点击时需回源确认一次；
 * 确认是 LoRA 则原地补齐字段，若不是 LoRA 则直接从仓库移除。
 */
export function isLegacyUnverifiedCivitaiCard(entry) {
  if (!entry || typeof entry !== 'object' || entry.source === 'local') return false
  if (isNonLoraAsset(entry)) return false
  const card = entry.card && typeof entry.card === 'object' ? entry.card : null
  const assetType = text(entry.assetType || card?.assetType, 32).toLowerCase()
  const modelType = text(entry.modelType || card?.modelType, 60)
  if (assetType === 'lora' || (modelType && LORA_MODEL_TYPE_RE.test(modelType))) return false
  const provider = text(entry.provider || card?.provider, 32).toLowerCase()
  return provider === 'civitai'
}

/** 从 tensor key 前缀统计各架构的证据强度。 */
function familyEvidence(tensorKeys) {
  const hits = { sdxl: 0, flux2: 0, zimage: 0, chroma: 0, wan: 0, ltx: 0 }
  const patterns = [
    ['sdxl', /lora_unet_(down_blocks|up_blocks|mid_block)|lora_te[12]_|text_encoder_2/i],
    ['flux2', /double_blocks|single_blocks|transformer_blocks/i],
    ['zimage', /zimage|dit_blocks/i],
    ['chroma', /chroma/i],
    ['wan', /blocks\.\d+\.(self_attn|cross_attn)|wan_/i],
    ['ltx', /ltx|transformer\.layers\.\d+\.attn/i],
  ]
  for (const key of tensorKeys) {
    for (const [family, pattern] of patterns) {
      if (pattern.test(key)) hits[family] += 1
    }
  }
  return hits
}

/** 已知网络类型的权重建议（经验值，随后续实测校准）。 */
function weightRangeFor(module, dim) {
  if (/lycoris|lokr|hada/i.test(module)) return { min: 0.4, max: 0.8 }
  if (Number.isFinite(dim) && dim >= 128) return { min: 0.4, max: 0.7 }
  if (Number.isFinite(dim) && dim <= 8) return { min: 0.7, max: 1.0 }
  return { ...DEFAULT_WEIGHT_RANGE }
}

/** `ss_tag_frequency` 可能是 JSON 字符串；取每个 bucket 的高频词，按训练次数降序。 */
export function tagFrequencyOf(raw) {
  let value = raw
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return []
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return []
  const counts = new Map()
  for (const bucket of Object.values(value)) {
    if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue
    for (const [tag, count] of Object.entries(bucket)) {
      const key = text(tag, 120)
      const number = Number(count)
      if (!key || !Number.isFinite(number) || number <= 0) continue
      counts.set(key, Math.max(counts.get(key) ?? 0, number))
    }
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])
}

/**
 * 解析 safetensors 头，生成 LoRA 能力卡。
 *
 * @param {string | object} rawHeader 头部 JSON 文本或已解析对象
 * @param {{ fileName?: string, declaredFamily?: string }} [options]
 * @returns {{
 *   ok: boolean, reason?: string, family: string, familyEvidence: object,
 *   name: string, networkModule: string, dim: number | null, alpha: number | null,
 *   triggers: string[], weightRange: { min: number, max: number },
 *   tensorCount: number, trainedTags: number
 * }}
 */
export function readLoraHeader(rawHeader, options = {}) {
  let parsed = rawHeader
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed)
    } catch {
      return { ok: false, reason: 'invalid_header' }
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'invalid_header' }
  }
  const meta =
    parsed.__metadata__ && typeof parsed.__metadata__ === 'object' ? parsed.__metadata__ : {}
  const tensorKeys = Object.keys(parsed).filter((key) => key !== '__metadata__')
  if (tensorKeys.length === 0) return { ok: false, reason: 'no_tensors' }
  if (
    !tensorKeys.some((key) =>
      /(?:lora_(?:up|down|a|b)|lora(?:_linear_layer)?\.(?:up|down)|hada_w\d+_[ab]|lokr_w\d|lora_a|lora_b)(?:\.|$)/i.test(
        key,
      ),
    )
  ) {
    return { ok: false, reason: 'not_lora' }
  }

  const evidence = familyEvidence(tensorKeys)
  const declared = text(options.declaredFamily, 24).toLowerCase()
  let family = ''
  let best = 0
  for (const [name, count] of Object.entries(evidence)) {
    if (count > best) {
      best = count
      family = name
    }
  }
  // 头部证据不足时尊重用户声明的底座（导入时已人工确认），但仍标注弱证据。
  if (!family && declared) family = declared
  if (!family) return { ok: false, reason: 'unknown_family', familyEvidence: evidence }

  const module = text(meta.ss_network_module, 60)
  const dim = Number.parseInt(meta.ss_network_dim, 10)
  const alpha = Number.parseInt(meta.ss_network_alpha, 10)
  const frequency = tagFrequencyOf(meta.ss_tag_frequency)
  // 触发词：训练词频最高的少量标签即社区所谓「触发词」；原词锁定，不改写。
  const triggers = frequency.slice(0, MAX_TRIGGERS).map(([tag]) => tag)

  return {
    ok: true,
    assetType: 'lora',
    family,
    familyEvidence: evidence,
    name: text(options.fileName, 160),
    networkModule: module,
    dim: Number.isFinite(dim) ? dim : null,
    alpha: Number.isFinite(alpha) ? alpha : null,
    triggers,
    weightRange: weightRangeFor(module, Number.isFinite(dim) ? dim : null),
    tensorCount: tensorKeys.length,
    trainedTags: frequency.length,
  }
}

/**
 * 把能力卡合并进 LoRA 规格：只补缺省值，不覆盖用户已设置的 scale / trigger。
 *
 * @param {object} spec 归一化后的 LoRA 规格（见 normalizeLoraSpec）
 * @param {object} card `readLoraHeader` 的输出
 */
export function applyLoraCard(spec, card) {
  if (!spec || typeof spec !== 'object' || !card || !card.ok) return spec
  const next = { ...spec }
  if (!next.family && card.family) next.family = card.family
  if (!next.trigger && card.triggers.length > 0) next.trigger = card.triggers[0]
  if (!next.weightRange && card.weightRange) next.weightRange = { ...card.weightRange }
  return next
}

/**
 * LoRA 校验：底座家族与推荐权重区间。
 *
 * @param {{ family?: string, weightRange?: {min:number,max:number} }} spec
 * @param {{ family?: string }} preset
 * @param {number} scale
 */
export function loraWarnings(spec, preset, scale) {
  const warnings = []
  const specFamily = text(spec?.family, 24).toLowerCase()
  const presetFamily = text(preset?.family, 24).toLowerCase()
  if (specFamily && presetFamily && !familiesCompatible(specFamily, presetFamily)) {
    warnings.push({
      id: 'lora.family_mismatch',
      message: `LoRA 适用 ${specFamily}，当前模型是 ${presetFamily}`,
    })
  }
  const range = spec?.weightRange
  const value = Number(scale)
  if (range && Number.isFinite(value) && (value < range.min || value > range.max)) {
    warnings.push({
      id: 'lora.weight_out_of_range',
      message: `权重 ${value} 超出建议区间 ${range.min}~${range.max}`,
    })
  }
  return warnings
}

/** SDXL 家族的不同别名可互换（SDXL / Illustrious / Pony / NoobAI 都属于 sdxl）；Anima / FLUX.1 / FLUX.2 各自独立。 */
export function familiesCompatible(left, right) {
  const norm = (value) => {
    const family = text(value, 24).toLowerCase()
    if (['illustrious', 'pony', 'noobai'].includes(family)) return 'sdxl'
    if (family === 'z-image') return 'zimage'
    if (family === 'wan22') return 'wan'
    return family
  }
  return norm(left) === norm(right)
}

/** 将社区平台（Civitai / HF / ModelScope）的底座名称映射到内部 family。 */
export function mapBaseModelFamily(rawBaseModel) {
  const value = text(rawBaseModel, 80).toLowerCase()
  if (!value) return ''
  if (/\banima\b/.test(value)) return 'anima'
  if (/sdxl|pony|illustrious|noobai/.test(value)) return 'sdxl'
  if (/\bflux[\s._-]*2\b|flux2/.test(value)) return 'flux2'
  if (/\bflux\b/.test(value)) return 'flux1'
  if (/wan\s*2|wan\s*video|\bwan\b/.test(value)) return 'wan'
  if (/ltx/.test(value)) return 'ltx'
  if (/chroma/.test(value)) return 'chroma'
  if (/z[\s-]?image/.test(value)) return 'zimage'
  if (/\bqwen\b/.test(value)) return 'qwen'
  return ''
}

/** 去除社区说明中的 HTML 标签并折叠空白，保留纯文本供第 3 层 AI 语义读卡。 */
export function stripHtmlToText(raw, limit = 4000) {
  if (typeof raw !== 'string' || !raw.trim()) return ''
  return raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, limit)
}

/** 仅在括号/方括号/花括号层级为 0 时按逗号切分，避免拆碎模板词如 `chest is (A, B, C)`。 */
function splitTopLevelCommas(raw) {
  const parts = []
  let start = 0
  let paren = 0
  let bracket = 0
  let brace = 0
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (ch === '(' || ch === '（') paren += 1
    else if (ch === ')' || ch === '）') paren = Math.max(0, paren - 1)
    else if (ch === '[' || ch === '【') bracket += 1
    else if (ch === ']' || ch === '】') bracket = Math.max(0, bracket - 1)
    else if (ch === '{') brace += 1
    else if (ch === '}') brace = Math.max(0, brace - 1)
    else if ((ch === ',' || ch === '，') && paren === 0 && bracket === 0 && brace === 0) {
      parts.push(raw.slice(start, i))
      start = i + 1
    }
  }
  parts.push(raw.slice(start))
  return parts
}

/**
 * 切分、去空白并大小写不敏感去重触发词列表（原词锁定，不截断、不改写）。
 * 括号内的逗号会被保留在同一条目中，防止把同组备选词拆成残缺片段。
 */
export function splitTriggerWords(sources, limit = 0) {
  if (!Array.isArray(sources)) return []
  const merged = []
  const seen = new Set()
  for (const raw of sources) {
    if (typeof raw !== 'string') continue
    for (const part of splitTopLevelCommas(raw)) {
      const word = part.trim()
      if (!word) continue
      const key = word.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(word)
      if (limit > 0 && merged.length >= limit) return merged
    }
  }
  return merged
}

/** 去重并规范化触发词列表（只做去空白，严守原词锁定原则，绝不做近义词改写）。 */
function dedupeExactTerms(lists, limit = MAX_TRIGGERS) {
  const seen = new Set()
  const out = []
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    for (const raw of list) {
      const term = text(raw, 120)
      if (!term) continue
      const key = term.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(term)
      if (out.length >= limit) return out
    }
  }
  return out
}

/**
 * 解析 Civitai / HuggingFace / ModelScope LoRA 链接。
 *
 * @param {string} rawUrl
 */
export function buildCivitaiDownloadUrl(versionId, { nsfw = false } = {}) {
  const id = encodeURIComponent(String(versionId || '').trim())
  const host = nsfw ? 'civitai.red' : 'civitai.com'
  return id ? `https://${host}/api/download/models/${id}` : ''
}

export function parseLoraUrl(rawUrl) {
  const input = text(rawUrl, 1024)
  if (!input) return { ok: false, reason: 'empty_url' }
  let parsed
  try {
    parsed = new URL(input)
  } catch {
    return { ok: false, reason: 'invalid_url' }
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, reason: 'invalid_protocol' }
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '')
  const pathname = parsed.pathname.replace(/\/+$/, '')

  if (host === 'civitai.com') {
    const dlMatch = pathname.match(/^\/api\/download\/models\/(\d+)$/)
    if (dlMatch) {
      return {
        ok: true,
        provider: 'civitai',
        modelId: '',
        versionId: dlMatch[1],
        url: input,
      }
    }
    const modelMatch = pathname.match(/^\/models\/(\d+)(?:\/[^/]+)?$/)
    if (modelMatch) {
      const versionId = parsed.searchParams.get('modelVersionId') || ''
      return {
        ok: true,
        provider: 'civitai',
        modelId: modelMatch[1],
        versionId: /^\d+$/.test(versionId) ? versionId : '',
        url: input,
      }
    }
    return { ok: false, reason: 'unsupported_civitai_url' }
  }

  if (host === 'huggingface.co' || host === 'hf-mirror.com') {
    const fileMatch = pathname.match(
      /^\/([^/]+\/[^/]+)\/(blob|resolve)\/([^/]+)\/(.+\.safetensors)$/i,
    )
    if (fileMatch) {
      const [, repo, , revision, weight] = fileMatch
      return {
        ok: true,
        provider: 'huggingface',
        repo,
        revision,
        weight: decodeURIComponent(weight),
        downloadUrl: `https://${host}/${repo}/resolve/${revision}/${weight}`,
        url: input,
      }
    }
    const repoMatch = pathname.match(/^\/([^/]+\/[^/]+)(?:\/tree\/([^/]+))?$/)
    if (repoMatch) {
      return {
        ok: true,
        provider: 'huggingface',
        repo: repoMatch[1],
        revision: repoMatch[2] || 'main',
        weight: '',
        downloadUrl: '',
        url: input,
      }
    }
    return { ok: false, reason: 'unsupported_hf_url' }
  }

  if (host === 'modelscope.cn') {
    const msFile = pathname.match(
      /^\/models\/([^/]+\/[^/]+)\/(?:file\/view|resolve)\/([^/]+)\/(.+\.safetensors)$/i,
    )
    if (msFile) {
      const [, repo, revision, weight] = msFile
      return {
        ok: true,
        provider: 'modelscope',
        repo,
        revision,
        weight: decodeURIComponent(weight),
        downloadUrl: `https://modelscope.cn/models/${repo}/resolve/${revision}/${weight}`,
        url: input,
      }
    }
    const msRepo = pathname.match(/^\/models\/([^/]+\/[^/]+)(?:\/files)?$/)
    if (msRepo) {
      return {
        ok: true,
        provider: 'modelscope',
        repo: msRepo[1],
        revision: 'master',
        weight: '',
        downloadUrl: '',
        url: input,
      }
    }
    return { ok: false, reason: 'unsupported_modelscope_url' }
  }

  return { ok: false, reason: 'unsupported_host' }
}

/**
 * 从社区说明文本中提取推荐权重区间（仅接受显式区间，绝不猜测单值或编造）。
 * 支持中英文写法：`weight 0.6-0.85`、`推荐权重：0.6~0.9`、`between 0.5 and 0.8` 等。
 *
 * @param {unknown} rawText
 * @returns {{ min: number, max: number } | null}
 */
export function extractWeightRangeFromText(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null
  const corpus = rawText.slice(0, 4000)
  const patterns = [
    /(?:推荐|建议)?\s*(?:权重|强度|weight|scale|strength)[^\d\n]{0,18}(\d+(?:\.\d+)?)\s*(?:-|–|—|~|～|至|到|to|and)\s*(\d+(?:\.\d+)?)/gi,
    /between\s+(\d+(?:\.\d+)?)\s+and\s+(\d+(?:\.\d+)?)/gi,
    /(?:use|run|set)\s+(?:it\s+)?(?:at|around|with)\s+(?:weight|scale|strength)?\s*(\d+(?:\.\d+)?)\s*(?:-|–|—|~|～|to)\s*(\d+(?:\.\d+)?)/gi,
  ]
  for (const pattern of patterns) {
    let match
    while ((match = pattern.exec(corpus)) !== null) {
      const min = Number(match[1])
      const max = Number(match[2])
      const range = validWeightRange({ min, max })
      if (range) return range
    }
  }
  return null
}

/**
 * 将 Civitai `/api/v1/model-versions/*` 响应规范化为第 2 层能力卡。
 *
 * @param {object} versionPayload Civitai ModelVersion 对象
 * @param {object | null} [modelPayload] 可选的父级 Model 对象
 */
export function civitaiVersionToCard(versionPayload, modelPayload = null) {
  if (!versionPayload || typeof versionPayload !== 'object') {
    return { ok: false, reason: 'empty_payload' }
  }
  const modelInfo = modelPayload || versionPayload.model || {}
  const modelType = text(modelInfo.type || versionPayload.model?.type, 60)
  if (!modelType) return { ok: false, reason: 'unknown_model_type' }
  if (!/^(lora|locon|dora)$/i.test(modelType)) {
    return {
      ok: false,
      reason: modelType.toLowerCase() === 'checkpoint' ? 'checkpoint' : 'not_lora',
      modelType,
    }
  }
  const files = Array.isArray(versionPayload.files) ? versionPayload.files : []
  const weights = files.filter(
    (item) =>
      (!item?.type || item.type === 'Model') && /\.safetensors$/i.test(String(item?.name || '')),
  )
  const primaryFile = weights.find((item) => item.primary) || weights[0]
  if (!primaryFile) return { ok: false, reason: 'no_lora_weights' }

  const rawTrainedWords = Array.isArray(versionPayload.trainedWords)
    ? versionPayload.trainedWords
    : []
  const triggers = dedupeExactTerms([splitTriggerWords(rawTrainedWords)], MAX_TRIGGERS)

  const modelId = String(versionPayload.modelId ?? modelInfo.id ?? '').trim()
  const versionId = String(versionPayload.id ?? '').trim()
  const modelName = text(modelInfo.name, 120)
  const versionName = text(versionPayload.name, 80)
  const displayName =
    modelName && versionName && !modelName.toLowerCase().includes(versionName.toLowerCase())
      ? `${modelName} (${versionName})`
      : modelName || versionName || text(primaryFile?.name, 160)

  const baseModel = text(versionPayload.baseModel, 60)
  const family = mapBaseModelFamily(baseModel)
  const description = stripHtmlToText(
    [modelInfo.description || '', versionPayload.description || ''].filter(Boolean).join('\n\n'),
    4000,
  )
  const images = Array.isArray(versionPayload.images) ? versionPayload.images : []
  const preview = images.find((img) => img && typeof img.url === 'string' && img.url.trim())
  const sha256 = text(primaryFile?.hashes?.SHA256, 64).toLowerCase()
  const bytes = Math.round(Number(primaryFile.sizeKB) * 1024)
  const weightRange =
    validWeightRange(versionPayload.weightRange) ||
    validWeightRange(modelInfo.weightRange) ||
    extractWeightRangeFromText(description) ||
    extractWeightRangeFromText(versionPayload.name)

  return {
    ok: true,
    assetType: 'lora',
    ...(Number.isSafeInteger(bytes) && bytes > 0 ? { bytes } : {}),
    ...(weightRange ? { weightRange } : {}),
    layer: 'hash_lookup',
    provider: 'civitai',
    modelId,
    versionId,
    name: displayName,
    modelType,
    fileName: text(primaryFile?.name, 160),
    family,
    baseModel,
    triggers,
    description,
    nsfw: Boolean(modelInfo.nsfw || versionPayload.nsfw),
    previewUrl: preview ? text(preview.url, 512) : '',
    sourceUrl: modelId
      ? `https://civitai.com/models/${modelId}${versionId ? `?modelVersionId=${versionId}` : ''}`
      : '',
    downloadUrl: text(primaryFile?.downloadUrl || versionPayload.downloadUrl, 512),
    sha256: /^[a-f0-9]{64}$/.test(sha256) ? sha256 : '',
  }
}

/** 校验权重区间合法性。 */
function validWeightRange(range) {
  if (!range || typeof range !== 'object') return null
  const min = Number(range.min)
  const max = Number(range.max)
  if (!Number.isFinite(min) || !Number.isFinite(max)) return null
  if (min < 0 || max > 2 || min > max) return null
  return {
    min: Math.round(min * 100) / 100,
    max: Math.round(max * 100) / 100,
  }
}

/**
 * 三层递进合并 LoRA 能力卡：
 *   - Layer 1（文件头）：架构指纹、网络维度、训练高频词、经验权重区间；
 *   - Layer 2（SHA-256 反查 / URL 抓卡）：官方触发词、底座版本、原文说明、NSFW 标记、预览图；
 *   - Layer 3（AI 语义读卡）：一句话定位、必选/可选触发词、推荐权重、强响应词、冲突词。
 *
 * 原词锁定红线：Layer 3 产出的 requiredTriggers 必须在 Layer 1/2 触发词或原文中真实出现，
 * 防止 LLM 改写近义词或凭空编造触发词。
 */
export function mergeLoraCard(layer1 = null, layer2 = null, layer3 = null) {
  const invalidLayer = [layer1, layer2].find(
    (layer) => layer && ['checkpoint', 'not_lora', 'unknown_model_type'].includes(layer.reason),
  )
  if (invalidLayer) return { ...invalidLayer, layers: [] }
  const hasL1 = Boolean(layer1 && layer1.ok)
  const hasL2 = Boolean(layer2 && layer2.ok)
  const hasL3 = Boolean(layer3 && layer3.ok)
  if (!hasL1 && !hasL2 && !hasL3) {
    return {
      ok: false,
      reason: layer1?.reason || layer2?.reason || layer3?.reason || 'empty_card',
      layers: [],
    }
  }

  const layers = []
  if (hasL1) layers.push('header')
  if (hasL2) layers.push('hash_lookup')
  if (hasL3) layers.push('ai_semantic')

  // 架构优先取确定性文件头，其次取 Layer 2 平台元数据。
  const family = (hasL1 && layer1.family) || (hasL2 && layer2.family) || ''
  // 官方触发词（Layer 2）置顶，训练词频（Layer 1）补充，全部原词锁定。
  const baseTriggers = dedupeExactTerms(
    [hasL2 ? layer2.triggers : [], hasL1 ? layer1.triggers : []],
    MAX_TRIGGERS,
  )

  const evidenceCorpus = [
    ...baseTriggers,
    hasL2 ? layer2.description || '' : '',
    hasL1 ? layer1.name || '' : '',
  ]
    .join('\n')
    .toLowerCase()

  const verifiedRequired = hasL3
    ? dedupeExactTerms([layer3.requiredTriggers], 6).filter((term) =>
        evidenceCorpus.includes(term.toLowerCase()),
      )
    : []
  const verifiedOptional = hasL3
    ? dedupeExactTerms([layer3.optionalTriggers], 8).filter(
        (term) =>
          evidenceCorpus.includes(term.toLowerCase()) &&
          !verifiedRequired.some((req) => req.toLowerCase() === term.toLowerCase()),
      )
    : []

  const triggers = dedupeExactTerms(
    [verifiedRequired, baseTriggers, verifiedOptional],
    MAX_TRIGGERS,
  )
  const zhTags = hasL3
    ? dedupeExactTerms([layer3.zhTags, layer3.usageTags], 12)
    : []
  const weightRange =
    (hasL3 && validWeightRange(layer3.weightRange)) ||
    (hasL2 && validWeightRange(layer2.weightRange)) ||
    (hasL1 && validWeightRange(layer1.weightRange)) ||
    { ...DEFAULT_WEIGHT_RANGE }

  return {
    ok: true,
    ...((hasL1 && layer1.assetType === 'lora') || (hasL2 && layer2.assetType === 'lora')
      ? { assetType: 'lora' }
      : {}),
    ...(hasL2 && layer2.bytes ? { bytes: layer2.bytes } : {}),
    layers,
    family,
    name: (hasL2 && layer2.name) || (hasL1 && layer1.name) || '',
    baseModel: (hasL2 && layer2.baseModel) || '',
    networkModule: (hasL1 && layer1.networkModule) || '',
    dim: hasL1 ? (layer1.dim ?? null) : null,
    alpha: hasL1 ? (layer1.alpha ?? null) : null,
    triggers,
    requiredTriggers: verifiedRequired,
    optionalTriggers: verifiedOptional,
    zhTags,
    weightRange,
    summary: hasL3 ? text(layer3.summary, 160) : '',
    conflicts: hasL3 ? dedupeExactTerms([layer3.conflicts], 8) : [],
    strongTags: hasL3 ? dedupeExactTerms([layer3.strongTags], 10) : [],
    nsfw: hasL2 ? Boolean(layer2.nsfw) : false,
    previewUrl: hasL2 ? text(layer2.previewUrl, 512) : '',
    sourceUrl: hasL2 ? text(layer2.sourceUrl, 512) : '',
    provider: hasL2 ? text(layer2.provider, 32) : '',
    modelType: hasL2 ? text(layer2.modelType, 60) : '',
    trainedTags: hasL1 ? (layer1.trainedTags ?? 0) : 0,
    tensorCount: hasL1 ? (layer1.tensorCount ?? 0) : 0,
  }
}

/**
 * 将表单中的当前 `styleLora` 转为 L1 Linter 所需的 `activeLoras` 列表。
 * 若用户已在 `styleLora.trigger` 填好自动前置触发词，则不重复触发 `lora.missing_trigger`。
 */
export function styleLoraToActiveLoras(styleLora) {
  if (!styleLora || typeof styleLora !== 'object' || styleLora.id === 'none') return []
  const card = styleLora.card && typeof styleLora.card === 'object' ? styleLora.card : null
  const autoTrigger = text(styleLora.trigger, 120).toLowerCase()

  let candidateTriggers = []
  if (card && Array.isArray(card.requiredTriggers) && card.requiredTriggers.length > 0) {
    candidateTriggers = card.requiredTriggers
  } else if (!autoTrigger && card && Array.isArray(card.triggers) && card.triggers.length > 0) {
    candidateTriggers = [card.triggers[0]]
  }
  const triggers = candidateTriggers.filter((term) => {
    const normalized = text(term, 120).toLowerCase()
    return normalized && normalized !== autoTrigger
  })

  const weightRange = validWeightRange(styleLora.weightRange) || validWeightRange(card?.weightRange)
  const conflicts = card && Array.isArray(card.conflicts) ? card.conflicts : []
  const strongTags = card && Array.isArray(card.strongTags) ? card.strongTags : []
  const allTriggers = dedupeExactTerms(
    [
      styleLora.trigger ? [styleLora.trigger] : [],
      card?.requiredTriggers,
      card?.triggers,
      strongTags,
    ],
    MAX_TRIGGERS,
  )
  const weight = Number(styleLora.scale)
  const name = text(styleLora.name || card?.name || styleLora.id, 120) || 'LoRA'

  return [
    {
      name,
      triggers,
      allTriggers,
      ...(Number.isFinite(weight) ? { weight } : {}),
      ...(weightRange ? { weightRange } : {}),
      ...(conflicts.length > 0 ? { conflicts } : {}),
      ...(strongTags.length > 0 ? { strongTags } : {}),
    },
  ]
}

/**
 * L1 联想置顶：将当前已挂载 LoRA 的触发词与高频/强响应词置顶到联想列表最前方。
 *
 * @param {Array<{ name?: string, triggers?: string[], allTriggers?: string[], strongTags?: string[] }>} activeLoras
 * @param {string} query 当前光标处的输入片段
 * @param {Array<object>} baseItems 词库检索返回的基础候选
 * @param {number} [limit=8]
 */
export function pinLoraSuggestions(activeLoras, query, baseItems = [], limit = 8) {
  const list = Array.isArray(baseItems) ? baseItems : []
  if (!Array.isArray(activeLoras) || activeLoras.length === 0) return list.slice(0, limit)
  const needle = text(query, 80).toLowerCase()
  const pinned = []
  const seen = new Set()

  for (const lora of activeLoras) {
    if (!lora || typeof lora !== 'object') continue
    const loraName = text(lora.name, 80) || 'LoRA'
    const pool = dedupeExactTerms([lora.allTriggers, lora.triggers, lora.strongTags], MAX_TRIGGERS)
    for (const term of pool) {
      const lower = term.toLowerCase()
      if (seen.has(lower)) continue
      if (needle && !lower.includes(needle) && !lower.replace(/_/g, ' ').includes(needle)) continue
      seen.add(lower)
      pinned.push({
        tag: term,
        zh: [loraName],
        cat: 'lora',
        count: 0,
        affinity: 1,
        source: 'lora',
        loraName,
      })
      if (pinned.length >= limit) break
    }
    if (pinned.length >= limit) break
  }

  if (pinned.length === 0) return list.slice(0, limit)
  const merged = [...pinned]
  for (const item of list) {
    if (!item || typeof item.tag !== 'string') continue
    if (seen.has(item.tag.toLowerCase())) continue
    seen.add(item.tag.toLowerCase())
    merged.push(item)
    if (merged.length >= limit) break
  }
  return merged.slice(0, limit)
}

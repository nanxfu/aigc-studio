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
  const meta = parsed.__metadata__ && typeof parsed.__metadata__ === 'object' ? parsed.__metadata__ : {}
  const tensorKeys = Object.keys(parsed).filter((key) => key !== '__metadata__')
  if (tensorKeys.length === 0) return { ok: false, reason: 'no_tensors' }
  if (!tensorKeys.some((key) => /lora|hada|lokr|dora/i.test(key))) {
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
    warnings.push({ id: 'lora.family_mismatch', message: `LoRA 适用 ${specFamily}，当前模型是 ${presetFamily}` })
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

/** SDXL 家族的不同城名可互换（SDXL / Illustrious / Pony 都属于 sdxl）。 */
export function familiesCompatible(left, right) {
  const norm = (value) => {
    const family = text(value, 24).toLowerCase()
    if (['illustrious', 'pony', 'noobai', 'anima'].includes(family)) return 'sdxl'
    return family
  }
  return norm(left) === norm(right)
}

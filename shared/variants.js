/**
 * 模型精度档（variants）的唯一判定口径。
 *
 * 资产层只描述“同一模型有哪些可选精度档”；Host 在入队时决定本次实际加载哪一档，
 * Worker 只认最终下发的 pipeline，不自行猜测。这样旧客户端不传 variantId 时仍能保持
 * 云端始终使用全精度，本机按实际 GGUF 资产解析；旧量化记录仍可读取。
 *
 * 该模块不 import React / Node / 模型目录，Host 与 Client 可共用。
 */

import { localGpuAssetOf, localGpuAssetsForPreset, localGpuModelStateOf } from './local-gpu-ui.js'
import { variantProfilesOf } from './runtime-plan-schema.js'

export const FULL_VARIANT_ID = 'full'
export const AUTO_VARIANT_ID = 'auto'

/** 公开精度选项（构建期生成；缺省返回空数组，旧资产不需要补字段）。 */
export function precisionOptionsOf(preset) {
  return Array.isArray(preset?.precisionOptions) ? preset.precisionOptions : []
}

/** 精度选项的展示名；缺省回退到 precision / id。 */
export function variantLabelOf(option, isEn = false) {
  if (!option || typeof option !== 'object') return ''
  const label = option.label
  if (label && typeof label === 'object') {
    const preferred = isEn ? label.en : label.zh
    if (typeof preferred === 'string' && preferred.trim()) return preferred.trim()
  }
  return typeof option.precision === 'string' ? option.precision : String(option.id || '')
}

/** 请求值是否是一个明确的精度档 id（不是 auto / 空）。 */
export function isExplicitVariantId(value) {
  return typeof value === 'string' && value.trim() !== '' && value.trim() !== AUTO_VARIANT_ID
}

/** 云端使用全精度底座；量化仅供本机。旧变体保留用于读取历史元数据。 */
function isQuantizedVariant(option) {
  return option?.runtime === 'sd-cpp' || Boolean(option?.pipeline?.quantization)
    || /^(?:GGUF|Q[2-8](?:_|\b)|INT[248]|FP8)/i.test(option?.precision || '')
}

/**
 * 新客户端提交前的精度档归一：有多个档位时，空值 / 非法值一律回落到 `auto`，
 * 让“界面显示自动”和“Host 实际路由”保持一致；没有档位的模型返回空串（不下发字段）。
 */
export function variantRequestOf(preset, current) {
  const options = precisionOptionsOf(preset)
  if (options.length <= 1) return ''
  const id = typeof current === 'string' ? current.trim() : ''
  if (id === AUTO_VARIANT_ID || options.some((item) => item && item.id === id)) return id
  return AUTO_VARIANT_ID
}

/** Host-side variant inventory: maintained plans first, local backend assets second. */
function variantsOfPreset(preset) {
  if (!preset || typeof preset !== 'object') return []
  const variants = [...(variantProfilesOf(preset) || [])]
  const seen = new Set(variants.map((item) => item.id))
  for (const asset of localGpuAssetsForPreset(preset.id)) {
    if (!asset?.available || !asset.variantId || seen.has(asset.variantId)) continue
    const downloadGb = Math.round(asset.bytes / 1024 ** 3 * 100) / 100
    variants.push({
      id: asset.variantId,
      label: { zh: asset.precision, en: asset.precision },
      precision: `GGUF ${asset.precision}`,
      precisionTier: asset.precisionTier,
      runtime: 'sd-cpp',
      downloadGb,
      peakVramMb: null,
      providers: ['local-gpu'],
      pipeline: preset.pipeline && typeof preset.pipeline === 'object' ? { ...preset.pipeline, downloadGb } : { downloadGb },
    })
    seen.add(asset.variantId)
  }
  return variants
}

/** 取某个具体 variant（不含 full）；未知返回 null。 */
export function variantOf(preset, variantId) {
  const id = typeof variantId === 'string' ? variantId.trim() : ''
  if (!id || id === FULL_VARIANT_ID) return null
  return variantsOfPreset(preset).find((item) => item.id === id) || null
}

function providerOf(raw) {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : 'kaggle'
}

function providerAllowedOf(preset, variant, provider) {
  const list = Array.isArray(variant?.providers)
    ? variant.providers
    : Array.isArray(preset?.providers)
      ? preset.providers
      : []
  return list.length === 0 || list.includes(provider)
}

function optionOf(preset, variantId) {
  const options = precisionOptionsOf(preset)
  return options.find((item) => item && item.id === variantId) || null
}

function firstFiniteNumber(...values) {
  for (const value of values) {
    if (value === null || value === undefined || value === '') continue
    const n = Number(value)
    if (Number.isFinite(n)) return n
  }
  return null
}

function baseModeOf(preset) {
  return preset?.tier === 'usable' ? 'quality' : 'fast'
}

function fullResult(preset) {
  const option = optionOf(preset, FULL_VARIANT_ID)
  return {
    ok: true,
    id: FULL_VARIANT_ID,
    mode: option?.mode || baseModeOf(preset),
    precisionTier: option?.precisionTier || 'full',
    tier: preset?.tier ?? 'fast',
    steps: Number.isFinite(Number(preset?.steps)) ? Number(preset.steps) : null,
    cfg: Number.isFinite(Number(preset?.cfg)) ? Number(preset.cfg) : null,
    cfgRange: preset?.cfgRange ?? null,
    stepRange: preset?.stepRange ?? null,
    precision: typeof option?.precision === 'string' ? option.precision : 'BF16',
    precisionLabel: option?.label ?? null,
    pipeline: preset?.pipeline ?? null,
    downloadGb: firstFiniteNumber(
      option?.downloadGb,
      preset?.downloadGb,
      preset?.pipeline?.downloadGb,
      preset?.measured?.downloadGb,
    ),
    peakVramMb: firstFiniteNumber(
      option?.peakVramMb,
      preset?.peakVramMb,
      preset?.pipeline?.peakVramMb,
      preset?.measured?.peakVramMb,
    ),
    quantizationScheme: null,
    variant: null,
  }
}

function variantResult(preset, variant) {
  const option = optionOf(preset, variant.id)
  const pipeline = variant?.pipeline && typeof variant.pipeline === 'object' ? variant.pipeline : null
  const steps = variant.steps !== undefined ? variant.steps : option?.steps
  const cfg = variant.cfg !== undefined ? variant.cfg : option?.cfg
  const cfgRange = variant.cfgRange !== undefined ? variant.cfgRange : option?.cfgRange
  const stepRange = variant.stepRange !== undefined ? variant.stepRange : option?.stepRange
  const tier = variant.tier || option?.tier || preset?.tier || 'fast'
  return {
    ok: true,
    id: variant.id,
    mode: variant.mode || option?.mode || baseModeOf(preset),
    precisionTier: variant.precisionTier || option?.precisionTier || null,
    tier,
    steps: Number.isFinite(Number(steps)) ? Number(steps) : (Number.isFinite(Number(preset?.steps)) ? Number(preset.steps) : null),
    cfg: Number.isFinite(Number(cfg)) ? Number(cfg) : (Number.isFinite(Number(preset?.cfg)) ? Number(preset.cfg) : null),
    cfgRange: cfgRange !== undefined ? cfgRange : (preset?.cfgRange ?? null),
    stepRange: stepRange !== undefined ? stepRange : (preset?.stepRange ?? null),
    precision: typeof option?.precision === 'string' ? option.precision : String(variant.precision || ''),
    precisionLabel: option?.label ?? variant.label ?? null,
    pipeline,
    downloadGb: firstFiniteNumber(
      variant.downloadGb,
      option?.downloadGb,
      pipeline?.downloadGb,
      variant.measured?.downloadGb,
    ),
    peakVramMb: firstFiniteNumber(
      variant.peakVramMb,
      option?.peakVramMb,
      pipeline?.peakVramMb,
      variant.measured?.peakVramMb,
    ),
    quantizationScheme: typeof pipeline?.quantization?.scheme === 'string'
      ? pipeline.quantization.scheme
      : null,
    variant,
  }
}

/**
 * 解析本次任务的精度档。
 *
 * 语义（Q-05 不允许静默回退）：
 *  - `undefined` / `null` / 空串：旧客户端行为，走满血 full；
 *  - `auto`：云端全精度，本机默认量化资产；
 *  - 具体 id：必须命中，且 variant.providers 必须允许当前 provider；否则返回错误。
 *
 * @param {object|null} preset 完整预设（Host 侧含 pipeline / variants）
 * @param {unknown} requestedVariantId 请求里的 variantId
 * @param {unknown} provider 当前算力来源
 * @returns {{ok: true, id: string, precision: string, precisionLabel: object|null,
 *   pipeline: object|null, downloadGb: number|null, peakVramMb: number|null,
 *   quantizationScheme: string|null, variant: object|null} |
 *   {ok: false, code: string, message: string}}
 */
function hasLocalQualityVariants(preset) {
  if (!preset || typeof preset !== 'object') return false
  if (variantsOfPreset(preset).some((item) => item?.mode === 'quality' && providerAllowedOf(preset, item, 'local-gpu'))) return true
  return localGpuAssetsForPreset(preset.id).some((item) => item?.available && item.mode === 'quality')
}

export function resolveVariant(preset, requestedVariantId, provider) {
  if (!preset || typeof preset !== 'object') {
    return { ok: false, code: 'invalid_request', message: '未知模型，无法选择精度档' }
  }
  if (
    requestedVariantId !== undefined
    && requestedVariantId !== null
    && typeof requestedVariantId !== 'string'
  ) {
    return { ok: false, code: 'invalid_request', message: 'variantId 必须是字符串' }
  }
  const raw = typeof requestedVariantId === 'string' ? requestedVariantId.trim() : ''
  const effectiveProvider = providerOf(provider)
  const variants = variantsOfPreset(preset)
  if (effectiveProvider === 'local-gpu' && !hasLocalQualityVariants(preset)) {
    const local = localGpuAssetOf(preset.id, !raw || ['auto', 'full'].includes(raw) ? '' : raw)
    if (local?.available) {
      return {
        ...fullResult(preset),
        ...localSamplingOf(local),
        id: !raw || ['auto', 'full'].includes(raw) ? FULL_VARIANT_ID : raw,
        precision: local.precision || '',
        precisionTier: local.precisionTier || null,
        downloadGb: local.bytes / 1024 ** 3,
        peakVramMb: null,
        quantizationScheme: null,
      }
    }
  }
  if (effectiveProvider === 'local-gpu' && hasLocalQualityVariants(preset)) {
    const hasLocalQ4Variant = Boolean(variantOf(preset, 'local-q4'))
    const localId = !raw || ['auto', 'full'].includes(raw) ? (hasLocalQ4Variant ? 'local-q4' : FULL_VARIANT_ID) : raw
    if (localId === 'quality') return { ok: false, code: 'invalid_request', message: '本机质量挡请选择 Base Q4 或 Q8' }
    const local = variantOf(preset, localId)
    if (local && providerAllowedOf(preset, local, effectiveProvider)) return variantResult(preset, local)
    const localAsset = localGpuAssetOf(preset.id, localId === FULL_VARIANT_ID ? '' : localId)
    if (localAsset?.available) {
      return {
        ...fullResult(preset),
        ...localSamplingOf(localAsset),
        id: localId,
        precision: localAsset.precision || '',
        precisionTier: localAsset.precisionTier || null,
        downloadGb: localAsset.bytes / 1024 ** 3,
        peakVramMb: null,
        quantizationScheme: null,
      }
    }
  }

  if (!raw) return fullResult(preset)
  if (raw === AUTO_VARIANT_ID) return fullResult(preset)
  if (raw === FULL_VARIANT_ID) return fullResult(preset)

  const variant = variantOf(preset, raw)
  if (!variant) {
    return {
      ok: false,
      code: 'invalid_request',
      message: `未知精度档：${raw}（该模型可选：full / auto${variants.map((item) => ` / ${item.id}`).join('')}）`,
    }
  }
  if (!providerAllowedOf(preset, variant, effectiveProvider)) {
    return {
      ok: false,
      code: 'invalid_request',
      message: `精度档 ${raw} 不支持当前算力来源 ${effectiveProvider}`,
    }
  }
  if (!variant.pipeline || typeof variant.pipeline !== 'object') {
    return {
      ok: false,
      code: 'invalid_request',
      message: `精度档 ${raw} 缺少 pipeline 加载描述`,
    }
  }
  return variantResult(preset, variant)
}

function localSamplingOf(asset) {
  return Object.fromEntries(['steps', 'cfg', 'stepRange', 'cfgRange'].filter(key => asset?.[key] !== undefined).map(key => [key, asset[key]]))
}

/** Merge the selected edition's sampling. Local default aliases use local asset defaults. */
export function effectivePresetForVariant(preset, variantId, provider = '') {
  if (!preset || typeof preset !== 'object') return preset
  const raw = typeof variantId === 'string' ? variantId.trim() : ''
  if (!raw || raw === AUTO_VARIANT_ID || raw === FULL_VARIANT_ID) {
    const sampling = provider === 'local-gpu' ? localSamplingOf(localGpuAssetOf(preset.id, raw)) : {}
    return Object.keys(sampling).length ? { ...preset, ...sampling } : preset
  }
  const option = optionOf(preset, raw) || variantOf(preset, raw)
  if (!option || typeof option !== 'object') return preset
  return {
    ...preset,
    // 基础预设的实测不能冒充另一套权重的实测。
    steadySeconds: firstFiniteNumber(option.steadySeconds, option.measured?.steadySeconds),
    ...(option.tier !== undefined ? { tier: option.tier } : {}),
    ...(option.steps !== undefined ? { steps: option.steps } : {}),
    ...(option.cfg !== undefined ? { cfg: option.cfg } : {}),
    ...(option.cfgRange !== undefined ? { cfgRange: option.cfgRange } : {}),
    ...(option.stepRange !== undefined ? { stepRange: option.stepRange } : {}),
  }
}

/** 识别模型是否同时具备「极速 / 质量」双出图挡位。 */
export function qualityModesOf(preset) {
  const options = precisionOptionsOf(preset)
  const fastOptions = options.filter((item) => item && item.mode === 'fast')
  const qualityOptions = options.filter((item) => item && item.mode === 'quality')
  const hasModes = fastOptions.length > 0 && qualityOptions.length > 0
  return {
    hasModes,
    modes: hasModes ? ['fast', 'quality'] : [],
    fastOptions,
    qualityOptions,
  }
}

/** 当前表单选中的出图挡位（'fast' | 'quality'）。 */
export function activeQualityModeOf(preset, variantId) {
  if (!preset || typeof preset !== 'object') return 'fast'
  const raw = typeof variantId === 'string' ? variantId.trim() : ''
  const option = raw && raw !== AUTO_VARIANT_ID ? (optionOf(preset, raw) || variantOf(preset, raw)) : null
  if (option?.mode === 'quality' || localGpuAssetOf(preset?.id, raw)?.mode === 'quality') return 'quality'
  return baseModeOf(preset)
}

/** 筛选当前出图挡位下的可用精度选项（单挡位模型保持完整列表）。 */
export function precisionOptionsForMode(preset, mode) {
  const info = qualityModesOf(preset)
  if (!info.hasModes) return precisionOptionsOf(preset)
  return mode === 'quality' ? info.qualityOptions : info.fastOptions
}

/** 当前算力来源是否允许运行指定出图挡位。 */
export function variantModeAllowedForProvider(preset, mode, provider) {
  const effectiveProvider = providerOf(provider)
  const options = precisionOptionsForMode(preset, mode)
  if (options.length === 0) return providerAllowedOf(preset, { providers: preset?.providers }, effectiveProvider)
  return options.some((item) => providerAllowedOf(preset, item, effectiveProvider))
}

/** 实际可执行的选项；本机的 full 是兼容别名，不是 FP16 权重。 */
function modeOptionsForProvider(preset, mode, provider) {
  return precisionOptionsForMode(preset, mode).filter((item) => (
    providerAllowedOf(preset, item, provider)
    && !(provider === 'local-gpu' && variantOf(preset, 'local-q4') && item.id === FULL_VARIANT_ID)
  ))
}

function precisionPreferenceOf(preset, form) {
  const option = optionOf(preset, form?.variantId)
  const current = option ? option.precisionTier
    : isExplicitVariantId(form?.variantId) ? localGpuAssetOf(preset?.id, form.variantId)?.precisionTier : ''
  return ['q4', 'q8'].includes(current) ? current : form?.precisionPreference || ''
}

function pickModeVariant(preset, mode, form, provider, localGpu) {
  const options = modeOptionsForProvider(preset, mode, provider)
  const preferred = precisionPreferenceOf(preset, form)
  return options.find((item) => preferred && item.precisionTier === preferred)
    || (provider === 'local-gpu' && localGpu
      ? options.find((item) => localGpuModelStateOf(preset.id, localGpu, item.id).downloaded)
      : null)
    || options[0]
    || null
}

/** 换来源保留模式和采样参数，并把精度偏好解析成该来源的实际权重。 */
export function providerVariantPatch(preset, form = {}, provider = '', localGpu = null) {
  const options = precisionOptionsOf(preset)
  const source = providerOf(provider)
  // 公开快照缺 precisionOptions 时只能依赖本机资产清单；不要因为生成的
  // variantsOfPreset 能从资产表补出 local-q4 就把空快照当成完整计划。
  if (source === 'local-gpu' && !options.some((item) => item.id === 'local-q4')) {
    const activeMode = activeQualityModeOf(preset, form.variantId)
    const allAssets = localGpuAssetsForPreset(preset?.id).filter((item) => item.available)
    const modeAssets = allAssets.filter((item) => (activeMode === 'quality' ? item.mode === 'quality' : item.mode !== 'quality'))
    const assets = modeAssets.length > 0 ? modeAssets : allAssets
    if (assets.length === 0) return {}
    const preferred = precisionPreferenceOf(preset, form)
    const current = assets.find((item) => (item.variantId || FULL_VARIANT_ID) === form.variantId)
    if (current && (current.variantId || !preferred || current.precisionTier === preferred)) return {}
    const target = assets.find((item) => preferred && item.precisionTier === preferred)
      || assets.find((item) => localGpuModelStateOf(preset.id, localGpu, item.variantId).downloaded)
      || assets[0]
    return { variantId: target.variantId || FULL_VARIANT_ID, ...(preferred ? { precisionPreference: preferred } : {}) }
  }
  if (options.length < 2) return form.variantId && !['full', 'auto'].includes(form.variantId)
    ? { variantId: options.length ? FULL_VARIANT_ID : '', precisionPreference: precisionPreferenceOf(preset, form) }
    : {}
  const current = options.find((item) => item.id === form.variantId)
  const preference = precisionPreferenceOf(preset, form)
  if (form.variantId === AUTO_VARIANT_ID && source !== 'local-gpu') return {}
  if (current && modeOptionsForProvider(preset, activeQualityModeOf(preset, form.variantId), source).some((item) => item.id === current.id)) return {}
  const target = pickModeVariant(preset, activeQualityModeOf(preset, form.variantId), form, source, localGpu)
  if (target) {
    return { variantId: target.id, ...(preference ? { precisionPreference: preference } : {}) }
  }
  // 当前档位在目标算力下不可用时（例如本机专属 quality-q8 切换到无该档位的云端），
  // 回退到目标算力下任意可用选项（优先匹配精度偏好或 full），避免残留非法本机 variantId 死锁。
  const anyAllowed = options.filter((item) => (
    providerAllowedOf(preset, item, source)
    && !(source === 'local-gpu' && variantOf(preset, 'local-q4') && item.id === FULL_VARIANT_ID)
  ))
  const fallback = anyAllowed.find((item) => preference && item.precisionTier === preference)
    || anyAllowed.find((item) => item.id === FULL_VARIANT_ID)
    || anyAllowed[0]
    || null
  if (fallback) {
    return { variantId: fallback.id, ...(preference ? { precisionPreference: preference } : {}) }
  }
  if (form.variantId && ![FULL_VARIANT_ID, AUTO_VARIANT_ID].includes(form.variantId)) {
    return { variantId: FULL_VARIANT_ID, ...(preference ? { precisionPreference: preference } : {}) }
  }
  return {}
}

/** 耗时只引用当前权重的已知数据；本机和未实测变体不沿用云端基础值。 */
export function generationSecondsOf(preset, variantId, provider = '', fields = null) {
  if (!preset || provider === 'local-gpu') return null
  const effective = effectivePresetForVariant(preset, variantId)
  if (fields && ((fields.steps != null && Number(fields.steps) !== Number(effective.steps))
    || (fields.width != null && Number(fields.width) !== Number(effective.size))
    || (fields.height != null && Number(fields.height) !== Number(effective.size)))) return null
  return effective !== preset
    ? firstFiniteNumber(effective.steadySeconds)
    : firstFiniteNumber(preset.steadySeconds, preset.measured?.steadySeconds)
}

/** 双模式模型的有效采样范围，由 Host 入队兜底，其他模型保留原有自定义步数能力。 */
export function validateVariantSampling(preset, variant, request) {
  if (!(qualityModesOf(preset).hasModes || variantsOfPreset(preset).some((item) => item.mode === 'quality')) || !variant) return { ok: true }
  if (request?.cfg != null && request.cfg !== '' && variant.cfgRange
    && (!Number.isFinite(Number(request.cfg)) || Number(request.cfg) < variant.cfgRange.min || Number(request.cfg) > variant.cfgRange.max)) {
    return { ok: false, code: 'invalid_request', message: `当前档位 CFG 须为 ${variant.cfgRange.min}–${variant.cfgRange.max}，请调整后重试` }
  }
  const raw = request?.steps
  if (raw === undefined || raw === null || raw === '') return { ok: true }
  const steps = Number(raw)
  const range = variant.stepRange
  const valid = Number.isInteger(steps) && (range
    ? steps >= range.min && steps <= range.max && (steps - range.min) % (range.step || 1) === 0
    : steps === variant.steps)
  if (valid) return { ok: true }
  return { ok: false, code: 'invalid_request', message: range
    ? `当前质量档采样步数须为 ${range.min}–${range.max}，请调整后重试`
    : `当前极速档固定 ${variant.steps} 步，请切换质量档后再调整步数` }
}

function clampStepValue(value, stepRange, fallback) {
  if (value === null || value === undefined || value === '') return fallback
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  const rounded = Math.round(num)
  if (stepRange && Number.isFinite(Number(stepRange.min)) && Number.isFinite(Number(stepRange.max))) {
    return Math.min(Number(stepRange.max), Math.max(Number(stepRange.min), rounded))
  }
  return rounded
}

/**
 * 「极速 ↔ 质量」挡位切换补丁：
 *  - 切到 fast：记忆此前质量挡的 steps/cfg，并将当前步数/CFG 切到极速甜点；
 *  - 切到 quality：切到质量挡位，恢复此前记忆的质量步数/CFG（首次取质量挡默认值）。
 */
export function modeSwitchPatch(preset, nextMode, form = {}, provider = '', localGpu = null) {
  const info = qualityModesOf(preset)
  if (!info.hasModes) return {}
  const currentMode = activeQualityModeOf(preset, form?.variantId)
  const effectiveProvider = providerOf(provider)
  if (currentMode === nextMode) return {}
  const target = pickModeVariant(preset, nextMode, form, effectiveProvider, localGpu)
  if (!target) return {}
  const precisionPreference = precisionPreferenceOf(preset, form)
  const preferencePatch = precisionPreference ? { precisionPreference } : {}
  if (nextMode === 'fast') {
    const effective = effectivePresetForVariant(preset, target.id, effectiveProvider)
    const patch = {
      ...preferencePatch,
      variantId: target.id,
      steps: Number.isFinite(Number(effective?.steps)) ? Number(effective.steps) : 4,
      cfg: Number.isFinite(Number(effective?.cfg)) ? Number(effective.cfg) : 1,
    }
    if (currentMode === 'quality') {
      if (Number.isFinite(Number(form?.steps))) patch.qualitySteps = Number(form.steps)
      if (Number.isFinite(Number(form?.cfg))) patch.qualityCfg = Number(form.cfg)
    }
    return patch
  }
  if (nextMode === 'quality') {
    const defaultSteps = Number.isFinite(Number(target.steps)) ? Number(target.steps) : 32
    const defaultCfg = Number.isFinite(Number(target.cfg)) ? Number(target.cfg) : 4
    const steps = clampStepValue(form?.qualitySteps, target.stepRange, defaultSteps)
    const cfg = form?.qualityCfg !== null && form?.qualityCfg !== undefined && form?.qualityCfg !== '' && Number.isFinite(Number(form.qualityCfg)) ? Number(form.qualityCfg) : defaultCfg
    return {
      ...preferencePatch,
      variantId: target.id,
      steps,
      cfg,
    }
  }
  return {}
}

/**
 * 选中具体精度/模式变体时的表单联动补丁：
 *  - 若跨极速 ↔ 质量切换，自动同步步数与 CFG（并记住此前质量挡手调值）；
 *  - 若同模式内只换精度，保留当前步数/CFG 仅更新 variantId。
 */
export function variantSelectPatch(preset, variantId, form = {}, provider = '', localGpu = null) {
  const id = typeof variantId === 'string' ? variantId.trim() : ''
  if (!preset || !id) return {}
  const prevMode = activeQualityModeOf(preset, form?.variantId)
  const nextMode = activeQualityModeOf(preset, id)
  const tier = (provider === 'local-gpu' ? localGpuAssetOf(preset.id, id)?.precisionTier : '') || optionOf(preset, id)?.precisionTier
  const preferencePatch = ['q4', 'q8'].includes(tier)
    ? { precisionPreference: tier }
    : tier === 'full' && id !== FULL_VARIANT_ID
      ? { precisionPreference: '' }
      : {}
  if (prevMode !== nextMode) {
    const patch = modeSwitchPatch(preset, nextMode, form, provider, localGpu)
    const effective = effectivePresetForVariant(preset, id, provider)
    if (nextMode === 'quality' && effective?.stepRange) {
      patch.steps = clampStepValue(patch.steps, effective.stepRange, Number(effective.steps) || 32)
    } else if (nextMode === 'fast' && Number.isFinite(Number(effective?.steps))) {
      patch.steps = Number(effective.steps)
      if (Number.isFinite(Number(effective?.cfg))) patch.cfg = Number(effective.cfg)
    }
    return { ...patch, ...preferencePatch, variantId: id }
  }
  return { ...preferencePatch, variantId: id }
}

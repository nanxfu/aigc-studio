/**
 * 表单上下文一致性收口层（Single Source of Truth for Form Invariants & Job Recall）。
 *
 * 所有会导致模型预设、算力来源、任务焦点或草稿发生切换的入口，都必须经过本模块的
 * `reconcileFormForContext()`，确保不会把上一任务/上一模型的 LoRA、ControlNet、
 * HiresFix、视频双专家 LoRA 或视频专属字段串到不兼容的新上下文中。
 */

import { LIMITS, VIDEO } from '../../shared/contract.js'
import { normalizeLoraSpec, styleLoraCompatibility } from '../../shared/game-styles.js'
import { normalizeHiresFix } from '../../shared/hires-fix.js'
import { familiesCompatible } from '../../shared/lora-card.js'
import { stepModeOf } from '../../shared/models-guide.js'
import {
  activeQualityModeOf,
  effectivePresetForVariant,
  providerVariantPatch,
  variantRequestOf,
} from '../../shared/variants.js'
import { clampInt, clampNumber } from './clamp.js'
import { controlStateFromMeta, supportsControlNetOf } from './control.js'

const HARD_INCOMPATIBLE_LORA_REASONS = new Set(['model', 'family', 'incomplete', 'invalid'])

export function emptyVideoLoras() {
  return { highNoise: [], lowNoise: [] }
}

export function emptyVideoCheckpoints() {
  return { highNoise: '', lowNoise: '' }
}

export function emptyVideoAudio() {
  return { enabled: false, preset: 'generic', prompt: '', negativePrompt: '', checkpoint: '', seed: '' }
}

export function hasVideoAudio(value) {
  if (!value || typeof value !== 'object') return false
  return Boolean(
    value.enabled === true
      || value.prompt
      || value.negativePrompt
      || value.checkpoint
      || value.seed
      || (value.preset && value.preset !== 'generic'),
  )
}

export function hasVideoLoras(value) {
  if (!value || typeof value !== 'object') return false
  return (
    (Array.isArray(value.highNoise) && value.highNoise.length > 0) ||
    (Array.isArray(value.lowNoise) && value.lowNoise.length > 0)
  )
}

export function hasVideoCheckpoints(value) {
  if (!value || typeof value !== 'object') return false
  return Boolean(
    (typeof value.highNoise === 'string' && value.highNoise.trim()) ||
      (typeof value.lowNoise === 'string' && value.lowNoise.trim()),
  )
}

/**
 * 固定步数模型（stepMode === 'fixed'）采样参数对齐：
 * 避免旧会话或旧作品残留的过期步数与当前 UI 锁定显示的推荐步数撕裂；
 * 若固定步数本身已变化，一并把 CFG 刷新到当前推荐值。
 */
export function alignFixedSampling(preset, state, provider = '') {
  if (!preset || !state) return state
  const effective = effectivePresetForVariant(preset, state.variantId, provider)
  if (stepModeOf(effective) !== 'fixed') return state
  const fixedSteps = Number(effective?.steps)
  if (!Number.isFinite(fixedSteps)) return state
  if (Number(state.steps) === fixedSteps) return state
  const patch = { steps: fixedSteps }
  const recommendedCfg = Number(effective?.cfg)
  if (Number.isFinite(recommendedCfg) && Number(state.cfg) !== recommendedCfg) {
    patch.cfg = recommendedCfg
  }
  return { ...state, ...patch }
}

/**
 * 判断 styleLora 与目标预设是否存在不可调和的硬冲突（跨底座模型 / 跨家族 / 残缺 / 非法）。
 *
 * 注：provider / local / needs_download / mode 属于可在当前模型下通过切换算力、下载或切档修复的
 * 软冲突，保留给 StyleSection 展示就地修复引导；硬冲突必须立即清理，避免跨任务串参。
 */
export function isHardIncompatibleStyleLora(lora, preset, provider = '', variantId = '') {
  if (!lora || !preset || typeof preset !== 'object') return false
  // 缺能力字段的最小预设桩（如旧宿主或单测 `{ id }`）无法判断底层架构，保守保留而不误清空。
  const hasCapabilityMeta = Boolean(
    preset.pipeline ||
      preset.loraLoader ||
      preset.family ||
      preset.mediaType ||
      preset.cloud ||
      preset.inpaintOnly === true,
  )
  if (!hasCapabilityMeta) return false
  const mode = activeQualityModeOf(preset, variantId)
  const compat = styleLoraCompatibility(lora, preset, provider, mode)
  return !compat.ok && HARD_INCOMPATIBLE_LORA_REASONS.has(compat.reason)
}

function normalizeVideoLorasInput(raw) {
  if (!raw || typeof raw !== 'object') return emptyVideoLoras()
  return {
    highNoise: Array.isArray(raw.highNoise) ? raw.highNoise.filter(Boolean) : [],
    lowNoise: Array.isArray(raw.lowNoise) ? raw.lowNoise.filter(Boolean) : [],
  }
}

function normalizeVideoCheckpointsInput(raw) {
  if (!raw || typeof raw !== 'object') return emptyVideoCheckpoints()
  const extract = (entry) => {
    if (typeof entry === 'string') return entry.trim()
    if (entry && typeof entry === 'object') {
      return String(entry.url || entry.path || entry.repo || '').trim()
    }
    return ''
  }
  return {
    highNoise: extract(raw.highNoise),
    lowNoise: extract(raw.lowNoise),
  }
}

function normalizeVideoAudioInput(raw) {
  if (!raw || typeof raw !== 'object' || raw.enabled !== true) {
    return { enabled: false, preset: 'generic', prompt: '', negativePrompt: '', checkpoint: '', seed: '' }
  }
  const preset = String(raw.preset || '').trim() || 'generic'
  return {
    enabled: true,
    preset,
    prompt: String(raw.prompt || '').trim(),
    negativePrompt: String(raw.negativePrompt || raw.negative_prompt || '').trim(),
    checkpoint:
      typeof raw.checkpoint === 'string'
        ? raw.checkpoint.trim()
        : String(raw.checkpoint?.url || raw.checkpoint?.path || '').trim(),
    seed: raw.seed === null || raw.seed === undefined ? '' : String(raw.seed),
  }
}

/**
 * 按目标预设裁剪视频双专家 LoRA 与自定义视频底模覆盖槽：
 *  - 非自托管双专家视频模型：清空两个槽位；
 *  - 同属双专家视频模型但家族变更：过滤掉与目标 `preset.family` 不兼容的 LoRA 项。
 */
function reconcileVideoSlots(form, preset) {
  const supportsDual = Boolean(
    preset && preset.mediaType === 'video' && preset.video?.supportsDualExpertLora === true,
  )
  // 离线配音只接在无声开源视频后端（当前为 wan22）上；切到其他模型时槽位整体清空，
  // 避免把 MMAudio 参数带进不支持它的请求体。
  const supportsAudio = Boolean(
    preset && preset.mediaType === 'video' && preset.video?.backend === 'wan22',
  )
  let nextLoras = form.videoLoras
  let nextCheckpoints = form.videoCheckpoints
  let nextAudio = form.videoAudio
  let changed = false

  if (!supportsDual) {
    if (hasVideoLoras(form.videoLoras)) {
      nextLoras = emptyVideoLoras()
      changed = true
    }
    if (hasVideoCheckpoints(form.videoCheckpoints)) {
      nextCheckpoints = emptyVideoCheckpoints()
      changed = true
    }
  } else if (preset.family && hasVideoLoras(form.videoLoras)) {
    const keepEntry = (entry) => {
      if (!entry || typeof entry !== 'object') return false
      const entryFamily = String(entry.family || entry.card?.family || '').trim()
      if (!entryFamily) return true
      return familiesCompatible(entryFamily, preset.family)
    }
    const prevHigh = Array.isArray(form.videoLoras.highNoise) ? form.videoLoras.highNoise : []
    const prevLow = Array.isArray(form.videoLoras.lowNoise) ? form.videoLoras.lowNoise : []
    const highNoise = prevHigh.filter(keepEntry)
    const lowNoise = prevLow.filter(keepEntry)
    if (highNoise.length !== prevHigh.length || lowNoise.length !== prevLow.length) {
      nextLoras = { highNoise, lowNoise }
      changed = true
    }
  }

  if (!supportsAudio && hasVideoAudio(form.videoAudio)) {
    nextAudio = emptyVideoAudio()
    changed = true
  }

  return changed
    ? { ...form, videoLoras: nextLoras, videoCheckpoints: nextCheckpoints, videoAudio: nextAudio }
    : form
}

/**
 * 表单上下文统一收口：确保表单中的所有能力绑定字段都与目标 `(preset, provider, localGpu)` 一致。
 *
 * 收口范围：
 *  1. provider 精度变体映射（可选，默认开启）；
 *  2. 固定步数模型采样对齐（可选，默认开启）；
 *  3. `control`：目标预设不支持 ControlNet 时清空；
 *  4. `hiresFix`：目标预设为视频或不支持 HiresFix 时清空；
 *  5. `styleLora` / `styleLocked`：存在跨模型/跨家族/残缺硬冲突时清空；
 *  6. `videoLoras` / `videoCheckpoints` / `videoAudio`：按双专家视频模型能力、家族与 V2A 后端裁剪；
 *  7. 非视频模型时清理残留视频专属字段（`mediaType / ratio / duration / resolution / videoMode`）。
 */
export function reconcileFormForContext(
  form,
  preset,
  { provider = '', localGpu = null, applyVariant = true, alignSampling = true } = {},
) {
  if (!form || typeof form !== 'object' || !preset || typeof preset !== 'object') return form
  let next = form

  if (applyVariant) {
    const variantPatch = providerVariantPatch(preset, next, provider, localGpu)
    if (variantPatch && typeof variantPatch === 'object') {
      const hasDiff = Object.keys(variantPatch).some((key) => next[key] !== variantPatch[key])
      if (hasDiff) next = { ...next, ...variantPatch }
    }
  }

  if (alignSampling) {
    next = alignFixedSampling(preset, next, provider)
  }

  if (next.control && !supportsControlNetOf(preset)) {
    next = { ...next, control: null }
  }

  if (
    next.hiresFix &&
    (preset.mediaType === 'video' || preset.supportsHiresFix !== true || ['local-gpu', 'cloud-api'].includes(provider))
  ) {
    next = { ...next, hiresFix: null }
  }

  if (
    next.styleLora &&
    isHardIncompatibleStyleLora(next.styleLora, preset, provider, next.variantId)
  ) {
    next = { ...next, styleLora: null, styleLocked: false }
  }

  next = reconcileVideoSlots(next, preset)

  if (
    preset.mediaType !== 'video' &&
    (next.mediaType === 'video' ||
      Boolean(next.ratio) ||
      next.duration !== null ||
      Boolean(next.resolution) ||
      Boolean(next.videoMode))
  ) {
    next = {
      ...next,
      mediaType: 'image',
      ratio: '',
      duration: null,
      resolution: '',
      videoMode: '',
    }
  }

  return next
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null
  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

function positiveInt(value) {
  const num = finiteNumber(value)
  return num !== null && num > 0 ? Math.round(num) : null
}

/**
 * 服务端任务对象（在途 / 排队 / 失败）→ 完整的表单回填补丁。
 *
 * 与「仅写存在的字段」的局部 patch 不同，本函数对所有任务隔离字段（`negative / seed /
 * count / styleLora / hiresFix / control / references / videoLoras / videoCheckpoints /
 * 视频参数`）都给出明确值或显式重置值，彻底杜绝切换任务时把上一个任务的残留参数串过来。
 */
export function jobParamsToFormPatch(job, presets = []) {
  const holder = job && typeof job === 'object' ? job : null
  const params = holder && holder.params && typeof holder.params === 'object' ? holder.params : null
  const list = Array.isArray(presets) ? presets : []
  const presetId = String((holder && holder.presetId) || (params && params.presetId) || '').trim()
  const targetPreset = presetId ? list.find((item) => item && item.id === presetId) || null : null

  if (!params || typeof params.prompt !== 'string') {
    return { patch: null, targetPreset }
  }

  const rawNegative =
    typeof params.negativePrompt === 'string'
      ? params.negativePrompt
      : typeof params.negative === 'string'
        ? params.negative
        : ''

  const rawSeed = finiteNumber(params.seed)
  const seed = rawSeed !== null && rawSeed >= 0 ? String(Math.trunc(rawSeed)) : ''

  const loraNorm = normalizeLoraSpec(params.lora)
  const recalledLora = loraNorm.ok ? loraNorm.value : null

  const recalledControl =
    params.control && (!targetPreset || supportsControlNetOf(targetPreset))
      ? controlStateFromMeta(params.control, targetPreset)
      : null

  const recalledHiresFix = normalizeHiresFix(params.hiresFix)
  const rawReference = params.reference && typeof params.reference === 'object' ? params.reference : null
  const referenceSource = typeof rawReference?.sourcePath === 'string'
    ? rawReference.sourcePath
    : typeof rawReference?.path === 'string'
      ? rawReference.path
      : typeof holder?.sourceImage === 'string'
        ? holder.sourceImage
        : ''
  const recalledCount = clampInt(params.count, LIMITS.count.min, LIMITS.count.max, 1)

  const patch = {
    prompt: params.prompt,
    negative: rawNegative,
    seed,
    count: recalledCount,
    references: referenceSource ? [{ path: referenceSource }] : [],
    strength: finiteNumber(rawReference?.strength) ?? LIMITS.strength.default,
    control: recalledControl,
    hiresFix: recalledHiresFix,
    styleLora: recalledLora,
    styleLocked: false,
    videoLoras: normalizeVideoLorasInput(params.loras),
    videoCheckpoints: normalizeVideoCheckpointsInput(params.checkpoints),
    videoAudio: normalizeVideoAudioInput(params.videoAudio),
  }

  const width = positiveInt(params.requestedWidth) ?? positiveInt(params.width)
  const height = positiveInt(params.requestedHeight) ?? positiveInt(params.height)
  if (width !== null) patch.width = width
  if (height !== null) patch.height = height

  const steps = finiteNumber(params.steps)
  if (steps !== null) patch.steps = clampInt(steps, LIMITS.steps.min, LIMITS.steps.max, 4)

  const cfg = finiteNumber(params.cfg)
  if (cfg !== null) patch.cfg = clampNumber(cfg, LIMITS.cfg.min, LIMITS.cfg.max, 0)

  const rawVariantId = String((holder && holder.variantId) || params.variantId || '').trim()
  if (rawVariantId && targetPreset) {
    const validVariant = variantRequestOf(targetPreset, rawVariantId)
    if (validVariant) patch.variantId = validVariant
  }

  const isVideo =
    targetPreset?.mediaType === 'video' ||
    holder?.mediaType === 'video' ||
    params.mediaType === 'video' ||
    finiteNumber(params.duration) !== null ||
    Boolean(params.resolution)

  if (isVideo) {
    patch.mediaType = 'video'
    patch.ratio = typeof params.ratio === 'string' ? params.ratio.trim() : ''
    const duration = finiteNumber(params.duration)
    patch.duration =
      duration !== null && duration > 0
        ? clampInt(duration, VIDEO.duration.min, VIDEO.duration.max, VIDEO.duration.default)
        : null
    patch.resolution = typeof params.resolution === 'string' ? params.resolution.trim() : ''
    patch.videoMode = typeof params.videoMode === 'string' ? params.videoMode.trim() : ''
  } else {
    patch.mediaType = 'image'
    patch.ratio = ''
    patch.duration = null
    patch.resolution = ''
    patch.videoMode = ''
  }

  return { patch, targetPreset }
}

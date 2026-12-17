/**
 * 灵感提示词的纯逻辑：第三方 baseModel → 内置图像模型智能匹配、以及宽高比匹配。
 */

import { AUTO_SWITCH_PROVIDER_ORDER } from '../../shared/contract.js'
import { isCustomModelPresetId, parseBaseModelUrl } from '../../shared/custom-models.js'
import { normalizeInspirationIncludeMode } from '../../shared/inspiration-cache.js'
import { DEFAULT_RATIOS } from '../studio/presets.js'
import { inpaintOnlyOf, presetAvailableForProvider, presetProvidersOf } from './preset.js'

const ARCH_BUILTIN_IMAGE_RULES = [
  { pattern: /\bkrea\b/i, ids: ['krea-2'], families: ['krea'] },
  { pattern: /\bqwen\b/i, ids: ['qwen-image-2.1'], families: ['qwen'] },
  { pattern: /\bz[-_\s]?image\b/i, ids: ['z-image-turbo'], families: ['z-image'] },
  { pattern: /\bmoss\b/i, ids: ['moss-image'], families: ['moss'] },
  { pattern: /\bsana\b/i, ids: ['sana-sprint-1.6b'], families: ['sana'] },
  { pattern: /\banima\b/i, ids: ['anima-turbo-v1.1'], families: ['anima'] },
  { pattern: /\bflux[\s._-]*2\b|flux2/i, ids: ['flux2-klein-9b', 'flux2-klein-4b'], families: ['flux'] },
  { pattern: /\b(illustrious|pony|noobai)\b/i, ids: ['wai-nsfw-illustrious'], families: [] },
  { pattern: /\bsdxl\b/i, ids: ['realvisxl-lightning', 'sdxl-lightning', 'wai-nsfw-illustrious'], families: ['sdxl'], preferRealvis: true },
]

const VIDEO_MODEL_MATCH_RULES = [
  { pattern: /\b(minimax|hailuo)\b/i, ids: ['MiniMaxAI/MiniMax-H3'], nsfwIds: ['minimax-h3-10eros-nsfw', 'MiniMaxAI/MiniMax-H3'], families: ['minimax'] },
  { pattern: /\bwan\b/i, ids: ['wan22-i2v-a14b', 'wan22-t2v', 'wan22-i2v', 'Wan-AI/Wan2.2-T2V-A14B'], nsfwIds: ['wan22-rapid-aio-nsfw', 'wan22-i2v-a14b', 'wan22-t2v', 'wan22-i2v', 'Wan-AI/Wan2.2-T2V-A14B'], families: ['wan'] },
  { pattern: /\bseedance\b/i, ids: [], families: ['seedance'] },
  { pattern: /\bveo\b/i, ids: [], families: ['veo'] },
  { pattern: /\bkling\b/i, ids: [], families: ['kling'] },
  { pattern: /\b(sora|openai)\b/i, ids: [], families: ['sora', 'openai'] },
  { pattern: /\bltx(?:v|[-_\s]?\d)?\b/i, ids: ['ltx-2.5'], nsfwIds: ['ltx-2.5-nsfw', 'ltx-2.5'], families: ['ltx'] },
  { pattern: /\bhunyuan\b/i, ids: [], families: ['hunyuan'] },
]

function isCustomPreset(preset) {
  return Boolean(preset && (preset.isCustom === true || isCustomModelPresetId(preset.id)))
}

function normalizeModelNameKey(raw) {
  return String(raw || '')
    .trim()
    .replace(/\.(safetensors|gguf)$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '')
}

function extractCheckpointResources(resources) {
  if (!Array.isArray(resources)) return []
  return resources.filter((res) => res && String(res.type || '').toLowerCase() === 'checkpoint')
}

function customPresetVersionIds(preset) {
  const urls = [
    preset?.customMeta?.sourceUrl,
    preset?.customMeta?.downloadUrl,
    preset?.pipeline?.singleFileUrl,
    preset?.video?.customBackboneUrl,
  ]
  const ids = new Set()
  for (const url of urls) {
    if (typeof url !== 'string' || !url.trim()) continue
    const parsed = parseBaseModelUrl(url)
    if (parsed?.versionId) ids.add(String(parsed.versionId))
  }
  return ids
}

function customPresetArchetype(preset) {
  const explicit = String(preset?.customMeta?.archetype || '').trim().toLowerCase()
  if (explicit) return explicit
  const loader = String(preset?.pipeline?.loader || '').trim().toLowerCase()
  if (loader === 'video' || preset?.video?.backend === 'wan22') return 'wan22'
  if (loader.startsWith('qwen')) return 'qwen'
  if (loader === 'zimage' || loader === 'z-image') return 'z-image'
  if (['sdxl', 'flux2', 'chroma'].includes(loader)) return loader
  const family = String(preset?.family || '').trim().toLowerCase()
  if (family === 'sdxl') return 'sdxl'
  if (family === 'flux') return 'flux2'
  if (family === 'z-image') return 'z-image'
  if (family === 'wan') return 'wan22'
  return family
}

function detectSubtypeTarget(combined, isVideo) {
  if (isVideo) {
    if (/\bwan\b/i.test(combined)) {
      return { archetype: 'wan22', subtype: /\b2\.?2\b|wan22/i.test(combined) ? 'wan22' : '' }
    }
    return null
  }
  if (/\banima\b/i.test(combined)) return null
  if (/\bpony\b/i.test(combined)) return { archetype: 'sdxl', subtype: 'pony' }
  if (/\billustrious\b/i.test(combined)) return { archetype: 'sdxl', subtype: 'illustrious' }
  if (/\bnoobai\b/i.test(combined)) return { archetype: 'sdxl', subtype: 'noobai' }
  if (/\bz[-_\s]?image\b/i.test(combined)) return { archetype: 'z-image', subtype: '' }
  if (/\bchroma\b/i.test(combined)) return { archetype: 'chroma', subtype: '' }
  if (/\bqwen\b/i.test(combined)) return { archetype: 'qwen', subtype: '' }
  if (/\bflux[\s._-]*2\b|flux2/i.test(combined)) return { archetype: 'flux2', subtype: '' }
  if (/\bflux\b/i.test(combined)) return { archetype: 'flux1', subtype: '' }
  if (/\bsdxl\b/i.test(combined)) return { archetype: 'sdxl', subtype: '' }
  if (/\banime\b/i.test(combined)) return { archetype: 'sdxl', subtype: 'anime' }
  return null
}

function recommendedProviderForPreset(preset, provider, configuredProviders = []) {
  if (!preset) return ''
  if (!provider || presetAvailableForProvider(preset, provider)) return ''
  const allowed = presetProvidersOf(preset)
  const configured = Array.isArray(configuredProviders) ? configuredProviders.filter(Boolean) : []
  const configuredAllowed = configured.length > 0 ? allowed.filter((id) => configured.includes(id)) : allowed
  return (
    AUTO_SWITCH_PROVIDER_ORDER.find((id) => configuredAllowed.includes(id))
    || configuredAllowed[0]
    || AUTO_SWITCH_PROVIDER_ORDER.find((id) => allowed.includes(id))
    || allowed[0]
    || ''
  )
}

function makeMatchResult(preset, matchTier, { crossArchitecture = false, provider = '', configuredProviders = [] } = {}) {
  if (!preset) {
    return {
      preset: null,
      matchTier: 'none',
      crossArchitecture: false,
      isCustom: false,
      availableOnCurrentProvider: true,
      recommendedProvider: '',
    }
  }
  const availableOnCurrentProvider = !provider || presetAvailableForProvider(preset, provider)
  return {
    preset,
    matchTier,
    crossArchitecture,
    isCustom: isCustomPreset(preset),
    availableOnCurrentProvider,
    recommendedProvider: availableOnCurrentProvider
      ? ''
      : recommendedProviderForPreset(preset, provider, configuredProviders),
  }
}

function matchExactCustom(customPresets, { modelName = '', checkpointResources = [], provider = '', currentPresetId = '' }) {
  const versionIds = new Set(
    checkpointResources.map((r) => String(r.modelVersionId || '').trim()).filter(Boolean),
  )
  const targetNames = new Set(
    [modelName, ...checkpointResources.map((r) => r.modelName || r.name || '')]
      .map(normalizeModelNameKey)
      .filter((key) => key.length >= 3),
  )
  if (versionIds.size === 0 && targetNames.size === 0) return null

  let best = null
  let bestScore = -1
  for (const preset of customPresets) {
    const presetVersions = customPresetVersionIds(preset)
    const versionHit = [...versionIds].some((id) => presetVersions.has(id))
    const presetNames = [preset.label, preset.short, preset.customMeta?.fileName]
      .map(normalizeModelNameKey)
      .filter((key) => key.length >= 3)
    const nameHit = presetNames.some((key) => targetNames.has(key))
    if (!versionHit && !nameHit) continue

    const available = !provider || presetAvailableForProvider(preset, provider)
    const score = (versionHit ? 100 : 50) + (available ? 20 : 0) + (preset.id === currentPresetId ? 10 : 0)
    if (score > bestScore) {
      bestScore = score
      best = preset
    }
  }
  return best
}

function matchSubtypeCustom(customPresets, target, { provider = '', currentPresetId = '' }) {
  if (!target || target.archetype === 'flux1') return null
  let best = null
  let bestScore = 0
  for (const preset of customPresets) {
    if (customPresetArchetype(preset) !== target.archetype) continue
    const available = !provider || presetAvailableForProvider(preset, provider)
    const isCurrent = preset.id === currentPresetId
    // 同生态自定义底模仅在当前算力可用或当前已选中时优先命中，避免无意把用户切去不可用算力。
    if (!available && !isCurrent) continue

    const metaText = `${preset.customMeta?.subtype || ''} ${preset.customMeta?.baseModel || ''} ${preset.label || ''}`.toLowerCase()
    let subtypeScore = 0
    if (target.subtype === 'anime') {
      if (!/\b(pony|illustrious|noobai|anime)\b/.test(metaText)) continue
      subtypeScore = 20
    } else if (target.subtype) {
      if (!new RegExp(`\\b${target.subtype}\\b`).test(metaText)) continue
      subtypeScore = 30
    } else if (target.archetype === 'sdxl') {
      subtypeScore = /\b(pony|illustrious|noobai)\b/.test(metaText) ? 5 : 15
    } else {
      subtypeScore = 20
    }

    const score = subtypeScore + (available ? 4 : 0) + (isCurrent ? 2 : 0)
    if (score > bestScore) {
      bestScore = score
      best = preset
    }
  }
  return best
}

function matchBuiltinByRules(builtinInProvider, rules, combined, isVideo, isNsfw) {
  for (const rule of rules) {
    if (!rule.pattern.test(combined)) continue

    let candidateIds = isNsfw && Array.isArray(rule.nsfwIds) ? rule.nsfwIds : rule.ids
    if (!isVideo && rule.preferRealvis && !/\b(real|photo|realistic|portrait|film)\b/i.test(combined)) {
      candidateIds = ['sdxl-lightning', 'realvisxl-lightning', 'wai-nsfw-illustrious']
    }

    for (const id of candidateIds) {
      const exact = builtinInProvider.find((preset) => preset.id === id)
      if (exact) return exact
    }
    if (Array.isArray(rule.families) && rule.families.length > 0) {
      const byFamily = builtinInProvider.find((preset) => (
        typeof preset.family === 'string'
        && rule.families.includes(preset.family.toLowerCase())
      ))
      if (byFamily) return byFamily
    }
  }
  return null
}

/**
 * 解析第三方作品的模型匹配结果（支持自定义底模优先与跨架构语义标注，严格图文隔离）：
 *  1. `exact_custom`：已注册自定义模型命中原图 checkpoint 版本/链接/名称；
 *  2. `subtype_custom`：同生态/同子类型自定义模型；
 *  3. `arch_builtin`：同架构内置模型；
 *  4. `style_fallback`：无同架构可用模型时的跨架构风格兜底（`crossArchitecture: true`）。
 */
export function resolvePresetMatchForInspiration(
  { baseModel = '', modelName = '', mediaType = 'image', rating = 'sfw', resources = [] } = {},
  presets = [],
  provider = '',
  options = {},
) {
  const configuredProviders = Array.isArray(options?.configuredProviders) ? options.configuredProviders : []
  const currentPresetId = typeof options?.currentPresetId === 'string' ? options.currentPresetId : ''
  const list = Array.isArray(presets) ? presets : []
  if (list.length === 0) return makeMatchResult(null, 'none')

  const isVideo = mediaType === 'video'
  const isNsfw = rating === 'nsfw'
  const mediaCandidates = list.filter((preset) => (
    preset
    && preset.id
    && (isVideo ? preset.mediaType === 'video' : preset.mediaType !== 'video')
    && !inpaintOnlyOf(preset)
  ))
  if (mediaCandidates.length === 0) return makeMatchResult(null, 'none')

  const customCandidates = mediaCandidates.filter(isCustomPreset)
  const builtinInProvider = mediaCandidates.filter(
    (preset) => !isCustomPreset(preset) && (!provider || presetAvailableForProvider(preset, provider)),
  )
  const combined = `${String(baseModel || '').trim()} ${String(modelName || '').trim()}`.trim()
  const checkpointResources = extractCheckpointResources(resources)

  // 1. 同款精确命中（exact_custom）
  const exactCustom = matchExactCustom(customCandidates, {
    modelName,
    checkpointResources,
    provider,
    currentPresetId,
  })
  if (exactCustom) {
    return makeMatchResult(exactCustom, 'exact_custom', {
      crossArchitecture: false,
      provider,
      configuredProviders,
    })
  }

  if (!combined) return makeMatchResult(null, 'none')

  // 2. 同生态/同子类型自定义模型（subtype_custom）
  const subtypeTarget = detectSubtypeTarget(combined, isVideo)
  const subtypeCustom = matchSubtypeCustom(customCandidates, subtypeTarget, {
    provider,
    currentPresetId,
  })
  if (subtypeCustom) {
    return makeMatchResult(subtypeCustom, 'subtype_custom', {
      crossArchitecture: false,
      provider,
      configuredProviders,
    })
  }

  // 3. 同架构内置模型（arch_builtin）
  const rules = isVideo ? VIDEO_MODEL_MATCH_RULES : ARCH_BUILTIN_IMAGE_RULES
  const archBuiltin = matchBuiltinByRules(builtinInProvider, rules, combined, isVideo, isNsfw)
  if (archBuiltin) {
    return makeMatchResult(archBuiltin, 'arch_builtin', {
      crossArchitecture: false,
      provider,
      configuredProviders,
    })
  }

  if (!isVideo) {
    // 4. 无同架构二次元/特定底座时的跨架构风格兜底（style_fallback）
    if (/\b(illustrious|pony|noobai)\b/i.test(combined)) {
      const animaFallback = builtinInProvider.find((preset) => preset.id === 'anima-turbo-v1.1')
      if (animaFallback) {
        return makeMatchResult(animaFallback, 'style_fallback', {
          crossArchitecture: true,
          provider,
          configuredProviders,
        })
      }
      // 当前算力既无 wai-nsfw-illustrious 也无 anima（例如仅保留通用 SDXL 的测试/环境），回退同架构通用 SDXL。
      const genericSdxl = ['sdxl-lightning', 'realvisxl-lightning']
        .map((id) => builtinInProvider.find((preset) => preset.id === id))
        .find(Boolean)
        || builtinInProvider.find((preset) => String(preset.family || '').toLowerCase() === 'sdxl')
      if (genericSdxl) {
        return makeMatchResult(genericSdxl, 'arch_builtin', {
          crossArchitecture: false,
          provider,
          configuredProviders,
        })
      }
    }

    if (/\banime\b/i.test(combined)) {
      const animeFallback = ['wai-nsfw-illustrious', 'anima-turbo-v1.1']
        .map((id) => builtinInProvider.find((preset) => preset.id === id))
        .find(Boolean)
      if (animeFallback) {
        return makeMatchResult(animeFallback, 'style_fallback', {
          crossArchitecture: true,
          provider,
          configuredProviders,
        })
      }
    }

    if (/\bflux\b/i.test(combined) && !/\bflux[\s._-]*2\b|flux2/i.test(combined)) {
      const flux2Fallback = ['flux2-klein-9b', 'flux2-klein-4b']
        .map((id) => builtinInProvider.find((preset) => preset.id === id))
        .find(Boolean)
        || builtinInProvider.find((preset) => String(preset.family || '').toLowerCase() === 'flux')
      if (flux2Fallback) {
        return makeMatchResult(flux2Fallback, 'style_fallback', {
          crossArchitecture: true,
          provider,
          configuredProviders,
        })
      }
    }
  }

  return makeMatchResult(null, 'none')
}

/**
 * 按第三方作品的 baseModel / modelName / resources 匹配当前可用预设（图文隔离）。
 * 找不到匹配或模型不可用时返回 null（调用方保留当前模型）。
 */
export function matchPresetForInspiration(item = {}, presets = [], provider = '', options = {}) {
  return resolvePresetMatchForInspiration(item, presets, provider, options).preset
}

function parseRatioId(id) {
  const match = /^\s*(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)\s*$/.exec(String(id || ''))
  if (!match) return null
  const w = Number(match[1])
  const h = Number(match[2])
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null
  return w / h
}

/**
 * 将原图或视频宽高映射到软件内最接近的标准画幅比例 id（如 '3:4', '16:9'）。
 * 传入 allowedRatios（如视频预设支持的 ratios 列表）时，只在允许范围内挑最接近的比例。
 */
export function matchRatioIdForDimensions(width, height, allowedRatios = null) {
  const w = Number(width)
  const h = Number(height)
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return ''
  const targetRatio = w / h

  const pool = Array.isArray(allowedRatios) && allowedRatios.length > 0
    ? allowedRatios
        .map((id) => ({ id: String(id), value: parseRatioId(id) }))
        .filter((entry) => entry.value !== null)
    : DEFAULT_RATIOS.map((ratio) => ({ id: ratio.id, value: ratio.width / ratio.height }))

  let bestId = ''
  let bestDiff = Number.POSITIVE_INFINITY
  for (const ratio of pool) {
    const diff = Math.abs(Math.log(targetRatio / ratio.value))
    if (diff < bestDiff) {
      bestDiff = diff
      bestId = ratio.id
    }
  }
  return bestId
}

/**
 * 从当前灵感流条目中启发式提炼高频标签，排除已选中的包含/屏蔽词。
 */
export function extractSuggestedTags(items = [], { include = [], exclude = [], limit = 14 } = {}) {
  const list = Array.isArray(items) ? items : []
  const taken = new Set(
    [...(Array.isArray(include) ? include : []), ...(Array.isArray(exclude) ? exclude : [])]
      .map((s) => String(s || '').trim().toLowerCase())
      .filter(Boolean),
  )
  const counts = new Map()
  for (const item of list) {
    const tags = Array.isArray(item?.tags) ? item.tags : []
    const perItem = new Set()
    for (const raw of tags) {
      const tag = String(raw || '').trim().toLowerCase()
      if (!tag || tag.length < 2 || /^\d+$/.test(tag) || taken.has(tag) || perItem.has(tag)) continue
      perItem.add(tag)
      counts.set(tag, (counts.get(tag) || 0) + 1)
    }
  }
  return [...counts.entries()]
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .slice(0, Math.max(1, limit))
    .map(([tag, count]) => ({ tag, count }))
}

function escapeFilterRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function textMatchesFilterTerm(text, term) {
  const source = typeof text === 'string' ? text.toLowerCase() : ''
  if (!source || !term) return false
  if (/^[a-z0-9 _-]+$/i.test(term)) {
    return new RegExp(`(?:^|[^a-z0-9])${escapeFilterRegExp(term)}(?:$|[^a-z0-9])`, 'i').test(source)
  }
  return source.includes(term)
}

function itemMatchesFilterTerm(item, term) {
  const tags = Array.isArray(item?.tags) ? item.tags : []
  if (tags.some((tag) => String(tag || '').toLowerCase() === term || textMatchesFilterTerm(tag, term))) {
    return true
  }
  return textMatchesFilterTerm(item?.prompt, term)
}

/**
 * 本地灵感过滤（用于收藏视图即时按包含/屏蔽词筛选，与服务端逻辑对齐）。
 */
export function matchesInspirationFilterTerms(item, { include = [], exclude = [], includeMode = 'and' } = {}) {
  const exc = Array.isArray(exclude) ? exclude : []
  const inc = Array.isArray(include) ? include : []
  if (exc.length > 0 && exc.some((term) => itemMatchesFilterTerm(item, term))) {
    return false
  }
  if (inc.length > 0) {
    const mode = normalizeInspirationIncludeMode(includeMode)
    const matched = mode === 'or'
      ? inc.some((term) => itemMatchesFilterTerm(item, term))
      : inc.every((term) => itemMatchesFilterTerm(item, term))
    if (!matched) return false
  }
  return true
}

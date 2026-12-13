/**
 * 预设切换与提示词语言的纯逻辑。
 *
 * 切换预设要同时处理三件事：按需初始化默认尺寸、套用推荐步数 / 引导强度、
 * 替换模型负向词层，并判断当前提示词是否需要英文提醒；这些规则不碰 React 与网络，
 * 便于离线断言。
 *
 * 0.10.0 起不再有静态风格预设：这里不处理风格层与风格后缀。
 */

import { DEFAULT_PRESET, LIMITS, RATIO_IDS, VIDEO } from '../../shared/contract.js'
// 算力来源能力位（providers）的判定口径在 `shared/models-guide.js`（Host 意图模型推荐
// 与 Client 界面共用同一份）：这里只做薄 re-export，本文件不再维护第二套实现。
// 注意：`modePresetCandidateOf()` 会直接调用这些判定，所以必须「先 import 再 export」——
// 纯 `export ... from` 只转发不建立本地绑定，模块内直接调用会抛
// `ReferenceError: presetAvailableForProvider is not defined`（切视频工作台必现）。
import {
  negativePromptActive,
  presetAvailableForProvider,
  presetProviderRestrictionOf,
  presetProvidersOf,
  providerIdOf,
} from '../../shared/models-guide.js'
import {
  activeQualityModeOf,
  effectivePresetForVariant,
  modeSwitchPatch,
  precisionOptionsForMode,
  precisionOptionsOf,
  qualityModesOf,
  variantLabelOf,
  variantModeAllowedForProvider,
  variantRequestOf,
  variantSelectPatch,
} from '../../shared/variants.js'

// 维持既有对外出口：`web/logic/preset.js` 仍是客户端引用算力来源判定的统一入口。
export {
  activeQualityModeOf,
  effectivePresetForVariant,
  modeSwitchPatch,
  precisionOptionsForMode,
  precisionOptionsOf,
  presetAvailableForProvider,
  presetProviderRestrictionOf,
  presetProvidersOf,
  providerIdOf,
  qualityModesOf,
  variantLabelOf,
  variantModeAllowedForProvider,
  variantRequestOf,
  variantSelectPatch,
}

import { clampInt, clampNumber, clampSize } from './clamp.js'
import { negativeLayersPatch, resolveNegativeLayers } from './prompt.js'
import { generationRatioIdOf, normalizeGenerationSize } from '../../shared/generation-size.js'

/** 提示词是否含中日韩字符。 */
export function detectCjk(text) {
  return /[\u3400-\u9fff]/.test(String(text ?? ''))
}

/**
 * 画面尺寸 → 画幅比例 id（契约 `RATIO_IDS` 之一，匹配不上返回空串）。
 *
 * 高亮反馈必须按「画幅」而不是按像素精确相等：`768 × 768` 和 `1024 × 1024` 都是 1:1，
 * 点方形档 `768` 之后上方「1:1」应当保持高亮；`800 × 600` 同样是 4:3。
 * 档位换算后的像素常因对齐不严格等于最简比，因此比较比例并在 2.5% 内匹配。
 */
export function ratioIdOf(width, height) {
  const id = generationRatioIdOf(width, height)
  return RATIO_IDS.includes(id) ? id : ''
}

/**
 * 当前预设是否需要英文提示词。
 *
 * 原生支持中文的模型（`supportsChinese === true`，例如 FLUX.2-klein-4B）免于提示；
 * 仅按英文语料训练的 SDXL / Playground / Animagine / Anima 模型返回 true，提示用户使用英文或点击英译。
 */
export function presetNeedsEnglish(preset) {
  if (!preset || typeof preset !== 'object') return true
  if (preset.supportsChinese === true || preset.promptStyle === 'chinese') return false
  return true
}

/** 当前预设推荐的负向词；没有则空串。 */
export function hintOf(preset) {
  return preset && typeof preset.negativeHint === 'string' ? preset.negativeHint.trim() : ''
}

/**
 * 自定义宽高补丁：只处理传入的字段（宽或高单独改），按契约边界与步长钳制。
 * 传给 `patchForm()` 后分别更新宽/高，比例高亮由尺寸反推。
 *
 * 空串 / null 交给 `clampSize` 的缺失值约定（回退 1024）；「清空后失焦恢复原值」
 * 属于输入框编辑态，由 Rail 的局部草稿层处理，不在这里兜。
 */
export function customSizePatch(partial) {
  const input = partial && typeof partial === 'object' ? partial : {}
  const patch = {}
  if (Object.hasOwn(input, 'width')) patch.width = clampSize(input.width)
  if (Object.hasOwn(input, 'height')) patch.height = clampSize(input.height)
  return patch
}

/**
 * 预设是否支持垫图重绘（图生图）。
 *
 * `supportsImg2Img` 由宿主 `/state.presets` 下发；旧宿主没有这个字段，
 * 一律按不支持处理。只有用户主动放参考图时才用它判断，文生图流程不受影响。
 */
export function supportsImg2Img(preset) {
  return Boolean(preset && preset.supportsImg2Img === true)
}

/** Left-form redraw mode; native-reference models keep their multi-image semantics. */
export function img2imgModeOf(preset) {
  return supportsImg2Img(preset)
    && preset.supportsReference !== true
    && !inpaintOnlyOf(preset)
    && preset.mediaType !== 'video'
    && preset.category !== 'video'
    && preset.mediaType !== 'mesh3d'
    && preset.category !== 'mesh3d'
}

/**
 * 预设是否支持局部重绘（Inpaint）。
 *
 * `supportsInpaint` 由宿主 `/state.presets` 下发（首期仅 SDXL 家族为 true），旧宿主
 * 没有这个字段一律按不支持处理：不显示涂抹入口、不提交蒙版，文生图与整图图生图不受影响。
 */
export function supportsInpaint(preset) {
  return Boolean(preset && preset.supportsInpaint === true)
}

/**
 * 预设是否是「专用局部重绘」权重（只能带蒙版使用）。
 *
 * `inpaintOnly` 由宿主 `/state.presets` 下发：这类底座（9 通道 inpaint 权重）不能文生图、
 * 也不能只放参考图做整图重绘；缺蒙版时客户端直接拦下并提示，宿主的入队校验还会兜一层。
 * 旧宿主没有该字段一律按普通模型处理，不影响既有流程。
 */
export function inpaintOnlyOf(preset) {
  return Boolean(preset && preset.inpaintOnly === true)
}

/**
 * 参考图兜底预设：优先 `sdxl-lightning`，否则列表里第一个支持图生图的预设。
 * 跳过 inpaintOnly（专用局部重绘）预设：它必须带蒙版，不适合当整图重绘的兜底。
 * 一个都没有（旧宿主 / 预设都没声明能力）时返回 null，由调用方明确提示。
 */
export function referencePresetOf(presets) {
  const list = Array.isArray(presets)
    ? presets.filter((item) => item && item.id && !inpaintOnlyOf(item))
    : []
  const preferred = list.find((item) => item.id === DEFAULT_PRESET)
  if (preferred && supportsImg2Img(preferred)) return preferred
  return list.find(supportsImg2Img) || null
}

// ---- 算力来源能力位（providers） ----------------------------------------
//
// 判定语义（见 shared/models-guide.js 的唯一口径）：
//  - 资产未声明 `providers`（或声明值全部非法）时视为全部已知来源都支持；
//  - 显式声明：只保留契约 `PROVIDER_IDS`（全部已知来源）内的取值；
//  - 当前来源非法 / 缺失时按契约默认来源（kaggle）判断，不因脏值把模型全判不可用。
// 渲染层（模型卡置灰）与生成前预检（`generateCapabilityOf`）从这里取判定。

/** 算力来源展示名的字典键（模型卡角标 / 生成前预检提示共用）。 */
export function providerNameKeyOf(provider) {
  const id = providerIdOf(provider)
  return `studio.preset.providerName.${id}`
}

/**
 * 切换预设 → 表单补丁。
 *
 * 尺寸与画幅跟随原则：
 *  - 用户已经选过预设且当前宽高合法时，切模型保留当前画幅比例与像素尺寸，
 *    避免刚选好的 16:9 / 3:4 / 自定义宽高被切模型抹回 1:1；
 *  - 首次初始化（form.presetId 为空）或当前宽高缺失时，才回填预设默认尺寸。
 *
 * 负向提示词的跟随规则（按层）：
 *  - model 层：新预设在当前 CFG 下「真的会消费负向词」时写入其 negativeHint，
 *    否则清空（默认 CFG=0 的极速模型、无负向能力的模型都不该挂着一串不发出去的词）；
 *  - user 层原样保留。
 */
export function presetSelectPatch(next, current, presets) {
  const target = next && typeof next === 'object' && next.id ? next : null
  if (!target) return {}
  const form = current && typeof current === 'object' ? current : {}
  const hasActiveSize = Boolean(form.presetId) && Number(form.width) > 0 && Number(form.height) > 0
  const keepHiresFix = target.supportsHiresFix === true && Boolean(form.hiresFix)
  const patch = {
    presetId: target.id,
    qualitySteps: null,
    qualityCfg: null,
    precisionPreference: '',
  }
  // 精度档跟随模型：有 variants 的模型默认 auto；无 variants 的模型清空，
  // 避免把上一款模型的 compact id 带进请求体。
  patch.variantId = variantRequestOf(target, form.variantId)
  if (!hasActiveSize) {
    const size = normalizeGenerationSize(
      target.size || form.width,
      target.size || form.height,
      target,
      { hiresFix: keepHiresFix },
    )
    patch.width = size.width
    patch.height = size.height
  } else {
    // 若从低分辨率模型（如 512×512 Turbo）切到最低安全尺寸更大的模型，按原画幅等比放大避免畸变。
    const options = Array.isArray(target.sizeOptions)
      ? target.sizeOptions.map(Number).filter((n) => Number.isFinite(n) && n > 0)
      : []
    const minSafe = options.length > 0 ? Math.min(...options) : 0
    const curW = Number(form.width)
    const curH = Number(form.height)
    const curLong = Math.max(curW, curH)
    const targetSize = clampSize(target.size || minSafe)
    if (minSafe > 0 && curLong > 0 && curLong < minSafe && targetSize > curLong) {
      const scale = targetSize / curLong
      const size = normalizeGenerationSize(
        curW * scale,
        curH * scale,
        target,
        { preferRecommended: true, hiresFix: keepHiresFix },
      )
      patch.width = size.width
      patch.height = size.height
    } else {
      const size = normalizeGenerationSize(
        curW,
        curH,
        target,
        { preferRecommended: true, hiresFix: keepHiresFix },
      )
      if (size.width !== curW || size.height !== curH) {
        patch.width = size.width
        patch.height = size.height
      }
    }
  }
  if (!target.supportsHiresFix) patch.hiresFix = null
  const effectiveTarget = effectivePresetForVariant(target, patch.variantId)
  const steps = clampInt(effectiveTarget.steps, LIMITS.steps.min, LIMITS.steps.max, null)
  if (steps !== null) patch.steps = steps
  const cfg = clampNumber(effectiveTarget.cfg, LIMITS.cfg.min, LIMITS.cfg.max, null)
  if (cfg !== null) patch.cfg = cfg

  // 视频模型（M4.1）：不跑扩散步数 / CFG，改为套用模型声明的时长 / 分辨率 / 画幅档位；
  // 表单里的 mediaType 决定提交体是否带 duration / resolution / ratio。
  if (target.mediaType === 'video') {
    const video = target.video && typeof target.video === 'object' ? target.video : {}
    const ratios = Array.isArray(video.ratios) && video.ratios.length > 0 ? video.ratios : VIDEO.ratios
    const currentRatio = typeof form.ratio === 'string' && ratios.includes(form.ratio)
      ? form.ratio
      : (() => {
          const fromSize = ratioIdOf(form.width, form.height)
          return fromSize && ratios.includes(fromSize) ? fromSize : (video.defaultRatio || ratios[0])
        })()
    const resolution = Array.isArray(video.resolutions) && video.resolutions.length > 0
      ? video.resolutions.includes(form.resolution)
        ? form.resolution
        : video.defaultResolution || video.resolutions[0]
      : ''
    const videoSize = videoRatioDimensions(currentRatio, resolution || '768p')
    patch.mediaType = 'video'
    patch.steps = 0
    patch.cfg = 0
    patch.count = 1
    patch.ratio = currentRatio
    patch.width = videoSize.width
    patch.height = videoSize.height
    patch.duration = video.supportsDuration && video.duration
      ? clampInt(form.duration, video.duration.min, video.duration.max, video.duration.default)
      : null
    patch.resolution = resolution
    if (video.kind === 'native' && Array.isArray(video.modes) && video.modes.length > 0) {
      patch.videoMode = video.modes.includes(form.videoMode)
        ? form.videoMode
        : (video.defaultMode || video.modes[0])
    } else {
      patch.videoMode = ''
    }
  } else {
    patch.mediaType = 'image'
    patch.ratio = ''
    patch.duration = null
    patch.resolution = ''
    patch.videoMode = ''
  }

  const list = Array.isArray(presets) ? presets : []
  const layers = resolveNegativeLayers(form, list)
  // 负向模型层只在「该预设 + 本次生效的 CFG」下真的可用时才写入。
  const effectiveCfg = cfg !== null ? cfg : form.cfg
  const nextLayers = {
    ...layers,
    model: negativePromptActive(target, effectiveCfg) ? hintOf(target) : '',
  }
  // 两层数据与合并后的展示文本一起进补丁，表单状态不会出现半同步。
  Object.assign(patch, negativeLayersPatch(nextLayers))
  return patch
}

/** 归一化模型模态分类（image / video / game / mesh3d）。 */
export function presetCategoryOf(preset) {
  const explicit = preset && typeof preset.category === 'string' ? preset.category.trim().toLowerCase() : ''
  if (explicit === 'image' || explicit === 'video' || explicit === 'game' || explicit === 'mesh3d') {
    return explicit
  }
  const media = preset && typeof preset.mediaType === 'string' ? preset.mediaType.trim().toLowerCase() : ''
  if (media === 'video') return 'video'
  if (media === 'mesh3d' || media === '3d') return 'mesh3d'
  return 'image'
}

/** 根据当前算力来源与选中模型决定打开模型卡时默认展开的分类 Tab。 */
export function defaultModelTabIdOf(tabs, { provider = '', active = null, imageApi = null } = {}) {
  if (!Array.isArray(tabs) || tabs.length <= 1) return 'all'
  const hasTab = (id) => tabs.some((tab) => tab.id === id)
  const effectiveProvider = provider === 'cloud-api' || (!active?.cloud?.vendor && provider)
    ? provider
    : (active?.cloud?.vendor ? 'cloud-api' : provider)
  if (effectiveProvider === 'cloud-api') {
    const vendor = active?.cloud?.vendor || imageApi?.vendor || ''
    if (vendor && hasTab(`vendor:${vendor}`)) return `vendor:${vendor}`
    const firstVendor = tabs.find((tab) => tab.kind === 'vendor')
    if (firstVendor) return firstVendor.id
  } else if (hasTab('scope:local')) {
    return 'scope:local'
  }
  if (active) {
    const catId = `cat:${presetCategoryOf(active)}`
    if (hasTab(catId)) return catId
  }
  return 'all'
}

/** 视频画幅比例 → 展示用参考像素（按短边 480/768 对齐到偶数，用于取景框比例与兼容宽高）。 */
export function videoRatioDimensions(ratio, resolution = '768p') {
  const [w, h] = String(ratio || '16:9').split(':').map(Number)
  const ratioValue = w > 0 && h > 0 ? w / h : 16 / 9
  const shortEdge = resolution === '480p' ? 480 : resolution === '720p' ? 720 : 768
  const even = (value) => Math.max(2, Math.round(value / 2) * 2)
  if (ratioValue >= 1) return { width: even(shortEdge * ratioValue), height: even(shortEdge) }
  return { width: even(shortEdge), height: even(shortEdge / ratioValue) }
}

/** 归一化当前创作模式（'image' | 'video' | 'mesh3d'）。 */
export function creationModeOf(preset, form) {
  if (form && form.mediaType === 'mesh3d') return 'mesh3d'
  if (preset && (preset.mediaType === 'mesh3d' || preset.category === 'mesh3d')) return 'mesh3d'
  if (preset && preset.mediaType === 'video') return 'video'
  if (form && form.mediaType === 'video') return 'video'
  return 'image'
}

/**
 * 切换创作模式时挑选目标预设：优先当前算力来源可用（兼顾记住的 id）→ 已配置算力可用 → 同模态兜底。
 *
 * @param {Array<object>} presets
 * @param {string} targetMode
 * @param {{ rememberedId?: string, defaultPreset?: string, provider?: string, configuredProviders?: string[] }} [options]
 */
export function modePresetCandidateOf(
  presets,
  targetMode,
  { rememberedId = '', defaultPreset = '', provider = '', configuredProviders = [] } = {},
) {
  const list = Array.isArray(presets) ? presets.filter((item) => item && item.id && !inpaintOnlyOf(item)) : []
  const isTarget = (item) => {
    if (targetMode === 'mesh3d') return item.mediaType === 'mesh3d' || item.category === 'mesh3d'
    if (targetMode === 'video') return item.mediaType === 'video'
    return item.mediaType !== 'video' && item.mediaType !== 'mesh3d'
  }
  const pool = list.filter(isTarget)
  if (pool.length === 0) return null
  const remembered = rememberedId ? pool.find((item) => item.id === rememberedId) || null : null
  if (remembered && (!provider || presetAvailableForProvider(remembered, provider))) {
    return remembered
  }
  if (targetMode === 'image' && defaultPreset) {
    const def = pool.find((item) => item.id === defaultPreset)
    if (def && (!provider || presetAvailableForProvider(def, provider))) return def
  }
  if (provider) {
    const forProvider = pool.find((item) => presetAvailableForProvider(item, provider))
    if (forProvider) return forProvider
  }
  const configured = Array.isArray(configuredProviders) ? configuredProviders.filter(Boolean) : []
  if (configured.length > 0) {
    if (remembered && configured.some((id) => presetAvailableForProvider(remembered, id))) return remembered
    const forConfigured = pool.find((item) => configured.some((id) => presetAvailableForProvider(item, id)))
    if (forConfigured) return forConfigured
  }
  return remembered || pool[0]
}

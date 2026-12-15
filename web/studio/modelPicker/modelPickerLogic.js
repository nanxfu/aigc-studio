/**
 * 模型选择卡（ModelCardPicker）纯逻辑模块。
 *
 * 负责模型命名、海报匹配、Tab/模态筛选、方案 A 列表分组（主列表仅展示当前算力可用模型，
 * 本机收敛为「已下载 / 可下载」2 组，其余模型统一折叠在底部「其他算力可用」区）、
 * 双档（极速 / 质量）与本机精度选项解析。
 */

import { evaluatePresetLocalFit } from '../../../shared/gpu-benchmark.js'
import {
  activeQualityModeOf,
  generationSecondsOf,
  qualityModesOf,
  variantModeAllowedForProvider,
} from '../../../shared/variants.js'
import {
  localGpuAssetOf,
  localGpuAssetsForPreset,
  localGpuModelStateOf,
  localGpuNeededBytesOf,
} from '../../../shared/local-gpu-ui.js'
import { runConditionsOf } from '../../logic/runConditions.js'
import { autoSwitchProviderOf } from '../../logic/providerSelection.js'
import { formatSeconds, formatText } from '../../logic/format.js'
import {
  precisionOptionsOf,
  presetAvailableForProvider,
  presetCategoryOf,
  presetProviderRestrictionOf,
  presetProvidersOf,
  providerNameKeyOf,
  variantLabelOf,
} from '../../logic/preset.js'
import posterAnima from '../posters/anima-turbo-v1.1.webp'
import posterBigLust from '../posters/biglust-v16.webp'
import posterChroma from '../posters/chroma1-hd.webp'
import posterFlux1 from '../posters/flux1.webp'
import posterFlux from '../posters/flux2-klein-4b.webp'
import posterFlux9b from '../posters/flux2-klein-9b.webp'
import posterKolors from '../posters/kolors.webp'
import posterKrea from '../posters/krea-2.webp'
import posterLightning from '../posters/sdxl-lightning.webp'
import posterLustify from '../posters/lustify-endgame-dmd2.webp'
import posterMinimax from '../posters/minimax.webp'
import posterMoss from '../posters/moss-image.webp'
import posterOpenai from '../posters/openai.webp'
import posterQwen from '../posters/qwen-image-2.1.webp'
import posterSana from '../posters/sana-sprint-1.6b.webp'
import posterWai from '../posters/wai-nsfw-illustrious.webp'
import posterWan22 from '../posters/wan22-i2v-a14b.webp'
import posterZImage from '../posters/z-image-turbo.webp'
import { mesh3dPickerPresets } from '../../logic/mesh3dForm.js'

export const MENU_ID = 'ofs-model-menu'

/** 模型海报：按模型 id 对应 web/studio/posters/*.webp，构建期内联为 data URL。 */
export const POSTERS = {
  'sdxl-lightning': posterLightning,
  'realvisxl-lightning': posterLightning,
  'sana-sprint-1.6b': posterSana,
  'z-image-turbo': posterZImage,
  'qwen-image-2.1': posterQwen,
  'flux2-klein-4b': posterFlux,
  'flux2-klein-9b': posterFlux9b,
  'flux3-klein': posterFlux,
  'anima-turbo-v1.1': posterAnima,
  'chroma1-hd': posterChroma,
  'biglust-v16': posterBigLust,
  'lustify-endgame-dmd2': posterLustify,
  'wai-nsfw-illustrious': posterWai,
  'krea-2': posterKrea,
  'moss-image': posterMoss,
  'wan22-i2v-a14b': posterWan22,
  'wan22-rapid-aio-nsfw': posterWan22,
  'ltx-2.5': posterWan22,
  'ltx-2.5-nsfw': posterWan22,
}

export const LABELS = {
  menuTitle: 'studio.preset.menuTitle',
  measured: 'studio.preset.measured',
  default: 'studio.preset.default',
  langZhEn: 'studio.preset.langZhEn',
  langEnOnly: 'studio.preset.langEnOnly',
  imageToolOnly: 'studio.preset.imageToolOnly',
  providerOnly: 'studio.preset.providerOnly',
  providerBlocked: 'studio.preset.providerBlocked',
  gated: 'studio.preset.gated',
  gatedHint: 'studio.preset.gatedHint',
  footer: 'studio.preset.footer',
  steps: 'studio.preset.stepsUnit',
  dualGpu: 'studio.preset.dualGpu',
}

/** 独立品牌名不需要重复拼接 family 前缀（避免出现 "SDXL RealVisXL"）。 */
const STANDALONE_SHORT_PATTERNS = [
  /^realvisxl/i,
  /^sana/i,
  /^anima/i,
  /^z-image/i,
  /^qwen/i,
  /^sdxl/i,
  /^flux/i,
  /^moss/i,
  /^krea/i,
  /^chroma/i,
  /^biglust/i,
  /^lustify/i,
  /^wai/i,
]

export function providerText(t, provider) {
  return t(providerNameKeyOf(provider))
}

export function shortOf(preset) {
  return preset?.short || preset?.label || preset?.id || ''
}

export function nameOf(preset) {
  if (!preset) return ''
  if (preset.id === 'realvisxl-lightning') return 'RealVisXL V5'
  const short = shortOf(preset)
  const family = preset.family || ''
  if (!family) return short
  if (short.toLowerCase().includes(family.toLowerCase())) return short
  if (STANDALONE_SHORT_PATTERNS.some((pattern) => pattern.test(short))) return short
  return `${family} ${short}`
}

/** 当前算力下该模型可用的变体列表（本机取 GGUF 资产，云端开放所有该算力支持的精度与档位选项）。 */
export function pickerVariantsOf(preset, provider) {
  if (!preset || preset.cloud) return []
  if (provider === 'local-gpu') {
    const options = precisionOptionsOf(preset)
    return localGpuAssetsForPreset(preset.id)
      .filter((asset) => asset?.available)
      .map((asset) => {
        const id = asset.variantId || 'full'
        const matched = options.find((option) => option.id === id)
        return {
          ...(matched || {}),
          ...asset,
          id,
          variantId: id,
          mode: asset.mode || matched?.mode || 'fast',
        }
      })
  }
  return precisionOptionsOf(preset)
    .filter((option) => option && option.id && (!Array.isArray(option.providers) || option.providers.includes(provider)))
    .map((option) => ({
      ...option,
      variantId: option.id,
      mode: option.mode || 'fast',
    }))
}

export function precisionTextOf(option, isEn) {
  if (!option) return ''
  return String(option.precision || variantLabelOf(option, isEn))
    .replace(/^GGUF\s+/i, '')
    .replace(/_(?:0|K(?:_M)?)$/i, '')
}

export function hasVersionChoices(options) {
  return options.some((option) => option.mode === 'fast') && options.some((option) => option.mode === 'quality')
}

/** 卡片上可切换的「极速 / 质量」双档列表（当当前算力同时支持两档时返回）。 */
export function modeChoicesOf(preset, provider) {
  if (!preset || preset.cloud) return []
  const options = pickerVariantsOf(preset, provider)
  if (hasVersionChoices(options)) {
    return ['fast', 'quality'].map((mode) => ({
      mode,
      options: options.filter((item) => item.mode === mode),
    }))
  }
  const modes = qualityModesOf(preset)
  if (!modes.hasModes) return []
  if (!variantModeAllowedForProvider(preset, 'fast', provider) || !variantModeAllowedForProvider(preset, 'quality', provider)) {
    return []
  }
  return ['fast', 'quality'].map((mode) => ({
    mode,
    options: (mode === 'quality' ? modes.qualityOptions : modes.fastOptions)
      .filter((item) => !Array.isArray(item.providers) || item.providers.includes(provider)),
  }))
}

/** 当前档位下该算力可选的精度芯片（云端与本机均在有多个精度选项时开放选择）。 */
export function precisionChoicesOf(preset, provider, variantId) {
  const options = pickerVariantsOf(preset, provider)
  if (!hasVersionChoices(options)) return options
  const mode = options.find((item) => item.id === variantId)?.mode || activeQualityModeOf(preset, variantId)
  return options.filter((item) => item.mode === mode)
}

export function pickVariantForMode(preset, mode, provider, currentVariantId = '', localGpu = null) {
  const options = pickerVariantsOf(preset, provider).filter((item) => item.mode === mode)
  if (options.length === 0) {
    if (provider !== 'local-gpu') return mode === 'quality' ? 'quality' : 'full'
    return ''
  }
  const currentOption = pickerVariantsOf(preset, provider).find((item) => item.id === currentVariantId)
  const preferredTier = currentOption?.precisionTier || ''
  if (provider !== 'local-gpu') {
    return options.find((item) => preferredTier && item.precisionTier === preferredTier)?.id
      || options.find((item) => item.precisionTier === 'full' || item.id === 'full')?.id
      || options[0].id
  }
  return options.find((item) => preferredTier && item.precisionTier === preferredTier)?.id
    || options.find((item) => localGpuModelStateOf(preset.id, localGpu, item.id).downloaded)?.id
    || options[0].id
}

export function variantSummaryOf(t, preset, id, provider, isEn) {
  const options = precisionChoicesOf(preset, provider, id)
  const localDefault = provider === 'local-gpu' && ['', 'full', 'auto'].includes(id)
  const option = localDefault ? options.find((item) => item.id === 'local-q4') || options[0] : options.find((item) => item.id === id)
  const precision = id === 'auto' && !localDefault ? t('studio.precisionAuto') : precisionTextOf(option, isEn)
  const modes = modeChoicesOf(preset, provider)
  return [modes.length > 1 ? t(activeQualityModeOf(preset, id) === 'quality' ? 'studio.qualityMode.quality' : 'studio.qualityMode.fast') : '', options.length > 1 || modes.length > 1 ? precision : ''].filter(Boolean).join(' · ')
}

export function descriptionOf(preset, isEn, t) {
  const summaryKey = `studio.preset.summary.${preset.id}`
  const summary = t(summaryKey)
  if (summary && summary !== summaryKey) return summary
  const value = preset.description
  if (!value) return ''
  if (typeof value === 'string') return value
  return value[isEn ? 'en' : 'zh'] || value.zh || value.en || ''
}

export function etaOf(t, preset, variantId = '', provider = '') {
  const seconds = generationSecondsOf(preset, variantId, provider)
  return seconds !== null ? `~${formatSeconds(t, seconds)}`
    : activeQualityModeOf(preset, variantId) === 'quality' ? t('studio.qualityMode.timeUnknown') : ''
}

export function posterOf(preset) {
  if (!preset) return ''
  if (POSTERS[preset.id]) return POSTERS[preset.id]
  const fam = String(preset.family || '').toLowerCase()
  const model = String(preset.cloud?.model || preset.repo || preset.id || '').toLowerCase()
  if (fam.includes('kolors') || model.includes('kolors')) return posterKolors
  if (fam.includes('gpt image') || fam.includes('openai') || model.includes('gpt-image') || model.includes('dall-e')) {
    return posterOpenai
  }
  if (fam.includes('qwen') || model.includes('qwen')) return posterQwen
  if (fam.includes('flux.1') || model.includes('flux.1') || model.includes('flux/schnell') || model.includes('flux/dev')) {
    return posterFlux1
  }
  if (model.includes('klein-9b')) return posterFlux9b
  if (fam.includes('flux') || model.includes('flux')) return posterFlux
  if (fam.includes('sdxl') || model.includes('sdxl')) return posterLightning
  if (fam.includes('sana') || model.includes('sana')) return posterSana
  if (fam.includes('anima') || model.includes('anima')) return posterAnima
  if (fam.includes('z-image') || model.includes('z-image')) return posterZImage
  if (fam.includes('wan') || model.includes('wan2.2') || model.includes('wan22')) return posterWan22
  if (fam.includes('minimax') || model.includes('minimax') || model.includes('hailuo')) return posterMinimax
  return ''
}

export function isFastPreset(preset) {
  if (!preset) return false
  if (preset.tier === 'fast') return true
  const steps = Number(preset.steps)
  return Number.isFinite(steps) && steps > 0 && steps <= 8
}

const EXPERIMENTAL_DESC_RE = /(?:实验接入|\bexperimental\b)/i

/**
 * 判定模型是否属于实验/注册态（尚未完成全量实机基线验收的前沿接入模型）：
 *  1. 显式声明 `preset.experimental === true`（显式 `false` 则视为已毕业常规模型）；
 *  2. 强依赖固定 runtimePlan 且尚无实机测速/显存基线（如 moss-image / krea-2 / flux3-klein）；
 *  3. 中英文描述中显式标注「实验接入」或 `experimental`。
 */
export function isExperimentalPreset(preset) {
  if (!preset || typeof preset !== 'object') return false
  if (preset.experimental === true) return true
  if (preset.experimental === false) return false
  if (preset.requiresRuntimePlan === true) {
    const hasMeasured = [preset.peakVramMb, preset.loadSeconds, preset.steadySeconds]
      .some((value) => Number.isFinite(Number(value)) && Number(value) > 0)
    if (!hasMeasured) return true
  }
  const desc = preset.description
  if (typeof desc === 'string') return EXPERIMENTAL_DESC_RE.test(desc)
  if (desc && typeof desc === 'object') {
    return EXPERIMENTAL_DESC_RE.test(String(desc.zh || ''))
      || EXPERIMENTAL_DESC_RE.test(String(desc.en || ''))
  }
  return false
}

/** 按实验开关将列表分为常规主列表与实验折叠区（开启开关时全部并入主列表）。 */
export function splitExperimentalPresets(list, showExperimental = false) {
  const items = Array.isArray(list) ? list : []
  if (showExperimental) {
    return { stableItems: items, experimentalItems: [] }
  }
  const stableItems = []
  const experimentalItems = []
  for (const item of items) {
    if (isExperimentalPreset(item)) experimentalItems.push(item)
    else stableItems.push(item)
  }
  return { stableItems, experimentalItems }
}

export function formatDownloadSize(bytes) {
  const value = Number(bytes)
  if (!Number.isFinite(value) || value <= 0) return ''
  return `${(value / 1024 ** 3).toFixed(1)} GB`
}

export function neededProviderOf(preset) {
  const restricted = presetProviderRestrictionOf(preset)
  if (restricted) return restricted
  const list = presetProvidersOf(preset)
  if (list.includes('colab')) return 'colab'
  return list[0] || 'colab'
}

export function neededProvidersTextOf(t, preset) {
  const list = presetProvidersOf(preset).filter((id) => id !== 'local-gpu')
  if (list.length === 0) return providerText(t, neededProviderOf(preset))
  return list.map((id) => providerText(t, id)).filter(Boolean).join(' / ')
}

export function isPresetAllowedOnProvider(preset, provider, localGpu) {
  if (!preset) return false
  if (preset.mediaType === 'mesh3d') return true
  if (provider === 'local-gpu') {
    return runConditionsOf({ provider, preset, localGpu, operation: 'start' }).supported
      || presetAvailableForProvider(preset, provider)
  }
  return presetAvailableForProvider(preset, provider)
}

export function presetSupportsCanvasEdit(preset) {
  return Boolean(
    preset && (
      preset.supportsImg2Img === true
      || preset.supportsInpaint === true
      || preset.supportsReference === true
      || preset.supportsOutpaint === true
    ),
  )
}

/** 3D 模态的模型卡：来自契约 `MESH3D.models`，不参与扩散模型可用性判定。 */
export function mesh3dModalityPresets() {
  return mesh3dPickerPresets()
}

export function isBlockedByActiveEdit(preset, requiresImageEdit) {
  return Boolean(requiresImageEdit && preset && preset.mediaType !== 'video' && !presetSupportsCanvasEdit(preset))
}

export function buildFilterTabs(t, list, configuredCloudSet = null) {
  if (list.length <= 1) return []
  const localCount = list.filter((item) => !item?.cloud).length
  const vendors = []
  for (const item of list) {
    const v = item?.cloud?.vendor
    if (v && !vendors.includes(v)) vendors.push(v)
  }
  if (configuredCloudSet && vendors.length > 1) {
    vendors.sort((a, b) => (configuredCloudSet.has(b) ? 1 : 0) - (configuredCloudSet.has(a) ? 1 : 0))
  }
  if ((localCount > 0 && vendors.length > 0) || vendors.length > 1) {
    const tabs = [{ id: 'all', label: t('studio.preset.tab.all'), kind: 'all', count: list.length }]
    if (localCount > 0) {
      tabs.push({ id: 'scope:local', label: t('studio.preset.tab.local'), kind: 'local', count: localCount })
    }
    for (const vendorId of vendors) {
      tabs.push({
        id: `vendor:${vendorId}`,
        label: t(`studio.settings.cloudApi.vendorName.${vendorId}`),
        kind: 'vendor',
        value: vendorId,
        count: list.filter((item) => item?.cloud?.vendor === vendorId).length,
      })
    }
    return tabs
  }
  // 3D 卡片不是扩散模型：不给它们挂「极速 / 质量」分档；只有纯扩散列表才展示档位 Tab。
  const diffusionList = list.filter((item) => item?.mediaType !== 'mesh3d')
  const fastCount = diffusionList.filter((item) => isFastPreset(item)).length
  const qualityCount = diffusionList.length - fastCount
  if (fastCount > 0 && qualityCount > 0) {
    return [
      { id: 'all', label: t('studio.preset.tab.all'), kind: 'all', count: list.length },
      { id: 'tier:fast', label: t('studio.preset.tab.fast'), kind: 'tier', value: 'fast', count: fastCount },
      { id: 'tier:quality', label: t('studio.preset.tab.quality'), kind: 'tier', value: 'quality', count: qualityCount },
    ]
  }
  return []
}

export function buildModalityFilters(t, list) {
  if (list.length <= 1) return []
  const modalities = ['image', 'video', 'game', 'mesh3d'].filter((cat) =>
    list.some((item) => presetCategoryOf(item) === cat),
  )
  if (modalities.length <= 1) return []
  return [
    { id: 'all', label: t('studio.preset.tab.all'), count: list.length },
    ...modalities.map((cat) => ({
      id: cat,
      label: t(`studio.preset.tab.${cat}`),
      count: list.filter((item) => presetCategoryOf(item) === cat).length,
    })),
  ]
}

export function matchesTab(preset, tab) {
  if (!tab || tab.kind === 'all') return true
  if (tab.kind === 'category') return presetCategoryOf(preset) === tab.value
  if (tab.kind === 'local') return !preset?.cloud
  if (tab.kind === 'vendor') return preset?.cloud?.vendor === tab.value
  if (tab.kind === 'tier') return tab.value === 'fast' ? isFastPreset(preset) : !isFastPreset(preset)
  return true
}

export function specOf(t, preset) {
  const parts = []
  if (preset.mediaType === 'mesh3d') {
    if (preset.mesh?.grade) parts.push(preset.mesh.grade)
    parts.push(t(preset.mesh?.texture ? 'studio.mesh3d.badgePbr' : 'studio.mesh3d.badgeGeometry'))
    if (preset.mesh?.requiresProfile === '3d-devel') parts.push(t('studio.mesh3d.requires3dDevel'))
    if (preset.license) parts.push(preset.license)
    return parts.join(' · ')
  }
  if (preset.mediaType === 'video') {
    if (preset.params) parts.push(preset.params)
    const cost = Number(preset.cloud?.estCostPerVideo)
    if (Number.isFinite(cost) && cost > 0) {
      parts.push(formatText(t('studio.preset.costPerVideo'), { cost: cost.toFixed(2) }))
    }
    if (preset.video?.supportsDuration === true) {
      parts.push(formatText(t('studio.preset.videoSpec'), {
        duration: preset.video.duration?.default ?? 5,
        resolution: preset.video.defaultResolution ?? '768p',
      }))
    } else {
      parts.push(t('studio.preset.videoFixed'))
    }
    if (preset.cloud?.supportsNegative === false) parts.push(t('studio.preset.noNegative'))
    return parts.join(' · ')
  }
  if (preset.cloud) {
    if (preset.params) parts.push(preset.params)
    if (preset.cloud.freeQuota === true) {
      parts.push(t('studio.preset.freeQuota'))
    } else {
      const cost = Number(preset.cloud.estCostPerImage)
      if (Number.isFinite(cost) && cost > 0) {
        parts.push(formatText(t('studio.preset.costPerImage'), { cost: cost.toFixed(cost < 0.01 ? 3 : 2) }))
      }
    }
    if (!presetSupportsCanvasEdit(preset)) parts.push(t('studio.preset.textOnlyShort'))
    if (preset.size) parts.push(`${preset.size}px`)
    if (preset.cloud.supportsSteps && Number(preset.steps) > 0) parts.push(`${preset.steps} ${t(LABELS.steps)}`)
    else if (preset.cloud.supportsSteps === false) parts.push(t('studio.preset.fixedSteps'))
    if (preset.cloud.supportsNegative === false) parts.push(t('studio.preset.noNegative'))
    return parts.join(' · ')
  }
  if (preset.params) parts.push(preset.params)
  if (preset.size) parts.push(`${preset.size}px`)
  if (Number(preset.gpus) > 1) parts.push(t(LABELS.dualGpu))
  else if (Number.isFinite(Number(preset.steps))) parts.push(`${preset.steps} ${t(LABELS.steps)}`)
  return parts.join(' · ')
}

export function autoSwitchTargetOf(preset, currentProvider, configuredSet, session, isCloudKeyMissingFn, localGpu = null) {
  if (preset?.mediaType === 'mesh3d') return ''
  const keys = preset?.cloud?.vendor && isCloudKeyMissingFn(preset) ? [] : undefined
  return autoSwitchProviderOf(preset, {
    provider: currentProvider,
    configuredProviders: [...configuredSet],
    session,
    localGpu,
    imageApi: keys ? { apiKeysConfigured: keys } : undefined,
  })
}

/**
 * 方案 A 列表分组：
 * - 本机 GPU 上下文：收敛为「已下载 (ready) / 可下载 (download)」2 组，显存偏紧/不足改为卡片角标；
 *   压根没有本机资产的纯云端模型归入底部折叠区 `otherProviderItems`。
 * - 云端 / API 上下文：主列表展示当前算力可用模型，其余归入底部折叠区 `otherProviderItems`。
 */
export function partitionPickerItems({
  visibleList,
  provider,
  activeTab,
  localGpu,
  hardware,
  modelStateOf,
  isCloudKeyMissing,
  showExperimental = false,
}) {
  const mesh3dItems = visibleList.filter((item) => item?.mediaType === 'mesh3d')
  const diffusionItems = visibleList.filter((item) => item?.mediaType !== 'mesh3d')
  if (mesh3dItems.length > 0 && diffusionItems.length === 0) {
    return {
      mode: 'standard',
      localGroups: [],
      currentItems: mesh3dItems,
      experimentalItems: [],
      otherProviderItems: [],
    }
  }
  const localContext = provider === 'local-gpu'
  const groupedLocal = localContext
    && (!activeTab || activeTab.kind === 'local' || activeTab.kind === 'all')
    && diffusionItems.every((item) => !item?.cloud)

  if (groupedLocal) {
    const groups = { ready: [], download: [] }
    const experimentalItems = []
    const otherProviderItems = []
    for (const item of diffusionItems) {
      const modelState = modelStateOf(item)
      if (!modelState.supported) {
        otherProviderItems.push(item)
        continue
      }
      if (!showExperimental && isExperimentalPreset(item)) {
        experimentalItems.push(item)
        continue
      }
      const fit = evaluatePresetLocalFit(item, hardware?.evaluation, localGpu)
      const bucket = modelState.downloaded ? 'ready' : 'download'
      groups[bucket].push({ item, fit })
    }
    const sortByFit = (a, b) => {
      const rank = (verdict) => (verdict === 'unsupported' ? 2 : verdict === 'tight' ? 1 : 0)
      return rank(a.fit?.verdict) - rank(b.fit?.verdict)
    }
    groups.ready.sort(sortByFit)
    groups.download.sort(sortByFit)
    return {
      mode: 'local',
      localGroups: ['ready', 'download']
        .filter((key) => groups[key].length > 0)
        .map((key) => ({ key, items: groups[key] })),
      currentItems: [],
      experimentalItems,
      otherProviderItems,
    }
  }

  const currentItems = []
  const experimentalItems = []
  const otherProviderItems = []
  for (const item of visibleList) {
    const allowed = isPresetAllowedOnProvider(item, provider, localGpu)
    const itemBlocked = item.inpaintOnly === true || !allowed || isCloudKeyMissing(item)
    if (itemBlocked) otherProviderItems.push(item)
    else if (!showExperimental && isExperimentalPreset(item)) experimentalItems.push(item)
    else currentItems.push(item)
  }
  return {
    mode: 'standard',
    localGroups: [],
    currentItems,
    experimentalItems,
    otherProviderItems,
  }
}

export function localDownloadNeededText(t, preset, localVariantId, localGpu) {
  const asset = localGpuAssetOf(preset.id, localVariantId)
  if (!asset) return ''
  const neededBytes = localGpuNeededBytesOf(asset, localGpu)
  return formatDownloadSize(neededBytes || asset.bytes)
}

/**
 * 顶栏模型选择卡（ModelCardPicker）。
 *
 * 触发器显示完整模型名与参考耗时；列表以名称、用途与必要限制为主。
 * 参数与概念海报说明收纳在详情中，模型选择与来源切换行为保持一致。
 *
 * 交互按 WAI-ARIA listbox：方向键循环、Enter/Space 选中、Esc 关闭并把焦点还给触发器、
 * 点击外部关闭；两个顶栏弹层（算力 / 模型）由 TopBar 负责互斥。
 *
 * 算力来源门控（资产可选字段 `providers`）：当前 provider 跑不了的模型（如 9B 仅 Colab）
 * 置灰禁用、标「仅 Colab」角标并给原因提示；键盘导航复用现有 disabled 过滤自动跳过。
 * 缺省 providers 的模型保持既有行为（两种来源都可选）。
 */

import React from 'react'

import { evaluatePresetLocalFit } from '../../shared/gpu-benchmark.js'
import { activeQualityModeOf, effectivePresetForVariant, generationSecondsOf } from '../../shared/variants.js'
import {
  localGpuAssetOf,
  localGpuAssetsForPreset,
  localGpuModelStateOf,
  localGpuNeededBytesOf,
} from '../../shared/local-gpu-assets.js'
import { useLocalGpuSetup } from '../hooks/useLocalGpuSetup.js'
import { refreshImageModels } from '../api/resources.js'
import { runConditionsOf } from '../logic/runConditions.js'
import { autoSwitchProviderOf } from '../logic/providerSelection.js'
import { formatSeconds, formatText } from '../logic/format.js'
import {
  defaultModelTabIdOf,
  precisionOptionsOf,
  presetAvailableForProvider,
  presetCategoryOf,
  presetProviderRestrictionOf,
  presetProvidersOf,
  providerNameKeyOf,
  variantLabelOf,
} from '../logic/preset.js'
import { usePresence } from './hooks/usePresence.js'
import { Icon } from './icons.jsx'
import { ModelSamplePreview } from './ModelSamplePreview.jsx'
import { MODEL_SAMPLES, SAMPLE_DIMS } from './modelSamples.generated.js'
import { ProviderIcon } from './settings/providerIcons.jsx'
import posterAnima from './posters/anima-turbo-v1.1.webp'
import posterFlux1 from './posters/flux1.webp'
import posterFlux from './posters/flux2-klein-4b.webp'
import posterFlux9b from './posters/flux2-klein-9b.webp'
import posterKolors from './posters/kolors.webp'
import posterLightning from './posters/sdxl-lightning.webp'
import posterOpenai from './posters/openai.webp'
import posterQwen from './posters/qwen-image-2.1.webp'
import posterSana from './posters/sana-sprint-1.6b.webp'
import posterZImage from './posters/z-image-turbo.webp'

const MENU_ID = 'ofs-model-menu'

/** 模型海报：按模型 id 对应 src/studio/posters/*.webp，构建期内联为 data URL。 */
const POSTERS = {
  'sdxl-lightning': posterLightning,
  'sana-sprint-1.6b': posterSana,
  'z-image-turbo': posterZImage,
  'qwen-image-2.1': posterQwen,
  'flux2-klein-4b': posterFlux,
  'flux2-klein-9b': posterFlux9b,
  'anima-turbo-v1.1': posterAnima,
}

const LABELS = {
  menuTitle: 'studio.preset.menuTitle',
  measured: 'studio.preset.measured',
  default: 'studio.preset.default',
  langZhEn: 'studio.preset.langZhEn',
  langEnOnly: 'studio.preset.langEnOnly',
  imageToolOnly: 'studio.preset.imageToolOnly',
  // 算力来源门控：当前 provider 跑不了的模型置灰 + 「仅 Colab」角标与原因提示。
  providerOnly: 'studio.preset.providerOnly',
  providerBlocked: 'studio.preset.providerBlocked',
  gated: 'studio.preset.gated',
  gatedHint: 'studio.preset.gatedHint',
  footer: 'studio.preset.footer',
  steps: 'studio.preset.stepsUnit',
  dualGpu: 'studio.preset.dualGpu',
}

/** 算力来源展示名（无效 id 由 providerNameKeyOf 回退到契约默认来源）。 */
function providerText(t, provider) {
  return t(providerNameKeyOf(provider))
}

function shortOf(preset) {
  return preset.short || preset.label || preset.id
}

function nameOf(preset) {
  const short = shortOf(preset)
  const family = preset.family || ''
  return family && !short.toLowerCase().includes(family.toLowerCase()) ? `${family} ${short}` : short
}

/** 模型版本与数值精度分开展示，标签不再重复拼接完整变体名。 */
function pickerVariantsOf(preset, provider) {
  if (provider === 'local-gpu' && !preset?.cloud) {
    return localGpuAssetsForPreset(preset.id).map((asset) => ({
      ...asset,
      ...precisionOptionsOf(preset).find((option) => option.id === asset.variantId),
      id: asset.variantId || 'full',
      variantId: asset.variantId || 'full',
    }))
  }
  return []
}

function precisionTextOf(option, isEn) {
  if (!option) return ''
  return String(option.precision || variantLabelOf(option, isEn))
    .replace(/^GGUF\s+/i, '')
    .replace(/_(?:0|K(?:_M)?)$/i, '')
}

function hasVersionChoices(options) {
  return options.some((option) => option.mode === 'fast') && options.some((option) => option.mode === 'quality')
}

function precisionChoicesOf(preset, provider, variantId) {
  const options = pickerVariantsOf(preset, provider)
  if (!hasVersionChoices(options)) return options
  const mode = options.find((item) => item.id === variantId)?.mode || activeQualityModeOf(preset, variantId)
  return options.filter((item) => item.mode === mode)
}

function variantSummaryOf(t, preset, id, provider, isEn) {
  const options = precisionChoicesOf(preset, provider, id)
  if (options.length < 2) return ''
  const localDefault = provider === 'local-gpu' && ['', 'full', 'auto'].includes(id)
  const option = localDefault ? options.find((item) => item.id === 'local-q4') || options[0] : options.find((item) => item.id === id)
  const precision = id === 'auto' && !localDefault ? t('studio.precisionAuto') : precisionTextOf(option, isEn)
  return precision
}

function descriptionOf(preset, isEn, t) {
  const summaryKey = `studio.preset.summary.${preset.id}`
  const summary = t(summaryKey)
  if (summary && summary !== summaryKey) return summary
  const value = preset.description
  if (!value) return ''
  if (typeof value === 'string') return value
  return value[isEn ? 'en' : 'zh'] || value.zh || value.en || ''
}

function etaOf(t, preset, variantId = '', provider = '') {
  const seconds = generationSecondsOf(preset, variantId, provider)
  return seconds !== null ? `~${formatSeconds(t, seconds)}`
    : activeQualityModeOf(preset, variantId) === 'quality' ? t('studio.qualityMode.timeUnknown') : ''
}

function posterOf(preset) {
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
  return ''
}

function isFastPreset(preset) {
  if (!preset) return false
  if (preset.tier === 'fast') return true
  const steps = Number(preset.steps)
  return Number.isFinite(steps) && steps > 0 && steps <= 8
}

function formatDownloadSize(bytes) {
  const value = Number(bytes)
  if (!Number.isFinite(value) || value <= 0) return ''
  return `${(value / 1024 ** 3).toFixed(1)} GB`
}

function neededProviderOf(preset) {
  const restricted = presetProviderRestrictionOf(preset)
  if (restricted) return restricted
  const list = presetProvidersOf(preset)
  if (list.includes('colab')) return 'colab'
  return list[0] || 'colab'
}

/** 多来源模型在置灰提示里列出全部可选来源，避免把「Colab / SaladCloud」误写成仅 Colab。 */
function neededProvidersTextOf(t, preset) {
  const list = presetProvidersOf(preset).filter((id) => id !== 'local-gpu')
  if (list.length === 0) return providerText(t, neededProviderOf(preset))
  return list.map((id) => providerText(t, id)).filter(Boolean).join(' / ')
}

function isPresetAllowedOnProvider(preset, provider, localGpu) {
  if (!preset) return false
  if (provider === 'local-gpu') {
    return runConditionsOf({ provider, preset, localGpu, operation: 'start' }).supported
      || presetAvailableForProvider(preset, provider)
  }
  return presetAvailableForProvider(preset, provider)
}

function presetSupportsCanvasEdit(preset) {
  return Boolean(
    preset && (
      preset.supportsImg2Img === true
      || preset.supportsInpaint === true
      || preset.supportsReference === true
      || preset.supportsOutpaint === true
    ),
  )
}

function isBlockedByActiveEdit(preset, requiresImageEdit) {
  return Boolean(requiresImageEdit && preset && preset.mediaType !== 'video' && !presetSupportsCanvasEdit(preset))
}

function buildFilterTabs(t, list, configuredCloudSet = null) {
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
  const fastCount = list.filter((item) => isFastPreset(item)).length
  const qualityCount = list.length - fastCount
  if (fastCount > 0 && qualityCount > 0) {
    return [
      { id: 'all', label: t('studio.preset.tab.all'), kind: 'all', count: list.length },
      { id: 'tier:fast', label: t('studio.preset.tab.fast'), kind: 'tier', value: 'fast', count: fastCount },
      { id: 'tier:quality', label: t('studio.preset.tab.quality'), kind: 'tier', value: 'quality', count: qualityCount },
    ]
  }
  return []
}

function buildModalityFilters(t, list) {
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

function matchesTab(preset, tab) {
  if (!tab || tab.kind === 'all') return true
  if (tab.kind === 'category') return presetCategoryOf(preset) === tab.value
  if (tab.kind === 'local') return !preset?.cloud
  if (tab.kind === 'vendor') return preset?.cloud?.vendor === tab.value
  if (tab.kind === 'tier') return tab.value === 'fast' ? isFastPreset(preset) : !isFastPreset(preset)
  return true
}

function specOf(t, preset) {
  const parts = []
  // 视频模型（M4.1）：展示时长 / 分辨率与单条估价，不展示「固定步数」这类图像参数。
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

function autoSwitchTargetOf(preset, currentProvider, configuredSet, session, isCloudKeyMissingFn, localGpu = null, hardware = null) {
  const keys = preset?.cloud?.vendor && isCloudKeyMissingFn(preset) ? [] : undefined
  return autoSwitchProviderOf(preset, { provider: currentProvider, configuredProviders: [...configuredSet], session, localGpu,
    imageApi: keys ? { apiKeysConfigured: keys } : undefined })
}

export function ModelCardPicker(props) {
  const {
    t,
    isEn,
    presets,
    value,
    defaultPreset,
    provider = '',
    configuredProviders = null,
    session = null,
    imageApi = null,
    localGpu = null,
    hardware = null,
    requiresImageEdit = false,
    onChange,
    onOpenSettings = null,
    onSwitchProvider = null,
    onLocalGpuChanged = null,
    onCatalogChanged = null,
    requestedPresetId = '',
    requestedVariantId,
    variantId = '',
    open,
    onOpenChange,
  } = props
  const list = Array.isArray(presets) ? presets : []
  const [selectedLocalVariants, setSelectedLocalVariants] = React.useState({})
  const localVariantOf = (item) => {
    if (!item?.id) return ''
    const candidate = selectedLocalVariants[item.id]
      ?? (item.id === requestedPresetId ? requestedVariantId : undefined)
      ?? (item.id === value ? variantId : '')
    const options = precisionChoicesOf(item, provider, candidate)
    if (options.some((option) => option.id === candidate)) return candidate
    if (provider !== 'local-gpu') {
      return activeQualityModeOf(item, candidate) === 'quality'
        ? precisionOptionsOf(item).find((option) => option.mode === 'quality' && option.precisionTier === 'full')?.id || 'full'
        : precisionOptionsOf(item).length > 0 ? 'full' : ''
    }
    // 当前表单的自动 / full 别名在本机解析为 Q4；不能按下载状态偷偷换成 Q8 或 Base。
    if (item.id === value && ['', 'auto', 'full'].includes(candidate) && options.some((option) => option.id === 'local-q4')) return 'local-q4'
    return options.find((option) => localGpuModelStateOf(item.id, localGpu, option.id).downloaded)?.id
      || options[0]?.id || ''
  }
  const modelStateOf = (item, overrideVariant) => runConditionsOf({
    provider: 'local-gpu',
    preset: item,
    variantId: overrideVariant !== undefined ? overrideVariant : localVariantOf(item),
    localGpu,
    operation: 'start',
  })
  const active = list.find((preset) => preset.id === value) || list[0] || null
  const configuredCloudSet = React.useMemo(() => {
    if (!imageApi || !Array.isArray(imageApi.apiKeysConfigured)) return null
    return new Set(imageApi.apiKeysConfigured)
  }, [imageApi])
  const tabs = React.useMemo(() => buildFilterTabs(t, list, configuredCloudSet), [t, list, configuredCloudSet])
  const modalityFilters = React.useMemo(() => buildModalityFilters(t, list), [t, list])
  const [activeTabId, setActiveTabId] = React.useState('all')
  const [activeModality, setActiveModality] = React.useState('all')
  const [noticePreset, setNoticePreset] = React.useState(null)
  const [unavailableExpanded, setUnavailableExpanded] = React.useState(true)
  const [hoveredPresetId, setHoveredPresetId] = React.useState(null)
  const [detailsOpen, setDetailsOpen] = React.useState(false)
  const [catalogRefreshing, setCatalogRefreshing] = React.useState(false)
  const [catalogRefreshError, setCatalogRefreshError] = React.useState(false)
  const catalogBusyRef = React.useRef(false)
  async function refreshCatalog() {
    if (catalogBusyRef.current) return
    catalogBusyRef.current = true
    setCatalogRefreshing(true)
    setCatalogRefreshError(false)
    try {
      const result = await refreshImageModels()
      const states = result.data?.presets?.filter((item) => item.cloud?.vendor === 'siliconflow') || []
      setCatalogRefreshError(!result.ok || states.length === 0 || states.some((item) => item.cloud.availability?.status === 'unknown'))
      if (result.ok) await onCatalogChanged?.()
    } catch {
      setCatalogRefreshError(true)
    } finally {
      catalogBusyRef.current = false
      setCatalogRefreshing(false)
    }
  }
  const [previewDimId, setPreviewDimId] = React.useState(() => SAMPLE_DIMS[0]?.id || '')
  const [previewViewMode, setPreviewViewMode] = React.useState('detail')
  const pendingLocalSelectRef = React.useRef(null)
  const handleSetupReady = React.useCallback(async () => {
    try { await onLocalGpuChanged?.() } catch {}
    const pending = pendingLocalSelectRef.current
    pendingLocalSelectRef.current = null
    if (pending?.preset && onChange) {
      onChange(pending.preset, pending.variantId ? { variantId: pending.variantId } : undefined)
      onOpenChange(false)
    }
  }, [onLocalGpuChanged, onChange, onOpenChange])
  const gpuSetup = useLocalGpuSetup({ onReady: handleSetupReady })
  const rawSetupKey = typeof gpuSetup.setup?.presetId === 'string' && gpuSetup.setup.presetId.trim()
    ? gpuSetup.setup.presetId.trim()
    : (typeof gpuSetup.busyKey === 'string' ? gpuSetup.busyKey.trim() : '')
  const [setupPresetId, setupVariantPart = ''] = rawSetupKey ? rawSetupKey.split('::') : ['', '']
  const setupVariantId = setupVariantPart || (setupPresetId === 'flux2-klein-4b' ? 'local-q4' : '')
  const localDownload = gpuSetup.setup && setupPresetId && (
    ['probing', 'checking', 'downloading', 'saving'].includes(gpuSetup.setup.phase)
    || gpuSetup.cancelling
    || gpuSetup.setup.phase === 'error'
  )
    ? {
        ...gpuSetup.setup,
        phase: gpuSetup.cancelling ? 'cancelling' : gpuSetup.setup.phase,
        presetId: setupPresetId,
        variantId: setupVariantId,
      }
    : null
  const hoverTimerRef = React.useRef(null)
  const activeTab = tabs.find((tab) => tab.id === activeTabId) || tabs[0] || null
  const visibleList = React.useMemo(
    () => list.filter((preset) => {
      if (activeTab && !matchesTab(preset, activeTab)) return false
      if (activeModality !== 'all' && presetCategoryOf(preset) !== activeModality) return false
      return true
    }),
    [list, activeTab, activeModality],
  )
  const configuredProviderSet = React.useMemo(() => {
    const set = new Set(Array.isArray(configuredProviders) ? configuredProviders : [])
    if (provider) set.add(provider)
    return set
  }, [configuredProviders, provider])
  const [isOpening, setIsOpening] = React.useState(false)
  const menuPresence = usePresence(open, 150)
  const rootRef = React.useRef(null)
  const triggerRef = React.useRef(null)
  const listRef = React.useRef(null)
  const wasOpenRef = React.useRef(false)
  const openingTimerRef = React.useRef(null)

  const cancelHoverSwitch = React.useCallback(() => {
    if (hoverTimerRef.current) {
      globalThis.clearTimeout(hoverTimerRef.current)
      hoverTimerRef.current = null
    }
  }, [])

  const scheduleHoverPreset = React.useCallback(
    (presetId, immediate = false) => {
      cancelHoverSwitch()
      if (immediate) {
        setHoveredPresetId(presetId)
        return
      }
      hoverTimerRef.current = globalThis.setTimeout(() => {
        hoverTimerRef.current = null
        setHoveredPresetId(presetId)
      }, 85)
    },
    [cancelHoverSwitch],
  )

  React.useEffect(() => {
    if (!open) {
      cancelHoverSwitch()
      setIsOpening(false)
      wasOpenRef.current = false
      if (openingTimerRef.current) {
        globalThis.clearTimeout(openingTimerRef.current)
        openingTimerRef.current = null
      }
    }
    return cancelHoverSwitch
  }, [open, cancelHoverSwitch])

  React.useEffect(() => {
    if (!menuPresence.mounted) {
      setHoveredPresetId(null)
      setNoticePreset(null)
      setDetailsOpen(false)
      setUnavailableExpanded(true)
    }
  }, [menuPresence.mounted])

  React.useEffect(() => {
    if (open && requestedPresetId) {
      setNoticePreset(list.find((item) => item.id === requestedPresetId) || null)
      if (requestedVariantId !== undefined) {
        setSelectedLocalVariants((previous) => ({ ...previous, [requestedPresetId]: requestedVariantId }))
      }
    }
  }, [open, requestedPresetId, requestedVariantId])

  React.useEffect(() => {
    if (!open) setSelectedLocalVariants((previous) => Object.keys(previous).length ? {} : previous)
  }, [open, value, variantId])

  React.useEffect(() => {
    pendingLocalSelectRef.current = null
    setSelectedLocalVariants({})
  }, [provider])

  React.useEffect(() => {
    if (activeTabId !== 'all' && !tabs.some((tab) => tab.id === activeTabId)) {
      setActiveTabId('all')
    }
  }, [activeTabId, tabs])

  React.useEffect(() => {
    if (activeModality !== 'all' && !modalityFilters.some((item) => item.id === activeModality)) {
      setActiveModality('all')
    }
  }, [activeModality, modalityFilters])

  // 仅在菜单首次打开时切换默认分类 Tab、播放入场动画并定位焦点到当前选中项；切 Tab 时不再重置焦点或重播动画。
  React.useEffect(() => {
    if (!open || !menuPresence.mounted || wasOpenRef.current) return undefined
    wasOpenRef.current = true
    const defaultTab = defaultModelTabIdOf(tabs, { provider, active, imageApi })
    setActiveTabId(defaultTab)
    setActiveModality('all')
    setIsOpening(true)
    if (openingTimerRef.current) globalThis.clearTimeout(openingTimerRef.current)
    openingTimerRef.current = globalThis.setTimeout(() => {
      setIsOpening(false)
      openingTimerRef.current = null
    }, 310)
    const focusTimer = globalThis.setTimeout(() => {
      if (!listRef.current) return
      const options = listRef.current.querySelectorAll('[role="option"]')
      if (options.length === 0) return
      // 本机列表会按已就绪 / 待下载重排，不能用原目录的下标定位。
      const target = Array.from(options).find((option) => option.getAttribute('data-preset-id') === value) || options[0]
      if (typeof target.focus === 'function') target.focus({ preventScroll: true })
      if (typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'nearest' })
    }, 0)
    return () => globalThis.clearTimeout(focusTimer)
  }, [open, menuPresence.mounted])

  // 点击外部或 Esc 关闭；Tab 可访问参数详情，焦点离开弹层时关闭。
  React.useEffect(() => {
    if (!open) return undefined
    function onKeyDown(event) {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onOpenChange(false)
        if (triggerRef.current) triggerRef.current.focus({ preventScroll: true })
      }
    }
    function onPointerDown(event) {
      if (rootRef.current && !rootRef.current.contains(event.target)) onOpenChange(false)
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('pointerdown', onPointerDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('pointerdown', onPointerDown)
    }
  }, [open, onOpenChange])

  function isCloudKeyMissing(preset) {
    const vendor = preset?.cloud?.vendor
    return Boolean(vendor && configuredCloudSet && !configuredCloudSet.has(vendor))
  }

  function blockedHintOf(target) {
    if (!target) return ''
    if (target.cloud?.availability?.status === 'unavailable') return t('studio.preset.catalog.unavailableHint')
    const modelName = shortOf(target)
    if (isBlockedByActiveEdit(target, requiresImageEdit)) {
      return formatText(t('studio.preset.needEditModel'), { model: modelName })
    }
    if (target.cloud?.vendor) {
      const vendorName = t(`studio.settings.cloudApi.vendorName.${target.cloud.vendor}`)
      if (isCloudKeyMissing(target)) {
        return formatText(t('studio.preset.needVendorKey'), { model: modelName, vendor: vendorName })
      }
      return formatText(t('studio.preset.needCloudSwitch'), { model: modelName, vendor: vendorName })
    }
    const localFit = provider === 'local-gpu' && hardware?.evaluation
      ? evaluatePresetLocalFit(target, hardware.evaluation, localGpu)
      : null
    if (provider === 'local-gpu' && !target.cloud?.vendor) {
      if (localDownload && localDownload.presetId && localDownload.presetId !== target.id) {
        const activeTarget = list.find((item) => item.id === localDownload.presetId)
        return formatText(t('studio.preset.localDownloadBusy'), {
          model: activeTarget ? shortOf(activeTarget) : localDownload.presetId,
        })
      }
      const asset = localGpuAssetOf(target.id, localVariantOf(target))
      const modelState = modelStateOf(target)
      const neededBytes = localGpuNeededBytesOf(asset, localGpu)
      if (!modelState.supported) return asset?.reason || t('studio.preset.localUnavailable')
      if (localFit?.verdict === 'unsupported') return t('studio.preset.localVramShort')
      if (!modelState.downloaded) {
        return formatText(t('studio.preset.localNeedDownload'), {
          model: modelName,
          size: formatDownloadSize(neededBytes || asset.bytes),
        })
      }
    }
    if (provider === 'local-gpu' && !isPresetAllowedOnProvider(target, 'local-gpu', localGpu) && localFit?.verdict !== 'unsupported') {
      const vram = hardware?.evaluation?.profile?.vramGb ?? '—'
      return formatText(t('studio.preset.localNeedSetup'), { model: modelName, vram })
    }
    const needed = neededProviderOf(target)
    if (needed === 'local-gpu') {
      return formatText(t('studio.preset.needLocalGpuSwitch'), { model: modelName })
    }
    if (needed === 'colab') {
      return formatText(t('studio.preset.needColabSwitch'), { model: modelName })
    }
    if (needed === 'private-worker') {
      return formatText(t('studio.preset.needWorkerSwitch'), { model: modelName })
    }
    return formatText(t('studio.preset.needProviderSwitch'), {
      model: modelName,
      provider: providerText(t, needed),
    })
  }

  async function startLocalDownload(preset, explicitVariantId = null) {
    if (!preset || gpuSetup.active) return
    const downloadVariantId = explicitVariantId !== null ? explicitVariantId : localVariantOf(preset)
    const paramVariantId = downloadVariantId && downloadVariantId !== 'local-q4' ? downloadVariantId : ''
    const asset = localGpuAssetOf(preset.id, downloadVariantId)
    if (!asset?.available) return
    setNoticePreset(null)
    pendingLocalSelectRef.current = { preset, variantId: downloadVariantId }
    const neededBytes = localGpuNeededBytesOf(asset, localGpu)
    const initialTotalBytes = (neededBytes || asset.bytes) + (!localGpu?.engineReady && Number.isFinite(Number(localGpu?.engineBytes)) ? Number(localGpu.engineBytes) : 0)
    const started = await gpuSetup.start(preset.id, paramVariantId, {
      presetId: paramVariantId ? `${preset.id}::${paramVariantId}` : preset.id,
      phase: 'checking',
      downloadedBytes: 0,
      totalBytes: initialTotalBytes,
      message: '',
    })
    if (started?.ok && started.setup?.phase === 'ready' && pendingLocalSelectRef.current) {
      const pending = pendingLocalSelectRef.current
      pendingLocalSelectRef.current = null
      try { await onLocalGpuChanged?.() } catch {}
      if (pending?.preset && onChange) {
        onChange(pending.preset, pending.variantId ? { variantId: pending.variantId } : undefined)
        onOpenChange(false)
      }
    }
  }

  async function cancelLocalDownload() {
    if (!localDownload || localDownload.phase === 'cancelling') return
    pendingLocalSelectRef.current = null
    const paramVariantId = localDownload.variantId && localDownload.variantId !== 'local-q4' ? localDownload.variantId : ''
    await gpuSetup.cancel(localDownload.presetId, paramVariantId)
  }

  function retryLocalDownload(preset, explicitVariantId = null) {
    void startLocalDownload(preset, explicitVariantId)
  }

  function choose(preset, explicitVariantId = null) {
    // 专用局部重绘权重只服务舞台图片工具：主表单选择器不给选（Lead 决策 D3）。
    if (!preset || preset.inpaintOnly === true) return
    if (preset.cloud?.availability?.status === 'unavailable') {
      setNoticePreset(preset)
      return
    }
    const chosenVariantId = explicitVariantId !== null ? explicitVariantId : localVariantOf(preset)
    if (localDownload?.presetId === preset.id && localDownload.variantId === chosenVariantId && localDownload.phase === 'error') {
      retryLocalDownload(preset, chosenVariantId)
      return
    }
    const asset = localGpuAssetOf(preset.id, chosenVariantId)
    const localFit = provider === 'local-gpu' && hardware?.evaluation
      ? evaluatePresetLocalFit(preset, hardware.evaluation, localGpu)
      : null
    if (provider === 'local-gpu' && !preset.cloud?.vendor && preset.id !== 'flux2-klein-4b' && localFit?.verdict === 'unsupported') {
      setNoticePreset(preset)
      return
    }
    const modelState = modelStateOf(preset, chosenVariantId)
    if (provider === 'local-gpu' && !preset.cloud?.vendor && !modelState.supported) {
      setNoticePreset(preset)
      return
    }
    if (provider === 'local-gpu' && !preset.cloud?.vendor && asset?.available && localFit?.verdict !== 'unsupported' && !modelState.downloaded) {
      setNoticePreset(preset)
      return
    }
    if (isBlockedByActiveEdit(preset, requiresImageEdit)) {
      setNoticePreset(preset)
      return
    }
    const autoSwitchTo = autoSwitchTargetOf(preset, provider, configuredProviderSet, session, isCloudKeyMissing, localGpu, hardware)
    const blockedByProvider = !isPresetAllowedOnProvider(preset, provider, localGpu) && !autoSwitchTo
    const missingKey = isCloudKeyMissing(preset)
    if (blockedByProvider || missingKey) {
      setNoticePreset(preset)
      return
    }
    setNoticePreset(null)
    pendingLocalSelectRef.current = null
    const changeMeta = {
      ...(autoSwitchTo ? { switchToProvider: autoSwitchTo } : {}),
      ...(chosenVariantId ? { variantId: chosenVariantId } : {}),
    }
    if (onChange) onChange(preset, Object.keys(changeMeta).length ? changeMeta : undefined)
    onOpenChange(false)
    if (triggerRef.current) triggerRef.current.focus({ preventScroll: true })
  }

  function noticeTextOf(target) {
    return blockedHintOf(target)
  }

  function onListKeyDown(event) {
    if (event.target?.closest?.('button')) return
    if (!listRef.current) return
    const options = Array.prototype.slice
      .call(listRef.current.querySelectorAll('[role="option"]'))
      // 禁用项与默认折叠收起的其它算力模型不可聚焦：方向键只在当前可见可选模型间循环。
      .filter((option) => {
        if (option.disabled === true || option.getAttribute('aria-disabled') === 'true') return false
        const details = typeof option.closest === 'function' ? option.closest('details') : null
        return !details || details.open === true
      })
    if (options.length === 0) return
    const current = options.indexOf(document.activeElement)
    let next = null
    if (event.key === 'ArrowDown') next = options[(current + 1) % options.length]
    else if (event.key === 'ArrowUp') next = options[(current - 1 + options.length) % options.length]
    else if (event.key === 'Home') next = options[0]
    else if (event.key === 'End') next = options[options.length - 1]
    if (!next) return
    event.preventDefault()
    next.focus({ preventScroll: true })
    if (typeof next.scrollIntoView === 'function') next.scrollIntoView({ block: 'nearest' })
  }

  if (!active) {
    return (
      <span className="ofs-model is-empty" aria-hidden="true">
        <Icon name="sliders" size={14} />
        <span className="ofs-model-now">—</span>
      </span>
    )
  }

  const summaryVariantId = variantId || localVariantOf(active)
  const variantSummary = variantSummaryOf(t, active, summaryVariantId, provider, isEn)
  const eta = etaOf(t, active, summaryVariantId, provider)
  const poster = posterOf(active)
  const activeName = nameOf(active)
  // 触发器宽度按当前模型目录里最长的“模型名 / 耗时”预留；隐藏候选只参与
  // grid 轨道测量，不进入读屏与可见文本，切换模型时整个胶囊宽度保持不变。
  const nameCandidates = [...new Set(list.map(nameOf).filter(Boolean))]
  const etaCandidates = [...new Set(list.map((preset) => etaOf(t, preset)).filter(Boolean))]
  const previewPreset = hoveredPresetId
    ? visibleList.find((preset) => preset.id === hoveredPresetId) || null
    : null
  const previewSamples = previewPreset ? MODEL_SAMPLES[previewPreset.id] || null : null
  const detailPreset = noticePreset || previewPreset || active
  const detailVariantId = detailPreset.id === active.id && !open ? summaryVariantId : localVariantOf(detailPreset)

  return (
    <div
      className="ofs-model-wrap"
      ref={rootRef}
      onBlur={(event) => {
        if (open && !event.currentTarget.contains(event.relatedTarget)) onOpenChange(false)
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className="ofs-model"
        aria-haspopup="listbox"
        aria-expanded={open ? 'true' : 'false'}
        aria-controls={MENU_ID}
        aria-label={[t('studio.preset'), activeName, variantSummary].filter(Boolean).join(' · ')}
        title={[activeName, variantSummary].filter(Boolean).join(' · ')}
        onClick={() => onOpenChange(!open)}
        onKeyDown={(event) => {
          if (!open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            event.preventDefault()
            onOpenChange(true)
          }
        }}
      >
        {poster ? (
          <span
            key={active.id}
            className="ofs-model-thumb"
            style={{ backgroundImage: `url(${poster})` }}
            aria-hidden="true"
          />
        ) : (
          <span className="ofs-model-thumb is-fallback" aria-hidden="true">
            {(active.family || active.id || 'M').slice(0, 1)}
          </span>
        )}
        <span className="ofs-model-selection">
        <span className="ofs-model-name ofs-width-stack">
          {nameCandidates.map((name) => (
            <span
              key={name}
              className="ofs-width-stack-ghost"
              aria-hidden="true"
              data-measure-only="true"
            >
              {name}
            </span>
          ))}
          <span key={`name:${active.id}`} className="ofs-model-now ofs-width-stack-value" title={activeName}>
            {activeName}
          </span>
        </span>
        {variantSummary ? <span className="ofs-model-selected-variant">{variantSummary}</span> : null}
        </span>
        {!variantSummary && etaCandidates.length > 0 ? (
          <span className="ofs-model-metric ofs-width-stack">
            {etaCandidates.map((value) => (
              <span
                key={value}
                className="ofs-model-metric-value ofs-width-stack-ghost"
                aria-hidden="true"
                data-measure-only="true"
              >
                <span className="ofs-model-div" aria-hidden="true" />
                <span className="ofs-model-eta">{value}</span>
              </span>
            ))}
            {eta ? (
              <span key={`eta:${active.id}`} className="ofs-model-metric-value">
                <span className="ofs-model-div" aria-hidden="true" />
                <span className="ofs-model-eta">{eta}</span>
              </span>
            ) : null}
          </span>
        ) : null}
        <Icon name="chevronDown" size={13} className="ofs-model-caret" />
      </button>

      {localDownload || menuPresence.mounted ? (
      <div className="ofs-model-popovers">
      {localDownload ? (
        <div className="ofs-model-download-status" role="status">
          <span className="ofs-model-notice-text">
            {nameOf(list.find((item) => item.id === localDownload.presetId) || { id: localDownload.presetId })}
            {' · '}
            {localDownload.phase === 'error'
              ? localDownload.message || t('studio.preset.localDownloadFailed')
              : localDownload.phase === 'cancelling'
                ? t('studio.preset.localCancelling')
                : formatText(t('studio.preset.fit.localDownloading'), { pct: localDownload.totalBytes > 0 ? Math.min(100, Math.round(100 * localDownload.downloadedBytes / localDownload.totalBytes)) : 0 })}
          </span>
          <button type="button" className="ofs-model-download" disabled={localDownload.phase === 'cancelling'} onClick={() => void cancelLocalDownload()}>
            {t('studio.preset.fit.localCancel')}
          </button>
          {localDownload.phase === 'error' ? (
            <button type="button" className="ofs-model-download" onClick={() => retryLocalDownload(list.find((item) => item.id === localDownload.presetId), localDownload.variantId)}>
              {t('studio.preset.fit.localRetry')}
            </button>
          ) : null}
        </div>
      ) : null}
      {menuPresence.mounted ? (
        <div
          className={isOpening ? 'ofs-model-menu is-opening' : 'ofs-model-menu'}
          id={MENU_ID}
          data-exiting={menuPresence.exiting ? 'true' : undefined}
        >
          <div className="ofs-model-head">
            <span>{t(LABELS.menuTitle)}</span>
            <span>{t(LABELS.measured)}</span>
          </div>
          {list.some((item) => item.cloud?.vendor === 'siliconflow') && configuredCloudSet?.has('siliconflow') ? (
            <div className="ofs-model-catalog">
              <span role="status">{t(catalogRefreshError ? 'studio.preset.catalog.refreshFailed'
                : 'studio.preset.catalog.curated')}</span>
              <button type="button" className="ofs-model-catalog-refresh" aria-disabled={catalogRefreshing || undefined}
                onClick={() => void refreshCatalog()}>
                {t(catalogRefreshing ? 'studio.preset.catalog.refreshing' : 'studio.preset.catalog.refresh')}
              </button>
            </div>
          ) : null}
          {tabs.length > 1 ? (
            <div className="ofs-model-tabs" role="tablist" aria-label={t(LABELS.menuTitle)}>
              {tabs.map((tab) => {
                const isSelected = activeTab && activeTab.id === tab.id
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={isSelected ? 'true' : 'false'}
                    className={`ofs-model-tab${isSelected ? ' is-on' : ''}`}
                    onClick={() => {
                      setIsOpening(false)
                      setActiveTabId(tab.id)
                    }}
                  >
                    <span>{tab.label}</span>
                  </button>
                )
              })}
            </div>
          ) : null}
          {modalityFilters.length > 1 ? (
            <div className="ofs-model-filters" role="group" aria-label={t('studio.preset.modalityLabel')}>
              {modalityFilters.map((filter) => {
                const isSelected = activeModality === filter.id
                return (
                  <button
                    key={filter.id}
                    type="button"
                    aria-pressed={isSelected ? 'true' : 'false'}
                    className={`ofs-model-filter${isSelected ? ' is-on' : ''}`}
                    onClick={() => {
                      setIsOpening(false)
                      setActiveModality(filter.id)
                    }}
                  >
                    <span>{filter.label}</span>
                  </button>
                )
              })}
            </div>
          ) : null}
          <div className="ofs-model-list" role="listbox" aria-label={t(LABELS.menuTitle)} ref={listRef} onKeyDown={onListKeyDown}>
            {visibleList.length === 0 ? (
              <div className="ofs-model-empty">{t('studio.preset.emptyTab')}</div>
            ) : (() => {
              const localContext = provider === 'local-gpu'
              const groupedLocal = localContext && (!activeTab || activeTab.kind === 'local' || activeTab.kind === 'all') && visibleList.every((item) => !item?.cloud)
              const renderPresetOption = (preset, index) => {
                const selected = preset.id === active.id
                const image = posterOf(preset)
                const isDefault = preset.id === defaultPreset
                const imageToolOnly = preset.inpaintOnly === true
                const restrictedProvider = presetProviderRestrictionOf(preset)
                const autoSwitchTo = autoSwitchTargetOf(preset, provider, configuredProviderSet, session, isCloudKeyMissing, localGpu, hardware)
                const allowedOnCurrent = isPresetAllowedOnProvider(preset, provider, localGpu)
                const providerBlocked = !allowedOnCurrent && !autoSwitchTo
                const cloudVendorId = preset.cloud?.vendor || ''
                const missingKey = isCloudKeyMissing(preset)
                const editBlocked = isBlockedByActiveEdit(preset, requiresImageEdit)
                const localFit = localContext && !cloudVendorId ? evaluatePresetLocalFit(preset, hardware?.evaluation, localGpu) : null
                const targetLocalVariant = localContext && !cloudVendorId ? localVariantOf(preset) : ''
                const variantChoices = precisionChoicesOf(preset, provider, localVariantOf(preset))
                const localAsset = localContext && !cloudVendorId ? localGpuAssetOf(preset.id, targetLocalVariant) : null
                const localNeededBytes = localAsset ? localGpuNeededBytesOf(localAsset, localGpu) : 0
                const modelState = modelStateOf(preset, targetLocalVariant)
                const localUnsupported = Boolean(localFit && localFit.verdict === 'unsupported')
                const localUnavailable = localContext && !cloudVendorId && !modelState.supported
                const localDownloading = localDownload?.presetId === preset.id
                  && (!targetLocalVariant || !localDownload?.variantId || localDownload.variantId === targetLocalVariant)
                const localDownloadFailed = localDownloading && localDownload.phase === 'error'
                const localDownloadPercent = localDownloading && localDownload.totalBytes > 0
                  ? Math.min(100, Math.round(100 * localDownload.downloadedBytes / localDownload.totalBytes))
                  : 0
                const catalogState = preset.cloud?.availability
                const catalogUnavailable = catalogState?.status === 'unavailable'
                const unavailable = providerBlocked || missingKey || localUnavailable || editBlocked || catalogUnavailable
                const localToneClass = !localUnavailable && localFit
                  ? (localUnsupported ? ' is-local-unsupported' : localFit.verdict === 'tight' ? ' is-local-tight' : ' is-local-ready')
                  : ''
                const gated = preset.gated === true && !(localContext && localAsset?.gated === false)
                const nonCommercial = /non[\s-]*commercial|qwen research license/i.test(preset.license || '')
                const localBlockedTitle = localUnavailable
                  ? (localAsset?.reason || t('studio.preset.localUnavailable'))
                  : localUnsupported
                    ? t('studio.preset.localVramShort')
                    : ''
                const blockedTitle = (catalogUnavailable ? t('studio.preset.catalog.unavailableHint') : '') || localBlockedTitle || (editBlocked
                  ? formatText(t('studio.preset.needEditModel'), { model: shortOf(preset) })
                  : unavailable
                    ? (cloudVendorId && missingKey
                        ? formatText(t('studio.preset.needVendorKey'), {
                            model: shortOf(preset),
                            vendor: t(`studio.settings.cloudApi.vendorName.${cloudVendorId}`),
                          })
                        : provider === 'local-gpu' && !allowedOnCurrent && !localUnsupported
                          ? formatText(t('studio.preset.localNeedSetup'), {
                              model: shortOf(preset),
                              vram: hardware?.evaluation?.profile?.vramGb ?? '—',
                            })
                          : formatText(t(LABELS.providerBlocked), {
                              provider: providerText(t, provider),
                              needed: cloudVendorId ? providerText(t, 'cloud-api') : neededProvidersTextOf(t, preset),
                            }))
                    : autoSwitchTo
                      ? formatText(t('studio.preset.autoSwitchHint'), { provider: providerText(t, autoSwitchTo) })
                      : localFit && localFit.reason
                        ? localFit.reason
                        : gated
                          ? t(LABELS.gatedHint)
                          : undefined)
                const selectedVariant = localContext ? targetLocalVariant : selected ? variantId : ''
                const optionEta = localContext && localFit?.estSeconds && activeQualityModeOf(preset, selectedVariant) !== 'quality'
                  ? `~${formatSeconds(t, localFit.estSeconds)}`
                  : etaOf(t, preset, selectedVariant, localContext ? 'local-gpu' : provider)
                const description = descriptionOf(preset, isEn, t)
                const showVendor = cloudVendorId && activeTab?.value !== cloudVendorId
                const cost = Number(preset.cloud?.[preset.mediaType === 'video' ? 'estCostPerVideo' : 'estCostPerImage'])
                return (
                  <div
                    key={preset.id}
                    role="option"
                    tabIndex={imageToolOnly || unavailable || localUnsupported ? -1 : 0}
                    aria-selected={selected ? 'true' : 'false'}
                    aria-disabled={imageToolOnly || unavailable || localUnsupported ? 'true' : undefined}
                    className={`ofs-model-option${selected ? ' is-on' : ''}${imageToolOnly ? ' is-tool-only' : ''}${unavailable || localUnsupported ? ' is-provider-gated' : ''}${localToneClass}`}
                    style={{ '--ofs-stagger': `${Math.min(index, 5) * 24}ms` }}
                    data-preset-id={preset.id}
                    title={imageToolOnly ? t(LABELS.imageToolOnly) : blockedTitle || description || nameOf(preset)}
                    onMouseEnter={() => scheduleHoverPreset(preset.id, !hoveredPresetId)}
                    onFocus={() => scheduleHoverPreset(preset.id, true)}
                    onClick={() => choose(preset)}
                    onKeyDown={(event) => {
                      if (event.target !== event.currentTarget) return
                      if (event.key !== 'Enter' && event.key !== ' ') return
                      event.preventDefault()
                      choose(preset)
                    }}
                  >
                    <span className="ofs-model-poster" aria-hidden="true">
                      {image ? (
                        <img src={image} alt="" width="56" height="56" draggable="false" />
                      ) : (
                        <span className="ofs-model-poster-fallback">{(preset.family || preset.id || 'M').slice(0, 1)}</span>
                      )}
                    </span>
                    <span className="ofs-model-copy">
                      <span className="ofs-model-line">
                        <span className="ofs-model-name">{nameOf(preset)}</span>
                        {isDefault ? <span className="ofs-model-default">{t(LABELS.default)}</span> : null}
                      </span>
                      {description ? <span className="ofs-model-desc" title={description}>{description}</span> : null}
                      <span className="ofs-model-tags">
                        {catalogState && !missingKey ? (
                          <span className={`ofs-model-fit${catalogUnavailable ? ' is-error' : ' is-muted'}`}
                            title={t(catalogState.reason === 'access_denied' ? 'studio.preset.catalog.accessDenied'
                              : catalogState.reason === 'refresh_failed' ? 'studio.preset.catalog.refreshFailed'
                                : catalogUnavailable ? 'studio.preset.catalog.unavailableHint' : 'studio.preset.catalog.curated')}>
                            {t(`studio.preset.catalog.${catalogState.checking ? 'checking' : catalogState.status}`)}
                          </span>
                        ) : null}
                        {imageToolOnly ? (
                          <span className="ofs-model-lang is-tool-only">{t(LABELS.imageToolOnly)}</span>
                        ) : (
                          <span className={preset.supportsChinese === true ? 'ofs-model-lang is-zh' : 'ofs-model-lang'}>
                            {t(preset.supportsChinese === true ? LABELS.langZhEn : LABELS.langEnOnly)}
                          </span>
                        )}
                        {preset.mediaType === 'video' && activeModality !== 'video' ? <span className="ofs-model-media">{t('studio.preset.mediaBadge.video')}</span> : null}
                        {localFit && !groupedLocal ? (
                          <span className={`ofs-model-fit is-${localFit.tone}`} title={localFit.reason || undefined}>
                            {t(`studio.preset.verdict.${localFit.verdict}`)}
                          </span>
                        ) : null}
                        {localContext && !cloudVendorId ? (
                          localDownloadFailed ? (
                            <span className="ofs-model-fit is-error">{t('studio.preset.localDownloadFailed')}</span>
                          ) : localDownloading ? (
                            <span className="ofs-model-fit is-warn">
                              {formatText(t('studio.preset.fit.localDownloading'), { pct: localDownloadPercent })}
                            </span>
                          ) : modelState.downloaded ? (
                            <span className="ofs-model-fit is-ok">{t('studio.preset.fit.localReady')}</span>
                          ) : localAsset?.available ? (
                            <span className="ofs-model-fit is-muted">
                              {formatText(t('studio.preset.fit.localDownload'), {
                                size: formatDownloadSize(localNeededBytes || localAsset.bytes),
                              })}
                            </span>
                          ) : (
                            <span className="ofs-model-fit is-error">{t('studio.preset.fit.localUnavailable')}</span>
                          )
                        ) : null}
                        {localContext && localUnsupported ? (
                          <span className="ofs-model-fit is-error">{t('studio.preset.localVramShort')}</span>
                        ) : null}
                        {showVendor ? (
                          <span className="ofs-model-vendor">
                            {t(`studio.settings.cloudApi.vendorName.${cloudVendorId}`)}
                          </span>
                        ) : !cloudVendorId && !localContext && autoSwitchTo ? (
                          <span className="ofs-model-provider">
                            <ProviderIcon id={autoSwitchTo} size={10} className="ofs-model-provider-icon" />
                            <span>{formatText(t('studio.preset.switchBadge'), { provider: providerText(t, autoSwitchTo) })}</span>
                          </span>
                        ) : restrictedProvider && !cloudVendorId && !localContext ? (
                          <span className="ofs-model-provider">
                            <ProviderIcon id={restrictedProvider} size={10} className="ofs-model-provider-icon" />
                            <span>{formatText(t(LABELS.providerOnly), { provider: providerText(t, restrictedProvider) })}</span>
                          </span>
                        ) : !cloudVendorId && !localContext && !allowedOnCurrent ? (
                          <span className="ofs-model-provider">
                            <ProviderIcon id={neededProviderOf(preset)} size={10} className="ofs-model-provider-icon" />
                            <span>{formatText(t('studio.preset.needProviderBadge'), { provider: neededProvidersTextOf(t, preset) })}</span>
                          </span>
                        ) : null}
                        {missingKey ? (
                          <span className="ofs-model-missing-key">{t('studio.preset.missingKeyBadge')}</span>
                        ) : null}
                        {gated && !unavailable ? (
                          <span className="ofs-model-gated">{t(LABELS.gated)}</span>
                        ) : null}
                        {nonCommercial ? <span className="ofs-model-license">{t('studio.preset.nonCommercial')}</span> : null}
                        {preset.cloud?.freeQuota === true ? (
                          <span className="ofs-model-cost is-free">{t('studio.preset.freeQuota')}</span>
                        ) : Number.isFinite(cost) && cost > 0 ? (
                          <span className="ofs-model-cost">
                            {formatText(t(preset.mediaType === 'video' ? 'studio.preset.costPerVideo' : 'studio.preset.costPerImage'), { cost: cost.toFixed(cost < 0.01 ? 3 : 2) })}
                          </span>
                        ) : null}
                        {cloudVendorId && preset.mediaType !== 'video' && preset.supportsOutpaint === true ? (
                          <span className="ofs-model-capability">{t('studio.preset.outpaintCapableShort')}</span>
                        ) : cloudVendorId && preset.cloud?.semanticEdit === true ? (
                          <span className="ofs-model-capability">{t('studio.preset.semanticEditShort')}</span>
                        ) : cloudVendorId && preset.mediaType !== 'video' && preset.supportsReference === true ? (
                          <span className="ofs-model-capability">{t('studio.preset.refCapableShort')}</span>
                        ) : cloudVendorId && preset.mediaType !== 'video' && !presetSupportsCanvasEdit(preset) ? (
                          <span className="ofs-model-capability">
                            {t(editBlocked ? 'studio.preset.editRequiredBadge' : 'studio.preset.textOnlyShort')}
                          </span>
                        ) : !cloudVendorId && !imageToolOnly && (preset.supportsImg2Img === true || preset.supportsInpaint === true) ? (
                          <span className="ofs-model-capability">{t('studio.preset.editCapableShort')}</span>
                        ) : !imageToolOnly && preset.supportsReference === true ? (
                          <span className="ofs-model-capability">{t('studio.preset.refCapableShort')}</span>
                        ) : null}
                      </span>
                      {variantChoices.length > 1 ? (
                        <span className="ofs-model-variants" role="group" aria-label={t('studio.precision')}>
                          {variantChoices.map((item) => {
                            const vId = item.variantId
                            const vReady = !localContext || localGpuModelStateOf(preset.id, localGpu, vId).downloaded
                            const vDownloading = localDownload?.presetId === preset.id && localDownload?.variantId === vId && localDownload.phase !== 'error'
                            const vFocused = localVariantOf(preset) === vId
                            const chipText = precisionTextOf(item, isEn)
                            const choiceLabel = [nameOf(preset), chipText].filter(Boolean).join(' · ')
                            return (
                              <button
                                key={vId}
                                type="button"
                                className={`ofs-model-variant-chip${vFocused ? ' is-on' : ''}${vReady ? ' is-ready' : ''}`}
                                aria-pressed={vFocused}
                                aria-label={choiceLabel}
                                title={vReady && localContext ? `${choiceLabel} · ${t('studio.preset.fit.localReady')}` : choiceLabel}
                                onClick={(event) => {
                                  event.stopPropagation()
                                  setSelectedLocalVariants((previous) => ({ ...previous, [preset.id]: vId }))
                                  if (vReady && (!localContext || !localUnsupported)) {
                                    choose(preset, vId)
                                  } else if (localContext && noticePreset?.id === preset.id) {
                                    setNoticePreset(preset)
                                  }
                                }}
                              >
                                {vDownloading ? <i className="ofs-dot is-pending is-live" aria-hidden="true" /> : localContext && vReady ? <i className="ofs-dot is-ok" aria-hidden="true" /> : null}
                                <span>{chipText}</span>
                              </button>
                            )
                          })}
                        </span>
                      ) : null}
                    </span>
                    <span className="ofs-model-side">
                      {optionEta ? <span className="ofs-model-option-eta">{optionEta}</span> : <span className="ofs-model-option-eta" />}
                      {localContext && localAsset?.available && !modelState.downloaded ? (
                        <button
                          type="button"
                          className={`ofs-model-download${localDownloading && !localDownloadFailed ? ' is-busy' : ''}`}
                          disabled={Boolean(localDownload && !localDownloading) || localUnsupported || localDownload?.phase === 'cancelling'}
                          onClick={(event) => {
                            event.stopPropagation()
                            if (localDownloadFailed) retryLocalDownload(preset, targetLocalVariant)
                            else if (localDownloading) void cancelLocalDownload()
                            else void startLocalDownload(preset, targetLocalVariant)
                          }}
                        >
                          <Icon name={localDownloading && !localDownloadFailed ? 'close' : 'download'} size={12} />
                          {localDownloadFailed
                            ? t('studio.preset.fit.localRetry')
                            : localDownloading
                            ? t('studio.preset.fit.localCancel')
                            : t('studio.preset.fit.localDownloadAction')}
                        </button>
                      ) : null}
                      <span className="ofs-model-check" aria-hidden="true">
                        <Icon name="check" size={15} />
                      </span>
                    </span>
                  </div>
                )
              }

              if (groupedLocal) {
                const groups = { ready: [], download: [], tight: [], unsupported: [], unavailable: [] }
                for (const item of visibleList) {
                  const fit = evaluatePresetLocalFit(item, hardware?.evaluation, localGpu)
                  const modelState = modelStateOf(item)
                  const bucket = !modelState.supported ? 'unavailable'
                    : fit?.verdict === 'unsupported' ? 'unsupported'
                      : fit?.verdict === 'tight' ? 'tight'
                        : modelState.downloaded ? 'ready' : 'download'
                  groups[bucket].push({ item, fit })
                }
                const sortByConfigured = (a, b) => (b.fit?.configured ? 1 : 0) - (a.fit?.configured ? 1 : 0)
                groups.ready.sort(sortByConfigured)
                groups.tight.sort(sortByConfigured)
                let runningIndex = 0
                return ['ready', 'download', 'tight', 'unsupported', 'unavailable']
                  .filter((key) => groups[key].length > 0)
                  .map((key) => {
                    const dotTone = key === 'ready' ? 'is-ok' : key === 'tight' ? 'is-warn' : 'is-idle'
                    return (
                      <div key={key} className="ofs-model-group" data-local-group={key}>
                        <div className={`ofs-model-group-head is-${key}`} role="presentation">
                          <i className={`ofs-dot ${dotTone}`} aria-hidden="true" />
                          <span className="ofs-model-group-title">{t(`studio.preset.localGroup.${key}`)}</span>
                          <span className="ofs-model-group-count">{groups[key].length}</span>
                        </div>
                        {groups[key].map(({ item }) => renderPresetOption(item, runningIndex++))}
                      </div>
                    )
                  })
              }

              const currentItems = []
              const otherProviderItems = []
              for (const item of visibleList) {
                const allowed = isPresetAllowedOnProvider(item, provider, localGpu)
                const itemBlocked = item.inpaintOnly === true || !allowed || isCloudKeyMissing(item)
                if (itemBlocked) otherProviderItems.push(item)
                else currentItems.push(item)
              }
              if (currentItems.length > 0 && otherProviderItems.length > 0) {
                let runningIndex = 0
                return (
                  <>
                    {currentItems.map((preset) => renderPresetOption(preset, runningIndex++))}
                    <details
                      className="ofs-model-group ofs-model-unavailable"
                      data-unavailable-group="true"
                      open={unavailableExpanded}
                      onToggle={(event) => setUnavailableExpanded(event.currentTarget.open)}
                    >
                      <summary className="ofs-model-group-head is-unsupported ofs-model-unavailable-summary">
                        <i className="ofs-dot is-idle" aria-hidden="true" />
                        <span className="ofs-model-group-title">{t('studio.preset.unavailableGroup')}</span>
                        <span className="ofs-model-group-count">{otherProviderItems.length}</span>
                        <Icon name="chevronDown" size={12} className="ofs-model-unavailable-caret" />
                      </summary>
                      <div className="ofs-model-unavailable-list">
                        {otherProviderItems.map((preset) => renderPresetOption(preset, runningIndex++))}
                      </div>
                    </details>
                  </>
                )
              }

              return visibleList.map((preset, index) => renderPresetOption(preset, index))
            })()}
          </div>
          {noticePreset ? (() => {
            const target = list.find((item) => item.id === noticePreset.id) || noticePreset
            const catalogUnavailable = target.cloud?.availability?.status === 'unavailable'
            const editBlockedNotice = isBlockedByActiveEdit(target, requiresImageEdit)
            const editFallback = editBlockedNotice
              ? list.find((item) => (
                  !item.cloud
                  && item.inpaintOnly !== true
                  && presetSupportsCanvasEdit(item)
                  && item.family && target.family && item.family === target.family
                  && (isPresetAllowedOnProvider(item, provider, localGpu)
                    || Boolean(autoSwitchTargetOf(item, provider, configuredProviderSet, session, isCloudKeyMissing, localGpu, hardware)))
                )) || list.find((item) => (
                  !item.cloud
                  && item.inpaintOnly !== true
                  && presetSupportsCanvasEdit(item)
                  && (isPresetAllowedOnProvider(item, provider, localGpu)
                    || Boolean(autoSwitchTargetOf(item, provider, configuredProviderSet, session, isCloudKeyMissing, localGpu, hardware)))
                )) || null
              : null
            const localFit = provider === 'local-gpu' && !target.cloud?.vendor && hardware?.evaluation
              ? evaluatePresetLocalFit(target, hardware.evaluation, localGpu)
              : null
            const modelState = modelStateOf(target)
            const canDownload = provider === 'local-gpu' && !target.cloud && modelState.downloadable && !modelState.downloaded && localFit?.verdict !== 'unsupported' && !localDownload
            const targetProvider = target.cloud?.vendor
              ? 'cloud-api'
              : (provider === 'local-gpu' && modelState.supported && localFit?.verdict !== 'unsupported'
                  ? 'local-gpu'
                  : neededProviderOf(target))
            const isDownloadBusyNotice = Boolean(
              provider === 'local-gpu'
              && localDownload
              && localDownload.presetId
              && localDownload.presetId !== target.id
              && !target.cloud?.vendor,
            )
            const canGuideSwitch = Boolean(!isDownloadBusyNotice && targetProvider && targetProvider !== provider && typeof onSwitchProvider === 'function')
            const btnLabel = editFallback
              ? t('studio.preset.switchToSelfHosted')
              : canGuideSwitch
                ? formatText(t('studio.preset.switchAndConfigure'), { provider: providerText(t, targetProvider) })
                : t('studio.preset.goSettings')
            return (
              <div className="ofs-model-notice" role="status">
                <span className="ofs-model-notice-text">{noticeTextOf(target)}</span>
                {catalogUnavailable ? (
                  <button type="button" className="ofs-model-notice-btn" aria-disabled={catalogRefreshing || undefined}
                    onClick={() => void refreshCatalog()}>{t('studio.preset.catalog.refresh')}</button>
                ) : editFallback ? (
                  <button
                    type="button"
                    className="ofs-model-notice-btn"
                    onClick={() => choose(editFallback)}
                  >
                    {btnLabel}
                  </button>
                ) : canDownload ? (
                  <button type="button" className="ofs-model-notice-btn" onClick={() => void startLocalDownload(target)}>
                    {t('studio.preset.downloadAndSelect')}
                  </button>
                ) : !isDownloadBusyNotice && (canGuideSwitch || (onOpenSettings && provider !== 'local-gpu')) ? (
                  <button
                    type="button"
                    className="ofs-model-notice-btn"
                    onClick={() => {
                      setNoticePreset(null)
                      onOpenChange(false)
                      if (canGuideSwitch) void onSwitchProvider(targetProvider)
                      if (onOpenSettings) onOpenSettings(target, { provider: targetProvider })
                    }}
                  >
                    {btnLabel}
                  </button>
                ) : null}
              </div>
            )
          })() : null}
          <details className="ofs-model-details" open={detailsOpen} onToggle={(event) => setDetailsOpen(event.currentTarget.open)}>
            <summary>
              <span>{t('studio.preset.details')}</span>
              <span className="ofs-model-detail-name">{nameOf(detailPreset)}</span>
              <Icon name="chevronDown" size={12} />
            </summary>
            <div className="ofs-model-detail-body">
              <span className="ofs-model-spec">{specOf(t, effectivePresetForVariant(detailPreset, detailVariantId))}</span>
              {detailPreset.license ? <span className="ofs-model-spec">{detailPreset.license}</span> : null}
              <p className="ofs-model-foot">{t(LABELS.footer)}</p>
            </div>
          </details>
          <p className="ofs-model-foot">{t('studio.preset.appliesDefaults')}</p>
          {previewPreset && previewSamples ? (
            <ModelSamplePreview
              t={t}
              isEn={isEn}
              preset={previewPreset}
              samples={previewSamples}
              dims={SAMPLE_DIMS}
              selectedDimId={previewDimId}
              onSelectDim={setPreviewDimId}
              viewMode={previewViewMode}
              onViewModeChange={setPreviewViewMode}
              onMouseEnter={cancelHoverSwitch}
            />
          ) : null}
        </div>
      ) : null}
      </div>
      ) : null}
    </div>
  )
}

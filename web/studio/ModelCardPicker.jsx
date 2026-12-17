/**
 * 顶栏模型选择卡（ModelCardPicker）。
 *
 * 方案 A 信息架构：
 *  - 主列表仅展示当前算力可直接运行的模型（本机收敛为「已下载 / 可下载」2 组，
 *    显存偏紧/不足改为卡片轻量角标）；
 *  - 当前算力不支持的模型（含本机页的纯云端模型、云端页的其他算力模型）统一收纳至底部
 *    默认折叠的「其他算力可用」行，展开即可一键切换算力；
 *  - 卡片内直接提供「极速 / 质量」双档与本机 Q4/Q8 精度切换。
 *
 * 纯逻辑见 `./modelPicker/modelPickerLogic.js`，卡片与详情面板见
 * `./modelPicker/ModelCardOption.jsx` 与 `./modelPicker/ModelPickerDetails.jsx`。
 */

import React from 'react'

import { evaluatePresetLocalFit } from '../../shared/gpu-benchmark.js'
import { activeQualityModeOf } from '../../shared/variants.js'
import {
  localGpuAssetOf,
  localGpuModelStateOf,
  localGpuNeededBytesOf,
} from '../../shared/local-gpu-ui.js'
import { useLocalGpuSetup } from '../hooks/useLocalGpuSetup.ts'
import { useRefreshImageModelsMutation } from '../query/useCatalogQueries.ts'
import {
  useCancelCustomModelDownloadMutation,
  useCustomModelsQuery,
  useDeleteCustomModelMutation,
  useDownloadCustomModelMutation,
} from '../query/useCustomModelsQueries.ts'
import { runConditionsOf } from '../logic/runConditions.js'
import { formatText } from '../logic/format.js'
import { downloadProgressOf } from '../logic/download.js'
import {
  defaultModelTabIdOf,
  precisionOptionsOf,
  presetCategoryOf,
} from '../logic/preset.js'
import { usePresence } from './hooks/usePresence.js'
import { Icon } from './icons.jsx'
import { MODEL_SAMPLES, SAMPLE_DIMS } from './modelSamples.generated.js'
import { ModelCardOption } from './modelPicker/ModelCardOption.jsx'
import { ModelPickerDetails } from './modelPicker/ModelPickerDetails.jsx'
import { CustomModelModal } from './modelPicker/CustomModelModal.jsx'
import {
  LABELS,
  MENU_ID,
  autoSwitchTargetOf,
  buildFilterTabs,
  buildModalityFilters,
  etaOf,
  formatDownloadSize,
  isBlockedByActiveEdit,
  isExperimentalPreset,
  isPresetAllowedOnProvider,
  mesh3dModalityPresets,
  matchesTab,
  nameOf,
  neededProviderOf,
  partitionPickerItems,
  pickerVariantsOf,
  posterOf,
  precisionChoicesOf,
  providerText,
  shortOf,
  variantSummaryOf,
} from './modelPicker/modelPickerLogic.js'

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
    downloadInQueue = false,
    requestedPresetId = '',
    requestedVariantId,
    variantId = '',
    showMesh3d = false,
    mesh3dModel = '',
    showExperimental: showExperimentalProp,
    onShowExperimentalChange = null,
    open,
    onOpenChange,
  } = props

  const list = Array.isArray(presets) ? presets : []
  const mesh3dList = React.useMemo(() => (showMesh3d ? mesh3dModalityPresets() : []), [showMesh3d])
  const [selectedLocalVariants, setSelectedLocalVariants] = React.useState({})

  const localVariantOf = (item) => {
    if (!item?.id || item.mediaType === 'mesh3d') return ''
    const candidate = selectedLocalVariants[item.id]
      ?? (item.id === requestedPresetId ? requestedVariantId : undefined)
      ?? (item.id === value ? variantId : '')
    const options = precisionChoicesOf(item, provider, candidate)
    if (options.some((option) => option.id === candidate)) return candidate
    if (provider !== 'local-gpu') {
      if (candidate === 'quality' || activeQualityModeOf(item, candidate) === 'quality') {
        return options.find((option) => option.mode === 'quality' && option.precisionTier === 'full')?.id
          || options[0]?.id
          || precisionOptionsOf(item).find((option) => option.mode === 'quality' && (!Array.isArray(option.providers) || option.providers.includes(provider)))?.id
          || 'full'
      }
      return options.find((option) => option.id === 'full')?.id
        || options[0]?.id
        || (precisionOptionsOf(item).length > 0 ? 'full' : '')
    }
    if (item.id === value && ['', 'auto', 'full'].includes(candidate) && options.some((option) => option.id === 'local-q4')) return 'local-q4'
    // 未选中的卡片没有 Host 的 auto 语义，优先落到任意已下载挡位；
    // 否则只下载质量 Q8 时会被误分到「需下载」组。
    const lookupOptions = item.id !== value && !candidate ? pickerVariantsOf(item, provider) : options
    return lookupOptions.find((option) => localGpuModelStateOf(item.id, localGpu, option.id).downloaded)?.id
      || options[0]?.id || ''
  }

  const customModelsQuery = useCustomModelsQuery({ enabled: Boolean(open) })
  const customModelsList = Array.isArray(customModelsQuery.data) ? customModelsQuery.data : []
  const deleteCustomMutation = useDeleteCustomModelMutation()
  const downloadCustomMutation = useDownloadCustomModelMutation()
  const cancelCustomMutation = useCancelCustomModelDownloadMutation()
  const [customModalOpen, setCustomModalOpen] = React.useState(false)
  const [confirmDeleteId, setConfirmDeleteId] = React.useState('')

  const customCardByPresetId = React.useMemo(() => {
    const map = new Map()
    for (const card of customModelsList) {
      if (card?.presetId) map.set(card.presetId, card)
    }
    return map
  }, [customModelsList])

  const modelStateOf = (item, overrideVariant) => {
    if (item?.isCustom) {
      const card = customCardByPresetId.get(item.id)
      const ready = Boolean(card ? card.ready : item.customMeta?.storageMode === 'reference' && item.customMeta?.localPath)
      const allowedProviders = Array.isArray(item.providers) ? item.providers : []
      return {
        ok: true,
        supported: allowedProviders.includes('local-gpu'),
        downloaded: ready,
        missingFile: Boolean(card?.missingFile),
        download: card?.download || null,
      }
    }
    return runConditionsOf({
      provider: 'local-gpu',
      preset: item,
      variantId: overrideVariant !== undefined ? overrideVariant : localVariantOf(item),
      localGpu,
      operation: 'start',
    })
  }

  const configuredCloudSet = React.useMemo(() => {
    if (!imageApi || !Array.isArray(imageApi.apiKeysConfigured)) return null
    return new Set(imageApi.apiKeysConfigured)
  }, [imageApi])
  const filterList = React.useMemo(() => [...list, ...mesh3dList], [list, mesh3dList])
  // 3D 模式下顶栏卡片要显示当前 3D 模型：`value` 是扩散预设 id，不能拿它去 mesh3d 目录里找。
  const active = showMesh3d
    ? (mesh3dList.find((preset) => preset.id === mesh3dModel) || mesh3dList[0] || null)
    : (list.find((preset) => preset.id === value) || list[0] || null)
  const tabs = React.useMemo(() => buildFilterTabs(t, filterList, configuredCloudSet), [t, filterList, configuredCloudSet])
  const modalityFilters = React.useMemo(() => buildModalityFilters(t, filterList), [t, filterList])

  const [activeTabId, setActiveTabId] = React.useState('all')
  const [activeModality, setActiveModality] = React.useState('all')
  const [noticePreset, setNoticePreset] = React.useState(null)
  const [unavailableExpanded, setUnavailableExpanded] = React.useState(false)
  const [experimentalExpanded, setExperimentalExpanded] = React.useState(false)
  const [showExperimentalLocal, setShowExperimentalLocal] = React.useState(false)
  const showExperimental = typeof showExperimentalProp === 'boolean' ? showExperimentalProp : showExperimentalLocal
  const toggleShowExperimental = () => {
    const next = !showExperimental
    if (typeof onShowExperimentalChange === 'function') onShowExperimentalChange(next)
    else setShowExperimentalLocal(next)
  }
  const [hoveredPresetId, setHoveredPresetId] = React.useState(null)
  const [detailsOpen, setDetailsOpen] = React.useState(false)
  const [catalogRefreshing, setCatalogRefreshing] = React.useState(false)
  const [catalogRefreshError, setCatalogRefreshError] = React.useState(false)
  const catalogBusyRef = React.useRef(false)
  const refreshModelsMutation = useRefreshImageModelsMutation()
  const [previewDimId, setPreviewDimId] = React.useState(() => SAMPLE_DIMS[0]?.id || '')
  const [previewViewMode, setPreviewViewMode] = React.useState('detail')
  const pendingLocalSelectRef = React.useRef(null)

  async function refreshCatalog() {
    if (catalogBusyRef.current) return
    catalogBusyRef.current = true
    setCatalogRefreshing(true)
    setCatalogRefreshError(false)
    try {
      const { presets } = await refreshModelsMutation.mutateAsync()
      const states = presets.filter((item) => item.cloud?.vendor === 'siliconflow')
      setCatalogRefreshError(
        states.length === 0
          || states.some((item) => item.cloud?.availability?.status === 'unknown'),
      )
      await onCatalogChanged?.()
    } catch {
      setCatalogRefreshError(true)
    } finally {
      catalogBusyRef.current = false
      setCatalogRefreshing(false)
    }
  }

  const handleSetupReady = React.useCallback(async ({ phase } = {}) => {
    const pending = pendingLocalSelectRef.current
    if (phase !== 'ready') pendingLocalSelectRef.current = null
    if (phase === 'cancelling') return
    try { await onLocalGpuChanged?.() } catch {}
    if (phase !== 'ready' || !pending || pendingLocalSelectRef.current !== pending) return
    pendingLocalSelectRef.current = null
    if (pending?.preset && onChange) {
      onChange(pending.preset, pending.variantId ? { variantId: pending.variantId } : undefined)
      onOpenChange(false)
    }
  }, [onLocalGpuChanged, onChange, onOpenChange])

  const gpuSetup = useLocalGpuSetup({ onReady: handleSetupReady, onCancel: () => { pendingLocalSelectRef.current = null } })
  const rawSetupKey = typeof gpuSetup.setup?.presetId === 'string' && gpuSetup.setup.presetId.trim()
    ? gpuSetup.setup.presetId.trim()
    : (typeof gpuSetup.busyKey === 'string' ? gpuSetup.busyKey.trim() : '')
  const [setupPresetId, setupVariantPart = ''] = rawSetupKey ? rawSetupKey.split('::') : ['', '']
  const setupVariantId = setupVariantPart || (setupPresetId === 'flux2-klein-4b' ? 'local-q4' : 'full')
  const localDownload = gpuSetup.setup && setupPresetId && (
    ['probing', 'checking', 'downloading', 'saving'].includes(gpuSetup.setup.phase)
    || gpuSetup.cancelling
    || gpuSetup.setup.phase === 'error'
  )
    ? {
        ...gpuSetup.setup,
        connectionError: gpuSetup.error || gpuSetup.connectionError,
        phase: gpuSetup.cancelling ? 'cancelling' : gpuSetup.setup.phase,
        presetId: setupPresetId,
        variantId: setupVariantId,
      }
    : null

  const hoverTimerRef = React.useRef(null)
  const wheelScrollRef = React.useRef(null)
  if (!wheelScrollRef.current) wheelScrollRef.current = new Map()

  React.useEffect(() => () => {
    const map = wheelScrollRef.current
    if (!map) return
    for (const state of map.values()) {
      if (state.rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(state.rafId)
    }
    map.clear()
  }, [])
  const activeTab = tabs.find((tab) => tab.id === activeTabId) || tabs[0] || null
  const preferredModality = showMesh3d ? 'mesh3d' : active?.mediaType === 'video' ? 'video' : ''
  const visibleList = React.useMemo(() => {
    const filtered = filterList.filter((preset) => {
      if (activeTab && !matchesTab(preset, activeTab)) return false
      if (activeModality !== 'all' && presetCategoryOf(preset) !== activeModality) return false
      return true
    })
    if (activeModality !== 'all' || !preferredModality) return filtered
    // 在视频/3D 创作页手动切到「全部」模态时，仍把当前创作模态的模型置顶，避免被十几个文生图模型压到最底。
    return [...filtered].sort((a, b) => {
      const aMatch = presetCategoryOf(a) === preferredModality ? 0 : 1
      const bMatch = presetCategoryOf(b) === preferredModality ? 0 : 1
      return aMatch - bMatch
    })
  }, [filterList, activeTab, activeModality, preferredModality])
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
      setUnavailableExpanded(false)
      setExperimentalExpanded(false)
    }
  }, [menuPresence.mounted])

  const presetsListRef = React.useRef(list)
  presetsListRef.current = list
  React.useEffect(() => {
    if (open && requestedPresetId) {
      setNoticePreset(presetsListRef.current.find((item) => item.id === requestedPresetId) || null)
      if (requestedVariantId !== undefined) {
        setSelectedLocalVariants((previous) => ({ ...previous, [requestedPresetId]: requestedVariantId }))
      }
    }
  }, [open, requestedPresetId, requestedVariantId])

  React.useEffect(() => {
    void value
    void variantId
    if (!open) setSelectedLocalVariants((previous) => (Object.keys(previous).length ? {} : previous))
  }, [open, value, variantId])

  React.useEffect(() => {
    void provider
    pendingLocalSelectRef.current = null
    setSelectedLocalVariants({})
  }, [provider])

  React.useEffect(() => () => {
    pendingLocalSelectRef.current = null
    if (openingTimerRef.current) {
      globalThis.clearTimeout(openingTimerRef.current)
      openingTimerRef.current = null
    }
  }, [])
  React.useEffect(() => {
    void value
    void variantId
    pendingLocalSelectRef.current = null
  }, [value, variantId])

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

  const openInitRef = React.useRef(null)
  openInitRef.current = {
    active,
    modalityFilters,
    tabs,
    showExperimental,
    value,
    provider,
    imageApi,
    preferredModality,
  }
  React.useEffect(() => {
    if (!open || !menuPresence.mounted || wasOpenRef.current) return undefined
    wasOpenRef.current = true
    const init = openInitRef.current
    const initialModality =
      init.preferredModality && init.modalityFilters.some((item) => item.id === init.preferredModality)
        ? init.preferredModality
        : 'all'
    const defaultTab = initialModality !== 'all'
      ? 'all'
      : defaultModelTabIdOf(init.tabs, { provider: init.provider, active: init.active, imageApi: init.imageApi })
    setActiveTabId(defaultTab)
    setActiveModality(initialModality)
    if (init.active && isExperimentalPreset(init.active) && !init.showExperimental) {
      setExperimentalExpanded(true)
    }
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
      const target = Array.from(options).find((option) => option.getAttribute('data-preset-id') === init.value) || options[0]
      if (typeof target.focus === 'function') target.focus({ preventScroll: true })
      if (typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'nearest' })
    }, 0)
    return () => globalThis.clearTimeout(focusTimer)
  }, [open, menuPresence.mounted])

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
      if (localDownload && localDownload.phase !== 'error' && localDownload.presetId && localDownload.presetId !== target.id) {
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
    if (needed === 'local-gpu') return formatText(t('studio.preset.needLocalGpuSwitch'), { model: modelName })
    if (needed === 'colab') return formatText(t('studio.preset.needColabSwitch'), { model: modelName })
    if (needed === 'private-worker') return formatText(t('studio.preset.needWorkerSwitch'), { model: modelName })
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
    await gpuSetup.start(preset.id, paramVariantId, {
      presetId: paramVariantId ? `${preset.id}::${paramVariantId}` : preset.id,
      phase: 'checking',
      downloadedBytes: 0,
      totalBytes: initialTotalBytes,
      message: '',
    })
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
    if (!preset || preset.inpaintOnly === true) return
    if (preset.mediaType === 'mesh3d') {
      if (onChange) onChange(preset, { mesh3d: true })
      onOpenChange(false)
      if (triggerRef.current) triggerRef.current.focus({ preventScroll: true })
      return
    }
    if (preset.cloud?.availability?.status === 'unavailable') {
      setNoticePreset(preset)
      return
    }
    const chosenVariantId = explicitVariantId !== null ? explicitVariantId : localVariantOf(preset)
    const autoSwitchTo = autoSwitchTargetOf(preset, provider, configuredProviderSet, session, isCloudKeyMissing, localGpu)
    const asset = localGpuAssetOf(preset.id, chosenVariantId)
    const localFit = provider === 'local-gpu' && hardware?.evaluation
      ? evaluatePresetLocalFit(preset, hardware.evaluation, localGpu)
      : null
    const modelState = modelStateOf(preset, chosenVariantId)
    const localUnsupported = provider === 'local-gpu' && !preset.cloud?.vendor && preset.id !== 'flux2-klein-4b' && localFit?.verdict === 'unsupported'
    if (localUnsupported) {
      setNoticePreset(preset)
      return
    }
    if (provider === 'local-gpu' && !preset.cloud?.vendor && !modelState.supported && !autoSwitchTo) {
      setNoticePreset(preset)
      return
    }
    if (provider === 'local-gpu' && !preset.cloud?.vendor && asset?.available && localFit?.verdict !== 'unsupported' && !modelState.downloaded) {
      if (explicitVariantId !== null && !isBlockedByActiveEdit(preset, requiresImageEdit)) {
        // 明确点击精度就是选择；下载是独立动作。预检时仍保留用户选中的档位。
        pendingLocalSelectRef.current = null
        onChange?.(preset, { variantId: chosenVariantId, keepOpen: true })
      }
      setNoticePreset(preset)
      return
    }
    if (isBlockedByActiveEdit(preset, requiresImageEdit)) {
      setNoticePreset(preset)
      return
    }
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
      ...(chosenVariantId && (!autoSwitchTo || explicitVariantId !== null) ? { variantId: chosenVariantId } : {}),
    }
    if (onChange) onChange(preset, Object.keys(changeMeta).length ? changeMeta : undefined)
    onOpenChange(false)
    if (triggerRef.current) triggerRef.current.focus({ preventScroll: true })
  }

  function stopHorizontalWheel(el) {
    const map = wheelScrollRef.current
    if (!map || !el) return
    const state = map.get(el)
    if (state?.rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(state.rafId)
    map.delete(el)
  }

  function onHorizontalWheel(event) {
    const el = event.currentTarget
    if (!el || el.scrollWidth <= el.clientWidth) return
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX) && event.deltaY !== 0) {
      event.preventDefault()
      const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth)
      const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? el.clientWidth : 1
      const delta = event.deltaY * scale
      const map = wheelScrollRef.current
      const existing = map.get(el)
      const base = existing ? existing.target : el.scrollLeft
      const target = Math.max(0, Math.min(maxScroll, base + delta))
      const reduceMotion = typeof window !== 'undefined'
        && typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches
      if (reduceMotion || typeof requestAnimationFrame !== 'function') {
        stopHorizontalWheel(el)
        el.scrollLeft = target
        return
      }
      if (existing) {
        existing.target = target
        return
      }
      const state = { target, rafId: 0 }
      map.set(el, state)
      const step = () => {
        const diff = state.target - el.scrollLeft
        if (Math.abs(diff) <= 0.5) {
          el.scrollLeft = state.target
          state.rafId = 0
          map.delete(el)
          return
        }
        el.scrollLeft += diff * 0.22
        state.rafId = requestAnimationFrame(step)
      }
      state.rafId = requestAnimationFrame(step)
    }
  }

  function onListKeyDown(event) {
    if (event.target?.closest?.('button')) return
    if (!listRef.current) return
    const options = Array.prototype.slice
      .call(listRef.current.querySelectorAll('[role="option"]'))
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

  const summaryVariantId = active?.mediaType === 'mesh3d' ? '' : (variantId || localVariantOf(active))
  const variantSummary = variantSummaryOf(t, active, summaryVariantId, provider, isEn)
  const eta = etaOf(t, active, summaryVariantId, provider)
  const poster = posterOf(active)
  const activeName = nameOf(active)
  const nameCandidates = [...new Set(filterList.map(nameOf).filter(Boolean))]
  const etaCandidates = [...new Set(filterList.map((preset) => etaOf(t, preset)).filter(Boolean))]
  const previewPreset = hoveredPresetId
    ? visibleList.find((preset) => preset.id === hoveredPresetId) || null
    : null
  const previewSamples = previewPreset ? MODEL_SAMPLES[previewPreset.id] || null : null
  const detailPreset = noticePreset || previewPreset || active
  const detailVariantId = detailPreset.id === active.id && !open ? summaryVariantId : localVariantOf(detailPreset)

  const renderOption = (preset, index) => (
    <ModelCardOption
      key={preset.id}
      t={t}
      isEn={isEn}
      preset={preset}
      index={index}
      active={active}
      defaultPreset={defaultPreset}
      provider={provider}
      activeTab={activeTab}
      activeModality={activeModality}
      configuredProviderSet={configuredProviderSet}
      session={session}
      localGpu={localGpu}
      hardware={hardware}
      requiresImageEdit={requiresImageEdit}
      variantId={variantId}
      localDownload={localDownload}
      hoveredPresetId={hoveredPresetId}
      isCloudKeyMissing={isCloudKeyMissing}
      localVariantOf={localVariantOf}
      modelStateOf={modelStateOf}
      scheduleHoverPreset={scheduleHoverPreset}
      onSelectVariantDraft={(presetId, nextVariantId) => {
        setSelectedLocalVariants((previous) => ({ ...previous, [presetId]: nextVariantId }))
      }}
      onChoose={choose}
      onStartLocalDownload={startLocalDownload}
      onCancelLocalDownload={cancelLocalDownload}
      onRetryLocalDownload={retryLocalDownload}
    />
  )

  const renderCustomSection = () => {
    const customPresets = visibleList.filter((item) => item?.isCustom)
    if (customPresets.length === 0) return null
    const isCloudApi = provider === 'cloud-api'
    const isCloudWorker = ['vast', 'salad', 'private-worker'].includes(provider)
    const isLocalGpu = provider === 'local-gpu'
    const groupBody = (
      <div className="ofs-model-group ofs-model-custom-group" data-custom-group="true">
        {!isCloudApi ? (
          <div className="ofs-model-group-head is-custom" role="presentation">
            <i className="ofs-dot is-ok" aria-hidden="true" />
            <span className="ofs-model-group-title">{t('studio.customModels.groupTitle')}</span>
            <span className="ofs-model-group-count">{customPresets.length}</span>
          </div>
        ) : null}
        {customPresets.map((preset) => {
          const card = customCardByPresetId.get(preset.id)
          const isSelected = active?.id === preset.id
          const isRef = (card?.storageMode || preset.customMeta?.storageMode) === 'reference'
          const isReady = Boolean(card?.ready)
          const isMissing = Boolean(card?.missingFile)
          const dl = card?.download
          const isDownloading = dl?.phase === 'downloading' || dl?.phase === 'verifying'
          const isFailed = dl?.phase === 'error'
          const supportedProviders = Array.isArray(preset.providers) ? preset.providers : []
          const localOnlyHere = isCloudApi || (isCloudWorker && !supportedProviders.includes(provider))
          const cloudOnlyHere = isLocalGpu && !isRef && !supportedProviders.includes('local-gpu')
          const disabledHere = localOnlyHere || cloudOnlyHere
          const sizeBytes = Number(card?.sizeBytes || preset.customMeta?.sizeBytes || 0)
          const sizeText = formatDownloadSize(sizeBytes)
          const pct = dl?.totalBytes > 0 ? Math.min(100, Math.round((dl.downloadedBytes / dl.totalBytes) * 100)) : 0
          const confirmingDelete = Boolean(card?.id && confirmDeleteId === card.id)
          return (
            <div
              key={preset.id}
              role="option"
              tabIndex={0}
              aria-selected={isSelected ? 'true' : 'false'}
              aria-disabled={disabledHere ? 'true' : undefined}
              className={`ofs-model-option ofs-custom-model-option${isSelected ? ' is-selected' : ''}${disabledHere ? ' is-disabled' : ''}`}
              onClick={() => {
                if (!disabledHere) choose(preset)
              }}
              onKeyDown={(e) => {
                if ((e.key === 'Enter' || e.key === ' ') && !disabledHere) {
                  e.preventDefault()
                  choose(preset)
                }
              }}
            >
              <div className="ofs-custom-model-row">
                <div className="ofs-custom-model-main">
                  <span className="ofs-custom-model-name">{preset.label}</span>
                  <span className="ofs-custom-model-badges">
                    <span className="ofs-badge">{preset.family}</span>
                    <span className="ofs-badge">{isRef ? t('studio.customModels.badgeReference') : t('studio.customModels.badgeManaged')}</span>
                    {localOnlyHere ? (
                      <span className="ofs-badge is-muted">{t('studio.customModels.badgeLocalOnly')}</span>
                    ) : cloudOnlyHere ? (
                      <span className="ofs-badge is-muted">{t('studio.customModels.badgeCloudOnly')}</span>
                    ) : isMissing ? (
                      <span className="ofs-badge is-warn">{t('studio.customModels.badgeMissing')}</span>
                    ) : isFailed ? (
                      <span className="ofs-badge is-error">{t('studio.customModels.downloadFailed')}</span>
                    ) : isReady ? (
                      <span className="ofs-badge is-ok">{t('studio.customModels.badgeReady')}</span>
                    ) : isDownloading ? (
                      <span className="ofs-badge">{`${pct}%`}</span>
                    ) : (
                      <span className="ofs-badge">{t('studio.customModels.badgeNeedDownload')}</span>
                    )}
                  </span>
                </div>
                <div
                  className="ofs-custom-model-actions"
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => e.stopPropagation()}
                >
                  {!isRef && !isReady && !cloudOnlyHere && isLocalGpu && card?.id ? (
                    isDownloading ? (
                      <button
                        type="button"
                        className="ofs-btn-xs"
                        onClick={() => void cancelCustomMutation.mutateAsync(card.id)}
                      >
                        {t('common.cancel')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="ofs-btn-xs"
                        onClick={() => void downloadCustomMutation.mutateAsync(card.id)}
                      >
                        {t(isFailed ? 'studio.customModels.retryDownload' : 'studio.customModels.download')}
                      </button>
                    )
                  ) : null}
                  {card?.id ? (
                    <button
                      type="button"
                      className="ofs-btn-xs is-danger"
                      title={t('studio.customModels.delete')}
                      onClick={() => setConfirmDeleteId(confirmingDelete ? '' : card.id)}
                    >
                      <Icon name="trash" size={12} />
                    </button>
                  ) : null}
                </div>
              </div>
              {isFailed && dl?.error ? (
                <p className="ofs-custom-model-dl-error" role="alert">{dl.error}</p>
              ) : null}
              {confirmingDelete ? (
                <div
                  className="ofs-custom-model-confirm"
                  role="alertdialog"
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => e.stopPropagation()}
                >
                  <span>
                    {isRef
                      ? t('studio.customModels.confirmDeleteRef')
                      : sizeText && isReady
                        ? formatText(t('studio.customModels.confirmDeleteManaged'), { size: sizeText })
                        : t('studio.customModels.confirmDeleteManagedEmpty')}
                  </span>
                  <span className="ofs-custom-model-confirm-actions">
                    <button
                      type="button"
                      className="ofs-btn-xs"
                      onClick={() => setConfirmDeleteId('')}
                    >
                      {t('common.cancel')}
                    </button>
                    <button
                      type="button"
                      className="ofs-btn-xs is-danger"
                      disabled={deleteCustomMutation.isPending}
                      onClick={() => {
                        setConfirmDeleteId('')
                        void deleteCustomMutation.mutateAsync({ id: card.id, deleteFiles: false })
                      }}
                    >
                      {t('studio.customModels.removeCardOnly')}
                    </button>
                    {!isRef && isReady ? (
                      <button
                        type="button"
                        className="ofs-btn-xs is-danger"
                        disabled={deleteCustomMutation.isPending}
                        onClick={() => {
                          setConfirmDeleteId('')
                          void deleteCustomMutation.mutateAsync({ id: card.id, deleteFiles: true })
                        }}
                      >
                        {t('studio.customModels.removeWithFiles')}
                      </button>
                    ) : null}
                  </span>
                </div>
              ) : null}
            </div>
          )
        })}
      </div>
    )
    if (isCloudApi) {
      return (
        <details className="ofs-model-unavailable ofs-custom-model-fold" data-custom-group="true">
          <summary className="ofs-model-group-head is-unsupported ofs-model-unavailable-summary">
            <span className="ofs-model-group-title">{t('studio.customModels.cloudApiFoldTitle')}</span>
            <span className="ofs-model-group-count">{customPresets.length}</span>
            <Icon name="chevronDown" size={12} className="ofs-model-unavailable-caret" />
          </summary>
          {groupBody}
        </details>
      )
    }
    return groupBody
  }

  const renderListBody = () => {
    const builtinVisibleList = visibleList.filter((item) => !item?.isCustom)
    if (visibleList.length === 0) {
      return <div className="ofs-model-empty">{t('studio.preset.emptyTab')}</div>
    }
    const partitioned = partitionPickerItems({
      visibleList: builtinVisibleList,
      provider,
      activeTab,
      localGpu,
      hardware,
      modelStateOf,
      isCloudKeyMissing,
      showExperimental,
    })

    let runningIndex = 0
    const renderExperimentalFold = (items) => {
      if (items.length === 0) return null
      return (
        <details
          className="ofs-model-group ofs-model-experimental-group"
          data-experimental-group="true"
          open={experimentalExpanded}
          onToggle={(event) => setExperimentalExpanded(event.currentTarget.open)}
        >
          <summary className="ofs-model-group-head is-experimental ofs-model-unavailable-summary">
            <i className="ofs-dot is-pending" aria-hidden="true" />
            <span className="ofs-model-group-title">{t('studio.preset.experimentalGroup')}</span>
            <span className="ofs-model-group-count">{items.length}</span>
            <Icon name="chevronDown" size={12} className="ofs-model-unavailable-caret" />
          </summary>
          <div className="ofs-model-unavailable-list">
            {items.map((preset) => renderOption(preset, runningIndex++))}
          </div>
        </details>
      )
    }

    const renderUnavailableFold = (items) => {
      if (items.length === 0) return null
      return (
        <details
          className="ofs-model-group ofs-model-unavailable"
          data-unavailable-group="true"
          open={unavailableExpanded}
          onToggle={(event) => setUnavailableExpanded(event.currentTarget.open)}
        >
          <summary className="ofs-model-group-head is-unsupported ofs-model-unavailable-summary">
            <i className="ofs-dot is-idle" aria-hidden="true" />
            <span className="ofs-model-group-title">{t('studio.preset.unavailableGroup')}</span>
            <span className="ofs-model-group-count">{items.length}</span>
            <Icon name="chevronDown" size={12} className="ofs-model-unavailable-caret" />
          </summary>
          <div className="ofs-model-unavailable-list">
            {items.map((preset) => renderOption(preset, runningIndex++))}
          </div>
        </details>
      )
    }

    const isCloudApi = provider === 'cloud-api'
    if (partitioned.mode === 'local') {
      return (
        <>
          {renderCustomSection()}
          {partitioned.localGroups.map(({ key, items }) => {
            const dotTone = key === 'ready' ? 'is-ok' : 'is-idle'
            return (
              <div key={key} className="ofs-model-group" data-local-group={key}>
                <div className={`ofs-model-group-head is-${key}`} role="presentation">
                  <i className={`ofs-dot ${dotTone}`} aria-hidden="true" />
                  <span className="ofs-model-group-title">{t(`studio.preset.localGroup.${key}`)}</span>
                  <span className="ofs-model-group-count">{items.length}</span>
                </div>
                {items.map(({ item }) => renderOption(item, runningIndex++))}
              </div>
            )
          })}
          {renderExperimentalFold(partitioned.experimentalItems)}
          {renderUnavailableFold(partitioned.otherProviderItems)}
        </>
      )
    }

    if (partitioned.experimentalItems.length > 0 || (partitioned.currentItems.length > 0 && partitioned.otherProviderItems.length > 0)) {
      return (
        <>
          {!isCloudApi ? renderCustomSection() : null}
          {partitioned.currentItems.map((preset) => renderOption(preset, runningIndex++))}
          {renderExperimentalFold(partitioned.experimentalItems)}
          {renderUnavailableFold(partitioned.otherProviderItems)}
          {isCloudApi ? renderCustomSection() : null}
        </>
      )
    }

    return (
      <>
        {!isCloudApi ? renderCustomSection() : null}
        {builtinVisibleList.map((preset, index) => renderOption(preset, index))}
        {isCloudApi ? renderCustomSection() : null}
      </>
    )
  }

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
        {!variantSummary && eta && etaCandidates.length > 0 ? (
          <span className="ofs-model-metric ofs-width-stack">
            {etaCandidates.map((val) => (
              <span
                key={val}
                className="ofs-model-metric-value ofs-width-stack-ghost"
                aria-hidden="true"
                data-measure-only="true"
              >
                <span className="ofs-model-div" aria-hidden="true" />
                <span className="ofs-model-eta">{val}</span>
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
          {localDownload && (open || !downloadInQueue) ? (
            <div className="ofs-model-download-status" role="status">
              <span className="ofs-model-notice-text">
                {nameOf(list.find((item) => item.id === localDownload.presetId) || { id: localDownload.presetId })}
                {' · '}
                {localDownload.phase === 'error'
                  ? localDownload.message || t('studio.preset.localDownloadFailed')
                  : localDownload.phase === 'cancelling'
                    ? t('studio.preset.localCancelling')
                    : localDownload.connectionError || (localDownload.phase !== 'downloading'
                        ? t(`studio.queue.download.${localDownload.phase}`)
                        : downloadProgressOf(localDownload).percent === null
                          ? t('studio.queue.download.downloading')
                          : formatText(t('studio.preset.fit.localDownloading'), { pct: downloadProgressOf(localDownload).percent }))}
              </span>
              <button
                type="button"
                className="ofs-model-download"
                disabled={['cancelling', 'saving'].includes(localDownload.phase)}
                onClick={() => void cancelLocalDownload()}
              >
                {t('studio.preset.fit.localCancel')}
              </button>
              {localDownload.phase === 'error' ? (
                <button
                  type="button"
                  className="ofs-model-download"
                  onClick={() => retryLocalDownload(list.find((item) => item.id === localDownload.presetId), localDownload.variantId)}
                >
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
                <span className="ofs-model-head-right">
                  <button
                    type="button"
                    className="ofs-model-exp-toggle"
                    data-add-custom-model="true"
                    onClick={() => setCustomModalOpen(true)}
                  >
                    + {t('studio.customModels.add')}
                  </button>
                  {visibleList.some((item) => isExperimentalPreset(item)) ? (
                    <button
                      type="button"
                      className={`ofs-model-exp-toggle${showExperimental ? ' is-on' : ''}`}
                      aria-pressed={showExperimental ? 'true' : 'false'}
                      data-experimental-toggle="true"
                      onClick={toggleShowExperimental}
                    >
                      {t('studio.preset.showExperimental')}
                    </button>
                  ) : null}
                  <span>{t(LABELS.measured)}</span>
                </span>
              </div>
              {list.some((item) => item.cloud?.vendor === 'siliconflow') && configuredCloudSet?.has('siliconflow') ? (
                <div className="ofs-model-catalog">
                  <span role="status">{t(catalogRefreshError ? 'studio.preset.catalog.refreshFailed' : 'studio.preset.catalog.curated')}</span>
                  <button
                    type="button"
                    className="ofs-model-catalog-refresh"
                    aria-disabled={catalogRefreshing || undefined}
                    onClick={() => void refreshCatalog()}
                  >
                    {t(catalogRefreshing ? 'studio.preset.catalog.refreshing' : 'studio.preset.catalog.refresh')}
                  </button>
                </div>
              ) : null}
              {tabs.length > 1 ? (
                <div className="ofs-model-tabs" role="tablist" aria-label={t(LABELS.menuTitle)} onWheel={onHorizontalWheel}>
                  {tabs.map((tab) => {
                    const isSelected = activeTab && activeTab.id === tab.id
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={isSelected ? 'true' : 'false'}
                        className={`ofs-model-tab${isSelected ? ' is-on' : ''}`}
                        onClick={(event) => {
                          setIsOpening(false)
                          setActiveTabId(tab.id)
                          stopHorizontalWheel(event?.currentTarget?.parentElement)
                          event?.currentTarget?.scrollIntoView?.({ behavior: 'smooth', inline: 'nearest', block: 'nearest' })
                        }}
                      >
                        <span>{tab.label}</span>
                      </button>
                    )
                  })}
                </div>
              ) : null}
              {modalityFilters.length > 1 ? (
                <div className="ofs-model-filters" role="group" aria-label={t('studio.preset.modalityLabel')} onWheel={onHorizontalWheel}>
                  {modalityFilters.map((filter) => {
                    const isSelected = activeModality === filter.id
                    return (
                      <button
                        key={filter.id}
                        type="button"
                        aria-pressed={isSelected ? 'true' : 'false'}
                        className={`ofs-model-filter${isSelected ? ' is-on' : ''}`}
                        onClick={(event) => {
                          setIsOpening(false)
                          setActiveModality(filter.id)
                          stopHorizontalWheel(event?.currentTarget?.parentElement)
                          event?.currentTarget?.scrollIntoView?.({ behavior: 'smooth', inline: 'nearest', block: 'nearest' })
                        }}
                      >
                        <span>{filter.label}</span>
                      </button>
                    )
                  })}
                </div>
              ) : null}
              <div className="ofs-model-list" role="listbox" aria-label={t(LABELS.menuTitle)} ref={listRef} onKeyDown={onListKeyDown}>
                {renderListBody()}
              </div>
              <ModelPickerDetails
                t={t}
                isEn={isEn}
                list={list}
                provider={provider}
                configuredProviderSet={configuredProviderSet}
                session={session}
                localGpu={localGpu}
                hardware={hardware}
                requiresImageEdit={requiresImageEdit}
                localDownload={localDownload}
                noticePreset={noticePreset}
                noticeTextOf={blockedHintOf}
                catalogRefreshing={catalogRefreshing}
                detailPreset={detailPreset}
                detailVariantId={detailVariantId}
                detailsOpen={detailsOpen}
                onDetailsToggle={setDetailsOpen}
                previewPreset={previewPreset}
                previewSamples={previewSamples}
                previewDimId={previewDimId}
                onSelectDim={setPreviewDimId}
                previewViewMode={previewViewMode}
                onViewModeChange={setPreviewViewMode}
                isCloudKeyMissing={isCloudKeyMissing}
                modelStateOf={modelStateOf}
                onRefreshCatalog={refreshCatalog}
                onChoose={choose}
                onStartLocalDownload={startLocalDownload}
                onClearNotice={() => setNoticePreset(null)}
                onCloseMenu={() => onOpenChange(false)}
                onSwitchProvider={onSwitchProvider}
                onOpenSettings={onOpenSettings}
                onCancelHoverSwitch={cancelHoverSwitch}
              />
            </div>
          ) : null}
        </div>
      ) : null}
      <CustomModelModal
        open={customModalOpen}
        t={t}
        provider={provider}
        onClose={() => setCustomModalOpen(false)}
        onOpenSettings={
          typeof onOpenSettings === 'function'
            ? (_target, tab, meta) => onOpenSettings(null, { tab: tab || 'compute', ...(meta || {}) })
            : null
        }
        onSaved={async () => {
          await onCatalogChanged?.()
        }}
      />
    </div>
  )
}

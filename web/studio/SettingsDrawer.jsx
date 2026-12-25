/**
 * 居中双栏设置弹窗：左侧分类导航（创作助手 / 云端算力 / 外观与通用），右侧表单与统一保存条。
 *
 * 重构要点：
 *  - 告别窄抽屉的垂直长香肠瀑布流与双保存按钮打架；
 *  - 每个页签聚焦一件事，统一使用单一底部操作栏（外观页选完即保存，不放多余按钮）；
 *  - 两组数据继续独立走 `/api/app-settings`（助手模型 / 外观）与 `/api/settings`（云端算力）。
 *
 * 兼容：保留 `SettingsDrawer` 导出名与既有 props（defaultAdvancedOpen / defaultDraft 仍生效）。
 */

import React from 'react'
import { normalizeError } from '../query/errors.ts'
import {
  useLocalGpuConfigQuery,
  useLocalHardwareQuery,
  useProbeLocalGpuConfigMutation,
  useSaveLocalGpuConfigMutation,
} from '../query/useLocalModelQueries.ts'
import {
  useAppSettingsQuery,
  useRuntimeSettingsQuery,
  useSaveAppSettingsMutation,
  useSaveRuntimeSettingsMutation,
} from '../query/useSettingsQueries.ts'
import {
  useLlmModelsMutation,
  useProbeSaladMutation,
  useProbeWorkerMutation,
  useVastSettingsPreviewMutation,
} from '../query/useSettingsProbeMutations.ts'
import { useLocalGpuSetup } from '../hooks/useLocalGpuSetup.ts'
import { setLanguage } from '../i18n.js'
import {
  buildExperimentalPatch,
  buildImageApiPatch,
  buildLlmPatch,
  buildSaladPatch,
  buildUiPatch,
  buildVastPatch,
  buildWorkerPatch,
  experimentalFormOf,
  hasAppSettingsChanges,
  imageApiFormOf,
  imageApiVendorSwitchPatch,
  llmFormOf,
  providerSwitchPatch,
  saladFormOf,
  uiFormOf,
  vastFormOf,
  workerFormOf,
} from '../logic/appSettings.js'
import { formatText } from '../logic/format.js'
import { normalizeLocalGpuView } from '../logic/localGpu.js'
import {
  buildSettingsPayload,
  civitaiApiKeySourceKey,
  formFromSettings,
  hasSettingsChanges,
  hfTokenSourceKey,
  settingsErrorText,
  validateSettingsForm,
} from '../logic/settings.js'
import { useFocusTrap } from './hooks/useFocusTrap.js'
import { useSlidingThumb } from './hooks/useSlidingThumb.js'
import { Icon } from './icons.jsx'
import { SettingsLlmSection, SettingsUiSection } from './settings/SettingsAppSections.jsx'
import { SettingsExperimentalSection } from './settings/SettingsExperimentalSection.tsx'
import { SettingsForm } from './settings/SettingsForm.jsx'
import { SettingsLocalModelsSection } from './settings/SettingsLocalModelsSection.jsx'
import { SettingsMcpSection } from './settings/SettingsMcpSection.tsx'
import { SettingsUpdateSection } from './settings/SettingsUpdateSection.jsx'
import { SettingsStatsSection } from './settings/stats/SettingsStatsSection.jsx'
import { StatsWideModal } from './settings/stats/StatsWideModal.jsx'

const SETTINGS_TABS = [
  { id: 'assistant', icon: 'sparkles', labelKey: 'settings.nav.assistant' },
  { id: 'mcp', icon: 'plug', labelKey: 'settings.nav.mcp' },
  { id: 'compute', icon: 'sliders', labelKey: 'settings.nav.compute' },
  { id: 'stats', icon: 'clock', labelKey: 'settings.nav.stats' },
  { id: 'local-models', icon: 'folder', labelKey: 'settings.nav.localModels' },
  { id: 'appearance', icon: 'sun', labelKey: 'settings.nav.appearance' },
  { id: 'experimental', icon: 'flask', labelKey: 'settings.nav.experimental' },
  { id: 'update', icon: 'download', labelKey: 'settings.nav.update' },
]

export function SettingsDrawer(props) {
  const {
    t,
    ui,
    colabAuth = null,
    colabLogin = null,
    copyText = null,
    onClose,
    onSaved = null,
    onAppearanceChange = null,
    exiting,
  } = props
  const compute = props.compute || {}
  const { defaultAdvancedOpen, defaultDraft, defaultTab, defaultVastPreview = null } = props
  const panelRef = React.useRef(null)
  const closeRef = React.useRef(null)
  const navRef = React.useRef(null)
  const onCloseRef = React.useRef(onClose)
  onCloseRef.current = onClose
  const [closeRequested, setCloseRequested] = React.useState(false)
  const pendingWorkshopRef = React.useRef(null)
  function finishClose() {
    const target = pendingWorkshopRef.current
    pendingWorkshopRef.current = null
    onCloseRef.current?.()
    if (target) props.onOpenWorkshop?.(target.tool, target.task)
  }
  const [closeWorking, setCloseWorking] = React.useState(false)
  const [savedTabs, setSavedTabs] = React.useState({})
  const saveLockRef = React.useRef(false)
  const keepEditingRef = React.useRef(null)
  const openerRef = React.useRef(typeof document !== 'undefined' ? document.activeElement : null)

  // 显式指定 defaultTab 优先；预览/测试传入云端高级区或运行设置草稿时自动定位到「云端算力」。
  const initialTab = defaultTab || (defaultAdvancedOpen || defaultDraft ? 'compute' : 'assistant')
  const [activeTab, setActiveTab] = React.useState(initialTab)
  const [visitedTabs, setVisitedTabs] = React.useState(() => new Set([initialTab]))
  const [auxiliary, setAuxiliary] = React.useState({})
  const auxiliaryRef = React.useRef({})
  const reportLocalModels = React.useCallback((state) => {
    auxiliaryRef.current['local-models'] = state
    setAuxiliary((previous) => ({ ...previous, 'local-models': state }))
  }, [])
  const reportUpdate = React.useCallback((state) => {
    auxiliaryRef.current.update = state
    setAuxiliary((previous) => ({ ...previous, update: state }))
  }, [])
  const hasSwitchedTabRef = React.useRef(false)
  useSlidingThumb(navRef, activeTab)
  React.useEffect(() => {
    const activeItem = navRef.current?.querySelector?.(`[data-settings-tab="${activeTab}"]`)
    activeItem?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [activeTab])

  const [status, setStatus] = React.useState('loading')
  const [view, setView] = React.useState(null)
  const [form, setForm] = React.useState(null)
  const [loadError, setLoadError] = React.useState(null)
  const [saveError, setSaveError] = React.useState(null)
  const [saving, setSaving] = React.useState(false)
  const [advancedOpen, setAdvancedOpen] = React.useState(Boolean(defaultAdvancedOpen))
  const [reloadKey, setReloadKey] = React.useState(0)

  const [appStatus, setAppStatus] = React.useState('loading')
  const [appView, setAppView] = React.useState(null)
  const [appLoadError, setAppLoadError] = React.useState(null)
  const [appReloadKey, setAppReloadKey] = React.useState(0)
  const [llmForm, setLlmForm] = React.useState(null)
  const [llmSaving, setLlmSaving] = React.useState(false)
  const [llmError, setLlmError] = React.useState(null)
  const [uiForm, setUiForm] = React.useState(null)
  const [uiSaving, setUiSaving] = React.useState(false)
  const [uiError, setUiError] = React.useState(null)
  const [experimentalForm, setExperimentalForm] = React.useState(null)
  const [experimentalSaving, setExperimentalSaving] = React.useState(false)
  const [experimentalError, setExperimentalError] = React.useState(null)
  const [workerForm, setWorkerForm] = React.useState(null)
  const [imageApiForm, setImageApiForm] = React.useState(null)
  const [saladForm, setSaladForm] = React.useState(null)
  const [vastForm, setVastForm] = React.useState(null)
  const [workerProbe, setWorkerProbe] = React.useState(null)
  const [workerProbing, setWorkerProbing] = React.useState(false)
  const [saladProbe, setSaladProbe] = React.useState(null)
  const [saladProbing, setSaladProbing] = React.useState(false)
  const saladProbeSeqRef = React.useRef(0)
  const [vastPreview, setVastPreview] = React.useState(defaultVastPreview)
  const [vastPreviewing, setVastPreviewing] = React.useState(false)
  const [localGpuProbe, setLocalGpuProbe] = React.useState(null)
  const [localGpuTuningResetting, setLocalGpuTuningResetting] = React.useState(false)
  const localGpuConfigQuery = useLocalGpuConfigQuery()
  const localHardwareQuery = useLocalHardwareQuery()
  const probeLocalGpuMutation = useProbeLocalGpuConfigMutation()
  const saveLocalGpuConfigMutation = useSaveLocalGpuConfigMutation()
  const localGpuView = localGpuConfigQuery.data ? normalizeLocalGpuView(localGpuConfigQuery.data) : null
  const localGpuHardware = localHardwareQuery.data ?? null
  const localGpuProbing = probeLocalGpuMutation.isPending
  const [statsView, setStatsView] = React.useState(null)
  const [statsWideOpen, setStatsWideOpen] = React.useState(false)
  const [statsRefreshKey, setStatsRefreshKey] = React.useState(0)
  const statsWideOpenerRef = React.useRef(null)
  const reportStats = React.useCallback((state) => setStatsView(state), [])
  // 设置与宿主快照共用 Query 缓存：读走 query、写走 mutation，抽屉里的 form 只是编辑草稿。
  const runtimeSettingsQuery = useRuntimeSettingsQuery()
  const appSettingsQuery = useAppSettingsQuery()
  const saveAppSettingsMutation = useSaveAppSettingsMutation()
  const saveRuntimeSettingsMutation = useSaveRuntimeSettingsMutation()
  const workerProbeMutation = useProbeWorkerMutation()
  const saladProbeMutation = useProbeSaladMutation()
  const vastPreviewMutation = useVastSettingsPreviewMutation()
  const llmModelsMutation = useLlmModelsMutation()
  const refreshLocalGpuState = React.useCallback(async () => {
    try {
      await localGpuConfigQuery.refetch()
    } catch {}
    try {
      compute?.refreshState?.()
    } catch {}
  }, [compute?.refreshState, localGpuConfigQuery])
  const gpuSetup = useLocalGpuSetup({ onReady: refreshLocalGpuState })
  const localGpuSetup = gpuSetup.setup
  const localGpuSetupWorking = gpuSetup.working
  const [llmModels, setLlmModels] = React.useState([])
  const [llmModelsLoading, setLlmModelsLoading] = React.useState(false)
  const [llmModelsError, setLlmModelsError] = React.useState(null)
  const [llmModelsSource, setLlmModelsSource] = React.useState('')
  const [llmModelsWarning, setLlmModelsWarning] = React.useState('')
  const modelFetchKeyRef = React.useRef('')

  // 运行设置：Query 数据 → 编辑表单。reloadKey 变化时 refetch 一次。
  const runtimeSettings = runtimeSettingsQuery.data ?? null
  // 已应用过的服务端快照：保存成功后会写回同一份数据，这里靠引用比较跳过二次重置，
  // 否则「保存算力页」会把助手页未保存的草稿一起冲掉。
  const appliedRuntimeRef = React.useRef(null)
  const applyRuntimeSettings = React.useCallback((next) => {
    appliedRuntimeRef.current = next
    setView(next)
    const base = formFromSettings(next)
    const targetProvider = ui?.settingsTarget?.provider
    const merged =
      defaultDraft && typeof defaultDraft === 'object' ? { ...base, ...defaultDraft } : base
    setForm(targetProvider ? { ...merged, provider: targetProvider } : merged)
    setStatus('ready')
  }, [defaultDraft, ui?.settingsTarget?.provider])

  React.useEffect(() => {
    if (runtimeSettingsQuery.isPending) {
      setStatus('loading')
      setLoadError(null)
      return
    }
    if (runtimeSettingsQuery.isError || !runtimeSettings) {
      setStatus('error')
      setLoadError({
        code: runtimeSettingsQuery.error?.code || 'internal_error',
        message: runtimeSettingsQuery.error?.message || '',
      })
      return
    }
    if (appliedRuntimeRef.current === runtimeSettings) return
    applyRuntimeSettings(runtimeSettings)
  }, [runtimeSettings, runtimeSettingsQuery.isPending, runtimeSettingsQuery.isError, runtimeSettingsQuery.error, applyRuntimeSettings])

  React.useEffect(() => {
    if (reloadKey === 0) return
    void runtimeSettingsQuery.refetch()
  }, [reloadKey, runtimeSettingsQuery])

  // 应用设置：Query 数据 → 各页签编辑表单。
  const appSettings = appSettingsQuery.data ?? null
  const appliedAppRef = React.useRef(null)
  const applyAppSettings = React.useCallback((next) => {
    appliedAppRef.current = next
    setAppView(next)
    setLlmForm(llmFormOf(next))
    setUiForm(uiFormOf(next))
    setExperimentalForm(experimentalFormOf(next))
    setWorkerForm(workerFormOf(next))
    setSaladForm(saladFormOf(next))
    setVastForm(vastFormOf(next))
    const baseImageApi = imageApiFormOf(next)
    const targetVendor = ui?.settingsTarget?.vendor
    setImageApiForm(
      targetVendor
        ? { ...baseImageApi, ...imageApiVendorSwitchPatch(targetVendor, next.imageApi) }
        : baseImageApi,
    )
    setAppStatus('ready')
  }, [ui?.settingsTarget?.vendor])

  React.useEffect(() => {
    if (appSettingsQuery.isPending) {
      setAppStatus('loading')
      setAppLoadError(null)
      return
    }
    if (appSettingsQuery.isError || !appSettings) {
      setAppStatus('error')
      setAppLoadError({
        code: appSettingsQuery.error?.code || 'internal_error',
        message: appSettingsQuery.error?.message || '',
      })
      return
    }
    if (appliedAppRef.current === appSettings) return
    applyAppSettings(appSettings)
  }, [appSettings, appSettingsQuery.isPending, appSettingsQuery.isError, appSettingsQuery.error, applyAppSettings])

  React.useEffect(() => {
    if (appReloadKey === 0) return
    void appSettingsQuery.refetch()
  }, [appReloadKey, appSettingsQuery])

  // 本机 GPU 配置与硬件由 Query 负责首读；这里只触发一次下载状态探测。
  const refreshGpuSetup = gpuSetup.refresh
  React.useEffect(() => {
    void refreshGpuSetup()
  }, [refreshGpuSetup])

  useFocusTrap({
    panelRef,
    initialFocusRef: closeRef,
    returnFocusRef: openerRef,
    onClose: exiting ? undefined : requestClose,
  })

  React.useEffect(() => {
    if (closeRequested) keepEditingRef.current?.focus()
  }, [closeRequested])

  function patchForm(patch) {
    setSaveError(null)
    setForm((previous) => (previous ? { ...previous, ...patch } : previous))
  }

  function patchLlmForm(patch) {
    setLlmError(null)
    if (patch && patch.selectProvider === true) {
      const { selectProvider: _ignored, ...rest } = patch
      setLlmForm((previous) =>
        previous ? { ...previous, ...providerSwitchPatch(appView, rest.provider) } : previous,
      )
      modelFetchKeyRef.current = ''
      setLlmModels([])
      setLlmModelsLoading(false)
      setLlmModelsError(null)
      setLlmModelsSource('')
      setLlmModelsWarning('')
      return
    }
    setLlmForm((previous) => (previous ? { ...previous, ...patch } : previous))
  }

  function patchWorkerForm(patch) {
    setSaveError(null)
    setWorkerForm((previous) => (previous ? { ...previous, ...patch } : previous))
    setWorkerProbe(null)
  }

  function patchSaladForm(patch) {
    setSaveError(null)
    setSaladForm((previous) => (previous ? { ...previous, ...patch } : previous))
    const connectionChanged =
      'org' in patch || 'project' in patch || 'apiKey' in patch || 'clearApiKey' in patch
    if (connectionChanged) {
      saladProbeSeqRef.current += 1
      setSaladProbing(false)
      setSaladProbe(null)
    }
  }

  function patchVastForm(patch) {
    setSaveError(null)
    setVastForm((previous) => (previous ? { ...previous, ...patch } : previous))
    // 偏好 / 预算变化后旧试算结果不再成立，清掉以便重新试算。
    setVastPreview(null)
  }

  async function testLocalGpu() {
    if (localGpuProbing) return
    setLocalGpuProbe(null)
    try {
      const [probe] = await Promise.all([
        probeLocalGpuMutation.mutateAsync({}),
        localHardwareQuery.refetch(),
      ])
      setLocalGpuProbe(probe && Object.keys(probe).length > 0 ? probe : { ok: true, errors: [], warnings: [] })
    } catch (cause) {
      const failure = normalizeError(cause)
      setLocalGpuProbe({
        ok: false,
        errors: [failure.message || t('studio.settings.localGpu.probeFailed')],
        warnings: [],
      })
    }
  }

  async function prepareLocalGpu() {
    if (localGpuSetupWorking || localGpuProbing || saving) return
    const result = await gpuSetup.start()
    if (!result?.ok || !result.setup) return
    await refreshLocalGpuState()
  }

  async function cancelLocalGpuSetup() {
    if (localGpuSetupWorking) return
    await gpuSetup.cancel()
  }

  async function resetLocalGpuRuntimeTuning() {
    if (localGpuTuningResetting) return
    setLocalGpuTuningResetting(true)
    setSaveError(null)
    try {
      await saveLocalGpuConfigMutation.mutateAsync({ resetRuntimeTuning: true })
      try {
        compute?.refreshState?.()
      } catch {}
    } catch (cause) {
      const failure = normalizeError(cause)
      setSaveError({
        code: failure.code,
        message: failure.message || t('studio.settings.localGpu.resetTuningFailed'),
      })
    } finally {
      setLocalGpuTuningResetting(false)
    }
  }

  /**
   * 商业生图 API 表单补丁：切换服务商时同时重置模型 / 端点 / Key 输入，
   * 避免把上一家的模型 id 或凭据带到新服务商下。
   */
  function patchImageApiForm(patch) {
    setSaveError(null)
    setImageApiForm((previous) => {
      if (!previous) return previous
      if (patch && typeof patch.vendor === 'string') {
        return { ...previous, ...imageApiVendorSwitchPatch(patch.vendor, appView?.imageApi) }
      }
      return { ...previous, ...patch }
    })
  }

  /** 测试连接：直接打 /api/worker/probe；未保存的地址 / Token 也能先验证。 */
  async function testWorker() {
    if (!workerForm || workerProbeMutation.isPending) return
    setWorkerProbing(true)
    setWorkerProbe(null)
    const result = await workerProbeMutation
      .mutateAsync({ endpointUrl: workerForm.endpointUrl, token: workerForm.token })
      .catch((cause) => ({ probe: null, failure: normalizeError(cause, 'worker_unreachable') }))
    setWorkerProbing(false)
    if (result.probe) {
      setWorkerProbe(result.probe)
      return
    }
    setWorkerProbe({
      ok: false,
      phase: null,
      protocolVersion: null,
      hardware: null,
      capabilities: null,
      modelId: null,
      error: {
        code: result.failure?.code || 'worker_unreachable',
        message: result.failure?.message || '',
      },
    })
  }

  /** Salad 连接测试：可用未保存的 Key / org / project，只读查询配额。 */
  async function testSalad(override = null) {
    if (!saladForm) return
    const nextOrg = override && typeof override.org === 'string' ? override.org : saladForm.org
    const nextProject =
      override && typeof override.project === 'string' ? override.project : saladForm.project
    const nextApiKey =
      override && typeof override.apiKey === 'string' ? override.apiKey : saladForm.apiKey
    const seq = saladProbeSeqRef.current + 1
    saladProbeSeqRef.current = seq
    setSaladProbing(true)
    setSaladProbe(null)
    const result = await saladProbeMutation
      .mutateAsync({ apiKey: nextApiKey, org: nextOrg, project: nextProject })
      .catch((cause) => ({ probe: null, failure: normalizeError(cause, 'remote_error') }))
    if (saladProbeSeqRef.current !== seq) return
    setSaladProbing(false)
    if (result.probe) {
      setSaladProbe(result.probe)
      return
    }
    setSaladProbe({
      ok: false,
      error: {
        code: result.failure?.code || 'remote_error',
        message: result.failure?.message || '',
      },
    })
  }

  /** Vast 实时试算：只读查询 Top-K 与空池反推预算，不创建实例、不产生费用。 */
  async function testVastPreview() {
    if (!vastForm || vastPreviewMutation.isPending) return
    setVastPreviewing(true)
    setVastPreview(null)
    const presetId = form && form.presetId ? form.presetId : ''
    const result = await vastPreviewMutation
      .mutateAsync({
        apiKey: vastForm.apiKey,
        presetId,
        preference: vastForm.preference,
        maxHourlyBudget: vastForm.maxHourlyBudget,
        sessionMode: vastForm.sessionMode,
        minReliability: vastForm.minReliability,
      })
      .catch((cause) => ({ preview: null, failure: normalizeError(cause, 'remote_error') }))
    setVastPreviewing(false)
    // Host 恒以 HTTP 200 + { ok, preview } 返回：`preview.ok` 为 false 时带空池反推预算。
    if (result.preview && (result.preview.ok === true || result.preview.ok === false)) {
      setVastPreview(result.preview)
      return
    }
    setVastPreview({
      ok: false,
      error: {
        code: result.failure?.code || 'remote_error',
        message: result.failure?.message || '',
      },
    })
  }

  async function fetchModels() {
    if (!llmForm || llmModelsMutation.isPending) return
    const key = `${llmForm.provider}|${llmForm.baseUrl || ''}|${llmForm.apiKey ? 'typed' : 'saved'}`
    modelFetchKeyRef.current = key
    setLlmModelsLoading(true)
    setLlmModelsError(null)
    setLlmModelsWarning('')
    try {
      const data = await llmModelsMutation.mutateAsync({
        provider: llmForm.provider,
        baseUrl: llmForm.baseUrl,
        apiKey: llmForm.apiKey,
      })
      if (modelFetchKeyRef.current !== key) return
      setLlmModels(data.models)
      setLlmModelsSource(data.source)
      setLlmModelsWarning(data.warning)
    } catch (cause) {
      if (modelFetchKeyRef.current !== key) return
      setLlmModels([])
      setLlmModelsSource('')
      setLlmModelsError(normalizeError(cause))
    } finally {
      if (modelFetchKeyRef.current === key) setLlmModelsLoading(false)
    }
  }

  const validation = form ? validateSettingsForm(form) : { ok: true, errors: [], localModels: {} }
  const payload = form && view ? buildSettingsPayload(form, view) : {}
  const computeDirty = hasSettingsChanges(payload)
  const workerPatch = workerForm && appView ? buildWorkerPatch(workerForm, appView) : {}
  const workerDirty = hasAppSettingsChanges(workerPatch)
  const imageApiPatch = imageApiForm && appView ? buildImageApiPatch(imageApiForm, appView) : {}
  const imageApiDirty = hasAppSettingsChanges(imageApiPatch)
  const saladPatch = saladForm && appView ? buildSaladPatch(saladForm, appView) : {}
  const saladDirty = hasAppSettingsChanges(saladPatch)
  const vastPatch = vastForm && appView ? buildVastPatch(vastForm, appView) : {}
  const vastDirty = hasAppSettingsChanges(vastPatch)
  // 私有 Worker 的地址 / Token 与商业生图 API 的服务商 / Key 都走 /api/app-settings
  // （全局加密凭据），本机 GPU 配置走 /api/local-gpu/config，其余算力项走 /api/settings。
  const workerNeedsAppView = Boolean(
    form &&
      (form.provider === 'private-worker' ||
        form.provider === 'cloud-api' ||
        form.provider === 'salad' ||
        form.provider === 'vast'),
  )
  const canSaveCompute =
    status === 'ready' &&
    Boolean(form) &&
    !saving &&
    (computeDirty || workerDirty || imageApiDirty || saladDirty || vastDirty) &&
    validation.ok &&
    (!workerNeedsAppView || appStatus === 'ready')
  const tokenSource = view ? t(hfTokenSourceKey(view.hfTokenSource)) : ''
  const civitaiKeySource = view ? t(civitaiApiKeySourceKey(view.civitaiApiKeySource)) : ''

  const llmPatch = llmForm && appView ? buildLlmPatch(llmForm, appView) : {}
  const assistantDirty = hasAppSettingsChanges(llmPatch)
  const canSaveAssistant = appStatus === 'ready' && Boolean(llmForm) && !llmSaving && assistantDirty
  const computeHasChanges = computeDirty || workerDirty || imageApiDirty || saladDirty || vastDirty
  const auxiliaryHasChanges = Object.values(auxiliary).some((state) => state.dirty)
  const auxiliaryBusy = Object.values(auxiliary).some((state) => state.busy)
  const auxiliaryCanSave = Object.values(auxiliary).every((state) => !state.dirty || state.canSave)
  const hasUnsavedChanges = computeHasChanges || assistantDirty || auxiliaryHasChanges
  const anySaving = saving || llmSaving || uiSaving || experimentalSaving || closeWorking || auxiliaryBusy

  React.useEffect(() => {
    if (!hasUnsavedChanges) return undefined
    const protect = (event) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', protect)
    return () => window.removeEventListener('beforeunload', protect)
  }, [hasUnsavedChanges])

  function keepEditing() {
    pendingWorkshopRef.current = null
    setCloseRequested(false)
    closeRef.current?.focus()
  }

  function requestClose() {
    // 宽屏性能弹层叠在设置之上时，Esc / 遮罩点击只关弹层（由它自己的焦点陷阱处理），
    // 不能顺带把整个设置抽屉也关掉。
    if (statsWideOpen) return
    if (
      saveLockRef.current ||
      anySaving ||
      Object.values(auxiliaryRef.current).some((state) => state.busy) ||
      exiting
    )
      return
    if (closeRequested) {
      keepEditing()
      return
    }
    if (hasUnsavedChanges) setCloseRequested(true)
    else finishClose()
  }

  async function saveAndClose() {
    if (anySaving || saveLockRef.current) return
    if ((computeHasChanges && !canSaveCompute) || (assistantDirty && !canSaveAssistant)) return
    if (!auxiliaryCanSave) return
    setCloseWorking(true)
    try {
      if (computeHasChanges && !(await submit())) {
        setActiveTab('compute')
        setCloseRequested(false)
        return
      }
      if (assistantDirty && !(await submitLlm())) {
        setActiveTab('assistant')
        setCloseRequested(false)
        return
      }
      for (const [tab, state] of Object.entries(auxiliaryRef.current)) {
        if (state.dirty && !(await state.save())) {
          setActiveTab(tab)
          setCloseRequested(false)
          return
        }
      }
      finishClose()
    } finally {
      setCloseWorking(false)
    }
  }

  async function submit() {
    if (!canSaveCompute || saveLockRef.current) return false
    saveLockRef.current = true
    setSaving(true)
    setSaveError(null)

    // 四个应用设置分组可能需要依次保存：每个都会返回完整的脱敏视图，
    // 后者覆盖前者，因此顺序执行而不是并发（服务端是读-改-写，并发会互相覆盖）。
    const appPatches = [
      workerDirty ? { patch: workerPatch, apply: (next) => { setAppView(next); setWorkerForm(workerFormOf(next)); setWorkerProbe(null) } } : null,
      imageApiDirty ? { patch: imageApiPatch, apply: (next) => { setAppView(next); setImageApiForm(imageApiFormOf(next)) } } : null,
      saladDirty ? { patch: saladPatch, apply: (next) => { saladProbeSeqRef.current += 1; setAppView(next); setSaladForm(saladFormOf(next)); setSaladProbing(false); setSaladProbe(null) } } : null,
      vastDirty ? { patch: vastPatch, apply: (next) => { setAppView(next); setVastForm(vastFormOf(next)); setVastPreview(null) } } : null,
    ].filter(Boolean)

    try {
      for (const entry of appPatches) {
        const next = await saveAppSettingsMutation.mutateAsync(entry.patch)
        entry.apply(next)
      }
      if (computeDirty) {
        // mutation 成功后失效 settings / app-settings / state 三个域；
        // 上面的 effect 会在新数据到达时把 view 与 form 重置为服务端口径。
        await saveRuntimeSettingsMutation.mutateAsync(payload)
      }
    } catch (cause) {
      saveLockRef.current = false
      setSaving(false)
      setSaveError(normalizeError(cause))
      return false
    }
    // 只改了生图 API 的服务商 / 模型或本机 GPU 路径时也要刷新宿主快照：/state 会同步最新 configuredProviders 与 localGpu。
    if (
      typeof onSaved === 'function' &&
      (computeDirty || workerDirty || imageApiDirty || saladDirty || vastDirty)
    )
      void onSaved()

    saveLockRef.current = false
    setSaving(false)
    setSavedTabs((previous) => ({ ...previous, compute: true }))
    if (ui && typeof ui.showToast === 'function') ui.showToast(t('studio.settings.saved'))
    return true
  }

  async function submitLlm() {
    if (!canSaveAssistant || saveLockRef.current) return false
    saveLockRef.current = true
    setLlmSaving(true)
    setLlmError(null)
    let next
    try {
      next = await saveAppSettingsMutation.mutateAsync(llmPatch)
    } catch (cause) {
      saveLockRef.current = false
      setLlmSaving(false)
      setLlmError(normalizeError(cause))
      return false
    }
    saveLockRef.current = false
    setLlmSaving(false)
    setAppView(next)
    setLlmForm(llmFormOf(next))
    setUiForm(uiFormOf(next))
    modelFetchKeyRef.current = ''
    setSavedTabs((previous) => ({ ...previous, assistant: true }))
    if (ui && typeof ui.showToast === 'function') ui.showToast(t('settings.llm.saved'))
    return true
  }

  async function changeUi(next) {
    if (!uiForm || anySaving || saveLockRef.current) return
    const target = { ...uiForm, ...next }
    setUiForm(target)
    setUiError(null)
    const patch = buildUiPatch(target)
    if (!hasAppSettingsChanges(patch)) return
    saveLockRef.current = true
    setUiSaving(true)
    let nextView
    try {
      nextView = await saveAppSettingsMutation.mutateAsync(patch)
    } catch (cause) {
      saveLockRef.current = false
      setUiSaving(false)
      setUiError(normalizeError(cause))
      setUiForm(uiFormOf(appView || {}))
      return
    }
    saveLockRef.current = false
    setUiSaving(false)
    setAppView(nextView)
    setUiForm(uiFormOf(nextView))
    setLlmForm((previous) => previous || llmFormOf(nextView))
    setSavedTabs((previous) => ({ ...previous, appearance: true }))
    if (ui && typeof ui.showToast === 'function') ui.showToast(t('settings.ui.saved'))
    if (typeof onAppearanceChange === 'function') {
      onAppearanceChange({ lang: nextView.ui.lang, theme: nextView.ui.theme, skin: nextView.ui.skin })
    } else {
      setLanguage(nextView.ui.lang)
    }
  }

  async function changeExperimental(next) {
    if (!experimentalForm || anySaving || saveLockRef.current) return
    const target = { ...experimentalForm, ...next }
    setExperimentalForm(target)
    setExperimentalError(null)
    const patch = buildExperimentalPatch(target)
    if (!hasAppSettingsChanges(patch)) return
    saveLockRef.current = true
    setExperimentalSaving(true)
    let nextView
    try {
      nextView = await saveAppSettingsMutation.mutateAsync(patch)
    } catch (cause) {
      saveLockRef.current = false
      setExperimentalSaving(false)
      setExperimentalError(normalizeError(cause))
      setExperimentalForm(experimentalFormOf(appView || {}))
      return
    }
    saveLockRef.current = false
    setExperimentalSaving(false)
    appliedAppRef.current = nextView
    setAppView(nextView)
    setExperimentalForm(experimentalFormOf(nextView))
    setLlmForm((previous) => previous || llmFormOf(nextView))
    setSavedTabs((previous) => ({ ...previous, experimental: true }))
    if (ui && typeof ui.showToast === 'function') ui.showToast(t('settings.experimental.saved'))
  }

  function renderComputeLoadError() {
    return (
      <div className="ofs-settings-error-state">
        <p className="ofs-settings-error" role="alert">
          {t('studio.settings.loadFailed')}
          {loadError && (loadError.code || loadError.message)
            ? ` · ${settingsErrorText(t, loadError)}`
            : ''}
        </p>
        <button
          type="button"
          className="ofs-chip"
          onClick={() => setReloadKey((value) => value + 1)}
        >
          {t('studio.settings.retry')}
        </button>
      </div>
    )
  }

  const activeTabMeta = SETTINGS_TABS.find((tab) => tab.id === activeTab) || SETTINGS_TABS[0]
  const tabDirty = {
    assistant: assistantDirty,
    mcp: false,
    compute: computeDirty || workerDirty || imageApiDirty || saladDirty || vastDirty,
    stats: false,
    'local-models': auxiliary['local-models']?.dirty,
    appearance: false,
    experimental: false,
    update: auxiliary.update?.dirty,
  }

  const showFooter =
    closeRequested ||
    (activeTab === 'assistant' && appStatus === 'ready') ||
    (activeTab === 'compute' && status === 'ready')
  const footerSaving = activeTab === 'assistant' ? llmSaving : saving
  const footerCanSave = activeTab === 'assistant' ? canSaveAssistant : canSaveCompute
  const footerSaveLabel = footerSaving
    ? t('studio.settings.saving')
    : activeTab === 'assistant'
      ? t('settings.llm.save')
      : t('studio.settings.save')
  const footerSaveHandler = activeTab === 'assistant' ? submitLlm : submit
  const footerError = activeTab === 'assistant' ? llmError : saveError
  const saveStatusKey = footerSaving
    ? 'studio.settings.saving'
    : footerError
      ? 'studio.settings.saveFailedStatus'
      : tabDirty[activeTab]
        ? 'studio.settings.unsaved'
        : savedTabs[activeTab]
          ? 'studio.settings.savedStatus'
          : 'studio.settings.unchanged'

  return (
    <div
      className="ofs-settings"
      data-exiting={exiting ? 'true' : undefined}
      role="presentation"
      onClick={requestClose}
    >
      <div
        className="ofs-settings-panel"
        role="dialog"
        aria-modal="true"
        aria-label={t('studio.settings.title')}
        ref={panelRef}
        onClick={(event) => event.stopPropagation()}
      >
        <aside className="ofs-settings-sidebar">
          <div className="ofs-settings-sidebar-head">
            <span className="ofs-settings-title">{t('studio.settings.title')}</span>
          </div>
          <nav className="ofs-settings-nav" ref={navRef} aria-label={t('studio.settings.title')}>
            <span className="ofs-settings-nav-thumb" aria-hidden="true" />
            {SETTINGS_TABS.map((tab) => {
              const isOn = activeTab === tab.id
              return (
                <button
                  key={tab.id}
                  type="button"
                  data-settings-tab={tab.id}
                  data-thumb-active={isOn ? 'true' : undefined}
                  aria-current={isOn ? 'page' : undefined}
                  className={`ofs-settings-nav-item${isOn ? ' is-on' : ''}`}
                  onClick={() => {
                    pendingWorkshopRef.current = null
                    if (tab.id !== activeTab) hasSwitchedTabRef.current = true
                    setCloseRequested(false)
                    setVisitedTabs((previous) => new Set([...previous, tab.id]))
                    setActiveTab(tab.id)
                  }}
                >
                  <Icon name={tab.icon} size={15} />
                  <span className="ofs-grow">{t(tab.labelKey)}</span>
                  {tabDirty[tab.id] ? (
                    <span
                      className="ofs-dot is-warn"
                      role="img"
                      aria-label={t('studio.settings.unsaved')}
                      title={t('studio.settings.unsaved')}
                    />
                  ) : null}
                </button>
              )
            })}
          </nav>
        </aside>

        <div className="ofs-settings-main">
          <header className="ofs-settings-head">
            <h2 className="ofs-settings-head-title">{t(activeTabMeta.labelKey)}</h2>
            <span className="ofs-grow" />
            <button
              ref={closeRef}
              type="button"
              className="ofs-icon-btn"
              onClick={requestClose}
              disabled={anySaving}
              title={t('studio.settings.close')}
              aria-label={t('studio.settings.close')}
            >
              <Icon name="close" size={16} />
            </button>
          </header>

          <div className="ofs-settings-body">
            <fieldset
              key={activeTab}
              disabled={anySaving}
              className="ofs-settings-pane-wrap"
              data-pane-enter={hasSwitchedTabRef.current ? 'true' : undefined}
            >
              {activeTab === 'assistant' ? (
                <SettingsLlmSection
                  t={t}
                  status={appStatus}
                  loadError={appLoadError}
                  onRetry={() => setAppReloadKey((value) => value + 1)}
                  view={appView}
                  form={llmForm}
                  onPatch={patchLlmForm}
                  models={llmModels}
                  modelsLoading={llmModelsLoading}
                  modelsError={llmModelsError}
                  modelsSource={llmModelsSource}
                  modelsWarning={llmModelsWarning}
                  onFetchModels={fetchModels}
                />
              ) : null}

              {activeTab === 'mcp' ? (
                <SettingsMcpSection
                  t={t}
                  copyText={copyText || (ui && ui.copyText) || null}
                  showToast={ui && typeof ui.showToast === 'function' ? ui.showToast : null}
                />
              ) : null}

              {activeTab === 'compute' ? (
                <>
                  {status === 'loading' ? (
                    <p className="ofs-settings-note">{t('studio.settings.loading')}</p>
                  ) : null}
                  {status === 'error' ? renderComputeLoadError() : null}
                  {status === 'ready' && form ? (
                    <SettingsForm
                      t={t}
                      view={view}
                      form={form}
                      patchForm={patchForm}
                      validation={validation}
                      tokenSource={tokenSource}
                      civitaiKeySource={civitaiKeySource}
                      advancedOpen={advancedOpen}
                      focusToken={ui?.settingsTarget?.field === 'hfToken'}
                      focusCivitaiKey={ui?.settingsTarget?.field === 'civitaiApiKey'}
                      onToggleAdvanced={() => setAdvancedOpen((value) => !value)}
                      colabAuth={colabAuth}
                      colabLogin={colabLogin}
                      copyText={copyText || (ui && ui.copyText) || null}
                      worker={workerForm}
                      workerView={appView && appView.worker ? appView.worker : null}
                      workerProbe={workerProbe}
                      workerProbing={workerProbing}
                      patchWorkerForm={patchWorkerForm}
                      onProbeWorker={testWorker}
                      imageApi={imageApiForm}
                      imageApiView={appView && appView.imageApi ? appView.imageApi : null}
                      patchImageApi={patchImageApiForm}
                      salad={saladForm}
                      saladView={appView && appView.salad ? appView.salad : null}
                      saladProbe={saladProbe}
                      saladProbing={saladProbing}
                      patchSalad={patchSaladForm}
                      onProbeSalad={testSalad}
                      vast={vastForm}
                      vastView={appView && appView.vast ? appView.vast : null}
                      vastPreview={vastPreview}
                      vastPreviewing={vastPreviewing}
                      patchVast={patchVastForm}
                      onPreviewVast={testVastPreview}
                      localGpuView={localGpuView}
                      localGpuProbe={localGpuProbe}
                      localGpuProbing={localGpuProbing}
                      localGpuHardware={localGpuHardware}
                      localGpuSetup={localGpuSetup}
                      localGpuSetupWorking={localGpuSetupWorking}
                      saving={saving}
                      onProbeLocalGpu={testLocalGpu}
                      onPrepareLocalGpu={prepareLocalGpu}
                      onCancelLocalGpuSetup={cancelLocalGpuSetup}
                      onResetLocalGpuRuntimeTuning={resetLocalGpuRuntimeTuning}
                      resettingLocalGpuRuntimeTuning={localGpuTuningResetting}
                      onOpenLocalModels={() => {
                        pendingWorkshopRef.current = null
                        if (activeTab !== 'local-models') hasSwitchedTabRef.current = true
                        setCloseRequested(false)
                        setVisitedTabs((previous) => new Set([...previous, 'local-models']))
                        setActiveTab('local-models')
                      }}
                    />
                  ) : null}
                </>
              ) : null}

              {activeTab === 'stats' ? (
                <SettingsStatsSection
                  t={t}
                  refreshKey={statsRefreshKey}
                  telemetryEnabled={
                    uiForm
                      ? uiForm.telemetryEnabled !== false && uiForm.telemetryActive !== false
                      : true
                  }
                  onView={reportStats}
                  onOpenWide={(event) => {
                    statsWideOpenerRef.current = event?.currentTarget ?? null
                    setStatsWideOpen(true)
                  }}
                />
              ) : null}

              {activeTab === 'appearance' ? (
                <SettingsUiSection
                  t={t}
                  status={appStatus}
                  loadError={appLoadError}
                  onRetry={() => setAppReloadKey((value) => value + 1)}
                  form={uiForm}
                  saving={uiSaving}
                  error={uiError}
                  saved={savedTabs.appearance === true}
                  onChange={changeUi}
                />
              ) : null}

              {activeTab === 'appearance' && props.onOpenOnboarding ? (
                <div className="ofs-settings-row ofs-onboarding-reopen">
                  <div>
                    <span className="ofs-settings-label">{t('onboarding.reopen.title')}</span>
                    <p className="ofs-settings-muted">{t('onboarding.reopen.description')}</p>
                  </div>
                  <button type="button" className="ofs-chip" onClick={props.onOpenOnboarding}>
                    {t('onboarding.reopen.action')}
                  </button>
                </div>
              ) : null}

              {activeTab === 'experimental' ? (
                <SettingsExperimentalSection
                  t={t}
                  status={appStatus}
                  loadError={appLoadError}
                  onRetry={() => setAppReloadKey((value) => value + 1)}
                  form={experimentalForm}
                  saving={experimentalSaving}
                  error={experimentalError}
                  saved={savedTabs.experimental === true}
                  onChange={changeExperimental}
                />
              ) : null}
            </fieldset>
            {visitedTabs.has('local-models') ? (
              <fieldset
                hidden={activeTab !== 'local-models'}
                disabled={saving || llmSaving || uiSaving}
                className="ofs-settings-pane-wrap"
              >
                <SettingsLocalModelsSection
                  t={t}
                  localGpu={localGpuView || compute?.localGpu || null}
                  hardware={localGpuHardware || compute?.hardware || null}
                  onLocalGpuChanged={refreshLocalGpuState}
                  onStateChange={reportLocalModels}
                  navigationBusy={anySaving}
                  onOpenWorkshop={
                    props.onOpenWorkshop
                      ? (tool, task) => {
                          pendingWorkshopRef.current = { tool, task }
                          requestClose()
                        }
                      : null
                  }
                />
              </fieldset>
            ) : null}
            {visitedTabs.has('update') ? (
              <fieldset
                hidden={activeTab !== 'update'}
                disabled={saving || llmSaving || uiSaving}
                className="ofs-settings-pane-wrap"
              >
                <SettingsUpdateSection
                  t={t}
                  status={appStatus}
                  view={appView}
                  onView={setAppView}
                  onRetry={() => setAppReloadKey((value) => value + 1)}
                  onStateChange={reportUpdate}
                />
              </fieldset>
            ) : null}
          </div>

          {showFooter ? (
            <footer className="ofs-settings-foot">
              {closeRequested ? (
                <>
                  <p className="ofs-settings-close-prompt" role="alert">
                    {t('studio.settings.closePrompt')}
                  </p>
                  <div className="ofs-settings-foot-actions">
                    <button
                      ref={keepEditingRef}
                      type="button"
                      className="ofs-chip"
                      disabled={anySaving}
                      onClick={keepEditing}
                    >
                      {t('studio.settings.keepEditing')}
                    </button>
                    <button
                      type="button"
                      className="ofs-chip"
                      disabled={anySaving}
                      onClick={finishClose}
                    >
                      {t('studio.settings.discard')}
                    </button>
                    <button
                      type="button"
                      className="ofs-btn is-primary ofs-settings-save"
                      aria-busy={anySaving}
                      disabled={
                        anySaving ||
                        !auxiliaryCanSave ||
                        (computeHasChanges && !canSaveCompute) ||
                        (assistantDirty && !canSaveAssistant)
                      }
                      onClick={saveAndClose}
                    >
                      {anySaving ? t('studio.settings.saving') : t('studio.settings.saveAndClose')}
                    </button>
                  </div>
                </>
              ) : (
                <>
                  {activeTab === 'compute' && !validation.ok ? (
                    <p className="ofs-settings-error" role="alert">
                      {formatText(t('studio.settings.invalid'), {
                        count: validation.errors.length,
                      })}
                    </p>
                  ) : null}
                  {activeTab === 'compute' && saveError ? (
                    <p className="ofs-settings-error" role="alert">
                      {settingsErrorText(t, saveError)}
                    </p>
                  ) : null}
                  {activeTab === 'assistant' && llmError ? (
                    <p className="ofs-settings-error" role="alert">
                      {t('settings.llm.saveFailed')}
                      {settingsErrorText(t, llmError) ? ` · ${settingsErrorText(t, llmError)}` : ''}
                    </p>
                  ) : null}
                  <span className="ofs-settings-save-state" role="status" aria-live="polite">
                    {savedTabs[activeTab] &&
                    !tabDirty[activeTab] &&
                    !footerSaving &&
                    !footerError ? (
                      <Icon name="check" size={13} />
                    ) : null}
                    {t(saveStatusKey)}
                  </span>
                  <div className="ofs-settings-foot-actions">
                    <button
                      type="button"
                      className="ofs-chip"
                      onClick={requestClose}
                      disabled={anySaving}
                    >
                      {t('studio.settings.cancel')}
                    </button>
                    <button
                      type="button"
                      className="ofs-btn is-primary ofs-settings-save"
                      disabled={!footerCanSave || anySaving}
                      aria-busy={footerSaving}
                      onClick={footerSaveHandler}
                    >
                      {footerSaveLabel}
                    </button>
                  </div>
                </>
              )}
            </footer>
          ) : null}
        </div>
      </div>
      {statsWideOpen && activeTab === 'stats' ? (
        <StatsWideModal
          t={t}
          summary={statsView?.summary ?? null}
          range={statsView?.range ?? '30d'}
          provider={statsView?.provider ?? ''}
          telemetryEnabled={
            uiForm ? uiForm.telemetryEnabled !== false && uiForm.telemetryActive !== false : true
          }
          onClose={() => setStatsWideOpen(false)}
          onCleared={() => {
            setStatsRefreshKey((key) => key + 1)
          }}
          showToast={ui && typeof ui.showToast === 'function' ? ui.showToast : null}
          returnFocusRef={statsWideOpenerRef}
        />
      ) : null}
    </div>
  )
}

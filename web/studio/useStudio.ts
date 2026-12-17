/**
 * 生图工作台的数据编排（薄组合层，Strict TS）。
 *
 * Wave 1.4 重构：原 2,396 行巨石 Hook 已按领域拆解为 10+ 独立 Strict TS 子 Hook
 * （FlyEffects / Queue / DraftSync / Generate / Navigation / ReferenceActions /
 * WorkshopActions / SessionPrep / Guidance / Cascade / DesktopNotifications / Utils），
 * 本文件仅负责宿主状态桥接与领域对象装配。
 */

import React from 'react'

import { resolveWorkshopCloudProvider } from '../../shared/workshop-compute.js'
import { getLanguage, translator } from '../i18n.js'
import { formatText } from '../logic/format.js'
import { hasBlankDraftContent } from '../logic/form.js'
import { isBareImportOf, isImportLockedOf, presetLabelOf } from '../logic/generate.js'
import { stateJobs } from '../logic/jobs.js'
import { modePresetCandidateOf, providerNameKeyOf } from '../logic/preset.js'
import { autoSwitchProviderOf } from '../logic/providerSelection.js'
import { useStudioHostState } from './HostStateContext.tsx'
import { useAppSettingsQuery } from '../query/useSettingsQueries.ts'
import { useConcatVideosMutation } from '../query/useVideoMutations.ts'
import { useImportImageMutation } from '../query/useImportMutations.ts'
import { useShotStripStore } from '../stores/useShotStripStore.ts'
import { useChatThread } from './hooks/useChatThread.js'
import { useDesktopNotifications } from './hooks/useDesktopNotifications.ts'
import { useImageTool } from './hooks/useImageTool.js'
import { useColabLogin, useKaggleLogin } from './hooks/useKaggleLogin.ts'
import { useProviderSelection } from './hooks/useProviderSelection.ts'
import { useReferenceSlot } from './hooks/useReferenceSlot.js'
import { useSessionControl } from './hooks/useSessionControl.js'
import { applyImagesRemovedCascade, applyWorkspaceChangedCascade } from './hooks/useStudioCascade.ts'
import { useStudioDraftSync } from './hooks/useStudioDraftSync.ts'
import { useStudioFlyEffects } from './hooks/useStudioFlyEffects.ts'
import { readSavedModePreset, useStudioForm } from './hooks/useStudioForm.js'
import { useStudioGenerate } from './hooks/useStudioGenerate.ts'
import { deriveStudioGuidance } from './hooks/useStudioGuidance.ts'
import { createStudioNavigation } from './hooks/useStudioNavigation.ts'
import { useStudioQueue } from './hooks/useStudioQueue.ts'
import { createStudioReferenceActions } from './hooks/useStudioReferenceActions.ts'
import { useStudioSessionPrep } from './hooks/useStudioSessionPrep.ts'
import { useStudioUi } from './hooks/useStudioUi.js'
import { useAlive } from './hooks/useStudioUtils.ts'
import { useStudioWorkshopActions } from './hooks/useStudioWorkshopActions.ts'
import { useWorkLibrary } from './hooks/useWorkLibrary.js'
import { readStudioDrafts, readStudioSession } from './sessionSnapshot.js'

export function useStudio(props?: Record<string, any>) {
  const t = translator(props)
  const propLanguage =
    props && props.t && typeof props.t.lang === 'string'
      ? String(props.t.lang).toLowerCase().startsWith('zh')
        ? 'zh'
        : 'en'
      : ''
  const isEn = propLanguage ? propLanguage === 'en' : getLanguage() !== 'zh'
  const host = useStudioHostState()
  const alive = useAlive()
  const state = host.state

  const savedSession = React.useMemo(() => readStudioSession() || readStudioDrafts(), [])
  const hasExplicitView = Boolean(
    props && (props.view === 'gallery' || props.view === 'studio' || props.view === 'workshop'),
  )
  const hasExplicitPanel = Boolean(
    props && (props.panelMode === 'chat' || props.panelMode === 'form' || props.panelMode === 'mesh3d'),
  )
  const hasExplicitWorkspace = Boolean(props && (props.workspaceMode === 'work' || props.workspaceMode === 'new_draft'))

  const initialPrompt = props && typeof props.initialPrompt === 'string' ? props.initialPrompt : ''
  const savedView = savedSession && typeof savedSession.view === 'string' ? savedSession.view : ''
  const initialView = hasExplicitView
    ? props?.view
    : savedView === 'gallery' || savedView === 'workshop'
      ? savedView
      : 'studio'
  const initialPanelMode = hasExplicitPanel
    ? props?.panelMode
    : savedSession && ['chat', 'mesh3d'].includes(savedSession.panelMode)
      ? savedSession.panelMode
      : 'form'
  const initialWorkspaceMode = hasExplicitWorkspace
    ? props?.workspaceMode
    : savedSession && savedSession.workspaceMode === 'work'
      ? 'work'
      : 'new_draft'
  const initialSelectedPath =
    !hasExplicitWorkspace && savedSession && typeof savedSession.selectedPath === 'string'
      ? savedSession.selectedPath
      : ''
  const initialNewDraftExplicit = !hasExplicitWorkspace && Boolean(savedSession && savedSession.newDraftExplicit)
  const initialNewDraftJobId =
    !hasExplicitWorkspace && typeof savedSession?.newDraftJobId === 'string' ? savedSession.newDraftJobId : ''

  const presets: any[] = Array.isArray(state?.presets) ? state.presets.filter((item: any) => item && item.id) : []
  const defaultPreset: string = (state && state.defaultPreset) || ''

  const ui = useStudioUi({
    t,
    initialView,
    initialPanelMode,
    initialCompareOpen: Boolean(props && props.initialCompareOpen),
    initialQueueOpen: Boolean(props && props.defaultQueueOpen),
  })
  const appSettingsQuery = useAppSettingsQuery()
  const experimental = React.useMemo(() => {
    const raw = (appSettingsQuery.data as { experimental?: { sketchControl?: unknown; spatial3dgs?: unknown } } | undefined)
      ?.experimental
    return {
      sketchControl: raw?.sketchControl === true,
      spatial3dgs: raw?.spatial3dgs === true,
    }
  }, [appSettingsQuery.data])
  const control = useSessionControl({ t, host, ui })
  const { switchProvider, waitForProvider, setVastSessionMode, saving: providerSaving } =
    useProviderSelection({ host, ui })
  const fly = useStudioFlyEffects()

  const kaggleLogin = useKaggleLogin({ t, ui, onDone: () => control.runProbe() })
  const colabLogin = useColabLogin({
    t,
    ui,
    onDone: () => {
      host.refresh()
      control.silentProbe()
    },
  })

  const provider: string = (state && state.provider) || (control.session && control.session.provider) || 'kaggle'
  const configuredProviderSet = new Set<string>(Array.isArray(state?.configuredProviders) ? state.configuredProviders : [])
  if (control.session?.provider && ['provisioning', 'connecting', 'warming', 'ready'].includes(control.session.state)) configuredProviderSet.add(control.session.provider)
  if (state?.colabAuth?.authorized === true) configuredProviderSet.add('colab')
  if (state?.privateWorker?.endpointUrl) configuredProviderSet.add('private-worker')
  if (state?.localGpu?.ok) configuredProviderSet.add('local-gpu')
  const workshopCloudProvider = resolveWorkshopCloudProvider({
    session: control.session,
    provider,
    configuredProviders: [...configuredProviderSet],
  })
  const localGpuPresets = Array.isArray(state?.localGpu?.configuredPresets) ? state.localGpu.configuredPresets : []
  const hfTokenConfigured: boolean | null =
    state && typeof state.hfTokenConfigured === 'boolean' ? state.hfTokenConfigured : null
  const civitaiApiKeyConfigured: boolean | null =
    state && typeof state.civitaiApiKeyConfigured === 'boolean' ? state.civitaiApiKeyConfigured : null

  const form = useStudioForm({
    t,
    isEn,
    alive,
    ui,
    preset: { presets, defaultPreset },
    provider,
    configuredProviders: [...configuredProviderSet],
    localGpuPresets,
    localGpu: state?.localGpu,
    runtimeSession: control.session,
    initialPrompt,
    initialSession: !initialPrompt ? savedSession : null,
  })

  // 延迟桥接 refs：消除域 hook 间的前向依赖
  const bridgeRef = React.useRef<Record<string, any>>({})

  const imageTool = useImageTool({
    t,
    alive,
    ui,
    presets,
    defaultPreset,
    provider,
    waitForProvider,
    getRunContext: () => ({ localGpu: state?.localGpu, session: control.session }),
    onBlocked: (c: any, p: any) => bridgeRef.current.showRunBlock?.(c, p),
    imageApi: (state && state.imageApi) || null,
    currentPresetId: form.form.presetId,
    currentForm: form.form,
    initialWorkDrafts: savedSession?.imageToolWorkDrafts || undefined,
    onSubmitted: (job: any, meta: any) => {
      if (job && job.id) bridgeRef.current.trackQueueJob?.(String(job.id))
      if (meta && typeof meta === 'object') {
        bridgeRef.current.chat?.mirrorTool({ job, tool: meta.tool, target: meta.target, body: meta.body })
      }
      fly.triggerQueueFly(fly.captureGenerateOriginRect(), { url: meta?.target?.url || '' })
      host.refresh()
    },
    shouldUseLocalUpscale: () => {
      const remoteSession = control.session
      const remoteReady = Boolean(
        remoteSession &&
          remoteSession.state === 'ready' &&
          remoteSession.provider &&
          remoteSession.provider !== 'local-gpu' &&
          remoteSession.provider !== 'cloud-api',
      )
      return !remoteReady
    },
    onLocalUpscaleQueued: (_job: any, meta: any) => {
      fly.triggerQueueFly(fly.captureGenerateOriginRect(), { url: meta?.target?.url || '' })
    },
    onLocalUpscaled: (entry: any) => {
      const target = entry && entry.image ? entry : null
      if (!target) return false
      ui.setView('studio')
      ui.setPanelMode('form')
      ui.setCompareOpen(false)
      ui.setZoom(false)
      bridgeRef.current.library?.selectImage?.(target)
      bridgeRef.current.library?.loadHistory?.()
      return true
    },
  })

  const chat = useChatThread({
    t,
    isEn,
    alive,
    ui,
    state,
    form,
    generate: (overrides: any, options?: any) => bridgeRef.current.generate?.(overrides, options),
    initialDraft: savedSession?.chatDraft || '',
    onPrepareCreation: () => bridgeRef.current.prepareAssistantCreation?.(),
    getProviderContext: () => ({
      provider,
      activeJob: control.activeJob || null,
      hfTokenConfigured,
      session: control.session || null,
    }),
    switchProvider,
    getStage: () => {
      const selected = bridgeRef.current.library?.selected || null
      const image = selected && selected.image ? selected.image : null
      const path = image && typeof image.path === 'string' ? image.path.trim() : ''
      if (!path) return null
      const item = selected.item && typeof selected.item === 'object' ? selected.item : null
      const params = item && item.params && typeof item.params === 'object' ? item.params : {}
      const wpRaw =
        (image && typeof image === 'object' ? (image as { workshopPerception?: unknown }).workshopPerception : null) ||
        (item && typeof item === 'object' ? (item as { workshopPerception?: unknown }).workshopPerception : null)
      const wpObj = wpRaw && typeof wpRaw === 'object' && !Array.isArray(wpRaw) ? (wpRaw as Record<string, unknown>) : null
      const workshopPerception =
        wpObj && typeof wpObj.scene === 'string' && wpObj.scene.trim()
          ? {
              scene: wpObj.scene.trim(),
              ...(Array.isArray(wpObj.recommendedTools)
                ? {
                    recommendedTools: wpObj.recommendedTools.filter(
                      (tool): tool is string => typeof tool === 'string' && tool.trim().length > 0,
                    ),
                  }
                : {}),
            }
          : undefined
      return {
        imagePath: path,
        presetId: params.presetId || (item && typeof item.presetId === 'string' ? item.presetId : ''),
        width: image.width ?? params.width,
        height: image.height ?? params.height,
        seed: isBareImportOf(selected) ? undefined : params.seed,
        prompt: isBareImportOf(selected)
          ? ''
          : params.prompt || (item && typeof item.prompt === 'string' ? item.prompt : ''),
        ...(workshopPerception ? { workshopPerception } : {}),
      }
    },
    onAgentDone: ({ images }: { images?: unknown[] } = {}) => {
      host.refresh()
      if (Array.isArray(images) && images.length > 0) bridgeRef.current.library?.loadHistory?.()
    },
  })

  const library = useWorkLibrary({
    t,
    alive,
    ui,
    state,
    initialWorkspaceMode,
    initialSelectedPath,
    initialNewDraftExplicit,
    initialNewDraftJobId,
    onImagesRemoved: (event: any) =>
      applyImagesRemovedCascade(
        { imageTool, form, library: bridgeRef.current.library, recallTarget: bridgeRef.current.recallTarget },
        event,
      ),
    onWorkspaceChanged: (event: any) =>
      applyWorkspaceChangedCascade(
        {
          ui,
          imageTool,
          form,
          chat,
          onResetWorkspaceExtras: () => {
            bridgeRef.current.resetWorkshopState?.()
            bridgeRef.current.clearPending?.()
            bridgeRef.current.clearFinishedQueue?.()
          },
          shotStrip: { closeAndClear: () => useShotStripStore.getState().closeAndClear() },
        },
        event,
      ),
  })

  const referenceSlot = useReferenceSlot({ t, alive, ui, form, library })
  const queueState = useStudioQueue({ state, control, imageTool, library, ui })
  const importImage = useImportImageMutation()
  const concatVideos = useConcatVideosMutation()

  const importLocked =
    library.selected?.image?.mediaType === 'mesh3d' ||
    library.selected?.image?.mediaType === 'spatial3dgs' ||
    isImportLockedOf(library.workspaceMode === 'work' ? library.selected : null, library.items)

  const nav = createStudioNavigation({
    t,
    alive,
    importImage: (input) => importImage.mutateAsync(input) as Promise<Record<string, any>>,
    concatVideos: (input) => concatVideos.mutateAsync(input),
    ui,
    form,
    library,
    imageTool,
    presets,
    provider,
    importLocked,
    removeQueueJob: queueState.removeQueueJob,
    dismissFinishedJobsForEntry: queueState.dismissFinishedJobsForEntry,
    dismissFinishedJobsForPath: queueState.dismissFinishedJobsForPath,
  })

  const gen = useStudioGenerate({
    t,
    alive,
    ui,
    host,
    state,
    control,
    form,
    chat,
    library,
    presets,
    provider,
    hfTokenConfigured,
    waitForProvider,
    trackQueueJob: queueState.trackQueueJob,
    captureGenerateOriginRect: fly.captureGenerateOriginRect,
    triggerQueueFly: fly.triggerQueueFly,
  })

  const sessionPrep = useStudioSessionPrep({
    t,
    alive,
    ui,
    host,
    state,
    control,
    form,
    presets,
    defaultPreset,
    provider,
    waitForProvider,
    showRunBlock: gen.showRunBlock,
  })

  const workshop = useStudioWorkshopActions({
    t,
    alive,
    props,
    ui,
    host,
    state,
    control,
    form,
    library,
    imageTool,
    presets,
    provider,
    getCompute: () => bridgeRef.current.compute,
    waitForProvider,
    trackQueueJob: queueState.trackQueueJob,
    reviewJob: nav.reviewJob,
    captureGenerateOriginRect: fly.captureGenerateOriginRect,
    triggerQueueFly: fly.triggerQueueFly,
  })

  const refs = createStudioReferenceActions({
    t,
    ui,
    form,
    library,
    imageTool,
    presets,
    provider,
    importLocked,
    entryByPath: nav.entryByPath,
    captureStagePrintRect: fly.captureStagePrintRect,
    triggerReferenceFly: fly.triggerReferenceFly,
  })
  // `stateJobs()` 每次都是新数组：放进 memo，避免草稿结算 effect 每帧空跑。
  const jobList = React.useMemo(() => stateJobs(state), [state])

  const draftSync = useStudioDraftSync({
    t,
    ui,
    form,
    chat,
    library,
    imageTool,
    presets,
    jobs: jobList,
    entryByPath: nav.entryByPath,
  })

  // 预览与测试用初始工具/参考图挂载
  const initialImageToolRef = React.useRef(false)
  const initialImageTool = props && typeof props.initialImageTool === 'string' ? props.initialImageTool : ''
  const openImageToolRef = React.useRef(imageTool.openTool)
  openImageToolRef.current = imageTool.openTool
  React.useEffect(() => {
    if (initialImageToolRef.current) return
    if (!initialImageTool || !library.selected || !library.selected.image || presets.length === 0) return
    initialImageToolRef.current = true
    openImageToolRef.current(initialImageTool, library.selected)
  }, [initialImageTool, library.selected, presets.length])

  const initialRefsDoneRef = React.useRef(false)
  const initialReferences = props && Array.isArray(props.initialReferences) ? props.initialReferences : null
  const patchFormRef = React.useRef(form.patchForm)
  patchFormRef.current = form.patchForm
  React.useEffect(() => {
    if (initialRefsDoneRef.current) return
    if (!initialReferences || initialReferences.length === 0 || presets.length === 0) return
    initialRefsDoneRef.current = true
    patchFormRef.current({ references: initialReferences })
  }, [initialReferences, presets.length])

  useDesktopNotifications({ state, t })

  const guidance = deriveStudioGuidance({ state, control, ui, t })
  const guidanceKey = guidance.key

  const retryHostUiRef = React.useRef(ui)
  retryHostUiRef.current = ui
  const retryHost = React.useCallback(() => {
    if (guidanceKey) retryHostUiRef.current.dismissGuidance(guidanceKey)
    else retryHostUiRef.current.setError(null)
    host.refresh()
  }, [guidanceKey, host.refresh])

  function applyModePreset(targetPreset: any, targetProvider = '') {
    if (!targetPreset || !targetPreset.id) return false
    const samePreset = targetPreset.id === form.form.presetId
    const needsProviderSwitch = Boolean(targetProvider && targetProvider !== provider)
    if (samePreset && !needsProviderSwitch) return false
    form.selectPreset(targetPreset, targetProvider ? { provider: targetProvider } : undefined)
    if (targetProvider) {
      void switchProvider(targetProvider).then((ok: boolean) => {
        if (ok) {
          ui.showToast(
            formatText(t('studio.preset.autoSwitchedProvider'), {
              provider: t(providerNameKeyOf(targetProvider)) || targetProvider,
              model: targetPreset.short || targetPreset.label || targetPreset.id,
            }),
          )
        }
      })
    }
    return true
  }

  function switchCreationMode(targetMode: string) {
    const mode = targetMode === 'video' ? 'video' : targetMode === 'mesh3d' ? 'mesh3d' : 'image'
    ui.setView('studio')
    if (mode === 'mesh3d') {
      if (
        library.workspaceMode === 'work' &&
        library.selected?.image?.mediaType === 'video' &&
        Array.isArray(form.form.references) &&
        form.form.references.length > 0
      ) {
        if (form.dirty || form.draftEditing) form.parkDraft()
        form.clearOrigin?.()
        form.patchForm({ references: [] })
      }
      ui.setPanelMode('mesh3d')
      ui.setZoom(false)
      ui.setCompareOpen(false)
      return true
    }
    if (ui.panelMode === 'mesh3d') ui.setPanelMode('form')
    if (form.creationMode === mode) return false
    const targetPreset = modePresetCandidateOf(presets, mode, {
      rememberedId: readSavedModePreset(mode),
      defaultPreset,
      provider,
      configuredProviders: sessionPrep.configuredProviders,
    })
    if (!targetPreset) return false
    const targetProvider = autoSwitchProviderOf(targetPreset, {
      provider,
      configuredProviders: sessionPrep.configuredProviders,
      session: control.session,
      imageApi: state?.imageApi,
      localGpu: state?.localGpu,
      variantId: form.form.variantId,
    })
    return applyModePreset(targetPreset, targetProvider)
  }

  const selectWorkImage = React.useCallback(
    (entry: any) => {
      ui.setCompareOpen(false)
      return library.selectImage(entry)
    },
    [library.selectImage, ui.setCompareOpen],
  )

  // 入口卡永远描述「新画布 / 当前未提交草稿」：看作品时只显示未提交的新画布草稿；
  // 已提交在途的任务由旁边的队列暗房卡承担，入口卡回到空画布，避免与队列卡重复展示。
  const blankDraft = form.blankDraft
  const parkedDraftForm = library.workspaceMode !== 'new_draft' && !blankDraft?.pendingJobId
    ? blankDraft?.form
    : null
  // 看作品又没有新草稿时，入口卡是「一张空的新画布」：沿用当前模型 / 画幅 /
  // 视频规格，但不带任何上一张作品的内容，避免卡片看起来像在描述当前作品。
  const draftCardForm = parkedDraftForm
    || (library.workspaceMode !== 'new_draft'
      ? { ...form.form, prompt: '', negative: '', references: [] }
      : form.form)
  const draftCardPreset = presets.find((item) => item.id === draftCardForm.presetId)
  const draftView = form.draftView
  const firstReference = Array.isArray(draftCardForm.references) ? draftCardForm.references[0] : null
  // 提交中（草稿槽挂着在途任务，或新画布已有排队任务）不标「未提交草稿」，也不给放弃入口。
  const blankJobInFlight = Boolean(
    (typeof blankDraft?.pendingJobId === 'string' && blankDraft.pendingJobId)
    || library.newDraftPending === true,
  )
  const blankHasContent = Boolean(blankDraft?.form && hasBlankDraftContent(blankDraft.form))
  const unsentOnCanvas = library.workspaceMode === 'new_draft'
    && !form.origin
    && (form.dirty || blankDraft?.editing === true)
  const unsentDraftVisible = !blankJobInFlight && (
    unsentOnCanvas ? hasBlankDraftContent(draftCardForm) : blankHasContent
  )

  const libraryView = React.useMemo(
    () => ({
      ...library,
      workspaceKey: state?.workspace?.current || '',
      selectImage: selectWorkImage,
      openMessage: nav.openPath,
      newDraftCard: {
        active: library.workspaceMode === 'new_draft' && !library.newDraftPending,
        explicit: library.newDraftExplicit === true,
        pending: library.newDraftPending === true,
        mediaType: draftCardPreset?.mediaType || draftCardForm.mediaType || 'image',
        ratio: draftCardForm.ratio || draftCardPreset?.video?.defaultRatio || '',
        resolution: draftCardForm.resolution || draftCardPreset?.video?.defaultResolution || '',
        width: draftCardForm.width,
        height: draftCardForm.height,
        presetLabel: draftCardPreset ? presetLabelOf(draftCardPreset) : '',
        prompt: draftCardForm.prompt,
        thumbnailUrl: typeof firstReference?.url === 'string' ? firstReference.url : '',
        thumbnailName: typeof firstReference?.name === 'string' ? firstReference.name : '',
        draft: unsentDraftVisible,
        discardable: unsentDraftVisible,
        draftFrom: '',
        draftFromSource: false,
        draftEditing: Boolean(draftView && draftView.editing && !form.origin),
      },
      workDrafts: draftSync.mergedWorkDrafts,
      clearWorkDraft: draftSync.clearAnyWorkDraft,
      workDraftSummary: draftSync.combinedWorkDraftSummary,
      importLocked,
    }),
    [
      library,
      state?.workspace?.current,
      selectWorkImage,
      nav.openPath,
      draftCardForm,
      draftCardPreset,
      unsentDraftVisible,
      firstReference,
      draftView,
      draftSync.mergedWorkDrafts,
      draftSync.clearAnyWorkDraft,
      draftSync.combinedWorkDraftSummary,
      importLocked,
      form.origin,
    ],
  )

  const compute = React.useMemo(
    () => ({
      ...control,
      cancelJob: queueState.cancelQueueJob,
      pendingJobs: queueState.pendingQueueJobs,
      workshopPendingJobs: queueState.workshopPendingJobs,
      configuredProviders: sessionPrep.configuredProviders,
      busy: control.busy || (sessionPrep.sessionPreparing ? 'start' : ''),
      providerSaving,
      jobs: stateJobs(state),
      lastJob: (state && state.lastJob) || null,
      queueJobs: queueState.queueJobs,
      retainedJobs: queueState.combinedRetainedQueueJobs,
      presets,
      defaultPreset,
      activePresetId: form.form.presetId || '',
      activeJob: control.activeJob
        ? { ...control.activeJob, creationProvider: control.activeJob.creationProvider || control.activeJob.provider }
        : null,
      gatedPresetId: gen.gatedPresetId,
      startSession: sessionPrep.startSession,
      requeueSession: sessionPrep.requeueSession,
      queueNotice: sessionPrep.queueNotice,
      retryHost,
      kaggleLogin,
      provider,
      session: control.session,
      workshopCloudProvider,
      workshopConfiguredProviders: sessionPrep.workshopConfiguredProviders,
      switchProvider,
      setVastSessionMode,
      imageApi: (state && state.imageApi) || null,
      salad: (state && state.salad) || null,
      vast: (state && state.vast) || null,
      cloudInventory: (state && state.cloudInventory) || null,
      localGpu: (state && state.localGpu) || null,
      hardware: sessionPrep.hardware,
      colabAuth: (state && state.colabAuth) || null,
      colabLogin,
      hfTokenConfigured,
      civitaiApiKeyConfigured,
      workspace: (state && state.workspace) || null,
      refreshState: host.refresh,
      removeQueueJob: queueState.removeQueueJob,
      clearFinishedQueue: queueState.clearFinishedQueue,
    }),
    [
      control,
      queueState,
      sessionPrep,
      providerSaving,
      state,
      presets,
      defaultPreset,
      form.form.presetId,
      gen.gatedPresetId,
      kaggleLogin,
      provider,
      workshopCloudProvider,
      switchProvider,
      setVastSessionMode,
      colabLogin,
      hfTokenConfigured,
      civitaiApiKeyConfigured,
      host.refresh,
      retryHost,
    ],
  )

  // 更新前向桥接 refs
  bridgeRef.current = {
    chat,
    library,
    compute,
    generate: gen.generate,
    showRunBlock: gen.showRunBlock,
    clearPending: gen.clearPending,
    trackQueueJob: queueState.trackQueueJob,
    clearFinishedQueue: queueState.clearFinishedQueue,
    prepareAssistantCreation: nav.prepareAssistantCreation,
    recallTarget: nav.recallTarget,
    resetWorkshopState: workshop.resetWorkshopState,
  }

  const actionImplRef = React.useRef<Record<string, (...args: any[]) => any>>({})
  actionImplRef.current = {
    generate: gen.generate,
    newDraft: nav.newDraft,
    focusNewDraft: nav.focusNewDraft,
    discardBlankDraft: () => {
      const stripDraft = useShotStripStore.getState().draft
      const discarded = form.discardBlankDraft()
      // 放弃新画布草稿时，接力条里同一份草稿（非生成中）已经没有意义，顺手收起。
      if (discarded && stripDraft && stripDraft.status === 'draft' && !stripDraft.jobId) {
        useShotStripStore.getState().dismissDraft()
      }
      return discarded
    },
    previewWork: nav.previewWork,
    dropWorkToStage: nav.dropWorkToStage,
    zoomWork: nav.zoomWork,
    reroll: gen.reroll,
    openImageTool: nav.openImageTool,
    activateImport: nav.activateImport,
    importFrame: nav.importFrame,
    extendVideoFrame: async (payload: any) => {
      // 抽出的尾帧是隐藏参考帧（purpose: frame_ref）：落盘可读、不进历史与作品栏，
      // 也不会触发一次多余的 /history 刷新。
      const entry = await nav.importFrame({
        ...payload,
        phase: 'last',
        silent: true,
        purpose: 'frame_ref',
      })
      if (!entry) return false
      refs.animateImage(entry, { toastKey: 'studio.video.extendReady' })
      return entry
    },
    concatShots: nav.concatShots,
    restoreOriginal: nav.restoreOriginal,
    retryFocusedJob: gen.retryFocusedJob,
    resetToSafe: () => gen.resetToSafe(guidanceKey),
    addReference: refs.addReference,
    setBaseReference: form.setBaseReference,
    removeReference: refs.removeReference,
    swapReferences: refs.swapReferences,
    switchCreationMode,
    applyModePreset,
    useAsReference: refs.useAsReference,
    animateImage: refs.animateImage,
    switchToReferencePreset: refs.switchToReferencePreset,
    keepFirstReference: refs.keepFirstReference,
    redrawInForm: refs.redrawInForm,
    uploadReferenceFiles: referenceSlot.uploadFiles,
    reviewJob: nav.reviewJob,
    openWorkshop: workshop.openWorkshop,
    closeWorkshop: workshop.closeWorkshop,
    useDepthAsControl: workshop.useDepthAsControl,
    useMesh3dCaptureAsControl: workshop.useMesh3dCaptureAsControl,
    workshopSaved: workshop.workshopSaved,
    runWorkshopOp: workshop.runWorkshopOp,
    runMesh3d: workshop.runMesh3d,
    runMesh3dPaint: workshop.runMesh3dPaint,
    runSpatial3dgs: workshop.runSpatial3dgs,
    openMesh3dCreation: workshop.openMesh3dCreation,
    newMesh3dCreation: nav.newMesh3dCreation,
    setMesh3dSource: workshop.setMesh3dSource,
    prepareMesh3dSource: workshop.prepareMesh3dSource,
    clearMesh3dExtraReferences: workshop.clearMesh3dExtraReferences,
    setWorkshopFocus: workshop.setWorkshopFocus,
    confirmVastPreflight: gen.confirmVastPreflight,
    cancelVastPreflight: gen.cancelVastPreflight,
    confirmSaladPreflight: gen.confirmSaladPreflight,
    cancelSaladPreflight: gen.cancelSaladPreflight,
  }

  const callAction = React.useCallback((name: string, args: any[]) => {
    const handler = actionImplRef.current[name]
    return typeof handler === 'function' ? handler(...args) : undefined
  }, [])

  const actions = React.useMemo(() => {
    const fn = (name: string) => (...args: any[]) => callAction(name, args)
    return {
      sending: gen.sending,
      generate: fn('generate'),
      newDraft: fn('newDraft'),
      focusNewDraft: fn('focusNewDraft'),
      discardBlankDraft: fn('discardBlankDraft'),
      previewWork: fn('previewWork'),
      dropWorkToStage: fn('dropWorkToStage'),
      zoomWork: fn('zoomWork'),
      reroll: fn('reroll'),
      openImageTool: fn('openImageTool'),
      activateImport: fn('activateImport'),
      importFrame: fn('importFrame'),
      extendVideoFrame: fn('extendVideoFrame'),
      concatShots: fn('concatShots'),
      restoreOriginal: fn('restoreOriginal'),
      retryFocusedJob: fn('retryFocusedJob'),
      resetToSafe: fn('resetToSafe'),
      addReference: fn('addReference'),
      setBaseReference: fn('setBaseReference'),
      removeReference: fn('removeReference'),
      swapReferences: fn('swapReferences'),
      switchCreationMode: fn('switchCreationMode'),
      applyModePreset: fn('applyModePreset'),
      useAsReference: fn('useAsReference'),
      animateImage: fn('animateImage'),
      switchToReferencePreset: fn('switchToReferencePreset'),
      keepFirstReference: fn('keepFirstReference'),
      redrawInForm: fn('redrawInForm'),
      uploadReferenceFiles: fn('uploadReferenceFiles'),
      referenceUploading: referenceSlot.busy,
      referenceFly: fly.referenceFly,
      clearReferenceFly: fly.clearReferenceFly,
      queueFly: fly.queueFly,
      clearQueueFly: fly.clearQueueFly,
      justQueuedAt: fly.justQueuedAt,
      reviewJob: fn('reviewJob'),
      openWorkshop: fn('openWorkshop'),
      closeWorkshop: fn('closeWorkshop'),
      useDepthAsControl: fn('useDepthAsControl'),
      useMesh3dCaptureAsControl: fn('useMesh3dCaptureAsControl'),
      workshopSaved: fn('workshopSaved'),
      runWorkshopOp: fn('runWorkshopOp'),
      runMesh3d: fn('runMesh3d'),
      runMesh3dPaint: fn('runMesh3dPaint'),
      runSpatial3dgs: fn('runSpatial3dgs'),
      openMesh3dCreation: fn('openMesh3dCreation'),
      newMesh3dCreation: fn('newMesh3dCreation'),
      setMesh3dSource: fn('setMesh3dSource'),
      prepareMesh3dSource: fn('prepareMesh3dSource'),
      clearMesh3dExtraReferences: fn('clearMesh3dExtraReferences'),
      workshopEntry: workshop.workshopEntry,
      workshopInitialTool: workshop.workshopInitialTool,
      workshopLaunchOptions: workshop.workshopLaunchOptions,
      workshopOpBusy: workshop.workshopOpBusy,
      workshopJobId: workshop.workshopJobId,
      mesh3dJobId: workshop.mesh3dJobId,
      mesh3dError: workshop.mesh3dError,
      setWorkshopFocus: fn('setWorkshopFocus'),
      vastPreflight: gen.vastPreflight,
      confirmVastPreflight: fn('confirmVastPreflight'),
      cancelVastPreflight: fn('cancelVastPreflight'),
      saladPreflight: gen.saladPreflight,
      confirmSaladPreflight: fn('confirmSaladPreflight'),
      cancelSaladPreflight: fn('cancelSaladPreflight'),
    }
  }, [
    callAction,
    gen.sending,
    gen.vastPreflight,
    gen.saladPreflight,
    referenceSlot.busy,
    fly.referenceFly,
    fly.clearReferenceFly,
    fly.queueFly,
    fly.clearQueueFly,
    fly.justQueuedAt,
    workshop.workshopEntry,
    workshop.workshopInitialTool,
    workshop.workshopLaunchOptions,
    workshop.workshopOpBusy,
    workshop.workshopJobId,
    workshop.mesh3dJobId,
    workshop.mesh3dError,
  ])

  // 每次渲染都新建对象会让下游 `useMemo` 依赖整体失效；只有导航动作变化才重算。
  const formView = React.useMemo(
    () => ({ ...form, newCreation: nav.newDraft }),
    [form, nav.newDraft],
  )
  const uiView = React.useMemo(
    () => ({ ...ui, experimental }),
    [ui, experimental],
  )

  return {
    t,
    isEn,
    ui: uiView,
    compute,
    form: formView,
    chat,
    library: libraryView,
    imageTool,
    guidance,
    actions,
  }
}

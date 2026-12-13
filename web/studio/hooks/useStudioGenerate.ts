/**
 * 文生图生成提交、重抽（reroll）、失败重试与 OOM 安全档重置。
 */

import React from 'react'

import { localGpuAssetOf } from '../../../shared/local-gpu-ui.js'
import { styleLoraCompatibility } from '../../../shared/game-styles.js'
import { safeResetPatch } from '../../../shared/models-guide.js'
import { activeQualityModeOf } from '../../../shared/variants.js'
import { useSubmitGenerateMutation } from '../../query/useWorkshopMutations.ts'
import { normalizeError } from '../../query/errors.ts'
import { formatText } from '../../logic/format.js'
import {
  effectivePresetOf,
  formSummaryOf,
  generateCapabilityOf,
  isImportLockedOf,
  presetLabelOf,
  rerollOverrides,
  retryOverrides,
} from '../../logic/generate.js'
import { providerNameKeyOf } from '../../logic/preset.js'
import { referencePathsOf } from '../../logic/reference.js'
import { readSaladSkipPreflight } from '../SaladPreflightModal.jsx'
import { readVastSkipPreflight } from '../VastPreflightModal.jsx'
import { useShotStripStore } from '../../stores/useShotStripStore.ts'
import type { DomRectLike } from './useStudioFlyEffects.ts'

export interface UseStudioGenerateDeps {
  t: (key: string, vars?: Record<string, unknown>) => string
  alive: <T>(p: Promise<T>) => Promise<T | null>
  ui: any
  host: any
  state: any
  control: any
  form: any
  chat: any
  library: any
  presets: any[]
  provider: string
  hfTokenConfigured: boolean | null
  waitForProvider: (override?: string) => Promise<string>
  trackQueueJob: (id: unknown) => void
  captureGenerateOriginRect: () => DomRectLike | null
  triggerQueueFly: (fromRect: DomRectLike | null, meta?: { url?: string }) => void
}

export function useStudioGenerate(deps: UseStudioGenerateDeps) {
  const {
    t,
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
    trackQueueJob,
    captureGenerateOriginRect,
    triggerQueueFly,
  } = deps

  const [sending, setSending] = React.useState(false)
  const submitGenerateMutation = useSubmitGenerateMutation()
  const [gatedPresetId, setGatedPresetId] = React.useState('')
  const [vastPreflight, setVastPreflight] = React.useState<any>(null)
  const [saladPreflight, setSaladPreflight] = React.useState<any>(null)
  const generateLockRef = React.useRef(false)
  const pendingRef = React.useRef<any>(null)

  const gatedClearRef = React.useRef({ ui, gatedPresetId })
  gatedClearRef.current = { ui, gatedPresetId }
  React.useEffect(() => {
    if (hfTokenConfigured !== true) return
    const { ui: currentUi, gatedPresetId: currentGatedPresetId } = gatedClearRef.current
    if (currentUi.error && currentUi.error.code === 'model_gated') currentUi.setError(null)
    if (currentGatedPresetId) setGatedPresetId('')
  }, [hfTokenConfigured])

  function showRunBlock(conditions: any, targetPreset: any) {
    const blocked = conditions.blockedParams
    const neededProviders = Array.isArray(blocked?.neededProviders) && blocked.neededProviders.length > 0
      ? blocked.neededProviders
      : (blocked?.needed ? [blocked.needed] : [])
    const neededText = neededProviders
      .map((id: string) => t(providerNameKeyOf(id)))
      .filter(Boolean)
      .join(' / ')
    const params = blocked
      ? {
          ...blocked,
          ...(blocked.provider ? { provider: t(providerNameKeyOf(blocked.provider)) } : {}),
          ...(neededText ? { needed: neededText } : {}),
        }
      : undefined
    ui.showToast(formatText(t(conditions.blockedKey), params))
    if (conditions.recovery === 'settings') ui.openSettings(null, 'compute', { provider: 'local-gpu' })
    else if (conditions.reason === 'local-model-missing' || conditions.reason === 'local-model-unavailable') {
      ui.openModelPicker(targetPreset?.id, conditions.variantId)
    }
  }

  async function performGenerate(overrides?: any, options: any = {}) {
    const requestProvider = await waitForProvider(options.provider)
    if (!requestProvider) return false
    if (
      options.source !== 'assistant' &&
      isImportLockedOf(library.workspaceMode === 'work' ? library.selected : null, library.items)
    ) {
      ui.showToast(t('studio.lock.blocked'))
      return false
    }
    const effectivePreset = effectivePresetOf(overrides, form.activePreset, presets)
    const requestedReferences = referencePathsOf(
      overrides && Object.hasOwn(overrides, 'references')
        ? overrides.references
        : form.form.references,
    )
    const requestedControl =
      overrides && Object.hasOwn(overrides, 'control') ? overrides.control : form.form.control
    const capability = generateCapabilityOf({
      allowPreparation: true,
      preset: effectivePreset,
      presets,
      references: requestedReferences,
      control: requestedControl,
      provider: requestProvider,
      session: control.session,
      controlReadiness: form.controlReadiness,
      hiresFix:
        overrides && Object.hasOwn(overrides, 'hiresFix')
          ? overrides.hiresFix
          : form.form.hiresFix,
      localGpuPresets: state?.localGpu?.configuredPresets,
      localGpu: state?.localGpu,
      variantId: overrides?.variantId ?? form.form.variantId,
    })
    if (!capability.ok) {
      showRunBlock(capability, effectivePreset)
      return false
    }
    const requestPreset = capability.preset || effectivePreset
    const body = {
      ...form.buildBody(overrides, { preset: requestPreset, provider: requestProvider }),
      provider: requestProvider,
    }
    const loraCompat = body.lora
      ? styleLoraCompatibility(
          body.lora,
          requestPreset,
          requestProvider,
          activeQualityModeOf(requestPreset, body.variantId),
        )
      : null
    if (loraCompat && !loraCompat.ok) {
      const reasonKeys: Record<string, string> = {
        provider: 'studio.style.conflict.provider',
        local: 'studio.style.conflict.local',
        needs_download: 'studio.style.conflict.needsDownload',
        mode: 'studio.style.conflict.mode',
        incomplete: 'studio.style.conflict.incomplete',
      }
      const reasonKey = loraCompat.reason ? reasonKeys[loraCompat.reason] : undefined
      const message = loraCompat.reason === 'family'
        ? formatText(t('studio.style.conflict.family'), {
            expected: loraCompat.expectedFamily || '—',
            actual: loraCompat.actualFamily || '—',
          })
        : t(reasonKey || 'studio.style.incompatible')
      ui.fail('invalid_request', message)
      return false
    }
    if (
      !(overrides && Object.hasOwn(overrides, 'lora')) &&
      form.form.styleLora &&
      !body.lora &&
      !(requestPreset?.video?.supportsDualExpertLora === true && body.loras)
    ) {
      const draftCompat = styleLoraCompatibility(
        form.form.styleLora,
        requestPreset,
        requestProvider,
        activeQualityModeOf(requestPreset, body.variantId),
      )
      const draftKeys: Record<string, string> = {
        needs_download: 'studio.style.conflict.needsDownload',
        incomplete: 'studio.style.conflict.incomplete',
        local: 'studio.style.conflict.local',
        provider: 'studio.style.conflict.provider',
      }
      const draftKey = draftCompat.reason ? draftKeys[draftCompat.reason] : undefined
      ui.fail('invalid_request', t(draftKey || 'studio.style.invalidSelection'))
      return false
    }
    if (!body.prompt) {
      ui.fail('need_prompt', '')
      return false
    }
    if (
      requestPreset &&
      requestPreset.gated === true &&
      hfTokenConfigured === false &&
      !(provider === 'local-gpu' && localGpuAssetOf(requestPreset.id, body.variantId)?.gated === false)
    ) {
      pendingRef.current = body
      setGatedPresetId(requestPreset.id || '')
      ui.fail('model_gated', formatText(t('studio.gate.hfTokenMissing'), { preset: presetLabelOf(requestPreset) }))
      return false
    }
    if (gatedPresetId) setGatedPresetId('')
    const activeSession = state?.session
    const sessionActiveOnVast = Boolean(
      activeSession &&
      activeSession.provider === 'vast' &&
      ['provisioning', 'connecting', 'warming', 'ready'].includes(activeSession.state),
    )
    if (
      requestProvider === 'vast' &&
      !sessionActiveOnVast &&
      options.skipVastPreflight !== true &&
      options.source !== 'assistant' &&
      !options.vastSelection &&
      !readVastSkipPreflight()
    ) {
      setVastPreflight({
        preset: requestPreset,
        body,
        overrides,
        options,
      })
      return false
    }
    const sessionActiveOnSalad = Boolean(
      activeSession &&
      activeSession.provider === 'salad' &&
      ['provisioning', 'connecting', 'warming', 'ready'].includes(activeSession.state),
    )
    if (
      requestProvider === 'salad' &&
      !sessionActiveOnSalad &&
      options.skipSaladPreflight !== true &&
      options.source !== 'assistant' &&
      !options.saladSelection &&
      !readSaladSkipPreflight()
    ) {
      setSaladPreflight({
        preset: requestPreset,
        body,
        overrides,
        options,
      })
      return false
    }
    const showPolicyNotice = () => {
      if (capability.notice) ui.showToast(formatText(t(capability.notice.key), capability.notice.params))
    }
    const submittedForm = form.form
    const submittedBaseline = form.cleanBaseline
    const flyOriginRect = captureGenerateOriginRect()
    const clientRequestId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    const requestBody = {
      ...body,
      clientRequestId,
      ...(options.vastSelection ? { vastSelection: options.vastSelection } : {}),
      ...(options.saladSelection ? { saladSelection: options.saladSelection } : {}),
    }
    pendingRef.current = body
    ui.setError(null)
    try {
      let jobId = ''
      try {
        const data = await submitGenerateMutation.mutateAsync(requestBody)
        jobId = data.id
      } catch (error) {
        showPolicyNotice()
        const normalized = normalizeError(error)
        ui.fail(normalized.code, normalized.message)
        return false
      }
      trackQueueJob(jobId)
      const entries: any[] = []
      if (options.pushUser !== false) {
        entries.push({
          role: 'user',
          kind: 'form',
          source: options.source || 'form',
          text: body.prompt,
          summary: formSummaryOf(body),
        })
      }
      entries.push({ role: 'assistant', kind: 'job', jobId, stage: 'pending', text: t('studio.chat.pending') })
      chat.pushMessages(entries)
      const isNewDraft = library.workspaceMode === 'new_draft' || options.newDraft === true
      const clean = form.markClean(submittedForm)
      if (isNewDraft) {
        // 新画布：提交内容先记为干净基准，同时把「提交前基线 + 内容指纹」留在草稿槽里；
        // 任务失败 / 取消时再按指纹把基线退回去，表单重新变成未提交草稿。
        form.trackSubmittedDraft?.(jobId, submittedForm, submittedBaseline)
        library.markNewDraftSubmitted(jobId)
        // 接力条草稿卡同步挂上任务 id：生成中点击它要回到等待态，而不是清空首帧重开草稿。
        const stripDraft = useShotStripStore.getState().draft
        const submittedFrame = Array.isArray(submittedForm?.references) && submittedForm.references[0]
          ? submittedForm.references[0].path || ''
          : ''
        if (stripDraft && submittedFrame && stripDraft.framePath === submittedFrame) {
          // 重试同一条续写时清掉上一轮的钉住标记，让这次任务重新走正常的完成 / 失败结算。
          useShotStripStore.getState().setDraft({
            ...stripDraft,
            status: 'generating',
            jobId,
            pinned: false,
          })
        }
      } else if (options.pushUser !== false && clean) {
        form.clearDraft()
      }
      triggerQueueFly(flyOriginRect)
      host.refresh()
      const queuePaused = Boolean(control?.queue?.paused && !(control?.queue?.recoverableCount > 0))
      ui.showToast(t(queuePaused ? 'studio.queue.pausedSubmitNotice' : 'studio.toast.submitted'))
      showPolicyNotice()
      return true
    } finally {
      setSending(false)
    }
    return false
  }

  async function generate(overrides?: any, options: any = {}) {
    if (generateLockRef.current) return false
    generateLockRef.current = true
    setSending(true)
    try {
      return await performGenerate(overrides, options)
    } finally {
      generateLockRef.current = false
      setSending(false)
    }
  }

  function reroll(entry?: any) {
    const target = entry || library.selected
    const overrides = rerollOverrides(target, presets, library.items, form.activePreset)
    if (!overrides) {
      ui.showToast(t('workbench.needPrompt'))
      return
    }
    void generate(overrides, { source: 'variant' })
  }

  function retryFocusedJob() {
    const pending = pendingRef.current
    if (ui.error && ui.error.code === 'model_gated' && pending) {
      const gatedOverrides = retryOverrides(pending)
      if (gatedOverrides) return generate(gatedOverrides, { source: 'retry' })
    }
    const focused = control.focusedJob
    const focusedParams = focused && focused.params && typeof focused.params === 'object' ? focused.params : null
    if (focusedParams && focusedParams.reference) {
      ui.showToast(t('studio.imageTool.retryMoved'))
      return false
    }
    const canHostRetry = Boolean(
      focused &&
        typeof focused.id === 'string' &&
        focused.id &&
        !focused.id.startsWith('local-upscale-') &&
        (focused.status === 'failed' || focused.status === 'cancelled') &&
        typeof control.queueAction === 'function',
    )
    if (canHostRetry) {
      ui.setError(null)
      return control.queueAction('retry', { id: focused.id })
    }
    const overrides = retryOverrides(focused) || (pending ? retryOverrides(pending) : null)
    if (!overrides) {
      ui.showToast(t('workbench.needPrompt'))
      return false
    }
    return generate(overrides, { source: 'retry' })
  }

  function resetToSafe(guidanceKey: string) {
    const safe = safeResetPatch(form.activePreset)
    form.patchForm(safe)
    if (guidanceKey) ui.dismissGuidance(guidanceKey)
    else ui.setError(null)
    ui.showToast(formatText(t('studio.guidance.oom.reset'), { size: safe.width, steps: safe.steps }))
  }

  function clearPending() {
    pendingRef.current = null
  }

  function cancelVastPreflight() {
    setVastPreflight(null)
  }

  function confirmVastPreflight(vastSelection: any) {
    const pending = vastPreflight
    setVastPreflight(null)
    if (!pending) return false
    return generate(pending.overrides, {
      ...(pending.options || {}),
      skipVastPreflight: true,
      vastSelection,
    })
  }

  function cancelSaladPreflight() {
    setSaladPreflight(null)
  }

  function confirmSaladPreflight(saladSelection: any) {
    const pending = saladPreflight
    setSaladPreflight(null)
    if (!pending) return false
    return generate(pending.overrides, {
      ...(pending.options || {}),
      skipSaladPreflight: true,
      saladSelection,
    })
  }

  return {
    sending,
    gatedPresetId,
    vastPreflight,
    saladPreflight,
    showRunBlock,
    generate,
    confirmVastPreflight,
    cancelVastPreflight,
    confirmSaladPreflight,
    cancelSaladPreflight,
    reroll,
    retryFocusedJob,
    resetToSafe,
    clearPending,
  }
}

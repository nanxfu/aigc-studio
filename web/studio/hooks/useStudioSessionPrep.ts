/**
 * 算力会话唤醒/重排（startSession / requeueSession）、排队卡住横幅、
 * 已配置算力源归一与本机硬件只读探测。
 */

import React from 'react'

import { fetchLocalHardware } from '../../api/localModels.ts'
import { variantRequestOf } from '../../logic/preset.js'
import { runConditionsOf } from '../../logic/runConditions.js'

export interface UseStudioSessionPrepDeps {
  t: (key: string, vars?: Record<string, unknown>) => string
  alive: <T>(p: Promise<T>) => Promise<T | null>
  ui: any
  host: any
  state: any
  control: any
  form: any
  presets: any[]
  defaultPreset: string
  provider: string
  waitForProvider: (override?: string) => Promise<string>
  showRunBlock: (conditions: any, targetPreset: any) => void
}

export function useStudioSessionPrep(deps: UseStudioSessionPrepDeps) {
  const {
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
    showRunBlock,
  } = deps

  const sessionLockRef = React.useRef(false)
  const [sessionPreparing, setSessionPreparing] = React.useState(false)
  const [dismissedQueueKey, setDismissedQueueKey] = React.useState('')

  function sessionVariantOptions(presetId: string, jobVariantId = '') {
    const target = presets.find((item) => item && item.id === presetId) || form.activePreset || null
    const fromJob = typeof jobVariantId === 'string' ? jobVariantId.trim() : ''
    const variantId = variantRequestOf(target, fromJob || form.form.variantId)
    return variantId ? { variantId } : {}
  }

  async function prepareSession(requeue: boolean) {
    if (sessionLockRef.current || control.busy) return false
    sessionLockRef.current = true
    setSessionPreparing(true)
    try {
      const targetProvider = await waitForProvider()
      if (!targetProvider) return false
      const current = host.state?.session || control.session
      const activeJob = control.activeJob
      const hasSession = current && !['absent', 'error'].includes(current.state)
      if (
        (hasSession && current.provider && current.provider !== targetProvider) ||
        (activeJob?.provider && activeJob.provider !== targetProvider) ||
        (requeue && activeJob?.status === 'running')
      ) {
        ui.showToast(t('studio.compute.sessionInUse'))
        return false
      }
      const queuedPresetId = activeJob && typeof activeJob.presetId === 'string' ? activeJob.presetId : ''
      const presetId = queuedPresetId || form.form.presetId || defaultPreset
      const jobVariantId = activeJob && typeof activeJob.variantId === 'string' ? activeJob.variantId : ''
      const options = { ...sessionVariantOptions(presetId, jobVariantId), provider: targetProvider }
      const targetPreset = presets.find((item) => item.id === presetId)
      const conditions = runConditionsOf({
        provider: targetProvider,
        preset: targetPreset,
        variantId: (options as any).variantId,
        localGpu: state?.localGpu,
        operation: 'start',
      } as any)
      if (!conditions.ok) {
        showRunBlock(conditions, targetPreset)
        return false
      }
      return await (requeue ? control.requeueSession(presetId, options) : control.startSession(presetId, options))
    } finally {
      sessionLockRef.current = false
      setSessionPreparing(false)
    }
  }

  function startSession() {
    return prepareSession(false)
  }

  function requeueSession() {
    return prepareSession(true)
  }

  const queue = control.queue
  const queueNotice =
    queue.level === 'stalled' && queue.key && queue.key !== dismissedQueueKey
      ? {
          minutes: queue.stalledMinutes,
          provider: (control.session && control.session.provider) || provider,
          dismiss: () => setDismissedQueueKey(queue.key),
          requeue: () => {
            setDismissedQueueKey(queue.key)
            return requeueSession()
          },
        }
      : null

  const configuredProviders = React.useMemo(() => {
    const set = new Set<string>(Array.isArray(state?.configuredProviders) ? state.configuredProviders : [])
    if (provider) set.add(provider)
    const activeSessionProvider =
      control.session &&
      control.session.state &&
      control.session.state !== 'absent' &&
      control.session.state !== 'error'
        ? control.session.provider
        : ''
    if (activeSessionProvider) set.add(activeSessionProvider)
    if (state?.colabAuth?.authorized === true) set.add('colab')
    if (control.probe?.auth?.ok === true) set.add('kaggle')
    if (state?.privateWorker?.endpointUrl) set.add('private-worker')
    if (state?.localGpu?.ok) set.add('local-gpu')
    const keys = Array.isArray(state?.imageApi?.apiKeysConfigured) ? state.imageApi.apiKeysConfigured : []
    if (keys.length > 0 || state?.imageApi?.hasApiKey) set.add('cloud-api')
    return Array.from(set)
  }, [state, provider, control.session, control.probe])

  const workshopConfiguredProviders = React.useMemo(() => {
    const ids = ['kaggle', 'colab', 'salad', 'private-worker']
    const explicit = Array.isArray(state?.workshopConfiguredProviders) ? state.workshopConfiguredProviders : null
    return (explicit || configuredProviders).filter((id: string) => ids.includes(id))
  }, [state, configuredProviders])

  const [probedHardware, setProbedHardware] = React.useState<any>(null)
  const hardwareTriedRef = React.useRef(false)
  React.useEffect(() => {
    if (state?.hardware) return
    if (hardwareTriedRef.current || presets.length === 0) return
    hardwareTriedRef.current = true
    void alive(fetchLocalHardware())
      .then((res: any) => {
        if (res && res.ok && res.hardware) setProbedHardware(res.hardware)
      })
      .catch(() => {})
  }, [state?.hardware, presets.length])

  const hardware = (state && state.hardware) || probedHardware || null

  return {
    sessionPreparing,
    startSession,
    requeueSession,
    queueNotice,
    configuredProviders,
    workshopConfiguredProviders,
    hardware,
  }
}

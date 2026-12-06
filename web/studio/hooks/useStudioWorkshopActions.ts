/**
 * 资产工坊与 3D 创作域状态与动作（打开/关闭工坊、深度图导入 ControlNet、3D/GPU 算子提交）。
 */

import React from 'react'

import { MESH3D, WORKSHOP } from '../../../shared/contract.js'
import { submitGenerate } from '../../api/resources.ts'
import { submitWorkshopOp } from '../../api/workshop.ts'
import { controlFeatureEnabled, supportsControlNetOf } from '../../logic/control.js'
import { pixelsFromDepth, resizePixels } from '../../logic/depthFx.js'
import { stateJobs } from '../../logic/jobs.js'
import { runLocalCutout } from '../../logic/localCutout.js'
import { mesh3dModelGate, mesh3dModelOf, mesh3dRemoteCapabilities, shrinkDataUrlToEdge } from '../../logic/mesh3dForm.js'
import { referenceItemOf, referenceListOf, referenceUrlOf } from '../../logic/reference.js'
import { imageUrlToDataUrl, pixelsToDataUrl } from '../workshop/pixels.js'
import type { DomRectLike } from './useStudioFlyEffects.ts'

export interface UseStudioWorkshopDeps {
  t: (key: string, vars?: Record<string, unknown>) => string
  alive: <T>(p: Promise<T>) => Promise<T | null>
  props: any
  ui: any
  host: any
  state: any
  control: any
  form: any
  library: any
  imageTool: any
  presets: any[]
  provider: string
  getCompute: () => any
  waitForProvider: (override?: string) => Promise<string>
  trackQueueJob: (id: unknown) => void
  reviewJob: (job: any) => boolean
  captureGenerateOriginRect: () => DomRectLike | null
  triggerQueueFly: (fromRect: DomRectLike | null, meta?: { url?: string }) => void
}

export function useStudioWorkshopActions(deps: UseStudioWorkshopDeps) {
  const {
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
    getCompute,
    waitForProvider,
    trackQueueJob,
    reviewJob,
    captureGenerateOriginRect,
    triggerQueueFly,
  } = deps

  const [workshopEntry, setWorkshopEntry] = React.useState<any>(() => {
    const entry = props && props.workshopEntry
    return entry && entry.image ? entry : null
  })
  const [workshopInitialTool, setWorkshopInitialTool] = React.useState<string>(() =>
    props && typeof props.workshopInitialTool === 'string' ? props.workshopInitialTool : '',
  )
  const [workshopOpBusy, setWorkshopOpBusy] = React.useState(false)
  const [workshopLaunchOptions, setWorkshopLaunchOptions] = React.useState<Record<string, unknown>>({})
  const [workshopJobId, setWorkshopJobId] = React.useState('')
  const [mesh3dJobId, setMesh3dJobId] = React.useState('')
  const [mesh3dError, setMesh3dError] = React.useState('')
  const mesh3dSourceRef = React.useRef('')
  const workshopFocusRef = React.useRef('')
  const workshopLockRef = React.useRef(false)

  function openMesh3dCreation(entry: any = null) {
    const candidate =
      entry && entry.image && !['video', 'mesh3d'].includes(entry.image.mediaType)
        ? entry
        : library.workspaceMode === 'work' &&
            library.selected &&
            library.selected.image &&
            !['video', 'mesh3d'].includes(library.selected.image.mediaType)
          ? library.selected
          : null
    imageTool.closeTool()
    ui.setCompareOpen(false)
    ui.setZoom(false)
    ui.setView('studio')
    ui.setPanelMode('mesh3d')
    if (candidate) {
      if (form.dirty || form.draftEditing) form.parkDraft()
      form.patchForm({ references: candidate.image ? [candidate.image] : [] })
    }
    return true
  }

  function openWorkshop(entry?: any, initialTool = '', launchOptions: Record<string, unknown> = {}) {
    if (initialTool === 'mesh3d') return openMesh3dCreation(entry)
    const candidate =
      entry && entry.image && !['video', 'mesh3d'].includes(entry.image.mediaType)
        ? entry
        : library.workspaceMode === 'work' &&
            library.selected &&
            library.selected.image &&
            !['video', 'mesh3d'].includes(library.selected.image.mediaType)
          ? library.selected
          : null
    imageTool.closeTool()
    if (ui.view !== 'workshop' || entry?.image) setWorkshopEntry(candidate)
    setWorkshopLaunchOptions(launchOptions)
    setWorkshopInitialTool(typeof initialTool === 'string' && WORKSHOP.tools.includes(initialTool) ? initialTool : '')
    ui.setView('workshop')
    ui.setZoom(false)
    ui.setCompareOpen(false)
    return true
  }

  function closeWorkshop() {
    ui.setView('studio')
  }

  function setMesh3dSource(value: unknown) {
    const item = referenceItemOf(value)
    form.patchForm({ references: item ? [item] : [] })
    return Boolean(item)
  }

  function clearMesh3dExtraReferences() {
    const list = referenceListOf(form.currentForm().references)
    if (list.length <= 1) return false
    form.patchForm({ references: [list[list.length - 1]] })
    return true
  }

  async function prepareMesh3dSource({ source, pixels, autoCutout = true }: any = {}) {
    const path = source?.path || ''
    if (!path) return { ok: false, imageB64: '', sourcePath: '' }
    if (pixels?.data && autoCutout !== true) {
      const resized = resizePixels(pixels, MESH3D.maxInputEdge)
      const imageB64 = resized ? pixelsToDataUrl(resized) : ''
      return { ok: Boolean(imageB64), imageB64, sourcePath: path }
    }
    if (pixels?.data) {
      let transparent = false
      let visible = false
      for (let index = 3; index < pixels.data.length; index += 4) {
        if (pixels.data[index] < 255) transparent = true
        if (pixels.data[index] > 0) visible = true
        if (transparent && visible) break
      }
      if (transparent && visible) {
        const resized = resizePixels(pixels, MESH3D.maxInputEdge)
        const imageB64 = resized ? pixelsToDataUrl(resized) : ''
        return { ok: Boolean(imageB64), imageB64, sourcePath: path }
      }
    }
    return { ok: false, imageB64: '', sourcePath: path }
  }

  function useDepthAsControl({ depth, presetId = '' }: any = {}) {
    if (!controlFeatureEnabled()) return false
    if (!depth || !depth.data || !depth.width || !depth.height) {
      ui.showToast(t('studio.control.depthMissing'))
      return false
    }
    const pixels = pixelsFromDepth(depth)
    const data = pixels ? pixelsToDataUrl(pixels) : ''
    if (!data) {
      ui.showToast(t('studio.control.depthMissing'))
      return false
    }
    const deepPreset =
      presets.find(
        (item) =>
          item.id === presetId &&
          supportsControlNetOf(item) &&
          Array.isArray(item.controlNetModes) &&
          item.controlNetModes.includes('depth'),
      ) ||
      presets.find(
        (item) =>
          supportsControlNetOf(item) && Array.isArray(item.controlNetModes) && item.controlNetModes.includes('depth'),
      ) ||
      null
    const written = form.setControlFromDepth(data, {
      preset: form.controlSupported ? null : deepPreset,
      source: data,
      width: depth.width,
      height: depth.height,
    })
    if (!written) {
      ui.showToast(t('studio.control.depthUnavailable'))
      return false
    }
    ui.setView('studio')
    ui.setZoom(false)
    ui.showToast(t('studio.control.depthImported'), 'success')
    return true
  }

  async function runMesh3d({ sourcePath, imageB64, targetFaces, model, texture, autoCutout }: any) {
    if (workshopLockRef.current) return { ok: false, message: t('studio.mesh3d.submitting') }
    workshopLockRef.current = true
    setMesh3dError('')
    setWorkshopOpBusy(true)
    try {
      const creationProvider = await waitForProvider()
      if (!creationProvider) return { ok: false, code: 'provider_save_failed' }
      const selectedModel = typeof model === 'string' && model.trim() ? model.trim() : MESH3D.defaultModel
      const modelSpec = mesh3dModelOf(selectedModel)
      const gate = mesh3dModelGate({
        model: modelSpec,
        capabilities: mesh3dRemoteCapabilities({ ...getCompute(), session: control.session }),
      })
      if (!gate.ok && ['modelUnsupported', 'pbrUnsupported'].includes(gate.reason)) {
        return { ok: false, code: 'preflight', preflight: gate, message: t(`studio.mesh3d.${gate.reason}`) }
      }
      let preparedB64 = typeof imageB64 === 'string' ? imageB64.trim() : ''
      const preparedPath = typeof sourcePath === 'string' ? sourcePath.trim() : ''
      if (!preparedB64 && preparedPath) {
        const useCutout = typeof autoCutout === 'boolean' ? autoCutout : form.form.mesh3dAutoCutout !== false
        const url = referenceUrlOf(preparedPath)
        if (useCutout) {
          const cutout: any = await alive(runLocalCutout({ sourceUrl: url }))
          if (cutout?.data) {
            preparedB64 = (await alive(shrinkDataUrlToEdge(cutout.data, MESH3D.maxInputEdge))) || ''
          } else {
            preparedB64 = (await alive(imageUrlToDataUrl(url, { maxEdge: MESH3D.maxInputEdge }))) || ''
          }
        } else {
          preparedB64 = (await alive(imageUrlToDataUrl(url, { maxEdge: MESH3D.maxInputEdge }))) || ''
        }
        if (!preparedB64) {
          setMesh3dError(t('studio.mesh3d.autoCutoutFailed'))
          return { ok: false, code: 'auto_cutout_failed', message: t('studio.mesh3d.autoCutoutFailed') }
        }
      }
      const result: any = await alive(
        submitGenerate({
          tool: MESH3D.op,
          provider: creationProvider,
          reference: preparedB64
            ? { image_b64: preparedB64, sourcePath: preparedPath || undefined }
            : { path: preparedPath },
          mesh3d: { model: selectedModel, targetFaces, texture: texture === true },
        }),
      )
      if (!result?.ok) return result
      trackQueueJob(result.data.id)
      mesh3dSourceRef.current = sourcePath
      setMesh3dJobId(result.data.id)
      host.refresh()
      return { ok: true, jobId: result.data.id }
    } finally {
      workshopLockRef.current = false
      setWorkshopOpBusy(false)
    }
  }

  React.useEffect(() => {
    if (!mesh3dJobId) return
    const job =
      (stateJobs(state) as any[]).find((entry) => entry.id === mesh3dJobId) ||
      (state?.lastJob?.id === mesh3dJobId ? state.lastJob : null)
    if (!job || !['done', 'failed', 'cancelled'].includes(job.status)) return
    setMesh3dJobId('')
    if (job.status === 'done') {
      library.loadHistory?.()
      if (ui.panelMode === 'mesh3d' || (ui.view === 'workshop' && workshopFocusRef.current === mesh3dSourceRef.current)) {
        reviewJob(job)
      }
    } else if (job.status === 'failed') {
      setMesh3dError(job.error?.message || t('studio.mesh3d.submitFailed'))
      ui.fail(job.error?.code, job.error?.message)
    }
  }, [mesh3dJobId, state?.jobs, state?.lastJob])

  async function runWorkshopOp(body: any) {
    const payload = body && typeof body === 'object' ? body : {}
    const op = [WORKSHOP.pbr.op, WORKSHOP.depth.op, WORKSHOP.relight.op, WORKSHOP.cutout.op].includes(payload.op)
      ? payload.op
      : WORKSHOP.cutout.op
    const path = typeof payload.path === 'string' ? payload.path.trim() : ''
    if (!path) {
      ui.showToast(t('studio.workshop.opNoTarget'))
      return { ok: false, status: 0, code: 'no_target', message: '' }
    }
    const localExecution = payload.execution === 'local'
    const targetProvider = localExecution ? getCompute()?.provider || provider : await waitForProvider()
    if (!localExecution && !targetProvider) return { ok: false, code: 'provider_save_failed', message: '' }
    if (workshopLockRef.current) return { ok: false, status: 0, code: 'busy', message: '' }
    workshopLockRef.current = true
    const flyOriginRect = captureGenerateOriginRect()
    setWorkshopOpBusy(true)
    try {
      const request: Record<string, unknown> = { op, path, provider: targetProvider }
      if (['local', 'cloud'].includes(payload.execution)) request.execution = payload.execution
      if (typeof payload.model === 'string' && payload.model.trim()) request.model = payload.model.trim()
      if (payload.options && typeof payload.options === 'object') request.options = payload.options
      const result: any = await alive(submitWorkshopOp(request))
      if (!result) return { ok: false, status: 0, code: 'disposed', message: '' }
      if (!result.ok) {
        ui.fail(result.code, result.message)
        ui.showToast(t('studio.workshop.opFailed'))
        return result
      }
      setWorkshopJobId(result.jobId)
      trackQueueJob(result.jobId)
      triggerQueueFly(flyOriginRect, { url: workshopEntry?.image?.url || '' })
      ui.showToast(t('studio.workshop.opQueued'))
      host.refresh()
      return result
    } finally {
      workshopLockRef.current = false
      setWorkshopOpBusy(false)
    }
  }

  function workshopSaved(entry: any) {
    const target = entry && entry.image ? entry : null
    if (!target) return false
    setWorkshopEntry(target)
    setWorkshopInitialTool('')
    ui.setCompareOpen(false)
    if (typeof library.selectImage === 'function') library.selectImage(target)
    if (typeof library.loadHistory === 'function') library.loadHistory()
    return true
  }

  function resetWorkshopState() {
    setWorkshopLaunchOptions({})
    setMesh3dJobId('')
    mesh3dSourceRef.current = ''
    workshopFocusRef.current = ''
    setMesh3dError('')
  }

  function setWorkshopFocus(path: string) {
    workshopFocusRef.current = path
  }

  return {
    workshopEntry,
    workshopInitialTool,
    workshopLaunchOptions,
    workshopOpBusy,
    workshopJobId,
    mesh3dJobId,
    mesh3dError,
    openWorkshop,
    closeWorkshop,
    openMesh3dCreation,
    setMesh3dSource,
    clearMesh3dExtraReferences,
    prepareMesh3dSource,
    useDepthAsControl,
    runMesh3d,
    runWorkshopOp,
    workshopSaved,
    resetWorkshopState,
    setWorkshopFocus,
  }
}

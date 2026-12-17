/**
 * 资产工坊与 3D 创作域状态与动作（打开/关闭工坊、深度图导入 ControlNet、3D/GPU 算子提交）。
 */

import React from 'react'

import { MESH3D, SPATIAL3DGS, WORKSHOP } from '../../../shared/contract.js'
import { evaluateWorkshopCompute } from '../../../shared/workshop-compute.js'
import { ApiError } from '../../api.ts'
import {
  useSubmitGenerateMutation,
  useSubmitWorkshopOpMutation,
} from '../../query/useWorkshopMutations.ts'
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

/**
 * 读取远端二进制资产并编码成 base64（网格上传用）。
 *
 * 不走 `<img>` / canvas：GLB 不是图片，任何图像解码都会毁掉几何。
 */
async function readBinaryBase64(url: string): Promise<string> {
  if (!url) return ''
  const response = await fetch(url)
  if (!response.ok) return ''
  const buffer = await response.arrayBuffer()
  if (buffer.byteLength === 0) return ''
  const bytes = new Uint8Array(buffer)
  let binary = ''
  const chunk = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk))
  }
  return btoa(binary)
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
  const submitGenerateMutation = useSubmitGenerateMutation()
  const submitWorkshopOpMutation = useSubmitWorkshopOpMutation()

  /** mutation 的异常还原成旧调用点认识的 `{ ok:false, code, message }` 形状。 */
  function failureOf(error: unknown) {
    if (error instanceof ApiError) {
      return { ok: false as const, code: error.code, message: error.message }
    }
    return {
      ok: false as const,
      code: 'network',
      message: error instanceof Error ? error.message : '',
    }
  }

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
    const isVideoTarget =
      entry?.image?.mediaType === 'video' ||
      (!entry && library.workspaceMode === 'work' && library.selected?.image?.mediaType === 'video')
    imageTool.closeTool()
    ui.setCompareOpen(false)
    ui.setZoom(false)
    ui.setView('studio')
    ui.setPanelMode('mesh3d')
    if (candidate) {
      if (form.dirty || form.draftEditing) form.parkDraft()
      form.patchForm({ references: candidate.image ? [candidate.image] : [] })
    } else if (
      isVideoTarget &&
      Array.isArray(form.currentForm().references) &&
      form.currentForm().references.length > 0
    ) {
      if (form.dirty || form.draftEditing) form.parkDraft()
      form.clearOrigin?.()
      form.patchForm({ references: [] })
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

  /**
   * 3D 当前视角渲染出的深度图 → ControlNet depth 槽。
   *
   * 与工坊深度图走同一个落点（`form.setControlFromDepth`），区别只在来源：
   * 那边是 Float32 深度场，这边已经是渲染好的 PNG data URL，直接写槽即可。
   */
  function useMesh3dCaptureAsControl({ dataUrl, width = 0, height = 0 }: any = {}) {
    if (!controlFeatureEnabled()) return false
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) return false
    // 当前预设不支持结构控制时，给一个支持 depth 的预设做降级目标；form 内部会先切预设再写槽。
    const deepPreset =
      presets.find(
        (item) =>
          supportsControlNetOf(item) &&
          Array.isArray(item.controlNetModes) &&
          item.controlNetModes.includes('depth'),
      ) || null
    const written = form.setControlFromDepth(dataUrl, {
      preset: form.controlSupported ? null : deepPreset,
      source: dataUrl,
      width,
      height,
    })
    if (!written) {
      ui.showToast(t('studio.control.depthUnavailable'))
      return false
    }
    ui.setPanelMode('form')
    ui.setView('studio')
    ui.setZoom(false)
    ui.showToast(t('studio.control.depthImported'), 'success')
    return true
  }

  async function runMesh3d({
    sourcePath,
    imageB64,
    targetFaces,
    model,
    texture,
    autoCutout,
    seed = '',
    resolution = MESH3D.resolution,
  }: any) {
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
            // 去背失败不再静默回退原图：原图背景会被 VAE 烧进几何，用户要等远端完成才看到错误。
            // 这里直接拦下并给出可执行提示（换图 / 关掉自动去背自己提供透明 PNG）。
            setMesh3dError(t('studio.mesh3d.autoCutoutFailed'))
            return { ok: false, code: 'auto_cutout_failed', message: t('studio.mesh3d.autoCutoutFailed') }
          }
        } else {
          preparedB64 = (await alive(imageUrlToDataUrl(url, { maxEdge: MESH3D.maxInputEdge }))) || ''
        }
        if (!preparedB64) {
          setMesh3dError(t('studio.mesh3d.autoCutoutFailed'))
          return { ok: false, code: 'auto_cutout_failed', message: t('studio.mesh3d.autoCutoutFailed') }
        }
      }
      let data
      try {
        data = await submitGenerateMutation.mutateAsync({
          tool: MESH3D.op,
          provider: creationProvider,
          reference: preparedB64
            ? { image_b64: preparedB64, sourcePath: preparedPath || undefined }
            : { path: preparedPath },
          mesh3d: {
            model: selectedModel,
            targetFaces,
            texture: texture === true,
            // 空种子表示「随机」：不传该字段，由 Host 掷一次并写进 meta。
            ...(Number.isInteger(Number(seed)) && Number(seed) >= 0 ? { seed: Number(seed) } : {}),
            ...(Number.isFinite(Number(resolution)) ? { resolution: Number(resolution) } : {}),
          },
        })
      } catch (error) {
        return failureOf(error)
      }
      trackQueueJob(data.id)
      mesh3dSourceRef.current = sourcePath
      setMesh3dJobId(data.id)
      host.refresh()
      return { ok: true, jobId: data.id }
    } finally {
      workshopLockRef.current = false
      setWorkshopOpBusy(false)
    }
  }

  const mesh3dCtxRef = React.useRef({ state, library, ui, reviewJob, t })
  mesh3dCtxRef.current = { state, library, ui, reviewJob, t }
  React.useEffect(() => {
    void state?.jobs
    void state?.lastJob
    if (!mesh3dJobId) return
    const { state: curState, library: curLib, ui: curUi, reviewJob: curReviewJob, t: translate } = mesh3dCtxRef.current
    const job =
      (stateJobs(curState) as any[]).find((entry) => entry.id === mesh3dJobId) ||
      (curState?.lastJob?.id === mesh3dJobId ? curState.lastJob : null)
    if (!job || !['done', 'failed', 'cancelled'].includes(job.status)) return
    setMesh3dJobId('')
    if (job.status === 'done') {
      curLib.loadHistory?.()
      if (
        job.mediaType === 'spatial3dgs' ||
        curUi.panelMode === 'mesh3d' ||
        (curUi.view === 'workshop' && workshopFocusRef.current === mesh3dSourceRef.current)
      ) {
        curReviewJob(job)
      }
    } else if (job.status === 'failed') {
      setMesh3dError(job.error?.message || translate('studio.mesh3d.submitFailed'))
      curUi.fail(job.error?.code, job.error?.message)
    }
  }, [mesh3dJobId, state?.jobs, state?.lastJob])

  /**
   * 为已有白模生成 PBR 贴图（Phase 2 两段式工作流的第二段）。
   *
   * 网格读本地文件后以 base64 上传，源图沿用作品血统里的 `sourceImage`（没有则用当前
   * 3D 表单里的源图）。产物与生成产物同构：新目录 + `sourceImage`/`rootImage` 溯源。
   */
  async function runMesh3dPaint({ meshPath, sourcePath }: any) {
    const targetMesh = typeof meshPath === 'string' ? meshPath.trim() : ''
    if (!targetMesh) return { ok: false, code: 'invalid_request', message: t('studio.mesh3d.paintNoMesh') }
    if (workshopLockRef.current) return { ok: false, message: t('studio.mesh3d.submitting') }
    workshopLockRef.current = true
    setMesh3dError('')
    setWorkshopOpBusy(true)
    try {
      const creationProvider = await waitForProvider()
      if (!creationProvider) return { ok: false, code: 'provider_save_failed' }
      // 网格是二进制 GLB，不能过 canvas 解码（那会把几何压成一张图）；直接读字节再 base64。
      const meshB64 = await alive(readBinaryBase64(referenceUrlOf(targetMesh)))
      if (!meshB64) {
        setMesh3dError(t('studio.mesh3d.paintMeshUnreadable'))
        return { ok: false, code: 'invalid_request', message: t('studio.mesh3d.paintMeshUnreadable') }
      }
      const source = typeof sourcePath === 'string' && sourcePath.trim()
        ? { path: sourcePath.trim() }
        : null
      if (!source) {
        setMesh3dError(t('studio.mesh3d.paintNoSource'))
        return { ok: false, code: 'invalid_request', message: t('studio.mesh3d.paintNoSource') }
      }
      let data
      try {
        data = await submitGenerateMutation.mutateAsync({
          tool: MESH3D.paint.op,
          provider: creationProvider,
          reference: source,
          mesh3d: {
            model: MESH3D.paint.model,
            mesh_b64: meshB64,
            seed: Math.floor(Math.random() * MESH3D.seed.max),
          },
        })
      } catch (error) {
        const failure = failureOf(error)
        setMesh3dError(failure.message || t('studio.mesh3d.paintFailed'))
        return failure
      }
      trackQueueJob(data.id)
      setMesh3dJobId(data.id)
      host.refresh()
      return { ok: true, jobId: data.id }
    } finally {
      workshopLockRef.current = false
      setWorkshopOpBusy(false)
    }
  }

  /**
   * 为当前图像生成单图前馈 3DGS 视差资产（实验特性：`tool=spatial3dgs`）。
   */
  async function runSpatial3dgs({
    sourcePath,
    model = SPATIAL3DGS.defaultModel,
    format = SPATIAL3DGS.defaultFormat,
  }: any = {}) {
    if (workshopLockRef.current) return { ok: false, message: t('studio.mesh3d.submitting') }
    const preparedPath = typeof sourcePath === 'string' ? sourcePath.trim() : ''
    if (!preparedPath) {
      return { ok: false, code: 'invalid_request', message: t('studio.spatial3dgs.selectImage') }
    }
    workshopLockRef.current = true
    setMesh3dError('')
    setWorkshopOpBusy(true)
    try {
      const hwEval = evaluateWorkshopCompute(getCompute()?.hardware, { op: SPATIAL3DGS.op, model })
      const localReady = hwEval?.localEligible === true
      const creationProvider = localReady ? (getCompute()?.provider || provider || 'local-gpu') : await waitForProvider()
      if (!creationProvider) return { ok: false, code: 'provider_save_failed' }
      if (!localReady) {
        const caps = mesh3dRemoteCapabilities({ ...getCompute(), session: control.session })
        const remoteTools = Array.isArray(caps?.tools) ? caps.tools : null
        if (remoteTools && !remoteTools.includes(SPATIAL3DGS.op)) {
          const msg = t('studio.spatial3dgs.unsupported')
          setMesh3dError(msg)
          ui.fail('load_failed', msg)
          return { ok: false, code: 'load_failed', message: msg }
        }
      }
      let data
      try {
        data = await submitGenerateMutation.mutateAsync({
          tool: SPATIAL3DGS.op,
          provider: creationProvider,
          execution: localReady ? 'local' : 'auto',
          reference: { path: preparedPath },
          spatial3dgs: { model, format, precision: SPATIAL3DGS.defaultPrecision },
        })
      } catch (error) {
        const failure = failureOf(error)
        setMesh3dError(failure.message)
        ui.fail(failure.code, failure.message)
        return failure
      }
      trackQueueJob(data.id)
      mesh3dSourceRef.current = preparedPath
      setMesh3dJobId(data.id)
      ui.showToast(t('studio.spatial3dgs.queued'))
      host.refresh()
      return { ok: true, jobId: data.id }
    } finally {
      workshopLockRef.current = false
      setWorkshopOpBusy(false)
    }
  }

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
      let result
      try {
        result = await submitWorkshopOpMutation.mutateAsync(request)
      } catch (error) {
        const failure = failureOf(error)
        ui.fail(failure.code, failure.message)
        ui.showToast(t('studio.workshop.opFailed'))
        return failure
      }
      setWorkshopJobId(result.jobId)
      trackQueueJob(result.jobId)
      triggerQueueFly(flyOriginRect, { url: workshopEntry?.image?.url || '' })
      ui.showToast(t('studio.workshop.opQueued'))
      host.refresh()
      return { ok: true as const, ...result }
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
    useMesh3dCaptureAsControl,
    runMesh3d,
    runMesh3dPaint,
    runSpatial3dgs,
    runWorkshopOp,
    workshopSaved,
    resetWorkshopState,
    setWorkshopFocus,
  }
}

/**
 * 创作台焦点与来源同源收口（recallTarget / previewWork / openPath / reviewJob /
 * restoreOriginal / openImageTool / activateImport / importFrame / 草稿焦点切换）。
 */

import { concatVideosRequest } from '../../api/core.ts'
import { importImageFile } from '../../api/resources.ts'
import { formatText } from '../../logic/format.js'
import { isBareImportOf, iteratePatch, previewRecallOf } from '../../logic/generate.js'
import { importPrecheckOf } from '../../logic/import.js'

export interface StudioNavigationDeps {
  t: (key: string, vars?: Record<string, unknown>) => string
  alive: <T>(p: Promise<T>) => Promise<T | null>
  ui: any
  form: any
  library: any
  imageTool: any
  presets: any[]
  provider: string
  importLocked: boolean
  removeQueueJob: (id: unknown) => boolean
  dismissFinishedJobsForEntry: (entry: any) => number
  dismissFinishedJobsForPath: (path: unknown) => number
}

export function createStudioNavigation(deps: StudioNavigationDeps) {
  const {
    t,
    alive,
    ui,
    form,
    library,
    imageTool,
    presets,
    provider,
    importLocked,
    removeQueueJob,
    dismissFinishedJobsForEntry,
    dismissFinishedJobsForPath,
  } = deps

  function entryByPath(path: unknown) {
    const target = typeof path === 'string' ? path.trim() : ''
    if (!target) return null
    const gallery = Array.isArray(library.gallery) ? library.gallery : []
    const found = gallery.find((entry: any) => entry && entry.image && entry.image.path === target)
    if (found) return found
    const items = Array.isArray(library.items) ? library.items : []
    for (const item of items) {
      const images = item && Array.isArray(item.images) ? item.images : []
      const image = images.find((candidate: any) => candidate && candidate.path === target)
      if (image) return { image, item }
    }
    return null
  }

  function focusNewDraft() {
    imageTool.closeTool()
    const opened = form.openDraft()
    if (!opened && form.origin) form.detachOrigin()
    library.focusDraft()
    ui.setView('studio')
  }

  function newDraft() {
    imageTool.closeTool()
    form.newCreation()
    if (ui.panelMode === 'mesh3d') ui.setPanelMode('form')
    library.newDraft()
    ui.setCompareOpen(false)
    ui.setView('studio')
  }

  function newMesh3dCreation() {
    imageTool.closeTool()
    form.newCreation()
    library.newDraft()
    ui.setCompareOpen(false)
    ui.setView('studio')
    ui.setPanelMode('mesh3d')
    return true
  }

  function prepareAssistantCreation() {
    if (!importLocked) return false
    imageTool.closeTool()
    library.focusDraft()
    ui.setCompareOpen(false)
    return true
  }

  function openPreviousDraft(index: number) {
    imageTool.closeTool()
    if (!form.openPreviousDraft(index)) return
    library.focusDraft()
    ui.setView('studio')
  }

  function recallTarget(target: any, options: { notice?: boolean } = {}) {
    if (target?.image?.mediaType === 'mesh3d') return
    const notice = options.notice !== false
    if (isBareImportOf(target)) {
      if (form.dirty || form.draftEditing) {
        const parked = form.parkDraft()
        if (notice && parked) ui.showToast(t('studio.toast.draftKept'))
      }
      form.detachOrigin()
      return
    }
    const patch = iteratePatch(target, form.form, presets, library.items)
    const targetPath = target && target.image && typeof target.image.path === 'string' ? target.image.path.trim() : ''
    const decision = previewRecallOf({
      dirty: form.dirty,
      hasTargetDraft: Boolean(targetPath && form.hasWorkDraft(targetPath)),
      hasDraft: false,
      patch,
    })
    const parked = decision.park || form.draftEditing ? form.parkDraft() : null
    const noticeKey =
      decision.noticeKey === 'studio.toast.draftKept' && !parked ? 'studio.toast.recalled' : decision.noticeKey
    if (notice && noticeKey) ui.showToast(t(noticeKey))
    if (decision.action !== 'recall') return
    form.applyRecall(patch, target)
  }

  function previewWork(entry: any) {
    const target = entry && entry.image ? entry : null
    if (!target) return
    imageTool.closeTool()
    ui.setCompareOpen(false)
    library.selectImage(target)
    if (target.image.mediaType === 'mesh3d') ui.setPanelMode('mesh3d')
    else if (ui.panelMode === 'mesh3d') ui.setPanelMode('form')
    dismissFinishedJobsForEntry(target)
    recallTarget(target)
  }

  function openPath(path: unknown) {
    const target = typeof path === 'string' ? path.trim() : ''
    if (!target) return
    const entry = entryByPath(target)
    if (entry) {
      previewWork(entry)
      return
    }
    imageTool.closeTool()
    ui.setCompareOpen(false)
    dismissFinishedJobsForPath(target)
    if (form.dirty || form.draftEditing) form.parkDraft()
    library.openMessage(target)
    form.detachOrigin()
  }

  function dropWorkToStage(payload: any) {
    const direct = payload && payload.entry && payload.entry.image ? payload.entry : null
    const path =
      (direct && direct.image && typeof direct.image.path === 'string' ? direct.image.path.trim() : '') ||
      (payload && typeof payload.path === 'string' ? payload.path.trim() : '')
    if (direct) {
      previewWork(direct)
      return true
    }
    if (path) {
      openPath(path)
      return true
    }
    return false
  }

  function reviewJob(job: any) {
    if (!job || typeof job !== 'object') return false
    const isTerminal = job.status === 'done' || job.status === 'failed' || job.status === 'cancelled'
    const outImages = job.output && Array.isArray(job.output.images) ? job.output.images : []
    const params = job.params && typeof job.params === 'object' ? job.params : null
    const firstOut = outImages.find((img: any) => img && img.path) || null
    if (isTerminal && firstOut && firstOut.path) {
      ui.setView('studio')
      ui.setZoom(false)
      const existing = entryByPath(firstOut.path)
      if (existing) {
        previewWork(existing)
      } else {
        previewWork({
          image: firstOut,
          item: {
            mediaType: firstOut.mediaType,
            jobId: job.id,
            prompt: job.params && typeof job.params.prompt === 'string' ? job.params.prompt : '',
            presetId: job.presetId || (job.params && job.params.presetId) || '',
            provider: job.provider || '',
            device: job.device || '',
            params: job.params || null,
            images: outImages,
          },
        })
      }
      removeQueueJob(job.id)
      return true
    }
    const sourcePath =
      (typeof job.parentPath === 'string' && job.parentPath) ||
      (params && typeof params.parentPath === 'string' && params.parentPath) ||
      (params && params.reference && typeof params.reference.sourcePath === 'string' && params.reference.sourcePath) ||
      (params && Array.isArray(params.references) && typeof params.references[0] === 'string' && params.references[0]) ||
      ''
    if (sourcePath) {
      ui.setView('studio')
      ui.setZoom(false)
      openPath(sourcePath)
      if (isTerminal) removeQueueJob(job.id)
      return true
    }
    if (params && typeof params.prompt === 'string') {
      ui.setView('studio')
      ui.setPanelMode('form')
      ui.setZoom(false)
      ui.setCompareOpen(false)
      const isSameActiveJob = !isTerminal && library.workspaceMode === 'new_draft' && library.newDraftJobId === job.id
      if (isSameActiveJob && !form.dirty && !form.draftEditing) return true
      if (form.dirty || form.draftEditing) form.parkDraft()
      const targetPreset = presets.find((item) => item && item.id === (job.presetId || params.presetId)) || null
      const patch: Record<string, unknown> = { prompt: params.prompt }
      if (typeof params.negative === 'string') patch.negative = params.negative
      if (Number.isFinite(Number(params.width))) patch.width = Number(params.width)
      if (Number.isFinite(Number(params.height))) patch.height = Number(params.height)
      if (Number.isFinite(Number(params.steps))) patch.steps = Number(params.steps)
      if (Number.isFinite(Number(params.cfg))) patch.cfg = Number(params.cfg)
      if (params.seed !== undefined && params.seed !== null) patch.seed = String(params.seed)
      form.applyJobRecall(patch, targetPreset)
      if (isTerminal) {
        library.focusDraft()
        removeQueueJob(job.id)
      } else {
        library.markNewDraftSubmitted(job.id)
      }
      return true
    }
    return false
  }

  function restoreOriginal() {
    const source = form.restoreOriginal()
    if (!source) return false
    imageTool.closeTool()
    const path = source && typeof source.path === 'string' ? source.path.trim() : ''
    const entry = path ? entryByPath(path) : null
    ui.setView('studio')
    ui.setPanelMode('form')
    ui.setZoom(false)
    ui.setCompareOpen(false)
    if (path && !entry) {
      library.focusDraft()
      ui.showToast(t('studio.toast.restoredOriginalMissing'))
      return true
    }
    if (entry) library.selectImage(entry)
    ui.showToast(t('studio.toast.restoredOriginal'))
    return true
  }

  function openImageTool(kind: any, entry?: any, options: any = {}) {
    if (provider === 'cloud-api') {
      const toolId = typeof kind === 'string' ? kind : kind && typeof kind === 'object' ? kind.id : ''
      const cloudOutpaint = presets.some((item) => item && item.supportsOutpaint === true)
      if (toolId !== 'upscale' && !(toolId === 'outpaint' && cloudOutpaint)) {
        ui.showToast(t(toolId === 'outpaint' ? 'studio.cloudApi.outpaintLocked' : 'studio.cloudApi.toolBlocked'))
        return false
      }
    }
    const target = entry || library.selected
    if (!target) {
      ui.showToast(t('studio.imageTool.blockedTarget'))
      return false
    }
    if (form.dirty || form.draftEditing) form.parkDraft()
    if (!imageTool.openTool(kind, target)) return false
    if (typeof options.atlasPrompt === 'string' && options.atlasPrompt.trim()) {
      imageTool.patchDraft({ prompt: options.atlasPrompt.trim() })
    }
    if (options.photoRetouch && typeof options.photoRetouch === 'object') {
      imageTool.setPhotoRetouch(options.photoRetouch)
    }
    if (options.recall === true && target.image) recallTarget(target, { notice: false })
    library.selectImage(target.image ? target : { image: target })
    ui.setCompareOpen(false)
    ui.setView('studio')
    if (options.keepPanel !== true) ui.setPanelMode('form')
    ui.setZoom(false)
    return true
  }

  function zoomWork(entry: any) {
    if (!entry) return false
    if (entry.image) recallTarget(entry, { notice: false })
    dismissFinishedJobsForEntry(entry)
    library.zoomImage(entry)
    return true
  }

  function activateImport(entry: any, options: any = {}) {
    const target = entry && entry.image ? entry : null
    if (!target) return false
    imageTool.closeTool()
    library.selectImage(target)
    recallTarget(target, { notice: false })
    ui.setView('studio')
    ui.setPanelMode('form')
    ui.setZoom(false)
    ui.setCompareOpen(false)
    const generation = entry.generation && typeof entry.generation === 'object' ? entry.generation : null
    const toastKey =
      options && typeof options.toastKey === 'string' && options.toastKey
        ? options.toastKey
        : generation
          ? 'studio.import.metaFound'
          : 'studio.import.done'
    ui.showToast(t(toastKey))
    if (typeof library.loadHistory === 'function') library.loadHistory()
    return true
  }

  async function importFrame(payload: any) {
    const dataUrl = payload && typeof payload.dataUrl === 'string' ? payload.dataUrl : ''
    if (!dataUrl.startsWith('data:image/')) return null
    const precheck = importPrecheckOf({ dataUrl })
    if (!precheck.ok) {
      if (ui && typeof ui.showToast === 'function')
        ui.showToast(formatText(t(precheck.errorKey), precheck.params || null))
      return null
    }
    const response: any = await alive(
      importImageFile({
        data: precheck.dataUrl,
        name: (payload && typeof payload.name === 'string' && payload.name) || precheck.name || undefined,
      }),
    )
    if (!response) return null
    const entry = response.ok && response.data ? response.data.entry : null
    if (!entry) {
      if (ui && typeof ui.showToast === 'function') ui.showToast(t('studio.import.failed'))
      return null
    }
    if (payload && payload.silent === true) {
      if (typeof library.loadHistory === 'function') library.loadHistory()
      return entry
    }
    activateImport(entry, {
      toastKey: payload && payload.phase === 'last' ? 'studio.video.captureDoneLast' : 'studio.video.captureDoneFirst',
    })
    return entry
  }

  async function concatShots(payload: { paths: string[]; title?: string; totalDuration?: number | null }) {
    const paths = Array.isArray(payload?.paths) ? payload.paths.filter(Boolean) : []
    if (paths.length < 2) {
      ui.showToast(t('studio.video.shotStripNeedTwo'))
      return null
    }
    const response: any = await alive(
      concatVideosRequest({
        paths,
        title: payload?.title,
        totalDuration: payload?.totalDuration,
      }),
    )
    if (!response) return null
    if (!response.ok || !response.data?.entry) {
      const msg = response.error || t('studio.video.concatFailed')
      ui.showToast(msg)
      return null
    }
    const entry = response.data.entry
    const modeKey = response.data.mode === 'reencode' ? 'studio.video.concatDoneReencode' : 'studio.video.concatDone'
    ui.showToast(formatText(t(modeKey), { count: paths.length }))
    if (typeof library.loadHistory === 'function') await library.loadHistory()
    if (entry?.image?.path) openPath(entry.image.path)
    return entry
  }

  return {
    entryByPath,
    focusNewDraft,
    newDraft,
    newMesh3dCreation,
    prepareAssistantCreation,
    openPreviousDraft,
    recallTarget,
    previewWork,
    openPath,
    dropWorkToStage,
    reviewJob,
    restoreOriginal,
    openImageTool,
    zoomWork,
    activateImport,
    importFrame,
    concatShots,
  }
}

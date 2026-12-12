/**
 * 左栏参考图槽的组合层动作（增删、切支持参考预设、舞台作品设为参考图、降级整图重绘）。
 */

import { formatText } from '../../logic/format.js'
import { isBareImportOf } from '../../logic/generate.js'
import { img2imgEntryAvailableOf, presetAvailableForProvider } from '../../logic/preset.js'
import { referenceItemOf, referenceListOf, supportsReferenceOf } from '../../logic/reference.js'
import type { DomRectLike } from './useStudioFlyEffects.ts'

export interface StudioReferenceActionsDeps {
  t: (key: string, vars?: Record<string, unknown>) => string
  ui: any
  form: any
  library: any
  imageTool: any
  presets?: any[]
  provider?: string
  importLocked: boolean
  entryByPath: (path: unknown) => any
  openImageTool: (kind: string, entry?: any, options?: Record<string, unknown>) => boolean
  captureStagePrintRect: () => DomRectLike | null
  triggerReferenceFly: (target: any, fromRect: DomRectLike | null) => void
}

export function createStudioReferenceActions(deps: StudioReferenceActionsDeps) {
  const {
    t,
    ui,
    form,
    library,
    imageTool,
    presets,
    provider,
    importLocked,
    entryByPath,
    openImageTool,
    captureStagePrintRect,
    triggerReferenceFly,
  } = deps

  function addReference(entry: any) {
    const resolved =
      typeof entry === 'string'
        ? entryByPath(entry) || entry
        : entry && typeof entry === 'object' && !entry.image && typeof entry.path === 'string'
          ? entryByPath(entry.path) || entry
          : entry
    const outcome = form.addReference(resolved)
    if (outcome.ok) {
      ui.showToast(t('studio.reference.addedToSlot'))
      return true
    }
    if (outcome.reason === 'duplicate') ui.showToast(t('studio.reference.duplicate'))
    else if (outcome.reason === 'full') ui.showToast(formatText(t('studio.reference.full'), { max: form.referenceMax }))
    else ui.showToast(t('studio.reference.invalidPath'))
    return false
  }

  function removeReference(path: unknown) {
    return form.removeReference(path)
  }

  function swapReferences() {
    return form.swapReferences()
  }

  function switchToReferencePreset() {
    if (form.referenceSupported) return false
    const target = form.referenceSwitchPreset
    if (!target) {
      ui.showToast(t('studio.reference.noPreset'))
      return false
    }
    form.selectPreset(target)
    ui.showToast(formatText(t('studio.reference.switched'), { preset: form.referenceSwitchLabel }))
    return true
  }

  function useAsReference(entry?: any) {
    const target = entry || library.selected
    if (!target || !target.image) {
      ui.showToast(t('studio.reference.noTarget'))
      return false
    }
    if (target.image.mediaType === 'video' || !referenceItemOf(target)) {
      ui.showToast(t('studio.reference.invalidPath'))
      return false
    }
    const targetPreset = form.referenceSupported ? null : form.referenceSwitchPreset
    const effectiveSupportsRef = supportsReferenceOf(targetPreset || form.activePreset)
    const isFromStage = Boolean(
      effectiveSupportsRef &&
        ui.view !== 'gallery' &&
        library.selected &&
        library.selected.image &&
        library.selected.image.path === target.image.path,
    )
    const flyFromRect = isFromStage ? captureStagePrintRect() : null
    if (library.workspaceMode === 'work' || importLocked) {
      const targetIsBare = isBareImportOf(target) || (target === library.selected && importLocked)
      imageTool.closeTool()
      form.startNewDraftFromWork({
        preset: targetPreset,
        clearPrompt: targetIsBare,
        referenceEntry: target,
      })
      library.focusDraft()
    } else {
      const outcome = form.addReference(target)
      if (!outcome.ok) {
        if (outcome.reason === 'duplicate') ui.showToast(t('studio.reference.duplicate'))
        else if (outcome.reason === 'full')
          ui.showToast(formatText(t('studio.reference.full'), { max: form.referenceMax }))
        else ui.showToast(t('studio.reference.invalidPath'))
        return false
      }
      if (targetPreset) form.selectPreset(targetPreset)
    }
    if (flyFromRect) triggerReferenceFly(target, flyFromRect)
    if (targetPreset) {
      ui.showToast(formatText(t('studio.reference.switched'), { preset: form.referenceSwitchLabel }))
    } else if (form.referenceSupported) {
      ui.showToast(t('studio.reference.addedToSlot'))
    } else {
      ui.showToast(t('studio.reference.addedUnsupported'))
    }
    ui.setView('studio')
    ui.setPanelMode('form')
    ui.setZoom(false)
    return true
  }

  function referenceToImg2img() {
    const first = referenceListOf(form.form.references)[0]
    if (!first) {
      ui.showToast(t('studio.reference.emptySlot'))
      return false
    }
    const entry = entryByPath(first.path) || {
      image: { path: first.path, url: first.url, width: first.width, height: first.height },
      item: null,
    }
    return openImageTool('img2img', entry)
  }

  /** 单图入口只绑定舞台工具，不添加参考槽，也不回读所选作品的参数到主表单。 */
  function openImg2imgFromReference(value: unknown) {
    if (!img2imgEntryAvailableOf(form.activePreset)) {
      ui.showToast(t('studio.reference.redrawUnavailable'))
      return false
    }
    const reference = referenceItemOf(value)
    if (!reference) {
      ui.showToast(t('studio.reference.invalidPath'))
      return false
    }
    const entry = typeof value === 'string'
      ? entryByPath(reference.path) || { image: reference, item: null }
      : value && typeof value === 'object' && 'image' in value
        ? value
        : entryByPath(reference.path) || { image: reference, item: null }
    return openImageTool('img2img', entry, { presetId: form.activePreset.id, keepWorkspace: true })
  }

  function resolveVideoPreset() {
    if (
      form.activePreset &&
      form.activePreset.mediaType === 'video' &&
      supportsReferenceOf(form.activePreset) &&
      (!provider || presetAvailableForProvider(form.activePreset, provider))
    ) {
      return form.activePreset
    }
    const list = Array.isArray(presets) ? presets : []
    const videoList = list.filter((item) => item && item.mediaType === 'video')
    if (provider) {
      const forProvider = videoList.find(
        (item) => supportsReferenceOf(item) && presetAvailableForProvider(item, provider),
      )
      if (forProvider) return forProvider
    }
    return videoList.find((item) => supportsReferenceOf(item)) || videoList[0] || null
  }

  /**
   * Stage「转视频（Animate）」与「从尾帧续写（Extend）」统一入口：
   * 锁入首帧槽、自动切入视频预设上下文、清空原图静态提示词（遵循 I2V 不照搬静态标签红线）。
   */
  function animateImage(entry?: any, options?: { toastKey?: string }) {
    const target = entry || library.selected
    if (!target || !target.image) {
      ui.showToast(t('studio.reference.noTarget'))
      return false
    }
    if (target.image.mediaType === 'video' || !referenceItemOf(target)) {
      ui.showToast(t('studio.reference.invalidPath'))
      return false
    }
    const videoPreset = resolveVideoPreset()
    if (!videoPreset) {
      ui.showToast(t('studio.video.noVideoPreset'))
      return false
    }
    const isFromStage = Boolean(
      ui.view !== 'gallery' &&
        library.selected &&
        library.selected.image &&
        library.selected.image.path === target.image.path,
    )
    const flyFromRect = isFromStage ? captureStagePrintRect() : null
    imageTool.closeTool()
    form.startNewDraftFromWork({
      preset: videoPreset,
      clearPrompt: true,
      referenceEntry: target,
    })
    library.focusDraft()
    if (flyFromRect) triggerReferenceFly(target, flyFromRect)
    ui.showToast(t(options?.toastKey || 'studio.video.animateReady'))
    ui.setView('studio')
    ui.setPanelMode('form')
    ui.setZoom(false)
    return true
  }

  return {
    addReference,
    removeReference,
    swapReferences,
    switchToReferencePreset,
    useAsReference,
    animateImage,
    referenceToImg2img,
    openImg2imgFromReference,
  }
}

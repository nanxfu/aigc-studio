/**
 * 左栏参考图槽的组合层动作（增删、切支持参考预设、舞台作品设为参考图或底图）。
 */

import { formatText } from '../../logic/format.js'
import { isBareImportOf } from '../../logic/generate.js'
import { img2imgModeOf, presetAvailableForProvider, referencePresetOf } from '../../logic/preset.js'
import { referenceItemOf, supportsReferenceOf } from '../../logic/reference.js'
import type { DomRectLike } from './useStudioFlyEffects.ts'
import { requestPromptFocus } from '../studioDomRefs.js'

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

  function keepFirstReference() {
    return form.keepFirstReference()
  }

  function redrawInForm(entry?: any) {
    const target = entry || library.selected
    if (!target || !referenceItemOf(target)) {
      ui.showToast(t('studio.reference.invalidPath'))
      return false
    }
    let preset = form.activePreset
    let switchedPreset = false
    if (!img2imgModeOf(preset) || (provider && !presetAvailableForProvider(preset, provider))) {
      const list = Array.isArray(presets) ? presets : []
      preset = referencePresetOf(list.filter((item) => img2imgModeOf(item)
        && (!provider || presetAvailableForProvider(item, provider))))
      if (!preset) {
        ui.showToast(t('studio.reference.img2imgUnavailable'))
        return false
      }
      switchedPreset = true
    }
    imageTool.closeTool()
    let outcome
    if (library.workspaceMode === 'work' || importLocked) {
      outcome = form.startNewDraftFromWork({
        preset,
        clearPrompt: isBareImportOf(target) || (target === library.selected && importLocked),
        referenceEntry: target,
      })
      if (outcome.ok) library.focusDraft()
    } else {
      if (switchedPreset) form.selectPreset(preset)
      outcome = form.setBaseReference(target)
    }
    if (!outcome.ok && outcome.reason !== 'duplicate') {
      ui.showToast(outcome.reason === 'full'
        ? formatText(t('studio.reference.full'), { max: form.referenceMax })
        : t('studio.reference.invalidPath'))
      return false
    }
    ui.setView('studio')
    ui.setPanelMode('form')
    ui.setZoom(false)
    requestPromptFocus()
    if (switchedPreset) ui.showToast(formatText(t('studio.reference.switched'), { preset: preset.label || preset.short || preset.id }))
    if (outcome.ok && outcome.referenceAdded !== false && !switchedPreset) ui.showToast(t('studio.reference.addedToSlot'))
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
    keepFirstReference,
    redrawInForm,
    useAsReference,
    animateImage,
  }
}

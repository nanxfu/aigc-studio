/**
 * 表单域：提示词 / 负向 / 预设 / 画幅比例 / 润色与英译。
 *
 * 负责表单状态、预设同步 effect、草稿托管状态机与生成请求体拼装。
 * 依赖入参：{ t, isEn, alive, ui, preset, initialPrompt }；preset 是宿主的预设配置
 * { presets, defaultPreset }，由组合层从宿主状态解析后传入。
 *
 * 0.10.0：删除风格与风格后缀；排除项是否可用统一由 shared/models-guide.js 的
 * `negativePromptActive()` 判定，展示与提交用同一个布尔值。
 *
 * 原生多图参考与单图底图重绘共用 references；strength 属于本表单与草稿。
 * 蒙版绘制与局部重绘参数由舞台图片工具（`useImageTool`）负责。
 *
 * 阶段十五 Phase A1：左栏未提交修改不再拦胶片条回填，而是「托管」进最左端草稿卡：
 *  - `origin`：当前表单参数的来源作品 `{ path, prompt, patch }`；
 *  - `draft`：托管的草稿槽 `{ source, form, editing }`（形状见 logic/form.js）；
 *  - parkDraft / openDraft / clearDraft / restoreOriginal 是这条链路仅有的四个动作，
 *    组合层只在「切预览 / 点草稿卡 / 提交成功 / 新建创作 / 还原原图」时调用它们。
 *
 * 阶段十五 Phase C2：左栏新增原生参考图槽（`references`，形状见 `logic/reference.js`）。
 * 槽位属于表单状态：挂载 / 移除 / 换图都算 dirty，会随草稿一起托管；
 * 回填作品与还原原图清空槽位（展示的是那张作品的干净基准），新建创作同样清空。
 */

import React from 'react'

import { LIMITS } from '../../../shared/contract.js'
import {
  applyRuntimeSizePolicy,
  generationSizeForRatio,
  generationTierIdForSize,
  normalizeGenerationSize,
  tierGenerationSize,
  tierGenerationSizeForAspect,
} from '../../../shared/generation-size.js'
import { negativePromptActive, promptMaxCharsOf, stepModeOf } from '../../../shared/models-guide.js'
import { localGpuAssetOf } from '../../../shared/local-gpu-ui.js'
import { normalizeHiresFix } from '../../../shared/hires-fix.js'
import { providerVariantPatch } from '../../../shared/variants.js'
import { normalizeLoraSpec, supportsStyleLora } from '../../../shared/game-styles.js'

import { useRuntimePlanQuery } from '../../query/useCatalogQueries.ts'
import { useControlNetEditQuery } from '../../query/useControlNetQueries.ts'
import { clampInt, clampNumber } from '../../logic/clamp.js'
import { formatText } from '../../logic/format.js'
import {
  creativeSnapshotOf,
  draftSourceOf,
  draftViewOf,
  formDraftChangesOf,
  formSnapshotOf,
  hasBlankDraftContent,
  isFormDirty,
  lruWorkFormDrafts,
  newCreationPatch,
} from '../../logic/form.js'
import {
  reconcileFormForContext,
} from '../../logic/formReconcile.js'
import { buildGenerateBody, presetLabelOf } from '../../logic/generate.js'
import {
  creationModeOf,
  detectCjk,
  effectivePresetForVariant,
  hintOf,
  img2imgModeOf,
  inpaintOnlyOf,
  presetAvailableForProvider,
  presetNeedsEnglish,
  presetSelectPatch,
  ratioIdOf,
  variantRequestOf,
  videoRatioDimensions,
} from '../../logic/preset.js'
import {
  mesh3dModelOf,
  normalizeMesh3dModel,
  normalizeMesh3dResolution,
  normalizeMesh3dSeed,
} from '../../logic/mesh3dForm.js'
import {
  applyNegativePatch,
  negativeLayersPatch,
  negativePromptOf,
  resolveNegativeLayers,
} from '../../logic/prompt.js'
import {
  referenceAdd,
  referenceHas,
  referenceItemOf,
  referenceListOf,
  referenceMaxCount,
  nativeReferencePresetOf,
  referencePurgeOf,
  referenceRemove,
  referenceSwap,
  supportsReferenceOf,
} from '../../logic/reference.js'
import {
  clearDraftTransition,
  clearWorkDraftTransition,
  discardBlankDraftTransition,
  markBlankDraftSubmittedTransition,
  openDraftTransition,
  parkDraftTransition,
  reopenBlankDraftTransition,
  replaceBlankDraftState,
  restoreOriginalTransition,
  restoreStudioFormSession,
  settleBlankDraftJobTransition,
} from '../../logic/studioTransition.js'
import {
  controlModesOf,
  controlDefaultsOf,
  controlStateOf,
  isControlImageSource,
  supportsControlNetOf,
} from '../../logic/control.js'
import { DEFAULT_RATIOS, ratioToSize } from '../presets.js'
import { isCustomModelPresetId } from '../../../shared/custom-models.js'
import { matchRatioIdForDimensions, resolvePresetMatchForInspiration } from '../../logic/inspiration.js'
import { styleLoraToActiveLoras } from '../../../shared/lora-card.js'
import { INITIAL_FORM_VALUES, useFormStore } from '../../stores/useFormStore.ts'
import {
  AUTOSAVE_DRAFT_KEY,
  clearAutosavedDraft,
  readAutosavedDraft,
  readSavedMesh3dForm,
  readSavedModePreset,
  readSavedPreset,
  writeSavedMesh3dForm,
  writeSavedModePreset,
  writeSavedPreset,
} from '../sessionSnapshot.js'
import { usePromptRefine } from './usePromptRefine.js'

export {
  AUTOSAVE_DRAFT_KEY,
  clearAutosavedDraft,
  readAutosavedDraft,
  readSavedMesh3dForm,
  readSavedModePreset,
}

/** 只比较采样规则，Host 轮询、下载状态与模型列表变化不代表用户的参数已过期。 */
function samplingContractOf(preset) {
  if (!preset) return ''
  const recipe = (item) => [item.id, item.tier, item.steps, item.cfg, item.stepRange]
  return JSON.stringify([
    recipe(preset),
    (preset.precisionOptions || []).map(recipe),
  ])
}

/**
 * @param {{
 *   t: (key: string, vars?: Record<string, unknown>) => string,
 *   isEn: boolean,
 *   alive: <T>(promise: Promise<T>) => Promise<T|null>,
 *   ui: object,
 *   preset: { presets: Array<object>, defaultPreset?: string },
 *   provider?: string,
 *   configuredProviders?: Array<string>,
 *   localGpuPresets?: Array<string>,
 *   localGpu?: object|null,
 *   runtimeSession?: object|null,
 *   initialPrompt?: string,
 *   initialSession?: object|null,
 * }} deps
 */
export function useStudioForm({
  t,
  isEn,
  alive,
  ui,
  preset,
  provider = '',
  configuredProviders = [],
  localGpuPresets = [],
  localGpu = null,
  runtimeSession = null,
  initialPrompt,
  initialSession,
}) {
  const { presets, defaultPreset } = preset
  const localGpuPresetKey = Array.isArray(localGpuPresets) ? localGpuPresets.join(',') : ''
  const saved = initialSession && typeof initialSession === 'object' ? initialSession : null
  const hydratedRef = React.useRef(false)
  if (!hydratedRef.current) {
    hydratedRef.current = true
    const restored = restoreStudioFormSession({ saved, initialPrompt, emptyForm: INITIAL_FORM_VALUES })
    const mesh3d = readSavedMesh3dForm()
    const autosaved = !saved && !initialPrompt && !restored.form.prompt ? readAutosavedDraft() : null
    // 旧自动保存草稿一次性迁入统一会话快照后即删除，避免重启后再次恢复出同一份旧内容。
    if (autosaved) clearAutosavedDraft()
    const hydratedForm = {
      ...restored.form,
      ...(autosaved || {}),
      mesh3dModel: normalizeMesh3dModel(mesh3d?.model || restored.form.mesh3dModel),
      mesh3dResolution: normalizeMesh3dResolution(
        mesh3d?.resolution ?? restored.form.mesh3dResolution,
        mesh3dModelOf(mesh3d?.model || restored.form.mesh3dModel),
      ),
      mesh3dSeed: normalizeMesh3dSeed(mesh3d?.seed ?? restored.form.mesh3dSeed),
      mesh3dAutoCutout: mesh3d?.autoCutout !== false,
    }
    useFormStore.getState().hydrateSession({ ...restored, form: hydratedForm })
  }

  // 单一事实来源：表单、干净基准、来源作品、多作品草稿与空白草稿统一托管于 useFormStore，
  // 消除 6 组并行的 useState + useRef 镜像，保证连续同步调用始终读到最新原子快照。
  const form = useFormStore((s) => s.form)
  const cleanBaseline = useFormStore((s) => s.cleanBaseline)
  const origin = useFormStore((s) => s.origin)
  const workFormDrafts = useFormStore((s) => s.workFormDrafts)
  const blankDraft = useFormStore((s) => s.blankDraft)

  // 向后兼容需要 ref 语义的子 hook（如 usePromptRefine）：直接实时委托给 store，零手工同步。
  const formRef = React.useMemo(
    () => ({
      get current() {
        return useFormStore.getState().form
      },
    }),
    [],
  )

  // 当前预设是负向词能力与提示词书写口径的唯一来源（L1 联想 / 质检也用它）；
  // 必须早于 usePromptRefine，不能挪到下面的派生段。
  const activePreset = presets.find((item) => item.id === form.presetId) || null
  const activeLoras = React.useMemo(() => styleLoraToActiveLoras(form.styleLora), [form.styleLora])
  const mediaMode = activePreset?.mediaType === 'video'
    ? (Array.isArray(form.references) && form.references.length > 0 ? 'i2v' : 't2v')
    : 'image'
  const { clearRefineState, ...refineApi } = usePromptRefine({
    t,
    isEn,
    alive,
    ui,
    formPrompt: form.prompt,
    formRef,
    patchForm,
    // L1 联想 / 质检需要当前模型的提示词口径（danbooru / natural / concise）。
    activePreset,
    activeLoras,
    mediaMode,
  })
  const dirty = isFormDirty(form, cleanBaseline)
  const currentWorkDraft = origin && origin.path ? (workFormDrafts[origin.path] || null) : null
  const draft = currentWorkDraft || (origin && origin.path ? null : blankDraft)
  // 草稿派生状态：Rail 顶部状态行与「还原原图」只看当前表单及其所属作品。
  const draftView = draftViewOf({ draft: blankDraft, formDraft: currentWorkDraft, dirty, origin })

  // 比例由当前尺寸反推（按约分后的长宽比，而不是像素精确相等）：
  // 768×768 与 1024×1024 都算 1:1，800×600 算 4:3；切换预设改变宽高时也不会停在旧值上。
  const ratioId = ratioIdOf(form.width, form.height)

  const runtimeSessionKey = [
    runtimeSession?.state || '',
    runtimeSession?.provider || '',
    runtimeSession?.device || '',
    runtimeSession?.startedAt || '',
    runtimeSession?.error?.code || '',
    provider === 'local-gpu' ? localGpu?.engineReady === true : '',
  ].join('|')
  const runtimePreviewReady = provider === 'local-gpu'
    ? runtimeSession?.state === 'ready' || localGpu?.ok === true
    : Boolean(runtimeSession?.state === 'ready'
      && (!runtimeSession.provider || runtimeSession.provider === provider))
  const runtimePreviewable = Boolean(
    activePreset
    && activePreset.mediaType !== 'video'
    && provider !== 'cloud-api'
    && (activePreset.requiresRuntimePlan === true || (activePreset.precisionOptions?.length ?? 0) > 1),
  )
  // 预检是 advisory 的尺寸策略：冷启动 / 失败 / 过期一律回落到模型自带的执行范围。
  // 参数进 key，同一组参数在表单重排时直接命中缓存；请求本身由 Query 负责去重与取消。
  const runtimePlanInput = runtimePreviewReady && runtimePreviewable && activePreset
    ? {
        presetId: activePreset.id,
        provider,
        operation: 'generate',
        width: activePreset.size,
        height: activePreset.size,
        // 换会话 / 换设备后显存与可用精度都会变，预检结果必须跟着作废。
        session: runtimeSessionKey,
        ...(form.variantId && !['auto', 'full'].includes(form.variantId)
          ? { variantId: form.variantId }
          : {}),
      }
    : null
  const runtimePlanQuery = useRuntimePlanQuery(runtimePlanInput)
  const runtimeSizePolicy = runtimePlanInput ? (runtimePlanQuery.data ?? null) : null

  // Keep render-time sizing decisions and the actual form value on the same
  // policy. When preview drops to null, this clamps a previously opened 2K
  // value back to the conservative global range.
  const framePreset = activePreset
    ? applyRuntimeSizePolicy(activePreset, runtimeSizePolicy)
    : null
  React.useEffect(() => {
    void activePreset?.id
    void runtimeSizePolicy
    void form.width
    void form.height
    void form.hiresFix
    if (!framePreset || framePreset.mediaType === 'video') return
    const current = useFormStore.getState().form
    const size = normalizeGenerationSize(
      current.width,
      current.height,
      framePreset,
      { hiresFix: Boolean(current.hiresFix && framePreset.supportsHiresFix === true) },
    )
    if (size.width === Number(current.width) && size.height === Number(current.height)) return
    const next = { ...current, width: size.width, height: size.height }
    useFormStore.getState().commitSession({ form: next })
  }, [
    activePreset?.id,
    runtimeSizePolicy,
    framePreset,
    form.width,
    form.height,
    form.hiresFix,
  ])

  function sizePresetFor(item) {
    return item?.id && item.id === activePreset?.id && framePreset ? framePreset : item
  }

  const creationMode = ui?.panelMode === 'mesh3d' ? 'mesh3d' : creationModeOf(activePreset, form)
  const negativeHint = hintOf(activePreset)
  const negativeActive = negativePromptActive(activePreset, form.cfg)
  // 当前预设决定提示词的书写口径；含中文提示时给一条软提示，不拦截生成。
  const englishPromptHint = detectCjk(form.prompt) && presetNeedsEnglish(activePreset)
  // 原生参考图能力（Phase C2）：能力位来自当前预设；切换目标取列表里第一个 supportsReference
  // 的预设（首期只有 FLUX.2 Klein 4B），没有候选时界面只给说明、不静默换模型。
  const referenceSupported = supportsReferenceOf(activePreset)
  const img2imgMode = img2imgModeOf(activePreset)
  const controlSupported = supportsControlNetOf(activePreset)
  const controlModes = controlModesOf(activePreset)
  const controlDefaults = controlDefaultsOf(activePreset)
  const referenceSwitchPreset = nativeReferencePresetOf(presets)
  const referenceSwitchLabel = referenceSwitchPreset ? presetLabelOf(referenceSwitchPreset) : ''
  const referenceMax = img2imgMode ? 1
    : activePreset?.mediaType === 'video' && Number.isFinite(Number(activePreset?.video?.maxReferences))
    ? Number(activePreset.video.maxReferences)
    : provider === 'local-gpu' ? localGpuAssetOf(activePreset?.id, form.variantId)?.maxReferences || referenceMaxCount() : referenceMaxCount()
  const controlReadinessQuery = useControlNetEditQuery(
    activePreset?.id || '',
    { variantId: form.variantId || '', width: form.width || 1024, height: form.height || 1024 },
    provider === 'local-gpu' && img2imgMode && Boolean(form.control) && supportsControlNetOf(activePreset),
  )

  const prevProviderRef = React.useRef(provider)
  const samplingContractsRef = React.useRef(null)
  const samplingContracts = new Map(presets.map(item => [item.id, samplingContractOf(item)]))
  const samplingContractKey = JSON.stringify([...samplingContracts])

  // 来源切换只映射精度；采样校准只发生在首次载入或配方升级，避免下载完成 / 轮询抹掉草稿。
  // 当前模型在目标来源不可用时，仍按来源记忆或默认预设回退。
  const presetSyncCtxRef = React.useRef({ presets, samplingContracts, localGpuPresets, localGpu, sizePresetFor })
  presetSyncCtxRef.current = { presets, samplingContracts, localGpuPresets, localGpu, sizePresetFor }
  React.useEffect(() => {
    void presets.length
    void localGpuPresetKey
    void samplingContractKey
    const {
      presets: curPresets,
      samplingContracts: curSamplingContracts,
      localGpuPresets: curLocalGpuPresets,
      localGpu: curLocalGpu,
      sizePresetFor: curSizePresetFor,
    } = presetSyncCtxRef.current
    const providerChanged = prevProviderRef.current !== provider
    prevProviderRef.current = provider
    if (curPresets.length === 0) return
    const previousContracts = samplingContractsRef.current
    samplingContractsRef.current = curSamplingContracts
    const localSet = new Set(Array.isArray(curLocalGpuPresets) ? curLocalGpuPresets : [])
    const allowedOnProvider = (item) => Boolean(
      item && (presetAvailableForProvider(item, provider) || (provider === 'local-gpu' && localSet.has(item.id))),
    )
    const storeState = useFormStore.getState()
    const prev = storeState.form
    const current = curPresets.find((item) => item.id === prev.presetId) || null
    // 换来源保持创作模式与参数；只将同一精度偏好映射成该来源可执行的变体。
    if (current && providerChanged && provider === 'local-gpu') {
      const next = reconcileFormForContext(prev, current, {
        provider,
        localGpu: curLocalGpu,
        applyVariant: true,
        alignSampling: !previousContracts,
      })
      if (next !== prev) {
        useFormStore.getState().commitSession({ form: applyNegativePatch(prev, next) })
      }
      return
    }
    if (current && (!providerChanged || allowedOnProvider(current))) {
      const samplingChanged = !previousContracts || previousContracts.get(current.id) !== curSamplingContracts.get(current.id)
      const next = reconcileFormForContext(prev, current, {
        provider,
        localGpu: curLocalGpu,
        applyVariant: provider === 'local-gpu' || Boolean(prev.variantId),
        alignSampling: !previousContracts || (samplingChanged && !providerChanged),
      })
      if (next === prev) return
      const synced = applyNegativePatch(prev, next)
      const shouldSyncBaseline = Boolean(
        storeState.cleanBaseline && !isFormDirty(prev, storeState.cleanBaseline),
      )
      useFormStore.getState().commitSession({
        form: synced,
        ...(shouldSyncBaseline ? { cleanBaseline: formSnapshotOf(synced) } : {}),
      })
      return
    }
    const pool = curPresets.filter((item) => allowedOnProvider(item) && !inpaintOnlyOf(item))
    const fallbackPool = pool.length > 0 ? pool : curPresets
    const remembered = readSavedPreset(provider)
    const initial = remembered && fallbackPool.some((item) => item.id === remembered)
      ? remembered
      : fallbackPool.some((item) => item.id === defaultPreset)
        ? defaultPreset
        : curPresets.some((item) => item.id === defaultPreset)
          ? defaultPreset
          : fallbackPool[0].id
    const item = curPresets.find((option) => option.id === initial)
    if (!item) return
    const sizedItem = curSizePresetFor(item)
    const selected = applyNegativePatch(prev, presetSelectPatch(sizedItem, prev, curPresets))
    const reconciled = reconcileFormForContext(selected, item, { provider, localGpu: curLocalGpu })
    useFormStore.getState().commitSession({ form: reconciled })
  }, [presets.length, defaultPreset, provider, localGpuPresetKey, samplingContractKey])

  // 预设同步落定后建立干净基准：启动瞬间的空表单与随后套用的推荐值都算「未改过」。
  // 之后基准只在生成提交、作品回填、新建创作时更新，手动修改不再动它。
  React.useEffect(() => {
    if (cleanBaseline || !form.presetId) return
    useFormStore.getState().commitSession({ cleanBaseline: formSnapshotOf(useFormStore.getState().form) })
  }, [cleanBaseline, form.presetId])

  /** 表单补丁统一入口：负向层数据与展示文本在这里保持同步。 */
  function patchForm(partial, options = {}) {
    ui?.dismissHandoffReceipt?.()
    const updated = applyNegativePatch(formRef.current, partial)
    if (partial && (Object.hasOwn(partial, 'mesh3dModel')
      || Object.hasOwn(partial, 'mesh3dResolution')
      || Object.hasOwn(partial, 'mesh3dSeed')
      || Object.hasOwn(partial, 'mesh3dViews')
      || Object.hasOwn(partial, 'mesh3dAutoCutout'))) {
      writeSavedMesh3dForm({
        model: normalizeMesh3dModel(updated.mesh3dModel),
        resolution: normalizeMesh3dResolution(updated.mesh3dResolution, mesh3dModelOf(updated.mesh3dModel)),
        seed: normalizeMesh3dSeed(updated.mesh3dSeed),
        autoCutout: updated.mesh3dAutoCutout !== false,
      })
    }
    const effectiveProvider = options && typeof options.provider === 'string' && options.provider
      ? options.provider
      : provider
    const currentPreset = presets.find(item => item.id === updated.presetId)
    const next = partial && Object.hasOwn(partial, 'variantId') && currentPreset
      ? { ...updated, ...providerVariantPatch(currentPreset, updated, effectiveProvider, localGpu) }
      : updated
    useFormStore.getState().commitSession({ form: next })
    if (partial && typeof partial.prompt === 'string' && partial.prompt.trim() === '') {
      clearRefineState()
    }
    return next
  }

  /** 按当前/目标预设与算力上下文统一净化表单，杜绝跨模型/跨任务残留不兼容参数。 */
  function reconcileForm(nextForm, presetOverride = null, options = {}) {
    if (!nextForm || typeof nextForm !== 'object') return nextForm
    const targetPreset =
      presetOverride || presets.find((item) => item && item.id === nextForm.presetId) || null
    if (!targetPreset) return nextForm
    const targetProvider =
      options && typeof options.provider === 'string' && options.provider ? options.provider : provider
    return reconcileFormForContext(nextForm, targetPreset, {
      provider: targetProvider,
      localGpu,
      applyVariant: options.applyVariant !== false,
      alignSampling: options.alignSampling !== false,
    })
  }

  /** 切换预设：套用推荐尺寸 / 步数 / 引导强度，并按负向能力整层替换模型负向词。 */
  function selectPreset(next, options = {}) {
    if (!next || !next.id) return
    ui?.dismissHandoffReceipt?.()
    const targetProvider = options && typeof options.provider === 'string' && options.provider
      ? options.provider
      : provider
    writeSavedPreset(targetProvider, next.id)
    writeSavedModePreset(next.mediaType === 'video' ? 'video' : 'image', next.id)
    const previousSize = [formRef.current.width, formRef.current.height]
    const sizedNext = sizePresetFor(next)
    const selectedBase = applyNegativePatch(formRef.current, presetSelectPatch(sizedNext, formRef.current, presets))
    const reconciled = reconcileForm(selectedBase, next, { provider: targetProvider })
    const updated = img2imgModeOf(next) && referenceListOf(reconciled.references).length > 0
      ? { ...reconciled, hiresFix: null }
      : reconciled
    if (ui && typeof ui.showToast === 'function'
      && (Number(updated.width) !== Number(previousSize[0]) || Number(updated.height) !== Number(previousSize[1]))) {
      ui.showToast(formatText(t('studio.toast.sizeAdjusted'), {
        from: `${previousSize[0]} × ${previousSize[1]}`,
        to: `${updated.width} × ${updated.height}`,
        model: next.label || next.short || next.id,
      }))
    }
    useFormStore.getState().commitSession({ form: updated })
  }

  // ---- 原生参考图槽（阶段十五 Phase C2） -----------------------------------

  /**
   * 设置 / 更新 SDXL ControlNet 结构控制槽；非法图片或模式直接清空。
   *
   * `presetOverride` 只在「先切模型再立刻写槽」的跨域动作里使用（例如工坊深度图
   * 转结构控制）：此时闭包里的 `activePreset` 还没随 `selectPreset` 重渲染。
   */
  function setControl(value, presetOverride = null) {
    const targetPreset = presetOverride || activePreset
    const normalized = supportsControlNetOf(targetPreset) ? controlStateOf(value) : null
    const next = { ...formRef.current, control: normalized }
    useFormStore.getState().commitSession({ form: next })
    return normalized
  }

  /** 移除控制图（不影响参考图 / 垫图路径）。 */
  function clearControl() {
    if (!formRef.current.control) return
    const next = { ...formRef.current, control: null }
    useFormStore.getState().commitSession({ form: next })
  }

  /**
   * 把工坊已算好的深度图作为 ControlNet `depth` 控制图带入创作台。
   *
   * 与左栏上传路径的区别：工坊内部的深度场是 `0 = 近 / 1 = 远` 的归一化 Float32，
   * 这里统一转成 ProMax 需要的「白近黑远、连续 0–255 灰阶」PNG data URL，**不做任何
   * 阈值化**，也不走线稿的自动反色。`invert` 恒为 false：如果源作品是 3D 软件直接
   * 导出的黑近白远 Z-buffer，用户仍可在左栏手动勾选反相预览。
   *
   * 若当前预设不支持 ControlNet，先切到 `presetOverride`（由调用方给出一个支持
   * depth 的 SDXL 预设），再写槽位；写入失败返回 null 且不改表单。
   */
  function setControlFromDepth(
    image,
    { preset: presetOverride = null, source = '', width = 0, height = 0, strength = null, end = null } = {},
  ) {
    if (typeof image !== 'string' || !image.startsWith('data:image/')) return null
    let targetPreset = activePreset
    if (supportsControlNetOf(targetPreset) !== true && presetOverride) {
      selectPreset(presetOverride)
      targetPreset = presetOverride
    }
    if (supportsControlNetOf(targetPreset) !== true) return null
    const defaults = controlDefaultsOf(targetPreset)
    return setControl({
      mode: 'depth',
      image,
      source: isControlImageSource(source) ? source : image,
      invert: false,
      strength: strength == null ? defaults.strength : strength,
      end: end == null ? defaults.end : end,
      width,
      height,
    }, targetPreset)
  }

  /**
   * 往参考图槽追加一张（作品条目 / 槽位项 / 路径都行）。
   *
   * 同一事件里可能连续追加多张（一次拖入多个文件），因此同步更新 `formRef`：
   * 后续追加与脏判定读到的都是最新槽位，不依赖 React 是否已经重渲染。
   *
   * @returns {{ok: boolean, reason: 'added'|'duplicate'|'full'|'invalid', list: Array<object>, item: object|null}}
   */
  function addReference(value) {
    const current = formRef.current
    const currentPreset = presets.find((item) => item.id === current.presetId) || null
    const max = currentPreset?.mediaType === 'video' ? Number(currentPreset.video?.maxReferences) || referenceMaxCount()
      : img2imgModeOf(currentPreset) ? 1
        : provider === 'local-gpu' ? localGpuAssetOf(currentPreset?.id, current.variantId)?.maxReferences || referenceMaxCount()
          : referenceMaxCount()
    const result = referenceAdd(current.references, value, max)
    if (result.ok) {
      useFormStore.getState().commitSession({ form: {
        ...formRef.current,
        references: result.list,
        ...(img2imgModeOf(currentPreset) ? { hiresFix: null } : {}),
      } })
    }
    return result
  }

  /** 替换整个参考槽为单张底图；预检失败时保留原槽位。 */
  function setBaseReference(value) {
    const current = formRef.current
    const currentPreset = presets.find((item) => item.id === current.presetId) || null
    const result = referenceAdd([], value, 1)
    if (result.ok) {
      useFormStore.getState().commitSession({ form: {
        ...current,
        references: result.list,
        ...(img2imgModeOf(currentPreset) ? { hiresFix: null } : {}),
      } })
    }
    return result
  }

  /** 从参考图槽移除一张（按路径）；不在槽位里时保持原状态，不制造假脏。 */
  function removeReference(path) {
    const current = formRef.current.references
    if (!referenceHas(current, path)) return current
    const nextList = referenceRemove(current, path)
    useFormStore.getState().commitSession({ form: { ...formRef.current, references: nextList } })
    return nextList
  }

  function keepFirstReference() {
    const current = referenceListOf(formRef.current.references)
    if (current.length <= 1) return false
    useFormStore.getState().commitSession({ form: { ...formRef.current, references: current.slice(0, 1) } })
    ui?.showToast?.(t('studio.reference.keptFirst'))
    return true
  }

  /** 视频模式下对调首帧与尾帧顺序。 */
  function swapReferences() {
    const current = formRef.current.references
    if (!Array.isArray(current) || current.length < 2) return current
    const nextList = referenceSwap(current)
    useFormStore.getState().commitSession({ form: { ...formRef.current, references: nextList } })
    return nextList
  }

  /**
   * 生成提交成功：把当前表单记为新的干净基准。
   *
   * 传入提交时的表单对象时先比对「创作内容」：等待期间用户若继续改提示词 /
   * 画幅 / 张数（React 会产新对象），新改动没有提交，仍是 dirty，不能被洗白；
   * 只调精度 / 种子 / 步数这类执行参数不算新创作，不能因此拦下草稿清理。
   */
  function markClean(submitted) {
    if (submitted && creativeSnapshotOf(formRef.current) !== creativeSnapshotOf(submitted)) return false
    const nextBaseline = formSnapshotOf(formRef.current)
    useFormStore.getState().commitSession({ cleanBaseline: nextBaseline })
    return true
  }

  /**
   * 从作品回填（胶片条点击 / 画廊打开作品）：套用纯逻辑算好的补丁并记录来源作品。
   *
   * 若目标作品已有尚未提交的表单草稿，优先恢复该作品草稿，并保留该作品原始参数作干净基准
   * （这样「还原原图」与胶片条草稿圆点始终保持准确）。
   */
  function applyRecall(patch, entry) {
    const partial = patch && typeof patch === 'object' ? { ...patch } : {}
    if (Object.keys(partial).length === 0) return false
    ui?.dismissHandoffReceipt?.()
    const state = useFormStore.getState()
    const nextOrigin = draftSourceOf(entry, partial)
    const saved = nextOrigin.path ? state.workFormDrafts[nextOrigin.path] : null
    // 离开空白画布草稿编辑态，但保留空白草稿本身以便随时点回新建画布卡。
    const parkedBlank =
      state.blankDraft && state.blankDraft.editing === true
        ? { ...state.blankDraft, editing: false }
        : state.blankDraft
    const recalledControl = Object.hasOwn(partial, 'control')
      ? controlStateOf(partial.control)
      : null
    const recalledReferences = Object.hasOwn(partial, 'references')
      ? referenceListOf(partial.references)
      : []
    if (saved && saved.form) {
      partial.references = recalledReferences
      partial.control = recalledControl
      const fallbackBaseline = formSnapshotOf(
        reconcileForm(applyNegativePatch(state.form, partial), null, { applyVariant: false, alignSampling: false }),
      )
      const baseline = typeof saved.baseline === 'string' && saved.baseline ? saved.baseline : fallbackBaseline
      const reconciledSavedForm = reconcileForm(saved.form, null, { applyVariant: false, alignSampling: false })
      if (isFormDirty(reconciledSavedForm, baseline)) {
        const resolvedOrigin = saved.source && saved.source.path ? saved.source : nextOrigin
        useFormStore.getState().commitSession({
          form: reconciledSavedForm,
          cleanBaseline: baseline,
          origin: resolvedOrigin,
          blankDraft: parkedBlank,
        })
        return true
      }
    }
    // 参考图槽与「干净基准」同源：恢复作品自身的 referenceSources，无记录时置 [] 不残留上一张的图。
    partial.references = recalledReferences
    partial.control = recalledControl
    const next = reconcileForm(applyNegativePatch(state.form, partial), null, {
      applyVariant: false,
      alignSampling: false,
    })
    useFormStore.getState().commitSession({
      form: next,
      cleanBaseline: formSnapshotOf(next),
      origin: nextOrigin,
      blankDraft: parkedBlank,
    })
    clearRefineState()
    return true
  }

  /**
   * 从在途 / 失败任务回填参数（点击胶片条或队列里的无源图任务卡）：
   * 解除与上一张作品的 origin 绑定（避免误把任务参数写入别的作品草稿），
   * 退出空白草稿编辑态，按目标预设统一收口不兼容字段，并把回填后的任务快照记为新的干净基准。
   */
  function applyJobRecall(patch, targetPreset = null) {
    const partial = patch && typeof patch === 'object' ? { ...patch } : {}
    ui?.dismissHandoffReceipt?.()
    const state = useFormStore.getState()
    const parkedBlank =
      state.blankDraft && state.blankDraft.editing === true
        ? { ...state.blankDraft, editing: false }
        : state.blankDraft
    let base = state.form
    if (targetPreset && targetPreset.id) {
      base = applyNegativePatch(base, presetSelectPatch(sizePresetFor(targetPreset), base, presets))
    }
    const recalledControl = Object.hasOwn(partial, 'control')
      && (!targetPreset || supportsControlNetOf(targetPreset))
      ? controlStateOf(partial.control)
      : null
    partial.references = []
    partial.control = recalledControl
    const merged = applyNegativePatch(base, partial)
    const next = reconcileForm(merged, targetPreset)
    useFormStore.getState().commitSession({
      form: next,
      cleanBaseline: formSnapshotOf(next),
      origin: null,
      blankDraft: parkedBlank,
    })
    clearRefineState()
    return true
  }

  /**
   * 新建创作：清空提示词 / 固定种子，负向层回到当前预设默认推荐状态。
   *
   * 当前模型预设与画幅比例是下一张仍要用的常用设置，保留不动；
   * 离开前保留当前修改；已有空白草稿可以从作品条恢复。
   */
  function newCreation() {
    ui?.dismissHandoffReceipt?.()
    parkDraft()
    const state = useFormStore.getState()
    const parkedBlank =
      state.blankDraft && state.blankDraft.editing === true
        ? { ...state.blankDraft, editing: false }
        : state.blankDraft
    const next = applyNegativePatch(state.form, newCreationPatch(state.form, activePreset))
    useFormStore.getState().commitSession({
      form: next,
      cleanBaseline: formSnapshotOf(next),
      origin: null,
      blankDraft: parkedBlank,
    })
    clearRefineState()
    ui.showToast(t('studio.toast.newCreation'))
  }

  /**
   * 解除表单与上一张作品的绑定（阶段十五 Phase C0）。
   *
   * 裸导入图（没有 PNG `tEXt` 生成元数据）与空白新建画布都不该继承上一张作品的提示词、
   * 固定种子与「正在微调」来源：按 `newCreationPatch` 级清 prompt / seed，负向层回到当前
   * 预设推荐档，来源作品置空；模型预设与画幅比例是下一次仍要用的设置，保留不动。
   *
   * 草稿槽不在这里清：调用方负责先 `parkDraft()` 托管未提交修改，再调用本动作。
   */
  function detachOrigin() {
    const state = useFormStore.getState()
    const next = applyNegativePatch(state.form, newCreationPatch(state.form, activePreset))
    const parkedBlank =
      state.blankDraft && state.blankDraft.editing === true
        ? { ...state.blankDraft, editing: false }
        : state.blankDraft
    useFormStore.getState().commitSession({
      form: next,
      cleanBaseline: formSnapshotOf(next),
      origin: null,
      blankDraft: parkedBlank,
    })
    clearRefineState()
    return true
  }

  /** 清空来源作品绑定：助手确认卡覆写表单时避免继续显示旧作品的「正在微调」。 */
  function clearOrigin() {
    if (!useFormStore.getState().origin) return false
    useFormStore.getState().commitSession({ origin: null })
    return true
  }

  /**
   * 明确把作品设为参考图时，带着当前输入进入新草稿。换模型不调用此路径。
   *
   * - 先保存当前与此前的空白草稿；当前修改转入带参考图的新草稿；
   * - 解绑 `origin`、清空固定 `seed` 与旧参考槽；
   * - `clearPrompt`（如裸导入图或后台画廊切模型）时清提示词，否则保留当前已改好的提示词；
   * - `referenceEntry` 非空时将该作品放入参考图槽；
   * - 相对空画布基准有内容时直接接管 `blankDraft`（`editing: true`），否则清空 `blankDraft`。
   */
  function startNewDraftFromWork(options = {}) {
    parkDraft()
    const nextPreset = options && options.preset && options.preset.id ? options.preset : null
    const resolvedPreset = nextPreset || activePreset
    const targetProvider =
      options && typeof options.provider === 'string' && options.provider ? options.provider : provider
    if (nextPreset) {
      writeSavedPreset(targetProvider, nextPreset.id)
      writeSavedModePreset(nextPreset.mediaType === 'video' ? 'video' : 'image', nextPreset.id)
    }
    const afterArchive = useFormStore.getState()
    let nextWorkDrafts = afterArchive.workFormDrafts
    if (afterArchive.origin && afterArchive.origin.path && nextWorkDrafts[afterArchive.origin.path]) {
      nextWorkDrafts = { ...nextWorkDrafts }
      delete nextWorkDrafts[afterArchive.origin.path]
    }
    let nextForm = nextPreset
      ? applyNegativePatch(afterArchive.form, presetSelectPatch(sizePresetFor(nextPreset), afterArchive.form, presets))
      : { ...afterArchive.form }
    if (options && options.clearPrompt === true) {
      nextForm = applyNegativePatch(nextForm, newCreationPatch(nextForm, resolvedPreset))
    } else {
      nextForm = { ...nextForm, seed: '', references: [] }
    }
    nextForm = reconcileForm(nextForm, resolvedPreset, { provider: targetProvider })
    let referenceAdded = false
    let referenceReason = ''
    if (options && options.referenceEntry) {
      const outcome = referenceAdd([], options.referenceEntry)
      referenceReason = outcome.reason
      if (outcome.ok) {
        nextForm = {
          ...nextForm,
          references: outcome.list,
          ...(img2imgModeOf(resolvedPreset) ? { hiresFix: null } : {}),
        }
        referenceAdded = true
      }
    }
    const emptyForm = applyNegativePatch(nextForm, newCreationPatch(nextForm, resolvedPreset))
    const emptyBaseline = formSnapshotOf(emptyForm)
    const nextBlank = hasBlankDraftContent(nextForm) && isFormDirty(nextForm, emptyBaseline)
      ? { source: null, form: nextForm, baseline: emptyBaseline, editing: true }
      : null
    const baseState = {
      ...useFormStore.getState().snapshotSession(),
      form: nextForm,
      cleanBaseline: emptyBaseline,
      origin: null,
      workFormDrafts: nextWorkDrafts,
    }
    commitFormState(replaceBlankDraftState(baseState, nextBlank))
    clearRefineState()
    return { ok: true, referenceAdded, referenceReason }
  }

  /**
   * 删除作品后的引用清理（阶段十五 Phase C0）。
   *
   * 来源作品与多作品草稿表都可能指向刚被删掉的图：清理被删作品的草稿与引用，
   * 并摘除草稿参考槽里指向已删图的路径。
   *
   * @param {Array<string>} paths 被删除的图片路径
   * @returns {boolean} 是否有引用被清理
   */
  function forgetRemovedPaths(paths) {
    const removed = new Set((Array.isArray(paths) ? paths : []).filter(Boolean))
    if (removed.size === 0) return false
    const state = useFormStore.getState()
    const patch = {}
    let changed = false
    if (state.origin && state.origin.path && removed.has(state.origin.path)) {
      patch.origin = null
      changed = true
    } else if (
      state.origin
      && state.origin.patch
      && Array.isArray(state.origin.patch.references)
      && state.origin.patch.references.length > 0
    ) {
      const keptOriginRefs = referencePurgeOf(state.origin.patch.references, [...removed])
      if (keptOriginRefs.length !== state.origin.patch.references.length) {
        patch.origin = {
          ...state.origin,
          patch: { ...state.origin.patch, references: keptOriginRefs },
        }
        changed = true
      }
    }
    let draftsDirty = false
    const nextDrafts = {}
    for (const [key, entry] of Object.entries(state.workFormDrafts)) {
      if (removed.has(key) || (entry && entry.source && removed.has(entry.source.path))) {
        draftsDirty = true
        continue
      }
      if (entry && entry.form && Array.isArray(entry.form.references) && entry.form.references.length > 0) {
        const keptRefs = referencePurgeOf(entry.form.references, [...removed])
        if (keptRefs.length !== entry.form.references.length) {
          const updatedForm = { ...entry.form, references: keptRefs }
          nextDrafts[key] = {
            ...entry,
            form: updatedForm,
            changed: formDraftChangesOf(updatedForm, entry.baseline),
          }
          draftsDirty = true
          continue
        }
      }
      nextDrafts[key] = entry
    }
    if (draftsDirty) {
      patch.workFormDrafts = nextDrafts
      changed = true
    }
    if (state.blankDraft && state.blankDraft.form && Array.isArray(state.blankDraft.form.references) && state.blankDraft.form.references.length > 0) {
      const keptRefs = referencePurgeOf(state.blankDraft.form.references, [...removed])
      if (keptRefs.length !== state.blankDraft.form.references.length) {
        patch.blankDraft = { ...state.blankDraft, form: { ...state.blankDraft.form, references: keptRefs } }
        changed = true
      }
    }
    // 参考图槽里指向已删作品的路径也要摘掉：留着只会让生成请求以 invalid_path 失败。
    const currentRefs = state.form.references
    if (Array.isArray(currentRefs) && currentRefs.length > 0) {
      const keptRefs = referencePurgeOf(currentRefs, [...removed])
      if (keptRefs.length !== currentRefs.length) {
        patch.form = { ...state.form, references: keptRefs }
        changed = true
      }
    }
    if (changed) useFormStore.getState().commitSession(patch)
    return changed
  }

  /**
   * 工作区热切换：丢弃所有按旧工作区路径索引的编辑上下文，回到干净新建态。
   *
   * 提示词 / 固定种子 / 来源作品 / 多作品草稿 / 空白画布草稿 / 参考图槽都属于上一张作品的
   * 编辑上下文（草稿表与来源作品甚至以旧工作区的作品路径为键），切换工作区后不再有意义；
   * 模型预设与画幅是跨工作区继续沿用的常用设置，按「新建创作」同一口径保留。
   * 不弹提示：切换工作区本身已有可见反馈，这里只做数据层收口。
   */
  function resetWorkspace() {
    const currentForm = useFormStore.getState().form
    const next = applyNegativePatch(currentForm, {
      ...newCreationPatch(currentForm, activePreset),
      references: [],
    })
    useFormStore.getState().commitSession({
      form: next,
      cleanBaseline: formSnapshotOf(next),
      origin: null,
      workFormDrafts: {},
      blankDraft: null,
    })
    // 润色结果来自旧工作区的提示词，随表单一起清空，避免露出上一轮的标签。
    clearRefineState()
  }

  /**
   * 精细化工作区热切换（M1.5）：保留用户正在写的提示词与参数设置，
   * 只解除与旧工作区路径绑定的状态（来源作品 / 多作品草稿 / 空白草稿 / 参考图槽）。
   */
  function rebaseWorkspace() {
    const currentForm = useFormStore.getState().form
    const hasRefs = Array.isArray(currentForm.references) && currentForm.references.length > 0
    const next = hasRefs ? { ...currentForm, references: [] } : currentForm
    useFormStore.getState().commitSession({
      ...(hasRefs ? { form: next } : {}),
      cleanBaseline: formSnapshotOf(next),
      origin: null,
      workFormDrafts: {},
      blankDraft: null,
    })
  }

  // ---- 多作品草稿托管（按作品 path 独立存储 + 空白画布草稿槽） ----------------

  function hasWorkDraft(path) {
    const key = typeof path === 'string' ? path.trim() : ''
    const drafts = useFormStore.getState().workFormDrafts
    return Boolean(key && drafts[key] && drafts[key].form)
  }

  function snapshotFormState() {
    return useFormStore.getState().snapshotSession()
  }

  function commitFormState(next) {
    useFormStore.getState().commitSession(next)
  }

  function replaceBlankDraft(entry) {
    commitFormState(replaceBlankDraftState(snapshotFormState(), entry))
  }

  function parkDraft() {
    const res = parkDraftTransition(snapshotFormState())
    commitFormState(res.state)
    return res.parked
  }

  function openDraft() {
    ui?.dismissHandoffReceipt?.()
    const res = openDraftTransition(snapshotFormState(), { activePreset })
    const reconciledForm = reconcileForm(res.state.form, null, { applyVariant: false, alignSampling: false })
    commitFormState(reconciledForm === res.state.form ? res.state : { ...res.state, form: reconciledForm })
    return res.opened
  }

  /** 回到已保存的新画布草稿（保留首帧、提示词与视频参数），供接力条卡片使用。 */
  function reopenBlankDraft() {
    ui?.dismissHandoffReceipt?.()
    const res = reopenBlankDraftTransition(snapshotFormState())
    if (!res.opened) return false
    const reconciledForm = reconcileForm(res.state.form, null, { applyVariant: false, alignSampling: false })
    commitFormState(reconciledForm === res.state.form ? res.state : { ...res.state, form: reconciledForm })
    return true
  }

  /** 放弃当前未提交的新画布草稿：清空草稿槽并把表单退回干净的新画布。 */
  function discardBlankDraft() {
    const before = useFormStore.getState()
    const slot = before.blankDraft
    if (slot && slot.pendingJobId) return false
    // 有内容就允许放弃；草稿还没落进槽位时（实时托管前的同一帧点击）同样算数。
    const onCanvas = !slot && !before.origin && hasBlankDraftContent(before.form)
    const editing = Boolean(slot && slot.editing === true) || onCanvas
    const res = discardBlankDraftTransition(snapshotFormState())
    if (!res.discarded && !onCanvas) return false
    // 只有「正在编辑的那份草稿」才需要重置表单；放弃一张托管中的旧草稿时
    // 不能顺手抹掉用户当前画布上还没提交的内容。
    if (!editing) {
      commitFormState(res.state)
      return true
    }
    const state = useFormStore.getState()
    const next = applyNegativePatch(state.form, newCreationPatch(state.form, activePreset))
    commitFormState({
      form: next,
      cleanBaseline: formSnapshotOf(next),
      origin: null,
      blankDraft: null,
    })
    clearRefineState()
    return true
  }

  function clearDraft() {
    const res = clearDraftTransition(snapshotFormState())
    commitFormState(res.state)
  }

  /** 新画布提交：保留提交内容与提交前基线，任务失败时据此恢复成未提交草稿。 */
  function trackSubmittedDraft(jobId, submittedForm, priorBaseline) {
    const res = markBlankDraftSubmittedTransition(snapshotFormState(), {
      jobId,
      submittedForm,
      priorBaseline,
    })
    commitFormState(res.state)
    return Boolean(res.entry)
  }

  /** 任务结束结算：done 清自己的槽；failed / cancelled 退回未提交草稿；不匹配的任务直接忽略。 */
  function settleSubmittedDraft(jobId, status) {
    const res = settleBlankDraftJobTransition(snapshotFormState(), { jobId, status })
    if (res.settled) commitFormState(res.state)
    return res.settled ? { resumed: res.resumed } : null
  }

  function clearWorkDraft(path) {
    const res = clearWorkDraftTransition(snapshotFormState(), path)
    commitFormState(res.state)
    return res.cleared
  }

  function restoreOriginal() {
    const res = restoreOriginalTransition(snapshotFormState())
    const reconciledForm = reconcileForm(res.state.form, null, { applyVariant: false, alignSampling: false })
    commitFormState(
      reconciledForm === res.state.form
        ? res.state
        : { ...res.state, form: reconciledForm, cleanBaseline: formSnapshotOf(reconciledForm) },
    )
    return res.source
  }

  // 实时托管：
  //  - 正在编辑某张作品时，只要相对该作品基准有改动就同步进 workFormDrafts[origin.path]，
  //    改回原样时自动移除草稿；
  //  - 正在编辑空白画布草稿时，改动同步写回 blankDraft。
  const replaceBlankDraftRef = React.useRef(replaceBlankDraft)
  replaceBlankDraftRef.current = replaceBlankDraft
  React.useEffect(() => {
    const state = useFormStore.getState()
    const currentOrigin = state.origin
    const baseline = state.cleanBaseline
    if (currentOrigin && currentOrigin.path) {
      if (!baseline) return
      if (isFormDirty(form, baseline)) {
        const existing = state.workFormDrafts[currentOrigin.path]
        if (existing && existing.form === form && existing.baseline === baseline) return
        const nextEntry = {
          source: currentOrigin,
          form,
          baseline,
          changed: formDraftChangesOf(form, baseline),
          lastTouchedAt: Date.now(),
        }
        useFormStore.getState().commitSession({
          workFormDrafts: lruWorkFormDrafts({ ...state.workFormDrafts, [currentOrigin.path]: nextEntry }),
        })
      } else if (state.workFormDrafts[currentOrigin.path]) {
        const next = { ...state.workFormDrafts }
        delete next[currentOrigin.path]
        useFormStore.getState().commitSession({ workFormDrafts: next })
      }
      return
    }
    const currentBlank = state.blankDraft
    if (!currentBlank || currentBlank.editing !== true || currentBlank.form === form) return
    replaceBlankDraftRef.current({ ...currentBlank, form })
  }, [form])

  /**
   * 拼装生成请求体（纯文生图 + 可选原生参考图）。
   *
   * 参考图槽非空时 `buildGenerateBody()` 会把有序路径数组写进 `references`
   * （去重、按契约上限裁剪）；空槽时请求体与纯文生图逐字一致。
   *
   * `options.preset` 指定本次请求的有效预设（专用局部重绘预设的兜底切换）：
   * 预设 id 与负向词门控都按有效预设判断，但左栏表单本身不变。
   */
  function buildBody(overrides, options = {}) {
    // selectPreset + patchForm may have run in the same click before React renders.
    const currentForm = formRef.current
    const presetOverride = options.preset && typeof options.preset === 'object' ? options.preset : null
    const basePreset = presetOverride || activePreset
    const variantId = variantRequestOf(basePreset, overrides?.variantId ?? currentForm.variantId)
    const effectivePreset = effectivePresetForVariant(basePreset, variantId, options.provider || provider)
    const effectiveCfg = overrides && Object.hasOwn(overrides, 'cfg')
      ? overrides.cfg
      : currentForm.cfg
    // 提交值以两层合并结果为准，并按 negativeActive 门控（不可用时置空串）。
    const body = buildGenerateBody(
      {
        ...currentForm,
        presetId: effectivePreset ? effectivePreset.id : currentForm.presetId,
        variantId,
        negative: negativePromptOf(currentForm),
      },
      {
        defaultPreset,
        preset: effectivePreset,
        overrides,
        negativeActive: negativePromptActive(effectivePreset, effectiveCfg),
        loraActive: supportsStyleLora(effectivePreset, options.provider || provider),
      },
    )
    const submitBasePreset = body.presetId && body.presetId !== basePreset?.id
      ? presets.find((item) => item.id === body.presetId) || basePreset
      : basePreset
    const submitPreset = effectivePresetForVariant(submitBasePreset, body.variantId || variantId, options.provider || provider)
    if (stepModeOf(submitPreset) === 'fixed' && Number.isFinite(Number(submitPreset?.steps))) {
      body.steps = Number(submitPreset.steps)
    }
    return body
  }

  function hiresFixContextFor(targetPreset, references) {
    const referenceAttached = referenceListOf(references).length > 0
    return {
      referenceAttached,
      allowHiresFix: targetPreset?.supportsHiresFix === true
        && !(img2imgModeOf(targetPreset) && referenceAttached)
        && !['local-gpu', 'cloud-api'].includes(provider),
    }
  }

  function hiresFixPatchForSize(size, referenceAttached) {
    return !referenceAttached && size?.hiresFixRequired
      ? normalizeHiresFix({ enabled: true, scale: 2, strength: 0.35, tiled: 'auto' })
      : null
  }

  function applyRatio(id) {
    const currentForm = formRef.current
    const current = presets.find((item) => item.id === currentForm.presetId) || null
    const { referenceAttached, allowHiresFix } = hiresFixContextFor(current, currentForm.references)
    if (current && current.mediaType === 'video') {
      const ratios = Array.isArray(current.video?.ratios) ? current.video.ratios : []
      if (ratios.length > 0 && !ratios.includes(id)) return
      const size = videoRatioDimensions(id, formRef.current.resolution || current.video?.defaultResolution || '768p')
      patchForm({ ratio: id, width: size.width, height: size.height })
      return
    }
    const ratio = DEFAULT_RATIOS.find((item) => item.id === id)
    if (!ratio) return
    const preset = sizePresetFor(presets.find((item) => item.id === formRef.current.presetId) || null)
    const tierId = generationTierIdForSize(
      formRef.current.width,
      formRef.current.height,
      preset,
      { availableOnly: true, allowHiresFix },
    )
    const tierSize = preset
      ? tierGenerationSize(id, tierId, preset, { allowHiresFix })
      : null
    const size = tierSize || ratioToSize(ratio)
    patchForm({
      ratio: '',
      width: size.width,
      height: size.height,
      hiresFix: hiresFixPatchForSize(size, referenceAttached),
    })
  }

  /** 只改尺寸档位，保持当前画幅比例；比例无法识别时回落到 1:1。 */
  function applyResolutionTier(tierId) {
    const currentPreset = sizePresetFor(presets.find((item) => item.id === formRef.current.presetId) || null)
    if (!currentPreset || Array.isArray(currentPreset.sizeVariants)) return
    const { referenceAttached, allowHiresFix } = hiresFixContextFor(currentPreset, formRef.current.references)
    const ratioId = ratioIdOf(formRef.current.width, formRef.current.height)
    const size = ratioId
      ? tierGenerationSize(ratioId, tierId, currentPreset, {
          allowHiresFix,
        })
      : tierGenerationSizeForAspect(
          Number(formRef.current.width) / Number(formRef.current.height),
          tierId,
          currentPreset,
          { allowHiresFix },
        )
    if (!size || !size.available) return
    patchForm({
      ratio: '',
      width: size.width,
      height: size.height,
      hiresFix: hiresFixPatchForSize(size, referenceAttached),
    })
  }

  /**
   * 引导强度：写入 CFG；当它把负向词从「不可用」抬到「可用」且模型层为空时，
   * 自动补上当前模型推荐的负向词，用户不必自己再找一遍。
   */
  function applyCfg(value) {
    const next = clampNumber(value, LIMITS.cfg.min, LIMITS.cfg.max, formRef.current.cfg)
    const prev = formRef.current
    const current = presets.find((item) => item.id === prev.presetId) || null
    const patch = { cfg: next }
    const wasActive = negativePromptActive(current, prev.cfg)
    const isActive = negativePromptActive(current, next)
    if (!wasActive && isActive) {
      const layers = resolveNegativeLayers(prev, presets)
      const hint = hintOf(current)
      if (!layers.model && hint) Object.assign(patch, negativeLayersPatch({ ...layers, model: hint }))
    }
    const updated = applyNegativePatch(prev, patch)
    useFormStore.getState().commitSession({ form: updated })
  }

  /** 恢复随机种子：清空输入，提交时按未指定种子处理。 */
  function resetSeed() {
    patchForm({ seed: '' })
  }

  /**
   * 带回参数面板：把对话确认卡上的内容写进表单。
   *
   * - prompt 为空时不做任何改动，返回 false（调用方给可见提示）；
   * - 比例命中契约比例才覆盖宽高，其余字段不受影响；
   * - 张数按契约钳制到 1~4，缺省 1；
   * - 排除项只在当前模型/CFG 真的可用时写入，避免写进一个永远不会提交的字段。
   */
  function applyIntent(intent) {
    if (!intent || typeof intent !== 'object') return false
    const prompt = typeof intent.prompt === 'string' ? intent.prompt.trim().slice(0, promptMaxCharsOf(formRef.current.presetId)) : ''
    if (!prompt) return false
    const patch = {
      prompt,
      count: clampInt(intent.count, LIMITS.count.min, LIMITS.count.max, 1),
    }
    if (intent.presetId === formRef.current.presetId) {
      if (typeof intent.variantId === 'string') patch.variantId = intent.variantId
      if (typeof intent.steps === 'number' && Number.isFinite(intent.steps)) patch.steps = intent.steps
      if (typeof intent.cfg === 'number' && Number.isFinite(intent.cfg)) patch.cfg = intent.cfg
      if (intent.lora && typeof intent.lora === 'object') {
        const loraNorm = normalizeLoraSpec(intent.lora)
        if (loraNorm.ok && loraNorm.value) patch.styleLora = loraNorm.value
      }
    }
    if (Array.isArray(intent.references) && intent.references.length > 0) {
      const refItems = intent.references.map(referenceItemOf).filter(Boolean)
      if (refItems.length > 0) {
        patch.references = refItems
        patch.hiresFix = null
      }
    }
    const ratio = DEFAULT_RATIOS.find((item) => item.id === intent.ratioId)
    if (ratio) {
      const currentPreset = sizePresetFor(presets.find((item) => item.id === formRef.current.presetId) || null)
      const { referenceAttached, allowHiresFix } = hiresFixContextFor(
        currentPreset,
        patch.references ?? formRef.current.references,
      )
      const size = currentPreset
        ? generationSizeForRatio(ratio.id, currentPreset, formRef.current.width, formRef.current.height, { allowHiresFix })
        : ratioToSize(ratio)
      patch.width = size.width
      patch.height = size.height
      patch.hiresFix = hiresFixPatchForSize(size, referenceAttached)
    }
    if (negativeActive && typeof intent.negative === 'string') {
      patch.negative = intent.negative.trim().slice(0, LIMITS.negativePrompt.maxChars)
    }
    patchForm(patch)
    return true
  }

  /** 自定义宽/高输入：只改对应一边，边界与步长由 customSizePatch 钳制。 */
  function applyCustomSize(partial) {
    const currentPreset = sizePresetFor(presets.find((item) => item.id === formRef.current.presetId) || null)
    const current = formRef.current
    const input = partial && typeof partial === 'object' ? partial : {}
    const hasImg2imgBase = img2imgModeOf(currentPreset) && referenceListOf(current.references).length > 0
    const supportsHiresFix = currentPreset?.supportsHiresFix === true
      && !hasImg2imgBase
      && !['local-gpu', 'cloud-api'].includes(provider)
    const size = normalizeGenerationSize(
      Object.hasOwn(input, 'width') ? input.width : current.width,
      Object.hasOwn(input, 'height') ? input.height : current.height,
      currentPreset || {},
      { hiresFix: supportsHiresFix },
    )
    const nativeSize = normalizeGenerationSize(size.width, size.height, currentPreset || {})
    const requiresHiresFix = !hasImg2imgBase && supportsHiresFix
      && (nativeSize.width !== size.width || nativeSize.height !== size.height)
    patchForm({
      width: size.width,
      height: size.height,
      hiresFix: requiresHiresFix
        ? normalizeHiresFix(current.hiresFix || { enabled: true, scale: 2, strength: 0.35, tiled: 'auto' })
        : null,
    })
  }

  /** 灵感预设：提示词为空时直接填入（Rail 只在空提示词时展示这些入口）。 */
  function useInspiration(text) {
    const value = String(text ?? '').trim()
    if (!value) return
    const base = form.prompt.trim()
    patchForm({ prompt: base ? `${base}\n${value}` : value })
  }

  /**
   * 视觉灵感一键带入创作：
   *  - 若 switchModel !== false，按原图 baseModel 智能匹配并切换到可用内置图像模型；
   *  - 填入正向词（按目标模型上限裁剪），目标模型支持负向词时同步写入负向词；
   *  - 若 applyFrame !== false，按原图宽高同步最接近的标准画幅比例。
   */
  function applyInspirationItem(item, options = {}) {
    if (!item || typeof item !== 'object') return null
    const rawPrompt = typeof item.prompt === 'string' ? item.prompt.trim() : ''
    if (!rawPrompt) return null

    const shouldSwitchModel = options.switchModel !== false
    const shouldApplyFrame = options.applyFrame !== false

    const extraPresets = Array.isArray(options.extraPresets) ? options.extraPresets : []
    const candidatePresets = extraPresets.length > 0
      ? [
          ...presets,
          ...extraPresets.filter((extra) => extra && extra.id && !presets.some((p) => p.id === extra.id)),
        ]
      : presets

    let targetPreset = candidatePresets.find((entry) => entry && entry.id === formRef.current.presetId) || null
    const isVideo = Boolean(
      item.mediaType === 'video'
      || targetPreset?.mediaType === 'video'
      || formRef.current.mediaType === 'video',
    )
    let matchedPreset = null
    let matchResult = null
    if (shouldSwitchModel) {
      matchResult = resolvePresetMatchForInspiration(
        {
          baseModel: item.baseModel,
          modelName: item.modelName,
          mediaType: isVideo ? 'video' : 'image',
          rating: item.rating,
          resources: item.resources,
        },
        candidatePresets,
        provider,
        {
          currentPresetId: formRef.current.presetId,
          configuredProviders,
        },
      )
      matchedPreset = matchResult.preset
      const currentIsCustom = isCustomModelPresetId(formRef.current.presetId)
      const registeredInModal = currentIsCustom && extraPresets.some((entry) => entry && entry.id === formRef.current.presetId)
      if (matchedPreset && matchedPreset.id !== formRef.current.presetId) {
        // 弹窗内刚注册并切到的自定义底模，或跨架构兜底时，不回退覆盖当前自定义底模；
        // 若用户从首页瀑布流直接点选完全不同架构的作品（如从 SDXL 自定义底模点 FLUX.2），则按同架构内置切换。
        const canSwitch = matchResult.availableOnCurrentProvider || matchResult.matchTier === 'exact_custom'
        const allowOverrideCustom = !registeredInModal && (
          matchResult.isCustom
          || (matchResult.matchTier === 'arch_builtin' && !matchResult.crossArchitecture)
        )
        if (canSwitch && (!currentIsCustom || allowOverrideCustom)) {
          selectPreset(matchedPreset)
          targetPreset = matchedPreset
        } else if (currentIsCustom) {
          matchedPreset = targetPreset
        }
      } else if (matchedPreset) {
        targetPreset = matchedPreset
      }
    }

    const maxChars = promptMaxCharsOf(targetPreset)
    const prompt = rawPrompt.slice(0, maxChars)
    const patch = { prompt }

    const rawNegative = typeof item.negativePrompt === 'string' ? item.negativePrompt.trim() : ''
    if (rawNegative && negativePromptActive(targetPreset, formRef.current.cfg)) {
      const layers = resolveNegativeLayers(formRef.current, candidatePresets)
      Object.assign(patch, negativeLayersPatch({
        model: layers.model,
        user: rawNegative.slice(0, LIMITS.negativePrompt.maxChars),
      }))
    }

    let attachedFirstFrame = false
    if (options.firstFrameEntry) {
      const slot = referenceItemOf(options.firstFrameEntry)
      if (slot) {
        const existing = referenceListOf(formRef.current.references).filter((entry) => entry.path !== slot.path)
        patch.references = [slot, ...existing].slice(0, referenceMaxCount())
        patch.hiresFix = null
        attachedFirstFrame = true
      }
    }

    let appliedRatioId = ''
    if (shouldApplyFrame) {
      if (isVideo) {
        const allowedRatios = Array.isArray(targetPreset?.video?.ratios) && targetPreset.video.ratios.length > 0
          ? targetPreset.video.ratios
          : ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9']
        const matchedRatio = matchRatioIdForDimensions(item.width, item.height, allowedRatios)
        if (matchedRatio) {
          const size = videoRatioDimensions(
            matchedRatio,
            formRef.current.resolution || targetPreset?.video?.defaultResolution || '768p',
          )
          patch.ratio = matchedRatio
          patch.width = size.width
          patch.height = size.height
          appliedRatioId = matchedRatio
        }
      } else {
        const matchedRatio = matchRatioIdForDimensions(item.width, item.height)
        const ratioObj = DEFAULT_RATIOS.find((entry) => entry.id === matchedRatio)
        if (ratioObj) {
          const sizedTargetPreset = sizePresetFor(targetPreset)
          const { referenceAttached, allowHiresFix } = hiresFixContextFor(
            sizedTargetPreset,
            patch.references ?? formRef.current.references,
          )
          const size = sizedTargetPreset
            ? generationSizeForRatio(
                ratioObj.id,
                sizedTargetPreset,
                formRef.current.width,
                formRef.current.height,
                { allowHiresFix },
              )
            : ratioToSize(ratioObj)
          patch.ratio = ''
          patch.width = size.width
          patch.height = size.height
          patch.hiresFix = hiresFixPatchForSize(size, referenceAttached)
          appliedRatioId = ratioObj.id
        }
      }
    }

    patchForm(patch)
    return {
      matchedPreset,
      matchTier: matchResult?.matchTier || 'none',
      crossArchitecture: Boolean(matchResult?.crossArchitecture),
      isCustom: Boolean(matchResult?.isCustom),
      availableOnCurrentProvider: matchResult ? matchResult.availableOnCurrentProvider : true,
      recommendedProvider: matchResult?.recommendedProvider || '',
      switchedModel: Boolean(matchedPreset),
      ratioId: appliedRatioId,
      attachedFirstFrame,
    }
  }

  return {
    form,
    currentForm: () => formRef.current,
    patchForm,
    selectPreset,
    buildBody,
    ratioId,
    activePreset,
    framePreset,
    runtimeSizePolicy,
    creationMode,
    // 原生参考图槽（Phase C2）：槽位本体在 form 上，读写动作与能力派生在这里。
    addReference,
    setBaseReference,
    removeReference,
    keepFirstReference,
    swapReferences,
    referenceSupported,
    referenceSwitchPreset,
    referenceSwitchLabel,
    referenceMax,
    img2imgMode,
    controlReadiness: controlReadinessQuery.data,
    controlReadinessChecking: controlReadinessQuery.isFetching,
    // SDXL ControlNet Union 结构控制：单图槽、能力位与模式默认值。
    controlSupported,
    controlModes,
    controlDefaults,
    setControl,
    setControlFromDepth,
    clearControl,
    // 脏判定：现在只表示「有一次未提交修改，切作品时会被托管进对应作品的草稿槽」。
    dirty,
    cleanBaseline,
    // 来源作品（面板顶部的轻量提示）：保留 tuning 的旧形状给 Rail / 助手面板使用。
    tuning: origin ? { prompt: origin.prompt, path: origin.path } : null,
    origin,
    markClean,
    applyRecall,
    applyJobRecall,
    newCreation,
    // 阶段十五 Phase C0：解除与上一张作品的绑定、删除作品后的引用清理。
    detachOrigin,
    clearOrigin,
    startNewDraftFromWork,
    forgetRemovedPaths,
    // 独立客户端 Phase 1 / M1.5：工作区热切换重置 / 精细化保留文本草稿。
    resetWorkspace,
    rebaseWorkspace,
    // 多作品草稿托管：按作品 path 独立存储的 workFormDrafts + 空白画布 blankDraft。
    draft,
    workFormDrafts,
    blankDraft,
    discardBlankDraft,
    hasWorkDraft,
    clearWorkDraft,
    draftView,
    draftEditing: Boolean(draftView && draftView.editing),
    parkDraft,
    openDraft,
    reopenBlankDraft,
    clearDraft,
    trackSubmittedDraft,
    settleSubmittedDraft,
    restoreOriginal,
    // 排除项：是否可用 / 模型推荐词（供显隐、占位与配置抬升时自动补词）。
    negativeActive,
    negativeHint,
    negativeLayers: form.negativeLayers,
    englishPromptHint,
    applyRatio,
    applyResolutionTier,
    applyCustomSize,
    applyCfg,
    resetSeed,
    applyIntent,
    ...refineApi,
    useInspiration,
    applyInspirationItem,
  }
}

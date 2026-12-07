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
 * 0.13.0：参考图 / 蒙版 / 重绘强度整块迁到舞台图片工具（`useImageTool`），
 * 这里只剩纯文生图状态；请求体不再产出 reference 字段。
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
import { styleLoraCompatibility, supportsStyleLora } from '../../../shared/game-styles.js'
import { negativePromptActive, promptMaxCharsOf, stepModeOf } from '../../../shared/models-guide.js'
import { localGpuAssetOf } from '../../../shared/local-gpu-ui.js'
import { normalizeHiresFix } from '../../../shared/hires-fix.js'
import { activeQualityModeOf, providerVariantPatch } from '../../../shared/variants.js'

import { previewRuntimePlan } from '../../api/resources.js'
import { clampInt, clampNumber } from '../../logic/clamp.js'
import { formatText } from '../../logic/format.js'
import {
  creativeSnapshotOf,
  draftIdentityOf,
  draftSourceOf,
  draftViewOf,
  formDraftChangesOf,
  formSnapshotOf,
  hasBlankDraftContent,
  isExecutionOnlyChange,
  isFormDirty,
  lruWorkFormDrafts,
  MAX_PREVIOUS_BLANK_DRAFTS,
  newCreationPatch,
  originalPatchOf,
  parkDraftOf,
} from '../../logic/form.js'
import { buildGenerateBody, presetLabelOf } from '../../logic/generate.js'
import {
  creationModeOf,
  detectCjk,
  effectivePresetForVariant,
  hintOf,
  inpaintOnlyOf,
  presetAvailableForProvider,
  presetNeedsEnglish,
  presetSelectPatch,
  ratioIdOf,
  variantRequestOf,
  videoRatioDimensions,
} from '../../logic/preset.js'
import { normalizeMesh3dFaces, normalizeMesh3dModel } from '../../logic/mesh3dForm.js'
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
  archiveBlankDraftList,
  clearDraftTransition,
  clearWorkDraftTransition,
  discardPreviousDraftTransition,
  discardSavedBlankDraftTransition,
  openDraftTransition,
  openPreviousDraftTransition,
  parkDraftTransition,
  replaceBlankDraftState,
  restoreOriginalTransition,
  restoreStudioFormSession,
  sanitizePersistedForm,
} from '../../logic/studioTransition.js'
import {
  controlFeatureEnabled,
  controlModesOf,
  controlDefaultsOf,
  controlStateOf,
  isControlImageSource,
  supportsControlNetOf,
} from '../../logic/control.js'
import { DEFAULT_RATIOS, ratioToSize } from '../presets.js'
import { matchPresetForInspiration, matchRatioIdForDimensions } from '../../logic/inspiration.js'
import { styleLoraToActiveLoras } from '../../../shared/lora-card.js'
import { usePromptRefine } from './usePromptRefine.js'

const EMPTY_FORM = {
  prompt: '',
  negative: '',
  // 负向提示词的两层来源：模型推荐 / 用户手写，合并结果见 negative。
  negativeLayers: { model: '', user: '' },
  presetId: '',
  // 精度档：'' = 旧行为 / 无 variants；'auto' = Host 按 provider 自动选；
  // 具体 id = 用户显式选择。只在当前预设声明 precisionOptions 时下发。
  variantId: '',
  qualitySteps: null,
  qualityCfg: null,
  precisionPreference: '',
  width: 1024,
  height: 1024,
  steps: 4,
  cfg: 0,
  seed: '',
  count: 1,
  // 媒体类型（M4.1 / WP5）：视频模型套用 ratio / duration / resolution；自托管开源视频另含 videoMode 与双专家 LoRA 槽。
  mediaType: 'image',
  ratio: '',
  duration: null,
  resolution: '',
  videoMode: '',
  videoLoras: { highNoise: [], lowNoise: [] },
  // 创作域「图生 3D」参数：与扩散参数同表存放，避免再开一套草稿状态机。
  mesh3dModel: '',
  mesh3dFaces: null,
  mesh3dAutoCutout: true,
  // 原生参考图槽（Phase C2）：槽位项 `{ path, url, width, height, name }`，上限见契约。
  references: [],
  // SDXL ControlNet Union 结构控制：单图 + mode/strength/end/invert；空值表示纯文生图。
  control: null,
  hiresFix: null,
  // 风格 LoRA 锁定：styleLora={ id, repo, weight, scale, trigger } | null；styleLocked=跨新建创作保持。
  styleLora: null,
  styleLocked: false,
}

const SAVED_PRESET_PREFIX = 'aigc_studio_preset:'
const SAVED_MODE_PRESET_PREFIX = 'aigc_studio_mode_preset:'

/**
 * 总闸关闭时净化一份持久化表单：控制槽清空，且它不再算作「草稿内容」。
 *
 * 否则旧会话里只挂了控制图、没写提示词的空白草稿会在启动时恢复出来，
 * 而面板已隐藏、用户无法移除，只能被预检永久拦下。
 */

function readSavedPreset(provider) {
  if (!provider || typeof window === 'undefined' || !window.localStorage) return ''
  try {
    return window.localStorage.getItem(`${SAVED_PRESET_PREFIX}${provider}`) || ''
  } catch {
    return ''
  }
}

function writeSavedPreset(provider, presetId) {
  if (!provider || !presetId || typeof window === 'undefined' || !window.localStorage) return
  try {
    window.localStorage.setItem(`${SAVED_PRESET_PREFIX}${provider}`, presetId)
  } catch {}
}

export function readSavedModePreset(mode) {
  if (!mode || typeof window === 'undefined' || !window.localStorage) return ''
  try {
    return window.localStorage.getItem(`${SAVED_MODE_PRESET_PREFIX}${mode}`) || ''
  } catch {
    return ''
  }
}

/** 持久化 3D 表单（模型 / 面数 / 自动去背）：只落 localStorage，不参与宿主设置。 */
const SAVED_MESH3D_KEY = 'aigc_studio_mesh3d_form'

export function readSavedMesh3dForm() {
  if (typeof window === 'undefined' || !window.localStorage) return null
  try {
    const raw = window.localStorage.getItem(SAVED_MESH3D_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function writeSavedMesh3dForm(value) {
  if (typeof window === 'undefined' || !window.localStorage || !value || typeof value !== 'object') return
  try {
    window.localStorage.setItem(SAVED_MESH3D_KEY, JSON.stringify(value))
  } catch {}
}

/** 未提交创作草稿的本地防抖落盘（Autosave / No lost work）。 */
export const AUTOSAVE_DRAFT_KEY = 'our-imagen.studio.autosave-draft.v1'

export function readAutosavedDraft() {
  if (typeof window === 'undefined' || !window.localStorage) return null
  try {
    const raw = window.localStorage.getItem(AUTOSAVE_DRAFT_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    const prompt = typeof parsed.prompt === 'string' ? parsed.prompt : ''
    const negative = typeof parsed.negative === 'string' ? parsed.negative : ''
    if (!prompt.trim() && !negative.trim()) return null
    return {
      prompt,
      negative,
      ...(typeof parsed.seed === 'string' ? { seed: parsed.seed } : {}),
    }
  } catch {
    return null
  }
}

export function writeAutosavedDraft(form) {
  if (typeof window === 'undefined' || !window.localStorage || !form || typeof form !== 'object') return
  const prompt = typeof form.prompt === 'string' ? form.prompt : ''
  const negative = typeof form.negative === 'string' ? form.negative : ''
  try {
    if (!prompt.trim() && !negative.trim()) {
      window.localStorage.removeItem(AUTOSAVE_DRAFT_KEY)
      return
    }
    window.localStorage.setItem(
      AUTOSAVE_DRAFT_KEY,
      JSON.stringify({
        prompt,
        negative,
        seed: typeof form.seed === 'string' ? form.seed : '',
        savedAt: Date.now(),
      }),
    )
  } catch {}
}

export function clearAutosavedDraft() {
  if (typeof window === 'undefined' || !window.localStorage) return
  try {
    window.localStorage.removeItem(AUTOSAVE_DRAFT_KEY)
  } catch {}
}

function writeSavedModePreset(mode, presetId) {
  if (!mode || !presetId || typeof window === 'undefined' || !window.localStorage) return
  try {
    window.localStorage.setItem(`${SAVED_MODE_PRESET_PREFIX}${mode}`, presetId)
  } catch {}
}

/**
 * 固定步数模型（stepMode === 'fixed'）采样参数对齐：
 * 避免旧会话或旧作品残留的过期步数（如升级前的 4 步）与当前 UI 锁定显示的推荐步数撕裂；
 * 若固定步数本身已变化（说明快照来自配方升级前），一并把 CFG 刷新到当前推荐值。
 */
function alignFixedSampling(preset, state, provider) {
  if (!preset || !state) return state
  const effective = effectivePresetForVariant(preset, state.variantId, provider)
  if (stepModeOf(effective) !== 'fixed') return state
  const fixedSteps = Number(effective?.steps)
  if (!Number.isFinite(fixedSteps)) return state
  if (Number(state.steps) === fixedSteps) return state
  const patch = { steps: fixedSteps }
  const recommendedCfg = Number(effective?.cfg)
  if (Number.isFinite(recommendedCfg) && Number(state.cfg) !== recommendedCfg) {
    patch.cfg = recommendedCfg
  }
  return { ...state, ...patch }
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

export function useStudioForm({
  t,
  isEn,
  alive,
  ui,
  preset,
  provider = '',
  localGpuPresets = [],
  localGpu = null,
  runtimeSession = null,
  initialPrompt,
  initialSession,
}) {
  const { presets, defaultPreset } = preset
  const localGpuPresetKey = Array.isArray(localGpuPresets) ? localGpuPresets.join(',') : ''
  const saved = initialSession && typeof initialSession === 'object' ? initialSession : null
  const restoredSession = React.useMemo(
    () => {
      const restored = restoreStudioFormSession({ saved, initialPrompt, emptyForm: EMPTY_FORM })
      const mesh3d = readSavedMesh3dForm()
      const autosaved = !saved && !initialPrompt && !restored.form.prompt ? readAutosavedDraft() : null
      const form = {
        ...restored.form,
        ...(autosaved || {}),
        mesh3dModel: normalizeMesh3dModel(mesh3d?.model || restored.form.mesh3dModel),
        mesh3dFaces: normalizeMesh3dFaces(mesh3d?.faces ?? restored.form.mesh3dFaces),
        mesh3dAutoCutout: mesh3d?.autoCutout !== false,
      }
      return { ...restored, form }
    },
    // 仅在首次挂载时按初始快照初始化状态，与原有 useState lazy initializer 语义一致。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  )
  const [form, setForm] = React.useState(() => restoredSession.form)
  const [runtimeSizePolicy, setRuntimeSizePolicy] = React.useState(null)
  // 干净基准快照、参数来源作品、多作品表单草稿表与空白画布草稿统一由 studioTransition 恢复。
  const [cleanBaseline, setCleanBaseline] = React.useState(() => restoredSession.cleanBaseline)
  const [origin, setOrigin] = React.useState(() => restoredSession.origin)
  const [workFormDrafts, setWorkFormDrafts] = React.useState(() => restoredSession.workFormDrafts)
  const [blankDraft, setBlankDraft] = React.useState(() => restoredSession.blankDraft)
  const [previousBlankDrafts, setPreviousBlankDrafts] = React.useState(() => restoredSession.previousBlankDrafts)
  const previousBlankDraftsRef = React.useRef(previousBlankDrafts)
  previousBlankDraftsRef.current = previousBlankDrafts
  // 事件回调里要读最新表单（不依赖渲染闭包），异步动作与快照计算都用它。
  const formRef = React.useRef(form)
  formRef.current = form

  // 300ms 防抖本地自动保存：仅保存「空白画布上已手动编辑的未提交草稿」，
  // 查看/回填历史作品时绝不覆盖自动保存草稿，防止重启后污染空白画布。
  React.useEffect(() => {
    if (origin?.path) return undefined
    const isEdited = formSnapshotOf(form) !== cleanBaseline
    if (!isEdited) {
      if (!form.prompt?.trim() && !form.negative?.trim()) clearAutosavedDraft()
      return undefined
    }
    const timer = setTimeout(() => {
      writeAutosavedDraft(formRef.current)
    }, 300)
    return () => clearTimeout(timer)
  }, [form, cleanBaseline, origin?.path])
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
  const cleanBaselineRef = React.useRef(cleanBaseline)
  cleanBaselineRef.current = cleanBaseline
  /** 表单 updater 是纯函数：只登记待同步的干净基准，真正 setState 放到提交后的 effect。 */
  const pendingCleanBaselineRef = React.useRef(null)
  const originRef = React.useRef(origin)
  originRef.current = origin
  const workFormDraftsRef = React.useRef(workFormDrafts)
  workFormDraftsRef.current = workFormDrafts
  const blankDraftRef = React.useRef(blankDraft)
  blankDraftRef.current = blankDraft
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
  const runtimePreviewRequestRef = React.useRef(0)

  // Runtime preview is advisory UI metadata. A cold, failed or stale preview
  // always restores the existing model-wide executionSizeRange.
  React.useEffect(() => {
    const requestId = runtimePreviewRequestRef.current + 1
    runtimePreviewRequestRef.current = requestId
    let cancelled = false
    if (!runtimePreviewReady || !runtimePreviewable) {
      setRuntimeSizePolicy(null)
      return () => { cancelled = true }
    }
    const variantId = form.variantId && !['auto', 'full'].includes(form.variantId)
      ? form.variantId
      : ''
    void previewRuntimePlan({
      presetId: activePreset.id,
      provider,
      operation: 'generate',
      width: activePreset.size,
      height: activePreset.size,
      ...(variantId ? { variantId } : {}),
    }).then((result) => {
      if (cancelled || runtimePreviewRequestRef.current !== requestId) return
      const policy = result?.ok && result.data?.ok ? result.data.sizePolicy : null
      setRuntimeSizePolicy(policy && typeof policy === 'object' ? policy : null)
    })
    return () => { cancelled = true }
  }, [
    activePreset?.id,
    activePreset?.size,
    form.variantId,
    provider,
    runtimePreviewReady,
    runtimePreviewable,
    runtimeSessionKey,
  ])

  // Keep render-time sizing decisions and the actual form value on the same
  // policy. When preview drops to null, this clamps a previously opened 2K
  // value back to the conservative global range.
  const framePreset = activePreset
    ? applyRuntimeSizePolicy(activePreset, runtimeSizePolicy)
    : null
  React.useEffect(() => {
    if (!framePreset || framePreset.mediaType === 'video') return
    const current = formRef.current
    const size = normalizeGenerationSize(
      current.width,
      current.height,
      framePreset,
      { hiresFix: Boolean(current.hiresFix && framePreset.supportsHiresFix === true) },
    )
    if (size.width === Number(current.width) && size.height === Number(current.height)) return
    const next = { ...current, width: size.width, height: size.height }
    formRef.current = next
    setForm(next)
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
  const controlSupported = supportsControlNetOf(activePreset)
  const controlModes = controlModesOf(activePreset)
  const controlDefaults = controlDefaultsOf(activePreset)
  const referenceSwitchPreset = nativeReferencePresetOf(presets)
  const referenceSwitchLabel = referenceSwitchPreset ? presetLabelOf(referenceSwitchPreset) : ''
  const referenceMax = activePreset?.mediaType === 'video' && Number.isFinite(Number(activePreset?.video?.maxReferences))
    ? Number(activePreset.video.maxReferences)
    : provider === 'local-gpu' ? localGpuAssetOf(activePreset?.id, form.variantId)?.maxReferences || referenceMaxCount() : referenceMaxCount()

  const prevProviderRef = React.useRef(provider)
  const samplingContractsRef = React.useRef(null)
  const samplingContracts = new Map(presets.map(item => [item.id, samplingContractOf(item)]))
  const samplingContractKey = JSON.stringify([...samplingContracts])

  // 来源切换只映射精度；采样校准只发生在首次载入或配方升级，避免下载完成 / 轮询抹掉草稿。
  // 当前模型在目标来源不可用时，仍按来源记忆或默认预设回退。
  React.useEffect(() => {
    const providerChanged = prevProviderRef.current !== provider
    prevProviderRef.current = provider
    if (presets.length === 0) return
    const previousContracts = samplingContractsRef.current
    samplingContractsRef.current = samplingContracts
    const localSet = new Set(Array.isArray(localGpuPresets) ? localGpuPresets : [])
    const allowedOnProvider = (item) => Boolean(
      item && (presetAvailableForProvider(item, provider) || (provider === 'local-gpu' && localSet.has(item.id))),
    )
    setForm((prev) => {
      const current = presets.find((item) => item.id === prev.presetId) || null
      // 换来源保持创作模式与参数；只将同一精度偏好映射成该来源可执行的变体。
      if (current && providerChanged && provider === 'local-gpu') {
        const mapped = { ...prev, ...providerVariantPatch(current, prev, provider, localGpu) }
        const next = previousContracts ? mapped : alignFixedSampling(current, mapped, provider)
        return next === prev ? prev : applyNegativePatch(prev, next)
      }
      if (current && (!providerChanged || allowedOnProvider(current))) {
        const patched = (provider === 'local-gpu' || prev.variantId)
          ? { ...prev, ...providerVariantPatch(current, prev, provider, localGpu) }
          : prev
        const samplingChanged = !previousContracts || previousContracts.get(current.id) !== samplingContracts.get(current.id)
        const next = !previousContracts || (samplingChanged && !providerChanged) ? alignFixedSampling(current, patched, provider) : patched
        if (next === prev) return prev
        const synced = applyNegativePatch(prev, next)
        if (cleanBaselineRef.current && !isFormDirty(prev, cleanBaselineRef.current)) {
          const nextBaseline = formSnapshotOf(synced)
          pendingCleanBaselineRef.current = nextBaseline
        }
        return synced
      }
      const pool = presets.filter((item) => allowedOnProvider(item) && !inpaintOnlyOf(item))
      const fallbackPool = pool.length > 0 ? pool : presets
      const remembered = readSavedPreset(provider)
      const initial = remembered && fallbackPool.some((item) => item.id === remembered)
        ? remembered
        : fallbackPool.some((item) => item.id === defaultPreset)
          ? defaultPreset
          : presets.some((item) => item.id === defaultPreset)
            ? defaultPreset
            : fallbackPool[0].id
      const item = presets.find((option) => option.id === initial)
      if (!item) return prev
      const sizedItem = sizePresetFor(item)
      const selected = applyNegativePatch(prev, presetSelectPatch(sizedItem, prev, presets))
      const aligned = alignFixedSampling(item, { ...selected, ...providerVariantPatch(item, selected, provider, localGpu) }, provider)
      const nextMode = activeQualityModeOf(item, aligned.variantId)
      const loraCompat = aligned.styleLora ? styleLoraCompatibility(aligned.styleLora, item, provider, nextMode) : { ok: true }
      const clearStaleLora = Boolean(
        aligned.styleLora
        && !loraCompat.ok
        && (loraCompat.reason === 'model' || loraCompat.reason === 'family' || loraCompat.reason === 'incomplete'),
      )
      return clearStaleLora ? { ...aligned, styleLora: null, styleLocked: false } : aligned
    })
  }, [presets.length, defaultPreset, provider, localGpuPresetKey, samplingContractKey])

  // 预设同步落定后建立干净基准：启动瞬间的空表单与随后套用的推荐值都算「未改过」。
  // 之后基准只在生成提交、作品回填、新建创作时更新，手动修改不再动它。
  React.useEffect(() => {
    if (cleanBaseline || !form.presetId) return
    const nextBaseline = formSnapshotOf(form)
    cleanBaselineRef.current = nextBaseline
    setCleanBaseline(nextBaseline)
  }, [cleanBaseline, form.presetId])

  React.useEffect(() => {
    const pending = pendingCleanBaselineRef.current
    if (!pending) return
    pendingCleanBaselineRef.current = null
    cleanBaselineRef.current = pending
    setCleanBaseline(pending)
  }, [form])

  /** 表单补丁统一入口：负向层数据与展示文本在这里保持同步。 */
  function patchForm(partial, options = {}) {
    ui?.dismissHandoffReceipt?.()
    const updated = applyNegativePatch(formRef.current, partial)
    if (partial && (Object.prototype.hasOwnProperty.call(partial, 'mesh3dModel')
      || Object.prototype.hasOwnProperty.call(partial, 'mesh3dFaces')
      || Object.prototype.hasOwnProperty.call(partial, 'mesh3dAutoCutout'))) {
      writeSavedMesh3dForm({
        model: normalizeMesh3dModel(updated.mesh3dModel),
        faces: normalizeMesh3dFaces(updated.mesh3dFaces),
        autoCutout: updated.mesh3dAutoCutout !== false,
      })
    }
    const effectiveProvider = options && typeof options.provider === 'string' && options.provider
      ? options.provider
      : provider
    const currentPreset = presets.find(item => item.id === updated.presetId)
    const next = partial && Object.prototype.hasOwnProperty.call(partial, 'variantId') && currentPreset
      ? { ...updated, ...providerVariantPatch(currentPreset, updated, effectiveProvider, localGpu) }
      : updated
    formRef.current = next
    setForm(next)
    if (partial && typeof partial.prompt === 'string' && partial.prompt.trim() === '') {
      clearRefineState()
    }
    return next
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
    const selected = supportsControlNetOf(next) ? selectedBase : { ...selectedBase, control: null }
    const aligned = alignFixedSampling(next, { ...selected, ...providerVariantPatch(next, selected, targetProvider, localGpu) }, targetProvider)
    const nextMode = activeQualityModeOf(next, aligned.variantId)
    const loraCompat = aligned.styleLora ? styleLoraCompatibility(aligned.styleLora, next, targetProvider, nextMode) : { ok: true }
    const clearStaleLora = Boolean(
      aligned.styleLora
      && !loraCompat.ok
      && (loraCompat.reason === 'model' || loraCompat.reason === 'family' || loraCompat.reason === 'incomplete'),
    )
    const updated = clearStaleLora ? { ...aligned, styleLora: null, styleLocked: false } : aligned
    if (ui && typeof ui.showToast === 'function'
      && (Number(updated.width) !== Number(previousSize[0]) || Number(updated.height) !== Number(previousSize[1]))) {
      ui.showToast(formatText(t('studio.toast.sizeAdjusted'), {
        from: `${previousSize[0]} × ${previousSize[1]}`,
        to: `${updated.width} × ${updated.height}`,
        model: next.label || next.short || next.id,
      }))
    }
    formRef.current = updated
    setForm(updated)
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
    formRef.current = next
    setForm(next)
    return normalized
  }

  /** 移除控制图（不影响参考图 / 垫图路径）。 */
  function clearControl() {
    if (!formRef.current.control) return
    const next = { ...formRef.current, control: null }
    formRef.current = next
    setForm(next)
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
    const result = referenceAdd(formRef.current.references, value)
    if (result.ok) {
      const next = { ...formRef.current, references: result.list }
      formRef.current = next
      setForm(next)
    }
    return result
  }

  /** 从参考图槽移除一张（按路径）；不在槽位里时保持原状态，不制造假脏。 */
  function removeReference(path) {
    const current = formRef.current.references
    if (!referenceHas(current, path)) return current
    const nextList = referenceRemove(current, path)
    const next = { ...formRef.current, references: nextList }
    formRef.current = next
    setForm(next)
    return nextList
  }

  /** 视频模式下对调首帧与尾帧顺序。 */
  function swapReferences() {
    const current = formRef.current.references
    if (!Array.isArray(current) || current.length < 2) return current
    const nextList = referenceSwap(current)
    const next = { ...formRef.current, references: nextList }
    formRef.current = next
    setForm(next)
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
    cleanBaselineRef.current = nextBaseline
    setCleanBaseline(nextBaseline)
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
    const nextOrigin = draftSourceOf(entry, partial)
    const saved = nextOrigin.path ? workFormDraftsRef.current[nextOrigin.path] : null
    // 离开空白画布草稿编辑态，但保留空白草稿本身以便随时点回新建画布卡。
    const currentBlank = blankDraftRef.current
    if (currentBlank && currentBlank.editing === true) {
      const parkedBlank = { ...currentBlank, editing: false }
      blankDraftRef.current = parkedBlank
      setBlankDraft(parkedBlank)
    }
    if (saved && saved.form) {
      partial.references = []
      partial.control = null
      const fallbackBaseline = formSnapshotOf(applyNegativePatch(formRef.current, partial))
      const baseline = typeof saved.baseline === 'string' && saved.baseline ? saved.baseline : fallbackBaseline
      if (isFormDirty(saved.form, baseline)) {
        const resolvedOrigin = saved.source && saved.source.path ? saved.source : nextOrigin
        formRef.current = saved.form
        cleanBaselineRef.current = baseline
        originRef.current = resolvedOrigin
        setForm(saved.form)
        setCleanBaseline(baseline)
        setOrigin(resolvedOrigin)
        return true
      }
    }
    // 清参考图槽与「干净基准」同源：回填后表单就是那张作品的参数，不残留上一张的参考图。
    partial.references = []
    partial.control = null
    const next = applyNegativePatch(formRef.current, partial)
    const baseline = formSnapshotOf(next)
    formRef.current = next
    cleanBaselineRef.current = baseline
    originRef.current = nextOrigin
    setForm(next)
    setCleanBaseline(baseline)
    setOrigin(nextOrigin)
    clearRefineState()
    return true
  }

  /**
   * 从在途 / 失败任务回填参数（点击胶片条或队列里的无源图任务卡）：
   * 解除与上一张作品的 origin 绑定（避免误把任务参数写入别的作品草稿），
   * 退出空白草稿编辑态，并把回填后的任务快照记为新的干净基准（回看本身不标脏）。
   */
  function applyJobRecall(patch, targetPreset = null) {
    const partial = patch && typeof patch === 'object' ? { ...patch } : {}
    ui?.dismissHandoffReceipt?.()
    const currentBlank = blankDraftRef.current
    if (currentBlank && currentBlank.editing === true) {
      const parkedBlank = { ...currentBlank, editing: false }
      blankDraftRef.current = parkedBlank
      setBlankDraft(parkedBlank)
    }
    let base = formRef.current
    if (targetPreset && targetPreset.id) {
      const selected = applyNegativePatch(base, presetSelectPatch(sizePresetFor(targetPreset), base, presets))
      base = { ...selected, ...providerVariantPatch(targetPreset, selected, provider, localGpu) }
    }
    partial.references = []
    partial.control = null
    const next = applyNegativePatch(base, partial)
    const nextBaseline = formSnapshotOf(next)
    formRef.current = next
    cleanBaselineRef.current = nextBaseline
    originRef.current = null
    setForm(next)
    setCleanBaseline(nextBaseline)
    setOrigin(null)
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
    if (blankDraftRef.current?.editing) {
      const parked = { ...blankDraftRef.current, editing: false }
      blankDraftRef.current = parked
      setBlankDraft(parked)
    }
    const next = applyNegativePatch(formRef.current, newCreationPatch(formRef.current, activePreset))
    const nextBaseline = formSnapshotOf(next)
    formRef.current = next
    cleanBaselineRef.current = nextBaseline
    originRef.current = null
    setForm(next)
    setCleanBaseline(nextBaseline)
    setOrigin(null)
    clearRefineState()
    clearAutosavedDraft()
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
    const next = applyNegativePatch(formRef.current, newCreationPatch(formRef.current, activePreset))
    const nextBaseline = formSnapshotOf(next)
    formRef.current = next
    cleanBaselineRef.current = nextBaseline
    originRef.current = null
    const currentBlank = blankDraftRef.current
    if (currentBlank && currentBlank.editing === true) {
      const parkedBlank = { ...currentBlank, editing: false }
      blankDraftRef.current = parkedBlank
      setBlankDraft(parkedBlank)
    }
    setForm(next)
    setCleanBaseline(nextBaseline)
    setOrigin(null)
    clearRefineState()
    return true
  }

  /** 清空来源作品绑定：助手确认卡覆写表单时避免继续显示旧作品的「正在微调」。 */
  function clearOrigin() {
    if (!originRef.current) return false
    originRef.current = null
    setOrigin(null)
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
    archiveBlankDraft(blankDraftRef.current)
    const nextPreset = options && options.preset && options.preset.id ? options.preset : null
    const resolvedPreset = nextPreset || activePreset
    if (nextPreset) {
      const targetProvider = options && typeof options.provider === 'string' && options.provider
        ? options.provider
        : provider
      writeSavedPreset(targetProvider, nextPreset.id)
      writeSavedModePreset(nextPreset.mediaType === 'video' ? 'video' : 'image', nextPreset.id)
    }
    const currentOrigin = originRef.current
    if (currentOrigin && currentOrigin.path && workFormDraftsRef.current[currentOrigin.path]) {
      const nextDrafts = { ...workFormDraftsRef.current }
      delete nextDrafts[currentOrigin.path]
      workFormDraftsRef.current = nextDrafts
      setWorkFormDrafts(nextDrafts)
    }
    let nextForm = nextPreset
      ? applyNegativePatch(formRef.current, presetSelectPatch(sizePresetFor(nextPreset), formRef.current, presets))
      : { ...formRef.current }
    if (options && options.clearPrompt === true) {
      nextForm = applyNegativePatch(nextForm, newCreationPatch(nextForm, resolvedPreset))
    } else {
      nextForm = { ...nextForm, seed: '', references: [] }
    }
    let referenceAdded = false
    let referenceReason = ''
    if (options && options.referenceEntry) {
      const outcome = referenceAdd([], options.referenceEntry)
      referenceReason = outcome.reason
      if (outcome.ok) {
        nextForm = { ...nextForm, references: outcome.list }
        referenceAdded = true
      }
    }
    const emptyForm = applyNegativePatch(nextForm, newCreationPatch(nextForm, resolvedPreset))
    const emptyBaseline = formSnapshotOf(emptyForm)
    const nextBlank = hasBlankDraftContent(nextForm) && isFormDirty(nextForm, emptyBaseline)
      ? { source: null, form: nextForm, baseline: emptyBaseline, editing: true }
      : null
    formRef.current = nextForm
    cleanBaselineRef.current = emptyBaseline
    originRef.current = null
    setForm(nextForm)
    setCleanBaseline(emptyBaseline)
    setOrigin(null)
    replaceBlankDraft(nextBlank)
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
    let changed = false
    const currentOrigin = originRef.current
    if (currentOrigin && currentOrigin.path && removed.has(currentOrigin.path)) {
      originRef.current = null
      setOrigin(null)
      changed = true
    }
    const prevDrafts = workFormDraftsRef.current
    let draftsDirty = false
    const nextDrafts = {}
    for (const [key, entry] of Object.entries(prevDrafts)) {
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
      workFormDraftsRef.current = nextDrafts
      setWorkFormDrafts(nextDrafts)
      changed = true
    }
    const currentBlank = blankDraftRef.current
    if (currentBlank && currentBlank.form && Array.isArray(currentBlank.form.references) && currentBlank.form.references.length > 0) {
      const keptRefs = referencePurgeOf(currentBlank.form.references, [...removed])
      if (keptRefs.length !== currentBlank.form.references.length) {
        const nextBlank = { ...currentBlank, form: { ...currentBlank.form, references: keptRefs } }
        blankDraftRef.current = nextBlank
        setBlankDraft(nextBlank)
        changed = true
      }
    }
    const previousDrafts = previousBlankDraftsRef.current
    const cleanedDrafts = previousDrafts.map(entry => {
      const refs = referencePurgeOf(entry.form.references || [], [...removed])
      return refs.length === (entry.form.references || []).length ? entry : {
        ...entry, form: { ...entry.form, references: refs },
      }
    })
    if (cleanedDrafts.some((entry, index) => entry !== previousDrafts[index])) {
      previousBlankDraftsRef.current = cleanedDrafts
      setPreviousBlankDrafts(cleanedDrafts)
      changed = true
    }
    // 参考图槽里指向已删作品的路径也要摘掉：留着只会让生成请求以 invalid_path 失败。
    const currentRefs = formRef.current.references
    if (Array.isArray(currentRefs) && currentRefs.length > 0) {
      const keptRefs = referencePurgeOf(currentRefs, [...removed])
      if (keptRefs.length !== currentRefs.length) {
        const next = { ...formRef.current, references: keptRefs }
        formRef.current = next
        setForm(next)
        changed = true
      }
    }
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
    const next = applyNegativePatch(formRef.current, {
      ...newCreationPatch(formRef.current, activePreset),
      references: [],
    })
    const nextBaseline = formSnapshotOf(next)
    formRef.current = next
    cleanBaselineRef.current = nextBaseline
    originRef.current = null
    workFormDraftsRef.current = {}
    blankDraftRef.current = null
    setForm(next)
    setCleanBaseline(nextBaseline)
    setOrigin(null)
    setWorkFormDrafts({})
    setBlankDraft(null)
    previousBlankDraftsRef.current = []
    setPreviousBlankDrafts([])
    // 润色结果来自旧工作区的提示词，随表单一起清空，避免露出上一轮的标签。
    clearRefineState()
  }

  /**
   * 精细化工作区热切换（M1.5）：保留用户正在写的提示词与参数设置，
   * 只解除与旧工作区路径绑定的状态（来源作品 / 多作品草稿 / 空白草稿 / 参考图槽）。
   */
  function rebaseWorkspace() {
    const hasRefs = Array.isArray(formRef.current.references) && formRef.current.references.length > 0
    const next = hasRefs ? { ...formRef.current, references: [] } : formRef.current
    const nextBaseline = formSnapshotOf(next)
    formRef.current = next
    cleanBaselineRef.current = nextBaseline
    originRef.current = null
    workFormDraftsRef.current = {}
    blankDraftRef.current = null
    if (hasRefs) setForm(next)
    setCleanBaseline(nextBaseline)
    setOrigin(null)
    setWorkFormDrafts({})
    setBlankDraft(null)
    previousBlankDraftsRef.current = []
    setPreviousBlankDrafts([])
  }

  // ---- 多作品草稿托管（按作品 path 独立存储 + 空白画布草稿槽） ----------------

  function hasWorkDraft(path) {
    const key = typeof path === 'string' ? path.trim() : ''
    return Boolean(key && workFormDraftsRef.current[key] && workFormDraftsRef.current[key].form)
  }

  function snapshotFormState() {
    return {
      form: formRef.current,
      cleanBaseline: cleanBaselineRef.current,
      origin: originRef.current,
      workFormDrafts: workFormDraftsRef.current,
      blankDraft: blankDraftRef.current,
      previousBlankDrafts: previousBlankDraftsRef.current,
    }
  }

  function commitFormState(next) {
    if (next.form !== formRef.current) {
      formRef.current = next.form
      setForm(next.form)
    }
    if (next.cleanBaseline !== cleanBaselineRef.current) {
      cleanBaselineRef.current = next.cleanBaseline
      setCleanBaseline(next.cleanBaseline)
    }
    if (next.origin !== originRef.current) {
      originRef.current = next.origin
      setOrigin(next.origin)
    }
    if (next.workFormDrafts !== workFormDraftsRef.current) {
      workFormDraftsRef.current = next.workFormDrafts
      setWorkFormDrafts(next.workFormDrafts)
    }
    if (next.blankDraft !== blankDraftRef.current) {
      blankDraftRef.current = next.blankDraft
      setBlankDraft(next.blankDraft)
    }
    if (next.previousBlankDrafts !== previousBlankDraftsRef.current) {
      previousBlankDraftsRef.current = next.previousBlankDrafts
      setPreviousBlankDrafts(next.previousBlankDrafts)
    }
  }

  function archiveBlankDraft(entry) {
    const next = archiveBlankDraftList(previousBlankDraftsRef.current, entry)
    if (next === previousBlankDraftsRef.current) return
    previousBlankDraftsRef.current = next
    setPreviousBlankDrafts(next)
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
    commitFormState(res.state)
    return res.opened
  }

  function openPreviousDraft(index) {
    ui?.dismissHandoffReceipt?.()
    const res = openPreviousDraftTransition(snapshotFormState(), index, { activePreset })
    commitFormState(res.state)
    return res.opened
  }

  function discardSavedBlankDraft() {
    const res = discardSavedBlankDraftTransition(snapshotFormState())
    commitFormState(res.state)
    return res.discarded
  }

  function discardPreviousDraft(index) {
    const res = discardPreviousDraftTransition(snapshotFormState(), index)
    commitFormState(res.state)
    return res.discarded
  }

  function clearDraft() {
    clearAutosavedDraft()
    const res = clearDraftTransition(snapshotFormState())
    commitFormState(res.state)
  }

  function clearWorkDraft(path) {
    const res = clearWorkDraftTransition(snapshotFormState(), path)
    commitFormState(res.state)
    return res.cleared
  }

  function restoreOriginal() {
    const res = restoreOriginalTransition(snapshotFormState())
    commitFormState(res.state)
    return res.source
  }

  // 实时托管：
  //  - 正在编辑某张作品时，只要相对该作品基准有改动就同步进 workFormDrafts[origin.path]，
  //    改回原样时自动移除草稿；
  //  - 正在编辑空白画布草稿时，改动同步写回 blankDraft。
  React.useEffect(() => {
    const currentOrigin = originRef.current
    const baseline = cleanBaselineRef.current
    if (currentOrigin && currentOrigin.path) {
      if (!baseline) return
      if (isFormDirty(form, baseline)) {
        const nextEntry = {
          source: currentOrigin,
          form,
          baseline,
          changed: formDraftChangesOf(form, baseline),
          lastTouchedAt: Date.now(),
        }
        setWorkFormDrafts((prev) => {
          const existing = prev[currentOrigin.path]
          if (existing && existing.form === form && existing.baseline === baseline) return prev
          const updated = lruWorkFormDrafts({ ...prev, [currentOrigin.path]: nextEntry })
          workFormDraftsRef.current = updated
          return updated
        })
      } else if (workFormDraftsRef.current[currentOrigin.path]) {
        setWorkFormDrafts((prev) => {
          if (!prev[currentOrigin.path]) return prev
          const next = { ...prev }
          delete next[currentOrigin.path]
          workFormDraftsRef.current = next
          return next
        })
      }
      return
    }
    const currentBlank = blankDraftRef.current
    if (!currentBlank || currentBlank.editing !== true || currentBlank.form === form) return
    const nextBlank = { ...currentBlank, form }
    replaceBlankDraft(nextBlank)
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
    const effectiveCfg = overrides && Object.prototype.hasOwnProperty.call(overrides, 'cfg')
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

  function applyRatio(id) {
    const current = presets.find((item) => item.id === formRef.current.presetId) || null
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
      { availableOnly: true, allowHiresFix: preset?.supportsHiresFix === true },
    )
    const tierSize = preset
      ? tierGenerationSize(id, tierId, preset, { allowHiresFix: preset.supportsHiresFix === true })
      : null
    const size = tierSize || ratioToSize(ratio)
    patchForm({
      ratio: '',
      width: size.width,
      height: size.height,
      hiresFix: size.hiresFixRequired
        ? normalizeHiresFix({ enabled: true, scale: 2, strength: 0.35, tiled: 'auto' })
        : null,
    })
  }

  /** 只改尺寸档位，保持当前画幅比例；比例无法识别时回落到 1:1。 */
  function applyResolutionTier(tierId) {
    const currentPreset = sizePresetFor(presets.find((item) => item.id === formRef.current.presetId) || null)
    if (!currentPreset || Array.isArray(currentPreset.sizeVariants)) return
    const ratioId = ratioIdOf(formRef.current.width, formRef.current.height)
    const size = ratioId
      ? tierGenerationSize(ratioId, tierId, currentPreset, {
          allowHiresFix: currentPreset.supportsHiresFix === true,
        })
      : tierGenerationSizeForAspect(
          Number(formRef.current.width) / Number(formRef.current.height),
          tierId,
          currentPreset,
          { allowHiresFix: currentPreset.supportsHiresFix === true },
        )
    if (!size || !size.available) return
    patchForm({
      ratio: '',
      width: size.width,
      height: size.height,
      hiresFix: size.hiresFixRequired
        ? normalizeHiresFix({ enabled: true, scale: 2, strength: 0.35, tiled: 'auto' })
        : null,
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
    formRef.current = updated
    setForm(updated)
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
      if (typeof intent.steps === 'number') patch.steps = intent.steps
      if (typeof intent.cfg === 'number') patch.cfg = intent.cfg
    }
    const ratio = DEFAULT_RATIOS.find((item) => item.id === intent.ratioId)
    if (ratio) {
      const currentPreset = sizePresetFor(presets.find((item) => item.id === formRef.current.presetId) || null)
      const size = currentPreset
        ? generationSizeForRatio(ratio.id, currentPreset, formRef.current.width, formRef.current.height)
        : ratioToSize(ratio)
      patch.width = size.width
      patch.height = size.height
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
    const supportsHiresFix = currentPreset?.supportsHiresFix === true
    const size = normalizeGenerationSize(
      Object.prototype.hasOwnProperty.call(input, 'width') ? input.width : current.width,
      Object.prototype.hasOwnProperty.call(input, 'height') ? input.height : current.height,
      currentPreset || {},
      { hiresFix: supportsHiresFix },
    )
    const nativeSize = normalizeGenerationSize(size.width, size.height, currentPreset || {})
    const requiresHiresFix = supportsHiresFix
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

    let targetPreset = presets.find((entry) => entry && entry.id === formRef.current.presetId) || null
    const isVideo = Boolean(
      item.mediaType === 'video'
      || targetPreset?.mediaType === 'video'
      || formRef.current.mediaType === 'video',
    )
    let matchedPreset = null
    if (shouldSwitchModel) {
      matchedPreset = matchPresetForInspiration(
        {
          baseModel: item.baseModel,
          modelName: item.modelName,
          mediaType: isVideo ? 'video' : 'image',
        },
        presets,
        provider,
      )
      if (matchedPreset && matchedPreset.id !== formRef.current.presetId) {
        selectPreset(matchedPreset)
        targetPreset = matchedPreset
      } else if (matchedPreset) {
        targetPreset = matchedPreset
      }
    }

    const maxChars = promptMaxCharsOf(targetPreset)
    const prompt = rawPrompt.slice(0, maxChars)
    const patch = { prompt }

    const rawNegative = typeof item.negativePrompt === 'string' ? item.negativePrompt.trim() : ''
    if (rawNegative && negativePromptActive(targetPreset, formRef.current.cfg)) {
      const layers = resolveNegativeLayers(formRef.current, presets)
      Object.assign(patch, negativeLayersPatch({
        model: layers.model,
        user: rawNegative.slice(0, LIMITS.negative.maxChars),
      }))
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
          const size = sizedTargetPreset
            ? generationSizeForRatio(
                ratioObj.id,
                sizedTargetPreset,
                formRef.current.width,
                formRef.current.height,
              )
            : ratioToSize(ratioObj)
          patch.ratio = ''
          patch.width = size.width
          patch.height = size.height
          appliedRatioId = ratioObj.id
        }
      }
    }

    let attachedFirstFrame = false
    if (options.firstFrameEntry) {
      const slot = referenceItemOf(options.firstFrameEntry)
      if (slot) {
        const existing = referenceListOf(formRef.current.references).filter((entry) => entry.path !== slot.path)
        patch.references = [slot, ...existing].slice(0, referenceMaxCount())
        attachedFirstFrame = true
      }
    }

    patchForm(patch)
    return {
      matchedPreset,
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
    removeReference,
    swapReferences,
    referenceSupported,
    referenceSwitchPreset,
    referenceSwitchLabel,
    referenceMax,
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
    previousBlankDrafts,
    openPreviousDraft,
    discardSavedBlankDraft,
    discardPreviousDraft,
    hasWorkDraft,
    clearWorkDraft,
    draftView,
    draftEditing: Boolean(draftView && draftView.editing),
    parkDraft,
    openDraft,
    clearDraft,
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

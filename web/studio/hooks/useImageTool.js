/**
 * 舞台图片工具的状态域（阶段十二方案 B）。
 *
 * 把「针对当前作品的二次处理」从文生图主表单里彻底抽离：这里的提示词、预设、
 * 强度、蒙版与底图都只属于工具自己，**不回写左栏表单**，所以左栏永远能做纯文生图。
 * 纯逻辑（选模 / 强度档位 / 请求体 / 前置校验 / 扩图版面）在
 * `src/logic/imageTool.js` 与 `src/logic/outpaint.js`，画布交互在
 * `src/studio/stage/MaskEditor.jsx` / `OutpaintEditor.jsx`，这里只做状态编排与提交。
 *
 * 关键行为（Lead 决策 D2 / D4 / D5）：
 *  - 底图在打开工具时绑定，不随胶片条预览切换；
 *  - 工具提示词默认空，提交时回退目标作品原提示词；
 *  - 提交失败保留底图 / 提示词 / 蒙版（收起编辑态，dock 可「继续编辑」）；
 *  - 提交成功清空草稿并回调 `onSubmitted(job, meta)`，`pendingTool` 留给阶段十三的幽灵节点。
 *
 * 阶段十五 Phase B：高清放大是唯一的 `instant` 工具——`openTool()` 不进入编辑态，直接组装
 * `buildUpscaleToolBody()` 提交；扩图是画布工具——编辑器导出画布后写入 `draft.canvas`
 * （大 base64 只留在内存草稿里，不进 `workDrafts`），`submit()` 按三种 builder 分派。
 *
 * 阶段十三（D6）：在既有单草稿状态机旁边加一张按作品路径缓存的 `workDrafts` 表
 * （会话内内存、LRU 上限 8，含蒙版 / 扩图参数的草稿也算一条）。打开工具时优先恢复该作品的草稿，
 * 提交成功后清掉对应条目。既有 `draft` 字段语义与既有返回项全部保持不变。
 */

import React from 'react'

import { LIMITS, OUTPAINT_ENGINE, UPSCALE } from '../../../shared/contract.js'
import { negativePromptActive } from '../../../shared/models-guide.js'
import { normalizeLoraSpec, styleLoraCompatibility } from '../../../shared/game-styles.js'
import { isHardIncompatibleStyleLora } from '../../logic/formReconcile.js'
import { activeQualityModeOf, effectivePresetForVariant, modeSwitchPatch, variantRequestOf } from '../../../shared/variants.js'

import { useSubmitGenerateMutation } from '../../query/useWorkshopMutations.ts'
import { useSaveLocalUpscaleMutation } from '../../query/useLocalUpscaleMutations.ts'
import { normalizeError } from '../../query/errors.ts'
import { formatDuration, formatText, positiveSize } from '../../logic/format.js'
import { isBareImportOf, presetLabelOf } from '../../logic/generate.js'
import { hintOf, presetAvailableForProvider } from '../../logic/preset.js'
import { referenceUrlOf } from '../../logic/reference.js'
import {
  buildImageToolBody,
  buildOutpaintToolBody,
  buildUpscaleToolBody,
  imageToolBlockedKeyOf,
  imageToolOf,
  imageToolParametersOf,
  normalizeOutpaintCanvas,
  toolPresetOf,
  toolStrengthDefaultOf,
  toolStrengthMaxOf,
  workKeyOf,
} from '../../logic/imageTool.js'
import {
  DRAFT_LRU_LIMIT,
  draftKeyOf,
  lruDrafts,
  workDraftSummary as draftSummaryOf,
} from '../../logic/lineage.js'
import {
  base64BytesOf,
  clampMaskStrength,
  maskDigestOf,
  maskExportVerdict,
  normalizeMaskData,
} from '../../logic/mask.js'
import { OUTPAINT_EXPAND_ID, outpaintAnchorOf, outpaintRatioIdOf } from '../../logic/outpaint.js'
import { runLocalUpscale as runLocalUpscaleEngine } from '../../logic/localUpscale.js'
import { runConditionsOf } from '../../logic/runConditions.js'
import { controlFingerprintOf, controlStateOf, imageToolControlAvailable, imageToolControlEnd, supportsControlNetOf } from '../../logic/control.js'
import { useControlNetEditQuery } from '../../query/useControlNetQueries.ts'

function epDisplayLabel(ep) {
  if (ep === 'webgpu') return 'WebGPU'
  if (ep === 'wasm') return 'CPU'
  return ''
}

/** 将本机放大阶段信息格式化为舞台状态条与任务队列共用的可读文案（含引擎与剩余时间）。 */
export function formatLocalUpscaleStage(t, info) {
  if (!info || typeof info !== 'object') return ''
  const stage = String(info.stage || 'preparing')
  if (stage === 'queued') return t('studio.progress.queued')
  if (stage === 'downloading') {
    const pct = Math.max(0, Math.min(100, Math.round((Number(info.downloadedBytes) / Math.max(1, Number(info.totalBytes))) * 100)))
    return formatText(t('studio.imageTool.localUpscaleDownloading'), { pct })
  }
  if (stage === 'loading') return t('studio.imageTool.localUpscaleLoading')
  if (stage === 'tiles' || stage === 'inferring') {
    const total = Number(info.total) || 0
    if (total <= 0) return t('studio.imageTool.localUpscaleLoading')
    const done = Number(info.done) || 0
    const ep = epDisplayLabel(info.ep)
    const base = ep
      ? formatText(t('studio.imageTool.localUpscaleTilesDetail'), { ep, done, total })
      : formatText(t('studio.imageTool.localUpscaleTiles'), { done, total })
    const etaMs = Number(info.etaMs)
    if (Number.isFinite(etaMs) && etaMs >= 1000) {
      const eta = formatText(t('studio.imageTool.localUpscaleEta'), { time: formatDuration(t, etaMs) })
      return `${base} · ${eta}`
    }
    return base
  }
  if (stage === 'encoding' || stage === 'saving') return t('studio.imageTool.localUpscaleSaving')
  return t('studio.imageTool.localUpscalePreparing')
}

/** 将底层 WebGPU / ONNX / 网络异常归一为可读提示，避免直接暴露英文堆栈。 */
function friendlyLocalUpscaleError(t, error) {
  const raw = String(error?.message ?? error ?? '').trim()
  if (!raw) return t('studio.imageTool.localUpscaleFailedGeneric')
  if (/[\u4e00-\u9fff]/.test(raw)) return raw
  if (/webgpu|adapter|gpu|device lost/i.test(raw)) {
    return '本机 WebGPU 图形设备不可用或已重置，请重试或切换远端 GPU'
  }
  if (/out of memory|oom|allocation/i.test(raw)) {
    return '本机显存/内存不足，请关闭部分页面后重试或切换远端 GPU'
  }
  if (/network|fetch|timeout|abort/i.test(raw)) {
    return '本机模型下载或通信中断，请检查网络后重试'
  }
  return t('studio.imageTool.localUpscaleFailedGeneric')
}

/** 扩图草稿的默认比例与锚点：默认「四边扩 20%」、内容居中。 */
function defaultOutpaint() {
  return { ratioId: OUTPAINT_EXPAND_ID, anchor: { x: 0.5, y: 0.5 } }
}

/** 空草稿：工具未打开、或提交成功后回到这个状态。 */
function emptyDraft() {
  return {
    toolId: '',
    target: null,
    prompt: '',
    strength: LIMITS.strength.default,
    strengthAuto: true,
    presetId: '',
    variantId: '', styleLora: null, steps: null, cfg: null,
    count: 1,
    seed: '',
    negativePrompt: '',
    negativePromptEdited: false,
    control: null,
    mask: null,
    // 扩图草稿：只存小对象（比例 + 锚点）；运行时导出的画布 base64 另存 `canvas`，
    // 不进 workDrafts（避免几 MB 的快照进入 LRU 表），重开时由编辑器重新导出。
    outpaint: defaultOutpaint(),
    canvas: null,
    photoRetouch: null,
  }
}

const TOOL_PARAMETER_FIELDS = ['variantId', 'styleLora', 'steps', 'cfg', 'count', 'seed', 'negativePrompt', 'negativePromptEdited', 'control']

/**
 * 条目 / 图片 → 底图绑定对象。
 *
 * 兼容两种入参：胶卷与画廊条目 `{ image, item }`，以及裸 image 对象。
 * 提示词优先取作品自身的（真实 Host 的历史条目只保证 `item.prompt`），
 * 没有则空串；缩略图缺失时按 `/api/file?path=` 的同口径补出来。
 */
function targetOf(entry) {
  const holder = entry && typeof entry === 'object' ? entry : null
  if (!holder) return null
  const image = holder.image && typeof holder.image === 'object' ? holder.image : holder
  if (image.mediaType === 'mesh3d') return null
  const path = typeof image.path === 'string' ? image.path.trim() : ''
  if (!path) return null
  const item = holder.item && typeof holder.item === 'object' ? holder.item : null
  const params = item && item.params && typeof item.params === 'object' ? item.params : null
  const ownPrompt = item && typeof item.prompt === 'string' ? item.prompt.trim() : ''
  const paramsPrompt = params && typeof params.prompt === 'string' ? params.prompt.trim() : ''
  // 裸本地导入图（无 PNG tEXt 元数据）把文件名留在 params.prompt 只作标题展示，不能拿来当扩散提示词。
  const rawPrompt = isBareImportOf({ image, item }) ? '' : (ownPrompt || paramsPrompt)
  const prompt = rawPrompt.slice(0, LIMITS.prompt.maxChars)
  return {
    path,
    url: typeof image.url === 'string' && image.url ? image.url : referenceUrlOf(path),
    width: positiveSize(image.width),
    height: positiveSize(image.height),
    item,
    prompt,
  }
}

/** 工具当前可选的预设：只保留支持该工具能力的模型（inpaintOnly 不进整图重绘）。 */
function presetsForTool(list, tool) {
  if (!tool || !tool.capability) return []
  if (tool.id === 'outpaint') {
    const modern = list.find((item) => item.id === OUTPAINT_ENGINE.presetId)
    const native = list.filter((item) => item.supportsOutpaint === true)
    const combined = [...(modern ? [modern] : []), ...native]
    const unique = combined.filter((item, index) => combined.findIndex((entry) => entry.id === item.id) === index)
    return unique.length > 0 ? unique : list.filter((item) => item.supportsInpaint === true)
  }
  if (tool.id === 'inpaint') {
    return list.filter((item) => item.supportsInpaint === true)
  }
  if (tool.id === 'img2img') {
    return list.filter((item) => item.supportsImg2Img === true && item.inpaintOnly !== true)
  }
  return []
}

function initialBaselinesOf(initialWorkDrafts) {
  const restored = {}
  if (initialWorkDrafts && typeof initialWorkDrafts === 'object') {
    for (const [key, entry] of Object.entries(initialWorkDrafts)) {
      if (entry && entry.baseline && typeof entry.baseline === 'object') restored[key] = entry.baseline
    }
  }
  return restored
}

/**
 * 图片工具状态域。
 *
 * @param {{
 *   t: (key: string, vars?: Record<string, unknown>) => string,
 *   alive: <T>(promise: Promise<T>) => Promise<T|null>,
 *   ui: object,
 *   presets: Array<object>,
 *   defaultPreset?: string,
 *   provider?: string,
 *   waitForProvider?: Function,
 *   getRunContext?: () => { localGpu?: object|null },
 *   onBlocked?: Function,
 *   imageApi?: object|null,
 *   onSubmitted?: Function,
 *   onLocalUpscaled?: Function,
 *   onLocalUpscaleQueued?: Function,
 *   currentPresetId?: string,
 *   currentForm?: object|null,
 *   initialWorkDrafts?: object,
 *   shouldUseLocalUpscale?: Function,
 *   runLocalUpscale?: Function,
 *   saveLocalUpscale?: Function,
 * }} input
 */
export function useImageTool({
  t,
  alive,
  ui,
  presets,
  defaultPreset,
  provider,
  waitForProvider,
  getRunContext,
  onBlocked,
  imageApi = null,
  onSubmitted,
  onLocalUpscaled,
  onLocalUpscaleQueued,
  currentPresetId,
  currentForm = null,
  initialWorkDrafts,
  shouldUseLocalUpscale,
  runLocalUpscale: runLocalUpscaleImpl,
  saveLocalUpscale: saveLocalUpscaleImpl,
}) {
  const submitGenerateMutation = useSubmitGenerateMutation()
  const saveLocalUpscaleMutation = useSaveLocalUpscaleMutation()
  const runContextRef = React.useRef({ waitForProvider, getRunContext, onBlocked })
  runContextRef.current = { waitForProvider, getRunContext, onBlocked }
  const rawList = Array.isArray(presets) ? presets.filter((item) => item && item.id) : []
  const localGpu = getRunContext?.()?.localGpu
  const allowedPreset = (item, source) => presetAvailableForProvider(item, source)
    || (source === 'local-gpu' && runConditionsOf({ provider: source, preset: item, localGpu, operation: 'start' }).supported)
  const list = provider ? rawList.filter(item => allowedPreset(item, provider)) : rawList
  const configuredCloudSet = React.useMemo(() => {
    if (!imageApi || !Array.isArray(imageApi.apiKeysConfigured)) return null
    return new Set(imageApi.apiKeysConfigured)
  }, [imageApi])
  const isCloudKeyMissing = (item) => {
    const vendor = item?.cloud?.vendor
    return Boolean(vendor && configuredCloudSet && !configuredCloudSet.has(vendor))
  }
  const [draft, setDraft] = React.useState(() => emptyDraft())
  const [editorOpen, setEditorOpen] = React.useState(false)
  const [submitting, setSubmitting] = React.useState(false)
  const [controlProcessing, setControlProcessing] = React.useState(false)
  const controlProcessingRef = React.useRef(false)
  // 本机放大任务队列：与顶栏任务队列共用同一套 job 形状，支持串行排队、实时进度/ETA、取消与完成回看。
  const [localUpscale, setLocalUpscale] = React.useState(null)
  const [localUpscaleJobs, setLocalUpscaleJobs] = React.useState([])
  const localUpscaleAbortRef = React.useRef(null)
  const localUpscaleQueueRef = React.useRef([])
  const localUpscaleActiveIdRef = React.useRef('')
  const localUpscaleRunningRef = React.useRef(false)
  const localUpscaleSeqRef = React.useRef(0)
  // 成功提交过的任务信息：失败重试恢复 / 阶段十三的幽灵节点从这里取底图与请求体。
  const [pendingTool, setPendingTool] = React.useState(null)
  // 事件回调里要读最新草稿（不依赖渲染闭包），风格与 useStudioForm 的 formRef 一致。
  const draftRef = React.useRef(draft)
  draftRef.current = draft
  // 提交中的同步闸门：连续点击时 useState 的闭包可能还没刷新，用 ref 立即生效。
  const inFlightRef = React.useRef(false)

  React.useEffect(() => () => {
    try {
      localUpscaleAbortRef.current?.abort()
    } catch {}
  }, [])

  // ── 阶段十三：按作品路径缓存的未提交编辑草稿（LRU 上限 8）──────────────────
  //
  // 只做旁路存储：`draft` 仍是唯一的活动草稿来源，Stage / dock 读到的字段完全不变。
  // 每次草稿变化（每次 setDraft 都会产生新对象）同步写入映射；草稿没有实际改动时移除。
  const [workDrafts, setWorkDrafts] = React.useState(() => (
    initialWorkDrafts && typeof initialWorkDrafts === 'object' ? lruDrafts(initialWorkDrafts, DRAFT_LRU_LIMIT) : {}
  ))
  // 每个作品「干净基线」的 { presetId, strength }：判断参数是否被用户改过，
  // 恢复草稿时沿用原基线，避免一打开就亮圆点。
  const baselinesRef = React.useRef(null)
  if (baselinesRef.current === null) baselinesRef.current = initialBaselinesOf(initialWorkDrafts)

  const removeWorkDraft = (key) => {
    const path = draftKeyOf(key)
    if (!path) return
    delete baselinesRef.current[path]
    setWorkDrafts((prev) => {
      if (!prev[path]) return prev
      const next = { ...prev }
      delete next[path]
      return next
    })
  }

  React.useEffect(() => {
    const key = draftKeyOf(draft.target)
    if (!key) return
    const baseline = baselinesRef.current[key] || {}
    const out = draft.outpaint || defaultOutpaint()
    const baseAnchor = baseline.anchor || defaultOutpaint().anchor
    // 扩图没有蒙版，改动项归到 params：比例 / 锚点变化也要让作品条亮圆点。
    const outpaintChanged = draft.toolId === 'outpaint' && (
      out.ratioId !== (baseline.ratioId || OUTPAINT_EXPAND_ID)
      || out.anchor.x !== baseAnchor.x
      || out.anchor.y !== baseAnchor.y
    )
    const changed = {
      mask: Boolean(draft.mask),
      prompt: draft.prompt.trim() !== '',
      params: draft.presetId !== baseline.presetId || draft.strength !== baseline.strength || outpaintChanged
        || TOOL_PARAMETER_FIELDS.some((field) => (
          JSON.stringify(draft[field]) !== JSON.stringify(baseline[field] ?? emptyDraft()[field])
        )),
    }
    const active = changed.mask || changed.prompt || changed.params
    setWorkDrafts((prev) => {
      if (!active) {
        if (!prev[key]) return prev
        const next = { ...prev }
        delete next[key]
        return next
      }
      return lruDrafts({
        ...prev,
        [key]: {
          tool: draft.toolId,
          prompt: draft.prompt,
          strength: draft.strength,
          strengthAuto: draft.strengthAuto,
          presetId: draft.presetId,
          variantId: draft.variantId, styleLora: draft.styleLora, steps: draft.steps, cfg: draft.cfg,
          count: draft.count, seed: draft.seed,
          negativePrompt: draft.negativePrompt, negativePromptEdited: draft.negativePromptEdited,
          control: draft.control,
          mask: draft.mask,
          outpaint: out,
          changed,
          baseline,
          lastTouchedAt: Date.now(),
        },
      }, DRAFT_LRU_LIMIT)
    })
    // draft 是唯一依赖：setWorkDrafts 不会反过来改 draft，不会形成循环。
  }, [draft])

  const activeTool = imageToolOf(draft.toolId)
  const preset = list.find((item) => item.id === draft.presetId) || null
  const effectivePreset = effectivePresetForVariant(preset, draft.variantId, provider)
  const parameters = imageToolParametersOf(effectivePreset, draft)
  const negativeActive = negativePromptActive(effectivePreset, parameters.cfg)
  const toolPresets = presetsForTool(list, activeTool)
  const outpaint = draft.outpaint || defaultOutpaint()
  const loraConflict = Boolean(draft.styleLora && activeTool?.id !== 'outpaint' && !styleLoraCompatibility(draft.styleLora, preset, provider, activeQualityModeOf(preset, draft.variantId)).ok)
  // 扩图必然带蒙版（新增区域），画布还没导出时也按「有蒙版」钳制强度上限，
  // 否则默认 1.0 会被暂时压到 img2img 的通用上限 0.9。
  const hasMask = Boolean(draft.mask) || Boolean(activeTool && activeTool.id === 'outpaint')
  // 强度读数按「本次是否带蒙版」钳制：清空蒙版后上限回落到通用 max。
  const strength = clampMaskStrength(draft.strength, hasMask)
  const strengthMax = toolStrengthMaxOf(draft.toolId, hasMask)
  const controlEdit = { variantId: draft.variantId || '', width: draft.target?.width || 1024, height: draft.target?.height || 1024 }
  const localControlQuery = useControlNetEditQuery(preset?.id || '', controlEdit,
    provider === 'local-gpu' && editorOpen && activeTool?.id === 'img2img' && supportsControlNetOf(effectivePreset))
  const controlAvailable = imageToolControlAvailable({ toolId: activeTool?.id, preset: effectivePreset,
    provider, session: getRunContext?.()?.session, localReadiness: localControlQuery.data })
  const controlBlockedKey = draft.control
    ? !controlAvailable ? 'studio.imageTool.controlBackendMissing'
      : draft.mask || (Array.isArray(effectivePreset?.controlNetModes) && !effectivePreset.controlNetModes.includes(draft.control.mode))
        ? 'studio.imageTool.controlBackendMissing'
      : provider === 'local-gpu' && localControlQuery.data?.runnable !== true
        ? localControlQuery.data?.blockedKey || 'studio.imageTool.controlChecking' : ''
    : ''
  const coverage = activeTool && activeTool.id === 'outpaint'
    ? (draft.canvas ? draft.canvas.coverage : 0)
    : (draft.mask ? draft.mask.coverage : 0)
  const blockedKey = controlBlockedKey || imageToolBlockedKeyOf({
    tool: draft.toolId,
    target: draft.target,
    targetPath: draft.target ? draft.target.path : '',
    preset,
    prompt: draft.prompt,
    photoRetouch: draft.photoRetouch,
    setPhotoRetouch,
    targetPrompt: draft.target ? draft.target.prompt : '',
    mask: draft.mask,
    canvas: draft.canvas,
  })
  const canSubmit = Boolean(activeTool && activeTool.ready && draft.target) && blockedKey === '' && !submitting && !loraConflict && !controlProcessing

  function setPrompt(value) {
    const text = String(value ?? '').slice(0, LIMITS.prompt.maxChars)
    setDraft((prev) => (prev.prompt === text ? prev : { ...prev, prompt: text }))
  }

  function setPhotoRetouch(source) {
    const item = source && typeof source === 'object' ? source : null
    if (!item) return false
    setDraft((prev) => ({
      ...prev,
      photoRetouch: {
        id: typeof item.id === 'string' ? item.id : '',
        title: typeof item.title === 'string' ? item.title : '',
        category: typeof item.category === 'string' ? item.category : '',
      },
    }))
    return true
  }

  /**
   * 打开工具。
   *
   * - 高清放大是零参数即时工具：绑定底图后**不进入编辑态**，直接组装请求体提交；
   * - 扩图与局部重绘进入画布编辑态，扩图额外恢复比例 / 锚点草稿（画布由编辑器重新导出）；
   * - 自动选模：恢复草稿时沿用原预设，否则优先沿用当前预设（工具草稿 → 左栏当前预设 →
   *   宿主默认预设），不支持时切到工具兜底预设并 toast 说明，**不改左栏表单**；
   * - 同一作品同一工具再次打开时恢复草稿；换作品 / 换工具重置草稿。
   *
   * @param {'inpaint'|'img2img'|'upscale'|'outpaint'|object|string} kind 工具 id（也接受描述符）
   * @param {object|null} entry 胶卷 / 作品库条目 `{ image, item }` 或裸 image
   * @param {{ presetId?: string }} [options] 左栏单图入口显式沿用当前模型；常规打开仍优先恢复作品草稿。
   * @returns {boolean|Promise<boolean>} 是否成功打开 / 提交（即时工具返回提交结果）
   */
  function openTool(kind, entry, options = {}) {
    if (inFlightRef.current) return false
    const tool = imageToolOf(typeof kind === 'string' ? kind : kind && kind.id)
    if (!tool) return false
    if (!tool.ready) {
      const key = tool.plannedKey || 'studio.imageTool.planned'
      ui.showToast(formatText(t(key), { tool: t(tool.labelKey) }))
      return false
    }
    const target = targetOf(entry)
    if (!target) {
      ui.showToast(t('studio.imageTool.blockedTarget'))
      return false
    }
    // 即时工具：不进入编辑态，点击即提交（重复点击由 inFlightRef 拦截）。
    if (tool.form === 'instant') return sendInstant(tool, target)

    const previous = draftRef.current
    const workKey = draftKeyOf(target)
    // 阶段十三：同一作品优先恢复 workDrafts 里的草稿（关闭编辑态 / 切到别的作品再回来都不丢）。
    const saved = workKey ? workDrafts[workKey] : null
    const restored = saved && saved.tool === tool.id ? saved : null
    const sameWork = Boolean(previous.target && workKeyOf(previous.target) === workKeyOf(target))
    const sameTool = !restored && sameWork && previous.toolId === tool.id
    // 单图入口显式沿用左栏预设；常规重开优先恢复草稿中的工具预设。
    const savedPreset = restored ? list.find((item) => item.id === restored.presetId) || null : null
    const restoredPreset = savedPreset || (sameTool ? list.find((item) => item.id === previous.presetId) || null : null)
    const requestedPresetId = typeof options.presetId === 'string' ? options.presetId : ''
    const choice = requestedPresetId
      ? toolPresetOf(list, requestedPresetId, tool.id)
      : restoredPreset
      ? { preset: restoredPreset, switched: false, fallback: false }
      : toolPresetOf(list, currentPresetId || defaultPreset, tool.id)
    if (!choice.preset || (requestedPresetId && choice.preset.id !== requestedPresetId)) {
      ui.showToast(t('studio.imageTool.blockedNoPreset'))
      return false
    }
    const nextPreset = choice.preset
    if (isCloudKeyMissing(nextPreset)) {
      const vendor = nextPreset.cloud.vendor
      ui.showToast(formatText(t('studio.preset.needVendorKey'), {
        model: presetLabelOf(nextPreset),
        vendor: t(`studio.settings.cloudApi.vendorName.${vendor}`),
      }))
      return false
    }
    const prompt = restored ? restored.prompt : (sameTool ? previous.prompt : '')
    const restoredMask = restored ? restored.mask : null
    const sameMask = sameTool ? previous.mask : null
    // 扩图始终带蒙版：强度按带蒙版上限（1.0）归一，不能被暂时压成通用 max。
    const maskClamp = tool.id === 'outpaint' ? true : Boolean(restoredMask || sameMask)
    const strength = restored
      ? clampMaskStrength(restored.strength, maskClamp)
      : (sameTool ? clampMaskStrength(previous.strength, maskClamp) : toolStrengthDefaultOf(tool.id, nextPreset))
    const strengthAuto = restored ? restored.strengthAuto !== false : (sameTool ? previous.strengthAuto : true)
    const mask = tool.id === 'outpaint' ? null : (restored ? restoredMask : sameMask)
    // 扩图草稿：恢复已保存的比例 / 锚点；同一工具重开时沿用内存里的画布，等编辑器按最新参数重导。
    const nextOutpaint = restored && restored.outpaint && typeof restored.outpaint === 'object'
      ? { ratioId: outpaintRatioIdOf(restored.outpaint.ratioId), anchor: outpaintAnchorOf(restored.outpaint.anchor) }
      : (sameTool && previous.outpaint ? previous.outpaint : defaultOutpaint())
    const canvas = tool.id === 'outpaint' && sameTool ? previous.canvas : null
    const original = target.item?.params || {}
    const originalLora = original.styleLora ?? original.lora
    const inherited = restored || (sameTool ? previous : { ...(currentForm || {}), ...original,
      ...(target.item?.presetId ? { presetId: target.item.presetId } : {}),
      ...(Object.hasOwn(original, 'styleLora') || Object.hasOwn(original, 'lora') ? { styleLora: originalLora ?? null } : {}) }) || {}
    const sameBase = (inherited.presetId || currentPresetId) === nextPreset.id
    const outpaintPatch = tool.id === 'outpaint' && nextPreset.id === OUTPAINT_ENGINE.presetId
      ? modeSwitchPatch(nextPreset, 'fast', inherited, provider)
      : {}
    const nextVariantId = sameBase ? inherited.variantId || '' : variantRequestOf(nextPreset, '')
    const inheritedLora =
      tool.id === 'outpaint' || !inherited.styleLora
        ? null
        : isHardIncompatibleStyleLora(inherited.styleLora, nextPreset, provider, nextVariantId)
          ? null
          : inherited.styleLora
    const samplingPreset = effectivePresetForVariant(nextPreset, nextVariantId, provider)
    const keepSampling = sameBase || Boolean(requestedPresetId && (restored || sameTool))
    const sampling = imageToolParametersOf(samplingPreset, {
      steps: keepSampling ? inherited.steps : null,
      cfg: keepSampling ? inherited.cfg : null,
      // 新操作默认单张与随机种子；只有工具草稿恢复时继承这两项。
      count: restored || sameTool ? inherited.count : 1,
      seed: restored || sameTool ? inherited.seed : '',
    })
    const rawOriginalNegative = typeof original.negativePrompt === 'string'
      ? original.negativePrompt.trim()
      : ''
    const defaultNegative = hintOf(samplingPreset).trim()
    const negativePromptEdited = restored || sameTool
      ? inherited.negativePromptEdited === true
      : Boolean(sameBase && rawOriginalNegative && rawOriginalNegative !== defaultNegative)
    const nextDraft = {
      ...emptyDraft(),
      toolId: tool.id,
      target,
      // 同一作品同一工具：恢复未提交的提示词 / 蒙版 / 强度（修复中断后可继续编辑）。
      prompt,
      strength,
      strengthAuto,
      presetId: nextPreset.id,
      variantId: nextVariantId,
      styleLora: inheritedLora,
      ...sampling,
      seed: sampling.seed === '' ? '' : String(sampling.seed),
      negativePrompt: negativePromptEdited
        ? String(inherited.negativePrompt ?? '').slice(0, LIMITS.negativePrompt.maxChars)
        : '',
      negativePromptEdited,
      // Only tool drafts restore this condition. The left creation form never
      // contributes its independent control slot to an image edit.
      control: tool.id === 'img2img' ? controlStateOf(restored?.control || (sameTool ? previous.control : null)) : null,
      ...outpaintPatch,
      mask,
      outpaint: nextOutpaint,
      canvas,
    }
    setDraft(nextDraft)
    // 干净基线只在第一次打开该作品时记：恢复草稿时沿用原基线，圆点状态不会因重开而丢失。
    if (workKey && !baselinesRef.current[workKey]) {
      baselinesRef.current[workKey] = {
        presetId: nextPreset.id,
        strength,
        ratioId: nextOutpaint.ratioId,
        anchor: nextOutpaint.anchor,
        ...Object.fromEntries(TOOL_PARAMETER_FIELDS
          .map((field) => [field, nextDraft[field]])),
      }
    }
    setEditorOpen(true)
    // 只有「这次打开自动换模」才提示；恢复已有草稿不重复打扰。
    if (!restored && !sameTool && (choice.switched || choice.fallback)) {
      ui.showToast(formatText(t('studio.imageTool.autoPreset'), { preset: presetLabelOf(nextPreset) }))
    }
    return true
  }

  /**
   * 即时工具（高清放大）的提交：不进入编辑态、不写 workDrafts。
   *
   * 成功提示 `studio.imageTool.upscaleSubmitted`；`pendingTool` 与普通工具同形，
   * 幽灵节点 / 助手镜像据此显示。源图长边超限由前置校验拦下并给出明确提示。
   *
   * @returns {Promise<boolean>} 是否提交成功
   */
  async function sendInstant(tool, target) {
    if (inFlightRef.current) return false
    inFlightRef.current = true
    setSubmitting(true)
    try {
      const targetProvider = typeof runContextRef.current.waitForProvider === 'function'
        ? await runContextRef.current.waitForProvider() : provider
      if (!targetProvider && typeof runContextRef.current.waitForProvider === 'function') return false
      return await sendInstantPrepared(tool, target, targetProvider)
    } finally { inFlightRef.current = false; setSubmitting(false) }
  }

  async function sendInstantPrepared(tool, target, targetProvider) {
    const blocked = imageToolBlockedKeyOf({
      tool: tool.id,
      target,
      targetPath: target.path,
      targetPrompt: target.prompt,
      targetWidth: target.width,
      targetHeight: target.height,
    })
    if (blocked) {
      if (blocked === 'studio.imageTool.upscaleTooLarge' && target.width && target.height) {
        ui.showToast(formatText(t('studio.imageTool.upscaleTooLargeDetail'), {
          width: target.width,
          height: target.height,
          max: UPSCALE.maxInputEdge,
        }))
      } else {
        ui.showToast(t(blocked))
      }
      return false
    }
    const body = buildUpscaleToolBody({ target, targetPrompt: target.prompt })
    if (!body) {
      ui.showToast(t('studio.imageTool.blockedTarget'))
      return false
    }
    const preferLocal = typeof shouldUseLocalUpscale === 'function'
      ? shouldUseLocalUpscale(targetProvider) === true
      : ['local-gpu', 'cloud-api'].includes(targetProvider)
    if (preferLocal) {
      // 立即释放提交闸门，允许用户继续为其它作品排队本机放大。
      inFlightRef.current = false
      setSubmitting(false)
      return sendLocalUpscale(tool, target)
    }
    inFlightRef.current = true
    setSubmitting(true)
    ui.setError(null)
    try {
      let data
      try {
        data = await submitGenerateMutation.mutateAsync({
          ...body,
          ...(targetProvider ? { provider: targetProvider } : {}),
        })
      } catch (error) {
        const failure = normalizeError(error)
        ui.fail(failure.code, failure.message)
        return false
      }
      {
        setPendingTool({
          jobId: data.id,
          target,
          body,
          parentPath: target.path,
          rootImage: (target.item && target.item.rootImage) || target.path,
          sourceMode: tool.id,
        })
        ui.showToast(t('studio.imageTool.upscaleSubmitted'))
        if (typeof onSubmitted === 'function') {
          onSubmitted(data, { tool: tool.id, target, body })
        }
        return true
      }
    } finally {
      inFlightRef.current = false
      setSubmitting(false)
    }
  }

  function patchLocalUpscaleJob(jobId, updater) {
    setLocalUpscaleJobs((previous) => previous.map((item) => {
      if (item.id !== jobId) return item
      return typeof updater === 'function' ? updater(item) : { ...item, ...updater }
    }))
  }

  function removeLocalUpscaleJob(jobId) {
    setLocalUpscaleJobs((previous) => previous.filter((item) => item.id !== jobId))
  }

  function dismissLocalUpscaleJob(jobId) {
    const id = typeof jobId === 'string' ? jobId.trim() : ''
    if (!id) return false
    let removed = false
    setLocalUpscaleJobs((previous) => {
      const next = previous.filter((item) => {
        const drop = item.id === id && (item.status === 'done' || item.status === 'failed')
        if (drop) removed = true
        return !drop
      })
      return next
    })
    return removed
  }

  function clearFinishedLocalUpscaleJobs() {
    let removed = 0
    setLocalUpscaleJobs((previous) => previous.filter((item) => {
      const drop = item.status === 'done' || item.status === 'failed'
      if (drop) removed += 1
      return !drop
    }))
    return removed
  }

  async function runOneLocalUpscale(entry) {
    const { id, tool, target, runner, saver } = entry
    const controller = new AbortController()
    localUpscaleAbortRef.current = controller
    localUpscaleActiveIdRef.current = id
    const startedAt = new Date().toISOString()
    const startedMs = Date.now()
    let warnedSlowWasm = false

    const initialStage = { stage: 'preparing', pct: 0, targetPath: target.path, jobId: id }
    setLocalUpscale(initialStage)
    patchLocalUpscaleJob(id, {
      status: 'running',
      stageCode: 'running',
      stageLabel: formatLocalUpscaleStage(t, initialStage),
      startedAt,
    })

    try {
      const upscaled = await runner({
        sourceUrl: target.url,
        signal: controller.signal,
        onStage: (info) => {
          if (!info || typeof info !== 'object') return
          if (info.slowWasm && !warnedSlowWasm) {
            warnedSlowWasm = true
            ui.showToast(t('studio.imageTool.localUpscaleSlowWasm'))
          }
          const nextInfo = { ...info, targetPath: target.path, jobId: id }
          setLocalUpscale((previous) => ({ ...(previous || {}), ...nextInfo }))
          const done = Number(info.done)
          const total = Number(info.total)
          patchLocalUpscaleJob(id, (prev) => ({
            ...prev,
            stageCode: 'running',
            stageLabel: formatLocalUpscaleStage(t, { ...(prev.progress || {}), ...nextInfo }),
            progress: {
              ...(prev.progress || {}),
              ...(Number.isFinite(done) && Number.isFinite(total) && total > 0 ? { step: done, steps: total } : {}),
              ...(Number.isFinite(Number(info.pct)) ? { pct: Number(info.pct) } : {}),
              ...(info.ep ? { ep: info.ep } : {}),
              ...(Number.isFinite(Number(info.etaMs)) ? { etaMs: Number(info.etaMs) } : {}),
              ...(typeof info.slowWasm === 'boolean' ? { slowWasm: info.slowWasm } : {}),
            },
          }))
        },
      })
      if (!upscaled?.blob && !upscaled?.data) throw new Error('本机放大没有返回图片')
      const savingInfo = { stage: 'saving', pct: 99, targetPath: target.path, jobId: id }
      setLocalUpscale((previous) => ({ ...(previous || {}), ...savingInfo }))
      patchLocalUpscaleJob(id, {
        stageLabel: formatLocalUpscaleStage(t, savingInfo),
      })
      let result
      try {
        result = await alive(
          Promise.resolve(
            saver({
              blob: upscaled.blob || undefined,
              data: upscaled.data || undefined,
              sourcePath: target.path,
              width: upscaled.width,
              height: upscaled.height,
              prompt: target.prompt,
              model: upscaled.modelId,
              ep: upscaled.ep,
              elapsedMs: upscaled.elapsedMs,
            }),
          ).then((value) => (value && typeof value === 'object' && 'ok' in value
            ? value
            : { ok: true, data: value })),
        )
      } catch (error) {
        const failure = normalizeError(error)
        result = { ok: false, code: failure.code, message: failure.message }
      }
      if (!result) return false
      if (!result.ok || !result.data?.entry?.image) {
        const reason = friendlyLocalUpscaleError(t, { message: result.message || '' })
        patchLocalUpscaleJob(id, {
          status: 'failed',
          stageCode: 'failed',
          finishedAt: new Date().toISOString(),
          seconds: Math.max(0.1, Math.round((Date.now() - startedMs) / 100) / 10),
          error: { code: result.code || 'local_upscale_failed', message: reason },
        })
        ui.showToast(formatText(t('studio.imageTool.localUpscaleFailed'), { reason }))
        return false
      }
      const savedEntry = result.data.entry
      const finishedAt = new Date().toISOString()
      const seconds = Math.max(0.1, Math.round((Date.now() - startedMs) / 100) / 10)
      patchLocalUpscaleJob(id, {
        status: 'done',
        stageCode: 'done',
        stageLabel: '',
        finishedAt,
        seconds,
        output: { images: [savedEntry.image] },
      })
      ui.showToast(t('studio.imageTool.localUpscaleDone'))
      if (typeof onLocalUpscaled === 'function') {
        try {
          onLocalUpscaled(savedEntry, {
            tool: tool.id,
            target,
            jobId: id,
            modelId: upscaled.modelId,
            ep: upscaled.ep,
            tiles: upscaled.tiles,
            elapsedMs: upscaled.elapsedMs,
          })
        } catch {
          // 结果已经落盘，界面回调失败不能反向把成功任务报成失败。
        }
      }
      return true
    } catch (error) {
      if (error?.name === 'AbortError' || controller.signal.aborted) {
        removeLocalUpscaleJob(id)
        ui.showToast(t('studio.imageTool.localUpscaleCancelled'))
      } else {
        const reason = friendlyLocalUpscaleError(t, error)
        patchLocalUpscaleJob(id, {
          status: 'failed',
          stageCode: 'failed',
          finishedAt: new Date().toISOString(),
          seconds: Math.max(0.1, Math.round((Date.now() - startedMs) / 100) / 10),
          error: { code: error?.code || 'local_upscale_failed', message: reason },
        })
        ui.showToast(formatText(t('studio.imageTool.localUpscaleFailed'), { reason }))
      }
      return false
    } finally {
      if (localUpscaleAbortRef.current === controller) localUpscaleAbortRef.current = null
      if (localUpscaleActiveIdRef.current === id) localUpscaleActiveIdRef.current = ''
      setLocalUpscale(null)
    }
  }

  async function drainLocalUpscaleQueue() {
    if (localUpscaleRunningRef.current) return
    localUpscaleRunningRef.current = true
    try {
      while (localUpscaleQueueRef.current.length > 0) {
        const next = localUpscaleQueueRef.current.shift()
        if (!next || next.cancelled) {
          next?.resolve?.(false)
          continue
        }
        const ok = await runOneLocalUpscale(next)
        next.resolve(ok)
      }
    } finally {
      localUpscaleRunningRef.current = false
    }
  }

  /**
   * 本机端侧 2× 放大入队：WebGPU FP16 优先、CPU (WASM) FP32 兜底，固定瓦片 + 重叠融合。
   * 任务进入与顶栏共用的队列列表，支持多图串行排队、实时进度/ETA、取消与完成回看。
   */
  function sendLocalUpscale(tool, target) {
    const runner = typeof runLocalUpscaleImpl === 'function' ? runLocalUpscaleImpl : runLocalUpscaleEngine
    // 引擎在浏览器里跑；落盘走 Query 层的 mutation，实现仍是同一个请求。
    const saver = typeof saveLocalUpscaleImpl === 'function'
      ? saveLocalUpscaleImpl
      : (input) => saveLocalUpscaleMutation.mutateAsync(input)
    localUpscaleSeqRef.current += 1
    const id = `local-upscale-${Date.now().toString(36)}-${localUpscaleSeqRef.current}`
    const createdAt = new Date().toISOString()
    const queuedJob = {
      id,
      localUpscale: true,
      tool: 'upscale',
      presetId: UPSCALE.id,
      provider: 'local',
      status: 'queued',
      stageCode: 'queued',
      stageLabel: t('studio.progress.queued'),
      createdAt,
      startedAt: null,
      finishedAt: null,
      seconds: null,
      parentPath: target.path,
      params: {
        prompt: target.prompt || '',
        width: target.width || null,
        height: target.height || null,
        reference: { sourcePath: target.path, upscale: true },
      },
      progress: null,
      output: null,
      error: null,
    }
    setLocalUpscaleJobs((previous) => [queuedJob, ...previous])
    if (typeof onLocalUpscaleQueued === 'function') {
      try {
        onLocalUpscaleQueued(queuedJob, { tool: tool.id, target })
      } catch {}
    }
    if (localUpscaleRunningRef.current) {
      ui.showToast(t('studio.imageTool.localUpscaleQueued'))
    }
    return new Promise((resolve) => {
      localUpscaleQueueRef.current.push({ id, tool, target, runner, saver, cancelled: false, resolve })
      void drainLocalUpscaleQueue()
    })
  }

  /** 取消本机放大：支持按 jobId 取消指定排队项或当前运行项；省略 jobId 取消当前运行项。 */
  function cancelLocalUpscale(jobId) {
    const targetId = typeof jobId === 'string' && jobId.trim() ? jobId.trim() : localUpscaleActiveIdRef.current
    if (!targetId) return false
    const queuedIndex = localUpscaleQueueRef.current.findIndex((item) => item.id === targetId)
    if (queuedIndex >= 0) {
      const [item] = localUpscaleQueueRef.current.splice(queuedIndex, 1)
      item.cancelled = true
      removeLocalUpscaleJob(targetId)
      item.resolve(false)
      ui.showToast(t('studio.imageTool.localUpscaleCancelled'))
      return true
    }
    if (localUpscaleActiveIdRef.current === targetId) {
      try {
        localUpscaleAbortRef.current?.abort()
      } catch {}
      return true
    }
    return false
  }

  /**
   * 导出 / 调试入口：按工具 id + 条目直接发起即时提交。
   * `openTool` 内部已复用 `sendInstant`，这里只补一层「条目 → 底图」的归一。
   */
  function submitInstant(kind, entry) {
    const tool = imageToolOf(typeof kind === 'string' ? kind : kind && kind.id)
    if (!tool || tool.form !== 'instant' || !tool.ready) return Promise.resolve(false)
    const target = targetOf(entry)
    if (!target) {
      ui.showToast(t('studio.imageTool.blockedTarget'))
      return Promise.resolve(false)
    }
    return sendInstant(tool, target)
  }

  /** 暂存并收起编辑态：草稿保留在内存，dock 显示「继续编辑」。 */
  function closeTool() {
    setEditorOpen(false)
  }

  /** 取消本次编辑：丢弃当前作品的未提交草稿（蒙版 / 修改描述 / 参数），并退出编辑态。 */
  function discardTool() {
    if (inFlightRef.current) return false
    const current = draftRef.current
    const key = draftKeyOf(current.target)
    if (key) removeWorkDraft(key)
    setDraft(emptyDraft())
    setEditorOpen(false)
    return true
  }

  /**
   * 工作区热切换：清空所有按旧工作区作品路径索引的编辑态。
   *
   * 草稿表 / 干净基线 / 活动草稿 / 编辑态 / 待重试任务都指向旧工作区的作品路径，
   * 切换后继续保留会渲染裂图，或让工具提交带出已不存在的底图。
   */
  function resetWorkspace() {
    baselinesRef.current = {}
    setWorkDrafts({})
    setDraft(emptyDraft())
    setEditorOpen(false)
    setPendingTool(null)
  }

  /**
   * 切换工具预设：只影响工具自己的请求；自动档强度跟随新预设的推荐档，
   * 用户手调过的强度保持不动（上限仍按当前是否带蒙版钳制）。
   */
  function selectPreset(next) {
    const tool = imageToolOf(draftRef.current.toolId)
    if (!tool) return false
    const wanted = typeof next === 'string' ? next : next && next.id
    if (!wanted) return false
    const found = presetsForTool(list, tool).find((item) => item.id === wanted) || null
    if (!found) return false
    setDraft((prev) => {
      const withMask = tool.id === 'outpaint' ? true : Boolean(prev.mask)
      const value = prev.strengthAuto
        ? toolStrengthDefaultOf(tool.id, found)
        : clampMaskStrength(prev.strength, withMask)
      const variantId = variantRequestOf(found, '')
      const sampling = imageToolParametersOf(effectivePresetForVariant(found, variantId, provider), prev)
      return { ...prev, presetId: found.id, variantId, steps: sampling.steps, cfg: sampling.cfg, strength: value }
    })
    return true
  }

  /** 参数只写工具草稿；输入中的种子暂不转换，提交边界负责验证。 */
  function setCount(value) {
    setDraft((prev) => ({ ...prev, count: imageToolParametersOf(null, { count: value }).count }))
  }

  function setSeed(value) {
    setDraft((prev) => ({ ...prev, seed: String(value ?? '') }))
  }

  function setNegativePrompt(value) {
    setDraft((prev) => ({ ...prev, negativePrompt: String(value ?? '').slice(0, LIMITS.negativePrompt.maxChars), negativePromptEdited: true }))
  }

  function resetNegativePrompt() {
    setDraft((prev) => ({ ...prev, negativePrompt: '', negativePromptEdited: false }))
  }

  function setSampling(field, value) {
    setDraft((prev) => {
      const base = list.find((item) => item.id === prev.presetId)
      const effective = effectivePresetForVariant(base, prev.variantId, provider)
      return { ...prev, [field]: imageToolParametersOf(effective, { ...prev, [field]: value })[field] }
    })
  }

  function setToolLora(value) {
    if (!normalizeLoraSpec(value).ok) return false
    setDraft((prev) => ({ ...prev, styleLora: value || null }))
    return true
  }

  function setToolControl(value) {
    if (value && !controlAvailable) return false
    const control = value ? controlStateOf(value) : null
    if (value && !control) return false
    if (control && Array.isArray(effectivePreset?.controlNetModes) && !effectivePreset.controlNetModes.includes(control.mode)) return false
    setDraft((prev) => controlFingerprintOf(prev.control) === controlFingerprintOf(control) ? prev : { ...prev, control })
    return true
  }

  function setToolControlProcessing(value) {
    controlProcessingRef.current = value === true
    setControlProcessing(value === true)
  }

  /** 用户拖动强度：立即退出自动档，值按当前上限钳制。 */
  function setStrength(value) {
    setDraft((prev) => {
      const tool = imageToolOf(prev.toolId)
      const withMask = Boolean(tool && tool.form === 'canvas')
        && (tool.id === 'outpaint' || Boolean(prev.mask))
      return { ...prev, strengthAuto: false, strength: clampMaskStrength(value, withMask) }
    })
  }

  /**
   * 写入涂抹蒙版（MaskEditor 导出黑底白字 PNG base64 后调用）。
   *
   * @returns {{ ok: boolean, reason: string }} 失败原因交给画布转成可见提示：
   *   `unsupported` 当前工具不是画布形态 / `no_target` 没有底图 / `empty` 空蒙版 /
   *   `too_large` 超过契约体积 / `invalid` 不是合法 base64。
   */
  function applyMask(input) {
    const tool = imageToolOf(draftRef.current.toolId)
    if (!tool || tool.form !== 'canvas') return { ok: false, reason: 'unsupported' }
    if (!draftRef.current.target) return { ok: false, reason: 'no_target' }
    const candidate = input && typeof input === 'object' ? input : { data: input }
    const verdict = maskExportVerdict(candidate.data, candidate.coverage)
    if (!verdict.ok) return { ok: false, reason: verdict.reason }
    setDraft((prev) => ({
      ...prev,
      mask: {
        data: verdict.data,
        coverage: verdict.coverage,
        digest: maskDigestOf(verdict.data),
      },
    }))
    return { ok: true }
  }

  /** 清空蒙版：底图与提示词保留，本次按整图请求（inpaintOnly 预设会被前置校验拦下）。 */
  function clearMask() {
    setDraft((prev) => (prev.mask ? { ...prev, mask: null } : prev))
    return true
  }

  /**
   * 扩图比例：切换比例后画布尺寸变化，已导出的画布立即作废，
   * 由 `OutpaintEditor` 在下一帧按新比例重新导出。
   */
  function setOutpaintRatio(value) {
    const tool = imageToolOf(draftRef.current.toolId)
    if (!tool || tool.id !== 'outpaint') return false
    const ratioId = outpaintRatioIdOf(value)
    setDraft((prev) => {
      const current = prev.outpaint || defaultOutpaint()
      if (current.ratioId === ratioId) return prev
      return { ...prev, outpaint: { ...current, ratioId }, canvas: null }
    })
    return true
  }

  /** 扩图锚点（0~1 归一）：变化后旧画布作废，等编辑器重新导出。 */
  function setOutpaintAnchor(value) {
    const tool = imageToolOf(draftRef.current.toolId)
    if (!tool || tool.id !== 'outpaint') return false
    const anchor = outpaintAnchorOf(value)
    setDraft((prev) => {
      const current = prev.outpaint || defaultOutpaint()
      if (current.anchor.x === anchor.x && current.anchor.y === anchor.y) return prev
      return { ...prev, outpaint: { ...current, anchor }, canvas: null }
    })
    return true
  }

  /**
   * 写入扩图编辑器导出的画布（扩张后的 image + 白=新增区蒙版）。
   *
   * 体积超限 / 数据非法时返回失败原因而不改草稿：编辑器据此显示可见提示，
   * 不会把一个必被 Host 拒绝的字段发出去。
   *
   * @returns {{ ok: boolean, reason?: string, canvas?: object }}
   *   reason：`unsupported` / `no_target` / `invalid` / `too_large`
   */
  function applyOutpaintCanvas(input) {
    const tool = imageToolOf(draftRef.current.toolId)
    if (!tool || tool.id !== 'outpaint') return { ok: false, reason: 'unsupported' }
    if (!draftRef.current.target) return { ok: false, reason: 'no_target' }
    const candidate = input && typeof input === 'object' ? input : {}
    const canvas = normalizeOutpaintCanvas(candidate)
    if (!canvas) {
      const image = normalizeMaskData(candidate.image)
      const mask = normalizeMaskData(candidate.mask)
      if (!image) return { ok: false, reason: 'invalid' }
      const maxImageBytes = mask ? Number(LIMITS.reference.maxBytes) : Number(LIMITS.referenceImages.maxBytes)
      if (base64BytesOf(image) > maxImageBytes) return { ok: false, reason: 'too_large' }
      if (mask && base64BytesOf(mask) > Number(LIMITS.mask.maxBytes)) return { ok: false, reason: 'too_large' }
      return { ok: false, reason: 'invalid' }
    }
    setDraft((prev) => ({ ...prev, canvas }))
    return { ok: true, canvas }
  }

  /**
   * 清空某个作品的编辑草稿（作品条圆点 / 版本面板行的「清空」按钮调用）。
   *
   * 如果正在编辑的正是该作品，同时清空活动草稿并退出编辑态——否则同步 effect
   * 会在下一次渲染把刚删掉的草稿又写回映射。
   */
  function clearWorkDraft(value) {
    const key = draftKeyOf(value)
    if (!key) return false
    removeWorkDraft(key)
    if (draftKeyOf(draftRef.current.target) === key) {
      setDraft(emptyDraft())
      setEditorOpen(false)
    }
    return true
  }

  /** 单个作品草稿的圆点摘要（改动项 / 覆盖率 / 最近编辑时间）；无草稿返回空摘要。 */
  function workDraftSummary(value) {
    const key = draftKeyOf(value)
    if (!key) return draftSummaryOf(null)
    return draftSummaryOf(workDrafts[key] || null)
  }

  /** 对当前活动草稿做浅合并（恢复草稿 / 调试用）；写入映射交给同步 effect。 */
  function patchDraft(patch) {
    const partial = patch && typeof patch === 'object' ? patch : null
    if (!partial) return false
    setDraft((prev) => ({ ...prev, ...partial }))
    return true
  }

  /**
   * 提交工具任务：按工具 id 分派到对应的请求体构造器，成功后收起编辑态并清空草稿，
   * 失败按 D5 收起编辑态但保留草稿（底图 / 提示词 / 蒙版 / 扩图参数），由 dock 的
   * 「继续编辑」恢复。卸载边界沿用组合层的 `alive()`。
   */
  async function submit() {
    if (inFlightRef.current || controlProcessingRef.current) return false
    const instant = imageToolOf(draftRef.current.toolId)
    if (instant?.form === 'instant') return sendInstant(instant, draftRef.current.target)
    inFlightRef.current = true
    setSubmitting(true)
    try {
      const targetProvider = typeof runContextRef.current.waitForProvider === 'function'
        ? await runContextRef.current.waitForProvider() : provider
      if (!targetProvider && typeof runContextRef.current.waitForProvider === 'function') return false
      const current = draftRef.current
      const targetPreset = rawList.find(item => item.id === current.presetId)
      if (current.control) {
        const supported = imageToolControlAvailable({ toolId: current.toolId, preset: targetPreset, provider: targetProvider,
          session: runContextRef.current.getRunContext?.()?.session, localReadiness: localControlQuery.data })
        let key = supported ? '' : 'studio.imageTool.controlBackendMissing'
        if (supported && targetProvider === 'local-gpu') {
          const fresh = await localControlQuery.refetch()
          if (fresh.isError || fresh.data?.runnable !== true) key = fresh.data?.blockedKey || 'studio.imageTool.controlChecking'
        }
        if (key) { ui.showToast(t(key)); return false }
      }
      const conditions = runConditionsOf({ provider: targetProvider, preset: targetPreset, variantId: current.variantId,
        operation: current.toolId,
        nativeOutpaint: current.toolId === 'outpaint' && targetPreset?.id === OUTPAINT_ENGINE.presetId && !current.canvas?.mask,
        ...runContextRef.current.getRunContext?.() })
      if (!conditions.ok) {
        if (runContextRef.current.onBlocked) runContextRef.current.onBlocked(conditions, targetPreset)
        else ui.showToast(formatText(t(conditions.blockedKey), conditions.blockedParams))
        return false
      }
      return await submitPrepared(targetProvider)
    } finally { inFlightRef.current = false; setSubmitting(false) }
  }

  async function submitPrepared(targetProvider) {
    const current = draftRef.current
    const tool = imageToolOf(current.toolId)
    if (!tool || !tool.ready) return false
    // 即时工具不会进入编辑态；这里仍按同一套入口兜住（例如调试直接调用 submit）。
    if (tool.form === 'instant') return sendInstant(tool, current.target)
    const currentPreset = rawList.find((item) => item.id === current.presetId) || null
    const requestPresets = rawList.filter(item => allowedPreset(item, targetProvider))
    if (tool.id !== 'outpaint' && current.styleLora && !styleLoraCompatibility(current.styleLora, currentPreset, targetProvider, activeQualityModeOf(currentPreset, current.variantId)).ok) {
      ui.showToast(formatText(t('studio.style.crossModelInline'), { model: presetLabelOf(currentPreset) }))
      return false
    }
    const blocked = imageToolBlockedKeyOf({
      tool: tool.id,
      target: current.target,
      targetPath: current.target ? current.target.path : '',
      preset: currentPreset,
      prompt: current.prompt,
      targetPrompt: current.target ? current.target.prompt : '',
      mask: current.mask,
      canvas: current.canvas,
    })
    if (blocked) {
      ui.showToast(t(blocked))
      return false
    }
    const submitPreset = effectivePresetForVariant(currentPreset, current.variantId, targetProvider)
    const negativeActive = negativePromptActive(submitPreset, imageToolParametersOf(submitPreset, current).cfg)
    let body = null
    if (tool.id === 'outpaint') {
      body = buildOutpaintToolBody({
        target: current.target,
        targetPath: current.target.path,
        targetPrompt: current.target.prompt,
        preset: currentPreset,
        presets: requestPresets,
        prompt: current.prompt,
        photoRetouch: current.photoRetouch,
        strength: current.strength,
        canvas: current.canvas,
        variantId: current.variantId,
        negativeActive,
      })
    } else {
      body = buildImageToolBody({
        tool: tool.id,
        targetPath: current.target.path,
        targetPrompt: current.target.prompt,
        target: current.target,
        preset: currentPreset,
        presets: requestPresets,
        prompt: current.prompt,
        photoRetouch: current.photoRetouch,
        strength: current.strength,
        mask: current.mask,
        variantId: current.variantId, styleLora: current.styleLora,
        steps: current.steps, cfg: current.cfg,
        count: current.count, seed: current.seed,
        negativePrompt: current.negativePrompt, negativePromptEdited: current.negativePromptEdited,
        provider: targetProvider,
        control: current.control,
        negativeActive,
      })
    }
    if (!body) {
      ui.showToast(t(tool.id === 'outpaint' ? 'studio.outpaint.blockedCanvas' : 'studio.imageTool.blockedTarget'))
      return false
    }
    inFlightRef.current = true
    setSubmitting(true)
    ui.setError(null)
    try {
      let data
      try {
        data = await submitGenerateMutation.mutateAsync({
          ...body,
          ...(targetProvider ? { provider: targetProvider } : {}),
        })
      } catch (error) {
        // 失败：收起编辑态但保留草稿，用户可从 dock 的「继续编辑」恢复后重试。
        const failure = normalizeError(error)
        setEditorOpen(false)
        ui.fail(failure.code, failure.message)
        return false
      }
      {
        setPendingTool({
          jobId: data.id,
          target: current.target,
          body,
          // 阶段十三：幽灵节点溯源（Host /state 快照里 params.reference.sourcePath 也能推断，
          // 这里再补一份客户端已知的根，父图在更早分页时版本面板仍能挂对位置）。
          parentPath: current.target.path,
          rootImage: (current.target.item && current.target.item.rootImage) || current.target.path,
          sourceMode: tool.id,
        })
        // 提交成功 = 草稿已经变成任务，清掉该作品的未提交草稿（失败分支保留）。
        removeWorkDraft(current.target.path)
        setDraft(emptyDraft())
        setEditorOpen(false)
        ui.showToast(t('studio.imageTool.submitted'))
        if (typeof onSubmitted === 'function') {
          onSubmitted(data, { tool: tool.id, target: current.target, body })
        }
        return true
      }
    } finally {
      // 卸载导致 alive 返回 null 时也保证闸门复位（组件已经卸载，置状态无害）。
      inFlightRef.current = false
      setSubmitting(false)
    }
  }

  return {
    // 工具与底图：activeTool 关闭编辑态后仍保留（草稿的 owner），用 editorOpen 区分是否在编辑。
    activeTool,
    target: draft.target,
    // 工具自己的提示词输入（默认空；提交时为空回退目标作品提示词）。
    prompt: draft.prompt,
    setPrompt,
    // 强度：自动档跟随预设推荐档，用户拖动后退出自动档。
    strength,
    strengthMax,
    strengthAuto: draft.strengthAuto,
    setStrength,
    // 工具预设：不回写左栏 form.presetId。
    presetId: draft.presetId,
    variantId: draft.variantId,
    preset,
    toolPresets,
    selectPreset,
    effectivePreset,
    count: draft.count,
    setCount,
    seed: draft.seed,
    setSeed,
    negativePrompt: draft.negativePromptEdited ? draft.negativePrompt : (negativeActive ? hintOf(effectivePreset) : ''),
    negativePromptEdited: draft.negativePromptEdited,
    negativeActive,
    setNegativePrompt,
    resetNegativePrompt,
    steps: parameters.steps,
    cfg: parameters.cfg,
    setSteps: (value) => setSampling('steps', value),
    setCfg: (value) => setSampling('cfg', value),
    styleLora: draft.styleLora,
    setToolLora,
    provider,
    control: draft.control,
    setToolControl,
    controlAvailable,
    controlReadiness: localControlQuery.data,
    controlChecking: localControlQuery.isFetching,
    controlProcessing,
    setToolControlProcessing,
    controlEffectiveEnd: draft.control ? imageToolControlEnd(draft.control.end, parameters.steps, strength) : null,
    // 蒙版：{ data, coverage, digest } | null。
    mask: draft.mask,
    coverage,
    applyMask,
    clearMask,
    // 扩图草稿：小对象进 workDrafts；canvas（大 base64）只留在活动草稿内存里，
    // 关闭编辑态 / 重开时由 OutpaintEditor 按 outpaint 重新导出。
    outpaint: {
      ratioId: outpaint.ratioId,
      anchor: outpaint.anchor,
      canvas: draft.canvas,
    },
    setOutpaintRatio,
    setOutpaintAnchor,
    applyOutpaintCanvas,
    // 编辑态与提交。
    editorOpen,
    openTool,
    closeTool,
    discardTool,
    // 独立客户端 Phase 1：工作区热切换时清空按旧工作区路径索引的编辑草稿与待重试任务。
    resetWorkspace,
    canSubmit,
    loraConflict,
    clearToolLora: () => setDraft((prev) => ({ ...prev, styleLora: null })),
    submitBlockedKey: blockedKey,
    submitting,
    submit,
    // 即时工具（高清放大）的显式入口：点击动作坞已经由 openTool 直达提交，
    // 这里导出方便渲染测试与后续「大图预览里的放大按钮」复用。
    submitInstant,
    localUpscale,
    localUpscaleJobs,
    cancelLocalUpscale,
    dismissLocalUpscaleJob,
    clearFinishedLocalUpscaleJobs,
    // 阶段十三：按作品路径缓存的未提交编辑草稿（LRU 8，会话内内存、不落盘）。
    workDrafts,
    clearWorkDraft,
    workDraftSummary,
    patchDraft,
    // 成功提交的任务信息，供失败重试恢复 / 阶段十三幽灵节点使用。
    pendingTool,
  }
}

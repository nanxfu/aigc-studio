/** 画面预览：光桌上的相纸。大图居中，图下一条题注与一条动作坞。 */

import React from 'react'

import { INSPIRE_KEYS, VIDEO_INSPIRE_KEYS } from '../constants.js'
import { clampSize } from '../logic/clamp.js'
import { formatText, formatSeconds, percentOf } from '../logic/format.js'
import { isBareImportOf } from '../logic/generate.js'
import { getLanguage } from '../i18n.js'
import { referenceLimits, referenceListOf, referenceUrlOf } from '../logic/reference.js'
import { IMAGE_TOOLS, toolPromptPlaceholderOf } from '../logic/imageTool.js'
import { OUTPAINT_ENGINE, UPSCALE } from '../../shared/contract.js'
import { activeQualityModeOf, generationSecondsOf } from '../../shared/variants.js'
import { normalizeOutpaintContent } from '../logic/outpaint.js'
import { deviceShortOf, formatDownloadDetail, jobCountText, jobDownloadOf, jobProgressText, providerLabelOf } from '../logic/status.js'
import { isJobCancelling } from '../logic/jobs.js'
import { canCaptureFrameOf, frameCanvasSize, frameNameOf, frameSeekOf } from '../logic/video.js'
import { continuationOf, isDerivedFromFrame, totalShotDuration } from '../logic/shotStrip.js'
import { Icon } from './icons.jsx'
import { desktop } from '../runtime.js'
import { usePresence } from './hooks/usePresence.js'
import { useStageTransition } from './hooks/useStageTransition.js'
import { requestPromptFocus, stagePrintRef } from './studioDomRefs.js'
import { formatLocalUpscaleStage } from './hooks/useImageTool.js'
import { loraMetaTextOf } from '../logic/loraDisplay.js'
import { imageRect, takeWorkMotion } from './workMotion.js'
import { dataUrlBytesOf, readFileAsDataUrl, transcodeWebpDataUrl } from './imageFile.js'
import {
  controlDefaultsOf,
  controlFeatureEnabled,
  renderControlImage,
  supportsControlNetOf,
} from '../logic/control.js'
import { imageUrlToDataUrl } from './workshop/pixels.js'
import { CompareSlider } from './stage/CompareSlider.jsx'
import { ImageDock } from './stage/ImageDock.jsx'
import { ImportWorkflowBar } from './stage/ImportWorkflowBar.jsx'
import { GenerationPreview } from './stage/GenerationPreview.jsx'
import { ImageDropzone } from './stage/ImageDropzone.jsx'
import { InspirationPicker } from './stage/InspirationPicker.jsx'
import { InspirationWall } from './stage/InspirationWall.jsx'
import { Lightbox } from './stage/Lightbox.jsx'
import { MaskEditor } from './stage/MaskEditor.jsx'
import { OutpaintEditor } from './stage/OutpaintEditor.jsx'
import { Mesh3DStage } from './stage/Mesh3DStage.jsx'
import { Mesh3DViewer } from './stage/Mesh3DViewer.jsx'
import { Spatial3DGSViewer } from './stage/Spatial3DGSViewer.jsx'
import { useEvaluatePromptAttributionMutation } from '../query/useStageQueries.ts'
import { pickDefaultTokenIndex, useAttributionStore } from './editor/attributionStore.ts'
import { AttributionOverlay, decodeAttributionTokens, topTokensAtPoint } from './stage/AttributionOverlay.jsx'
import { ShotStrip } from './stage/ShotStrip.tsx'
import { ToolSubmitBar } from './stage/ToolSubmitBar.tsx'
import { VideoDraftStage } from './stage/VideoDraftStage.jsx'
import { VideoWaitingMonitor } from './stage/VideoWaitingMonitor.jsx'
import { useOptionalStudioContext } from './StudioContext.tsx'
import { shotItemOfEntry, useShotStripStore } from '../stores/useShotStripStore.ts'
import { WorkPickerModal } from './WorkPickerModal.tsx'

/** 出图后一分钟内才算「刚落定」，超过就当历史作品直接陈列。 */
const FRESH_MS = 60_000

function isWorkshopDerivedItem(item) {
  return Boolean(item && typeof item === 'object' && (item.workshop === true || (typeof item.workshopTool === 'string' && item.workshopTool.trim() !== '')))
}

/**
 * 解析舞台「对比原图」的底图路径：
 *  - 工坊连续产物（原图 → 抹除背景 → 无缝平铺）沿 `sourceImage` 跳过中间工坊节点回溯至进入工坊前的原图，
 *    未加载全部分页时回退到 `rootImage`；
 *  - 其余派生作品（局部涂抹 / 扩图 / 放大 / 整图重绘）保留直接父图 `sourceImage`，保证扩图框定位对齐。
 */
function resolveCompareSourcePath(item, params, items) {
  const direct = (item && typeof item.sourceImage === 'string' && item.sourceImage)
    || (params && typeof params.sourceImage === 'string' && params.sourceImage)
    || ''
  if (!direct || !isWorkshopDerivedItem(item)) return direct

  const byPath = new Map()
  if (Array.isArray(items)) {
    for (const entry of items) {
      if (!entry || typeof entry !== 'object') continue
      const images = Array.isArray(entry.images) ? entry.images : []
      for (const img of images) {
        const path = img && typeof img.path === 'string' ? img.path.trim() : ''
        if (path && !byPath.has(path)) byPath.set(path, entry)
      }
    }
  }

  let currentPath = direct.trim()
  const seen = new Set()
  for (let depth = 0; depth < 16 && currentPath; depth += 1) {
    if (seen.has(currentPath)) break
    seen.add(currentPath)
    const parent = byPath.get(currentPath)
    if (!parent) break
    if (!isWorkshopDerivedItem(parent)) return currentPath
    const nextPath = typeof parent.sourceImage === 'string' ? parent.sourceImage.trim() : ''
    if (!nextPath) return currentPath
    currentPath = nextPath
  }

  const rootPath = item && typeof item.rootImage === 'string' ? item.rootImage.trim() : ''
  return rootPath || direct
}

/**
 * 把 `<video>` 定位到指定时刻并等它把该帧解码出来。
 *
 * 两个现实约束：`seeked` 在「已经就在这一刻」时可能不触发（例如反复点首帧），
 * 因此有超时兜底；视频正在播放时先暂停，否则画布可能抓到缓冲中的旧帧。
 */
function seekVideoFrame(node, time) {
  return new Promise((resolve) => {
    let settled = false
    let timer = null
    const finish = () => {
      if (settled) return
      settled = true
      try { node.removeEventListener('seeked', finish) } catch {}
      if (timer) clearTimeout(timer)
      resolve()
    }
    if (node && typeof node.pause === 'function') {
      try { node.pause() } catch {}
    }
    try {
      node.currentTime = Math.max(0, Number(time) || 0)
    } catch {
      finish()
      return
    }
    node.addEventListener('seeked', finish, { once: true })
    timer = setTimeout(finish, 600)
  })
}

/** 把当前解码帧画进画布；尺寸非法或画布不可用时返回空串。 */
function drawFrameToDataUrl(node, size) {
  if (!node || !size || !size.width || !size.height) return ''
  const canvas = document.createElement('canvas')
  canvas.width = size.width
  canvas.height = size.height
  const context = canvas.getContext('2d')
  if (!context) return ''
  context.drawImage(node, 0, 0, size.width, size.height)
  return canvas.toDataURL('image/png')
}

/**
 * 用离屏 `<video>` 抽尾帧：只在「当前舞台不是这段视频」时走这条路。
 *
 * 不做 CORS 处理（同源 `/api/file`）；元数据 / 数据都就绪后再 seek，抽完立即
 * 清空 `src` 并移除节点，`.load()` 让浏览器释放解码器。
 */
function captureFrameFromVideoUrl(url, fallbackDuration) {
  return new Promise((resolve) => {
    if (typeof document === 'undefined' || typeof url !== 'string' || !url) {
      resolve(null)
      return
    }
    const video = document.createElement('video')
    video.preload = 'metadata'
    video.muted = true
    video.playsInline = true
    video.crossOrigin = 'anonymous'
    const cleanup = () => {
      try { video.pause() } catch {}
      try { video.removeAttribute('src') } catch {}
      try { video.load() } catch {}
      video.remove()
    }
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      window.clearTimeout(timeout)
      video.removeEventListener('loadeddata', onReady)
      video.removeEventListener('seeked', onSeeked)
      video.removeEventListener('error', onError)
      cleanup()
      resolve(result)
    }
    const draw = () => {
      const size = frameCanvasSize(video.videoWidth, video.videoHeight)
      if (!size.width || !size.height) {
        finish(null)
        return
      }
      const dataUrl = drawFrameToDataUrl(video, size)
      finish(dataUrl ? { dataUrl } : null)
    }
    const onSeeked = () => draw()
    const onReady = () => {
      const duration = Number.isFinite(Number(video.duration))
        ? Number(video.duration)
        : (Number(fallbackDuration) || 0)
      try {
        video.currentTime = frameSeekOf('last', duration)
      } catch {
        finish(null)
        return
      }
      // seeked 可能在「本来就在尾帧」时不触发：超时后直接读当前帧。
      window.setTimeout(() => {
        if (!settled) draw()
      }, 600)
    }
    const onError = () => finish(null)
    const timeout = window.setTimeout(() => finish(null), 12_000)
    video.addEventListener('loadeddata', onReady, { once: true })
    video.addEventListener('seeked', onSeeked, { once: true })
    video.addEventListener('error', onError, { once: true })
    video.src = url
    try { video.load() } catch {}
  })
}

function isFreshItem(item, now) {
  const finishedAt = Date.parse(String((item && item.finishedAt) || ''))
  if (!Number.isFinite(finishedAt)) return false
  const current = Number.isFinite(now) ? now : Date.now()
  const delta = current - finishedAt
  return delta > -5_000 && delta < FRESH_MS
}

/** 正数比例；宽高缺失时回落到正方形画幅。 */
function ratioOf(width, height) {
  const w = Number(width)
  const h = Number(height)
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return 1
  return w / h
}

/** 解析字符串画幅比（如 "16:9" / "21:9"），非法返回 null。 */
function parseRatioString(value) {
  if (typeof value !== 'string' || !value.includes(':')) return null
  const [w, h] = value.split(':').map(Number)
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null
  return w / h
}

/** 视频取景框比例：有首帧时跟随首帧图，否则依次读任务 / 表单 ratio / 宽高。 */
function videoFrameRatioOf(fields, preset, activeJob) {
  const refs = referenceListOf(fields && fields.references)
  if (refs.length > 0 && Number(refs[0].width) > 0 && Number(refs[0].height) > 0) {
    return ratioOf(refs[0].width, refs[0].height)
  }
  const jobParams = (activeJob && activeJob.params) || {}
  return (
    parseRatioString(jobParams.ratio)
    || parseRatioString(fields && fields.ratio)
    || parseRatioString(preset && preset.video && preset.video.defaultRatio)
    || (Number(fields && fields.width) > 0 && Number(fields && fields.height) > 0
      ? ratioOf(fields.width, fields.height)
      : 16 / 9)
  )
}

/**
 * 舞台：只做编排。
 *
 * - 局部涂抹、高清放大和扩图由舞台底部动作坞 `ImageDock` 一步直达；编辑态按工具的 `form` 挂载
 *   `MaskEditor` / `OutpaintEditor` 两选一，提交栏由 tool-core 的
 *   组件内置，Stage 不再自己拼提交参数。高清放大是即时工具，不会进入编辑态。
 * - 空舞台没有底图，不再出现涂抹入口；动作坞只在有选中作品时渲染。
 *
 * 接收 { t, ui, compute, form, library, imageTool, actions } 领域对象。
 */
export function Stage(props) {
  const ctx = useOptionalStudioContext()
  const { t, ui, compute, form, library, imageTool, actions, viewEnter } = { ...(ctx || {}), ...props }
  // 显影判定只读一次当前时间、不做 1Hz 计时：舞台不负责读秒，重新渲染跟随宿主轮询即可。
  const now = Date.now()
  const { zoom, setZoom, copyPath } = ui
  const zoomPresence = usePresence(zoom, 240)
  const [copiedPath, setCopiedPath] = React.useState(false)
  const [starPop, setStarPop] = React.useState(false)
  const copyTimerRef = React.useRef(null)
  const starTimerRef = React.useRef(null)
  React.useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    if (starTimerRef.current) clearTimeout(starTimerRef.current)
  }, [])
  // 视频抽帧（M4.2）：需要拿到当前舞台上的 <video> 元素与正在抽哪一帧。
  const videoRef = React.useRef(null)
  // 视频元数据就绪标记（按 imageKey 对齐）：Chromium 原生 controls 在 readyState=0 时会先画
  // 一条窄控制栏，等 loadedmetadata 才突然拉宽跳变；等到元数据就绪再挂 controls 可彻底消除跳变。
  const [videoReadyKey, setVideoReadyKey] = React.useState('')
  const [videoIntrinsicRatio, setVideoIntrinsicRatio] = React.useState(null)
  const [captureBusy, setCaptureBusy] = React.useState('')
  const [extendBusy, setExtendBusy] = React.useState(false)
  const [concatBusy, setConcatBusy] = React.useState(false)
  const [colorizeBusy, setColorizeBusy] = React.useState(false)
  // 接力工作台状态归 `useShotStripStore`：跨画廊 / 设置切换不丢失，工作区切换时级联清空。
  const shotStripOpen = useShotStripStore((state) => state.open)
  const shotStrip = useShotStripStore((state) => state.shots)
  // 接力条在「原视频预览 ↔ 续写草稿」之间来回切换时要保持可见：草稿卡片的段号与缩略图
  // 记在 store 里，而不是从当前表单推导（切回原视频后表单已回填原视频参数）。
  const stripDraft = useShotStripStore((state) => state.draft)
  const sequentialPlaying = useShotStripStore((state) => state.sequentialPlaying)
  const openShotStripWithShot = useShotStripStore((state) => state.openWithShot)
  const addShotStripEntries = useShotStripStore((state) => state.addShots)
  const replaceShotStripWithShot = useShotStripStore((state) => state.replaceWithShot)
  const moveShotStrip = useShotStripStore((state) => state.moveShot)
  const removeShotStrip = useShotStripStore((state) => state.removeShot)
  const setShotStripDraft = useShotStripStore((state) => state.setDraft)
  const dismissShotStripDraft = useShotStripStore((state) => state.dismissDraft)
  const setSequentialPlaying = useShotStripStore((state) => state.setSequentialPlaying)
  const closeShotStrip = useShotStripStore((state) => state.closeAndClear)
  const [shotPickerOpen, setShotPickerOpen] = React.useState(false)
  const aliveRef = React.useRef(true)
  React.useEffect(() => () => {
    aliveRef.current = false
  }, [])
  const { activeJob } = compute
  const pendingJobs = Array.isArray(compute.pendingJobs)
    ? compute.pendingJobs
    : (activeJob ? [activeJob] : [])
  const draftCard = library.newDraftCard && typeof library.newDraftCard === 'object' ? library.newDraftCard : {}
  const focusedJobId = library.workspaceMode === 'new_draft' && typeof library.newDraftJobId === 'string'
    ? library.newDraftJobId.trim()
    : ''
  const focusedPendingJob = focusedJobId
    ? (pendingJobs.find((job) => job && job.id === focusedJobId) || null)
    : null
  // 舞台焦点任务隔离：
  // 1. 已选定某个新建队列任务（focusedJobId）时，舞台只追踪该任务，绝不串台显示别的 running 任务（如重绘预览）；
  // 2. 显式停留在「+ 新建创作」（draftCard.explicit 且无 focusedJobId）时，展示新画布本身而不被后台任务劫持；
  // 3. 初始未显式切新建、也未绑定任务时，回退到全局 activeJob。
  const stageJob = focusedJobId
    ? focusedPendingJob
    : (draftCard.explicit === true ? null : activeJob)
  const sessionDetailText = typeof compute.session?.detail === 'string' ? compute.session.detail.trim() : ''
  const jobProgressLabel = (targetJob) => {
    if (!targetJob) return ''
    const download = jobDownloadOf(targetJob)
    if (download) {
      const detail = formatDownloadDetail(t, download)
      const base = jobProgressText(t, targetJob, compute.sessionState)
      return detail ? `${base} ${detail}` : base
    }
    if (targetJob.stageCode === 'waiting-session' && sessionDetailText) {
      return sessionDetailText
    }
    if (targetJob.mediaType === 'video' || ['loading', 'remote-queued', 'finalizing'].includes(targetJob.stageCode)) {
      return jobProgressText(t, targetJob, compute.sessionState)
    }
    return jobCountText(t, targetJob)
  }
  // 舞台胶囊只保留「还在动 + 第 N/M 张」：阶段名与已等待由顶部生图流水线负责，不重复说两遍；
  // 视频冷启/权重下载耗时长，直接透出细分阶段与实时网速。
  const progressText = jobProgressLabel(activeJob)
  const stageProgressText = jobProgressLabel(stageJob)
  const { useInspiration, applyInspirationItem } = form
  const { selected, isFavorite, toggleFavorite } = library
  const image = selected && selected.image ? selected.image : null
  const item = (selected && selected.item) || null
  // 视频产物（M4.1）：舞台换成原生 <video> 播放，不参与「相纸 / 显影 / 对比拉帘」那套图片语义。
  const isVideo = Boolean(image && image.mediaType === 'video')
  const isMesh3d = image?.mediaType === 'mesh3d'
  const isSpatial3dgs = image?.mediaType === 'spatial3dgs'
  const isSpatial3d = isMesh3d || isSpatial3dgs
  // 导入图焦点隔离（M2.6）：裸导入图与由其直接放大的产物同属「无生成参数」家族，
  // 舞台题注按导入图展示，且不提供「重新生成」（没有可用的原始提示词）。
  const importLocked = Boolean(library && library.importLocked)
  const bareImportFamily = isBareImportOf(selected) || importLocked
  const params = (item && item.params) || null
  const loraMeta = loraMetaTextOf(t, params?.lora)
  // 真实 Host 的历史条目只保证有 prompt，params 可能不存在；都不能时保持空串。
  const prompt = (item && typeof item.prompt === 'string' && item.prompt)
    || (params && typeof params.prompt === 'string' && params.prompt)
    || ''
  // 打开大图前的焦点位置：关闭后还给触发按钮。
  const zoomOpenerRef = React.useRef(null)
  const zoomOriginRef = React.useRef(null)
  const stageRef = React.useRef(null)
  const printImageRef = React.useRef(null)
  const developedRef = React.useRef(new Set())
  const generationPreviewsRef = React.useRef(new Map())
  const developingImageRef = React.useRef({ key: '', value: false })

  const attributionImagePath = useAttributionStore((s) => s.imagePath)
  const attributionSourcePrompt = useAttributionStore((s) => s.sourcePrompt)
  const attributionData = useAttributionStore((s) => s.attribution)
  const attributionClauses = useAttributionStore((s) => s.clauses)
  const inspectAttribution = useAttributionStore((s) => s.inspectMode)
  const evaluatingAttribution = useAttributionStore((s) => s.evaluating)
  const activeAttrTokenIndex = useAttributionStore((s) => s.activeTokenIndex)
  const lockedAttrTokenIndex = useAttributionStore((s) => s.lockedTokenIndex)
  const setAttributionResult = useAttributionStore((s) => s.setInspectResult)
  const setInspectAttribution = useAttributionStore((s) => s.setInspectMode)
  const setEvaluatingAttribution = useAttributionStore((s) => s.setEvaluating)
  const setActiveAttrTokenIndex = useAttributionStore((s) => s.setActiveTokenIndex)
  const setLockedAttrTokenIndex = useAttributionStore((s) => s.setLockedTokenIndex)
  const pickAttributionSpan = useAttributionStore((s) => s.pickSpan)
  const resetAttribution = useAttributionStore((s) => s.reset)
  const attrGrid = Number(attributionData?.grid) || 64
  const decodedAttrTokens = React.useMemo(
    () => decodeAttributionTokens(attributionData),
    [attributionData],
  )
  const defaultAttrTokenIndex = React.useMemo(
    () => pickDefaultTokenIndex(attributionData?.tokens),
    [attributionData],
  )
  const activeAttrTokenIndexRef = React.useRef(activeAttrTokenIndex)
  activeAttrTokenIndexRef.current = activeAttrTokenIndex
  const lockedAttrTokenIndexRef = React.useRef(lockedAttrTokenIndex)
  lockedAttrTokenIndexRef.current = lockedAttrTokenIndex
  const attrHoverRafRef = React.useRef(null)
  const attrHoverPointRef = React.useRef(null)
  const attrHoveringRef = React.useRef(false)
  const attrPreHoverIndexRef = React.useRef(-1)
  const currentImageRelPath = image && typeof image.path === 'string' ? image.path : ''
  const currentImageRelPathRef = React.useRef(currentImageRelPath)
  currentImageRelPathRef.current = currentImageRelPath
  const [attrAltPressed, setAttrAltPressed] = React.useState(false)

  React.useEffect(() => {
    if (!inspectAttribution || attributionImagePath !== currentImageRelPath) {
      setAttrAltPressed(false)
      return undefined
    }
    const onKeyDown = (event) => {
      if (event.key === 'Alt') setAttrAltPressed(true)
    }
    const onKeyUp = (event) => {
      if (event.key === 'Alt') setAttrAltPressed(false)
    }
    const onBlur = () => setAttrAltPressed(false)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
    }
  }, [inspectAttribution, attributionImagePath, currentImageRelPath])
  const attributionMutation = useEvaluatePromptAttributionMutation()
  const attributionRequestRef = React.useRef(null)
  const attributionPathRef = React.useRef(currentImageRelPath)

  React.useEffect(() => {
    // 归因请求的存活期跟图片绑定：切图立刻中止在途请求。正在归因这件事本身
    // 不能成为本 effect 的依赖，否则点击后的下一次渲染会把自己重新解锁。
    const imageChanged = attributionPathRef.current !== currentImageRelPath
    attributionPathRef.current = currentImageRelPath
    if (imageChanged) {
      attributionRequestRef.current?.abort()
      attributionRequestRef.current = null
      setEvaluatingAttribution(false)
    }
    if (attributionImagePath && attributionImagePath !== currentImageRelPath) {
      resetAttribution()
    }
  }, [attributionImagePath, currentImageRelPath, resetAttribution, setEvaluatingAttribution])

  React.useEffect(() => {
    if (!inspectAttribution || attributionImagePath !== currentImageRelPath) {
      if (attrHoverRafRef.current != null) {
        window.cancelAnimationFrame(attrHoverRafRef.current)
        attrHoverRafRef.current = null
      }
      attrHoverPointRef.current = null
      attrHoveringRef.current = false
      attrPreHoverIndexRef.current = -1
    }
  }, [inspectAttribution, attributionImagePath, currentImageRelPath])

  React.useEffect(
    () => () => {
      attributionRequestRef.current?.abort()
      attributionRequestRef.current = null
      setEvaluatingAttribution(false)
      if (attrHoverRafRef.current != null) {
        window.cancelAnimationFrame(attrHoverRafRef.current)
        attrHoverRafRef.current = null
      }
    },
    [setEvaluatingAttribution],
  )

  function cancelPromptAttribution() {
    const pending = attributionRequestRef.current
    if (!pending) return
    pending.abort()
    attributionRequestRef.current = null
    setEvaluatingAttribution(false)
  }

  async function togglePromptAttribution(force = false) {
    if (!currentImageRelPath || evaluatingAttribution) return
    const reqPath = currentImageRelPath
    const reqPrompt = prompt
    const hasCachedForImage =
      attributionImagePath === reqPath
      && attributionSourcePrompt === reqPrompt
      && (Boolean(attributionData) || attributionClauses.length > 0)
    if (!force && hasCachedForImage) {
      setInspectAttribution(!inspectAttribution)
      return
    }
    if (!force && inspectAttribution && attributionImagePath === reqPath) {
      setInspectAttribution(false)
      return
    }
    const controller = new AbortController()
    attributionRequestRef.current?.abort()
    attributionRequestRef.current = controller
    setEvaluatingAttribution(true)
    try {
      const result = await attributionMutation.mutateAsync({
        path: reqPath,
        prompt: reqPrompt,
        family: typeof params?.family === 'string' ? params.family : '',
        presetId: typeof params?.presetId === 'string' ? params.presetId : '',
        force: force === true,
        signal: controller.signal,
      })
      // 结果只对「发起时那张图」有效：图片已切走或请求已取消就整条丢弃。
      if (controller.signal.aborted || currentImageRelPathRef.current !== reqPath) return
      if (!result.sidecar && result.annotations.length === 0 && result.mode === 'unconfigured') {
        ui?.showToast?.(
          t(
            result.reason === 'local_gpu_offline'
              ? 'studio.attribution.localGpuOffline'
              : 'studio.attribution.unavailable',
          ),
        )
        return
      }
      const hasCausalHeatmap = result.clauses.some(
        (item) => typeof item?.map === 'string' && item.map.length > 0,
      )
      setAttributionResult({
        imagePath: reqPath,
        sourcePrompt: reqPrompt,
        attribution: result.sidecar,
        postAnnotations: result.annotations,
        clauses: result.clauses,
        mode: result.mode,
        inspectMode: Boolean(result.sidecar) || hasCausalHeatmap,
      })
      ui?.showToast?.(
        formatText(t('studio.attribution.evaluated'), { missed: result.annotations.length }),
      )
    } catch (error) {
      if (controller.signal.aborted) return
      if (currentImageRelPathRef.current !== reqPath) return
      const normalized = error instanceof Error ? error.message : ''
      ui?.fail?.('attribution_failed', normalized)
    } finally {
      if (attributionRequestRef.current === controller) {
        attributionRequestRef.current = null
        setEvaluatingAttribution(false)
      }
    }
  }

  function openZoom() {
    zoomOpenerRef.current = document.activeElement || null
    const element = stageRef.current?.querySelector('.ofs-image')
    zoomOriginRef.current = { element, rect: imageRect(element) }
    setZoom(true)
  }

  /**
   * 视频灵感墙「封面作首帧 + 填词」：拉取视频封面图落盘为普通导入作品并填入首帧槽，
   * 同时同步提示词、模型匹配与画幅比例，避免直接引用外链导致远端算力拉图失败。
   */
  async function applyVideoInspirationCover(picked) {
    const coverUrl = (picked && (picked.posterUrl || picked.thumbUrl)) || ''
    if (!coverUrl || !actions || typeof actions.importFrame !== 'function') {
      return applyInspirationItem(picked, { switchModel: true, applyFrame: true })
    }
    try {
      const response = await fetch(coverUrl, { mode: 'cors', referrerPolicy: 'no-referrer' })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const blob = await response.blob()
      if (!aliveRef.current) return null
      const rawDataUrl = await readFileAsDataUrl(blob)
      if (!aliveRef.current || !rawDataUrl) return null
      const refMaxBytes = referenceLimits().maxBytes
      const isWebp = blob.type === 'image/webp' || rawDataUrl.startsWith('data:image/webp')
      const dataUrl = isWebp
        ? await transcodeWebpDataUrl(rawDataUrl, { maxBytes: refMaxBytes })
        : rawDataUrl
      if (!dataUrl || dataUrlBytesOf(dataUrl) > refMaxBytes) {
        ui?.showToast?.(t('studio.inspire.coverFrameFailed'))
        return null
      }
      const entry = await actions.importFrame({
        dataUrl,
        phase: 'first',
        silent: true,
        name: `inspire-${picked.id || 'cover'}-first.jpg`,
      })
      if (!aliveRef.current) return null
      if (!entry) {
        ui?.showToast?.(t('studio.inspire.coverFrameFailed'))
        return null
      }
      return applyInspirationItem(picked, {
        switchModel: true,
        applyFrame: true,
        firstFrameEntry: entry,
      })
    } catch {
      if (aliveRef.current) ui?.showToast?.(t('studio.inspire.coverFrameFailed'))
      return null
    }
  }

  /**
   * 视频抽帧（M4.2）：把当前视频的首帧 / 尾帧落成一张**普通作品**。
   *
   * 为什么落成作品而不是临时预览：落盘后它就能当参考图继续做 I2V、当底图做局部重绘，
   * 版本树 / 历史 / 导入元数据全部复用现有链路，不必为视频单独造一套加工体系。
   * 抽帧本身在渲染进程完成（`<video>` → `<canvas>` → dataURL），Host 不依赖 ffmpeg。
   */
  async function captureFrame(phase) {
    const node = videoRef.current
    if (!node || captureBusy) return
    if (!image || !canCaptureFrameOf(image)) return
    if (!actions || typeof actions.importFrame !== 'function') return
    setCaptureBusy(phase)
    try {
      const duration = Number.isFinite(Number(node.duration))
        ? Number(node.duration)
        : (Number(image.duration) || 0)
      await seekVideoFrame(node, frameSeekOf(phase, duration))
      const sourceWidth = Number(node.videoWidth) || Number(image.width) || 0
      const sourceHeight = Number(node.videoHeight) || Number(image.height) || 0
      const size = frameCanvasSize(sourceWidth, sourceHeight)
      if (!size.width || !size.height) return
      const canvas = document.createElement('canvas')
      canvas.width = size.width
      canvas.height = size.height
      const context = canvas.getContext('2d')
      if (!context) return
      context.drawImage(node, 0, 0, size.width, size.height)
      const dataUrl = canvas.toDataURL('image/png')
      if (!aliveRef.current) return
      await actions.importFrame({
        dataUrl,
        phase,
        name: frameNameOf(image.file || image.path || '', phase, { zh: getLanguage() === 'zh' }),
      })
    } finally {
      if (aliveRef.current) setCaptureBusy('')
    }
  }

  /**
   * 抽取指定分镜的尾帧：当前主舞台 `<video>` 正好是这段视频且已就绪时直接复用，
   * 否则用离屏 `<video>` 静默加载、seek 到尾帧、画进画布后立刻释放。
   *
   * 为什么不能只看当前 `<video>`：从末端槽「从 #N 尾帧续写」时，用户可能正预览
   * #1 或链外视频；错用当前节点就会把别人的尾帧接进链里。
   */
  async function captureLastFrameOfShot(shot) {
    if (!shot || !shot.url) return null
    const node = videoRef.current
    const sameSource = Boolean(node && image && image.path === shot.path && node.readyState >= 1)
    if (sameSource) {
      const duration = Number.isFinite(Number(node.duration))
        ? Number(node.duration)
        : (Number(shot.duration) || 0)
      await seekVideoFrame(node, frameSeekOf('last', duration))
      const size = frameCanvasSize(
        Number(node.videoWidth) || shot.width,
        Number(node.videoHeight) || shot.height,
      )
      const dataUrl = drawFrameToDataUrl(node, size)
      if (dataUrl) return { dataUrl, sourceName: image.file || image.path || shot.path }
    }
    const captured = await captureFrameFromVideoUrl(shot.url, shot.duration)
    if (!captured) return null
    return { dataUrl: captured.dataUrl, sourceName: shot.path }
  }

  /**
   * 从链条末端续写下一段（Shot Strip Workbench）：
   * 锁定来源分镜 → 静默抽取它的尾帧（`purpose: 'frame_ref'`，不入历史 / 胶片条 / 画廊）
   * → 落盘并锁入新视频草稿首帧槽 → 自动聚焦左侧提示词。
   *
   * `shot` 由末端槽传入时永远就是 `shots[shots.length - 1]`；收起入口条不传参时
   * 以当前预览视频为准（必要时先把它置为 #1）。
   */
  async function extendFromLastFrame(shot) {
    if (extendBusy || captureBusy) return
    if (!actions || typeof actions.extendVideoFrame !== 'function') return
    const explicit = shot && shot.path ? shot : null
    const lastShot = shotStrip[shotStrip.length - 1] || null
    let source = explicit
    if (!source) {
      if (lastShot) {
        source = lastShot
      } else if (isVideo && canCaptureFrameOf(image)) {
        const currentShot = shotItemOfEntry(selected)
        if (!currentShot) return
        source = currentShot
        openShotStripWithShot(selected)
      }
    }
    if (!source) return
    setExtendBusy(true)
    try {
      const captured = await captureLastFrameOfShot(source)
      if (!captured || !aliveRef.current) return
      const entry = await actions.extendVideoFrame({
        dataUrl: captured.dataUrl,
        phase: 'last',
        purpose: 'frame_ref',
        name: frameNameOf(captured.sourceName, 'last', { zh: getLanguage() === 'zh' }),
      })
      if (!aliveRef.current || !entry || !entry.image || !entry.image.url) return
      // 草稿卡只保留在接力条里：切回原视频时仍在，点击可一键回到续写草稿。
      openShotStripWithShot(source.entry)
      const nextNumber = useShotStripStore.getState().shots.length + 1
      setShotStripDraft({
        number: nextNumber,
        url: entry.image.url,
        framePath: entry.image.path || '',
        status: 'draft',
      })
      // 舞台已切到 VideoDraftStage：把焦点交给左侧提示词，消除焦点断层。
      requestPromptFocus()
    } finally {
      if (aliveRef.current) setExtendBusy(false)
    }
  }

  /** 将 Shot Strip 内的多段视频交给 Host FFmpeg 无损拼接导出完整 MP4。 */
  async function handleConcatShots() {
    if (concatBusy || shotStrip.length < 2) return
    if (!actions || typeof actions.concatShots !== 'function') return
    setSequentialPlaying(false)
    setConcatBusy(true)
    try {
      await actions.concatShots({
        paths: shotStrip.map((shot) => shot.path),
        title: `Shot Strip (${shotStrip.length})`,
        totalDuration: totalShotDuration(shotStrip),
      })
    } finally {
      if (aliveRef.current) setConcatBusy(false)
    }
  }

  /** 接力条里的分镜卡点击：回到该段视频的预览态。 */
  function openShotPreview(shot) {
    if (!shot?.entry || !actions || typeof actions.previewWork !== 'function') return
    actions.previewWork(shot.entry)
  }

  /** 草稿卡 / 「回到上一段」：优先回接力条最后一段，其次回到当前锁帧的来源视频。 */
  function backToPreviousShot() {
    const last = shotStrip[shotStrip.length - 1]
    if (last) {
      openShotPreview(last)
      return
    }
    if (actions && typeof actions.previewWork === 'function' && library?.selected) {
      actions.previewWork(library.selected)
    }
  }

  /**
   * 点击接力条末尾卡片：
   *  - 生成中且任务仍在队列 / 运行 → 回到等待态并恢复该草稿表单（绝不 focusNewDraft 清空首帧）；
   *  - 草稿态 → 回到 VideoDraftStage，首帧与续写上下文保持不动。
   */
  function openDraftFromStrip() {
    if (!stripDraft) return
    const job = stripDraft.jobId
      ? pendingJobs.find((item) => item && item.id === stripDraft.jobId) || null
      : null
    // 草稿槽必须还是这张卡锁定的那份尾帧；用户已重写新草稿时不覆写它。
    const slotFrame = referenceListOf(
      (form.blankDraft && form.blankDraft.form && form.blankDraft.form.references) || [],
    )[0]?.path || ''
    // 生成中：恢复草稿表单后把焦点交回该任务，舞台回到 VideoWaitingMonitor。
    // 槽里若已是用户改写的新内容，就不能拿它去替换正在生成的表单。
    if (job && slotFrame === stripDraft.framePath && typeof library.markNewDraftSubmitted === 'function') {
      imageTool?.closeTool?.()
      form.reopenBlankDraft?.()
      library.markNewDraftSubmitted(job.id)
    } else if (slotFrame === stripDraft.framePath && form.reopenBlankDraft?.()) {
      // 草稿态（或任务已离队但卡片尚未结算）：回到 VideoDraftStage，首帧与续写上下文不动。
      imageTool?.closeTool?.()
      library.focusDraft?.()
    } else {
      if (!actions || typeof actions.focusNewDraft !== 'function') return
      actions.focusNewDraft()
    }
    if (typeof ui.setView === 'function') ui.setView('studio')
    requestPromptFocus()
  }

  /** 在接力条上移除草稿卡：草稿仍留在表单里，只把这张虚拟卡片收起。 */
  function dismissStripDraft() {
    dismissShotStripDraft()
  }

  /** 链尾扩展槽「从作品库选片段」：必要时先把当前视频置为 #1，再开视频多选弹窗。 */
  function openShotPicker() {
    if (shotStrip.length === 0) {
      if (!isVideo || !canCaptureFrameOf(image)) return
      openShotStripWithShot(selected)
    }
    setShotPickerOpen(true)
  }

  /** 视频多选回填：按勾选顺序追加到链尾；已在链中的片段由弹窗灰态挡掉。 */
  function handleShotPickerSelect(entries) {
    const list = Array.isArray(entries) ? entries : []
    if (list.length === 0) return
    if (shotStrip.length === 0 && isVideo && canCaptureFrameOf(image)) {
      openShotStripWithShot(selected)
    }
    addShotStripEntries(list)
    setShotPickerOpen(false)
  }

  /** 退出接力：停止连播、清空链条与草稿卡；已生成的作品与历史不受影响。 */
  function exitShotStrip() {
    setShotPickerOpen(false)
    closeShotStrip()
  }

  /** 链外视频「加入末尾」。 */
  function appendCurrentToStrip() {
    if (!selected) return
    addShotStripEntries([selected])
  }

  /** 链外视频「以此新建接力」：旧链 ≥2 段或仍有草稿时，由横条先做一次显式确认。 */
  function replaceStripWithCurrent() {
    if (!selected) return
    replaceShotStripWithShot(selected)
  }

  /** 连续预览：当视频播放结束且处于连播态时，自动切到接力条的下一段。 */
  function handleVideoEnded() {
    if (!sequentialPlaying || shotStrip.length < 2) return
    const currentIndex = shotStrip.findIndex((shot) => shot.path === image?.path)
    const nextIndex = currentIndex >= 0 ? (currentIndex + 1) % shotStrip.length : 0
    const nextShot = shotStrip[nextIndex]
    if (nextShot && actions && typeof actions.previewWork === 'function') {
      actions.previewWork(nextShot.entry)
    }
  }

  // 当切到非视频作品或接力条不足 2 段时自动停止连续预览。
  React.useEffect(() => {
    if ((!isVideo || shotStrip.length < 2) && sequentialPlaying) {
      setSequentialPlaying(false)
    }
  }, [isVideo, shotStrip.length, sequentialPlaying, setSequentialPlaying])

  // 当新视频产物刚落定且接力条已有前置分镜时，自动把新生成的单段视频追加进接力条。
  // 草稿卡同时收尾：这一段已经作为正式分镜进带子，虚拟卡片不再保留。
  // 只在「当前不在续写草稿舞台」时处理：生成完成会先自动切回作品预览，草稿舞台本身
  // 仍显示为草稿时不能提前把卡片撤掉。
  React.useEffect(() => {
    if (library.workspaceMode === 'new_draft') return
    if (!isVideo || !selected?.image?.path) return
    if (selected?.item?.tool === 'concat') return
    // 已经在带子里的分镜（例如从 #1 预览切回）不能把草稿卡顺手清掉。
    if (shotStrip.length === 0) return
    if (shotStrip.some((shot) => shot.path === selected.image.path)) return
    if (!stripDraft) return
    // 只收编真正由当前草稿尾帧派生的新视频，避免点看无关旧视频时吞掉草稿。
    if (!isDerivedFromFrame(selected, stripDraft.framePath)) return
    // 失败 / 取消后钉住的卡片不是「这份产物已完成提交」，等用户显式重试或收起。
    if (stripDraft.pinned === true) return
    // 生成中 / 刚解挂任务的卡片等结算层把它退回草稿态再收编，避免和任务终态抢同一个状态。
    if (stripDraft.jobId || stripDraft.status === 'generating') return
    addShotStripEntries([selected])
    dismissShotStripDraft()
  }, [isVideo, selected, shotStrip, stripDraft, library.workspaceMode, addShotStripEntries, dismissShotStripDraft])

  // ── 图片工具编排 ───────────────────────────────────────────────
  //
  // 状态全部在 useImageTool：Stage 只决定「现在显示预览、画布还是重绘条」，
  // 并把动作坞需要的工具描述符补上本地化文案与可用状态。
  const activeTool = imageTool && imageTool.activeTool ? imageTool.activeTool : null
  const editorOpen = Boolean(imageTool && imageTool.editorOpen && activeTool && imageTool.target)

  // ── 本地导入与拉帘对比（阶段十五 Phase A3）────────────────────
  //
  // 导入入口包住整个舞台（含编辑态）：编辑态拖入时由 ImageDropzone 提示并拒绝，
  // 不覆盖正在涂抹的草稿。对比层只对带 sourceImage 的派生作品开放。
  const dropzoneRef = React.useRef(null)
  const compareOpen = Boolean(ui && ui.compareOpen)
  const setCompareOpen = ui && typeof ui.setCompareOpen === 'function' ? ui.setCompareOpen : null
  const imageKey = image ? (image.path || image.file || image.url || '') : ''
  // 从画廊切回创作页时首张图跟舞台一起入场，不再叠加 ofs-print-swap；之后点胶片条切图恢复 swap。
  const mountImageKeyRef = React.useRef(imageKey)
  React.useEffect(() => {
    if (mountImageKeyRef.current !== imageKey) mountImageKeyRef.current = ''
  }, [imageKey])
  // 命中浏览器缓存时 <video> 可能同步已具元数据，补一次就绪判定避免错过 onLoadedMetadata；
  // 切离视频作品时清空就绪标记，避免再次切回同一视频时在新 <video> 元数据就绪前提前挂 controls。
  React.useEffect(() => {
    if (!isVideo || !imageKey) {
      setVideoReadyKey('')
      return
    }
    const el = videoRef.current
    if (el && el.readyState >= 1) {
      setVideoReadyKey(imageKey)
      if ((!image?.width || !image?.height) && el.videoWidth > 0 && el.videoHeight > 0) {
        setVideoIntrinsicRatio({ key: imageKey, value: el.videoWidth / el.videoHeight })
      }
    }
  }, [isVideo, imageKey, image?.width, image?.height])
  const suppressSwap = Boolean(viewEnter) && mountImageKeyRef.current === imageKey
  // 真实 Host 的派生条目直接带 sourceImage；旧记录可能只写在 params 里。
  const sourceImage = resolveCompareSourcePath(item, params, library && library.items)
  const compareUrl = sourceImage ? referenceUrlOf(sourceImage) : ''
  // 扩图产物：原图只占画布的一块区域，拉帘时按 outpaintContent 放回真实位置；
  // 普通派生作品 / 旧记录没有该字段时为 null，CompareSlider 保持整幅底图的既有行为。
  const compareContent = item && item.outpaintContent
    ? normalizeOutpaintContent(item.outpaintContent)
    : null
  // 新画布与空舞台才给「选择图片」入口；有作品时舞台留给作品与动作坞。
  const hasGallery = Array.isArray(library.gallery) && library.gallery.length > 0
  const showNewDraft = library.workspaceMode === 'new_draft'
    && (hasGallery || draftCard.pending === true || Boolean(stageJob) || draftCard.explicit === true)
  const showChoose = !editorOpen && !stageJob && !draftCard.pending && (showNewDraft || !image)
  const showPrint = Boolean(image && !editorOpen && !showNewDraft && !isSpatial3d && !isVideo && !(compareOpen && compareUrl))
  React.useLayoutEffect(() => {
    void imageKey
    const img = printImageRef.current
    if (showPrint && img && img.complete && img.naturalWidth > 0) {
      img.parentElement?.setAttribute('data-image-ready', 'true')
    }
  }, [imageKey, showPrint])
  // 方案 3（参数改写分叉态）：正在预览既有作品、且左栏已相对该作品做了未提交修改时，
  // 让光桌上的原图柔顺退后作参照，同时在前景铺开实时跟随表单比例的虚线取景框。
  const formFields = (form && form.form) || {}
  // 草稿卡只在「当前表单首帧仍是它锁定的那张尾帧」时成立：普通「转视频」换了首帧、
  // 或草稿被放弃后，续写上下文必须一起作废，否则会把上一段的上下文带进新草稿。
  const activeDraftFrame = referenceListOf(formFields.references || [])[0]?.path || ''
  // 等待态画面属于「这次任务」，不属于当前表单：首帧优先取任务参数 / 接力条草稿，
  // 再回退到表单参考槽，避免用户切去看了别的作品后等待态换成别人的图。
  const waitingFirstFrameUrl = (() => {
    const params = (stageJob && stageJob.params) || {}
    const sources = Array.isArray(params.referenceSources) ? params.referenceSources : []
    const firstSource = typeof sources[0] === 'string' ? sources[0].trim() : ''
    if (firstSource) return referenceUrlOf(firstSource)
    const taskRefs = Array.isArray(params.references) ? params.references : []
    const firstTaskRef = typeof taskRefs[0] === 'string' ? taskRefs[0].trim() : ''
    if (firstTaskRef) return referenceUrlOf(firstTaskRef)
    if (stripDraft && stripDraft.url && stripDraft.framePath && activeDraftFrame === stripDraft.framePath) {
      return stripDraft.url
    }
    return referenceListOf(formFields.references)[0]?.url || ''
  })()
  // 生成中的接力条草稿属于在途任务：表单被别的作品回填、首帧被换掉都只是「换了视图」，
  // 不能因此静默销毁这张卡片，否则用户再也回不到等待态。
  const stripDraftJobInFlight = Boolean(
    stripDraft
    && stripDraft.status === 'generating'
    && stripDraft.jobId
    && pendingJobs.some((job) => job && job.id === stripDraft.jobId),
  )
  React.useEffect(() => {
    if (!stripDraft) return
    if (stripDraftJobInFlight) return
    // 失败 / 取消后钉住的草稿：用户切去看别的作品不算放弃它，仍然保留可重试入口。
    if (stripDraft.pinned === true) return
    if (showNewDraft && activeDraftFrame === stripDraft.framePath) return
    if (library.workspaceMode === 'work') return
    dismissShotStripDraft()
  }, [
    stripDraft,
    stripDraftJobInFlight,
    showNewDraft,
    activeDraftFrame,
    library.workspaceMode,
    dismissShotStripDraft,
  ])
  const formPreset = (compute.presets || []).find((option) => option && option.id === formFields.presetId) || null
  const forkIsVideo = Boolean((formPreset && formPreset.mediaType === 'video') || formFields.mediaType === 'video')
  const forkRatio = forkIsVideo
    ? videoFrameRatioOf(formFields, formPreset, null)
    : ratioOf(formFields.width, formFields.height)
  const forkSpecText = forkIsVideo
    ? (formFields.ratio || formPreset?.video?.defaultRatio || '16:9')
    : (form && form.ratioId
      ? `${form.ratioId} · ${clampSize(formFields.width)} × ${clampSize(formFields.height)}`
      : `${clampSize(formFields.width)} × ${clampSize(formFields.height)}`)
  const forkLabel = formatText(
    t(forkIsVideo ? 'studio.stage.forkVideoBadge' : 'studio.stage.forkBadge'),
    { spec: forkSpecText },
  )
  const draftView = form && form.draftView && typeof form.draftView === 'object' ? form.draftView : null
  const isDraftFork = Boolean(
    image
    && !isSpatial3d
    && !showNewDraft
    && !editorOpen
    && !compareOpen
    && !activeJob
    && !importLocked
    && draftView
    && draftView.active
    && draftView.source,
  )
  const forkPresence = usePresence(isDraftFork, 220)

  const currentWidth = Number(image?.width) || 0
  const currentHeight = Number(image?.height) || 0
  const upscaleTooLarge = Boolean(
    currentWidth > 0 && currentHeight > 0 && Math.max(currentWidth, currentHeight) > UPSCALE.maxInputEdge,
  )
  const toolItems = IMAGE_TOOLS.map((tool) => {
    if (tool.id === 'upscale' && upscaleTooLarge) {
      return {
        ...tool,
        label: t(tool.labelKey),
        enabled: false,
        hint: formatText(t('studio.imageTool.upscaleTooLargeDetail'), {
          width: currentWidth,
          height: currentHeight,
          max: UPSCALE.maxInputEdge,
        }),
      }
    }
    return {
      ...tool,
      label: t(tool.labelKey),
      enabled: tool.ready === true,
      hint: tool.ready !== true
        ? t(tool.plannedKey || 'studio.imageTool.planned')
        : '',
    }
  })
  // 草稿状态：关闭编辑态但仍留有已涂蒙版 / 扩图草稿时，给「继续编辑」一个读数。
  const draftHasInk = Boolean(imageTool && imageTool.mask)
    || Boolean(activeTool && activeTool.id === 'outpaint' && imageTool && imageTool.outpaint && imageTool.outpaint.canvas)
  const draftStatusLabel = activeTool && !editorOpen && draftHasInk
    ? formatText(
        t(activeTool.id === 'outpaint' ? 'studio.outpaint.coverage' : 'studio.imageTool.draftStatus'),
        { percent: percentOf(imageTool.coverage) },
      )
    : ''
  const resumeLabel = activeTool ? t('studio.imageTool.resumeDraft') : ''

  /** 工具提交栏 props，由 inpaint / outpaint 画布共用。 */
  const submitProps = {
    t,
    target: imageTool ? imageTool.target : null,
    tool: activeTool,
    // 只列当前工具真正可用的预设，避免选到不支持对应操作的模型：
    // 列全量会让用户选到不支持能力的模型，切换请求被静默拒绝。
    presets: imageTool && Array.isArray(imageTool.toolPresets) ? imageTool.toolPresets : [],
    presetId: imageTool ? imageTool.presetId : '',
    onPresetChange: imageTool ? imageTool.selectPreset : () => {},
    prompt: imageTool ? imageTool.prompt : '',
    onPromptChange: imageTool ? imageTool.setPrompt : () => {},
    strength: imageTool ? imageTool.strength : 0,
    strengthMax: imageTool ? imageTool.strengthMax : 0,
    strengthAuto: imageTool ? imageTool.strengthAuto : false,
    onStrengthChange: imageTool ? imageTool.setStrength : () => {},
    submitting: Boolean(imageTool && imageTool.submitting),
    canSubmit: Boolean(imageTool && imageTool.canSubmit),
    blockedKey: imageTool ? imageTool.submitBlockedKey : '',
    onSubmit: imageTool ? imageTool.submit : () => {},
    // Esc 保留蒙版草稿并收起；扩图底部「取消」丢弃扩图草稿。
    onStash: imageTool ? imageTool.closeTool : () => {},
    onExit: imageTool ? (imageTool.discardTool || imageTool.closeTool) : () => {},
  }

  const target = imageTool ? imageTool.target : null
  const promptPlaceholder = toolPromptPlaceholderOf({
    t,
    toolId: activeTool ? activeTool.id : '',
    targetPrompt: target && target.prompt,
  })
  // 画布编辑器内部有底图尺寸 / 加载态 / 画笔等本地状态：显式挂 key，换底图时整块重建，
  // 避免沿用上一张图的画布尺寸与「已加载」判断（阶段十五 Phase C0）。
  const editorKey = target && target.path ? target.path : 'none'
  useStageTransition(stageRef, editorOpen ? activeTool?.id : compareOpen ? 'compare' : 'view', imageKey,
    Boolean(image && !isVideo && !isSpatial3d && !showNewDraft))
  const outpaintReferenceMaxEdge = imageTool?.preset?.cloud?.outpaint?.maxEdge
    || OUTPAINT_ENGINE.referenceMaxEdge

  const editorNode = editorOpen ? (
    activeTool.form === 'canvas' ? (
      activeTool.id === 'outpaint' ? (
        <OutpaintEditor
          key={editorKey}
          {...submitProps}
          outpaint={imageTool.outpaint}
          referenceMaxEdge={outpaintReferenceMaxEdge}
          coverage={imageTool.coverage}
          onRatioChange={imageTool.setOutpaintRatio}
          onAnchorChange={imageTool.setOutpaintAnchor}
          onCanvasApply={imageTool.applyOutpaintCanvas}
        />
      ) : (
        <MaskEditor
          key={editorKey}
          {...submitProps}
          mask={imageTool.mask}
          coverage={imageTool.coverage}
          lastSubmittedMask={imageTool.lastSubmittedMask}
          onMaskApply={imageTool.applyMask}
          onMaskClear={imageTool.clearMask}
        />
      )
    ) : null
  ) : null

  const localUpscale = imageTool && imageTool.localUpscale ? imageTool.localUpscale : null
  const localUpscaleStage = localUpscale ? String(localUpscale.stage || 'preparing') : ''
  const localUpscaleLabel = localUpscale ? formatLocalUpscaleStage(t, localUpscale) : ''
  const sketchControlEnabled = ui?.experimental?.sketchControl === true
  const lineartCapablePreset = React.useMemo(() => {
    if (!sketchControlEnabled || !controlFeatureEnabled()) return null
    const active = form?.activePreset || null
    if (
      active &&
      supportsControlNetOf(active) &&
      Array.isArray(active.controlNetModes) &&
      active.controlNetModes.includes('lineart')
    ) {
      return active
    }
    const list = Array.isArray(compute?.presets) ? compute.presets : []
    return (
      list.find(
        (preset) =>
          supportsControlNetOf(preset) &&
          Array.isArray(preset.controlNetModes) &&
          preset.controlNetModes.includes('lineart'),
      ) || null
    )
  }, [sketchControlEnabled, form?.activePreset, compute?.presets])

  /** 导入图直达「线稿/草图上色」：切到支持 lineart 的 SDXL 模型并预载控制图。 */
  async function handleColorizeLineart() {
    if (colorizeBusy || !image?.url || !lineartCapablePreset) return
    setColorizeBusy(true)
    try {
      const source = await imageUrlToDataUrl(image.url)
      if (!aliveRef.current) return
      const rendered = await renderControlImage(source, { mode: 'lineart', invert: null })
      if (!aliveRef.current || !rendered) {
        ui?.showToast?.(t('studio.control.processFailed'))
        return
      }
      if (typeof form?.newCreation === 'function') form.newCreation()
      if (
        form?.activePreset?.id !== lineartCapablePreset.id &&
        typeof form?.selectPreset === 'function'
      ) {
        form.selectPreset(lineartCapablePreset.id)
      }
      const defaults = controlDefaultsOf(lineartCapablePreset)
      form?.setControl?.({
        mode: 'lineart',
        image: rendered.image,
        source,
        invert: rendered.invert,
        autoInvert: rendered.autoInvert,
        strength: defaults.strength,
        end: defaults.end,
        width: rendered.width,
        height: rendered.height,
      })
      ui?.showToast?.(t('studio.import.quick.colorizeReady'), 'success')
    } catch {
      if (aliveRef.current) ui?.showToast?.(t('studio.control.processFailed'))
    } finally {
      if (aliveRef.current) setColorizeBusy(false)
    }
  }

  const dock = (
    <>
      {bareImportFamily && !editorOpen && image && !showNewDraft ? (
        <ImportWorkflowBar
          t={t}
          showColorize={sketchControlEnabled}
          colorizeBusy={colorizeBusy}
          canColorize={Boolean(lineartCapablePreset)}
          onErase={() => actions.openImageTool('inpaint', selected)}
          onReplaceBackground={() => actions?.openWorkshop?.(selected, 'cutout')}
          onColorizeLineart={handleColorizeLineart}
        />
      ) : null}
      {localUpscale ? (
        <div className="ofs-local-upscale-status" role="status" aria-live="polite">
          <span className="ofs-local-upscale-label">{localUpscaleLabel}</span>
          <progress
            className="ofs-local-upscale-progress"
            max="100"
            value={Math.max(0, Math.min(100, Number(localUpscale.pct) || 0))}
            aria-label={localUpscaleLabel}
          />
          <button
            type="button"
            className="ofs-local-upscale-cancel"
            disabled={localUpscaleStage === 'saving'}
            onClick={() => imageTool.cancelLocalUpscale()}
          >
            {t('studio.imageTool.localUpscaleCancel')}
          </button>
        </div>
      ) : null}
      <ImageDock
      t={t}
      tools={toolItems}
      activeToolId={activeTool ? activeTool.id : ''}
      editing={editorOpen}
      resumeLabel={resumeLabel}
      draftStatusLabel={draftStatusLabel}
      onOpen={(toolId) => actions.openImageTool(toolId)}
      onResume={() => {
        if (!activeTool) return
        // 用草稿绑定的底图重新进入编辑态，避免用户切过预览后「继续编辑」串到别的作品。
        const target = imageTool.target
        const entry = target
          ? { image: { path: target.path, url: target.url, width: target.width, height: target.height }, item: target.item || null }
          : selected
        actions.openImageTool(activeTool.id, entry)
      }}
      onClose={() => imageTool.closeTool()}
      onReroll={() => actions.reroll(selected)}
      rerollDisabled={bareImportFamily}
      rerollTitle={bareImportFamily ? t('studio.import.rerollDisabled') : t('studio.action.rerollHint')}
      // biome-ignore lint/correctness/useHookAtTopLevel: action handler, not a React hook
      onUseReference={() => actions.useAsReference(selected)}
      onRedrawInForm={() => actions?.redrawInForm?.(selected)}
      onAnimate={
        image && !isVideo && !isSpatial3d && actions && typeof actions.animateImage === 'function'
          ? () => actions.animateImage(selected)
          : undefined
      }
      plannedTitle={t('studio.imageTool.planned')}
      noTargetTitle={t('studio.imageTool.noTarget')}
      // M4.2a 资产工坊：「进工坊」把当前作品带去独立工坊页。
      targetAvailable={Boolean(image) && !showNewDraft}
      onOpenWorkshop={() => {
        if (actions && typeof actions.openWorkshop === 'function') actions.openWorkshop(selected)
      }}
      onMesh3d={() => actions?.openMesh3dCreation?.(selected)}
      onSpatial3dgs={
        ui?.experimental?.spatial3dgs === true &&
        image &&
        !isVideo &&
        !isSpatial3d &&
        actions &&
        typeof actions.runSpatial3dgs === 'function'
          ? () => actions.runSpatial3dgs({ sourcePath: currentImageRelPath || image.path })
          : undefined
      }
      />
    </>
  )

  // 编辑态：画布放进 .ofs-figure（画布按容器宽高换算，不挤小），提交条原地落到舞台下方替代动作坞。
  let content = null
  if (editorOpen) {
    content = (
      <section ref={stageRef} className="ofs-stage" data-view-enter={viewEnter ? 'true' : undefined}>
        {activeTool.form === 'canvas' ? (
          <>
            <figure className="ofs-figure">{editorNode}</figure>
            {activeTool.id === 'outpaint' ? (
              <ToolSubmitBar
                {...submitProps}
                promptPlaceholder={promptPlaceholder}
                maskCoverage={imageTool ? imageTool.coverage : 0}
                metaLabel={t('studio.outpaint.coverage')}
                metaPercent={imageTool ? imageTool.coverage : 0}
              />
            ) : null}
          </>
        ) : null}
        {activeJob ? (
          <div className="ofs-stage-progress" role="status" aria-live="polite">
            <span className="ofs-shimmer" aria-hidden="true" />
            <span className="ofs-progress-label">{progressText}</span>
          </div>
        ) : null}
      </section>
    )
  } else if (ui.panelMode === 'mesh3d' && !isSpatial3d) {
    content = (
      <section ref={stageRef} className="ofs-stage is-mesh3d is-mesh3d-staging" data-view-enter={viewEnter ? 'true' : undefined}>
        <div className="ofs-figure">
          <div className="ofs-print-slot" ref={stagePrintRef}>
            <Mesh3DStage
              t={t}
              ui={ui}
              form={form}
              actions={actions}
              library={library}
              compute={compute}
            />
          </div>
        </div>
      </section>
    )
  } else if (stageJob && (showNewDraft || !image)
    && stageJob.mediaType !== 'video' && stageJob.mediaType !== 'mesh3d' && stageJob.mediaType !== 'spatial3dgs'
    && (!stageJob.tool || stageJob.tool === 'generate')) {
    const fields = stageJob.params || formFields
    const generationIndex = Math.min(stageJob.progress?.done || 0, Math.max(0, (stageJob.progress?.total || 1) - 1))
    const generationKey = `${stageJob.id}:${generationIndex}`
    content = (
      <section ref={stageRef} className="ofs-stage ofs-stage--generating" data-view-enter={viewEnter ? 'true' : undefined}>
        <div className="ofs-figure">
          <GenerationPreview key={generationKey} t={t} job={stageJob}
            sessionState={compute.sessionState} sessionDetail={sessionDetailText}
            ratio={ratioOf(fields.width ?? formFields.width, fields.height ?? formFields.height)}
            onOpenLogs={typeof ui?.openLogs === 'function' ? ui.openLogs : undefined}
            onCancel={typeof compute?.cancelJob === 'function' ? compute.cancelJob : undefined}
            cancelling={isJobCancelling(stageJob, compute?.cancellingIds)}
            onPreviewReady={(preview) => {
              generationPreviewsRef.current.set(generationKey, preview)
              if (generationPreviewsRef.current.size > 8) generationPreviewsRef.current.delete(generationPreviewsRef.current.keys().next().value)
            }} />
        </div>
      </section>
    )
  } else if (showNewDraft) {
    // 显式新建绘图态（阶段十三）：打开工作台默认新建画布；已有历史或显式点过「新建创作」时
    // 显示模糊动态背景 + 取景框，没有历史且未手动点新建时继续展示新手引导（灵感示例 + 云端提示）。
    const stopped = Boolean(compute.status && compute.status.stopped)
    const fields = (form && form.form) || {}
    const preset = (compute.presets || []).find((option) => option && option.id === fields.presetId) || null
    const isVideoDraft = Boolean(
      (preset && preset.mediaType === 'video')
      || fields.mediaType === 'video'
      || (stageJob && stageJob.mediaType === 'video'),
    )
    const refs = referenceListOf(fields.references)
    const frameRatio = isVideoDraft
      ? videoFrameRatioOf(fields, preset, stageJob)
      : ratioOf(fields.width, fields.height)
    const steady = generationSecondsOf(preset, fields.variantId, compute.provider, fields)
    const qualityTiming = activeQualityModeOf(preset, fields.variantId) === 'quality'
    const videoModeLabel = refs.length >= 2
      ? t('studio.stage.videoModeTransition')
      : refs.length === 1
        ? t('studio.stage.videoModeFirst')
        : t('studio.stage.videoModeText')
    const videoDurationLabel = preset?.video?.supportsDuration === true
      ? formatText(t('studio.video.seconds'), {
          seconds: Number.isFinite(Number(fields.duration))
            ? Math.round(Number(fields.duration))
            : (preset?.video?.duration?.default ?? 5),
        })
      : t('studio.preset.videoFixed')
    const videoSpecHud = [
      refs.length > 0 ? t('studio.video.followFirstFrame') : (fields.ratio || preset?.video?.defaultRatio || '16:9'),
      videoDurationLabel,
      fields.resolution || preset?.video?.defaultResolution || '',
    ].filter(Boolean).join(' · ')
    const videoDraftHintText = refs.length >= 2
      ? t('studio.stage.videoDraftTransitionHint')
      : refs.length === 1
        ? t('studio.stage.videoDraftFirstHint')
        : t('studio.stage.videoDraftHint')
    const inspireList = isVideoDraft ? VIDEO_INSPIRE_KEYS : INSPIRE_KEYS
    // 续写上下文：草稿卡与当前首帧路径对齐时才算「续写第 N 段」，否则是普通「转视频」。
    const continuation = isVideoDraft ? continuationOf({ references: refs, draft: stripDraft }) : null
    const lockedFrames = isVideoDraft && refs.length > 0
    const draftExecuting = Boolean(draftCard.pending || stageJob)
    // 状态以草稿卡自己为准：只有它挂着自己的在途任务 id 才是「生成中」，
    // 不能因为别的画布有排队任务就把仍在编辑的草稿标成生成中。
    const stripDraftStatus = stripDraft?.jobId ? 'generating' : stripDraft?.status
    // 锁入首帧 / 尾帧后绝不落回灵感墙：灵感墙只在「没有锁帧、没有任务」的空草稿时出现。
    const showVisualInspiration = ui.panelMode !== 'chat'
      && !draftExecuting
      && !lockedFrames
      && !draftCard.draftFrom
    content = (
      <section ref={stageRef} className={`ofs-stage ofs-stage--draft${isVideoDraft ? ' is-video-mode' : ''}`} data-view-enter={viewEnter ? 'true' : undefined}>
        {showVisualInspiration ? (
          <div className="ofs-figure ofs-figure--draft ofs-figure--inspire">
            <InspirationWall
              t={t}
              mediaType={isVideoDraft ? 'video' : 'image'}
              stopped={stopped}
              fallbackKeys={inspireList}
              presets={compute.presets}
              activePreset={compute.activePreset}
              provider={compute.provider}
              configuredProviders={compute.configuredProviders}
              onSwitchProvider={compute.switchProvider}
              onUseText={useInspiration}
              onApplyItem={applyInspirationItem}
              onApplyLora={form?.patchForm ? (nextLora) => form.patchForm({ styleLora: nextLora }) : undefined}
              onSelectPreset={form?.selectPreset}
              onCatalogChanged={compute?.refreshState}
              onOpenSettings={ui?.openSettings}
              onApplyWithFirstFrame={isVideoDraft ? applyVideoInspirationCover : undefined}
              onToast={ui?.notify}
            />
          </div>
        ) : (
        <div className="ofs-figure ofs-figure--draft">
          <div className="ofs-draft-backdrop" aria-hidden="true" />
          <div
            className={`ofs-frame ofs-frame--draft${isVideoDraft ? ' ofs-frame--video' : ''}`}
            data-exposing={stageJob || draftCard.pending ? 'true' : undefined}
            style={{ '--ofs-frame-r': String(frameRatio) }}
          >
            {/* 换纸：裁切标记随外框比例过渡自然滑移，不再重挂载闪动。 */}
            <span className="ofs-marks" aria-hidden="true">
              <span />
              <span />
              <span />
              <span />
            </span>
            <div className="ofs-frame-body">
              {isVideoDraft && !lockedFrames ? (
                <div className="ofs-video-hud">
                  <span className="ofs-video-hud-mode">
                    <Icon name="film" size={12} />
                    {videoModeLabel}
                  </span>
                  <span className="ofs-video-hud-spec">{videoSpecHud}</span>
                </div>
              ) : null}
              {isVideoDraft && draftExecuting ? (
                <VideoWaitingMonitor
                  t={t}
                  job={stageJob}
                  statusText={stageProgressText}
                  firstFrameUrl={waitingFirstFrameUrl}
                  onOpenLogs={typeof ui?.openLogs === 'function' ? ui.openLogs : undefined}
                  onCancel={typeof compute?.cancelJob === 'function' ? compute.cancelJob : undefined}
                  cancelling={isJobCancelling(stageJob, compute?.cancellingIds)}
                />
              ) : isVideoDraft && lockedFrames ? (
                <VideoDraftStage
                  t={t}
                  frames={{
                    firstFrame: refs[0] ? { url: refs[0].url, name: refs[0].name || refs[0].path } : null,
                    lastFrame: refs[1] ? { url: refs[1].url, name: refs[1].name || refs[1].path } : null,
                  }}
                  modeLabel={videoModeLabel}
                  specHud={videoSpecHud}
                  continuation={continuation}
                  executing={false}
                  backAvailable={shotStrip.length > 0}
                  backShotNumber={shotStrip.length}
                  onBackToShot={backToPreviousShot}
                  onFocusPrompt={requestPromptFocus}
                  onOpenShotStrip={backToPreviousShot}
                />
              ) : (
                <div className="ofs-empty-card ofs-draft-blank">
                  <p className="ofs-empty-title">
                    {t(isVideoDraft ? 'studio.stage.videoDraftTitle' : stageJob?.status === 'running'
                      ? 'studio.stage.draftRunningTitle' : draftCard.pending || stageJob
                        ? 'studio.stage.draftQueuedTitle' : 'studio.stage.newDraftTitle')}
                  </p>
                  <p className="ofs-muted">
                    {draftCard.pending || stageJob
                      ? t(isVideoDraft ? 'studio.stage.videoDraftPending' : 'studio.stage.newDraftPending')
                      : (stopped ? t('studio.stage.stoppedHint') : (isVideoDraft ? videoDraftHintText : t('studio.stage.newDraftHint')))}
                  </p>
                  {/* 阶段十五 A1：点草稿卡恢复后，取景框注明草稿的来源作品（§6.1.4）。 */}
                  {draftCard.draft === true && draftCard.draftFrom ? (
                    <p className="ofs-draft-source">
                      {formatText(t('studio.stage.draftFrom'), { prompt: draftCard.draftFrom })}
                    </p>
                  ) : null}
                  {ui.panelMode !== 'chat' && !draftCard.pending && !stageJob && !draftCard.prompt ? (
                    <InspirationPicker t={t} keys={inspireList} onUse={useInspiration} />
                  ) : null}
                  {!draftCard.pending && !stageJob && (steady !== null || qualityTiming) ? (
                    <p className="ofs-exposure">
                      <span className="ofs-exposure-rule" aria-hidden="true" />
                      {steady !== null ? <>{t('studio.stage.steady')} {formatSeconds(t, steady)}</> : t('studio.qualityMode.timeUnknown')}
                      <span className="ofs-exposure-rule" aria-hidden="true" />
                    </p>
                  ) : null}

                  {/* 进行中：进度胶囊排进引导文案下方（而不是浮在正中压住句子）。 */}
                  {stageJob ? (
                    <div className="ofs-stage-progress is-flow" role="status" aria-live="polite">
                      <span className="ofs-shimmer" aria-hidden="true" />
                      <span className="ofs-progress-label">{stageProgressText}</span>
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          </div>
        </div>
        )}
        {/* 接力条跨态可见：已有接力链或续写草稿时展示，空草稿态不挂无效的「从尾帧续写」入口。 */}
        {isVideoDraft && (shotStripOpen || shotStrip.length > 0 || Boolean(stripDraft)) ? (
          <ShotStrip
            t={t}
            open={shotStripOpen}
            shots={shotStrip}
            activePath={shotStrip[shotStrip.length - 1]?.path || ''}
            sequentialPlaying={false}
            extendBusy={extendBusy}
            concatBusy={concatBusy}
            draft={stripDraft ? { ...stripDraft, status: stripDraftStatus } : null}
            mode="draft"
            onOpen={() => openShotStripWithShot(shotStrip[shotStrip.length - 1]?.entry)}
            onExtend={extendFromLastFrame}
            onPickShots={openShotPicker}
            onSelectShot={openShotPreview}
            onMoveShot={moveShotStrip}
            onRemoveShot={removeShotStrip}
            onOpenDraft={openDraftFromStrip}
            onDismissDraft={dismissStripDraft}
            onToggleSequential={() => setSequentialPlaying(!sequentialPlaying)}
            onConcat={handleConcatShots}
            onClose={exitShotStrip}
          />
        ) : null}
        {!isVideoDraft ? (
          <div className="ofs-stage-draft-dock" aria-label={t('studio.imageTool.groupLabel')}>
            {dock}
          </div>
        ) : null}
      </section>
    )
  } else if (!image) {
    // 手动关闭云端后不能再说「点击生成即可出图」：生成会被宿主拒绝，先提示唤醒。
    const stopped = Boolean(compute.status && compute.status.stopped)
    // 等待出图时取景框按这次任务的尺寸画；空闲时按当前表单比例画。
    const jobParams = (stageJob && stageJob.params) || {}
    const fields = (form && form.form) || {}
    const preset = (compute.presets || []).find((option) => option && option.id === fields.presetId) || null
    const isVideoDraft = Boolean(
      (preset && preset.mediaType === 'video')
      || fields.mediaType === 'video'
      || (stageJob && stageJob.mediaType === 'video'),
    )
    const refs = referenceListOf(fields.references)
    const frameRatio = isVideoDraft
      ? videoFrameRatioOf(fields, preset, stageJob)
      : ratioOf(jobParams.width || fields.width, jobParams.height || fields.height)
    // 曝光单：这台机器在这个预设上大概多久出一张，先给个准话再让人点生成。
    const steady = generationSecondsOf(preset, fields.variantId, compute.provider, fields)
    const qualityTiming = activeQualityModeOf(preset, fields.variantId) === 'quality'
    const videoModeLabel = refs.length >= 2
      ? t('studio.stage.videoModeTransition')
      : refs.length === 1
        ? t('studio.stage.videoModeFirst')
        : t('studio.stage.videoModeText')
    const videoDurationLabel = preset?.video?.supportsDuration === true
      ? formatText(t('studio.video.seconds'), {
          seconds: Number.isFinite(Number(fields.duration))
            ? Math.round(Number(fields.duration))
            : (preset?.video?.duration?.default ?? 5),
        })
      : t('studio.preset.videoFixed')
    const videoSpecHud = [
      refs.length > 0 ? t('studio.video.followFirstFrame') : (fields.ratio || preset?.video?.defaultRatio || '16:9'),
      videoDurationLabel,
      fields.resolution || preset?.video?.defaultResolution || '',
    ].filter(Boolean).join(' · ')
    const videoDraftHintText = refs.length >= 2
      ? t('studio.stage.videoDraftTransitionHint')
      : refs.length === 1
        ? t('studio.stage.videoDraftFirstHint')
        : t('studio.stage.videoDraftHint')
    const inspireList = isVideoDraft ? VIDEO_INSPIRE_KEYS : INSPIRE_KEYS
    // 与草稿舞台同一口径：只要视频草稿已锁入首帧，就不落回灵感墙（提交后的等待态
    // 仍交给 VideoWaitingMonitor，这里只在空闲时换锁帧舞台）。
    const lockedFrames = isVideoDraft && refs.length > 0
    const showVisualInspiration = !stageJob && !lockedFrames && ui.panelMode !== 'chat'
    const continuation = isVideoDraft ? continuationOf({ references: refs, draft: stripDraft }) : null
    content = (
      <section ref={stageRef} className={`ofs-stage${isVideoDraft ? ' is-video-mode' : ''}`} data-view-enter={viewEnter ? 'true' : undefined}>
        {showVisualInspiration ? (
          <div className="ofs-figure ofs-figure--empty ofs-figure--inspire">
            <InspirationWall
              t={t}
              mediaType={isVideoDraft ? 'video' : 'image'}
              stopped={stopped}
              fallbackKeys={inspireList}
              presets={compute.presets}
              activePreset={compute.activePreset}
              provider={compute.provider}
              configuredProviders={compute.configuredProviders}
              onSwitchProvider={compute.switchProvider}
              onUseText={useInspiration}
              onApplyItem={applyInspirationItem}
              onApplyLora={form?.patchForm ? (nextLora) => form.patchForm({ styleLora: nextLora }) : undefined}
              onSelectPreset={form?.selectPreset}
              onCatalogChanged={compute?.refreshState}
              onOpenSettings={ui?.openSettings}
              onApplyWithFirstFrame={isVideoDraft ? applyVideoInspirationCover : undefined}
              onToast={ui?.notify}
            />
          </div>
        ) : (
        <div className="ofs-figure ofs-figure--empty">
          <div
            className={`ofs-frame${isVideoDraft ? ' ofs-frame--video' : ''}`}
            data-exposing={stageJob ? 'true' : undefined}
            style={{ '--ofs-frame-r': String(frameRatio) }}
          >
            {/* 换纸：裁切标记随外框比例过渡自然滑移，不再重挂载闪动。 */}
            <span className="ofs-marks" aria-hidden="true">
              <span />
              <span />
              <span />
              <span />
            </span>

            <div className="ofs-frame-body">
              {isVideoDraft && !lockedFrames ? (
                <div className="ofs-video-hud">
                  <span className="ofs-video-hud-mode">
                    <Icon name="film" size={12} />
                    {videoModeLabel}
                  </span>
                  <span className="ofs-video-hud-spec">{videoSpecHud}</span>
                </div>
              ) : null}
              {isVideoDraft && stageJob ? (
                  <VideoWaitingMonitor
                    t={t}
                    job={stageJob}
                    statusText={stageProgressText}
                    firstFrameUrl={waitingFirstFrameUrl}
                    onOpenLogs={typeof ui?.openLogs === 'function' ? ui.openLogs : undefined}
                    onCancel={typeof compute?.cancelJob === 'function' ? compute.cancelJob : undefined}
                    cancelling={isJobCancelling(stageJob, compute?.cancellingIds)}
                  />
              ) : isVideoDraft && lockedFrames ? (
                <VideoDraftStage
                  t={t}
                  frames={{
                    firstFrame: refs[0] ? { url: refs[0].url, name: refs[0].name || refs[0].path } : null,
                    lastFrame: refs[1] ? { url: refs[1].url, name: refs[1].name || refs[1].path } : null,
                  }}
                  modeLabel={videoModeLabel}
                  specHud={videoSpecHud}
                  continuation={continuation}
                  executing={false}
                  backAvailable={shotStrip.length > 0}
                  backShotNumber={shotStrip.length}
                  onBackToShot={backToPreviousShot}
                  onFocusPrompt={requestPromptFocus}
                  onOpenShotStrip={backToPreviousShot}
                />
              ) : stageJob ? null : (
                <div className="ofs-empty-card">
                  <p className="ofs-empty-title">{t(isVideoDraft ? 'studio.stage.videoDraftTitle' : 'studio.stage.empty')}</p>
                  <p className="ofs-muted">{stopped ? t('studio.stage.stoppedHint') : (isVideoDraft ? videoDraftHintText : t('studio.stage.emptyHint'))}</p>
                  {ui.panelMode !== 'chat' ? <InspirationPicker t={t} keys={inspireList} onUse={useInspiration} /> : null}
                  {steady !== null || qualityTiming ? (
                    <p className="ofs-exposure">
                      <span className="ofs-exposure-rule" aria-hidden="true" />
                      {steady !== null ? <>{t('studio.stage.steady')} {formatSeconds(t, steady)}</> : t('studio.qualityMode.timeUnknown')}
                      <span className="ofs-exposure-rule" aria-hidden="true" />
                    </p>
                  ) : null}
                </div>
              )}
            </div>
          </div>

          {stageJob && !isVideoDraft ? (
            <div className="ofs-stage-progress is-inside" role="status" aria-live="polite">
              <span className="ofs-shimmer" aria-hidden="true" />
              <span className="ofs-progress-label">{stageProgressText}</span>
            </div>
          ) : null}
        </div>
        )}
      </section>
    )
  }

  // 作品分支：相纸 + 玻璃按钮 + 动作坞。带 sourceImage 的派生作品可切「对比原图」拉帘，
  // 打开时用 CompareSlider 原位替代相纸（放大 / 收藏 / 复制路径按钮保持可用）。
  if (!content) {
    const favorite = isFavorite(image.path || image.file)
    // 「复制文件路径」要给绝对路径：历史条目里带 absolute，老记录退回相对路径。
    const copyTarget = image.absolute || image.path || image.file
    const bridge = desktop()
    const canRevealFile = Boolean(image.absolute && bridge && typeof bridge.showItemInFolder === 'function')
    const hasDeclaredSize = Number(image.width) > 0 && Number(image.height) > 0
    const printRatio = hasDeclaredSize
      ? ratioOf(image.width, image.height)
      : isVideo
        ? (videoIntrinsicRatio?.key === imageKey ? videoIntrinsicRatio.value : 16 / 9)
        : 1
    const videoReady = isVideo && videoReadyKey === imageKey
    const handleVideoReady = (event) => {
      const el = event?.currentTarget
      if (el && !hasDeclaredSize && el.videoWidth > 0 && el.videoHeight > 0) {
        setVideoIntrinsicRatio({ key: imageKey, value: el.videoWidth / el.videoHeight })
      }
      setVideoReadyKey(imageKey)
    }
    // 刚落定的图才播一次显影；翻历史作品直接陈列。
    if (developingImageRef.current.key !== imageKey) {
      developingImageRef.current = { key: imageKey, value: isFreshItem(item, now) && !developedRef.current.has(imageKey) }
    }
    const developing = developingImageRef.current.value
    const resultIndex = Math.max(0, item?.images?.findIndex(entry => (entry.path || entry.file) === (image.path || image.file)) ?? 0)
    const arrivedPreview = developing ? generationPreviewsRef.current.get(`${item?.jobId}:${resultIndex}`) : null

    content = (
      <section ref={stageRef} className={isSpatial3d ? 'ofs-stage is-mesh3d' : isDraftFork ? 'ofs-stage is-draft-fork' : 'ofs-stage'} data-view-enter={viewEnter ? 'true' : undefined}>
        <figure className={isDraftFork ? 'ofs-figure is-draft-fork' : 'ofs-figure'} style={isDraftFork ? { '--ofs-fork-preview-r': String(forkRatio) } : undefined}>
          <div className="ofs-print-slot" ref={stagePrintRef}>
            {isMesh3d ? (
              <Mesh3DViewer
                key={imageKey}
                image={image}
                t={t}
                onPreviewSaved={() => library.loadHistory?.()}
                onReflow={(kind, captured, entry) => {
                  if (kind === 'depth') {
                    // 深度图直接进 ControlNet depth 槽（含「当前预设不支持时自动切预设」）。
                    return Boolean(
                      // biome-ignore lint/correctness/useHookAtTopLevel: action handler, not a React hook
                      actions?.useMesh3dCaptureAsControl?.({
                        dataUrl: captured?.dataUrl,
                        width: captured?.width,
                        height: captured?.height,
                      }),
                    )
                  }
                  // 法线 / 参考图：先导入成作品，再放进 2D 参考图槽。
                  if (!entry?.image) return false
                  // biome-ignore lint/correctness/useHookAtTopLevel: action handler, not a React hook
                  return Boolean(actions?.useAsReference?.(entry))
                }}
                onPaint={({ meshPath }) =>
                  actions?.runMesh3dPaint?.({
                    meshPath,
                    // 源图沿用作品血统：贴图参考必须还是同一张图。
                    sourcePath:
                      (typeof item?.sourceImage === 'string' && item.sourceImage.trim()) ||
                      (typeof item?.params?.sourceImage === 'string' && item.params.sourceImage.trim()) ||
                      '',
                  })
                }
              />
            ) : isSpatial3dgs ? (
              <Spatial3DGSViewer
                key={imageKey}
                image={image}
                t={t}
                onPreviewSaved={() => library.loadHistory?.()}
              />
            ) : compareOpen && compareUrl ? (
              <CompareSlider
                // 拉帘内部有分隔线位置等本地状态：换作品时按图路径重建，不沿用上一张的分隔位置。
                key={imageKey}
                t={t}
                beforeUrl={compareUrl}
                afterUrl={image.url}
                beforeContent={compareContent}
                beforeLabel={t('studio.compare.before')}
                afterLabel={t('studio.compare.after')}
                ratio={printRatio}
              />
            ) : isVideo ? (
              <div
                key={imageKey}
                className="ofs-print ofs-print--video"
                data-video-ready={videoReady ? 'true' : undefined}
                style={{ '--ofs-print-r': String(printRatio) }}
              >
                <video
                  ref={videoRef}
                  className="ofs-video"
                  src={image.url}
                  controls={videoReady}
                  autoPlay
                  loop={!sequentialPlaying}
                  onLoadedMetadata={handleVideoReady}
                  onLoadedData={handleVideoReady}
                  onCanPlay={handleVideoReady}
                  onError={handleVideoReady}
                  onEnded={handleVideoEnded}
                  playsInline
                  preload="metadata"
                />
                {!videoReady ? <span className="ofs-video-loading" aria-hidden="true" /> : null}
              </div>
            ) : (
              // 相纸是容器而非按钮：归因叠层要能接管指针，所以放大由铺满画面的
              // 透明按钮承担，两者是兄弟节点，不再产生 button 内嵌交互元素。
              <div
                key={imageKey}
                className={arrivedPreview ? 'ofs-print is-preview-complete' : developing ? 'ofs-print is-developing' : 'ofs-print'}
                data-no-swap={suppressSwap ? 'true' : undefined}
                style={{ '--ofs-print-r': String(printRatio) }}
                onPointerEnter={
                  inspectAttribution
                  && attributionImagePath === currentImageRelPath
                  && decodedAttrTokens.length > 0
                    ? () => {
                        if (lockedAttrTokenIndexRef.current >= 0) return
                        attrHoveringRef.current = true
                        attrPreHoverIndexRef.current = activeAttrTokenIndexRef.current
                      }
                    : undefined
                }
                onPointerMove={
                  inspectAttribution
                  && attributionImagePath === currentImageRelPath
                  && decodedAttrTokens.length > 0
                    ? (event) => {
                        if (lockedAttrTokenIndexRef.current >= 0) return
                        if (event.target instanceof Element && event.target.closest('.ofs-attribution-hud')) {
                          return
                        }
                        if (!attrHoveringRef.current) {
                          attrHoveringRef.current = true
                          attrPreHoverIndexRef.current = activeAttrTokenIndexRef.current
                        }
                        const rectEl = printImageRef.current || event.currentTarget
                        const rect = rectEl.getBoundingClientRect()
                        if (!rect.width || !rect.height) return
                        const nx = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width))
                        const ny = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height))
                        attrHoverPointRef.current = { nx, ny }
                        if (attrHoverRafRef.current != null) return
                        attrHoverRafRef.current = window.requestAnimationFrame(() => {
                          attrHoverRafRef.current = null
                          if (lockedAttrTokenIndexRef.current >= 0) return
                          const pt = attrHoverPointRef.current
                          if (!pt) return
                          const hits = topTokensAtPoint(decodedAttrTokens, pt.nx, pt.ny, attrGrid, 1, 0.22)
                          if (hits.length > 0 && hits[0].index !== activeAttrTokenIndexRef.current) {
                            setActiveAttrTokenIndex(hits[0].index)
                          }
                        })
                      }
                    : undefined
                }
                onPointerLeave={
                  inspectAttribution
                  && attributionImagePath === currentImageRelPath
                  && decodedAttrTokens.length > 0
                    ? () => {
                        if (attrHoverRafRef.current != null) {
                          window.cancelAnimationFrame(attrHoverRafRef.current)
                          attrHoverRafRef.current = null
                        }
                        attrHoverPointRef.current = null
                        if (!attrHoveringRef.current) return
                        attrHoveringRef.current = false
                        if (lockedAttrTokenIndexRef.current >= 0) return
                        const fallback = attrPreHoverIndexRef.current >= 0
                          ? attrPreHoverIndexRef.current
                          : defaultAttrTokenIndex
                        if (fallback >= 0 && fallback !== activeAttrTokenIndexRef.current) {
                          setActiveAttrTokenIndex(fallback)
                        }
                      }
                    : undefined
                }
              >
                {arrivedPreview ? <img src={arrivedPreview.url} alt="" aria-hidden="true" className="ofs-completion-preview" draggable={false} /> : null}
                <img ref={printImageRef} src={image.url} alt={prompt || image.file || t('studio.image.alt')} className="ofs-image" draggable={false}
                  onLoad={(event) => {
                    event.currentTarget.parentElement?.setAttribute('data-image-ready', 'true')
                    developedRef.current.add(imageKey)
                    if (developedRef.current.size > 120) developedRef.current.delete(developedRef.current.values().next().value)
                    const from = zoom ? takeWorkMotion(imageKey) : null
                    if (zoom) {
                      zoomOriginRef.current = { element: event.currentTarget, rect: from || imageRect(event.currentTarget) }
                      if (!zoomOpenerRef.current) {
                        zoomOpenerRef.current = event.currentTarget.parentElement?.querySelector('.ofs-print-open') ?? null
                      }
                    }
                  }}
                  onError={(event) => {
                    event.currentTarget.parentElement?.setAttribute('data-image-ready', 'true')
                  }} />
                <button
                  type="button"
                  className={`ofs-print-open${attrAltPressed ? ' is-alt-pick' : ''}`}
                  onClick={(event) => {
                    if (
                      event.altKey
                      && attributionImagePath === currentImageRelPath
                      && decodedAttrTokens.length > 0
                    ) {
                      event.preventDefault()
                      event.stopPropagation()
                      const rectEl = printImageRef.current || event.currentTarget
                      const rect = rectEl.getBoundingClientRect()
                      if (!rect.width || !rect.height) return
                      const nx = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width))
                      const ny = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height))
                      let hits = topTokensAtPoint(decodedAttrTokens, nx, ny, attrGrid, 1, 0.22)
                      if (hits.length === 0) {
                        hits = topTokensAtPoint(decodedAttrTokens, nx, ny, attrGrid, 1, 0.05)
                      }
                      if (hits.length > 0) {
                        const hit = hits[0]
                        attrPreHoverIndexRef.current = hit.index
                        setLockedAttrTokenIndex(-1)
                        setActiveAttrTokenIndex(hit.index)
                        pickAttributionSpan({ from: hit.token.from, to: hit.token.to })
                      }
                      return
                    }
                    openZoom()
                  }}
                  title={t('studio.stage.zoom')}
                  aria-label={t('studio.stage.zoom')}
                />
                {attributionImagePath === currentImageRelPath && attributionData ? (
                  <AttributionOverlay
                    attribution={attributionData}
                    activeTokenIndex={activeAttrTokenIndex}
                    inspectMode={inspectAttribution}
                  />
                ) : null}
                {inspectAttribution
                && attributionImagePath === currentImageRelPath
                && activeAttrTokenIndex >= 0
                && Array.isArray(attributionData?.tokens)
                && attributionData.tokens[activeAttrTokenIndex] ? (
                  (() => {
                    const activeToken = attributionData.tokens[activeAttrTokenIndex]
                    const scoreText = Number.isFinite(activeToken.peak)
                      ? activeToken.peak.toFixed(2)
                      : '0.00'
                    return (
                      <button
                        type="button"
                        className="ofs-attribution-hud"
                        onClick={(event) => {
                          event.stopPropagation()
                          pickAttributionSpan({ from: activeToken.from, to: activeToken.to })
                        }}
                        title={t('studio.attribution.hudHint')}
                        aria-label={formatText(t('studio.attribution.hudLabel'), {
                          token: activeToken.text,
                          score: scoreText,
                        })}
                      >
                        <span className="ofs-attribution-hud-dot" aria-hidden="true" />
                        <span className="ofs-attribution-hud-text">{activeToken.text}</span>
                        <span className="ofs-attribution-hud-score">{scoreText}</span>
                      </button>
                    )
                  })()
                ) : null}
              </div>
            )}

            {inspectAttribution
            && attributionImagePath === currentImageRelPath
            && (attributionClauses.length > 0 || decodedAttrTokens.length > 0) ? (
              <div
                className="ofs-attribution-strip"
                role="toolbar"
                aria-label={t('studio.attribution.inspect')}
              >
                <div className="ofs-attribution-strip-list">
                  {(attributionClauses.length > 0
                    ? attributionClauses.map((clause, idx) => {
                        const tokenIdx = decodedAttrTokens.findIndex(
                          (tok) => tok.from <= clause.to && tok.to >= clause.from,
                        )
                        const scoreVal =
                          typeof clause.score === 'number' && Number.isFinite(clause.score)
                            ? clause.score
                            : null
                        const status = clause.visualStatus || 'unknown'
                        return {
                          key: `${clause.from}-${clause.to}-${idx}`,
                          text: clause.text,
                          from: clause.from,
                          to: clause.to,
                          tokenIdx,
                          status,
                          scoreText: scoreVal !== null ? scoreVal.toFixed(2) : '—',
                          detail: clause.detail || clause.text,
                        }
                      })
                    : decodedAttrTokens.map((tok, idx) => {
                        const scoreVal =
                          typeof tok.peak === 'number' && Number.isFinite(tok.peak)
                            ? tok.peak
                            : null
                        const status =
                          scoreVal === null
                            ? 'unknown'
                            : scoreVal >= 0.72
                              ? 'hit'
                              : scoreVal >= 0.45
                                ? 'partial'
                                : 'miss'
                        return {
                          key: `${tok.from}-${tok.to}-${idx}`,
                          text: tok.text,
                          from: tok.from,
                          to: tok.to,
                          tokenIdx: idx,
                          status,
                          scoreText: scoreVal !== null ? scoreVal.toFixed(2) : '—',
                          detail: tok.text,
                        }
                      })
                  ).map((chip) => {
                    const isActive = chip.tokenIdx >= 0 && chip.tokenIdx === activeAttrTokenIndex
                    const isLocked = chip.tokenIdx >= 0 && chip.tokenIdx === lockedAttrTokenIndex
                    return (
                      <button
                        key={chip.key}
                        type="button"
                        className={`ofs-attribution-chip is-${chip.status}${isActive ? ' is-active' : ''}${isLocked ? ' is-locked' : ''}`}
                        title={chip.detail}
                        aria-pressed={isLocked}
                        onClick={() => {
                          if (chip.tokenIdx >= 0) {
                            setLockedAttrTokenIndex(isLocked ? -1 : chip.tokenIdx)
                          }
                          pickAttributionSpan({ from: chip.from, to: chip.to })
                        }}
                      >
                        <span className="ofs-attribution-chip-dot" aria-hidden="true" />
                        <span className="ofs-attribution-chip-text">{chip.text}</span>
                        <span className="ofs-attribution-chip-score">{chip.scoreText}</span>
                      </button>
                    )
                  })}
                </div>
                <button
                  type="button"
                  className="ofs-attribution-strip-refresh"
                  onClick={() => void togglePromptAttribution(true)}
                  disabled={evaluatingAttribution}
                  title={t('studio.attribution.rerun')}
                  aria-label={t('studio.attribution.rerun')}
                >
                  <Icon name="reroll" size={13} />
                </button>
              </div>
            ) : null}

            <div className="ofs-figure-tools">
              {!isSpatial3d && !isVideo && currentImageRelPath ? (
                <button
                  type="button"
                  className={`ofs-glass-btn${inspectAttribution ? ' is-on' : ''}${evaluatingAttribution ? ' is-busy' : ''}`}
                  onClick={() => void togglePromptAttribution()}
                  disabled={evaluatingAttribution}
                  title={
                    evaluatingAttribution
                      ? t('studio.attribution.evaluating')
                      : t('studio.attribution.inspect')
                  }
                  aria-label={
                    evaluatingAttribution
                      ? t('studio.attribution.evaluating')
                      : t('studio.attribution.inspect')
                  }
                  aria-busy={evaluatingAttribution || undefined}
                  aria-pressed={inspectAttribution}
                >
                  <Icon name="scan" size={16} />
                </button>
              ) : null}
              {!isSpatial3d && !isVideo && evaluatingAttribution ? (
                <button
                  type="button"
                  className="ofs-glass-btn is-cancel"
                  onClick={cancelPromptAttribution}
                  title={t('studio.attribution.cancel')}
                  aria-label={t('studio.attribution.cancel')}
                >
                  <Icon name="close" size={14} />
                </button>
              ) : null}
              {!isSpatial3d && compareUrl && setCompareOpen ? (
                <button
                  type="button"
                  className={compareOpen ? 'ofs-glass-btn is-on' : 'ofs-glass-btn'}
                  onClick={() => setCompareOpen(!compareOpen)}
                  title={t('studio.compare.toggle')}
                  aria-label={t('studio.compare.toggle')}
                  aria-pressed={compareOpen}
                >
                  <Icon name="images" size={16} />
                </button>
              ) : null}
              {!isSpatial3d ? <button type="button" className="ofs-glass-btn" onClick={openZoom} title={t('studio.stage.zoom')} aria-label={t('studio.stage.zoom')}>
                <Icon name="expand" size={16} />
              </button> : null}
              <button
                type="button"
                className="ofs-glass-btn"
                data-copied={copiedPath ? 'true' : undefined}
                onClick={() => {
                  copyPath(copyTarget)
                  setCopiedPath(true)
                  if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
                  copyTimerRef.current = setTimeout(() => setCopiedPath(false), 1400)
                }}
                title={t('studio.action.copyPath')}
                aria-label={t('studio.action.copyPath')}
              >
                <Icon name={copiedPath ? 'check' : 'copy'} size={16} />
              </button>
              {canRevealFile ? (
                <button
                  type="button"
                  className="ofs-glass-btn"
                  onClick={() => bridge.showItemInFolder(image.absolute)}
                  title={t('studio.action.revealFile')}
                  aria-label={t('studio.action.revealFile')}
                >
                  <Icon name="folder" size={16} />
                </button>
              ) : null}
              <button
                type="button"
                className={favorite ? 'ofs-glass-btn is-on' : 'ofs-glass-btn'}
                data-just-starred={starPop ? 'true' : undefined}
                onClick={() => {
                  if (!favorite) {
                    setStarPop(true)
                    if (starTimerRef.current) clearTimeout(starTimerRef.current)
                    starTimerRef.current = setTimeout(() => setStarPop(false), 420)
                  } else {
                    setStarPop(false)
                  }
                  toggleFavorite(image.path || image.file)
                }}
                title={favorite ? t('studio.action.favorited') : t('studio.action.favorite')}
                aria-label={favorite ? t('studio.action.favorited') : t('studio.action.favorite')}
                aria-pressed={favorite}
              >
                <Icon name={favorite ? 'starFilled' : 'star'} size={16} />
              </button>
            </div>
          </div>

          {forkPresence.mounted ? (
            <div
              className="ofs-fork-frame"
              data-exiting={forkPresence.exiting ? 'true' : undefined}
              style={{ '--ofs-fork-r': String(forkRatio) }}
              aria-hidden="true"
            >
              <span className="ofs-marks">
                <span />
                <span />
                <span />
                <span />
              </span>
              <span className="ofs-fork-badge">
                <span className="ofs-fork-badge-dot" />
                {forkLabel}
              </span>
            </div>
          ) : null}

          {/* 视频抽帧（M4.2）：取出的帧会落成一张普通作品，可直接当参考图 / 底图继续加工。
              纯渲染进程完成，Host 不需要 ffmpeg。 */}
          {isVideo ? (
            <div className="ofs-video-tools" role="group" aria-label={t('studio.video.captureGroup')}>
              {(['first', 'last']).map((phase) => (
                <button
                  key={phase}
                  type="button"
                  className="ofs-video-capture"
                  aria-busy={captureBusy === phase ? 'true' : undefined}
                  disabled={captureBusy !== ''}
                  onClick={() => captureFrame(phase)}
                >
                  <Icon name="film" size={13} />
                  {captureBusy === phase
                    ? t('studio.video.capturing')
                    : t(phase === 'last' ? 'studio.video.captureLast' : 'studio.video.captureFirst')}
                </button>
              ))}
            </div>
          ) : null}

          {activeJob ? (
            <div className="ofs-stage-progress" role="status" aria-live="polite">
              <span className="ofs-shimmer" aria-hidden="true" />
              <span className="ofs-progress-label">{progressText}</span>
            </div>
          ) : null}
        </figure>

        <div className="ofs-stage-foot">
          {bareImportFamily && !isSpatial3d ? (
            <p className="ofs-stage-prompt is-import" title={prompt || image.file || undefined}>
              <span className="ofs-stage-import-badge">
                <Icon name="image" size={12} />
                {t('studio.gallery.imported')}
              </span>
              <span>{prompt || image.file}</span>
            </p>
          ) : (
            <p className="ofs-stage-prompt" title={prompt || undefined}>{prompt}</p>
          )}
          <div className="ofs-stage-meta">
            <span>
              {isMesh3d
                ? 'GLB · 3D'
                : isSpatial3dgs
                  ? `${String(image.spatial3dgs?.format || 'spz').toUpperCase()} · 3DGS`
                  : `${image.width || '—'} × ${image.height || '—'}`}
            </span>
            <span aria-hidden="true">·</span>
            {/* 视频产物（M4.1）：给出片长；生成耗时放到标题提示里，不占正行读数。 */}
            {isVideo ? (
              Number(image.duration) > 0 ? (
                <span>{formatText(t('studio.video.seconds'), { seconds: Number(image.duration) })}</span>
              ) : (
                <span>{t('unit.video')}</span>
              )
            ) : (
              <span>{formatSeconds(t, image.seconds)}</span>
            )}
            {!isSpatial3d ? <><span aria-hidden="true">·</span><span>
              {t('studio.meta.seed')} {image.seed ?? '—'}
            </span></> : null}
            {item && item.provider ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="ofs-stage-provider" title={item.device || undefined}>
                  {providerLabelOf(t, item.provider)}
                  {item.device ? ` · ${deviceShortOf(item.device)}` : ''}
                </span>
              </>
            ) : null}
            {loraMeta ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="ofs-stage-lora" title={loraMeta}>{t('studio.meta.lora')} · {loraMeta}</span>
              </>
            ) : null}
          </div>
        </div>

        {isVideo ? (
          <ShotStrip
            t={t}
            open={shotStripOpen}
            shots={shotStrip}
            activePath={image?.path || ''}
            sequentialPlaying={sequentialPlaying}
            extendBusy={extendBusy}
            concatBusy={concatBusy}
            draft={stripDraft}
            external={
              image?.path && !shotStrip.some((shot) => shot.path === image.path)
                ? {
                    path: image.path,
                    label: prompt || image.file || image.path,
                    onAppend: appendCurrentToStrip,
                    onReplace: replaceStripWithCurrent,
                    requireConfirm: shotStrip.length >= 2 || Boolean(stripDraft),
                  }
                : null
            }
            onOpen={() => openShotStripWithShot(selected)}
            onExtend={extendFromLastFrame}
            onPickShots={openShotPicker}
            onSelectShot={(shot) => {
              openShotPreview(shot)
            }}
            onMoveShot={moveShotStrip}
            onRemoveShot={removeShotStrip}
            onOpenDraft={openDraftFromStrip}
            onDismissDraft={dismissStripDraft}
            onToggleSequential={() => {
              if (sequentialPlaying) {
                setSequentialPlaying(false)
                return
              }
              if (shotStrip.length >= 2) {
                setSequentialPlaying(true)
                const first = shotStrip[0]
                if (first && first.path !== image?.path && actions && typeof actions.previewWork === 'function') {
                  actions.previewWork(first.entry)
                } else if (videoRef.current) {
                  videoRef.current.currentTime = 0
                  videoRef.current.play?.().catch(() => {})
                }
              }
            }}
            onConcat={handleConcatShots}
            onClose={exitShotStrip}
          />
        ) : isSpatial3d ? null : dock}

        {shotPickerOpen ? (
          <WorkPickerModal
            t={t}
            open
            onClose={() => setShotPickerOpen(false)}
            works={library.gallery || []}
            favorites={library.favorites || []}
            collections={library.collections || []}
            hasMore={Boolean(library.hasMore)}
            loadingMore={Boolean(library.loadingMore)}
            onLoadMore={typeof library.loadMore === 'function' ? library.loadMore : undefined}
            mode="multiple"
            maxSelect={12}
            selectedPaths={shotStrip.map((shot) => shot.path)}
            mediaFilter="video"
            excludeConcat
            title={t('studio.video.workPickerTitle')}
            confirmLabel={t('studio.video.workPickerConfirm')}
            onSelect={handleShotPickerSelect}
          />
        ) : null}

        {zoomPresence.mounted && !isSpatial3d ? (
          <Lightbox
            t={t}
            image={image}
            alt={prompt || image.file || t('studio.image.alt')}
            exiting={zoomPresence.exiting}
            onClose={() => setZoom(false)}
            onReference={() => actions.openImageTool('inpaint', selected)}
            returnFocusRef={zoomOpenerRef}
            originRef={zoomOriginRef}
          />
        ) : null}
      </section>
    )
  }

  // 拖放 / 粘贴 / 选择图片包住整个舞台（含编辑态，编辑态拖入由 ImageDropzone 提示并拒绝）。
  // onImported 缺接线时留给组件回退 toast，不伪造焦点切换。
  const onImported = actions && typeof actions.activateImport === 'function' ? actions.activateImport : undefined
  const onDropWork = actions && typeof actions.dropWorkToStage === 'function'
    ? actions.dropWorkToStage
    : (payload) => {
        if (payload && payload.entry && actions && typeof actions.previewWork === 'function') {
          actions.previewWork(payload.entry)
          return
        }
        if (payload && payload.path && library && typeof library.openMessage === 'function') {
          library.openMessage(payload.path)
        }
      }
  return (
    <ImageDropzone
      t={t}
      ui={ui}
      editorOpen={editorOpen}
      hasWork={Boolean(image)}
      currentPath={imageKey}
      showChoose={showChoose}
      triggerRef={dropzoneRef}
      onImported={onImported}
      onDropWork={onDropWork}
    >
      {content}
    </ImageDropzone>
  )
}

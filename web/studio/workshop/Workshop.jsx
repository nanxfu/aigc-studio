/**
 * 资产工坊（M4.2a / M4.2b / M4.2c）：独立整页视图。
 *
 * 页面分两段（M4.2c Phase 1c 起没有底栏）：
 *   .ofs-workshop-head   单行工具顶栏：按领域分栏全部平铺（平面与提取 / 游戏与 3D / 光影与空间）+ 推荐点
 *   .ofs-workshop-body   左侧最近作品 + 版本切换 + 参数卡；右侧预览画布 + 通道条
 *
 * 状态管理约定：
 *  - 主状态（selected / tool / channel / tilePreview / result / savedResult / busy 等）由
 *    `workshopState.js` 的 `workshopReducer` 原子迁移，避免多个 `useEffect` 与 `ref` 相互覆盖；
 *  - `useEffect` 只保留纯异步 I/O 与算子实时计算（像素解码、L2 视觉感知、网格探测、实时混边/像素预览）。
 */

import React from 'react'

import { IMPORT, WORKSHOP } from '../../../shared/contract.js'
import {
  evaluateWorkshopCompute,
} from '../../../shared/workshop-compute.js'
import { resourceFetch } from '../../api.js'
import { useImportImageMutation } from '../../query/useImportMutations.ts'
import { vectorizeToSvg } from '../../query/useWorkshopJobs.ts'
import { transcodeWebpDataUrl } from '../imageFile.js'
import { formatText } from '../../logic/format.js'
import { controlFeatureEnabled } from '../../logic/control.js'
import { importFileErrorOf, importMaxMiB, importMimeOf } from '../../logic/import.js'
import {
  applyDepthFx,
  normalPixelsFromDepth,
  pixelsFromDepth,
  resizeDepth,
  resizePixels,
} from '../../logic/depthFx.js'
import { renderDepthFxWebGL } from '../../logic/depthFxWebGL.js'
import { renderDepthFxWebGPU } from '../../logic/depthFxWebGPU.js'
import { rootOfItem } from '../../logic/lineage.js'
import { runLocalCutout } from '../../logic/localCutout.js'
import { runLocalDepth } from '../../logic/localDepth.js'
import { runLocalLdiEdge } from '../../logic/localInpaint.js'
import { applyPhysicalRelight } from '../../logic/relight.js'
import { renderPhysicalRelightWebGPU } from '../../logic/relightWebGPU.js'
import { jobCountText, jobStatusText } from '../../logic/status.js'
import {
  isWorkshopTool,
  nextToolSuggestions,
  workshopToolGroups,
} from '../../logic/workshopPerception.js'
import { Icon } from '../icons.jsx'
import { useSlidingThumb } from '../hooks/useSlidingThumb.js'
import { normalizeParallaxShift, parallaxPose, resetSpatialModeParams, spatialPreviewIsActive } from './spatialPreview.js'
import { WorkshopParams, readGuideOpen, writeGuideOpen } from './WorkshopParams.jsx'
import { WorkshopSpatialPreview } from './WorkshopSpatialPreview.jsx'
import { WorkshopWorksCard } from './WorkshopWorksCard.jsx'
import {
  buildChannelList,
  buildRecentWorkGroups,
  buildVersionList,
  createInitialWorkshopState,
  findTrackedWorkshopJob,
  primaryChannelOfEntry,
  selectionKeyOf,
  workNameOf,
  workKeyOf,
  workshopReducer,
} from './workshopState.js'
import {
  blendSeamEdgesSafe,
  canUseCanvas,
  canvasDataUrl,
  createCanvas,
  detectPixelGridSafe,
  drawPixels,
  fileToDataUrl,
  imageUrlToDataUrl,
  pixelsToDataUrl,
  seamMaeSafe,
  sliceSpriteFramesSafe,
  snapPixelArtSafe,
  svgToDataUrl,
} from './pixels.js'
import { useWorkshopPixels } from './useWorkshopPixels.js'
import { useWorkshopPerception, resolveInitialTool } from './useWorkshopPerception.js'
import { useWorkshopDepthFx } from './useWorkshopDepthFx.js'
import { useWorkshopExport } from './useWorkshopExport.js'
import {
  CUTOUT_MODEL_KEY,
  CUTOUT_TIER_KEY,
  EXECUTION_PREF_KEYS,
  executionOf,
  readStoredChoice,
  suggestionOf,
  writeStoredChoice,
} from './workshopPreferences.js'

/** 工具条图标：与工具语义一一对应，缺省用 image。 */
const TOOL_ICONS = {
  'pixel-snap': 'frame',
  'sprite-slice': 'film',
  tile: 'images',
  vectorize: 'vector',
  cutout: 'focus',
  pbr: 'cube',
  'depth-fx': 'mountains',
  relight: 'sun',
}

/** 工具领域分栏（不改变 `WORKSHOP.tools` 契约与保存链路，只决定顶栏里的分组）。 */
const TOOL_GROUPS = workshopToolGroups()

/** 顶栏的两个工具胶囊：领域 id 与组名的对应关系。 */
const TOOL_CLUSTERS = [
  { id: 'plane', labelKey: 'studio.workshop.group.plane', tools: TOOL_GROUPS.plane },
  { id: 'game3d', labelKey: 'studio.workshop.group.game3d', tools: TOOL_GROUPS.game3d },
  { id: 'atmosphere', labelKey: 'studio.workshop.group.atmosphere', tools: TOOL_GROUPS.atmosphere },
]

function ToolCluster(props) {
  const { t, cluster, activeTool, recommendedTools, onSelect } = props
  const clusterRef = React.useRef(null)
  useSlidingThumb(clusterRef, activeTool)
  React.useLayoutEffect(() => {
    void activeTool
    const clusterElement = clusterRef.current
    const strip = clusterElement?.parentElement
    const active = clusterElement?.querySelector?.('[aria-pressed="true"]')
    if (!strip?.getBoundingClientRect || !active?.getBoundingClientRect) return undefined
    const reveal = () => {
      const bounds = strip.getBoundingClientRect()
      const target = active.getBoundingClientRect()
      if (target.left < bounds.left) strip.scrollLeft -= bounds.left - target.left + 4
      else if (target.right > bounds.right) strip.scrollLeft += target.right - bounds.right + 4
    }
    reveal()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(reveal) : null
    observer?.observe(strip)
    return () => observer?.disconnect()
  }, [activeTool])
  return (
    <div
      className="ofs-workshop-cluster"
      data-group={cluster.id}
      role="group"
      aria-label={t(cluster.labelKey)}
      ref={clusterRef}
    >
      <span className="ofs-workshop-cluster-label">{t(cluster.labelKey)}</span>
      <span className="ofs-workshop-cluster-thumb" aria-hidden="true" />
      {cluster.tools.map((toolId) => {
        const isPrimary = recommendedTools[0] === toolId
        return (
          <button
            key={toolId}
            type="button"
            className={toolId === activeTool ? 'ofs-workshop-tool is-on' : 'ofs-workshop-tool'}
            data-tool={toolId}
            data-thumb-key={toolId}
            data-recommended={recommendedTools.includes(toolId) ? 'true' : 'false'}
            data-primary-recommend={isPrimary ? 'true' : 'false'}
            aria-pressed={toolId === activeTool ? 'true' : 'false'}
            onClick={() => onSelect(toolId)}
          >
            <Icon name={TOOL_ICONS[toolId] || 'image'} size={14} />
            {t(`studio.workshop.tool.${toolId}`)}
            {isPrimary ? <span className="ofs-workshop-tool-dot" aria-hidden="true" /> : null}
          </button>
        )
      })}
    </div>
  )
}

/** 本地工具：渲染进程直接出结果；GPU 工具走任务队列。 */
const LOCAL_TOOLS = new Set(['pixel-snap', 'sprite-slice', 'tile', 'depth-fx', 'relight'])
const GPU_TOOLS = new Set(['cutout', 'pbr'])
const WORKSHOP_GPU_JOB_TOOLS = new Set(['remove-bg', 'pbr', 'depth', 'relight'])
const ACTIVE_JOB_STATUSES = new Set(['pending', 'running', 'queued', 'waiting-session'])

function isTextInputElement(target) {
  if (!target || typeof target !== 'object') return false
  const tag = String(target.tagName || '').toUpperCase()
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return target.isContentEditable === true
}

function pickClipboardImageFile(clipboardData) {
  if (!clipboardData) return null
  if (clipboardData.files && clipboardData.files.length > 0) {
    const files = Array.from(clipboardData.files)
    return files.find((file) => importMimeOf(file)) || files[0] || null
  }
  if (clipboardData.items && clipboardData.items.length > 0) {
    for (const item of Array.from(clipboardData.items)) {
      if (item && item.kind === 'file') {
        const file = item.getAsFile?.()
        if (file) return file
      }
    }
  }
  return null
}

/** 每个工具的参数初始值：边界全部取自 shared/contract.js 的 WORKSHOP。 */
function defaultParams() {
  return {
    pixel: {
      cell: WORKSHOP.pixel.grid.default,
      colors: WORKSHOP.pixel.colors.default,
      alphaThreshold: WORKSHOP.pixel.alphaThreshold.default,
      scale: WORKSHOP.pixel.scale.default,
    },
    sprite: {
      rows: WORKSHOP.sprite.rows.default,
      cols: WORKSHOP.sprite.cols.default,
      frameMs: WORKSHOP.sprite.frameMs.default,
      trimAlpha: WORKSHOP.sprite.trimAlpha,
    },
    tile: {
      blend: true,
      blendRatio: WORKSHOP.tile.blendRatio.default,
    },
    vector: {
      colorPrecision: WORKSHOP.vector.colorPrecision.default,
      filterSpeckle: WORKSHOP.vector.filterSpeckle.default,
      colormode: 'color',
      hierarchy: 'stacked',
      mode: 'spline',
    },
    depthFx: {
      mode: 'fog',
      preset: WORKSHOP.depthFx.fogPresets[0].id,
      ...WORKSHOP.depthFx.fogPresets[0],
      haze: WORKSHOP.depthFx.atmosphere.haze.default,
      desaturate: WORKSHOP.depthFx.atmosphere.desaturate.default,
      contrast: WORKSHOP.depthFx.atmosphere.contrast.default,
      anchors: [],
      strokes: [],
      anchorMode: 'add',
      anchorRadius: WORKSHOP.depthFx.fog.anchorRadius.default,
      anchorStrength: WORKSHOP.depthFx.fog.anchorStrength.default,
      brushMode: false,
      brushRadius: WORKSHOP.depthFx.fog.brush.radius.default,
      brushFeather: WORKSHOP.depthFx.fog.brush.feather.default,
      focusX: 0.5,
      focusY: 0.5,
      aperture: WORKSHOP.depthFx.dof.aperture.default,
      blur: WORKSHOP.depthFx.dof.blur.default,
      tiltShift: false,
      amplitude: WORKSHOP.depthFx.parallax.amplitude.default,
      shiftX: 0,
      shiftY: 0,
      autoMotion: true,
    },
    relight: {
      tab: 'physical',
      preset: 'studio',
      lightX: 0.42,
      lightY: 0.3,
      lightZ: 0.42,
      intensity: 1.35,
      color: '#FFF4E0',
      rim: 0.7,
      ambient: 0.32,
      shadow: 0.85,
      spot: 0,
      gi: false,
      prompt: WORKSHOP.relight.presets.find((item) => item.id === 'studio').prompt,
      steps: WORKSHOP.relight.steps.default,
      cfg: WORKSHOP.relight.cfg.default,
      seed: null,
      model: WORKSHOP.relight.defaultModel,
    },
  }
}

export { clearWorkshopPerceptionCache } from './useWorkshopPerception.js'

export function Workshop(props) {
  const importImageMutation = useImportImageMutation()
  const { t, ui, compute, library, actions } = props
  const initialEntry = props.initialEntry && props.initialEntry.image ? props.initialEntry : null
  const initialPath = initialEntry && initialEntry.image
    ? (initialEntry.image.path || initialEntry.image.url || '')
    : ''
  const workspaceKey = compute && compute.workspace && typeof compute.workspace.current === 'string'
    ? compute.workspace.current
    : ''

  // 最近作品：作品库里的图片作品（视频不进工坊）优先，本地上传/新保存追加在最前。
  const libraryGallery = library?.gallery
  const galleryWorks = React.useMemo(() => {
    const gallery = Array.isArray(libraryGallery) ? libraryGallery : []
    return gallery.filter((entry) => entry && entry.image && !['video', 'mesh3d', 'spatial3dgs'].includes(entry.image.mediaType))
  }, [libraryGallery])
  const [uploadedWorks, setUploadedWorks] = React.useState([])
  const [savedWorks, setSavedWorks] = React.useState([])
  const works = React.useMemo(() => {
    const seen = new Set()
    const list = []
    for (const entry of [...uploadedWorks, ...savedWorks, ...galleryWorks]) {
      const key = entry && entry.image ? (entry.image.path || entry.image.url || '') : ''
      if (!key || seen.has(key)) continue
      seen.add(key)
      list.push(entry)
    }
    return list
  }, [uploadedWorks, savedWorks, galleryWorks])

  const lineageByPath = library && library.lineage && library.lineage.byPath && typeof library.lineage.byPath === 'object'
    ? library.lineage.byPath
    : null
  const lineageRoots = library && library.lineage && Array.isArray(library.lineage.roots)
    ? library.lineage.roots
    : null
  const worksItemMap = React.useMemo(() => {
    const map = new Map()
    for (const entry of works) {
      const key = workKeyOf(entry)
      if (key && entry.item && !map.has(key)) map.set(key, entry.item)
    }
    return map
  }, [works])

  const rootKeyOf = React.useCallback((entry) => {
    const key = workKeyOf(entry)
    if (!key) return ''
    const node = lineageByPath && lineageByPath[key]
    if (node && typeof node.rootPath === 'string' && node.rootPath) return node.rootPath
    if (entry && entry.item) {
      const resolved = rootOfItem(entry.item, worksItemMap)
      if (resolved) {
        const rootNode = lineageByPath && lineageByPath[resolved]
        return (rootNode && typeof rootNode.rootPath === 'string' && rootNode.rootPath) ? rootNode.rootPath : resolved
      }
    }
    return key
  }, [lineageByPath, worksItemMap])

  const recentWorks = React.useMemo(
    () => buildRecentWorkGroups(works, rootKeyOf, lineageRoots),
    [works, rootKeyOf, lineageRoots],
  )

  const pinnedInitialTool = isWorkshopTool(props.initialTool) ? props.initialTool : ''
  const [state, dispatch] = React.useReducer(
    workshopReducer,
    null,
    () => {
      const firstSelected = initialEntry || galleryWorks[0] || null
      const initialTool = resolveInitialTool({
        pinnedInitialTool,
        entry: firstSelected,
        works,
        workspaceKey,
        compute,
      })
      return createInitialWorkshopState({
        selected: firstSelected,
        tool: initialTool,
        initialChannel: props.initialChannel,
        initialTilePreview: props.initialTilePreview,
        initialCompareSvg: props.initialCompareSvg,
        initialResult: props.initialResult || props.testResult || null,
        pinnedInitialTool,
      })
    },
  )

  const {
    selected,
    tool,
    channel,
    tilePreview,
    playing,
    compareSvg,
    studioHintDismissed,
    result,
    savedResult,
    latestSettledEntry,
    opDone,
    busy,
    status,
    pinnedTool,
  } = state

  // 作品库异步加载完成后自动选中首图。
  React.useEffect(() => {
    if (selected && selected.image) return
    if (works.length > 0) dispatch({ type: 'HYDRATE_FIRST_WORK', entry: works[0] })
  }, [selected, works])

  const [params, setParams] = React.useState(() => {
    const base = defaultParams()
    const init = props.initialParams && typeof props.initialParams === 'object' ? props.initialParams : null
    if (!init) return base
    return {
      pixel: { ...base.pixel, ...(init.pixel || {}) },
      sprite: { ...base.sprite, ...(init.sprite || {}) },
      tile: { ...base.tile, ...(init.tile || {}) },
      vector: { ...base.vector, ...(init.vector || {}) },
      depthFx: { ...base.depthFx, ...(init.depthFx || {}) },
      relight: { ...base.relight, ...(init.relight || {}) },
    }
  })

  const [fetchedSvg, setFetchedSvg] = React.useState('')
  const [compareSpatial, setCompareSpatial] = React.useState(false)
  const [showDepthPreview, setShowDepthPreview] = React.useState(false)
  const [selectedAnchorIndex, setSelectedAnchorIndex] = React.useState(null)

  const [cutoutTierState, setCutoutTierState] = React.useState(() => {
    const initial = props.initialCutoutTier
    return ['speed', 'quality'].includes(initial)
      ? initial
      : (readStoredChoice(CUTOUT_TIER_KEY, ['speed', 'quality']) || 'speed')
  })
  const [cutoutModelState, setCutoutModelState] = React.useState(() => {
    const initial = props.initialCutoutModel
    const allowed = WORKSHOP.cutout.models.map((model) => model.id)
    return allowed.includes(initial)
      ? initial
      : (readStoredChoice(CUTOUT_MODEL_KEY, allowed) || WORKSHOP.cutout.defaultModel)
  })
  const [cutoutPreference, setCutoutPreference] = React.useState(() => {
    const initial = props.initialCutoutExecution
    return ['local', 'cloud'].includes(initial)
      ? initial
      : readStoredChoice(EXECUTION_PREF_KEYS.cutout, ['local', 'cloud'])
  })
  const cutoutEdgeCapability = evaluateWorkshopCompute(compute?.hardware, {
    op: WORKSHOP.cutout.op,
    model: 'rmbg-1.4',
  })
  const cutoutCapability = evaluateWorkshopCompute(compute?.hardware, {
    op: WORKSHOP.cutout.op,
    model: cutoutModelState,
  })
  const workshopChannel = compute?.workshopCloudProvider || 'kaggle'
  const cutoutExecution = executionOf(cutoutCapability, cutoutPreference, workshopChannel)
  const cutoutSuggestion = cutoutTierState === 'quality'
    && suggestionOf(cutoutCapability, cutoutExecution, cutoutPreference, workshopChannel)
  function setCutoutTier(value) {
    if (!['speed', 'quality'].includes(value)) return
    setCutoutTierState(value)
    writeStoredChoice(CUTOUT_TIER_KEY, value)
  }
  function setCutoutModel(value) {
    if (!WORKSHOP.cutout.models.some((model) => model.id === value)) return
    setCutoutModelState(value)
    writeStoredChoice(CUTOUT_MODEL_KEY, value)
  }
  function setCutoutExecution(value) {
    if (value === 'local' && !cutoutCapability.localEligible) return
    setCutoutPreference(value)
    writeStoredChoice(EXECUTION_PREF_KEYS.cutout, value)
  }

  const [pbrPreference, setPbrPreference] = React.useState(() => {
    const initial = props.initialPbrExecution
    return ['local', 'cloud'].includes(initial) ? initial : readStoredChoice(EXECUTION_PREF_KEYS.pbr, ['local', 'cloud'])
  })
  const [pbrModel, setPbrModel] = React.useState(WORKSHOP.pbr.defaultModel)
  const [pbrSteps, setPbrSteps] = React.useState(WORKSHOP.pbr.steps.default)
  const pbrCapability = evaluateWorkshopCompute(compute?.hardware, { op: 'pbr', model: pbrModel })
  const pbrExecution = executionOf(pbrCapability, pbrPreference, workshopChannel)
  const pbrSuggestion = suggestionOf(pbrCapability, pbrExecution, pbrPreference, workshopChannel)
  function setPbrExecution(value) {
    if (value === 'local' && !pbrCapability.localEligible) return
    setPbrPreference(value)
    writeStoredChoice(EXECUTION_PREF_KEYS.pbr, value)
  }

  const [guideOpen, setGuideOpen] = React.useState(readGuideOpen)

  const selectedRootKey = rootKeyOf(selected)
  const activeGroup = React.useMemo(
    () => recentWorks.find((group) => selectedRootKey && group.rootKey === selectedRootKey) || null,
    [recentWorks, selectedRootKey],
  )
  const versionList = React.useMemo(
    () => buildVersionList(activeGroup, t),
    [activeGroup, t],
  )
  const channelList = React.useMemo(
    () => buildChannelList(selected, works, t, activeGroup ? activeGroup.entries : null),
    [selected, works, t, activeGroup],
  )
  const activeChannelItem = React.useMemo(
    () => channelList.find((item) => item.role === channel) || null,
    [channelList, channel],
  )
  const selectedWorkshopTool = selected?.item?.workshopTool
  const selectedWorkshopParams = selected?.item?.workshopParams
  const isParallaxMode = tool === 'depth-fx' && params.depthFx.mode === 'parallax'
  const originChannelItem = channelList[0] || null
  const selectedUrl = selected && selected.image ? (selected.image.url || '') : ''
  const selectedIsLegacyParallax = selectedWorkshopTool === 'depth-fx' && selectedWorkshopParams?.mode === 'parallax'
  // 2.5D 视差始终以回溯后的未变形 source 原图为源；若旧版静态视差成品无原图可回溯则拦阻二次叠算。
  const legacyParallaxBlocked = Boolean(
    isParallaxMode
    && selectedIsLegacyParallax
    && (!originChannelItem?.url || originChannelItem.url === selectedUrl),
  )
  const activeWork = isParallaxMode && originChannelItem?.workEntry
    ? originChannelItem.workEntry
    : ((activeChannelItem && activeChannelItem.workEntry) || selected)

  const sourceUrl = activeWork && activeWork.image ? (activeWork.image.url || '') : ''
  const sourcePath = activeWork && activeWork.image ? (activeWork.image.path || '') : ''
  const setWorkshopFocusRef = React.useRef(actions?.setWorkshopFocus)
  setWorkshopFocusRef.current = actions?.setWorkshopFocus
  React.useEffect(() => { setWorkshopFocusRef.current?.(sourcePath) }, [sourcePath])
  const selectedKey = selectionKeyOf(activeWork, workspaceKey)

  const lastInitialPathRef = React.useRef(initialPath)
  const selfSavedPathRef = React.useRef('')
  const pixelCellPinnedRef = React.useRef(false)

  const testPixels = props.testSourcePixels || null
  const pixels = useWorkshopPixels({
    sourceUrl,
    selectedKey,
    testPixels,
    workspaceKey,
    tool,
    params,
    setParams,
    pixelCellPinnedRef,
  })
  const {
    detected,
    setDetected,
    sourcePixels,
    pixelLoadFailed,
    spriteFrames,
    setSpriteFrames,
    seam,
    setSeam,
    livePixelPreview,
    liveTilePreview,
    liveTileSeam,
  } = pixels
  const perceptionState = useWorkshopPerception({
    selected,
    works,
    compute,
    sourcePixels,
    selectedKey,
    sourceUrl,
    sourcePath,
    pinnedTool,
    dispatch,
  })
  const { perception, effectiveTag, visionStatus } = perceptionState

  /** 外部（动作坞「进工坊」/ 再次进入）带着新作品进来：同步焦点（忽略自己刚刚保存回写的路径）。 */
  React.useEffect(() => {
    if (!initialPath || lastInitialPathRef.current === initialPath) return
    lastInitialPathRef.current = initialPath
    if (selfSavedPathRef.current && selfSavedPathRef.current === initialPath) {
      selfSavedPathRef.current = ''
      return
    }
    if (initialEntry) {
      pixelCellPinnedRef.current = false
      dispatch({ type: 'SYNC_INITIAL_ENTRY', entry: initialEntry, pinnedInitialTool })
    }
  }, [initialPath, initialEntry, pinnedInitialTool])

  React.useEffect(() => {
    void sourceUrl
    void selectedKey
    setFetchedSvg('')
  }, [sourceUrl, selectedKey])

  // ── 深度 / PBR 通道读取（M4.2e）────────────────────────────────

  const selectedIdentity = selected?.image?.path || selected?.image?.url || ''
  const lastDepthFxPoseKeyRef = React.useRef(selectedIdentity)
  React.useEffect(() => {
    const saved = selectedWorkshopParams
    const identity = selectedIdentity
    const selectionChanged = lastDepthFxPoseKeyRef.current !== identity
    lastDepthFxPoseKeyRef.current = identity
    if (!selectionChanged) return
    setSelectedAnchorIndex(null)
    if (selectedWorkshopTool === 'depth-fx' && saved && typeof saved === 'object' && saved.mode !== 'parallax') {
      const {
        cameraState: _oldCameraState,
        shiftX: _oldShiftX,
        shiftY: _oldShiftY,
        amplitude: _oldAmplitude,
        ...restSaved
      } = saved
      setParams((previous) => ({
        ...previous,
        depthFx: {
          ...previous.depthFx,
          anchors: Array.isArray(saved.anchors) ? saved.anchors : [],
          strokes: Array.isArray(saved.strokes) ? saved.strokes : [],
          focusX: Number.isFinite(Number(saved.focusX)) ? Number(saved.focusX) : 0.5,
          focusY: Number.isFinite(Number(saved.focusY)) ? Number(saved.focusY) : 0.5,
          amplitude: WORKSHOP.depthFx.parallax.amplitude.default,
          shiftX: 0,
          shiftY: 0,
          autoMotion: true,
          ...restSaved,
        },
      }))
    } else {
      setParams((previous) => ({
        ...previous,
        depthFx: {
          ...previous.depthFx,
          anchors: [],
          strokes: [],
          focusX: 0.5,
          focusY: 0.5,
          amplitude: WORKSHOP.depthFx.parallax.amplitude.default,
          shiftX: 0,
          shiftY: 0,
          autoMotion: true,
        },
      }))
    }
  }, [selectedIdentity, selectedWorkshopTool, selectedWorkshopParams])

  React.useEffect(() => {
    void selected?.image?.path
    if (selected?.item?.workshopTool !== 'relight' || !selected?.item?.workshopParams) return
    const saved = selected.item.workshopParams
    setParams((previous) => ({ ...previous, relight: {
      ...previous.relight,
      ...saved,
      color: saved.color || saved.lightColor || previous.relight.color,
      tab: saved.mode === 'physical' || saved.tab === 'physical' ? 'physical' : 'cloud',
    } }))
  }, [selected?.image?.path, selected?.item?.workshopTool, selected?.item?.workshopParams])

  const isSpatialPreviewActive = spatialPreviewIsActive({
    tool,
    channel,
    showDepthPreview,
    depthMode: params.depthFx.mode,
    relightTab: params.relight.tab,
    legacyParallaxBlocked,
  })

  const parallaxPhaseRef = React.useRef(0)
  const depthFx = useWorkshopDepthFx({
    props,
    compute,
    ui,
    dispatch,
    t,
    tool,
    params,
    channelList,
    galleryWorks,
    selectedKey,
    sourceUrl,
    sourcePath,
    sourcePixels,
    workspaceKey,
    showDepthPreview,
    isSpatialPreviewActive,
  })
  const {
    localDepthKey,
    depthState,
    setDepthState,
    materialState,
    depthBusy,
    setDepthBusy,
    depthJobId,
    setDepthJobId,
    depthCloudModel,
    setDepthCloudModel,
    depthAbortRef,
    depthCanceledRef,
    depthJobContextRef,
    depthExecution,
    setDepthExecution,
    setDepthPreference,
    depthLocalModel,
    setDepthLocalModel,
    edgeDepthModel,
    setEdgeDepthModel,
    depthLocalCapability,
    relightExecution,
    relightCapability,
    relightSuggestion,
    setRelightExecution,
    depthPreviewUrl,
    spatialPreviewInputs,
  } = depthFx

  // Settings can send a new tool request while this workshop is already mounted.
  // Keep the current work and parameters, applying only the requested tool/path.
  // Declare this after the depth hook so `setDepthPreference` is initialized.
  const lastLaunchRequestRef = React.useRef(props.launchRequest)
  React.useEffect(() => {
    if (lastLaunchRequestRef.current === props.launchRequest) return
    lastLaunchRequestRef.current = props.launchRequest
    if (!props.launchRequest || !pinnedInitialTool) return
    dispatch({ type: 'SELECT_TOOL', tool: pinnedInitialTool })
    if (['speed', 'quality'].includes(props.initialCutoutTier)) setCutoutTierState(props.initialCutoutTier)
    if (['edge', 'local', 'cloud'].includes(props.initialDepthExecution)) setDepthPreference(props.initialDepthExecution)
  }, [
    props.launchRequest,
    props.initialCutoutTier,
    props.initialDepthExecution,
    pinnedInitialTool,
    setDepthPreference,
  ])

  // ── GPU 后处理任务进度（抹除背景 / PBR / 深度 / 重打光）────────────────
  const focusedJob = compute && compute.focusedJob ? compute.focusedJob : null
  const activeJob = compute && compute.activeJob ? compute.activeJob : null
  const [submittedJobs, setSubmittedJobs] = React.useState([])
  const pendingOutputJobIdRef = React.useRef('')
  const pendingDepthJobIdRef = React.useRef('')
  const spatialDragRef = React.useRef(null)
  const nextStrokeIdRef = React.useRef(1)
  const cutoutAbortRef = React.useRef(null)
  const cutoutCanceledRef = React.useRef(false)

  const trackSubmittedJob = React.useCallback((jobId, op) => {
    const id = typeof jobId === 'string' && jobId ? jobId : '__focused__'
    setSubmittedJobs((previous) => (
      previous.some((entry) => entry.jobId === id)
        ? previous
        : [...previous, { jobId: id, op }]
    ))
  }, [])

  const untrackSubmittedJob = React.useCallback((jobId) => {
    if (!jobId) return
    setSubmittedJobs((previous) => previous.filter((entry) => entry.jobId !== jobId))
  }, [])

  const trackedRunningJob = React.useMemo(() => {
    for (const item of submittedJobs) {
      const job = item.jobId === '__focused__'
        ? (focusedJob && WORKSHOP_GPU_JOB_TOOLS.has(focusedJob.tool) ? focusedJob : null)
        : findTrackedWorkshopJob(compute, item.jobId)
      if (job && WORKSHOP_GPU_JOB_TOOLS.has(job.tool) && ACTIVE_JOB_STATUSES.has(job.status)) {
        return job
      }
    }
    return null
  }, [submittedJobs, focusedJob, compute])

  const fallbackRunningJob = React.useMemo(() => {
    const candidates = [
      ...(Array.isArray(compute?.workshopPendingJobs) ? compute.workshopPendingJobs : []),
      activeJob,
      focusedJob,
    ]
    return candidates.find(
      (job) => job && WORKSHOP_GPU_JOB_TOOLS.has(job.tool) && ACTIVE_JOB_STATUSES.has(job.status),
    ) || null
  }, [compute?.workshopPendingJobs, activeJob, focusedJob])

  const runningJob = trackedRunningJob || fallbackRunningJob

  React.useEffect(() => () => {
    try { cutoutAbortRef.current?.abort() } catch {}
    try { depthAbortRef.current?.abort() } catch {}
  }, [depthAbortRef])

  React.useEffect(() => {
    if (submittedJobs.length === 0) return
    const finishedIds = []
    for (const item of submittedJobs) {
      const job = item.jobId === '__focused__'
        ? (focusedJob && WORKSHOP_GPU_JOB_TOOLS.has(focusedJob.tool) ? focusedJob : null)
        : findTrackedWorkshopJob(compute, item.jobId)
      if (!job) continue
      if (!WORKSHOP_GPU_JOB_TOOLS.has(job.tool)) continue
      if (job.status === 'done') {
        finishedIds.push(item.jobId)
        if (job.tool === 'depth' || item.op === 'depth') {
          pendingDepthJobIdRef.current = job.id || item.jobId
          setDepthJobId(job.id || item.jobId)
          dispatch({ type: 'SET_STATUS', status: '' })
        } else {
          pendingOutputJobIdRef.current = job.id || item.jobId
          dispatch({ type: 'SET_OP_DONE', opDone: true })
          dispatch({ type: 'SET_STATUS', status: '' })
          if (ui && typeof ui.showToast === 'function') {
            ui.showToast(t('studio.workshop.opDone'), 'success')
          }
        }
      } else if (job.status === 'failed') {
        finishedIds.push(item.jobId)
        if (job.tool === 'depth' || item.op === 'depth') {
          pendingDepthJobIdRef.current = ''
          depthJobContextRef.current = null
          setDepthJobId('')
          setDepthBusy('')
        } else {
          pendingOutputJobIdRef.current = ''
        }
        dispatch({ type: 'SET_OP_DONE', opDone: false })
        const detail = job.error && typeof job.error.message === 'string' ? job.error.message.trim().slice(0, 180) : ''
        dispatch({ type: 'SET_STATUS', status: `${t('studio.workshop.opFailed')}${detail ? `：${detail}` : ''}` })
      } else if (job.status === 'cancelled') {
        finishedIds.push(item.jobId)
        if (job.tool === 'depth' || item.op === 'depth') {
          pendingDepthJobIdRef.current = ''
          depthJobContextRef.current = null
          setDepthJobId('')
          setDepthBusy('')
        } else {
          pendingOutputJobIdRef.current = ''
        }
        dispatch({ type: 'SET_OP_DONE', opDone: false })
        dispatch({ type: 'SET_STATUS', status: job.tool === 'depth' ? t('studio.workshop.depth.canceled') : '' })
      }
    }
    if (finishedIds.length > 0) {
      setSubmittedJobs((previous) => previous.filter((entry) => !finishedIds.includes(entry.jobId)))
    }
  }, [submittedJobs, compute, focusedJob, t, ui, depthJobContextRef, setDepthJobId, setDepthBusy])

  React.useEffect(() => {
    const jobId = pendingOutputJobIdRef.current
    if (!jobId) return
    const nextEntry = galleryWorks.find((entry) => entry && entry.item && entry.item.jobId === jobId)
    if (!nextEntry) return
    pendingOutputJobIdRef.current = ''
    pixelCellPinnedRef.current = false
    dispatch({ type: 'GPU_JOB_SETTLED', entry: nextEntry })
  }, [galleryWorks])

  // ── 平铺倍数与画布预览 ─────────────────────────────────────────
  const resultSvg = result && typeof result.svg === 'string' ? result.svg : ''
  const repeat = (tool === 'tile' && tilePreview) || (tool !== 'tile' && channel === 'tile')
    ? Math.max(1, WORKSHOP.tile.repeat)
    : 1

  const preview = React.useMemo(() => {
    if (showDepthPreview && depthPreviewUrl && ['depth-fx', 'relight'].includes(tool)) {
      return { type: 'image', url: depthPreviewUrl }
    }
    const primaryRole = primaryChannelOfEntry(activeWork)
    const ownTool = activeWork && activeWork.item ? activeWork.item.workshopTool : ''
    const hasLiveTransform = Boolean(
      (sourcePixels && tool === 'pixel-snap' && livePixelPreview)
      || (sourcePixels && tool === 'tile' && params.tile.blend && liveTilePreview),
    )
    if (channel !== 'source') {
      if (hasLiveTransform && channel === primaryRole && ownTool !== tool) {
        return { type: 'image', url: tool === 'pixel-snap' ? livePixelPreview : liveTilePreview }
      }
      const target = channelList.find((item) => item.role === channel)
      if (target && target.url) {
        if (target.format === 'svg') return { type: 'svg', url: target.url }
        if (target.format === 'json') return { type: 'json', url: target.url, label: target.label }
        return { type: 'image', url: target.url }
      }
    }
    const sourceChannel = channelList[0]
    const hasDistinctParentSource = Boolean(sourceChannel && sourceChannel.url && sourceChannel.url !== selectedUrl)
    if (resultSvg) return { type: 'svg', url: svgToDataUrl(resultSvg) }
    if (result && result.primary && result.primary.data) {
      if (channel === 'source' && savedResult === result && hasDistinctParentSource) {
        return { type: 'image', url: sourceChannel.url }
      }
      return { type: 'image', url: result.primary.data }
    }
    if (channel === 'source' && hasDistinctParentSource) {
      return { type: 'image', url: sourceChannel.url }
    }
    if (sourcePixels && tool === 'pixel-snap' && livePixelPreview) return { type: 'image', url: livePixelPreview }
    if (sourcePixels && tool === 'tile' && params.tile.blend && liveTilePreview) return { type: 'image', url: liveTilePreview }
    if (sourceUrl) return { type: 'image', url: sourceUrl }
    return { type: 'empty' }
  }, [channel, channelList, resultSvg, result, savedResult, activeWork, tool, livePixelPreview, liveTilePreview, params.tile.blend, sourceUrl, selectedUrl, sourcePixels, showDepthPreview, depthPreviewUrl])

  const previewType = preview?.type
  const previewUrl = preview?.url
  React.useEffect(() => {
    if (resultSvg) {
      setFetchedSvg('')
      return undefined
    }
    if (previewType !== 'svg' || !previewUrl) {
      setFetchedSvg('')
      return undefined
    }
    if (previewUrl.startsWith('data:image/svg+xml')) {
      const comma = previewUrl.indexOf(',')
      try {
        setFetchedSvg(comma >= 0 ? decodeURIComponent(previewUrl.slice(comma + 1)) : '')
      } catch {
        setFetchedSvg('')
      }
      return undefined
    }
    if (typeof fetch !== 'function') return undefined
    let alive = true
    resourceFetch(previewUrl)
      .then((res) => (res.ok ? res.text() : ''))
      .then((raw) => {
        if (alive && raw) setFetchedSvg(raw)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [resultSvg, previewType, previewUrl])

  const previewRatio = selected && selected.image && selected.image.width > 0 && selected.image.height > 0
    ? selected.image.width / selected.image.height
    : 1

  const canPlay = tool === 'sprite-slice'
    && Boolean(spriteFrames && Array.isArray(spriteFrames.frames) && spriteFrames.frames.length > 0)
  const canTile = tool === 'tile'
  const exporter = useWorkshopExport({
    t,
    ui,
    actions,
    dispatch,
    tool,
    sourcePath,
    activeWork,
    setSavedWorks,
    selfSavedPathRef,
    resultSvg,
    fetchedSvg,
  })
  const {
    commitResult,
    handleCopySvg,
    svgStats,
  } = exporter

  const opRunning = Boolean(
    runningJob
    && WORKSHOP_GPU_JOB_TOOLS.has(runningJob.tool)
    && ACTIVE_JOB_STATUSES.has(runningJob.status),
  )
  let statusNote = ''
  if (opRunning) {
    const runningTool = runningJob.tool
    const runningLabel = runningTool === 'pbr'
      ? t('studio.workshop.tool.pbr')
      : runningTool === 'depth'
        ? t('studio.workshop.tool.depth-fx')
        : runningTool === 'relight'
          ? t('studio.workshop.tool.relight')
          : t('studio.workshop.tool.cutout')
    statusNote = formatText(t('studio.workshop.opRunning'), {
      label: runningLabel,
      progress: jobCountText(t, runningJob) || jobStatusText(t, runningJob.status),
    })
  } else if (status) {
    statusNote = status
  }

  // ── 接力与推荐点 ──────────────────────────────────────────────
  const handoffSource = result && isWorkshopTool(result.tool) ? result.tool : (opDone ? tool : '')
  const handoff = React.useMemo(
    () => (handoffSource ? nextToolSuggestions({ tool: handoffSource, perception }) : []),
    [handoffSource, perception],
  )
  const primaryHandoff = handoff.length > 0 ? handoff[0] : null
  const handoffNeedsSave = Boolean(result) && savedResult !== result
  const recommendationReady = Boolean(effectiveTag)
    || (!sourcePixels && Boolean(perception.derived && perception.derived.hardPrior))
    || (Boolean(sourcePixels) && ['ready', 'failed', 'skipped'].includes(visionStatus))
  const recommendedTools = recommendationReady ? perception.recommendedTools : []

  // ── 动作 ───────────────────────────────────────────────────────
  function selectWork(entry) {
    if (!entry || !entry.image) return
    pixelCellPinnedRef.current = false
    setSelectedAnchorIndex(null)
    setCompareSpatial(false)
    setShowDepthPreview(false)
    dispatch({ type: 'SELECT_WORK', entry, pinnedInitialTool })
  }

  function switchTool(nextTool) {
    if (!WORKSHOP.tools.includes(nextTool)) return
    setSelectedAnchorIndex(null)
    setCompareSpatial(false)
    setShowDepthPreview(false)
    dispatch({ type: 'SELECT_TOOL', tool: nextTool, autoToolKey: `pixel:${selectedKey}` })
  }

  function toggleGuide() {
    setGuideOpen((previous) => {
      const next = !previous
      writeGuideOpen(next)
      return next
    })
  }

  function patchParams(section, patch) {
    if (!patch || typeof patch !== 'object') return
    if (section === 'pixel' && Object.hasOwn(patch, 'cell')) pixelCellPinnedRef.current = true
    if (section === 'depthFx' && Object.hasOwn(patch, 'mode')) {
      setSelectedAnchorIndex(null)
    }
    if (section === 'depthFx' || section === 'relight') {
      setCompareSpatial(false)
      setShowDepthPreview(false)
    }
    setParams((previous) => {
      if (section !== 'depthFx') {
        return { ...previous, [section]: { ...previous[section], ...patch } }
      }
      const current = previous.depthFx || {}
      const next = { ...current, ...patch }
      if (patch.mode === 'parallax' && !Object.hasOwn(patch, 'autoMotion')) {
        next.autoMotion = true
      }
      const hasShiftPatch = Object.hasOwn(patch, 'shiftX') || Object.hasOwn(patch, 'shiftY')
      if (hasShiftPatch) {
        const pose = normalizeParallaxShift(
          Object.hasOwn(patch, 'shiftX') ? patch.shiftX : current.shiftX,
          Object.hasOwn(patch, 'shiftY') ? patch.shiftY : current.shiftY,
        )
        next.shiftX = pose.shiftX
        next.shiftY = pose.shiftY
        // 手动拖动左右/上下视角滑块时自动暂停微动，消除“边拖边晃”冲突。
        if (!Object.hasOwn(patch, 'autoMotion')) next.autoMotion = false
      }
      return { ...previous, depthFx: next }
    })
  }

  function handleDetect() {
    if (!sourcePixels) {
      dispatch({ type: 'SET_STATUS', status: t('studio.workshop.canvasUnavailable') })
      return
    }
    const grid = detectPixelGridSafe(sourcePixels, { alphaCut: params.pixel.alphaThreshold })
    setDetected(grid)
    if (grid && grid.cell > 1) patchParams('pixel', { cell: grid.cell })
  }

  function handleCancelDepth() {
    depthCanceledRef.current = true
    if (depthAbortRef.current) {
      try { depthAbortRef.current.abort() } catch {}
      depthAbortRef.current = null
    }
    const activeJobId = depthJobContextRef.current?.jobId || pendingDepthJobIdRef.current || depthJobId
    if (activeJobId && compute && typeof compute.cancelJob === 'function') {
      void compute.cancelJob(activeJobId)
    }
    if (activeJobId) untrackSubmittedJob(activeJobId)
    depthJobContextRef.current = null
    pendingDepthJobIdRef.current = ''
    setDepthJobId('')
    setDepthBusy('')
    dispatch({ type: 'SET_STATUS', status: t('studio.workshop.depth.canceled') })
  }

  function handleResetSpatial() {
    const defaults = defaultParams()
    setParams((previous) => resetSpatialModeParams(previous, defaults, tool))
    setSelectedAnchorIndex(null)
    setCompareSpatial(false)
    setShowDepthPreview(false)
    dispatch({ type: 'SET_STATUS', status: '' })
  }

  async function handleComputeDepth(execution = 'edge', options = {}) {
    const ldi = options?.ldi === true
    const reuseDepth = options?.reuseDepth === true
    if (depthBusy) return
    depthCanceledRef.current = false
    if (execution === 'cloud' || execution === 'local') {
      if (!sourcePath || !actions || typeof actions.runWorkshopOp !== 'function') {
        dispatch({
          type: 'SET_STATUS',
          status: t(execution === 'local'
            ? 'studio.workshop.depth.localCudaUnavailable'
            : 'studio.workshop.depth.cloudUnavailable'),
        })
        return
      }
      let submittedOk = false
      setDepthBusy(execution)
      dispatch({
        type: 'SET_STATUS',
        status: t(execution === 'local'
          ? 'studio.workshop.depth.loadingLocalCuda'
          : 'studio.workshop.depth.loadingCloud'),
      })
      try {
        const response = await actions.runWorkshopOp({
          op: WORKSHOP.depth.op,
          path: sourcePath,
          provider: compute?.provider,
          model: execution === 'local' ? depthLocalModel : depthCloudModel,
          execution,
          ...(ldi ? { options: { ldi: true } } : {}),
        })
        if (depthCanceledRef.current) {
          if (response?.ok && response.jobId && compute && typeof compute.cancelJob === 'function') {
            void compute.cancelJob(response.jobId)
          }
          return
        }
        if (!response?.ok) {
          setDepthBusy('')
          dispatch({ type: 'SET_STATUS', status: response?.message || t('studio.workshop.depth.failed') })
          return
        }
        submittedOk = true
        trackSubmittedJob(response.jobId, WORKSHOP.depth.op)
        depthJobContextRef.current = {
          jobId: response.jobId,
          key: localDepthKey,
          sourcePath,
          execution,
        }
        dispatch({ type: 'SET_OP_DONE', opDone: false })
      } finally {
        if (!submittedOk) setDepthBusy('')
      }
      return
    }
    if (!sourcePixels) {
      dispatch({ type: 'SET_STATUS', status: t('studio.workshop.canvasUnavailable') })
      return
    }
    const runner = typeof props.runLocalDepth === 'function' ? props.runLocalDepth : runLocalDepth
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    depthAbortRef.current = controller
    setDepthBusy('edge')
    dispatch({ type: 'SET_STATUS', status: t('studio.workshop.depth.loadingLocal') })
    try {
      let nextDepth = depthState.depth
      let nextModelId = depthState.modelId || edgeDepthModel
      let nextElapsed = depthState.elapsedMs || 0
      if (!reuseDepth || !nextDepth) {
        const result = await runner({
          sourcePixels,
          namespace: workspaceKey,
          modelId: edgeDepthModel,
          signal: controller?.signal,
          onStage(info) {
            if (!info || depthCanceledRef.current) return
            if (info.stage === 'downloading') {
              const total = Number(info.totalBytes) || 0
              const done = Number(info.downloadedBytes) || 0
              const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0
              dispatch({ type: 'SET_STATUS', status: formatText(t('studio.workshop.depth.downloading'), { pct }) })
            } else if (info.stage === 'inferring') {
              dispatch({ type: 'SET_STATUS', status: t('studio.workshop.depth.inferring') })
            }
          },
        })
        if (depthCanceledRef.current || controller?.signal?.aborted) return
        if (!result?.depth) throw new Error('empty depth')
        nextDepth = result.depth
        nextModelId = result.modelId || edgeDepthModel
        nextElapsed = result.elapsedMs || 0
      }

      let ldiResult = null
      let ldiFallbackMessage = ''
      if (ldi) {
        dispatch({ type: 'SET_STATUS', status: t('studio.workshop.depth.ldiInferring') })
        try {
          ldiResult = await runLocalLdiEdge({
            sourcePixels,
            fgDepth: nextDepth,
            edgeDepthModel,
            signal: controller?.signal,
            onStage(info) {
              if (!info || depthCanceledRef.current) return
              if (info.stage === 'downloading') {
                const total = Number(info.totalBytes) || 0
                const done = Number(info.downloadedBytes) || 0
                const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0
                dispatch({ type: 'SET_STATUS', status: formatText(t('studio.workshop.depth.downloading'), { pct }) })
              }
            },
          })
        } catch (error) {
          // LDI 是基础深度之上的增强层。模型损坏、下载失败或算子不可用时，
          // 保留已完成的 depth/normal，让 2.5D 继续使用 JFA 几何补洞。
          if (depthCanceledRef.current || controller?.signal?.aborted || error?.name === 'AbortError') throw error
          const detail = error && error.message ? String(error.message).slice(0, 120) : ''
          ldiFallbackMessage = `${t('studio.workshop.depthFx.ldiFallback')}${detail ? `：${detail}` : ''}`
          ldiResult = null
        }
        if (depthCanceledRef.current || controller?.signal?.aborted) return
      }

      setCompareSpatial(false)
      setShowDepthPreview(false)
      setDepthState({
        key: localDepthKey || `${selectedKey}:local`,
        loading: false,
        depth: nextDepth,
        normal: depthState.normal || normalPixelsFromDepth(nextDepth),
        bgInpaint: ldiResult?.bgInpaint || null,
        bgDepth: ldiResult?.bgDepth || null,
        fgAlpha: ldiResult?.fgAlpha || null,
        quality: ldiResult?.quality || null,
        source: 'local',
        modelId: nextModelId,
        elapsedMs: nextElapsed,
        error: '',
      })
      dispatch({ type: 'SET_STATUS', status: ldiFallbackMessage })
      if (ui && typeof ui.showToast === 'function') ui.showToast(t('studio.workshop.depth.done'), 'success')
    } catch (error) {
      if (depthCanceledRef.current || controller?.signal?.aborted) {
        dispatch({ type: 'SET_STATUS', status: t('studio.workshop.depth.canceled') })
      } else {
        const detail = error && error.message ? String(error.message).slice(0, 180) : ''
        dispatch({
          type: 'SET_STATUS',
          status: `${t('studio.workshop.depth.failed')}${detail ? `：${detail}` : ''}`,
        })
      }
    } finally {
      if (depthAbortRef.current === controller) depthAbortRef.current = null
      setDepthBusy('')
    }
  }

  async function handleRunRelight() {
    if (!sourcePath || !actions || typeof actions.runWorkshopOp !== 'function') {
      dispatch({
        type: 'SET_STATUS',
        status: t(relightExecution === 'local'
          ? 'studio.workshop.relight.localUnavailable'
          : 'studio.workshop.relight.cloudUnavailable'),
      })
      return
    }
    if (busy || opRunning) return
    dispatch({ type: 'SET_BUSY', busy: 'relight' })
    dispatch({ type: 'SET_OP_DONE', opDone: false })
    try {
      const body = {
        op: WORKSHOP.relight.op,
        path: sourcePath,
        provider: compute?.provider,
        model: params.relight.model,
        execution: relightExecution,
        options: {
          prompt: params.relight.prompt,
          steps: params.relight.steps,
          cfg: params.relight.cfg,
          seed: params.relight.seed ?? undefined,
          preset: params.relight.preset,
          lightX: params.relight.lightX,
          lightY: params.relight.lightY,
          lightZ: params.relight.lightZ,
          lightColor: params.relight.color,
        },
      }
      const response = await actions.runWorkshopOp(body)
      if (response?.ok) {
        trackSubmittedJob(response.jobId, WORKSHOP.relight.op)
        dispatch({ type: 'SET_STATUS', status: '' })
      } else {
        dispatch({ type: 'SET_STATUS', status: response?.message || t('studio.workshop.opFailed') })
      }
    } finally {
      dispatch({ type: 'SET_BUSY', busy: '' })
    }
  }

  function deleteSpatialAnchor(index) {
    if (!Number.isInteger(index) || index < 0 || index >= params.depthFx.anchors.length) return
    const anchors = params.depthFx.anchors.filter((_, idx) => idx !== index)
    setSelectedAnchorIndex((prev) => {
      if (prev === null) return null
      if (prev === index) return null
      return prev > index ? prev - 1 : prev
    })
    patchParams('depthFx', { anchors })
    if (status) dispatch({ type: 'SET_STATUS', status: '' })
  }

  const undoLastStroke = React.useCallback(() => {
    setParams((previous) => {
      const current = previous.depthFx.strokes
      if (!Array.isArray(current) || current.length === 0) return previous
      const last = current[current.length - 1]
      const nextStrokes = last && last.strokeId !== undefined
        ? current.filter((item) => item?.strokeId !== last.strokeId)
        : current.slice(0, -1)
      return {
        ...previous,
        depthFx: { ...previous.depthFx, strokes: nextStrokes },
      }
    })
  }, [])

  React.useEffect(() => {
    if (tool !== 'depth-fx' || params.depthFx.mode !== 'fog') return undefined
    const onKeyDown = (event) => {
      if (isTextInputElement(event.target)) return
      if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey) return
      if (String(event.key || '').toLowerCase() !== 'z') return
      if (!params.depthFx.strokes.length) return
      event.preventDefault()
      undoLastStroke()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [tool, params.depthFx.mode, params.depthFx.strokes.length, undoLastStroke])

  function handleSpatialPointer(point, phase, meta) {
    if (!point || !['depth-fx', 'relight'].includes(tool)) return
    const x = Math.max(0, Math.min(1, Number(point.x) || 0))
    const y = Math.max(0, Math.min(1, Number(point.y) || 0))
    if (tool === 'relight') {
      patchParams('relight', { lightX: x, lightY: y })
      return
    }
    const settings = params.depthFx
    if (settings.mode === 'fog' && settings.brushMode) {
      if (phase === 'up') {
        spatialDragRef.current = null
        return
      }
      const last = spatialDragRef.current
      if (phase === 'down') {
        const strokeId = nextStrokeIdRef.current
        nextStrokeIdRef.current += 1
        patchParams('depthFx', {
          strokes: [...settings.strokes, {
            x,
            y,
            radius: settings.brushRadius,
            feather: settings.brushFeather,
            mode: settings.anchorMode,
            strength: 0.9,
            strokeId,
          }].slice(-WORKSHOP.depthFx.fog.brush.maxStrokes),
        })
        spatialDragRef.current = { x, y, strokeId }
        return
      }
      if (last && Math.hypot(x - last.x, y - last.y) < 0.008) return
      const strokeId = last?.strokeId
      patchParams('depthFx', {
        strokes: [...settings.strokes, {
          x,
          y,
          radius: settings.brushRadius,
          feather: settings.brushFeather,
          mode: settings.anchorMode,
          strength: 0.9,
          strokeId,
        }].slice(-WORKSHOP.depthFx.fog.brush.maxStrokes),
      })
      spatialDragRef.current = { x, y, strokeId }
      return
    }
    if (settings.mode === 'fog') {
      if (phase === 'down') {
        const hitIndex = meta && Number.isInteger(meta.anchorIndex) ? meta.anchorIndex : -1
        if (hitIndex >= 0 && hitIndex < settings.anchors.length) {
          const wasSelected = selectedAnchorIndex === hitIndex
          setSelectedAnchorIndex(hitIndex)
          spatialDragRef.current = { anchorIndex: hitIndex, wasSelected, moved: false, startX: x, startY: y }
          return
        }
        if (settings.anchors.length >= WORKSHOP.depthFx.fog.maxAnchors) {
          const message = formatText(t('studio.workshop.depthFx.maxAnchorsReached'), {
            max: WORKSHOP.depthFx.fog.maxAnchors,
          })
          dispatch({ type: 'SET_STATUS', status: message })
          if (ui && typeof ui.showToast === 'function') ui.showToast(message)
          return
        }
        const anchors = [
          ...settings.anchors,
          {
            x,
            y,
            radius: settings.anchorRadius,
            feather: 0.75,
            mode: settings.anchorMode,
            strength: settings.anchorStrength,
          },
        ]
        const nextIndex = anchors.length - 1
        setSelectedAnchorIndex(nextIndex)
        spatialDragRef.current = { anchorIndex: nextIndex, wasSelected: false, moved: true, startX: x, startY: y }
        patchParams('depthFx', { anchors })
      } else if (phase === 'move' && spatialDragRef.current?.anchorIndex >= 0) {
        const drag = spatialDragRef.current
        if (!drag.moved && Math.hypot(x - drag.startX, y - drag.startY) >= 0.005) {
          drag.moved = true
        }
        if (drag.moved) {
          const anchors = settings.anchors.map((anchor, index) => (
            index === drag.anchorIndex ? { ...anchor, x, y } : anchor
          ))
          patchParams('depthFx', { anchors })
        }
      } else if (phase === 'up') {
        const drag = spatialDragRef.current
        spatialDragRef.current = null
        if (drag && drag.wasSelected && !drag.moved && drag.anchorIndex >= 0) {
          deleteSpatialAnchor(drag.anchorIndex)
        }
      }
      return
    }
    if (settings.mode === 'dof') {
      patchParams('depthFx', { focusX: x, focusY: y })
      return
    }
    if (settings.mode === 'parallax') {
      if (legacyParallaxBlocked) return
      if (phase === 'down') {
        const curPose = parallaxPose(settings, parallaxPhaseRef.current)
        spatialDragRef.current = {
          x,
          y,
          baseX: curPose.shiftX,
          baseY: curPose.shiftY,
        }
        // 在画布上按下拖动时立刻定格当前视角并暂停自动微动，消除“边拖边晃”。
        if (settings.autoMotion) {
          patchParams('depthFx', {
            autoMotion: false,
            shiftX: curPose.shiftX,
            shiftY: curPose.shiftY,
          })
        }
      } else if (phase === 'move' && spatialDragRef.current) {
        const start = spatialDragRef.current
        const pose = normalizeParallaxShift(
          start.baseX + (x - start.x) * 2.2,
          start.baseY + (y - start.y) * 2.2,
        )
        patchParams('depthFx', {
          autoMotion: false,
          shiftX: pose.shiftX,
          shiftY: pose.shiftY,
        })
      } else if (phase === 'up') {
        spatialDragRef.current = null
      }
    }
  }

  function clearSpatialPoints() {
    setSelectedAnchorIndex(null)
    if (tool === 'depth-fx') patchParams('depthFx', { anchors: [], strokes: [] })
  }

  async function handleApply() {
    if (tool === 'depth-fx' && params.depthFx.mode === 'parallax') return
    if (!selected || !selected.image) {
      dispatch({ type: 'SET_STATUS', status: t('studio.workshop.statusNoSource') })
      return
    }
    if (!canUseCanvas() || !sourcePixels) {
      dispatch({ type: 'SET_STATUS', status: t('studio.workshop.canvasUnavailable') })
      return
    }
    if (busy) return
    dispatch({ type: 'SET_BUSY', busy: 'apply' })
    let nextResult = null
    try {
      if (tool === 'pixel-snap') {
        const snapped = snapPixelArtSafe(sourcePixels, {
          cell: params.pixel.cell,
          colors: params.pixel.colors,
          alphaThreshold: params.pixel.alphaThreshold,
          scale: params.pixel.scale,
        })
        if (!snapped) throw new Error('snap failed')
        const pixels = { width: snapped.width, height: snapped.height, data: snapped.data }
        const canvas = createCanvas(pixels.width, pixels.height)
        if (!canvas || !drawPixels(canvas, pixels)) throw new Error('draw failed')
        const data = canvasDataUrl(canvas)
        if (!data) throw new Error('encode failed')
        nextResult = {
          tool,
          primary: { data, width: pixels.width, height: pixels.height },
          channels: [{
            role: 'pixel',
            format: 'png',
            data,
            label: t('studio.workshop.channel.pixel'),
            width: pixels.width,
            height: pixels.height,
          }],
          meta: {
            cell: params.pixel.cell,
            colors: params.pixel.colors,
            alphaThreshold: params.pixel.alphaThreshold,
            scale: params.pixel.scale,
            detected: detected ? { cell: detected.cell, confidence: detected.confidence } : null,
          },
        }
      } else if (tool === 'sprite-slice') {
        const sliced = spriteFrames || sliceSpriteFramesSafe(sourcePixels, {
          rows: params.sprite.rows,
          cols: params.sprite.cols,
          trimAlpha: params.sprite.trimAlpha,
        })
        if (!sliced || !Array.isArray(sliced.frames) || sliced.frames.length === 0) throw new Error('slice failed')
        const primary = await imageUrlToDataUrl(sourceUrl, { maxEdge: WORKSHOP.sprite.maxInputEdge })
        if (!primary) throw new Error('encode failed')
        setSpriteFrames(sliced)
        nextResult = {
          tool,
          primary: {
            data: primary,
            width: Number(selected.image.width) || 0,
            height: Number(selected.image.height) || 0,
          },
          channels: [
            { role: 'atlas', format: 'json', data: JSON.stringify(sliced.atlas), label: t('studio.workshop.channel.atlas') },
            { role: 'spritesheet', format: 'png', data: primary, label: t('studio.workshop.channel.spritesheet') },
          ],
          meta: {
            rows: params.sprite.rows,
            cols: params.sprite.cols,
            frameMs: params.sprite.frameMs,
            trimAlpha: params.sprite.trimAlpha === true,
            count: sliced.frames.length,
          },
        }
      } else if (tool === 'tile') {
        const processed = params.tile.blend
          ? blendSeamEdgesSafe(sourcePixels, { borderRatio: params.tile.blendRatio })
          : sourcePixels
        if (!processed) throw new Error('blend failed')
        const pixels = { width: processed.width, height: processed.height, data: processed.data }
        const canvas = createCanvas(pixels.width, pixels.height)
        if (!canvas || !drawPixels(canvas, pixels)) throw new Error('draw failed')
        const data = canvasDataUrl(canvas)
        if (!data) throw new Error('encode failed')
        setSeam(seamMaeSafe(processed))
        nextResult = {
          tool,
          primary: { data, width: pixels.width, height: pixels.height },
          channels: [{
            role: 'tile',
            format: 'png',
            data,
            label: t('studio.workshop.channel.tile'),
            width: pixels.width,
            height: pixels.height,
          }],
          meta: {
            blend: params.tile.blend === true,
            blendRatio: params.tile.blendRatio,
            before: seam ? { maxSeamMae: seam.maxSeamMae, isSeamless: seam.isSeamless } : null,
          },
        }
      } else if (tool === 'depth-fx') {
        if (!depthState.depth) throw new Error('depth required')
        const fullDepth = resizeDepth(depthState.depth, sourcePixels.width, sourcePixels.height)
        const normalPixels = depthState.normal
          ? resizePixels(depthState.normal, Math.max(sourcePixels.width, sourcePixels.height))
          : normalPixelsFromDepth(fullDepth)
        const settings = params.depthFx
        const applyOptions = {
          mode: settings.mode,
          color: settings.color,
          density: settings.density,
          startDepth: settings.startDepth,
          falloff: settings.falloff,
          groundBias: settings.groundBias,
          horizon: settings.horizon,
          blend: settings.blend,
          anchors: settings.anchors,
          strokes: settings.strokes,
          normal: normalPixels,
          desaturate: settings.desaturate,
          haze: settings.haze,
          contrast: settings.contrast,
          focusX: settings.focusX,
          focusY: settings.focusY,
          aperture: settings.aperture,
          blur: settings.blur,
          tiltShift: settings.tiltShift,
        }
        const gpuRendered = await renderDepthFxWebGPU(sourcePixels, depthState.depth, {
          ...applyOptions,
          readPixels: true,
        })
        const glRendered = gpuRendered?.pixels
          ? null
          : renderDepthFxWebGL(sourcePixels, depthState.depth, { ...applyOptions, readPixels: true })
        const rendered = gpuRendered?.pixels
          || glRendered?.pixels
          || applyDepthFx(sourcePixels, fullDepth, applyOptions)
        if (!rendered) throw new Error('render failed')
        const data = pixelsToDataUrl(rendered)
        if (!data) throw new Error('encode failed')
        const depthData = pixelsToDataUrl(pixelsFromDepth(fullDepth))
        const normalData = pixelsToDataUrl(normalPixels)
        const bgInpaintData = depthState.bgInpaint ? pixelsToDataUrl(depthState.bgInpaint) : ''
        const bgDepthData = depthState.bgDepth ? pixelsToDataUrl(pixelsFromDepth(depthState.bgDepth)) : ''
        let fgAlphaData = ''
        if (depthState.fgAlpha?.data) {
          const fw = depthState.fgAlpha.width
          const fh = depthState.fgAlpha.height
          const srcA = depthState.fgAlpha.data
          if (srcA.length >= fw * fh * 4) {
            fgAlphaData = pixelsToDataUrl(depthState.fgAlpha)
          } else if (srcA.length >= fw * fh) {
            const rgba = new Uint8ClampedArray(fw * fh * 4)
            for (let i = 0; i < fw * fh; i += 1) {
              const v = Math.max(0, Math.min(255, Math.round((srcA[i] > 1 ? srcA[i] : srcA[i] * 255))))
              rgba[i * 4] = v
              rgba[i * 4 + 1] = v
              rgba[i * 4 + 2] = v
              rgba[i * 4 + 3] = 255
            }
            fgAlphaData = pixelsToDataUrl({ width: fw, height: fh, data: rgba })
          }
        }
        nextResult = {
          tool,
          primary: { data, width: rendered.width, height: rendered.height },
          channels: [
            { role: 'depthfx', format: 'png', data, label: t('studio.workshop.channel.depthfx'), width: rendered.width, height: rendered.height },
            ...(depthData ? [{ role: 'depth', format: 'png', data: depthData, label: t('studio.workshop.channel.depth'), width: fullDepth.width, height: fullDepth.height }] : []),
            ...(normalData ? [{ role: 'normal', format: 'png', data: normalData, label: t('studio.workshop.channel.normal'), width: normalPixels.width, height: normalPixels.height }] : []),
            ...(bgInpaintData ? [{ role: 'bg_inpaint', format: 'png', data: bgInpaintData, label: t('studio.workshop.channel.bg_inpaint'), width: depthState.bgInpaint.width, height: depthState.bgInpaint.height }] : []),
            ...(bgDepthData ? [{ role: 'bg_depth', format: 'png', data: bgDepthData, label: t('studio.workshop.channel.bg_depth'), width: depthState.bgDepth.width, height: depthState.bgDepth.height }] : []),
            ...(fgAlphaData ? [{ role: 'fg_alpha', format: 'png', data: fgAlphaData, label: t('studio.workshop.channel.fg_alpha'), width: depthState.fgAlpha.width, height: depthState.fgAlpha.height }] : []),
          ],
          meta: {
            ...settings,
            mode: settings.mode,
            color: settings.color,
            density: settings.density,
            startDepth: settings.startDepth,
            falloff: settings.falloff,
            groundBias: settings.groundBias,
            horizon: settings.horizon,
            blend: settings.blend,
            anchors: settings.anchors,
            strokes: settings.strokes,
            focusX: settings.focusX,
            focusY: settings.focusY,
            aperture: settings.aperture,
            blur: settings.blur,
            tiltShift: settings.tiltShift,
            depthSource: depthState.source,
            depthModel: depthState.modelId,
          },
        }
      } else if (tool === 'relight' && params.relight.tab === 'physical') {
        if (!depthState.depth) throw new Error('depth required')
        const fullDepth = resizeDepth(depthState.depth, sourcePixels.width, sourcePixels.height)
        const albedo = materialState.albedo
          ? resizePixels(materialState.albedo, Math.max(sourcePixels.width, sourcePixels.height))
          : null
        const normalPixels = materialState.normal
          ? resizePixels(materialState.normal, Math.max(sourcePixels.width, sourcePixels.height))
          : (depthState.normal
            ? resizePixels(depthState.normal, Math.max(sourcePixels.width, sourcePixels.height))
            : normalPixelsFromDepth(fullDepth))
        const roughness = materialState.roughness
          ? resizePixels(materialState.roughness, Math.max(sourcePixels.width, sourcePixels.height))
          : null
        const metallic = materialState.metallic
          ? resizePixels(materialState.metallic, Math.max(sourcePixels.width, sourcePixels.height))
          : null
        const applyRelightOptions = {
          albedo,
          normal: normalPixels,
          hasPbrNormal: Boolean(materialState.normal),
          roughness,
          metallic,
          lightX: params.relight.lightX,
          lightY: params.relight.lightY,
          lightZ: params.relight.lightZ,
          intensity: params.relight.intensity,
          color: params.relight.color,
          rim: params.relight.rim,
          ambient: params.relight.ambient,
          shadow: params.relight.shadow,
          spot: params.relight.spot,
          gi: params.relight.gi,
        }
        const gpuRendered = await renderPhysicalRelightWebGPU(sourcePixels, fullDepth, {
          ...applyRelightOptions,
          readPixels: true,
        })
        const rendered = gpuRendered?.pixels || applyPhysicalRelight(sourcePixels, fullDepth, applyRelightOptions)
        if (!rendered) throw new Error('render failed')
        const data = pixelsToDataUrl(rendered)
        const depthData = pixelsToDataUrl(pixelsFromDepth(fullDepth))
        const normalData = pixelsToDataUrl(normalPixels)
        if (!data) throw new Error('encode failed')
        nextResult = {
          tool,
          primary: { data, width: rendered.width, height: rendered.height },
          channels: [
            { role: 'relit', format: 'png', data, label: t('studio.workshop.channel.relit'), width: rendered.width, height: rendered.height },
            ...(depthData ? [{ role: 'depth', format: 'png', data: depthData, label: t('studio.workshop.channel.depth'), width: fullDepth.width, height: fullDepth.height }] : []),
            ...(normalData ? [{ role: 'normal', format: 'png', data: normalData, label: t('studio.workshop.channel.normal'), width: normalPixels.width, height: normalPixels.height }] : []),
          ],
          meta: {
            mode: 'physical',
            ...params.relight,
            depthSource: depthState.source,
            depthModel: depthState.modelId,
            pbr: Boolean(materialState.albedo),
          },
        }
      }
    } catch (error) {
      const statusKey = error?.message === 'depth required'
        ? 'studio.workshop.depth.required'
        : 'studio.workshop.applyFailed'
      dispatch({ type: 'SET_STATUS', status: t(statusKey) })
      dispatch({ type: 'SET_BUSY', busy: '' })
      return
    }
    dispatch({ type: 'SET_BUSY', busy: '' })
    if (nextResult) {
      const autoChannel = nextResult.tool === 'pixel-snap'
        ? 'pixel'
        : nextResult.tool === 'tile'
          ? 'tile'
          : nextResult.tool === 'depth-fx'
            ? 'depthfx'
            : nextResult.tool === 'relight'
              ? 'relit'
              : ''
      await commitResult(nextResult, 'studio.workshop.appliedSaved', { autoChannel })
    }
  }

  async function handleVectorize() {
    if (!selected || !selected.image || !sourcePath) {
      dispatch({ type: 'SET_STATUS', status: t('studio.workshop.statusNoSource') })
      return
    }
    if (busy) return
    dispatch({ type: 'SET_BUSY', busy: 'vectorize' })
    try {
      const response = await vectorizeToSvg({ path: sourcePath, options: { ...params.vector } })
      if (!response.ok) {
        dispatch({
          type: 'SET_STATUS',
          status: `${t('studio.workshop.vectorizeFailed')}${response.message ? `：${response.message}` : ''}`,
        })
        return
      }
      const primary = await imageUrlToDataUrl(sourceUrl, { maxEdge: WORKSHOP.vector.maxInputEdge })
      await commitResult({
        tool: 'vectorize',
        primary: primary
          ? {
              data: primary,
              width: Number(selected.image.width) || response.width || 0,
              height: Number(selected.image.height) || response.height || 0,
            }
          : null,
        svg: response.svg,
        channels: [{
          role: 'svg',
          format: 'svg',
          data: response.svg,
          label: t('studio.workshop.channel.svg'),
          width: response.width || 0,
          height: response.height || 0,
        }],
        meta: {
          colorPrecision: params.vector.colorPrecision,
          filterSpeckle: params.vector.filterSpeckle,
          colormode: params.vector.colormode,
          hierarchy: params.vector.hierarchy,
          mode: params.vector.mode,
        },
      }, 'studio.workshop.vectorizedSaved', { autoChannel: 'svg' })
    } finally {
      dispatch({ type: 'SET_BUSY', busy: '' })
    }
  }

  function handleCancelCutout() {
    cutoutCanceledRef.current = true
    if (cutoutAbortRef.current) {
      try { cutoutAbortRef.current.abort() } catch {}
      cutoutAbortRef.current = null
    }
    dispatch({ type: 'SET_BUSY', busy: '' })
    dispatch({ type: 'SET_STATUS', status: t('studio.workshop.cutout.canceled') })
  }

  async function handleRunLocalCutout() {
    if (!selected || !selected.image || !sourceUrl) {
      dispatch({ type: 'SET_STATUS', status: t('studio.workshop.statusNoSource') })
      return
    }
    if (busy) return
    const runner = typeof props.runLocalCutout === 'function' ? props.runLocalCutout : runLocalCutout
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    cutoutCanceledRef.current = false
    cutoutAbortRef.current = controller
    dispatch({ type: 'SET_BUSY', busy: 'cutout' })
    dispatch({ type: 'SET_OP_DONE', opDone: false })
    dispatch({ type: 'SET_STATUS', status: t('studio.workshop.cutout.preparing') })
    try {
      const cutout = await runner({
        sourceUrl,
        signal: controller?.signal,
        onStage(info) {
          if (!info || cutoutCanceledRef.current) return
          if (info.stage === 'downloading') {
            const total = Number(info.totalBytes) || 0
            const done = Number(info.downloadedBytes) || 0
            const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0
            dispatch({ type: 'SET_STATUS', status: formatText(t('studio.workshop.cutout.downloading'), { pct }) })
          } else if (info.stage === 'loading') {
            dispatch({ type: 'SET_STATUS', status: t('studio.workshop.cutout.loadingModel') })
          } else if (info.stage === 'inferring') {
            dispatch({ type: 'SET_STATUS', status: t('studio.workshop.cutout.inferring') })
          }
        },
      })
      if (cutoutCanceledRef.current || controller?.signal?.aborted) return
      if (!cutout || !cutout.data) throw new Error('empty cutout')
      await commitResult({
        tool: 'cutout',
        primary: {
          data: cutout.data,
          width: Number(cutout.width) || Number(selected.image.width) || 0,
          height: Number(cutout.height) || Number(selected.image.height) || 0,
        },
        channels: [{
          role: 'cutout',
          format: 'png',
          data: cutout.data,
          label: t('studio.workshop.channel.cutout'),
          width: Number(cutout.width) || Number(selected.image.width) || 0,
          height: Number(cutout.height) || Number(selected.image.height) || 0,
        }],
        meta: {
          mode: 'local',
          model: cutout.modelId || 'rmbg-1.4',
          ep: cutout.ep || 'webgpu',
          elapsedMs: cutout.elapsedMs || 0,
        },
      }, 'studio.workshop.opDone', { autoChannel: 'cutout', opDone: true })
    } catch (error) {
      if (cutoutCanceledRef.current || controller?.signal?.aborted || error?.name === 'AbortError') {
        dispatch({ type: 'SET_STATUS', status: t('studio.workshop.cutout.canceled') })
      } else {
        const detail = error && error.message ? String(error.message).slice(0, 180) : ''
        dispatch({ type: 'SET_STATUS', status: `${t('studio.workshop.cutout.failed')}${detail ? `：${detail}` : ''}` })
      }
    } finally {
      if (cutoutAbortRef.current === controller) cutoutAbortRef.current = null
      dispatch({ type: 'SET_BUSY', busy: '' })
    }
  }

  async function submitWorkshopGpuOp(body) {
    if (!selected || !selected.image || !sourcePath) {
      dispatch({ type: 'SET_STATUS', status: t('studio.workshop.statusNoSource') })
      return
    }
    if (!actions || typeof actions.runWorkshopOp !== 'function') {
      dispatch({ type: 'SET_STATUS', status: t('studio.workshop.opFailed') })
      return
    }
    if (busy) return
    dispatch({ type: 'SET_BUSY', busy: 'op' })
    dispatch({ type: 'SET_OP_DONE', opDone: false })
    try {
      const response = await actions.runWorkshopOp(body)
      if (response && response.ok) {
        trackSubmittedJob(response.jobId, body.op)
        dispatch({ type: 'SET_STATUS', status: '' })
      } else {
        dispatch({ type: 'SET_STATUS', status: response?.message || t('studio.workshop.opFailed') })
      }
    } finally {
      dispatch({ type: 'SET_BUSY', busy: '' })
    }
  }

  async function handleRunCutout() {
    if (cutoutTierState !== 'quality') {
      return handleRunLocalCutout()
    }
    return submitWorkshopGpuOp({
      op: WORKSHOP.cutout.op,
      path: sourcePath,
      provider: compute?.provider,
      model: cutoutModelState,
      execution: cutoutExecution,
    })
  }

  async function handleRunGpu() {
    return submitWorkshopGpuOp({
      op: WORKSHOP.pbr.op,
      path: sourcePath,
      provider: compute?.provider,
      model: pbrModel,
      execution: pbrExecution,
      options: { steps: pbrSteps },
    })
  }

  async function importImageFile(file) {
    if (!file || busy === 'upload') return
    if (file.type) {
      const fileError = importFileErrorOf(file)
      if (fileError) {
        const message = formatText(t(fileError), fileError === 'studio.import.tooLarge' ? { size: importMaxMiB() } : null)
        dispatch({ type: 'SET_STATUS', status: message })
        if (ui && typeof ui.showToast === 'function') ui.showToast(message, 'error')
        return
      }
    }
    dispatch({ type: 'SET_BUSY', busy: 'upload' })
    try {
      const rawData = await fileToDataUrl(file)
      if (!rawData) throw new Error('read failed')
      const data = await transcodeWebpDataUrl(rawData, { maxBytes: IMPORT.maxBytes })
      const entry = await importImageMutation.mutateAsync({ data, name: file.name })
      if (!entry || !entry.image) throw new Error('import failed')
      setUploadedWorks((previous) => [entry, ...previous])
      selectWork(entry)
    } catch {
      dispatch({ type: 'SET_STATUS', status: t('studio.workshop.uploadFailed') })
      if (ui && typeof ui.showToast === 'function') ui.showToast(t('studio.workshop.uploadFailed'), 'error')
    } finally {
      dispatch({ type: 'SET_BUSY', busy: '' })
    }
  }

  const importFileRef = React.useRef(importImageFile)
  importFileRef.current = importImageFile

  React.useEffect(() => {
    const onPaste = (event) => {
      const target = event?.target || (typeof document !== 'undefined' ? document.activeElement : null)
      if (isTextInputElement(target)) return
      const file = pickClipboardImageFile(event?.clipboardData)
      if (!file) return
      event.preventDefault?.()
      void importFileRef.current?.(file)
    }
    document.addEventListener('paste', onPaste)
    return () => {
      document.removeEventListener('paste', onPaste)
    }
  }, [])

  async function handleFileChange(event) {
    const input = event && event.target ? event.target : null
    const file = input && input.files && input.files[0] ? input.files[0] : null
    if (!file) return
    try {
      await importImageFile(file)
    } finally {
      if (input) input.value = ''
    }
  }

  async function handleHandoff(targetTool) {
    if (!isWorkshopTool(targetTool) || targetTool === tool) return
    if (busy) return
    let entry = null
    if (handoffNeedsSave) {
      entry = await commitResult(result)
      if (!entry) return
    }
    pixelCellPinnedRef.current = false
    dispatch({ type: 'HANDOFF', targetTool, entry })
  }

  const showOpenLatest = Boolean(latestSettledEntry && workKeyOf(selected) !== workKeyOf(latestSettledEntry))

  function handleOpenLatest() {
    if (!latestSettledEntry) return
    selectWork(latestSettledEntry)
  }

  function handleCloseWorkshop() {
    if (actions && typeof actions.closeWorkshop === 'function') actions.closeWorkshop()
    else if (ui && typeof ui.setView === 'function') ui.setView('studio')
  }

  /**
   * 工坊深度图 → 创作台结构控制（Phase 2A）：把已算好的深度场写成 `depth` 控制图。
   * 深度来源在工坊内部是 `0 = 近 / 1 = 远`，`useDepthAsControl` 负责编码成
   * 「白近黑远」连续灰阶并切回创作台；这里只做可用性判断与反馈。
   */
  function handleUseDepthAsControl() {
    if (!controlFeatureEnabled()) return
    if (!depthState.depth) {
      if (ui && typeof ui.showToast === 'function') ui.showToast(t('studio.control.depthMissing'), 'error')
      return
    }
    if (!actions || typeof actions.useDepthAsControl !== 'function') return
    // biome-ignore lint/correctness/useHookAtTopLevel: action handler, not a React hook
    actions.useDepthAsControl({
      depth: depthState.depth,
      name: workNameOf(activeWork && activeWork.image),
    })
  }

  const canApply = Boolean(activeWork && activeWork.image)
  const canRunGpu = Boolean(activeWork && activeWork.image && sourcePath)
  const depthReady = Boolean(depthState.depth)
  const showStudioHint = perception.showStudioReturnHint && !studioHintDismissed
  const originalCompareUrl = (channelList[0] && channelList[0].url) || sourceUrl
  const canCompareSpatial = Boolean(
    (depthReady && !legacyParallaxBlocked && (tool === 'depth-fx' || (tool === 'relight' && params.relight.tab === 'physical')))
    || (tool === 'pixel-snap' && originalCompareUrl && preview?.type === 'image' && preview?.url
      && (Boolean(livePixelPreview) || preview.url !== originalCompareUrl))
    || (tool === 'tile' && originalCompareUrl && preview?.type === 'image' && preview?.url
      && (params.tile.blend || preview.url !== originalCompareUrl)),
  )
  const canShowDepth = Boolean(depthReady && ['depth-fx', 'relight'].includes(tool))
  const isRelightOrbChannel = ['source', 'relit'].includes(channel)
  const stageInteraction = (showDepthPreview || compareSpatial || legacyParallaxBlocked)
    ? null
    : tool === 'depth-fx'
      ? {
          mode: params.depthFx.mode,
          anchors: params.depthFx.anchors,
          selectedAnchorIndex,
          onSelectAnchor: setSelectedAnchorIndex,
          onDeleteAnchor: deleteSpatialAnchor,
          anchorMode: params.depthFx.anchorMode,
          focusX: params.depthFx.focusX,
          focusY: params.depthFx.focusY,
          brushMode: params.depthFx.brushMode,
          brushRadius: params.depthFx.brushRadius,
          onPointer: handleSpatialPointer,
        }
      : tool === 'relight'
        && ['physical', 'cloud'].includes(params.relight.tab)
        && isRelightOrbChannel
        ? {
            mode: 'relight',
            ai: params.relight.tab === 'cloud',
            lightX: params.relight.lightX,
            lightY: params.relight.lightY,
            onPointer: params.relight.tab === 'cloud'
              ? (point) => patchParams('relight', {
                  lightX: Math.max(0, Math.min(1, Number(point?.x) || 0)),
                  lightY: Math.max(0, Math.min(1, Number(point?.y) || 0)),
                })
              : handleSpatialPointer,
          }
        : null
  const stageHandoff = primaryHandoff ? (
    <button
      type="button"
      className="ofs-workshop-continue"
      data-tool={primaryHandoff.tool}
      data-needs-save={handoffNeedsSave ? 'true' : 'false'}
      title={handoffNeedsSave
        ? `${t(primaryHandoff.reasonKey)} · ${t('studio.workshop.handoff.saveFirst')}`
        : t(primaryHandoff.reasonKey)}
      disabled={busy !== ''}
      onClick={() => { void handleHandoff(primaryHandoff.tool) }}
    >
      <Icon name={TOOL_ICONS[primaryHandoff.tool] || 'image'} size={12} />
      {formatText(t('studio.workshop.handoff.action'), {
        label: t(`studio.workshop.handoff.to.${primaryHandoff.tool}`),
      })}
      <Icon name="chevronRight" size={11} />
    </button>
  ) : null
  const stageNotice = showStudioHint ? (
    <div className="ofs-workshop-canvas-hint" role="note">
      <span className="ofs-workshop-canvas-hint-text">{t('studio.workshop.canvasHint.text')}</span>
      <button
        type="button"
        className="ofs-workshop-canvas-hint-link"
        onClick={handleCloseWorkshop}
      >
        {t('studio.workshop.canvasHint.action')}
        <Icon name="chevronRight" size={11} />
      </button>
      <button
        type="button"
        className="ofs-workshop-canvas-hint-close"
        aria-label={t('studio.workshop.canvasHint.dismiss')}
        onClick={() => dispatch({ type: 'DISMISS_STUDIO_HINT' })}
      >
        <Icon name="close" size={11} />
      </button>
    </div>
  ) : null
  const stageProps = {
    t,
    tool,
    repeat,
    playing,
    canPlay,
    onTogglePlay: () => canPlay && dispatch({ type: 'TOGGLE_PLAY' }),
    channelList,
    activeChannel: channel,
    onChannel: (nextChannel) => dispatch({ type: 'SELECT_CHANNEL', channel: nextChannel }),
    tilePreview,
    canTile,
    onToggleTilePreview: () => canTile && dispatch({ type: 'TOGGLE_TILE_PREVIEW' }),
    cell: params.pixel.cell,
    rows: params.sprite.rows,
    cols: params.sprite.cols,
    spriteFrames,
    frameMs: params.sprite.frameMs,
    sourceWidth: Number(selected && selected.image ? selected.image.width : 0) || 0,
    sourceHeight: Number(selected && selected.image ? selected.image.height : 0) || 0,
    sourceUrl,
    originalUrl: originalCompareUrl,
    sourcePath,
    svgStats,
    canCompareSvg: Boolean(sourceUrl && preview && preview.type === 'svg'),
    compareSvg,
    onToggleCompareSvg: () => dispatch({ type: 'TOGGLE_COMPARE_SVG' }),
    onCopySvg: handleCopySvg,
    previewRatio,
    spatialInteraction: stageInteraction,
    canCompareSpatial,
    compareSpatial,
    onToggleCompareSpatial: () => {
      setShowDepthPreview(false)
      setCompareSpatial((previous) => !previous)
    },
    canShowDepth,
    showDepthPreview,
    onToggleDepthPreview: () => {
      setCompareSpatial(false)
      setShowDepthPreview((previous) => !previous)
    },
    onDropFile: (file) => { void importImageFile(file) },
    handoff: stageHandoff,
    notice: stageNotice,
  }
  return (
    <section className="ofs-workshop" data-view-enter={props.viewEnter ? 'true' : undefined}>
      <header className="ofs-workshop-head">
        <div className="ofs-workshop-tools" role="toolbar" aria-label={t('studio.workshop.toolsLabel')}>
          {TOOL_CLUSTERS.map((cluster) => (
            <ToolCluster
              key={cluster.id}
              t={t}
              cluster={cluster}
              activeTool={tool}
              recommendedTools={recommendedTools}
              onSelect={switchTool}
            />
          ))}
        </div>
      </header>

      <div className="ofs-workshop-body">
        <aside className="ofs-workshop-side">
          <WorkshopWorksCard
            t={t}
            recentWorks={recentWorks}
            selected={selected}
            selectedRootKey={selectedRootKey}
            versions={versionList}
            busy={busy}
            library={library}
            onSelectWork={selectWork}
            onFileChange={handleFileChange}
            onDropFile={(file) => { void importImageFile(file) }}
          />

          <section className="ofs-workshop-params-wrap ofs-workshop-card--params">
            <div className="ofs-workshop-section-head">
              <h3 className="ofs-workshop-tool-title" key={tool}>
                <Icon name={TOOL_ICONS[tool] || 'image'} size={16} />
                {t(`studio.workshop.tool.${tool}`)}
              </h3>
              <div className="ofs-workshop-section-tools">
                <button
                  type="button"
                  className={guideOpen ? 'ofs-workshop-guide-trigger is-on' : 'ofs-workshop-guide-trigger'}
                  aria-expanded={guideOpen ? 'true' : 'false'}
                  aria-controls="ofs-workshop-guide"
                  aria-label={t(guideOpen ? 'studio.workshop.guide.collapse' : 'studio.workshop.guide.expand')}
                  title={t(guideOpen ? 'studio.workshop.guide.collapse' : 'studio.workshop.guide.expand')}
                  onClick={toggleGuide}
                >
                  ?
                </button>
              </div>
            </div>
            <div className="ofs-workshop-params" key={tool}>
              <WorkshopParams
                t={t}
                tool={tool}
                guideOpen={guideOpen}
                computeHardware={compute?.hardware}
                pixel={params.pixel}
                setPixel={(patch) => patchParams('pixel', patch)}
                sprite={params.sprite}
                setSprite={(patch) => patchParams('sprite', patch)}
                tile={params.tile}
                setTile={(patch) => patchParams('tile', patch)}
                vector={params.vector}
                setVector={(patch) => patchParams('vector', patch)}
                cutoutTier={cutoutTierState}
                setCutoutTier={setCutoutTier}
                cutoutModel={cutoutModelState}
                setCutoutModel={setCutoutModel}
                cutoutExecution={cutoutExecution}
                setCutoutExecution={setCutoutExecution}
                cutoutEdgeCapability={cutoutEdgeCapability}
                cutoutCapability={cutoutCapability}
                cutoutSuggestion={cutoutSuggestion}
                onRunCutout={handleRunCutout}
                pbrExecution={pbrExecution}
                setPbrExecution={setPbrExecution}
                pbrCapability={pbrCapability}
                pbrSuggestion={pbrSuggestion}
                pbrModel={pbrModel}
                setPbrModel={setPbrModel}
                pbrSteps={pbrSteps}
                setPbrSteps={setPbrSteps}
                depthFx={params.depthFx}
                setDepthFx={(patch) => patchParams('depthFx', patch)}
                depthState={depthState}
                depthBusy={depthBusy}
                depthReady={depthReady}
                depthExecution={depthExecution}
                setDepthExecution={setDepthExecution}
                edgeDepthModel={edgeDepthModel}
                setEdgeDepthModel={setEdgeDepthModel}
                depthLocalModel={depthLocalModel}
                setDepthLocalModel={setDepthLocalModel}
                depthLocalCapability={depthLocalCapability}
                depthCloudModel={depthCloudModel}
                setDepthCloudModel={setDepthCloudModel}
                onComputeDepth={handleComputeDepth}
                legacyParallaxBlocked={legacyParallaxBlocked}
                onRecenterParallax={() => patchParams('depthFx', { shiftX: 0, shiftY: 0, autoMotion: false })}
                spatial3dgsEnabled={ui?.experimental?.spatial3dgs === true}
                onRunSpatial3dgs={
                  sourcePath && actions && typeof actions.runSpatial3dgs === 'function'
                    ? () => {
                        actions.setWorkshopFocus?.(sourcePath)
                        return actions.runSpatial3dgs({ sourcePath })
                      }
                    : undefined
                }
                onUseDepthAsControl={controlFeatureEnabled() ? handleUseDepthAsControl : undefined}
                onCancelDepth={handleCancelDepth}
                onClearSpatialPoints={clearSpatialPoints}
                onUndoLastStroke={undoLastStroke}
                onResetSpatial={handleResetSpatial}
                relight={params.relight}
                setRelight={(patch) => patchParams('relight', patch)}
                materialReady={Boolean(materialState.albedo)}
                relightExecution={relightExecution}
                setRelightExecution={setRelightExecution}
                relightCapability={relightCapability}
                relightSuggestion={relightSuggestion}
                onRunRelight={handleRunRelight}
                detected={sourcePixels ? detected : null}
                seam={tool === 'tile' && params.tile.blend && liveTileSeam ? liveTileSeam : (sourcePixels ? seam : null)}
                spriteFrames={sourcePixels ? spriteFrames : null}
                svgStats={tool === 'vectorize' ? svgStats : null}
                busy={busy}
                opRunning={opRunning}
                canApply={canApply}
                canRunGpu={canRunGpu}
                modelReady
                status={statusNote}
                onDetect={handleDetect}
                onApply={handleApply}
                onVectorize={handleVectorize}
                onRunLocalCutout={handleRunLocalCutout}
                onCancelCutout={handleCancelCutout}
                onRunGpu={handleRunGpu}
              />
            </div>
            {showOpenLatest ? (
              <button type="button" className="ofs-workshop-open-latest" onClick={handleOpenLatest}>
                <Icon name="images" size={14} />
                {t('studio.workshop.openLatest')}
              </button>
            ) : null}
          </section>
        </aside>

        <section className="ofs-workshop-canvas-wrap">
          <WorkshopSpatialPreview
            preview={preview}
            stageProps={stageProps}
            active={isSpatialPreviewActive}
            inputs={spatialPreviewInputs}
            tool={tool}
            sourcePath={sourcePath}
            depthSettings={params.depthFx}
            relightSettings={params.relight}
            hasPbrNormal={Boolean(materialState.normal)}
            phaseRef={parallaxPhaseRef}
          />
          {!canUseCanvas() || pixelLoadFailed ? (
            <p className="ofs-workshop-capability">{t('studio.workshop.capabilityMissing')}</p>
          ) : null}
        </section>
      </div>
    </section>
  )
}

/** 工坊页的图片工具能力判定（供测试与外部入口复用）。 */
export function workshopToolKind(tool) {
  if (LOCAL_TOOLS.has(tool)) return 'local'
  if (GPU_TOOLS.has(tool)) return 'gpu'
  return 'unknown'
}

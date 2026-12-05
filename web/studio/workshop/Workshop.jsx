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
import { importImageFile } from '../../api/resources.js'
import { resourceFetch } from '../../api.js'
import {
  vectorizeWorkshopImage,
} from '../../api/workshop.js'
import { transcodeWebpDataUrl } from '../imageFile.js'
import { formatText } from '../../logic/format.js'
import { controlFeatureEnabled } from '../../logic/control.js'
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
import { applyPhysicalRelight } from '../../logic/relight.js'
import { renderPhysicalRelightWebGL } from '../../logic/relightWebGL.js'
import { renderPhysicalRelightWebGPU } from '../../logic/relightWebGPU.js'
import { jobCountText, jobStatusText } from '../../logic/status.js'
import {
  isWorkshopTool,
  nextToolSuggestions,
  workshopToolGroups,
} from '../../logic/workshopPerception.js'
import { Icon } from '../icons.jsx'
import { useSlidingThumb } from '../hooks/useSlidingThumb.js'
import { parallaxPose, spatialPreviewIsActive } from './spatialPreview.js'
import { WorkshopParams, readGuideOpen, writeGuideOpen } from './WorkshopParams.jsx'
import { WorkshopStage } from './WorkshopStage.jsx'
import { WorkshopSpatialPreview } from './WorkshopSpatialPreview.jsx'
import { WorkshopWorksCard } from './WorkshopWorksCard.jsx'
import { Mesh3DAction } from './Mesh3DAction.jsx'
import {
  buildChannelList,
  buildRecentWorkGroups,
  createInitialWorkshopState,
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
  workshopVisionPixels,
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
  vectorize: 'sparkles',
  cutout: 'focus',
  pbr: 'cube',
  'depth-fx': 'mountains',
  relight: 'sun',
  mesh3d: 'cube',
}

/** 工具领域分栏（不改变 `WORKSHOP.tools` 契约与保存链路，只决定顶栏里的分组）。 */
const TOOL_GROUPS = workshopToolGroups()

/** 顶栏的两个工具胶囊：领域 id 与组名的对应关系。 */
const TOOL_CLUSTERS = [
  { id: 'plane', labelKey: 'studio.workshop.group.plane', tools: TOOL_GROUPS.plane },
  { id: 'game3d', labelKey: 'studio.workshop.group.game3d', tools: [...TOOL_GROUPS.game3d, 'mesh3d'] },
  { id: 'atmosphere', labelKey: 'studio.workshop.group.atmosphere', tools: TOOL_GROUPS.atmosphere },
]

function ToolCluster(props) {
  const { t, cluster, activeTool, recommendedTools, onSelect } = props
  const clusterRef = React.useRef(null)
  useSlidingThumb(clusterRef, activeTool)
  React.useLayoutEffect(() => {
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
      cameraState: 'orbit',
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
  const { t, ui, compute, library, actions } = props
  const [savedWorkshopCloudProvider, setSavedWorkshopCloudProvider] = React.useState(
    compute?.workshopCloudProviderPreference || '',
  )
  React.useEffect(() => {
    setSavedWorkshopCloudProvider(compute?.workshopCloudProviderPreference || '')
  }, [compute?.workshopCloudProviderPreference])
  const initialEntry = props.initialEntry && props.initialEntry.image ? props.initialEntry : null
  const initialPath = initialEntry && initialEntry.image
    ? (initialEntry.image.path || initialEntry.image.url || '')
    : ''
  const workspaceKey = compute && compute.workspace && typeof compute.workspace.current === 'string'
    ? compute.workspace.current
    : ''

  // 最近作品：作品库里的图片作品（视频不进工坊）优先，本地上传/新保存追加在最前。
  const galleryWorks = React.useMemo(() => {
    const gallery = Array.isArray(library && library.gallery) ? library.gallery : []
    return gallery.filter((entry) => entry && entry.image && !['video', 'mesh3d'].includes(entry.image.mediaType))
  }, [library && library.gallery])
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

  const pinnedInitialTool = isWorkshopTool(props.initialTool) || props.initialTool === 'mesh3d' ? props.initialTool : ''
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
  const [spatialBypass, setSpatialBypass] = React.useState(false)
  const [compareSpatial, setCompareSpatial] = React.useState(false)
  const [showDepthPreview, setShowDepthPreview] = React.useState(false)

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
  const workshopCloudOptions = Array.isArray(compute?.workshopConfiguredProviders)
    ? [...compute.workshopConfiguredProviders]
    : ['kaggle']
  if (!workshopCloudOptions.includes(workshopChannel)) workshopCloudOptions.unshift(workshopChannel)
  const workshopCloudProviderRequest = compute?.workshopCloudProviderPreference || savedWorkshopCloudProvider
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

  // Settings can send a new tool request while this workshop is already mounted.
  // Keep the current work and parameters, applying only the requested tool/path.
  const lastLaunchRequestRef = React.useRef(props.launchRequest)
  React.useEffect(() => {
    if (lastLaunchRequestRef.current === props.launchRequest) return
    lastLaunchRequestRef.current = props.launchRequest
    if (!props.launchRequest || !pinnedInitialTool) return
    dispatch({ type: 'SELECT_TOOL', tool: pinnedInitialTool })
    if (['speed', 'quality'].includes(props.initialCutoutTier)) setCutoutTierState(props.initialCutoutTier)
    if (['edge', 'local', 'cloud'].includes(props.initialDepthExecution)) setDepthPreference(props.initialDepthExecution)
  }, [props.launchRequest, pinnedInitialTool, props.initialCutoutTier, props.initialDepthExecution])

  const updateWorkshopCloudProvider = React.useCallback(async (provider) => {
    const value = provider || ''
    const saved = await compute?.setWorkshopCloudProvider?.(value)
    if (saved) setSavedWorkshopCloudProvider(value)
    return Boolean(saved)
  }, [compute?.setWorkshopCloudProvider])

  const [guideOpen, setGuideOpen] = React.useState(readGuideOpen)

  const selectedRootKey = rootKeyOf(selected)
  const activeGroup = React.useMemo(
    () => recentWorks.find((group) => selectedRootKey && group.rootKey === selectedRootKey) || null,
    [recentWorks, selectedRootKey],
  )
  const channelList = React.useMemo(
    () => buildChannelList(selected, works, t, activeGroup ? activeGroup.entries : null),
    [selected, works, t, activeGroup],
  )
  const activeChannelItem = React.useMemo(
    () => channelList.find((item) => item.role === channel) || null,
    [channelList, channel],
  )
  const activeWork = tool === 'mesh3d' ? selected : (activeChannelItem && activeChannelItem.workEntry) || selected

  const selectedUrl = selected && selected.image ? (selected.image.url || '') : ''
  const sourceUrl = activeWork && activeWork.image ? (activeWork.image.url || '') : ''
  const sourcePath = activeWork && activeWork.image ? (activeWork.image.path || '') : ''
  React.useEffect(() => { actions?.setWorkshopFocus?.(sourcePath) }, [sourcePath])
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
    setFetchedSvg('')
  }, [sourceUrl, selectedKey])

  // ── 深度 / PBR 通道读取（M4.2e）────────────────────────────────

  const lastDepthFxPosePathRef = React.useRef(selected?.image?.path || '')
  React.useEffect(() => {
    const saved = selected?.item?.workshopParams
    const path = selected?.image?.path || ''
    const selectionChanged = lastDepthFxPosePathRef.current !== path
    lastDepthFxPosePathRef.current = path
    const hasFixedParallax = selected?.item?.workshopTool === 'depth-fx'
      && saved?.mode === 'parallax'
      && saved?.cameraState === 'fixed'
    if (hasFixedParallax) {
      setParams((previous) => ({ ...previous, depthFx: { ...previous.depthFx, ...saved, cameraState: 'fixed' } }))
    } else if (selectionChanged) {
      setParams((previous) => ({
        ...previous,
        depthFx: { ...previous.depthFx, shiftX: 0, shiftY: 0, cameraState: 'orbit' },
      }))
    }
  }, [selected?.image?.path, selected?.item?.workshopTool, selected?.item?.workshopParams])

  React.useEffect(() => {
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
    spatialBypass,
    compareSpatial,
    showDepthPreview,
    depthMode: params.depthFx.mode,
    cameraState: params.depthFx.cameraState,
    relightTab: params.relight.tab,
    primaryFixedPose: activeWork?.item?.workshopTool === 'depth-fx'
      && activeWork?.item?.workshopParams?.mode === 'parallax'
      && activeWork?.item?.workshopParams?.cameraState === 'fixed',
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

  // ── GPU 后处理任务进度（抹除背景 / PBR）─────────────────────────
  const focusedJob = compute && compute.focusedJob ? compute.focusedJob : null
  const activeJob = compute && compute.activeJob ? compute.activeJob : null
  const runningJob = focusedJob || activeJob || null
  const runningJobKey = runningJob ? `${runningJob.id || ''}:${runningJob.status || ''}` : ''
  const opSubmittedRef = React.useRef(false)
  const pendingOutputJobIdRef = React.useRef('')
  const pendingDepthJobIdRef = React.useRef('')
  const depthDragRef = React.useRef(null)
  const spatialDragRef = React.useRef(null)

  React.useEffect(() => {
    const job = focusedJob
    if (!job || !opSubmittedRef.current) return
    if (!['remove-bg', 'pbr', 'depth', 'relight'].includes(job.tool)) return
    if (job.status === 'done') {
      opSubmittedRef.current = false
      if (job.tool === 'depth') {
        pendingDepthJobIdRef.current = job.id || ''
        setDepthJobId(job.id || '')
      } else {
        pendingOutputJobIdRef.current = job.id || ''
      }
      dispatch({ type: 'SET_OP_DONE', opDone: true })
      dispatch({ type: 'SET_STATUS', status: '' })
      if (job.tool !== 'depth' && ui && typeof ui.showToast === 'function') {
        ui.showToast(t('studio.workshop.opDone'), 'success')
      }
    } else if (job.status === 'failed') {
      opSubmittedRef.current = false
      pendingOutputJobIdRef.current = ''
      pendingDepthJobIdRef.current = ''
      depthJobContextRef.current = null
      setDepthJobId('')
      setDepthBusy('')
      dispatch({ type: 'SET_OP_DONE', opDone: false })
      const detail = job.error && typeof job.error.message === 'string' ? job.error.message.trim().slice(0, 180) : ''
      dispatch({ type: 'SET_STATUS', status: `${t('studio.workshop.opFailed')}${detail ? `：${detail}` : ''}` })
    } else if (job.status === 'cancelled') {
      opSubmittedRef.current = false
      pendingOutputJobIdRef.current = ''
      pendingDepthJobIdRef.current = ''
      depthJobContextRef.current = null
      setDepthJobId('')
      setDepthBusy('')
      dispatch({ type: 'SET_OP_DONE', opDone: false })
      dispatch({ type: 'SET_STATUS', status: job.tool === 'depth' ? t('studio.workshop.depth.canceled') : '' })
    }
  }, [runningJobKey, focusedJob, t, ui])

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
    if (tool === 'mesh3d') return sourceUrl ? { type: 'image', url: sourceUrl } : null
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

  React.useEffect(() => {
    if (resultSvg) {
      setFetchedSvg('')
      return undefined
    }
    if (!preview || preview.type !== 'svg' || !preview.url) {
      setFetchedSvg('')
      return undefined
    }
    if (preview.url.startsWith('data:image/svg+xml')) {
      const comma = preview.url.indexOf(',')
      try {
        setFetchedSvg(comma >= 0 ? decodeURIComponent(preview.url.slice(comma + 1)) : '')
      } catch {
        setFetchedSvg('')
      }
      return undefined
    }
    if (typeof fetch !== 'function') return undefined
    let alive = true
    resourceFetch(preview.url)
      .then((res) => (res.ok ? res.text() : ''))
      .then((raw) => {
        if (alive && raw) setFetchedSvg(raw)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [resultSvg, preview && preview.type, preview && preview.url])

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

  const opRunning = runningJob
    && ['remove-bg', 'pbr', 'depth', 'relight'].includes(runningJob.tool)
    && (runningJob.status === 'pending' || runningJob.status === 'running' || runningJob.status === 'queued')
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
    setSpatialBypass(false)
    setCompareSpatial(false)
    setShowDepthPreview(false)
    dispatch({ type: 'SELECT_WORK', entry, pinnedInitialTool })
  }

  function switchTool(nextTool) {
    if (!WORKSHOP.tools.includes(nextTool) && nextTool !== 'mesh3d') return
    setSpatialBypass(false)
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
    if (section === 'depthFx' || section === 'relight') {
      setSpatialBypass(false)
      setCompareSpatial(false)
      setShowDepthPreview(false)
    }
    setParams((previous) => ({ ...previous, [section]: { ...previous[section], ...patch } }))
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
    depthJobContextRef.current = null
    pendingDepthJobIdRef.current = ''
    opSubmittedRef.current = false
    setDepthJobId('')
    setDepthBusy('')
    dispatch({ type: 'SET_STATUS', status: t('studio.workshop.depth.canceled') })
  }

  function handleCancelSpatial() {
    const defaults = defaultParams()
    if (tool === 'depth-fx') {
      setParams((previous) => ({ ...previous, depthFx: defaults.depthFx }))
    } else if (tool === 'relight') {
      setParams((previous) => ({
        ...previous,
        relight: {
          ...previous.relight,
          lightX: defaults.relight.lightX,
          lightY: defaults.relight.lightY,
          lightZ: defaults.relight.lightZ,
          intensity: defaults.relight.intensity,
          color: defaults.relight.color,
          rim: defaults.relight.rim,
          ambient: defaults.relight.ambient,
          shadow: defaults.relight.shadow,
          spot: defaults.relight.spot,
          gi: defaults.relight.gi,
        },
      }))
    }
    setSpatialBypass(true)
    setCompareSpatial(false)
    setShowDepthPreview(false)
    dispatch({ type: 'SET_STATUS', status: '' })
  }

  async function handleComputeDepth(execution = 'edge') {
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
      opSubmittedRef.current = false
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
          ...(execution === 'local' || !workshopCloudProviderRequest
            ? {}
            : { workshopCloudProvider: workshopCloudProviderRequest }),
          model: execution === 'local' ? depthLocalModel : depthCloudModel,
          execution,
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
        opSubmittedRef.current = true
        depthJobContextRef.current = {
          jobId: response.jobId,
          key: localDepthKey,
          sourcePath,
          execution,
        }
        dispatch({ type: 'SET_OP_DONE', opDone: false })
      } finally {
        if (!opSubmittedRef.current) setDepthBusy('')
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
      setSpatialBypass(false)
      setCompareSpatial(false)
      setShowDepthPreview(false)
      setDepthState({
        key: localDepthKey || `${selectedKey}:local`,
        loading: false,
        depth: result.depth,
        normal: normalPixelsFromDepth(result.depth),
        source: 'local',
        modelId: result.modelId || edgeDepthModel,
        elapsedMs: result.elapsedMs || 0,
        error: '',
      })
      dispatch({ type: 'SET_STATUS', status: '' })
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
        ...(workshopCloudProviderRequest ? { workshopCloudProvider: workshopCloudProviderRequest } : {}),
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
        opSubmittedRef.current = true
        dispatch({ type: 'SET_STATUS', status: '' })
      } else {
        dispatch({ type: 'SET_STATUS', status: response?.message || t('studio.workshop.opFailed') })
      }
    } finally {
      dispatch({ type: 'SET_BUSY', busy: '' })
    }
  }

  function handleSpatialPointer(point, phase) {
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
        patchParams('depthFx', {
          strokes: [...settings.strokes, {
            x,
            y,
            radius: settings.brushRadius,
            feather: settings.brushFeather,
            mode: settings.anchorMode,
            strength: 0.9,
          }].slice(-WORKSHOP.depthFx.fog.brush.maxStrokes),
        })
        spatialDragRef.current = { x, y }
        return
      }
      if (last && Math.hypot(x - last.x, y - last.y) < 0.008) return
      patchParams('depthFx', {
        strokes: [...settings.strokes, {
          x,
          y,
          radius: settings.brushRadius,
          feather: settings.brushFeather,
          mode: settings.anchorMode,
          strength: 0.9,
        }].slice(-WORKSHOP.depthFx.fog.brush.maxStrokes),
      })
      spatialDragRef.current = { x, y }
      return
    }
    if (settings.mode === 'fog') {
      if (phase === 'down') {
        const anchors = [...settings.anchors]
        if (anchors.length >= WORKSHOP.depthFx.fog.maxAnchors) anchors.shift()
        anchors.push({
          x,
          y,
          radius: settings.anchorRadius,
          feather: 0.75,
          mode: settings.anchorMode,
          strength: settings.anchorStrength,
        })
        spatialDragRef.current = { anchorIndex: anchors.length - 1 }
        patchParams('depthFx', { anchors })
      } else if (phase === 'move' && spatialDragRef.current?.anchorIndex >= 0) {
        const anchors = settings.anchors.map((anchor, index) => (
          index === spatialDragRef.current.anchorIndex ? { ...anchor, x, y } : anchor
        ))
        patchParams('depthFx', { anchors })
      } else if (phase === 'up') {
        spatialDragRef.current = null
      }
      return
    }
    if (settings.mode === 'dof') {
      patchParams('depthFx', { focusX: x, focusY: y })
      return
    }
    if (settings.mode === 'parallax') {
      if (phase === 'down') {
        spatialDragRef.current = {
          x,
          y,
          baseX: settings.shiftX,
          baseY: settings.shiftY,
        }
      } else if (phase === 'move' && spatialDragRef.current) {
        const start = spatialDragRef.current
        patchParams('depthFx', {
          shiftX: Math.max(-1, Math.min(1, start.baseX + (x - start.x) * 2.2)),
          shiftY: Math.max(-1, Math.min(1, start.baseY + (y - start.y) * 2.2)),
        })
      } else if (phase === 'up') {
        spatialDragRef.current = null
      }
    }
  }

  function clearSpatialPoints() {
    if (tool === 'depth-fx') patchParams('depthFx', { anchors: [], strokes: [] })
  }

  async function handleApply() {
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
        const { shiftX: savedShiftX, shiftY: savedShiftY } = parallaxPose(settings, parallaxPhaseRef.current)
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
          amplitude: settings.amplitude,
          shiftX: savedShiftX,
          shiftY: savedShiftY,
          cameraState: settings.mode === 'parallax' ? 'fixed' : settings.cameraState,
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
        nextResult = {
          tool,
          primary: { data, width: rendered.width, height: rendered.height },
          channels: [
            { role: 'depthfx', format: 'png', data, label: t('studio.workshop.channel.depthfx'), width: rendered.width, height: rendered.height },
            ...(depthData ? [{ role: 'depth', format: 'png', data: depthData, label: t('studio.workshop.channel.depth'), width: fullDepth.width, height: fullDepth.height }] : []),
            ...(normalData ? [{ role: 'normal', format: 'png', data: normalData, label: t('studio.workshop.channel.normal'), width: normalPixels.width, height: normalPixels.height }] : []),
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
            amplitude: settings.amplitude,
            shiftX: savedShiftX,
            shiftY: savedShiftY,
            cameraState: settings.mode === 'parallax' ? 'fixed' : settings.cameraState,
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
      const response = await vectorizeWorkshopImage({ path: sourcePath, options: { ...params.vector } })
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

  async function handleRunLocalCutout() {
    if (!selected || !selected.image || !sourceUrl) {
      dispatch({ type: 'SET_STATUS', status: t('studio.workshop.statusNoSource') })
      return
    }
    if (busy) return
    const runner = typeof props.runLocalCutout === 'function' ? props.runLocalCutout : runLocalCutout
    dispatch({ type: 'SET_BUSY', busy: 'cutout' })
    dispatch({ type: 'SET_OP_DONE', opDone: false })
    dispatch({ type: 'SET_STATUS', status: t('studio.workshop.cutout.preparing') })
    try {
      const cutout = await runner({
        sourceUrl,
        onStage(info) {
          if (!info) return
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
      const detail = error && error.message ? String(error.message).slice(0, 180) : ''
      dispatch({ type: 'SET_STATUS', status: `${t('studio.workshop.cutout.failed')}${detail ? `：${detail}` : ''}` })
    } finally {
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
        opSubmittedRef.current = true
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
      ...(workshopCloudProviderRequest ? { workshopCloudProvider: workshopCloudProviderRequest } : {}),
      model: cutoutModelState,
      execution: cutoutExecution,
    })
  }

  async function handleRunGpu() {
    return submitWorkshopGpuOp({
      op: WORKSHOP.pbr.op,
      path: sourcePath,
      provider: compute?.provider,
      ...(workshopCloudProviderRequest ? { workshopCloudProvider: workshopCloudProviderRequest } : {}),
      model: pbrModel,
      execution: pbrExecution,
      options: { steps: pbrSteps },
    })
  }

  async function handleFileChange(event) {
    const input = event && event.target ? event.target : null
    const file = input && input.files && input.files[0] ? input.files[0] : null
    if (!file) return
    dispatch({ type: 'SET_BUSY', busy: 'upload' })
    try {
      const rawData = await fileToDataUrl(file)
      if (!rawData) throw new Error('read failed')
      const data = await transcodeWebpDataUrl(rawData, { maxBytes: IMPORT.maxBytes })
      const response = await importImageFile({ data, name: file.name })
      const entry = response && response.ok && response.data ? response.data.entry : null
      if (!entry || !entry.image) throw new Error('import failed')
      setUploadedWorks((previous) => [entry, ...previous])
      selectWork(entry)
    } catch {
      dispatch({ type: 'SET_STATUS', status: t('studio.workshop.uploadFailed') })
      if (ui && typeof ui.showToast === 'function') ui.showToast(t('studio.workshop.uploadFailed'), 'error')
    } finally {
      dispatch({ type: 'SET_BUSY', busy: '' })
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

  function handleOpenLatest() {
    const target = works.find((entry) => entry.item && Array.isArray(entry.item.channels) && entry.item.channels.length > 0)
      || works[0]
      || null
    if (!target) return
    selectWork(target)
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
    actions.useDepthAsControl({
      depth: depthState.depth,
      name: workNameOf(activeWork && activeWork.image),
    })
  }

  const canApply = Boolean(activeWork && activeWork.image)
  const canRunGpu = Boolean(activeWork && activeWork.image && sourcePath)
  const depthReady = Boolean(depthState.depth)
  const showStudioHint = perception.showStudioReturnHint && !studioHintDismissed
  const canCompareSpatial = Boolean(
    depthReady
    && (tool === 'depth-fx' || (tool === 'relight' && params.relight.tab === 'physical')),
  )
  const canShowDepth = Boolean(depthReady && ['depth-fx', 'relight'].includes(tool))
  const isRelightOrbChannel = ['source', 'relit'].includes(channel)
  const stageInteraction = showDepthPreview
    ? null
    : tool === 'depth-fx'
      ? {
          mode: params.depthFx.mode,
          anchors: params.depthFx.anchors,
          focusX: params.depthFx.focusX,
          focusY: params.depthFx.focusY,
          brushMode: params.depthFx.brushMode,
          onPointer: handleSpatialPointer,
        }
      : tool === 'relight'
        && ['physical', 'cloud'].includes(params.relight.tab)
        && !compareSpatial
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
            busy={busy}
            library={library}
            onSelectWork={selectWork}
            onFileChange={handleFileChange}
          />

          <section className="ofs-workshop-params-wrap ofs-workshop-card--params">
            <div className="ofs-workshop-section-head">
              <h3 className="ofs-workshop-tool-title" key={tool}>
                <Icon name={TOOL_ICONS[tool] || 'image'} size={16} />
                {t(`studio.workshop.tool.${tool}`)}
              </h3>
              {tool !== 'mesh3d' ? <div className="ofs-workshop-section-tools">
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
              </div> : null}
            </div>
            <div className="ofs-workshop-params" key={tool}>
              {tool === 'mesh3d' ? <Mesh3DAction t={t} pixels={sourcePixels} compute={compute} actions={actions}
                sourcePath={sourcePath} workshopCloudProviderPreference={savedWorkshopCloudProvider}
                configuredProviders={workshopCloudOptions}
                onWorkshopCloudProviderChange={updateWorkshopCloudProvider} /> : <WorkshopParams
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
                workshopCloudProvider={workshopChannel}
                workshopCloudProviderPreference={savedWorkshopCloudProvider}
                configuredProviders={workshopCloudOptions}
                onWorkshopCloudProviderChange={updateWorkshopCloudProvider}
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
                onUseDepthAsControl={controlFeatureEnabled() ? handleUseDepthAsControl : undefined}
                onCancelDepth={handleCancelDepth}
                onClearSpatialPoints={clearSpatialPoints}
                onCancelSpatial={handleCancelSpatial}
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
                onRunGpu={handleRunGpu}
              />}
            </div>
            {opDone ? (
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

/**
 * Depth / relight channels, execution preferences and space preview inputs.
 *
 * The animated camera lives in `WorkshopSpatialPreview`; this hook only owns
 * data that changes on selection/tool/parameters, never animation frames.
 */

import React from 'react'

import { WORKSHOP } from '../../../shared/contract.js'
import { evaluateWorkshopCompute } from '../../../shared/workshop-compute.js'
import { depthMapFromPixels, normalPixelsFromDepth, pixelsFromDepth, resizeDepth, resizePixels } from '../../logic/depthFx.js'
import { disposeDepthFxWebGL } from '../../logic/depthFxWebGL.js'
import { disposeDepthFxWebGPU } from '../../logic/depthFxWebGPU.js'
import { LOCAL_DEPTH_MODELS } from '../../logic/localDepth.js'
import { disposePhysicalRelightWebGL } from '../../logic/relightWebGL.js'
import { disposePhysicalRelightWebGPU } from '../../logic/relightWebGPU.js'
import { canUseCanvas, pixelsOfUrl, pixelsToDataUrl } from './pixels.js'
import {
  DEPTH_MODEL_KEY,
  EDGE_DEPTH_MODEL_KEY,
  EXECUTION_PREF_KEYS,
  executionOf,
  readStoredChoice,
  suggestionOf,
  writeStoredChoice,
} from './workshopPreferences.js'

function emptyDepthState(key = '') {
  return {
    key,
    loading: false,
    depth: null,
    normal: null,
    bgInpaint: null,
    bgDepth: null,
    fgAlpha: null,
    quality: null,
    source: '',
    modelId: '',
    elapsedMs: 0,
    error: '',
  }
}

function emptyMaterialState(key = '') {
  return { key, albedo: null, normal: null, roughness: null, metallic: null }
}

function disposeSpatialGpuResources() {
  Promise.resolve(disposeDepthFxWebGPU()).catch(() => {})
  Promise.resolve(disposePhysicalRelightWebGPU()).catch(() => {})
  try {
    disposeDepthFxWebGL()
  } catch {}
  try {
    disposePhysicalRelightWebGL()
  } catch {}
}

export function useWorkshopDepthFx({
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
}) {
  const localDepthKey = selectedKey ? `local:${selectedKey}:${sourceUrl}` : ''
  const depthChannel = React.useMemo(
    () => channelList.find((item) => item.role === 'depth' && item.url) || null,
    [channelList],
  )
  const normalChannel = React.useMemo(
    () => channelList.find((item) => item.role === 'normal' && item.url) || null,
    [channelList],
  )
  const bgInpaintChannel = React.useMemo(
    () => channelList.find((item) => item.role === 'bg_inpaint' && item.url) || null,
    [channelList],
  )
  const bgDepthChannel = React.useMemo(
    () => channelList.find((item) => item.role === 'bg_depth' && item.url) || null,
    [channelList],
  )
  const fgAlphaChannel = React.useMemo(
    () => channelList.find((item) => item.role === 'fg_alpha' && item.url) || null,
    [channelList],
  )

  const [depthState, setDepthState] = React.useState(() => emptyDepthState())
  const [materialState, setMaterialState] = React.useState(() => emptyMaterialState())
  const [depthBusy, setDepthBusy] = React.useState('')
  const [depthJobId, setDepthJobId] = React.useState('')
  const [depthCloudModel, setDepthCloudModel] = React.useState(WORKSHOP.depth.defaultCloudModel)
  const depthAbortRef = React.useRef(null)
  const depthCanceledRef = React.useRef(false)
  const depthJobContextRef = React.useRef(null)

  const [depthPreference, setDepthPreferenceState] = React.useState(() => {
    const initial = props.initialDepthExecution
    return ['edge', 'local', 'cloud'].includes(initial)
      ? initial
      : readStoredChoice(EXECUTION_PREF_KEYS.depth, ['edge', 'local', 'cloud'])
  })
  const [depthLocalModel, setDepthLocalModel] = React.useState(() => {
    const initial = props.initialDepthLocalModel
    return WORKSHOP.depth.models.some((model) => model.id === initial && model.runtime === 'gpu-worker')
      ? initial
      : (readStoredChoice(DEPTH_MODEL_KEY, WORKSHOP.depth.models.map((model) => model.id))
        || WORKSHOP.depth.defaultCloudModel)
  })
  const [edgeDepthModel, setEdgeDepthModel] = React.useState(() => {
    const initial = props.initialEdgeDepthModel
    return [LOCAL_DEPTH_MODELS.da3, LOCAL_DEPTH_MODELS.zip].includes(initial)
      ? initial
      : (readStoredChoice(EDGE_DEPTH_MODEL_KEY, [LOCAL_DEPTH_MODELS.da3, LOCAL_DEPTH_MODELS.zip])
        || LOCAL_DEPTH_MODELS.da3)
  })
  const [relightPreference, setRelightPreference] = React.useState(() => {
    const initial = props.initialRelightExecution
    return ['local', 'cloud'].includes(initial)
      ? initial
      : readStoredChoice(EXECUTION_PREF_KEYS.relight, ['local', 'cloud'])
  })

  const depthLocalCapability = evaluateWorkshopCompute(compute?.hardware, {
    op: 'depth',
    model: depthLocalModel,
  })
  const depthExecution = (() => {
    if (depthPreference === 'cloud') return 'cloud'
    if (depthPreference === 'local' && depthLocalCapability.localEligible) return 'local'
    if (depthPreference === 'edge') return 'edge'
    return depthLocalCapability.localEligible && depthLocalCapability.needsDownload === false
      ? 'local'
      : 'edge'
  })()
  const relightCapability = evaluateWorkshopCompute(compute?.hardware, {
    op: 'relight',
    model: WORKSHOP.relight.defaultModel,
  })
  const workshopChannel = compute?.workshopCloudProvider || 'kaggle'
  const relightExecution = executionOf(relightCapability, relightPreference, workshopChannel)
  const relightSuggestion = suggestionOf(
    relightCapability,
    relightExecution,
    relightPreference,
    workshopChannel,
  )

  function setDepthExecution(value) {
    if (value === 'local' && !depthLocalCapability.localEligible) return
    setDepthPreferenceState(value)
    writeStoredChoice(EXECUTION_PREF_KEYS.depth, value)
  }
  function setDepthLocalModelPersisted(value) {
    setDepthLocalModel(value)
    writeStoredChoice(DEPTH_MODEL_KEY, value)
  }
  function setEdgeDepthModelPersisted(value) {
    if (![LOCAL_DEPTH_MODELS.da3, LOCAL_DEPTH_MODELS.zip].includes(value)) return
    setEdgeDepthModel(value)
    writeStoredChoice(EDGE_DEPTH_MODEL_KEY, value)
  }
  function setRelightExecution(value) {
    if (value === 'local' && !relightCapability.localEligible) return
    setRelightPreference(value)
    writeStoredChoice(EXECUTION_PREF_KEYS.relight, value)
  }

  const channelSyncRef = React.useRef({
    depthChannel,
    normalChannel,
    bgInpaintChannel,
    bgDepthChannel,
    fgAlphaChannel,
    depthState,
    localDepthKey,
  })
  channelSyncRef.current = {
    depthChannel,
    normalChannel,
    bgInpaintChannel,
    bgDepthChannel,
    fgAlphaChannel,
    depthState,
    localDepthKey,
  }

  React.useEffect(() => {
    void channelList
    void sourceUrl
    void depthChannel?.url
    void normalChannel?.url
    void bgInpaintChannel?.url
    void bgDepthChannel?.url
    void fgAlphaChannel?.url
    void localDepthKey
    if (!['depth-fx', 'relight'].includes(tool)) return undefined
    const {
      depthChannel: curDepthChannel,
      normalChannel: curNormalChannel,
      bgInpaintChannel: curBgInpaintChannel,
      bgDepthChannel: curBgDepthChannel,
      fgAlphaChannel: curFgAlphaChannel,
      depthState: curDepthState,
      localDepthKey: curLocalDepthKey,
    } = channelSyncRef.current
    const ldiSig = `${curBgInpaintChannel?.url || ''}|${curBgDepthChannel?.url || ''}|${curFgAlphaChannel?.url || ''}`
    if (curDepthState.depth && curDepthState.key === curLocalDepthKey) return undefined
    if (
      curDepthChannel?.url
      && curDepthState.depth
      && curDepthState.key === `${selectedKey}:${curDepthChannel.url}:${ldiSig}`
    ) {
      return undefined
    }
    if (!curDepthChannel?.url) {
      setDepthState((previous) => (
        previous.key === `${selectedKey}:none`
          ? previous
          : emptyDepthState(`${selectedKey}:none`)
      ))
      return undefined
    }
    let alive = true
    setDepthState((previous) => (
      previous.key === `${selectedKey}:loading` && previous.loading
        ? previous
        : { ...previous, key: `${selectedKey}:loading`, loading: true, error: '' }
    ))
    const readChannel = (ch) => {
      if (!ch?.url) return Promise.resolve(null)
      return ch.testPixels ? Promise.resolve(ch.testPixels) : pixelsOfUrl(ch.url, { namespace: workspaceKey })
    }
    Promise.all([
      readChannel(curDepthChannel),
      readChannel(curNormalChannel),
      readChannel(curBgInpaintChannel),
      readChannel(curBgDepthChannel),
      readChannel(curFgAlphaChannel),
    ]).then(([depthPixels, normalPixels, bgInpaintPixels, bgDepthPixels, fgAlphaPixels]) => {
      if (!alive) return
      const depth = depthPixels ? depthMapFromPixels(depthPixels) : null
      if (!depth) {
        setDepthState({ ...emptyDepthState(`${selectedKey}:error`), error: '无法读取 depth 通道' })
        return
      }
      const bgDepth = bgDepthPixels ? depthMapFromPixels(bgDepthPixels) : null
      setDepthState({
        key: `${selectedKey}:${curDepthChannel.url}:${ldiSig}`,
        loading: false,
        depth,
        normal: normalPixels || null,
        bgInpaint: bgInpaintPixels || null,
        bgDepth: bgDepth || null,
        fgAlpha: fgAlphaPixels || null,
        source: 'channel',
        modelId: 'channel',
        elapsedMs: 0,
        error: '',
      })
    }, () => {
      if (alive) setDepthState({ ...emptyDepthState(`${selectedKey}:error`), error: '无法读取 depth 通道' })
    })
    return () => {
      alive = false
    }
  }, [
    tool,
    selectedKey,
    sourceUrl,
    workspaceKey,
    depthChannel?.url,
    normalChannel?.url,
    bgInpaintChannel?.url,
    bgDepthChannel?.url,
    fgAlphaChannel?.url,
    localDepthKey,
    channelList,
  ])

  React.useEffect(() => {
    if (tool !== 'depth-fx' && tool !== 'relight') return undefined
    return () => {
      disposeSpatialGpuResources()
    }
  }, [tool])

  React.useEffect(() => {
    if (tool !== 'relight') return undefined
    const channels = Array.isArray(channelList) ? channelList : []
    const find = (role) => channels.find((item) => item.role === role && item.url)?.url || ''
    const urls = {
      albedo: find('albedo'),
      normal: find('normal'),
      roughness: find('roughness'),
      metallic: find('metallic'),
    }
    if (!urls.albedo) {
      setMaterialState((previous) => (
        previous.key === `${selectedKey}:none`
          ? previous
          : emptyMaterialState(`${selectedKey}:none`)
      ))
      return undefined
    }
    let alive = true
    Promise.all(
      Object.entries(urls).map(([role, url]) => (
        url ? pixelsOfUrl(url, { namespace: workspaceKey }).then((pixels) => [role, pixels]) : Promise.resolve([role, null])
      )),
    ).then((entries) => {
      if (!alive) return
      const next = emptyMaterialState(`${selectedKey}:${urls.albedo}`)
      for (const [role, pixels] of entries) next[role] = pixels || null
      setMaterialState(next)
    }, () => {
      if (alive) setMaterialState(emptyMaterialState(`${selectedKey}:error`))
    })
    return () => {
      alive = false
    }
  }, [tool, selectedKey, workspaceKey, channelList])

  React.useEffect(() => {
    const jobId = depthJobId
    if (!jobId) return
    const jobContext = depthJobContextRef.current?.jobId === jobId
      ? depthJobContextRef.current
      : null
    const entry = galleryWorks.find((item) => item && item.item && item.item.jobId === jobId)
    if (!entry) return
    setDepthJobId('')
    depthJobContextRef.current = null
    if (jobContext?.sourcePath && sourcePath && jobContext.sourcePath !== sourcePath) {
      setDepthBusy('')
      return
    }
    const channels = Array.isArray(entry.item?.channels) ? entry.item.channels : []
    const depthUrl = channels.find((item) => item.role === 'depth' && item.url)?.url || ''
    const normalUrl = channels.find((item) => item.role === 'normal' && item.url)?.url || ''
    const bgInpaintUrl = channels.find((item) => item.role === 'bg_inpaint' && item.url)?.url || ''
    const bgDepthUrl = channels.find((item) => item.role === 'bg_depth' && item.url)?.url || ''
    const fgAlphaUrl = channels.find((item) => item.role === 'fg_alpha' && item.url)?.url || ''
    if (!depthUrl) {
      dispatch({ type: 'SET_STATUS', status: t('studio.workshop.depth.failed') })
      setDepthBusy('')
      return
    }
    setDepthBusy('loading')
    Promise.all([
      pixelsOfUrl(depthUrl, { namespace: workspaceKey }),
      normalUrl ? pixelsOfUrl(normalUrl, { namespace: workspaceKey }) : Promise.resolve(null),
      bgInpaintUrl ? pixelsOfUrl(bgInpaintUrl, { namespace: workspaceKey }) : Promise.resolve(null),
      bgDepthUrl ? pixelsOfUrl(bgDepthUrl, { namespace: workspaceKey }) : Promise.resolve(null),
      fgAlphaUrl ? pixelsOfUrl(fgAlphaUrl, { namespace: workspaceKey }) : Promise.resolve(null),
    ]).then(([depthPixels, normalPixels, bgInpaintPixels, bgDepthPixels, fgAlphaPixels]) => {
      const depth = depthPixels ? depthMapFromPixels(depthPixels) : null
      if (!depth) throw new Error('depth channel unreadable')
      const bgDepth = bgDepthPixels ? depthMapFromPixels(bgDepthPixels) : null
      setDepthState({
        key: jobContext?.key || localDepthKey || `${selectedKey}:cloud`,
        loading: false,
        depth,
        normal: normalPixels || null,
        bgInpaint: bgInpaintPixels || null,
        bgDepth: bgDepth || null,
        fgAlpha: fgAlphaPixels || null,
        source: jobContext?.execution === 'local' ? 'local-cuda' : 'cloud',
        modelId: entry.item?.presetId || (
          jobContext?.execution === 'local' ? depthLocalModel : depthCloudModel
        ),
        elapsedMs: 0,
        error: '',
      })
      setDepthBusy('')
      dispatch({ type: 'SET_OP_DONE', opDone: true })
      if (ui && typeof ui.showToast === 'function') ui.showToast(t('studio.workshop.depth.done'), 'success')
    }).catch(() => {
      setDepthBusy('')
      setDepthState({ ...emptyDepthState(`${selectedKey}:error`), error: 'depth channel unreadable' })
      dispatch({ type: 'SET_STATUS', status: t('studio.workshop.depth.failed') })
    })
  }, [
    galleryWorks,
    selectedKey,
    workspaceKey,
    localDepthKey,
    depthCloudModel,
    depthLocalModel,
    t,
    ui,
    dispatch,
    depthJobId,
    sourcePath,
  ])

  const depthPreviewUrl = React.useMemo(() => {
    if (!showDepthPreview || !depthState.depth || !canUseCanvas()) return ''
    let targetDepth = depthState.depth
    if (sourcePixels?.width && sourcePixels?.height) {
      const ratio = Math.min(1, 768 / Math.max(sourcePixels.width, sourcePixels.height))
      const previewW = Math.max(1, Math.round(sourcePixels.width * ratio))
      const previewH = Math.max(1, Math.round(sourcePixels.height * ratio))
      if (targetDepth.width !== previewW || targetDepth.height !== previewH) {
        targetDepth = resizeDepth(targetDepth, previewW, previewH) || targetDepth
      }
    }
    const depthPixels = pixelsFromDepth(targetDepth)
    return depthPixels ? pixelsToDataUrl(depthPixels) : ''
  }, [showDepthPreview, depthState.depth, sourcePixels])

  const spatialPreviewInputs = React.useMemo(() => {
    if (!isSpatialPreviewActive || !sourcePixels || !depthState.depth || !canUseCanvas()) return null
    if (tool === 'depth-fx') {
      const previewPixels = Math.max(sourcePixels.width, sourcePixels.height) <= 1600
        ? sourcePixels
        : resizePixels(sourcePixels, 1600)
      if (!previewPixels) return null
      const normalPixels = params.depthFx.mode === 'fog' && depthState.normal
        ? resizePixels(depthState.normal, Math.max(previewPixels.width, previewPixels.height))
        : null
      return {
        previewPixels,
        rawDepth: depthState.depth,
        normalPixels,
        bgInpaint: params.depthFx.mode === 'parallax' ? depthState.bgInpaint : null,
        bgDepth: params.depthFx.mode === 'parallax' ? depthState.bgDepth : null,
        fgAlpha: params.depthFx.mode === 'parallax' ? depthState.fgAlpha : null,
        quality: params.depthFx.mode === 'parallax' ? depthState.quality : null,
      }
    }
    const previewEdge = Math.max(WORKSHOP.depthFx.previewMaxEdge, 640)
    const previewPixels = resizePixels(sourcePixels, previewEdge)
    if (!previewPixels) return null
    const depth = resizeDepth(depthState.depth, previewPixels.width, previewPixels.height)
    if (!depth) return null
    let normalPixels = null
    const normalSource = materialState.normal ? materialState.normal : depthState.normal
    if (normalSource) normalPixels = resizePixels(normalSource, Math.max(previewPixels.width, previewPixels.height))
    if (!normalPixels) normalPixels = normalPixelsFromDepth(depth)
    return {
      previewPixels,
      depth,
      normalPixels,
      albedo: materialState.albedo
        ? resizePixels(materialState.albedo, Math.max(previewPixels.width, previewPixels.height))
        : previewPixels,
      roughness: materialState.roughness
        ? resizePixels(materialState.roughness, Math.max(previewPixels.width, previewPixels.height))
        : null,
      metallic: materialState.metallic
        ? resizePixels(materialState.metallic, Math.max(previewPixels.width, previewPixels.height))
        : null,
    }
  }, [isSpatialPreviewActive, sourcePixels, depthState, materialState, tool, params.depthFx.mode])

  return {
    localDepthKey,
    depthState,
    setDepthState,
    materialState,
    setMaterialState,
    depthBusy,
    setDepthBusy,
    depthJobId,
    setDepthJobId,
    depthCloudModel,
    setDepthCloudModel,
    depthAbortRef,
    depthCanceledRef,
    depthJobContextRef,
    depthPreference,
    setDepthPreference: setDepthPreferenceState,
    depthExecution,
    setDepthExecution,
    depthLocalModel,
    setDepthLocalModel: setDepthLocalModelPersisted,
    edgeDepthModel,
    setEdgeDepthModel: setEdgeDepthModelPersisted,
    depthLocalCapability,
    relightPreference,
    relightExecution,
    relightCapability,
    relightSuggestion,
    setRelightExecution,
    depthPreviewUrl,
    spatialPreviewInputs,
  }
}

/**
 * Workshop scene perception: cached tags, local L1 heuristics, optional L2
 * vision, auto-focus and tag persistence.
 */

import React from 'react'

import { normalizeWorkshopPerceptionTag } from '../../../shared/workshop-scenes.js'
import {
  perceiveWorkshopPixels,
  persistWorkshopPerceptionTag,
} from '../../query/useWorkshopJobs.ts'
import { runLocalVisionPerception } from '../../logic/localVision.js'
import {
  applyWorkshopPerceptionTag,
  isWorkshopTool,
  mergeWorkshopPerception,
  perceiveWorkshopWork,
  resolveWorkshopRootContext,
  workshopPerceptionTagFromResult,
} from '../../logic/workshopPerception.js'
import { workshopVisionPixels } from './pixels.js'
import { selectionKeyOf } from './workshopState.js'

const L2_SETTLE_TIMEOUT_MS = 2500
const PERCEPTION_CACHE_MAX_ENTRIES = 32
const perceptionCache = new Map()

function readPerceptionCache(key) {
  if (!key) return null
  const tag = perceptionCache.get(key)
  if (!tag) return null
  perceptionCache.delete(key)
  perceptionCache.set(key, tag)
  return tag
}

function writePerceptionCache(key, tag) {
  if (!key || !tag) return
  perceptionCache.delete(key)
  perceptionCache.set(key, tag)
  while (perceptionCache.size > PERCEPTION_CACHE_MAX_ENTRIES) {
    const oldest = perceptionCache.keys().next().value
    if (!oldest) break
    perceptionCache.delete(oldest)
  }
}

/** Test isolation / workspace switch: clear the session perception cache. */
export function clearWorkshopPerceptionCache() {
  perceptionCache.clear()
}

function perceptionTagOfEntry(entry) {
  return normalizeWorkshopPerceptionTag(entry && entry.image ? entry.image.workshopPerception : null)
    || normalizeWorkshopPerceptionTag(entry && entry.item ? entry.item.workshopPerception : null)
}

/** Resolve the first tool from persisted tags, cache, or deterministic hard priors. */
export function resolveInitialTool({ pinnedInitialTool, entry, works, workspaceKey, compute }) {
  if (pinnedInitialTool) return pinnedInitialTool
  const persistedTag = perceptionTagOfEntry(entry) || readPerceptionCache(selectionKeyOf(entry, workspaceKey))
  if (persistedTag && isWorkshopTool(persistedTag.recommendedTools[0])) {
    return persistedTag.recommendedTools[0]
  }
  const item = entry && entry.item
    ? { ...entry.item, ...resolveWorkshopRootContext(entry.item, works) }
    : null
  if (item) {
    const id = item.rootPresetId || item.presetId || ''
    const list = compute && Array.isArray(compute.presets) ? compute.presets : []
    const initialPreset = id ? list.find((candidate) => candidate && candidate.id === id) || null : null
    const initial = perceiveWorkshopWork({ pixels: null, item, preset: initialPreset })
    if (initial.derived.hardPrior && isWorkshopTool(initial.recommendedTools[0])) {
      return initial.recommendedTools[0]
    }
  }
  return 'cutout'
}

export function useWorkshopPerception({
  selected,
  works,
  compute,
  sourcePixels,
  selectedKey,
  sourceUrl,
  sourcePath,
  pinnedTool,
  dispatch,
}) {
  const perceptionItem = React.useMemo(() => {
    const item = selected && selected.item ? selected.item : null
    return item ? { ...item, ...resolveWorkshopRootContext(item, works) } : null
  }, [selected, works])

  const computePresets = compute?.presets
  const preset = React.useMemo(() => {
    const id = perceptionItem ? (perceptionItem.rootPresetId || perceptionItem.presetId || '') : ''
    if (!id) return null
    const list = Array.isArray(computePresets) ? computePresets : []
    return list.find((entry) => entry && entry.id === id) || null
  }, [computePresets, perceptionItem])

  const l1Perception = React.useMemo(() => perceiveWorkshopWork({
    pixels: sourcePixels,
    item: perceptionItem,
    preset,
  }), [sourcePixels, perceptionItem, preset])

  const persistedPerceptionTag = React.useMemo(() => perceptionTagOfEntry(selected), [selected])
  const cachedPerceptionTag = React.useMemo(() => readPerceptionCache(selectedKey), [selectedKey])
  const [upgradedTag, setUpgradedTag] = React.useState(null)
  const [vision, setVision] = React.useState(null)
  const [visionStatus, setVisionStatus] = React.useState('idle')
  const pinnedToolRef = React.useRef(pinnedTool)
  pinnedToolRef.current = pinnedTool
  const tagWriteKeysRef = React.useRef(new Set())

  const effectiveTag = upgradedTag && upgradedTag.key === selectedKey
    ? upgradedTag.tag
    : (persistedPerceptionTag || cachedPerceptionTag)

  const effectiveTagSourceRef = React.useRef(effectiveTag?.source)
  effectiveTagSourceRef.current = effectiveTag?.source

  React.useEffect(() => {
    void sourceUrl
    setVision(null)
    if (!sourcePixels || !selectedKey) {
      setVisionStatus('idle')
      return undefined
    }
    if (effectiveTagSourceRef.current === 'l1+l2') {
      setVisionStatus('skipped')
      return undefined
    }
    const pixels = workshopVisionPixels(sourcePixels)
    if (!pixels) {
      setVisionStatus('failed')
      return undefined
    }
    setVisionStatus('loading')
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    let alive = true
    let timedOut = false
    const settleTimer = setTimeout(() => {
      if (!alive) return
      timedOut = true
      controller?.abort()
      setVisionStatus('failed')
    }, L2_SETTLE_TIMEOUT_MS)
    const runVision = async () => {
      if (typeof Worker === 'function') {
        const localRes = await runLocalVisionPerception(pixels, controller ? { signal: controller.signal } : {})
        if (localRes.ok || localRes.disabled) return localRes
      }
      return perceiveWorkshopPixels(pixels, controller ? { signal: controller.signal } : {})
    }
    void runVision().then((res) => {
      if (!alive || timedOut) return
      clearTimeout(settleTimer)
      if (!res || !res.ok || !res.perception) {
        setVisionStatus(res && res.disabled ? 'skipped' : 'failed')
        return
      }
      if (pinnedToolRef.current) {
        setVisionStatus('skipped')
        return
      }
      setVision({ key: selectedKey, pixels: sourcePixels, perception: res.perception })
      setVisionStatus('ready')
    }, () => {
      if (!alive || timedOut) return
      clearTimeout(settleTimer)
      setVisionStatus('failed')
    })
    return () => {
      alive = false
      clearTimeout(settleTimer)
      controller?.abort()
    }
  }, [sourcePixels, selectedKey, sourceUrl])

  const activeVision = vision && vision.key === selectedKey && vision.pixels === sourcePixels
    ? vision.perception
    : null
  const livePerception = React.useMemo(
    () => mergeWorkshopPerception(l1Perception, activeVision),
    [l1Perception, activeVision],
  )
  const perception = React.useMemo(() => {
    if (!effectiveTag) return livePerception
    if (effectiveTag.source === 'l1-heuristic' && activeVision) return livePerception
    return applyWorkshopPerceptionTag(l1Perception, effectiveTag)
  }, [effectiveTag, livePerception, l1Perception, activeVision])

  React.useEffect(() => {
    if (!selectedKey || !sourcePixels) return
    if (effectiveTag && effectiveTag.source === 'l1+l2') return
    if (visionStatus !== 'ready' && visionStatus !== 'failed' && visionStatus !== 'skipped') return
    const tag = workshopPerceptionTagFromResult(perception)
    if (!tag) return
    if (effectiveTag) {
      if (effectiveTag.source === tag.source) return
      if (tag.source !== 'l1+l2') return
    }
    setUpgradedTag({ key: selectedKey, tag })
    writePerceptionCache(selectedKey, tag)
    if (!sourcePath) return
    const writeKey = `${selectedKey}:${tag.source}`
    if (tagWriteKeysRef.current.has(writeKey)) return
    tagWriteKeysRef.current.add(writeKey)
    void persistWorkshopPerceptionTag({ path: sourcePath, tag }).then((res) => {
      if (!res || !res.ok) tagWriteKeysRef.current.delete(writeKey)
    }, () => {
      tagWriteKeysRef.current.delete(writeKey)
    })
  }, [perception, sourcePixels, selectedKey, sourcePath, effectiveTag, visionStatus])

  React.useEffect(() => {
    if (!selectedKey || pinnedTool) return
    const recommended = perception.recommendedTools[0]
    if (!isWorkshopTool(recommended)) return
    const liveL1Heuristic = Boolean(
      effectiveTag
      && effectiveTag.source === 'l1-heuristic'
      && activeVision
      && visionStatus === 'ready',
    )
    if (effectiveTag && !liveL1Heuristic) {
      dispatch({ type: 'AUTO_FOCUS_TOOL', tool: recommended, key: `tag:${selectedKey}:${effectiveTag.source}:${effectiveTag.updatedAt}` })
      return
    }
    if (sourcePixels) {
      if (visionStatus !== 'ready' && visionStatus !== 'failed' && visionStatus !== 'skipped') return
      dispatch({ type: 'AUTO_FOCUS_TOOL', tool: recommended, key: `settled:${selectedKey}` })
      return
    }
    if (!perception.derived || !perception.derived.hardPrior) return
    dispatch({ type: 'AUTO_FOCUS_TOOL', tool: recommended, key: `prior:${selectedKey}` })
  }, [perception, sourcePixels, selectedKey, pinnedTool, effectiveTag, activeVision, visionStatus, dispatch])

  return { perception, effectiveTag, visionStatus }
}

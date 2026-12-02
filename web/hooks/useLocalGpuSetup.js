/**
 * 本机 GPU 引擎与绘画模型准备（下载 / 取消 / 删除）的模块级共享状态池。
 *
 * 顶栏模型卡、设置页「本机 GPU」、设置页「本机模型」共用同一份轮询与操作句柄，
 * 避免各自维护独立轮询导致下载进度或取消状态不同步。
 */

import {
  controlLocalGpuSetup,
  deleteLocalGpuModel,
  fetchLocalGpuSetup,
} from '../api/localModels.js'
import { localGpuModelKeyOf } from '../../shared/local-gpu-assets.js'
import { React } from '../runtime.js'

const ACTIVE_PHASES = new Set(['probing', 'checking', 'downloading', 'saving'])
const POLL_MS = 700

const INITIAL_SNAPSHOT = {
  setup: null,
  working: false,
  busyKey: '',
  cancelling: false,
  error: '',
  bytesPerSecond: null,
  connectionError: '',
  actionError: '',
}

let snapshot = INITIAL_SNAPSHOT
const subscribers = new Set()
const readyListeners = new Set()
let pollTimer = null
let generation = 0
let startPromise = null
let lastTarget = { presetId: '', variantId: '' }
let progressSample = null
let refreshSequence = 0

function progressRate(setup) {
  const now = Date.now()
  const bytes = Math.max(0, Number(setup.downloadedBytes) || 0)
  const previous = progressSample
  progressSample = { key: setup.presetId, phase: setup.phase, bytes, at: now }
  if (setup.phase !== 'downloading' || !previous || previous.phase !== 'downloading' || previous.key !== setup.presetId || bytes < previous.bytes) return null
  const elapsed = now - previous.at
  return elapsed > 0 ? (bytes - previous.bytes) * 1000 / elapsed : snapshot.bytesPerSecond
}

function clearPoll() {
  if (pollTimer !== null) {
    globalThis.clearTimeout(pollTimer)
    pollTimer = null
  }
}

function notify() {
  for (const listener of [...subscribers]) listener(snapshot)
}

function notifyReady(phase = 'ready') {
  for (const listener of [...readyListeners]) {
    try {
      void Promise.resolve(listener({ phase })).catch(() => {})
    } catch {}
  }
}

function isPhaseActive(setup) {
  return Boolean(setup && ACTIVE_PHASES.has(setup.phase))
}

function schedulePoll(delay = POLL_MS) {
  clearPoll()
  if (subscribers.size === 0 || !isPhaseActive(snapshot.setup)) return
  const myGen = generation
  pollTimer = globalThis.setTimeout(async () => {
    pollTimer = null
    if (subscribers.size === 0 || myGen !== generation) return
    const result = await fetchLocalGpuSetup(lastTarget.presetId, lastTarget.variantId)
    if (subscribers.size === 0 || myGen !== generation) return
    if (result?.ok && result.setup) {
      const prevPhase = snapshot.setup?.phase
      const fallbackKey = snapshot.busyKey || localGpuModelKeyOf(lastTarget.presetId, lastTarget.variantId)
      const nextSetup = {
        ...result.setup,
        presetId: result.setup.presetId || fallbackKey,
      }
      snapshot = {
        ...snapshot,
        setup: nextSetup,
        bytesPerSecond: progressRate(nextSetup),
        connectionError: '',
        error: nextSetup.phase === 'error' ? (nextSetup.message || snapshot.error) : '',
      }
      notify()
      if (isPhaseActive(nextSetup)) {
        schedulePoll(POLL_MS)
      } else {
        snapshot = { ...snapshot, working: false, busyKey: '', cancelling: false, actionError: '' }
        notify()
        if (nextSetup.phase === 'ready' && prevPhase !== 'ready') notifyReady()
      }
      return
    }
    snapshot = { ...snapshot, connectionError: result?.message || 'network', bytesPerSecond: null }
    progressSample = null
    notify()
    schedulePoll(1500)
  }, delay)
}

export async function refreshLocalGpuSetup(presetId = '', variantId = '') {
  // 设置页的背景刷新不能改变正在下载的目标，也不能覆盖开始/取消操作。
  if (snapshot.working || isPhaseActive(snapshot.setup)) return { ok: true, setup: snapshot.setup }
  const sequence = ++refreshSequence
  const myGen = generation
  const result = await fetchLocalGpuSetup(presetId, variantId)
  if (myGen !== generation || sequence !== refreshSequence) return result
  if (result?.ok && result.setup) {
    const nextKey = result.setup.presetId || localGpuModelKeyOf(presetId, variantId)
    const [targetPreset = '', targetVariant = ''] = nextKey.split('::')
    lastTarget = { presetId: targetPreset, variantId: targetVariant }
    progressSample = null
    snapshot = {
      ...snapshot,
      setup: { ...result.setup, ...(nextKey ? { presetId: nextKey } : {}) },
      busyKey: isPhaseActive(result.setup) ? nextKey : '',
      error: result.setup.phase === 'error' ? (result.setup.message || '') : '',
      bytesPerSecond: null,
      connectionError: '',
      actionError: '',
    }
    notify()
    if (isPhaseActive(result.setup)) schedulePoll(POLL_MS)
  }
  return result
}

export async function startLocalGpuSetup(presetId = '', variantId = '', initialSetup = null) {
  if (snapshot.working || isPhaseActive(snapshot.setup)) return { ok: false, busy: true, setup: snapshot.setup }
  clearPoll()
  const myGen = ++generation
  progressSample = null
  const key = localGpuModelKeyOf(presetId, variantId)
  lastTarget = { presetId, variantId }
  snapshot = {
    setup: {
      ...((snapshot.setup?.presetId || '') === key ? snapshot.setup : {}),
      ...(initialSetup || {
        presetId: key,
        phase: 'checking',
        downloadedBytes: 0,
        totalBytes: 0,
        message: '',
      }),
    },
    working: true,
    busyKey: key,
    cancelling: false,
    error: '',
    bytesPerSecond: null,
    connectionError: '',
    actionError: '',
  }
  notify()

  startPromise = controlLocalGpuSetup('start', presetId, variantId)
  let result
  try {
    result = await startPromise
  } finally {
    startPromise = null
  }
  if (myGen !== generation) return result

  if (!result?.ok || !result.setup) {
    const message = result?.message || result?.setup?.message || ''
    snapshot = {
      setup: {
        ...(snapshot.setup || {}),
        ...(result?.setup || {}),
        presetId: result?.setup?.presetId || key,
        phase: 'error',
        message,
      },
      working: false,
      busyKey: key,
      cancelling: false,
      error: message,
    }
    notify()
    return { ...result, ok: false, message }
  }

  const nextSetup = {
    ...(snapshot.setup || {}),
    ...result.setup,
    presetId: result.setup.presetId || key,
  }
  const activeNow = isPhaseActive(nextSetup)
  snapshot = {
    setup: nextSetup,
    bytesPerSecond: progressRate(nextSetup),
    connectionError: '',
    working: false,
    busyKey: activeNow || nextSetup.phase === 'error' ? (nextSetup.presetId || key) : '',
    cancelling: false,
    error: nextSetup.phase === 'error' ? (nextSetup.message || '') : '',
  }
  notify()

  if (activeNow) {
    schedulePoll(450)
  } else if (nextSetup.phase === 'ready') {
    notifyReady()
  }
  return { ...result, setup: nextSetup }
}

export async function cancelLocalGpuSetup(presetId = '', variantId = '') {
  if (snapshot.cancelling) return { ok: true, setup: snapshot.setup }
  clearPoll()
  const key = snapshot.busyKey || snapshot.setup?.presetId || localGpuModelKeyOf(presetId, variantId)
  // 立即作废旧开始请求和在途轮询，再等待 Host 登记完成后发送取消。
  const myGen = ++generation
  snapshot = { ...snapshot, cancelling: true, working: true, actionError: '' }
  notify()
  // 清除“下载后选用”的意图，不触发完整 Host 刷新。
  notifyReady('cancelling')
  if (startPromise) {
    try { await startPromise } catch {}
  }
  if (myGen !== generation) return { ok: false }
  const [targetPreset = '', targetVariant = ''] = key.split('::')
  const result = await controlLocalGpuSetup('cancel', targetPreset || presetId, targetVariant || variantId)
  if (myGen !== generation) return result
  if (!result?.ok) {
    const message = result?.message || ''
    snapshot = {
      ...snapshot,
      working: false,
      cancelling: false,
      busyKey: key,
      error: message,
      actionError: message || 'network',
    }
    notify()
    if (isPhaseActive(snapshot.setup)) schedulePoll(POLL_MS)
    return result
  }
  if (result.setup?.phase === 'ready' || isPhaseActive(result.setup)) {
    snapshot = { ...snapshot, setup: result.setup, busyKey: isPhaseActive(result.setup) ? key : '', bytesPerSecond: null, working: false, cancelling: false, error: '', connectionError: '', actionError: '' }
    notify()
    if (isPhaseActive(result.setup)) schedulePoll(POLL_MS)
    else notifyReady()
    return result
  }
  progressSample = null
  snapshot = {
    setup: {
      ...(result.setup || {}),
      presetId: key,
      phase: 'idle',
      downloadedBytes: 0,
      totalBytes: 0,
      message: '',
    },
    working: false,
    busyKey: '',
    cancelling: false,
    error: '',
    bytesPerSecond: null,
    connectionError: '',
    actionError: '',
  }
  notify()
  notifyReady('idle')
  return result
}

export async function removeLocalGpuModel(presetId, variantId = '') {
  if (snapshot.working || isPhaseActive(snapshot.setup)) return { ok: false, code: 'busy', message: '' }
  const myGen = ++generation
  const key = localGpuModelKeyOf(presetId, variantId)
  snapshot = { ...snapshot, working: true, busyKey: key, error: '' }
  notify()
  const result = await deleteLocalGpuModel(presetId, variantId)
  if (myGen !== generation) return result
  if (!result?.ok) {
    snapshot = { ...snapshot, working: false, busyKey: '', error: result?.message || '' }
    notify()
    return result
  }
  snapshot = {
    setup: result.setup || snapshot.setup,
    working: false,
    busyKey: '',
    cancelling: false,
    error: '',
  }
  notify()
  notifyReady('removed')
  return result
}

export function resetLocalGpuSetupStore() {
  clearPoll()
  generation += 1
  startPromise = null
  lastTarget = { presetId: '', variantId: '' }
  progressSample = null
  refreshSequence += 1
  snapshot = INITIAL_SNAPSHOT
}

export function useLocalGpuSetup({ onReady = null, onCancel = null } = {}) {
  const [current, setCurrent] = React.useState(() => snapshot)
  const onReadyRef = React.useRef(onReady)
  onReadyRef.current = onReady
  const onCancelRef = React.useRef(onCancel)
  onCancelRef.current = onCancel

  React.useEffect(() => {
    subscribers.add(setCurrent)
    setCurrent(snapshot)
    const readyCb = (event) => event.phase === 'cancelling' ? onCancelRef.current?.() : onReadyRef.current?.(event)
    readyListeners.add(readyCb)
    return () => {
      subscribers.delete(setCurrent)
      readyListeners.delete(readyCb)
      if (subscribers.size === 0) resetLocalGpuSetupStore()
    }
  }, [])

  return {
    setup: current.setup,
    working: current.working,
    busyKey: current.busyKey,
    cancelling: current.cancelling,
    error: current.error,
    bytesPerSecond: current.bytesPerSecond,
    connectionError: current.connectionError,
    actionError: current.actionError,
    active: current.working || isPhaseActive(current.setup),
    refresh: refreshLocalGpuSetup,
    start: startLocalGpuSetup,
    cancel: cancelLocalGpuSetup,
    remove: removeLocalGpuModel,
  }
}

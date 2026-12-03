/** 轮询 Host 状态（模块级共享订阅 store）；有进行中的任务时加快节奏。 */

import { TIMEOUTS } from '../../shared/contract.js'

import { React } from '../runtime.js'
import { fetchState } from '../api/resources.js'
import { activeJobOf } from '../logic/jobs.js'

const EMPTY_SNAPSHOT = { state: null, error: null }

let snapshot = EMPTY_SNAPSHOT
const subscribers = new Set()
const backgroundSubscribers = new Set()
let timer = null
let generation = 0
let inFlight = false
let listeningVisibility = false

let inFlightPromise = null

function clearTimer() {
  if (timer !== null) {
    clearTimeout(timer)
    timer = null
  }
}

function notify() {
  for (const listener of [...subscribers]) listener(snapshot)
}

function hasBackgroundDemand() {
  return backgroundSubscribers.size > 0
}

function canScheduleBackground() {
  if (!hasBackgroundDemand()) return false
  // Idle snapshots do not need hidden-page polling; the shared store resumes
  // as soon as a job is active or the page becomes visible again.
  return activeJobOf(snapshot.state) !== null
}

function tick() {
  timer = null
  if (subscribers.size === 0) return Promise.resolve(snapshot)
  if (document.hidden && !hasBackgroundDemand()) return Promise.resolve(snapshot)
  if (inFlight && inFlightPromise) return inFlightPromise
  inFlight = true
  const myGen = generation
  const run = (async () => {
    let result
    try {
      result = await fetchState()
    } finally {
      if (myGen === generation) {
        inFlight = false
        inFlightPromise = null
      }
    }
    if (subscribers.size === 0 || myGen !== generation) return snapshot
    let delay = TIMEOUTS.clientStatePollMs
    if (result.ok && result.data && typeof result.data === 'object') {
      snapshot = { state: result.data, error: null }
      delay = activeJobOf(result.data) ? TIMEOUTS.clientStateActivePollMs : TIMEOUTS.clientStatePollMs
    } else {
      snapshot = { state: snapshot.state, error: { code: result.code, message: result.message } }
    }
    notify()
    if (subscribers.size > 0 && myGen === generation && (!document.hidden || canScheduleBackground())) {
      timer = setTimeout(tick, delay)
    }
    return snapshot
  })()
  inFlightPromise = run
  return run
}

function onVisible() {
  if (document.hidden) {
    clearTimer()
    if (hasBackgroundDemand() && canScheduleBackground()) tick()
    return
  }
  clearTimer()
  tick()
}

function refresh() {
  if (subscribers.size === 0) return Promise.resolve(snapshot)
  generation += 1
  inFlight = false
  inFlightPromise = null
  clearTimer()
  return tick()
}

/** 乐观更新宿主快照并丢弃在途旧轮询，避免切端时界面先闪回或置灰。 */
function mutate(updater) {
  if (typeof updater !== 'function') return snapshot
  const nextState = updater(snapshot.state)
  if (nextState === snapshot.state) return snapshot
  generation += 1
  inFlight = false
  inFlightPromise = null
  snapshot = { ...snapshot, state: nextState }
  notify()
  if (subscribers.size > 0 && typeof document !== 'undefined' && (!document.hidden || canScheduleBackground())) {
    clearTimer()
    timer = setTimeout(tick, TIMEOUTS.clientStatePollMs)
  }
  return snapshot
}

function subscribe(listener, options = {}) {
  const first = subscribers.size === 0
  subscribers.add(listener)
  if (options.background === true) backgroundSubscribers.add(listener)
  if (!first) return
  if (!listeningVisibility) {
    document.addEventListener('visibilitychange', onVisible)
    listeningVisibility = true
  }
  tick()
}

function unsubscribe(listener) {
  backgroundSubscribers.delete(listener)
  subscribers.delete(listener)
  if (subscribers.size > 0) return
  resetHostStateStore()
}

/** 清理共享轮询并复位快照（最后一个订阅者卸载或测试隔离时调用）。 */
export function resetHostStateStore() {
  clearTimer()
  generation += 1
  inFlight = false
  inFlightPromise = null
  backgroundSubscribers.clear()
  if (listeningVisibility) {
    document.removeEventListener('visibilitychange', onVisible)
    listeningVisibility = false
  }
  snapshot = EMPTY_SNAPSHOT
}

export function useHostState(options = {}) {
  const [current, setCurrent] = React.useState(() => snapshot)
  const enabled = options.enabled !== false
  const background = options.background === true

  React.useEffect(() => {
    if (!enabled) return undefined
    subscribe(setCurrent, { background })
    setCurrent(snapshot)
    return () => unsubscribe(setCurrent)
  }, [background, enabled])

  return { state: current.state, error: current.error, refresh, mutate }
}

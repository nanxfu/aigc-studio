/**
 * 进程内 SSE 增量推流事件总线（GET /api/events）。
 *
 * 统一信封：{ seq: number, type: string, timestamp: number, payload: object }
 * 与 shared/types/events.ts 严格对齐，用于驱动前端 TanStack Query 精准失效，
 * 替代周期性全量 /api/state 轮询。
 */

const DEFAULT_HEARTBEAT_MS = 25_000
const DEFAULT_PROGRESS_COALESCE_MS = 100

function formatSseFrame(envelope) {
  return `id: ${envelope.seq}\nevent: ${envelope.type}\ndata: ${JSON.stringify(envelope)}\n\n`
}

function jobKeyOf(payload) {
  if (!payload || typeof payload !== 'object') return ''
  const id = payload.jobId ?? payload.id
  return typeof id === 'string' && id.trim() ? id.trim() : ''
}

export function createEventBus({
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  progressCoalesceMs = DEFAULT_PROGRESS_COALESCE_MS,
} = {}) {
  const clients = new Set()
  const backpressuredClients = new WeakSet()
  const listeners = new Set()
  const pendingProgress = new Map()
  const startedAt = Date.now()
  let seq = 0
  let closed = false
  let heartbeatTimer = null

  function nextEnvelope(type, payload = {}) {
    seq += 1
    return {
      seq,
      type,
      timestamp: Date.now(),
      payload,
    }
  }

  function writeToClient(res, frame, { droppable = false } = {}) {
    if (res.writableEnded || res.destroyed) {
      clients.delete(res)
      return false
    }
    if (droppable && backpressuredClients.has(res)) {
      return false
    }
    try {
      const ok = res.write(frame)
      if (ok === false && typeof res.once === 'function') {
        backpressuredClients.add(res)
        res.once('drain', () => {
          backpressuredClients.delete(res)
        })
      }
      return true
    } catch {
      clients.delete(res)
      return false
    }
  }

  function dispatch(type, payload = {}, { droppable = false } = {}) {
    if (closed || typeof type !== 'string' || !type) return null
    const envelope = nextEnvelope(type, payload)
    if (clients.size > 0) {
      const frame = formatSseFrame(envelope)
      for (const client of [...clients]) {
        writeToClient(client, frame, { droppable })
      }
    }
    for (const listener of [...listeners]) {
      try {
        listener(envelope)
      } catch {}
    }
    return envelope
  }

  function clearPendingProgress(jobKey) {
    if (!jobKey) return
    const entry = pendingProgress.get(jobKey)
    if (!entry) return
    clearTimeout(entry.timer)
    pendingProgress.delete(jobKey)
  }

  function ensureHeartbeat() {
    if (heartbeatTimer || heartbeatMs <= 0) return
    heartbeatTimer = setInterval(() => {
      if (clients.size === 0) return
      const frame = formatSseFrame(nextEnvelope('heartbeat', { uptimeMs: Date.now() - startedAt }))
      for (const client of [...clients]) {
        writeToClient(client, frame, { droppable: true })
      }
    }, heartbeatMs)
    heartbeatTimer.unref?.()
  }

  function emit(type, payload = {}) {
    if (closed || typeof type !== 'string' || !type) return null
    if (type === 'job.progress') {
      const jobKey = jobKeyOf(payload)
      if (jobKey && progressCoalesceMs > 0) {
        const existing = pendingProgress.get(jobKey)
        if (existing) {
          existing.payload = payload
          return null
        }
        const entry = { payload, timer: null }
        entry.timer = setTimeout(() => {
          pendingProgress.delete(jobKey)
          dispatch('job.progress', entry.payload, { droppable: true })
        }, progressCoalesceMs)
        entry.timer.unref?.()
        pendingProgress.set(jobKey, entry)
        return null
      }
      return dispatch(type, payload, { droppable: true })
    }
    if (type === 'job.completed' || type === 'job.failed' || type === 'job.updated') {
      clearPendingProgress(jobKeyOf(payload))
    }
    return dispatch(type, payload, { droppable: false })
  }

  function subscribe(req, res, connectedPayload = {}) {
    if (closed) {
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: { code: 'internal_error', message: '服务正在关闭' } }))
      return
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.flushHeaders?.()

    clients.add(res)
    ensureHeartbeat()

    const cleanup = () => {
      clients.delete(res)
    }
    req.once('close', cleanup)
    res.once('close', cleanup)
    res.once('error', cleanup)

    const initial = nextEnvelope('connected', connectedPayload)
    writeToClient(res, formatSseFrame(initial))
  }

  function on(listener) {
    if (typeof listener !== 'function') return () => {}
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  function closeAll() {
    closed = true
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
    for (const entry of pendingProgress.values()) {
      clearTimeout(entry.timer)
    }
    pendingProgress.clear()
    for (const client of [...clients]) {
      try {
        if (!client.writableEnded) client.end()
      } catch {}
    }
    clients.clear()
    listeners.clear()
  }

  return {
    emit,
    subscribe,
    on,
    closeAll,
    clientCount: () => clients.size,
  }
}

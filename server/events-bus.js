/**
 * 进程内 SSE 增量推流事件总线（GET /api/events）。
 *
 * 统一信封：{ seq: number, type: string, timestamp: number, payload: object }
 * 与 shared/types/events.ts 严格对齐，用于驱动前端 TanStack Query 精准失效，
 * 替代周期性全量 /api/state 轮询。
 */

const DEFAULT_HEARTBEAT_MS = 25_000

function formatSseFrame(envelope) {
  return `id: ${envelope.seq}\nevent: ${envelope.type}\ndata: ${JSON.stringify(envelope)}\n\n`
}

export function createEventBus({ heartbeatMs = DEFAULT_HEARTBEAT_MS } = {}) {
  const clients = new Set()
  const listeners = new Set()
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

  function writeToClient(res, frame) {
    if (res.writableEnded || res.destroyed) {
      clients.delete(res)
      return false
    }
    try {
      res.write(frame)
      return true
    } catch {
      clients.delete(res)
      return false
    }
  }

  function ensureHeartbeat() {
    if (heartbeatTimer || heartbeatMs <= 0) return
    heartbeatTimer = setInterval(() => {
      if (clients.size === 0) return
      const frame = formatSseFrame(nextEnvelope('heartbeat', { uptimeMs: Date.now() - startedAt }))
      for (const client of [...clients]) {
        writeToClient(client, frame)
      }
    }, heartbeatMs)
    heartbeatTimer.unref?.()
  }

  function emit(type, payload = {}) {
    if (closed || typeof type !== 'string' || !type) return null
    const envelope = nextEnvelope(type, payload)
    if (clients.size > 0) {
      const frame = formatSseFrame(envelope)
      for (const client of [...clients]) {
        writeToClient(client, frame)
      }
    }
    for (const listener of [...listeners]) {
      try {
        listener(envelope)
      } catch {}
    }
    return envelope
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

/**
 * Colab 本机桥：把 Host 对 `http://127.0.0.1:<port>` 的请求，经 Jupyter comm 通道
 * 转发到 Colab 容器内的 Worker。
 *
 * 为什么不是普通 HTTP 反代：Phase 0 实测证明 runtimeProxy 只路由 Jupyter 端口
 * （8080），任意端口与端口前缀子域都是 404；带 buffers 的 WS 消息会被 1006 打断。
 * 唯一可行的数据面是"纯文本 comm + base64"，见 docs/plans/COLAB_LOCAL_BRIDGE_PLAN.md。
 *
 * 分层：本文件懂本地 HTTP 与请求/响应生命周期；帧形状在 `comm-protocol.js`，
 * comm 生命周期在 `jupyter-comm-transport.js`。
 *
 * 错误归属：
 * - 400/403/413/499/502 由本文件产生；
 * - 远端池满（503）与超时（504）原样透传；
 * - Worker 自己的 4xx/5xx 走 `resp_head` 原样写回，不改写成桥的错误。
 */

import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'

import {
  CREDIT_WINDOW,
  classifyResponseHead,
  decodeChunk,
  encodeChunk,
  headerPairs,
  MAX_INFLIGHT_REQUESTS,
  MAX_REQUEST_BODY_BYTES,
  UPSTREAM_CHUNK_BYTES,
} from './comm-protocol.js'
import { BridgeNotReadyError, createCommTransport } from './jupyter-comm-transport.js'

/**
 * 透传给 Worker 的请求头。其余（host / connection / accept-encoding /
 * transfer-encoding）由远端重写：Worker 是 HTTP/1.0 短连，照抄会让它误解。
 */
const FORWARD_REQUEST_HEADERS = [
  'authorization',
  'content-type',
  'accept',
  'range',
  'if-none-match',
  'last-event-id',
  // 阶段 3 应用层 E2EE：这三个头必须穿过 Comm 桥，否则 Worker 会把密文当明文解，
  // 表现为「所有请求都 invalid JSON」。缺 kid 时 Worker 只能回 409，无法降级。
  'x-aigc-e2ee',
  'x-aigc-e2ee-kid',
]

/** 不写回客户端的响应头：由 Node 的 http server 自行生成或已被改写。 */
const DROP_RESPONSE_HEADERS = new Set(['connection', 'transfer-encoding', 'keep-alive'])

const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH'])

export class BridgeError extends Error {
  constructor(status, code, message) {
    super(message)
    this.name = 'BridgeError'
    this.status = status
    this.code = code
  }
}

/**
 * @param {object} input
 * @param {number} input.remotePort 容器内 Worker 端口（来自 endpoint_file.port，唯一权威）。
 * @param {object} input.log
 * @param {() => Promise<object>} input.createKernelSocket 建立一条**独立** Kernel WS。
 * @param {object} [input.createTransport] 测试注入点。
 * @param {(options?: object) => Promise<unknown>} [input.refreshProxy]
 *   重连前刷新代理令牌（约 1 小时过期）；缺省时跳过刷新，只重连。
 * @param {{ maxAttempts?: number, baseDelayMs?: number, maxDelayMs?: number }} [input.reconnect]
 */
export function createColabProxyBridge({
  remotePort,
  log,
  createKernelSocket,
  createTransport = createCommTransport,
  refreshProxy = null,
  reconnect = {},
}) {
  const port = Number(remotePort)
  if (!Number.isInteger(port) || port <= 0) {
    throw new BridgeError(502, 'bad_remote_port', `远端端口非法：${remotePort}`)
  }
  const reconnectMaxAttempts = Number.isFinite(Number(reconnect.maxAttempts))
    ? Math.max(0, Math.round(Number(reconnect.maxAttempts)))
    : 6
  const reconnectBaseMs = Number.isFinite(Number(reconnect.baseDelayMs))
    ? Math.max(0, Number(reconnect.baseDelayMs))
    : 1_000
  const reconnectMaxMs = Number.isFinite(Number(reconnect.maxDelayMs))
    ? Math.max(reconnectBaseMs, Number(reconnect.maxDelayMs))
    : 30_000

  let state = 'idle'
  let server = null
  let socket = null
  let transport = null
  let startPromise = null
  let closePromise = null
  let reconnectPromise = null
  let closing = false
  let transportSub = null
  const inFlight = new Set()
  let activeRequests = 0

  /**
   * 断线恢复：刷新令牌 → 重建 Kernel WS → 重新 comm_open（10s ready 门控）。
   *
   * 只在 `transport_closed` 之后跑；在飞请求已经各自 502，这里只恢复**后续**请求。
   * 重连期间 state 保持 'starting'：handleRequest 不拦（让请求走到 transport.send
   * 并立刻拿到 502），否则请求会挂在本地端口上等一个未知长度的恢复。
   */
  function scheduleReconnect(reason) {
    if (closing || reconnectPromise || closePromise) return Promise.resolve(false)
    reconnectPromise = (async () => {
      for (let attempt = 1; attempt <= reconnectMaxAttempts; attempt += 1) {
        if (closing) return false
        const delayMs = Math.min(reconnectBaseMs * 2 ** (attempt - 1), reconnectMaxMs)
        try {
          // 令牌可能刚好过期：先刷新，再重建 WS（Q31 的 ready 门控在新 socket 上重跑）。
          await refreshProxy?.({ force: true })
          const nextSocket = await createKernelSocket()
          if (closing) {
            nextSocket?.close?.()
            return false
          }
          const previous = socket
          socket = nextSocket
          await transport.reopen(nextSocket)
          try {
            previous?.close()
          } catch {}
          state = 'ready'
          log?.info?.(`colab_bridge_reconnected attempt=${attempt} reason=${reason}`)
          return true
        } catch (error) {
          log?.warn?.(
            `colab_bridge_reconnect_failed attempt=${attempt}/${reconnectMaxAttempts} ` +
              `retryIn=${delayMs}ms detail=${error?.message ?? error}`,
          )
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, delayMs)
            timer.unref?.()
          })
        }
      }
      state = 'closed'
      log?.error?.(`colab_bridge_reconnect_exhausted reason=${reason}`)
      return false
    })().finally(() => {
      reconnectPromise = null
    })
    return reconnectPromise
  }

  function handleRequest(req, res) {
    if (!isAllowedHost(req.headers.host, server)) {
      respondError(res, 403, 'forbidden_host', '只接受回环地址的本地请求')
      req.resume()
      return
    }
    if (activeRequests >= MAX_INFLIGHT_REQUESTS) {
      respondError(res, 503, 'bridge_busy', '本机桥并发已满，请稍后重试')
      req.resume()
      return
    }
    activeRequests += 1
    const job = dispatch(req, res)
      .catch((error) => failResponse(res, error))
      .finally(() => {
        activeRequests -= 1
        inFlight.delete(job)
      })
    inFlight.add(job)
  }

  async function dispatch(req, res) {
    const requestId = randomUUID()
    const method = String(req.method ?? 'GET').toUpperCase()
    const path = String(req.url ?? '/')
    const startedAt = Date.now()
    const abort = new AbortController()
    const stream = new ResponseStream({ id: requestId, res, abort, method })
    res.on('close', () => {
      // 客户端断开（SSE 主动关、浏览器取消）必须让 dispatch 的 await 失败，
      // 否则它会一直挂在 completed 上、永不发 req_abort。
      if (res.writableEnded) return
      abort.abort()
      stream.fail(new BridgeError(499, 'client_aborted', '客户端已断开'))
    })
    const unsubscribe = transport.onEvent(stream.onEvent)
    try {
      const body = await readBody(req, abort.signal)
      if (abort.signal.aborted) throw new BridgeError(499, 'client_aborted', '客户端已断开')

      transport.send('req_start', {
        id: requestId,
        method,
        path,
        headers: forwardHeaders(req),
        content_length: body.length,
      })
      // 必须先发完请求体再等响应头：Worker 只有在收到完整请求体后才会处理，
      // 反过来等会死锁（resp_head 永远不来）。
      await sendBody(body, requestId, stream)
      transport.send('req_end', { id: requestId, bytes: body.length })
      await stream.completed
      log?.debug?.(
        `colab_bridge_request id=${requestId} ${method} ${path} ${stream.status ?? '-'} ${Date.now() - startedAt}ms`,
      )
    } catch (error) {
      // 客户端断流（SSE abort）与协议错误都要通知远端立刻释放线程：Q15 的 req_abort
      // 是唯一能让 agent 侧从 conn.recv 里醒来的信号。
      if (!stream.succeeded) {
        try {
          transport.send('req_abort', { id: requestId })
        } catch {}
      }
      throw error
    } finally {
      unsubscribe()
    }
  }

  /**
   * 上行分片：窗口 4，每片等一条 `req_ack` 才回收信用。
   *
   * 停等会把 56 片（14MB 参考图）拖到 11–17s，撞上 remoteSubmitMs=15s；窗口 4 压到
   * 3–4s，而 WS 跑在 TCP 上严格保序，不需要乱序重组或重传状态机。
   */
  async function sendBody(body, requestId, stream) {
    if (body.length === 0) return
    const inFlightAcks = []
    let seq = 0
    for (let offset = 0; offset < body.length; offset += UPSTREAM_CHUNK_BYTES) {
      while (inFlightAcks.length >= CREDIT_WINDOW) await inFlightAcks.shift()
      const chunk = body.subarray(offset, offset + UPSTREAM_CHUNK_BYTES)
      const ack = stream.expectAck(seq)
      transport.send('req_body', {
        id: requestId,
        seq,
        bytes: chunk.length,
        data: encodeChunk(chunk),
      })
      inFlightAcks.push(ack)
      seq += 1
    }
    await Promise.all(inFlightAcks)
  }

  async function start() {
    if (startPromise) return startPromise
    closing = false
    startPromise = (async () => {
      state = 'starting'
      socket = await createKernelSocket()
      transport = createTransport({ socket, log })
      // 常驻订阅：断线必须能在**没有在飞请求**时被观察到，否则恢复要等到下一次请求。
      transportSub = transport.onEvent((event) => {
        if (event.type === 'transport_closed') scheduleReconnect(event.reason)
      })
      await transport.open()
      server = createServer((req, res) => handleRequest(req, res))
      server.keepAliveTimeout = 5_000
      const bound = await new Promise((resolve, reject) => {
        const onError = (error) => reject(error)
        server.once('error', onError)
        server.listen(0, '127.0.0.1', () => {
          server.removeListener('error', onError)
          resolve(server.address())
        })
      })
      state = 'ready'
      log?.info?.(`colab_bridge_listening port=${bound.port} remote_port=${port}`)
      return { url: `http://127.0.0.1:${bound.port}`, port: Number(bound.port) }
    })().catch((error) => {
      startPromise = null
      state = 'idle'
      throw error
    })
    return startPromise
  }

  function close() {
    if (closePromise) return closePromise
    closing = true
    closePromise = (async () => {
      state = 'closing'
      transport?.abortInFlight('bridge closed')
      if (server) {
        const closing = new Promise((resolve) => {
          server.close(() => resolve())
          // 兜底：仍有连接未断时 close 回调不会来，别让 close() 永远挂着。
          setTimeout(resolve, 2_000).unref?.()
        })
        // SSE 会让连接常驻：close 之后必须强制断开，否则端口不释放。
        server.closeAllConnections?.()
        await closing.catch(() => {})
        server = null
      }
      transport?.close()
      transportSub?.()
      transportSub = null
      transport = null
      try {
        socket?.close()
      } catch {}
      socket = null
      inFlight.clear()
      activeRequests = 0
      state = 'closed'
    })()
    return closePromise
  }

  return {
    get state() {
      return state
    },
    start,
    close,
  }
}

/* ------------------------------------------------------------ 流式响应装配 */

/** 把一条请求的 `resp_*` 帧还原成本地 HTTP 响应。只认自己的 requestId。 */
class ResponseStream {
  constructor({ id, res, abort, method }) {
    this.id = id
    this.res = res
    this.abort = abort
    this.method = method
    this.status = null
    this.kind = null
    this.received = 0
    this.finished = false
    this.succeeded = false
    this.ackResolvers = new Map()
    this.completed = new Promise((resolve, reject) => {
      this.doneSettle = { resolve, reject }
    })
    // 未被 await 的 reject 不该变成未处理异常：dispatch 的 catch 已经映射成响应。
    this.completed.catch(() => {})
    this.onEvent = this.onEvent.bind(this)
  }

  /** 登记一个待回执的片序号；`req_ack` 到达时兑现，传输中断时立即失败。 */
  expectAck(seq) {
    const key = Number(seq)
    return new Promise((resolve, reject) => {
      this.ackResolvers.set(key, { resolve, reject })
    })
  }

  onEvent(event) {
    if (event.type === 'transport_closed') {
      this.fail(new BridgeNotReadyError(`本机桥断开：${event.reason}`))
      return
    }
    if (event.type !== 'frame') return
    const frame = event.frame
    if (frame.id !== this.id) return
    if (frame.op === 'req_ack') this.#onAck(frame)
    else if (frame.op === 'resp_head') this.#onHead(frame)
    else if (frame.op === 'resp_body') this.#onBody(frame)
    else if (frame.op === 'sse_chunk') this.#onSse(frame)
    else if (frame.op === 'resp_end') this.#onEnd(frame)
    else if (frame.op === 'resp_error') {
      this.fail(
        new BridgeError(
          Number(frame.status) || 502,
          frame.code || 'remote_error',
          frame.message || '远端请求失败',
        ),
      )
    }
  }

  #onAck(frame) {
    const key = Number(frame.seq)
    const entry = this.ackResolvers.get(key)
    if (!entry) return
    this.ackResolvers.delete(key)
    entry.resolve()
  }

  #onHead(frame) {
    const pairs = headerPairs(frame.headers)
    const verdict = classifyResponseHead({
      status: frame.status,
      headers: pairs,
      method: this.method,
    })
    if (!verdict.ok) {
      this.fail(
        new BridgeError(502, 'bad_response_head', `上游响应缺少可用长度：${verdict.reason}`),
      )
      return
    }
    this.kind = verdict.kind
    this.status = Number(frame.status) || 200
    const headers = {}
    for (let index = 0; index + 1 < pairs.length; index += 2) {
      const key = String(pairs[index]).toLowerCase()
      if (DROP_RESPONSE_HEADERS.has(key)) continue
      headers[key] = String(pairs[index + 1])
    }
    this.res.writeHead(this.status, headers)
    if (verdict.kind === 'empty') this.#finish()
  }

  #onBody(frame) {
    if (this.finished) return
    const buffer = decodeChunk(frame.data)
    this.received += buffer.length
    this.res.write(buffer)
    if (frame.final) this.#finish()
  }

  #onSse(frame) {
    if (this.finished) return
    const text = String(frame.text ?? '')
    if (!text) return
    this.received += Buffer.byteLength(text)
    this.res.write(text)
  }

  #onEnd(frame) {
    if (this.finished) return
    if (
      this.kind === 'buffered' &&
      frame.bytes !== undefined &&
      Number(frame.bytes) !== this.received
    ) {
      this.fail(
        new BridgeError(
          502,
          'length_mismatch',
          `响应字节数不符：声明 ${frame.bytes} 实收 ${this.received}`,
        ),
      )
      return
    }
    this.#finish()
  }

  #finish() {
    if (this.finished) return
    this.finished = true
    this.succeeded = true
    if (!this.res.writableEnded) this.res.end()
    this.doneSettle.resolve()
  }

  fail(error) {
    if (this.finished) return
    this.finished = true
    this.abort.abort()
    for (const entry of this.ackResolvers.values()) entry.reject(error)
    this.ackResolvers.clear()
    failResponse(this.res, error)
    this.doneSettle.reject(error)
  }
}

/* ------------------------------------------------------------------ 工具 */

function isAllowedHost(host, server) {
  const bound = server?.address?.()
  if (!bound || typeof bound !== 'object') return false
  const port = bound.port
  if (!port) return false
  // 挡住 DNS rebinding：只有本机字形能拿到 Worker 的 Bearer。
  const lowered = String(host ?? '').toLowerCase()
  return lowered === `127.0.0.1:${port}` || lowered === `localhost:${port}`
}

/** 读请求体：有 Content-Length 按长度读，chunked 读齐（两者都受 64MB 上限约束）。 */
async function readBody(req, signal) {
  const method = String(req.method ?? '').toUpperCase()
  if (!BODY_METHODS.has(method) && req.headers['content-length'] === undefined)
    return Buffer.alloc(0)
  const declared = Number(req.headers['content-length'] ?? NaN)
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BODY_BYTES) {
    throw new BridgeError(413, 'request_too_large', `请求体超过 ${MAX_REQUEST_BODY_BYTES} 字节`)
  }
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    if (signal.aborted) throw new BridgeError(499, 'client_aborted', '客户端已断开')
    total += chunk.length
    if (total > MAX_REQUEST_BODY_BYTES) {
      throw new BridgeError(413, 'request_too_large', `请求体超过 ${MAX_REQUEST_BODY_BYTES} 字节`)
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, total)
}

function forwardHeaders(req) {
  const pairs = []
  for (const name of FORWARD_REQUEST_HEADERS) {
    const value = req.headers[name]
    if (value === undefined) continue
    pairs.push(name, Array.isArray(value) ? value.join(', ') : String(value))
  }
  return pairs
}

function respondError(res, status, code, message) {
  if (res.headersSent) {
    res.destroy()
    return
  }
  const body = Buffer.from(JSON.stringify({ ok: false, error: { code, message } }), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
  })
  res.end(body)
}

function failResponse(res, error) {
  const status = Number(error?.status) || 502
  const code =
    error?.code || (error instanceof BridgeNotReadyError ? 'bridge_not_ready' : 'bridge_failed')
  respondError(res, status, code, error?.message ?? String(error))
}

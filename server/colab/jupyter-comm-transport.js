/**
 * Jupyter comm 传输层：只管"帧进出"和 comm 生命周期，不懂 HTTP。
 *
 * 与 `proxy-bridge.js` 的分工：
 * - 本文件持有 comm_id、ready promise、断线回调；不知道本地端口、不知道 400/403；
 * - `proxy-bridge.js` 知道请求与响应，但只会调 `send(op, payload)`。
 *
 * 关键约束（Phase 0b 实测）：
 * - Colab runtimeProxy 不转发带 buffers 的 multipart 消息，所以 `data` 里只能是
 *   JSON 值，二进制走 base64 字符串；
 * - WS 断开时在飞请求一律失败（不重放），由 `server/remote.js` 的退避重试接管。
 */

import { randomUUID } from 'node:crypto'

import { CHANNEL_TARGET, COMM_OPEN_TIMEOUT_MS, makeFrame, parseFrame } from './comm-protocol.js'

/** 桥未就绪（comm 还没 open 完 / 已断开）。上层据此回 502。 */
export class BridgeNotReadyError extends Error {
  constructor(message = 'Colab 本机桥未就绪') {
    super(message)
    this.name = 'BridgeNotReadyError'
    this.status = 502
  }
}

/**
 * @param {object} input
 * @param {object} input.socket KernelSocket（`server/colab/client.js`）。
 * @param {object} input.log
 * @param {string} [input.commId]
 * @param {number} [input.openTimeoutMs]
 */
export function createCommTransport({
  socket,
  log,
  commId = randomUUID(),
  openTimeoutMs = COMM_OPEN_TIMEOUT_MS,
}) {
  let state = 'idle'
  let listeners = new Set()
  let unsubscribe = null
  let readyPromise = null
  let readyResolve = null
  let readyReject = null
  let openTimer = null
  let closed = false
  let currentSocket = socket
  let wsCloseHandler = null
  let attachedWs = null

  function settleReady(error) {
    clearTimeout(openTimer)
    openTimer = null
    if (!readyResolve) return
    const resolve = readyResolve
    const reject = readyReject
    readyResolve = null
    readyReject = null
    if (error) reject(error)
    else resolve()
  }

  function failAll(reason) {
    state = 'closed'
    // 在飞请求的失败由 proxy-bridge 的 listener 负责；这里只保证后续 send 抛错。
    for (const listener of listeners) {
      try {
        listener({ type: 'transport_closed', reason })
      } catch (error) {
        log?.debug?.('colab_bridge_listener_failed', String(error?.message ?? error))
      }
    }
    settleReady(new BridgeNotReadyError(`Colab 本机桥已断开：${reason}`))
  }

  /** 摘掉当前 socket 的监听，换绑到新 socket 之后才能重新 comm_open。 */
  function detachSocket() {
    unsubscribe?.()
    unsubscribe = null
    if (attachedWs && wsCloseHandler) {
      try {
        attachedWs.removeEventListener('close', wsCloseHandler)
      } catch {}
    }
    attachedWs = null
    wsCloseHandler = null
  }

  function attachSocket(nextSocket) {
    currentSocket = nextSocket
    unsubscribe = currentSocket.onComm(commId, onCommMessage)
    // KernelSocket 不是 EventTarget：WS 断开只能从它的 ws 上观察。
    const ws = currentSocket.ws
    if (ws?.addEventListener) {
      wsCloseHandler = () => {
        // 已由 proxy-bridge 主动 close 时不要再触发一轮失败广播。
        if (closed) return
        failAll('kernel socket closed')
      }
      attachedWs = ws
      ws.addEventListener('close', wsCloseHandler, { once: true })
    }
  }

  function onCommMessage(message) {
    const parsed = parseFrame(message?.content?.data)
    if (!parsed.ok) {
      log?.debug?.('colab_bridge_frame_ignored', parsed.reason)
      return
    }
    const frame = parsed.frame
    if (frame.op === 'bridge_ready' && state === 'opening') {
      state = 'ready'
      settleReady()
      return
    }
    for (const listener of listeners) {
      try {
        listener({ type: 'frame', frame })
      } catch (error) {
        log?.debug?.('colab_bridge_listener_failed', String(error?.message ?? error))
      }
    }
  }

  return {
    get state() {
      return state
    },
    get commId() {
      return commId
    },
    get ready() {
      return readyPromise
    },

    /**
     * 打开 comm 并等 agent 回 `req_ack`-无关的 ready 帧。
     *
     * agent 侧的 ready 帧沿用 `resp_head`（op 复用），payload 带 `{ready: true}`，
     * 这样两个方向只用一套 op 表，不必为握手再加一种帧。
     */
    open() {
      if (closed) return Promise.reject(new BridgeNotReadyError('Colab 本机桥已关闭'))
      if (readyPromise) return readyPromise
      state = 'opening'
      attachSocket(currentSocket)
      readyPromise = new Promise((resolve, reject) => {
        readyResolve = resolve
        readyReject = reject
      })
      openTimer = setTimeout(() => {
        state = 'closed'
        settleReady(new BridgeNotReadyError(`comm_open 超时（${openTimeoutMs}ms）`))
      }, openTimeoutMs)
      openTimer.unref?.()
      try {
        currentSocket.openComm(commId, CHANNEL_TARGET)
      } catch (error) {
        failAll(String(error?.message ?? error))
      }
      return readyPromise
    },

    /**
     * 断线后用新 socket 重新 open：换绑监听、重新 comm_open，并同样受 ready 门控。
     *
     * 必须在 `transport_closed` 之后调用；在飞请求已经在断线时各自失败，这里只负责
     * 让**后续**请求重新可用，绝不重放旧请求（Q16）。
     */
    reopen(nextSocket) {
      if (closed) return Promise.reject(new BridgeNotReadyError('Colab 本机桥已关闭'))
      detachSocket()
      currentSocket = nextSocket
      state = 'idle'
      readyPromise = null
      readyResolve = null
      readyReject = null
      return this.open()
    },

    /** 发一帧；未就绪直接抛 BridgeNotReadyError，由上层映射成 502。 */
    send(op, payload) {
      if (state !== 'ready') throw new BridgeNotReadyError()
      currentSocket.sendComm(commId, makeFrame(op, payload))
    },

    onEvent(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },

    /** WS 断开时由 proxy-bridge 调用：让所有在飞请求失败。 */
    abortInFlight(reason = 'kernel socket closed') {
      failAll(reason)
    },

    close() {
      if (closed) return
      closed = true
      state = 'closed'
      settleReady(new BridgeNotReadyError('Colab 本机桥已关闭'))
      try {
        currentSocket?.closeComm(commId)
      } catch (error) {
        log?.debug?.('colab_bridge_close_failed', String(error?.message ?? error))
      }
      detachSocket()
      listeners.clear()
    },
  }
}

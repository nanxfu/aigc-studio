/**
 * Colab 本机桥的线上协议：帧形状、片大小、状态码判定。
 *
 * 为什么需要这一层：方案 B 的所有数据都要塞进 Jupyter 的 `comm_msg.content.data`
 * （Colab runtimeProxy 不转发带 buffers 的 multipart 消息，见
 * docs/plans/COLAB_LOCAL_BRIDGE_PLAN.md 的 Phase 0b）。帧形状一旦在 Host 与远端
 * agent 各写一份，任何一侧改动都会变成"请求莫名其妙超时"。
 *
 * 约束：
 * - 上行 `req_*`、下行 `resp_* / sse_chunk / req_ack` 的 op 必须成对出现；
 * - 请求体的分片是 base64 字符串（Jupyter data 里只能是 JSON 值），因此命名里
 *   的 BYTES 一律指**原始字节**，不是编码后的字符数。
 */

/** 上行请求体分片：原始字节数。256KB → base64 约 342K 字符。 */
export const UPSTREAM_CHUNK_BYTES = 256 * 1024
/** 下行响应体分片：原始字节数。1MB 是 Phase 0 实测的稳定量级。 */
export const DOWNSTREAM_CHUNK_BYTES = 1024 * 1024
/** 上行信用窗口：Host 未收到 ack 的在飞片数上限，与 agent 的有界队列 1:1。 */
export const CREDIT_WINDOW = 4
/** Host 侧全局在飞请求上限（health / job / artifact / SSE 合计）。 */
export const MAX_INFLIGHT_REQUESTS = 16
/** 本机桥接受的请求体上限（原始字节）。远高于 Worker 的 request_body_limit，超限由 Worker 自己拒。 */
export const MAX_REQUEST_BODY_BYTES = 64 * 1024 * 1024
/** comm_open 之后等 ready 的上限：超时按 502 处理，避免请求挂死。 */
export const COMM_OPEN_TIMEOUT_MS = 10_000

/** 远端 agent 注册的 comm target 名。 */
export const CHANNEL_TARGET = 'aigc.http_bridge'

export const UP_OPS = Object.freeze(['req_start', 'req_body', 'req_end', 'req_abort'])
export const DOWN_OPS = Object.freeze([
  'bridge_ready',
  'req_ack',
  'resp_head',
  'resp_body',
  'resp_end',
  'resp_error',
  'sse_chunk',
])

const UP_SET = new Set(UP_OPS)
const DOWN_SET = new Set(DOWN_OPS)

/** 把 op + 载荷压成一条 comm data；未知 op 直接抛，避免静默发出对端不认的帧。 */
export function makeFrame(op, payload = {}) {
  if (!UP_SET.has(op) && !DOWN_SET.has(op)) throw new Error(`未知的桥帧类型：${op}`)
  return { op, protocol: 1, ...payload }
}

/**
 * 解析一帧（两个方向都认，调用方自己按方向筛）。
 *
 * 返回值不抛异常：comm 通道上任何一条脏数据都不该打断整条 WS。
 */
export function parseFrame(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, reason: 'not_object' }
  }
  const op = data.op
  if (typeof op !== 'string' || (!UP_SET.has(op) && !DOWN_SET.has(op))) {
    return { ok: false, reason: 'unknown_op' }
  }
  return { ok: true, frame: data }
}

export function isUpstreamOp(op) {
  return UP_SET.has(op)
}

export function isDownstreamOp(op) {
  return DOWN_SET.has(op)
}

/**
 * 响应是否"没有消息体"，以及是否流式。
 *
 * 判定顺序固定：状态码白名单 → text/event-stream → Content-Length → 判错。
 * 顺序不能换：`/events` 同时带 `text/event-stream` 与 `Connection: keep-alive`，
 * 而 304 只带 `ETag`，靠 `Connection` 判定会把 Worker 的 HTTP/1.0 短连误判成流式。
 */
export function classifyResponseHead({ status, headers = {}, method = 'GET' }) {
  const code = Number(status)
  // 统一成扁平 [k, v, …]：调用方可能传对象、成对数组或已拍平数组。
  const flat = headerPairs(headers)
  if (method === 'HEAD' || code === 204 || code === 304) {
    return { ok: true, kind: 'empty', length: 0 }
  }
  if (code === 200 && isEventStream(flat)) {
    return { ok: true, kind: 'stream', length: null }
  }
  const raw = headerValue(flat, 'content-length')
  if (raw === null || raw === undefined || raw === '') {
    return { ok: false, reason: 'missing_content_length' }
  }
  const length = Number(raw)
  if (!Number.isFinite(length) || length < 0) return { ok: false, reason: 'bad_content_length' }
  return { ok: true, kind: 'buffered', length }
}

function isEventStream(headers) {
  const type = String(headerValue(headers, 'content-type') ?? '').toLowerCase()
  return type.startsWith('text/event-stream')
}

/** 头既可能是对象也可能是有序数组（保序写回时用数组）。 */
export function headerValue(headers, name) {
  const target = name.toLowerCase()
  if (Array.isArray(headers)) {
    for (let index = 0; index + 1 < headers.length; index += 2) {
      if (String(headers[index]).toLowerCase() === target) return headers[index + 1]
    }
    return null
  }
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() === target) return value
  }
  return null
}

/**
 * 头列表 → 保序的 [k, v, k, v, …] 扁平数组。
 *
 * 两种线上形态都要认：`[[k, v], …]`（Python 的 `list(headers.items())` 直出）
 * 与已经拍平的 `[k, v, k, v]`。混用会让 `headerValue` 把整对当键名比较，永远查不到。
 */
export function headerPairs(headers) {
  if (Array.isArray(headers)) {
    if (headers.length === 0) return []
    if (Array.isArray(headers[0])) {
      const flat = []
      for (const pair of headers) {
        if (!Array.isArray(pair) || pair.length < 2) continue
        flat.push(String(pair[0]), String(pair[1]))
      }
      return flat
    }
    return headers.map((item) => String(item))
  }
  const pairs = []
  for (const [key, value] of Object.entries(headers ?? {})) pairs.push(key, value)
  return pairs
}

/**
 * 分片原始字节 → base64 字符串。
 *
 * 用 `Buffer.toString('base64')` 而不是手写循环：Node 的实现对 256KB 输入是 C++ 级，
 * 而 agent 侧用 `binascii.a2b_base64`，两侧都是标准 alphabet，不需要 URL-safe 变体。
 */
export function encodeChunk(buffer) {
  return Buffer.from(buffer).toString('base64')
}

export function decodeChunk(text) {
  return Buffer.from(String(text ?? ''), 'base64')
}

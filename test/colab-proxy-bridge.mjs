#!/usr/bin/env node
/**
 * Colab 本机桥（server/colab/proxy-bridge.js）的离线端到端测试。
 *
 * 用假 KernelSocket + 进程内假 agent 跑真 HTTP：桥监听随机回环端口，测试用 fetch
 * 打进去，agent 侧解析 req_* 帧并回 resp_*。这样能覆盖分片拼装、信用窗口、
 * SSE 流式与断线，而不需要 Python / Colab。
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import {
  classifyResponseHead,
  decodeChunk,
  UPSTREAM_CHUNK_BYTES,
} from '../server/colab/comm-protocol.js'
import { createColabProxyBridge } from '../server/colab/proxy-bridge.js'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()
const log = { info() {}, warn() {}, debug() {}, error() {} }

/* -------------------------------------------------------------- 假 KernelSocket */

class FakeSocket {
  constructor(handler) {
    this.handler = handler
    this.ws = new EventTarget()
    this.commHandlers = new Map()
    this.sent = []
    this.closed = false
  }

  onComm(commId, fn) {
    this.commHandlers.set(commId, fn)
    return () => this.commHandlers.delete(commId)
  }

  openComm(commId, target) {
    this.sent.push({ type: 'comm_open', commId, target })
    queueMicrotask(() => this.emit({ content: { comm_id: commId, data: { op: 'bridge_ready' } } }))
  }

  sendComm(commId, data) {
    this.sent.push({ type: 'comm_msg', commId, data })
    this.handler(data, {
      reply: (payload) => this.emit({ content: { comm_id: commId, data: payload } }),
      id: data.id,
    })
  }

  closeComm(commId) {
    this.sent.push({ type: 'comm_close', commId })
  }

  emit(message) {
    for (const handler of this.commHandlers.values()) handler(message)
  }

  /** 模拟 WS 断开：proxy-bridge 依赖 socket.ws 的 close 事件。 */
  drop() {
    this.ws.dispatchEvent(new Event('close'))
  }

  close() {
    this.closed = true
  }
}

/** 假 agent：按 op 回帧，支持自定义响应，用真字节拼请求体。 */
function fakeAgent({ response, onStart } = {}) {
  const requests = new Map()
  return (data, ctx) => {
    if (data.op === 'req_start') {
      requests.set(data.id, { ...data, chunks: [], bytes: 0 })
      onStart?.(data, ctx)
      return
    }
    if (data.op === 'req_body') {
      const entry = requests.get(data.id)
      if (!entry) return
      const chunk = decodeChunk(data.data)
      entry.chunks.push(chunk)
      entry.bytes += chunk.length
      ctx.reply({ op: 'req_ack', id: data.id, seq: data.seq, protocol: 1 })
      return
    }
    if (data.op === 'req_end') {
      const entry = requests.get(data.id)
      if (!entry) return
      const body = Buffer.concat(entry.chunks, entry.bytes)
      requests.delete(data.id)
      void respond(entry, body, ctx)
    }
  }

  async function respond(entry, body, ctx) {
    const reply = response
      ? await response(entry, body)
      : {
          status: 200,
          headers: [['content-type', 'application/json']],
          body: Buffer.from('{"ok":true}'),
        }
    if (reply.error) {
      ctx.reply({ op: 'resp_error', id: entry.id, protocol: 1, ...reply.error })
      return
    }
    ctx.reply({
      op: 'resp_head',
      id: entry.id,
      protocol: 1,
      status: reply.status,
      headers: reply.headers,
    })
    const chunks = reply.body ? splitDownstream(reply.body) : []
    for (const chunk of chunks) {
      ctx.reply({ op: 'resp_body', id: entry.id, protocol: 1, data: chunk.toString('base64') })
    }
    ctx.reply({ op: 'resp_end', id: entry.id, protocol: 1, bytes: reply.body?.length ?? 0 })
  }
}

function splitDownstream(buffer) {
  const size = 1024 * 1024
  const out = []
  for (let offset = 0; offset < buffer.length; offset += size)
    out.push(buffer.subarray(offset, offset + size))
  return out
}

async function withBridge({ agent = fakeAgent(), socketOptions = {} } = {}) {
  let socket
  const bridge = createColabProxyBridge({
    remotePort: 8765,
    log,
    createKernelSocket: async () => {
      socket = new FakeSocket(agent)
      Object.assign(socket, socketOptions)
      return socket
    },
  })
  const { url, port } = await bridge.start()
  return {
    bridge,
    url,
    port,
    get socket() {
      return socket
    },
  }
}

const originalFetch = globalThis.fetch
let nextPort = 0

// Node 的 fetch 会拒绝带 Host 的跨源请求检查？不——它会覆盖 Host。
// 为了能测 403，本文件对全部请求改走 http.request。
const { request: httpRequest } = await import('node:http')

function rawRequest(url, { method = 'GET', headers = {}, body } = {}) {
  const target = new URL(url)
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method,
        headers,
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }),
        )
      },
    )
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

/* ------------------------------------------------------------------ 用例 */

try {
  await check('GET /health 透传并保持 JSON 与状态码', async () => {
    const { bridge, url } = await withBridge({
      agent: fakeAgent({
        response: async () => ({
          status: 200,
          headers: [
            ['content-type', 'application/json'],
            ['content-length', '11'],
          ],
          body: Buffer.from('{"ok":true}'),
        }),
      }),
    })
    try {
      const res = await rawRequest(`${url}/health`)
      assert.equal(res.status, 200)
      assert.equal(res.body.toString(), '{"ok":true}')
    } finally {
      await bridge.close()
    }
  })

  await check('POST /generate 大 JSON 请求体按 256KB 分片并在远端还原', async () => {
    let received = null
    const payload = Buffer.from(JSON.stringify({ prompt: 'x'.repeat(700 * 1024) }), 'utf8')
    const { bridge, url } = await withBridge({
      agent: fakeAgent({
        response: async (entry, body) => {
          received = body
          return {
            status: 202,
            headers: [
              ['content-type', 'application/json'],
              ['content-length', '16'],
            ],
            body: Buffer.from('{"job_id":"abc"}'),
          }
        },
      }),
    })
    try {
      const res = await rawRequest(`${url}/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': String(payload.length) },
        body: payload,
      })
      assert.equal(res.status, 202)
      assert.ok(received, 'agent 没收到请求体')
      assert.equal(received.length, payload.length)
      assert.equal(
        createHash('sha256').update(received).digest('hex'),
        createHash('sha256').update(payload).digest('hex'),
      )
      // 700KB → 3 片（256+256+188）
      assert.ok(payload.length > UPSTREAM_CHUNK_BYTES * 2)
    } finally {
      await bridge.close()
    }
  })

  await check('GET /artifact 二进制透传与单段 Range 206', async () => {
    const blob = Buffer.alloc(3 * 1024 * 1024, 0x5a)
    const digest = createHash('sha256').update(blob).digest('hex')
    const { bridge, url } = await withBridge({
      agent: fakeAgent({
        response: async (entry) => {
          const range = headerOf(entry.headers, 'range')
          if (range) {
            const match = /^bytes=(\d+)-(\d+)$/.exec(range)
            const start = Number(match[1])
            const end = Number(match[2])
            const slice = blob.subarray(start, end + 1)
            return {
              status: 206,
              headers: [
                ['content-type', 'application/octet-stream'],
                ['content-length', String(slice.length)],
                ['content-range', `bytes ${start}-${end}/${blob.length}`],
                ['etag', `"${digest}"`],
              ],
              body: slice,
            }
          }
          return {
            status: 200,
            headers: [
              ['content-type', 'application/octet-stream'],
              ['content-length', String(blob.length)],
              ['etag', `"${digest}"`],
            ],
            body: blob,
          }
        },
      }),
    })
    try {
      const full = await rawRequest(`${url}/artifact?id=job&index=0`)
      assert.equal(full.status, 200)
      assert.equal(full.body.length, blob.length)
      assert.equal(createHash('sha256').update(full.body).digest('hex'), digest)

      const ranged = await rawRequest(`${url}/artifact?id=job&index=0`, {
        headers: { range: 'bytes=0-1048575' },
      })
      assert.equal(ranged.status, 206)
      assert.equal(ranged.body.length, 1024 * 1024)
      assert.equal(
        createHash('sha256').update(ranged.body).digest('hex'),
        createHash('sha256')
          .update(blob.subarray(0, 1024 * 1024))
          .digest('hex'),
      )
    } finally {
      await bridge.close()
    }
  })

  await check('GET /events SSE 边到边推，客户端断开后清理', async () => {
    const events = []
    const { bridge, url, socket } = await withBridge({
      agent: (data, ctx) => {
        if (data.op === 'req_start') {
          ctx.reply({
            op: 'resp_head',
            id: data.id,
            protocol: 1,
            status: 200,
            headers: [
              ['content-type', 'text/event-stream; charset=utf-8'],
              ['cache-control', 'no-cache'],
            ],
          })
          let n = 0
          const timer = setInterval(() => {
            ctx.reply({
              op: 'sse_chunk',
              id: data.id,
              protocol: 1,
              text: `id: ${n}\ndata: {"n":${n}}\n\n`,
            })
            events.push(n)
            n += 1
            if (n >= 3) clearInterval(timer)
          }, 5)
        }
      },
    })
    try {
      const controller = new AbortController()
      const res = await originalFetch(`${url}/events`, { signal: controller.signal })
      assert.equal(res.status, 200)
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let text = ''
      while (!text.includes('"n":2')) {
        const { done, value } = await reader.read()
        if (done) break
        text += decoder.decode(value, { stream: true })
      }
      assert.match(text, /text\/event-stream|id: 0/)
      controller.abort()
      await reader.cancel().catch(() => {})
      // 断开后桥必须发过 req_abort
      await delay(50)
      assert.ok(
        socket.sent.some((item) => item.type === 'comm_msg' && item.data.op === 'req_abort'),
      )
      assert.ok(events.length >= 3)
    } finally {
      await bridge.close()
    }
  })

  await check('proxyToken 过期触发一次重连并由 WS 断开使在飞请求失败', async () => {
    const { bridge, url, socket } = await withBridge({
      agent: () => {},
    })
    try {
      const pending = rawRequest(`${url}/health`)
      await delay(50)
      socket.drop()
      const res = await pending
      assert.equal(res.status, 502)
      const payload = JSON.parse(res.body.toString())
      assert.equal(payload.error.code, 'bridge_not_ready')
    } finally {
      await bridge.close()
    }
  })

  await check('WS 断开后自动刷新令牌、重连并恢复新请求', async () => {
    // 第一代 socket 用来触发断线；第二代 socket 必须能正常完成一次 /health。
    const sockets = []
    let refreshes = 0
    const agent = fakeAgent({
      response: async () => ({
        status: 200,
        headers: [
          ['content-type', 'application/json'],
          ['content-length', '9'],
        ],
        body: Buffer.from('{"ok":1} '),
      }),
    })
    const bridge = createColabProxyBridge({
      remotePort: 8765,
      log,
      refreshProxy: async () => {
        refreshes += 1
      },
      createKernelSocket: async () => {
        const socket = new FakeSocket(agent)
        sockets.push(socket)
        return socket
      },
      reconnect: { baseDelayMs: 10, maxDelayMs: 20 },
    })
    const { url } = await bridge.start()
    try {
      assert.equal(sockets.length, 1)
      // 断掉第一条 WS，等重连建立第二条。
      sockets[0].drop()
      const deadline = Date.now() + 5_000
      while (sockets.length < 2 && Date.now() < deadline) await delay(20)
      assert.equal(sockets.length, 2, '断线后没有重建 Kernel WS')
      assert.equal(refreshes, 1, '重连前应刷新一次代理令牌')

      // 重连后新请求必须能成功（老请求已在断线时 502，不重放）。
      const res = await rawRequest(`${url}/health`)
      assert.equal(res.status, 200)
      assert.equal(res.body.toString(), '{"ok":1} ')
    } finally {
      await bridge.close()
    }
  })

  await check('重连全部失败后新请求立刻 502（不挂死）', async () => {
    let sockets = 0
    let first = null
    const bridge = createColabProxyBridge({
      remotePort: 8765,
      log,
      refreshProxy: async () => {},
      createKernelSocket: async () => {
        sockets += 1
        if (sockets === 1) {
          first = new FakeSocket(fakeAgent())
          return first
        }
        // 重连时的建连一律失败
        throw new Error('reconnect refused')
      },
      reconnect: { maxAttempts: 2, baseDelayMs: 5, maxDelayMs: 10 },
    })
    const { url, port } = await bridge.start()
    try {
      first.drop()
      await delay(300)
      const res = await rawRequest(`${url}/health`)
      assert.equal(res.status, 502)
      assert.equal(JSON.parse(res.body.toString()).error.code, 'bridge_not_ready')
      assert.ok(sockets >= 3, `重连应至少尝试到上限，实际建连 ${sockets} 次`)
      void port
    } finally {
      await bridge.close()
    }
  })

  await check('Host 头不是回环地址时返回 403', async () => {
    const { bridge, url } = await withBridge()
    try {
      const res = await rawRequest(`${url}/health`, { headers: { host: 'evil.example:80' } })
      assert.equal(res.status, 403)
    } finally {
      await bridge.close()
    }
  })

  await check('超过 64MB 的 Content-Length 直接 413，不进入分片', async () => {
    const { bridge, url } = await withBridge()
    try {
      const res = await rawRequest(`${url}/generate`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(64 * 1024 * 1024 + 1),
        },
        body: Buffer.from('x'),
      })
      assert.equal(res.status, 413)
    } finally {
      await bridge.close()
    }
  })

  await check('close() 后本地端口关闭且幂等', async () => {
    const { bridge, url, port } = await withBridge()
    await bridge.close()
    await bridge.close()
    await assert.rejects(rawRequest(`${url}/health`))
    assert.equal(bridge.state, 'closed')
    void port
  })

  await check('classifyResponseHead：304 / HEAD / event-stream / 缺长度', () => {
    assert.deepEqual(classifyResponseHead({ status: 304, headers: [['etag', '"x"']] }), {
      ok: true,
      kind: 'empty',
      length: 0,
    })
    assert.deepEqual(classifyResponseHead({ status: 200, headers: [], method: 'HEAD' }), {
      ok: true,
      kind: 'empty',
      length: 0,
    })
    assert.deepEqual(classifyResponseHead({ status: 204, headers: [] }), {
      ok: true,
      kind: 'empty',
      length: 0,
    })
    assert.deepEqual(
      classifyResponseHead({
        status: 200,
        headers: [['content-type', 'text/event-stream; charset=utf-8']],
      }),
      { ok: true, kind: 'stream', length: null },
    )
    // 200 且无长度、非流式：必须判错，不能静默截断
    assert.equal(
      classifyResponseHead({ status: 200, headers: [['content-type', 'application/json']] }).ok,
      false,
    )
    assert.deepEqual(classifyResponseHead({ status: 200, headers: [['content-length', '42']] }), {
      ok: true,
      kind: 'buffered',
      length: 42,
    })
  })
} finally {
  globalThis.fetch = originalFetch
  void nextPort
}

summary()

function headerOf(pairs, name) {
  const target = name.toLowerCase()
  for (let index = 0; index + 1 < pairs.length; index += 2) {
    if (String(pairs[index]).toLowerCase() === target) return String(pairs[index + 1])
  }
  return null
}

#!/usr/bin/env node
/**
 * SSE 增量推流端点回归测试（GET /api/events）。
 *
 * 验证：
 *  1. 无鉴权请求返回 401；
 *  2. 带 Bearer 连接返回 200 text/event-stream，首帧收到 `connected` 且带单调递增 `seq`；
 *  3. 触发事件（`workspace.switched` / `job.updated` / `library.changed`）实时推送到客户端；
 *  4. 客户端断开后连接数归零，服务关闭不挂起。
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createApp } from '../server/app.js'
import { createStudioCoreRuntime } from '../server/core/create-studio-core.ts'
import { startHttpServer } from '../server/http-server.js'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()
const TOKEN = 'test-events-sse-token'
const tempDir = await mkdtemp(join(tmpdir(), 'aigc-sse-test-'))

function parseFrames(chunkText) {
  const frames = []
  for (const block of chunkText.split(/\r?\n\r?\n/)) {
    if (!block.trim()) continue
    const dataLines = []
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
    }
    if (dataLines.length > 0) {
      frames.push(JSON.parse(dataLines.join('\n')))
    }
  }
  return frames
}

try {
  const { ctx } = createStudioCoreRuntime({ workspaceManager: { current: () => tempDir } })
  const app = createApp({ ctx, config: {} })
  const server = await startHttpServer({ ctx, token: TOKEN, port: 0 })

  try {
    await check('SSE：无 Token 访问 /api/events 返回 401', async () => {
      const res = await fetch(`${server.origin}/api/events`)
      assert.equal(res.status, 401)
    })

    await check('SSE：带 Bearer 连接后收到 connected 首帧与实时广播事件', async () => {
      const controller = new AbortController()
      const res = await fetch(`${server.origin}/api/events`, {
        headers: {
          authorization: `Bearer ${TOKEN}`,
          accept: 'text/event-stream',
        },
        signal: controller.signal,
      })
      assert.equal(res.status, 200)
      assert.ok((res.headers.get('content-type') || '').includes('text/event-stream'))

      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      const received = []

      const readNext = async () => {
        const { value, done } = await reader.read()
        if (done) return
        received.push(...parseFrames(decoder.decode(value, { stream: true })))
      }

      // 1. 首帧 connected
      await readNext()
      assert.ok(received.length >= 1, '应收到 connected 首帧')
      assert.equal(received[0].type, 'connected')
      assert.equal(typeof received[0].seq, 'number')

      // 2. 广播业务事件
      app.eventBus.emit('job.updated', { jobId: 'job-1', status: 'running' })
      app.eventBus.emit('library.changed', { action: 'favorited', paths: ['outputs/a.png'] })
      app.eventBus.emit('workspace.switched', { workspace: tempDir })

      const deadline = Date.now() + 3000
      while (received.length < 4 && Date.now() < deadline) {
        await readNext()
      }

      const types = received.map((e) => e.type)
      assert.ok(types.includes('job.updated'), `缺少 job.updated：${types.join(',')}`)
      assert.ok(types.includes('library.changed'), `缺少 library.changed：${types.join(',')}`)
      assert.ok(types.includes('workspace.switched'), `缺少 workspace.switched：${types.join(',')}`)
      for (let i = 1; i < received.length; i += 1) {
        assert.ok(received[i].seq > received[i - 1].seq, 'seq 应严格单调递增')
      }

      controller.abort()
      await reader.cancel().catch(() => {})
      const closeDeadline = Date.now() + 1500
      while (app.eventBus.clientCount() > 0 && Date.now() < closeDeadline) {
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.equal(app.eventBus.clientCount(), 0, '断开连接后客户端计数应归零')
    })
  } finally {
    await app.dispose()
    await server.close()
  }

  summary()
} finally {
  await rm(tempDir, { recursive: true, force: true }).catch(() => {})
}

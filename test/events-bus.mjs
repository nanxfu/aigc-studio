#!/usr/bin/env node
/**
 * 进程内 SSE 事件总线测试（server/events-bus.js）。
 *
 * 覆盖：
 *  1. 订阅握手帧（connected）与按序递增的 seq / event / data 信封；
 *  2. job.progress 高频合并（同 jobId 在合并窗口内只发最新一帧）；
 *  3. 终态事件（job.completed / job.failed / job.updated）取消尚未刷出的 progress 定时器，避免完成之后又收到旧进度；
 *  4. 背压控制：write 返回 false 时丢弃可丢弃事件（job.progress / heartbeat），但绝不丢弃关键终态事件，drain 后恢复；
 *  5. closeAll() 关闭所有活跃连接、清理定时器，且关闭后 subscribe 返回 503。
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { createEventBus } from '../server/events-bus.js'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()

function createMockRes({ backpressure = false } = {}) {
  const res = new EventEmitter()
  res.writableEnded = false
  res.destroyed = false
  res.statusCode = null
  res.headers = null
  res.chunks = []
  res.endedBody = ''
  res.backpressure = backpressure
  res.writeHead = (status, headers) => {
    res.statusCode = status
    res.headers = headers
  }
  res.flushHeaders = () => {}
  res.write = (chunk) => {
    res.chunks.push(String(chunk))
    return !res.backpressure
  }
  res.end = (body = '') => {
    res.endedBody += String(body)
    res.writableEnded = true
  }
  return res
}

function createMockReq() {
  return new EventEmitter()
}

function parseFrames(chunks) {
  return chunks
    .join('')
    .trim()
    .split('\n\n')
    .filter(Boolean)
    .map((block) => {
      const lines = block.split('\n')
      const id = Number(lines.find((l) => l.startsWith('id: '))?.slice(4))
      const event = lines.find((l) => l.startsWith('event: '))?.slice(7)
      const dataRaw = lines.find((l) => l.startsWith('data: '))?.slice(6)
      return { id, event, data: JSON.parse(dataRaw) }
    })
}

async function main() {
  await check('订阅握手与 seq 单调递增，监听器异常不影响广播', () => {
    const bus = createEventBus({ heartbeatMs: 0, progressCoalesceMs: 0 })
    const req = createMockReq()
    const res = createMockRes()

    bus.on(() => {
      throw new Error('listener failure must be isolated')
    })
    const seen = []
    const unsub = bus.on((env) => seen.push(env.type))

    bus.subscribe(req, res, { workspace: 'ws-1' })
    assert.equal(res.statusCode, 200)
    assert.equal(res.headers['content-type'], 'text/event-stream; charset=utf-8')
    assert.equal(bus.clientCount(), 1)

    const env = bus.emit('job.queued', { jobId: 'j_1' })
    assert.equal(env.type, 'job.queued')
    assert.equal(seen[0], 'job.queued')

    unsub()
    bus.emit('job.updated', { jobId: 'j_1' })
    assert.equal(seen.length, 1, '取消订阅后不应再收到事件')

    const frames = parseFrames(res.chunks)
    assert.equal(frames.length, 3)
    assert.equal(frames[0].event, 'connected')
    assert.deepEqual(frames[0].data.payload, { workspace: 'ws-1' })
    assert.equal(frames[1].event, 'job.queued')
    assert.ok(frames[1].id > frames[0].id)

    req.emit('close')
    assert.equal(bus.clientCount(), 0)
    bus.closeAll()
  })

  await check('job.progress 在合并窗口内只发最新进度，且被终态事件抢占取消', async () => {
    const bus = createEventBus({ heartbeatMs: 0, progressCoalesceMs: 40 })
    const req = createMockReq()
    const res = createMockRes()
    bus.subscribe(req, res)

    bus.emit('job.progress', { jobId: 'j_a', progress: 0.2 })
    bus.emit('job.progress', { jobId: 'j_a', progress: 0.75 })
    await new Promise((r) => setTimeout(r, 70))

    let frames = parseFrames(res.chunks).filter((f) => f.event === 'job.progress')
    assert.equal(frames.length, 1)
    assert.equal(frames[0].data.payload.progress, 0.75)

    // 发送 progress 后紧接着发送 job.completed：挂起的 progress 必须被取消
    res.chunks.length = 0
    bus.emit('job.progress', { jobId: 'j_b', progress: 0.5 })
    bus.emit('job.completed', { jobId: 'j_b' })
    await new Promise((r) => setTimeout(r, 70))

    frames = parseFrames(res.chunks)
    assert.deepEqual(
      frames.map((f) => f.event),
      ['job.completed'],
      '终态事件发出后不应再延迟冒出旧的 job.progress',
    )
    bus.closeAll()
  })

  await check('背压期间丢弃可丢弃事件，但保留终态事件并在 drain 后恢复', () => {
    const bus = createEventBus({ heartbeatMs: 0, progressCoalesceMs: 0 })
    const req = createMockReq()
    const res = createMockRes({ backpressure: true })
    bus.subscribe(req, res)
    // connected 帧触发了首次 write 返回 false，此时进入背压状态
    res.chunks.length = 0

    bus.emit('job.progress', { jobId: 'j_bp', progress: 0.3 })
    assert.equal(res.chunks.length, 0, '背压期间应丢弃 droppable 的 job.progress')

    bus.emit('job.failed', { jobId: 'j_bp', message: 'oom' })
    assert.equal(res.chunks.length, 1, '背压期间也不能丢弃终态事件 job.failed')

    res.backpressure = false
    res.emit('drain')
    bus.emit('job.progress', { jobId: 'j_bp2', progress: 0.6 })
    assert.equal(res.chunks.length, 2, 'drain 后应恢复接收 progress 事件')
    bus.closeAll()
  })

  await check('closeAll() 清理连接并使后续 subscribe 返回 503', () => {
    const bus = createEventBus({ heartbeatMs: 50, progressCoalesceMs: 20 })
    const req1 = createMockReq()
    const res1 = createMockRes()
    bus.subscribe(req1, res1)
    bus.emit('job.progress', { jobId: 'j_pending', progress: 0.1 })

    bus.closeAll()
    assert.equal(res1.writableEnded, true)
    assert.equal(bus.clientCount(), 0)
    assert.equal(bus.emit('job.queued', { jobId: 'j_after' }), null)

    const req2 = createMockReq()
    const res2 = createMockRes()
    bus.subscribe(req2, res2)
    assert.equal(res2.statusCode, 503)
    assert.equal(res2.writableEnded, true)
  })

  summary()
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})

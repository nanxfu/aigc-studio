/**
 * 性能埋点接线回归：真实走 JobQueue 的调度路径，确认成功 / 失败 / 取消
 * 都会把脱敏分段耗时写进本地账本（而不是只测 createTraceLedger 本身）。
 *
 * 运行：node test/traces-wiring.mjs
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { JobQueue } from '../server/jobs/queue.js'
import { applyRemoteMetrics, traceMetricsOf } from '../server/jobs/progress.js'
import { createTraceLedger } from '../server/traces.js'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()
const silentLog = { debug() {}, info() {}, warn() {}, error() {} }
const tempDirs = []

async function makeDir() {
  const dir = await mkdtemp(join(tmpdir(), 'aigc-traces-wiring-'))
  tempDirs.push(dir)
  return dir
}

function readySession(provider = 'kaggle') {
  return {
    snapshot: () => ({ state: 'ready', provider }),
    isReady: true,
    connection: () => ({ endpoint: 'http://127.0.0.1:1', token: 'test' }),
    start: async () => { throw new Error('Unexpected session start') },
  }
}

function makeQueue(root, { onTrace, telemetry = null }) {
  return new JobQueue({
    ctx: { get: () => ({ defaultDirectory: root }) },
    session: readySession(),
    defaultPreset: 'sdxl-lightning',
    options: {
      retryDelaysMs: [5, 5],
      onTrace,
      onJobTelemetry: telemetry ? (event, props) => telemetry.push({ event, ...props }) : undefined,
    },
  })
}

function submit(queue, prompt, extra = {}) {
  const result = queue.submit({ prompt, ...extra })
  assert.ok(result.ok, result.message)
  return result.job
}

const waitFor = async (ledger, predicate, label) => {
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    await ledger.flush()
    const { summary: data } = await ledger.querySummary({ range: 'all' })
    if (predicate(data)) return data
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail(label)
}

try {
  await check('成功任务写入 run 记录：分段耗时、冷启标识与脱敏字段齐全', async () => {
    const root = await makeDir()
    const ledger = createTraceLedger({ root, log: silentLog })
    const telemetry = []
    const queue = makeQueue(root, {
      onTrace: (event) => {
        if (event.type === 'session') void ledger.recordSession(event)
        else void ledger.recordRun(event)
      },
      telemetry,
    })
    queue.runJob = async (job) => {
      job.status = 'running'
      job.createdAt = new Date(Date.now() - 12000).toISOString()
      job.startedAt = new Date(Date.now() - 9000).toISOString()
      job.loadSeconds = 4.5
      job.peakVramMb = 9123
      job.transferMs = 100
      job.pollOverheadMs = 200
      await queue.persistResult(job, [{ seconds: 2.5, width: 1024, height: 1024, seed: 1 }], {
        startedAt: Date.now() - 9000,
        modelId: 'sdxl-lightning',
      })
    }
    const job = submit(queue, 'wiring success', { count: 1 })
    const final = await queue.waitFor(job.id, 2)
    assert.equal(final.status, 'done')
    const data = await waitFor(ledger, (view) => view.kpis.runs >= 1, '成功后应写入 run 记录')
    const record = (await ledger.queryRuns({ range: 'all', type: 'run' })).items[0]
    assert.equal(record.provider, 'kaggle')
    assert.equal(record.presetId, 'sdxl-lightning')
    assert.equal(record.status, 'done')
    assert.equal(record.loadMs, 4500)
    assert.equal(record.inferMs, 2500)
    assert.equal(record.coldStart, true)
    assert.equal(record.peakVramMb, 9123)
    assert.ok(record.totalMs >= record.loadMs)
    assert.ok(record.queueWaitMs >= 0)
    // 隐私：记录里绝不出现提示词
    assert.equal(JSON.stringify(record).includes('wiring success'), false)
    assert.equal(data.kpis.p50ColdMs > 0, true)
    // 云端遥测同步带上分段字段
    const doneEvent = telemetry.find((item) => item.event === 'generate_done')
    assert.ok(doneEvent)
    assert.equal(doneEvent.loadMs, 4500)
    assert.equal(doneEvent.inferMs, 2500)
    assert.equal(doneEvent.transferMs, record.transferMs)
    assert.equal(doneEvent.pollOverheadMs, record.pollOverheadMs)
    assert.ok(record.persistMs >= 0)
    queue.dispose()
  })

  await check('最终失败只写一条 failed 记录；等待会话失败也按 run 记账', async () => {
    const root = await makeDir()
    const ledger = createTraceLedger({ root, log: silentLog })
    const telemetry = []
    const queue = makeQueue(root, {
      onTrace: (event) => void ledger.recordRun(event),
      telemetry,
    })
    queue.runJob = async () => {
      throw Object.assign(new Error('显存不足'), { code: 'oom' })
    }
    const job = submit(queue, 'wiring fail', { count: 1 })
    const final = await queue.waitFor(job.id, 2)
    assert.equal(final.status, 'failed')
    await ledger.flush()
    const page = await ledger.queryRuns({ range: 'all', type: 'run' })
    assert.equal(page.total, 1, '最终失败恰好一条记录（瞬态重试不重复记）')
    assert.equal(page.items[0].status, 'failed')
    assert.equal(page.items[0].errorCode, 'oom')
    assert.equal(telemetry.filter((item) => item.event === 'generate_fail').length, 1)
    queue.dispose()
  })

  await check('排队中的任务被取消会写 canceled 记录', async () => {
    const root = await makeDir()
    const ledger = createTraceLedger({ root, log: silentLog })
    const queue = makeQueue(root, { onTrace: (event) => void ledger.recordRun(event) })
    queue.control({ action: 'pause' })
    const job = submit(queue, 'wiring cancel', { count: 1 })
    const result = queue.cancel(job.id)
    assert.equal(result.ok, true)
    await ledger.flush()
    const page = await ledger.queryRuns({ range: 'all', type: 'run' })
    assert.equal(page.total, 1)
    assert.equal(page.items[0].status, 'canceled')
    queue.dispose()
  })

  await check('Worker 单列下载耗时 / 显存峰值时，分段指标把下载与加载拆开', async () => {
    const job = { createdAt: new Date(Date.now() - 20000).toISOString(), startedAt: new Date(Date.now() - 19000).toISOString() }
    applyRemoteMetrics(job, {
      load_seconds: 20.6,
      download_seconds: 18.4,
      peak_vram_mb: 15000,
    })
    assert.equal(job.loadSeconds, 2.2)
    assert.equal(job.downloadSeconds, 18.4)
    assert.equal(job.peakVramMb, 15000)
    const metrics = traceMetricsOf(job, [{ seconds: 1.1 }], { startedAt: Date.now() - 23000 })
    assert.equal(metrics.downloadMs, 18400)
    assert.equal(metrics.loadMs, 2200)
    assert.equal(metrics.peakVramMb, 15000)
    assert.equal(metrics.coldStart, true, '触发了下载也算冷启')
    // 缓存命中（下载 0、加载 0）不是冷启；非法值被忽略。
    const warm = { createdAt: new Date(Date.now() - 9000).toISOString(), startedAt: new Date(Date.now() - 8000).toISOString() }
    applyRemoteMetrics(warm, { load_seconds: 0, download_seconds: 0, peak_vram_mb: -5 })
    assert.equal(warm.peakVramMb, undefined)
    assert.equal(traceMetricsOf(warm, [{ seconds: 2 }], { startedAt: Date.now() - 8000 }).coldStart, false)
  })

  await check('视频结果携带 elapsed_seconds 与 report.loadSeconds 时能拆出 loadMs 与 inferMs', async () => {
    const startedAt = Date.now() - 120000
    const job = { createdAt: new Date(startedAt - 10000).toISOString(), startedAt: new Date(startedAt).toISOString() }
    applyRemoteMetrics(job, {
      results: [{ elapsed_seconds: 118.5, report: { loadSeconds: 28.5 } }],
    })
    assert.equal(job.loadSeconds, 28.5)
    const metrics = traceMetricsOf(job, [{ elapsed_seconds: 118.5 }], { startedAt })
    assert.equal(metrics.loadMs, 28500)
    assert.equal(metrics.coldStart, true)
    assert.ok(metrics.inferMs > 80000 && metrics.inferMs <= metrics.execMs - metrics.loadMs, `inferMs=${metrics.inferMs}`)
  })
} finally {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})))
}

summary()

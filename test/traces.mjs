#!/usr/bin/env node
/**
 * 本地性能账本 server/traces.js 离线回归（真实临时目录，无网络）。
 *
 * 覆盖：NDJSON 落盘、隐私白名单、归一/夹取、百分位、KPI 聚合、range 过滤、
 * 分页/类型/状态过滤、导出、清空、归档读取与损坏行容错。
 *
 * 运行：node test/traces.mjs
 */

import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createTraceLedger, normalizeTraceRecord, percentile } from '../server/traces.js'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()
const silentLog = { debug() {}, info() {}, warn() {}, error() {} }
const tempDirs = []
const DAY = 24 * 60 * 60 * 1000

async function makeDir(prefix = 'aigc-traces-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function parseLines(text) {
  return text.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line))
}

try {
  await check('recordSession / recordRun 追加 v:1 NDJSON 到 <root>/traces/runs.jsonl', async () => {
    const root = await makeDir()
    const ledger = createTraceLedger({ root, log: silentLog })
    assert.equal(ledger.dir, join(root, 'traces'))
    assert.equal(ledger.file, join(root, 'traces', 'runs.jsonl'))

    await ledger.recordSession({ provider: 'kaggle', device: 'cuda:0', provisionMs: 42000, status: 'done' })
    await ledger.recordRun({
      provider: 'kaggle',
      presetId: 'z-image-turbo',
      status: 'done',
      totalMs: 1234.5678,
      coldStart: true,
    })
    await ledger.flush()

    const text = await readFile(join(root, 'traces', 'runs.jsonl'), 'utf8')
    assert.ok(text.endsWith('\n'), 'NDJSON 每行以换行结尾')
    const lines = parseLines(text)
    assert.equal(lines.length, 2)
    assert.deepEqual(lines.map((line) => line.type), ['session', 'run'])
    for (const line of lines) {
      assert.equal(line.v, 1)
      assert.ok(Number.isFinite(line.ts))
      assert.equal(line.provider, 'kaggle')
    }
    assert.equal(lines[0].coldStart, true)
    assert.equal(lines[0].provisionMs, 42000)
    assert.equal(lines[1].totalMs, 1234.568)
    assert.equal(lines[1].coldStart, true)
  })

  await check('隐私：prompt / negativePrompt / apiKey / path / endpoint / workspace 不落盘', async () => {
    const root = await makeDir()
    const ledger = createTraceLedger({ root, log: silentLog })
    const secrets = {
      prompt: 'SECRET_PROMPT_a1b2c3d4',
      negativePrompt: 'SECRET_NEGATIVE_e5f6g7h8',
      apiKey: 'sk-SECRET_KEY_i9j0k1l2',
      path: 'C:/SECRET_PATH/m3n4o5p6.png',
      endpoint: 'https://SECRET_ENDPOINT.q7r8s9.example/api',
      workspace: 'SECRET_WORKSPACE_t0u1v2w3',
    }

    await ledger.recordRun({
      provider: 'kaggle',
      presetId: 'z-image-turbo',
      status: 'done',
      totalMs: 800,
      ...secrets,
      nested: { prompt: secrets.prompt, apiKey: secrets.apiKey },
      extra: secrets.path,
    })
    await ledger.recordSession({ provider: 'kaggle', status: 'done', provisionMs: 30000, ...secrets })
    await ledger.flush()

    const text = await readFile(ledger.file, 'utf8')
    for (const [key, value] of Object.entries(secrets)) {
      assert.equal(text.includes(value), false, `敏感字段 ${key} 的值出现在落盘内容中`)
    }
    assert.equal(text.toLowerCase().includes('secret'), false)

    const keys = new Set(parseLines(text).flatMap((line) => Object.keys(line)))
    for (const key of ['prompt', 'negativePrompt', 'apiKey', 'path', 'endpoint', 'workspace', 'nested', 'extra']) {
      assert.equal(keys.has(key), false, `非白名单字段 ${key} 出现在落盘记录中`)
    }
  })

  await check('normalizeTraceRecord：无 provider 丢弃，文本/数值夹取，session failed 保留', () => {
    assert.equal(normalizeTraceRecord('run', { totalMs: 100 }), null)
    assert.equal(normalizeTraceRecord('run', { provider: '   ' }), null)
    assert.equal(normalizeTraceRecord('run', null), null)
    assert.equal(normalizeTraceRecord('run', []), null)

    const record = normalizeTraceRecord(
      'run',
      {
        provider: 'ka\u0000ggle\u0007  ',
        presetId: 'x'.repeat(200),
        status: 'definitely-not-a-status',
        width: 1024.123456,
        totalMs: -5,
        steps: '30',
        peakVramMb: Number.POSITIVE_INFINITY,
        coldStart: 'yes',
        device: 'cuda:0',
        prompt: 'must be dropped',
      },
      1700000000000,
    )
    assert.equal(record.provider, 'kaggle')
    assert.equal(record.presetId.length, 64)
    assert.equal(record.status, 'done')
    assert.equal(record.width, 1024.123)
    assert.equal(Object.hasOwn(record, 'totalMs'), false)
    assert.equal(Object.hasOwn(record, 'steps'), false)
    assert.equal(Object.hasOwn(record, 'peakVramMb'), false)
    assert.equal(Object.hasOwn(record, 'prompt'), false)
    assert.equal(record.coldStart, false)
    assert.equal(record.ts, 1700000000000)
    assert.equal(record.v, 1)

    const failedSession = normalizeTraceRecord('session', { provider: 'kaggle', status: 'failed' })
    assert.equal(failedSession.status, 'failed')
    assert.equal(failedSession.coldStart, true)

    const canceledRun = normalizeTraceRecord('run', { provider: 'kaggle', status: 'canceled' })
    assert.equal(canceledRun.status, 'canceled')

    const defaultTs = normalizeTraceRecord('run', { provider: 'kaggle' })
    assert.ok(Number.isFinite(defaultTs.ts))
  })

  await check('percentile：p50 / p95 线性插值，空数组为 null', () => {
    assert.equal(percentile([1, 2, 3, 4], 0.5), 2.5)
    assert.ok(Math.abs(percentile([1, 2, 3, 4], 0.95) - 3.85) <= 0.1)
    assert.equal(percentile([], 0.5), null)
    assert.equal(percentile([7], 0.95), 7)
    assert.equal(percentile([5, 1, 3], 0.5), 3)
  })

  await check('querySummary KPI / 分桶 / 错误分布 / 每日趋势', async () => {
    const root = await makeDir()
    const fixedNow = Date.UTC(2026, 5, 1, 4, 0, 0)
    const ledger = createTraceLedger({ root, log: silentLog, now: () => fixedNow })

    await ledger.recordRun({
      provider: 'kaggle', presetId: 'z-image-turbo', device: 'cuda:0',
      status: 'done', totalMs: 1000, loadMs: 5000, execMs: 900, peakVramMb: 8100, coldStart: true,
    })
    await ledger.recordRun({
      provider: 'kaggle', presetId: 'z-image-turbo', status: 'done', totalMs: 2000, loadMs: 0, coldStart: false,
    })
    await ledger.recordRun({
      provider: 'colab', presetId: 'flux-schnell', status: 'done', totalMs: 3000, loadMs: 0, coldStart: false,
    })
    await ledger.recordRun({ provider: 'kaggle', presetId: 'z-image-turbo', status: 'failed', errorCode: 'session_timeout' })
    await ledger.recordSession({ provider: 'kaggle', status: 'done', provisionMs: 60000 })
    await ledger.recordSession({ provider: 'colab', status: 'failed', provisionMs: 120000, errorCode: 'provision_timeout' })
    await ledger.flush()

    const { ok, summary: data } = await ledger.querySummary({ range: 'all' })
    assert.equal(ok, true)
    assert.equal(data.range, 'all')
    assert.equal(data.provider, null)
    assert.equal(data.presetId, null)
    assert.equal(data.totalRecords, 6)

    const kpis = data.kpis
    assert.equal(kpis.runs, 4)
    assert.equal(kpis.ok, 3)
    assert.equal(kpis.failed, 1)
    assert.equal(kpis.canceled, 0)
    assert.equal(kpis.successRate, 75)
    assert.equal(kpis.sessions, 2)
    assert.equal(kpis.sessionFailed, 1)
    assert.equal(kpis.sessionSuccessRate, 50)
    assert.equal(kpis.p50TotalMs, 2000)
    assert.ok(Math.abs(kpis.p95TotalMs - 2900) <= 0.1, `p95TotalMs=${kpis.p95TotalMs}`)
    assert.equal(kpis.p50ColdMs, 1000)
    assert.equal(kpis.p50WarmMs, 2500)
    assert.equal(kpis.coldRate, 33.3)
    assert.equal(kpis.medianProvisionMs, 60000)
    assert.equal(kpis.avgProvisionMs, 60000)
    assert.equal(kpis.p95ProvisionMs, 60000)
    assert.equal(kpis.peakVramMb, 8100)
    assert.equal(kpis.topProvider, 'kaggle')
    assert.equal(kpis.topPresetId, 'z-image-turbo')
    assert.equal(kpis.topPresetRuns, 3)

    assert.ok(data.byProvider.length > 0)
    const kaggle = data.byProvider.find((row) => row.provider === 'kaggle')
    assert.ok(kaggle, 'byProvider 缺少 kaggle')
    assert.equal(kaggle.runs, 3)
    assert.equal(kaggle.sessions, 1)
    assert.equal(kaggle.successRate, 66.7)
    const colab = data.byProvider.find((row) => row.provider === 'colab')
    assert.equal(colab.runs, 1)
    assert.equal(colab.sessions, 1)
    assert.equal(colab.sessionSuccessRate, 0)

    assert.ok(data.byModel.length > 0)
    assert.ok(data.byModel.some((row) => row.provider === 'kaggle' && row.presetId === 'z-image-turbo'))

    assert.ok(data.phaseBreakdown.length > 0)
    const kagglePhase = data.phaseBreakdown.find((row) => row.provider === 'kaggle')
    assert.equal(kagglePhase.count, 2)
    assert.equal(kagglePhase.totalMs, 1500)
    assert.equal(kagglePhase.loadMs, 2500)

    const timeout = data.errorDistribution.find((row) => row.errorCode === 'session_timeout')
    assert.ok(timeout, 'errorDistribution 缺少 session_timeout')
    assert.equal(timeout.type, 'run')
    assert.equal(timeout.count, 1)
    assert.deepEqual(timeout.providers, [{ provider: 'kaggle', count: 1 }])
    assert.ok(data.errorDistribution.some((row) => row.errorCode === 'provision_timeout' && row.type === 'session'))

    const dailyRuns = data.dailyTrend.reduce((sum, day) => sum + day.ok + day.fail + (day.canceled ?? 0), 0)
    const dailySessions = data.dailyTrend.reduce((sum, day) => sum + day.sessions, 0)
    assert.equal(dailyRuns, kpis.runs)
    assert.equal(dailySessions, kpis.sessions)
    assert.ok(data.dailyTrend.every((day) => /^\d{4}-\d{2}-\d{2}$/.test(day.day)))
  })

  await check('统计口径：失败/取消不污染耗时与分段构成，generation_failed 归一为 generate_failed', async () => {
    const root = await makeDir()
    const ledger = createTraceLedger({ root, log: silentLog })

    // 正常成功 2 条
    await ledger.recordRun({
      provider: 'local-gpu', presetId: 'p1', status: 'done',
      queueWaitMs: 1000, loadMs: 2000, inferMs: 7000, execMs: 9000, totalMs: 10000, coldStart: true,
    })
    await ledger.recordRun({
      provider: 'local-gpu', presetId: 'p1', status: 'done',
      queueWaitMs: 0, loadMs: 0, inferMs: 6000, execMs: 6000, totalMs: 6000, coldStart: false,
    })
    // 超长取消 & 失败（不应污染 P50 / P95 / phaseBreakdown）
    await ledger.recordRun({
      provider: 'local-gpu', presetId: 'p1', status: 'canceled', totalMs: 5_800_000, loadMs: 0, inferMs: 0,
    })
    await ledger.recordRun({
      provider: 'local-gpu', presetId: 'p1', status: 'failed', totalMs: 500, errorCode: 'generation_failed',
    })
    await ledger.recordRun({
      provider: 'local-gpu', presetId: 'p1', status: 'failed', totalMs: 600, errorCode: 'generate_failed',
    })
    // 0 次成功的 provider（不应出现在 phaseBreakdown）
    await ledger.recordRun({
      provider: 'salad', presetId: 'v1', status: 'failed', totalMs: 700_000, errorCode: 'worker_unreachable',
    })
    await ledger.recordRun({
      provider: 'kaggle', presetId: 'k1', status: 'canceled', totalMs: 137_000,
    })
    // 失败的 session 唤醒（不应拉低/拉高唤醒均值）
    await ledger.recordSession({ provider: 'vast', status: 'done', provisionMs: 100_000 })
    await ledger.recordSession({ provider: 'vast', status: 'failed', provisionMs: 1500, errorCode: 'gpu_unavailable' })
    await ledger.flush()

    const { summary: data } = await ledger.querySummary({ range: 'all' })
    assert.equal(data.kpis.p50TotalMs, 8000)
    assert.equal(data.kpis.p95TotalMs, 9800)
    assert.equal(data.kpis.avgProvisionMs, 100_000)
    assert.equal(data.kpis.medianProvisionMs, 100_000)
    assert.deepEqual(data.phaseBreakdown.map((row) => row.provider), ['local-gpu'])
    assert.equal(data.phaseBreakdown[0].count, 2)
    assert.equal(data.phaseBreakdown[0].totalMs, 8000)
    assert.equal(data.phaseBreakdown[0].inferMs, 6500)
    assert.equal(data.phaseBreakdown[0].queueWaitMs, 500)
    const genFail = data.errorDistribution.find((row) => row.errorCode === 'generate_failed')
    assert.equal(genFail?.count, 2, 'generation_failed 应归一并入 generate_failed')
    assert.equal(data.errorDistribution.some((row) => row.errorCode === 'generation_failed'), false)
  })

  await check('range 过滤：100 天前记录被 30d 排除、all 包含', async () => {
    const root = await makeDir()
    const dir = join(root, 'traces')
    await mkdir(dir, { recursive: true })
    const fixedNow = Date.UTC(2026, 5, 1, 12, 0, 0)
    const oldRecord = {
      v: 1, type: 'run', ts: fixedNow - 100 * DAY, provider: 'kaggle', status: 'done', totalMs: 500, coldStart: false,
    }
    await writeFile(join(dir, 'runs.jsonl'), `${JSON.stringify(oldRecord)}\n`, 'utf8')

    const ledger = createTraceLedger({ root, log: silentLog, now: () => fixedNow })
    await ledger.recordRun({ provider: 'kaggle', status: 'done', totalMs: 1500, coldStart: false })
    await ledger.flush()

    const all = await ledger.querySummary({ range: 'all' })
    assert.equal(all.summary.kpis.runs, 2)
    assert.equal(all.summary.totalRecords, 2)

    const recent = await ledger.querySummary({ range: '30d' })
    assert.equal(recent.summary.kpis.runs, 1)
    assert.equal(recent.summary.kpis.p50TotalMs, 1500)

    const ninety = await ledger.querySummary({ range: '90d' })
    assert.equal(ninety.summary.kpis.runs, 1)
  })

  await check('queryRuns：ts 倒序、分页、type / status 过滤', async () => {
    const root = await makeDir()
    let clock = Date.UTC(2026, 0, 1, 0, 0, 0)
    const ledger = createTraceLedger({ root, log: silentLog, now: () => (clock += 1000) })

    for (let index = 1; index <= 5; index += 1) {
      await ledger.recordRun({
        provider: 'kaggle',
        presetId: 'p',
        status: index === 3 ? 'failed' : 'done',
        totalMs: index * 100,
        errorCode: index === 3 ? 'remote_500' : undefined,
      })
    }
    await ledger.flush()

    const first = await ledger.queryRuns({ range: 'all', limit: 2, offset: 0 })
    assert.equal(first.ok, true)
    assert.equal(first.total, 5)
    assert.equal(first.items.length, 2)
    assert.equal(first.hasMore, true)
    assert.ok(first.items[0].ts >= first.items[1].ts)

    const tail = await ledger.queryRuns({ range: 'all', limit: 2, offset: 4 })
    assert.equal(tail.total, 5)
    assert.equal(tail.items.length, 1)
    assert.equal(tail.hasMore, false)

    const past = await ledger.queryRuns({ range: 'all', limit: 2, offset: 5 })
    assert.equal(past.items.length, 0)
    assert.equal(past.hasMore, false)

    const runsOnly = await ledger.queryRuns({ range: 'all', type: 'run', limit: 50 })
    assert.equal(runsOnly.total, 5)
    assert.ok(runsOnly.items.every((item) => item.type === 'run'))

    const sessionsOnly = await ledger.queryRuns({ range: 'all', type: 'session' })
    assert.equal(sessionsOnly.total, 0)
    assert.deepEqual(sessionsOnly.items, [])

    const failedOnly = await ledger.queryRuns({ range: 'all', status: 'failed' })
    assert.equal(failedOnly.total, 1)
    assert.equal(failedOnly.items[0].status, 'failed')
    assert.equal(failedOnly.items[0].errorCode, 'remote_500')

    await ledger.recordSession({ provider: 'kaggle', status: 'done', provisionMs: 30000 })
    await ledger.flush()
    const sessionsAfter = await ledger.queryRuns({ range: 'all', type: 'session' })
    assert.equal(sessionsAfter.total, 1)
    assert.equal(sessionsAfter.items[0].type, 'session')
    const allAfter = await ledger.queryRuns({ range: 'all', limit: 1 })
    assert.equal(allAfter.total, 6)
    assert.equal(allAfter.hasMore, true)
  })

  await check('exportTraces：JSONL 每行可解析，CSV 表头与行数对齐', async () => {
    const root = await makeDir()
    let clock = Date.UTC(2026, 2, 1, 0, 0, 0)
    const ledger = createTraceLedger({ root, log: silentLog, now: () => (clock += 1000) })
    await ledger.recordRun({ provider: 'kaggle', presetId: 'z-image-turbo', status: 'done', totalMs: 1100, coldStart: true })
    await ledger.recordRun({ provider: 'colab', presetId: 'flux', status: 'failed', errorCode: 'oom' })
    await ledger.recordSession({ provider: 'kaggle', status: 'done', provisionMs: 45000 })
    await ledger.flush()

    const json = await ledger.exportTraces({ format: 'json', range: 'all' })
    assert.equal(json.format, 'json')
    assert.ok(json.filename.endsWith('.jsonl'), json.filename)
    const jsonLines = parseLines(json.body)
    assert.equal(jsonLines.length, 3)
    assert.ok(jsonLines.every((line) => line.v === 1 && Number.isFinite(line.ts)))

    const csv = await ledger.exportTraces({ format: 'csv', range: 'all' })
    assert.equal(csv.format, 'csv')
    assert.ok(csv.filename.endsWith('.csv'), csv.filename)
    const csvLines = csv.body.split('\n').filter((line) => line !== '')
    const header = csvLines[0].split(',')
    assert.equal(header[0], 'ts')
    assert.equal(header[1], 'type')
    assert.equal(header[2], 'provider')
    assert.ok(header.includes('totalMs'))
    assert.equal(csvLines.length, jsonLines.length + 1)
    for (const line of csvLines.slice(1)) {
      assert.equal(line.split(',').length, header.length)
    }
    assert.equal(csv.body.endsWith('\n'), true)
  })

  await check('clearTraces：删除文件并返回 removed，之后聚合归零', async () => {
    const root = await makeDir()
    const ledger = createTraceLedger({ root, log: silentLog })
    await ledger.recordRun({ provider: 'kaggle', status: 'done', totalMs: 900, coldStart: false })
    await ledger.recordSession({ provider: 'kaggle', status: 'done', provisionMs: 20000 })
    await ledger.flush()
    assert.equal((await ledger.querySummary({ range: 'all' })).summary.kpis.runs, 1)
    assert.equal(await stat(ledger.file).then(() => true).catch(() => false), true)

    const result = await ledger.clearTraces()
    assert.equal(result.ok, true)
    assert.ok(result.removed >= 1, `removed=${result.removed}`)
    assert.equal(await stat(ledger.file).then(() => true).catch(() => false), false)

    const after = await ledger.querySummary({ range: 'all' })
    assert.equal(after.summary.kpis.runs, 0)
    assert.equal(after.summary.kpis.sessions, 0)
    assert.equal(after.summary.totalRecords, 0)
    assert.equal(after.summary.fileSizeBytes, 0)
    assert.deepEqual(after.summary.dailyTrend, [])
  })

  await check('归档 runs-YYYYMM.jsonl 参与聚合，损坏行与不完整行被跳过', async () => {
    const root = await makeDir()
    const dir = join(root, 'traces')
    await mkdir(dir, { recursive: true })
    const archived = {
      v: 1, type: 'run', ts: Date.UTC(2026, 0, 5, 3), provider: 'colab', status: 'done', totalMs: 700, coldStart: false,
    }
    await writeFile(join(dir, 'runs-202601.jsonl'), `${JSON.stringify(archived)}\n`, 'utf8')

    const ledger = createTraceLedger({ root, log: silentLog, now: () => Date.UTC(2026, 1, 1, 3) })
    await ledger.recordRun({ provider: 'kaggle', status: 'done', totalMs: 400, coldStart: false })
    await ledger.flush()
    await appendFile(ledger.file, '{oops not json\n{"v":1,"type":"run"}\n', 'utf8')

    const { summary: data } = await ledger.querySummary({ range: 'all' })
    assert.equal(data.totalRecords, 2)
    assert.equal(data.kpis.runs, 2)
    assert.equal(data.kpis.p50TotalMs, 550)
    assert.deepEqual(data.byProvider.map((row) => row.provider).sort(), ['colab', 'kaggle'])

    const exportJson = await ledger.exportTraces({ format: 'json', range: 'all' })
    assert.equal(parseLines(exportJson.body).length, 2)
  })

  await check('遥测关闭时账本仅本机落盘：debug-only log 可用且无异常', async () => {
    const root = await makeDir()
    const messages = []
    const ledger = createTraceLedger({ root, log: { debug: (message) => messages.push(message) } })
    await ledger.recordRun({ provider: 'kaggle', status: 'done', totalMs: 250, coldStart: true })
    await ledger.flush()

    const info = await stat(ledger.file)
    assert.ok(info.size > 0)
    assert.equal(messages.length, 0)
    const lines = parseLines(await readFile(ledger.file, 'utf8'))
    assert.equal(lines.length, 1)
    assert.equal(lines[0].provider, 'kaggle')
  })
  await check('同一毫秒内的相同记录不会被去重丢失；取消计入每日趋势', async () => {
    const root = await makeDir()
    const ledger = createTraceLedger({ root, log: silentLog, now: () => 1796410000000 })
    await ledger.recordRun({ provider: 'kaggle', presetId: 'p', status: 'done', totalMs: 1000 })
    await ledger.recordRun({ provider: 'kaggle', presetId: 'p', status: 'done', totalMs: 1000 })
    await ledger.recordRun({ provider: 'kaggle', presetId: 'p', status: 'canceled' })
    await ledger.flush()

    const { summary: data } = await ledger.querySummary({ range: 'all' })
    assert.equal(data.kpis.runs, 3, '同毫秒两条 done 必须都计入')
    assert.equal(data.kpis.canceled, 1)
    const day = data.dailyTrend[0]
    assert.equal(day.ok + day.fail + day.canceled, 3)
    assert.equal(data.totalRecords, 3)
  })

  await check('相对 / 空根目录被拒绝：不会把账本写进进程 CWD（源码树）', async () => {
    const cwdFile = join(process.cwd(), 'traces-relative-check', 'runs.jsonl')
    await rm(join(process.cwd(), 'traces-relative-check'), { recursive: true, force: true }).catch(() => {})
    const empty = createTraceLedger({ root: '', log: silentLog })
    const relative = createTraceLedger({ root: 'traces-relative-check', log: silentLog })
    assert.equal(empty.enabled, false, '空根必须禁用写盘')
    assert.equal(relative.enabled, false, '相对根同样禁用')
    await empty.recordRun({ provider: 'kaggle', status: 'done', totalMs: 1000 })
    await relative.recordRun({ provider: 'kaggle', status: 'done', totalMs: 1000 })
    await relative.flush()
    let wrote = true
    try {
      await access(cwdFile)
    } catch {
      wrote = false
    }
    assert.equal(wrote, false, '相对根不应在 CWD 下创建 traces 文件')
    assert.equal((await empty.querySummary({ range: 'all' })).summary.kpis.runs, 0)
    assert.equal((await empty.exportTraces({ format: 'json' })).body, '')
    assert.deepEqual(await empty.clearTraces(), { ok: true, removed: 0 })
  })
} finally {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})))
}

summary()

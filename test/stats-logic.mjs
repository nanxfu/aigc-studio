/**
 * 性能看板纯逻辑回归（不需要浏览器）。
 *
 * 覆盖：时长 / 体积 / 百分比格式化、分段归一（含 other 补齐与全 0 空值）、
 * 排行 / 矩阵排序、趋势裁剪、错误码文案映射与空态判定。
 *
 * 运行：node test/stats-logic.mjs
 */

import assert from 'node:assert/strict'

import { createCheckRunner } from './helpers/check.mjs'
import {
  aggregateErrorRows,
  errorKeyOf,
  errorRowsOf,
  failureTone,
  formatBytes,
  formatDurationMs,
  formatPercent,
  isSummaryEmpty,
  matrixRowsOf,
  phaseSegmentsOf,
  presetLabelOf,
  providerOptionsOf,
  rankRowsOf,
  rateTone,
  recordSegmentsOf,
  trendPointsOf,
} from '../web/logic/stats.js'

const { check, summary } = createCheckRunner()

await check('formatDurationMs 覆盖 ms / s / m / h 与无效值', async () => {
  assert.equal(formatDurationMs(320), '320ms')
  assert.equal(formatDurationMs(12800), '12.8s')
  assert.equal(formatDurationMs(88400), '1m 28s')
  assert.equal(formatDurationMs(120000), '2m')
  assert.equal(formatDurationMs(2 * 3600 * 1000 + 5 * 60 * 1000), '2h 5m')
  assert.equal(formatDurationMs(null), '—')
  assert.equal(formatDurationMs(-1), '—')
  assert.equal(formatDurationMs('abc'), '—')
})

await check('formatBytes / formatPercent 边界', async () => {
  assert.equal(formatBytes(512), '512 B')
  assert.equal(formatBytes(2048), '2 KB')
  assert.equal(formatBytes(10 * 1024 * 1024), '10 MB')
  assert.equal(formatBytes(Number.NaN), '—')
  assert.equal(formatPercent(75), '75%')
  assert.equal(formatPercent(66.666), '66.7%')
  assert.equal(formatPercent(null), '—')
})

await check('phaseSegmentsOf：四段 + other 补齐等于 total，占比和为 1', async () => {
  const phase = phaseSegmentsOf({
    queueWaitMs: 1000, downloadMs: 0, loadMs: 3000, inferMs: 6000, totalMs: 12000,
  })
  assert.ok(phase)
  assert.equal(phase.totalMs, 12000)
  const byKey = Object.fromEntries(phase.segments.map((segment) => [segment.key, segment]))
  assert.equal(byKey.queue.ms, 1000)
  assert.equal(byKey.load.ms, 3000)
  assert.equal(byKey.infer.ms, 6000)
  assert.equal(byKey.download, undefined, '0 值分段不进入堆叠条')
  assert.equal(byKey.other.ms, 2000)
  const total = phase.segments.reduce((acc, segment) => acc + segment.ratio, 0)
  assert.ok(Math.abs(total - 1) < 1e-9)
})

await check('phaseSegmentsOf：totalMs 缺失按分段之和补齐；全 0 返回 null', async () => {
  const phase = phaseSegmentsOf({ queueWaitMs: 500, loadMs: 500 })
  assert.ok(phase)
  assert.equal(phase.totalMs, 1000)
  assert.equal(phase.segments.some((segment) => segment.key === 'other'), false)
  assert.equal(phaseSegmentsOf({}), null)
  assert.equal(phaseSegmentsOf({ queueWaitMs: 0, totalMs: 0 }), null)
})

await check('phaseSegmentsOf：旧 local-gpu 记录缺 infer 时用 execMs 回退，其他来源不猜测', async () => {
  const local = phaseSegmentsOf({
    provider: 'local-gpu', queueWaitMs: 1964, loadMs: 0, inferMs: 0, execMs: 808196, totalMs: 810160,
  })
  assert.ok(local)
  const localByKey = Object.fromEntries(local.segments.map((segment) => [segment.key, segment]))
  assert.equal(localByKey.infer.ms, 808196)
  assert.equal(localByKey.other, undefined)

  const vast = phaseSegmentsOf({
    provider: 'vast', queueWaitMs: 100000, loadMs: 0, inferMs: 0, execMs: 420000, totalMs: 520000,
  })
  assert.ok(vast)
  const vastByKey = Object.fromEntries(vast.segments.map((segment) => [segment.key, segment]))
  assert.equal(vastByKey.infer.ms, 420000)
  assert.equal(vastByKey.other, undefined)

  const cloud = phaseSegmentsOf({
    provider: 'cloud-api', queueWaitMs: 0, inferMs: 0, execMs: 800, totalMs: 1000,
  })
  assert.ok(cloud)
  const cloudByKey = Object.fromEntries(cloud.segments.map((segment) => [segment.key, segment]))
  assert.equal(cloudByKey.infer, undefined)
  assert.equal(cloudByKey.other.ms, 1000)
})

await check('recordSegmentsOf：会话记录没有分段，生图记录有', async () => {
  assert.deepEqual(recordSegmentsOf({ type: 'session', provisionMs: 5000 }), [])
  const segments = recordSegmentsOf({ type: 'run', loadMs: 2000, inferMs: 5000, totalMs: 7000 })
  assert.deepEqual(segments.map((segment) => segment.key), ['load', 'infer'])
})

await check('rankRowsOf：按次数截断并过滤 0 次组合', async () => {
  const summaryView = {
    byModel: [
      { provider: 'kaggle', presetId: 'a', runs: 3, p50TotalMs: 100, coldRate: 50, successRate: 100 },
      { provider: 'colab', presetId: 'b', runs: 0 },
      { provider: 'salad', presetId: 'c', runs: 9, p50TotalMs: 200, coldRate: 0, successRate: 90 },
    ],
  }
  const rows = rankRowsOf(summaryView, 5)
  assert.equal(rows.length, 2)
  assert.equal(rows[0].presetId, 'a')
})

await check('providerOptionsOf：从未过滤汇总取候选，当前选中即使掉出榜单也保留', async () => {
  const unfiltered = {
    byProvider: [
      { provider: 'salad', runs: 18 },
      { provider: 'kaggle', runs: 24 },
      { provider: 'salad', runs: 2 },
    ],
  }
  assert.deepEqual(providerOptionsOf(unfiltered).map((option) => option.id), ['salad', 'kaggle'])
  assert.deepEqual(providerOptionsOf(null, 'colab'), [{ id: 'colab', runs: 0 }])
  assert.deepEqual(providerOptionsOf(unfiltered, 'colab').map((option) => option.id), ['colab', 'salad', 'kaggle'])
  assert.deepEqual(providerOptionsOf(unfiltered, 'kaggle').map((option) => option.id), ['salad', 'kaggle'])
})

await check('presetLabelOf：账本 id 映射为产品名，未知 id 原样回退', async () => {
  assert.equal(presetLabelOf('z-image-turbo'), 'Z-Image Turbo')
  assert.equal(presetLabelOf('sdxl-lightning'), 'SDXL Lightning')
  assert.equal(presetLabelOf('cloud:openai:gpt-image-1'), 'cloud:openai:gpt-image-1')
  assert.equal(presetLabelOf(''), '—')
  assert.equal(presetLabelOf(null), '—')
})

await check('errorRowsOf：次数降序，同次数时根因类错误靠前', async () => {
  const rows = errorRowsOf([
    { errorCode: 'generate_timeout', count: 2 },
    { errorCode: 'oom', count: 2 },
    { errorCode: 'queue_timeout', count: 2 },
    { errorCode: 'oom', count: 5 },
    { errorCode: 'ignored', count: 0 },
  ])
  assert.deepEqual(rows.map((row) => row.errorCode), ['oom', 'oom', 'queue_timeout', 'generate_timeout'])
})

await check('failureTone：无失败或占比低保持中性，≥20% 抬为橙色', async () => {
  assert.equal(failureTone({ runs: 10, failed: 0 }), '')
  assert.equal(failureTone({ runs: 100, failed: 5 }), '')
  assert.equal(failureTone({ runs: 10, failed: 2 }), 'is-warn')
  assert.equal(failureTone(null), '')
})

await check('matrixRowsOf：默认按 runs 降序，可切数值列与升序，缺失值排末尾', async () => {
  const data = {
    byModel: [
      { provider: 'kaggle', presetId: 'a', runs: 2, p50TotalMs: 900 },
      { provider: 'colab', presetId: 'b', runs: 5, p50TotalMs: 100 },
      { provider: 'salad', presetId: 'c', runs: 1, p50TotalMs: null },
    ],
  }
  assert.deepEqual(matrixRowsOf(data).map((row) => row.presetId), ['b', 'a', 'c'])
  assert.deepEqual(matrixRowsOf(data, 'p50TotalMs', 'asc').map((row) => row.presetId), ['b', 'a', 'c'])
  assert.deepEqual(matrixRowsOf(data, 'p50TotalMs', 'desc').map((row) => row.presetId), ['a', 'b', 'c'])
  assert.deepEqual(matrixRowsOf(data, 'not-a-column').map((row) => row.presetId), ['b', 'a', 'c'])
})

await check('trendPointsOf：排序、裁剪最近 N 天、坏日期过滤', async () => {
  const points = trendPointsOf([
    { day: '2026-01-02', ok: 1, fail: 0, sessions: 1, medianTotalMs: 100 },
    { day: 'bad', ok: 9 },
    { day: '2026-01-01', ok: 2, fail: 1, sessions: 0, medianTotalMs: null },
    { day: '2026-01-03', ok: 0, fail: 0, sessions: 2, medianTotalMs: 300 },
  ], 2)
  assert.deepEqual(points.map((point) => point.day), ['2026-01-02', '2026-01-03'])
  assert.equal(points[0].ok, 1)
  assert.equal(points[1].medianTotalMs, 300)
  assert.deepEqual(trendPointsOf([]), [])
})

await check('errorKeyOf：已知码与同义码映射到词典键，未知回退 unknown', async () => {
  assert.equal(errorKeyOf('oom'), 'settings.stats.error.oom')
  assert.equal(errorKeyOf('generation_failed'), 'settings.stats.error.generate_failed')
  assert.equal(errorKeyOf('gpu_unavailable'), 'settings.stats.error.gpu_unavailable')
  assert.equal(errorKeyOf('video_worker_unsupported'), 'settings.stats.error.video_worker_unsupported')
  assert.equal(errorKeyOf('disposed'), 'settings.stats.error.disposed')
  assert.equal(errorKeyOf('provision_timeout'), 'settings.stats.error.provision_timeout')
  assert.equal(errorKeyOf('something_new'), 'settings.stats.error.unknown')
  assert.equal(errorKeyOf(''), 'settings.stats.error.unknown')
})

await check('aggregateErrorRows：按展示文案合并跨 session/run 与同义错误码，不出现重复行', async () => {
  const dict = {
    'settings.stats.error.generate_failed': '生成失败',
    'settings.stats.error.worker_unreachable': 'Worker 不可达',
    'settings.stats.error.unknown': '未知错误',
  }
  const rows = aggregateErrorRows(
    [
      { errorCode: 'generation_failed', type: 'run', count: 8 },
      { errorCode: 'generate_failed', type: 'run', count: 2 },
      { errorCode: 'worker_unreachable', type: 'session', count: 2 },
      { errorCode: 'worker_unreachable', type: 'run', count: 1 },
      { errorCode: 'weird_a', type: 'run', count: 3 },
      { errorCode: 'weird_b', type: 'session', count: 1 },
    ],
    (code) => dict[errorKeyOf(code)] ?? '未知错误',
  )
  assert.deepEqual(
    rows.map((row) => ({ label: row.label, count: row.count })),
    [
      { label: '生成失败', count: 10 },
      { label: '未知错误', count: 4 },
      { label: 'Worker 不可达', count: 3 },
    ],
  )
  assert.ok(rows[2].detail.includes('worker_unreachable (session): 2'))
  assert.ok(rows[2].detail.includes('worker_unreachable (run): 1'))
})

await check('rateTone / isSummaryEmpty', async () => {
  assert.equal(rateTone(99), 'is-good')
  assert.equal(rateTone(85), '')
  assert.equal(rateTone(10), 'is-warn')
  assert.equal(rateTone(null), '')
  assert.equal(isSummaryEmpty(null), true)
  assert.equal(isSummaryEmpty({ kpis: { runs: 0, sessions: 0 } }), true)
  assert.equal(isSummaryEmpty({ kpis: { runs: 0, sessions: 3 } }), false)
})

summary()

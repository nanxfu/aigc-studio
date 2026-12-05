#!/usr/bin/env node
/**
 * 本地性能账本 HTTP 路由 server/routes/traces.js 离线回归。
 *
 * 覆盖：summary / runs 分页 / csv 导出头 / DELETE 清空 / 方法不匹配 405。
 * 运行：node test/traces-route.mjs
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createTraceRoutes } from '../server/routes/traces.js'
import { createTraceLedger } from '../server/traces.js'
import { createCheckRunner } from './helpers/check.mjs'
import { closeServer, json, startHost } from './helpers/fake-context.mjs'

const { check, summary } = createCheckRunner()
const silentLog = { debug() {}, info() {}, warn() {}, error() {} }
const tempDirs = []

async function makeDir(prefix = 'aigc-traces-route-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

try {
  await check('traces 路由：summary / runs / csv 导出 / DELETE 清空 / 405', async () => {
    const root = await makeDir()
    const ledger = createTraceLedger({ root, log: silentLog })
    await ledger.recordRun({ provider: 'kaggle', presetId: 'z-image-turbo', status: 'done', totalMs: 1200, coldStart: true })
    await ledger.recordRun({ provider: 'colab', presetId: 'flux', status: 'done', totalMs: 2400, coldStart: false })
    await ledger.recordRun({ provider: 'kaggle', presetId: 'z-image-turbo', status: 'failed', errorCode: 'session_timeout' })
    await ledger.recordSession({ provider: 'kaggle', status: 'done', provisionMs: 35000 })
    await ledger.flush()

    const routes = createTraceRoutes({ traces: ledger, log: silentLog })
    assert.equal(routes.length, 4)
    assert.deepEqual(routes.map((route) => route.name).sort(), [
      'traces-clear', 'traces-export', 'traces-runs', 'traces-summary',
    ])

    const host = await startHost(routes)
    try {
      const summaryRes = await json(host.origin, '/api/traces/summary?range=all')
      assert.equal(summaryRes.status, 200)
      assert.equal(summaryRes.body.ok, true)
      assert.equal(summaryRes.body.summary.kpis.runs, 3)
      assert.equal(summaryRes.body.summary.kpis.sessions, 1)
      assert.equal(summaryRes.body.summary.range, 'all')

      const runsRes = await json(host.origin, '/api/traces/runs?range=all&limit=1')
      assert.equal(runsRes.status, 200)
      assert.equal(runsRes.body.ok, true)
      assert.equal(runsRes.body.items.length, 1)
      assert.equal(runsRes.body.total, 4)
      assert.equal(runsRes.body.hasMore, true)

      const exportRes = await json(host.origin, '/api/traces/export?format=csv&range=all')
      assert.equal(exportRes.status, 200)
      assert.match(exportRes.headers.get('content-type') ?? '', /^text\/csv/)
      assert.match(exportRes.headers.get('content-disposition') ?? '', /^attachment;/)
      assert.match(exportRes.headers.get('content-disposition') ?? '', /\.csv"/)
      assert.match(exportRes.text, /^ts,type,provider,status,/)
      const rows = exportRes.text.split('\n').filter((line) => line !== '')
      assert.equal(rows.length, 5)

      const clearRes = await json(host.origin, '/api/traces', { method: 'DELETE' })
      assert.equal(clearRes.status, 200)
      assert.equal(clearRes.body.ok, true)
      assert.ok(clearRes.body.removed >= 1)

      const afterClear = await json(host.origin, '/api/traces/summary?range=all')
      assert.equal(afterClear.status, 200)
      assert.equal(afterClear.body.summary.kpis.runs, 0)
      assert.equal(afterClear.body.summary.kpis.sessions, 0)
      assert.equal(afterClear.body.summary.totalRecords, 0)

      const wrongMethod = await json(host.origin, '/api/traces', { method: 'POST' })
      assert.equal(wrongMethod.status, 405)
    } finally {
      await closeServer(host.server)
    }
  })
} finally {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})))
}

summary()

/**
 * 本地性能账本路由（设置抽屉「性能与统计」看板使用）。
 *
 * 只读聚合 / 分页明细 / 脱敏导出 + 一次显式清空；全部走现有本地服务鉴权，
 * 不暴露公网。路径与方法取自 `shared/contract.js` 的 ROUTES。
 */

import { ROUTES } from '../../shared/contract.js'
import { sendError, sendJson } from '../http.js'
import { parseQuery, toInt } from '../route-kit.js'

const RANGE_VALUES = new Set(['7d', '30d', '90d', 'all'])

function rangeOf(query) {
  const value = (query.get('range') ?? '').trim()
  return RANGE_VALUES.has(value) ? value : '30d'
}

function textOf(query, key, maxLen = 64) {
  return (query.get(key) ?? '').trim().slice(0, maxLen)
}

/**
 * @param {{ traces: object, log: object }} deps
 *   traces 为 createTraceLedger() 的返回值。
 */
export function createTraceRoutes({ traces, log }) {
  if (!traces) return []

  async function summary(req, res) {
    const query = parseQuery(req, log)
    const result = await traces.querySummary({
      range: rangeOf(query),
      provider: textOf(query, 'provider'),
      presetId: textOf(query, 'presetId', 80),
    })
    sendJson(res, 200, result)
  }

  async function runs(req, res) {
    const query = parseQuery(req, log)
    const type = textOf(query, 'type', 16)
    const result = await traces.queryRuns({
      range: rangeOf(query),
      type: ['run', 'session'].includes(type) ? type : 'all',
      provider: textOf(query, 'provider'),
      presetId: textOf(query, 'presetId', 80),
      status: textOf(query, 'status', 16),
      limit: toInt(query.get('limit'), 50, 1, 500),
      offset: toInt(query.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER),
    })
    sendJson(res, 200, result)
  }

  async function exportFile(req, res) {
    const query = parseQuery(req, log)
    const format = (query.get('format') ?? '').trim() === 'csv' ? 'csv' : 'json'
    const result = await traces.exportTraces({
      format,
      range: rangeOf(query),
      provider: textOf(query, 'provider'),
      presetId: textOf(query, 'presetId', 80),
    })
    const body = Buffer.from(result.body, 'utf8')
    res.writeHead(200, {
      'content-type': format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8',
      'content-disposition': `attachment; filename="${result.filename}"`,
      'content-length': String(body.length),
      'cache-control': 'no-store',
    })
    res.end(body)
  }

  async function clear(req, res) {
    const result = await traces.clearTraces()
    log.info(`traces_cleared removed=${result.removed}`)
    sendJson(res, 200, result)
  }

  return [
    { name: 'traces-summary', path: ROUTES.tracesSummary.path, method: ROUTES.tracesSummary.method, handler: summary },
    { name: 'traces-runs', path: ROUTES.tracesRuns.path, method: ROUTES.tracesRuns.method, handler: runs },
    { name: 'traces-export', path: ROUTES.tracesExport.path, method: ROUTES.tracesExport.method, handler: exportFile },
    { name: 'traces-clear', path: ROUTES.tracesClear.path, method: ROUTES.tracesClear.method, handler: clear },
  ]
}

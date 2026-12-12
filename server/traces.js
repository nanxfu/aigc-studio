/**
 * 本地性能账本：跨工作区聚合「后端唤醒」与「任务执行」两类脱敏事件。
 *
 * 设计约束（见 docs/PERFORMANCE_TELEMETRY_AND_DASHBOARD_PLAN.md §3）：
 *  - 只接受固定白名单字段，prompt / 参考图 / 路径 / 密钥 / 端点一律在入口丢弃；
 *  - 异步追加写，任何 I/O 异常只记 debug，绝不影响出图主流程；
 *  - 单文件超过 10 MB 滚动归档为 `runs-YYYYMM.jsonl`，只保留最近 3 个归档；
 *  - 查询走内存聚合，按文件 mtime+size+条数缓存，避免看板反复解析整份 JSONL。
 */

import { createReadStream } from 'node:fs'
import { appendFile, mkdir, readdir, stat, unlink, rename } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

const VERSION = 1
const MAX_FILE_BYTES = 10 * 1024 * 1024
const MAX_ARCHIVES = 3
const ARCHIVE_RE = /^runs-(\d{6})(?:-(\d+))?\.jsonl$/
const READ_CHUNK_BYTES = 256 * 1024

const RANGE_DAYS = { '7d': 7, '30d': 30, '90d': 90 }
const MAX_STRING = 64
const MAX_EXPORT_ROWS = 200000

/** 两个事件各自允许的字段（白名单，其余字段一律丢弃）。 */
const SESSION_FIELDS = ['provider', 'device', 'vramTotalMb', 'status', 'provisionMs', 'coldStart', 'errorCode']
const RUN_FIELDS = [
  'provider', 'vendor', 'tool', 'presetId', 'variantId', 'device', 'width', 'height', 'steps',
  'count', 'status', 'coldStart', 'queueWaitMs', 'downloadMs', 'loadMs', 'inferMs', 'totalMs',
  'execMs', 'peakVramMb', 'source', 'errorCode', 'transferMs', 'pollOverheadMs', 'workerOverheadMs', 'persistMs',
]
const NUMERIC_FIELDS = new Set([
  'vramTotalMb', 'provisionMs', 'width', 'height', 'steps', 'count', 'queueWaitMs',
  'downloadMs', 'loadMs', 'inferMs', 'totalMs', 'execMs', 'peakVramMb', 'transferMs', 'pollOverheadMs', 'workerOverheadMs', 'persistMs',
])
const TEXT_FIELDS = new Set([
  'provider', 'device', 'status', 'errorCode', 'vendor', 'tool', 'presetId',
  'variantId', 'source',
])
const BOOLEAN_FIELDS = new Set(['coldStart'])

/** 历史 / 不同子系统的同义错误码归一，避免失败诊断里把同一原因拆成多行。 */
const ERROR_CODE_ALIASES = Object.freeze({
  generation_failed: 'generate_failed',
})

export function canonicalErrorCode(code) {
  const text = cleanText(code)
  if (!text) return ''
  return ERROR_CODE_ALIASES[text] ?? text
}

function cleanText(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_STRING)
}

function cleanNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.round(value * 1000) / 1000
  }
  return null
}

/**
 * 归一一条事件：只保留白名单键，数值夹到非负有限值，字符串去控制字符并截断。
 *
 * @param {'session'|'run'} type
 * @param {object} input
 * @param {number} [at]
 * @returns {object|null} 归一失败（缺 provider）时返回 null
 */
export function normalizeTraceRecord(type, input, at = Date.now()) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const fields = type === 'session' ? SESSION_FIELDS : RUN_FIELDS
  const record = { v: VERSION, type, ts: Number.isFinite(at) ? Math.round(at) : Date.now() }
  for (const key of fields) {
    if (!Object.hasOwn(input, key)) continue
    const value = input[key]
    if (NUMERIC_FIELDS.has(key)) {
      const number = cleanNumber(value)
      if (number !== null) record[key] = number
    } else if (BOOLEAN_FIELDS.has(key)) {
      record[key] = value === true
    } else if (TEXT_FIELDS.has(key)) {
      const text = key === 'errorCode' ? canonicalErrorCode(value) : cleanText(value)
      if (text) record[key] = text
    }
  }
  if (!record.provider) return null
  if (record.status && !['done', 'failed', 'canceled'].includes(record.status)) record.status = 'done'
  if (type === 'session') {
    record.status = record.status === 'failed' ? 'failed' : record.status === 'canceled' ? 'canceled' : 'done'
    record.coldStart = true
  } else {
    record.status = record.status === 'failed' ? 'failed' : record.status === 'canceled' ? 'canceled' : 'done'
    record.coldStart = record.coldStart === true
  }
  return record
}

/** 升序百分位（线性插值，与常见看板口径一致）。空数组返回 null。 */
export function percentile(values, p) {
  const list = Array.isArray(values) ? values.filter((n) => Number.isFinite(n)).sort((a, b) => a - b) : []
  if (list.length === 0) return null
  if (list.length === 1) return round(list[0])
  const rank = Math.min(1, Math.max(0, p)) * (list.length - 1)
  const low = Math.floor(rank)
  const high = Math.ceil(rank)
  if (low === high) return round(list[low])
  return round(list[low] + (list[high] - list[low]) * (rank - low))
}

function round(value) {
  return Math.round(value * 10) / 10
}

function mean(values) {
  const list = Array.isArray(values) ? values.filter((n) => Number.isFinite(n)) : []
  if (list.length === 0) return null
  return round(list.reduce((sum, n) => sum + n, 0) / list.length)
}

function dayKeyOf(ts) {
  const date = new Date(ts)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

function monthKeyOf(date = new Date()) {
  return `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}`
}

function emptyBucket() {
  return {
    runs: 0, ok: 0, failed: 0, canceled: 0,
    queueWait: [], download: [], load: [], infer: [], total: [], exec: [], peak: [],
    // 分段耗时堆叠条使用同一批成功样本对齐分子分母（缺失段补 0），保证分段均值之和 <= avgTotalMs。
    phaseSamples: 0,
    phaseQueueWaitSum: 0,
    phaseDownloadSum: 0,
    phaseLoadSum: 0,
    phaseInferSum: 0,
    phaseExecSum: 0,
    phaseTotalSum: 0,
    coldTotal: [], warmTotal: [], cold: 0,
    sessions: 0, sessionOk: 0, sessionFailed: 0, sessionCanceled: 0, provision: [],
  }
}

function successRate(ok, total) {
  if (!total) return null
  return Math.round((ok / total) * 1000) / 10
}

function finalizeRunBucket(bucket) {
  return {
    runs: bucket.runs,
    ok: bucket.ok,
    failed: bucket.failed,
    canceled: bucket.canceled,
    successRate: successRate(bucket.ok, bucket.ok + bucket.failed),
    coldRate: bucket.ok ? Math.round((bucket.cold / bucket.ok) * 1000) / 10 : null,
    p50TotalMs: percentile(bucket.total, 0.5),
    p95TotalMs: percentile(bucket.total, 0.95),
    p50ColdMs: percentile(bucket.coldTotal, 0.5),
    p50WarmMs: percentile(bucket.warmTotal, 0.5),
    avgQueueWaitMs: mean(bucket.queueWait),
    avgDownloadMs: mean(bucket.download),
    avgLoadMs: mean(bucket.load),
    avgInferMs: mean(bucket.infer),
    avgExecMs: mean(bucket.exec),
    avgTotalMs: mean(bucket.total),
    peakVramMb: bucket.peak.length ? Math.max(...bucket.peak) : null,
    sessions: bucket.sessions,
    sessionSuccessRate: successRate(bucket.sessionOk, bucket.sessionOk + bucket.sessionFailed),
    avgProvisionMs: mean(bucket.provision),
    p50ProvisionMs: percentile(bucket.provision, 0.5),
    p95ProvisionMs: percentile(bucket.provision, 0.95),
  }
}

/**
 * @param {object} options
 * @param {string} options.root 应用数据目录（`%APPDATA%\\aigc-studio`）
 * @param {object|null} [options.log]
 * @param {() => number} [options.now]
 */
export function createTraceLedger({ root, log = null, now = Date.now } = {}) {
  // 根目录必须是绝对路径：相对根会写进进程 CWD（仓库目录），污染源码树。
  // 装配层在 appConfig 缺失时会传空串（账本禁用）；这里作为最后一道防线。
  const base = typeof root === 'string' && isAbsolute(root) ? root : ''
  const dir = base ? join(base, 'traces') : ''
  const file = join(dir, 'runs.jsonl')
  const enabled = dir !== ''
  let writing = Promise.resolve()
  let cache = null
  let cachedSignature = ''

  function debug(message, detail = null) {
    try {
      log?.debug?.(detail === null ? message : `${message} ${String(detail).slice(0, 200)}`)
    } catch {}
  }

  async function listFiles({ includeArchives = true } = {}) {
    if (!enabled) return { current: null, archives: [] }
    let names = []
    try {
      names = await readdir(dir)
    } catch {
      return { current: null, archives: [] }
    }
    const archives = includeArchives
      ? names.filter((name) => ARCHIVE_RE.test(name)).sort()
      : []
    return { current: names.includes('runs.jsonl') ? file : null, archives: archives.map((name) => join(dir, name)) }
  }

  async function sizeOf(path) {
    try {
      return (await stat(path)).size
    } catch {
      return 0
    }
  }

  async function signatureOf(paths) {
    const parts = []
    for (const path of paths) {
      try {
        const info = await stat(path)
        parts.push(`${path}:${info.size}:${info.mtimeMs}`)
      } catch {
        parts.push(`${path}:0:0`)
      }
    }
    return parts.join('|')
  }

  async function pruneArchives() {
    const { archives } = await listFiles()
    const withMeta = []
    for (const path of archives) {
      try {
        withMeta.push({ path, info: await stat(path) })
      } catch {}
    }
    withMeta.sort((a, b) => a.info.mtimeMs - b.info.mtimeMs)
    while (withMeta.length > MAX_ARCHIVES) {
      const oldest = withMeta.shift()
      try {
        await unlink(oldest.path)
        debug('trace_archive_pruned', oldest.path)
      } catch (error) {
        debug('trace_archive_prune_failed', error?.message ?? error)
      }
    }
  }

  async function rotateIfNeeded() {
    const size = await sizeOf(file)
    if (size < MAX_FILE_BYTES) return
    const base = `runs-${monthKeyOf()}.jsonl`
    let target = join(dir, base)
    let index = 1
    for (;;) {
      const exists = await stat(target).then(() => true).catch(() => false)
      if (!exists) break
      target = join(dir, `runs-${monthKeyOf()}-${index}.jsonl`)
      index += 1
      if (index > 99) break
    }
    try {
      await rename(file, target)
      debug('trace_archive_rotated', target)
    } catch (error) {
      debug('trace_archive_rotate_failed', error?.message ?? error)
      return
    }
    await pruneArchives()
  }

  /** 追加一条已归一的事件（异步串行；失败只记 debug）。 */
  function append(record) {
    if (!record || !enabled) return writing
    const line = `${JSON.stringify(record)}\n`
    writing = writing
      .then(async () => {
        await mkdir(dir, { recursive: true })
        await rotateIfNeeded()
        await appendFile(file, line, { encoding: 'utf8', mode: 0o600 })
      })
      .catch((error) => {
        debug('trace_write_failed', error?.message ?? error)
      })
    return writing
  }

  function recordSession(input) {
    return append(normalizeTraceRecord('session', input, now()))
  }

  function recordRun(input) {
    return append(normalizeTraceRecord('run', input, now()))
  }

  async function readLines(path) {
    const chunks = []
    let rest = ''
    try {
      await new Promise((resolve, reject) => {
        const stream = createReadStream(path, { encoding: 'utf8', highWaterMark: READ_CHUNK_BYTES })
        stream.on('data', (chunk) => {
          const text = rest + chunk
          const lines = text.split('\n')
          rest = lines.pop() ?? ''
          for (const line of lines) chunks.push(line)
        })
        stream.on('end', () => {
          if (rest) chunks.push(rest)
          resolve()
        })
        stream.on('error', reject)
      })
    } catch (error) {
      debug('trace_read_failed', `${path} ${error?.message ?? error}`)
    }
    return chunks
  }

  /** 读取全部记录（含归档），按 ts 升序；签名不变时复用缓存。 */
  async function loadRecords({ includeArchives = true } = {}) {
    if (!enabled) return []
    await writing.catch(() => {})
    const { current, archives } = await listFiles({ includeArchives })
    const paths = [...archives, ...(current ? [current] : [])]
    if (paths.length === 0) return []
    const signature = await signatureOf(paths)
    if (cache && signature === cachedSignature) return cache
    const records = []
    for (const path of paths) {
      for (const line of await readLines(path)) {
        const text = line.trim()
        if (!text) continue
        let parsed
        try {
          parsed = JSON.parse(text)
        } catch {
          continue
        }
        if (!parsed || parsed.v !== VERSION || (parsed.type !== 'run' && parsed.type !== 'session')) continue
        if (!Number.isFinite(parsed.ts)) continue
        records.push(parsed)
      }
    }
    records.sort((a, b) => a.ts - b.ts)
    cache = records
    cachedSignature = signature
    return records
  }

  function rangeStart(range) {
    const days = RANGE_DAYS[range]
    if (!days) return 0
    return now() - days * 24 * 60 * 60 * 1000
  }

  function filterRecords(records, { range = 'all', provider = '', presetId = '', type = '' } = {}) {
    const from = rangeStart(range)
    const providerText = cleanText(provider).toLowerCase()
    const presetText = cleanText(presetId)
    return records.filter((record) => {
      if (from && record.ts < from) return false
      if (type && type !== 'all' && record.type !== type) return false
      if (providerText && String(record.provider ?? '').toLowerCase() !== providerText) return false
      if (presetText && record.presetId !== presetText) return false
      return true
    })
  }

  function bucketFor(map, key) {
    let bucket = map.get(key)
    if (!bucket) {
      bucket = emptyBucket()
      map.set(key, bucket)
    }
    return bucket
  }

  function addSession(bucket, record) {
    bucket.sessions += 1
    if (record.status === 'failed') bucket.sessionFailed += 1
    else if (record.status === 'canceled') bucket.sessionCanceled += 1
    else bucket.sessionOk += 1
    // 唤醒耗时只统计成功就绪的会话，避免秒败（如 gpu_unavailable）或超时失败污染均值与分位数。
    if (record.status === 'done' && Number.isFinite(record.provisionMs)) {
      bucket.provision.push(record.provisionMs)
    }
  }

  function addRun(bucket, record) {
    bucket.runs += 1
    if (record.status === 'failed') bucket.failed += 1
    else if (record.status === 'canceled') bucket.canceled += 1
    else bucket.ok += 1
    // 耗时、分段、冷启率与显存峰值只统计成功完成的任务，
    // 避免取消（如长时间挂起后取消）和秒败记录污染 P50/P95 与耗时构成。
    if (record.status !== 'done') return
    if (record.coldStart === true) bucket.cold += 1
    for (const [field, list] of [
      ['queueWaitMs', bucket.queueWait], ['downloadMs', bucket.download], ['loadMs', bucket.load],
      ['inferMs', bucket.infer], ['totalMs', bucket.total], ['execMs', bucket.exec],
      ['peakVramMb', bucket.peak],
    ]) {
      if (Number.isFinite(record[field])) list.push(record[field])
    }
    if (Number.isFinite(record.totalMs)) {
      ;(record.coldStart === true ? bucket.coldTotal : bucket.warmTotal).push(record.totalMs)
      bucket.phaseSamples += 1
      bucket.phaseQueueWaitSum += Number.isFinite(record.queueWaitMs) ? record.queueWaitMs : 0
      bucket.phaseDownloadSum += Number.isFinite(record.downloadMs) ? record.downloadMs : 0
      bucket.phaseLoadSum += Number.isFinite(record.loadMs) ? record.loadMs : 0
      bucket.phaseInferSum += Number.isFinite(record.inferMs) ? record.inferMs : 0
      bucket.phaseExecSum += Number.isFinite(record.execMs) ? record.execMs : 0
      bucket.phaseTotalSum += record.totalMs
    }
  }

  async function querySummary({ range = 'all', provider = '', presetId = '' } = {}) {
    const all = await loadRecords()
    const records = filterRecords(all, { range, provider, presetId })
    const overall = emptyBucket()
    const byProvider = new Map()
    const byModel = new Map()
    const byDay = new Map()
    const errors = new Map()

    for (const record of records) {
      const providerKey = record.provider || 'unknown'
      const providerBucket = bucketFor(byProvider, providerKey)
      const dayKey = dayKeyOf(record.ts)
      let dayBucket = byDay.get(dayKey)
      if (!dayBucket) {
        dayBucket = { runs: 0, ok: 0, fail: 0, canceled: 0, sessions: 0, total: [] }
        byDay.set(dayKey, dayBucket)
      }
      if (record.status === 'failed' && record.errorCode) {
        const normalizedCode = canonicalErrorCode(record.errorCode) || record.errorCode
        const key = `${record.type}|${normalizedCode}`
        const entry = errors.get(key) ?? { errorCode: normalizedCode, type: record.type, count: 0, providers: new Map() }
        entry.count += 1
        entry.providers.set(providerKey, (entry.providers.get(providerKey) ?? 0) + 1)
        errors.set(key, entry)
      }
      if (record.type === 'session') {
        addSession(overall, record)
        addSession(providerBucket, record)
        dayBucket.sessions += 1
      } else {
        addRun(overall, record)
        addRun(providerBucket, record)
        dayBucket.runs += 1
        if (record.status === 'failed') dayBucket.fail += 1
        else if (record.status === 'canceled') dayBucket.canceled += 1
        else if (record.status === 'done') dayBucket.ok += 1
        if (Number.isFinite(record.totalMs) && record.status === 'done') dayBucket.total.push(record.totalMs)
        if (record.presetId) {
          const key = `${providerKey}|${record.presetId}`
          addRun(bucketFor(byModel, key), record)
        }
      }
    }

    const provisionValues = overall.provision
    const topProvider = [...byProvider.entries()]
      .filter(([, bucket]) => bucket.runs + bucket.sessions > 0)
      .sort((a, b) => (b[1].runs + b[1].sessions) - (a[1].runs + a[1].sessions))[0]?.[0] ?? null
    const topModelEntry = [...byModel.entries()]
      .sort((a, b) => b[1].runs - a[1].runs)[0] ?? null
    const [topKey, topBucket] = topModelEntry ?? [null, null]

    const summary = {
      range,
      provider: cleanText(provider) || null,
      presetId: cleanText(presetId) || null,
      kpis: {
        runs: overall.runs,
        ok: overall.ok,
        failed: overall.failed,
        canceled: overall.canceled,
        successRate: successRate(overall.ok, overall.ok + overall.failed),
        sessions: overall.sessions,
        sessionOk: overall.sessionOk,
        sessionFailed: overall.sessionFailed,
        sessionSuccessRate: successRate(overall.sessionOk, overall.sessionOk + overall.sessionFailed),
        avgProvisionMs: mean(provisionValues),
        medianProvisionMs: percentile(provisionValues, 0.5),
        p95ProvisionMs: percentile(provisionValues, 0.95),
        p50TotalMs: percentile(overall.total, 0.5),
        p95TotalMs: percentile(overall.total, 0.95),
        p50ColdMs: percentile(overall.coldTotal, 0.5),
        p50WarmMs: percentile(overall.warmTotal, 0.5),
        coldRate: overall.ok ? Math.round((overall.cold / overall.ok) * 1000) / 10 : null,
        peakVramMb: overall.peak.length ? Math.max(...overall.peak) : null,
        topProvider,
        topPresetId: topKey ? topKey.split('|')[1] : null,
        topPresetRuns: topBucket?.runs ?? 0,
      },
      phaseBreakdown: [...byProvider.entries()]
        .filter(([, bucket]) => bucket.phaseSamples > 0)
        .map(([key, bucket]) => ({
          provider: key,
          count: bucket.phaseSamples,
          queueWaitMs: round(bucket.phaseQueueWaitSum / bucket.phaseSamples),
          downloadMs: round(bucket.phaseDownloadSum / bucket.phaseSamples),
          loadMs: round(bucket.phaseLoadSum / bucket.phaseSamples),
          inferMs: round(bucket.phaseInferSum / bucket.phaseSamples),
          execMs: round(bucket.phaseExecSum / bucket.phaseSamples),
          totalMs: round(bucket.phaseTotalSum / bucket.phaseSamples),
        }))
        .sort((a, b) => b.count - a.count),
      dailyTrend: [...byDay.entries()]
        .sort((a, b) => (a[0] < b[0] ? -1 : 1))
        .map(([day, bucket]) => ({
          day,
          ok: bucket.ok,
          fail: bucket.fail,
          canceled: bucket.canceled,
          sessions: bucket.sessions,
          medianTotalMs: percentile(bucket.total, 0.5),
        })),
      byProvider: [...byProvider.entries()].map(([key, bucket]) => ({
        provider: key,
        ...finalizeRunBucket(bucket),
      })).sort((a, b) => (b.runs + b.sessions) - (a.runs + a.sessions)),
      byModel: [...byModel.entries()].map(([key, bucket]) => {
        const [providerKey, presetIdValue] = key.split('|')
        return { provider: providerKey, presetId: presetIdValue, ...finalizeRunBucket(bucket) }
      }).sort((a, b) => b.runs - a.runs).slice(0, 50),
      errorDistribution: [...errors.values()]
        .map((entry) => ({
          errorCode: entry.errorCode,
          type: entry.type,
          count: entry.count,
          providers: [...entry.providers.entries()].sort((a, b) => b[1] - a[1]).map(([key, count]) => ({ provider: key, count })),
        }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 30),
      totalRecords: all.length,
      fileSizeBytes: await sizeOf(file),
    }
    return { ok: true, summary }
  }

  async function queryRuns({
    range = '30d', type = 'all', provider = '', presetId = '', status = '', limit = 50, offset = 0,
  } = {}) {
    const all = await loadRecords()
    const typeFilter = type === 'run' || type === 'session' ? type : ''
    const statusFilter = ['done', 'failed', 'canceled'].includes(status) ? status : ''
    const records = filterRecords(all, { range, provider, presetId, type: typeFilter })
      .filter((record) => !statusFilter || record.status === statusFilter)
    const ordered = [...records].sort((a, b) => b.ts - a.ts)
    const start = Math.max(0, Math.round(Number(offset) || 0))
    const size = Math.min(500, Math.max(1, Math.round(Number(limit) || 50)))
    const items = ordered.slice(start, start + size)
    return { ok: true, items, total: ordered.length, hasMore: start + items.length < ordered.length }
  }

  const CSV_COLUMNS = ['ts', 'type', 'provider', 'status', 'presetId', 'tool', 'device', 'coldStart',
    'provisionMs', 'queueWaitMs', 'downloadMs', 'loadMs', 'inferMs', 'execMs', 'totalMs', 'peakVramMb', 'errorCode',
    'transferMs', 'pollOverheadMs', 'workerOverheadMs', 'persistMs']

  function csvCell(value) {
    if (value === null || value === undefined) return ''
    const text = String(value)
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
  }

  async function exportTraces({ format = 'json', range = 'all', provider = '', presetId = '' } = {}) {
    const all = await loadRecords()
    const records = filterRecords(all, { range, provider, presetId }).slice(-MAX_EXPORT_ROWS)
    if (format === 'csv') {
      const lines = [CSV_COLUMNS.join(',')]
      for (const record of records) {
        lines.push(CSV_COLUMNS.map((column) => csvCell(column === 'ts' ? new Date(record.ts).toISOString() : record[column])).join(','))
      }
      return { format: 'csv', body: `${lines.join('\n')}\n`, filename: `aigc-studio-traces-${monthKeyOf()}.csv` }
    }
    const body = records.map((record) => JSON.stringify(record)).join('\n')
    return {
      format: 'json',
      body: body ? `${body}\n` : '',
      filename: `aigc-studio-traces-${monthKeyOf()}.jsonl`,
    }
  }

  async function clearTraces() {
    if (!enabled) return { ok: true, removed: 0 }
    await writing.catch(() => {})
    const { current, archives } = await listFiles()
    let removed = 0
    for (const path of [...archives, ...(current ? [current] : [])]) {
      try {
        await unlink(path)
        removed += 1
      } catch (error) {
        debug('trace_clear_failed', `${path} ${error?.message ?? error}`)
      }
    }
    cache = null
    cachedSignature = ''
    return { ok: true, removed }
  }

  return {
    enabled,
    dir,
    file,
    recordSession,
    recordRun,
    querySummary,
    queryRuns,
    exportTraces,
    clearTraces,
    /** 等待在飞的追加写落盘（测试与「清空前」使用）。 */
    flush: () => writing,
  }
}

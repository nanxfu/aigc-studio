/**
 * 性能看板的纯逻辑：时长 / 体积格式化、分段耗时归一、排行与矩阵派生。
 *
 * 与渲染解耦（可在 Node 里直接断言），所有函数对缺失字段宽容：
 * 旧 Host 或样本不足时返回 null / 空数组，由组件决定展示「—」还是空态。
 */

const PHASE_KEYS = ['queueWaitMs', 'downloadMs', 'loadMs', 'inferMs']

/**
 * 严格数值读取：`Number(null)` / `Number('')` 都是 0，会把「没有数据」误读成「耗时 0」。
 * 空值、布尔、非数字字符串一律返回 null，由调用方展示「—」。
 */
function numericOf(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const number = Number(value)
    return Number.isFinite(number) ? number : null
  }
  return null
}

/** 毫秒 → 人类可读（1.2s / 1m 28s / 2h 5m）。null / 非有限值 → '—'。 */
export function formatDurationMs(value) {
  const ms = numericOf(value)
  if (ms === null || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)}ms`
  const seconds = ms / 1000
  if (seconds < 60) return `${Math.round(seconds * 10) / 10}s`
  const totalSeconds = Math.round(seconds)
  if (totalSeconds < 3600) {
    const minutes = Math.floor(totalSeconds / 60)
    const rest = totalSeconds % 60
    return rest ? `${minutes}m ${rest}s` : `${minutes}m`
  }
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.round((totalSeconds % 3600) / 60)
  return minutes ? `${hours}h ${minutes}m` : `${hours}h`
}

/** 字节 → KB / MB / GB（保留 0–1 位小数）。 */
export function formatBytes(value) {
  const bytes = numericOf(value)
  if (bytes === null || bytes < 0) return '—'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${Math.round(kb)} KB`
  const mb = kb / 1024
  if (mb < 1024) return `${Math.round(mb * 10) / 10} MB`
  return `${Math.round((mb / 1024) * 100) / 100} GB`
}

/** 百分比（0–100 的一位小数）；无效输入返回 '—'。 */
export function formatPercent(value) {
  const number = numericOf(value)
  if (number === null) return '—'
  return `${Math.round(number * 10) / 10}%`
}

/**
 * 把一个后端的分段平均值归一为堆叠条数据。
 *
 * 四段之外的余量（例如总耗时里的产物回传 / 落盘）归入 `other`，保证总和等于 totalMs；
 * totalMs 缺失时按四段之和计算，other 为 0。
 *
 * @param {{queueWaitMs?:number|null,downloadMs?:number|null,loadMs?:number|null,inferMs?:number|null,totalMs?:number|null}} row
 * @returns {{segments: Array<{key:'queue'|'download'|'load'|'infer'|'other', ms:number, ratio:number}>, totalMs:number}|null}
 */
export function phaseSegmentsOf(row) {
  if (!row || typeof row !== 'object') return null
  const values = PHASE_KEYS.map((key) => {
    const number = Number(row[key])
    return Number.isFinite(number) && number > 0 ? number : 0
  })
  const sum = values.reduce((acc, value) => acc + value, 0)
  const declared = numericOf(row.totalMs)
  const totalMs = declared !== null && declared > 0 ? Math.max(declared, sum) : sum
  if (totalMs <= 0) return null
  const other = Math.max(0, totalMs - sum)
  const segments = [
    { key: 'queue', ms: values[0] },
    { key: 'download', ms: values[1] },
    { key: 'load', ms: values[2] },
    { key: 'infer', ms: values[3] },
    { key: 'other', ms: other },
  ]
    .filter((segment) => segment.ms > 0)
    .map((segment) => ({ ...segment, ratio: segment.ms / totalMs }))
  return { segments, totalMs }
}

/** 单个事件记录的分段（明细表迷你条）；全 0 返回空数组。 */
export function recordSegmentsOf(record) {
  if (!record || record.type === 'session') return []
  const phase = phaseSegmentsOf({
    queueWaitMs: record.queueWaitMs,
    downloadMs: record.downloadMs,
    loadMs: record.loadMs,
    inferMs: record.inferMs,
    totalMs: record.totalMs,
  })
  return phase ? phase.segments : []
}

/** 错误码 → 本地化文案键（未知码回退 unknown）。 */
export function errorKeyOf(code) {
  const text = typeof code === 'string' ? code.trim() : ''
  const known = new Set([
    'queue_timeout', 'tunnel_timeout', 'health_failed', 'session_ended', 'session_timeout',
    'session_absent', 'oom', 'load_failed', 'model_gated', 'worker_unreachable',
    'worker_unauthorized', 'generate_timeout', 'generate_failed', 'empty_result',
    'capability_missing', 'push_failed', 'auth_required', 'remote_error',
  ])
  return known.has(text) ? `settings.stats.error.${text}` : 'settings.stats.error.unknown'
}

/** 常用组合排行：按次数取前 N，附展示用 provider / preset 文本。 */
export function rankRowsOf(summary, limit = 5) {
  const byModel = Array.isArray(summary?.byModel) ? summary.byModel : []
  return byModel
    .filter((row) => row && row.runs > 0)
    .slice(0, Math.max(1, limit))
    .map((row) => ({
      provider: row.provider || '—',
      presetId: row.presetId || '—',
      runs: row.runs,
      p50TotalMs: row.p50TotalMs,
      coldRate: row.coldRate,
      successRate: row.successRate,
    }))
}

const MATRIX_COLUMNS = [
  'runs', 'successRate', 'p50TotalMs', 'p95TotalMs', 'p50ColdMs', 'p50WarmMs',
  'avgLoadMs', 'avgInferMs', 'peakVramMb',
]

/** 宽屏矩阵行（Provider × 模型），可按列排序。 */
export function matrixRowsOf(summary, sortKey = 'runs', direction = 'desc') {
  const rows = Array.isArray(summary?.byModel) ? [...summary.byModel] : []
  const key = MATRIX_COLUMNS.includes(sortKey) ? sortKey : 'runs'
  const sign = direction === 'asc' ? 1 : -1
  rows.sort((a, b) => {
    const av = numericOf(a?.[key])
    const bv = numericOf(b?.[key])
    const aValid = av !== null
    const bValid = bv !== null
    if (!aValid && !bValid) return 0
    if (!aValid) return 1
    if (!bValid) return -1
    return (av - bv) * sign
  })
  return rows
}

export const STATS_MATRIX_COLUMNS = Object.freeze(MATRIX_COLUMNS)

/**
 * 趋势图数据：按天补齐（范围内无记录的日子补 0），只保留有记录的日期区间。
 *
 * @param {Array<{day:string,ok:number,fail:number,sessions:number,medianTotalMs:number|null}>} dailyTrend
 * @param {number} maxDays 上限（避免「全部」范围撑出数百根柱子）
 */
export function trendPointsOf(dailyTrend, maxDays = 60) {
  const rows = Array.isArray(dailyTrend) ? dailyTrend.filter((row) => row && /^\d{4}-\d{2}-\d{2}$/.test(row.day)) : []
  if (rows.length === 0) return []
  const sorted = [...rows].sort((a, b) => (a.day < b.day ? -1 : 1))
  const trimmed = sorted.slice(-Math.max(1, maxDays))
  return trimmed.map((row) => ({
    day: row.day,
    ok: Number(row.ok) || 0,
    fail: Number(row.fail) || 0,
    sessions: Number(row.sessions) || 0,
    medianTotalMs: numericOf(row.medianTotalMs),
  }))
}

/** KPI 卡的成功率配色档位：>=95 good，<80 warn，其余中性。 */
export function rateTone(rate) {
  const number = numericOf(rate)
  if (number === null) return ''
  if (number >= 95) return 'is-good'
  if (number < 80) return 'is-warn'
  return ''
}

/** 汇总是否为空（没有任何唤醒 / 生图记录）。 */
export function isSummaryEmpty(summary) {
  const kpis = summary?.kpis
  if (!kpis) return true
  return (Number(kpis.runs) || 0) === 0 && (Number(kpis.sessions) || 0) === 0
}

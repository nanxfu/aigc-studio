/**
 * 性能看板的纯逻辑：时长 / 体积格式化、分段耗时归一、排行与矩阵派生。
 *
 * 与渲染解耦（可在 Node 里直接断言），所有函数对缺失字段宽容：
 * 旧 Host 或样本不足时返回 null / 空数组，由组件决定展示「—」还是空态。
 */

import { PUBLIC_PRESETS } from '../../shared/model-catalog.js'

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
 * 旧版本本机 GPU 记录没有 `inferMs`（桥接层尚未回传单张耗时），但 `execMs` 是实测值。
 * 对这类记录用 `execMs - downloadMs - loadMs` 回退，避免把整段 GPU 计算误归入 `other`。
 * 其他来源仍严格使用已上报字段，不用执行耗时猜测推理耗时。
 *
 * @param {{provider?:string,queueWaitMs?:number|null,downloadMs?:number|null,loadMs?:number|null,inferMs?:number|null,execMs?:number|null,totalMs?:number|null}} row
 * @returns {{segments: Array<{key:'queue'|'download'|'load'|'infer'|'other', ms:number, ratio:number}>, totalMs:number}|null}
 */
const SELF_HOSTED_GPU_PROVIDERS = new Set([
  'local-gpu', 'vast', 'salad', 'kaggle', 'colab', 'private-worker',
])

export function phaseSegmentsOf(row) {
  if (!row || typeof row !== 'object') return null
  const values = PHASE_KEYS.map((key) => {
    const number = Number(row[key])
    return Number.isFinite(number) && number > 0 ? number : 0
  })
  const execMs = numericOf(row.execMs)
  if (
    SELF_HOSTED_GPU_PROVIDERS.has(row.provider)
    && values[3] === 0
    && execMs !== null
    && execMs > 0
  ) {
    values[3] = Math.max(0, execMs - values[1] - values[2])
  }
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
    execMs: record.execMs,
    totalMs: record.totalMs,
    provider: record.provider,
  })
  return phase ? phase.segments : []
}

const ERROR_CODE_ALIASES = {
  generation_failed: 'generate_failed',
}

/** 错误码 → 本地化文案键（未知码回退 unknown）。 */
export function errorKeyOf(code) {
  const raw = typeof code === 'string' ? code.trim() : ''
  const text = ERROR_CODE_ALIASES[raw] ?? raw
  const stageCodes = new Set([
    'credentials_invalid', 'api_rate_limited', 'quota_exceeded', 'provider_network_error',
    'instance_allocation_failed', 'script_build_failed', 'script_push_failed', 'slug_conflict',
    'remote_start_failed', 'remote_start_timeout', 'dependency_install_failed',
    'dependency_install_timeout', 'cleanup_failed', 'tunnel_unreachable',
    'missing_runtime', 'model_load_failed', 'sd_server_crash', 'local_model_missing',
    'model_unregistered', 'insufficient_disk', 'disk_probe_failed', 'gpu_not_detected',
    'device_probe_failed', 'path_permission_denied',
  ])
  if (stageCodes.has(text)) return `error.code.${text}`
  const known = new Set([
    'queue_timeout', 'tunnel_timeout', 'health_failed', 'session_ended', 'session_timeout',
    'provision_timeout', 'session_absent', 'oom', 'load_failed', 'model_gated', 'gpu_unavailable',
    'video_worker_unsupported', 'disposed', 'worker_unreachable', 'worker_unauthorized',
    'generate_timeout', 'generate_failed', 'empty_result', 'capability_missing', 'push_failed',
    'auth_required', 'remote_error',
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

const MODEL_LABELS = new Map(
  PUBLIC_PRESETS.filter((preset) => preset && preset.id).map((preset) => [
    preset.id,
    preset.label || preset.short || preset.id,
  ]),
)

/**
 * 模型 id → 产品名（与模型选择卡一致）。
 * 账本里存的是稳定 id（`z-image-turbo`），看板面向用户展示的应是「Z-Image Turbo」；
 * 未知 id（旧版本已下线 / 云端预设）原样回退，不凭空造名。
 */
export function presetLabelOf(id) {
  const text = typeof id === 'string' ? id.trim() : ''
  if (!text) return '—'
  return MODEL_LABELS.get(text) ?? text
}

/**
 * Provider 筛选候选：取「当前范围」的 byProvider 排行。
 *
 * 关键点：汇总请求带着 `provider` 过滤，返回的 byProvider 只剩当前那一个来源，
 * 直接用它会得到只有一个选项的下拉框，切不回其它来源。候选必须在未过滤的汇总里取，
 * 组件因此单独拉一份不带 provider 的汇总喂给这里。
 *
 * @param {object|null} unfilteredSummary 不带 provider 过滤的汇总
 * @param {string} selected 当前选中值（即使暂时不在榜单里也保留）
 * @returns {Array<{ id: string, runs: number }>}
 */
export function providerOptionsOf(unfilteredSummary, selected = '') {
  const rows = Array.isArray(unfilteredSummary?.byProvider) ? unfilteredSummary.byProvider : []
  const seen = new Set()
  const options = []
  for (const row of rows) {
    const id = row && typeof row.provider === 'string' ? row.provider : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    options.push({ id, runs: Number(row.runs) || 0 })
  }
  const chosen = typeof selected === 'string' ? selected.trim() : ''
  if (chosen && !seen.has(chosen)) options.unshift({ id: chosen, runs: 0 })
  return options
}

const ERROR_SEVERITY = new Map([
  ['oom', 0], ['load_failed', 1], ['model_gated', 2], ['generate_failed', 3], ['empty_result', 4],
  ['gpu_unavailable', 5], ['video_worker_unsupported', 6], ['health_failed', 7],
  ['queue_timeout', 8], ['tunnel_timeout', 9], ['provision_timeout', 10], ['session_timeout', 11],
  ['session_ended', 12], ['session_absent', 13], ['generate_timeout', 14], ['push_failed', 15],
  ['worker_unreachable', 16], ['worker_unauthorized', 17], ['capability_missing', 18],
  ['auth_required', 19], ['disposed', 20], ['remote_error', 21],
])

/**
 * 失败诊断排序：先按次数降序，同次数时按「越接近显存 / 加载这类根因越靠前」。
 * 后端已按次数排过序，这里只补一个稳定的同分次序，避免图表顺序随机。
 */
export function errorRowsOf(errorDistribution) {
  const rows = Array.isArray(errorDistribution) ? errorDistribution.filter((row) => row && row.count > 0) : []
  return [...rows].sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count
    const sa = ERROR_SEVERITY.get(ERROR_CODE_ALIASES[a.errorCode] ?? a.errorCode) ?? 99
    const sb = ERROR_SEVERITY.get(ERROR_CODE_ALIASES[b.errorCode] ?? b.errorCode) ?? 99
    return sa - sb
  })
}

/**
 * 失败诊断展示聚合：把同展示文案（例如 session + run 的同一错误码，或多个未收录错误码同落到「未知错误」）
 * 合并为单行计数，避免图表出现多行同名条形；原始错误码明细保留在 detail 供悬停排查。
 */
export function aggregateErrorRows(errorDistribution, labelOf) {
  const rows = errorRowsOf(errorDistribution)
  const merged = new Map()
  for (const row of rows) {
    const code = ERROR_CODE_ALIASES[row.errorCode] ?? row.errorCode ?? ''
    const label = typeof labelOf === 'function' ? labelOf(code) : code
    const key = label || code || 'unknown'
    let bucket = merged.get(key)
    if (!bucket) {
      bucket = {
        key,
        errorCode: code,
        label,
        count: 0,
        codes: new Map(),
      }
      merged.set(key, bucket)
    }
    bucket.count += row.count
    const codeTag = row.type ? `${code || 'unknown'} (${row.type})` : (code || 'unknown')
    bucket.codes.set(codeTag, (bucket.codes.get(codeTag) ?? 0) + row.count)
  }
  return errorRowsOf([...merged.values()]).map((entry) => ({
    key: entry.key,
    errorCode: entry.errorCode,
    label: entry.label,
    count: entry.count,
    detail: [...entry.codes.entries()].map(([tag, count]) => `${tag}: ${count}`).join(' · '),
  }))
}

/**
 * 失败次数提示的语义档位：占比 ≥20% 抬为橙色，避免把零星失败染成警报色。
 */
export function failureTone(kpis) {
  const failed = numericOf(kpis?.failed)
  const runs = numericOf(kpis?.runs)
  if (!failed || failed <= 0) return ''
  if (runs && runs > 0 && failed / runs >= 0.2) return 'is-warn'
  return ''
}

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

/**
 * 基于本机历史运行账本提取当前算力/模型的参考耗时（p50 / p95）。
 * 样本不足（< 2 次）或字段缺失时返回 null，绝不捏造估时。
 *
 * @param {object|null} summary fetchTracesSummary 返回的汇总对象
 * @param {{ provider?: string, presetId?: string, cold?: boolean }} [query]
 * @returns {{ p50Ms: number, p95Ms: number|null, runs: number }|null}
 */
export function typicalDurationOf(summary, { provider = '', presetId = '', cold = false } = {}) {
  if (!summary || typeof summary !== 'object') return null
  const byModel = Array.isArray(summary.byModel) ? summary.byModel : []
  const byProvider = Array.isArray(summary.byProvider) ? summary.byProvider : []
  const modelRow = provider && presetId
    ? byModel.find((row) => row && row.provider === provider && row.presetId === presetId && Number(row.runs) >= 2)
    : null
  const providerRow = provider
    ? byProvider.find((row) => row && row.provider === provider && Number(row.runs) >= 2)
    : null
  const row = modelRow || providerRow
  if (!row) return null
  const primary = cold
    ? numericOf(row.p50ColdMs) ?? numericOf(row.p50TotalMs)
    : numericOf(row.p50WarmMs) ?? numericOf(row.p50TotalMs)
  if (primary === null || primary < 1000) return null
  const p95 = numericOf(row.p95TotalMs)
  return {
    p50Ms: primary,
    p95Ms: p95 !== null && p95 >= primary ? p95 : null,
    runs: Number(row.runs) || 0,
  }
}

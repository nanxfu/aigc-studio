/**
 * 纯 React SVG 图表（不引入图表库）。
 *
 * 三个组件：
 *  - `StatsPhaseBars`：按后端横向堆叠条（排队 / 下载 / 加载 / 推理 / 其他），悬停显示精确值；
 *  - `StatsTrendChart`：每日成功 / 失败柱 + 中位耗时折线；
 *  - `StatsErrorBars`：失败错误码横向条形 + 中文可读解释。
 *
 * 配色只由 stats.css 的 `.ofs-stats-seg-*` 决定（同一套灰阶阶梯 + 推理绿 + 失败红），
 * 组件里不再内联颜色，浅 / 深色主题与图例天然一致；
 * 图表只在数据变化时重算，不做动画绘制，`prefers-reduced-motion` 下没有任何过渡。
 */

import React from 'react'

import { formatDurationMs, phaseSegmentsOf } from '../../../logic/stats.js'

const PHASE_ORDER = ['queue', 'download', 'load', 'infer', 'other']

const PHASE_LABEL_KEYS = {
  queue: 'settings.stats.phase.queue',
  download: 'settings.stats.phase.download',
  load: 'settings.stats.phase.load',
  infer: 'settings.stats.phase.infer',
  other: 'settings.stats.phase.other',
}

const PROVIDER_LABELS = {
  kaggle: 'Kaggle',
  colab: 'Colab',
  salad: 'Salad',
  vast: 'Vast.ai',
  'local-gpu': 'Local GPU',
  'private-worker': 'Worker',
  'cloud-api': 'Cloud API',
}

export function providerLabelOf(id) {
  return PROVIDER_LABELS[id] ?? (id ? String(id) : '—')
}

/**
 * 横向堆叠条。每个后端一行：行首是来源标签，行尾是平均总耗时。
 *
 * @param {{ rows: Array<object>, t: Function }} props
 */
export function StatsPhaseBars({ rows = [], t }) {
  const list = Array.isArray(rows) ? rows.filter((row) => row && row.count > 0) : []
  const prepared = list
    .map((row) => ({ row, phase: phaseSegmentsOf(row) }))
    .filter((item) => item.phase)
  if (prepared.length === 0) {
    return <p className="ofs-stats-note">{t('settings.stats.phase.empty')}</p>
  }
  const aria = list
    .map((row) => `${providerLabelOf(row.provider)}: ${formatDurationMs(row.totalMs)}`)
    .join('; ')
  return (
    <div className="ofs-stats">
      <div className="ofs-stats-chart-legend" role="list">
        {PHASE_ORDER.map((key) => (
          <span key={key} role="listitem" className="ofs-stats-legend-item">
            <i aria-hidden="true" className={`ofs-stats-swatch is-${key}`} />
            {t(PHASE_LABEL_KEYS[key])}
          </span>
        ))}
      </div>
      <div className="ofs-stats-phase-rows" role="img" aria-label={aria}>
        {prepared.map(({ row, phase }) => (
          <div key={row.provider} className="ofs-stats-phase-row">
            <span className="ofs-stats-phase-label" title={row.provider}>
              {providerLabelOf(row.provider)}
            </span>
            <div className="ofs-stats-phase-track">
              {phase.segments.map((segment) => (
                <span
                  key={segment.key}
                  className={`ofs-stats-phase-seg is-${segment.key}`}
                  style={{ width: `${Math.max(segment.ratio * 100, 0.6)}%` }}
                  title={`${t(PHASE_LABEL_KEYS[segment.key])} · ${formatDurationMs(segment.ms)} · ${Math.round(segment.ratio * 100)}%`}
                />
              ))}
            </div>
            <span className="ofs-stats-phase-total">{formatDurationMs(phase.totalMs)}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

/**
 * 双轨趋势：柱 = 每日成功 / 失败；折线 = 每日中位生图耗时。
 *
 * @param {{ points: Array<object>, t: Function, height?: number }} props
 */
export function StatsTrendChart({ points = [], t, height = 132 }) {
  const rows = Array.isArray(points) ? points : []
  if (rows.length === 0) {
    return <p className="ofs-stats-note">{t('settings.stats.trend.empty')}</p>
  }
  const width = 560
  const padLeft = 22
  const padRight = 40
  const padTop = 12
  const padBottom = 30
  const plotWidth = width - padLeft - padRight
  const plotHeight = height - padTop - padBottom
  const maxCount = Math.max(1, ...rows.map((row) => row.ok + row.fail))
  const medians = rows.map((row) => row.medianTotalMs).filter((value) => Number.isFinite(value))
  const maxMedian = medians.length ? Math.max(...medians) : 0
  const slot = plotWidth / rows.length
  const barWidth = Math.max(2, Math.min(14, slot * 0.56))
  const base = padTop + plotHeight
  const medianY = (value) => base - (maxMedian > 0 ? (value / maxMedian) * plotHeight : 0)
  const linePoints = rows
    .map((row, index) => {
      if (!Number.isFinite(row.medianTotalMs)) return null
      const x = padLeft + slot * index + slot / 2
      return `${x.toFixed(1)},${medianY(row.medianTotalMs).toFixed(1)}`
    })
    .filter(Boolean)
    .join(' ')
  const labelStep = Math.max(1, Math.ceil(rows.length / 5))
  const dots = rows
    .map((row, index) => (
      Number.isFinite(row.medianTotalMs)
        ? { x: padLeft + slot * index + slot / 2, y: medianY(row.medianTotalMs), day: row.day, ms: row.medianTotalMs }
        : null
    ))
    .filter(Boolean)
  return (
    <div className="ofs-stats-trend">
      <svg
        className="ofs-stats-chart"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={t('settings.stats.trend.title')}
      >
        {[0, 0.5, 1].map((fraction) => (
          <line
            key={fraction}
            className="is-grid"
            x1={padLeft}
            y1={padTop + plotHeight * fraction}
            x2={width - padRight}
            y2={padTop + plotHeight * fraction}
          />
        ))}
        <line className="is-axis" x1={padLeft} y1={base} x2={width - padRight} y2={base} />
        <line className="is-axis" x1={width - padRight} y1={padTop} x2={width - padRight} y2={base} />
        <text className="is-count" x={padLeft - 6} y={padTop + 4} textAnchor="end">{maxCount}</text>
        <text className="is-count" x={padLeft - 6} y={base + 3} textAnchor="end">0</text>
        {maxMedian > 0 ? (
          <text className="is-latency" x={width - padRight + 6} y={padTop + 4} textAnchor="start">{formatDurationMs(maxMedian)}</text>
        ) : null}
        {rows.map((row, index) => {
          const x = padLeft + slot * index + slot / 2 - barWidth / 2
          const okHeight = (row.ok / maxCount) * plotHeight
          const failHeight = (row.fail / maxCount) * plotHeight
          return (
            <g key={row.day}>
              {row.ok > 0 ? (
                <rect
                  className="ofs-stats-bar ofs-stats-seg-ok"
                  x={x}
                  y={base - okHeight}
                  width={barWidth}
                  height={okHeight}
                  rx={Math.min(2, barWidth / 2)}
                >
                  <title>{`${row.day} · ${t('settings.stats.trend.ok')} ${row.ok}`}</title>
                </rect>
              ) : null}
              {row.fail > 0 ? (
                <rect
                  className="ofs-stats-bar ofs-stats-seg-fail"
                  x={x}
                  y={base - okHeight - failHeight}
                  width={barWidth}
                  height={failHeight}
                  rx={Math.min(2, barWidth / 2)}
                >
                  <title>{`${row.day} · ${t('settings.stats.trend.fail')} ${row.fail}`}</title>
                </rect>
              ) : null}
              {index % labelStep === 0 ? (
                <text className="is-date" x={padLeft + slot * index + slot / 2} y={height - 6} textAnchor="middle">
                  {row.day.slice(5)}
                </text>
              ) : null}
            </g>
          )
        })}
        {linePoints ? <polyline className="ofs-stats-line" points={linePoints} /> : null}
        {dots.map((dot) => (
          <circle key={dot.day} className="ofs-stats-dot" cx={dot.x} cy={dot.y} r={2.2}>
            <title>{`${dot.day} · ${t('settings.stats.trend.median')} ${formatDurationMs(dot.ms)}`}</title>
          </circle>
        ))}
      </svg>
    </div>
  )
}

/**
 * 失败诊断横向条形：每个错误码一行，宽度按占比。
 *
 * @param {{ rows: Array<{errorCode:string,count:number,label:string}>, t: Function }} props
 */
export function StatsErrorBars({ rows = [], t }) {
  const list = Array.isArray(rows) ? rows.filter((row) => row && row.count > 0) : []
  if (list.length === 0) {
    return <p className="ofs-stats-note">{t('settings.stats.wide.errorsEmpty')}</p>
  }
  const max = Math.max(...list.map((row) => row.count))
  const total = list.reduce((sum, row) => sum + row.count, 0)
  return (
    <div className="ofs-stats-error-list">
      {list.map((row) => (
        <div key={row.key ?? `${row.errorCode}-${row.type ?? ''}`} className="ofs-stats-error-row">
          <span className="ofs-stats-error-name" title={row.detail || row.errorCode}>{row.label}</span>
          <span className="ofs-stats-error-bar">
            <span style={{ width: `${Math.max((row.count / max) * 100, 2)}%` }} />
          </span>
          <span className="ofs-stats-error-count">
            {row.count}
            {total > 0 ? <small>{Math.round((row.count / total) * 100)}%</small> : null}
          </span>
        </div>
      ))}
    </div>
  )
}

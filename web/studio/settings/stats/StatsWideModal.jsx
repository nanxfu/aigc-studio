/**
 * 宽屏视图：Provider × 模型矩阵、失败诊断分布、最近运行明细（筛选 + 分页）、
 * 导出脱敏数据与清空本地统计。
 *
 * 键盘可达：Esc 关闭（复用 useFocusTrap），焦点在弹层内循环，关闭后还给触发按钮。
 */

import React from 'react'

import { clearTraces, fetchTracesExport, fetchTracesRuns } from '../../../api/resources.js'
import { useFocusTrap } from '../../hooks/useFocusTrap.js'
import {
  STATS_MATRIX_COLUMNS,
  errorRowsOf,
  errorKeyOf,
  formatDurationMs,
  formatPercent,
  matrixRowsOf,
  presetLabelOf,
  recordSegmentsOf,
  rateTone,
} from '../../../logic/stats.js'
import { StatsErrorBars, providerLabelOf } from './StatsCharts.jsx'

const PAGE_SIZE = 25
const TYPE_OPTIONS = ['all', 'session', 'run']
const STATUS_OPTIONS = ['', 'done', 'failed', 'canceled']

const COLUMN_LABEL_KEYS = {
  runs: 'settings.stats.rank.runs',
  successRate: 'settings.stats.rank.successRate',
  p50TotalMs: 'settings.stats.rank.p50',
  p95TotalMs: 'settings.stats.wide.col.p95',
  p50ColdMs: 'settings.stats.wide.col.coldP50',
  p50WarmMs: 'settings.stats.wide.col.warmP50',
  avgLoadMs: 'settings.stats.phase.load',
  avgInferMs: 'settings.stats.phase.infer',
  peakVramMb: 'settings.stats.wide.col.vram',
}

function shortTime(ts) {
  const value = Number(ts)
  if (!Number.isFinite(value)) return '—'
  const date = new Date(value)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function MiniBar({ segments }) {
  if (!segments.length) return <span className="ofs-stats-note">—</span>
  return (
    <span className="ofs-stats-mini-bar" aria-hidden="true">
      {segments.map((segment) => (
        <span
          key={segment.key}
          className={`is-${segment.key}`}
          style={{ width: `${Math.max(segment.ratio * 100, 2)}%` }}
        />
      ))}
    </span>
  )
}

/**
 * @param {{
 *   t: Function,
 *   summary: object|null,
 *   range: string,
 *   provider: string,
 *   telemetryEnabled: boolean,
 *   onClose: () => void,
 *   onCleared?: () => void,
 *   showToast?: (message: string) => void,
 *   returnFocusRef?: object,
 * }} props
 */
export function StatsWideModal({
  t, summary, range, provider, telemetryEnabled, onClose, onCleared = null, showToast = null, returnFocusRef = null,
}) {
  const panelRef = React.useRef(null)
  const closeRef = React.useRef(null)
  useFocusTrap({ panelRef, initialFocusRef: closeRef, onClose, returnFocusRef })

  const [sortKey, setSortKey] = React.useState('runs')
  const [sortDir, setSortDir] = React.useState('desc')
  const [type, setType] = React.useState('all')
  const [statusFilter, setStatusFilter] = React.useState('')
  const [offset, setOffset] = React.useState(0)
  const [page, setPage] = React.useState({ status: 'loading', items: [], total: 0, hasMore: false })
  const [exporting, setExporting] = React.useState('')
  const [confirming, setConfirming] = React.useState(false)
  const [clearing, setClearing] = React.useState(false)
  const [notice, setNotice] = React.useState(null)
  const [reloadKey, setReloadKey] = React.useState(0)

  React.useEffect(() => {
    let alive = true
    setPage((previous) => ({ ...previous, status: 'loading' }))
    fetchTracesRuns({ range, type, provider, status: statusFilter, limit: PAGE_SIZE, offset }).then((result) => {
      if (!alive) return
      if (result?.ok && result.data) {
        setPage({
          status: 'ready',
          items: Array.isArray(result.data.items) ? result.data.items : [],
          total: Number(result.data.total) || 0,
          hasMore: result.data.hasMore === true,
        })
        return
      }
      setPage({ status: 'error', items: [], total: 0, hasMore: false })
    })
    return () => {
      alive = false
    }
  }, [range, type, provider, statusFilter, offset, reloadKey])

  // 切换筛选后回到第一页，避免停留在越界 offset。
  React.useEffect(() => {
    setOffset(0)
  }, [range, type, provider, statusFilter])

  const matrixRows = React.useMemo(() => matrixRowsOf(summary, sortKey, sortDir), [summary, sortKey, sortDir])
  const errorRows = React.useMemo(() => {
    return errorRowsOf(summary?.errorDistribution).map((row) => ({ ...row, label: t(errorKeyOf(row.errorCode)) }))
  }, [summary, t])
  const pages = Math.max(1, Math.ceil(page.total / PAGE_SIZE))
  const currentPage = Math.floor(offset / PAGE_SIZE) + 1

  function toggleSort(key) {
    if (!STATS_MATRIX_COLUMNS.includes(key)) return
    if (sortKey === key) setSortDir((value) => (value === 'desc' ? 'asc' : 'desc'))
    else {
      setSortKey(key)
      setSortDir('desc')
    }
  }

  async function runExport(format) {
    if (exporting) return
    setExporting(format)
    setNotice(null)
    const result = await fetchTracesExport({ format, range, provider })
    setExporting('')
    if (!result?.ok || !result.blob) {
      setNotice({ tone: 'error', text: t('settings.stats.wide.exportFailed') })
      return
    }
    try {
      const url = URL.createObjectURL(result.blob)
      const link = document.createElement('a')
      link.href = url
      link.download = result.filename
      document.body.appendChild(link)
      link.click()
      link.remove()
      setTimeout(() => URL.revokeObjectURL(url), 2000)
      setNotice({ tone: 'ok', text: t('settings.stats.wide.exported').replace('{name}', result.filename) })
    } catch {
      setNotice({ tone: 'error', text: t('settings.stats.wide.exportFailed') })
    }
  }

  async function runClear() {
    if (clearing) return
    setClearing(true)
    const result = await clearTraces()
    setClearing(false)
    setConfirming(false)
    if (result?.ok) {
      setNotice({ tone: 'ok', text: t('settings.stats.wide.cleared') })
      showToast?.(t('settings.stats.wide.cleared'))
      setReloadKey((key) => key + 1)
      onCleared?.()
      return
    }
    setNotice({ tone: 'error', text: t('settings.stats.wide.clearFailed') })
  }

  const telemetryText = telemetryEnabled
    ? t('settings.stats.wide.telemetryOn')
    : t('settings.stats.wide.telemetryOff')

  return (
    <div className="ofs-stats-wide" role="presentation" onClick={onClose}>
      <div
        className="ofs-stats-wide-panel"
        role="dialog"
        aria-modal="true"
        aria-label={t('settings.stats.wide.title')}
        ref={panelRef}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="ofs-stats-wide-head">
          <h2 className="ofs-stats-wide-title">{t('settings.stats.wide.title')}</h2>
          <span className="ofs-grow" />
          <button
            ref={closeRef}
            type="button"
            className="ofs-icon-btn"
            onClick={onClose}
            aria-label={t('settings.stats.wide.close')}
            title={t('settings.stats.wide.close')}
          >
            <span aria-hidden="true">✕</span>
          </button>
        </header>

        <div className="ofs-stats-wide-body">
          <section className="ofs-stats-card">
            <div className="ofs-stats-card-head">
              <h3 className="ofs-stats-card-title">{t('settings.stats.wide.matrix')}</h3>
              <span className="ofs-stats-card-hint">{t('settings.stats.wide.matrixHint')}</span>
            </div>
            {matrixRows.length === 0 ? (
              <p className="ofs-stats-note">{t('settings.stats.rank.empty')}</p>
            ) : (
              <div className="ofs-stats-scroll">
                <table className="ofs-stats-table">
                  <thead>
                    <tr>
                      <th>{t('settings.stats.rank.provider')}</th>
                      <th>{t('settings.stats.rank.model')}</th>
                      {STATS_MATRIX_COLUMNS.map((column) => (
                        <th
                          key={column}
                          className="ofs-stats-sortable"
                          aria-sort={sortKey === column ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
                        >
                          <button
                            type="button"
                            className={sortKey === column ? 'is-active' : undefined}
                            onClick={() => toggleSort(column)}
                          >
                            {t(COLUMN_LABEL_KEYS[column])}
                            {sortKey === column
                              ? <span className="ofs-stats-sort-arrow" aria-hidden="true">{sortDir === 'asc' ? '↑' : '↓'}</span>
                              : null}
                          </button>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {matrixRows.map((row) => (
                      <tr key={`${row.provider}|${row.presetId}`}>
                        <td className="is-strong">{providerLabelOf(row.provider)}</td>
                        <td className="is-model" title={row.presetId}>{presetLabelOf(row.presetId)}</td>
                        <td>{row.runs}</td>
                        <td className={rateTone(row.successRate)}>{formatPercent(row.successRate)}</td>
                        <td className="is-strong">{formatDurationMs(row.p50TotalMs)}</td>
                        <td>{formatDurationMs(row.p95TotalMs)}</td>
                        <td>{formatDurationMs(row.p50ColdMs)}</td>
                        <td>{formatDurationMs(row.p50WarmMs)}</td>
                        <td>{formatDurationMs(row.avgLoadMs)}</td>
                        <td>{formatDurationMs(row.avgInferMs)}</td>
                        <td>{row.peakVramMb === null || row.peakVramMb === undefined ? '—' : `${Math.round(row.peakVramMb / 102.4) / 10} GB`}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="ofs-stats-card">
            <div className="ofs-stats-card-head">
              <h3 className="ofs-stats-card-title">{t('settings.stats.wide.errors')}</h3>
            </div>
            <StatsErrorBars rows={errorRows} t={t} />
          </section>

          <section className="ofs-stats-card">
            <div className="ofs-stats-card-head">
              <h3 className="ofs-stats-card-title">{t('settings.stats.wide.recent')}</h3>
              <div className="ofs-stats-toolbar">
                <select
                  className="ofs-stats-select"
                  aria-label={t('settings.stats.wide.col.type')}
                  value={type}
                  onChange={(event) => setType(event.target.value)}
                >
                  {TYPE_OPTIONS.map((option) => (
                    <option key={option} value={option}>
                      {option === 'all'
                        ? t('settings.stats.wide.typeAll')
                        : option === 'session'
                          ? t('settings.stats.wide.typeSession')
                          : t('settings.stats.wide.typeRun')}
                    </option>
                  ))}
                </select>
                <select
                  className="ofs-stats-select"
                  aria-label={t('settings.stats.wide.col.status')}
                  value={statusFilter}
                  onChange={(event) => setStatusFilter(event.target.value)}
                >
                  {STATUS_OPTIONS.map((option) => (
                    <option key={option || 'all'} value={option}>
                      {option
                        ? t(`settings.stats.wide.status${option === 'done' ? 'Done' : option === 'failed' ? 'Failed' : 'Canceled'}`)
                        : t('settings.stats.wide.statusAll')}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            {page.status === 'error' ? (
              <p className="ofs-settings-error" role="alert">{t('settings.stats.loadFailed')}</p>
            ) : page.status === 'loading' ? (
              <p className="ofs-stats-note">{t('settings.stats.loading')}</p>
            ) : page.items.length === 0 ? (
              <p className="ofs-stats-note">{t('settings.stats.wide.noRows')}</p>
            ) : (
              <div className="ofs-stats-scroll">
                <table className="ofs-stats-table">
                  <thead>
                    <tr>
                      <th>{t('settings.stats.wide.col.time')}</th>
                      <th>{t('settings.stats.wide.col.type')}</th>
                      <th>{t('settings.stats.wide.col.provider')}</th>
                      <th>{t('settings.stats.wide.col.target')}</th>
                      <th>{t('settings.stats.wide.col.status')}</th>
                      <th>{t('settings.stats.wide.col.breakdown')}</th>
                      <th>{t('settings.stats.wide.col.total')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {page.items.map((record) => {
                      const isSession = record.type === 'session'
                      const statusKey = record.status === 'failed'
                        ? 'settings.stats.wide.statusFailed'
                        : record.status === 'canceled'
                          ? 'settings.stats.wide.statusCanceled'
                          : 'settings.stats.wide.statusDone'
                      return (
                        <tr key={`${record.ts}-${record.type}-${record.provider}-${record.presetId ?? ''}`}>
                          <td>{shortTime(record.ts)}</td>
                          <td>{isSession ? t('settings.stats.wide.typeSession') : t('settings.stats.wide.typeRun')}</td>
                          <td>{providerLabelOf(record.provider)}</td>
                          <td title={record.presetId || record.device || ''}>
                            {isSession
                              ? (record.device || '—')
                              : `${presetLabelOf(record.presetId)}${record.tool && record.tool !== 'generate' ? ` · ${record.tool}` : ''}`}
                          </td>
                          <td>
                            <span className={`ofs-stats-status is-${record.status === 'failed' ? 'fail' : record.status === 'canceled' ? 'muted' : 'ok'}`}>
                              {t(statusKey)}
                            </span>
                          </td>
                          <td>
                            {isSession
                              ? <MiniBar segments={record.provisionMs ? [{ key: 'load', ms: record.provisionMs, ratio: 1 }] : []} />
                              : <MiniBar segments={recordSegmentsOf(record)} />}
                          </td>
                          <td className="is-strong">
                            {formatDurationMs(isSession ? record.provisionMs : record.totalMs)}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
            <div className="ofs-stats-pager">
              <button
                type="button"
                className="ofs-chip"
                disabled={offset <= 0 || page.status === 'loading'}
                onClick={() => setOffset((value) => Math.max(0, value - PAGE_SIZE))}
              >
                {t('settings.stats.wide.prev')}
              </button>
              <span className="ofs-stats-note">
                {t('settings.stats.wide.page')
                  .replace('{page}', String(currentPage))
                  .replace('{pages}', String(pages))
                  .replace('{total}', String(page.total))}
              </span>
              <button
                type="button"
                className="ofs-chip"
                disabled={!page.hasMore || page.status === 'loading'}
                onClick={() => setOffset((value) => value + PAGE_SIZE)}
              >
                {t('settings.stats.wide.next')}
              </button>
            </div>
          </section>

          {notice ? (
            <p
              className={notice.tone === 'error' ? 'ofs-settings-error' : 'ofs-stats-note'}
              role={notice.tone === 'error' ? 'alert' : 'status'}
            >
              {notice.text}
            </p>
          ) : null}

          {confirming ? (
            <div className="ofs-stats-confirm" role="alert">
              <span>{t('settings.stats.wide.clearConfirm')}</span>
              <button type="button" className="ofs-chip" disabled={clearing} onClick={runClear}>
                {t('settings.stats.wide.clearYes')}
              </button>
              <button type="button" className="ofs-chip" disabled={clearing} onClick={() => setConfirming(false)}>
                {t('settings.stats.wide.clearNo')}
              </button>
            </div>
          ) : null}
        </div>

        <footer className="ofs-stats-wide-foot">
          <span className="ofs-stats-note">{t('settings.stats.wide.privacy')}</span>
          <span className="ofs-grow" />
          <span className="ofs-stats-note">{telemetryText}</span>
          <button type="button" className="ofs-chip" disabled={Boolean(exporting)} onClick={() => runExport('json')}>
            {exporting === 'json' ? '…' : t('settings.stats.wide.exportJson')}
          </button>
          <button type="button" className="ofs-chip" disabled={Boolean(exporting)} onClick={() => runExport('csv')}>
            {exporting === 'csv' ? '…' : t('settings.stats.wide.exportCsv')}
          </button>
          <button
            type="button"
            className="ofs-chip is-danger"
            disabled={confirming || clearing}
            onClick={() => { setConfirming(true); setNotice(null) }}
          >
            {t('settings.stats.wide.clear')}
          </button>
          <button type="button" className="ofs-btn is-primary" onClick={onClose}>
            {t('settings.stats.wide.close')}
          </button>
        </footer>
      </div>
    </div>
  )
}

/**
 * 设置 →「性能与统计」紧凑看板。
 *
 * 数据只在页签可见时拉取（`/api/traces/summary`），不在主界面常驻轮询；
 * 数据源是本机账本（跨工作区），与匿名遥测开关无关。
 */

import React from 'react'

import { fetchTracesSummary } from '../../../api/resources.js'
import {
  aggregateErrorRows,
  errorKeyOf,
  failureTone,
  formatBytes,
  formatDurationMs,
  formatPercent,
  isSummaryEmpty,
  presetLabelOf,
  providerOptionsOf,
  rankRowsOf,
  rateTone,
  trendPointsOf,
} from '../../../logic/stats.js'
import { Icon } from '../../icons.jsx'
import { StatsErrorBars, StatsPhaseBars, StatsTrendChart, providerLabelOf } from './StatsCharts.jsx'

const RANGES = ['7d', '30d', '90d', 'all']

function rangeKeyOf(range) {
  return `settings.stats.range.${range}`
}

/**
 * @param {{
 *   t: Function,
 *   telemetryEnabled?: boolean,
 *   onOpenWide?: () => void,
 * }} props
 */
export function SettingsStatsSection({
  t,
  telemetryEnabled = true,
  onOpenWide = null,
  onView = null,
  refreshKey = 0,
}) {
  const [range, setRange] = React.useState('30d')
  const [provider, setProvider] = React.useState('')
  const [status, setStatus] = React.useState('loading')
  const [summary, setSummary] = React.useState(null)
  const [unfiltered, setUnfiltered] = React.useState(null)
  const [error, setError] = React.useState(null)
  const [reloadKey, setReloadKey] = React.useState(0)

  React.useEffect(() => {
    let alive = true
    setStatus('loading')
    setError(null)
    fetchTracesSummary({ range, provider }).then((result) => {
      if (!alive) return
      if (result?.ok && result.data?.summary) {
        setSummary(result.data.summary)
        // 未过滤时这份汇总本身就是候选来源，省掉下面那次重复请求。
        if (!provider) setUnfiltered(result.data.summary)
        setStatus('ready')
        return
      }
      setSummary(null)
      // 路由缺失（旧 Host）与真实读取失败分开提示。
      setStatus(
        result?.code === 'route_missing' || result?.status === 404 ? 'unsupported' : 'error',
      )
      setError({ code: result?.code || 'internal_error', message: result?.message || '' })
    })
    return () => {
      alive = false
    }
  }, [range, provider, reloadKey, refreshKey])

  // 候选来源：筛选生效后，另取一份同范围、不带 provider 的汇总喂下拉框；
  // 未过滤时复用上面的汇总，不重复请求；失败时静默回退。
  React.useEffect(() => {
    if (!provider) return undefined
    let alive = true
    fetchTracesSummary({ range }).then((result) => {
      if (!alive) return
      if (result?.ok && result.data?.summary) setUnfiltered(result.data.summary)
      else setUnfiltered(null)
    })
    return () => {
      alive = false
    }
  }, [range, provider, reloadKey, refreshKey])

  const kpis = summary?.kpis ?? {}
  const empty = status === 'ready' && isSummaryEmpty(summary)
  // Provider 候选来自「不带 provider 过滤」的同范围汇总：带过滤的响应只剩当前来源。
  const providerOptions = React.useMemo(
    () => providerOptionsOf(unfiltered, provider),
    [unfiltered, provider],
  )
  const trendPoints = React.useMemo(() => trendPointsOf(summary?.dailyTrend, 45), [summary])
  const rankRows = React.useMemo(() => rankRowsOf(summary, 5), [summary])
  const errorRows = React.useMemo(
    () => aggregateErrorRows(summary?.errorDistribution, (code) => t(errorKeyOf(code))),
    [summary, t],
  )

  // 把当前汇总与筛选回传给抽屉，宽屏弹层复用同一份数据（避免二次拉取）。
  React.useEffect(() => {
    onView?.({ summary, range, provider, status })
  }, [summary, range, provider, status, onView])

  return (
    <div className="ofs-stats ofs-settings-pane">
      <div className="ofs-stats-head">
        <div className="ofs-stats-head-copy">
          <p className="ofs-stats-subtitle">{t('settings.stats.subtitle')}</p>
        </div>
        <div className="ofs-stats-toolbar">
          <div className="ofs-stats-segment" role="group" aria-label={t('settings.stats.title')}>
            {RANGES.map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={range === value}
                onClick={() => setRange(value)}
              >
                {t(rangeKeyOf(value))}
              </button>
            ))}
          </div>
          {providerOptions.length > 0 ? (
            <select
              className="ofs-stats-select"
              aria-label={t('settings.stats.filterProvider')}
              value={provider}
              onChange={(event) => setProvider(event.target.value)}
            >
              <option value="">{t('settings.stats.filterAll')}</option>
              {providerOptions.map((option) => (
                <option key={option.id} value={option.id}>
                  {providerLabelOf(option.id)}
                </option>
              ))}
            </select>
          ) : null}
          {onOpenWide ? (
            <button type="button" className="ofs-chip" onClick={onOpenWide}>
              {t('settings.stats.expand')}
            </button>
          ) : null}
        </div>
      </div>

      {status === 'loading' ? (
        <p className="ofs-settings-note">{t('settings.stats.loading')}</p>
      ) : null}
      {status === 'unsupported' ? (
        <p className="ofs-settings-note">{t('settings.stats.disabled')}</p>
      ) : null}
      {status === 'error' ? (
        <div className="ofs-settings-error-state">
          <p className="ofs-settings-error" role="alert">
            {t('settings.stats.loadFailed')}
            {error?.code ? ` · ${error.code}` : ''}
          </p>
          <button type="button" className="ofs-chip" onClick={() => setReloadKey((key) => key + 1)}>
            {t('settings.stats.retry')}
          </button>
        </div>
      ) : null}

      {status === 'ready' && empty ? (
        <div className="ofs-stats-empty">
          <strong>{t('settings.stats.empty.title')}</strong>
          <p>{t('settings.stats.empty.body')}</p>
        </div>
      ) : null}

      {status === 'ready' && !empty ? (
        <>
          <div className="ofs-stats-readout">
            <div className={`ofs-stats-kpi is-lead ${rateTone(kpis.successRate)}`}>
              <span className="ofs-stats-kpi-label">{t('settings.stats.kpi.runs')}</span>
              <span className="ofs-stats-kpi-value">
                {kpis.runs ?? 0}
                <small>
                  {t('settings.stats.kpi.successRate')} {formatPercent(kpis.successRate)}
                </small>
              </span>
              <span className={`ofs-stats-kpi-sub ${failureTone(kpis)}`}>
                {t('settings.stats.kpi.failed')
                  .replace('{count}', String(kpis.failed ?? 0))
                  .replace('{canceled}', String(kpis.canceled ?? 0))}
              </span>
            </div>
            <div className="ofs-stats-kpi">
              <span className="ofs-stats-kpi-label">{t('settings.stats.kpi.provision')}</span>
              <span className="ofs-stats-kpi-value">{formatDurationMs(kpis.avgProvisionMs)}</span>
              <span className="ofs-stats-kpi-sub">
                {t('settings.stats.kpi.provisionSub')
                  .replace('{median}', formatDurationMs(kpis.medianProvisionMs))
                  .replace('{p95}', formatDurationMs(kpis.p95ProvisionMs))
                  .replace('{sessions}', String(kpis.sessions ?? 0))}
              </span>
            </div>
            <div className="ofs-stats-kpi">
              <span className="ofs-stats-kpi-label">{t('settings.stats.kpi.latency')}</span>
              <span className="ofs-stats-kpi-value">{formatDurationMs(kpis.p50TotalMs)}</span>
              <span className="ofs-stats-kpi-sub">
                {t('settings.stats.kpi.latencySub')
                  .replace('{p50}', formatDurationMs(kpis.p50TotalMs))
                  .replace('{p95}', formatDurationMs(kpis.p95TotalMs))}
                {' · '}
                {t('settings.stats.kpi.coldWarm')
                  .replace('{cold}', formatDurationMs(kpis.p50ColdMs))
                  .replace('{warm}', formatDurationMs(kpis.p50WarmMs))}
              </span>
            </div>
            <div className="ofs-stats-kpi">
              <span className="ofs-stats-kpi-label">{t('settings.stats.kpi.top')}</span>
              <span className="ofs-stats-kpi-value is-text">
                {kpis.topProvider
                  ? providerLabelOf(kpis.topProvider)
                  : t('settings.stats.kpi.topEmpty')}
              </span>
              <span className="ofs-stats-kpi-sub">
                {kpis.topPresetId
                  ? t('settings.stats.kpi.topSub')
                      .replace('{provider}', providerLabelOf(kpis.topProvider))
                      .replace('{preset}', presetLabelOf(kpis.topPresetId))
                      .replace('{runs}', String(kpis.topPresetRuns ?? 0))
                  : formatBytes(summary?.fileSizeBytes)}
              </span>
            </div>
          </div>

          <section className="ofs-stats-card">
            <div className="ofs-stats-card-head">
              <h4 className="ofs-stats-card-title">{t('settings.stats.phase.title')}</h4>
              <span className="ofs-stats-card-hint">{t('settings.stats.phase.hint')}</span>
            </div>
            <StatsPhaseBars rows={summary?.phaseBreakdown ?? []} t={t} />
          </section>

          <section className="ofs-stats-card">
            <div className="ofs-stats-card-head">
              <h4 className="ofs-stats-card-title">{t('settings.stats.trend.title')}</h4>
              <span className="ofs-stats-card-hint">
                {t('settings.stats.trend.ok')} / {t('settings.stats.trend.fail')} /{' '}
                {t('settings.stats.trend.median')}
              </span>
            </div>
            <StatsTrendChart points={trendPoints} t={t} />
          </section>

          {errorRows.length > 0 ? (
            <section className="ofs-stats-card">
              <div className="ofs-stats-card-head">
                <h4 className="ofs-stats-card-title">{t('settings.stats.errors.title')}</h4>
                <span className="ofs-stats-card-hint">
                  {(kpis.sessionFailed ?? 0) > 0
                    ? t('settings.stats.errors.hintSplit')
                        .replace('{runs}', String(kpis.failed ?? 0))
                        .replace('{sessions}', String(kpis.sessionFailed ?? 0))
                    : t('settings.stats.errors.hint')}
                </span>
              </div>
              <StatsErrorBars rows={errorRows} t={t} />
            </section>
          ) : null}

          <section className="ofs-stats-card">
            <div className="ofs-stats-card-head">
              <h4 className="ofs-stats-card-title">{t('settings.stats.rank.title')}</h4>
            </div>
            {rankRows.length === 0 ? (
              <p className="ofs-stats-note">{t('settings.stats.rank.empty')}</p>
            ) : (
              <div className="ofs-stats-scroll">
                <table className="ofs-stats-table">
                  <thead>
                    <tr>
                      <th>{t('settings.stats.rank.provider')}</th>
                      <th>{t('settings.stats.rank.model')}</th>
                      <th>{t('settings.stats.rank.runs')}</th>
                      <th>{t('settings.stats.rank.p50')}</th>
                      <th>{t('settings.stats.rank.coldRate')}</th>
                      <th>{t('settings.stats.rank.successRate')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rankRows.map((row) => (
                      <tr key={`${row.provider}|${row.presetId}`}>
                        <td className="is-strong">{providerLabelOf(row.provider)}</td>
                        <td className="is-model" title={row.presetId}>
                          {presetLabelOf(row.presetId)}
                        </td>
                        <td>{row.runs}</td>
                        <td className="is-strong">{formatDurationMs(row.p50TotalMs)}</td>
                        <td>{formatPercent(row.coldRate)}</td>
                        <td className={rateTone(row.successRate)}>
                          {formatPercent(row.successRate)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <footer className="ofs-stats-foot">
            <span className="ofs-stats-foot-local">
              <Icon name="lock" size={13} />
              {t('settings.stats.footLocal')}
            </span>
            <span className="ofs-stats-foot-meta">
              {telemetryEnabled
                ? t('settings.stats.wide.telemetryOn')
                : t('settings.stats.wide.telemetryOff')}
              {' · '}
              {t('settings.stats.size').replace('{size}', formatBytes(summary?.fileSizeBytes))}
            </span>
          </footer>
        </>
      ) : null}
    </div>
  )
}

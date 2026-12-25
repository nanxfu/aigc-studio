/**
 * Vast.ai 设置区（M3.7）：API Key + 三维心理预期调节（偏好 / 预算 / 使用方式）+ 只读试算。
 *
 * 设计立场：
 *  - 只暴露 3 个用户真正关心的维度，底层 CUDA / 显存 / 流量费等安全护栏不可调；
 *  - 每个维度都把「它改变了什么」画出来：偏好展开为五维权重构成条，使用方式
 *    摊到一条时长标尺上，预算叠出实时候选机价格分布，而不是三个孤立控件；
 *  - 「实时试算」只读调用 `/api/vast/preview`，先给库存漏斗（扫描 → 过闸 → 命中 → Top-K），
 *    再逐台拆开分数构成与单次总账，让用户看见分数从哪来、钱花在哪里；
 *  - 空池不是死路：反推预算直接变成一个可点的「把上限调到 $X/h」。
 */

import React from 'react'

import { VAST } from '../../../shared/contract.js'
import { Tooltip } from '../../components/Tooltip.jsx'
import { errorText } from '../../logic/error.js'
import { formatText } from '../../logic/format.js'
import { CredentialField } from './CredentialField.jsx'

const PREFERENCE_IDS = VAST.preferenceIds
const SESSION_MODE_IDS = VAST.sessionModeIds
const WEIGHT_KEYS = VAST.scoreKeys
const BUDGET_STEP = 0.05
/** 滑块停在常用区间；更高的上限或候选价出现时按需拓宽标尺右端。 */
const BUDGET_SLIDER_MAX = 3

function money(value) {
  return Number.isFinite(Number(value)) ? `$${Number(value).toFixed(2)}` : '—'
}

function moneyPerGb(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return '—'
  if (number <= 0) return '$0'
  return `$${number.toFixed(3)}`
}

function durationText(seconds) {
  const value = Number(seconds)
  if (!Number.isFinite(value) || value <= 0) return '—'
  if (value < 90) return `${Math.round(value)}s`
  return `${Math.round(value / 60)}min`
}

function hoursText(t, hours) {
  const value = Number(hours)
  if (!Number.isFinite(value) || value <= 0) return '—'
  if (value < 1) return `${Math.round(value * 60)}${t('unit.min')}`
  return `${value}${t('unit.hour')}`
}

function clampPercent(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return 0
  return Math.max(0, Math.min(100, number))
}

/**
 * 生效四维权重：由「选机偏好」基础权重与「预计使用方式」倍率共同决定，
 * 与 server/providers/vast-host-selector.js 的 rankPool 保持完全同源。
 */
function effectiveWeights(preference, sessionMode) {
  const base =
    VAST.preferenceWeights[preference] ?? VAST.preferenceWeights[VAST.defaultPreference]
  const mult =
    VAST.sessionModeMultipliers[sessionMode] ??
    VAST.sessionModeMultipliers[VAST.defaultSessionMode]
  const raw = {
    cost: Number(base.cost) || 0,
    coldStart: (Number(base.coldStart) || 0) * (Number(mult.coldStart) || 1),
    compute: Number(base.compute) || 0,
    reliability: (Number(base.reliability) || 0) * (Number(mult.reliability) || 1),
  }
  const total = WEIGHT_KEYS.reduce((sum, key) => sum + raw[key], 0) || 1
  return Object.fromEntries(WEIGHT_KEYS.map((key) => [key, raw[key] / total]))
}

/** 五维生效权重 → 构成条片段（百分比）。 */
function weightSegments(preference, sessionMode) {
  const weights = effectiveWeights(preference, sessionMode)
  return WEIGHT_KEYS.map((key) => ({
    key,
    share: weights[key] * 100,
  }))
}

/**
 * 候选分数 → 各维度对总分的贡献占比。
 *
 * 选机内核把每个维度归一化成 0~100 分再乘生效权重求和；这里用同一份生效权重
 * 还原「谁把分数抬上去的」。缺 breakdown 时返回空数组，避免画假数据。
 */
function scoreSegments(item, preference, sessionMode) {
  const breakdown = item && item.breakdown
  if (!breakdown || typeof breakdown !== 'object') return []
  const weights = effectiveWeights(preference, sessionMode)
  const parts = WEIGHT_KEYS.map((key) => {
    const dimension = Number(breakdown[key])
    if (!Number.isFinite(dimension)) return null
    return { key, points: (dimension / 100) * (weights[key] || 0) }
  }).filter(Boolean)
  const total = parts.reduce((sum, part) => sum + part.points, 0)
  if (!parts.length || total <= 0) return []
  return parts.map((part) => ({ key: part.key, share: (part.points / total) * 100 }))
}

/** 单次总账拆成「算力」与「下载」两段；任一侧缺失就不画，避免误导。 */
function costSplit(estimate) {
  const compute = Number(estimate && estimate.computeCost)
  const download = Number(estimate && estimate.downloadCost)
  if (!Number.isFinite(compute) || !Number.isFinite(download)) return null
  const total = compute + download
  if (total <= 0) return null
  return {
    compute,
    download,
    computeShare: clampPercent((compute / total) * 100),
  }
}

function SegmentBar({ segments, labelOf, className = '' }) {
  if (!segments.length) return null
  const aria = segments
    .map((segment) => `${labelOf(segment.key)} ${Math.round(segment.share)}%`)
    .join(' · ')
  return (
    <div
      className={`ofs-vast-segbar${className ? ` ${className}` : ''}`}
      role="img"
      aria-label={aria}
    >
      {segments.map((segment) => (
        <span
          key={segment.key}
          className="ofs-vast-segbar-part"
          data-k={segment.key}
          style={{ flexGrow: segment.share }}
        />
      ))}
    </div>
  )
}

export function SettingsVastSection({ t, form, view, preview, previewing, onPatch, onPreview }) {
  const [draggingBudget, setDraggingBudget] = React.useState(false)
  const [strategyExpanded, setStrategyExpanded] = React.useState(false)
  if (!form) return null
  const configured = Boolean(view && view.hasApiKey)
  const previewOk = Boolean(preview && preview.ok === true)
  const previewFailed = Boolean(preview && preview.ok === false)
  const showStrategy = configured || previewOk || strategyExpanded
  const canCollapseStrategy = !configured && !previewOk && strategyExpanded
  const previewError = previewFailed && preview.error ? errorText(t, preview.error) : ''
  const hint = preview && preview.hint ? preview.hint : null
  const candidates = previewOk && Array.isArray(preview.candidates) ? preview.candidates : []
  const weightOf = (key) => t(`studio.settings.vast.weight.${key}`)
  const segments = weightSegments(form.preference, form.sessionMode)
  const previewPreference = preview?.options?.preference ?? form.preference
  const previewSessionMode = preview?.options?.sessionMode ?? form.sessionMode
  const sessionHours =
    VAST.sessionModeHours[form.sessionMode] ?? VAST.sessionModeHours[VAST.defaultSessionMode]

  // 滑块与候选价点阵共用同一条 [minHourlyBudget, scaleMax] 线性标尺，确保旋钮与价位刻度严丝合缝。
  const priceDots = candidates
    .map((item, index) => ({
      key: item.offerId ?? `${item.hostId ?? index}-${index}`,
      price: Number(item.estimate?.dphTotal),
      gpuName: item.gpuName || '',
    }))
    .filter((dot) => Number.isFinite(dot.price) && dot.price > 0)
  const budgetValue = Number(form.maxHourlyBudget) || VAST.minHourlyBudget
  const scaleMin = VAST.minHourlyBudget
  const scaleMax = Math.max(
    BUDGET_SLIDER_MAX,
    budgetValue,
    ...priceDots.map((dot) => dot.price),
  )
  const scaleSpan = Math.max(scaleMax - scaleMin, BUDGET_STEP)
  const positionOf = (value) => clampPercent(((Number(value) - scaleMin) / scaleSpan) * 100)
  const sliderPct = positionOf(budgetValue)
  const suggestion =
    hint && Number.isFinite(Number(hint.suggestedMaxHourlyBudget))
      ? Number(hint.suggestedMaxHourlyBudget)
      : null
  const funnel =
    previewOk && Number.isFinite(Number(preview.totalScanned))
      ? [
          { key: 'scanned', value: Number(preview.totalScanned) },
          { key: 'gated', value: Number(preview.gatePassedCount) || 0 },
          { key: 'matched', value: Number(preview.matchedCount) || 0 },
          { key: 'shown', value: candidates.length },
        ]
      : []

  return (
    <div className="ofs-settings-subpanel ofs-vast">
      <CredentialField
        t={t}
        label={t('studio.settings.vast.apiKey')}
        configured={configured}
        savedView={view}
        value={form.apiKey}
        clearPending={form.clearApiKey}
        onChange={(value) => onPatch({ apiKey: value, clearApiKey: false })}
        onClear={() => onPatch({ apiKey: '', clearApiKey: true })}
        placeholder={t(
          configured
            ? 'studio.settings.vast.keyPlaceholderSet'
            : 'studio.settings.vast.keyPlaceholder',
        )}
        savedLabel={t('studio.settings.vast.keyConfigured')}
        clearLabel={t('studio.settings.vast.clearKey')}
        pendingLabel={t('studio.settings.vast.clearPending')}
        hint={t('studio.settings.vast.keyHint')}
        link={
          <a
            className="ofs-settings-text-btn"
            href="https://cloud.vast.ai/manage-keys/"
            target="_blank"
            rel="noopener noreferrer"
          >
            {t('studio.settings.vast.console')}
          </a>
        }
      />

      {showStrategy ? (
        <>
          <section className="ofs-vast-block">
            <div className="ofs-settings-label-row">
              <div className="ofs-settings-inline">
                <span className="ofs-settings-label">{t('studio.settings.vast.preference')}</span>
                <Tooltip text={t('studio.settings.vast.preferenceTip')} side="bottom" />
              </div>
              {canCollapseStrategy ? (
                <button
                  type="button"
                  className="ofs-settings-text-btn"
                  onClick={() => setStrategyExpanded(false)}
                >
                  {t('studio.settings.vast.strategyCollapse')}
                </button>
              ) : null}
            </div>
            <div
              className="ofs-settings-options is-grid is-trio"
              role="radiogroup"
              aria-label={t('studio.settings.vast.preference')}
            >
              {PREFERENCE_IDS.map((id) => (
                <label
                  key={id}
                  className={`ofs-settings-option is-stacked${form.preference === id ? ' is-on' : ''}`}
                >
                  <input
                    type="radio"
                    name="ofs-vast-preference"
                    value={id}
                    checked={form.preference === id}
                    onChange={() => onPatch({ preference: id })}
                  />
                  <span className="ofs-settings-option-title">
                    <span>{t(`studio.settings.vast.preference.${id}`)}</span>
                    {id === VAST.defaultPreference ? (
                      <span className="ofs-settings-block-badge">
                        {t('studio.settings.vast.recommended')}
                      </span>
                    ) : null}
                  </span>
                  <span className="ofs-settings-option-hint">
                    {t(`studio.settings.vast.preference.${id}.hint`)}
                  </span>
                </label>
              ))}
            </div>
          </section>

          <section className="ofs-vast-block">
            <div className="ofs-settings-label-row">
              <div className="ofs-settings-inline">
                <span className="ofs-settings-label">{t('studio.settings.vast.sessionMode')}</span>
                <Tooltip text={t('studio.settings.vast.sessionModeTip')} side="bottom" />
              </div>
            </div>
            <div
              className="ofs-settings-options is-grid is-trio"
              role="radiogroup"
              aria-label={t('studio.settings.vast.sessionMode')}
            >
              {SESSION_MODE_IDS.map((id) => (
                <label
                  key={id}
                  className={`ofs-settings-option is-stacked${form.sessionMode === id ? ' is-on' : ''}`}
                >
                  <input
                    type="radio"
                    name="ofs-vast-session"
                    value={id}
                    checked={form.sessionMode === id}
                    onChange={() => onPatch({ sessionMode: id })}
                  />
                  <span className="ofs-settings-option-title">
                    <span>{t(`studio.settings.vast.sessionMode.${id}`)}</span>
                  </span>
                  <span className="ofs-settings-option-hint">
                    {t(`studio.settings.vast.sessionMode.${id}.hint`)}
                  </span>
                </label>
              ))}
            </div>
            <div className="ofs-vast-weights">
              <div className="ofs-vast-weights-head">
                <span>{t('studio.settings.vast.effectiveWeights')}</span>
                <span className="ofs-vast-readout">
                  {formatText(t('studio.settings.vast.amortize'), {
                    duration: hoursText(t, sessionHours),
                  })}
                </span>
              </div>
              <SegmentBar segments={segments} labelOf={weightOf} className="is-weights" />
              <ul className="ofs-vast-legend">
                {segments.map((segment) => (
                  <li key={segment.key} data-k={segment.key}>
                    <i className="ofs-vast-swatch" data-k={segment.key} aria-hidden="true" />
                    <span>{weightOf(segment.key)}</span>
                    <b>{Math.round(segment.share)}%</b>
                  </li>
                ))}
              </ul>
            </div>
            <p className="ofs-settings-muted">{t('studio.settings.vast.sessionModeHint')}</p>
          </section>

          <section className="ofs-vast-block">
            <div className="ofs-settings-label-row">
              <div className="ofs-settings-inline">
                <span className="ofs-settings-label">{t('studio.settings.vast.budget')}</span>
                <Tooltip text={t('studio.settings.vast.budgetTip')} side="bottom" />
              </div>
              <span className="ofs-vast-readout">{money(form.maxHourlyBudget)}/h</span>
            </div>
            <div className="ofs-vast-budget">
              <div
                className={`ofs-step-slider-wrap ofs-vast-slider${draggingBudget ? ' is-dragging' : ''}`}
                style={{ '--ofs-step-pct': `${sliderPct}%` }}
              >
                <div className="ofs-step-track" aria-hidden="true">
                  <div className="ofs-step-track-fill" />
                  <span className="ofs-step-knob" />
                </div>
                <input
                  className="ofs-step-slider"
                  type="range"
                  min={scaleMin}
                  max={scaleMax}
                  step={BUDGET_STEP}
                  value={Math.min(Math.max(budgetValue, scaleMin), scaleMax)}
                  aria-label={t('studio.settings.vast.budget')}
                  onPointerDown={() => setDraggingBudget(true)}
                  onPointerUp={() => setDraggingBudget(false)}
                  onPointerCancel={() => setDraggingBudget(false)}
                  onBlur={() => setDraggingBudget(false)}
                  onChange={(event) => onPatch({ maxHourlyBudget: Number(event.target.value) })}
                />
              </div>
              <div className="ofs-vast-market">
                <div className="ofs-vast-market-axis" aria-hidden="true">
                  {priceDots.map((dot) => (
                    <span
                      key={dot.key}
                      className={`ofs-vast-market-dot${dot.price <= budgetValue ? ' is-in' : ''}`}
                      style={{ left: `${positionOf(dot.price)}%` }}
                      title={dot.gpuName ? `${dot.gpuName} · ${money(dot.price)}/h` : `${money(dot.price)}/h`}
                    />
                  ))}
                  <span className="ofs-vast-market-cap" style={{ left: `${sliderPct}%` }} />
                </div>
                <div className="ofs-vast-market-edges" aria-hidden="true">
                  <span className="ofs-vast-market-edge">{money(scaleMin)}</span>
                  <span className="ofs-vast-market-edge">
                    {scaleMax <= BUDGET_SLIDER_MAX ? `${money(BUDGET_SLIDER_MAX)}+` : money(scaleMax)}
                  </span>
                </div>
              </div>
            </div>
            <p className="ofs-settings-muted">{t('studio.settings.vast.budgetHint')}</p>
          </section>
        </>
      ) : (
        <div className="ofs-settings-summary-row">
          <div className="ofs-settings-summary-copy">
            <span className="ofs-settings-label">{t('studio.settings.vast.strategySummary')}</span>
            <span className="ofs-settings-summary-value">
              {t(`studio.settings.vast.preference.${form.preference}`)}
              {' · '}
              {t(`studio.settings.vast.sessionMode.${form.sessionMode}`)}
              {' · '}
              {money(form.maxHourlyBudget)}/h
            </span>
          </div>
          <button
            type="button"
            className="ofs-settings-text-btn"
            onClick={() => setStrategyExpanded(true)}
          >
            {t('studio.settings.vast.strategyAdjust')}
          </button>
        </div>
      )}

      <div className="ofs-settings-inline">
        <button
          type="button"
          className="ofs-chip"
          onClick={onPreview}
          disabled={previewing}
          aria-busy={previewing}
        >
          {previewing ? t('studio.settings.vast.previewing') : t('studio.settings.vast.preview')}
        </button>
        <span className="ofs-settings-muted">{t('studio.settings.vast.previewHint')}</span>
      </div>

      {previewing ? (
        <div className="ofs-vast-scan" role="status">
          <span className="ofs-vast-scan-bar" aria-hidden="true" />
          <span>{t('studio.settings.vast.scanning')}</span>
        </div>
      ) : null}

      {previewOk ? (
        <div className="ofs-vast-preview">
          <div className="ofs-vast-preview-head">
            <div className="ofs-vast-preview-copy">
              <p className="ofs-vast-preview-title" role="status">
                {formatText(t('studio.settings.vast.previewOk'), {
                  count: preview.matchedCount ?? candidates.length,
                  tier: preview.tier ?? 0,
                })}
              </p>
              {preview.workload && preview.workload.label ? (
                <p className="ofs-settings-muted">{preview.workload.label}</p>
              ) : null}
            </div>
            {preview.tierLabel ? (
              <span className="ofs-settings-block-badge">{preview.tierLabel}</span>
            ) : null}
          </div>

          {funnel.length ? (
            <ol className="ofs-vast-funnel">
              {funnel.map((step, index) => (
                <li key={step.key} className={index === funnel.length - 1 ? 'is-last' : ''}>
                  <b>{step.value}</b>
                  <span>{t(`studio.settings.vast.funnel.${step.key}`)}</span>
                </li>
              ))}
            </ol>
          ) : null}

          {preview.relaxedReason ? (
            <p className="ofs-vast-note">{preview.relaxedReason}</p>
          ) : null}

          <ul className="ofs-vast-candidates">
            {candidates.map((item, index) => {
              const composition = scoreSegments(item, previewPreference, previewSessionMode)
              const split = costSplit(item.estimate)
              return (
                <li
                  key={item.offerId ?? `${item.hostId ?? index}-${index}`}
                  className={`ofs-vast-candidate${index === 0 ? ' is-top' : ''}`}
                >
                  <div className="ofs-vast-candidate-head">
                    <span className="ofs-vast-rank" aria-hidden="true">
                      {index + 1}
                    </span>
                    <span className="ofs-vast-candidate-gpu">
                      {item.gpuName}
                      <small>{item.vramGb}G</small>
                    </span>
                    {index === 0 ? (
                      <span className="ofs-vast-pick">{t('studio.settings.vast.pick')}</span>
                    ) : null}
                    <span className="ofs-vast-candidate-score">{item.score}</span>
                  </div>

                  <div className="ofs-vast-candidate-metrics">
                    <span className="ofs-vast-metric">
                      <span>{t('studio.settings.vast.sessionCost')}</span>
                      <b>{money(item.estimate?.effectiveSessionCost)}</b>
                    </span>
                    <span className="ofs-vast-metric">
                      <span>{t('studio.settings.vast.hourly')}</span>
                      <b>{money(item.estimate?.dphTotal)}</b>
                    </span>
                    <span className="ofs-vast-metric">
                      <span>{t('studio.settings.vast.coldStart')}</span>
                      <b>{durationText(item.estimate?.coldStartSec)}</b>
                    </span>
                    <span className="ofs-vast-metric">
                      <span>{t('studio.settings.vast.downCost')}</span>
                      <b>{moneyPerGb(item.estimate?.inetDownCostPerGb)}</b>
                    </span>
                  </div>

                  {composition.length ? (
                    <div className="ofs-vast-mix">
                      <SegmentBar segments={composition} labelOf={weightOf} className="is-score" />
                      <span className="ofs-vast-mix-note">
                        {t('studio.settings.vast.scoreMix')}
                      </span>
                    </div>
                  ) : null}

                  {split ? (
                    <div className="ofs-vast-cost">
                      <span className="ofs-vast-costbar" aria-hidden="true">
                        <i className="is-compute" style={{ width: `${split.computeShare}%` }} />
                        <i
                          className="is-download"
                          style={{ width: `${100 - split.computeShare}%` }}
                        />
                      </span>
                      <span className="ofs-vast-cost-legend">
                        {formatText(t('studio.settings.vast.costSplit'), {
                          compute: money(split.compute),
                          download: money(split.download),
                        })}
                      </span>
                    </div>
                  ) : null}

                  {Array.isArray(item.tags) && item.tags.length > 0 ? (
                    <div className="ofs-vast-candidate-tags">
                      {item.tags.map((tag, index) => {
                        // Host 侧 `vast-host-selector` 下发的是 `{ code, label }`；
                        // 旧宿主 / 本地替身可能只给字符串，两种情况都要能渲染。
                        const entry = typeof tag === 'string' ? { code: tag, label: tag } : tag || {}
                        const label = typeof entry.label === 'string' && entry.label ? entry.label : entry.code
                        if (!label) return null
                        return (
                          <span key={`${entry.code || label}-${index}`} className="ofs-settings-block-badge">
                            {label}
                          </span>
                        )
                      })}
                    </div>
                  ) : null}
                </li>
              )
            })}
          </ul>
        </div>
      ) : null}

      {previewFailed ? (
        suggestion ? (
          <div className="ofs-vast-suggest" role="status">
            <div className="ofs-vast-suggest-body">
              <i className="ofs-dot is-warn" aria-hidden="true" />
              <p className="ofs-vast-note">
                {formatText(t('studio.settings.vast.budgetSuggestion'), {
                  budget: money(suggestion),
                  count: hint.wouldMatchCount ?? 0,
                })}
              </p>
            </div>
            <button
              type="button"
              className="ofs-chip is-on"
              onClick={() => onPatch({ maxHourlyBudget: suggestion })}
            >
              {formatText(t('studio.settings.vast.applyBudget'), { budget: money(suggestion) })}
            </button>
          </div>
        ) : (
          <div className="ofs-settings-status" role="alert">
            <p className="ofs-settings-error">
              {t('studio.settings.vast.previewFailed')}
              {previewError ? ` · ${previewError}` : ''}
            </p>
          </div>
        )
      ) : null}

      <p className="ofs-settings-billing-summary">{t('studio.settings.vast.billingSummary')}</p>
      <details className="ofs-settings-details ofs-vast-billing">
        <summary>{t('studio.settings.vast.billingTitle')}</summary>
        <ul>
          {['billingMeter', 'billingDownload', 'billingStop', 'billingGuard'].map((key) => (
            <li key={key}>{t(`studio.settings.vast.${key}`)}</li>
          ))}
        </ul>
        <div className="ofs-settings-inline">
          <a
            className="ofs-settings-text-btn"
            href="https://docs.vast.ai/guides/reference/billing"
            target="_blank"
            rel="noopener noreferrer"
          >
            {t('studio.settings.vast.billingLink')}
          </a>
        </div>
      </details>
    </div>
  )
}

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
/** 预算标尺的右端：候选价与上限取大一点，留出视觉余量。 */
const MARKET_CEILING = 1.5
/** 滑块停在常用区间；更高的上限仍然可保存，只是不在这条尺子上继续拉长。 */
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
 * 五维权重 → 构成条片段。
 * 权重之和为 1，这里直接放大成百分比；数据来自 contract，不在组件里复制数字。
 */
function weightSegments(preference) {
  const weights =
    VAST.preferenceWeights[preference] ?? VAST.preferenceWeights[VAST.defaultPreference]
  const total = WEIGHT_KEYS.reduce((sum, key) => sum + (Number(weights[key]) || 0), 0) || 1
  return WEIGHT_KEYS.map((key) => ({
    key,
    share: ((Number(weights[key]) || 0) / total) * 100,
  }))
}

/**
 * 候选分数 → 各维度对总分的贡献占比。
 *
 * 选机内核把每个维度归一化成 0~100 分再乘权重求和；这里用同一份权重把
 * `breakdown` 还原成「谁把分数抬上去的」。缺 breakdown 时返回空数组，
 * 卡片会退化成纯读数，不画假数据。
 */
function scoreSegments(item, preference) {
  const breakdown = item && item.breakdown
  if (!breakdown || typeof breakdown !== 'object') return []
  const weights =
    VAST.preferenceWeights[preference] ?? VAST.preferenceWeights[VAST.defaultPreference]
  const parts = WEIGHT_KEYS.map((key) => {
    const dimension = Number(breakdown[key])
    if (!Number.isFinite(dimension)) return null
    return { key, points: (dimension / 100) * (Number(weights[key]) || 0) }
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
  if (!form) return null
  const configured = Boolean(view && view.hasApiKey)
  const previewOk = Boolean(preview && preview.ok === true)
  const previewFailed = Boolean(preview && preview.ok === false)
  const previewError = previewFailed && preview.error ? errorText(t, preview.error) : ''
  const hint = preview && preview.hint ? preview.hint : null
  const candidates = previewOk && Array.isArray(preview.candidates) ? preview.candidates : []
  const weightOf = (key) => t(`studio.settings.vast.weight.${key}`)
  const segments = weightSegments(form.preference)
  const sessionHours =
    VAST.sessionModeHours[form.sessionMode] ?? VAST.sessionModeHours[VAST.defaultSessionMode]
  const sessionCeiling = Math.max(
    ...SESSION_MODE_IDS.map((id) => Number(VAST.sessionModeHours[id]) || 0),
    1,
  )

  // 价格分布：只有真有候选时才画；上限线固定参与，让人看到「钱够到哪一台」。
  const priceDots = candidates
    .map((item, index) => ({
      key: item.offerId ?? `${item.hostId ?? index}-${index}`,
      price: Number(item.estimate?.dphTotal),
    }))
    .filter((dot) => Number.isFinite(dot.price) && dot.price > 0)
  const marketCeiling = Math.max(
    Number(form.maxHourlyBudget) || 0,
    ...priceDots.map((dot) => dot.price),
    MARKET_CEILING,
  )
  const positionOf = (value) => clampPercent(((Number(value) || 0) / marketCeiling) * 100)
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

      <section className="ofs-vast-block">
        <div className="ofs-settings-label-row">
          <div className="ofs-settings-inline">
            <span className="ofs-settings-label">{t('studio.settings.vast.preference')}</span>
            <Tooltip text={t('studio.settings.vast.preferenceTip')} side="bottom" />
          </div>
        </div>
        <div
          className="ofs-settings-options"
          role="radiogroup"
          aria-label={t('studio.settings.vast.preference')}
        >
          {PREFERENCE_IDS.map((id) => (
            <label
              key={id}
              className={`ofs-settings-option${form.preference === id ? ' is-on' : ''}`}
            >
              <input
                type="radio"
                name="ofs-vast-preference"
                value={id}
                checked={form.preference === id}
                onChange={() => onPatch({ preference: id })}
              />
              <span>{t(`studio.settings.vast.preference.${id}`)}</span>
              {id === VAST.defaultPreference ? (
                <span className="ofs-settings-block-badge">
                  {t('studio.settings.vast.recommended')}
                </span>
              ) : null}
            </label>
          ))}
        </div>
        <div className="ofs-vast-weights">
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
      </section>

      <section className="ofs-vast-block">
        <div className="ofs-settings-label-row">
          <div className="ofs-settings-inline">
            <span className="ofs-settings-label">{t('studio.settings.vast.sessionMode')}</span>
            <Tooltip text={t('studio.settings.vast.sessionModeTip')} side="bottom" />
          </div>
          <span className="ofs-vast-readout">{hoursText(t, sessionHours)}</span>
        </div>
        <div
          className="ofs-settings-options"
          role="radiogroup"
          aria-label={t('studio.settings.vast.sessionMode')}
        >
          {SESSION_MODE_IDS.map((id) => (
            <label
              key={id}
              className={`ofs-settings-option${form.sessionMode === id ? ' is-on' : ''}`}
            >
              <input
                type="radio"
                name="ofs-vast-session"
                value={id}
                checked={form.sessionMode === id}
                onChange={() => onPatch({ sessionMode: id })}
              />
              <span>{t(`studio.settings.vast.sessionMode.${id}`)}</span>
            </label>
          ))}
        </div>
        <div className="ofs-vast-rail" aria-hidden="true">
          <div className="ofs-vast-rail-track" />
          <div
            className="ofs-vast-rail-fill"
            style={{ width: `${clampPercent((sessionHours / sessionCeiling) * 100)}%` }}
          />
          {SESSION_MODE_IDS.map((id) => {
            const hours = Number(VAST.sessionModeHours[id]) || 0
            return (
              <span
                key={id}
                className={`ofs-vast-rail-tick${form.sessionMode === id ? ' is-on' : ''}`}
                style={{ left: `${clampPercent((hours / sessionCeiling) * 100)}%` }}
              />
            )
          })}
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
          <input
            className="ofs-settings-range"
            type="range"
            min={VAST.minHourlyBudget}
            max={BUDGET_SLIDER_MAX}
            step={BUDGET_STEP}
            value={Math.min(Number(form.maxHourlyBudget), BUDGET_SLIDER_MAX)}
            aria-label={t('studio.settings.vast.budget')}
            onChange={(event) => onPatch({ maxHourlyBudget: Number(event.target.value) })}
          />
          <div className="ofs-vast-market">
            <span className="ofs-vast-market-edge is-min" aria-hidden="true">
              {money(VAST.minHourlyBudget)}
            </span>
            {priceDots.map((dot) => (
              <span
                key={dot.key}
                className="ofs-vast-market-dot"
                style={{ left: `${positionOf(dot.price)}%` }}
                title={money(dot.price)}
              />
            ))}
            <span
              className="ofs-vast-market-cap"
              style={{ left: `${positionOf(form.maxHourlyBudget)}%` }}
            >
              <b>{money(form.maxHourlyBudget)}</b>
            </span>
            <span
              className="ofs-vast-market-edge is-max"
              aria-hidden="true"
            >{`${money(BUDGET_SLIDER_MAX)}+`}</span>
          </div>
        </div>
        <p className="ofs-settings-muted">{t('studio.settings.vast.budgetHint')}</p>
      </section>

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
        <div className="ofs-vast-preview" role="status">
          <div className="ofs-vast-preview-head">
            <div className="ofs-vast-preview-copy">
              <p className="ofs-vast-preview-title">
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
            <p className="ofs-settings-note">{preview.relaxedReason}</p>
          ) : null}

          <ul className="ofs-vast-candidates">
            {candidates.map((item, index) => {
              const composition = scoreSegments(item, form.preference)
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
                    <span>{`${t('studio.settings.vast.sessionCost')} ${money(item.estimate?.effectiveSessionCost)}`}</span>
                    <span>{`${t('studio.settings.vast.hourly')} ${money(item.estimate?.dphTotal)}`}</span>
                    <span>{`${t('studio.settings.vast.coldStart')} ${durationText(item.estimate?.coldStartSec)}`}</span>
                    <span>{`${t('studio.settings.vast.downCost')} ${moneyPerGb(item.estimate?.inetDownCostPerGb)}`}</span>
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
                      {item.tags.map((tag) => (
                        <span key={tag} className="ofs-settings-block-badge">
                          {tag}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </li>
              )
            })}
          </ul>
        </div>
      ) : null}

      {previewFailed ? (
        <div className="ofs-settings-status" role="status">
          {suggestion ? (
            <div className="ofs-vast-suggest">
              <p className="ofs-settings-note">
                {formatText(t('studio.settings.vast.budgetSuggestion'), {
                  budget: money(suggestion),
                  count: hint.wouldMatchCount ?? 0,
                })}
              </p>
              <button
                type="button"
                className="ofs-chip is-on"
                onClick={() => onPatch({ maxHourlyBudget: suggestion })}
              >
                {formatText(t('studio.settings.vast.applyBudget'), { budget: money(suggestion) })}
              </button>
            </div>
          ) : (
            <p className="ofs-settings-error" role="alert">
              {t('studio.settings.vast.previewFailed')}
              {previewError ? ` · ${previewError}` : ''}
            </p>
          )}
        </div>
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

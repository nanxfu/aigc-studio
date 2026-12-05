/**
 * Vast.ai 设置区（M3.7）：API Key + 三维心理预期调节（偏好 / 预算 / 使用方式）+ 只读试算。
 *
 * 设计立场：
 *  - 只暴露 3 个用户真正关心的维度，底层 CUDA / 显存 / 流量费等安全护栏不可调；
 *  - 「实时试算」只读调用 `/api/vast/preview`，按当前设置返回 Top-K 与空池反推预算，
 *    让用户在开机前就看到「这个预算能租到什么机器」，而不是按裸小时价盲选；
 *  - 试算结果用读数呈现（分数 / 单次总账 / 冷启 / 停机保盘盈亏），不做装饰仪表。
 */

import React from 'react'

import { VAST } from '../../../shared/contract.js'
import { errorText } from '../../logic/error.js'
import { formatText } from '../../logic/format.js'
import { Tooltip } from '../../components/Tooltip.jsx'
import { CredentialField } from './CredentialField.jsx'

const PREFERENCE_IDS = VAST.preferenceIds
const SESSION_MODE_IDS = VAST.sessionModeIds
const BUDGET_STEP = 0.05

function money(value) {
  return Number.isFinite(Number(value)) ? `$${Number(value).toFixed(2)}` : '—'
}

function durationText(seconds) {
  const value = Number(seconds)
  if (!Number.isFinite(value) || value <= 0) return '—'
  if (value < 90) return `${Math.round(value)}s`
  return `${Math.round(value / 60)}min`
}

export function SettingsVastSection({
  t,
  form,
  view,
  preview,
  previewing,
  onPatch,
  onPreview,
}) {
  if (!form) return null
  const configured = Boolean(view && view.hasApiKey)
  const previewOk = Boolean(preview && preview.ok === true)
  const previewFailed = Boolean(preview && preview.ok === false)
  const previewError = previewFailed && preview.error ? errorText(t, preview.error) : ''
  const hint = preview && preview.hint ? preview.hint : null
  const candidates = previewOk && Array.isArray(preview.candidates) ? preview.candidates : []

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
        placeholder={t(configured ? 'studio.settings.vast.keyPlaceholderSet' : 'studio.settings.vast.keyPlaceholder')}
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

      <div className="ofs-settings-row">
        <div className="ofs-settings-label-row">
          <div className="ofs-settings-inline">
            <span className="ofs-settings-label">{t('studio.settings.vast.preference')}</span>
            <Tooltip text={t('studio.settings.vast.preferenceTip')} side="bottom" />
          </div>
        </div>
        <div className="ofs-settings-options" role="radiogroup" aria-label={t('studio.settings.vast.preference')}>
          {PREFERENCE_IDS.map((id) => (
            <label key={id} className={`ofs-settings-option${form.preference === id ? ' is-on' : ''}`}>
              <input
                type="radio"
                name="ofs-vast-preference"
                value={id}
                checked={form.preference === id}
                onChange={() => onPatch({ preference: id })}
              />
              <span>{t(`studio.settings.vast.preference.${id}`)}</span>
              {id === VAST.defaultPreference ? (
                <span className="ofs-settings-block-badge">{t('studio.settings.vast.recommended')}</span>
              ) : null}
            </label>
          ))}
        </div>
      </div>

      <div className="ofs-settings-row">
        <div className="ofs-settings-label-row">
          <div className="ofs-settings-inline">
            <span className="ofs-settings-label">{t('studio.settings.vast.sessionMode')}</span>
            <Tooltip text={t('studio.settings.vast.sessionModeTip')} side="bottom" />
          </div>
        </div>
        <div className="ofs-settings-options" role="radiogroup" aria-label={t('studio.settings.vast.sessionMode')}>
          {SESSION_MODE_IDS.map((id) => (
            <label key={id} className={`ofs-settings-option${form.sessionMode === id ? ' is-on' : ''}`}>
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
        <p className="ofs-settings-muted">{t('studio.settings.vast.sessionModeHint')}</p>
      </div>

      <div className="ofs-settings-row">
        <div className="ofs-settings-label-row">
          <div className="ofs-settings-inline">
            <span className="ofs-settings-label">{t('studio.settings.vast.budget')}</span>
            <Tooltip text={t('studio.settings.vast.budgetTip')} side="bottom" />
          </div>
          <span className="ofs-settings-provider-value">{money(form.maxHourlyBudget)}/h</span>
        </div>
        <input
          className="ofs-settings-range"
          type="range"
          min={VAST.minHourlyBudget}
          max={VAST.maxHourlyBudget}
          step={BUDGET_STEP}
          value={form.maxHourlyBudget}
          aria-label={t('studio.settings.vast.budget')}
          onChange={(event) => onPatch({ maxHourlyBudget: Number(event.target.value) })}
        />
        <p className="ofs-settings-muted">{t('studio.settings.vast.budgetHint')}</p>
      </div>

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

      {previewOk ? (
        <div className="ofs-vast-preview" role="status">
          <p className="ofs-settings-muted">
            {formatText(t('studio.settings.vast.previewOk'), {
              count: preview.matchedCount ?? candidates.length,
              tier: preview.tier ?? 0,
            })}
          </p>
          {preview.relaxedReason ? (
            <p className="ofs-settings-note">{preview.relaxedReason}</p>
          ) : null}
          <ul className="ofs-vast-candidates">
            {candidates.map((item) => (
              <li key={item.offerId} className="ofs-vast-candidate">
                <div className="ofs-vast-candidate-head">
                  <span className="ofs-vast-candidate-gpu">
                    {item.gpuName} · {item.vramGb}G
                  </span>
                  <span className="ofs-vast-candidate-score">{item.score}</span>
                </div>
                <div className="ofs-vast-candidate-metrics">
                  <span>{`${t('studio.settings.vast.sessionCost')} ${money(item.estimate?.effectiveSessionCost)}`}</span>
                  <span>{`${t('studio.settings.vast.hourly')} ${money(item.estimate?.dphTotal)}`}</span>
                  <span>{`${t('studio.settings.vast.coldStart')} ${durationText(item.estimate?.coldStartSec)}`}</span>
                  <span>{`${t('studio.settings.vast.downCost')} ${money(item.estimate?.inetDownCostPerGb)}/GB`}</span>
                </div>
                {Array.isArray(item.tags) && item.tags.length > 0 ? (
                  <div className="ofs-vast-candidate-tags">
                    {item.tags.map((tag) => (
                      <span key={tag} className="ofs-settings-block-badge">{tag}</span>
                    ))}
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {previewFailed ? (
        <div className="ofs-settings-status" role="status">
          {hint && hint.suggestedMaxHourlyBudget ? (
            <p className="ofs-settings-note">
              {formatText(t('studio.settings.vast.budgetSuggestion'), {
                budget: money(hint.suggestedMaxHourlyBudget),
                count: hint.wouldMatchCount ?? 0,
              })}
            </p>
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
          <a className="ofs-settings-text-btn" href="https://docs.vast.ai/guides/reference/billing" target="_blank" rel="noopener noreferrer">
            {t('studio.settings.vast.billingLink')}
          </a>
        </div>
      </details>
    </div>
  )
}

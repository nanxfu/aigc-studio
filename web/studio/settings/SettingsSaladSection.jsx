/**
 * SaladCloud 设置区（M3.6）：API Key / Org / Project / 稳定性档位。
 *
 * 显卡目录不在这里展开：Host 按模型显存与档位从隐藏卡池里选择。用户只需要
 * 在「更稳 / 更便宜」之间选一档，并可在保存前做一次只读连接测试。
 */

import React from 'react'

import { SALAD } from '../../../shared/contract.js'
import { errorText } from '../../logic/error.js'
import { formatText } from '../../logic/format.js'
import { Tooltip } from '../../components/Tooltip.jsx'
import { CredentialField } from './CredentialField.jsx'

export function SettingsSaladSection({ t, form, view, probe, probing, onPatch, onProbe }) {
  if (!form) return null
  const configured = Boolean(view && view.hasApiKey)
  const probeOk = Boolean(probe && probe.ok === true)
  const probeFailed = Boolean(probe && probe.ok === false)
  const probeError = probeFailed && probe.error ? errorText(t, probe.error) : ''

  return (
    <div className="ofs-settings-subpanel ofs-salad">
      <div className="ofs-salad-ids">
        <label className="ofs-settings-field">
          <span className="ofs-settings-label">{t('studio.settings.salad.org')}</span>
          <input
            className="ofs-settings-input"
            type="text"
            autoComplete="off"
            spellCheck={false}
            aria-label={t('studio.settings.salad.org')}
            title={t('studio.settings.salad.idsHint')}
            placeholder={t('studio.settings.salad.orgPlaceholder')}
            value={form.org}
            onChange={(event) => onPatch({ org: event.target.value })}
          />
        </label>
        <label className="ofs-settings-field">
          <span className="ofs-settings-label">{t('studio.settings.salad.project')}</span>
          <input
            className="ofs-settings-input"
            type="text"
            autoComplete="off"
            spellCheck={false}
            aria-label={t('studio.settings.salad.project')}
            title={t('studio.settings.salad.idsHint')}
            placeholder={SALAD.defaultProject}
            value={form.project}
            onChange={(event) => onPatch({ project: event.target.value })}
          />
        </label>
      </div>

      <CredentialField
        t={t}
        label={t('studio.settings.salad.apiKey')}
        configured={configured}
        savedView={view}
        value={form.apiKey}
        clearPending={form.clearApiKey}
        onChange={value => onPatch({ apiKey: value, clearApiKey: false })}
        onClear={() => onPatch({ apiKey: '', clearApiKey: true })}
        placeholder={t(configured ? 'studio.settings.salad.keyPlaceholderSet' : 'studio.settings.salad.keyPlaceholder')}
        savedLabel={t('studio.settings.salad.keyConfigured')}
        clearLabel={t('studio.settings.salad.clearKey')}
        pendingLabel={t('studio.settings.salad.clearPending')}
        hint={t('studio.settings.salad.keyHint')}
        link={<a className="ofs-settings-text-btn" href="https://portal.salad.com/" target="_blank" rel="noopener noreferrer">{t('studio.settings.salad.portal')}</a>}
      />

      <div className="ofs-settings-inline">
        <button
          type="button"
          className="ofs-chip"
          onClick={onProbe}
          disabled={probing}
          aria-busy={probing}
        >
          {probing ? t('studio.settings.salad.probing') : t('studio.settings.salad.probe')}
        </button>
        <span className="ofs-settings-muted">{t('studio.settings.salad.probeHint')}</span>
      </div>

      {probeOk ? (
        <div className="ofs-settings-status is-ready" role="status">
          <i className="ofs-dot is-ok" aria-hidden="true" />
          <span className="ofs-settings-status-text">
            {formatText(t('studio.settings.salad.probeOk'), {
              org: probe.org || form.org,
              project: probe.project || form.project,
              used: probe.quota?.replicasUsed ?? 0,
              total: probe.quota?.replicasQuota ?? '?',
            })}
          </span>
        </div>
      ) : null}
      {probeFailed ? (
        <p className="ofs-settings-error" role="alert">
          {t('studio.settings.salad.probeFailed')}
          {probeError ? ` · ${probeError}` : ''}
        </p>
      ) : null}

      <div className="ofs-settings-row">
        <div className="ofs-settings-label-row">
          <div className="ofs-settings-inline">
            <span className="ofs-settings-label">{t('studio.settings.salad.tier')}</span>
            <Tooltip text={t('studio.settings.salad.tierTip')} side="bottom" />
          </div>
        </div>
        <div className="ofs-settings-options" role="radiogroup" aria-label={t('studio.settings.salad.tier')}>
          {SALAD.tierIds.map((id) => (
            <label key={id} className={`ofs-settings-option${form.tier === id ? ' is-on' : ''}`}>
              <input
                type="radio"
                name="ofs-salad-tier"
                value={id}
                checked={form.tier === id}
                onChange={() => onPatch({ tier: id })}
              />
              <span>{t(`studio.settings.salad.tier.${id}`)}</span>
              {id === SALAD.defaultTier ? (
                <span className="ofs-settings-block-badge">{t('studio.settings.salad.recommended')}</span>
              ) : null}
            </label>
          ))}
        </div>
        <p className="ofs-settings-muted">{t('studio.settings.salad.autoGpu')}</p>
      </div>

      <p className="ofs-settings-billing-summary">
        {t('studio.settings.salad.billingSummary')}
      </p>
      <details className="ofs-settings-details ofs-salad-billing">
        <summary>{t('studio.settings.salad.billingTitle')}</summary>
        <ul>
          {['billingMeter', 'billingRate', 'billingDownload', 'billingStop'].map((key) => (
            <li key={key}>{t(`studio.settings.salad.${key}`)}</li>
          ))}
        </ul>
        <div className="ofs-settings-inline">
          <a className="ofs-settings-text-btn" href="https://salad.com/pricing" target="_blank" rel="noopener noreferrer">
            {t('studio.settings.salad.pricingLink')}
          </a>
          <a className="ofs-settings-text-btn" href="https://docs.salad.com/container-engine/explanation/billing-pricing/billing" target="_blank" rel="noopener noreferrer">
            {t('studio.settings.salad.billingLink')}
          </a>
        </div>
        <p className="ofs-settings-muted">{t('studio.settings.salad.scopeNote')}</p>
      </details>
    </div>
  )
}

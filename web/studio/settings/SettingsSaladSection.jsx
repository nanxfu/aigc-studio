/**
 * SaladCloud 设置区（M3.6）：凭据与只读校验 + 稳定性档位 + 计费边界。
 *
 * 显卡目录不在这里展开：Host 按模型显存与档位从隐藏卡池里选择。用户只需要
 * 填好凭据、选一档稳定性，并可在保存前做一次只读连接测试。
 */

import React from 'react'

import { SALAD } from '../../../shared/contract.js'
import { errorText } from '../../logic/error.js'
import { formatText } from '../../logic/format.js'
import { CredentialField } from './CredentialField.jsx'

const AUTO_PROBE_PASTE_DELAY_MS = 450

function isInvalidSlug(value, pattern) {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  return Boolean(trimmed) && !pattern.test(trimmed.toLowerCase())
}

export function SettingsSaladSection({ t, form, view, probe, probing, onPatch, onProbe }) {
  const [tierExpanded, setTierExpanded] = React.useState(false)
  const credentialsRef = React.useRef(null)
  const editedRef = React.useRef(false)
  const [pasteStamp, setPasteStamp] = React.useState(0)
  const lastAutoProbeKeyRef = React.useRef('')
  const prevSavedViewRef = React.useRef(view)
  const pastePendingForKeyRef = React.useRef('')

  const configured = Boolean(view && view.hasApiKey)
  const probeOk = Boolean(probe && probe.ok === true)
  const probeFailed = Boolean(probe && probe.ok === false)
  const probeError = probeFailed && probe.error ? errorText(t, probe.error) : ''
  const orgTrimmed = typeof form?.org === 'string' ? form.org.trim().toLowerCase() : ''
  const projectTrimmed = typeof form?.project === 'string' ? form.project.trim().toLowerCase() : ''
  const apiKeyTrimmed = typeof form?.apiKey === 'string' ? form.apiKey.trim() : ''
  const orgInvalid = isInvalidSlug(form?.org, SALAD.orgPattern)
  const projectInvalid = isInvalidSlug(form?.project, SALAD.projectPattern)
  const hasApiKey = Boolean(apiKeyTrimmed) || (configured && !form?.clearApiKey)
  const credentialsReady = Boolean(orgTrimmed) && !orgInvalid && Boolean(projectTrimmed) && !projectInvalid && hasApiKey
  const credentialKey = `${orgTrimmed}|${projectTrimmed}|${apiKeyTrimmed || (configured && !form?.clearApiKey ? '__saved__' : '')}`
  const existingContainers = Number(probe?.existingContainers) || 0
  const showTierCards = configured || probeOk || tierExpanded
  const canCollapseTier = !configured && !probeOk && tierExpanded
  const selectedTier = SALAD.tierIds.includes(form?.tier) ? form.tier : SALAD.defaultTier

  React.useEffect(() => {
    if (prevSavedViewRef.current !== view) {
      prevSavedViewRef.current = view
      editedRef.current = false
      pastePendingForKeyRef.current = ''
      setPasteStamp(0)
      lastAutoProbeKeyRef.current = ''
    }
  }, [view])

  const triggerAutoProbe = React.useCallback(() => {
    if (!onProbe || !credentialsReady || probing || !editedRef.current) return
    if (probeOk || probeFailed) return
    if (credentialKey === lastAutoProbeKeyRef.current) return
    lastAutoProbeKeyRef.current = credentialKey
    onProbe({ apiKey: form?.apiKey ?? '', org: orgTrimmed, project: projectTrimmed })
  }, [credentialKey, credentialsReady, form?.apiKey, onProbe, orgTrimmed, probeFailed, probeOk, probing, projectTrimmed])

  React.useEffect(() => {
    if (!pasteStamp) return undefined
    if (!credentialsReady || probing) {
      if (!credentialsReady && pastePendingForKeyRef.current !== 'arm') {
        pastePendingForKeyRef.current = ''
      }
      return undefined
    }
    const timer = window.setTimeout(() => {
      if (pastePendingForKeyRef.current === credentialKey) {
        pastePendingForKeyRef.current = ''
        triggerAutoProbe()
      }
    }, AUTO_PROBE_PASTE_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [credentialKey, credentialsReady, pasteStamp, probing, triggerAutoProbe])

  if (!form) return null

  const patchCredential = (patch) => {
    editedRef.current = true
    lastAutoProbeKeyRef.current = ''
    if (pastePendingForKeyRef.current === 'arm') {
      const nextOrg = typeof patch.org === 'string' ? patch.org.trim().toLowerCase() : orgTrimmed
      const nextProject = typeof patch.project === 'string' ? patch.project.trim().toLowerCase() : projectTrimmed
      const nextKey = typeof patch.apiKey === 'string'
        ? patch.apiKey.trim()
        : (patch.clearApiKey ? '' : (apiKeyTrimmed || (configured && !form.clearApiKey ? '__saved__' : '')))
      pastePendingForKeyRef.current = `${nextOrg}|${nextProject}|${nextKey}`
    } else {
      pastePendingForKeyRef.current = ''
    }
    onPatch(patch)
  }

  const handleCredentialBlur = (event) => {
    const nextTarget = event?.relatedTarget
    if (nextTarget && credentialsRef.current?.contains(nextTarget)) return
    pastePendingForKeyRef.current = ''
    triggerAutoProbe()
  }

  const handleCredentialPaste = () => {
    pastePendingForKeyRef.current = 'arm'
    setPasteStamp((count) => count + 1)
  }

  const handleManualProbe = () => {
    if (!onProbe || !credentialsReady || probing) return
    lastAutoProbeKeyRef.current = credentialKey
    onProbe({ apiKey: form.apiKey ?? '', org: orgTrimmed, project: projectTrimmed })
  }

  return (
    <div className="ofs-settings-subpanel ofs-salad">
      <section className="ofs-salad-section">
        <div ref={credentialsRef} className="ofs-salad-credentials">
          <div className="ofs-salad-ids">
            <label className="ofs-settings-field">
              <span className="ofs-settings-label">{t('studio.settings.salad.org')}</span>
              <input
                className="ofs-settings-input"
                type="text"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                aria-label={t('studio.settings.salad.org')}
                aria-invalid={orgInvalid || undefined}
                placeholder={t('studio.settings.salad.orgPlaceholder')}
                value={form.org}
                onChange={(event) => patchCredential({ org: event.target.value })}
                onBlur={handleCredentialBlur}
                onPaste={handleCredentialPaste}
              />
            </label>
            <label className="ofs-settings-field">
              <span className="ofs-settings-label">{t('studio.settings.salad.project')}</span>
              <input
                className="ofs-settings-input"
                type="text"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                aria-label={t('studio.settings.salad.project')}
                aria-invalid={projectInvalid || undefined}
                placeholder={SALAD.defaultProject}
                value={form.project}
                onChange={(event) => patchCredential({ project: event.target.value })}
                onBlur={handleCredentialBlur}
                onPaste={handleCredentialPaste}
              />
            </label>
          </div>

          {orgInvalid || projectInvalid ? (
            <p className="ofs-settings-error" role="alert">
              {t('studio.settings.salad.idsHint')}
            </p>
          ) : null}

          <CredentialField
            t={t}
            label={t('studio.settings.salad.apiKey')}
            configured={configured}
            savedView={view}
            value={form.apiKey}
            clearPending={form.clearApiKey}
            onChange={(value) => patchCredential({ apiKey: value, clearApiKey: false })}
            onClear={() => patchCredential({ apiKey: '', clearApiKey: true })}
            onBlur={handleCredentialBlur}
            onPaste={handleCredentialPaste}
            placeholder={t(
              configured
                ? 'studio.settings.salad.keyPlaceholderSet'
                : 'studio.settings.salad.keyPlaceholder',
            )}
            savedLabel={t('studio.settings.salad.keyConfigured')}
            clearLabel={t('studio.settings.salad.clearKey')}
            pendingLabel={t('studio.settings.salad.clearPending')}
            hint={t('studio.settings.salad.keyHint')}
            link={
              <a
                className="ofs-settings-text-btn"
                href="https://portal.salad.com/"
                target="_blank"
                rel="noopener noreferrer"
              >
                {t('studio.settings.salad.portal')}
              </a>
            }
          />
        </div>

        {probing ? (
          <div className="ofs-settings-inline ofs-salad-probe-row" role="status">
            <span className="ofs-settings-muted">{t('studio.settings.salad.probingAuto')}</span>
            <span className="ofs-vast-scan-bar" aria-hidden="true" />
          </div>
        ) : null}

        {!probing && probeOk ? (
          <div className="ofs-settings-status is-ready ofs-salad-probe-ok" role="status">
            <i className="ofs-dot is-ok" aria-hidden="true" />
            <span className="ofs-settings-status-text">
              {formatText(t('studio.settings.salad.probeConnected'), {
                org: probe.org || form.org,
                project: probe.project || form.project,
              })}
            </span>
            <span className="ofs-salad-probe-meta">
              <span>
                {formatText(t('studio.settings.salad.probeQuota'), {
                  used: probe.quota?.replicasUsed ?? 0,
                  total: probe.quota?.replicasQuota ?? '?',
                })}
              </span>
              {existingContainers > 0 ? (
                <span className="ofs-salad-probe-containers">
                  {formatText(t('studio.settings.salad.probeContainers'), {
                    count: existingContainers,
                  })}
                </span>
              ) : null}
              <button
                type="button"
                className="ofs-settings-text-btn"
                onClick={handleManualProbe}
              >
                {t('studio.settings.salad.reprobe')}
              </button>
            </span>
          </div>
        ) : null}

        {!probing && probeFailed ? (
          <div className="ofs-settings-status is-error ofs-salad-probe-fail" role="alert">
            <i className="ofs-dot is-error" aria-hidden="true" />
            <span className="ofs-settings-status-text">
              {t('studio.settings.salad.probeFailed')}
              {probeError ? ` · ${probeError}` : ''}
            </span>
            {credentialsReady ? (
              <button
                type="button"
                className="ofs-settings-text-btn ofs-salad-probe-action"
                onClick={handleManualProbe}
              >
                {t('studio.settings.salad.retryProbe')}
              </button>
            ) : null}
          </div>
        ) : null}

        {!probing && !probeOk && !probeFailed ? (
          <div className="ofs-settings-inline ofs-salad-probe-row">
            <span className="ofs-settings-muted">
              {t(
                credentialsReady
                  ? 'studio.settings.salad.probeHint'
                  : 'studio.settings.salad.autoProbeHint',
              )}
            </span>
            {credentialsReady ? (
              <button
                type="button"
                className="ofs-settings-text-btn"
                onClick={handleManualProbe}
              >
                {t('studio.settings.salad.probe')}
              </button>
            ) : null}
          </div>
        ) : null}
      </section>

      <section className="ofs-salad-section">
        {showTierCards ? (
          <>
            <div className="ofs-settings-label-row">
              <span className="ofs-settings-label">{t('studio.settings.salad.tier')}</span>
              <span className="ofs-settings-inline">
                <span className="ofs-settings-muted">{t('studio.settings.salad.autoGpu')}</span>
                {canCollapseTier ? (
                  <button
                    type="button"
                    className="ofs-settings-text-btn"
                    onClick={() => setTierExpanded(false)}
                  >
                    {t('studio.settings.salad.tierCollapse')}
                  </button>
                ) : null}
              </span>
            </div>
            <div
              className="ofs-settings-options is-grid ofs-salad-tiers"
              role="radiogroup"
              aria-label={t('studio.settings.salad.tier')}
            >
              {SALAD.tierIds.map((id) => (
                <label
                  key={id}
                  className={`ofs-settings-option is-stacked${selectedTier === id ? ' is-on' : ''}`}
                >
                  <input
                    type="radio"
                    name="ofs-salad-tier"
                    value={id}
                    checked={selectedTier === id}
                    onChange={() => onPatch({ tier: id })}
                  />
                  <span className="ofs-settings-option-title">
                    <span>{t(`studio.settings.salad.tier.${id}`)}</span>
                    {id === SALAD.defaultTier ? (
                      <span className="ofs-settings-block-badge">
                        {t('studio.settings.salad.recommended')}
                      </span>
                    ) : null}
                  </span>
                  <span className="ofs-settings-option-hint">
                    {t(`studio.settings.salad.tier.${id}.hint`)}
                  </span>
                </label>
              ))}
            </div>
          </>
        ) : (
          <div className="ofs-settings-summary-row">
            <div className="ofs-settings-summary-copy">
              <span className="ofs-settings-label">{t('studio.settings.salad.tier')}</span>
              <span className="ofs-settings-summary-value">
                {t(`studio.settings.salad.tier.${selectedTier}`)}
                {selectedTier === SALAD.defaultTier ? (
                  <span className="ofs-settings-block-badge">
                    {t('studio.settings.salad.recommended')}
                  </span>
                ) : null}
              </span>
              <span className="ofs-settings-muted">{t('studio.settings.salad.autoGpu')}</span>
            </div>
            <button
              type="button"
              className="ofs-settings-text-btn"
              onClick={() => setTierExpanded(true)}
            >
              {t('studio.settings.salad.tierAdjust')}
            </button>
          </div>
        )}
      </section>

      <section className="ofs-salad-section ofs-salad-billing-section">
        <p className="ofs-settings-billing-summary">{t('studio.settings.salad.billingSummary')}</p>
        <details className="ofs-settings-details ofs-salad-billing">
          <summary>{t('studio.settings.salad.billingTitle')}</summary>
          <ul>
            {['billingMeter', 'billingRate', 'billingDownload', 'billingStop'].map((key) => (
              <li key={key}>{t(`studio.settings.salad.${key}`)}</li>
            ))}
          </ul>
          <div className="ofs-settings-inline">
            <a
              className="ofs-settings-text-btn"
              href="https://salad.com/pricing"
              target="_blank"
              rel="noopener noreferrer"
            >
              {t('studio.settings.salad.pricingLink')}
            </a>
            <a
              className="ofs-settings-text-btn"
              href="https://docs.salad.com/container-engine/explanation/billing-pricing/billing"
              target="_blank"
              rel="noopener noreferrer"
            >
              {t('studio.settings.salad.billingLink')}
            </a>
          </div>
          <p className="ofs-settings-muted">{t('studio.settings.salad.scopeNote')}</p>
        </details>
      </section>
    </div>
  )
}

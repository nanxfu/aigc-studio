import React from 'react'

import { SETTINGS } from '../../../shared/contract.js'
import { formatText } from '../../logic/format.js'
import { IDLE_MAX_MINUTES, IDLE_MIN_MINUTES, modelSourceLabelKey, quickIdleMinutes } from '../../logic/settings.js'
import { Icon } from '../icons.jsx'
import { CredentialField } from './CredentialField.jsx'

/** 常用运行项与部署高级配置分开，折叠时保留空闲关机摘要。 */
export function SettingsRuntimeSection({
  t,
  provider,
  form,
  patchForm,
  defaultOpen = false,
  view,
  tokenSource,
  civitaiKeySource = '',
  focusToken = false,
  focusCivitaiKey = false,
}) {
  const [open, setOpen] = React.useState(defaultOpen)
  const activeQuick = quickIdleMinutes(form.idleMinutes)
  const [customIdleOpen, setCustomIdleOpen] = React.useState(activeQuick === null)
  const showCustomIdle = customIdleOpen || activeQuick === null
  const sectionId = React.useId()
  const readout = formatText(t('studio.settings.advanced.readout'), { minutes: form.idleMinutes })

  return (
    <section className="ofs-settings-section">
      <button type="button" className="ofs-settings-advanced-toggle" aria-expanded={open} aria-controls={sectionId} onClick={() => setOpen(value => !value)}>
        <span>{t('studio.settings.section.runtime')}</span>
        {!open ? <span className="ofs-settings-advanced-readout">{readout}</span> : null}
        <Icon name={open ? 'chevronDown' : 'chevronRight'} size={13} />
      </button>
      {open ? <div id={sectionId} className="ofs-settings-runtime">
        <div className="ofs-settings-row">
          <span className="ofs-settings-label">{t('studio.settings.idle.label')}</span>
          <div className="ofs-settings-quick" role="group" aria-label={t('studio.settings.idle.label')}>
            {SETTINGS.idleTimeoutSec.quickMinutes.map(minutes => (
              <button
                key={minutes}
                type="button"
                className={`ofs-chip ofs-settings-quick-item${!customIdleOpen && activeQuick === minutes ? ' is-on' : ''}`}
                aria-pressed={!customIdleOpen && activeQuick === minutes}
                onClick={() => { setCustomIdleOpen(false); patchForm({ idleMinutes: String(minutes) }) }}
              >
                {formatText(t('studio.settings.idle.quick'), { minutes })}
              </button>
            ))}
            <button type="button" className={`ofs-chip ofs-settings-quick-item${showCustomIdle ? ' is-on' : ''}`} aria-pressed={showCustomIdle} onClick={() => setCustomIdleOpen(value => !value)}>
              {t('studio.settings.idle.customButton')}
            </button>
          </div>
          {showCustomIdle ? <input
            className="ofs-settings-input ofs-settings-idle-input"
            type="number"
            inputMode="numeric"
            aria-label={formatText(t('studio.settings.idle.custom'), { min: IDLE_MIN_MINUTES, max: IDLE_MAX_MINUTES })}
            min={IDLE_MIN_MINUTES}
            max={IDLE_MAX_MINUTES}
            step={1}
            value={form.idleMinutes}
            onChange={event => patchForm({ idleMinutes: event.target.value })}
          /> : null}
        </div>
        {provider === 'colab' ? (
          form.colabGpu === 'L4' ? <p className="ofs-settings-muted">{t('studio.settings.colabHighRam.included')}</p> : (
            <label className="ofs-settings-inline">
              <input type="checkbox" checked={form.colabHighRam === true} onChange={event => patchForm({ colabHighRam: event.target.checked })} />
              <span className="ofs-settings-label">{t('studio.settings.colabHighRam.label')}</span>
            </label>
          )
        ) : null}
        <CredentialField
          t={t}
          label={t('studio.settings.hfToken.label')}
          configured={view?.hasHfToken === true}
          savedView={view}
          focusInput={focusToken}
          value={form.hfToken}
          clearPending={form.clearHfToken}
          onChange={value => patchForm({ hfToken: value, clearHfToken: false })}
          onClear={() => patchForm({ hfToken: '', clearHfToken: true })}
          placeholder={t(view?.hasHfToken ? 'studio.settings.hfToken.placeholderSet' : 'studio.settings.hfToken.placeholder')}
          savedLabel={formatText(t('studio.settings.hfToken.source'), { source: tokenSource })}
          clearLabel={t('studio.settings.hfToken.clear')}
          pendingLabel={t('studio.settings.hfToken.clearPending')}
        />
        <CredentialField
          t={t}
          label={t('studio.settings.civitaiApiKey.label')}
          link={
            <a
              href="https://civitai.com/user/account"
              target="_blank"
              rel="noreferrer"
              className="ofs-settings-text-btn"
            >
              {t('studio.settings.civitaiApiKey.getLink')}
            </a>
          }
          configured={view?.hasCivitaiApiKey === true}
          savedView={view}
          focusInput={focusCivitaiKey}
          value={form.civitaiApiKey}
          clearPending={form.clearCivitaiApiKey}
          onChange={value => patchForm({ civitaiApiKey: value, clearCivitaiApiKey: false })}
          onClear={() => patchForm({ civitaiApiKey: '', clearCivitaiApiKey: true })}
          placeholder={t(view?.hasCivitaiApiKey ? 'studio.settings.civitaiApiKey.placeholderSet' : 'studio.settings.civitaiApiKey.placeholder')}
          savedLabel={formatText(t('studio.settings.civitaiApiKey.source'), { source: civitaiKeySource })}
          clearLabel={t('studio.settings.civitaiApiKey.clear')}
          pendingLabel={t('studio.settings.civitaiApiKey.clearPending')}
          hint={t('studio.settings.civitaiApiKey.hint')}
        />
        <div className="ofs-settings-row">
          <span className="ofs-settings-label">{t('studio.settings.modelSource.label')}</span>
          <div className="ofs-settings-options" role="radiogroup" aria-label={t('studio.settings.modelSource.label')}>
            {SETTINGS.modelSources.map(source => (
              <label key={source} className={`ofs-settings-option${form.modelSource === source ? ' is-on' : ''}`}>
                <input type="radio" name="ofs-model-source" value={source} checked={form.modelSource === source} onChange={() => patchForm({ modelSource: source })} />
                <span>{t(modelSourceLabelKey(source))}</span>
              </label>
            ))}
          </div>
          <small className="ofs-settings-hint">{t('studio.settings.modelSource.hint')}</small>
        </div>
      </div> : null}
    </section>
  )
}

/**
 * 设置弹窗的「实验特性」页：集中管理尚未全量默认开放的实验模块（点选即自动保存）。
 */

import { settingsErrorText } from '../../logic/settings.js'
import { Icon } from '../icons.jsx'
import { SettingsSwitch } from './SettingsSwitch.jsx'

export interface ExperimentalFormState {
  sketchControl: boolean
  spatial3dgs: boolean
}

export interface SettingsErrorInfo {
  code?: string
  message?: string
}

export interface SettingsExperimentalSectionProps {
  t: (key: string, vars?: Record<string, unknown>) => string
  status: string
  loadError?: SettingsErrorInfo | null
  onRetry?: (() => void) | null
  form: ExperimentalFormState | null
  saving: boolean
  saved?: boolean
  error?: SettingsErrorInfo | null
  onChange: (patch: Partial<ExperimentalFormState>) => void
}

function errorDetail(
  t: SettingsExperimentalSectionProps['t'],
  error: SettingsErrorInfo | null | undefined,
): string {
  const text = settingsErrorText(t, error)
  return text ? ` · ${text}` : ''
}

export function SettingsExperimentalSection({
  t,
  status,
  loadError = null,
  onRetry = null,
  form,
  saving,
  saved = false,
  error = null,
  onChange,
}: SettingsExperimentalSectionProps) {
  if (status === 'error') {
    return (
      <div className="ofs-settings-error-state">
        <p className="ofs-settings-error" role="alert">
          {t('settings.llm.loadFailed')}
          {errorDetail(t, loadError)}
        </p>
        {onRetry ? (
          <button type="button" className="ofs-chip" onClick={onRetry}>
            {t('studio.settings.retry')}
          </button>
        ) : null}
      </div>
    )
  }

  if (status !== 'ready' || !form) {
    return <p className="ofs-settings-note">{t('settings.llm.loading')}</p>
  }

  return (
    <div className="ofs-settings-pane">
      <p className="ofs-settings-hint">{t('settings.experimental.intro')}</p>

      <div className="ofs-settings-row ofs-telemetry-row">
        <div className="ofs-settings-label-row">
          <span className="ofs-settings-label">{t('settings.experimental.sketchControl.label')}</span>
          <SettingsSwitch
            label={t('settings.experimental.sketchControl.label')}
            checked={form.sketchControl}
            disabled={saving}
            onChange={() => onChange({ sketchControl: !form.sketchControl })}
            onText={t('settings.experimental.on')}
            offText={t('settings.experimental.off')}
          />
        </div>
        <p className="ofs-settings-hint">{t('settings.experimental.sketchControl.hint')}</p>
      </div>

      <div className="ofs-settings-row ofs-telemetry-row">
        <div className="ofs-settings-label-row">
          <span className="ofs-settings-label">{t('settings.experimental.spatial3dgs.label')}</span>
          <SettingsSwitch
            label={t('settings.experimental.spatial3dgs.label')}
            checked={form.spatial3dgs}
            disabled={saving}
            onChange={() => onChange({ spatial3dgs: !form.spatial3dgs })}
            onText={t('settings.experimental.on')}
            offText={t('settings.experimental.off')}
          />
        </div>
        <p className="ofs-settings-hint">{t('settings.experimental.spatial3dgs.hint')}</p>
      </div>

      <p className="ofs-settings-auto-save" role="status" aria-live="polite">
        {saved && !saving && !error ? <Icon name="check" size={13} /> : null}
        {t(
          saving
            ? 'studio.settings.saving'
            : saved && !error
              ? 'studio.settings.savedStatus'
              : 'studio.settings.autoSave',
        )}
      </p>

      {error ? (
        <p className="ofs-settings-error" role="alert">
          {t('settings.experimental.saveFailed')}
          {errorDetail(t, error)}
        </p>
      ) : null}
    </div>
  )
}

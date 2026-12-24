/**
 * 设置抽屉 →「版本与更新」（M2.8 阶段 B）。
 *
 * 数据分两半：
 *  - 配置（自动检查 / 更新源 / 镜像地址）写 `/api/app-settings` 的 `update` 段，
 *    不跟随工作区；切换即时保存，不设底部保存条；
 *  - 运行状态（版本 / 进度 / 错误）来自 `useUpdate`（主进程桥接或 `/api/state`）。
 */

import React from 'react'

import { useSaveAppSettingsMutation } from '../../query/useSettingsQueries.ts'
import { normalizeError } from '../../query/errors.ts'
import { formatText } from '../../logic/format.js'
import { settingsErrorText } from '../../logic/settings.js'
import {
  canApplyUpdate,
  describeUpdateBlocker,
  installActionKey,
  progressPercentOf,
  progressTextOf,
  releaseNotesItemsOf,
  updateAvailableText,
  updateErrorText,
  updateStatusKey,
} from '../../logic/update.js'
import { useUpdate } from '../hooks/useUpdate.js'
import { Icon } from '../icons.jsx'
import { SettingsSwitch } from './SettingsSwitch.jsx'

/** 只读形态 → 说明文案键（与顶栏弹层同一套）。 */
const FORM_KEYS = {
  portable: 'studio.update.form.portable',
  unpacked: 'studio.update.form.unpacked',
  dev: 'studio.update.form.dev',
  'mac-unsigned': 'studio.update.form.macUnsigned',
  'linux-appimage': 'studio.update.form.linuxAppimage',
  unsupported: 'studio.update.form.unsupported',
}

function lastCheckedText(checkedAt, language) {
  if (!checkedAt) return ''
  const time = Date.parse(checkedAt)
  if (!Number.isFinite(time)) return ''
  return new Intl.DateTimeFormat(language === 'en' ? 'en-US' : 'zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(time))
}

export function SettingsUpdateSection({ t, status, view, onView, onRetry, onStateChange = null }) {
  const update = useUpdate()
  const saveSettingsMutation = useSaveAppSettingsMutation()
  const settings = view?.update ?? {
    updateCheck: false,
    autoHotUpdate: true,
    updateSource: 'github',
    updateMirrorUrl: '',
  }
  const saving = saveSettingsMutation.isPending
  const [error, setError] = React.useState(null)
  const [sourceDraft, setSourceDraft] = React.useState(settings.updateSource || 'github')
  const [mirror, setMirror] = React.useState(settings.updateMirrorUrl ?? '')
  const [saved, setSaved] = React.useState(false)
  const sourceRef = React.useRef(sourceDraft)
  sourceRef.current = sourceDraft
  const mirrorId = React.useId()
  const mirrorDirty = sourceDraft !== settings.updateSource
    || (sourceDraft === 'custom' && mirror.trim() !== settings.updateMirrorUrl)
  const validMirror = (() => {
    try { const url = new URL(mirror.trim()); return url.protocol === 'https:' && !url.username && !url.password }
    catch { return false }
  })()
  const saveUpdatePatchRef = React.useRef(saveUpdatePatch)
  saveUpdatePatchRef.current = saveUpdatePatch
  React.useEffect(() => {
    onStateChange?.({ dirty: mirrorDirty, busy: saving, canSave: sourceDraft === 'github' || validMirror,
      save: () => saveUpdatePatchRef.current(sourceDraft === 'custom' ? { updateSource: 'custom', updateMirrorUrl: mirror.trim() } : { updateSource: 'github' }) })
  }, [mirrorDirty, saving, sourceDraft, mirror, validMirror, onStateChange])

  React.useEffect(() => {
    setSourceDraft(settings.updateSource || 'github')
  }, [settings.updateSource])

  React.useEffect(() => {
    setMirror(settings.updateMirrorUrl ?? '')
  }, [settings.updateMirrorUrl])

  const state = update.state
  const blocker = React.useMemo(
    () => describeUpdateBlocker(t, update.gate, update.hostState),
    [t, update.gate, update.hostState],
  )
  const stoppingCompute = update.actionPhase === 'stopping'
  const percent = progressPercentOf(state)
  const formKey = state ? FORM_KEYS[state.form] : null
  const notes = React.useMemo(() => releaseNotesItemsOf(state, { maxItems: 10 }), [state])

  async function saveUpdatePatch(patch) {
    if (saveSettingsMutation.isPending) return false
    setError(null)
    try {
      const next = await saveSettingsMutation.mutateAsync({ update: patch })
      onView?.(next)
      setSaved(true)
      // 不在这里自动触发检查：配置切换只改变「下次检查用什么源」，
      // 立即检查由用户点按钮（避免关闭自动检查后又被一次强制检查打脸）。
      return true
    } catch (cause) {
      setError(normalizeError(cause))
      return false
    }
  }

  function toggleAutoCheck() {
    void saveUpdatePatch({ updateCheck: !settings.updateCheck })
  }

  async function toggleAutoHotUpdate() {
    const next = settings.autoHotUpdate === false
    const ok = await saveUpdatePatch({ autoHotUpdate: next })
    if (
      ok &&
      !next &&
      state?.updateKind === 'hot' &&
      state?.status === 'downloaded' &&
      state?.installOnQuit === true
    ) {
      await update.setInstallOnQuit(false)
    }
  }

  function chooseSource(nextSource) {
    if (saveSettingsMutation.isPending) return
    sourceRef.current = nextSource
    setSourceDraft(nextSource)
    setError(null)
    setSaved(false)
    if (nextSource === 'github') {
      if (settings.updateSource !== 'github') void saveUpdatePatch({ updateSource: 'github' })
      return
    }
    // 从 GitHub 切到自定义且尚未填镜像地址时，先展开输入框让用户填写，不立刻触发 400 死锁。
    const trimmed = mirror.trim()
    if (!trimmed || !validMirror) return
    if (settings.updateSource === 'custom' && trimmed === (settings.updateMirrorUrl ?? '')) return
    void saveUpdatePatch({ updateSource: 'custom', updateMirrorUrl: trimmed })
  }

  function submitMirror() {
    const value = mirror.trim()
    if (sourceRef.current !== 'custom' || saveSettingsMutation.isPending) return
    // 尚未切到 custom 且输入框仍为空时（例如失焦未输入），留在草稿态等待输入。
    if (!value && settings.updateSource !== 'custom') return
    if (!validMirror) { setError({ message: t('settings.update.mirror.invalid') }); return }
    if (settings.updateSource === 'custom' && value === (settings.updateMirrorUrl ?? '')) return
    void saveUpdatePatch({ updateSource: 'custom', updateMirrorUrl: value })
  }

  if (status === 'error') {
    return (
      <div className="ofs-settings-error-state">
        <p className="ofs-settings-error" role="alert">
          {t('studio.settings.loadFailed')}
          {error ? ` · ${settingsErrorText(t, error)}` : ''}
        </p>
        {onRetry ? (
          <button type="button" className="ofs-chip" onClick={onRetry}>
            {t('studio.settings.retry')}
          </button>
        ) : null}
      </div>
    )
  }

  if (status !== 'ready' || !view) {
    return <p className="ofs-settings-note">{t('studio.settings.loading')}</p>
  }

  return (
    <div className="ofs-settings-pane ofs-update-settings">
      <div className="ofs-update-overview">
      <div className="ofs-settings-row">
        <span className="ofs-settings-label">{t('settings.update.current')}</span>
        <div className="ofs-update-setting-value">
          <strong>{state?.current || view.version || '—'}</strong>
          {state?.shellVersion && state?.bundleVersion && state.bundleVersion !== state.shellVersion ? (
            <span className="ofs-settings-hint">
              {formatText(t('studio.update.shellVersion'), { version: state.shellVersion })}
            </span>
          ) : null}
          {state?.latest && state.hasUpdate ? (
            <span className="ofs-update-setting-latest">
              {formatText(t('settings.update.latest'), { version: state.latest })}
            </span>
          ) : null}
        </div>
      </div>
      <button type="button" className="ofs-chip ofs-update-check" onClick={() => update.check()}
        disabled={saving || update.busy || update.actions.canCheck === false} aria-busy={update.busy}>
        <Icon name="refresh" size={13} />
        {update.busy ? t('settings.update.checking') : t('settings.update.checkNow')}
      </button>
      <div className="ofs-update-setting-status" role="status" aria-live="polite">
        <span className={`ofs-update-status is-${state?.status ?? 'idle'}`}>
          {formatText(t(updateStatusKey(state)), { version: state?.current || view.version || '—' })}
        </span>
        {state?.hasUpdate ? <span>{updateAvailableText(t, state)}</span> : null}
        <span className="ofs-update-setting-time">
          {state?.checkedAt ? formatText(t('settings.update.lastChecked'), { time: lastCheckedText(state.checkedAt, t.lang) }) : t('settings.update.neverChecked')}
        </span>
      </div>
      {state?.hasUpdate && notes.items.length > 0 ? (
        <div className="ofs-update-notes is-settings" aria-label={t('studio.update.releaseNotesTitle')}>
          <p className="ofs-update-notes-title">{t('studio.update.releaseNotesTitle')}</p>
          <ul className="ofs-update-notes-list">
            {notes.items.map((entry, index) => (
              <li
                key={`${entry.kind}-${index}`}
                className={entry.kind === 'heading' ? 'ofs-update-notes-heading' : entry.kind === 'text' ? 'ofs-update-notes-text' : 'ofs-update-notes-item'}
              >
                {entry.text}
              </li>
            ))}
          </ul>
          {notes.truncated ? (
            <p className="ofs-update-notes-more">{t('studio.update.releaseNotesMore')}</p>
          ) : null}
        </div>
      ) : null}
      {state?.releaseUrl && state.hasUpdate ? <button type="button" className="ofs-chip" onClick={() => update.openRelease(state.releaseUrl)}>{t('studio.update.action.openRelease')}</button> : null}
      {update.actions.canDownload ? <button type="button" className="ofs-btn is-primary" disabled={update.busy} onClick={() => update.download()}>{t('studio.update.action.download')}</button> : null}
      </div>

      <div className="ofs-settings-row">
        <div className="ofs-settings-label-row">
          <span className="ofs-settings-label">{t('settings.update.autoCheck.label')}</span>
          <SettingsSwitch label={t('settings.update.autoCheck.label')} checked={settings.updateCheck} disabled={saving} onChange={toggleAutoCheck}
            onText={t('settings.update.autoCheck.on')} offText={t('settings.update.autoCheck.off')} />
        </div>
        <p className="ofs-settings-hint">{t('settings.update.autoCheck.hint')}</p>
      </div>

      <div className="ofs-settings-row">
        <div className="ofs-settings-label-row">
          <span className="ofs-settings-label">{t('settings.update.autoHot.label')}</span>
          <SettingsSwitch
            label={t('settings.update.autoHot.label')}
            checked={settings.autoHotUpdate !== false}
            disabled={saving || !settings.updateCheck}
            onChange={toggleAutoHotUpdate}
            onText={t('settings.update.autoHot.on')}
            offText={t('settings.update.autoHot.off')}
          />
        </div>
        <p className="ofs-settings-hint">{t('settings.update.autoHot.hint')}</p>
      </div>

      <div className="ofs-settings-row">
        <span className="ofs-settings-label">{t('settings.update.source.label')}</span>
        <div className="ofs-settings-options" role="radiogroup" aria-label={t('settings.update.source.label')}>
          {['github', 'custom'].map((id) => (
            <label key={id} className={`ofs-settings-option${sourceDraft === id ? ' is-on' : ''}`}>
              <input
                type="radio"
                name="ofs-update-source"
                value={id}
                checked={sourceDraft === id}
                disabled={saving}
                onChange={() => chooseSource(id)}
              />
              <span>{t(`settings.update.source.${id}`)}</span>
            </label>
          ))}
        </div>
      </div>

      {sourceDraft === 'custom' ? (
        <>
          <div className="ofs-settings-row">
            <label className="ofs-settings-label" htmlFor={mirrorId}>{t('settings.update.mirror.label')}</label>
            <input
              id={mirrorId}
              className="ofs-settings-input"
              type="url"
              inputMode="url"
              spellCheck={false}
              aria-label={t('settings.update.mirror.label')}
              aria-invalid={Boolean(error && !validMirror)}
              value={mirror}
              placeholder={t('settings.update.mirror.placeholder')}
              disabled={saving}
              onChange={(event) => { setMirror(event.target.value); setError(null); setSaved(false) }}
              onBlur={submitMirror}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.isComposing) {
                  event.preventDefault()
                  submitMirror()
                }
              }}
            />
            <p className="ofs-settings-hint">{t('settings.update.mirror.hint')}</p>
          </div>
        </>
      ) : null}


      {state?.status === 'downloading' ? (
        <>
          <div
            className="ofs-update-progress"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            aria-label={t('studio.update.status.downloading')}
          >
            <span className="ofs-update-progress-fill" style={{ width: `${percent}%` }} />
          </div>
          <p className="ofs-update-progress-text">
            {percent}%{progressTextOf(state) ? ` · ${progressTextOf(state)}` : ''}
          </p>
        </>
      ) : null}

      {state?.status === 'downloaded' && canApplyUpdate(state) ? (
        <div className="ofs-update-setting-actions">
          <button type="button" className="ofs-btn is-primary" onClick={() => update.install()} disabled={update.busy}>
            {t(installActionKey(state))}
          </button>
          <label className="ofs-update-quit-option">
            <input
              type="checkbox"
              checked={state.installOnQuit === true}
              disabled={update.busy}
              onChange={() => update.setInstallOnQuit(!(state.installOnQuit === true))}
            />
            <span>
              {t(state.updateKind === 'hot'
                ? 'studio.update.action.applyHotOnQuit'
                : 'studio.update.action.installOnQuit')}
            </span>
          </label>
        </div>
      ) : null}

      {state?.rollbackNotice ? (
        <p className="ofs-settings-error" role="status">
          {formatText(t('studio.update.rollbackNotice'), state.rollbackNotice)}
        </p>
      ) : null}

      {update.gate ? (
        <div className="ofs-update-setting-actions">
          <p className="ofs-settings-error" role="alert">{blocker.message}</p>
          {blocker.canDisconnectAndUpdate ? (
            <button
              type="button"
              className="ofs-btn is-primary"
              disabled={update.busy}
              onClick={() => void update.disconnectAndInstall(blocker.targetLane)}
            >
              {stoppingCompute ? t('studio.update.action.stoppingCompute') : blocker.actionLabel}
            </button>
          ) : null}
        </div>
      ) : null}

      {state?.status === 'error' ? (
        <p className="ofs-settings-error" role="alert">{updateErrorText(t, state)}</p>
      ) : null}

      {state && !canApplyUpdate(state) && formKey && !(state.canHotUpdate && state.updateKind === null) ? (
        <p className="ofs-settings-hint">{t(formKey)}</p>
      ) : null}

      {error ? (
        <p className="ofs-settings-error" role="alert">
          {t('settings.update.saveFailed')}
          {settingsErrorText(t, error) ? ` · ${settingsErrorText(t, error)}` : ''}
        </p>
      ) : null}
      <p className="ofs-settings-auto-save" role="status" aria-live="polite">
        {saved && !saving && !mirrorDirty && !error ? <Icon name="check" size={12} /> : null}
        {t(saving ? 'studio.settings.saving' : mirrorDirty ? 'studio.settings.unsaved' : saved && !error ? 'studio.settings.savedStatus' : 'studio.settings.autoSave')}
      </p>
      {error && mirrorDirty && validMirror ? <button type="button" className="ofs-chip ofs-update-retry" disabled={saving} onClick={submitMirror}>{t('studio.settings.retry')}</button> : null}
    </div>
  )
}

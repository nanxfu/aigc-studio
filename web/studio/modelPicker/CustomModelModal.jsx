import React from 'react'

import { CUSTOM_MODEL_ARCHETYPES } from '../../../shared/custom-models.js'
import {
  useDownloadCustomModelMutation,
  useInspectCustomModelMutation,
  useSaveCustomModelMutation,
} from '../../query/useCustomModelsQueries.ts'
import { Icon } from '../icons.jsx'

function formatGb(bytes) {
  if (!Number.isFinite(Number(bytes)) || Number(bytes) <= 0) return ''
  const gb = Number(bytes) / (1024 ** 3)
  return gb >= 1 ? `${gb.toFixed(2)} GB` : `${Math.round(Number(bytes) / (1024 ** 2))} MB`
}

export function CustomModelModal({
  open,
  t,
  provider = '',
  initialUrl = '',
  onClose,
  onSaved,
  onOpenSettings = null,
}) {
  const [mode, setMode] = React.useState('url')
  const [urlInput, setUrlInput] = React.useState(initialUrl)
  const [pathInput, setPathInput] = React.useState('')
  const [draft, setDraft] = React.useState(null)
  const [errorMsg, setErrorMsg] = React.useState('')
  const [errorCode, setErrorCode] = React.useState('')

  const inspectMutation = useInspectCustomModelMutation()
  const saveMutation = useSaveCustomModelMutation()
  const downloadMutation = useDownloadCustomModelMutation()

  React.useEffect(() => {
    if (open) {
      setErrorMsg('')
      setErrorCode('')
      if (initialUrl) {
        setMode('url')
        setUrlInput(initialUrl)
      }
    }
  }, [open, initialUrl])

  if (!open) return null

  const busy = inspectMutation.isPending || saveMutation.isPending || downloadMutation.isPending

  async function handleInspect(event) {
    event?.preventDefault()
    setErrorMsg('')
    setErrorCode('')
    setDraft(null)
    try {
      const payload = mode === 'local' ? { path: pathInput.trim() } : { url: urlInput.trim() }
      const res = await inspectMutation.mutateAsync(payload)
      if (res?.inspected) {
        setDraft({ ...res.inspected })
      }
    } catch (error) {
      setErrorMsg(error?.message || t('studio.customModels.inspectFailed'))
      setErrorCode(error?.code || '')
    }
  }

  async function handleSave({ andDownload = false } = {}) {
    if (!draft) return
    setErrorMsg('')
    setErrorCode('')
    try {
      const res = await saveMutation.mutateAsync(draft)
      if (andDownload && res?.model?.id && res.model.storageMode === 'managed') {
        await downloadMutation.mutateAsync(res.model.id).catch(() => {})
      }
      onSaved?.(res?.model)
      onClose?.()
    } catch (error) {
      setErrorMsg(error?.message || t('studio.customModels.saveFailed'))
      setErrorCode(error?.code || '')
    }
  }

  return (
    <div
      className="ofs-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('studio.customModels.modalTitle')}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose?.()
      }}
    >
      <div className="ofs-modal ofs-custom-model-modal">
        <div className="ofs-modal-head">
          <h3>{t('studio.customModels.modalTitle')}</h3>
          <button
            type="button"
            className="ofs-modal-close"
            aria-label={t('common.close')}
            onClick={() => !busy && onClose?.()}
          >
            <Icon name="x" size={14} />
          </button>
        </div>

        <div className="ofs-custom-model-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'url' ? 'true' : 'false'}
            className={`ofs-model-tab${mode === 'url' ? ' is-on' : ''}`}
            onClick={() => {
              setMode('url')
              setErrorMsg('')
              setErrorCode('')
            }}
          >
            {t('studio.customModels.tabUrl')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'local' ? 'true' : 'false'}
            className={`ofs-model-tab${mode === 'local' ? ' is-on' : ''}`}
            onClick={() => {
              setMode('local')
              setErrorMsg('')
              setErrorCode('')
            }}
          >
            {t('studio.customModels.tabLocal')}
          </button>
        </div>

        <form className="ofs-custom-model-form" onSubmit={handleInspect}>
          {mode === 'url' ? (
            <label className="ofs-field">
              <span>{t('studio.customModels.urlLabel')}</span>
              <div className="ofs-custom-model-input-row">
                <input
                  type="url"
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  placeholder={t('studio.customModels.urlPlaceholder')}
                  disabled={busy}
                  required
                />
                <button type="submit" className="ofs-btn is-primary" disabled={busy || !urlInput.trim()}>
                  {inspectMutation.isPending ? t('studio.customModels.inspecting') : t('studio.customModels.inspect')}
                </button>
              </div>
              <small className="ofs-hint">{t('studio.customModels.urlHint')}</small>
            </label>
          ) : (
            <label className="ofs-field">
              <span>{t('studio.customModels.pathLabel')}</span>
              <div className="ofs-custom-model-input-row">
                <input
                  type="text"
                  value={pathInput}
                  onChange={(e) => setPathInput(e.target.value)}
                  placeholder={t('studio.customModels.pathPlaceholder')}
                  disabled={busy}
                  required
                />
                <button type="submit" className="ofs-btn is-primary" disabled={busy || !pathInput.trim()}>
                  {inspectMutation.isPending ? t('studio.customModels.inspecting') : t('studio.customModels.inspect')}
                </button>
              </div>
              <small className="ofs-hint">{t('studio.customModels.pathHint')}</small>
            </label>
          )}
        </form>

        {errorMsg ? (
          <div className="ofs-custom-model-error" role="alert">
            <span>{errorMsg}</span>
            {errorCode === 'auth_required' && typeof onOpenSettings === 'function' ? (
              <button
                type="button"
                className="ofs-link-btn"
                onClick={() => {
                  onClose?.()
                  onOpenSettings('credentials')
                }}
              >
                {t('studio.customModels.openSettings')}
              </button>
            ) : null}
          </div>
        ) : null}

        {draft ? (
          <div className="ofs-custom-model-preview">
            <label className="ofs-field">
              <span>{t('studio.customModels.nameLabel')}</span>
              <input
                type="text"
                value={draft.name || ''}
                onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))}
                disabled={busy}
              />
            </label>

            <label className="ofs-field">
              <span>{t('studio.customModels.archetypeLabel')}</span>
              <select
                value={draft.archetype || 'sdxl'}
                onChange={(e) => setDraft((prev) => ({ ...prev, archetype: e.target.value }))}
                disabled={busy}
              >
                {Object.values(CUSTOM_MODEL_ARCHETYPES).map((arch) => (
                  <option key={arch.id} value={arch.id}>
                    {arch.label}
                  </option>
                ))}
              </select>
            </label>

            <div className="ofs-custom-model-meta">
              <span className="ofs-badge">{String(draft.format || 'safetensors').toUpperCase()}</span>
              <span className="ofs-badge">
                {draft.storageMode === 'reference'
                  ? t('studio.customModels.storageReference')
                  : t('studio.customModels.storageManaged')}
              </span>
              {draft.sizeBytes > 0 ? <span className="ofs-badge">{formatGb(draft.sizeBytes)}</span> : null}
              {draft.subtype ? <span className="ofs-badge">{draft.subtype}</span> : null}
            </div>

            {Array.isArray(draft.triggers) && draft.triggers.length > 0 ? (
              <div className="ofs-custom-model-triggers">
                <span>{t('studio.customModels.triggersLabel')}: </span>
                <code>{draft.triggers.join(', ')}</code>
              </div>
            ) : null}

            <div className="ofs-modal-actions">
              <button type="button" className="ofs-btn" onClick={() => onClose?.()} disabled={busy}>
                {t('common.cancel')}
              </button>
              {draft.storageMode === 'managed' && provider === 'local-gpu' ? (
                <button
                  type="button"
                  className="ofs-btn is-primary"
                  disabled={busy}
                  onClick={() => void handleSave({ andDownload: true })}
                >
                  {t('studio.customModels.saveAndDownload')}
                </button>
              ) : null}
              <button
                type="button"
                className="ofs-btn is-primary"
                disabled={busy}
                onClick={() => void handleSave({ andDownload: false })}
              >
                {saveMutation.isPending ? t('studio.customModels.saving') : t('studio.customModels.save')}
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}

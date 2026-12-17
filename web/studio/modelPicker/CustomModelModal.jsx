import React from 'react'
import { createPortal } from 'react-dom'

import { CUSTOM_MODEL_ARCHETYPES, isCloudSingleFileSupported } from '../../../shared/custom-models.js'
import { formatText } from '../../logic/format.js'
import {
  useDownloadCustomModelMutation,
  useInspectCustomModelMutation,
  useSaveCustomModelMutation,
} from '../../query/useCustomModelsQueries.ts'
import { desktop } from '../../runtime.js'
import { useFocusTrap } from '../hooks/useFocusTrap.js'
import { Icon } from '../icons.jsx'

function formatGb(bytes) {
  if (!Number.isFinite(Number(bytes)) || Number(bytes) <= 0) return ''
  const gb = Number(bytes) / (1024 ** 3)
  return gb >= 1 ? `${gb.toFixed(2)} GB` : `${Math.round(Number(bytes) / (1024 ** 2))} MB`
}

function fileNameOf(rawPath) {
  const clean = String(rawPath || '').split('?')[0].split('#')[0]
  const parts = clean.split('/').filter(Boolean)
  return parts[parts.length - 1] || clean
}

function slugIdForCandidate(prefix, raw) {
  const clean = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return `${prefix}-${clean || Date.now().toString(36)}`
}

function CustomModelModalInner({
  t,
  provider = '',
  initialUrl = '',
  requiredFamily = '',
  onClose,
  onSaved,
  onOpenSettings = null,
}) {
  const [mode, setMode] = React.useState('url')
  const [urlInput, setUrlInput] = React.useState(initialUrl)
  const [pathInput, setPathInput] = React.useState('')
  const [draft, setDraft] = React.useState(null)
  const [candidates, setCandidates] = React.useState([])
  const [selectedCandidateUrl, setSelectedCandidateUrl] = React.useState('')
  const [errorMsg, setErrorMsg] = React.useState('')
  const [errorCode, setErrorCode] = React.useState('')

  const panelRef = React.useRef(null)
  const closeRef = React.useRef(null)
  const tabRefs = React.useRef({ url: null, local: null })
  const autoInspectedUrlRef = React.useRef('')
  const inspectMutation = useInspectCustomModelMutation()
  const saveMutation = useSaveCustomModelMutation()
  const downloadMutation = useDownloadCustomModelMutation()

  const busy = inspectMutation.isPending || saveMutation.isPending || downloadMutation.isPending
  const canPickLocalFile = typeof desktop().pickFile === 'function'

  function switchMode(nextMode) {
    if (busy || nextMode === mode) return
    setMode(nextMode)
    setDraft(null)
    setCandidates([])
    setErrorMsg('')
    setErrorCode('')
  }

  function handleTabKeyDown(event) {
    const nextMode = event.key === 'ArrowRight' || event.key === 'ArrowDown'
      ? (mode === 'url' ? 'local' : 'url')
      : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
        ? (mode === 'url' ? 'local' : 'url')
        : event.key === 'Home'
          ? 'url'
          : event.key === 'End'
            ? 'local'
            : null
    if (!nextMode) return
    event.preventDefault()
    switchMode(nextMode)
    tabRefs.current[nextMode]?.focus()
  }

  useFocusTrap({
    panelRef,
    initialFocusRef: closeRef,
    onClose: () => {
      if (!busy) onClose?.()
    },
  })

  const runInspect = React.useCallback(async (payload) => {
    setErrorMsg('')
    setErrorCode('')
    setDraft(null)
    setCandidates([])
    setSelectedCandidateUrl('')
    try {
      const res = await inspectMutation.mutateAsync(payload)
      if (res?.inspected) {
        const inspected = res.inspected
        const list = Array.isArray(inspected.candidates) ? inspected.candidates : []
        setCandidates(list)
        setSelectedCandidateUrl(inspected.downloadUrl || list[0]?.url || '')
        setDraft({ ...inspected })
      }
    } catch (error) {
      setErrorMsg(error?.message || t('studio.customModels.inspectFailed'))
      setErrorCode(error?.code || '')
    }
  }, [inspectMutation, t])

  React.useEffect(() => {
    const trimmed = String(initialUrl || '').trim()
    if (!trimmed || autoInspectedUrlRef.current === trimmed) return
    autoInspectedUrlRef.current = trimmed
    void runInspect({ url: trimmed })
  }, [initialUrl, runInspect])

  async function handleInspect(event) {
    event?.preventDefault()
    const payload = mode === 'local' ? { path: pathInput.trim() } : { url: urlInput.trim() }
    await runInspect(payload)
  }

  function handleSelectCandidate(nextUrl) {
    setSelectedCandidateUrl(nextUrl)
    const picked = candidates.find((c) => c.url === nextUrl)
    if (!picked) return
    const nextFileName = fileNameOf(picked.path)
    const nextFormat = picked.format || (nextFileName.toLowerCase().endsWith('.gguf') ? 'gguf' : 'safetensors')
    const displayName = nextFileName.replace(/\.(safetensors|gguf)$/i, '')
    setDraft((prev) => {
      if (!prev) return prev
      return {
        ...prev,
        id: slugIdForCandidate(prev.sourceType === 'modelscope' ? 'ms' : 'hf', displayName),
        name: displayName,
        fileName: nextFileName,
        format: nextFormat,
        downloadUrl: picked.url,
        sourceUrl: picked.url,
        sizeBytes: Number(picked.sizeBytes) > 0 ? Number(picked.sizeBytes) : 0,
        sha256: String(picked.sha256 || '').toLowerCase(),
      }
    })
  }

  async function handleBrowseLocalFile() {
    if (busy || !canPickLocalFile) return
    const pickedPath = await desktop().pickFile({
      filters: [{ name: 'Model Weights', extensions: ['safetensors', 'gguf'] }],
    })
    if (pickedPath) {
      setPathInput(pickedPath)
      setErrorMsg('')
      setErrorCode('')
    }
  }

  async function handleSave({ andDownload = false } = {}) {
    if (!draft) return
    setErrorMsg('')
    setErrorCode('')
    try {
      const res = await saveMutation.mutateAsync(draft)
      let downloadStarted = false
      if (andDownload && res?.model?.id && res.model.storageMode === 'managed') {
        try {
          await downloadMutation.mutateAsync(res.model.id)
          downloadStarted = true
        } catch (dlError) {
          await onSaved?.(res?.model, { downloadStarted: false })
          setErrorMsg(`${t('studio.customModels.downloadStartFailed')}${dlError?.message ? `：${dlError.message}` : ''}`)
          setErrorCode(dlError?.code || '')
          return
        }
      }
      await onSaved?.(res?.model, { downloadStarted })
      onClose?.()
    } catch (error) {
      setErrorMsg(error?.message || t('studio.customModels.saveFailed'))
      setErrorCode(error?.code || '')
    }
  }

  const settingsField = /huggingface|hf-mirror/i.test(urlInput) ? 'hfToken' : 'civitaiApiKey'
  const draftCloudSupported = draft
    ? draft.storageMode === 'managed' && isCloudSingleFileSupported(draft.archetype, draft.format)
    : false
  const canDownloadNow = Boolean(
    draft
    && draft.storageMode === 'managed'
    && provider === 'local-gpu',
  )

  return (
    <div
      className="ofs-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ofs-custom-model-title"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose?.()
      }}
    >
      <div className="ofs-modal ofs-custom-model-modal" ref={panelRef}>
        <div className="ofs-modal-head">
          <h3 id="ofs-custom-model-title">{t('studio.customModels.modalTitle')}</h3>
          <button
            ref={closeRef}
            type="button"
            className="ofs-modal-close"
            aria-label={t('window.close')}
            onClick={() => !busy && onClose?.()}
          >
            <Icon name="close" size={14} />
          </button>
        </div>

        {requiredFamily ? (
          <div className="ofs-custom-model-context" role="note">
            <Icon name="sparkles" size={13} />
            <span>{formatText(t('studio.customModels.requiredFamilyHint'), { family: requiredFamily })}</span>
          </div>
        ) : null}

        <div
          className="ofs-custom-model-tabs"
          role="tablist"
          aria-label={t('studio.customModels.methodLabel')}
          onKeyDown={handleTabKeyDown}
        >
          <button
            ref={(node) => { tabRefs.current.url = node }}
            type="button"
            role="tab"
            id="ofs-custom-model-tab-url"
            aria-selected={mode === 'url'}
            aria-controls="ofs-custom-model-panel"
            tabIndex={mode === 'url' ? 0 : -1}
            className={`ofs-model-tab${mode === 'url' ? ' is-on' : ''}`}
            disabled={busy}
            onClick={() => switchMode('url')}
          >
            {t('studio.customModels.tabUrl')}
          </button>
          <button
            ref={(node) => { tabRefs.current.local = node }}
            type="button"
            role="tab"
            id="ofs-custom-model-tab-local"
            aria-selected={mode === 'local'}
            aria-controls="ofs-custom-model-panel"
            tabIndex={mode === 'local' ? 0 : -1}
            className={`ofs-model-tab${mode === 'local' ? ' is-on' : ''}`}
            disabled={busy}
            onClick={() => switchMode('local')}
          >
            {t('studio.customModels.tabLocal')}
          </button>
        </div>

        <form
          id="ofs-custom-model-panel"
          className="ofs-custom-model-form"
          role="tabpanel"
          aria-labelledby={`ofs-custom-model-tab-${mode}`}
          aria-busy={inspectMutation.isPending}
          onSubmit={handleInspect}
        >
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
                <button
                  type="submit"
                  className="ofs-btn is-primary"
                  disabled={busy || !urlInput.trim()}
                  aria-busy={inspectMutation.isPending}
                >
                  {inspectMutation.isPending ? <span className="ofs-custom-model-spinner" aria-hidden="true" /> : null}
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
                {canPickLocalFile ? (
                  <button
                    type="button"
                    className="ofs-btn"
                    disabled={busy}
                    onClick={() => void handleBrowseLocalFile()}
                  >
                    {t('studio.customModels.browseFile')}
                  </button>
                ) : null}
                <button
                  type="submit"
                  className="ofs-btn is-primary"
                  disabled={busy || !pathInput.trim()}
                  aria-busy={inspectMutation.isPending}
                >
                  {inspectMutation.isPending ? <span className="ofs-custom-model-spinner" aria-hidden="true" /> : null}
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
                  onOpenSettings(null, 'compute', { field: settingsField })
                }}
              >
                {t('studio.customModels.openSettings')}
              </button>
            ) : null}
          </div>
        ) : null}

        {draft ? (
          <div className="ofs-custom-model-preview" aria-busy={saveMutation.isPending || downloadMutation.isPending}>
            {draft.warning ? (
              <div className="ofs-custom-model-warning" role="status">
                <span>{draft.warning}</span>
              </div>
            ) : null}

            {candidates.length > 1 ? (
              <label className="ofs-field">
                <span>{t('studio.customModels.candidatesLabel')}</span>
                <select
                  value={selectedCandidateUrl}
                  onChange={(e) => handleSelectCandidate(e.target.value)}
                  disabled={busy}
                >
                  {candidates.map((cand) => (
                    <option key={cand.url} value={cand.url}>
                      {`${cand.path}${cand.sizeBytes > 0 ? ` (${formatGb(cand.sizeBytes)})` : ''}`}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}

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
              {draft.scanStatus?.pickleScan === 'Success' && draft.scanStatus?.virusScan === 'Success' ? (
                <span className="ofs-badge is-ok">{t('studio.customModels.scanVerified')}</span>
              ) : null}
              {draft.storageMode === 'reference' || !draftCloudSupported ? (
                <span className="ofs-badge is-muted">{t('studio.customModels.badgeLocalOnly')}</span>
              ) : null}
            </div>

            {Array.isArray(draft.triggers) && draft.triggers.length > 0 ? (
              <div className="ofs-custom-model-triggers">
                <span>{t('studio.customModels.triggersLabel')}</span>
                <code>{draft.triggers.join(', ')}</code>
              </div>
            ) : null}

            <div className="ofs-modal-actions">
              <button type="button" className="ofs-btn" onClick={() => onClose?.()} disabled={busy}>
                {t('studio.settings.cancel')}
              </button>
              {canDownloadNow ? (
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
                className={canDownloadNow ? 'ofs-btn' : 'ofs-btn is-primary'}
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

export function CustomModelModal(props) {
  if (!props.open) return null
  const content = <CustomModelModalInner {...props} />
  const portalHost =
    typeof document !== 'undefined' ? document.querySelector('.ofs-root') || document.body : null
  return portalHost ? createPortal(content, portalHost) : content
}

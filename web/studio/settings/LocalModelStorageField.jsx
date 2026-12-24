/**
 * 全局本机模型目录的唯一编辑控件。
 *
 * 「生图算力」与「本机模型」两个页签共用同一份 /api/local-models/dir，
 * 避免用户在两处看到不同的默认目录或各自维护一套路径。
 */

import React from 'react'

import {
  useLocalModelsDirQuery,
  useSaveLocalModelsDirMutation,
} from '../../query/useLocalModelQueries.ts'
import { normalizeError } from '../../query/errors.ts'
import { localGpuDiskUsageBytesOf } from '../../../shared/local-gpu-ui.js'
import { formatText } from '../../logic/format.js'
import { desktop } from '../../runtime.js'
import { Icon } from '../icons.jsx'
import { settingsErrorText } from '../../logic/settings.js'

function formatBytes(bytes) {
  const n = Number(bytes) || 0
  if (n <= 0) return '0 MB'
  if (n >= 1024 * 1024 * 1024) return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

export function LocalModelStorageField({ t, onChanged = null, onStateChange = null, collapsible = false, summary = false, usageModels = null, localGpu = null }) {
  const [expanded, setExpanded] = React.useState(false)
  const fieldId = React.useId()
  const inputRef = React.useRef(null)
  const [draft, setDraft] = React.useState('')
  const [error, setError] = React.useState('')
  const [saved, setSaved] = React.useState(false)
  const [reloadKey, setReloadKey] = React.useState(0)
  const lockRef = React.useRef(false)
  const dirQuery = useLocalModelsDirQuery()
  const saveMutation = useSaveLocalModelsDirMutation()
  const data = dirQuery.data ?? { dir: '', defaultDir: '', customDir: '', overrideDir: '', models: [] }
  const loading = dirQuery.isPending
  const saving = saveMutation.isPending
  const dirty = !loading && !data.overrideDir && draft.trim() !== data.customDir
  const showEditor = summary ? expanded : !collapsible || expanded
  React.useEffect(() => {
    if (summary && expanded) inputRef.current?.focus()
  }, [summary, expanded])
  const bridge = desktop()
  const canPickDirectory = Boolean(bridge && typeof bridge.pickDirectory === 'function')

  // 目录来自 Query 缓存；本地只保留用户正在输入的草稿，避免每次轮询把光标位置冲掉。
  const appliedDirRef = React.useRef('')
  React.useEffect(() => {
    if (!dirQuery.data) return
    const customDir = dirQuery.data.customDir || ''
    if (appliedDirRef.current === customDir) return
    appliedDirRef.current = customDir
    setDraft(customDir)
  }, [dirQuery.data])

  React.useEffect(() => {
    if (!dirQuery.isError) return
    setError(settingsErrorText(t, normalizeError(dirQuery.error)) || t('settings.localModels.dirLoadFailed'))
  }, [dirQuery.isError, dirQuery.error, t])

  React.useEffect(() => {
    if (reloadKey === 0) return
    void dirQuery.refetch()
  }, [reloadKey, dirQuery])

  const saveRef = React.useRef(save)
  saveRef.current = save
  React.useEffect(() => {
    onStateChange?.({ dirty, busy: saving, canSave: !loading && !data.overrideDir, save: () => saveRef.current(draft.trim()) })
  }, [dirty, saving, loading, data.overrideDir, draft, onStateChange])

  async function save(nextDir) {
    if (lockRef.current || loading || data.overrideDir) return false
    lockRef.current = true
    setError('')
    try {
      const savedDir = await saveMutation.mutateAsync(nextDir)
      appliedDirRef.current = savedDir
      onChanged?.({ ok: true, customDir: savedDir })
      setSaved(true)
      return true
    } catch (cause) {
      setError(settingsErrorText(t, normalizeError(cause)) || t('settings.localModels.dirSaveFailed'))
      return false
    } finally {
      lockRef.current = false
    }
  }

  async function pickDirectory() {
    if (!canPickDirectory || lockRef.current || loading) return
    const picked = await bridge.pickDirectory()
    if (!picked) return
    setDraft(picked)
    await save(picked)
  }

  const readyBytes = (usageModels || data.models)
    .filter((item) => item.status === 'ready')
    .reduce((sum, item) => sum + (Number(item.bytes) || 0), 0) + localGpuDiskUsageBytesOf(localGpu)

  const freeBytes = Number(data.diskFreeBytes)
  const hasFreeBytes = Number.isFinite(freeBytes) && freeBytes > 0
  const warmupMinFreeBytes = Number(data.warmupMinFreeBytes) || 10 * 1024 * 1024 * 1024
  const lowDiskForWarmup = hasFreeBytes && freeBytes < warmupMinFreeBytes
  const usageLabel = hasFreeBytes
    ? `${formatText(t('settings.localModels.diskUsage'), { size: formatBytes(readyBytes) })} · ${formatText(t('settings.localModels.diskFree'), { free: formatBytes(freeBytes) })}`
    : formatText(t('settings.localModels.diskUsage'), { size: formatBytes(readyBytes) })

  return (
    <div className="ofs-settings-field" data-testid="local-model-storage">
      {summary ? (
        <>
          <div className="ofs-settings-label-row">
            <span className="ofs-settings-label">{t('settings.localModels.dirTitle')}</span>
            <span className="ofs-settings-muted">{usageLabel}</span>
          </div>
          <div className="ofs-local-storage-summary">
            <span className="ofs-local-storage-path" title={data.dir || data.defaultDir}>{loading ? t('studio.settings.loading') : data.dir || data.defaultDir || '—'}</span>
            {!data.overrideDir ? <button type="button" className="ofs-settings-text-btn" aria-expanded={expanded} aria-controls={fieldId} disabled={loading || saving} onClick={() => setExpanded(open => !open)}>
              {t(expanded ? 'settings.localModels.doneEditing' : 'settings.localModels.changeDir')}
            </button> : null}
          </div>
          {lowDiskForWarmup ? <small className="ofs-settings-hint">{t('settings.localModels.diskLowWarmup')}</small> : null}
          {data.overrideDir ? <small className="ofs-settings-hint">{t('settings.localModels.overrideHint')}</small> : null}
        </>
      ) : collapsible ? (
        <button
          type="button"
          className="ofs-settings-advanced-toggle ofs-local-gpu-storage-toggle"
          aria-expanded={expanded}
          aria-controls={fieldId}
          onClick={() => setExpanded((open) => !open)}
        >
          <span>{t('settings.localModels.dirTitle')}</span>
          <span className="ofs-local-gpu-storage-summary">
            <span className="ofs-settings-muted">
              {formatText(t('settings.localModels.diskUsage'), { size: formatBytes(readyBytes) })}
            </span>
            <Icon name={expanded ? 'chevronDown' : 'chevronRight'} size={13} />
          </span>
        </button>
      ) : (
        <div className="ofs-settings-label-row">
          <span className="ofs-settings-label">{t('settings.localModels.dirTitle')}</span>
          <span className="ofs-settings-muted">
            {formatText(t('settings.localModels.diskUsage'), { size: formatBytes(readyBytes) })}
          </span>
        </div>
      )}
      <div id={fieldId} hidden={!showEditor}>
        <div className="ofs-local-models-dir-row">
          <input
            ref={inputRef}
            type="text"
            className="ofs-settings-input ofs-grow"
            value={draft}
            disabled={saving || loading || Boolean(data.overrideDir)}
            placeholder={data.defaultDir || t('settings.localModels.dirPlaceholder')}
            aria-label={t('settings.localModels.dirTitle')}
            onChange={(event) => { setDraft(event.target.value); setError(''); setSaved(false) }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); if (dirty) void save(draft.trim()) }
            }}
            onBlur={() => {
              const trimmed = draft.trim()
              if (trimmed !== (data.customDir || '')) void save(trimmed)
            }}
          />
          {canPickDirectory ? (
            <button
              type="button"
              className="ofs-chip"
              disabled={saving || loading || Boolean(data.overrideDir)}
              onClick={() => void pickDirectory()}
            >
              <Icon name="folderOpen" size={13} />
              {t('settings.localModels.browse')}
            </button>
          ) : null}
          {data.customDir && !data.overrideDir ? (
            <button
              type="button"
              className="ofs-chip"
              disabled={saving}
              onClick={() => void save('')}
            >
              {t('settings.localModels.resetDir')}
            </button>
          ) : null}
        </div>
        {!summary && (!collapsible || data.overrideDir) ? (
          <small className="ofs-settings-hint ofs-storage-path" title={data.dir || data.defaultDir}>
            {data.overrideDir
              ? t('settings.localModels.overrideHint')
              : formatText(t('settings.localModels.effectiveDir'), {
                  dir: data.dir || data.defaultDir || '—',
                })}
          </small>
        ) : null}
        {saving || saved ? <p className="ofs-settings-inline-feedback" role="status">
          {saved && !saving ? <Icon name="check" size={12} /> : null}
          {t(saving ? 'studio.settings.saving' : 'studio.settings.savedStatus')}
        </p> : null}
      </div>
      {error ? <p className="ofs-settings-error" role="alert">{error}</p> : null}
      {error && !data.dir ? <button type="button" className="ofs-chip ofs-storage-retry" onClick={() => setReloadKey(key => key + 1)}>{t('studio.settings.retry')}</button> : null}
    </div>
  )
}

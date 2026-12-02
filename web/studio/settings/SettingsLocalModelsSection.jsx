/**
 * 「本机模型」页签：统一管理视觉 / 抠图 / 深度 / 超分等端侧 ONNX 与存储目录。
 *
 * 生图算力硬件、引擎状态与绘画权重下载都在「生图算力」页签和顶栏模型卡中，
 * 就绪后说明对应能力，并在保存设置草稿后衔接到使用入口。
 */

import React from 'react'

import { BUILTIN_LOCAL_ENGINES, LOCAL_MODELS } from '../../../shared/local-models.js'
import {
  localGpuAllModelAssets,
  localGpuModelStateOf,
  localGpuNeededBytesOf,
} from '../../../shared/local-gpu-assets.js'
import {
  deleteLocalModel,
  downloadLocalModel,
  fetchLocalGpuConfig,
  fetchLocalModels,
  toggleLocalModel,
} from '../../api/localModels.js'
import { useLocalGpuSetup } from '../../hooks/useLocalGpuSetup.js'
import { normalizeLocalGpuView } from '../../logic/localGpu.js'
import { formatText } from '../../logic/format.js'
import { downloadProgressOf, formatTransferBytes } from '../../logic/download.js'
import { Icon } from '../icons.jsx'
import { LocalModelStorageField } from './LocalModelStorageField.jsx'
import { settingsErrorText } from '../../logic/settings.js'

function formatBytes(bytes) {
  const n = Number(bytes) || 0
  if (n <= 0) return '0 MB'
  if (n >= 1024 * 1024 * 1024) return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

export function SettingsLocalModelsSection({
  t,
  localGpu: propLocalGpu = null,
  hardware = null,
  onLocalGpuChanged = null,
  onStateChange = null,
  onOpenWorkshop = null,
  navigationBusy = false,
}) {
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState('')
  const [models, setModels] = React.useState([])
  const [fetchedLocalGpu, setFetchedLocalGpu] = React.useState(null)
  const [busyId, setBusyId] = React.useState('')
  const [confirmDeleteId, setConfirmDeleteId] = React.useState('')
  const [confirmDeleteGpuKey, setConfirmDeleteGpuKey] = React.useState('')
  const [gpuError, setGpuError] = React.useState('')
  const [storageState, setStorageState] = React.useState({ dirty: false, busy: false, canSave: false })
  const storageActionsRef = React.useRef({})
  const actionLockRef = React.useRef(false)
  const aliveRef = React.useRef(false)
  const refreshSeqRef = React.useRef(0)
  const previousModels = React.useRef(new Map())
  const [justReady, setJustReady] = React.useState([])
  const localGpu = propLocalGpu || fetchedLocalGpu
  const refreshLocalGpu = React.useCallback(async () => {
    try { await onLocalGpuChanged?.() } catch {}
    if (propLocalGpu) return
    try {
      const res = await fetchLocalGpuConfig()
      if (aliveRef.current && res?.ok && res.config) setFetchedLocalGpu(normalizeLocalGpuView(res.config))
    } catch {}
  }, [propLocalGpu, onLocalGpuChanged])
  const gpuSetup = useLocalGpuSetup({ onReady: refreshLocalGpu })

  React.useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])
  const reportStorage = React.useCallback((state) => {
    storageActionsRef.current = state
    setStorageState((previous) => (
      previous.dirty === state.dirty && previous.busy === state.busy && previous.canSave === state.canSave
        ? previous
        : { dirty: state.dirty, busy: state.busy, canSave: state.canSave }
    ))
  }, [])
  React.useEffect(() => {
    onStateChange?.({
      ...storageState,
      busy: storageState.busy || Boolean(busyId) || gpuSetup.active,
      save: () => storageActionsRef.current.save?.(),
    })
  }, [storageState.dirty, storageState.canSave, storageState.busy, busyId, gpuSetup.active, onStateChange])

  const refresh = React.useCallback(async () => {
    const seq = ++refreshSeqRef.current
    const res = await fetchLocalModels()
    if (!aliveRef.current || seq !== refreshSeqRef.current) return
    setLoading(false)
    if (!res.ok) {
      setError(settingsErrorText(t, res) || t('studio.settings.loadFailed'))
      return
    }
    const nextModels = Array.isArray(res.models) ? res.models : []
    const completed = nextModels.filter(item => item.status === 'ready' && previousModels.current.get(item.id) === 'downloading').map(item => item.id)
    if (completed.length) setJustReady(previous => [...new Set([...previous, ...completed])])
    previousModels.current = new Map(nextModels.map(item => [item.id, item.status]))
    setModels(nextModels)
  }, [t.lang])

  React.useEffect(() => {
    void refresh()
    if (!propLocalGpu) {
      fetchLocalGpuConfig().then((res) => {
        if (aliveRef.current && res?.ok && res.config) setFetchedLocalGpu(normalizeLocalGpuView(res.config))
      }).catch(() => {})
    }
  }, [refresh, propLocalGpu])

  const hasDownloading = models.some((item) => item.status === 'downloading')
  React.useEffect(() => {
    if (!hasDownloading) return undefined
    const timer = setInterval(() => { void refresh() }, 500)
    return () => clearInterval(timer)
  }, [hasDownloading, refresh])

  async function run(id, action) {
    if (actionLockRef.current) return
    actionLockRef.current = true
    setBusyId(id)
    setError('')
    try {
      const res = await action(id)
      await refresh()
      if (!aliveRef.current) return
      setConfirmDeleteId('')
      if (!res.ok) setError(settingsErrorText(t, res) || t('studio.settings.loadFailed'))
    } catch { if (aliveRef.current) setError(t('studio.settings.loadFailed')) }
    finally { actionLockRef.current = false; if (aliveRef.current) setBusyId('') }
  }

  async function handleToggle(item) {
    if (item.disabledBy === 'env') return
    await run(item.id, () => toggleLocalModel(item.id, Boolean(item.disabled)))
  }

  const localGenAssets = React.useMemo(
    () => localGpuAllModelAssets().filter((item) => item.available !== false),
    [],
  )
  const vramGb = Number(hardware?.evaluation?.profile?.vramGb) || 0

  async function handleGpuDownload(item) {
    if (gpuSetup.active || actionLockRef.current) return
    setGpuError('')
    setConfirmDeleteGpuKey('')
    const neededBytes = localGpuNeededBytesOf(item, localGpu)
    const res = await gpuSetup.start(item.presetId, item.variantId, {
      presetId: item.key,
      phase: 'checking',
      downloadedBytes: 0,
      totalBytes: (neededBytes || item.bytes) + (!localGpu?.engineReady ? Number(localGpu?.engineBytes) || 0 : 0),
      message: '',
    })
    if (aliveRef.current && res && !res.ok && res.message) setGpuError(res.message)
  }

  async function handleGpuDelete(item) {
    if (gpuSetup.active || actionLockRef.current) return
    setGpuError('')
    const res = await gpuSetup.remove(item.presetId, item.variantId)
    if (!aliveRef.current) return
    setConfirmDeleteGpuKey('')
    if (!res?.ok) {
      setGpuError(res?.message || t('settings.localModels.deleteFailed'))
      return
    }
    await refreshLocalGpu()
  }

  return (
    <div className="ofs-settings-pane ofs-local-models">
      <LocalModelStorageField t={t} localGpu={localGpu} onChanged={() => { void refresh(); void refreshLocalGpu() }} onStateChange={reportStorage} />

      {error ? <p className="ofs-settings-error" role="alert">{error}</p> : null}

      <div className="ofs-settings-section">
        <div className="ofs-settings-block-head">
          <div className="ofs-settings-block-copy">
            <span className="ofs-settings-block-title">{t('settings.localModels.genTitle')}</span>
            <span className="ofs-settings-block-sub">{t('settings.localModels.genHint')}</span>
          </div>
          <button
            type="button"
            className="ofs-chip"
            disabled={loading || Boolean(busyId) || gpuSetup.working}
            onClick={() => { setGpuError(''); void refreshLocalGpu() }}
          >
            <Icon name="refresh" size={12} />
            {t('settings.localModels.refresh')}
          </button>
        </div>
        {gpuError ? <p className="ofs-settings-error" role="alert">{gpuError}</p> : null}
        <div className="ofs-local-models-list">
          {localGenAssets.map((item) => {
            const ready = localGpuModelStateOf(item.presetId, localGpu, item.variantId).downloaded
            const isSetupTarget = gpuSetup.setup?.presetId === item.key || gpuSetup.busyKey === item.key
            const isDownloading = Boolean(isSetupTarget && (gpuSetup.active || ['probing', 'checking', 'downloading', 'saving'].includes(gpuSetup.setup?.phase)))
            const isError = Boolean(isSetupTarget && gpuSetup.setup?.phase === 'error' && !isDownloading)
            const neededBytes = localGpuNeededBytesOf(item, localGpu)
            const hasSharedDiscount = !ready && neededBytes > 0 && neededBytes < item.bytes
            const totalBytes = Number(gpuSetup.setup?.totalBytes) || neededBytes || item.bytes
            const downloadedBytes = Number(gpuSetup.setup?.downloadedBytes) || 0
            const pct = downloadProgressOf({ ...gpuSetup.setup, totalBytes, downloadedBytes }).percent
            const downloadPhase = gpuSetup.cancelling ? 'cancelling' : gpuSetup.setup?.phase || 'checking'
            const minVramGb = item.minVramMb ? (item.minVramMb / 1024).toFixed(1).replace(/\.0$/, '') : ''
            const vramTight = Boolean(vramGb > 0 && item.minVramMb && vramGb * 1024 < item.minVramMb)
            const badgeClass = ready ? 'is-ok' : isError ? 'is-error' : ''
            const statusText = ready
              ? t('settings.localModels.status.ready')
              : isDownloading
                ? downloadPhase === 'downloading' && pct !== null
                  ? formatText(t('settings.localModels.status.downloading'), { pct })
                  : t(`studio.queue.download.${downloadPhase}`)
                : isError
                  ? t('settings.localModels.status.error')
                  : t('settings.localModels.status.missing')
            const metaParts = [
              formatBytes(item.bytes),
              hasSharedDiscount ? formatText(t('settings.localModels.genIncremental'), { size: formatBytes(neededBytes) }) : '',
              minVramGb ? formatText(t(vramTight ? 'settings.localModels.genVramTight' : 'settings.localModels.genVramNeed'), { vram: minVramGb }) : '',
            ].filter(Boolean)
            return (
              <div key={item.key} className="ofs-local-model-card" data-local-gen-id={item.key}>
                <div className="ofs-local-model-head" aria-busy={isDownloading}>
                  <div className="ofs-local-model-title-wrap">
                    <span className="ofs-local-model-title">{item.label}</span>
                    <span className="ofs-local-model-meta">{metaParts.join(' · ')}</span>
                  </div>
                  <span className={`ofs-settings-block-badge ${badgeClass}`.trim()}>{statusText}</span>
                </div>
                {isDownloading ? (
                  <div className="ofs-local-model-download">
                    <progress
                      className="ofs-local-model-progress"
                      aria-label={formatText(t('settings.localModels.downloadProgress'), { model: item.label })}
                      value={downloadPhase === 'downloading' && pct !== null ? pct : undefined}
                      max={100}
                    />
                    <span className="ofs-local-model-meta">{formatBytes(downloadedBytes)}{totalBytes > 0 ? ` / ${formatBytes(totalBytes)}` : ''}{downloadPhase === 'downloading' && Number.isFinite(gpuSetup.bytesPerSecond) ? ` · ${formatTransferBytes(gpuSetup.bytesPerSecond)}/s` : ''}</span>
                  </div>
                ) : null}
                {isError && gpuSetup.setup?.message ? (
                  <p className="ofs-local-model-err" role="alert">{gpuSetup.setup.message}</p>
                ) : null}
                <div className="ofs-local-model-foot">
                  <span className="ofs-local-model-repo">{item.files.map((f) => f.file).join(' · ')}</span>
                  <div className="ofs-local-model-actions">
                    {ready ? (
                      <button
                        type="button"
                        className="ofs-chip"
                        disabled={gpuSetup.active || Boolean(busyId)}
                        onClick={() => setConfirmDeleteGpuKey(item.key)}
                      >
                        <Icon name="trash" size={12} />
                        {t('settings.localModels.delete')}
                      </button>
                    ) : isDownloading ? (
                      <button
                        type="button"
                        className="ofs-chip"
                        disabled={gpuSetup.cancelling || gpuSetup.setup?.phase === 'saving'}
                        onClick={() => void gpuSetup.cancel(item.presetId, item.variantId)}
                      >
                        {t('studio.preset.fit.localCancel')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="ofs-chip"
                        disabled={gpuSetup.active || Boolean(busyId)}
                        onClick={() => void handleGpuDownload(item)}
                      >
                        <Icon name="download" size={12} />
                        {isError ? t('studio.settings.retry') : t('settings.localModels.download')}
                      </button>
                    )}
                  </div>
                </div>
                {confirmDeleteGpuKey === item.key ? (
                  <div className="ofs-local-model-confirm">
                    <p role="alert">{formatText(t('settings.localModels.genConfirmDelete'), { model: item.label })}</p>
                    <div className="ofs-local-model-actions">
                      <button type="button" className="ofs-chip" disabled={gpuSetup.working} onClick={() => setConfirmDeleteGpuKey('')}>{t('settings.localModels.keep')}</button>
                      <button type="button" className="ofs-chip" disabled={gpuSetup.working} onClick={() => void handleGpuDelete(item)}>{t('settings.localModels.confirmClear')}</button>
                    </div>
                  </div>
                ) : null}
              </div>
            )
          })}
        </div>
      </div>

      <div className="ofs-settings-section">
        <div className="ofs-settings-block-head">
          <div className="ofs-settings-block-copy">
            <span className="ofs-settings-block-title">{t('settings.localModels.listTitle')}</span>
            <span className="ofs-settings-block-sub">{t('settings.localModels.listHint')}</span>
          </div>
          <button
            type="button"
            className="ofs-chip"
            disabled={loading || Boolean(busyId)}
            onClick={() => { setError(''); void refresh() }}
          >
            <Icon name="refresh" size={12} />
            {t('settings.localModels.refresh')}
          </button>
        </div>

        {loading ? <p className="ofs-settings-note">{t('studio.settings.loading')}</p> : null}

        <div className="ofs-local-models-list">
          {models.map((item) => {
            const task = item.task || LOCAL_MODELS.find(model => model.id === item.id)?.task
            const tool = { vision: 'pixel-snap', cutout: 'cutout', depth: 'depth-fx', upscale: 'upscale' }[task]
            const knownTotal = Number(item.totalBytes) > 0
            const pct = downloadProgressOf({ ...item, phase: item.status }).percent
            const badgeClass = item.disabled
              ? 'is-warn'
              : item.status === 'ready'
                ? 'is-ok'
                : item.status === 'error'
                  ? 'is-error'
                  : ''
            const statusText = item.disabled
              ? (item.disabledBy === 'env'
                  ? t('settings.localModels.status.disabledEnv')
                  : t('settings.localModels.status.disabled'))
              : item.status === 'ready'
                ? t('settings.localModels.status.ready')
                : item.status === 'downloading'
                  ? knownTotal ? formatText(t('settings.localModels.status.downloading'), { pct }) : t('settings.localModels.downloadingBtn')
                  : item.status === 'error'
                    ? t('settings.localModels.status.error')
                    : t('settings.localModels.status.missing')
            return (
              <div key={item.id} className="ofs-local-model-card" data-model-id={item.id}>
                <div className="ofs-local-model-head" aria-busy={busyId === item.id}>
                  <div className="ofs-local-model-title-wrap">
                    <span className="ofs-local-model-title">{item.label}</span>
                    <span className="ofs-local-model-meta">
                      {[formatBytes(item.bytes), item.runtime?.toUpperCase(), item.license?.name].filter(Boolean).join(' · ')}
                    </span>
                  </div>
                  <span className={`ofs-settings-block-badge ${badgeClass}`.trim()}>{statusText}</span>
                </div>
                {item.status === 'downloading' ? (
                  <div className="ofs-local-model-download">
                  <progress className="ofs-local-model-progress" aria-label={formatText(t('settings.localModels.downloadProgress'), { model: item.label })} value={knownTotal ? pct : undefined} max={100} />
                  <span className="ofs-local-model-meta">{formatBytes(item.downloadedBytes)}{knownTotal ? ` / ${formatBytes(item.totalBytes)}` : ''}</span>
                  </div>
                ) : null}
                {item.status === 'error' && item.error ? (
                  <p className="ofs-local-model-err" role="alert">{item.error}</p>
                ) : null}
                {item.status === 'ready' && !item.disabled && tool ? (
                  <div className="ofs-local-ready" role={justReady.includes(item.id) ? 'status' : undefined}>
                    <Icon name="check" size={12} />
                    <span>{t(`settings.localModels.readyUse.${task}`)}</span>
                    {onOpenWorkshop ? <button type="button" className="ofs-text-action" disabled={Boolean(busyId) || navigationBusy || storageState.busy} onClick={() => onOpenWorkshop(tool, task)}>{t('settings.localModels.openTool')}<Icon name="chevronRight" size={11} /></button> : null}
                  </div>
                ) : null}
                <div className="ofs-local-model-foot">
                  <span className="ofs-local-model-repo" title={item.repo}>{item.repo}</span>
                  <div className="ofs-local-model-actions">
                    {item.optional ? (
                      <button
                        type="button"
                        className="ofs-chip"
                        disabled={Boolean(busyId) || item.status === 'downloading' || item.disabledBy === 'env'}
                        onClick={() => void handleToggle(item)}
                      >
                        {item.disabled ? t('settings.localModels.enable') : t('settings.localModels.disable')}
                      </button>
                    ) : null}
                    {item.status === 'ready' ? (
                      <button
                        type="button"
                        className="ofs-chip"
                        disabled={Boolean(busyId)}
                        onClick={() => setConfirmDeleteId(item.id)}
                      >
                        <Icon name="trash" size={12} />
                        {t('settings.localModels.delete')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="ofs-chip"
                        disabled={Boolean(busyId) || item.status === 'downloading' || item.disabled}
                        onClick={() => void run(item.id, downloadLocalModel)}
                      >
                        <Icon name="download" size={12} />
                        {item.status === 'downloading'
                          ? t('settings.localModels.downloadingBtn')
                          : item.status === 'error' ? t('studio.settings.retry') : t('settings.localModels.download')}
                      </button>
                    )}
                  </div>
                </div>
                {confirmDeleteId === item.id ? <div className="ofs-local-model-confirm">
                  <p role="alert">{formatText(t('settings.localModels.confirmDelete'), { model: item.label, size: formatBytes(item.bytes) })}</p>
                  <div className="ofs-local-model-actions">
                    <button type="button" className="ofs-chip" disabled={Boolean(busyId)} onClick={() => setConfirmDeleteId('')}>{t('settings.localModels.keep')}</button>
                    <button type="button" className="ofs-chip" disabled={Boolean(busyId)} onClick={() => void run(item.id, deleteLocalModel)}>{t('settings.localModels.confirmClear')}</button>
                  </div>
                </div> : null}
              </div>
            )
          })}
        </div>
        {!loading && models.length === 0 && !error ? <p className="ofs-settings-hint" role="status">{t('settings.localModels.empty')}</p> : null}
      </div>

      <div className="ofs-settings-section ofs-local-builtin-section">
        <div className="ofs-settings-block-head">
          <div className="ofs-settings-block-copy">
            <span className="ofs-settings-block-title">{t('settings.localModels.builtinTitle')}</span>
            <span className="ofs-settings-block-sub">{t('settings.localModels.builtinHint')}</span>
          </div>
        </div>
        <div className="ofs-local-models-list">
          {BUILTIN_LOCAL_ENGINES.map((engine) => {
            const isBuiltin = engine.status === 'builtin'
            const badgeClass = isBuiltin ? 'is-ok' : ''
            const badgeText = isBuiltin
              ? t('settings.localModels.engineStatus.builtin')
              : t('settings.localModels.engineStatus.configurable')
            return (
              <div key={engine.id} className="ofs-local-model-card" data-engine-id={engine.id}>
                <div className="ofs-local-model-head">
                  <div className="ofs-local-model-title-wrap">
                    <span className="ofs-local-model-title">{t(`settings.localModels.engine.${engine.id}`)}</span>
                    <span className="ofs-local-model-meta">{t('settings.localModels.engineMeta')}</span>
                  </div>
                  <span className={`ofs-settings-block-badge ${badgeClass}`.trim()}>{badgeText}</span>
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

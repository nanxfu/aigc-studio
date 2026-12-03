import React from 'react'

import { localGpuModelStateOf, localGpuNeededBytesOf } from '../../../shared/local-gpu-assets.js'
import { downloadProgressOf, formatTransferBytes } from '../../logic/download.js'
import { formatText } from '../../logic/format.js'
import { Icon } from '../icons.jsx'

function formatModelBytes(bytes) {
  const n = Number(bytes) || 0
  return n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)} GB` : `${(n / 1024 ** 2).toFixed(1)} MB`
}

function versionLabel(t, item) {
  return `${t(item.mode === 'quality' ? 'studio.qualityMode.quality' : 'studio.qualityMode.fast')} · ${item.precision}`
}

/** 一个预设对应一组；版本、共享文件与独立清理仍以原资产 key 为准。 */
export function LocalGpuModelGroup({ t, items, localGpu, hardware, setup, busy, onDownload, onDelete, onCancel, confirmKey, onConfirm, onCancelConfirm }) {
  const [open, setOpen] = React.useState(false)
  const bodyId = React.useId()
  const target = items.find(item => setup.setup?.presetId === item.key || setup.busyKey === item.key)
  const attentionKey = target && !setup.deletingKey && (setup.active || setup.setup?.phase === 'error') ? target.key : ''
  const needsAttention = Boolean(attentionKey)
  React.useEffect(() => {
    if (needsAttention) setOpen(true)
  }, [attentionKey])
  const ready = items.filter(item => localGpuModelStateOf(item.presetId, localGpu, item.variantId).downloaded)
  const minBytes = Math.min(...items.map(item => localGpuNeededBytesOf(item, localGpu)))
  const summary = ready.length
    ? ready.map(item => versionLabel(t, item)).join(' / ')
    : formatText(t('settings.localModels.downloadFrom'), { size: formatModelBytes(minBytes) })
  const visibleItems = [...items].sort((a, b) => {
    const priority = item => item.key === attentionKey ? 0 : ready.some(known => known.key === item.key) ? 1 : 2
    return priority(a) - priority(b)
  })

  return (
    <div className="ofs-local-model-group" data-model-group={items[0].presetId}>
      <button type="button" className="ofs-local-group-toggle" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(value => !value)}>
        <span className="ofs-local-model-title-wrap">
          <span className="ofs-local-model-title">{items[0].label}</span>
          <span className="ofs-local-model-meta">{summary}</span>
        </span>
        <span className="ofs-local-group-status">
          {needsAttention ? <span className={setup.setup?.phase === 'error' ? 'ofs-local-model-err' : 'ofs-local-model-meta'}>{t(setup.setup?.phase === 'error' ? 'settings.localModels.status.error' : 'settings.localModels.downloadingBtn')}</span>
            : <span className="ofs-local-model-meta">{formatText(t(ready.length ? 'settings.localModels.versionsReady' : 'settings.localModels.versionsAvailable'), { ready: ready.length, count: items.length })}</span>}
          <Icon name={open ? 'chevronDown' : 'chevronRight'} size={13} />
        </span>
      </button>
      {open ? <div id={bodyId} className="ofs-local-model-versions">
        {visibleItems.map(item => {
          const downloaded = localGpuModelStateOf(item.presetId, localGpu, item.variantId).downloaded
          const isTarget = target?.key === item.key
          const downloading = isTarget && setup.active && !setup.deletingKey
          const failed = isTarget && setup.setup?.phase === 'error' && !downloading
          const needed = localGpuNeededBytesOf(item, localGpu)
          const phase = setup.cancelling ? 'cancelling' : setup.setup?.phase || 'checking'
          const pct = downloadProgressOf(setup.setup || {}).percent
          const vram = item.minVramMb ? (item.minVramMb / 1024).toFixed(1).replace(/\.0$/, '') : ''
          const budget = Number(hardware?.evaluation?.profile?.vramGb) || 0
          const tight = budget > 0 && budget * 1024 < item.minVramMb
          const status = downloading ? phase === 'downloading' && pct !== null
            ? formatText(t('settings.localModels.status.downloading'), { pct }) : t(`studio.queue.download.${phase}`)
            : failed ? t('settings.localModels.status.error') : t(downloaded ? 'settings.localModels.status.ready' : 'settings.localModels.status.missing')
          return <div key={item.key} className="ofs-local-model-card" data-local-gen-id={item.key}>
            <div className="ofs-local-model-head" aria-busy={downloading}>
              <span className="ofs-local-model-title-wrap">
                <span className="ofs-local-version-title">{versionLabel(t, item)}</span>
                <span className="ofs-local-model-meta">
                  {[formatModelBytes(item.bytes), vram ? formatText(t(tight ? 'settings.localModels.genVramTight' : 'settings.localModels.genVramNeed'), { vram }) : ''].filter(Boolean).join(' · ')}
                </span>
                {!downloaded && needed > 0 && needed < item.bytes ? <span className="ofs-local-model-meta">{formatText(t('settings.localModels.genIncremental'), { size: formatModelBytes(needed) })}</span> : null}
              </span>
              <span className={`ofs-local-version-status${failed ? ' is-error' : ''}`} role={downloading ? 'status' : undefined}>
                {downloaded && !downloading ? <Icon name="check" size={12} /> : null}{status}
              </span>
            </div>
            {downloading ? <div className="ofs-local-model-download">
              <progress className="ofs-local-model-progress" max={100} value={phase === 'downloading' && pct !== null ? pct : undefined} aria-label={formatText(t('settings.localModels.downloadProgress'), { model: item.label })} />
              <span className="ofs-local-model-meta">{formatModelBytes(setup.setup?.downloadedBytes)}{setup.setup?.totalBytes > 0 ? ` / ${formatModelBytes(setup.setup.totalBytes)}` : ''}{Number.isFinite(setup.bytesPerSecond) ? ` · ${formatTransferBytes(setup.bytesPerSecond)}/s` : ''}</span>
            </div> : null}
            {isTarget && (failed || setup.actionError || setup.connectionError) ? <p className="ofs-local-model-err" role="alert">{setup.actionError || (setup.connectionError === 'network' ? t('error.network') : setup.connectionError) || setup.setup?.message || t('settings.localModels.downloadFailed')}</p> : null}
            <div className="ofs-local-model-foot">
              <details className="ofs-settings-details ofs-local-file-details">
                <summary>{t('settings.localModels.files')}</summary>
                <ul>{item.files.map(file => <li key={file.file}>{file.file}</li>)}</ul>
              </details>
              <div className="ofs-local-model-actions">
                {downloading ? <button type="button" className="ofs-chip" disabled={setup.cancelling || setup.setup?.phase === 'saving'} onClick={() => void onCancel(item)}>{t('studio.preset.fit.localCancel')}</button>
                  : downloaded ? <button type="button" className="ofs-settings-text-btn" disabled={setup.active || busy} onClick={() => onConfirm(item.key)}>{t('settings.localModels.delete')}</button>
                    : <button type="button" className="ofs-chip" disabled={setup.active || busy} onClick={() => void onDownload(item)}><Icon name="download" size={12} />{t(failed ? 'studio.settings.retry' : 'settings.localModels.download')}</button>}
              </div>
            </div>
            {confirmKey === item.key ? <div className="ofs-local-model-confirm">
              <p role="alert">{formatText(t('settings.localModels.genConfirmDelete'), { model: item.label })}</p>
              <div className="ofs-local-model-actions">
                <button type="button" className="ofs-chip" disabled={setup.working} onClick={onCancelConfirm}>{t('settings.localModels.keep')}</button>
                <button type="button" className="ofs-chip" disabled={setup.working} onClick={() => void onDelete(item)}>{t('settings.localModels.confirmClear')}</button>
              </div>
            </div> : null}
          </div>
        })}
      </div> : null}
    </div>
  )
}

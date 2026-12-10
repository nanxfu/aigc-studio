import React from 'react'

import { localGpuModelStateOf, localGpuNeededBytesOf } from '../../../shared/local-gpu-ui.js'
import { downloadProgressOf, formatTransferBytes } from '../../logic/download.js'
import { formatText } from '../../logic/format.js'
import { Icon } from '../icons.jsx'
import {
  byteUnitOf,
  compactBytes,
  formatModelBytes,
  groupStateOf,
  joinVersionLabels,
  shelfPosterOf,
  shelfUsageOf,
  versionLabelOf,
  versionRailOf,
  vramHintOf,
} from './localModelShelf.js'

/** 一个预设对应一组；海报 + 版本轨是一条可扫读的「货架」，展开后逐档管理。 */
export function LocalGpuModelGroup({
  t,
  items,
  localGpu,
  hardware,
  setup,
  busy,
  onDownload,
  onDelete,
  onCancel,
  confirmKey,
  onConfirm,
  onCancelConfirm,
}) {
  const [open, setOpen] = React.useState(false)
  const bodyId = React.useId()
  const isDownloaded = React.useCallback(
    (item) => localGpuModelStateOf(item.presetId, localGpu, item.variantId).downloaded,
    [localGpu],
  )
  const target = items.find(
    (item) => setup.setup?.presetId === item.key || setup.busyKey === item.key,
  )
  const attentionKey =
    target && !setup.deletingKey && (setup.active || setup.setup?.phase === 'error')
      ? target.key
      : ''
  const needsAttention = Boolean(attentionKey)
  React.useEffect(() => {
    void attentionKey
    if (needsAttention) setOpen(true)
  }, [attentionKey, needsAttention])

  const ready = items.filter(isDownloaded)
  const minNeeded = Math.min(...items.map((item) => localGpuNeededBytesOf(item, localGpu)))
  const usage = shelfUsageOf(items, localGpu, isDownloaded)
  const modeCount = new Set(items.map((item) => item.mode || 'fast')).size
  const rail = versionRailOf(items, localGpu, isDownloaded, target?.key, setup)
  const downloading = Boolean(target && setup.active && !setup.deletingKey)
  const summary = ready.length
    ? joinVersionLabels(t, ready)
    : formatText(t('settings.localModels.downloadFrom'), { size: formatModelBytes(minNeeded) })
  const state = groupStateOf(
    {
      items,
      readyCount: ready.length,
      downloading,
      downloadPct: downloading ? downloadProgressOf(setup.setup || {}).percent : null,
    },
    t,
  )
  const poster = shelfPosterOf(items[0].presetId)
  const visibleItems = [...items].sort((a, b) => {
    const priority = (item) => (item.key === attentionKey ? 0 : isDownloaded(item) ? 1 : 2)
    return priority(a) - priority(b)
  })

  return (
    <div
      className={`ofs-shelf-group${open ? ' is-open' : ''}${downloading ? ' is-downloading' : ''}`}
      data-model-group={items[0].presetId}
    >
      <button
        type="button"
        className="ofs-local-group-toggle ofs-shelf-head"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="ofs-shelf-poster" aria-hidden="true">
          {poster ? (
            <img src={poster} alt="" width="52" height="52" draggable="false" />
          ) : (
            <span className="ofs-shelf-poster-fallback">
              {(items[0].label || items[0].presetId || 'M').slice(0, 1)}
            </span>
          )}
          {ready.length > 0 ? (
            <span className="ofs-shelf-poster-tick">
              <Icon name="check" size={9} />
            </span>
          ) : null}
        </span>
        <span className="ofs-shelf-copy">
          <span className="ofs-shelf-title">{items[0].label}</span>
          <span className="ofs-shelf-meta">{summary}</span>
          <span className="ofs-shelf-rail" aria-hidden="true">
            {rail.map((segment) => (
              <span
                key={segment.key}
                className={`ofs-shelf-rail-seg is-${segment.state}`}
                style={{ '--ofs-seg-weight': segment.weight }}
              >
                {segment.state === 'downloading' && segment.pct !== null ? (
                  <span className="ofs-shelf-rail-fill" style={{ width: `${segment.pct}%` }} />
                ) : null}
              </span>
            ))}
          </span>
        </span>
        <span className="ofs-shelf-status" data-tone={state.tone}>
          {state.tone === 'active' ? <i className="ofs-shelf-pulse" aria-hidden="true" /> : null}
          <span>{state.text}</span>
          <Icon name={open ? 'chevronDown' : 'chevronRight'} size={13} />
        </span>
      </button>

      {open ? (
        <div id={bodyId} className="ofs-shelf-body">
          <div className="ofs-shelf-usage">
            <span className="ofs-shelf-usage-label">
              {t('settings.localModels.shelf.sizeOnDisk')}
            </span>
            <span className="ofs-shelf-usage-value">
              <strong>{compactBytes(usage.installedBytes)}</strong>{' '}
              {byteUnitOf(usage.installedBytes)}
            </span>
            {usage.remainingBytes > 0 ? (
              <span className="ofs-shelf-usage-rest">
                + {compactBytes(usage.remainingBytes)} {byteUnitOf(usage.remainingBytes)}{' '}
                {t('settings.localModels.shelf.remaining')}
              </span>
            ) : null}
          </div>
          {visibleItems.map((item) => {
            const downloaded = isDownloaded(item)
            const isTarget = target?.key === item.key
            const itemDownloading = isTarget && setup.active && !setup.deletingKey
            const failed = isTarget && setup.setup?.phase === 'error' && !itemDownloading
            const needed = localGpuNeededBytesOf(item, localGpu)
            const phase = setup.cancelling ? 'cancelling' : setup.setup?.phase || 'checking'
            const pct = downloadProgressOf(setup.setup || {}).percent
            const vram = vramHintOf(item, hardware)
            const status = itemDownloading
              ? phase === 'downloading' && pct !== null
                ? formatText(t('settings.localModels.status.downloading'), { pct })
                : t(`studio.queue.download.${phase}`)
              : failed
                ? t('settings.localModels.status.error')
                : downloaded
                  ? t('settings.localModels.status.ready')
                  : t('settings.localModels.status.missing')
            const tone = failed
              ? 'error'
              : downloaded
                ? 'ready'
                : itemDownloading
                  ? 'active'
                  : 'idle'
            return (
              <div
                key={item.key}
                className={`ofs-local-model-card ofs-shelf-version is-${tone}`}
                data-local-gen-id={item.key}
              >
                <div className="ofs-shelf-version-head" aria-busy={itemDownloading}>
                  <span className="ofs-shelf-version-copy">
                    <span className="ofs-shelf-version-title">
                      {versionLabelOf(t, item, modeCount)}
                    </span>
                    <span className="ofs-shelf-version-meta">
                      {[
                        formatModelBytes(item.bytes),
                        vram.needGb
                          ? formatText(
                              t(
                                vram.tight
                                  ? 'settings.localModels.genVramTight'
                                  : 'settings.localModels.genVramNeed',
                              ),
                              { vram: vram.needGb.toFixed(1).replace(/\.0$/, '') },
                            )
                          : '',
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                    {!downloaded && needed > 0 && needed < item.bytes ? (
                      <span className="ofs-shelf-version-meta is-accent">
                        {formatText(t('settings.localModels.genIncremental'), {
                          size: formatModelBytes(needed),
                        })}
                      </span>
                    ) : null}
                  </span>
                  <span
                    className={`ofs-shelf-version-status is-${tone}`}
                    role={itemDownloading ? 'status' : undefined}
                  >
                    {downloaded ? (
                      <Icon name="check" size={11} />
                    ) : (
                      <i className={`ofs-shelf-led is-${tone}`} aria-hidden="true" />
                    )}
                    {status}
                  </span>
                </div>
                {itemDownloading ? (
                  <div className="ofs-shelf-progress">
                    <progress
                      className="ofs-shelf-progress-bar"
                      max={100}
                      value={phase === 'downloading' && pct !== null ? pct : undefined}
                      aria-label={formatText(t('settings.localModels.downloadProgress'), {
                        model: item.label,
                      })}
                    />
                    <span className="ofs-shelf-progress-read">
                      {formatModelBytes(setup.setup?.downloadedBytes)}
                      {setup.setup?.totalBytes > 0
                        ? ` / ${formatModelBytes(setup.setup.totalBytes)}`
                        : ''}
                      {Number.isFinite(setup.bytesPerSecond)
                        ? ` · ${formatTransferBytes(setup.bytesPerSecond)}/s`
                        : ''}
                    </span>
                  </div>
                ) : null}
                {isTarget && (failed || setup.actionError || setup.connectionError) ? (
                  <p className="ofs-shelf-error" role="alert">
                    {setup.actionError ||
                      (setup.connectionError === 'network'
                        ? t('error.network')
                        : setup.connectionError) ||
                      setup.setup?.message ||
                      t('settings.localModels.downloadFailed')}
                  </p>
                ) : null}
                <div className="ofs-shelf-version-foot">
                  <details className="ofs-shelf-files">
                    <summary>{t('settings.localModels.files')}</summary>
                    <ul>
                      {item.files.map((file) => (
                        <li key={file.file}>{file.file}</li>
                      ))}
                    </ul>
                  </details>
                  <div className="ofs-shelf-actions">
                    {itemDownloading ? (
                      <button
                        type="button"
                        className="ofs-chip"
                        disabled={setup.cancelling || setup.setup?.phase === 'saving'}
                        onClick={() => void onCancel(item)}
                      >
                        {t('studio.preset.fit.localCancel')}
                      </button>
                    ) : downloaded ? (
                      <button
                        type="button"
                        className="ofs-settings-text-btn"
                        disabled={setup.active || busy}
                        onClick={() => onConfirm(item.key)}
                      >
                        {t('settings.localModels.delete')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="ofs-chip"
                        disabled={setup.active || busy}
                        onClick={() => void onDownload(item)}
                      >
                        <Icon name="download" size={12} />
                        {t(failed ? 'studio.settings.retry' : 'settings.localModels.download')}
                      </button>
                    )}
                  </div>
                </div>
                {confirmKey === item.key ? (
                  <div className="ofs-shelf-confirm">
                    <p role="alert">
                      {formatText(t('settings.localModels.genConfirmDelete'), {
                        model: item.label,
                      })}
                    </p>
                    <div className="ofs-shelf-actions">
                      <button
                        type="button"
                        className="ofs-chip"
                        disabled={setup.working}
                        onClick={onCancelConfirm}
                      >
                        {t('settings.localModels.keep')}
                      </button>
                      <button
                        type="button"
                        className="ofs-chip"
                        disabled={setup.working}
                        onClick={() => void onDelete(item)}
                      >
                        {t('settings.localModels.confirmClear')}
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

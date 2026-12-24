/**
 * 「本机模型」页签：统一管理视觉 / 抠图 / 深度 / 超分等端侧 ONNX 与存储目录。
 *
 * 已下载与进行中的项目优先；生图版本按模型归组，其余目录通过添加入口展开。
 */

import React from 'react'

import { BUILTIN_LOCAL_ENGINES, LOCAL_MODELS } from '../../../shared/local-models.js'
import {
  localGpuAllModelAssets,
  localGpuModelStateOf,
  localGpuNeededBytesOf,
} from '../../../shared/local-gpu-ui.js'
import { useLocalGpuSetup } from '../../hooks/useLocalGpuSetup.ts'
import {
  useLocalGpuConfigQuery,
  useLocalModelMutations,
  useLocalModelsQuery,
} from '../../query/useLocalModelQueries.ts'
import {
  useAppSettingsQuery,
  useSaveAppSettingsMutation,
} from '../../query/useSettingsQueries.ts'
import { normalizeError } from '../../query/errors.ts'
import { normalizeLocalGpuView } from '../../logic/localGpu.js'
import { formatText } from '../../logic/format.js'
import { downloadProgressOf } from '../../logic/download.js'
import { Icon } from '../icons.jsx'
import { LocalModelStorageField } from './LocalModelStorageField.jsx'
import { LocalGpuModelGroup } from './LocalGpuModelGroup.jsx'
import { SemanticTagsCard } from './SemanticTagsCard.jsx'
import { settingsErrorText } from '../../logic/settings.js'
import {
  byteUnitOf,
  compactBytes,
  formatModelBytes,
  shelfSubtitleOf,
  shelfSummaryOf,
  shelfUsageOf,
  taskGlyphOf,
} from './localModelShelf.js'

const formatBytes = formatModelBytes

export function SettingsLocalModelsSection({
  t,
  localGpu: propLocalGpu = null,
  hardware = null,
  onLocalGpuChanged = null,
  onStateChange = null,
  onOpenWorkshop = null,
  navigationBusy = false,
}) {
  const [error, setError] = React.useState('')
  const [busyId, setBusyId] = React.useState('')
  const [confirmDeleteId, setConfirmDeleteId] = React.useState('')
  const [confirmDeleteGpuKey, setConfirmDeleteGpuKey] = React.useState('')
  const [gpuError, setGpuError] = React.useState('')
  const [deletingKey, setDeletingKey] = React.useState('')
  const [storageState, setStorageState] = React.useState({
    dirty: false,
    busy: false,
    canSave: false,
  })
  const storageActionsRef = React.useRef({})
  const actionLockRef = React.useRef(false)
  const aliveRef = React.useRef(false)
  const previousModels = React.useRef(new Map())
  const [justReady, setJustReady] = React.useState([])
  const [catalogOpen, setCatalogOpen] = React.useState(false)
  const catalogToggleRef = React.useRef(null)
  const builtinId = React.useId()
  const [builtinOpen, setBuiltinOpen] = React.useState(false)
  const modelsQuery = useLocalModelsQuery()
  const localGpuQuery = useLocalGpuConfigQuery({ enabled: !propLocalGpu })
  const models = modelsQuery.data ?? []
  const loading = modelsQuery.isPending
  const localGpu = propLocalGpu || (localGpuQuery.data ? normalizeLocalGpuView(localGpuQuery.data) : null)
  const refreshLocalGpu = React.useCallback(async () => {
    try {
      await onLocalGpuChanged?.()
    } catch {}
    if (propLocalGpu) return
    try {
      await localGpuQuery.refetch()
    } catch {}
  }, [propLocalGpu, onLocalGpuChanged, localGpuQuery])
  const gpuSetup = useLocalGpuSetup({ onReady: refreshLocalGpu })
  const { download: downloadModel, remove: removeModel, toggle: toggleModel } = useLocalModelMutations()
  const appSettingsQuery = useAppSettingsQuery()
  const saveAppSettings = useSaveAppSettingsMutation()
  const autoWarmupEnabled = appSettingsQuery.data?.autoWarmupAssets !== false

  React.useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])
  const reportStorage = React.useCallback((state) => {
    storageActionsRef.current = state
    setStorageState((previous) =>
      previous.dirty === state.dirty &&
      previous.busy === state.busy &&
      previous.canSave === state.canSave
        ? previous
        : { dirty: state.dirty, busy: state.busy, canSave: state.canSave },
    )
  }, [])
  const { dirty: storageDirty, canSave: storageCanSave, busy: storageBusy } = storageState
  React.useEffect(() => {
    onStateChange?.({
      dirty: storageDirty,
      canSave: storageCanSave,
      busy: storageBusy || Boolean(busyId) || gpuSetup.active,
      save: () => storageActionsRef.current.save?.(),
    })
  }, [
    storageDirty,
    storageCanSave,
    storageBusy,
    busyId,
    gpuSetup.active,
    onStateChange,
  ])

  /** 手动刷新：轮询已由 Query 的 refetchInterval 承担，这里只负责「立即拉一次」。 */
  const refresh = React.useCallback(async () => {
    await modelsQuery.refetch()
  }, [modelsQuery])

  // 「刚刚下载好」的高亮由数据跃迁推导，不再靠每次轮询手写 Map 对比。
  React.useEffect(() => {
    const previous = previousModels.current
    const completed = models
      .filter((item) => item.status === 'ready' && previous.get(item.id) === 'downloading')
      .map((item) => item.id)
    previousModels.current = new Map(models.map((item) => [item.id, item.status]))
    if (completed.length === 0) return
    setJustReady((current) => [...new Set([...current, ...completed])])
  }, [models])

  React.useEffect(() => {
    if (!modelsQuery.isError) return
    setError(settingsErrorText(t, normalizeError(modelsQuery.error)) || t('studio.settings.loadFailed'))
  }, [modelsQuery.isError, modelsQuery.error, t])

  /** 删除按钮要给 `run()` 一个可比较的动作身份，避免函数引用比较。 */
  const removeModelAction = (id) => removeModel.mutateAsync(id)
  const downloadModelAction = (id) => downloadModel.mutateAsync(id)

  async function run(id, action) {
    if (actionLockRef.current) return
    actionLockRef.current = true
    setBusyId(id)
    setError('')
    try {
      await action(id)
      await refresh()
      if (!aliveRef.current) return
      setConfirmDeleteId('')
      if (action === removeModelAction && !catalogOpen) catalogToggleRef.current?.focus()
    } catch (cause) {
      if (aliveRef.current) {
        setError(settingsErrorText(t, normalizeError(cause)) || t('studio.settings.loadFailed'))
      }
    } finally {
      actionLockRef.current = false
      if (aliveRef.current) setBusyId('')
    }
  }

  async function handleToggle(item) {
    if (item.disabledBy === 'env') return
    await run(item.id, () => toggleModel.mutateAsync({ id: item.id, enabled: Boolean(item.disabled) }))
  }

  const localGenAssets = React.useMemo(
    () => localGpuAllModelAssets().filter((item) => item.available !== false),
    [],
  )
  const modelGroups = React.useMemo(() => {
    const groups = new Map()
    for (const item of localGenAssets) {
      if (!groups.has(item.presetId)) groups.set(item.presetId, [])
      groups.get(item.presetId).push(item)
    }
    return [...groups.values()]
  }, [localGenAssets])
  const gpuGroupManaged = (items) =>
    items.some(
      (item) =>
        localGpuModelStateOf(item.presetId, localGpu, item.variantId).downloaded ||
        ((gpuSetup.setup?.presetId === item.key || gpuSetup.busyKey === item.key) &&
          (gpuSetup.active || ['error', 'ready'].includes(gpuSetup.setup?.phase))),
    )
  const auxiliaryManaged = (item) =>
    ['ready', 'downloading', 'error'].includes(item.status) ||
    item.disabled ||
    item.id === busyId ||
    item.id === confirmDeleteId
  const groupPriority = (items) =>
    items.some(
      (item) =>
        (gpuSetup.setup?.presetId === item.key || gpuSetup.busyKey === item.key) &&
        (gpuSetup.active || gpuSetup.setup?.phase === 'error'),
    )
      ? 0
      : gpuGroupManaged(items)
        ? 1
        : 2
  const visibleGroups = modelGroups
    .filter((items) => catalogOpen || gpuGroupManaged(items))
    .sort((a, b) => groupPriority(a) - groupPriority(b))
  const modelPriority = (item) =>
    ['downloading', 'error'].includes(item.status) ? 0 : auxiliaryManaged(item) ? 1 : 2
  const visibleModels = models
    .filter((item) => catalogOpen || auxiliaryManaged(item))
    .sort((a, b) => modelPriority(a) - modelPriority(b))
  const managedCount =
    modelGroups.filter(gpuGroupManaged).length + models.filter(auxiliaryManaged).length
  async function handleGpuDownload(item) {
    if (gpuSetup.active || actionLockRef.current) return
    setGpuError('')
    setConfirmDeleteGpuKey('')
    const neededBytes = localGpuNeededBytesOf(item, localGpu)
    const res = await gpuSetup.start(item.presetId, item.variantId, {
      presetId: item.key,
      phase: 'checking',
      downloadedBytes: 0,
      totalBytes:
        (neededBytes || item.bytes) +
        (!localGpu?.engineReady ? Number(localGpu?.engineBytes) || 0 : 0),
      message: '',
    })
    if (aliveRef.current && res && !res.ok && !res.setup && res.message) setGpuError(res.message)
  }

  async function handleGpuDelete(item) {
    if (gpuSetup.active || actionLockRef.current) return
    setGpuError('')
    setDeletingKey(item.key)
    const res = await gpuSetup.remove(item.presetId, item.variantId)
    setDeletingKey('')
    if (!aliveRef.current) return
    setConfirmDeleteGpuKey('')
    if (!res?.ok) {
      setGpuError(res?.message || t('settings.localModels.deleteFailed'))
      return
    }
    await refreshLocalGpu()
    if (!catalogOpen) catalogToggleRef.current?.focus()
  }

  async function handleGpuCancel(item) {
    const result = await gpuSetup.cancel(item.presetId, item.variantId)
    if (result?.ok && !catalogOpen && aliveRef.current) catalogToggleRef.current?.focus()
  }

  const managedModelGroups = modelGroups.filter(gpuGroupManaged)
  // 生图权重按文件名去重（共享 VAE / 文本编码器只算一次）；辅助 ONNX 与目录页头一样按整档计。
  const genUsage = React.useMemo(
    () =>
      shelfUsageOf(
        localGenAssets,
        localGpu,
        (item) => localGpuModelStateOf(item.presetId, localGpu, item.variantId).downloaded,
      ),
    [localGenAssets, localGpu],
  )
  const auxUsage = React.useMemo(() => {
    const readyModels = models.filter((item) => item.status === 'ready')
    return {
      installedBytes: readyModels.reduce((sum, item) => sum + (Number(item.bytes) || 0), 0),
      pendingBytes: models
        .filter((item) => item.status !== 'ready' && item.status !== 'downloading')
        .reduce((sum, item) => sum + (Number(item.bytes) || 0), 0),
    }
  }, [models])
  const shelfUsage = React.useMemo(
    () => ({
      installedBytes: genUsage.installedBytes + auxUsage.installedBytes,
      remainingBytes: genUsage.remainingBytes + auxUsage.pendingBytes,
    }),
    [genUsage, auxUsage],
  )
  const groupStats = React.useMemo(
    () =>
      managedModelGroups.map((items) => ({
        items,
        readyCount: items.filter(
          (item) => localGpuModelStateOf(item.presetId, localGpu, item.variantId).downloaded,
        ).length,
        downloading:
          gpuSetup.active &&
          items.some(
            (item) => gpuSetup.setup?.presetId === item.key || gpuSetup.busyKey === item.key,
          ),
      })),
    [managedModelGroups, localGpu, gpuSetup.active, gpuSetup.setup?.presetId, gpuSetup.busyKey],
  )
  const summary = shelfSummaryOf({ groups: groupStats, models })
  const subtitle = shelfSubtitleOf(t, {
    groups: groupStats,
    models,
    installedBytes: shelfUsage.installedBytes,
    remainingBytes: shelfUsage.remainingBytes,
  })
  const activeDownloads =
    groupStats.filter((group) => group.downloading).length +
    models.filter((item) => item.status === 'downloading').length
  const empty = !loading && !catalogOpen && managedCount === 0 && !error

  return (
    <div className="ofs-settings-pane ofs-local-models">
      <LocalModelStorageField
        t={t}
        summary
        usageModels={models}
        localGpu={localGpu}
        onChanged={() => {
          void refresh()
          void refreshLocalGpu()
        }}
        onStateChange={reportStorage}
      />

      <div className="ofs-settings-field" data-testid="local-model-auto-warmup">
        <div className="ofs-settings-label-row">
          <label className="ofs-settings-label" htmlFor="ofs-auto-warmup-toggle">
            {t('settings.localModels.autoWarmupLabel')}
          </label>
          <input
            id="ofs-auto-warmup-toggle"
            type="checkbox"
            checked={autoWarmupEnabled}
            disabled={saveAppSettings.isPending}
            onChange={(event) => {
              void saveAppSettings.mutateAsync({ autoWarmupAssets: event.target.checked }).catch(() => {})
            }}
          />
        </div>
        <small className="ofs-settings-hint">{t('settings.localModels.autoWarmupHint')}</small>
      </div>

      <div className="ofs-shelf-overview">
        <span className="ofs-shelf-overview-mark" aria-hidden="true">
          <Icon name="archive" size={18} />
        </span>
        <div className="ofs-shelf-overview-copy">
          <span className="ofs-shelf-overview-title">{t('settings.localModels.shelf.title')}</span>
          <span className="ofs-shelf-overview-sub">{subtitle}</span>
        </div>
        <div className="ofs-shelf-overview-stats">
          <span className="ofs-shelf-stat">
            <span className="ofs-shelf-stat-value">
              {summary.totalVersions > 0 ? (
                <>
                  {summary.readyVersions}
                  <span className="ofs-shelf-stat-slash">/</span>
                  {summary.totalVersions}
                </>
              ) : (
                <span className="ofs-shelf-stat-empty">—</span>
              )}
            </span>
            <span className="ofs-shelf-stat-label">{t('settings.localModels.shelf.versions')}</span>
          </span>
          <span className="ofs-shelf-stat">
            <span className="ofs-shelf-stat-value">
              {compactBytes(shelfUsage.installedBytes)}
              <span className="ofs-shelf-stat-unit">{byteUnitOf(shelfUsage.installedBytes)}</span>
            </span>
            <span className="ofs-shelf-stat-label">{t('settings.localModels.shelf.disk')}</span>
          </span>
        </div>
      </div>

      {error ? (
        <p className="ofs-settings-error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="ofs-local-library-toolbar">
        <div className="ofs-shelf-toolbar-head">
          <span className="ofs-settings-label">
            {t(catalogOpen ? 'settings.localModels.catalog' : 'settings.localModels.managed')}
          </span>
          {activeDownloads > 0 ? (
            <span className="ofs-shelf-live">
              <i className="ofs-shelf-pulse" aria-hidden="true" />
              {formatText(t('settings.localModels.shelf.activeCount'), { count: activeDownloads })}
            </span>
          ) : null}
        </div>
        <div className="ofs-local-model-actions">
          <button
            ref={catalogToggleRef}
            type="button"
            className="ofs-chip"
            aria-expanded={catalogOpen}
            onClick={() => setCatalogOpen((open) => !open)}
          >
            {t(catalogOpen ? 'settings.localModels.closeCatalog' : 'settings.localModels.add')}
            <Icon name={catalogOpen ? 'chevronDown' : 'plus'} size={12} />
          </button>
          <button
            type="button"
            className="ofs-chip"
            disabled={loading || Boolean(busyId) || gpuSetup.working}
            onClick={() => {
              setError('')
              setGpuError('')
              void refresh()
              void refreshLocalGpu()
            }}
          >
            <Icon name="refresh" size={12} />
            {t('settings.localModels.refresh')}
          </button>
        </div>
      </div>

      {loading ? (
        <p className="ofs-settings-note" role="status">
          {t('studio.settings.loading')}
        </p>
      ) : null}
      {gpuError ? (
        <p className="ofs-settings-error" role="alert">
          {gpuError}
        </p>
      ) : null}
      {empty ? (
        <div className="ofs-shelf-empty">
          <span className="ofs-shelf-empty-mark" aria-hidden="true">
            <Icon name="archive" size={22} />
          </span>
          <p className="ofs-shelf-empty-title">{t('settings.localModels.shelf.emptyTitle')}</p>
          <p className="ofs-shelf-empty-body">{t('settings.localModels.noManaged')}</p>
        </div>
      ) : null}

      {visibleGroups.length > 0 ? (
        <section className="ofs-settings-section ofs-shelf-section">
          <div className="ofs-shelf-section-head">
            <h3 className="ofs-local-section-title">{t('settings.localModels.genTitle')}</h3>
            <span className="ofs-shelf-section-count">{visibleGroups.length}</span>
          </div>
          <div className="ofs-shelf">
            {visibleGroups.map((items) => (
              <LocalGpuModelGroup
                key={items[0].presetId}
                t={t}
                items={items}
                localGpu={localGpu}
                hardware={hardware}
                setup={{ ...gpuSetup, deletingKey }}
                busy={Boolean(busyId)}
                onDownload={handleGpuDownload}
                onDelete={handleGpuDelete}
                onCancel={handleGpuCancel}
                confirmKey={confirmDeleteGpuKey}
                onConfirm={setConfirmDeleteGpuKey}
                onCancelConfirm={() => setConfirmDeleteGpuKey('')}
              />
            ))}
          </div>
        </section>
      ) : null}

      {visibleModels.length > 0 ? (
        <section className="ofs-settings-section ofs-shelf-section">
          <div className="ofs-shelf-section-head">
            <h3 className="ofs-local-section-title">{t('settings.localModels.listTitle')}</h3>
            <span className="ofs-shelf-section-count">{visibleModels.length}</span>
          </div>
          <div className="ofs-shelf">
            {visibleModels.map((item) => {
              const task = item.task || LOCAL_MODELS.find((model) => model.id === item.id)?.task
              const tool = {
                vision: 'pixel-snap',
                cutout: 'cutout',
                depth: 'depth-fx',
                upscale: 'upscale',
              }[task]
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
                ? item.disabledBy === 'env'
                  ? t('settings.localModels.status.disabledEnv')
                  : t('settings.localModels.status.disabled')
                : item.status === 'ready'
                  ? item.builtin || item.source === 'builtin'
                    ? t('settings.localModels.status.builtin')
                    : t('settings.localModels.status.ready')
                  : item.status === 'downloading'
                    ? knownTotal
                      ? formatText(t('settings.localModels.status.downloading'), { pct })
                      : t('settings.localModels.downloadingBtn')
                    : item.status === 'error'
                      ? t('settings.localModels.status.error')
                      : t('settings.localModels.status.missing')
              const justBecameReady = justReady.includes(item.id)
              return (
                <div
                  key={item.id}
                  className={`ofs-local-model-card ofs-aux-card${item.disabled ? ' is-disabled' : ''}${item.status === 'downloading' ? ' is-downloading' : ''}`}
                  data-model-id={item.id}
                >
                  <div className="ofs-local-model-head" aria-busy={busyId === item.id}>
                    <span className="ofs-aux-glyph" aria-hidden="true">
                      <Icon name={taskGlyphOf(task)} size={16} />
                    </span>
                    <div className="ofs-local-model-title-wrap">
                      <span className="ofs-local-model-title">{item.label}</span>
                      <span className="ofs-local-model-meta">
                        {[
                          formatBytes(item.bytes),
                          task ? t(`settings.localModels.task.${task}`) : '',
                          item.license?.name,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    </div>
                    <span className={`ofs-settings-block-badge ${badgeClass}`.trim()}>
                      {statusText}
                    </span>
                  </div>
                  {item.status === 'downloading' ? (
                    <div className="ofs-aux-progress">
                      <progress
                        className="ofs-shelf-progress-bar"
                        aria-label={formatText(t('settings.localModels.downloadProgress'), {
                          model: item.label,
                        })}
                        value={knownTotal ? pct : undefined}
                        max={100}
                      />
                      <span className="ofs-shelf-progress-read">
                        {formatBytes(item.downloadedBytes)}
                        {knownTotal ? ` / ${formatBytes(item.totalBytes)}` : ''}
                      </span>
                    </div>
                  ) : null}
                  {item.status === 'error' && item.error ? (
                    <p className="ofs-shelf-error" role="alert">
                      {item.error}
                    </p>
                  ) : null}
                {item.status === 'ready' && !item.disabled && task ? (
                  <p className="ofs-aux-ready" role={justBecameReady ? 'status' : undefined}>
                    <Icon name="check" size={12} />
                    <span>{t(`settings.localModels.readyUse.${task}`)}</span>
                    {onOpenWorkshop && tool ? (
                      <button
                        type="button"
                        className="ofs-text-action"
                        disabled={Boolean(busyId) || navigationBusy || storageState.busy}
                        onClick={() => onOpenWorkshop(tool, task)}
                      >
                        {t('settings.localModels.openTool')}
                        <Icon name="chevronRight" size={11} />
                      </button>
                    ) : null}
                  </p>
                ) : null}
                  <div className="ofs-local-model-foot">
                    <details className="ofs-settings-details ofs-local-file-details">
                      <summary>{t('settings.localModels.details')}</summary>
                      <p className="ofs-local-file-copy">
                        {item.repo}
                        <br />
                        {item.runtime?.toUpperCase()} · {item.license?.name}
                      </p>
                      {item.optional && item.status !== 'ready' && !item.disabled ? (
                        <button
                          type="button"
                          className="ofs-settings-text-btn"
                          disabled={
                            Boolean(busyId) ||
                            item.status === 'downloading' ||
                            item.disabledBy === 'env'
                          }
                          onClick={() => void handleToggle(item)}
                        >
                          {t('settings.localModels.disable')}
                        </button>
                      ) : null}
                    </details>
                    <div className="ofs-local-model-actions">
                      {item.optional && (item.status === 'ready' || item.disabled) ? (
                        <button
                          type="button"
                          className="ofs-settings-text-btn"
                          disabled={
                            Boolean(busyId) ||
                            item.status === 'downloading' ||
                            item.disabledBy === 'env'
                          }
                          onClick={() => void handleToggle(item)}
                        >
                          {item.disabled
                            ? t('settings.localModels.enable')
                            : t('settings.localModels.disable')}
                        </button>
                      ) : null}
                      {item.status === 'ready' ? (
                        item.builtin || item.source === 'builtin' ? null : (
                          <button
                            type="button"
                            className="ofs-chip"
                            disabled={Boolean(busyId)}
                            onClick={() => setConfirmDeleteId(item.id)}
                          >
                            <Icon name="trash" size={12} />
                            {t('settings.localModels.delete')}
                          </button>
                        )
                      ) : (
                        <button
                          type="button"
                          className="ofs-chip"
                          disabled={
                            Boolean(busyId) || item.status === 'downloading' || item.disabled
                          }
                          onClick={() => void run(item.id, downloadModelAction)}
                        >
                          <Icon name="download" size={12} />
                          {item.status === 'downloading'
                            ? t('settings.localModels.downloadingBtn')
                            : item.status === 'error'
                              ? t('studio.settings.retry')
                              : t('settings.localModels.download')}
                        </button>
                      )}
                    </div>
                  </div>
                  {confirmDeleteId === item.id ? (
                    <div className="ofs-shelf-confirm">
                      <p role="alert">
                        {formatText(t('settings.localModels.confirmDelete'), {
                          model: item.label,
                          size: formatBytes(item.bytes),
                        })}
                      </p>
                      <div className="ofs-local-model-actions">
                        <button
                          type="button"
                          className="ofs-chip"
                          disabled={Boolean(busyId)}
                          onClick={() => setConfirmDeleteId('')}
                        >
                          {t('settings.localModels.keep')}
                        </button>
                        <button
                          type="button"
                          className="ofs-chip"
                          disabled={Boolean(busyId)}
                          onClick={() => void run(item.id, removeModelAction)}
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
        </section>
      ) : null}

      <SemanticTagsCard t={t} />

      <section className="ofs-settings-section ofs-local-builtin-section">
        <button
          type="button"
          className="ofs-settings-advanced-toggle"
          aria-expanded={builtinOpen}
          aria-controls={builtinId}
          onClick={() => setBuiltinOpen((open) => !open)}
        >
          <span>{t('settings.localModels.builtinTitle')}</span>
          <span className="ofs-settings-advanced-readout">{BUILTIN_LOCAL_ENGINES.length}</span>
          <Icon name={builtinOpen ? 'chevronDown' : 'chevronRight'} size={13} />
        </button>
        {builtinOpen ? (
          <div id={builtinId} className="ofs-shelf">
            {BUILTIN_LOCAL_ENGINES.map((engine) => {
              const isBuiltin = engine.status === 'builtin'
              const badgeClass = isBuiltin ? 'is-ok' : ''
              const badgeText = isBuiltin
                ? t('settings.localModels.engineStatus.builtin')
                : t('settings.localModels.engineStatus.configurable')
              return (
                <div
                  key={engine.id}
                  className="ofs-local-model-card ofs-builtin-card"
                  data-engine-id={engine.id}
                >
                  <div className="ofs-local-model-head">
                    <span className="ofs-aux-glyph" aria-hidden="true">
                      <Icon name={isBuiltin ? 'check' : 'cube'} size={15} />
                    </span>
                    <div className="ofs-local-model-title-wrap">
                      <span className="ofs-local-model-title">
                        {t(`settings.localModels.engine.${engine.id}`)}
                      </span>
                      <span className="ofs-local-model-meta">
                        {t('settings.localModels.engineMeta')}
                      </span>
                    </div>
                    <span className={`ofs-settings-block-badge ${badgeClass}`.trim()}>
                      {badgeText}
                    </span>
                  </div>
                </div>
              )
            })}
          </div>
        ) : null}
      </section>
    </div>
  )
}

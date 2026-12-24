/**
 * 顶栏任务队列弹层（.ofs-queue-popover）。
 *
 * 收纳原顶部横幅区里的生图流水线与排队卡住提示，并汇总本次会话进入过队列的任务：
 *  - 上段：当前会话与生成流水线（<PipelineBar>）及 10 分钟卡住重排提示（<QueueNotice>）；
 *  - 主列表：活动任务（运行中 / 等云端 / 排队中）排在前面，只追加本次会话中已完成 / 失败的
 *    「待看」任务；主动取消与冷启动前的旧历史不进入列表。
 *  - 已完成 / 失败任务在查看、重试、手动移除或清空后移出；点击最后一条结束任务后自动收起面板。
 *  - 任意任务行都支持点击回看：已完成任务直接预览成品，失败任务回看源图或回填参数；
 *    取消、重试与移除按钮独立放在行尾。
 */

import React from 'react'

import { WORKSHOP } from '../../shared/contract.js'
import { routePath } from '../api.js'
import { useAssetWarmupMutation, useAssetWarmupQuery } from '../query/useControlNetQueries.ts'
import { useNow } from '../hooks/useNow.js'
import { downloadProgressOf, formatTransferBytes } from '../logic/download.js'
import { localGpuAssetOf, localGpuModelKeyOf } from '../../shared/local-gpu-ui.js'
import { activeQualityModeOf } from '../../shared/variants.js'
import { formatDuration, formatSeconds, formatText, jobElapsed } from '../logic/format.js'
import { isJobCancellable, isJobCancelling, pendingJobsOf } from '../logic/jobs.js'
import { pipelineHoldOf } from '../logic/pipeline.js'
import { formatDownloadDetail, jobDownloadOf, jobProgressText, jobStepOf } from '../logic/status.js'
import { usePresence } from './hooks/usePresence.js'
import { Icon } from './icons.jsx'
import { PipelineBar } from './PipelineBar.jsx'
import { QueueNotice } from './QueueNotice.jsx'

function sourcePathOfJob(job) {
  if (!job || typeof job !== 'object') return ''
  const params = job.params && typeof job.params === 'object' ? job.params : null
  if (typeof job.parentPath === 'string' && job.parentPath) return job.parentPath
  if (params && typeof params.parentPath === 'string' && params.parentPath) return params.parentPath
  if (params && params.reference && typeof params.reference.sourcePath === 'string' && params.reference.sourcePath) {
    return params.reference.sourcePath
  }
  if (params && Array.isArray(params.references) && typeof params.references[0] === 'string' && params.references[0]) {
    return params.references[0]
  }
  return ''
}

function outputImageOfJob(job) {
  const images = job && job.output && Array.isArray(job.output.images) ? job.output.images : []
  return images.find((img) => img && (img.url || img.path)) || null
}

function finishedDurationMs(job) {
  if (!job || typeof job !== 'object') return null
  if (Number.isFinite(Number(job.seconds)) && Number(job.seconds) > 0) return Number(job.seconds) * 1000
  const start = Date.parse(String(job.startedAt || job.createdAt || ''))
  const end = Date.parse(String(job.finishedAt || ''))
  if (Number.isFinite(start) && Number.isFinite(end) && end >= start) return end - start
  return null
}

function jobTitleOf(t, job, presets) {
  const prompt = job && job.params && typeof job.params.prompt === 'string' ? job.params.prompt.trim() : ''
  if (prompt) return prompt
  const tool = job && typeof job.tool === 'string' ? job.tool : ''
  if (tool === WORKSHOP.cutout.op) return t('studio.workshop.tool.cutout')
  if (tool === WORKSHOP.pbr.op) return t('studio.workshop.tool.pbr')
  if (tool === WORKSHOP.depth.op) return t('studio.workshop.tool.depth-fx')
  if (tool === WORKSHOP.relight.op) return t('studio.workshop.tool.relight')
  if (tool === 'inpaint') return t('studio.filmstrip.versionKind.inpaint')
  if (tool === 'img2img') return t('studio.filmstrip.versionKind.img2img')
  if (tool === 'upscale') return t('studio.filmstrip.versionKind.upscale')
  if (tool === 'outpaint') return t('studio.filmstrip.versionKind.outpaint')
  const presetId = (job && (job.presetId || (job.params && job.params.presetId))) || ''
  const preset = (Array.isArray(presets) ? presets : []).find((item) => item && item.id === presetId)
  return (preset && (preset.short || preset.label)) || presetId || t('studio.queue.untitled')
}

function presetLabelForJob(job, presets) {
  const presetId = (job && (job.presetId || (job.params && job.params.presetId))) || ''
  if (!presetId) return ''
  const preset = (Array.isArray(presets) ? presets : []).find((item) => item && item.id === presetId)
  return (preset && (preset.short || preset.label)) || presetId
}

export function QueuePopover(props) {
  const {
    t,
    open,
    compute,
    localDownload = null,
    loraDownload = null,
    library,
    actions,
    guidance,
    dismissedKey = '',
    onOpenLogs,
    onClose,
  } = props
  const presence = usePresence(open, 150)
  const [moreOpen, setMoreOpen] = React.useState(false)
  const [expandedGroups, setExpandedGroups] = React.useState([])
  const [busyAction, setBusyAction] = React.useState(false)
  const warmupQuery = useAssetWarmupQuery({ enabled: open && !props.assetWarmup })
  const warmupMutation = useAssetWarmupMutation()
  const warmup = props.assetWarmup ?? warmupQuery.data ?? null
  const warmupItems = Array.isArray(warmup?.items) ? warmup.items : []
  const pendingJobs = Array.isArray(compute?.pendingJobs) ? compute.pendingJobs : pendingJobsOf({ jobs: compute?.jobs })
  const retainedJobs = Array.isArray(compute?.retainedJobs) ? compute.retainedJobs : []
  const downloadSetup = localDownload?.setup
  const downloadFailed = downloadSetup?.phase === 'error'
  const downloadJob = pendingJobs.find(job => job.stageCode === 'preparing-model' && downloadSetup?.presetId === localGpuModelKeyOf(job.presetId, job.variantId || ''))
  const loraItems = Array.isArray(loraDownload?.downloads) ? loraDownload.downloads : []
  const loraActiveCount = loraItems.filter((item) => item.phase !== 'error').length
  const hasAnyDownload = Boolean(downloadSetup) || loraItems.length > 0 || warmupItems.length > 0
  const activeCount = pendingJobs.length + Number(Boolean(downloadSetup && !downloadFailed && !downloadJob)) + loraActiveCount
  const visibleJobs = Array.isArray(compute?.queueJobs)
    ? compute.queueJobs
    : [...pendingJobs, ...retainedJobs]
  const visibleGroups = new Set(visibleJobs.map(job => job.groupId).filter(Boolean))
  const orderedJobs = [...visibleJobs, ...(compute?.jobs ?? []).filter(job => job.groupId
    && visibleGroups.has(job.groupId) && !visibleJobs.some(item => item.id === job.id))]
  const focusedJob = compute?.focusedJob || null
  const ticking = open && (
    pendingJobs.length > 0
    || Boolean(compute?.status?.transient)
    || pipelineHoldOf(focusedJob, Date.now())
  )
  const now = useNow(ticking)

  if (!presence.mounted) return null

  const pendingIds = new Set(pendingJobs.map((job) => job.id))

  const presets = Array.isArray(compute?.presets) ? compute.presets : []
  const sessionState = compute?.sessionState || 'absent'
  const cancellingIds = Array.isArray(compute?.cancellingIds) ? compute.cancellingIds : []
  const cancelJob = typeof compute?.cancelJob === 'function' ? compute.cancelJob : null
  const removeQueueJob = typeof compute?.removeQueueJob === 'function' ? compute.removeQueueJob : null
  const clearFinishedQueue = typeof compute?.clearFinishedQueue === 'function' ? compute.clearFinishedQueue : null
  const reviewJob = actions && typeof actions.reviewJob === 'function' ? actions.reviewJob : null
  const queueAction = typeof compute?.queueAction === 'function' ? compute.queueAction : null
  const retryFocusedJob = actions && typeof actions.retryFocusedJob === 'function' ? actions.retryFocusedJob : null
  const queueState = compute?.queue ?? {}
  const perform = async (kind, body) => {
    if (!queueAction || busyAction) return false
    setBusyAction(true)
    try { return await queueAction(kind, body) }
    finally { setBusyAction(false) }
  }
  const gallery = Array.isArray(library?.gallery) ? library.gallery : []

  const urlForPath = (targetPath) => {
    if (!targetPath) return ''
    const found = gallery.find((entry) => entry && entry.image && entry.image.path === targetPath)
    if (found && found.image && found.image.url) return found.image.url
    return `${routePath('file')}?path=${encodeURIComponent(targetPath)}`
  }

  const pipelineFocusedJob = focusedJob
    && [WORKSHOP.cutout.op, WORKSHOP.pbr.op, WORKSHOP.depth.op, WORKSHOP.relight.op].includes(focusedJob.tool)
    && focusedJob.status === 'failed'
    ? null
    : focusedJob
  const failureDismissed = Boolean(guidance && guidance.key)
    && (guidance.dismissed === true || dismissedKey === guidance.key)

  const finishedCount = orderedJobs.filter((job) => job.status === 'done' || job.status === 'failed').length
  const reviewCount = finishedCount + Number(downloadFailed)
  const batches = new Map()
  for (const job of orderedJobs) {
    if (job.groupId) batches.set(job.groupId, [...(batches.get(job.groupId) ?? []), job])
  }
  const batchJobs = [...batches.entries()].filter(([, jobs]) => jobs.length >= 2)
  const batchedIds = new Set(batchJobs.flatMap(([, jobs]) => jobs.map(job => job.id)))
  const shownJobs = orderedJobs.filter(job => !batchedIds.has(job.id) || expandedGroups.includes(job.groupId))
  const groups = [
    { key: 'active', jobs: shownJobs.filter((job) => pendingIds.has(job.id) && job.status !== 'queued') },
    { key: 'queued', jobs: shownJobs.filter((job) => pendingIds.has(job.id) && job.status === 'queued') },
    { key: 'review', jobs: shownJobs.filter((job) => !pendingIds.has(job.id)) },
  ].filter((group) => group.jobs.length > 0)
  const queueSummary = activeCount > 0 && reviewCount > 0
    ? formatText(t('studio.queue.summaryMixed'), { active: activeCount, finished: reviewCount })
    : activeCount > 0
      ? formatText(t('studio.queue.summaryActive'), { count: activeCount })
      : (reviewCount > 0
          ? formatText(t('studio.queue.summaryRecent'), { count: reviewCount })
          : compute?.status?.transient && compute.status.label
            ? compute.status.label
            : t('studio.queue.summaryIdle'))

  function dismissFinishedJob(job) {
    if (!job || !removeQueueJob) return
    const lastVisible = !hasAnyDownload && orderedJobs.every((item) => item.id === job.id)
    removeQueueJob(job.id)
    if (lastVisible && typeof onClose === 'function') onClose()
  }

  return (
    <div
      className="ofs-popover ofs-queue-popover"
      id="ofs-queue-popover"
      data-exiting={presence.exiting ? 'true' : undefined}
      role="dialog"
      aria-labelledby="ofs-queue-title"
      aria-describedby="ofs-queue-summary"
    >
      <div className="ofs-popover-head ofs-queue-head">
        <div className="ofs-queue-heading">
          <h2 className="ofs-queue-head-title" id="ofs-queue-title">{t('studio.queue.title')}</h2>
          <p className="ofs-queue-head-count" id="ofs-queue-summary" role="status">{queueState.paused ? `${t('studio.queue.paused')} · ${queueSummary}` : queueSummary}</p>
        </div>
        {queueAction ? <div className="ofs-queue-controls">
          <button type="button" className="ofs-queue-close" disabled={busyAction || queueState.recoverableCount > 0} aria-label={t(queueState.paused ? 'studio.queue.resume' : 'studio.queue.pause')} title={t(queueState.paused ? 'studio.queue.resume' : 'studio.queue.pause')} onClick={() => void perform('control', { action: queueState.paused ? 'resume' : 'pause' })}><Icon name={queueState.paused ? 'play' : 'pause'} size={15} /></button>
          <button type="button" className="ofs-queue-close" aria-label={t('studio.queue.more')} aria-expanded={moreOpen} aria-controls="ofs-queue-options" onClick={() => setMoreOpen(value => !value)}><Icon name="more" size={16} /></button>
        </div> : null}
        {typeof onClose === 'function' ? (
          <button type="button" className="ofs-queue-close" aria-label={t('studio.queue.close')} onClick={onClose}>
            <Icon name="close" size={15} />
          </button>
        ) : null}
      </div>

      {moreOpen && queueAction ? <div className="ofs-queue-options" id="ofs-queue-options">
        <label><input type="checkbox" checked={queueState.affinityBatching !== false} disabled={busyAction} onChange={event => void perform('control', { action: 'set-policy', affinityBatching: event.target.checked })} />{t('studio.queue.affinity')}</label>
        <label><input type="checkbox" checked={queueState.idleAutoStop?.enabled === true} disabled={busyAction} onChange={event => void perform('control', { action: 'auto-stop-idle', enabled: event.target.checked })} />{t('studio.queue.autoStopIdle')}</label>
        <button type="button" disabled={busyAction || !orderedJobs.some(job => job.status === 'failed')} onClick={() => void perform('control', { action: 'retry-failed' })}>{t('studio.queue.retryAll')}</button>
        <button type="button" disabled={busyAction || !pendingJobs.some(job => job.status === 'queued')} onClick={() => void perform('control', { action: 'cancel-pending' })}>{t('studio.queue.cancelPending')}</button>
        <button type="button" disabled={!finishedCount} onClick={() => { clearFinishedQueue?.(); setMoreOpen(false) }}>{t('studio.queue.clearFinished')}</button>
      </div> : null}

      {queueState.batchPlan && queueState.batchPlan.totalJobs >= 2 ? (
        <div className="ofs-queue-recovery" role="status">
          <span>
            {formatText(t('studio.queue.batchPlanSummary'), {
              total: queueState.batchPlan.totalJobs,
              unique: queueState.batchPlan.uniquePrompts,
              saved: queueState.batchPlan.savedEncodings,
            })}
            {queueState.idleAutoStop?.enabled ? ` · ${t('studio.queue.autoStopOn')}` : ''}
          </span>
        </div>
      ) : null}

      <div className="ofs-queue-list">
        {queueState.recoverableCount > 0 ? <div className="ofs-queue-recovery" role="status">
          <span>{formatText(t('studio.queue.recovery'), { count: queueState.recoverableCount })}</span>
          <button type="button" disabled={busyAction} onClick={() => void perform('recovery', { action: 'resume' })}>{t('studio.queue.resume')}</button>
          <button type="button" disabled={busyAction} onClick={() => void perform('recovery', { action: 'discard' })}>{t('studio.queue.discard')}</button>
        </div> : null}
        <div className="ofs-queue-pipeline-wrap">
          <PipelineBar
            t={t}
            session={compute?.session}
            provider={compute?.provider}
            activeJob={compute?.activeJob}
            focusedJob={pipelineFocusedJob}
            pendingCount={pendingJobs.length}
            queuePolicy={compute?.queue?.policy}
            failureDismissed={failureDismissed}
            transient={Boolean(compute?.status?.transient)}
            onOpenLogs={onOpenLogs}
          />
          <QueueNotice t={t} notice={compute?.queueNotice} />
        </div>
        {downloadSetup ? <DownloadQueueItem t={t} download={localDownload} presets={presets} /> : null}
        {loraItems.length > 0 ? <LoraDownloadQueueGroup t={t} loraDownload={loraDownload} /> : null}
        {warmupItems.length > 0 ? (
          <WarmupQueueGroup
            t={t}
            warmup={warmup}
            onAction={(action, id) => void warmupMutation.mutateAsync({ action, id }).catch(() => {})}
          />
        ) : null}
        {batchJobs.map(([id, jobs]) => {
          const done = jobs.filter(job => job.status === 'done').length
          const expanded = expandedGroups.includes(id)
          return <div className="ofs-queue-batch" key={id}>
            <button type="button" className="ofs-queue-batch-toggle" aria-expanded={expanded} onClick={() => setExpandedGroups(value => expanded ? value.filter(key => key !== id) : [...value, id])}>
              <Icon name={expanded ? 'chevronDown' : 'chevronRight'} size={14} />
              <span>{jobs[0].groupLabel || t('studio.queue.batch')}</span><span>{done}/{jobs.length}</span>
            </button>
            <progress max={jobs.length} value={done} aria-label={jobs[0].groupLabel || t('studio.queue.batch')} />
            <div className="ofs-queue-batch-actions">
              {queueAction && jobs.some(job => job.status === 'failed') ? <button type="button" disabled={busyAction} onClick={() => void perform('group', { groupId: id, action: 'retry-failed' })}>{t('studio.queue.retry')}</button> : null}
              {queueAction && jobs.some(isJobCancellable) ? <button type="button" disabled={busyAction} onClick={() => void perform('group', { groupId: id, action: 'cancel' })}>{t('studio.job.cancel')}</button> : null}
            </div>
          </div>
        })}
        {orderedJobs.length === 0 && !hasAnyDownload ? (
          <div className="ofs-queue-empty">
            <Icon name="clock" size={22} />
            <p className="ofs-queue-empty-title">{t('studio.queue.emptyTitle')}</p>
            <p className="ofs-queue-empty-hint">{t('studio.queue.emptyHint')}</p>
          </div>
        ) : groups.map((group) => (
          <section className="ofs-queue-group" key={group.key} aria-labelledby={`ofs-queue-group-${group.key}`}>
            <div className="ofs-queue-group-head">
              <h3 id={`ofs-queue-group-${group.key}`}>
                {t(`studio.queue.group.${group.key}`)}
                <span className="ofs-queue-group-count">{group.jobs.length}</span>
              </h3>
              {group.key === 'review' && finishedCount > 0 && clearFinishedQueue ? (
                <button
                  type="button"
                  className="ofs-queue-clear"
                  onClick={() => {
                    clearFinishedQueue()
                    if (pendingJobs.length === 0 && !hasAnyDownload && typeof onClose === 'function') onClose()
                  }}
                >
                  {t('studio.queue.clearFinished')}
                </button>
              ) : null}
            </div>
            <div className="ofs-queue-group-list" role="list" aria-labelledby={`ofs-queue-group-${group.key}`}>
              {group.jobs.map((job) => {
                const active = pendingIds.has(job.id)
                const queued = job.status === 'queued'
                const done = job.status === 'done'
                const failed = job.status === 'failed'
                const cancelled = job.status === 'cancelled'
                const cancelling = isJobCancelling(job, cancellingIds)
                const queueSlot = pendingJobs.findIndex((item) => item.id === job.id)
                const outImg = !active ? outputImageOfJob(job) : null
                const kept = job.output?.images?.length || 0
                const srcPath = !outImg ? sourcePathOfJob(job) : ''
                const thumbUrl = (outImg && (outImg.url || urlForPath(outImg.path))) || (srcPath ? urlForPath(srcPath) : '')
                const title = jobTitleOf(t, job, presets)
                const presetName = presetLabelForJob(job, presets)
                const width = Number(job.params?.width)
                const height = Number(job.params?.height)
                const dimensions = width > 0 && height > 0 ? `${width} × ${height}` : ''
                const download = active && !queued && !cancelling ? jobDownloadOf(job) : null
                const downloadDetail = download ? formatDownloadDetail(t, download) : ''
                const step = active && !queued && !cancelling && !download
                  && (job.stageCode === 'running' || (!job.stageCode && job.status === 'running'))
                  ? jobStepOf(job)
                  : null
                const elapsedMs = active ? jobElapsed(job, now) : finishedDurationMs(job)
                const timeText = active
                  ? (Number.isFinite(elapsedMs) ? formatDuration(t, elapsedMs) : '')
                  : (Number.isFinite(elapsedMs) && elapsedMs > 0 ? formatSeconds(t, elapsedMs / 1000) : '')
                const statusLabel = active
                  ? (cancelling ? t('studio.job.cancelling') : jobProgressText(t, job, sessionState))
                  : done
                    ? t('studio.queue.status.done')
                    : failed
                      ? kept > 0
                        ? formatText(t('studio.queue.status.partial'), { done: kept, total: job.params?.count || kept })
                        : job.error?.code === 'generate_timeout' ? t('studio.guidance.timeout.title') : t('studio.queue.status.failed')
                      : cancelled
                        ? t('studio.queue.status.cancelled')
                        : t('studio.queue.status.done')
                const reviewHint = outImg
                  ? t('studio.queue.reviewOutput')
                  : srcPath
                    ? t('studio.queue.reviewSource')
                    : (job.params && job.params.prompt ? t('studio.queue.recallParams') : '')
                const canReview = Boolean(reviewJob && (outImg || srcPath || (job.params && job.params.prompt)))
                const statusTone = cancelling || queued || active
                  ? (cancelling || queued || job.status === 'waiting-session' ? 'idle' : 'pending')
                  : done
                    ? 'ok'
                    : failed
                      ? 'error'
                      : 'idle'

                return (
                  <div
                    key={job.id}
                    role="listitem"
                    className={`ofs-queue-item${active ? ' is-active' : ''}${queued ? ' is-queued' : ''}${failed ? ' is-failed' : ''}${done ? ' is-done' : ''}${cancelling ? ' is-cancelling' : ''}`}
                  >
                    <button
                      type="button"
                      className="ofs-queue-item-main"
                      disabled={!canReview}
                      title={reviewHint ? `${title} · ${reviewHint}` : title}
                      onClick={() => {
                        if (reviewJob) reviewJob(job)
                        if (done || failed) dismissFinishedJob(job)
                      }}
                    >
                      <span className="ofs-queue-thumb" aria-hidden="true">
                        {thumbUrl ? (
                          <img src={thumbUrl} alt="" loading="lazy" draggable={false} />
                        ) : active && !queued ? (
                          <span className="ofs-ghost-bar" />
                        ) : queued && queueSlot >= 0 ? (
                          <span className="ofs-ghost-slot">{queueSlot + 1}</span>
                        ) : (
                          <Icon name={failed ? 'alert' : 'image'} size={14} />
                        )}
                      </span>
                      <span className="ofs-queue-copy">
                        <span className="ofs-queue-prompt">{title}</span>
                        <span className="ofs-queue-meta">
                          <i className={`ofs-dot is-${statusTone}${statusTone === 'pending' ? ' is-live' : ''}`} aria-hidden="true" />
                          <span className="ofs-queue-status">{statusLabel}</span>
                          {timeText ? (
                            <span className="ofs-queue-time" aria-label={formatText(t(active ? 'studio.queue.elapsed' : 'studio.queue.duration'), { time: timeText })}>
                              {timeText}
                            </span>
                          ) : null}
                        </span>
                        {presetName || dimensions || job.lane || job.source === 'mcp' ? (
                          <span className="ofs-queue-details">
                            {job.source === 'mcp' ? <span className="ofs-queue-mcp-badge">MCP</span> : null}
                            {job.lane ? <span className="ofs-queue-lane">{job.lane === 'remote-gpu' ? [job.provider, job.device].filter(Boolean).join(' · ') : t(`studio.queue.lane.${job.lane}`)}</span> : null}
                            {presetName ? <span className="ofs-queue-preset" title={presetName}>{presetName}</span> : null}
                            {dimensions ? <span className="ofs-queue-dimensions">{dimensions}</span> : null}
                          </span>
                        ) : null}
                        {queued && job.dependsOn?.some(id => !compute?.jobs?.some(item => item.id === id && item.status === 'done')) ? <span className="ofs-queue-dependency"><Icon name="chevronRight" size={12} />{t('studio.queue.waitingDependency')}</span> : null}
                        {queued && job.retryAt ? <span className="ofs-queue-dependency">{formatText(t('studio.queue.autoRetry'), { attempt: job.attempt, max: job.maxAttempts })}</span> : null}
                        {download ? (
                          <>
                            {downloadDetail ? (
                              <span
                                className="ofs-queue-details"
                                title={download.file ? `${download.file} · ${downloadDetail}` : downloadDetail}
                              >
                                {downloadDetail}
                              </span>
                            ) : null}
                            <span
                              className="ofs-queue-progress"
                              role="progressbar"
                              aria-label={statusLabel}
                              aria-valuemin={0}
                              aria-valuemax={100}
                              aria-valuenow={download.percent ?? 0}
                            >
                              <span style={{ width: `${download.percent ?? 0}%` }} />
                            </span>
                          </>
                        ) : step ? (
                          <span
                            className="ofs-queue-progress"
                            role="progressbar"
                            aria-label={statusLabel}
                            aria-valuemin={0}
                            aria-valuemax={step.steps}
                            aria-valuenow={step.step}
                          >
                            <span style={{ width: `${step.step / step.steps * 100}%` }} />
                          </span>
                        ) : null}
                      </span>
                    </button>
                    {(isJobCancellable(job) && cancelJob
                      || (failed && (queueAction || (job.error?.code !== 'generate_timeout' && retryFocusedJob)))
                      || ((done || failed) && removeQueueJob)) ? (
                        <span className="ofs-queue-item-actions">
                          {queued && queueAction ? <button type="button" className="ofs-queue-retry" disabled={busyAction} onClick={() => void perform('reorder', { id: job.id, action: 'top' })}>{t('studio.queue.top')}</button> : null}
                          {isJobCancellable(job) && cancelJob ? (
                            <button
                              type="button"
                              className="ofs-ghost-cancel ofs-queue-cancel"
                              aria-label={`${t(cancelling ? 'studio.job.cancelling' : 'studio.job.cancel')} · ${title}`}
                              title={cancelling ? t('studio.job.cancelling') : t('studio.job.cancelHint')}
                              disabled={cancelling}
                              onClick={() => cancelJob(job.id)}
                            >
                              {t(cancelling ? 'studio.job.cancelling' : 'studio.job.cancel')}
                            </button>
                          ) : null}
                          {failed && (queueAction || (job.error?.code !== 'generate_timeout' && retryFocusedJob)) ? (
                            <button
                              type="button"
                              className="ofs-queue-retry"
                              disabled={busyAction}
                              title={kept > 0 && job.params?.count > kept ? formatText(t('studio.queue.retryRemaining'), { count: job.params.count - kept }) : t('studio.queue.retry')}
                              onClick={async () => {
                                if (queueAction) await perform('retry', { id: job.id })
                                else if (retryFocusedJob && focusedJob?.id === job.id) await retryFocusedJob()
                              }}
                            >
                              {t('studio.queue.retry')}
                            </button>
                          ) : null}
                          {(done || failed) && removeQueueJob ? (
                            <button
                              type="button"
                              className="ofs-queue-remove"
                              aria-label={`${t('studio.queue.removeFinished')} · ${title}`}
                              title={t('studio.queue.removeFinishedHint')}
                              onClick={() => dismissFinishedJob(job)}
                            >
                              <Icon name="close" size={13} />
                            </button>
                          ) : null}
                        </span>
                      ) : null}
                  </div>
                )
              })}
            </div>
          </section>
        ))}
      </div>
    </div>
  )
}

function warmupItemLabel(t, id) {
  if (id === 'sdxl-controlnet-union-promax') return t('studio.queue.warmup.controlnet')
  if (id === 'lama-inpaint-fp32') return t('studio.queue.warmup.lama')
  if (id === 'pose-featured-cache') return t('studio.queue.warmup.poses')
  return id
}

function WarmupQueueGroup({ t, warmup, onAction }) {
  const items = Array.isArray(warmup?.items) ? warmup.items : []
  if (items.length === 0) return null
  const isPaused = Boolean(warmup?.paused)
  const lowDisk = warmup?.pausedReason === 'low_disk'
  const runAction = (action, id) => {
    onAction?.(action, id)
  }
  return (
    <section className="ofs-queue-group" aria-labelledby="ofs-queue-warmup-title">
      <div className="ofs-queue-group-head">
        <h3 id="ofs-queue-warmup-title">
          {t('studio.queue.warmup.title')}
          <span className="ofs-queue-group-count">{items.length}</span>
        </h3>
        <button
          type="button"
          className="ofs-queue-clear"
          onClick={() => void runAction(isPaused ? 'resume-warmup' : 'pause-warmup')}
        >
          {t(isPaused ? 'studio.queue.warmup.resume' : 'studio.queue.warmup.pause')}
        </button>
      </div>
      <div role="list">
        {items.map((item) => {
          const percent = typeof item.percent === 'number' ? item.percent : null
          const isCount = item.id === 'pose-featured-cache'
          const progressText = isCount && item.totalBytes > 0
            ? `${item.downloadedBytes}/${item.totalBytes}`
            : item.totalBytes > 0
              ? `${formatTransferBytes(item.downloadedBytes)} / ${formatTransferBytes(item.totalBytes)}`
              : ''
          const status = lowDisk
            ? t('studio.queue.warmup.lowDisk')
            : item.phase === 'paused' || isPaused
              ? t('studio.queue.warmup.paused')
              : item.message || t('studio.queue.download.downloading')
          return (
            <div key={item.id} role="listitem" className="ofs-queue-item ofs-queue-download">
              <div className="ofs-queue-item-main">
                <span className="ofs-queue-thumb" aria-hidden="true"><Icon name="download" size={16} /></span>
                <span className="ofs-queue-copy">
                  <span className="ofs-queue-prompt">{warmupItemLabel(t, item.id)}</span>
                  <span className="ofs-queue-meta">
                    <i className={`ofs-dot ${item.phase === 'paused' || isPaused ? '' : 'is-pending is-live'}`} aria-hidden="true" />
                    <span className="ofs-queue-status">{status}</span>
                    {percent !== null ? <span>{percent}%</span> : null}
                    {progressText ? <span>{progressText}</span> : null}
                  </span>
                  {item.phase === 'downloading' && !isPaused ? (
                    <progress
                      className="ofs-queue-download-progress"
                      max={100}
                      value={percent !== null ? percent : undefined}
                      aria-label={warmupItemLabel(t, item.id)}
                    />
                  ) : null}
                </span>
              </div>
              <span className="ofs-queue-item-actions">
                <button
                  type="button"
                  className="ofs-ghost-cancel ofs-queue-cancel"
                  onClick={() => void runAction('skip-warmup', item.id)}
                >
                  {t('studio.queue.warmup.skip')}
                </button>
              </span>
            </div>
          )
        })}
      </div>
    </section>
  )
}

function DownloadQueueItem({ t, download, presets }) {
  const { setup, cancelling, connectionError, actionError, bytesPerSecond } = download
  const [presetId = '', variantId = ''] = (setup.presetId || '').split('::')
  const preset = presets.find(item => item.id === presetId)
  const asset = localGpuAssetOf(presetId, variantId)
  const title = preset?.short || preset?.label || asset?.label || t('studio.queue.download.engine')
  const failed = setup.phase === 'error'
  const phase = cancelling ? 'cancelling' : setup.phase
  const { bytes, total, percent } = downloadProgressOf(setup)
  const status = failed ? setup.message || t('studio.preset.localDownloadFailed')
    : t(`studio.queue.download.${phase}`)
  const mode = preset ? t((asset?.mode || activeQualityModeOf(preset, variantId)) === 'quality' ? 'studio.qualityMode.quality' : 'studio.qualityMode.fast') : ''
  const speed = phase === 'downloading' && !connectionError
    ? Number.isFinite(bytesPerSecond)
      ? `${formatTransferBytes(bytesPerSecond)}/s`
      : t('studio.queue.download.measuring')
    : ''
  return (
    <section className="ofs-queue-group" aria-labelledby="ofs-queue-download-title">
      <div className="ofs-queue-group-head"><h3 id="ofs-queue-download-title">{t('studio.queue.download.title')}<span className="ofs-queue-group-count">1</span></h3></div>
      <div role="list">
        <div role="listitem" className={`ofs-queue-item ofs-queue-download${failed ? ' is-failed' : ' is-active'}`}>
          <div className="ofs-queue-item-main">
            <span className="ofs-queue-thumb" aria-hidden="true"><Icon name="download" size={18} /></span>
            <span className="ofs-queue-copy">
              <span className="ofs-queue-prompt">{title}</span>
              <span className="ofs-queue-details">{[mode, asset?.precision].filter(Boolean).join(' · ')}</span>
              <span className="ofs-queue-meta"><i className={`ofs-dot ${failed ? 'is-error' : 'is-pending is-live'}`} aria-hidden="true" /><span className="ofs-queue-status">{status}</span>{phase === 'downloading' && percent !== null ? <span>{percent}%</span> : null}</span>
              <span className="ofs-queue-meta">{formatTransferBytes(bytes)}{total > 0 ? ` / ${formatTransferBytes(total)}` : ''}{speed ? <span>{speed}</span> : null}</span>
              {connectionError ? <span className="ofs-queue-status" role="status">{t('studio.queue.download.reconnecting')}</span> : null}
              {actionError ? <span className="ofs-queue-status" role="alert">{actionError}</span> : null}
              {!failed ? <progress className="ofs-queue-download-progress" max={100} value={phase === 'downloading' && percent !== null ? percent : undefined} aria-label={t('studio.settings.localGpu.setupProgress')} /> : null}
            </span>
          </div>
          <span className="ofs-queue-item-actions">
            {failed ? <button type="button" className="ofs-queue-retry" onClick={() => void download.start(presetId, variantId)}>{t('studio.preset.fit.localRetry')}</button> : null}
            <button type="button" className="ofs-ghost-cancel ofs-queue-cancel" disabled={cancelling || setup.phase === 'saving'} onClick={() => void download.cancel()}>{t(cancelling ? 'studio.job.cancelling' : failed ? 'studio.queue.removeFinished' : 'studio.job.cancel')}</button>
          </span>
        </div>
      </div>
    </section>
  )
}

function loraSourceLabel(source) {
  if (source === 'civitai') return 'Civitai'
  if (source === 'huggingface') return 'HuggingFace'
  if (source === 'modelscope') return 'ModelScope'
  return ''
}

function LoraDownloadQueueGroup({ t, loraDownload }) {
  const items = Array.isArray(loraDownload?.downloads) ? loraDownload.downloads : []
  const rates = loraDownload?.rates || {}
  const cancellingIds = loraDownload?.cancellingIds || {}
  const cancel = typeof loraDownload?.cancel === 'function' ? loraDownload.cancel : null
  if (items.length === 0) return null
  return (
    <section className="ofs-queue-group" aria-labelledby="ofs-queue-lora-download-title">
      <div className="ofs-queue-group-head">
        <h3 id="ofs-queue-lora-download-title">
          {t('studio.queue.loraDownload.title')}
          <span className="ofs-queue-group-count">{items.length}</span>
        </h3>
      </div>
      <div role="list">
        {items.map((item) => {
          const failed = item.phase === 'error'
          const cancelling = Boolean(cancellingIds[item.id] || item.phase === 'cancelling')
          const phase = cancelling ? 'cancelling' : item.phase
          const bytes = Math.max(0, Number(item.downloadedBytes) || 0)
          const total = Math.max(0, Number(item.totalBytes) || 0)
          const percent = total > 0 ? Math.min(100, Math.round((bytes / total) * 100)) : null
          const rate = rates[item.id]
          const speed = phase === 'downloading'
            ? Number.isFinite(rate) && rate > 0
              ? `${formatTransferBytes(rate)}/s`
              : t('studio.queue.download.measuring')
            : ''
          const status = failed
            ? item.message || t('studio.queue.loraDownload.failed')
            : t(`studio.queue.loraDownload.${phase}`)
          const sourceText = loraSourceLabel(item.source)
          return (
            <div key={item.id} role="listitem" className={`ofs-queue-item ofs-queue-download${failed ? ' is-failed' : ' is-active'}`}>
              <div className="ofs-queue-item-main">
                <span className="ofs-queue-thumb" aria-hidden="true"><Icon name="download" size={18} /></span>
                <span className="ofs-queue-copy">
                  <span className="ofs-queue-prompt">{item.name || 'LoRA'}</span>
                  {sourceText ? <span className="ofs-queue-details">{sourceText}</span> : null}
                  <span className="ofs-queue-meta">
                    <i className={`ofs-dot ${failed ? 'is-error' : 'is-pending is-live'}`} aria-hidden="true" />
                    <span className="ofs-queue-status">{status}</span>
                    {phase === 'downloading' && percent !== null ? <span>{percent}%</span> : null}
                  </span>
                  <span className="ofs-queue-meta">
                    {formatTransferBytes(bytes)}
                    {total > 0 ? ` / ${formatTransferBytes(total)}` : ''}
                    {speed ? <span>{speed}</span> : null}
                  </span>
                  {!failed ? (
                    <progress
                      className="ofs-queue-download-progress"
                      max={100}
                      value={phase === 'downloading' && percent !== null ? percent : undefined}
                      aria-label={item.name || t('studio.queue.loraDownload.title')}
                    />
                  ) : null}
                </span>
              </div>
              {cancel && (item.cancellable || failed) ? (
                <span className="ofs-queue-item-actions">
                  <button
                    type="button"
                    className="ofs-ghost-cancel ofs-queue-cancel"
                    disabled={cancelling || phase === 'verifying'}
                    onClick={() => void cancel(item.id)}
                  >
                    {t(cancelling ? 'studio.job.cancelling' : failed ? 'studio.queue.removeFinished' : 'studio.job.cancel')}
                  </button>
                </span>
              ) : null}
            </div>
          )
        })}
      </div>
    </section>
  )
}

/**
 * 视频生成等待态可视化监视器：替代舞台中央纯黑文字框，提供 5 阶段管线、
 * 实时模型下载网速/进度/ETA、采样步数进度条、超时预警（--ofs-warn）及首帧柔焦底图。
 */

import React from 'react'

import { useNow } from '../../hooks/useNow.js'
import { formatDuration, jobElapsed } from '../../logic/format.js'
import { isJobCancellable, isJobCancelling } from '../../logic/jobs.js'
import { jobDownloadOf, providerText } from '../../logic/status.js'
import { Icon } from '../icons.jsx'

const VIDEO_STAGES = [
  { key: 'queued', labelKey: 'studio.stage.videoStage.queued' },
  { key: 'session', labelKey: 'studio.stage.videoStage.session' },
  { key: 'download', labelKey: 'studio.stage.videoStage.download' },
  { key: 'sampling', labelKey: 'studio.stage.videoStage.sampling' },
  { key: 'finalizing', labelKey: 'studio.stage.videoStage.finalizing' },
]

const IMAGE_STAGES = [
  { key: 'queued', labelKey: 'studio.stage.videoStage.queued' },
  { key: 'session', labelKey: 'studio.stage.videoStage.session' },
  { key: 'download', labelKey: 'studio.stage.videoStage.download' },
  { key: 'sampling', labelKey: 'studio.stage.imageStage.sampling' },
  { key: 'finalizing', labelKey: 'studio.stage.imageStage.finalizing' },
]

/** 云端节点冷启动等待超过 180s 时切入预警态，提示用户可查看日志或取消重投。 */
const LONG_WAIT_WARN_SEC = 180
/** 已进入采样/下载阶段后，单阶段超过 300s 视为停滞：这两个阶段本该稳步推进。 */
const STALL_WARN_SEC = 300
/** 下载速度为 0 且持续这么久（10s 采样窗口），报「低速/停滞」。 */
const STALL_SPEED_SEC = 10

function formatBytes(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`
  if (n >= 1024) return `${Math.round(n / 1024)} KB`
  return `${Math.round(n)} B`
}

function formatSpeed(bps) {
  const n = Number(bps)
  if (!Number.isFinite(n) || n <= 0) return '—'
  // 进位边界：1023.5 KB/s 四舍五入成 1024 时直接显示 1.0 MB/s。
  if (n >= 1024 ** 2) {
    const mb = (n / 1024 ** 2).toFixed(1)
    if (Number(mb) >= 1024) return `${(n / 1024 ** 3).toFixed(1)} GB/s`
    return `${mb} MB/s`
  }
  if (n >= 1024) {
    const kb = Math.round(n / 1024)
    if (kb >= 1024) return `${(n / 1024 ** 2).toFixed(1)} MB/s`
    return `${kb} KB/s`
  }
  return `${Math.round(n)} B/s`
}

function formatEta(seconds) {
  const s = Math.round(Number(seconds))
  if (!Number.isFinite(s) || s <= 0) return '—'
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  const rem = s % 60
  return rem > 0 ? `${m}m ${rem}s` : `${m}m`
}

function resolveStageIndex(job, download) {
  if (!job || typeof job !== 'object') return 0
  const code = String(job.stageCode || '').toLowerCase()
  const remotePhase = String(job.remotePhase || '').toLowerCase()
  const status = String(job.status || '').toLowerCase()

  if (['finalizing', 'saving', 'encoding', 'audio', 'muxing'].includes(code) || remotePhase === 'video:audio_foley') {
    return 4
  }
  if (download || remotePhase === 'video:download' || code === 'preparing-model' || code === 'loading') {
    return 2
  }
  if (
    ['sampling', 'generating', 'denoising', 'running'].includes(code) ||
    remotePhase.startsWith('video:') ||
    status === 'running'
  ) {
    if (code === 'waiting-session' || code === 'remote-queued') return 1
    return 3
  }
  if (['waiting-session', 'remote-queued'].includes(code) || status === 'waiting-session') {
    return 1
  }
  return 0
}

export function VideoWaitingMonitor({
  t,
  job,
  statusText,
  mediaType = 'video',
  firstFrameUrl = '',
  hintText = '',
  overPreview = false,
  statusRole,
  hintClassName = '',
  stepProgressClassName = '',
  onOpenLogs,
  onCancel,
  cancelling = false,
}) {
  const isImage = mediaType === 'image'
  const stages = isImage ? IMAGE_STAGES : VIDEO_STAGES
  const provider = job?.provider || (job?.lane === 'local-gpu' ? 'local-gpu' : '')
  const now = useNow(Boolean(job))
  const elapsed = job ? jobElapsed(job, now) : 0
  const rawDownload = jobDownloadOf(job)
  const modelPrep = job?.modelPreparation
  const download = rawDownload || (
    modelPrep?.phase === 'downloading' && Number(modelPrep.totalBytes) > 0
      ? {
          file: typeof modelPrep.file === 'string' ? modelPrep.file : '',
          bytesDone: Math.max(0, Number(modelPrep.downloadedBytes) || 0),
          bytesTotal: Number(modelPrep.totalBytes),
          speedBps: Math.max(0, Number(modelPrep.speedBps) || 0),
          etaSec: Number.isFinite(Number(modelPrep.etaSec)) ? Number(modelPrep.etaSec) : null,
          percent: Math.max(
            0,
            Math.min(100, Math.round(((Number(modelPrep.downloadedBytes) || 0) / Number(modelPrep.totalBytes)) * 100)),
          ),
        }
      : null
  )
  const stageIndex = resolveStageIndex(job, download)
  const totalElapsedSec = (Number(elapsed) || 0) / 1000
  // 宿主不下发阶段时间戳：这里按「阶段码变化」自己计时，换阶段即归零。
  const stageWatchRef = React.useRef({ key: '', at: 0 })
  const stageKey = `${job?.id || ''}:${stageIndex}:${job?.stageCode || ''}`
  if (job && stageWatchRef.current.key !== stageKey) {
    stageWatchRef.current = { key: stageKey, at: Date.now() }
  }
  const stageElapsedSec = job ? Math.max(0, (now - stageWatchRef.current.at) / 1000) : 0
  // 冷启动预警只看前两段；下载与采样各有自己的停滞判据，不再一刀切只认排队。
  const coldWait = Boolean(job && stageIndex <= 1 && totalElapsedSec >= LONG_WAIT_WARN_SEC)
  const downloadStalled = Boolean(download && stageElapsedSec >= STALL_SPEED_SEC && Number(download.speedBps) <= 0)
  const samplingStalled = Boolean(!download && stageIndex === 3 && stageElapsedSec >= STALL_WARN_SEC)
  const isLongWait = coldWait || downloadStalled || samplingStalled
  const canCancel = Boolean(job && onCancel && isJobCancellable(job))
  const isCancelling = Boolean(cancelling || (job && isJobCancelling(job)))

  const stepDone = Number(job?.progress?.step)
  const stepTotal = Number(job?.progress?.steps)
  const hasStepProgress =
    !download &&
    stageIndex >= 3 &&
    Number.isFinite(stepTotal) &&
    stepTotal > 0 &&
    Number.isFinite(stepDone)
  const stepPct = hasStepProgress
    ? Math.max(0, Math.min(100, Math.round((stepDone / stepTotal) * 100)))
    : 0

  const hasDownloadPct = Boolean(download && download.percent !== null)
  const downloadPct = hasDownloadPct ? download.percent : 0
  const monitorClasses = [
    'ofs-video-monitor',
    isImage ? 'is-image-mode' : '',
    overPreview ? 'is-over-preview' : '',
    isLongWait ? 'is-warn' : '',
  ]
    .filter(Boolean)
    .join(' ')
  const liveBadgeText = isLongWait
    ? providerText(t, 'studio.stage.videoLongWaitBadge', provider)
    : providerText(t, isImage ? 'studio.stage.imageMonitorLive' : 'studio.stage.videoMonitorLive', provider)
  const pipelineLabelKey = isImage
    ? 'studio.stage.imagePipelineLabel'
    : 'studio.stage.videoPipelineLabel'
  const resolvedHint = isLongWait
    ? providerText(t, 'studio.stage.videoLongWaitHint', provider)
    : hintText || providerText(t, isImage ? 'studio.stage.generationWaiting' : 'studio.stage.videoQueueExpect', provider)

  return (
    <>
      {firstFrameUrl ? (
        <div className="ofs-video-backdrop" aria-hidden="true">
          <img src={firstFrameUrl} alt="" draggable={false} />
        </div>
      ) : null}
      <div className={monitorClasses}>
        <div className="ofs-video-monitor-head">
          <span className={`ofs-video-live-badge${isLongWait ? ' is-warn' : ''}`}>
            <i className="ofs-video-live-dot" aria-hidden="true" />
            {liveBadgeText}
          </span>
          {elapsed > 0 ? (
            <span className="ofs-video-elapsed" aria-label={t('studio.stage.videoElapsed')}>
              <Icon name="clock" size={12} />
              {formatDuration(t, elapsed)}
            </span>
          ) : null}
        </div>

        <ol className="ofs-video-stepper" aria-label={t(pipelineLabelKey)}>
          {stages.map((stage, idx) => {
            const state = idx < stageIndex ? 'done' : idx === stageIndex ? 'active' : 'pending'
            return (
              <li
                key={stage.key}
                className={`ofs-video-step is-${state}${state === 'active' && isLongWait ? ' is-warn' : ''}`}
                aria-current={state === 'active' ? 'step' : undefined}
              >
                <span className="ofs-video-step-node" aria-hidden="true">
                  {state === 'done' ? <Icon name="check" size={10} /> : <span className="ofs-video-step-dot" />}
                </span>
                <span className="ofs-video-step-label">{providerText(t, stage.labelKey, provider)}</span>
              </li>
            )
          })}
        </ol>

        {download ? (
          <div className={`ofs-video-dl-panel${stepProgressClassName ? ` ${stepProgressClassName}` : ''}`}>
            {hasDownloadPct ? (
              <div
                className="ofs-video-bar-wrap"
                role="progressbar"
                aria-valuenow={downloadPct}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div className="ofs-video-bar-track">
                  <span className="ofs-video-bar-fill" style={{ width: `${downloadPct}%` }} />
                </div>
                <span className="ofs-video-bar-pct">{`${downloadPct}%`}</span>
              </div>
            ) : null}
            <div className="ofs-video-dl-metrics">
              <div className="ofs-video-dl-metric">
                <span className="ofs-video-dl-label">{t('studio.stage.videoDownloadSpeed')}</span>
                <span className="ofs-video-dl-value">{formatSpeed(download.speedBps)}</span>
              </div>
              <div className="ofs-video-dl-metric">
                <span className="ofs-video-dl-label">{t('studio.stage.videoDownloadTransferred')}</span>
                <span className="ofs-video-dl-value">
                  {download.bytesTotal > 0
                    ? `${formatBytes(download.bytesDone)} / ${formatBytes(download.bytesTotal)}`
                    : formatBytes(download.bytesDone)}
                </span>
              </div>
              <div className="ofs-video-dl-metric">
                <span className="ofs-video-dl-label">{t('studio.stage.videoDownloadEta')}</span>
                <span className="ofs-video-dl-value">{formatEta(download.etaSec)}</span>
              </div>
            </div>
            {download.file ? (
              <p className="ofs-video-dl-file" title={download.file}>{download.file}</p>
            ) : null}
            {downloadStalled ? (
              <p className="ofs-video-stall-note" role="status">
                <Icon name="alert" size={12} />
                {t('studio.stage.downloadStalled')}
              </p>
            ) : null}
          </div>
        ) : hasStepProgress ? (
          <div
            className={`ofs-video-bar-wrap${stepProgressClassName ? ` ${stepProgressClassName}` : ''}`}
            role="progressbar"
            aria-valuenow={stepPct}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div className="ofs-video-bar-track">
              <span className="ofs-video-bar-fill" style={{ width: `${stepPct}%` }} />
            </div>
            <span className="ofs-video-bar-pct">{`${stepDone}/${stepTotal} · ${stepPct}%`}</span>
          </div>
        ) : null}

        <div className="ofs-video-status-row">
          {isLongWait ? <Icon name="alert" size={13} /> : <span className="ofs-video-scan-bar" aria-hidden="true" />}
          <span className="ofs-video-status-text" role={statusRole}>
            {statusText || t(isImage ? 'studio.stage.generationWaiting' : 'studio.stage.videoDraftPending')}
          </span>
        </div>

        <p className={`ofs-video-expect${hintClassName ? ` ${hintClassName}` : ''}`}>
          {samplingStalled ? t('studio.stage.samplingStalled') : resolvedHint}
        </p>

        {(isLongWait && onOpenLogs) || canCancel ? (
          <div className="ofs-video-monitor-actions">
            {onOpenLogs ? (
              <button type="button" className="ofs-video-monitor-btn" onClick={() => onOpenLogs()}>
                <Icon name="terminal" size={12} />
                {t('studio.stage.videoOpenLogs')}
              </button>
            ) : null}
            {canCancel ? (
              <button
                type="button"
                className="ofs-video-monitor-btn is-cancel"
                disabled={isCancelling}
                onClick={() => onCancel(job.id)}
              >
                <Icon name="close" size={12} />
                {t(isCancelling ? 'studio.job.cancelling' : 'studio.job.cancel')}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </>
  )
}

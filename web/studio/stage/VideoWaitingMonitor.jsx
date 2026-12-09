/**
 * 视频生成等待态可视化监视器：替代舞台中央纯黑文字框，提供 4 阶段管线、
 * 实时耗时、采样进度条与超时预警（--ofs-warn）及首帧柔焦底图。
 */

import React from 'react'

import { useNow } from '../../hooks/useNow.js'
import { formatDuration, jobElapsed } from '../../logic/format.js'
import { isJobCancellable, isJobCancelling } from '../../logic/jobs.js'
import { Icon } from '../icons.jsx'

const STAGES = [
  { key: 'queued', labelKey: 'studio.stage.videoStage.queued' },
  { key: 'session', labelKey: 'studio.stage.videoStage.session' },
  { key: 'sampling', labelKey: 'studio.stage.videoStage.sampling' },
  { key: 'finalizing', labelKey: 'studio.stage.videoStage.finalizing' },
]

/** 云端节点冷启动等待超过 180s 时切入预警态，提示用户可查看日志或取消重投。 */
const LONG_WAIT_WARN_SEC = 180

function resolveStageIndex(job) {
  if (!job || typeof job !== 'object') return 0
  const code = String(job.stageCode || '').toLowerCase()
  const status = String(job.status || '').toLowerCase()
  if (['finalizing', 'saving', 'encoding', 'audio', 'muxing'].includes(code)) return 3
  if (['sampling', 'generating', 'loading', 'denoising'].includes(code) || status === 'running') {
    if (code === 'waiting-session' || code === 'preparing-model' || code === 'remote-queued') return 1
    return 2
  }
  if (['waiting-session', 'preparing-model', 'remote-queued'].includes(code) || status === 'waiting-session') {
    return 1
  }
  return 0
}

export function VideoWaitingMonitor({
  t,
  job,
  statusText,
  firstFrameUrl = '',
  onOpenLogs,
  onCancel,
  cancelling = false,
}) {
  const now = useNow(Boolean(job))
  const elapsed = job ? jobElapsed(job, now) : 0
  const stageIndex = resolveStageIndex(job)
  const isLongWait = Boolean(job && stageIndex <= 1 && elapsed >= LONG_WAIT_WARN_SEC)
  const canCancel = Boolean(job && onCancel && isJobCancellable(job))
  const isCancelling = Boolean(cancelling || (job && isJobCancelling(job)))

  const progressDone = Number(job?.progress?.done)
  const progressTotal = Number(job?.progress?.total)
  const hasStepProgress = stageIndex === 2 && Number.isFinite(progressTotal) && progressTotal > 0 && Number.isFinite(progressDone)
  const stepPct = hasStepProgress ? Math.max(0, Math.min(100, Math.round((progressDone / progressTotal) * 100))) : 0

  return (
    <>
      {firstFrameUrl ? (
        <div className="ofs-video-backdrop" aria-hidden="true">
          <img src={firstFrameUrl} alt="" draggable={false} />
        </div>
      ) : null}
      <div className={`ofs-video-monitor${isLongWait ? ' is-warn' : ''}`}>
        <div className="ofs-video-monitor-head">
          <span className={`ofs-video-live-badge${isLongWait ? ' is-warn' : ''}`}>
            <i className="ofs-video-live-dot" aria-hidden="true" />
            {t(isLongWait ? 'studio.stage.videoLongWaitBadge' : 'studio.stage.videoMonitorLive')}
          </span>
          {elapsed > 0 ? (
            <span className="ofs-video-elapsed" aria-label={t('studio.stage.videoElapsed')}>
              <Icon name="clock" size={12} />
              {formatDuration(t, elapsed)}
            </span>
          ) : null}
        </div>

        <ol className="ofs-video-stepper" aria-label={t('studio.stage.videoPipelineLabel')}>
          {STAGES.map((stage, idx) => {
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
                <span className="ofs-video-step-label">{t(stage.labelKey)}</span>
              </li>
            )
          })}
        </ol>

        {hasStepProgress ? (
          <div className="ofs-video-bar-wrap" role="progressbar" aria-valuenow={stepPct} aria-valuemin={0} aria-valuemax={100}>
            <div className="ofs-video-bar-track">
              <span className="ofs-video-bar-fill" style={{ width: `${stepPct}%` }} />
            </div>
            <span className="ofs-video-bar-pct">{`${stepPct}%`}</span>
          </div>
        ) : null}

        <div className="ofs-video-status-row">
          {isLongWait ? <Icon name="alert" size={13} /> : <span className="ofs-video-scan-bar" aria-hidden="true" />}
          <span className="ofs-video-status-text">
            {statusText || t('studio.stage.videoDraftPending')}
          </span>
        </div>

        <p className="ofs-video-expect">
          {t(isLongWait ? 'studio.stage.videoLongWaitHint' : 'studio.stage.videoQueueExpect')}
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
                {t(isCancelling ? 'studio.queue.cancelling' : 'studio.queue.cancel')}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </>
  )
}

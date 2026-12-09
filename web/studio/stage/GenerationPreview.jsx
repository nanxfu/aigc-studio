import React from 'react'

import { generationPreviewOf } from '../../../shared/generation-preview.js'
import { formatDownloadDetail, jobDownloadOf, jobProgressText, jobStepOf } from '../../logic/status.js'
import { VideoWaitingMonitor } from './VideoWaitingMonitor.jsx'

/**
 * 生图等待态与潜空间预览：
 * 底层展示按画幅裁切的暗房光晕与渐进模糊预览图，前景叠加阶段管线监视器，
 * 兼顾准备阶段的信息透明（5 阶段管线、下载网速/ETA、耗时、日志/取消）与采样阶段的实时预览。
 */
export function GenerationPreview({
  t,
  job,
  sessionState,
  sessionDetail = '',
  ratio,
  onPreviewReady,
  onOpenLogs,
  onCancel,
  cancelling = false,
}) {
  const surfaceRef = React.useRef(null)
  const [playing, setPlaying] = React.useState(true)
  const [failedUrl, setFailedUrl] = React.useState('')
  const [readyUrl, setReadyUrl] = React.useState('')
  const preview = job.status === 'running' ? generationPreviewOf(job.preview) : null
  const showPreview = preview && preview.url !== failedUrl
  const hasReadyPreview = Boolean(showPreview && readyUrl)
  const step = jobStepOf(job)
  const download = jobDownloadOf(job)
  const downloadDetail = download ? formatDownloadDetail(t, download) : ''
  const sampling = (job.stageCode || job.status) === 'running' && !job.cancelRequested
  const progress = step ? step.step / step.steps : 0
  // 标题只保留阶段与张数；采样步数由监视器内的进度条负责。
  const label = jobProgressText(t, {
    ...job,
    progress: job.progress ? { done: job.progress.done, total: job.progress.total } : null,
  }, sessionState)
  const hintText = downloadDetail
    || (job.stageCode === 'waiting-session' && sessionDetail ? sessionDetail : '')
    || t(hasReadyPreview ? 'studio.stage.generationPreview' : 'studio.stage.generationWaiting')

  React.useEffect(() => {
    let inView = true
    const sync = () => setPlaying(inView && !document.hidden)
    document.addEventListener('visibilitychange', sync)
    const observer = typeof IntersectionObserver === 'function' ? new IntersectionObserver(([entry]) => {
      inView = entry.isIntersecting
      sync()
    }) : null
    if (surfaceRef.current) observer?.observe(surfaceRef.current)
    sync()
    return () => {
      document.removeEventListener('visibilitychange', sync)
      observer?.disconnect()
    }
  }, [])

  return (
    <div
      ref={surfaceRef}
      className="ofs-generation"
      data-playing={playing && sampling ? 'true' : 'false'}
      data-preview={hasReadyPreview ? 'true' : 'false'}
      style={{ '--ofs-frame-r': String(ratio), '--ofs-preview-blur': `${Math.round(14 - progress * 8)}px` }}
    >
      <div className="ofs-frame ofs-frame--generation" style={{ '--ofs-frame-r': String(ratio) }} aria-busy="true">
        <span className="ofs-marks" aria-hidden="true"><span /><span /><span /><span /></span>
        <div className="ofs-generation-surface" aria-hidden="true">
          <div className="ofs-generation-wait"><span /><span /><span /></div>
          {showPreview ? (
            <img
              className="ofs-generation-image"
              src={preview.url}
              alt=""
              draggable={false}
              onLoad={(event) => {
                event.currentTarget.dataset.ready = 'true'
                setReadyUrl(preview.url)
                onPreviewReady?.(preview)
              }}
              onError={() => setFailedUrl(preview.url)}
            />
          ) : null}
        </div>
        <VideoWaitingMonitor
          t={t}
          job={job}
          mediaType="image"
          statusText={label}
          hintText={hintText}
          overPreview={hasReadyPreview}
          statusRole="status"
          hintClassName="ofs-generation-hint"
          stepProgressClassName="ofs-generation-steps"
          onOpenLogs={onOpenLogs}
          onCancel={onCancel}
          cancelling={cancelling}
        />
      </div>
    </div>
  )
}

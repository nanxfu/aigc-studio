import React from 'react'

import { generationPreviewOf } from '../../../shared/generation-preview.js'
import { formatText } from '../../logic/format.js'
import { jobProgressText, jobStepOf } from '../../logic/status.js'

/** The active image's paper: a quiet waiting surface until real latent pixels arrive. */
export function GenerationPreview({ t, job, sessionState, ratio, onPreviewReady }) {
  const surfaceRef = React.useRef(null)
  const [playing, setPlaying] = React.useState(true)
  const [failedUrl, setFailedUrl] = React.useState('')
  const [readyUrl, setReadyUrl] = React.useState('')
  const preview = job.status === 'running' ? generationPreviewOf(job.preview) : null
  const showPreview = preview && preview.url !== failedUrl
  const step = jobStepOf(job)
  const sampling = (job.stageCode || job.status) === 'running' && !job.cancelRequested
  const progress = step ? step.step / step.steps : 0
  // The count belongs in the title; sampling steps have their own progress row.
  const label = jobProgressText(t, {
    ...job, progress: job.progress ? { done: job.progress.done, total: job.progress.total } : null,
  }, sessionState)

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
      data-preview={showPreview && readyUrl ? 'true' : 'false'}
      style={{ '--ofs-frame-r': String(ratio), '--ofs-preview-blur': `${Math.round(12 - progress * 9)}px` }}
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
      </div>
      <div className="ofs-generation-caption">
        <p className="ofs-generation-label" role="status">{label}</p>
        <p className="ofs-generation-hint">{t(showPreview && readyUrl ? 'studio.stage.generationPreview' : 'studio.stage.generationWaiting')}</p>
        {sampling && step ? (
          <div className="ofs-generation-steps">
            <progress max={step.steps} value={step.step} aria-label={label} />
            <span>{formatText(t('studio.stage.generationStep'), step)}</span>
          </div>
        ) : <span className="ofs-shimmer" aria-hidden="true" />}
      </div>
    </div>
  )
}

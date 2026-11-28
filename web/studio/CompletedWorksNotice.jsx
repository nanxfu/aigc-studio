import React from 'react'

import { routePath } from '../api.js'
import { formatText } from '../logic/format.js'
import { Icon } from './icons.jsx'

/** Retained queue results are reviewed explicitly; this never changes the current work. */
export function CompletedWorksNotice({ t, compute, actions, library, view = 'studio' }) {
  const selectedJobId = view === 'studio' && library.workspaceMode === 'work' ? library.selected?.item?.jobId : ''
  const entries = (compute.retainedJobs || []).filter(job => job.status === 'done' && job.id !== selectedJobId).flatMap(job =>
    (job.output?.images || []).filter(image => image?.path || image?.url).map(image => ({ job, image })))
  const [dismissed, setDismissed] = React.useState('')
  const signature = `${compute.workspace?.current || ''}:${entries.map(({ job, image }) => `${job.id}:${image.path || image.url}`).join('|')}`
  if (!entries.length || signature === dismissed) return null
  const selected = view === 'studio' && library.workspaceMode === 'work' ? library.selected?.image?.path : ''
  const unseen = entries.filter(({ image }) => !selected || image.path !== selected)
  if (!unseen.length) return null
  return (
    <div className="ofs-completed-notice" role="region" aria-label={t('studio.queue.readyTitle')}>
      <div className="ofs-completed-thumbs">
        {unseen.slice(0, 3).map(({ job, image }, index) => <button key={`${job.id}:${image.path || image.url}`} type="button"
          aria-label={formatText(t('studio.queue.reviewWork'), { index: index + 1 })} onClick={() => actions.reviewJob({ ...job, output: { ...job.output, images: [image, ...(job.output?.images || []).filter(item => item !== image)] } })}>
          {image.mediaType === 'mesh3d' ? (image.previewUrl ? <img src={image.previewUrl} alt="" /> : <Icon name="cube" size={18} />)
            : image.mediaType === 'video' ? <Icon name="film" size={18} />
            : <img src={image.url || `${routePath('file')}?${new URLSearchParams({ path: image.path })}`} alt="" />}
        </button>)}
      </div>
      <button type="button" className="ofs-completed-review" onClick={() => compute.setQueueOpen?.(true)}>
        <Icon name="check" size={13} />{formatText(t('studio.queue.readyCount'), { count: unseen.length })}
      </button>
      <span className="ofs-compare-help" role="status">{formatText(t('studio.queue.readyCount'), { count: unseen.length })}</span>
      <button type="button" className="ofs-icon-btn" aria-label={t('studio.guidance.close')} onClick={() => setDismissed(signature)}><Icon name="close" size={12} /></button>
    </div>
  )
}

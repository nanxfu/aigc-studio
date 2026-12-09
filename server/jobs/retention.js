
import { rm } from 'node:fs/promises'

import { LIMITS, } from '../../shared/contract.js'
import { TERMINAL_STATUS, laneOf, } from './scheduler.js'
import { logText } from '../redact.js'
import { STARTING_SESSION_STATES, sessionStateOf } from './protocol.js'


export function trim(queue) {
  while (queue.jobs.length > LIMITS.queue.maxKept) {
    const depended = new Set(
      queue.jobs
        .filter((job) => !TERMINAL_STATUS.has(job.status) || job.status === 'failed')
        .flatMap((job) => job.dependsOn ?? []),
    )
    const index = queue.jobs.findIndex(job => TERMINAL_STATUS.has(job.status) && !depended.has(job.id)
      && ![...queue.runningByLane.values()].some(active => active.has(job)))
    if (index === -1) return
    queue.jobs.splice(index, 1)
  }
}


export function dropFromPending(queue, job) {
  const index = queue.pending.indexOf(job)
  if (index >= 0) queue.pending.splice(index, 1)
}


export function releaseAutoStartedSession(queue) {
  if (queue.disposed || queue.runningByLane.get('remote-gpu').size || queue.pending.some(job => laneOf(job) === 'remote-gpu')) return
  if (!queue.session || queue.session.startedByJob !== true) return
  if (!STARTING_SESSION_STATES.has(sessionStateOf(queue.session))) return
  if (typeof queue.session.abandonActiveSession !== 'function') return

  queue.log.info('session_abandon_from_cancel reason=job_cancelled')
  let pending
  try {
    pending = Promise.resolve(queue.session.abandonActiveSession('job_cancelled'))
  } catch (error) {
    queue.log.warn(`session_abandon_from_cancel_failed message=${logText(error?.message ?? error)}`)
    return
  }
  const tracked = pending
    .catch((error) => {
      queue.log.warn(`session_abandon_from_cancel_failed message=${logText(error?.message ?? error)}`)
    })
    .finally(() => {
      if (queue.releasingAutoSession === tracked) queue.releasingAutoSession = null
    })
  queue.releasingAutoSession = tracked
}


export async function cleanupArtifacts(queue, job) {
  await rm(queue.artifactDirOf(job), { recursive: true, force: true }).catch(() => {})
}

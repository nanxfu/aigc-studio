/**
 * 本次会话的任务队列跟踪与已完成留存管理（远端任务 + 本机端侧放大任务合并）。
 */

import React from 'react'

import { WORKSHOP } from '../../../shared/contract.js'
import { pendingJobsOf, stateJobs } from '../../logic/jobs.js'
import { queueJobMatchesEntry, queueJobTimestamp, retainedQueueKey } from './useStudioUtils.ts'

export interface UseStudioQueueDeps {
  state: any
  control: any
  imageTool: any
  library: any
  ui: any
}

export function useStudioQueue({ state, control, imageTool, library, ui }: UseStudioQueueDeps) {
  const trackedQueueIdsRef = React.useRef<Set<string>>(new Set())
  const retainedQueueRef = React.useRef<any[]>([])
  const [retainedQueueJobs, setRetainedQueueJobs] = React.useState<any[]>([])

  const localUpscaleAllJobs: any[] = Array.isArray(imageTool.localUpscaleJobs) ? imageTool.localUpscaleJobs : []
  const localUpscalePendingJobs = React.useMemo(
    () => localUpscaleAllJobs.filter((job) => job && (job.status === 'running' || job.status === 'queued')),
    [localUpscaleAllJobs],
  )
  const localUpscaleFinishedJobs = React.useMemo(
    () => localUpscaleAllJobs.filter((job) => job && (job.status === 'done' || job.status === 'failed')),
    [localUpscaleAllJobs],
  )
  const pendingQueueJobs = React.useMemo(
    () => [...localUpscalePendingJobs, ...(Array.isArray(control.pendingJobs) ? control.pendingJobs : [])],
    [localUpscalePendingJobs, control.pendingJobs],
  )
  const combinedRetainedQueueJobs = React.useMemo(
    () => [...localUpscaleFinishedJobs, ...retainedQueueJobs],
    [localUpscaleFinishedJobs, retainedQueueJobs],
  )
  const queueJobs = React.useMemo(
    () => [...pendingQueueJobs, ...combinedRetainedQueueJobs],
    [pendingQueueJobs, combinedRetainedQueueJobs],
  )
  const workshopPendingJobs = React.useMemo(
    () =>
      pendingQueueJobs.filter((job) =>
        ['mesh3d', WORKSHOP.cutout.op, WORKSHOP.pbr.op, WORKSHOP.depth.op, WORKSHOP.relight.op].includes(job?.tool),
      ),
    [pendingQueueJobs],
  )

  const cancelQueueJob = React.useCallback(
    (jobId: unknown) => {
      if (typeof jobId === 'string' && jobId.startsWith('local-upscale-')) {
        return imageTool.cancelLocalUpscale(jobId)
      }
      return typeof control.cancelJob === 'function' ? control.cancelJob(jobId) : false
    },
    [control.cancelJob, imageTool.cancelLocalUpscale],
  )

  // 队列留存：跟踪本次会话出现过的活动任务，并在它们离开活动队列时做终态归档。
  React.useEffect(() => {
    if (!state) return
    const pending: any[] = pendingJobsOf(state)
    const pendingIds = new Set(pending.map((job) => String(job.id)))
    const terminalById = new Map<string, any>()
    for (const job of stateJobs(state)) {
      if (job && job.id !== undefined && job.id !== null) terminalById.set(String(job.id), job)
    }
    const lastJob = state.lastJob && typeof state.lastJob === 'object' ? state.lastJob : null
    if (lastJob && lastJob.id !== undefined && lastJob.id !== null) {
      terminalById.set(String(lastJob.id), lastJob)
    }

    const tracked = trackedQueueIdsRef.current
    for (const id of pendingIds) tracked.add(id)

    const previous = retainedQueueRef.current
    const nextById = new Map<string, any>(previous.map((job) => [String(job.id), job]))
    let changed = false

    for (const id of [...tracked]) {
      if (pendingIds.has(id)) {
        if (nextById.delete(id)) changed = true
        continue
      }
      const job = terminalById.get(id)
      if (!job) continue
      if (job.status === 'done' || job.status === 'failed') {
        const previousJob = nextById.get(id)
        if (!previousJob || retainedQueueKey(previousJob) !== retainedQueueKey(job)) {
          nextById.set(id, job)
          changed = true
        }
      } else if (job.status === 'cancelled') {
        if (nextById.delete(id)) changed = true
        tracked.delete(id)
      }
    }

    if (!changed) return
    const next = [...nextById.values()].sort((a, b) => queueJobTimestamp(b) - queueJobTimestamp(a))
    retainedQueueRef.current = next
    setRetainedQueueJobs(next)
  }, [state])

  const removeQueueJob = React.useCallback(
    (target: any) => {
      const id =
        typeof target === 'string'
          ? target.trim()
          : target && target.id !== undefined && target.id !== null
            ? String(target.id).trim()
            : ''
      if (!id) return false
      if (id.startsWith('local-upscale-')) {
        return typeof imageTool.dismissLocalUpscaleJob === 'function' ? imageTool.dismissLocalUpscaleJob(id) : false
      }
      trackedQueueIdsRef.current.delete(id)
      const previous = retainedQueueRef.current
      const next = previous.filter((job) => String(job.id) !== id)
      if (next.length === previous.length) return false
      retainedQueueRef.current = next
      setRetainedQueueJobs(next)
      return true
    },
    [imageTool.dismissLocalUpscaleJob],
  )

  const trackQueueJob = React.useCallback((target: any) => {
    const id =
      typeof target === 'string'
        ? target.trim()
        : target && target.id !== undefined && target.id !== null
          ? String(target.id).trim()
          : ''
    if (id) trackedQueueIdsRef.current.add(id)
  }, [])

  const clearFinishedQueue = React.useCallback(() => {
    const localCleared =
      typeof imageTool.clearFinishedLocalUpscaleJobs === 'function' ? imageTool.clearFinishedLocalUpscaleJobs() : 0
    const previous = retainedQueueRef.current
    if (previous.length === 0) return localCleared
    for (const job of previous) trackedQueueIdsRef.current.delete(String(job.id))
    retainedQueueRef.current = []
    setRetainedQueueJobs([])
    return previous.length + localCleared
  }, [imageTool.clearFinishedLocalUpscaleJobs])

  const dismissFinishedJobsForEntry = React.useCallback(
    (entry: any) => {
      if (!entry) return 0
      let removed = 0
      for (const job of [...retainedQueueRef.current]) {
        if (!queueJobMatchesEntry(job, entry)) continue
        if (removeQueueJob(job.id)) removed += 1
      }
      return removed
    },
    [removeQueueJob],
  )

  const dismissFinishedJobsForPath = React.useCallback(
    (path: unknown) => {
      const target = typeof path === 'string' ? path.trim() : ''
      if (!target) return 0
      return dismissFinishedJobsForEntry({ image: { path: target }, item: null })
    },
    [dismissFinishedJobsForEntry],
  )

  // 生成完成后若舞台已经自动展示这张产物，视为「已查看」；面板打开期间先不静默移除。
  const retainedQueueSignature = retainedQueueJobs
    .map((job) => `${job.id}:${job.status}:${job.finishedAt || ''}`)
    .join(',')
  const selectedQueueJobId =
    library.selected?.item && typeof library.selected.item.jobId === 'string' ? library.selected.item.jobId : ''
  const selectedQueuePath =
    library.selected?.image && typeof library.selected.image.path === 'string' ? library.selected.image.path : ''

  React.useEffect(() => {
    void retainedQueueSignature
    if (ui.view !== 'studio' || ui.queueOpen) return
    const selected = {
      item: selectedQueueJobId ? { jobId: selectedQueueJobId } : null,
      image: selectedQueuePath ? { path: selectedQueuePath } : null,
    }
    const matched = retainedQueueRef.current.find(
      (job) => job.status === 'done' && queueJobMatchesEntry(job, selected),
    )
    if (matched) removeQueueJob(matched.id)
  }, [ui.view, ui.queueOpen, selectedQueueJobId, selectedQueuePath, retainedQueueSignature, removeQueueJob])

  return {
    pendingQueueJobs,
    combinedRetainedQueueJobs,
    queueJobs,
    workshopPendingJobs,
    cancelQueueJob,
    removeQueueJob,
    trackQueueJob,
    clearFinishedQueue,
    dismissFinishedJobsForEntry,
    dismissFinishedJobsForPath,
  }
}

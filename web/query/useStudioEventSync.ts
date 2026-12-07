import { useQueryClient } from '@tanstack/react-query'
import { useCallback } from 'react'
import { type JobEventPayload, SSE_EVENT_TYPES, type SseEventEnvelope } from '../../shared/types/events.ts'
import { useServerEvents } from '../hooks/useServerEvents.ts'
import { studioQueryKeys } from './keys.ts'
import type { HostStateSnapshot } from './useHostStateQuery.ts'

function patchJobRecord(job: Record<string, any>, payload: JobEventPayload): Record<string, any> {
  const next = { ...job }
  if (typeof payload.status === 'string' && payload.status) next.status = payload.status
  if (typeof payload.stage === 'string' && payload.stage) next.stage = payload.stage
  if (typeof payload.progress === 'number' && Number.isFinite(payload.progress)) {
    next.progress = payload.progress
  }
  if (typeof payload.step === 'number' && Number.isFinite(payload.step)) next.step = payload.step
  if (typeof payload.totalSteps === 'number' && Number.isFinite(payload.totalSteps)) {
    next.totalSteps = payload.totalSteps
  }
  if (payload.error !== undefined) next.error = payload.error
  return next
}

function tryPatchJobInState(
  prev: HostStateSnapshot | undefined,
  payload: JobEventPayload | undefined,
): { matched: boolean; next: HostStateSnapshot | undefined } {
  const jobId = typeof payload?.jobId === 'string' ? payload.jobId.trim() : ''
  if (!jobId || !prev?.state || typeof prev.state !== 'object') {
    return { matched: false, next: prev }
  }
  let matched = false
  const nextState: Record<string, any> = { ...prev.state }

  const patchList = (list: unknown) => {
    if (!Array.isArray(list)) return list
    let listChanged = false
    const updated = list.map((item) => {
      if (item && typeof item === 'object' && item.id === jobId) {
        matched = true
        listChanged = true
        return patchJobRecord(item, payload as JobEventPayload)
      }
      return item
    })
    return listChanged ? updated : list
  }

  if (Array.isArray(nextState.jobs)) nextState.jobs = patchList(nextState.jobs)
  if (Array.isArray(nextState.queue)) nextState.queue = patchList(nextState.queue)
  if (nextState.activeJob && typeof nextState.activeJob === 'object' && nextState.activeJob.id === jobId) {
    matched = true
    nextState.activeJob = patchJobRecord(nextState.activeJob, payload as JobEventPayload)
  }

  if (!matched) return { matched: false, next: prev }
  return { matched: true, next: { ...prev, state: nextState } }
}

/**
 * 全局 SSE → TanStack Query 精准失效与增量合并桥。
 * 高频 `job.progress` 优先原地 patch 缓存，避免每步触发全量 `/api/state` 回源；
 * 未知任务、状态跃迁或断线重连时再触发精准失效对齐。
 */
export function useStudioEventSync({ enabled = true }: { enabled?: boolean } = {}) {
  const queryClient = useQueryClient()

  const handleEvent = useCallback(
    (envelope: SseEventEnvelope) => {
      switch (envelope.type) {
        case SSE_EVENT_TYPES.JOB_PROGRESS: {
          const payload = envelope.payload as JobEventPayload
          const current = queryClient.getQueryData<HostStateSnapshot>(studioQueryKeys.state())
          const patched = tryPatchJobInState(current, payload)
          if (patched.matched && patched.next) {
            queryClient.setQueryData<HostStateSnapshot>(studioQueryKeys.state(), patched.next)
            break
          }
          void queryClient.invalidateQueries({ queryKey: studioQueryKeys.state() })
          break
        }
        case SSE_EVENT_TYPES.JOB_UPDATED:
        case SSE_EVENT_TYPES.JOB_FAILED:
        case SSE_EVENT_TYPES.COMPUTE_STATE:
          void queryClient.invalidateQueries({ queryKey: studioQueryKeys.state() })
          break
        case SSE_EVENT_TYPES.JOB_COMPLETED:
          void queryClient.invalidateQueries({ queryKey: studioQueryKeys.state() })
          void queryClient.invalidateQueries({ queryKey: studioQueryKeys.library() })
          void queryClient.invalidateQueries({ queryKey: studioQueryKeys.history() })
          break
        case SSE_EVENT_TYPES.LIBRARY_CHANGED:
          void queryClient.invalidateQueries({ queryKey: studioQueryKeys.library() })
          void queryClient.invalidateQueries({ queryKey: studioQueryKeys.history() })
          void queryClient.invalidateQueries({ queryKey: studioQueryKeys.lineage() })
          break
        case SSE_EVENT_TYPES.WORKSPACE_SWITCHED:
          void queryClient.invalidateQueries({ queryKey: studioQueryKeys.all() })
          break
        default:
          break
      }
    },
    [queryClient],
  )

  const handleReconnect = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: studioQueryKeys.all() })
  }, [queryClient])

  useServerEvents({
    enabled,
    onEvent: handleEvent,
    onReconnect: handleReconnect,
  })
}

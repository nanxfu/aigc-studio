import { useQueryClient } from '@tanstack/react-query'
import { useCallback } from 'react'
import {
  type JobEventPayload,
  type LocalLoraDownloadEventPayload,
  SSE_EVENT_TYPES,
  type SseEventEnvelope,
} from '../../shared/types/events.ts'
import { applyLocalLoraDownloadEvent } from '../hooks/useLocalLoraDownload.ts'
import { useServerEvents } from '../hooks/useServerEvents.ts'
import { studioQueryKeys } from './keys.ts'
import type { HostJob, HostState } from './useHostStateQuery.ts'

function patchJobRecord(
  job: Record<string, any>,
  payload: JobEventPayload & Record<string, any>,
): {
  next: Record<string, any>
  stageChanged: boolean
} {
  const next = { ...job }
  const prevStage = typeof job.stage === 'string' ? job.stage : ''
  const prevStageCode = typeof job.stageCode === 'string' ? job.stageCode : ''
  const prevStatus = typeof job.status === 'string' ? job.status : ''
  let stageChanged = false

  if (typeof payload.status === 'string' && payload.status) {
    if (payload.status !== prevStatus) stageChanged = true
    next.status = payload.status
  }
  if (typeof payload.stage === 'string' && payload.stage) {
    if (payload.stage !== prevStage) stageChanged = true
    next.stage = payload.stage
  }
  if (typeof payload.stageCode === 'string' && payload.stageCode) {
    if (payload.stageCode !== prevStageCode) stageChanged = true
    next.stageCode = payload.stageCode
  }

  // 严格保持 job.progress 为对象结构 `{ done, total, step, steps }`，绝不用数值覆盖。
  const prevProgress = job.progress && typeof job.progress === 'object' ? { ...job.progress } : {}
  let progressTouched = false
  if (typeof payload.done === 'number' && Number.isFinite(payload.done)) {
    prevProgress.done = payload.done
    progressTouched = true
  }
  if (typeof payload.total === 'number' && Number.isFinite(payload.total) && payload.total > 0) {
    prevProgress.total = payload.total
    progressTouched = true
  }
  if (typeof payload.step === 'number' && Number.isFinite(payload.step)) {
    if (payload.step > 0 || prevProgress.step !== undefined) {
      prevProgress.step = payload.step
      progressTouched = true
    }
  }
  if (
    typeof payload.totalSteps === 'number' &&
    Number.isFinite(payload.totalSteps) &&
    payload.totalSteps > 0
  ) {
    prevProgress.steps = payload.totalSteps
    progressTouched = true
  }
  if (payload.download !== undefined) {
    if (payload.download && typeof payload.download === 'object') {
      prevProgress.download = payload.download
      progressTouched = true
    } else if ('download' in prevProgress) {
      delete prevProgress.download
      progressTouched = true
    }
  }
  if (progressTouched) {
    next.progress = prevProgress
  }

  if (payload.modelPreparation !== undefined) {
    const prevPrepPhase =
      typeof job.modelPreparation?.phase === 'string' ? job.modelPreparation.phase : ''
    const nextPrepPhase =
      payload.modelPreparation && typeof payload.modelPreparation.phase === 'string'
        ? payload.modelPreparation.phase
        : ''
    if (prevPrepPhase !== nextPrepPhase) stageChanged = true
    next.modelPreparation = payload.modelPreparation
  }

  if (payload.preview !== undefined) {
    next.preview = payload.preview
  }
  if (payload.error !== undefined) next.error = payload.error
  return { next, stageChanged }
}

function tryPatchJobInState(
  prev: HostState | undefined,
  payload: (JobEventPayload & Record<string, any>) | undefined,
): { matched: boolean; stageChanged: boolean; next: HostState | undefined } {
  const jobId = typeof payload?.jobId === 'string' ? payload.jobId.trim() : ''
  if (!jobId || !prev || typeof prev !== 'object') {
    return { matched: false, stageChanged: false, next: prev }
  }
  let matched = false
  let stageChanged = false
  const nextState: HostState = { ...prev }

  const patchList = (list: HostJob[]): HostJob[] => {
    let listChanged = false
    const updated = list.map((item) => {
      if (item && typeof item === 'object' && item.id === jobId) {
        matched = true
        listChanged = true
        const patched = patchJobRecord(item, payload as JobEventPayload & Record<string, any>)
        if (patched.stageChanged) stageChanged = true
        return patched.next
      }
      return item
    })
    return listChanged ? (updated as HostJob[]) : list
  }

  if (Array.isArray(nextState.jobs)) nextState.jobs = patchList(nextState.jobs as HostJob[])
  if (Array.isArray(nextState.queue)) nextState.queue = patchList(nextState.queue as HostJob[])
  if (
    nextState.activeJob &&
    typeof nextState.activeJob === 'object' &&
    nextState.activeJob.id === jobId
  ) {
    matched = true
    const patched = patchJobRecord(
      nextState.activeJob,
      payload as JobEventPayload & Record<string, any>,
    )
    if (patched.stageChanged) stageChanged = true
    nextState.activeJob = patched.next as HostJob
  }

  if (!matched) return { matched: false, stageChanged: false, next: prev }
  return { matched: true, stageChanged, next: nextState }
}

/**
 * 全局 SSE → TanStack Query 精准失效与增量合并桥。
 * 同阶段高频步数更新原地 patch `job.progress` 对象，避免每步全量回源；
 * 阶段/状态跃迁、未知任务或断线重连时触发精准失效，确保 `stageCode` / `modelPreparation` 完整对齐。
 */
export function useStudioEventSync({ enabled = true }: { enabled?: boolean } = {}) {
  const queryClient = useQueryClient()

  const handleEvent = useCallback(
    (envelope: SseEventEnvelope) => {
      switch (envelope.type) {
        case SSE_EVENT_TYPES.JOB_PROGRESS: {
          const payload = envelope.payload as JobEventPayload & Record<string, any>
          const current = queryClient.getQueryData<HostState>(studioQueryKeys.state())
          const patched = tryPatchJobInState(current, payload)
          if (patched.matched && patched.next) {
            queryClient.setQueryData<HostState>(studioQueryKeys.state(), patched.next)
            // 阶段或状态发生跃迁时补一次权威快照对齐（如 loading → running / modelPreparation 更新）。
            if (patched.stageChanged) {
              void queryClient.invalidateQueries({ queryKey: studioQueryKeys.state() })
            }
            break
          }
          void queryClient.invalidateQueries({ queryKey: studioQueryKeys.state() })
          break
        }
        case SSE_EVENT_TYPES.JOB_UPDATED:
        case SSE_EVENT_TYPES.JOB_FAILED:
        case SSE_EVENT_TYPES.COMPUTE_STATE:
          void queryClient.invalidateQueries({ queryKey: studioQueryKeys.state() })
          void queryClient.invalidateQueries({ queryKey: studioQueryKeys.mcpStatus() })
          break
        case SSE_EVENT_TYPES.JOB_COMPLETED:
          void queryClient.invalidateQueries({ queryKey: studioQueryKeys.state() })
          void queryClient.invalidateQueries({ queryKey: studioQueryKeys.library() })
          void queryClient.invalidateQueries({ queryKey: studioQueryKeys.history() })
          void queryClient.invalidateQueries({ queryKey: studioQueryKeys.mcpStatus() })
          break
        case SSE_EVENT_TYPES.MCP_ACTIVITY:
          void queryClient.invalidateQueries({ queryKey: studioQueryKeys.mcpStatus() })
          break
        case SSE_EVENT_TYPES.LIBRARY_CHANGED:
          void queryClient.invalidateQueries({ queryKey: studioQueryKeys.library() })
          void queryClient.invalidateQueries({ queryKey: studioQueryKeys.history() })
          void queryClient.invalidateQueries({ queryKey: studioQueryKeys.historyTrees() })
          break
        case SSE_EVENT_TYPES.WORKSPACE_SWITCHED:
          void queryClient.invalidateQueries({ queryKey: studioQueryKeys.all() })
          break
        case SSE_EVENT_TYPES.LOCAL_LORA_DOWNLOAD:
          applyLocalLoraDownloadEvent(
            queryClient,
            envelope.payload as LocalLoraDownloadEventPayload,
          )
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

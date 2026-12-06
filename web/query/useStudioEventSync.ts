import { useQueryClient } from '@tanstack/react-query'
import { useCallback } from 'react'
import { SSE_EVENT_TYPES, type SseEventEnvelope } from '../../shared/types/events.ts'
import { useServerEvents } from '../hooks/useServerEvents.ts'
import { studioQueryKeys } from './keys.ts'

/**
 * 全局 SSE → TanStack Query 精准失效桥。
 * 收到增量事件时只刷新受影响的查询域；断线重连时做一次全域对齐防止漏事件。
 */
export function useStudioEventSync({ enabled = true }: { enabled?: boolean } = {}) {
  const queryClient = useQueryClient()

  const handleEvent = useCallback(
    (envelope: SseEventEnvelope) => {
      switch (envelope.type) {
        case SSE_EVENT_TYPES.JOB_UPDATED:
        case SSE_EVENT_TYPES.JOB_PROGRESS:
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

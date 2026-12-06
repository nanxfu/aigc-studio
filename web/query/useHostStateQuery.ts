import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback } from 'react'
import { fetchState } from '../api/resources.js'
import { studioQueryKeys } from './keys.ts'

export interface HostStateSnapshot {
  state: Record<string, any> | null
  error: { code: string; message: string } | null
}

const EMPTY_SNAPSHOT: HostStateSnapshot = { state: null, error: null }

export interface UseHostStateQueryResult extends HostStateSnapshot {
  refresh: () => Promise<HostStateSnapshot>
  mutate: (
    updater: (prev: Record<string, any> | null) => Record<string, any> | null,
  ) => HostStateSnapshot
}

/**
 * 基于 TanStack Query 的宿主状态读取 Hook（彻底替代旧 useHostState.js 的定时全量轮询）。
 * 数据更新由 `useStudioEventSync()` 监听 `/api/events` SSE 精确失效驱动。
 */
export function useHostStateQuery({ enabled = true }: { enabled?: boolean } = {}): UseHostStateQueryResult {
  const queryClient = useQueryClient()

  const query = useQuery<HostStateSnapshot>({
    queryKey: studioQueryKeys.state(),
    enabled,
    queryFn: async () => {
      const previous = queryClient.getQueryData<HostStateSnapshot>(studioQueryKeys.state())
      const result = await fetchState()
      if (result.ok) {
        if (result.data && typeof result.data === 'object') {
          return { state: result.data as Record<string, any>, error: null }
        }
        return {
          state: previous?.state ?? null,
          error: { code: 'invalid_response', message: 'Invalid state response' },
        }
      }
      return {
        state: previous?.state ?? null,
        error: { code: result.code || 'network', message: result.message || '' },
      }
    },
  })

  const refresh = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: studioQueryKeys.state() })
    return queryClient.getQueryData<HostStateSnapshot>(studioQueryKeys.state()) ?? EMPTY_SNAPSHOT
  }, [queryClient])

  const mutate = useCallback(
    (updater: (prev: Record<string, any> | null) => Record<string, any> | null) => {
      if (typeof updater !== 'function') {
        return queryClient.getQueryData<HostStateSnapshot>(studioQueryKeys.state()) ?? EMPTY_SNAPSHOT
      }
      const next = queryClient.setQueryData<HostStateSnapshot>(studioQueryKeys.state(), (prev) => {
        const base = prev ?? EMPTY_SNAPSHOT
        const nextState = updater(base.state)
        if (nextState === base.state) return base
        return { ...base, state: nextState }
      })
      return next ?? EMPTY_SNAPSHOT
    },
    [queryClient],
  )

  const current = query.data ?? EMPTY_SNAPSHOT
  return {
    state: current.state,
    error: current.error,
    refresh,
    mutate,
  }
}

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback } from 'react'
import { ApiError, unwrapApi } from '../api.ts'
import { fetchState } from '../api/resources.ts'
import { studioQueryKeys } from './keys.ts'

export interface HostSession {
  state?: string
  phase?: string
  provider?: string
  presetId?: string
  modelId?: string
  device?: string
  tunnelProvider?: string
  startedAt?: string | number
  readyAt?: string | number
  idleTimeoutSec?: number
  workshopUsed?: boolean
  startedByWorkshopJob?: boolean
  error?: { code?: string; message?: string } | null
  [key: string]: unknown
}

export interface HostJob {
  id: string
  status?: string
  stage?: string
  stageCode?: string
  finishedAt?: string | number
  output?: { images?: HostImage[] } | null
  progress?: Record<string, unknown>
  error?: { code?: string; message?: string } | null
  [key: string]: unknown
}

export interface HostImage {
  path: string
  url?: string
  width?: number
  height?: number
  mediaType?: string
  [key: string]: unknown
}

/** 宿主 `/api/state` 快照的已知核心结构；其余字段按域自行声明，避免整包 `any`。 */
export interface HostState {
  workspace?: { current?: string; [key: string]: unknown } | null
  session?: HostSession | null
  lastJob?: HostJob | null
  jobs?: HostJob[]
  queue?: HostJob[]
  activeJob?: HostJob | null
  presets?: Array<{ id?: string; mediaType?: string; [key: string]: unknown }>
  defaultPreset?: string
  provider?: string
  configuredProviders?: string[]
  /** 各来源的配置态：只声明界面真正读取的字段，其余按来源自行解释。 */
  colabAuth?: { authorized?: boolean; [key: string]: unknown } | null
  privateWorker?: { endpointUrl?: string; [key: string]: unknown } | null
  localGpu?: { ok?: boolean; configuredPresets?: string[]; [key: string]: unknown } | null
  imageApi?: { apiKeysConfigured?: string[]; [key: string]: unknown } | null
  hfTokenConfigured?: boolean
  [key: string]: unknown
}

export interface HostStateSnapshot {
  state: HostState | null
  error: { code: string; message: string } | null
}

export interface UseHostStateQueryResult extends HostStateSnapshot {
  refresh: () => Promise<HostStateSnapshot>
  mutate: (updater: (prev: HostState | null) => HostState | null) => HostStateSnapshot
}

export interface UseHostStateQueryOptions {
  enabled?: boolean
}

/**
 * 基于 TanStack Query 的宿主状态读取 Hook（彻底替代旧 useHostState.js 的定时全量轮询）。
 * 数据更新由 `useStudioEventSync()` 监听 `/api/events` SSE 精确失效驱动。
 *
 * 失败会以 `ApiError` 抛出，让 TanStack Query 的 retry / isError 生命周期生效；
 * 重新取数失败时 Query 会保留上一次成功的快照，调用方仍能渲染旧状态。
 */
export function useHostStateQuery({
  enabled = true,
}: UseHostStateQueryOptions = {}): UseHostStateQueryResult {
  const queryClient = useQueryClient()

  const query = useQuery<HostState, ApiError>({
    queryKey: studioQueryKeys.state(),
    enabled,
    queryFn: async () => {
      const state = unwrapApi(await fetchState())
      if (!state || typeof state !== 'object' || Array.isArray(state)) {
        throw new ApiError(0, 'invalid_response', 'Invalid state response')
      }
      return state as HostState
    },
    // 首次加载后的失败保留旧快照；SSE 只负责失效，不在客户端伪造成功。
    placeholderData: (previous) => previous,
  })

  const refresh = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: studioQueryKeys.state() })
    const state = queryClient.getQueryData<HostState>(studioQueryKeys.state()) ?? null
    return { state, error: null }
  }, [queryClient])

  const mutate = useCallback(
    (updater: (prev: HostState | null) => HostState | null) => {
      if (typeof updater !== 'function') {
        return {
          state: queryClient.getQueryData<HostState>(studioQueryKeys.state()) ?? null,
          error: null,
        }
      }
      const next = queryClient.setQueryData<HostState | null>(studioQueryKeys.state(), (prev) => {
        const base = prev ?? null
        const nextState = updater(base)
        return nextState === base ? base : nextState
      })
      return { state: next ?? null, error: null }
    },
    [queryClient],
  )

  const error = query.error
    ? { code: query.error.code || 'network', message: query.error.message || '' }
    : null
  return {
    state: query.data ?? null,
    error,
    refresh,
    mutate,
  }
}

/**
 * 按切片订阅宿主状态：只在 `select(state)` 结果变化时触发重渲染。
 */
export function useHostStateSelector<T>(
  select: (state: HostState) => T,
  { enabled = true }: UseHostStateQueryOptions = {},
): T | undefined {
  const query = useQuery<HostState, ApiError, T>({
    queryKey: studioQueryKeys.state(),
    enabled,
    queryFn: async () => {
      const state = unwrapApi(await fetchState())
      if (!state || typeof state !== 'object' || Array.isArray(state)) {
        throw new ApiError(0, 'invalid_response', 'Invalid state response')
      }
      return state as HostState
    },
    placeholderData: (previous) => previous,
    select,
  })
  return query.data
}

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError, unwrapApi } from '../api.ts'
import { fetchUiState, fetchWorkspace, saveUiState, switchWorkspace } from '../api/resources.ts'
import { normalizeWorkspaceView, workspaceViewOf } from '../logic/workspace.js'
import { normalizeUiState } from '../logic/uiState.js'
import { studioQueryKeys } from './keys.ts'

export interface WorkspaceView {
  current: string
  recent: string[]
  switchable: boolean
}

function readWorkspace(payload: unknown): WorkspaceView {
  const view =
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as { workspace?: unknown }).workspace
      : null
  if (!view || typeof view !== 'object' || Array.isArray(view)) {
    throw new ApiError(0, 'invalid_response', 'Invalid workspace response')
  }
  return normalizeWorkspaceView(view)
}

/**
 * 当前工作区（GET /api/workspace）。
 *
 * `/state` 已经带 workspace 时调用方不会开启这个查询；仅旧宿主在启动早期用它兜底一次。
 * 工作区热切换由 SSE `workspace_switched` 或 `useSwitchWorkspaceMutation` 失效整域。
 */
export function useWorkspaceQuery({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery<WorkspaceView, ApiError>({
    queryKey: studioQueryKeys.workspace(),
    enabled,
    queryFn: async () => readWorkspace(unwrapApi(await fetchWorkspace())),
    staleTime: Number.POSITIVE_INFINITY,
  })
}

/**
 * 切换工作区（POST /api/workspace）。
 *
 * 成功后清空除 workspace 以外的全部 `['studio', …]` 缓存：历史、作品库、对话、
 * 标签状态、统计都指向旧工作区，继续留在缓存里就是跨工作区串数据。
 * 仍在挂载中的查询会立即按新工作区重新取数，等价于旧实现的 `refreshHostState()`。
 */
export function useSwitchWorkspaceMutation() {
  const queryClient = useQueryClient()
  return useMutation<WorkspaceView, ApiError, string>({
    scope: { id: 'studio:workspace' },
    mutationFn: async (target: string) => {
      const path = typeof target === 'string' ? target.trim() : ''
      if (!path) throw new ApiError(0, 'invalid_request', 'Empty workspace path')
      const result = await switchWorkspace(path)
      const view = workspaceViewOf(result)
      if (!view) {
        throw new ApiError(
          result.status ?? 0,
          result.ok ? 'invalid_response' : result.code,
          result.ok ? 'Invalid workspace response' : result.message,
        )
      }
      return view as WorkspaceView
    },
    onSuccess: (view) => {
      queryClient.removeQueries({
        queryKey: studioQueryKeys.all(),
        predicate: (query) => query.queryKey[1] !== 'workspace',
      })
      queryClient.setQueryData(studioQueryKeys.workspace(), view)
    },
  })
}

export interface UiStateView {
  advancedOpen: boolean
}

/** 界面态（GET /api/ui-state）：只是体验优化，读失败静默回落到默认值。 */
export function useUiStateQuery({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery<UiStateView, ApiError>({
    queryKey: studioQueryKeys.uiState(),
    enabled,
    queryFn: async () => {
      const result = await fetchUiState()
      // 界面态丢失不影响出图，读失败直接回落默认值而不是抛错让 Query 重试。
      if (!result.ok) return normalizeUiState(null) as unknown as UiStateView
      const data = result.data as { ok?: boolean; uiState?: unknown } | null
      if (!data || data.ok !== true) return normalizeUiState(null) as unknown as UiStateView
      return normalizeUiState(data.uiState) as unknown as UiStateView
    },
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  })
}

/** 界面态保存：fire-and-forget，失败不回滚、不提示。 */
export function useSaveUiStateMutation() {
  const queryClient = useQueryClient()
  return useMutation<void, ApiError, Record<string, unknown>>({
    mutationFn: async (patch) => {
      unwrapApi(await saveUiState(patch))
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: studioQueryKeys.uiState() })
    },
  })
}

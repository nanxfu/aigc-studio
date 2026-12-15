import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError, unwrapApi } from '../api.ts'
import {
  configureMcpClient,
  fetchMcpStatus,
  type McpActivityItem,
  type McpActivityStatus,
  type McpClientConfigStatus,
  type McpClientEntry,
  type McpEnvironmentStatus,
  type McpNodeStatus,
  type McpRecentJob,
  type McpStatusPayload,
} from '../api/mcp.ts'
import { assertBusinessSuccess } from './errors.ts'
import { studioQueryKeys } from './keys.ts'

export type {
  McpActivityItem,
  McpActivityStatus,
  McpClientConfigStatus,
  McpClientEntry,
  McpEnvironmentStatus,
  McpNodeStatus,
  McpRecentJob,
  McpStatusPayload,
}

export function useMcpStatusQuery({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery<McpStatusPayload, ApiError>({
    queryKey: studioQueryKeys.mcpStatus(),
    enabled,
    queryFn: async () => {
      const data = unwrapApi(await fetchMcpStatus(false))
      assertBusinessSuccess(data)
      if (!data || typeof data !== 'object' || !data.environment) {
        throw new ApiError(0, 'invalid_response', 'Invalid MCP status response')
      }
      return data
    },
    staleTime: 10_000,
  })
}

export function useRefreshMcpStatusMutation() {
  const queryClient = useQueryClient()
  return useMutation<McpStatusPayload, ApiError, void>({
    scope: { id: 'studio:mcp-refresh' },
    mutationFn: async () => {
      const data = unwrapApi(await fetchMcpStatus(true))
      assertBusinessSuccess(data)
      return data
    },
    onSuccess: (data) => {
      queryClient.setQueryData(studioQueryKeys.mcpStatus(), data)
    },
  })
}

export function useConfigureMcpClientMutation() {
  const queryClient = useQueryClient()
  return useMutation<McpStatusPayload, ApiError, { clientId: string; action?: 'install' | 'remove' }>({
    scope: { id: 'studio:mcp-install' },
    mutationFn: async ({ clientId, action = 'install' }) => {
      const data = unwrapApi(await configureMcpClient({ clientId, action }))
      assertBusinessSuccess(data)
      return data
    },
    onSuccess: (data) => {
      queryClient.setQueryData(studioQueryKeys.mcpStatus(), data)
    },
  })
}

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { ApiError } from '../api.ts'
import {
  cancelCustomModelDownload,
  deleteCustomModel,
  downloadCustomModel,
  fetchCustomModels,
  inspectCustomModel,
  saveCustomModel,
} from '../api/customModels.ts'
import { assertOk } from './errors.ts'
import { studioQueryKeys } from './keys.ts'

export function useCustomModelsQuery({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery<Record<string, unknown>[], ApiError>({
    queryKey: studioQueryKeys.customModels(),
    enabled,
    queryFn: async () => {
      const result = assertOk(await fetchCustomModels())
      return Array.isArray(result.models) ? (result.models as Record<string, unknown>[]) : []
    },
    refetchInterval: (query) => {
      const rows = Array.isArray(query.state.data) ? query.state.data : []
      return rows.some((row) => row?.download && (row.download as Record<string, unknown>).phase === 'downloading')
        ? 1500
        : false
    },
    staleTime: 30_000,
  })
}

export function useInspectCustomModelMutation() {
  return useMutation({
    mutationFn: async (payload: { url?: string; path?: string }) =>
      assertOk(await inspectCustomModel(payload)),
  })
}

export function useSaveCustomModelMutation() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (card: Record<string, unknown>) =>
      assertOk(await saveCustomModel(card)),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: studioQueryKeys.customModels() }),
        queryClient.invalidateQueries({ queryKey: studioQueryKeys.state() }),
      ])
    },
  })
}

export function useDeleteCustomModelMutation() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (payload: { id: string; deleteFiles?: boolean }) =>
      assertOk(await deleteCustomModel(payload)),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: studioQueryKeys.customModels() }),
        queryClient.invalidateQueries({ queryKey: studioQueryKeys.state() }),
      ])
    },
  })
}

export function useDownloadCustomModelMutation() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (id: string) => assertOk(await downloadCustomModel(id)),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: studioQueryKeys.customModels() })
    },
  })
}

export function useCancelCustomModelDownloadMutation() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (id?: string) => assertOk(await cancelCustomModelDownload(id)),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: studioQueryKeys.customModels() })
    },
  })
}

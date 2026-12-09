import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ApiError, unwrapApi } from '../api.ts'
import { submitGenerate } from '../api/core.ts'
import { saveWorkshopAsset, submitWorkshopOp } from '../api/workshop.ts'
import { studioQueryKeys } from './keys.ts'

export interface SavedWorkshopEntry {
  image?: { path?: string; [key: string]: unknown }
  [key: string]: unknown
}

function assertWorkshop<T extends { ok: boolean; message?: string }>(result: T): T {
  if (!result.ok) {
    throw new ApiError(0, 'workshop_failed', result.message || '')
  }
  return result
}

/**
 * 把工坊产物落成作品（POST /api/workshop/save）。
 *
 * 产物是几十 MB 的 base64，结果只属于这一次保存：不缓存，成功后失效作品库与历史。
 */
export function useSaveWorkshopAssetMutation() {
  const queryClient = useQueryClient()
  return useMutation<SavedWorkshopEntry, ApiError, Record<string, unknown>>({
    scope: { id: 'studio:workshop-save' },
    mutationFn: async (body) => {
      const result = assertWorkshop(await saveWorkshopAsset(body))
      const entry = (result as { entry?: unknown }).entry
      if (!entry || typeof entry !== 'object') {
        throw new ApiError(0, 'invalid_response', 'Workshop save returned no entry')
      }
      return entry as SavedWorkshopEntry
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: studioQueryKeys.library() })
      void queryClient.invalidateQueries({ queryKey: studioQueryKeys.history() })
      void queryClient.invalidateQueries({ queryKey: studioQueryKeys.historyTrees() })
    },
  })
}

export interface WorkshopOpResult {
  jobId: string
}

/** 提交 GPU 工坊算子（POST /api/workshop/op）：返回 jobId，进度由 /state + SSE 推进。 */
export function useSubmitWorkshopOpMutation() {
  return useMutation<WorkshopOpResult, ApiError, Record<string, unknown>>({
    mutationFn: async (body) => {
      const result = assertWorkshop(await submitWorkshopOp(body))
      const jobId = (result as { jobId?: unknown }).jobId
      if (typeof jobId !== 'string' || !jobId) {
        throw new ApiError(0, 'invalid_response', 'Workshop op returned no jobId')
      }
      return { jobId }
    },
  })
}

/** 生成提交（工具 / 3D / 3D 贴图共用）：一次点击一个任务，不走缓存。 */
export function useSubmitGenerateMutation() {
  const queryClient = useQueryClient()
  return useMutation<{ id: string; [key: string]: unknown }, ApiError, Record<string, unknown>>({
    mutationFn: async (body) => {
      const data = unwrapApi(await submitGenerate(body)) as { id?: unknown } | null
      if (!data || typeof data !== 'object' || typeof data.id !== 'string' || !data.id) {
        throw new ApiError(0, 'invalid_response', 'Generate returned no job id')
      }
      return data as { id: string; [key: string]: unknown }
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: studioQueryKeys.state() })
    },
  })
}

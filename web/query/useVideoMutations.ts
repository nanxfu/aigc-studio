import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ApiError, unwrapApi } from '../api.ts'
import { concatVideosRequest } from '../api/core.ts'
import { studioQueryKeys } from './keys.ts'

export interface ConcatShotsInput {
  paths: string[]
  title?: string
  totalDuration?: number | null
}

export interface ConcatShotsResult {
  entry: Record<string, unknown>
  mode: string
}

/** 拼接多段视频（POST /api/video/concat）：生成新作品，成功后让库与历史失效。 */
export function useConcatVideosMutation() {
  const queryClient = useQueryClient()
  return useMutation<ConcatShotsResult, ApiError, ConcatShotsInput>({
    mutationFn: async ({ paths, title, totalDuration }) => {
      const data = unwrapApi(await concatVideosRequest({ paths, title, totalDuration })) as {
        entry?: unknown
        mode?: unknown
      } | null
      const entry = data && typeof data === 'object' ? data.entry : null
      if (!entry || typeof entry !== 'object') {
        throw new ApiError(0, 'invalid_response', 'Concat returned no entry')
      }
      return {
        entry: entry as Record<string, unknown>,
        mode: typeof data?.mode === 'string' ? data.mode : '',
      }
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: studioQueryKeys.library() })
      void queryClient.invalidateQueries({ queryKey: studioQueryKeys.history() })
    },
  })
}

import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ApiError, unwrapApi } from '../api.ts'
import { importImageFile } from '../api/library.ts'
import { studioQueryKeys } from './keys.ts'

export interface ImportedEntry {
  image?: { path?: string; [key: string]: unknown }
  [key: string]: unknown
}

export interface ImportImageInput {
  data: string
  name?: string
  /** `frame_ref`：隐藏参考帧（尾帧续写素材），不进历史 / 胶片条 / 画廊。 */
  purpose?: 'frame_ref'
}

/**
 * 导入一张图片（POST /api/import）。
 *
 * 上传体积可达数十 MB，结果只属于这一次点击：不进缓存，成功后让 library / history 失效。
 * 隐藏参考帧（`frame_ref`）不会出现在历史里，因此那种情况不触发失效。
 */
export function useImportImageMutation() {
  const queryClient = useQueryClient()
  return useMutation<ImportedEntry, ApiError, ImportImageInput>({
    mutationFn: async ({ data, name, purpose }) => {
      const payload = unwrapApi(await importImageFile({ data, name, purpose })) as {
        entry?: unknown
      } | null
      const entry = payload && typeof payload === 'object' ? payload.entry : null
      if (!entry || typeof entry !== 'object') {
        throw new ApiError(0, 'invalid_response', 'Import returned no entry')
      }
      return entry as ImportedEntry
    },
    onSuccess: (_entry, variables) => {
      if (variables.purpose === 'frame_ref') return
      void queryClient.invalidateQueries({ queryKey: studioQueryKeys.library() })
      void queryClient.invalidateQueries({ queryKey: studioQueryKeys.history() })
    },
  })
}

/**
 * 本机端侧超分的落盘入口（POST /api/local-upscale/save）。
 *
 * 引擎计算在浏览器里跑（WebGPU/WASM），这里只负责把结果交给 Host 落成作品；
 * 结果一次性、不缓存，成功后失效作品库与历史。
 */

import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ApiError, unwrapApi } from '../api.ts'
import { saveLocalUpscale } from '../api/library.ts'
import { studioQueryKeys } from './keys.ts'

export interface LocalUpscaleSaveInput {
  blob?: Blob | Uint8Array | null
  data?: string
  sourcePath?: string
  width?: number
  height?: number
  prompt?: string
  model?: string
  ep?: string
  elapsedMs?: number
}

export interface LocalUpscaleSaveResult {
  ok: boolean
  message?: string
  entry?: Record<string, unknown> | null
  [key: string]: unknown
}

export function useSaveLocalUpscaleMutation() {
  const queryClient = useQueryClient()
  return useMutation<LocalUpscaleSaveResult, ApiError, LocalUpscaleSaveInput>({
    scope: { id: 'studio:local-upscale-save' },
    mutationFn: async (input) => {
      const data = unwrapApi(await saveLocalUpscale(input))
      const payload = data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
      return { ok: true, ...payload }
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: studioQueryKeys.library() })
      void queryClient.invalidateQueries({ queryKey: studioQueryKeys.history() })
    },
  })
}

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError, unwrapApi } from '../api.ts'
import { fetchControlNetWeight, prepareControlNetWeight } from '../api/controlNet.ts'
import { studioQueryKeys } from './keys.ts'

export interface ControlNetWeight {
  ready?: boolean
  [key: string]: unknown
}

/**
 * ControlNet Union 权重是否就绪（GET /api/local-gpu/controlnet?presetId=）。
 *
 * 只有本机 GPU + 支持 ControlNet 的预设才开启；换模型即换 key，旧模型的权重状态
 * 不参与渲染，也不需要在组件里维护 `alive` 标记。
 */
export function useControlNetWeightQuery(
  presetId: string,
  { enabled = true }: { enabled?: boolean } = {},
) {
  const id = typeof presetId === 'string' ? presetId.trim() : ''
  return useQuery<ControlNetWeight | null, ApiError>({
    queryKey: studioQueryKeys.controlNet(id),
    enabled: enabled && Boolean(id),
    queryFn: async () => {
      const data = unwrapApi(await fetchControlNetWeight(id)) as { controlNet?: unknown } | null
      const controlNet = data && typeof data === 'object' ? data.controlNet : null
      return controlNet && typeof controlNet === 'object'
        ? (controlNet as ControlNetWeight)
        : null
    },
    staleTime: 5 * 60 * 1000,
  })
}

/** 预下载权重（POST /api/local-gpu/controlnet）：成功后直接把权重状态写回缓存。 */
export function useControlNetWeightMutation() {
  const queryClient = useQueryClient()
  return useMutation<ControlNetWeight, ApiError, string>({
    scope: { id: 'studio:control-net' },
    mutationFn: async (presetId) => {
      const data = unwrapApi(await prepareControlNetWeight(presetId)) as {
        controlNet?: unknown
      } | null
      const controlNet = data && typeof data === 'object' ? data.controlNet : null
      return controlNet && typeof controlNet === 'object'
        ? (controlNet as ControlNetWeight)
        : { ready: true }
    },
    onSuccess: (weight, presetId) => {
      queryClient.setQueryData(studioQueryKeys.controlNet(presetId), weight)
    },
  })
}

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError, unwrapApi } from '../api.ts'
import { controlNetWarmupAction, fetchControlNetWeight, prepareControlNetWeight } from '../api/controlNet.ts'
import { studioQueryKeys } from './keys.ts'

export interface ControlNetWeight {
  ready?: boolean
  controlImg2img?: boolean
  runnable?: boolean
  blockedKey?: string
  [key: string]: unknown
}

/** Model, dimensions and memory readiness for the independent stage editor. */
export function useControlNetEditQuery(presetId: string, edit: { variantId: string; width: number; height: number }, enabled: boolean) {
  return useQuery<ControlNetWeight | null, ApiError>({
    queryKey: studioQueryKeys.controlNetEdit(presetId, edit),
    enabled: enabled && Boolean(presetId),
    queryFn: async () => {
      const data = unwrapApi(await fetchControlNetWeight(presetId, edit)) as { controlNet?: ControlNetWeight } | null
      return data?.controlNet || null
    },
    staleTime: 5000,
    refetchOnWindowFocus: true,
  })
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
      if (controlNet && typeof controlNet === 'object' && 'ok' in controlNet && controlNet.ok === false) {
        const message = 'message' in controlNet && typeof controlNet.message === 'string' ? controlNet.message : 'ControlNet preparation failed'
        throw new ApiError(503, 'local_model_prepare_failed', message)
      }
      return controlNet && typeof controlNet === 'object'
        ? (controlNet as ControlNetWeight)
        : null
    },
    staleTime: 5 * 60 * 1000,
  })
}

export interface AssetWarmupItem {
  id: string
  phase: string
  priority?: string
  downloadedBytes: number
  totalBytes: number
  percent: number | null
  speedBps?: number | null
  etaSec?: number | null
  message?: string
}

export interface AssetWarmupSnapshot {
  enabled: boolean
  paused: boolean
  pausedReason: string
  activeId: string
  diskFreeBytes: number | null
  diskTotalBytes: number | null
  diskMinFreeBytes: number
  diskOk: boolean
  skippedIds: string[]
  items: AssetWarmupItem[]
}

/** 读取后台资产预热队列状态（仅在队列弹层打开时低频轮询）。 */
export function useAssetWarmupQuery({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery<AssetWarmupSnapshot | null, ApiError>({
    queryKey: ['studio', 'asset-warmup'] as const,
    enabled,
    queryFn: async () => {
      const data = unwrapApi(await fetchControlNetWeight('')) as { warmup?: AssetWarmupSnapshot | null } | null
      return data?.warmup ?? null
    },
    staleTime: 1500,
    refetchInterval: enabled ? 2500 : false,
    refetchIntervalInBackground: false,
  })
}

/** 控制后台资产预热（暂停 / 继续 / 跳过 / 取消）。 */
export function useAssetWarmupMutation() {
  const queryClient = useQueryClient()
  return useMutation<
    AssetWarmupSnapshot | null,
    ApiError,
    { action: 'pause-warmup' | 'resume-warmup' | 'skip-warmup' | 'cancel'; id?: string }
  >({
    scope: { id: 'studio:asset-warmup' },
    mutationFn: async ({ action, id }) => {
      const data = unwrapApi(await controlNetWarmupAction(action, id)) as {
        warmup?: AssetWarmupSnapshot | null
      } | null
      return data?.warmup ?? null
    },
    onSuccess: (warmup) => {
      queryClient.setQueryData(['studio', 'asset-warmup'], warmup)
    },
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
      if (controlNet && typeof controlNet === 'object' && 'ok' in controlNet && controlNet.ok === false) {
        const message = 'message' in controlNet && typeof controlNet.message === 'string' ? controlNet.message : 'ControlNet preparation failed'
        throw new ApiError(503, 'local_model_prepare_failed', message)
      }
      return controlNet && typeof controlNet === 'object'
        ? (controlNet as ControlNetWeight)
        : { ready: true }
    },
    onSuccess: (weight, presetId) => {
      queryClient.setQueryData(studioQueryKeys.controlNet(presetId), weight)
      void queryClient.invalidateQueries({ queryKey: studioQueryKeys.controlNet(presetId) })
    },
  })
}

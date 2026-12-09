import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError, unwrapApi } from '../api.ts'
import { previewRuntimePlan, refreshImageModels } from '../api/core.ts'
import { checkUpdate } from '../api/providers.ts'
import { studioQueryKeys } from './keys.ts'

/**
 * 模型目录刷新（POST /api/image-models/refresh）。
 *
 * 命中率 / 可用性是 Host 侧缓存，刷新是一次明确的写操作：结果不缓存，
 * 成功后失效宿主快照（模型卡从 /state.presets 读）。
 */
export function useRefreshImageModelsMutation() {
  const queryClient = useQueryClient()
  return useMutation<{ presets: Record<string, unknown>[] }, ApiError, void>({
    scope: { id: 'studio:image-models' },
    mutationFn: async () => {
      const data = unwrapApi(await refreshImageModels()) as { presets?: unknown } | null
      return {
        presets: Array.isArray(data?.presets) ? (data.presets as Record<string, unknown>[]) : [],
      }
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: studioQueryKeys.state() })
    },
  })
}

/**
 * 手动检查更新（POST /api/update/check）。
 *
 * 只读形态（便携 / 解压 / 开发 / 浏览器）用一次显式检查换 `/state.update`：
 * 成功即失效宿主快照，UI 从同一条状态链读结果。
 */
export function useCheckUpdateMutation() {
  const queryClient = useQueryClient()
  return useMutation<Record<string, unknown> | null, ApiError, void>({
    scope: { id: 'studio:update-check' },
    mutationFn: async () => {
      const data = unwrapApi(await checkUpdate()) as { update?: unknown } | null
      return data && typeof data.update === 'object'
        ? (data.update as Record<string, unknown>)
        : null
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: studioQueryKeys.state() })
    },
  })
}

export interface RuntimePlanInput {
  presetId: string
  provider: string
  operation: string
  width: number
  height: number
  variantId?: string
  /** 会话/设备指纹：只参与缓存 key，不发给 Host。 */
  session?: string
}

/**
 * 运行时执行计划预检（POST /api/runtime-plans/preview）。
 *
 * 结果是 advisory 的尺寸策略：表单在预设 / 精度档 / 会话就绪状态变化时重取一次。
 * 这里用 waitForProvider 之后的 provider 与整体快照一起做 key，缓存命中即复用。
 */
export function useRuntimePlanQuery(
  input: RuntimePlanInput | null,
  { enabled = true }: { enabled?: boolean } = {},
) {
  const key = input
    ? {
        presetId: input.presetId,
        provider: input.provider,
        operation: input.operation,
        width: input.width,
        height: input.height,
        ...(input.session ? { session: input.session } : {}),
        ...(input.variantId ? { variantId: input.variantId } : {}),
      }
    : {}
  return useQuery<Record<string, unknown> | null, ApiError>({
    queryKey: studioQueryKeys.runtimePlan(key),
    enabled: enabled && Boolean(input),
    queryFn: () => loadRuntimePlan(input as RuntimePlanInput),
    // 预检只是 advisory 尺寸策略：失败就回落到模型自身的执行范围，不进错误态、不重试。
    retry: false,
    staleTime: 5 * 60 * 1000,
  })
}

/** 直接调用一次预检（供不支持 hook 的路径使用，例如单测与命令式流程）。 */
export async function loadRuntimePlan(input: RuntimePlanInput): Promise<Record<string, unknown> | null> {
  const data = unwrapApi(
    await previewRuntimePlan({
      presetId: input.presetId,
      provider: input.provider,
      operation: input.operation,
      width: input.width,
      height: input.height,
      ...(input.variantId ? { variantId: input.variantId } : {}),
    }),
  ) as { ok?: unknown; sizePolicy?: unknown } | null
  if (!data || data.ok !== true) return null
  return data.sizePolicy && typeof data.sizePolicy === 'object'
    ? (data.sizePolicy as Record<string, unknown>)
    : null
}

import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ApiError, unwrapApi } from '../api.ts'
import { destroyCloudResource, syncCloudInventory } from '../api/providers.ts'
import { studioQueryKeys } from './keys.ts'

/**
 * 云端资源清单操作：Host 写接口本身不返回新清单，
 * 成功统一失效 `/api/state`，由 SSE / Query 缓存把最新 inventory 送回弹层。
 */
export function useSyncCloudInventoryMutation() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async () => unwrapApi(await syncCloudInventory()),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: studioQueryKeys.state() })
    },
  })
}

export function useDestroyCloudResourceMutation() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: { id?: string; provider?: string; resourceId?: string }) => {
      const result = unwrapApi(
        await destroyCloudResource({ provider: input.provider, resourceId: input.resourceId }),
      )
      // 控制面只确认到「请求已发出」时仍回 HTTP 200，业务失败在 body 里。
      if (result && typeof result === 'object' && (result as { ok?: unknown }).ok === false) {
        const message = (result as { error?: string | null }).error || '销毁未确认'
        throw new ApiError(200, 'cloud_destroy_unconfirmed', message)
      }
      return result
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: studioQueryKeys.state() })
    },
  })
}

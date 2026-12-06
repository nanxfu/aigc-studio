import { QueryClient } from '@tanstack/react-query'

export function createStudioQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        // 状态更新完全由 GET /api/events（SSE）驱动失效，关闭隐式定时/聚焦轮询。
        staleTime: Number.POSITIVE_INFINITY,
        gcTime: 10 * 60 * 1000,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        retry: 1,
      },
    },
  })
}

export const studioQueryClient = createStudioQueryClient()

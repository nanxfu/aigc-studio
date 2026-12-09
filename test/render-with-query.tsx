/**
 * 组件测试的 Query 外壳。
 *
 * 每个用例新建独立 `QueryClient` 并关闭 retry：
 *  - 独立 client 避免用例之间串缓存（同一 key 的上一条断言数据会污染下一条）；
 *  - `retry: false` 让「预期失败」的用例立即拿到 error，而不是等重试退避。
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, type RenderOptions, type RenderResult } from '@testing-library/react'
import type { ReactElement, ReactNode } from 'react'

export function createTestQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 0, gcTime: 0, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  })
}

export function queryWrapper(client: QueryClient = createTestQueryClient()) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
}

export interface RenderWithQueryResult extends RenderResult {
  client: QueryClient
}

export function renderWithQuery(
  ui: ReactElement,
  { client = createTestQueryClient(), ...options }: RenderOptions & { client?: QueryClient } = {},
): RenderWithQueryResult {
  const result = render(ui, { wrapper: queryWrapper(client), ...options })
  return { ...result, client }
}

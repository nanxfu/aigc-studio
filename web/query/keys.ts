/**
 * TanStack Query 统一缓存键工厂。
 * 所有服务端资源（state / library / history / lineage / chat / models / stats / logs / workspace）
 * 均挂在 ['studio', ...] 命名空间下，便于 SSE 按域精确失效或工作区切换时整域清空。
 */
export const studioQueryKeys = {
  all: () => ['studio'] as const,
  state: () => ['studio', 'state'] as const,
  library: () => ['studio', 'library'] as const,
  history: (limit?: number, offset?: number) =>
    limit === undefined && offset === undefined
      ? (['studio', 'history'] as const)
      : (['studio', 'history', limit, offset] as const),
  lineage: (root?: string) =>
    root === undefined ? (['studio', 'lineage'] as const) : (['studio', 'lineage', root] as const),
  chat: () => ['studio', 'chat'] as const,
  models: () => ['studio', 'models'] as const,
  stats: (params?: Record<string, unknown>) =>
    params === undefined ? (['studio', 'stats'] as const) : (['studio', 'stats', params] as const),
  logs: () => ['studio', 'logs'] as const,
  workspace: () => ['studio', 'workspace'] as const,
} as const

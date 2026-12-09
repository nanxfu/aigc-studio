/**
 * TanStack Query 统一缓存键工厂。
 * 所有服务端资源（state / library / history / history-tree / chat / models / stats / logs / workspace）
 * 均挂在 ['studio', ...] 命名空间下，便于 SSE 按域精确失效或工作区切换时整域清空。
 */
export const studioQueryKeys = {
  all: () => ['studio'] as const,
  state: () => ['studio', 'state'] as const,
  library: () => ['studio', 'library'] as const,
  // 分页参数属于 useInfiniteQuery 的 pageParam，不进 key；否则每页都会生成独立缓存。
  history: () => ['studio', 'history'] as const,
  // 版本树按根请求 `history/tree?root=`；没有独立的 lineage 接口。
  historyTree: (root: string) => ['studio', 'history-tree', root] as const,
  historyTrees: () => ['studio', 'history-tree'] as const,
  chat: () => ['studio', 'chat'] as const,
  models: () => ['studio', 'models'] as const,
  localLoraDownloads: () => ['studio', 'local-lora-downloads'] as const,
  stats: (params?: Record<string, unknown>) =>
    params === undefined ? (['studio', 'stats'] as const) : (['studio', 'stats', params] as const),
  logs: () => ['studio', 'logs'] as const,
  workspace: () => ['studio', 'workspace'] as const,
} as const

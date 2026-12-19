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
  customModels: () => ['studio', 'custom-models'] as const,
  loraCards: () => ['studio', 'lora-cards'] as const,
  loraRecipes: () => ['studio', 'lora-recipes'] as const,
  localLoraDownloads: () => ['studio', 'local-lora-downloads'] as const,
  localGpuSetup: () => ['studio', 'local-gpu-setup'] as const,
  localModels: () => ['studio', 'local-models'] as const,
  localGpuConfig: () => ['studio', 'local-gpu-config'] as const,
  localHardware: () => ['studio', 'local-hardware'] as const,
  stats: (params?: Record<string, unknown>) =>
    params === undefined ? (['studio', 'stats'] as const) : (['studio', 'stats', params] as const),
  logs: () => ['studio', 'logs'] as const,
  workspace: () => ['studio', 'workspace'] as const,
  uiState: () => ['studio', 'ui-state'] as const,
  // 工作区级只读域：设置、语义标签状态、性能账本。
  settings: () => ['studio', 'settings'] as const,
  appSettings: () => ['studio', 'app-settings'] as const,
  tagStatus: () => ['studio', 'tag-status'] as const,
  traces: () => ['studio', 'traces'] as const,
  tracesSummary: (params: Record<string, unknown>) => ['studio', 'traces', 'summary', params] as const,
  tracesRuns: (params: Record<string, unknown>) => ['studio', 'traces', 'runs', params] as const,
  mcpStatus: () => ['studio', 'mcp-status'] as const,
  // 运行时预检按模型 + 来源 + 精度档缓存：同一组参数在表单反复重排时复用。
  runtimePlan: (params: Record<string, unknown>) => ['studio', 'runtime-plan', params] as const,
  // 灵感墙按「媒体类型 + 排序 + 周期」分桶；游标属于 pageParam，不进 key。
  inspirations: (params: Record<string, unknown>) => ['studio', 'inspirations', params] as const,
  inspirationTags: (params: Record<string, unknown>) => ['studio', 'inspirationTags', params] as const,
  inspirationBookmarks: () => ['studio', 'inspirationBookmarks'] as const,
  inspirationResource: (params: { versionId: string; rating: string }) => ['studio', 'inspirationResource', params] as const,
  // 左栏姿势库与 ControlNet 权重：按 presetId 缓存，切模型才回源。
  poses: (sfw: boolean) => ['studio', 'poses', sfw ? 'sfw' : 'all'] as const,
  controlNet: (presetId: string) => ['studio', 'control-net', presetId] as const,
  controlNetEdit: (presetId: string, edit: { variantId: string; width: number; height: number }) =>
    ['studio', 'control-net', presetId, edit] as const,
  // 报价类预检：参数（预算 / 区域 / 偏好）进 key，同一组参数在弹层反复刷新时复用缓存，
  // 显式刷新由 mutation 的 invalidate 驱动，不再靠组件自己维护 alive / 定时器。
  vastQuote: (params: Record<string, unknown>) => ['studio', 'vast-quote', params] as const,
  saladQuote: (params: Record<string, unknown>) => ['studio', 'salad-quote', params] as const,
  // 登录会话按来源 + 代号缓存：reset 换代号即开新槽位，旧轮询写不回来。
  login: (provider: 'kaggle' | 'colab', nonce: number) =>
    ['studio', 'login', provider, nonce] as const,
} as const

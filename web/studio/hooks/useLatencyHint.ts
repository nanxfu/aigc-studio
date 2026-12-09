import { useTracesSummaryQuery } from '../../query/useStatsQueries.ts'
import { typicalDurationOf } from '../../logic/stats.js'

export interface LatencyHint {
  p50Ms: number
  p95Ms: number | null
  runs: number
}

/**
 * 懒加载当前算力的本机历史性能汇总（5 分钟内存缓存），
 * 仅在流水线真正活跃显示时查询一次，为冷启动与生成提供真实 p50/p95 参考。
 */
export function useLatencyHint({
  provider = '',
  presetId = '',
  cold = false,
  enabled = false,
}: {
  provider?: string
  presetId?: string
  cold?: boolean
  enabled?: boolean
}): LatencyHint | null {
  // 账本汇总由 Query 缓存（30s staleTime）统一持有；查询失败静默降级为 null，不影响主流程。
  const summary = useTracesSummaryQuery(
    { range: '30d', ...(provider ? { provider } : {}) },
    { enabled: enabled && Boolean(provider) },
  )
  return typicalDurationOf(summary.data ?? null, { provider, presetId, cold })
}

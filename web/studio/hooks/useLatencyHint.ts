import React from 'react'

import { fetchTracesSummary } from '../../api/providers.ts'
import { typicalDurationOf } from '../../logic/stats.js'

const CACHE_TTL_MS = 5 * 60 * 1000
const summaryCache = new Map<string, { summary: Record<string, any> | null; at: number }>()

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
  const [summary, setSummary] = React.useState<Record<string, any> | null>(() => {
    if (!provider) return null
    const cached = summaryCache.get(provider)
    return cached && Date.now() - cached.at < CACHE_TTL_MS ? cached.summary : null
  })

  React.useEffect(() => {
    if (!enabled || !provider) return undefined
    const cached = summaryCache.get(provider)
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
      setSummary(cached.summary)
      return undefined
    }
    let alive = true
    Promise.resolve(fetchTracesSummary({ range: '30d', provider }))
      .then((res: any) => {
        if (!alive) return
        const data = res && res.ok && res.data && typeof res.data === 'object' ? res.data : null
        summaryCache.set(provider, { summary: data, at: Date.now() })
        setSummary(data)
      })
      .catch(() => {
        // 历史账本查询失败静默降级，不影响主流程。
      })
    return () => {
      alive = false
    }
  }, [enabled, provider])

  return React.useMemo(
    () => typicalDurationOf(summary, { provider, presetId, cold }),
    [summary, provider, presetId, cold],
  )
}

export function clearLatencyHintCache() {
  summaryCache.clear()
}

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError, unwrapApi } from '../api.ts'
import {
  clearTraces,
  fetchTracesExport,
  fetchTracesRuns,
  fetchTracesSummary,
} from '../api/resources.ts'
import { studioQueryKeys } from './keys.ts'

export interface TracesSummaryParams {
  range: string
  provider?: string
  presetId?: string
}

export interface TracesRunsParams {
  range: string
  type: string
  provider?: string
  presetId?: string
  status?: string
  limit: number
  offset: number
}

function compact(params: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === '') continue
    out[key] = value
  }
  return out
}

/**
 * 本机性能账本汇总（GET /api/traces/summary）。
 *
 * 账本跨工作区、只在设置页签可见时读取，因此不做工作区级失效；
 * 清空统计后由 `useClearTracesMutation` 失效整个 `traces` 域。
 */
export function useTracesSummaryQuery(
  params: TracesSummaryParams,
  { enabled = true }: { enabled?: boolean } = {},
) {
  const key = compact(params as unknown as Record<string, unknown>)
  return useQuery<Record<string, unknown>, ApiError>({
    queryKey: studioQueryKeys.tracesSummary(key),
    enabled,
    queryFn: async () => {
      const data = unwrapApi(await fetchTracesSummary(params)) as { summary?: unknown } | null
      const summary = data && typeof data === 'object' ? data.summary : null
      if (!summary || typeof summary !== 'object' || Array.isArray(summary)) {
        throw new ApiError(0, 'invalid_response', 'Invalid traces summary response')
      }
      return summary as Record<string, unknown>
    },
    staleTime: 30_000,
  })
}

export interface TracesRunsPage {
  items: Record<string, unknown>[]
  total: number
  hasMore: boolean
}

/** 明细分页（GET /api/traces/runs）：offset / limit 属于参数，因此进 key。 */
export function useTracesRunsQuery(
  params: TracesRunsParams,
  { enabled = true }: { enabled?: boolean } = {},
) {
  const key = compact(params as unknown as Record<string, unknown>)
  return useQuery<TracesRunsPage, ApiError>({
    queryKey: studioQueryKeys.tracesRuns(key),
    enabled,
    queryFn: async () => {
      const data = unwrapApi(await fetchTracesRuns(params)) as {
        items?: unknown
        total?: unknown
        hasMore?: unknown
      } | null
      return {
        items: Array.isArray(data?.items) ? (data.items as Record<string, unknown>[]) : [],
        total: Number(data?.total) || 0,
        hasMore: data?.hasMore === true,
      }
    },
    placeholderData: (previous) => previous,
  })
}

export interface TracesExportResult {
  blob: Blob
  filename: string
}

/** 导出（GET /api/traces/export）：二进制下载，走 mutation 而不进缓存。 */
export function useExportTracesMutation() {
  return useMutation<TracesExportResult, ApiError, { format: string; range: string; provider?: string }>({
    mutationFn: async ({ format, range, provider }) => {
      const result = await fetchTracesExport({ format, range, provider })
      if (!result.ok) throw new ApiError(result.status, result.code, result.message)
      const payload = result as { blob?: Blob; filename?: string }
      if (!payload.blob) throw new ApiError(result.status, 'invalid_response', 'Empty export payload')
      return { blob: payload.blob, filename: payload.filename || `aigc-studio-traces.${format}` }
    },
  })
}

/** 清空本地统计（DELETE /api/traces）：成功后整个 traces 域（含 summary 与 runs）作废。 */
export function useClearTracesMutation() {
  const queryClient = useQueryClient()
  return useMutation<void, ApiError, void>({
    scope: { id: 'studio:traces' },
    mutationFn: async () => {
      unwrapApi(await clearTraces())
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: studioQueryKeys.traces() })
    },
  })
}

/** 设置页之外需要主动刷新账本时使用（如生成完成后刷新延迟提示）。 */
export function useInvalidateTracesMutation() {
  const queryClient = useQueryClient()
  return useMutation<void, ApiError, void>({
    mutationFn: async () => {
      await queryClient.invalidateQueries({ queryKey: studioQueryKeys.traces() })
    },
  })
}

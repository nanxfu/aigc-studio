import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError, type ApiResult } from '../api.ts'
import { previewSaladGpus, previewVastHosts } from '../api/providers.ts'
import { studioQueryKeys } from './keys.ts'

/**
 * Vast / Salad 开机前的实时报价。
 *
 * 报价是一次读请求：同一组参数重复打开弹层直接命中缓存，显式刷新由
 * `useRefreshQuote()` 失效该 key。组件不再自己维护 requestSeq / alive 标志，
 * 迟到的响应由 Query 自带取消语义丢弃。
 */
export interface VastQuoteParams {
  [key: string]: unknown
  presetId: string
  variantId?: string
  quantTier?: string
  preference: string
  maxHourlyBudget: number
  sessionMode: string
  preferredMachineId?: string
  topK?: number
}

export interface SaladQuoteParams {
  [key: string]: unknown
  presetId: string
  variantId?: string
  tier: string
  countryCodes: string[]
  durationSec?: number
  resolution?: string
  count?: number
}

function hasIdentity(params: { presetId?: string }): boolean {
  return typeof params.presetId === 'string' && params.presetId.trim() !== ''
}

/**
 * 报价接口在 `{ ok: false }` 时仍携带可用的 `preview`（空库存原因、建议预算、
 * 配额读数）。直接用 `unwrapApi` 会把这些提示一起丢掉，所以这里只在
 * 「连 preview 都没有」时才抛错。
 */
function unwrapQuote<T>(
  result: ApiResult<{ ok?: boolean; preview?: T }>,
): { preview: T | null } {
  const preview = result.ok ? (result.data?.preview ?? null) : null
  if (preview) return { preview }
  if (result.ok) return { preview: null }
  throw new ApiError(result.status, result.code, result.message)
}

export function useVastQuote(params: VastQuoteParams, { enabled = true }: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: studioQueryKeys.vastQuote(params),
    enabled: enabled && hasIdentity(params),
    queryFn: async () => unwrapQuote(await previewVastHosts(params)),
  })
}

export function useSaladQuote(params: SaladQuoteParams, { enabled = true }: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: studioQueryKeys.saladQuote(params),
    enabled: enabled && hasIdentity(params),
    queryFn: async () => unwrapQuote(await previewSaladGpus(params)),
  })
}

/** 显式刷新：失效该参数对应的报价 key，由 useQuery 重新取数。 */
export function useRefreshVastQuote() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (params: VastQuoteParams) => {
      await queryClient.invalidateQueries({ queryKey: studioQueryKeys.vastQuote(params) })
    },
  })
}

export function useRefreshSaladQuote() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (params: SaladQuoteParams) => {
      await queryClient.invalidateQueries({ queryKey: studioQueryKeys.saladQuote(params) })
    },
  })
}

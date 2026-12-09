import { type InfiniteData, useInfiniteQuery } from '@tanstack/react-query'
import { ApiError, unwrapApi } from '../api.ts'
import { fetchInspirations } from '../api/core.ts'
import { studioQueryKeys } from './keys.ts'

export interface InspirationItem {
  id: string
  [key: string]: unknown
}

export interface InspirationPage {
  items: InspirationItem[]
  nextCursor: string | null
  cachedAt: number
  /** Host 返回的是磁盘缓存快照（上游刷新未完成 / 失败时仍然可用）。 */
  fromCache: boolean
}

export interface InspirationFeedParams {
  type: 'image' | 'video'
  sort: string
  period: string
}

const PAGE_LIMIT = 24

function readPage(payload: unknown, cachedAt: number, fromCache: boolean): InspirationPage {
  const data = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
  const items = Array.isArray(data.items)
    ? (data.items.filter((item) => item && typeof item === 'object') as InspirationItem[])
    : []
  return {
    items,
    nextCursor: typeof data.nextCursor === 'string' && data.nextCursor ? data.nextCursor : null,
    cachedAt,
    fromCache,
  }
}

/**
 * 灵感墙分页流（GET /api/inspirations）。
 *
 * 游标放在 `pageParam`，不进 key——否则每翻一页都会多出一个互不复用的缓存桶。
 * Host 先回磁盘缓存（`stale: true`）时，这里在同一次 queryFn 内补一次上游刷新；
 * 刷新失败就保住缓存页，离线浏览与旧实现一致。
 */
export function useInspirationsInfiniteQuery(
  params: InspirationFeedParams,
  {
    enabled = true,
    forceRefreshRef,
  }: { enabled?: boolean; forceRefreshRef?: { current: boolean } } = {},
) {
  const key = studioQueryKeys.inspirations({
    type: params.type,
    sort: params.sort,
    period: params.period,
  })
  return useInfiniteQuery<
    InspirationPage,
    ApiError,
    InfiniteData<InspirationPage>,
    ReturnType<typeof studioQueryKeys.inspirations>,
    { cursor: string }
  >({
    queryKey: key,
    enabled,
    initialPageParam: { cursor: '' },
    staleTime: 5 * 60 * 1000,
    queryFn: async ({ pageParam, signal }) => {
      const force = forceRefreshRef?.current === true
      if (forceRefreshRef) forceRefreshRef.current = false
      const result = await fetchInspirations({
        type: params.type,
        sort: params.sort,
        period: params.period,
        cursor: pageParam.cursor || undefined,
        limit: PAGE_LIMIT,
        refresh: force || undefined,
        signal,
      })
      const data = unwrapApi(result)
      const cachedAt = Number((data as { cachedAt?: unknown } | null)?.cachedAt) || Date.now()
      const stale = (data as { stale?: unknown } | null)?.stale === true
      const page = readPage(data, cachedAt, stale)

      if (stale && !force) {
        // 缓存先行：上游刷新在同一 queryFn 内完成，失败则保留缓存页。
        try {
          const refreshed = await fetchInspirations({
            type: params.type,
            sort: params.sort,
            period: params.period,
            cursor: pageParam.cursor || undefined,
            limit: PAGE_LIMIT,
            refresh: true,
            signal,
          })
          if (refreshed.ok && refreshed.data) {
            return readPage(refreshed.data, Date.now(), false)
          }
        } catch {
          // 上游不可达时缓存页就是最终结果。
        }
      }
      return page
    },
    getNextPageParam: (lastPage) => (lastPage.nextCursor ? { cursor: lastPage.nextCursor } : undefined),
  })
}

/** 跨页按 id 去重：宿主在翻页边界偶尔会重复回同一条。 */
export function flattenInspirations(data: InfiniteData<InspirationPage> | undefined): InspirationItem[] {
  if (!data) return []
  const seen = new Set<string>()
  const out: InspirationItem[] = []
  for (const page of data.pages) {
    for (const item of page.items) {
      if (!item || !item.id || seen.has(item.id)) continue
      seen.add(item.id)
      out.push(item)
    }
  }
  return out
}

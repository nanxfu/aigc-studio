import {
  type InfiniteData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { ApiError, unwrapApi } from '../api.ts'
import {
  deleteInspirationBookmark,
  fetchInspirationBookmarks,
  fetchInspirationResource,
  fetchInspirations,
  fetchInspirationTagSuggestions,
  saveInspirationBookmark,
} from '../api/core.ts'
import { invalidateInspirationBookmarkThumb } from '../logic/inspirationBookmarkThumb.ts'
import { studioQueryKeys } from './keys.ts'

export interface InspirationItem {
  id: string
  mediaType?: 'image' | 'video'
  rating?: 'sfw' | 'nsfw'
  thumbUrl?: string
  previewUrl?: string
  posterUrl?: string
  videoUrl?: string
  originalUrl?: string
  hasLocalThumb?: boolean
  bookmarkedAt?: number
  periodScope?: 'period' | 'alltime'
  [key: string]: unknown
}

export interface InspirationBookmarkCounts {
  total: number
  image: { sfw: number; nsfw: number; total: number }
  video: { sfw: number; nsfw: number; total: number }
}

export interface InspirationBookmarksData {
  items: InspirationItem[]
  counts: InspirationBookmarkCounts
}

export interface InspirationPage {
  items: InspirationItem[]
  nextCursor: string | null
  cachedAt: number
  /** Host 返回的是磁盘缓存快照（上游刷新未完成 / 失败时仍然可用）。 */
  fromCache: boolean
  periodFallbackUsed?: boolean
}

export interface InspirationFeedParams {
  type: 'image' | 'video'
  rating?: 'sfw' | 'nsfw'
  sort: string
  period: string
  include?: string
  exclude?: string
  includeMode?: 'and' | 'or'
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
    periodFallbackUsed: data.periodFallbackUsed === true,
  }
}

function emptyCounts(): InspirationBookmarkCounts {
  return {
    total: 0,
    image: { sfw: 0, nsfw: 0, total: 0 },
    video: { sfw: 0, nsfw: 0, total: 0 },
  }
}

function computeClientCounts(items: InspirationItem[]): InspirationBookmarkCounts {
  const counts = emptyCounts()
  counts.total = items.length
  for (const item of items) {
    const bucket = item.mediaType === 'video' ? counts.video : counts.image
    if (item.rating === 'nsfw') bucket.nsfw += 1
    else bucket.sfw += 1
    bucket.total += 1
  }
  return counts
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
  const rating = params.rating === 'nsfw' ? 'nsfw' : 'sfw'
  const include = typeof params.include === 'string' ? params.include.trim() : ''
  const exclude = typeof params.exclude === 'string' ? params.exclude.trim() : ''
  const includeMode = params.includeMode === 'or' ? 'or' : 'and'
  const includeKey = include ? include.split(/[,，\n]+/).map((s) => s.trim().toLowerCase()).filter(Boolean).sort().join(',') : ''
  const excludeKey = exclude ? exclude.split(/[,，\n]+/).map((s) => s.trim().toLowerCase()).filter(Boolean).sort().join(',') : ''
  const key = studioQueryKeys.inspirations({
    type: params.type,
    rating,
    sort: params.sort,
    period: params.period,
    include: includeKey,
    exclude: excludeKey,
    includeMode,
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
        rating,
        sort: params.sort,
        period: params.period,
        cursor: pageParam.cursor || undefined,
        limit: PAGE_LIMIT,
        include: include || undefined,
        exclude: exclude || undefined,
        includeMode: include ? includeMode : undefined,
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
            rating,
            sort: params.sort,
            period: params.period,
            cursor: pageParam.cursor || undefined,
            limit: PAGE_LIMIT,
            include: include || undefined,
            exclude: exclude || undefined,
            includeMode: include ? includeMode : undefined,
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

export function useInspirationTagSuggestionsQuery({
  q,
  rating = 'sfw',
  enabled = true,
}: {
  q: string
  rating?: 'sfw' | 'nsfw'
  enabled?: boolean
}) {
  const trimmed = q.trim().toLowerCase()
  const normalizedRating = rating === 'nsfw' ? 'nsfw' : 'sfw'
  return useQuery<string[], ApiError>({
    queryKey: studioQueryKeys.inspirationTags({ q: trimmed, rating: normalizedRating }),
    enabled: enabled && trimmed.length >= 1,
    staleTime: 5 * 60 * 1000,
    queryFn: async ({ signal }) => {
      const result = await fetchInspirationTagSuggestions({
        q: trimmed,
        rating: normalizedRating,
        limit: 10,
        signal,
      })
      const data = unwrapApi(result) as { tags?: unknown } | null
      return Array.isArray(data?.tags)
        ? data.tags.filter((tag): tag is string => typeof tag === 'string' && tag.length > 0)
        : []
    },
  })
}

/** 全局灵感收藏列表：一次拉取全量快照，前端按媒体类型 / 分级 / 关键词即时过滤。 */
export function useInspirationBookmarksQuery({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery<InspirationBookmarksData, ApiError>({
    queryKey: studioQueryKeys.inspirationBookmarks(),
    enabled,
    staleTime: 60 * 1000,
    queryFn: async ({ signal }) => {
      const result = await fetchInspirationBookmarks({ signal })
      const data = unwrapApi(result) as { items?: unknown; counts?: unknown } | null
      const items = Array.isArray(data?.items)
        ? (data.items.filter((item) => item && typeof item === 'object') as InspirationItem[])
        : []
      const counts = data?.counts && typeof data.counts === 'object'
        ? (data.counts as InspirationBookmarkCounts)
        : computeClientCounts(items)
      return { items, counts }
    },
  })
}

export function useToggleInspirationBookmarkMutation() {
  const queryClient = useQueryClient()
  const key = studioQueryKeys.inspirationBookmarks()
  return useMutation<
    unknown,
    ApiError,
    { item: InspirationItem; bookmarked: boolean },
    { previous: InspirationBookmarksData | undefined }
  >({
    scope: { id: 'inspiration-bookmark' },
    mutationFn: async ({ item, bookmarked }) => {
      if (bookmarked) {
        const res = await deleteInspirationBookmark(item.id)
        const data = unwrapApi(res)
        invalidateInspirationBookmarkThumb(item.id)
        return data
      }
      const res = await saveInspirationBookmark(item)
      return unwrapApi(res)
    },
    onMutate: async ({ item, bookmarked }) => {
      await queryClient.cancelQueries({ queryKey: key })
      const previous = queryClient.getQueryData<InspirationBookmarksData>(key)
      const currentItems = previous?.items ?? []
      const nextItems = bookmarked
        ? currentItems.filter((entry) => entry.id !== item.id)
        : [{ ...item, bookmarkedAt: Date.now() }, ...currentItems.filter((entry) => entry.id !== item.id)]
      queryClient.setQueryData<InspirationBookmarksData>(key, {
        items: nextItems,
        counts: computeClientCounts(nextItems),
      })
      return { previous }
    },
    onError: (_err, _vars, context) => {
      if (context?.previous) {
        queryClient.setQueryData(key, context.previous)
      }
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: key })
    },
  })
}

export interface InspirationResourceImage {
  thumbUrl: string
  previewUrl: string
  width: number
  height: number
  sampler?: string
  cfgScale?: number | null
  steps?: number | null
}

export interface InspirationResourceDetail {
  modelVersionId: string
  modelId: string
  modelName: string
  versionName: string
  type: string
  baseModel: string
  posterUrl: string
  gallery: InspirationResourceImage[]
  trainedWords: string[]
  description: string
  author: string
  publishedAt: string
  stats: {
    downloads: number | null
    favorites: number | null
    thumbsUp: number | null
    rating: number | null
  }
  pageUrl: string
}

/**
 * 懒加载 Civitai 资源（LoRA / Checkpoint）详情（海报、示例图画廊、触发词、简介、统计）。
 * 仅在详情弹窗打开后按 versionId 触发，24h 内存缓存避免重复请求。
 */
export function useInspirationResourceQuery({
  versionId,
  rating = 'sfw',
  enabled = true,
}: {
  versionId: string
  rating?: 'sfw' | 'nsfw'
  enabled?: boolean
}) {
  const normalizedId = String(versionId ?? '').trim()
  const normalizedRating = rating === 'nsfw' ? 'nsfw' : 'sfw'
  return useQuery<InspirationResourceDetail | null, ApiError>({
    queryKey: studioQueryKeys.inspirationResource({ versionId: normalizedId, rating: normalizedRating }),
    enabled: enabled && /^\d+$/.test(normalizedId),
    staleTime: 24 * 60 * 60 * 1000,
    gcTime: 24 * 60 * 60 * 1000,
    retry: 1,
    queryFn: async ({ signal }) => {
      const result = await fetchInspirationResource({
        versionId: normalizedId,
        rating: normalizedRating,
        signal,
      })
      const data = unwrapApi(result) as { resource?: unknown } | null
      if (!data?.resource || typeof data.resource !== 'object') return null
      return data.resource as InspirationResourceDetail
    },
  })
}

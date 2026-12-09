import {
  type InfiniteData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { ApiError, unwrapApi } from '../api.ts'
import {
  deleteImages as deleteImagesRequest,
  exportLibraryZip,
  favoriteImage,
  fetchHistory,
  fetchHistoryTree,
  fetchLibrary,
  updateLibraryCollections,
} from '../api/resources.ts'
import { LIMITS } from '../../shared/contract.js'
import { historyHasMore, nextHistoryOffset } from '../logic/jobs.js'
import { studioQueryKeys } from './keys.ts'

export const HISTORY_PAGE_SIZE = LIMITS.history.pageSize

export interface LibrarySnapshot {
  favorites: string[]
  collections: Record<string, unknown>[]
}

export interface HistoryPageRequest {
  offset: number
  limit: number
}

export interface HistoryPage {
  items: Record<string, unknown>[]
  offset: number
  hasMore: boolean
}

export interface HistoryTreeResult {
  items: Record<string, unknown>[]
  unavailable: boolean
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export const HISTORY_FIRST_PAGE_SIZE = Math.min(24, HISTORY_PAGE_SIZE)

export async function loadHistoryPage(pageParam: HistoryPageRequest): Promise<HistoryPage> {
  const { offset, limit } = pageParam
  const data = asObject(unwrapApi(await fetchHistory(limit, offset)))
  const items = Array.isArray(data.items)
    ? (data.items.filter(Boolean) as Record<string, unknown>[])
    : []
  return {
    items,
    offset: nextHistoryOffset(offset, items.length),
    // 空页代表到底；即便旧宿主误报 hasMore 也不再请求。
    hasMore: items.length > 0 && historyHasMore(data, limit),
  }
}

/**
 * 作品历史分页：第一页 + 「加载更多」都挂在同一 key 上。
 *
 * 任务完成 / 作品库变更由 SSE 失效该 key，TanStack Query 会保留旧页直到新数据到达，
 * 不再需要手写 `dataEpochRef` / `historySeqRef` 防乱序。
 */
export function useHistoryInfiniteQuery({ enabled = true }: { enabled?: boolean } = {}) {
  return useInfiniteQuery<
    HistoryPage,
    ApiError,
    InfiniteData<HistoryPage>,
    ReturnType<typeof studioQueryKeys.history>,
    HistoryPageRequest
  >({
    queryKey: studioQueryKeys.history(),
    enabled,
    // 首屏 / 任务完成 / 删除后由调用方显式 refresh；静默补页只在初次挂载跑一次。
    staleTime: Number.POSITIVE_INFINITY,
    initialPageParam: { offset: 0, limit: HISTORY_FIRST_PAGE_SIZE },
    queryFn: ({ pageParam }) => loadHistoryPage(pageParam),
    getNextPageParam: (lastPage, allPages) => {
      if (!lastPage.hasMore) return undefined
      const loaded = allPages.reduce((count, page) => count + page.items.length, 0)
      // 首屏先取 24 条，空闲时补满首个分页，之后每次固定一页。
      const limit =
        allPages.length === 1 ? Math.max(1, HISTORY_PAGE_SIZE - loaded) : HISTORY_PAGE_SIZE
      return { offset: lastPage.offset, limit }
    },
  })
}

async function loadLibrary(): Promise<LibrarySnapshot> {
  const data = asObject(unwrapApi(await fetchLibrary()))
  return {
    favorites: Array.isArray(data.favorites) ? (data.favorites.filter(Boolean) as string[]) : [],
    collections: Array.isArray(data.collections)
      ? (data.collections.filter(Boolean) as Record<string, unknown>[])
      : [],
  }
}

export function useLibraryQuery({ enabled = true }: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: studioQueryKeys.library(),
    enabled,
    queryFn: loadLibrary,
    // 失效域由 SSE（图书馆变更）与显式 refresh 驱动，挂载时不要因 stale 重复回源。
    staleTime: Number.POSITIVE_INFINITY,
  })
}

/**
 * 按 root 拉版本树。旧宿主没有该路由时返回 `unavailable`，调用方降级到已加载分页，
 * 而不是把 404 当成可重试错误反复请求。
 */
export async function loadHistoryTree(root: string): Promise<HistoryTreeResult> {
  const result = await fetchHistoryTree(root)
  if (result.ok) {
    const data = asObject(result.data)
    return {
      items: Array.isArray(data.items)
        ? (data.items.filter(Boolean) as Record<string, unknown>[])
        : [],
      unavailable: false,
    }
  }
  if (result.status === 404 || result.code === 'http_404') {
    return { items: [], unavailable: true }
  }
  throw new ApiError(result.status, result.code, result.message)
}

export function useHistoryTreeQuery(root: string, { enabled = true }: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: studioQueryKeys.historyTree(root),
    enabled: enabled && Boolean(root),
    queryFn: () => loadHistoryTree(root),
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  })
}

/** 收藏：乐观翻转 → 失败回滚 → 成功以 Host 返回的列表为准。 */
export function useFavoriteImageMutation() {
  const queryClient = useQueryClient()
  return useMutation({
    // TanStack Query v5 通过 useMutation.scope 串行化并发收藏请求，避免快速连击乱序覆盖。
    scope: { id: 'studio:favorite' },
    mutationFn: async (input: { path: string; favorite: boolean }) => {
      const data = asObject(unwrapApi(await favoriteImage(input.path, input.favorite)))
      return {
        path: input.path,
        favorite: input.favorite,
        favorites: Array.isArray(data.favorites)
          ? (data.favorites.filter(Boolean) as string[])
          : [],
      }
    },
    onMutate: async (input) => {
      await queryClient.cancelQueries({ queryKey: studioQueryKeys.library() })
      const previous = queryClient.getQueryData<LibrarySnapshot>(studioQueryKeys.library())
      queryClient.setQueryData<LibrarySnapshot>(studioQueryKeys.library(), (prev) => {
        const base = prev ?? { favorites: [], collections: [] }
        const has = base.favorites.includes(input.path)
        const favorites = input.favorite
          ? has
            ? base.favorites
            : [...base.favorites, input.path]
          : base.favorites.filter((item) => item !== input.path)
        return { ...base, favorites }
      })
      return { previous }
    },
    onError: (_error, _input, context) => {
      if (context?.previous) {
        queryClient.setQueryData(studioQueryKeys.library(), context.previous)
      }
    },
    onSuccess: (data) => {
      queryClient.setQueryData<LibrarySnapshot>(studioQueryKeys.library(), (prev) => ({
        favorites: data.favorites,
        collections: prev?.collections ?? [],
      }))
    },
  })
}

/** 集合写操作：统一乐观更新集合数组，失败回滚，成功以 Host 返回为准。 */
export function useLibraryCollectionsMutation() {
  const queryClient = useQueryClient()
  return useMutation({
    scope: { id: 'studio:collections' },
    mutationFn: async (payload: Record<string, unknown>) => {
      const data = asObject(unwrapApi(await updateLibraryCollections(payload)))
      return {
        payload,
        collections: Array.isArray(data.collections)
          ? (data.collections.filter(Boolean) as Record<string, unknown>[])
          : [],
      }
    },
    onMutate: async (payload) => {
      await queryClient.cancelQueries({ queryKey: studioQueryKeys.library() })
      const previous = queryClient.getQueryData<LibrarySnapshot>(studioQueryKeys.library())
      queryClient.setQueryData<LibrarySnapshot>(studioQueryKeys.library(), (prev) => {
        const base = prev ?? { favorites: [], collections: [] }
        return { ...base, collections: applyOptimisticCollection(base.collections, payload) }
      })
      return { previous }
    },
    onError: (_error, _payload, context) => {
      if (context?.previous) {
        queryClient.setQueryData(studioQueryKeys.library(), context.previous)
      }
    },
    onSuccess: (data) => {
      queryClient.setQueryData<LibrarySnapshot>(studioQueryKeys.library(), (prev) => ({
        favorites: prev?.favorites ?? [],
        collections: data.collections,
      }))
    },
  })
}

function normalizedPaths(paths: unknown): string[] {
  return Array.isArray(paths)
    ? paths
        .map((item) =>
          String(item ?? '')
            .trim()
            .replace(/\\/g, '/'),
        )
        .filter(Boolean)
    : []
}

export function applyOptimisticCollection(
  list: Record<string, unknown>[],
  payload: Record<string, unknown>,
): Record<string, unknown>[] {
  const action = typeof payload.action === 'string' ? payload.action : ''
  const id = typeof payload.id === 'string' ? payload.id : ''
  const name = typeof payload.name === 'string' ? payload.name.trim() : ''
  const paths = normalizedPaths(payload.paths)
  const target = (item: Record<string, unknown>) => item && item.id === id

  if (action === 'add' && id) {
    return list.map((item) =>
      target(item)
        ? {
            ...item,
            paths: [
              ...new Set([
                ...(Array.isArray(item.paths) ? (item.paths as string[]) : []),
                ...paths,
              ]),
            ],
          }
        : item,
    )
  }
  if (action === 'remove' && id) {
    const remove = new Set(paths)
    return list.map((item) =>
      target(item)
        ? {
            ...item,
            paths: (Array.isArray(item.paths) ? (item.paths as string[]) : []).filter(
              (path) => !remove.has(path),
            ),
          }
        : item,
    )
  }
  if (action === 'rename' && id && name) {
    return list.map((item) => (target(item) ? { ...item, name } : item))
  }
  if (action === 'delete' && id) {
    return list.filter((item) => !target(item))
  }
  return list
}

/** 删除作品：成功后让 history / library 失效，失败由调用方走统一错误通道。 */
export function useDeleteImagesMutation() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (paths: string[]) => {
      const data = asObject(unwrapApi(await deleteImagesRequest(paths)))
      return {
        removed: Array.isArray(data.removed) ? (data.removed as string[]) : [],
        failed: Array.isArray(data.failed) ? (data.failed as unknown[]) : [],
      }
    },
    onSuccess: () => {
      // history / library 由调用方在拿到删除结果后显式刷新一次，避免重复回源；
      // 版本树按根缓存，删除后必须整体作废。
      void queryClient.invalidateQueries({ queryKey: studioQueryKeys.historyTrees() })
    },
  })
}

export async function downloadLibraryZip(paths: string[], name: string) {
  return exportLibraryZip(paths, name)
}

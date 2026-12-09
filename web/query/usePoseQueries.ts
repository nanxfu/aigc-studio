import { useQuery } from '@tanstack/react-query'
import { ApiError, unwrapApi } from '../api.ts'
import { fetchPoseCatalog } from '../api/poses.ts'
import { studioQueryKeys } from './keys.ts'

export interface PoseAngle {
  id: string
  [key: string]: unknown
}

export interface PoseGroup {
  key: string
  name?: string
  category?: string
  system?: string
  number?: number | string
  defaultId?: string
  angles?: PoseAngle[]
  [key: string]: unknown
}

export interface PoseCatalog {
  groups: PoseGroup[]
  [key: string]: unknown
}

/**
 * 姿势库目录（GET /api/poses/catalog）。
 *
 * 目录是静态素材清单，`staleTime: 5min` 足够；刷新按钮走 `refetch()`，
 * 不再自己维护 `catalogCache` / `inflightRequests` 两张模块级 Map。
 */
export function usePoseCatalogQuery(
  sfw: boolean,
  { enabled = true }: { enabled?: boolean } = {},
) {
  return useQuery<PoseCatalog, ApiError>({
    queryKey: studioQueryKeys.poses(sfw),
    enabled,
    queryFn: async () => {
      const data = unwrapApi(await fetchPoseCatalog(sfw)) as { groups?: unknown } | null
      const groups = Array.isArray(data?.groups) ? (data.groups as PoseGroup[]) : []
      if (groups.length === 0) {
        throw new ApiError(0, 'invalid_response', 'Empty pose catalog')
      }
      return { ...(data as Record<string, unknown>), groups } as PoseCatalog
    },
    staleTime: 5 * 60 * 1000,
    retry: 1,
  })
}

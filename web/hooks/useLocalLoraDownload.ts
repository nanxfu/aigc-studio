import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback } from 'react'
import type {
  LocalLoraDownloadItem,
  LocalLoraDownloadEventPayload,
} from '../../shared/types/events.ts'
import { ApiError } from '../api.ts'
import { unwrapApi } from '../api.ts'
import { cancelLocalLoraDownload, fetchLocalLoraDownloads } from '../api/localModels.ts'
import { studioQueryKeys } from '../query/keys.ts'

interface LoraDownloadSample {
  bytes: number
  at: number
}

interface LoraRateWindow {
  samples: LoraDownloadSample[]
  smoothed: number | null
}

export interface LoraDownloadState {
  downloads: LocalLoraDownloadItem[]
  rates: Record<string, number>
  cancellingIds: Record<string, boolean>
}

const RATE_WINDOW_MS = 3000
const RATE_MIN_INTERVAL_MS = 400
const RATE_EMA_ALPHA = 0.35

const samples = new Map<string, LoraRateWindow>()

const EMPTY_LORA_DOWNLOAD_STATE: LoraDownloadState = {
  downloads: [],
  rates: {},
  cancellingIds: {},
}

function updateRates(
  items: LocalLoraDownloadItem[],
  previousRates: Record<string, number> = {},
): Record<string, number> {
  const nextRates: Record<string, number> = {}
  const activeIds = new Set<string>()
  const now = Date.now()

  for (const item of items) {
    activeIds.add(item.id)
    if (item.phase !== 'downloading') {
      samples.delete(item.id)
      continue
    }
    const bytes = Math.max(0, Number(item.downloadedBytes) || 0)
    const rateWindow = samples.get(item.id)
    if (!rateWindow) {
      samples.set(item.id, { samples: [{ bytes, at: now }], smoothed: null })
      continue
    }
    const last = rateWindow.samples[rateWindow.samples.length - 1]
    if (!last) {
      samples.set(item.id, { samples: [{ bytes, at: now }], smoothed: null })
      continue
    }
    // 字节回退（重新开始 / 换源）时清空历史，下一拍重新起窗。
    if (bytes < last.bytes) {
      samples.set(item.id, { samples: [{ bytes, at: now }], smoothed: null })
      continue
    }
    if (now - last.at < RATE_MIN_INTERVAL_MS) {
      const prevRate = rateWindow.smoothed ?? previousRates[item.id]
      if (prevRate !== undefined) nextRates[item.id] = prevRate
      continue
    }
    rateWindow.samples.push({ bytes, at: now })
    const cutoff = now - RATE_WINDOW_MS
    while (rateWindow.samples.length > 1) {
      const oldest = rateWindow.samples[0]
      if (!oldest || oldest.at >= cutoff) break
      rateWindow.samples.shift()
    }
    const first = rateWindow.samples[0]
    if (!first) continue
    const span = Math.max(RATE_MIN_INTERVAL_MS / 1000, (now - first.at) / 1000)
    const instant = Math.max(0, (bytes - first.bytes) / span)
    const smoothed = rateWindow.smoothed === null
      ? instant
      : rateWindow.smoothed + (instant - rateWindow.smoothed) * RATE_EMA_ALPHA
    rateWindow.smoothed = smoothed
    nextRates[item.id] = smoothed
  }

  for (const id of [...samples.keys()]) {
    if (!activeIds.has(id)) samples.delete(id)
  }
  return nextRates
}

/**
 * 把 SSE / 取消响应归一成缓存数据。
 *
 * `rates` 是根据相邻快照的字节增量本地估算的（Host 不直接下发速率），
 * `cancellingIds` 同时保留 SSE 已确认的 cancelling 相位与 mutation 的在途乐观态。
 */
export function loraDownloadStateOf(
  payload: { downloads?: LocalLoraDownloadItem[] } | null | undefined,
  previous: LoraDownloadState = EMPTY_LORA_DOWNLOAD_STATE,
): LoraDownloadState {
  const items = Array.isArray(payload?.downloads) ? payload.downloads : []
  const nextCancelling: Record<string, boolean> = {}
  for (const item of items) {
    if (previous.cancellingIds[item.id] || item.phase === 'cancelling') {
      nextCancelling[item.id] = true
    }
  }
  return {
    downloads: items,
    rates: updateRates(items, previous.rates),
    cancellingIds: nextCancelling,
  }
}

export async function fetchLocalLoraDownloadState(): Promise<LoraDownloadState> {
  const data = unwrapApi(await fetchLocalLoraDownloads())
  return loraDownloadStateOf({
    downloads: Array.isArray(data?.downloads) ? (data.downloads as LocalLoraDownloadItem[]) : [],
  })
}

/**
 * 本机 Lora 下载队列：TanStack Query 缓存是唯一事实来源。
 *
 * - SSE `local-lora.download` 通过 `setQueryData` 写入同一份缓存；
 * - 取消按钮走 mutation，在 `onMutate` 里标记 cancelling，失败回滚、成功后以 Host 返回为准；
 * - 组件挂载时由 `useLocalLoraDownloadsQuery` 负责首次读取。
 */
export function useLocalLoraDownloadsQuery() {
  return useQuery({
    queryKey: studioQueryKeys.localLoraDownloads(),
    queryFn: fetchLocalLoraDownloadState,
    staleTime: Number.POSITIVE_INFINITY,
  })
}

export function useLocalLoraDownload() {
  const queryClient = useQueryClient()
  const query = useLocalLoraDownloadsQuery()
  const state = query.data ?? EMPTY_LORA_DOWNLOAD_STATE

  const mutation = useMutation({
    mutationFn: async (id: string) => {
      const data = unwrapApi(await cancelLocalLoraDownload(id))
      return Array.isArray(data?.downloads) ? (data.downloads as LocalLoraDownloadItem[]) : []
    },
    onMutate: async (id) => {
      if (!id) return
      await queryClient.cancelQueries({ queryKey: studioQueryKeys.localLoraDownloads() })
      const previous = queryClient.getQueryData<LoraDownloadState>(
        studioQueryKeys.localLoraDownloads(),
      )
      queryClient.setQueryData<LoraDownloadState>(studioQueryKeys.localLoraDownloads(), (prev) => {
        const base = prev ?? EMPTY_LORA_DOWNLOAD_STATE
        return {
          ...base,
          cancellingIds: { ...base.cancellingIds, [id]: true },
        }
      })
      return { previous }
    },
    onError: (_error: ApiError, _id, context) => {
      if (context?.previous) {
        queryClient.setQueryData(studioQueryKeys.localLoraDownloads(), context.previous)
      }
    },
    onSuccess: (downloads) => {
      const previous = queryClient.getQueryData<LoraDownloadState>(
        studioQueryKeys.localLoraDownloads(),
      )
      queryClient.setQueryData<LoraDownloadState>(
        studioQueryKeys.localLoraDownloads(),
        loraDownloadStateOf({ downloads }, previous),
      )
    },
  })

  const cancel = useCallback(
    (id: string) => {
      if (!id) return
      mutation.mutate(id)
    },
    [mutation.mutate],
  )

  return {
    downloads: state.downloads,
    rates: state.rates,
    cancellingIds: state.cancellingIds,
    cancel,
  }
}

export function applyLocalLoraDownloadEvent(
  queryClient: import('@tanstack/react-query').QueryClient,
  payload: LocalLoraDownloadEventPayload | null | undefined,
) {
  queryClient.setQueryData<LoraDownloadState>(studioQueryKeys.localLoraDownloads(), (prev) =>
    loraDownloadStateOf(payload, prev),
  )
}

import { useCallback, useEffect, useRef } from 'react'

export interface QueueJobLike {
  id?: string
  status?: string
  finishedAt?: string | null
  startedAt?: string | null
  createdAt?: string | null
  seconds?: number | null
  output?: { images?: Array<{ path?: string; url?: string } | null> } | null
  error?: { code?: string; message?: string } | null
}

export interface EntryLike {
  item?: { jobId?: string } | null
  image?: { path?: string } | null
}

export function queueJobTimestamp(job: QueueJobLike | null | undefined): number {
  const value = Date.parse(String((job && (job.finishedAt || job.startedAt || job.createdAt)) || ''))
  return Number.isFinite(value) ? value : 0
}

export function retainedQueueKey(job: QueueJobLike | null | undefined): string {
  if (!job) return ''
  const images = Array.isArray(job.output?.images)
    ? job.output.images.map((image) => `${image?.path || ''}:${image?.url || ''}`).join(',')
    : ''
  return [
    job.status || '',
    job.finishedAt || '',
    job.seconds ?? '',
    images,
    job.error?.code || '',
    job.error?.message || '',
  ].join('|')
}

export function queueJobMatchesEntry(
  job: QueueJobLike | null | undefined,
  entry: EntryLike | null | undefined,
): boolean {
  if (!job || !entry) return false
  const jobId = entry.item && typeof entry.item.jobId === 'string' ? entry.item.jobId.trim() : ''
  if (jobId && job.id === jobId) return true
  const path = entry.image && typeof entry.image.path === 'string' ? entry.image.path.trim() : ''
  if (!path) return false
  const images = Array.isArray(job.output?.images) ? job.output.images : []
  return images.some((image) => Boolean(image && image.path === path))
}

/** 组件卸载边界：异步流程结束后若已卸载则返回 null，调用方直接 return。 */
export function useAlive() {
  const ref = useRef(true)
  useEffect(() => {
    ref.current = true
    return () => {
      ref.current = false
    }
  }, [])
  return useCallback(async <T,>(promise: Promise<T>): Promise<T | null> => {
    const value = await promise
    return ref.current ? value : null
  }, [])
}

/** 稳定事件处理器引用，始终读取最新闭包状态。 */
export function useLatestCallback<TArgs extends unknown[], TResult>(
  callback: (...args: TArgs) => TResult,
): (...args: TArgs) => TResult {
  const ref = useRef(callback)
  ref.current = callback
  return useCallback((...args: TArgs) => ref.current(...args), [])
}

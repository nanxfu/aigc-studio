import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { ApiError } from '../api.ts'
import { fetchLogs } from '../api/resources.ts'
import { appendLogLines, readLogsPayload } from '../logic/logs.js'
import { TIMEOUTS } from '../../shared/contract.js'
import { studioQueryKeys } from './keys.ts'

export interface LogsQueryData {
  lines: string[]
  hostLines: string[]
  env: Record<string, unknown>
  next: number
  reason: { code: string; message: string } | null
  consecutiveFails: number
}

const EMPTY_LOGS: LogsQueryData = {
  lines: [],
  hostLines: [],
  env: {},
  next: 0,
  reason: null,
  consecutiveFails: 0,
}

/**
 * 日志增量轮询：
 * - 游标 `next` 与行缓冲保存在 Query 数据里，每次成功后按游标继续；
 * - `document.hidden` 期间不请求（`refetchIntervalInBackground: false` 只处理窗口失焦，
 *   页面隐藏由下面的 queryFn 短路保证）；
 * - 已有远端日志时，单次瞬时失败不清空内容，连续 2 次失败才标记不可用。
 */
async function loadLogs(previous: LogsQueryData | undefined): Promise<LogsQueryData> {
  const base = previous ?? EMPTY_LOGS
  if (typeof document !== 'undefined' && document.hidden) return base

  const payload = readLogsPayload(await fetchLogs(base.next))
  const lines = appendLogLines(base.lines, payload.lines)
  const next = payload.next !== null ? payload.next : base.next

  if (payload.ok) {
    return {
      lines,
      hostLines: payload.hostLines,
      env: payload.env,
      next,
      reason: null,
      consecutiveFails: 0,
    }
  }

  const consecutiveFails = base.consecutiveFails + 1
  const isSessionAbsent = payload.reason?.code === 'session_absent'
  const surfaced = isSessionAbsent || lines.length === 0 || consecutiveFails >= 2
  return {
    lines,
    hostLines: payload.hostLines,
    env: payload.env,
    next,
    reason: surfaced ? payload.reason : base.reason,
    consecutiveFails: surfaced ? 0 : consecutiveFails,
  }
}

export function useLogsQuery({ open }: { open: boolean }) {
  const queryClient = useQueryClient()
  const query = useQuery<LogsQueryData, ApiError>({
    queryKey: studioQueryKeys.logs(),
    enabled: open,
    queryFn: ({ client }) => loadLogs(client.getQueryData<LogsQueryData>(studioQueryKeys.logs())),
    refetchInterval: TIMEOUTS.clientLogsPollMs,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    staleTime: 0,
    gcTime: 0,
  })

  // 抽屉关闭即丢弃游标与行缓冲：下次打开从第 0 行重新拉取（与迁移前行为一致）。
  useEffect(() => {
    if (!open) queryClient.removeQueries({ queryKey: studioQueryKeys.logs() })
  }, [open, queryClient])

  return query
}

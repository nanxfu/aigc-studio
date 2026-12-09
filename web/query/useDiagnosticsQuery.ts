import { useMutation } from '@tanstack/react-query'
import { ApiError } from '../api.ts'
import { fetchLogs, fetchState } from '../api/resources.ts'
import { readLogsPayload } from '../logic/logs.js'

export interface DiagnosticsSnapshot {
  state: Record<string, unknown>
  logs: ReturnType<typeof readLogsPayload>
}

/**
 * 复制诊断信息时的一次性现拉快照（GET /state + GET /logs）。
 *
 * 明确的命令式动作：用户点「复制诊断信息」才发生一次，结果直接进剪贴板，
 * 没有订阅者也不该进缓存。走 mutation 只是为了拿到统一的错误语义与 pending。
 */
export function useDiagnosticsSnapshotMutation() {
  return useMutation<DiagnosticsSnapshot, ApiError, void>({
    mutationFn: async () => {
      const [stateResult, logsResult] = await Promise.all([fetchState(), fetchLogs(0)])
      const state =
        stateResult.ok && stateResult.data && typeof stateResult.data === 'object'
          ? (stateResult.data as Record<string, unknown>)
          : {}
      return { state, logs: readLogsPayload(logsResult) }
    },
  })
}

import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ApiError, unwrapApi } from '../api.ts'
import {
  cancelJob,
  controlQueue,
  jobGroupAction,
  recoverQueue,
  reorderJob,
  retryJob,
  runProbe,
  startSession,
  stopSession,
} from '../api/core.ts'
import { revealOutput, saveSettings } from '../api/library.ts'
import { studioQueryKeys } from './keys.ts'
import { assertBusinessSuccess } from './errors.ts'

function invalidateState(queryClient: ReturnType<typeof useQueryClient>) {
  void queryClient.invalidateQueries({ queryKey: studioQueryKeys.state() })
}

export interface SessionStartInput {
  presetId: string
  options?: { provider?: string; forceNew?: boolean; replace?: boolean; variantId?: string }
}

export interface SessionStartResult {
  ok: boolean
  session?: { error?: { code?: string; message?: string } | null } | null
}

export function useStartSessionMutation() {
  const queryClient = useQueryClient()
  return useMutation<SessionStartResult, ApiError, SessionStartInput>({
    scope: { id: 'studio:session' },
    mutationFn: async ({ presetId, options }) => {
      const data = unwrapApi(await startSession(presetId, options ?? {}))
      assertBusinessSuccess(data)
      return (data ?? {}) as SessionStartResult
    },
    onSuccess: () => invalidateState(queryClient),
    onError: () => invalidateState(queryClient),
  })
}

export function useStopSessionMutation() {
  const queryClient = useQueryClient()
  return useMutation<void, ApiError, { lane?: 'remote-gpu' | 'local-gpu' | 'all' } | void>({
    scope: { id: 'studio:session' },
    mutationFn: async (input) => {
      const lane = input && typeof input === 'object' ? input.lane : undefined
      unwrapApi(await (lane ? stopSession({ lane }) : stopSession()))
    },
    onSuccess: () => invalidateState(queryClient),
    onError: () => invalidateState(queryClient),
  })
}

export function useCancelJobMutation() {
  const queryClient = useQueryClient()
  return useMutation<
    { job: Record<string, unknown> | null; disposition: string },
    ApiError,
    string
  >({
    scope: { id: 'studio:job-cancel' },
    mutationFn: async (id) => {
      const data = unwrapApi(await cancelJob(id)) as {
        job?: unknown
        disposition?: unknown
      } | null
      return {
        job:
          data && data.job && typeof data.job === 'object'
            ? (data.job as Record<string, unknown>)
            : null,
        disposition: typeof data?.disposition === 'string' ? data.disposition : '',
      }
    },
    onSuccess: () => invalidateState(queryClient),
  })
}

export function useRevealOutputMutation() {
  return useMutation<void, ApiError, void>({
    mutationFn: async () => {
      unwrapApi(await revealOutput())
    },
  })
}

export interface ProbeOutcome {
  status: 'timeout' | 'failed' | 'ok'
  ok: boolean
  message: string
  probe: Record<string, unknown> | null
}

/**
 * 环境探测（POST /api/probe）：Host 侧串行调用 kaggle CLI，通常 20~30 秒。
 * 客户端硬兜底超时，并按 `timeout` 归类，而不是让按钮永远转圈。
 */
export function useRunProbeMutation() {
  const queryClient = useQueryClient()
  return useMutation<ProbeOutcome, ApiError, { timeoutMs: number }>({
    scope: { id: 'studio:probe' },
    mutationFn: async ({ timeoutMs }) => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const result = await runProbe(controller.signal)
        if (!result.ok) {
          return {
            status: result.code === 'timeout' ? 'timeout' : 'failed',
            ok: false,
            message: result.message,
            probe: null,
          }
        }
        const data = result.data as { ok?: unknown; probe?: unknown } | null
        const probe =
          data && data.probe && typeof data.probe === 'object'
            ? (data.probe as Record<string, unknown>)
            : null
        const ok = Boolean(probe && data?.ok === true)
        return { status: ok ? 'ok' : 'failed', ok, message: '', probe }
      } catch (error) {
        const aborted = error instanceof Error && error.name === 'AbortError'
        return {
          status: aborted ? 'timeout' : 'failed',
          ok: false,
          message: error instanceof Error ? error.message : '',
          probe: null,
        }
      } finally {
        clearTimeout(timer)
      }
    },
    onSuccess: () => invalidateState(queryClient),
  })
}

export interface QueueActionInput {
  kind: 'retry' | 'reorder' | 'recovery' | 'group' | 'control'
  body: Record<string, unknown>
}

export interface QueueActionOutcome {
  rejected: { code: string; message: string }[]
}

/**
 * 队列控制（重试 / 重排 / 恢复 / 分组 / 暂停）共用一个 mutation + scope：
 * 连点不会并发打 Host，乱序回包也不会互相覆盖。
 */
export function useQueueActionMutation() {
  const queryClient = useQueryClient()
  return useMutation<QueueActionOutcome, ApiError, QueueActionInput>({
    scope: { id: 'studio:queue' },
    mutationFn: async ({ kind, body }) => {
      const request =
        kind === 'retry'
          ? retryJob(String(body.id ?? ''))
          : kind === 'reorder'
            ? reorderJob(body)
            : kind === 'recovery'
              ? recoverQueue(String(body.action ?? ''))
              : kind === 'group'
                ? jobGroupAction(String(body.groupId ?? ''), String(body.action ?? ''))
                : controlQueue(body)
      const data = unwrapApi(await request) as { rejected?: unknown } | null
      return {
        rejected: Array.isArray(data?.rejected)
          ? (data.rejected as { code: string; message: string }[])
          : [],
      }
    },
    onSuccess: () => invalidateState(queryClient),
  })
}

/** 切换算力来源（POST /api/settings { provider }）：串行化，成功后刷新宿主快照。 */
export function useSwitchProviderMutation() {
  const queryClient = useQueryClient()
  return useMutation<void, ApiError, { provider: string }>({
    scope: { id: 'studio:provider' },
    mutationFn: async ({ provider }) => {
      const data = unwrapApi(await saveSettings({ provider }))
      assertBusinessSuccess(data)
    },
    onSuccess: () => invalidateState(queryClient),
  })
}

/** Vast 会话模式（POST /api/settings { vast }）：与 provider 同域，但独立串行。 */
export function useVastSessionModeMutation() {
  const queryClient = useQueryClient()
  return useMutation<void, ApiError, { sessionMode: string }>({
    scope: { id: 'studio:vast-mode' },
    mutationFn: async ({ sessionMode }) => {
      const data = unwrapApi(await saveSettings({ vast: { sessionMode } }))
      assertBusinessSuccess(data)
    },
    onSuccess: () => invalidateState(queryClient),
  })
}

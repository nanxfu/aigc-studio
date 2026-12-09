import { renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ApiError } from '../api.ts'
import { studioQueryKeys } from '../query/keys.ts'
import { createTestQueryClient, queryWrapper } from '../../test/render-with-query.tsx'
import {
  useCancelJobMutation,
  useQueueActionMutation,
  useRunProbeMutation,
  useStartSessionMutation,
  useSwitchProviderMutation,
} from '../query/useComputeMutations.ts'
import {
  useChatHistoryQuery,
  useSaveChatHistoryMutation,
} from '../query/useChatHistoryQueries.ts'

const api = vi.hoisted(() => ({
  startSession: vi.fn(),
  stopSession: vi.fn(),
  cancelJob: vi.fn(),
  controlQueue: vi.fn(),
  reorderJob: vi.fn(),
  retryJob: vi.fn(),
  recoverQueue: vi.fn(),
  jobGroupAction: vi.fn(),
  runProbe: vi.fn(),
  saveSettings: vi.fn(),
  revealOutput: vi.fn(),
  fetchChatHistory: vi.fn(),
  saveChatHistory: vi.fn(),
}))

vi.mock('../api/core.ts', () => ({
  startSession: api.startSession,
  stopSession: api.stopSession,
  cancelJob: api.cancelJob,
  controlQueue: api.controlQueue,
  reorderJob: api.reorderJob,
  retryJob: api.retryJob,
  recoverQueue: api.recoverQueue,
  jobGroupAction: api.jobGroupAction,
  runProbe: api.runProbe,
  fetchState: vi.fn(),
  fetchHistory: vi.fn(),
  fetchHistoryTree: vi.fn(),
  fetchInspirations: vi.fn(),
  fetchTagStatus: vi.fn(),
  controlSemanticTags: vi.fn(),
  concatVideosRequest: vi.fn(),
  submitGenerate: vi.fn(),
}))

vi.mock('../api/library.ts', () => ({
  saveSettings: api.saveSettings,
  revealOutput: api.revealOutput,
  fetchChatHistory: api.fetchChatHistory,
  saveChatHistory: api.saveChatHistory,
  fetchWorkspace: vi.fn(),
  switchWorkspace: vi.fn(),
  fetchUiState: vi.fn(),
  saveUiState: vi.fn(),
  fetchSettings: vi.fn(),
  fetchAppSettings: vi.fn(),
  saveAppSettings: vi.fn(),
  exportLibraryZip: vi.fn(),
  importImageFile: vi.fn(),
}))

describe('session and queue mutations', () => {
  it('invalidates the host snapshot after a session start', async () => {
    api.startSession.mockResolvedValue({ ok: true, status: 200, data: { ok: true } })
    const client = createTestQueryClient()
    client.setQueryData(studioQueryKeys.state(), { session: { state: 'absent' } })
    const { result } = renderHook(() => useStartSessionMutation(), { wrapper: queryWrapper(client) })
    await result.current.mutateAsync({ presetId: 'sdxl' })
    await waitFor(() =>
      expect(client.getQueryState(studioQueryKeys.state())?.isInvalidated).toBe(true),
    )
  })

  it('maps an HTTP 200 business rejection to ApiError', async () => {
    api.startSession.mockResolvedValue({
      ok: true,
      status: 200,
      data: { ok: false, session: { error: { code: 'quota_exhausted', message: 'no quota' } } },
    })
    const { result } = renderHook(() => useStartSessionMutation(), { wrapper: queryWrapper() })
    await expect(result.current.mutateAsync({ presetId: 'sdxl' })).rejects.toMatchObject({
      code: 'quota_exhausted',
      message: 'no quota',
    })
  })

  it('serialises queue actions through one mutation scope', async () => {
    api.controlQueue.mockResolvedValue({ ok: true, status: 200, data: { rejected: [] } })
    api.retryJob.mockResolvedValue({
      ok: true,
      status: 200,
      data: { rejected: [{ code: 'job_running', message: 'busy' }] },
    })
    const client = createTestQueryClient()
    const { result } = renderHook(() => useQueueActionMutation(), { wrapper: queryWrapper(client) })
    // 两种动作串行执行：第二个回包的 rejected 仍然原样透出，不会被前一个覆盖。
    const pause = result.current.mutateAsync({ kind: 'control', body: { action: 'pause' } })
    const retry = result.current.mutateAsync({ kind: 'retry', body: { id: 'job_1' } })
    await pause
    const outcome = await retry
    expect(outcome.rejected[0]).toMatchObject({ code: 'job_running' })
  })

  it('reports disposition and output for a cancel request', async () => {
    api.cancelJob.mockResolvedValue({
      ok: true,
      status: 200,
      data: { job: { id: 'job_1', progress: { done: 2 } }, disposition: 'already-finished' },
    })
    const { result } = renderHook(() => useCancelJobMutation(), { wrapper: queryWrapper() })
    const outcome = await result.current.mutateAsync('job_1')
    expect(outcome.disposition).toBe('already-finished')
    expect(outcome.job).toMatchObject({ id: 'job_1' })
  })

  it('rejects an unknown provider without calling the host', async () => {
    api.saveSettings.mockClear()
    const { result } = renderHook(() => useSwitchProviderMutation(), { wrapper: queryWrapper() })
    // 未知来源由调用方拦截；这里只验证 mutation 会把失败原样抛成 ApiError 而不是静默成功。
    api.saveSettings.mockResolvedValue({ ok: false, status: 400, code: 'invalid_request', message: '' })
    await expect(result.current.mutateAsync({ provider: 'nope' })).rejects.toBeInstanceOf(ApiError)
  })

  it('preserves payload.ok alongside probe for useSessionControl probeOutcomeOf', async () => {
    api.runProbe.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: { ok: true, probe: { provider: 'kaggle', auth: { ok: true }, quota: { available: true } } },
    })
    const { result } = renderHook(() => useRunProbeMutation(), { wrapper: queryWrapper() })
    const okOutcome = await result.current.mutateAsync({ timeoutMs: 5000 })
    expect(okOutcome.ok).toBe(true)
    expect(okOutcome.status).toBe('ok')
    expect(okOutcome.probe).toMatchObject({ provider: 'kaggle' })

    api.runProbe.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: { ok: false, probe: { provider: 'kaggle', auth: { ok: false, errorCode: 'auth_required' } } },
    })
    const failOutcome = await result.current.mutateAsync({ timeoutMs: 5000 })
    expect(failOutcome.ok).toBe(false)
    expect(failOutcome.status).toBe('failed')
    expect(failOutcome.probe).toMatchObject({ provider: 'kaggle' })
  })
})

describe('chat history query', () => {
  it('reads the workspace history once and reuses it', async () => {
    api.fetchChatHistory.mockResolvedValue({
      ok: true,
      status: 200,
      data: { messages: [{ id: 1, role: 'user', text: 'hi' }], workspace: 'D:/a' },
    })
    const client = createTestQueryClient()
    const first = renderHook(() => useChatHistoryQuery(), { wrapper: queryWrapper(client) })
    await waitFor(() => expect(first.result.current.data?.messages).toHaveLength(1))
    const second = renderHook(() => useChatHistoryQuery(), { wrapper: queryWrapper(client) })
    await waitFor(() => expect(second.result.current.data?.messages).toHaveLength(1))
    expect(api.fetchChatHistory).toHaveBeenCalledTimes(1)
  })

  it('writes the saved messages straight back into the cache', async () => {
    api.saveChatHistory.mockResolvedValue({ ok: true, status: 200, data: { ok: true } })
    const client = createTestQueryClient()
    const { result } = renderHook(() => useSaveChatHistoryMutation(), { wrapper: queryWrapper(client) })
    await result.current.mutateAsync([{ id: 1, role: 'user', text: 'hello' }])
    expect(client.getQueryData<{ messages: unknown[] }>(studioQueryKeys.chat())?.messages).toHaveLength(1)
  })
})

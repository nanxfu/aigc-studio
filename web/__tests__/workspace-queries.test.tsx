import { renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ApiError } from '../api.ts'
import { studioQueryKeys } from '../query/keys.ts'
import { createTestQueryClient, queryWrapper } from '../../test/render-with-query.tsx'
import {
  useSaveUiStateMutation,
  useSwitchWorkspaceMutation,
  useUiStateQuery,
  useWorkspaceQuery,
} from '../query/useWorkspaceQueries.ts'
import { tagStatusPollInterval, useTagStatusQuery } from '../query/useSettingsQueries.ts'

const api = vi.hoisted(() => ({
  fetchWorkspace: vi.fn(),
  switchWorkspace: vi.fn(),
  fetchUiState: vi.fn(),
  saveUiState: vi.fn(),
  fetchTagStatus: vi.fn(),
}))

vi.mock('../api/library.ts', () => ({
  fetchWorkspace: api.fetchWorkspace,
  switchWorkspace: api.switchWorkspace,
  fetchUiState: api.fetchUiState,
  saveUiState: api.saveUiState,
  fetchSettings: vi.fn(),
  saveSettings: vi.fn(),
  fetchAppSettings: vi.fn(),
  saveAppSettings: vi.fn(),
  exportLibraryZip: vi.fn(),
  importImageFile: vi.fn(),
}))

vi.mock('../api/core.ts', () => ({
  fetchTagStatus: api.fetchTagStatus,
  controlSemanticTags: vi.fn(),
  fetchHistory: vi.fn(),
  fetchHistoryTree: vi.fn(),
  fetchLibrary: vi.fn(),
  favoriteImage: vi.fn(),
  deleteImages: vi.fn(),
  updateLibraryCollections: vi.fn(),
  fetchState: vi.fn(),
  concatVideosRequest: vi.fn(),
  evaluateOutputPrompt: vi.fn(),
  fetchOutputAttribution: vi.fn(),
  fetchInspirations: vi.fn(),
}))

describe('workspace and UI-state queries', () => {
  it('reads the workspace fallback once and caches it', async () => {
    api.fetchWorkspace.mockResolvedValue({
      ok: true,
      status: 200,
      data: { workspace: { current: 'D:/a', recent: [], switchable: true } },
    })
    const client = createTestQueryClient()
    const first = renderHook(() => useWorkspaceQuery(), { wrapper: queryWrapper(client) })
    await waitFor(() => expect(first.result.current.data?.current).toBe('D:/a'))
    const second = renderHook(() => useWorkspaceQuery(), { wrapper: queryWrapper(client) })
    await waitFor(() => expect(second.result.current.data?.current).toBe('D:/a'))
    expect(api.fetchWorkspace).toHaveBeenCalledTimes(1)
  })

  it('throws ApiError when the host answers with an invalid workspace payload', async () => {
    api.fetchWorkspace.mockResolvedValue({ ok: true, status: 200, data: {} })
    const { result } = renderHook(() => useWorkspaceQuery(), { wrapper: queryWrapper() })
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.error).toBeInstanceOf(ApiError)
  })

  it('drops every domain cache except the workspace itself when switching', async () => {
    api.switchWorkspace.mockResolvedValue({
      ok: true,
      status: 200,
      data: { workspace: { current: 'D:/b', recent: ['D:/a'], switchable: true } },
    })
    const client = createTestQueryClient()
    client.setQueryData(studioQueryKeys.library(), { favorites: ['x'], collections: [] })
    client.setQueryData(studioQueryKeys.history(), { pages: [] })
    client.setQueryData(studioQueryKeys.tagStatus(), { semantic: { state: 'ready' } })
    client.setQueryData(studioQueryKeys.workspace(), { current: 'D:/a', recent: [], switchable: true })

    const { result } = renderHook(() => useSwitchWorkspaceMutation(), {
      wrapper: queryWrapper(client),
    })
    const view = await result.current.mutateAsync('D:/b')
    expect(view.current).toBe('D:/b')

    // 旧工作区的业务域必须整域作废：工作区热切换后继续复用就是跨域串数据。
    expect(client.getQueryData(studioQueryKeys.library())).toBeUndefined()
    expect(client.getQueryData(studioQueryKeys.history())).toBeUndefined()
    expect(client.getQueryData(studioQueryKeys.tagStatus())).toBeUndefined()
    expect(client.getQueryData(studioQueryKeys.workspace())).toEqual(view)
  })

  it('rejects an empty workspace path without hitting the host', async () => {
    api.switchWorkspace.mockClear()
    const { result } = renderHook(() => useSwitchWorkspaceMutation(), { wrapper: queryWrapper() })
    await expect(result.current.mutateAsync('   ')).rejects.toBeInstanceOf(ApiError)
    expect(api.switchWorkspace).not.toHaveBeenCalled()
  })

  it('falls back to defaults when the ui-state read fails', async () => {
    api.fetchUiState.mockResolvedValue({ ok: false, status: 500, code: 'http_500', message: 'boom' })
    const { result } = renderHook(() => useUiStateQuery(), { wrapper: queryWrapper() })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data).toEqual({ advancedOpen: false })
  })

  it('persists the UI state through the mutation', async () => {
    api.saveUiState.mockResolvedValue({ ok: true, status: 200, data: { ok: true, uiState: {} } })
    const { result } = renderHook(() => useSaveUiStateMutation(), { wrapper: queryWrapper() })
    await result.current.mutateAsync({ advancedOpen: true })
    expect(api.saveUiState).toHaveBeenCalledWith({ advancedOpen: true })
  })
})

describe('tag status query', () => {
  it('polls while downloading, slows down while yielded and stops once ready', () => {
    // 下载中 1.5s 一次；生图自动让路时 3s 一次；就绪后停表（false）。
    // 轮询周期由数据自身决定，组件不再持有 setInterval。
    expect(tagStatusPollInterval({ semantic: { state: 'downloading' } })).toBe(1500)
    expect(tagStatusPollInterval({ semantic: { state: 'loading' } })).toBe(1500)
    expect(tagStatusPollInterval({ semantic: { state: 'paused', pausedReason: 'job_running' } })).toBe(3000)
    expect(tagStatusPollInterval({ semantic: { state: 'paused', pausedReason: 'manual_pause' } })).toBe(false)
    expect(tagStatusPollInterval({ semantic: { state: 'ready' } })).toBe(false)
    expect(tagStatusPollInterval(undefined)).toBe(false)
  })

  it('surfaces a structured ApiError when the tag status payload is invalid', async () => {
    api.fetchTagStatus.mockResolvedValue({ ok: true, status: 200, data: {} })
    const client = createTestQueryClient()
    const { result } = renderHook(() => useTagStatusQuery(), { wrapper: queryWrapper(client) })
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.error).toBeInstanceOf(ApiError)
  })
})

import { renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { createTestQueryClient, queryWrapper } from '../../test/render-with-query.tsx'
import { useLocalModelsDirQuery, useLocalModelsQuery } from '../query/useLocalModelQueries.ts'

const api = vi.hoisted(() => ({ fetchLocalModels: vi.fn() }))

vi.mock('../api/localModels.ts', () => ({
  fetchLocalModels: api.fetchLocalModels,
  saveLocalModelsDir: vi.fn(),
  fetchLocalGpuConfig: vi.fn(),
  saveLocalGpuConfig: vi.fn(),
  fetchLocalHardware: vi.fn(),
  fetchLocalGpuSetup: vi.fn(),
  controlLocalGpuSetup: vi.fn(),
  deleteLocalGpuModel: vi.fn(),
  probeLocalGpuConfig: vi.fn(),
  downloadLocalModel: vi.fn(),
  deleteLocalModel: vi.fn(),
  toggleLocalModel: vi.fn(),
}))

const payload = {
  ok: true,
  dir: 'D:/models',
  defaultDir: 'C:/models',
  customDir: 'D:/models',
  overrideDir: '',
  models: [
    { id: 'a', status: 'ready' },
    { id: 'b', status: 'downloading' },
  ],
}

describe('local models shared cache', () => {
  it('keeps the directory shape in the cache when the list hook mounts first', async () => {
    // 回归：两个 hook 曾用同一 key 存不同形状（数组 vs 对象），
    // 先挂载的一方会让另一方拿到错误类型，直接抛 `models.filter is not a function`。
    api.fetchLocalModels.mockResolvedValue(payload)
    const client = createTestQueryClient()
    const list = renderHook(() => useLocalModelsQuery(), { wrapper: queryWrapper(client) })
    await waitFor(() => expect(list.result.current.data).toHaveLength(2))

    const dir = renderHook(() => useLocalModelsDirQuery(), { wrapper: queryWrapper(client) })
    await waitFor(() => expect(dir.result.current.data?.dir).toBe('D:/models'))
    expect(dir.result.current.data?.models).toHaveLength(2)
    // 两个调用面共用一次请求。
    expect(api.fetchLocalModels).toHaveBeenCalledTimes(1)
  })

  it('keeps the list shape when the directory hook mounts first', async () => {
    api.fetchLocalModels.mockResolvedValue(payload)
    const client = createTestQueryClient()
    const dir = renderHook(() => useLocalModelsDirQuery(), { wrapper: queryWrapper(client) })
    await waitFor(() => expect(dir.result.current.data?.dir).toBe('D:/models'))

    const list = renderHook(() => useLocalModelsQuery(), { wrapper: queryWrapper(client) })
    await waitFor(() => expect(list.result.current.data).toHaveLength(2))
    expect(list.result.current.data?.map((item) => item.id)).toEqual(['a', 'b'])
  })
})

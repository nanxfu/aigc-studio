import { renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ApiError } from '../api.ts'
import { studioQueryKeys } from '../query/keys.ts'
import { createTestQueryClient, queryWrapper } from '../../test/render-with-query.tsx'
import {
  useLocalGpuConfigQuery,
  useLocalHardwareQuery,
  useLocalModelsQuery,
  useSaveLocalGpuConfigMutation,
  useSaveLocalModelsDirMutation,
} from '../query/useLocalModelQueries.ts'
import { useRuntimePlanQuery } from '../query/useCatalogQueries.ts'
import {
  bytesPerSecondOf,
  isSetupActive,
  useLocalGpuSetupQuery,
} from '../query/useLocalGpuSetupQuery.ts'
import { formatTransferBytes } from '../logic/download.js'

const api = vi.hoisted(() => ({
  fetchLocalModels: vi.fn(),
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
  previewRuntimePlan: vi.fn(),
}))

vi.mock('../api/localModels.ts', () => ({
  fetchLocalModels: api.fetchLocalModels,
  saveLocalModelsDir: api.saveLocalModelsDir,
  fetchLocalGpuConfig: api.fetchLocalGpuConfig,
  saveLocalGpuConfig: api.saveLocalGpuConfig,
  fetchLocalHardware: api.fetchLocalHardware,
  fetchLocalGpuSetup: api.fetchLocalGpuSetup,
  controlLocalGpuSetup: api.controlLocalGpuSetup,
  deleteLocalGpuModel: api.deleteLocalGpuModel,
  probeLocalGpuConfig: api.probeLocalGpuConfig,
  downloadLocalModel: api.downloadLocalModel,
  deleteLocalModel: api.deleteLocalModel,
  toggleLocalModel: api.toggleLocalModel,
}))

vi.mock('../api/core.ts', () => ({
  previewRuntimePlan: api.previewRuntimePlan,
  refreshImageModels: vi.fn(),
  fetchState: vi.fn(),
  fetchLogs: vi.fn(),
  fetchHistory: vi.fn(),
  fetchHistoryTree: vi.fn(),
  fetchInspirations: vi.fn(),
  fetchTagStatus: vi.fn(),
  controlSemanticTags: vi.fn(),
  concatVideosRequest: vi.fn(),
  submitGenerate: vi.fn(),
}))

describe('local model queries', () => {
  it('polls the model list only while something is downloading', async () => {
    api.fetchLocalModels.mockResolvedValue({
      ok: true,
      models: [{ id: 'a', status: 'downloading' }],
    })
    const { result } = renderHook(() => useLocalModelsQuery(), { wrapper: queryWrapper() })
    await waitFor(() => expect(result.current.data?.[0]?.status).toBe('downloading'))
    // 下载结束后自动停表：节拍由数据决定，不靠组件里的 setInterval。
    api.fetchLocalModels.mockResolvedValue({ ok: true, models: [{ id: 'a', status: 'ready' }] })
    await result.current.refetch()
    await waitFor(() => expect(result.current.data?.[0]?.status).toBe('ready'))
  })

  it('throws a structured ApiError when the model list fails', async () => {
    api.fetchLocalModels.mockResolvedValue({ ok: false, status: 500, code: 'http_500', message: 'boom' })
    const { result } = renderHook(() => useLocalModelsQuery(), { wrapper: queryWrapper() })
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.error).toBeInstanceOf(ApiError)
    expect(result.current.error?.code).toBe('http_500')
  })

  it('refreshes the cached list after saving the models directory', async () => {
    api.saveLocalModelsDir.mockResolvedValue({ ok: true, dir: 'D:/models' })
    const client = createTestQueryClient()
    const queryState = client.getQueryState(studioQueryKeys.localModels())
    expect(queryState).toBeUndefined()
    const { result } = renderHook(() => useSaveLocalModelsDirMutation(), { wrapper: queryWrapper(client) })
    await result.current.mutateAsync('D:/models')
    expect(api.saveLocalModelsDir).toHaveBeenCalledWith('D:/models')
  })

  it('surfaces local GPU config failures as ApiError and keeps the last snapshot', async () => {
    api.fetchLocalGpuConfig.mockResolvedValue({ ok: true, config: { runtimeTuning: { threads: 8 } } })
    const client = createTestQueryClient()
    const { result } = renderHook(() => useLocalGpuConfigQuery(), { wrapper: queryWrapper(client) })
    await waitFor(() => expect(result.current.data).toMatchObject({ runtimeTuning: { threads: 8 } }))
    api.fetchLocalGpuConfig.mockResolvedValue({ ok: false, status: 500, code: 'http_500', message: '' })
    api.saveLocalGpuConfig.mockResolvedValue({ ok: false, status: 500, code: 'http_500', message: '' })
    const save = renderHook(() => useSaveLocalGpuConfigMutation(), { wrapper: queryWrapper(client) })
    await expect(save.result.current.mutateAsync({ threads: 4 })).rejects.toBeInstanceOf(ApiError)
  })

  it('caches local hardware for five minutes', async () => {
    api.fetchLocalHardware.mockResolvedValue({ ok: true, hardware: { gpu: 'RTX 4090' } })
    const client = createTestQueryClient()
    const first = renderHook(() => useLocalHardwareQuery(), { wrapper: queryWrapper(client) })
    await waitFor(() => expect(first.result.current.data?.gpu).toBe('RTX 4090'))
    const second = renderHook(() => useLocalHardwareQuery(), { wrapper: queryWrapper(client) })
    await waitFor(() => expect(second.result.current.data?.gpu).toBe('RTX 4090'))
    expect(api.fetchLocalHardware).toHaveBeenCalledTimes(1)
  })
})

describe('local GPU setup query', () => {
  it('only counts active phases as polling targets', () => {
    expect(isSetupActive({ phase: 'downloading' })).toBe(true)
    expect(isSetupActive({ phase: 'saving' })).toBe(true)
    expect(isSetupActive({ phase: 'ready' })).toBe(false)
    expect(isSetupActive(null)).toBe(false)
  })

  it('normalises the setup key from the host payload', async () => {
    api.fetchLocalGpuSetup.mockResolvedValue({
      ok: true,
      setup: { presetId: 'sdxl::full', phase: 'ready' },
    })
    const { result } = renderHook(() => useLocalGpuSetupQuery({ presetId: 'sdxl', variantId: 'full' }), {
      wrapper: queryWrapper(),
    })
    await waitFor(() => expect(result.current.data?.phase).toBe('ready'))
    expect(result.current.data?.presetId).toBe('sdxl::full')
  })
})

describe('local GPU setup transfer rate', () => {
  it('prefers the host smoothed speedBps whenever it is present', () => {
    const result = bytesPerSecondOf(
      null,
      { presetId: 'sdxl', phase: 'downloading', downloadedBytes: 10, speedBps: 5_000_000 },
      1000,
    )
    expect(result.rate).toBe(5_000_000)
  })

  it('treats an explicit null speedBps as measuring, not as a spike', () => {
    const previous = { key: 'sdxl', phase: 'downloading', bytes: 0, at: 0, rate: null }
    const result = bytesPerSecondOf(
      previous,
      { presetId: 'sdxl', phase: 'downloading', downloadedBytes: 8_000_000, speedBps: null },
      700,
    )
    expect(result.rate).toBeNull()
  })

  it('falls back to a 500ms-gated EMA for legacy snapshots without speedBps', () => {
    const start = bytesPerSecondOf(
      null,
      { presetId: 'sdxl', phase: 'downloading', downloadedBytes: 0 },
      0,
    )
    expect(start.rate).toBeNull()
    const early = bytesPerSecondOf(
      start.sample,
      { presetId: 'sdxl', phase: 'downloading', downloadedBytes: 500_000 },
      300,
    )
    expect(early.rate).toBeNull()
    expect(early.sample?.at).toBe(0)
    const first = bytesPerSecondOf(
      early.sample,
      { presetId: 'sdxl', phase: 'downloading', downloadedBytes: 2_000_000 },
      1000,
    )
    expect(first.rate).toBe(2_000_000)
    const burst = bytesPerSecondOf(
      first.sample,
      { presetId: 'sdxl', phase: 'downloading', downloadedBytes: 6_000_000 },
      1200,
    )
    expect(burst.rate).toBeGreaterThan(1_900_000)
    expect(burst.rate).toBeLessThan(10_000_000)
  })
})

describe('transfer byte formatting', () => {
  it('promotes to the next unit before rounding produces 1024', () => {
    expect(formatTransferBytes(1023 * 1024)).toBe('1023.0 KB')
    expect(formatTransferBytes(1024 * 1024 - 1)).toBe('1.0 MB')
    expect(formatTransferBytes(1024 ** 2)).toBe('1.0 MB')
    expect(formatTransferBytes(1024 ** 3 - 1)).toBe('1.00 GB')
    expect(formatTransferBytes(1024 ** 3)).toBe('1.00 GB')
  })
})

describe('runtime plan query', () => {
  it('reuses the cached plan for identical parameters', async () => {
    api.previewRuntimePlan.mockResolvedValue({
      ok: true,
      data: { ok: true, sizePolicy: { width: 2048 } },
    })
    const client = createTestQueryClient()
    const input = {
      presetId: 'sdxl',
      provider: 'kaggle',
      operation: 'generate',
      width: 1024,
      height: 1024,
      session: 'ready|kaggle',
    }
    const first = renderHook(() => useRuntimePlanQuery(input), { wrapper: queryWrapper(client) })
    await waitFor(() => expect(first.result.current.data).toMatchObject({ width: 2048 }))
    const second = renderHook(() => useRuntimePlanQuery(input), { wrapper: queryWrapper(client) })
    await waitFor(() => expect(second.result.current.data).toMatchObject({ width: 2048 }))
    expect(api.previewRuntimePlan).toHaveBeenCalledTimes(1)
  })

  it('falls back to null instead of erroring when the host rejects the preview', async () => {
    api.previewRuntimePlan.mockResolvedValue({ ok: true, data: { ok: false } })
    const { result } = renderHook(
      () => useRuntimePlanQuery({
        presetId: 'sdxl',
        provider: 'kaggle',
        operation: 'generate',
        width: 1024,
        height: 1024,
      }),
      { wrapper: queryWrapper() },
    )
    await waitFor(() => expect(result.current.fetchStatus).toBe('idle'))
    expect(result.current.data).toBeNull()
  })
})

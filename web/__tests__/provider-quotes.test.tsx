import { QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { createStudioQueryClient } from '../query/client.ts'
import { useSaladQuote, useVastQuote } from '../query/useProviderQueries.ts'

const api = vi.hoisted(() => ({
  previewVastHosts: vi.fn(),
  previewSaladGpus: vi.fn(),
}))

vi.mock('../api/providers.ts', () => ({
  previewVastHosts: api.previewVastHosts,
  previewSaladGpus: api.previewSaladGpus,
}))

function wrapper(client = createStudioQueryClient()) {
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
}

const vastParams = {
  presetId: 'sdxl-lightning',
  preference: 'value',
  maxHourlyBudget: 0.5,
  sessionMode: 'ephemeral',
}

describe('provider quote queries', () => {
  it('reuses the cached quote for identical parameters', async () => {
    api.previewVastHosts.mockResolvedValue({
      ok: true,
      data: { preview: { ok: true, candidates: [{ offerId: 1 }] } },
    })
    const client = createStudioQueryClient()
    const first = renderHook(() => useVastQuote(vastParams), { wrapper: wrapper(client) })
    await waitFor(() => expect(first.result.current.data).not.toBeNull())

    const second = renderHook(() => useVastQuote(vastParams), { wrapper: wrapper(client) })
    await waitFor(() => expect(second.result.current.data).not.toBeNull())

    // 同一组参数只发一次请求；重复打开弹层不该再打宿主。
    expect(api.previewVastHosts).toHaveBeenCalledTimes(1)
  })

  it('keeps the preview payload when the host answers ok:false with a usable quote', async () => {
    // 空库存 / 超预算时宿主回 { ok:false }，但 preview 里带着 hint 与建议预算，
    // 弹层还靠它渲染「放宽预算重试」；这条路径不能被当成纯错误吞掉。
    api.previewVastHosts.mockResolvedValue({
      ok: true,
      status: 200,
      data: { preview: { ok: false, candidates: [], hint: { reason: 'empty_supply' } } },
    })
    const { result } = renderHook(() => useVastQuote(vastParams), { wrapper: wrapper() })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data?.preview).toMatchObject({ hint: { reason: 'empty_supply' } })
  })

  it('does not fire when the preset id is empty', () => {
    api.previewSaladGpus.mockResolvedValue({ ok: true, data: { preview: { ok: true } } })
    renderHook(
      () =>
        useSaladQuote(
          { presetId: '', tier: 'medium', countryCodes: ['US'] },
          { enabled: true },
        ),
      { wrapper: wrapper() },
    )
    expect(api.previewSaladGpus).not.toHaveBeenCalled()
  })

  it('surfaces a transport failure as an error', async () => {
    api.previewSaladGpus.mockResolvedValue({ ok: false, status: 503, code: 'warming', message: 'warming up' })
    const { result } = renderHook(
      () => useSaladQuote({ presetId: 'sdxl-lightning', tier: 'medium', countryCodes: ['US'] }),
      { wrapper: wrapper() },
    )
    // 默认 retry: 1，第二次失败后才进入 error 态。
    await waitFor(() => expect(result.current.isError).toBe(true), { timeout: 4000 })
    expect(result.current.error?.message).toBe('warming up')
  })
})

import { QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiError } from '../api.ts'
import { studioQueryKeys } from '../query/keys.ts'
import { createStudioQueryClient } from '../query/client.ts'
import {
  useDestroyCloudResourceMutation,
  useSyncCloudInventoryMutation,
} from '../query/useCloudInventoryMutations.ts'

function wrapper(client: ReturnType<typeof createStudioQueryClient>) {
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('cloud inventory mutations', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('sync: reports pending, then invalidates /api/state on success', async () => {
    let resolveFetch: ((value: Response) => void) | null = null
    globalThis.fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve
        }),
    )

    const client = createStudioQueryClient()
    client.setQueryData(studioQueryKeys.state(), { session: { phase: 'ready' } })
    const { result } = renderHook(() => useSyncCloudInventoryMutation(), { wrapper: wrapper(client) })

    act(() => {
      result.current.mutate()
    })
    await waitFor(() => expect(result.current.isPending).toBe(true))

    await act(async () => {
      resolveFetch?.(jsonResponse({ ok: true, inventory: { items: [] } }))
    })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(client.getQueryState(studioQueryKeys.state())?.isInvalidated).toBe(true)
  })

  it('sync: surfaces ApiError with status and code', async () => {
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({ error: { code: 'cloud_unavailable', message: '控制面不可用' } }, 503),
    )

    const client = createStudioQueryClient()
    const { result } = renderHook(() => useSyncCloudInventoryMutation(), { wrapper: wrapper(client) })

    act(() => {
      result.current.mutate()
    })

    await waitFor(() => expect(result.current.isError).toBe(true))
    const error = result.current.error as ApiError
    expect(error.status).toBe(503)
    expect(error.code).toBe('cloud_unavailable')
    expect(error.message).toBe('控制面不可用')
  })

  it('destroy: treats HTTP 200 with ok:false as an error and keeps variables for the busy row', async () => {
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({
        ok: false,
        provider: 'vast',
        resourceId: '123',
        error: '销毁请求已发出，但控制面仍显示该实例存在',
      }),
    )

    const client = createStudioQueryClient()
    const { result } = renderHook(() => useDestroyCloudResourceMutation(), {
      wrapper: wrapper(client),
    })

    act(() => {
      result.current.mutate({ id: 'vast:123', provider: 'vast', resourceId: '123' })
    })

    await waitFor(() => expect(result.current.isError).toBe(true))
    const error = result.current.error as ApiError
    expect(error.code).toBe('cloud_destroy_unconfirmed')
    expect(error.message).toContain('控制面仍显示')
    expect(result.current.variables?.id).toBe('vast:123')
    expect(client.getQueryState(studioQueryKeys.state())?.isInvalidated).toBeFalsy()
  })
})

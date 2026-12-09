import { QueryClientProvider, useQueryClient } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createStudioQueryClient } from '../query/client.ts'
import { HostStateProvider, useStudioHostState } from '../studio/HostStateContext.tsx'
import { studioQueryKeys } from '../query/keys.ts'

function StateViewer() {
  const { state } = useStudioHostState()
  return <div data-testid="phase">{state?.session?.phase ?? 'loading'}</div>
}

describe('TanStack Query + SSE event invalidation (zero polling)', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('fetches /api/state once on mount and refetches only when SSE emits compute.state', async () => {
    let stateCalls = 0
    const sseRef: { push: ((text: string) => void) | null } = { push: null }
    const encoder = new TextEncoder()

    const sseStream = new ReadableStream({
      start(controller) {
        sseRef.push = (text: string) => controller.enqueue(encoder.encode(text))
        sseRef.push(
          'id: 1\nevent: connected\ndata: {"seq":1,"type":"connected","timestamp":1,"payload":{"protocolVersion":"2.0.0"}}\n\n',
        )
      },
    })

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/events')) {
        return new Response(sseStream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      if (url.includes('/api/state')) {
        stateCalls += 1
        return new Response(
          JSON.stringify({ session: { phase: stateCalls === 1 ? 'idle' : 'ready' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('{}', { status: 200 })
    })

    const client = createStudioQueryClient()
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <HostStateProvider>
          <StateViewer />
        </HostStateProvider>
      </QueryClientProvider>,
    )

    await waitFor(() => {
      expect(screen.getByTestId('phase')).toHaveTextContent('idle')
    })
    expect(stateCalls).toBe(1)

    // 空闲等待 120ms：不应发生任何额外轮询请求
    await new Promise((r) => setTimeout(r, 120))
    expect(stateCalls).toBe(1)

    // 后端通过 SSE 推送 compute.state 事件，应精确触发 /api/state 刷新
    sseRef.push?.(
      'id: 2\nevent: compute.state\ndata: {"seq":2,"type":"compute.state","timestamp":2,"payload":{"phase":"ready","ready":true}}\n\n',
    )

    await waitFor(() => {
      expect(screen.getByTestId('phase')).toHaveTextContent('ready')
    })
    expect(stateCalls).toBe(2)

    unmount()
  })

  it('patches known job progress in-place on job.progress without refetching /api/state', async () => {
    let stateCalls = 0
    const sseRef: { push: ((text: string) => void) | null } = { push: null }
    const encoder = new TextEncoder()

    const sseStream = new ReadableStream({
      start(controller) {
        sseRef.push = (text: string) => controller.enqueue(encoder.encode(text))
        sseRef.push(
          'id: 1\nevent: connected\ndata: {"seq":1,"type":"connected","timestamp":1,"payload":{"protocolVersion":"2.0.0"}}\n\n',
        )
      },
    })

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/events')) {
        return new Response(sseStream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      if (url.includes('/api/state')) {
        stateCalls += 1
        return new Response(
          JSON.stringify({
            session: { phase: 'ready' },
            jobs: [
              {
                id: 'job-1',
                status: 'running',
                stage: 'sampling',
                stageCode: 'running',
                progress: { done: 0, total: 1, step: 1, steps: 10 },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('{}', { status: 200 })
    })

    function JobProgressViewer() {
      const { state } = useStudioHostState()
      const job = state?.jobs?.[0]
      const prog = job?.progress
      return (
        <div data-testid="progress">
          {job && prog && typeof prog === 'object'
            ? `${prog.done}/${prog.total}|${prog.step}/${prog.steps}`
            : 'invalid'}
        </div>
      )
    }

    const client = createStudioQueryClient()
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <HostStateProvider>
          <JobProgressViewer />
        </HostStateProvider>
      </QueryClientProvider>,
    )

    await waitFor(() => {
      expect(screen.getByTestId('progress')).toHaveTextContent('0/1|1/10')
    })
    expect(stateCalls).toBe(1)

    sseRef.push?.(
      'id: 2\nevent: job.progress\ndata: {"seq":2,"type":"job.progress","timestamp":2,"payload":{"jobId":"job-1","status":"running","progress":0.6,"step":6,"totalSteps":10,"done":0,"total":1,"stage":"sampling","stageCode":"running"}}\n\n',
    )

    await waitFor(() => {
      expect(screen.getByTestId('progress')).toHaveTextContent('0/1|6/10')
    })
    expect(stateCalls).toBe(1)

    unmount()
  })

  it('retains the last successful snapshot when a later /api/state refetch fails', async () => {
    let stateCalls = 0
    const sseRef: { push: ((text: string) => void) | null } = { push: null }
    const encoder = new TextEncoder()

    const sseStream = new ReadableStream({
      start(controller) {
        sseRef.push = (text: string) => controller.enqueue(encoder.encode(text))
        sseRef.push(
          'id: 1\nevent: connected\ndata: {"seq":1,"type":"connected","timestamp":1,"payload":{"protocolVersion":"2.0.0"}}\n\n',
        )
      },
    })

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/events')) {
        return new Response(sseStream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      if (url.includes('/api/state')) {
        stateCalls += 1
        if (stateCalls === 1) {
          return new Response(JSON.stringify({ session: { phase: 'ready' } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(
          JSON.stringify({ error: { code: 'host_down', message: 'Host 离线' } }),
          {
            status: 503,
            headers: { 'content-type': 'application/json' },
          },
        )
      }
      return new Response('{}', { status: 200 })
    })

    function SnapshotViewer() {
      const host = useStudioHostState()
      return (
        <div data-testid="snapshot">
          {host.state?.session?.phase ?? 'none'}|{host.error?.code ?? 'ok'}
        </div>
      )
    }

    const client = createStudioQueryClient()
    client.setDefaultOptions({
      queries: { ...client.getDefaultOptions().queries, retry: false, retryDelay: 0 },
    })
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <HostStateProvider>
          <SnapshotViewer />
        </HostStateProvider>
      </QueryClientProvider>,
    )

    await waitFor(() => {
      expect(screen.getByTestId('snapshot')).toHaveTextContent('ready|ok')
    })

    sseRef.push?.(
      'id: 2\nevent: compute.state\ndata: {"seq":2,"type":"compute.state","timestamp":2,"payload":{"phase":"ready","ready":true}}\n\n',
    )

    await waitFor(() => {
      expect(screen.getByTestId('snapshot')).toHaveTextContent('ready|host_down')
    })
    expect(stateCalls).toBe(2)

    unmount()
  })
})

describe('TanStack Query + SSE cache fan-out', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  function sseHarness() {
    const sseRef: { push: ((text: string) => void) | null } = { push: null }
    const encoder = new TextEncoder()
    const stream = new ReadableStream({
      start(controller) {
        sseRef.push = (text: string) => controller.enqueue(encoder.encode(text))
        sseRef.push(
          'id: 1\nevent: connected\ndata: {"seq":1,"type":"connected","timestamp":1,"payload":{"protocolVersion":"2.0.0"}}\n\n',
        )
      },
    })
    return { sseRef, stream }
  }

  it('writes local-lora.download into the localLoraDownloads cache without a refetch', async () => {
    const { sseRef, stream } = sseHarness()
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/events')) {
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    })

    function LoraViewer() {
      const host = useStudioHostState()
      const client = useQueryClient()
      const state = client.getQueryData(studioQueryKeys.localLoraDownloads()) as
        | { downloads: { id: string; phase: string }[] }
        | undefined
      return (
        <div data-testid="lora">
          {host.state ? 'state' : 'none'}|
          {state?.downloads.map((item) => `${item.id}:${item.phase}`).join(',') || 'empty'}
        </div>
      )
    }

    const client = createStudioQueryClient()
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <HostStateProvider>
          <LoraViewer />
        </HostStateProvider>
      </QueryClientProvider>,
    )

    await waitFor(() => {
      expect(screen.getByTestId('lora')).toHaveTextContent('state|empty')
    })

    sseRef.push?.(
      'id: 2\nevent: local-lora.download\ndata: {"seq":2,"type":"local-lora.download","timestamp":2,"payload":{"downloads":[{"id":"lora-1","name":"style","source":"url","phase":"downloading","downloadedBytes":10,"totalBytes":100,"cancellable":true,"message":"","updatedAt":2}]}}\n\n',
    )

    await waitFor(() => {
      expect(screen.getByTestId('lora')).toHaveTextContent('state|empty')
    })
    expect(
      client.getQueryData<{ downloads: { id: string }[] }>(studioQueryKeys.localLoraDownloads())
        ?.downloads?.[0]?.id,
    ).toBe('lora-1')
    // 页面没有挂载 Lora 组件时，SSE 仍应把数据写入缓存，供下一次挂载直接命中。
    unmount()
  })

  it('invalidates library and history on library.changed while leaving stats untouched', async () => {
    const { sseRef, stream } = sseHarness()
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/events')) {
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      if (url.includes('/api/state')) {
        return new Response(JSON.stringify({ session: { phase: 'ready' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ items: [], favorites: [], collections: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const client = createStudioQueryClient()
    client.setQueryData(studioQueryKeys.library(), { favorites: [], collections: [] })
    client.setQueryData(studioQueryKeys.history(), { pages: [], pageParams: [] })
    client.setQueryData(studioQueryKeys.stats({ range: '30d' }), { total: 1 })

    function Probe() {
      const host = useStudioHostState()
      return <div data-testid="ready">{host.state ? 'ready' : 'loading'}</div>
    }

    const { unmount } = render(
      <QueryClientProvider client={client}>
        <HostStateProvider>
          <Probe />
        </HostStateProvider>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(screen.getByTestId('ready')).toHaveTextContent('ready'))

    client.setQueryData(studioQueryKeys.library(), { favorites: ['stale'], collections: [] })
    sseRef.push?.(
      'id: 2\nevent: library.changed\ndata: {"seq":2,"type":"library.changed","timestamp":2,"payload":{"action":"favorited","paths":["a.png"]}}\n\n',
    )

    // 没有组件订阅 library 时，失效只打标记、不主动重取；下一次挂载立即视为过期。
    await waitFor(() => {
      expect(client.getQueryState(studioQueryKeys.library())?.isInvalidated).toBe(true)
    })
    expect(client.getQueryState(studioQueryKeys.history())?.isInvalidated).toBe(true)
    expect(client.getQueryData(studioQueryKeys.stats({ range: '30d' }))).toEqual({ total: 1 })
    unmount()
  })

  it('serializes back-to-back favorite mutations via mutation scope', async () => {
    const order: string[] = []
    let releaseFirst: (() => void) | null = null

    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || '{}')) as { path?: string; favorite?: boolean }
      const tag = `${body.path}:${body.favorite ? 'on' : 'off'}`
      order.push(`start:${tag}`)
      if (body.favorite) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve
        })
      }
      order.push(`end:${tag}`)
      return new Response(
        JSON.stringify({ favorites: body.favorite ? [body.path] : [] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    const { useFavoriteImageMutation } = await import('../query/useWorkLibraryQueries.ts')
    const client = createStudioQueryClient()
    client.setQueryData(studioQueryKeys.library(), { favorites: [], collections: [] })

    let mutateAsyncFn: ((input: { path: string; favorite: boolean }) => Promise<unknown>) | null = null
    function FavHarness() {
      const mutation = useFavoriteImageMutation()
      mutateAsyncFn = mutation.mutateAsync
      return <div data-testid="fav-ready">ok</div>
    }

    const { unmount } = render(
      <QueryClientProvider client={client}>
        <FavHarness />
      </QueryClientProvider>,
    )
    await waitFor(() => expect(screen.getByTestId('fav-ready')).toHaveTextContent('ok'))

    const first = mutateAsyncFn?.({ path: 'a.png', favorite: true })
    const second = mutateAsyncFn?.({ path: 'a.png', favorite: false })

    await waitFor(() => expect(order).toEqual(['start:a.png:on']))
    // 第二次调用必须等第一次完成后才发出，不能并发乱序。
    expect(order).not.toContain('start:a.png:off')

    releaseFirst?.()
    await Promise.all([first, second])

    expect(order).toEqual(['start:a.png:on', 'end:a.png:on', 'start:a.png:off', 'end:a.png:off'])
    expect(
      client.getQueryData<{ favorites: string[] }>(studioQueryKeys.library())?.favorites,
    ).toEqual([])
    unmount()
  })
})

import { QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createStudioQueryClient } from '../query/client.ts'
import { HostStateProvider, useStudioHostState } from '../studio/HostStateContext.tsx'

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
})

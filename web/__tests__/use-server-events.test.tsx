import { render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SseEventEnvelope } from '../../shared/types/events.ts'
import { useServerEvents } from '../hooks/useServerEvents.ts'

function SseProbe({
  onEvent,
  onConnectionChange,
}: {
  onEvent: (ev: SseEventEnvelope) => void
  onConnectionChange: (connected: boolean) => void
}) {
  useServerEvents({ enabled: true, onEvent, onConnectionChange })
  return null
}

describe('useServerEvents', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('connects to /api/events and dispatches parsed SSE envelopes', async () => {
    const encoder = new TextEncoder()
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'id: 1\nevent: connected\ndata: {"seq":1,"type":"connected","timestamp":100,"payload":{"protocolVersion":"2.0.0"}}\n\n',
          ),
        )
        controller.enqueue(
          encoder.encode(
            'id: 2\nevent: library.changed\ndata: {"seq":2,"type":"library.changed","timestamp":200,"payload":{"action":"favorited","paths":["outputs/a.png"]}}\n\n',
          ),
        )
        controller.close()
      },
    })

    globalThis.fetch = vi.fn().mockResolvedValueOnce(
      new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    )

    const events: SseEventEnvelope[] = []
    const states: boolean[] = []
    const { unmount } = render(
      <SseProbe onEvent={(ev) => events.push(ev)} onConnectionChange={(c) => states.push(c)} />,
    )

    await waitFor(() => {
      expect(events).toHaveLength(2)
    })
    expect(events[0]?.type).toBe('connected')
    expect(events[1]?.type).toBe('library.changed')
    expect(states[0]).toBe(true)

    unmount()
  })

  it('schedules only a single reconnect on non-OK HTTP responses (no try/finally double timer)', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = vi.fn().mockResolvedValue(new Response('unavailable', { status: 503 }))
      globalThis.fetch = fetchMock

      const states: boolean[] = []
      const { unmount } = render(
        <SseProbe onEvent={() => {}} onConnectionChange={(c) => states.push(c)} />,
      )

      await vi.advanceTimersByTimeAsync(0)
      expect(fetchMock).toHaveBeenCalledTimes(1)

      // 首次退避 1000ms 后应只触发 1 次重连，而不是 2 次
      await vi.advanceTimersByTimeAsync(1000)
      expect(fetchMock).toHaveBeenCalledTimes(2)

      // 第二次退避 2000ms 后应为第 3 次调用（严格线性单链，无指数级分叉）
      await vi.advanceTimersByTimeAsync(2000)
      expect(fetchMock).toHaveBeenCalledTimes(3)

      unmount()
    } finally {
      vi.useRealTimers()
    }
  })
})

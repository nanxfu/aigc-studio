/**
 * 前端全局 SSE 增量推流订阅 Hook（Wave 1.3）。
 *
 * 使用 resourceFetch 连接 `GET /api/events`（自动带 Bearer Token / 同源 Cookie），
 * 断线时按指数退避自动重连，重连成功后触发 `onReconnect` 以便 TanStack Query
 * 做一次全量状态对齐（防断线期间漏事件）。
 */

import { useEffect, useRef } from 'react'
import type { SseEventEnvelope } from '../../shared/types/events.ts'
import { apiUrl, resourceFetch, routePath } from '../api.ts'

export interface UseServerEventsOptions {
  enabled?: boolean
  onEvent?: (envelope: SseEventEnvelope) => void
  onReconnect?: () => void
  onConnectionChange?: (connected: boolean) => void
}

const INITIAL_BACKOFF_MS = 1000
const MAX_BACKOFF_MS = 15_000

function parseSseBlock(block: string): SseEventEnvelope | null {
  const dataLines: string[] = []
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart())
    }
  }
  if (dataLines.length === 0) return null
  try {
    const parsed = JSON.parse(dataLines.join('\n')) as SseEventEnvelope
    if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') {
      return parsed
    }
  } catch {
    // 忽略损坏单帧，保持连接存活
  }
  return null
}

export function useServerEvents({
  enabled = true,
  onEvent,
  onReconnect,
  onConnectionChange,
}: UseServerEventsOptions = {}) {
  const onEventRef = useRef(onEvent)
  const onReconnectRef = useRef(onReconnect)
  const onConnectionChangeRef = useRef(onConnectionChange)

  onEventRef.current = onEvent
  onReconnectRef.current = onReconnect
  onConnectionChangeRef.current = onConnectionChange

  useEffect(() => {
    if (!enabled) return
    let disposed = false
    let controller: AbortController | null = null
    let backoffMs = INITIAL_BACKOFF_MS
    let hadConnectedOnce = false
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null

    const scheduleReconnect = () => {
      if (disposed) return
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      const delay = backoffMs
      backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2)
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null
        void connect()
      }, delay)
    }

    const connect = async () => {
      if (disposed) return
      controller = new AbortController()
      let url = ''
      try {
        url = apiUrl(routePath('events'))
      } catch {
        return
      }

      try {
        const response = await resourceFetch(url, {
          method: 'GET',
          headers: { accept: 'text/event-stream' },
          signal: controller.signal,
        })
        if (!response.ok || !response.body || typeof response.body.getReader !== 'function') {
          return
        }

        backoffMs = INITIAL_BACKOFF_MS
        onConnectionChangeRef.current?.(true)
        if (hadConnectedOnce) {
          onReconnectRef.current?.()
        }
        hadConnectedOnce = true

        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''

        try {
          while (!disposed) {
            const { value, done } = await reader.read()
            if (done) break
            buffer += decoder.decode(value, { stream: true })
            let boundary = /\r?\n\r?\n/.exec(buffer)
            while (boundary) {
              const block = buffer.slice(0, boundary.index)
              buffer = buffer.slice(boundary.index + boundary[0].length)
              const envelope = parseSseBlock(block)
              if (envelope) onEventRef.current?.(envelope)
              boundary = /\r?\n\r?\n/.exec(buffer)
            }
          }
        } finally {
          try {
            await reader.cancel()
          } catch {}
        }
      } catch {
        // 网络抖动或 AbortController 取消，交给下方重连逻辑
      } finally {
        if (!disposed) {
          onConnectionChangeRef.current?.(false)
          scheduleReconnect()
        }
      }
    }

    void connect()

    return () => {
      disposed = true
      if (reconnectTimer) clearTimeout(reconnectTimer)
      controller?.abort()
    }
  }, [enabled])
}

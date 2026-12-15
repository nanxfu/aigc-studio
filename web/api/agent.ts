/**
 * 创作 Agent SSE 流式对话客户端（POST /api/agent/chat）。
 */

import { apiUrl, resourceFetch } from '../api.ts'
import { missingRoute, optionalRoutePath } from './core.ts'

export interface StreamAgentChatInput {
  messages?: unknown[]
  system?: string
  locale?: string
  presetId?: string
  cfg?: number | string | null
  stage?: { imagePath?: string; [key: string]: unknown } | null
  references?: unknown[]
  exploreBudget?: { maxRounds?: number; maxImages?: number } | null
  pipelineBudget?: { steps?: number } | null
  signal?: AbortSignal
  onEvent?: (event: Record<string, any>) => void
}

export async function streamAgentChat({
  messages,
  system,
  locale,
  presetId,
  cfg,
  stage,
  references,
  exploreBudget,
  pipelineBudget,
  signal,
  onEvent,
}: StreamAgentChatInput = {}) {
  const path = optionalRoutePath('agentChat')
  if (!path) return missingRoute('agentChat')
  const stagePayload =
    stage && typeof stage === 'object' && typeof stage.imagePath === 'string' && stage.imagePath.trim()
      ? stage
      : null
  const referencePayload = Array.isArray(references)
    ? references
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim())
    : []
  const cfgValue = Number(cfg)
  try {
    const res = await resourceFetch(apiUrl(path), {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      signal,
      headers: {
        accept: 'text/event-stream',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        messages: Array.isArray(messages) ? messages : [],
        ...(typeof system === 'string' && system.trim() ? { system } : {}),
        ...(locale === 'en' || locale === 'zh' ? { locale } : {}),
        ...(typeof presetId === 'string' && presetId ? { presetId } : {}),
        ...(cfg !== '' && cfg !== null && cfg !== undefined && Number.isFinite(cfgValue) ? { cfg: cfgValue } : {}),
        ...(stagePayload ? { stage: stagePayload } : {}),
        ...(referencePayload.length > 0 ? { references: referencePayload } : {}),
        ...(exploreBudget && typeof exploreBudget === 'object'
          ? {
              exploreBudget: {
                maxRounds: Number(exploreBudget.maxRounds),
                maxImages: Number(exploreBudget.maxImages),
              },
            }
          : {}),
        ...(pipelineBudget && typeof pipelineBudget === 'object' && Number.isFinite(Number(pipelineBudget.steps))
          ? { pipelineBudget: { steps: Number(pipelineBudget.steps) } }
          : {}),
        stream: true,
      }),
    })
    if (!res.ok) {
      let payload: { error?: { code?: string; message?: string } } | null = null
      try {
        payload = (await res.json()) as { error?: { code?: string; message?: string } }
      } catch {}
      const envelope = payload && payload.error ? payload.error : null
      return {
        ok: false as const,
        status: res.status,
        code: (envelope && envelope.code) || `http_${res.status}`,
        message: (envelope && envelope.message) || `HTTP ${res.status}`,
      }
    }
    const contentType = res.headers?.get?.('content-type') || ''
    if (contentType.includes('application/json') || !res.body || typeof res.body.getReader !== 'function') {
      const data = await res.json().catch(() => null)
      if (data && typeof onEvent === 'function') onEvent({ type: 'done', ...data })
      return { ok: true as const, status: res.status, data }
    }
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let finalDone: Record<string, any> | null = null
    let streamError: Record<string, any> | null = null
    const dispatch = (block: string) => {
      const lines = block.split(/\r?\n/)
      const dataLines: string[] = []
      for (const line of lines) {
        if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
      }
      if (dataLines.length === 0) return
      let event: Record<string, any> | null = null
      try {
        event = JSON.parse(dataLines.join('\n')) as Record<string, any>
      } catch {
        return
      }
      if (!event || typeof event !== 'object') return
      if (event.type === 'done') finalDone = event
      if (event.type === 'error') streamError = event
      if (typeof onEvent === 'function') onEvent(event)
    }
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let match = /\r?\n\r?\n/.exec(buffer)
        while (match) {
          const block = buffer.slice(0, match.index)
          buffer = buffer.slice(match.index + match[0].length)
          dispatch(block)
          match = /\r?\n\r?\n/.exec(buffer)
        }
      }
      buffer += decoder.decode()
      if (buffer.trim()) dispatch(buffer)
    } finally {
      try {
        await reader.cancel()
      } catch {}
      try {
        reader.releaseLock?.()
      } catch {}
    }
    if (streamError) {
      const err = streamError as { code?: string; message?: string }
      return {
        ok: false as const,
        status: res.status,
        code: err.code || 'agent_failed',
        message: err.message || 'Agent failed',
      }
    }
    return { ok: true as const, status: res.status, data: finalDone }
  } catch (cause: unknown) {
    const err = cause as { name?: string; code?: string; message?: string } | null
    const aborted = Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'))
    return {
      ok: false as const,
      status: 0,
      code: aborted ? 'llm_aborted' : 'network',
      message: String((err && err.message) || cause || (aborted ? 'aborted' : 'network error')),
    }
  }
}

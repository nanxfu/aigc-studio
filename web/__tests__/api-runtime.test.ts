import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, apiBaseUrl, apiUrl, authHeaders, request, routePath, unwrapApi } from '../api.ts'
import { bootstrap, desktop } from '../runtime.ts'

describe('web/runtime & web/api', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    delete window.aigcStudio
    delete window.__AIGC_STUDIO__
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it('falls back to browser defaults when no desktop bridge is injected', () => {
    expect(desktop()).toEqual({ platform: 'browser', isElectron: false })
    expect(bootstrap()).toEqual({
      apiBaseUrl: '',
      authToken: '',
      launchTicket: '',
      platform: 'browser',
      native: false,
    })
    expect(apiBaseUrl()).toBe('')
    expect(authHeaders()).toEqual({})
  })

  it('prefers Electron preload bootstrap over injected window bootstrap', () => {
    window.__AIGC_STUDIO__ = {
      apiBaseUrl: 'http://127.0.0.1:9999',
      authToken: 'web-token',
    }
    window.aigcStudio = {
      platform: 'win32',
      isElectron: true,
      bootstrap: {
        apiBaseUrl: 'http://127.0.0.1:5130',
        authToken: 'desktop-token',
        platform: 'win32',
      },
    }

    const info = bootstrap()
    expect(info.apiBaseUrl).toBe('http://127.0.0.1:5130')
    expect(info.authToken).toBe('desktop-token')
    expect(info.native).toBe(true)
    expect(apiUrl('api/state')).toBe('http://127.0.0.1:5130/api/state')
    expect(authHeaders()).toEqual({ authorization: 'Bearer desktop-token' })
  })

  it('resolves known contract routes and throws on unknown routes', () => {
    expect(routePath('state')).toContain('state')
    expect(() => routePath('nonexistentRouteName')).toThrow(/未知路由/)
  })

  it('normalizes HTTP error envelopes and warming 503 responses', async () => {
    window.aigcStudio = {
      platform: 'win32',
      isElectron: true,
      bootstrap: { apiBaseUrl: 'http://127.0.0.1:5130', authToken: 'tok' },
    }
    globalThis.fetch = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: 'bad_input', message: '无效参数' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }),
    )

    const errRes = await request('api/state', { method: 'GET' })
    expect(errRes).toEqual({
      ok: false,
      status: 400,
      code: 'bad_input',
      message: '无效参数',
    })

    globalThis.fetch = vi.fn().mockResolvedValueOnce(new Response('', { status: 503 }))
    const warmingRes = await request('api/state', { method: 'GET' })
    expect(warmingRes.ok).toBe(false)
    if (!warmingRes.ok) {
      expect(warmingRes.code).toBe('warming')
      expect(warmingRes.status).toBe(503)
    }
  })

  it('classifies AbortError as timeout without throwing to UI', async () => {
    const abortErr = new DOMException('aborted', 'AbortError')
    globalThis.fetch = vi.fn().mockRejectedValueOnce(abortErr)

    const res = await request('api/probe', { method: 'POST' })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.code).toBe('timeout')
      expect(res.status).toBe(0)
    }
  })

  it('unwrapApi returns data on success and throws a structured ApiError on failure', () => {
    expect(unwrapApi({ ok: true, status: 200, data: { ready: true } })).toEqual({ ready: true })

    let thrown: unknown = null
    try {
      unwrapApi({ ok: false, status: 400, code: 'bad_input', message: '无效参数' })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ApiError)
    expect(thrown).toMatchObject({ status: 400, code: 'bad_input', message: '无效参数' })
  })
})

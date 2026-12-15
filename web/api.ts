/** Host 接口访问：URL 解析、运行时基址与统一请求出口。 */

import { ROUTES, clientPath } from '../shared/contract.js'

import { bootstrap } from './runtime.ts'

export interface ApiSuccess<T = any> {
  ok: true
  status: number
  data: T
}

export interface ApiFailure {
  ok: false
  status: number
  code: string
  message: string
}

export type ApiResult<T = any> = ApiSuccess<T> | ApiFailure

/**
 * 统一 API 失败异常：TanStack Query 的 queryFn / mutationFn 通过它拿到
 * 可重试、可展示的结构化错误，同时保留 `request()` 原有的结果对象契约。
 */
export class ApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

/**
 * 把 `request()` 的结果对象解包成数据或异常。
 *
 * 只在 Query / Mutation 边界使用；存量调用方继续消费 `ApiResult`，行为不变。
 */
export function unwrapApi<T>(result: ApiResult<T>): T {
  if (result.ok) return result.data
  throw new ApiError(result.status, result.code, result.message)
}

interface StatusError extends Error {
  status?: number
  code?: string
}

/** 一次性启动票据换来的 Bearer Token（只保存在页面内存，不写 localStorage）。 */
let launchToken = ''
let launchPromise: Promise<void> | null = null
let failedLaunchTicket = ''

/** 仅当页面确实持有尚未兑换 / 未失败的一次性票据时，才需要先异步换 Token。 */
function pendingLaunchTicket(): string {
  const runtime = bootstrap()
  if (runtime.authToken || launchToken) return ''
  const ticket = typeof runtime.launchTicket === 'string' ? runtime.launchTicket.trim() : ''
  return ticket && failedLaunchTicket !== ticket ? ticket : ''
}

/** 本地服务基址：桌面端 / 直连服务注入非空时优先；浏览器开发态为空（同源 + Vite 代理）。 */
export function apiBaseUrl(): string {
  const value = bootstrap().apiBaseUrl
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 相对路径 → 绝对 URL。
 *
 * 运行时基址非空时以它为根（Electron 注入 `http://127.0.0.1:<port>`），
 * 为空时回落到 `document.baseURI`。
 */
export function apiUrl(relative: string): string {
  const base = apiBaseUrl()
  const root = base ? `${base.replace(/\/+$/, '')}/` : document.baseURI
  return new URL(relative, root).toString()
}

/**
 * 按契约名取客户端请求路径（返回值与改造前的相对路径同形，查询串由调用方拼接）。
 * 路径唯一来源是 shared/contract.js 的 ROUTES。
 */
export function routePath(name: string): string {
  const route = (ROUTES as Record<string, { method: string; path: string } | undefined>)[name]
  if (!route) throw new Error(`未知路由：${name}`)
  return clientPath(route)
}

/**
 * 浏览器直连态：用 index.html 注入的一次性票据换取 Bearer Token。
 *
 * Electron 由 preload 直接提供 Token；Vite 开发态由代理注入请求头，两者都会在这里
 * 直接返回。票据换到 Token 后只驻留页面内存，刷新页面会拿到新票据。
 */
export async function ensureAuthToken(): Promise<void> {
  const ticket = pendingLaunchTicket()
  if (!ticket) return
  if (!launchPromise) {
    launchPromise = (async () => {
      const response = await fetch(apiUrl(routePath('launch')), {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ ticket }),
      })
      const payload = (await response.json().catch(() => null)) as {
        token?: unknown
        error?: { message?: string; code?: string }
      } | null
      const token = response.ok && payload && typeof payload.token === 'string' ? payload.token : ''
      if (!token) {
        const error: StatusError = new Error(
          payload?.error?.message || `启动票据兑换失败（HTTP ${response.status}）`,
        )
        error.status = response.status
        error.code = typeof payload?.error?.code === 'string' ? payload.error.code : ''
        throw error
      }
      launchToken = token
    })()
      .catch((error: StatusError) => {
        const status = Number(error?.status)
        const retryable =
          !Number.isFinite(status) || status === 408 || status === 429 || status >= 500
        if (!retryable) failedLaunchTicket = ticket
      })
      .finally(() => {
        launchPromise = null
      })
  }
  await launchPromise
}

/** 本地服务鉴权头：Bootstrap / 启动票据里有 Token 时才附加（Vite 开发态由代理注入）。 */
export function authHeaders(): Record<string, string> {
  const token = bootstrap().authToken || launchToken
  return token ? { authorization: `Bearer ${token}` } : {}
}

/** 同源资源读取（图片 / SVG / JSON / GLB）：统一带鉴权与同源 Cookie。 */
export async function resourceFetch(url: string, init: RequestInit = {}): Promise<Response> {
  if (pendingLaunchTicket()) await ensureAuthToken()
  return fetch(url, {
    cache: 'no-store',
    credentials: 'same-origin',
    ...init,
    headers: {
      ...authHeaders(),
      ...(init && init.headers ? (init.headers as Record<string, string>) : {}),
    },
  })
}

/**
 * 统一请求出口：所有 fetch 都包在 try/catch 里，永远返回结果对象，
 * 不把异常抛到 React 渲染层。网络失败只更新提示，界面保持可用。
 */
export async function request<T = any>(
  relative: string,
  init?: RequestInit,
): Promise<ApiResult<T>> {
  try {
    if (pendingLaunchTicket()) await ensureAuthToken()
    const res = await fetch(apiUrl(relative), {
      cache: 'no-store',
      credentials: 'same-origin',
      ...init,
      headers: {
        accept: 'application/json',
        ...(init && init.body ? { 'content-type': 'application/json' } : {}),
        ...authHeaders(),
        ...(init && init.headers ? (init.headers as Record<string, string>) : {}),
      },
    })
    let payload: any = null
    try {
      payload = await res.json()
    } catch {
      payload = null
    }
    if (!res.ok) {
      const envelope = payload && payload.error ? payload.error : null
      return {
        ok: false,
        status: res.status,
        // 远端 daemon 未就绪时 Host 回 503；没有明确错误码就按可重试的 warming 处理。
        code:
          envelope && envelope.code
            ? envelope.code
            : res.status === 503
              ? 'warming'
              : `http_${res.status}`,
        message: envelope && envelope.message ? envelope.message : `HTTP ${res.status}`,
      }
    }
    return { ok: true, status: res.status, data: payload as T }
  } catch (cause: unknown) {
    const err = cause as { name?: string; code?: string; message?: string } | null
    // 调用方用 AbortController 主动取消（例如探测超时）时单独归类，便于界面提示。
    const aborted = Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'))
    return {
      ok: false,
      status: 0,
      code: aborted ? 'timeout' : 'network',
      message: String((err && err.message) || cause || (aborted ? 'aborted' : 'network error')),
    }
  }
}

export type FeedbackCategory = 'bug' | 'feature' | 'other'

export interface FeedbackClientContext {
  view?: string
  provider?: string
  presetId?: string
  sessionState?: string
  lastErrorCode?: string
  errorKind?: string
  panelMode?: string
  mediaType?: string
}

export interface FeedbackPayload {
  category: FeedbackCategory
  message: string
  contact?: string
  includeDiagnostics: boolean
  clientContext?: FeedbackClientContext
}

export interface FeedbackResponse {
  ok: boolean
  dryRun?: boolean
  deduplicated?: boolean
  skipped?: boolean
  error?: { code?: string; message?: string }
}

/** 提交应用内用户反馈到 Host `/api/feedback`。 */
export function submitFeedback(payload: FeedbackPayload): Promise<ApiResult<FeedbackResponse>> {
  return request<FeedbackResponse>(routePath('feedback'), {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

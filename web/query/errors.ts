/**
 * Mutation / Query 错误窄化。
 *
 * `unwrapApi` 抛 `ApiError`，但 `fetch` 自身抛出的 `TypeError`、调用方 AbortController
 * 抛出的 `AbortError` 也会走到 `onError`。统一在这里归一成 `{ code, message }`，
 * 保证传给 `ui.fail` 的两个字段永远是非空字符串。
 */
import { ApiError } from '../api.ts'

export interface NormalizedError {
  code: string
  message: string
}

interface ErrorLike {
  name?: unknown
  code?: unknown
  message?: unknown
}

export function normalizeError(error: unknown, fallbackCode = 'internal_error'): NormalizedError {
  if (error instanceof ApiError) {
    return { code: error.code || fallbackCode, message: error.message || '' }
  }
  if (error instanceof Error) {
    const name = error.name
    const code = name === 'AbortError' ? 'timeout' : fallbackCode
    return { code, message: error.message || '' }
  }
  if (error && typeof error === 'object') {
    const shape = error as ErrorLike
    const code = typeof shape.code === 'string' && shape.code ? shape.code : fallbackCode
    const message =
      typeof shape.message === 'string' ? shape.message : typeof error === 'string' ? error : ''
    return { code, message }
  }
  if (typeof error === 'string' && error) {
    return { code: fallbackCode, message: error }
  }
  return { code: fallbackCode, message: '' }
}

/**
 * Host 可能回 HTTP 200 + `{ ok: false, error }`。这类响应在 `request()` 里是成功，
 * 但业务上必须按失败处理，否则页面会把「没保存」渲染成「已保存」。
 */
export function businessFailureOf(payload: unknown): NormalizedError | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  // 部分端点（session 启停）把业务错误挂在 `session.error` 上，而不是顶层 `error`。
  const shape = payload as {
    ok?: unknown
    error?: unknown
    session?: { error?: unknown } | null
  }
  if (shape.ok !== false) return null
  const error = shape.error ?? (shape.session && typeof shape.session === 'object' ? shape.session.error : null)
  if (error && typeof error === 'object') {
    const nested = error as { code?: unknown; message?: unknown }
    return {
      code: typeof nested.code === 'string' && nested.code ? nested.code : 'internal_error',
      message: typeof nested.message === 'string' ? nested.message : '',
    }
  }
  return {
    code: 'internal_error',
    message: typeof error === 'string' ? error : '',
  }
}

/** 业务失败或形状不合法时抛 `ApiError`，供 mutation 的 `onError` 统一处理。 */
export function assertBusinessSuccess<T>(data: T): T {
  const failure = businessFailureOf(data)
  if (failure) throw new ApiError(200, failure.code, failure.message)
  return data
}

export interface ResultEnvelope {
  ok: boolean
  status?: number
  code?: string
  message?: string
}

/**
 * 资源层有两个家族：`request()` 的 `ApiResult<T>`，以及 `localModels` / `workshop`
 * 这类在 `{ ok, ...domain }` 上自建的成功形状。两者都只用 `ok` 判成败，
 * 这里统一抛 `ApiError`，让 Query / Mutation 的 retry 与 onError 走同一条路。
 */
export function assertOk<T extends ResultEnvelope>(result: T): T & { ok: true } {
  if (!result || result.ok !== true) {
    const status = result && Number.isFinite(Number(result.status)) ? Number(result.status) : 0
    throw new ApiError(
      status,
      (result && typeof result.code === 'string' && result.code) || 'internal_error',
      (result && typeof result.message === 'string' && result.message) || '',
    )
  }
  return result as T & { ok: true }
}

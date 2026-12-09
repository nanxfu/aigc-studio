/**
 * Kaggle / Colab 直连登录的兼容外壳。
 *
 * 轮询、会话代号与超时判定都已迁到 `web/query/useLoginQueries.ts`：
 *  - 轮询由 `refetchInterval` 按 `pending && 未超时` 驱动，页面隐藏自动停表；
 *  - 会话代号由 cache key 的 `nonce` 承担，`reset()` 换 nonce 即开新槽位。
 *
 * 对外仍是 `{ login, pending, busy, errorKey, codeErrorKey, start, cancel, submit, reset }`，
 * `DirectLoginCard` 与组合层不需要改。
 */

import React from 'react'

import { ApiError } from '../../api.ts'
import {
  isLoginPending,
  loginFailureKey,
  loginTimedOut,
  validateLoginCode,
} from '../../logic/kaggleLogin.js'
import {
  type LoginProvider,
  type LoginView,
  useCancelLoginMutation,
  useLoginQuery,
  useStartLoginMutation,
  useSubmitLoginCodeMutation,
} from '../../query/useLoginQueries.ts'
import { emptyLoginView } from '../../logic/kaggleLogin.js'

const NETWORK_ERROR_KEY = 'studio.guidance.auth.reason.network'
const REQUEST_ERROR_KEY = 'studio.guidance.auth.reason.request'
const UNAVAILABLE_ERROR_KEY = 'studio.guidance.auth.reason.unavailable'
const TIMEOUT_ERROR_KEY = 'studio.guidance.auth.reason.timeout'

export interface LoginShellOptions {
  t?: (key: string) => string
  ui?: { showToast?: (text: string) => void } | null
  onDone?: ((view: LoginView) => void) | null
}

export interface LoginShell {
  login: LoginView
  pending: boolean
  busy: boolean
  errorKey: string
  codeErrorKey: string
  start: () => Promise<void>
  cancel: () => Promise<void>
  submit: (raw: string) => Promise<boolean>
  reset: () => void
}

function failureKeyOf(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 404 || error.code === 'http_404') return UNAVAILABLE_ERROR_KEY
    if (error.code === 'network') return NETWORK_ERROR_KEY
    return REQUEST_ERROR_KEY
  }
  return REQUEST_ERROR_KEY
}

function useLoginShell(provider: LoginProvider, options: LoginShellOptions = {}): LoginShell {
  const { t, ui, onDone } = options
  const [nonce, setNonce] = React.useState(0)
  // 登录只在用户真正发起后才需要轮询：未开始时完全不打 Host（旧实现也是点击才轮询）。
  const [armed, setArmed] = React.useState(false)
  const [errorKey, setErrorKey] = React.useState('')
  const [codeErrorKey, setCodeErrorKey] = React.useState('')
  const startedAtRef = React.useRef(0)
  const onDoneRef = React.useRef(onDone)
  onDoneRef.current = onDone

  const query = useLoginQuery(provider, { nonce, enabled: armed })
  const startMutation = useStartLoginMutation(provider)
  const cancelMutation = useCancelLoginMutation(provider)
  const submitMutation = useSubmitLoginCodeMutation(provider)

  const login = query.data?.view ?? emptyLoginView()
  const toast = (key: string) => {
    if (ui && typeof ui.showToast === 'function') ui.showToast(typeof t === 'function' ? t(key) : key)
  }
  const toastRef = React.useRef(toast)
  toastRef.current = toast
  const loginRef = React.useRef(login)
  loginRef.current = login

  // 终态 → onDone：只对「本次会话的 done」触发一次，轮询拿到同一个 done 不会重复回调。
  const doneRef = React.useRef('')
  React.useEffect(() => {
    if (login.state !== 'done') return
    const stamp = `${login.finishedAt || ''}:${login.username || ''}`
    if (doneRef.current === stamp) return
    doneRef.current = stamp
    toastRef.current('studio.guidance.auth.loginDone')
    onDoneRef.current?.(loginRef.current)
  }, [login.state, login.finishedAt, login.username])

  // 客户端超时兜底：pending 超过契约时限就停表并落到 failed（宿主挂住时不至于永远转圈）。
  const timedOut = query.data ? loginTimedOut(query.data.startedAtMs, Date.now()) : false
  React.useEffect(() => {
    if (!timedOut || login.state !== 'pending') return
    setErrorKey(TIMEOUT_ERROR_KEY)
  }, [timedOut, login.state])

  const start = React.useCallback(async () => {
    if (startMutation.isPending) return
    setErrorKey('')
    setCodeErrorKey('')
    setArmed(true)
    startedAtRef.current = Date.now()
    try {
      await startMutation.mutateAsync({ nonce })
    } catch (error) {
      setErrorKey(failureKeyOf(error))
      toastRef.current(failureKeyOf(error))
    }
  }, [nonce, startMutation])

  const cancel = React.useCallback(async () => {
    if (cancelMutation.isPending) return
    setErrorKey('')
    setCodeErrorKey('')
    try {
      await cancelMutation.mutateAsync({ nonce })
      toastRef.current('studio.guidance.auth.cancelled')
    } catch (error) {
      // 取消失败也把本地收敛成 cancelled：宿主可能已经不认识了，再转圈没有意义。
      setErrorKey(failureKeyOf(error))
      setNonce((value) => value + 1)
    }
  }, [cancelMutation, nonce])

  const submit = React.useCallback(
    async (raw: string) => {
      const check = validateLoginCode(raw)
      if (!check.ok) {
        setCodeErrorKey(check.message)
        return false
      }
      setCodeErrorKey('')
      if (submitMutation.isPending) return false
      try {
        await submitMutation.mutateAsync({ code: check.code, nonce })
        return true
      } catch (error) {
        setErrorKey(failureKeyOf(error))
        toastRef.current(failureKeyOf(error))
        return false
      }
    },
    [nonce, submitMutation],
  )

  const reset = React.useCallback(() => {
    setNonce((value) => value + 1)
    setArmed(false)
    setErrorKey('')
    setCodeErrorKey('')
    doneRef.current = ''
    startedAtRef.current = 0
  }, [])

  const busy = startMutation.isPending || cancelMutation.isPending || submitMutation.isPending
  return {
    login,
    pending: busy || isLoginPending(login),
    busy,
    errorKey: errorKey || loginFailureKey(login),
    codeErrorKey,
    start,
    cancel,
    submit,
    reset,
  }
}

export function useOAuthLogin(options: LoginShellOptions & { api?: LoginProvider } = {}): LoginShell {
  return useLoginShell(options.api === 'colab' ? 'colab' : 'kaggle', options)
}

export function useKaggleLogin(options: LoginShellOptions = {}): LoginShell {
  return useLoginShell('kaggle', options)
}

export function useColabLogin(options: LoginShellOptions = {}): LoginShell {
  return useLoginShell('colab', options)
}

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError } from '../api.ts'
import {
  cancelColabLogin,
  cancelKaggleLogin,
  fetchColabLogin,
  fetchKaggleLogin,
  startColabLogin,
  startKaggleLogin,
  submitColabLoginCode,
  submitKaggleLoginCode,
} from '../api/providers.ts'
import { KAGGLE_LOGIN } from '../../shared/contract.js'
import {
  emptyLoginView,
  isLoginPending,
  loginViewOf,
  normalizeLoginView,
} from '../logic/kaggleLogin.js'
import { studioQueryKeys } from './keys.ts'

export interface LoginView {
  state: string
  mode: string
  url: string | null
  message: string | null
  username: string | null
  startedAt: string | null
  finishedAt: string | null
  [key: string]: unknown
}

export type LoginProvider = 'kaggle' | 'colab'

const API = {
  kaggle: {
    fetch: fetchKaggleLogin,
    start: startKaggleLogin,
    cancel: cancelKaggleLogin,
    submitCode: submitKaggleLoginCode,
  },
  colab: {
    fetch: fetchColabLogin,
    start: startColabLogin,
    cancel: cancelColabLogin,
    submitCode: submitColabLoginCode,
  },
} as const

export interface LoginSnapshot {
  view: LoginView
  /** 本地起点（毫秒）：超时判定读它，不依赖宿主时钟。 */
  startedAtMs: number
}

/**
 * 登录会话（GET kaggle|colab login）。
 *
 * 轮询条件完全由数据决定：pending 且本地未超时才继续，`refetchIntervalInBackground: false`
 * 保证页面隐藏时停表。会话代号（旧实现的 sessionRef）由 cache key 里的 `nonce` 承担：
 * `reset()` 换 nonce 即开一个全新槽位，旧轮询不会再写回。
 */
export function useLoginQuery(
  provider: LoginProvider,
  { nonce = 0, enabled = true }: { nonce?: number; enabled?: boolean } = {},
) {
  return useQuery<LoginSnapshot, ApiError>({
    queryKey: studioQueryKeys.login(provider, nonce),
    enabled,
    queryFn: async ({ client, queryKey }) => {
      const result = await API[provider].fetch()
      if (!result.ok) {
        throw new ApiError(result.status, result.code, result.message)
      }
      // 轮询中的回包共用第一次的本地起点：超时按「本次登录开始时刻」算，不随每次回包重置。
      const previous = client.getQueryData<LoginSnapshot>(queryKey)
      const view = loginViewOf(result)
      if (!view) throw new ApiError(0, 'invalid_response', 'Invalid login response')
      if (previous && isLoginPending(previous.view) && isLoginPending(view)) {
        return { view, startedAtMs: previous.startedAtMs }
      }
      return { view, startedAtMs: isLoginPending(view) ? previous?.startedAtMs || Date.now() : 0 }
    },
    refetchInterval: (query) => {
      const snapshot = query.state.data
      if (!snapshot || !isLoginPending(snapshot.view)) return false
      const elapsed = Date.now() - snapshot.startedAtMs
      return elapsed >= KAGGLE_LOGIN.timeoutMs ? false : KAGGLE_LOGIN.pollMs
    },
    refetchIntervalInBackground: false,
    staleTime: 0,
    retry: 1,
  })
}

/** 开始登录：成功后把新视图写回当前槽位，轮询随即接管。 */
export function useStartLoginMutation(provider: LoginProvider) {
  const queryClient = useQueryClient()
  return useMutation<LoginView, ApiError, { nonce: number }>({
    scope: { id: `studio:login:${provider}` },
    mutationFn: async () => {
      const result = await API[provider].start()
      const view = loginViewOf(result)
      if (!view) {
        throw new ApiError(
          result.status ?? 0,
          result.ok ? 'invalid_response' : result.code,
          result.ok ? 'Invalid login response' : result.message,
        )
      }
      return view
    },
    onSuccess: (view, variables) => {
      queryClient.setQueryData(studioQueryKeys.login(provider, variables.nonce), {
        view,
        startedAtMs: Date.now(),
      })
    },
  })
}

/** 取消登录：本地收敛成 cancelled，即使宿主回包缺失也不再轮询。 */
export function useCancelLoginMutation(provider: LoginProvider) {
  const queryClient = useQueryClient()
  return useMutation<LoginView, ApiError, { nonce: number }>({
    scope: { id: `studio:login:${provider}` },
    mutationFn: async () => {
      const result = await API[provider].cancel()
      const view = loginViewOf(result)
      if (view && view.state === 'cancelled') return view
      return { ...(view || emptyLoginView()), state: 'cancelled', message: null, finishedAt: new Date().toISOString() }
    },
    onSuccess: (view, variables) => {
      queryClient.setQueryData(studioQueryKeys.login(provider, variables.nonce), {
        view,
        startedAtMs: 0,
      })
    },
  })
}

/** 提交授权码：仍 pending 时继续轮询，终态直接写回。 */
export function useSubmitLoginCodeMutation(provider: LoginProvider) {
  const queryClient = useQueryClient()
  return useMutation<LoginView, ApiError, { code: string; nonce: number }>({
    scope: { id: `studio:login:${provider}` },
    mutationFn: async ({ code }) => {
      const result = await API[provider].submitCode(code)
      const view = loginViewOf(result)
      if (!view) {
        throw new ApiError(
          result.status ?? 0,
          result.ok ? 'invalid_response' : result.code,
          result.ok ? 'Invalid login response' : result.message,
        )
      }
      return view
    },
    onSuccess: (view, variables) => {
      queryClient.setQueryData<LoginSnapshot>(
        studioQueryKeys.login(provider, variables.nonce),
        (prev) => ({
          view,
          startedAtMs: prev && isLoginPending(view) ? prev.startedAtMs : 0,
        }),
      )
    },
  })
}

export { normalizeLoginView, isLoginPending }

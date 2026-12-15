/**
 * 来源保存串行化，所有执行入口等待同一份保存结果。
 *
 * 旧实现用 `pendingRef` 排队 + `sequenceRef` 判「最新一次」；两者都由 TanStack Query
 * 的 mutation `scope` 承担：同 scope 的 mutation 依次执行，每次拿到的是它自己的结果，
 * 不需要手动丢弃过期回包。
 */

import React from 'react'

import { PROVIDERS, SETTINGS, VAST } from '../../../shared/contract.js'
import { useVastSessionModeMutation, useSwitchProviderMutation } from '../../query/useComputeMutations.ts'
import { normalizeError } from '../../query/errors.ts'

export interface ProviderSelectionDeps {
  host: any
  ui: any
}

export interface ProviderSelection {
  switchProvider: (target: string) => Promise<boolean>
  /** 保存失败或来源不匹配时返回空串（调用方按 falsy 处理，与旧实现返回 null 等价）。 */
  waitForProvider: (expected?: string) => Promise<string>
  setVastSessionMode: (target: string) => Promise<boolean>
  saving: boolean
}

export function useProviderSelection({ host, ui }: ProviderSelectionDeps): ProviderSelection {
  const switchMutation = useSwitchProviderMutation()
  const vastModeMutation = useVastSessionModeMutation()
  const committedRef = React.useRef<string>(host.state?.provider || SETTINGS.defaultProvider)
  if (!switchMutation.isPending && host.state?.provider) committedRef.current = host.state.provider

  const switchProvider = React.useCallback(
    async (target: string) => {
      if (!SETTINGS.providers.includes(target)) return false
      if (target === committedRef.current) return true
      const previous = committedRef.current
      // 乐观写入：胶囊立刻反映目标来源；失败时回滚到保存前的值。
      host.mutate((prev: any) => (prev ? { ...prev, provider: target } : prev))
      try {
        await switchMutation.mutateAsync({ provider: target })
        committedRef.current = target
        await host.refresh()
        return true
      } catch (cause) {
        const failure = normalizeError(cause)
        host.mutate((prev: any) => (prev ? { ...prev, provider: previous } : prev))
        ui.fail(failure.code, failure.message)
        return false
      }
    },
    [host, switchMutation, ui],
  )

  const waitForProvider = React.useCallback(
    async (expected?: string) => {
      const provider = committedRef.current
      if (expected && expected !== provider) return ''
      const state = host.state
      const active = state?.session?.provider === provider &&
        ['provisioning', 'connecting', 'warming', 'ready'].includes(state.session.state)
      const configured = Array.isArray(state?.configuredProviders)
        ? state.configuredProviders.includes(provider) : null
      const precheck = Object.hasOwn(PROVIDERS, provider)
        ? PROVIDERS[provider as keyof typeof PROVIDERS].authPrecheck
        : 'none'
      const missing = precheck === 'configured'
        ? configured === false && state?.probe?.auth?.ok !== true
        : precheck === 'colab' && state?.colabAuth?.authorized === false
      if (!active && missing) {
        ui.openSettings(null, 'compute', { provider })
        return ''
      }
      return provider
    },
    [host, ui],
  )

  const setVastSessionMode = React.useCallback(
    async (target: string) => {
      if (!VAST.sessionModeIds.includes(target)) return false
      const prevMode = host.state?.vast?.sessionMode || VAST.defaultSessionMode
      if (target === prevMode) return true
      host.mutate((prev: any) =>
        prev && prev.vast ? { ...prev, vast: { ...prev.vast, sessionMode: target } } : prev,
      )
      try {
        await vastModeMutation.mutateAsync({ sessionMode: target })
        await host.refresh()
        return true
      } catch (cause) {
        const failure = normalizeError(cause)
        host.mutate((prev: any) =>
          prev && prev.vast ? { ...prev, vast: { ...prev.vast, sessionMode: prevMode } } : prev,
        )
        ui.fail(failure.code, failure.message)
        return false
      }
    },
    [host, vastModeMutation, ui],
  )

  return {
    switchProvider,
    waitForProvider,
    setVastSessionMode,
    saving: switchMutation.isPending || vastModeMutation.isPending,
  }
}

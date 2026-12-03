/**
 * Studio host-state boundary.
 *
 * The top-level Studio shell owns one host subscription and exposes it through
 * this context. Hooks mounted directly in tests (without the shell) fall back to
 * the same singleton store, so there is still only one /api/state request loop.
 */

import React from 'react'

import { useHostState } from '../hooks/useHostState.js'

export const HostStateContext = React.createContext(null)

export function HostStateProvider({ children, background = true }) {
  const host = useHostState({ background })
  return React.createElement(HostStateContext.Provider, { value: host }, children)
}

export function useStudioHostState(options = {}) {
  const context = React.useContext(HostStateContext)
  const fallback = useHostState({
    ...options,
    enabled: !context && options.enabled !== false,
  })
  return context || fallback
}

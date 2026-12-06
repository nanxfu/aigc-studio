/**
 * Studio host-state boundary (TanStack Query + SSE driven).
 *
 * The top-level Studio shell mounts one SSE event bridge (`useStudioEventSync`)
 * and exposes the TanStack Query backed host state snapshot via context,
 * completely eliminating periodic `/api/state` polling.
 */

import { QueryClientContext, QueryClientProvider } from '@tanstack/react-query'
import React, { type ReactNode } from 'react'
import { studioQueryClient } from '../query/client.ts'
import { type UseHostStateQueryResult, useHostStateQuery } from '../query/useHostStateQuery.ts'
import { useStudioEventSync } from '../query/useStudioEventSync.ts'

export const HostStateContext = React.createContext<UseHostStateQueryResult | null>(null)

function HostStateInner({ children }: { children: ReactNode }) {
  useStudioEventSync({ enabled: true })
  const host = useHostStateQuery({ enabled: true })
  return <HostStateContext.Provider value={host}>{children}</HostStateContext.Provider>
}

export function HostStateProvider({
  children,
}: {
  children: ReactNode
  background?: boolean
}) {
  const existingClient = React.useContext(QueryClientContext)
  if (!existingClient) {
    return (
      <QueryClientProvider client={studioQueryClient}>
        <HostStateInner>{children}</HostStateInner>
      </QueryClientProvider>
    )
  }
  return <HostStateInner>{children}</HostStateInner>
}

export function useStudioHostState(
  options: { enabled?: boolean; background?: boolean } = {},
): UseHostStateQueryResult {
  const context = React.useContext(HostStateContext)
  const existingClient = React.useContext(QueryClientContext)
  const fallbackEnabled = !context && Boolean(existingClient) && options.enabled !== false
  const fallback = useHostStateQuery({ enabled: fallbackEnabled })
  return context || fallback
}

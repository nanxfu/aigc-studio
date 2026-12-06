import React, { type ReactNode } from 'react'

export interface StudioContextValue {
  t: (key: string, vars?: Record<string, unknown>) => string
  isEn: boolean
  ui: Record<string, any>
  compute: Record<string, any>
  form: Record<string, any>
  chat: Record<string, any>
  library: Record<string, any>
  imageTool: Record<string, any>
  guidance: Record<string, any>
  actions: Record<string, any>
}

export const StudioContext = React.createContext<StudioContextValue | null>(null)

export function StudioProvider({
  value,
  children,
}: {
  value: StudioContextValue
  children: ReactNode
}) {
  return <StudioContext.Provider value={value}>{children}</StudioContext.Provider>
}

export function useOptionalStudioContext(): StudioContextValue | null {
  return React.useContext(StudioContext)
}

export function useStudioContext(): StudioContextValue {
  const ctx = React.useContext(StudioContext)
  if (!ctx) {
    throw new Error('useStudioContext must be used inside <StudioProvider>')
  }
  return ctx
}

export function useStudioUi() {
  return useStudioContext().ui
}

export function useStudioCompute() {
  return useStudioContext().compute
}

export function useStudioForm() {
  return useStudioContext().form
}

export function useStudioLibrary() {
  return useStudioContext().library
}

export function useStudioActions() {
  return useStudioContext().actions
}

export function useStudioGuidanceSlice() {
  return useStudioContext().guidance
}

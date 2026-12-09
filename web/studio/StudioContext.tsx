import React, { type ReactNode } from 'react'

export interface StudioUiSlice {
  view: 'studio' | 'gallery' | 'workshop'
  panelMode: 'form' | 'chat' | 'mesh3d'
  zoom: boolean
  compareOpen: boolean
  draggingWork: { path?: string; entry?: unknown } | null
  toast: {
    id?: number
    text: string
    tone?: string
    action?: { label: string; onClick: () => void } | null
    durationMs?: number
  } | null
  error: { code: string; message?: string; id?: number } | null
  advancedOpen: boolean
  negativeOpen: boolean
  queueOpen: boolean
  logsOpen: boolean
  settingsOpen: boolean
  settingsTab: string
  promptCompareOpen: boolean
  handoffReceipt: { model?: string; count?: number; ratio?: string; cross?: boolean } | null
  modelPickerRequest: { presetId?: string; variantId?: string } | null
  dismissed: string
  setView: (view: StudioUiSlice['view']) => void
  setPanelMode: (mode: StudioUiSlice['panelMode']) => void
  setZoom: (open: boolean) => void
  setCompareOpen: (open: boolean) => void
  setDraggingWork: (work: StudioUiSlice['draggingWork']) => void
  setError: (
    next: StudioUiSlice['error'] | ((prev: StudioUiSlice['error']) => StudioUiSlice['error']),
  ) => void
  showToast: (text: string, toneOrOptions?: unknown) => void
  dismissToast: () => void
  fail: (code?: string, message?: string) => void
  dismissGuidance: (key?: string) => void
  isGuidanceDismissed: (key?: string) => boolean
  openLogs: (trigger?: EventTarget | null) => void
  closeLogs: () => void
  openSettings: (
    trigger?: EventTarget | null,
    tab?: string,
    target?: { provider?: string } | null,
  ) => void
  closeSettings: () => void
  openPromptCompare: (trigger?: EventTarget | null) => void
  closePromptCompare: () => void
  setQueueOpen: (open: boolean) => void
  openModelPicker: (presetId?: string, variantId?: string) => void
  clearModelPickerRequest: () => void
  copyText: (text: string, okKey: string) => Promise<void>
  copyPath: (path: string) => Promise<void>
  showHandoffReceipt: (receipt: {
    model?: string
    count?: number
    ratio?: string
    cross?: boolean
  }) => void
  dismissHandoffReceipt: () => void
  [key: string]: unknown
}

export interface StudioComputeSlice {
  provider?: string
  session?: { state?: string; provider?: string; presetId?: string; error?: unknown } | null
  sessionState?: string
  presets?: Record<string, unknown>[]
  pendingJobs?: Record<string, unknown>[]
  queueJobs?: Record<string, unknown>[]
  retainedJobs?: Record<string, unknown>[]
  activeJob?: Record<string, unknown> | null
  status?: { label?: string; tone?: string; ready?: boolean }
  busy?: string
  refreshState?: () => void
  [key: string]: unknown
}

export interface StudioFormSlice {
  form: Record<string, unknown>
  creationMode?: string
  patchForm: (patch: Record<string, unknown>) => void
  selectPreset: (preset: unknown, options?: unknown) => void
  [key: string]: unknown
}

export interface StudioLibrarySlice {
  items?: Record<string, unknown>[]
  gallery?: Record<string, unknown>[]
  favorites?: string[]
  collections?: Record<string, unknown>[]
  selected?: { image?: { path?: string } | null; item?: unknown } | null
  selectedPath?: string
  workspaceMode?: string
  hasMore?: boolean
  loadingMore?: boolean
  historyLoading?: boolean
  loadHistory?: () => Promise<unknown>
  loadMore?: () => Promise<unknown>
  loadTree?: (root: string) => Promise<unknown>
  [key: string]: unknown
}

export interface StudioContextValue {
  t: (key: string, vars?: Record<string, unknown>) => string
  isEn: boolean
  ui: StudioUiSlice
  compute: StudioComputeSlice
  form: StudioFormSlice
  chat: { [key: string]: unknown }
  library: StudioLibrarySlice
  imageTool: { [key: string]: unknown }
  guidance: { kind?: string; surface?: string; key?: string; [key: string]: unknown }
  actions: { [key: string]: unknown }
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

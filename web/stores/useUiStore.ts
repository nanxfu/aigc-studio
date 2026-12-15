import { create } from 'zustand'

export type StudioDrawer = 'settings' | 'logs' | 'queue' | 'gallery' | 'onboarding' | 'models'
export type StudioView = 'studio' | 'gallery' | 'workshop'
export type RailPanelMode = 'form' | 'chat' | 'mesh3d'
export type ThemePreference = 'light' | 'dark' | 'system'
export type SkinPreference = 'studio' | 'warm-paper' | 'safelight' | 'archive'
export type ToastTone = 'neutral' | 'success' | 'error'

export interface UiToastAction {
  label: string
  onClick: () => void
}

export interface UiToast {
  id: number
  text: string
  tone: ToastTone
  action: UiToastAction | null
  durationMs: number
}

export interface UiError {
  code: string
  message: string
  id: number
}

export interface HandoffReceipt {
  id: number
  model?: string
  count?: number
  ratio?: string
  cross?: boolean
}

export interface ModelPickerRequest {
  presetId?: string
  variantId?: string
}

export interface DraggingWork {
  path: string
  entry: unknown
}

export interface SettingsTarget {
  provider?: string
}

export type FeedbackCategory = 'bug' | 'feature' | 'other'

export interface FeedbackContext {
  category?: FeedbackCategory
  view?: string
  provider?: string
  presetId?: string
  sessionState?: string
  lastErrorCode?: string
  errorKind?: string
  panelMode?: string
  mediaType?: string
}

export interface UiStoreState {
  view: StudioView
  panelMode: RailPanelMode
  advancedOpen: boolean
  negativeOpen: boolean
  theme: ThemePreference
  skin: SkinPreference
  lang: string
  zoomOpen: boolean
  compareOpen: boolean
  queueOpen: boolean
  logsOpen: boolean
  settingsOpen: boolean
  settingsTab: string
  settingsTarget: SettingsTarget | null
  promptCompareOpen: boolean
  feedbackOpen: boolean
  feedbackContext: FeedbackContext | null
  modelPickerRequest: ModelPickerRequest | null
  draggingWork: DraggingWork | null
  toast: UiToast | null
  handoffReceipt: HandoffReceipt | null
  error: UiError | null
  guidanceDismissedIds: string[]

  setView: (view: StudioView) => void
  setPanelMode: (mode: RailPanelMode) => void
  setAdvancedOpen: (open: boolean) => void
  toggleAdvancedOpen: () => void
  setNegativeOpen: (open: boolean) => void
  setTheme: (theme: ThemePreference) => void
  setSkin: (skin: SkinPreference) => void
  setLang: (lang: string) => void
  setZoomOpen: (open: boolean) => void
  setCompareOpen: (open: boolean) => void
  setQueueOpen: (open: boolean) => void
  setLogsOpen: (open: boolean) => void
  openSettings: (tab: string, target?: SettingsTarget | null) => void
  closeSettings: () => void
  setPromptCompareOpen: (open: boolean) => void
  openFeedback: (context?: FeedbackContext | null) => void
  closeFeedback: () => void
  setModelPickerRequest: (request: ModelPickerRequest | null) => void
  setDraggingWork: (work: DraggingWork | null) => void
  setSettingsTarget: (target: SettingsTarget | null) => void

  showToast: (toast: UiToast) => void
  dismissToast: () => void
  setHandoffReceipt: (receipt: HandoffReceipt | null) => void
  setError: (error: UiError | null | ((prev: UiError | null) => UiError | null)) => void
  dismissGuidance: (id: string) => void
  setGuidanceDismissed: (ids: string[]) => void
  resetTransient: () => void
  reset: () => void
}

export const INITIAL_UI_STATE = {
  view: 'studio' as StudioView,
  panelMode: 'form' as RailPanelMode,
  advancedOpen: false,
  negativeOpen: false,
  theme: 'system' as ThemePreference,
  skin: 'studio' as SkinPreference,
  lang: 'zh',
  zoomOpen: false,
  compareOpen: false,
  queueOpen: false,
  logsOpen: false,
  settingsOpen: false,
  settingsTab: 'assistant',
  settingsTarget: null,
  promptCompareOpen: false,
  feedbackOpen: false,
  feedbackContext: null,
  modelPickerRequest: null,
  draggingWork: null,
  toast: null,
  handoffReceipt: null,
  error: null,
  guidanceDismissedIds: [] as string[],
}

function plain(value: unknown): boolean {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export const useUiStore = create<UiStoreState>((set) => ({
  ...INITIAL_UI_STATE,

  setView: (view) => set({ view }),
  setPanelMode: (panelMode) => set({ panelMode }),
  setAdvancedOpen: (advancedOpen) => set({ advancedOpen }),
  toggleAdvancedOpen: () => set((state) => ({ advancedOpen: !state.advancedOpen })),
  setNegativeOpen: (negativeOpen) => set({ negativeOpen }),
  setTheme: (theme) => set({ theme }),
  setSkin: (skin) => set({ skin }),
  setLang: (lang) => set({ lang }),
  setZoomOpen: (zoomOpen) => set({ zoomOpen }),
  setCompareOpen: (compareOpen) => set({ compareOpen }),
  setQueueOpen: (queueOpen) => set({ queueOpen }),
  setLogsOpen: (logsOpen) => set({ logsOpen }),
  openSettings: (settingsTab, settingsTarget = null) =>
    set({
      settingsOpen: true,
      settingsTab,
      settingsTarget: plain(settingsTarget) ? settingsTarget : null,
    }),
  closeSettings: () => set({ settingsOpen: false, settingsTarget: null }),
  setPromptCompareOpen: (promptCompareOpen) => set({ promptCompareOpen }),
  openFeedback: (feedbackContext = null) =>
    set({
      feedbackOpen: true,
      feedbackContext: plain(feedbackContext) ? feedbackContext : null,
    }),
  closeFeedback: () => set({ feedbackOpen: false, feedbackContext: null }),
  setModelPickerRequest: (modelPickerRequest) => set({ modelPickerRequest }),
  setDraggingWork: (draggingWork) => set({ draggingWork }),
  setSettingsTarget: (settingsTarget) => set({ settingsTarget }),

  showToast: (toast) => set({ toast }),
  dismissToast: () => set({ toast: null }),
  setHandoffReceipt: (handoffReceipt) => set({ handoffReceipt }),
  setError: (error) =>
    set((state) => ({
      error: typeof error === 'function' ? error(state.error) : error,
    })),
  dismissGuidance: (id) =>
    set((state) =>
      !id || state.guidanceDismissedIds.includes(id)
        ? { error: null }
        : { error: null, guidanceDismissedIds: [...state.guidanceDismissedIds, id] },
    ),
  setGuidanceDismissed: (guidanceDismissedIds) => set({ guidanceDismissedIds }),

  resetTransient: () =>
    set({
      zoomOpen: false,
      compareOpen: false,
      queueOpen: false,
      promptCompareOpen: false,
      feedbackOpen: false,
      feedbackContext: null,
      modelPickerRequest: null,
      draggingWork: null,
      toast: null,
      handoffReceipt: null,
      error: null,
    }),

  reset: () => set({ ...INITIAL_UI_STATE, guidanceDismissedIds: [] }),
}))

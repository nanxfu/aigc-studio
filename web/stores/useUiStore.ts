import { create } from 'zustand'

export type StudioDrawer =
  | null
  | 'settings'
  | 'logs'
  | 'queue'
  | 'gallery'
  | 'onboarding'
  | 'models'

export type RailPanelMode = 'form' | 'chat' | 'workshop'
export type ThemePreference = 'light' | 'dark' | 'system'

export interface ToastItem {
  id: string
  tone: 'info' | 'success' | 'warn' | 'error'
  message: string
  createdAt: number
}

export interface UiStoreState {
  activeDrawer: StudioDrawer
  panelMode: RailPanelMode
  advancedOpen: boolean
  negativeOpen: boolean
  theme: ThemePreference
  lang: string
  toasts: ToastItem[]
  guidanceDismissedIds: string[]
  openDrawer: (drawer: Exclude<StudioDrawer, null>) => void
  closeDrawer: () => void
  toggleDrawer: (drawer: Exclude<StudioDrawer, null>) => void
  setPanelMode: (mode: RailPanelMode) => void
  setAdvancedOpen: (open: boolean) => void
  toggleAdvancedOpen: () => void
  setNegativeOpen: (open: boolean) => void
  setTheme: (theme: ThemePreference) => void
  setLang: (lang: string) => void
  pushToast: (message: string, tone?: ToastItem['tone']) => string
  dismissToast: (id: string) => void
  dismissGuidance: (id: string) => void
  reset: () => void
}

let toastSeq = 0

export const useUiStore = create<UiStoreState>((set) => ({
  activeDrawer: null,
  panelMode: 'form',
  advancedOpen: false,
  negativeOpen: false,
  theme: 'system',
  lang: 'zh',
  toasts: [],
  guidanceDismissedIds: [],

  openDrawer: (activeDrawer) => set({ activeDrawer }),
  closeDrawer: () => set({ activeDrawer: null }),
  toggleDrawer: (drawer) =>
    set((state) => ({ activeDrawer: state.activeDrawer === drawer ? null : drawer })),
  setPanelMode: (panelMode) => set({ panelMode }),
  setAdvancedOpen: (advancedOpen) => set({ advancedOpen }),
  toggleAdvancedOpen: () => set((state) => ({ advancedOpen: !state.advancedOpen })),
  setNegativeOpen: (negativeOpen) => set({ negativeOpen }),
  setTheme: (theme) => set({ theme }),
  setLang: (lang) => set({ lang }),

  pushToast: (message, tone = 'info') => {
    toastSeq += 1
    const id = `toast-${toastSeq}`
    set((state) => ({
      toasts: [...state.toasts.slice(-4), { id, tone, message, createdAt: Date.now() }],
    }))
    return id
  },

  dismissToast: (id) =>
    set((state) => ({
      toasts: state.toasts.filter((item) => item.id !== id),
    })),

  dismissGuidance: (id) =>
    set((state) =>
      state.guidanceDismissedIds.includes(id)
        ? state
        : { guidanceDismissedIds: [...state.guidanceDismissedIds, id] },
    ),

  reset: () =>
    set({
      activeDrawer: null,
      panelMode: 'form',
      advancedOpen: false,
      negativeOpen: false,
      theme: 'system',
      lang: 'zh',
      toasts: [],
      guidanceDismissedIds: [],
    }),
}))

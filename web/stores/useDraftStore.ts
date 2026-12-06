import { create } from 'zustand'

export interface DraftSnapshot {
  id: string
  prompt: string
  presetId: string
  width: number
  height: number
  createdAt: number
  sourcePath?: string | null
  meta?: Record<string, unknown>
}

export interface RecallTarget {
  type: 'work' | 'draft' | 'inspiration'
  id: string
  path?: string
}

export interface DraftStoreState {
  active: boolean
  drafts: DraftSnapshot[]
  activeDraftId: string | null
  recallTarget: RecallTarget | null
  openDraft: (draft: DraftSnapshot, recallTarget?: RecallTarget | null) => void
  updateDraft: (id: string, patch: Partial<DraftSnapshot>) => void
  removeDraft: (id: string) => void
  setRecallTarget: (target: RecallTarget | null) => void
  closeDraft: () => void
  reset: () => void
}

export const useDraftStore = create<DraftStoreState>((set) => ({
  active: false,
  drafts: [],
  activeDraftId: null,
  recallTarget: null,

  openDraft: (draft, recallTarget = null) =>
    set((state) => {
      const exists = state.drafts.some((item) => item.id === draft.id)
      const drafts = exists
        ? state.drafts.map((item) => (item.id === draft.id ? { ...item, ...draft } : item))
        : [draft, ...state.drafts]
      return {
        active: true,
        drafts,
        activeDraftId: draft.id,
        recallTarget: recallTarget ?? state.recallTarget,
      }
    }),

  updateDraft: (id, patch) =>
    set((state) => ({
      drafts: state.drafts.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    })),

  removeDraft: (id) =>
    set((state) => {
      const drafts = state.drafts.filter((item) => item.id !== id)
      const nextActiveId = state.activeDraftId === id ? (drafts[0]?.id ?? null) : state.activeDraftId
      return {
        drafts,
        activeDraftId: nextActiveId,
        active: nextActiveId !== null && state.active,
      }
    }),

  setRecallTarget: (recallTarget) => set({ recallTarget }),

  closeDraft: () => set({ active: false, activeDraftId: null }),

  reset: () => set({ active: false, drafts: [], activeDraftId: null, recallTarget: null }),
}))

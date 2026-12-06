import { create } from 'zustand'

export type StageMode = 'view' | 'inpaint' | 'outpaint' | 'compare' | 'mesh3d'

export interface MaskBrushState {
  active: boolean
  tool: 'brush' | 'eraser'
  size: number
  feather: number
  inverted: boolean
  hasStrokes: boolean
}

export interface StageStoreState {
  selectedPath: string | null
  mode: StageMode
  zoom: number
  panX: number
  panY: number
  lightboxOpen: boolean
  mask: MaskBrushState
  selectWork: (path: string | null) => void
  setMode: (mode: StageMode) => void
  setZoom: (zoom: number) => void
  setPan: (panX: number, panY: number) => void
  resetViewport: () => void
  setLightboxOpen: (open: boolean) => void
  patchMask: (patch: Partial<MaskBrushState>) => void
  clearMask: () => void
  reset: () => void
}

const INITIAL_MASK: MaskBrushState = {
  active: false,
  tool: 'brush',
  size: 48,
  feather: 8,
  inverted: false,
  hasStrokes: false,
}

const MIN_ZOOM = 0.1
const MAX_ZOOM = 8

export const useStageStore = create<StageStoreState>((set) => ({
  selectedPath: null,
  mode: 'view',
  zoom: 1,
  panX: 0,
  panY: 0,
  lightboxOpen: false,
  mask: { ...INITIAL_MASK },

  selectWork: (selectedPath) =>
    set({
      selectedPath,
      zoom: 1,
      panX: 0,
      panY: 0,
      mask: { ...INITIAL_MASK },
    }),

  setMode: (mode) =>
    set((state) => ({
      mode,
      mask: { ...state.mask, active: mode === 'inpaint' },
    })),

  setZoom: (zoom) =>
    set({
      zoom: Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number.isFinite(zoom) ? zoom : 1)),
    }),

  setPan: (panX, panY) => set({ panX, panY }),

  resetViewport: () => set({ zoom: 1, panX: 0, panY: 0 }),

  setLightboxOpen: (lightboxOpen) => set({ lightboxOpen }),

  patchMask: (patch) =>
    set((state) => ({
      mask: { ...state.mask, ...patch },
    })),

  clearMask: () =>
    set((state) => ({
      mask: { ...state.mask, hasStrokes: false },
    })),

  reset: () =>
    set({
      selectedPath: null,
      mode: 'view',
      zoom: 1,
      panX: 0,
      panY: 0,
      lightboxOpen: false,
      mask: { ...INITIAL_MASK },
    }),
}))

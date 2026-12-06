import { create } from 'zustand'

export type WorkshopTool =
  | 'cutout'
  | 'pixel'
  | 'sprite'
  | 'tile'
  | 'vector'
  | 'pbr'
  | 'depth'
  | 'relight'

export interface WorkshopPixelParams {
  cell: number
  colors: number
  alphaThreshold: number
  scale: number
}

export interface WorkshopSpriteParams {
  rows: number
  cols: number
  frameMs: number
  trimAlpha: boolean
}

export interface WorkshopTileParams {
  blend: boolean
  blendRatio: number
}

export interface WorkshopVectorParams {
  colormode: 'color' | 'binary'
  mode: 'spline' | 'polygon' | 'none'
  colorPrecision: number
  filterSpeckle: number
  hierarchy: 'stacked' | 'cutout'
}

export interface WorkshopPbrParams {
  execution: 'local' | 'cloud'
  model: 'marigold' | 'chord'
  steps: number
}

export interface WorkshopStoreState {
  open: boolean
  tool: WorkshopTool
  guideOpen: boolean
  pixel: WorkshopPixelParams
  sprite: WorkshopSpriteParams
  tile: WorkshopTileParams
  vector: WorkshopVectorParams
  pbr: WorkshopPbrParams
  setOpen: (open: boolean) => void
  setTool: (tool: WorkshopTool) => void
  setGuideOpen: (open: boolean) => void
  patchPixel: (patch: Partial<WorkshopPixelParams>) => void
  patchSprite: (patch: Partial<WorkshopSpriteParams>) => void
  patchTile: (patch: Partial<WorkshopTileParams>) => void
  patchVector: (patch: Partial<WorkshopVectorParams>) => void
  patchPbr: (patch: Partial<WorkshopPbrParams>) => void
  reset: () => void
}

const INITIAL_WORKSHOP = {
  open: false,
  tool: 'cutout' as WorkshopTool,
  guideOpen: false,
  pixel: { cell: 16, colors: 16, alphaThreshold: 128, scale: 1 },
  sprite: { rows: 2, cols: 2, frameMs: 120, trimAlpha: true },
  tile: { blend: false, blendRatio: 0.15 },
  vector: {
    colormode: 'color' as const,
    mode: 'spline' as const,
    colorPrecision: 6,
    filterSpeckle: 4,
    hierarchy: 'stacked' as const,
  },
  pbr: { execution: 'cloud' as const, model: 'marigold' as const, steps: 4 },
}

export const useWorkshopStore = create<WorkshopStoreState>((set) => ({
  ...INITIAL_WORKSHOP,

  setOpen: (open) => set({ open }),
  setTool: (tool) => set({ tool }),
  setGuideOpen: (guideOpen) => set({ guideOpen }),
  patchPixel: (patch) => set((state) => ({ pixel: { ...state.pixel, ...patch } })),
  patchSprite: (patch) => set((state) => ({ sprite: { ...state.sprite, ...patch } })),
  patchTile: (patch) => set((state) => ({ tile: { ...state.tile, ...patch } })),
  patchVector: (patch) => set((state) => ({ vector: { ...state.vector, ...patch } })),
  patchPbr: (patch) => set((state) => ({ pbr: { ...state.pbr, ...patch } })),
  reset: () =>
    set({
      ...INITIAL_WORKSHOP,
      pixel: { ...INITIAL_WORKSHOP.pixel },
      sprite: { ...INITIAL_WORKSHOP.sprite },
      tile: { ...INITIAL_WORKSHOP.tile },
      vector: { ...INITIAL_WORKSHOP.vector },
      pbr: { ...INITIAL_WORKSHOP.pbr },
    }),
}))

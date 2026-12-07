/**
 * 成图舞台 ↔ 提示词编辑器双向归因状态存储（Zustand）。
 *
 * 保持完全解耦：
 *  - Stage 侧触发「检查提示词生效度」后写入 `attribution`（64×64 热力图）与 `postAnnotations`（通道 1）；
 *  - `PromptSection` 侧光标移动时更新 `activeTokenIndex`，Stage 上的 `AttributionOverlay` 实时渲染对应热力蒙版；
 *  - 用户点击 `AttributionOverlay` 上某像素区域时更新 `pickedSpan`，`PromptSection` 自动聚焦并选中对应正文区间。
 */

import { create } from 'zustand'

import type { PromptAnnotation } from './promptDecorations.ts'

export interface AttributionToken {
  text: string
  from: number
  to: number
  peak: number
  map: string
}

export interface AttributionSidecar {
  v: number
  method: string
  grid: number
  width: number
  height: number
  stepsUsed: number
  prompt: string
  tokens: AttributionToken[]
}

interface AttributionState {
  imagePath: string
  attribution: AttributionSidecar | null
  inspectMode: boolean
  evaluating: boolean
  activeTokenIndex: number
  pickedSpan: { from: number; to: number; seq: number } | null
  postAnnotations: PromptAnnotation[]
  setInspectResult: (payload: {
    imagePath: string
    attribution: AttributionSidecar | null
    postAnnotations: PromptAnnotation[]
    inspectMode?: boolean
  }) => void
  setInspectMode: (open: boolean) => void
  setEvaluating: (busy: boolean) => void
  setActiveTokenIndex: (index: number) => void
  pickSpan: (span: { from: number; to: number } | null) => void
  reset: () => void
}

export const useAttributionStore = create<AttributionState>((set) => ({
  imagePath: '',
  attribution: null,
  inspectMode: false,
  evaluating: false,
  activeTokenIndex: -1,
  pickedSpan: null,
  postAnnotations: [],
  setInspectResult: ({ imagePath, attribution, postAnnotations, inspectMode }) =>
    set((state) => ({
      imagePath,
      attribution,
      postAnnotations,
      inspectMode: typeof inspectMode === 'boolean' ? inspectMode : state.inspectMode,
      activeTokenIndex: -1,
    })),
  setInspectMode: (inspectMode) => set({ inspectMode }),
  setEvaluating: (evaluating) => set({ evaluating }),
  setActiveTokenIndex: (activeTokenIndex) => set({ activeTokenIndex }),
  pickSpan: (span) =>
    set((state) => ({
      pickedSpan: span ? { ...span, seq: (state.pickedSpan?.seq ?? 0) + 1 } : null,
    })),
  reset: () =>
    set({
      imagePath: '',
      attribution: null,
      inspectMode: false,
      evaluating: false,
      activeTokenIndex: -1,
      pickedSpan: null,
      postAnnotations: [],
    }),
}))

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

/** 复盘模式：白盒因果 + 黑盒验真为 `hybrid_causal`；只有一边时为对应降级模式。 */
export type AttributionMode = 'hybrid_causal' | 'vlm_only' | 'whitebox_only' | 'unconfigured'

/** 单条从句的复盘结果（`clauses[]` 的结构化诊断）。 */
export interface AttributionClause {
  text: string
  from: number
  to: number
  /** 视觉验真状态（VLM 主判据；无 VLM 时由白盒注意力峰值映射）。 */
  visualStatus: 'hit' | 'partial' | 'miss' | 'distorted'
  /** 0..1 的等价分，与白盒口径对齐。 */
  score: number
  /** VLM 置信度（仅在 VLM 路径下存在）。 */
  confidence?: number
  /** VLM 给出的客观视觉依据原文。 */
  evidence?: string
  /** 归一化 `[x1,y1,x2,y2]`（0..1000），无定位时为 undefined。 */
  bbox?: [number, number, number, number]
  /** 白盒因果贡献（Δε 优先，否则注意力峰值）。 */
  causalScore?: number
  causalSource?: 'delta' | 'attention' | 'none'
  /** 2×2 矩阵给出的根因类型。 */
  cause?: string
  detail?: string
  /** 纯画质 / 相机元词：不作为漏画报错项。 */
  meta?: boolean
  fix?: { label: string; replaceFrom: number; replaceTo: number; replacement: string }
}

interface AttributionState {
  imagePath: string
  /** 归因与后评估对应的源提示词快照；与当前编辑器文本不一致时不叠加到左栏。 */
  sourcePrompt: string
  attribution: AttributionSidecar | null
  /** 当前图的复盘结果；无白盒 sidecar 时靠它的 bbox 做画面定位。 */
  clauses: AttributionClause[]
  mode: AttributionMode
  inspectMode: boolean
  evaluating: boolean
  activeTokenIndex: number
  activeClauseIndex: number
  pickedSpan: { from: number; to: number; seq: number } | null
  postAnnotations: PromptAnnotation[]
  setInspectResult: (payload: {
    imagePath: string
    sourcePrompt?: string
    attribution: AttributionSidecar | null
    postAnnotations: PromptAnnotation[]
    clauses?: AttributionClause[]
    mode?: AttributionMode
    inspectMode?: boolean
  }) => void
  setInspectMode: (open: boolean) => void
  setEvaluating: (busy: boolean) => void
  setActiveTokenIndex: (index: number) => void
  setActiveCaretPos: (pos: number) => void
  pickSpan: (span: { from: number; to: number } | null) => void
  reset: () => void
}

export const useAttributionStore = create<AttributionState>((set) => ({
  imagePath: '',
  sourcePrompt: '',
  attribution: null,
  clauses: [],
  mode: 'unconfigured',
  inspectMode: false,
  evaluating: false,
  activeTokenIndex: -1,
  activeClauseIndex: -1,
  pickedSpan: null,
  postAnnotations: [],
  setInspectResult: ({
    imagePath,
    sourcePrompt,
    attribution,
    postAnnotations,
    clauses,
    mode,
    inspectMode,
  }) =>
    set((state) => ({
      imagePath,
      sourcePrompt:
        typeof sourcePrompt === 'string'
          ? sourcePrompt
          : typeof attribution?.prompt === 'string'
            ? attribution.prompt
            : '',
      attribution,
      clauses: Array.isArray(clauses) ? clauses : [],
      mode: mode || 'unconfigured',
      postAnnotations,
      inspectMode: typeof inspectMode === 'boolean' ? inspectMode : state.inspectMode,
      activeTokenIndex: -1,
      activeClauseIndex: -1,
    })),
  setInspectMode: (inspectMode) => set({ inspectMode }),
  setEvaluating: (evaluating) => set({ evaluating }),
  setActiveTokenIndex: (activeTokenIndex) => set({ activeTokenIndex }),
  setActiveCaretPos: (pos) =>
    set((state) => {
      const valid = Number.isFinite(pos) && pos >= 0
      const tokens = state.attribution?.tokens
      const nextTokenIndex =
        valid && Array.isArray(tokens) && tokens.length > 0
          ? tokens.findIndex((tok) => pos >= tok.from && pos <= tok.to)
          : -1
      const nextClauseIndex =
        valid && Array.isArray(state.clauses) && state.clauses.length > 0
          ? state.clauses.findIndex((clause) => pos >= clause.from && pos <= clause.to)
          : -1
      if (
        nextTokenIndex === state.activeTokenIndex &&
        nextClauseIndex === state.activeClauseIndex
      ) {
        return state
      }
      return {
        activeTokenIndex: nextTokenIndex,
        activeClauseIndex: nextClauseIndex,
      }
    }),
  pickSpan: (span) =>
    set((state) => ({
      pickedSpan: span ? { ...span, seq: (state.pickedSpan?.seq ?? 0) + 1 } : null,
    })),
  reset: () =>
    set({
      imagePath: '',
      sourcePrompt: '',
      attribution: null,
      clauses: [],
      mode: 'unconfigured',
      inspectMode: false,
      evaluating: false,
      activeTokenIndex: -1,
      activeClauseIndex: -1,
      pickedSpan: null,
      postAnnotations: [],
    }),
}))

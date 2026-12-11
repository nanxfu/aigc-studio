/**
 * 成图舞台 ↔ 提示词编辑器双向白盒归因状态存储（Zustand）。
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

/** 白盒归因模式：有热力图 / Δε 数据时为 `whitebox_only`，否则为 `unconfigured`。 */
export type AttributionMode = 'whitebox_only' | 'unconfigured'

/** 单条从句的白盒复盘结果（`clauses[]` 的结构化诊断）。 */
export interface AttributionClause {
  text: string
  from: number
  to: number
  visualStatus: 'hit' | 'partial' | 'miss' | 'unknown'
  score: number | null
  /** 白盒因果贡献（Δε 优先，否则注意力峰值）。 */
  causalScore?: number
  causalSource?: 'delta' | 'attention' | 'none'
  /** causal-only 路径下由单步因果差分返回的 64×64 热力图（uint8 base64）。 */
  map?: string
  cause?: string
  detail?: string
  fix?: { label: string; replaceFrom: number; replaceTo: number; replacement: string }
}

/** 无 `.attr.json.gz` sidecar 但有因果差分 `clauses[].map` 时，合成为只读热力图视图供叠层与光标联动。 */
function synthesizeSidecarFromClauses(
  clauses: AttributionClause[] | undefined,
  prompt: string,
): AttributionSidecar | null {
  if (!Array.isArray(clauses) || clauses.length === 0) return null
  const tokens: AttributionToken[] = []
  for (const clause of clauses) {
    if (!clause || typeof clause.map !== 'string' || !clause.map) continue
    tokens.push({
      text: clause.text,
      from: clause.from,
      to: clause.to,
      peak:
        typeof clause.score === 'number'
          ? clause.score
          : typeof clause.causalScore === 'number'
            ? clause.causalScore
            : 0.5,
      map: clause.map,
    })
  }
  if (tokens.length === 0) return null
  return {
    v: 1,
    method: 'causal_delta',
    grid: 64,
    width: 0,
    height: 0,
    stepsUsed: 0,
    prompt,
    tokens,
  }
}

/** 选出默认高亮词索引：优先在有有效热力图的词中取 `peak` 最高者，其次回退到全量词中 `peak` 最高者。 */
export function pickDefaultTokenIndex(tokens: AttributionToken[] | undefined): number {
  if (!Array.isArray(tokens) || tokens.length === 0) return -1
  let bestMappedIdx = -1
  let bestMappedPeak = -Infinity
  let bestAnyIdx = 0
  let bestAnyPeak = -Infinity
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]
    const peak = typeof tok?.peak === 'number' && Number.isFinite(tok.peak) ? tok.peak : -Infinity
    if (peak > bestAnyPeak) {
      bestAnyPeak = peak
      bestAnyIdx = i
    }
    if (typeof tok?.map === 'string' && tok.map.length > 0 && peak > bestMappedPeak) {
      bestMappedPeak = peak
      bestMappedIdx = i
    }
  }
  return bestMappedIdx >= 0 ? bestMappedIdx : bestAnyIdx
}

interface AttributionState {
  imagePath: string
  /** 归因与后评估对应的源提示词快照；与当前编辑器文本不一致时不叠加到左栏。 */
  sourcePrompt: string
  attribution: AttributionSidecar | null
  clauses: AttributionClause[]
  mode: AttributionMode
  inspectMode: boolean
  evaluating: boolean
  activeTokenIndex: number
  lockedTokenIndex: number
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
  setLockedTokenIndex: (index: number) => void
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
  lockedTokenIndex: -1,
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
    set((state) => {
      const resolvedPrompt =
        typeof sourcePrompt === 'string'
          ? sourcePrompt
          : typeof attribution?.prompt === 'string'
            ? attribution.prompt
            : ''
      const normalizedClauses = Array.isArray(clauses) ? clauses : []
      const resolvedAttribution =
        attribution ?? synthesizeSidecarFromClauses(normalizedClauses, resolvedPrompt)
      const nextInspectMode = typeof inspectMode === 'boolean' ? inspectMode : state.inspectMode
      return {
        imagePath,
        sourcePrompt: resolvedPrompt,
        attribution: resolvedAttribution,
        clauses: normalizedClauses,
        mode: mode || 'unconfigured',
        postAnnotations,
        inspectMode: nextInspectMode,
        lockedTokenIndex: -1,
        activeTokenIndex: nextInspectMode ? pickDefaultTokenIndex(resolvedAttribution?.tokens) : -1,
      }
    }),
  setInspectMode: (inspectMode) =>
    set((state) => ({
      inspectMode,
      lockedTokenIndex: inspectMode ? state.lockedTokenIndex : -1,
      activeTokenIndex:
        inspectMode && state.activeTokenIndex < 0
          ? pickDefaultTokenIndex(state.attribution?.tokens)
          : state.activeTokenIndex,
    })),
  setEvaluating: (evaluating) => set({ evaluating }),
  setActiveTokenIndex: (activeTokenIndex) => set({ activeTokenIndex }),
  setLockedTokenIndex: (lockedTokenIndex) =>
    set((state) => ({
      lockedTokenIndex,
      activeTokenIndex: lockedTokenIndex >= 0 ? lockedTokenIndex : state.activeTokenIndex,
    })),
  setActiveCaretPos: (pos) =>
    set((state) => {
      const valid = Number.isFinite(pos) && pos >= 0
      const tokens = state.attribution?.tokens
      const nextTokenIndex =
        valid && Array.isArray(tokens) && tokens.length > 0
          ? tokens.findIndex((tok) => pos >= tok.from && pos <= tok.to)
          : -1
      if (nextTokenIndex === state.activeTokenIndex && state.lockedTokenIndex < 0) {
        return state
      }
      return { activeTokenIndex: nextTokenIndex, lockedTokenIndex: -1 }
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
      lockedTokenIndex: -1,
      pickedSpan: null,
      postAnnotations: [],
    }),
}))

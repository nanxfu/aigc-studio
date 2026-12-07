/**
 * CodeMirror 6 语法微感知与快捷调权扩展：
 *  - 括号配对灰阶反馈（光标贴近 `(...)` / `[...]` 时高亮配对括号）
 *  - 权重语法弱化（`(masterpiece:1.2)` 中的 `:1.2` 等宽小字降对比度，零彩虹色）
 *  - `Ctrl/Cmd + ↑/↓` 以 0.1 步长快捷调权，[0.3, 1.6] 钳制，回到 1.0 自动脱括号
 *  - `Ctrl/Cmd + Enter` 提交生成（compact 模式下 `Enter` 发送、`Shift+Enter` 换行）
 */

import { completionStatus } from '@codemirror/autocomplete'
import type { Extension, Range } from '@codemirror/state'
import { Prec } from '@codemirror/state'
import {
  Decoration,
  type DecorationSet,
  type EditorView,
  keymap,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view'

const WEIGHT_MIN = 0.3
const WEIGHT_MAX = 1.6
const WEIGHT_RE = /:\s*-?\d+(?:\.\d+)?(?=\s*[)\]])/g

export interface WeightAdjustResult {
  from: number
  to: number
  insert: string
  selectionFrom: number
  selectionTo: number
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function clampWeight(value: number): number {
  return round1(Math.max(WEIGHT_MIN, Math.min(WEIGHT_MAX, value)))
}

/**
 * 纯函数：计算在 `[from, to]` 选区（或光标所在片段）上调整 `delta` 权重后的替换区间与文本。
 *  - 普通词 `tag` +0.1 → `(tag:1.1)`
 *  - `(tag:1.1)` -0.1 → `tag`（回到 1.0 自动脱括号）
 *  - 钳制在 `[0.3, 1.6]` 安全区间
 */
export function adjustWeightAt(
  text: string,
  from: number,
  to: number,
  delta: number,
): WeightAdjustResult | null {
  const doc = String(text ?? '')
  if (!doc.trim()) return null

  let start = Math.max(0, Math.min(doc.length, from))
  let end = Math.max(start, Math.min(doc.length, to))

  if (start === end) {
    // 折叠光标：先找当前逗号/换行分隔的片段
    let segStart = start
    while (segStart > 0 && doc[segStart - 1] !== ',' && doc[segStart - 1] !== '\n' && doc[segStart - 1] !== '，') {
      segStart -= 1
    }
    let segEnd = end
    while (segEnd < doc.length && doc[segEnd] !== ',' && doc[segEnd] !== '\n' && doc[segEnd] !== '，') {
      segEnd += 1
    }
    const raw = doc.slice(segStart, segEnd)
    const lead = raw.length - raw.trimStart().length
    const trail = raw.length - raw.trimEnd().length
    start = segStart + lead
    end = Math.max(start, segEnd - trail)
  }

  const slice = doc.slice(start, end)
  const trimmed = slice.trim()
  if (!trimmed) return null

  const lead = slice.length - slice.trimStart().length
  const trail = slice.length - slice.trimEnd().length
  const replaceFrom = start + lead
  const replaceTo = Math.max(replaceFrom, end - trail)

  // 已包裹权重 `(core:1.2)`
  const wrapped = /^\(([^()]+?)\s*:\s*(-?\d+(?:\.\d+)?)\)$/.exec(trimmed)
  if (wrapped) {
    const core = (wrapped[1] ?? '').trim()
    const current = Number(wrapped[2])
    if (!core || !Number.isFinite(current)) return null
    const next = clampWeight(current + delta)
    if (Math.abs(next - current) < 0.001) return null
    const insert = Math.abs(next - 1.0) < 0.001 ? core : `(${core}:${next.toFixed(1)})`
    return {
      from: replaceFrom,
      to: replaceTo,
      insert,
      selectionFrom: replaceFrom,
      selectionTo: replaceFrom + insert.length,
    }
  }

  // 未包裹普通词
  const next = clampWeight(1.0 + delta)
  if (Math.abs(next - 1.0) < 0.001) return null
  const insert = `(${trimmed}:${next.toFixed(1)})`
  return {
    from: replaceFrom,
    to: replaceTo,
    insert,
    selectionFrom: replaceFrom,
    selectionTo: replaceFrom + insert.length,
  }
}

/** 扫描可见区间的权重后缀（`:1.2`），以等宽小字降对比度渲染。 */
function buildWeightDecorations(view: EditorView): DecorationSet {
  const ranges: Range<Decoration>[] = []
  const mark = Decoration.mark({ class: 'cm-ofs-weight' })
  for (const { from, to } of view.visibleRanges) {
    const slice = view.state.doc.sliceString(from, to)
    WEIGHT_RE.lastIndex = 0
    let match = WEIGHT_RE.exec(slice)
    while (match !== null) {
      const mFrom = from + match.index
      const mTo = mFrom + match[0].length
      if (mTo > mFrom) ranges.push(mark.range(mFrom, mTo))
      match = WEIGHT_RE.exec(slice)
    }
  }
  return Decoration.set(ranges, true)
}

const weightSyntaxPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet
    constructor(view: EditorView) {
      this.decorations = buildWeightDecorations(view)
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged) {
        this.decorations = buildWeightDecorations(update.view)
      }
    }
  },
  { decorations: (v) => v.decorations },
)

const OPEN_TO_CLOSE: Record<string, string> = { '(': ')', '[': ']' }
const CLOSE_TO_OPEN: Record<string, string> = { ')': '(', ']': '[' }

/** 查找光标贴近的配对括号位置，找不到返回 null。 */
function findMatchingBracket(doc: string, head: number): [number, number] | null {
  const candidates = [head, head - 1]
  for (const pos of candidates) {
    if (pos < 0 || pos >= doc.length) continue
    const ch = doc[pos] ?? ''
    if (OPEN_TO_CLOSE[ch]) {
      const target = OPEN_TO_CLOSE[ch]
      let depth = 0
      for (let i = pos; i < doc.length; i += 1) {
        if (doc[i] === ch) depth += 1
        else if (doc[i] === target) {
          depth -= 1
          if (depth === 0) return [pos, i]
        }
      }
      return null
    }
    if (CLOSE_TO_OPEN[ch]) {
      const target = CLOSE_TO_OPEN[ch]
      let depth = 0
      for (let i = pos; i >= 0; i -= 1) {
        if (doc[i] === ch) depth += 1
        else if (doc[i] === target) {
          depth -= 1
          if (depth === 0) return [i, pos]
        }
      }
      return null
    }
  }
  return null
}

function buildBracketDecorations(view: EditorView): DecorationSet {
  const sel = view.state.selection.main
  if (!sel.empty) return Decoration.none
  const doc = view.state.doc.toString()
  const pair = findMatchingBracket(doc, sel.head)
  if (!pair) return Decoration.none
  const mark = Decoration.mark({ class: 'cm-ofs-bracket-match' })
  return Decoration.set([mark.range(pair[0], pair[0] + 1), mark.range(pair[1], pair[1] + 1)], true)
}

const bracketMatchPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet
    constructor(view: EditorView) {
      this.decorations = buildBracketDecorations(view)
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet) {
        this.decorations = buildBracketDecorations(update.view)
      }
    }
  },
  { decorations: (v) => v.decorations },
)

function dispatchWeightDelta(view: EditorView, delta: number): boolean {
  if (view.composing) return false
  const sel = view.state.selection.main
  const result = adjustWeightAt(view.state.doc.toString(), sel.from, sel.to, delta)
  if (!result) return false
  view.dispatch({
    changes: { from: result.from, to: result.to, insert: result.insert },
    selection: { anchor: result.selectionFrom, head: result.selectionTo },
    userEvent: 'input.weight',
  })
  return true
}

export interface PromptSyntaxOptions {
  mode: 'studio' | 'compact'
  onSubmitRef: { current?: (() => void) | null }
}

export function promptSyntaxExtension({ mode, onSubmitRef }: PromptSyntaxOptions): Extension {
  const keys =
    mode === 'studio'
      ? [
          {
            key: 'Mod-ArrowUp',
            run: (view: EditorView) => dispatchWeightDelta(view, 0.1),
          },
          {
            key: 'Mod-ArrowDown',
            run: (view: EditorView) => dispatchWeightDelta(view, -0.1),
          },
          {
            key: 'Mod-Enter',
            run: (view: EditorView) => {
              if (view.composing) return false
              if (typeof onSubmitRef.current === 'function') {
                onSubmitRef.current()
                return true
              }
              return false
            },
          },
        ]
      : [
          {
            key: 'Enter',
            run: (view: EditorView) => {
              if (view.composing) return false
              // 联想浮层打开时，把 Enter 让给 autocomplete 选词。
              if (completionStatus(view.state) === 'active') return false
              if (typeof onSubmitRef.current === 'function') {
                onSubmitRef.current()
                return true
              }
              return false
            },
          },
        ]

  return [
    weightSyntaxPlugin,
    bracketMatchPlugin,
    Prec.high(keymap.of(keys)),
  ]
}

/**
 * CodeMirror 6 原位语义装饰、CLIP 75/150 行内标尺与 hoverTooltip 双语修复卡。
 *
 * 严格遵循 `docs/DESIGN.md` 黑白灰印相室克制规范：
 *  - `error`：1.5px `--ofs-error` 下划线
 *  - `warning`：1.5px `--ofs-warn` 下划线
 *  - `risk` / `clause_miss`：1px 虚线 `--ofs-warn` 下划线
 *  - `weak`：1px 点线 `--ofs-ink-4` 下划线
 *  - `strong`：默认**不染色**（避免圣诞树效应），仅在光标落入或悬停时极淡绿底反馈
 *  - CLIP 75 / 150 边界：`Decoration.widget` 插入 1px 淡灰竖标 + 9.5px 角标，不占字符偏移
 */

import { type ChangeDesc, type Extension, type Range, StateEffect, StateField } from '@codemirror/state'
import {
  Decoration,
  type DecorationSet,
  EditorView,
  hoverTooltip,
  type Tooltip,
  WidgetType,
} from '@codemirror/view'

import { tagCategoryLabel } from '../../../shared/prompt-linter.js'

export interface PromptAnnotationFix {
  label: string
  replaceFrom: number
  replaceTo: number
  replacement: string
}

export interface PromptAnnotation {
  id: string
  from: number
  to: number
  kind: 'error' | 'warning' | 'risk' | 'weak' | 'strong' | 'clause_miss'
  source: 'lint' | 'affinity' | 'pre_predict' | 'post_vqa' | 'post_attn'
  title: string
  detail?: string
  zh?: string
  score?: number
  fix?: PromptAnnotationFix
}

export interface PromptTermSpan {
  from: number
  to: number
  tag: string
  zh?: string
  cat?: number | string
  score?: number
  weak?: boolean
}

export const setAnnotationsEffect = StateEffect.define<PromptAnnotation[]>()
export const setTermsEffect = StateEffect.define<PromptTermSpan[]>()
export const setClipBoundariesEffect = StateEffect.define<number[]>()

function clampOffset(pos: number, maxLen: number): number {
  if (!Number.isFinite(pos)) return 0
  return Math.max(0, Math.min(maxLen, Math.trunc(pos)))
}

function safeMapPos(changes: ChangeDesc, pos: number, assoc: number): number {
  const clamped = clampOffset(pos, changes.length)
  return Math.max(0, Math.min(changes.newLength, changes.mapPos(clamped, assoc)))
}

function sanitizeAnnotations(list: PromptAnnotation[], docLen: number): PromptAnnotation[] {
  if (!Array.isArray(list) || list.length === 0 || docLen <= 0) return []
  const out: PromptAnnotation[] = []
  for (const ann of list) {
    if (!ann || typeof ann !== 'object') continue
    const from = clampOffset(ann.from, docLen)
    const to = clampOffset(ann.to, docLen)
    if (to > from) {
      out.push(from === ann.from && to === ann.to ? ann : { ...ann, from, to })
    }
  }
  return out
}

function sanitizeTerms(list: PromptTermSpan[], docLen: number): PromptTermSpan[] {
  if (!Array.isArray(list) || list.length === 0 || docLen <= 0) return []
  const out: PromptTermSpan[] = []
  for (const term of list) {
    if (!term || typeof term !== 'object') continue
    const from = clampOffset(term.from, docLen)
    const to = clampOffset(term.to, docLen)
    if (to > from) {
      out.push(from === term.from && to === term.to ? term : { ...term, from, to })
    }
  }
  return out
}

function sanitizeClipBoundaries(list: number[], docLen: number): number[] {
  if (!Array.isArray(list) || list.length === 0 || docLen <= 0) return []
  const out: number[] = []
  for (const raw of list) {
    if (!Number.isFinite(raw)) continue
    const pos = Math.trunc(raw)
    if (pos > 0 && pos < docLen) out.push(pos)
  }
  return out
}

export const annotationsField = StateField.define<PromptAnnotation[]>({
  create: () => [],
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setAnnotationsEffect)) {
        return sanitizeAnnotations(effect.value, tr.newDoc.length)
      }
    }
    if (tr.docChanged && value.length > 0) {
      // 文档变化后把旧标注通过 changes 映射位置，避免在下一轮 analyze 返回前发生错位。
      return value
        .map((ann) => {
          const from = safeMapPos(tr.changes, ann.from, 1)
          const to = Math.max(from, safeMapPos(tr.changes, ann.to, -1))
          return to > from ? { ...ann, from, to } : null
        })
        .filter((item): item is PromptAnnotation => item !== null)
    }
    return value
  },
})

export const termsField = StateField.define<PromptTermSpan[]>({
  create: () => [],
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setTermsEffect)) {
        return sanitizeTerms(effect.value, tr.newDoc.length)
      }
    }
    if (tr.docChanged && value.length > 0) {
      return value
        .map((term) => {
          const from = safeMapPos(tr.changes, term.from, 1)
          const to = Math.max(from, safeMapPos(tr.changes, term.to, -1))
          return to > from ? { ...term, from, to } : null
        })
        .filter((item): item is PromptTermSpan => item !== null)
    }
    return value
  },
})

export const clipBoundariesField = StateField.define<number[]>({
  create: () => [],
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setClipBoundariesEffect)) {
        return sanitizeClipBoundaries(effect.value, tr.newDoc.length)
      }
    }
    if (tr.docChanged && value.length > 0) {
      const docLen = tr.newDoc.length
      return value
        .map((pos) => safeMapPos(tr.changes, pos, 1))
        .filter((pos) => pos > 0 && pos < docLen)
    }
    return value
  },
})

class ClipBoundaryWidget extends WidgetType {
  readonly label: string
  constructor(label: string) {
    super()
    this.label = label
  }
  eq(other: ClipBoundaryWidget): boolean {
    return other.label === this.label
  }
  toDOM(): HTMLElement {
    const wrap = document.createElement('span')
    wrap.className = 'cm-ofs-clip-marker'
    wrap.setAttribute('aria-hidden', 'true')
    const badge = document.createElement('span')
    badge.className = 'cm-ofs-clip-marker-label'
    badge.textContent = this.label
    wrap.appendChild(badge)
    return wrap
  }
  ignoreEvent(): boolean {
    return true
  }
}

const ANN_CLASS: Record<PromptAnnotation['kind'], string> = {
  error: 'cm-ofs-ann-error',
  warning: 'cm-ofs-ann-warning',
  risk: 'cm-ofs-ann-risk',
  clause_miss: 'cm-ofs-ann-risk',
  weak: 'cm-ofs-ann-weak',
  strong: 'cm-ofs-ann-strong-active',
}

/** 统一计算下划线标注 + 激活强词 + CLIP 75/150 行内竖标。 */
const decorationsField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(_value, tr) {
    const docLen = tr.state.doc.length
    const anns = tr.state.field(annotationsField)
    // chat 编辑器不注册 `clipBoundariesField`（CLIP 竖标只属于 studio 模式），
    // 直接读会抛 `RangeError: Field is not present in this state`，把编辑器整个打白。
    const boundaries = tr.state.field(clipBoundariesField, false) ?? []
    const head = tr.state.selection.main.head
    const ranges: Range<Decoration>[] = []

    for (const ann of anns) {
      const from = Math.max(0, Math.min(docLen, ann.from))
      const to = Math.max(from, Math.min(docLen, ann.to))
      if (to <= from) continue
      // `strong` 默认不染色，仅在光标落入该区间时轻浮淡绿底色。
      if (ann.kind === 'strong' && (head < from || head > to)) continue
      const cls = ANN_CLASS[ann.kind]
      if (!cls) continue
      ranges.push(Decoration.mark({ class: cls }).range(from, to))
    }

    for (let i = 0; i < boundaries.length; i += 1) {
      const rawPos = boundaries[i]
      if (rawPos === undefined) continue
      const pos = Math.max(0, Math.min(docLen, rawPos))
      if (pos <= 0 || pos >= docLen) continue
      const label = String((i + 1) * 75)
      ranges.push(
        Decoration.widget({
          widget: new ClipBoundaryWidget(label),
          side: -1,
        }).range(pos),
      )
    }

    return Decoration.set(ranges, true)
  },
  provide: (field) => EditorView.decorations.from(field),
})

export interface PromptDecorationsOptions {
  showClipMarkers: boolean
  onApplyFixRef: { current?: ((ann: PromptAnnotation) => void) | null }
  tRef: { current?: ((key: string) => string) | null }
}

/** 根据标注类型或亲和度分决定微型状态条配色。 */
function scoreToneOf(ann: PromptAnnotation | null, score: number | undefined): string {
  if (ann && (ann.kind === 'error' || ann.kind === 'warning' || ann.kind === 'risk' || ann.kind === 'clause_miss')) {
    return 'is-risk'
  }
  if (ann && ann.kind === 'weak') return 'is-weak'
  if (typeof score === 'number') {
    if (score >= 0.75) return 'is-strong'
    if (score <= 0.35) return 'is-weak'
    return 'is-mid'
  }
  return 'is-mid'
}

export function promptDecorationsExtension({
  showClipMarkers,
  onApplyFixRef,
  tRef,
}: PromptDecorationsOptions): Extension {
  const hover = hoverTooltip(
    (view, pos): Tooltip | null => {
      const anns = view.state.field(annotationsField)
      const terms = view.state.field(termsField)

      // 优先匹配报错/警告/弱词标注，其次强词标注，最后纯双语词典项。
      const matchedAnns = anns.filter((a) => pos >= a.from && pos <= a.to)
      const priority: Record<PromptAnnotation['kind'], number> = {
        error: 0,
        warning: 1,
        risk: 2,
        clause_miss: 2,
        weak: 3,
        strong: 4,
      }
      matchedAnns.sort((a, b) => priority[a.kind] - priority[b.kind])
      const ann = matchedAnns[0] ?? null
      const term = terms.find((item) => pos >= item.from && pos <= item.to) ?? null

      if (!ann && !term) return null

      const docLen = view.state.doc.length
      const from = clampOffset(ann ? ann.from : (term?.from ?? pos), docLen)
      const to = Math.max(from, clampOffset(ann ? ann.to : (term?.to ?? pos), docLen))
      const titleText = term?.tag || ann?.title || ''
      const zhText = ann?.zh || term?.zh || ''
      const catLabel =
        term?.cat !== undefined && typeof term.cat === 'number' ? tagCategoryLabel(term.cat) : ''
      const score = ann?.score ?? term?.score

      return {
        pos: from,
        end: to,
        above: true,
        create() {
          const dom = document.createElement('div')
          dom.className = 'cm-ofs-hover-card'

          const head = document.createElement('div')
          head.className = 'cm-ofs-hover-head'

          const tagEl = document.createElement('span')
          tagEl.className = 'cm-ofs-hover-tag'
          tagEl.textContent = titleText
          head.appendChild(tagEl)

          if (zhText) {
            const zhEl = document.createElement('span')
            zhEl.className = 'cm-ofs-hover-zh'
            zhEl.textContent = zhText
            head.appendChild(zhEl)
          }

          if (catLabel) {
            const catEl = document.createElement('span')
            catEl.className = 'cm-ofs-hover-cat'
            catEl.textContent = catLabel
            head.appendChild(catEl)
          }

          dom.appendChild(head)

          if (typeof score === 'number' && Number.isFinite(score)) {
            const barRow = document.createElement('div')
            barRow.className = 'cm-ofs-hover-score-row'
            const track = document.createElement('span')
            track.className = 'cm-ofs-hover-bar'
            const fill = document.createElement('span')
            fill.className = `cm-ofs-hover-bar-fill ${scoreToneOf(ann, score)}`
            fill.style.width = `${Math.max(8, Math.round(score * 100))}%`
            track.appendChild(fill)
            barRow.appendChild(track)

            const pct = document.createElement('span')
            pct.className = 'cm-ofs-hover-score-text'
            const tr = tRef.current
            pct.textContent =
              ann?.kind === 'risk'
                ? (tr?.('studio.editor.riskLikely') ?? '易遗漏')
                : ann?.kind === 'clause_miss'
                  ? (tr?.('studio.editor.clauseMissed') ?? '疑似漏画')
                  : score >= 0.75
                    ? (tr?.('studio.editor.affinityStrong') ?? '强响应')
                    : score <= 0.35
                      ? (tr?.('studio.editor.affinityWeak') ?? '响应弱')
                      : `${Math.round(score * 100)}%`
            barRow.appendChild(pct)
            dom.appendChild(barRow)
          }

          if (ann?.detail) {
            const detail = document.createElement('p')
            detail.className = 'cm-ofs-hover-detail'
            detail.textContent = ann.detail
            dom.appendChild(detail)
          }

          if (ann?.fix) {
            const fix = ann.fix
            const btn = document.createElement('button')
            btn.type = 'button'
            btn.className = 'cm-ofs-hover-fix'
            btn.textContent = fix.label
            btn.addEventListener('mousedown', (event) => {
              event.preventDefault()
              if (typeof onApplyFixRef.current === 'function') {
                onApplyFixRef.current(ann)
              } else {
                const len = view.state.doc.length
                const rf = Math.max(0, Math.min(len, fix.replaceFrom))
                const rt = Math.max(rf, Math.min(len, fix.replaceTo))
                view.dispatch({
                  changes: { from: rf, to: rt, insert: fix.replacement },
                })
                view.focus()
              }
            })
            dom.appendChild(btn)
          }

          return { dom }
        },
      }
    },
    { hoverTime: 180 },
  )

  return [
    annotationsField,
    termsField,
    showClipMarkers ? clipBoundariesField : StateField.define<number[]>({ create: () => [], update: () => [] }),
    decorationsField,
    hover,
  ]
}

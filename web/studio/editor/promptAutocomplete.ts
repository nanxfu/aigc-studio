/**
 * CodeMirror 6 光标跟随联想扩展（替代固定底边 `.ofs-tag-suggest`）。
 *
 * 特性：
 *  - 紧贴光标所在行弹出，触底自动向上翻转，彻底消除左栏滚动裁切；
 *  - 徽章优先级每行最多亮 1 个：`LoRA` > `专属` > `推荐` > `语义` > `视频`；
 *  - `.is-semantic` 采用中性冷灰描边，与绿色 `推荐` / `LoRA` 明确区分；
 *  - 底部 `18px` 极淡快捷键脚标（`↑↓ 选择 · Tab 插入 · Esc 收起`）。
 */

import {
  acceptCompletion,
  autocompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
  completionKeymap,
} from '@codemirror/autocomplete'
import type { Extension } from '@codemirror/state'
import { Prec } from '@codemirror/state'
import { type EditorView, keymap } from '@codemirror/view'

import { tagCategoryLabel } from '../../../shared/prompt-linter.js'
import { applyTagInsert, caretToken, caretTokenCandidates } from '../../logic/promptTags.js'

export interface PromptSuggestionItem {
  tag: string
  zh?: string[]
  cat?: number | string
  count?: number
  source?: 'lexicon' | 'semantic' | 'lora' | 'video' | 'model' | 'wildcard'
  affinity?: number
  weak?: boolean
  badge?: string
  modelKind?: string
}

interface TaggedCompletion extends Completion {
  item: PromptSuggestionItem
  style: string
}

/** 热度：`6008644` → `6.0M`，`315787` → `316K`。 */
function heatText(count: unknown): string {
  const value = Number(count)
  if (!Number.isFinite(value) || value <= 0) return ''
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 10_000) return `${Math.round(value / 1000)}K`
  if (value >= 1000) return `${(value / 1000).toFixed(1)}K`
  return String(value)
}

/** 徽章优先级：LoRA > 模型专属 > 推荐 > 语义 > 视频，每行最多 1 个。 */
function badgeOf(
  item: PromptSuggestionItem,
  t?: ((key: string) => string) | null,
): { label: string; cls: string } | null {
  if (item.source === 'lora') return { label: 'LoRA', cls: 'is-strong' }
  if (item.source === 'model') {
    return { label: t?.('studio.editor.badgeModel') ?? '专属', cls: 'is-model' }
  }
  if (typeof item.affinity === 'number' && item.affinity >= 0.85) {
    return { label: t?.('studio.editor.badgeRecommend') ?? '推荐', cls: 'is-strong' }
  }
  if (item.source === 'semantic') {
    return { label: t?.('studio.editor.badgeSemantic') ?? '语义', cls: 'is-semantic' }
  }
  if (item.source === 'wildcard') {
    return { label: item.badge || 'Wildcard', cls: 'is-model' }
  }
  if (item.source === 'video') {
    return { label: item.badge || (t?.('studio.editor.badgeVideo') ?? '视频'), cls: 'is-model' }
  }
  return null
}

export type PromptSuggestionsResponse =
  | PromptSuggestionItem[]
  | { items: PromptSuggestionItem[]; matchedIndex?: number }

export interface PromptAutocompleteOptions {
  fetchSuggestionsRef: {
    current?: ((query: string, candidates?: string[]) => Promise<PromptSuggestionsResponse>) | null
  }
  styleRef: { current: string }
  onPickRef: { current?: ((item: PromptSuggestionItem) => void) | null }
  tRef: { current?: ((key: string) => string) | null }
}

export function promptAutocompleteExtension({
  fetchSuggestionsRef,
  styleRef,
  onPickRef,
  tRef,
}: PromptAutocompleteOptions): Extension {
  async function source(context: CompletionContext): Promise<CompletionResult | null> {
    const fetcher = fetchSuggestionsRef.current
    if (typeof fetcher !== 'function') return null
    const style = styleRef.current || ''
    const doc = context.state.doc.toString()
    const candidates = caretTokenCandidates(doc, context.pos, { style })
    const baseToken = candidates[candidates.length - 1]
    if (!baseToken || (!context.explicit && baseToken.query.length < 1)) return null

    const candidateQueries = candidates.length > 1 ? candidates.map((c) => c.query) : undefined
    const rawResult = await fetcher(baseToken.query, candidateQueries)
    if (context.aborted || !rawResult) return null

    const items = Array.isArray(rawResult) ? rawResult : Array.isArray(rawResult.items) ? rawResult.items : []
    if (items.length === 0) return null

    const matchedIndex =
      !Array.isArray(rawResult) &&
      typeof rawResult.matchedIndex === 'number' &&
      Number.isInteger(rawResult.matchedIndex) &&
      rawResult.matchedIndex >= 0 &&
      rawResult.matchedIndex < candidates.length
        ? rawResult.matchedIndex
        : candidates.length - 1
    const activeToken = candidates[matchedIndex] ?? baseToken

    const options: TaggedCompletion[] = items.map((item) => ({
      label: style === 'natural' ? item.tag.replace(/_/g, ' ') : item.tag,
      item,
      style,
      apply: (view: EditorView) => {
        const currentDoc = view.state.doc.toString()
        const head = view.state.selection.main.head
        const liveToken = caretToken(currentDoc, head, { style })
        let currentToken = liveToken ?? activeToken
        if (
          activeToken.natural &&
          activeToken.wordCount > 1 &&
          head >= activeToken.start &&
          currentDoc.slice(activeToken.start, activeToken.start + activeToken.query.length) ===
            activeToken.query
        ) {
          const nextEnd = Math.max(liveToken?.end ?? activeToken.end, head)
          currentToken = {
            ...activeToken,
            end: nextEnd,
            tagEnd: nextEnd,
          }
        }
        const next = applyTagInsert(currentDoc, currentToken, item.tag, { style })
        // 仅替换最小变化区间，保留其他区域的标注/标尺偏移与撤销粒度。
        let prefix = 0
        const minLen = Math.min(currentDoc.length, next.text.length)
        while (prefix < minLen && currentDoc.charCodeAt(prefix) === next.text.charCodeAt(prefix)) {
          prefix += 1
        }
        let suffix = 0
        while (
          suffix < minLen - prefix &&
          currentDoc.charCodeAt(currentDoc.length - 1 - suffix) ===
            next.text.charCodeAt(next.text.length - 1 - suffix)
        ) {
          suffix += 1
        }
        const changeFrom = prefix
        const changeTo = currentDoc.length - suffix
        const insert = next.text.slice(prefix, next.text.length - suffix)
        const caret = Math.max(0, Math.min(next.text.length, next.caret))
        view.dispatch({
          changes: { from: changeFrom, to: changeTo, insert },
          selection: { anchor: caret },
          userEvent: 'input.complete',
        })
        if (typeof onPickRef.current === 'function') onPickRef.current(item)
      },
    }))

    return {
      from: activeToken.start,
      to: activeToken.end,
      options,
      filter: false,
    }
  }

  return [
    autocompletion({
      override: [source],
      activateOnTyping: true,
      closeOnBlur: true,
      icons: false,
      defaultKeymap: false,
      maxRenderedOptions: 10,
      interactionDelay: 100,
      optionClass: (completion) => {
        const tagged = completion as TaggedCompletion
        return tagged.item?.weak ? 'cm-ofs-ac-option is-weak' : 'cm-ofs-ac-option'
      },
      addToOptions: [
        {
          position: 40,
          render(completion) {
            const tagged = completion as TaggedCompletion
            const zh = Array.isArray(tagged.item?.zh) ? tagged.item.zh[0] || '' : ''
            if (!zh) return null
            const span = document.createElement('span')
            span.className = 'cm-ofs-ac-zh'
            span.textContent = zh
            return span
          },
        },
        {
          position: 80,
          render(completion) {
            const tagged = completion as TaggedCompletion
            const item = tagged.item
            if (!item) return null
            const meta = document.createElement('span')
            meta.className = 'cm-ofs-ac-meta'

            const badge = badgeOf(item, tRef.current)
            if (badge) {
              const badgeEl = document.createElement('span')
              badgeEl.className = `ofs-tag-suggest-badge ${badge.cls}`
              badgeEl.textContent = badge.label
              meta.appendChild(badgeEl)
            }

            if (
              item.source !== 'lora' &&
              item.source !== 'model' &&
              item.source !== 'wildcard' &&
              item.source !== 'video' &&
              typeof item.cat === 'number'
            ) {
              const catEl = document.createElement('span')
              catEl.className = 'cm-ofs-ac-cat'
              catEl.textContent = tagCategoryLabel(item.cat)
              meta.appendChild(catEl)
            }

            const heat = heatText(item.count)
            if (heat) {
              const heatEl = document.createElement('span')
              heatEl.className = 'cm-ofs-ac-heat'
              heatEl.textContent = heat
              meta.appendChild(heatEl)
            }
            return meta
          },
        },
      ],
    }),
    // Tab 与 Enter 均支持插入候选；IME 组词期间 CodeMirror 自动跳过。
    Prec.highest(
      keymap.of([
        {
          key: 'Tab',
          run: (view) => (view.composing ? false : acceptCompletion(view)),
        },
        ...completionKeymap,
      ]),
    ),
  ]
}

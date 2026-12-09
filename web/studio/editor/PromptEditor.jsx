/**
 * CodeMirror 6 提示词编辑器封装组件（支持 `studio` / `compact` 双模式）。
 *
 * 三通道解耦设计：
 *  - 通道 1：`annotations`（原位下划线 + hoverTooltip 双语/修复卡）
 *  - 通道 2：`fetchSuggestions`（光标跟随联想浮层）
 *  - 通道 3：`clipBoundaries`（SDXL 75/150 行内淡灰标尺）
 *
 * 保持纯字符串受控模型，兼容现有 `useStudio` / Zustand 状态与中文 IME 组合输入。
 */

import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { Compartment, EditorState } from '@codemirror/state'
import { placeholder as cmPlaceholder, EditorView, keymap, tooltips } from '@codemirror/view'
import React from 'react'

import { promptAutocompleteExtension } from './promptAutocomplete.ts'
import {
  promptDecorationsExtension,
  setAnnotationsEffect,
  setClipBoundariesEffect,
  setTermsEffect,
} from './promptDecorations.ts'
import { promptSyntaxExtension } from './promptSyntax.ts'

const EMPTY_LIST = Object.freeze([])

export const PromptEditor = React.forwardRef(function PromptEditor(
  {
    value = '',
    onChange,
    onCaretChange,
    onSubmit,
    onPaste,
    maxLength,
    placeholder = '',
    ariaLabel = '',
    disabled = false,
    className = '',
    mode = 'studio',
    promptStyle = '',
    annotations = EMPTY_LIST,
    terms = EMPTY_LIST,
    clipBoundaries = EMPTY_LIST,
    onApplyFix,
    fetchSuggestions,
    onSuggestionPick,
    t,
  },
  ref,
) {
  const hostRef = React.useRef(null)
  const viewRef = React.useRef(null)
  const onChangeRef = React.useRef(onChange)
  const onCaretChangeRef = React.useRef(onCaretChange)
  const onSubmitRef = React.useRef(onSubmit)
  const onPasteRef = React.useRef(onPaste)
  const onApplyFixRef = React.useRef(onApplyFix)
  const fetchSuggestionsRef = React.useRef(fetchSuggestions)
  const onSuggestionPickRef = React.useRef(onSuggestionPick)
  const styleRef = React.useRef(promptStyle)
  const tRef = React.useRef(t)
  const maxLengthRef = React.useRef(maxLength)

  onChangeRef.current = onChange
  onCaretChangeRef.current = onCaretChange
  onSubmitRef.current = onSubmit
  onPasteRef.current = onPaste
  onApplyFixRef.current = onApplyFix
  fetchSuggestionsRef.current = fetchSuggestions
  onSuggestionPickRef.current = onSuggestionPick
  styleRef.current = promptStyle
  tRef.current = t
  maxLengthRef.current = maxLength

  const editableCompRef = React.useRef(null)
  const placeholderCompRef = React.useRef(null)
  const ariaCompRef = React.useRef(null)
  if (!editableCompRef.current) editableCompRef.current = new Compartment()
  if (!placeholderCompRef.current) placeholderCompRef.current = new Compartment()
  if (!ariaCompRef.current) ariaCompRef.current = new Compartment()

  React.useImperativeHandle(
    ref,
    () => ({
      focus() {
        viewRef.current?.focus()
      },
      selectRange(from, to) {
        const view = viewRef.current
        if (!view) return
        const len = view.state.doc.length
        const anchor = Math.max(0, Math.min(len, Math.trunc(Number(from) || 0)))
        const head = Math.max(anchor, Math.min(len, Math.trunc(Number(to) || anchor)))
        view.dispatch({
          selection: { anchor, head },
          scrollIntoView: true,
        })
        view.focus()
      },
      getSelection() {
        const view = viewRef.current
        if (!view) return { from: 0, to: 0 }
        const main = view.state.selection.main
        return { from: main.from, to: main.to }
      },
      getView() {
        return viewRef.current
      },
    }),
    [],
  )

  const initPropsRef = React.useRef({ value, disabled, placeholder, ariaLabel })
  initPropsRef.current = { value, disabled, placeholder, ariaLabel }

  React.useEffect(() => {
    const host = hostRef.current
    if (!host) return undefined
    const initProps = initPropsRef.current

    const shortcutHint =
      typeof tRef.current === 'function'
        ? tRef.current('studio.editor.acShortcuts')
        : '↑↓ 选择 · Tab 插入 · Esc 收起'

    const tooltipParent =
      host.closest('.ofs-root') ||
      host.ownerDocument?.querySelector('.ofs-root') ||
      host.ownerDocument?.body

    const state = EditorState.create({
      doc: String(initProps.value ?? ''),
      extensions: [
        EditorView.lineWrapping,
        history(),
        keymap.of([...historyKeymap, ...defaultKeymap]),
        editableCompRef.current.of([
          EditorView.editable.of(!initProps.disabled),
          EditorState.readOnly.of(Boolean(initProps.disabled)),
        ]),
        placeholderCompRef.current.of(initProps.placeholder ? cmPlaceholder(initProps.placeholder) : []),
        ariaCompRef.current.of(
          EditorView.contentAttributes.of({
            'aria-label': initProps.ariaLabel || '',
            'aria-multiline': 'true',
            spellcheck: 'false',
            'data-ofs-ac-hint': shortcutHint,
          }),
        ),
        EditorState.changeFilter.of((tr) => {
          const limit = maxLengthRef.current
          if (
            typeof limit === 'number' &&
            limit > 0 &&
            (tr.isUserEvent('input') || tr.isUserEvent('paste')) &&
            tr.newDoc.length > limit
          ) {
            return false
          }
          return true
        }),
        EditorView.domEventHandlers({
          paste(event) {
            if (typeof onPasteRef.current === 'function') {
              onPasteRef.current(event)
            }
            return false
          },
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            const nextText = update.state.doc.toString()
            if (typeof onChangeRef.current === 'function') onChangeRef.current(nextText)
          }
          if (update.docChanged || update.selectionSet) {
            if (typeof onCaretChangeRef.current === 'function') {
              onCaretChangeRef.current(update.state.selection.main.head)
            }
          }
        }),
        // 挂载到 .ofs-root（退回 body），既继承 --ofs-* 主题变量，又避免被 .ofs-panel 的 container-type + overflow: hidden 截断
        tooltipParent
          ? tooltips({
              parent: tooltipParent,
              position: 'fixed',
            })
          : [],
        promptSyntaxExtension({ mode, onSubmitRef }),
        promptDecorationsExtension({
          showClipMarkers: mode === 'studio',
          onApplyFixRef,
          tRef,
        }),
        promptAutocompleteExtension({
          fetchSuggestionsRef,
          styleRef,
          onPickRef: onSuggestionPickRef,
          tRef,
        }),
      ],
    })

    const view = new EditorView({ state, parent: host })
    viewRef.current = view

    return () => {
      view.destroy()
      viewRef.current = null
    }
  }, [mode])

  // 同步外部受控 value（如润色、翻译、修复、清空、切换作品），避让 IME 组词并做最小差分替换。
  React.useEffect(() => {
    const view = viewRef.current
    if (!view || view.composing) return
    const next = String(value ?? '')
    const current = view.state.doc.toString()
    if (next === current) return
    let prefix = 0
    const minLen = Math.min(current.length, next.length)
    while (prefix < minLen && current.charCodeAt(prefix) === next.charCodeAt(prefix)) {
      prefix += 1
    }
    let suffix = 0
    while (
      suffix < minLen - prefix &&
      current.charCodeAt(current.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)
    ) {
      suffix += 1
    }
    const changeFrom = prefix
    const changeTo = current.length - suffix
    const insert = next.slice(prefix, next.length - suffix)
    const head = Math.min(view.state.selection.main.head, next.length)
    view.dispatch({
      changes: { from: changeFrom, to: changeTo, insert },
      selection: { anchor: head },
    })
  }, [value])

  // 同步只读 / 禁用态
  React.useEffect(() => {
    void mode
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: editableCompRef.current.reconfigure([
        EditorView.editable.of(!disabled),
        EditorState.readOnly.of(Boolean(disabled)),
      ]),
    })
  }, [disabled, mode])

  // 同步 placeholder
  React.useEffect(() => {
    void mode
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: placeholderCompRef.current.reconfigure(placeholder ? cmPlaceholder(placeholder) : []),
    })
  }, [placeholder, mode])

  // 同步 aria-label
  React.useEffect(() => {
    void t
    void mode
    const view = viewRef.current
    if (!view) return
    const shortcutHint =
      typeof tRef.current === 'function'
        ? tRef.current('studio.editor.acShortcuts')
        : '↑↓ 选择 · Tab 插入 · Esc 收起'
    view.dispatch({
      effects: ariaCompRef.current.reconfigure(
        EditorView.contentAttributes.of({
          'aria-label': ariaLabel || '',
          'aria-multiline': 'true',
          spellcheck: 'false',
          'data-ofs-ac-hint': shortcutHint,
        }),
      ),
    })
  }, [ariaLabel, t, mode])

  // 同步通道 1：annotations
  React.useEffect(() => {
    void mode
    const view = viewRef.current
    if (!view) return
    view.dispatch({ effects: setAnnotationsEffect.of(Array.isArray(annotations) ? annotations : []) })
  }, [annotations, mode])

  // 同步双语词典 spans（hoverTooltip）
  React.useEffect(() => {
    void mode
    const view = viewRef.current
    if (!view) return
    view.dispatch({ effects: setTermsEffect.of(Array.isArray(terms) ? terms : []) })
  }, [terms, mode])

  // 同步通道 3：CLIP 75/150 边界偏移
  React.useEffect(() => {
    if (mode !== 'studio') return
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: setClipBoundariesEffect.of(Array.isArray(clipBoundaries) ? clipBoundaries : []),
    })
  }, [clipBoundaries, mode])

  const classes = ['ofs-prompt-editor', `is-${mode}`]
  if (disabled) classes.push('is-disabled')
  if (className) classes.push(className)

  return <div ref={hostRef} className={classes.join(' ')} />
})

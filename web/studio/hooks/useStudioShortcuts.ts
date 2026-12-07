import React from 'react'

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false
  const el = target as HTMLElement
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : ''
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (el.isContentEditable) return true
  return false
}

export interface UseStudioShortcutsOptions {
  enabled?: boolean
  modalOpen?: boolean
  onToggleCommandPalette: () => void
  onToggleGallery?: () => void
  onNewDraft?: () => void
  onReroll?: () => void
}

/**
 * 全局键盘优先调度（Keyboard-First）：
 *  - `Cmd/Ctrl + K` 在任意焦点下开关命令面板；
 *  - 非输入态且无弹层时支持 `G`（画廊/创作台）、`N`（新建草稿）、`R`（重抽）。
 */
export function useStudioShortcuts({
  enabled = true,
  modalOpen = false,
  onToggleCommandPalette,
  onToggleGallery,
  onNewDraft,
  onReroll,
}: UseStudioShortcutsOptions) {
  React.useEffect(() => {
    if (!enabled || typeof document === 'undefined') return undefined

    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing) return
      const key = typeof event.key === 'string' ? event.key.toLowerCase() : ''
      const mod = event.metaKey || event.ctrlKey

      if (mod && !event.altKey && !event.shiftKey && key === 'k') {
        event.preventDefault()
        onToggleCommandPalette()
        return
      }

      if (
        mod ||
        event.altKey ||
        modalOpen ||
        isEditableTarget(event.target) ||
        Boolean(document.querySelector('[role="dialog"][aria-modal="true"]'))
      ) {
        return
      }

      if (key === 'g' && typeof onToggleGallery === 'function') {
        event.preventDefault()
        onToggleGallery()
      } else if (key === 'n' && typeof onNewDraft === 'function') {
        event.preventDefault()
        onNewDraft()
      } else if (key === 'r' && typeof onReroll === 'function') {
        event.preventDefault()
        onReroll()
      }
    }

    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [enabled, modalOpen, onToggleCommandPalette, onToggleGallery, onNewDraft, onReroll])
}

import React from 'react'
import { IMPORT_ACCEPT } from '../../logic/import.js'
import { filesOf, hasFilePayload, hasWorkDragPayload, workDragPathOf } from '../drag.js'
import { Icon } from '../icons.jsx'
import { type WorkPickerModalProps, WorkPickerModal } from '../WorkPickerModal.tsx'

interface Img2imgEntryProps {
  t: WorkPickerModalProps['t']
  works?: WorkPickerModalProps['works']
  favorites?: WorkPickerModalProps['favorites']
  collections?: WorkPickerModalProps['collections']
  hasMore?: boolean
  loadingMore?: boolean
  onLoadMore?: WorkPickerModalProps['onLoadMore']
  busy?: boolean
  draggingWork?: { path?: string; entry?: unknown } | null
  onEndWorkDrag?: () => void
  actions?: {
    uploadImg2imgFiles?: (files: File[]) => unknown
    openImg2imgFromReference?: (entry: unknown) => unknown
  }
}

/** 无原生参考能力时的单行入口；选图后直接交给舞台，不渲染或持有参考槽。 */
export function Img2imgEntry({
  t,
  works,
  favorites,
  collections,
  hasMore,
  loadingMore,
  onLoadMore,
  busy = false,
  draggingWork,
  onEndWorkDrag,
  actions,
}: Img2imgEntryProps) {
  const [picking, setPicking] = React.useState(false)
  const [dragging, setDragging] = React.useState(false)
  const inputRef = React.useRef<HTMLInputElement>(null)
  const pickTriggerRef = React.useRef<HTMLButtonElement>(null)
  const dragDepthRef = React.useRef(0)
  const readyWork = Boolean(draggingWork && !busy)

  function accepts(event: React.DragEvent) {
    return hasFilePayload(event) || hasWorkDragPayload(event)
  }

  function resetDrag() {
    dragDepthRef.current = 0
    setDragging(false)
  }

  return (
    <div
      className={`ofs-img2img-entry${dragging || readyWork ? ' is-drop-ready' : ''}${busy ? ' is-busy' : ''}`}
      role="group"
      aria-label={t('studio.reference.redrawTitle')}
      aria-busy={busy}
      title={t('studio.reference.redrawHint')}
      onDragEnter={(event) => {
        if (!accepts(event)) return
        event.preventDefault()
        event.stopPropagation()
        dragDepthRef.current += 1
        setDragging(true)
      }}
      onDragOver={(event) => {
        if (!accepts(event)) return
        event.preventDefault()
        event.stopPropagation()
        event.dataTransfer.dropEffect = busy ? 'none' : 'copy'
      }}
      onDragLeave={(event) => {
        if (!accepts(event)) return
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
        if (dragDepthRef.current === 0) setDragging(false)
      }}
      onDrop={(event) => {
        if (!accepts(event)) return
        event.preventDefault()
        event.stopPropagation()
        resetDrag()
        if (hasWorkDragPayload(event)) {
          onEndWorkDrag?.()
          if (busy) return
          const path = workDragPathOf(event.dataTransfer) || draggingWork?.path
          const entry =
            draggingWork && (!path || draggingWork.path === path) ? draggingWork.entry : null
          if (entry || path) actions?.openImg2imgFromReference?.(entry || path)
          return
        }
        if (busy) return
        const files = filesOf(event.dataTransfer)
        if (files.length > 0) actions?.uploadImg2imgFiles?.(files)
      }}
    >
      <span className="ofs-img2img-label" role={busy || dragging ? 'status' : undefined}>
        <Icon name="image" size={13} />
        {t(
          busy
            ? 'studio.reference.redrawImporting'
            : dragging || readyWork
              ? 'studio.reference.redrawDrop'
              : 'studio.reference.redrawTitle',
        )}
      </span>
      <button
        type="button"
        className="ofs-img2img-action"
        disabled={busy}
        onClick={() => inputRef.current?.click()}
      >
        {t('studio.reference.redrawChoose')}
      </button>
      <button
        ref={pickTriggerRef}
        type="button"
        className="ofs-img2img-action"
        aria-haspopup="dialog"
        disabled={busy}
        onClick={() => setPicking(true)}
      >
        {t('studio.reference.pickWork')}
      </button>
      <WorkPickerModal
        t={t}
        open={picking && !busy}
        onClose={() => setPicking(false)}
        works={works}
        favorites={favorites}
        collections={collections}
        hasMore={hasMore}
        loadingMore={loadingMore}
        onLoadMore={onLoadMore}
        mode="single"
        maxSelect={1}
        title={t('studio.reference.redrawPickerTitle')}
        returnFocusRef={pickTriggerRef}
        onSelect={(entries) => {
          if (entries[0]) actions?.openImg2imgFromReference?.(entries[0])
        }}
      />
      <input
        ref={inputRef}
        type="file"
        accept={IMPORT_ACCEPT}
        tabIndex={-1}
        aria-hidden="true"
        hidden
        onChange={(event) => {
          const files = Array.from(event.target.files || [])
          event.target.value = ''
          if (!busy && files.length > 0) actions?.uploadImg2imgFiles?.(files)
        }}
      />
    </div>
  )
}

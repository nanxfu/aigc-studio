/**
 * 作品库批选托盘：批量送入工坊操作组件（Phase 1.1）。
 *
 * 支持对选中的多张作品一键执行抠图去背（cutout）、转 SVG 矢量（vectorize）、
 * 拆 PBR 材质（pbr）、深度估计（depth），单张失败不阻断同批其余图片，并支持取消剩余项。
 */

import React from 'react'

import { runWorkshopBatchOps } from '../../api/workshop.ts'
import { Icon } from '../icons.jsx'

const BATCH_PRESETS = [
  { op: 'cutout', zh: '批量抠图', en: 'Batch Cutout' },
  { op: 'vectorize', zh: '批量转 SVG', en: 'Batch SVG' },
  { op: 'pbr', zh: '批量拆 PBR', en: 'Batch PBR' },
  { op: 'depth', zh: '批量深度', en: 'Batch Depth' },
]

function isEnglishUi() {
  if (typeof document !== 'undefined' && typeof document.documentElement?.lang === 'string') {
    return document.documentElement.lang.toLowerCase().startsWith('en')
  }
  return false
}

export function BatchWorkshopMenu({ paths = [], disabled = false, runner = runWorkshopBatchOps, onComplete = null }) {
  const [open, setOpen] = React.useState(false)
  const [runningOp, setRunningOp] = React.useState(null)
  const [lastOp, setLastOp] = React.useState(null)
  const [progress, setProgress] = React.useState(null)
  const abortRef = React.useRef(null)
  const rootRef = React.useRef(null)
  const en = isEnglishUi()

  React.useEffect(() => () => {
    abortRef.current?.abort()
  }, [])

  React.useEffect(() => {
    if (!open) return undefined
    const onPointerDown = (event) => {
      if (rootRef.current && !rootRef.current.contains(event.target)) setOpen(false)
    }
    const onKeyDown = (event) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const list = Array.isArray(paths) ? paths.filter(Boolean) : []
  if (list.length === 0) return null

  const startBatch = async (op) => {
    if (runningOp || list.length === 0) return
    const controller = new AbortController()
    abortRef.current = controller
    setRunningOp(op)
    setLastOp(op)
    setOpen(false)
    setProgress({ completed: 0, succeeded: 0, failed: 0, total: list.length, cancelled: false, currentPath: list[0], results: [] })
    try {
      const summary = await runner({
        op,
        paths: list,
        signal: controller.signal,
        onProgress: (next) => setProgress(next),
      })
      setProgress(summary)
      onComplete?.({ op, ...summary })
    } finally {
      abortRef.current = null
      setRunningOp(null)
    }
  }

  const cancelBatch = () => {
    abortRef.current?.abort()
  }

  const activeLabel = BATCH_PRESETS.find((item) => item.op === runningOp)
  const ratio = progress && progress.total > 0 ? Math.round((progress.completed / progress.total) * 100) : 0

  return (
    <div ref={rootRef} className="ofs-batch-workshop" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', position: 'relative' }}>
      <button
        type="button"
        className="ofs-chip"
        disabled={disabled || Boolean(runningOp)}
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => setOpen((prev) => !prev)}
      >
        <Icon name="sliders" size={12} />
        {en ? 'Batch Workshop' : '批量送入工坊'}
      </button>

      {open && !runningOp ? (
        <div
          role="menu"
          className="ofs-batch-workshop-menu"
          style={{
            position: 'absolute',
            bottom: 'calc(100% + 6px)',
            left: 0,
            zIndex: 30,
            display: 'flex',
            flexDirection: 'column',
            gap: '4px',
            minWidth: '150px',
            padding: '6px',
            background: 'var(--bg-elevated, var(--surface, #1c1c1e))',
            border: '1px solid var(--border, rgba(128,128,128,0.28))',
            borderRadius: '8px',
            boxShadow: '0 8px 24px rgba(0, 0, 0, 0.22)',
          }}
        >
          {BATCH_PRESETS.map((preset) => (
            <button
              key={preset.op}
              type="button"
              role="menuitem"
              className="ofs-chip"
              style={{ justifyContent: 'flex-start', width: '100%' }}
              onClick={() => startBatch(preset.op)}
            >
              {en ? preset.en : preset.zh}
            </button>
          ))}
        </div>
      ) : null}

      {runningOp && progress ? (
        <span
          role="status"
          className="ofs-batch-workshop-progress"
          style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: 'var(--fg-muted, inherit)' }}
        >
          <span>
            {en
              ? `${activeLabel?.en || runningOp} ${progress.completed}/${progress.total} (${ratio}%)`
              : `${activeLabel?.zh || runningOp} ${progress.completed}/${progress.total}（${ratio}%）`}
          </span>
          <button type="button" className="ofs-chip" onClick={cancelBatch}>
            {en ? 'Cancel' : '取消'}
          </button>
        </span>
      ) : null}

      {!runningOp && progress ? (
        <span role="status" className="ofs-batch-workshop-summary" style={{ fontSize: '12px', color: 'var(--fg-muted, inherit)' }}>
          {lastOp === 'vectorize'
            ? (en
              ? `Done: ${progress.succeeded} ok${progress.failed > 0 ? `, ${progress.failed} failed` : ''}${progress.cancelled ? ' (cancelled)' : ''}`
              : `完成：成功 ${progress.succeeded}${progress.failed > 0 ? `，失败 ${progress.failed}` : ''}${progress.cancelled ? '（已取消剩余）' : ''}`)
            : (en
              ? `Queued ${progress.succeeded}${progress.failed > 0 ? `, ${progress.failed} failed` : ''}${progress.cancelled ? ' (cancelled)' : ''}`
              : `已入队 ${progress.succeeded} 项${progress.failed > 0 ? `，失败 ${progress.failed}` : ''}${progress.cancelled ? '（已取消剩余）' : ''}`)}
        </span>
      ) : null}
    </div>
  )
}

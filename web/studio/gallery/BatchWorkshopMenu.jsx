/**
 * 作品库批选托盘：批量送入工坊操作组件（Phase 1.1）。
 *
 * 支持对选中的多张作品一键执行抠图去背（cutout）、转 SVG 矢量（vectorize）、
 * 拆 PBR 材质（pbr）、深度估计（depth），单张失败不阻断同批其余图片，并支持取消剩余项。
 *
 * 同一菜单里另有两组入口：契约 `WORKSHOP_PIPELINE.presets` 的多步流水线（前一阶段产物
 * 作为后一阶段输入），以及把当前所选作品打包成一个 ZIP 直接下载。
 */

import React from 'react'

import { WORKSHOP_PIPELINE } from '../../../shared/contract.js'
import { exportLibraryZip } from '../../api/library.ts'
import { runWorkshopBatchOps, runWorkshopPipeline } from '../../api/workshop.ts'
import { Icon } from '../icons.jsx'

const BATCH_PRESETS = [
  { op: 'cutout', zh: '批量抠图', en: 'Batch Cutout' },
  { op: 'vectorize', zh: '批量转 SVG', en: 'Batch SVG' },
  { op: 'pbr', zh: '批量拆 PBR', en: 'Batch PBR' },
  { op: 'depth', zh: '批量深度', en: 'Batch Depth' },
]

/** 只有 GPU 算子会占队列；`vectorize` 是本机 WASM，不消耗 GPU 任务。 */
const GPU_STEP_OPS = new Set(Object.keys(WORKSHOP_PIPELINE.stepOpOfTool))

function isEnglishUi() {
  if (typeof document !== 'undefined' && typeof document.documentElement?.lang === 'string') {
    return document.documentElement.lang.toLowerCase().startsWith('en')
  }
  return false
}

/** 预设的算子链文本：`cutout → vectorize`，用于按钮上标明这一步要走多远。 */
function chainOf(preset) {
  return preset.steps.map((step) => step.op).join(' → ')
}

function gpuStepCountOf(preset) {
  return preset.steps.filter((step) => GPU_STEP_OPS.has(step.op)).length
}

/**
 * Blob → 下载，与 `web/api/workshop.ts` 的 `downloadWorkZip` 同一手法：
 * 创建 object URL、点一次隐藏的 `<a download>`、延迟回收。
 */
function saveBlob(blob, filename) {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof Blob === 'undefined') {
    return false
  }
  if (typeof URL.createObjectURL !== 'function') return false
  const href = URL.createObjectURL(blob)
  try {
    const link = document.createElement('a')
    link.href = href
    link.download = filename
    link.rel = 'noopener'
    link.style.display = 'none'
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
  } finally {
    setTimeout(() => URL.revokeObjectURL(href), 10_000)
  }
  return true
}

export function BatchWorkshopMenu({
  paths = [],
  disabled = false,
  runner = runWorkshopBatchOps,
  pipelineRunner = runWorkshopPipeline,
  zipExporter = exportLibraryZip,
  onComplete = null,
}) {
  const [open, setOpen] = React.useState(false)
  // 运行中状态统一成 `{ kind: 'op' | 'preset', id }`，单算子与流水线共用进度 / 取消 UI。
  const [running, setRunning] = React.useState(null)
  const [active, setActive] = React.useState(null)
  const [progress, setProgress] = React.useState(null)
  const [zip, setZip] = React.useState(null)
  const [runError, setRunError] = React.useState('')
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

  const beginRun = (kind, id, run) => {
    if (running) return
    const controller = new AbortController()
    abortRef.current = controller
    setRunning({ kind, id })
    setActive({ kind, id })
    setZip(null)
    setRunError('')
    setOpen(false)
    setProgress({ completed: 0, succeeded: 0, failed: 0, total: list.length, cancelled: false, currentPath: list[0], results: [] })
    void (async () => {
      try {
        const summary = await run(controller.signal)
        setProgress(summary)
        // 预设非法 / 超量时整批不执行：此时 results 为空，原因只在 message 里。
        if (summary.ok === false) {
          setRunError(summary.message || (en ? 'Pipeline rejected' : '流水线未执行'))
          return
        }
        if (kind === 'preset') onComplete?.({ presetId: id, ...summary })
        else onComplete?.({ op: id, ...summary })
      } finally {
        abortRef.current = null
        setRunning(null)
      }
    })()
  }

  const startBatch = (op) => {
    beginRun('op', op, (signal) => runner({
      op,
      paths: list,
      signal,
      onProgress: (next) => setProgress(next),
    }))
  }

  const startPipeline = (presetId) => {
    beginRun('preset', presetId, (signal) => pipelineRunner({
      presetId,
      paths: list,
      signal,
      onProgress: (next) => setProgress(next),
    }))
  }

  const downloadZip = async () => {
    if (running || list.length === 0) return
    setRunError('')
    setZip({ phase: 'pending' })
    let result
    try {
      result = await zipExporter(list, 'collection')
    } catch (error) {
      setZip({ phase: 'error', message: String(error?.message || error || '') })
      return
    }
    if (!result?.ok) {
      setZip({ phase: 'error', message: result?.message || result?.code || '' })
      return
    }
    const filename = result.filename || 'collection.zip'
    if (!saveBlob(result.blob, filename)) {
      setZip({ phase: 'error', message: en ? 'Download unavailable' : '当前环境不支持文件下载' })
      return
    }
    setZip({ phase: 'done', filename })
  }

  const cancelBatch = () => {
    abortRef.current?.abort()
  }

  const activeLabel = active?.kind === 'preset'
    ? WORKSHOP_PIPELINE.presets.find((preset) => preset.id === active.id)
    : BATCH_PRESETS.find((item) => item.op === active?.id)
  const activeName = active?.kind === 'preset'
    ? (en ? activeLabel?.label?.en : activeLabel?.label?.zh) || active.id
    : (en ? activeLabel?.en : activeLabel?.zh) || active?.id
  // 链尾是 `vectorize` 时本机直接出 SVG，说「完成」；否则只是把 GPU 任务送进队列。
  const endsWithSvg = active?.kind === 'preset'
    ? activeLabel?.steps?.at(-1)?.op === 'vectorize'
    : active?.id === 'vectorize'
  const ratio = progress && progress.total > 0 ? Math.round((progress.completed / progress.total) * 100) : 0

  // 只有一个 role="status"：运行中显示进度，结束后显示打包结果或批量汇总。
  let statusText = ''
  if (running && progress) {
    statusText = en
      ? `${activeName} ${progress.completed}/${progress.total} (${ratio}%)`
      : `${activeName} ${progress.completed}/${progress.total}（${ratio}%）`
  } else if (!running && zip?.phase === 'pending') {
    statusText = en ? 'Packing ZIP…' : '正在打包 ZIP…'
  } else if (!running && zip?.phase === 'error') {
    statusText = zip.message || (en ? 'ZIP export failed' : 'ZIP 打包失败')
  } else if (!running && zip?.phase === 'done') {
    statusText = en ? `Done: ${zip.filename}` : `完成：${zip.filename}`
  } else if (!running && runError) {
    statusText = runError
  } else if (!running && progress) {
    const failedPart = progress.failed > 0
      ? (en ? `, ${progress.failed} failed` : `，失败 ${progress.failed}`)
      : ''
    const cancelledPart = progress.cancelled ? (en ? ' (cancelled)' : '（已取消剩余）') : ''
    if (endsWithSvg) {
      statusText = en
        ? `Done: ${progress.succeeded} ok${failedPart}${cancelledPart}`
        : `完成：成功 ${progress.succeeded}${failedPart}${cancelledPart}`
    } else {
      statusText = en
        ? `Queued ${progress.succeeded}${failedPart}${cancelledPart}`
        : `已入队 ${progress.succeeded} 项${failedPart}${cancelledPart}`
    }
  }

  return (
    <div ref={rootRef} className="ofs-batch-workshop" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', position: 'relative' }}>
      <button
        type="button"
        className="ofs-chip"
        disabled={disabled || Boolean(running)}
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => setOpen((prev) => !prev)}
      >
        <Icon name="sliders" size={12} />
        {en ? 'Batch Workshop' : '批量送入工坊'}
      </button>

      {open && !running ? (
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

          <div
            role="group"
            aria-label={en ? 'Pipelines' : '流水线'}
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: '4px',
              marginTop: '4px',
              paddingTop: '4px',
              borderTop: '1px solid var(--border, rgba(128,128,128,0.28))',
            }}
          >
            <span style={{ fontSize: '11px', color: 'var(--fg-muted, inherit)', padding: '0 4px' }}>
              {en ? 'Pipeline' : '流水线'}
            </span>
            {WORKSHOP_PIPELINE.presets.map((preset) => {
              const gpuSteps = gpuStepCountOf(preset)
              const chain = chainOf(preset)
              return (
                <button
                  key={preset.id}
                  type="button"
                  role="menuitem"
                  className="ofs-batch-workshop-pipeline"
                  title={en ? preset.hint.en : preset.hint.zh}
                  style={{ justifyContent: 'flex-start', width: '100%', textAlign: 'left' }}
                  onClick={() => startPipeline(preset.id)}
                >
                  {`${en ? preset.label.en : preset.label.zh} · ${chain}`}
                  {gpuSteps > 0 ? ` · ${gpuSteps} GPU` : ''}
                </button>
              )
            })}
          </div>

          {list.length > 0 ? (
            <button
              type="button"
              role="menuitem"
              className="ofs-chip"
              title={en ? 'Pack the selected works into one ZIP' : '把所选作品打包成一个 ZIP'}
              style={{
                justifyContent: 'flex-start',
                width: '100%',
                marginTop: '4px',
                paddingTop: '6px',
                borderTop: '1px solid var(--border, rgba(128,128,128,0.28))',
              }}
              onClick={() => {
                setOpen(false)
                void downloadZip()
              }}
            >
              <Icon name="download" size={12} />
              {en ? `Download ZIP (${list.length})` : `打包下载 ZIP（${list.length}）`}
            </button>
          ) : null}
        </div>
      ) : null}

      {statusText ? (
        <span
          role="status"
          className="ofs-batch-workshop-progress"
          style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: 'var(--fg-muted, inherit)' }}
        >
          <span>{statusText}</span>
          {running ? (
            <button type="button" className="ofs-chip" onClick={cancelBatch}>
              {en ? 'Cancel' : '取消'}
            </button>
          ) : null}
        </span>
      ) : null}
    </div>
  )
}

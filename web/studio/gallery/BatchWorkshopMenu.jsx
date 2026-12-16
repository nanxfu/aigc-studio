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

import { WORKSHOP, WORKSHOP_PIPELINE } from '../../../shared/contract.js'
import { translator } from '../../i18n.js'
import { formatText } from '../../logic/format.js'
import {
  exportWorkshopZip,
  runBatchWorkshopOps,
  runWorkshopPreset,
} from '../../query/useWorkshopJobs.ts'
import { Icon } from '../icons.jsx'

const BATCH_OP_IDS = ['cutout', 'vectorize', 'pbr', 'depth']

/** 只有 GPU 算子会占队列；`vectorize` 是本机 WASM，不消耗 GPU 任务。 */
const GPU_STEP_OPS = new Set(Object.keys(WORKSHOP_PIPELINE.stepOpOfTool))

function stepLabelOf(translate, op) {
  if (op === 'upscale') return translate('studio.imageTool.upscale')
  if (WORKSHOP.tools.includes(op)) return translate(`studio.workshop.tool.${op}`)
  return op
}

/** 预设的本地化算子链文本：`抹除背景 → SVG 矢量`，用于按钮上标明这一步要走多远。 */
function chainOf(preset, translate) {
  return preset.steps.map((step) => stepLabelOf(translate, step.op)).join(' → ')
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
  t: propT = null,
  paths = [],
  disabled = false,
  runner = runBatchWorkshopOps,
  pipelineRunner = runWorkshopPreset,
  zipExporter = exportWorkshopZip,
  onComplete = null,
}) {
  const t = translator({ t: propT })
  const [open, setOpen] = React.useState(false)
  // 运行中状态统一成 `{ kind: 'op' | 'preset', id }`，单算子与流水线共用进度 / 取消 UI。
  const [running, setRunning] = React.useState(null)
  const [active, setActive] = React.useState(null)
  const [progress, setProgress] = React.useState(null)
  const [zip, setZip] = React.useState(null)
  const [runError, setRunError] = React.useState('')
  const abortRef = React.useRef(null)
  const rootRef = React.useRef(null)
  const triggerRef = React.useRef(null)
  const menuRef = React.useRef(null)
  const pendingFocusEdgeRef = React.useRef('first')

  React.useEffect(() => () => {
    abortRef.current?.abort()
  }, [])

  React.useEffect(() => {
    if (!open) return undefined
    const onPointerDown = (event) => {
      if (rootRef.current && !rootRef.current.contains(event.target)) setOpen(false)
    }
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        setOpen(false)
        triggerRef.current?.focus?.()
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    const items = menuRef.current ? Array.from(menuRef.current.querySelectorAll('[role="menuitem"]:not(:disabled)')) : []
    if (items.length > 0) {
      const target = pendingFocusEdgeRef.current === 'last' ? items[items.length - 1] : items[0]
      target?.focus?.()
    }
    pendingFocusEdgeRef.current = 'first'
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
          setRunError(summary.message || t('studio.workshop.batch.pipelineRejected'))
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
      setZip({ phase: 'error', message: t('studio.workshop.batch.zipUnavailable') })
      return
    }
    setZip({ phase: 'done', filename })
  }

  const cancelBatch = () => {
    abortRef.current?.abort()
  }

  const activePreset = active?.kind === 'preset'
    ? WORKSHOP_PIPELINE.presets.find((preset) => preset.id === active.id)
    : null
  const activeName = active?.kind === 'preset'
    ? t(`studio.workshop.batch.preset.${active.id}.label`)
    : (active?.id ? t(`studio.workshop.batch.op.${active.id}`) : '')
  // 链尾是 `vectorize` 时本机直接出 SVG，说「完成」；否则只是把 GPU 任务送进队列。
  const endsWithSvg = active?.kind === 'preset'
    ? activePreset?.steps?.at(-1)?.op === 'vectorize'
    : active?.id === 'vectorize'
  const ratio = progress && progress.total > 0 ? Math.round((progress.completed / progress.total) * 100) : 0

  // 只有一个 role="status"：运行中显示进度，结束后显示打包结果或批量汇总。
  let statusText = ''
  if (running && progress) {
    statusText = formatText(t('studio.workshop.batch.progress'), {
      name: activeName,
      completed: progress.completed,
      total: progress.total,
      ratio,
    })
  } else if (!running && zip?.phase === 'pending') {
    statusText = t('studio.workshop.batch.zipPacking')
  } else if (!running && zip?.phase === 'error') {
    statusText = zip.message || t('studio.workshop.batch.zipFailed')
  } else if (!running && zip?.phase === 'done') {
    statusText = formatText(t('studio.workshop.batch.zipDone'), { filename: zip.filename })
  } else if (!running && runError) {
    statusText = runError
  } else if (!running && progress) {
    const failedPart = progress.failed > 0
      ? formatText(t('studio.workshop.batch.failedPart'), { failed: progress.failed })
      : ''
    const cancelledPart = progress.cancelled ? t('studio.workshop.batch.cancelledPart') : ''
    statusText = formatText(
      t(endsWithSvg ? 'studio.workshop.batch.summarySvg' : 'studio.workshop.batch.summaryQueued'),
      {
        succeeded: progress.succeeded,
        failedPart,
        cancelledPart,
      },
    )
  }

  function handleTriggerKeyDown(event) {
    if (disabled || Boolean(running)) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      pendingFocusEdgeRef.current = event.key === 'ArrowUp' ? 'last' : 'first'
      setOpen(true)
    }
  }

  function handleMenuKeyDown(event) {
    const menu = menuRef.current
    if (!menu) return
    if (event.key === 'Tab') {
      setOpen(false)
      return
    }
    const items = Array.from(menu.querySelectorAll('[role="menuitem"]:not(:disabled)'))
    if (items.length === 0) return
    const currentIndex = items.indexOf(document.activeElement)
    let nextIndex = -1
    if (event.key === 'ArrowDown') {
      nextIndex = currentIndex >= 0 ? (currentIndex + 1) % items.length : 0
    } else if (event.key === 'ArrowUp') {
      nextIndex = currentIndex >= 0 ? (currentIndex - 1 + items.length) % items.length : items.length - 1
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = items.length - 1
    }
    if (nextIndex >= 0) {
      event.preventDefault()
      items[nextIndex]?.focus?.()
    }
  }

  return (
    <div ref={rootRef} className="ofs-batch-workshop">
      <button
        ref={triggerRef}
        type="button"
        className={open ? 'ofs-chip is-on' : 'ofs-chip'}
        disabled={disabled || Boolean(running)}
        aria-expanded={open}
        aria-haspopup="menu"
        onKeyDown={handleTriggerKeyDown}
        onClick={() => {
          pendingFocusEdgeRef.current = 'first'
          setOpen((prev) => !prev)
        }}
      >
        <Icon name="sliders" size={12} />
        {t('studio.workshop.batch.trigger')}
      </button>

      {open && !running ? (
        <div
          ref={menuRef}
          role="menu"
          className="ofs-batch-workshop-menu"
          onKeyDown={handleMenuKeyDown}
        >
          {BATCH_OP_IDS.map((op) => (
            <button
              key={op}
              type="button"
              role="menuitem"
              className="ofs-batch-workshop-item"
              onClick={() => startBatch(op)}
            >
              {t(`studio.workshop.batch.op.${op}`)}
            </button>
          ))}

          <div
            role="group"
            aria-label={t('studio.workshop.batch.pipelines')}
            className="ofs-batch-workshop-group"
          >
            <span className="ofs-batch-workshop-group-label">
              {t('studio.workshop.batch.pipelineLabel')}
            </span>
            {WORKSHOP_PIPELINE.presets.map((preset) => {
              const gpuSteps = gpuStepCountOf(preset)
              const chain = chainOf(preset, t)
              const label = t(`studio.workshop.batch.preset.${preset.id}.label`)
              const hint = t(`studio.workshop.batch.preset.${preset.id}.hint`)
              const gpuTag = gpuSteps > 0 ? ` · ${formatText(t('studio.workshop.batch.gpuCount'), { count: gpuSteps })}` : ''
              return (
                <button
                  key={preset.id}
                  type="button"
                  role="menuitem"
                  className="ofs-batch-workshop-item ofs-batch-workshop-pipeline"
                  title={hint}
                  onClick={() => startPipeline(preset.id)}
                >
                  {`${label} · ${chain}${gpuTag}`}
                </button>
              )
            })}
          </div>

          {list.length > 0 ? (
            <div className="ofs-batch-workshop-group">
              <button
                type="button"
                role="menuitem"
                className="ofs-batch-workshop-item"
                title={t('studio.workshop.batch.zipHint')}
                onClick={() => {
                  setOpen(false)
                  void downloadZip()
                }}
              >
                <Icon name="download" size={12} />
                {formatText(t('studio.workshop.batch.zip'), { count: list.length })}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {statusText ? (
        <span role="status" className="ofs-batch-workshop-progress">
          <span>{statusText}</span>
          {running ? (
            <button type="button" className="ofs-chip" onClick={cancelBatch}>
              {t('studio.workshop.cancel')}
            </button>
          ) : null}
        </span>
      ) : null}
    </div>
  )
}

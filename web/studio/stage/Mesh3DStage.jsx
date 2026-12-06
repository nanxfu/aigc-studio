/**
 * 3D 创作专用舞台（图生 3D 待命 / 源图检视 / 生成中）。
 *
 * 与 2D 文生图的「灵感墙 / 取景框」严格区分：在 3D 创作模式下，舞台中央是
 * 面向单物体概念图的「转盘检视台」：
 *  - 未选源图：支持直接拖入本地文件或作品条缩略图，并提供一键选用最近作品的入口；
 *  - 已选源图：居中铺在透明棋盘格光桌上，即时呈现 Alpha 就绪度、尺寸与「源图 → 去背 → 3D 重建」流水线；
 *  - 生成中：保留源图并叠加克制的灰阶扫描反馈与实时阶段读数。
 */

import React from 'react'

import { MESH3D } from '../../../shared/contract.js'
import {
  mesh3dAlphaStateOf,
  mesh3dModelOf,
  normalizeMesh3dFaces,
  normalizeMesh3dModel,
} from '../../logic/mesh3dForm.js'
import { referenceListOf } from '../../logic/reference.js'
import { jobProgressText } from '../../logic/status.js'
import { filesOf, hasFilePayload, hasWorkDragPayload, workDragPathOf } from '../drag.js'
import { Icon } from '../icons.jsx'
import '../../styles/mesh3d.css'

const RECENT_LIMIT = 5

function cloudProviderNameOf(t, compute) {
  const active = compute?.session?.provider
  const provider = ['kaggle', 'colab', 'salad', 'private-worker', 'vast'].includes(active)
    ? active
    : compute?.workshopCloudProvider || 'kaggle'
  return t(`studio.preset.providerName.${provider}`)
}

export function Mesh3DStage({ t, ui, form, actions, library, compute }) {
  const references = referenceListOf(form?.form?.references)
  const source = references[0] || null
  const modelId = normalizeMesh3dModel(form?.form?.mesh3dModel)
  const selectedModel = React.useMemo(() => mesh3dModelOf(modelId), [modelId])
  const faces = normalizeMesh3dFaces(form?.form?.mesh3dFaces)
  const autoCutout = form?.form?.mesh3dAutoCutout !== false
  const queued = Boolean(actions?.mesh3dJobId)
  const activeJob = compute?.activeJob && compute.activeJob.mediaType === 'mesh3d'
    ? compute.activeJob
    : null

  const [dragging, setDragging] = React.useState(false)
  const [sourceInfo, setSourceInfo] = React.useState(null)
  const dragDepthRef = React.useRef(0)
  const inputRef = React.useRef(null)

  React.useEffect(() => {
    let cancelled = false
    setSourceInfo(null)
    if (!source?.url || typeof document === 'undefined' || typeof Image !== 'function') {
      return undefined
    }
    const img = new Image()
    img.decoding = 'async'
    img.onload = () => {
      if (cancelled) return
      const width = img.naturalWidth || img.width
      const height = img.naturalHeight || img.height
      if (!width || !height) return
      let alpha = { transparent: false, visible: true, ok: false }
      try {
        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height
        const ctx = canvas.getContext('2d')
        if (ctx) {
          ctx.drawImage(img, 0, 0, width, height)
          const pixels = ctx.getImageData(0, 0, width, height)
          alpha = mesh3dAlphaStateOf({ width, height, data: pixels.data })
        }
      } catch {}
      if (!cancelled) setSourceInfo({ width, height, alpha })
    }
    img.src = source.url
    return () => { cancelled = true }
  }, [source?.url])

  const recentWorks = React.useMemo(() => {
    const list = Array.isArray(library?.gallery) ? library.gallery : []
    return list
      .filter(
        (entry) =>
          entry &&
          entry.image &&
          entry.image.path &&
          entry.image.mediaType !== 'video' &&
          entry.image.mediaType !== 'mesh3d',
      )
      .slice(0, RECENT_LIMIT)
  }, [library?.gallery])

  const currentStageWork =
    library?.workspaceMode === 'work' &&
    library?.selected?.image?.path &&
    library.selected.image.mediaType !== 'video' &&
    library.selected.image.mediaType !== 'mesh3d'
      ? library.selected
      : null

  function openPicker() {
    inputRef.current?.click?.()
  }

  function dragKindOf(event) {
    if (hasWorkDragPayload(event)) return 'work'
    if (hasFilePayload(event)) return 'file'
    return ''
  }

  function onDragEnter(event) {
    if (!dragKindOf(event)) return
    event.preventDefault?.()
    event.stopPropagation?.()
    dragDepthRef.current += 1
    setDragging(true)
  }

  function onDragOver(event) {
    if (!dragKindOf(event)) return
    event.preventDefault?.()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
  }

  function onDragLeave(event) {
    if (!dragKindOf(event)) return
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setDragging(false)
  }

  function onDrop(event) {
    const kind = dragKindOf(event)
    if (!kind) return
    event.preventDefault?.()
    event.stopPropagation?.()
    dragDepthRef.current = 0
    setDragging(false)
    if (kind === 'work') {
      const path = workDragPathOf(event.dataTransfer)
      const entry =
        ui?.draggingWork && path && ui.draggingWork.path === path ? ui.draggingWork.entry : null
      ui?.setDraggingWork?.(null)
      if (entry || path) actions?.setMesh3dSource?.(entry || path)
      return
    }
    const files = filesOf(event.dataTransfer)
    if (files.length > 0 && typeof actions?.uploadReferenceFiles === 'function') {
      Promise.resolve(actions.uploadReferenceFiles(files.slice(0, 1))).then((count) => {
        if (count > 0) actions?.clearMesh3dExtraReferences?.()
      })
    }
  }

  const longEdge = sourceInfo ? Math.max(sourceInfo.width, sourceInfo.height) : 0
  const tooSmall = Boolean(sourceInfo && longEdge < MESH3D.minInputEdge)
  const alphaEmpty = Boolean(sourceInfo && !sourceInfo.alpha.visible)
  const alphaReady = Boolean(sourceInfo && sourceInfo.alpha.ok)
  const needsCutout = Boolean(sourceInfo && sourceInfo.alpha.visible && !sourceInfo.alpha.ok && autoCutout)
  const alphaBlocked = Boolean(sourceInfo && sourceInfo.alpha.visible && !sourceInfo.alpha.ok && !autoCutout)

  let readinessTone = 'idle'
  let readinessLabel = t('studio.mesh3d.stageWaitingSource')
  if (queued) {
    readinessTone = 'active'
    readinessLabel = activeJob
      ? jobProgressText(t, activeJob, compute?.sessionState)
      : t('studio.mesh3d.generating')
  } else if (source) {
    if (tooSmall) {
      readinessTone = 'error'
      readinessLabel = t('studio.mesh3d.tooSmall')
    } else if (alphaEmpty) {
      readinessTone = 'error'
      readinessLabel = t('studio.mesh3d.stageAlphaEmptyShort')
    } else if (alphaReady) {
      readinessTone = 'ok'
      readinessLabel = t('studio.mesh3d.stageAlphaReadyShort')
    } else if (needsCutout) {
      readinessTone = 'neutral'
      readinessLabel = t('studio.mesh3d.stageWillCutoutShort')
    } else if (alphaBlocked) {
      readinessTone = 'warn'
      readinessLabel = t('studio.mesh3d.stageNeedAlphaShort')
    } else {
      readinessTone = 'neutral'
      readinessLabel = t('studio.mesh3d.stageCheckingSource')
    }
  }

  const providerName = cloudProviderNameOf(t, compute)

  return (
    <div
      className={`ofs-mesh3d-stage${dragging ? ' is-dragging' : ''}${queued ? ' is-generating' : ''}`}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <input
        ref={inputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        hidden
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => {
          const files = Array.from(event.target.files || []).filter(Boolean).slice(0, 1)
          event.target.value = ''
          if (files.length > 0) {
            Promise.resolve(actions?.uploadReferenceFiles?.(files)).then((count) => {
              if (count > 0) actions?.clearMesh3dExtraReferences?.()
            })
          }
        }}
      />

      {/* 顶部轻量规格栏：与视频舞台 HUD 同语汇，交代当前 3D 模型与输出类型 */}
      <div className="ofs-mesh3d-stage-hud">
        <span className="ofs-mesh3d-hud-pill">
          <Icon name="cube" size={12} />
          <span>{selectedModel.label}</span>
        </span>
        <span className="ofs-mesh3d-hud-spec">
          {selectedModel.texture ? t('studio.mesh3d.badgePbr') : t('studio.mesh3d.badgeGeometry')}
          {' · '}
          {faces.toLocaleString()} {t('studio.mesh3d.triangles')}
          {' · '}
          {providerName}
        </span>
      </div>

      {/* 主检视区：未选源图时为可拖放转盘引导，已选源图时在透明棋盘格上居中检视 */}
      <div className="ofs-mesh3d-stage-surface">
        {source ? (
          <div className="ofs-mesh3d-stage-preview">
            <div className={`ofs-mesh3d-stage-plate${alphaReady ? ' is-alpha' : ''}`}>
              <img
                src={source.url}
                alt={source.name || source.path}
                className="ofs-mesh3d-stage-img"
                draggable={false}
              />
              {queued ? <span className="ofs-mesh3d-scanline" aria-hidden="true" /> : null}
            </div>
            <div className="ofs-mesh3d-stage-caption">
              <span className={`ofs-mesh3d-status-badge is-${readinessTone}`}>
                <span className="ofs-mesh3d-status-dot" aria-hidden="true" />
                {readinessLabel}
              </span>
              {sourceInfo ? (
                <span className="ofs-mesh3d-dim-tag">
                  {sourceInfo.width} × {sourceInfo.height}
                </span>
              ) : null}
              {!queued ? (
                <button
                  type="button"
                  className="ofs-mesh3d-inline-link"
                  onClick={openPicker}
                >
                  {t('studio.mesh3d.replaceSource')}
                </button>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="ofs-mesh3d-stage-empty">
            <div className="ofs-mesh3d-turntable-mark" aria-hidden="true">
              <svg viewBox="0 0 120 72" width="120" height="72" fill="none">
                <ellipse cx="60" cy="48" rx="46" ry="15" stroke="currentColor" strokeOpacity="0.18" strokeWidth="1.2" />
                <ellipse cx="60" cy="48" rx="28" ry="9" stroke="currentColor" strokeOpacity="0.12" strokeWidth="1" />
                <path d="M60 12L82 24.5V49.5L60 62L38 49.5V24.5L60 12Z" stroke="currentColor" strokeOpacity="0.45" strokeWidth="1.4" strokeLinejoin="round" />
                <path d="M60 12V37M60 37L82 24.5M60 37L38 24.5M60 37V62" stroke="currentColor" strokeOpacity="0.24" strokeWidth="1.1" strokeLinejoin="round" />
              </svg>
            </div>
            <h2 className="ofs-mesh3d-stage-title">
              {dragging ? t('studio.mesh3d.sourceDrop') : t('studio.mesh3d.stageEmptyTitle')}
            </h2>
            <p className="ofs-mesh3d-stage-desc">
              {t('studio.mesh3d.stageEmptyHint')}
            </p>
            <div className="ofs-mesh3d-stage-cta">
              <button
                type="button"
                className="ofs-btn is-quiet"
                onClick={openPicker}
                disabled={Boolean(actions?.referenceUploading)}
              >
                <Icon name="plus" size={14} />
                {t('studio.import.choose')}
              </button>
              {currentStageWork ? (
                <button
                  type="button"
                  className="ofs-btn is-quiet"
                  onClick={() => actions?.setMesh3dSource?.(currentStageWork)}
                >
                  <Icon name="image" size={14} />
                  {t('studio.mesh3d.useCurrentWork')}
                </button>
              ) : null}
            </div>

            {recentWorks.length > 0 ? (
              <div className="ofs-mesh3d-stage-recent">
                <span className="ofs-mesh3d-stage-recent-label">
                  {t('studio.mesh3d.recentWorks')}
                </span>
                <div className="ofs-mesh3d-stage-recent-row">
                  {recentWorks.map((entry) => (
                    <button
                      type="button"
                      key={entry.image.path}
                      className="ofs-mesh3d-recent-thumb"
                      title={entry.item?.prompt || entry.image.path}
                      onClick={() => actions?.setMesh3dSource?.(entry)}
                    >
                      <img src={entry.image.url} alt="" loading="lazy" draggable={false} />
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        )}
      </div>

      {/* 底部三段式流水线可视化：源图 → 背景处理 → 3D 重建 */}
      <ol className="ofs-mesh3d-pipeline" aria-label={t('studio.mesh3d.pipelineLabel')}>
        <li className={`ofs-mesh3d-step${source ? (tooSmall || alphaEmpty ? ' is-error' : ' is-done') : ' is-current'}`}>
          <span className="ofs-mesh3d-step-dot" aria-hidden="true" />
          <div>
            <strong>{t('studio.mesh3d.stepSource')}</strong>
            <span>
              {source
                ? sourceInfo
                  ? `${sourceInfo.width}×${sourceInfo.height}`
                  : source.name || t('studio.mesh3d.stepReady')
                : t('studio.mesh3d.stepPending')}
            </span>
          </div>
        </li>
        <li className={`ofs-mesh3d-step${alphaReady ? ' is-done' : alphaBlocked ? ' is-warn' : source && needsCutout ? ' is-current' : ''}`}>
          <span className="ofs-mesh3d-step-dot" aria-hidden="true" />
          <div>
            <strong>{t('studio.mesh3d.stepCutout')}</strong>
            <span>
              {alphaReady
                ? t('studio.mesh3d.stepCutoutReused')
                : autoCutout
                  ? t('studio.mesh3d.stepCutoutAuto')
                  : t('studio.mesh3d.stepCutoutManual')}
            </span>
          </div>
        </li>
        <li className={`ofs-mesh3d-step${queued ? ' is-active' : ''}`}>
          <span className="ofs-mesh3d-step-dot" aria-hidden="true" />
          <div>
            <strong>{t('studio.mesh3d.stepReconstruct')}</strong>
            <span>
              {queued
                ? t('studio.mesh3d.generating')
                : `${selectedModel.texture ? t('studio.mesh3d.badgePbr') : t('studio.mesh3d.badgeGeometry')} · ${(faces / 1000).toFixed(0)}k`}
            </span>
          </div>
        </li>
      </ol>
    </div>
  )
}

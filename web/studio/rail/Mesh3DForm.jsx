/**
 * 创作左栏的 3D 专用表单（图生 3D）。
 *
 * 只保留 3D 任务真正消费的输入：源图、是否自动去背、模型与目标三角面数。
 * Prompt / 负向词 / 画幅 / 步数 / CFG / LoRA / 生成张数都不属于 3D 任务，不渲染、不提交。
 *
 * 源图槽与 2D 创作共用同一份 `form.references`（单张）：这样可以沿用作品库选取、
 * 拖放与草稿托管的既有语义，同时提交时只取第一张。
 */

import React from 'react'

import { MESH3D } from '../../../shared/contract.js'
import { formatText } from '../../logic/format.js'
import {
  MESH3D_FACE_OPTIONS,
  mesh3dAlphaStateOf,
  mesh3dModelOf,
  mesh3dRemoteCapabilities,
  mesh3dSubmitGate,
  normalizeMesh3dFaces,
  normalizeMesh3dModel,
} from '../../logic/mesh3dForm.js'
import { referenceListOf } from '../../logic/reference.js'
import { filesOf, hasFilePayload, hasWorkDragPayload, workDragPathOf } from '../drag.js'
import { Icon } from '../icons.jsx'
import { useSlidingThumb } from '../hooks/useSlidingThumb.js'
import { Fieldset } from './Fieldset.jsx'

/** 从作品选择一次最多列几张（与 2D 参考槽同口径，复用已加载历史）。 */
const PICK_LIMIT = 8

/** 分段控件里的模型名去掉统一的 PBR 后缀；能力由右侧读数与详情说明承担。 */
function modelTabLabelOf(model) {
  return String(model?.label || '').replace(/\s*\(PBR\)$/, '')
}

/** 单选组的方向键 / Home / End：切换后把焦点交给新选中项。 */
function moveRadioSelection(event, values, current, onChange) {
  const key = event.key
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key)) return
  event.preventDefault()
  const index = Math.max(0, values.indexOf(current))
  const next =
    key === 'Home'
      ? values[0]
      : key === 'End'
        ? values[values.length - 1]
        : values[
            (index + (key === 'ArrowLeft' || key === 'ArrowUp' ? -1 : 1) + values.length) %
              values.length
          ]
  if (next === undefined) return
  onChange(next)
  const group = event.currentTarget.closest?.('[role="radiogroup"]')
  group?.querySelector(`[data-value="${String(next)}"]`)?.focus()
}

/** 主按钮的视觉状态：排队中 / 正在自动去背 / 正在提交。 */
function submitLabelKeyOf({ busy, cutoutBusy, queued }) {
  if (cutoutBusy) return 'studio.mesh3d.autoCutoutRunning'
  if (busy) return 'studio.mesh3d.submitting'
  if (queued) return 'studio.mesh3d.generating'
  return 'studio.mesh3d.convert'
}

export function Mesh3DForm({ t, ui, form, actions, library, compute, locked = false }) {
  const references = referenceListOf(form?.form?.references)
  const source = references[0] || null
  const modelId = normalizeMesh3dModel(form?.form?.mesh3dModel)
  const faces = normalizeMesh3dFaces(form?.form?.mesh3dFaces)
  const autoCutout = form?.form?.mesh3dAutoCutout !== false
  const [picking, setPicking] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [cutoutBusy, setCutoutBusy] = React.useState(false)
  const [status, setStatus] = React.useState('')
  const [dragging, setDragging] = React.useState(false)
  const inputRef = React.useRef(null)
  const dragDepthRef = React.useRef(0)
  const aliveRef = React.useRef(true)
  const [sourcePixels, setSourcePixels] = React.useState(null)
  const activePathRef = React.useRef('')
  const [preflight, setPreflight] = React.useState(null)
  const modelSegRef = React.useRef(null)
  const faceSegRef = React.useRef(null)
  useSlidingThumb(modelSegRef, modelId)
  useSlidingThumb(faceSegRef, String(faces))

  /** 参数变化即让上一次提交结果失效，避免旧的成功 / 失败提示挂在新配置上。 */
  function changeParameter(patch) {
    if (typeof form?.patchForm !== 'function') return
    form.patchForm(patch)
    setPreflight(null)
    setStatus('')
  }

  const selectedModel = React.useMemo(() => mesh3dModelOf(modelId), [modelId])
  const capabilities = React.useMemo(() => mesh3dRemoteCapabilities(compute), [compute])
  const queued = Boolean(actions?.mesh3dJobId)
  const viewingMesh = library?.selected?.image?.mediaType === 'mesh3d'
  const addedPaths = new Set(references.map((item) => item.path))
  const pickable = (Array.isArray(library?.gallery) ? library.gallery : [])
    .filter(
      (entry) =>
        entry &&
        entry.image &&
        entry.image.path &&
        entry.image.mediaType !== 'video' &&
        entry.image.mediaType !== 'mesh3d' &&
        !addedPaths.has(entry.image.path),
    )
    .slice(0, PICK_LIMIT)

  React.useEffect(
    () => () => {
      aliveRef.current = false
    },
    [],
  )

  // 换源图时重新读取 RGBA，用于 Alpha 判定与提交前的自动去背判断。
  React.useEffect(() => {
    let cancelled = false
    setSourcePixels(null)
    if (!source?.url || typeof document === 'undefined' || typeof Image !== 'function')
      return undefined
    const image = new Image()
    image.decoding = 'async'
    image.onload = () => {
      if (cancelled) return
      const width = image.naturalWidth || image.width
      const height = image.naturalHeight || image.height
      if (!width || !height) return
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const context = canvas.getContext('2d')
      if (!context) return
      context.drawImage(image, 0, 0, width, height)
      try {
        const pixels = context.getImageData(0, 0, width, height)
        if (!cancelled) setSourcePixels({ width, height, data: pixels.data })
      } catch {}
    }
    image.src = source.url
    return () => {
      cancelled = true
    }
  }, [source?.url])

  React.useEffect(() => {
    if (!source?.path) return
    activePathRef.current = source.path
  }, [source?.path])

  const alpha = mesh3dAlphaStateOf(sourcePixels)
  const gate =
    preflight && preflight.path === source?.path && preflight.ok === false
      ? preflight
      : mesh3dSubmitGate({
          pixels: sourcePixels,
          hasSource: Boolean(source),
          model: selectedModel,
          capabilities,
          autoCutout,
        })
  const gateText = gate.ok ? '' : t(`studio.mesh3d.${gate.reason}`)
  // 全透明图没有主体，自动去背也救不回来：不进入抠图路径，由门禁直接拦下。
  const needsCutout = Boolean(sourcePixels && alpha.visible && !alpha.ok && autoCutout)
  const submitDisabled = Boolean(locked || busy || queued || !source || (!gate.ok && !needsCutout))

  function openPicker() {
    const input = inputRef.current
    if (input && typeof input.click === 'function') input.click()
  }

  if (viewingMesh) {
    return (
      <div className="ofs-mesh3d-form">
        <div className="ofs-panel-scroll">
          <div className="ofs-mesh3d-intro">
            <span className="ofs-mesh3d-intro-icon">
              <Icon name="cube" size={16} />
            </span>
            <div>
              <h3>{t('studio.mesh3d.title')}</h3>
              <p>{t('studio.mesh3d.formHint')}</p>
            </div>
          </div>
        </div>
        <div className="ofs-panel-foot">
          <button
            type="button"
            className="ofs-btn is-primary ofs-generate"
            onClick={() => actions?.newMesh3dCreation?.()}
          >
            <Icon name="plus" size={16} />
            {t('studio.rail.newCreation')}
          </button>
          <button
            type="button"
            className="ofs-btn ofs-mesh3d-back"
            onClick={() => actions?.switchCreationMode?.('image')}
          >
            <Icon name="image" size={14} />
            {t('studio.creationType.image')}
          </button>
        </div>
      </div>
    )
  }

  function setSingleReference(value) {
    if (typeof actions?.setMesh3dSource !== 'function') return
    actions.setMesh3dSource(value)
  }

  function dragKindOf(event) {
    if (hasWorkDragPayload(event)) return 'work'
    if (hasFilePayload(event)) return 'file'
    return ''
  }

  function onDragEnter(event) {
    const kind = dragKindOf(event)
    if (!kind) return
    event.preventDefault?.()
    event.stopPropagation?.()
    dragDepthRef.current += 1
    setDragging(true)
  }

  function onDragOver(event) {
    const kind = dragKindOf(event)
    if (!kind) return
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
      if (entry || path) setSingleReference(entry || path)
      return
    }
    const files = filesOf(event.dataTransfer)
    if (files.length > 0 && typeof actions?.uploadReferenceFiles === 'function') {
      const upload = actions.uploadReferenceFiles
      Promise.resolve(upload(files.slice(0, 1))).then((count) => {
        if (count > 0 && typeof actions?.clearMesh3dExtraReferences === 'function') {
          actions.clearMesh3dExtraReferences()
        }
      })
    }
  }

  async function submit() {
    if (submitDisabled || typeof actions?.runMesh3d !== 'function' || !source) return
    setBusy(true)
    setStatus('')
    try {
      setPreflight(null)
      if (alpha.ok) {
        // 源图已有透明背景：直接复用现有 RGBA，不再重复跑本机去背。
        const reused = await actions.prepareMesh3dSource?.({
          source,
          pixels: sourcePixels,
          autoCutout: false,
        })
        if (reused?.imageB64) {
          const result = await actions.runMesh3d({
            sourcePath: activePathRef.current || source.path,
            imageB64: reused.imageB64,
            autoCutout: false,
            targetFaces: faces,
            model: selectedModel.id,
            texture: selectedModel.texture === true,
          })
          if (!result?.ok) setStatus(result?.message || t('studio.mesh3d.submitFailed'))
          else setStatus(t('studio.mesh3d.queued'))
          return
        }
      }
      // 只有「已经带透明前景」的图才跳过本机 rmbg；全透明 / 全不透明都交给 Host 明确拒绝，
      // 不在这里空转一次去背。
      if (needsCutout) {
        setCutoutBusy(true)
        setStatus(t('studio.mesh3d.autoCutoutRunning'))
      }
      const result = await actions.runMesh3d({
        sourcePath: activePathRef.current || source.path,
        imageB64: '',
        autoCutout,
        targetFaces: faces,
        model: selectedModel.id,
        texture: selectedModel.texture === true,
      })
      if (result?.preflight) {
        setPreflight({ ...result.preflight, path: source.path })
        if (!result.ok) setStatus(result?.message || '')
        return
      }
      if (!result?.ok) setStatus(result?.message || t('studio.mesh3d.submitFailed'))
      else setStatus(t('studio.mesh3d.queued'))
    } catch (error) {
      if (aliveRef.current) setStatus(error?.message || t('studio.mesh3d.submitFailed'))
    } finally {
      if (aliveRef.current) {
        setBusy(false)
        setCutoutBusy(false)
      }
    }
  }

  return (
    <div className="ofs-mesh3d-form">
      <div className="ofs-panel-scroll">
        <div className="ofs-mesh3d-intro">
          <span className="ofs-mesh3d-intro-icon">
            <Icon name="cube" size={16} />
          </span>
          <div className="ofs-mesh3d-intro-copy">
            <h3>{t('studio.mesh3d.creationTitle')}</h3>
            <p title={t('studio.mesh3d.creationHint')}>{t('studio.mesh3d.creationHint')}</p>
          </div>
        </div>

        <Fieldset
          title={t('studio.mesh3d.source')}
          hint={t('studio.mesh3d.sourceOptional')}
          action={<span className="ofs-fieldset-readout">{references.length} / 1</span>}
        >
          <div
            className={`ofs-mesh3d-source${dragging ? ' is-dragging' : ''}`}
            onDragEnter={onDragEnter}
            onDragOver={onDragOver}
            onDragLeave={onDragLeave}
            onDrop={onDrop}
          >
            <div className="ofs-mesh3d-source-row">
              {source ? (
                <div className="ofs-mesh3d-source-card">
                  <span className="ofs-mesh3d-source-thumb">
                    <img src={source.url} alt={source.name || source.path} draggable={false} />
                    <button
                      type="button"
                      className="ofs-ref-remove"
                      title={t('studio.reference.remove')}
                      aria-label={t('studio.reference.remove')}
                      onClick={() => actions?.removeReference?.(source.path)}
                    >
                      <Icon name="close" size={11} />
                    </button>
                  </span>
                  <p className="ofs-mesh3d-source-name" title={source.path}>
                    {source.name || source.path}
                  </p>
                </div>
              ) : (
                <div className="ofs-mesh3d-source-empty">
                  <Icon name="image" size={20} />
                  <p>{dragging ? t('studio.mesh3d.sourceDrop') : t('studio.mesh3d.sourceEmpty')}</p>
                </div>
              )}
              <div className="ofs-mesh3d-source-actions">
                <button
                  type="button"
                  className="ofs-btn"
                  onClick={openPicker}
                  disabled={Boolean(actions?.referenceUploading)}
                >
                  <Icon name="plus" size={14} />
                  {t('studio.import.choose')}
                </button>
                <button
                  type="button"
                  className={picking ? 'ofs-btn is-on' : 'ofs-btn'}
                  aria-expanded={picking}
                  onClick={() => setPicking((open) => !open)}
                >
                  <Icon name="images" size={14} />
                  {t('studio.reference.pickWork')}
                </button>
              </div>
            </div>
            <input
              ref={inputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              hidden
              tabIndex={-1}
              aria-hidden="true"
              onChange={(event) => {
                const files = Array.from(event.target.files || [])
                  .filter(Boolean)
                  .slice(0, 1)
                event.target.value = ''
                if (files.length > 0) {
                  Promise.resolve(actions?.uploadReferenceFiles?.(files)).then((count) => {
                    if (count > 0) actions?.clearMesh3dExtraReferences?.()
                  })
                }
              }}
            />
            {picking ? (
              <div
                className="ofs-mesh3d-picker"
                role="group"
                aria-label={t('studio.reference.pickWork')}
              >
                {pickable.length > 0 ? (
                  pickable.map((entry) => (
                    <button
                      type="button"
                      key={entry.image.path}
                      className="ofs-mesh3d-picker-item"
                      title={entry.item?.prompt || entry.image.path}
                      onClick={() => {
                        setSingleReference(entry)
                        setPicking(false)
                      }}
                    >
                      <img src={entry.image.url} alt="" loading="lazy" draggable={false} />
                    </button>
                  ))
                ) : (
                  <p className="ofs-hint is-left">{t('studio.reference.pickEmpty')}</p>
                )}
              </div>
            ) : null}
          </div>
        </Fieldset>

        <Fieldset title={t('studio.mesh3d.prepare')}>
          <div className="ofs-mesh3d-switch">
            <span>
              <strong>{t('studio.mesh3d.autoCutout')}</strong>
              <small>{t('studio.mesh3d.autoCutoutHint')}</small>
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={autoCutout ? 'true' : 'false'}
              aria-label={t('studio.mesh3d.autoCutout')}
              className={autoCutout ? 'ofs-mesh3d-switch-btn is-on' : 'ofs-mesh3d-switch-btn'}
              onClick={() => changeParameter({ mesh3dAutoCutout: !autoCutout })}
            >
              <span className="ofs-mesh3d-switch-thumb" aria-hidden="true" />
            </button>
          </div>
          {sourcePixels ? (
            <p className="ofs-hint is-left">
              {!alpha.visible
                ? t('studio.mesh3d.alphaEmpty')
                : needsCutout && autoCutout
                  ? t('studio.mesh3d.autoCutoutWillRun')
                  : alpha.ok
                    ? t('studio.mesh3d.alphaReady')
                    : t('studio.mesh3d.autoCutoutOffHint')}
            </p>
          ) : null}
        </Fieldset>

        <div className="ofs-mesh3d-routing" role="note">
          <Icon name="cloud" size={13} />
          <span>
            {formatText(t('studio.mesh3d.cloudBorrow'), {
              // 3D 只走自有云 GPU：创作来源是商业 API / 本机时显示实际借用节点，不冒充执行来源。
              provider: t(
                `studio.preset.providerName.${
                  ['kaggle', 'colab', 'salad', 'private-worker', 'vast'].includes(
                    compute?.session?.provider,
                  )
                    ? compute.session.provider
                    : compute?.workshopCloudProvider || 'kaggle'
                }`,
              ),
              profile: selectedModel.requiresProfile,
            })}
          </span>
        </div>

        <Fieldset
          title={t('studio.mesh3d.model')}
          action={
            <span className="ofs-fieldset-readout">
              {selectedModel.texture
                ? t('studio.mesh3d.badgePbr')
                : t('studio.mesh3d.badgeGeometry')}
            </span>
          }
        >
          <div
            ref={modelSegRef}
            className="ofs-seg ofs-mesh3d-model-seg"
            role="radiogroup"
            aria-label={t('studio.mesh3d.model')}
            style={{ gridTemplateColumns: `repeat(${MESH3D.models.length}, minmax(0, 1fr))` }}
          >
            <span className="ofs-seg-thumb" aria-hidden="true" />
            {MESH3D.models.map((model) => (
              <button
                type="button"
                key={model.id}
                role="radio"
                data-value={model.id}
                data-thumb-key={model.id}
                aria-checked={model.id === selectedModel.id}
                aria-label={[
                  model.label,
                  model.texture ? t('studio.mesh3d.badgePbr') : t('studio.mesh3d.badgeGeometry'),
                  model.experimental ? t('studio.mesh3d.experimental') : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
                tabIndex={model.id === selectedModel.id ? 0 : -1}
                className={
                  model.id === selectedModel.id
                    ? 'ofs-mesh3d-model ofs-mesh3d-model-tab is-on'
                    : 'ofs-mesh3d-model ofs-mesh3d-model-tab'
                }
                onClick={() => changeParameter({ mesh3dModel: model.id })}
                onKeyDown={(event) =>
                  moveRadioSelection(
                    event,
                    MESH3D.models.map((item) => item.id),
                    selectedModel.id,
                    (id) => changeParameter({ mesh3dModel: id }),
                  )
                }
              >
                <span className="ofs-mesh3d-model-tab-label">{modelTabLabelOf(model)}</span>
                {model.experimental ? (
                  <span className="ofs-mesh3d-model-tab-dot" aria-hidden="true" />
                ) : null}
              </button>
            ))}
          </div>
          <div className="ofs-mesh3d-model-detail">
            <p className="ofs-mesh3d-model-title">{selectedModel.label}</p>
            <p className="ofs-mesh3d-model-note" title={selectedModel.note}>
              {selectedModel.note}
            </p>
            <p className="ofs-mesh3d-model-meta">
              {selectedModel.grade}
              {' · '}
              {selectedModel.requiresProfile === '3d-devel'
                ? t('studio.mesh3d.requires3dDevel')
                : t('studio.mesh3d.requiresRuntime')}
              {selectedModel.experimental ? ` · ${t('studio.mesh3d.experimental')}` : ''}
            </p>
          </div>
          <p className="ofs-hint is-left">
            {t(
              selectedModel.licenseKind === 'mit'
                ? 'studio.mesh3d.licenseMitAuxiliary'
                : 'studio.mesh3d.license',
            )}
          </p>
        </Fieldset>

        <p
          className="ofs-hint is-left ofs-mesh3d-estimate"
          title={t(
            selectedModel.id === 'trellis2-4b'
              ? 'studio.mesh3d.estimateTrellis2'
              : selectedModel.texture
                ? 'studio.mesh3d.estimatePbr'
                : 'studio.mesh3d.estimate',
          )}
        >
          {t(
            selectedModel.id === 'trellis2-4b'
              ? 'studio.mesh3d.estimateTrellis2'
              : selectedModel.texture
                ? 'studio.mesh3d.estimatePbr'
                : 'studio.mesh3d.estimate',
          )}
        </p>
      </div>

      <div className="ofs-panel-foot">
        <div className="ofs-mesh3d-foot-row">
          <span className="ofs-mesh3d-foot-label" id="ofs-mesh3d-faces-label">
            {t('studio.mesh3d.faces')}
          </span>
          <div
            ref={faceSegRef}
            className="ofs-seg ofs-mesh3d-face-seg"
            role="radiogroup"
            aria-labelledby="ofs-mesh3d-faces-label"
            style={{ gridTemplateColumns: `repeat(${MESH3D_FACE_OPTIONS.length}, minmax(0, 1fr))` }}
          >
            <span className="ofs-seg-thumb" aria-hidden="true" />
            {MESH3D_FACE_OPTIONS.map((value) => (
              <button
                type="button"
                key={value}
                role="radio"
                data-value={String(value)}
                data-thumb-key={String(value)}
                aria-checked={faces === value}
                tabIndex={faces === value ? 0 : -1}
                className={
                  faces === value
                    ? 'ofs-mesh3d-face ofs-mesh3d-face-tab is-on'
                    : 'ofs-mesh3d-face ofs-mesh3d-face-tab'
                }
                onClick={() => changeParameter({ mesh3dFaces: value })}
                onKeyDown={(event) =>
                  moveRadioSelection(
                    event,
                    MESH3D_FACE_OPTIONS.map(String),
                    String(faces),
                    (next) => changeParameter({ mesh3dFaces: Number(next) }),
                  )
                }
              >
                {value.toLocaleString()}
              </button>
            ))}
          </div>
        </div>
        {gateText && source ? (
          <p className="ofs-hint is-left ofs-mesh3d-gate" role="status">
            <Icon name="alert" size={12} />
            <span>{gateText}</span>
          </p>
        ) : null}
        <button
          type="button"
          className={
            busy || queued
              ? 'ofs-btn is-primary ofs-generate is-busy'
              : 'ofs-btn is-primary ofs-generate'
          }
          disabled={submitDisabled}
          aria-busy={busy || cutoutBusy || queued}
          onClick={submit}
        >
          <Icon name="cube" size={16} />
          {t(submitLabelKeyOf({ busy, cutoutBusy, queued }))}
        </button>
        {actions?.mesh3dError || status ? (
          <p className="ofs-hint is-left" role="status">
            {actions?.mesh3dError || status}
          </p>
        ) : null}
      </div>
    </div>
  )
}

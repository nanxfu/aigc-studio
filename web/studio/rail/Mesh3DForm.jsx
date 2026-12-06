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
import {
  filesOf,
  hasFilePayload,
  hasWorkDragPayload,
  workDragPathOf,
} from '../drag.js'
import { Icon } from '../icons.jsx'
import { Fieldset } from './Fieldset.jsx'

/** 从作品选择一次最多列几张（与 2D 参考槽同口径，复用已加载历史）。 */
const PICK_LIMIT = 8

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
    .filter((entry) => entry && entry.image && entry.image.path
      && entry.image.mediaType !== 'video'
      && entry.image.mediaType !== 'mesh3d'
      && !addedPaths.has(entry.image.path))
    .slice(0, PICK_LIMIT)

  React.useEffect(() => () => {
    aliveRef.current = false
  }, [])

  // 换源图时重新读取 RGBA，用于 Alpha 判定与提交前的自动去背判断。
  React.useEffect(() => {
    let cancelled = false
    setSourcePixels(null)
    if (!source?.url || typeof document === 'undefined' || typeof Image !== 'function') return undefined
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
  const gate = preflight && preflight.path === source?.path && preflight.ok === false
    ? preflight
    : mesh3dSubmitGate({ pixels: sourcePixels, hasSource: Boolean(source), model: selectedModel, capabilities, autoCutout })
  const gateText = gate.ok
    ? ''
    : t(`studio.mesh3d.${gate.reason}`)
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
            <span className="ofs-mesh3d-intro-icon"><Icon name="cube" size={16} /></span>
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
      const entry = ui?.draggingWork && path && ui.draggingWork.path === path ? ui.draggingWork.entry : null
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
        const reused = await actions.prepareMesh3dSource?.({ source, pixels: sourcePixels, autoCutout: false })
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
          <span className="ofs-mesh3d-intro-icon"><Icon name="cube" size={16} /></span>
          <div>
            <h3>{t('studio.mesh3d.creationTitle')}</h3>
            <p>{t('studio.mesh3d.creationHint')}</p>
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
            {source ? (
              <div className="ofs-mesh3d-source-card">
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
                <p className="ofs-mesh3d-source-name" title={source.path}>{source.name || source.path}</p>
              </div>
            ) : (
              <div className="ofs-mesh3d-source-empty">
                <Icon name="image" size={20} />
                <p>{dragging ? t('studio.mesh3d.sourceDrop') : t('studio.mesh3d.sourceEmpty')}</p>
              </div>
            )}
            <div className="ofs-mesh3d-source-actions">
              <button type="button" className="ofs-btn" onClick={openPicker} disabled={Boolean(actions?.referenceUploading)}>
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
            {picking ? (
              <div className="ofs-mesh3d-picker" role="group" aria-label={t('studio.reference.pickWork')}>
                {pickable.length > 0 ? pickable.map((entry) => (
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
                )) : (
                  <p className="ofs-hint is-left">{t('studio.reference.pickEmpty')}</p>
                )}
              </div>
            ) : null}
            {references.length > 0 && sourcePixels && !alpha.ok && !autoCutout ? (
              <p className="ofs-hint is-left ofs-mesh3d-warn" role="status">
                <Icon name="alert" size={12} />
                {t('studio.mesh3d.alphaRequired')}
              </p>
            ) : null}
          </div>
        </Fieldset>

        <Fieldset title={t('studio.mesh3d.prepare')}>
          <label className="ofs-mesh3d-switch">
            <span>
              <strong>{t('studio.mesh3d.autoCutout')}</strong>
              <small>{t('studio.mesh3d.autoCutoutHint')}</small>
            </span>
            <input
              type="checkbox"
              checked={autoCutout}
              onChange={(event) => changeParameter({ mesh3dAutoCutout: event.target.checked })}
            />
          </label>
          <p className="ofs-hint is-left">
          {!alpha.visible && sourcePixels
            ? t('studio.mesh3d.alphaEmpty')
            : needsCutout && autoCutout
              ? t('studio.mesh3d.autoCutoutWillRun')
              : alpha.ok
                ? t('studio.mesh3d.alphaReady')
                : t('studio.mesh3d.autoCutoutOffHint')}
          </p>
        </Fieldset>

        <div className="ofs-mesh3d-routing" role="note">
          <Icon name="cloud" size={13} />
          <span>
            {formatText(t('studio.mesh3d.cloudBorrow'), {
              // 3D 只走自有云 GPU：创作来源是商业 API / 本机时显示实际借用节点，不冒充执行来源。
              provider: t(`studio.preset.providerName.${['kaggle', 'colab', 'salad', 'private-worker', 'vast'].includes(compute?.session?.provider)
                ? compute.session.provider
                : (compute?.workshopCloudProvider || 'kaggle')}`),
              profile: selectedModel.requiresProfile,
            })}
          </span>
        </div>

        <Fieldset
          title={t('studio.mesh3d.model')}
          action={<span className="ofs-fieldset-readout">{selectedModel.grade}</span>}
        >
          <div className="ofs-mesh3d-models" role="radiogroup" aria-label={t('studio.mesh3d.model')}>
            {MESH3D.models.map((model) => (
              <button
                type="button"
                key={model.id}
                role="radio"
                aria-checked={model.id === selectedModel.id}
                className={model.id === selectedModel.id ? 'ofs-mesh3d-model is-on' : 'ofs-mesh3d-model'}
                onClick={() => changeParameter({ mesh3dModel: model.id })}
              >
                <span className="ofs-mesh3d-model-head">
                  <strong>{model.label}</strong>
                  <span className={model.texture ? 'ofs-mesh3d-badge is-pbr' : 'ofs-mesh3d-badge'}>
                    {model.texture ? t('studio.mesh3d.badgePbr') : t('studio.mesh3d.badgeGeometry')}
                  </span>
                </span>
                <span className="ofs-mesh3d-model-note">{model.note}</span>
                <span className="ofs-mesh3d-model-meta">
                  {model.requiresProfile === '3d-devel'
                    ? t('studio.mesh3d.requires3dDevel')
                    : t('studio.mesh3d.requiresRuntime')}
                  {model.experimental ? ` · ${t('studio.mesh3d.experimental')}` : ''}
                </span>
              </button>
            ))}
          </div>
          <p className="ofs-hint is-left">
            {t(selectedModel.licenseKind === 'mit' ? 'studio.mesh3d.licenseMitAuxiliary' : 'studio.mesh3d.license')}
          </p>
        </Fieldset>

        <Fieldset
          title={t('studio.mesh3d.faces')}
          action={<span className="ofs-fieldset-readout">{faces.toLocaleString()}</span>}
        >
          <div className="ofs-mesh3d-faces" role="radiogroup" aria-label={t('studio.mesh3d.faces')}>
            {MESH3D_FACE_OPTIONS.map((value) => (
              <button
                type="button"
                key={value}
                role="radio"
                aria-checked={faces === value}
                className={faces === value ? 'ofs-mesh3d-face is-on' : 'ofs-mesh3d-face'}
                onClick={() => changeParameter({ mesh3dFaces: value })}
              >
                {value.toLocaleString()}
              </button>
            ))}
          </div>
        </Fieldset>

        <p className="ofs-hint is-left ofs-mesh3d-estimate">
          {t(selectedModel.id === 'trellis2-4b' ? 'studio.mesh3d.estimateTrellis2'
            : selectedModel.texture ? 'studio.mesh3d.estimatePbr' : 'studio.mesh3d.estimate')}
        </p>
      </div>

      <div className="ofs-panel-foot">
        {gateText ? <p className="ofs-hint is-left ofs-mesh3d-gate" role="status">{gateText}</p> : null}
        <button
          type="button"
          className={busy || queued ? 'ofs-btn is-primary ofs-generate is-busy' : 'ofs-btn is-primary ofs-generate'}
          disabled={submitDisabled}
          aria-busy={busy || cutoutBusy || queued}
          onClick={submit}
        >
          <Icon name="cube" size={16} />
          {t(submitLabelKeyOf({ busy, cutoutBusy, queued }))}
        </button>
        <p className="ofs-hint ofs-spec-summary">
          {[selectedModel.label, `${faces.toLocaleString()} ${t('studio.mesh3d.triangles')}`].join(' · ')}
        </p>
        {actions?.mesh3dError || status ? (
          <p className="ofs-hint is-left" role="status">{actions?.mesh3dError || status}</p>
        ) : null}
      </div>
    </div>
  )
}

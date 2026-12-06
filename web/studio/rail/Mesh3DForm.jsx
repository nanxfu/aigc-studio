/**
 * 创作左栏的 3D 专用表单（图生 3D）与 3D 资产检视侧栏。
 *
 * 只保留 3D 任务真正消费的输入：源图（含自动去背）、3D 模型与目标三角面数。
 * 源图槽与 2D 创作共用同一份 `form.references`（单张），沿用作品库选取、
 * 拖放与草稿托管的既有语义，提交时只取第一张。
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
import { referenceListOf, referenceUrlOf } from '../../logic/reference.js'
import { filesOf, hasFilePayload, hasWorkDragPayload, workDragPathOf } from '../drag.js'
import { useSlidingThumb } from '../hooks/useSlidingThumb.js'
import { Icon } from '../icons.jsx'
import { Fieldset } from './Fieldset.jsx'

/** 从作品选择一次最多列几张（与 2D 参考槽同口径，复用已加载历史）。 */
const PICK_LIMIT = 8

/** 面数档位对应的语义短标签（轻量 / 标准 / 精细）。 */
const FACE_TIER_KEY = {
  10000: 'studio.mesh3d.faceTierLow',
  40000: 'studio.mesh3d.faceTierStd',
  100000: 'studio.mesh3d.faceTierHigh',
}

/** 去掉模型名末尾重复的 `(PBR)` 后缀，能力由右侧语义徽章统一表达。 */
function cleanModelLabelOf(model) {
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
  const faceSegRef = React.useRef(null)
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

  // 查看已生成的 3D 资产：左栏呈现资产元数据、来源图谱与一键重做入口。
  if (viewingMesh) {
    const meshImage = library.selected.image
    const meshItem = library.selected.item || {}
    const meshMeta = meshImage.mesh || {}
    const sourcePath =
      (typeof meshItem.sourceImage === 'string' && meshItem.sourceImage.trim()) ||
      (typeof meshItem.params?.sourceImage === 'string' && meshItem.params.sourceImage.trim()) ||
      ''
    const sourceUrl = sourcePath ? referenceUrlOf(sourcePath) : ''
    const usedModelId = meshMeta.model || meshItem.params?.mesh3d?.model || ''
    const usedModel = usedModelId ? mesh3dModelOf(usedModelId) : null
    const hasTexture = Boolean(meshMeta.hasTexture || meshItem.params?.mesh3d?.texture)

    return (
      <div className="ofs-mesh3d-form">
        <div className="ofs-panel-scroll">
          <Fieldset
            title={t('studio.mesh3d.title')}
            action={
              <span className="ofs-fieldset-readout">
                {hasTexture ? t('studio.mesh3d.badgePbr') : t('studio.mesh3d.badgeGeometry')}
              </span>
            }
          >
            <p className="ofs-mesh3d-inspect-hint">{t('studio.mesh3d.formHint')}</p>
            <dl className="ofs-mesh3d-specs">
              {usedModel ? (
                <div className="ofs-mesh3d-spec-row">
                  <dt>{t('studio.mesh3d.model')}</dt>
                  <dd>{cleanModelLabelOf(usedModel)}</dd>
                </div>
              ) : null}
              <div className="ofs-mesh3d-spec-row">
                <dt>{t('studio.mesh3d.triangles')}</dt>
                <dd>
                  {Number.isFinite(Number(meshMeta.triangles))
                    ? Number(meshMeta.triangles).toLocaleString()
                    : '—'}
                </dd>
              </div>
              <div className="ofs-mesh3d-spec-row">
                <dt>{t('studio.mesh3d.materialsLabel')}</dt>
                <dd>{meshMeta.materials ?? '—'}</dd>
              </div>
            </dl>
          </Fieldset>

          {sourcePath ? (
            <Fieldset title={t('studio.mesh3d.sourceLineage')}>
              <div className="ofs-mesh3d-lineage-card">
                <span className="ofs-mesh3d-lineage-thumb">
                  <img src={sourceUrl} alt={sourcePath} draggable={false} />
                </span>
                <div className="ofs-mesh3d-lineage-copy">
                  <p className="ofs-mesh3d-source-name" title={sourcePath}>
                    {sourcePath.split(/[\\/]/).pop() || sourcePath}
                  </p>
                  <button
                    type="button"
                    className="ofs-mesh3d-inline-link"
                    onClick={() => {
                      actions?.newMesh3dCreation?.()
                      actions?.setMesh3dSource?.(sourcePath)
                    }}
                  >
                    {t('studio.mesh3d.rerunWithSource')}
                  </button>
                </div>
              </div>
            </Fieldset>
          ) : null}
        </div>

        <div className="ofs-panel-foot">
          <button
            type="button"
            className="ofs-btn is-primary ofs-generate"
            onClick={() => actions?.newMesh3dCreation?.()}
          >
            <Icon name="plus" size={16} />
            {t('studio.mesh3d.newMesh3d')}
          </button>
          <button
            type="button"
            className="ofs-btn is-quiet ofs-mesh3d-back"
            onClick={() => actions?.switchCreationMode?.('image')}
          >
            <Icon name="image" size={14} />
            {t('studio.mesh3d.backToImage')}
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

  const providerName = t(
    `studio.preset.providerName.${
      ['kaggle', 'colab', 'salad', 'private-worker', 'vast'].includes(compute?.session?.provider)
        ? compute.session.provider
        : compute?.workshopCloudProvider || 'kaggle'
    }`,
  )

  const alphaBadge = sourcePixels
    ? !alpha.visible
      ? { tone: 'error', text: t('studio.mesh3d.stageAlphaEmptyShort') }
      : alpha.ok
        ? { tone: 'ok', text: t('studio.mesh3d.stageAlphaReadyShort') }
        : autoCutout
          ? { tone: 'neutral', text: t('studio.mesh3d.stageWillCutoutShort') }
          : { tone: 'warn', text: t('studio.mesh3d.stageNeedAlphaShort') }
    : null

  return (
    <div className="ofs-mesh3d-form">
      <div className="ofs-panel-scroll">
        <Fieldset
          title={t('studio.mesh3d.source')}
          action={
            <span className="ofs-fieldset-readout">
              {source && sourcePixels
                ? `${sourcePixels.width} × ${sourcePixels.height}`
                : t('studio.mesh3d.sourceOptional')}
            </span>
          }
        >
          <div
            className={`ofs-mesh3d-source${dragging ? ' is-dragging' : ''}`}
            onDragEnter={onDragEnter}
            onDragOver={onDragOver}
            onDragLeave={onDragLeave}
            onDrop={onDrop}
          >
            {source ? (
              <div className="ofs-mesh3d-source-loaded">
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
                <div className="ofs-mesh3d-source-info">
                  <p className="ofs-mesh3d-source-name" title={source.path}>
                    {source.name || source.path}
                  </p>
                  {alphaBadge ? (
                    <span className={`ofs-mesh3d-status-badge is-${alphaBadge.tone}`}>
                      <span className="ofs-mesh3d-status-dot" aria-hidden="true" />
                      {alphaBadge.text}
                    </span>
                  ) : null}
                  <div className="ofs-mesh3d-source-inline-actions">
                    <button
                      type="button"
                      className="ofs-mesh3d-inline-link"
                      onClick={openPicker}
                      disabled={Boolean(actions?.referenceUploading)}
                    >
                      {t('studio.mesh3d.replaceSource')}
                    </button>
                    <span aria-hidden="true">·</span>
                    <button
                      type="button"
                      className="ofs-mesh3d-inline-link"
                      aria-expanded={picking}
                      onClick={() => setPicking((open) => !open)}
                    >
                      {t('studio.reference.pickWork')}
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <div className="ofs-mesh3d-source-empty-box">
                <p className="ofs-mesh3d-source-empty-text">
                  {dragging ? t('studio.mesh3d.sourceDrop') : t('studio.mesh3d.sourceEmpty')}
                </p>
                <div className="ofs-mesh3d-source-btn-row">
                  <button
                    type="button"
                    className="ofs-btn is-quiet"
                    onClick={openPicker}
                    disabled={Boolean(actions?.referenceUploading)}
                  >
                    <Icon name="plus" size={14} />
                    {t('studio.import.choose')}
                  </button>
                  <button
                    type="button"
                    className={picking ? 'ofs-btn is-quiet is-on' : 'ofs-btn is-quiet'}
                    aria-expanded={picking}
                    onClick={() => setPicking((open) => !open)}
                  >
                    <Icon name="images" size={14} />
                    {t('studio.reference.pickWork')}
                  </button>
                </div>
              </div>
            )}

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
          </div>
        </Fieldset>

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
            className="ofs-mesh3d-model-list"
            role="radiogroup"
            aria-label={t('studio.mesh3d.model')}
          >
            {MESH3D.models.map((model) => {
              const selected = model.id === selectedModel.id
              return (
                <button
                  type="button"
                  key={model.id}
                  role="radio"
                  data-value={model.id}
                  aria-checked={selected}
                  tabIndex={selected ? 0 : -1}
                  className={selected ? 'ofs-mesh3d-model-card is-on' : 'ofs-mesh3d-model-card'}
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
                  <span className="ofs-mesh3d-model-radio" aria-hidden="true" />
                  <span className="ofs-mesh3d-model-body">
                    <span className="ofs-mesh3d-model-head">
                      <span className="ofs-mesh3d-model-name">{cleanModelLabelOf(model)}</span>
                      <span className="ofs-mesh3d-model-tags">
                        {model.experimental ? (
                          <span className="ofs-mesh3d-tag is-exp">
                            {t('studio.mesh3d.experimental')}
                          </span>
                        ) : null}
                        <span className="ofs-mesh3d-tag">
                          {model.texture
                            ? t('studio.mesh3d.badgePbrShort')
                            : t('studio.mesh3d.badgeGeoShort')}
                        </span>
                      </span>
                    </span>
                    <span className="ofs-mesh3d-model-sub">{model.grade}</span>
                  </span>
                </button>
              )
            })}
          </div>
          <p className="ofs-mesh3d-model-footnote">
            {t(
              selectedModel.id === 'trellis2-4b'
                ? 'studio.mesh3d.estimateTrellis2'
                : selectedModel.texture
                  ? 'studio.mesh3d.estimatePbr'
                  : 'studio.mesh3d.estimate',
            )}
            {' · '}
            {t(
              selectedModel.licenseKind === 'mit'
                ? 'studio.mesh3d.licenseMitAuxiliary'
                : 'studio.mesh3d.license',
            )}
          </p>
        </Fieldset>

        <Fieldset
          title={t('studio.mesh3d.faces')}
          action={
            <span className="ofs-fieldset-readout">
              {faces.toLocaleString()} {t('studio.mesh3d.triangles')}
            </span>
          }
        >
          <div
            ref={faceSegRef}
            className="ofs-seg ofs-mesh3d-face-seg"
            role="radiogroup"
            aria-label={t('studio.mesh3d.faces')}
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
                <span className="ofs-mesh3d-face-num">{(value / 1000).toFixed(0)}k</span>
                <span className="ofs-mesh3d-face-tier">{t(FACE_TIER_KEY[value])}</span>
              </button>
            ))}
          </div>
        </Fieldset>
      </div>

      <div className="ofs-panel-foot">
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
          <p className="ofs-hint is-left ofs-mesh3d-status" role="status">
            {actions?.mesh3dError || status}
          </p>
        ) : (
          <p className="ofs-mesh3d-foot-spec" role="note">
            <Icon name="cloud" size={12} />
            <span>
              {formatText(t('studio.mesh3d.cloudBorrow'), {
                provider: providerName,
                profile: selectedModel.requiresProfile,
              })}
            </span>
          </p>
        )}
      </div>
    </div>
  )
}

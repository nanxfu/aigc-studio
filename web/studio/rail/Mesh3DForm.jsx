/**
 * 创作左栏的 3D 专用表单（图生 3D）。
 *
 * 只保留 3D 任务真正消费的输入：源图（可见去背预览）、3D 模型、分辨率与种子。
 * 源图槽与 2D 创作共用同一份 `form.references`（单张），沿用作品库选取、
 * 拖放与草稿托管的既有语义，提交时只取第一张。
 *
 * 选中已生成的 `.glb` 时**不整块替换为只读详情**：参数区保持可编辑，源图沿用作品的
 * `sourceImage`，一键换种子即可在同源图上再抽一版并挂进版本树。
 * 面数压缩不在这里——那是交付决策，统一收口在 Viewer 的交付面板。
 */

import React from 'react'

import { MESH3D } from '../../../shared/contract.js'
import { formatText } from '../../logic/format.js'
import {
  mesh3dAlphaStateOf,
  mesh3dAlphaSummaryOfDataUrl,
  mesh3dModelOf,
  mesh3dRemoteCapabilities,
  mesh3dResolutionOptionsOf,
  mesh3dSubmitGate,
  mesh3dViewsSupportedOf,
  normalizeMesh3dModel,
  normalizeMesh3dResolution,
  normalizeMesh3dSeed,
  normalizeMesh3dViews,
} from '../../logic/mesh3dForm.js'
import { referenceListOf, referenceUrlOf } from '../../logic/reference.js'
import { useFormStore } from '../../stores/useFormStore.ts'
import { filesOf, hasFilePayload, hasWorkDragPayload, workDragPathOf } from '../drag.js'
import { useSlidingThumb } from '../hooks/useSlidingThumb.js'
import { Icon } from '../icons.jsx'
import { WorkPickerModal } from '../WorkPickerModal.tsx'
import { Fieldset } from './Fieldset.jsx'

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
  const selectedModel = React.useMemo(() => mesh3dModelOf(modelId), [modelId])
  const resolutionOptions = React.useMemo(() => mesh3dResolutionOptionsOf(selectedModel), [selectedModel])
  const resolution = normalizeMesh3dResolution(form?.form?.mesh3dResolution, selectedModel)
  const seed = normalizeMesh3dSeed(form?.form?.mesh3dSeed)
  const autoCutout = form?.form?.mesh3dAutoCutout !== false
  const views = normalizeMesh3dViews(form?.form?.mesh3dViews)
  const [picking, setPicking] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [cutoutBusy, setCutoutBusy] = React.useState(false)
  const [status, setStatus] = React.useState('')
  const [dragging, setDragging] = React.useState(false)
  const inputRef = React.useRef(null)
  const pickTriggerRef = React.useRef(null)
  const dragDepthRef = React.useRef(0)
  const aliveRef = React.useRef(true)
  const [sourcePixels, setSourcePixels] = React.useState(null)
  const activePathRef = React.useRef('')
  const [preflight, setPreflight] = React.useState(null)
  // 本机去背的前置预览：存于共享内存 store，左栏与中央光桌同步显示，提交时直接复用这份 PNG。
  const storedCutoutPreview = useFormStore((state) => state.mesh3dCutoutPreview)
  const setCutoutPreview = useFormStore((state) => state.setMesh3dCutoutPreview)
  const cutoutPreview =
    storedCutoutPreview && source?.path && storedCutoutPreview.sourcePath === source.path
      ? storedCutoutPreview
      : null
  const [cutoutError, setCutoutError] = React.useState('')
  const resolutionSegRef = React.useRef(null)
  useSlidingThumb(resolutionSegRef, String(resolution))

  /** 参数变化即让上一次提交结果失效，避免旧的成功 / 失败提示挂在新配置上。 */
  function changeParameter(patch) {
    if (typeof form?.patchForm !== 'function') return
    form.patchForm(patch)
    setPreflight(null)
    setStatus('')
  }

  const capabilities = React.useMemo(() => mesh3dRemoteCapabilities(compute), [compute])
  const queued = Boolean(actions?.mesh3dJobId)
  const viewingMesh = library?.selected?.image?.mediaType === 'mesh3d'

  React.useEffect(
    () => () => {
      aliveRef.current = false
    },
    [],
  )

  const sourcePath = source?.path
  // 换源图时重新读取 RGBA，用于 Alpha 判定与提交前的自动去背判断。
  React.useEffect(() => {
    let cancelled = false
    setSourcePixels(null)
    // 换源图即作废上一次的去背预览：预览必须永远对应槽位里那张图。
    if (useFormStore.getState().mesh3dCutoutPreview?.sourcePath !== sourcePath) {
      setCutoutPreview(null)
    }
    setCutoutError('')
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
  }, [source?.url, sourcePath, setCutoutPreview])

  React.useEffect(() => {
    if (!source?.path) return
    activePathRef.current = source.path
  }, [source?.path])

  const alpha = mesh3dAlphaStateOf(sourcePixels)
  const previewAlpha = cutoutPreview?.summary
    ? {
        transparent: Boolean(cutoutPreview.summary.transparent),
        visible: Boolean(cutoutPreview.summary.visible),
        ok: Boolean(cutoutPreview.summary.ok),
      }
    : null
  const gate =
    preflight && preflight.path === source?.path && preflight.ok === false
      ? preflight
      : mesh3dSubmitGate({
          pixels: sourcePixels,
          previewSummary: cutoutPreview?.summary || null,
          hasSource: Boolean(source),
          model: selectedModel,
          capabilities,
          autoCutout,
        })
  // 已生成去背预览后，门禁与徽章按预览的 Alpha 判定，而不是原图；但模型/显存/尺寸门禁绝不绕过。
  const effectiveAlpha = previewAlpha || alpha
  const gateText = gate.ok ? '' : t(`studio.mesh3d.${gate.reason}`)
  // 全透明图没有主体，自动去背也救不回来：不进入抠图路径，由门禁直接拦下。
  const needsCutout = Boolean(sourcePixels && alpha.visible && !alpha.ok && autoCutout)
  // 去背是显式动作：没有预览就不提交，避免「盲跑后台再失败」。
  const needsCutoutPreview = Boolean(needsCutout && !cutoutPreview)
  const submitDisabled = Boolean(
    locked || busy || queued || !source || needsCutoutPreview || !gate.ok,
  )

  function openPicker() {
    const input = inputRef.current
    if (input && typeof input.click === 'function') input.click()
  }

  // 查看已生成的 3D 资产：保留可编辑参数区，另加一条资产规格与「基于同源图再抽一版」。
  // 只把「用哪张源图」作为上下文注入表单，不替换整块参数面板。
  const viewingMeshSource = React.useMemo(() => {
    if (!viewingMesh) return ''
    const meshItem = library.selected.item || {}
    const fromItem = typeof meshItem.sourceImage === 'string' ? meshItem.sourceImage.trim() : ''
    const fromParams = typeof meshItem.params?.sourceImage === 'string' ? meshItem.params.sourceImage.trim() : ''
    return fromItem || fromParams || ''
  }, [viewingMesh, library?.selected])

  // 直接点选历史 .glb 且表单尚无源图时，把它的源图自动带入参数区，避免退回只读卡片打断重抽。
  React.useEffect(() => {
    if (!viewingMesh || source || !viewingMeshSource) return
    actions?.setMesh3dSource?.(viewingMeshSource)
  }, [viewingMesh, source, viewingMeshSource, actions])

  if (viewingMesh && !source) {
    const meshImage = library.selected.image
    const meshItem = library.selected.item || {}
    const meshMeta = meshImage.mesh || {}
    const sourceUrl = viewingMeshSource ? referenceUrlOf(viewingMeshSource) : ''
    const usedModelId = meshMeta.model || meshItem.params?.mesh3d?.model || ''
    const usedModel = usedModelId ? mesh3dModelOf(usedModelId) : null
    const hasTexture = Boolean(meshMeta.hasTexture || meshItem.params?.mesh3d?.texture || meshMeta.texture)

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
              {Number.isFinite(Number(meshMeta.resolution)) ? (
                <div className="ofs-mesh3d-spec-row">
                  <dt>{t('studio.mesh3d.resolution')}</dt>
                  <dd>{Number(meshMeta.resolution)}</dd>
                </div>
              ) : null}
              {Number.isInteger(Number(meshMeta.seed)) ? (
                <div className="ofs-mesh3d-spec-row">
                  <dt>{t('studio.mesh3d.seed')}</dt>
                  <dd>{Number(meshMeta.seed)}</dd>
                </div>
              ) : null}
            </dl>
          </Fieldset>

          {viewingMeshSource ? (
            <Fieldset title={t('studio.mesh3d.sourceLineage')}>
              <div className="ofs-mesh3d-lineage-card">
                <span className="ofs-mesh3d-lineage-thumb">
                  <img src={sourceUrl} alt={viewingMeshSource} draggable={false} />
                </span>
                <div className="ofs-mesh3d-lineage-copy">
                  <p className="ofs-mesh3d-source-name" title={viewingMeshSource}>
                    {viewingMeshSource.split(/[\\/]/).pop() || viewingMeshSource}
                  </p>
                  <button
                    type="button"
                    className="ofs-mesh3d-inline-link"
                    onClick={() => {
                      actions?.setMesh3dSource?.(viewingMeshSource)
                    }}
                  >
                    {t('studio.mesh3d.editWithSource')}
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

  /**
   * 提交前显式跑一次本机去背，并把结果作为光桌预览。
   *
   * 这是「可见去背」的核心：模型在用户按下提交之前就跑完，失败当场报错，
   * 用户能看清边缘后决定重抠还是换图，而不是等远端 `validate_source` 才被打回。
   */
  async function runCutoutPreview() {
    if (!source?.url || typeof actions?.prepareMesh3dSource !== 'function') return
    setCutoutBusy(true)
    setCutoutError('')
    setStatus(t('studio.mesh3d.autoCutoutRunning'))
    try {
      const prepared = await actions.prepareMesh3dSource({
        source,
        pixels: sourcePixels,
        autoCutout: true,
      })
      if (!prepared?.imageB64) {
        setCutoutError(t('studio.mesh3d.autoCutoutFailed'))
        setStatus('')
        return
      }
      const summary = await mesh3dAlphaSummaryOfDataUrl(prepared.imageB64)
      if (!summary || !summary.visible) {
        setCutoutError(t('studio.mesh3d.cutoutEmpty'))
        setStatus('')
        return
      }
      setCutoutPreview({ dataUrl: prepared.imageB64, summary, sourcePath: source.path })
      setStatus(t('studio.mesh3d.cutoutReady'))
    } catch (error) {
      if (aliveRef.current) setCutoutError(error?.message || t('studio.mesh3d.autoCutoutFailed'))
    } finally {
      if (aliveRef.current) setCutoutBusy(false)
    }
  }

  function clearCutoutPreview() {
    setCutoutPreview(null)
    setCutoutError('')
    setStatus('')
  }

  async function submit() {
    if (submitDisabled || typeof actions?.runMesh3d !== 'function' || !source) return
    setBusy(true)
    setStatus('')
    try {
      setPreflight(null)
      const readyB64 = cutoutPreview?.dataUrl
        ? cutoutPreview.dataUrl.replace(/^data:image\/png;base64,/, '')
        : ''
      if (!readyB64 && effectiveAlpha.ok) {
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
            model: selectedModel.id,
            texture: selectedModel.texture === true,
            seed,
            resolution,
          })
          if (!result?.ok) setStatus(result?.message || t('studio.mesh3d.submitFailed'))
          else setStatus(t('studio.mesh3d.queued'))
          return
        }
      }
      const result = await actions.runMesh3d({
        sourcePath: activePathRef.current || source.path,
        // 去背预览已经是可提交的 RGBA PNG；没有预览时交给 Host 按原图路径读盘（严格 Alpha 校验）。
        imageB64: readyB64,
        autoCutout: false,
        model: selectedModel.id,
        texture: selectedModel.texture === true,
        seed,
        resolution,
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

  const alphaBadge = sourcePixels || cutoutPreview
    ? !effectiveAlpha.visible
      ? { tone: 'error', text: t('studio.mesh3d.stageAlphaEmptyShort') }
      : effectiveAlpha.ok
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
                      ref={pickTriggerRef}
                      type="button"
                      className="ofs-mesh3d-inline-link"
                      aria-haspopup="dialog"
                      onClick={() => setPicking(true)}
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
                    ref={pickTriggerRef}
                    type="button"
                    className="ofs-btn is-quiet"
                    aria-haspopup="dialog"
                    onClick={() => setPicking(true)}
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

            <WorkPickerModal
              t={t}
              open={picking}
              onClose={() => setPicking(false)}
              works={Array.isArray(library?.gallery) ? library.gallery : []}
              favorites={Array.isArray(library?.favorites) ? library.favorites : []}
              collections={Array.isArray(library?.collections) ? library.collections : []}
              hasMore={Boolean(library?.hasMore)}
              loadingMore={Boolean(library?.loadingMore)}
              onLoadMore={typeof library?.loadMore === 'function' ? library.loadMore : undefined}
              mode="single"
              maxSelect={1}
              selectedPaths={source ? [source.path] : []}
              title={t('studio.workPicker.titleMesh3d')}
              returnFocusRef={pickTriggerRef}
              onSelect={(entries) => {
                const entry = entries[0]
                if (entry) setSingleReference(entry)
              }}
            />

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

            {source && autoCutout ? (
              <div className="ofs-mesh3d-cutout">
                <div className="ofs-mesh3d-cutout-head">
                  <span>{t('studio.mesh3d.cutoutStage')}</span>
                  <span className="ofs-fieldset-readout">
                    {cutoutPreview
                      ? `${cutoutPreview.summary.width} × ${cutoutPreview.summary.height}`
                      : effectiveAlpha.ok
                        ? t('studio.mesh3d.cutoutReuse')
                        : t('studio.mesh3d.cutoutPending')}
                  </span>
                </div>
                {/* 光桌预览：棋盘格底上叠去背后的 RGBA，边缘瑕疵一眼可见。 */}
                <div className="ofs-mesh3d-cutout-plate">
                  <img
                    src={cutoutPreview?.dataUrl || source.url}
                    alt={t('studio.mesh3d.cutoutPreview')}
                    draggable={false}
                    data-preview={cutoutPreview ? 'true' : undefined}
                  />
                </div>
                <div className="ofs-mesh3d-cutout-actions">
                  <button
                    type="button"
                    className="ofs-btn is-quiet"
                    disabled={cutoutBusy || busy || queued}
                    onClick={runCutoutPreview}
                  >
                    <Icon name="scissors" size={14} />
                    {cutoutBusy
                      ? t('studio.mesh3d.autoCutoutRunning')
                      : cutoutPreview
                        ? t('studio.mesh3d.cutoutRerun')
                        : t('studio.mesh3d.cutoutRun')}
                  </button>
                  {cutoutPreview ? (
                    <button
                      type="button"
                      className="ofs-mesh3d-inline-link"
                      disabled={cutoutBusy || busy || queued}
                      onClick={clearCutoutPreview}
                    >
                      {t('studio.mesh3d.cutoutUseOriginal')}
                    </button>
                  ) : null}
                </div>
                {cutoutError ? (
                  <p className="ofs-hint is-left ofs-mesh3d-cutout-error" role="alert">
                    <Icon name="alert" size={12} />
                    <span>{cutoutError}</span>
                  </p>
                ) : null}
                {cutoutPreview ? (
                  <p className="ofs-mesh3d-model-footnote">
                    {formatText(t('studio.mesh3d.cutoutCoverage'), {
                      percent: Math.round(cutoutPreview.summary.coverage * 100),
                    })}
                  </p>
                ) : null}
              </div>
            ) : null}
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
                      {/* 卡片只讲用户要做的决定：输出形态与商用许可。镜像 / 显存口径交给顶栏算力胶囊。 */}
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
                        {model.flashVdm === true ? (
                          <span className="ofs-mesh3d-tag is-flash">{t('studio.mesh3d.tagFlashVdm')}</span>
                        ) : null}
                        <span
                          className={
                            model.licenseKind === 'mit'
                              ? 'ofs-mesh3d-tag is-license-ok'
                              : 'ofs-mesh3d-tag is-license-nc'
                          }
                        >
                          {model.licenseKind === 'mit'
                            ? t('studio.mesh3d.licenseCommercial')
                            : t('studio.mesh3d.licenseNonCommercial')}
                        </span>
                      </span>
                    </span>
                    <span className="ofs-mesh3d-model-sub">
                      {model.texture
                        ? t('studio.mesh3d.stageShapePaint')
                        : t('studio.mesh3d.stageShapeOnly')}
                    </span>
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

        {resolutionOptions.length > 1 ? (
          <Fieldset
            title={t('studio.mesh3d.resolution')}
            action={<span className="ofs-fieldset-readout">{resolution}</span>}
          >
            <div
              ref={resolutionSegRef}
              className="ofs-seg ofs-mesh3d-face-seg"
              role="radiogroup"
              aria-label={t('studio.mesh3d.resolution')}
              style={{ gridTemplateColumns: `repeat(${resolutionOptions.length}, minmax(0, 1fr))` }}
            >
              <span className="ofs-seg-thumb" aria-hidden="true" />
              {resolutionOptions.map((value) => (
                <button
                  type="button"
                  key={value}
                  role="radio"
                  data-value={String(value)}
                  data-thumb-key={String(value)}
                  aria-checked={resolution === value}
                  tabIndex={resolution === value ? 0 : -1}
                  className={
                    resolution === value
                      ? 'ofs-mesh3d-face ofs-mesh3d-face-tab is-on'
                      : 'ofs-mesh3d-face ofs-mesh3d-face-tab'
                  }
                  onClick={() => changeParameter({ mesh3dResolution: value })}
                  onKeyDown={(event) =>
                    moveRadioSelection(
                      event,
                      resolutionOptions.map(String),
                      String(resolution),
                      (next) => changeParameter({ mesh3dResolution: Number(next) }),
                    )
                  }
                >
                  <span className="ofs-mesh3d-face-num">{value}</span>
                  <span className="ofs-mesh3d-face-tier">
                    {value === 1024
                      ? t('studio.mesh3d.resolutionHigh')
                      : t('studio.mesh3d.resolutionStd')}
                  </span>
                </button>
              ))}
            </div>
            {resolution === 1024 ? (
              <p className="ofs-mesh3d-model-footnote">{t('studio.mesh3d.resolutionHighHint')}</p>
            ) : null}
          </Fieldset>
        ) : null}

        <Fieldset title={t('studio.mesh3d.seed')} action={<span className="ofs-fieldset-readout">{seed || t('studio.random')}</span>}>
          <div className="ofs-seed-row">
            <input
              type="text"
              inputMode="numeric"
              value={seed}
              placeholder={t('studio.random')}
              aria-label={t('studio.mesh3d.seed')}
              onChange={(event) => changeParameter({ mesh3dSeed: normalizeMesh3dSeed(event.target.value) })}
            />
            <button
              type="button"
              className="ofs-seed-roll"
              aria-label={t('studio.mesh3d.rollSeed')}
              title={t('studio.mesh3d.rollSeed')}
              onClick={() =>
                changeParameter({
                  mesh3dSeed: String(
                    (globalThis.crypto?.getRandomValues?.(new Uint32Array(1))[0] ?? Math.floor(Math.random() * 2 ** 32)) %
                      (MESH3D.seed.max + 1),
                  ),
                })
              }
            >
              <span className="ofs-seed-die">
                <Icon name="dice" size={16} />
              </span>
            </button>
            <button
              type="button"
              className="ofs-text-action ofs-seed-reset"
              onClick={() => changeParameter({ mesh3dSeed: '' })}
              disabled={!seed}
            >
              {t('studio.seed.reset')}
            </button>
          </div>
          <p className="ofs-mesh3d-model-footnote">{t('studio.mesh3d.seedHint')}</p>
        </Fieldset>

        {/* 补充视角：模型声明支持时才出现，当前三个模型都不支持，因此默认不占版面。 */}
        {mesh3dViewsSupportedOf(selectedModel) ? (
          <Fieldset
            title={t('studio.mesh3d.extraViews')}
            action={<span className="ofs-fieldset-readout">{views.length}/2</span>}
          >
            <div className="ofs-mesh3d-views">
              {MESH3D.inputs.views
                .filter((view) => view !== 'primary')
                .map((view) => {
                  const slot = views.find((item) => item.view === view)
                  return (
                    <div key={view} className="ofs-mesh3d-view-slot">
                      <span className="ofs-mesh3d-view-label">
                        {view === 'back' ? t('studio.mesh3d.viewBack') : t('studio.mesh3d.viewSide')}
                      </span>
                      {slot?.url ? (
                        <>
                          <span className="ofs-mesh3d-source-thumb">
                            <img src={slot.url} alt={slot.name || slot.path} draggable={false} />
                          </span>
                          <button
                            type="button"
                            className="ofs-mesh3d-inline-link"
                            onClick={() =>
                              changeParameter({
                                mesh3dViews: views.filter((item) => item.view !== view),
                              })
                            }
                          >
                            {t('studio.reference.remove')}
                          </button>
                        </>
                      ) : (
                        <span className="ofs-mesh3d-model-footnote">{t('studio.mesh3d.viewEmpty')}</span>
                      )}
                    </div>
                  )
                })}
            </div>
          </Fieldset>
        ) : null}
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
        {needsCutoutPreview ? (
          <p className="ofs-hint is-left ofs-mesh3d-gate" role="status">
            <Icon name="scissors" size={12} />
            <span>{t('studio.mesh3d.cutoutGate')}</span>
          </p>
        ) : null}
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

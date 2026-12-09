import React from 'react'
import { MESH3D } from '../../../shared/contract.js'
import { resourceFetch } from '../../api.js'
import { useImportImageMutation } from '../../query/useImportMutations.ts'
import { optimizeMesh3d, saveMesh3dPreview } from '../../query/useMesh3dJobs.ts'
import { useSlidingThumb } from '../hooks/useSlidingThumb.js'
import { Icon } from '../icons.jsx'
import '../../styles/mesh3d.css'

const CAMERA_VIEWS = [
  { id: 'iso', labelKey: 'studio.mesh3d.viewIso' },
  { id: 'front', labelKey: 'studio.mesh3d.viewFront' },
  { id: 'side', labelKey: 'studio.mesh3d.viewSide' },
  { id: 'back', labelKey: 'studio.mesh3d.viewBack' },
  { id: 'top', labelKey: 'studio.mesh3d.viewTop' },
]

/** 后处理档位（顺序即界面按钮顺序，契约唯一来源是 `MESH3D.optimize`）。 */
const MESH3D_OPTIMIZE_PRESETS = MESH3D.optimize.presets
/** 交付格式（GLB 单文件 / OBJ + MTL + 贴图 / STL 纯几何）。 */
const MESH3D_FORMATS = MESH3D.optimize.formats
/** 2D 回流的三种图：深度给 ControlNet，法线与参考图进参考槽。 */
const REFLOW_KINDS = [
  { id: 'depth', labelKey: 'studio.mesh3d.reflowDepth', hintKey: 'studio.mesh3d.reflowDepthHint' },
  { id: 'normal', labelKey: 'studio.mesh3d.reflowNormal', hintKey: 'studio.mesh3d.reflowNormalHint' },
  { id: 'beauty', labelKey: 'studio.mesh3d.reflowReference', hintKey: 'studio.mesh3d.reflowReferenceHint' },
]

export function Mesh3DViewer({ image, t, onPreviewSaved, onReflow, onPaint }) {
  const importImageMutation = useImportImageMutation()
  const host = React.useRef(null)
  const viewer = React.useRef(null)
  const modeSegRef = React.useRef(null)
  const [state, setState] = React.useState('loading')
  const [mode, setMode] = React.useState('material')
  const [activeView, setActiveView] = React.useState('iso')
  const [autoRotate, setAutoRotate] = React.useState(false)
  const [showFloor, setShowFloor] = React.useState(true)
  const [pbrChannels, setPbrChannels] = React.useState({ albedo: false, roughness: false, metallic: false })
  const [liveStats, setLiveStats] = React.useState(null)
  const [attempt, setAttempt] = React.useState(0)
  const [previewError, setPreviewError] = React.useState(false)
  const [optimizeOpen, setOptimizeOpen] = React.useState(false)
  const [optimizing, setOptimizing] = React.useState(false)
  const [optimizePreset, setOptimizePreset] = React.useState(MESH3D_OPTIMIZE_PRESETS[0])
  const [deliverFormat, setDeliverFormat] = React.useState('glb')
  const [texturePack, setTexturePack] = React.useState(true)
  const [upAxis, setUpAxis] = React.useState('y')
  const [normalizePivot, setNormalizePivot] = React.useState(true)
  const [normalizeScale, setNormalizeScale] = React.useState(false)
  const [keepSmallComponents, setKeepSmallComponents] = React.useState(false)
  const [optimizeReport, setOptimizeReport] = React.useState(null)
  const [optimizeError, setOptimizeError] = React.useState('')
  const [optimizedEntry, setOptimizedEntry] = React.useState(null)
  const [reflowBusy, setReflowBusy] = React.useState('')
  const [reflowError, setReflowError] = React.useState('')
  const [paintBusy, setPaintBusy] = React.useState(false)
  const [paintError, setPaintError] = React.useState('')

  useSlidingThumb(modeSegRef, mode)

  const onPreviewSavedRef = React.useRef(onPreviewSaved)
  onPreviewSavedRef.current = onPreviewSaved
  const hasPreviewUrlRef = React.useRef(Boolean(image.previewUrl))
  hasPreviewUrlRef.current = Boolean(image.previewUrl)

  React.useEffect(() => {
    void attempt
    const controller = new AbortController()
    setState('loading')
    setMode('material')
    setActiveView('iso')
    setAutoRotate(false)
    setShowFloor(true)
    setPreviewError(false)
    setLiveStats(null)
    setPbrChannels({ albedo: false, roughness: false, metallic: false })
    // 换作品时清空后处理结果：上一件模型的报告与产物不能挂到新模型上。
    setOptimizeReport(null)
    setOptimizeError('')
    setOptimizedEntry(null)
    setOptimizeOpen(false)
    setReflowBusy('')
    setReflowError('')
    setPaintBusy(false)
    setPaintError('')

    async function load() {
      try {
        if (!host.current) throw new Error('mesh3d host unmounted')
        const [renderer, response] = await Promise.all([
          import('./mesh3d-renderer.js'),
          resourceFetch(image.url, { signal: controller.signal }),
        ])
        if (controller.signal.aborted) return
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        if (Number(response.headers.get('content-length')) > 48 * 1024 * 1024) throw new Error('GLB exceeds size limit')
        const bytes = await response.arrayBuffer()
        if (bytes.byteLength > 48 * 1024 * 1024) throw new Error('GLB exceeds size limit')
        if (controller.signal.aborted) return
        const instance = await renderer.mountMesh3d(host.current, bytes, {
          signal: controller.signal,
          onLost: () => setState('error'),
          onPreview: hasPreviewUrlRef.current ? null : (data) => {
            void saveMesh3dPreview({
              path: image.path,
              data,
              signal: controller.signal,
            }).then((result) => {
              if (controller.signal.aborted) return
              if (!result.ok) setPreviewError(true)
              else onPreviewSavedRef.current?.()
            })
          },
        })
        if (!controller.signal.aborted) {
          viewer.current = instance
          if (instance?.channels) setPbrChannels(instance.channels)
          if (instance?.stats) setLiveStats(instance.stats)
          setState('ready')
        }
      } catch {
        if (!controller.signal.aborted) setState('error')
      }
    }
    void load()
    return () => {
      controller.abort()
      viewer.current = null
    }
  }, [image.path, image.url, attempt])

  const hasPbr = Boolean(image.mesh?.hasTexture || pbrChannels.albedo || pbrChannels.roughness || pbrChannels.metallic)
  const modes = hasPbr
    ? ['material', 'albedo', 'roughness', 'metallic', 'wire', 'normal']
    : ['material', 'wire', 'normal']

  const triangles = image.mesh?.triangles ?? liveStats?.triangles
  const materials = image.mesh?.materials ?? liveStats?.materials
  const formattedTriangles = Number.isFinite(Number(triangles))
    ? Number(triangles).toLocaleString()
    : '—'
  const formattedMaterials = Number.isFinite(Number(materials))
    ? String(materials)
    : '—'

  function selectView(viewId) {
    setActiveView(viewId)
    viewer.current?.setView?.(viewId)
  }

  function toggleAutoRotate() {
    setAutoRotate((prev) => {
      const next = !prev
      viewer.current?.setAutoRotate?.(next)
      return next
    })
  }

  function toggleFloor() {
    setShowFloor((prev) => {
      const next = !prev
      viewer.current?.setGrid?.(next)
      return next
    })
  }

  function resetCamera() {
    setActiveView('iso')
    setAutoRotate(false)
    viewer.current?.setAutoRotate?.(false)
    viewer.current?.reset?.()
  }

  /**
   * 提交纯 CPU 后处理，产出新的派生作品。
   *
   * 失败只在本面板内提示：后处理是可选增值能力，出错不该影响当前模型的查看与导出。
   */
  async function runOptimize() {
    if (optimizing || !image?.path) return
    setOptimizing(true)
    setOptimizeError('')
    setOptimizeReport(null)
    setOptimizedEntry(null)
    try {
      const optimized = await optimizeMesh3d({
        path: image.path,
        preset: optimizePreset,
        format: deliverFormat,
        texturePack: deliverFormat === 'obj' && texturePack,
        upAxis,
        normalizePivot,
        normalizeScale,
        keepSmallComponents,
      })
      setOptimizeReport(optimized.report)
      setOptimizedEntry(optimized.entry)
      // 新作品已落进作品库：通知外层刷新，用户能在作品条里直接看到派生模型。
      onPreviewSaved?.()
    } catch (error) {
      setOptimizeError(String(error?.message || t('studio.mesh3d.optimizeFailed')))
    } finally {
      setOptimizing(false)
    }
  }

  /**
   * 当前视角回流 2D：深度图直接进 ControlNet depth 槽，法线 / 参考图导入作品库
   * 并塞进参考图槽。
   *
   * 失败就地报错：回流是可选增值动作，不该打断查看与导出。
   */
  async function runReflow(kind) {
    if (reflowBusy || state !== 'ready') return
    const captured = viewer.current?.capture?.(kind, { maxEdge: MESH3D.maxInputEdge })
    if (!captured?.dataUrl) {
      setReflowError(t('studio.mesh3d.reflowFailed'))
      return
    }
    setReflowBusy(kind)
    setReflowError('')
    try {
      if (kind === 'depth') {
        const handled = onReflow?.('depth', captured)
        if (!handled) setReflowError(t('studio.mesh3d.reflowDepthUnavailable'))
        return
      }
      const name = `${image.file || 'model'}-${kind === 'normal' ? 'normal' : 'view'}.png`
      const entry = await importImageMutation.mutateAsync({ data: captured.dataUrl, name })
      const handled = onReflow?.(kind, captured, entry)
      if (!handled) {
        // 导入成功但外层没有接住槽位：至少让作品库刷新，用户能手动选它。
        onPreviewSaved?.()
        setReflowError(t('studio.mesh3d.reflowSlotFailed'))
        return
      }
      onPreviewSaved?.()
    } catch (error) {
      setReflowError(String(error?.message || t('studio.mesh3d.reflowFailed')))
    } finally {
      setReflowBusy('')
    }
  }

  const texturePackAvailable = deliverFormat === 'obj'
  // 白模才能补贴图：已有 PBR 的模型再烘焙一次只是浪费一次 3d-devel 排队。
  const canPaint = !hasPbr && Boolean(onPaint)

  async function runPaint() {
    if (paintBusy || !canPaint) return
    setPaintBusy(true)
    setPaintError('')
    try {
      const result = await onPaint({ meshPath: image.path })
      if (!result?.ok) setPaintError(result?.message || t('studio.mesh3d.paintFailed'))
    } catch (error) {
      setPaintError(String(error?.message || t('studio.mesh3d.paintFailed')))
    } finally {
      setPaintBusy(false)
    }
  }

  return (
    <div className="ofs-mesh3d">
      <div className="ofs-mesh3d-viewport">
        <div className="ofs-mesh3d-canvas" ref={host} aria-label={t('studio.mesh3d.navigation')} />

        {state === 'ready' ? (
          <div className="ofs-mesh3d-hud" aria-hidden="true">
            <span className="ofs-mesh3d-hud-pill">
              <span className="ofs-mesh3d-hud-dot" />
              {hasPbr ? t('studio.mesh3d.badgePbr') : t('studio.mesh3d.badgeGeometry')}
            </span>
            <span className="ofs-mesh3d-hud-spec">
              {t('studio.mesh3d.stats')
                .replace('{triangles}', formattedTriangles)
                .replace('{materials}', formattedMaterials)}
            </span>
          </div>
        ) : null}

        {state === 'ready' ? (
          <div className="ofs-mesh3d-camera-bar" role="group" aria-label={t('studio.mesh3d.cameraAngles')}>
            {CAMERA_VIEWS.map((view) => (
              <button
                type="button"
                key={view.id}
                className={activeView === view.id ? 'ofs-mesh3d-cam-btn is-on' : 'ofs-mesh3d-cam-btn'}
                aria-pressed={activeView === view.id}
                onClick={() => selectView(view.id)}
              >
                {t(view.labelKey)}
              </button>
            ))}
            <span className="ofs-mesh3d-cam-sep" aria-hidden="true" />
            <button
              type="button"
              className={autoRotate ? 'ofs-mesh3d-cam-btn is-on' : 'ofs-mesh3d-cam-btn'}
              aria-pressed={autoRotate}
              title={t('studio.mesh3d.turntable')}
              onClick={toggleAutoRotate}
            >
              <Icon name="refresh" size={12} />
              <span>{t('studio.mesh3d.turntable')}</span>
            </button>
            <button
              type="button"
              className={showFloor ? 'ofs-mesh3d-cam-btn is-on' : 'ofs-mesh3d-cam-btn'}
              aria-pressed={showFloor}
              title={t('studio.mesh3d.turntableRing')}
              onClick={toggleFloor}
            >
              <span>{t('studio.mesh3d.turntableRing')}</span>
            </button>
          </div>
        ) : null}

        {state !== 'ready' ? (
          <div className="ofs-mesh3d-state" role="status">
            <span className="ofs-mesh3d-state-icon" aria-hidden="true">
              <Icon name="cube" size={24} />
            </span>
            <p className="ofs-mesh3d-state-title">
              {t(state === 'error' ? 'studio.mesh3d.previewFailed' : 'studio.mesh3d.loading')}
            </p>
            {state === 'error' ? (
              <button
                type="button"
                className="ofs-btn is-quiet"
                onClick={() => setAttempt((value) => value + 1)}
              >
                <Icon name="refresh" size={14} />
                {t('studio.mesh3d.retry')}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="ofs-mesh3d-toolbar">
        <div
          ref={modeSegRef}
          className="ofs-seg ofs-mesh3d-mode-seg"
          role="group"
          aria-label={t('studio.mesh3d.display')}
        >
          <span className="ofs-seg-thumb" aria-hidden="true" />
          {modes.map((value) => (
            <button
              type="button"
              key={value}
              data-thumb-key={value}
              className={mode === value ? 'ofs-mesh3d-mode-btn is-on' : 'ofs-mesh3d-mode-btn'}
              disabled={state !== 'ready'}
              aria-pressed={mode === value}
              onClick={() => {
                setMode(value)
                viewer.current?.material(value)
              }}
            >
              {t(`studio.mesh3d.${value}`)}
            </button>
          ))}
        </div>

        <div className="ofs-mesh3d-toolbar-actions">
          <button
            type="button"
            className="ofs-btn is-quiet ofs-mesh3d-action-btn"
            disabled={state !== 'ready'}
            onClick={resetCamera}
            title={t('studio.mesh3d.reset')}
          >
            <Icon name="undo" size={14} />
            <span>{t('studio.mesh3d.reset')}</span>
          </button>
          <button
            type="button"
            className="ofs-btn is-quiet ofs-mesh3d-action-btn"
            disabled={state !== 'ready' || optimizing}
            aria-expanded={optimizeOpen}
            aria-haspopup="dialog"
            onClick={() => setOptimizeOpen((prev) => !prev)}
            title={t('studio.mesh3d.optimizeHint')}
          >
            <Icon name="sliders" size={14} />
            <span>{t('studio.mesh3d.optimize')}</span>
          </button>
          {canPaint ? (
            <button
              type="button"
              className="ofs-btn is-quiet ofs-mesh3d-action-btn"
              disabled={state !== 'ready' || paintBusy}
              onClick={runPaint}
              title={t('studio.mesh3d.paintHint')}
            >
              <Icon name="palette" size={14} />
              <span>{paintBusy ? t('studio.mesh3d.paintRunning') : t('studio.mesh3d.paint')}</span>
            </button>
          ) : null}
          <a
            className="ofs-btn is-quiet ofs-mesh3d-export-btn"
            href={image.url}
            download={image.file || 'model.glb'}
          >
            <Icon name="download" size={14} />
            <span>{t('studio.mesh3d.export')}</span>
          </a>
        </div>
      </div>

      {optimizeOpen ? (
        <div className="ofs-mesh3d-optimize" role="dialog" aria-label={t('studio.mesh3d.optimizeTitle')}>
          <div className="ofs-mesh3d-optimize-head">
            <strong>{t('studio.mesh3d.optimizeTitle')}</strong>
            <span className="ofs-mesh3d-optimize-hint">{t('studio.mesh3d.optimizeExplain')}</span>
          </div>

          <div className="ofs-mesh3d-optimize-row">
            <span className="ofs-mesh3d-optimize-label">{t('studio.mesh3d.deliverFormat')}</span>
            <div className="ofs-seg" role="group" aria-label={t('studio.mesh3d.deliverFormat')}>
              {MESH3D_FORMATS.map((format) => (
                <button
                  type="button"
                  key={format.id}
                  className={
                    format.id === deliverFormat ? 'ofs-mesh3d-mode-btn is-on' : 'ofs-mesh3d-mode-btn'
                  }
                  aria-pressed={format.id === deliverFormat}
                  disabled={optimizing}
                  onClick={() => setDeliverFormat(format.id)}
                >
                  {t(`studio.mesh3d.deliverFormat.${format.id}`)}
                </button>
              ))}
            </div>
          </div>

          <div className="ofs-mesh3d-optimize-row">
            <span className="ofs-mesh3d-optimize-label">{t('studio.mesh3d.optimizePreset')}</span>
            <div className="ofs-seg" role="group" aria-label={t('studio.mesh3d.optimizePreset')}>
              {MESH3D_OPTIMIZE_PRESETS.map((preset) => (
                <button
                  type="button"
                  key={preset}
                  className={preset === optimizePreset ? 'ofs-mesh3d-mode-btn is-on' : 'ofs-mesh3d-mode-btn'}
                  aria-pressed={preset === optimizePreset}
                  disabled={optimizing}
                  onClick={() => setOptimizePreset(preset)}
                >
                  {t(`studio.mesh3d.optimizePreset.${preset}`)}
                </button>
              ))}
            </div>
          </div>

          <label className="ofs-mesh3d-optimize-check">
            <input
              type="checkbox"
              checked={normalizeScale}
              disabled={optimizing}
              onChange={(event) => setNormalizeScale(event.target.checked)}
            />
            <span>{t('studio.mesh3d.optimizeNormalizeScale')}</span>
          </label>
          <p className="ofs-mesh3d-optimize-note">{t('studio.mesh3d.optimizeNormalizeScaleHint')}</p>

          <div className="ofs-mesh3d-optimize-row">
            <span className="ofs-mesh3d-optimize-label">{t('studio.mesh3d.upAxis')}</span>
            <div className="ofs-seg" role="group" aria-label={t('studio.mesh3d.upAxis')}>
              {MESH3D.optimize.upAxes.map((axis) => (
                <button
                  type="button"
                  key={axis}
                  className={axis === upAxis ? 'ofs-mesh3d-mode-btn is-on' : 'ofs-mesh3d-mode-btn'}
                  aria-pressed={axis === upAxis}
                  disabled={optimizing}
                  onClick={() => setUpAxis(axis)}
                >
                  {axis === 'y' ? t('studio.mesh3d.upAxisY') : t('studio.mesh3d.upAxisZ')}
                </button>
              ))}
            </div>
          </div>

          <label className="ofs-mesh3d-optimize-check">
            <input
              type="checkbox"
              checked={normalizePivot}
              disabled={optimizing}
              onChange={(event) => setNormalizePivot(event.target.checked)}
            />
            <span>{t('studio.mesh3d.normalizePivot')}</span>
          </label>

          <label className="ofs-mesh3d-optimize-check">
            <input
              type="checkbox"
              checked={keepSmallComponents}
              disabled={optimizing}
              onChange={(event) => setKeepSmallComponents(event.target.checked)}
            />
            <span>{t('studio.mesh3d.optimizeKeepSmall')}</span>
          </label>
          <p className="ofs-mesh3d-optimize-note">{t('studio.mesh3d.optimizeKeepSmallHint')}</p>

          {texturePackAvailable ? (
            <label className="ofs-mesh3d-optimize-check">
              <input
                type="checkbox"
                checked={texturePack}
                disabled={optimizing}
                onChange={(event) => setTexturePack(event.target.checked)}
              />
              <span>{t('studio.mesh3d.texturePack')}</span>
            </label>
          ) : null}
          <p className="ofs-mesh3d-optimize-note">{t(`studio.mesh3d.deliverFormat.${deliverFormat}Hint`)}</p>

          <div className="ofs-mesh3d-optimize-actions">
            <button
              type="button"
              className="ofs-btn"
              disabled={optimizing || state !== 'ready'}
              onClick={runOptimize}
            >
              <Icon name="cube" size={14} />
              <span>{optimizing ? t('studio.mesh3d.optimizeRunning') : t('studio.mesh3d.optimizeRun')}</span>
            </button>
            <button type="button" className="ofs-btn is-quiet" disabled={optimizing} onClick={() => setOptimizeOpen(false)}>
              {t('studio.mesh3d.reset')}
            </button>
          </div>

          {optimizeError ? (
            <p className="ofs-mesh3d-stats is-warn" role="status">
              {optimizeError}
            </p>
          ) : null}

          {optimizeReport ? (
            <div className="ofs-mesh3d-optimize-report" role="status">
              <p className="ofs-mesh3d-stats">
                {t('studio.mesh3d.optimizeDone').replace('{faces}', String(optimizeReport.finalFaces ?? '—'))}
              </p>
              <p className="ofs-mesh3d-stats">
                {t('studio.mesh3d.optimizeCompare')
                  .replace('{before}', String(optimizeReport.originalFaces ?? '—'))
                  .replace('{after}', String(optimizeReport.finalFaces ?? '—'))}
              </p>
              <p className="ofs-mesh3d-stats">
                {optimizeReport.decimated === false
                  ? optimizeReport.decimationSkipped === 'pymeshlab-missing'
                    ? t('studio.mesh3d.optimizeSkippedTexture')
                    : t('studio.mesh3d.optimizeNoDecimate')
                  : t('studio.mesh3d.optimizeBackend').replace('{backend}', String(optimizeReport.backend ?? '—'))}
              </p>
              {optimizeReport.textureInput ? (
                <p className="ofs-mesh3d-stats">
                  {optimizeReport.texturePreserved
                    ? t('studio.mesh3d.texturePreserved')
                    : t('studio.mesh3d.textureDropped')}
                </p>
              ) : null}
              {optimizeReport.textureFiles?.length ? (
                <p className="ofs-mesh3d-stats">
                  {t('studio.mesh3d.textureFiles').replace('{files}', optimizeReport.textureFiles.join(' · '))}
                </p>
              ) : null}
              {optimizedEntry?.image?.url ? (
                <a
                  className="ofs-btn is-quiet"
                  href={optimizedEntry.image.url}
                  download={optimizedEntry.image.file || 'model.glb'}
                >
                  <Icon name="download" size={14} />
                  <span>{t('studio.mesh3d.optimizeOpen')}</span>
                </a>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {state === 'ready' ? (
        <div className="ofs-mesh3d-reflow" role="group" aria-label={t('studio.mesh3d.reflowTitle')}>
          <div className="ofs-mesh3d-reflow-head">
            <strong>{t('studio.mesh3d.reflowTitle')}</strong>
            <span>{t('studio.mesh3d.reflowExplain')}</span>
          </div>
          <div className="ofs-mesh3d-reflow-actions">
            {REFLOW_KINDS.map((item) => (
              <button
                type="button"
                key={item.id}
                className="ofs-btn is-quiet"
                disabled={Boolean(reflowBusy)}
                title={t(item.hintKey)}
                onClick={() => runReflow(item.id)}
              >
                <Icon name={item.id === 'depth' ? 'focus' : item.id === 'normal' ? 'cube' : 'image'} size={14} />
                <span>
                  {reflowBusy === item.id ? t('studio.mesh3d.reflowRunning') : t(item.labelKey)}
                </span>
              </button>
            ))}
          </div>
          {reflowError ? (
            <p className="ofs-mesh3d-stats is-warn" role="alert">
              {reflowError}
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="ofs-mesh3d-foot-meta">
        <p className="ofs-mesh3d-stats">
          {t('studio.mesh3d.navigation')}
        </p>
        {paintError ? (
          <p className="ofs-mesh3d-stats is-warn" role="alert">
            {paintError}
          </p>
        ) : null}
        {previewError ? (
          <p className="ofs-mesh3d-stats is-warn" role="status">
            {t('studio.mesh3d.previewSaveFailed')}
          </p>
        ) : null}
      </div>
    </div>
  )
}

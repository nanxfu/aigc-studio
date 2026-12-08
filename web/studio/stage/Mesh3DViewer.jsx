import React from 'react'
import { MESH3D } from '../../../shared/contract.js'
import { optimizeMesh3dWork } from '../../api/workshop.ts'
import { request, resourceFetch, routePath } from '../../api.js'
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

export function Mesh3DViewer({ image, t, onPreviewSaved }) {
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
  const [normalizeScale, setNormalizeScale] = React.useState(false)
  const [keepSmallComponents, setKeepSmallComponents] = React.useState(false)
  const [optimizeReport, setOptimizeReport] = React.useState(null)
  const [optimizeError, setOptimizeError] = React.useState('')
  const [optimizedEntry, setOptimizedEntry] = React.useState(null)

  useSlidingThumb(modeSegRef, mode)

  React.useEffect(() => {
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
          onPreview: image.previewUrl ? null : (data) => {
            void request(routePath('mesh3dPreview'), {
              method: 'POST',
              body: JSON.stringify({ path: image.path, data }),
              signal: controller.signal,
            }).then((result) => {
              if (controller.signal.aborted) return
              if (!result.ok) setPreviewError(true)
              else onPreviewSaved?.()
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
      const result = await optimizeMesh3dWork({
        path: image.path,
        preset: optimizePreset,
        normalizeScale,
        keepSmallComponents,
      })
      if (!result.ok) {
        setOptimizeError(result.message || t('studio.mesh3d.optimizeFailed'))
        return
      }
      setOptimizeReport(result.report)
      setOptimizedEntry(result.entry)
      // 新作品已落进作品库：通知外层刷新，用户能在作品条里直接看到派生模型。
      onPreviewSaved?.()
    } catch (error) {
      setOptimizeError(String(error?.message || t('studio.mesh3d.optimizeFailed')))
    } finally {
      setOptimizing(false)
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
                  ? t('studio.mesh3d.optimizeNoDecimate')
                  : t('studio.mesh3d.optimizeBackend').replace('{backend}', String(optimizeReport.backend ?? '—'))}
              </p>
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

      <div className="ofs-mesh3d-foot-meta">
        <p className="ofs-mesh3d-stats">
          {t('studio.mesh3d.navigation')}
        </p>
        {previewError ? (
          <p className="ofs-mesh3d-stats is-warn" role="status">
            {t('studio.mesh3d.previewSaveFailed')}
          </p>
        ) : null}
      </div>
    </div>
  )
}

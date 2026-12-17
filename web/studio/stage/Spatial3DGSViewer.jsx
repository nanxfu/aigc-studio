import React from 'react'
import { resourceFetch } from '../../api.js'
import { saveMesh3dPreview } from '../../query/useMesh3dJobs.ts'
import { useSlidingThumb } from '../hooks/useSlidingThumb.js'
import { Icon } from '../icons.jsx'
import '../../styles/mesh3d.css'

/**
 * 单图 3DGS（`.spz` / `.ply`）实时视图。
 *
 * 与 `Mesh3DViewer` 对齐设计语言：懒加载 WebGL2 + `@sparkjsdev/spark`，默认启用柔和的
 * 2.5D 视差漫游以保真还原视角并规避单视角背面空洞，可一键切换到自由 6DoF 轨道检视。
 */
export function Spatial3DGSViewer({ image, t, onPreviewSaved }) {
  const host = React.useRef(null)
  const viewer = React.useRef(null)
  const modeSegRef = React.useRef(null)
  const [state, setState] = React.useState('loading')
  const [mode, setMode] = React.useState('parallax')
  const [liveStats, setLiveStats] = React.useState(null)
  const [attempt, setAttempt] = React.useState(0)
  const [previewError, setPreviewError] = React.useState(false)

  useSlidingThumb(modeSegRef, mode)

  const onPreviewSavedRef = React.useRef(onPreviewSaved)
  onPreviewSavedRef.current = onPreviewSaved
  const hasPreviewUrlRef = React.useRef(Boolean(image?.previewUrl))
  hasPreviewUrlRef.current = Boolean(image?.previewUrl)

  React.useEffect(() => {
    void attempt
    const controller = new AbortController()
    setState('loading')
    setMode('parallax')
    setLiveStats(null)
    setPreviewError(false)

    async function load() {
      try {
        if (!host.current) throw new Error('spatial3dgs host unmounted')
        const [renderer, response] = await Promise.all([
          import('./spatial3dgs-renderer.js'),
          resourceFetch(image.url, { signal: controller.signal }),
        ])
        if (controller.signal.aborted) return
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const bytes = await response.arrayBuffer()
        if (bytes.byteLength > 32 * 1024 * 1024) throw new Error('3DGS file exceeds size limit')
        if (controller.signal.aborted) return
        const instance = await renderer.mountSpatial3dgs(host.current, bytes, {
          fileName: image.file || 'scene.spz',
          signal: controller.signal,
          onLost: () => setState('error'),
          onPreview: hasPreviewUrlRef.current
            ? null
            : (data) => {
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
          if (instance?.getStats) setLiveStats(instance.getStats())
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
  }, [image?.path, image?.url, image?.file, attempt])

  const splatCount = image?.spatial3dgs?.splats ?? liveStats?.splats
  const formattedSplats = Number.isFinite(Number(splatCount))
    ? Number(splatCount).toLocaleString()
    : '—'
  const formatTag = String(
    image?.spatial3dgs?.format || (String(image?.file || '').toLowerCase().endsWith('.ply') ? 'ply' : 'spz'),
  ).toUpperCase()

  function selectMode(nextMode) {
    setMode(nextMode)
    viewer.current?.setInteractionMode?.(nextMode)
  }

  function resetCamera() {
    setMode('parallax')
    viewer.current?.setInteractionMode?.('parallax')
    viewer.current?.reset?.()
  }

  return (
    <div className="ofs-mesh3d">
      <div className="ofs-mesh3d-viewport">
        <div
          className="ofs-mesh3d-canvas"
          ref={host}
          aria-label={t('studio.spatial3dgs.navigation')}
        />

        {state === 'ready' ? (
          <div className="ofs-mesh3d-hud" aria-hidden="true">
            <span className="ofs-mesh3d-hud-pill">
              <span className="ofs-mesh3d-hud-dot" />
              {t('studio.spatial3dgs.badge')} · {formatTag} ·{' '}
              {t(
                liveStats?.backend === 'webgl2'
                  ? 'studio.spatial3dgs.backendWebgl'
                  : 'studio.spatial3dgs.backendWebgpu',
              )}
            </span>
            <span className="ofs-mesh3d-hud-spec">
              {t('studio.spatial3dgs.splatCount').replace('{count}', formattedSplats)}
            </span>
          </div>
        ) : null}

        {state !== 'ready' ? (
          <div className="ofs-mesh3d-state" role="status">
            <span className="ofs-mesh3d-state-icon" aria-hidden="true">
              <Icon name="cube" size={24} />
            </span>
            <p className="ofs-mesh3d-state-title">
              {t(state === 'error' ? 'studio.spatial3dgs.previewFailed' : 'studio.spatial3dgs.loading')}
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
          aria-label={t('studio.spatial3dgs.modeGroup')}
        >
          <span className="ofs-seg-thumb" aria-hidden="true" />
          {[
            { id: 'parallax', label: t('studio.spatial3dgs.modeParallax') },
            { id: 'orbit', label: t('studio.spatial3dgs.modeOrbit') },
          ].map((item) => (
            <button
              type="button"
              key={item.id}
              data-thumb-key={item.id}
              className={mode === item.id ? 'ofs-mesh3d-mode-btn is-on' : 'ofs-mesh3d-mode-btn'}
              disabled={state !== 'ready'}
              aria-pressed={mode === item.id}
              onClick={() => selectMode(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
        <div className="ofs-mesh3d-toolbar-actions">
          <button
            type="button"
            className="ofs-btn is-quiet"
            disabled={state !== 'ready'}
            onClick={resetCamera}
          >
            <Icon name="refresh" size={14} />
            <span>{t('studio.mesh3d.reset')}</span>
          </button>
          {image?.url ? (
            <a
              className="ofs-btn is-quiet"
              href={image.url}
              download={image.file || `scene.${formatTag.toLowerCase()}`}
            >
              <Icon name="download" size={14} />
              <span>{t('studio.spatial3dgs.download').replace('{format}', formatTag)}</span>
            </a>
          ) : null}
        </div>
      </div>

      <div className="ofs-mesh3d-foot-meta">
        <p className="ofs-mesh3d-stats">
          {t(mode === 'orbit' ? 'studio.spatial3dgs.navigationOrbit' : 'studio.spatial3dgs.navigation')}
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

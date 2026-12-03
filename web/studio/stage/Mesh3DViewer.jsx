import React from 'react'
import { request, resourceFetch, routePath } from '../../api.js'
import { Icon } from '../icons.jsx'
import '../../styles/mesh3d.css'

export function Mesh3DViewer({ image, t, onPreviewSaved }) {
  const host = React.useRef(null)
  const viewer = React.useRef(null)
  const [state, setState] = React.useState('loading')
  const [mode, setMode] = React.useState('material')
  const [pbrChannels, setPbrChannels] = React.useState({ albedo: false, roughness: false, metallic: false })
  const [attempt, setAttempt] = React.useState(0)
  const [previewError, setPreviewError] = React.useState(false)
  React.useEffect(() => {
    const controller = new AbortController()
    setState('loading'); setMode('material'); setPreviewError(false)
    setPbrChannels({ albedo: false, roughness: false, metallic: false })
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
          signal: controller.signal, onLost: () => setState('error'),
          onPreview: image.previewUrl ? null : (data) => {
            void request(routePath('mesh3dPreview'), {
              method: 'POST', body: JSON.stringify({ path: image.path, data }), signal: controller.signal,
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
          setState('ready')
        }
      } catch { if (!controller.signal.aborted) setState('error') }
    }
    void load()
    return () => { controller.abort(); viewer.current = null }
  }, [image.path, image.url, attempt])
  const hasPbr = Boolean(image.mesh?.hasTexture || pbrChannels.albedo || pbrChannels.roughness || pbrChannels.metallic)
  const modes = hasPbr
    ? ['material', 'albedo', 'roughness', 'metallic', 'wire', 'normal']
    : ['material', 'wire', 'normal']
  return <div className="ofs-mesh3d">
    <div className="ofs-mesh3d-canvas" ref={host} aria-label={t('studio.mesh3d.navigation')} />
    {state !== 'ready' ? <div className="ofs-mesh3d-state" role="status">
      <Icon name="cube" size={28} />
      <p>{t(state === 'error' ? 'studio.mesh3d.previewFailed' : 'studio.mesh3d.loading')}</p>
      {state === 'error' ? <button type="button" onClick={() => setAttempt((value) => value + 1)}>{t('studio.mesh3d.retry')}</button> : null}
    </div> : null}
    <div className="ofs-mesh3d-toolbar">
      <div role="group" aria-label={t('studio.mesh3d.display')}>
        {modes.map((value) => <button type="button" key={value} disabled={state !== 'ready'}
          aria-pressed={mode === value} onClick={() => { setMode(value); viewer.current?.material(value) }}>{t(`studio.mesh3d.${value}`)}</button>)}
        <button type="button" disabled={state !== 'ready'} onClick={() => viewer.current?.reset()}>{t('studio.mesh3d.reset')}</button>
      </div>
      <a href={image.url} download={image.file || 'model.glb'}><Icon name="download" size={14} />{t('studio.mesh3d.export')}</a>
    </div>
    <p className="ofs-mesh3d-stats">{t('studio.mesh3d.stats').replace('{triangles}', image.mesh?.triangles ?? '—').replace('{materials}', image.mesh?.materials ?? '—')}</p>
    {previewError ? <p className="ofs-mesh3d-stats" role="status">{t('studio.mesh3d.previewSaveFailed')}</p> : null}
  </div>
}

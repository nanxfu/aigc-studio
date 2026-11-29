import React from 'react'
import { MESH3D } from '../../../shared/contract.js'
import { pixelsToDataUrl } from './pixels.js'
import { resizePixels } from '../../logic/depthFx.js'

export function Mesh3DAction({ t, pixels, compute, actions, sourcePath, workshopCloudProviderPreference, configuredProviders, onWorkshopCloudProviderChange }) {
  const [busy, setBusy] = React.useState(false)
  const [status, setStatus] = React.useState('')
  const queued = Boolean(actions?.mesh3dJobId)
  const [faces, setFaces] = React.useState(MESH3D.targetFaces.default)
  const alpha = React.useMemo(() => {
    if (!pixels?.data) return false
    let transparent = false, visible = false
    for (let index = 3; index < pixels.data.length; index += 4) {
      if (pixels.data[index] < 255) transparent = true
      if (pixels.data[index] > 0) visible = true
    }
    return transparent && visible
  }, [pixels])
  const sizeReady = pixels && Math.max(pixels.width, pixels.height) >= MESH3D.minInputEdge
  const reason = !pixels ? 'selectImage' : !alpha ? 'alphaRequired' : !sizeReady ? 'tooSmall' : ''
  React.useEffect(() => { setStatus('') }, [sourcePath])
  async function submit() {
    if (busy || queued || reason) return
    setBusy(true); setStatus('')
    try {
      const source = resizePixels(pixels, MESH3D.maxInputEdge)
      const result = await actions.runMesh3d({ sourcePath, imageB64: pixelsToDataUrl(source), targetFaces: faces })
      if (!result?.ok) setStatus(result?.message || t('studio.mesh3d.submitFailed'))
      else setStatus(t('studio.mesh3d.queued'))
    } finally { setBusy(false) }
  }
  return <div className="ofs-mesh3d-action">
    <div className="ofs-mesh3d-action-scroll"><p>{t('studio.mesh3d.description')}</p>
    <label className="ofs-workshop-cloud-channel">
      <span>{t('studio.workshop.compute.cloudChannel')}</span>
      <select value={workshopCloudProviderPreference || ''}
        onChange={(event) => onWorkshopCloudProviderChange?.(event.target.value || null)}>
        <option value="">{t('studio.workshop.compute.cloudChannelAuto')}</option>
        {(configuredProviders || ['kaggle', 'colab', 'salad', 'private-worker'])
          .filter((id) => ['kaggle', 'colab', 'salad', 'private-worker'].includes(id))
          .map((id) => <option value={id} key={id}>{t(`studio.preset.providerName.${id}`)}</option>)}
      </select>
    </label>
    <label>{t('studio.mesh3d.faces')} <select value={faces} onChange={(event) => setFaces(Number(event.target.value))}>
      {[10000, 40000, 100000].map((value) => <option value={value} key={value}>{value.toLocaleString()}</option>)}
    </select></label>
    <p>{t('studio.mesh3d.estimate')}</p>
    {reason ? <p role="status">{t(`studio.mesh3d.${reason}`)}</p> : null}</div>
    <div className="ofs-workshop-param-footer">
    <p className="ofs-workshop-model-warn">{t('studio.mesh3d.license')}</p>
    <button type="button" className="ofs-workshop-apply" disabled={Boolean(reason) || busy || queued || !actions?.runMesh3d}
      aria-busy={busy || queued} onClick={submit}>{t(busy ? 'studio.mesh3d.submitting' : queued ? 'studio.mesh3d.generating' : 'studio.mesh3d.convert')}</button>
    {actions?.mesh3dError || status ? <p role="status">{actions?.mesh3dError || status}</p> : null}
    </div>
  </div>
}

import React from 'react'

import { resizePixels } from '../../logic/depthFx.js'
import { applyPhysicalRelight } from '../../logic/relight.js'
import { renderPhysicalRelightWebGL } from '../../logic/relightWebGL.js'
import { formatText } from '../../logic/format.js'
import { useLatestPreview } from '../hooks/useLatestPreview.js'
import { Icon } from '../icons.jsx'
import { pixelsOfUrl, drawPixels } from './pixels.js'

export const MATERIAL_ROLES = ['albedo', 'normal', 'roughness', 'metallic']
const INITIAL_LIGHT = { x: 0.35, y: 0.28 }

/** Only combine maps that belong to the same saved material, never different versions. */
export function materialChannelsOf(channels) {
  const maps = MATERIAL_ROLES.map(role => channels?.find(item => item.role === role && item.url))
  if (maps.some(item => !item)) return null
  const owners = new Set(maps.map(item => item.workEntry?.item?.jobId || item.workEntry?.image?.path || item.workEntry?.image?.url || ''))
  return owners.size === 1 ? Object.fromEntries(maps.map(item => [item.role, item.url])) : null
}

export function MaterialPreview({ t, maps, namespace = '' }) {
  const [material, setMaterial] = React.useState(null)
  const [failed, setFailed] = React.useState(false)
  const [light, setLight] = React.useState(INITIAL_LIGHT)
  const [compare, setCompare] = React.useState(false)
  const canvasRef = React.useRef(null)
  const markerRef = React.useRef(null)
  const pointRef = React.useRef(null)
  const frameRef = React.useRef(null)
  const dragRef = React.useRef(false)
  const mapKey = MATERIAL_ROLES.map(role => maps[role]).join('\u0000')
  const mapsRef = React.useRef(maps)
  mapsRef.current = maps

  React.useEffect(() => {
    let alive = true
    setMaterial(null)
    setFailed(false)
    const currentMaps = mapsRef.current
    Promise.all(MATERIAL_ROLES.map(role => pixelsOfUrl(currentMaps[role], { namespace }))).then(pixels => {
      if (!alive) return
      if (pixels.some(item => !item)) { setFailed(true); return }
      const albedo = resizePixels(pixels[0], 480)
      if (!albedo) { setFailed(true); return }
      // Reject misaligned material maps instead of stretching unrelated pixel fields.
      if (pixels.some(item => item.width !== pixels[0].width || item.height !== pixels[0].height)) {
        setFailed(true); return
      }
      const resized = pixels.map(item => resizePixels(item, 480))
      const depth = { width: albedo.width, height: albedo.height, data: new Float32Array(albedo.width * albedo.height).fill(0.45) }
      setMaterial({ key: mapKey, ...Object.fromEntries(MATERIAL_ROLES.map((role, i) => [role, resized[i]])), depth })
    }).catch(() => { if (alive) setFailed(true) })
    return () => { alive = false }
  }, [mapKey, namespace])

  React.useEffect(() => () => {
    if (frameRef.current !== null) cancelAnimationFrame(frameRef.current)
  }, [])

  const cpuMaterial = React.useMemo(() => {
    if (!material) return null
    const small = Object.fromEntries(MATERIAL_ROLES.map(role => [role, resizePixels(material[role], 240)]))
    return { ...small, depth: { width: small.albedo.width, height: small.albedo.height,
      data: new Float32Array(small.albedo.width * small.albedo.height).fill(0.45) } }
  }, [material])

  useLatestPreview(() => {
    if (!material || material.key !== mapKey || !canvasRef.current) return
    if (compare) { drawPixels(canvasRef.current, material.albedo); return }
    const options = { albedo: material.albedo, normal: material.normal, roughness: material.roughness,
      metallic: material.metallic, hasPbrNormal: true, lightX: light.x, lightY: light.y,
      lightZ: 0.65, intensity: 1.2, ambient: 0.28, shadow: 0, detailBump: 0, color: '#ffffff', rim: 0.15 }
    const target = canvasRef.current
    const accelerated = renderPhysicalRelightWebGL(material.albedo, material.depth, options)
    if (accelerated) {
      if (target.width !== accelerated.width) target.width = accelerated.width
      if (target.height !== accelerated.height) target.height = accelerated.height
      const context = target.getContext('2d')
      context?.clearRect(0, 0, target.width, target.height)
      context?.drawImage(accelerated, 0, 0)
    } else {
      const rendered = cpuMaterial && applyPhysicalRelight(cpuMaterial.albedo, cpuMaterial.depth, { ...options, ...cpuMaterial })
      if (rendered) drawPixels(target, rendered)
    }
  }, [material, cpuMaterial, mapKey, light, compare], `${namespace}:${mapKey}`)

  function placeMarker(point) {
    if (!markerRef.current) return
    markerRef.current.style.left = `${point.x * 100}%`
    markerRef.current.style.top = `${point.y * 100}%`
  }

  function commitLight(point) {
    if (frameRef.current !== null) cancelAnimationFrame(frameRef.current)
    frameRef.current = null
    pointRef.current = null
    placeMarker(point)
    setLight(point)
  }

  function pointer(event) {
    const box = event.currentTarget.getBoundingClientRect()
    if (!box.width || !box.height) return
    const point = { x: Math.max(0, Math.min(1, (event.clientX - box.left) / box.width)),
      y: Math.max(0, Math.min(1, (event.clientY - box.top) / box.height)) }
    placeMarker(point)
    pointRef.current = point
    if (frameRef.current !== null) return
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = null
      if (pointRef.current) { setLight(pointRef.current); pointRef.current = null }
    })
  }

  function stopDrag() {
    dragRef.current = false
    if (pointRef.current) commitLight(pointRef.current)
  }

  return (
    <div className="ofs-material-preview">
      <div className="ofs-material-surface" data-compare={compare ? 'true' : undefined} role="group" tabIndex={0}
        aria-label={t(compare ? 'studio.workshop.material.albedo' : 'studio.workshop.material.light')}
        aria-description={!compare ? t('studio.workshop.material.keyboard') : undefined}
        style={{ aspectRatio: material ? `${material.albedo.width} / ${material.albedo.height}` : '1', '--ofs-material-r': material ? material.albedo.width / material.albedo.height : 1 }}
        onPointerDown={(event) => {
          if (event.button !== 0 || compare || !material) return
          event.preventDefault()
          event.currentTarget.focus({ preventScroll: true })
          dragRef.current = true
          try { event.currentTarget.setPointerCapture(event.pointerId) } catch {}
          pointer(event)
        }}
        onPointerMove={(event) => { if (dragRef.current) pointer(event) }}
        onPointerUp={stopDrag} onPointerCancel={stopDrag}
        onLostPointerCapture={stopDrag} onBlur={stopDrag}
        onKeyDown={(event) => {
          if (compare || !material) return
          const delta = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key]
          if (event.key === 'Home') { event.preventDefault(); commitLight(INITIAL_LIGHT); return }
          if (!delta) return
          event.preventDefault()
          const step = event.shiftKey ? 0.1 : 0.04
          commitLight({ x: Math.max(0, Math.min(1, light.x + delta[0] * step)), y: Math.max(0, Math.min(1, light.y + delta[1] * step)) })
        }}>
        <canvas ref={canvasRef} width={1} height={1} aria-label={t(compare ? 'studio.workshop.material.albedo' : 'studio.workshop.material.preview')} />
        {material && !compare ? <span ref={markerRef} className="ofs-material-light" style={{ left: `${light.x * 100}%`, top: `${light.y * 100}%` }} aria-hidden="true"><Icon name="sun" size={16} /></span> : null}
        {!material ? <p role="status">{t(failed ? 'studio.workshop.material.failed' : 'studio.workshop.material.loading')}</p> : null}
      </div>
      <p className="ofs-material-caption">{t(compare ? 'studio.workshop.material.compareHint' : 'studio.workshop.material.hint')}</p>
      <div className="ofs-material-controls">
        <output className="ofs-material-position">{formatText(t('studio.workshop.material.position'), { x: Math.round(light.x * 100), y: Math.round(light.y * 100) })}</output>
        <button type="button" className={`ofs-workshop-action-pill ofs-material-compare${compare ? ' is-on' : ''}`} disabled={!material}
          aria-pressed={compare} onClick={() => setCompare(value => !value)}><Icon name="compare" size={13} />{t('studio.workshop.material.compare')}</button>
        <button type="button" className="ofs-workshop-action-pill ofs-material-reset" disabled={!material || compare}
          onClick={() => commitLight(INITIAL_LIGHT)}><Icon name="refresh" size={13} />{t('studio.workshop.material.reset')}</button>
      </div>
    </div>
  )
}

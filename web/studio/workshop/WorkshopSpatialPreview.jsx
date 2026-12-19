/**
 * Animated spatial-preview leaf.
 *
 * This component owns the parallax clock and GPU preview state. A frame updates
 * only this subtree (the stage canvas); the Workshop composition and parameter
 * panels do not rerender. The latest phase is mirrored in `phaseRef` so pointer
 * dragging can freeze seamlessly at the exact visible angle without jumping.
 */

import React from 'react'

import { WORKSHOP } from '../../../shared/contract.js'
import {
  applyDepthFx,
  resizeDepth,
  resizePixels,
} from '../../logic/depthFx.js'
import { renderDepthFxWebGL } from '../../logic/depthFxWebGL.js'
import { renderDepthFxWebGPU } from '../../logic/depthFxWebGPU.js'
import { applyPhysicalRelight } from '../../logic/relight.js'
import { renderPhysicalRelightWebGL } from '../../logic/relightWebGL.js'
import { renderPhysicalRelightWebGPU } from '../../logic/relightWebGPU.js'
import { useLatestPreview } from '../hooks/useLatestPreview.js'
import { canvasDataUrl, createCanvas, drawPixels } from './pixels.js'
import { parallaxPose, spatialPreviewIsAnimated } from './spatialPreview.js'
import { WorkshopStage } from './WorkshopStage.jsx'

export function WorkshopSpatialPreview({
  preview,
  stageProps,
  active,
  inputs,
  tool,
  sourcePath,
  depthSettings,
  relightSettings,
  hasPbrNormal,
  phaseRef,
}) {
  const [phase, setPhase] = React.useState(0)
  const [livePreview, setLivePreview] = React.useState(null)
  const animated = spatialPreviewIsAnimated({
    active,
    tool,
    depthMode: depthSettings.mode,
    autoMotion: depthSettings.autoMotion,
    compareSpatial: stageProps.compareSpatial,
  })

  React.useEffect(() => {
    if (!animated) {
      phaseRef.current = 0
      setPhase(0)
      return undefined
    }
    let frame = 0
    let last = 0
    const tick = (time) => {
      const reduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
      if (!document.hidden && !reduced && (!last || time - last >= WORKSHOP.depthFx.parallax.frameMs)) {
        last = time
        setPhase((previous) => {
          const next = (previous + 0.08) % (Math.PI * 2)
          phaseRef.current = next
          return next
        })
      }
      frame = requestAnimationFrame(tick)
    }
    if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(tick)
    return () => {
      if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
    }
  }, [animated, phaseRef])

  React.useEffect(() => {
    if (active) return
    setLivePreview(null)
  }, [active])

  useLatestPreview(async (isCurrent) => {
    if (!active || !inputs) {
      setLivePreview(null)
      return
    }
    const publishCanvas = (canvas) => {
      if (!isCurrent() || !canvas) return
      setLivePreview((previous) => ({ type: 'canvas', canvas, frame: (previous?.frame || 0) + 1 }))
    }
    if (tool === 'depth-fx') {
      const { previewPixels, rawDepth, normalPixels, bgInpaint, bgDepth, fgAlpha, quality } = inputs
      const settings = depthSettings
      const pose = parallaxPose(settings, phase)
      // 质量门控：复杂断崖 / 无 matte / 主体铺满画面时自动限制最大幅度，避免缺陷被放大
      const recommended = Number(quality?.recommendedAmplitudePct)
      const effectiveAmplitude = Number.isFinite(recommended)
        ? Math.min(Number(settings.amplitude) || 0, recommended)
        : settings.amplitude
      const common = {
        mode: settings.mode,
        color: settings.color,
        density: settings.density,
        startDepth: settings.startDepth,
        falloff: settings.falloff,
        groundBias: settings.groundBias,
        horizon: settings.horizon,
        blend: settings.blend,
        anchors: settings.anchors,
        strokes: settings.strokes,
        normal: normalPixels,
        desaturate: settings.desaturate,
        haze: settings.haze,
        contrast: settings.contrast,
        focusX: settings.focusX,
        focusY: settings.focusY,
        aperture: settings.aperture,
        blur: settings.blur,
        tiltShift: settings.tiltShift,
        amplitude: effectiveAmplitude,
        bgInpaint,
        bgDepth,
        fgAlpha,
        ...pose,
      }
      const webgpuResult = await renderDepthFxWebGPU(previewPixels, rawDepth, common)
      if (!isCurrent()) return
      if (webgpuResult?.canvas) {
        publishCanvas(webgpuResult.canvas)
        return
      }
      const webglResult = renderDepthFxWebGL(previewPixels, rawDepth, common)
      if (webglResult?.canvas) {
        publishCanvas(webglResult.canvas)
        return
      }
      const cpuEdge = settings.mode === 'dof'
        ? Math.min(320, WORKSHOP.depthFx.previewMaxEdge)
        : WORKSHOP.depthFx.previewMaxEdge
      const cpuPixels = resizePixels(previewPixels, cpuEdge)
      const cpuDepth = cpuPixels ? resizeDepth(rawDepth, cpuPixels.width, cpuPixels.height) : null
      const cpuNormal = normalPixels && cpuPixels
        ? resizePixels(normalPixels, Math.max(cpuPixels.width, cpuPixels.height))
        : null
      const rendered = cpuPixels && cpuDepth
        ? applyDepthFx(cpuPixels, cpuDepth, { ...common, normal: cpuNormal })
        : null
      const canvas = rendered ? createCanvas(rendered.width, rendered.height) : null
      if (canvas && drawPixels(canvas, rendered)) publishCanvas(canvas)
      return
    }

    const { previewPixels, depth, normalPixels } = inputs
    const relightOptions = {
      albedo: inputs.albedo,
      normal: normalPixels,
      hasPbrNormal,
      roughness: inputs.roughness,
      metallic: inputs.metallic,
      lightX: relightSettings.lightX,
      lightY: relightSettings.lightY,
      lightZ: relightSettings.lightZ,
      intensity: relightSettings.intensity,
      color: relightSettings.color,
      rim: relightSettings.rim,
      ambient: relightSettings.ambient,
      shadow: relightSettings.shadow,
      spot: relightSettings.spot,
      gi: relightSettings.gi,
    }
    const webgpuResult = await renderPhysicalRelightWebGPU(previewPixels, depth, relightOptions)
    if (!isCurrent()) return
    if (webgpuResult?.canvas) {
      publishCanvas(webgpuResult.canvas)
      return
    }
    const webglCanvas = renderPhysicalRelightWebGL(previewPixels, depth, relightOptions)
    if (webglCanvas) {
      publishCanvas(webglCanvas)
      return
    }
    const rendered = applyPhysicalRelight(previewPixels, depth, relightOptions)
    const canvas = rendered ? createCanvas(rendered.width, rendered.height) : null
    if (canvas && drawPixels(canvas, rendered)) publishCanvas(canvas)
  }, [
    active,
    inputs,
    tool,
    depthSettings,
    relightSettings,
    hasPbrNormal,
    phase,
  ], `${sourcePath}:${tool}:${depthSettings.mode}:${relightSettings.tab}:${active}`)

  const liveFrame = livePreview?.frame || 0
  const liveCanvas = livePreview?.canvas || null
  const spatialCompareUrl = React.useMemo(() => {
    if (!stageProps.compareSpatial || !active || !liveCanvas) return ''
    void liveFrame
    return canvasDataUrl(liveCanvas)
  }, [stageProps.compareSpatial, active, liveCanvas, liveFrame])

  return (
    <WorkshopStage
      {...stageProps}
      preview={active && livePreview ? livePreview : preview}
      spatialCompareUrl={spatialCompareUrl}
    />
  )
}

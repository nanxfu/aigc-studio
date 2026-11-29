/** Decide whether the source channel should be rendered as a live spatial effect. */
export function spatialPreviewIsActive({
  tool,
  channel,
  spatialBypass,
  compareSpatial,
  showDepthPreview,
  depthMode,
  cameraState,
  relightTab,
  primaryFixedPose,
}) {
  if (spatialBypass || compareSpatial || showDepthPreview || !['source', 'depthfx', 'relit'].includes(channel)) return false

  if (tool === 'depth-fx') {
    // A fixed parallax save already contains the translated pixels in depthfx.png.
    return !(channel === 'depthfx' && primaryFixedPose)
  }

  // AI relighting consumes the canvas light position when submitted; its preview stays static.
  return tool === 'relight' && relightTab === 'physical' && !spatialBypass
}

/** Only the looping parallax camera should schedule animation frames. */
export function spatialPreviewIsAnimated({ active, tool, depthMode, cameraState }) {
  return active && tool === 'depth-fx' && depthMode === 'parallax' && cameraState !== 'fixed'
}

export function clampParallaxShift(value) {
  const numeric = Number(value)
  const finite = Number.isFinite(numeric) ? numeric : 0
  return Math.max(-1, Math.min(1, finite))
}

export function parallaxPose(settings, phase) {
  const animated = settings?.mode === 'parallax' && settings?.cameraState !== 'fixed'
  const shiftY = clampParallaxShift((Number(settings?.shiftY) || 0) + (animated ? Math.cos(phase) * 0.12 : 0))
  return {
    shiftX: clampParallaxShift((Number(settings?.shiftX) || 0) + (animated ? Math.sin(phase) * 0.22 : 0)),
    shiftY: Math.abs(shiftY) < 1e-12 ? 0 : shiftY,
  }
}

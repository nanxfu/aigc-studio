/** Decide whether the source channel should be rendered as a live spatial effect. */
export function spatialPreviewIsActive({
  tool,
  channel,
  showDepthPreview,
  depthMode,
  relightTab,
  legacyParallaxBlocked,
}) {
  if (showDepthPreview) return false

  if (tool === 'depth-fx') {
    if (depthMode === 'parallax') {
      // 2.5D 视差始终基于未变形的 source 原图实时预览；无原图可回溯的旧静态视差成品直接跳过。
      return !legacyParallaxBlocked
    }
    return ['source', 'depthfx', 'relit'].includes(channel)
  }

  if (!['source', 'depthfx', 'relit'].includes(channel)) return false
  // AI relighting consumes the canvas light position when submitted; its preview stays static.
  return tool === 'relight' && relightTab === 'physical'
}

/** Only when autoMotion is enabled on parallax mode should RAF schedule frames. */
export function spatialPreviewIsAnimated({ active, tool, depthMode, autoMotion, compareSpatial }) {
  return active && !compareSpatial && tool === 'depth-fx' && depthMode === 'parallax' && autoMotion === true
}

export function clampParallaxShift(value) {
  const numeric = Number(value)
  const finite = Number.isFinite(numeric) ? numeric : 0
  return Math.max(-1, Math.min(1, finite))
}

/** Keep the camera offset inside a unit disk so diagonal motion never gets a
 * larger effective amplitude than horizontal/vertical motion. */
export function normalizeParallaxShift(shiftX, shiftY) {
  const x = clampParallaxShift(shiftX)
  const y = clampParallaxShift(shiftY)
  const length = Math.hypot(x, y)
  if (length <= 1) return { shiftX: x, shiftY: y }
  const scale = 1 / length
  return { shiftX: x * scale, shiftY: y * scale }
}

export function parallaxPose(settings, phase) {
  const animated = settings?.mode === 'parallax' && settings?.autoMotion === true
  const pose = normalizeParallaxShift(
    (Number(settings?.shiftX) || 0) + (animated ? Math.sin(phase) * 0.35 : 0),
    (Number(settings?.shiftY) || 0) + (animated ? Math.cos(phase) * 0.2 : 0),
  )
  return {
    shiftX: Math.abs(pose.shiftX) < 1e-12 ? 0 : pose.shiftX,
    shiftY: Math.abs(pose.shiftY) < 1e-12 ? 0 : pose.shiftY,
  }
}

/** 重置当前空间模式（或物理/AI 打光轨道）的参数，保留当前所在模式/轨道。 */
export function resetSpatialModeParams(params, defaults, tool) {
  if (tool === 'depth-fx') {
    const current = params?.depthFx || {}
    const base = defaults?.depthFx || {}
    const mode = current.mode || base.mode || 'fog'
    if (mode === 'fog') {
      return {
        ...params,
        depthFx: {
          ...current,
          mode: 'fog',
          preset: base.preset,
          color: base.color,
          density: base.density,
          startDepth: base.startDepth,
          falloff: base.falloff,
          groundBias: base.groundBias,
          horizon: base.horizon,
          blend: base.blend,
          anchors: [],
          strokes: [],
          anchorMode: base.anchorMode,
          anchorRadius: base.anchorRadius,
          anchorStrength: base.anchorStrength,
          brushMode: false,
          brushRadius: base.brushRadius,
          brushFeather: base.brushFeather,
        },
      }
    }
    if (mode === 'atmosphere') {
      return {
        ...params,
        depthFx: {
          ...current,
          mode: 'atmosphere',
          color: base.color,
          haze: base.haze,
          desaturate: base.desaturate,
          contrast: base.contrast,
        },
      }
    }
    if (mode === 'dof') {
      return {
        ...params,
        depthFx: {
          ...current,
          mode: 'dof',
          focusX: base.focusX,
          focusY: base.focusY,
          aperture: base.aperture,
          blur: base.blur,
          tiltShift: base.tiltShift,
        },
      }
    }
    if (mode === 'parallax') {
      return {
        ...params,
        depthFx: {
          ...current,
          mode: 'parallax',
          amplitude: base.amplitude,
          shiftX: base.shiftX,
          shiftY: base.shiftY,
          autoMotion: base.autoMotion,
        },
      }
    }
    return params
  }
  if (tool === 'relight') {
    const current = params?.relight || {}
    const base = defaults?.relight || {}
    const tab = current.tab || base.tab || 'physical'
    if (tab === 'physical') {
      return {
        ...params,
        relight: {
          ...current,
          tab: 'physical',
          lightX: base.lightX,
          lightY: base.lightY,
          lightZ: base.lightZ,
          intensity: base.intensity,
          color: base.color,
          rim: base.rim,
          ambient: base.ambient,
          shadow: base.shadow,
          spot: base.spot,
          gi: base.gi,
        },
      }
    }
    return {
      ...params,
      relight: {
        ...current,
        tab,
        preset: base.preset,
        prompt: base.prompt,
        steps: base.steps,
        cfg: base.cfg,
        seed: base.seed,
        model: base.model,
        lightX: base.lightX,
        lightY: base.lightY,
        lightZ: base.lightZ,
        color: base.color,
      },
    }
  }
  return params
}

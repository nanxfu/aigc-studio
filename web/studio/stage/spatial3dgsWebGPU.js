/**
 * 基于 PlayCanvas v2 引擎的 3D Gaussian Splatting 实时渲染管线（WebGPU 主推 / 自动 WebGL2 回退）。
 *
 * 架构说明：
 *  - 使用成熟引擎 PlayCanvas（MIT）的统一 GSplat 管线：`createGraphicsDevice` 优先请求
 *    `DEVICETYPE_WEBGPU`（自动启用 `GSPLAT_RENDERER_RASTER_GPU_SORT` GPU 并行计算裁剪与基数排序，
 *    以及 MipSplatting 抗锯齿与多视角渲染稳定性）；若适配器不可用则自动回退到 PlayCanvas WebGL2。
 *  - 复用 `spatial3dgsParser.js`（原生 `DecompressionStream('gzip')` 解包 `.spz` v2/v3 与 `.ply`）
 *    直接构造激活状态的 `GSplatData` / `GSplatResource`，零额外外部 WASM 网络依赖。
 *  - 保留与 3D 模型预览及 Spark 降级管线一致的 2.5D 微视差（默认）与 6DoF 自由轨道交互。
 */

import {
  AppBase,
  AppOptions,
  CameraComponentSystem,
  Color,
  createGraphicsDevice,
  DEVICETYPE_WEBGL2,
  DEVICETYPE_WEBGPU,
  Entity,
  FILLMODE_NONE,
  GSPLAT_RENDERER_AUTO,
  GSplatComponentSystem,
  GSplatData,
  GSplatResource,
  RESOLUTION_AUTO,
  Vec3,
} from 'playcanvas'

import { parseSpatial3dgsPayload } from './spatial3dgsParser.js'

const MAX_PREVIEW_EDGE = 320
const SH_C0 = 0.28209479177387814
const MAX_PITCH = 1.38

export function prefersReducedMotion() {
  return Boolean(
    typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches,
  )
}

export function capturePreviewDataUrl(sourceCanvas, maxEdge = MAX_PREVIEW_EDGE) {
  if (!sourceCanvas || !sourceCanvas.width || !sourceCanvas.height) return ''
  const size = Math.max(64, Math.round(Number(maxEdge) || MAX_PREVIEW_EDGE))
  const out = document.createElement('canvas')
  out.width = size
  out.height = size
  const ctx = out.getContext('2d')
  if (!ctx) return ''
  ctx.fillStyle = '#0e1014'
  ctx.fillRect(0, 0, size, size)
  const scale = Math.max(size / sourceCanvas.width, size / sourceCanvas.height)
  const drawW = sourceCanvas.width * scale
  const drawH = sourceCanvas.height * scale
  const drawX = (size - drawW) * 0.5
  const drawY = (size - drawH) * 0.5
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(sourceCanvas, drawX, drawY, drawW, drawH)
  return out.toDataURL('image/png')
}

function makeFloatProp(name, storage) {
  return { name, type: 'float', byteSize: 4, storage }
}

/**
 * 将 `parseSpatial3dgsPayload` 解包的对齐缓冲组装为 PlayCanvas `GSplatData`。
 * 设 `activated = true`，直接向 `GSplatResource` 传递线性尺度、激活不透明度与单位四元数。
 */
export function buildPlayCanvasGsplatData(parsed) {
  const count = Number(parsed?.count) || 0
  if (count <= 0) {
    throw new Error('Empty 3DGS payload')
  }

  const { posOpac, quats, scales, colors } = parsed
  const x = new Float32Array(count)
  const y = new Float32Array(count)
  const z = new Float32Array(count)
  const opacity = new Float32Array(count)
  const scale0 = new Float32Array(count)
  const scale1 = new Float32Array(count)
  const scale2 = new Float32Array(count)
  const rot0 = new Float32Array(count)
  const rot1 = new Float32Array(count)
  const rot2 = new Float32Array(count)
  const rot3 = new Float32Array(count)
  const fDc0 = new Float32Array(count)
  const fDc1 = new Float32Array(count)
  const fDc2 = new Float32Array(count)

  for (let i = 0; i < count; i += 1) {
    const o4 = i * 4
    x[i] = posOpac[o4]
    y[i] = posOpac[o4 + 1]
    z[i] = posOpac[o4 + 2]
    opacity[i] = posOpac[o4 + 3]

    scale0[i] = scales[o4]
    scale1[i] = scales[o4 + 1]
    scale2[i] = scales[o4 + 2]

    // PlayCanvas GSplatData 约定 rot_0..rot_3 为 (w, x, y, z)，内部存储 quats 为 (x, y, z, w)
    rot0[i] = quats[o4 + 3]
    rot1[i] = quats[o4]
    rot2[i] = quats[o4 + 1]
    rot3[i] = quats[o4 + 2]

    // GSplatResource 会执行 `f_dc * SH_C0 + 0.5`，此处反算回去保持 sRGB 颜色一致
    fDc0[i] = (colors[o4] - 0.5) / SH_C0
    fDc1[i] = (colors[o4 + 1] - 0.5) / SH_C0
    fDc2[i] = (colors[o4 + 2] - 0.5) / SH_C0
  }

  const gsplatData = new GSplatData([
    {
      name: 'vertex',
      count,
      properties: [
        makeFloatProp('x', x),
        makeFloatProp('y', y),
        makeFloatProp('z', z),
        makeFloatProp('f_dc_0', fDc0),
        makeFloatProp('f_dc_1', fDc1),
        makeFloatProp('f_dc_2', fDc2),
        makeFloatProp('opacity', opacity),
        makeFloatProp('scale_0', scale0),
        makeFloatProp('scale_1', scale1),
        makeFloatProp('scale_2', scale2),
        makeFloatProp('rot_0', rot0),
        makeFloatProp('rot_1', rot1),
        makeFloatProp('rot_2', rot2),
        makeFloatProp('rot_3', rot3),
      ],
    },
  ])
  gsplatData.activated = true
  return gsplatData
}

function computeCameraRig(bbox) {
  const min = bbox?.min || [-1, -1, -3]
  const max = bbox?.max || [1, 1, -1]
  const center = bbox?.center || [0, 0, -2]
  const diag = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2])
  const focusZ = center[2] < -0.15 ? center[2] : -Math.max(1.5, Math.min(8.0, diag * 0.6 || 2.2))
  const targetPoint = new Vec3(
    Number.isFinite(center[0]) ? center[0] : 0,
    Number.isFinite(center[1]) ? center[1] : 0,
    Number.isFinite(focusZ) ? focusZ : -2.2,
  )
  const homePos = new Vec3(0, 0, 0)
  const dx = homePos.x - targetPoint.x
  const dy = homePos.y - targetPoint.y
  const dz = homePos.z - targetPoint.z
  const dist = Math.hypot(dx, dy, dz) || 2.2
  const yaw = Math.atan2(dx, dz)
  const pitch = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, Math.asin(Math.max(-1, Math.min(1, dy / dist)))))
  const parallaxSpan = Math.max(0.08, Math.min(0.45, Math.abs(targetPoint.z) * 0.14))
  return { targetPoint, homePos, dist, yaw, pitch, parallaxSpan }
}

/**
 * 尝试用 PlayCanvas v2 挂载单图 3DGS（主推 WebGPU `GSPLAT_RENDERER_RASTER_GPU_SORT`，
 * 设备不支持 WebGPU 时优先在引擎内部降级为 WebGL2，彻底初始化失败返回 `null` 交由 Spark 兜底）。
 */
export async function mountSpatial3dgsWebGPU(
  host,
  bytes,
  { fileName = 'scene.spz', signal, onLost, onPreview } = {},
) {
  if (typeof document === 'undefined' || typeof window === 'undefined' || !host) {
    return null
  }
  if (signal?.aborted) return null

  const parsed = await parseSpatial3dgsPayload(bytes, fileName)
  if (signal?.aborted) return null

  const gsplatData = buildPlayCanvasGsplatData(parsed)

  const canvas = document.createElement('canvas')
  canvas.id = `spatial3dgs-pc-${Math.random().toString(36).slice(2, 8)}`
  canvas.style.width = '100%'
  canvas.style.height = '100%'
  canvas.style.display = 'block'
  canvas.setAttribute('aria-label', host.getAttribute('aria-label') || '3DGS')
  canvas.setAttribute('tabindex', '0')
  host.append(canvas)

  let device = null
  try {
    device = await createGraphicsDevice(canvas, {
      deviceTypes: [DEVICETYPE_WEBGPU, DEVICETYPE_WEBGL2],
      antialias: false,
      alpha: true,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance',
    })
  } catch {
    canvas.remove()
    return null
  }

  if (!device || signal?.aborted) {
    try {
      device?.destroy()
    } catch {}
    canvas.remove()
    return null
  }

  let app = null
  let resource = null
  let observer = null
  let disposed = false

  try {
    device.maxPixelRatio = Math.min(window.devicePixelRatio || 1, 2)
    const backend = device.isWebGPU ? 'webgpu' : 'webgl2'

    app = new AppBase(canvas)
    const appOptions = new AppOptions()
    appOptions.graphicsDevice = device
    appOptions.componentSystems = [CameraComponentSystem, GSplatComponentSystem]
    appOptions.resourceHandlers = []
    appOptions.devtools = false
    app.init(appOptions)

    app.setCanvasFillMode(FILLMODE_NONE)
    app.setCanvasResolution(RESOLUTION_AUTO)
    app.autoRender = false
    app.scene.gsplat.renderer = GSPLAT_RENDERER_AUTO
    app.scene.gsplat.useTonemap = false
    app.scene.gsplat.useFog = false

    resource = new GSplatResource(device, gsplatData)

    const splatEntity = new Entity('spatial3dgs')
    splatEntity.addComponent('gsplat', { resource })
    app.root.addChild(splatEntity)

    const rig = computeCameraRig(parsed.bbox)
    const cameraEntity = new Entity('spatial3dgs-camera')
    cameraEntity.addComponent('camera', {
      clearColor: new Color(14 / 255, 16 / 255, 20 / 255, 1),
      fov: 50,
      nearClip: 0.02,
      farClip: 200,
      frustumCulling: false,
    })
    cameraEntity.setPosition(rig.homePos)
    cameraEntity.lookAt(rig.targetPoint)
    app.root.addChild(cameraEntity)

    let mode = 'parallax'
    let pointerX = 0
    let pointerY = 0
    let pointerHover = false
    let curParallaxX = 0
    let curParallaxY = 0

    let targetYaw = rig.yaw
    let targetPitch = rig.pitch
    let targetDist = rig.dist
    let curYaw = rig.yaw
    let curPitch = rig.pitch
    let curDist = rig.dist
    const targetFocus = rig.targetPoint.clone()
    const curFocus = rig.targetPoint.clone()

    let dragging = false
    let dragMode = 'orbit'
    let lastClientX = 0
    let lastClientY = 0
    let previewCaptured = false
    let renderedReadyFrame = false
    let gsplatReady = false
    const startedAt = performance.now()
    const rightVec = new Vec3()
    const upVec = new Vec3()

    const requestDraw = () => {
      if (!disposed && app && !document.hidden) {
        app.renderNextFrame = true
      }
    }

    const syncCanvasSize = () => {
      if (disposed || !app) return
      const w = Math.max(host.clientWidth, 1)
      const h = Math.max(host.clientHeight, 1)
      app.resizeCanvas(w, h)
      requestDraw()
    }

    const applyParallaxPose = (nowMs) => {
      let desiredX = pointerX
      let desiredY = pointerY
      if (!pointerHover && !prefersReducedMotion()) {
        const elapsed = (nowMs - startedAt) * 0.001
        desiredX = Math.sin(elapsed * 0.85) * 0.42
        desiredY = Math.cos(elapsed * 0.62) * 0.25
      }
      const dx = desiredX - curParallaxX
      const dy = desiredY - curParallaxY
      curParallaxX += dx * 0.12
      curParallaxY += dy * 0.12

      cameraEntity.setPosition(
        rig.homePos.x + curParallaxX * rig.parallaxSpan,
        rig.homePos.y - curParallaxY * rig.parallaxSpan * 0.72,
        rig.homePos.z,
      )
      cameraEntity.lookAt(rig.targetPoint)
      return !prefersReducedMotion() || pointerHover || Math.abs(dx) > 1e-3 || Math.abs(dy) > 1e-3
    }

    const applyOrbitPose = () => {
      const damping = prefersReducedMotion() ? 1.0 : 0.16
      const dYaw = targetYaw - curYaw
      const dPitch = targetPitch - curPitch
      const dDist = targetDist - curDist
      const dFx = targetFocus.x - curFocus.x
      const dFy = targetFocus.y - curFocus.y
      const dFz = targetFocus.z - curFocus.z

      curYaw += dYaw * damping
      curPitch += dPitch * damping
      curDist += dDist * damping
      curFocus.x += dFx * damping
      curFocus.y += dFy * damping
      curFocus.z += dFz * damping

      const cosPitch = Math.cos(curPitch)
      const cx = curFocus.x + curDist * cosPitch * Math.sin(curYaw)
      const cy = curFocus.y + curDist * Math.sin(curPitch)
      const cz = curFocus.z + curDist * cosPitch * Math.cos(curYaw)

      cameraEntity.setPosition(cx, cy, cz)
      cameraEntity.lookAt(curFocus)

      const settled =
        Math.abs(dYaw) < 1e-4 &&
        Math.abs(dPitch) < 1e-4 &&
        Math.abs(dDist) < 1e-4 &&
        Math.abs(dFx) < 1e-4 &&
        Math.abs(dFy) < 1e-4 &&
        Math.abs(dFz) < 1e-4
      return !settled || dragging
    }

    app.on('update', () => {
      if (disposed || document.hidden) return
      const keepAnimating = mode === 'parallax' ? applyParallaxPose(performance.now()) : applyOrbitPose()
      if (keepAnimating) {
        app.renderNextFrame = true
      }
    })

    app.systems.gsplat.on('frame:ready', (_cam, _layer, ready, loadingCount) => {
      if (ready && !loadingCount) {
        gsplatReady = true
        renderedReadyFrame = true
      }
    })

    app.on('frameend', () => {
      if (disposed || previewCaptured || !renderedReadyFrame || typeof onPreview !== 'function') {
        return
      }
      if (!gsplatReady) return
      previewCaptured = true
      try {
        const dataUrl = capturePreviewDataUrl(canvas, MAX_PREVIEW_EDGE)
        if (dataUrl) onPreview(dataUrl)
      } catch {}
    })

    device.on('devicelost', () => {
      onLost?.()
    })

    const onPointerDown = (event) => {
      if (mode !== 'orbit') return
      dragging = true
      dragMode = event.button === 2 || event.shiftKey ? 'pan' : 'orbit'
      lastClientX = event.clientX
      lastClientY = event.clientY
      canvas.setPointerCapture?.(event.pointerId)
      requestDraw()
    }

    const onPointerMove = (event) => {
      if (mode === 'parallax') {
        const rect = canvas.getBoundingClientRect()
        if (!rect.width || !rect.height) return
        pointerHover = true
        pointerX = Math.max(-1, Math.min(1, ((event.clientX - rect.left) / rect.width) * 2 - 1))
        pointerY = Math.max(-1, Math.min(1, ((event.clientY - rect.top) / rect.height) * 2 - 1))
        requestDraw()
        return
      }
      if (!dragging) return
      const dx = event.clientX - lastClientX
      const dy = event.clientY - lastClientY
      lastClientX = event.clientX
      lastClientY = event.clientY
      const rect = canvas.getBoundingClientRect()
      const scaleH = Math.max(rect.height, 240)
      if (dragMode === 'pan') {
        rightVec.copy(cameraEntity.right)
        upVec.copy(cameraEntity.up)
        const panSpeed = Math.max(0.2, targetDist) * 0.0018
        targetFocus.add(rightVec.mulScalar(-dx * panSpeed))
        targetFocus.add(upVec.mulScalar(dy * panSpeed))
      } else {
        targetYaw -= (dx / scaleH) * Math.PI * 1.4
        targetPitch = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, targetPitch + (dy / scaleH) * Math.PI * 1.1))
      }
      requestDraw()
    }

    const onPointerUp = (event) => {
      if (dragging) {
        dragging = false
        canvas.releasePointerCapture?.(event.pointerId)
      }
    }

    const onPointerLeave = () => {
      if (mode === 'parallax') {
        pointerHover = false
        pointerX = 0
        pointerY = 0
        requestDraw()
      }
    }

    const onWheel = (event) => {
      if (mode !== 'orbit') return
      event.preventDefault()
      const zoomFactor = Math.exp(event.deltaY * 0.0012)
      targetDist = Math.max(0.15, Math.min(30, targetDist * zoomFactor))
      requestDraw()
    }

    const onContextMenu = (event) => {
      if (mode === 'orbit') event.preventDefault()
    }

    const onVisibilityChange = () => {
      if (!document.hidden && !disposed) {
        syncCanvasSize()
      }
    }

    canvas.addEventListener('pointerdown', onPointerDown)
    canvas.addEventListener('pointermove', onPointerMove)
    canvas.addEventListener('pointerup', onPointerUp)
    canvas.addEventListener('pointercancel', onPointerUp)
    canvas.addEventListener('pointerleave', onPointerLeave)
    canvas.addEventListener('wheel', onWheel, { passive: false })
    canvas.addEventListener('contextmenu', onContextMenu)
    document.addEventListener('visibilitychange', onVisibilityChange)

    observer = typeof ResizeObserver === 'function' ? new ResizeObserver(syncCanvasSize) : null
    observer?.observe(host)

    syncCanvasSize()
    app.start()
    requestDraw()

    const setInteractionMode = (nextMode) => {
      mode = nextMode === 'orbit' ? 'orbit' : 'parallax'
      dragging = false
      if (mode === 'orbit') {
        targetFocus.copy(rig.targetPoint)
        curFocus.copy(rig.targetPoint)
        targetYaw = rig.yaw
        targetPitch = rig.pitch
        targetDist = rig.dist
        curYaw = rig.yaw
        curPitch = rig.pitch
        curDist = rig.dist
        applyOrbitPose()
      } else {
        curParallaxX = 0
        curParallaxY = 0
        cameraEntity.setPosition(rig.homePos)
        cameraEntity.lookAt(rig.targetPoint)
      }
      requestDraw()
    }

    const reset = () => {
      pointerX = 0
      pointerY = 0
      pointerHover = false
      dragging = false
      curParallaxX = 0
      curParallaxY = 0
      targetFocus.copy(rig.targetPoint)
      curFocus.copy(rig.targetPoint)
      targetYaw = rig.yaw
      targetPitch = rig.pitch
      targetDist = rig.dist
      curYaw = rig.yaw
      curPitch = rig.pitch
      curDist = rig.dist
      cameraEntity.setPosition(rig.homePos)
      cameraEntity.lookAt(rig.targetPoint)
      requestDraw()
    }

    const dispose = () => {
      if (disposed) return
      disposed = true
      signal?.removeEventListener('abort', dispose)
      observer?.disconnect()
      document.removeEventListener('visibilitychange', onVisibilityChange)
      canvas.removeEventListener('pointerdown', onPointerDown)
      canvas.removeEventListener('pointermove', onPointerMove)
      canvas.removeEventListener('pointerup', onPointerUp)
      canvas.removeEventListener('pointercancel', onPointerUp)
      canvas.removeEventListener('pointerleave', onPointerLeave)
      canvas.removeEventListener('wheel', onWheel)
      canvas.removeEventListener('contextmenu', onContextMenu)
      canvas.remove()
      try {
        resource?.destroy()
      } catch {}
      resource = null
      try {
        app?.destroy()
      } catch {}
      app = null
    }

    signal?.addEventListener('abort', dispose, { once: true })

    return {
      backend,
      setInteractionMode,
      reset,
      getStats: () => ({ splats: parsed.count, backend }),
      dispose,
    }
  } catch {
    observer?.disconnect()
    canvas.remove()
    try {
      resource?.destroy()
    } catch {}
    try {
      if (app) app.destroy()
      else device?.destroy()
    } catch {}
    return null
  }
}

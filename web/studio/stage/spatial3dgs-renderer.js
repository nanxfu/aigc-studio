import { mountSpatial3dgsWebGPU } from './spatial3dgsWebGPU.js'

let activeDispose = null

function prefersReducedMotion() {
  return Boolean(
    typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches,
  )
}

function capturePreviewDataUrl(sourceCanvas, maxEdge = 320) {
  if (!sourceCanvas || !sourceCanvas.width || !sourceCanvas.height) return ''
  const size = Math.max(64, Math.round(Number(maxEdge) || 320))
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

async function mountSpatial3dgsWebGLFallback(
  host,
  bytes,
  { fileName = 'scene.spz', signal, onLost, onPreview } = {},
) {
  const [THREE, { OrbitControls }, { SparkRenderer, SplatMesh }] = await Promise.all([
    import('three'),
    import('three/addons/controls/OrbitControls.js'),
    import('@sparkjsdev/spark'),
  ])
  if (signal?.aborted) return null

  const renderer = new THREE.WebGLRenderer({
    antialias: false,
    alpha: true,
    preserveDrawingBuffer: false,
  })
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
  renderer.outputColorSpace = THREE.SRGBColorSpace

  const scene = new THREE.Scene()
  const spark = new SparkRenderer({
    renderer,
    maxStdDev: Math.sqrt(6),
  })
  scene.add(spark)

  const fileBytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  const splats = new SplatMesh({ fileBytes, fileName })
  scene.add(splats)

  try {
    await splats.initialized
  } catch (error) {
    splats.dispose?.()
    spark.dispose?.()
    renderer.dispose()
    throw error
  }

  if (signal?.aborted) {
    splats.dispose?.()
    spark.dispose?.()
    renderer.dispose()
    return null
  }

  const box = splats.getBoundingBox(true)
  const boxCenter = box.getCenter(new THREE.Vector3())
  const boxSize = box.getSize(new THREE.Vector3())
  const focusZ = boxCenter.z < -0.15 ? boxCenter.z : -Math.max(1.5, Math.min(8.0, boxSize.length() * 0.6 || 2.2))
  const targetPoint = new THREE.Vector3(
    Number.isFinite(boxCenter.x) ? boxCenter.x : 0,
    Number.isFinite(boxCenter.y) ? boxCenter.y : 0,
    Number.isFinite(focusZ) ? focusZ : -2.2,
  )
  const homePosition = new THREE.Vector3(0, 0, 0)
  const parallaxSpan = Math.max(0.08, Math.min(0.45, Math.abs(targetPoint.z) * 0.14))

  const camera = new THREE.PerspectiveCamera(50, 1, 0.02, 200)
  camera.position.copy(homePosition)
  camera.lookAt(targetPoint)

  renderer.domElement.setAttribute('aria-label', host.getAttribute('aria-label') || '3DGS')
  renderer.domElement.setAttribute('tabindex', '0')
  host.append(renderer.domElement)

  const controls = new OrbitControls(camera, renderer.domElement)
  controls.enableDamping = !prefersReducedMotion()
  controls.dampingFactor = 0.09
  controls.target.copy(targetPoint)
  controls.enabled = false
  controls.minDistance = 0.15
  controls.maxDistance = 30
  controls.update()

  let disposed = false
  let rafId = 0
  let mode = 'parallax'
  let pointerX = 0
  let pointerY = 0
  let pointerHover = false
  let curX = 0
  let curY = 0
  const startedAt = performance.now()
  let previewCaptured = false

  const renderFrame = () => {
    if (!disposed && !document.hidden) renderer.render(scene, camera)
  }

  const step = (now) => {
    rafId = 0
    if (disposed || document.hidden) return
    if (mode === 'parallax') {
      let targetX = pointerX
      let targetY = pointerY
      if (!pointerHover && !prefersReducedMotion()) {
        const elapsed = (now - startedAt) * 0.001
        targetX = Math.sin(elapsed * 0.85) * 0.42
        targetY = Math.cos(elapsed * 0.62) * 0.25
      }
      curX += (targetX - curX) * 0.12
      curY += (targetY - curY) * 0.12
      camera.position.set(
        homePosition.x + curX * parallaxSpan,
        homePosition.y - curY * parallaxSpan * 0.72,
        homePosition.z,
      )
      camera.lookAt(targetPoint)
      renderFrame()
      if (!prefersReducedMotion() || pointerHover || Math.abs(targetX - curX) > 1e-3) {
        rafId = window.requestAnimationFrame(step)
      }
    } else {
      const moved = controls.update()
      renderFrame()
      if (moved) {
        rafId = window.requestAnimationFrame(step)
      }
    }
  }

  const wake = () => {
    if (!disposed && !document.hidden && !rafId) {
      rafId = window.requestAnimationFrame(step)
    }
  }

  const resize = () => {
    if (disposed) return
    const width = Math.max(host.clientWidth, 1)
    const height = Math.max(host.clientHeight, 1)
    renderer.setSize(width, height, false)
    camera.aspect = width / height
    camera.updateProjectionMatrix()
    renderFrame()
    if (!previewCaptured && typeof onPreview === 'function') {
      previewCaptured = true
      try {
        const dataUrl = capturePreviewDataUrl(renderer.domElement, 320)
        if (dataUrl) onPreview(dataUrl)
      } catch {}
    }
  }

  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : null
  observer?.observe(host)

  const onPointerMove = (event) => {
    if (mode !== 'parallax') return
    const rect = renderer.domElement.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    pointerHover = true
    pointerX = Math.max(-1, Math.min(1, ((event.clientX - rect.left) / rect.width) * 2 - 1))
    pointerY = Math.max(-1, Math.min(1, ((event.clientY - rect.top) / rect.height) * 2 - 1))
    wake()
  }
  const onPointerLeave = () => {
    pointerHover = false
    pointerX = 0
    pointerY = 0
    wake()
  }
  renderer.domElement.addEventListener('pointermove', onPointerMove)
  renderer.domElement.addEventListener('pointerleave', onPointerLeave)

  const onControlsChange = () => {
    if (mode === 'orbit') wake()
  }
  controls.addEventListener('change', onControlsChange)

  const visibility = () => {
    if (!document.hidden) {
      resize()
      wake()
    } else if (rafId) {
      window.cancelAnimationFrame(rafId)
      rafId = 0
    }
  }
  document.addEventListener('visibilitychange', visibility)

  const lost = (event) => {
    event.preventDefault()
    onLost?.()
  }
  renderer.domElement.addEventListener('webglcontextlost', lost)

  resize()
  wake()

  const numSplats = splats.splats?.getNumSplats?.() ?? 0

  const setInteractionMode = (nextMode) => {
    mode = nextMode === 'orbit' ? 'orbit' : 'parallax'
    controls.enabled = mode === 'orbit'
    if (mode === 'orbit') {
      controls.target.copy(targetPoint)
      controls.update()
    } else {
      curX = 0
      curY = 0
      camera.position.copy(homePosition)
      camera.lookAt(targetPoint)
    }
    renderFrame()
    wake()
  }

  const reset = () => {
    pointerX = 0
    pointerY = 0
    curX = 0
    curY = 0
    camera.position.copy(homePosition)
    controls.target.copy(targetPoint)
    controls.update()
    renderFrame()
    wake()
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    if (activeDispose === dispose) activeDispose = null
    if (rafId) window.cancelAnimationFrame(rafId)
    observer?.disconnect()
    document.removeEventListener('visibilitychange', visibility)
    renderer.domElement.removeEventListener('pointermove', onPointerMove)
    renderer.domElement.removeEventListener('pointerleave', onPointerLeave)
    renderer.domElement.removeEventListener('webglcontextlost', lost)
    controls.removeEventListener('change', onControlsChange)
    controls.dispose()
    splats.dispose?.()
    spark.dispose?.()
    renderer.domElement.remove()
    renderer.dispose()
  }

  signal?.addEventListener('abort', dispose, { once: true })

  return {
    backend: 'webgl2',
    setInteractionMode,
    reset,
    getStats: () => ({ splats: numSplats, backend: 'webgl2' }),
    dispose,
  }
}

/**
 * 挂载单图 3DGS（`.spz` / `.ply`）实时渲染器：
 *  1. 主推原生 WebGPU Compute + GPU Radix Sort + DrawIndirect 管线；
 *  2. 仅当 WebGPU 不可用或适配器失败时，自动降级到 `@sparkjsdev/spark` (WebGL2)。
 */
export async function mountSpatial3dgs(host, bytes, options = {}) {
  activeDispose?.()
  activeDispose = null

  const webgpuInstance = await mountSpatial3dgsWebGPU(host, bytes, options).catch(() => null)
  if (webgpuInstance) {
    activeDispose = webgpuInstance.dispose
    return webgpuInstance
  }
  const fallbackInstance = await mountSpatial3dgsWebGLFallback(host, bytes, options)
  if (fallbackInstance) {
    activeDispose = fallbackInstance.dispose
  }
  return fallbackInstance
}

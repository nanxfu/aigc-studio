import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'

let activeDispose = null

const VIEW_PRESETS = {
  iso: [2.75, 1.75, 3.6],
  front: [0, 0.25, 4.4],
  side: [4.4, 0.25, 0],
  back: [0, 0.25, -4.4],
  top: [0.001, 4.5, 0.001],
}

function isDarkTheme() {
  if (typeof document === 'undefined') return false
  const explicit = document.documentElement?.getAttribute('data-theme')
  if (explicit === 'dark') return true
  if (explicit === 'light') return false
  return Boolean(window.matchMedia?.('(prefers-color-scheme: dark)')?.matches)
}

function prefersReducedMotion() {
  return Boolean(typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches)
}

/** 构造一张柔和的径向接触阴影贴图，让模型自然落在光桌转盘上，不漂浮。 */
function createContactShadowTexture() {
  const size = 128
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')
  if (ctx) {
    const grad = ctx.createRadialGradient(size / 2, size / 2, size * 0.05, size / 2, size / 2, size * 0.48)
    grad.addColorStop(0, 'rgba(16, 16, 20, 0.44)')
    grad.addColorStop(0.55, 'rgba(16, 16, 20, 0.16)')
    grad.addColorStop(1, 'rgba(16, 16, 20, 0)')
    ctx.fillStyle = grad
    ctx.fillRect(0, 0, size, size)
  }
  const tex = new THREE.CanvasTexture(canvas)
  tex.needsUpdate = true
  return tex
}

/** 极简灰阶转盘基准圈与十字刻度：提供空间尺度感而不喧宾夺主。 */
function createTurntableFloor(floorY, radius) {
  const group = new THREE.Group()
  group.position.y = floorY

  const shadowTex = createContactShadowTexture()
  const shadowGeo = new THREE.PlaneGeometry(radius * 2.5, radius * 2.5)
  const shadowMat = new THREE.MeshBasicMaterial({
    map: shadowTex,
    transparent: true,
    opacity: 0.72,
    depthWrite: false,
  })
  const shadowMesh = new THREE.Mesh(shadowGeo, shadowMat)
  shadowMesh.rotation.x = -Math.PI / 2
  shadowMesh.position.y = -0.002
  group.add(shadowMesh)

  const ringMaterial = new THREE.LineBasicMaterial({
    color: 0x141416,
    transparent: true,
    opacity: 0.14,
  })
  const ringGeos = []
  for (const r of [radius * 0.78, radius * 1.18]) {
    const pts = []
    const segments = 72
    for (let i = 0; i < segments; i += 1) {
      const a = (i / segments) * Math.PI * 2
      pts.push(new THREE.Vector3(Math.cos(a) * r, 0, Math.sin(a) * r))
    }
    const geo = new THREE.BufferGeometry().setFromPoints(pts)
    ringGeos.push(geo)
    group.add(new THREE.LineLoop(geo, ringMaterial))
  }

  // 四个主方向短刻度（前 / 后 / 左 / 右）
  const inner = radius * 1.12
  const outer = radius * 1.28
  const tickPts = [
    new THREE.Vector3(0, 0, inner), new THREE.Vector3(0, 0, outer),
    new THREE.Vector3(0, 0, -inner), new THREE.Vector3(0, 0, -outer),
    new THREE.Vector3(inner, 0, 0), new THREE.Vector3(outer, 0, 0),
    new THREE.Vector3(-inner, 0, 0), new THREE.Vector3(-outer, 0, 0),
  ]
  const tickGeo = new THREE.BufferGeometry().setFromPoints(tickPts)
  ringGeos.push(tickGeo)
  group.add(new THREE.LineSegments(tickGeo, ringMaterial))

  const applyTheme = (dark) => {
    ringMaterial.color.setHex(dark ? 0xe8e8ee : 0x141416)
    ringMaterial.opacity = dark ? 0.16 : 0.13
    shadowMat.opacity = dark ? 0.55 : 0.72
  }
  applyTheme(isDarkTheme())

  const dispose = () => {
    shadowGeo.dispose()
    shadowMat.dispose()
    shadowTex.dispose()
    ringMaterial.dispose()
    for (const geo of ringGeos) geo.dispose()
  }

  return { group, applyTheme, dispose }
}

/** 统计 GLTF 场景的实际三角面与材质数，作为历史元数据缺失时的回退读数。 */
function inspectMeshStats(root) {
  let triangles = 0
  let meshes = 0
  const materials = new Set()
  root.traverse((node) => {
    if (!node.isMesh) return
    meshes += 1
    const geom = node.geometry
    if (geom) {
      if (geom.index) triangles += Math.floor(geom.index.count / 3)
      else if (geom.attributes?.position) triangles += Math.floor(geom.attributes.position.count / 3)
    }
    const mats = Array.isArray(node.material) ? node.material : [node.material]
    for (const mat of mats) if (mat) materials.add(mat)
  })
  return { triangles, materials: materials.size, meshes }
}

/** Exactly one interactive WebGL renderer. Lists consume only its saved PNG. */
export async function mountMesh3d(host, bytes, { signal, onLost, onPreview }) {
  activeDispose?.()
  const manager = new THREE.LoadingManager()
  manager.setURLModifier((url) => {
    if (!url.startsWith('blob:') && !url.startsWith('data:')) throw new Error('GLB must embed all resources')
    return url
  })
  const gltf = await new GLTFLoader(manager).parseAsync(bytes, '')
  const root = gltf.scene
  const original = new Map()
  const wireClayMat = new THREE.MeshStandardMaterial({
    color: 0xd8d9de,
    roughness: 0.78,
    metalness: 0.05,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
  })
  const wireOverlayMat = new THREE.MeshBasicMaterial({
    color: 0x1e1e24,
    wireframe: true,
    transparent: true,
    opacity: 0.34,
  })
  const wireOverlays = []
  const normal = new THREE.MeshNormalMaterial()
  const channelCache = new Map()
  const channels = { albedo: false, roughness: false, metallic: false }
  const stats = inspectMeshStats(root)

  const meshes = []
  root.traverse((node) => {
    if (!node.isMesh) return
    meshes.push(node)
  })
  for (const node of meshes) {
    original.set(node, node.material)
    const mats = Array.isArray(node.material) ? node.material : [node.material]
    for (const mat of mats) {
      if (!mat) continue
      if (mat.map) channels.albedo = true
      if (mat.roughnessMap) channels.roughness = true
      if (mat.metalnessMap) channels.metallic = true
    }
    // 线框模式下叠加在哑光白模之上的拓扑线层，避免前后线框穿插成一团。
    const overlay = new THREE.Mesh(node.geometry, wireOverlayMat)
    overlay.visible = false
    overlay.renderOrder = 1
    node.add(overlay)
    wireOverlays.push(overlay)
  }

  const makeChannelMaterial = (source, mode) => {
    const key = `${source.uuid}:${mode}`
    if (channelCache.has(key)) return channelCache.get(key)
    let derived
    if (mode === 'albedo') {
      derived = new THREE.MeshBasicMaterial({
        map: source.map || null,
        color: source.color ? source.color.clone() : new THREE.Color(0xffffff),
      })
    } else if (mode === 'roughness' || mode === 'metallic') {
      const map = mode === 'roughness' ? source.roughnessMap : source.metalnessMap
      const factor = mode === 'roughness'
        ? (typeof source.roughness === 'number' ? source.roughness : 1)
        : (typeof source.metalness === 'number' ? source.metalness : 0)
      if (map) {
        // glTF 2.0 规范：roughness 存在 G 通道，metallic 存在 B 通道
        const swizzle = mode === 'roughness' ? 'g' : 'b'
        derived = new THREE.ShaderMaterial({
          uniforms: { uMap: { value: map }, uFactor: { value: factor } },
          vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
          fragmentShader: `uniform sampler2D uMap; uniform float uFactor; varying vec2 vUv; void main(){ float v = texture2D(uMap, vUv).${swizzle} * uFactor; gl_FragColor = vec4(vec3(v), 1.0); }`,
        })
      } else {
        const gray = Math.max(0, Math.min(1, factor))
        derived = new THREE.MeshBasicMaterial({ color: new THREE.Color(gray, gray, gray) })
      }
    } else {
      return source
    }
    channelCache.set(key, derived)
    return derived
  }

  let floor = null
  let envRT = null

  const releaseRoot = () => {
    const textures = new Set()
    const materials = new Set([...original.values()].flat())
    for (const material of materials) {
      for (const value of Object.values(material)) if (value?.isTexture) textures.add(value)
      material.dispose()
    }
    for (const material of channelCache.values()) material.dispose()
    channelCache.clear()
    textures.forEach((texture) => { texture.source?.data?.close?.(); texture.dispose() })
    for (const overlay of wireOverlays) overlay.parent?.remove(overlay)
    root.traverse((node) => node.geometry?.dispose())
    wireClayMat.dispose()
    wireOverlayMat.dispose()
    normal.dispose()
    floor?.dispose()
    envRT?.dispose()
  }

  if (signal.aborted) { releaseRoot(); return null }

  const scene = new THREE.Scene()
  const box = new THREE.Box3().setFromObject(root)
  const size = box.getSize(new THREE.Vector3())
  const center = box.getCenter(new THREE.Vector3())
  const maxDim = Math.max(size.x, size.y, size.z, 0.001)
  const scale = 2.05 / maxDim
  root.position.sub(center)
  root.scale.setScalar(scale)
  root.position.multiplyScalar(scale)
  scene.add(root)

  const floorY = -(size.y * scale) * 0.5 - 0.01
  const footprintRadius = Math.max(0.65, Math.hypot(size.x * scale, size.z * scale) * 0.52)
  floor = createTurntableFloor(floorY, footprintRadius)
  floor.group.visible = false
  scene.add(floor.group)

  // 三点影棚布光：主光塑形 + 轮廓光勾边 + 半球补光
  scene.add(new THREE.HemisphereLight(0xfafafc, 0x5c5c66, 0.9))
  const keyLight = new THREE.DirectionalLight(0xffffff, 2.2)
  keyLight.position.set(3.4, 4.8, 4.2)
  scene.add(keyLight)
  const rimLight = new THREE.DirectionalLight(0xeef2ff, 1.1)
  rimLight.position.set(-4.2, 2.6, -3.6)
  scene.add(rimLight)

  const camera = new THREE.PerspectiveCamera(34, 1, 0.01, 100)
  camera.position.set(...VIEW_PRESETS.iso)

  let renderer
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true })
  } catch (error) {
    releaseRoot()
    throw error
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
  renderer.outputColorSpace = THREE.SRGBColorSpace
  renderer.toneMapping = THREE.ACESFilmicToneMapping
  renderer.toneMappingExposure = 1.04

  // 棚拍 IBL 环境贴图：让 PBR 金属与高光材质呈现真实反射，不再发黑。
  try {
    const pmrem = new THREE.PMREMGenerator(renderer)
    envRT = pmrem.fromScene(new RoomEnvironment(), 0.04)
    scene.environment = envRT.texture
    pmrem.dispose()
  } catch {}

  renderer.domElement.setAttribute('aria-label', host.getAttribute('aria-label') || '3D')
  renderer.domElement.setAttribute('tabindex', '0')
  host.append(renderer.domElement)

  const controls = new OrbitControls(camera, renderer.domElement)
  controls.enableDamping = !prefersReducedMotion()
  controls.dampingFactor = 0.08
  controls.autoRotate = false
  controls.autoRotateSpeed = 1.35
  controls.minDistance = 1.4
  controls.maxDistance = 11

  let disposed = false
  let rafId = 0
  let interacting = false
  let viewTween = null
  const prevPos = new THREE.Vector3()
  const prevTarget = new THREE.Vector3()

  const render = () => {
    if (!disposed && !document.hidden) renderer.render(scene, camera)
  }

  const step = () => {
    rafId = 0
    if (disposed || document.hidden) return
    if (viewTween) {
      const now = performance.now()
      const t = Math.min(1, (now - viewTween.start) / viewTween.duration)
      const eased = 1 - Math.pow(1 - t, 3)
      camera.position.lerpVectors(viewTween.fromPos, viewTween.toPos, eased)
      controls.target.lerpVectors(viewTween.fromTarget, viewTween.toTarget, eased)
      if (t >= 1) viewTween = null
    }
    prevPos.copy(camera.position)
    prevTarget.copy(controls.target)
    controls.update()
    render()
    const moved = prevPos.distanceToSquared(camera.position) > 1e-8
      || prevTarget.distanceToSquared(controls.target) > 1e-8
    if (interacting || controls.autoRotate || viewTween || moved) {
      rafId = window.requestAnimationFrame(step)
    }
  }

  const wake = () => {
    if (disposed || document.hidden) return
    if (!rafId) rafId = window.requestAnimationFrame(step)
  }

  const resize = () => {
    const width = Math.max(1, host.clientWidth)
    const height = Math.max(1, host.clientHeight)
    camera.aspect = width / height
    camera.updateProjectionMatrix()
    renderer.setSize(width, height)
    render()
  }

  const onControlStart = () => {
    interacting = true
    viewTween = null
    wake()
  }
  const onControlEnd = () => {
    interacting = false
    wake()
  }
  controls.addEventListener('start', onControlStart)
  controls.addEventListener('end', onControlEnd)
  controls.addEventListener('change', wake)

  const observer = new ResizeObserver(resize)
  observer.observe(host)

  const themeObserver = typeof MutationObserver === 'function'
    ? new MutationObserver(() => {
        floor?.applyTheme(isDarkTheme())
        render()
      })
    : null
  if (themeObserver && document.documentElement) {
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  }

  const visibility = () => {
    if (!document.hidden) {
      resize()
      if (controls.autoRotate) wake()
    } else if (rafId) {
      window.cancelAnimationFrame(rafId)
      rafId = 0
    }
  }
  document.addEventListener('visibilitychange', visibility)

  const lost = (event) => { event.preventDefault(); onLost() }
  renderer.domElement.addEventListener('webglcontextlost', lost)

  const setView = (presetName = 'iso') => {
    const coords = VIEW_PRESETS[presetName] || VIEW_PRESETS.iso
    const targetPos = new THREE.Vector3(...coords)
    const targetCenter = new THREE.Vector3(0, 0, 0)
    if (prefersReducedMotion()) {
      viewTween = null
      camera.position.copy(targetPos)
      controls.target.copy(targetCenter)
      controls.update()
      render()
      return
    }
    viewTween = {
      start: performance.now(),
      duration: 240,
      fromPos: camera.position.clone(),
      toPos: targetPos,
      fromTarget: controls.target.clone(),
      toTarget: targetCenter,
    }
    wake()
  }

  const keyboard = (event) => {
    if (event.key === 'r' || event.key === 'R') {
      event.preventDefault()
      setView('iso')
      return
    }
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', '+', '-', '='].includes(event.key)) return
    event.preventDefault()
    viewTween = null
    const spherical = new THREE.Spherical().setFromVector3(camera.position.clone().sub(controls.target))
    if (event.key === 'ArrowLeft') spherical.theta -= 0.12
    if (event.key === 'ArrowRight') spherical.theta += 0.12
    if (event.key === 'ArrowUp') spherical.phi -= 0.12
    if (event.key === 'ArrowDown') spherical.phi += 0.12
    if (['+', '='].includes(event.key)) spherical.radius = Math.max(1.4, spherical.radius * 0.9)
    if (event.key === '-') spherical.radius = Math.min(11, spherical.radius * 1.1)
    spherical.makeSafe()
    camera.position.setFromSpherical(spherical).add(controls.target)
    controls.update()
    render()
  }
  renderer.domElement.addEventListener('keydown', keyboard)

  function dispose() {
    if (disposed) return
    disposed = true
    if (rafId) {
      window.cancelAnimationFrame(rafId)
      rafId = 0
    }
    observer.disconnect()
    themeObserver?.disconnect()
    controls.removeEventListener('start', onControlStart)
    controls.removeEventListener('end', onControlEnd)
    controls.removeEventListener('change', wake)
    controls.dispose()
    signal.removeEventListener('abort', dispose)
    document.removeEventListener('visibilitychange', visibility)
    renderer.domElement.removeEventListener('webglcontextlost', lost)
    renderer.domElement.removeEventListener('keydown', keyboard)
    renderer.dispose()
    renderer.forceContextLoss()
    renderer.domElement.remove()
    releaseRoot()
    if (activeDispose === dispose) activeDispose = null
  }

  activeDispose?.()
  activeDispose = dispose
  signal.addEventListener('abort', dispose, { once: true })

  try {
    // 缩略图截取阶段隐藏转盘基准圈，保证列表缩略图干净纯粹。
    renderer.setPixelRatio(1)
    renderer.setSize(320, 320)
    renderer.render(scene, camera)
    onPreview?.(renderer.domElement.toDataURL('image/png'))
    floor.group.visible = true
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    resize()
  } catch (error) {
    dispose()
    throw error
  }

  return {
    dispose,
    channels,
    stats,
    material(mode) {
      const showWire = mode === 'wire'
      for (const overlay of wireOverlays) overlay.visible = showWire
      original.forEach((material, node) => {
        if (mode === 'wire') { node.material = wireClayMat; return }
        if (mode === 'normal') { node.material = normal; return }
        if (mode === 'albedo' || mode === 'roughness' || mode === 'metallic') {
          node.material = Array.isArray(material)
            ? material.map((item) => makeChannelMaterial(item, mode))
            : makeChannelMaterial(material, mode)
          return
        }
        node.material = material
      })
      render()
    },
    setView,
    setAutoRotate(enabled) {
      controls.autoRotate = Boolean(enabled) && !prefersReducedMotion()
      if (controls.autoRotate) wake()
    },
    setGrid(visible) {
      if (floor) floor.group.visible = Boolean(visible)
      render()
    },
    reset() {
      setView('iso')
    },
  }
}

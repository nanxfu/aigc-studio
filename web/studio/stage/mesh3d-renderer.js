import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'

let activeDispose = null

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
  const wire = new THREE.MeshStandardMaterial({ color: 0xb8bac2, wireframe: true })
  const normal = new THREE.MeshNormalMaterial()
  root.traverse((node) => { if (node.isMesh) original.set(node, node.material) })
  const releaseRoot = () => {
    const textures = new Set()
    const materials = new Set([...original.values()].flat())
    for (const material of materials) {
      for (const value of Object.values(material)) if (value?.isTexture) textures.add(value)
      material.dispose()
    }
    textures.forEach((texture) => { texture.source?.data?.close?.(); texture.dispose() })
    root.traverse((node) => node.geometry?.dispose())
    wire.dispose(); normal.dispose()
  }
  if (signal.aborted) { releaseRoot(); return null }
  const scene = new THREE.Scene()
  const box = new THREE.Box3().setFromObject(root)
  const size = box.getSize(new THREE.Vector3())
  const center = box.getCenter(new THREE.Vector3())
  const scale = 2 / Math.max(size.x, size.y, size.z, 0.001)
  root.position.sub(center); root.scale.setScalar(scale); root.position.multiplyScalar(scale)
  scene.add(root)
  scene.add(new THREE.HemisphereLight(0xffffff, 0x6b6b77, 2.5))
  const light = new THREE.DirectionalLight(0xffffff, 3)
  light.position.set(3, 4, 5); scene.add(light)
  const camera = new THREE.PerspectiveCamera(35, 1, 0.01, 100)
  camera.position.set(3, 2, 4)
  let renderer
  try { renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true }) }
  catch (error) { releaseRoot(); throw error }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
  renderer.outputColorSpace = THREE.SRGBColorSpace
  renderer.domElement.setAttribute('aria-label', host.getAttribute('aria-label') || '3D')
  renderer.domElement.setAttribute('tabindex', '0')
  host.append(renderer.domElement)
  const controls = new OrbitControls(camera, renderer.domElement)
  controls.enableDamping = false
  controls.minDistance = 1.5; controls.maxDistance = 12
  let disposed = false
  const render = () => { if (!disposed && !document.hidden) renderer.render(scene, camera) }
  const resize = () => {
    const width = Math.max(1, host.clientWidth), height = Math.max(1, host.clientHeight)
    camera.aspect = width / height; camera.updateProjectionMatrix()
    renderer.setSize(width, height); render()
  }
  controls.addEventListener('change', render)
  const observer = new ResizeObserver(resize); observer.observe(host)
  const visibility = () => { if (!document.hidden) resize() }
  document.addEventListener('visibilitychange', visibility)
  const lost = (event) => { event.preventDefault(); onLost() }
  renderer.domElement.addEventListener('webglcontextlost', lost)
  const keyboard = (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', '+', '-', '='].includes(event.key)) return
    event.preventDefault()
    const spherical = new THREE.Spherical().setFromVector3(camera.position.clone().sub(controls.target))
    if (event.key === 'ArrowLeft') spherical.theta -= 0.12
    if (event.key === 'ArrowRight') spherical.theta += 0.12
    if (event.key === 'ArrowUp') spherical.phi -= 0.12
    if (event.key === 'ArrowDown') spherical.phi += 0.12
    if (['+', '='].includes(event.key)) spherical.radius = Math.max(1.5, spherical.radius * 0.9)
    if (event.key === '-') spherical.radius = Math.min(12, spherical.radius * 1.1)
    spherical.makeSafe(); camera.position.setFromSpherical(spherical).add(controls.target)
    controls.update(); render()
  }
  renderer.domElement.addEventListener('keydown', keyboard)
  function dispose() {
    if (disposed) return
    disposed = true; observer.disconnect(); controls.dispose()
    signal.removeEventListener('abort', dispose)
    document.removeEventListener('visibilitychange', visibility)
    renderer.domElement.removeEventListener('webglcontextlost', lost)
    renderer.domElement.removeEventListener('keydown', keyboard)
    renderer.dispose(); renderer.forceContextLoss(); renderer.domElement.remove(); releaseRoot()
    if (activeDispose === dispose) activeDispose = null
  }
  activeDispose?.()
  activeDispose = dispose
  signal.addEventListener('abort', dispose, { once: true })
  try {
    renderer.setPixelRatio(1); renderer.setSize(320, 320); renderer.render(scene, camera)
    onPreview?.(renderer.domElement.toDataURL('image/png'))
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2)); resize()
  } catch (error) { dispose(); throw error }
  return {
    dispose,
    material(mode) { original.forEach((material, node) => { node.material = mode === 'wire' ? wire : mode === 'normal' ? normal : material }); render() },
    reset() { camera.position.set(3, 2, 4); controls.target.set(0, 0, 0); controls.update(); render() },
  }
}

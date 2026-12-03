/**
 * WebGPU 公共上下文工具。
 *
 * 工坊的景深/空间滤镜与物理打光各自持有独立 Device 与管线，但设备申请、
 * 纹理上传、资源销毁与「dispose 后重新进入工具」的 generation 竞态处理
 * 完全一致。这里收敛这套生命周期，避免两份实现继续漂移。
 */

/** `#rgb` / `#rrggbb` → 0..1 的线性 RGB 三元组；非法输入回退白色。 */
export function colorTuple(hex) {
  const text = typeof hex === 'string' ? hex.trim().replace(/^#/, '') : ''
  const full = text.length === 3 ? text.split('').map((ch) => ch + ch).join('') : text
  if (!/^[0-9a-f]{6}$/i.test(full)) return [1, 1, 1]
  return [
    Number.parseInt(full.slice(0, 2), 16) / 255,
    Number.parseInt(full.slice(2, 4), 16) / 255,
    Number.parseInt(full.slice(4, 6), 16) / 255,
  ]
}

/** 将 RGBA 像素上传到已有 `rgba8unorm` 纹理。 */
export function writeRgbaTexture(device, texture, pixels, width, height) {
  const raw = pixels.data instanceof Uint8Array
    ? pixels.data
    : new Uint8Array(pixels.data.buffer, pixels.data.byteOffset, pixels.data.byteLength)
  device.queue.writeTexture(
    { texture },
    raw,
    { bytesPerRow: width * 4 },
    [width, height, 1],
  )
}

function destroyState(state) {
  if (!state) return
  state.disposed = true
  if (state.textures) {
    Object.values(state.textures).forEach((tex) => {
      try { tex?.destroy?.() } catch {}
    })
  }
  state.textures = null
  state.bindGroups = null
  for (const buffer of state.buffers || []) {
    try { buffer?.destroy?.() } catch {}
  }
  state.buffers = []
  try { state.ctx?.unconfigure?.() } catch {}
  try { state.device?.destroy?.() } catch {}
  state.device = null
}

/**
 * 为一个渲染域创建独立的 WebGPU 单例上下文。
 *
 * @param {(base: {device: GPUDevice, format: GPUTextureFormat, canvas: HTMLCanvasElement, ctx: GPUCanvasContext}) => object} createState
 *   构建管线与专属状态；返回对象会与 base 合并，可提供 `buffers` 数组统一销毁。
 */
export function createWebGpuContext({ createState }) {
  let statePromise = null
  let state = null
  let generation = 0
  let failed = false

  function reset(target) {
    if (target && state !== target) return
    const current = target || state
    generation += 1
    state = null
    statePromise = null
    destroyState(current)
  }

  async function dispose() {
    const pending = statePromise
    const current = state
    generation += 1
    state = null
    statePromise = null
    if (current) destroyState(current)
    if (pending) {
      try {
        const initialized = await pending
        if (initialized && initialized !== current) destroyState(initialized)
      } catch {}
    }
  }

  async function ensure() {
    if (failed || typeof navigator === 'undefined' || !navigator.gpu || typeof document === 'undefined') {
      return null
    }
    if (!statePromise) {
      const expected = generation
      statePromise = (async () => {
        try {
          const adapter = await navigator.gpu.requestAdapter()
          if (!adapter) return null
          const device = await adapter.requestDevice()
          if (!device) return null
          const format = navigator.gpu.getPreferredCanvasFormat()
          const canvas = document.createElement('canvas')
          const ctx = canvas.getContext('webgpu')
          if (!ctx) return null
          const base = { device, format, canvas, ctx }
          const created = await createState(base)
          if (!created) return null
          const next = {
            ...base,
            width: 0,
            height: 0,
            textures: null,
            bindGroups: null,
            buffers: [],
            ...created,
          }
          device.lost?.then(() => reset(next)).catch(() => {})
          if (expected !== generation) {
            destroyState(next)
            return null
          }
          state = next
          return next
        } catch {
          if (expected === generation) failed = true
          return null
        }
      })()
    }
    return statePromise
  }

  return { ensure, reset, dispose }
}

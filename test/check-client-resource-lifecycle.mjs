#!/usr/bin/env node
/**
 * 端侧推理 / 空间 GPU 资源生命周期离线回归（P1-1）。
 *
 * 覆盖：
 *  - Worker Session LRU（容量 2、驱逐 await release、访问刷新顺序）；
 *  - 每次推理 finally 释放输入 / 输出张量，失败路径同样释放；
 *  - cancel 后不再回传成功，dispose 释放全部缓存 Session；
 *  - 主线程 runViaWorker abort 发送 cancel 并确定性 reject，忽略迟到成功；
 *  - ensureHostLocalModel 超时与调用方 AbortSignal；
 *  - WebGPU / WebGL dispose 销毁纹理、缓冲、Device / 上下文（全部使用 fake，不要求真 GPU）；
 *  - depthFxWebGL 上下文丢失重试上限。
 */

import assert from 'node:assert/strict'

import { createCheckRunner } from './helpers/check.mjs'
import { runLocalModelCandidates, ensureHostLocalModel } from '../web/logic/localInference.js'
import { disposeDepthFxWebGPU, renderDepthFxWebGPU } from '../web/logic/depthFxWebGPU.js'
import { disposePhysicalRelightWebGPU, renderPhysicalRelightWebGPU } from '../web/logic/relightWebGPU.js'
import { disposeDepthFxWebGL, renderDepthFxWebGL } from '../web/logic/depthFxWebGL.js'
import { disposePhysicalRelightWebGL, renderPhysicalRelightWebGL } from '../web/logic/relightWebGL.js'

const { check, summary } = createCheckRunner()

function image(width, height, value = [120, 130, 140, 255]) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < data.length; i += 4) {
    data[i] = value[0]
    data[i + 1] = value[1]
    data[i + 2] = value[2]
    data[i + 3] = value[3]
  }
  return { width, height, data }
}

function depth(width, height) {
  return { width, height, data: new Float32Array(width * height).fill(0.4) }
}

async function waitFor(predicate, message, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = predicate()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  throw new Error(message)
}

const FAKE_ORT_SOURCE = `
export const env = { wasm: {} }

export class Tensor {
  constructor(type, data, dims) {
    this.type = type
    this.data = data
    this.dims = dims
    this.disposed = false
  }

  dispose() {
    this.disposed = true
    globalThis.__inferenceStats.inputTensorDisposals += 1
  }
}

export const InferenceSession = {
  async create(bytes) {
    const key = String.fromCharCode(bytes[0] || 65)
    globalThis.__inferenceStats.creates.push(key)
    return {
      inputNames: ['input'],
      outputNames: ['output'],
      async run(feeds) {
        const input = feeds.input
        globalThis.__inferenceStats.runs.push({
          key,
          inputDisposedAtStart: Boolean(input.disposed),
        })
        await new Promise((resolve) => setTimeout(resolve, 8))
        if (key === 'X') throw new Error('fake run failure')
        return {
          output: {
            data: new Float32Array([1, 2]),
            dims: [1, 2],
            dispose() {
              globalThis.__inferenceStats.outputTensorDisposals += 1
            },
          },
        }
      },
      async release() {
        globalThis.__inferenceStats.releases.push(key)
      },
    }
  },
}
`

const FAKE_ORT_URL = `data:text/javascript;base64,${Buffer.from(FAKE_ORT_SOURCE).toString('base64')}`

function inferenceMessage(reqId, modelId, overrides = {}) {
  return {
    reqId,
    ortUrl: FAKE_ORT_URL,
    wasmDir: '',
    modelId,
    ep: 'wasm',
    modelUrl: `https://fake.test/model?id=${encodeURIComponent(modelId)}`,
    headers: {},
    inputName: 'input',
    outputName: 'output',
    dims: [1, 2],
    tensorBuffer: new Float32Array([1, 2]).buffer,
    ...overrides,
  }
}

await check('Worker：Session LRU 驱逐 await release，推理 finally 释放输入/输出张量', async () => {
  const previousSelf = globalThis.self
  const previousFetch = globalThis.fetch
  const messages = []
  let onPost = null

  globalThis.__inferenceStats = {
    creates: [],
    releases: [],
    runs: [],
    inputTensorDisposals: 0,
    outputTensorDisposals: 0,
  }
  globalThis.self = {
    postMessage(message) {
      messages.push(message)
      onPost?.(message)
    },
  }
  globalThis.fetch = async (url) => {
    const id = new URL(String(url)).searchParams.get('id') || 'A'
    return {
      ok: true,
      status: 200,
      async arrayBuffer() {
        return new Uint8Array([id.charCodeAt(0)]).buffer
      },
    }
  }

  const resultOf = (reqId) => messages.find((message) => (
    message.reqId === reqId && typeof message.ok === 'boolean'
  ))
  const send = (reqId, modelId, overrides) => {
    globalThis.self.onmessage({ data: inferenceMessage(reqId, modelId, overrides) })
  }

  try {
    await import(`${new URL('../web/logic/localInference.worker.js', import.meta.url).href}?lifecycle=${Date.now()}`)
    const stats = globalThis.__inferenceStats

    send(1, 'A')
    assert.equal((await waitFor(() => resultOf(1), 'A 推理未返回')).ok, true)
    assert.equal(stats.inputTensorDisposals, 1, '成功后输入张量必须 dispose')
    assert.equal(stats.outputTensorDisposals, 1, '成功后输出张量必须 dispose')
    assert.equal(stats.runs[0].inputDisposedAtStart, false)

    send(2, 'B')
    assert.equal((await waitFor(() => resultOf(2), 'B 推理未返回')).ok, true)
    send(3, 'C')
    assert.equal((await waitFor(() => resultOf(3), 'C 推理未返回')).ok, true)
    assert.deepEqual(stats.releases, ['A'], '缓存超过 2 个时必须释放最旧的 A Session')

    // 访问 B 刷新 LRU，随后 D 应驱逐 C 而不是 B。
    send(4, 'B')
    assert.equal((await waitFor(() => resultOf(4), 'B 二次推理未返回')).ok, true)
    send(5, 'D')
    assert.equal((await waitFor(() => resultOf(5), 'D 推理未返回')).ok, true)
    assert.deepEqual(stats.releases, ['A', 'C'], 'LRU 应驱逐未访问的 C')
    assert.equal(stats.creates.filter((key) => key === 'B').length, 1, '命中 LRU 不应重复创建 Session')

    // cancel 在 inferring 阶段到达：run 完成后仍不得回传成功。
    onPost = (message) => {
      if (message.reqId === 10 && message.stage === 'inferring') {
        globalThis.self.onmessage({ data: { type: 'cancel', reqId: 10 } })
      }
    }
    send(10, 'E')
    const canceled = await waitFor(() => resultOf(10), 'cancel 请求未返回')
    assert.equal(canceled.ok, false)
    assert.equal(canceled.canceled, true)
    assert.match(canceled.error, /取消/)
    assert.ok(stats.releases.includes('B'), '新增 Session 时继续按 LRU 驱逐最旧的 B')
    onPost = null

    const inputDisposalsBeforeFailure = stats.inputTensorDisposals
    send(11, 'X')
    const failed = await waitFor(() => resultOf(11), '失败推理未返回')
    assert.equal(failed.ok, false)
    assert.equal(stats.inputTensorDisposals, inputDisposalsBeforeFailure + 1, '失败路径也必须释放输入张量')
    assert.ok(stats.releases.includes('D'), '失败请求的 Session 也会进入 LRU 并驱逐 D')

    const releasesBeforeDispose = stats.releases.length
    globalThis.self.onmessage({ data: { type: 'dispose', reqId: 20 } })
    assert.equal((await waitFor(() => resultOf(20), 'dispose 未返回')).disposed, true)
    const releasedOnDispose = stats.releases.slice(releasesBeforeDispose).sort()
    assert.deepEqual(releasedOnDispose, ['E', 'X'].sort(), 'dispose 应释放剩余全部缓存 Session')
  } finally {
    if (previousSelf === undefined) delete globalThis.self
    else globalThis.self = previousSelf
    globalThis.fetch = previousFetch
  }
})

await check('主线程：runViaWorker abort 发送 cancel，确定性 reject 并忽略迟到成功', async () => {
  const previousWorker = globalThis.Worker
  const previousDocument = globalThis.document
  const instances = []
  class FakeWorker {
    constructor() {
      this.sent = []
      instances.push(this)
    }

    postMessage(message) {
      this.sent.push(message)
    }
  }
  globalThis.Worker = FakeWorker
  globalThis.document = { baseURI: 'http://127.0.0.1/' }
  try {
    const controller = new AbortController()
    const running = runLocalModelCandidates(
      [{ modelId: 'rmbg-1.4-q8', ep: 'wasm' }],
      {
        dims: [1, 2],
        tensorData: new Float32Array([1, 2]),
        signal: controller.signal,
        skipEnsure: true,
      },
    )
    const worker = await waitFor(() => instances[0], '未创建推理 Worker')
    const request = await waitFor(() => worker.sent.find((message) => message.reqId), '未发送推理请求')
    controller.abort()
    await assert.rejects(running, /取消/)
    assert.ok(
      worker.sent.some((message) => message.type === 'cancel' && message.reqId === request.reqId),
      'abort 必须向 Worker 发送 cancel',
    )

    worker.onmessage({
      data: { reqId: request.reqId, ok: true, data: new ArrayBuffer(8), dims: [1, 2] },
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(worker.sent.filter((message) => message.type === 'cancel').length, 1)
  } finally {
    if (previousWorker === undefined) delete globalThis.Worker
    else globalThis.Worker = previousWorker
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
})

await check('ensureHostLocalModel：超时上限与 AbortSignal 都会终止轮询', async () => {
  const previousFetch = globalThis.fetch
  const previousDocument = globalThis.document
  const seenSignals = []
  globalThis.document = { baseURI: 'http://127.0.0.1/' }
  try {
    globalThis.fetch = async (url, init = {}) => {
      seenSignals.push(init.signal)
      const payload = String(url).includes('/api/local-models/download')
        ? { ok: true, model: { id: 'rmbg-1.4-q8', status: 'downloading', downloadedBytes: 10, totalBytes: 100 } }
        : {
            ok: true,
            models: [{
              id: 'rmbg-1.4-q8',
              label: 'RMBG-1.4',
              status: 'downloading',
              downloadedBytes: 10,
              totalBytes: 100,
            }],
          }
      return {
        ok: true,
        status: 200,
        async json() {
          return payload
        },
      }
    }

    await assert.rejects(
      ensureHostLocalModel('rmbg-1.4-q8', { timeoutMs: 40 }),
      (error) => error?.code === 'timeout',
      '持续下载时应由最大超时终止',
    )
    assert.ok(seenSignals.length > 0)
    assert.ok(seenSignals.every((signal) => signal instanceof AbortSignal))
    assert.ok(seenSignals.every((signal) => signal.aborted), '超时后 HTTP 请求 signal 应处于 aborted')

    const controller = new AbortController()
    const pending = ensureHostLocalModel('rmbg-1.4-q8', {
      timeoutMs: 5000,
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 20)
    await assert.rejects(pending, /取消/)

    // fetch 不响应 signal 时也不能让准备流程永久挂起。
    globalThis.fetch = () => new Promise(() => {})
    await assert.rejects(
      ensureHostLocalModel('rmbg-1.4-q8', { timeoutMs: 30 }),
      (error) => error?.code === 'timeout',
      '底层 fetch 挂起时仍应由最大超时兜底',
    )
    const hangingController = new AbortController()
    const hanging = ensureHostLocalModel('rmbg-1.4-q8', {
      timeoutMs: 5000,
      signal: hangingController.signal,
    })
    setTimeout(() => hangingController.abort(), 20)
    await assert.rejects(hanging, /取消/)
  } finally {
    globalThis.fetch = previousFetch
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
})

function createFakeGpuEnvironment() {
  const stats = {
    texturesCreated: 0,
    texturesDestroyed: 0,
    buffersCreated: 0,
    buffersDestroyed: 0,
    devicesCreated: 0,
    devicesDestroyed: 0,
  }
  const makeTexture = () => {
    stats.texturesCreated += 1
    return {
      createView: () => ({}),
      destroy: () => {
        stats.texturesDestroyed += 1
      },
    }
  }
  const makeBuffer = () => {
    stats.buffersCreated += 1
    return {
      destroy: () => {
        stats.buffersDestroyed += 1
      },
    }
  }
  const makePass = () => ({
    setPipeline() {},
    setBindGroup() {},
    dispatchWorkgroups() {},
    draw() {},
    end() {},
  })
  const makeDevice = () => {
    stats.devicesCreated += 1
    return {
      lost: new Promise(() => {}),
      createShaderModule: () => ({}),
      createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
      createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
      createSampler: () => ({}),
      createBindGroup: () => ({}),
      createBuffer: makeBuffer,
      createTexture: makeTexture,
      createCommandEncoder: () => ({
        beginComputePass: makePass,
        beginRenderPass: makePass,
        copyTextureToBuffer() {},
        copyTextureToTexture() {},
        finish: () => ({}),
      }),
      queue: {
        writeBuffer() {},
        writeTexture() {},
        submit() {},
        onSubmittedWorkDone: async () => {},
      },
      destroy: () => {
        stats.devicesDestroyed += 1
      },
    }
  }
  const gpu = {
    requestAdapter: async () => ({ requestDevice: async () => makeDevice() }),
    getPreferredCanvasFormat: () => 'rgba8unorm',
  }
  const makeCanvas = () => ({
    width: 0,
    height: 0,
    getContext(type) {
      if (type === 'webgpu') {
        return {
          configure() {},
          unconfigure() {},
          getCurrentTexture: () => ({ createView: () => ({}) }),
        }
      }
      if (type === '2d') return { clearRect() {}, drawImage() {} }
      return null
    },
  })
  return { stats, gpu, makeCanvas }
}

function installGpuGlobals(environment) {
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const previousDocument = globalThis.document
  const previousUsage = {
    GPUTextureUsage: globalThis.GPUTextureUsage,
    GPUBufferUsage: globalThis.GPUBufferUsage,
    GPUMapMode: globalThis.GPUMapMode,
  }
  Object.defineProperty(globalThis, 'navigator', {
    value: { gpu: environment.gpu },
    configurable: true,
  })
  globalThis.document = { createElement: () => environment.makeCanvas() }
  globalThis.GPUTextureUsage = {
    TEXTURE_BINDING: 1,
    COPY_DST: 2,
    STORAGE_BINDING: 4,
    COPY_SRC: 8,
  }
  globalThis.GPUBufferUsage = {
    UNIFORM: 1,
    COPY_DST: 2,
    STORAGE: 4,
    MAP_READ: 8,
  }
  globalThis.GPUMapMode = { READ: 1 }
  return () => {
    if (navigatorDescriptor) Object.defineProperty(globalThis, 'navigator', navigatorDescriptor)
    else delete globalThis.navigator
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
    for (const [key, value] of Object.entries(previousUsage)) {
      if (value === undefined) delete globalThis[key]
      else globalThis[key] = value
    }
  }
}

await check('WebGPU：depthFx dispose 销毁全部纹理、uniform/points/JFA 缓冲与 Device', async () => {
  const environment = createFakeGpuEnvironment()
  const restore = installGpuGlobals(environment)
  try {
    const rendered = await renderDepthFxWebGPU(image(8, 8), depth(8, 8), { mode: 'fog' })
    assert.ok(rendered?.canvas, 'fake WebGPU 应完成一帧渲染')
    assert.ok(environment.stats.texturesCreated > 0)
    assert.ok(environment.stats.buffersCreated >= 9, '应创建 uniform + points + 7 个 JFA 缓冲')
    await disposeDepthFxWebGPU()
    assert.equal(environment.stats.texturesDestroyed, environment.stats.texturesCreated)
    assert.equal(environment.stats.buffersDestroyed, environment.stats.buffersCreated)
    assert.equal(environment.stats.devicesDestroyed, 1)
    await disposeDepthFxWebGPU()
    assert.equal(environment.stats.devicesDestroyed, 1, '重复 dispose 必须幂等')

    const remounted = await renderDepthFxWebGPU(image(8, 8), depth(8, 8), { mode: 'fog' })
    assert.ok(remounted?.canvas, 'dispose 后再次进入工具应能重建管线')
    assert.equal(environment.stats.devicesCreated, 2)
    await disposeDepthFxWebGPU()
    assert.equal(environment.stats.texturesDestroyed, environment.stats.texturesCreated)
    assert.equal(environment.stats.buffersDestroyed, environment.stats.buffersCreated)
    assert.equal(environment.stats.devicesDestroyed, 2)
  } finally {
    restore()
  }
})

await check('WebGPU：physical relight dispose 销毁纹理、uniform 缓冲与 Device', async () => {
  const environment = createFakeGpuEnvironment()
  const restore = installGpuGlobals(environment)
  try {
    const rendered = await renderPhysicalRelightWebGPU(image(8, 8), depth(8, 8), { lightX: 0.3 })
    assert.ok(rendered?.canvas, 'fake WebGPU 应完成一帧物理打光')
    assert.ok(environment.stats.texturesCreated > 0)
    assert.equal(environment.stats.buffersCreated, 1)
    await disposePhysicalRelightWebGPU()
    assert.equal(environment.stats.texturesDestroyed, environment.stats.texturesCreated)
    assert.equal(environment.stats.buffersDestroyed, environment.stats.buffersCreated)
    assert.equal(environment.stats.devicesDestroyed, 1)
  } finally {
    restore()
  }
})

function createFakeGlEnvironment(options = {}) {
  const stats = {
    texturesCreated: 0,
    texturesDeleted: 0,
    programsCreated: 0,
    programsDeleted: 0,
    buffersCreated: 0,
    buffersDeleted: 0,
    framebuffersCreated: 0,
    framebuffersDeleted: 0,
    loseContextCalls: 0,
    contextCalls: 0,
  }
  const gl = {
    VERTEX_SHADER: 1,
    FRAGMENT_SHADER: 2,
    COMPILE_STATUS: 3,
    LINK_STATUS: 4,
    TEXTURE_2D: 5,
    TEXTURE_MIN_FILTER: 6,
    TEXTURE_MAG_FILTER: 7,
    TEXTURE_WRAP_S: 8,
    TEXTURE_WRAP_T: 9,
    NEAREST: 10,
    LINEAR: 11,
    CLAMP_TO_EDGE: 12,
    RGBA: 13,
    UNSIGNED_BYTE: 14,
    FRAMEBUFFER: 15,
    COLOR_ATTACHMENT0: 16,
    ARRAY_BUFFER: 17,
    FLOAT: 18,
    STATIC_DRAW: 19,
    TRIANGLES: 20,
    DEPTH_TEST: 21,
    BLEND: 22,
    TEXTURE0: 23,
    COLOR_BUFFER_BIT: 24,
    createShader: () => ({}),
    shaderSource() {},
    compileShader() {},
    getShaderParameter: () => true,
    deleteShader() {},
    createProgram: () => {
      stats.programsCreated += 1
      return {}
    },
    attachShader() {},
    linkProgram() {},
    getProgramParameter: () => true,
    deleteProgram() {
      stats.programsDeleted += 1
    },
    useProgram() {},
    createBuffer: () => {
      stats.buffersCreated += 1
      return {}
    },
    bindBuffer() {},
    bufferData() {},
    deleteBuffer() {
      stats.buffersDeleted += 1
    },
    createTexture: () => {
      stats.texturesCreated += 1
      return {}
    },
    bindTexture() {},
    texParameteri() {},
    texImage2D() {},
    activeTexture() {},
    deleteTexture() {
      stats.texturesDeleted += 1
    },
    createFramebuffer: () => {
      stats.framebuffersCreated += 1
      return {}
    },
    bindFramebuffer() {},
    framebufferTexture2D() {},
    deleteFramebuffer() {
      stats.framebuffersDeleted += 1
    },
    getAttribLocation: () => 0,
    enableVertexAttribArray() {},
    vertexAttribPointer() {},
    getUniformLocation: () => ({}),
    uniform1i() {},
    uniform1f() {},
    uniform2f() {},
    uniform3fv() {},
    uniform4f() {},
    uniform4fv() {},
    viewport() {},
    disable() {},
    drawArrays() {},
    finish() {},
    clearColor() {},
    clear() {},
    readPixels() {},
    isContextLost: () => options.contextLost === true,
    getExtension: (name) => (
      name === 'WEBGL_lose_context'
        ? { loseContext: () => { stats.loseContextCalls += 1 } }
        : null
    ),
  }
  const makeCanvas = () => ({
    width: 0,
    height: 0,
    getContext(type) {
      stats.contextCalls += 1
      return type === 'webgl' ? gl : null
    },
  })
  return { stats, makeCanvas }
}

function installDomGlobals(environment) {
  const previousDocument = globalThis.document
  globalThis.document = { createElement: () => environment.makeCanvas() }
  return () => {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
}

await check('WebGL：depthFx / relight dispose 删除纹理、program、缓冲并释放上下文', async () => {
  {
    const environment = createFakeGlEnvironment()
    const restore = installDomGlobals(environment)
    try {
      const rendered = renderDepthFxWebGL(image(8, 8), depth(8, 8), { mode: 'fog' })
      assert.ok(rendered?.canvas)
      assert.equal(environment.stats.texturesCreated, 3)
      assert.equal(environment.stats.programsCreated, 1)
      assert.equal(environment.stats.buffersCreated, 1)
      disposeDepthFxWebGL()
      assert.equal(environment.stats.texturesDeleted, 3)
      assert.equal(environment.stats.programsDeleted, 1)
      assert.equal(environment.stats.buffersDeleted, 1)
      assert.equal(environment.stats.loseContextCalls, 1)
    } finally {
      restore()
    }
  }
  {
    const environment = createFakeGlEnvironment()
    const restore = installDomGlobals(environment)
    try {
      const rendered = renderPhysicalRelightWebGL(image(8, 8), depth(8, 8), { lightX: 0.3 })
      assert.ok(rendered)
      assert.equal(environment.stats.texturesCreated, 6)
      assert.equal(environment.stats.programsCreated, 1)
      assert.equal(environment.stats.buffersCreated, 1)
      disposePhysicalRelightWebGL()
      assert.equal(environment.stats.texturesDeleted, 6)
      assert.equal(environment.stats.programsDeleted, 1)
      assert.equal(environment.stats.buffersDeleted, 1)
      assert.equal(environment.stats.loseContextCalls, 1)
    } finally {
      restore()
    }
  }
})

await check('WebGL：上下文连续丢失时 depthFx 重试有上限而不是无限递归', async () => {
  const environment = createFakeGlEnvironment({ contextLost: true })
  const restore = installDomGlobals(environment)
  try {
    assert.equal(renderDepthFxWebGL(image(8, 8), depth(8, 8), { mode: 'fog' }), null)
    assert.equal(environment.stats.contextCalls, 3, '最多创建 1 + 2 次上下文后放弃')
  } finally {
    restore()
  }
})

summary()

/**
 * 统一端侧推理 Web Worker（第一层轻量模型：WebGPU 优先 + SIMD WASM 兜底）。
 *
 * 职责：
 *  - 在独立工作线程承载 `onnxruntime-web` Session 创建与前向推理，避免阻塞 UI 主线程；
 *  - 按 `${modelId}:${ep}` LRU 缓存 Session（上限 2，驱逐时 await release），所有推理请求串行排队；
 *  - 从 Host 本地 HTTP 接口（127.0.0.1）拉取已校验的 `.onnx` 二进制，支持 Bearer 鉴权。
 */

const MAX_SESSION_CACHE = 2
const sessions = new Map()
let ortPromise = null
let serialTail = Promise.resolve()
const canceledRequests = new Set()
const activeControllers = new Map()

function canceledError() {
  const error = new Error('已取消')
  error.name = 'AbortError'
  error.code = 'aborted'
  return error
}

function isCanceled(reqId) {
  return canceledRequests.has(reqId)
}

async function releaseSession(entry) {
  const session = entry?.session
  if (!session) return
  try {
    if (typeof session.release === 'function') await session.release()
    else if (typeof session.dispose === 'function') await session.dispose()
  } catch {
    // 释放失败不应影响下一个推理请求。
  }
}

async function releaseAllSessions() {
  const entries = [...sessions.values()]
  sessions.clear()
  for (const entry of entries) await releaseSession(entry)
}

function touchSession(key, entry) {
  sessions.delete(key)
  sessions.set(key, entry)
}

async function evictSessions() {
  while (sessions.size > MAX_SESSION_CACHE) {
    const oldest = sessions.entries().next().value
    if (!oldest) return
    sessions.delete(oldest[0])
    await releaseSession(oldest[1])
  }
}

async function loadOrt(ortUrl, wasmDir) {
  if (ortPromise) return ortPromise
  ortPromise = (async () => {
    const ort = await import(/* @vite-ignore */ ortUrl)
    if (ort?.env) ort.env.logLevel = 'error'
    if (ort?.env?.wasm) {
      ort.env.wasm.wasmPaths = wasmDir
      ort.env.wasm.numThreads = 1
      ort.env.wasm.proxy = false
    }
    return ort
  })()
  try {
    return await ortPromise
  } catch (error) {
    ortPromise = null
    throw error
  }
}

async function getSession({ reqId, ortUrl, wasmDir, modelId, ep, modelUrl, headers }) {
  const key = `${modelId}:${ep}`
  const cached = sessions.get(key)
  if (cached) {
    touchSession(key, cached)
    return cached
  }
  const controller = new AbortController()
  activeControllers.set(reqId, controller)
  try {
    const ort = await loadOrt(ortUrl, wasmDir)
    if (isCanceled(reqId)) throw canceledError()
    const res = await fetch(modelUrl, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: headers && typeof headers === 'object' ? headers : {},
      signal: controller.signal,
    })
    if (!res.ok) {
      let msg = `HTTP ${res.status}`
      try {
        const json = await res.json()
        if (json?.error?.message) msg = json.error.message
      } catch {}
      throw new Error(msg)
    }
    if (isCanceled(reqId)) throw canceledError()
    const bytes = new Uint8Array(await res.arrayBuffer())
    if (isCanceled(reqId)) throw canceledError()
    const session = await ort.InferenceSession.create(bytes, { executionProviders: [ep] })
    if (isCanceled(reqId)) {
      await releaseSession({ session })
      throw canceledError()
    }
    const entry = { ort, session }
    sessions.set(key, entry)
    await evictSessions()
    return entry
  } finally {
    if (activeControllers.get(reqId) === controller) activeControllers.delete(reqId)
  }
}

function enqueue(fn) {
  const previous = serialTail
  let release
  serialTail = new Promise((resolve) => {
    release = resolve
  })
  return previous.catch(() => {}).then(fn).finally(release)
}

function handleCancel(message) {
  const reqId = message.reqId
  if (!reqId) return
  canceledRequests.add(reqId)
  try {
    activeControllers.get(reqId)?.abort()
  } catch {}
}

function handleDispose(message) {
  void enqueue(async () => {
    await releaseAllSessions()
    if (message.reqId) {
      self.postMessage({ reqId: message.reqId, ok: true, disposed: true })
    }
  })
}

function handleInference(msg) {
  const { reqId } = msg
  void enqueue(async () => {
    const inputTensors = []
    let outputs = null
    try {
      if (isCanceled(reqId)) throw canceledError()
      const { ortUrl, wasmDir, modelId, ep, modelUrl, headers, inputName, outputName, dims, tensorBuffer, inputs } = msg
      const { ort, session } = await getSession({ reqId, ortUrl, wasmDir, modelId, ep, modelUrl, headers })
      if (isCanceled(reqId)) throw canceledError()
      self.postMessage({ reqId, stage: 'inferring' })
      const resolvedInput = session.inputNames?.[0] || inputName
      const resolvedOutput = session.outputNames?.[0] || outputName
      const feeds = {}
      if (Array.isArray(inputs) && inputs.length > 0) {
        for (const item of inputs) {
          if (!item?.tensorBuffer || !Array.isArray(item.dims) || !item.name) continue
          const t = new ort.Tensor('float32', new Float32Array(item.tensorBuffer), item.dims)
          inputTensors.push(t)
          feeds[item.name] = t
        }
      } else {
        const t = new ort.Tensor('float32', new Float32Array(tensorBuffer), dims)
        inputTensors.push(t)
        feeds[resolvedInput] = t
      }
      outputs = await session.run(feeds)
      if (isCanceled(reqId)) throw canceledError()
      const output = outputs[resolvedOutput] || Object.values(outputs)[0]
      if (!output || !output.data) {
        throw new Error(`模型 ${modelId} 未返回有效输出张量`)
      }
      const copy = new Float32Array(output.data.length)
      copy.set(output.data)
      self.postMessage(
        { reqId, ok: true, data: copy.buffer, dims: output.dims ? [...output.dims] : [] },
        [copy.buffer],
      )
    } catch (error) {
      const canceled = isCanceled(reqId) || error?.name === 'AbortError' || error?.code === 'aborted'
      self.postMessage({
        reqId,
        ok: false,
        canceled: canceled || undefined,
        error: canceled ? '已取消' : String(error?.message ?? error ?? 'worker inference failed'),
      })
    } finally {
      for (const tensor of inputTensors) {
        try {
          tensor?.dispose?.()
        } catch {}
      }
      if (outputs) {
        for (const tensor of Object.values(outputs)) {
          try {
            tensor?.dispose?.()
          } catch {}
        }
      }
      canceledRequests.delete(reqId)
    }
  })
}

self.onmessage = (event) => {
  const msg = event.data || {}
  const type = msg.type || msg.action
  if (type === 'cancel') {
    handleCancel(msg)
    return
  }
  if (type === 'dispose') {
    handleDispose(msg)
    return
  }
  if (!msg.reqId) return
  handleInference(msg)
}

/**
 * 统一端侧推理管线调度器（主线程入口 → 专用 Web Worker / 测试兜底）。
 *
 * 职责：
 *  1. 探测当前浏览器 / Electron 运行时的 WebGPU 能力与适配器摘要；
 *  2. 与 Host `/api/local-models` 对齐：检查禁用状态、触发后台懒下载并轮询实时进度；
 *  3. 通过单一持久化 Inference Web Worker 执行 ONNX 推理（Transferable 零拷贝传递张量），
 *     在不支持 Worker 的单测环境下允许注入 `runtimeLoader` / `modelLoader`。
 */

import { localModelById } from '../../shared/local-models.js'
import { apiUrl, authHeaders, routePath } from '../api.ts'
import { downloadLocalModel, fetchLocalModelBytes, fetchLocalModels } from '../api/localModels.ts'

let runtimeProbePromise = null
let workerInstance = null
let nextReqId = 1
const pendingRequests = new Map()
const directSessions = new Map()
const DIRECT_SESSION_CACHE_MAX = 2
const DEFAULT_LOCAL_MODEL_TIMEOUT_MS = 30 * 60 * 1000

function abortedError(signal) {
  const reason = signal?.reason
  if (reason instanceof Error && reason.name !== 'AbortError') return reason
  const error = new Error('已取消')
  error.name = 'AbortError'
  error.code = 'aborted'
  return error
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortedError(signal)
}

function raceAbort(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortedError(signal))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortedError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function abortableDelay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortedError(signal))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      reject(abortedError(signal))
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

function createLinkedSignal(signal, timeoutMs) {
  const controller = new AbortController()
  let timer = null
  const forwardAbort = () => {
    if (!controller.signal.aborted) controller.abort(abortedError(signal))
  }
  if (signal?.aborted) forwardAbort()
  else signal?.addEventListener?.('abort', forwardAbort, { once: true })
  if (timeoutMs > 0 && !controller.signal.aborted) {
    timer = setTimeout(() => {
      if (controller.signal.aborted) return
      const error = new Error(`本机模型准备超时（${Math.round(timeoutMs / 1000)} 秒）`)
      error.name = 'TimeoutError'
      error.code = 'timeout'
      controller.abort(error)
    }, timeoutMs)
  }
  return {
    signal: controller.signal,
    cleanup() {
      if (timer !== null) clearTimeout(timer)
      timer = null
      signal?.removeEventListener?.('abort', forwardAbort)
    },
  }
}

async function releaseDirectSession(pair) {
  const session = pair?.session
  if (!session) return
  try {
    if (typeof session.release === 'function') await session.release()
    else if (typeof session.dispose === 'function') await session.dispose()
  } catch {}
}

function evictDirectSessions() {
  while (directSessions.size > DIRECT_SESSION_CACHE_MAX) {
    const oldest = directSessions.entries().next().value
    if (!oldest) return
    directSessions.delete(oldest[0])
    void oldest[1].then(releaseDirectSession).catch(() => {})
  }
}

function baseRoot() {
  if (typeof document !== 'undefined' && document.baseURI) return document.baseURI
  if (typeof window !== 'undefined' && window.location?.href) return window.location.href
  return 'http://127.0.0.1/'
}

function ortPaths() {
  const root = baseRoot()
  return {
    ortUrl: new URL('ort/ort.webgpu.bundle.min.mjs', root).href,
    wasmDir: new URL('ort/', root).href,
  }
}

/** 探测本机运行时加速能力（WebGPU 适配器 + Worker 支持）。结果在进程周期内缓存。 */
export async function probeLocalRuntime() {
  if (runtimeProbePromise) return runtimeProbePromise
  runtimeProbePromise = (async () => {
    const workerSupported = typeof Worker === 'function'
    let webGpu = false
    let adapterLabel = ''
    try {
      if (typeof navigator !== 'undefined' && navigator.gpu && typeof navigator.gpu.requestAdapter === 'function') {
        const adapter = await navigator.gpu.requestAdapter()
        if (adapter) {
          webGpu = true
          const info = adapter.info || {}
          adapterLabel = [info.vendor, info.architecture || info.description].filter(Boolean).join(' · ')
        }
      }
    } catch {
      webGpu = false
    }
    return { webGpu, adapterLabel, workerSupported }
  })()
  return runtimeProbePromise
}

function getWorker() {
  if (typeof Worker !== 'function') return null
  if (workerInstance) return workerInstance
  const worker = new Worker(new URL('./localInference.worker.js', import.meta.url), { type: 'module' })
  worker.onmessage = (event) => {
    const msg = event.data || {}
    const entry = pendingRequests.get(msg.reqId)
    if (!entry) return
    if (msg.stage && typeof msg.ok !== 'boolean') {
      entry.onStage?.({ stage: msg.stage, modelId: entry.modelId, ep: entry.ep })
      return
    }
    pendingRequests.delete(msg.reqId)
    if (msg.ok) {
      entry.resolve({ data: new Float32Array(msg.data), dims: msg.dims || [] })
    } else {
      entry.reject(new Error(msg.error || '本机推理失败'))
    }
  }
  worker.onerror = (event) => {
    const err = new Error(event?.message || '本机推理 Worker 异常')
    for (const [reqId, entry] of pendingRequests.entries()) {
      pendingRequests.delete(reqId)
      entry.reject(err)
    }
    workerInstance = null
  }
  workerInstance = worker
  return workerInstance
}

/**
 * 确保 Host 侧已启用并下载好目标模型；未就绪时触发下载并轮询进度。
 * 返回 `{ disabled, ready }` 或在下载异常/停用时抛错。
 */
export async function ensureHostLocalModel(modelId, {
  onStage,
  signal,
  timeoutMs = DEFAULT_LOCAL_MODEL_TIMEOUT_MS,
} = {}) {
  const linked = createLinkedSignal(signal, Number(timeoutMs) || 0)
  try {
    await ensureHostLocalModelWithSignal(modelId, { onStage, signal: linked.signal })
  } finally {
    linked.cleanup()
  }
}

async function ensureHostLocalModelWithSignal(modelId, { onStage, signal } = {}) {
  throwIfAborted(signal)
  const initial = await raceAbort(fetchLocalModels({ signal }), signal)
  throwIfAborted(signal)
  if (initial.ok) {
    const existing = initial.models.find((m) => m.id === modelId)
    if (existing?.disabled) {
      const error = new Error(
        existing.disabledBy === 'env'
          ? `${existing.label || modelId} 已被环境变量禁用`
          : `${existing.label || modelId} 已在「设置 → 本机模型」中停用`,
      )
      error.code = 'disabled'
      throw error
    }
    if (existing?.status === 'ready') return
    if (existing?.status === 'downloading') {
      onStage?.({
        stage: 'downloading',
        modelId,
        downloadedBytes: existing.downloadedBytes || 0,
        totalBytes: existing.totalBytes || existing.bytes || 0,
      })
    }
  }
  const start = await raceAbort(downloadLocalModel(modelId, { signal }), signal)
  throwIfAborted(signal)
  if (!start.ok) {
    throw new Error(start.message || `触发本机模型下载失败（${modelId}）`)
  }
  if (start.model?.status === 'ready') return
  if (start.model?.status === 'error') {
    throw new Error(start.model.error || `${start.model.label || modelId} 下载失败`)
  }
  if (start.model?.status === 'downloading') {
    onStage?.({
      stage: 'downloading',
      modelId,
      downloadedBytes: start.model.downloadedBytes || 0,
      totalBytes: start.model.totalBytes || start.model.bytes || 0,
    })
  }
  let pollErrors = 0
  let missingCount = 0
  while (true) {
    throwIfAborted(signal)
    const listing = await raceAbort(fetchLocalModels({ signal }), signal)
    throwIfAborted(signal)
    if (!listing.ok) {
      pollErrors += 1
      if (pollErrors >= 3) {
        throw new Error(listing.message || `查询本机模型状态失败（${modelId}）`)
      }
      await abortableDelay(400, signal)
      continue
    }
    pollErrors = 0
    const item = listing.models.find((m) => m.id === modelId)
    if (!item) {
      throw new Error(`未登记的本机模型：${modelId}`)
    }
    if (item.disabled) {
      const error = new Error(`${item.label || modelId} 已停用`)
      error.code = 'disabled'
      throw error
    }
    if (item.status === 'ready') return
    if (item.status === 'error') {
      throw new Error(item.error || `${item.label || modelId} 下载失败`)
    }
    if (item.status === 'downloading') {
      missingCount = 0
      onStage?.({
        stage: 'downloading',
        modelId,
        downloadedBytes: item.downloadedBytes || 0,
        totalBytes: item.totalBytes || item.bytes || 0,
      })
    } else if (item.status === 'missing') {
      missingCount += 1
      if (missingCount >= 3) {
        throw new Error(`${item.label || modelId} 下载未启动或已中断`)
      }
    }
    await abortableDelay(400, signal)
  }
}

async function runViaWorker({ modelId, ep, inputName, outputName, dims, tensorData, inputs, onStage, signal }) {
  const worker = getWorker()
  if (!worker) throw new Error('当前环境不支持 Web Worker')
  const { ortUrl, wasmDir } = ortPaths()
  const modelUrl = apiUrl(`${routePath('localModelFile')}?id=${encodeURIComponent(modelId)}`)
  const headers = authHeaders()
  const reqId = nextReqId++
  const copies = []
  const transfer = []
  if (inputs && typeof inputs === 'object') {
    for (const [name, entry] of Object.entries(inputs)) {
      if (!entry?.data || !Array.isArray(entry.dims)) continue
      const buf = new Float32Array(entry.data.length)
      buf.set(entry.data)
      copies.push({ name, dims: entry.dims, tensorBuffer: buf.buffer })
      transfer.push(buf.buffer)
    }
  } else {
    const copy = new Float32Array(tensorData.length)
    copy.set(tensorData)
    copies.push({ name: inputName, dims, tensorBuffer: copy.buffer })
    transfer.push(copy.buffer)
  }

  return new Promise((resolve, reject) => {
    let settled = false
    const settle = (fn, value) => {
      if (settled) return
      settled = true
      pendingRequests.delete(reqId)
      signal?.removeEventListener?.('abort', onAbort)
      fn(value)
    }
    const onAbort = () => {
      if (settled) return
      try {
        worker.postMessage({ type: 'cancel', reqId })
      } catch {}
      settle(reject, abortedError(signal))
    }
    pendingRequests.set(reqId, {
      modelId,
      ep,
      onStage,
      resolve: (res) => settle(resolve, res),
      reject: (err) => settle(reject, err),
    })
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
    try {
      worker.postMessage(
        {
          reqId,
          ortUrl,
          wasmDir,
          modelId,
          ep,
          modelUrl,
          headers,
          inputName,
          outputName,
          dims,
          tensorBuffer: copies[0]?.tensorBuffer,
          inputs: copies,
        },
        transfer,
      )
    } catch (error) {
      settle(reject, error)
    }
  })
}

async function runDirectly({ modelId, ep, inputName, outputName, dims, tensorData, inputs, onStage, runtimeLoader, modelLoader, signal }) {
  const cacheKey = `${modelId}:${ep}`
  let entryPromise = directSessions.get(cacheKey)
  if (!entryPromise) {
    entryPromise = (async () => {
      const [ort, bytes] = await Promise.all([
        runtimeLoader(),
        modelLoader ? modelLoader(modelId) : fetchLocalModelBytes(modelId, { signal }),
      ])
      const session = await ort.InferenceSession.create(bytes, { executionProviders: [ep] })
      return { ort, session }
    })()
    directSessions.set(cacheKey, entryPromise)
    evictDirectSessions()
  }
  let pair
  try {
    pair = await entryPromise
  } catch (error) {
    directSessions.delete(cacheKey)
    throw error
  }
  throwIfAborted(signal)
  const { ort, session } = pair
  onStage?.({ stage: 'inferring', modelId, ep })
  const resolvedIn = session.inputNames?.[0] || inputName
  const resolvedOut = session.outputNames?.[0] || outputName
  const tensors = []
  let outputs = null
  try {
    const feeds = {}
    if (inputs && typeof inputs === 'object') {
      for (const [name, entry] of Object.entries(inputs)) {
        if (!entry?.data || !Array.isArray(entry.dims)) continue
        const t = new ort.Tensor('float32', entry.data, entry.dims)
        tensors.push(t)
        feeds[name] = t
      }
    } else {
      const t = new ort.Tensor('float32', tensorData, dims)
      tensors.push(t)
      feeds[resolvedIn] = t
    }
    outputs = await session.run(feeds)
    throwIfAborted(signal)
    const out = outputs[resolvedOut] || Object.values(outputs)[0]
    if (!out || !out.data) throw new Error('本机模型未返回有效输出张量')
    return { data: Float32Array.from(out.data), dims: out.dims ? [...out.dims] : [] }
  } finally {
    for (const t of tensors) {
      try {
        t?.dispose?.()
      } catch {}
    }
    if (outputs) {
      for (const output of Object.values(outputs)) {
        try {
          output?.dispose?.()
        } catch {}
      }
    }
  }
}

/**
 * 按候选列表顺序执行本机模型推理（Worker 优先，注入自定义加载器时走直接模式）。
 *
 * @param {Array<{ modelId: string, ep: 'webgpu' | 'wasm' }>} candidates
 * @param {{
 *   dims: number[],
 *   tensorData: Float32Array,
 *   onStage?: (info: object) => void,
 *   signal?: AbortSignal,
 *   runtimeLoader?: () => Promise<object>,
 *   modelLoader?: (id: string) => Promise<Uint8Array>,
 *   skipEnsure?: boolean,
 * }} options
 */
export async function runLocalModelCandidates(candidates, options) {
  const { dims, tensorData, inputs, onStage, signal, runtimeLoader, modelLoader, skipEnsure } = options || {}
  const useInjected = Boolean(runtimeLoader || modelLoader)
  let lastError = null

  for (const candidate of candidates) {
    const spec = localModelById(candidate.modelId)
    if (!spec?.input) continue
    try {
      if (!modelLoader && skipEnsure !== true) {
        await ensureHostLocalModel(candidate.modelId, { onStage, signal })
      }
      onStage?.({ stage: 'loading', modelId: candidate.modelId, ep: candidate.ep })
      const started = typeof performance !== 'undefined' ? performance.now() : Date.now()
      const result = useInjected
        ? await runDirectly({
            modelId: candidate.modelId,
            ep: candidate.ep,
            inputName: spec.input.inputName,
            outputName: spec.input.outputName,
            dims,
            tensorData,
            inputs,
            onStage,
            runtimeLoader: runtimeLoader || (async () => {
              const { ortUrl, wasmDir } = ortPaths()
              const ort = await import(/* @vite-ignore */ ortUrl)
              if (ort?.env) ort.env.logLevel = 'error'
              if (ort?.env?.wasm) {
                ort.env.wasm.wasmPaths = wasmDir
                ort.env.wasm.numThreads = 1
                ort.env.wasm.proxy = false
              }
              return ort
            }),
            modelLoader,
            signal,
          })
        : await runViaWorker({
            modelId: candidate.modelId,
            ep: candidate.ep,
            inputName: spec.input.inputName,
            outputName: spec.input.outputName,
            dims,
            tensorData,
            inputs,
            onStage,
            signal,
          })
      const elapsedMs = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - started)
      return {
        data: result.data,
        dims: result.dims,
        modelId: candidate.modelId,
        ep: candidate.ep,
        elapsedMs,
      }
    } catch (error) {
      lastError = error
      // 停用的是单个候选模型，不是整条能力链：FP16 被停用时仍应回退到 FP32/INT8。
      if (signal?.aborted) break
    }
  }
  throw lastError || new Error('本机模型推理失败')
}

/**
 * L2-A 轻量多语语义检索引擎（宿主侧）：
 *   - 支持 `Xenova/multilingual-e5-small`（INT8 ONNX，384 维，Mean pooling，默认）与
 *     `Xenova/bge-small-zh-v1.5`（INT8 ONNX，512 维，CLS pooling，弱机档）；
 *   - 复用仓库已安装的 `onnxruntime-web` WASM CPU 运行时（与 `server/workshop-vision.js` 一致：
 *     `wasmPaths` 指向本地 `file://`、单线程防 Electron Worker 兼容问题、传 `Uint8Array` 字节、
 *     单飞加载锁 + 串行推理队列），绝不占用 GPU/UMA 显存；
 *   - 后台静默下载支持断点续传（HTTP Range，416 自动清残片重下、背压与错误保护）与资源让路：
 *     当主模型正在下载或本机正在生图（`shouldYield()` 返回真）时自动暂停，完成后无缝激活混合召回。
 */

import { createWriteStream, existsSync, statSync } from 'node:fs'
import { mkdir, readFile, rename, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { totalmem } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { l2Normalize, parseVectorIndex, searchVectorIndex } from '../../shared/tag-semantic.js'
import { createLogger } from '../log.js'

const log = createLogger({ scope: 'prompt-semantic' })
const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

export const SEMANTIC_PROFILES = Object.freeze({
  'qwen3-embedding-0.6b': {
    id: 'qwen3-embedding-0.6b',
    repo: 'onnx-community/Qwen3-Embedding-0.6B-INT8-ONNX',
    dims: 768,
    nativeDims: 1024,
    pooling: 'last_token',
    sizeMb: 752,
    minRamGb: 16,
    tier: 'high',
    queryPrefix:
      'Instruct: Given a prompt description, retrieve relevant image generation tags\nQuery: ',
    passagePrefix: '',
    files: {
      model: 'onnx/model_quantized.onnx',
      tokenizer: 'tokenizer.json',
    },
  },
  'embeddinggemma-2': {
    id: 'embeddinggemma-2',
    repo: 'onnx-community/embeddinggemma-300m-ONNX',
    dims: 768,
    nativeDims: 768,
    pooling: 'mean',
    sizeMb: 310,
    minRamGb: 8,
    tier: 'balanced',
    queryPrefix: 'task: search result | query: ',
    passagePrefix: 'title: none | text: ',
    files: {
      model: 'onnx/model_quantized.onnx',
      tokenizer: 'tokenizer.json',
    },
  },
  'multilingual-e5-base': {
    id: 'multilingual-e5-base',
    repo: 'intfloat/multilingual-e5-base',
    dims: 768,
    nativeDims: 768,
    pooling: 'mean',
    sizeMb: 270,
    minRamGb: 8,
    tier: 'compat',
    queryPrefix: 'query: ',
    passagePrefix: 'passage: ',
    files: {
      model: 'onnx/model_quantized.onnx',
      tokenizer: 'tokenizer.json',
    },
  },
  'multilingual-e5-small': {
    id: 'multilingual-e5-small',
    repo: 'Xenova/multilingual-e5-small',
    dims: 384,
    nativeDims: 384,
    pooling: 'mean',
    sizeMb: 118,
    minRamGb: 0,
    tier: 'lite',
    queryPrefix: 'query: ',
    passagePrefix: 'passage: ',
    files: {
      model: 'onnx/model_quantized.onnx',
      tokenizer: 'tokenizer.json',
    },
  },
  'bge-small-zh-v1.5': {
    id: 'bge-small-zh-v1.5',
    repo: 'Xenova/bge-small-zh-v1.5',
    dims: 512,
    nativeDims: 512,
    pooling: 'cls',
    sizeMb: 95,
    minRamGb: 0,
    tier: 'zh',
    queryPrefix: '为这个句子生成表示以用于检索相关文章：',
    passagePrefix: '',
    files: {
      model: 'onnx/model_quantized.onnx',
      tokenizer: 'tokenizer.json',
    },
  },
})

const DEFAULT_PROFILE = 'multilingual-e5-small'
const DEFAULT_MIRROR = 'https://huggingface.co'
const QUERY_CACHE_LIMIT = 64
const ERROR_COOLDOWN_MS = 15_000

/** 按本机物理内存自动推荐 L2-A 语义底座档位（≤8 GB 回退 e5-small，8~16 GB 用 EmbeddingGemma 2，>16 GB 用 Qwen3-0.6B）。 */
export function selectDefaultSemanticProfile(totalMemBytes = totalmem()) {
  const gb = Number(totalMemBytes) / (1024 ** 3)
  if (!Number.isFinite(gb) || gb <= 8) return 'multilingual-e5-small'
  if (gb <= 16) return 'embeddinggemma-2'
  return 'qwen3-embedding-0.6b'
}

/** 构造 GPT-2 / Qwen3 ByteLevel BPE 字节到 Unicode 字符映射表（零外部依赖）。 */
function buildByteEncoder() {
  const bs = []
  for (let b = 33; b <= 126; b += 1) bs.push(b)
  for (let b = 161; b <= 172; b += 1) bs.push(b)
  for (let b = 174; b <= 255; b += 1) bs.push(b)
  const cs = [...bs]
  let n = 0
  for (let b = 0; b < 256; b += 1) {
    if (!bs.includes(b)) {
      bs.push(b)
      cs.push(256 + n)
      n += 1
    }
  }
  const map = new Array(256)
  for (let i = 0; i < bs.length; i += 1) {
    map[bs[i]] = String.fromCharCode(cs[i])
  }
  return map
}

const BYTE_ENCODER = buildByteEncoder()
const UTF8_ENCODER = new TextEncoder()

function resolveOrtEntry() {
  if (typeof import.meta.resolve === 'function') {
    try {
      return import.meta.resolve('onnxruntime-web')
    } catch {
      // 退回 createRequire（兼容旧 Electron）。
    }
  }
  const require = createRequire(import.meta.url)
  return pathToFileURL(require.resolve('onnxruntime-web')).href
}

/**
 * Node / Electron 子进程下安全加载 `onnxruntime-web` WASM CPU 运行时。
 * 与 `server/workshop-vision.js` 保持一致，避免 `cpu` EP 或文件路径 URL 解析崩溃。
 */
export async function loadOrtWasmRuntime() {
  const ort = await import('onnxruntime-web')
  const entry = resolveOrtEntry()
  const dist = dirname(fileURLToPath(entry))
  ort.env.wasm.numThreads = 1
  ort.env.wasm.proxy = false
  ort.env.wasm.wasmPaths = {
    mjs: pathToFileURL(join(dist, 'ort-wasm-simd-threaded.mjs')).href,
    wasm: pathToFileURL(join(dist, 'ort-wasm-simd-threaded.wasm')).href,
  }
  return ort
}

/**
 * 极简 HuggingFace `tokenizer.json` 编码器（支持 Unigram / WordPiece / BPE，零外部依赖）。
 * - 启用 NFKC 归一化与按 Unicode code point 切分（不劈断代理对）；
 * - 正确保留 `score === 0` 的 Unigram log-prob；
 * - WordPiece 遵循 BERT 规范：词内任一子串未命中则整词退化为 `[UNK]`；
 * - BPE 支持 ByteLevel（Qwen3-Embedding-0.6B）与 SentencePiece-BPE（EmbeddingGemma 2），
 *   兼容 string (`"a b"`) 与 array (`["a", "b"]`) 两种 merges 格式。
 */
export function loadTokenizerFromJson(json) {
  const model = json?.model || {}
  const type =
    model.type ||
    (Array.isArray(model.merges) ? 'BPE' : Array.isArray(model.vocab) ? 'Unigram' : 'WordPiece')
  const vocab = new Map()
  const scores = new Map()
  const bpeRanks = new Map()
  let maxTokenLen = 16

  if (Array.isArray(model.vocab)) {
    for (let i = 0; i < model.vocab.length; i += 1) {
      const entry = model.vocab[i]
      if (Array.isArray(entry) && typeof entry[0] === 'string') {
        const piece = entry[0]
        const rawScore = Number(entry[1])
        vocab.set(piece, i)
        scores.set(piece, Number.isFinite(rawScore) ? rawScore : -10)
        const cpLen = Array.from(piece).length
        if (cpLen > maxTokenLen && cpLen <= 64) maxTokenLen = cpLen
      }
    }
  } else if (model.vocab && typeof model.vocab === 'object') {
    for (const [token, id] of Object.entries(model.vocab)) {
      vocab.set(token, Number(id))
    }
  }

  if (Array.isArray(model.merges)) {
    for (let i = 0; i < model.merges.length; i += 1) {
      const entry = model.merges[i]
      if (typeof entry === 'string') {
        bpeRanks.set(entry, i)
      } else if (Array.isArray(entry) && entry.length >= 2) {
        bpeRanks.set(`${entry[0]} ${entry[1]}`, i)
      }
    }
  }

  for (const added of Array.isArray(json?.added_tokens) ? json.added_tokens : []) {
    if (added && typeof added.content === 'string' && Number.isInteger(added.id)) {
      vocab.set(added.content, added.id)
    }
  }

  const clsId = vocab.get('<s>') ?? vocab.get('[CLS]') ?? vocab.get('<bos>') ?? 0
  const sepId =
    vocab.get('</s>') ??
    vocab.get('[SEP]') ??
    vocab.get('<|endoftext|>') ??
    vocab.get('<eos>') ??
    2
  const unkId = vocab.get('<unk>') ?? vocab.get('[UNK]') ?? Number(model.unk_id ?? 3)
  const spPrefix = '\u2581'
  const usesByteLevel =
    type === 'BPE' &&
    (json?.pre_tokenizer?.type === 'ByteLevel' ||
      (Array.isArray(json?.pre_tokenizer?.pretokenizers) &&
        json.pre_tokenizer.pretokenizers.some((p) => p?.type === 'ByteLevel')) ||
      vocab.has('\u0120'))

  function encodeUnigramWord(word) {
    const chars = Array.from(spPrefix + word)
    const n = chars.length
    const best = new Float64Array(n + 1).fill(-Infinity)
    const back = new Int32Array(n + 1).fill(-1)
    const tokId = new Int32Array(n + 1).fill(unkId)
    best[0] = 0
    for (let i = 0; i < n; i += 1) {
      if (best[i] === -Infinity) continue
      const maxEnd = Math.min(n, i + maxTokenLen)
      let sub = ''
      for (let j = i + 1; j <= maxEnd; j += 1) {
        sub += chars[j - 1]
        const id = vocab.get(sub)
        if (id === undefined) continue
        const sc = best[i] + (scores.get(sub) ?? -10)
        if (sc > best[j]) {
          best[j] = sc
          back[j] = i
          tokId[j] = id
        }
      }
      // 始终保留单 code point `<unk>` 兜底转移，防止长前缀匹配后陷入 -Infinity 死路。
      if (best[i] - 20 > best[i + 1]) {
        best[i + 1] = best[i] - 20
        back[i + 1] = i
        tokId[i + 1] = unkId
      }
    }
    const ids = []
    let cur = n
    while (cur > 0) {
      ids.push(tokId[cur])
      cur = back[cur] >= 0 ? back[cur] : cur - 1
    }
    ids.reverse()
    return ids
  }

  function encodeWordPieceWord(word) {
    if (vocab.has(word)) return [vocab.get(word)]
    const chars = Array.from(word)
    const ids = []
    let start = 0
    while (start < chars.length) {
      let end = chars.length
      let found = -1
      while (start < end) {
        const piece = (start > 0 ? '##' : '') + chars.slice(start, end).join('')
        if (vocab.has(piece)) {
          found = vocab.get(piece)
          break
        }
        end -= 1
      }
      if (found < 0) {
        return [unkId]
      }
      ids.push(found)
      start = end
    }
    return ids
  }

  function applyBpeMerges(symbols) {
    let word = symbols
    while (word.length > 1) {
      let bestIdx = -1
      let bestRank = Infinity
      for (let i = 0; i < word.length - 1; i += 1) {
        const rank = bpeRanks.get(`${word[i]} ${word[i + 1]}`)
        if (rank !== undefined && rank < bestRank) {
          bestRank = rank
          bestIdx = i
        }
      }
      if (bestIdx < 0) break
      const merged = `${word[bestIdx]}${word[bestIdx + 1]}`
      const next = []
      for (let i = 0; i < word.length; i += 1) {
        if (i === bestIdx) {
          next.push(merged)
          i += 1
        } else {
          next.push(word[i])
        }
      }
      word = next
    }
    return word
  }

  function encodeBpePiece(piece) {
    let symbols
    if (usesByteLevel) {
      const bytes = UTF8_ENCODER.encode(piece)
      symbols = Array.from(bytes, (b) => BYTE_ENCODER[b])
    } else {
      symbols = Array.from(piece)
    }
    const merged = applyBpeMerges(symbols)
    return merged.map((tok) => vocab.get(tok) ?? unkId)
  }

  function encode(text, maxLength = 128) {
    const clean = String(text ?? '')
      .normalize('NFKC')
      .trim()
      .replace(/\s+/g, ' ')
    if (type === 'BPE') {
      const ids = []
      const hasBos = vocab.has('<bos>') || vocab.has('<s>')
      if (hasBos) ids.push(clsId)
      if (clean) {
        const chunks = usesByteLevel
          ? clean.match(/ ?[^\s]+/g) || []
          : clean.split(' ').map((w) => spPrefix + w)
        for (const chunk of chunks) {
          const pieceIds = encodeBpePiece(chunk)
          for (const id of pieceIds) {
            if (ids.length >= maxLength - 1) break
            ids.push(id)
          }
          if (ids.length >= maxLength - 1) break
        }
      }
      ids.push(sepId)
      const attentionMask = new Array(ids.length).fill(1)
      return { inputIds: ids, attentionMask }
    }
    const ids = [clsId]
    if (clean) {
      const words =
        type === 'WordPiece'
          ? clean.toLowerCase().match(/[\u4e00-\u9fff]|[a-z0-9]+|[^\s]/g) || []
          : clean.split(' ')
      for (const word of words) {
        const pieceIds = type === 'WordPiece' ? encodeWordPieceWord(word) : encodeUnigramWord(word)
        for (const id of pieceIds) {
          if (ids.length >= maxLength - 1) break
          ids.push(id)
        }
        if (ids.length >= maxLength - 1) break
      }
    }
    ids.push(sepId)
    const attentionMask = new Array(ids.length).fill(1)
    return { inputIds: ids, attentionMask }
  }

  return { type, vocabSize: vocab.size, encode }
}

/**
 * 按模型池化策略（`mean` / `cls` / `last_token`）把 `[1, seq, hiddenDims]` 隐藏态压成 L2 归一化句向量。
 * 支持 MRL（Matryoshka Representation Learning）维度裁剪（`targetDims < hiddenDims`）。
 */
export function poolHiddenState(
  hiddenData,
  seqLen,
  hiddenDims,
  attentionMask,
  pooling = 'mean',
  targetDims = hiddenDims,
) {
  const outDims = Math.max(1, Math.min(hiddenDims, Number(targetDims) || hiddenDims))
  if (pooling === 'cls') {
    const cls = new Float32Array(outDims)
    for (let d = 0; d < outDims; d += 1) cls[d] = hiddenData[d]
    return l2Normalize(cls)
  }
  if (pooling === 'last_token') {
    let lastIdx = seqLen - 1
    for (let t = seqLen - 1; t >= 0; t -= 1) {
      if (attentionMask[t]) {
        lastIdx = t
        break
      }
    }
    const base = Math.max(0, lastIdx) * hiddenDims
    const last = new Float32Array(outDims)
    for (let d = 0; d < outDims; d += 1) last[d] = hiddenData[base + d]
    return l2Normalize(last)
  }
  const pooled = new Float32Array(outDims)
  let validTokens = 0
  for (let t = 0; t < seqLen; t += 1) {
    if (!attentionMask[t]) continue
    validTokens += 1
    const base = t * hiddenDims
    for (let d = 0; d < outDims; d += 1) pooled[d] += hiddenData[base + d]
  }
  if (validTokens > 0) {
    const inv = 1 / validTokens
    for (let d = 0; d < outDims; d += 1) pooled[d] *= inv
  }
  return l2Normalize(pooled)
}

/**
 * 创建 L2-A 语义检索实例。
 *
 * @param {{
 *   dataDir?: string,
 *   profile?: string,
 *   mirrorBase?: string,
 *   vectorsUrl?: string,
 *   vectorsMetaUrl?: string,
 *   shouldYield?: () => string | boolean,
 *   embedder?: (text: string) => Promise<Float32Array>,
 *   loadRuntime?: () => Promise<any>,
 *   createSession?: (bytes: Uint8Array, ort: any) => Promise<any>,
 *   fetchImpl?: typeof fetch,
 * }} [options]
 */
export function createSemanticEngine(options = {}) {
  const profileSpec = SEMANTIC_PROFILES[options.profile] || SEMANTIC_PROFILES[DEFAULT_PROFILE]
  const baseDir = options.dataDir
    ? join(options.dataDir, 'prompt-engine', 'l2a', profileSpec.id)
    : join(
        process.env.AIGC_STUDIO_DATA_DIR || join(ROOT, '.cache'),
        'prompt-engine',
        'l2a',
        profileSpec.id,
      )
  const resolveMirrorBase = () => {
    const raw =
      typeof options.mirrorBase === 'function'
        ? options.mirrorBase()
        : options.mirrorBase || process.env.HF_ENDPOINT || DEFAULT_MIRROR
    return String(raw || DEFAULT_MIRROR).replace(/\/+$/, '')
  }
  const shouldYieldFn = typeof options.shouldYield === 'function' ? options.shouldYield : () => false
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const runtimeLoader = options.loadRuntime || loadOrtWasmRuntime
  const autoResumeMs = Number.isFinite(options.autoResumeMs) ? options.autoResumeMs : 5000

  let state = 'idle'
  let pausedReason = ''
  let lastError = ''
  let errorUntil = 0
  let progress = 0
  let manualPaused = false
  let activeDownload = null
  let autoResumeTimer = null
  let loadFlight = null
  let runtimePromise = null
  let inferenceTail = Promise.resolve()
  let session = null
  let tokenizer = null
  let vectorIndex = null
  const queryCache = new Map()

  const paths = {
    dir: baseDir,
    model: join(baseDir, 'model_quantized.onnx'),
    tokenizer: join(baseDir, 'tokenizer.json'),
    vectors: join(baseDir, 'tag-vectors.v1.bin'),
    meta: join(baseDir, 'tag-vectors.meta.json'),
  }

  function hasLocalAssets() {
    if (options.embedder) return existsSync(paths.vectors)
    return existsSync(paths.model) && existsSync(paths.tokenizer) && existsSync(paths.vectors)
  }

  /** 串行化 WASM `session.run`，防止并发触发 `Session already started`。 */
  async function exclusive(task) {
    const previous = inferenceTail
    let release
    inferenceTail = new Promise((resolve) => {
      release = resolve
    })
    await previous.catch(() => {})
    try {
      return await task()
    } finally {
      release()
    }
  }

  async function validateMeta(parsed, opts = {}) {
    if (Number.isInteger(opts.expectedCount) && opts.expectedCount > 0 && parsed.count !== opts.expectedCount) {
      log.warn(
        `semantic_vectors_count_mismatch actual=${parsed.count} expected=${opts.expectedCount}`,
      )
      return false
    }
    if (opts.expectedHash && existsSync(paths.meta)) {
      try {
        const meta = JSON.parse(await readFile(paths.meta, 'utf8'))
        if (meta?.partial) {
          log.warn('semantic_vectors_partial_rejected')
          return false
        }
        if (meta?.lexiconHash && meta.lexiconHash !== opts.expectedHash) {
          log.warn(
            `semantic_vectors_hash_mismatch actual=${meta.lexiconHash} expected=${opts.expectedHash}`,
          )
          return false
        }
      } catch {
        log.warn(`semantic_meta_unreadable path=${paths.meta}`)
        return false
      }
    }
    return true
  }

  async function ensureLoaded(opts = {}) {
    if (vectorIndex && (options.embedder || (tokenizer && session))) {
      state = 'ready'
      return true
    }
    if (Date.now() < errorUntil) return false
    if (loadFlight) return loadFlight

    loadFlight = (async () => {
      try {
        if (!vectorIndex && existsSync(paths.vectors)) {
          const buf = await readFile(paths.vectors)
          const parsed = parseVectorIndex(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
          if (parsed && parsed.dims === profileSpec.dims && (await validateMeta(parsed, opts))) {
            vectorIndex = parsed
          } else {
            log.warn(`semantic_vectors_invalid path=${paths.vectors}`)
          }
        }
        if (!vectorIndex) return false
        if (options.embedder) {
          state = 'ready'
          return true
        }
        if (!tokenizer && existsSync(paths.tokenizer)) {
          tokenizer = loadTokenizerFromJson(JSON.parse(await readFile(paths.tokenizer, 'utf8')))
        }
        if (!session && existsSync(paths.model)) {
          runtimePromise = runtimePromise || runtimeLoader()
          const ort = await runtimePromise
          const modelBytes = await readFile(paths.model)
          session = options.createSession
            ? await options.createSession(modelBytes, ort)
            : await ort.InferenceSession.create(modelBytes, { executionProviders: ['wasm'] })
        }
        if (vectorIndex && tokenizer && session) {
          state = 'ready'
          return true
        }
        return false
      } catch (error) {
        lastError = String(error?.message || error)
        errorUntil = Date.now() + ERROR_COOLDOWN_MS
        log.warn(`semantic_load_failed error=${lastError}`)
        return false
      } finally {
        loadFlight = null
      }
    })()
    return loadFlight
  }

  async function embedQuery(text) {
    const key = String(text ?? '').trim()
    if (!key) return null
    if (queryCache.has(key)) {
      const cached = queryCache.get(key)
      queryCache.delete(key)
      queryCache.set(key, cached)
      return cached
    }
    let vec = null
    if (options.embedder) {
      vec = l2Normalize(await options.embedder(key))
    } else if (session && tokenizer) {
      vec = await exclusive(async () => {
        runtimePromise = runtimePromise || runtimeLoader()
        const ort = await runtimePromise
        const { inputIds, attentionMask } = tokenizer.encode(`${profileSpec.queryPrefix}${key}`)
        const seqLen = inputIds.length
        const feeds = {
          input_ids: new ort.Tensor('int64', BigInt64Array.from(inputIds, BigInt), [1, seqLen]),
          attention_mask: new ort.Tensor(
            'int64',
            BigInt64Array.from(attentionMask, BigInt),
            [1, seqLen],
          ),
        }
        if (Array.isArray(session.inputNames) && session.inputNames.includes('token_type_ids')) {
          feeds.token_type_ids = new ort.Tensor('int64', new BigInt64Array(seqLen), [1, seqLen])
        }
        const out = await session.run(feeds)
        if (out.sentence_embedding && out.sentence_embedding.data?.length) {
          const raw = out.sentence_embedding.data
          const outDims = Math.min(raw.length, profileSpec.dims)
          const sliced = new Float32Array(outDims)
          for (let d = 0; d < outDims; d += 1) sliced[d] = raw[d]
          return l2Normalize(sliced)
        }
        const hidden = out.last_hidden_state || Object.values(out)[0]
        const hiddenDims =
          seqLen > 0 && hidden.data?.length
            ? Math.floor(hidden.data.length / seqLen)
            : profileSpec.nativeDims || profileSpec.dims
        return poolHiddenState(
          hidden.data,
          seqLen,
          hiddenDims,
          attentionMask,
          profileSpec.pooling,
          profileSpec.dims,
        )
      })
    }
    if (vec) {
      queryCache.set(key, vec)
      if (queryCache.size > QUERY_CACHE_LIMIT) {
        const oldest = queryCache.keys().next().value
        queryCache.delete(oldest)
      }
    }
    return vec
  }

  async function writeChunkWithBackpressure(writer, chunk) {
    if (!writer.write(chunk)) {
      await new Promise((resolve, reject) => {
        const onDrain = () => {
          writer.off('error', onError)
          resolve()
        }
        const onError = (err) => {
          writer.off('drain', onDrain)
          reject(err)
        }
        writer.once('drain', onDrain)
        writer.once('error', onError)
      })
    }
  }

  async function downloadFileResumable(url, destPath, onBytes, allowRetry416 = true) {
    await mkdir(dirname(destPath), { recursive: true })
    const partPath = `${destPath}.part`
    let existingBytes = existsSync(partPath) ? statSync(partPath).size : 0
    const headers = existingBytes > 0 ? { Range: `bytes=${existingBytes}-` } : {}
    const response = await fetchImpl(url, { headers })

    // 416 表示本地 .part 与远端大小不一致或已损坏，删除后整包重下，绝不盲目 rename。
    if (response.status === 416 && allowRetry416) {
      await rm(partPath, { force: true })
      return downloadFileResumable(url, destPath, onBytes, false)
    }
    if (!response.ok && response.status !== 206) {
      throw new Error(`HTTP ${response.status} downloading ${url}`)
    }
    if (response.status === 200 && existingBytes > 0) {
      existingBytes = 0
      await rm(partPath, { force: true })
    }
    const total = Number(response.headers?.get?.('content-length') || 0) + existingBytes
    const writer = createWriteStream(partPath, { flags: existingBytes > 0 ? 'a' : 'w' })
    let writerError = null
    writer.on('error', (err) => {
      writerError = err
    })
    let received = existingBytes
    let paused = false

    try {
      const reader = response.body?.getReader?.()
      if (!reader) {
        const arr = new Uint8Array(await response.arrayBuffer())
        await writeChunkWithBackpressure(writer, arr)
        received += arr.byteLength
        onBytes(received, total || received)
      } else {
        while (true) {
          const yieldHit = manualPaused ? 'manual_pause' : shouldYieldFn()
          if (yieldHit) {
            pausedReason = typeof yieldHit === 'string' ? yieldHit : 'gpu_or_model_busy'
            state = 'paused'
            paused = true
            await reader.cancel().catch(() => {})
            break
          }
          const { done, value } = await reader.read()
          if (done) break
          if (value && value.byteLength > 0) {
            await writeChunkWithBackpressure(writer, value)
            received += value.byteLength
            onBytes(received, total)
          }
        }
      }
    } finally {
      await new Promise((resolve) => {
        if (writer.destroyed || writerError) {
          resolve()
          return
        }
        writer.once('close', resolve)
        writer.once('error', resolve)
        writer.end()
      })
    }

    if (writerError) throw writerError
    if (paused) return { completed: false, paused: true }
    await rename(partPath, destPath)
    return { completed: true }
  }

  function clearAutoResumeTimer() {
    if (autoResumeTimer !== null) {
      clearTimeout(autoResumeTimer)
      autoResumeTimer = null
    }
  }

  /** 非手动让路暂停时，定时检查是否空闲并自动恢复下载。 */
  function scheduleAutoResume() {
    clearAutoResumeTimer()
    if (manualPaused || autoResumeMs <= 0) return
    autoResumeTimer = setTimeout(() => {
      autoResumeTimer = null
      if (manualPaused || state !== 'paused') return
      if (shouldYieldFn()) {
        scheduleAutoResume()
        return
      }
      void startBackgroundDownload().catch(() => {})
    }, autoResumeMs)
    if (typeof autoResumeTimer?.unref === 'function') autoResumeTimer.unref()
  }

  async function startBackgroundDownload() {
    if (activeDownload) return activeDownload
    clearAutoResumeTimer()
    manualPaused = false
    pausedReason = ''
    lastError = ''

    if (hasLocalAssets()) {
      state = 'loading'
      await ensureLoaded()
      if (state === 'loading') state = 'idle'
      return status()
    }

    const yieldNow = shouldYieldFn()
    if (yieldNow) {
      state = 'paused'
      pausedReason = typeof yieldNow === 'string' ? yieldNow : 'gpu_or_model_busy'
      scheduleAutoResume()
      return status()
    }

    state = 'downloading'
    activeDownload = (async () => {
      try {
        const base = resolveMirrorBase()
        const targets = [
          {
            url: `${base}/${profileSpec.repo}/resolve/main/${profileSpec.files.tokenizer}`,
            dest: paths.tokenizer,
          },
          {
            url: `${base}/${profileSpec.repo}/resolve/main/${profileSpec.files.model}`,
            dest: paths.model,
          },
        ]
        if (options.vectorsUrl) {
          targets.push({ url: options.vectorsUrl, dest: paths.vectors })
        }
        if (options.vectorsMetaUrl) {
          targets.push({ url: options.vectorsMetaUrl, dest: paths.meta })
        }
        for (let i = 0; i < targets.length; i += 1) {
          const item = targets[i]
          if (existsSync(item.dest)) continue
          const res = await downloadFileResumable(item.url, item.dest, (got, total) => {
            const fileFrac = total > 0 ? Math.min(1, got / total) : 0
            progress = Number(((i + fileFrac) / targets.length).toFixed(3))
          })
          if (res.paused) {
            if (!manualPaused) scheduleAutoResume()
            return status()
          }
        }
        progress = 1
        if (hasLocalAssets()) {
          state = 'loading'
          await ensureLoaded()
          if (state === 'loading') state = 'idle'
        } else {
          state = 'idle'
        }
        return status()
      } catch (error) {
        lastError = String(error?.message || error)
        state = 'error'
        log.warn(`semantic_download_failed error=${lastError}`)
        return status()
      } finally {
        activeDownload = null
      }
    })()
    return activeDownload
  }

  function pause(reason = 'manual_pause') {
    clearAutoResumeTimer()
    manualPaused = true
    pausedReason = reason
    if (state === 'downloading') state = 'paused'
  }

  async function resume() {
    clearAutoResumeTimer()
    manualPaused = false
    pausedReason = ''
    // 等旧下载流彻底退出并清空 activeDownload 后再重新启动，消除 pause→resume 竞态。
    if (activeDownload) {
      await activeDownload.catch(() => {})
    }
    if (state === 'paused' || state === 'error' || state === 'idle') {
      return startBackgroundDownload()
    }
    return status()
  }

  async function clear() {
    clearAutoResumeTimer()
    manualPaused = true
    await activeDownload?.catch(() => {})
    await loadFlight?.catch(() => {})
    queryCache.clear()
    vectorIndex = null
    tokenizer = null
    if (session && typeof session.release === 'function') {
      await session.release().catch(() => {})
    }
    session = null
    for (const file of [
      paths.model,
      `${paths.model}.part`,
      paths.tokenizer,
      `${paths.tokenizer}.part`,
      paths.vectors,
      `${paths.vectors}.part`,
      paths.meta,
      `${paths.meta}.part`,
    ]) {
      await rm(file, { force: true }).catch(() => {})
    }
    progress = 0
    pausedReason = ''
    lastError = ''
    errorUntil = 0
    state = 'idle'
    return status()
  }

  /**
   * 执行语义检索；资源未就绪或让路时立刻返回空数组，绝不阻塞 L1。
   */
  async function search(query, opts = {}) {
    const yieldHit = shouldYieldFn()
    if (yieldHit && state !== 'ready') return []
    if (!vectorIndex && !hasLocalAssets()) return []
    const ok = await ensureLoaded({
      expectedHash: opts.expectedHash,
      expectedCount: opts.expectedCount,
    })
    if (!ok || !vectorIndex) return []
    const vec = await embedQuery(query)
    if (!vec) return []
    return searchVectorIndex(vectorIndex, vec, {
      limit: opts.limit ?? 24,
      minScore: opts.minScore ?? 0.25,
    })
  }

  function status() {
    const ready =
      state === 'ready' ||
      (vectorIndex !== null && (Boolean(options.embedder) || Boolean(session)))
    const recommendedProfile = selectDefaultSemanticProfile()
    return {
      state: ready ? 'ready' : state,
      ready,
      profile: profileSpec.id,
      recommendedProfile,
      modelId: profileSpec.repo,
      dims: profileSpec.dims,
      sizeMb: profileSpec.sizeMb ?? 118,
      pooling: profileSpec.pooling,
      vectorsCount: vectorIndex ? vectorIndex.count : 0,
      hasLocalAssets: hasLocalAssets(),
      progress,
      pausedReason,
      error: lastError,
      profiles: Object.values(SEMANTIC_PROFILES).map((p) => ({
        id: p.id,
        repo: p.repo,
        dims: p.dims,
        sizeMb: p.sizeMb,
        minRamGb: p.minRamGb,
        tier: p.tier,
      })),
    }
  }

  async function dispose() {
    clearAutoResumeTimer()
    manualPaused = true
    await activeDownload?.catch(() => {})
    await loadFlight?.catch(() => {})
    queryCache.clear()
    vectorIndex = null
    tokenizer = null
    if (session && typeof session.release === 'function') {
      await session.release().catch(() => {})
    }
    session = null
    state = 'idle'
  }

  return {
    paths,
    ensureLoaded,
    startBackgroundDownload,
    pause,
    resume,
    clear,
    search,
    status,
    dispose,
  }
}

let defaultEngine = null
let activeProfileId = null

/** 获取宿主单例 L2-A 引擎（测试可通过 deps.semanticEngine 注入隔离实例）。 */
export function getSemanticEngine() {
  if (!defaultEngine) {
    defaultEngine = createSemanticEngine({
      profile: activeProfileId || selectDefaultSemanticProfile(),
    })
  }
  return defaultEngine
}

/** 切换宿主单例 L2-A 语义底座档位（释放旧会话并切换到新 profile）。 */
export async function selectSemanticProfile(profileId) {
  if (!SEMANTIC_PROFILES[profileId]) return null
  activeProfileId = profileId
  if (defaultEngine) {
    await defaultEngine.dispose()
  }
  defaultEngine = createSemanticEngine({ profile: profileId })
  return defaultEngine
}

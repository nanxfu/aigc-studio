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

import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, readFileSync, statSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { totalmem } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  l2Normalize,
  parseVectorIndex,
  quantizeInt8,
  searchVectorIndex,
  serializeVectorIndex,
} from '../../shared/tag-semantic.js'
import { BUILTIN_SEMANTIC_PROFILE, resolveBundledModelsDir } from '../builtin-models.js'
import { resolveAssetDownloadUrls } from '../local-gpu/assets.js'
import { createLogger } from '../log.js'
import { httpStream } from '../net-stream.js'

const log = createLogger({ scope: 'prompt-semantic' })
const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

export const SEMANTIC_PROFILES = Object.freeze({
  'qwen3-embedding-0.6b': {
    id: 'qwen3-embedding-0.6b',
    // 必须用官方直转仓库 onnx-community/Qwen3-Embedding-0.6B-ONNX；
    // 旧的 Qwen3-Embedding-0.6B-INT8-ONNX 是对第三方 INT8 的二次量化，向量空间已崩塌。
    repo: 'onnx-community/Qwen3-Embedding-0.6B-ONNX',
    dims: 768,
    nativeDims: 1024,
    pooling: 'last_token',
    sizeMb: 614,
    minRamGb: 16,
    tier: 'high',
    queryPrefix:
      'Instruct: Given a prompt description, retrieve relevant image generation tags\nQuery: ',
    passagePrefix: '',
    files: {
      model: 'onnx/model_quantized.onnx',
      tokenizer: 'tokenizer.json',
    },
    prebuiltVectors: {
      repo: 'nanxfu/aigc-studio-prompt-assets',
      revision: 'd2342644b5b641f0f6c8e042de3a68db529014ea',
      vectors: 'l2a/qwen3-embedding-0.6b/tag-vectors.v1.bin',
      meta: 'l2a/qwen3-embedding-0.6b/tag-vectors.meta.json',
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
const VECTOR_STATUS_FILE = 'tag-vectors.state.json'
const VECTOR_LEXICON_PATH = join(ROOT, 'shared/data/tag-lexicon.v1.json')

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

let cachedNodeOrt
let probedNodeOrt = false

async function tryLoadOrtNode() {
  if (probedNodeOrt) return cachedNodeOrt
  probedNodeOrt = true
  try {
    cachedNodeOrt = await import('onnxruntime-node')
  } catch {
    cachedNodeOrt = null
  }
  return cachedNodeOrt
}

/**
 * 优先加载原生 `onnxruntime-node`（支持空闲 DirectML/CoreML GPU 与 0 显存多线程 CPU 退路），
 * 缺失时静默回退到 `onnxruntime-web` 单线程 WASM。
 */
export async function loadOrtRuntime({ preferGpu = false } = {}) {
  const nodeOrt = await tryLoadOrtNode()
  if (nodeOrt) {
    if (preferGpu) {
      const eps =
        process.platform === 'win32'
          ? ['dml', 'cpu']
          : process.platform === 'darwin'
            ? ['coreml', 'cpu']
            : ['cuda', 'cpu']
      return { ort: nodeOrt, executionProviders: eps, backend: 'gpu', native: true }
    }
    return { ort: nodeOrt, executionProviders: ['cpu'], backend: 'native-cpu', native: true }
  }
  const wasmOrt = await loadOrtWasmRuntime()
  return { ort: wasmOrt, executionProviders: ['wasm'], backend: 'wasm', native: false }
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
  const addedTokens = Array.isArray(json?.added_tokens) ? json.added_tokens.filter((t) => t && typeof t.content === 'string') : []
  const bosAdded = addedTokens.find((t) => t.content === '<bos>')
  const eosAdded = addedTokens.find((t) => t.content === '<eos>')
  // tokenizers 的 `post_processor.single` 才是 BOS / EOS 的最终口径：
  // FG-CLIP2 只在序列末尾追加 `<eos>`，而 Qwen3 / BGE 的模板又不相同。
  // 有些导出把 `TemplateProcessing` 包在 `Sequence.processors[]` 里（Qwen3 Embedding），
  // 有些是顶层直接给 `single`（FG-CLIP / SigLIP）。两种都展开成同一份模板。
  const postProcessor = json?.post_processor
  const postProcessorList =
    postProcessor?.type === 'Sequence' && Array.isArray(postProcessor.processors)
      ? postProcessor.processors
      : [postProcessor]
  const templateProcessor = postProcessorList.find(
    (item) => item?.type === 'TemplateProcessing' && Array.isArray(item.single),
  )
  const postTemplate = templateProcessor ? templateProcessor.single : null
  const postSpecialTokens =
    postTemplate && templateProcessor?.special_tokens && typeof templateProcessor.special_tokens === 'object'
      ? templateProcessor.special_tokens
      : {}

  function resolvePostSpecialId(item) {
    const name = typeof item?.SpecialToken?.id === 'string' ? item.SpecialToken.id : ''
    const spec = name ? postSpecialTokens[name] : null
    if (spec && Array.isArray(spec.ids) && spec.ids.length > 0) {
      return Number(spec.ids[0])
    }
    if (name && vocab.has(name)) return vocab.get(name)
    return -1
  }
  const usesByteLevel =
    type === 'BPE' &&
    (json?.pre_tokenizer?.type === 'ByteLevel' ||
      (Array.isArray(json?.pre_tokenizer?.pretokenizers) &&
        json.pre_tokenizer.pretokenizers.some((p) => p?.type === 'ByteLevel')) ||
      // 某些 SigLIP / SentencePiece 词表同时含 `Ġ` 与 `▁`；此时以 `▁` 为准，
      // 否则会把正常的 SentencePiece-BPE 误走 GPT-2 ByteLevel 路径。
      (vocab.has('\u0120') && !vocab.has(spPrefix)))
  // SentencePiece-BPE 的常见形态：normalizer 把空格统一替换为 `▁`，没有 pre_tokenizer，
  // 整段文本作为一条符号序列做 BPE（FG-CLIP2 的 tokenizer.json 就是这种）。
  const spaceReplace =
    json?.normalizer?.type === 'Replace' &&
    json?.normalizer?.pattern?.String === ' ' &&
    typeof json?.normalizer?.content === 'string'
      ? json.normalizer.content
      : ''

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
      // `post_processor` 存在时严格按它拼接：FG-CLIP2 只有 EOS，Qwen3 有 BOS + EOS。
      // 没有模板时退回旧行为（词表有 `<bos>` 就写 BOS），兼容早期手写 tokenizer 构造。
      const postBefores = []
      const postAfters = []
      if (postTemplate) {
        let afterSequence = false
        for (const item of postTemplate) {
          if (item && Object.hasOwn(item, 'Sequence')) {
            afterSequence = true
            continue
          }
          const id = resolvePostSpecialId(item)
          if (id < 0) continue
          if (afterSequence) postAfters.push(id)
          else postBefores.push(id)
        }
      } else {
        const hasBos = vocab.has('<bos>') || vocab.has('<s>')
        if (hasBos) postBefores.push(bosAdded && Number.isInteger(bosAdded.id) ? bosAdded.id : clsId)
        postAfters.push(eosAdded && Number.isInteger(eosAdded.id) ? eosAdded.id : sepId)
      }
      ids.push(...postBefores)
      if (clean) {
        // SentencePiece-BPE：先把空格替换成 `▁`，再整段做 BPE（与 tokenizers 的 normalizer 一致）。
        const normalized = spaceReplace ? clean.split(' ').join(spaceReplace) : clean
        // ByteLevel（Qwen3）：空格只附着在 ASCII 单词前，不能与汉字首字节粘连，
        // 否则 `" 肌肉"` 会把空格 `Ġ` 与汉字首字节错拼成垃圾 token 8908，把中文切碎。
        const chunks = usesByteLevel
          ? clean.match(/ ?[A-Za-z0-9']+|[\u4e00-\u9fff]+| ?[^\sA-Za-z0-9'\u4e00-\u9fff]+| +/g) || []
          : spaceReplace
            ? [normalized]
            : clean.split(' ').map((w) => spPrefix + w)
        for (const chunk of chunks) {
          const pieceIds = encodeBpePiece(chunk)
          for (const id of pieceIds) {
            if (ids.length >= maxLength - postAfters.length) break
            ids.push(id)
          }
          if (ids.length >= maxLength - postAfters.length) break
        }
      }
      ids.push(...postAfters)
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
  const resolveWritableRoot = () => {
    const raw = typeof options.dataDir === 'function' ? options.dataDir() : options.dataDir
    return raw
      ? join(raw, 'prompt-engine', 'l2a')
      : join(process.env.AIGC_STUDIO_DATA_DIR || join(ROOT, '.cache'), 'prompt-engine', 'l2a')
  }
  const dataRoot = resolveWritableRoot()
  const legacyDataRoot = options.legacyDataDir
    ? join(options.legacyDataDir, 'prompt-engine', 'l2a')
    : ''
  const bundledRoot = resolveBundledModelsDir(process.env, options.bundledDir || '')
  const bundledSemanticRoot = bundledRoot ? join(bundledRoot, 'semantic') : ''
  const activeProfilePath = join(dataRoot, 'active-profile.json')
  const legacyActiveProfilePath = legacyDataRoot ? join(legacyDataRoot, 'active-profile.json') : ''
  const persistedConfig = (() => {
    for (const candidate of [activeProfilePath, legacyActiveProfilePath].filter(Boolean)) {
      try {
        const parsed = JSON.parse(readFileSync(candidate, 'utf8'))
        return {
          profile: typeof parsed?.profile === 'string' ? parsed.profile : '',
          gpuAccel: Boolean(parsed?.gpuAccel),
        }
      } catch {}
    }
    return { profile: '', gpuAccel: false }
  })()
  const hasBundledProfile = (id) => {
    if (!bundledSemanticRoot || !id) return false
    const dir = join(bundledSemanticRoot, id)
    return existsSync(join(dir, 'model_quantized.onnx'))
      && existsSync(join(dir, 'tokenizer.json'))
      && existsSync(join(dir, 'tag-vectors.v1.bin'))
  }
  const persistedProfile = persistedConfig.profile
  const profileId =
    (SEMANTIC_PROFILES[options.profile] && options.profile) ||
    (SEMANTIC_PROFILES[persistedProfile] && persistedProfile) ||
    // 若随包内置了默认轻量档与预建向量，优先开箱即用（零下载、零首次建库等待）；
    // 用户仍可在设置中随时切换到 EmbeddingGemma 2 / Qwen3-0.6B。
    (hasBundledProfile(BUILTIN_SEMANTIC_PROFILE) ? BUILTIN_SEMANTIC_PROFILE : '') ||
    // 注入 embedder 的自定义引擎没有真实 ONNX 档位语义，沿用 384 维兼容档，
    // 避免测试 / 离线镜像里的 384 维向量被隐藏的“按内存推荐档”判成尺寸不匹配。
    (typeof options.embedder === 'function' ? DEFAULT_PROFILE : selectDefaultSemanticProfile())
  let profileSpec = SEMANTIC_PROFILES[profileId]
  let baseDir = join(dataRoot, profileSpec.id)
  const resolveMirrorBase = () => {
    const raw =
      typeof options.mirrorBase === 'function'
        ? options.mirrorBase()
        : options.mirrorBase || process.env.HF_ENDPOINT || DEFAULT_MIRROR
    return String(raw || DEFAULT_MIRROR).replace(/\/+$/, '')
  }
  const shouldYieldFn = typeof options.shouldYield === 'function' ? options.shouldYield : () => false
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const runtimeLoader = options.loadRuntime || null
  const autoResumeMs = Number.isFinite(options.autoResumeMs) ? options.autoResumeMs : 5000

  let state = 'idle'
  let pausedReason = ''
  let lastError = ''
  let errorUntil = 0
  let progress = 0
  let manualPaused = false
  let gpuAccel =
    typeof options.gpuAccel === 'boolean' ? options.gpuAccel : persistedConfig.gpuAccel
  let activeBackend = 'wasm'
  let activeDownload = null
  let autoResumeTimer = null
  let loadFlight = null
  let inferenceTail = Promise.resolve()
  let session = null
  let tokenizer = null
  let vectorIndex = null
  const queryCache = new Map()

  let paths = buildPaths()

  function hasAssetSetIn(dir) {
    if (!dir) return false
    if (options.embedder) return existsSync(join(dir, 'tag-vectors.v1.bin'))
    return existsSync(join(dir, 'model_quantized.onnx'))
      && existsSync(join(dir, 'tokenizer.json'))
      && existsSync(join(dir, 'tag-vectors.v1.bin'))
  }

  function buildPaths() {
    const writableDir = join(resolveWritableRoot(), profileSpec.id)
    const legacyDir = legacyDataRoot ? join(legacyDataRoot, profileSpec.id) : ''
    const bundledProfileDir = bundledSemanticRoot ? join(bundledSemanticRoot, profileSpec.id) : ''
    let effective = writableDir
    let source = 'writable'
    if (!hasAssetSetIn(writableDir)) {
      if (hasAssetSetIn(bundledProfileDir)) {
        effective = bundledProfileDir
        source = 'builtin'
      } else if (legacyDir && legacyDir !== writableDir && hasAssetSetIn(legacyDir)) {
        effective = legacyDir
        source = 'legacy'
      }
    }
    baseDir = effective
    return {
      dir: effective,
      writableDir,
      source,
      builtin: source === 'builtin',
      model: join(effective, 'model_quantized.onnx'),
      modelData: join(effective, 'model_quantized.onnx_data'),
      tokenizer: join(effective, 'tokenizer.json'),
      vectors: join(effective, 'tag-vectors.v1.bin'),
      meta: join(effective, 'tag-vectors.meta.json'),
      vectorState: join(writableDir, VECTOR_STATUS_FILE),
    }
  }

  function hasLocalAssets() {
    if (options.embedder) return existsSync(paths.vectors)
    return existsSync(paths.model) && existsSync(paths.tokenizer) && existsSync(paths.vectors)
  }

  function hasModelAssets() {
    return existsSync(paths.model) && existsSync(paths.tokenizer)
  }

  function hasVectorAssets() {
    return existsSync(paths.vectors)
  }

  /** 词库行数（与 `tools/build-tag-vectors.mjs` 共用同一份 `tag-lexicon.v1.json`）。 */
  async function readLexiconRows() {
    const raw = await readFile(VECTOR_LEXICON_PATH, 'utf8')
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  }

  /**
   * 用本机已加载的 ONNX 编码器把 30k 词库离线编码成 Int8 向量库。
   *
   * 与 `tools/build-tag-vectors.mjs` 的行为一致，但做两件事：
   *  - 每 512 行把进度写入 `tag-vectors.state.json`，崩溃 / 退出后可断点续跑；
   *  - 每批之间检查 `shouldYield()`，生图 / 下主模型时让路暂停（状态写 `paused`）。
   */
  let vectorBuildFlight = null
  let vectorBuildState = null

  async function readVectorBuildState() {
    if (vectorBuildState) return vectorBuildState
    try {
      const parsed = JSON.parse(await readFile(paths.vectorState, 'utf8'))
      if (parsed && typeof parsed === 'object' && Number.isInteger(parsed.nextRow)) {
        vectorBuildState = parsed
      }
    } catch {}
    return vectorBuildState
  }

  async function writeVectorBuildState(next) {
    vectorBuildState = next
    await mkdir(dirname(paths.vectorState), { recursive: true })
    await writeFile(paths.vectorState, `${JSON.stringify(next)}\n`, 'utf8')
  }

  async function buildVectorIndexInBackground() {
    if (vectorBuildFlight) return vectorBuildFlight
    if (options.embedder) return false
    if (!tokenizer || !session) {
      const loaded = await ensureLoaded()
      if (!loaded || !tokenizer || !session) return false
    }
    vectorBuildFlight = (async () => {
      try {
        const rows = await readLexiconRows()
        if (rows.length === 0) return false
        const dims = profileSpec.dims
        const flat = new Int8Array(rows.length * dims)
        const previous = await readVectorBuildState()
        let nextRow = previous && Number.isInteger(previous.nextRow)
          ? Math.max(0, Math.min(rows.length, previous.nextRow))
          : 0
        if (nextRow > 0) {
          // 断点续跑时重建已完成的 Int8 行，避免把半截 `.part` 当作完成品。
          const partialPath = `${paths.vectors}.progress.bin`
          if (existsSync(partialPath)) {
            const partial = await readFile(partialPath)
            const usable = Math.min(flat.byteLength, partial.byteLength)
            flat.set(new Int8Array(partial.buffer, partial.byteOffset, usable))
          }
        }
        // 与构建脚本同口径：`英文原词, 中文译名...`；词库行的中文在第 4 列。
        const passageOf = (row) => {
          const tag = String(row?.[0] ?? '').replace(/_/g, ' ').trim()
          const zh = Array.isArray(row?.[3]) ? row[3].filter(Boolean).slice(0, 4) : []
          const body = zh.length > 0 ? `${tag}, ${zh.join(', ')}` : tag
          return `${profileSpec.passagePrefix}${body}`
        }
        const rt = await resolveRuntime(wantGpuNow())
        const ort = rt.ort
        // 小步长让路（每 16 条检查一次 shouldYield/manualPaused），避免 Qwen3 单线程 WASM
        // 连续跑 256 条卡住几十秒；落盘断点仍保持每 512 行一次。
        const batch = 16
        while (nextRow < rows.length) {
          const yieldHit = manualPaused ? 'manual_pause' : shouldYieldFn()
          if (yieldHit) {
            pausedReason = typeof yieldHit === 'string' ? yieldHit : 'gpu_or_model_busy'
            state = 'paused'
            await writeFileAtomicPartial(flat, nextRow)
            await writeVectorBuildState({
              nextRow,
              total: rows.length,
              dims,
              state: 'paused',
              updatedAt: new Date().toISOString(),
            })
            if (!manualPaused) scheduleAutoResume()
            return false
          }
          const end = Math.min(rows.length, nextRow + batch)
          for (let row = nextRow; row < end; row += 1) {
            const { inputIds, attentionMask } = tokenizer.encode(passageOf(rows[row]))
            const seqLen = inputIds.length
            const feeds = buildEncoderFeeds(ort, session, inputIds, attentionMask)
            const fetches = selectEncoderFetches(session)
            const out = await exclusive(() => (fetches ? session.run(feeds, fetches) : session.run(feeds)))
            let vec
            if (out.sentence_embedding && out.sentence_embedding.data?.length) {
              const raw = out.sentence_embedding.data
              const outDims = Math.min(raw.length, dims)
              const sliced = new Float32Array(outDims)
              for (let d = 0; d < outDims; d += 1) sliced[d] = raw[d]
              vec = l2Normalize(sliced)
            } else {
              const hidden = out.last_hidden_state || Object.values(out)[0]
              const hiddenDims =
                seqLen > 0 && hidden.data?.length
                  ? Math.floor(hidden.data.length / seqLen)
                  : profileSpec.nativeDims || profileSpec.dims
              vec = poolHiddenState(
                hidden.data,
                seqLen,
                hiddenDims,
                attentionMask,
                profileSpec.pooling,
                dims,
              )
            }
            flat.set(quantizeInt8(vec), row * dims)
          }
          nextRow = end
          progress = Number((nextRow / rows.length).toFixed(3))
          if (nextRow % 512 === 0 || nextRow === rows.length) {
            await writeFileAtomicPartial(flat, nextRow)
            await writeVectorBuildState({
              nextRow,
              total: rows.length,
              dims,
              state: 'building',
              updatedAt: new Date().toISOString(),
            })
          }
        }
        const bin = serializeVectorIndex({ dims, vectors: flat, count: rows.length })
        const lexiconHash = createHash('sha256')
          .update(await readFile(VECTOR_LEXICON_PATH))
          .digest('hex')
          .slice(0, 16)
        await mkdir(baseDir, { recursive: true })
        await writeFile(paths.vectors, bin)
        await writeFile(
          paths.meta,
          `${JSON.stringify(
            {
              version: 1,
              profile: profileSpec.id,
              modelId: profileSpec.repo,
              dims,
              pooling: profileSpec.pooling,
              count: rows.length,
              partial: false,
              lexiconHash,
              builtAt: new Date().toISOString(),
            },
            null,
            2,
          )}\n`,
          'utf8',
        )
        await rm(`${paths.vectors}.progress.bin`, { force: true }).catch(() => {})
        await writeVectorBuildState({
          nextRow: rows.length,
          total: rows.length,
          dims,
          state: 'ready',
          updatedAt: new Date().toISOString(),
        })
        state = 'loading'
        await ensureLoaded()
        return true
      } catch (error) {
        lastError = String(error?.message || error)
        state = 'error'
        log.warn(`semantic_vector_build_failed error=${lastError}`)
        await writeVectorBuildState({
          nextRow: vectorBuildState?.nextRow ?? 0,
          total: vectorBuildState?.total ?? 0,
          dims: profileSpec.dims,
          state: 'error',
          error: lastError,
          updatedAt: new Date().toISOString(),
        }).catch(() => {})
        return false
      } finally {
        vectorBuildFlight = null
      }
    })()
    return vectorBuildFlight
  }

  async function writeFileAtomicPartial(flat, rowsDone) {
    if (rowsDone <= 0) return
    const partialPath = `${paths.vectors}.progress.bin`
    const tempPath = `${partialPath}.tmp`
    const byteLength = rowsDone * profileSpec.dims
    const bytes = Buffer.from(flat.buffer, flat.byteOffset, byteLength)
    await writeFile(tempPath, bytes)
    await rename(tempPath, partialPath)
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

  function buildEncoderFeeds(ort, sess, inputIds, attentionMask) {
    const seqLen = inputIds.length
    const feeds = {
      input_ids: new ort.Tensor('int64', BigInt64Array.from(inputIds, BigInt), [1, seqLen]),
      attention_mask: new ort.Tensor('int64', BigInt64Array.from(attentionMask, BigInt), [1, seqLen]),
    }
    const names = Array.isArray(sess?.inputNames) ? sess.inputNames : []
    if (names.includes('token_type_ids')) {
      feeds.token_type_ids = new ort.Tensor('int64', new BigInt64Array(seqLen), [1, seqLen])
    }
    // Qwen3-Embedding-0.6B 等 decoder-style ONNX 导出要求显式传入 position_ids（0..seqLen-1）。
    if (names.includes('position_ids')) {
      const pos = new BigInt64Array(seqLen)
      for (let i = 0; i < seqLen; i += 1) pos[i] = BigInt(i)
      feeds.position_ids = new ort.Tensor('int64', pos, [1, seqLen])
    }
    // 官方 onnx-community/Qwen3-Embedding-0.6B-ONNX 导出了 KV-cache 输入（past_key_values.*），
    // 单次句向量前向只需传 0 长度空张量 [1, num_kv_heads, 0, head_dim]。
    const metaList = Array.isArray(sess?.inputMetadata) ? sess.inputMetadata : []
    const metaByName = new Map(metaList.map((m) => [m.name, m]))
    for (const name of names) {
      if (!name.startsWith('past_key_values.')) continue
      const meta = metaByName.get(name)
      const shape = Array.isArray(meta?.shape)
        ? meta.shape.map((d, idx) => (typeof d === 'number' && d > 0 ? d : idx === 0 ? 1 : 0))
        : [1, 8, 0, 128]
      const dtype = meta?.type === 'float16' ? 'float16' : 'float32'
      feeds[name] = new ort.Tensor(dtype, dtype === 'float16' ? new Uint16Array(0) : new Float32Array(0), shape)
    }
    return feeds
  }

  /** 只拉取句向量/隐状态输出，跳过 Qwen3 导出的 56 个 KV-cache present.* 张量拷贝。 */
  function selectEncoderFetches(sess) {
    const outs = Array.isArray(sess?.outputNames) ? sess.outputNames : []
    if (outs.includes('sentence_embedding')) return ['sentence_embedding']
    if (outs.includes('last_hidden_state')) return ['last_hidden_state']
    return undefined
  }

  function wantGpuNow() {
    return gpuAccel && !shouldYieldFn()
  }

  async function resolveRuntime(preferGpu) {
    if (runtimeLoader) {
      const ort = await runtimeLoader({ preferGpu })
      return {
        ort,
        executionProviders: preferGpu ? ['dml', 'cpu'] : ['cpu'],
        backend: preferGpu ? 'gpu' : 'native-cpu',
        native: false,
      }
    }
    return loadOrtRuntime({ preferGpu })
  }

  async function openModelSession(preferGpu) {
    const rt = await resolveRuntime(preferGpu)
    if (options.createSession) {
      const modelBytes = await readFile(paths.model)
      const next = await options.createSession(modelBytes, rt.ort, {
        preferGpu,
        executionProviders: rt.executionProviders,
      })
      activeBackend = rt.backend
      return next
    }
    // 原生 onnxruntime-node 直接传文件路径可省去一份整模型 Buffer 拷贝；WASM 需传字节。
    const source = rt.native ? paths.model : await readFile(paths.model)
    try {
      const next = await rt.ort.InferenceSession.create(source, {
        executionProviders: rt.executionProviders,
      })
      activeBackend = rt.backend
      return next
    } catch (err) {
      if (preferGpu) {
        log.warn(`semantic_gpu_fallback_to_cpu error=${err?.message ?? err}`)
        const cpuRt = await resolveRuntime(false)
        const fallbackSource = cpuRt.native ? paths.model : await readFile(paths.model)
        const next = await cpuRt.ort.InferenceSession.create(fallbackSource, {
          executionProviders: cpuRt.executionProviders,
        })
        activeBackend = cpuRt.backend
        return next
      }
      throw err
    }
  }

  async function syncSessionBackendLocked() {
    if (!session || options.embedder || !existsSync(paths.model)) return
    const wantGpu = wantGpuNow()
    const isGpu = activeBackend === 'gpu'
    if (isGpu === wantGpu) return
    if (typeof session.release === 'function') {
      await session.release().catch(() => {})
    }
    session = null
    session = await openModelSession(wantGpu)
  }

  async function persistEngineConfig() {
    await mkdir(dataRoot, { recursive: true }).catch(() => {})
    await writeFile(
      activeProfilePath,
      `${JSON.stringify({
        profile: profileSpec.id,
        gpuAccel,
        updatedAt: new Date().toISOString(),
      })}\n`,
      'utf8',
    ).catch(() => {})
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
        // 模型与分词器可独立于向量库先就绪：M4 风险头 / 生图前预测只依赖句向量，
        // 不要求 30k 词库向量库已经建好。
        if (!tokenizer && existsSync(paths.tokenizer)) {
          tokenizer = loadTokenizerFromJson(JSON.parse(await readFile(paths.tokenizer, 'utf8')))
        }
        if (!session && existsSync(paths.model)) {
          session = await openModelSession(wantGpuNow())
        }
        if (!vectorIndex && existsSync(paths.vectors)) {
          const buf = await readFile(paths.vectors)
          const parsed = parseVectorIndex(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
          if (parsed && parsed.dims === profileSpec.dims && (await validateMeta(parsed, opts))) {
            vectorIndex = parsed
          } else {
            log.warn(`semantic_vectors_invalid path=${paths.vectors}`)
          }
        }
        if (options.embedder) {
          state = vectorIndex ? 'ready' : state
          return typeof options.embedder === 'function'
        }
        if (vectorIndex && tokenizer && session) {
          state = 'ready'
          return true
        }
        // 模型 / tokenizer 已就绪但向量库尚未生成：M4 风险头仍可复用编码器。
        return Boolean(tokenizer && session)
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

  /**
   * 把一段文本编码为与 `semantic.js` 检索完全同源的归一化句向量。
   *
   * 与 `embedQuery` 的差异只在缓存口径：
   *  - 检索查询有 64 条 LRU，避免打字时反复推理；
   *  - M4 风险头按「整段提示词 / 单从句」批量取向量，不进入检索 LRU，
   *    防止一次长提示词把真正的检索热词挤出缓存。
   */
  async function embedText(text, optionsForText = {}) {
    const key = String(text ?? '').trim()
    if (!key) return null
    if (optionsForText.cache !== false && queryCache.has(key)) {
      const cached = queryCache.get(key)
      queryCache.delete(key)
      queryCache.set(key, cached)
      return cached
    }
    let vec = null
    // 只缓存模型已就绪时的句向量：未加载前先触发一次加载，避免把 null 写进 LRU。
    if (!options.embedder && (!tokenizer || !session)) {
      const ok = await ensureLoaded()
      if (!ok) return null
    }
    if (options.embedder) {
      vec = l2Normalize(await options.embedder(key))
    } else if (session && tokenizer) {
      vec = await exclusive(async () => {
        // 生图开始时自动把 GPU 会话切回 0 显存 CPU；空闲且用户开启加速时自动升回 GPU。
        await syncSessionBackendLocked()
        const rt = await resolveRuntime(activeBackend === 'gpu')
        const ort = rt.ort
        const prefix = optionsForText.prefix ?? profileSpec.queryPrefix
        const { inputIds, attentionMask } = tokenizer.encode(`${prefix}${key}`)
        const seqLen = inputIds.length
        const feeds = buildEncoderFeeds(ort, session, inputIds, attentionMask)
        const fetches = selectEncoderFetches(session)
        const out = fetches ? await session.run(feeds, fetches) : await session.run(feeds)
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
    if (vec && optionsForText.cache !== false) {
      queryCache.set(key, vec)
      if (queryCache.size > QUERY_CACHE_LIMIT) {
        const oldest = queryCache.keys().next().value
        queryCache.delete(oldest)
      }
    }
    return vec
  }

  async function embedQuery(text) {
    const key = String(text ?? '').trim()
    if (!key) return null
    return embedText(key)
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
    const partsMetaPath = `${partPath}.parts.json`

    // 生产路径（未注入测试 fetchImpl）：统一复用 `net-stream.js` 的 6 路并发 Range 分片、
    // 断点续传与 HF 官方/镜像自动回退；让路/暂停时通过 AbortController 优雅中止并保留 `.part`。
    if (typeof options.fetchImpl !== 'function') {
      const controller = new AbortController()
      let paused = false
      const checkYield = () => {
        const yieldHit = manualPaused ? 'manual_pause' : shouldYieldFn()
        if (yieldHit && !paused) {
          pausedReason = typeof yieldHit === 'string' ? yieldHit : 'gpu_or_model_busy'
          state = 'paused'
          paused = true
          controller.abort(new Error('yield_paused'))
        }
      }
      checkYield()
      if (paused) return { completed: false, paused: true }
      const modelSource = resolveMirrorBase().toLowerCase().includes('hf-mirror')
        ? 'hf-mirror'
        : 'huggingface'
      const { primaryUrl, fallbackUrls } = resolveAssetDownloadUrls(url, modelSource)
      const estTotal = destPath === paths.model ? (profileSpec.sizeMb || 120) * 1024 * 1024 : 0
      try {
        await httpStream(null, primaryUrl, {
          destPath: partPath,
          resume: true,
          ...(fallbackUrls.length > 0 ? { fallbackUrls } : {}),
          concurrency: 6,
          maxBytes: 2 * 1024 * 1024 * 1024,
          timeoutMs: 30 * 60 * 1000,
          signal: controller.signal,
          onProgress: (received, total) => {
            onBytes(received, total || estTotal || received)
            checkYield()
          },
        })
      } catch (err) {
        if (paused) return { completed: false, paused: true }
        throw err
      }
      if (paused) return { completed: false, paused: true }
      await rename(partPath, destPath)
      await rm(partsMetaPath, { force: true }).catch(() => {})
      return { completed: true }
    }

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

    if (hasModelAssets() && hasVectorAssets()) {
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
        const targets = []
        // 注入 embedder 的引擎（离线镜像 / 测试）只需要向量库；不能再向 Hugging Face
        // 下载真实模型与 tokenizer，否则会把测试替身覆盖成坏掉的 ONNX 字节。
        if (!options.embedder && !existsSync(paths.tokenizer)) {
          targets.push({
            url: `${base}/${profileSpec.repo}/resolve/main/${profileSpec.files.tokenizer}`,
            dest: paths.tokenizer,
          })
        }
        if (!options.embedder && !existsSync(paths.model)) {
          targets.push({
            url: `${base}/${profileSpec.repo}/resolve/main/${profileSpec.files.model}`,
            dest: paths.model,
          })
          // 部分 ONNX 导出用外置权重（`model_quantized.onnx_data`）；有声明才一起下载，
          // 否则会把 404 当成下载失败，把本来可用的单文件模型判成残缺。
          if (profileSpec.files.modelData) {
            targets.push({
              url: `${base}/${profileSpec.repo}/resolve/main/${profileSpec.files.modelData}`,
              dest: paths.modelData,
            })
          }
        }
        // 优先下载预构建的 23 MB 向量库（省掉用户本机 15 分钟 CPU 编码）；
        // 未托管预构建向量库的档位（或测试注入 fetchImpl）自动回退到本机后台建库。
        const prebuilt = profileSpec.prebuiltVectors
        const defaultVectorsUrl =
          !options.embedder && typeof options.fetchImpl !== 'function' && prebuilt?.vectors
            ? `${base}/${prebuilt.repo}/resolve/${prebuilt.revision || 'main'}/${prebuilt.vectors}`
            : ''
        const defaultMetaUrl =
          !options.embedder && typeof options.fetchImpl !== 'function' && prebuilt?.meta
            ? `${base}/${prebuilt.repo}/resolve/${prebuilt.revision || 'main'}/${prebuilt.meta}`
            : ''
        const vectorsUrl = options.vectorsUrl || defaultVectorsUrl
        const vectorsMetaUrl = options.vectorsMetaUrl || defaultMetaUrl
        if (!existsSync(paths.vectors) && vectorsUrl) {
          targets.push({ url: vectorsUrl, dest: paths.vectors })
        }
        if (!existsSync(paths.meta) && vectorsMetaUrl) {
          targets.push({ url: vectorsMetaUrl, dest: paths.meta })
        }
        for (let i = 0; i < targets.length; i += 1) {
          const item = targets[i]
          const res = await downloadFileResumable(item.url, item.dest, (got, total) => {
            const fileFrac = total > 0 ? Math.min(1, got / total) : 0
            progress = Number(((i + fileFrac) / targets.length).toFixed(3))
          })
          if (res.paused) {
            if (!manualPaused) scheduleAutoResume()
            return status()
          }
        }
        // 模型就绪但向量库缺失：先加载 tokenizer + ONNX 会话，再离线编码 30k 词库。
        // 这是可断点续跑的后台任务，同样遵守 shouldYield() 的让路规则。
        if (!hasVectorAssets()) {
          if (!options.embedder && (!tokenizer || !session)) {
            await ensureLoaded()
          }
          const built = await buildVectorIndexInBackground()
          // 让路暂停保留 `paused`，建库出错保留 `error`（绝不能抹回 `idle` 假装「未下载」）。
          if (!built && state !== 'paused' && state !== 'error') {
            state = 'idle'
            return status()
          }
        }
        if (state !== 'paused' && state !== 'error') progress = 1
        if (state !== 'paused' && state !== 'error' && hasLocalAssets()) {
          state = 'loading'
          await ensureLoaded()
          if (state === 'loading') state = 'idle'
        } else if (state !== 'paused' && state !== 'error') {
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
    await vectorBuildFlight?.catch(() => {})
    await loadFlight?.catch(() => {})
    queryCache.clear()
    if (paths.builtin) {
      manualPaused = false
      return status()
    }
    vectorIndex = null
    tokenizer = null
    if (session && typeof session.release === 'function') {
      await session.release().catch(() => {})
    }
    session = null
    for (const file of [
      paths.model,
      `${paths.model}.part`,
      paths.modelData,
      `${paths.modelData}.part`,
      paths.tokenizer,
      `${paths.tokenizer}.part`,
      paths.vectors,
      `${paths.vectors}.part`,
      `${paths.vectors}.progress.bin`,
      `${paths.vectors}.progress.bin.tmp`,
      paths.meta,
      `${paths.meta}.part`,
      paths.vectorState,
    ]) {
      await rm(file, { force: true }).catch(() => {})
    }
    vectorBuildState = null
    progress = 0
    pausedReason = ''
    lastError = ''
    errorUntil = 0
    state = 'idle'
    return status()
  }

  /**
   * 在同一个引擎实例上切换 profile（生产装配会直接调用它，而不是 `getSemanticEngine()`）。
   *
   * 释放旧 session 后重建路径，把用户选择写进 `<data>/prompt-engine/l2a/active-profile.json`，
   * 下次启动即使装配层没有显式传 `profile` 也会沿用这次选择。
   */
  async function setProfile(profileId) {
    if (!SEMANTIC_PROFILES[profileId]) return false
    clearAutoResumeTimer()
    // 先置 manualPaused 立即打断在途下载或 30k 建库，避免切换档位时死等整轮结束。
    manualPaused = true
    await activeDownload?.catch(() => {})
    await vectorBuildFlight?.catch(() => {})
    await loadFlight?.catch(() => {})
    queryCache.clear()
    vectorIndex = null
    tokenizer = null
    if (session && typeof session.release === 'function') {
      await session.release().catch(() => {})
    }
    session = null
    profileSpec = SEMANTIC_PROFILES[profileId]
    baseDir = join(dataRoot, profileSpec.id)
    paths = buildPaths()
    state = 'idle'
    pausedReason = ''
    lastError = ''
    errorUntil = 0
    progress = 0
    vectorBuildState = null
    manualPaused = false
    await persistEngineConfig()
    return true
  }

  /**
   * 开关「空闲时 GPU 加速」：开启后在非生图期间用 DirectML/CoreML 跑语义编码，
   * 一旦本机开始生图（`shouldYield()`）自动释放 GPU 会话退回 0 显存 CPU。
   */
  async function setGpuAccel(enabled) {
    const next = Boolean(enabled)
    if (gpuAccel === next) {
      await persistEngineConfig()
      return status()
    }
    gpuAccel = next
    await persistEngineConfig()
    if (session && !options.embedder) {
      await exclusive(async () => {
        await syncSessionBackendLocked().catch((err) => {
          log.warn(`semantic_backend_switch_failed error=${err?.message ?? err}`)
        })
      })
    }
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
    const vectorBuild = vectorBuildState && vectorBuildState.state !== 'ready'
      ? {
          state: vectorBuildState.state,
          nextRow: Number(vectorBuildState.nextRow) || 0,
          total: Number(vectorBuildState.total) || 0,
        }
      : null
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
      builtin: Boolean(paths.builtin),
      source: paths.source || 'writable',
      modelReady: hasModelAssets(),
      vectorReady: hasVectorAssets(),
      vectorBuild,
      gpuAccel,
      activeBackend,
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
    await vectorBuildFlight?.catch(() => {})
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
    get paths() {
      return paths
    },
    ensureLoaded,
    embedText,
    setProfile,
    setGpuAccel,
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
let defaultEngineOptions = {}

/**
 * 由 `createApp()` 装配出的引擎注册为默认单例。
 *
 * 之前 `getSemanticEngine()` 会另建一个只用 `.cache` 的引擎，导致：
 *  - 设置页切换 profile 时，路由持有的是装配实例，切换请求被直接忽略；
 *  - M4 风险头复用句向量时拿到的是另一个会话 / 数据目录。
 * 把装配实例和它的依赖一起登记，后续 `getSemanticEngine()` / 切换都复用同一份。
 */
export function registerDefaultSemanticEngine(engine, options = {}) {
  if (!engine) return
  defaultEngine = engine
  activeProfileId = typeof options.profile === 'string' && SEMANTIC_PROFILES[options.profile]
    ? options.profile
    : null
  defaultEngineOptions = { ...defaultEngineOptions, ...(options || {}) }
}

/** 获取宿主单例 L2-A 引擎（测试可通过 deps.semanticEngine 注入隔离实例）。 */
export function getSemanticEngine() {
  if (!defaultEngine) {
    defaultEngine = createSemanticEngine({
      profile: activeProfileId || selectDefaultSemanticProfile(),
      ...defaultEngineOptions,
    })
  }
  return defaultEngine
}

/**
 * 切换宿主单例 L2-A 语义底座档位（释放旧会话并切换到新 profile）。
 *
 * `options` 用于把装配层的 `dataDir / mirrorBase / shouldYield` 一起带过去：
 * 生产里切换档位必须继续使用同一个数据目录与让路回调，不能退回默认 `.cache`。
 */
export async function selectSemanticProfile(profileId, options = {}) {
  if (!SEMANTIC_PROFILES[profileId]) return null
  activeProfileId = profileId
  defaultEngineOptions = { ...defaultEngineOptions, ...(options || {}) }
  if (defaultEngine) {
    await defaultEngine.dispose()
  }
  defaultEngine = createSemanticEngine({ profile: profileId, ...defaultEngineOptions })
  return defaultEngine
}

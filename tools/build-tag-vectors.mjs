#!/usr/bin/env node
/**
 * L2-A 离线向量库构建脚本：用本地 ONNX Embedding 模型把 `shared/data/tag-lexicon.v1.json`
 * 预编码为 Int8 量化矩阵 `tag-vectors.v1.bin` + `tag-vectors.meta.json`。
 *
 * 用法：
 *   node tools/build-tag-vectors.mjs --self-test
 *   node tools/build-tag-vectors.mjs --profile multilingual-e5-small --data-dir .cache
 *
 * 构建产物按行号与 `tag-lexicon.v1.json` 一一对齐，客户端零重算即可做 Top-K 点积召回。
 */

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  l2Normalize,
  parseVectorIndex,
  quantizeInt8,
  searchVectorIndex,
  serializeVectorIndex,
} from '../shared/tag-semantic.js'
import {
  loadOrtWasmRuntime,
  loadTokenizerFromJson,
  poolHiddenState,
  SEMANTIC_PROFILES,
} from '../server/prompt-engine/semantic.js'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const LEXICON_PATH = join(ROOT, 'shared/data/tag-lexicon.v1.json')

function parseArgs(argv) {
  const args = {
    profile: 'qwen3-embedding-0.6b',
    dims: 0,
    dataDir: process.env.AIGC_STUDIO_DATA_DIR || join(ROOT, '.cache'),
    limit: 0,
    selfTest: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--self-test') args.selfTest = true
    else if (a === '--profile' && argv[i + 1]) args.profile = argv[++i]
    else if (a === '--dims' && argv[i + 1]) args.dims = Number(argv[++i]) || 0
    else if (a === '--data-dir' && argv[i + 1]) args.dataDir = argv[++i]
    else if (a === '--limit' && argv[i + 1]) args.limit = Number(argv[++i]) || 0
  }
  return args
}

/** 构造词条的双语编码文本：`passage: serafuku, 水手服, 日式校服`。 */
export function buildPassageText(row, prefix = '') {
  const tag = String(row?.[0] ?? '').replace(/_/g, ' ').trim()
  const zh = Array.isArray(row?.[3]) ? row[3].filter(Boolean).slice(0, 4) : []
  const text = zh.length > 0 ? `${tag}, ${zh.join(', ')}` : tag
  return `${prefix}${text}`
}

function runSelfTest() {
  const dims = 8
  const v0 = l2Normalize([1, 0, 0, 0, 0, 0, 0, 0])
  const v1 = l2Normalize([0, 1, 0, 0, 0, 0, 0, 0])
  const v2 = l2Normalize([0.85, 0.52, 0, 0, 0, 0, 0, 0])
  const bin = serializeVectorIndex({ dims, vectors: [v0, v1, v2] })
  const parsed = parseVectorIndex(bin)
  if (!parsed || parsed.count !== 3 || parsed.dims !== dims) {
    throw new Error('self-test failed: parseVectorIndex mismatch')
  }
  const hits = searchVectorIndex(parsed, v0, { limit: 2, minScore: 0.5 })
  if (hits.length !== 2 || hits[0].rowIndex !== 0 || hits[1].rowIndex !== 2) {
    throw new Error(`self-test failed: unexpected hits ${JSON.stringify(hits)}`)
  }
  // 验证 BPE tokenizer + last_token pooling + MRL 维度裁剪
  const bpeTok = loadTokenizerFromJson({
    model: {
      type: 'BPE',
      vocab: { a: 1, b: 2, ab: 3, '<|endoftext|>': 4, '<unk>': 0 },
      merges: [['a', 'b']],
    },
    pre_tokenizer: { type: 'ByteLevel' },
  })
  const encoded = bpeTok.encode('ab')
  if (encoded.inputIds[0] !== 3 || encoded.inputIds[encoded.inputIds.length - 1] !== 4) {
    throw new Error(`self-test failed: unexpected BPE ids ${JSON.stringify(encoded.inputIds)}`)
  }
  const hidden = new Float32Array([0, 0, 0, 0, 3, 4, 99, 99])
  const pooled = poolHiddenState(hidden, 2, 4, [1, 1], 'last_token', 2)
  if (pooled.length !== 2 || Math.abs(pooled[0] - 0.6) > 1e-4 || Math.abs(pooled[1] - 0.8) > 1e-4) {
    throw new Error(`self-test failed: unexpected MRL last_token pool ${JSON.stringify([...pooled])}`)
  }
  console.log('build-tag-vectors self-test OK')
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.selfTest) {
    runSelfTest()
    return
  }
  const profile = SEMANTIC_PROFILES[args.profile]
  if (!profile) {
    console.error(`unknown profile: ${args.profile}`)
    process.exit(1)
  }

  const outDir = join(args.dataDir, 'prompt-engine', 'l2a', profile.id)
  const modelPath = join(outDir, 'model_quantized.onnx')
  const tokPath = join(outDir, 'tokenizer.json')
  if (!existsSync(modelPath) || !existsSync(tokPath)) {
    console.log(
      `SKIP L2-A ONNX 权重未就绪（需要 ${modelPath} 与 ${tokPath}），请先下载模型后再构建向量库`,
    )
    return
  }

  const rawLexicon = await readFile(LEXICON_PATH, 'utf8')
  const lexiconHash = createHash('sha256').update(rawLexicon).digest('hex').slice(0, 16)
  const allRows = JSON.parse(rawLexicon)
  const rows = args.limit > 0 ? allRows.slice(0, args.limit) : allRows

  const tokenizer = loadTokenizerFromJson(JSON.parse(await readFile(tokPath, 'utf8')))
  const ort = await loadOrtWasmRuntime()
  const modelBytes = await readFile(modelPath)
  const session = await ort.InferenceSession.create(modelBytes, {
    executionProviders: ['wasm'],
  })

  const targetDims = args.dims > 0 ? Math.min(args.dims, profile.nativeDims || profile.dims) : profile.dims
  const flat = new Int8Array(rows.length * targetDims)
  const startedAt = Date.now()
  try {
    for (let i = 0; i < rows.length; i += 1) {
      const passage = buildPassageText(rows[i], profile.passagePrefix)
      const { inputIds, attentionMask } = tokenizer.encode(passage)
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
      const hidden = out.last_hidden_state || Object.values(out)[0]
      const hiddenDims =
        seqLen > 0 && hidden.data?.length
          ? Math.floor(hidden.data.length / seqLen)
          : profile.nativeDims || profile.dims
      const vec = poolHiddenState(
        hidden.data,
        seqLen,
        hiddenDims,
        attentionMask,
        profile.pooling,
        targetDims,
      )
      flat.set(quantizeInt8(vec), i * targetDims)
      if ((i + 1) % 2000 === 0 || i + 1 === rows.length) {
        console.log(
          `encoded ${i + 1}/${rows.length} (${((Date.now() - startedAt) / 1000).toFixed(1)}s)`,
        )
      }
    }
  } finally {
    if (typeof session.release === 'function') await session.release().catch(() => {})
  }

  await mkdir(outDir, { recursive: true })
  const bin = serializeVectorIndex({ dims: targetDims, vectors: flat, count: rows.length })
  const binPath = join(outDir, 'tag-vectors.v1.bin')
  const metaPath = join(outDir, 'tag-vectors.meta.json')
  await writeFile(binPath, bin)
  await writeFile(
    metaPath,
    `${JSON.stringify(
      {
        version: 1,
        profile: profile.id,
        modelId: profile.repo,
        dims: targetDims,
        pooling: profile.pooling,
        count: rows.length,
        partial: args.limit > 0 && args.limit < allRows.length,
        lexiconHash,
        builtAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  console.log(`WROTE ${binPath} count=${rows.length} dims=${targetDims} bytes=${bin.byteLength}`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})

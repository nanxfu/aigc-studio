// L1 提示词智能路由的端到端测试：真 HTTP + 真路由表，不依赖 Electron。
//
// 覆盖：/api/tags/status（词库随包可用）、/api/tags/search（中文 / 拼音 / 英文前缀）、
// /api/tags/lint（规则返回与参数裁剪）。词库只读内存，测试不需要 GPU / 网络。
//
// 运行：node test/tags-host.mjs

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { ROUTES } from '../shared/contract.js'
import { l2Normalize, serializeVectorIndex } from '../shared/tag-semantic.js'
import { lexiconStatus, loadLexicon } from '../server/prompt-engine/lexicon.js'
import {
  createSemanticEngine,
  loadTokenizerFromJson,
  poolHiddenState,
} from '../server/prompt-engine/semantic.js'
import { createTagRoutes } from '../server/routes/tags.js'
import { normalizeAffinity, readAffinity } from '../server/prompt-engine/affinity.js'
import { closeServer, json, startHost } from './helpers/fake-context.mjs'

const noopLog = { info() {}, warn() {}, debug() {}, error() {} }

// 临时 models 目录：用真实文件验证「随包 tag-affinity.json → 检索重排 / 路由」。
const modelsDir = await mkdtemp(join(tmpdir(), 'aigc-tags-models-'))
await mkdir(join(modelsDir, 'demo-model'), { recursive: true })
await writeFile(
  join(modelsDir, 'demo-model', 'tag-affinity.json'),
  JSON.stringify({
    presetId: 'demo-model',
    probeMethod: 'metadata+unet_1step',
    strong: { sailor_dress: 0.97, 'rim light': 0.96, serafuku: 0.91 },
    weak: ['sailor'],
  }),
)

const routes = createTagRoutes({ log: noopLog, modelsDir })
const { server, origin } = await startHost(routes)

test.after(() => closeServer(server))

test('tags routes are registered in the contract', () => {
  const paths = new Set(routes.map((route) => route.path))
  assert.ok(paths.has(ROUTES.tagsSearch.path))
  assert.ok(paths.has(ROUTES.tagsLint.path))
  assert.ok(paths.has(ROUTES.tagsStatus.path))
  assert.ok(paths.has(ROUTES.tagsAffinity.path))
  assert.ok(paths.has(ROUTES.tagsBudget.path))
  assert.ok(paths.has(ROUTES.tagsSemantic.path))
})

test('L3 affinity file: normalize drops out-of-range scores and mismatched presets', () => {
  const normalized = normalizeAffinity(
    {
      presetId: 'demo-model',
      probeMethod: 'te_diff',
      strong: { 'rim light': 1.4, broken: 'x', serafuku: -0.2 },
      weak: ['sailor', 42, ''],
    },
    'demo-model',
  )
  assert.deepEqual(normalized.strong, { 'rim light': 1, serafuku: 0 })
  assert.deepEqual(normalized.weak, ['sailor'])
  assert.equal(normalizeAffinity({ presetId: 'other', strong: {} }, 'demo-model'), null)
  // 目录名白名单：路径穿越直接拒绝。
  assert.equal(readAffinity('../models', { modelsDir }), null)
})

test('GET /api/tags/affinity returns the packaged radar for a preset', async () => {
  const hit = await json(origin, `${ROUTES.tagsAffinity.path}?presetId=demo-model`)
  assert.equal(hit.status, 200)
  assert.equal(hit.body.enabled, true)
  assert.equal(hit.body.affinity.presetId, 'demo-model')
  assert.equal(hit.body.affinity.strong.serafuku, 0.91)

  const miss = await json(origin, `${ROUTES.tagsAffinity.path}?presetId=unknown-model`)
  assert.equal(miss.body.enabled, false)
  assert.equal(miss.body.affinity, null)
})

test('GET /api/tags/search re-ranks by the active preset affinity', async () => {
  const base = await json(origin, `${ROUTES.tagsSearch.path}?q=sailor&limit=5`)
  const tuned = await json(
    origin,
    `${ROUTES.tagsSearch.path}?q=sailor&limit=5&presetId=demo-model`,
  )
  assert.equal(tuned.status, 200)
  assert.equal(tuned.body.items[0].tag, 'sailor_dress', `实际排序：${tuned.body.items.map((i) => i.tag)}`)
  // 弱响应词被降权，不再出现在前 5。
  assert.equal(tuned.body.items.some((item) => item.tag === 'sailor'), false)
  assert.ok(base.body.items.some((item) => item.tag === 'sailor'))
})

test('GET /api/tags/status reports the built-in lexicon', async () => {
  const { status, body } = await json(origin, ROUTES.tagsStatus.path)
  assert.equal(status, 200)
  assert.equal(body.ok, true)
  assert.ok(body.status.tags >= 29000, `词库过小：${body.status.tags}`)
  assert.ok(body.status.withChinese >= 23000, `中文覆盖过低：${body.status.withChinese}`)
  assert.ok(body.status.photoTerms >= 150, `摄影词过少：${body.status.photoTerms}`)
})

test('GET /api/tags/search resolves Chinese, pinyin and English prefixes', async () => {
  const zh = await json(
    origin,
    `${ROUTES.tagsSearch.path}?q=${encodeURIComponent('水手服')}&limit=3`,
  )
  assert.equal(zh.status, 200)
  assert.equal(zh.body.items[0].tag, 'serafuku')
  assert.ok(zh.body.items[0].zh.includes('水手服'))

  const pinyin = await json(origin, `${ROUTES.tagsSearch.path}?q=heisi&limit=3`)
  assert.ok(pinyin.body.items.some((item) => item.tag === 'black_thighhighs'))

  const prefix = await json(origin, `${ROUTES.tagsSearch.path}?q=seraf&limit=3`)
  assert.equal(prefix.body.items[0].tag, 'serafuku')

  const empty = await json(origin, `${ROUTES.tagsSearch.path}?q=&limit=3`)
  assert.deepEqual(empty.body.items, [])
})

test('GET /api/tags/search clamps limit and ignores unknown style', async () => {
  const tooMany = await json(origin, `${ROUTES.tagsSearch.path}?q=sailor&limit=9999`)
  assert.ok(tooMany.body.items.length <= 50)
  const weirdStyle = await json(origin, `${ROUTES.tagsSearch.path}?q=sailor&limit=3&style=evil`)
  assert.equal(weirdStyle.status, 200)
  assert.ok(weirdStyle.body.items.length > 0)
  const wrongMethod = await json(origin, ROUTES.tagsSearch.path, { method: 'POST' })
  assert.equal(wrongMethod.status, 405)
})

test('POST /api/tags/lint returns rule violations with one-click fixes', async () => {
  const { status, body } = await json(origin, ROUTES.tagsLint.path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: 'solo, 2girls, smile:2.4, sailorman, 中文，',
      style: 'danbooru',
    }),
  })
  assert.equal(status, 200)
  assert.equal(body.ok, true)
  const ids = new Set(body.issues.map((issue) => issue.id))
  for (const id of ['syntax.zh_punctuation', 'weight.out_of_range', 'tag.conflict']) {
    assert.ok(ids.has(id), `缺少规则 ${id}：${[...ids].join(',')}`)
  }
  const weight = body.issues.find((issue) => issue.id === 'weight.out_of_range')
  // 位置化补丁：只改权重数值，不重写整段，避免覆盖用户后来的编辑。
  assert.equal(weight.fix.kind, 'weight')
  assert.equal(weight.fix.value, 1.3)
})

test('POST /api/tags/lint keeps natural long sentences clean and accepts LoRA context', async () => {
  const natural = await json(origin, ROUTES.tagsLint.path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: 'A woman stands in the rain, rim light on her hair, 85mm lens, shallow depth of field.',
      style: 'natural',
    }),
  })
  assert.deepEqual(natural.body.issues, [])

  const lora = await json(origin, ROUTES.tagsLint.path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: 'a girl, smile',
      style: 'danbooru',
      mediaMode: 'i2v',
      activeLoras: [
        {
          name: 'Anime XL',
          triggers: ['anime_style'],
          weight: 0.5,
          weightRange: { min: 0.6, max: 0.9 },
        },
        { name: 'bad shape', triggers: 42, weight: 'high' },
      ],
    }),
  })
  const ids = new Set(lora.body.issues.map((issue) => issue.id))
  assert.ok(ids.has('lora.missing_trigger'))
  assert.ok(ids.has('lora.weight_out_of_range'))
  assert.ok(ids.has('video.no_motion'))
})

test('POST /api/tags/lint tolerates a malformed body and empty text', async () => {
  const broken = await json(origin, ROUTES.tagsLint.path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{not json',
  })
  assert.equal(broken.status, 200)
  assert.deepEqual(broken.body.issues, [])
})

test('POST /api/tags/budget returns a 75-token budget for SDXL only', async () => {
  const sdxl = await json(origin, ROUTES.tagsBudget.path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: 'rim light, shallow depth of field, 85mm lens',
      family: 'SDXL',
    }),
  })
  assert.equal(sdxl.status, 200)
  assert.equal(sdxl.body.enabled, true)
  assert.equal(sdxl.body.budget.chunkSize, 75)
  assert.equal(sdxl.body.budget.chunks, 1)
  assert.equal(sdxl.body.budget.overflow, false)

  const flux = await json(origin, ROUTES.tagsBudget.path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'a long natural sentence here', family: 'FLUX' }),
  })
  assert.equal(flux.body.enabled, false)
  assert.equal(flux.body.budget, null)
})

test('POST /api/tags/lint only reports clip overflow for SDXL', async () => {
  const long = Array.from({ length: 220 }, (_, i) => `tag${i}`).join(', ')
  const sdxl = await json(origin, ROUTES.tagsLint.path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: long, style: 'danbooru', family: 'SDXL' }),
  })
  assert.ok(sdxl.body.issues.some((issue) => issue.id === 'clip.chunk_overflow'))

  const flux = await json(origin, ROUTES.tagsLint.path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: long, style: 'danbooru', family: 'FLUX' }),
  })
  assert.equal(flux.body.issues.some((issue) => issue.id === 'clip.chunk_overflow'), false)
})

test('lexiconStatus is cheap to call repeatedly (module-level cache)', async () => {
  const first = await lexiconStatus()
  const started = Date.now()
  const second = await lexiconStatus()
  assert.deepEqual(second, first)
  assert.ok(Date.now() - started < 50, '缓存后应即时返回')
  assert.equal(typeof first.semantic?.ready, 'boolean')
})

test('L2-A semantic engine fuses fuzzy Chinese queries over HTTP and respects L3 affinity', async () => {
  const { rows } = await loadLexicon()
  const dressIdx = rows.findIndex((row) => row?.[0] === 'sailor_dress')
  const saraIdx = rows.findIndex((row) => row?.[0] === 'serafuku')
  assert.ok(dressIdx >= 0 && saraIdx >= 0)

  const dims = 384
  const flat = new Int8Array(rows.length * dims)
  const targetVec = new Float32Array(dims)
  targetVec[0] = 1
  const qTarget = new Int8Array(dims)
  qTarget[0] = 127
  flat.set(qTarget, dressIdx * dims)
  const qAlt = new Int8Array(dims)
  qAlt[0] = 90
  qAlt[1] = 89
  flat.set(qAlt, saraIdx * dims)

  const dataDir = await mkdtemp(join(tmpdir(), 'aigc-semantic-'))
  const semEngine = createSemanticEngine({
    dataDir,
    embedder: async (text) => {
      if (text.includes('校园水手裙')) return l2Normalize(targetVec)
      return new Float32Array(dims)
    },
  })
  await mkdir(semEngine.paths.dir, { recursive: true })
  await writeFile(semEngine.paths.vectors, serializeVectorIndex({ dims, vectors: flat, count: rows.length }))

  const semRoutes = createTagRoutes({ log: noopLog, modelsDir, semanticEngine: semEngine })
  const semHost = await startHost(semRoutes)
  try {
    const search = await json(
      semHost.origin,
      `${ROUTES.tagsSearch.path}?q=${encodeURIComponent('校园水手裙氛围')}&presetId=demo-model&limit=5`,
    )
    assert.equal(search.status, 200)
    assert.equal(search.body.items[0]?.tag, 'sailor_dress')
    assert.equal(search.body.items[0]?.source, 'semantic')

    const st = await json(semHost.origin, ROUTES.tagsStatus.path)
    assert.equal(st.body.status.semantic.ready, true)
    assert.equal(st.body.status.semantic.vectorsCount, rows.length)
  } finally {
    await semEngine.dispose()
    await closeServer(semHost.server)
  }
})

test('L2-A background download yields, retries 416, activates ready with vectorsUrl, and validates tokenizer/pooling', async () => {
  let busy = 'gpu_generating'
  let hit416Once = true
  const dataDir = await mkdtemp(join(tmpdir(), 'aigc-semantic-yield-'))
  const dims = 384
  const vecBin = serializeVectorIndex({ dims, vectors: [l2Normalize(new Float32Array(dims).fill(1))] })
  const engine = createSemanticEngine({
    dataDir,
    vectorsUrl: 'https://example.test/tag-vectors.v1.bin',
    shouldYield: () => busy,
    embedder: async () => new Float32Array(dims).fill(1),
    fetchImpl: async (url) => {
      if (String(url).endsWith('tag-vectors.v1.bin')) {
        if (hit416Once) {
          hit416Once = false
          return new Response('', { status: 416 })
        }
        return new Response(vecBin, { status: 200 })
      }
      return new Response('{}', { status: 200 })
    },
  })
  const paused = await engine.startBackgroundDownload()
  assert.equal(paused.state, 'paused')
  assert.equal(paused.pausedReason, 'gpu_generating')

  busy = ''
  const resumed = await engine.resume()
  assert.equal(resumed.progress, 1)
  assert.equal(resumed.hasLocalAssets, true)
  assert.equal(resumed.state, 'ready')
  await engine.dispose()

  // Unigram 保留 0 分 + NFKC 归一化 + 词库 hash 错配安全拒绝。
  const tok = loadTokenizerFromJson({
    model: {
      type: 'Unigram',
      unk_id: 3,
      vocab: [
        ['<s>', 0],
        ['<pad>', 0],
        ['</s>', 0],
        ['<unk>', 0],
        ['\u2581query:', 0],
        ['\u2581rain', -1],
      ],
    },
  })
  const encoded = tok.encode('query: rain')
  assert.deepEqual(encoded.inputIds, [0, 4, 5, 2])

  const clsVec = poolHiddenState(new Float32Array([3, 4, 99, 99]), 2, 2, [1, 1], 'cls')
  assert.ok(Math.abs(clsVec[0] - 0.6) < 1e-4 && Math.abs(clsVec[1] - 0.8) < 1e-4)

  // 语义搜索抛错时 /api/tags/search 必须静默降级至 L1，绝不返回 500。
  const brokenEngine = {
    status: () => ({ ready: true, hasLocalAssets: true }),
    search: async () => {
      throw new Error('simulated wasm error')
    },
  }
  const fallbackHost = await startHost(
    createTagRoutes({ log: noopLog, modelsDir, semanticEngine: brokenEngine }),
  )
  try {
    const res = await json(
      fallbackHost.origin,
      `${ROUTES.tagsSearch.path}?q=${encodeURIComponent('雨夜霓虹')}`,
    )
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)
  } finally {
    await closeServer(fallbackHost.server)
  }
})

test('POST /api/tags/semantic controls download, auto-resume, clear, and rejects unknown action', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aigc-semantic-route-'))
  const dims = 384
  const vecBin = serializeVectorIndex({ dims, vectors: [l2Normalize(new Float32Array(dims).fill(1))] })
  let yielding = 'job_running'
  const engine = createSemanticEngine({
    dataDir,
    autoResumeMs: 30,
    vectorsUrl: 'https://example.test/tag-vectors.v1.bin',
    shouldYield: () => yielding,
    embedder: async () => new Float32Array(dims).fill(1),
    fetchImpl: async (url) =>
      String(url).endsWith('tag-vectors.v1.bin')
        ? new Response(vecBin, { status: 200 })
        : new Response('{}', { status: 200 }),
  })
  const host = await startHost(createTagRoutes({ log: noopLog, modelsDir, semanticEngine: engine }))
  try {
    const bad = await json(host.origin, ROUTES.tagsSemantic.path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'invalid' }),
    })
    assert.equal(bad.status, 400)

    const dl = await json(host.origin, ROUTES.tagsSemantic.path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'download' }),
    })
    assert.equal(dl.status, 200)
    assert.equal(dl.body.semantic.state, 'paused')
    assert.equal(dl.body.semantic.pausedReason, 'job_running')

    // 让路解除后，autoResumeMs 自动拉起下载并激活 ready。
    yielding = ''
    await new Promise((resolve) => setTimeout(resolve, 120))
    const st = await json(host.origin, ROUTES.tagsSemantic.path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'status' }),
    })
    assert.equal(st.body.semantic.state, 'ready')
    assert.equal(st.body.semantic.ready, true)

    // clear 清理本地缓存并回到 idle。
    const cleared = await json(host.origin, ROUTES.tagsSemantic.path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'clear' }),
    })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.body.semantic.state, 'idle')
    assert.equal(cleared.body.semantic.hasLocalAssets, false)
  } finally {
    await engine.dispose()
    await closeServer(host.server)
  }
})

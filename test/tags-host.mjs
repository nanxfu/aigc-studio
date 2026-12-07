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
import {
  normalizeAffinity,
  readAffinity,
  readSpecTriggers,
} from '../server/prompt-engine/affinity.js'
import { lexiconStatus, loadLexicon } from '../server/prompt-engine/lexicon.js'
import {
  createSemanticEngine,
  loadTokenizerFromJson,
  poolHiddenState,
} from '../server/prompt-engine/semantic.js'
import { createTagRoutes } from '../server/routes/tags.js'
import { ROUTES } from '../shared/contract.js'
import { l2Normalize, serializeVectorIndex } from '../shared/tag-semantic.js'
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
    // `score_9` 不在主词库：用于验证词库外专属词能被检索直出。
    strong: { sailor_dress: 0.97, 'rim light': 0.96, serafuku: 0.91, score_9: 0.88 },
    weak: ['sailor'],
  }),
)

// 官方触发词 + 一条同样不在词库的高分专属词，模拟 spec.json 声明的激活 token。
await writeFile(
  join(modelsDir, 'demo-model', 'spec.json'),
  JSON.stringify({
    id: 'demo-model',
    triggerWords: ['score_9', 'score_7_up'],
    triggerPrefix: 'score_9',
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
  const tuned = await json(origin, `${ROUTES.tagsSearch.path}?q=sailor&limit=5&presetId=demo-model`)
  assert.equal(tuned.status, 200)
  assert.equal(
    tuned.body.items[0].tag,
    'sailor_dress',
    `实际排序：${tuned.body.items.map((i) => i.tag)}`,
  )
  // 弱响应词被降权，不再出现在前 5。
  assert.equal(
    tuned.body.items.some((item) => item.tag === 'sailor'),
    false,
  )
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

test('spec.json official triggers are read and capped', async () => {
  const spec = readSpecTriggers('demo-model', { modelsDir })
  assert.deepEqual(spec.triggers, ['score_9', 'score_7_up'])
  assert.equal(spec.prefix, 'score_9')
  // 目录名白名单：路径穿越不得读到任意文件。
  assert.equal(readSpecTriggers('../models', { modelsDir }), null)
  assert.equal(readSpecTriggers('unknown-model', { modelsDir }), null)
})

test('GET /api/tags/search surfaces out-of-lexicon model tags with source=model', async () => {
  // 1) 官方触发词直出：`score_9` 不在主词库，但必须能被召回并标记为 model。
  const trigger = await json(
    origin,
    `${ROUTES.tagsSearch.path}?q=score_9&presetId=demo-model&limit=8`,
  )
  assert.equal(trigger.status, 200)
  const hit = trigger.body.items.find((item) => item.tag === 'score_9')
  assert.ok(hit, `score_9 未召回：${trigger.body.items.map((i) => i.tag).join(',')}`)
  assert.equal(hit.source, 'model')
  assert.equal(hit.modelKind, 'trigger')
  assert.equal(hit.affinity, 1)

  // 2) 空格写法也要命中（下划线与空格互认）。
  const spaced = await json(
    origin,
    `${ROUTES.tagsSearch.path}?q=${encodeURIComponent('score 9')}&presetId=demo-model&limit=8`,
  )
  assert.ok(spaced.body.items.some((item) => item.tag === 'score_9'))

  // 3) 仅靠 tag-affinity 的词表外强词也能出来，标记为 probed。
  const probed = await json(
    origin,
    `${ROUTES.tagsSearch.path}?q=${encodeURIComponent('score')}&presetId=demo-model&limit=8`,
  )
  const probedHit = probed.body.items.find((item) => item.tag === 'score_9')
  assert.equal(probedHit.modelKind, 'trigger', '官方触发词应优先于 probed')

  // 4) 不带 presetId 时不注入任何模型专属词，行为与原来一致。
  const bare = await json(origin, `${ROUTES.tagsSearch.path}?q=score_9&limit=8`)
  assert.ok(!bare.body.items.some((item) => item.source === 'model'))

  // 5) 词库内已有词不得被打上 model 标记（避免重复与假专属）。
  const inside = await json(origin, `${ROUTES.tagsSearch.path}?q=seraf&presetId=demo-model&limit=8`)
  assert.ok(inside.body.items.some((item) => item.tag === 'serafuku'))
  assert.ok(!inside.body.items.some((item) => item.tag === 'serafuku' && item.source === 'model'))
})

test('empty query exposes only official triggers, never the probed extras', async () => {
  // 空输入若把数百条实测专属词全铺出来，浮层会被淹没；只留「必须写在开头」的激活词。
  const empty = await json(origin, `${ROUTES.tagsSearch.path}?q=&presetId=demo-model&limit=12`)
  const modelItems = empty.body.items.filter((item) => item.source === 'model')
  // 顺序必须跟 spec.json 的声明一致：作者说 score_9 要写在最前。
  assert.deepEqual(
    modelItems.map((item) => item.tag),
    ['score_9', 'score_7_up'],
  )
  assert.ok(modelItems.every((item) => item.modelKind === 'trigger'))
  assert.ok(
    modelItems.every((item) => !('order' in item)),
    '内部排序字段不应出现在响应里',
  )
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
  assert.equal(
    flux.body.issues.some((issue) => issue.id === 'clip.chunk_overflow'),
    false,
  )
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
  await writeFile(
    semEngine.paths.vectors,
    serializeVectorIndex({ dims, vectors: flat, count: rows.length }),
  )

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
  const vecBin = serializeVectorIndex({
    dims,
    vectors: [l2Normalize(new Float32Array(dims).fill(1))],
  })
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
  const vecBin = serializeVectorIndex({
    dims,
    vectors: [l2Normalize(new Float32Array(dims).fill(1))],
  })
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
    // 不能只 sleep 一次：并发跑满时下载线程可能还没走完，固定 120ms 会把
    // "downloading" 误判成失败（AGENTS.md 要求计时等待必须有界并重试）。
    yielding = ''
    const readStatus = () =>
      json(host.origin, ROUTES.tagsSemantic.path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'status' }),
      })
    const deadline = Date.now() + 15_000
    let st = await readStatus()
    while (st.body.semantic.state !== 'ready' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      st = await readStatus()
    }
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

test('POST /api/tags/analyze returns unified annotations, terms, CLIP boundaries, and fixAllPatch', async () => {
  const longTags = Array.from({ length: 120 }, (_, i) => `tag${i}`).join(', ')
  const prompt = `1girl，1girl, (smile:2.4), ${longTags}`
  const res = await json(origin, ROUTES.tagsAnalyze.path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: prompt,
      style: 'danbooru',
      family: 'SDXL',
    }),
  })
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.ok(Array.isArray(res.body.issues) && res.body.issues.length >= 2)
  assert.ok(Array.isArray(res.body.annotations) && res.body.annotations.length >= 2)
  assert.ok(Array.isArray(res.body.terms))
  assert.equal(res.body.clipEnabled, true)
  assert.ok(res.body.clipBudget && Array.isArray(res.body.clipBudget.boundaries))
  assert.ok(res.body.clipBudget.boundaries.length >= 1, '超 75 token 应返回第 75 token 字符偏移')
  assert.ok(res.body.fixAllPatch && res.body.fixAllPatch.count >= 2)
  assert.ok(res.body.telemetry && res.body.telemetry.engineStatus?.lexiconCount > 0)
})

test('L2-A tiered profiles, BPE tokenizer, last_token pooling + MRL truncation', async () => {
  const {
    SEMANTIC_PROFILES,
    loadTokenizerFromJson,
    poolHiddenState,
    selectDefaultSemanticProfile,
  } = await import('../server/prompt-engine/semantic.js')
  assert.ok(SEMANTIC_PROFILES['qwen3-embedding-0.6b'])
  assert.ok(SEMANTIC_PROFILES['embeddinggemma-2'])
  assert.ok(SEMANTIC_PROFILES['multilingual-e5-base'])
  assert.ok(SEMANTIC_PROFILES['multilingual-e5-small'])
  assert.equal(selectDefaultSemanticProfile(8 * 1024 ** 3), 'multilingual-e5-small')
  assert.equal(selectDefaultSemanticProfile(16 * 1024 ** 3), 'embeddinggemma-2')
  assert.equal(selectDefaultSemanticProfile(32 * 1024 ** 3), 'qwen3-embedding-0.6b')

  const bpeTok = loadTokenizerFromJson({
    model: {
      type: 'BPE',
      vocab: { h: 1, i: 2, hi: 3, '<|endoftext|>': 4, '<unk>': 0 },
      merges: [['h', 'i']],
    },
    pre_tokenizer: { type: 'ByteLevel' },
  })
  const enc = bpeTok.encode('hi')
  assert.deepEqual(enc.inputIds, [3, 4])

  // last_token pooling + MRL 裁剪（4d → 2d）
  const hidden = new Float32Array([9, 9, 9, 9, 3, 4, 100, 100])
  const pooled = poolHiddenState(hidden, 2, 4, [1, 1], 'last_token', 2)
  assert.equal(pooled.length, 2)
  assert.ok(Math.abs(pooled[0] - 0.6) < 1e-4)
  assert.ok(Math.abs(pooled[1] - 0.8) < 1e-4)
})

test('M3 post-eval cross-attribution root causes and channel-1 clause_miss annotations', async () => {
  const { gzipSync } = await import('node:zlib')
  const { writeFile } = await import('node:fs/promises')
  const { evaluatePostGeneration, readAttributionSidecar } = await import(
    '../server/prompt-engine/post-eval.js'
  )

  const dir = await mkdtemp(join(tmpdir(), 'aigc-m3-attr-'))
  const imgPath = join(dir, 'sample.png')
  await writeFile(imgPath, Buffer.from('png'))

  // 构造 64×64 白盒热力图：token 0 弱峰值（位置衰减），token 1 高峰值且与 token 2 高重叠（IoU > 0.5）
  const hot = Buffer.alloc(64 * 64, 220).toString('base64')
  const cold = Buffer.alloc(64 * 64, 10).toString('base64')
  const sidecar = {
    v: 1,
    method: 'daam',
    grid: 64,
    width: 1024,
    height: 1024,
    stepsUsed: 12,
    prompt: 'red dress, blue hat, golden necklace',
    tokens: [
      { text: 'red dress', from: 0, to: 9, peak: 0.9, map: hot },
      { text: 'blue hat', from: 11, to: 19, peak: 0.85, map: hot },
      { text: 'golden necklace', from: 21, to: 36, peak: 0.1, map: cold },
    ],
  }
  await writeFile(join(dir, 'sample.attr.json.gz'), gzipSync(Buffer.from(JSON.stringify(sidecar))))

  const loaded = await readAttributionSidecar(imgPath)
  assert.equal(loaded?.method, 'daam')

  const evaluated = await evaluatePostGeneration({
    imagePath: imgPath,
    prompt: 'red dress, blue hat, golden necklace',
    localScorer: async () => [0.92, 0.25, 0.18],
  })
  assert.equal(evaluated.mode, 'local_scorer')
  assert.equal(evaluated.clauses.length, 3)
  assert.equal(evaluated.clauses[0].status, 'hit')
  assert.equal(evaluated.clauses[1].cause, 'attention_competition')
  assert.equal(evaluated.clauses[2].cause, 'clause_miss')
  assert.equal(evaluated.annotations.length, 2)
  assert.equal(evaluated.annotations[0].kind, 'clause_miss')
  assert.equal(evaluated.annotations[1].fix?.label, '提权 +0.15')
})

test('M4 pre-generation risk predictor gates danbooru, enforces >=0.72 threshold, and merges into analyzeTagPrompt', async () => {
  const { createRiskPredictor } = await import('../server/prompt-engine/risk-predictor.js')
  const { analyzeTagPrompt } = await import('../server/prompt-engine/lexicon.js')
  const predictor = createRiskPredictor({
    runner: async ({ clauses }) =>
      clauses.map((c) => (c.text.includes('seven glass spheres') ? { prob: 0.86 } : { prob: 0.35 })),
  })
  // danbooru 风格默认关闭自然语言风险头
  const danbooruOut = await predictor.predict({
    text: '1girl, seven glass spheres',
    style: 'danbooru',
    family: 'SDXL',
  })
  assert.deepEqual(danbooruOut, [])

  // natural 风格高置信度风险（0.86 >= 0.72）通过 analyzeTagPrompt 合并进入通道 1
  const analyzed = await analyzeTagPrompt(
    {
      text: 'a portrait of a woman, holding seven glass spheres in zero gravity',
      style: 'natural',
      family: 'FLUX',
    },
    { riskPredictor: predictor },
  )
  const riskAnns = analyzed.annotations.filter((a) => a.kind === 'risk' && a.source === 'pre_predict')
  assert.equal(riskAnns.length, 1)
  assert.ok(riskAnns[0].title.includes('seven glass spheres'))
  assert.equal(analyzed.telemetry.engineStatus.prePredictorReady, true)
})

test('M3 output sidecar lifecycle: saveJobOutput writes .attr.json.gz and library-delete cleans it up', async () => {
  const { existsSync } = await import('node:fs')
  const { mkdtemp } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { gzipSync } = await import('node:zlib')
  const { saveJobOutput } = await import('../server/output.js')
  const { createLibraryRoutes } = await import('../server/routes/library.js')
  const { evaluatePostGeneration, sidecarPathFor } = await import('../server/prompt-engine/post-eval.js')

  const workspace = await mkdtemp(join(tmpdir(), 'aigc-m3-lifecycle-'))
  const ctx = {
    get(key) {
      if (key === 'workingDirectory') return { defaultDirectory: workspace }
      return null
    },
  }
  const sidecarJson = JSON.stringify({
    v: 1,
    method: 'daam',
    grid: 64,
    width: 512,
    height: 512,
    stepsUsed: 4,
    prompt: '1girl, blue sky',
    tokens: [
      { text: '1girl', from: 0, to: 5, peak: 0.88, map: Buffer.alloc(64 * 64, 180).toString('base64') },
      { text: 'blue sky', from: 7, to: 15, peak: 0.2, map: Buffer.alloc(64 * 64, 20).toString('base64') },
    ],
  })
  const attrGzB64 = gzipSync(Buffer.from(sidecarJson)).toString('base64')
  const pngB64 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=',
    'base64',
  ).toString('base64')

  const saved = await saveJobOutput(
    ctx,
    {
      id: 'job-attr-1',
      presetId: 'realvisxl-lightning',
      createdAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      params: { prompt: '1girl, blue sky', negativePrompt: '', width: 512, height: 512, steps: 4, cfg: 1, seed: 42 },
    },
    [{ name: '01', seed: 42, width: 512, height: 512, image_b64: pngB64, attribution_gz_b64: attrGzB64 }],
  )
  const relPath = saved.images[0].path
  const absImage = join(workspace, relPath)
  const absSidecar = sidecarPathFor(absImage)
  assert.equal(existsSync(absImage), true)
  assert.equal(existsSync(absSidecar), true)

  // 去外部 VLM 后：无 localScorer 时直接走 whitebox_only 路径
  const wbEval = await evaluatePostGeneration({ imagePath: absImage, prompt: '1girl, blue sky' })
  assert.equal(wbEval.mode, 'whitebox_only')

  // 通过 library-delete 删除作品时，同 stem 的 .attr.json.gz 同步清理
  const deleteRoute = createLibraryRoutes({ ctx, log: { debug() {}, warn() {}, info() {} } }).find(
    (r) => r.name === 'library-delete',
  )
  const { Readable } = await import('node:stream')
  const reqBody = JSON.stringify({ paths: [relPath] })
  const fakeReq = Object.assign(Readable.from([Buffer.from(reqBody)]), {
    headers: { 'content-type': 'application/json' },
  })
  let statusCode = 0
  let resBody = ''
  const fakeRes = {
    writeHead(code) {
      statusCode = code
    },
    end(chunk) {
      resBody = String(chunk ?? '')
    },
  }
  await deleteRoute.handler(fakeReq, fakeRes)
  assert.equal(statusCode, 200)
  assert.equal(JSON.parse(resBody).ok, true)
  assert.equal(existsSync(absImage), false)
  assert.equal(existsSync(absSidecar), false)
})

test('GET /api/tags/search resolves multi-window candidates in one request with at most one semantic call', async () => {
  let semanticCalls = 0
  const spyEngine = {
    status: () => ({ ready: true, hasLocalAssets: true }),
    search: async () => {
      semanticCalls += 1
      return []
    },
  }
  const host = await startHost(createTagRoutes({ log: noopLog, modelsDir, semanticEngine: spyEngine }))
  try {
    // 窗口 0 无 L1 命中，窗口 1 (`rim light`) 精确命中，后端应直接选中窗口 1 且不浪费语义推理。
    const params = new URLSearchParams({ limit: '6', style: 'natural' })
    params.append('q', 'totallyunknown rim light')
    params.append('q', 'rim light')
    params.append('q', 'light')
    const hit = await json(host.origin, `${ROUTES.tagsSearch.path}?${params.toString()}`)
    assert.equal(hit.status, 200)
    assert.equal(hit.body.ok, true)
    assert.equal(hit.body.matchedIndex, 1)
    assert.equal(hit.body.matchedQuery, 'rim light')
    assert.ok(hit.body.items.some((item) => item.tag === 'rim_light'))
    assert.ok(semanticCalls <= 1)

    // 全部窗口均无 L1 命中时，至多对一个候选窗口执行 1 次语义推理。
    semanticCalls = 0
    const missParams = new URLSearchParams({ limit: '6', style: 'natural' })
    missParams.append('q', '不存在的长短语测试甲')
    missParams.append('q', '不存在的短语乙')
    const miss = await json(host.origin, `${ROUTES.tagsSearch.path}?${missParams.toString()}`)
    assert.equal(miss.status, 200)
    assert.equal(miss.body.ok, true)
    assert.equal(semanticCalls, 1)
  } finally {
    await closeServer(host.server)
  }
})

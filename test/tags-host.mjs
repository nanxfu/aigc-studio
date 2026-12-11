// L1 提示词智能路由的端到端测试：真 HTTP + 真路由表，不依赖 Electron。
//
// 覆盖：/api/tags/status（词库随包可用）、/api/tags/search（中文 / 拼音 / 英文前缀）、
// /api/tags/lint（规则返回与参数裁剪）。词库只读内存，测试不需要 GPU / 网络。
//
// 运行：node test/tags-host.mjs

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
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

    // 生产装配走注入引擎时，`select` 必须真正切换该实例，不能悄悄忽略。
    const selected = await json(host.origin, ROUTES.tagsSemantic.path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'select', profile: 'multilingual-e5-small' }),
    })
    assert.equal(selected.status, 200)
    assert.equal(selected.body.semantic.profile, 'multilingual-e5-small')
    const unknown = await json(host.origin, ROUTES.tagsSemantic.path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'select', profile: 'no-such-profile' }),
    })
    assert.equal(unknown.status, 400)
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

  // 构造 64×64 白盒热力图：token 0 高峰值，token 1 弱峰值且与 token 0 高重叠（IoU > 0.5），token 2 低峰值无重叠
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
      { text: 'blue hat', from: 11, to: 19, peak: 0.5, map: hot },
      { text: 'golden necklace', from: 21, to: 36, peak: 0.1, map: cold },
    ],
  }
  await writeFile(join(dir, 'sample.attr.json.gz'), gzipSync(Buffer.from(JSON.stringify(sidecar))))

  const loaded = await readAttributionSidecar(imgPath)
  assert.equal(loaded?.method, 'daam')

  const evaluated = await evaluatePostGeneration({
    imagePath: imgPath,
    prompt: 'red dress, blue hat, golden necklace',
    family: 'SDXL',
    causalScorer: async () => [
      { index: 0, causalScore: 0.85, map_b64: '' },
      { index: 1, causalScore: 0.48, map_b64: '' },
      { index: 2, causalScore: 0.05, map_b64: '' },
    ],
  })
  assert.equal(evaluated.mode, 'whitebox_only')
  assert.equal(evaluated.clauses.length, 3)
  assert.equal(evaluated.clauses[0].visualStatus, 'hit')
  // 低分且热力区域高重叠 → 注意力竞争（提权会加剧串色，绝不给提权补丁）。
  assert.equal(evaluated.clauses[1].cause, 'attention_competition')
  assert.equal(evaluated.clauses[1].fix, undefined)
  // 低分且无竞争 → 权重不足（SDXL 允许提权）。
  assert.equal(evaluated.clauses[2].cause, 'underweighted')
  assert.equal(evaluated.annotations.length, 2)
  assert.equal(evaluated.annotations[0].kind, 'clause_miss')
  assert.equal(evaluated.annotations[0].source, 'post_attn')
  assert.equal(evaluated.annotations[1].fix?.label, '提权 +0.15')

  // 无白盒 sidecar 且无 causalScorer 时返回 unconfigured，绝不伪造 clauses。
  const unconfigured = await evaluatePostGeneration({
    imagePath: join(dir, 'missing.png'),
    prompt: 'red dress, blue hat, golden necklace',
  })
  assert.equal(unconfigured.mode, 'unconfigured')
  assert.deepEqual(unconfigured.clauses, [])

  // 自然语言系模型（如 FLUX）及空 family 均不吃括号权重语法：underweighted 改为「移至句首」。
  for (const fam of ['FLUX', '']) {
    const nonParenEval = await evaluatePostGeneration({
      imagePath: imgPath,
      prompt: 'red dress, blue hat, golden necklace',
      family: fam,
    })
    assert.equal(nonParenEval.clauses[2].cause, 'underweighted')
    assert.equal(nonParenEval.clauses[2].fix?.label, '移至句首')
    assert.doesNotMatch(nonParenEval.clauses[2].fix?.replacement ?? '', /:1\.15/)
  }

  // causal-only 且超过 8 段从句时：只向 causalScorer 发送前 8 段；第 9+ 段无分时不伪造 0.5，标为 unknown 且不报错。
  const longPrompt = Array.from({ length: 10 }, (_, i) => `clause_${i + 1}`).join(', ')
  let sentCount = 0
  const causalLong = await evaluatePostGeneration({
    imagePath: join(dir, 'no-sidecar.png'),
    prompt: longPrompt,
    family: 'SDXL',
    causalScorer: async ({ clauses: list }) => {
      sentCount = list.length
      return list.map((c, idx) => ({ index: c.index, causalScore: idx === 0 ? 0.1 : 0.9, map_b64: '' }))
    },
  })
  assert.equal(sentCount, 8)
  assert.equal(causalLong.mode, 'whitebox_only')
  assert.equal(causalLong.clauses.length, 10)
  assert.equal(causalLong.clauses[0].visualStatus, 'miss')
  assert.equal(causalLong.clauses[8].visualStatus, 'unknown')
  assert.equal(causalLong.clauses[8].score, null)
  assert.equal(causalLong.clauses[8].cause, 'unknown')
  assert.equal(causalLong.clauses[9].visualStatus, 'unknown')
  assert.equal(causalLong.annotations.length, 1)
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

  // 模型预设为 natural 但实际输入是逗号分隔短标签串时，必须自动跳过，避免对 "2 muscular male" 等短词误报
  const alwaysHigh = createRiskPredictor({
    runner: async ({ clauses }) => clauses.map(() => ({ prob: 0.9 })),
  })
  const tagListUnderNatural = await alwaysHigh.predict({
    text: 'raw nsfw photo, 2 muscular male, gay, deepthroat, blowjob, water splash',
    style: 'natural',
    family: 'SDXL',
  })
  assert.deepEqual(tagListUnderNatural, [])
})

test('M4 production predictor runs the real ONNX head on L2-A sentence vectors', async () => {
  const { createRiskPredictor } = await import('../server/prompt-engine/risk-predictor.js')
  const { createSemanticEngine } = await import('../server/prompt-engine/semantic.js')
  // 768 维确定性替身：只验证「生产分支 = 编码器 → ONNX 头」的形状与阈值，
  // 不依赖下载 752 MB Qwen3 权重；真实编码器路径由 semantic.js 自己的测试覆盖。
  const engine = createSemanticEngine({
    dataDir: await mkdtemp(join(tmpdir(), 'aigc-m4-prod-')),
    profile: 'qwen3-embedding-0.6b',
    // 确定性、非均匀的 768 维替身：生产分支会先 L2 归一化再喂给 ONNX 头。
    embedder: async (text) =>
      Float32Array.from({ length: 768 }, (_, i) => Math.sin(i + String(text).length)),
  })
  const predictor = createRiskPredictor({ semanticEngine: engine })
  try {
    assert.equal(await predictor.ensureLoaded(), true)
    const text = 'a portrait of a woman, holding seven glass spheres'
    const annotations = await predictor.predict({
      text,
      style: 'natural',
      family: 'FLUX',
    })
    assert.ok(Array.isArray(annotations) && annotations.length > 0)
    for (const item of annotations) {
      assert.equal(item.kind, 'risk')
      assert.equal(item.source, 'pre_predict')
      assert.ok(item.detail.includes('容易被模型忽略'))
      assert.ok(!item.detail.includes('%'))
      assert.ok(item.from >= 0 && item.to <= text.length)
    }
  } finally {
    await predictor.dispose()
    await engine.dispose()
  }
})

test('FG-CLIP2 tokenizer matches the official tokenizers output (SentencePiece-BPE + EOS only)', async () => {
  const { loadTokenizerFromJson } = await import('../server/prompt-engine/semantic.js')
  const raw = await readFile('.tmp/fg-clip-tokenizer.json', 'utf8').catch(() => null)
  if (!raw) {
    // `.tmp` 是本地开发产物；CI 没有这份 34 MB tokenizer 时跳过，而不是联网下载。
    console.log('SKIP FG-CLIP tokenizer fixture missing (.tmp/fg-clip-tokenizer.json)')
    return
  }
  const tokenizer = loadTokenizerFromJson(JSON.parse(raw))
  // 官方 tokenizers 的输出（见 test 注释）：无 BOS，只有 EOS；空格 → `▁`。
  assert.deepEqual(tokenizer.encode('a red cat', 64).inputIds.slice(0, 4), [235250, 3118, 4401, 1])
  assert.deepEqual(
    tokenizer.encode('seven glass spheres', 64).inputIds.slice(0, 6),
    [31033, 5570, 61549, 1],
  )
})

test('Qwen3 tokenizer unwraps Sequence(post_processor) and matches the official tokenizers output', async () => {
  const { loadTokenizerFromJson } = await import('../server/prompt-engine/semantic.js')
  const raw = await readFile('.tmp/qwen3-tokenizer.json', 'utf8').catch(() => null)
  if (!raw) {
    console.log('SKIP Qwen3 tokenizer fixture missing (.tmp/qwen3-tokenizer.json)')
    return
  }
  const tokenizer = loadTokenizerFromJson(JSON.parse(raw))
  // 官方 tokenizers：只有 EOS（`<|endoftext|>` = 151643），没有 BOS。
  // Qwen 词表虽然也登记了 `<s>` / `</s>`，但它们不属于这个模板。
  assert.deepEqual(tokenizer.encode('a red cat', 128).inputIds, [64, 2518, 8251, 151643])
})

test('EmbeddingGemma / e5 tokenizers match the official tokenizers output', async () => {
  const { loadTokenizerFromJson } = await import('../server/prompt-engine/semantic.js')
  const cases = [
    { file: '.tmp/gemma-tokenizer.json', limit: 64, expect: [2, 236746, 2604, 5866, 1], cjk: [2, 122365, 237556, 237463, 241168, 1] },
    { file: '.tmp/e5-tokenizer.json', limit: 128, expect: [0, 10, 4842, 7515, 2], cjk: [0, 6, 96398, 1553, 1634, 103104, 2] },
  ]
  for (const item of cases) {
    const raw = await readFile(item.file, 'utf8').catch(() => null)
    if (!raw) {
      console.log(`SKIP tokenizer fixture missing (${item.file})`)
      continue
    }
    const tokenizer = loadTokenizerFromJson(JSON.parse(raw))
    assert.deepEqual(tokenizer.encode('a red cat', item.limit).inputIds, item.expect, item.file)
    assert.deepEqual(tokenizer.encode('校园水手裙', item.limit).inputIds, item.cjk, item.file)
  }
})

test('tokenizer resolves post_processor whether TemplateProcessing is top-level or nested in Sequence', async () => {
  const { loadTokenizerFromJson } = await import('../server/prompt-engine/semantic.js')
  const vocab = { '<s>': 1, '<eos>': 2, '<unk>': 0, a: 10, b: 11, '▁a': 12 }
  const merges = [['▁', 'a'], ['▁', 'b']]
  const base = {
    normalizer: { type: 'Replace', pattern: { String: ' ' }, content: '▁' },
    model: { type: 'BPE', vocab, merges },
    added_tokens: [
      { id: 1, content: '<s>', special: true },
      { id: 2, content: '<eos>', special: true },
    ],
  }
  const template = {
    type: 'TemplateProcessing',
    single: [
      { Sequence: { id: 'A', type_id: 0 } },
      { SpecialToken: { id: '<eos>', type_id: 0 } },
    ],
    special_tokens: { '<eos>': { id: '<eos>', ids: [2], tokens: ['<eos>'] } },
  }
  // 顶层模板：只有 EOS（句首 token 不带 `▁`，词间空格才替换成 `▁`）。
  vocab.b = 11
  vocab['▁b'] = 13
  const flat = loadTokenizerFromJson({ ...base, post_processor: template })
  assert.deepEqual(flat.encode('a b', 16).inputIds, [10, 13, 2])
  // 嵌套在 Sequence 里：必须同样只有 EOS，不能回退成「词表有 <s> 就加 BOS」。
  const nested = loadTokenizerFromJson({
    ...base,
    post_processor: { type: 'Sequence', processors: [{ type: 'ByteLevel' }, template] },
  })
  assert.deepEqual(nested.encode('a b', 16).inputIds, [10, 13, 2])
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

test('M4 risk predictor rejects same-dim mismatched L2-A profile (embeddinggemma-2 vs qwen3)', async () => {
  const { createRiskPredictor } = await import('../server/prompt-engine/risk-predictor.js')
  const { createSemanticEngine } = await import('../server/prompt-engine/semantic.js')
  const engine = createSemanticEngine({
    dataDir: await mkdtemp(join(tmpdir(), 'aigc-m4-mismatch-')),
    profile: 'embeddinggemma-2',
    embedder: async () => Float32Array.from({ length: 768 }, (_, i) => Math.cos(i)),
  })
  const predictor = createRiskPredictor({ semanticEngine: engine })
  try {
    // 随包风险头是 qwen3-embedding-0.6b（768 维）；embeddinggemma-2 也是 768 维但向量空间不同。
    assert.equal(predictor.status().profile, 'qwen3-embedding-0.6b')
    assert.equal(predictor.status().dims, 768)
    assert.equal(await predictor.ensureLoaded(), true)
    assert.equal(predictor.status().ready, false)
    const out = await predictor.predict({
      text: 'a portrait of a woman, holding seven glass spheres',
      style: 'natural',
      family: 'FLUX',
    })
    assert.deepEqual(out, [])
  } finally {
    await predictor.dispose()
    await engine.dispose()
  }
})


test('L2-A startBackgroundDownload loads session before vector build and setProfile updates paths', async () => {
  const { createSemanticEngine } = await import('../server/prompt-engine/semantic.js')
  const dataDir = await mkdtemp(join(tmpdir(), 'aigc-l2a-build-'))
  let runCount = 0
  let shouldPause = false
  const fakeOrt = {
    Tensor: class FakeTensor {
      constructor(type, data, dims) {
        this.type = type
        this.data = data
        this.dims = dims
      }
    },
  }
  const fakeTokenizer = JSON.stringify({
    model: { type: 'Unigram', vocab: [['<s>', 0], ['</s>', 0], ['<unk>', 0], ['▁a', -1]], unk_id: 2 },
  })
  const engine = createSemanticEngine({
    dataDir,
    profile: 'multilingual-e5-small',
    autoResumeMs: 0,
    shouldYield: () => (shouldPause ? 'job_running' : false),
    fetchImpl: async (url) => ({
      ok: true,
      status: 200,
      headers: new Map(),
      arrayBuffer: async () => Buffer.from(String(url).includes('tokenizer') ? fakeTokenizer : 'fake-onnx'),
    }),
    loadRuntime: async () => fakeOrt,
    createSession: async () => ({
      inputNames: ['input_ids', 'attention_mask'],
      async run() {
        runCount += 1
        // 跑完第一批（16 条）后触发让路暂停，验证 startBackgroundDownload 确实先加载了会话并进入了建库循环。
        if (runCount >= 16) shouldPause = true
        return { sentence_embedding: { data: new Float32Array(384).fill(0.1) } }
      },
      async release() {},
    }),
  })
  try {
    const firstPath = engine.paths.dir
    const status = await engine.startBackgroundDownload()
    assert.equal(runCount, 16)
    assert.equal(status.state, 'paused')
    assert.equal(status.vectorBuild?.nextRow, 16)

    // setProfile 切换档位后，engine.paths 必须同步指向新 profile 目录。
    const switched = await engine.setProfile('embeddinggemma-2')
    assert.equal(switched, true)
    assert.notEqual(engine.paths.dir, firstPath)
    assert.ok(engine.paths.dir.endsWith('embeddinggemma-2'))
  } finally {
    await engine.dispose()
  }
})

test('L2-A GPU acceleration toggles via route, persists, and falls back to 0-VRAM CPU when generating', async () => {
  const { createSemanticEngine } = await import('../server/prompt-engine/semantic.js')
  const dataDir = await mkdtemp(join(tmpdir(), 'aigc-l2a-gpu-'))
  let generating = false
  const createdWith = []
  let released = 0
  const fakeOrt = {
    Tensor: class FakeTensor {
      constructor(type, data, dims) {
        this.type = type
        this.data = data
        this.dims = dims
      }
    },
  }
  const fakeTokenizer = JSON.stringify({
    model: { type: 'Unigram', vocab: [['<s>', 0], ['</s>', 0], ['<unk>', 0], ['▁muscle', -1]], unk_id: 2 },
  })
  const engine = createSemanticEngine({
    dataDir,
    profile: 'multilingual-e5-small',
    shouldYield: () => (generating ? 'job_running' : false),
    loadRuntime: async () => fakeOrt,
    createSession: async (_bytes, _ort, meta) => {
      createdWith.push(Boolean(meta?.preferGpu))
      return {
        inputNames: ['input_ids', 'attention_mask'],
        async run() {
          return { sentence_embedding: { data: new Float32Array(384).fill(0.2) } }
        },
        async release() {
          released += 1
        },
      }
    },
  })
  await mkdir(engine.paths.dir, { recursive: true })
  await writeFile(engine.paths.tokenizer, fakeTokenizer, 'utf8')
  await writeFile(engine.paths.model, Buffer.from('fake-onnx'))

  const host = await startHost(createTagRoutes({ log: noopLog, modelsDir, semanticEngine: engine }))
  try {
    // 默认关闭 GPU 加速 → 0 显存 CPU
    assert.equal(engine.status().gpuAccel, false)
    await engine.embedText('muscle', { cache: false })
    assert.deepEqual(createdWith, [false])

    // 通过设置页路由开启空闲 GPU 加速
    const onRes = await json(host.origin, ROUTES.tagsSemantic.path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'gpu', enabled: true }),
    })
    assert.equal(onRes.status, 200)
    assert.equal(onRes.body.semantic.gpuAccel, true)
    assert.equal(onRes.body.semantic.activeBackend, 'gpu')
    assert.deepEqual(createdWith, [false, true])
    assert.equal(released, 1)

    // 本机开始生图 → 自动释放 GPU 会话退回 0 显存 CPU
    generating = true
    await engine.embedText('muscle', { cache: false })
    assert.equal(engine.status().activeBackend, 'native-cpu')
    assert.deepEqual(createdWith, [false, true, false])
    assert.equal(released, 2)

    // 生图结束回到空闲 → 自动升回 GPU
    generating = false
    await engine.embedText('muscle', { cache: false })
    assert.equal(engine.status().activeBackend, 'gpu')
    assert.deepEqual(createdWith, [false, true, false, true])

    // 重建实例应从 active-profile.json 继承 gpuAccel: true
    const reloaded = createSemanticEngine({ dataDir })
    assert.equal(reloaded.status().gpuAccel, true)
    await reloaded.dispose()
  } finally {
    await closeServer(host.server)
    await engine.dispose()
  }
})

test('M5 causalScorer: Diffusers Worker attribution_delta drives whitebox_only evaluation', async () => {
  const { createCausalScorer } = await import('../server/prompt-engine/causal-scorer.js')
  const { evaluatePostGeneration } = await import('../server/prompt-engine/post-eval.js')

  const dir = await mkdtemp(join(tmpdir(), 'aigc-m5-causal-worker-'))
  const imgPath = join(dir, '02.png')
  const prompt = 'red dress, blue hat, golden necklace'
  await writeFile(imgPath, Buffer.from('png'))
  await writeFile(
    join(dir, 'meta.json'),
    JSON.stringify({
      version: 1,
      jobId: 'job-worker-42',
      provider: 'kaggle',
      params: { prompt, negativePrompt: 'blurry', cfg: 6.5 },
      images: [
        { file: '01.png', prompt, negativePrompt: 'blurry' },
        { file: '02.png', prompt, negativePrompt: 'blurry' },
      ],
    }),
    'utf8',
  )

  const captured = []
  const causalScorer = createCausalScorer({
    remoteSession: {
      connection: () => ({ endpoint: 'https://worker.example.trycloudflare.com', token: 'secret-tok' }),
    },
    fetchImpl: async (url, init) => {
      captured.push({ url, headers: init.headers, body: JSON.parse(init.body) })
      return new Response(
        JSON.stringify({
          ok: true,
          method: 'diffusers_delta_v1',
          grid: 64,
          degenerate: false,
          results: [
            { index: 0, causal_score: 0.85, early_score: 0.8, mid_score: 0.9, map_b64: 'AAEC' },
            { index: 1, causal_score: 0.04, early_score: 0.03, mid_score: 0.05, map_b64: 'AwQF' },
            { index: 2, causal_score: 0.68, early_score: 0.52, mid_score: 0.84, map_b64: 'BwgJ' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    },
    logger: noopLog,
  })

  const result = await evaluatePostGeneration({
    imagePath: imgPath,
    prompt,
    family: 'SDXL',
    causalScorer,
  })

  assert.equal(captured.length, 1)
  assert.equal(captured[0].url, 'https://worker.example.trycloudflare.com/attribution_delta')
  assert.equal(captured[0].headers.authorization, 'Bearer secret-tok')
  assert.deepEqual(captured[0].body, {
    jobId: 'job-worker-42',
    taskIndex: 1,
    prompt,
    negativePrompt: 'blurry',
    ablatedPrompts: ['blue hat, golden necklace', 'red dress, golden necklace', 'red dress, blue hat'],
    cfgScale: 6.5,
  })

  assert.equal(result.mode, 'whitebox_only')
  assert.equal(result.clauses[0].visualStatus, 'hit')
  assert.equal(result.clauses[1].cause, 'underweighted')
  assert.equal(result.clauses[1].causalScore, 0.04)
  assert.equal(result.clauses[1].causalSource, 'delta')
  assert.ok(result.clauses[1].fix)
  assert.equal(result.clauses[2].visualStatus, 'partial')
  assert.equal(result.clauses[2].causalScore, 0.68)
})

test('M5 causalScorer: gracefully returns unconfigured on LatentsUnavailable, missing latents, unpatched sd-server, and shouldYield', async () => {
  const { createCausalScorer } = await import('../server/prompt-engine/causal-scorer.js')
  const { evaluatePostGeneration } = await import('../server/prompt-engine/post-eval.js')

  const prompt = 'red dress, blue hat'

  // 1) Worker 返回 404 latents_not_found（LatentsUnavailable）→ 无 sidecar 时优雅回落 unconfigured
  const workerDir = await mkdtemp(join(tmpdir(), 'aigc-m5-worker-404-'))
  const workerImg = join(workerDir, '01.png')
  await writeFile(workerImg, Buffer.from('png'))
  await writeFile(
    join(workerDir, 'meta.json'),
    JSON.stringify({ version: 1, jobId: 'job-expired', provider: 'worker', params: { prompt, cfg: 5 } }),
    'utf8',
  )
  const scorer404 = createCausalScorer({
    remoteSession: { connection: () => ({ endpoint: 'http://127.0.0.1:9999', token: 'tok' }) },
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: { code: 'latents_not_found', message: '快照已过期' } }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      }),
    logger: noopLog,
  })
  const fallback404 = await evaluatePostGeneration({
    imagePath: workerImg,
    prompt,
    causalScorer: scorer404,
  })
  assert.equal(fallback404.mode, 'unconfigured')

  // 2) 本机 sd-server 缺少探针潜变量文件 → 不发起网络请求，优雅回落 unconfigured
  const localDir = await mkdtemp(join(tmpdir(), 'aigc-m5-local-missing-'))
  const localImg = join(localDir, '01.png')
  await writeFile(localImg, Buffer.from('png'))
  await writeFile(
    join(localDir, 'meta.json'),
    JSON.stringify({ version: 1, jobId: 'job-local-1', provider: 'local-gpu', params: { prompt, cfg: 5 } }),
    'utf8',
  )
  let fetchCalled = 0
  const scorerNoLatents = createCausalScorer({
    getLocalGpuEndpoint: () => 'http://127.0.0.1:8188',
    fetchImpl: async () => {
      fetchCalled += 1
      return new Response('{}', { status: 200 })
    },
    logger: noopLog,
  })
  const fallbackMissing = await evaluatePostGeneration({
    imagePath: localImg,
    prompt,
    causalScorer: scorerNoLatents,
  })
  assert.equal(fallbackMissing.mode, 'unconfigured')
  assert.equal(fetchCalled, 0)

  // 3) 存在探针文件但运行的是未打补丁 sd-server（返回 404 / 400）→ 优雅回落 unconfigured
  await writeFile(join(localDir, '01.step008.latents.bin'), Buffer.from('SDCPPLT1'))
  const scorerUnpatched = createCausalScorer({
    getLocalGpuEndpoint: () => 'http://127.0.0.1:8188',
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: 'unknown op attribution::causal_delta' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }),
    logger: noopLog,
  })
  const fallbackUnpatched = await evaluatePostGeneration({
    imagePath: localImg,
    prompt,
    causalScorer: scorerUnpatched,
  })
  assert.equal(fallbackUnpatched.mode, 'unconfigured')

  // 4) shouldYield 触发（生图队列运行中）→ 直接跳过不发请求，回落 unconfigured
  let yieldFetchCalls = 0
  const scorerYield = createCausalScorer({
    remoteSession: { connection: () => ({ endpoint: 'http://127.0.0.1:9999', token: 'tok' }) },
    shouldYield: () => 'job_running',
    fetchImpl: async () => {
      yieldFetchCalls += 1
      return new Response('{}', { status: 200 })
    },
    logger: noopLog,
  })
  const fallbackYield = await evaluatePostGeneration({
    imagePath: workerImg,
    prompt,
    causalScorer: scorerYield,
  })
  assert.equal(fallbackYield.mode, 'unconfigured')
  assert.equal(yieldFetchCalls, 0)
})

test('M5 causalScorer: local sd-server DGL attribution::causal_delta request building and response parsing', async () => {
  const { createCausalScorer } = await import('../server/prompt-engine/causal-scorer.js')
  const { evaluatePostGeneration } = await import('../server/prompt-engine/post-eval.js')

  const dir = await mkdtemp(join(tmpdir(), 'aigc-m5-sdcpp-dgl-'))
  const imgPath = join(dir, '01.png')
  const prompt = 'red dress, blue hat, wooden bridge'
  await writeFile(imgPath, Buffer.from('png'))
  await writeFile(
    join(dir, 'meta.json'),
    JSON.stringify({
      version: 1,
      jobId: 'job-sdcpp-7',
      provider: 'local-gpu',
      params: { prompt, negativePrompt: 'lowres', cfg: 4.5 },
      images: [{ file: '01.png', prompt, negativePrompt: 'lowres' }],
    }),
    'utf8',
  )
  // 写入两个探针步（early step005 + mid step011）验证双步聚合
  const stepEarly = join(dir, '01.step005.latents.bin')
  const stepMid = join(dir, '01.step011.latents.bin')
  await writeFile(stepEarly, Buffer.from('SDCPPLT1early'))
  await writeFile(stepMid, Buffer.from('SDCPPLT1mid'))

  const requests = []
  const causalScorer = createCausalScorer({
    getLocalGpuEndpoint: () => 'http://127.0.0.1:18080',
    localProbeSteps: 2,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body)
      requests.push({ url, body })
      const isMid = body.latents.endsWith('step011.latents.bin')
      return new Response(
        JSON.stringify({
          ok: true,
          degenerate: false,
          grid: 64,
          results: [
            { index: 0, causal_score: 0.9, map: [0.1, 0.1, 0.1] },
            {
              index: 1,
              causal_score: isMid ? 0.6 : 0.4,
              map: isMid ? [0, 0.5, 1] : [0.2, 0.2, 0.2],
            },
            { index: 2, causal_score: 0.85, map: [0.1, 0.1, 0.1] },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    },
    logger: noopLog,
  })

  const evaluated = await evaluatePostGeneration({
    imagePath: imgPath,
    prompt,
    family: 'SDXL',
    causalScorer,
  })

  assert.equal(requests.length, 2)
  assert.equal(requests[0].url, 'http://127.0.0.1:18080/sdcpp/v1/attribution/delta')
  assert.equal(requests[0].body.prompt, prompt)
  assert.equal(requests[0].body.negative_prompt, 'lowres')
  assert.deepEqual(requests[0].body.ablated_prompts, [
    'blue hat, wooden bridge',
    'red dress, wooden bridge',
    'red dress, blue hat',
  ])
  assert.equal(requests[0].body.cfg_scale, 4.5)
  assert.equal(requests[0].body.latents, stepEarly)
  assert.equal(requests[1].body.latents, stepMid)

  assert.equal(evaluated.mode, 'whitebox_only')
  // 双步均值 (0.4 + 0.6) / 2 = 0.5 → partial
  assert.equal(evaluated.clauses[1].causalScore, 0.5)
  assert.equal(evaluated.clauses[1].visualStatus, 'partial')
  // 晚步 float [0, 0.5, 1] → uint8 [0, 128, 255] base64
  assert.equal(evaluated.clauses[1].map, Buffer.from([0, 128, 255]).toString('base64'))
})

test('M5 sd-server probe persistence: saveJobOutput moves latentsPaths into attribution-latents/ and causalScorer discovers them', async () => {
  const { existsSync } = await import('node:fs')
  const { saveJobOutput } = await import('../server/output.js')
  const { createCausalScorer } = await import('../server/prompt-engine/causal-scorer.js')
  const { evaluatePostGeneration } = await import('../server/prompt-engine/post-eval.js')

  const workspace = await mkdtemp(join(tmpdir(), 'aigc-m5-probe-persist-'))
  const stageDir = await mkdtemp(join(tmpdir(), 'aigc-m5-probe-stage-'))
  const stagedEarly = join(stageDir, 'job-local-9.step001.latents.bin')
  const stagedMid = join(stageDir, 'job-local-9.step003.latents.bin')
  await writeFile(stagedEarly, Buffer.from('SDCPPLT1-step1'))
  await writeFile(stagedMid, Buffer.from('SDCPPLT1-step3'))

  const pngB64 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=',
    'base64',
  ).toString('base64')

  const ctx = {
    get(key) {
      if (key === 'workingDirectory') return { defaultDirectory: workspace }
      return null
    },
  }
  const saved = await saveJobOutput(
    ctx,
    {
      id: 'job-local-9',
      presetId: 'lustify-endgame-dmd2',
      provider: 'local-gpu',
      createdAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      params: { prompt: 'red dress, blue hat', negativePrompt: '', width: 512, height: 512, steps: 6, cfg: 1, seed: 7 },
    },
    [{ name: '01', seed: 7, width: 512, height: 512, image_b64: pngB64, latentsPaths: [stagedEarly, stagedMid] }],
  )

  const { dirname } = await import('node:path')
  const absImage = join(workspace, saved.images[0].path)
  const outDir = dirname(absImage)
  const expectedEarly = join(outDir, 'attribution-latents', '01.step001.latents.bin')
  const expectedMid = join(outDir, 'attribution-latents', '01.step003.latents.bin')
  assert.equal(existsSync(expectedEarly), true)
  assert.equal(existsSync(expectedMid), true)
  assert.equal(existsSync(stagedEarly), false)
  assert.equal(existsSync(stagedMid), false)

  const seenLatents = []
  const causalScorer = createCausalScorer({
    getLocalGpuEndpoint: () => 'http://127.0.0.1:18080',
    localProbeSteps: 2,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body)
      seenLatents.push(body.latents)
      return new Response(
        JSON.stringify({
          ok: true,
          degenerate: false,
          grid: 64,
          results: [
            { index: 0, causal_score: 0.9, map_b64: Buffer.from([200]).toString('base64') },
            { index: 1, causal_score: 0.08, map_b64: Buffer.from([12]).toString('base64') },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    },
    logger: noopLog,
  })
  const evaluated = await evaluatePostGeneration({
    imagePath: absImage,
    prompt: 'red dress, blue hat',
    family: 'SDXL',
    causalScorer,
  })
  assert.deepEqual(seenLatents, [expectedEarly, expectedMid])
  assert.equal(evaluated.mode, 'whitebox_only')
  assert.equal(evaluated.clauses[1].cause, 'underweighted')
})

test('video prompt lexicon: supports 5 categories including framing and audio', async () => {
  const { VIDEO_LEXICON, VIDEO_PROMPT_CATEGORIES, searchVideoLexicon } = await import(
    '../shared/video-prompt.js'
  )
  assert.deepEqual(VIDEO_PROMPT_CATEGORIES, ['camera', 'motion', 'pacing', 'framing', 'audio'])
  assert.ok(VIDEO_LEXICON.length >= 50)

  const framingHits = searchVideoLexicon('第一人称', { limit: 5 })
  assert.ok(framingHits.some((item) => item.category === 'framing' && item.tag.includes('POV')))

  const audioHits = searchVideoLexicon('雨声', { category: 'audio', limit: 5 })
  assert.ok(audioHits.length >= 1)
  assert.equal(audioHits[0].category, 'audio')
})

test('M4 risk-predictor: skips static-image risk prediction in video modes', async () => {
  const { createRiskPredictor } = await import('../server/prompt-engine/risk-predictor.js')
  let called = 0
  const predictor = createRiskPredictor({
    runner: async ({ clauses }) => {
      called += 1
      return clauses.map(() => ({ prob: 0.91 }))
    },
  })

  const videoRes = await predictor.predict({
    text: 'A slow dolly zoom toward the character as rain falls outside.',
    style: 'natural',
    family: 'wan',
    mediaMode: 'i2v',
  })
  assert.deepEqual(videoRes, [])
  assert.equal(called, 0)

  const imageRes = await predictor.predict({
    text: 'A glowing glass lantern resting on an antique oak desk.',
    style: 'natural',
    family: 'flux',
    mediaMode: 'image',
  })
  assert.ok(imageRes.length >= 1)
  assert.equal(called, 1)

  // 未校准/视频家族即使漏传 mediaMode 也必须直接跳过，绝不回退到 sdxl
  const ltxWithoutMode = await predictor.predict({
    text: 'The man on the left moves slowly, Audio: natural breathing sounds.',
    style: 'natural',
    family: 'LTX',
  })
  assert.deepEqual(ltxWithoutMode, [])
  assert.equal(called, 1)
})

test('M4 risk-predictor: enforces OOD circuit breaker and Top-2 annotation cap', async () => {
  const { createRiskPredictor } = await import('../server/prompt-engine/risk-predictor.js')

  // 1) 全篇 OOD 熔断：4 段中 3 段（75% >= 60%）同时超阈值 → 静默降级返回 []
  const oodPredictor = createRiskPredictor({
    runner: async ({ clauses }) =>
      clauses.map((_, idx) => ({ prob: idx < 3 ? 0.85 : 0.2 })),
  })
  const oodRes = await oodPredictor.predict({
    text: 'clause one here, clause two here, clause three here, clause four here',
    style: 'natural',
    family: 'FLUX',
    mediaMode: 'image',
  })
  assert.deepEqual(oodRes, [])

  // 2) Top-2 告警预算：6 段中 3 段（50% < 60%）超阈值 → 只保留概率最高的 2 段，按正文偏移升序
  const capPredictor = createRiskPredictor({
    runner: async ({ clauses }) =>
      clauses.map((_, idx) => {
        if (idx === 0) return { prob: 0.78 }
        if (idx === 2) return { prob: 0.94 }
        if (idx === 4) return { prob: 0.88 }
        return { prob: 0.2 }
      }),
  })
  const capRes = await capPredictor.predict({
    text: 'first clause, second ok, third highest, fourth ok, fifth second-high, sixth ok',
    style: 'natural',
    family: 'FLUX',
    mediaMode: 'image',
  })
  assert.equal(capRes.length, 2)
  assert.equal(capRes[0].title, 'third highest')
  assert.equal(capRes[1].title, 'fifth second-high')
})

test('video linter: gates audio_unsupported by preset nativeAudio and flags multi_cut', async () => {
  const { analyzeTagPrompt } = await import('../server/prompt-engine/lexicon.js')
  const audioPrompt =
    'A slow dolly zoom toward two men talking in a dimly lit room. Audio: natural breathing sounds and soft whispers.'

  // LTX-2.5 NSFW 支持原生音画同步：不应误报 audio_unsupported，也不应跑静态图风险头
  const ltxRes = await analyzeTagPrompt({
    text: audioPrompt,
    style: 'natural',
    family: 'LTX',
    presetId: 'ltx-2.5-nsfw',
  })
  assert.equal(
    ltxRes.issues.some((item) => item.id === 'video.audio_unsupported'),
    false,
  )

  // Wan 2.2 Rapid AIO 无原生音频：应温和提示 audio_unsupported
  const wanRes = await analyzeTagPrompt({
    text: audioPrompt,
    style: 'natural',
    family: 'Wan',
    presetId: 'wan22-rapid-aio-nsfw',
  })
  assert.equal(
    wanRes.issues.some((item) => item.id === 'video.audio_unsupported'),
    true,
  )

  // 单段视频塞入 >=2 次切镜：提示 video.multi_cut
  const cutRes = await analyzeTagPrompt({
    text: 'A runner sprints down an alley, cut to a rooftop view, then cuts to a close-up of rain on concrete.',
    style: 'natural',
    family: 'LTX',
    presetId: 'ltx-2.5',
    mediaMode: 't2v',
  })
  assert.equal(
    cutRes.issues.some((item) => item.id === 'video.multi_cut'),
    true,
  )
})

test('local .txt wildcards: parses weights/glosses and integrates into /api/tags/search & status', async () => {
  const { clearWildcardsCache, parseWildcardLines } = await import(
    '../server/prompt-engine/wildcards.js'
  )
  const parsed = parseWildcardLines(
    [
      '# comment line',
      '3::slow orbit around subject | 缓慢环绕',
      'intimate close-up tracking\t近景跟拍',
      'slow orbit around subject',
      '',
    ].join('\n'),
    'camera/custom',
  )
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0].tag, 'slow orbit around subject')
  assert.equal(parsed[0].zh, '缓慢环绕')
  assert.equal(parsed[0].badge, 'camera/custom')
  assert.equal(parsed[1].zh, '近景跟拍')

  const wcDir = await mkdtemp(join(tmpdir(), 'aigc-wildcards-'))
  await mkdir(join(wcDir, 'custom_pack'), { recursive: true })
  await writeFile(
    join(wcDir, 'custom_pack', 'motion_beats.txt'),
    [
      '# custom local wildcard list',
      '2::gentle shoulder sway with steady eye contact | 轻柔晃动眼神交流',
      'smooth over-the-shoulder glide toward window',
    ].join('\n'),
  )
  clearWildcardsCache()

  const wcRoutes = createTagRoutes({ log: noopLog, modelsDir, wildcardsDirs: [wcDir] })
  const wcHost = await startHost(wcRoutes)
  try {
    const statusRes = await json(wcHost.origin, ROUTES.tagsStatus.path)
    assert.equal(statusRes.status, 200)
    assert.equal(statusRes.body.status.wildcards.count, 2)
    assert.equal(statusRes.body.status.wildcards.files, 1)

    const searchByPhrase = await json(
      wcHost.origin,
      `${ROUTES.tagsSearch.path}?q=${encodeURIComponent('shoulder sway')}&style=natural&mediaMode=i2v`,
    )
    assert.equal(searchByPhrase.status, 200)
    assert.equal(searchByPhrase.body.items[0].source, 'wildcard')
    assert.equal(searchByPhrase.body.items[0].tag, 'gentle shoulder sway with steady eye contact')
    assert.deepEqual(searchByPhrase.body.items[0].zh, ['轻柔晃动眼神交流'])
    assert.equal(searchByPhrase.body.items[0].badge, 'custom_pack/motion_beats')

    const searchByGroup = await json(
      wcHost.origin,
      `${ROUTES.tagsSearch.path}?q=${encodeURIComponent('motion_beats')}&style=natural`,
    )
    assert.equal(searchByGroup.status, 200)
    assert.ok(searchByGroup.body.items.some((item) => item.source === 'wildcard'))
  } finally {
    await closeServer(wcHost.server)
    clearWildcardsCache()
  }
})

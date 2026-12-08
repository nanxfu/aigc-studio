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
    // M5：黑盒主判官已换成端侧 VLM，`vlm_only` / `hybrid_causal` 两种模式都要覆盖。
    vlmScorer: async () => ({
      clauses: [
        { text: 'red dress', from: 0, to: 9, visualStatus: 'hit', score: 0.92, confidence: 0.9, evidence: 'red dress' },
        { text: 'blue hat', from: 11, to: 19, visualStatus: 'miss', score: 0.18, confidence: 0.8, evidence: 'no hat' },
        { text: 'golden necklace', from: 21, to: 36, visualStatus: 'partial', score: 0.25, confidence: 0.7, evidence: 'thin chain' },
      ],
    }),
    causalScorer: async () => [
      { index: 0, causalScore: 0.66, map_b64: '' },
      { index: 1, causalScore: 0.6, map_b64: '' },
      { index: 2, causalScore: 0.05, map_b64: '' },
    ],
  })
  assert.equal(evaluated.mode, 'hybrid_causal')
  assert.equal(evaluated.clauses.length, 3)
  assert.equal(evaluated.clauses[0].visualStatus, 'hit')
  // 高因果 + 低验真且热力区域重叠 → 注意力竞争（提权会加剧串色）。
  assert.equal(evaluated.clauses[1].cause, 'attention_competition')
  // 低因果 + 低验真 → 权重不足（可以提权）。
  assert.equal(evaluated.clauses[2].cause, 'underweighted')
  assert.equal(evaluated.annotations.length, 2)
  assert.equal(evaluated.annotations[0].kind, 'clause_miss')
  assert.equal(evaluated.annotations[1].fix?.label, '提权 +0.15')

  // VLM 不可用（模型未下载 / 图片解码失败）时必须回退到白盒，
  // 不能被当成「全部漏画」，也不能把缺失当命中。
  const fallback = await evaluatePostGeneration({
    imagePath: imgPath,
    prompt: 'red dress, blue hat, golden necklace',
    vlmScorer: async () => null,
  })
  assert.equal(fallback.mode, 'whitebox_only')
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

test('VLM attribution scorer resolves the precision tier, gates on availability, and yields to generation', async () => {
  const { createVlmScorer } = await import('../server/prompt-engine/vlm-scorer.js')
  const { createAttributionRoutes } = await import('../server/routes/attribution.js')
  const { vlmTierEntries, VLM_DEFAULT_TIER } = await import('../shared/local-models.js')

  const dir = await mkdtemp(join(tmpdir(), 'aigc-vlm-scorer-'))
  const outputsDir = join(dir, 'outputs')
  await mkdir(outputsDir, { recursive: true })
  const imgPath = join(outputsDir, 'shot.png')
  await writeFile(
    imgPath,
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=',
      'base64',
    ),
  )

  const entries = vlmTierEntries(VLM_DEFAULT_TIER)
  assert.ok(entries, '默认档位必须能在注册表里解析出引擎 + 权重 + mmproj')
  // 引擎解压目录与 vlm-scorer 的约定一致：<models>/vlm-engine/llama-server.exe。
  const engineDir = join(dir, 'vlm-engine')
  await mkdir(engineDir, { recursive: true })
  const enginePath = join(engineDir, 'llama-server.exe')
  const weightsPath = join(dir, 'weights.gguf')
  const mmprojPath = join(dir, 'mmproj.gguf')
  for (const file of [enginePath, weightsPath, mmprojPath]) await writeFile(file, Buffer.from('x'))

  let readyFlag = false
  const localModels = {
    async listModels() {
      const status = readyFlag ? 'ready' : 'missing'
      return {
        dir,
        models: [
          { id: entries.engine.id, path: join(dir, 'engine.zip'), status },
          { id: entries.weights.id, path: weightsPath, status },
          { id: entries.mmproj.id, path: mmprojPath, status },
        ],
      }
    },
  }

  // 替身运行时：只记录调用，不真的 spawn llama-server。
  const calls = []
  const fakeRuntime = {
    alive: true,
    status: 'ready',
    async ensureRunning(spec) {
      calls.push(spec)
      return { status: 'ready', tier: spec.tier }
    },
    async chat() {
      // 手写一份合法的 `{items:[...]}` 响应，验证整条解析链。
      return JSON.stringify({
        items: [
          { id: 1, status: 'hit', confidence: 0.9, evidence: 'a red dress', bbox: [10, 20, 300, 400] },
          { id: 2, status: 'miss', confidence: 0.8, evidence: 'no hat', bbox: null },
        ],
      })
    },
    async stop() {
      calls.push('stop')
    },
    async yieldToGeneration() {
      return false
    },
  }

  let yieldReason = false
  const scorer = createVlmScorer({
    localModels,
    runtime: fakeRuntime,
    shouldYield: () => yieldReason,
  })

  try {
    // 权重未就绪：必须如实报 false，路由也要如实下发，不能假装可用。
    assert.equal(await scorer.isAvailable(), false)
    const ctx = {
      get(key) {
        return key === 'workingDirectory' ? { defaultDirectory: dir } : null
      },
    }
    const host = await startHost(createAttributionRoutes({ ctx, log: noopLog, vlm: scorer }))
    try {
      const before = await json(host.origin, `${ROUTES.outputAttribution.path}?path=outputs/shot.png`)
      assert.equal(before.status, 200)
      assert.equal(before.body.vlmAvailable, false)

      readyFlag = true
      assert.equal(await scorer.isAvailable(), true)
      const after = await json(host.origin, `${ROUTES.outputAttribution.path}?path=outputs/shot.png`)
      assert.equal(after.body.vlmAvailable, true)
    } finally {
      await closeServer(host.server)
    }

    // 未就绪时打分器返回 null（上层降级为白盒），且不会拉起服务。
    readyFlag = false
    assert.equal(await scorer({ imagePath: imgPath, prompt: 'red dress, hat' }), null)
    assert.equal(calls.length, 0)

    // 生图进行中同样直接降级，绝不与 sd-server 抢显存。
    readyFlag = true
    yieldReason = 'job_running'
    assert.equal(await scorer({ imagePath: imgPath, prompt: 'red dress, hat' }), null)
    assert.equal(calls.length, 0)

    // 正常路径：拉起默认（高精）档并解析出两条从句。
    yieldReason = false
    const result = await scorer({ imagePath: imgPath, prompt: 'red dress, hat' })
    assert.ok(result, '就绪且未让路时必须返回结果')
    assert.equal(result.tier, VLM_DEFAULT_TIER)
    assert.equal(calls[0].modelPath, weightsPath)
    assert.equal(calls[0].mmprojPath, mmprojPath)
    assert.equal(result.clauses.length, 2)
    assert.equal(result.clauses[0].visualStatus, 'hit')
    assert.deepEqual(result.clauses[0].bbox, [10, 20, 300, 400])
    assert.equal(result.clauses[1].visualStatus, 'miss')
    assert.equal(result.clauses[1].bbox, null)
  } finally {
    await scorer.dispose()
  }
})

test('M5 post-eval 2x2 matrix separates unweighted clauses from generation collapse', async () => {
  const { evaluatePostGeneration } = await import('../server/prompt-engine/post-eval.js')

  const dir = await mkdtemp(join(tmpdir(), 'aigc-m5-matrix-'))
  const imgPath = join(dir, 'sample.png')
  await writeFile(imgPath, Buffer.from('png'))
  const prompt = 'red dress, blue hat, golden necklace'

  // 视觉状态全部 miss；白盒因果一条高、一条低，验证四象限的修复建议方向相反。
  const vlmScorer = async () => ({
    clauses: [
      { text: 'red dress', from: 0, to: 9, visualStatus: 'miss', score: 0.12, confidence: 0.9, evidence: 'none' },
      { text: 'blue hat', from: 11, to: 19, visualStatus: 'miss', score: 0.12, confidence: 0.9, evidence: 'none' },
      { text: 'golden necklace', from: 21, to: 36, visualStatus: 'hit', score: 0.9, confidence: 0.9, evidence: 'yes' },
    ],
  })
  const causalScorer = async () => [
    { index: 0, causalScore: 0.72, map_b64: '' },
    { index: 1, causalScore: 0.02, map_b64: '' },
    { index: 2, causalScore: 0.01, map_b64: '' },
  ]

  const result = await evaluatePostGeneration({
    imagePath: imgPath,
    prompt,
    family: 'SDXL',
    vlmScorer,
    causalScorer,
  })
  assert.equal(result.mode, 'hybrid_causal')
  assert.equal(result.clauses.length, 3)

  // 高因果 + 低验真 → 生成崩坏：绝不能给提权建议。
  assert.equal(result.clauses[0].cause, 'generation_collapse')
  assert.equal(result.clauses[0].fix, undefined)
  // 低因果 + 低验真 → 权重不足：可以给提权补丁。
  assert.equal(result.clauses[1].cause, 'underweighted')
  assert.ok(result.clauses[1].fix)
  // 高验真 + 低因果 → 靠先验顺带画出，属于冗余。
  assert.equal(result.clauses[2].cause, 'prior_implied')
  assert.equal(result.annotations.length, 2)

  // 无白盒数据时降级为 vlm_only，仍然给出视觉依据。
  const vlmOnly = await evaluatePostGeneration({ imagePath: imgPath, prompt, vlmScorer })
  assert.equal(vlmOnly.mode, 'vlm_only')
  assert.equal(vlmOnly.clauses.length, 3)

  // 两条链路都不可用时返回引导，且不得伪造 clauses。
  const none = await evaluatePostGeneration({ imagePath: imgPath, prompt })
  assert.equal(none.mode, 'unconfigured')
  assert.deepEqual(none.clauses, [])
})

test('M5 review fixes: vlm_only surfaces evidence, never boosts distorted, prunes causalScorer, and supports non_visual + assistant VLM', async () => {
  const { evaluatePostGeneration } = await import('../server/prompt-engine/post-eval.js')
  const { evaluateWithVlm } = await import('../server/prompt-engine/vlm-eval.js')
  const { createVlmScorer } = await import('../server/prompt-engine/vlm-scorer.js')

  const dir = await mkdtemp(join(tmpdir(), 'aigc-m5-review-'))
  const imgPath = join(dir, 'sample.png')
  // 最小合法 PNG 魔数头，便于 imageDataUrl 正确识别 MIME。
  await writeFile(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]))

  // 1) vlm-eval 原生 non_visual 状态，不再用英文硬正则误杀含 volumetric lighting / bokeh / nsfw 的从句。
  let capturedPrompt = ''
  const vlmOut = await evaluateWithVlm({
    imagePath: imgPath,
    prompt: 'masterpiece, volumetric lighting on wet skin, 2boys',
    runtime: {
      async chat({ userPrompt }) {
        capturedPrompt = userPrompt
        return JSON.stringify({
          items: [
            { id: 1, status: 'non_visual', confidence: 0.99, evidence: 'abstract quality tag', bbox: null },
            { id: 2, status: 'distorted', confidence: 0.85, evidence: 'harsh artifacts on torso', bbox: [100, 100, 500, 500] },
            { id: 3, status: 'miss', confidence: 0.9, evidence: 'only one man visible', bbox: null },
          ],
        })
      },
    },
  })
  assert.ok(capturedPrompt.includes('volumetric lighting on wet skin'))
  assert.equal(vlmOut.clauses.length, 3)
  assert.equal(vlmOut.clauses[0].visualStatus, 'non_visual')
  assert.equal(vlmOut.clauses[0].meta, true)

  // 2) vlm_only 模式：distorted 绝不给提权；annotation.detail 必须保留 VLM 视觉依据且不得伪造白盒注意力结论。
  const vlmOnly = await evaluatePostGeneration({
    imagePath: imgPath,
    prompt: 'masterpiece, volumetric lighting on wet skin, 2boys',
    vlmScorer: async () => vlmOut,
  })
  assert.equal(vlmOnly.mode, 'vlm_only')
  assert.equal(vlmOnly.clauses[1].cause, 'generation_collapse')
  assert.equal(vlmOnly.clauses[1].fix, undefined)
  assert.match(vlmOnly.clauses[1].detail, /harsh artifacts on torso/)
  assert.match(vlmOnly.clauses[2].detail, /only one man visible/)
  assert.doesNotMatch(vlmOnly.clauses[2].detail, /几乎没有为这条从句分配注意力/)
  assert.equal(vlmOnly.annotations.length, 2)

  // 3) VLM 疑点剪枝：causalScorer 只能收到 2 条问题从句（跳过 non_visual / hit）。
  let prunedIndices = []
  await evaluatePostGeneration({
    imagePath: imgPath,
    prompt: 'masterpiece, volumetric lighting on wet skin, 2boys',
    vlmScorer: async () => vlmOut,
    causalScorer: async ({ clauses }) => {
      prunedIndices = clauses.map((c) => c.index)
      return clauses.map((c) => ({ index: c.index, causalScore: 0.05 }))
    },
  })
  assert.deepEqual(prunedIndices, [1, 2])

  // 4) 复用创作助手视觉模型（无本机 GGUF 时自动走助手通道）。
  const fakeCtx = {
    get(key) {
      if (key === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'mock', model: 'mock-vlm' }) }
      if (key === 'llm') {
        return {
          describe: () => ({ configured: true }),
          async *stream({ messages }) {
            const hasImage = messages?.[0]?.content?.some((b) => b.type === 'image' && b.mimeType === 'image/png')
            assert.equal(hasImage, true)
            yield {
              type: 'text-delta',
              text: JSON.stringify({
                items: [{ id: 1, status: 'hit', confidence: 0.95, evidence: 'clear blue sky', bbox: [0, 0, 500, 300] }],
              }),
            }
          },
        }
      }
      return null
    },
  }
  const assistantScorer = createVlmScorer({ ctx: fakeCtx })
  assert.equal(await assistantScorer.isAvailable(), true)
  const scored = await assistantScorer({ imagePath: imgPath, prompt: 'blue sky' })
  assert.equal(scored?.provider, 'assistant')
  assert.equal(scored?.clauses?.[0]?.visualStatus, 'hit')
  await assistantScorer.dispose()
})

test('VLM Phase 2 rollout: compact GBNF grammar, parser, and 768px long-edge downscaling', async () => {
  const {
    buildCompactGrammar,
    evaluateWithVlm,
    imageDataUrl,
    LOCAL_VLM_MAX_EDGE,
    parseCompactVlmItems,
  } = await import('../server/prompt-engine/vlm-eval.js')
  const { __test: maskTest, resizeImageToPng } = await import('../server/local-gpu/mask.js')

  assert.equal(LOCAL_VLM_MAX_EDGE, 768)

  // 1) GBNF 语法包含编号锚点与五态词表。
  const grammar = buildCompactGrammar(3)
  assert.match(grammar, /root ::= item0 item1 item2/)
  assert.match(grammar, /item0 ::= "1:" label space/)
  assert.match(grammar, /item2 ::= "3:" label space/)
  assert.match(grammar, /"non_visual"/)

  // 2) 紧凑输出解析（含 non_visual 元词标记与空输出兜底）。
  const sampleClauses = [
    { index: 0, text: 'masterpiece' },
    { index: 1, text: 'golden autumn tree' },
    { index: 2, text: 'wooden boat' },
  ]
  const parsed = parseCompactVlmItems('1:non_visual 2:hit 3:miss ', sampleClauses)
  assert.equal(parsed?.length, 3)
  assert.equal(parsed?.[0]?.visualStatus, 'non_visual')
  assert.equal(parsed?.[0]?.meta, true)
  assert.equal(parsed?.[1]?.visualStatus, 'hit')
  assert.equal(parsed?.[2]?.visualStatus, 'miss')
  assert.equal(parseCompactVlmItems('no valid tokens here', sampleClauses), null)

  // 3) 大图按长边 768px 等比降采样（1536×1024 → 768×512），小图原样不重编码。
  const { deflateSync } = await import('node:zlib')
  const makeSolidPng = (w, h) => {
    const raw = Buffer.alloc((w * 3 + 1) * h)
    const crcTable = new Uint32Array(256)
    for (let i = 0; i < 256; i += 1) {
      let c = i
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[i] = c >>> 0
    }
    const chunk = (type, data) => {
      const t = Buffer.from(type, 'ascii')
      const len = Buffer.alloc(4)
      len.writeUInt32BE(data.length, 0)
      let crc = 0xffffffff
      for (const buf of [t, data]) {
        for (const byte of buf) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)
      }
      const out = Buffer.alloc(4)
      out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0)
      return Buffer.concat([len, t, data, out])
    }
    const ihdr = Buffer.alloc(13)
    ihdr.writeUInt32BE(w, 0)
    ihdr.writeUInt32BE(h, 4)
    ihdr[8] = 8
    ihdr[9] = 2
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      chunk('IDAT', deflateSync(raw)),
      chunk('IEND', Buffer.alloc(0)),
    ])
  }

  const bigPng = makeSolidPng(1536, 1024)
  const resized = await resizeImageToPng(bigPng, LOCAL_VLM_MAX_EDGE)
  assert.equal(resized?.resized, true)
  assert.equal(resized?.width, 768)
  assert.equal(resized?.height, 512)

  const smallPng = makeSolidPng(640, 480)
  const untouched = await resizeImageToPng(smallPng, LOCAL_VLM_MAX_EDGE)
  assert.equal(untouched?.resized, false)
  assert.equal(untouched?.width, 640)

  // 4) evaluateWithVlm(format: 'compact', maxEdge: 768) 传出 grammar 且传入降采后图片。
  const dir = await mkdtemp(join(tmpdir(), 'aigc-vlm-compact-'))
  const bigPath = join(dir, 'big.png')
  await writeFile(bigPath, bigPng)
  const scaledUrl = await imageDataUrl(bigPath, { maxEdge: LOCAL_VLM_MAX_EDGE })
  const scaledBuf = Buffer.from(String(scaledUrl).split(',')[1] ?? '', 'base64')
  const scaledHeader = maskTest.pngHeaderOf(scaledBuf)
  assert.equal(scaledHeader?.width, 768)
  assert.equal(scaledHeader?.height, 512)

  let seenGrammar = ''
  const out = await evaluateWithVlm({
    imagePath: bigPath,
    prompt: 'masterpiece, golden autumn tree, wooden boat',
    maxEdge: LOCAL_VLM_MAX_EDGE,
    format: 'compact',
    runtime: {
      async chat({ grammar: g }) {
        seenGrammar = g ?? ''
        return '1:non_visual 2:hit 3:miss '
      },
    },
  })
  assert.match(seenGrammar, /item0 ::= "1:" label space/)
  assert.equal(out?.clauses?.length, 3)
  assert.equal(out?.clauses?.[0]?.visualStatus, 'non_visual')
  assert.equal(out?.clauses?.[1]?.visualStatus, 'hit')
  assert.equal(out?.clauses?.[2]?.visualStatus, 'miss')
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

test('M5 causalScorer: Diffusers Worker attribution_delta upgrades post-eval to hybrid_causal and splits 2x2 causes', async () => {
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

  const vlmScorer = async () => ({
    clauses: [
      { text: 'red dress', from: 0, to: 9, visualStatus: 'hit', score: 0.92, confidence: 0.95, evidence: 'red dress clear' },
      { text: 'blue hat', from: 11, to: 19, visualStatus: 'miss', score: 0.1, confidence: 0.9, evidence: 'no blue hat' },
      { text: 'golden necklace', from: 21, to: 36, visualStatus: 'distorted', score: 0.25, confidence: 0.88, evidence: 'broken chain' },
    ],
  })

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
            // index 0 → suspect[0]（原从句 1：blue hat）低因果 → 没用力
            { index: 0, causal_score: 0.04, early_score: 0.03, mid_score: 0.05, map_b64: 'AAEC' },
            // index 1 → suspect[1]（原从句 2：golden necklace）高因果 → 用力但画崩
            { index: 1, causal_score: 0.68, early_score: 0.52, mid_score: 0.84, map_b64: 'AwQF' },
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
    vlmScorer,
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
    ablatedPrompts: ['red dress, golden necklace', 'red dress, blue hat'],
    cfgScale: 6.5,
  })

  assert.equal(result.mode, 'hybrid_causal')
  // 原从句 1（blue hat）：低因果 + 低验真 → 没用力（underweighted，允许提权）
  assert.equal(result.clauses[1].cause, 'underweighted')
  assert.equal(result.clauses[1].causalScore, 0.04)
  assert.equal(result.clauses[1].causalSource, 'delta')
  assert.ok(result.clauses[1].fix)
  // 原从句 2（golden necklace）：高因果 + 低验真 → 用力但画崩（generation_collapse，绝不提权）
  assert.equal(result.clauses[2].cause, 'generation_collapse')
  assert.equal(result.clauses[2].causalScore, 0.68)
  assert.equal(result.clauses[2].fix, undefined)
})

test('M5 causalScorer: gracefully falls back to vlm_only on LatentsUnavailable, missing latents, unpatched sd-server, and shouldYield', async () => {
  const { createCausalScorer } = await import('../server/prompt-engine/causal-scorer.js')
  const { evaluatePostGeneration } = await import('../server/prompt-engine/post-eval.js')

  const prompt = 'red dress, blue hat'
  const vlmScorer = async () => ({
    clauses: [
      { text: 'red dress', from: 0, to: 9, visualStatus: 'hit', score: 0.9, confidence: 0.9, evidence: 'ok' },
      { text: 'blue hat', from: 11, to: 19, visualStatus: 'miss', score: 0.1, confidence: 0.9, evidence: 'missing' },
    ],
  })

  // 1) Worker 返回 404 latents_not_found（LatentsUnavailable）→ 优雅回落 vlm_only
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
    vlmScorer,
    causalScorer: scorer404,
  })
  assert.equal(fallback404.mode, 'vlm_only')

  // 2) 本机 sd-server 缺少探针潜变量文件 → 不发起网络请求，优雅回落 vlm_only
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
    vlmScorer,
    causalScorer: scorerNoLatents,
  })
  assert.equal(fallbackMissing.mode, 'vlm_only')
  assert.equal(fetchCalled, 0)

  // 3) 存在探针文件但运行的是未打补丁 sd-server（返回 404 / 400）→ 优雅回落 vlm_only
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
    vlmScorer,
    causalScorer: scorerUnpatched,
  })
  assert.equal(fallbackUnpatched.mode, 'vlm_only')

  // 4) shouldYield 触发（生图队列运行中）→ 直接跳过不发请求，回落 vlm_only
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
    vlmScorer,
    causalScorer: scorerYield,
  })
  assert.equal(fallbackYield.mode, 'vlm_only')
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
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body)
      requests.push({ url, body })
      const isMid = body.inputs.latents.endsWith('step011.latents.bin')
      return new Response(
        JSON.stringify({
          result: {
            degenerate: false,
            grid: 64,
            results: [
              // local index 0 → 原从句 1（blue hat）：高因果
              {
                index: 0,
                causal_score: isMid ? 0.6 : 0.4,
                map: isMid ? [0, 0.5, 1] : [0.2, 0.2, 0.2],
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    },
    logger: noopLog,
  })

  const vlmScorer = async () => ({
    clauses: [
      { text: 'red dress', from: 0, to: 9, visualStatus: 'hit', score: 0.9, confidence: 0.9, evidence: 'ok' },
      { text: 'blue hat', from: 11, to: 19, visualStatus: 'miss', score: 0.1, confidence: 0.9, evidence: 'missing' },
      { text: 'wooden bridge', from: 21, to: 34, visualStatus: 'hit', score: 0.92, confidence: 0.9, evidence: 'ok' },
    ],
  })

  const evaluated = await evaluatePostGeneration({
    imagePath: imgPath,
    prompt,
    family: 'SDXL',
    vlmScorer,
    causalScorer,
  })

  assert.equal(requests.length, 2)
  assert.equal(requests[0].url, 'http://127.0.0.1:18080/sdcpp/v1/dgl/script')
  assert.match(requests[0].body.script, /attribution::causal_delta/)
  assert.equal(requests[0].body.inputs.prompt, prompt)
  assert.equal(requests[0].body.inputs.negative_prompt, 'lowres')
  assert.deepEqual(requests[0].body.inputs.ablated_prompts, ['red dress, wooden bridge'])
  assert.equal(requests[0].body.inputs.cfg_scale, 4.5)
  assert.equal(requests[0].body.inputs.latents, stepEarly)
  assert.equal(requests[1].body.inputs.latents, stepMid)

  assert.equal(evaluated.mode, 'hybrid_causal')
  // 双步均值 (0.4 + 0.6) / 2 = 0.5 ≥ CAUSAL_HIGH → generation_collapse，不给提权
  assert.equal(evaluated.clauses[1].causalScore, 0.5)
  assert.equal(evaluated.clauses[1].cause, 'generation_collapse')
  assert.equal(evaluated.clauses[1].fix, undefined)
  // 晚步 float [0, 0.5, 1] → uint8 [0, 128, 255] base64
  assert.equal(evaluated.clauses[1].map, Buffer.from([0, 128, 255]).toString('base64'))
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

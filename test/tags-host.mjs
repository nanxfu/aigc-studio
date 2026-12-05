// L1 提示词智能路由的端到端测试：真 HTTP + 真路由表，不依赖 Electron。
//
// 覆盖：/api/tags/status（词库随包可用）、/api/tags/search（中文 / 拼音 / 英文前缀）、
// /api/tags/lint（规则返回与参数裁剪）。词库只读内存，测试不需要 GPU / 网络。
//
// 运行：node test/tags-host.mjs

import test from 'node:test'
import assert from 'node:assert/strict'

import { ROUTES } from '../shared/contract.js'
import { lexiconStatus } from '../server/prompt-engine/lexicon.js'
import { createTagRoutes } from '../server/routes/tags.js'
import { closeServer, json, startHost } from './helpers/fake-context.mjs'

const noopLog = { info() {}, warn() {}, debug() {}, error() {} }

const routes = createTagRoutes({ log: noopLog })
const { server, origin } = await startHost(routes)

test.after(() => closeServer(server))

test('tags routes are registered in the contract', () => {
  const paths = new Set(routes.map((route) => route.path))
  assert.ok(paths.has(ROUTES.tagsSearch.path))
  assert.ok(paths.has(ROUTES.tagsLint.path))
  assert.ok(paths.has(ROUTES.tagsStatus.path))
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
})

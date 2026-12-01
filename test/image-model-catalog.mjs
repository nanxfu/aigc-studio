import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { cloudPresetOf, cloudPresetsFor } from '../shared/image-providers.js'
import { createImageModelCatalog } from '../server/image-model-catalog.js'
import { createImageModelRoutes } from '../server/routes/image-models.js'
import { createAgentRoutes } from '../server/routes/agent.js'
import { JobQueue } from '../server/jobs.js'
import { runConditionsOf } from '../web/logic/runConditions.js'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()
const qwen = cloudPresetOf('siliconflow', 'Qwen/Qwen-Image')
const flux = cloudPresetOf('siliconflow', 'black-forest-labs/FLUX.1-dev')
const fal = cloudPresetOf('fal', 'fal-ai/flux/dev')
const video = cloudPresetOf('siliconflow', 'MiniMaxAI/MiniMax-H3')
const response = (ids) => new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }))
function fixture() {
  let config = { vendor: 'siliconflow', baseUrl: 'https://api.siliconflow.cn/v1', apiKey: 'secret-test-key', keys: {} }
  let clock = 1_800_000_000_000
  let reply = () => response([qwen.cloud.model, video.cloud.model, 'unadapted/new-model'])
  const calls = []
  const catalog = createImageModelCatalog({ getConfig: () => config, now: () => clock,
    fetchImpl: (url, options) => { calls.push({ url, options }); return Promise.resolve().then(reply) } })
  return { catalog, calls, configure: (patch) => { config = { ...config, ...patch } },
    reply: (fn) => { reply = fn }, advance: (ms) => { clock += ms } }
}

await check('目录核验：保留精选目录与能力，只标记账号可用性，不引入上游新模型', async () => {
  const f = fixture()
  await f.catalog.refresh()
  const original = cloudPresetsFor('siliconflow')
  const decorated = f.catalog.decorate(original)
  assert.deepEqual(decorated.map((item) => item.id), original.map((item) => item.id))
  assert.equal(decorated.find((item) => item.id === qwen.id).cloud.availability.status, 'available')
  assert.equal(f.catalog.availability(flux).status, 'unavailable')
  assert.equal(f.catalog.availability(video).status, 'available')
  assert.equal(f.catalog.availability(fal), null)
  assert.equal(original[0].cloud.availability, undefined, '不修改共享预设对象')
  assert.equal(decorated[0].supportsReference, original[0].supportsReference)
  assert.equal(f.calls[0].url, 'https://api.siliconflow.cn/v1/models')
  assert.equal(f.calls[0].options.headers.Authorization, 'Bearer secret-test-key')
  assert.ok(!JSON.stringify(decorated).includes('secret-test-key'))
})

await check('缓存：并发合并、TTL、手动刷新、Key / 端点变更立即失效', async () => {
  const f = fixture()
  await Promise.all([f.catalog.refresh(), f.catalog.refresh(), f.catalog.refresh()])
  assert.equal(f.calls.length, 1)
  await f.catalog.refresh()
  assert.equal(f.calls.length, 1)
  await f.catalog.refresh({ force: true })
  assert.equal(f.calls.length, 2)
  f.advance(300_001)
  assert.equal(f.catalog.availability(qwen).status, 'unknown')
  await f.catalog.refresh()
  assert.equal(f.calls.length, 3)
  f.configure({ apiKey: 'changed-key' })
  assert.equal(f.catalog.availability(qwen).status, 'unknown')
  await f.catalog.refresh()
  assert.equal(f.calls[3].options.headers.Authorization, 'Bearer changed-key')
  f.configure({ baseUrl: 'https://proxy.example/v1/' })
  assert.equal(f.catalog.availability(qwen).status, 'unknown')
  await f.catalog.refresh()
  assert.equal(f.calls[4].url, 'https://proxy.example/v1/models')
  f.configure({ apiKey: '', keys: {} })
  await f.catalog.refresh()
  assert.equal(f.calls.length, 5)
  assert.equal(f.catalog.availability(qwen).reason, 'not_configured')
})

await check('网络 / 鉴权 / 非法响应失败标记未验证；成功的空列表才标记不可用', async () => {
  for (const reply of [() => { throw new Error('secret-test-key') },
    () => new Response('secret-test-key', { status: 401 }),
    () => new Response('secret-test-key', { status: 500 }),
    () => new Response('{}'), () => new Response('{"data":[{}]}')]) {
    const f = fixture()
    await f.catalog.refresh()
    f.reply(reply)
    await f.catalog.refresh({ force: true })
    const state = f.catalog.availability(qwen)
    assert.equal(state.status, 'unknown')
    assert.ok(!JSON.stringify(state).includes('secret-test-key'))
    await f.catalog.refresh()
    assert.equal(f.calls.length, 2, '失败后限频，避免轮询持续请求')
  }
  const f = fixture()
  f.reply(() => response([]))
  await f.catalog.refresh()
  assert.equal(f.catalog.availability(qwen).status, 'unavailable')
})

await check('迟到响应：换 Key 后旧请求不会污染新账号状态', async () => {
  const f = fixture()
  let resolveOld
  f.reply(() => new Promise((resolve) => { resolveOld = resolve }))
  const old = f.catalog.refresh()
  await Promise.resolve()
  f.configure({ apiKey: 'new-account' })
  f.reply(() => response([flux.cloud.model]))
  await f.catalog.refresh()
  resolveOld(response([qwen.cloud.model]))
  await old
  assert.equal(f.catalog.availability(flux).status, 'available')
  assert.equal(f.catalog.availability(qwen).status, 'unavailable')
})

await check('生成已返回模型禁用时即时反馈模型卡，手动刷新可恢复', async () => {
  const f = fixture()
  await f.catalog.refresh()
  f.catalog.observeFailure(qwen, new Error('Model disabled.'))
  assert.equal(f.catalog.availability(qwen).status, 'unavailable')
  assert.equal(f.catalog.availability(qwen).reason, 'model_disabled')
  await f.catalog.refresh({ force: true })
  assert.equal(f.catalog.availability(qwen).status, 'available')
})

await check('队列：旧确认卡不可绕过账号模型门控，入队前拒绝且不调用生图', async () => {
  const f = fixture()
  const queue = new JobQueue({ ctx: { logger: () => ({ info() {}, warn() {}, debug() {} }) },
    session: { snapshot: () => ({ provider: 'cloud-api', state: 'ready' }) }, defaultPreset: qwen.id,
    options: { getProvider: () => 'cloud-api', getImageApiConfig: () => ({ vendor: 'siliconflow', apiKey: 'k' }),
      imageModelCatalog: f.catalog } })
  try {
    const result = await queue.submitPrepared({ prompt: 'test', presetId: flux.id, provider: 'cloud-api' })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'image_api_unsupported')
    assert.equal(f.calls.length, 1)
    const blockedPreset = f.catalog.decorate([flux])[0]
    assert.equal(runConditionsOf({ provider: 'cloud-api', preset: blockedPreset }).reason, 'cloud-model-unavailable')
    f.catalog.observeFailure(qwen, new Error('Model disabled.'))
    await assert.rejects(queue.generateCloud({ presetId: qwen.id }), (error) => error.code === 'image_api_unsupported')
  } finally { queue.dispose() }
})

function captureRes() {
  return { writeHead(status) { this.status = status }, end(text) { this.body = JSON.parse(text) } }
}
await check('刷新接口返回相同的模型状态，Agent 排除不可用与未验证模型及当前表单回流', async () => {
  const f = fixture()
  const presets = () => f.catalog.decorate([qwen, flux, fal])
  const route = createImageModelRoutes({ catalog: f.catalog, statePayload: () => ({ presets: presets() }) })[0]
  const refreshed = captureRes()
  await route.handler(null, refreshed)
  assert.equal(refreshed.status, 200)
  assert.equal(refreshed.body.presets[1].cloud.availability.status, 'unavailable')
  for (const fail of [false, true]) {
    if (fail) {
      f.reply(() => new Response('denied', { status: 403 }))
      await f.catalog.refresh({ force: true })
    }
    let runInput
    const routes = createAgentRoutes({ llm: { getSelection: () => ({}) }, tools: {},
      runtime: { run: async (input) => { runInput = input; return { text: 'ok' } } },
      getProvider: () => 'cloud-api', getCloudVendors: () => ['siliconflow'], getPresets: presets,
      preparePresets: () => f.catalog.refresh() })
    const req = Readable.from([Buffer.from(JSON.stringify({ messages: [{ role: 'user', content: '画一张图' }],
      presetId: flux.id, stream: false }))])
    const res = captureRes()
    await routes[0].handler(req, res)
    assert.equal(res.status, 200)
    assert.ok(!runInput.system.includes(flux.id), '已停用的表单模型不能从上下文回流')
    assert.ok(!runInput.system.includes(fal.id), '未配置服务商不可选')
    assert.deepEqual(runInput.allowedPresetIds, fail ? [] : [qwen.id])
    if (fail) assert.match(runInput.system, /可用性未验证/)
  }
})
summary()

import assert from 'node:assert/strict'
import { PUBLIC_PRESETS } from '../shared/models.generated.js'
import { variantRequestOf, activeQualityModeOf } from '../shared/variants.js'
import { downloadProgressOf } from '../web/logic/download.js'
import { createCheckRunner } from './helpers/check.mjs'
import { createTestClient, nodesByClass, findNodes, collectText } from './helpers/render.mjs'
import { NOW } from './helpers/client-fixtures.mjs'

const { check, summary } = createCheckRunner()
const preset = PUBLIC_PRESETS.find(item => item.id === 'realvisxl-lightning')
const key = `${preset.id}::local-q8`
const localGpu = { engineReady: true, configuredPresets: [preset.id], modelStates: { [preset.id]: { ready: true }, [key]: { ready: false } } }
const text = tree => collectText(tree).join(' ')

await check('RealVisXL Q8：点选、关闭重开、生成预检、下载目标和请求体始终一致', async () => {
  const client = await createTestClient({ now: NOW, responses: {
    '/api/state': { provider: 'local-gpu', defaultPreset: preset.id, presets: [preset], localGpu, session: { state: 'absent' }, jobs: [] },
    '/api/history': { items: [] }, '/api/library': { favorites: [], deleted: [] },
    '/api/generate': { id: 'job-q8-preview' },
    '/api/local-gpu/setup': call => ({ ok: true, setup: { phase: call.method === 'POST' ? 'downloading' : 'idle', presetId: call.method === 'POST' ? key : '', downloadedBytes: 0, totalBytes: 1000 } }),
  } })
  let studio
  function Harness() {
    studio = client.hooks.useStudio({ t: client.internals.i18n.fallbackTranslate('zh') })
    return client.react.createElement(client.components.TopBar, { ...studio, t: client.internals.i18n.fallbackTranslate('zh'), defaultModelOpen: true })
  }
  try {
    let tree = await client.mountRaw(Harness, {})
    const q8 = nodesByClass(tree, 'ofs-model-variant-chip').find(item => item.props['aria-label']?.endsWith(' · Q8'))
    q8.props.onClick({ stopPropagation() {} })
    tree = await client.rerenderRaw()
    assert.equal(studio.form.form.variantId, 'local-q8')
    assert.equal(nodesByClass(tree, 'ofs-model-selected-variant').map(text).join(), '极速 · Q8')
    assert.ok(nodesByClass(tree, 'ofs-model-menu').length)
    assert.ok(!client.requests.some(call => call.method === 'POST' && call.path === '/api/local-gpu/setup'))
    nodesByClass(tree, 'ofs-model')[0].props.onClick()
    await client.rerenderRaw()
    nodesByClass(await client.rerenderRaw(), 'ofs-model')[0].props.onClick()
    tree = await client.rerenderRaw()
    assert.equal(nodesByClass(tree, 'ofs-model-variant-chip').find(item => item.props['aria-label']?.endsWith(' · Q8')).props['aria-pressed'], true)
    studio.form.patchForm({ prompt: 'a glass vase on a table' })
    await client.rerenderRaw()
    assert.equal(await studio.actions.generate(), true)
    tree = await client.rerenderRaw()
    const submitted = client.requests.find(call => call.method === 'POST' && call.path === '/api/generate')
    assert.equal(submitted?.body?.variantId, 'local-q8', '可下载模型由 Host 随任务准备，提交体保留同一精度档')
    assert.ok(!client.requests.some(call => call.method === 'POST' && call.path === '/api/local-gpu/setup'), '客户端不在提交前抢先启动下载')
    assert.equal(studio.form.buildBody().variantId, 'local-q8')
    nodesByClass(tree, 'ofs-model-download').find(item => text(item).includes('下载')).props.onClick({ stopPropagation() {} })
    await client.settle()
    tree = await client.rerenderRaw()
    assert.ok(client.requests.some(call => call.path === '/api/local-gpu/setup' && call.body?.variantId === 'local-q8'))
    assert.equal(nodesByClass(tree, 'ofs-queue-badge').map(text).join(), '1')
  } finally { client.unmount() }
})

await check('下载状态池：刷新不覆盖在途目标，迟到查询不覆盖开始，失败轮询重连且速度恢复', async () => {
  let resolveInitial
  let polls = 0
  const initial = new Promise(resolve => { resolveInitial = resolve })
  const client = await createTestClient({ now: NOW, responses: {
    '/api/local-gpu/setup': call => {
      if (call.method === 'POST') return { ok: true, setup: { phase: 'downloading', presetId: key, downloadedBytes: 100, totalBytes: 1000 } }
      if (!new URLSearchParams(call.search).get('presetId')) return initial
      polls += 1
      if (polls === 2) return { ok: false, message: 'offline' }
      return { ok: true, setup: { phase: 'downloading', presetId: key, downloadedBytes: 100 + 100 * polls, totalBytes: 1000 } }
    },
  } })
  let store
  function Harness() { store = client.hooks.useLocalGpuSetup(); return null }
  try {
    await client.mountRaw(Harness, {})
    const refresh = store.refresh()
    await client.settle()
    await store.start(preset.id, 'local-q8')
    resolveInitial({ ok: true, setup: { phase: 'idle' } })
    await refresh
    await client.rerenderRaw()
    assert.equal(store.setup.presetId, key)
    await store.refresh()
    assert.equal(client.requests.filter(call => call.method === 'GET').length, 1)
    await client.advanceTimers(500)
    await client.rerenderRaw()
    assert.ok(store.bytesPerSecond > 0)
    assert.ok(client.requests.some(call => new URLSearchParams(call.search).get('presetId') === preset.id && new URLSearchParams(call.search).get('variantId') === 'local-q8'))
    await client.advanceTimers(800)
    await client.rerenderRaw()
    assert.ok(store.connectionError)
    assert.equal(store.bytesPerSecond, null)
    await client.advanceTimers(1600)
    await client.rerenderRaw()
    assert.equal(store.connectionError, '')
    assert.equal(store.setup.phase, 'downloading')
  } finally { client.unmount() }
})

await check('队列恢复后台下载：切作品库仍显示速度和取消；取消不通知准备完成', async () => {
  const events = []
  const client = await createTestClient({ now: NOW, responses: {
    '/api/local-gpu/setup': call => ({ ok: true, setup: call.body?.action === 'cancel'
      ? { phase: 'idle' }
      : { phase: 'downloading', presetId: key, totalBytes: 1000, downloadedBytes: new URLSearchParams(call.search).get('presetId') ? 600 : 100 } }),
  } })
  let store
  function Harness() {
    store = client.hooks.useLocalGpuSetup({ onReady: event => events.push(event.phase) })
    return client.react.createElement(client.components.TopBar, {
      t: client.internals.i18n.fallbackTranslate('zh'), ui: { view: 'gallery', setView() {}, openSettings() {} },
      compute: { presets: [preset], provider: 'local-gpu', session: { state: 'absent' } },
      form: { form: { presetId: preset.id }, patchForm() {} }, library: {}, defaultQueueOpen: true,
    })
  }
  try {
    let tree = await client.mountRaw(Harness, {})
    assert.equal(nodesByClass(tree, 'ofs-queue-download').length, 1)
    assert.equal(nodesByClass(tree, 'ofs-queue-empty').length, 0)
    assert.ok(text(tree).includes('Q8_0'))
    await client.advanceTimers(800)
    await client.rerenderRaw()
    // 第一次恢复采样建立基线，第二次采样产生速度（没有新字节时真实显示 0）。
    await client.advanceTimers(800)
    tree = await client.rerenderRaw()
    assert.ok(text(tree).includes('/s'))
    await store.cancel()
    tree = await client.rerenderRaw()
    assert.equal(nodesByClass(tree, 'ofs-queue-download').length, 0)
    assert.ok(!events.includes('ready'))
  } finally { client.unmount() }
})

await check('下载取消失败后继续跟踪；saving 不伪装取消成功；重复点击只启动一次', async () => {
  let cancelCount = 0
  const client = await createTestClient({ now: NOW, responses: {
    '/api/local-gpu/setup': call => {
      if (call.body?.action === 'cancel') {
        cancelCount += 1
        return cancelCount === 1 ? { ok: false, message: '取消失败' } : { ok: true, setup: { phase: 'saving', presetId: key, totalBytes: 1000, downloadedBytes: 1000 } }
      }
      return { ok: true, setup: { phase: 'downloading', presetId: key, totalBytes: 1000, downloadedBytes: 500 } }
    },
  } })
  let store
  function Harness() { store = client.hooks.useLocalGpuSetup(); return null }
  try {
    await client.mountRaw(Harness, {})
    await Promise.all([store.start(preset.id, 'local-q8'), store.start(preset.id, 'local-q8')])
    assert.equal(client.requests.filter(call => call.body?.action === 'start').length, 1)
    await store.cancel()
    await client.rerenderRaw()
    assert.equal(store.setup.phase, 'downloading')
    assert.equal(store.active, true)
    assert.equal(store.actionError, '取消失败')
    await store.cancel()
    await client.rerenderRaw()
    assert.equal(store.setup.phase, 'saving')
    assert.equal(store.active, true)
  } finally { client.unmount() }
})

await check('重试未提交成功时，失败任务保留在队列中', async () => {
  for (const success of [false, true]) {
    const removed = []
    const job = { id: 'failed-1', status: 'failed', params: { prompt: 'a vase' }, error: { code: 'network' } }
    const client = await createTestClient({ now: NOW })
    try {
      const tree = await client.mountRaw(client.components.QueuePopover, {
        t: client.internals.i18n.fallbackTranslate('zh'), open: true,
        compute: { queueJobs: [job], focusedJob: job, removeQueueJob: id => removed.push(id), queueAction: async (kind, body) => {
          assert.equal(kind, 'retry'); assert.equal(body.id, job.id); return success
        } },
      })
      await nodesByClass(tree, 'ofs-queue-retry')[0].props.onClick()
      assert.equal(removed.length, 0, '重试会创建新任务；原任务保留用于批次统计与回看')
    } finally { client.unmount() }
  }
})

await check('下载立即完成只选用一次；等待状态刷新时改选精度不会被旧下载抢回', async () => {
  for (const changeDuringRefresh of [false, true]) {
    let release
    let setVariant
    let selections = 0
    const refresh = new Promise(resolve => { release = resolve })
    const client = await createTestClient({ now: NOW, responses: {
      '/api/local-gpu/setup': { ok: true, setup: { phase: 'ready', presetId: key, downloadedBytes: 100, totalBytes: 100 } },
    } })
    function Harness() {
      const [variantId, update] = client.react.useState('local-q8')
      setVariant = update
      return client.react.createElement(client.components.ModelCardPicker, {
        t: client.internals.i18n.fallbackTranslate('zh'), presets: [preset], value: preset.id,
        variantId, provider: 'local-gpu', localGpu, open: true, onOpenChange() {},
        onLocalGpuChanged: () => refresh, onChange: () => { selections += 1 },
      })
    }
    try {
      const tree = await client.mountRaw(Harness, {})
      nodesByClass(tree, 'ofs-model-download')[0].props.onClick({ stopPropagation() {} })
      await client.settle()
      if (changeDuringRefresh) { setVariant('full'); await client.rerenderRaw() }
      release()
      await client.settle()
      assert.equal(selections, changeDuringRefresh ? 0 : 1)
    } finally { release(); client.unmount() }
  }
})

await check('取消由队列发起也清除模型卡的自动选用，迟到完成不抢焦点', async () => {
  const selected = []
  const client = await createTestClient({ now: NOW, responses: {
    '/api/local-gpu/setup': call => ({ ok: true, setup: { phase: call.body?.action === 'cancel' ? 'ready' : 'downloading', presetId: key, totalBytes: 100, downloadedBytes: 100 } }),
  } })
  let store
  function Harness() {
    store = client.hooks.useLocalGpuSetup()
    return client.react.createElement(client.components.ModelCardPicker, {
      t: client.internals.i18n.fallbackTranslate('zh'), presets: [preset], value: preset.id,
      variantId: 'local-q8', provider: 'local-gpu', localGpu, open: true, onOpenChange() {},
      onChange: value => selected.push(value.id),
    })
  }
  try {
    const tree = await client.mountRaw(Harness, {})
    nodesByClass(tree, 'ofs-model-download')[0].props.onClick({ stopPropagation() {} })
    await client.settle()
    await store.cancel()
    await client.settle()
    assert.deepEqual(selected, [])
  } finally { client.unmount() }
})

await check('保存配置阶段禁用队列取消；未知体积使用不定进度，不显示假 0%', async () => {
  const client = await createTestClient({ now: NOW })
  try {
    for (const phase of ['saving', 'downloading']) {
      const tree = await client.mountRaw(client.components.QueuePopover, {
        t: client.internals.i18n.fallbackTranslate('zh'), open: true, compute: { presets: [preset] },
        localDownload: { setup: { phase, presetId: key, downloadedBytes: 10 }, cancel() {}, start() {} },
      })
      assert.equal(nodesByClass(tree, 'ofs-queue-download-progress')[0].props.value, undefined)
      assert.ok(!text(nodesByClass(tree, 'ofs-queue-download')[0]).includes('0%'))
      assert.equal(nodesByClass(tree, 'ofs-queue-cancel')[0].props.disabled, phase === 'saving')
      client.unmount()
    }
  } finally { client.unmount() }
})

await check('未知下载体积、完成前进度与独立本机质量档不显示错误状态', () => {
  assert.equal(downloadProgressOf({ totalBytes: 1000, downloadedBytes: 999, phase: 'downloading' }).percent, 99)
  assert.equal(downloadProgressOf({ totalBytes: 1000, downloadedBytes: 1000, phase: 'saving' }).percent, 99)
  assert.equal(downloadProgressOf({ downloadedBytes: 10 }).percent, null)
  assert.equal(variantRequestOf(preset, 'quality-q8'), 'quality-q8')
  assert.equal(variantRequestOf({ id: preset.id }, 'not-a-variant'), '')
  assert.equal(activeQualityModeOf({ id: preset.id }, 'quality-q8'), 'quality')
})

summary()

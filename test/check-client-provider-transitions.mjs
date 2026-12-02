/** 来源切换的真实 hook 状态流转：延迟、失败、防重入与本机精度档。 */
import assert from 'node:assert/strict'
import { createTestClient, nodesByClass, collectText } from './helpers/render.mjs'
import { preset, toolPreset, historyItem, NOW } from './helpers/client-fixtures.mjs'
import { createCheckRunner } from './helpers/check.mjs'
import { runConditionsOf } from '../web/logic/runConditions.js'
import { publicPresets } from '../shared/contract.js'

const { check, summary } = createCheckRunner()
function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
async function mount(extra = {}, initial = {}, options = {}) {
  let state = { provider: 'kaggle', defaultPreset: preset.id, presets: [preset],
    session: { state: 'absent', provider: 'kaggle' }, jobs: [], hfTokenConfigured: true, ...initial }
  const client = await createTestClient({ ...options, now: NOW, responses: {
    '/api/state': () => state, '/api/history': { items: [] }, '/api/library': { favorites: [], deleted: [] }, ...extra,
  } })
  let studio
  function Harness() {
    studio = client.hooks.useStudio({ t: client.internals.i18n.fallbackTranslate('zh'), initialPrompt: options.restoreSession ? undefined : 'a quiet lake' })
    return client.react.createElement('div', {})
  }
  await client.mountRaw(Harness, {})
  return { client, get studio() { return studio }, update(patch) { state = { ...state, ...patch } } }
}

await check('生成在来源保存期间立即持锁，同 tick 与跨渲染点击只提交一次', async () => {
  const save = deferred(), result = deferred()
  const host = await mount({ '/api/settings': async ({ body }) => { await save.promise; host.update({ provider: body.provider }); return { ok: true } },
    '/api/generate': async () => { await result.promise; return { id: 'new-job' } } })
  const { client } = host
  try {
    const switching = host.studio.compute.switchProvider('colab')
    const first = host.studio.actions.generate()
    assert.equal(await host.studio.actions.generate(), false)
    await client.rerenderRaw()
    assert.equal(host.studio.actions.sending, true)
    assert.equal(await host.studio.actions.generate(), false)
    assert.equal(client.requests.filter(r => r.path === '/api/generate').length, 0)
    save.resolve(); await switching; await client.settle()
    const calls = client.requests.filter(r => r.path === '/api/generate')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].body.provider, 'colab')
    result.resolve(); assert.equal(await first, true)
    await client.rerenderRaw(); assert.equal(host.studio.actions.sending, false)
  } finally { save.resolve(); result.resolve(); client.unmount() }
})

await check('工坊 GPU 任务只读取创作 provider，不因商业 API 改写或阻断', async () => {
  const host = await mount({ '/api/workshop/op': ({ body }) => ({ ok: true, jobId: `job-${body.op}` }) }, {
    provider: 'cloud-api',
    settings: { workshopCloudProvider: 'colab' },
    session: { state: 'absent', provider: 'cloud-api' },
  })
  try {
    const result = await host.studio.actions.runWorkshopOp({ op: 'pbr', path: historyItem.images[0].path })
    assert.equal(result.ok, true)
    const request = host.client.requests.find((entry) => entry.path === '/api/workshop/op')
    assert.equal(request.body.provider, 'cloud-api')
    assert.equal(request.body.workshopCloudProvider, 'colab')
    assert.equal(host.studio.compute.provider, 'cloud-api')
    assert.ok(!host.client.requests.some((entry) => entry.path === '/api/settings' && entry.body.provider))
  } finally { host.client.unmount() }
})

await check('工坊本机 CUDA 任务不等待创作来源保存', async () => {
  const save = deferred()
  let saveSettled = false
  let operationArrivedDuringSave = false
  const host = await mount({
    '/api/settings': async ({ body }) => {
      try {
        await save.promise
        host.update({ provider: body.provider })
        return { ok: true }
      } finally {
        saveSettled = true
      }
    },
    '/api/workshop/op': ({ body }) => {
      operationArrivedDuringSave = !saveSettled
      return { ok: true, jobId: 'local-workshop-job', received: body }
    },
  })
  try {
    const switching = host.studio.compute.switchProvider('colab')
    const operation = host.studio.actions.runWorkshopOp({
      op: 'pbr', path: historyItem.images[0].path, execution: 'local',
    })
    const result = await operation
    assert.equal(result.ok, true)
    const request = host.client.requests.find((entry) => entry.path === '/api/workshop/op')
    assert.equal(request.body.execution, 'local')
    assert.equal(request.body.workshopCloudProvider, undefined)
    assert.equal(operationArrivedDuringSave, true)
    save.resolve()
    await switching
  } finally { save.resolve(); host.client.unmount() }
})

for (const action of ['generate', 'start', 'requeue', 'image-tool', 'workshop', 'mesh3d']) {
  await check(`来源保存失败中止 ${action}，保留错误且不发执行请求`, async () => {
    const save = deferred()
    const host = await mount({ '/api/settings': async () => { await save.promise; throw new Error('provider persistence failed') } },
      { presets: [toolPreset] })
    const { client } = host
    try {
      if (action === 'image-tool') { host.studio.imageTool.openTool('img2img', { image: historyItem.images[0], item: historyItem }); await client.rerenderRaw() }
      const switching = host.studio.compute.switchProvider('colab')
      const performing = action === 'generate' ? host.studio.actions.generate()
        : action === 'start' ? host.studio.compute.startSession()
        : action === 'requeue' ? host.studio.compute.requeueSession()
        : action === 'image-tool' ? host.studio.imageTool.submit()
        : action === 'workshop' ? host.studio.actions.runWorkshopOp({ op: 'pbr', path: historyItem.images[0].path })
        : host.studio.actions.runMesh3d({ sourcePath: historyItem.images[0].path, imageB64: 'example' })
      save.resolve(); assert.equal(await switching, false); await performing
      await client.rerenderRaw()
      assert.equal(host.studio.ui.error.code, 'network')
      assert.equal(client.requests.filter(r => ['/api/generate', '/api/session/start', '/api/workshop/op'].includes(r.path)).length, 0)
    } finally { save.resolve(); client.unmount() }
  })
}

await check('手动启动等待来源保存，并带明确 provider；同 tick 不重复启动', async () => {
  const save = deferred()
  const host = await mount({ '/api/settings': async ({ body }) => { await save.promise; host.update({ provider: body.provider }); return { ok: true } },
    '/api/session/start': { ok: true, session: { state: 'provisioning', provider: 'colab' } } })
  try {
    const switching = host.studio.compute.switchProvider('colab')
    const starting = host.studio.compute.startSession()
    assert.equal(await host.studio.compute.startSession(), false)
    await host.client.settle(); assert.ok(!host.client.requests.some(r => r.path === '/api/session/start'))
    save.resolve(); await switching; assert.equal(await starting, true)
    const calls = host.client.requests.filter(r => r.path === '/api/session/start')
    assert.equal(calls.length, 1); assert.equal(calls[0].body.provider, 'colab')
  } finally { save.resolve(); host.client.unmount() }
})

await check('切换本机只查看：保留模型参数和精度，不启动；手动跨源连接提示已有会话', async () => {
  const flux = { ...preset, id: 'flux2-klein-4b', providers: ['kaggle', 'local-gpu'] }
  const host = await mount({ '/api/settings': ({ body }) => { host.update({ provider: body.provider }); return { ok: true } } },
    { presets: [flux], defaultPreset: flux.id, localGpu: { engineReady: true, configuredPresets: [] },
      session: { state: 'provisioning', provider: 'kaggle' }, jobs: [{ id: 'existing', status: 'waiting-session', provider: 'kaggle', presetId: flux.id, params: {} }] })
  try {
    host.studio.form.patchForm({ variantId: 'local-q8', width: 768, steps: 12, cfg: 3 })
    await host.client.rerenderRaw()
    const before = { ...host.studio.form.form }
    await host.studio.compute.switchProvider('local-gpu'); await host.client.rerenderRaw()
    assert.deepEqual(host.studio.form.form, { ...before, variantId: 'local-q8' }, '本机恢复已保留的 Q8 精度偏好，其余创作参数保持不变')
    assert.ok(!host.client.requests.some(r => ['/api/session/start', '/api/local-gpu/setup'].includes(r.path)))
    assert.equal(host.studio.ui.error, null)
    assert.equal(await host.studio.compute.startSession(), false)
    await host.client.rerenderRaw(); assert.ok(host.studio.ui.toast.text.includes('已有任务会继续执行'))
    assert.ok(!host.client.requests.some(r => r.path === '/api/session/start'))
  } finally { host.client.unmount() }
})

await check('真实固定步数模型：切源、模型下载完成和宿主刷新不重置采样草稿，提交仍锁定合法步数', async () => {
  const flux = publicPresets().find(item => item.id === 'flux2-klein-4b')
  const host = await mount({ '/api/settings': ({ body }) => { host.update({ provider: body.provider }); return { ok: true } } }, {
    presets: [flux], defaultPreset: flux.id, localGpu: { engineReady: true, configuredPresets: [] },
  })
  try {
    host.studio.form.patchForm({ prompt: 'custom sampling draft', width: 768, height: 1024, steps: 12, cfg: 3, seed: '345' })
    await host.client.rerenderRaw()
    const before = { ...host.studio.form.form }
    await host.studio.compute.switchProvider('local-gpu'); await host.client.rerenderRaw()
    const localVariant = host.studio.form.form.variantId
    assert.equal(localVariant, 'local-q4')
    for (const key of ['prompt', 'width', 'height', 'steps', 'cfg', 'seed']) assert.equal(host.studio.form.form[key], before[key], key)
    const body = host.studio.form.buildBody()
    assert.equal(body.steps, flux.steps, '保留草稿不会绕过固定步数提交校验')
    assert.equal(body.cfg, 3)

    host.update({ localGpu: { engineReady: true, configuredPresets: [flux.id], modelStates: { [flux.id]: { ready: true } } } })
    await host.studio.compute.refreshState(); await host.client.settle(); await host.client.rerenderRaw()
    assert.equal(host.studio.form.form.steps, 12, '模型下载状态变化不能重置步数')
    assert.equal(host.studio.form.form.cfg, 3)
    const unchanged = { ...host.studio.form.form }
    host.update({ presets: [JSON.parse(JSON.stringify(flux))], defaultPreset: 'previous-default' })
    await host.studio.compute.refreshState(); await host.client.settle(); await host.client.rerenderRaw()
    assert.deepEqual(host.studio.form.form, unchanged, '等价模型数据与默认项更新不改草稿')

    await host.studio.compute.switchProvider('kaggle'); await host.client.rerenderRaw()
    assert.equal(host.studio.form.form.steps, 12)
    assert.equal(host.studio.form.form.cfg, 3)
    assert.ok(!host.client.requests.some(r => ['/api/generate', '/api/session/start', '/api/local-gpu/setup'].includes(r.path)))
  } finally { host.client.unmount() }
})

await check('固定步数配方更新：同数量模型清单更新时仍校准旧采样', async () => {
  const model = { ...preset, id: 'sampling-recipe', steps: 4, cfg: 1 }
  const host = await mount({}, { presets: [model], defaultPreset: model.id })
  try {
    host.studio.form.patchForm({ steps: 12, cfg: 3 })
    await host.client.rerenderRaw()
    host.update({ presets: [{ ...model, steps: 5, cfg: 1.5 }] })
    await host.studio.compute.refreshState(); await host.client.settle(); await host.client.rerenderRaw()
    assert.equal(host.studio.form.form.steps, 5, '实际采样规则升级仍执行固定步数校准')
    assert.equal(host.studio.form.form.cfg, 1.5)
  } finally { host.client.unmount() }
})

await check('质量模型配方更新：更新推荐值不覆盖用户手调的范围步数与 CFG', async () => {
  const flux = publicPresets().find(item => item.id === 'flux2-klein-4b')
  const host = await mount({}, { presets: [flux], defaultPreset: flux.id })
  try {
    host.studio.form.patchForm({ variantId: 'quality', steps: 43, cfg: 4.5 })
    await host.client.rerenderRaw()
    host.update({ presets: [{ ...flux, steps: 5 }] })
    await host.studio.compute.refreshState(); await host.client.settle(); await host.client.rerenderRaw()
    assert.equal(host.studio.form.form.variantId, 'quality')
    assert.equal(host.studio.form.form.steps, 43)
    assert.equal(host.studio.form.form.cfg, 4.5)
  } finally { host.client.unmount() }
})

await check('恢复旧会话：首次载入仍把过期固定步数对齐到当前配方', async () => {
  for (const provider of ['kaggle', 'local-gpu']) {
    const model = { ...preset, id: 'realvisxl-lightning', steps: 5, cfg: 1.5 }
    const session = { form: { presetId: model.id, prompt: 'restored draft', steps: 4, cfg: 1, width: 768, height: 1024 } }
    const host = await mount({}, { provider, presets: [model], defaultPreset: model.id }, {
      restoreSession: true, sessionStorage: { getItem: () => JSON.stringify(session), setItem() {} },
    })
    try {
      assert.equal(host.studio.form.form.steps, 5, provider)
      assert.equal(host.studio.form.form.cfg, 1.5, provider)
      assert.equal(host.studio.form.form.prompt, 'restored draft')
      assert.equal(host.studio.form.form.width, 768)
    } finally { host.client.unmount() }
  }
})

await check('模型切源成功提示等待保存结果，失败不报成功', async () => {
  const save = deferred()
  const target = { ...preset, id: 'sdxl-turbo' }
  const host = await mount({ '/api/settings': async () => { await save.promise; throw new Error('save failed') } }, { presets: [preset, target] })
  try {
    host.studio.actions.applyModePreset(target, 'colab'); await host.client.rerenderRaw()
    assert.ok(!host.studio.ui.toast?.text.includes('已自动切换'))
    save.resolve(); await host.client.settle(); await host.client.rerenderRaw()
    assert.equal(host.studio.compute.provider, 'kaggle')
    assert.ok(!host.studio.ui.toast?.text.includes('已自动切换'))
  } finally { save.resolve(); host.client.unmount() }
})

await check('算力面板与模型卡按当前 Q8 判断下载，不跟随旧会话模型', async () => {
  const flux = { ...preset, id: 'flux2-klein-4b', providers: ['local-gpu'] }
  const localGpu = { engineReady: true, configuredPresets: [flux.id], modelStates: { [flux.id]: { ready: true } } }
  assert.equal(runConditionsOf({ provider: 'local-gpu', preset: flux, variantId: 'local-q8', localGpu }).reason, 'local-model-missing')
  const client = await createTestClient({ now: NOW, responses: {} })
  try {
    const tree = await client.mountRaw(client.components.TopBar, {
      t: client.internals.i18n.fallbackTranslate('zh'), isEn: false, defaultOpen: true,
      ui: { view: 'studio', setView() {}, openLogs() {}, openSettings() {} },
      form: { form: { presetId: flux.id, variantId: 'local-q8' }, patchForm() {}, selectPreset() {} },
      compute: { provider: 'local-gpu', session: { state: 'absent', provider: 'local-gpu', presetId: 'sdxl-lightning' }, sessionState: 'absent', presets: [flux], localGpu }, library: {}, actions: {},
    })
    assert.ok(collectText(nodesByClass(tree, 'ofs-popover-action')[0]).join('').includes('下载模型'))
  } finally { client.unmount() }
  const modelClient = await createTestClient({ now: NOW, responses: {} })
  try {
    const tree = await modelClient.mountRaw(modelClient.components.ModelCardPicker, { t: modelClient.internals.i18n.fallbackTranslate('zh'), presets: [flux], value: flux.id,
      variantId: 'local-q8', provider: 'local-gpu', localGpu, open: true, onOpenChange() {}, onChange() {} })
    assert.ok(nodesByClass(tree, 'ofs-model-download').length > 0)
  } finally { modelClient.unmount() }
})

await check('本机图片重绘缺模型时保留编辑，提示下载且不入队', async () => {
  const local = { ...toolPreset, id: 'realvisxl-lightning', providers: ['local-gpu'] }
  const host = await mount({}, { provider: 'local-gpu', presets: [local], defaultPreset: local.id,
    localGpu: { engineReady: true, configuredPresets: [], modelStates: {} } })
  try {
    host.studio.imageTool.openTool('img2img', { image: historyItem.images[0], item: historyItem }); await host.client.rerenderRaw()
    assert.equal(await host.studio.imageTool.submit(), false); await host.client.rerenderRaw()
    assert.equal(host.studio.imageTool.editorOpen, true)
    assert.equal(host.studio.ui.modelPickerRequest.presetId, local.id)
    assert.ok(!host.client.requests.some(r => r.path === '/api/generate'))
  } finally { host.client.unmount() }
})

await check('后端启动返回 local_model_missing 时保留准确的下载指引', async () => {
  const host = await mount({ '/api/session/start': { ok: false, session: { state: 'error', error: { code: 'local_model_missing', message: 'missing model' } } } })
  try {
    assert.equal(await host.studio.compute.startSession(), false); await host.client.rerenderRaw()
    assert.equal(host.studio.ui.error.code, 'local_model_missing')
    assert.equal(host.studio.guidance.kind, 'local-model')
  } finally { host.client.unmount() }
})

await check('连续切源串行保存，仅最新来源显示成功并用于下一次生成', async () => {
  const colabSave = deferred(), localSave = deferred()
  const host = await mount({ '/api/settings': async ({ body }) => {
    await (body.provider === 'colab' ? colabSave.promise : localSave.promise)
    host.update({ provider: body.provider }); return { ok: true }
  }, '/api/generate': { id: 'latest-provider-job' } }, {
    localGpu: { engineReady: true, configuredPresets: [preset.id] },
  })
  try {
    const a = host.studio.compute.switchProvider('colab')
    const b = host.studio.compute.switchProvider('local-gpu')
    const generating = host.studio.actions.generate()
    assert.equal(host.client.requests.filter(r => r.path === '/api/settings').length, 1)
    colabSave.resolve(); assert.equal(await a, false); await host.client.settle()
    assert.equal(host.client.requests.filter(r => r.path === '/api/settings').length, 2)
    assert.ok(!host.client.requests.some(r => r.path === '/api/generate'))
    localSave.resolve(); assert.equal(await b, true); assert.equal(await generating, true)
    assert.equal(host.client.requests.find(r => r.path === '/api/generate').body.provider, 'local-gpu')
  } finally { colabSave.resolve(); localSave.resolve(); host.client.unmount() }
})

await check('最新来源保存失败回退最后一次成功来源，等待的生成中止', async () => {
  const colabSave = deferred(), localSave = deferred()
  const host = await mount({ '/api/settings': async ({ body }) => {
    await (body.provider === 'colab' ? colabSave.promise : localSave.promise)
    if (body.provider === 'local-gpu') throw new Error('latest save failed')
    host.update({ provider: body.provider }); return { ok: true }
  } })
  try {
    const a = host.studio.compute.switchProvider('colab')
    const b = host.studio.compute.switchProvider('local-gpu')
    const generating = host.studio.actions.generate()
    colabSave.resolve(); await a; await host.client.settle()
    localSave.resolve(); assert.equal(await b, false); assert.equal(await generating, false)
    await host.client.rerenderRaw()
    assert.equal(host.studio.compute.provider, 'colab')
    assert.equal(host.studio.ui.error.code, 'network')
    assert.ok(!host.client.requests.some(r => r.path === '/api/generate'))
  } finally { colabSave.resolve(); localSave.resolve(); host.client.unmount() }
})

await check('Q8 下载的开始、轮询与选用始终携带同一精度档', async () => {
  const flux = { ...preset, id: 'flux2-klein-4b', providers: ['local-gpu'] }
  const client = await createTestClient({ now: NOW, responses: {
    '/api/local-gpu/setup': ({ method }) => ({ ok: true, setup: { phase: method === 'POST' ? 'downloading' : 'ready', totalBytes: 100, downloadedBytes: method === 'POST' ? 0 : 100 } }),
  } })
  const selected = []
  try {
    const tree = await client.mountRaw(client.components.ModelCardPicker, {
      t: client.internals.i18n.fallbackTranslate('zh'), presets: [flux], value: flux.id, variantId: 'local-q8', provider: 'local-gpu',
      localGpu: { engineReady: true, configuredPresets: [], modelStates: {} }, open: true, onOpenChange() {}, onChange: (item, meta) => selected.push(meta),
    })
    nodesByClass(tree, 'ofs-model-download')[0].props.onClick({ stopPropagation() {} })
    await client.settle(); await client.advanceTimers(900); await client.settle()
    const setup = client.requests.filter(r => r.path === '/api/local-gpu/setup')
    assert.equal(setup[0].body.variantId, 'local-q8')
    assert.ok(setup.some(r => r.method === 'GET' && r.search.includes('variantId=local-q8')))
    assert.deepEqual(selected, [{ variantId: 'local-q8' }])
  } finally { client.unmount() }
})

await check('本机模型错误卡的下载按钮定位失败模型及精度档，不引导升级 Worker', async () => {
  const client = await createTestClient({ now: NOW, responses: {} })
  const opened = []
  try {
    const tree = await client.mountRaw(client.components.GuidanceCard, {
      t: client.internals.i18n.fallbackTranslate('zh'),
      guidance: { kind: 'local-model', code: 'local_model_missing', detail: '', dismiss() {} },
      compute: { provider: 'local-gpu', activePresetId: 'sdxl-lightning', session: null,
        focusedJob: { presetId: 'flux2-klein-4b', variantId: 'local-q8', error: { code: 'local_model_missing' } } },
      actions: {}, ui: { openModelPicker: (...args) => opened.push(args) },
    })
    const text = collectText(tree).join('')
    assert.ok(text.includes('本机模型尚未准备好'))
    assert.ok(!text.includes('Worker'))
    const download = nodesByClass(tree, 'ofs-guidance-actions').flatMap(node => node.children || []).find(node => collectText(node).join('').includes('下载模型'))
    assert.ok(download)
    await download.props.onClick()
    assert.deepEqual(opened, [['flux2-klein-4b', 'local-q8']])
  } finally { client.unmount() }
})

summary()

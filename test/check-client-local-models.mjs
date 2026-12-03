import assert from 'node:assert/strict'

import { LOCAL_MODELS } from '../shared/local-models.js'
import { localGpuAllModelAssets, localGpuAssetOf, localGpuDiskUsageBytesOf } from '../shared/local-gpu-assets.js'
import { createCheckRunner } from './helpers/check.mjs'
import { createTestClient, collectText, findNodes } from './helpers/render.mjs'
import { appSettingsView, settingsView, NOW } from './helpers/client-fixtures.mjs'

const { check, summary } = createCheckRunner()
const text = tree => collectText(tree).join('')
const button = (tree, label) => findNodes(tree, n => n.type === 'button' && text(n) === label)[0]
const group = (tree, id) => findNodes(tree, n => n.props?.['data-model-group'] === id)[0]
const version = (tree, id) => findNodes(tree, n => n.props?.['data-local-gen-id'] === id)[0]

async function mount({ models = [], gpu = {}, setup = { phase: 'idle' }, overrideDir = '', failDir = false, failStart = false } = {}) {
  let localGpu = { engineReady: true, modelStates: {}, ...gpu }
  let modelItems = models
  let currentSetup = setup
  let customDir = 'D:/AI/models'
  let failures = failStart ? 1 : 0
  const client = await createTestClient({ now: NOW, testBuild: true, responses: {
    '/api/settings': { ok: true, settings: settingsView },
    '/api/app-settings': { ok: true, settings: appSettingsView },
    '/api/local-gpu/config': () => ({ ok: true, config: localGpu }),
    '/api/local-models/hardware': { ok: true, hardware: null },
    '/api/local-models': () => ({ ok: true, dir: customDir || 'C:/default/models', customDir, defaultDir: 'C:/default/models', overrideDir, models: modelItems }),
    '/api/local-models/dir': ({ body }) => {
      if (failDir) throw new Error('Directory unavailable')
      customDir = body.dir
      return { ok: true, dir: customDir || 'C:/default/models', customDir, defaultDir: 'C:/default/models', models: modelItems }
    },
    '/api/local-gpu/setup': ({ method, body }) => {
      if (method === 'POST') {
        const key = `${body.presetId}${body.variantId && body.variantId !== 'local-q4' ? '::' + body.variantId : ''}`
        if (body.action === 'cancel') currentSetup = { phase: 'cancelled', presetId: key }
        else if (failures-- > 0) return { ok: false, message: 'Download interrupted' }
        else currentSetup = { phase: 'downloading', presetId: key, downloadedBytes: 512, totalBytes: 1024 }
      }
      return { ok: true, setup: currentSetup }
    },
    '/api/local-gpu/models/delete': ({ body }) => {
      const key = body.presetId + (body.variantId ? '::' + body.variantId : '')
      localGpu = { ...localGpu, modelStates: { ...localGpu.modelStates, [key]: { ready: false } } }
      return { ok: true, setup: { phase: 'idle' } }
    },
    '/api/local-models/toggle': ({ body }) => {
      modelItems = modelItems.map(item => item.id === body.id ? { ...item, disabled: !body.enabled } : item)
      return { ok: true }
    },
  } })
  const tree = await client.mountRaw(client.components.SettingsDrawer, {
    t: client.internals.i18n.fallbackTranslate('zh'), ui: {}, defaultTab: 'local-models', onClose() {},
  })
  return { client, tree, refresh: () => client.rerenderRaw(), getGpu: () => localGpu }
}

await check('本机模型：默认管理列表只显示已下载、进行中、失败和停用项；添加入口按模型分组', async () => {
  const fixture = await mount({ models: LOCAL_MODELS.slice(0, 3).map((item, index) => ({ ...item, status: index === 0 ? 'ready' : index === 1 ? 'error' : 'missing' })) })
  try {
    let tree = fixture.tree
    assert.equal(findNodes(tree, n => n.props?.['data-model-group']).length, 0)
    assert.equal(findNodes(tree, n => n.props?.['data-model-id']).length, 2)
    assert.equal(findNodes(tree, n => n.props?.['data-model-id'])[0].props['data-model-id'], LOCAL_MODELS[1].id, '失败项目优先')
    button(tree, '添加模型').props.onClick(); tree = await fixture.refresh()
    const groups = findNodes(tree, n => n.props?.['data-model-group'])
    const catalogIds = [...new Set(localGpuAllModelAssets().filter(item => item.available !== false).map(item => item.presetId))]
    assert.deepEqual(groups.map(node => node.props['data-model-group']).sort(), catalogIds.sort(), '添加目录覆盖所有可用模型，每个模型只出现一组')
    assert.equal(findNodes(tree, n => n.props?.['data-local-gen-id']).length, 0, '版本默认收起')
    findNodes(group(tree, 'flux2-klein-4b'), n => n.type === 'button')[0].props.onClick(); tree = await fixture.refresh()
    assert.equal(findNodes(group(tree, 'flux2-klein-4b'), n => n.props?.['data-local-gen-id']).length, 4)
    button(tree, '收起目录').props.onClick(); tree = await fixture.refresh()
    assert.equal(findNodes(tree, n => n.props?.['data-model-group']).length, 0)
  } finally { fixture.client.unmount() }
})

await check('本机模型：Q8 下载失败自动展开，重试和取消始终携带准确版本', async () => {
  const fixture = await mount({ failStart: true })
  try {
    let tree = fixture.tree
    button(tree, '添加模型').props.onClick(); tree = await fixture.refresh()
    findNodes(group(tree, 'flux2-klein-4b'), n => n.type === 'button')[0].props.onClick(); tree = await fixture.refresh()
    button(version(tree, 'flux2-klein-4b::local-q8'), '下载').props.onClick()
    await fixture.client.settle(); tree = await fixture.refresh()
    assert.ok(text(version(tree, 'flux2-klein-4b::local-q8')).includes('Download interrupted'))
    button(version(tree, 'flux2-klein-4b::local-q8'), '重试').props.onClick()
    await fixture.client.settle(); tree = await fixture.refresh()
    assert.ok(text(version(tree, 'flux2-klein-4b::local-q8')).includes('50%'))
    button(version(tree, 'flux2-klein-4b::local-q8'), '取消').props.onClick()
    await fixture.client.settle()
    const controls = fixture.client.requests.filter(r => r.path === '/api/local-gpu/setup' && r.method === 'POST')
    assert.deepEqual(controls.map(r => r.body), [
      { action: 'start', presetId: 'flux2-klein-4b', variantId: 'local-q8' },
      { action: 'start', presetId: 'flux2-klein-4b', variantId: 'local-q8' },
      { action: 'cancel', presetId: 'flux2-klein-4b', variantId: 'local-q8' },
    ])
    assert.ok(!fixture.client.requests.some(r => r.path === '/api/generate' || r.path === '/api/session/start'))
  } finally { fixture.client.unmount() }
})

await check('本机模型：清理 Q8 保留 Q4 与共享磁盘计数，下载目录不用重新打开', async () => {
  const fixture = await mount({ gpu: { modelStates: { 'flux2-klein-4b': { ready: true }, 'flux2-klein-4b::local-q8': { ready: true } } } })
  try {
    let tree = fixture.tree
    const before = localGpuDiskUsageBytesOf(fixture.getGpu())
    findNodes(group(tree, 'flux2-klein-4b'), n => n.type === 'button')[0].props.onClick(); tree = await fixture.refresh()
    button(version(tree, 'flux2-klein-4b::local-q8'), '清理').props.onClick(); tree = await fixture.refresh()
    assert.ok(text(version(tree, 'flux2-klein-4b::local-q8')).includes('仅删除不再被其他挡位复用的权重文件'))
    button(version(tree, 'flux2-klein-4b::local-q8'), '确认清理').props.onClick()
    await fixture.client.settle(); tree = await fixture.refresh()
    assert.equal(fixture.getGpu().modelStates['flux2-klein-4b'].ready, true)
    assert.equal(fixture.getGpu().modelStates['flux2-klein-4b::local-q8'].ready, false)
    assert.equal(before - localGpuDiskUsageBytesOf(fixture.getGpu()), localGpuAssetOf('flux2-klein-4b', 'local-q8').files[0].bytes)
    assert.ok(group(tree, 'flux2-klein-4b'))
    assert.ok(text(version(tree, 'flux2-klein-4b::local-q8')).includes('共享组件已复用'))
    assert.equal(fixture.client.requests.filter(r => r.path === '/api/local-gpu/models/delete').length, 1)
  } finally { fixture.client.unmount() }
})

await check('本机模型：打开页面恢复外部下载，失败或未知总量仍可取消与重试', async () => {
  const fixture = await mount({ setup: { phase: 'downloading', presetId: 'qwen-image-2.1::local-q8', downloadedBytes: 200, totalBytes: 0 } })
  try {
    const tree = await fixture.refresh()
    const active = version(tree, 'qwen-image-2.1::local-q8')
    assert.ok(active, '外部启动的下载自动进入管理列表并展开')
    assert.equal(findNodes(active, n => n.type === 'progress')[0].props.value, undefined)
    assert.ok(button(active, '取消'))
  } finally { fixture.client.unmount() }
})

await check('本机模型：目录摘要可展开，保存失败保留草稿和关闭保护', async () => {
  const fixture = await mount({ failDir: true })
  try {
    let tree = fixture.tree
    assert.equal(findNodes(tree, n => n.props?.className === 'ofs-local-storage-summary').length, 1)
    button(tree, '更改').props.onClick(); tree = await fixture.refresh()
    const input = findNodes(tree, n => n.type === 'input' && n.props?.['aria-label'] === '本机模型目录')[0]
    input.props.onChange({ target: { value: 'E:/models' } }); tree = await fixture.refresh()
    findNodes(tree, n => n.type === 'input' && n.props?.['aria-label'] === '本机模型目录')[0].props.onBlur()
    await fixture.client.settle(); tree = await fixture.refresh()
    assert.ok(text(tree).includes('本地服务暂无响应'), '保存失败给出可读网络提示')
    assert.equal(findNodes(tree, n => n.type === 'input' && n.props?.['aria-label'] === '本机模型目录')[0].props.value, 'E:/models')
    findNodes(tree, n => n.props?.['aria-label'] === '关闭设置')[0].props.onClick(); tree = await fixture.refresh()
    assert.ok(text(tree).includes('设置有未保存的修改'))
  } finally { fixture.client.unmount() }
})

summary()

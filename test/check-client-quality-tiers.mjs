/** 档位跨入口回归：真实领域 hook、请求预检与模型卡准备候选。 */
import assert from 'node:assert/strict'
import { publicPresets } from '../shared/contract.js'
import { createTestClient, collectText, findNodes } from './helpers/render.mjs'
import { studioResponses, probeOk } from './helpers/client-fixtures.mjs'

const presets = publicPresets()
const flux = presets.find(p => p.id === 'flux2-klein-4b')
let state = {
  provider: 'kaggle', defaultPreset: flux.id, presets,
  session: { state: 'idle', provider: 'kaggle' }, jobs: [], lastJob: null, probe: probeOk,
  localGpu: { engineReady: true, modelStates: { [`${flux.id}::quality-q8`]: { ready: true } } },
}
const client = await createTestClient({ testBuild: true, responses: studioResponses(state, { items: [] }, {
  '/api/state': () => state,
  '/api/settings': ({ method, body }) => {
    if (method === 'POST' && body?.provider) state = { ...state, provider: body.provider }
    return { ok: true, settings: { provider: state.provider } }
  },
  '/api/generate': { ok: true, id: 'tier-job', status: 'queued' },
}) })
const t = client.internals.i18n.fallbackTranslate('zh')
let studio
function Harness() {
  studio = client.hooks.useStudio({ t })
  return client.react.createElement('div', {})
}
try {
  await client.mountRaw(Harness, {})
  await client.settle()
  studio.form.patchForm({ prompt: 'portrait', presetId: flux.id, variantId: 'quality', steps: 43, cfg: 4.5 })
  await client.rerenderRaw()
  assert.equal(await studio.compute.switchProvider('local-gpu'), true)
  await client.rerenderRaw()
  await client.settle()
  assert.equal(studio.form.form.variantId, 'quality-q8')
  assert.equal(studio.form.form.steps, 43)
  assert.equal(studio.form.form.cfg, 4.5)
  assert.equal(await studio.compute.switchProvider('kaggle'), true)
  await client.rerenderRaw()
  await client.settle()
  assert.equal(studio.form.form.variantId, 'quality')
  assert.equal(studio.form.form.precisionPreference, 'q8')
  studio.form.patchForm({ styleLora: { id: 'realism-detail' } })
  await client.rerenderRaw()
  assert.equal(await studio.actions.generate(), false)
  await client.rerenderRaw()
  assert.equal(client.requests.filter(r => r.path === '/api/generate').length, 0, '兼容冲突必须在网络提交前处理')
  client.unmount()

  const form = { prompt: 'portrait', negative: '', presetId: flux.id, variantId: 'quality', steps: 43, cfg: 4.5, width: 1024, height: 1024, count: 1, seed: '', styleLora: { id: 'realism-detail' } }
  const patches = []
  let tree = await client.mountRaw(client.components.Rail, {
    t, compute: { provider: 'kaggle' }, ui: { panelMode: 'form', advancedOpen: true }, actions: { generate() {} },
    form: { form, activePreset: flux, patchForm: patch => patches.push(patch), negativeHint: '', refineGroups: [], refineSelectedIds: [] },
  })
  const radios = findNodes(tree, n => n.props?.role === 'radio')
  for (const label of ['像素风', '2×2 多视角', '写实细节']) {
    assert.ok(radios.some(n => collectText(n).join('').includes(label) && n.props.disabled), `${label}在质量档禁止新选`)
  }
  assert.ok(collectText(tree).join('').includes('当前风格与模型'))
  findNodes(tree, n => n.type === 'button' && collectText(n).join('') === '切回极速')[0].props.onClick()
  assert.equal(patches.at(-1).qualitySteps, 43)
  assert.equal(patches.at(-1).qualityCfg, 4.5)
  assert.equal(patches.at(-1).steps, 4)
  client.unmount()

  const selected = []
  tree = await client.mountRaw(client.components.ModelCardPicker, {
    t, presets: [flux], value: flux.id, defaultPreset: flux.id, provider: 'local-gpu',
    localGpu: { engineReady: true, modelStates: { [flux.id]: { ready: true } } },
    requestedPresetId: flux.id, requestedVariantId: 'quality-q4', variantId: 'quality-q4',
    open: true, onChange: (preset, meta) => selected.push({ id: preset.id, ...meta }), onOpenChange() {},
  })
  const chip = findNodes(tree, n => n.type === 'button' && n.props['aria-label']?.endsWith(' · Q8'))[0]
  assert.ok(chip)
  chip.props.onClick({ stopPropagation() {} })
  tree = await client.rerenderRaw()
  const q8 = findNodes(tree, n => n.type === 'button' && n.props['aria-label']?.endsWith(' · Q8'))[0]
  assert.equal(q8.props['aria-pressed'], true, '准备入口传入Q4后仍能手动选择未下载Q8')
  assert.deepEqual(selected, [{ id: flux.id, variantId: 'quality-q8', keepOpen: true }], '明确点击未下载精度也同步选择；保持下载说明展开，下载动作仍独立')
  assert.ok(!collectText(tree).join('').includes('~10.2秒'), '本机不得沿用云端极速实测')
  assert.deepEqual(findNodes(tree, n => n.props?.className?.includes('ofs-model-variant-chip')).map(n => collectText(n).join('')), ['Q4', 'Q8'], '只显示当前左栏档位对应的量化精度')
  assert.equal(findNodes(tree, n => n.props?.['data-variant-mode']).length, 0, '模型卡没有版本行或二维表格')
  assert.equal(collectText(chip).join(''), 'Q8')
  assert.ok(!collectText(tree).join('').includes('当前挡位'), '选中状态使用aria-pressed与视觉样式，不添加重复文字')
  assert.equal(findNodes(tree, n => n.props?.className === 'ofs-model-selected-variant').map(n => collectText(n).join(''))[0], '质量 · Q4')
  assert.equal(findNodes(tree, n => n.props?.className === 'ofs-model-name ofs-width-stack')[0].children.some(n => n?.props?.className === 'ofs-model-selected-variant'), false, '变体摘要不能进入重叠测宽网格')
  client.unmount()

  // 重新打开以当前表单为准，不能恢复之前未下载的准备候选。
  tree = await client.mountRaw(client.components.ModelCardPicker, {
    t, presets: [flux], value: flux.id, variantId: 'local-q8', provider: 'local-gpu',
    localGpu: { engineReady: true, modelStates: { [`${flux.id}::local-q8`]: { ready: true } } },
    open: true, onChange() {}, onOpenChange() {},
  })
  const pressed = findNodes(tree, n => n.props?.className?.includes('ofs-model-variant-chip') && n.props['aria-pressed'])
  assert.equal(pressed.length, 1)
  assert.match(pressed[0].props['aria-label'], /Q8$/)
  client.unmount()
  tree = await client.mountRaw(client.components.ModelCardPicker, {
    t, presets: [flux], value: flux.id, variantId: 'auto', provider: 'local-gpu',
    localGpu: { engineReady: true, modelStates: { [`${flux.id}::quality-q8`]: { ready: true } } },
    open: true, onChange() {}, onOpenChange() {},
  })
  assert.equal(collectText(findNodes(tree, n => n.props?.className === 'ofs-model-selected-variant')[0]).join(''), '极速 · Q4')
  const autoChoice = findNodes(tree, n => n.props?.className?.includes('ofs-model-variant-chip') && n.props['aria-pressed'])
  assert.equal(autoChoice.length, 1)
  assert.match(autoChoice[0].props['aria-label'], /Q4$/, '自动默认值必须与后端保持一致，不能跳到唯一已下载的质量Q8')
  client.unmount()
  const lustify = presets.find(item => item.id === 'lustify-endgame-dmd2')
  const inactivePicks = []
  tree = await client.mountRaw(client.components.ModelCardPicker, {
    t, presets: [lustify, flux], value: flux.id, variantId: 'local-q8', provider: 'local-gpu',
    localGpu: { engineReady: true, modelStates: {
      [`${flux.id}::local-q8`]: { ready: true },
      [`${lustify.id}::quality-q8`]: { ready: true },
    } },
    open: true, onChange: (preset, meta) => inactivePicks.push({ id: preset.id, variantId: meta?.variantId }), onOpenChange() {},
  })
  const readyGroup = findNodes(tree, n => n.props?.['data-local-group'] === 'ready')[0]
  const downloadGroup = findNodes(tree, n => n.props?.['data-local-group'] === 'download')[0]
  assert.ok(findNodes(readyGroup, n => n.props?.['data-preset-id'] === lustify.id).length > 0,
    '未选中的 Lustify 只下载质量 Q8 时应归入已下载组')
  assert.equal(findNodes(downloadGroup, n => n.props?.['data-preset-id'] === lustify.id).length, 0,
    '已下载的质量 Q8 不能被默认极速档误判为需下载')
  const lustifyOption = findNodes(tree, n => n.props?.['data-preset-id'] === lustify.id)[0]
  assert.ok(collectText(lustifyOption).join('').includes('已配置'))
  const inactiveQ8 = findNodes(lustifyOption, n => n.type === 'button' && n.props['aria-label']?.endsWith(' · Q8'))[0]
  assert.equal(inactiveQ8.props['aria-pressed'], true, '未选中卡片应默认展示已下载的质量 Q8')
  lustifyOption.props.onClick()
  assert.deepEqual(inactivePicks, [{ id: lustify.id, variantId: 'quality-q8' }])
  client.unmount()
  for (const variantId of ['full', 'quality']) {
    tree = await client.mountRaw(client.components.ModelCardPicker, {
      t, presets: [flux], value: flux.id, variantId, provider: 'kaggle',
      open: true, onChange() {}, onOpenChange() {},
    })
    assert.equal(findNodes(tree, n => n.props?.className?.includes('ofs-model-variant-chip')).length, 0, '每个档位只有一种精度时不渲染选择器')
    assert.equal(
      findNodes(tree, n => n.props?.className === 'ofs-model-selected-variant').map(n => collectText(n).join('')).join(''),
      variantId === 'quality' ? '质量' : '极速',
      '云端双挡位只显示挡位，不重复单一精度',
    )
    client.unmount()
  }
  for (const id of ['realvisxl-lightning', 'z-image-turbo', 'flux2-klein-9b', 'qwen-image-2.1']) {
    const model = presets.find(item => item.id === id)
    tree = await client.mountRaw(client.components.ModelCardPicker, {
      t, presets: [model], value: id, variantId: 'full', provider: 'local-gpu',
      open: true, onChange() {}, onOpenChange() {},
    })
    const choices = findNodes(tree, n => n.props?.className?.includes('ofs-model-variant-chip'))
    assert.deepEqual(choices.map(n => collectText(n).join('')), ['Q4', 'Q8'], `${id}量化只显示一次`)
    client.unmount()
    tree = await client.mountRaw(client.components.ModelCardPicker, {
      t, presets: [model], value: id, variantId: 'full', provider: 'colab',
      open: true, onChange() {}, onOpenChange() {},
    })
    assert.equal(findNodes(tree, n => n.props?.className?.includes('ofs-model-variant-chip')).length, 0)
    client.unmount()
  }
  // 9B 原版受限仓库与公开GGUF下载独立判断，不能把云端授权门挡在本机前。
  state = { ...state, provider: 'local-gpu', defaultPreset: 'flux2-klein-9b', hfTokenConfigured: false,
    localGpu: { engineReady: true, configuredPresets: ['flux2-klein-9b'], modelStates: { 'flux2-klein-9b': { ready: true } } } }
  await client.mountRaw(Harness, {})
  await client.settle()
  studio.form.selectPreset(presets.find(item => item.id === 'flux2-klein-9b'))
  studio.form.patchForm({ prompt: 'portrait', variantId: 'full', styleLora: null })
  await client.rerenderRaw()
  assert.equal(await studio.actions.generate(), true, '公开本机量化仓库不要求原版HF授权')
  // 固定步数模型：表单残留过期步数（如升级前 4 步 / CFG 1）时，提交与预设同步必须对齐到当前锁定步数。
  const realvis = presets.find(item => item.id === 'realvisxl-lightning')
  state = { ...state, provider: 'local-gpu', defaultPreset: realvis.id,
    localGpu: { engineReady: true, configuredPresets: [realvis.id], modelStates: { [`${realvis.id}::local-q8`]: { ready: true } } } }
  client.unmount()
  await client.mountRaw(Harness, {})
  await client.settle()
  studio.form.selectPreset(realvis)
  studio.form.patchForm({ prompt: 'portrait', variantId: 'local-q8', steps: 4, cfg: 1 })
  await client.rerenderRaw()
  const alignedBody = studio.form.buildBody({ steps: 4 })
  assert.equal(alignedBody.steps, realvis.steps, 'buildBody 对固定步数模型必须提交当前锁定步数（5）')
  console.log('PASS quality provider roundtrip, preflight LoRA conflict, recovery memory and preparation Q8 selection')
} finally { client.unmount() }

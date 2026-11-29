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
  const chip = findNodes(tree, n => n.type === 'button' && String(n.props.className || '').includes('ofs-model-variant-chip') && collectText(n).join('').includes('质量') && collectText(n).join('').includes('Q8'))[0]
  assert.ok(chip)
  chip.props.onClick({ stopPropagation() {} })
  tree = await client.rerenderRaw()
  const q8 = findNodes(tree, n => n.type === 'button' && String(n.props.className || '').includes('ofs-model-variant-chip') && collectText(n).join('').includes('质量') && collectText(n).join('').includes('Q8'))[0]
  assert.equal(q8.props['aria-pressed'], true, '准备入口传入Q4后仍能手动选择未下载Q8')
  assert.equal(selected.length, 0, '未下载本机精度先只切换准备候选，不提前改当前运行档')
  assert.ok(!collectText(tree).join('').includes('~10.2秒'), '本机不得沿用云端极速实测')
  console.log('PASS quality provider roundtrip, preflight LoRA conflict, recovery memory and preparation Q8 selection')
} finally { client.unmount() }

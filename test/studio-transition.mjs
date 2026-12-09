/**
 * PR 3C：创作主循环纯状态机单测（纯 Node，无 React/DOM 依赖）。
 *
 * 运行：node test/studio-transition.mjs
 */

import assert from 'node:assert/strict'

import { LIMITS } from '../shared/contract.js'
import { formSnapshotOf } from '../web/logic/form.js'
import {
  archiveBlankDraftList,
  clearDraftTransition,
  clearWorkDraftTransition,
  discardPreviousDraftTransition,
  discardSavedBlankDraftTransition,
  openDraftTransition,
  openPreviousDraftTransition,
  parkDraftTransition,
  replaceBlankDraftState,
  restoreOriginalTransition,
  restoreStudioFormSession,
  sanitizePersistedForm,
} from '../web/logic/studioTransition.js'

const EMPTY_FORM = Object.freeze({
  prompt: '',
  negative: '',
  negativeLayers: Object.freeze({ model: '', user: '' }),
  presetId: 'sdxl-lightning',
  variantId: '',
  qualitySteps: null,
  qualityCfg: null,
  precisionPreference: '',
  width: 1024,
  height: 1024,
  steps: 4,
  cfg: 0,
  seed: '',
  count: 1,
  mediaType: 'image',
  ratio: '1:1',
  duration: null,
  resolution: '',
  references: Object.freeze([]),
  control: null,
  hiresFix: null,
  styleLora: null,
  styleLocked: false,
})

function makeForm(overrides = {}) {
  return {
    ...EMPTY_FORM,
    negativeLayers: { ...EMPTY_FORM.negativeLayers },
    references: [],
    ...overrides,
  }
}

function makeState(overrides = {}) {
  const form = overrides.form || makeForm()
  return {
    form,
    cleanBaseline: overrides.cleanBaseline ?? formSnapshotOf(form),
    origin: overrides.origin ?? null,
    workFormDrafts: overrides.workFormDrafts ?? {},
    blankDraft: overrides.blankDraft ?? null,
    previousBlankDrafts: overrides.previousBlankDrafts ?? [],
  }
}

let passed = 0
async function test(name, fn) {
  await fn()
  passed += 1
  console.log(`  PASS  ${name}`)
}

await test('1. restoreStudioFormSession 在总闸关闭时净化持久化控制槽，并过滤仅改执行参数的草稿', () => {
  const prevControlEnabled = LIMITS.controlEnabled
  LIMITS.controlEnabled = false
  try {
    const base = makeForm({ prompt: 'misty mountain' })
    const execOnly = makeForm({ prompt: 'misty mountain', steps: 8, seed: '42' })
    const creative = makeForm({ prompt: 'neon alley' })
    const saved = {
      form: makeForm({ prompt: 'misty mountain', control: { mode: 'depth', image: 'data:image/png;base64,AAA' } }),
      cleanBaseline: formSnapshotOf(base),
      origin: null,
      workFormDrafts: {
        'outputs/a/01.png': {
          form: makeForm({ prompt: 'edited', control: { mode: 'lineart', image: 'data:image/png;base64,BBB' } }),
          baseline: formSnapshotOf(base),
        },
      },
      blankDraft: { form: execOnly, baseline: formSnapshotOf(base), editing: false },
      previousBlankDrafts: [
        { form: creative, baseline: formSnapshotOf(EMPTY_FORM), editing: false },
        { form: creative, baseline: formSnapshotOf(EMPTY_FORM), editing: false }, // duplicate identity
      ],
    }

    const restored = restoreStudioFormSession({ saved, emptyForm: EMPTY_FORM })
    assert.equal(restored.form.control, null)
    assert.equal(restored.workFormDrafts['outputs/a/01.png'].form.control, null)
    assert.equal(restored.blankDraft, null, '仅改执行参数的空白草稿应丢弃')
    assert.equal(restored.previousBlankDrafts.length, 1, '同身份历史草稿应去重')
    assert.equal(restored.previousBlankDrafts[0].form.prompt, 'neon alley')
  } finally {
    LIMITS.controlEnabled = prevControlEnabled
  }
})

await test('2. restoreStudioFormSession 显式传入 initialPrompt 时跳过持久化恢复', () => {
  const saved = {
    form: makeForm({ prompt: 'old session prompt' }),
    cleanBaseline: formSnapshotOf(EMPTY_FORM),
    blankDraft: { form: makeForm({ prompt: 'old draft' }), baseline: formSnapshotOf(EMPTY_FORM) },
  }
  const restored = restoreStudioFormSession({ saved, initialPrompt: 'fresh prompt', emptyForm: EMPTY_FORM })
  assert.equal(restored.form.prompt, 'fresh prompt')
  assert.equal(restored.blankDraft, null)
  assert.deepEqual(restored.previousBlankDrafts, [])
})

await test('3. parkDraftTransition 对作品画布独立写入 workFormDrafts 且不污染空白草稿', () => {
  const origin = { path: 'outputs/2026/01.png', prompt: 'cat', presetId: 'sdxl-lightning', width: 1024, height: 1024 }
  const origForm = makeForm({ prompt: 'cat' })
  const editedForm = makeForm({ prompt: 'cat in space' })
  const state = makeState({
    form: editedForm,
    cleanBaseline: formSnapshotOf(origForm),
    origin,
  })
  const { state: next, parked } = parkDraftTransition(state, { now: 12345 })
  assert.ok(parked)
  assert.equal(next.workFormDrafts['outputs/2026/01.png'].form.prompt, 'cat in space')
  assert.equal(next.workFormDrafts['outputs/2026/01.png'].lastTouchedAt, 12345)
  assert.equal(next.blankDraft, null)
})

await test('4. parkDraftTransition 在空白画布有旧草稿时归档旧草稿到 previousBlankDrafts 并去重', () => {
  const first = makeForm({ prompt: 'draft alpha' })
  const second = makeForm({ prompt: 'draft beta' })
  const state = makeState({
    form: second,
    cleanBaseline: formSnapshotOf(EMPTY_FORM),
    origin: null,
    blankDraft: { form: first, baseline: formSnapshotOf(EMPTY_FORM), editing: false },
  })
  const { state: next } = parkDraftTransition(state)
  assert.equal(next.blankDraft.form.prompt, 'draft beta')
  assert.equal(next.previousBlankDrafts.length, 1)
  assert.equal(next.previousBlankDrafts[0].form.prompt, 'draft alpha')
  assert.equal(next.previousBlankDrafts[0].editing, false)
})

await test('5. openDraftTransition 托管当前脏作品后切入空白草稿编辑态', () => {
  const origin = { path: 'outputs/a/01.png', prompt: 'orig', presetId: 'sdxl-lightning', width: 1024, height: 1024 }
  const blankForm = makeForm({ prompt: 'saved blank idea' })
  const state = makeState({
    form: makeForm({ prompt: 'orig modified' }),
    cleanBaseline: formSnapshotOf(makeForm({ prompt: 'orig' })),
    origin,
    blankDraft: { form: blankForm, baseline: formSnapshotOf(EMPTY_FORM), editing: false },
  })
  const { state: next, opened } = openDraftTransition(state, { now: 999 })
  assert.equal(opened, true)
  assert.equal(next.origin, null)
  assert.equal(next.form.prompt, 'saved blank idea')
  assert.equal(next.blankDraft.editing, true)
  assert.equal(next.workFormDrafts['outputs/a/01.png'].form.prompt, 'orig modified')
})

await test('6. openPreviousDraftTransition 切换历史草稿并把原当前草稿归档', () => {
  const current = makeForm({ prompt: 'current blank' })
  const archived = makeForm({ prompt: 'archived blank' })
  const state = makeState({
    form: current,
    cleanBaseline: formSnapshotOf(EMPTY_FORM),
    origin: null,
    blankDraft: { form: current, baseline: formSnapshotOf(EMPTY_FORM), editing: true },
    previousBlankDrafts: [{ form: archived, baseline: formSnapshotOf(EMPTY_FORM), editing: false }],
  })
  const { state: next, opened } = openPreviousDraftTransition(state, 0)
  assert.equal(opened, true)
  assert.equal(next.form.prompt, 'archived blank')
  assert.equal(next.blankDraft.editing, true)
  assert.equal(next.previousBlankDrafts.length, 1)
  assert.equal(next.previousBlankDrafts[0].form.prompt, 'current blank')
})

await test('7. discardSavedBlankDraftTransition 保护正在编辑的草稿，允许放弃非编辑草稿', () => {
  const editingState = makeState({
    blankDraft: { form: makeForm({ prompt: 'typing' }), baseline: formSnapshotOf(EMPTY_FORM), editing: true },
  })
  assert.equal(discardSavedBlankDraftTransition(editingState).discarded, false)

  const savedState = makeState({
    blankDraft: { form: makeForm({ prompt: 'saved' }), baseline: formSnapshotOf(EMPTY_FORM), editing: false },
  })
  const res = discardSavedBlankDraftTransition(savedState)
  assert.equal(res.discarded, true)
  assert.equal(res.state.blankDraft, null)
})

await test('8. discardPreviousDraftTransition 按索引精确删除单条历史草稿', () => {
  const state = makeState({
    previousBlankDrafts: [
      { form: makeForm({ prompt: 'one' }), baseline: formSnapshotOf(EMPTY_FORM) },
      { form: makeForm({ prompt: 'two' }), baseline: formSnapshotOf(EMPTY_FORM) },
    ],
  })
  const res = discardPreviousDraftTransition(state, 0)
  assert.equal(res.discarded, true)
  assert.deepEqual(res.state.previousBlankDrafts.map((e) => e.form.prompt), ['two'])
  assert.equal(discardPreviousDraftTransition(state, 9).discarded, false)
})

await test('9. clearDraftTransition 提交成功后清理当前作品草稿与同身份空白副本，保留异身份草稿', () => {
  const submitted = makeForm({ prompt: 'sunset castle' })
  const other = makeForm({ prompt: 'cyberpunk street' })
  const origin = { path: 'outputs/a/01.png', prompt: 'sunset castle' }
  const state = makeState({
    form: submitted,
    origin,
    workFormDrafts: {
      'outputs/a/01.png': { form: submitted },
      'outputs/b/01.png': { form: other },
    },
    blankDraft: { form: makeForm({ prompt: 'sunset castle', steps: 8 }), editing: false },
    previousBlankDrafts: [
      { form: makeForm({ prompt: 'sunset castle', seed: '99' }), editing: false },
      { form: other, editing: false },
    ],
  })
  const { state: next, changed } = clearDraftTransition(state)
  assert.equal(changed, true)
  assert.equal(next.workFormDrafts['outputs/a/01.png'], undefined)
  assert.ok(next.workFormDrafts['outputs/b/01.png'], '其它作品草稿不受影响')
  assert.equal(next.blankDraft, null)
  assert.deepEqual(next.previousBlankDrafts.map((e) => e.form.prompt), ['cyberpunk street'])
})

await test('10. clearWorkDraftTransition 清空当前正编辑的作品草稿时同步还原到原始参数', () => {
  const origin = {
    path: 'outputs/a/01.png',
    patch: {
      prompt: 'original prompt',
      negative: '',
      presetId: 'sdxl-lightning',
      width: 1024,
      height: 1024,
      steps: 4,
      cfg: 0,
      seed: '123',
    },
  }
  const origForm = makeForm({ prompt: 'original prompt', seed: '123' })
  const editedForm = makeForm({ prompt: 'dirty prompt', references: [{ path: 'outputs/x.png' }] })
  const state = makeState({
    form: editedForm,
    cleanBaseline: formSnapshotOf(origForm),
    origin,
    workFormDrafts: { 'outputs/a/01.png': { form: editedForm } },
  })
  const { state: next, cleared } = clearWorkDraftTransition(state, 'outputs/a/01.png')
  assert.equal(cleared, true)
  assert.equal(next.workFormDrafts['outputs/a/01.png'], undefined)
  assert.equal(next.form.prompt, 'original prompt')
  assert.deepEqual(next.form.references, [])
  assert.equal(next.cleanBaseline, formSnapshotOf(next.form))
})

await test('11. restoreOriginalTransition 恢复来源作品原始参数并清空参考槽与草稿', () => {
  const origin = {
    path: 'outputs/a/01.png',
    patch: {
      prompt: 'forest cabin',
      negative: '',
      presetId: 'sdxl-lightning',
      width: 1024,
      height: 1024,
      steps: 4,
      cfg: 0,
      seed: '77',
    },
  }
  const state = makeState({
    form: makeForm({ prompt: 'modified cabin', references: [{ path: 'outputs/ref.png' }] }),
    origin,
    workFormDrafts: { 'outputs/a/01.png': { form: makeForm({ prompt: 'modified cabin' }) } },
  })
  const { state: next, source } = restoreOriginalTransition(state)
  assert.equal(source, origin)
  assert.equal(next.form.prompt, 'forest cabin')
  assert.deepEqual(next.form.references, [])
  assert.equal(next.workFormDrafts['outputs/a/01.png'], undefined)
  assert.equal(next.cleanBaseline, formSnapshotOf(next.form))
})

await test('12. replaceBlankDraftState 与 archiveBlankDraftList 保持同身份单槽位与控制净化', () => {
  const a = makeForm({ prompt: 'same idea' })
  const b = makeForm({ prompt: 'another idea' })
  const list = archiveBlankDraftList([{ form: b, editing: false }], { form: a, editing: true })
  assert.deepEqual(list.map((e) => e.form.prompt), ['same idea', 'another idea'])
  assert.equal(list[0].editing, false)

  const next = replaceBlankDraftState(
    makeState({ previousBlankDrafts: list }),
    { form: a, editing: true },
  )
  assert.equal(next.blankDraft.form.prompt, 'same idea')
  assert.deepEqual(next.previousBlankDrafts.map((e) => e.form.prompt), ['another idea'])
  assert.equal(sanitizePersistedForm(null), null)
})

await test('13. restoreOriginalTransition 与 clearWorkDraftTransition 保留来源视频原有的首帧 / 尾帧图', () => {
  const firstFrame = {
    path: 'outputs/20261209/first-frame.png',
    url: '/api/file?path=outputs%2F20261209%2Ffirst-frame.png',
    width: 832,
    height: 480,
    name: 'first-frame.png',
  }
  const origin = {
    path: 'outputs/20261209/video.mp4',
    patch: {
      prompt: 'camera slowly pushes in',
      negative: '',
      presetId: 'wan-2.2-i2v',
      mediaType: 'video',
      duration: 5,
      resolution: '480p',
      ratio: '16:9',
      seed: '42',
      references: [firstFrame],
    },
  }
  const origForm = makeForm({
    prompt: 'camera slowly pushes in',
    presetId: 'wan-2.2-i2v',
    mediaType: 'video',
    duration: 5,
    resolution: '480p',
    ratio: '16:9',
    seed: '42',
    references: [firstFrame],
  })
  const editedForm = makeForm({
    ...origForm,
    prompt: 'camera pans left fast',
    duration: 8,
    references: [firstFrame],
  })
  const state = makeState({
    form: editedForm,
    cleanBaseline: formSnapshotOf(origForm),
    origin,
    workFormDrafts: { 'outputs/20261209/video.mp4': { form: editedForm } },
  })

  const restored = restoreOriginalTransition(state)
  assert.equal(restored.source, origin)
  assert.equal(restored.state.form.prompt, 'camera slowly pushes in')
  assert.equal(restored.state.form.duration, 5)
  assert.deepEqual(
    restored.state.form.references.map((item) => item.path),
    ['outputs/20261209/first-frame.png'],
  )
  assert.equal(restored.state.workFormDrafts['outputs/20261209/video.mp4'], undefined)
  assert.equal(restored.state.cleanBaseline, formSnapshotOf(restored.state.form))

  const cleared = clearWorkDraftTransition(state, 'outputs/20261209/video.mp4')
  assert.equal(cleared.cleared, true)
  assert.equal(cleared.state.form.prompt, 'camera slowly pushes in')
  assert.deepEqual(
    cleared.state.form.references.map((item) => item.path),
    ['outputs/20261209/first-frame.png'],
  )
  assert.equal(cleared.state.cleanBaseline, formSnapshotOf(cleared.state.form))
})

console.log(`\n全部通过（${passed} 项）`)

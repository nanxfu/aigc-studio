/**
 * PR 3C：创作主循环纯状态机单测（纯 Node，无 React/DOM 依赖）。
 *
 * 运行：node test/studio-transition.mjs
 */

import assert from 'node:assert/strict'

import { LIMITS } from '../shared/contract.js'
import { formSnapshotOf } from '../web/logic/form.js'
import { releaseStripDraftOf } from '../web/logic/shotStrip.js'
import {
  clearDraftTransition,
  clearWorkDraftTransition,
  discardBlankDraftTransition,
  markBlankDraftSubmittedTransition,
  openDraftTransition,
  parkDraftTransition,
  reopenBlankDraftTransition,
  replaceBlankDraftState,
  restoreOriginalTransition,
  restoreStudioFormSession,
  sanitizePersistedForm,
  settleBlankDraftJobTransition,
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
    assert.equal('previousBlankDrafts' in restored, false, '旧快照里的历史草稿栈应被忽略')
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
  assert.equal('previousBlankDrafts' in restored, false)
})

await test('2b. restoreStudioFormSession 恢复时解挂跨进程残留的在途任务标记', () => {
  const draftForm = makeForm({ prompt: 'video draft' })
  const canvasForm = makeForm()
  const saved = {
    form: canvasForm,
    cleanBaseline: formSnapshotOf(canvasForm),
    origin: null,
    blankDraft: {
      form: draftForm,
      baseline: formSnapshotOf(EMPTY_FORM),
      editing: true,
      pendingJobId: 'job-from-last-run',
      pendingSnapshot: '{"prompt":"video draft"}',
    },
  }
  const restored = restoreStudioFormSession({ saved, emptyForm: EMPTY_FORM })
  assert.equal(restored.blankDraft.pendingJobId, undefined)
  assert.equal(restored.blankDraft.pendingSnapshot, undefined)
  assert.equal(restored.blankDraft.form.prompt, 'video draft')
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

await test('4. parkDraftTransition 在空白画布只覆盖单槽，不再堆历史草稿', () => {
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
  assert.equal('previousBlankDrafts' in next, false)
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

await test('6. reopenBlankDraftTransition 把保存槽草稿装回表单且保留首帧与任务标记', () => {
  const current = makeForm({ prompt: 'current blank' })
  const state = makeState({
    form: makeForm(),
    cleanBaseline: formSnapshotOf(makeForm()),
    origin: null,
    blankDraft: {
      form: current,
      baseline: formSnapshotOf(EMPTY_FORM),
      editing: false,
      pendingJobId: 'job-1',
    },
  })
  const { state: next, opened } = reopenBlankDraftTransition(state)
  assert.equal(opened, true)
  assert.equal(next.form.prompt, 'current blank')
  assert.equal(next.blankDraft.editing, true)
  assert.equal(next.blankDraft.pendingJobId, 'job-1')
})

await test('7. discardBlankDraftTransition 允许放弃有内容的草稿，但绝不丢弃提交中的草稿', () => {
  const editingState = makeState({
    blankDraft: { form: makeForm({ prompt: 'typing' }), baseline: formSnapshotOf(EMPTY_FORM), editing: true },
  })
  assert.equal(discardBlankDraftTransition(editingState).discarded, true)

  const pendingState = makeState({
    blankDraft: {
      form: makeForm({ prompt: 'running' }),
      baseline: formSnapshotOf(EMPTY_FORM),
      editing: true,
      pendingJobId: 'job-9',
    },
  })
  assert.equal(discardBlankDraftTransition(pendingState).discarded, false)

  const emptyState = makeState({
    blankDraft: { form: makeForm(), baseline: formSnapshotOf(EMPTY_FORM), editing: true },
  })
  assert.equal(discardBlankDraftTransition(emptyState).discarded, false)
})

await test('8. markBlankDraftSubmittedTransition 记下提交内容、提交前基线与任务 id', () => {
  const submitted = makeForm({ prompt: 'submitted video', mediaType: 'video', references: [{ path: 'outputs/frame.png' }] })
  const priorBaseline = formSnapshotOf(makeForm())
  const { state: next, entry } = markBlankDraftSubmittedTransition(makeState(), {
    jobId: 'job-42',
    submittedForm: submitted,
    priorBaseline,
  })
  assert.ok(entry)
  assert.equal(next.blankDraft.pendingJobId, 'job-42')
  assert.equal(next.blankDraft.baseline, priorBaseline)
  assert.equal(next.blankDraft.form.prompt, 'submitted video')
  assert.equal(typeof next.blankDraft.pendingSnapshot, 'string')
})

await test('9. clearDraftTransition 提交成功后只清理当前作品草稿，画布草稿与其它作品草稿都保留', () => {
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
  })
  const { state: next, changed } = clearDraftTransition(state)
  assert.equal(changed, true)
  assert.equal(next.workFormDrafts['outputs/a/01.png'], undefined)
  assert.ok(next.workFormDrafts['outputs/b/01.png'], '其它作品草稿不受影响')
  // 从作品提交不代表用户放弃新画布上的草稿：只清这次真正提交的那一份。
  assert.equal(next.blankDraft?.form.prompt, 'sunset castle')
})

await test('9b. clearDraftTransition 从作品提交时保留画布上另一份新草稿', () => {
  const origin = { path: 'outputs/a/01.png', prompt: 'tuned work' }
  const pendingVideo = makeForm({ prompt: 'separate canvas draft', mediaType: 'video' })
  const state = makeState({
    form: makeForm({ prompt: 'tuned work edited' }),
    origin,
    workFormDrafts: { 'outputs/a/01.png': { form: makeForm({ prompt: 'tuned work edited' }) } },
    blankDraft: { form: pendingVideo, baseline: formSnapshotOf(EMPTY_FORM), editing: false },
  })
  const { state: next, changed } = clearDraftTransition(state)
  assert.equal(changed, true)
  assert.equal(next.workFormDrafts['outputs/a/01.png'], undefined)
  assert.equal(next.blankDraft?.form.prompt, 'separate canvas draft')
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

await test('12. replaceBlankDraftState 保持单槽覆盖与控制净化', () => {
  const a = makeForm({ prompt: 'same idea' })
  const b = makeForm({ prompt: 'another idea' })
  const next = replaceBlankDraftState(
    makeState({ blankDraft: { form: b, editing: false } }),
    { form: a, editing: true },
  )
  assert.equal(next.blankDraft.form.prompt, 'same idea')
  assert.equal('previousBlankDrafts' in next, false)
  assert.equal(sanitizePersistedForm(null), null)
})

await test('13. settleBlankDraftJobTransition 严格匹配 jobId：完成清槽、失败退回草稿，旧任务不误伤新草稿', () => {
  const submitted = makeForm({ prompt: 'running video', mediaType: 'video' })
  const priorBaseline = formSnapshotOf(makeForm())
  const base = markBlankDraftSubmittedTransition(makeState(), {
    jobId: 'job-7',
    submittedForm: submitted,
    priorBaseline,
  }).state

  const done = settleBlankDraftJobTransition({ ...base, form: submitted }, { jobId: 'job-7', status: 'done' })
  assert.equal(done.settled, true)
  assert.equal(done.state.blankDraft, null)
  assert.equal(done.state.cleanBaseline, formSnapshotOf(submitted))

  const failed = settleBlankDraftJobTransition(
    { ...base, form: submitted, cleanBaseline: formSnapshotOf(submitted) },
    { jobId: 'job-7', status: 'failed' },
  )
  assert.equal(failed.settled, true)
  assert.equal(failed.resumed, true, '内容未变时退回未提交草稿并恢复提交前基线')
  assert.equal(failed.state.blankDraft.pendingJobId, undefined)
  assert.equal(failed.state.blankDraft.editing, true)
  assert.equal(failed.state.cleanBaseline, priorBaseline)
  assert.equal(failed.state.blankDraft.form.prompt, 'running video')

  const cancelled = settleBlankDraftJobTransition(base, { jobId: 'job-7', status: 'cancelled' })
  assert.equal(cancelled.settled, true)
  assert.equal(cancelled.state.blankDraft.form.prompt, 'running video')

  // 用户在生成期间写了新草稿：旧任务结束不能清掉或覆写它。
  const newDraft = makeForm({ prompt: 'brand new idea' })
  const overwritten = settleBlankDraftJobTransition(
    { ...base, form: newDraft, blankDraft: { form: newDraft, baseline: priorBaseline, editing: true } },
    { jobId: 'job-7', status: 'done' },
  )
  assert.equal(overwritten.settled, false)
  assert.equal(overwritten.state.blankDraft.form.prompt, 'brand new idea')
})

await test('14. releaseStripDraftOf 只解挂自己那份任务，失败 / 取消保留首帧缩略图', () => {
  const draft = {
    number: 2,
    url: '/api/file?path=outputs%2Fframes%2Flast.png',
    framePath: 'outputs/frames/last.png',
    status: 'generating',
    jobId: 'job-9',
  }
  const released = releaseStripDraftOf(draft, 'job-9')
  assert.notEqual(released, draft)
  assert.equal(released.status, 'draft')
  assert.equal(released.jobId, undefined)
  assert.equal(released.framePath, 'outputs/frames/last.png')
  assert.equal(released.url, draft.url)

  // 别的任务结束不能动这张卡。
  assert.equal(releaseStripDraftOf(draft, 'job-other'), draft)
  assert.equal(releaseStripDraftOf(null, 'job-9'), null)

  // 失败 / 取消：钉住卡片并保留首帧，切走再回来仍有重试入口。
  const pinned = releaseStripDraftOf(draft, 'job-9', { pin: true })
  assert.equal(pinned.pinned, true)
  assert.equal(pinned.status, 'draft')
  assert.equal(pinned.framePath, 'outputs/frames/last.png')
})

await test('15. restoreOriginalTransition 与 clearWorkDraftTransition 保留来源视频原有的首帧 / 尾帧图', () => {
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

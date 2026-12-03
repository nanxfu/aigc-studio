/**
 * 左栏草稿托管渲染测试（阶段十五 Phase A1，不需要浏览器）。
 *
 * 覆盖 `.tmp/phase-a/INTERFACES.md` §6.1 的 1~7 条状态流转：
 *  1. 点胶片条作品 = 切预览 + 回填原始参数（不再被 dirty 拦截）；
 *  2. 回填后修改字段 → 草稿卡亮起「未提交草稿 / 源自此图」，左栏给草稿状态 + 恢复原参数，
 *     舞台保持展示来源作品（不闪成空取景框）；
 *  3. 脏状态下点其他作品 → 先托管草稿再回填，提示「已保留当前草稿」；
 *  4. 点草稿卡 → 新建画布焦点 + 恢复草稿内容与来源，取景框提示「源自：…」；
 *  5. 恢复原参数 → 恢复来源作品原始参数、清草稿、回到该作品；
 *  6. 草稿提交成功 → 清草稿，沿用 new_draft 提交流程；
 *  7. 新建创作 → 清空表单与草稿来源。
 *
 * 状态机本体在 useStudioForm 里：这里用最小 Harness 挂载 `useStudio` 直接读领域对象，
 * 再用一次整页 Studio 挂载检查界面呈现（草稿卡 / 左栏状态 / 舞台取景框）。
 *
 * 运行：$env:OFS_TEST_BUNDLE=".tmp/phase-a/build/semantics.js"; node test/check-client-draft.mjs
 */

import assert from 'node:assert/strict'

import { formSnapshotOf } from '../web/logic/form.js'
import { createCheckRunner } from './helpers/check.mjs'
import {
  assertStructure,
  buttonByText,
  collectText,
  countByClass,
  findNodes,
  createTestClient,
} from './helpers/render.mjs'
import {
  NOW, at, image, preset, probeOk, studioResponses,
} from './helpers/client-fixtures.mjs'

const { check, summary } = createCheckRunner()

/** 两张独立作品（无版本关系），用来验证「看原图 / 点其他作品」不再被 dirty 拦截。 */
const workA = {
  jobId: 'job-a',
  dir: 'imagen-output/20261109-120000-job-a',
  prompt: 'A 的荷花池塘',
  presetId: 'sdxl-lightning',
  finishedAt: at(-60),
  images: [{ ...image(11), path: 'imagen-output/job-a/11.png', file: '11.png' }],
}
const workB = {
  jobId: 'job-b',
  dir: 'imagen-output/20261109-110000-job-b',
  prompt: 'B 的山间晨雾',
  presetId: 'sdxl-lightning',
  finishedAt: at(-120),
  images: [{ ...image(12), path: 'imagen-output/job-b/12.png', file: '12.png' }],
}
const entryA = { image: workA.images[0], item: workA }
const entryB = { image: workB.images[0], item: workB }

const draftPreset = { ...preset, supportsImg2Img: true, supportsInpaint: true }

const draftState = {
  defaultPreset: 'sdxl-lightning',
  presets: [draftPreset],
  session: { state: 'ready', modelId: 'sdxl-lightning', device: 'Tesla T4', idleTimeoutSec: 1800, error: null },
  jobs: [],
  lastJob: null,
  probe: probeOk,
}

const draftResponses = (extra = {}) => studioResponses(
  draftState,
  { items: [workA, workB] },
  { '/api/generate': { id: 'job-draft', status: 'queued' }, ...extra },
)

/**
 * 挂载 useStudio 的最小 Harness：把领域对象挂在 latest.studio 上，
 * 与 check-client-chat.mjs 的端到端粘合用例同一套做法。
 */
async function mountStudioHarness(responses = draftResponses(), options = {}) {
  const client = await createTestClient({ now: NOW, responses, testBuild: true, ...options })
  const React = client.react
  const h = React.createElement
  const latest = {}
  function Harness() {
    const studio = client.hooks.useStudio({ t: client.internals.i18n.fallbackTranslate('zh') })
    latest.studio = studio
    return h('div', { className: 'ofs-draft-harness' }, String(studio.form.form.prompt))
  }
  try {
    await client.mountRaw(Harness, {})
    await client.settle()
    return { client, latest }
  } catch (error) {
    client.unmount()
    throw error
  }
}

const textOf = (tree) => collectText(tree).join(' | ')
const promptAreaOf = (tree) => findNodes(
  tree,
  (node) => node.type === 'textarea'
    && typeof node.props?.className === 'string'
    && node.props.className.split(' ').includes('ofs-composer-input'),
)[0] || null
const thumbsOf = (tree) => findNodes(
  tree,
  (node) => node.type === 'button'
    && typeof node.props?.className === 'string'
    && node.props.className.split(' ').includes('ofs-thumb')
)
const draftCardOf = (tree) => findNodes(
  tree,
  (node) => node.type === 'button'
    && typeof node.props?.className === 'string'
    && node.props.className.split(' ').includes('ofs-draft-card'),
)[0] || null

// ── 1A 多作品左栏草稿：回填 / 改词亮作品点 / 互不覆盖 / 恢复草稿 / 恢复原参数 ───
await check('草稿托管：多作品独立草稿 → 切作品互不覆盖 → 点回自动恢复 → 恢复原参数只清当前', async () => {
  const { client, latest } = await mountStudioHarness()
  try {
    const form = () => latest.studio.form
    const pathA = workA.images[0].path
    const pathB = workB.images[0].path

    // 1) 点作品 A：切预览 + 回填该作品原始参数（干净基准）。
    latest.studio.actions.previewWork(entryA)
    await client.rerenderRaw()
    assert.equal(latest.studio.library.selected.image.path, pathA, '预览切到被点作品')
    assert.equal(form().form.prompt, 'A 的荷花池塘', '提示词来自作品')
    assert.equal(form().form.width, 1024, '尺寸用产物像素')
    assert.equal(form().form.seed, '11', '保留原图 seed')
    assert.equal(form().dirty, false, '回填后是干净基准')
    assert.equal(form().draft, null, '此时还没有草稿')
    assert.equal(latest.studio.library.newDraftCard.draft, false)
    assert.ok(latest.studio.ui.toast.text.includes('参数已回填'), '干净回填给「参数已回填」')

    // 2) 改词 → dirty：A 的草稿实时写入 workFormDrafts，舞台仍停在来源作品 A。
    form().patchForm({ prompt: '把荷花改成雨夜', width: 1280, height: 720 })
    await client.rerenderRaw()
    assert.equal(form().dirty, true, '手动修改后 dirty')
    assert.equal(form().draftView.active, true, '有未提交草稿')
    assert.equal(form().draftView.source && form().draftView.source.path, pathA, '草稿来源作品 A')
    assert.equal(form().workFormDrafts[pathA].form.prompt, '把荷花改成雨夜')
    assert.equal(latest.studio.library.newDraftCard.draft, false, '最左端新建画布卡不代管作品草稿')
    assert.equal(latest.studio.library.workspaceMode, 'work', '舞台保持 work 焦点')
    assert.equal(latest.studio.library.selected.image.path, pathA, '舞台继续展示来源作品，不闪成空取景框')

    // 3) 脏状态下点作品 B：A 留在 workFormDrafts[A]，B 加载干净参数（不误显示 A 的草稿提示）。
    latest.studio.actions.previewWork(entryB)
    await client.rerenderRaw()
    assert.equal(latest.studio.library.selected.image.path, pathB, '预览切到 B')
    assert.equal(form().form.prompt, 'B 的山间晨雾', '回填 B 的原始参数')
    assert.equal(form().dirty, false, 'B 的回填是干净基准')
    assert.equal(form().draftView.active, false, '干净的 B 不得误挂 A 的草稿状态')
    assert.equal(form().workFormDrafts[pathA].form.prompt, '把荷花改成雨夜', 'A 的草稿独立保留')
    assert.equal(form().workFormDrafts[pathA].form.width, 1280)
    assert.ok(latest.studio.ui.toast.text.includes('已保留当前草稿'), '提示「已保留当前草稿」')

    // 4) 在 B 上继续改：B 拥有自己的独立草稿，不覆盖 A。
    form().patchForm({ prompt: 'B 的日出版本' })
    await client.rerenderRaw()
    assert.equal(form().draftView.active, true)
    assert.equal(form().draftView.source && form().draftView.source.path, pathB, '当前草稿来源明确为 B')
    assert.equal(form().workFormDrafts[pathA].form.prompt, '把荷花改成雨夜', 'A 的草稿完好无损')
    assert.equal(form().workFormDrafts[pathB].form.prompt, 'B 的日出版本', 'B 的草稿独立保存')

    // 5) 点回作品 A：自动恢复 A 的草稿内容与来源，B 仍留在 workFormDrafts[B]。
    // （因为离开 B 时 B 是脏状态，会先给出「已保留当前草稿」；随后干净状态下再点回 B 时给出「已恢复该作品草稿」。）
    latest.studio.actions.previewWork(entryA)
    await client.rerenderRaw()
    assert.equal(latest.studio.library.selected.image.path, pathA)
    assert.equal(form().form.prompt, '把荷花改成雨夜', '恢复 A 的草稿提示词')
    assert.equal(form().form.width, 1280, '恢复 A 的草稿画幅')
    assert.equal(form().form.height, 720)
    assert.equal(form().dirty, true, '恢复后仍相对原图是脏状态')
    assert.equal(form().draftView.active, true)
    assert.equal(form().draftView.source && form().draftView.source.path, pathA)
    assert.ok(latest.studio.ui.toast.text.includes('已保留当前草稿'), '从脏 B 切回 A 时提示「已保留当前草稿」')
    assert.equal(form().workFormDrafts[pathB].form.prompt, 'B 的日出版本', '切回 A 不影响 B 的草稿')

    // 6) 恢复原参数：只清 A 的草稿并恢复 A 原始参数，B 的草稿继续保留。
    const restored = latest.studio.actions.restoreOriginal()
    await client.rerenderRaw()
    assert.equal(restored, true, '有来源时还原成功')
    assert.equal(form().form.prompt, 'A 的荷花池塘', '恢复 A 原始提示词')
    assert.equal(form().form.width, 1024, '恢复 A 原始画幅')
    assert.equal(form().dirty, false, '还原后是干净基准')
    assert.equal(form().workFormDrafts[pathA], undefined, 'A 的草稿已清除')
    assert.equal(form().workFormDrafts[pathB].form.prompt, 'B 的日出版本', 'B 的草稿不受影响')
    assert.equal(latest.studio.library.workspaceMode, 'work')
    assert.equal(latest.studio.library.selected.image.path, pathA)
    assert.ok(latest.studio.ui.toast.text.includes('已重置参数'), '重置参数给提示')

    // 7) 干净状态下点 B：恢复 B 的草稿并提示「已恢复该作品草稿」。
    latest.studio.actions.previewWork(entryB)
    await client.rerenderRaw()
    assert.equal(form().form.prompt, 'B 的日出版本')
    assert.ok(latest.studio.ui.toast.text.includes('已恢复该作品草稿'), '从干净 A 切到有草稿的 B 时提示「已恢复该作品草稿」')
  } finally {
    client.unmount()
  }
})

// ── 提交只清当前作品草稿；空白画布草稿与作品草稿互不遮蔽 ──────────────────────
await check('草稿提交成功只清当前作品草稿；空白草稿不遮蔽作品草稿提示', async () => {
  const { client, latest } = await mountStudioHarness()
  try {
    const form = () => latest.studio.form
    const pathA = workA.images[0].path
    const pathB = workB.images[0].path

    // 1) 在空白画布先留一份未提交修改（source === null），再点作品 B：空白草稿进 blankDraft。
    form().patchForm({ prompt: '空白画布的想法' })
    await client.rerenderRaw()
    latest.studio.actions.previewWork(entryB)
    await client.rerenderRaw()
    assert.equal(form().blankDraft && form().blankDraft.form.prompt, '空白画布的想法')
    assert.equal(latest.studio.library.newDraftCard.draft, true, '最左端卡仅反映空白画布草稿')

    // 2) 编辑作品 B：不得被 blankDraft (source=null) 遮蔽，draftView.source 必须指向 B。
    form().patchForm({ prompt: '要发布的新提示词' })
    await client.rerenderRaw()
    assert.equal(form().draftView.active, true)
    assert.equal(form().draftView.source && form().draftView.source.path, pathB, '空白草稿不得遮蔽作品 B 的草稿来源')

    // 3) 再点作品 A 并编辑，然后提交 A：提交成功只清 A，B 与 blankDraft 仍保留。
    latest.studio.actions.previewWork(entryA)
    await client.rerenderRaw()
    form().patchForm({ prompt: '发布 A 的新版' })
    await client.rerenderRaw()
    const ok = await latest.studio.actions.generate()
    await client.settle()
    await client.rerenderRaw()
    assert.equal(ok, true, '提交成功')
    assert.equal(form().workFormDrafts[pathA], undefined, '提交成功清掉 A 的草稿')
    assert.equal(form().workFormDrafts[pathB].form.prompt, '要发布的新提示词', 'B 的草稿不受 A 提交影响')
    assert.equal(form().dirty, false)

    // 4) 点最左端空白新建卡：恢复 blankDraft；点新建创作：清空空白画布与 origin。
    latest.studio.actions.focusNewDraft()
    await client.rerenderRaw()
    assert.equal(latest.studio.library.workspaceMode, 'new_draft')
    assert.equal(form().form.prompt, '空白画布的想法', '点新建画布卡恢复空白画布草稿')
    assert.equal(form().origin, null)
    latest.studio.actions.newDraft()
    await client.rerenderRaw()
    assert.equal(form().form.prompt, '', '新建创作清空提示词')
    assert.equal(form().blankDraft.form.prompt, '空白画布的想法', '新建创作保留空白草稿供恢复')
    assert.equal(form().blankDraft.editing, false, '新画布与保留的草稿分开')
    assert.equal(form().origin, null)
    assert.equal(form().tuning, null)
    assert.equal(form().dirty, false)
  } finally {
    client.unmount()
  }
})

// ── 界面呈现（1A）：作品卡自带草稿圆点、左栏标明来源作品、一键点圆点清空 ────────
await check('渲染：1A 作品卡草稿圆点、左栏标明来源作品与一键清空', async () => {
  const client = await createTestClient({ now: NOW, responses: draftResponses(), testBuild: true })
  try {
    let tree = await client.mountRaw(client.components.Studio, { workspaceMode: 'work' })
    const thumbs = thumbsOf(tree)
    assert.equal(thumbs.length, 2, '胶片条应有两张作品缩略图')
    thumbs[0].props.onClick()
    tree = await client.rerenderRaw()
    assert.equal(promptAreaOf(tree).props.value, 'A 的荷花池塘', '点缩略图回填该作品提示词')
    assertStructure('draft-clean', tree, {
      required: { 'ofs-print': 1, 'ofs-dock': 1 },
      forbidden: ['has-draft', 'ofs-thumb-dot', 'ofs-figure--draft', 'ofs-figure--empty', 'ofs-tuning', 'ofs-fieldset-dot', 'ofs-reset-params', 'ofs-fork-frame'],
    })
    assert.ok(!textOf(tree).includes('基于此图'), '未修改时不显示「基于此图」提示条')
    assert.ok(textOf(tree).includes('立即生成'), '未修改时主按钮保持「立即生成」')

    // 改词 A：作品 A 缩略图亮起草稿圆点，顶部提示词栏右侧出现「重置参数」，提示词标题本身不亮圆点；主按钮切为「生成新图」，舞台出现分叉框。
    promptAreaOf(tree).props.onChange({ target: { value: '雨夜版的荷花池塘' } })
    tree = await client.rerenderRaw()
    assert.equal(countByClass(tree, 'ofs-thumb-dot'), 1, '作品 A 缩略图应亮起草稿圆点')
    assert.equal(countByClass(tree, 'ofs-fieldset-dot'), 0, '仅改提示词时，「提示词」标题旁不亮圆点也不变色')
    assert.ok(!textOf(tree).includes('尚未生成'), '不再出现「尚未生成」文字警告条')
    assert.ok(buttonByText(tree, '重置参数'), '顶部提示词标题行应出现「重置参数」按钮')
    assert.ok(buttonByText(tree, '生成新图'), '已修改时主按钮应明确写为「生成新图」')
    assertStructure('draft-dirty', tree, {
      required: { 'ofs-print': 1, 'ofs-thumb-dot': 1, 'ofs-reset-params': 1, 'ofs-fork-frame': 1, 'is-draft-fork': 2 },
      forbidden: ['ofs-figure--empty', 'ofs-figure--draft', 'ofs-tuning', 'ofs-fieldset-dot'],
    })

    // 切到作品 B：B 是干净的，左栏不亮变化点、不显示重置按钮；但 A 的草稿圆点仍亮着。
    thumbsOf(tree)[1].props.onClick()
    tree = await client.rerenderRaw()
    assert.equal(promptAreaOf(tree).props.value, 'B 的山间晨雾', '点作品 B 回填其原始参数')
    assert.equal(countByClass(tree, 'ofs-thumb-dot'), 1, 'A 的草稿圆点继续保留')
    assert.equal(countByClass(tree, 'ofs-fieldset-dot'), 0, '干净的作品 B 不应亮分组变化点')
    assert.equal(buttonByText(tree, '重置参数'), null, '干净的作品 B 不应显示重置参数')
    assert.ok(buttonByText(tree, '立即生成'), '干净的作品 B 主按钮恢复「立即生成」')

    // 继续改 B 的画幅比例：画面设置亮出变化点，页脚按钮切为「生成新图」，顶部出现「重置参数」。
    const ratio169 = findNodes(tree, (node) => node.type === 'button' && String(node.props?.className || '').includes('ofs-ratio') && collectText(node).join('').trim() === '16:9')[0]
    ratio169.props.onClick()
    tree = await client.rerenderRaw()
    assert.equal(countByClass(tree, 'ofs-thumb-dot'), 2, '两张各自编辑过的作品应各自亮起草稿圆点')
    assert.equal(countByClass(tree, 'ofs-fieldset-dot'), 1, '改动画面设置后，「画面设置」标题旁应亮出变化点')
    assert.ok(buttonByText(tree, '重置参数'), 'B 改动后顶部出现「重置参数」')
    assert.ok(buttonByText(tree, '生成新图'), 'B 改动后主按钮切为「生成新图」')

    // 点 A 的草稿圆点一键清空 A 的草稿：只剩 B 一个圆点，且不影响当前正在编辑的 B。
    const dots = findNodes(tree, (node) => node.type === 'button' && String(node.props?.className || '').split(' ').includes('ofs-thumb-dot'))
    dots[0].props.onClick({ stopPropagation() {}, preventDefault() {} })
    tree = await client.rerenderRaw()
    assert.equal(countByClass(tree, 'ofs-thumb-dot'), 1, '清空 A 后只剩 B 的草稿圆点')

    // 在 B 上点「重置参数」：B 也清掉草稿并回到原图参数。
    buttonByText(tree, '重置参数').props.onClick()
    tree = await client.rerenderRaw()
    assert.equal(countByClass(tree, 'ofs-thumb-dot'), 0, '所有草稿均已清除')
    assert.equal(countByClass(tree, 'ofs-fieldset-dot'), 0, '重置后所有分组变化点熄灭')
    assert.equal(countByClass(tree, 'ofs-fork-frame'), 0, '重置后舞台分叉框收起')
    assert.equal(promptAreaOf(tree).props.value, 'B 的山间晨雾', '还原 B 原始参数')
    assert.equal(buttonByText(tree, '重置参数'), null)
    assert.ok(buttonByText(tree, '立即生成'), '重置后主按钮回到「立即生成」')

    // 动作坞（§6.1.8）：只有「重新生成」，「带回参数」已下线。
    const dock = findNodes(tree, (node) => node.props && node.props.className === 'ofs-dock')[0]
    const dockText = collectText(dock).join(' | ')
    assert.ok(dockText.includes('再抽一张'), '动作坞明确按原参数再抽一张')
    assert.ok(!dockText.includes('带回参数'), '动作坞不再出现「带回参数」')
    const reuseButtons = findNodes(
      dock,
      (node) => node.type === 'button'
        && typeof node.props?.className === 'string'
        && node.props.className.split(' ').includes('ofs-dock-button'),
    ).filter((node) => collectText(node).join('').includes('再抽一张'))
    assert.equal(reuseButtons.length, 1, '复用组只剩「重新生成」一个按钮')
  } finally {
    client.unmount()
  }
})

// ── 阶段十五 Phase C0：焦点与来源同源收口（导入图 / 新建画布 / 助手 / 删除） ──────
//
// 这一组覆盖「舞台切了图，左栏却还是上一张作品的参数」这类真实状态漏洞：
//  1. 裸导入图（无生成元数据）→ 先托管 dirty 草稿，再清 prompt / seed / origin（保留预设画幅）；
//  2. 带 PNG tEXt 生成元数据的导入图 → 完成导入后回填原生成参数；
//  3. 空白新建画布 → 不继承上一张浏览作品的提示词 / 固定种子 / 「正在微调」；
//  4. 助手点结果图（library.openMessage）→ 与胶片条同口径回填；
//  5. 切换作品 / 恢复原参数 → 退出画布编辑态且按路径保留 workDrafts；
//  6. 恢复原参数时来源作品已不在列表 → 安全收口，不把别的图当成来源；
//  7. 删除作品 → 级联清理工具草稿与来源引用，回退到下一张时刷新左栏回填。

/** 裸导入图：meta.params 只有文件名与像素尺寸，没有生成元数据。 */
const bareImportImage = {
  path: 'imagen-output/import-bare/01.png',
  file: '01.png',
  url: '/api/file?path=imagen-output%2Fimport-bare%2F01.png',
  width: 800,
  height: 600,
}
const bareImportItem = {
  jobId: 'import-bare',
  prompt: 'photo.png',
  presetId: null,
  source: 'import',
  imported: true,
  images: [bareImportImage],
  params: { prompt: 'photo.png', width: 800, height: 600, count: 1, source: 'import' },
}
const bareImportEntry = { image: bareImportImage, item: bareImportItem, generation: null }

/** 带生成元数据的导入图：params 与 generation 都由 PNG tEXt 回填出来。 */
const metaImportImage = {
  path: 'imagen-output/import-meta/01.png',
  file: '01.png',
  url: '/api/file?path=imagen-output%2Fimport-meta%2F01.png',
  width: 1152,
  height: 648,
  seed: null,
}
const metaImportItem = {
  jobId: 'import-meta',
  prompt: '湖面上的荷花',
  presetId: 'sdxl-lightning',
  source: 'import',
  imported: true,
  images: [metaImportImage],
  params: {
    prompt: '湖面上的荷花',
    negativePrompt: 'blurry',
    width: 1152,
    height: 648,
    steps: 8,
    cfg: 2.5,
    seed: 123,
    count: 1,
    source: 'import',
  },
}
const metaImportEntry = {
  image: metaImportImage,
  item: metaImportItem,
  generation: { prompt: '湖面上的荷花', presetId: 'sdxl-lightning', width: 1152, height: 648, steps: 8, cfg: 2.5, seed: 123 },
}

await check('焦点同源：裸导入图清空上一张作品的参数与来源，dirty 先托管草稿', async () => {
  const { client, latest } = await mountStudioHarness()
  try {
    const form = () => latest.studio.form
    latest.studio.actions.previewWork(entryA)
    await client.rerenderRaw()
    assert.equal(form().form.prompt, 'A 的荷花池塘')
    assert.equal(form().origin && form().origin.path, workA.images[0].path, '先绑到作品 A')

    // 脏表单切裸导入图：未提交修改先进作品 A 的草稿槽，再解除绑定。
    form().patchForm({ prompt: '还没提交的草稿', seed: '42' })
    await client.rerenderRaw()
    latest.studio.actions.previewWork(bareImportEntry)
    await client.rerenderRaw()
    assert.equal(latest.studio.library.selected.image.path, bareImportImage.path, '预览切到导入图')
    const parked = form().workFormDrafts && form().workFormDrafts[workA.images[0].path]
    assert.ok(parked && parked.form, '未提交修改先被托管进作品 A 草稿槽')
    assert.equal(parked.form.prompt, '还没提交的草稿')
    assert.equal(parked.source && parked.source.path, workA.images[0].path, '草稿记录来源作品 A')
    assert.ok(latest.studio.ui.toast.text.includes('已保留当前草稿'), '托管草稿给「已保留当前草稿」提示')
    assert.equal(form().form.prompt, '', '裸导入图不把文件名当提示词回填')
    assert.equal(form().form.seed, '', '清空上一张作品的固定种子')
    assert.equal(form().origin, null, '解除来源作品绑定')
    assert.equal(form().tuning, null, '面板不再显示「正在微调」')
    assert.equal(form().form.presetId, 'sdxl-lightning', '保留当前模型预设')
    assert.equal(form().form.width, 1024, '保留当前画幅')
    assert.equal(form().form.height, 1024)
    assert.equal(form().dirty, false, '解除绑定后是干净基准')
    assert.ok(!latest.studio.ui.toast.text.includes('参数已回填'), '裸导入不宣称「参数已回填」')

    // 作品 A 草稿仍在 workFormDrafts 中保持，不因裸导入丢失。
    assert.equal(form().hasWorkDraft(workA.images[0].path), true, '作品 A 草稿保持可见')
  } finally {
    client.unmount()
  }
})

await check('焦点同源：带 PNG 生成元数据的导入图完成导入后回填原参数', async () => {
  const responses = draftResponses()
  const { client, latest } = await mountStudioHarness(responses)
  try {
    const form = () => latest.studio.form
    latest.studio.actions.previewWork(entryA)
    await client.rerenderRaw()
    // Host 落盘后 /history 会包含导入条目：先让 fake host 的下一轮历史带上它。
    responses['/api/history'] = { items: [metaImportItem, bareImportItem, workA, workB] }
    const ok = latest.studio.actions.activateImport(metaImportEntry)
    await client.settle()
    await client.rerenderRaw()
    assert.equal(ok, true)
    assert.equal(latest.studio.library.selected.image.path, metaImportImage.path, '导入完成后舞台切到导入图')
    assert.equal(form().form.prompt, '湖面上的荷花', '导入图的生成参数回填左栏')
    assert.equal(form().form.width, 1152, '尺寸用生成元数据里的像素')
    assert.equal(form().form.height, 648)
    assert.equal(form().form.steps, 8)
    assert.equal(form().form.cfg, 2.5)
    assert.equal(form().form.seed, '123')
    assert.equal(form().origin && form().origin.path, metaImportImage.path, '来源作品切到导入图本身')
    assert.equal(form().dirty, false, '回填后是干净基准')
    assert.ok(latest.studio.ui.toast.text.includes('已识别生成参数'), '主提示仍是「已识别生成参数」')
    assert.ok(!latest.studio.ui.toast.text.includes('参数已回填'), '不叠一条「参数已回填」覆盖主提示')

    // 裸导入：完成导入时同样清空上一张作品的参数（导入前的修改先进草稿）。
    form().patchForm({ prompt: '导入前的草稿' })
    await client.rerenderRaw()
    const bareOk = latest.studio.actions.activateImport(bareImportEntry)
    await client.settle()
    await client.rerenderRaw()
    assert.equal(bareOk, true)
    assert.equal(form().form.prompt, '', '裸导入完成时清空上一张作品的提示词')
    assert.equal(form().origin, null, '裸导入完成后不绑定来源作品')
    const savedMetaDraft = form().workFormDrafts && form().workFormDrafts[metaImportImage.path]
    assert.ok(savedMetaDraft && savedMetaDraft.form.prompt === '导入前的草稿', '导入前的未提交修改先托管进对应草稿槽')
    assert.ok(latest.studio.ui.toast.text.includes('图片已导入'), '裸导入给「图片已导入」提示')
  } finally {
    client.unmount()
  }
})

await check('焦点同源：空白新建画布不继承上一张浏览作品的提示词 / 种子 / 来源', async () => {
  // 16:9 的宽幅作品：用于确认新建画布保留「上一张仍在用的」画幅，而不是回到默认方形。
  const wideImage = { ...image(13), path: 'imagen-output/job-c/13.png', file: '13.png', width: 1152, height: 648 }
  const wideWork = {
    jobId: 'job-c',
    dir: 'imagen-output/20261109-100000-job-c',
    prompt: 'C 的宽幅风景',
    presetId: 'sdxl-lightning',
    finishedAt: at(-180),
    images: [wideImage],
  }
  const responses = studioResponses(draftState, { items: [workA, workB, wideWork] })
  const { client, latest } = await mountStudioHarness(responses)
  try {
    const form = () => latest.studio.form
    latest.studio.actions.previewWork({ image: wideImage, item: wideWork })
    await client.rerenderRaw()
    assert.equal(form().form.prompt, 'C 的宽幅风景')
    assert.equal(form().form.width, 1152, '回填作品 C 的宽幅')
    assert.equal(form().origin && form().origin.path, wideImage.path)

    // 干净、无托管草稿时点「新建草稿卡」：清 prompt / seed / origin，保留预设与画幅。
    latest.studio.actions.focusNewDraft()
    await client.rerenderRaw()
    assert.equal(latest.studio.library.workspaceMode, 'new_draft', '切到新建画布焦点')
    assert.equal(latest.studio.library.selected, null, '新建画布没有选中作品')
    assert.equal(form().form.prompt, '', '不把上一张浏览作品的提示词带进新画布')
    assert.equal(form().form.seed, '', '不把上一张作品的固定种子带进新画布')
    assert.equal(form().origin, null, '不保留「正在微调」来源')
    assert.equal(form().tuning, null)
    assert.equal(form().form.presetId, 'sdxl-lightning', '保留当前模型预设')
    assert.equal(form().form.width, 1152, '保留当前画幅比例（宽）')
    assert.equal(form().form.height, 648, '保留当前画幅比例（高）')
    assert.equal(form().dirty, false)
    assert.equal(form().draft, null, '没有未提交修改时不产生草稿')
  } finally {
    client.unmount()
  }
})

await check('焦点同源：助手点结果图走 previewWork 回填，并进行中的草稿先托管', async () => {
  const { client, latest } = await mountStudioHarness()
  try {
    const form = () => latest.studio.form
    latest.studio.actions.previewWork(entryA)
    await client.rerenderRaw()
    form().patchForm({ prompt: '助手点击前的草稿' })
    await client.rerenderRaw()
    // 助手结果网格 / 单图聚焦都通过 library.openMessage 打开作品。
    latest.studio.library.openMessage(workB.images[0].path)
    await client.rerenderRaw()
    assert.equal(latest.studio.library.selected.image.path, workB.images[0].path, '舞台切到助手点的图')
    assert.equal(form().form.prompt, 'B 的山间晨雾', '左栏同步回填被点作品参数（图文同源）')
    assert.equal(form().origin && form().origin.path, workB.images[0].path, '来源作品跟着切到被点图')
    assert.equal(form().dirty, false)
    const savedWorkA = form().workFormDrafts && form().workFormDrafts[workA.images[0].path]
    assert.ok(savedWorkA && savedWorkA.form.prompt === '助手点击前的草稿', '点击前的未提交修改先托管进作品 A 草稿槽')
    assert.ok(latest.studio.ui.toast.text.includes('已保留当前草稿'))

    // 路径不在已加载作品库（新任务尚未进历史）：安全收口——只切预览并解除绑定，不残留旧参数。
    latest.studio.library.openMessage('imagen-output/unknown/99.png')
    await client.rerenderRaw()
    assert.equal(form().form.prompt, '', '未知路径不回填任何提示词')
    assert.equal(form().origin, null, '未知路径解除来源作品绑定')
  } finally {
    client.unmount()
  }
})

await check('切换作品 / 恢复原参数退出画布编辑态，按路径保留 workDrafts', async () => {
  const { client, latest } = await mountStudioHarness()
  try {
    const form = () => latest.studio.form
    latest.studio.actions.previewWork(entryA)
    await client.rerenderRaw()
    const opened = latest.studio.actions.openImageTool('inpaint', entryA)
    await client.rerenderRaw()
    assert.equal(opened, true, '局部涂抹打开成功')
    assert.equal(latest.studio.imageTool.editorOpen, true)
    // 在 A 上留一份工具草稿（涂抹描述），随后切走。
    latest.studio.imageTool.setPrompt('A 的涂抹草稿')
    await client.rerenderRaw()
    await client.settle()
    await client.rerenderRaw()
    const draftKeyA = workA.images[0].path
    assert.equal(latest.studio.imageTool.workDrafts[draftKeyA].prompt, 'A 的涂抹草稿', '作品 A 有未提交工具草稿')

    // 切换作品：只收起画布编辑态，草稿按作品路径保留（SPEC §5.17）。
    latest.studio.actions.previewWork(entryB)
    await client.rerenderRaw()
    assert.equal(latest.studio.imageTool.editorOpen, false, '切作品退出画布编辑态')
    assert.equal(latest.studio.imageTool.workDrafts[draftKeyA].prompt, 'A 的涂抹草稿', 'workDrafts 按路径保留')

    // 重新打开 A：草稿恢复，继续编辑。
    latest.studio.actions.openImageTool('inpaint', entryA)
    await client.rerenderRaw()
    assert.equal(latest.studio.imageTool.editorOpen, true)
    assert.equal(latest.studio.imageTool.prompt, 'A 的涂抹草稿', '重新打开恢复未提交草稿')

    // 恢复原参数同样退出画布编辑态（来源作品仍是 B）。
    const restored = latest.studio.actions.restoreOriginal()
    await client.rerenderRaw()
    assert.equal(restored, true)
    assert.equal(latest.studio.imageTool.editorOpen, false, '恢复原参数退出画布编辑态')
    assert.equal(latest.studio.imageTool.workDrafts[draftKeyA].prompt, 'A 的涂抹草稿', '恢复原参数不清 workDrafts')
    assert.equal(form().form.prompt, 'B 的山间晨雾', '还原到来源作品 B 的原始参数')
  } finally {
    client.unmount()
  }
})

await check('恢复原参数：来源作品已不在列表时安全收口，不把别的图当成来源', async () => {
  const responses = draftResponses()
  const { client, latest } = await mountStudioHarness(responses)
  try {
    const form = () => latest.studio.form
    latest.studio.actions.previewWork(entryA)
    await client.rerenderRaw()
    assert.equal(form().origin && form().origin.path, workA.images[0].path)
    // A 被删除 / 不在已加载分页：下一轮历史只剩 B，但左栏的来源快照仍指向 A。
    responses['/api/history'] = { items: [workB] }
    await latest.studio.library.loadHistory()
    await client.settle()
    await client.rerenderRaw()
    const restored = latest.studio.actions.restoreOriginal()
    await client.rerenderRaw()
    assert.equal(restored, true, '有来源快照时参数照常还原')
    assert.equal(form().form.prompt, 'A 的荷花池塘', '参数按来源快照还原')
    assert.equal(latest.studio.library.workspaceMode, 'new_draft', '舞台切回新建画布取景框，不停在别的作品上')
    assert.equal(latest.studio.library.selected, null, '不把别的作品当成来源展示')
    assert.ok(latest.studio.ui.toast.text.includes('已不在列表'), '给出「来源已不在列表」提示')
    assert.equal(form().dirty, false)
  } finally {
    client.unmount()
  }
})

await check('删除作品：级联清理工具草稿与来源引用，回退到下一张时刷新左栏回填', async () => {
  const responses = draftResponses()
  responses['/api/library/delete'] = { ok: true, removed: [workA.images[0].path], failed: [] }
  const { client, latest } = await mountStudioHarness(responses)
  try {
    const form = () => latest.studio.form
    latest.studio.actions.previewWork(entryA)
    await client.rerenderRaw()
    // 在 A 上留一份工具草稿：删除后圆点不能还指向已删作品。
    latest.studio.actions.openImageTool('inpaint', entryA)
    await client.rerenderRaw()
    latest.studio.imageTool.setPrompt('A 的未提交涂抹')
    await client.rerenderRaw()
    await client.settle()
    await client.rerenderRaw()
    const draftKeyA = workA.images[0].path
    assert.ok(latest.studio.imageTool.workDrafts[draftKeyA], '删除前存在 A 的工具草稿')
    // 回到 A 的预览态（退出编辑态，草稿保留），确保 A 是当前预览作品与左栏来源。
    latest.studio.actions.previewWork(entryA)
    await client.rerenderRaw()
    assert.equal(form().origin && form().origin.path, draftKeyA)

    const result = await latest.studio.library.deleteImages([draftKeyA])
    await client.settle()
    await client.rerenderRaw()
    assert.deepEqual(result.removed, [draftKeyA])
    assert.equal(latest.studio.imageTool.workDrafts[draftKeyA], undefined, '按 removed 路径清掉工具草稿')
    // 删掉的是当前预览作品：回退到下一张，并同步刷新左栏回填（图文同源）。
    assert.equal(latest.studio.library.selected.image.path, workB.images[0].path, '删除当前预览作品后回退到下一张')
    assert.equal(form().origin && form().origin.path, workB.images[0].path, '来源引用跟着回退作品')
    assert.equal(form().form.prompt, 'B 的山间晨雾', '左栏同步回填回退作品的参数')
    assert.equal(form().dirty, false)
    assert.equal(form().tuning && form().tuning.prompt, 'B 的山间晨雾', '「正在微调」来源也切到回退作品')
  } finally {
    client.unmount()
  }
})

await check('草稿托管：空画布手写草稿经作品切换后再点回草稿卡，不残留上一张作品 origin', async () => {
  const { client, latest } = await mountStudioHarness()
  try {
    const form = () => latest.studio.form
    assert.equal(form().origin, null)
    // 1) 从全新空白画布起草（origin 为 null），写入未提交修改。
    form().patchForm({ prompt: '空白画布草稿' })
    await client.rerenderRaw()
    assert.equal(form().dirty, true)

    // 2) 点作品 A：空白草稿被托管进 blankDraft，左栏回填 A（origin 变成 A）。
    latest.studio.actions.previewWork(entryA)
    await client.rerenderRaw()
    assert.equal(form().origin && form().origin.path, workA.images[0].path)
    assert.equal(form().blankDraft && form().blankDraft.source, null)

    // 3) 点回新建画布卡：恢复空画布草稿，origin / tuning 同步清回 null（不残留 A）。
    latest.studio.actions.focusNewDraft()
    await client.rerenderRaw()
    assert.equal(form().form.prompt, '空白画布草稿')
    assert.equal(form().draftView.editing, true)
    assert.equal(form().origin, null, '空画布托管草稿恢复后 origin 必须清零')
    assert.equal(form().tuning, null, 'tuning 不得残留上一张作品 A')
  } finally {
    client.unmount()
  }
})

// ── 画廊切回（查看大图 / 重绘编辑）同步 origin + 跨侧栏持久化 ────────────────
await check('画廊切回（查看大图 / 重绘编辑）保持左栏同源，编辑作品正常弹草稿状态', async () => {
  const { client, latest } = await mountStudioHarness()
  try {
    const form = () => latest.studio.form
    // 1) 画廊点「查看大图」→ 切回工作台并同步绑定 origin=A。
    latest.studio.actions.zoomWork(entryA)
    await client.rerenderRaw()
    assert.equal(latest.studio.ui.zoom, true)
    assert.equal(form().origin && form().origin.path, workA.images[0].path, '查看大图切回后绑定来源 A')
    latest.studio.ui.setZoom(false)
    form().patchForm({ prompt: '从大图回来后编辑 A' })
    await client.rerenderRaw()
    assert.equal(form().draftView.active, true, '编辑作品应显示草稿编辑态')
    assert.equal(form().draftView.source && form().draftView.source.path, workA.images[0].path)

    // 2) 画廊点「重绘编辑」→ 进入工具并同步绑定 origin=B，退出工具后编辑 B 也能显示草稿状态。
    latest.studio.actions.openImageTool('inpaint', entryB, { recall: true })
    await client.rerenderRaw()
    assert.equal(latest.studio.imageTool.editorOpen, true)
    assert.equal(form().origin && form().origin.path, workB.images[0].path, '重绘切回后绑定来源 B')
    latest.studio.imageTool.closeTool()
    await client.rerenderRaw()
    form().patchForm({ prompt: '从重绘回来后编辑 B' })
    await client.rerenderRaw()
    assert.equal(form().draftView.active, true)
    assert.equal(form().draftView.source && form().draftView.source.path, workB.images[0].path)
  } finally {
    client.unmount()
  }
})

await check('跨侧边栏切换持久化：卸载重挂载后恢复焦点、多作品草稿并可继续编辑任意作品', async () => {
  const client = await createTestClient({ now: NOW, responses: draftResponses(), testBuild: true })
  try {
    // 第一次挂载：在工作台分别编辑作品 B（保留草稿）和作品 A（当前正在编辑）。
    let tree = await client.mountRaw(client.components.Studio, {})
    thumbsOf(tree)[1].props.onClick()
    tree = await client.rerenderRaw()
    promptAreaOf(tree).props.onChange({ target: { value: '切走前 B 的草稿' } })
    tree = await client.rerenderRaw()

    thumbsOf(tree)[0].props.onClick()
    tree = await client.rerenderRaw()
    promptAreaOf(tree).props.onChange({ target: { value: '切走前 A 的草稿' } })
    tree = await client.rerenderRaw()
    assert.ok(buttonByText(tree, '重置参数'))
    assert.ok(buttonByText(tree, '生成新图'))
    assert.equal(countByClass(tree, 'ofs-thumb-dot'), 2)

    // 模拟宿主侧栏切去别的页面（Studio 卸载），再切回工作台（Studio 重挂载，不传覆盖 props）。
    client.unmount()
    tree = await client.mountRaw(client.components.Studio, {})
    assert.equal(promptAreaOf(tree).props.value, '切走前 A 的草稿', '重挂载后恢复当前表单草稿')
    assert.ok(buttonByText(tree, '重置参数'), '重挂载后仍显示顶部重置操作')
    assert.ok(buttonByText(tree, '生成新图'), '重挂载后仍显示「生成新图」')
    assert.equal(countByClass(tree, 'ofs-thumb-dot'), 2, '重挂载后两份作品草稿圆点均保留')

    // 切到作品 B：恢复 B 的草稿并显示顶部重置按钮；点击「重置参数」再改词，仍正常响应。
    thumbsOf(tree)[1].props.onClick()
    tree = await client.rerenderRaw()
    assert.equal(promptAreaOf(tree).props.value, '切走前 B 的草稿', '切到 B 恢复 B 的草稿')
    assert.ok(buttonByText(tree, '重置参数'), '切回后 B 仍显示顶部「重置参数」')
    buttonByText(tree, '重置参数').props.onClick()
    tree = await client.rerenderRaw()
    assert.equal(promptAreaOf(tree).props.value, 'B 的山间晨雾')
    promptAreaOf(tree).props.onChange({ target: { value: '切回来后新改的 B' } })
    tree = await client.rerenderRaw()
    assert.ok(buttonByText(tree, '重置参数'), '切回来后再编辑仍显示「重置参数」')
    assert.ok(buttonByText(tree, '生成新图'), '切回来后再编辑仍切换为「生成新图」')
  } finally {
    client.unmount()
  }
})

// ── 全新画布参数编辑 ≠ 未提交草稿（SPEC §5.19.2，2026-11-21 回归）────────────────
//
// 用户反馈：在新建画布页只改比例 / 张数（没填任何内容），底部作品栏的最左端草稿卡会在
// 「正在配置新画布」与「未提交草稿」之间来回跳动（改回基准值又恢复）。根因是
// `newDraftCard.draft` 把「new_draft 且 dirty」也当成草稿；SPEC §5.19.2 要求这类参数编辑
// 仍按「正在配置新画布」展示，只有真正被托管的空白画布草稿才亮草稿态。
await check('新建画布只改比例 / 张数：切作品与新建均不产生空草稿', async () => {
  const { client, latest } = await mountStudioHarness()
  try {
    const form = () => latest.studio.form
    const cardOf = () => latest.studio.library.newDraftCard
    latest.studio.actions.newDraft()
    await client.rerenderRaw()
    assert.equal(cardOf().draft, false, '全新画布初始不是草稿')
    assert.equal(cardOf().active, true, '全新画布处于新建态')
    // 只改比例与张数（不填提示词）：表单仍算 dirty（提交摘要 / 还原语义不变），但不算草稿。
    form().applyRatio('16:9')
    form().patchForm({ count: 2 })
    await client.rerenderRaw()
    assert.equal(form().dirty, true, '参数编辑仍应算脏')
    assert.equal(cardOf().draft, false, '全新画布参数编辑不算未提交草稿')
    assert.equal(cardOf().active, true, '仍在新建画布焦点')
    assert.equal(latest.studio.library.workspaceMode, 'new_draft')
    // 切去看作品也不应把一组空参数变成草稿。
    latest.studio.actions.previewWork(entryB)
    await client.rerenderRaw()
    assert.equal(form().blankDraft, null, '只有参数设置不建立草稿')
    assert.equal(cardOf().draft, false)
    latest.studio.actions.newDraft()
    await client.rerenderRaw()
    form().patchForm({ count: 3, seed: '42' })
    await client.rerenderRaw()
    latest.studio.actions.newDraft()
    await client.rerenderRaw()
    assert.equal(form().blankDraft, null)
    assert.equal(form().previousBlankDrafts.length, 0)
  } finally {
    client.unmount()
  }
})

// 换模型只改变模型与兼容参数，保留作品、种子、参考图和其它草稿。
await check('作品上切模型不隐式改变生成输入与焦点', async () => {
  const klein = { ...draftPreset, id: 'flux2-klein-4b', label: 'FLUX.2 Klein 4B', supportsReference: true, supportsNegative: false, cfg: 1 };
  const plain = { ...draftPreset, id: 'z-image-turbo', label: 'Z-Image Turbo', supportsReference: false };
  const { client, latest } = await mountStudioHarness(studioResponses({ ...draftState, presets: [draftPreset, klein, plain] }, { items: [workA, workB, bareImportItem] }));
  try {
    const studio = () => latest.studio;
    studio().form.patchForm({ prompt: '保留的空白草稿' }); await client.rerenderRaw();
    studio().actions.previewWork(entryA); await client.rerenderRaw();
    assert.equal(studio().actions.applyModePreset(draftPreset), false);
    studio().form.patchForm({ prompt: '把荷花改成月夜', seed: '123' }); await client.rerenderRaw();
    studio().actions.applyModePreset(klein); await client.rerenderRaw();
    assert.equal(studio().library.workspaceMode, 'work');
    assert.equal(studio().library.selected.image.path, workA.images[0].path);
    assert.equal(studio().form.origin.path, workA.images[0].path);
    assert.equal(studio().form.form.prompt, '把荷花改成月夜');
    assert.equal(studio().form.form.seed, '123');
    assert.deepEqual(studio().form.form.references, []);
    assert.equal(studio().form.blankDraft.form.prompt, '保留的空白草稿');
    assert.equal(studio().library.newDraftCard.prompt, '保留的空白草稿');
    studio().actions.previewWork(entryB); await client.rerenderRaw();
    studio().actions.previewWork(entryA); await client.rerenderRaw();
    assert.equal(studio().form.form.presetId, klein.id);
    assert.equal(studio().form.form.seed, '123');
    studio().actions.applyModePreset(plain); await client.rerenderRaw();
    assert.equal(studio().library.workspaceMode, 'work');
    assert.deepEqual(studio().form.form.references, []);
    studio().actions.previewWork(bareImportEntry); await client.rerenderRaw();
    studio().actions.applyModePreset(klein); await client.rerenderRaw();
    assert.equal(studio().library.selected.image.path, bareImportImage.path);
    assert.equal(studio().form.form.prompt, '');
    assert.deepEqual(studio().form.form.references, []);
  } finally { client.unmount(); }
});

await check('连续新建保留多份空白草稿，恢复后提交不清掉其它草稿', async () => {
  const { client, latest } = await mountStudioHarness();
  try {
    const s=()=>latest.studio;
    s().ui.setPanelMode('chat');
    s().form.patchForm({prompt:'草稿一',width:768,height:1024});await client.rerenderRaw();
    s().actions.newDraft();await client.rerenderRaw();
    assert.equal(s().ui.panelMode,'chat');
    assert.equal(s().form.form.prompt,'');
    assert.equal(s().library.savedBlankDraft.form.prompt,'草稿一');
    s().form.patchForm({prompt:'草稿二',width:1024,height:768});await client.rerenderRaw();
    // 新画布写了一半，点回上份草稿也要保住新文字。
    s().actions.focusNewDraft();await client.rerenderRaw();
    assert.equal(s().form.form.prompt,'草稿一');
    assert.equal(s().form.previousBlankDrafts[0].form.prompt,'草稿二');
    s().actions.openPreviousDraft(0);await client.rerenderRaw();
    s().actions.newDraft();await client.rerenderRaw();
    assert.equal(s().form.blankDraft.form.prompt,'草稿二');
    assert.equal(s().form.previousBlankDrafts[0].form.prompt,'草稿一');
    s().actions.openPreviousDraft(0);await client.rerenderRaw();
    assert.equal(s().form.form.prompt,'草稿一');
    assert.equal(s().form.form.width,768);
    assert.equal(s().form.previousBlankDrafts[0].form.prompt,'草稿二');
    await s().actions.generate();await client.settle();await client.rerenderRaw();
    assert.equal(s().form.blankDraft,null);
    assert.equal(s().form.previousBlankDrafts[0].form.prompt,'草稿二');
  } finally { client.unmount(); }
});

await check('导入图允许助手提案生成新图，但仍拦截无原始参数的表单重抽', async () => {
  const { client, latest } = await mountStudioHarness(draftResponses())
  try {
    latest.studio.actions.previewWork(bareImportEntry)
    await client.rerenderRaw()
    assert.equal(latest.studio.library.importLocked, true)
    assert.equal(await latest.studio.actions.generate(), false)
    await latest.studio.chat.generateIntent({ prompt: 'a red lantern at night', count: 1 })
    await client.settle()
    await client.rerenderRaw()
    const requests = client.requests.filter(request => request.path === '/api/generate')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].body.prompt, 'a red lantern at night')
    assert.equal(latest.studio.library.workspaceMode, 'new_draft')
    assert.equal(latest.studio.library.newDraftPending, true)
  } finally { client.unmount() }
})

await check('胶片条：生成中左侧保留非激活新建入口，焦点高亮落在任务卡上', async () => {
  for (const status of ['queued', 'waiting-session', 'running', 'cancelling']) {
    const client = await createTestClient({ now: NOW, responses: {}, testBuild: true })
    const reviewed = []
    const cancelled = []
    let newDraftCalls = 0
    const job = {
      id: 'submitted-canvas', status: status === 'cancelling' ? 'running' : status,
      cancelRequested: status === 'cancelling', createdAt: at(-10),
      params: { prompt: '已提交的画布', presetId: preset.id },
    }
    try {
      const tree = await client.mountRaw(client.components.Filmstrip, {
        t: client.internals.i18n.fallbackTranslate('zh'),
        ui: { setView: () => {} },
        compute: {
          pendingJobs: [job], sessionState: 'ready', status: {}, cancellingIds: [],
          cancelJob: (id) => cancelled.push(id),
        },
        library: {
          items: [workA], workspaceMode: 'new_draft', newDraftJobId: job.id,
          newDraftCard: { pending: true, explicit: true },
          previousBlankDrafts: [{ form: { prompt: '另一份未提交草稿', width: 768, height: 1024 } }],
        },
        actions: {
          reviewJob: (value) => reviewed.push(value.id),
          newDraft: () => { newDraftCalls += 1 },
        },
      })
      const ghosts = findNodes(tree, (node) => typeof node.props?.className === 'string' && node.props.className.split(' ').includes('ofs-ghost'))
      assert.equal(ghosts.length, 1, `${status} 只显示一张实际任务卡`)
      assert.ok(ghosts[0].props.className.split(' ').includes('is-on'), `${status} 聚焦中的任务卡应高亮`)
      const draftCards = findNodes(tree, (node) => typeof node.props?.className === 'string' && node.props.className.split(' ').includes('ofs-draft-card'))
      assert.equal(draftCards.length, 2, '最左端保留非激活新建入口 + 独立托管草稿')
      assert.ok(!draftCards[0].props.className.split(' ').includes('is-on'), '新建入口在聚焦任务卡时不抢占高亮')
      assert.ok(!textOf(tree).includes('已提交，等待出图'))
      assert.ok(!textOf(tree).includes('正在配置新画布'))
      draftCards[0].props.onClick()
      assert.equal(newDraftCalls, 1, '生成期间点最左端新建入口应直接开新画布')
      findNodes(tree, (node) => node.props?.className === 'ofs-ghost-main')[0].props.onClick()
      assert.deepEqual(reviewed, [job.id], '唯一任务卡仍可回看参数')
      const cancel = findNodes(tree, (node) => node.props?.className === 'ofs-ghost-cancel')[0]
      assert.equal(Boolean(cancel.props.disabled), status === 'cancelling')
      if (!cancel.props.disabled) {
        cancel.props.onClick()
        assert.deepEqual(cancelled, [job.id])
      }
    } finally { client.unmount() }
  }
})

await check('胶片条：未提交或生成结束后仍可从新建画布卡继续创作', async () => {
  const client = await createTestClient({ now: NOW, responses: {}, testBuild: true })
  let focused = false
  try {
    const tree = await client.mountRaw(client.components.Filmstrip, {
      t: client.internals.i18n.fallbackTranslate('zh'),
      ui: { setView: () => {} },
      compute: { pendingJobs: [], sessionState: 'ready', status: {} },
      library: { items: [workA], workspaceMode: 'work', newDraftCard: { pending: false } },
      actions: { focusNewDraft: () => { focused = true } },
    })
    assert.equal(countByClass(tree, 'ofs-draft-card'), 1)
    assert.equal(countByClass(tree, 'ofs-ghost'), 0)
    draftCardOf(tree).props.onClick()
    assert.equal(focused, true)
  } finally { client.unmount() }
})

await check('同一份草稿反复聚焦、归档与恢复只保留一个副本', async () => {
  const { client, latest } = await mountStudioHarness()
  try {
    const s = () => latest.studio
    s().form.patchForm({ prompt: '唯一的草稿' })
    await client.rerenderRaw()
    s().form.parkDraft()
    await client.rerenderRaw()
    s().actions.focusNewDraft()
    await client.rerenderRaw()
    assert.equal(s().form.previousBlankDrafts.length, 0, '聚焦当前表单不能归档相同内容')
    s().actions.newDraft()
    await client.rerenderRaw()
    s().form.patchForm({ prompt: '另一份草稿' })
    await client.rerenderRaw()
    s().actions.newDraft()
    await client.rerenderRaw()
    s().form.patchForm({ prompt: '唯一的草稿' })
    await client.rerenderRaw()
    s().form.parkDraft()
    await client.rerenderRaw()
    assert.equal(s().form.blankDraft.form.prompt, '唯一的草稿')
    assert.deepEqual(s().form.previousBlankDrafts.map(entry => entry.form.prompt), ['另一份草稿'])
  } finally { client.unmount() }
})

await check('旧会话恢复清理空参数草稿与重复副本，保留文字和仅参考图草稿', async () => {
  const base = { prompt: '', presetId: 'sdxl-lightning', width: 1024, height: 1024, steps: 4, cfg: 0 }
  const content = { ...base, prompt: '需要保留的内容' }
  const refs = { ...base, references: [{ path: workA.images[0].path }] }
  const snapshot = {
    form: content, blankDraft: { form: content, editing: true },
    previousBlankDrafts: [
      { form: { ...base, presetId: 'flux2-klein-9b', width: 1328 } },
      { form: content }, { form: refs }, { form: refs },
    ],
  }
  const sessionStorage = { getItem: () => JSON.stringify(snapshot), setItem: () => {} }
  const { client, latest } = await mountStudioHarness(draftResponses(), { sessionStorage })
  try {
    assert.equal(latest.studio.form.form.prompt, content.prompt)
    assert.equal(latest.studio.form.blankDraft.form.prompt, content.prompt)
    assert.equal(latest.studio.form.previousBlankDrafts.length, 1)
    assert.deepEqual(latest.studio.form.previousBlankDrafts[0].form.references, refs.references)
  } finally { client.unmount() }
})

await check('助手提交相同草稿后清理已提交副本，不清其它草稿；提交失败保留内容', async () => {
  for (const success of [true, false]) {
    const responses = draftResponses(success ? {} : { '/api/generate': { ok: false, code: 'generation_failed' } })
    const { client, latest } = await mountStudioHarness(responses)
    try {
      const s = () => latest.studio
      s().form.patchForm({ prompt: '另一份独立草稿' })
      await client.rerenderRaw()
      s().actions.newDraft()
      await client.rerenderRaw()
      s().form.patchForm({ prompt: 'a red lantern', width: 1024, height: 1024, count: 1 })
      await client.rerenderRaw()
      s().form.parkDraft()
      await client.rerenderRaw()
      s().actions.focusNewDraft()
      await client.rerenderRaw()
      const ok = await s().chat.generateIntent({ prompt: 'a red lantern', count: 1 })
      await client.settle()
      await client.rerenderRaw()
      assert.equal(ok, success)
      assert.equal(s().form.form.prompt, 'a red lantern')
      assert.equal(s().form.previousBlankDrafts[0].form.prompt, '另一份独立草稿')
      if (success) {
        assert.equal(s().form.blankDraft, null)
        assert.equal(s().form.dirty, false)
      } else {
        assert.equal(s().form.blankDraft.form.prompt, 'a red lantern')
        assert.equal(s().form.dirty, true)
      }
    } finally { client.unmount() }
  }
})

await check('旧会话里明确已提交的当前草稿及相同历史副本不再恢复', async () => {
  const form = { prompt: 'already submitted', presetId: 'sdxl-lightning', width: 1024, height: 1024 }
  const other = { ...form, prompt: 'another unfinished idea' }
  const snapshot = {
    form, cleanBaseline: formSnapshotOf(form), origin: null, workspaceMode: 'new_draft',
    blankDraft: { form, editing: true },
    previousBlankDrafts: [{ form }, { form: other }],
  }
  const sessionStorage = { getItem: () => JSON.stringify(snapshot), setItem: () => {} }
  const { client, latest } = await mountStudioHarness(draftResponses(), { sessionStorage })
  try {
    assert.equal(latest.studio.form.blankDraft, null)
    assert.deepEqual(latest.studio.form.previousBlankDrafts.map(entry => entry.form.prompt), [other.prompt])
    assert.equal(latest.studio.form.form.prompt, form.prompt, '已提交表单继续保留供查看')
  } finally { client.unmount() }
})

await check('助手提交另一份提案保留旧稿，等待期间继续编辑也不会被标为已提交', async () => {
  for (const editWhileWaiting of [false, true]) {
    let release
    let notifyStarted
    const started = new Promise(resolve => { notifyStarted = resolve })
    const submitted = new Promise(resolve => { release = resolve })
    const { client, latest } = await mountStudioHarness(draftResponses({
      '/api/generate': async () => {
        notifyStarted()
        await submitted
        return { id: 'job-draft', status: 'queued' }
      },
    }))
    try {
      const s = () => latest.studio
      s().form.patchForm({ prompt: '原来写到一半的内容' })
      await client.rerenderRaw()
      s().actions.focusNewDraft()
      await client.rerenderRaw()
      const pending = s().chat.generateIntent({ prompt: 'a different proposal', count: 1 })
      await started
      if (editWhileWaiting) {
        s().form.patchForm({ prompt: '提交等待期间的新想法' })
        await client.rerenderRaw()
      }
      release()
      assert.equal(await pending, true)
      await client.settle()
      await client.rerenderRaw()
      assert.equal(s().form.blankDraft.form.prompt, '原来写到一半的内容')
      assert.equal(s().form.dirty, editWhileWaiting)
      assert.equal(s().form.form.prompt, editWhileWaiting ? '提交等待期间的新想法' : 'a different proposal')
    } finally { release(); client.unmount() }
  }
})

await check('生成期间重新挂载：恢复已提交任务，独立草稿保留，完成后选中对应成图', async () => {
  let saved = null
  const sessionStorage = {
    getItem: () => saved,
    setItem: (_key, value) => { saved = value },
  }
  let mounted = await mountStudioHarness(draftResponses(), { sessionStorage })
  try {
    mounted.latest.studio.form.patchForm({ prompt: '另一份独立草稿' })
    await mounted.client.rerenderRaw()
    mounted.latest.studio.actions.newDraft()
    await mounted.client.rerenderRaw()
    mounted.latest.studio.form.patchForm({ prompt: '正在生成的画布', count: 2 })
    await mounted.client.rerenderRaw()
    assert.equal(await mounted.latest.studio.actions.generate(), true)
    await mounted.client.rerenderRaw()
  } finally { mounted.client.unmount() }

  const running = {
    id: 'job-draft', status: 'running', stageCode: 'running', createdAt: at(-62),
    params: { prompt: '正在生成的画布', presetId: preset.id, width: 1024, height: 1024, count: 2 },
    progress: { done: 0, total: 2, step: 3, steps: 4 },
  }
  const responses = draftResponses({ '/api/state': { ...draftState, jobs: [running] } })
  mounted = await mountStudioHarness(responses, { sessionStorage })
  try {
    const s = () => mounted.latest.studio
    assert.equal(s().library.newDraftPending, true, '重新挂载不能把已提交画布误当作正在配置的新画布')
    assert.equal(s().library.newDraftJobId, running.id, '持久化必须保存确切任务，避免串到其它队列任务')
    assert.equal(s().library.savedBlankDraft.form.prompt, '另一份独立草稿', '保留用户的另一份未提交内容')

    const outputImage = { ...image(33), path: 'imagen-output/job-draft/33.png' }
    const finishedAt = at(0)
    const done = { ...running, status: 'done', finishedAt, output: { images: [outputImage] } }
    responses['/api/state'] = { ...draftState, jobs: [done], lastJob: done }
    responses['/api/history'] = { items: [{ ...workA, jobId: done.id, finishedAt, images: [outputImage] }, workA, workB] }
    await mounted.client.advanceTimers(5_000)
    await mounted.client.settle()
    await mounted.client.rerenderRaw()
    assert.equal(s().library.newDraftPending, false)
    assert.equal(s().library.newDraftJobId, '')
    assert.equal(s().library.selected.image.path, outputImage.path, '完成后仍能从恢复的任务切到自己的成图')
  } finally { mounted.client.unmount() }
})

await check('恢复的画布任务已结束或已清理：解除等待，不串到其它运行任务', async () => {
  for (const status of ['failed', 'cancelled', 'missing']) {
    const form = { prompt: '已提交画布', presetId: preset.id, width: 1024, height: 1024 }
    const snapshot = {
      form, cleanBaseline: formSnapshotOf(form), workspaceMode: 'new_draft',
      newDraftExplicit: true, newDraftJobId: 'old-canvas-job',
    }
    const jobs = [{ id: 'unrelated-job', status: 'running' }]
    if (status !== 'missing') jobs.push({ id: snapshot.newDraftJobId, status })
    const sessionStorage = { getItem: () => JSON.stringify(snapshot), setItem() {} }
    const { client, latest } = await mountStudioHarness(draftResponses({
      '/api/state': { ...draftState, jobs },
    }), { sessionStorage })
    try {
      assert.equal(latest.studio.library.newDraftPending, false, `${status} 不能永远等待`)
      assert.equal(latest.studio.library.newDraftJobId, '')
      assert.equal(latest.studio.library.workspaceMode, 'new_draft')
      assert.equal(latest.studio.form.form.prompt, form.prompt, '保留内容供修改或重试')
    } finally { client.unmount() }
  }
})

await check('切换作品再反复点击生成中任务卡：恢复任务焦点、不标脏、不污染原作品也不冒出假草稿', async () => {
  const runningJob = {
    id: 'job-running-review',
    status: 'running',
    stageCode: 'running',
    createdAt: at(-16),
    presetId: preset.id,
    params: { prompt: '正在生成中的海边灯塔', presetId: preset.id, width: 768, height: 1024, count: 2, seed: 4242 },
    progress: { done: 0, total: 2 },
  }
  const responses = draftResponses({
    '/api/generate': { ok: true, id: runningJob.id },
    '/api/state': { ...draftState, jobs: [runningJob] },
  })
  const { client, latest } = await mountStudioHarness(responses)
  try {
    const s = () => latest.studio
    s().form.patchForm({ prompt: runningJob.params.prompt, width: 768, height: 1024, count: 2 })
    await client.rerenderRaw()
    assert.equal(await s().actions.generate(), true)
    await client.rerenderRaw()
    assert.equal(s().library.newDraftPending, true)
    assert.equal(s().library.newDraftJobId, runningJob.id)
    assert.equal(s().library.newDraftCard.active, false)

    // 切到普通历史作品再回点生成任务卡：不得污染 workA 草稿，且恢复任务焦点。
    s().actions.previewWork(entryA)
    await client.rerenderRaw()
    assert.equal(s().library.workspaceMode, 'work')
    assert.equal(s().library.newDraftPending, false)

    assert.equal(s().actions.reviewJob(runningJob), true)
    await client.rerenderRaw()
    assert.equal(s().library.workspaceMode, 'new_draft')
    assert.equal(s().library.newDraftPending, true)
    assert.equal(s().library.newDraftJobId, runningJob.id)
    assert.equal(s().library.newDraftCard.active, false)
    assert.equal(s().form.origin, null)
    assert.equal(s().form.dirty, false)
    assert.equal(s().form.workFormDrafts[entryA.image.path], undefined, '回看生成卡不能污染上一张作品的草稿')
    assert.equal(s().library.savedBlankDraft, null)

    // 再切到裸导入图（origin 为 null）并连续点击生成任务卡两次：不得冒出「保留的草稿」。
    s().actions.previewWork(bareImportEntry)
    await client.rerenderRaw()
    assert.equal(s().actions.reviewJob(runningJob), true)
    await client.rerenderRaw()
    assert.equal(s().actions.reviewJob(runningJob), true)
    await client.rerenderRaw()
    assert.equal(s().library.newDraftPending, true)
    assert.equal(s().library.newDraftCard.active, false)
    assert.equal(s().form.dirty, false)
    assert.equal(s().form.blankDraft, null)
    assert.equal(s().library.savedBlankDraft, null)
    assert.equal(s().form.previousBlankDrafts.length, 0)

    // 生成期间点「新建绘图」开空白新画布：退出任务聚焦，且不把运行中任务参数托管成草稿。
    s().actions.newDraft()
    await client.rerenderRaw()
    assert.equal(s().library.newDraftPending, false)
    assert.equal(s().library.newDraftCard.active, true)
    assert.equal(s().form.form.prompt, '')
    assert.equal(s().library.savedBlankDraft, null)
  } finally { client.unmount() }
})

await check('同提示词不因精度 / 画幅微调堆多张草稿；提交后不再留在任务卡旁', async () => {
  // 现场还原：已完成一次提交的干净表单 + 同提示词的两份历史草稿（只差精度 / 画幅）+ 另一份不同提示词草稿。
  // 同提示词的副本应在恢复时就折叠掉；提交后也不得再出现。
  const current = { prompt: '同一个提示词', presetId: preset.id, width: 1024, height: 1024, count: 3, seed: '0' }
  const snapshot = {
    workspaceMode: 'new_draft',
    form: current,
    cleanBaseline: formSnapshotOf(current),
    origin: null,
    blankDraft: { form: { ...current, width: 792, height: 1024, seed: '309545862' }, editing: false },
    previousBlankDrafts: [
      { form: { ...current, variantId: 'quality-q8' }, baseline: formSnapshotOf(current) },
      { form: { ...current, width: 792, height: 1024, seed: '309545862' }, baseline: formSnapshotOf({ prompt: '上一段提示词' }) },
      { form: { prompt: '另一份不同的草稿', presetId: preset.id, width: 768, height: 1024 }, baseline: formSnapshotOf({ prompt: '' }) },
    ],
  }
  const sessionStorage = { getItem: () => JSON.stringify(snapshot), setItem: () => {} }
  const { client, latest } = await mountStudioHarness(draftResponses(), { sessionStorage })
  try {
    const s = () => latest.studio
    assert.equal(s().form.blankDraft, null, '同提示词的空草稿已被这次提交取代')
    assert.deepEqual(s().form.previousBlankDrafts.map(entry => entry.form.prompt), ['另一份不同的草稿'])
    assert.equal(await s().actions.generate(), true)
    await client.settle()
    await client.rerenderRaw()
    assert.equal(s().form.blankDraft, null)
    assert.equal(s().library.savedBlankDraft, null)
    assert.deepEqual(s().form.previousBlankDrafts.map(entry => entry.form.prompt), ['另一份不同的草稿'])
  } finally { client.unmount() }
})

await check('仅切换精度后点自己正在跑的任务卡：不产生同提示词的保留草稿', async () => {
  const precisionPreset = {
    ...draftPreset,
    precisionOptions: [{ id: 'full' }, { id: 'quality-q8' }],
  }
  const precisionState = { ...draftState, presets: [precisionPreset] }
  const running = {
    id: 'job-running-precision',
    status: 'running',
    stageCode: 'running',
    createdAt: at(-8),
    presetId: precisionPreset.id,
    params: {
      prompt: '同一个提示词', presetId: precisionPreset.id, variantId: 'full',
      width: 1024, height: 1024, count: 3,
    },
    progress: { done: 1, total: 3 },
  }
  const responses = studioResponses(precisionState, { items: [workA, workB] }, {
    '/api/generate': { id: running.id, status: 'queued' },
    '/api/state': { ...precisionState, jobs: [running] },
  })
  const { client, latest } = await mountStudioHarness(responses)
  try {
    const s = () => latest.studio
    s().form.patchForm({ prompt: running.params.prompt, width: 1024, height: 1024, count: 3, variantId: 'full' })
    await client.rerenderRaw()
    assert.equal(await s().actions.generate(), true)
    await client.rerenderRaw()
    assert.equal(s().library.newDraftJobId, running.id)

    // 只把精度从 full 切到 quality-q8，再点自己的运行卡：保留当前精度，不托管成草稿。
    s().form.patchForm({ variantId: 'quality-q8' })
    await client.rerenderRaw()
    assert.equal(s().form.dirty, false, '精度切换属于执行参数，不标脏')
    assert.equal(s().actions.reviewJob(running), true)
    await client.rerenderRaw()
    assert.equal(s().form.dirty, false)
    assert.equal(s().form.form.variantId, 'quality-q8')
    assert.equal(s().form.blankDraft, null)
    assert.equal(s().library.savedBlankDraft, null)
    assert.equal(s().form.previousBlankDrafts.length, 0)

    // 切去看别的作品时，仅精度差异也不该新起一张同提示词草稿卡。
    s().actions.previewWork(entryA)
    await client.rerenderRaw()
    assert.equal(s().form.blankDraft, null)
    assert.equal(s().library.savedBlankDraft, null)
    assert.equal(s().form.previousBlankDrafts.length, 0)
    assert.equal(s().library.workspaceMode, 'work')
  } finally { client.unmount() }
})

await check('新建画布完成后自动绑定新图；已经写下一轮内容时保留输入', async () => {
  for (const editWhileWaiting of [false, true]) {
    const responses = draftResponses({ '/api/generate': { id: 'job-bind', status: 'queued' } })
    const { client, latest } = await mountStudioHarness(responses)
    try {
      const s = () => latest.studio
      s().form.patchForm({ prompt: '要生成的画面', width: 1024, height: 1024, count: 1 })
      await client.rerenderRaw()
      assert.equal(await s().actions.generate(), true)
      await client.rerenderRaw()
      if (editWhileWaiting) {
        s().form.patchForm({ prompt: '等待时想到的下一张' })
        await client.rerenderRaw()
      }

      const outputImage = { ...image(41), path: 'imagen-output/job-bind/41.png' }
      const done = {
        id: 'job-bind', status: 'done', stageCode: 'done', createdAt: at(-20), finishedAt: at(0),
        presetId: preset.id,
        params: { prompt: '要生成的画面', presetId: preset.id, width: 1024, height: 1024, count: 1 },
        output: { images: [outputImage] },
      }
      responses['/api/state'] = { ...draftState, jobs: [done], lastJob: done }
      responses['/api/history'] = {
        items: [{ ...workA, jobId: done.id, finishedAt: done.finishedAt, prompt: done.params.prompt, images: [outputImage] }, workA, workB],
      }
      await client.advanceTimers(12_000)
      await client.settle()
      await client.rerenderRaw()

      assert.equal(s().library.selected.image.path, outputImage.path, '完成后舞台选中新图')
      if (editWhileWaiting) {
        assert.equal(s().form.form.prompt, '等待时想到的下一张', '不覆盖用户正在写的下一轮内容')
        assert.equal(s().form.origin, null, '不把表单强行绑到新图')
        assert.ok(s().ui.toast.text.includes('已保留'), '明确告知新图已就绪、输入已保留')
      } else {
        assert.equal(s().form.form.prompt, '要生成的画面')
        assert.equal(s().form.origin && s().form.origin.path, outputImage.path, '干净表单自动绑定新图')
        assert.equal(s().form.dirty, false)
      }
    } finally { client.unmount() }
  }
})

await check('保留草稿可以逐份放弃，不影响当前画布', async () => {
  const base = { presetId: preset.id, width: 1024, height: 1024, count: 1 }
  const snapshot = {
    workspaceMode: 'new_draft',
    form: { ...base, prompt: '当前画布' },
    cleanBaseline: formSnapshotOf({ ...base, prompt: '当前画布' }),
    origin: null,
    blankDraft: { form: { ...base, prompt: '保存槽里的草稿' }, editing: false },
    previousBlankDrafts: [
      { form: { ...base, prompt: '历史草稿一' } },
      { form: { ...base, prompt: '历史草稿二' } },
    ],
  }
  const sessionStorage = { getItem: () => JSON.stringify(snapshot), setItem: () => {} }
  const { client, latest } = await mountStudioHarness(draftResponses(), { sessionStorage })
  try {
    const s = () => latest.studio
    assert.equal(s().library.savedBlankDraft.form.prompt, '保存槽里的草稿')
    assert.deepEqual(s().form.previousBlankDrafts.map(entry => entry.form.prompt), ['历史草稿一', '历史草稿二'])
    assert.equal(s().actions.discardSavedDraft(), true)
    await client.rerenderRaw()
    assert.equal(s().library.savedBlankDraft, null)
    assert.equal(s().form.form.prompt, '当前画布', '放弃草稿不碰当前画布')
    assert.equal(s().actions.discardPreviousDraft(0), true)
    await client.rerenderRaw()
    assert.deepEqual(s().form.previousBlankDrafts.map(entry => entry.form.prompt), ['历史草稿二'])
    assert.equal(s().actions.discardPreviousDraft(0), true)
    await client.rerenderRaw()
    assert.deepEqual(s().form.previousBlankDrafts, [])
  } finally { client.unmount() }
})

await check('草稿写入长期存储：应用重启（新 sessionStorage）后仍能接着写', async () => {
  const memoryStorage = () => {
    const map = new Map()
    return {
      getItem: (key) => (map.has(key) ? map.get(key) : null),
      setItem: (key, value) => { map.set(key, String(value)) },
      removeItem: (key) => { map.delete(key) },
      clear: () => { map.clear() },
    }
  }
  const localStorage = memoryStorage()
  const first = await mountStudioHarness(draftResponses(), {
    sessionStorage: memoryStorage(),
    localStorage,
  })
  try {
    first.latest.studio.form.patchForm({ prompt: '跨重启还要继续写的草稿' })
    await first.client.rerenderRaw()
    first.latest.studio.form.parkDraft()
    await first.client.rerenderRaw()
    assert.equal(first.latest.studio.library.savedBlankDraft.form.prompt, '跨重启还要继续写的草稿')
  } finally { first.client.unmount() }

  // 模拟关掉应用：sessionStorage 是全新的，只有 localStorage 留下草稿。
  const second = await mountStudioHarness(draftResponses(), {
    sessionStorage: memoryStorage(),
    localStorage,
  })
  try {
    assert.equal(second.latest.studio.library.workspaceMode, 'new_draft')
    assert.equal(second.latest.studio.library.savedBlankDraft.form.prompt, '跨重启还要继续写的草稿')
    assert.equal(second.latest.studio.form.form.prompt, '跨重启还要继续写的草稿')
  } finally { second.client.unmount() }
})

summary();

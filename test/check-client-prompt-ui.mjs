// L1 提示词智能的渲染测试：用假 React 挂载 Rail 与 PromptSection，
// 断言联想浮层、质检条、一键修复与「忽略」按钮的真实渲染与交互。
//
// 运行：node test/check-client-prompt-ui.mjs

import assert from 'node:assert/strict'

import { createCheckRunner } from './helpers/check.mjs'
import { collectText, createTestClient, nodesByClass } from './helpers/render.mjs'
import { NOW } from './helpers/client-fixtures.mjs'

const { check, summary } = createCheckRunner()

// mountRaw 返回的元素树里子组件仍是「函数类型节点」，props 保留真实回调；
// helpers.render 的 findNodes / nodesByClass 会把函数组件就地展开，正好够用。
const mountExpanded = (client, component, props) => client.mountRaw(component, props)

function baseProps(overrides = {}) {
  return {
    t: (key) => key,
    prompt: '1girl, black_thighhighs',
    promptMaxChars: 2000,
    patchForm: () => {},
    generate: () => {},
    translating: false,
    translate: () => {},
    enhancing: false,
    mergingRefine: false,
    enhance: () => {},
    englishPromptHint: false,
    refineGroups: [],
    refineOriginPrompt: '',
    refineSelectedIds: [],
    refineNotice: null,
    dismissRefineNotice: () => {},
    toggleRefineOption: () => {},
    clearRefineSelection: () => {},
    applyRefineTweaks: () => {},
    restoreRefineOrigin: () => {},
    toggleRefine: () => {},
    ...overrides,
  }
}

await check('渲染：联想浮层显示英文原词 / 中文译名 / 热度与推荐标', async () => {
  const client = await createTestClient({ now: NOW, responses: {}, testBuild: true })
  const tree = await mountExpanded(
    client,
    client.components.PromptSection,
    baseProps({
      tagSuggestOpen: true,
      tagSuggestIndex: 0,
      tagSuggestions: [
        {
          tag: 'black_thighhighs',
          zh: ['黑色过膝袜'],
          cat: 0,
          count: 1200000,
          match: 'zhPrefix',
          score: 1.1,
          affinity: 0.9,
          weak: false,
        },
        {
          tag: 'score_9',
          zh: ['评分 9'],
          cat: 5,
          count: 900,
          match: 'prefix',
          score: 0.5,
          affinity: 0,
          weak: true,
        },
      ],
    }),
  )
  const items = nodesByClass(tree, 'ofs-tag-suggest-item')
  assert.equal(items.length, 2)
  const first = collectText(items[0]).join('')
  assert.ok(first.includes('black_thighhighs'), first)
  assert.ok(first.includes('黑色过膝袜'), first)
  assert.ok(first.includes('1.2M'), first)
  assert.ok(nodesByClass(items[0], 'ofs-tag-suggest-badge').length === 1, '亲和度高应显示推荐标')
  assert.equal(items[0].props['aria-selected'], true)
  assert.ok(items[1].props.className.includes('is-weak'), '弱响应词应标灰')
  assert.equal(nodesByClass(tree, 'ofs-tag-suggest')[0].props.role, 'listbox')
  client.unmount()
})

await check('渲染：联想浮层关闭时不渲染', async () => {
  const client = await createTestClient({ now: NOW, responses: {}, testBuild: true })
  const tree = await mountExpanded(
    client,
    client.components.PromptSection,
    baseProps({
      tagSuggestOpen: false,
      tagSuggestions: [
        { tag: 'solo', zh: [], cat: 0, count: 1, score: 1, affinity: 0, weak: false },
      ],
    }),
  )
  assert.equal(nodesByClass(tree, 'ofs-tag-suggest').length, 0)
  client.unmount()
})

await check('渲染：质检条按级别配色，并支持展开与一键修复', async () => {
  const client = await createTestClient({ now: NOW, responses: {}, testBuild: true })
  const fixes = []
  const tree = await mountExpanded(
    client,
    client.components.PromptSection,
    baseProps({
      lintIssues: [
        {
          id: 'syntax.zh_punctuation',
          level: 'warning',
          message: '检测到中文标点',
          fix: { kind: 'replace', from: '，', to: ', ' },
        },
        {
          id: 'weight.out_of_range',
          level: 'warning',
          message: '权重过高',
          fix: { kind: 'replace', from: '2.4', to: '1.3' },
        },
        { id: 'model.style_mismatch', level: 'info', message: '风格错配' },
      ],
      onLintFix: (issue) => fixes.push(issue.id),
    }),
  )
  const bar = nodesByClass(tree, 'ofs-lint')[0]
  assert.ok(bar.props.className.includes('is-warning'))
  const items = nodesByClass(tree, 'ofs-lint-item')
  assert.equal(items.length, 2, '默认只显示两条')
  const fixButtons = nodesByClass(tree, 'ofs-lint-fix')
  assert.equal(fixButtons.length, 2)
  fixButtons[0].props.onClick()
  assert.deepEqual(fixes, ['syntax.zh_punctuation'])
  assert.equal(nodesByClass(tree, 'ofs-lint-more')[0].props['aria-expanded'], false)
  client.unmount()
})

await check('渲染：忽略一条质检建议会回传其 id', async () => {
  const client = await createTestClient({ now: NOW, responses: {}, testBuild: true })
  const dismissed = []
  const tree = await mountExpanded(
    client,
    client.components.PromptSection,
    baseProps({
      lintIssues: [{ id: 'tag.duplicate', level: 'warning', message: '重复标签' }],
      onLintDismiss: (id) => dismissed.push(id),
    }),
  )
  nodesByClass(tree, 'ofs-lint-dismiss')[0].props.onClick()
  assert.deepEqual(dismissed, ['tag.duplicate'])
  client.unmount()
})

await check('渲染：无质检问题时整条不占高度', async () => {
  const client = await createTestClient({ now: NOW, responses: {}, testBuild: true })
  const tree = await mountExpanded(
    client,
    client.components.PromptSection,
    baseProps({ lintIssues: [] }),
  )
  assert.equal(nodesByClass(tree, 'ofs-lint').length, 0)
  client.unmount()
})

await check('交互：点击候选把标准标签写回表单并补逗号', async () => {
  const client = await createTestClient({ now: NOW, responses: {}, testBuild: true })
  const patches = []
  const tree = await mountExpanded(
    client,
    client.components.PromptSection,
    baseProps({
      prompt: '1girl, black_thighhighs, seraf',
      patchForm: (patch) => patches.push(patch),
      tagSuggestOpen: true,
      tagSuggestIndex: 0,
      tagSuggestions: [
        {
          tag: 'serafuku',
          zh: ['水手服'],
          cat: 0,
          count: 315787,
          match: 'prefix',
          score: 1,
          affinity: 0,
          weak: false,
        },
      ],
    }),
  )
  nodesByClass(tree, 'ofs-tag-suggest-item')[0].props.onMouseDown({ preventDefault() {} })
  assert.equal(patches.length, 1)
  assert.equal(patches[0].prompt, '1girl, black_thighhighs, serafuku, ')
  client.unmount()
})

await check('交互：Tab 选中当前候选而不是插入空白', async () => {
  const client = await createTestClient({ now: NOW, responses: {}, testBuild: true })
  const patches = []
  const tree = await mountExpanded(
    client,
    client.components.PromptSection,
    baseProps({
      prompt: '',
      patchForm: (patch) => patches.push(patch),
      tagSuggestOpen: true,
      tagSuggestIndex: 0,
      tagSuggestions: [
        {
          tag: 'solo',
          zh: ['单人'],
          cat: 0,
          count: 5000954,
          match: 'exact',
          score: 1,
          affinity: 0,
          weak: false,
        },
      ],
    }),
  )
  const textarea = nodesByClass(tree, 'ofs-composer-input')[0]
  const preventDefault = () => {}
  textarea.props.onKeyDown({ key: 'Tab', isComposing: false, preventDefault })
  assert.equal(patches.length, 1, JSON.stringify(patches))
  assert.equal(patches[0].prompt, 'solo, ')
  client.unmount()
})

await check('交互：Esc 收起联想，方向键移动选中项', async () => {
  const client = await createTestClient({ now: NOW, responses: {}, testBuild: true })
  const closed = []
  const moved = []
  const tree = await mountExpanded(
    client,
    client.components.PromptSection,
    baseProps({
      tagSuggestOpen: true,
      tagSuggestIndex: 0,
      tagSuggestions: [
        { tag: 'a', zh: [], cat: 0, count: 1, match: 'exact', score: 1, affinity: 0, weak: false },
        { tag: 'b', zh: [], cat: 0, count: 1, match: 'exact', score: 1, affinity: 0, weak: false },
      ],
      onTagSuggestClose: () => closed.push(true),
      onTagSuggestMove: (delta) => moved.push(delta),
    }),
  )
  const textarea = nodesByClass(tree, 'ofs-composer-input')[0]
  const preventDefault = () => {}
  textarea.props.onKeyDown({ key: 'ArrowDown', preventDefault })
  textarea.props.onKeyDown({ key: 'Escape', preventDefault })
  assert.deepEqual(moved, [1])
  assert.deepEqual(closed, [true])
  client.unmount()
})

await check('渲染：SDXL 预算胶囊显示当前 token 与块数，超限转暖色', async () => {
  const client = await createTestClient({ now: NOW, responses: {}, testBuild: true })
  const tree = await mountExpanded(client, client.components.PromptSection, baseProps({
    clipBudget: {
      count: 162,
      content: 160,
      chunks: 3,
      chunkSize: 75,
      inChunk: 10,
      firstChunkFull: true,
      overflow: true,
      tone: 'warn',
    },
  }))
  const budget = nodesByClass(tree, 'ofs-clip-budget')[0]
  assert.ok(budget.props.className.includes('is-warn'))
  const text = collectText(budget).join('')
  assert.ok(text.includes('160'), text)
  assert.ok(text.includes('75'), text)
  client.unmount()
})

await check('渲染：非 SDXL 模型不显示预算胶囊', async () => {
  const client = await createTestClient({ now: NOW, responses: {}, testBuild: true })
  const tree = await mountExpanded(client, client.components.PromptSection, baseProps({ clipBudget: null }))
  assert.equal(nodesByClass(tree, 'ofs-clip-budget').length, 0)
  client.unmount()
})

await check('渲染：输入框带 listbox ARIA 与候选 id 关联', async () => {
  const client = await createTestClient({ now: NOW, responses: {}, testBuild: true })
  const tree = await mountExpanded(
    client,
    client.components.PromptSection,
    baseProps({
      tagSuggestOpen: true,
      tagSuggestIndex: 1,
      tagSuggestions: [
        { tag: 'a', zh: [], cat: 0, count: 1, match: 'exact', score: 1, affinity: 0, weak: false },
        { tag: 'b', zh: [], cat: 0, count: 1, match: 'exact', score: 1, affinity: 0, weak: false },
      ],
    }),
  )
  const textarea = nodesByClass(tree, 'ofs-composer-input')[0]
  assert.equal(textarea.props['aria-autocomplete'], 'list')
  assert.equal(textarea.props['aria-activedescendant'], 'ofs-tag-suggest-1')
  const items = nodesByClass(tree, 'ofs-tag-suggest-item')
  assert.deepEqual(
    items.map((item) => item.props.id),
    ['ofs-tag-suggest-0', 'ofs-tag-suggest-1'],
  )
  client.unmount()
})

summary()

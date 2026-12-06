/**
 * Vast.ai 设置区渲染与提交回归（M3.7）。
 *
 * 覆盖：偏好 / 使用方式 / 预算默认值、Key 留空保持不变 / 显式清除、
 * 只读实时试算（Top-K + 空池反推预算）、保存时只提交真正变化的字段，
 * 以及表单不出现 Kaggle 专属项。
 *
 * 运行：node test/check-client-vast.mjs
 */

import assert from 'node:assert/strict'

import { buildVastPatch, normalizeAppSettingsView, vastFormOf } from '../web/logic/appSettings.js'
import { createCheckRunner } from './helpers/check.mjs'
import {
  appSettingsView,
  mountSettingsDrawer,
  mountTopBarExpanded,
  settingsView,
} from './helpers/client-fixtures.mjs'
import { collectText, findNodes, nodesByClass } from './helpers/render.mjs'

const { check, summary } = createCheckRunner()
const vastAppView = {
  ...appSettingsView,
  vast: {
    preference: 'balanced',
    sessionMode: 'standard',
    maxHourlyBudget: 0.55,
    minReliability: 0.97,
    hasApiKey: true,
  },
}
const textOf = (tree) => collectText(tree).join(' | ')
const buttonWithText = (tree, label) =>
  findNodes(
    tree,
    (node) =>
      node.type === 'button' &&
      node.props &&
      typeof node.props.onClick === 'function' &&
      collectText([node]).join('').includes(label),
  )[0] || null
const saveButton = (tree) =>
  findNodes(
    tree,
    (node) =>
      node.props &&
      typeof node.props.onClick === 'function' &&
      String(node.props.className || '').includes('is-primary') &&
      collectText([node]).join('').includes('保存设置'),
  )[0] || null

await check('纯逻辑：缺省 vast 视图回落默认档，补丁只提交变化字段', () => {
  const { vast: _saved, ...withoutVast } = appSettingsView
  const normalized = normalizeAppSettingsView(withoutVast)
  assert.deepEqual(normalized.vast, {
    preference: 'balanced',
    sessionMode: 'standard',
    maxHourlyBudget: 0.55,
    minReliability: 0.97,
    hasApiKey: false,
  })
  const form = vastFormOf(vastAppView)
  assert.equal(form.apiKey, '')
  assert.deepEqual(buildVastPatch(form, vastAppView), {})

  const changed = {
    ...form,
    preference: 'fast',
    sessionMode: 'heavy',
    maxHourlyBudget: 0.6,
    apiKey: 'new-secret',
  }
  assert.deepEqual(buildVastPatch(changed, vastAppView), {
    vast: { preference: 'fast', sessionMode: 'heavy', maxHourlyBudget: 0.6, apiKey: 'new-secret' },
  })
  assert.deepEqual(buildVastPatch({ ...form, apiKey: 'ignored', clearApiKey: true }, vastAppView), {
    vast: { clearApiKey: true },
  })
})

await check('渲染：Vast 区显示偏好 / 使用方式 / 预算与计费说明，不出现 Kaggle 专属项', async () => {
  const mounted = await mountSettingsDrawer(
    { defaultTab: 'compute' },
    { view: { ...settingsView, provider: 'vast' }, appView: vastAppView },
  )
  try {
    const tree = await mounted.client.rerenderRaw()
    const text = textOf(tree)
    assert.ok(text.includes('Vast.ai'), `应出现 Vast.ai 来源，实际：${text}`)
    assert.ok(text.includes('选机偏好'), '应出现选机偏好')
    assert.ok(text.includes('省钱优先') && text.includes('均衡') && text.includes('速度优先'))
    assert.ok(text.includes('预计使用方式'), '应出现使用方式')
    assert.ok(text.includes('短测几张') && text.includes('常规创作') && text.includes('重度连跑'))
    assert.ok(text.includes('小时预算上限'), '应出现预算上限')
    assert.ok(text.includes('实时试算'), '应出现实时试算按钮')
    assert.ok(text.includes('API Key 已保存'), '已保存 Key 只显示状态')
    assert.ok(text.includes('计费与销毁提醒'), '计费说明应直接可见')
    assert.ok(text.includes('关闭窗口不等于停止计费'), '避免误把关闭窗口当作释放算力')
    assert.ok(text.includes('下载流量费'), '应说明流量费护栏')
    assert.ok(
      findNodes(
        tree,
        (node) =>
          node.type === 'a' && node.props?.href === 'https://docs.vast.ai/guides/reference/billing',
      ).length,
    )
    assert.ok(!text.includes('空闲自动关机'), 'Vast 不应显示空闲关机')
    assert.ok(!text.includes('HF Token'), 'Vast 不应显示 Kaggle/Colab 的 HF Token')
    assert.equal(nodesByClass(tree, 'ofs-vast').length, 1)
  } finally {
    mounted.client.unmount()
  }
})

await check('交互：实时试算返回 Top-K，修改偏好后保存提交 vast 补丁', async () => {
  const mounted = await mountSettingsDrawer(
    { defaultTab: 'compute' },
    { view: { ...settingsView, provider: 'vast' }, appView: vastAppView },
  )
  try {
    let tree = await mounted.client.rerenderRaw()
    const previewButton = buttonWithText(tree, '实时试算')
    assert.ok(previewButton, '应有实时试算按钮')
    previewButton.props.onClick()
    await mounted.client.settle()
    tree = await mounted.client.rerenderRaw()
    const previewCall = mounted.calls.find(
      (item) => item.path === '/api/vast/preview' && item.method === 'POST',
    )
    assert.ok(previewCall, '应调用 Vast 预览路由')
    assert.equal(previewCall.body.preference, 'balanced')
    assert.equal(previewCall.body.maxHourlyBudget, 0.55)
    assert.ok(textOf(tree).includes('RTX 4090'), '试算应展示候选主机')
    assert.ok(textOf(tree).includes('扫描'), '试算应展示库存漏斗')
    assert.equal(nodesByClass(tree, 'ofs-vast-funnel').length, 1, '应有漏斗可视化')
    assert.ok(nodesByClass(tree, 'ofs-vast-segbar').length >= 3, '权重构成 + 每台分数来源')
    assert.equal(nodesByClass(tree, 'ofs-vast-costbar').length, 2, '每台候选应有算力/下载成本条')

    const fastRadio = findNodes(
      tree,
      (node) =>
        node.props &&
        node.props.type === 'radio' &&
        node.props.name === 'ofs-vast-preference' &&
        node.props.value === 'fast',
    )[0]
    assert.ok(fastRadio, '应有速度优先档')
    fastRadio.props.onChange()
    await mounted.client.settle()
    tree = await mounted.client.rerenderRaw()
    const save = saveButton(tree)
    assert.ok(save, '底部应有保存按钮')
    save.props.onClick()
    await mounted.client.settle()
    const saveCall = mounted.calls
      .filter((item) => item.path === '/api/app-settings' && item.method === 'POST')
      .at(-1)
    assert.ok(saveCall, '应提交应用设置')
    assert.deepEqual(saveCall.body, { vast: { preference: 'fast' } })
  } finally {
    mounted.client.unmount()
  }
})

await check('交互：空池试算显示反推预算，并可直接一键抬价', async () => {
  const mounted = await mountSettingsDrawer(
    { defaultTab: 'compute' },
    {
      view: { ...settingsView, provider: 'vast' },
      appView: vastAppView,
      vastPreview: {
        ok: false,
        candidates: [],
        hint: { reason: 'budget_too_low', suggestedMaxHourlyBudget: 0.65, wouldMatchCount: 3 },
        error: null,
      },
    },
  )
  try {
    let tree = await mounted.client.rerenderRaw()
    buttonWithText(tree, '实时试算').props.onClick()
    await mounted.client.settle()
    tree = await mounted.client.rerenderRaw()
    const text = textOf(tree)
    assert.ok(text.includes('放宽到约 $0.65/h'), `应给出反推预算，实际：${text}`)
    assert.ok(text.includes('可命中 3 台'), '应给出可命中台数')
    const applyBudget = buttonWithText(tree, '把上限调到 $0.65/h')
    assert.ok(applyBudget, '应把反推预算变成可点的操作')
    applyBudget.props.onClick()
    await mounted.client.settle()
    tree = await mounted.client.rerenderRaw()
    const budgetValue = findNodes(
      tree,
      (node) =>
        node.props && node.props.type === 'range' && node.props['aria-label'] === '小时预算上限',
    )[0]
    assert.ok(budgetValue, '应有预算滑块')
    assert.equal(Number(budgetValue.props.value), 0.65, '点击后应把上限写成反推预算')
  } finally {
    mounted.client.unmount()
  }
})

await check('算力弹层：Vast 显示预算与凭据，不串出 Kaggle 周配额', async () => {
  const session = {
    state: 'ready',
    provider: 'vast',
    device: 'RTX 4090',
    idleTimeoutSec: null,
    error: null,
  }
  const mounted = await mountTopBarExpanded(session, {
    provider: 'vast',
    sessionState: 'ready',
    vast: {
      preference: 'balanced',
      sessionMode: 'standard',
      maxHourlyBudget: 0.55,
      minReliability: 0.97,
      hasApiKey: true,
    },
    configuredProviders: ['vast'],
    quota: { usedHours: 3, totalHours: 30 },
  })
  try {
    const text = textOf(mounted.tree)
    assert.ok(text.includes('Vast.ai'), `应显示 Vast.ai，实际：${text}`)
    assert.ok(text.includes('小时预算') && text.includes('$0.55/h'), '应显示预算上限')
    assert.ok(
      text.includes('模型下载与空闲也计费') || text.includes('按小时/秒计费'),
      '应就地提醒持续计费',
    )
    assert.ok(!text.includes('每周额度'), 'Vast 不应显示 Kaggle 周配额')
    assert.ok(!text.includes('检查环境'), 'Vast 不应显示 Kaggle 环境探测')
  } finally {
    mounted.client.unmount()
  }
})

summary()

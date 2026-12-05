/**
 * 设置 →「性能与统计」看板渲染回归。
 *
 * 覆盖：页签入口与位置、紧凑看板 KPI / 阶段条 / 趋势 / 排行、空态、接口失败提示、
 * 宽屏弹层（矩阵 / 失败分布 / 明细筛选 / 导出 / 清空二次确认）。
 */

import assert from 'node:assert/strict'

import { mountSettingsDrawer, tracesSummaryView } from './helpers/client-fixtures.mjs'
import { createCheckRunner } from './helpers/check.mjs'
import { collectText, findNodes } from './helpers/render.mjs'

const { check, summary } = createCheckRunner()

const textOf = (tree) => collectText(tree).join('')

const searchOf = (call) => {
  try {
    return new URL(call.url).search
  } catch {
    return ''
  }
}

const tabButton = (tree, id) => findNodes(
  tree,
  (node) => node.type === 'button' && node.props && node.props['data-settings-tab'] === id,
)[0]

const buttonByText = (tree, text) => findNodes(
  tree,
  (node) => node.type === 'button' && collectText(node).join('').trim() === text,
)[0]

try {
  await check('设置抽屉含「性能与统计」页签，位于算力之后、本机模型之前', async () => {
    const mounted = await mountSettingsDrawer()
    try {
      const tree = await mounted.client.rerenderRaw()
      const order = findNodes(tree, (node) => node.props && node.props['data-settings-tab'])
        .map((node) => node.props['data-settings-tab'])
      assert.deepEqual(order, ['assistant', 'compute', 'stats', 'local-models', 'appearance', 'update'])
    } finally {
      mounted.client.unmount()
    }
  })

  await check('紧凑看板渲染 KPI / 分段耗时 / 趋势 / 排行，并发出带 range 的汇总请求', async () => {
    const mounted = await mountSettingsDrawer({ defaultTab: 'stats' }, { tracesSummary: tracesSummaryView })
    try {
      await mounted.client.settle(4)
      const tree = await mounted.client.rerenderRaw()
      const text = textOf(tree)
      for (const needle of [
        '性能与统计', '生成总次数', '95.2%', '后端平均唤醒', '端到端生图耗时',
        '耗时构成', '排队', '加载', '推理', '近期生成量与中位耗时', '常用组合排行',
        'Z-Image Turbo', 'SDXL Lightning', 'Salad', 'Kaggle', '失败诊断',
      ]) {
        assert.ok(text.includes(needle), `紧凑看板缺少文案：${needle}\n实际：${text}`)
      }
      assert.ok(findNodes(tree, (node) => node.type === 'svg').length >= 1, '应至少渲染一张 SVG 图')
      assert.ok(findNodes(tree, (node) => node.type === 'table').length >= 1, '排行应渲染表格')
      const request = mounted.calls.find((item) => item.path === '/api/traces/summary')
      assert.ok(request, '切到性能页签应请求 /api/traces/summary')
      assert.ok(searchOf(request).includes('range=30d'), `默认范围应为 30d：${request.url}`)
    } finally {
      mounted.client.unmount()
    }
  })

  await check('空账本展示引导空态而非全 0 图表', async () => {
    const empty = {
      ...tracesSummaryView,
      kpis: { ...tracesSummaryView.kpis, runs: 0, ok: 0, failed: 0, sessions: 0 },
      phaseBreakdown: [], dailyTrend: [], byProvider: [], byModel: [], errorDistribution: [],
      totalRecords: 0, fileSizeBytes: 0,
    }
    const mounted = await mountSettingsDrawer({ defaultTab: 'stats' }, { tracesSummary: empty })
    try {
      await mounted.client.settle(4)
      const tree = await mounted.client.rerenderRaw()
      const text = textOf(tree)
      assert.ok(text.includes('还没有性能记录'), `空态文案缺失：${text}`)
      assert.equal(findNodes(tree, (node) => node.type === 'table').length, 0, '空态不应渲染排行表格')
    } finally {
      mounted.client.unmount()
    }
  })

  await check('汇总接口失败给出重试入口', async () => {
    const mounted = await mountSettingsDrawer({ defaultTab: 'stats' }, { failTracesSummary: true })
    try {
      await mounted.client.settle(4)
      const tree = await mounted.client.rerenderRaw()
      const text = textOf(tree)
      assert.ok(text.includes('读取本机统计失败'), `失败提示缺失：${text}`)
      assert.ok(buttonByText(tree, '重试'), '失败态应提供重试按钮')
    } finally {
      mounted.client.unmount()
    }
  })

  await check('切换时间范围会携带新 range 重新请求', async () => {
    const mounted = await mountSettingsDrawer({ defaultTab: 'stats' }, { tracesSummary: tracesSummaryView })
    try {
      await mounted.client.settle(4)
      let tree = await mounted.client.rerenderRaw()
      const sevenDays = buttonByText(tree, '7 天')
      assert.ok(sevenDays, '应存在 7 天胶囊')
      sevenDays.props.onClick({ preventDefault() {}, stopPropagation() {} })
      await mounted.client.settle(4)
      tree = await mounted.client.rerenderRaw()
      const ranges = mounted.calls
        .filter((item) => item.path === '/api/traces/summary')
        .map((item) => searchOf(item))
      assert.ok(ranges.some((search) => search.includes('range=7d')), `应请求 7d：${ranges.join(',')}`)
    } finally {
      mounted.client.unmount()
    }
  })

  await check('展开宽屏视图渲染矩阵 / 失败分布 / 明细，并可按表头改排序', async () => {
    const mounted = await mountSettingsDrawer({ defaultTab: 'stats' }, { tracesSummary: tracesSummaryView })
    try {
      await mounted.client.settle(4)
      let tree = await mounted.client.rerenderRaw()
      const open = buttonByText(tree, '展开宽屏视图')
      assert.ok(open, '应有「展开宽屏视图」按钮')
      open.props.onClick({ currentTarget: { focus() {} } })
      await mounted.client.settle(4)
      tree = await mounted.client.rerenderRaw()
      const text = textOf(tree)
      for (const needle of [
        '宽屏视图', 'Provider × 模型对比矩阵', '失败诊断分布', '最近运行明细',
        '显存不足', '导出 JSON', '导出 CSV', '清空本地统计',
      ]) {
        assert.ok(text.includes(needle), `宽屏视图缺少文案：${needle}\n实际：${text}`)
      }
      const dialog = findNodes(tree, (node) => node.props && node.props.role === 'dialog')
      assert.ok(dialog.length >= 1, '宽屏视图应以 role="dialog" 渲染')
      const runsRequest = mounted.calls.find((item) => item.path === '/api/traces/runs')
      assert.ok(runsRequest, '打开宽屏视图应请求明细')
      const sortableHeader = findNodes(tree, (node) => node.type === 'th' && String(node.props?.className ?? '').includes('ofs-stats-sortable'))[0]
      assert.ok(sortableHeader, '矩阵表头应可排序')
      const sortButton = findNodes(sortableHeader, (node) => node.type === 'button')[0]
      assert.ok(sortButton, '排序表头内应是真按钮（键盘可达）')
      sortButton.props.onClick({ preventDefault() {}, stopPropagation() {} })
      await mounted.client.settle(2)
      tree = await mounted.client.rerenderRaw()
      assert.ok(textOf(tree).includes('Provider × 模型对比矩阵'))
    } finally {
      mounted.client.unmount()
    }
  })

  await check('清空本地统计需二次确认，确认后调用 DELETE /api/traces', async () => {
    const mounted = await mountSettingsDrawer({ defaultTab: 'stats' }, { tracesSummary: tracesSummaryView })
    try {
      await mounted.client.settle(4)
      let tree = await mounted.client.rerenderRaw()
      buttonByText(tree, '展开宽屏视图').props.onClick({ currentTarget: { focus() {} } })
      await mounted.client.settle(4)
      tree = await mounted.client.rerenderRaw()
      const clear = buttonByText(tree, '清空本地统计')
      assert.ok(clear, '应有清空按钮')
      clear.props.onClick({ preventDefault() {}, stopPropagation() {} })
      await mounted.client.settle(2)
      tree = await mounted.client.rerenderRaw()
      assert.ok(textOf(tree).includes('确认清空本机全部性能记录'), '应先出现二次确认')
      assert.equal(mounted.calls.some((item) => item.method === 'DELETE'), false, '确认前不得调用清空接口')
      const confirm = buttonByText(tree, '确认清空')
      assert.ok(confirm, '应有确认按钮')
      confirm.props.onClick({ preventDefault() {}, stopPropagation() {} })
      await mounted.client.settle(4)
      const del = mounted.calls.find((item) => item.method === 'DELETE')
      assert.ok(del, '确认后应 DELETE /api/traces')
      assert.equal(del.path, '/api/traces')
    } finally {
      mounted.client.unmount()
    }
  })
} finally {
  // nothing to clean beyond unmount in each check
}

summary()

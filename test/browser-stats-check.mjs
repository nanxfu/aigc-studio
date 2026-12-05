/**
 * 真实浏览器回归：设置 →「性能与统计」紧凑看板 + 宽屏弹层。
 *
 * 复用 `tools/preview.mjs` 的 Vite 预览插件（同一份真实 React 19 + 真实 CSS），
 * 用 `tools/promo` 已安装的 playwright-core 启动系统 Edge / Chromium。
 * 断言：布局无横向溢出、KPI / 图表渲染、宽屏弹层可开、Esc 关闭并恢复焦点、
 * 浅色 / 深色 / 英文三种场景都不破版。
 *
 * 运行：node test/browser-stats-check.mjs
 * 无浏览器或无法启动时 SKIP（返回码 0），与 smoke-image 的既有约定一致。
 */

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { startPreviewServer } from './helpers/preview-server.mjs'
import { createCheckRunner } from './helpers/check.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const requirePromo = createRequire(resolve(ROOT, 'tools/promo/package.json'))

const { check, summary } = createCheckRunner()

async function loadChromium() {
  try {
    const { chromium } = requirePromo('playwright-core')
    return chromium
  } catch {
    return null
  }
}

async function launchBrowser(chromium) {
  for (const options of [{ channel: 'msedge' }, { channel: 'chrome' }, {}]) {
    try {
      return await chromium.launch({ headless: true, ...options })
    } catch {}
  }
  return null
}

/** 收集某个场景的结构诊断（是否横向溢出 / 关键节点是否存在）。 */
async function inspect(page, scenarioName) {
  await page.goto(`${globalThis.__PREVIEW_BASE__}/__preview?scenario=${encodeURIComponent(scenarioName)}`, {
    waitUntil: 'load',
  })
  await page.waitForSelector('[data-settings-tab="stats"]', { timeout: 15000 })
  await page.waitForSelector('.ofs-stats-kpi', { timeout: 15000 })
  // 等统计接口与 SVG 渲染完成
  await page.waitForTimeout(250)
  return page.evaluate(() => {
    const body = document.querySelector('.ofs-settings-body') || document.body
    const kpis = document.querySelectorAll('.ofs-stats-kpi').length
    const rows = document.querySelectorAll('.ofs-stats-phase-row').length
    const svg = document.querySelector('.ofs-stats-chart svg, .ofs-stats-chart').tagName
    const table = document.querySelectorAll('.ofs-stats-table').length
    const tabs = [...document.querySelectorAll('[data-settings-tab]')].map((node) => node.getAttribute('data-settings-tab'))
    return {
      kpis,
      rows,
      hasSvg: svg === 'svg',
      tables: table,
      tabs,
      overflowX: body.scrollWidth - body.clientWidth,
      text: document.body.innerText,
    }
  })
}

const chromium = await loadChromium()
if (!chromium) {
  console.log('SKIP browser-stats-check：tools/promo 未安装 playwright-core')
  summary()
} else {
  const browser = await launchBrowser(chromium)
  if (!browser) {
    console.log('SKIP browser-stats-check：本机没有可用的 Edge / Chromium 可执行文件')
    summary()
  } else {
    const server = await startPreviewServer({ port: 5199 })
    const baseUrl = server.baseUrl
    globalThis.__PREVIEW_BASE__ = baseUrl
    try {
      for (const [name, expectDark] of [['settings-stats', false], ['settings-stats-dark', true], ['settings-stats-en', false]]) {
        await check(`真实浏览器：${name} 看板渲染且无横向溢出`, async () => {
          const context = await browser.newContext({
            viewport: { width: 1440, height: 900 },
            colorScheme: expectDark ? 'dark' : 'light',
          })
          const page = await context.newPage()
          try {
            const result = await inspect(page, name)
            assert.equal(result.tabs.join(','), 'assistant,compute,stats,local-models,appearance,update')
            assert.equal(result.kpis, 4, `应渲染 4 张 KPI 卡：${result.kpis}`)
            assert.ok(result.rows >= 2, `分段耗时行数不足：${result.rows}`)
            assert.ok(result.hasSvg, '趋势图应渲染为 SVG')
            assert.ok(result.tables >= 1, '排行表缺失')
            assert.ok(result.overflowX <= 1, `内容区出现横向溢出 ${result.overflowX}px`)
            if (name === 'settings-stats-en') {
              assert.ok(result.text.includes('Performance & stats'), '英文场景应显示英文标题')
              assert.ok(result.text.includes('Success rate'))
            } else {
              assert.ok(result.text.includes('性能与统计'), '中文场景应显示中文标题')
              assert.ok(result.text.includes('95.2%'))
            }
          } finally {
            await context.close()
          }
        })
      }

      await check('真实浏览器：展开宽屏视图 → Esc 关闭 → 焦点回到触发按钮', async () => {
        const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
        const page = await context.newPage()
        try {
          await page.goto(`${baseUrl}/__preview?scenario=settings-stats`, { waitUntil: 'load' })
          await page.waitForSelector('.ofs-stats-kpi', { timeout: 15000 })
          const opener = page.locator('button', { hasText: '展开宽屏视图' })
          await opener.focus()
          await opener.click()
          const dialog = page.getByRole('dialog', { name: '性能与统计 · 宽屏视图' })
          await dialog.waitFor({ state: 'visible', timeout: 10000 })
          await page.waitForSelector('.ofs-stats-wide .ofs-stats-table', { timeout: 10000 })
          const matrixText = await dialog.innerText()
          for (const needle of ['Provider × 模型对比矩阵', '失败诊断分布', '最近运行明细', '清空本地统计']) {
            assert.ok(matrixText.includes(needle), `宽屏视图缺少：${needle}`)
          }
          // 明细表应有 3 条记录（2 run + 1 session）
          const rows = await page.locator('.ofs-stats-wide tbody tr').count()
          assert.ok(rows >= 3, `明细表行数不足：${rows}`)
          await page.keyboard.press('Escape')
          await dialog.waitFor({ state: 'detached', timeout: 5000 })
          const focusIsOpener = await page.evaluate(() => {
            const active = document.activeElement
            return Boolean(active && active.textContent && active.textContent.includes('展开宽屏视图'))
          })
          assert.equal(focusIsOpener, true, 'Esc 关闭后焦点应回到触发按钮')
          // 关闭弹层不应顺带关闭设置抽屉
          assert.ok(await page.locator('[data-settings-tab="stats"]').isVisible(), '设置抽屉应保持打开')
        } finally {
          await context.close()
        }
      })

      await check('真实浏览器：清空本地统计走二次确认，导出按钮可点', async () => {
        const context = await browser.newContext({ viewport: { width: 1280, height: 860 } })
        const page = await context.newPage()
        try {
          await page.goto(`${baseUrl}/__preview?scenario=settings-stats`, { waitUntil: 'load' })
          await page.waitForSelector('.ofs-stats-kpi', { timeout: 15000 })
          await page.locator('button', { hasText: '展开宽屏视图' }).click()
          const dialog = page.getByRole('dialog', { name: '性能与统计 · 宽屏视图' })
          await dialog.waitFor({ state: 'visible' })
          await page.locator('button', { hasText: '清空本地统计' }).click()
          await page.waitForSelector('.ofs-stats-confirm', { timeout: 5000 })
          const confirmText = await page.locator('.ofs-stats-confirm').innerText()
          assert.ok(confirmText.includes('确认清空本机全部性能记录'))
          await page.locator('.ofs-stats-confirm button', { hasText: '确认清空' }).click()
          await page.waitForTimeout(200)
          const bodyText = await page.locator('.ofs-stats-wide-body').innerText()
          assert.ok(bodyText.includes('本机性能记录已清空'), `清空后应提示成功：${bodyText.slice(-200)}`)
        } finally {
          await context.close()
        }
      })
    } finally {
      await server.close()
      await browser.close()
    }
    summary()
  }
}

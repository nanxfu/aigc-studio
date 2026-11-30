/** Installed Chromium, real 1s worker CPU loads, input events, source switch and cancel. */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const out = path.join(root, '.tmp/relight-strength-matched-2026-11-29')
await mkdir(out, { recursive: true })
const fixtureFile = 'tools/relight/preview-load-fixture.html'
const fixtureSource = await readFile(path.join(root, fixtureFile), 'utf8')
for (const selector of ['light-position', 'position-value', 'rendered-position', 'switch-source', 'cancel-preview']) assert.ok(fixtureSource.includes(`id="${selector}"`))
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  const relative = url.pathname === '/' ? fixtureFile : decodeURIComponent(url.pathname).replace(/^\/root\//, '')
  const file = path.resolve(root, relative)
  if (!file.startsWith(root + path.sep) || !existsSync(file)) { res.writeHead(404); res.end(); return }
  res.setHeader('Content-Type', path.extname(file) === '.html' ? 'text/html' : 'text/javascript')
  createReadStream(file).pipe(res)
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const { chromium } = createRequire(path.join(root, 'tools/promo/package.json'))('playwright-core')
const report = { scope: 'Real Chromium with a CPU worker busy for 1s. These are scheduling/UI responsiveness measurements, not a relighting model benchmark or GPU inference result.', scenarios: [], errors: [] }
let browser
try {
  const executablePath = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync)
  browser = await chromium.launch({ executablePath, headless: true })
  report.browser = browser.version()
  const page = await browser.newPage()
  page.on('pageerror', error => report.errors.push(error.message))
  const open = async () => { await page.goto(`http://127.0.0.1:${server.address().port}/`); await page.waitForFunction(() => window.loadProbe?.ready) }
  const snapshot = () => page.evaluate(() => {
    const p = window.loadProbe, sorted = p.rafGaps.slice(3).sort((a, b) => a - b)
    return { ...p, rafGaps: undefined, rafP95Ms: sorted[Math.floor((sorted.length - 1) * .95)], rafMaxMs: Math.max(...sorted), displayedControl: document.querySelector('#position-value').textContent, displayedResult: document.querySelector('#rendered-position').textContent }
  })
  await open()
  // A 1s stream of input events occurs while an actual worker saturates a CPU core.
  await page.evaluate(async () => {
    const slider = document.querySelector('#light-position')
    for (let i = 0; i < 50; i++) { slider.value = String(i); slider.dispatchEvent(new Event('input', { bubbles: true })); await new Promise(resolve => setTimeout(resolve, 20)) }
    slider.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
  })
  assert.equal(await page.locator('#position-value').textContent(), '49', 'Control must update before the worker result')
  await page.waitForFunction(() => window.loadProbe.published.some(row => row.value === 49))
  let data = await snapshot()
  assert.equal(data.maxActive, 1)
  assert.equal(data.events.length, 50)
  assert.ok(data.started.length <= 3)
  assert.equal(data.published.length, 1)
  assert.equal(data.published[0].value, 49)
  assert.ok(data.published[0].workMs >= 1000)
  assert.ok(data.rafP95Ms < 50, 'Worker load must leave a responsive browser main thread in this fixture')
  const finalInputToVisibleMs = data.published[0].at - data.events.at(-1).at
  report.scenarios.push({ name: 'rapid inputs with real worker load', ...data, finalInputToVisibleMs })
  await open()
  await page.locator('#light-position').evaluate(el => { el.value = '20'; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true })) })
  await page.waitForFunction(() => window.loadProbe.started.length === 1)
  await page.locator('#switch-source').click()
  await page.waitForFunction(() => window.loadProbe.published.length === 1)
  data = await snapshot()
  assert.equal(data.published[0].context, 'source-b')
  assert.equal(data.maxActive, 1)
  report.scenarios.push({ name: 'source switch during real work', ...data })
  await open()
  await page.locator('#light-position').evaluate(el => { el.value = '70'; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true })) })
  await page.waitForFunction(() => window.loadProbe.started.length === 1)
  await page.locator('#cancel-preview').click()
  await page.waitForFunction(() => window.loadProbe.completed.length === 1)
  data = await snapshot()
  assert.equal(data.published.length, 0)
  assert.deepEqual(data.errors, [])
  report.scenarios.push({ name: 'cancel prevents stale publication', ...data })
  assert.deepEqual(report.errors, [])
  console.log(JSON.stringify(report.scenarios.map(s => ({ name: s.name, starts: s.started.length, published: s.published.length, rafP95Ms: s.rafP95Ms, finalInputToVisibleMs: s.finalInputToVisibleMs }))))
} catch (error) { report.errors.push(String(error.stack || error)); process.exitCode = 1 }
finally { await writeFile(path.join(out, 'browser-load-report.json'), JSON.stringify(report, null, 2)); await browser?.close(); await new Promise(resolve => server.close(resolve)) }

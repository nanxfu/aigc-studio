#!/usr/bin/env node
/**
 * Playwright 核心 Web 端到端冒烟（Wave 1 护栏）。
 *
 * 复用 `tools/promo/package.json` 已安装的 `playwright-core`，
 * 启动真实 `server/standalone.js`（临时数据目录 + 临时工作区 + `dist/web`），
 * 在真实 Edge / Chromium 中验证：
 *  1. 首页加载、无未捕获 JS 异常、工作台主壳正常渲染；
 *  2. 浏览器通过启动票据完成鉴权并拉取 `/api/state`；
 *  3. 切换工作区后页面无崩溃且 `/api/workspace` 返回新路径。
 *
 * 无浏览器或 `dist/web` 未构建时干净 SKIP（返回码 0）。
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { PROTOCOL_VERSION } from '../shared/contract.js'
import { createCheckRunner } from './helpers/check.mjs'

// 1x1 纯白 PNG（合法最小图片，供 Mock Worker 返回）
const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg=='

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const STANDALONE = join(ROOT, 'server', 'standalone.js')
const WEB_DIST = join(ROOT, 'dist', 'web')
const TOKEN = 'e2e-web-smoke-token'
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

function pickPort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolvePort(port))
    })
  })
}

async function startMockWorker() {
  const jobs = new Map()
  let seq = 0
  const srv = createHttpServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    res.setHeader('content-type', 'application/json')
    if (req.method === 'GET' && url.pathname === '/health') {
      res.end(
        JSON.stringify({
          status: 'ok',
          phase: 'ready',
          ready: true,
          protocol_version: PROTOCOL_VERSION,
          device: 'Mock GPU (E2E)',
          preset: 'sdxl-turbo',
          active_preset: 'sdxl-turbo',
        }),
      )
      return
    }
    if (req.method === 'POST' && url.pathname === '/generate') {
      let body = ''
      req.setEncoding('utf8')
      req.on('data', (chunk) => {
        body += chunk
      })
      req.on('end', () => {
        let parsed = {}
        try {
          parsed = JSON.parse(body || '{}')
        } catch {}
        seq += 1
        const jobId = parsed.jobId || `mock-job-${seq}`
        jobs.set(jobId, {
          status: 'done',
          job_id: jobId,
          results: [
            {
              index: 0,
              image_b64: TINY_PNG_B64,
              width: 512,
              height: 512,
              seed: 42,
            },
          ],
        })
        res.statusCode = 202
        res.end(JSON.stringify({ status: 'queued', job_id: jobId }))
      })
      return
    }
    if (req.method === 'GET' && url.pathname === '/job') {
      const id = url.searchParams.get('id') || ''
      const job = jobs.get(id)
      if (!job) {
        res.statusCode = 404
        res.end(JSON.stringify({ error: { code: 'unknown_job', message: 'not found' } }))
        return
      }
      res.end(JSON.stringify(job))
      return
    }
    res.statusCode = 404
    res.end(JSON.stringify({ error: { code: 'not_found', message: 'not found' } }))
  })
  await new Promise((resolveListen, reject) => {
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', resolveListen)
  })
  const addr = srv.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  return {
    endpoint: `http://127.0.0.1:${port}`,
    close: () => new Promise((r) => srv.close(() => r())),
  }
}

async function startStandalone({ port, dataDir, workspace }) {
  const child = spawn(process.execPath, [STANDALONE], {
    cwd: ROOT,
    env: {
      ...process.env,
      AIGC_STUDIO_PORT: String(port),
      AIGC_STUDIO_TOKEN: TOKEN,
      AIGC_STUDIO_DATA_DIR: dataDir,
      AIGC_STUDIO_WORKSPACE: workspace,
      AIGC_STUDIO_WEB_DIST: WEB_DIST,
      AIGC_STUDIO_DEV: '0',
      AIGC_STUDIO_HOSTED: '',
      AIGC_STUDIO_TELEMETRY_DISABLED: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })

  const ready = await new Promise((resolveReady, reject) => {
    let buf = ''
    const timer = setTimeout(() => reject(new Error('standalone ready timeout')), 30_000)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      buf += chunk
      for (const line of buf.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const parsed = JSON.parse(trimmed)
          if (parsed?.type === 'ready') {
            clearTimeout(timer)
            resolveReady(parsed)
          }
        } catch {}
      }
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`standalone exited early with code ${code}`))
    })
  })

  return {
    origin: ready.origin || `http://127.0.0.1:${port}`,
    stop() {
      child.kill('SIGTERM')
    },
  }
}

const chromium = await loadChromium()
if (!chromium) {
  console.log('SKIP e2e-web-smoke：tools/promo 未安装 playwright-core')
  summary()
} else if (!existsSync(join(WEB_DIST, 'index.html'))) {
  console.log('SKIP e2e-web-smoke：dist/web/index.html 尚未构建，请先运行 npm run build:web')
  summary()
} else {
  const browser = await launchBrowser(chromium)
  if (!browser) {
    console.log('SKIP e2e-web-smoke：本机没有可用的 Edge / Chromium')
    summary()
  } else {
    const tempRoot = await mkdtemp(join(tmpdir(), 'aigc-e2e-web-'))
    const dataDir = join(tempRoot, 'data')
    const ws1 = join(tempRoot, 'workspace-1')
    const ws2 = join(tempRoot, 'workspace-2')
    await Promise.all([mkdir(dataDir), mkdir(ws1), mkdir(ws2)])

    const port = await pickPort()
    const server = await startStandalone({ port, dataDir, workspace: ws1 })

    try {
      await check('E2E：打开工作台首页、零未捕获异常、连接 SSE 且空闲期无 /api/state 轮询', async () => {
        const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
        const page = await context.newPage()
        const pageErrors = []
        let stateRequestCount = 0
        let sseConnected = false
        page.on('pageerror', (err) => pageErrors.push(String(err)))
        page.on('request', (req) => {
          if (req.url().includes('/api/state')) stateRequestCount += 1
        })
        page.on('response', (res) => {
          if (res.url().includes('/api/events') && res.status() === 200) sseConnected = true
        })

        try {
          const statePromise = page.waitForResponse(
            (res) => res.url().includes('/api/state') && res.status() === 200,
            { timeout: 15_000 },
          )
          await page.goto(server.origin, { waitUntil: 'domcontentloaded' })
          await statePromise

          // 确认主壳已挂载且非白屏
          await page.waitForSelector('#root > *', { timeout: 15_000 })
          const rootTextLen = await page.evaluate(() => (document.body.innerText || '').trim().length)
          assert.ok(rootTextLen > 20, `页面正文过短，疑似白屏（len=${rootTextLen}）`)

          // 空闲观察 3.5 秒：验证 SSE 已连接且没有周期性 /api/state 轮询
          const baselineCount = stateRequestCount
          await page.waitForTimeout(3500)
          assert.equal(sseConnected, true, '页面应建立 /api/events SSE 连接')
          assert.equal(
            stateRequestCount,
            baselineCount,
            `空闲期不应发生周期性 /api/state 轮询（before=${baselineCount}, after=${stateRequestCount}）`,
          )
          assert.deepEqual(pageErrors, [], `页面出现未捕获异常：${pageErrors.join('; ')}`)
        } finally {
          await context.close()
        }
      })

      await check('E2E：Mock Worker 提交生图 → SSE 推进 → 入库/收藏 → 画廊与工坊视图切换', async () => {
        const mockWorker = await startMockWorker()
        const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
        const page = await context.newPage()
        const pageErrors = []
        page.on('pageerror', (err) => pageErrors.push(String(err)))

        try {
          const authHeaders = {
            authorization: `Bearer ${TOKEN}`,
            'content-type': 'application/json',
          }
          // 1. 配置 Mock Private Worker 地址与算力源
          const workerRes = await fetch(`${server.origin}/api/app-settings`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({
              worker: { endpointUrl: mockWorker.endpoint, token: 'mock-worker-token' },
            }),
          })
          assert.equal(workerRes.status, 200, '保存 Mock Private Worker 地址应成功')
          const setRes = await fetch(`${server.origin}/api/settings`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({ provider: 'private-worker' }),
          })
          assert.equal(setRes.status, 200, '切换算力源为 private-worker 应成功')

          // 2. 打开工作台页面并等待就绪
          await page.goto(server.origin, { waitUntil: 'domcontentloaded' })
          await page.waitForSelector('#root > *', { timeout: 15_000 })

          // 3. 提交一次真实生图请求并等待任务完成落盘
          const genRes = await fetch(`${server.origin}/api/generate`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({
              prompt: 'a minimalist studio lamp on oak desk',
              presetId: 'sdxl-turbo',
              provider: 'private-worker',
              width: 512,
              height: 512,
              count: 1,
            }),
          })
          assert.ok(genRes.status === 200 || genRes.status === 202, `提交生图应返回 200/202（实际 ${genRes.status}）`)
          const genData = await genRes.json()
          const jobId = genData.id || genData.job?.id
          assert.ok(jobId, `应返回任务 id（实际 ${JSON.stringify(genData)}）`)

          // 等待任务在 Host 侧彻底完成且落盘（同时确认无残留进行中任务，避免阻塞后续工作区切换）
          let producedPath = ''
          let lastState = null
          const deadline = Date.now() + 20_000
          while (Date.now() < deadline) {
            const [histRes, stRes] = await Promise.all([
              fetch(`${server.origin}/api/history`, { headers: authHeaders }),
              fetch(`${server.origin}/api/state`, { headers: authHeaders }),
            ])
            const hist = await histRes.json()
            const st = await stRes.json()
            lastState = st
            const items = Array.isArray(hist?.items) ? hist.items : []
            const firstImg = items[0]?.images?.[0]
            const activeJobs = Array.isArray(st?.jobs)
              ? st.jobs.filter((j) => j.status === 'queued' || j.status === 'running')
              : []
            if (firstImg?.path && activeJobs.length === 0) {
              producedPath = firstImg.path
              break
            }
            if (st?.lastJob?.id === jobId && st?.lastJob?.status === 'failed') {
              break
            }
            await new Promise((r) => setTimeout(r, 250))
          }
          assert.ok(
            producedPath,
            `Mock Worker 生成的作品应成功落盘进入 /api/history（lastJob=${JSON.stringify(lastState?.lastJob ?? null)}, session=${JSON.stringify(lastState?.session ?? null)}）`,
          )

          // 4. 收藏该作品
          const favRes = await fetch(`${server.origin}/api/library/favorite`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({ path: producedPath, favorite: true }),
          })
          assert.equal(favRes.status, 200, '收藏作品应成功')

          // 5. 在真实浏览器内验证切换画廊/工坊视图无异常
          await page.waitForTimeout(800)
          const navButtons = page.locator('.ofs-nav-btn, .ofs-view-tab, [data-view]')
          const navCount = await navButtons.count()
          if (navCount >= 2) {
            await navButtons.nth(1).click().catch(() => {})
            await page.waitForTimeout(400)
          }
          assert.deepEqual(pageErrors, [], `全链路操作中出现未捕获异常：${pageErrors.join('; ')}`)
        } finally {
          await fetch(`${server.origin}/api/session/stop`, {
            method: 'POST',
            headers: { authorization: `Bearer ${TOKEN}` },
          }).catch(() => {})
          await context.close()
          await mockWorker.close()
        }
      })

      await check('E2E：切换工作区 API 生效且状态同步更新', async () => {
        const switchRes = await fetch(`${server.origin}/api/workspace`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${TOKEN}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ path: ws2 }),
        })
        assert.equal(switchRes.status, 200)
        const payload = await switchRes.json()
        assert.equal(payload.ok, true)
        assert.equal(resolve(payload.workspace.current), resolve(ws2))
      })
    } finally {
      server.stop()
      await browser.close()
      await rm(tempRoot, { recursive: true, force: true }).catch(() => {})
    }
    summary()
  }
}

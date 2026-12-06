#!/usr/bin/env node
/**
 * 图生 3D 真实 UI 点击全链路浏览器验收（不消耗云端 GPU 配额）。
 *
 * 启动真实的 standalone Host（挂载 dist/web）与协议级 mock GPU Worker，
 * 用真实 Chromium 验证：
 *  1. 舞台动作坞「转 3D 模型」在创作台原地切到 3D 表单；
 *  2. 真实 UI 修改目标面数并点击提交按钮 → Host /api/generate 携带 reference.sourcePath → Worker /generate & /artifact；
 *  3. 任务完成后自动切回舞台展示 Mesh3DViewer（线框/法线/材质/复位）、自动写回 320×320 preview.png；
 *  4. 历史版本树保留 rootImage 血缘，2D ↔ 3D 切换恢复正常，3D 作品隐藏/拒绝 2D 图片编辑，全程零 pageerror。
 *
 * 运行：node tools/preview/verify-mesh3d-ui.mjs
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'

import { chromium } from '../promo/node_modules/playwright-core/index.mjs'
import { crc32 } from '../../server/bundle.js'
import { saveJobOutput } from '../../server/output.js'
import { startStandalone } from '../../server/standalone.js'
import { mesh3dFixture } from './mesh3d-fixture.mjs'

const CHROME_PATH = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const DEV_TOKEN = 'mesh3d-ui-verify-token'
const VERIFY_MODEL = process.argv.includes('--trellis2') ? 'trellis2-4b' : 'hunyuan3d-2.1'

/** 构造真实可解码的 256×256 RGBA PNG（四周全透明、中心不透明彩色盾牌色块）。 */
function makeTransparentRgbaPng(width = 256, height = 256) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, 'ascii')
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])) >>> 0, 0)
    return Buffer.concat([len, typeBuf, data, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height)
  const cx = width / 2
  const cy = height / 2
  const radius = Math.min(width, height) * 0.34
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (width * 4 + 1)
    raw[rowStart] = 0
    for (let x = 0; x < width; x += 1) {
      const dx = x - cx
      const dy = y - cy
      const inside = Math.abs(dx) + Math.abs(dy) <= radius
      const off = rowStart + 1 + x * 4
      if (inside) {
        raw[off] = 68
        raw[off + 1] = 148
        raw[off + 2] = 220
        raw[off + 3] = 255
      } else {
        raw[off] = 0
        raw[off + 1] = 0
        raw[off + 2] = 0
        raw[off + 3] = 0
      }
    }
  }
  const idat = deflateSync(raw)
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))])
}

function startMockWorker(glbBytes, pbrGlbBytes) {
  const state = {
    generateBodies: [],
    artifactRequests: [],
    jobs: new Map(),
    artifacts: new Map(),
    pbrEnabled: true,
  }
  const sha256 = createHash('sha256').update(glbBytes).digest('hex')
  const pbrSha256 = createHash('sha256').update(pbrGlbBytes).digest('hex')
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const respond = (code, body, headers = {}) => {
      const text = typeof body === 'string' ? body : JSON.stringify(body)
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', ...headers })
      res.end(text)
    }
    if (req.method === 'GET' && url.pathname === '/health') {
      return respond(200, {
        status: 'ok',
        phase: 'ready',
        protocol_version: '2.0',
        worker_profile: state.pbrEnabled ? '3d-devel' : 'runtime',
        model_id: 'mock-model',
        device: 'Mock RTX 3090',
        device_count: 1,
        idle_seconds: 0,
        idle_timeout_sec: 1800,
        jobs_done: state.generateBodies.length,
        capabilities: {
          tools: ['generate', 'upscale', 'remove-bg', 'pbr', 'depth', 'relight', 'mesh3d'],
          result_modes: ['inline', 'binary'],
          events: false,
          artifact_range: true,
          mesh3d: state.pbrEnabled
            ? {
                geometry: true,
                pbr: true,
                models: [
                  { id: 'hunyuan3d-2mini', texture: false },
                  { id: 'hunyuan3d-2.1', texture: true },
                  ...(VERIFY_MODEL === 'trellis2-4b' ? [{ id: 'trellis2-4b', texture: true }] : []),
                ],
              }
            : { geometry: true, pbr: false, models: [{ id: 'hunyuan3d-2mini', texture: false }] },
        },
        hardware: { gpu: 'Mock RTX 3090', vram_mb: 24576, free_vram_mb: 22000 },
      })
    }
    if (req.method === 'POST' && url.pathname === '/generate') {
      const chunks = []
      req.on('data', (chunk) => chunks.push(chunk))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        state.generateBodies.push(body)
        const id = `mock-mesh3d-${state.generateBodies.length}`
        const isPbr = body?.mesh3d?.texture === true
        const payload = isPbr ? pbrGlbBytes : glbBytes
        const digest = isPbr ? pbrSha256 : sha256
        const artifactKey = `${id}:0`
        state.artifacts.set(artifactKey, payload)
        state.jobs.set(id, {
          job_id: id,
          status: 'done',
          progress: { step: 5, total: 5 },
          results: [{
            index: 0,
            media_type: 'model/gltf-binary',
            bytes: payload.length,
            sha256: digest,
            artifact_file: '01.glb',
          }],
        })
        respond(200, { job_id: id, status: 'queued' })
      })
      return
    }
    if (req.method === 'GET' && url.pathname === '/job') {
      const id = url.searchParams.get('id') || ''
      const job = state.jobs.get(id)
      if (!job) return respond(404, { error: 'not found' })
      return respond(200, job)
    }
    if (req.method === 'GET' && url.pathname === '/artifact') {
      const id = url.searchParams.get('id') || ''
      const index = url.searchParams.get('index') || '0'
      const bytes = state.artifacts.get(`${id}:${index}`)
      state.artifactRequests.push({ id, index })
      if (!bytes) return respond(404, { error: 'artifact not found' })
      res.writeHead(200, {
        'content-type': 'model/gltf-binary',
        'content-length': String(bytes.length),
      })
      return res.end(bytes)
    }
    if (req.method === 'POST' && url.pathname === '/shutdown') {
      return respond(200, { ok: true })
    }
    respond(404, { error: `unexpected ${req.method} ${url.pathname}` })
  })
  return { server, state }
}

async function main() {
  const root = await mkdtemp(join(tmpdir(), 'aigc-mesh3d-ui-'))
  assert.ok(root.startsWith(join(tmpdir(), 'aigc-mesh3d-ui-')), 'Verification cleanup must stay in its temporary workspace')
  const dataDir = join(root, 'data')
  const workspace = join(root, 'workspace')
  const glbBytes = mesh3dFixture()
  const pbrGlbBytes = mesh3dFixture({ withPbrTextures: true })
  const mock = startMockWorker(glbBytes, pbrGlbBytes)
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve))
  const mockUrl = `http://127.0.0.1:${mock.server.address().port}`

  let standalone = null
  let browser = null
  try {
    // 预置两张 256×256 真实透明 RGBA PNG 作品到工作区（第二张用于后续 3D <-> 2D 切换）
    const ctx = { get: (name) => (name === 'workingDirectory' ? { defaultDirectory: workspace } : undefined) }
    const png = makeTransparentRgbaPng(256, 256)
    await saveJobOutput(ctx, {
      id: 'seed-other-2d',
      tool: 'generate',
      presetId: 'sdxl-lightning',
      prompt: 'standalone 2d prop for switch check',
      params: { prompt: 'standalone 2d prop for switch check', width: 256, height: 256, count: 1 },
      provider: 'private-worker',
      device: 'Mock RTX 3090',
    }, [{ image_b64: png.toString('base64'), width: 256, height: 256, format: 'png' }])
    const seeded = await saveJobOutput(ctx, {
      id: 'seed-rgba-prop',
      tool: 'generate',
      presetId: 'sdxl-lightning',
      prompt: 'game shield icon isolated transparent background',
      params: { prompt: 'game shield icon isolated transparent background', width: 256, height: 256, count: 1 },
      provider: 'private-worker',
      device: 'Mock RTX 3090',
    }, [{ image_b64: png.toString('base64'), width: 256, height: 256, format: 'png' }])
    const seedPath = seeded.images[0].path

    standalone = await startStandalone({
      ...process.env,
      AIGC_STUDIO_PORT: '0',
      AIGC_STUDIO_DATA_DIR: dataDir,
      AIGC_STUDIO_WORKSPACE: workspace,
      AIGC_STUDIO_ENDPOINT: mockUrl,
      AIGC_STUDIO_DEV_TOKEN: DEV_TOKEN,
      AIGC_STUDIO_DEV: '1',
    })

    // 跳过首次启动引导 + 配置 private-worker 为活跃云端通道
    const auth = { authorization: `Bearer ${standalone.token}`, 'content-type': 'application/json' }
    const onboardingRes = await fetch(`${standalone.origin}/api/app-settings`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        onboarding: { version: 1, status: 'completed' },
        compute: { provider: 'private-worker' },
        worker: { endpointUrl: mockUrl, token: DEV_TOKEN },
      }),
    })
    assert.equal(onboardingRes.status, 200, 'save app-settings failed')
    const settingsRes = await fetch(`${standalone.origin}/api/settings`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ provider: 'private-worker' }),
    })
    assert.equal(settingsRes.status, 200, 'save settings failed')

    // 确认远端会话连接就绪
    const startRes = await fetch(`${standalone.origin}/api/session/start`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ provider: 'private-worker' }),
    })
    assert.ok(startRes.ok, `session start failed: ${startRes.status}`)

    browser = await chromium.launch({
      executablePath: CHROME_PATH,
      headless: true,
      args: ['--enable-unsafe-swiftshader'],
    })
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 } })
    const pageErrors = []
    const generatePayloads = []
    const previewStatuses = []
    page.on('pageerror', (err) => pageErrors.push(err.message))
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/api/generate')) {
        try { generatePayloads.push(JSON.parse(req.postData() || '{}')) } catch {}
      }
    })
    const generateResponses = []
    page.on('response', async (res) => {
      if (res.url().includes('/api/mesh3d/preview')) previewStatuses.push(res.status())
      if (res.url().includes('/api/generate')) {
        const body = await res.text().catch(() => '')
        generateResponses.push({ status: res.status(), body: body.slice(0, 400) })
      }
    })

    // 1. 打开完整应用并选中预置的 2D 透明 PNG 作品
    await page.goto(standalone.origin, { waitUntil: 'networkidle' })
    await page.waitForSelector('.ofs-filmstrip button.ofs-thumb', { timeout: 15000 })
    // 点击胶片条第一张作品（最新预置的 seed-rgba-prop）进入作品聚焦态
    await page.locator('.ofs-filmstrip button.ofs-thumb').first().click()
    await page.waitForSelector('.ofs-dock[data-target-available="true"]', { timeout: 10000 })

    // 2. 通过舞台动作坞快捷入口在原地切到创作台 3D 表单（窄舞台时先展开「更多」菜单）
    const dockConvert = page.locator('.ofs-dock button', { hasText: /转 3D 模型|To 3D Model/i })
    if (!(await dockConvert.isVisible().catch(() => false))) {
      await page.locator('.ofs-dock-more summary').click()
      await dockConvert.waitFor({ state: 'visible', timeout: 5000 })
    }
    await dockConvert.click()
    await page.waitForSelector('.ofs-mesh3d-form', { timeout: 10000 })
    assert.equal(await page.locator('.ofs-workshop').count(), 0, '3D entry should stay in the creation stage, not open workshop')
    assert.equal(await page.locator('.ofs-panel [role="radiogroup"][aria-label="3D 模型"]').count(), 1, '3D form should expose its model selector')
    const licenseVisible = await page.locator('.ofs-mesh3d-form').getByText(/仅限非商用|non-commercial/i).first().isVisible()
    assert.equal(licenseVisible, true, 'mesh3d non-commercial license notice should be visible')

    // 3. 在创作台 3D 表单里选择 Hunyuan3D 2.1 (PBR) + 修改目标面数为 10000 并提交
    const modelCards = page.locator('.ofs-mesh3d-model')
    const faces = page.locator('.ofs-mesh3d-face')
    if (VERIFY_MODEL !== 'trellis2-4b') {
      await modelCards.filter({ hasText: 'TRELLIS.2' }).click()
      await page.waitForFunction(() => document.querySelector('.ofs-mesh3d-form .ofs-generate')?.disabled === true)
      assert.match(await page.locator('.ofs-mesh3d-form').innerText(), /MIT.*DINOv3/)
      assert.ok((await page.locator('.ofs-mesh3d-form [role="status"]').allTextContents()).some((text) => /未提供|does not provide/i.test(text)))
      assert.equal(generatePayloads.length, 0, 'unsupported model must not be submitted')
    }
    await modelCards.filter({ hasText: VERIFY_MODEL === 'trellis2-4b' ? 'TRELLIS.2' : 'Hunyuan3D 2.1' }).click()
    const shots = process.argv.includes('--shots') ? join(process.cwd(), 'bench-results', 'trellis2-ui') : null
    await faces.filter({ hasText: '10,000' }).click()
    const submitBtn = page.locator('.ofs-mesh3d-form .ofs-generate')
    await page.waitForFunction(() => {
      const btn = document.querySelector('.ofs-mesh3d-form .ofs-generate')
      return Boolean(btn && !btn.disabled)
    }, { timeout: 10000 })
    if (shots) {
      await mkdir(shots, { recursive: true })
      await page.screenshot({ path: join(shots, `${VERIFY_MODEL}-form.png`) })
    }
    await submitBtn.click()

    // 4. 等待后台生成完成并自动切回舞台显示 Mesh3DViewer
    try {
      await page.waitForSelector('.ofs-mesh3d-canvas canvas', { timeout: 15000 })
    } catch (err) {
      const statusTexts = await page.locator('.ofs-mesh3d-form [role="status"]').allTextContents().catch(() => [])
      const stateRes = await fetch(`${standalone.origin}/api/state`, { headers: auth }).then((r) => r.json()).catch(() => null)
      console.error('DIAG:', JSON.stringify({
        generateResponses,
        statusTexts,
        workerGenerateCount: mock.state.generateBodies.length,
        workerArtifactCount: mock.state.artifactRequests.length,
        lastJob: stateRes?.lastJob,
        jobs: stateRes?.jobs,
        pageErrors,
      }, null, 2))
      throw err
    }
    await page.waitForFunction(() => {
      const btn = document.querySelector('.ofs-mesh3d-toolbar button')
      return Boolean(btn && !btn.disabled)
    }, { timeout: 15000 })

    // 断言客户端提交与 Worker 接收契约完整（含 M4.4b PBR 参数透传）
    assert.equal(generatePayloads.length, 1, 'should submit exactly one /api/generate mesh3d request')
    assert.equal(generatePayloads[0].tool, 'mesh3d')
    assert.equal(generatePayloads[0].mesh3d?.model, VERIFY_MODEL)
    assert.equal(generatePayloads[0].mesh3d?.texture, true)
    assert.equal(generatePayloads[0].mesh3d?.targetFaces, 10000)
    assert.equal(generatePayloads[0].reference?.sourcePath, seedPath)
    assert.equal(mock.state.generateBodies.length, 1, 'worker should receive one generate call')
    assert.equal(mock.state.generateBodies[0].tool, 'mesh3d')
    assert.equal(mock.state.generateBodies[0].mesh3d?.texture, true)
    assert.equal(mock.state.artifactRequests.length, 1, 'host should fetch binary GLB via /artifact')

    // 5. 操作 Mesh3DViewer 工具栏（含 M4.4b PBR 反照率 / 粗糙度 / 金属度 + 线框 / 法线 / 材质 / 复位）
    const toolbar = page.locator('.ofs-mesh3d-toolbar')
    await toolbar.getByRole('button', { name: /反照率|Albedo/i }).click()
    await toolbar.getByRole('button', { name: /粗糙度|Roughness/i }).click()
    await toolbar.getByRole('button', { name: /金属度|Metallic/i }).click()
    await toolbar.getByRole('button', { name: /线框|Wireframe/i }).click()
    await toolbar.getByRole('button', { name: /法线|Normals/i }).click()
    await toolbar.getByRole('button', { name: /材质|Material/i }).click()
    await toolbar.getByRole('button', { name: /复位|Reset/i }).click()
    if (shots) await page.screenshot({ path: join(shots, `${VERIFY_MODEL}-viewer.png`) })

    // 等待 preview.png 写回成功（HTTP 200）
    await page.waitForFunction(async (token) => {
      const res = await fetch('/api/history', { headers: { authorization: `Bearer ${token}` } })
      const data = await res.json()
      const meshItem = (data.items || []).find((item) => item.images?.some((img) => img.mediaType === 'mesh3d'))
      return Boolean(meshItem?.images?.[0]?.previewUrl)
    }, standalone.token, { timeout: 15000 })

    assert.ok(previewStatuses.includes(200), `expected /api/mesh3d/preview 200, got ${JSON.stringify(previewStatuses)}`)

    // 校验历史元数据与 320×320 preview.png
    const historyRes = await fetch(`${standalone.origin}/api/history`, { headers: auth })
    const history = await historyRes.json()
    const meshItem = history.items.find((item) => item.images?.some((img) => img.mediaType === 'mesh3d'))
    assert.ok(meshItem, 'history should contain generated mesh3d item')
    assert.equal(meshItem.mesh3d.model, VERIFY_MODEL)
    assert.equal(meshItem.rootImage, seedPath, 'mesh3d item should preserve rootImage lineage')
    assert.equal(meshItem.images[0].mesh?.hasTexture, true, 'PBR GLB should record hasTexture=true')
    assert.ok(meshItem.images[0].mesh?.pbrChannels?.includes('albedo'), 'PBR GLB should record albedo channel')
    const previewRes = await fetch(new URL(meshItem.images[0].previewUrl, standalone.origin), { headers: auth })
    assert.equal(previewRes.status, 200)
    const previewBuf = Buffer.from(await previewRes.arrayBuffer())
    assert.equal(previewBuf.readUInt32BE(16), 320, 'preview width should be 320')
    assert.equal(previewBuf.readUInt32BE(20), 320, 'preview height should be 320')

    // 6. 3D → 2D → 3D 切换验收：点击胶片条切回原 2D PNG，再切回 3D GLB
    const thumbs = page.locator('.ofs-filmstrip button.ofs-thumb')
    const thumbCount = await thumbs.count()
    assert.ok(thumbCount >= 2, `expected at least 2 filmstrip items (2D + 3D), got ${thumbCount}`)

    // 切回 2D 作品
    await thumbs.nth(1).click()
    await page.waitForSelector('.ofs-stage img', { timeout: 10000 })
    assert.equal(await page.locator('.ofs-mesh3d').count(), 0, '2D stage should unmount Mesh3DViewer')

    // 切回 3D 作品
    await thumbs.nth(0).click()
    await page.waitForSelector('.ofs-mesh3d-canvas canvas', { timeout: 10000 })
    await page.waitForFunction(() => {
      const btn = document.querySelector('.ofs-mesh3d-toolbar button')
      return Boolean(btn && !btn.disabled)
    }, { timeout: 10000 })

    // 断言 3D 作品舞台不显示图片编辑按钮
    assert.equal(await page.locator('.ofs-stage button', { hasText: /局部重绘|Inpaint/i }).count(), 0)
    assert.deepEqual(pageErrors, [], `unexpected pageerrors: ${pageErrors.join('; ')}`)

    console.log(`PASS ${VERIFY_MODEL} real UI click verification: dock -> creation 3D form -> submit(10000) -> /artifact GLB -> Mesh3DViewer -> 320x320 preview -> 2D/3D switch`)
  } finally {
    if (browser) await browser.close().catch(() => {})
    if (standalone) await standalone.shutdown('verify-done').catch(() => {})
    mock.server.closeAllConnections?.()
    await new Promise((resolve) => mock.server.close(resolve))
    await rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

main().catch((error) => {
  console.error('FAIL image-to-3D real UI click verification:', error)
  process.exit(1)
})

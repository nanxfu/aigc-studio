#!/usr/bin/env node
/**
 * 自动化截取并录制帮助文档图文素材（静图 + 缓动光标 WebP 动图）。
 * 复用 tools/preview.mjs 离线预览服务与 tools/promo/package.json 的 playwright-core。
 * 输出目录：site/public/assets/docs/
 */

import { spawn, spawnSync } from 'node:child_process'
import { access, mkdir, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')
const OUT_DIR = join(ROOT, 'site/public/assets/docs')
const TMP_DIR = join(ROOT, '.tmp/docs-media')
const PREVIEW_PORT = Number(process.env.AIGC_DOCS_MEDIA_PORT || 5191)
const BASE_URL = `http://127.0.0.1:${PREVIEW_PORT}`

const requirePromo = createRequire(resolve(ROOT, 'tools/promo/package.json'))
const { chromium } = requirePromo('playwright-core')

async function fileExists(p) {
  try {
    await access(p)
    return true
  } catch {
    return false
  }
}

async function resolveBrowserExecutable() {
  const fromEnv = [process.env.IMAGEN_BROWSER, process.env.EDGE_PATH].filter(Boolean)
  for (const c of fromEnv) {
    if (await fileExists(c)) return c
  }
  if (process.platform === 'win32') {
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    const pf = process.env.ProgramFiles || 'C:\\Program Files'
    const local = process.env.LOCALAPPDATA
    const candidates = [
      join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      ...(local ? [join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe')] : []),
      join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ]
    for (const c of candidates) {
      if (await fileExists(c)) return c
    }
  }
  return undefined
}

async function waitForServer(url, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/__preview/scenarios.json`)
      if (res.ok) return
    } catch {}
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error(`预览服务启动超时: ${url}`)
}

function startPreviewServer() {
  return spawn(process.execPath, [join(ROOT, 'tools/preview.mjs')], {
    cwd: ROOT,
    env: {
      ...process.env,
      AIGC_PREVIEW_PORT: String(PREVIEW_PORT),
      AIGC_PREVIEW_SKIP_USER_OUTPUTS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
}

function runFfmpeg(args) {
  const res = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', ...args], {
    encoding: 'utf8',
    windowsHide: true,
  })
  if (res.status !== 0) {
    throw new Error(`ffmpeg 失败: ${res.stderr || res.stdout}`)
  }
}

const CURSOR_INIT_SCRIPT = () => {
  const install = () => {
    if (document.getElementById('__docs_cursor__')) return
    const style = document.createElement('style')
    style.textContent = `
      #__docs_cursor__ {
        position: fixed; top: 0; left: 0;
        width: 14px; height: 14px; margin: -7px 0 0 -7px;
        border-radius: 999px;
        background: rgba(230, 97, 62, 0.88);
        border: 2px solid rgba(255, 255, 255, 0.96);
        box-shadow: 0 2px 12px rgba(0, 0, 0, 0.38);
        pointer-events: none; z-index: 2147483647;
        transform: translate3d(-100px, -100px, 0) scale(1);
        transition: transform 90ms cubic-bezier(0.22, 1, 0.36, 1);
      }
      #__docs_cursor__.is-down {
        transform: translate3d(var(--cx, -100px), var(--cy, -100px), 0) scale(0.7);
      }
      .__docs_ripple__ {
        position: fixed; width: 42px; height: 42px; margin: -21px 0 0 -21px;
        border-radius: 999px; border: 2px solid rgba(230, 97, 62, 0.8);
        pointer-events: none; z-index: 2147483646;
        animation: __docs_ripple_kf__ 440ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
      }
      @keyframes __docs_ripple_kf__ {
        0% { transform: scale(0.3); opacity: 0.95; }
        100% { transform: scale(1.8); opacity: 0; }
      }
    `
    document.head.appendChild(style)
    const dot = document.createElement('div')
    dot.id = '__docs_cursor__'
    document.body.appendChild(dot)
    let cx = -100
    let cy = -100
    window.addEventListener(
      'mousemove',
      (e) => {
        cx = e.clientX
        cy = e.clientY
        dot.style.setProperty('--cx', `${cx}px`)
        dot.style.setProperty('--cy', `${cy}px`)
        dot.style.transform = `translate3d(${cx}px, ${cy}px, 0) scale(1)`
      },
      true,
    )
    window.addEventListener(
      'mousedown',
      (e) => {
        cx = e.clientX
        cy = e.clientY
        dot.style.setProperty('--cx', `${cx}px`)
        dot.style.setProperty('--cy', `${cy}px`)
        dot.classList.add('is-down')
        const r = document.createElement('div')
        r.className = '__docs_ripple__'
        r.style.left = `${cx}px`
        r.style.top = `${cy}px`
        document.body.appendChild(r)
        setTimeout(() => r.remove(), 460)
      },
      true,
    )
    window.addEventListener(
      'mouseup',
      () => {
        dot.classList.remove('is-down')
        dot.style.transform = `translate3d(${cx}px, ${cy}px, 0) scale(1)`
      },
      true,
    )
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', install, { once: true })
  } else {
    install()
  }
}

/** 模拟人手自然缓出曲线（二次贝塞尔 + cubic-out 减速） */
function createPointer(page, startX = 640, startY = 380) {
  let curX = startX
  let curY = startY
  return {
    async moveTo(targetX, targetY, durationMs = 360) {
      const steps = Math.max(10, Math.round(durationMs / 16))
      const dx = targetX - curX
      const dy = targetY - curY
      const dist = Math.hypot(dx, dy)
      const arc = Math.min(28, dist * 0.08) * (dx >= 0 ? -1 : 1)
      const ctrlX = (curX + targetX) / 2
      const ctrlY = (curY + targetY) / 2 + arc
      const sx = curX
      const sy = curY

      for (let i = 1; i <= steps; i++) {
        const rawT = i / steps
        const t = 1 - (1 - rawT) ** 3
        const inv = 1 - t
        const x = inv * inv * sx + 2 * inv * t * ctrlX + t * t * targetX
        const y = inv * inv * sy + 2 * inv * t * ctrlY + t * t * targetY
        await page.mouse.move(x, y)
        await page.waitForTimeout(14)
      }
      curX = targetX
      curY = targetY
    },
    async click(locator, pauseAfter = 620) {
      const box = await locator.boundingBox()
      if (!box) return false
      await this.moveTo(box.x + box.width / 2, box.y + box.height / 2, 340)
      await page.waitForTimeout(120)
      await page.mouse.down()
      await page.waitForTimeout(85)
      await page.mouse.up()
      await page.waitForTimeout(pauseAfter)
      return true
    },
    async hover(locator, pauseAfter = 480) {
      const box = await locator.boundingBox()
      if (!box) return false
      await this.moveTo(box.x + box.width / 2, box.y + box.height / 2, 300)
      await page.waitForTimeout(pauseAfter)
      return true
    },
  }
}

const STATIC_SHOTS = [
  { scenario: 'settings-compute-vast-dark', name: 'vast-selector' },
  { scenario: 'model-picker-cloud-availability', name: 'model-availability' },
  { scenario: 'studio-dark', name: 'studio-workbench' },
  { scenario: 'studio-video', name: 'studio-video' },
  { scenario: 'creation-mesh3d', name: 'creation-mesh3d' },
  { scenario: 'studio-queue-two-dark', name: 'studio-queue' },
  { scenario: 'studio-inpaint', name: 'studio-inpaint' },
  { scenario: 'studio-outpaint', name: 'studio-outpaint' },
  { scenario: 'workshop-cutout', name: 'workshop-cutout' },
  { scenario: 'studio-guidance', name: 'studio-guidance' },
]

async function captureStaticShots(browser) {
  const context = await browser.newContext({
    viewport: { width: 1360, height: 850 },
    deviceScaleFactor: 1.5,
  })
  const page = await context.newPage()

  for (const item of STATIC_SHOTS) {
    const url = `${BASE_URL}/__preview?scenario=${encodeURIComponent(item.scenario)}&clean=1`
    await page.goto(url, { waitUntil: 'networkidle' })
    await page.waitForTimeout(650)
    const pngPath = join(TMP_DIR, `${item.name}.png`)
    const webpPath = join(OUT_DIR, `${item.name}.webp`)
    await page.screenshot({ path: pngPath, fullPage: false })
    runFfmpeg([
      '-i',
      pngPath,
      '-vf',
      'scale=1280:-1:flags=lanczos',
      '-c:v',
      'libwebp',
      '-quality',
      '86',
      webpPath,
    ])
    console.log(`[shot] ${item.name}.webp`)
  }
  await context.close()
}

async function recordAnimatedWebp(browser, { name, scenario, action }) {
  const videoDir = join(TMP_DIR, `vid-${name}`)
  await mkdir(videoDir, { recursive: true })
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    recordVideo: { dir: videoDir, size: { width: 1280, height: 800 } },
  })
  await context.addInitScript(CURSOR_INIT_SCRIPT)
  const page = await context.newPage()
  const url = `${BASE_URL}/__preview?scenario=${encodeURIComponent(scenario)}&clean=1`
  await page.goto(url, { waitUntil: 'networkidle' })
  await page.waitForTimeout(700)

  const video = page.video()
  const pointer = createPointer(page)
  await action(page, pointer)
  await page.waitForTimeout(600)

  await context.close()
  const rawVideoPath = await video.path()
  const outWebp = join(OUT_DIR, `${name}.webp`)
  runFfmpeg([
    '-ss',
    '0.55',
    '-i',
    rawVideoPath,
    '-vf',
    'fps=10,scale=960:-1:flags=lanczos',
    '-c:v',
    'libwebp',
    '-lossless',
    '0',
    '-compression_level',
    '6',
    '-q:v',
    '66',
    '-loop',
    '0',
    '-an',
    outWebp,
  ])
  console.log(`[anim] ${name}.webp`)
}

async function main() {
  const animOnly = process.argv.includes('--anim-only')
  await mkdir(OUT_DIR, { recursive: true })
  await mkdir(TMP_DIR, { recursive: true })

  const server = startPreviewServer()
  let browser
  try {
    await waitForServer(BASE_URL)
    const executablePath = await resolveBrowserExecutable()
    browser = await chromium.launch({ headless: true, executablePath })

    if (!animOnly) {
      await captureStaticShots(browser)
    }

    // 动图 1：Vast.ai 选机偏好与预计时长模式切换
    await recordAnimatedWebp(browser, {
      name: 'anim-vast-selector',
      scenario: 'settings-compute-vast-dark',
      action: async (page, pointer) => {
        const optionBtns = page.locator('.ofs-vast .ofs-settings-options button')
        const count = await optionBtns.count()
        if (count >= 6) {
          await page.waitForTimeout(350)
          await pointer.click(optionBtns.nth(0), 620)
          await pointer.click(optionBtns.nth(2), 620)
          await pointer.click(optionBtns.nth(3), 720)
          await pointer.click(optionBtns.nth(5), 780)
          await pointer.click(optionBtns.nth(4), 680)
        } else {
          await page.waitForTimeout(1500)
        }
      },
    })

    // 动图 2：模型选择卡与画风模型快速浏览
    await recordAnimatedWebp(browser, {
      name: 'anim-model-picker',
      scenario: 'studio-dark',
      action: async (page, pointer) => {
        const trigger = page.locator('.ofs-model-trigger, [aria-controls="ofs-model-menu"]').first()
        if (await trigger.count()) {
          await page.waitForTimeout(300)
          await pointer.click(trigger, 680)
          const options = page.locator('[role="listbox"] [role="option"]')
          const n = Math.min(await options.count(), 4)
          for (let i = 0; i < n; i++) {
            await pointer.hover(options.nth(i), 480)
          }
          await page.keyboard.press('Escape')
          await page.waitForTimeout(450)
        } else {
          await page.waitForTimeout(1500)
        }
      },
    })

    console.log('全部帮助文档图文与动图已生成到 site/public/assets/docs/')
  } finally {
    if (browser) await browser.close().catch(() => {})
    server.kill()
    await rm(TMP_DIR, { recursive: true, force: true }).catch(() => {})
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})

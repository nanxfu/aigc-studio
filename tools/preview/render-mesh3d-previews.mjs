#!/usr/bin/env node
/** 用真实 Mesh3DViewer 在 Chromium 中将指定目录下的 01.glb 渲染为材质 / 线框 / 法线预览图。 */
import { createServer } from 'node:http'
import { copyFile, mkdir, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import { chromium } from '../promo/node_modules/playwright-core/index.mjs'
import { saveJobOutput } from '../../server/output.js'
import { createFileRoutes } from '../../server/routes/files.js'
import { createJobRoutes } from '../../server/routes/jobs.js'
import { createFakeContext } from '../../test/helpers/fake-context.mjs'

const root = process.cwd()
const reportDir = resolve(process.argv[2])
const copyDir = process.argv[3] ? resolve(process.argv[3]) : null
const workspace = join(reportDir, '_preview-workspace')
const bundle = join(reportDir, '_preview-bundle')
await mkdir(bundle, { recursive: true })
const fake = createFakeContext(workspace)
const log = { debug() {}, warn() {} }
const data = await readFile(join(reportDir, '01.glb'))
const result = await saveJobOutput(
  fake.ctx,
  { id: 't4-preview', tool: 'mesh3d', presetId: 'hunyuan3d-2mini', params: { count: 1 }, provider: 'kaggle', device: 'Tesla T4' },
  [{ mediaType: 'mesh3d', glb_b64: data.toString('base64') }],
)
await build({
  stdin: {
    resolveDir: root,
    loader: 'jsx',
    contents: `
import React from 'react'
import { createRoot } from 'react-dom/client'
import { Mesh3DViewer } from './web/studio/stage/Mesh3DViewer.jsx'
import { fallbackTranslate } from './web/i18n.js'
import './web/styles/tokens.css'
import './web/styles/base.css'
const image = ${JSON.stringify(result.images[0])}
createRoot(document.getElementById('root')).render(
  <div className="ofs-root" style={{padding:24,height:'100vh',boxSizing:'border-box'}}>
    <Mesh3DViewer image={image} t={fallbackTranslate('zh')} />
  </div>
)
`,
  },
  outdir: bundle,
  entryNames: 'app',
  bundle: true,
  format: 'esm',
  splitting: true,
  jsx: 'automatic',
  minify: true,
})
const routes = [...createFileRoutes({ ctx: fake.ctx, log }), ...createJobRoutes({ ctx: fake.ctx, log, queue: {} })]
const server = createServer(async (req, res) => {
  try {
    const pathname = new URL(req.url, 'http://localhost').pathname
    const route = routes.find((e) => e.path === pathname && (Array.isArray(e.method) ? e.method.includes(req.method) : e.method === req.method))
    if (route) return await route.handler(req, res)
    if (pathname === '/') {
      res.setHeader('content-type', 'text/html')
      return res.end('<!doctype html><html><head><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>')
    }
    if (!/^\/[\w.-]+\.(js|css)$/.test(pathname)) { res.writeHead(404); return res.end() }
    res.setHeader('content-type', pathname.endsWith('.css') ? 'text/css' : 'text/javascript')
    res.end(await readFile(join(bundle, pathname.slice(1))))
  } catch (err) { res.writeHead(500); res.end(err.message) }
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const origin = `http://127.0.0.1:${server.address().port}`
const browser = await chromium.launch({
  executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  headless: true,
  args: ['--enable-unsafe-swiftshader'],
})
const page = await browser.newPage({ viewport: { width: 1024, height: 768 } })
try {
  await page.goto(origin)
  await page.waitForFunction(() => document.querySelector('.ofs-mesh3d-toolbar button')?.disabled === false, { timeout: 15000 })
  await page.waitForTimeout(300)
  const files = ['t4-01-material.png', 't4-01-wireframe.png', 't4-01-normals.png']
  await page.screenshot({ path: join(reportDir, files[0]) })
  await page.getByRole('button', { name: '线框', exact: true }).click()
  await page.waitForTimeout(150)
  await page.screenshot({ path: join(reportDir, files[1]) })
  await page.getByRole('button', { name: '法线', exact: true }).click()
  await page.waitForTimeout(150)
  await page.screenshot({ path: join(reportDir, files[2]) })
  if (copyDir) {
    await mkdir(copyDir, { recursive: true })
    for (const f of files) await copyFile(join(reportDir, f), join(copyDir, f))
  }
  console.log('RENDERED:', files.join(', '))
} finally {
  await browser.close()
  server.closeAllConnections?.()
  await new Promise((r) => server.close(r))
  fake.dispose()
  await rm(workspace, { recursive: true, force: true }).catch(() => {})
  await rm(bundle, { recursive: true, force: true }).catch(() => {})
}

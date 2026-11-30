/** Isolated relighting probe. Reuses previously frozen CPU tensors and DA3 fields. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const out = path.resolve(root, process.argv[2] || '.tmp/relight-research-2026-11-29')
const shadeDir = path.join(root, '.tmp/workshop-spatial-research-2026-11-27')
const depthDir = path.join(root, '.tmp/spatial-e0-e2-2026-11-27')
const model = path.join(shadeDir, 'shadenet5_mix_refined.onnx')
const hash = async file => createHash('sha256').update(await readFile(file)).digest('hex')
assert.equal(await hash(model), 'f273b36084478f6294f9acb7ec6bae50aacf973b4881e97aabdc35ed32ce2b3d')
const cpuReport = JSON.parse(await readFile(path.join(shadeDir, 'shadenet-cpu-report.json'), 'utf8'))
const depthReport = JSON.parse(await readFile(path.join(depthDir, 'model-cpu-report.json'), 'utf8'))
const ids = { portrait: 'portrait-hair', anime: 'anime-hair', diorama: 'diorama', scene: 'street-text' }
const fixtures = await Promise.all(cpuReport.samples.map(async sample => {
  const id = ids[sample.name]
  const depth = depthReport.samples.find(item => item.id === id && item.model === 'da3')
  const files = [sample.source, path.relative(root, path.join(shadeDir, `${sample.name}-input.f32`)), path.relative(root, path.join(shadeDir, `${sample.name}-output.f32`)), path.relative(root, path.join(depthDir, 'references', `${id}-da3-depth.f32`))]
  return { name: sample.name, id, source: sample.source, depthWidth: depth.depthWidth, depthHeight: depth.depthHeight, hashes: await Promise.all(files.map(async file => ({ file, sha256: await hash(path.join(root, file)) }))) }
}))
const baselineFiles = ['web/logic/relightWebGPU.js', 'web/logic/relightWebGL.js', 'web/logic/relight.js', 'web/logic/depthFx.js']
const baseline = await Promise.all(baselineFiles.map(async file => ({ file, sha256: await hash(path.join(root, file)) })))
const performanceOnly = process.argv.includes('--performance-only')
const materialsOnly = process.argv.includes('--materials-only')
const { chromium } = createRequire(path.join(root, 'tools/promo/package.json'))('playwright-core')
await mkdir(path.join(out, 'renders'), { recursive: true })
const report = { date: '2026-11-29', baseline, fixtures, modelChecks: [], materialAblations: [], performance: [], errors: [], scope: 'Repository images, no target-light ground truth. Shader timings include CPU preparation, uploads and GPU completion; not input-to-display latency or a SOTA quality ranking. Cached CPU model outputs are explicitly used for material ablations.' }
if (performanceOnly || materialsOnly) {
  const previous = JSON.parse(await readFile(path.join(out, 'browser-report.json'), 'utf8'))
  assert.deepEqual(previous.baseline, baseline, 'Performance resume requires identical renderer sources')
  report.modelChecks = previous.modelChecks
  if (performanceOnly) report.materialAblations = previous.materialAblations
  if (materialsOnly) report.performance = previous.performance
}
const mounts = { root, shade: shadeDir, depth: depthDir, latest: path.join(out, 'ort-1.31.1/package/dist') }
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  if (url.pathname === '/') { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><title>Isolated relight experiment</title>'); return }
  const [, mount, ...segments] = decodeURIComponent(url.pathname).split('/')
  const base = mounts[mount]
  if (!base) { res.writeHead(404); res.end(); return }
  const file = path.resolve(base, segments.join('/'))
  if (!file.startsWith(`${base}${path.sep}`) || !existsSync(file)) { res.writeHead(404); res.end(); return }
  res.setHeader('Content-Type', ({ '.mjs': 'text/javascript', '.js': 'text/javascript', '.wasm': 'application/wasm', '.json': 'application/json', '.webp': 'image/webp', '.png': 'image/png' })[path.extname(file)] || 'application/octet-stream')
  createReadStream(file).pipe(res)
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
let browser
const persist = () => writeFile(path.join(out, 'browser-report.json'), JSON.stringify(report, null, 2))
try {
  const executablePath = [process.env.IMAGEN_BROWSER, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].filter(Boolean).find(existsSync)
  assert.ok(executablePath, 'Installed browser required')
  browser = await chromium.launch({ executablePath, headless: true })
  report.browser = browser.version()
  const newPage = async () => {
    const page = await browser.newPage()
    page.setDefaultTimeout(120000)
    await page.goto(`http://127.0.0.1:${server.address().port}`)
    return page
  }
  let page = await newPage()
  report.adapter = await page.evaluate(async () => { const adapter = await navigator.gpu?.requestAdapter(); return adapter ? { vendor: adapter.info.vendor, architecture: adapter.info.architecture, device: adapter.info.device, description: adapter.info.description } : null })
  await page.close()
  // Separate pages keep different ORT releases and their GPU devices isolated.
  for (const runtime of performanceOnly || materialsOnly ? [] : [{ version: '1.22.0', base: '/root/node_modules/onnxruntime-web/dist/', names: ['portrait'] }, { version: '1.31.1', base: '/latest/', names: fixtures.map(f => f.name) }]) {
    page = await newPage()
    const result = await page.evaluate(async runtime => {
      const ort = await import(`${runtime.base}ort.webgpu.bundle.min.mjs`)
      ort.env.wasm.wasmPaths = `${location.origin}${runtime.base}`
      ort.env.wasm.numThreads = 1; ort.env.wasm.proxy = false
      let session
      const start = performance.now()
      try {
        session = await ort.InferenceSession.create('/shade/shadenet5_mix_refined.onnx', { executionProviders: ['webgpu'] })
        const sessionMs = performance.now() - start
        const samples = []
        for (const name of runtime.names) {
          const input = new Float32Array(await (await fetch(`/shade/${name}-input.f32`)).arrayBuffer())
          const reference = new Float32Array(await (await fetch(`/shade/${name}-output.f32`)).arrayBuffer())
          let output, times = []
          for (let i = 0; i < 3; i++) {
            const t = performance.now()
            const values = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, 448, 448]) })
            output = values[session.outputNames[0]]; times.push(performance.now() - t)
          }
          const data = output.data
          let error = 0, maxError = 0, finite = 0
          const channels = []
          for (let c = 0; c < 7; c++) {
            let sum = 0, square = 0, delta = 0
            for (let j = 0; j < 448 * 448; j++) {
              const i = c * 448 * 448 + j
              const d = Math.abs(data[i] - reference[i]); error += d; delta += d
              maxError = Math.max(maxError, d); if (Number.isFinite(data[i])) finite++
              sum += reference[i]; square += reference[i] ** 2
            }
            const mean = sum / (448 * 448), std = Math.sqrt(Math.max(0, square / (448 * 448) - mean ** 2))
            channels.push({ channel: c, mae: delta / (448 * 448), relativeMae: delta / (448 * 448) / Math.max(std, 1e-8) })
          }
          samples.push({ name, times, dims: output.dims, mae: error / reference.length, maxError, finiteFraction: finite / reference.length, channels, pass: data.length === reference.length && finite === reference.length && channels.every(c => c.relativeMae < 0.01) })
        }
        return { version: runtime.version, ep: 'webgpu', sessionMs, samples, pass: samples.every(s => s.pass) }
      } catch (error) { return { version: runtime.version, ep: 'webgpu', pass: false, error: String(error.stack || error) } }
      finally { await session?.release() }
    }, runtime)
    report.modelChecks.push(result)
    console.log(JSON.stringify({ phase: 'model', version: runtime.version, pass: result.pass, error: result.error, samples: result.samples?.map(s => ({ name: s.name, mae: s.mae, ms: s.times[1] })) }))
    await persist(); await page.close()
  }
  for (const fixture of performanceOnly ? fixtures.filter(f => f.name === 'portrait') : fixtures) {
    page = await newPage()
    const result = await page.evaluate(async fixture => {
      const fx = await import('/root/web/logic/depthFx.js')
      const gpu = await import('/root/web/logic/relightWebGPU.js')
      const sourceBitmap = await createImageBitmap(await (await fetch(`/root/${fixture.source}`)).blob())
      const canvas = new OffscreenCanvas(sourceBitmap.width, sourceBitmap.height)
      canvas.getContext('2d').drawImage(sourceBitmap, 0, 0); sourceBitmap.close()
      const full = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height)
      const raw = new Float32Array(await (await fetch(`/shade/${fixture.name}-output.f32`)).arrayBuffer())
      const scale = 448 / Math.max(full.width, full.height), w = Math.round(full.width * scale), h = Math.round(full.height * scale)
      const left = Math.floor((448 - w) / 2), top = Math.floor((448 - h) / 2)
      const map = channels => {
        const data = new Uint8ClampedArray(w * h * 4)
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4
          for (let c = 0; c < 3; c++) data[i + c] = Math.round((raw[channels[c] * 448 * 448 + (y + top) * 448 + x + left] + 1) * 127.5)
          data[i + 3] = 255
        }
        return { width: w, height: h, data }
      }
      const albedo = map([0, 1, 2]), normal = map([4, 5, 6])
      const fit = (pixels, target) => {
        const input = new OffscreenCanvas(pixels.width, pixels.height)
        input.getContext('2d').putImageData(new ImageData(pixels.data, pixels.width, pixels.height), 0, 0)
        const output = new OffscreenCanvas(target.width, target.height)
        output.getContext('2d').drawImage(input, 0, 0, target.width, target.height)
        return output.getContext('2d').getImageData(0, 0, target.width, target.height)
      }
      const depth = { width: fixture.depthWidth, height: fixture.depthHeight, data: new Float32Array(await (await fetch(`/depth/references/${fixture.id}-da3-depth.f32`)).arrayBuffer()) }
      const encode = pixels => { const c = document.createElement('canvas'); c.width = pixels.width; c.height = pixels.height; c.getContext('2d').putImageData(new ImageData(pixels.data, pixels.width, pixels.height), 0, 0); return c.toDataURL('image/png') }
      const target = fx.resizePixels(full, 640)
      const images = { source: encode(target), albedo: encode(fit(albedo, target)), normal: encode(fit(normal, target)) }
      const variants = fixture.performanceOnly ? [] : [{ name: 'fast', a: false, n: false }, { name: 'gain-only', a: false, n: false, gain: true }, { name: 'albedo-only', a: true, n: false }, { name: 'normal-only', a: false, n: true }, { name: 'albedo-normal', a: true, n: true }, { name: 'albedo-normal-no-bump', a: true, n: true, bump: 0 }, { name: 'albedo-normal-gi', a: true, n: true, gi: true }]
      const rows = [], timings = []
      for (const direction of [{ name: 'right', x: 0.86 }, { name: 'left', x: 0.14 }]) for (const variant of variants) {
        const source = fx.resizePixels(full, 640)
        const options = { lightX: direction.x, lightY: 0.28, lightZ: 0.22, intensity: 1.35, color: '#FFF4E0', rim: 0.3, ambient: 0.32, shadow: 0.85, gi: variant.gi || false, detailBump: variant.bump ?? 0.28, hasPbrNormal: variant.n || variant.gain || false, ...(variant.a ? { albedo: fit(albedo, source) } : {}), ...(variant.n ? { normal: fit(normal, source) } : {}), readPixels: true }
        const t = performance.now(), rendered = await gpu.renderPhysicalRelightWebGPU(source, depth, options)
        if (!rendered?.pixels) throw new Error(`GPU renderer failed: ${variant.name}`)
        const ms = performance.now() - t
        images[direction.name === 'right' ? variant.name : `left-${variant.name}`] = encode(rendered.pixels)
        let clipped = 0, luminance = 0
        for (let i = 0; i < rendered.pixels.data.length; i += 4) {
          const [r, g, b] = rendered.pixels.data.subarray(i, i + 3)
          if (Math.max(r, g, b) >= 254) clipped++
          luminance += (r * 0.2126 + g * 0.7152 + b * 0.0722) / 255
        }
        rows.push({ variant: variant.name, direction: direction.name, width: source.width, height: source.height, materialWidth: variant.a || variant.n ? source.width : null, materialHeight: variant.a || variant.n ? source.height : null, readbackMs: ms, clippedFraction: clipped / (source.width * source.height), meanLuma: luminance / (source.width * source.height), options: { lightX: options.lightX, lightY: options.lightY, lightZ: options.lightZ, hasPbrNormal: options.hasPbrNormal, detailBump: options.detailBump, gi: options.gi } })
      }
      // Same picture and parameters; test the three prospective preview resolutions.
      if (fixture.name === 'portrait' && !fixture.materialsOnly) for (const edge of [512, 768, 1024]) for (const gi of [false, true]) for (const cachedNormal of [true, false]) {
        const ratio = edge / Math.max(full.width, full.height)
        const source = fit(full, { width: Math.round(full.width * ratio), height: Math.round(full.height * ratio) })
        const field = fx.resizeDepth(depth, source.width, source.height)
        const prepareStart = performance.now(), preparedNormal = fx.normalPixelsFromDepth(field), normalPrepareMs = performance.now() - prepareStart
        const times = []
        for (let i = 0; i < 24; i++) {
          const t = performance.now()
          const frame = await gpu.renderPhysicalRelightWebGPU(source, field, { lightX: 0.15 + 0.7 * i / 23, lightY: 0.28, lightZ: 0.22, gi, ...(cachedNormal ? { normal: preparedNormal } : {}) })
          if (!frame?.canvas) throw new Error(`GPU preview failed: ${edge}/${gi}`)
          times.push(performance.now() - t)
        }
        const warm = times.slice(4).sort((a, b) => a - b)
        timings.push({ edge, gi, cachedNormal, normalPrepareMs, width: source.width, height: source.height, sourceWidth: full.width, sourceHeight: full.height, resampledForPerformance: edge > Math.max(full.width, full.height), discardedWarmupFrames: 4, frames: 20, medianMs: (warm[9] + warm[10]) / 2, p95Ms: warm[18], times })
      }
      return { name: fixture.name, rows, timings, images }
    }, { ...fixture, performanceOnly, materialsOnly })
    if (!performanceOnly) {
      for (const [name, data] of Object.entries(result.images)) await writeFile(path.join(out, 'renders', `${fixture.name}-${name}.png`), Buffer.from(data.split(',')[1], 'base64'))
      report.materialAblations.push({ name: fixture.name, rows: result.rows })
    }
    report.performance.push(...result.timings)
    console.log(JSON.stringify({ phase: 'materials', name: fixture.name, variants: result.rows.length, timings: result.timings.map(t => ({ edge: t.edge, gi: t.gi, cachedNormal: t.cachedNormal, medianMs: t.medianMs, p95Ms: t.p95Ms })) }))
    await persist(); await page.close()
  }
  for (const entry of baseline) assert.equal(await hash(path.join(root, entry.file)), entry.sha256, `Concurrent source edit during probe: ${entry.file}`)
} catch (error) { report.errors.push(String(error.stack || error)); process.exitCode = 1 }
finally { await persist(); await browser?.close(); await new Promise(resolve => server.close(resolve)) }

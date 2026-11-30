/** Geometry, shader and compositing diagnostics. All shader edits stay in the research directory. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const out = path.join(root, '.tmp/relight-normal-diagnostics-2026-11-29')
const prepared = JSON.parse(await readFile(path.join(out, 'prepared.json'), 'utf8'))
const lotusReport = existsSync(path.join(out, 'lotus-report.json')) ? JSON.parse(await readFile(path.join(out, 'lotus-report.json'), 'utf8')) : null
const detailAlbedoReport = existsSync(path.join(out, 'detail-albedo-report.json')) ? JSON.parse(await readFile(path.join(out, 'detail-albedo-report.json'), 'utf8')) : null
if (lotusReport) {
  for (const sample of lotusReport.samples) {
    assert.equal(digestFile(await readFile(path.join(out, sample.file))), sample.sha256)
  }
}
function digestFile(value) { return createHash('sha256').update(value).digest('hex') }
const sourceFile = 'web/logic/relightWebGPU.js'
const original = await readFile(path.join(root, sourceFile), 'utf8')
const digest = value => createHash('sha256').update(value).digest('hex')
const originalHash = digest(original)
const baseline = JSON.parse(await readFile(path.join(root, '.tmp/relight-research-2026-11-29/browser-report.json'), 'utf8'))
assert.equal(originalHash, baseline.baseline.find(row => row.file === sourceFile).sha256, 'Renderer changed since the previous experiment')
await mkdir(path.join(out, 'renderers'), { recursive: true })
await mkdir(path.join(out, 'renders'), { recursive: true })
const substitute = (code, before, after) => { assert.ok(code.includes(before), `Diagnostic patch missing source: ${before}`); return code.replace(before, after) }
const rendererVariants = {}
for (const mode of ['original', 'no-specular', 'direct-diffuse']) {
  let code = original.replace("from './depthFx.js'", "from '/root/web/logic/depthFx.js'")
  if (mode !== 'original') code = substitute(code, 'let specGain = select(0.50, 1.0, hasPbr);', 'let specGain: f32 = 0.0;')
  if (mode === 'direct-diffuse') {
    code = substitute(code, 'let ao = sao.y;', 'let ao: f32 = 1.0;')
    code = substitute(code, 'let linearOut = directKey + fillContrib + rimContrib + ambientContrib + emissiveContrib;', 'let linearOut = directKey + ambientContrib;')
  }
  const filename = `${mode}.js`
  await writeFile(path.join(out, 'renderers', filename), code)
  rendererVariants[mode] = { file: filename, sha256: digest(code) }
}
const { chromium } = createRequire(path.join(root, 'tools/promo/package.json'))('playwright-core')
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  if (url.pathname === '/') { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><title>Normal diagnostic</title>'); return }
  const [, mount, ...rest] = decodeURIComponent(url.pathname).split('/')
  const base = mount === 'root' ? root : mount === 'out' ? out : null
  if (!base) { res.writeHead(404); res.end(); return }
  const file = path.resolve(base, rest.join('/'))
  if (!file.startsWith(`${base}${path.sep}`) || !existsSync(file)) { res.writeHead(404); res.end(); return }
  res.setHeader('Content-Type', ({ '.js': 'text/javascript', '.mjs': 'text/javascript', '.png': 'image/png', '.webp': 'image/webp' })[path.extname(file)] || 'application/octet-stream')
  createReadStream(file).pipe(res)
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const report = { sourceFile, originalHash, rendererVariants, prepared, lotusReport, detailAlbedoReport, shaderChecks: [], real: [], errors: [], scope: 'Research variants; no production shader changes. Synthetic shading has an independent analytic expected result; real image variants have no target ground truth.' }
let browser
try {
  const executablePath = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync)
  browser = await chromium.launch({ executablePath, headless: true })
  report.browser = browser.version()
  const page = await browser.newPage()
  await page.goto(`http://127.0.0.1:${server.address().port}`)
  await page.evaluate(async () => {
    const [fx, original, diffuse, noSpec] = await Promise.all([
      import('/root/web/logic/depthFx.js'), import('/out/renderers/original.js'),
      import('/out/renderers/direct-diffuse.js'), import('/out/renderers/no-specular.js'),
    ])
    const encode = pixels => { const c = document.createElement('canvas'); c.width = pixels.width; c.height = pixels.height; c.getContext('2d').putImageData(new ImageData(pixels.data, pixels.width, pixels.height), 0, 0); return c.toDataURL('image/png') }
    const image = async url => { const b = await createImageBitmap(await (await fetch(url)).blob()); const c = new OffscreenCanvas(b.width, b.height); c.getContext('2d').drawImage(b, 0, 0); b.close(); return c.getContext('2d').getImageData(0, 0, c.width, c.height) }
    const resize = (pixels, width, height) => { const c = new OffscreenCanvas(pixels.width, pixels.height); c.getContext('2d').putImageData(new ImageData(pixels.data, pixels.width, pixels.height), 0, 0); const o = new OffscreenCanvas(width, height); o.getContext('2d').drawImage(c, 0, 0, width, height); return o.getContext('2d').getImageData(0, 0, width, height) }
    const uniform = (width, height, color) => { const data = new Uint8ClampedArray(width * height * 4); for (let i = 0; i < data.length; i += 4) data.set([...color, 255], i); return { width, height, data } }
    window.probe = { fx, renderers: { original, 'direct-diffuse': diffuse, 'no-specular': noSpec }, encode, image, resize, uniform }
  })
  // Independent expected Lambert-style wrapped shading for constant normal planes.
  report.shaderChecks = await page.evaluate(async () => {
    const { renderers, uniform } = window.probe
    const width = 96, height = 80, source = uniform(width, height, [128, 128, 128])
    const depth = { width, height, data: new Float32Array(width * height).fill(0.35) }
    const checks = []
    for (const vector of [[0, 0, 1], [.6, 0, .8], [0, .6, .8]]) for (const light of [[.14, .28], [.86, .72]]) {
      const bytes = vector.map(value => Math.round((value + 1) * 127.5))
      const normal = uniform(width, height, bytes)
      const n = bytes.map(v => v / 127.5 - 1), len = Math.hypot(...n), N = n.map(v => v / len)
      const result = await renderers['direct-diffuse'].renderPhysicalRelightWebGPU(source, depth, { normal, hasPbrNormal: true, color: '#ffffff', intensity: 1.35, ambient: .32, lightX: light[0], lightY: light[1], lightZ: .22, detailBump: 0, shadow: 0, rim: 0, gi: false, readPixels: true })
      if (!result?.pixels) throw new Error('Analytic shader failed')
      let mae = 0, maximum = 0
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const uv = [(x + .5) / width, (y + .5) / height]
        const delta = [(light[0] - uv[0]) * width / height, -(light[1] - uv[1]), (.22 + .35) * .55]
        const dist = Math.hypot(...delta), L = delta.map(v => v / dist)
        const ndl = Math.max(0, Math.min(1, (N.reduce((sum, v, c) => sum + v * L[c], 0) + .2) / 1.2))
        const H = [L[0], L[1], L[2] + 1], hl = Math.hypot(...H), hdv = H[2] / hl
        const fresnel = .04 + .96 * (1 - hdv) ** 5
        const albedo = (128 / 255) ** 2.2
        const linear = (1 - fresnel) * albedo * ndl * 1.35 / (1 + dist * dist * .65) + albedo * .32 ** 1.6 * (.9 + .35 * .15)
        const mapped = linear <= .82 ? linear : .82 + (linear - .82) / (1 + (linear - .82) * 1.45)
        const expected = Math.max(0, Math.min(255, Math.round(mapped ** (1 / 2.2) * 255)))
        const actual = result.pixels.data[(y * width + x) * 4]
        const error = Math.abs(actual - expected); mae += error; maximum = Math.max(maximum, error)
      }
      checks.push({ vector, light, maeByte: mae / (width * height), maxByteError: maximum, pass: maximum <= 1 })
    }
    return checks
  })
  assert.ok(report.shaderChecks.every(check => check.pass), 'Independent analytic normal-axis/shading test failed')
  console.log(JSON.stringify({ phase: 'analytic', checks: report.shaderChecks }))
  for (const fixture of prepared.fixtures) {
    const result = await page.evaluate(async fixture => {
      const { fx, renderers, encode, image, resize, uniform } = window.probe
      const source = fx.resizePixels(await image(`/root/${fixture.source}`), 640)
      const width = source.width, height = source.height
      const depth = fx.resizeDepth({ width: fixture.depthWidth, height: fixture.depthHeight, data: new Float32Array(await (await fetch(`/root/.tmp/spatial-e0-e2-2026-11-27/references/${fixture.id}-da3-depth.f32`)).arrayBuffer()) }, width, height)
      const depthNormal = fx.normalPixelsFromDepth(depth)
      const mapPixels = (values, mapWidth = fixture.mapWidth, mapHeight = fixture.mapHeight, signs = [1, 1, 1]) => { const data = new Uint8ClampedArray(mapWidth * mapHeight * 4); for (let i = 0; i < values.length / 3; i++) { for (let c = 0; c < 3; c++) data[i * 4 + c] = Math.round((values[i * 3 + c] * signs[c] + 1) * 127.5); data[i * 4 + 3] = 255 }; return resize({ width: mapWidth, height: mapHeight, data }, width, height) }
      const normals = {}
      for (const variant of fixture.maps) normals[variant.name] = mapPixels(new Float32Array(await (await fetch(`/out/${variant.file}`)).arrayBuffer()))
      const blend = (a, b, amount) => { const data = new Uint8ClampedArray(a.data.length); for (let i = 0; i < data.length; i += 4) { const v = [0, 1, 2].map(c => (a.data[i + c] / 127.5 - 1) * (1 - amount) + (b.data[i + c] / 127.5 - 1) * amount); const length = Math.hypot(...v) || 1; for (let c = 0; c < 3; c++) data[i + c] = (v[c] / length + 1) * 127.5; data[i + 3] = 255 }; return { width, height, data } }
      const guardedNormal = blend(depthNormal, normals.gaussian, .5)
      const lotusChecks = []
      for (const sample of fixture.lotusSamples || []) {
        const raw = new Float32Array(await (await fetch(`/out/${sample.file}`)).arrayBuffer())
        for (const [label, signs] of [['native', [1, 1, 1]], ['flip-x', [-1, 1, 1]], ['flip-y', [1, -1, 1]], ['flip-xy', [-1, -1, 1]]]) {
          const normal = mapPixels(raw, sample.width, sample.height, signs)
          normals[`lotus-${sample.resolution}-${label}`] = normal
          let sumDot = 0, count = 0, xDot = 0, yDot = 0
          for (let i = 0; i < normal.data.length; i += 4) {
            const a = [0, 1, 2].map(c => normal.data[i + c] / 127.5 - 1)
            const b = [0, 1, 2].map(c => depthNormal.data[i + c] / 127.5 - 1)
            // Restrict to informative smooth visible depth slopes; not a quality oracle.
            const slope = Math.hypot(b[0], b[1])
            if (slope < .015 || slope > .3) continue
            const lenA = Math.hypot(...a), lenB = Math.hypot(...b)
            sumDot += a.reduce((sum, v, c) => sum + v * b[c], 0) / (lenA * lenB)
            xDot += a[0] * b[0]; yDot += a[1] * b[1]; count++
          }
          lotusChecks.push({ resolution: sample.resolution, convention: label, smoothDepthAgreement: sumDot / Math.max(1, count), meanXProduct: xDot / Math.max(1, count), meanYProduct: yDot / Math.max(1, count), samples: count, scope: 'Diagnostic agreement with approximate depth normals, not measured normal accuracy' })
        }
      }
      const gray = uniform(width, height, [160, 160, 160])
      const detailAlbedo = fixture.detailAlbedo ? resize(await image(`/out/${fixture.detailAlbedo.file}`), width, height) : null
      const common = { lightY: .28, lightZ: .22, intensity: 1.35, color: '#FFF4E0', rim: .3, ambient: .32, shadow: .85, gi: false, readPixels: true }
      const variants = [
        { name: 'baseline', normal: depthNormal, hasPbrNormal: false },
        { name: 'raw', normal: normals.raw, hasPbrNormal: true },
        { name: 'raw-no-bump', normal: normals.raw, hasPbrNormal: true, detailBump: 0 },
        { name: 'raw-conservative', normal: normals.raw, hasPbrNormal: false, detailBump: 0 },
        { name: 'raw-no-specular', normal: normals.raw, hasPbrNormal: true, detailBump: 0, renderer: 'no-specular' },
        { name: 'raw-diffuse-only', normal: normals.raw, hasPbrNormal: true, detailBump: 0, shadow: 0, renderer: 'direct-diffuse' },
        { name: 'smooth', normal: normals.gaussian, hasPbrNormal: true, detailBump: 0 },
        { name: 'mirror-tta', normal: normals['mirror-tta'], hasPbrNormal: true, detailBump: 0 },
        { name: 'guarded', normal: guardedNormal, hasPbrNormal: false, detailBump: 0, rim: 0 },
        { name: 'clay-raw', normal: normals.raw, hasPbrNormal: true, detailBump: 0, rim: 0, shadow: 0, albedo: gray, source: gray, renderer: 'direct-diffuse', color: '#ffffff' },
        { name: 'clay-smooth', normal: normals.gaussian, hasPbrNormal: true, detailBump: 0, rim: 0, shadow: 0, albedo: gray, source: gray, renderer: 'direct-diffuse', color: '#ffffff' },
      ]
      if (normals['lotus-512-flip-x']) {
        const lotus = normals['lotus-512-flip-x']
        variants.push(
          { name: 'lotus-native', normal: normals['lotus-512-native'], hasPbrNormal: true, detailBump: 0, rim: 0 },
          { name: 'lotus', normal: lotus, hasPbrNormal: true, detailBump: 0, rim: 0 },
          { name: 'lotus-conservative', normal: lotus, hasPbrNormal: false, detailBump: 0, rim: 0 },
          { name: 'lotus-guarded', normal: blend(depthNormal, lotus, .6), hasPbrNormal: false, detailBump: 0, rim: 0 },
          { name: 'clay-lotus', normal: lotus, hasPbrNormal: true, detailBump: 0, rim: 0, shadow: 0, albedo: gray, source: gray, renderer: 'direct-diffuse', color: '#ffffff' },
        )
        if (detailAlbedo) variants.push(
          { name: 'detail-albedo-lotus', normal: lotus, hasPbrNormal: false, detailBump: 0, rim: 0, albedo: detailAlbedo },
          { name: 'detail-albedo-depth', normal: depthNormal, hasPbrNormal: false, detailBump: 0, rim: 0, albedo: detailAlbedo },
        )
      }
      const images = { source: encode(source) }, rows = []
      const pixels = {}
      for (const direction of [{ name: 'right', x: .86 }, { name: 'left', x: .14 }]) {
        for (const variant of variants) {
          const { name, renderer = 'original', source: input = source, ...settings } = variant
          const started = performance.now()
          const result = await renderers[renderer].renderPhysicalRelightWebGPU(input, depth, { ...common, lightX: direction.x, ...settings })
          if (!result?.pixels) throw new Error(`Renderer failed: ${fixture.name}/${name}`)
          const ms = performance.now() - started
          pixels[`${direction.name}-${name}`] = result.pixels
          images[`${direction.name}-${name}`] = encode(result.pixels)
          rows.push({ name, direction: direction.name, renderer, ms })
        }
        // Relative shading preserves the source texture, changes only illumination.
        // It deliberately retains pre-existing hard shadows: this is an approximation.
        for (const variant of [
          { name: 'relative', normal: guardedNormal, base: source },
          ...(normals['lotus-512-flip-x'] ? [{ name: 'relative-lotus', normal: blend(depthNormal, normals['lotus-512-flip-x'], .6), base: source }] : []),
          ...(normals['lotus-512-flip-x'] && detailAlbedo ? [{ name: 'detail-relative-lotus', normal: blend(depthNormal, normals['lotus-512-flip-x'], .6), base: detailAlbedo }] : []),
        ]) {
          const neutral = await renderers['direct-diffuse'].renderPhysicalRelightWebGPU(gray, depth, { ...common, lightX: .5, lightY: .5, lightZ: 1.2, normal: variant.normal, detailBump: 0, hasPbrNormal: false, color: '#ffffff', shadow: 0, rim: 0 })
          const target = await renderers['direct-diffuse'].renderPhysicalRelightWebGPU(gray, depth, { ...common, lightX: direction.x, normal: variant.normal, detailBump: 0, hasPbrNormal: false, color: '#ffffff', shadow: 0, rim: 0 })
          if (!neutral?.pixels || !target?.pixels) throw new Error('Relative shading failed')
          const data = new Uint8ClampedArray(variant.base.data)
          let minGain = Infinity, maxGain = -Infinity
          for (let i = 0; i < data.length; i += 4) {
            const ratio = Math.max(.65, Math.min(1.45, ((target.pixels.data[i] + 1) / (neutral.pixels.data[i] + 1)) ** 2.2))
            const gain = 1 + (ratio - 1) * .65
            minGain = Math.min(minGain, gain); maxGain = Math.max(maxGain, gain)
            for (let c = 0; c < 3; c++) data[i + c] = Math.min(255, Math.round(((variant.base.data[i + c] / 255) ** 2.2 * gain) ** (1 / 2.2) * 255))
          }
          images[`${direction.name}-${variant.name}`] = encode({ width, height, data })
          rows.push({ name: variant.name, direction: direction.name, minGain, maxGain, caveat: 'Bounded neutral-reference modulation, not recovered source illumination or de-lighting' })
        }
      }
      // Reproduce the prior raw-normal image before accepting any diagnostic finding.
      const previous = await image(`/root/.tmp/relight-research-2026-11-29/renders/${fixture.name}-normal-only.png`)
      const current = pixels['right-raw']
      let reproductionMae = 0, maxError = 0
      for (let i = 0; i < current.data.length; i++) { const error = Math.abs(current.data[i] - previous.data[i]); reproductionMae += error; maxError = Math.max(maxError, error) }
      return { name: fixture.name, rows, lotusChecks, reproductionMae: reproductionMae / current.data.length, reproductionMaxError: maxError, images }
    }, { ...fixture, lotusSamples: lotusReport?.samples.filter(row => row.name === fixture.name) || [], detailAlbedo: detailAlbedoReport?.rows.find(row => row.name === fixture.name) })
    assert.ok(result.reproductionMae < .05, `Prior image not reproduced: ${fixture.name}/${result.reproductionMae}`)
    for (const [name, data] of Object.entries(result.images)) await writeFile(path.join(out, 'renders', `${fixture.name}-${name}.png`), Buffer.from(data.split(',')[1], 'base64'))
    delete result.images
    report.real.push(result)
    console.log(JSON.stringify({ phase: 'real', name: result.name, variants: result.rows.length, reproductionMae: result.reproductionMae }))
  }
  assert.equal(digest(await readFile(path.join(root, sourceFile))), originalHash, 'Production renderer was edited during the experiment')
} catch (error) { report.errors.push(String(error.stack || error)); process.exitCode = 1 }
finally { await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2)); await browser?.close(); await new Promise(resolve => server.close(resolve)) }

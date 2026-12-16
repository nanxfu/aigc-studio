import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { JobQueue } from '../server/jobs/queue.js'
import { inspectLoraUrl } from '../server/local-gpu/lora-reader.js'
import {
  createLocalLoraStore,
  ensureLocalLora,
  loraAuthHeaderFor,
} from '../server/local-gpu/loras.js'
import { httpStream } from '../server/net-stream.js'
import { buildSaladContainerSpec } from '../server/providers/salad.js'
import { normalizeLoraSpec, styleLoraCompatibility } from '../shared/game-styles.js'
import { PRESETS } from '../shared/models.js'
import { buildImageToolBody } from '../web/logic/imageTool.js'
import { createFakeContext } from './helpers/fake-context.mjs'
import { createMaskPng } from './helpers/image-fixture.mjs'

const root = await mkdtemp(join(tmpdir(), 'aigc-lora-loop-'))
try {
  const store = createLocalLoraStore({ root, modelsDir: () => root })
  const header = Buffer.from(
    JSON.stringify({
      'lora_unet_test.lora_down.weight': { dtype: 'F32', shape: [1], data_offsets: [0, 4] },
    }),
  )
  const size = Buffer.alloc(8)
  size.writeBigUInt64LE(BigInt(header.length))
  const file = join(root, 'skin.safetensors')
  await writeFile(file, Buffer.concat([size, header, Buffer.alloc(4)]))
  const imported = await store.importFile({
    path: file,
    family: 'sdxl',
    basePresetId: 'realvisxl-lightning',
  })
  await rm(file)
  assert.match(imported.assetId, /^[a-f0-9]{64}$/)
  // 读卡器第 1 层：导入时从文件头生成能力卡（这里只含 LoRA 张量、无 metadata）。
  assert.equal(imported.card.ok, true)
  assert.equal(imported.family, 'sdxl')
  assert.equal(imported.card.triggers.length, 0, '无 ss_tag_frequency 时不编造触发词')
  assert.deepEqual(imported.weightRange, { min: 0.5, max: 0.9 })
  const result = await ensureLocalLora(imported, { loraDir: join(root, 'engine-loras'), store })
  assert.ok(result.downloaded)
  assert.ok((await readFile(result.absolutePath)).length > 4)
  assert.equal(
    (await ensureLocalLora(imported, { loraDir: join(root, 'engine-loras'), store })).downloaded,
    false,
  )
  const realvis = PRESETS.find((p) => p.id === 'realvisxl-lightning')
  const wai = PRESETS.find((p) => p.id === 'wai-nsfw-illustrious')
  const flux2 = PRESETS.find((p) => p.id === 'flux2-klein-4b')
  assert.equal(styleLoraCompatibility(imported, realvis, 'local-gpu').ok, true)
  assert.equal(
    styleLoraCompatibility(imported, wai, 'local-gpu', 'quality').ok,
    true,
    '同家族自定义 LoRA 允许跨 SDXL 底座与档位复用',
  )
  const familyMismatch = styleLoraCompatibility(imported, flux2, 'local-gpu')
  assert.equal(familyMismatch.ok, false)
  assert.equal(familyMismatch.reason, 'family')
  assert.equal(familyMismatch.expectedFamily, 'sdxl')
  assert.equal(familyMismatch.actualFamily, 'flux2')
  assert.equal(styleLoraCompatibility(imported, realvis, 'salad').reason, 'local')
  assert.equal(styleLoraCompatibility(imported, realvis, 'cloud-api').reason, 'provider')
  assert.equal(
    styleLoraCompatibility(
      { id: 'custom', source: 'hf', repo: '', weight: '', family: 'sdxl' },
      realvis,
      'local-gpu',
    ).reason,
    'incomplete',
  )
  assert.equal(
    styleLoraCompatibility(
      { id: 'custom', source: 'hf', repo: '', weight: '', family: 'sdxl' },
      flux2,
      'local-gpu',
    ).reason,
    'incomplete',
    '未填写来源的自定义 LoRA 草稿不应误报底座家族不匹配',
  )
  assert.equal(
    styleLoraCompatibility({ id: 'custom', source: 'local', family: 'sdxl' }, flux2, 'local-gpu')
      .reason,
    'incomplete',
    '未导入文件的本地 LoRA 草稿不应误报底座家族不匹配',
  )
  const civitaiSpec = {
    id: 'custom',
    source: 'url',
    downloadUrl: 'https://civitai.com/api/download/models/99',
    weight: 'civ.safetensors',
    family: 'sdxl',
    scale: 0.8,
  }
  assert.equal(
    styleLoraCompatibility(civitaiSpec, realvis, 'local-gpu').ok,
    true,
    'Civitai 直链 LoRA 在本机 GPU 直接就绪',
  )
  assert.equal(
    styleLoraCompatibility(civitaiSpec, realvis, 'salad').ok,
    true,
    'Civitai 直链 LoRA 在云端 GPU（Salad/Vast/Colab）直接就绪，无需下载到本机',
  )
  assert.equal(styleLoraCompatibility(civitaiSpec, realvis, 'cloud-api').reason, 'provider')
  const normalizedUrl = normalizeLoraSpec(civitaiSpec)
  assert.equal(normalizedUrl.ok, true)
  assert.equal(normalizedUrl.value.source, 'url')
  assert.equal(normalizedUrl.value.downloadUrl, 'https://civitai.com/api/download/models/99')
  assert.equal(
    styleLoraCompatibility(normalizeLoraSpec('pixel-art').value, realvis, 'local-gpu').ok,
    false,
  )

  // 卡片库持久化 + Civitai URL 下载升级闭环
  const saved = await store.saveCard({
    provider: 'civitai',
    url: 'https://civitai.com/models/99',
    downloadUrl: 'https://civitai.com/api/download/models/99',
    name: 'Civitai Test',
    family: 'sdxl',
    trigger: 'civ_style',
  })
  assert.ok(saved.cards.some((c) => c.url === 'https://civitai.com/models/99' && c.ready === true))
  await assert.rejects(
    store.importFromUrl({ downloadUrl: 'https://evil.example.com/a.safetensors', family: 'sdxl' }),
  )
  const fromUrl = await store.importFromUrl({
    url: 'https://civitai.com/models/99',
    downloadUrl: 'https://civitai.com/api/download/models/99',
    family: 'sdxl',
    name: 'Civitai Test',
    trigger: 'civ_style',
    download: async (_ctx, _url, opts) => {
      const buf = Buffer.concat([size, header, Buffer.alloc(4)])
      await writeFile(opts.destPath, buf)
      return { bytes: buf.length }
    },
  })
  assert.equal(fromUrl.source, 'local')
  assert.equal(fromUrl.trigger, 'civ_style')
  const afterCards = store.listCards()
  assert.equal(
    afterCards.filter(
      (c) =>
        c.sourceUrl === 'https://civitai.com/models/99' ||
        c.url === 'https://civitai.com/models/99',
    ).length,
    1,
  )
  const afterDel = await store.deleteCard(saved.card.cardId)
  assert.ok(Array.isArray(afterDel.cards))
  await writeFile(file, Buffer.from('invalid-file-with-safetensors-extension'))
  await assert.rejects(store.importFile({ path: file, family: 'sdxl' }))
  const baseHeader = Buffer.from(
    JSON.stringify({
      __metadata__: { title: 'HomoSimile LoRA support' },
      'model.diffusion_model.input_blocks.0.weight': {
        dtype: 'F16',
        shape: [1],
        data_offsets: [0, 2],
      },
    }),
  )
  const baseLen = Buffer.alloc(8)
  baseLen.writeBigUInt64LE(BigInt(baseHeader.length))
  const checkpointPath = join(root, 'HomoSimile.safetensors')
  await writeFile(checkpointPath, Buffer.concat([baseLen, baseHeader, Buffer.alloc(2)]))
  await assert.rejects(
    store.importFile({ path: checkpointPath, family: 'sdxl' }),
    /完整底座模型.*不能作为 LoRA 导入/,
  )
  await assert.rejects(
    store.importFromUrl({
      downloadUrl: 'https://civitai.com/api/download/models/3016374',
      family: 'sdxl',
      download: async (_ctx, _url, opts) => {
        const payload = Buffer.concat([baseLen, baseHeader, Buffer.alloc(2)])
        await writeFile(opts.destPath, payload)
        return { bytes: payload.length }
      },
    }),
    /完整底座模型.*不是 LoRA/,
  )
  let headers
  await ensureLocalLora(
    { repo: 'private/style', weight: 'skin.safetensors' },
    {
      loraDir: join(root, 'hf-loras'),
      hfToken: 'hf_test_private',
      download: async (_ctx, _url, opts) => {
        headers = opts.headerResolver ? opts.headerResolver(_url) : opts.headers
        const payload = Buffer.concat([size, header, Buffer.alloc(4)])
        await writeFile(opts.destPath, payload)
        return { bytes: payload.length }
      },
    },
  )
  assert.equal(headers.Authorization, 'Bearer hf_test_private')
  const container = buildSaladContainerSpec({
    groupName: 'test',
    gpu: { id: 'gpu', vramGb: 24 },
    workerToken: 'worker',
    hfToken: 'hf_test_private',
  })
  assert.equal(container.container.environment_variables.HF_TOKEN, 'hf_test_private')
  const mask = createMaskPng(16, 16).toString('base64')
  const body = buildImageToolBody({
    tool: 'inpaint',
    targetPath: 'outputs/source/01.png',
    preset: realvis,
    prompt: 'coat',
    styleLora: imported,
    variantId: 'full',
    steps: 7,
    cfg: 1.5,
    mask: { data: mask, coverage: 0.5 },
  })
  assert.equal(body.lora.assetId, imported.assetId)
  assert.equal(body.variantId, 'full')
  // 固定步数的 Lightning 档位不接受任意步数；LoRA 与蒙版仍原样保留。
  assert.equal(body.steps, realvis.steps)
  assert.ok(body.reference.mask, 'local inpaint must carry both LoRA and mask')
  const fake = createFakeContext(root)
  const queue = new JobQueue({ ctx: fake.ctx, session: {}, defaultPreset: 'sdxl-lightning' })
  const preset = PRESETS.find((p) => p.id === 'sdxl-lightning')
  const style = { repo: 'someone/sdxl-style', weight: 'style.safetensors', scale: 0.6 }
  const payload = queue.taskPayload(
    { id: 'test', params: { lora: style, prompt: 'coat', seed: 1 } },
    preset,
    0,
  )
  assert.deepEqual(payload.pipeline.lora, preset.pipeline.lora, 'acceleration LoRA must survive')
  assert.deepEqual(payload.pipeline.styleLora, style)
  queue.dispose()

  const events = []
  const trackedStore = createLocalLoraStore({
    root,
    onDownloadChange: (snap) => events.push(snap.downloads.map((d) => ({ ...d }))),
  })
  const cancelImport = trackedStore.importFromUrl({
    downloadUrl: 'https://civitai.com/api/download/models/999',
    name: 'Test Civitai LoRA',
    family: 'sdxl',
    download: (_ctx, _url, opts) =>
      new Promise((_resolve, reject) => {
        opts.onProgress?.(512, 1024)
        opts.signal.addEventListener(
          'abort',
          () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
          { once: true },
        )
        trackedStore.cancelDownload()
      }),
  })
  await assert.rejects(cancelImport)
  assert.equal(
    trackedStore.downloadSnapshot().downloads.length,
    0,
    'cancelled download must clear active queue item',
  )
  assert.ok(
    events.some((list) =>
      list.some(
        (d) => d.source === 'civitai' && d.downloadedBytes === 512 && d.totalBytes === 1024,
      ),
    ),
  )

  // Civitai / .red 双域名认证头隔离与读卡回退
  assert.deepEqual(
    loraAuthHeaderFor('https://civitai.com/api/download/models/99', { civitaiApiKey: 'civ_k' }),
    { Authorization: 'Bearer civ_k' },
  )
  assert.deepEqual(
    loraAuthHeaderFor('https://civitai.red/api/download/models/99', { civitaiApiKey: 'civ_k' }),
    { Authorization: 'Bearer civ_k' },
  )
  assert.deepEqual(
    loraAuthHeaderFor('https://cdn.r2.cloudflarestorage.com/bucket/a.safetensors', {
      civitaiApiKey: 'civ_k',
      hfToken: 'hf_k',
    }),
    {},
    '重定向到 R2/S3 时绝不携带 Authorization',
  )

  const seenUrls = []
  const seenAuth = []
  const inspectedRed = await inspectLoraUrl('https://civitai.com/models/123?modelVersionId=456', {
    civitaiApiKey: 'civ_test_secret',
    allowLlm: false,
    fetchImpl: async (url, init = {}) => {
      seenUrls.push(url)
      seenAuth.push(init.headers?.Authorization || '')
      if (url.startsWith('https://civitai.com/')) {
        return { ok: false, status: 404, headers: new Headers() }
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        async json() {
          return {
            id: 456,
            modelId: 123,
            baseModel: 'Flux.1 D',
            trainedWords: ['neon_ink'],
            model: { name: 'Neon Ink', type: 'LORA' },
            files: [
              {
                name: 'neon_ink.safetensors',
                sizeKB: 1024,
                primary: true,
                downloadUrl: 'https://civitai.red/api/download/models/456',
                hashes: { SHA256: 'A'.repeat(64) },
              },
            ],
            images: [],
          }
        },
      }
    },
  })
  assert.equal(inspectedRed.ok, true)
  assert.equal(inspectedRed.sha256, 'a'.repeat(64))
  assert.equal(inspectedRed.trigger, 'neon_ink')
  assert.deepEqual(seenUrls, [
    'https://civitai.com/api/v1/model-versions/456',
    'https://civitai.red/api/v1/model-versions/456',
  ])
  assert.deepEqual(seenAuth, ['Bearer civ_test_secret', 'Bearer civ_test_secret'])

  const rateLimited = await inspectLoraUrl('https://civitai.com/api/download/models/456', {
    allowLlm: false,
    fetchImpl: async () => ({
      ok: false,
      status: 429,
      headers: new Headers({ 'retry-after': '15' }),
    }),
  })
  assert.equal(rateLimited.ok, false)
  assert.equal(rateLimited.reason, 'rate_limited')
  assert.match(rateLimited.message, /15/)

  const authErr = await inspectLoraUrl('https://civitai.com/api/download/models/456', {
    allowLlm: false,
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      headers: new Headers(),
    }),
  })
  assert.equal(authErr.ok, false)
  assert.equal(authErr.reason, 'auth_required')

  // httpStream: redirect strips Authorization + rejectHtml aborts text/html + SHA-256 mismatch cleans .part
  let redirectSawAuth = null
  const mockServer = createServer((req, res) => {
    if (req.url === '/start') {
      res.writeHead(302, { Location: `${mockOrigin}/cdn` })
      res.end()
      return
    }
    if (req.url === '/cdn') {
      redirectSawAuth = req.headers.authorization || null
      const body = Buffer.from('hello-safetensors')
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(body.length),
      })
      res.end(body)
      return
    }
    if (req.url === '/html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<html>login</html>')
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve))
  const mockOrigin = `http://127.0.0.1:${mockServer.address().port}`
  try {
    const destOk = join(root, 'stream-ok.bin')
    const goodHash = createHash('sha256').update('hello-safetensors').digest('hex')
    const receipt = await httpStream(
      { log: { warn() {} } },
      `${mockOrigin}/start`,
      {
        destPath: destOk,
        resume: true,
        headerResolver: (target) =>
          target.includes('/start') ? { Authorization: 'Bearer civ_secret' } : {},
      },
    )
    assert.equal(redirectSawAuth, null, '跨域重定向必须剥离 Authorization')
    assert.equal(receipt.sha256, goodHash)
    assert.equal((await readFile(destOk)).toString('utf8'), 'hello-safetensors')

    await assert.rejects(
      httpStream(
        { log: { warn() {} } },
        `${mockOrigin}/html`,
        { destPath: join(root, 'stream-html.bin'), rejectHtml: true },
      ),
      (err) => err?.htmlPage === true,
    )

    const badSha = '0'.repeat(64)
    const partDest = join(root, `url_${badSha.slice(0, 16)}.safetensors.part`)
    await assert.rejects(
      trackedStore.importFromUrl({
        downloadUrl: 'https://civitai.com/api/download/models/456',
        family: 'sdxl',
        sha256: badSha,
        download: (ctx, _url, opts) => {
          assert.equal(opts.resume, true)
          assert.equal(opts.rejectHtml, true)
          return httpStream(ctx, `${mockOrigin}/cdn`, opts)
        },
      }),
      /SHA-256/,
    )
    await assert.rejects(readFile(partDest), /ENOENT/)
  } finally {
    await new Promise((resolve) => mockServer.close(resolve))
  }

  console.log(
    'PASS local import, moved source, validation, token, inpaint inheritance and acceleration preservation',
  )
} finally {
  await rm(root, { recursive: true, force: true })
}

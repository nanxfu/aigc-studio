import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JobQueue } from '../server/jobs/queue.js'
import { createLocalLoraStore, ensureLocalLora } from '../server/local-gpu/loras.js'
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
        headers = opts.headers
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
  console.log(
    'PASS local import, moved source, validation, token, inpaint inheritance and acceleration preservation',
  )
} finally {
  await rm(root, { recursive: true, force: true })
}

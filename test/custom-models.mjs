import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  CUSTOM_MODEL_ARCHETYPES,
  classifyBaseModelFamily,
  customModelToPreset,
  inferArchetypeFromBaseModel,
  isSafeCustomModelId,
  parseBaseModelUrl,
} from '../shared/custom-models.js'
import { loraFamilyOf } from '../shared/game-styles.js'
import { LORA_FAMILIES } from '../shared/lora-card.js'
import { presetById, registerCustomPresetResolver } from '../shared/models.js'
import {
  registerLocalCustomModelsResolver,
  resolveLocalGpuModel,
} from '../server/local-gpu/config.js'
import {
  createCustomModelStore,
  customModelAuthHeaderFor,
} from '../server/local-gpu/custom-models.js'
import { inferArchetypeFromHeader, inspectCustomBaseModel, inspectLocalModelFile } from '../server/local-gpu/model-reader.js'
import { httpStream } from '../server/net-stream.js'

function makeSafetensorsBuffer(metadata = {}, tensorKeys = ['conditioner.embedders.1.model']) {
  const headerObj = {
    __metadata__: metadata,
    ...Object.fromEntries(tensorKeys.map((k) => [k, { dtype: 'F16', shape: [1], data_offsets: [0, 2] }])),
  }
  const headerBytes = Buffer.from(JSON.stringify(headerObj), 'utf8')
  const lenBuf = Buffer.alloc(8)
  lenBuf.writeBigUInt64LE(BigInt(headerBytes.length), 0)
  return Buffer.concat([lenBuf, headerBytes, Buffer.from([0, 0])])
}

function makeGgufBuffer(hint = 'flux') {
  const magic = Buffer.from('GGUF', 'ascii')
  const ver = Buffer.alloc(4)
  ver.writeUInt32LE(3, 0)
  const rest = Buffer.from(`\x00\x00\x00\x00\x00\x00\x00\x00general.architecture:${hint}`, 'latin1')
  return Buffer.concat([magic, ver, rest])
}

// 1. shared/custom-models.js: URL 解析与架构推断
{
  const civ = parseBaseModelUrl('https://civitai.red/models/12345?modelVersionId=67890')
  assert.equal(civ?.provider, 'civitai')
  assert.equal(civ?.origin, 'https://civitai.red')
  assert.equal(civ?.modelId, '12345')
  assert.equal(civ?.versionId, '67890')

  const hf = parseBaseModelUrl('https://hf-mirror.com/org/repo/resolve/main/model.safetensors')
  assert.equal(hf?.provider, 'huggingface')
  assert.equal(hf?.origin, 'https://hf-mirror.com')
  assert.equal(hf?.file, 'model.safetensors')

  const civVer = parseBaseModelUrl('https://' + 'civitai.com/models/versions/54321')
  assert.equal(civVer?.provider, 'civitai')
  assert.equal(civVer?.versionId, '54321')

  const ms = parseBaseModelUrl('https://modelscope.cn/models/Wan-AI/Wan2.2/resolve/master/wan.safetensors')
  assert.equal(ms?.provider, 'modelscope')
  assert.equal(ms?.file, 'wan.safetensors')

  const msQuery = parseBaseModelUrl('https://' + 'modelscope.cn/models/org/repo/files?file=sub/model.safetensors')
  assert.equal(msQuery?.url, 'https://' + 'modelscope.cn/models/org/repo/resolve/master/sub/model.safetensors')
  assert.equal(msQuery?.file, 'sub/model.safetensors')
  assert.equal(parseBaseModelUrl('https://' + 'modelscope.cn/models/org/repo/files?file=../../secret.safetensors'), null)

  assert.equal(isSafeCustomModelId('../evil'), false)
  assert.equal(isSafeCustomModelId('dir/model'), false)
  assert.equal(isSafeCustomModelId('CON'), false)
  assert.equal(isSafeCustomModelId('civitai-123_wai.v14'), true)

  assert.deepEqual(inferArchetypeFromBaseModel('Illustrious'), { archetype: 'sdxl', subtype: 'Illustrious' })
  assert.deepEqual(inferArchetypeFromBaseModel('Flux.2 D'), { archetype: 'flux2', subtype: 'Flux.2 D' })
  assert.deepEqual(inferArchetypeFromBaseModel('Wan Video 2.2 I2V'), { archetype: 'wan22', subtype: 'Wan Video 2.2 I2V' })

  assert.equal(classifyBaseModelFamily('Flux.1 D').supported, false)
  assert.equal(classifyBaseModelFamily('Flux.1 D').archetype, 'flux1')
  assert.equal(classifyBaseModelFamily('Flux.2 D').supported, true)
  assert.equal(classifyBaseModelFamily('Flux.2 D').archetype, 'flux2')
  assert.equal(classifyBaseModelFamily('SD 1.5').supported, false)
  assert.equal(classifyBaseModelFamily('SD 1.5').archetype, 'sd15')
  assert.equal(classifyBaseModelFamily('SD 3.5').supported, false)
  assert.equal(classifyBaseModelFamily('SD 3.5').archetype, 'sd35')
  assert.equal(classifyBaseModelFamily('Illustrious').archetype, 'sdxl')
  assert.equal(inferArchetypeFromBaseModel('SD 1.5').archetype, 'sd15')
  assert.equal(inferArchetypeFromBaseModel('SD 3.5 Large').archetype, 'sd35')
  // 本地文件头嗅探同样 fail-closed：不得把 SD 1.5 误判为 SDXL
  const sd15Sniff = inferArchetypeFromHeader({
    fileName: 'v1-5-pruned.safetensors',
    metadata: { 'modelspec.architecture': 'stable-diffusion-v1' },
    tensorKeys: ['model.diffusion_model.input_blocks.0.weight', 'cond_stage_model.transformer'],
  })
  assert.equal(sd15Sniff.unsupported, true)
  assert.equal(sd15Sniff.archetype, 'sd15')
  const sd35Sniff = inferArchetypeFromHeader({
    metadata: { 'modelspec.architecture': 'stable-diffusion-3.5-large' },
    tensorKeys: ['joint_blocks.0.x_block.attn.qkv.weight'],
  })
  assert.equal(sd35Sniff.unsupported, true)
  assert.equal(sd35Sniff.archetype, 'sd35')
  const sdxlSniff = inferArchetypeFromHeader({
    metadata: { 'modelspec.architecture': 'sdxl-base/v1' },
    tensorKeys: ['conditioner.embedders.1.model.transformer', 'model.diffusion_model.input_blocks.0.weight'],
  })
  assert.equal(sdxlSniff.unsupported || false, false)
  assert.equal(sdxlSniff.archetype, 'sdxl')

  const sdxlCloudPreset = customModelToPreset({
    id: 'sdxl-cloud',
    name: 'SDXL Cloud',
    archetype: 'sdxl',
    format: 'safetensors',
    sourceType: 'civitai',
    storageMode: 'managed',
    downloadUrl: 'https://' + 'civitai.com/api/download/models/888',
  })
  assert.ok(sdxlCloudPreset.providers.includes('vast'))
  assert.ok(sdxlCloudPreset.providers.includes('local-gpu'))

  const sdxlGgufPreset = customModelToPreset({
    id: 'sdxl-gguf',
    name: 'SDXL GGUF',
    archetype: 'sdxl',
    format: 'gguf',
    sourceType: 'huggingface',
    storageMode: 'managed',
    downloadUrl: 'https://' + 'huggingface.co/org/repo/resolve/main/model.gguf',
  })
  assert.deepEqual(sdxlGgufPreset.providers, ['local-gpu'])

  const fluxCloudPreset = customModelToPreset({
    id: 'flux2-remote',
    name: 'Flux2 Remote',
    archetype: 'flux2',
    format: 'safetensors',
    sourceType: 'huggingface',
    storageMode: 'managed',
    downloadUrl: 'https://' + 'huggingface.co/org/repo/resolve/main/flux2.safetensors',
  })
  assert.deepEqual(fluxCloudPreset.providers, ['local-gpu'])

  const videoPreset = customModelToPreset({
    id: 'wan-custom',
    name: 'My Wan 2.2',
    archetype: 'wan22',
    sourceType: 'civitai',
    storageMode: 'managed',
    downloadUrl: 'https://civitai.com/api/download/models/999',
  })
  assert.equal(videoPreset.id, 'custom:wan-custom')
  assert.equal(videoPreset.mediaType, 'video')
  assert.equal(videoPreset.video?.backend, 'wan22')
  assert.equal(videoPreset.video?.customBackboneUrl, 'https://civitai.com/api/download/models/999')
  assert.equal(videoPreset.loraFamily, 'wan')

  // loraFamily 一致性校验：z-image -> zimage、wan22 -> wan，且与 loraFamilyOf() 一致
  assert.equal(CUSTOM_MODEL_ARCHETYPES['z-image'].loraFamily, 'zimage')
  assert.equal(CUSTOM_MODEL_ARCHETYPES.wan22.loraFamily, 'wan')
  for (const arch of Object.values(CUSTOM_MODEL_ARCHETYPES)) {
    const projected = customModelToPreset({
      id: `consist-${arch.id}`,
      name: `Test ${arch.id}`,
      archetype: arch.id,
      sourceType: 'local',
      localPath: `/tmp/${arch.id}.safetensors`,
    })
    assert.equal(projected.loraFamily, arch.loraFamily)
    assert.equal(loraFamilyOf(projected), arch.loraFamily)
    if (arch.id !== 'qwen') {
      assert.ok(LORA_FAMILIES.includes(arch.loraFamily), `${arch.id}.loraFamily (${arch.loraFamily}) should be in LORA_FAMILIES`)
    }
  }
}

// 2. model-reader.js: Civitai 安全扫描拦截 + .ckpt 拒绝 + HF Range + 本地原地读头
{
  const unsafeRes = await inspectCustomBaseModel(
    { url: 'https://civitai.com/models/111?modelVersionId=222' },
    {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          id: 222,
          modelId: 111,
          name: 'v1',
          baseModel: 'Illustrious',
          model: { type: 'Checkpoint' },
          files: [{ name: 'bad.ckpt', metadata: { format: 'PickleTensor' } }],
        }),
      }),
    },
  ).catch((e) => e)
  assert.equal(unsafeRes.code, 'unsafe_model_format')

  const loraRes = await inspectCustomBaseModel(
    { url: 'https://civitai.com/models/111?modelVersionId=222' },
    {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          id: 222,
          modelId: 111,
          name: 'v1',
          baseModel: 'Illustrious',
          model: { type: 'LORA', name: 'Style LoRA' },
          files: [{ name: 'style.safetensors', metadata: { format: 'SafeTensor' } }],
        }),
      }),
    },
  ).catch((e) => e)
  assert.equal(loraRes.code, 'invalid_model_type')

  const flux1Res = await inspectCustomBaseModel(
    { url: 'https://civitai.com/models/111?modelVersionId=222' },
    {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          id: 222,
          modelId: 111,
          name: 'v1',
          baseModel: 'Flux.1 D',
          model: { type: 'Checkpoint', name: 'My Flux1' },
          files: [{ name: 'flux1.safetensors', pickleScanResult: 'Success', virusScanResult: 'Success', metadata: { format: 'SafeTensor' } }],
        }),
      }),
    },
  ).catch((e) => e)
  assert.equal(flux1Res.code, 'unsupported_architecture')

  const scanFailRes = await inspectCustomBaseModel(
    { url: 'https://civitai.com/models/111?modelVersionId=222' },
    {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          id: 222,
          modelId: 111,
          name: 'v1',
          baseModel: 'SDXL 1.0',
          model: { type: 'Checkpoint' },
          files: [{
            name: 'model.safetensors',
            pickleScanResult: 'Danger',
            virusScanResult: 'Success',
            metadata: { format: 'SafeTensor' },
          }],
        }),
      }),
    },
  ).catch((e) => e)
  assert.equal(scanFailRes.code, 'model_scan_failed')

  // .com 返回 403 时自动回退到 .red，且兜底 downloadUrl 使用命中的 .red 域名
  const civOk = await inspectCustomBaseModel(
    { url: 'https://' + 'civitai.com/models/versions/222' },
    {
      civitaiApiKey: 'test-key',
      fetchImpl: async (url, init) => {
        assert.equal(init.headers.Authorization, 'Bearer test-key')
        if (url.startsWith('https://' + 'civitai.com/')) {
          return { ok: false, status: 403, headers: new Headers(), json: async () => ({}) }
        }
        if (url.includes('/model-versions/')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => ({
              id: 222,
              modelId: 111,
              name: 'v14',
              baseModel: 'Illustrious',
              trainedWords: ['anime', 'detailed'],
              files: [{
                name: 'wai.safetensors',
                sizeKB: 6500000,
                pickleScanResult: 'Success',
                virusScanResult: 'Success',
                hashes: { SHA256: 'A'.repeat(64) },
              }],
            }),
          }
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ id: 111, name: 'WAI Custom', type: 'Checkpoint' }),
        }
      },
    },
  )
  assert.equal(civOk.archetype, 'sdxl')
  assert.equal(civOk.subtype, 'Illustrious')
  assert.equal(civOk.sha256, 'a'.repeat(64))
  assert.equal(civOk.downloadUrl, 'https://civitai.red/api/download/models/222')
  assert.deepEqual(civOk.triggers, ['anime', 'detailed'])

  const stBuf = makeSafetensorsBuffer({ 'modelspec.architecture': 'z-image' }, ['cap_embedder.weight'])
  const hfOk = await inspectCustomBaseModel(
    { url: 'https://huggingface.co/org/z-repo/blob/main/z_custom.safetensors' },
    {
      hfToken: 'hf_abc',
      fetchImpl: async (url, init) => {
        assert.equal(init.headers.Range, 'bytes=0-65535')
        assert.equal(init.headers.Authorization, 'Bearer hf_abc')
        return {
          ok: true,
          status: 206,
          headers: new Headers({
            'content-type': 'application/octet-stream',
            'content-range': 'bytes 0-65535/4294967296',
          }),
          arrayBuffer: async () => stBuf.buffer.slice(stBuf.byteOffset, stBuf.byteOffset + stBuf.byteLength),
        }
      },
    },
  )
  assert.equal(hfOk.archetype, 'z-image')
  assert.equal(hfOk.sizeBytes, 4294967296)
}

// 3. 本地原地零拷贝引用 + ID 安全 + 删除不删原文件 + 真实 httpStream 回归
const tmpRoot = await mkdtemp(join(tmpdir(), 'aigc-custom-models-'))
let server
try {
  const localFile = join(tmpRoot, 'my-flux-custom.gguf')
  await writeFile(localFile, makeGgufBuffer('flux'))

  const localInspected = await inspectCustomBaseModel({ path: localFile })
  assert.equal(localInspected.storageMode, 'reference')
  assert.equal(localInspected.format, 'gguf')
  assert.equal(localInspected.archetype, 'flux2')
  assert.ok(localInspected.warning)

  // 本地磁盘 SD 1.5 权重同样 fail-closed 拒绝导入
  const sd15File = join(tmpRoot, 'sd15-custom.safetensors')
  await writeFile(
    sd15File,
    makeSafetensorsBuffer(
      { 'modelspec.architecture': 'stable-diffusion-v1' },
      ['model.diffusion_model.input_blocks.0.weight'],
    ),
  )
  const sd15Res = await inspectLocalModelFile(sd15File).catch((e) => e)
  assert.equal(sd15Res.code, 'unsupported_architecture')

  const badLocal = await inspectCustomBaseModel({ path: join(tmpRoot, 'bad.ckpt') }).catch((e) => e)
  assert.equal(badLocal.code, 'unsafe_model_format')

  assert.deepEqual(
    customModelAuthHeaderFor('https://civitai.com/api/download/models/1', { civitaiApiKey: 'ck', hfToken: 'hk' }),
    { Authorization: 'Bearer ck' },
  )
  assert.deepEqual(
    customModelAuthHeaderFor('https://abc.r2.cloudflarestorage.com/file.safetensors', { civitaiApiKey: 'ck', hfToken: 'hk' }),
    {},
  )

  const payloadBytes = makeSafetensorsBuffer()
  const expectedSha = createHash('sha256').update(payloadBytes).digest('hex')
  let serverMode = 'html'
  server = http.createServer((req, res) => {
    if (req.url === '/416-html') {
      if (req.headers.range) {
        res.writeHead(416, { 'Content-Type': 'text/plain' })
        res.end('Range Not Satisfiable')
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end('<html>login page on retry</html>')
      return
    }
    if (serverMode === 'html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end('<html>login required</html>')
      return
    }
    if (serverMode === 'bad-bytes') {
      const bad = makeSafetensorsBuffer({ __note: 'corrupt' })
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bad.length })
      res.end(bad)
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': payloadBytes.length })
    res.end(payloadBytes)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address()

  // 416 重试仍必须拒绝 HTML 页面
  const part416 = join(tmpRoot, 'retry416.part')
  await writeFile(part416, Buffer.alloc(128, 1))
  const err416 = await httpStream(null, `http://127.0.0.1:${port}/416-html`, {
    destPath: part416,
    resume: true,
    rejectHtml: true,
    headerResolver: () => ({}),
  }).catch((e) => e)
  assert.equal(err416.htmlPage, true)

  const managedModelUrl = `http://127.0.0.1:${port}/managed.safetensors`
  const store = createCustomModelStore({
    root: tmpRoot,
    modelsDir: () => join(tmpRoot, 'models'),
    getCivitaiApiKey: () => 'ck',
    getHfToken: () => 'hk',
    download: (ctx, _url, opts) => {
      assert.deepEqual(opts.headerResolver('https://civitai.com/api/download/models/9'), { Authorization: 'Bearer ck' })
      assert.deepEqual(opts.headerResolver('https://cdn.r2.cloudflarestorage.com/x'), {})
      assert.equal(opts.concurrency, 1)
      assert.equal(opts.rejectHtml, true)
      assert.ok(opts.maxBytes > 1024 ** 3)
      assert.ok(opts.timeoutMs > 60_000)
      return httpStream(ctx, managedModelUrl, opts)
    },
  })

  // 非法 ID 与空 URL 托管卡必须拦截
  const badIdErr = await store.save({
    id: '../escape',
    name: 'Evil',
    archetype: 'sdxl',
    sourceType: 'civitai',
    storageMode: 'managed',
    downloadUrl: 'https://civitai.com/api/download/models/9',
  }).catch((e) => e)
  assert.equal(badIdErr.code, 'invalid_request')

  const emptyUrlErr = await store.save({
    id: 'empty-url',
    name: 'Empty URL',
    archetype: 'sdxl',
    sourceType: 'civitai',
    storageMode: 'managed',
    downloadUrl: '',
  }).catch((e) => e)
  assert.equal(emptyUrlErr.code, 'invalid_request')

  registerCustomPresetResolver((id) => store.presetById(id))
  registerLocalCustomModelsResolver((presetId) => {
    const card = store.get(presetId)
    return card ? { card, modelPath: store.resolvedModelPathOf(card), modelsDir: join(tmpRoot, 'models') } : null
  })

  const savedRef = await store.save(localInspected)
  assert.equal(savedRef.ready, true)
  assert.equal(presetById(savedRef.presetId).id, savedRef.presetId)

  const resolvedLocal = resolveLocalGpuModel({ serverPath: 'sd-server.exe' }, savedRef.presetId)
  assert.equal(resolvedLocal?.modelPath, localFile)
  assert.equal(resolvedLocal?.splitDiffusion, true)

  // 删除原地引用卡片：绝不能删除用户的原文件
  await store.remove(savedRef.id, { deleteFiles: true })
  assert.equal(existsSync(localFile), true)

  // 托管下载真实 httpStream 回归：HTML 拦截 -> SHA 不匹配删 .part -> 立刻重试成功 -> sidecar 落盘 -> KB 误差复用
  const savedManaged = await store.save({
    id: 'managed-sdxl',
    name: 'Managed SDXL',
    archetype: 'sdxl',
    sourceType: 'civitai',
    storageMode: 'managed',
    format: 'safetensors',
    fileName: 'managed.safetensors',
    downloadUrl: 'https://civitai.com/api/download/models/9',
    sha256: expectedSha,
    sizeBytes: payloadBytes.length + 1024,
  })
  assert.equal(savedManaged.ready, false)

  const htmlErr = await store.downloadModel(savedManaged.id).catch((e) => e)
  assert.equal(htmlErr.code, 'auth_required')
  assert.equal(store.publicCardOf(store.get(savedManaged.id)).download?.phase, 'error')

  serverMode = 'bad-bytes'
  const shaErr = await store.downloadModel(savedManaged.id).catch((e) => e)
  assert.equal(shaErr.code, 'sha256_mismatch')
  assert.equal(
    existsSync(join(tmpRoot, 'models', 'custom-models', savedManaged.id, 'managed.safetensors.part')),
    false,
  )

  serverMode = 'ok'
  const downloaded = await store.downloadModel(savedManaged.id)
  assert.equal(downloaded.ready, true)
  const meta = JSON.parse(
    await readFile(join(tmpRoot, 'models', 'custom-models', savedManaged.id, 'managed.safetensors.meta.json'), 'utf8'),
  )
  assert.equal(meta.sha256, expectedSha)
  assert.equal(meta.size, payloadBytes.length)

  serverMode = 'html'
  const reused = await store.downloadModel(savedManaged.id)
  assert.equal(reused.ready, true)
} finally {
  server?.close()
  registerCustomPresetResolver(null)
  registerLocalCustomModelsResolver(null)
  await rm(tmpRoot, { recursive: true, force: true })
}

console.log('custom-models tests passed')

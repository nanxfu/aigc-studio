import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  customModelToPreset,
  inferArchetypeFromBaseModel,
  parseBaseModelUrl,
} from '../shared/custom-models.js'
import { presetById, registerCustomPresetResolver } from '../shared/models.js'
import {
  registerLocalCustomModelsResolver,
  resolveLocalGpuModel,
} from '../server/local-gpu/config.js'
import {
  createCustomModelStore,
  customModelAuthHeaderFor,
} from '../server/local-gpu/custom-models.js'
import { inspectCustomBaseModel } from '../server/local-gpu/model-reader.js'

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

  const ms = parseBaseModelUrl('https://modelscope.cn/models/Wan-AI/Wan2.2/resolve/master/wan.safetensors')
  assert.equal(ms?.provider, 'modelscope')
  assert.equal(ms?.file, 'wan.safetensors')

  assert.deepEqual(inferArchetypeFromBaseModel('Illustrious'), { archetype: 'sdxl', subtype: 'Illustrious' })
  assert.deepEqual(inferArchetypeFromBaseModel('Flux.2 D'), { archetype: 'flux2', subtype: 'Flux.2 D' })
  assert.deepEqual(inferArchetypeFromBaseModel('Wan Video 2.2 I2V'), { archetype: 'wan22', subtype: 'Wan Video 2.2 I2V' })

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
          files: [{ name: 'bad.ckpt', metadata: { format: 'PickleTensor' } }],
        }),
      }),
    },
  ).catch((e) => e)
  assert.equal(unsafeRes.code, 'unsafe_model_format')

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

  const civOk = await inspectCustomBaseModel(
    { url: 'https://civitai.red/models/111?modelVersionId=222' },
    {
      civitaiApiKey: 'test-key',
      fetchImpl: async (url, init) => {
        assert.equal(init.headers.Authorization, 'Bearer test-key')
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
                downloadUrl: 'https://civitai.red/api/download/models/222',
              }],
            }),
          }
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ id: 111, name: 'WAI Custom' }),
        }
      },
    },
  )
  assert.equal(civOk.archetype, 'sdxl')
  assert.equal(civOk.subtype, 'Illustrious')
  assert.equal(civOk.sha256, 'a'.repeat(64))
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

// 3. 本地原地零拷贝引用 + 删除不删原文件 + headerResolver + resolveLocalGpuModel
const tmpRoot = await mkdtemp(join(tmpdir(), 'aigc-custom-models-'))
try {
  const localFile = join(tmpRoot, 'my-flux-custom.gguf')
  await writeFile(localFile, makeGgufBuffer('flux'))

  const localInspected = await inspectCustomBaseModel({ path: localFile })
  assert.equal(localInspected.storageMode, 'reference')
  assert.equal(localInspected.format, 'gguf')
  assert.equal(localInspected.archetype, 'flux2')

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

  const store = createCustomModelStore({
    root: tmpRoot,
    modelsDir: () => join(tmpRoot, 'models'),
    getCivitaiApiKey: () => 'ck',
    getHfToken: () => 'hk',
    download: async (url, destPart, opts) => {
      assert.deepEqual(opts.headerResolver('https://civitai.com/api/download/models/9'), { Authorization: 'Bearer ck' })
      assert.deepEqual(opts.headerResolver('https://cdn.r2.cloudflarestorage.com/x'), {})
      assert.equal(opts.resume, true)
      const data = makeSafetensorsBuffer()
      await writeFile(destPart, data)
    },
  })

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

  // 托管下载与 SHA-256 断点参数
  const payloadBytes = makeSafetensorsBuffer()
  const expectedSha = createHash('sha256').update(payloadBytes).digest('hex')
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
    sizeBytes: payloadBytes.length,
  })
  assert.equal(savedManaged.ready, false)
  const downloaded = await store.downloadModel(savedManaged.id)
  assert.equal(downloaded.ready, true)
} finally {
  registerCustomPresetResolver(null)
  registerLocalCustomModelsResolver(null)
  await rm(tmpRoot, { recursive: true, force: true })
}

console.log('custom-models tests passed')

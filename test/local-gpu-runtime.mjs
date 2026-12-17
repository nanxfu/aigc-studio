#!/usr/bin/env node
import assert from 'node:assert/strict'

/**
 * M3.4 本机 GPU 运行时离线回归。
 *
 * 覆盖：
 *  A. 配置归一：必填路径、相对路径、环境变量覆盖、非法 JSON；
 *  B. sd-server 参数：磁盘权重 / VAE / 线程 / 空闲 TTL 组合；
 *  C. 协议映射：Host taskPayload → sd-server img_gen；sd-server job → Host /job；
 *  D. 协议桥：Bearer 鉴权、健康载荷、幂等提交、进度与完成结果、能力拒绝。
 *
 * 不启动真实 GPU / 真实 sd-server；真机验收见 test/local-gpu-live.mjs。
 *
 * 运行：node test/local-gpu-runtime.mjs
 */

import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import {
  buildSdRequest,
  createLocalGpuBridge,
  localGpuHealthPayload,
  mapSdJobToRemote,
} from '../server/local-gpu/bridge.js'
import {
  localGpuSignatureOf,
  normalizeLocalGpuConfig,
  publicLocalGpuView,
  readLocalGpuConfig,
  resolveLocalGpuModel,
  saveLocalGpuConfig,
} from '../server/local-gpu/config.js'
import { ensureLocalLora, localLoraFilename } from '../server/local-gpu/loras.js'
import {
  imageSizeOf,
  __test as maskCodec,
  normalizeMaskImage,
  resizePngPreview,
} from '../server/local-gpu/mask.js'
import { ensureLocalPreviewTae } from '../server/local-gpu/preview-tae.js'
import { evaluateModelDiskHeadroom, pickPreferredDevice } from '../server/local-gpu/probe.js'
import {
  buildServerArgs,
  decideLocalGpuTuning,
  disposeLocalGpuRuntimes,
  getLocalGpuRuntime,
  LOCAL_GPU_HIGH_RESOLUTION_PIXELS,
  localGpuBudgetOf,
  localGpuClipOnCpuConfigured,
  nextOomTuning,
  resolveLocalGpuTuning,
} from '../server/local-gpu/runtime.js'
import { createLocalGpuSetup } from '../server/local-gpu/setup.js'
import { createLocalGpuProvider, __test as providerTest } from '../server/providers/local-gpu.js'
import { createLocalGpuRoutes } from '../server/routes/local-gpu.js'
import { LIMITS, PROTOCOL_VERSION, ROUTES } from '../shared/contract.js'
import {
  LOCAL_GPU_CUDA_ENGINE,
  LOCAL_GPU_ENGINE,
  LOCAL_GPU_ENGINE_MARKER,
  LOCAL_GPU_MODEL_ASSETS,
  LOCAL_GPU_PRESET,
  LOCAL_GPU_PREVIEW_TAE_ASSETS,
  localGpuPreviewTaeOf,
} from '../shared/local-gpu-assets.js'
import { PRESETS } from '../shared/models.js'
import { makeRes } from './helpers/fake-context.mjs'
import { createMaskPng, createTestPng } from './helpers/image-fixture.mjs'

const failures = []

/** 1×1 PNG：桥只做魔数 / 体积判定，不真正解码，用最小合法 PNG 足够。 */
const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

function check(name, condition, detail = '') {
  if (condition) {
    console.log(`  ✓ ${name}${detail ? `（${detail}）` : ''}`)
  } else {
    failures.push(name)
    console.log(`  ✗ ${name}${detail ? `：${detail}` : ''}`)
  }
}

function payloadOf(overrides = {}) {
  return {
    pipeline: { loader: 'sdxl-gguf' },
    modelId: 'SG161222/RealVisXL_V5.0_Lightning',
    jobId: 'j_abcd1234-01',
    tasks: [
      {
        name: '01',
        prompt: 'a cozy reading nook, warm lamp light',
        negative_prompt: 'blurry, low quality',
        seed: 42,
        width: 1024,
        height: 1024,
        steps: 4,
        cfg: 1,
      },
    ],
    ...overrides,
  }
}

async function until(label, predicate, timeoutMs = 5000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`${label}超时`)
}

async function main() {
  console.log('A. 配置归一')
  const dir = await mkdtemp(join(tmpdir(), 'aigc-local-gpu-'))
  try {
    const serverPath = join(dir, 'sd-server.exe')
    const modelPath = join(dir, 'model.gguf')
    const vaePath = join(dir, 'vae.safetensors')
    await writeFile(serverPath, '')
    await writeFile(modelPath, Buffer.alloc(1024))
    await writeFile(vaePath, '')
    const good = normalizeLocalGpuConfig(
      { serverPath, modelPath, vaePath, threads: 8 },
      { baseDir: dir },
    )
    check('完整配置通过', good.ok, good.errors.join(' / '))
    check('线程数归一', good.config.threads === 8, String(good.config.threads))
    check(
      '默认按硬件自动选择权重后端',
      good.config.paramsBackend === 'auto',
      good.config.paramsBackend,
    )
    check(
      '默认按显存自动决定 VAE tiling',
      good.config.vaeTiling === null,
      String(good.config.vaeTiling),
    )
    check(
      '默认不在低分请求强制文本编码器 CPU',
      good.config.clipOnCpu === false,
      String(good.config.clipOnCpu),
    )
    const explicitClip = normalizeLocalGpuConfig(
      { serverPath, modelPath, vaePath, clipOnCpu: true },
      { baseDir: dir },
    )
    check(
      '显式高分文本编码器 CPU 策略进入配置签名',
      explicitClip.ok &&
        localGpuClipOnCpuConfigured(explicitClip.config) &&
        localGpuSignatureOf(explicitClip.config) !== localGpuSignatureOf(good.config),
    )
    const qwenFiles = Object.fromEntries(
      ['modelPath', 'vaePath', 'llmPath', 'llmVisionPath'].map((key) => [
        key,
        join(dir, `${key}.bin`),
      ]),
    )
    for (const file of Object.values(qwenFiles)) await writeFile(file, '')
    const savedQwen = await saveLocalGpuConfig({
      root: dir,
      env: {},
      patch: {
        serverPath,
        defaultPreset: 'qwen-image-2.1',
        models: { 'qwen-image-2.1': qwenFiles },
      },
    })
    const resolvedQwen = resolveLocalGpuModel(savedQwen.result.config, 'qwen-image-2.1')
    check(
      'Qwen视觉编码器路径经过保存读取仍完整',
      savedQwen.ok &&
        resolvedQwen?.llmVisionPath === qwenFiles.llmVisionPath &&
        savedQwen.result.config.llmVisionPath === qwenFiles.llmVisionPath,
    )
    await rm(join(dir, 'local-gpu.json'))

    const relative = normalizeLocalGpuConfig(
      { serverPath: 'sd-server.exe', modelPath: 'model.gguf' },
      { baseDir: dir },
    )
    check(
      '相对路径按配置目录解析',
      relative.ok && relative.config.modelPath === modelPath,
      relative.config.modelPath,
    )

    const missing = normalizeLocalGpuConfig({}, { baseDir: dir })
    check(
      '缺引擎时算力来源未就绪，但不要求模型文件',
      missing.ok === false && !missing.errors.some((item) => item.includes('GGUF')),
      missing.errors.join(' / '),
    )

    const engineOnly = normalizeLocalGpuConfig({ serverPath }, { baseDir: dir })
    check(
      '只有引擎也可作为已配置算力来源',
      engineOnly.ok && engineOnly.engineReady && !engineOnly.config.modelPath,
    )

    const missingFile = normalizeLocalGpuConfig(
      { serverPath, modelPath: join(dir, 'nope.gguf') },
      { baseDir: dir },
    )
    check('不存在的模型被拒绝', missingFile.ok === false, missingFile.errors.join(' / '))

    const envConfig = readLocalGpuConfig({
      root: dir,
      env: {
        AIGC_STUDIO_LOCAL_GPU_SERVER: serverPath,
        AIGC_STUDIO_LOCAL_GPU_MODEL: modelPath,
        AIGC_STUDIO_LOCAL_GPU_THREADS: '6',
      },
    })
    check('环境变量可独立配置', envConfig.ok && envConfig.source === 'env', envConfig.source)
    check('环境变量覆盖线程', envConfig.config.threads === 6, String(envConfig.config.threads))

    await writeFile(join(dir, 'local-gpu.json'), '{ oops')
    const broken = readLocalGpuConfig({ root: dir, env: {} })
    check(
      '损坏的 local-gpu.json 给出可读错误',
      broken.ok === false && broken.errors[0].includes('合法 JSON'),
      broken.errors[0],
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }

  console.log('A2. 一键准备流程')
  const setupDir = await mkdtemp(join(tmpdir(), 'aigc-local-gpu-setup-'))
  try {
    const appConfig = { root: setupDir }
    const modelsDir = join(setupDir, 'models')
    const engineDir = join(setupDir, 'engine')
    await mkdir(engineDir, { recursive: true })
    for (const file of [
      'sd-server.exe',
      'ggml-base.dll',
      'ggml-vulkan.dll',
      'ggml.dll',
      'stable-diffusion.dll',
      'stable-diffusion.cpp.txt',
    ]) {
      await writeFile(join(engineDir, file), 'engine')
    }
    await writeFile(join(engineDir, LOCAL_GPU_ENGINE_MARKER), LOCAL_GPU_ENGINE.sha256)
    const assets = [
      {
        key: 'modelPath',
        file: 'model.gguf',
        url: 'https://example.test/model',
        payload: Buffer.from('fixture model'),
      },
      {
        key: 'vaePath',
        file: 'vae.safetensors',
        url: 'https://example.test/vae',
        payload: Buffer.from('fixture vae'),
      },
    ].map((asset) => ({
      ...asset,
      bytes: asset.payload.length,
      sha256: createHash('sha256').update(asset.payload).digest('hex'),
    }))
    const fluxAsset = {
      key: 'modelPath',
      file: 'flux2.gguf',
      url: 'https://example.test/flux2',
      payload: Buffer.from('fixture flux'),
    }
    fluxAsset.bytes = fluxAsset.payload.length
    fluxAsset.sha256 = createHash('sha256').update(fluxAsset.payload).digest('hex')
    const allDownloadAssets = [...assets, fluxAsset]
    const modelAssets = {
      ...LOCAL_GPU_MODEL_ASSETS,
      [LOCAL_GPU_PRESET]: {
        ...LOCAL_GPU_MODEL_ASSETS[LOCAL_GPU_PRESET],
        available: true,
        files: assets.map(({ payload, ...asset }) => asset),
        bytes: assets.reduce((sum, asset) => sum + asset.bytes, 0),
      },
      'flux2-klein-4b': {
        ...LOCAL_GPU_MODEL_ASSETS['flux2-klein-4b'],
        available: true,
        files: [
          {
            key: fluxAsset.key,
            file: fluxAsset.file,
            url: fluxAsset.url,
            bytes: fluxAsset.bytes,
            sha256: fluxAsset.sha256,
          },
        ],
        bytes: fluxAsset.bytes,
      },
    }
    const downloaded = []
    const download = async (_ctx, url, options) => {
      const asset = allDownloadAssets.find((item) => item.url === url)
      assert.ok(asset)
      const partial = `${options.destPath}.transfer`
      const previous = await readFile(options.destPath).catch(() => Buffer.alloc(0))
      const response = Buffer.concat([previous, asset.payload.subarray(previous.length)])
      const output = createWriteStream(partial)
      output.end(response)
      await once(output, 'finish')
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(partial)) hash.update(chunk)
      await rename(partial, options.destPath)
      options.onProgress?.(response.length)
      downloaded.push(asset.file)
      return { bytes: response.length, sha256: hash.digest('hex') }
    }
    const setupTelemetry = []
    const dependencies = {
      onTelemetry: (event, props) => setupTelemetry.push({ event, props }),
      appConfig,
      log: { warn: (...args) => console.log('[setup-test]', ...args) },
      localModels: { effectiveDir: () => modelsDir },
      env: { AIGC_STUDIO_BUNDLED_SD_DIR: engineDir },
      platform: 'win32',
      arch: 'x64',
      modelAssets,
      detectNvidia: async () => false,
      download,
      diskInfo: async () => ({ bavail: 10, bsize: 1024 * 1024 * 1024 }),
      prepareEngine: async (target) => {
        await mkdir(target, { recursive: true })
        for (const file of [
          'sd-server.exe',
          'ggml-base.dll',
          'ggml-vulkan.dll',
          'ggml.dll',
          'stable-diffusion.dll',
          'stable-diffusion.cpp.txt',
        ]) {
          await writeFile(join(target, file), 'fixture')
        }
        await writeFile(join(target, LOCAL_GPU_ENGINE_MARKER), LOCAL_GPU_ENGINE.sha256)
      },
      listDevices: async () => ({
        ok: true,
        devices: [{ id: 'Vulkan0', name: 'Mock GPU', backend: 'vulkan' }],
      }),
    }
    const setup = createLocalGpuSetup(dependencies)
    const idleSnapshot = await createLocalGpuSetup(dependencies).snapshot(LOCAL_GPU_PRESET)
    check(
      '未下载时 downloadedBytes=0 且 totalBytes=模型总大小',
      idleSnapshot.downloadedBytes === 0 &&
        idleSnapshot.totalBytes === assets.reduce((sum, asset) => sum + asset.bytes, 0),
      JSON.stringify({ downloaded: idleSnapshot.downloadedBytes, total: idleSnapshot.totalBytes }),
    )
    const snapshot = await setup.start(LOCAL_GPU_PRESET)
    check(
      '显示可用状态与完整测试下载量',
      snapshot.supported &&
        snapshot.totalBytes === assets.reduce((sum, asset) => sum + asset.bytes, 0),
      JSON.stringify(snapshot),
    )
    await until(
      '本机 GPU 模型下载并校验完成',
      async () => (await setup.snapshot()).phase === 'ready',
    )
    check('模型与 VAE 都成功下载', downloaded.length === 2, downloaded.join(', '))
    check('模型准备成功上报一次 started 和 done',
      setupTelemetry.filter(e => e.props.status === 'started').length === 1 &&
      setupTelemetry.filter(e => e.props.status === 'done').length === 1)
    check('下载遥测没有文件名/路径/密钥', setupTelemetry.every(e =>
      e.event === 'local_model_download' && Object.keys(e.props).length <= 16 &&
      !JSON.stringify(e.props).includes(modelsDir) && !('file' in e.props) && !('message' in e.props)))
    const readySnapshot = await setup.snapshot(LOCAL_GPU_PRESET)
    check(
      '完全就绪时 downloadedBytes === totalBytes',
      readySnapshot.downloadedBytes === readySnapshot.totalBytes &&
        readySnapshot.totalBytes === assets.reduce((sum, asset) => sum + asset.bytes, 0),
      JSON.stringify({
        downloaded: readySnapshot.downloadedBytes,
        total: readySnapshot.totalBytes,
      }),
    )

    const partialRoot = await mkdtemp(join(tmpdir(), 'aigc-local-gpu-partial-'))
    try {
      const partialModels = join(partialRoot, 'models')
      await mkdir(partialModels, { recursive: true })
      await writeFile(join(partialModels, assets[0].file), assets[0].payload)
      const partialSetup = createLocalGpuSetup({
        ...dependencies,
        appConfig: { root: partialRoot },
        localModels: { effectiveDir: () => partialModels },
      })
      const partialSnapshot = await partialSetup.snapshot(LOCAL_GPU_PRESET)
      check(
        '部分下载时 downloadedBytes=已存在字节、totalBytes=模型总大小',
        partialSnapshot.downloadedBytes === assets[0].bytes &&
          partialSnapshot.totalBytes === assets.reduce((sum, asset) => sum + asset.bytes, 0),
        JSON.stringify({
          downloaded: partialSnapshot.downloadedBytes,
          total: partialSnapshot.totalBytes,
        }),
      )
    } finally {
      await rm(partialRoot, { recursive: true, force: true })
    }
    const saved = readLocalGpuConfig({ root: setupDir, env: dependencies.env })
    check(
      '就绪后自动保存本机 GPU 配置',
      saved.ok && saved.config.defaultPreset === 'realvisxl-lightning',
    )
    const restartedSetup = createLocalGpuSetup(dependencies)
    check(
      '应用重启后通过校验状态恢复已完成的准备',
      (await restartedSetup.snapshot()).phase === 'ready',
    )
    await setup.start('flux2-klein-4b')
    await until(
      '第二个模型准备与配置写入完成',
      async () => (await setup.snapshot()).phase === 'ready',
    )
    const multiSaved = readLocalGpuConfig({ root: setupDir, env: dependencies.env })
    check(
      '多个模型独立写入映射且不覆盖旧模型',
      Boolean(multiSaved.config.models[LOCAL_GPU_PRESET]) &&
        Boolean(multiSaved.config.models['flux2-klein-4b']) &&
        multiSaved.config.defaultPreset === 'flux2-klein-4b',
      JSON.stringify(multiSaved.config.models),
    )

    const limitedRoot = await mkdtemp(join(tmpdir(), 'aigc-local-gpu-no-space-'))
    const limited = createLocalGpuSetup({
      ...dependencies,
      appConfig: { root: limitedRoot },
      localModels: { effectiveDir: () => join(limitedRoot, 'models') },
      diskInfo: async () => ({ bavail: 0, bsize: 1024 }),
      prepareEngine: async () => {
        await writeFile(join(limitedRoot, LOCAL_GPU_ENGINE_MARKER), 'engine')
      },
    })
    await limited.start(LOCAL_GPU_PRESET)
    await until('空间不足提前终止下载', async () => (await limited.snapshot()).phase === 'error')
    const globalError = await limited.snapshot('')
    check(
      '全局查询保留失败模型及错误原因',
      globalError.phase === 'error' &&
        globalError.presetId === LOCAL_GPU_PRESET &&
        Boolean(globalError.message),
    )
    check('磁盘不足时不触碰引擎或下载', downloaded.length === 3, String(downloaded.length))
    check('模型准备失败有匿名阶段/错误码', setupTelemetry.some(e =>
      e.props.status === 'failed'
      && e.props.errorCode === 'insufficient_disk'
      && e.props.detailCode === 'insufficient_disk'
      && e.props.requiredBytes > 0
      && e.props.freeBytes === 0
      && e.props.phase))
    await rm(limitedRoot, { recursive: true, force: true })

    // 首次安装 models/ 目录尚不存在时，diskInfo 应向上回溯已存在父目录而非以 ENOENT 秒败。
    const missingLeafRoot = await mkdtemp(join(tmpdir(), 'aigc-local-gpu-missing-leaf-'))
    const probedPaths = []
    const missingLeafTelemetry = []
    const missingLeafWithTelemetry = createLocalGpuSetup({
      ...dependencies,
      appConfig: { root: missingLeafRoot },
      localModels: { effectiveDir: () => join(missingLeafRoot, 'nested', 'models') },
      onTelemetry: (event, props) => missingLeafTelemetry.push({ event, props }),
      diskInfo: async (target) => {
        probedPaths.push(target)
        if (target.endsWith('models') || target.endsWith('nested')) {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        }
        return { bavail: 0, bsize: 1024 }
      },
    })
    await missingLeafWithTelemetry.start(LOCAL_GPU_PRESET)
    await until('不存在的子目录回溯父目录完成空间检查', async () => (await missingLeafWithTelemetry.snapshot()).phase === 'error')
    check(
      'models 目录缺失时向上回溯而非报 disk_probe_failed',
      probedPaths.includes(missingLeafRoot)
        && missingLeafTelemetry.some((e) => e.props.status === 'failed' && e.props.errorCode === 'insufficient_disk'),
      JSON.stringify({ probedPaths, missingLeafTelemetry }),
    )
    await rm(missingLeafRoot, { recursive: true, force: true })

    const cancelDir = await mkdtemp(join(tmpdir(), 'aigc-local-gpu-cancel-'))
    let releaseDownload
    const slowDownload = new Promise((resolve) => {
      releaseDownload = resolve
    })
    const cancelable = createLocalGpuSetup({
      ...dependencies,
      appConfig: { root: cancelDir },
      localModels: { effectiveDir: () => join(cancelDir, 'models') },
      prepareEngine: async (_target, { onProgress }) => {
        onProgress?.(LOCAL_GPU_ENGINE.bytes)
      },
      download: async (_ctx, _url, { signal }) =>
        new Promise((resolve, reject) => {
          const abort = () => reject(signal.reason)
          if (signal.aborted) return abort()
          signal.addEventListener('abort', abort, { once: true })
          slowDownload.then(resolve, reject)
        }),
    })
    await cancelable.start(LOCAL_GPU_PRESET)
    await until(
      '下载进入可取消状态',
      async () => (await cancelable.snapshot()).phase === 'downloading',
    )
    const globalDownload = await cancelable.snapshot('')
    check(
      '无目标全局查询返回真实在途模型与下载阶段',
      globalDownload.presetId === LOCAL_GPU_PRESET && globalDownload.phase === 'downloading',
    )
    await cancelable.cancel()
    check('取消保留可恢复状态', (await cancelable.snapshot()).phase === 'idle')
    check('模型下载取消上报一次 cancelled', setupTelemetry.filter(e => e.props.status === 'cancelled').length === 1)
    releaseDownload?.()
    await rm(cancelDir, { recursive: true, force: true })

    const cudaRoot = await mkdtemp(join(tmpdir(), 'aigc-local-gpu-cuda-'))
    try {
      const prepared = []
      const cudaSetup = createLocalGpuSetup({
        appConfig: { root: cudaRoot },
        log: { warn: (...args) => console.log('[setup-cuda-test]', ...args) },
        localModels: { effectiveDir: () => join(cudaRoot, 'models') },
        env: {},
        platform: 'win32',
        arch: 'x64',
        detectNvidia: async () => true,
        diskInfo: async () => ({ bavail: 10, bsize: 1024 * 1024 * 1024 }),
        prepareEngine: async (target, { backend }) => {
          prepared.push({ target, backend })
          await mkdir(target, { recursive: true })
          for (const file of [
            'sd-server.exe',
            'ggml.dll',
            'ggml-cuda.dll',
            'stable-diffusion.dll',
          ]) {
            await writeFile(join(target, file), 'cuda-engine')
          }
          await writeFile(join(target, LOCAL_GPU_ENGINE_MARKER), LOCAL_GPU_CUDA_ENGINE.sha256)
        },
        listDevices: async () => ({
          ok: true,
          devices: [
            { id: 'CUDA0', name: 'NVIDIA GeForce RTX 4060', backend: 'cuda', isIntegrated: false },
          ],
        }),
      })
      const first = await cudaSetup.start()
      check(
        '检测到 N 卡时按需选择 CUDA 引擎',
        first.engineBackend === 'cuda' && first.phase !== 'error',
        JSON.stringify(first),
      )
      await until('CUDA 引擎准备完成', async () => (await cudaSetup.snapshot()).phase === 'ready')
      check(
        'CUDA 引擎安装到独立目录并保存后端',
        prepared[0]?.backend === 'cuda' &&
          prepared[0]?.target.includes('engine-cuda') &&
          readLocalGpuConfig({ root: cudaRoot, env: {} }).config.engineBackend === 'cuda',
        JSON.stringify(prepared),
      )

      const bundledEmptyRoot = await mkdtemp(join(tmpdir(), 'aigc-local-gpu-bundled-'))
      try {
        const bundledRead = readLocalGpuConfig({
          root: bundledEmptyRoot,
          env: { AIGC_STUDIO_BUNDLED_SD_DIR: engineDir },
        })
        check(
          '打包版首次无 local-gpu.json 时自动识别内置 Vulkan 引擎就绪',
          bundledRead.ok === true &&
            bundledRead.engineReady === true &&
            bundledRead.config.useBundledEngine === true,
        )
        const cudaDespiteBundled = createLocalGpuSetup({
          appConfig: { root: bundledEmptyRoot },
          localModels: { effectiveDir: () => join(bundledEmptyRoot, 'models') },
          env: { AIGC_STUDIO_BUNDLED_SD_DIR: engineDir },
          platform: 'win32',
          arch: 'x64',
          detectNvidia: async () => true,
        })
        const cudaSnap = await cudaDespiteBundled.snapshot()
        check(
          '打包版检测到 N 卡时仍允许按需准备 CUDA 引擎',
          cudaSnap.engineBackend === 'cuda' && cudaSnap.supported === true,
          JSON.stringify({ backend: cudaSnap.engineBackend, supported: cudaSnap.supported }),
        )
      } finally {
        await rm(bundledEmptyRoot, { recursive: true, force: true })
      }
    } finally {
      await rm(cudaRoot, { recursive: true, force: true })
    }
  } finally {
    await rm(setupDir, { recursive: true, force: true })
  }

  console.log('A3. OOM 调优覆盖持久化与重置')
  const tuningDir = await mkdtemp(join(tmpdir(), 'aigc-local-gpu-tuning-'))
  try {
    const serverPath = join(tuningDir, 'sd-server.exe')
    const modelPath = join(tuningDir, 'realvisxl.gguf')
    const vaePath = join(tuningDir, 'sdxl-vae.safetensors')
    await writeFile(serverPath, '')
    await writeFile(modelPath, Buffer.alloc(1024))
    await writeFile(vaePath, '')
    await saveLocalGpuConfig({
      root: tuningDir,
      env: {},
      patch: { serverPath, modelPath, defaultPreset: 'realvisxl-lightning' },
    })
    const persisted = {
      paramsBackend: 'cpu',
      vaeTiling: true,
      offloadToCpu: true,
      level: 'cpu-offload',
      source: 'oom-downgrade',
      message: '显存不足：已自动切换 CPU offload 并重试本机生成。',
      updatedAt: '2026-12-03T00:00:00.000Z',
    }
    const savedTuning = await saveLocalGpuConfig({
      root: tuningDir,
      env: {},
      patch: {
        models: { 'realvisxl-lightning': { modelPath, vaePath, runtimeTuning: persisted } },
      },
    })
    check('OOM 覆盖写入 local-gpu.json 成功', savedTuning.ok === true)
    const savedRead = readLocalGpuConfig({ root: tuningDir, env: {} })
    const savedEntry = savedRead.config.models?.['realvisxl-lightning']
    check(
      '按模型持久化 paramsBackend / vaeTiling / offloadToCpu 与提示消息',
      savedEntry?.runtimeTuning?.paramsBackend === 'cpu' &&
        savedEntry.runtimeTuning.vaeTiling === true &&
        savedEntry.runtimeTuning.offloadToCpu === true &&
        savedEntry.runtimeTuning.message === persisted.message,
      JSON.stringify(savedEntry?.runtimeTuning ?? null),
    )
    const resolvedPersisted = resolveLocalGpuModel(savedRead.config, 'realvisxl-lightning')
    check(
      '解析模型时带回持久化 OOM 覆盖',
      resolvedPersisted?.runtimeTuning?.level === 'cpu-offload',
    )
    const savedView = publicLocalGpuView(savedRead)
    check(
      '配置视图暴露当前调优提示与一键重置标记',
      savedView.runtimeTuning?.presetId === 'realvisxl-lightning' &&
        savedView.runtimeTuning.resetSupported === true &&
        savedView.runtimeTuning.message === persisted.message,
      JSON.stringify(savedView.runtimeTuning),
    )
    const effectiveTuning = resolveLocalGpuTuning({
      config: { ...savedRead.config, ...resolvedPersisted, defaultPreset: 'realvisxl-lightning' },
      hardware: { vramMb: 24576, profile: { vramSource: 'measured' } },
    })
    check(
      '持久化覆盖优先于 24 GB 自动全速预算',
      effectiveTuning.paramsBackend === 'cpu' &&
        effectiveTuning.vaeTiling === true &&
        effectiveTuning.offloadToCpu === true &&
        effectiveTuning.source === 'runtime-tuning',
      JSON.stringify({ source: effectiveTuning.source, level: effectiveTuning.level }),
    )
    await saveLocalGpuConfig({ root: tuningDir, env: {}, patch: { resetRuntimeTuning: true } })
    const resetRead = readLocalGpuConfig({ root: tuningDir, env: {} })
    const resetView = publicLocalGpuView(resetRead)
    check(
      '重置后同时清空模型级与顶层 OOM 覆盖',
      !resetRead.config.models?.['realvisxl-lightning']?.runtimeTuning &&
        !resetRead.config.runtimeTuning &&
        resetView.runtimeTuning === null,
      JSON.stringify({
        entry: resetRead.config.models?.['realvisxl-lightning'] ?? null,
        view: resetView.runtimeTuning,
      }),
    )
  } finally {
    await rm(tuningDir, { recursive: true, force: true })
  }

  console.log('B. sd-server 参数')
  const baseConfig = {
    serverPath: 'D:\\aigc-local\\bin\\sd-server.exe',
    modelPath: 'D:\\aigc-local\\models\\model.gguf',
    vaePath: 'D:\\aigc-local\\models\\vae.safetensors',
    threads: 8,
    idleTimeoutSec: 300,
    paramsBackend: 'disk',
    vaeTiling: true,
    extraArgs: [],
  }
  const args = buildServerArgs(baseConfig, { port: 17860 })
  const argText = args.join(' ')
  check(
    '指定模型与 VAE',
    argText.includes('-m D:\\aigc-local\\models\\model.gguf') &&
      argText.includes('--vae D:\\aigc-local\\models\\vae.safetensors'),
  )
  check(
    '只监听回环地址',
    argText.includes('--listen-ip 127.0.0.1') && argText.includes('--listen-port 17860'),
  )
  check('磁盘权重后端', argText.includes('--params-backend disk'))
  check('VAE tiling 与 8 线程', argText.includes('--vae-tiling') && argText.includes('-t 8'))
  const clipArgs = buildServerArgs({ ...baseConfig, clipOnCpu: true }, { port: 1 })
  check(
    '高分文本编码器 CPU 策略只追加一次兼容参数',
    clipArgs.filter((arg) => arg === '--clip-on-cpu').length === 1,
    clipArgs.join(' '),
  )
  const explicitBackendClipArgs = buildServerArgs(
    {
      ...baseConfig,
      clipOnCpu: true,
      extraArgs: ['--backend', 'te=cpu,diffusion=Vulkan0'],
    },
    { port: 1 },
  )
  check(
    '显式 te=cpu 后端分配不与兼容参数重复',
    !explicitBackendClipArgs.includes('--clip-on-cpu'),
    explicitBackendClipArgs.join(' '),
  )
  check('空闲 300 秒释放权重', argText.includes('--weight-residency-ttl 300'))
  check('不再下发已移除的 --weight-staging-ttl', !argText.includes('--weight-staging-ttl'), argText)
  const runtimeCacheOptions = {
    statePath: join(tmpdir(), `aigc-runtime-cache-${process.pid}`),
  }
  const clipRuntimeA = getLocalGpuRuntime({ ...baseConfig, clipOnCpu: false }, runtimeCacheOptions)
  const clipRuntimeB = getLocalGpuRuntime({ ...baseConfig, clipOnCpu: true }, runtimeCacheOptions)
  const widthRuntime = getLocalGpuRuntime(
    { ...baseConfig, width: 2048, height: 1152 },
    runtimeCacheOptions,
  )
  const offloadSignature = localGpuSignatureOf({ ...baseConfig, offloadToCpu: true })
  check(
    'clip/offload/尺寸参与不同运行实例的缓存键',
    clipRuntimeA !== clipRuntimeB &&
      clipRuntimeA !== widthRuntime &&
      offloadSignature !== localGpuSignatureOf(baseConfig) &&
      localGpuSignatureOf({ ...baseConfig, clipOnCpu: true }) !== localGpuSignatureOf(baseConfig),
  )
  await disposeLocalGpuRuntimes()
  const existingModelHeadroom = evaluateModelDiskHeadroom({
    modelExists: true,
    freeBytes: 2 * 1024 ** 3,
  })
  check('已有模型：剩余 2 GB 不应因模型体积被拒绝', existingModelHeadroom.ok === true)
  const lowHeadroom = evaluateModelDiskHeadroom({ modelExists: true, freeBytes: 256 * 1024 ** 2 })
  check(
    '已有模型：剩余空间低于 1 GB 才报错',
    lowHeadroom.ok === false && /1 GB/.test(lowHeadroom.message),
  )
  const missingModelHeadroom = evaluateModelDiskHeadroom({ modelExists: false, freeBytes: 0 })
  check('缺失模型不在 probe 阶段按模型体积拒绝', missingModelHeadroom.ok === true)
  const withExtra = buildServerArgs(
    { ...baseConfig, extraArgs: ['--flash-attn', 'auto'] },
    { port: 1 },
  )
  check('extraArgs 追加到末尾', withExtra.slice(-2).join(' ') === '--flash-attn auto')
  const explicitFa = buildServerArgs(
    { ...baseConfig, splitDiffusion: true, extraArgs: ['--flash-attn'] },
    { port: 1 },
  )
  check(
    '显式 --flash-attn 不重复追加 --diffusion-fa',
    explicitFa.filter((arg) => arg === '--diffusion-fa').length === 0 &&
      explicitFa.filter((arg) => arg === '--flash-attn').length === 1,
    explicitFa.join(' '),
  )
  const automaticFa = buildServerArgs(
    { ...baseConfig, splitDiffusion: true, extraArgs: [] },
    { port: 1 },
  )
  check(
    '未显式传 FA 时自动追加 --diffusion-fa',
    automaticFa.filter((arg) => arg === '--diffusion-fa').length === 1,
  )

  const integratedArgs = buildServerArgs(
    { ...baseConfig, paramsBackend: 'auto', vaeTiling: null },
    {
      port: 1,
      device: { id: 'Vulkan0', name: 'AMD Radeon 880M', backend: 'vulkan', isIntegrated: true },
      hardware: { vramMb: 10_240, isIntegrated: true },
    },
  )
  check(
    '核显设备透传 + 磁盘换页 + VAE 分块',
    integratedArgs.includes('--backend') &&
      integratedArgs.includes('Vulkan0') &&
      integratedArgs.join(' ').includes('--params-backend disk') &&
      integratedArgs.includes('--vae-tiling'),
    integratedArgs.join(' '),
  )

  const richIntegratedBudget = localGpuBudgetOf({ modelBytes: 7 * 1024 ** 3 })
  const richIntegratedSmallUma = decideLocalGpuTuning({
    budget: richIntegratedBudget,
    vramMb: 3891,
    systemRamMb: 32768,
    systemFreeMb: 18000,
    integrated: true,
  })
  check(
    '32G 大内存核显（3.8G 专用显存）放宽磁盘换页并保留 VAE 分块',
    richIntegratedSmallUma.level === 'integrated-full' &&
      richIntegratedSmallUma.paramsBackend === '' &&
      !richIntegratedSmallUma.offloadToCpu &&
      richIntegratedSmallUma.vaeTiling === true,
    JSON.stringify(richIntegratedSmallUma),
  )
  const richIntegratedArgs = buildServerArgs(
    { ...baseConfig, paramsBackend: 'auto', vaeTiling: null },
    {
      port: 1,
      device: { id: 'Vulkan0', name: 'AMD Radeon 880M', backend: 'vulkan', isIntegrated: true },
      hardware: { vramMb: 3891, systemRamMb: 32768, systemFreeMb: 18000, isIntegrated: true },
      budget: richIntegratedBudget,
    },
  )
  check(
    '大内存核显开启 VAE 分块时使用 512x512 + 0.25 重叠避免 256px 过碎分块',
    richIntegratedArgs.includes('--vae-tiling') &&
      richIntegratedArgs.join(' ').includes('--vae-tile-size 512x512') &&
      richIntegratedArgs.join(' ').includes('--vae-tile-overlap 0.25'),
    richIntegratedArgs.join(' '),
  )
  const richIntegratedLargeUma = decideLocalGpuTuning({
    budget: richIntegratedBudget,
    vramMb: 8192,
    systemRamMb: 32768,
    systemFreeMb: 18000,
    integrated: true,
  })
  check(
    '32G 大内存核显（8G 专用显存）关闭磁盘换页与 VAE 分块',
    richIntegratedLargeUma.level === 'integrated-full' &&
      richIntegratedLargeUma.paramsBackend === '' &&
      !richIntegratedLargeUma.offloadToCpu &&
      richIntegratedLargeUma.vaeTiling === false,
    JSON.stringify(richIntegratedLargeUma),
  )
  const tightIntegrated = decideLocalGpuTuning({
    budget: richIntegratedBudget,
    vramMb: 3891,
    systemRamMb: 32768,
    systemFreeMb: 11500,
    integrated: true,
  })
  check(
    '32G 核显空闲内存偏紧时切 CPU offload 而非磁盘换页',
    tightIntegrated.level === 'integrated-cpu' &&
      tightIntegrated.paramsBackend === 'cpu' &&
      tightIntegrated.offloadToCpu === true &&
      tightIntegrated.vaeTiling === true,
    JSON.stringify(tightIntegrated),
  )
  const smallRamIntegrated = decideLocalGpuTuning({
    budget: richIntegratedBudget,
    vramMb: 3891,
    systemRamMb: 16384,
    systemFreeMb: 10000,
    integrated: true,
  })
  check(
    '16G 核显仍保守回落磁盘换页与 VAE 分块',
    smallRamIntegrated.level === 'integrated' &&
      smallRamIntegrated.paramsBackend === 'disk' &&
      smallRamIntegrated.vaeTiling === true,
    JSON.stringify(smallRamIntegrated),
  )

  const zImageBudget = localGpuBudgetOf({
    presetId: 'z-image-turbo',
    profile: { vramSource: 'measured' },
  })
  const rtx4060Args = buildServerArgs(
    { ...baseConfig, defaultPreset: 'z-image-turbo', paramsBackend: 'auto', vaeTiling: null },
    {
      port: 1,
      device: {
        id: 'CUDA0',
        name: 'NVIDIA GeForce RTX 4060',
        backend: 'cuda',
        isIntegrated: false,
      },
      hardware: { vramMb: 8192, isIntegrated: false },
      budget: zImageBudget,
    },
  )
  check(
    '8G N 卡跑 7.4G 档模型走 CPU offload 且保留 VAE 分块',
    rtx4060Args.join(' ').includes('--params-backend cpu') &&
      rtx4060Args.includes('--offload-to-cpu') &&
      rtx4060Args.includes('--vae-tiling') &&
      rtx4060Args.join(' ').includes('--backend CUDA0'),
    rtx4060Args.join(' '),
  )

  const rtx4090Args = buildServerArgs(
    { ...baseConfig, paramsBackend: 'auto', vaeTiling: null },
    {
      port: 1,
      device: {
        id: 'CUDA0',
        name: 'NVIDIA GeForce RTX 4090',
        backend: 'cuda',
        isIntegrated: false,
      },
      hardware: { vramMb: 24576, isIntegrated: false },
    },
  )
  check(
    '24G 独显关闭磁盘换页与 VAE 分块',
    !rtx4090Args.includes('--params-backend') &&
      !rtx4090Args.includes('--vae-tiling') &&
      !rtx4090Args.includes('--offload-to-cpu'),
    rtx4090Args.join(' '),
  )

  const tuningFor = (presetId, vramMb, options = {}) =>
    decideLocalGpuTuning({
      presetId,
      vramMb,
      profile: { vramSource: 'measured' },
      ...options,
    })
  const realvis8 = tuningFor('realvisxl-lightning', 8192)
  check(
    '8 GB + 小模型保持全速（不 offload / 不分块）',
    realvis8.level === 'full' &&
      realvis8.paramsBackend === '' &&
      !realvis8.offloadToCpu &&
      !realvis8.vaeTiling,
    JSON.stringify({ level: realvis8.level, ratio: realvis8.ratio }),
  )
  const qwen8 = tuningFor('qwen-image-2.1', 8192)
  check(
    '8 GB + 大模型切磁盘换页 + CPU offload + VAE 分块',
    qwen8.level === 'disk' &&
      qwen8.paramsBackend === 'disk' &&
      qwen8.offloadToCpu &&
      qwen8.vaeTiling,
    JSON.stringify({ level: qwen8.level, ratio: qwen8.ratio }),
  )
  const qwen12 = tuningFor('qwen-image-2.1', 12288)
  check(
    '12 GB + 大模型切 CPU offload 而非磁盘换页',
    qwen12.level === 'balanced' &&
      qwen12.paramsBackend === 'cpu' &&
      qwen12.offloadToCpu &&
      qwen12.vaeTiling,
    JSON.stringify({ level: qwen12.level, ratio: qwen12.ratio }),
  )
  const qwen16 = tuningFor('qwen-image-2.1', 16384)
  check(
    '16 GB + 大模型不再无谓降档',
    qwen16.level === 'full' &&
      qwen16.paramsBackend === '' &&
      !qwen16.offloadToCpu &&
      !qwen16.vaeTiling,
    JSON.stringify({ level: qwen16.level, ratio: qwen16.ratio }),
  )
  const qwen24 = tuningFor('qwen-image-2.1', 24576)
  const realvis16 = tuningFor('realvisxl-lightning', 16384)
  check(
    '24 GB + 大模型与 16 GB + 小模型均保持全速',
    qwen24.level === 'full' &&
      qwen24.paramsBackend === '' &&
      realvis16.level === 'full' &&
      !realvis16.offloadToCpu &&
      !realvis16.vaeTiling,
  )

  const benchmarkBudget = localGpuBudgetOf({
    presetId: 'qwen-image-2.1',
    modelBytes: 30 * 1024 ** 3,
    profile: { vramSource: 'dictionary' },
  })
  const assetBudget = localGpuBudgetOf({ presetId: 'qwen-image-2.1', modelBytes: 30 * 1024 ** 3 })
  check(
    '命中 gpu-benchmark 实测 / 字典档位时优先使用基准需求',
    benchmarkBudget.requirementSource === 'benchmark' &&
      benchmarkBudget.requiredBytes === 11200 * 1024 ** 2 &&
      assetBudget.requirementSource === 'asset' &&
      assetBudget.requiredBytes === 14500 * 1024 ** 2,
    JSON.stringify({
      benchmark: benchmarkBudget.requirementSource,
      asset: assetBudget.requirementSource,
    }),
  )
  check(
    '未命中基准时回落到模型 + 激活余量公式，且画幅越大需求越高',
    localGpuBudgetOf({ modelBytes: 1024 ** 3, width: 2048, height: 2048 }).requiredBytes >
      localGpuBudgetOf({ modelBytes: 1024 ** 3, width: 1024, height: 1024 }).requiredBytes,
  )
  const controlNetBytes = 2400 * 1024 ** 2
  const benchmarkWithControl = localGpuBudgetOf({
    presetId: 'lustify-endgame-dmd2',
    controlNetBytes,
    profile: { vramSource: 'dictionary' },
  })
  const benchmarkWithoutControl = localGpuBudgetOf({
    presetId: 'lustify-endgame-dmd2',
    profile: { vramSource: 'dictionary' },
  })
  check(
    '挂载 ControlNet 时在基准 / 资产预算之上额外计入控制网权重',
    benchmarkWithControl.requiredBytes ===
      benchmarkWithoutControl.requiredBytes + controlNetBytes &&
      benchmarkWithControl.controlNetBytes === controlNetBytes,
    JSON.stringify({
      withControl: benchmarkWithControl.requiredBytes,
      withoutControl: benchmarkWithoutControl.requiredBytes,
    }),
  )

  const autoQwen = resolveLocalGpuTuning({
    config: { defaultPreset: 'qwen-image-2.1', paramsBackend: 'auto', vaeTiling: null },
    hardware: { vramMb: 8192, profile: { vramSource: 'measured' } },
  })
  const explicitQwen = resolveLocalGpuTuning({
    config: { defaultPreset: 'qwen-image-2.1', paramsBackend: 'cpu', vaeTiling: false },
    hardware: { vramMb: 8192, profile: { vramSource: 'measured' } },
  })
  const extraOffload = resolveLocalGpuTuning({
    config: {
      defaultPreset: 'realvisxl-lightning',
      paramsBackend: 'auto',
      vaeTiling: null,
      extraArgs: ['--offload-to-cpu'],
    },
    hardware: { vramMb: 24576, profile: { vramSource: 'measured' } },
  })
  check(
    '显式 paramsBackend / vaeTiling / extraArgs 优先于自动预算',
    autoQwen.paramsBackend === 'disk' &&
      explicitQwen.paramsBackend === 'cpu' &&
      explicitQwen.vaeTiling === false &&
      extraOffload.offloadToCpu === true &&
      extraOffload.source === 'explicit',
  )

  const oomTiling = nextOomTuning({ paramsBackend: '', vaeTiling: false, offloadToCpu: false })
  const oomOffload = nextOomTuning(oomTiling)
  const oomDisk = nextOomTuning(oomOffload)
  check(
    'OOM 降档顺序为 VAE 分块 → CPU offload → 磁盘换页 → 到顶',
    oomTiling?.level === 'vae-tiling' &&
      oomTiling.vaeTiling === true &&
      oomOffload?.level === 'cpu-offload' &&
      oomOffload.offloadToCpu === true &&
      oomDisk?.level === 'disk-params' &&
      oomDisk.paramsBackend === 'disk' &&
      nextOomTuning(oomDisk) === null,
  )

  const preferred = pickPreferredDevice([
    {
      id: 'Vulkan0',
      name: 'Intel Iris Xe Graphics',
      backend: 'vulkan',
      isIntegrated: true,
      vramMb: 4096,
    },
    {
      id: 'Vulkan1',
      name: 'AMD Radeon RX 7600',
      backend: 'vulkan',
      isIntegrated: false,
      vramMb: 8192,
    },
    { id: 'CPU', name: 'CPU', backend: 'cpu' },
  ])
  check('双显卡选择独显而非核显', preferred?.id === 'Vulkan1', preferred?.id)

  const splitArgs = buildServerArgs(
    {
      ...baseConfig,
      splitDiffusion: true,
      llmPath: 'D:\\aigc-local\\models\\Qwen3-4B-Q4_K_M.gguf',
      paramsBackend: 'auto',
      vaeTiling: null,
    },
    {
      port: 1,
      device: {
        id: 'CUDA0',
        name: 'NVIDIA GeForce RTX 4090',
        backend: 'cuda',
        isIntegrated: false,
      },
      hardware: { vramMb: 24576, isIntegrated: false },
    },
  )
  check(
    '分离式 DiT 模型下发 --diffusion-model / --llm / --vae / --diffusion-fa 且不用 -m',
    splitArgs.includes('--diffusion-model') &&
      !splitArgs.includes('-m') &&
      splitArgs.includes('--llm') &&
      splitArgs.includes('--vae') &&
      splitArgs.includes('--diffusion-fa'),
    splitArgs.join(' '),
  )
  check(
    'FLUX.2 Klein 4B 与 Z-Image Turbo 资产表均包含 LLM 与 VAE 组件',
    LOCAL_GPU_MODEL_ASSETS['flux2-klein-4b'].files.some((f) => f.key === 'llmPath') &&
      LOCAL_GPU_MODEL_ASSETS['flux2-klein-4b'].files.some((f) => f.key === 'vaePath') &&
      LOCAL_GPU_MODEL_ASSETS['z-image-turbo'].files.some((f) => f.key === 'llmPath') &&
      LOCAL_GPU_MODEL_ASSETS['z-image-turbo'].files.some((f) => f.key === 'vaePath'),
  )

  console.log('C. 协议映射')
  const parsed = buildSdRequest(payloadOf(), {
    sampling: { sampleMethod: 'euler_a', scheduler: 'discrete' },
  })
  check('Host 载荷可映射', parsed.ok === true, parsed.message ?? '')
  check(
    '提示词 / 负向词透传',
    parsed.request.prompt.includes('reading nook') &&
      parsed.request.negative_prompt.includes('blurry'),
  )
  check(
    '4 步 / CFG 1 / euler_a',
    parsed.request.sample_params.sample_steps === 4 &&
      parsed.request.sample_params.guidance.txt_cfg === 1 &&
      parsed.request.sample_params.sample_method === 'euler_a',
  )
  check(
    '画幅与种子透传',
    parsed.request.width === 1024 && parsed.request.height === 1024 && parsed.request.seed === 42,
  )
  check('VAE tiling 开启', parsed.request.vae_tiling_params.enabled === true)
  check(
    '每一步请求原生潜空间预览，无需额外 VAE 模型',
    parsed.request.preview === 'proj' && parsed.request.preview_interval === 1,
  )
  const previewPayloadOf = (steps) => {
    const base = payloadOf()
    return { ...base, tasks: [{ ...base.tasks[0], steps }] }
  }
  const preview12 = buildSdRequest(previewPayloadOf(12), {
    presetId: 'lustify-endgame-dmd2',
    previewMethod: 'tae',
  })
  const preview25 = buildSdRequest(previewPayloadOf(25), {
    presetId: 'lustify-endgame-dmd2',
    previewMethod: 'tae',
  })
  const preview35 = buildSdRequest(previewPayloadOf(35), {
    presetId: 'lustify-endgame-dmd2',
    previewMethod: 'tae',
  })
  check(
    '长步数任务按总步数自适应拉大 preview_interval',
    preview12.ok &&
      preview12.request.preview_interval === 2 &&
      preview25.ok &&
      preview25.request.preview_interval === 3 &&
      preview35.ok &&
      preview35.request.preview_interval === 4,
    JSON.stringify({
      s12: preview12.request?.preview_interval,
      s25: preview25.request?.preview_interval,
      s35: preview35.request?.preview_interval,
    }),
  )
  const integratedTae25 = buildSdRequest(previewPayloadOf(25), {
    presetId: 'lustify-endgame-dmd2',
    previewMethod: 'tae',
    integrated: true,
    vaeTiling: true,
    vaeTileSize: 512,
    vaeTileOverlap: 0.25,
  })
  check(
    '核显 TAESD 预览翻倍拉大间隔，且透传 512x512 + 0.25 VAE 分块参数',
    integratedTae25.ok &&
      integratedTae25.request.preview_interval === 6 &&
      integratedTae25.request.vae_tiling_params.enabled === true &&
      integratedTae25.request.vae_tiling_params.tile_size_w === 512 &&
      integratedTae25.request.vae_tiling_params.tile_size_h === 512 &&
      integratedTae25.request.vae_tiling_params.target_overlap === 0.25,
    JSON.stringify(integratedTae25.request),
  )
  const fluxRequest = buildSdRequest(payloadOf(), {
    sampling: { sampleMethod: 'euler', scheduler: 'flux2' },
    vaeTiling: false,
  })
  check(
    '模型专用采样参数与高显存 VAE 策略透传',
    fluxRequest.request.sample_params.sample_method === 'euler' &&
      fluxRequest.request.sample_params.scheduler === 'flux2' &&
      fluxRequest.request.vae_tiling_params.enabled === false,
  )

  // ADR-5：本机桥与 Worker 读同一份模型级契约，不再按 loader 名写死参数边界。
  const workerContract = JSON.parse(
    await readFile(new URL('../worker/contract.json', import.meta.url), 'utf8'),
  )
  const presetsById = Object.fromEntries(PRESETS.map((preset) => [preset.id, preset]))
  check(
    '本机生成物与 Worker 契约的模型约束同源',
    ['sdxl-lightning', 'krea-2', 'moss-image', 'flux3-klein', 'flux2-klein-4b'].every((id) => {
      const worker = workerContract.limits.models[id]
      const preset = presetsById[id]
      return (
        Boolean(worker && preset) &&
        worker.sizeStep === preset.sizeStep &&
        worker.promptMaxChars === preset.promptMaxChars &&
        worker.stepsRange?.min === preset.stepsRange?.min &&
        worker.stepsRange?.max === preset.stepsRange?.max &&
        worker.cfgRange?.min === preset.cfgRange?.min &&
        worker.cfgRange?.max === preset.cfgRange?.max &&
        ['img2img', 'hiresFix', 'inpaint', 'reference'].every(
          (operation) =>
            worker.supportedOperations[operation] === preset.supportedOperations[operation],
        )
      )
    }),
  )
  const taskWith = (overrides) => payloadOf({ tasks: [{ ...payloadOf().tasks[0], ...overrides }] })
  const sdxlAligned = buildSdRequest(taskWith({ width: 1032, height: 1032 }), {
    presetId: 'sdxl-lightning',
  })
  check('8px 模型接受 1032 画幅', sdxlAligned.ok === true)
  const sdxlMisaligned = buildSdRequest(taskWith({ width: 1030, height: 1024 }), {
    presetId: 'sdxl-lightning',
  })
  check(
    '8px 模型拒绝非 8 对齐画幅',
    sdxlMisaligned.ok === false && sdxlMisaligned.message.includes('8'),
  )
  const mossAligned = buildSdRequest(
    taskWith({ prompt: 'poster', width: 1024, height: 1024, steps: 30, cfg: 3 }),
    { presetId: 'moss-image' },
  )
  check('16px 模型接受模型采样范围', mossAligned.ok === true)
  const mossMisaligned = buildSdRequest(
    taskWith({ width: 1032, height: 1024, steps: 30, cfg: 3 }),
    { presetId: 'moss-image' },
  )
  check(
    '16px 模型拒绝非 16 对齐画幅',
    mossMisaligned.ok === false && mossMisaligned.message.includes('16'),
  )
  const mossLongPrompt = buildSdRequest(
    taskWith({ prompt: 'x'.repeat(16001), steps: 30, cfg: 3 }),
    { presetId: 'moss-image' },
  )
  check(
    '模型级提示词上限生效',
    mossLongPrompt.ok === false && mossLongPrompt.message.includes('16000'),
  )
  const mossBadSteps = buildSdRequest(taskWith({ steps: 24, cfg: 3 }), { presetId: 'moss-image' })
  check('模型级 steps 下限生效', mossBadSteps.ok === false && mossBadSteps.message.includes('25'))
  const mossBadCfg = buildSdRequest(taskWith({ steps: 30, cfg: 6.5 }), { presetId: 'moss-image' })
  check('模型级 cfg 上限生效', mossBadCfg.ok === false && mossBadCfg.message.includes('6'))
  const mossImg2img = buildSdRequest(
    payloadOf({
      tasks: [{ ...payloadOf().tasks[0], steps: 30, cfg: 3 }],
      reference: { image_b64: TINY_PNG_B64 },
    }),
    { presetId: 'moss-image' },
  )
  check(
    '不支持的 img2img 由操作能力位拒绝',
    mossImg2img.ok === false && mossImg2img.code === 'capability_missing',
  )
  const kreaBadSteps = buildSdRequest(taskWith({ steps: 13, cfg: 0 }), { presetId: 'krea-2' })
  check(
    'Krea stepsRange 来自模型契约',
    kreaBadSteps.ok === false && kreaBadSteps.message.includes('12'),
  )

  const withTwo = buildSdRequest(payloadOf({ tasks: [payloadOf().tasks[0], payloadOf().tasks[0]] }))
  check(
    '一次多任务明确拒绝',
    withTwo.ok === false && withTwo.code === 'invalid_request',
    withTwo.message,
  )

  // 图像编辑：图生图（init_image + strength）与局部重绘（再加 mask_image）。
  const pngB64 = TINY_PNG_B64
  const img2img = buildSdRequest(payloadOf({ reference: { image_b64: pngB64, strength: 0.6 } }))
  check(
    '图生图映射到 init_image + strength',
    img2img.ok === true &&
      img2img.request.init_image === pngB64 &&
      img2img.request.strength === 0.6,
    JSON.stringify({ ok: img2img.ok, strength: img2img.request?.strength }),
  )
  check('图生图不带蒙版字段', img2img.ok === true && img2img.request.mask_image === undefined)
  const clampedStrength = buildSdRequest(
    payloadOf({ reference: { image_b64: pngB64, strength: 1.2 } }),
  )
  check(
    '整图重绘强度按契约钳制到 0.9',
    clampedStrength.ok === true && clampedStrength.request.strength === LIMITS.strength.max,
    String(clampedStrength.request?.strength),
  )
  const dataUrlRef = buildSdRequest(
    payloadOf({ reference: { image_b64: `data:image/png;base64,${pngB64}`, strength: 0.5 } }),
  )
  check('data URL 前缀被剥掉', dataUrlRef.ok === true && dataUrlRef.request.init_image === pngB64)
  const inpaint = buildSdRequest(
    payloadOf({
      reference: { image_b64: pngB64, mask_b64: pngB64, strength: 1.2 },
    }),
  )
  check(
    '局部重绘映射 mask_image 且强度放宽到 1.0',
    inpaint.ok === true &&
      inpaint.request.mask_image === pngB64 &&
      inpaint.request.strength === LIMITS.strength.inpaintMax,
    JSON.stringify({
      mask: Boolean(inpaint.request?.mask_image),
      strength: inpaint.request?.strength,
    }),
  )
  const defaultStrength = buildSdRequest(payloadOf({ reference: { image_b64: pngB64 } }))
  check(
    '缺省强度取契约默认值',
    defaultStrength.ok === true && defaultStrength.request.strength === LIMITS.strength.default,
  )
  const nullStrength = buildSdRequest(
    payloadOf({ reference: { image_b64: pngB64, strength: null } }),
  )
  check(
    'null 强度不误作 0、回落默认值',
    nullStrength.ok === true && nullStrength.request.strength === LIMITS.strength.default,
  )
  const badImage = buildSdRequest(payloadOf({ reference: { image_b64: 'x' } }))
  check(
    '非 PNG / JPEG 参考图被拒绝',
    badImage.ok === false && badImage.code === 'invalid_request',
    badImage.message,
  )
  const nativeReferenceB64 = createTestPng(256, 256).toString('base64')
  const qwenAsset = LOCAL_GPU_MODEL_ASSETS['qwen-image-2.1']
  const qwenArgs = buildServerArgs(
    { ...baseConfig, splitDiffusion: true, llmPath: 'text.gguf', llmVisionPath: 'vision.gguf' },
    { port: 1 },
  )
  check(
    'Qwen 本机带独立视觉编码器启动参数',
    qwenArgs.includes('--llm_vision') && qwenArgs.includes('vision.gguf'),
  )
  const qwenRefs = buildSdRequest(
    payloadOf({ referenceImages: [{ image_b64: nativeReferenceB64 }] }),
    {
      presetId: 'qwen-image-2.1',
      sampling: qwenAsset.sampling,
    },
  )
  check(
    'Qwen 单参考图与专用sigma曲线传入HTTP协议',
    qwenRefs.ok &&
      qwenRefs.request.ref_images[0] === nativeReferenceB64 &&
      qwenRefs.request.sample_params.custom_sigmas.length === 9 &&
      qwenRefs.request.sample_params.custom_sigmas[8] === 0,
  )
  const qwenMulti = buildSdRequest(
    payloadOf({
      referenceImages: [{ image_b64: nativeReferenceB64 }, { image_b64: nativeReferenceB64 }],
    }),
    {
      presetId: 'qwen-image-2.1',
      sampling: qwenAsset.sampling,
    },
  )
  check('Qwen 第二张参考图明确拒绝', !qwenMulti.ok && qwenMulti.message.includes('最多 1 张'))
  const flux9Refs = buildSdRequest(
    payloadOf({
      referenceImages: [{ image_b64: nativeReferenceB64 }, { image_b64: nativeReferenceB64 }],
    }),
    { presetId: 'flux2-klein-9b' },
  )
  check('FLUX 9B 本机量化支持双参考图', flux9Refs.ok && flux9Refs.request.ref_images.length === 2)
  const nativeRefs = buildSdRequest(
    payloadOf({ referenceImages: [{ image_b64: nativeReferenceB64 }] }),
    { presetId: 'flux2-klein-4b' },
  )
  check(
    'Klein 原生参考图映射 ref_images',
    nativeRefs.ok === true &&
      nativeRefs.request.ref_images?.[0] === nativeReferenceB64 &&
      nativeRefs.request.init_image === undefined,
    nativeRefs.ok ? `ref_images=${nativeRefs.request.ref_images.length}` : nativeRefs.message,
  )
  const unsupportedNativeRefs = buildSdRequest(
    payloadOf({ referenceImages: [{ image_b64: nativeReferenceB64 }] }),
    { presetId: 'realvisxl-lightning' },
  )
  check(
    '其他模型的原生参考图明确拒绝',
    unsupportedNativeRefs.ok === false && unsupportedNativeRefs.code === 'capability_missing',
  )
  const localOutpaint = buildSdRequest(
    payloadOf({
      tool: 'outpaint',
      referenceImages: [{ image_b64: nativeReferenceB64 }],
    }),
    { presetId: 'flux2-klein-4b' },
  )
  check(
    'Klein 参考图能力不误放行本机绿画布扩图',
    localOutpaint.ok === false && localOutpaint.code === 'capability_missing',
  )
  const unmaskedOutpaint = buildSdRequest(
    payloadOf({
      tool: 'outpaint',
      reference: { image_b64: nativeReferenceB64 },
    }),
    { presetId: 'flux2-klein-4b' },
  )
  check(
    '无蒙版绿画布扩图直连桥时同样拒绝',
    unmaskedOutpaint.ok === false && unmaskedOutpaint.code === 'capability_missing',
  )
  const misreportedLoader = buildSdRequest(
    payloadOf({ referenceImages: [{ image_b64: nativeReferenceB64 }] }),
    {
      presetId: 'flux2-klein-4b',
      allowNativeReferences: false,
    },
  )
  check(
    '实际本机模型不支持时桥仍拒绝',
    misreportedLoader.ok === false && misreportedLoader.code === 'capability_missing',
  )
  const tooSmallNativeReference = buildSdRequest(
    payloadOf({ referenceImages: [{ image_b64: pngB64 }] }),
    { presetId: 'flux2-klein-4b' },
  )
  check(
    '尺寸低于契约下限的原生参考图明确拒绝',
    tooSmallNativeReference.ok === false && tooSmallNativeReference.code === 'invalid_request',
  )
  const upscaleBridge = buildSdRequest({
    tool: 'upscale',
    jobId: 'j_up-01',
    reference: { image_b64: pngB64 },
  })
  check(
    '超分请求在桥入口明确拒绝',
    upscaleBridge.ok === false && upscaleBridge.code === 'capability_missing',
    upscaleBridge.message,
  )

  // Phase 2A：depth 控制图原样透传 `control_type=depth`，不经过线稿的极性改写。
  const depthPngB64 = createTestPng(256, 256).toString('base64')
  const depthControl = buildSdRequest(
    payloadOf({
      control: { mode: 'depth', image_b64: depthPngB64, strength: 0.65, end: 0.75, invert: false },
    }),
    { presetId: 'realvisxl-lightning', hasControlNet: true },
  )
  check(
    'depth 控制图映射 control_type=depth 且原样透传像素',
    depthControl.ok === true &&
      depthControl.request.control_type === 'depth' &&
      depthControl.request.control_strength === 0.65 &&
      depthControl.request.control_image === depthPngB64,
    depthControl.ok
      ? JSON.stringify({ type: depthControl.request.control_type })
      : depthControl.message,
  )
  const depthInverted = buildSdRequest(
    payloadOf({
      control: { mode: 'depth', image_b64: depthPngB64, strength: 0.6, invert: true },
    }),
    { presetId: 'realvisxl-lightning', hasControlNet: true },
  )
  check(
    'depth 的 invert 只作元数据，本机桥不改写控制图字节',
    depthInverted.ok === true && depthInverted.request.control_image === depthPngB64,
    depthInverted.ok ? 'unchanged' : depthInverted.message,
  )
  const combined = buildSdRequest(payloadOf({
    reference: { image_b64: depthPngB64, strength: 0.6 },
    control: { mode: 'depth', image_b64: depthPngB64, strength: 0.65 },
  }), { presetId: 'realvisxl-lightning', hasControlNet: true })
  check('SDXL 整图重绘同时透传底图与结构控制图', combined.ok
    && combined.request.init_image === depthPngB64 && combined.request.control_image === depthPngB64
    && combined.request.strength === 0.6 && combined.request.control_strength === 0.65)
  const combinedMask = buildSdRequest(payloadOf({
    reference: { image_b64: depthPngB64, mask_b64: depthPngB64 },
    control: { mode: 'depth', image_b64: depthPngB64 },
  }), { presetId: 'realvisxl-lightning', hasControlNet: true })
  check('结构控制与蒙版保持互斥', !combinedMask.ok && combinedMask.code === 'invalid_request')
  const oldHealth = localGpuHealthPayload({ config: { defaultPreset: 'realvisxl-lightning' }, info: { controlImg2img: false } })
  const newHealth = localGpuHealthPayload({ config: { defaultPreset: 'realvisxl-lightning' }, info: { controlImg2img: true } })
  check('旧引擎不声明组合能力，已协商引擎声明组合能力', !oldHealth.capabilities.control_img2img && newHealth.capabilities.control_img2img)
  const controlWithoutWeight = buildSdRequest(
    payloadOf({
      control: { mode: 'depth', image_b64: depthPngB64 },
    }),
    { presetId: 'realvisxl-lightning', hasControlNet: false },
  )
  check(
    '未挂载 ProMax 权重时 depth 明确拒绝而非静默丢弃',
    controlWithoutWeight.ok === false && controlWithoutWeight.code === 'local_model_missing',
  )
  const controlOnChroma = buildSdRequest(
    payloadOf({
      control: { mode: 'depth', image_b64: depthPngB64 },
    }),
    { presetId: 'chroma1-hd', hasControlNet: true },
  )
  check(
    '非 SDXL 模型的 depth 请求明确拒绝',
    controlOnChroma.ok === false && controlOnChroma.code === 'capability_missing',
  )

  // 蒙版尺寸归一：sd.cpp 要求 mask_image 与 init_image 同宽高，客户端涂抹画布长边上限 1024。
  const initPng = createTestPng(40, 24)
  const maskPng = createMaskPng(64, 64)
  const initSize = imageSizeOf(initPng)
  check('PNG 宽高读取', initSize?.width === 40 && initSize?.height === 24, JSON.stringify(initSize))
  const maskSize = imageSizeOf(maskPng)
  check('蒙版宽高读取', maskSize?.width === 64 && maskSize?.height === 64, JSON.stringify(maskSize))
  const sameMask = normalizeMaskImage(maskPng, { width: 64, height: 64 })
  check(
    '同尺寸蒙版原样透传',
    sameMask.ok === true && sameMask.resized === false && sameMask.buffer.equals(maskPng),
  )
  const resizedMask = normalizeMaskImage(maskPng, { width: 40, height: 24 })
  const resizedHeader = resizedMask.ok ? maskCodec.pngHeaderOf(resizedMask.buffer) : null
  check(
    '蒙版缩放到目标尺寸并归一为 1 通道',
    resizedMask.ok === true &&
      resizedMask.resized === true &&
      resizedHeader?.width === 40 &&
      resizedHeader?.height === 24 &&
      resizedHeader?.colorType === 0,
    JSON.stringify(resizedHeader),
  )
  const decodedMask = resizedMask.ok ? maskCodec.decodeGrayPng(resizedMask.buffer) : null
  check(
    '缩放后白块仍在中央、边缘为黑',
    decodedMask?.ok === true &&
      decodedMask.gray[Math.floor(24 / 2) * 40 + Math.floor(40 / 2)] === 255 &&
      decodedMask.gray[0] === 0 &&
      decodedMask.gray[39] === 0,
    JSON.stringify({ center: decodedMask?.ok ? decodedMask.gray[12 * 40 + 20] : null }),
  )
  const jpegHeader = (() => {
    const app0 = Buffer.from([
      0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00,
      0x01, 0x00, 0x00,
    ])
    const sof = Buffer.alloc(19)
    sof[0] = 0xff
    sof[1] = 0xc0
    sof.writeUInt16BE(17, 2)
    sof[4] = 8
    sof.writeUInt16BE(24, 5)
    sof.writeUInt16BE(40, 7)
    sof[9] = 3
    return Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff]),
      app0,
      Buffer.from([0xff, 0xff]),
      sof,
      Buffer.from([0xff, 0xd9]),
    ])
  })()
  const jpegSize = imageSizeOf(jpegHeader)
  check(
    'JPEG 宽高读取（含 0xFF 填充字节）',
    jpegSize?.format === 'jpeg' && jpegSize.width === 40 && jpegSize.height === 24,
    JSON.stringify(jpegSize),
  )
  const badMask = normalizeMaskImage(Buffer.from('not a png'), { width: 40, height: 24 })
  check(
    '非 PNG 蒙版明确拒绝',
    badMask.ok === false && badMask.message.includes('PNG'),
    badMask.message,
  )

  // 端到端映射：底图 40×24 + 蒙版 64² → 桥下发的 mask_image 已缩放到 40×24。
  const scaledRequest = buildSdRequest(
    payloadOf({
      reference: {
        image_b64: initPng.toString('base64'),
        mask_b64: maskPng.toString('base64'),
        strength: 0.9,
      },
    }),
  )
  const scaledMaskHeader = scaledRequest.ok
    ? maskCodec.pngHeaderOf(Buffer.from(scaledRequest.request.mask_image, 'base64'))
    : null
  check(
    '桥在提交前把蒙版对齐到底图',
    scaledRequest.ok === true && scaledMaskHeader?.width === 40 && scaledMaskHeader?.height === 24,
    JSON.stringify(scaledMaskHeader),
  )
  const jpegRequest = buildSdRequest(
    payloadOf({
      reference: {
        image_b64: jpegHeader.toString('base64'),
        mask_b64: maskPng.toString('base64'),
        strength: 0.9,
      },
    }),
  )
  check(
    'JPEG 底图同样按头部宽高对齐蒙版',
    jpegRequest.ok === true &&
      maskCodec.pngHeaderOf(Buffer.from(jpegRequest.request.mask_image, 'base64'))?.width === 40,
    jpegRequest.message ?? '',
  )

  const done = mapSdJobToRemote(
    {
      status: 'completed',
      started: 1_000,
      completed: 61_000,
      progress: { stage: 'encoding', stage_elapsed_ms: 2_000 },
      result: { images: [{ b64_json: 'aGVsbG8=' }] },
    },
    {
      id: 'j_1-01',
      steps: 4,
      width: 1024,
      height: 1024,
      modelId: 'model.gguf',
      seed: 43,
      loadSeconds: 5,
    },
  )
  check(
    '完成态映射 done',
    done.status === 'done' && done.results[0].image_b64 === 'aGVsbG8=',
    done.status,
  )
  check('完成态保留实际单张种子', done.results[0].seed === 43)
  check('完成态带步数', done.progress.step === 4 && done.progress.steps === 4)
  check(
    '完成态回传纯生成耗时并扣除模型加载与最终编码',
    done.results[0].seconds === 53,
    String(done.results[0].seconds),
  )

  const running = mapSdJobToRemote(
    {
      status: 'generating',
      progress: { stage: 'sampling', completed: 2, total: 4, unit: 'steps' },
    },
    { id: 'j_1-01', steps: 4 },
  )
  check(
    '生成中带步骤进度',
    running.status === 'running' && running.progress.step === 2 && running.progress.steps === 4,
  )

  const previewPng = createTestPng(64, 96).toString('base64')
  const previewRecord = { id: 'preview-job', steps: 4 }
  const intermediate = mapSdJobToRemote(
    {
      status: 'generating',
      progress: { stage: 'sampling', completed: 2, total: 4 },
      preview: { b64_json: previewPng, step: 2, total_steps: 4 },
    },
    previewRecord,
  )
  check(
    '本机 PNG 预览在 generating 时透传给 Host',
    intermediate.status === 'running' &&
      intermediate.preview?.url === `data:image/png;base64,${previewPng}` &&
      intermediate.preview.width === 64 &&
      intermediate.preview.height === 96 &&
      intermediate.preview.step === 2 &&
      intermediate.results === undefined,
  )
  previewRecord.preview = intermediate.preview
  const decoding = mapSdJobToRemote(
    { status: 'generating', progress: { stage: 'vae_decode', completed: 0, total: 1 } },
    previewRecord,
  )
  check('最终解码时保留最后预览', decoding.preview === intermediate.preview)
  const olderPreview = mapSdJobToRemote(
    { status: 'generating', preview: { b64_json: previewPng, step: 1, total_steps: 4 } },
    previewRecord,
  )
  check('迟到的预览不倒退', olderPreview.preview?.step === 2)
  const invalidPreview = mapSdJobToRemote(
    { status: 'generating', preview: { b64_json: 'x'.repeat(384_001), step: 3, total_steps: 4 } },
    previewRecord,
  )
  check('过大的原生预览回退到上一张有效预览', invalidPreview.preview === intermediate.preview)
  const finalPreview = mapSdJobToRemote(
    { status: 'completed', result: { images: [{ b64_json: 'aGVsbG8=' }] } },
    previewRecord,
  )
  check(
    '终态清理预览、预览不计入最终图片',
    !finalPreview.preview && finalPreview.results.length === 1,
  )

  // TAE 高质量预览：资产映射、启动参数、签名、请求切换、高清 PNG 缩略与离线优雅降级。
  check(
    'TAE 资产按模型家族映射（SDXL / Z-Image / FLUX.2 / Qwen-Image 降级）',
    localGpuPreviewTaeOf('realvisxl-lightning')?.id === 'taesdxl' &&
      localGpuPreviewTaeOf('realvisxl-lightning', 'quality-q8')?.id === 'taesdxl' &&
      localGpuPreviewTaeOf('z-image-turbo')?.id === 'taef1' &&
      localGpuPreviewTaeOf('flux2-klein-4b')?.id === 'taef2' &&
      localGpuPreviewTaeOf('flux2-klein-9b')?.id === 'taef2' &&
      localGpuPreviewTaeOf('qwen-image-2.1') === null &&
      Object.keys(LOCAL_GPU_PREVIEW_TAE_ASSETS).length >= 3,
  )
  const taeArgs = buildServerArgs(
    {
      modelPath: 'D:\\aigc-local\\models\\realvis.gguf',
      vaePath: 'D:\\aigc-local\\models\\vae.safetensors',
      taesdPath: 'D:\\aigc-local\\models\\preview\\taesdxl.safetensors',
    },
    { port: 19999 },
  )
  const taeIndex = taeArgs.indexOf('--taesd')
  check(
    '配置 taesdPath 时传入 --taesd 与 --taesd-preview-only（终图仍走完整 VAE）',
    taeIndex > -1 &&
      taeArgs[taeIndex + 1] === 'D:\\aigc-local\\models\\preview\\taesdxl.safetensors' &&
      taeArgs.includes('--taesd-preview-only'),
    taeArgs.join(' '),
  )
  const noTaeArgs = buildServerArgs(
    { modelPath: 'D:\\aigc-local\\models\\realvis.gguf' },
    { port: 19999 },
  )
  check(
    '未配置 taesdPath 时不传 --taesd',
    !noTaeArgs.includes('--taesd') && !noTaeArgs.includes('--taesd-preview-only'),
  )
  check(
    'taesdPath 纳入本机配置签名',
    localGpuSignatureOf({ modelPath: 'a.gguf' }) !==
      localGpuSignatureOf({ modelPath: 'a.gguf', taesdPath: 'taesdxl.safetensors' }),
  )
  const taeRequest = buildSdRequest(payloadOf(), { previewMethod: 'tae' })
  check(
    '挂载 TAE 时请求 preview: tae',
    taeRequest.ok &&
      taeRequest.request.preview === 'tae' &&
      taeRequest.request.preview_interval === 1,
  )

  const hiresPreviewPng = createTestPng(512, 256)
  const shrunk = resizePngPreview(hiresPreviewPng, 256)
  check(
    '高清 TAE 预览图等比缩放到长边 <=256px',
    shrunk !== null &&
      shrunk.resized === true &&
      shrunk.width === 256 &&
      shrunk.height === 128 &&
      imageSizeOf(shrunk.buffer)?.width === 256 &&
      imageSizeOf(shrunk.buffer)?.height === 128,
    JSON.stringify(
      shrunk && { width: shrunk.width, height: shrunk.height, resized: shrunk.resized },
    ),
  )
  const smallUnchanged = resizePngPreview(createTestPng(128, 128), 256)
  check(
    '<=256px 的预览图原样返回不重复压缩',
    smallUnchanged !== null && smallUnchanged.resized === false,
  )
  const taeMapped = mapSdJobToRemote(
    {
      status: 'generating',
      progress: { stage: 'sampling', completed: 3, total: 4 },
      preview: { b64_json: hiresPreviewPng.toString('base64'), step: 3, total_steps: 4 },
    },
    { id: 'tae-preview-job', steps: 4 },
  )
  check(
    'TAE 全分辨率预览帧经桥缩放后通过 generationPreviewOf 契约',
    taeMapped.status === 'running' &&
      taeMapped.preview?.width === 256 &&
      taeMapped.preview?.height === 128 &&
      taeMapped.preview?.step === 3 &&
      taeMapped.preview?.url.startsWith('data:image/png;base64,'),
    JSON.stringify(
      taeMapped.preview && {
        width: taeMapped.preview.width,
        height: taeMapped.preview.height,
        step: taeMapped.preview.step,
      },
    ),
  )

  const taeOfflineDir = join(tmpdir(), `aigc-tae-offline-${Date.now()}`)
  const taeOffline = await ensureLocalPreviewTae('realvisxl-lightning', {
    modelsDir: taeOfflineDir,
    download: async () => {
      throw new Error('network offline')
    },
  })
  check(
    'TAE 离线下载失败时优雅降级返回空路径，不阻塞生图',
    taeOffline.path === '' && taeOffline.downloaded === false,
  )
  const taeUnsupported = await ensureLocalPreviewTae('qwen-image-2.1', {
    modelsDir: taeOfflineDir,
    download: async () => {
      throw new Error('should not download')
    },
  })
  check(
    '无对应 TAE 的模型不触发下载直接返回空路径',
    taeUnsupported.path === '' && taeUnsupported.asset === null,
  )
  await rm(taeOfflineDir, { recursive: true, force: true })

  const failed = mapSdJobToRemote(
    {
      status: 'failed',
      error: { message: 'VK_ERROR_OUT_OF_DEVICE_MEMORY' },
    },
    { id: 'j_1-01', steps: 4 },
  )
  check(
    'OOM 映射 oom',
    failed.status === 'failed' && failed.error.code === 'oom',
    failed.error.code,
  )
  const ramFailed = mapSdJobToRemote(
    {
      status: 'failed',
      error: {
        message:
          'RAM weight capacity exceeded. Requested 0 bytes, 0 bytes available, 0 bytes resident',
      },
    },
    { id: 'j_1-02', steps: 4 },
  )
  check(
    'RAM 权重容量不足映射 oom',
    ramFailed.status === 'failed' && ramFailed.error.code === 'oom',
    ramFailed.error.code,
  )

  console.log('D. 协议桥')
  let submitted = null
  const cancelledIds = []
  const ensureCalls = []
  let nativeSnapshot = {
    status: 'generating',
    preview: { b64_json: previewPng, step: 2, total_steps: 4 },
    progress: { stage: 'sampling', completed: 2, total: 4 },
  }
  const fakeRuntime = {
    alive: true,
    info: () => ({
      pid: 1234,
      endpointUrl: 'http://127.0.0.1:1',
      gpu: { name: 'AMD Radeon(TM) 880M Graphics', driverVersion: '32.0.31019.2002' },
      modelId: 'model.gguf',
    }),
    health: async () => ({ ok: true, phase: 'ready' }),
    submit: async (request) => {
      submitted = request
      return { id: 'sd-job-1', status: 'queued' }
    },
    job: async () => nativeSnapshot,
    cancel: async (id) => {
      if (id === 'fail-job') return false
      cancelledIds.push(id)
      return true
    },
    logsSince: () => ({ lines: ['line-1', 'line-2'], next: 2 }),
  }
  let bridgeConfig = { modelPath: 'D:\\aigc-local\\models\\model.gguf', idleTimeoutSec: 300 }
  let clipOnCpuSwitches = 0
  const bridge = createLocalGpuBridge({
    runtime: fakeRuntime,
    config: bridgeConfig,
    token: 'test-token',
    resolveModel: (presetId) => {
      if (presetId === 'flux2-klein-4b') {
        return {
          presetId,
          loader: 'flux2',
          modelPath: 'D:\\aigc-local\\models\\flux2-klein-4b.gguf',
          vaePath: '',
          llmPath: '',
        }
      }
      if (presetId === 'tokenizer-switch') {
        return {
          presetId: 'sdxl-lightning',
          loader: 'sdxl-lora',
          modelPath: 'D:\\aigc-local\\models\\model.gguf',
          tokenizerPath: 'D:\\aigc-local\\models\\tokenizer.json',
        }
      }
      if (presetId === 'split-switch') {
        return {
          presetId: 'sdxl-lightning',
          loader: 'sdxl-lora',
          modelPath: 'D:\\aigc-local\\models\\model.gguf',
          splitDiffusion: true,
        }
      }
      return null
    },
    onEnsureModel: async (_presetId, resolved) => {
      ensureCalls.push(resolved)
      return null
    },
    onEnsureClipOnCpu: async () => {
      clipOnCpuSwitches += 1
      bridgeConfig = { ...bridgeConfig, clipOnCpu: true }
      return { runtime: fakeRuntime, config: bridgeConfig }
    },
  })
  const endpointUrl = await bridge.start()
  try {
    const unauthorized = await fetch(`${endpointUrl}/health`)
    check('健康检查需要 Bearer', unauthorized.status === 401, String(unauthorized.status))

    const health = await fetch(`${endpointUrl}/health`, {
      headers: { authorization: 'Bearer test-token' },
    }).then((res) => res.json())
    check('健康载荷协议版本', health.protocol_version === PROTOCOL_VERSION, health.protocol_version)
    check(
      '健康载荷能力位',
      health.capabilities.result_modes.join(',') === 'inline' &&
        health.capabilities.events === false &&
        health.capabilities.tools.includes('generate'),
    )
    check(
      'RealVis 健康载荷声明局部重绘可用、原生参考图不可用',
      health.capabilities.inpaint === true && health.capabilities.reference === false,
      JSON.stringify({
        inpaint: health.capabilities.inpaint,
        reference: health.capabilities.reference,
      }),
    )
    check('健康载荷硬件名', health.hardware.gpu_name.includes('880M'), health.hardware.gpu_name)

    const submit = await fetch(`${endpointUrl}/generate`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify(payloadOf()),
    }).then((res) => res.json())
    check('协议桥接受提交', submit.job_id === 'j_abcd1234-01', submit.job_id)
    await new Promise((resolve) => setTimeout(resolve, 30))
    check(
      '提交到 sd-server 的请求已映射',
      submitted?.sample_params?.sample_steps === 4,
      JSON.stringify(submitted?.sample_params ?? {}),
    )
    check(
      '普通 1K 请求不触发文本编码器 CPU 重启',
      clipOnCpuSwitches === 0,
      String(clipOnCpuSwitches),
    )

    const highResTask = {
      ...payloadOf().tasks[0],
      width: 1536,
      height: 1024,
    }
    const highRes = await fetch(`${endpointUrl}/generate`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify(payloadOf({ jobId: 'j_high_res_clip_1', tasks: [highResTask] })),
    }).then((res) => res.json())
    await until(
      '高分请求准备 clip-on-cpu',
      () => clipOnCpuSwitches === 1 && submitted?.vae_tiling_params?.enabled === true,
    )
    check(
      '高分请求重启到 TE CPU 并强制 VAE tiling',
      highRes.job_id === 'j_high_res_clip_1' &&
        1536 * 1024 > LOCAL_GPU_HIGH_RESOLUTION_PIXELS &&
        submitted?.vae_tiling_params?.enabled === true,
      JSON.stringify({
        switches: clipOnCpuSwitches,
        tiling: submitted?.vae_tiling_params?.enabled,
      }),
    )
    await fetch(`${endpointUrl}/generate`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify(payloadOf({ jobId: 'j_high_res_clip_2', tasks: [highResTask] })),
    })
    check('后续高分请求复用 TE CPU 进程', clipOnCpuSwitches === 1, String(clipOnCpuSwitches))

    const repeat = await fetch(`${endpointUrl}/generate`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify(payloadOf()),
    }).then((res) => res.json())
    check('同 jobId 幂等返回', repeat.job_id === submit.job_id, repeat.job_id)

    const cancelHost = await fetch(`${endpointUrl}/cancel`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ id: submit.job_id }),
    })
    check(
      'Host jobId 取消映射到 sd-server id',
      cancelHost.status === 200 && cancelledIds.includes('sd-job-1'),
      String(cancelHost.status),
    )
    const cancelRaw = await fetch(`${endpointUrl}/cancel`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'raw-sd-job' }),
    })
    check(
      '原始 sd-server job id 可直接取消',
      cancelRaw.status === 200 && cancelledIds.includes('raw-sd-job'),
      String(cancelRaw.status),
    )
    const cancelMissing = await fetch(`${endpointUrl}/cancel`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'j_missing' }),
    })
    check('未知 Host jobId 返回 404', cancelMissing.status === 404, String(cancelMissing.status))
    const cancelMissingBody = await fetch(`${endpointUrl}/cancel`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: '{}',
    })
    check(
      '缺少取消 id 返回 400',
      cancelMissingBody.status === 400,
      String(cancelMissingBody.status),
    )
    const cancelFailed = await fetch(`${endpointUrl}/cancel`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'fail-job' }),
    })
    check('引擎拒绝取消返回 409', cancelFailed.status === 409, String(cancelFailed.status))

    for (const [jobId, presetId] of [
      ['j_token-01', 'tokenizer-switch'],
      ['j_split-01', 'split-switch'],
    ]) {
      const switched = await fetch(`${endpointUrl}/generate`, {
        method: 'POST',
        headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
        body: JSON.stringify(payloadOf({ jobId, presetId })),
      })
      check(`${presetId} 触发模型切换`, switched.status === 202, String(switched.status))
    }
    check(
      'tokenizerPath / splitDiffusion 变化触发 ensureModel',
      ensureCalls.some((item) => item.tokenizerPath?.endsWith('tokenizer.json')) &&
        ensureCalls.some((item) => item.splitDiffusion === true),
    )

    const changed = await fetch(`${endpointUrl}/generate`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify(
        payloadOf({ tasks: [{ ...payloadOf().tasks[0], prompt: 'different' }] }),
      ),
    })
    check('同 jobId 不同参数被拒绝', changed.status === 409, String(changed.status))

    nativeSnapshot = {
      status: 'generating',
      progress: { stage: 'loading', elapsed_ms: 6_000, stage_elapsed_ms: 6_000 },
    }
    const loadingJob = await fetch(`${endpointUrl}/job?id=${submit.job_id}`, {
      headers: { authorization: 'Bearer test-token' },
    }).then((res) => res.json())
    check('桥观测模型加载阶段', loadingJob.status === 'running')
    nativeSnapshot = {
      status: 'generating',
      progress: { stage: 'preparing', elapsed_ms: 8_000, stage_elapsed_ms: 2_000 },
    }
    await fetch(`${endpointUrl}/job?id=${submit.job_id}`, {
      headers: { authorization: 'Bearer test-token' },
    })
    nativeSnapshot = {
      status: 'generating',
      preview: { b64_json: previewPng, step: 2, total_steps: 4 },
      progress: {
        stage: 'sampling',
        completed: 2,
        total: 4,
        elapsed_ms: 14_000,
        stage_elapsed_ms: 6_000,
      },
    }
    const intermediateJob = await fetch(`${endpointUrl}/job?id=${submit.job_id}`, {
      headers: { authorization: 'Bearer test-token' },
    }).then((res) => res.json())
    check(
      '真实桥轮询在完成前提供 PNG 预览',
      intermediateJob.status === 'running' &&
        intermediateJob.preview?.step === 2 &&
        intermediateJob.preview?.url.startsWith('data:image/png;base64,'),
    )
    nativeSnapshot = {
      status: 'generating',
      progress: {
        stage: 'vae_decode',
        completed: 0,
        total: 1,
        elapsed_ms: 20_000,
        stage_elapsed_ms: 1_000,
      },
    }
    const decodingJob = await fetch(`${endpointUrl}/job?id=${submit.job_id}`, {
      headers: { authorization: 'Bearer test-token' },
    }).then((res) => res.json())
    check('桥在后续查询保留预览', decodingJob.preview?.url === intermediateJob.preview?.url)
    nativeSnapshot = {
      status: 'completed',
      result: { images: [{ b64_json: 'aGVsbG8=' }] },
      progress: {
        stage: 'encoding',
        completed: 4,
        total: 4,
        unit: 'steps',
        elapsed_ms: 28_000,
        stage_elapsed_ms: 1_000,
      },
    }
    const job = await fetch(`${endpointUrl}/job?id=${submit.job_id}`, {
      headers: { authorization: 'Bearer test-token' },
    }).then((res) => res.json())
    check(
      '任务完成映射',
      job.status === 'done' && job.results[0].image_b64 === 'aGVsbG8=',
      job.status,
    )
    check('桥返回提交时的种子', job.results[0].seed === 42)
    check(
      '桥拆分冷加载与纯生成耗时',
      job.load_seconds === 8 && job.results[0].seconds === 19,
      JSON.stringify({
        loadSeconds: job.load_seconds,
        inferSeconds: job.results[0].seconds,
      }),
    )

    const logs = await fetch(`${endpointUrl}/logs?since=0`, {
      headers: { authorization: 'Bearer test-token' },
    }).then((res) => res.json())
    check('日志游标', logs.lines.length === 2 && logs.next === 2)

    const reference = await fetch(`${endpointUrl}/generate`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify(
        payloadOf({
          jobId: 'j_ref-01',
          reference: { image_b64: TINY_PNG_B64, mask_b64: TINY_PNG_B64, strength: 0.9 },
        }),
      ),
    })
    check('桥接受局部重绘载荷', reference.status === 202, String(reference.status))
    await new Promise((resolve) => setTimeout(resolve, 30))
    check(
      '局部重绘请求带蒙版与底图',
      submitted?.init_image === TINY_PNG_B64 &&
        submitted?.mask_image === TINY_PNG_B64 &&
        submitted?.strength === 0.9,
      JSON.stringify({
        init: Boolean(submitted?.init_image),
        mask: Boolean(submitted?.mask_image),
        strength: submitted?.strength,
      }),
    )

    const unsupportedNativeReference = await fetch(`${endpointUrl}/generate`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify(
        payloadOf({ jobId: 'j_ref-02', referenceImages: [{ image_b64: nativeReferenceB64 }] }),
      ),
    })
    check(
      '桥对非 Klein 模型拒绝原生参考图',
      unsupportedNativeReference.status === 400,
      String(unsupportedNativeReference.status),
    )

    const kleinReference = await fetch(`${endpointUrl}/generate`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify(
        payloadOf({
          jobId: 'j_ref-03',
          presetId: 'flux2-klein-4b',
          referenceImages: [{ image_b64: nativeReferenceB64 }],
        }),
      ),
    })
    check('桥接受 Klein 原生参考图', kleinReference.status === 202, String(kleinReference.status))
    await new Promise((resolve) => setTimeout(resolve, 30))
    check(
      'Klein 原生参考图通过 ref_images 传给 sd-server',
      submitted?.ref_images?.[0] === nativeReferenceB64 && !submitted?.init_image,
    )

    const repeatedReference = await fetch(`${endpointUrl}/generate`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify(
        payloadOf({
          jobId: 'j_ref-04',
          presetId: 'flux2-klein-4b',
          referenceImages: [{ image_b64: nativeReferenceB64 }, { image_b64: nativeReferenceB64 }],
        }),
      ),
    })
    check(
      '桥接受 Klein 双参考图',
      repeatedReference.status === 202,
      String(repeatedReference.status),
    )
    await new Promise((resolve) => setTimeout(resolve, 30))
    check(
      '双参考图保持传入顺序',
      submitted?.ref_images?.length === 2 &&
        submitted.ref_images.every((image) => image === nativeReferenceB64),
    )
  } finally {
    await bridge.stop()
  }

  let oomSubmitCount = 0
  let oomDowngradeCalls = 0
  const oomRequests = []
  const oomRuntime = {
    hardware: { vramMb: 8192 },
    info: () => ({ pid: 42, endpointUrl: 'http://127.0.0.1:1', gpu: { name: 'Mock 8G' } }),
    health: async () => ({ ok: true, phase: 'ready' }),
    submit: async (request) => {
      oomSubmitCount += 1
      oomRequests.push({
        ...request,
        vae_tiling_params: { ...(request?.vae_tiling_params ?? {}) },
      })
      if (oomSubmitCount === 1) throw new Error('CUDA out of memory. Tried to allocate 2.00 GiB')
      return { id: 'sd_oom_retry' }
    },
    job: async () => ({
      status: 'generating',
      progress: { stage: 'sampling', completed: 1, total: 4 },
    }),
    logsSince: () => ({ lines: [], next: 0 }),
  }
  const oomBridge = createLocalGpuBridge({
    runtime: oomRuntime,
    config: {
      modelPath: 'D:\\aigc-local\\models\\model.gguf',
      defaultPreset: 'realvisxl-lightning',
      vaeTiling: false,
    },
    token: 'oom-token',
    onOomDowngrade: async () => {
      oomDowngradeCalls += 1
      return {
        runtime: oomRuntime,
        config: {
          modelPath: 'D:\\aigc-local\\models\\model.gguf',
          defaultPreset: 'realvisxl-lightning',
        },
        tuning: { level: 'vae-tiling' },
      }
    },
  })
  const oomUrl = await oomBridge.start()
  try {
    const oomResponse = await fetch(`${oomUrl}/generate`, {
      method: 'POST',
      headers: { authorization: 'Bearer oom-token', 'content-type': 'application/json' },
      body: JSON.stringify(payloadOf({ jobId: 'j_oom_retry' })),
    })
    check(
      'OOM 首次提交返回 202 并在后台降档重试',
      oomResponse.status === 202,
      String(oomResponse.status),
    )
    await until('OOM 降档后重新提交', () => oomSubmitCount === 2)
    await new Promise((resolve) => setTimeout(resolve, 20))
    const oomJob = await fetch(`${oomUrl}/job?id=j_oom_retry`, {
      headers: { authorization: 'Bearer oom-token' },
    }).then((res) => res.json())
    check(
      'OOM 只降档一次后恢复运行',
      oomDowngradeCalls === 1 &&
        oomSubmitCount === 2 &&
        oomJob.status === 'running' &&
        oomRequests[0]?.vae_tiling_params?.enabled === false &&
        oomRequests[1]?.vae_tiling_params?.enabled === true,
      JSON.stringify({
        downgradeCalls: oomDowngradeCalls,
        submits: oomSubmitCount,
        status: oomJob.status,
      }),
    )
  } finally {
    await oomBridge.stop()
  }

  const sampleHealth = localGpuHealthPayload({
    info: { gpu: { name: 'AMD Radeon 880M' } },
    health: { ok: false, phase: 'error', error: 'boom' },
    config: { modelPath: 'model.gguf' },
  })
  check(
    '错误健康态透传 last_error',
    sampleHealth.phase === 'error' && sampleHealth.last_error === 'boom',
  )
  const kleinHealth = localGpuHealthPayload({
    info: { gpu: { name: 'AMD Radeon 880M' } },
    health: { ok: true, phase: 'ready' },
    config: { defaultPreset: 'flux2-klein-4b', modelPath: 'flux2-klein-4b.gguf' },
  })
  check('FLUX.2 Klein 健康能力声明支持原生参考图', kleinHealth.capabilities.reference === true)

  console.log('E. Provider 配置缺失')
  const provider = createLocalGpuProvider({
    options: {
      getLocalGpuConfig: () => ({
        ok: false,
        errors: ['模型文件不存在'],
        config: {},
        configPath: 'C:\\Users\\test\\AppData\\Roaming\\aigc-studio\\local-gpu.json',
      }),
    },
  })
  try {
    await provider.provision(null, {})
    check('缺配置时 provision 报错', false, '没有抛错')
  } catch (error) {
    check('缺模型配置时给出 local_model_missing', error?.code === 'local_model_missing', error?.code)
    check(
      '错误文案带配置文件路径',
      String(error?.message).includes('local-gpu.json'),
      error?.message,
    )
  }

  console.log('F. 多模型映射与可视化配置路由')
  const routeDir = await mkdtemp(join(tmpdir(), 'aigc-local-gpu-route-'))
  try {
    const srv = join(routeDir, 'sd-server.exe')
    const m1 = join(routeDir, 'realvisxl.gguf')
    const m2 = join(routeDir, 'sdxl-lightning.gguf')
    await writeFile(srv, '')
    await writeFile(m1, Buffer.alloc(1024))
    await writeFile(m2, Buffer.alloc(1024))

    const saved = await saveLocalGpuConfig({
      root: routeDir,
      patch: {
        serverPath: srv,
        modelPath: m1,
        paramsBackend: 'disk',
        idleTimeoutSec: 360,
        models: {
          'sdxl-lightning': { modelPath: m2 },
        },
      },
      env: {},
    })
    check(
      'saveLocalGpuConfig 写入并校验通过',
      saved.ok && saved.result.ok,
      saved.result?.errors?.join('; '),
    )
    const resolvedDefault = resolveLocalGpuModel(saved.result.config, 'realvisxl-lightning')
    const resolvedMapped = resolveLocalGpuModel(saved.result.config, 'sdxl-lightning')
    const resolvedUnknown = resolveLocalGpuModel(saved.result.config, 'flux2-klein-9b')
    check(
      'resolveLocalGpuModel 默认与显式映射解析正确',
      resolvedDefault?.modelPath === m1 &&
        resolvedMapped?.modelPath === m2 &&
        resolvedUnknown === null,
    )
    const pub = publicLocalGpuView(saved.result)
    check(
      'publicLocalGpuView 汇总已配置预设列表',
      pub.configuredPresets.includes('realvisxl-lightning') &&
        pub.configuredPresets.includes('sdxl-lightning'),
    )

    // Bridge 多模型校验与热切换回调
    let switchedTo = ''
    const multiBridge = createLocalGpuBridge({
      runtime: fakeRuntime,
      config: saved.result.config,
      token: 'multi-tok',
      onEnsureModel: async (_id, resolved) => {
        switchedTo = resolved.modelPath
        return {
          runtime: fakeRuntime,
          config: { ...saved.result.config, modelPath: resolved.modelPath },
        }
      },
    })
    const multiUrl = await multiBridge.start()
    try {
      const blockedRes = await fetch(`${multiUrl}/generate`, {
        method: 'POST',
        headers: { authorization: 'Bearer multi-tok', 'content-type': 'application/json' },
        body: JSON.stringify(payloadOf({ jobId: 'j_unmapped', presetId: 'flux2-klein-9b' })),
      })
      check('桥拒绝未映射的 presetId', blockedRes.status === 400, String(blockedRes.status))

      const switchRes = await fetch(`${multiUrl}/generate`, {
        method: 'POST',
        headers: { authorization: 'Bearer multi-tok', 'content-type': 'application/json' },
        body: JSON.stringify(payloadOf({ jobId: 'j_mapped', presetId: 'sdxl-lightning' })),
      })
      check(
        '已映射 presetId 触发权重切换并提交成功',
        switchRes.status === 202 && switchedTo === m2,
        switchedTo,
      )
    } finally {
      await multiBridge.stop()
    }

    // 服务已启动后再下载的新模型：resolveModel 每次读最新配置，不能沿用启动时快照。
    const latePath = join(routeDir, 'late-model.gguf')
    await writeFile(latePath, Buffer.alloc(1024))
    let lateSwitched = ''
    const lateBridge = createLocalGpuBridge({
      runtime: fakeRuntime,
      config: saved.result.config,
      token: 'late-tok',
      resolveModel: (id) =>
        id === 'z-image-turbo'
          ? { presetId: id, modelPath: latePath, vaePath: '' }
          : resolveLocalGpuModel(saved.result.config, id),
      onEnsureModel: async (_id, resolved) => {
        lateSwitched = resolved.modelPath
        return {
          runtime: fakeRuntime,
          config: { ...saved.result.config, modelPath: resolved.modelPath },
        }
      },
    })
    const lateUrl = await lateBridge.start()
    try {
      const lateRes = await fetch(`${lateUrl}/generate`, {
        method: 'POST',
        headers: { authorization: 'Bearer late-tok', 'content-type': 'application/json' },
        body: JSON.stringify(payloadOf({ jobId: 'j_late', presetId: 'z-image-turbo' })),
      })
      check(
        '运行中新增模型按最新配置解析并热切换',
        lateRes.status === 202 && lateSwitched === latePath,
        lateSwitched,
      )
    } finally {
      await lateBridge.stop()
    }

    // HTTP 路由：GET /api/local-gpu/config & POST /api/local-gpu/probe
    const routes = createLocalGpuRoutes({
      appConfig: { root: routeDir, whenReady: async () => {} },
      probeImpl: async (cfg) => ({
        ok: true,
        errors: [],
        warnings: [],
        source: 'sd-server',
        gpu: { name: 'Mock 880M' },
        config: cfg,
      }),
    })
    const cfgRoute = routes.find((r) => r.path === ROUTES.localGpuConfig.path)
    let engineSupported = true
    let weightReady = true
    let freeMemoryMb = 32 * 1024
    const editRoutes = createLocalGpuRoutes({
      appConfig: { root: routeDir, whenReady: async () => {} },
      controlEngineReady: async () => engineSupported,
      setup: {
        prepareControlNet: async () => ({}),
        snapshotControlNet: async () => ({ available: true, ready: weightReady, path: join(routeDir, 'control.safetensors'), bytes: 2513342408 }),
      },
      probeImpl: async () => ({ ok: true, gpu: { name: 'Mock UMA', isIntegrated: true },
        memory: { totalBytes: 32 * 1024 ** 3, freeBytes: freeMemoryMb * 1024 ** 2 } }),
    })
    const editRoute = editRoutes.find((r) => r.path === ROUTES.localGpuControlNet.path)
    const editCheck = async () => {
      const res = makeRes()
      await editRoute.handler({ method: 'GET', url: '/api/local-gpu/controlnet?presetId=realvisxl-lightning&operation=img2img&width=1024&height=1024' }, res)
      return res.state.body.controlNet
    }
    let editState = await editCheck()
    check('组合预检复用现有换页预算并放行充足 UMA 内存', editState.controlImg2img && editState.runnable)
    freeMemoryMb = 512
    editState = await editCheck()
    check('组合预检在提交前拦截内存不足', !editState.runnable && editState.blockedKey === 'studio.imageTool.controlMemory')
    weightReady = false
    editState = await editCheck()
    check('组合预检在提交前提示准备共享权重', !editState.runnable && editState.blockedKey === 'studio.control.weightHint')
    engineSupported = false
    editState = await editCheck()
    check('旧本机引擎不展示组合能力', !editState.controlImg2img && !editState.runnable)
    const getRes = makeRes()
    await cfgRoute.handler({ method: 'GET' }, getRes)
    check(
      'GET /api/local-gpu/config 返回脱敏配置',
      getRes.state.code === 200 && getRes.state.body.config.ok === true,
    )

    await saveLocalGpuConfig({
      root: routeDir,
      env: {},
      patch: {
        models: {
          'sdxl-lightning': {
            modelPath: m2,
            runtimeTuning: {
              paramsBackend: 'cpu',
              vaeTiling: true,
              offloadToCpu: true,
              level: 'cpu-offload',
              message: 'oom',
            },
          },
        },
      },
    })
    const resetRes = makeRes()
    await cfgRoute.handler(
      Object.assign(
        Readable.from([
          Buffer.from(
            JSON.stringify({ resetRuntimeTuning: true, presetId: 'sdxl-lightning' }),
            'utf8',
          ),
        ]),
        {
          method: ROUTES.localGpuConfigSave.method,
        },
      ),
      resetRes,
    )
    check(
      'POST /api/local-gpu/config 可清除模型级 OOM 覆盖',
      resetRes.state.code === 200 &&
        !resetRes.state.body.config.runtimeTunings?.['sdxl-lightning'] &&
        readLocalGpuConfig({ root: routeDir, env: {} }).config.models?.['sdxl-lightning']
          ?.runtimeTuning === undefined,
      JSON.stringify(resetRes.state.body.config?.runtimeTunings ?? null),
    )

    const probeRoute = routes.find((r) => r.path === ROUTES.localGpuProbe.path)
    const probeRes = makeRes()
    await probeRoute.handler(
      Readable.from([Buffer.from(JSON.stringify({ serverPath: srv, modelPath: m1 }), 'utf8')]),
      probeRes,
    )
    check(
      'POST /api/local-gpu/probe 返回探测结果',
      probeRes.state.code === 200 && probeRes.state.body.probe.gpu.name === 'Mock 880M',
    )
  } finally {
    await rm(routeDir, { recursive: true, force: true })
  }

  console.log('G. 本机 GPU LoRA 通道与结构化载荷')
  const loraDir = await mkdtemp(join(tmpdir(), 'aigc-local-gpu-lora-'))
  try {
    const loraArgs = buildServerArgs(
      {
        serverPath: 'sd-server.exe',
        modelPath: join(loraDir, 'flux2.gguf'),
        loraDir,
        splitDiffusion: true,
      },
      { port: 8188 },
    )
    check(
      'buildServerArgs 传入 --lora-model-dir 与 --lora-apply-mode auto',
      loraArgs.includes('--lora-model-dir') &&
        loraArgs.includes(loraDir) &&
        loraArgs.includes('--lora-apply-mode') &&
        loraArgs.includes('auto'),
    )

    const unreadyLora = buildSdRequest(
      payloadOf({
        pipeline: {
          loader: 'flux2',
          lora: { repo: 'owner/repo', weight: 'style.safetensors', scale: 0.7 },
        },
      }),
    )
    check(
      'LoRA 未就绪时拒绝而非静默丢弃',
      unreadyLora.ok === false && unreadyLora.code === 'capability_missing',
    )

    const readyLora = buildSdRequest(
      payloadOf({
        pipeline: {
          loader: 'flux2',
          lora: { repo: 'owner/repo', weight: 'style.safetensors', scale: 0.7 },
        },
      }),
      { loraPath: 'owner_repo__style.safetensors' },
    )
    check(
      'buildSdRequest 生成结构化 lora 数组且不改 prompt',
      readyLora.ok &&
        Array.isArray(readyLora.request.lora) &&
        readyLora.request.lora[0].path === 'owner_repo__style.safetensors' &&
        readyLora.request.lora[0].multiplier === 0.7 &&
        !readyLora.request.prompt.includes('<lora:'),
    )

    const loraHeaderJson = Buffer.from(
      JSON.stringify({
        'lora_unet_test.lora_down.weight': { dtype: 'F32', shape: [1], data_offsets: [0, 4] },
      }),
    )
    const loraPrefix = Buffer.alloc(8)
    loraPrefix.writeBigUInt64LE(BigInt(loraHeaderJson.length))
    const fakeBytes = Buffer.concat([loraPrefix, loraHeaderJson, Buffer.alloc(4)])
    const downloaded = await ensureLocalLora(
      { repo: 'owner/repo', weight: 'style.safetensors', scale: 0.7 },
      {
        loraDir,
        download: async (_ctx, _url, opts) => {
          await writeFile(opts.destPath, fakeBytes)
          return {
            bytes: fakeBytes.length,
            sha256: createHash('sha256').update(fakeBytes).digest('hex'),
          }
        },
      },
    )
    check(
      'ensureLocalLora 下载落盘并生成安全相对路径',
      downloaded.downloaded === true &&
        downloaded.path === localLoraFilename({ repo: 'owner/repo', weight: 'style.safetensors' }),
    )
    const cached = await ensureLocalLora(
      { repo: 'owner/repo', weight: 'style.safetensors', scale: 0.7 },
      {
        loraDir,
        download: async () => {
          throw new Error('should not download twice')
        },
      },
    )
    check(
      'ensureLocalLora 命中已有文件不重复下载',
      cached.downloaded === false && cached.path === downloaded.path,
    )

    let refreshCount = 0
    const submittedLoraPayloads = []
    const loraRuntime = {
      hardware: { vramMb: 16384, isIntegrated: false },
      async health() {
        return { ok: true, phase: 'ready' }
      },
      info() {
        return { device: { backend: 'cuda' } }
      },
      async refreshModels() {
        refreshCount += 1
        return true
      },
      async submit(req) {
        submittedLoraPayloads.push(req)
        return { id: 'sd_lora_1' }
      },
      async job() {
        return { status: 'completed', result: { images: [{ b64_json: 'AA==' }] } }
      },
      logsSince() {
        return { lines: [], next: 0 }
      },
    }
    const loraBridge = createLocalGpuBridge({
      runtime: loraRuntime,
      config: { modelPath: join(loraDir, 'flux2.gguf'), loraDir },
      token: 'lora-tok',
      ensureLora: async () => ({ path: downloaded.path, downloaded: true }),
    })
    const loraBridgeUrl = await loraBridge.start()
    try {
      const res = await fetch(`${loraBridgeUrl}/generate`, {
        method: 'POST',
        headers: { authorization: 'Bearer lora-tok', 'content-type': 'application/json' },
        body: JSON.stringify(
          payloadOf({
            jobId: 'j_lora_ok',
            pipeline: {
              loader: 'flux2',
              lora: { repo: 'owner/repo', weight: 'style.safetensors', scale: 0.75 },
            },
          }),
        ),
      })
      await until('lora submit', () => submittedLoraPayloads.length === 1)
      check(
        'Bridge 首次下载 LoRA 后触发 refreshModels 并透传结构化 lora',
        res.status === 202 &&
          refreshCount === 1 &&
          submittedLoraPayloads[0]?.lora?.[0]?.path === downloaded.path &&
          submittedLoraPayloads[0]?.lora?.[0]?.multiplier === 0.75,
      )
    } finally {
      await loraBridge.stop()
    }
  } finally {
    await rm(loraDir, { recursive: true, force: true })
  }

  console.log('H. 遗留 sd-server 进程清理')
  const orphanDir = await mkdtemp(join(tmpdir(), 'aigc-local-gpu-orphan-'))
  try {
    const statePath = join(orphanDir, 'local-gpu-runtime.json')
    const state = {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      executableName: 'sd-server.exe',
    }

    await writeFile(statePath, JSON.stringify(state))
    let killed = 0
    const mismatch = await providerTest.cleanupOrphan(statePath, {
      processNameOf: async () => 'node.exe',
      kill: async () => {
        killed += 1
      },
      log: { warn() {}, debug() {} },
    })
    check('PID 被复用到无关进程时不强杀并清理状态文件', mismatch === false && killed === 0)
    check('不匹配的遗留状态文件已删除', !existsSync(statePath))

    await writeFile(statePath, JSON.stringify(state))
    const matched = await providerTest.cleanupOrphan(statePath, {
      processNameOf: async () => 'SD-SERVER.EXE',
      kill: async () => {
        killed += 1
      },
      log: { warn() {}, debug() {} },
    })
    check('可执行文件名匹配时终止遗留进程', matched === true && killed === 1)
    check('匹配后的状态文件已删除', !existsSync(statePath))
  } finally {
    await rm(orphanDir, { recursive: true, force: true })
  }

  if (failures.length > 0) {
    console.log(`\n失败 ${failures.length} 项：${failures.join(' / ')}`)
    process.exitCode = 1
  } else {
    console.log('\n全部通过')
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})

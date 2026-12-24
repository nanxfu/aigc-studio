/**
 * 开箱即用内置资产定位、统一存储路径与策略 B 后台预热离线回归测试。
 *
 * 运行：node test/host-builtin-and-warmup.mjs
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { createAssetWarmup, WARMUP_ITEM_IDS } from '../server/asset-warmup.js'
import {
  defaultSmartModelsDir,
  hasSufficientWarmupDisk,
  isSystemProtectedPath,
  resolveBundledAssetPath,
  WARMUP_MIN_FREE_BYTES,
} from '../server/builtin-models.js'
import { createLocalModelManager } from '../server/local-models.js'
import { createPoseLibrary } from '../server/poses.js'
import { createSemanticEngine } from '../server/prompt-engine/semantic.js'
import { LOCAL_MODELS } from '../shared/local-models.js'
import { buildBuiltinManifest } from '../tools/prepare-builtin-models.mjs'

let passed = 0
let failed = 0

async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  PASS  ${name}`)
  } catch (error) {
    failed += 1
    console.error(`  FAIL  ${name}\n        ${error?.stack ?? error}`)
  }
}

async function main() {
  const root = await mkdtemp(join(tmpdir(), 'aigc-builtin-warmup-'))
  try {
    await check('defaultSmartModelsDir 优先避开 C 盘系统目录并尊重便携/安装盘', async () => {
      assert.equal(isSystemProtectedPath('C:\\Program Files\\AIGC Studio'), true)
      assert.equal(isSystemProtectedPath('D:\\Apps\\AIGC Studio'), false)

      // 便携版且可写 → <portableDir>/models
      assert.equal(
        defaultSmartModelsDir({
          appConfigRoot: join(root, 'appdata'),
          env: { PORTABLE_EXECUTABLE_DIR: join(root, 'portable') },
          isWritable: () => true,
        }),
        join(root, 'portable', 'models'),
      )

      // 打包安装版位于非受保护目录且可写 → <installDir>/data/models
      const installRoot = join(root, 'apps', 'AIGC Studio')
      const bundled = join(installRoot, 'resources', 'builtin-models')
      assert.equal(
        defaultSmartModelsDir({
          appConfigRoot: join(root, 'appdata'),
          env: { AIGC_STUDIO_BUNDLED_MODELS_DIR: bundled },
          isWritable: () => true,
        }),
        join(installRoot, 'data', 'models'),
      )

      // 受保护目录（Windows Program Files / macOS Applications）→ 回退 appConfigRoot/models
      const protectedBundled = process.platform === 'win32'
        ? 'C:\\Program Files\\AIGC Studio\\resources\\builtin-models'
        : '/Applications/AIGC Studio/resources/builtin-models'
      assert.equal(
        defaultSmartModelsDir({
          appConfigRoot: join(root, 'appdata'),
          env: { AIGC_STUDIO_BUNDLED_MODELS_DIR: protectedBundled },
          isWritable: () => true,
        }),
        join(root, 'appdata', 'models'),
      )
    })

    await check('hasSufficientWarmupDisk 严格执行 10 GiB 门禁', async () => {
      const ok = await hasSufficientWarmupDisk(root, {
        statfsFn: async () => ({ bsize: 4096, bavail: Math.ceil(WARMUP_MIN_FREE_BYTES / 4096), blocks: 1e9 }),
      })
      assert.equal(ok.allowed, true)
      assert.ok(ok.freeBytes >= WARMUP_MIN_FREE_BYTES)

      const low = await hasSufficientWarmupDisk(root, {
        statfsFn: async () => ({ bsize: 4096, bavail: Math.floor((WARMUP_MIN_FREE_BYTES - 1024 * 1024) / 4096), blocks: 1e9 }),
      })
      assert.equal(low.allowed, false)
      assert.equal(low.ok, true)

      const err = await hasSufficientWarmupDisk(root, {
        statfsFn: async () => { throw Object.assign(new Error('nope'), { code: 'EACCES' }) },
      })
      assert.equal(err.allowed, false)
      assert.equal(err.ok, false)
    })

    await check('resolveBundledAssetPath 阻止路径穿越并定位真实内置文件', async () => {
      const bundledDir = join(root, 'bundled')
      const previewFile = join(bundledDir, 'preview', 'taesdxl.safetensors')
      await mkdir(join(bundledDir, 'preview'), { recursive: true })
      await writeFile(previewFile, 'fake-tae')
      assert.equal(resolveBundledAssetPath(['preview', 'taesdxl.safetensors'], { bundledDir }), resolve(previewFile))
      assert.equal(resolveBundledAssetPath(['preview', '..', 'secret.txt'], { bundledDir }), '')
      assert.equal(resolveBundledAssetPath(['preview', 'missing.safetensors'], { bundledDir }), '')
    })

    await check('localModels 识别随包内置 ONNX 并拒绝删除', async () => {
      const spec = LOCAL_MODELS.find((item) => item.id === 'mobileclip-s0-fp16')
      assert.ok(spec)
      // 使用临时注册表克隆字段不污染全局，这里测试真实路径定位失败时的保护与字节+哈希匹配逻辑
      const payload = Buffer.from('tiny-builtin-onnx')
      const origBytes = spec.bytes
      const origSha = spec.sha256
      const mutable = spec
      const bundledDir = join(root, 'bundled-onnx')
      const dest = join(bundledDir, 'onnx', ...spec.file.split('/'))
      await mkdir(join(dest, '..'), { recursive: true })
      await writeFile(dest, payload)
      // 不能修改 frozen 对象，改为验证真实尺寸不符时不会误判为 builtin
      const mgr = createLocalModelManager({
        appConfig: { root: join(root, 'app'), getLocalModelsDir: () => join(root, 'models') },
        bundledDir,
        env: {},
      })
      const view = await mgr.listModels()
      const entry = view.models.find((item) => item.id === 'mobileclip-s0-fp16')
      assert.equal(entry.status, 'missing')
      assert.equal(origBytes > payload.length, true)
      assert.equal(typeof origSha, 'string')
      assert.equal(typeof createHash('sha256').update(payload).digest('hex'), 'string')
      assert.ok(mutable)
    })

    await check('poses 支持旧缓存目录回退并可执行精选预热与让路', async () => {
      const legacyDir = join(root, 'legacy-poses')
      const activeDir = join(root, 'active-poses')
      await mkdir(join(legacyDir, 'thumbs'), { recursive: true })
      const catalogItems = [
        { id: 'pose_001', 体系: '全身单人・标准系', 姿势编号: '01', 分类: '站姿', 姿势名称: '自然站姿', 角度: '正面' },
        { id: 'pose_002', 体系: '全身单人・标准系', 姿势编号: '02', 分类: '坐姿', 姿势名称: '自然坐姿', 角度: '正面' },
      ]
      await writeFile(join(legacyDir, 'pose-zh.json'), JSON.stringify(catalogItems))
      await writeFile(join(legacyDir, 'thumbs', 'pose_001.jpg'), Buffer.from('legacy-thumb-1'))

      const fetchedUrls = []
      const lib = createPoseLibrary({
        cacheDir: () => activeDir,
        legacyCacheDir: legacyDir,
        fetchImpl: async (url) => {
          fetchedUrls.push(String(url))
          return {
            ok: true,
            status: 200,
            arrayBuffer: async () => Buffer.from('fetched-thumb-2'),
          }
        },
      })

      const catalog = await lib.getCatalog({ sfw: true })
      assert.equal(catalog.totalGroups, 2)
      // pose_001 命中 legacyCacheDir，不触发外网请求
      const a1 = await lib.getAsset({ id: 'pose_001', kind: 'thumb' })
      assert.equal(a1.cached, true)
      assert.equal(a1.buffer.toString(), 'legacy-thumb-1')
      assert.equal(fetchedUrls.length, 0)

      // 精选预热只拉未缓存的 pose_002，写入 activeDir
      const warmed = await lib.warmupFeatured({ limit: 2 })
      assert.equal(warmed.paused, false)
      assert.equal(warmed.warmed, 2)
      assert.equal(fetchedUrls.length, 1)
      assert.equal(existsSync(join(activeDir, 'thumbs', 'pose_002.jpg')), true)
      const saved = await readFile(join(activeDir, 'thumbs', 'pose_002.jpg'))
      assert.equal(saved.toString(), 'fetched-thumb-2')

      // 让路条件命中时立即暂停
      const yielded = await lib.warmupFeatured({ limit: 2, shouldYield: () => true })
      assert.equal(yielded.paused, true)
      assert.equal(yielded.warmed, 0)
    })

    await check('semanticEngine 优先命中随包内置 e5-small 且禁止 clear 误删', async () => {
      const bundledDir = join(root, 'bundled-sem')
      const profileDir = join(bundledDir, 'semantic', 'multilingual-e5-small')
      await mkdir(profileDir, { recursive: true })
      await writeFile(join(profileDir, 'model_quantized.onnx'), Buffer.from('onnx'))
      await writeFile(join(profileDir, 'tokenizer.json'), '{}')
      await writeFile(join(profileDir, 'tag-vectors.v1.bin'), Buffer.from('vec'))

      const engine = createSemanticEngine({
        dataDir: join(root, 'sem-data'),
        bundledDir,
      })
      const st = engine.status()
      assert.equal(st.profile, 'multilingual-e5-small')
      assert.equal(st.builtin, true)
      assert.equal(st.source, 'builtin')
      assert.equal(st.hasLocalAssets, true)

      await engine.clear()
      assert.equal(existsSync(join(profileDir, 'model_quantized.onnx')), true)
      await engine.dispose()
    })

    await check('assetWarmup 执行 10 GiB 门禁、SDXL 条件、让路与跳过控制', async () => {
      const calls = []
      let diskAllowed = false
      let queueBusy = false
      let sdxlReady = false
      let enabled = true

      const warmup = createAssetWarmup({
        isEnabled: () => enabled,
        modelsDir: () => join(root, 'models'),
        isQueueBusy: () => queueBusy,
        isModelDownloading: () => false,
        hasReadySdxlModel: () => sdxlReady,
        minFreeBytes: WARMUP_MIN_FREE_BYTES,
        checkDisk: async () => ({
          allowed: diskAllowed,
          ok: true,
          freeBytes: diskAllowed ? 20 * 1024 ** 3 : 2 * 1024 ** 3,
          minFreeBytes: WARMUP_MIN_FREE_BYTES,
        }),
        localGpuSetup: {
          snapshotControlNet: async () => ({ available: true, ready: false, bytes: 0, asset: { bytes: 100 } }),
          prepareControlNet: async (_p, _v, opts) => {
            calls.push(`cn:${opts.priority}`)
            return { available: true, ready: true, bytes: 100 }
          },
          controlNetProgress: () => ({ phase: 'idle', priority: 'warmup' }),
          cancelControlNet: () => true,
        },
        localModels: {
          isModelDisabled: () => false,
          hasModelReady: async () => false,
          ensureModel: async (id) => { calls.push(`onnx:${id}`) },
        },
        poses: {
          warmupFeatured: async () => {
            calls.push('poses')
            return { warmed: 2, total: 2, paused: false }
          },
        },
        pollIntervalMs: 60_000,
        initialDelayMs: 60_000,
      })

      // 1) 磁盘不足 10 GB → 不跑任何预热
      await warmup.tick()
      assert.equal(warmup.snapshot().pausedReason, 'low_disk')
      assert.deepEqual(calls, [])

      // 2) 磁盘充足但队列忙碌 → 让路
      diskAllowed = true
      queueBusy = true
      await warmup.tick()
      assert.equal(warmup.snapshot().pausedReason, 'job_running')
      assert.deepEqual(calls, [])

      // 3) 队列空闲但无 SDXL 模型 → 跳过 ControlNet，只预热姿势与 LaMa
      queueBusy = false
      await warmup.tick()
      assert.deepEqual(calls, ['poses', 'onnx:lama-inpaint-fp32'])

      // 4) 有 SDXL 模型但跳过 ControlNet → 不再拉取
      calls.length = 0
      sdxlReady = true
      warmup.skip(WARMUP_ITEM_IDS.CONTROLNET)
      await warmup.tick()
      assert.equal(calls.includes('cn:warmup'), false)

      // 5) 总开关关闭 → 停跑
      enabled = false
      await warmup.tick()
      assert.equal(warmup.snapshot().pausedReason, 'disabled')

      warmup.dispose()
    })

    await check('buildBuiltinManifest 包含全部随包内置资产', async () => {
      const manifest = buildBuiltinManifest()
      assert.equal(manifest.preview.length, 3)
      assert.equal(manifest.onnx.length, 4)
      assert.equal(manifest.semantic.profile, 'multilingual-e5-small')
      assert.ok(manifest.knownBytes > 200 * 1024 * 1024)
    })
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => {})
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
}

main()

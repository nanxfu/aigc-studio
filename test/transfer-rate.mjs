#!/usr/bin/env node
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createLocalGpuSetup } from '../server/local-gpu/setup.js'
import { createTransferRateMeter } from '../server/transfer-rate.js'
import { LOCAL_GPU_ENGINE, LOCAL_GPU_ENGINE_MARKER, LOCAL_GPU_PRESET } from '../shared/local-gpu-assets.js'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()
const MB = 1024 * 1024

async function until(label, predicate, timeoutMs = 10000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`${label} 超时`)
}

function meterFixture() {
  let clock = 0
  const meter = createTransferRateMeter({ now: () => clock, windowMs: 3500, minSpanMs: 500 })
  return {
    meter,
    at(ms) { clock = ms },
    now: () => clock,
  }
}

console.log('A. 滑动窗口 + EMA 测速器')
{
  const { meter, at } = meterFixture()
  at(0)
  check('启动瞬间不足最小跨度返回 null', meter.sample(0) === null)
  at(400)
  check('500ms 内继续返回 null', meter.sample(1 * MB) === null)
  at(1000)
  const first = meter.sample(2 * MB)
  check('跨过最小跨度后给出窗口速率', first !== null && Math.abs(first - 2 * MB) < 1000, String(first))

  at(2000)
  const steady = meter.sample(4 * MB)
  check('稳定下载读数保持稳定', Math.abs(steady - 2 * MB) < 1000, String(steady))

  at(2100)
  const burst = meter.sample(14 * MB)
  check(
    '单次突发写盘被 EMA 压住（远低于 100MB/s 瞬时值）',
    burst !== null && burst < 5 * MB && burst > steady,
    String(burst),
  )

  at(6000)
  const stalled = meter.sample(14 * MB)
  check('停滞时分母随时间增长，读数自然衰减', stalled !== null && stalled < burst, `${burst} -> ${stalled}`)

  at(12000)
  meter.sample(14 * MB)
  at(12000)
  let decaying = stalled
  for (let step = 1; step <= 40; step += 1) {
    at(12000 + step * 700)
    decaying = meter.sample(14 * MB)
  }
  check('长时间无新字节后衰减到 0', decaying === 0, String(decaying))

  meter.reset()
  at(20000)
  check('reset 后重新进入测速中', meter.sample(20 * MB) === null)

  at(21000)
  check('字节回退立即重置窗口', meter.sample(15 * MB) === null)
}

console.log('A2. 高频 onProgress 回调（每 20ms 一次）')
{
  const { meter, at } = meterFixture()
  const throughput = 5 * MB
  let earlyRate = 'unset'
  let latestRate = null
  for (let step = 0; step <= 100; step += 1) {
    const elapsedMs = step * 20
    at(elapsedMs)
    meter.record(Math.round((throughput * elapsedMs) / 1000))
    latestRate = meter.read()
    if (step === 24) earlyRate = latestRate
  }
  check('500ms 前高频回调仍返回测速中', earlyRate === null, String(earlyRate))
  check(
    '持续 2s 的 20ms 回调不会被桶覆盖成 0，读数接近真实吞吐',
    latestRate !== null && Math.abs(latestRate - throughput) < 0.2 * MB,
    String(latestRate),
  )
}

console.log('B. createLocalGpuSetup 快照速率与下载期 I/O 缓存')
{
  const root = await mkdtemp(join(tmpdir(), 'aigc-transfer-rate-'))
  const engineDir = join(root, 'engine')
  const modelsDir = join(root, 'models')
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

  const assetBytes = 100 * MB
  const asset = {
    key: 'modelPath',
    file: 'model.gguf',
    url: 'https://example.invalid/model',
    bytes: assetBytes,
    sha256: '0'.repeat(64),
  }
  const modelAssets = {
    [LOCAL_GPU_PRESET]: {
      id: LOCAL_GPU_PRESET,
      available: true,
      bytes: assetBytes,
      files: [asset],
    },
  }

  let clock = 0
  let diskInfoCalls = 0
  let progressCb = null
  const setup = createLocalGpuSetup({
    appConfig: { root },
    localModels: { effectiveDir: () => modelsDir },
    env: { AIGC_STUDIO_BUNDLED_SD_DIR: engineDir },
    platform: 'win32',
    arch: 'x64',
    modelAssets,
    detectNvidia: async () => false,
    diskInfo: async () => {
      diskInfoCalls += 1
      return { bavail: 10, bsize: 1024 * MB }
    },
    listDevices: async () => ({
      ok: true,
      devices: [{ id: 'Vulkan0', name: 'Mock GPU', backend: 'vulkan' }],
    }),
    now: () => clock,
    download: async (_ctx, _url, options) => {
      progressCb = options.onProgress
      const signal = options.signal
      return new Promise((_resolve, reject) => {
        const abort = () => reject(signal?.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }))
        if (!signal || signal.aborted) return abort()
        signal.addEventListener('abort', abort, { once: true })
      })
    },
  })

  try {
    const idle = await setup.snapshot(LOCAL_GPU_PRESET)
    check('非下载态 speedBps 置空', idle.speedBps === null && idle.etaSec === null, JSON.stringify(idle.speedBps))

    await setup.start(LOCAL_GPU_PRESET)
    await until('进入下载阶段', async () => (await setup.snapshot(LOCAL_GPU_PRESET)).phase === 'downloading')
    await until('下载器上报进度回调就绪', async () => typeof progressCb === 'function')

    clock = 1000
    progressCb(10 * MB)
    const first = await setup.snapshot(LOCAL_GPU_PRESET)
    check(
      '下载中快照返回平滑 speedBps',
      first.phase === 'downloading' && Math.abs(first.speedBps - 10 * MB) < 1 * MB,
      String(first.speedBps),
    )
    check(
      'ETA 按当前剩余量与速率估算',
      first.etaSec === Math.ceil((assetBytes - 10 * MB) / first.speedBps),
      String(first.etaSec),
    )

    clock = 2000
    progressCb(20 * MB)
    const steady = await setup.snapshot(LOCAL_GPU_PRESET)
    check('稳定下载速率不抖动', Math.abs(steady.speedBps - first.speedBps) < 1 * MB, String(steady.speedBps))

    clock = 2200
    progressCb(50 * MB)
    const burst = await setup.snapshot(LOCAL_GPU_PRESET)
    check(
      '并发分片突发不会把读数拉到瞬时 150MB/s',
      burst.speedBps > steady.speedBps && burst.speedBps < 30 * MB,
      String(burst.speedBps),
    )

    diskInfoCalls = 0
    await setup.snapshot(LOCAL_GPU_PRESET)
    await setup.snapshot(LOCAL_GPU_PRESET)
    check('下载期 TTL 内复用文件状态与磁盘余量（不再每拍 statfs）', diskInfoCalls === 0, String(diskInfoCalls))
    clock = 2200 + 4001
    await setup.snapshot(LOCAL_GPU_PRESET)
    check('超过 TTL 后重新读取磁盘余量', diskInfoCalls === 1, String(diskInfoCalls))

    clock = 9000
    const stalled = await setup.snapshot(LOCAL_GPU_PRESET)
    check('下载停滞时读数向下衰减而非归零尖峰', stalled.speedBps !== null && stalled.speedBps < burst.speedBps, `${burst.speedBps} -> ${stalled.speedBps}`)

    await setup.cancel()
    const cancelled = await setup.snapshot(LOCAL_GPU_PRESET)
    check(
      '取消后立即重置窗口并置空速率',
      cancelled.phase === 'idle' && cancelled.speedBps === null && cancelled.etaSec === null,
      JSON.stringify({ phase: cancelled.phase, speedBps: cancelled.speedBps }),
    )
  } finally {
    await setup.dispose()
    await rm(root, { recursive: true, force: true })
  }
}

summary({ suffix: '项通过' })

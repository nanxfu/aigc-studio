#!/usr/bin/env node
/** 本机 GPU 稳定性补丁：引擎目录回滚、LoRA 并发去重、PNG 解压上限。 */

import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { replaceEngineDirectory } from '../server/local-gpu/engine.js'
import { localGpuSignatureOf, readLocalGpuConfig, saveLocalGpuConfig } from '../server/local-gpu/config.js'
import { ensureLocalLora } from '../server/local-gpu/loras.js'
import { __test as maskTest } from '../server/local-gpu/mask.js'
import {
  LocalGpuRuntime,
  disposeLocalGpuRuntimes,
  getLocalGpuRuntime,
} from '../server/local-gpu/runtime.js'
import { __test as providerTest } from '../server/providers/local-gpu.js'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()
const root = await mkdtemp(join(tmpdir(), 'aigc-local-gpu-stability-'))
const silentLog = { debug() {}, info() {}, warn() {}, error() {} }

function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  return Buffer.concat([length, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)])
}

function pngWithIdat(width, height, idat) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

try {
  await check('引擎替换成功：旧目录备份后清理，新目录就位', async () => {
    const destination = join(root, 'engine')
    const runtime = join(root, 'engine-runtime')
    await mkdir(destination, { recursive: true })
    await mkdir(runtime, { recursive: true })
    await writeFile(join(destination, 'version.txt'), 'old', 'utf8')
    await writeFile(join(runtime, 'version.txt'), 'new', 'utf8')
    await replaceEngineDirectory(runtime, destination)
    assert.equal(await readFile(join(destination, 'version.txt'), 'utf8'), 'new')
    await assert.rejects(() => readFile(join(root, 'engine.previous', 'version.txt'), 'utf8'), /ENOENT/)
  })

  await check('引擎替换失败：旧目录回滚，不留下空目标', async () => {
    const destination = join(root, 'engine-rollback')
    await mkdir(destination, { recursive: true })
    await writeFile(join(destination, 'version.txt'), 'keep', 'utf8')
    await assert.rejects(() => replaceEngineDirectory(join(root, 'missing-runtime'), destination), /ENOENT/)
    assert.equal(await readFile(join(destination, 'version.txt'), 'utf8'), 'keep')
    await assert.rejects(() => readFile(join(root, 'engine-rollback.previous', 'version.txt'), 'utf8'), /ENOENT/)
  })

  await check('引擎替换中断：只剩 .previous 时先恢复，失败后仍保留旧目录', async () => {
    const destination = join(root, 'engine-recover')
    const backup = `${destination}.previous`
    await mkdir(backup, { recursive: true })
    await writeFile(join(backup, 'version.txt'), 'recover-me', 'utf8')
    await assert.rejects(() => replaceEngineDirectory(join(root, 'missing-runtime-2'), destination), /ENOENT/)
    assert.equal(await readFile(join(destination, 'version.txt'), 'utf8'), 'recover-me')
    await assert.rejects(() => readFile(join(backup, 'version.txt'), 'utf8'), /ENOENT/)
  })

  await check('LoRA 并发按目标去重，且不复用来源不明的 .part', async () => {
    const loraDir = join(root, 'loras')
    await mkdir(loraDir, { recursive: true })
    const loraHeader = Buffer.from(
      JSON.stringify({
        'lora_unet_down_blocks_0.lora_down.weight': { dtype: 'F16', shape: [4, 4], data_offsets: [0, 32] },
      }),
    )
    const loraPrefix = Buffer.alloc(8)
    loraPrefix.writeBigUInt64LE(BigInt(loraHeader.length))
    const payload = Buffer.concat([loraPrefix, loraHeader, Buffer.alloc(32)])
    const stalePart = join(loraDir, 'owner_repo__style.safetensors.part')
    await writeFile(stalePart, 'poisoned-part', 'utf8')
    let downloads = 0
    let active = 0
    let maxActive = 0
    const download = async (_ctx, _url, options) => {
      downloads += 1
      active += 1
      maxActive = Math.max(maxActive, active)
      try {
        await assert.rejects(() => readFile(options.destPath), /ENOENT/)
        await new Promise((resolve) => setTimeout(resolve, 30))
        await writeFile(options.destPath, payload)
        return { bytes: payload.length }
      } finally {
        active -= 1
      }
    }
    const spec = { repo: 'owner/repo', weight: 'style.safetensors', scale: 0.7 }
    const [first, second] = await Promise.all([
      ensureLocalLora(spec, { loraDir, download }),
      ensureLocalLora(spec, { loraDir, download }),
    ])
    assert.equal(downloads, 1)
    assert.equal(maxActive, 1)
    assert.equal(first.path, second.path)
    assert.equal(first.downloaded, true)
    assert.deepEqual(await readFile(first.absolutePath), payload)
    await assert.rejects(() => readFile(stalePart), /ENOENT/)

    const cached = await ensureLocalLora(spec, {
      loraDir,
      download: async () => {
        throw new Error('cached LoRA must not download again')
      },
    })
    assert.equal(cached.downloaded, false)
  })

  await check('PNG 解压炸弹受 maxOutputLength 限制', () => {
    const bomb = pngWithIdat(1, 1, deflateSync(Buffer.alloc(1024 * 1024)))
    const decoded = maskTest.decodePng(bomb)
    assert.equal(decoded.ok, false)
    assert.match(decoded.message, /像素数据损坏/)
  })

  await check('超大 PNG 尺寸在解压前被拒绝', () => {
    const huge = pngWithIdat(9000, 9000, deflateSync(Buffer.alloc(1)))
    const decoded = maskTest.decodePng(huge)
    assert.equal(decoded.ok, false)
    assert.match(decoded.message, /尺寸过大/)
  })

  await check('启动超时会终止仍未 serving 的 sd-server 子进程', async () => {
    class FakeChild {
      constructor() {
        this.pid = 12345
        this.exitCode = null
        this.killSignal = ''
        this.exitListeners = []
      }

      once(event, listener) {
        if (event === 'exit') this.exitListeners.push(listener)
      }

      removeListener(event, listener) {
        if (event !== 'exit') return
        this.exitListeners = this.exitListeners.filter((item) => item !== listener)
      }

      kill(signal) {
        this.killSignal = signal
        this.exitCode = 0
        queueMicrotask(() => {
          for (const listener of this.exitListeners.splice(0)) listener(0, null)
        })
        return true
      }
    }

    const runtime = new LocalGpuRuntime({ modelPath: 'model.gguf' }, {
      log: silentLog,
      startTimeoutMs: 1,
    })
    const child = new FakeChild()
    runtime.child = child
    runtime.baseUrl = 'http://127.0.0.1:1'
    runtime.requestJson = async () => {
      throw new Error('模型尚未配置')
    }
    await assert.rejects(() => runtime.waitUntilServing(), /sd-server 启动超时/)
    assert.equal(child.killSignal, 'SIGTERM')
    assert.equal(runtime.child, null, '超时子进程退出后不得继续挂在 runtime 上')
    assert.equal(runtime.restartTimer, null, '启动超时不得安排「意外退出」自动重启')
    assert.equal(runtime.restarts, 0, '启动超时不应消耗自动重启次数')
  })

  await check('运行时缓存键包含 llmVisionPath', async () => {
    const base = {
      serverPath: 'C:\\aigc\\sd-server.exe',
      modelPath: 'C:\\aigc\\model.gguf',
      llmPath: 'C:\\aigc\\text.gguf',
    }
    const first = getLocalGpuRuntime({ ...base, llmVisionPath: 'C:\\aigc\\vision-a.gguf' }, { log: silentLog })
    const second = getLocalGpuRuntime({ ...base, llmVisionPath: 'C:\\aigc\\vision-b.gguf' }, { log: silentLog })
    assert.notEqual(first, second)
    await disposeLocalGpuRuntimes()
  })

  await check('孤儿进程终止失败时保留状态文件，且 offloadToCpu 进入配置与签名', async () => {
    const statePath = join(root, 'local-gpu-runtime.json')
    await writeFile(statePath, JSON.stringify({
      pid: process.pid,
      executableName: 'node.exe',
    }), 'utf8')
    const cleaned = await providerTest.cleanupOrphan(statePath, {
      processNameOf: async () => 'node.exe',
      kill: async () => {
        throw new Error('access denied')
      },
      log: silentLog,
    })
    assert.equal(cleaned, false)
    assert.equal(JSON.parse(await readFile(statePath, 'utf8')).pid, process.pid)

    const configRoot = join(root, 'config')
    const serverPath = join(configRoot, 'sd-server.exe')
    const modelPath = join(configRoot, 'model.gguf')
    await mkdir(configRoot, { recursive: true })
    await writeFile(serverPath, '', 'utf8')
    await writeFile(modelPath, '', 'utf8')
    const saved = await saveLocalGpuConfig({
      root: configRoot,
      env: {},
      patch: { serverPath, modelPath, offloadToCpu: true },
    })
    assert.equal(saved.ok, true)
    const reread = readLocalGpuConfig({ root: configRoot, env: {} })
    assert.equal(reread.config.offloadToCpu, true)
    assert.notEqual(
      localGpuSignatureOf({ ...reread.config, offloadToCpu: true }),
      localGpuSignatureOf({ ...reread.config, offloadToCpu: false }),
    )
  })
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {})
  summary()
}

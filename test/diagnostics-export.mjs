import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { inflateRawSync } from 'node:zlib'

import { buildDiagnosticArchive, shouldLogRendererConsole } from '../electron/diagnostics-export.mjs'
import { isSdServerProgressNoise } from '../server/local-gpu/runtime.js'

/** 解析 createZip 产出的 ZIP（仅 DEFLATE method 8），返回 Map<name, utf8Text>。 */
function unpackZipText(buffer) {
  const files = new Map()
  let offset = 0
  while (offset + 30 <= buffer.length) {
    const sig = buffer.readUInt32LE(offset)
    if (sig !== 0x04034b50) break
    const method = buffer.readUInt16LE(offset + 8)
    const compressedSize = buffer.readUInt32LE(offset + 18)
    const nameLen = buffer.readUInt16LE(offset + 26)
    const extraLen = buffer.readUInt16LE(offset + 28)
    const nameStart = offset + 30
    const dataStart = nameStart + nameLen + extraLen
    const name = buffer.subarray(nameStart, nameStart + nameLen).toString('utf8')
    const packed = buffer.subarray(dataStart, dataStart + compressedSize)
    const raw = method === 8 ? inflateRawSync(packed) : packed
    files.set(name, raw.toString('utf8'))
    offset = dataStart + compressedSize
  }
  return files
}

test('shouldLogRendererConsole 在生产态只保留 warning/error 并过滤 ResizeObserver 噪声', () => {
  assert.equal(
    shouldLogRendererConsole({
      isDev: true,
      level: 'error',
      message: 'ResizeObserver loop completed with undelivered notifications.',
    }),
    false,
  )
  assert.equal(
    shouldLogRendererConsole({
      isDev: true,
      level: 'error',
      message:
        '2026-12-10 05:42:26.636899 [W:onnxruntime:, session_state.cc:1280 VerifyEachNodeIsAssignedToAnEp] Some nodes were not assigned to the preferred execution providers',
    }),
    false,
  )
  assert.equal(
    shouldLogRendererConsole({
      isDev: false,
      level: 'error',
      message:
        '2026-12-10 05:42:26.640299 [W:onnxruntime:, session_state.cc:1282 VerifyEachNodeIsAssignedToAnEp] Rerunning with verbose output on a non-minimal build will show node assignments.',
    }),
    false,
  )
  assert.equal(shouldLogRendererConsole({ isDev: false, level: 'info', message: 'normal log' }), false)
  assert.equal(shouldLogRendererConsole({ isDev: false, level: 1, message: 'normal log' }), false)
  assert.equal(shouldLogRendererConsole({ isDev: false, level: 'warning', message: 'something warned' }), true)
  assert.equal(shouldLogRendererConsole({ isDev: false, level: 'error', message: 'TypeError: boom' }), true)
  assert.equal(shouldLogRendererConsole({ isDev: false, level: 3, message: 'TypeError: boom' }), true)
  assert.equal(shouldLogRendererConsole({ isDev: true, level: 'debug', message: 'vite connected' }), true)
})

test('isSdServerProgressNoise 过滤采样与权重加载进度条，保留关键日志与报错', () => {
  assert.equal(isSdServerProgressNoise('  |=====================>                            | 11/26 -  13.32s/it - ETA 03:02\x1b[K'), true)
  assert.equal(isSdServerProgressNoise('  |##################################################| 1680/1680 -   1.07GB/s\x1b[K'), true)
  assert.equal(isSdServerProgressNoise('   '), true)
  assert.equal(isSdServerProgressNoise('[I] loading tensors completed, taking 4.48s --- model_loader.cpp:1476'), false)
  assert.equal(isSdServerProgressNoise('[E] ggml_vulkan: out of memory'), false)
})

test('buildDiagnosticArchive 在服务离线时仍能收集两处日志、账本并完整脱敏', async () => {
  const root = await mkdtemp(join(os.tmpdir(), 'aigc-diag-test-'))
  try {
    const dataDir = join(root, 'data')
    const workspaceDir = join(root, 'ws')
    await mkdir(join(dataDir, 'logs'), { recursive: true })
    await mkdir(join(dataDir, 'traces'), { recursive: true })
    await mkdir(join(workspaceDir, '.aigc-studio', 'logs'), { recursive: true })

    await writeFile(
      join(dataDir, 'app-config.json'),
      JSON.stringify({
        schema: 1,
        workspace: { current: workspaceDir },
        ui: { lang: 'zh', theme: 'dark' },
        llm: { provider: 'deepseek', model: 'deepseek-chat' },
        telemetry: { enabled: true },
      }),
      'utf8',
    )
    await writeFile(
      join(dataDir, 'local-gpu.json'),
      JSON.stringify({
        engineBackend: 'vulkan',
        defaultPreset: 'realvisxl-lightning',
        serverPath: 'C:\\Users\\alice\\sd-server.exe',
        models: { 'realvisxl-lightning': { modelPath: 'C:\\Users\\alice\\m.gguf' } },
      }),
      'utf8',
    )
    await writeFile(
      join(dataDir, 'logs', 'electron.log'),
      '2026-12-09 INFO [main] Bearer secret_token_123456 C:\\Users\\alice\\AppData\\aigc-studio\n',
      'utf8',
    )
    await writeFile(
      join(workspaceDir, '.aigc-studio', 'logs', 'host.log'),
      '[2026-12-09] [warn] [jobs] job_failed apiKey=sk-1234567890abcdef hf_abcdef123456\n',
      'utf8',
    )
    await writeFile(
      join(dataDir, 'traces', 'runs.jsonl'),
      `${JSON.stringify({ v: 1, type: 'run', provider: 'local-gpu', status: 'failed', errorCode: 'oom' })}\n`,
      'utf8',
    )

    const archive = await buildDiagnosticArchive({
      dataDir,
      appVersion: '0.23.0',
      updatePolicy: { form: 'nsis', mode: 'electron-updater', canAutoUpdate: true, reason: null },
      latestState: null,
      logsPayload: { lines: ['[   1.2s] remote worker started'], env: { platform: 'win32' } },
      now: Date.UTC(2026, 11, 9, 3, 20, 30),
    })

    assert.match(archive.filename, /^aigc-studio-diagnostics-\d{8}-\d{6}\.zip$/)
    const unpacked = unpackZipText(archive.buffer)
    assert.ok(unpacked.has('README.txt'))
    assert.ok(unpacked.has('diagnostics.json'))
    assert.ok(unpacked.has('logs/electron.log'))
    assert.ok(unpacked.has('logs/host.log'))
    assert.ok(unpacked.has('logs/remote-worker.log'))
    assert.ok(unpacked.has('traces/runs-recent.jsonl'))

    const electronLog = unpacked.get('logs/electron.log')
    assert.ok(!electronLog.includes('secret_token_123456'))
    assert.ok(!electronLog.includes('alice'))
    assert.ok(electronLog.includes('[REDACTED]'))
    assert.ok(electronLog.includes('<HOME>'))

    const hostLog = unpacked.get('logs/host.log')
    assert.ok(!hostLog.includes('sk-1234567890abcdef'))
    assert.ok(!hostLog.includes('hf_abcdef123456'))

    const diag = JSON.parse(unpacked.get('diagnostics.json'))
    assert.equal(diag.appVersion, '0.23.0')
    assert.equal(diag.updatePolicy.form, 'nsis')
    assert.equal(diag.localGpuConfig.engineBackend, 'vulkan')
    assert.deepEqual(diag.localGpuConfig.configuredModels, ['realvisxl-lightning'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

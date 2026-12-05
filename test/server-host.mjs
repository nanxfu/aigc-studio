#!/usr/bin/env node
/**
 * ServerHost 生命周期离线回归（不启动 Electron / 不联网）。
 *
 * 覆盖：
 *  - STOP_GRACE_MS / DEFAULT_STOP_TIMEOUT_MS / main SHUTDOWN_TIMEOUT_MS 的预算关系；
 *  - stdin EOF 后在注入宽限期内退出 → 不触发强杀；
 *  - 超过注入宽限期仍未退出 → 走 taskkill/SIGKILL 兜底且 stop() 有界返回；
 *  - 启动失败清理与后续 stop() 的代次竞态：后来的 stop 必须保持 stopped，不被 crashed 覆盖；
 *  - 启动中直接 stop() 必须立即拒绝 start()，不能等 60 秒启动超时。
 *
 * 运行：node test/server-host.mjs
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { DEFAULT_STOP_TIMEOUT_MS, STOP_GRACE_MS, ServerHost } from '../electron/server-host.mjs'
import { createCheckRunner } from './helpers/check.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const { check, summary } = createCheckRunner()

const FIXTURE_SOURCE = `
const mode = process.env.FIXTURE_MODE || 'ready'
const delay = Number(process.env.FIXTURE_EXIT_DELAY_MS || 0)
// 与生产 server/standalone.js 一致：先完成 stdin 与 SIGTERM 监听注册，最后再输出 ready 行。
// 否则 POSIX 下父进程收到 ready 后立刻发送 SIGTERM 时，子进程可能还在初始化 stdin，
// 尚未注册 SIGTERM 处理器而被默认信号行为直接终止。
process.stdin.on('error', () => {})
process.stdin.resume()
if (mode === 'ignore-eof') {
  // 模拟「忽略一切优雅关闭信号」：必须显式吞掉 SIGTERM，否则 POSIX 默认行为会打断宽限期等待。
  process.on('SIGTERM', () => {})
  setInterval(() => {}, 1000)
} else {
  // 与生产一致：SIGTERM 与 stdin EOF 都路由到同一个幂等的收尾函数。
  let scheduled = false
  const scheduleExit = () => {
    if (scheduled) return
    scheduled = true
    if (delay > 0) setTimeout(() => process.exit(0), delay)
    else process.exit(0)
  }
  process.on('SIGTERM', scheduleExit)
  process.stdin.on('end', scheduleExit)
}
if (mode !== 'no-ready') {
  const ready = { type: 'ready', port: 5130, token: 'server-host-test-token', origin: 'http://127.0.0.1:5130' }
  process.stdout.write(JSON.stringify(ready) + '\\n')
}
`

function makeLogger() {
  const messages = { debug: [], info: [], warn: [], error: [] }
  return {
    messages,
    logger: {
      debug: (message) => messages.debug.push(String(message)),
      info: (message) => messages.info.push(String(message)),
      warn: (message) => messages.warn.push(String(message)),
      error: (message) => messages.error.push(String(message)),
    },
  }
}

function makeHost(serverEntry, options = {}) {
  const { logger, messages } = makeLogger()
  const host = new ServerHost({
    serverEntry,
    cwd: ROOT,
    env: {
      ...process.env,
      FIXTURE_MODE: options.mode ?? 'ready',
      FIXTURE_EXIT_DELAY_MS: String(options.exitDelayMs ?? 0),
    },
    logger,
    startupTimeoutMs: options.startupTimeoutMs ?? 2_000,
    stopGraceMs: options.stopGraceMs ?? 1_000,
  })
  const events = []
  host.onEvent((event) => events.push(event))
  return { host, events, messages }
}

async function delay(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForState(host, expected, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (host.state === expected) return
    await delay(20)
  }
  assert.equal(host.state, expected)
}

async function disposeTestHost(host) {
  if (!host) return
  host.removeAllListeners()
  await host.dispose({ timeoutMs: 1_000 }).catch(() => {})
}

const fixtureDir = await mkdtemp(join(tmpdir(), 'aigc-server-host-'))
const fixtureEntry = join(fixtureDir, 'fixture-server.mjs')
await writeFile(fixtureEntry, FIXTURE_SOURCE, 'utf8')

try {
  await check('预算：12s 宽限期 < 15s 默认预算，主进程等待预算与之一致', async () => {
    assert.ok(STOP_GRACE_MS >= 12_000, `STOP_GRACE_MS=${STOP_GRACE_MS}`)
    assert.ok(DEFAULT_STOP_TIMEOUT_MS >= STOP_GRACE_MS + 2_000)

    const mainSource = await readFile(join(ROOT, 'electron', 'main.mjs'), 'utf8')
    assert.match(
      mainSource,
      /import \{[^}]*DEFAULT_STOP_TIMEOUT_MS[^}]*\} from '\.\/server-host\.mjs'/,
      'main 应复用 ServerHost 的停止预算常量',
    )
    assert.match(
      mainSource,
      /const SHUTDOWN_TIMEOUT_MS = DEFAULT_STOP_TIMEOUT_MS/,
      'main 的 SHUTDOWN_TIMEOUT_MS 必须与 server-host 默认值一致',
    )

    const standaloneSource = await readFile(join(ROOT, 'server', 'standalone.js'), 'utf8')
    assert.match(standaloneSource, /const SHUTDOWN_BUDGET_MS = 10_000/, '服务自身 10 秒硬预算不应被改动')
  })

  await check('宽限期内正常退出：stop() 不提前强杀', async () => {
    const { host, events } = makeHost(fixtureEntry, {
      mode: 'delayed-exit',
      exitDelayMs: 250,
      stopGraceMs: 1_000,
    })
    try {
      await host.start()
      const startedAt = Date.now()
      await host.stop({ timeoutMs: 3_000 })
      const stopped = events.find((event) => event.type === 'stopped')
      assert.equal(host.state, 'stopped')
      assert.ok(stopped, '缺少 stopped 事件')
      assert.equal(stopped.forced, false)
      assert.ok(Date.now() - startedAt >= 200, '应在输入 EOF 后等待子进程自行退出')
    } finally {
      await disposeTestHost(host)
    }
  })

  await check('超过宽限期：走强制结束兜底且 stop() 有界返回', async () => {
    const { host, messages } = makeHost(fixtureEntry, {
      mode: 'ignore-eof',
      stopGraceMs: 80,
    })
    try {
      await host.start()
      const startedAt = Date.now()
      await host.stop({ timeoutMs: 1_000 })
      assert.equal(host.state, 'stopped')
      assert.ok(Date.now() - startedAt < 3_000, 'stop() 不应无限等待')
      assert.ok(
        messages.warn.some((message) => message.includes('未在 80ms 内退出')),
        '未观察到宽限期超时日志',
      )
    } finally {
      await disposeTestHost(host)
    }
  })

  await check('启动失败清理：无后续 stop 时最终状态为 crashed', async () => {
    const { host } = makeHost(fixtureEntry, {
      mode: 'no-ready',
      startupTimeoutMs: 80,
      stopGraceMs: 50,
    })
    try {
      await assert.rejects(host.start(), /未输出 ready 行/)
      await waitForState(host, 'crashed')
      assert.equal(host.state, 'crashed')
    } finally {
      await disposeTestHost(host)
    }
  })

  await check('启动失败竞态：后续 stop() 递增代次，最终保持 stopped', async () => {
    const { host } = makeHost(fixtureEntry, {
      mode: 'no-ready',
      startupTimeoutMs: 80,
      stopGraceMs: 500,
    })
    try {
      await assert.rejects(host.start(), /未输出 ready 行/)
      const generationBefore = host.stopGeneration
      const stopPromise = host.stop({ timeoutMs: 800 })
      assert.ok(host.stopGeneration > generationBefore, 'stop() 应递增停止代次')
      await stopPromise
      await delay(100)
      assert.equal(host.state, 'stopped', '旧启动失败清理不得把 stopped 覆盖回 crashed')
    } finally {
      await disposeTestHost(host)
    }
  })

  await check('启动中 stop()：立即拒绝 start()，不必等到启动超时', async () => {
    const { host } = makeHost(fixtureEntry, {
      mode: 'no-ready',
      startupTimeoutMs: 5_000,
      stopGraceMs: 80,
    })
    try {
      const startResult = host.start().then(
        () => null,
        (error) => error,
      )
      await delay(120)
      const startedAt = Date.now()
      await host.stop({ timeoutMs: 1_000 })
      const error = await startResult
      assert.ok(error instanceof Error, 'start() 应被拒绝')
      assert.match(error.message, /启动已取消/)
      assert.equal(host.state, 'stopped')
      assert.ok(Date.now() - startedAt < 3_000, 'stop() 不应等待启动超时')
    } finally {
      await disposeTestHost(host)
    }
  })
} finally {
  await rm(fixtureDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
}

summary()
// Windows 下强制结束子进程后，父进程偶发仍持有一个已断开的 stdio 管道；显式退出避免 CI 等待。
process.exit(process.exitCode ?? 0)

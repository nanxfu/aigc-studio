#!/usr/bin/env node
/**
 * P2-5 Electron 主进程拆分回归（不加载 Electron）。
 *
 * 覆盖：
 *  - main.mjs 不再预探测空闲端口，默认传 port=0 并显式 AIGC_STUDIO_HOSTED=1；
 *  - 状态轮询单飞：慢 tick 不会叠加第二次 /api/state；
 *  - 死通道 aigc:server-event 已从 main/preload 删除；
 *  - logger 初始超大文件轮转、异步缓冲落盘与 5 MB 运行期轮转。
 */

import assert from 'node:assert/strict'
import { writeFile as writeFileAsync } from 'node:fs/promises'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createLogger, flushShellLogger, flushShellLoggerSync, initShellLogger } from '../electron/logger.mjs'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()
const MAX_LOG_BYTES = 5 * 1024 * 1024

/** 提取 main.mjs 中指定函数体（按行首缩进的 `}` 结束）。 */
function functionBody(source, signature) {
  const start = source.indexOf(signature)
  if (start < 0) throw new Error(`找不到函数：${signature}`)
  const bodyStart = source.indexOf('{', start + signature.length)
  let depth = 0
  for (let index = bodyStart; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1
    else if (source[index] === '}') {
      depth -= 1
      if (depth === 0) return source.slice(bodyStart + 1, index)
    }
  }
  throw new Error(`函数体未闭合：${signature}`)
}

const mainSource = await readFile(join(process.cwd(), 'electron', 'main.mjs'), 'utf8')
const preloadSource = await readFile(join(process.cwd(), 'electron', 'preload.cjs'), 'utf8')

await check('端口：不预探测，默认 port=0 并在子进程环境显式声明 hosted', () => {
  assert.ok(!mainSource.includes('findFreePort'), 'main 不应再保留 findFreePort')
  const plan = functionBody(mainSource, 'async function planServerPorts()')
  assert.match(plan, /return \[0\]/)
  assert.match(mainSource, /AIGC_STUDIO_HOSTED: '1'/)
})

await check('状态轮询：同一慢 tick 复用 in-flight Promise，不重复请求', async () => {
  const body = functionBody(mainSource, 'async function refreshServerState()')
  assert.match(body, /if \(statePollPromise\) return statePollPromise/)
  assert.match(body, /statePollPromise = refreshServerStateOnce\(host\)/)

  // 语义等价的最小复现：模拟 setInterval 的两次并发 tick，验证请求只发一次。
  let calls = 0
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  let inFlight = null
  const onTick = async () => {
    if (inFlight) return inFlight
    inFlight = (async () => {
      calls += 1
      await gate
    })()
    try {
      await inFlight
    } finally {
      inFlight = null
    }
  }
  const first = onTick()
  const second = onTick()
  release()
  await Promise.all([first, second])
  assert.equal(calls, 1)
})

await check('死通道：aigc:server-event 已从 main 与 preload 移除', () => {
  assert.ok(!mainSource.includes('aigc:server-event'))
  assert.ok(!preloadSource.includes('aigc:server-event'))
  assert.ok(!preloadSource.includes('onServerEvent'))
})

const builderConfig = await readFile(join(process.cwd(), 'electron-builder.yml'), 'utf8')

await check('任务栏身份：开发态 AUMID 与打包 appId 分离，避免抢占安装版图标', () => {
  // Windows 按 AUMID 找 Start Menu 快捷方式决定任务栏按钮外观。开发态若复用生产
  // AUMID，从 electron.exe 启动后会留下指向 electron.exe 的 Electron.lnk，
  // 之后连安装版都被画成 Electron 原子图标（已在真机复现）。
  const devId = mainSource.match(/const DEV_APP_USER_MODEL_ID = '([^']+)'/)?.[1]
  const prodId = mainSource.match(/const APP_USER_MODEL_ID = '([^']+)'/)?.[1]
  assert.ok(prodId, '缺少生产 AUMID 常量')
  assert.ok(devId, '缺少开发 AUMID 常量')
  assert.notEqual(devId, prodId, '开发态 AUMID 必须与生产 appId 不同')
  assert.match(builderConfig, new RegExp(`appId: ${prodId.replaceAll('.', '\\.')}`))
  assert.match(mainSource, /app\.setAppUserModelId\(IS_DEV \? DEV_APP_USER_MODEL_ID : APP_USER_MODEL_ID\)/)
  assert.ok(!mainSource.includes("setAppUserModelId('com.nanxfu.aigcstudio')"), '不应再硬编码生产 AUMID')
})

await check('logger：初始超大文件轮转，保留 electron.log.1，新文件按需创建', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aigc-electron-log-'))
  try {
    initShellLogger({ dataDir })
    const log = join(dataDir, 'logs', 'electron.log')
    // 初始化后再写满，模拟上次进程遗留的超大文件。
    await writeFileAsync(log, 'x'.repeat(MAX_LOG_BYTES + 1), 'utf8')
    const path = initShellLogger({ dataDir })
    assert.equal(path, log)
    assert.equal(await stat(log).then(() => true, () => false), false, '轮转后不应留下空日志文件')
    assert.equal((await stat(`${log}.1`)).size, MAX_LOG_BYTES + 1)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

await check('logger：异步缓冲写入 + 运行期按 5 MB 轮转', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aigc-electron-log-'))
  try {
    const logPath = initShellLogger({ dataDir })
    assert.ok(logPath)
    const logger = createLogger('refactor-test')
    logger.info('buffered-line')
    // 异步路径：不等待定时器，主动 flush 即可看到内容。
    await flushShellLogger()
    const text = await readFile(logPath, 'utf8')
    assert.match(text, /^\d{4}-\d{2}-\d{2}T.* INFO {2}\[refactor-test\] buffered-line$/m)

    // 单行会被按 4000 字符截断：用足够多的行累计跨过 5 MB 阈值，并验证异步批次不改变行序。
    // 临时静音 stdout，避免测试输出 5 MB 日志正文。
    const stdoutWrite = process.stdout.write
    process.stdout.write = () => true
    try {
      for (let index = 0; index < 1_400; index += 1) logger.info(`line-${String(index).padStart(4, '0')} ${'y'.repeat(3_900)}`)
    } finally {
      process.stdout.write = stdoutWrite
    }
    await flushShellLogger()
    assert.ok((await stat(logPath)).size < MAX_LOG_BYTES)
    assert.ok((await stat(`${logPath}.1`)).size > 0)
    const historyLines = (await readFile(`${logPath}.1`, 'utf8')).trim().split(/\r?\n/)
    const indexes = historyLines
      .map((line) => line.match(/\[refactor-test\] line-(\d{4}) /)?.[1])
      .filter((value) => value !== undefined)
      .map(Number)
    assert.ok(indexes.length > 0)
    assert.ok(indexes.every((value) => Number.isInteger(value)), '历史文件每一行都应是完整日志')
    assert.ok(indexes.every((value, index) => index === 0 || value > indexes[index - 1]), '异步批次不得重排或重复行')
    flushShellLoggerSync()
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

await check('logger：存在其他 SIGINT 监听器时只同步刷盘，不抢先强杀进程', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aigc-electron-log-sig-'))
  let gracefulCalled = 0
  let killCalled = 0
  let exitCalled = 0
  const originalKill = process.kill
  const originalExit = process.exit
  const gracefulHandler = () => {
    gracefulCalled += 1
  }
  try {
    const logPath = initShellLogger({ dataDir })
    const logger = createLogger('signal-test')
    logger.info('before-sigint')
    process.on('SIGINT', gracefulHandler)
    process.kill = () => {
      killCalled += 1
      return true
    }
    process.exit = () => {
      exitCalled += 1
    }
    process.emit('SIGINT', 'SIGINT')
    assert.equal(gracefulCalled, 1)
    assert.equal(killCalled, 0, '有其他 SIGINT 监听器时不得 re-raise')
    assert.equal(exitCalled, 0, '有其他 SIGINT 监听器时不得 process.exit')
    const text = await readFile(logPath, 'utf8')
    assert.match(text, /\[signal-test\] before-sigint/)
  } finally {
    process.removeListener('SIGINT', gracefulHandler)
    process.kill = originalKill
    process.exit = originalExit
    await rm(dataDir, { recursive: true, force: true })
  }
})

summary()

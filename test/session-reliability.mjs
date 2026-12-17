#!/usr/bin/env node
/**
 * Host 会话可靠性离线回归（对应 task-5 的 A / B / D，不连 Kaggle、不烧 GPU、不出网）。
 *
 * 覆盖：
 *   A1. ready 之后 Kernel 变为 COMPLETE：Host 必须转 error（session_ended），
 *       不能长期显示「在线」而每张图都失败。
 *   A2. ready 之后心跳丢失但 Kernel 仍 RUNNING：重取一次隧道地址仍失败 →
 *       health_failed（不再无限抖动）。
 *   A3. 短暂心跳抖动：恢复后回到 ready，不误判为失效。
 *   A4. Kernel 仍 RUNNING 时恢复窗口按跳续期：超过单个 recoveryTimeoutMs 仍不判死，
 *       恢复后回到 ready（续期轮数用尽前）。
 *   A5. 续期轮数用尽：收敛为 health_failed，不无限续命。
 *   B.  会合点收到 daemon 的 type:'error' 事件：立即转 error（tunnel_timeout），
 *       不再等 45 分钟 queue_timeout。
 *   D.  push 失败：清理临时 Kernel 目录（目录里的 daemon.py 含 token）。
 *   E.  排队超时文案区分 queue_timeout 与 tunnel_timeout。
 *   F.  出图请求底层失败时，任务错误码保留会话错误码（session_ended）。
 *
 * 代理兜底（C）依赖真实 curl 子进程与 DSH 宿主 ctx，不在本文件覆盖；
 * 已用独立一次性脚本验证：fetch 抛错时 health / generate（400KB 响应体）/ shutdown
 * 均改走 curl，并能拿到 200/404/500 状态码与 daemon 错误码。
 *
 * 实现方式：使用真实的 SessionManager 与真实 HTTP 请求，只替换三样东西：
 *   - 假 ntfy：本地 HTTP 服务，返回一条可切换的会合消息；
 *   - 假 daemon 健康接口：本地 HTTP 服务，可切换为断连；
 *   - 假 deps：kernelStatus / kernelLogs / pushKernel / buildKernelFolder / removeKernelFolder。
 * 时钟间隔通过 options 调小以加速测试；默认值的最坏检测延迟在 checkDefaultDetectionBound 里断言。
 *
 * 运行：node test/session-reliability.mjs
 */

import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { JobQueue } from '../server/jobs.js'
import { SessionManager } from '../server/session.js'

const PRESET = 'sdxl-lightning'
// 加速时钟：默认健康轮询 10s、Kernel 轮询 30s；测试里压到几十毫秒。
// recoveryMaxRenewals 也压小：默认 10 轮在加速时钟下会拉长 A2 的收敛时间。
const ACCELERATED = {
  tickMs: 40,
  kernelPollMs: 80,
  healthyIntervalMs: 40,
  recoveryTimeoutMs: 2000,
  recoveryMaxRenewals: 3,
}

const failures = []
let passed = 0

function check(name, condition, detail = '') {
  if (condition) {
    passed += 1
    console.log(`  ✓ ${name}${detail ? `（${detail}）` : ''}`)
  } else {
    failures.push(name)
    console.log(`  ✗ ${name}${detail ? `：${detail}` : ''}`)
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(label, predicate, { timeoutMs = 8000, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await sleep(intervalMs)
  }
  throw new Error(`等待超时：${label}`)
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })
}

// 会话记录会写入工作区：测试用独立临时目录，避免污染仓库根目录的 .aigc-studio/。
let workspace = null

function createCtx() {
  return {
    get(name) {
      return name === 'workingDirectory' ? { defaultDirectory: workspace } : undefined
    },
  }
}

async function closeServer(server) {
  server.closeAllConnections?.()
  await new Promise((resolve) => server.close(() => resolve()))
}

/** ntfy /json 的行格式：{"event":"message","message":"<JSON 字符串>"} */
function ntfyMessage(payload) {
  return JSON.stringify({ event: 'message', message: JSON.stringify(payload) })
}

async function startFakeNtfy() {
  const state = { line: '', hits: 0 }
  const server = createServer((_req, res) => {
    state.hits += 1
    res.writeHead(200, { 'content-type': 'application/x-ndjson' })
    res.end(state.line ? `${state.line}\n` : '')
  })
  const port = await listen(server)
  return { state, port, close: () => closeServer(server) }
}

async function startFakeDaemonHealth() {
  const state = { mode: 'ok', hits: 0 }
  const server = createServer((req, res) => {
    state.hits += 1
    if (state.mode === 'down') {
      // 模拟隧道断开：直接掐掉连接，fetch 会抛错。
      req.destroy()
      return
    }
    const body = JSON.stringify({
      status: 'ok',
      phase: 'ready',
      version: 'test',
      model_id: 'test/model',
      loaded: ['test'],
      device: 'Fake T4',
      device_count: 1,
      idle_seconds: 0,
      idle_timeout_sec: 1800,
      jobs_done: 0,
      queue_depth: 0,
      last_error: null,
    })
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
    res.end(body)
  })
  const port = await listen(server)
  return { state, port, close: () => closeServer(server) }
}

function fakeDeps(overrides = {}) {
  const calls = { removed: [], pushed: 0, status: 0, logs: 0, deleted: [] }
  const deps = {
    kaggleUsername: async () => 'tester',
    buildKernelFolder: async () => ({
      dir: null,
      kernelId: 'tester/imagen-test',
      kernelUrl: 'https://www.kaggle.com/code/tester/imagen-test',
    }),
    pushKernel: async () => {
      calls.pushed += 1
      return { ok: true }
    },
    removeKernelFolder: async (dir) => {
      calls.removed.push(dir)
    },
    kernelStatus: async () => {
      calls.status += 1
      return { ok: true, status: 'RUNNING' }
    },
    kernelLogs: async () => {
      calls.logs += 1
      return { ok: true, tail: 'fake kernel log tail' }
    },
    deleteKernel: async (context, kernelId) => {
      calls.deleted.push(kernelId)
      return { ok: true, missing: false, output: 'Kernel 已删除' }
    },
    ...overrides,
  }
  return { deps, calls }
}

function makeSession({ ntfyPort, deps = {}, options = {} }) {
  return new SessionManager({
    ctx: createCtx(),
    defaultPreset: PRESET,
    deps,
    options: {
      provider: 'kaggle',
      ntfyBase: `http://127.0.0.1:${ntfyPort}`,
      provisionTimeoutMs: 60 * 60 * 1000,
      tunnelTimeoutMs: 10 * 60 * 1000,
      enableGpu: true,
      ...ACCELERATED,
      ...options,
    },
  })
}

/** 默认时钟下，ready 后失联最坏多久被发现：3 次健康失败 或 一次 Kernel 轮询，取较小者。 */
function checkDefaultDetectionBound() {
  console.log('\n── 默认参数下的检测上限')
  const defaults = new SessionManager({ ctx: {}, defaultPreset: PRESET })
  const bound = Math.min(
    defaults.options.healthyIntervalMs * 3,
    defaults.options.kernelPollMs,
  )
  const recoveryBound = defaults.options.recoveryTimeoutMs
  // 续期总上限 = 单轮窗口 + 续期轮数 × Kernel 状态轮询间隔（每次确认 RUNNING 续一轮）。
  const recoveryCap = recoveryBound + defaults.options.recoveryMaxRenewals * defaults.options.kernelPollMs
  defaults.dispose()
  check('默认时钟下 ready 失联检测 ≤ 60s', bound <= 60000, `${bound}ms`)
  // recoveryTimeoutMs 只兜底「会合点也不再返回地址」的少见路径，正常路径在 2 个健康周期内收敛。
  check('默认时钟下隧道重建单轮兜底 ≤ 3min', recoveryBound <= 180000, `${recoveryBound}ms`)
  // 只要 Kernel 仍 RUNNING 就按跳续期，续期用尽才放弃；总上限必须仍是有限值。
  check('默认时钟下恢复窗口续期总上限 ≤ 10min', recoveryCap <= 10 * 60 * 1000, `${recoveryCap}ms`)
}

async function scenarioKernelEndedAfterReady() {
  const ntfy = await startFakeNtfy()
  const health = await startFakeDaemonHealth()
  ntfy.state.line = ntfyMessage({
    type: 'ready',
    endpoint: `http://127.0.0.1:${health.port}`,
    model_id: 'test/model',
    device: 'Fake T4',
  })
  let kernelMode = 'RUNNING'
  const { deps } = fakeDeps({ kernelStatus: async () => ({ ok: true, status: kernelMode }) })
  const session = makeSession({ ntfyPort: ntfy.port, deps })
  try {
    await session.start(PRESET)
    await waitFor('会话进入 ready', () => session.snapshot().state === 'ready')

    kernelMode = 'COMPLETE'
    const began = Date.now()
    await waitFor('Kernel COMPLETE 后转入 error', () => session.snapshot().state === 'error')
    const elapsed = Date.now() - began
    const snapshot = session.snapshot()

    check('ready 后 Kernel 结束在 60s 内转 error', elapsed < 60000, `${elapsed}ms（加速时钟）`)
    check('错误码为 session_ended', snapshot.error?.code === 'session_ended', JSON.stringify(snapshot.error))
    check(
      '错误消息带 Kernel 状态与日志尾',
      /COMPLETE/.test(snapshot.error?.message ?? '') && /fake kernel log tail/.test(snapshot.error?.message ?? ''),
    )
    check('不再停留在 ready', snapshot.state === 'error')
  } finally {
    session.dispose()
    await ntfy.close()
    await health.close()
  }
}

async function scenarioHealthLostWhileKernelRunning() {
  const ntfy = await startFakeNtfy()
  const health = await startFakeDaemonHealth()
  ntfy.state.line = ntfyMessage({ type: 'ready', endpoint: `http://127.0.0.1:${health.port}` })
  const { deps, calls } = fakeDeps()
  const session = makeSession({ ntfyPort: ntfy.port, deps })
  try {
    await session.start(PRESET)
    await waitFor('会话进入 ready', () => session.snapshot().state === 'ready')

    health.state.mode = 'down'
    const began = Date.now()
    await waitFor('心跳丢失后转入 error', () => session.snapshot().state === 'error')
    const elapsed = Date.now() - began
    const snapshot = session.snapshot()

    check('Kernel 仍 RUNNING 时心跳丢失收敛为 health_failed', snapshot.error?.code === 'health_failed', JSON.stringify(snapshot.error))
    check('恢复失败在兜底时限内收敛（<10s）', elapsed < 10000, `${elapsed}ms（加速时钟）`)
    check('重取隧道地址前查过 Kernel 状态', calls.status > 0)
    check('错误消息给出可读原因', /心跳|隧道/.test(snapshot.error?.message ?? ''))
  } finally {
    session.dispose()
    await ntfy.close()
    await health.close()
  }
}

async function scenarioRendezvousError() {
  const ntfy = await startFakeNtfy()
  ntfy.state.line = ntfyMessage({
    type: 'error',
    code: 'tunnel_failed',
    message: 'cloudflared 未给出 trycloudflare 地址（退出码 1）',
  })
  const { deps } = fakeDeps()
  const session = makeSession({ ntfyPort: ntfy.port, deps })
  try {
    await session.start(PRESET)
    const began = Date.now()
    await waitFor('收到 error 事件后转入 error', () => session.snapshot().state === 'error', { timeoutMs: 5000 })
    const elapsed = Date.now() - began
    const snapshot = session.snapshot()

    check('ntfy error 事件 10s 内转 error', elapsed < 10000, `${elapsed}ms（加速时钟）`)
    check('错误码映射为 tunnel_timeout', snapshot.error?.code === 'tunnel_timeout', JSON.stringify(snapshot.error))
    check('错误消息保留 daemon 原始原因', /cloudflared/.test(snapshot.error?.message ?? ''))
    check('未继续等待 queue_timeout', snapshot.error?.code !== 'queue_timeout')
  } finally {
    session.dispose()
    await ntfy.close()
  }
}

async function scenarioPushFailureCleansFolder() {
  const ntfy = await startFakeNtfy()
  const kernelDir = '/tmp/fake-imagen-kernel-0000'
  const removed = []
  const { deps } = fakeDeps({
    buildKernelFolder: async () => ({
      dir: kernelDir,
      kernelId: 'tester/imagen-fail',
      kernelUrl: 'https://www.kaggle.com/code/tester/imagen-fail',
    }),
    pushKernel: async () => ({ ok: false, code: 1, output: 'Kernel push error: quota exceeded' }),
    kernelLogs: async () => ({ ok: false, tail: '' }),
    removeKernelFolder: async (dir) => {
      removed.push(dir)
    },
  })
  const session = makeSession({ ntfyPort: ntfy.port, deps })
  try {
    const snapshot = await session.start(PRESET)
    check('push 配额失败转为 quota_exceeded', snapshot.state === 'error' && snapshot.error?.code === 'quota_exceeded', JSON.stringify(snapshot.error))
    check('push 失败清理临时 Kernel 目录', removed.includes(kernelDir), JSON.stringify(removed))
    check('本地不保留临时目录引用', session.kernelFolder === null)
  } finally {
    session.dispose()
    await ntfy.close()
  }
}

/**
 * 排队超时文案要区分「仍在排队」与「容器已运行但没会合」：
 * 前者 queue_timeout，后者 tunnel_timeout（并带 Kernel 状态）。
 * 两种超时都会自动删除旧 Kernel（放弃排队时清理孤儿），这里一并断言。
 */
async function scenarioTimeoutWording() {
  const ntfy = await startFakeNtfy()
  const cases = [
    { kernel: 'RUNNING', code: 'tunnel_timeout', hint: /RUNNING/ },
    { kernel: 'PENDING', code: 'queue_timeout', hint: /排队/ },
  ]
  try {
    for (const item of cases) {
      const { deps, calls } = fakeDeps({ kernelStatus: async () => ({ ok: true, status: item.kernel }) })
      const session = makeSession({
        ntfyPort: ntfy.port,
        deps,
        options: { provisionTimeoutMs: 150, kernelPollMs: 20, tickMs: 40 },
      })
      try {
        await session.start(PRESET)
        await waitFor(`provisioning 超时后转 error（Kernel ${item.kernel}）`, () => session.snapshot().state === 'error', {
          timeoutMs: 4000,
        })
        const kernelId = session.snapshot().kernelId
        await waitFor(`超时后删除旧 Kernel（Kernel ${item.kernel}）`, () => calls.deleted.includes(kernelId), {
          timeoutMs: 2000,
        })
        const snapshot = session.snapshot()
        check(`Kernel ${item.kernel} 时错误码为 ${item.code}`, snapshot.error?.code === item.code, JSON.stringify(snapshot.error))
        check(`Kernel ${item.kernel} 时文案可区分排队与会合`, item.hint.test(snapshot.error?.message ?? ''))
        check(`Kernel ${item.kernel} 时超时会清理旧 Kernel`, calls.deleted.includes(kernelId), JSON.stringify(calls.deleted))
        check(
          `Kernel ${item.kernel} 时文案不再使用不确定表述`,
          !/可能仍在|仍在队列中/.test(snapshot.error?.message ?? ''),
          snapshot.error?.message,
        )
      } finally {
        session.dispose()
      }
    }
  } finally {
    await ntfy.close()
  }
}

/** 出图请求的底层错误（fetch failed）不应覆盖会话错误码。 */
async function scenarioJobKeepsSessionCode() {
  const probe = createServer(() => {})
  const closedPort = await listen(probe)
  await closeServer(probe)
  const endpoint = `http://127.0.0.1:${closedPort}`
  const stub = {
    isReady: true,
    snapshot: () => ({ state: 'error', error: { code: 'session_ended', message: 'Kernel 已结束（COMPLETE）' } }),
    connection: () => ({ endpoint, token: 'test-token' }),
    start: async () => stub.snapshot(),
    ensureReady: async () => stub.snapshot(),
  }
  const queue = new JobQueue({
    ctx: {},
    session: stub,
    defaultPreset: PRESET,
    options: { generateTimeoutMs: 3000 },
  })
  try {
    const submitted = queue.submit({ prompt: '测试会话失效时的任务错误码' })
    check('任务已提交', submitted.ok === true && Boolean(submitted.job?.id))
    const job = await waitFor('任务进入失败态', () => {
      const current = queue.get(submitted.job.id)
      return current && current.status === 'failed' ? current : null
    })
    check('底层 fetch 失败时保留会话错误码', job.error?.code === 'session_ended', JSON.stringify(job.error))
    check('错误消息不是裸 fetch 错误', /COMPLETE/.test(job.error?.message ?? '') || /Kernel/.test(job.error?.message ?? ''))
  } finally {
    queue.dispose()
  }
}

/** 隧道短暂抖动后恢复：会话应回到 ready，而不是被误判为失效。 */
async function scenarioRecoverySucceeds() {
  const ntfy = await startFakeNtfy()
  const health = await startFakeDaemonHealth()
  ntfy.state.line = ntfyMessage({ type: 'ready', endpoint: `http://127.0.0.1:${health.port}` })
  const { deps } = fakeDeps()
  const session = makeSession({ ntfyPort: ntfy.port, deps })
  try {
    await session.start(PRESET)
    await waitFor('会话进入 ready', () => session.snapshot().state === 'ready')

    health.state.mode = 'down'
    await waitFor('心跳丢失后进入隧道重建', () => session.snapshot().state === 'connecting', { timeoutMs: 3000 })
    health.state.mode = 'ok'
    await waitFor('健康恢复后回到 ready', () => session.snapshot().state === 'ready', { timeoutMs: 5000 })
    check('短暂心跳抖动后会话恢复为 ready', session.snapshot().state === 'ready')
    check('未误判为错误状态', session.snapshot().error === null)
  } finally {
    session.dispose()
    await ntfy.close()
    await health.close()
  }
}

/**
 * 恢复窗口续期：ready 失联后只要向 Kaggle 确认 Kernel 仍 RUNNING，每次确认都把
 * 恢复窗口续一轮；隧道重建时间远超单个 recoveryTimeoutMs 也不判死，恢复后回到 ready。
 */
async function scenarioRecoveryWindowRenewed() {
  const ntfy = await startFakeNtfy()
  const health = await startFakeDaemonHealth()
  ntfy.state.line = ntfyMessage({ type: 'ready', endpoint: `http://127.0.0.1:${health.port}` })
  const { deps } = fakeDeps()
  const session = makeSession({
    ntfyPort: ntfy.port,
    deps,
    // 单轮窗口 200ms、Kernel 每 30ms 确认一次 RUNNING：不续期的话 200ms 后就该判死。
    options: { recoveryTimeoutMs: 200, kernelPollMs: 30, tickMs: 20, recoveryMaxRenewals: 100 },
  })
  try {
    await session.start(PRESET)
    await waitFor('会话进入 ready', () => session.snapshot().state === 'ready')

    health.state.mode = 'down'
    await waitFor('进入恢复期', () => session.recoveringFromReady === true, { timeoutMs: 3000 })
    // 等待 3 个单轮窗口：没有续期的话这里早已 health_failed。
    await sleep(700)
    const mid = session.snapshot()
    check(
      'Kernel 仍 RUNNING 时恢复窗口按跳续期（超过单轮窗口未判死）',
      mid.state !== 'error' && session.recoveringFromReady === true,
      `state=${mid.state} renewals=${session.recoveryRenewals}`,
    )
    check('续期次数随 Kernel 状态确认累加', session.recoveryRenewals >= 3, `${session.recoveryRenewals}`)

    health.state.mode = 'ok'
    await waitFor('恢复后回到 ready', () => session.snapshot().state === 'ready', { timeoutMs: 5000 })
    check('续期窗口内恢复成功回到 ready', session.snapshot().state === 'ready' && session.snapshot().error === null)
    check(
      '恢复成功后续期状态清零',
      session.recoveryRenewals === 0 && session.recoveringFromReady === false,
      `renewals=${session.recoveryRenewals}`,
    )
  } finally {
    session.dispose()
    await ntfy.close()
    await health.close()
  }
}

/**
 * 续期用尽仍未恢复：收敛为 health_failed。
 * 续期不是无限续命——上限用尽 + 单轮窗口到期后必须放弃，避免长期挂在 connecting。
 */
async function scenarioRecoveryRenewalsExhausted() {
  const ntfy = await startFakeNtfy()
  const health = await startFakeDaemonHealth()
  ntfy.state.line = ntfyMessage({ type: 'ready', endpoint: `http://127.0.0.1:${health.port}` })
  const { deps } = fakeDeps()
  const session = makeSession({
    ntfyPort: ntfy.port,
    deps,
    options: { recoveryTimeoutMs: 120, kernelPollMs: 20, tickMs: 20, recoveryMaxRenewals: 2 },
  })
  try {
    await session.start(PRESET)
    await waitFor('会话进入 ready', () => session.snapshot().state === 'ready')
    health.state.mode = 'down'
    const began = Date.now()
    await waitFor('续期用尽后转 error', () => session.snapshot().state === 'error', { timeoutMs: 5000 })
    const elapsed = Date.now() - began
    const snapshot = session.snapshot()
    check('续期用尽后收敛为 health_failed', snapshot.error?.code === 'health_failed', JSON.stringify(snapshot.error))
    check('续期用尽后不再无限等待', elapsed < 3000, `${elapsed}ms（加速时钟）`)
    check('续期次数不超过上限', session.recoveryRenewals <= 2, `${session.recoveryRenewals}`)
    check(
      '失败文案说明续期用尽与 Kernel 状态',
      /续期/.test(snapshot.error?.message ?? '') && /RUNNING/.test(snapshot.error?.message ?? ''),
      snapshot.error?.message,
    )
  } finally {
    session.dispose()
    await ntfy.close()
    await health.close()
  }
}

/**
 * queue_timeout 后再次 start() 的防孤儿接管：
 *  1. 旧 Kernel 仍在 QUEUED：不重复 pushKernel，直接回到 provisioning/queue 并沿用原 topic，
 *     之后原 Kernel 启动上报 ready 能直接接上；
 *  2. 旧 Kernel 已进入 RUNNING：不重复 pushKernel，直接回到 connecting/tunnel 会合；
 *  3. 旧 Kernel 已 COMPLETE（或显式传 forceNew: true）：正常重新 pushKernel。
 */
async function scenarioReattachAfterQueueTimeout() {
  // 1. 仍在 QUEUED → 继续等待原队列，不重复推送
  {
    const ntfy = await startFakeNtfy()
    const health = await startFakeDaemonHealth()
    let currentStatus = 'QUEUED'
    let slugCounter = 0
    const { deps, calls } = fakeDeps({
      buildKernelFolder: async () => {
        slugCounter += 1
        return {
          dir: null,
          kernelId: `tester/imagen-q${slugCounter}`,
          kernelUrl: `https://www.kaggle.com/code/tester/imagen-q${slugCounter}`,
        }
      },
      kernelStatus: async () => {
        calls.status += 1
        return { ok: true, status: currentStatus }
      },
    })
    const session = makeSession({
      ntfyPort: ntfy.port,
      deps,
      options: { provisionTimeoutMs: 140, kernelPollMs: 25, tickMs: 25 },
    })
    try {
      await session.start(PRESET)
      const firstKernelId = session.snapshot().kernelId
      const firstTopic = session.secret.topic
      await waitFor('等待排队超时转 error', () => session.snapshot().state === 'error')
      check('排队超时错误码为 queue_timeout', session.snapshot().error?.code === 'queue_timeout')

      // 放宽 timeout 后再次 start()：模拟用户点击「继续等待当前队列」。
      session.options.provisionTimeoutMs = 5000
      const resumed = await session.start(PRESET)
      check('仍在 QUEUED → 不重复 pushKernel', calls.pushed === 1, `pushed=${calls.pushed}`)
      check(
        '仍在 QUEUED → 回到 provisioning/queue 并保留原 kernelId 与 topic',
        resumed.state === 'provisioning' &&
          resumed.phase === 'queue' &&
          resumed.kernelId === firstKernelId &&
          session.secret.topic === firstTopic,
        JSON.stringify({ state: resumed.state, phase: resumed.phase, kernelId: resumed.kernelId }),
      )

      // 模拟原 Kernel 终于拿到 GPU 并通过原 topic 上报 ready。
      currentStatus = 'RUNNING'
      ntfy.state.line = ntfyMessage({ type: 'ready', endpoint: `http://127.0.0.1:${health.port}` })
      await waitFor('原 Kernel 启动后回到 ready', () => session.snapshot().state === 'ready', { timeoutMs: 5000 })
      check('接管后仍用原 kernelId 进入 ready', session.snapshot().kernelId === firstKernelId && calls.pushed === 1)
    } finally {
      session.dispose()
      await ntfy.close()
      await health.close()
    }
  }

  // 2. 超时期间旧 Kernel 已经变成 RUNNING → 直接 connecting/tunnel 会合
  {
    const ntfy = await startFakeNtfy()
    const health = await startFakeDaemonHealth()
    let currentStatus = 'QUEUED'
    const { deps, calls } = fakeDeps({
      kernelStatus: async () => {
        calls.status += 1
        return { ok: true, status: currentStatus }
      },
    })
    const session = makeSession({
      ntfyPort: ntfy.port,
      deps,
      options: { provisionTimeoutMs: 120, kernelPollMs: 30, tickMs: 30 },
    })
    try {
      await session.start(PRESET)
      await waitFor('排队超时转 error', () => session.snapshot().state === 'error')
      currentStatus = 'RUNNING'
      session.options.provisionTimeoutMs = 5000
      const resumed = await session.start(PRESET)
      check('已 RUNNING → 不重推直接进 connecting/tunnel', resumed.state === 'connecting' && resumed.phase === 'tunnel' && calls.pushed === 1)
      ntfy.state.line = ntfyMessage({ type: 'ready', endpoint: `http://127.0.0.1:${health.port}` })
      await waitFor('会合后进入 ready', () => session.snapshot().state === 'ready', { timeoutMs: 5000 })
      check('会合后未触发第二次推送', calls.pushed === 1)
    } finally {
      session.dispose()
      await ntfy.close()
      await health.close()
    }
  }

  // 3. 临时查不到状态（非 404）→ 保守接管不双推；显式 forceNew: true 或已 COMPLETE → 推新 Kernel
  {
    const ntfy = await startFakeNtfy()
    let statusMode = 'queued'
    let slugCounter = 0
    const { deps, calls } = fakeDeps({
      buildKernelFolder: async () => {
        slugCounter += 1
        return {
          dir: null,
          kernelId: `tester/imagen-n${slugCounter}`,
          kernelUrl: `https://www.kaggle.com/code/tester/imagen-n${slugCounter}`,
        }
      },
      kernelStatus: async () => {
        calls.status += 1
        if (statusMode === 'network_error') return { ok: false, status: null, output: 'network timeout' }
        if (statusMode === 'ended') return { ok: true, status: 'COMPLETE' }
        return { ok: true, status: 'QUEUED' }
      },
    })
    const session = makeSession({
      ntfyPort: ntfy.port,
      deps,
      options: { provisionTimeoutMs: 120, kernelPollMs: 40, tickMs: 40 },
    })
    try {
      await session.start(PRESET)
      await waitFor('第一次排队超时', () => session.snapshot().state === 'error')
      statusMode = 'network_error'
      session.options.provisionTimeoutMs = 5000
      const kept = await session.start(PRESET)
      check('查状态临时失败（非 404）→ 保守接管不双推', kept.state === 'provisioning' && calls.pushed === 1)

      // 显式 forceNew: true：跳过接管直接推新 slug
      statusMode = 'queued'
      session.options.provisionTimeoutMs = 120
      await waitFor('第二次排队超时', () => session.snapshot().state === 'error')
      session.options.provisionTimeoutMs = 5000
      const forced = await session.start(PRESET, { forceNew: true })
      check(
        'forceNew=true → 跳过接管并推送新 Kernel',
        forced.state === 'provisioning' && calls.pushed === 2 && forced.kernelId === 'tester/imagen-n2',
        JSON.stringify({ pushed: calls.pushed, kernelId: forced.kernelId }),
      )

      // 已 COMPLETE → 自动推新 Kernel
      session.options.provisionTimeoutMs = 120
      await waitFor('第三次排队超时', () => session.snapshot().state === 'error')
      statusMode = 'ended'
      session.options.provisionTimeoutMs = 5000
      const fresh = await session.start(PRESET)
      check(
        '旧 Kernel 已 COMPLETE → 推送新 Kernel',
        fresh.state === 'provisioning' && calls.pushed === 3 && fresh.kernelId === 'tester/imagen-n3',
        JSON.stringify({ pushed: calls.pushed, kernelId: fresh.kernelId }),
      )
    } finally {
      session.dispose()
      await ntfy.close()
    }
  }
}

/**
 * H 换新实例重排与排队清理：
 *  - provisioning 中 start({ replace: true })：允许重排，删除旧 Kernel、推送新 Kernel，
 *    不置 stoppedByUser（排队任务继续等新会话）；
 *  - 排队中 stop()：删除旧 Kernel，文案不再让用户去网页手动停止；
 *  - 旧 Kernel 已不存在（missing）：不再乐观接管，走新推流程并清理旧记录。
 */
async function scenarioRequeueAndDelete() {
  const ntfy = await startFakeNtfy()
  let slugCounter = 0
  let kernelMissing = false
  const { deps, calls } = fakeDeps({
    buildKernelFolder: async () => {
      slugCounter += 1
      return {
        dir: null,
        kernelId: `tester/imagen-r${slugCounter}`,
        kernelUrl: `https://www.kaggle.com/code/tester/imagen-r${slugCounter}`,
      }
    },
    kernelStatus: async () => {
      calls.status += 1
      if (kernelMissing) {
        return { ok: false, status: null, missing: true, output: "Permission 'kernels.get' was denied" }
      }
      return { ok: true, status: 'QUEUED' }
    },
  })
  const session = makeSession({
    ntfyPort: ntfy.port,
    deps,
    options: { provisionTimeoutMs: 60 * 60 * 1000, kernelPollMs: 40, tickMs: 40 },
  })
  try {
    const first = await session.start(PRESET)
    const firstKernelId = first.kernelId
    check(
      '首次启动进入排队',
      first.state === 'provisioning' && first.phase === 'queue' && calls.pushed === 1,
      JSON.stringify({ state: first.state, pushed: calls.pushed }),
    )

    // 1. 排队中换新实例重排：不置 stoppedByUser、删除旧 Kernel、推送新 Kernel。
    const requeued = await session.start('sdxl-turbo', { forceNew: true, replace: true })
    check(
      'replace=true 允许在 provisioning 中重排',
      requeued.state === 'provisioning' && calls.pushed === 2 && requeued.kernelId !== firstKernelId,
      JSON.stringify({ state: requeued.state, pushed: calls.pushed, kernelId: requeued.kernelId }),
    )
    check('重排不置 stoppedByUser（排队任务继续等待）', session.stoppedByUser === false)
    await waitFor('重排时删除旧 Kernel', () => calls.deleted.includes(firstKernelId), { timeoutMs: 2000 })
    check('重排时删除旧 Kernel', calls.deleted.includes(firstKernelId), JSON.stringify(calls.deleted))

    // 2. 排队中主动关机：删除当前 Kernel，文案改为自动清理。
    const currentKernelId = requeued.kernelId
    const stopped = await session.stop()
    check('排队中关机回到 absent', stopped.state === 'absent', JSON.stringify({ state: stopped.state }))
    await waitFor('排队中关机删除 Kernel', () => calls.deleted.includes(currentKernelId), { timeoutMs: 2000 })
    check('排队中关机删除 Kernel', calls.deleted.includes(currentKernelId), JSON.stringify(calls.deleted))
    check('排队中关机文案指向自动清理', /清理/.test(stopped.detail ?? ''), stopped.detail)

    // 3. 记录中的旧 Kernel 已不存在（403 missing）：不乐观接管，直接推新 Kernel。
    const again = await session.start(PRESET)
    check('关机后可重新唤醒', again.state === 'provisioning' && calls.pushed === 3, JSON.stringify({ state: again.state, pushed: calls.pushed }))
    const staleKernelId = session.snapshot().kernelId
    // 人为制造 error(queue_timeout) 现场：记录里保留 kernelId + token/topic，但 Kernel 已被删除。
    session.fail('queue_timeout', '等待 GPU 超时（45 分钟），已放弃这次排队')
    kernelMissing = true
    const fresh = await session.start(PRESET)
    check(
      '旧 Kernel 已不存在 → 推送新 Kernel（不乐观接管）',
      fresh.state === 'provisioning' && calls.pushed === 4 && fresh.kernelId !== staleKernelId,
      JSON.stringify({ state: fresh.state, pushed: calls.pushed, kernelId: fresh.kernelId, staleKernelId }),
    )
    await waitFor('旧 Kernel 不存在时也尝试清理', () => calls.deleted.includes(staleKernelId), { timeoutMs: 2000 })
  } finally {
    session.dispose()
    await ntfy.close()
  }
}

async function scenarioLatestTunnelSelectedAndFailedCooledDown() {
  const ntfy = await startFakeNtfy()
  const daemon = await startFakeDaemonHealth()
  const badServer = createServer((req) => {
    req.socket.destroy()
  })
  const badPort = await listen(badServer)
  const { deps } = fakeDeps()
  const session = makeSession({ ntfyPort: ntfy.port, deps })
  try {
    // 会合点同时存在旧失效地址与新可用地址时，必须取最新的可用地址而不是锁死第一条。
    ntfy.state.line = [
      ntfyMessage({ type: 'ready', endpoint: `http://127.0.0.1:${badPort}`, provider: 'cloudflare', device: 'Tesla T4' }),
      ntfyMessage({ type: 'ready', endpoint: `http://127.0.0.1:${daemon.port}`, provider: 'cloudflare', device: 'Tesla T4' }),
    ].join('\n')
    await session.start(PRESET)
    await waitFor('取最新隧道地址进入 ready', () => session.snapshot().state === 'ready')
    check('会合点有多条 ready 时取最新地址', session.snapshot().state === 'ready', session.snapshot().endpointUrl)

    // 再验证只有一条坏地址失联 5 次后进入冷却，不会在冷却窗口内立刻重连同一坏地址。
    session.failedTunnelEndpoints.clear()
    session.session.endpointUrl = `http://127.0.0.1:${badPort}`
    session.transition('connecting', { phase: 'tunnel' })
    ntfy.state.line = ntfyMessage({ type: 'ready', endpoint: `http://127.0.0.1:${badPort}`, provider: 'cloudflare', device: 'Tesla T4' })
    for (let i = 0; i < 5; i += 1) {
      await session.pollHealth()
    }
    const failedEntry = session.failedTunnelEndpoints.get(`http://127.0.0.1:${badPort}`)
    check('连续 5 次失联后记录失效隧道冷却', Boolean(failedEntry && failedEntry.count === 1 && failedEntry.nextRetryAt > Date.now()))
    await session.pollTunnel()
    check('冷却期内不重复捡起同一失效地址', session.session.endpointUrl === null, String(session.session.endpointUrl))
  } finally {
    session.dispose()
    await ntfy.close()
    await daemon.close()
    await closeServer(badServer)
  }
}

async function scenario(title, fn) {
  console.log(`\n── ${title}`)
  try {
    await fn()
  } catch (error) {
    failures.push(title)
    console.log(`  ✗ 场景异常：${error?.message ?? error}`)
  }
}

/**
 * J. Kaggle GPU 饥饿自动重排与 attempt_id 回调 fencing：
 *  - 第 1 轮排队超时 → 自动删除旧 Kernel、生成新 attemptId/topic 并重推第 2 轮；
 *  - 过期 attempt_id 的迟到 ready 消息必须被忽略，不能串台；
 *  - stage 心跳写入 lastRemoteStage / lastRemoteHeartbeatAt；
 *  - 新 attempt_id 的 ready 消息正常进入 ready 并保留 provisionAttempt === 2。
 */
async function scenarioAutoRequeueAndFencing() {
  const ntfy = await startFakeNtfy()
  const health = await startFakeDaemonHealth()
  let slugCounter = 0
  const { deps, calls } = fakeDeps({
    buildKernelFolder: async () => {
      slugCounter += 1
      return {
        dir: null,
        kernelId: `tester/imagen-arq-${slugCounter}`,
        kernelUrl: `https://www.kaggle.com/code/tester/imagen-arq-${slugCounter}`,
      }
    },
    kernelStatus: async () => ({ ok: true, status: 'QUEUED' }),
  })
  const session = makeSession({
    ntfyPort: ntfy.port,
    deps,
    options: {
      provisionTimeoutMs: 5000,
      kaggleQueueAttemptMs: 120,
      kaggleQueueMaxAttempts: 2,
      kernelPollMs: 40,
      tickMs: 25,
    },
  })
  try {
    await session.start(PRESET)
    const firstSnap = session.snapshot()
    const firstAttemptId = firstSnap.attemptId
    const firstKernelId = firstSnap.kernelId
    const firstTopic = session.secret.topic

    await waitFor('自动重排进入第 2 轮', () => session.snapshot().provisionAttempt === 2, { timeoutMs: 3000 })
    // 放宽第 2 轮排队预算，避免测试自身等待过期回调期间误触发最终 queue_timeout。
    session.options.kaggleQueueAttemptMs = 5000
    const secondSnap = session.snapshot()
    check('重排前已删除第 1 轮旧 Kernel', calls.deleted.includes(firstKernelId), JSON.stringify(calls.deleted))
    check('第 2 轮生成全新 attemptId 与 topic', Boolean(secondSnap.attemptId && secondSnap.attemptId !== firstAttemptId && session.secret.topic !== firstTopic))
    check('第 2 轮推送次数为 2', calls.pushed === 2, `pushed=${calls.pushed}`)

    // 迟到的第 1 轮 ready 消息必须被 fencing 丢弃。
    ntfy.state.line = ntfyMessage({ type: 'ready', attempt_id: firstAttemptId, endpoint: `http://127.0.0.1:${health.port}` })
    await sleep(100)
    check('过期 attempt_id 回调被忽略', session.snapshot().state === 'provisioning', session.snapshot().state)

    // 发送第 2 轮 stage 心跳 + ready。
    ntfy.state.line = [
      ntfyMessage({ type: 'stage', attempt_id: secondSnap.attemptId, stage: 'installing' }),
      ntfyMessage({ type: 'ready', attempt_id: secondSnap.attemptId, endpoint: `http://127.0.0.1:${health.port}` }),
    ].join('\n')
    await waitFor('第 2 轮匹配 attempt_id 进入 ready', () => session.snapshot().state === 'ready', { timeoutMs: 3000 })
    const readySnap = session.snapshot()
    check('stage 心跳记录 lastRemoteStage', readySnap.lastRemoteStage === 'installing', String(readySnap.lastRemoteStage))
    check('ready 后保留 provisionAttempt=2', readySnap.provisionAttempt === 2)
  } finally {
    session.dispose()
    await ntfy.close()
    await health.close()
  }
}

async function main() {
  const watchdog = setTimeout(() => {
    console.error('\n测试超时（60s），强制退出')
    process.exit(2)
  }, 60000)
  watchdog.unref?.()

  console.log('session-reliability：Host 会话可靠性离线回归（无 Kaggle / 无 GPU / 无外网）')
  workspace = await mkdtemp(join(tmpdir(), 'imagen-session-reliability-'))
  checkDefaultDetectionBound()
  await scenario('A1 ready 后 Kernel 结束', scenarioKernelEndedAfterReady)
  await scenario('A2 ready 后心跳丢失但 Kernel 仍运行', scenarioHealthLostWhileKernelRunning)
  await scenario('A3 短暂心跳抖动后恢复', scenarioRecoverySucceeds)
  await scenario('A4 Kernel 仍 RUNNING 时恢复窗口按跳续期', scenarioRecoveryWindowRenewed)
  await scenario('A5 恢复窗口续期用尽后放弃', scenarioRecoveryRenewalsExhausted)
  await scenario('B 会合点 error 事件', scenarioRendezvousError)
  await scenario('D push 失败清理临时目录', scenarioPushFailureCleansFolder)
  await scenario('E 超时错误码与文案区分', scenarioTimeoutWording)
  await scenario('F 任务保留会话错误码', scenarioJobKeepsSessionCode)
  await scenario('G queue_timeout 后唤醒前检查与接管/强制新建', scenarioReattachAfterQueueTimeout)
  await scenario('H 换新实例重排与排队清理', scenarioRequeueAndDelete)
  await scenario('I 会合点取最新地址且失效隧道进入冷却', scenarioLatestTunnelSelectedAndFailedCooledDown)
  await scenario('J Kaggle 自动重排与 attempt_id 回调 fencing', scenarioAutoRequeueAndFencing)

  console.log('')
  if (failures.length) {
    console.log(`结果：${failures.length} 项失败，${passed} 项通过`)
    process.exitCode = 1
  } else {
    console.log(`结果：${passed} 项全部通过`)
  }
  clearTimeout(watchdog)
  // 会话记录异步写入：dispose 的收尾可能还在跑，Windows 下并发删除会 ENOTEMPTY，重试即可。
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      await rm(workspace, { recursive: true, force: true })
      break
    } catch (error) {
      if (attempt === 9) throw error
      await sleep(20)
    }
  }
}

main().catch((error) => {
  console.error('测试脚本异常：', error)
  process.exitCode = 1
})

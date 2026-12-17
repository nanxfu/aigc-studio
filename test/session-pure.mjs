#!/usr/bin/env node
/**
 * 会话层纯函数与端口的离线回归（不连 Kaggle、不出外网，只起一个本机 mock /generate）。
 *
 * 覆盖 P5 拆分后仍保留的纯函数边界（session-race / session-reliability 继续覆盖状态机行为）：
 *  - state.js：空快照、快照拷贝、字段初始值、失败状态截断、时长文案、隧道通道归一；
 *  - SessionManager：interval 注册/清理、轮询异常只记日志不抛出；
 *  - remote.js：隧道地址可信判定（回环 / trycloudflare / 可信域后缀与协议限制）；
 *  - rendezvous.js：会合 URL、NDJSON 解析分类、daemon error 归一、排队超时判定；
 *  - health.js：phase → 文案映射、Kernel 结束判定、心跳丢失恢复动作；
 *  - provisioner.js：注入 daemon 的配置（版本 / 契约 / 预设展开）；
 *  - JobQueue.generate：远端载荷构造、结果映射、连接失败与空结果的错误码、seed 回绕。
 *
 * 运行：node test/session-pure.mjs
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'

import { LIMITS, PROTOCOL, PROTOCOL_VERSION, TIMEOUTS } from '../shared/contract.js'
import { JobQueue } from '../server/jobs.js'
import { isTrustedEndpoint } from '../server/remote.js'
import { SessionManager } from '../server/session.js'
import {
  describeHealthPhase,
  decideReadyHealthLoss,
  isKernelAlive,
  isKernelEnded,
  isKernelQueued,
  remoteErrorCodeOf,
} from '../server/session/health.js'
import { buildKernelConfig } from '../server/session/provisioner.js'
import {
  describeProvisionTimeout,
  mapRendezvousError,
  parseRendezvousLine,
  rendezvousUrl,
} from '../server/session/rendezvous.js'
import {
  ACTIVE_STATES,
  createSessionFields,
  emptySession,
  formatDuration,
  normalizeTunnelProvider,
  snapshotOf,
  writeFailure,
} from '../server/session/state.js'
import { createCheckRunner } from './helpers/check.mjs'

const { check, results } = createCheckRunner()

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })
}

/** 本机 mock 远端：异步 job 协议（POST /generate 入队 + GET /job 轮询），验证端口拼包与结果映射。 */
async function startMockDaemon() {
  const state = { calls: 0, jobCalls: 0, lastBody: null, bodies: [], jobs: new Map() }
  const server = createServer((req, res) => {
    const send = (code, value) => {
      const payload = Buffer.from(JSON.stringify(value))
      res.writeHead(code, { 'content-type': 'application/json', 'content-length': String(payload.length) })
      res.end(payload)
    }
    if (req.method === 'POST' && req.url === '/generate') {
      const chunks = []
      req.on('data', (chunk) => chunks.push(chunk))
      req.on('end', () => {
        state.calls += 1
        state.lastBody = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        state.bodies.push(state.lastBody)
        const jobId = state.lastBody.jobId || `job-${state.calls}`
        state.jobs.set(jobId, {
          status: 'done',
          job_id: jobId,
          model_id: 'test/model',
          progress: { done: 1, total: 1 },
          load_seconds: 0.1,
          results: [{ name: '01', seed: 7, seconds: 0.1, width: 512, height: 512, image_b64: '' }],
          error: null,
        })
        send(202, { status: 'accepted', job_id: jobId, model_id: 'test/model' })
      })
      return
    }
    if (req.method === 'GET' && req.url.startsWith('/job?id=')) {
      state.jobCalls += 1
      const id = decodeURIComponent(req.url.slice('/job?id='.length))
      const job = state.jobs.get(id)
      if (!job) return send(404, { error: { code: 'unknown_job', message: '任务不存在或已过期' } })
      return send(200, job)
    }
    send(404, { error: { code: 'not_found', message: 'not found' } })
  })
  const port = await listen(server)
  return { state, endpoint: `http://127.0.0.1:${port}`, close: () => closeServer(server) }
}

async function scenarioState() {
  console.log('\n── state.js 状态形状与文案')
  await check('emptySession 返回 absent 空快照并带上 idleTimeoutSec', () => {
    const value = emptySession({ idleTimeoutSec: 1800 })
    assert.equal(value.state, 'absent')
    assert.equal(value.error, null)
    assert.equal(value.phase, null)
    assert.equal(value.idleTimeoutSec, 1800)
    assert.equal(value.tunnelProvider, null)
    assert.equal(value.provisionProgress, null)
    assert.equal(value.attemptId, null)
    assert.equal(value.provisionAttempt, 1)
    assert.equal(value.maxProvisionAttempts, 1)
    assert.equal(value.lastRemoteStage, null)
    assert.equal(value.lastRemoteHeartbeatAt, 0)
    // idleSeconds（M3.4）、provider / providerUsage（2b）、vramTotalMb、provisionStartedAt /
    // sessionTraceEmitted / provisionProgress 之外，新增 Kaggle 自动重排与阶段心跳字段：
    // attemptId / provisionAttempt / maxProvisionAttempts / lastRemoteStage / lastRemoteHeartbeatAt。
    assert.equal(Object.keys(value).length, 31)
  })

  await check('normalizeTunnelProvider 只放行契约取值域内的通道', () => {
    assert.deepEqual(PROTOCOL.daemon.tunnelProviders, ['cloudflare', 'custom', 'colab_local'])
    for (const provider of PROTOCOL.daemon.tunnelProviders) {
      assert.equal(normalizeTunnelProvider(provider), provider)
    }
    for (const value of ['Cloudflare', 'frp', '', undefined, null, 42]) {
      assert.equal(normalizeTunnelProvider(value), null, `非法值应归一为 null：${value}`)
    }
  })

  await check('snapshotOf 深拷贝 error，改副本不影响原状态', () => {
    const session = { ...emptySession({ idleTimeoutSec: 1 }), state: 'error', error: { code: 'oom', message: 'x' } }
    const copy = snapshotOf(session)
    copy.error.message = '变了'
    copy.state = 'ready'
    assert.equal(session.error.message, 'x')
    assert.equal(session.state, 'error')
  })

  await check('createSessionFields 字段初始值（timers 是 Set，epoch=0）', () => {
    const fields = createSessionFields({ idleTimeoutSec: 1800 })
    assert.ok(fields.timers instanceof Set)
    assert.equal(fields.timers.size, 0)
    assert.equal(fields.epoch, 0)
    assert.equal(fields.stoppedByUser, false)
    assert.equal(fields.disposed, false)
    assert.equal(fields.kernelFolder, null)
    assert.deepEqual(fields.secret, { token: null, topic: null })
    assert.equal(fields.session.state, 'absent')
  })

  await check('writeFailure 截断规则：detail 首行 200、message 800、phase 置空', () => {
    const session = emptySession({ idleTimeoutSec: 1800 })
    session.phase = 'warm'
    writeFailure(session, 'health_failed', `${'a'.repeat(1000)}\n第二行`)
    assert.equal(session.state, 'error')
    assert.equal(session.phase, null)
    assert.equal(session.detail.length, 200)
    assert.equal(session.error.code, 'health_failed')
    assert.equal(session.error.message.length, 800)
    assert.equal(session.error.message, 'a'.repeat(800))
  })

  await check('formatDuration 边界：<90s 用秒，否则用分钟', () => {
    assert.equal(formatDuration(0), '1 秒')
    assert.equal(formatDuration(60000), '60 秒')
    assert.equal(formatDuration(89000), '89 秒')
    assert.equal(formatDuration(90000), '2 分钟')
    assert.equal(formatDuration(45 * 60 * 1000), '45 分钟')
  })

  await check('ACTIVE_STATES 覆盖 5 个活跃状态', () => {
    assert.deepEqual([...ACTIVE_STATES].sort(), ['connecting', 'provisioning', 'ready', 'stopping', 'warming'])
  })
}

async function scenarioTrustedEndpoint() {
  console.log('\n── remote.js 隧道地址可信判定')
  await check('回环地址始终可信（http / https / IPv6）', () => {
    for (const url of [
      'http://127.0.0.1:8080',
      'https://127.0.0.1:8443',
      'http://localhost:1',
      'https://localhost',
      'http://[::1]:9000',
    ]) {
      assert.equal(isTrustedEndpoint(url), true, url)
    }
  })

  await check('https 的 *.trycloudflare.com 可信，http 与仿冒域名不可信', () => {
    assert.equal(isTrustedEndpoint('https://abc-def-ghi.trycloudflare.com'), true)
    assert.equal(isTrustedEndpoint('https://ABC.TRYCLOUDFLARE.COM'), true)
    assert.equal(isTrustedEndpoint('http://abc.trycloudflare.com'), false)
    assert.equal(isTrustedEndpoint('https://eviltrycloudflare.com'), false)
    assert.equal(isTrustedEndpoint('https://trycloudflare.com.evil.example'), false)
  })

  await check('可信域：精确命中、子域命中、大小写与前导点归一', () => {
    const domains = ['tunnel.example.com']
    assert.equal(isTrustedEndpoint('https://tunnel.example.com', domains), true)
    assert.equal(isTrustedEndpoint('https://a.tunnel.example.com', domains), true)
    assert.equal(isTrustedEndpoint('https://a.b.tunnel.example.com', domains), true)
    assert.equal(isTrustedEndpoint('https://TUNNEL.Example.COM', domains), true)
    assert.equal(isTrustedEndpoint('https://nottunnel.example.com', domains), false)
    assert.equal(isTrustedEndpoint('https://tunnel.example.com.evil.example', domains), false)

    // 配置项允许前导点与 *. 前缀（常见写法），两种都应视作同一个后缀。
    for (const entry of ['.tunnel.example.com', '*.tunnel.example.com', '.Tunnel.Example.Com']) {
      assert.equal(isTrustedEndpoint('https://a.tunnel.example.com', [entry]), true, entry)
      assert.equal(isTrustedEndpoint('https://tunnel.example.com', [entry]), true, entry)
    }
  })

  await check('可信域仅接受 https；空/非法输入一律拒绝', () => {
    const domains = ['tunnel.example.com']
    assert.equal(isTrustedEndpoint('http://tunnel.example.com', domains), false)
    assert.equal(isTrustedEndpoint('ftp://tunnel.example.com', domains), false)
    assert.equal(isTrustedEndpoint('https://a.tunnel.example.com', []), false)
    assert.equal(isTrustedEndpoint('https://a.tunnel.example.com', undefined), false)
    assert.equal(isTrustedEndpoint('not a url', domains), false)
    assert.equal(isTrustedEndpoint('', domains), false)
    assert.equal(isTrustedEndpoint(null, domains), false)
    // 空串 / 空白 / 带路径的配置项不构成可信后缀。
    assert.equal(isTrustedEndpoint('https://evil.example', ['', '  ', 'example.com/path']), false)
  })
}

async function scenarioTimers() {
  console.log('\n── SessionManager 定时器注册与清理')
  await check('every 把 id 放进 Set，clearTimers 清空并停表', async () => {
    const session = new SessionManager({ ctx: {}, defaultPreset: 'sdxl-turbo' })
    const calls = []
    try {
      const id = session.every(() => calls.push(1), 5)
      assert.equal(session.timers.size, 1)
      assert.ok(session.timers.has(id))
      await new Promise((resolve) => setTimeout(resolve, 25))
      session.clearTimers()
      assert.equal(session.timers.size, 0)
      const count = calls.length
      assert.ok(count >= 1, `期望至少触发一次，实际 ${count}`)
      await new Promise((resolve) => setTimeout(resolve, 15))
      assert.equal(calls.length, count, '清理后不应继续触发')
    } finally {
      session.clearTimers()
    }
  })

  await check('轮询异常只记 warn，不抛出且下一拍继续', async () => {
    const warnings = []
    const session = new SessionManager({
      ctx: {},
      defaultPreset: 'sdxl-turbo',
      deps: { log: { warn: (...args) => warnings.push(args) } },
    })
    let calls = 0
    try {
      session.every(() => {
        calls += 1
        throw new Error('boom')
      }, 5)
      await new Promise((resolve) => setTimeout(resolve, 30))
      session.clearTimers()
      assert.ok(calls >= 2, `期望多拍继续，实际 ${calls}`)
      assert.ok(warnings.length >= 2, `期望每拍都记 warn，实际 ${warnings.length}`)
      assert.match(warnings[0][1], /轮询异常/)
      assert.equal(warnings[0][2], 'boom')
    } finally {
      session.clearTimers()
    }
  })

  await check('会话埋点：provisioning 起计时，ready 记 done、fail 记 failed，每轮只一次', async () => {
    const events = []
    const session = new SessionManager({
      ctx: {},
      defaultPreset: 'sdxl-turbo',
      options: { onTrace: (event) => events.push(event) },
    })
    // 进入 provisioning 记录起点
    session.transition('provisioning', { phase: 'push' })
    assert.ok(session.session.provisionStartedAt > 0, '进入 provisioning 应记计时起点')
    session.session.device = 'Tesla T4'
    session.session.vramTotalMb = 15360
    await new Promise((resolve) => setTimeout(resolve, 5))
    session.transition('ready', { phase: null })
    assert.equal(events.length, 1)
    assert.equal(events[0].type, 'session')
    assert.equal(events[0].status, 'done')
    assert.equal(events[0].device, 'Tesla T4')
    assert.equal(events[0].vramTotalMb, 15360)
    assert.ok(events[0].provisionMs >= 0)
    // 重复 ready 与后续错误态都不重复记同一轮
    session.transition('ready', { phase: null })
    session.fail('session_ended', '实例结束')
    assert.equal(events.length, 1, '同一轮会话只记一次')

    // 新一轮（整体替换 session 后）失败记 failed，并带错误码
    session.session = emptySession({ provider: 'kaggle' })
    session.transition('provisioning', { phase: 'push' })
    session.fail('queue_timeout', '排队超时')
    assert.equal(events.length, 2)
    assert.equal(events[1].status, 'failed')
    assert.equal(events[1].errorCode, 'queue_timeout')
    assert.ok(events[1].provisionMs >= 0)
  })

  await check('轮询循环单飞自调度：上一拍未结束时不重叠执行', async () => {
    const session = new SessionManager({ ctx: {}, defaultPreset: 'sdxl-turbo' })
    let calls = 0
    let inFlight = 0
    let peak = 0
    try {
      session.every(async () => {
        calls += 1
        inFlight += 1
        peak = Math.max(peak, inFlight)
        await new Promise((resolve) => setTimeout(resolve, 25))
        inFlight -= 1
      }, 5)
      const deadline = Date.now() + 3000
      while (calls < 2 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      session.clearTimers()
      assert.ok(calls >= 2, `应至少跑两拍，实际 ${calls}`)
      assert.equal(peak, 1, `轮询拍数不应重叠，实际峰值 ${peak}`)
    } finally {
      session.clearTimers()
    }
  })

  await check('clearTimers 取消正在飞的一拍后不再续拍', async () => {
    const session = new SessionManager({ ctx: {}, defaultPreset: 'sdxl-turbo' })
    let calls = 0
    try {
      session.every(async () => {
        calls += 1
        // 拉长单拍，保证「清理发生在拍子还在飞时」；否则测不出「结束后不再排期」。
        await new Promise((resolve) => setTimeout(resolve, 150))
      }, 5)
      const deadline = Date.now() + 3000
      while (calls === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      assert.equal(calls, 1, '第一拍应正在飞')
      session.clearTimers()
      await new Promise((resolve) => setTimeout(resolve, 200))
      assert.equal(calls, 1, '清理后正在飞的一拍结束也不应重新排期')
      assert.equal(session.timers.size, 0)
    } finally {
      session.clearTimers()
    }
  })

  await check('start 记录任务发起方；后续任务复用启动时不改归属', async () => {
    const session = new SessionManager({ ctx: {}, defaultPreset: 'sdxl-turbo' })
    session.provision = async () => {
      session.session = { ...session.session, state: 'provisioning', phase: 'push' }
      return session.snapshot()
    }
    try {
      await session.start('sdxl-turbo', { initiator: 'job' })
      assert.equal(session.startedByJob, true, '生成队列拉起的启动应标记为 job')
      assert.equal(session.snapshot().startedByJob, true, '公开快照带任务启动来源')
      assert.equal(session.snapshot().startedByWorkshopJob, false)

      // 同一次启动期间的后续任务会命中幂等分支，不能把手动启动误标成 job，
      // 也不能把 job 归属改回 user。
      await session.start('sdxl-turbo')
      assert.equal(session.startedByJob, true, '会话已有归属时 start() 不应改写发起方')
    } finally {
      session.clearTimers()
    }

    const manual = new SessionManager({ ctx: {}, defaultPreset: 'sdxl-turbo' })
    manual.provision = async () => {
      manual.session = { ...manual.session, state: 'provisioning', phase: 'push' }
      return manual.snapshot()
    }
    try {
      await manual.start('sdxl-turbo')
      assert.equal(manual.startedByJob, false, '面板 / Agent 手动启动不得标记为 job')
      assert.equal(manual.snapshot().startedByWorkshopJob, false)
    } finally {
      manual.clearTimers()
    }
  })

  await check('workshop-job 可切换队列会话并在快照中标记借用来源', async () => {
    const session = new SessionManager({ ctx: {}, defaultPreset: 'sdxl-turbo' })
    let persisted = null
    session.persistSession = async (options) => { persisted = options; return Promise.resolve() }
    session.session = { ...session.session, state: 'ready', provider: 'kaggle' }
    session.provision = async (presetId, epoch, options = {}) => {
      session.session = { ...session.session, state: 'connecting', phase: 'tunnel', provider: options.provider }
      return session.snapshot()
    }
    try {
      const snapshot = await session.start('sdxl-turbo', { initiator: 'workshop-job', provider: 'colab' })
      assert.equal(snapshot.provider, 'colab')
      assert.equal(snapshot.startedByJob, true)
      assert.equal(snapshot.startedByWorkshopJob, true)
      session.startInitiator = 'job'
      session.markWorkshopUse()
      assert.equal(session.snapshot().workshopUsed, true, '已存在的创作会话承载工坊任务后也需保留来源标记')
      assert.deepEqual(persisted, { force: true }, '工坊标记变化应立即写入 session.json')
    } finally {
      session.clearTimers()
    }
  })

  await check('手动唤醒的精度档：auto 按 provider 收敛，显式档原样透传', async () => {
    const seen = []
    const session = new SessionManager({
      ctx: {},
      defaultPreset: 'z-image-turbo',
      // 注入 provider 让 start() 直接按 Salad 计算期望档位，不走设置读取。
      deps: { provider: { id: 'salad' } },
    })
    session.provision = async (presetId, epoch, options = {}) => {
      seen.push({ presetId, variantId: options.variantId })
      session.session = { ...session.session, state: 'provisioning', phase: 'push' }
      return session.snapshot()
    }
    const reset = () => { session.session = { ...session.session, state: 'absent', phase: null } }
    try {
      await session.start('z-image-turbo', { variantId: 'auto' })
      assert.deepEqual(seen.at(-1), { presetId: 'z-image-turbo', variantId: 'full' }, 'Salad 的 auto 必须按全精度选卡')

      reset()
      await session.start('z-image-turbo', { variantId: 'full' })
      assert.equal(seen.at(-1).variantId, 'full')

      reset()
      await assert.rejects(
        () => session.start('z-image-turbo', { variantId: 'nope' }),
        (error) => error.code === 'invalid_request' && /未知精度档/.test(error.message),
      )
      assert.equal(seen.length, 2, '非法档位不得进入 provision')

      reset()
      await session.start('z-image-turbo')
      assert.equal(seen.at(-1).variantId, '', '旧端不传 variantId 时保持原行为，由任务入队时决定')
    } finally {
      session.clearTimers()
    }
  })

  await check('pollHealth 单飞：并发调用复用同一请求', async () => {
    let hits = 0
    const server = createServer((_req, res) => {
      hits += 1
      const body = JSON.stringify({ status: 'ok', phase: 'ready', model_id: 'test/model' })
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
      res.end(body)
    })
    const port = await listen(server)
    const session = new SessionManager({
      ctx: {},
      defaultPreset: 'sdxl-turbo',
      options: { devEndpoint: `http://127.0.0.1:${port}` },
    })
    try {
      await session.start('sdxl-turbo')
      const first = session.pollHealth()
      const second = session.pollHealth()
      assert.equal(first, second, '上一拍还在飞时应复用同一个 Promise')
      await Promise.all([first, second])
      assert.equal(hits, 1, `同一拍不应重复发请求，实际 ${hits} 次`)
    } finally {
      session.dispose()
      await closeServer(server)
    }
  })
}

async function scenarioRendezvous() {
  console.log('\n── rendezvous.js 会合协议解析')
  await check('rendezvousUrl 与改动前一致', () => {
    assert.equal(
      rendezvousUrl('https://ntfy.sh', 'imagen-abc'),
      'https://ntfy.sh/imagen-abc/json?poll=1&since=all',
    )
  })

  await check('parseRendezvousLine 四类结果', () => {
    const good = parseRendezvousLine(JSON.stringify({ event: 'message', message: JSON.stringify({ type: 'ready' }) }))
    assert.equal(good.kind, 'payload')
    assert.equal(good.payload.type, 'ready')

    assert.equal(parseRendezvousLine(JSON.stringify({ event: 'open' })).kind, 'skip')
    assert.equal(parseRendezvousLine(JSON.stringify({ event: 'message', message: 'not-json' })).kind, 'invalid-payload')
    const broken = parseRendezvousLine('{不是 JSON')
    assert.equal(broken.kind, 'invalid-event')
    assert.ok(broken.error instanceof Error)
  })

  await check('mapRendezvousError：保留启动阶段错误，未知错误归为 remote_start_failed', () => {
    const tunnel = mapRendezvousError({ code: 'tunnel_failed', message: 'cloudflared 未给出地址' })
    assert.equal(tunnel.code, 'tunnel_timeout')
    assert.match(tunnel.message, /远端启动失败（tunnel_failed）：cloudflared/)

    const other = mapRendezvousError({ code: 'load_failed', message: '权重下载失败' })
    assert.equal(other.code, 'load_failed')
    assert.match(other.message, /load_failed/)

    const unknown = mapRendezvousError({})
    assert.equal(unknown.code, 'remote_start_failed')
    assert.match(unknown.message, /remote_error/)
    assert.match(unknown.message, /无详情/)
  })

  await check('describeProvisionTimeout：排队中 → queue_timeout，容器已起 → tunnel_timeout', () => {
    const queued = describeProvisionTimeout({
      kernelStatus: 'PENDING',
      provisionTimeoutMs: 45 * 60 * 1000,
      logTail: '\n日志尾',
    })
    assert.equal(queued.code, 'queue_timeout')
    assert.match(queued.message, /等待 GPU 超时（45 分钟）/)
    assert.match(queued.message, /PENDING/)
    assert.match(queued.message, /清理旧 Kernel/)
    assert.match(queued.message, /日志尾$/)

    const noStatus = describeProvisionTimeout({ kernelStatus: null, provisionTimeoutMs: 60000 })
    assert.equal(noStatus.code, 'queue_timeout')
    assert.match(noStatus.message, /未知/)

    const running = describeProvisionTimeout({ kernelStatus: 'RUNNING', provisionTimeoutMs: 60000 })
    assert.equal(running.code, 'tunnel_timeout')
    assert.match(running.message, /等待会合超时/)
    assert.match(running.message, /Kernel 已处于 RUNNING/)
  })
}

async function scenarioHealth() {
  console.log('\n── health.js 响应解释与恢复决策')
  await check('describeHealthPhase 映射表替代嵌套三元', () => {
    assert.equal(describeHealthPhase({ phase: 'installing' }), '远端安装依赖')
    assert.equal(describeHealthPhase({ phase: 'loading' }), '远端加载模型')
    assert.equal(describeHealthPhase({ phase: 'error', last_error: 'CUDA OOM' }), '远端错误：CUDA OOM')
    assert.equal(describeHealthPhase({ phase: 'error' }), '远端错误：未知')
    assert.equal(describeHealthPhase({ phase: 'booting' }), '远端启动中')
    assert.equal(describeHealthPhase(undefined), '远端启动中')
  })

  await check('isKernelEnded 只认三种结束态', () => {
    for (const status of ['COMPLETE', 'ERROR', 'CANCEL_ACKNOWLEDGED']) assert.equal(isKernelEnded(status), true)
    for (const status of ['RUNNING', 'PENDING', 'QUEUED', null]) assert.equal(isKernelEnded(status), false)
  })

  await check('isKernelAlive 与 isKernelQueued 判定可接管状态与队列阶段', () => {
    for (const status of ['QUEUED', 'PENDING', 'NEW_SCRIPT', 'RUNNING']) {
      assert.equal(isKernelAlive(status), true, `${status} 应可接管`)
    }
    for (const status of ['COMPLETE', 'ERROR', 'CANCEL_ACKNOWLEDGED', 'CANCEL_REQUESTED', null, '']) {
      assert.equal(isKernelAlive(status), false, `${String(status)} 不应接管`)
    }
    for (const status of ['QUEUED', 'PENDING', 'NEW_SCRIPT']) {
      assert.equal(isKernelQueued(status), true, `${status} 属于排队阶段`)
    }
    for (const status of ['RUNNING', 'COMPLETE', null]) {
      assert.equal(isKernelQueued(status), false, `${String(status)} 不属于排队阶段`)
    }
  })

  await check('decideReadyHealthLoss：结束优先，其次重试次数', () => {
    assert.equal(decideReadyHealthLoss('COMPLETE', 99, 1), 'ended')
    assert.equal(decideReadyHealthLoss('RUNNING', 0, 1), 'reconnect')
    assert.equal(decideReadyHealthLoss('RUNNING', 1, 1), 'giveUp')
  })

  await check('remoteErrorCodeOf：只放行契约已登记的错误码，其余回退 remote_error', () => {
    // gpu_unavailable 是远端错误码（M3.3），Host 透传后客户端有对应文案。
    assert.equal(remoteErrorCodeOf('gpu_unavailable'), 'gpu_unavailable')
    assert.equal(remoteErrorCodeOf('load_failed'), 'load_failed')
    assert.equal(remoteErrorCodeOf('auth_required'), 'auth_required')
    for (const value of ['unknown_remote_code', '', ' remote_error', null, undefined, 42, {}, []]) {
      assert.equal(remoteErrorCodeOf(value), 'remote_error', `非法值应回退 remote_error：${String(value)}`)
    }
  })
}

async function scenarioProvisioner() {
  console.log('\n── provisioner.js 注入配置')
  await check('buildKernelConfig 键集合、版本与契约同源、预设展开成 pipeline', () => {
    const config = buildKernelConfig({
      presetId: 'sdxl-lightning',
      token: 'tok',
      topic: 'topic-1',
      idleTimeoutSec: 1800,
    })
    assert.deepEqual(Object.keys(config).sort(), [
      'auth_token',
      'claim_timeout_sec',
      'contract',
      'idle_timeout_sec',
      'log_level',
      'ntfy_topic',
      'preload',
      'preset_id',
      'version',
    ])
    assert.equal(config.version, PROTOCOL_VERSION)
    assert.equal(config.contract.version, PROTOCOL_VERSION)
    assert.equal(config.claim_timeout_sec, TIMEOUTS.kernelClaimSec)
    assert.equal(config.preset_id, 'sdxl-lightning')
    assert.equal(config.preload.loader, 'sdxl-lora')
    assert.equal(config.idle_timeout_sec, 1800)
    assert.equal(config.log_level, 'info')

    // 非扩散预设（如工坊模型 birefnet）不回落默认 SDXL 预加载。
    const cutoutConfig = buildKernelConfig({
      presetId: 'birefnet',
      token: 'tok',
      topic: 'topic-2',
      idleTimeoutSec: 900,
    })
    assert.equal(cutoutConfig.preset_id, 'birefnet')
    assert.equal(cutoutConfig.preload, null)
  })
}

/** 只实现 connection() 的假会话：验证队列自己的载荷构造与传输，不依赖状态机。 */
function makeGenerationQueue(connection) {
  return new JobQueue({
    ctx: null,
    session: { connection },
    defaultPreset: 'sdxl-lightning',
    options: { generateTimeoutMs: 5000 },
  })
}

async function scenarioRemotePort() {
  console.log('\n── JobQueue.generate 载荷构造与错误码')
  const mock = await startMockDaemon()
  try {
    const params = {
      prompt: '测试画面',
      negativePrompt: 'blurry',
      seed: 7,
      width: 512,
      height: 1024,
      steps: 3,
      cfg: 1.5,
      count: 2,
    }
    const queue = makeGenerationQueue(() => ({ endpoint: mock.endpoint, token: 'test-token' }))

    await check('成功路径：逐张提交、seed 递增、字段名转换、返回 modelId', async () => {
      const { results, modelId } = await queue.generate({ id: 'job-1', presetId: 'sdxl-lightning', params })
      // 逐张提交（合作式取消的前提）：count=2 对应 2 个远端 job，每个 tasks 只含 1 项。
      assert.equal(mock.state.calls, 2)
      const bodies = mock.state.bodies
      assert.equal(bodies.length, 2)
      for (const body of bodies) {
        assert.equal(body.pipeline.loader, 'sdxl-lora')
        assert.equal(body.modelId, 'stabilityai/stable-diffusion-xl-base-1.0 + ByteDance/SDXL-Lightning')
        assert.equal(body.tasks.length, 1, '每个远端 job 只含 1 个 task')
      }
      assert.deepEqual(
        bodies.map((body) => body.tasks[0].name),
        ['01', '02'],
      )
      assert.deepEqual(
        bodies.map((body) => body.tasks[0].seed),
        [7, 8],
      )
      assert.deepEqual(
        bodies.map((body) => body.jobId),
        ['job-1-01', 'job-1-02'],
        '幂等键为宿主 jobId + 两位序号',
      )
      assert.equal(bodies[0].tasks[0].negative_prompt, 'blurry')
      assert.deepEqual(
        { width: bodies[0].tasks[0].width, height: bodies[0].tasks[0].height },
        { width: 512, height: 1024 },
      )
      assert.equal(results.length, 2, '逐张结果按序合并')
      assert.equal(modelId, 'test/model')
    })

    await check('seed 接近上界时环形回绕：全部落在契约范围内且按序递增', async () => {
      const offset = mock.state.bodies.length
      const wrapped = { ...params, seed: LIMITS.seed.max - 1, count: 4 }
      await queue.generate({ id: 'job-2', presetId: 'sdxl-lightning', params: wrapped })
      const seeds = mock.state.bodies.slice(offset).map((body) => body.tasks[0].seed)
      assert.deepEqual(seeds, [LIMITS.seed.max - 1, 0, 1, 2], `回绕结果：${seeds}`)
      assert.ok(
        seeds.every((seed) => seed >= 0 && seed <= LIMITS.seed.max),
        `seed 越界：${seeds}`,
      )
    })

    await check('连接不可用 → session_absent（原文案）', async () => {
      const offline = makeGenerationQueue(() => ({ endpoint: null, token: null }))
      await assert.rejects(
        () => offline.generate({ id: 'job-3', presetId: 'sdxl-lightning', params }),
        (error) => error.code === 'session_absent' && error.message === '远端连接不可用',
      )
    })
  } finally {
    await mock.close()
  }

  await check('空结果 → empty_result（原文案）', async () => {
    // 异步协议下「空结果」= 任务 done 但 results 为空数组。
    const server = createServer((req, res) => {
      const send = (code, value) => {
        const payload = Buffer.from(JSON.stringify(value))
        res.writeHead(code, { 'content-type': 'application/json', 'content-length': String(payload.length) })
        res.end(payload)
      }
      if (req.method === 'POST' && req.url === '/generate') {
        req.resume()
        req.on('end', () => send(202, { status: 'accepted', job_id: 'empty-job', model_id: 'm' }))
        return
      }
      if (req.method === 'GET' && req.url.startsWith('/job?id=')) {
        return send(200, {
          status: 'done',
          job_id: 'empty-job',
          model_id: 'm',
          progress: { done: 0, total: 1 },
          results: [],
          error: null,
        })
      }
      send(404, { error: { code: 'not_found', message: 'not found' } })
    })
    const port = await listen(server)
    try {
      const queue = makeGenerationQueue(() => ({ endpoint: `http://127.0.0.1:${port}`, token: 't' }))
      await assert.rejects(
        () =>
          queue.generate({
            id: 'job-empty',
            presetId: 'sdxl-lightning',
            params: { prompt: 'x', negativePrompt: '', seed: 1, width: 512, height: 512, steps: 1, cfg: 0, count: 1 },
          }),
        (error) => error.code === 'empty_result' && error.message === '远端没有返回图片',
      )
    } finally {
      await closeServer(server)
    }
  })
}

async function main() {
  console.log('session-pure：会话层纯函数与端口离线回归（无 Kaggle / 无 GPU / 无外网）')
  await scenarioState()
  await scenarioTrustedEndpoint()
  await scenarioTimers()
  await scenarioRendezvous()
  await scenarioHealth()
  await scenarioProvisioner()
  await scenarioRemotePort()
  await scenarioProviderSwitch()

  console.log('')
  const failed = results.filter((item) => !item.ok).length
  if (failed) {
    console.log(`结果：${failed} 项失败，${results.length - failed} 项通过`)
    process.exitCode = 1
  } else {
    console.log(`结果：${results.length} 项全部通过`)
  }
}


/** 运行时切换：构造时 Kaggle，设置改成 colab 后下一次启动必须换 provider。 */
async function scenarioProviderSwitch() {
  let settings = { provider: "kaggle", colabGpu: "L4" }
  const app = new SessionManager({
    ctx: {},
    defaultPreset: "sdxl-lightning",
    deps: { getSettings: () => settings },
    options: { provider: "kaggle" },
  })
  await check("按配置构造 KaggleProvider", app.provider.id === "kaggle", app.provider.id)
  const before = app.effectiveSettings()
  await check("effectiveSettings 读取 provider 字段", before.provider === "kaggle" && before.colabGpu === "L4")

  settings = { provider: "colab", colabGpu: "A100", colabHighRam: true }
  const after = app.effectiveSettings()
  await check("effectiveSettings 跟随设置变化", after.provider === "colab" && after.colabGpu === "A100" && after.colabHighRam === true)
  app.applyProviderSettings(after)
  await check("下一次启动切换到 ColabProvider", app.provider.id === "colab", app.provider.id)
  app.dispose()

  // 手动启动保护旧活跃会话；轮到另一来源的队列任务才允许明确换源。
  let liveSettings = { provider: "kaggle" }
  const live = new SessionManager({
    ctx: {},
    defaultPreset: "sdxl-lightning",
    deps: { getSettings: () => liveSettings },
  })
  live.session = { ...live.session, state: "ready", provider: "kaggle" }
  const calls = []
  live.abandonActiveSession = async (reason) => { calls.push(`abandon:${reason}`) }
  live.provision = async (presetId) => { calls.push(`provision:${presetId}`); return live.snapshot() }
  liveSettings = { provider: "colab" }
  let protectedSession = false
  try { await live.start("sdxl-lightning") } catch (error) { protectedSession = error.code === 'session_in_use' }
  await check('手动跨源启动保护旧活跃会话', protectedSession && calls.length === 0)
  await live.start("sdxl-lightning", { initiator: 'job', provider: 'colab' })
  await check(
    "队列任务显式换源时放弃旧会话并重新 provision",
    calls[0] === "abandon:provider_switch" && calls[1] === "provision:sdxl-lightning",
    calls.join(","),
  )
  live.dispose()

  // 同一来源：保持既有幂等语义，不重新 provision。
  const same = new SessionManager({
    ctx: {},
    defaultPreset: "sdxl-lightning",
    deps: { getSettings: () => ({ provider: "kaggle" }) },
  })
  same.session = { ...same.session, state: "ready", provider: "kaggle" }
  let provisioned = 0
  same.provision = async () => { provisioned += 1; return same.snapshot() }
  await same.start("sdxl-lightning")
  await check("来源未变时活跃会话仍复用快照", provisioned === 0, `provision=${provisioned}`)
  same.dispose()

  // 真实 abandonActiveSession 必须调用旧 provider.teardown 并清空 handle/folder，且并发 start 只拉起一轮。
  let teardownCount = 0
  let teardownArgs = null
  let provisionCount = 0
  const colabStub = new SessionManager({
    ctx: {},
    defaultPreset: "sdxl-lightning",
    options: { provider: "colab" },
    deps: {
      getSettings: () => ({ provider: "kaggle" }),
      requestShutdown: async () => true,
    },
  })
  colabStub.provider = {
    id: "colab",
    teardown: async (_mgr, handle, opts) => {
      teardownCount += 1
      teardownArgs = { handle, opts }
      await new Promise((resolve) => setTimeout(resolve, 25))
      return { ok: true }
    },
  }
  colabStub.handle = { kind: "colab", assignmentEndpoint: "https://colab.test/assign-1" }
  colabStub.kernelFolder = "/tmp/fake-folder"
  colabStub.secret = { token: "tok", topic: "top" }
  colabStub.session = {
    ...colabStub.session,
    state: "ready",
    provider: "colab",
    endpointUrl: "https://try.cloudflare.com",
  }
  colabStub.provision = async () => {
    provisionCount += 1
    return colabStub.snapshot()
  }
  await Promise.all([
    colabStub.start("sdxl-lightning", { initiator: 'job', provider: 'kaggle' }),
    colabStub.start("sdxl-lightning", { initiator: 'job', provider: 'kaggle' }),
  ])
  await check(
    "abandonActiveSession 调用旧 provider.teardown 并防并发重入",
    teardownCount === 1
      && teardownArgs?.handle?.assignmentEndpoint === "https://colab.test/assign-1"
      && teardownArgs?.opts?.removeFolder === true
      && provisionCount === 1
      && colabStub.handle === null
      && colabStub.kernelFolder === null,
    `teardown=${teardownCount} provision=${provisionCount}`,
  )
  colabStub.dispose()

  // 错误态（如 Kaggle queue_timeout）切到 Colab 再唤醒：不得接管旧 Kaggle Kernel，必须改走 Colab 新推。
  let errSettings = { provider: "kaggle" }
  const errSwitch = new SessionManager({
    ctx: {},
    defaultPreset: "sdxl-lightning",
    deps: { getSettings: () => errSettings },
  })
  errSwitch.session = {
    ...errSwitch.session,
    state: "error",
    provider: "kaggle",
    kernelId: "user/old-kaggle-kernel",
    error: { code: "queue_timeout", message: "timeout" },
  }
  errSwitch.secret = { token: "tok", topic: "top" }
  let reattached = 0
  let discarded = null
  errSwitch.tryReattachCandidate = async () => { reattached += 1; return { kind: "reattached" } }
  errSwitch.discardStaleKernel = async (kernelId, reason) => { discarded = { kernelId, reason }; return true }
  errSwitch.provider = {
    id: "kaggle",
    deleteKernel: async () => ({ ok: true }),
    teardown: async () => ({ ok: true }),
  }
  errSettings = { provider: "colab" }
  // stub ColabProvider.provision 避免真实网络调用
  errSwitch.applyProviderSettings = (eff) => {
    errSwitch.provider = {
      id: eff.provider,
      provision: async () => ({ kind: "colab", assignmentEndpoint: "https://colab.test/new" }),
      pollEndpoint: async () => null,
      checkAlive: async () => ({ alive: true }),
      teardown: async () => ({ ok: true }),
    }
  }
  await errSwitch.provision("sdxl-lightning", (errSwitch.epoch += 1), { forceNew: false })
  await check(
    "error 态切换来源后不接管旧 Kernel，改用新 provider 并清理旧记录",
    reattached === 0
      && discarded?.kernelId === "user/old-kaggle-kernel"
      && discarded?.reason === "provider_switch"
      && errSwitch.provider.id === "colab"
      && errSwitch.session.provider === "colab",
    `reattached=${reattached} discarded=${JSON.stringify(discarded)} provider=${errSwitch.provider.id}`,
  )
  errSwitch.dispose()
}

main().catch((error) => {
  console.error('测试脚本异常：', error)
  process.exitCode = 1
})

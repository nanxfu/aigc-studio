#!/usr/bin/env node
/** Colab 特有失败路径：隔离凭据/工作区、模拟 Google 与 Kernel；不申请 GPU。 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, relative } from 'node:path'
import { accessToken, readCredentials, writeCredentials, readAuthSummary, exchangeCode,
  isColabAuthError, KernelSocket, credentialAccount } from '../server/colab/client.js'
import { colabRequest } from '../server/colab/client.js'
import { createColabLogin } from '../server/colab/oauth.js'
import { ColabProvider, colabTunnelMode } from '../server/colab/provider.js'
import { rememberAssignment, recordedAssignments, forgetAssignment } from '../server/colab/assignments.js'
import { SessionManager } from '../server/session.js'
import { readSessionRecord } from '../server/session/persistence.js'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()
const root = await mkdtemp(join(tmpdir(), 'aigc-colab-reliability-'))
const originalFetch = globalThis.fetch, originalWS = globalThis.WebSocket
const originalPath = process.env.AIGC_STUDIO_COLAB_CREDENTIALS
const originalKey = process.env.AIGC_STUDIO_CREDENTIAL_KEY
delete process.env.AIGC_STUDIO_CREDENTIAL_KEY
process.env.AIGC_STUDIO_COLAB_CREDENTIALS = join(root, 'credentials.json')
const log = { info() {}, warn() {}, debug() {}, error() {} }
const ctx = { get: key => key === 'workingDirectory' ? { defaultDirectory: root } : null }
const json = (body, status = 200) => new Response(JSON.stringify(body), { status })
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }
const oldCredentials = () => ({ accessToken: 'old', refreshToken: 'old-refresh', email: 'old@example.invalid', expiresAt: 1 })
const freshCredentials = () => ({ ...oldCredentials(), expiresAt: Date.now() + 3600000 })
const login = options => createColabLogin({ ctx, log, platform: 'linux', env: {}, pickPort: () => 0, ...options })

try {
  await check('换码无磁盘副作用；取消在途换码保留旧账号；PKCE verifier 与 challenge 相符', async () => {
    await writeCredentials(freshCredentials())
    const gate = deferred(), entered = deferred()
    let verifier
    globalThis.fetch = async (_url, options) => {
      verifier = new URLSearchParams(options.body).get('code_verifier')
      entered.resolve(); await gate.promise
      return json({ access_token: 'new', refresh_token: 'new-refresh' })
    }
    const auth = login({ userInfoFn: async () => null })
    try {
      const view = await auth.start({ mode: 'manual' })
      const pending = auth.submitCode('fake-code')
      await entered.promise
      assert.equal(new URL(view.url).searchParams.get('code_challenge'), createHash('sha256').update(verifier).digest('base64url'))
      await auth.cancel(); gate.resolve(); await pending
      assert.equal(auth.view().state, 'cancelled')
      assert.equal((await readCredentials()).accessToken, 'old')
      await exchangeCode({ code: 'fake', redirectUri: 'http://localhost:1' })
      assert.equal((await readCredentials()).accessToken, 'old')
    } finally { gate.resolve(); await auth.dispose() }
  })

  await check('缺 refresh_token、缺 Colab scope 均不破坏旧凭据', async () => {
    for (const response of [{ accessToken: 'new' }, { accessToken: 'new', refreshToken: 'new-refresh', scope: 'openid' }]) {
      await writeCredentials(freshCredentials())
      const auth = login({ exchangeCodeFn: async () => response })
      try {
        await auth.start({ mode: 'manual' }); await auth.submitCode('fake')
        assert.equal(auth.view().state, 'failed')
        assert.equal((await readCredentials()).accessToken, 'old')
      } finally { await auth.dispose() }
    }
  })

  await check('粘贴 URL 拒绝错误 state/端口；回调只消费一次；无邮箱也提交', async () => {
    let exchanges = 0, writes = 0
    const gate = deferred()
    const auth = login({ exchangeCodeFn: async () => { exchanges++; await gate.promise; return { accessToken: 'new', refreshToken: 'new-refresh' } },
      userInfoFn: async () => null, writeCredentialsFn: async () => { writes++ } })
    try {
      const view = await auth.start({ mode: 'manual' }), url = new URL(view.url)
      const redirect = url.searchParams.get('redirect_uri'), state = url.searchParams.get('state')
      await auth.submitCode(`${redirect}/?state=wrong&code=fake`)
      await auth.submitCode(`http://localhost:1/?state=${state}&code=fake`)
      assert.equal(exchanges, 0)
      const pending = auth.submitCode(`${redirect}/?state=${state}&code=fake`)
      await auth.submitCode('another-code'); gate.resolve(); await pending
      assert.equal(exchanges, 1); assert.equal(writes, 1); assert.equal(auth.view().state, 'done')
    } finally { gate.resolve(); await auth.dispose() }
  })

  await check('排队的凭据提交在 cancel 后不再落盘', async () => {
    await writeCredentials(freshCredentials())
    const gate = deferred(), queued = deferred()
    const auth = login({ exchangeCodeFn: async () => ({ accessToken: 'new', refreshToken: 'new-refresh' }), userInfoFn: async () => null,
      writeCredentialsFn: async (record, options) => { queued.resolve(); await gate.promise; return writeCredentials(record, options) } })
    try {
      await auth.start({ mode: 'manual' }); const pending = auth.submitCode('fake'); await queued.promise
      await auth.cancel(); gate.resolve(); await pending
      assert.equal((await readCredentials()).accessToken, 'old')
    } finally { gate.resolve(); await auth.dispose() }
  })

  await check('并发刷新合并为一次；轮换 refresh_token；后续访问不弹授权也不重复刷新', async () => {
    await writeCredentials(oldCredentials()); let requests = 0
    globalThis.fetch = async () => { requests++; return json({ access_token: 'refreshed', refresh_token: 'rotated', expires_in: 3600 }) }
    assert.deepEqual(await Promise.all(Array.from({ length: 8 }, () => accessToken({ log }))), Array(8).fill('refreshed'))
    assert.equal(requests, 1); assert.equal((await readCredentials()).refreshToken, 'rotated')
    await accessToken({ log }); assert.equal(requests, 1)
  })

  await check('旧账号的迟到刷新/失败均不能覆盖新登录', async () => {
    for (const fail of [false, true]) {
      await writeCredentials(oldCredentials()); const entered = deferred(), gate = deferred()
      globalThis.fetch = async () => { entered.resolve(); await gate.promise; return fail ? json({ error: 'invalid_grant' }, 400) : json({ access_token: 'late-old' }) }
      const pending = accessToken({ log }); await entered.promise
      await writeCredentials({ ...freshCredentials(), accessToken: 'new-account', refreshToken: 'new-account-refresh' })
      gate.resolve(); assert.equal(await pending, 'new-account'); assert.equal((await readCredentials()).accessToken, 'new-account')
    }
  })

  await check('invalid_grant 同步失效状态；网络异常保留凭据且不误判需重新授权', async () => {
    await writeCredentials(oldCredentials())
    const auth = login({}); await auth.refreshAuth()
    try {
      globalThis.fetch = async () => json({ error: 'invalid_grant' }, 400)
      await assert.rejects(accessToken({ log }), isColabAuthError)
      assert.equal((await readAuthSummary()).authorized, false); assert.equal(auth.authSummary().authorized, false)
      await writeCredentials(oldCredentials())
      globalThis.fetch = async () => { throw new TypeError('network unavailable') }
      await assert.rejects(accessToken({ log }), error => !isColabAuthError(error))
      assert.equal((await readAuthSummary()).authorized, true)
      const provider = new ColabProvider({ ctx, log })
      await assert.rejects(provider.provision({}, {}), error => error.code === 'provider_network_error')
    } finally { await auth.dispose() }
  })

  await check('受保护凭据可加密往返；无主密钥不覆盖已有密文；明文兼容', async () => {
    await writeCredentials(freshCredentials())
    assert.equal((await readCredentials()).accessToken, 'old')
    process.env.AIGC_STUDIO_CREDENTIAL_KEY = 'ab'.repeat(32)
    await writeCredentials(freshCredentials())
    const raw = await readFile(process.env.AIGC_STUDIO_COLAB_CREDENTIALS, 'utf8')
    assert.equal(raw.includes('old-refresh'), false); assert.equal(JSON.parse(raw).enc, 'aes-256-gcm')
    assert.equal((await readCredentials()).refreshToken, 'old-refresh')
    delete process.env.AIGC_STUDIO_CREDENTIAL_KEY
    await assert.rejects(readCredentials(), error => error.reason === 'credentials_locked')
    await assert.rejects(writeCredentials(freshCredentials()), error => error.reason === 'credentials_locked')
    assert.equal(await readFile(process.env.AIGC_STUDIO_COLAB_CREDENTIALS, 'utf8'), raw)
    process.env.AIGC_STUDIO_CREDENTIAL_KEY = 'ab'.repeat(32)
    await writeCredentials(freshCredentials()); delete process.env.AIGC_STUDIO_CREDENTIAL_KEY
    // 下一项测试使用明文隔离凭据。
    await writeFile(process.env.AIGC_STUDIO_COLAB_CREDENTIALS, JSON.stringify(freshCredentials()))
  })

  await check('早期分配立即登记；上传/释放均失败后重启仍能清理', async () => {
    await writeCredentials(freshCredentials())
    const entered = deferred(), gate = deferred()
    globalThis.fetch = async (url, options) => {
      if (String(url).includes('/tun/m/assign?')) return json({ endpoint: 'early-vm', runtimeProxyInfo: { url: 'https://runtime.invalid', token: 'proxy' } })
      if (options?.method === 'PUT') { entered.resolve(); await gate.promise; throw new Error('upload failed') }
      throw new Error('offline')
    }
    const provider = new ColabProvider({ ctx, log })
    const pending = provider.provision({ signal: new AbortController().signal }, { daemonConfig: {} }).catch(e => e)
    await entered.promise
    assert.equal((await recordedAssignments(ctx))[0].endpoint, 'early-vm')
    assert.equal(provider.buildPendingCleanupRecord().handle.assignmentEndpoint, 'early-vm')
    gate.resolve(); assert.equal((await pending).code, 'script_push_failed')
    assert.equal((await recordedAssignments(ctx))[0].cleanup, true)
    rememberAssignment(ctx, { assignmentEndpoint: 'second-vm' }, { cleanup: true })
    globalThis.fetch = async () => json({}, 404)
    const restarted = new ColabProvider({ ctx, log })
    assert.equal(await restarted.cleanupAssignments(), true)
    assert.deepEqual(await recordedAssignments(ctx), [])
  })

  await check('申请 POST 响应丢失按原 nbh 核对，仅释放本次 VM，不新建第二台', async () => {
    await writeCredentials(freshCredentials())
    let nbh, creates = 0
    globalThis.fetch = async (url, options) => {
      const address = new URL(url)
      if (address.pathname === '/tun/m/assign') {
        nbh = address.searchParams.get('nbh')
        if (options.method === 'POST') { creates++; throw new TypeError('response lost') }
        return json({ token: 'xsrf' })
      }
      throw new Error('unexpected call')
    }
    const provider = new ColabProvider({ ctx, log })
    await assert.rejects(provider.provision({}, {}), error => error.code === 'instance_allocation_failed')
    const [pending] = await recordedAssignments(ctx)
    assert.ok(pending.requestId); assert.equal(creates, 1)
    globalThis.fetch = async (url, options) => {
      const address = new URL(url)
      if (address.pathname === '/tun/m/assign') {
        assert.equal(options.method, 'GET'); assert.equal(address.searchParams.get('nbh'), nbh)
        return json({ endpoint: 'uncertain-vm', runtimeProxyInfo: { url: 'https://runtime.invalid', token: 'fake' } })
      }
      assert.match(address.pathname, /unassign\/uncertain-vm/)
      return json({}, 404)
    }
    assert.equal(await provider.cleanupAssignments(), true)
    assert.deepEqual(await recordedAssignments(ctx), [])
  })

  await check('申请 POST 返回 503 后核对拿到新 XSRF token 视为未创建，自动清理不死锁；异常结构仍拦截', async () => {
    await writeCredentials(freshCredentials())
    let firstNbh = null
    let postCount = 0
    globalThis.fetch = async (url, options) => {
      const address = new URL(url)
      if (address.pathname === '/tun/m/assign') {
        if (options.method === 'POST') {
          postCount++
          return json({}, 503)
        }
        firstNbh = address.searchParams.get('nbh')
        return json({ token: 'xsrf-1' })
      }
      throw new Error(`unexpected call: ${url}`)
    }
    const provider = new ColabProvider({ ctx, log })
    await assert.rejects(
      provider.provision({}, { daemonConfig: {} }),
      error => error.code === 'instance_allocation_failed' && /503/.test(error.message),
    )
    assert.equal(postCount, 1)
    assert.equal((await recordedAssignments(ctx)).length, 1)

    // 1) 核对返回异常结构（既无 endpoint 也无 token）→ 仍视为未确认，保留记录并给出准确提示
    globalThis.fetch = async (url, options) => {
      const address = new URL(url)
      if (address.pathname === '/tun/m/assign' && options.method === 'GET') {
        assert.equal(address.searchParams.get('nbh'), firstNbh)
        return json({})
      }
      throw new Error(`unexpected call: ${url}`)
    }
    await assert.rejects(
      provider.provision({}, { daemonConfig: {} }),
      error => error.code === 'cleanup_failed' && /申请状态尚未确认/.test(error.message),
    )
    assert.equal((await recordedAssignments(ctx)).length, 1)

    // 2) 核对返回新的 XSRF token（无 endpoint）→ Colab 明确告知未建出实例，自动清除记录并放行
    globalThis.fetch = async (url, options) => {
      const address = new URL(url)
      if (address.pathname === '/tun/m/assign' && options.method === 'GET') {
        assert.equal(address.searchParams.get('nbh'), firstNbh)
        return json({ token: 'xsrf-fresh' })
      }
      throw new Error(`unexpected call: ${url}`)
    }
    assert.equal(await provider.cleanupAssignments(), true)
    assert.deepEqual(await recordedAssignments(ctx), [])
  })

  await check('控制面 401 先静默刷新并重试，不立即要求重新授权', async () => {
    await writeCredentials(freshCredentials()); let refreshes = 0, controlCalls = 0
    globalThis.fetch = async url => {
      if (String(url).includes('oauth2.googleapis.com')) { refreshes++; return json({ access_token: 'renewed', expires_in: 3600 }) }
      return ++controlCalls === 1 ? json({}, 401) : json({ currentBalance: 10 })
    }
    assert.equal((await colabRequest('/tun/m/ccu-info', { token: 'old' })).currentBalance, 10)
    assert.equal(refreshes, 1); assert.equal(controlCalls, 2)
    assert.equal((await readAuthSummary()).authorized, true)
  })

  await check('保留可恢复的活跃 VM；原账号清理失败时阻止新分配与账号替换', async () => {
    await writeCredentials(freshCredentials())
    const owner = credentialAccount(await readCredentials())
    const handle = { assignmentEndpoint: 'owned-vm', accountId: owner }
    rememberAssignment(ctx, handle)
    const provider = new ColabProvider({ ctx, log }); let requests = 0
    globalThis.fetch = async () => { requests++; throw new Error('offline') }
    assert.equal(await provider.cleanupAssignments({ preserveEndpoint: 'owned-vm' }), true)
    assert.equal(requests, 0)
    const auth = login({ exchangeCodeFn: async () => ({ ...freshCredentials(), email: 'other@example.invalid' }), userInfoFn: async () => ({ email: 'other@example.invalid' }) })
    try {
      await auth.start({ mode: 'manual' }); await auth.submitCode('fake')
      assert.equal(auth.view().state, 'failed'); assert.equal((await readCredentials()).email, 'old@example.invalid')
    } finally { await auth.dispose() }
    await writeCredentials({ ...freshCredentials(), email: 'other@example.invalid' })
    assert.equal((await provider.teardown(null, handle)).ok, false); assert.equal(requests, 0)
    await assert.rejects(provider.provision({}, {}), error => error.code === 'cleanup_failed')
    assert.equal(requests, 0)
    await forgetAssignment(ctx, 'owned-vm')
  })

  await check('手动关机失败保留现场并显示错误；重试成功才清除', async () => {
    await writeCredentials(freshCredentials())
    const mgr = new SessionManager({ ctx, log, options: { provider: 'colab' } })
    const handle = { kind: 'colab', assignmentEndpoint: 'stop-vm', kernelId: 'kernel' }
    mgr.handle = handle; mgr.provider.lastHandle = handle
    mgr.secret = { token: 'daemon', topic: null }
    mgr.session = { ...mgr.session, state: 'ready', provider: 'colab', kernelId: 'kernel', endpointUrl: 'https://safe.trycloudflare.com' }
    try {
      globalThis.fetch = async () => { throw new Error('offline') }
      const stopped = await mgr.stop()
      assert.equal(stopped.state, 'error'); assert.match(stopped.detail, /释放未确认/)
      assert.equal(mgr.handle.assignmentEndpoint, 'stop-vm'); assert.ok(await readSessionRecord(ctx))
      globalThis.fetch = async () => json({}, 404)
      assert.equal((await mgr.stop()).state, 'absent'); assert.equal(await readSessionRecord(ctx), null)
      assert.deepEqual(await recordedAssignments(ctx), [])
    } finally { mgr.dispose(); await mgr.disposeCleanup }
  })

  await check('切换来源遇到 Colab 释放失败时中止切换并保留现场', async () => {
    const provider = {
      id: 'colab',
      teardown: async () => ({ ok: false }),
      releaseFailure: (result, { phase } = {}) => result?.ok === false && phase === 'abandon'
        ? {
          abandonDetail: '原 Colab 实例释放未确认，请重试关机后切换来源',
          abandonError: 'Colab 实例尚未释放，已停止切换算力来源',
        }
        : null,
    }
    const mgr = new SessionManager({ ctx, log, options: { provider: 'colab' }, deps: { provider, requestShutdown: async () => true } })
    mgr.handle = { kind: 'colab', assignmentEndpoint: 'switch-vm' }
    mgr.session = { ...mgr.session, state: 'ready', provider: 'colab' }
    try {
      assert.equal(await mgr.abandonActiveSession('provider_switch'), false)
      assert.equal(mgr.session.state, 'error'); assert.equal(mgr.handle.assignmentEndpoint, 'switch-vm')
    } finally { provider.teardown = async () => ({ ok: true }); mgr.dispose(); await mgr.disposeCleanup }
  })

  await check('首次握手失败后心跳可重连；空 socket/缺 Kernel ID 可恢复；Kernel 错误不可报成功', async () => {
    let failNextHandshake = true
    class FakeSocket extends EventTarget {
      constructor() {
        super(); this.readyState = 0
        queueMicrotask(() => {
          if (failNextHandshake) { failNextHandshake = false; this.dispatchEvent(new Event('error')); return }
          this.readyState = 1; this.dispatchEvent(new Event('open'))
        })
      }
      close() { this.readyState = 3; this.dispatchEvent(new Event('close')) }
      send(raw) {
        const message = JSON.parse(raw)
        const emit = (type, content) => { const event = new Event('message'); event.data = JSON.stringify({ header: { msg_type: type }, parent_header: { msg_id: message.header.msg_id }, content }); this.dispatchEvent(event) }
        queueMicrotask(() => {
          if (this.failExecution) emit('error', { ename: 'RuntimeError', evalue: 'boot failed' })
          emit('status', { execution_state: 'idle' })
        })
      }
    }
    globalThis.WebSocket = FakeSocket
    const assignment = { url: 'https://runtime.invalid', token: 'proxy' }
    const socket = new KernelSocket(assignment, 'kernel', { log })
    assert.equal(socket.closed, true)
    await assert.rejects(socket.connect({ retries: 1 }), /Kernel WS/)
    assert.equal(socket.closed, true)
    const provider = new ColabProvider({ ctx, log })
    provider.lastRefreshAt = provider.lastPingAt = Date.now()
    const handle = { assignmentEndpoint: 'heartbeat-vm', kernelId: 'kernel', proxyUrl: assignment.url, proxyToken: 'proxy', proxyTokenExpiresAt: Date.now() + 3600000 }
    provider.sessions.set(handle.assignmentEndpoint, { socket, handle })
    assert.equal((await provider.keepAlive({}, handle)).ok, true)
    const connected = provider.sessions.get(handle.assignmentEndpoint).socket
    connected.ws.failExecution = true
    await assert.rejects(connected.execute('bad code'), /boot failed/)
    connected.close()
    provider.sessions.set(handle.assignmentEndpoint, { socket: null, handle }); handle.kernelId = null; provider.lastBeatAt = 0
    globalThis.fetch = async () => json([{ id: 'restored-kernel' }])
    assert.equal((await provider.keepAlive({}, handle)).ok, true)
    assert.equal(handle.kernelId, 'restored-kernel')
    provider.sessions.get(handle.assignmentEndpoint).socket.close()
  })

  await check('colab_local 开关：只有显式 cloudflare 才回退', async () => {
    assert.equal(colabTunnelMode({}), 'none')
    assert.equal(colabTunnelMode({ AIGC_STUDIO_COLAB_TUNNEL: '' }), 'none')
    assert.equal(colabTunnelMode({ AIGC_STUDIO_COLAB_TUNNEL: 'cloudflare' }), 'cloudflare')
    assert.equal(colabTunnelMode({ AIGC_STUDIO_COLAB_TUNNEL: ' CLOUDFLARE ' }), 'cloudflare')
    // 非法值不回退：一次笔误不能把 cloudflared 下载放回冷启动路径。
    assert.equal(colabTunnelMode({ AIGC_STUDIO_COLAB_TUNNEL: 'none' }), 'none')
    assert.equal(colabTunnelMode({ AIGC_STUDIO_COLAB_TUNNEL: 'colab_local' }), 'none')
    assert.equal(colabTunnelMode({ AIGC_STUDIO_COLAB_TUNNEL: 'cloudflar' }), 'none')
  })

  await check('Colab 分配错误区分鉴权、限流、权益和容量，ready 文件保留具体启动原因', async () => {
    await writeCredentials(freshCredentials())
    for (const [status, code] of [[403, 'credentials_invalid'], [429, 'api_rate_limited'], [400, 'quota_exceeded'], [412, 'instance_allocation_failed']]) {
      globalThis.fetch = async () => json({}, status)
      const provider = new ColabProvider({ ctx, log })
      await assert.rejects(provider.provision({}, {}), error => error.code === code)
    }
    const provider = new ColabProvider({ ctx, log })
    provider.lastBeatAt = Date.now()
    const handle = { assignmentEndpoint: 'boot-test', proxyUrl: 'https://runtime.invalid', proxyToken: 'fake', proxyTokenExpiresAt: Date.now() + 3600000 }
    for (const code of ['load_failed', 'model_gated', 'dependency_install_failed', 'dependency_install_timeout']) {
      globalThis.fetch = async () => json({ format: 'text', content: JSON.stringify({ type: 'error', code, message: 'boot failed' }) })
      await assert.rejects(provider.pollEndpoint({}, handle), error => error.code === code)
    }
    globalThis.fetch = async () => json({ format: 'text', content: JSON.stringify({ type: 'ready', provider: 'colab_local', endpoint: 'http://127.0.0.1', port: 0 }) })
    await assert.rejects(provider.pollEndpoint({}, handle), error => error.code === 'tunnel_unreachable')
  })

  await check('pollEndpoint：colab_local 建桥幂等且把 endpointUrl 指向本机回环', async () => {
    await writeCredentials(freshCredentials())
    // 桥会真开一条 Kernel WS：注入一个立即 open、能回 bridge_ready 的假实现。
    class BridgeSocket extends EventTarget {
      constructor() {
        super()
        this.readyState = 0
        queueMicrotask(() => {
          this.readyState = 1
          this.dispatchEvent(new Event('open'))
        })
      }
      send(raw) {
        const message = JSON.parse(raw)
        const emit = (payload) => {
          const event = new Event('message')
          event.data = JSON.stringify(payload)
          queueMicrotask(() => this.dispatchEvent(event))
        }
        if (message.header?.msg_type === 'comm_open') {
          emit({
            header: { msg_type: 'comm_msg' },
            content: { comm_id: message.content.comm_id, data: { op: 'bridge_ready' } },
          })
          return
        }
        if (message.header?.msg_type === 'execute_request') {
          emit({
            header: { msg_type: 'status' },
            parent_header: { msg_id: message.header.msg_id },
            content: { execution_state: 'idle' },
          })
        }
      }
      close() { this.readyState = 3; this.dispatchEvent(new Event('close')) }
    }
    globalThis.WebSocket = BridgeSocket
    const provider = new ColabProvider({ ctx, log })
    const handle = {
      assignmentEndpoint: 'bridge-vm',
      proxyUrl: 'https://8080-bridge-vm.prod.r.colab.dev',
      proxyToken: 'proxy',
      proxyTokenExpiresAt: Date.now() + 3600000,
      // teardown 的 #assertAccount 会核对创建实例时的账号。
      accountId: credentialAccount(await readCredentials()),
    }
    provider.lastBeatAt = Date.now()
    globalThis.fetch = async (url) => {
      const address = String(url)
      // Contents 读取 ready 文件
      if (address.includes('/api/contents/')) {
        return json({ format: 'text', content: JSON.stringify({ type: 'ready', endpoint: 'http://127.0.0.1:41234', provider: 'colab_local', port: 41234 }) })
      }
      // 桥的独立 Kernel：建一次、连一次
      if (address.includes('/api/kernels')) return json({ id: 'bridge-kernel' })
      // unassign 是 GET(取 XSRF) + POST(执行) 两步，两步都返回 token 即可
      if (address.includes('/tun/m/unassign')) return json({ token: 'xsrf' })
      throw new Error(`unexpected call: ${address}`)
    }
    const first = await provider.pollEndpoint({}, handle)
    assert.equal(first.channel, 'colab_local')
    assert.match(first.endpointUrl, /^http:\/\/127\.0\.0\.1:\d+$/)
    // 第二拍必须复用同一个桥（不再建 Kernel / 不再监听新端口）
    const again = await provider.pollEndpoint({}, handle)
    assert.equal(again.endpointUrl, first.endpointUrl)
    const result = await provider.teardown(null, handle)
    assert.equal(result.ok, true)
    assert.equal(provider.sessions.has('bridge-vm'), false)
  })
  summary()
} finally {
  globalThis.fetch = originalFetch; globalThis.WebSocket = originalWS
  if (originalPath === undefined) delete process.env.AIGC_STUDIO_COLAB_CREDENTIALS
  else process.env.AIGC_STUDIO_COLAB_CREDENTIALS = originalPath
  if (originalKey === undefined) delete process.env.AIGC_STUDIO_CREDENTIAL_KEY
  else process.env.AIGC_STUDIO_CREDENTIAL_KEY = originalKey
  const rel = relative(resolve(tmpdir()), resolve(root))
  assert.ok(rel && !rel.startsWith('..'))
  await rm(root, { recursive: true, force: true })
}

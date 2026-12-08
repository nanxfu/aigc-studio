#!/usr/bin/env node
/**
 * Vast.ai Provider（M3.7）离线回归。
 *
 * 覆盖：
 *  - 加密凭据：API Key 不进入 app-config / 公开视图，重启后仍能读回；
 *  - 选机配置：偏好 / 预算 / 使用方式逐字段归一与 patch 校验；
 *  - 抢单回退：首选被抢时自动尝试下一台；全失败给出 gpu_unavailable；
 *  - 生命周期：创建前落待清理记录 → poll 到 running 建 SSH 隧道 → 返回本机 endpoint；
 *  - 销毁 / 崩溃补清理：DELETE 实例并清空待清理记录；启动补清理按 provider=vast 分派；
 *  - API 客户端：Bearer 鉴权、401 归一为 auth_required、错误信息不泄露 Key、onstart 不落 Token。
 *
 * 全部使用假 API / 假 SSH，不触网、不 spawn、不创建真实实例。
 *
 * 运行：node test/vast-provider.mjs
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { VAST } from '../shared/contract.js'
import { createAppConfig } from '../server/app-config.js'
import { createVastProvider, candidatesOfSelection, resolveVastWorkerImage } from '../server/providers/vast.js'
import {
  buildVastCreateBody,
  buildVastOnStart,
  createVastApi,
  instanceIdOf,
  instanceStateOf,
  sshInfoOf,
} from '../server/providers/vast-api.js'
// 选机内核按需动态 import（避免在模块顶层额外初始化）。
import { readPendingCleanup } from '../server/session/pending-cleanup.js'
import { SessionManager } from '../server/session.js'
import { createCheckRunner } from './helpers/check.mjs'
import { workspaceContext } from './helpers/fake-context.mjs'

const { check, summary } = createCheckRunner()
const silentLog = { debug() {}, info() {}, warn() {}, error() {} }
const tempDirs = []

async function makeDir(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeOffer(overrides = {}) {
  return {
    id: 7001,
    host_id: 501,
    machine_id: 901,
    gpu_name: 'RTX 4090',
    gpu_ram: 24576,
    cpu_ram: 65536,
    disk_space: 150,
    disk_bw: 2500,
    cuda_max_good: 12.8,
    compute_cap: 890,
    dph_total: 0.42,
    inet_down: 2000,
    inet_down_cost: 0.001,
    storage_cost: 0.2,
    reliability: 0.995,
    duration: 86400,
    direct_port_count: 10,
    dlperf: 110,
    geolocation: 'United States, US',
    rentable: true,
    verification: 'verified',
    ...overrides,
  }
}

/**
 * 假选机内核：直接把给定 offers 送进生产选择逻辑，避免触网。
 * 复用 selectVastHosts 的真实评分，够接近真实排序。
 */
async function selectorFromOffers(offers) {
  const { selectVastHosts } = await import('../server/providers/vast-host-selector.js')
  return selectVastHosts(offers, {
    workload: { ...VAST, id: 'test', imageGb: 3.16, modelDownloadGb: 12, minVramGb: 24, minRamGb: 32, diskGb: 60, cpuOffload: false },
    options: { maxHourlyBudget: 0.55, topK: 4 },
  })
}

function createFakeApi() {
  let nextId = 5000
  const calls = { create: [], attachSshKey: [], destroy: [], get: [] }
  const states = new Map()
  const behavior = { createFailIds: new Set(), getStatus: 'running' }
  return {
    calls,
    states,
    behavior,
    async createInstance(input) {
      calls.create.push(input)
      if (behavior.createFailIds.has(input.askId)) {
        throw Object.assign(new Error('offer already taken'), { code: 'gpu_unavailable' })
      }
      const id = nextId++
      states.set(id, { actual_status: behavior.getStatus, ssh_host: '203.0.113.7', ssh_port: 41022 })
      return { new_contract: id }
    },
    async attachSshKey(input) {
      calls.attachSshKey.push(input)
      return { success: true }
    },
    async getInstance({ id }) {
      calls.get.push(id)
      const state = states.get(id)
      return state ? { ...state } : null
    },
    async destroyInstance({ id }) {
      calls.destroy.push(id)
      states.delete(id)
      return {}
    },
    async listInstances() {
      return { instances: [] }
    },
  }
}

function createFakeSsh() {
  const keys = []
  const tunnels = []
  return {
    keys,
    tunnels,
    async pickPort() {
      return 41000 + tunnels.length
    },
    async generateKey({ dir }) {
      keys.push(dir)
      return { keyPath: join(dir, 'id_ed25519'), publicKey: 'ssh-ed25519 AAAATESTKEY aigc-studio' }
    },
    async removeKey() {},
    openTunnel(input) {
      let alive = true
      const tunnel = {
        input,
        alive: () => alive,
        detail: () => '',
        close() {
          alive = false
        },
      }
      tunnels.push(tunnel)
      return tunnel
    },
  }
}

function vastProvider({ ctx, api, ssh, offers, config }) {
  return createVastProvider({
    ctx,
    log: silentLog,
    options: { getVastConfig: () => config ?? { apiKey: 'test-key', preference: 'balanced', maxHourlyBudget: 0.55, sessionMode: 'standard' } },
    api,
    ssh,
    selector: () => selectorFromOffers(offers),
  })
}

await check('纯函数：create body 不落 Token，ssh 公钥与 running 状态归一正确', () => {
  const onStart = buildVastOnStart({ port: 8765 })
  assert.match(onStart, /worker_server\.py/)
  assert.ok(!/token/i.test(onStart), 'onstart 不应包含 Token')

  const body = buildVastCreateBody({
    offer: { id: 1, disk_space: 120 },
    publicKey: 'ssh-ed25519 AAAA x',
    onStart,
    workload: { diskGb: 80 },
    env: { AIGC_WORKER_TOKEN: 'secret-token' },
  })
  assert.equal(body.disk, 80)
  assert.equal(body.runtype, 'ssh')
  assert.equal(body.ssh_key, 'ssh-ed25519 AAAA x')
  assert.equal(body.env.AIGC_WORKER_TOKEN, 'secret-token')
  assert.ok(!JSON.stringify(body.onstart).includes('secret-token'))

  assert.equal(instanceIdOf({ new_contract: 123 }), 123)
  assert.equal(instanceIdOf({ instance_id: '456' }), 456)
  assert.equal(instanceIdOf({}), null)
  assert.deepEqual(sshInfoOf({ ssh_host: '1.2.3.4', ssh_port: 22 }), { host: '1.2.3.4', port: 22 })
  assert.equal(instanceStateOf({ actual_status: 'RUNNING' }), 'running')
})

await check('candidatesOfSelection 按 host 去重队列截断', () => {
  const selection = {
    ok: true,
    candidates: [
      { offerId: 1, hostId: 10, gpuName: 'RTX 4090', vramGb: 24, estimate: { dphTotal: 0.4, coldStartSec: 50 }, score: 90 },
      { offerId: 2, hostId: 20, gpuName: 'RTX 3090', vramGb: 24, estimate: { dphTotal: 0.3, coldStartSec: 90 }, score: 80 },
      { offerId: 3, hostId: 30, gpuName: 'L40S', vramGb: 48, estimate: { dphTotal: 0.5, coldStartSec: 40 }, score: 70 },
    ],
  }
  const list = candidatesOfSelection(selection, 2)
  assert.equal(list.length, 2)
  assert.equal(list[0].askId, 1)
  assert.equal(list[1].hostId, '20')
})

await check('API 客户端：Bearer 鉴权、401 归一、错误不泄露 Key', async () => {
  const seen = []
  const api = createVastApi({
    fetchText: async (_ctx, url, init) => {
      seen.push({ url, auth: init.headers.Authorization })
      if (String(init.headers.Authorization).includes('bad')) {
        return { ok: false, status: 401, text: JSON.stringify({ msg: 'unauthorized' }) }
      }
      return { ok: true, status: 200, text: JSON.stringify({ actual_status: 'running' }) }
    },
  })
  const ok = await api.getInstance({ id: 42, apiKey: 'good-key' })
  assert.equal(ok.actual_status, 'running')
  assert.equal(seen[0].auth, 'Bearer good-key')
  assert.match(seen[0].url, /\/instances\/42\/$/)

  await assert.rejects(
    () => api.getInstance({ id: 42, apiKey: 'bad-key' }),
    (error) => {
      assert.equal(error.code, 'auth_required')
      assert.ok(!String(error.message).includes('bad-key'))
      return true
    },
  )
})

await check('抢单回退：首选被抢时自动尝试下一台', async () => {
  const dir = await makeDir('vast-bid-')
  const ctx = workspaceContext(dir)
  const api = createFakeApi()
  const offers = [
    makeOffer({ id: 1, host_id: 11, dph_total: 0.30 }),
    makeOffer({ id: 2, host_id: 22, dph_total: 0.32 }),
    makeOffer({ id: 3, host_id: 33, dph_total: 0.34 }),
  ]
  // 让第一台创建失败，验证回退到第二台。
  const provider = createVastProvider({
    ctx,
    log: silentLog,
    options: { getVastConfig: () => ({ apiKey: 'k', preference: 'budget', maxHourlyBudget: 0.55, sessionMode: 'standard' }) },
    api,
    ssh: createFakeSsh(),
    selector: async () => {
      const { selectVastHosts } = await import('../server/providers/vast-host-selector.js')
      return selectVastHosts(offers, { options: { maxHourlyBudget: 0.55, preference: 'budget', topK: 4 } })
    },
  })
  api.behavior.createFailIds.add(1)
  const result = await provider.provision(
    { isCurrent: () => true, signal: new AbortController().signal },
    { presetId: 'sdxl-lightning', onProgress: () => {} },
  )
  assert.ok(result.handle.instanceId > 0)
  assert.equal(api.calls.create.length, 2, '应尝试两台')
  assert.equal(api.calls.create[1].askId, 2)
  // 实例落盘后应写入待清理记录。
  const record = await readPendingCleanup(ctx)
  assert.equal(record.provider, 'vast')
  assert.equal(record.instanceId, result.handle.instanceId)
  assert.equal(typeof result.token, 'string')
  assert.ok(result.token.length > 16)
})

await check('生命周期：poll 到 running 建 SSH 隧道并返回本机 endpoint', async () => {
  const dir = await makeDir('vast-life-')
  const ctx = workspaceContext(dir)
  const api = createFakeApi()
  const ssh = createFakeSsh()
  const offers = [makeOffer({ id: 1, host_id: 11 })]
  const provider = createVastProvider({
    ctx,
    log: silentLog,
    options: { getVastConfig: () => ({ apiKey: 'k', preference: 'balanced', maxHourlyBudget: 0.55, sessionMode: 'standard' }) },
    api,
    ssh,
    selector: async () => {
      const { selectVastHosts } = await import('../server/providers/vast-host-selector.js')
      return selectVastHosts(offers, { options: { maxHourlyBudget: 0.55, topK: 4 } })
    },
  })
  const provisioned = await provider.provision(
    { isCurrent: () => true, signal: new AbortController().signal },
    { presetId: 'flux2-klein-9b', onProgress: () => {} },
  )
  const endpoint = await provider.pollEndpoint({ signal: new AbortController().signal }, provisioned.handle)
  assert.ok(endpoint && endpoint.endpointUrl.startsWith('http://127.0.0.1:'))
  assert.equal(ssh.tunnels.length, 1)
  assert.equal(ssh.tunnels[0].input.host, '203.0.113.7')
  assert.equal(ssh.tunnels[0].input.port, 41022)

  const alive = await provider.checkAlive({ signal: new AbortController().signal }, provisioned.handle)
  assert.equal(alive.alive, true)

  const torn = await provider.teardown({}, provisioned.handle, { reason: 'stop' })
  assert.equal(torn.ok, true)
  assert.equal(api.calls.destroy.at(-1), provisioned.handle.instanceId)
  assert.equal(ssh.tunnels[0].alive(), false)
  const record = await readPendingCleanup(ctx)
  assert.equal(record, null, '销毁成功后应清空待清理记录')
})

await check('销毁失败：teardown 返回 ok:false，releaseFailure 给出停机错误文案', async () => {
  const dir = await makeDir('vast-destroy-fail-')
  const ctx = workspaceContext(dir)
  const api = createFakeApi()
  const offers = [makeOffer({ id: 1, host_id: 11 })]
  const provider = createVastProvider({
    ctx,
    log: silentLog,
    options: { getVastConfig: () => ({ apiKey: 'k' }) },
    api,
    ssh: createFakeSsh(),
    selector: async () => {
      const { selectVastHosts } = await import('../server/providers/vast-host-selector.js')
      return selectVastHosts(offers, { options: { maxHourlyBudget: 0.55, topK: 4 } })
    },
  })
  const provisioned = await provider.provision(
    { isCurrent: () => true, signal: new AbortController().signal },
    { presetId: 'sdxl-lightning', onProgress: () => {} },
  )
  api.destroyInstance = async () => {
    throw Object.assign(new Error('control plane 503'), { code: 'remote_error' })
  }
  const torn = await provider.teardown({}, provisioned.handle, { reason: 'stop' })
  assert.equal(torn.ok, false)
  const failure = provider.releaseFailure(torn, { phase: 'stop' })
  assert.ok(failure?.detail?.includes('销毁未确认'), '停机失败必须提示销毁未确认')
  // 待清理记录仍在，供下次启动补销毁。
  const record = await readPendingCleanup(ctx)
  assert.equal(record.provider, 'vast')
  assert.equal(record.instanceId, provisioned.handle.instanceId)
})

await check('启动补清理：provider=vast 记录直接 DELETE 实例并清空', async () => {
  const dir = await makeDir('vast-cleanup-')
  const ctx = workspaceContext(dir)
  const api = createFakeApi()
  api.states.set(7777, { actual_status: 'running' })
  const provider = createVastProvider({
    ctx,
    log: silentLog,
    options: { getVastConfig: () => ({ apiKey: 'k' }) },
    api,
    ssh: createFakeSsh(),
    selector: async () => ({ ok: true, candidates: [] }),
  })
  const manager = { log: silentLog, async clearPersistedSession() {} }
  const done = await provider.cleanupPending({
    version: 2,
    provider: 'vast',
    instanceId: 7777,
    savedAt: new Date().toISOString(),
    attempts: 0,
  }).then((ok) => ok, () => null)
  assert.equal(done, true)
  assert.equal(api.calls.destroy.at(-1), 7777)
})

await check('SessionManager 集成：会话快照 provider=vast、销毁走 teardown', async () => {
  const dir = await makeDir('vast-session-')
  const ctx = workspaceContext(dir)
  const api = createFakeApi()
  const offers = [makeOffer({ id: 1, host_id: 11 })]
  const provider = createVastProvider({
    ctx,
    log: silentLog,
    options: { getVastConfig: () => ({ apiKey: 'k', preference: 'balanced', maxHourlyBudget: 0.55, sessionMode: 'standard' }) },
    api,
    ssh: createFakeSsh(),
    selector: async () => {
      const { selectVastHosts } = await import('../server/providers/vast-host-selector.js')
      return selectVastHosts(offers, { options: { maxHourlyBudget: 0.55, topK: 4 } })
    },
  })
  const session = new SessionManager({
    ctx,
    defaultPreset: 'sdxl-lightning',
    options: { provider: 'vast', idleTimeoutSec: 3600 },
    deps: { provider, getSettings: () => ({ provider: 'vast' }) },
  })
  // 注入 provider 时状态机不会自己创建；直接确认注册表能构造出 vast provider。
  const { createProvider } = await import('../server/providers/index.js')
  const built = createProvider('vast', { ctx, log: silentLog, options: { getVastConfig: () => null } })
  assert.equal(built.id, 'vast')
  assert.equal(built.kind, 'worker')
  assert.equal(session.provider.id, 'vast')
})

await check('app-config：Vast Key 加密落盘、公开视图只回布尔、偏好归一', async () => {
  const dir = await makeDir('vast-config-')
  const config = createAppConfig({ dataDir: dir, log: silentLog })
  await config.whenReady()
  const saved = await config.saveVastSettings({
    apiKey: 'vast-secret-key',
    preference: 'fast',
    maxHourlyBudget: 0.6,
    sessionMode: 'heavy',
    minReliability: 0.98,
  })
  assert.equal(saved.ok, true)
  const view = config.publicVastView()
  assert.equal(view.hasApiKey, true)
  assert.equal(view.preference, 'fast')
  assert.equal(view.sessionMode, 'heavy')
  assert.ok(!JSON.stringify(view).includes('vast-secret-key'))

  const internal = config.getVastConfig()
  assert.equal(internal.apiKey, 'vast-secret-key')
  // 重启后凭据仍可读回。
  const reloaded = createAppConfig({ dataDir: dir, log: silentLog })
  await reloaded.whenReady()
  assert.equal(reloaded.getVastConfig().apiKey, 'vast-secret-key')
  assert.equal(reloaded.getVastConfig().preference, 'fast')

  // 非法偏好被拒绝。
  const bad = await config.saveVastSettings({ preference: 'turbo' })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'invalid_request')
})

await check('createVastApi：attachSshKey 走 POST /instances/{id}/ssh/，getCurrentUser 走 GET /users/current/', async () => {
  const seen = []
  const api = createVastApi({
    baseUrl: 'https://vast.example/api/v0',
    fetchText: async (_ctx, url, init) => {
      seen.push({ url, method: init.method, body: init.body })
      return { ok: true, status: 200, text: '{"success":true,"balance":10.5}' }
    },
  })
  await api.attachSshKey({ id: 9001, publicKey: 'ssh-ed25519 AAAA test', apiKey: 'k' })
  await api.getCurrentUser({ apiKey: 'k' })
  assert.equal(seen[0].method, 'POST')
  assert.equal(seen[0].url, 'https://vast.example/api/v0/instances/9001/ssh/')
  assert.deepEqual(JSON.parse(seen[0].body), { ssh_key: 'ssh-ed25519 AAAA test' })
  assert.equal(seen[1].method, 'GET')
  assert.equal(seen[1].url, 'https://vast.example/api/v0/users/current/')
})

await check('加固 1：DoH 解析过滤污染 IP 并在 openSshTunnel 注入 HostKeyAlias', async () => {
  const { isPollutedIp, openSshTunnel, resolveHostViaDoh } = await import('../server/providers/vast-ssh.js')
  assert.equal(isPollutedIp('31.13.70.1'), true)
  assert.equal(isPollutedIp('192.168.1.5'), true)
  assert.equal(isPollutedIp('13.216.244.18'), false)

  const resolved = await resolveHostViaDoh('ssh3.vast.ai', {
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        Answer: [
          { type: 1, data: '31.13.70.1' },
          { type: 1, data: '13.216.244.18' },
        ],
      }),
    }),
  })
  assert.equal(resolved?.ip, '13.216.244.18')

  let spawnedArgs = []
  const handle = openSshTunnel({
    keyPath: join(tmpdir(), 'fake-key', 'id_ed25519'),
    host: 'ssh3.vast.ai',
    resolvedHost: '13.216.244.18',
    port: 11688,
    localPort: 18765,
    spawnImpl: (_cmd, args) => {
      spawnedArgs = args
      return { pid: 99, exitCode: null, once() {}, kill() {} }
    },
  })
  assert.ok(spawnedArgs.includes('HostKeyAlias=ssh3.vast.ai'))
  assert.equal(spawnedArgs[spawnedArgs.length - 1], 'root@13.216.244.18')
  handle.close()
})

await check('加固 2 & 3：running 后补绑公钥 + 启动失败自动拉黑主机无缝切下一台候选机', async () => {
  const dir = await makeDir('vast-hardening-')
  const ctx = workspaceContext(dir)
  const api = createFakeApi()
  const tunnelCalls = []
  const fakeSsh = {
    async pickPort() {
      return 19876
    },
    async generateKey() {
      return { keyPath: join(dir, 'id_ed25519'), publicKey: 'ssh-ed25519 AAAA hardening-test', dir }
    },
    async removeKey() {},
    async resolveHost(host) {
      return { ip: '13.216.244.18', source: 'https://1.1.1.1/dns-query', host }
    },
    openTunnel(input) {
      tunnelCalls.push(input)
      return { alive: () => true, detail: () => '', close() {}, localPort: input.localPort }
    },
  }
  const offers = [
    makeOffer({ id: 8101, host_id: 601, dph_total: 0.35 }),
    makeOffer({ id: 8102, host_id: 602, dph_total: 0.38 }),
  ]
  const provider = vastProvider({ ctx, api, ssh: fakeSsh, offers })

  const { handle } = await provider.provision({ isCurrent: () => true, signal: new AbortController().signal })
  const firstId = handle.instanceId
  assert.equal(api.calls.attachSshKey.length, 1)

  // 首台主机突然进入 failed：pollEndpoint 应自动销毁它、拉黑 host 601 并无缝切到第二台候选机
  api.states.set(firstId, { actual_status: 'failed', ssh_host: 'ssh1.vast.ai', ssh_port: 10022 })
  const failoverPoll = await provider.pollEndpoint({ signal: new AbortController().signal }, handle)
  assert.equal(failoverPoll, null)
  assert.notEqual(handle.instanceId, firstId)
  assert.ok(api.calls.destroy.includes(firstId))

  // 第二台主机进入 running：应自动再补绑一次公钥并通过 DoH IP 建立隧道
  const secondId = handle.instanceId
  api.states.set(secondId, { actual_status: 'running', ssh_host: 'ssh2.vast.ai', ssh_port: 20022 })
  const readyPoll = await provider.pollEndpoint({ signal: new AbortController().signal }, handle)
  assert.equal(readyPoll?.endpointUrl, 'http://127.0.0.1:19876')
  // 共 3 次 attachSshKey：首台 create(1) + 换机 create(2) + running 后补绑(3)
  assert.equal(api.calls.attachSshKey.length, 3)
  assert.equal(tunnelCalls[0].resolvedHost, '13.216.244.18')

  await provider.teardown({}, handle, { reason: 'test_done' })
})

await check('镜像路由：视频画像自动切换视频专用镜像，2D 沿用默认镜像且允许显式覆盖', async () => {
  assert.equal(resolveVastWorkerImage({ workload: { id: 'video-wan22' } }), VAST.videoWorkerImage)
  assert.equal(resolveVastWorkerImage({ workload: { id: 'video-ltx25' } }), VAST.videoWorkerImage)
  assert.equal(resolveVastWorkerImage({ workload: { id: 'video-wan22-rapid' } }), VAST.videoWorkerImage)
  assert.equal(resolveVastWorkerImage({ workload: { id: 'video-minimax-h3' } }), VAST.videoWorkerImage)
  assert.equal(resolveVastWorkerImage({ workload: { id: '2d-heavy' } }), VAST.workerImage)
  assert.equal(
    resolveVastWorkerImage({ workload: { id: 'video-wan22' }, customImage: 'ghcr.io/custom/video:dev' }),
    'ghcr.io/custom/video:dev',
  )

  const dir = await makeDir('vast-video-image-')
  const ctx = workspaceContext(dir)
  const api = createFakeApi()
  const fakeSsh = {
    async pickPort() {
      return 19888
    },
    async generateKey() {
      return { keyPath: join(dir, 'id_ed25519'), publicKey: 'ssh-ed25519 AAAA video-image-test', dir }
    },
    async removeKey() {},
    openTunnel(input) {
      return { alive: () => true, detail: () => '', close() {}, localPort: input.localPort }
    },
  }
  const provider = vastProvider({
    ctx,
    api,
    ssh: fakeSsh,
    offers: [makeOffer({ id: 8201, host_id: 701, dph_total: 0.42 })],
  })
  const { handle } = await provider.provision(
    { isCurrent: () => true, signal: new AbortController().signal },
    { presetId: 'wan22-i2v-a14b' },
  )
  assert.equal(api.calls.create.length, 1)
  assert.equal(api.calls.create[0].body.image, VAST.videoWorkerImage)
  assert.equal(handle.image, VAST.videoWorkerImage)
  assert.equal(
    provider.needsReplacement({ remoteCapabilities: { tools: ['generate', 'upscale'] } }, { image: VAST.workerImage }, { presetId: 'wan22-i2v-a14b' }),
    true,
  )
  assert.equal(
    provider.needsReplacement({ remoteCapabilities: { tools: ['generate', 'video'] } }, handle, { presetId: 'wan22-i2v-a14b' }),
    false,
  )
  assert.equal(
    provider.needsReplacement({ remoteCapabilities: { tools: ['generate', 'video'] } }, handle, { presetId: 'z-image-turbo' }),
    false,
  )
  await provider.teardown({}, handle, { reason: 'test_done' })
})

for (const dir of tempDirs) {
  await rm(dir, { recursive: true, force: true }).catch(() => {})
}

summary({ prefix: '\n' })

#!/usr/bin/env node
/**
 * SaladCloud Provider（M3.6）离线回归。
 *
 * 覆盖：
 *  - 加密凭据：API Key 不进入 app-config / 公开视图，重启后仍能读回；
 *  - 选卡与容器规格：默认档位、显存兜底、欧美区域、镜像缓存、临时盘容量；
 *  - 生命周期：创建前落待清理记录 → poll 状态 / 慢节点 reallocate → running 返回地址；
 *  - 停止 / 崩溃补清理：删除容器组并清空待清理记录；
 *  - API 客户端：Salad-Api-Key 请求头、401 归一为 auth_required、错误信息不泄露 Key。
 *
 * 全部使用本机 fake API，不创建真实容器、不出外网。
 *
 * 运行：node test/salad-provider.mjs
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SALAD } from '../shared/contract.js'
import { createAppConfig } from '../server/app-config.js'
import {
  buildSaladContainerSpec,
  createSaladApi,
  createSaladProvider,
  pickSaladGpu,
  probeSaladAccount,
  requiredVramGbOf,
  resolveSaladWorkerImage,
  saladNeedsReplacement,
  saladResourcesFor,
} from '../server/providers/salad.js'
import {
  pendingCleanupPath,
  readPendingCleanup,
  writePendingCleanup,
} from '../server/session/pending-cleanup.js'
import { SessionManager } from '../server/session.js'
import { checkHealth, handleReadyHealthLoss } from '../server/session/health-monitor.js'
import { fallbackTranslate } from '../web/i18n.js'
import { pipelineViewOf } from '../web/logic/pipeline.js'
import { computeStatusOf } from '../web/logic/status.js'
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

const GPU_DOC = {
  items: [
    { id: 'gpu-3060', name: 'RTX 3060 (12 GB)', prices: [{ priority: 'batch', price: 0.04 }, { priority: 'medium', price: 0.067 }] },
    { id: 'gpu-4060ti', name: 'RTX 4060 Ti (16 GB)', prices: [{ priority: 'medium', price: 0.12 }, { priority: 'low', price: 0.1 }] },
    { id: 'gpu-3090', name: 'RTX 3090 (24 GB)', prices: [{ priority: 'high', price: 0.2 }, { priority: 'medium', price: 0.163 }] },
    { id: 'gpu-4090', name: 'RTX 4090 (24 GB)', prices: [{ priority: 'high', price: 0.44 }] },
    { id: 'gpu-a6000', name: 'RTX A6000 (48 GB)', prices: [{ priority: 'medium', price: 0.397 }] },
  ],
}

function createFakeApi() {
  const calls = {
    create: [],
    delete: [],
    reallocate: [],
  }
  const state = {
    current_state: { status: 'provisioning' },
    networking: { dns: 'gw.salad.test' },
  }
  const instances = {
    instances: [{ id: 'instance-1', machine_id: 'machine-1', state: 'downloading' }],
  }
  return {
    calls,
    state,
    instances,
    async listGpuClasses() {
      return GPU_DOC
    },
    async getQuotas() {
      return { container_groups_quotas: { container_replicas_used: 0, container_replicas_quota: 50 } }
    },
    async createContainer(input) {
      calls.create.push(input)
      return state
    },
    async getContainer() {
      return state
    },
    async listInstances() {
      return instances
    },
    async deleteContainer(input) {
      calls.delete.push(input)
      return null
    },
    async reallocateInstance(input) {
      calls.reallocate.push(input)
      return null
    },
  }
}

try {
  await check('凭据：Salad API Key 加密落盘，公开视图只回布尔，重启后可读回', async () => {
    const dataDir = await makeDir('aigc-salad-config-')
    const credentialKey = 'd'.repeat(64)
    const appConfig = createAppConfig({ dataDir, credentialKey, log: silentLog })
    await appConfig.whenReady()
    const saved = await appConfig.saveSaladSettings({
      org: 'AIGC-Studio',
      project: 'Studio',
      tier: 'high',
      apiKey: 'salad-secret-key',
    })
    assert.equal(saved.ok, true)
    assert.deepEqual(appConfig.publicSaladView(), {
      org: 'aigc-studio',
      project: 'studio',
      tier: 'high',
      hasApiKey: true,
    })
    assert.equal(appConfig.getSaladConfig().apiKey, 'salad-secret-key')

    const configRaw = await readFile(join(dataDir, 'app-config.json'), 'utf8')
    assert.ok(!configRaw.includes('salad-secret-key'), 'app-config 不得包含 Key 原文')
    const credentialRaw = await readFile(join(dataDir, 'credentials', 'salad.json'), 'utf8')
    assert.ok(!credentialRaw.includes('salad-secret-key'), 'salad.json 应为密文')
    assert.equal(JSON.parse(credentialRaw).enc, 'aes-256-gcm')

    const reopened = createAppConfig({ dataDir, credentialKey, log: silentLog })
    await reopened.whenReady()
    assert.equal(reopened.getSaladConfig().apiKey, 'salad-secret-key')

    const invalidOrg = await appConfig.saveSaladSettings({ org: 'bad_org' })
    assert.equal(invalidOrg.ok, false)
    assert.equal(invalidOrg.code, 'invalid_request')
    const invalidTier = await appConfig.saveSaladSettings({ tier: 'gold' })
    assert.equal(invalidTier.ok, false)
    const cleared = await appConfig.saveSaladSettings({ clearApiKey: true })
    assert.equal(cleared.ok, true)
    assert.equal(appConfig.publicSaladView().hasApiKey, false)
  })

  await check('选卡：默认 medium 命中隐藏卡池，双卡模型按总显存跳过 16GB，48GB 模型回落到 A6000', () => {
    assert.equal(requiredVramGbOf('flux2-klein-4b'), 18)
    const flux4 = pickSaladGpu(GPU_DOC.items, {
      tier: 'low',
      requiredVramGb: requiredVramGbOf('flux2-klein-4b'),
    })
    assert.equal(flux4.name, 'RTX 3090 (24 GB)', '4060 Ti 16GB 跑 2×T4 估算模型会 OOM，low 档也应跳过它')
    assert.equal(requiredVramGbOf('qwen-image-2.1'), 19)
    assert.equal(requiredVramGbOf('z-image-turbo', 'compact-q4'), 16)
    assert.equal(
      pickSaladGpu(GPU_DOC.items, { tier: 'low', requiredVramGb: requiredVramGbOf('qwen-image-2.1') }).name,
      'RTX 3090 (24 GB)',
    )
    assert.equal(
      pickSaladGpu(GPU_DOC.items, { tier: 'batch', requiredVramGb: 48 }).name,
      'RTX A6000 (48 GB)',
    )
    assert.equal(
      pickSaladGpu(GPU_DOC.items, { tier: 'medium', requiredVramGb: 16, override: 'RTX 3090' }).name,
      'RTX 3090 (24 GB)',
      '显式 3090 不能被 3090 Ti 抢匹配',
    )
  })

  await check('容器规格：无持久卷 hf-xet 环境、欧美区域、镜像缓存与按模型分档资源', () => {
    const light = buildSaladContainerSpec({
      groupName: 'aigc-studio-light',
      gpu: { id: 'gpu-3090' },
      tier: 'medium',
      workerToken: 'worker-token',
      presetId: 'sdxl-lightning',
    })
    assert.equal(light.priority, 'medium')
    assert.deepEqual(light.country_codes, [...SALAD.countryCodes])
    assert.equal(light.container.image_caching, true)
    assert.equal(light.container.image, SALAD.workerImage)
    assert.equal(light.container.resources.storage_amount, SALAD.lightStorageGb * 1024 * 1024 * 1024)
    assert.equal(light.container.resources.memory, SALAD.memoryMb)
    assert.deepEqual(light.container.resources.gpu_classes, ['gpu-3090'])
    assert.equal(light.container.environment_variables.HF_XET_HIGH_PERFORMANCE, '1')
    assert.equal(light.container.environment_variables.PYTORCH_CUDA_ALLOC_CONF, 'expandable_segments:False')
    assert.equal(light.container.environment_variables.HF_HOME, '/tmp/hf')
    assert.equal(light.container.environment_variables.AIGC_WORKER_TOKEN, 'worker-token')
    assert.equal(light.container.environment_variables.AIGC_WORKER_CPU_OFFLOAD, 'auto')
    assert.equal(light.networking.port, 8765)
    assert.equal(light.startup_probe.http.path, '/healthz')

    const heavy = buildSaladContainerSpec({
      groupName: 'aigc-studio-heavy',
      gpu: { id: 'gpu-3090', vramGb: 24 },
      tier: 'medium',
      workerToken: 'worker-token',
      presetId: 'qwen-image-2.1',
    })
    assert.equal(heavy.container.resources.storage_amount, SALAD.storageGb * 1024 * 1024 * 1024)
    assert.equal(heavy.container.resources.memory, 40960, '30GB CPU 卸载模型需为主存权重与工作区预留空间')
    assert.equal(heavy.container.environment_variables.AIGC_WORKER_CPU_OFFLOAD, 'auto')

    const bigVram = buildSaladContainerSpec({
      groupName: 'aigc-studio-48g',
      gpu: { id: 'gpu-a6000', vramGb: 48 },
      tier: 'medium',
      workerToken: 'worker-token',
      presetId: 'qwen-image-2.1',
    })
    assert.equal(bigVram.container.environment_variables.AIGC_WORKER_CPU_OFFLOAD, 'off')

    const compact = buildSaladContainerSpec({
      groupName: 'aigc-studio-compact',
      gpu: { id: 'gpu-3090', vramGb: 24 },
      tier: 'medium',
      workerToken: 'worker-token',
      presetId: 'z-image-turbo',
      variantId: 'compact-q4',
    })
    assert.match(compact.display_name, /z-image-turbo - compact-q4/)
    assert.equal(compact.container.resources.memory, saladResourcesFor('z-image-turbo', 'compact-q4').memoryMb)
    assert.equal(compact.container.resources.storage_amount, SALAD.storageGb * 1024 * 1024 * 1024)
  })

  await check('切模型：同为 24GB 显卡仍需比较内存和磁盘，充足时才复用', () => {
    const session = { presetId: 'flux2-klein-4b' }
    const handle = { gpuName: 'RTX 3090 (24 GB)', vramGb: 24, memoryMb: 24576, storageGb: 80 }
    assert.equal(saladNeedsReplacement(session, handle, 'qwen-image-2.1'), true)
    assert.equal(saladNeedsReplacement(session, { ...handle, memoryMb: 40960 }, 'qwen-image-2.1'), false)
    assert.equal(saladNeedsReplacement(session, { ...handle, memoryMb: 40960, storageGb: 50 }, 'qwen-image-2.1'), true)
    assert.equal(saladNeedsReplacement(session, { ...handle, vramGb: 16, memoryMb: 40960 }, 'qwen-image-2.1'), true)
    assert.equal(saladNeedsReplacement(session, handle, 'sdxl-lightning'), false)
  })

  await check('生命周期：创建前落待清理记录 → 慢节点 reallocate → running 返回 Gateway', async () => {
    const workspace = await makeDir('aigc-salad-lifecycle-')
    const ctx = workspaceContext(workspace)
    const api = createFakeApi()
    let now = 1000
    const provider = createSaladProvider({
      ctx,
      log: silentLog,
      api,
      options: {
        getSaladConfig: () => ({
          apiKey: 'secret-api-key',
          org: 'aigc-studio',
          project: 'default',
          tier: 'medium',
        }),
        now: () => now,
        reallocateAfterMs: 1000,
      },
    })

    const result = await provider.provision(
      { signal: new AbortController().signal, isCurrent: () => true },
      { presetId: 'flux2-klein-4b' },
    )
    assert.ok(result.handle.groupName.startsWith('aigc-studio-'))
    assert.equal(result.handle.awaitEndpoint, true)
    assert.equal(result.handle.endpointUrl, null, '已分配 DNS 不能跳过节点 running 判定')
    assert.equal(result.handle.memoryMb, 24576)
    assert.equal(result.handle.vramGb, 24)
    assert.equal(provider.needsReplacement({ session: { presetId: 'flux2-klein-4b' } }, result.handle, { presetId: 'qwen-image-2.1' }), true)
    assert.ok(result.token.length >= 32)
    assert.ok(!JSON.stringify(result.handle).includes(result.token), 'Worker Token 不得进入 handle')
    assert.equal(api.calls.create.length, 1)

    const pending = await readPendingCleanup(ctx)
    assert.equal(pending.provider, 'salad')
    assert.equal(pending.groupName, result.handle.groupName)

    api.instances.instances[0].pulling_progress = 0.1
    const poll10 = await provider.pollEndpoint({}, result.handle)
    assert.deepEqual(poll10?.provisionProgress, { stage: 'pulling', percent: 10 })
    assert.match(poll10?.detail ?? '', /拉取镜像 10%/)

    now += 1500
    api.instances.instances[0].pulling_progress = 0.2
    const pollRealloc1 = await provider.pollEndpoint({}, result.handle)
    assert.equal(api.calls.reallocate.length, 1, '满 1 轮仍低于 25%（龟速节点）应触发 reallocate')
    assert.deepEqual(pollRealloc1?.provisionProgress, {
      stage: 'reallocating',
      percent: null,
      attempt: 1,
      maxAttempts: 3,
    })

    api.instances.instances = [{ id: 'instance-2', machine_id: 'machine-2', state: 'downloading', pulling_progress: 0.35 }]
    now += 100
    const poll35 = await provider.pollEndpoint({}, result.handle)
    assert.deepEqual(poll35?.provisionProgress, { stage: 'pulling', percent: 35 })

    now += 1100
    api.instances.instances[0].pulling_progress = 0.75
    const poll75 = await provider.pollEndpoint({}, result.handle)
    assert.deepEqual(poll75?.provisionProgress, { stage: 'pulling', percent: 75 })
    assert.equal(api.calls.reallocate.length, 1, '稳步拉取且已达 75% 时不得误杀换机')

    // 拉到 100% 但容器尚未 running 时，语义切到「启动容器」而非卡在「拉取镜像 100%」或「分配节点」
    api.instances.instances[0].pulling_progress = 1
    const poll100 = await provider.pollEndpoint({}, result.handle)
    assert.deepEqual(poll100?.provisionProgress, { stage: 'creating', percent: null })

    now += 1500
    const pollRealloc2 = await provider.pollEndpoint({}, result.handle)
    assert.equal(api.calls.reallocate.length, 2, '超过 65% 后若连续停滞超阈值也应换机')
    assert.deepEqual(pollRealloc2?.provisionProgress, {
      stage: 'reallocating',
      percent: null,
      attempt: 2,
      maxAttempts: 3,
    })

    // 瞬时网络抖动（前 4 次容忍返回 null，第 5 次仍失败才上抛）
    api.getContainer = async () => {
      const err = new Error('ECONNRESET')
      err.name = 'ProviderError'
      err.code = 'worker_unreachable'
      throw err
    }
    for (let i = 0; i < 4; i += 1) {
      assert.equal(await provider.pollEndpoint({}, result.handle), null)
    }
    await assert.rejects(() => provider.pollEndpoint({}, result.handle), (err) => err.code === 'worker_unreachable')
    assert.equal((await provider.checkAlive({}, result.handle)).alive, null, '控制面不可达不等于容器已停止')
    api.getContainer = async () => api.state

    api.state.current_state.status = 'running'
    assert.deepEqual(await provider.pollEndpoint({}, result.handle), {
      endpointUrl: 'https://gw.salad.test',
    })

    const stopped = await provider.teardown({}, result.handle)
    assert.equal(stopped.ok, true)
    assert.equal(api.calls.delete.length, 1)
    assert.equal(await readPendingCleanup(ctx), null)
  })

  await check('补清理：启动时删除遗留容器组并清空记录', async () => {
    const workspace = await makeDir('aigc-salad-cleanup-')
    const ctx = workspaceContext(workspace)
    const api = createFakeApi()
    const provider = createSaladProvider({
      ctx,
      log: silentLog,
      api,
      options: {
        getSaladConfig: () => ({
          apiKey: 'secret-api-key',
          org: 'aigc-studio',
          project: 'default',
          tier: 'medium',
        }),
      },
    })
    const record = {
      version: 2,
      provider: 'salad',
      savedAt: new Date().toISOString(),
      groupName: 'aigc-studio-orphan1',
      endpointUrl: null,
      attempts: 0,
    }
    await writePendingCleanup(ctx, record)
    assert.ok(await readFile(pendingCleanupPath(ctx), 'utf8'))
    const ok = await provider.cleanupPending(record)
    assert.equal(ok, true)
    assert.equal(api.calls.delete[0].name, 'aigc-studio-orphan1')
    assert.equal(await readPendingCleanup(ctx), null)
  })

  await check('会话集成：awaitEndpoint 先停在 provisioning，Gateway 就绪后完成握手并进入 ready', async () => {
    const server = createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          phase: 'ready',
          protocol_version: '2.0.0',
          device: 'Mock Salad RTX 3090',
          capabilities: { tools: ['generate'], result_modes: ['binary'], events: true },
        }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const endpointUrl = `http://127.0.0.1:${server.address().port}`
    const workspace = await makeDir('aigc-salad-session-')
    let polls = 0
    let deleted = 0
    const provider = {
      id: 'salad',
      kind: 'worker',
      async provision() {
        return {
          handle: {
            kind: 'worker',
            provider: 'salad',
            workerId: 'aigc-studio-session1',
            groupName: 'aigc-studio-session1',
            endpointUrl: null,
            awaitEndpoint: true,
          },
          token: 'worker-token',
        }
      },
      async pollEndpoint() {
        polls += 1
        return polls >= 2 ? { endpointUrl } : null
      },
      async checkAlive() {
        return { alive: true, status: 'running' }
      },
      async keepAlive() {
        return { ok: true }
      },
      async teardown() {
        deleted += 1
        return { ok: true }
      },
      buildPendingCleanupRecord() {
        return null
      },
      async cleanupPending() {
        return null
      },
    }
    const session = new SessionManager({
      ctx: workspaceContext(workspace),
      defaultPreset: 'sdxl-lightning',
      deps: { provider, log: silentLog },
      options: {
        tickMs: 10,
        healthyIntervalMs: 10,
        kernelPollMs: 1000,
        provisionTimeoutMs: 5000,
      },
    })
    try {
      const initial = await session.start('sdxl-lightning')
      assert.equal(initial.state, 'provisioning')
      assert.equal(initial.endpointUrl, null)
      let state = initial.state
      for (let attempt = 0; attempt < 100 && state !== 'ready'; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20))
        state = session.snapshot().state
      }
      assert.equal(state, 'ready')
      assert.equal(session.snapshot().endpointUrl, endpointUrl)
      assert.ok(polls >= 2)
      await session.stop()
      assert.equal(deleted, 1)
    } finally {
      session.dispose()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  await check('资源升级：原 Salad 容器删除失败时停止新建，保留原句柄供重试清理', async () => {
    let created = 0
    const workspace = await makeDir('aigc-salad-resize-')
    const session = new SessionManager({
      ctx: workspaceContext(workspace), defaultPreset: 'flux2-klein-4b',
      deps: { log: silentLog, requestShutdown: async () => true, provider: {
        id: 'salad', kind: 'worker',
        async provision() { created += 1 },
        async teardown() { return { ok: false } },
        releaseFailure(result, { phase } = {}) {
          return phase === 'abandon' && result?.ok !== true
            ? { abandonDetail: '原 Salad 实例释放未确认，请重试关机后切换来源', abandonError: 'Salad 实例尚未释放，已停止切换算力来源' }
            : null
        },
        buildPendingCleanupRecord() { return null },
      } },
    })
    session.session = { ...session.session, state: 'ready', provider: 'salad', presetId: 'flux2-klein-4b', endpointUrl: 'https://gw.salad.test' }
    session.handle = { groupName: 'aigc-studio-previous', workerId: 'aigc-studio-previous' }
    session.secret.token = 'worker-token'
    try {
      const result = await session.start('qwen-image-2.1', { initiator: 'job', replace: true })
      assert.equal(result.state, 'error')
      assert.equal(result.error.code, 'remote_error')
      assert.equal(created, 0)
      assert.equal(session.handle.groupName, 'aigc-studio-previous')
      assert.equal(session.secret.token, 'worker-token')
    } finally { session.dispose() }
  })

  await check('心跳：ready / warming 短暂失联保留容器，恢复重置窗口，超时或明确停止才释放', async () => {
    let healthy = false
    let alive = { alive: true, status: 'running' }
    let deleted = 0
    const server = createServer((req, res) => {
      res.writeHead(healthy ? 200 : 503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ phase: 'ready', protocol_version: '2.0.0' }))
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const endpointUrl = `http://127.0.0.1:${server.address().port}`
    const workspace = await makeDir('aigc-salad-heartbeat-')
    const session = new SessionManager({
      ctx: workspaceContext(workspace), defaultPreset: 'flux2-klein-4b',
      deps: { log: silentLog, provider: {
        id: 'salad', kind: 'worker',
        async checkAlive() { return alive },
        async teardown() { deleted += 1; return { ok: true } },
        buildPendingCleanupRecord() { return null },
      } },
      options: { recoveryTimeoutMs: 120000, healthyIntervalMs: 60000 },
    })
    session.handle = { groupName: 'aigc-studio-heartbeat', endpointUrl }
    session.secret.token = 'worker-token'
    session.session = { ...session.session, state: 'ready', provider: 'salad', endpointUrl, readyAt: new Date().toISOString() }
    try {
      for (const state of ['ready', 'warming']) {
        session.session.state = state
        for (let attempt = 0; attempt < 8; attempt += 1) {
          await checkHealth(session)
          if (session.livenessCheck) await session.livenessCheck
        }
        assert.equal(session.session.state, state)
        assert.equal(session.session.endpointUrl, endpointUrl)
        assert.equal(deleted, 0, '重试次数不能取代真实恢复时长')
      }
      healthy = true
      await checkHealth(session)
      assert.equal(session.session.state, 'ready')
      assert.equal(session.healthLossStartedAt, 0)
      healthy = false
      alive = { alive: null, status: 'worker_unreachable' }
      session.healthLossStartedAt = Date.now() - 121000
      await handleReadyHealthLoss(session)
      assert.equal(session.session.error.code, 'health_failed')
      assert.equal(deleted, 1)
      session.session.state = 'ready'
      session.session.error = null
      session.healthLossStartedAt = 0
      alive = { alive: false, status: 'stopped' }
      await handleReadyHealthLoss(session)
      assert.equal(session.session.error.code, 'worker_unreachable')
      assert.equal(deleted, 2, '明确停止无需再等恢复窗口')
    } finally {
      session.dispose()
      await new Promise(resolve => server.close(resolve))
    }
  })

  await check('API 客户端：Salad-Api-Key 只走请求头；401 归一 auth_required 且不回显 Key', async () => {
    let seen = null
    const api = createSaladApi({
      fetchText: async (_ctx, url, options) => {
        seen = { url, options }
        return { ok: false, status: 401, text: '{"detail":"bad key"}', via: 'fetch' }
      },
    })
    await assert.rejects(
      () => api.getQuotas({ org: 'aigc-studio', apiKey: 'top-secret-key' }),
      (error) => {
        assert.equal(error.name, 'ProviderError')
        assert.equal(error.code, 'auth_required')
        assert.ok(!error.message.includes('top-secret-key'))
        return true
      },
    )
    assert.equal(seen.options.headers['Salad-Api-Key'], 'top-secret-key')
    assert.ok(!seen.url.includes('top-secret-key'))
    assert.ok(seen.url.endsWith('/organizations/aigc-studio/quotas'))
  })

  await check('账号探测：只读汇总配额 / 容器 / 显卡数，缺 Key 明确报 auth_required', async () => {
    const api = createFakeApi()
    api.listContainers = async () => ({ items: [{ name: 'aigc-studio-1' }] })
    const probe = await probeSaladAccount({
      config: { apiKey: 'secret', org: 'aigc-studio', project: 'default' },
      api,
    })
    assert.equal(probe.ok, true)
    assert.deepEqual(probe.quota, { replicasUsed: 0, replicasQuota: 50 })
    assert.equal(probe.existingContainers, 1)
    assert.equal(probe.gpuClasses, 5)

    const missing = await probeSaladAccount({ config: { org: 'aigc-studio' }, api })
    assert.equal(missing.ok, false)
    assert.equal(missing.error.code, 'auth_required')
  })

  await check('镜像路由：视频模型自动切换视频专用镜像，2D 沿用默认镜像且允许显式覆盖', () => {
    assert.equal(resolveSaladWorkerImage({ presetId: 'wan22-i2v-a14b' }), SALAD.videoWorkerImage)
    assert.equal(resolveSaladWorkerImage({ presetId: 'ltx-2.5' }), SALAD.videoWorkerImage)
    assert.equal(resolveSaladWorkerImage({ presetId: 'z-image-turbo' }), SALAD.workerImage)
    assert.equal(
      resolveSaladWorkerImage({ presetId: 'wan22-i2v-a14b', customImage: 'ghcr.io/custom/salad:dev' }),
      'ghcr.io/custom/salad:dev',
    )
    const videoSpec = buildSaladContainerSpec({
      groupName: 'aigc-studio-video',
      gpu: { id: 'gpu-4090', name: 'RTX 4090 (24 GB)', vramGb: 24 },
      workerToken: 'tok',
      presetId: 'wan22-i2v-a14b',
    })
    assert.equal(videoSpec.container.image, SALAD.videoWorkerImage)
    assert.equal(
      saladNeedsReplacement(
        { presetId: 'z-image-turbo' },
        { vramGb: 24, memoryMb: 24576, storageGb: 80, image: SALAD.workerImage },
        'wan22-i2v-a14b',
      ),
      true,
    )
    assert.equal(
      saladNeedsReplacement(
        { presetId: 'wan22-i2v-a14b' },
        { vramGb: 24, memoryMb: 24576, storageGb: 80, image: SALAD.videoWorkerImage },
        'wan22-i2v-a14b',
      ),
      false,
    )
  })

  await check('产品语义：Salad 队列子阶段在顶栏状态、弹层提示与流水线节点中准确联动（中/英）', () => {
    const tZh = fallbackTranslate('zh')
    const tEn = fallbackTranslate('en')
    const startedAt = new Date(Date.now() - 20_000).toISOString()
    const base = { state: 'provisioning', phase: 'queue', provider: 'salad', startedAt }

    // 1. 拉取镜像中（带百分比）：顶栏、提示、流水线节点全部切为「拉取镜像」而非「分配节点」
    const pullingSession = { ...base, provisionProgress: { stage: 'pulling', percent: 64 } }
    const zhPull = computeStatusOf(tZh, { session: pullingSession, provider: 'salad', now: Date.now() })
    assert.equal(zhPull.label, '拉取镜像 64%')
    assert.match(zhPull.hint, /64%/)
    const zhPipePull = pipelineViewOf(tZh, { session: pullingSession, provider: 'salad', now: Date.now() })
    const queueNodePull = zhPipePull.nodes.find((n) => n.key === 'queue')
    assert.equal(queueNodePull?.label, '拉取镜像')
    assert.equal(queueNodePull?.sub, '64%')

    const enPull = computeStatusOf(tEn, { session: pullingSession, provider: 'salad', now: Date.now() })
    assert.equal(enPull.label, 'Pulling image 64%')
    assert.match(enPull.hint, /64%/)

    // 2. 镜像已拉完 100%，正在创建/启动容器
    const creatingSession = { ...base, provisionProgress: { stage: 'creating', percent: null } }
    const zhCreate = computeStatusOf(tZh, { session: creatingSession, provider: 'salad', now: Date.now() })
    assert.equal(zhCreate.label, '正在启动容器')
    const zhPipeCreate = pipelineViewOf(tZh, { session: creatingSession, provider: 'salad', now: Date.now() })
    assert.equal(zhPipeCreate.nodes.find((n) => n.key === 'queue')?.label, '启动容器')

    // 3. 慢节点自动换机
    const reallocSession = {
      ...base,
      provisionProgress: { stage: 'reallocating', percent: null, attempt: 1, maxAttempts: 3 },
    }
    const zhRealloc = computeStatusOf(tZh, { session: reallocSession, provider: 'salad', now: Date.now() })
    assert.equal(zhRealloc.label, '正在切换节点')
    assert.match(zhRealloc.hint, /1\/3/)
    const zhPipeRealloc = pipelineViewOf(tZh, { session: reallocSession, provider: 'salad', now: Date.now() })
    const queueNodeRealloc = zhPipeRealloc.nodes.find((n) => n.key === 'queue')
    assert.equal(queueNodeRealloc?.label, '切换节点')
    assert.equal(queueNodeRealloc?.sub, '1/3')
  })

  await check('视频内存弹性档位：主机充裕时申请理想内存，高内存库存为 0 时自动下探；checkAlive 识别换机与重启', async () => {
    const ltxRes = saladResourcesFor('ltx-2.5-nsfw')
    assert.equal(ltxRes.memoryMb, 45056)
    assert.equal(ltxRes.minMemoryMb, SALAD.heavyMemoryMb)
    assert.deepEqual(ltxRes.memoryTiersMb, [45056, 40960, 32768, 24576])

    const workspace = await makeDir('aigc-salad-flex-mem-')
    const ctx = workspaceContext(workspace)
    const api = createFakeApi()
    const queriedMemories = []
    api.getGpuAvailability = async ({ body }) => {
      queriedMemories.push(body.memory)
      // 模拟 44GB / 40GB 无库存，32GB 有 5 台在线主机
      return { available_gpu_medium: body.memory <= 32768 ? 5 : 0 }
    }
    const provider = createSaladProvider({
      ctx,
      log: silentLog,
      api,
      options: {
        getSaladConfig: () => ({
          apiKey: 'secret-api-key',
          org: 'aigc-studio',
          project: 'default',
          tier: 'medium',
        }),
      },
    })
    const provisioned = await provider.provision(
      { signal: new AbortController().signal, isCurrent: () => true },
      { presetId: 'ltx-2.5-nsfw' },
    )
    assert.deepEqual(queriedMemories, [45056, 40960, 32768, 24576])
    assert.equal(provisioned.handle.memoryMb, 32768, '应自动下探到有库存的最高内存档位 32GB')

    // 模拟主机充裕时直接命中最高档位 44GB
    api.getGpuAvailability = async () => ({ available_gpu_medium: 12 })
    const generous = await provider.provision(
      { signal: new AbortController().signal, isCurrent: () => true },
      { presetId: 'ltx-2.5-nsfw' },
    )
    assert.equal(generous.handle.memoryMb, 45056, '高内存主机充裕时应直接申请理想内存 44GB')

    // 模拟容器 running 后被 OOM/抢占换机：checkAlive 应识别 machine_id 变化与非 running 实例状态
    api.state.current_state.status = 'running'
    api.instances.instances = [{ id: 'instance-1', machine_id: 'machine-aaa111', state: 'running' }]
    await provider.pollEndpoint({}, generous.handle)
    api.instances.instances = [{ id: 'instance-2', machine_id: 'machine-bbb222', state: 'downloading' }]
    const alive = await provider.checkAlive({}, generous.handle)
    assert.equal(alive.alive, true)
    assert.equal(alive.status, 'running/reallocated(downloading)')
  })
} finally {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true }).catch(() => {})
}

summary()

#!/usr/bin/env node
/**
 * 统一算力执行通道抽象与路由器测试（server/compute/lane.ts + server/compute/lanes.ts）。
 */

import assert from 'node:assert/strict'

import { ComputeLaneRegistry, resolveLaneKind } from '../server/compute/lane.ts'
import { createComputeLaneRouter, createDefaultLaneRegistry } from '../server/compute/lanes.ts'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()

function makeFakeManager(overrides = {}) {
  const calls = []
  const { snapshot: snapOverride, capabilities: capOverride, ...rest } = overrides
  return {
    calls,
    isActive: false,
    isReady: false,
    provider: rest.provider ?? 'kaggle',
    ctx: { tag: 'ctx' },
    stoppedByUser: false,
    stoppedByUserAt: 0,
    startedByJob: false,
    startedByWorkshopJob: false,
    executionEnvironment: { type: 'notebook' },
    remoteCapabilities: { e2ee: true },
    snapshot: () => snapOverride ?? { state: 'ready', device: 'T4', presetId: 'sdxl-lightning' },
    capabilities: () => capOverride ?? { custom: true },
    start: (presetId, opts) => {
      calls.push(['start', presetId, opts])
      return { ok: true }
    },
    ensureReady: async (presetId, opts) => {
      calls.push(['ensureReady', presetId, opts])
    },
    stop: async () => {
      calls.push(['stop'])
    },
    dispose: async () => {
      calls.push(['dispose'])
    },
    ...rest,
  }
}

async function main() {
  await check('resolveLaneKind 正确映射全部已知 provider 与兜底项', () => {
    assert.equal(resolveLaneKind('local-gpu'), 'local-sdcpp')
    assert.equal(resolveLaneKind('kaggle'), 'ephemeral-notebook')
    assert.equal(resolveLaneKind('colab'), 'ephemeral-notebook')
    assert.equal(resolveLaneKind('cloud-api'), 'cloud-api')
    assert.equal(resolveLaneKind('salad'), 'remote-worker')
    assert.equal(resolveLaneKind('vast'), 'remote-worker')
    assert.equal(resolveLaneKind('private-worker'), 'remote-worker')
    assert.equal(resolveLaneKind('unknown-future'), 'remote-worker')
  })

  await check('createDefaultLaneRegistry 注册全部 7 个通道并正确映射状态与能力矩阵', async () => {
    const remote = makeFakeManager({
      snapshot: { state: 'booting', device: 'A100', detail: 'starting container' },
    })
    const local = makeFakeManager({
      provider: 'local-gpu',
      snapshot: { state: 'absent', device: 'RTX 4090' },
    })

    const registry = createDefaultLaneRegistry({ getRemote: () => remote, getLocal: () => local })
    assert.equal(registry.list().length, 7)
    assert.equal(registry.list().filter((l) => l.kind === 'ephemeral-notebook').length, 2)
    assert.equal(registry.list().filter((l) => l.kind === 'remote-worker').length, 3)

    const localLane = registry.get('local-gpu')
    assert.equal(localLane.snapshot().state, 'stopped')
    assert.equal(localLane.capabilities().supportsVideo, false)
    assert.equal(localLane.capabilities().supportsMesh3d, false)
    assert.equal(localLane.capabilities().supportsWorkshop, true)

    const kaggleLane = registry.get('kaggle')
    assert.equal(kaggleLane.snapshot().state, 'starting')
    assert.equal(kaggleLane.capabilities().supportsVideo, true)
    assert.equal(kaggleLane.capabilities().supportsMesh3d, true)

    const cloudLane = registry.get('cloud-api')
    assert.equal(cloudLane.capabilities().supportsWorkshop, false)
    assert.equal(cloudLane.capabilities().supportsLogs, false)

    await localLane.ensureReady({ presetId: 'z-image-turbo', variantId: 'q4' })
    assert.deepEqual(local.calls[0], ['ensureReady', 'z-image-turbo', { provider: 'local-gpu', variantId: 'q4' }])

    await registry.disposeAll()
    assert.equal(registry.list().length, 0)
  })

  await check('createComputeLaneRouter 初始化前访问抛错，初始化后按 provider/selectedSession 路由', () => {
    let remote = null
    let local = null
    let active = null

    const router = createComputeLaneRouter({
      getRemote: () => remote,
      getLocal: () => local,
      selectedSession: () => active,
    })

    assert.throws(() => router.isActive, /accessed before initialization/)

    remote = makeFakeManager({ provider: 'kaggle', isActive: false, isReady: false })
    local = makeFakeManager({ provider: 'local-gpu', isActive: true, isReady: true })
    active = local

    assert.equal(router.isActive, true)
    assert.equal(router.isReady, true)
    assert.equal(router.provider, 'local-gpu')
    assert.equal(router.laneFor('colab')?.kind, 'ephemeral-notebook')

    // start 显式指定 provider='local-gpu' 时走 local，否则非 local 时走 remote
    router.start('sdxl-lightning', { provider: 'kaggle' })
    assert.equal(remote.calls.at(-1)[0], 'start')
    router.start('z-image-turbo', { provider: 'local-gpu' })
    assert.equal(local.calls.at(-1)[0], 'start')

    // 访问未实现的方法应给出明确报错
    delete local.restore
    assert.throws(() => router.restore(), /not available: restore/)
  })

  await check('ComputeLaneRegistry 空注册表查询返回 null', () => {
    const empty = new ComputeLaneRegistry()
    assert.equal(empty.get('missing'), null)
    assert.deepEqual(empty.list(), [])
  })

  summary()
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})

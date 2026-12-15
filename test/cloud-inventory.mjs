/**
 * 云端付费算力控制面账本（Cloud Inventory）与退出保护单测。
 *
 * 覆盖：
 *  1. SaladCloud / Vast.ai 受管资源过滤与计费态判定；
 *  2. 本地会话因 503 进入 error 后，云端仍在计费时 `isSessionActive` 仍为 true；
 *  3. 控制面同步失败时不清空已知运行中实例，并标记 `unverifiedProviders`；
 *  4. `destroyResource` / `destroyAll` 走控制面删除并二次复核；
 *  5. Salad 手动停机失败时 `releaseFailure({ phase: 'stop' })` 不再静默放行。
 */

import assert from 'node:assert/strict'

import {
  createCloudInventory,
  normalizeSaladContainers,
  normalizeVastInstances,
} from '../server/cloud-inventory.js'
import { createSaladProvider } from '../server/providers/salad.js'
import {
  activeCloudInventoryItems,
  hasActiveCloudInventory,
  hasUnverifiedCloudInventory,
  isSessionActive,
} from '../shared/session-activity.js'

let passed = 0
async function check(name, fn) {
  await fn()
  passed += 1
  process.stdout.write(`  ok  ${name}\n`)
}

process.stdout.write('cloud-inventory tests:\n')

await check('只接管 aigc-studio-* 受管 Salad 容器组并区分计费态', async () => {
  const items = normalizeSaladContainers(
    {
      items: [
        { name: 'aigc-studio-live1', display_name: 'AIGC Studio - flux', current_state: { status: 'running' }, networking: { dns: 'live1.salad.cloud' } },
        { name: 'aigc-studio-stopped1', current_state: { status: 'stopped' } },
        { name: 'aigc-studio-deleted1', current_state: { status: 'deleted' } },
        { name: 'user-other-workload', current_state: { status: 'running' } },
      ],
    },
    { org: 'my-org', project: 'default' },
  )
  assert.equal(items.length, 2)
  assert.equal(items[0].resourceId, 'aigc-studio-live1')
  assert.equal(items[0].billing, true)
  assert.equal(items[0].endpointUrl, 'https://live1.salad.cloud')
  assert.equal(items[1].resourceId, 'aigc-studio-stopped1')
  assert.equal(items[1].billing, false)
})

await check('Vast 受管实例即使 stopped 也视为计费（磁盘存储费）', async () => {
  const items = normalizeVastInstances({
    instances: [
      { id: 101, label: 'aigc-studio-wan', actual_status: 'stopped', gpu_name: 'RTX 4090', dph_total: 0.42 },
      { id: 102, label: 'unrelated-box', actual_status: 'running', gpu_name: 'RTX 3090', dph_total: 0.25 },
      { id: 103, label: 'aigc-studio-gone', actual_status: 'destroyed', gpu_name: 'RTX 4090', dph_total: 0.42 },
    ],
  })
  assert.equal(items.length, 1)
  assert.equal(items[0].resourceId, '101')
  assert.equal(items[0].billing, true)
  assert.equal(items[0].pricePerHour, 0.42)
})

await check('503 导致 session=error 后，只要云端控制面仍有计费实例，isSessionActive 必须为 true', async () => {
  const snapshot = {
    session: { state: 'error', provider: 'salad', error: { code: 'remote_error', message: 'HTTP 503' } },
    queue: { running: false, pending: 0 },
    jobs: [],
    cloudInventory: {
      activeCount: 1,
      items: [{ id: 'salad:aigc-studio-503', provider: 'salad', resourceId: 'aigc-studio-503', status: 'running', billing: true }],
      unverifiedProviders: [],
    },
  }
  assert.equal(hasActiveCloudInventory(snapshot), true)
  assert.equal(activeCloudInventoryItems(snapshot).length, 1)
  assert.equal(isSessionActive(snapshot), true)
})

await check('同步失败时不清空已知计费实例，并标记 unverifiedProviders', async () => {
  let failList = false
  const saladApi = {
    async listContainers() {
      if (failList) throw new Error('network timeout')
      return {
        items: [{ name: 'aigc-studio-abc', current_state: { status: 'running' } }],
      }
    },
    async deleteContainer() {
      return null
    },
  }
  const inventory = createCloudInventory({
    appConfig: {
      getSaladConfig: () => ({ apiKey: 'sk-test', org: 'demo-org', project: 'default' }),
      getVastConfig: () => null,
    },
    saladApi,
  })
  const first = await inventory.sync({ force: true })
  assert.equal(first.activeCount, 1)
  assert.deepEqual(first.unverifiedProviders, [])

  failList = true
  const second = await inventory.sync({ force: true })
  assert.equal(second.activeCount, 1)
  assert.deepEqual(second.unverifiedProviders, ['salad'])
  assert.equal(hasUnverifiedCloudInventory({ cloudInventory: second }), true)
  inventory.dispose()
})

await check('destroyAll 调用控制面删除并在二次复核清零后才返回 ok:true', async () => {
  let saladAlive = true
  let vastAlive = true
  const deleted = []
  const saladApi = {
    async listContainers() {
      return {
        items: saladAlive ? [{ name: 'aigc-studio-s1', current_state: { status: 'running' } }] : [],
      }
    },
    async deleteContainer({ name }) {
      deleted.push(`salad:${name}`)
      saladAlive = false
      return null
    },
  }
  const vastApi = {
    async listInstances() {
      return {
        instances: vastAlive ? [{ id: 888, label: 'aigc-studio-v1', actual_status: 'running', dph_total: 0.5 }] : [],
      }
    },
    async destroyInstance({ id }) {
      deleted.push(`vast:${id}`)
      vastAlive = false
      return null
    },
  }
  const inventory = createCloudInventory({
    appConfig: {
      getSaladConfig: () => ({ apiKey: 'sk-test', org: 'demo-org', project: 'default' }),
      getVastConfig: () => ({ apiKey: 'vast-key' }),
    },
    saladApi,
    vastApi,
  })

  const res = await inventory.destroyAll()
  assert.equal(res.ok, true)
  assert.equal(res.remaining.length, 0)
  assert.equal(res.failed.length, 0)
  assert.deepEqual(deleted.sort(), ['salad:aigc-studio-s1', 'vast:888'])
  inventory.dispose()
})

await check('destroyAll 删除后若控制面仍显示存活，返回 ok:false 并保留 remaining', async () => {
  const saladApi = {
    async listContainers() {
      return {
        items: [{ name: 'aigc-studio-stuck', current_state: { status: 'running' } }],
      }
    },
    async deleteContainer() {
      throw new Error('503 control plane unavailable')
    },
  }
  const inventory = createCloudInventory({
    appConfig: {
      getSaladConfig: () => ({ apiKey: 'sk-test', org: 'demo-org', project: 'default' }),
      getVastConfig: () => null,
    },
    saladApi,
  })

  const res = await inventory.destroyAll()
  assert.equal(res.ok, false)
  assert.equal(res.remaining.length, 1)
  assert.equal(res.failed.length, 1)
  assert.equal(res.remaining[0].resourceId, 'aigc-studio-stuck')
  inventory.dispose()
})

await check('Salad 手动停止失败时 releaseFailure(phase=stop) 给出明确错误而非静默放行', async () => {
  const provider = createSaladProvider({
    manager: { options: { getSaladConfig: () => ({ apiKey: 'sk', org: 'demo', project: 'default' }) } },
  })
  const stopFail = provider.releaseFailure({ ok: false, detail: 'salad delete failed' }, { phase: 'stop' })
  assert.ok(stopFail && typeof stopFail.detail === 'string' && stopFail.detail.includes('计费'))
  assert.equal(provider.releaseFailure({ ok: true }, { phase: 'stop' }), null)
})

await check('支持通过适配器注入扩展新的付费云端账本来源', async () => {
  let alive = true
  const destroyed = []
  const inventory = createCloudInventory({
    adapters: {
      aigalaxy: {
        id: 'aigalaxy',
        defaultConsoleUrl: 'https://gpu.ai-galaxy.com',
        unconfiguredError: '未配置智星云凭据',
        stillExistsError: '智星云实例仍存活',
        unverifiedError: '智星云控制面不可达',
        readConfig: () => ({ configured: true, consoleUrl: 'https://gpu.ai-galaxy.com' }),
        list: async () => (alive ? [{ id: 'ag-1', status: 'running' }] : []),
        normalize: (items) => items.map((item) => ({
          id: `aigalaxy:${item.id}`,
          provider: 'aigalaxy',
          resourceId: item.id,
          displayName: item.id,
          status: item.status,
          billing: true,
          gpuName: 'RTX 4090PLUS',
          pricePerHour: 2.53,
          createdAt: null,
          endpointUrl: null,
          consoleUrl: 'https://gpu.ai-galaxy.com',
        })),
        parseResourceId: (rawId) => ({ ok: true, resourceId: rawId }),
        destroy: async (_cfg, resourceId) => {
          destroyed.push(resourceId)
          alive = false
        },
        isStillActive: (item, resourceId) => item.resourceId === resourceId,
      },
    },
  })
  const synced = await inventory.sync({ force: true, providers: ['aigalaxy'] })
  assert.equal(synced.providers.aigalaxy.activeCount, 1)
  const res = await inventory.destroyAll({ provider: 'aigalaxy' })
  assert.equal(res.ok, true)
  assert.deepEqual(destroyed, ['ag-1'])
  inventory.dispose()
})

process.stdout.write(`cloud-inventory: ${passed} passed\n`)

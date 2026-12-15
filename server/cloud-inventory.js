/**
 * 云端付费算力控制面账本（Cloud Inventory / Control Plane Reconciliation）。
 *
 * 设计目标：
 *  - 以云厂商控制面 API 为唯一事实源，而不是依赖本地 `session.state` 或
 *    `pending-cleanup.json` 的假设态；
 *  - 受管来源由 `shared/contract.js` 的 `CLOUD_INVENTORY_PROVIDER_IDS` 单源驱动，
 *    具体平台只提供适配器（readConfig / list / normalize / destroy），巡检、指纹对比、
 *    销毁二次复核与退出门禁共用同一套骨架；
 *  - 即使生图遇到 503、心跳超时、会话进入 error、软件崩溃或重启，只要云端仍存在
 *    受管付费实例，控制面就能主动发现、接管展示并支持一键销毁。
 *
 * @module server/cloud-inventory
 */

import { CLOUD_INVENTORY_PROVIDER_IDS, SALAD } from '../shared/contract.js'
import { SALAD_GROUP_PREFIX, createSaladApi, saladIdOf } from './providers/salad.js'
import { createVastApi } from './providers/vast-api.js'
import { VAST_INSTANCE_LABEL } from './providers/vast.js'
import { logText } from './redact.js'

const SALAD_NON_BILLING_STATUSES = new Set(['stopped', 'deleted', 'failed'])
const VAST_TERMINAL_STATUSES = new Set(['deleted', 'destroyed'])

const DEFAULT_SYNC_INTERVAL_MS = 45_000
const DEFAULT_ACTIVE_SYNC_INTERVAL_MS = 15_000

function stringOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function saladConsoleUrl(org, project, groupName = '') {
  if (!org) return 'https://portal.salad.com/'
  const base = `https://portal.salad.com/organizations/${encodeURIComponent(org)}/projects/${encodeURIComponent(project || SALAD.defaultProject)}`
  return groupName ? `${base}/containers/${encodeURIComponent(groupName)}` : base
}

function vastConsoleUrl() {
  return 'https://cloud.vast.ai/instances/'
}

/** 从 Salad /containers 列表响应里提取受管容器组（aigc-studio-*）。 */
export function normalizeSaladContainers(payload, { org = '', project = SALAD.defaultProject } = {}) {
  const rawItems = Array.isArray(payload?.items)
    ? payload.items
    : Array.isArray(payload)
      ? payload
      : []
  const items = []
  for (const raw of rawItems) {
    const name = stringOf(raw?.name)
    if (!name || !name.startsWith(SALAD_GROUP_PREFIX)) continue
    const status = stringOf(raw?.current_state?.status || raw?.status || 'unknown').toLowerCase()
    if (status === 'deleted') continue
    const billing = !SALAD_NON_BILLING_STATUSES.has(status)
    const dns = stringOf(raw?.networking?.dns)
    const createdAt = stringOf(raw?.create_time || raw?.created_at || raw?.current_state?.start_time) || null
    const gpuClass = Array.isArray(raw?.container?.resources?.gpu_classes)
      ? stringOf(raw.container.resources.gpu_classes[0])
      : ''
    items.push({
      id: `salad:${name}`,
      provider: 'salad',
      resourceId: name,
      displayName: stringOf(raw?.display_name) || name,
      status,
      billing,
      gpuName: stringOf(raw?.gpu_name) || gpuClass || null,
      pricePerHour: null,
      createdAt,
      endpointUrl: dns ? `https://${dns}` : null,
      consoleUrl: saladConsoleUrl(org, project, name),
    })
  }
  return items
}

/** 从 Vast /instances 列表响应里提取受管实例（label 以 aigc-studio 开头）。 */
export function normalizeVastInstances(payload) {
  const rawItems = Array.isArray(payload?.instances)
    ? payload.instances
    : Array.isArray(payload)
      ? payload
      : []
  const items = []
  for (const raw of rawItems) {
    const id = Number(raw?.id)
    if (!Number.isFinite(id) || id <= 0) continue
    const label = stringOf(raw?.label)
    if (!label || !label.startsWith(VAST_INSTANCE_LABEL)) continue
    const status = stringOf(raw?.actual_status || raw?.cur_state || raw?.intended_status || 'running').toLowerCase()
    if (VAST_TERMINAL_STATUSES.has(status)) continue
    const dph = Number(raw?.dph_total)
    const startSec = Number(raw?.start_date)
    items.push({
      id: `vast:${Math.trunc(id)}`,
      provider: 'vast',
      resourceId: String(Math.trunc(id)),
      displayName: label,
      status,
      // Vast 实例即使处于 stopped 状态仍持续收取磁盘存储费，只有销毁才停止计费。
      billing: true,
      gpuName: stringOf(raw?.gpu_name) || null,
      pricePerHour: Number.isFinite(dph) && dph > 0 ? Number(dph.toFixed(4)) : null,
      createdAt: Number.isFinite(startSec) && startSec > 0 ? new Date(startSec * 1000).toISOString() : null,
      endpointUrl: null,
      consoleUrl: vastConsoleUrl(),
    })
  }
  return items
}

function emptyProviderState(consoleUrl) {
  return {
    configured: false,
    ok: null,
    checkedAt: null,
    error: null,
    activeCount: 0,
    consoleUrl,
  }
}

function createBuiltinInventoryAdapters({ appConfig, saladClient, vastClient }) {
  return {
    salad: {
      id: 'salad',
      defaultConsoleUrl: 'https://portal.salad.com/',
      unconfiguredError: '未配置 SaladCloud API Key 或组织',
      stillExistsError: '删除请求已发出，但控制面仍显示该容器组运行中',
      unverifiedError: '无法向控制面确认删除结果',
      readConfig() {
        const stored = appConfig?.getSaladConfig?.() ?? null
        const apiKey = stringOf(stored?.apiKey)
        const org = saladIdOf(stored?.org)
        const project = saladIdOf(stored?.project, 'project') || SALAD.defaultProject
        return {
          configured: Boolean(apiKey && org),
          apiKey,
          org,
          project,
          consoleUrl: saladConsoleUrl(org, project),
        }
      },
      async list(cfg, signal) {
        return saladClient.listContainers({
          org: cfg.org,
          project: cfg.project,
          apiKey: cfg.apiKey,
          signal,
        })
      },
      normalize(payload, cfg) {
        return normalizeSaladContainers(payload, { org: cfg.org, project: cfg.project })
      },
      parseResourceId(rawId) {
        const id = stringOf(rawId)
        if (!id || !id.startsWith(SALAD_GROUP_PREFIX)) {
          return { ok: false, resourceId: id, error: '非法或非受管的 Salad 容器组名' }
        }
        return { ok: true, resourceId: id }
      },
      async destroy(cfg, resourceId, signal) {
        await saladClient.deleteContainer({
          org: cfg.org,
          project: cfg.project,
          name: resourceId,
          apiKey: cfg.apiKey,
          signal,
          allow404: true,
        })
      },
      isStillActive(item, resourceId) {
        return item.resourceId === resourceId && item.billing !== false
      },
    },
    vast: {
      id: 'vast',
      defaultConsoleUrl: vastConsoleUrl(),
      unconfiguredError: '未配置 Vast.ai API Key',
      stillExistsError: '销毁请求已发出，但控制面仍显示该实例存在',
      unverifiedError: '无法向控制面确认销毁结果',
      readConfig() {
        const stored = appConfig?.getVastConfig?.() ?? null
        const apiKey = stringOf(stored?.apiKey)
        return {
          configured: Boolean(apiKey),
          apiKey,
          consoleUrl: vastConsoleUrl(),
        }
      },
      async list(cfg, signal) {
        return vastClient.listInstances({
          apiKey: cfg.apiKey,
          signal,
        })
      },
      normalize(payload) {
        return normalizeVastInstances(payload)
      },
      parseResourceId(rawId) {
        const id = stringOf(rawId)
        const numericId = Number(id)
        if (!Number.isFinite(numericId) || numericId <= 0) {
          return { ok: false, resourceId: id, error: '非法的 Vast.ai 实例 ID' }
        }
        return { ok: true, resourceId: String(Math.trunc(numericId)), numericId: Math.trunc(numericId) }
      },
      async destroy(cfg, resourceId, signal) {
        await vastClient.destroyInstance({
          id: Number(resourceId),
          apiKey: cfg.apiKey,
          signal,
        })
      },
      isStillActive(item, resourceId) {
        return item.resourceId === resourceId
      },
    },
  }
}

/**
 * 创建云端付费算力控制面账本。
 *
 * @param {object} options
 * @param {object} [options.appConfig] 全局应用配置（提供 getSaladConfig / getVastConfig）
 * @param {object} [options.ctx] 运行时上下文
 * @param {object} [options.log] 日志器
 * @param {object} [options.eventBus] SSE 事件总线（变化时广播 state.changed）
 * @param {object} [options.saladApi] 注入的 Salad API 客户端（测试替身用）
 * @param {object} [options.vastApi] 注入的 Vast API 客户端（测试替身用）
 * @param {Record<string, object>} [options.adapters] 额外或覆写的云厂商控制面适配器
 * @param {function} [options.onResourceDestroyed] 销毁成功后的回调（用于同步清理会话句柄）
 * @param {number} [options.syncIntervalMs] 常规同步间隔（默认 45s）
 * @param {number} [options.activeSyncIntervalMs] 有活跃计费实例时的加密同步间隔（默认 15s）
 * @param {function} [options.now] 时钟函数（测试用）
 */
export function createCloudInventory({
  appConfig = null,
  ctx = null,
  log = null,
  eventBus = null,
  saladApi = null,
  vastApi = null,
  adapters: customAdapters = null,
  onResourceDestroyed = null,
  syncIntervalMs = DEFAULT_SYNC_INTERVAL_MS,
  activeSyncIntervalMs = DEFAULT_ACTIVE_SYNC_INTERVAL_MS,
  now = () => Date.now(),
} = {}) {
  const saladClient = saladApi ?? createSaladApi({ ctx, log })
  const vastClient = vastApi ?? createVastApi({ ctx, log })
  const adapters = {
    ...createBuiltinInventoryAdapters({ appConfig, saladClient, vastClient }),
    ...(customAdapters ?? {}),
  }
  const providerIds = [
    ...new Set([
      ...CLOUD_INVENTORY_PROVIDER_IDS.filter((id) => Boolean(adapters[id])),
      ...Object.keys(adapters),
    ]),
  ]

  let disposed = false
  let syncing = false
  let inflight = null
  let timer = null
  let checkedAt = null
  let lastFingerprint = ''

  const itemsByProvider = Object.fromEntries(providerIds.map((id) => [id, []]))
  const providerStates = Object.fromEntries(
    providerIds.map((id) => [id, emptyProviderState(adapters[id]?.defaultConsoleUrl ?? '')]),
  )

  function buildSnapshot() {
    const items = providerIds.flatMap((id) => itemsByProvider[id] ?? [])
    const activeCount = items.filter((item) => item.billing !== false).length
    const unverifiedProviders = Object.entries(providerStates)
      .filter(([, state]) => state.configured && state.ok === false)
      .map(([id]) => id)
    const providers = Object.fromEntries(
      providerIds.map((id) => [id, { ...providerStates[id] }]),
    )
    return {
      checkedAt,
      syncing,
      activeCount,
      items: items.map((item) => ({ ...item })),
      providers,
      unverifiedProviders,
    }
  }

  function fingerprintOf(snap) {
    return JSON.stringify({
      activeCount: snap.activeCount,
      unverifiedProviders: snap.unverifiedProviders,
      items: snap.items.map((item) => [item.id, item.status, item.billing, item.gpuName]),
      providers: Object.fromEntries(
        providerIds.map((id) => {
          const state = snap.providers[id]
          return [id, [state.configured, state.ok, state.activeCount, state.error]]
        }),
      ),
    })
  }

  function scheduleNext() {
    if (disposed) return
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    const anyConfigured = providerIds.some((id) => adapters[id]?.readConfig?.()?.configured)
    if (!anyConfigured) return
    const snap = buildSnapshot()
    const delayMs = snap.activeCount > 0 || snap.unverifiedProviders.length > 0
      ? activeSyncIntervalMs
      : syncIntervalMs
    timer = setTimeout(() => {
      timer = null
      if (disposed) return
      void sync().catch(() => {})
    }, Math.max(1_000, delayMs))
    timer.unref?.()
  }

  async function syncProvider(id, signal) {
    const adapter = adapters[id]
    if (!adapter) return
    const cfg = adapter.readConfig()
    const stamp = new Date(now()).toISOString()
    if (!cfg.configured) {
      itemsByProvider[id] = []
      providerStates[id] = emptyProviderState(cfg.consoleUrl)
      return
    }
    try {
      const payload = await adapter.list(cfg, signal)
      const items = adapter.normalize(payload, cfg)
      itemsByProvider[id] = items
      providerStates[id] = {
        configured: true,
        ok: true,
        checkedAt: stamp,
        error: null,
        activeCount: items.filter((item) => item.billing !== false).length,
        consoleUrl: cfg.consoleUrl,
      }
    } catch (error) {
      const message = logText(error?.message ?? error, 240)
      log?.warn?.(`cloud_inventory_sync_failed provider=${id} detail=${message}`)
      // 同步失败时不清空已知运行中的条目，防止断网把正在计费的实例“隐藏”掉。
      providerStates[id] = {
        configured: true,
        ok: false,
        checkedAt: stamp,
        error: message,
        activeCount: (itemsByProvider[id] ?? []).filter((item) => item.billing !== false).length,
        consoleUrl: cfg.consoleUrl,
      }
    }
  }

  async function sync({ force = false, providers = null, signal } = {}) {
    if (disposed) return buildSnapshot()
    if (inflight && !force) return inflight
    const targets = Array.isArray(providers) && providers.length > 0
      ? providerIds.filter((id) => providers.includes(id))
      : providerIds

    const run = (async () => {
      syncing = true
      try {
        await Promise.allSettled(targets.map((id) => syncProvider(id, signal)))
        checkedAt = new Date(now()).toISOString()
      } finally {
        syncing = false
        if (inflight === run) inflight = null
      }
      const snap = buildSnapshot()
      const nextFingerprint = fingerprintOf(snap)
      if (nextFingerprint !== lastFingerprint) {
        lastFingerprint = nextFingerprint
        eventBus?.emit?.('state.changed', { reason: 'cloud_inventory' })
      }
      scheduleNext()
      return snap
    })()

    inflight = run
    return run
  }

  async function destroyResource({ provider, resourceId, signal } = {}) {
    const normalizedProvider = stringOf(provider).toLowerCase()
    const rawId = stringOf(resourceId)
    const adapter = adapters[normalizedProvider]
    if (!adapter) {
      return { ok: false, provider: normalizedProvider, resourceId: rawId, error: '不支持的云端算力提供方', inventory: buildSnapshot() }
    }
    const parsed = adapter.parseResourceId(rawId)
    if (!parsed.ok) {
      return { ok: false, provider: normalizedProvider, resourceId: parsed.resourceId, error: parsed.error, inventory: buildSnapshot() }
    }
    const targetId = parsed.resourceId
    const cfg = adapter.readConfig()
    if (!cfg.configured) {
      return { ok: false, provider: normalizedProvider, resourceId: targetId, error: adapter.unconfiguredError, inventory: buildSnapshot() }
    }
    try {
      await adapter.destroy(cfg, targetId, signal)
      itemsByProvider[normalizedProvider] = (itemsByProvider[normalizedProvider] ?? []).filter(
        (item) => item.resourceId !== targetId,
      )
      await Promise.resolve(onResourceDestroyed?.({ provider: normalizedProvider, resourceId: targetId })).catch(() => {})
      const inventory = await sync({ force: true, providers: [normalizedProvider], signal })
      const stillExists = inventory.items.some(
        (item) => item.provider === normalizedProvider && adapter.isStillActive(item, targetId),
      )
      const ok = !stillExists && inventory.providers[normalizedProvider]?.ok !== false
      log?.info?.(`cloud_inventory_destroy provider=${normalizedProvider} resource=${targetId} ok=${ok}`)
      return {
        ok,
        provider: normalizedProvider,
        resourceId: targetId,
        error: ok
          ? null
          : (stillExists ? adapter.stillExistsError : (inventory.providers[normalizedProvider]?.error || adapter.unverifiedError)),
        inventory,
      }
    } catch (error) {
      const message = logText(error?.message ?? error, 240)
      log?.warn?.(`cloud_inventory_destroy_failed provider=${normalizedProvider} resource=${targetId} detail=${message}`)
      const inventory = await sync({ force: true, providers: [normalizedProvider], signal }).catch(() => buildSnapshot())
      return { ok: false, provider: normalizedProvider, resourceId: targetId, error: message, inventory }
    }
  }

  async function destroyAll({ provider = null, signal } = {}) {
    const providers = provider ? [stringOf(provider).toLowerCase()] : [...providerIds]
    const before = await sync({ force: true, providers, signal })
    const targets = before.items.filter((item) => item.billing !== false && providers.includes(item.provider))
    const destroyed = []
    const failed = []

    for (const item of targets) {
      const result = await destroyResource({
        provider: item.provider,
        resourceId: item.resourceId,
        signal,
      })
      if (result.ok) {
        destroyed.push({ provider: item.provider, resourceId: item.resourceId, displayName: item.displayName })
      } else {
        failed.push({
          provider: item.provider,
          resourceId: item.resourceId,
          displayName: item.displayName,
          error: result.error || '删除失败',
          consoleUrl: item.consoleUrl,
        })
      }
    }

    const after = targets.length > 0
      ? await sync({ force: true, providers, signal })
      : before
    const remaining = after.items.filter((item) => item.billing !== false && providers.includes(item.provider))
    const unverifiedProviders = after.unverifiedProviders.filter((id) => providers.includes(id))
    const ok = failed.length === 0 && remaining.length === 0 && unverifiedProviders.length === 0

    return {
      ok,
      destroyed,
      failed,
      remaining,
      unverifiedProviders,
      inventory: after,
    }
  }

  function start() {
    if (disposed) return
    scheduleNext()
  }

  function dispose() {
    disposed = true
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }

  return {
    snapshot: buildSnapshot,
    sync,
    destroyResource,
    destroyAll,
    start,
    dispose,
  }
}

/**
 * 云端付费算力控制面账本（Cloud Inventory / Control Plane Reconciliation）。
 *
 * 设计目标：
 *  - 以云厂商控制面 API（SaladCloud / Vast.ai）为唯一事实源，而不是依赖本地
 *    `session.state` 或 `pending-cleanup.json` 的假设态；
 *  - 即使生图遇到 503、心跳超时、会话进入 error、软件崩溃或重启，只要云端仍存在
 *    `aigc-studio-*` 受管付费实例，控制面就能主动发现、接管展示并支持一键销毁；
 *  - 为 Electron 窗口关闭保护、托盘状态与退出硬门禁提供真实的云端计费信号。
 *
 * @module server/cloud-inventory
 */

import { SALAD } from '../shared/contract.js'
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
  onResourceDestroyed = null,
  syncIntervalMs = DEFAULT_SYNC_INTERVAL_MS,
  activeSyncIntervalMs = DEFAULT_ACTIVE_SYNC_INTERVAL_MS,
  now = () => Date.now(),
} = {}) {
  const saladClient = saladApi ?? createSaladApi({ ctx, log })
  const vastClient = vastApi ?? createVastApi({ ctx, log })

  let disposed = false
  let syncing = false
  let inflight = null
  let timer = null
  let checkedAt = null
  let lastFingerprint = ''

  const itemsByProvider = {
    salad: [],
    vast: [],
  }
  const providerStates = {
    salad: emptyProviderState('https://portal.salad.com/'),
    vast: emptyProviderState(vastConsoleUrl()),
  }

  function readSaladConfig() {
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
  }

  function readVastConfig() {
    const stored = appConfig?.getVastConfig?.() ?? null
    const apiKey = stringOf(stored?.apiKey)
    return {
      configured: Boolean(apiKey),
      apiKey,
      consoleUrl: vastConsoleUrl(),
    }
  }

  function buildSnapshot() {
    const items = [...itemsByProvider.salad, ...itemsByProvider.vast]
    const activeCount = items.filter((item) => item.billing !== false).length
    const unverifiedProviders = Object.entries(providerStates)
      .filter(([, state]) => state.configured && state.ok === false)
      .map(([id]) => id)
    return {
      checkedAt,
      syncing,
      activeCount,
      items: items.map((item) => ({ ...item })),
      providers: {
        salad: { ...providerStates.salad },
        vast: { ...providerStates.vast },
      },
      unverifiedProviders,
    }
  }

  function fingerprintOf(snap) {
    return JSON.stringify({
      activeCount: snap.activeCount,
      unverifiedProviders: snap.unverifiedProviders,
      items: snap.items.map((item) => [item.id, item.status, item.billing, item.gpuName]),
      providers: {
        salad: [snap.providers.salad.configured, snap.providers.salad.ok, snap.providers.salad.activeCount, snap.providers.salad.error],
        vast: [snap.providers.vast.configured, snap.providers.vast.ok, snap.providers.vast.activeCount, snap.providers.vast.error],
      },
    })
  }

  function scheduleNext() {
    if (disposed) return
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    const saladCfg = readSaladConfig()
    const vastCfg = readVastConfig()
    if (!saladCfg.configured && !vastCfg.configured) return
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

  async function syncSalad(signal) {
    const cfg = readSaladConfig()
    const stamp = new Date(now()).toISOString()
    if (!cfg.configured) {
      itemsByProvider.salad = []
      providerStates.salad = emptyProviderState(cfg.consoleUrl)
      return
    }
    try {
      const payload = await saladClient.listContainers({
        org: cfg.org,
        project: cfg.project,
        apiKey: cfg.apiKey,
        signal,
      })
      const items = normalizeSaladContainers(payload, { org: cfg.org, project: cfg.project })
      itemsByProvider.salad = items
      providerStates.salad = {
        configured: true,
        ok: true,
        checkedAt: stamp,
        error: null,
        activeCount: items.filter((item) => item.billing !== false).length,
        consoleUrl: cfg.consoleUrl,
      }
    } catch (error) {
      const message = logText(error?.message ?? error, 240)
      log?.warn?.(`cloud_inventory_sync_failed provider=salad detail=${message}`)
      // 同步失败时不清空已知运行中的条目，防止断网把正在计费的实例“隐藏”掉。
      providerStates.salad = {
        configured: true,
        ok: false,
        checkedAt: stamp,
        error: message,
        activeCount: itemsByProvider.salad.filter((item) => item.billing !== false).length,
        consoleUrl: cfg.consoleUrl,
      }
    }
  }

  async function syncVast(signal) {
    const cfg = readVastConfig()
    const stamp = new Date(now()).toISOString()
    if (!cfg.configured) {
      itemsByProvider.vast = []
      providerStates.vast = emptyProviderState(cfg.consoleUrl)
      return
    }
    try {
      const payload = await vastClient.listInstances({
        apiKey: cfg.apiKey,
        signal,
      })
      const items = normalizeVastInstances(payload)
      itemsByProvider.vast = items
      providerStates.vast = {
        configured: true,
        ok: true,
        checkedAt: stamp,
        error: null,
        activeCount: items.filter((item) => item.billing !== false).length,
        consoleUrl: cfg.consoleUrl,
      }
    } catch (error) {
      const message = logText(error?.message ?? error, 240)
      log?.warn?.(`cloud_inventory_sync_failed provider=vast detail=${message}`)
      providerStates.vast = {
        configured: true,
        ok: false,
        checkedAt: stamp,
        error: message,
        activeCount: itemsByProvider.vast.filter((item) => item.billing !== false).length,
        consoleUrl: cfg.consoleUrl,
      }
    }
  }

  async function sync({ force = false, providers = null, signal } = {}) {
    if (disposed) return buildSnapshot()
    if (inflight && !force) return inflight
    const targets = Array.isArray(providers) && providers.length > 0
      ? new Set(providers)
      : new Set(['salad', 'vast'])

    const run = (async () => {
      syncing = true
      try {
        const tasks = []
        if (targets.has('salad')) tasks.push(syncSalad(signal))
        if (targets.has('vast')) tasks.push(syncVast(signal))
        await Promise.allSettled(tasks)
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
    const id = stringOf(resourceId)
    if (normalizedProvider === 'salad') {
      if (!id || !id.startsWith(SALAD_GROUP_PREFIX)) {
        return { ok: false, provider: 'salad', resourceId: id, error: '非法或非受管的 Salad 容器组名', inventory: buildSnapshot() }
      }
      const cfg = readSaladConfig()
      if (!cfg.configured) {
        return { ok: false, provider: 'salad', resourceId: id, error: '未配置 SaladCloud API Key 或组织', inventory: buildSnapshot() }
      }
      try {
        await saladClient.deleteContainer({
          org: cfg.org,
          project: cfg.project,
          name: id,
          apiKey: cfg.apiKey,
          signal,
          allow404: true,
        })
        itemsByProvider.salad = itemsByProvider.salad.filter((item) => item.resourceId !== id)
        await Promise.resolve(onResourceDestroyed?.({ provider: 'salad', resourceId: id })).catch(() => {})
        const inventory = await sync({ force: true, providers: ['salad'], signal })
        const stillExists = inventory.items.some((item) => item.provider === 'salad' && item.resourceId === id && item.billing !== false)
        const ok = !stillExists && inventory.providers.salad.ok !== false
        log?.info?.(`cloud_inventory_destroy provider=salad resource=${id} ok=${ok}`)
        return {
          ok,
          provider: 'salad',
          resourceId: id,
          error: ok ? null : (stillExists ? '删除请求已发出，但控制面仍显示该容器组运行中' : (inventory.providers.salad.error || '无法向控制面确认删除结果')),
          inventory,
        }
      } catch (error) {
        const message = logText(error?.message ?? error, 240)
        log?.warn?.(`cloud_inventory_destroy_failed provider=salad resource=${id} detail=${message}`)
        const inventory = await sync({ force: true, providers: ['salad'], signal }).catch(() => buildSnapshot())
        return { ok: false, provider: 'salad', resourceId: id, error: message, inventory }
      }
    }

    if (normalizedProvider === 'vast') {
      const numericId = Number(id)
      if (!Number.isFinite(numericId) || numericId <= 0) {
        return { ok: false, provider: 'vast', resourceId: id, error: '非法的 Vast.ai 实例 ID', inventory: buildSnapshot() }
      }
      const cfg = readVastConfig()
      if (!cfg.configured) {
        return { ok: false, provider: 'vast', resourceId: id, error: '未配置 Vast.ai API Key', inventory: buildSnapshot() }
      }
      try {
        await vastClient.destroyInstance({
          id: Math.trunc(numericId),
          apiKey: cfg.apiKey,
          signal,
        })
        itemsByProvider.vast = itemsByProvider.vast.filter((item) => item.resourceId !== String(Math.trunc(numericId)))
        await Promise.resolve(onResourceDestroyed?.({ provider: 'vast', resourceId: String(Math.trunc(numericId)) })).catch(() => {})
        const inventory = await sync({ force: true, providers: ['vast'], signal })
        const stillExists = inventory.items.some((item) => item.provider === 'vast' && item.resourceId === String(Math.trunc(numericId)))
        const ok = !stillExists && inventory.providers.vast.ok !== false
        log?.info?.(`cloud_inventory_destroy provider=vast resource=${Math.trunc(numericId)} ok=${ok}`)
        return {
          ok,
          provider: 'vast',
          resourceId: String(Math.trunc(numericId)),
          error: ok ? null : (stillExists ? '销毁请求已发出，但控制面仍显示该实例存在' : (inventory.providers.vast.error || '无法向控制面确认销毁结果')),
          inventory,
        }
      } catch (error) {
        const message = logText(error?.message ?? error, 240)
        log?.warn?.(`cloud_inventory_destroy_failed provider=vast resource=${Math.trunc(numericId)} detail=${message}`)
        const inventory = await sync({ force: true, providers: ['vast'], signal }).catch(() => buildSnapshot())
        return { ok: false, provider: 'vast', resourceId: String(Math.trunc(numericId)), error: message, inventory }
      }
    }

    return { ok: false, provider: normalizedProvider, resourceId: id, error: '不支持的云端算力提供方', inventory: buildSnapshot() }
  }

  async function destroyAll({ provider = null, signal } = {}) {
    const providers = provider ? [stringOf(provider).toLowerCase()] : ['salad', 'vast']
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

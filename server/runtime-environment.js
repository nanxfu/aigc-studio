/** Read-only facts for maintained planning. Never connects, rents, downloads or
 * changes a session. Unknown values stay null; UMA is not dedicated VRAM. */
import { readFile, statfs } from 'node:fs/promises'
import { freemem } from 'node:os'
import { dirname, join } from 'node:path'
import { LOCAL_GPU_ENGINE_MARKER, localGpuEngineOf } from '../shared/local-gpu-assets.js'
import { runtimePlanFilesOf } from '../shared/runtime-plans.js'
import { readLocalGpuConfig, resolveLocalGpuModel } from './local-gpu/config.js'
import { probeLocalGpu } from './local-gpu/probe.js'
import { verifiedLocalAsset } from './local-gpu/plan.js'
import { fetchHealth } from './remote.js'

const number = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
export const runtimeDeviceClass = (name, integrated = false) => name
  ? `${integrated ? 'integrated' : 'discrete'}:${String(name).trim().toLowerCase().replace(/\s+/g, ' ')}` : null

export function remoteRuntimeEnvironment(health = {}) {
  const hardware = health.hardware ?? {}
  const cards = Array.isArray(hardware.gpus) ? hardware.gpus.filter(card => card && typeof card === 'object') : []
  return {
    engine: health.versions?.diffusers ? 'diffusers' : null,
    engineVersion: health.versions?.diffusers ?? null,
    backend: cards.length && cards.every(card => card.backend === 'cuda') ? 'cuda' : null,
    deviceClass: cards.length && cards.every(card => card.name === cards[0].name)
      ? runtimeDeviceClass(cards[0].name) : null,
    gpus: cards.map(card => ({ name: card.name, freeVramMb: number(card.free_mb), totalVramMb: number(card.total_mb) })),
    ramMb: number(health.resources?.ram_free_mb), freeDiskBytes: number(health.resources?.cache_free_bytes),
    readyAssetIds: [], // A loaded repo name is not proof of a verified file cache.
    maintainedPlans: health.capabilities?.maintained_plans === true,
  }
}

export function createRuntimeEnvironment({ root = '', modelsDir = () => '', getSession = () => null,
  readConfig = () => readLocalGpuConfig({ root }), probe = probeLocalGpu,
  diskInfo = statfs, health = fetchHealth, now = Date.now } = {}) {
  const snapshots = new Map()
  let probeCache = null
  let inflight = null
  const configKey = config => JSON.stringify([config.serverPath, config.engineBackend, config.extraArgs])

  async function local(model) {
    const stored = readConfig()
    const config = stored.config ?? {}
    const key = configKey(config)
    let probed = probeCache
    if (!probeCache || probeCache.key !== key || now() - probeCache.at > 5000) {
      if (!inflight || inflight.key !== key) {
        const promise = Promise.resolve(probe(config)).then(result => ({ key, at: now(), result }))
        inflight = { key, promise }
      }
      const pending = inflight
      try { probed = await pending.promise; probeCache = probed }
      finally { if (inflight === pending) inflight = null }
    }
    const gpu = probed.result.gpu
    const backend = ['vulkan', 'cuda'].includes(gpu?.backend) ? gpu.backend : null
    const marker = config.serverPath ? await readFile(join(dirname(config.serverPath), LOCAL_GPU_ENGINE_MARKER), 'utf8').catch(() => '') : ''
    const engine = localGpuEngineOf(config.engineBackend)
    const engineKnown = marker.trim() === engine.sha256
    const ready = new Set()
    for (const plan of model.runtimePlans ?? []) {
      if (!plan.providerIds.includes('local-gpu')) continue
      const resolved = resolveLocalGpuModel(config, model.id, plan.legacyVariantId)
      if (!resolved) continue
      for (const file of runtimePlanFilesOf(model, plan)) {
        if (await verifiedLocalAsset(resolved[file.key], file).catch(() => false)) ready.add(file.assetId)
      }
    }
    let freeDiskBytes = null
    let diskPath = modelsDir() || (root ? join(root, 'models') : '')
    // Before the models directory exists, inspect its nearest existing parent.
    while (diskPath) {
      try {
        const disk = await diskInfo(diskPath)
        freeDiskBytes = Number(disk.bavail) * Number(disk.bsize)
        break
      } catch {
        const parent = dirname(diskPath)
        if (parent === diskPath) break
        diskPath = parent
      }
    }
    return {
      engine: engineKnown ? 'sd-cpp' : null,
      engineVersion: engineKnown ? engine.url.match(/\/download\/([^/]+)\//)?.[1] ?? null : null,
      backend: backend === config.engineBackend ? backend : null,
      deviceClass: runtimeDeviceClass(gpu?.name, gpu?.isIntegrated === true),
      gpus: gpu ? [{ name: gpu.name, freeVramMb: gpu.isIntegrated ? null : number(gpu.vramFreeMb), totalVramMb: number(gpu.vramMb) }] : [],
      ramMb: Math.floor(freemem() / 1024 ** 2), freeDiskBytes,
      readyAssetIds: [...ready], maintainedPlans: true,
      loading: { paramsBackend: config.paramsBackend ?? 'auto', vaeTiling: config.vaeTiling ?? null, threads: config.threads ?? 0 },
      configSupported: !config.extraArgs?.length,
    }
  }

  async function inspect(providerId, model) {
    let facts = {}
    if (providerId === 'local-gpu') facts = await local(model)
    else {
      const session = getSession()
      const snapshot = session?.snapshot?.()
      const connection = session?.connection?.()
      // Never use local GPU facts for cloud or connect another provider here.
      if (providerId !== 'cloud-api' && snapshot?.state === 'ready' && snapshot.provider === providerId && connection?.endpoint && connection.token) {
        try {
          const remote = await health(connection.endpoint, connection.token)
          const current = session.snapshot?.()
          const active = session.connection?.()
          if (current?.state === 'ready' && current.provider === providerId && active?.endpoint === connection.endpoint && active?.token === connection.token) {
            facts = remoteRuntimeEnvironment(remote)
          }
        }
        catch { facts = {} }
      }
    }
    const result = { ...facts, providerId, modelId: model.id, observedAt: now() }
    snapshots.set(providerId, result)
    return structuredClone(result)
  }
  return {
    inspect,
    snapshot(providerId, modelId) {
      const value = snapshots.get(providerId)
      return value && (!modelId || value.modelId === modelId) && now() - value.observedAt <= 15000 ? structuredClone(value) : { providerId }
    },
  }
}

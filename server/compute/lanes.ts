/**
 * 4 类标准 ComputeLane 适配器与统一算力路由器（Wave 2.2）。
 *
 * 替代旧 `server/app-session-bridge.js` 的动态门面胶水：
 *  - `LocalSdCppLane`：本机 Vulkan / CUDA `sd.cpp`
 *  - `EphemeralNotebookLane`：Kaggle / Colab 临时容器
 *  - `RemoteWorkerLane`：Salad / Vast / Private 独立 Worker
 *  - `CloudApiLane`：商业生图 / 视频 API
 */

import { PROVIDER_IDS, PROVIDERS } from '../../shared/contract.js'
import {
  type ComputeCapabilities,
  type ComputeJobPollResult,
  type ComputeJobRequest,
  type ComputeJobSubmission,
  type ComputeLane,
  type ComputeLaneKind,
  type ComputeLaneSnapshot,
  type ComputeLaneState,
  type ComputeProbeResult,
  ComputeLaneRegistry,
  resolveLaneKind,
} from './lane.ts'

function mapLegacyState(rawState: unknown): ComputeLaneState {
  switch (String(rawState || '').toLowerCase()) {
    case 'ready':
      return 'ready'
    case 'starting':
    case 'booting':
    case 'installing':
    case 'loading':
    case 'queued':
    case 'provisioning':
      return 'starting'
    case 'stopping':
      return 'stopping'
    case 'error':
      return 'error'
    case 'absent':
    case 'stopped':
      return 'stopped'
    default:
      return 'idle'
  }
}

abstract class BaseManagerLane implements ComputeLane {
  readonly provider: string
  readonly kind: ComputeLaneKind
  protected readonly getManager: () => any

  constructor(provider: string, kind: ComputeLaneKind, getManager: () => any) {
    this.provider = provider
    this.kind = kind
    this.getManager = getManager
  }

  async probe(): Promise<ComputeProbeResult> {
    const snap = this.snapshot()
    return {
      ok: snap.state !== 'error',
      provider: this.provider,
      laneKind: this.kind,
      device: snap.device ?? undefined,
      detail: snap.detail ?? undefined,
      error: snap.error ?? null,
    }
  }

  async ensureReady(spec?: { presetId?: string; variantId?: string }): Promise<ComputeLaneSnapshot> {
    const manager = this.getManager()
    if (manager && typeof manager.ensureReady === 'function') {
      await manager.ensureReady(spec?.presetId, { provider: this.provider, variantId: spec?.variantId })
    }
    return this.snapshot()
  }

  async stop(): Promise<void> {
    const manager = this.getManager()
    if (manager && typeof manager.stop === 'function') await manager.stop()
  }

  async dispose(): Promise<void> {
    const manager = this.getManager()
    if (manager && typeof manager.dispose === 'function') await manager.dispose()
  }

  snapshot(): ComputeLaneSnapshot {
    const manager = this.getManager()
    const raw = manager && typeof manager.snapshot === 'function' ? manager.snapshot() : null
    return {
      provider: this.provider,
      laneKind: this.kind,
      state: mapLegacyState(raw?.state),
      device: raw?.device ?? null,
      endpointUrl: raw?.endpointUrl ?? null,
      presetId: raw?.presetId ?? null,
      detail: raw?.detail ?? null,
      error: raw?.error ?? null,
      capabilities: this.capabilities(),
    }
  }

  capabilities(): ComputeCapabilities {
    const manager = this.getManager()
    const raw = manager && typeof manager.capabilities === 'function' ? manager.capabilities() : null
    const meta = (PROVIDERS as Record<string, { logs?: boolean }>)[this.provider]
    return {
      supportsImage: true,
      supportsVideo: this.kind !== 'local-sdcpp',
      supportsMesh3d: this.kind === 'ephemeral-notebook' || this.kind === 'remote-worker',
      supportsWorkshop: this.kind !== 'cloud-api',
      supportsCancel: true,
      supportsLogs: typeof meta?.logs === 'boolean' ? meta.logs : this.kind !== 'cloud-api',
      maxConcurrentJobs: 1,
      raw: raw && typeof raw === 'object' ? raw : undefined,
    }
  }

  async submitJob(_job: ComputeJobRequest): Promise<ComputeJobSubmission> {
    throw new Error(`submitJob must be routed via JobQueue dispatcher for lane ${this.provider}`)
  }

  async pollJob(_remoteJobId: string): Promise<ComputeJobPollResult> {
    return { status: 'running' }
  }

  async cancelJob(_remoteJobId: string): Promise<boolean> {
    return false
  }

  async fetchLogs(_since = 0): Promise<{ lines: string[]; nextSeq: number }> {
    return { lines: [], nextSeq: 0 }
  }
}

export class LocalSdCppLane extends BaseManagerLane {
  constructor(getLocalManager: () => any, provider = 'local-gpu') {
    super(provider, 'local-sdcpp', getLocalManager)
  }
}

export class EphemeralNotebookLane extends BaseManagerLane {
  constructor(provider: string, getRemoteManager: () => any) {
    super(provider, 'ephemeral-notebook', getRemoteManager)
  }
}

export class RemoteWorkerLane extends BaseManagerLane {
  constructor(provider: string, getRemoteManager: () => any) {
    super(provider, 'remote-worker', getRemoteManager)
  }
}

export class CloudApiLane extends BaseManagerLane {
  constructor(getRemoteManager: () => any, provider = 'cloud-api') {
    super(provider, 'cloud-api', getRemoteManager)
  }
}

export function createDefaultLaneRegistry(deps: { getRemote: () => any; getLocal: () => any }): ComputeLaneRegistry {
  const registry = new ComputeLaneRegistry()
  for (const id of PROVIDER_IDS) {
    const laneKind = resolveLaneKind(id)
    if (laneKind === 'local-sdcpp') {
      registry.register(new LocalSdCppLane(deps.getLocal, id))
    } else if (laneKind === 'ephemeral-notebook') {
      registry.register(new EphemeralNotebookLane(id, deps.getRemote))
    } else if (laneKind === 'cloud-api') {
      registry.register(new CloudApiLane(deps.getRemote, id))
    } else {
      registry.register(new RemoteWorkerLane(id, deps.getRemote))
    }
  }
  return registry
}

const SESSION_METHODS = [
  'abandonActiveSession',
  'capabilities',
  'cleanupPendingSession',
  'connection',
  'discardStaleKernel',
  'dispose',
  'ensureReady',
  'markWorkshopUse',
  'needsReplacementFor',
  'queuePolicy',
  'restore',
  'snapshot',
  'stop',
] as const

const SESSION_PROPERTIES = ['executionEnvironment', 'startedByJob', 'startedByWorkshopJob'] as const

/**
 * 显式 ComputeLane 会话路由器：替代旧 `server/app-session-bridge.js`，
 * 同时暴露标准 `laneRegistry` 供新调度器与路由按 `ComputeLane` 编程。
 */
export function createComputeLaneRouter(deps: {
  getRemote: () => any
  getLocal: () => any
  selectedSession: () => any
}) {
  const { getRemote, getLocal, selectedSession } = deps
  const laneRegistry = createDefaultLaneRegistry({ getRemote, getLocal })

  const initialized = () => {
    const remote = getRemote()
    const local = getLocal()
    if (!remote || !local) throw new Error('compute lane router accessed before initialization')
    return { remote, local }
  }
  const activeManager = () => {
    initialized()
    return selectedSession()
  }

  const router: Record<string, any> = {
    laneRegistry,
    laneFor(providerId: string): ComputeLane | null {
      return laneRegistry.get(providerId) ?? laneRegistry.get(resolveLaneKind(providerId))
    },
    get isActive() {
      const { remote, local } = initialized()
      return remote.isActive || local.isActive
    },
    get isReady() {
      return activeManager().isReady
    },
    get provider() {
      return activeManager().provider
    },
    get ctx() {
      return activeManager().ctx
    },
    get stoppedByUser() {
      return activeManager().stoppedByUser
    },
    get stoppedByUserAt() {
      return activeManager().stoppedByUserAt ?? 0
    },
    start(presetId: string, options: Record<string, any> = {}) {
      const { remote, local } = initialized()
      const manager =
        options.provider === 'local-gpu' || (!options.provider && selectedSession() === local) ? local : remote
      return manager.start(presetId, options)
    },
    async stopLane(target: 'remote-gpu' | 'local-gpu' | 'all') {
      const { remote, local } = initialized()
      if (target === 'all') {
        const [remoteSnap, localSnap] = await Promise.all([remote.stop(), local.stop()])
        return activeManager() === local ? localSnap : remoteSnap
      }
      if (target === 'local-gpu') return local.stop()
      return remote.stop()
    },
  }

  for (const name of SESSION_METHODS) {
    router[name] = (...args: any[]) => {
      const manager = activeManager()
      const member = manager[name]
      if (member === undefined) throw new Error(`compute lane member not available: ${name}`)
      if (typeof member !== 'function') throw new Error(`compute lane member is not callable: ${name}`)
      return member.apply(manager, args)
    }
  }

  for (const name of SESSION_PROPERTIES) {
    Object.defineProperty(router, name, {
      enumerable: true,
      get() {
        const manager = activeManager()
        if (!(name in manager)) throw new Error(`compute lane member not available: ${name}`)
        return manager[name]
      },
    })
  }

  Object.defineProperty(router, 'remoteCapabilities', {
    enumerable: true,
    get() {
      return initialized().remote.remoteCapabilities
    },
    set(value) {
      initialized().remote.remoteCapabilities = value
    },
  })

  return router
}

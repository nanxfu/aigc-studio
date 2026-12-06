/**
 * 统一算力执行通道抽象（Wave 2.2 — ComputeLane）。
 *
 * 将原本分散在 `server/providers/`、`server/session/`、`server/local-gpu/`、`server/colab/`
 * 的生命周期与作业执行接口统一收口为 4 类标准 Lane：
 *  - `LocalSdCppLane`（本机 Vulkan / CUDA `sd.cpp`）
 *  - `EphemeralNotebookLane`（Kaggle / Colab 临时容器 + 隧道自愈）
 *  - `RemoteWorkerLane`（Salad / Vast / Private 独立 Worker）
 *  - `CloudApiLane`（商业生图 / 视频 API）
 */

export type ComputeLaneKind = 'local-sdcpp' | 'ephemeral-notebook' | 'remote-worker' | 'cloud-api'

export type ComputeLaneState =
  | 'idle'
  | 'probing'
  | 'starting'
  | 'ready'
  | 'stopping'
  | 'stopped'
  | 'error'

export interface ComputeCapabilities {
  supportsImage: boolean
  supportsVideo: boolean
  supportsMesh3d: boolean
  supportsWorkshop: boolean
  supportsCancel: boolean
  supportsLogs: boolean
  maxConcurrentJobs: number
  presets?: string[]
  raw?: Record<string, unknown>
}

export interface ComputeProbeResult {
  ok: boolean
  provider: string
  laneKind: ComputeLaneKind
  detail?: string
  device?: string
  vramTotalMb?: number
  quota?: Record<string, unknown> | null
  error?: { code: string; message: string } | null
}

export interface ComputeLaneSnapshot {
  provider: string
  laneKind: ComputeLaneKind
  state: ComputeLaneState
  device?: string | null
  endpointUrl?: string | null
  presetId?: string | null
  detail?: string | null
  error?: { code: string; message: string } | null
  capabilities?: ComputeCapabilities | null
}

export interface ComputeJobRequest {
  id: string
  tool: string
  presetId?: string
  variantId?: string
  params: Record<string, unknown>
  signal?: AbortSignal
}

export interface ComputeJobSubmission {
  remoteJobId: string
  immediateResults?: unknown[]
}

export interface ComputeJobPollResult {
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'
  progress?: number
  stage?: string
  results?: unknown[]
  error?: { code: string; message: string } | null
}

export interface ComputeLane {
  readonly provider: string
  readonly kind: ComputeLaneKind

  probe(): Promise<ComputeProbeResult>
  ensureReady(spec?: { presetId?: string; variantId?: string; signal?: AbortSignal }): Promise<ComputeLaneSnapshot>
  stop(): Promise<void>
  dispose(): Promise<void>
  snapshot(): ComputeLaneSnapshot

  capabilities(): ComputeCapabilities
  submitJob(job: ComputeJobRequest): Promise<ComputeJobSubmission>
  pollJob(remoteJobId: string): Promise<ComputeJobPollResult>
  cancelJob(remoteJobId: string): Promise<boolean>
  fetchLogs(since?: number): Promise<{ lines: string[]; nextSeq: number }>
}

/** 将现有 provider id 映射至标准 4 类 ComputeLaneKind。 */
export function resolveLaneKind(providerId: string): ComputeLaneKind {
  switch (String(providerId || '').toLowerCase()) {
    case 'local-gpu':
      return 'local-sdcpp'
    case 'kaggle':
    case 'colab':
      return 'ephemeral-notebook'
    case 'cloud-api':
      return 'cloud-api'
    case 'salad':
    case 'vast':
    case 'private-worker':
    default:
      return 'remote-worker'
  }
}

export class ComputeLaneRegistry {
  private readonly lanes = new Map<string, ComputeLane>()

  register(lane: ComputeLane): void {
    this.lanes.set(lane.provider, lane)
  }

  get(provider: string): ComputeLane | null {
    return this.lanes.get(provider) ?? null
  }

  list(): ComputeLane[] {
    return [...this.lanes.values()]
  }

  async disposeAll(): Promise<void> {
    await Promise.allSettled([...this.lanes.values()].map((lane) => lane.dispose()))
    this.lanes.clear()
  }
}

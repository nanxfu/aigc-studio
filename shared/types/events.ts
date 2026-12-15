/**
 * 强类型服务端增量推流（SSE）事件信封与事件名定义。
 *
 * Host（GET /api/events）与 Web（useServerEvents）共用同一套事件类型，
 * 用于替代周期性全量 /api/state 轮询。
 */

export const SSE_EVENT_TYPES = Object.freeze({
  CONNECTED: 'connected',
  HEARTBEAT: 'heartbeat',
  JOB_UPDATED: 'job.updated',
  JOB_PROGRESS: 'job.progress',
  JOB_COMPLETED: 'job.completed',
  JOB_FAILED: 'job.failed',
  COMPUTE_STATE: 'compute.state',
  LIBRARY_CHANGED: 'library.changed',
  WORKSPACE_SWITCHED: 'workspace.switched',
  LOCAL_LORA_DOWNLOAD: 'local-lora.download',
  MCP_ACTIVITY: 'mcp.activity',
} as const)

export type SseEventType = (typeof SSE_EVENT_TYPES)[keyof typeof SSE_EVENT_TYPES]

export interface JobEventPayload {
  jobId: string
  status?: string
  progress?: number
  step?: number
  totalSteps?: number
  done?: number
  total?: number
  stage?: string
  stageCode?: string
  download?: Record<string, unknown> | null
  modelPreparation?: Record<string, unknown> | null
  preview?: unknown
  error?: { code?: string; message?: string } | null
}

export interface ComputeStateEventPayload {
  provider?: string
  phase?: string
  ready?: boolean
  message?: string
}

export interface LibraryChangedEventPayload {
  action: 'added' | 'deleted' | 'favorited' | 'imported' | 'collections' | 'updated'
  paths?: string[]
}

export interface WorkspaceSwitchedEventPayload {
  workspace: string
}

export interface LocalLoraDownloadItem {
  id: string
  name: string
  source: string
  phase: 'downloading' | 'verifying' | 'cancelling' | 'error'
  downloadedBytes: number
  totalBytes: number
  cancellable: boolean
  message: string
  updatedAt: number
}

export interface LocalLoraDownloadEventPayload {
  downloads: LocalLoraDownloadItem[]
}

export interface McpActivityEventPayload {
  tool?: string
  path?: string
  method?: string
  timestamp: string
}

export interface ConnectedEventPayload {
  protocolVersion: string
  workspace?: string
}

export interface HeartbeatEventPayload {
  uptimeMs?: number
}

export interface SseEventPayloadMap {
  [SSE_EVENT_TYPES.CONNECTED]: ConnectedEventPayload
  [SSE_EVENT_TYPES.HEARTBEAT]: HeartbeatEventPayload
  [SSE_EVENT_TYPES.JOB_UPDATED]: JobEventPayload
  [SSE_EVENT_TYPES.JOB_PROGRESS]: JobEventPayload
  [SSE_EVENT_TYPES.JOB_COMPLETED]: JobEventPayload
  [SSE_EVENT_TYPES.JOB_FAILED]: JobEventPayload
  [SSE_EVENT_TYPES.COMPUTE_STATE]: ComputeStateEventPayload
  [SSE_EVENT_TYPES.LIBRARY_CHANGED]: LibraryChangedEventPayload
  [SSE_EVENT_TYPES.WORKSPACE_SWITCHED]: WorkspaceSwitchedEventPayload
  [SSE_EVENT_TYPES.LOCAL_LORA_DOWNLOAD]: LocalLoraDownloadEventPayload
  [SSE_EVENT_TYPES.MCP_ACTIVITY]: McpActivityEventPayload
}

export interface SseEventEnvelope<T extends SseEventType = SseEventType> {
  seq: number
  type: T
  timestamp: number
  payload: SseEventPayloadMap[T]
}

// AUTO-GENERATED FROM protocol/schema.json — DO NOT EDIT BY HAND.
// Run: npm run protocol:gen

export const PROTOCOL_V3_VERSION = '3.0.0' as const
export const PROTOCOL_COMPAT_VERSION = '2.0.0' as const
export const PROTOCOL_V3_MAJOR = 3 as const

export const WORKER_PHASES = ['booting', 'installing', 'loading', 'ready', 'error'] as const
export type WorkerPhase = (typeof WORKER_PHASES)[number]

export const JOB_STATUSES = ['queued', 'running', 'done', 'failed', 'cancelled'] as const
export type JobStatus = (typeof JOB_STATUSES)[number]

export const PROTOCOL_REQUEST_TOOLS = ['generate', 'inpaint', 'img2img', 'outpaint', 'upscale', 'hires-fix', 'remove-bg', 'pbr', 'depth', 'relight', 'mesh3d', 'mesh3d-paint', 'spatial3dgs', 'video'] as const
export type ProtocolRequestTool = (typeof PROTOCOL_REQUEST_TOOLS)[number]

export const PROTOCOL_ERROR_CODES = ['invalid_request', 'invalid_body', 'unauthorized', 'unknown_job', 'queue_full', 'worker_busy', 'worker_unreachable', 'protocol_mismatch', 'model_gated', 'oom', 'cancelled', 'internal_error'] as const
export type ProtocolErrorCode = (typeof PROTOCOL_ERROR_CODES)[number]

export const PROTOCOL_LIMITS = {
  maxBatchCount: 4,
  minDimension: 256,
  maxDimension: 2048,
  maxSteps: 100,
  maxPromptChars: 4000,
  maxQueueDepth: 8,
} as const

export interface WorkerHealthEnvelope {
  status: 'ok' | 'error'
  phase: WorkerPhase
  ready: boolean
  protocol_version: string
  device?: string | null
  preset?: string | null
  active_preset?: string | null
  capabilities?: Record<string, unknown> | null
  last_error?: string | null
}

export interface WorkerGenerateEnvelope {
  jobId?: string
  tool?: ProtocolRequestTool
  presetId?: string
  prompt?: string
  width?: number
  height?: number
  steps?: number
  cfg?: number
  count?: number
  seed?: number | string
}

export interface ProtocolUpgradeGuidance {
  compatible: boolean
  expectedMajor: number
  actualVersion: string
  actualMajor: number | null
  upgradeRequired: boolean
  upgradeCommand?: string
  message: string
}

export function evaluateProtocolHandshake(
  remoteVersion: unknown,
  expectedMajor: number = PROTOCOL_V3_MAJOR,
): ProtocolUpgradeGuidance {
  const actualVersion = typeof remoteVersion === 'string' ? remoteVersion.trim() : ''
  const parsed = Number.parseInt(actualVersion.split('.')[0] || '', 10)
  const actualMajor = Number.isFinite(parsed) ? parsed : null

  if (actualMajor === expectedMajor) {
    return {
      compatible: true,
      expectedMajor,
      actualVersion,
      actualMajor,
      upgradeRequired: false,
      message: 'ok',
    }
  }

  const upgradeCommand = 'docker pull ghcr.io/aigc-studio/worker:v3 && docker compose up -d'
  if (actualMajor !== null && actualMajor < expectedMajor) {
    return {
      compatible: false,
      expectedMajor,
      actualVersion: actualVersion || 'unknown',
      actualMajor,
      upgradeRequired: true,
      upgradeCommand,
      message: `私有 Worker 协议版本过旧（v${actualVersion || actualMajor}，当前客户端需要 v${expectedMajor}.x），请升级 Worker 镜像后重连。`,
    }
  }

  return {
    compatible: false,
    expectedMajor,
    actualVersion: actualVersion || 'unknown',
    actualMajor,
    upgradeRequired: false,
    message: `私有 Worker 协议版本不兼容（远端：${actualVersion || '未知'}，客户端期望：v${expectedMajor}.x）。`,
  }
}

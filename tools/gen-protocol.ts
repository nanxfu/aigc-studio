#!/usr/bin/env node
/**
 * 单源协议生成器（Wave 3.1）：
 *   读取 `protocol/schema.json`，同步生成：
 *     1. `shared/protocol.generated.ts`（Host / Web / MCP 共用强类型契约）
 *     2. `worker/protocol_models.py`（Worker 协议常量 + Pydantic v2 懒加载校验模型，
 *        严格遵守冷启动铁律：不强制模块顶层 `import pydantic`）
 *
 * 用法：
 *   node tools/gen-protocol.ts          # 生成文件
 *   node tools/gen-protocol.ts --check  # 检查是否与单源一致（CI 门禁）
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SCHEMA_PATH = join(ROOT, 'protocol', 'schema.json')
const TS_OUT = join(ROOT, 'shared', 'protocol.generated.ts')
const PY_OUT = join(ROOT, 'worker', 'protocol_models.py')

const checkOnly = process.argv.includes('--check')

interface ProtocolSchema {
  protocolVersion: string
  compatProtocolVersion: string
  workerPhases: string[]
  jobStatuses: string[]
  requestTools: string[]
  errorCodes: string[]
  limits: {
    maxBatchCount: number
    minDimension: number
    maxDimension: number
    maxSteps: number
    maxPromptChars: number
    maxQueueDepth: number
  }
}

const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8')) as ProtocolSchema
const majorOf = (v: string) => Number.parseInt(String(v).split('.')[0] || '0', 10)
const protocolMajor = majorOf(schema.protocolVersion)

function renderTs(s: ProtocolSchema): string {
  const lit = (arr: string[]) => arr.map((x) => `'${x}'`).join(', ')
  return `// AUTO-GENERATED FROM protocol/schema.json — DO NOT EDIT BY HAND.
// Run: npm run protocol:gen

export const PROTOCOL_V3_VERSION = '${s.protocolVersion}' as const
export const PROTOCOL_COMPAT_VERSION = '${s.compatProtocolVersion}' as const
export const PROTOCOL_V3_MAJOR = ${protocolMajor} as const

export const WORKER_PHASES = [${lit(s.workerPhases)}] as const
export type WorkerPhase = (typeof WORKER_PHASES)[number]

export const JOB_STATUSES = [${lit(s.jobStatuses)}] as const
export type JobStatus = (typeof JOB_STATUSES)[number]

export const PROTOCOL_REQUEST_TOOLS = [${lit(s.requestTools)}] as const
export type ProtocolRequestTool = (typeof PROTOCOL_REQUEST_TOOLS)[number]

export const PROTOCOL_ERROR_CODES = [${lit(s.errorCodes)}] as const
export type ProtocolErrorCode = (typeof PROTOCOL_ERROR_CODES)[number]

export const PROTOCOL_LIMITS = {
  maxBatchCount: ${s.limits.maxBatchCount},
  minDimension: ${s.limits.minDimension},
  maxDimension: ${s.limits.maxDimension},
  maxSteps: ${s.limits.maxSteps},
  maxPromptChars: ${s.limits.maxPromptChars},
  maxQueueDepth: ${s.limits.maxQueueDepth},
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
      message: \`私有 Worker 协议版本过旧（v\${actualVersion || actualMajor}，当前客户端需要 v\${expectedMajor}.x），请升级 Worker 镜像后重连。\`,
    }
  }

  return {
    compatible: false,
    expectedMajor,
    actualVersion: actualVersion || 'unknown',
    actualMajor,
    upgradeRequired: false,
    message: \`私有 Worker 协议版本不兼容（远端：\${actualVersion || '未知'}，客户端期望：v\${expectedMajor}.x）。\`,
  }
}
`
}

function renderPy(s: ProtocolSchema): string {
  const pyTuple = (arr: string[]) => arr.map((x) => `"${x}"`).join(', ')
  return `"""AUTO-GENERATED FROM protocol/schema.json — DO NOT EDIT BY HAND.

Run: npm run protocol:gen

遵循冷启动铁律：模块顶层仅依赖 Python 标准库；Pydantic v2 校验在依赖安装就绪后按需懒加载。
"""

from __future__ import annotations

from typing import Any

PROTOCOL_V3_VERSION: str = "${s.protocolVersion}"
PROTOCOL_COMPAT_VERSION: str = "${s.compatProtocolVersion}"
PROTOCOL_V3_MAJOR: int = ${protocolMajor}

WORKER_PHASES: tuple[str, ...] = (${pyTuple(s.workerPhases)},)
JOB_STATUSES: tuple[str, ...] = (${pyTuple(s.jobStatuses)},)
PROTOCOL_REQUEST_TOOLS: tuple[str, ...] = (${pyTuple(s.requestTools)},)
PROTOCOL_ERROR_CODES: tuple[str, ...] = (${pyTuple(s.errorCodes)},)

PROTOCOL_LIMITS: dict[str, int] = {
    "max_batch_count": ${s.limits.maxBatchCount},
    "min_dimension": ${s.limits.minDimension},
    "max_dimension": ${s.limits.maxDimension},
    "max_steps": ${s.limits.maxSteps},
    "max_prompt_chars": ${s.limits.maxPromptChars},
    "max_queue_depth": ${s.limits.maxQueueDepth},
}


def validate_generate_envelope(payload: dict[str, Any]) -> tuple[bool, str]:
    """校验生成请求基础信封：优先使用已就绪的 Pydantic v2，否则走零依赖标准库校验。"""
    if not isinstance(payload, dict):
        return False, "payload must be a JSON object"

    tool = payload.get("tool", "generate")
    if not isinstance(tool, str) or tool not in PROTOCOL_REQUEST_TOOLS:
        return False, f"unsupported tool: {tool!r}"

    count = payload.get("count", 1)
    if not isinstance(count, int) or count < 1 or count > PROTOCOL_LIMITS["max_batch_count"]:
        return False, f"count out of range: {count!r}"

    for dim_key in ("width", "height"):
        if dim_key in payload and payload[dim_key] is not None:
            val = payload[dim_key]
            if not isinstance(val, int) or val < PROTOCOL_LIMITS["min_dimension"] or val > PROTOCOL_LIMITS["max_dimension"]:
                return False, f"{dim_key} out of range: {val!r}"

    steps = payload.get("steps")
    if steps is not None and (not isinstance(steps, int) or steps < 1 or steps > PROTOCOL_LIMITS["max_steps"]):
        return False, f"steps out of range: {steps!r}"

    prompt = payload.get("prompt")
    if prompt is not None and (not isinstance(prompt, str) or len(prompt) > PROTOCOL_LIMITS["max_prompt_chars"]):
        return False, "prompt exceeds max length"

    # 若环境已安装 Pydantic v2，执行更严格的 schema 类型校验（不阻塞标准库冷启）
    try:
        from pydantic import BaseModel, ConfigDict, Field, ValidationError  # type: ignore[import-not-found]
    except Exception:
        return True, ""

    class _GenerateEnvelopeModel(BaseModel):
        model_config = ConfigDict(extra="allow")
        tool: str = Field(default="generate")
        count: int = Field(default=1, ge=1, le=PROTOCOL_LIMITS["max_batch_count"])
        width: int | None = Field(default=None, ge=PROTOCOL_LIMITS["min_dimension"], le=PROTOCOL_LIMITS["max_dimension"])
        height: int | None = Field(default=None, ge=PROTOCOL_LIMITS["min_dimension"], le=PROTOCOL_LIMITS["max_dimension"])
        steps: int | None = Field(default=None, ge=1, le=PROTOCOL_LIMITS["max_steps"])
        prompt: str | None = Field(default=None, max_length=PROTOCOL_LIMITS["max_prompt_chars"])

    try:
        _GenerateEnvelopeModel.model_validate(payload)
    except ValidationError as exc:
        return False, str(exc.errors()[0].get("msg", "invalid_request"))
    return True, ""
`
}

const targets: Array<{ path: string; content: string }> = [
  { path: TS_OUT, content: renderTs(schema) },
  { path: PY_OUT, content: renderPy(schema) },
]

let drifted = false
for (const target of targets) {
  const current = existsSync(target.path) ? readFileSync(target.path, 'utf8') : null
  if (checkOnly) {
    if (current !== target.content) {
      console.error(`DRIFT: ${target.path} is out of sync with protocol/schema.json (run: npm run protocol:gen)`)
      drifted = true
    }
  } else {
    writeFileSync(target.path, target.content, 'utf8')
    console.log(`GENERATED: ${target.path}`)
  }
}

if (checkOnly) {
  if (drifted) process.exit(1)
  console.log('OK: protocol generated artifacts are in sync with protocol/schema.json')
}

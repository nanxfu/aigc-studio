#!/usr/bin/env node
/**
 * Wave 3 单源契约、私有 Worker v2→v3 升级指引与 Python 协议校验测试。
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { workerCompatibilityErrorOf } from '../server/providers/worker-connection.js'
import {
  evaluateProtocolHandshake,
  PROTOCOL_LIMITS,
  PROTOCOL_V3_MAJOR,
  PROTOCOL_V3_VERSION,
} from '../shared/protocol.generated.ts'
import { createCheckRunner } from './helpers/check.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const { check, summary } = createCheckRunner()

await check('单源 TS 契约：PROTOCOL_V3_VERSION 与 evaluateProtocolHandshake v2→v3 升级指引', () => {
  assert.equal(PROTOCOL_V3_VERSION, '3.0.0')
  assert.equal(PROTOCOL_V3_MAJOR, 3)
  assert.equal(PROTOCOL_LIMITS.maxBatchCount, 4)

  const ok = evaluateProtocolHandshake('3.2.0', 3)
  assert.equal(ok.compatible, true)
  assert.equal(ok.upgradeRequired, false)

  const old = evaluateProtocolHandshake('2.0.0', 3)
  assert.equal(old.compatible, false)
  assert.equal(old.upgradeRequired, true)
  assert.ok(old.upgradeCommand && old.upgradeCommand.includes('docker pull'))
  assert.ok(old.message.includes('v2.0.0'))
})

await check('workerCompatibilityErrorOf 遇到旧版本 Worker 返回结构化升级命令', () => {
  const err = workerCompatibilityErrorOf({ protocol_version: '2.0.0' }, 3)
  assert.ok(err)
  assert.equal(err.code, 'protocol_mismatch')
  assert.equal(err.upgradeRequired, true)
  assert.ok(typeof err.upgradeCommand === 'string' && err.upgradeCommand.length > 0)
  assert.equal(err.expectedMajor, 3)
  assert.equal(err.actualVersion, '2.0.0')
})

await check('Python 单源协议模型与 bootstrap_env 纯标准库可独立导入与校验', () => {
  const pyCode = [
    'import json',
    'from worker.protocol_models import PROTOCOL_V3_VERSION, validate_generate_envelope',
    'from worker.bootstrap_env import configure_hf_download_acceleration',
    'ok1, msg1 = validate_generate_envelope({"tool": "generate", "count": 2, "width": 1024, "height": 1024, "steps": 8, "prompt": "cat"})',
    'ok2, msg2 = validate_generate_envelope({"tool": "bad_tool", "count": 1})',
    'ok3, msg3 = validate_generate_envelope({"tool": "generate", "count": 99})',
    'env = {}',
    'acc = configure_hf_download_acceleration(env)',
    'print(json.dumps({"v": PROTOCOL_V3_VERSION, "ok1": ok1, "ok2": ok2, "ok3": ok3, "hf_xet": env.get("HF_XET_HIGH_PERFORMANCE"), "has_uv": acc["uv_bin"] is not None}))',
  ].join('; ')

  const res = spawnSync('python', ['-c', pyCode], { cwd: ROOT, encoding: 'utf8' })
  assert.equal(res.status, 0, `Python 校验执行失败：${res.stderr}`)
  const data = JSON.parse(res.stdout.trim())
  assert.equal(data.v, '3.0.0')
  assert.equal(data.ok1, true)
  assert.equal(data.ok2, false)
  assert.equal(data.ok3, false)
  assert.equal(data.hf_xet, '1')
})

summary()

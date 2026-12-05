#!/usr/bin/env node
/**
 * Vast.ai Provider 真机冒烟验收（默认不进 npm test）。
 *
 * 会真实抢单创建一台计费实例；脚本在成功、失败、超时、Ctrl-C 后都会调用 teardown，
 * 最后再列一次本账户活跃实例，确认本次实例已彻底销毁（不是只 stop）。
 *
 * 用法：
 *   node --env-file=.env test/vast-live.mjs
 *   node --env-file=.env test/vast-live.mjs --preset flux2-klein-4b --budget 0.55 --generate
 *   node --env-file=.env test/vast-live.mjs --workload 2d-heavy --budget 0.4 --generate --warm
 *
 * 参数：
 *   --preset <id>      仓库模型预设（有则按它推导 workload；否则用 --workload）
 *   --workload <id>    2d-light | 2d-heavy | 3d-trellis2 | video-ltx25（默认 2d-light 更便宜）
 *   --preference <id>  budget | balanced | fast
 *   --session <id>     quick | standard | heavy
 *   --budget <usd>     小时预算上限（默认 0.55）
 *   --timeout-sec <n>  实例启动 + 隧道 + 握手的总预算（默认 1200）
 *   --gen-timeout-sec  单次生图预算（默认 1200）
 *   --generate         实例就绪后跑一次出图（否则只验证到 Worker ready）
 *   --warm             在 --generate 后再跑一次热图（验证复用同一实例）
 *
 * 输出只打印 instance id / GPU / 状态 / 费用估算，不打印 API Key 或 Worker Token。
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { VAST } from '../shared/contract.js'
import { PRESETS } from '../shared/models.js'
import { createVastApi } from '../server/providers/vast-api.js'
import { createVastProvider } from '../server/providers/vast.js'
import { resolveWorkloadProfile } from '../server/providers/vast-host-selector.js'
import { probeWorkerConnection } from '../server/providers/worker-connection.js'
import { workspaceContext } from './helpers/fake-context.mjs'

function argOf(name, fallback = '') {
  const index = process.argv.indexOf(`--${name}`)
  if (index === -1) return fallback
  const value = process.argv[index + 1]
  return value && !value.startsWith('--') ? value : fallback
}

function hasFlag(name) {
  return process.argv.includes(`--${name}`)
}

async function workerRequest(endpointUrl, pathname, { token = '', method = 'GET', body = null, timeoutMs = 30000 } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`${endpointUrl}${pathname}`, {
      method,
      headers: {
        Accept: 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: controller.signal,
    })
    const text = await res.text()
    let json = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    return { ok: res.ok, status: res.status, json, text: text.slice(0, 300) }
  } catch (error) {
    return { ok: false, status: 0, error: String(error?.message ?? error) }
  } finally {
    clearTimeout(timer)
  }
}

async function runGenerate(endpointUrl, token, preset, label, timeoutSec) {
  const startedAt = Date.now()
  const deadline = startedAt + timeoutSec * 1000
  const sub = await workerRequest(endpointUrl, '/generate', {
    token,
    method: 'POST',
    timeoutMs: 30000,
    body: {
      tool: 'generate',
      result_mode: 'binary',
      pipeline: preset.pipeline,
      tasks: [
        {
          name: `vast-${label}`,
          prompt: 'a crisp studio photograph of a ceramic teapot beside a window at dawn, natural light',
          negative_prompt: preset.negativeHint || '',
          width: 1024,
          height: 1024,
          steps: preset.steps || 4,
          cfg: preset.cfg ?? 1,
          seed: label === 'warm' ? 43 : 42,
        },
      ],
    },
  })
  if (!sub.ok || !sub.json?.job_id) {
    throw new Error(`/generate(${label}) 失败: status=${sub.status} ${sub.error || sub.text}`)
  }
  const jobId = sub.json.job_id
  let lastLine = ''
  while (Date.now() < deadline) {
    const job = await workerRequest(endpointUrl, `/job?id=${encodeURIComponent(jobId)}`, { token, timeoutMs: 15000 })
    if (job.ok && job.json) {
      const status = job.json.status
      const step = job.json.progress?.step != null ? `${job.json.progress.step}/${job.json.progress.steps}` : ''
      const detail = job.json.progress?.detail || job.json.stage || ''
      const line = `${status} ${step} ${detail}`.trim()
      if (line && line !== lastLine) {
        lastLine = line
        console.log(`[live] gen(${label}) +${((Date.now() - startedAt) / 1000).toFixed(1)}s ${line}`)
      }
      if (['done', 'failed', 'error', 'cancelled'].includes(status)) {
        let artifactBytes = null
        let validPng = false
        let logsTail = null
        if (status === 'done') {
          const art = await fetch(`${endpointUrl}/artifact?id=${encodeURIComponent(jobId)}&index=0`, {
            headers: { Authorization: `Bearer ${token}` },
          })
          if (art.ok) {
            const buf = Buffer.from(await art.arrayBuffer())
            artifactBytes = buf.length
            validPng = buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
          }
        } else {
          const logsRes = await workerRequest(endpointUrl, '/logs?since=0', { token, timeoutMs: 10000 })
          logsTail = (Array.isArray(logsRes.json?.lines) ? logsRes.json.lines : []).slice(-25).join('\n')
        }
        return {
          status,
          elapsedSec: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
          artifactBytes,
          validPng,
          error: job.json.error ?? job.json.error_code ?? null,
          logsTail,
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 3000))
  }
  throw new Error(`/generate(${label}) 超时（${timeoutSec}s）`)
}

const apiKey = String(process.env.VAST_API_KEY ?? '').trim()
if (!apiKey) {
  console.error('缺少 VAST_API_KEY；请用 `node --env-file=.env test/vast-live.mjs` 运行')
  process.exit(2)
}

const presetId = argOf('preset', 'sdxl-lightning')
const preset = PRESETS.find((item) => item.id === presetId) ?? null
if (argOf('preset', '') && !preset) {
  console.error(`未知 preset: ${presetId}`)
  process.exit(2)
}
const workloadId = argOf('workload', '')
const workload = preset
  ? resolveWorkloadProfile({ presetId: preset.id })
  : resolveWorkloadProfile({ workloadId: workloadId || '2d-light' })
const preference = argOf('preference', VAST.defaultPreference)
const sessionMode = argOf('session', VAST.defaultSessionMode)
const maxHourlyBudget = Math.min(
  VAST.maxHourlyBudget,
  Math.max(VAST.minHourlyBudget, Number(argOf('budget', String(VAST.defaultMaxHourlyBudget))) || VAST.defaultMaxHourlyBudget),
)
const timeoutSec = Math.max(120, Number(argOf('timeout-sec', '1200')) || 1200)
const genTimeoutSec = Math.max(120, Number(argOf('gen-timeout-sec', '1200')) || 1200)
const doGenerate = hasFlag('generate')
const doWarm = hasFlag('warm')

const config = { apiKey, preference, maxHourlyBudget, sessionMode }
const workspace = await mkdtemp(join(tmpdir(), 'aigc-vast-live-'))
const ctx = workspaceContext(workspace)
const api = createVastApi({ ctx })
const provider = createVastProvider({
  ctx,
  api,
  log: {
    debug() {},
    info(line) {
      console.log(`[info] ${line}`)
    },
    warn(line) {
      console.warn(`[warn] ${line}`)
    },
    error(line) {
      console.error(`[error] ${line}`)
    },
  },
  options: { getVastConfig: () => config },
})

let handle = null
let destroyed = false
let runningAt = null
let hourlyPrice = 0

const onSigInt = async () => {
  if (handle) await provider.teardown({}, handle, { reason: 'sigint' }).catch(() => {})
  process.exit(130)
}
process.once('SIGINT', onSigInt)

try {
  const startedAt = Date.now()
  console.log(
    `[live] workload=${workload.id} disk=${workload.diskGb}GB download=${(workload.imageGb + workload.modelDownloadGb).toFixed(1)}GB ` +
      `preference=${preference} session=${sessionMode} budget<=$${maxHourlyBudget}/h`,
  )

  const provisioned = await provider.provision(
    { signal: new AbortController().signal, isCurrent: () => true },
    { presetId: preset?.id ?? '', onProgress: (event) => console.log(`[progress] ${event.phase} ${event.detail ?? ''}`) },
  )
  handle = provisioned.handle
  const token = provisioned.token
  console.log(`[live] created instance=${handle.instanceId} host=${handle.hostId ?? 'unknown'} gpu=${handle.gpuName}`)

  let endpointUrl = ''
  let lastLog = 0
  while (Date.now() - startedAt < timeoutSec * 1000) {
    const found = await provider.pollEndpoint({ signal: new AbortController().signal }, handle)
    if (found?.endpointUrl) {
      endpointUrl = found.endpointUrl
      runningAt = Date.now()
      break
    }
    const elapsed = Math.round((Date.now() - startedAt) / 1000)
    if (elapsed - lastLog >= 20) {
      lastLog = elapsed
      console.log(`[live] +${elapsed}s waiting for running + SSH`)
    }
    await new Promise((resolve) => setTimeout(resolve, 5000))
  }
  if (!endpointUrl) throw new Error(`等待实例 running 与 SSH 隧道超时（${timeoutSec}s）`)
  console.log(`[live] instance + tunnel ready in ${Math.round((Date.now() - startedAt) / 1000)}s at ${endpointUrl}`)

  let health = null
  while (Date.now() - startedAt < timeoutSec * 1000) {
    const probe = await probeWorkerConnection({ ctx, endpointUrl, token, timeoutMs: 10000 })
    if (probe.ok && probe.phase === 'ready') {
      health = probe
      break
    }
    const elapsed = Math.round((Date.now() - startedAt) / 1000)
    if (elapsed - lastLog >= 15) {
      lastLog = elapsed
      console.log(`[live] +${elapsed}s worker ${probe.phase ?? probe.error?.code ?? 'starting'}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 3000))
  }
  if (!health) throw new Error(`Worker /health 未在 ${timeoutSec}s 内就绪`)
  console.log(
    `[live] worker ready in ${Math.round((Date.now() - startedAt) / 1000)}s phase=${health.phase} ` +
      `gpu=${health.hardware?.gpu_name ?? 'unknown'} vram=${health.hardware?.vram_total_mb ?? '?'}MB`,
  )

  if (doGenerate) {
    if (!preset) throw new Error('--generate 需要 --preset 指向一个仓库模型预设')
    const cold = await runGenerate(endpointUrl, token, preset, 'cold', genTimeoutSec)
    console.log('[live] cold result:', JSON.stringify(cold))
    if (cold.status !== 'done' || !cold.validPng) throw new Error(`冷启生图失败: ${JSON.stringify(cold)}`)
    if (doWarm) {
      const warm = await runGenerate(endpointUrl, token, preset, 'warm', 300)
      console.log('[live] warm result:', JSON.stringify(warm))
      if (warm.status !== 'done' || !warm.validPng) throw new Error(`热图生成失败: ${JSON.stringify(warm)}`)
    }
  }

  const billedSec = runningAt ? (Date.now() - runningAt) / 1000 : 0
  hourlyPrice = Math.max(hourlyPrice, Number(handle.hourlyPrice ?? 0))
  console.log(
    `[live] summary: total=${((Date.now() - startedAt) / 1000).toFixed(1)}s billed≈${billedSec.toFixed(1)}s ` +
      `estCost≈$${((billedSec / 3600) * (hourlyPrice || 0)).toFixed(5)}（以 Vast 账单为准）`,
  )
} finally {
  process.off('SIGINT', onSigInt)
  if (handle) {
    let result = await provider.teardown({}, handle, { reason: 'live-end' }).catch((error) => ({ ok: false, detail: String(error?.message ?? error) }))
    for (let attempt = 0; attempt < 2 && !result.ok; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)))
      result = await provider.teardown({}, handle, { reason: 'live-end-retry' }).catch((error) => ({ ok: false, detail: String(error?.message ?? error) }))
    }
    destroyed = result.ok === true
    console.log(`[live] teardown instance=${handle.instanceId} ok=${destroyed} detail=${result.detail ?? ''}`)
  }

  // 二次核对：确认实例已不存在（不是只 stop）。
  let ownLeftover = false
  if (handle) {
    const state = await api.getInstance({ id: handle.instanceId, apiKey }).catch(() => undefined)
    ownLeftover = Boolean(state)
  }
  console.log(`[live] own instance still present=${ownLeftover}`)
  if (ownLeftover || (handle && !destroyed)) {
    console.error(
      `[live] 清理未完成！请到 Vast 控制台确认并销毁实例 ${handle?.instanceId ?? ''}；` +
        `待清理记录在 ${workspace}（下次启动会继续补销毁）`,
    )
    process.exitCode = 1
  } else {
    await rm(workspace, { recursive: true, force: true }).catch(() => {})
  }
}

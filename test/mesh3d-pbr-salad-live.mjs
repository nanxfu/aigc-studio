#!/usr/bin/env node
/**
 * M4.4b SaladCloud 24GB (aigc-worker-3d:edge) 真机闭环验收脚本（默认不进 npm test）。
 *
 * 验收内容：
 *  1. 启动 ghcr.io/nanxfu/aigc-worker-3d:edge（24GB+ GPU, 24GB RAM, 80GB 盘）；
 *  2. 校验 /health：worker_profile=3d-devel, capabilities.mesh3d.geometry=true, pbr=true；
 *  3. 2D -> 3D PBR -> 2D 显存切换闭环：
 *     - Step A: 2D 生图（sdxl-lightning 4 步，校验合法 PNG）；
 *     - Step B: 3D PBR（tool=mesh3d, model=hunyuan3d-2.1, texture=true, 40k 面），
 *               下载 /artifact 二进制 .glb，用 inspectGlb 校验 hasTexture / pbrChannels；
 *     - Step C: 再次 2D 生图（验证 3D 卸载后 2D 恢复无 OOM）；
 *  4. finally 强制删除容器组并二次复查确认清空，输出结构化 report.json 与成本估算。
 *
 * 用法：
 *   node --env-file=.env test/mesh3d-pbr-salad-live.mjs
 *   node --env-file=.env test/mesh3d-pbr-salad-live.mjs --image ghcr.io/nanxfu/aigc-worker-3d:edge --tier medium
 */

import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { PRESETS } from '../shared/contract.js'
import { downloadArtifact } from '../server/remote.js'
import { buildSaladContainerSpec, createSaladApi, pickSaladGpu } from '../server/providers/salad.js'
import { probeWorkerConnection } from '../server/providers/worker-connection.js'
import { workspaceContext } from './helpers/fake-context.mjs'
import { cleanupSaladGroup, requirePbrGlb } from './helpers/mesh3d-live-checks.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

function argOf(name, fallback = '') {
  const index = process.argv.indexOf(`--${name}`)
  if (index === -1) return fallback
  const value = process.argv[index + 1]
  return value && !value.startsWith('--') ? value : fallback
}

function hasFlag(name) {
  return process.argv.includes(`--${name}`)
}

async function workerRequest(endpointUrl, pathname, { token = '', method = 'GET', body = null, timeoutMs = 30_000 } = {}) {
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
    return { ok: res.ok, status: res.status, json, text: text.slice(0, 400) }
  } catch (error) {
    return { ok: false, status: 0, error: String(error?.message ?? error) }
  } finally {
    clearTimeout(timer)
  }
}

async function submitAndWaitJob(endpointUrl, token, payload, label, timeoutSec) {
  const startedAt = Date.now()
  const deadline = startedAt + timeoutSec * 1000
  const sub = await workerRequest(endpointUrl, '/generate', {
    token,
    method: 'POST',
    timeoutMs: 60_000,
    body: payload,
  })
  if (!sub.ok || !sub.json?.job_id) {
    throw new Error(`/generate(${label}) 提交失败: status=${sub.status} ${sub.error || sub.text}`)
  }
  const jobId = sub.json.job_id
  let lastLine = ''
  while (Date.now() < deadline) {
    const j = await workerRequest(endpointUrl, `/job?id=${encodeURIComponent(jobId)}`, { token, timeoutMs: 15_000 })
    if (j.ok && j.json) {
      const st = j.json.status
      const step = j.json.progress?.step != null ? `${j.json.progress.step}/${j.json.progress.steps}` : ''
      const detail = j.json.progress?.detail || j.json.stage || ''
      const line = `${st} ${step} ${detail}`.trim()
      if (line && line !== lastLine) {
        const sec = ((Date.now() - startedAt) / 1000).toFixed(1)
        console.log(`[salad-3d] ${label} +${sec}s ${line}`)
        lastLine = line
      }
      if (st === 'done' || st === 'failed' || st === 'error' || st === 'cancelled') {
        const elapsedSec = Number(((Date.now() - startedAt) / 1000).toFixed(2))
        if (st !== 'done') {
          const logsRes = await workerRequest(endpointUrl, '/logs?since=0', { token, timeoutMs: 10_000 })
          const lines = Array.isArray(logsRes.json?.lines) ? logsRes.json.lines : []
          return {
            ok: false,
            status: st,
            jobId,
            elapsedSec,
            error: j.json.error ?? j.json.error_code ?? null,
            result: j.json.result ?? null,
            logsTail: lines.slice(-40).join('\n'),
          }
        }
        const artifact = j.json.results?.[0]
        if (!artifact?.sha256 || j.json.results.length !== 1) throw new Error(`${label}: Worker 必须返回一份产物描述及 SHA-256`)
        const downloadDir = await mkdtemp(join(tmpdir(), 'aigc-3d-artifact-'))
        let buf
        try {
          const destPath = join(downloadDir, 'artifact.bin')
          await downloadArtifact(endpointUrl, token, jobId, 0, { destPath, sha256: artifact.sha256 })
          buf = await readFile(destPath)
        } finally {
          await rm(downloadDir, { recursive: true, force: true })
        }
        const snapshot = await workerRequest(endpointUrl, '/health', { token })
        return {
          ok: true,
          status: st,
          jobId,
          elapsedSec,
          bytes: buf.length,
          sha256: createHash('sha256').update(buf).digest('hex'),
          buffer: buf,
          artifact,
          gpuMemory: snapshot.json?.gpu_memory ?? null,
          result: j.json,
        }
      }
    }
    await new Promise((r) => setTimeout(r, 3000))
  }
  const logsRes = await workerRequest(endpointUrl, '/logs?since=0', { token, timeoutMs: 10_000 }).catch(() => null)
  const lines = Array.isArray(logsRes?.json?.lines) ? logsRes.json.lines : []
  if (lines.length) console.error(`[salad-3d] ${label} timeout logs:\n${lines.slice(-40).join('\n')}`)
  throw new Error(`/generate(${label}) 超时（${timeoutSec}s）`)
}

function isValidPng(buf) {
  return buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
}

async function main() {
  const apiKey = String(process.env.SALAD_API_KEY ?? '').trim()
  const org = String(process.env.SALAD_ORG ?? '').trim().toLowerCase()
  const project = String(process.env.SALAD_PROJECT ?? 'default').trim().toLowerCase()
  const hfToken = String(process.env.HF_TOKEN ?? '').trim()
  if (!apiKey || !org) {
    console.error('缺少 SALAD_API_KEY / SALAD_ORG；请用 `node --env-file=.env test/mesh3d-pbr-salad-live.mjs` 运行')
    process.exit(2)
  }

  const image = argOf('image', 'ghcr.io/nanxfu/aigc-worker-3d:edge')
  const tier = argOf('tier', 'medium')
  const gpuOverride = argOf('gpu', '')
  const pendingTimeoutSec = Math.max(120, Number(argOf('pending-timeout-sec', '600')) || 600)
  const deployTimeoutSec = Math.max(300, Number(argOf('deploy-timeout-sec', '1200')) || 1200)
  const pbrTimeoutSec = Math.max(300, Number(argOf('pbr-timeout-sec', '1800')) || 1800)
  const skip2dSwitch = hasFlag('skip-2d-switch')
  const multiGpu = hasFlag('multi-gpu')
  const maxPrice = Number(argOf('max-price', '0.25')) || 0.25
  const sourcePath = resolve(root, argOf('source', 'bench-results/gpu-live/2026-11-23T15-36-01/02-cutout-birefnet.png'))

  const outDir = join(root, 'bench-results', 'mesh3d-pbr-salad', new Date().toISOString().replace(/[:.]/g, '-'))
  await mkdir(outDir, { recursive: true })
  const workspace = await mkdtemp(join(tmpdir(), 'aigc-salad-3d-'))
  const ctx = workspaceContext(workspace)
  const api = createSaladApi({ ctx })

  const preset2d = PRESETS.find((item) => item.id === 'sdxl-lightning')
  const sourceB64 = (await readFile(sourcePath)).toString('base64')
  const groupName = `aigc-studio-3d-${randomBytes(4).toString('hex')}`
  const workerToken = randomBytes(32).toString('hex')

  const report = {
    startedAt: new Date().toISOString(),
    image,
    tier,
    groupName,
    gpu: null,
    hourlyPrice: 0,
    health: null,
    step2dBefore: null,
    step3dPbr: null,
    step2dAfter: null,
    cleanup: null,
    error: null,
  }

  let createAttempted = false
  let runningAt = null
  const onSigInt = async () => {
    if (createAttempted) {
      report.cleanup = await cleanupSaladGroup(api, { org, project, name: groupName, apiKey })
      report.finishedAt = new Date().toISOString()
      await writeFile(join(outDir, 'report.json'), JSON.stringify(report, null, 2), 'utf8')
    }
    process.exit(130)
  }
  process.once('SIGINT', onSigInt)

  try {
    const startedAt = Date.now()
    const gpusDoc = await api.listGpuClasses({ org, apiKey })
    const picked = pickSaladGpu(gpusDoc?.items, {
      tier,
      requiredVramGb: 24,
      override: gpuOverride,
    })
    report.gpu = { id: picked.id, name: picked.name, vramGb: picked.vramGb }
    report.hourlyPrice = Number(picked?.prices?.[tier] ?? 0)
    console.log(`[salad-3d] image=${image} gpu=${picked.name} (${picked.vramGb}GB) tier=${tier} ($${report.hourlyPrice}/hr)`)

    const spec = buildSaladContainerSpec({
      hfToken,
      groupName,
      gpu: picked,
      tier,
      workerToken,
      image,
      presetId: 'sdxl-lightning',
    })
    if (multiGpu && Array.isArray(gpusDoc?.items)) {
      const pool = gpusDoc.items.filter((g) => {
        const name = String(g?.name ?? '')
        if (!/(3090|A5000|5090 Laptop|4090 D|4090 \(24)/i.test(name)) return false
        const priceObj = (g.prices || []).find((p) => p.priority === tier)
        const price = Number(priceObj?.price ?? 999)
        return price > 0 && price <= maxPrice
      })
      if (pool.length > 0) {
        spec.container.resources.gpu_classes = pool.map((g) => g.id)
        report.gpuPool = pool.map((g) => g.name)
        console.log(`[salad-3d] multi-gpu pool (${pool.length}): ${report.gpuPool.join(', ')}`)
      }
    }
    // 20GB RAM + 50GB 临时盘：覆盖 7.37GB Shape + 6.88GB Paint 权重，同时保持充足的 Salad 节点池
    spec.container.resources.memory = 20480
    spec.container.resources.storage_amount = 50 * 1024 * 1024 * 1024
    spec.container.environment_variables.AIGC_WORKER_PROFILE = '3d-devel'
    spec.container.environment_variables.AIGC_WORKER_MODEL = ''

    // Record the cleanup identity before the request: an API timeout can follow a successful create.
    await writeFile(join(outDir, 'report.json'), JSON.stringify(report, null, 2), 'utf8')
    createAttempted = true
    await api.createContainer({ org, project, apiKey, body: spec })
    console.log(`[salad-3d] created group=${groupName}, waiting for gateway...`)

    let endpointUrl = ''
    let lastLog = 0
    let deployStartedAt = null
    while (true) {
      const container = await api.getContainer({ org, project, name: groupName, apiKey, allow404: true }).catch(() => null)
      const state = container?.current_state?.status || ''
      const dns = container?.networking?.dns || ''
      if (state === 'running' && dns) {
        endpointUrl = `https://${dns}`
        runningAt = Date.now()
        break
      }
      if (state === 'deploying' && !deployStartedAt) {
        deployStartedAt = Date.now()
        console.log(`[salad-3d] entered deploying at +${Math.round((deployStartedAt - startedAt) / 1000)}s (reset deploy timeout=${deployTimeoutSec}s)`)
      }
      const now = Date.now()
      if (!deployStartedAt && now - startedAt >= pendingTimeoutSec * 1000) {
        throw new Error(`等待 Salad 节点分配超时（pending ${pendingTimeoutSec}s）`)
      }
      if (deployStartedAt && now - deployStartedAt >= deployTimeoutSec * 1000) {
        throw new Error(`等待 Salad 镜像拉取与启动超时（deploying ${deployTimeoutSec}s）`)
      }
      const elapsed = Math.round((now - startedAt) / 1000)
      if (elapsed - lastLog >= 20) {
        lastLog = elapsed
        console.log(`[salad-3d] +${elapsed}s state=${state || 'pending'}`)
      }
      await new Promise((r) => setTimeout(r, 4000))
    }
    console.log(`[salad-3d] gateway ready in ${Math.round((Date.now() - startedAt) / 1000)}s`)

    let health = null
    const healthDeadline = Date.now() + 300 * 1000
    while (Date.now() < healthDeadline) {
      const probe = await probeWorkerConnection({ ctx, endpointUrl, token: workerToken, timeoutMs: 10_000 })
      if (probe.ok && probe.phase === 'ready') {
        health = probe
        break
      }
      const elapsed = Math.round((Date.now() - startedAt) / 1000)
      if (elapsed - lastLog >= 15) {
        lastLog = elapsed
        console.log(`[salad-3d] +${elapsed}s worker phase=${probe.phase ?? probe.error?.code ?? 'starting'}`)
      }
      await new Promise((r) => setTimeout(r, 3000))
    }
    if (!health) throw new Error('Worker /health 未在 300s 内就绪')
    report.health = {
      worker_profile: health.workerProfile ?? health.capabilities?.worker_profile ?? null,
      capabilities_mesh3d: health.capabilities?.mesh3d ?? null,
      hardware: health.hardware ?? null,
    }
    console.log(`[salad-3d] health:`, JSON.stringify(report.health))
    if (report.health.worker_profile !== '3d-devel') throw new Error('Worker profile 不是 3d-devel')
    if (health.capabilities?.mesh3d?.pbr !== true) {
      throw new Error(`容器未上报 capabilities.mesh3d.pbr=true: ${JSON.stringify(health.capabilities?.mesh3d)}`)
    }

    // Step A: 2D 生图（2D -> 3D -> 2D 切换前半段）
    if (!skip2dSwitch) {
      const r2d1 = await submitAndWaitJob(
        endpointUrl,
        workerToken,
        {
          tool: 'generate',
          result_mode: 'binary',
          pipeline: preset2d.pipeline,
          tasks: [{
            name: 'switch-2d-before',
            prompt: 'a clean studio product photo of a brass compass on white background',
            negative_prompt: preset2d.negativeHint || '',
            width: 1024,
            height: 1024,
            steps: preset2d.steps || 4,
            cfg: preset2d.cfg ?? 1,
            seed: 42,
          }],
        },
        '2d-before',
        600,
      )
      report.step2dBefore = { ok: r2d1.ok, elapsedSec: r2d1.elapsedSec, bytes: r2d1.bytes, validPng: r2d1.ok && isValidPng(r2d1.buffer), error: r2d1.error ?? null }
      if (!r2d1.ok || !isValidPng(r2d1.buffer)) throw new Error(`2D 前置生图失败: ${JSON.stringify(r2d1.error || r2d1.logsTail)}`)
      await writeFile(join(outDir, '00-2d-before.png'), r2d1.buffer)
    }

    // Step B: Hunyuan3D-2.1 PBR 生成
    const r3d = await submitAndWaitJob(
      endpointUrl,
      workerToken,
      {
        tool: 'mesh3d',
        jobId: `mesh3d-pbr-salad-${Date.now()}`,
        result_mode: 'binary',
        reference: { image_b64: sourceB64 },
        mesh3d: { model: 'hunyuan3d-2.1', targetFaces: 40000, texture: true },
      },
      'mesh3d-pbr',
      pbrTimeoutSec,
    )
    if (!r3d.ok) {
      report.step3dPbr = { ok: false, elapsedSec: r3d.elapsedSec, error: r3d.error, logsTail: r3d.logsTail }
      throw new Error(`Hunyuan3D-2.1 PBR 失败: ${JSON.stringify(r3d.error)}\n${r3d.logsTail}`)
    }
    const glbPath = join(outDir, '01-hunyuan3d-2.1-pbr.glb')
    await writeFile(glbPath, r3d.buffer)
    const inspection = requirePbrGlb(r3d.buffer, r3d.artifact)
    report.step3dPbr = {
      ok: true,
      elapsedSec: r3d.elapsedSec,
      bytes: r3d.bytes,
      sha256: r3d.sha256,
      workerResult: r3d.result,
      gpuMemory: r3d.gpuMemory,
      inspection,
    }
    console.log(`[salad-3d] PBR GLB ok:`, JSON.stringify(report.step3dPbr))

    // Step C: 3D -> 2D 显存切换验证
    if (!skip2dSwitch) {
      const r2d2 = await submitAndWaitJob(
        endpointUrl,
        workerToken,
        {
          tool: 'generate',
          result_mode: 'binary',
          pipeline: preset2d.pipeline,
          tasks: [{
            name: 'switch-2d-after',
            prompt: 'a clean studio product photo of a ceramic mug on warm desk',
            negative_prompt: preset2d.negativeHint || '',
            width: 1024,
            height: 1024,
            steps: preset2d.steps || 4,
            cfg: preset2d.cfg ?? 1,
            seed: 43,
          }],
        },
        '2d-after',
        600,
      )
      report.step2dAfter = { ok: r2d2.ok, elapsedSec: r2d2.elapsedSec, bytes: r2d2.bytes, validPng: r2d2.ok && isValidPng(r2d2.buffer), error: r2d2.error ?? null }
      if (!r2d2.ok || !isValidPng(r2d2.buffer)) throw new Error(`3D->2D 恢复生图失败: ${JSON.stringify(r2d2.error || r2d2.logsTail)}`)
      await writeFile(join(outDir, '02-2d-after.png'), r2d2.buffer)
    }

    report.acceptance = skip2dSwitch ? 'pbr-only-pass' : 'pass'
    console.log(`[salad-3d] PASSED: ${report.acceptance}`)
  } catch (error) {
    report.error = String(error?.message ?? error)
    report.acceptance = 'fail'
    console.error(`[salad-3d] FAILED:`, report.error)
    process.exitCode = 1
  } finally {
    process.off('SIGINT', onSigInt)
    report.cleanup = createAttempted
      ? await cleanupSaladGroup(api, { org, project, name: groupName, apiKey })
      : { deleted: false, confirmedAbsent: true, ownLeftover: false }
    report.finishedAt = new Date().toISOString()
    // Running-state wall time is an estimate, including failure and cleanup; it is not a provider invoice.
    report.runningSec = runningAt ? Number(((Date.now() - runningAt) / 1000).toFixed(1)) : 0
    report.estCostUsd = Number(((report.runningSec / 3600) * report.hourlyPrice).toFixed(5))
    await writeFile(join(outDir, 'report.json'), JSON.stringify(report, null, 2), 'utf8')
    await rm(workspace, { recursive: true, force: true }).catch(() => {})
    console.log(`[salad-3d] cleanup=${JSON.stringify(report.cleanup)} report=${outDir}`)
    if (!report.cleanup.confirmedAbsent) process.exitCode = 1
  }
}

main()

#!/usr/bin/env node
/**
 * 外置配置驱动的 SaladCloud 模型/LoRA 选型批跑脚手架。
 *
 * 用法：
 *   node --env-file=.env tools/bench-realism/run.mjs
 *   node --env-file=.env tools/bench-realism/run.mjs --config tools/bench-realism/config.json --out bench-results/realism-select
 *   node --env-file=.env tools/bench-realism/run.mjs --candidates z-image-turbo --prompts 01-closeup-skin,02-fullbody-gym
 *   node --env-file=.env tools/bench-realism/run.mjs --dry-run
 *   node --env-file=.env tools/bench-realism/run.mjs --html-only
 *
 * 安全保证：
 * - 不打印任何 API Key / HF_TOKEN / Worker Token；
 * - 每个候选跑完或异常中断都会强制 teardown，并核验 aigc-studio-* 容器组残留为空。
 */

import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { SALAD } from '../../shared/contract.js'
import { PRESETS } from '../../shared/models.js'
import { buildSaladContainerSpec, createSaladApi, requiredVramGbOf } from '../../server/providers/salad.js'
import { probeWorkerConnection } from '../../server/providers/worker-connection.js'
import { workspaceContext } from '../../test/helpers/fake-context.mjs'

const REPO_ROOT = process.cwd()

function argOf(name, fallback = '') {
  const index = process.argv.indexOf(`--${name}`)
  if (index === -1) return fallback
  const value = process.argv[index + 1]
  return value && !value.startsWith('--') ? value : fallback
}

function hasFlag(name) {
  return process.argv.includes(`--${name}`)
}

function liveContext(workspace) {
  const base = workspaceContext(workspace)
  return {
    ...base,
    subprocess: {
      async resolveExecutable(name) {
        return name
      },
      spawn({ argv, cwd, signal }) {
        const child = spawn(argv[0], argv.slice(1), {
          cwd: cwd ?? process.cwd(),
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        const out = []
        const err = []
        child.stdout.on('data', (chunk) => out.push(chunk))
        child.stderr.on('data', (chunk) => err.push(chunk))
        const done = new Promise((resolveDone) => {
          child.on('error', (error) => resolveDone({ exitCode: -1, error: String(error?.message ?? error) }))
          child.on('close', (code, sig) => resolveDone({ exitCode: code ?? -1, signal: sig }))
        })
        signal?.addEventListener?.('abort', () => child.kill())
        return {
          stdin: child.stdin,
          done,
          collected: {
            stdout: { readFrom: () => ({ text: Buffer.concat(out).toString('utf8') }) },
            stderr: { readFrom: () => ({ text: Buffer.concat(err).toString('utf8') }) },
          },
          terminate: async () => child.kill(),
          waitForExit: () => done,
        }
      },
    },
  }
}

async function writeAtomic(filePath, data) {
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`
  await writeFile(tmp, data)
  await rename(tmp, filePath)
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
    return { ok: res.ok, status: res.status, json, text: text.slice(0, 300) }
  } catch (error) {
    return { ok: false, status: 0, error: String(error?.message ?? error) }
  } finally {
    clearTimeout(timer)
  }
}

function buildPipelineSpec(preset, candidate) {
  const basePipeline = structuredClone(preset.pipeline ?? {})
  if (candidate.variantId && Array.isArray(preset.variants)) {
    const v = preset.variants.find((item) => item.id === candidate.variantId)
    if (!v) throw new Error(`候选 ${candidate.id} 指定的 variantId 不存在: ${candidate.variantId}`)
    Object.assign(basePipeline, structuredClone(v.pipeline ?? {}))
  }
  if (candidate.pipelineOverrides && typeof candidate.pipelineOverrides === 'object') {
    Object.assign(basePipeline, structuredClone(candidate.pipelineOverrides))
  }
  return basePipeline
}

async function runSingleTask({ endpointUrl, token, pipeline, preset, candidate, promptItem, defaults }) {
  const startedAt = Date.now()
  const timeoutSec = Number(candidate.genTimeoutSec ?? defaults.genTimeoutSec ?? 900)
  const deadline = startedAt + timeoutSec * 1000
  const width = Number(promptItem.width ?? candidate.width ?? defaults.width ?? 1024)
  const height = Number(promptItem.height ?? candidate.height ?? defaults.height ?? 1024)
  const steps = Number(candidate.steps ?? preset.steps ?? 8)
  const cfg = candidate.cfg ?? preset.cfg ?? 1
  const seed = Number(promptItem.seed ?? candidate.seed ?? defaults.seed ?? 42)
  const negativePrompt = (candidate.supportsNegative ?? preset.supportsNegative)
    ? String(promptItem.negative ?? preset.negativeHint ?? '')
    : ''

  const sub = await workerRequest(endpointUrl, '/generate', {
    token,
    method: 'POST',
    timeoutMs: 30_000,
    body: {
      tool: 'generate',
      result_mode: 'binary',
      pipeline,
      tasks: [
        {
          name: `${candidate.id}-${promptItem.id}`,
          prompt: promptItem.prompt,
          negative_prompt: negativePrompt,
          width,
          height,
          steps,
          cfg,
          seed,
        },
      ],
    },
  })
  if (!sub.ok || !sub.json?.job_id) {
    throw new Error(`/generate 失败: status=${sub.status} ${sub.error || sub.text}`)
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
        console.log(`[bench] ${candidate.id}/${promptItem.id} +${sec}s ${line}`)
        lastLine = line
      }
      if (st === 'done' || st === 'failed' || st === 'error' || st === 'cancelled') {
        if (st === 'done') {
          const art = await fetch(`${endpointUrl}/artifact?id=${encodeURIComponent(jobId)}&index=0`, {
            headers: { Authorization: `Bearer ${token}` },
          })
          if (!art.ok) throw new Error(`/artifact 拉取失败: status=${art.status}`)
          const buf = Buffer.from(await art.arrayBuffer())
          const validPng = buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
          if (!validPng) throw new Error(`返回产物不是有效 PNG (${buf.length} bytes)`)
          return {
            ok: true,
            buffer: buf,
            meta: {
              candidateId: candidate.id,
              presetId: preset.id,
              promptId: promptItem.id,
              promptName: promptItem.name,
              width,
              height,
              steps,
              cfg,
              seed,
              elapsedSec: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
              bytes: buf.length,
              createdAt: new Date().toISOString(),
            },
          }
        }
        const logsRes = await workerRequest(endpointUrl, '/logs?since=0', { token, timeoutMs: 10_000 }).catch(() => null)
        const lines = Array.isArray(logsRes?.json?.lines) ? logsRes.json.lines : []
        throw new Error(`任务结束 status=${st} error=${j.json.error ?? j.json.error_code ?? 'unknown'}\n${lines.slice(-20).join('\n')}`)
      }
    }
    await new Promise((r) => setTimeout(r, 3000))
  }
  const logsRes = await workerRequest(endpointUrl, '/logs?since=0', { token, timeoutMs: 10_000 }).catch(() => null)
  const lines = Array.isArray(logsRes?.json?.lines) ? logsRes.json.lines : []
  if (lines.length > 0) {
    console.error(`[bench] timeout logsTail:\n${lines.slice(-25).join('\n')}`)
  }
  throw new Error(`任务超时 (${timeoutSec}s)`)
}

function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

async function generateCompareHtml({ outDir, config, candidates, prompts, runStats }) {
  const rowsHtml = []
  for (const p of prompts) {
    const cells = []
    for (const c of candidates) {
      const relImg = `${c.id}/${p.id}.png`
      const absImg = join(outDir, c.id, `${p.id}.png`)
      const absMeta = join(outDir, c.id, `${p.id}.json`)
      let meta = null
      if (existsSync(absMeta)) {
        try {
          meta = JSON.parse(await readFile(absMeta, 'utf8'))
        } catch {
          meta = null
        }
      }
      if (existsSync(absImg)) {
        const badge = meta ? `${meta.elapsedSec}s · ${meta.steps}步 · ${Math.round(meta.bytes / 1024)}KB` : '已完成'
        cells.push(`
          <td class="cell">
            <a href="${escapeHtml(relImg)}" target="_blank">
              <img src="${escapeHtml(relImg)}" loading="lazy" alt="${escapeHtml(c.id)} ${escapeHtml(p.id)}" />
            </a>
            <div class="meta">${escapeHtml(badge)}</div>
          </td>
        `)
      } else {
        cells.push(`<td class="cell empty">未生成</td>`)
      }
    }
    rowsHtml.push(`
      <tr>
        <th class="prompt-col">
          <div class="pname">${escapeHtml(p.name)}</div>
          <div class="pid">${escapeHtml(p.id)}</div>
          <details><summary>查看提示词</summary><p class="ptext">${escapeHtml(p.prompt)}</p></details>
        </th>
        ${cells.join('\n')}
      </tr>
    `)
  }

  const headers = candidates
    .map((c) => {
      const st = runStats[c.id]
      const info = st ? `GPU: ${st.gpuName} · 预估 $${st.estCostUsd}` : c.notes || ''
      return `<th class="model-col"><div>${escapeHtml(c.label)}</div><div class="sub">${escapeHtml(info)}</div></th>`
    })
    .join('\n')

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(config.title || '模型选型对比')}</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; padding: 20px; background: #111317; color: #e6e8ec; font-family: system-ui, -apple-system, sans-serif; }
  h1 { margin: 0 0 8px; font-size: 20px; }
  .toolbar { display: flex; gap: 12px; align-items: center; margin-bottom: 16px; font-size: 13px; color: #9aa3b2; }
  button { background: #232834; color: #e6e8ec; border: 1px solid #384152; border-radius: 6px; padding: 6px 12px; cursor: pointer; }
  button:hover { background: #2d3444; }
  table { width: 100%; border-collapse: collapse; table-layout: fixed; }
  th, td { border: 1px solid #262b36; vertical-align: top; padding: 10px; }
  th.prompt-col { width: 240px; text-align: left; background: #161920; }
  th.model-col { background: #161920; text-align: left; }
  .pname { font-weight: 600; font-size: 14px; margin-bottom: 4px; }
  .pid, .sub, .meta { font-size: 12px; color: #9aa3b2; }
  .ptext { font-size: 12px; line-height: 1.5; color: #c4cbd8; white-space: pre-wrap; margin: 6px 0 0; }
  .cell img { width: 100%; height: auto; display: block; border-radius: 6px; transition: filter 0.15s ease; }
  body.blur-mode .cell img { filter: blur(22px); }
  body.blur-mode .cell img:hover { filter: blur(0); }
  .meta { margin-top: 6px; }
  .empty { color: #667085; text-align: center; padding: 40px 10px; }
</style>
</head>
<body>
  <h1>${escapeHtml(config.title || '模型选型对比')}</h1>
  <div class="toolbar">
    <button id="toggleBlur" type="button">切换防社死模糊 (B)</button>
    <span>点击图片可新标签查看原图；悬停可临时去模糊</span>
  </div>
  <table>
    <thead>
      <tr>
        <th class="prompt-col">场景</th>
        ${headers}
      </tr>
    </thead>
    <tbody>
      ${rowsHtml.join('\n')}
    </tbody>
  </table>
<script>
  const btn = document.getElementById('toggleBlur');
  const toggle = () => document.body.classList.toggle('blur-mode');
  btn.addEventListener('click', toggle);
  window.addEventListener('keydown', (e) => { if (e.key === 'b' || e.key === 'B') toggle(); });
</script>
</body>
</html>`

  const htmlPath = join(outDir, 'compare.html')
  await writeAtomic(htmlPath, html)
  return htmlPath
}

async function runBatchOnSharedSalad({ tasks, defaults, outDir, envCfg }) {
  const tier = String(argOf('tier', defaults.tier ?? 'high'))
  const bootTimeoutSec = Number(argOf('boot-timeout-sec', String(defaults.bootTimeoutSec ?? 1200))) || 1200
  const memMb = Number(argOf('ram-mb', '16384')) || 16384
  const diskGb = Number(argOf('disk-gb', '50')) || 50
  const minVramOverride = Number(argOf('min-vram', '0')) || 0
  const maxReqVram = minVramOverride > 0
    ? minVramOverride
    : Math.max(
        12,
        ...tasks.map((t) => requiredVramGbOf(t.preset.id, t.candidate.variantId || '')),
      )

  const workspace = await mkdtemp(join(tmpdir(), 'aigc-bench-salad-'))
  const ctx = liveContext(workspace)
  const api = createSaladApi({ ctx })
  const groupName = `aigc-studio-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`
  const workerToken = randomBytes(24).toString('hex')

  let created = false
  let runningAt = null
  const onSigInt = async () => {
    if (created) await api.deleteContainer({ org: envCfg.org, project: envCfg.project, name: groupName, apiKey: envCfg.apiKey }).catch(() => {})
    process.exit(130)
  }
  process.once('SIGINT', onSigInt)

  try {
    const startedAt = Date.now()
    const gpusDoc = await api.listGpuClasses({ org: envCfg.org, apiKey: envCfg.apiKey })
    const preferredNames = [
      'RTX 4060 Ti (16 GB)',
      'RTX 4080 (16 GB)',
      'RTX 4090 Laptop (16 GB)',
      'RTX 4070 Ti Super (16 GB)',
      'RTX 3090 (24 GB)',
      'RTX 3090 Ti (24 GB)',
      'RTX A5000 (24 GB)',
      'RTX 4090 (24 GB)',
      'RTX 4090 D (24 GB)',
    ]
    const allGpus = Array.isArray(gpusDoc?.items) ? gpusDoc.items : []
    const matchedGpus = []
    for (const name of preferredNames) {
      const g = allGpus.find((item) => item?.name === name)
      if (!g) continue
      const m = /\((\d+)\s*GB\)/i.exec(g.name || '')
      const vramGb = m ? Number(m[1]) : 0
      if (vramGb >= maxReqVram) matchedGpus.push(g)
    }
    if (matchedGpus.length === 0) {
      throw new Error(`未找到满足 >=${maxReqVram}GB 显存的 SaladCloud GPU`)
    }

    const workerImage = String(argOf('image', SALAD.workerImage)).trim() || SALAD.workerImage
    const spec = buildSaladContainerSpec({
      hfToken: envCfg.hfToken,
      groupName,
      gpu: { id: matchedGpus[0].id, vramGb: maxReqVram },
      tier,
      workerToken,
      image: workerImage,
      countryCodes: [],
      presetId: 'bench-batch',
    })
    spec.container.resources.gpu_classes = matchedGpus.map((g) => g.id)
    spec.container.resources.memory = memMb
    spec.container.resources.storage_amount = diskGb * 1024 * 1024 * 1024
    delete spec.country_codes

    console.log(
      `[bench] 创建多卡联合抢占容器组 ${groupName}: gpus=[${matchedGpus.map((g) => g.name).join(', ')}] ram=${memMb}MB disk=${diskGb}GB tier=${tier}`,
    )
    const createdDoc = await api.createContainer({
      org: envCfg.org,
      project: envCfg.project,
      apiKey: envCfg.apiKey,
      body: spec,
    })
    created = true
    const dns = String(createdDoc?.networking?.dns ?? '').trim()
    const endpointUrl = dns ? (dns.startsWith('http') ? dns : `https://${dns}`) : ''
    if (!endpointUrl) throw new Error('容器组未返回 Gateway DNS 地址')
    console.log(`[bench] 已创建容器组 ${groupName}，等待 SaladCloud 从 ${matchedGpus.length} 款卡池中分配首台空闲节点...`)

    let lastStatusKey = ''
    let lastLog = 0
    while (Date.now() - startedAt < bootTimeoutSec * 1000) {
      const doc = await api.getContainer({
        org: envCfg.org,
        project: envCfg.project,
        name: groupName,
        apiKey: envCfg.apiKey,
        allow404: true,
      }).catch((err) => {
        console.warn(`[bench] 轮询网络抖动（自动重试）: ${err?.message ?? err}`)
        return null
      })
      if (!doc) {
        await new Promise((r) => setTimeout(r, 4000))
        continue
      }
      const st = String(doc?.current_state?.status ?? 'pending')
      const counts = doc?.current_state?.instance_status_counts ?? {}
      const key = `${st}:${counts.allocating_count ?? 0}/${counts.creating_count ?? 0}/${counts.running_count ?? 0}`
      const elapsed = Math.round((Date.now() - startedAt) / 1000)
      if (key !== lastStatusKey || elapsed - lastLog >= 20) {
        lastStatusKey = key
        lastLog = elapsed
        console.log(`[bench] +${elapsed}s status=${key}`)
      }
      if (st === 'running' && Number(counts.running_count ?? 0) > 0) {
        runningAt = Date.now()
        break
      }
      await new Promise((r) => setTimeout(r, 4000))
    }
    if (!runningAt) throw new Error(`等待容器组就绪超时 (${bootTimeoutSec}s)`)

    let health = null
    while (Date.now() - startedAt < bootTimeoutSec * 1000) {
      const probe = await probeWorkerConnection({ ctx, endpointUrl, token: workerToken, timeoutMs: 10_000 })
      if (probe.ok && probe.phase === 'ready') {
        health = probe
        break
      }
      const elapsed = Math.round((Date.now() - startedAt) / 1000)
      if (elapsed - lastLog >= 15) {
        lastLog = elapsed
        console.log(`[bench] +${elapsed}s worker ${probe.phase ?? probe.error?.code ?? 'starting'}`)
      }
      await new Promise((r) => setTimeout(r, 3000))
    }
    if (!health) throw new Error(`Worker /health 超时 (${bootTimeoutSec}s)`)
    const gpuName = health.hardware?.gpu_name ?? 'Salad GPU'
    console.log(`[bench] Worker 就绪！实际分配 GPU=${gpuName} VRAM=${health.hardware?.vram_total_mb ?? '?'}MB，开始一机多跑 ${tasks.length} 个候选...`)

    const results = {}
    for (const item of tasks) {
      const candStart = Date.now()
      const pipeline = buildPipelineSpec(item.preset, item.candidate)
      const dir = join(outDir, item.candidate.id)
      await mkdir(dir, { recursive: true })
      console.log(`[bench] === 开始候选 ${item.candidate.id} (${item.pendingPrompts.length} 场景) ===`)
      for (const promptItem of item.pendingPrompts) {
        const res = await runSingleTask({
          endpointUrl,
          token: workerToken,
          pipeline,
          preset: item.preset,
          candidate: item.candidate,
          promptItem,
          defaults,
        })
        await writeAtomic(join(dir, `${promptItem.id}.png`), res.buffer)
        await writeAtomic(join(dir, `${promptItem.id}.json`), JSON.stringify(res.meta, null, 2))
        console.log(`[bench] ✓ 保存 ${item.candidate.id}/${promptItem.id}.png (${res.meta.elapsedSec}s)`)
      }
      const candSec = Number(((Date.now() - candStart) / 1000).toFixed(1))
      results[item.candidate.id] = { gpuName, billedSec: candSec, estCostUsd: 'shared' }
    }
    return results
  } finally {
    process.off('SIGINT', onSigInt)
    if (created) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await api.deleteContainer({ org: envCfg.org, project: envCfg.project, name: groupName, apiKey: envCfg.apiKey })
          console.log(`[bench] teardown ${groupName} ok=true`)
          break
        } catch (err) {
          console.warn(`[bench] teardown attempt ${attempt + 1} failed:`, err?.message ?? err)
          await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)))
        }
      }
      const existing = await api.getContainer({ org: envCfg.org, project: envCfg.project, name: groupName, apiKey: envCfg.apiKey, allow404: true }).catch(() => undefined)
      if (existing) {
        console.error(`[bench] 警告：容器组 ${groupName} 仍存在，请及时检查 Salad 控制台！`)
      } else {
        await rm(workspace, { recursive: true, force: true }).catch(() => {})
      }
    } else {
      await rm(workspace, { recursive: true, force: true }).catch(() => {})
    }
  }
}

async function main() {
  const configPath = resolve(REPO_ROOT, argOf('config', 'tools/bench-realism/config.json'))
  const outDir = resolve(REPO_ROOT, argOf('out', 'bench-results/realism-select'))
  const force = hasFlag('force')
  const dryRun = hasFlag('dry-run')
  const htmlOnly = hasFlag('html-only')

  const config = JSON.parse(await readFile(configPath, 'utf8'))
  const defaults = config.defaults ?? {}
  const candFilter = argOf('candidates', '')
    ? new Set(argOf('candidates', '').split(',').map((s) => s.trim()).filter(Boolean))
    : null
  const promptFilter = argOf('prompts', '')
    ? new Set(argOf('prompts', '').split(',').map((s) => s.trim()).filter(Boolean))
    : null

  const candidates = (config.candidates ?? []).filter((c) => (candFilter ? candFilter.has(c.id) : c.enabled !== false))
  const prompts = (config.prompts ?? []).filter((p) => (promptFilter ? promptFilter.has(p.id) : true))
  if (candidates.length === 0 || prompts.length === 0) {
    throw new Error('没有启用的候选模型或提示词')
  }

  await mkdir(outDir, { recursive: true })
  const statsPath = join(outDir, 'summary.json')
  let runStats = {}
  if (existsSync(statsPath)) {
    try {
      runStats = JSON.parse(await readFile(statsPath, 'utf8'))
    } catch {
      runStats = {}
    }
  }

  if (htmlOnly) {
    const htmlPath = await generateCompareHtml({ outDir, config, candidates, prompts, runStats })
    console.log(`[bench] 已生成对比页: ${htmlPath}`)
    return
  }

  const apiKey = String(process.env.SALAD_API_KEY ?? '').trim()
  const org = String(process.env.SALAD_ORG ?? '').trim().toLowerCase()
  const project = String(process.env.SALAD_PROJECT ?? 'default').trim().toLowerCase()
  const hfToken = String(process.env.HF_TOKEN ?? '').trim()
  if (!dryRun && (!apiKey || !org)) {
    throw new Error('缺少 SALAD_API_KEY / SALAD_ORG，请用 `node --env-file=.env tools/bench-realism/run.mjs` 运行')
  }

  console.log(`[bench] 配置文件: ${configPath}`)
  console.log(`[bench] 候选模型: ${candidates.map((c) => c.id).join(', ')}`)
  console.log(`[bench] 场景数量: ${prompts.length} (${prompts.map((p) => p.id).join(', ')})`)
  console.log(`[bench] 输出目录: ${outDir} (HF_TOKEN=${hfToken ? '已配置' : '未配置'})`)

  if (dryRun) {
    for (const c of candidates) {
      const preset = PRESETS.find((item) => item.id === c.presetId)
      if (!preset) throw new Error(`未知 presetId: ${c.presetId}`)
      console.log(`[bench] dry-run ok: ${c.id} -> preset=${preset.id} gated=${Boolean(preset.gated)}`)
    }
    return
  }

  const pendingTasks = []
  for (const c of candidates) {
    const preset = PRESETS.find((item) => item.id === c.presetId)
    if (!preset) throw new Error(`未知 presetId: ${c.presetId}`)
    if (preset.gated && !hfToken) {
      throw new Error(`候选 ${c.id} (${preset.id}) 需要 HF_TOKEN，但环境变量未配置`)
    }
    const pendingPrompts = prompts.filter((p) => {
      if (force) return true
      return !(existsSync(join(outDir, c.id, `${p.id}.png`)) && existsSync(join(outDir, c.id, `${p.id}.json`)))
    })
    if (pendingPrompts.length === 0) {
      console.log(`[bench] 候选 ${c.id} 所有场景已存在，跳过（加 --force 重跑）`)
      continue
    }
    pendingTasks.push({ candidate: c, preset, pendingPrompts })
  }

  if (pendingTasks.length > 0) {
    const batchStats = await runBatchOnSharedSalad({
      tasks: pendingTasks,
      defaults,
      outDir,
      envCfg: { apiKey, org, project, hfToken },
    })
    for (const [cid, st] of Object.entries(batchStats)) {
      runStats[cid] = { ...st, updatedAt: new Date().toISOString() }
    }
    await writeAtomic(statsPath, JSON.stringify(runStats, null, 2))
  }

  const htmlPath = await generateCompareHtml({ outDir, config, candidates, prompts, runStats })
  console.log(`[bench] 全部完成！离线选片对比页: ${htmlPath}`)
}

main().catch((err) => {
  console.error(`[bench] 失败:`, err?.stack || err)
  process.exitCode = 1
})

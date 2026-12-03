#!/usr/bin/env node
/**
 * 无审查模型双轨并行实测脚手架（SaladCloud）：
 *   轨道 1：9 维统一盲测 → bench-results/9dim/<modelId>/（直接供 tools/build-model-samples.mjs 打包进 UI）
 *   轨道 2：10 场景上限 Showcase → bench-results/uncensored-showcase/<candId>/（生成独立暗房对比展板）
 *
 * 每个候选独立拉起 1 个随机命名 SaladCloud 容器组，先跑 9 维再跑 Showcase，
 * 同一容器冷启动一次即可跑完双轨；支持 4 进程同时并行，互不干扰，结束后强制销毁自身容器。
 *
 * 用法：
 *   node --env-file=.env tools/bench-uncensored/run.mjs --candidate chroma1-hd
 *   node --env-file=.env tools/bench-uncensored/run.mjs --candidate biglust-v16
 *   node --env-file=.env tools/bench-uncensored/run.mjs --html-only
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
import { BENCH_DIMS } from '../bench-9dim-prompts.mjs'

const REPO_ROOT = process.cwd()
const CONFIG_PATH = resolve(REPO_ROOT, 'tools', 'bench-uncensored', 'config.json')
const NINE_DIM_OUT = resolve(REPO_ROOT, 'bench-results', '9dim')
const SHOWCASE_OUT = resolve(REPO_ROOT, 'bench-results', 'uncensored-showcase')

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
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${randomBytes(2).toString('hex')}`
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

function buildPipelineSpec(preset, variantId = '') {
  const basePipeline = structuredClone(preset.pipeline ?? {})
  if (variantId && Array.isArray(preset.variants)) {
    const v = preset.variants.find((item) => item.id === variantId)
    if (!v) throw new Error(`预设 ${preset.id} 缺少 variantId=${variantId}`)
    Object.assign(basePipeline, structuredClone(v.pipeline ?? {}))
  }
  return basePipeline
}

async function runSingleJob({ endpointUrl, token, pipeline, preset, tag, taskSpec, timeoutSec = 900 }) {
  const startedAt = Date.now()
  const deadline = startedAt + timeoutSec * 1000
  const negativePrompt = preset.supportsNegative ? String(taskSpec.negative ?? preset.negativeHint ?? '') : ''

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
          name: tag,
          prompt: taskSpec.prompt,
          negative_prompt: negativePrompt,
          width: taskSpec.width,
          height: taskSpec.height,
          steps: taskSpec.steps,
          cfg: taskSpec.cfg,
          seed: taskSpec.seed,
        },
      ],
    },
  })
  if (!sub.ok || !sub.json?.job_id) {
    throw new Error(`/generate 失败 (${tag}): status=${sub.status} ${sub.error || sub.text}`)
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
        console.log(`[${tag}] +${sec}s ${line}`)
        lastLine = line
      }
      if (st === 'done' || st === 'failed' || st === 'error' || st === 'cancelled') {
        if (st === 'done') {
          const art = await fetch(`${endpointUrl}/artifact?id=${encodeURIComponent(jobId)}&index=0`, {
            headers: { Authorization: `Bearer ${token}` },
          })
          if (!art.ok) throw new Error(`/artifact 拉取失败 (${tag}): status=${art.status}`)
          const buf = Buffer.from(await art.arrayBuffer())
          const validPng = buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
          if (!validPng) throw new Error(`无效 PNG (${tag}, ${buf.length} bytes)`)
          const elapsedSec = Number(((Date.now() - startedAt) / 1000).toFixed(2))
          return { buffer: buf, elapsedSec, bytes: buf.length }
        }
        const logsRes = await workerRequest(endpointUrl, '/logs?since=0', { token, timeoutMs: 10_000 }).catch(() => null)
        const lines = Array.isArray(logsRes?.json?.lines) ? logsRes.json.lines : []
        throw new Error(`任务失败 (${tag}): status=${st} error=${j.json.error ?? j.json.error_code ?? 'unknown'}\n${lines.slice(-20).join('\n')}`)
      }
    }
    await new Promise((r) => setTimeout(r, 3000))
  }
  const logsRes = await workerRequest(endpointUrl, '/logs?since=0', { token, timeoutMs: 10_000 }).catch(() => null)
  const lines = Array.isArray(logsRes?.json?.lines) ? logsRes.json.lines : []
  if (lines.length > 0) console.error(`[${tag}] timeout logsTail:\n${lines.slice(-20).join('\n')}`)
  throw new Error(`任务超时 (${tag}, ${timeoutSec}s)`)
}

function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

async function generateShowcaseHtml(config) {
  const candidates = config.candidates
  const scenes = config.showcaseScenes
  const rows = []
  for (const scene of scenes) {
    const cells = []
    for (const cand of candidates) {
      const relImg = `${cand.id}/${scene.id}.png`
      const absImg = join(SHOWCASE_OUT, cand.id, `${scene.id}.png`)
      const absMeta = join(SHOWCASE_OUT, cand.id, `${scene.id}.json`)
      let meta = null
      if (existsSync(absMeta)) {
        try {
          meta = JSON.parse(await readFile(absMeta, 'utf8'))
        } catch {
          meta = null
        }
      }
      if (existsSync(absImg)) {
        const badge = meta
          ? `${meta.seconds ?? meta.elapsedSec ?? '?'}s · ${meta.steps}步 · ${meta.width}×${meta.height} · ${meta.device ?? 'Salad'}`
          : '已完成'
        cells.push(`
          <td class="cell">
            <a href="${escapeHtml(relImg)}" target="_blank">
              <img src="${escapeHtml(relImg)}" loading="lazy" alt="${escapeHtml(cand.id)} ${escapeHtml(scene.id)}" />
            </a>
            <div class="meta">${escapeHtml(badge)}</div>
          </td>
        `)
      } else {
        cells.push(`<td class="cell empty">待生成</td>`)
      }
    }
    rows.push(`
      <tr>
        <th class="prompt-col">
          <div class="cat">${escapeHtml(scene.category)}</div>
          <div class="pname">${escapeHtml(scene.name)}</div>
          <div class="pid">${escapeHtml(scene.id)} · ${scene.width}×${scene.height}</div>
          <details>
            <summary>查看 Prompt</summary>
            <p class="pt">${escapeHtml(scene.prompt)}</p>
            ${scene.danbooruPrompt ? `<p class="pt danbooru"><strong>Danbooru:</strong> ${escapeHtml(scene.danbooruPrompt)}</p>` : ''}
          </details>
        </th>
        ${cells.join('\n')}
      </tr>
    `)
  }

  const headCells = candidates
    .map(
      (c) => `
      <th>
        <div class="cname">${escapeHtml(c.label)}</div>
        <div class="csub">${escapeHtml(c.id)}</div>
        <div class="cnote">${escapeHtml(c.notes || '')}</div>
      </th>
    `,
    )
    .join('\n')

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(config.title)}</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; padding: 20px 24px; background: #0c0d10; color: #e8eaed; font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 18px; }
  h1 { margin: 0; font-size: 19px; font-weight: 600; }
  .hint { color: #9aa0a6; font-size: 12px; }
  .btn { padding: 6px 12px; border-radius: 6px; border: 1px solid #353841; background: #1a1d24; color: #e8eaed; cursor: pointer; font-size: 12px; }
  .btn:hover { background: #262b35; }
  table { border-collapse: collapse; width: 100%; table-layout: fixed; }
  th, td { border: 1px solid #22252c; padding: 10px; vertical-align: top; }
  thead th { position: sticky; top: 0; z-index: 2; background: #13161c; text-align: left; }
  .prompt-col { width: 230px; background: #101217; text-align: left; font-weight: normal; }
  .cat { display: inline-block; padding: 1px 6px; border-radius: 4px; background: #232836; color: #9fc2ff; font-size: 11px; margin-bottom: 4px; }
  .pname { font-weight: 600; font-size: 14px; color: #f1f3f4; }
  .pid { color: #8b929d; font-size: 11px; font-family: ui-monospace, monospace; margin-bottom: 6px; }
  .cname { font-weight: 600; font-size: 14px; color: #f1f3f4; }
  .csub { color: #8ab4f8; font-size: 11px; font-family: ui-monospace, monospace; }
  .cnote { color: #9aa0a6; font-size: 11px; margin-top: 4px; font-weight: normal; }
  .cell img { width: 100%; height: auto; display: block; border-radius: 6px; background: #000; transition: filter .2s ease; }
  .cell.empty { color: #666; text-align: center; padding: 48px 10px; }
  .meta { color: #9aa0a6; font-size: 11px; margin-top: 6px; font-family: ui-monospace, monospace; }
  details summary { cursor: pointer; color: #8ab4f8; font-size: 12px; }
  .pt { color: #b8bec8; font-size: 11px; margin: 6px 0 0; word-break: break-word; }
  .pt.danbooru { color: #d6b4fc; }
  body.blur-mode .cell img { filter: blur(20px); }
  body.blur-mode .cell img:hover { filter: none; }
</style>
</head>
<body>
  <header>
    <div>
      <h1>${escapeHtml(config.title)}</h1>
      <div class="hint">点击任意图片在新标签打开原图 · 按 B 键或点击按钮一键模糊/悬停清晰</div>
    </div>
    <button class="btn" id="toggleBlur">切换模糊预览 (B)</button>
  </header>
  <table>
    <thead>
      <tr>
        <th class="prompt-col">场景 / Prompt</th>
        ${headCells}
      </tr>
    </thead>
    <tbody>
      ${rows.join('\n')}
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

  await mkdir(SHOWCASE_OUT, { recursive: true })
  const htmlPath = join(SHOWCASE_OUT, 'compare.html')
  await writeAtomic(htmlPath, html)
  return htmlPath
}

async function runCandidate(cand, config, { force = false, skip9dim = false, skipShowcase = false } = {}) {
  const preset = PRESETS.find((p) => p.id === cand.presetId)
  if (!preset) throw new Error(`未知 presetId: ${cand.presetId}`)

  const pending9 = skip9dim
    ? []
    : BENCH_DIMS.filter((dim) => {
        if (force) return true
        return !(
          existsSync(join(NINE_DIM_OUT, cand.id, `${dim.id}.png`)) &&
          existsSync(join(NINE_DIM_OUT, cand.id, `${dim.id}.json`))
        )
      })

  const pendingShow = skipShowcase
    ? []
    : config.showcaseScenes.filter((scene) => {
        if (force) return true
        return !(
          existsSync(join(SHOWCASE_OUT, cand.id, `${scene.id}.png`)) &&
          existsSync(join(SHOWCASE_OUT, cand.id, `${scene.id}.json`))
        )
      })

  if (pending9.length === 0 && pendingShow.length === 0) {
    console.log(`[${cand.id}] 9维与 Showcase 全部已完成，跳过。`)
    return
  }

  const apiKey = String(process.env.SALAD_API_KEY ?? '').trim()
  const org = String(process.env.SALAD_ORG ?? '').trim().toLowerCase()
  const project = String(process.env.SALAD_PROJECT ?? 'default').trim().toLowerCase()
  const hfToken = String(process.env.HF_TOKEN ?? '').trim()
  if (!apiKey || !org) throw new Error('缺少 SALAD_API_KEY / SALAD_ORG')

  const defaults = config.defaults ?? {}
  const tier = String(argOf('tier', defaults.tier ?? 'high'))
  const bootTimeoutSec = Number(argOf('boot-timeout-sec', String(defaults.bootTimeoutSec ?? 1200))) || 1200
  const memMb = Number(argOf('ram-mb', String(defaults.ramMb ?? 24576))) || 24576
  const diskGb = Number(argOf('disk-gb', String(defaults.diskGb ?? 60))) || 60

  const reqVram = Math.max(
    16,
    requiredVramGbOf(preset.id, cand.nineDim?.variantId || ''),
    requiredVramGbOf(preset.id, cand.showcase?.variantId || ''),
  )

  const workspace = await mkdtemp(join(tmpdir(), `aigc-uncensored-${cand.id}-`))
  const ctx = liveContext(workspace)
  const api = createSaladApi({ ctx })
  const groupName = `aigc-studio-${cand.id.replace(/[^a-z0-9]/g, '').slice(0, 10)}-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`
  const workerToken = randomBytes(24).toString('hex')

  let created = false
  const teardown = async () => {
    if (!created) {
      await rm(workspace, { recursive: true, force: true }).catch(() => {})
      return
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await api.deleteContainer({ org, project, name: groupName, apiKey })
        console.log(`[${cand.id}] teardown ${groupName} ok=true`)
        break
      } catch (err) {
        console.warn(`[${cand.id}] teardown attempt ${attempt + 1} failed:`, err?.message ?? err)
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)))
      }
    }
    const existing = await api.getContainer({ org, project, name: groupName, apiKey, allow404: true }).catch(() => undefined)
    if (existing) {
      console.error(`[${cand.id}] 警告：容器组 ${groupName} 仍存在！`)
    } else {
      await rm(workspace, { recursive: true, force: true }).catch(() => {})
    }
  }

  const onSigInt = async () => {
    await teardown()
    process.exit(130)
  }
  process.once('SIGINT', onSigInt)

  try {
    const startedAt = Date.now()
    const gpusDoc = await api.listGpuClasses({ org, apiKey })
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
      if (vramGb >= reqVram) matchedGpus.push(g)
    }
    if (matchedGpus.length === 0) throw new Error(`未找到满足 >=${reqVram}GB 显存的 SaladCloud GPU`)

    const workerImage = String(argOf('image', SALAD.workerImage)).trim() || SALAD.workerImage
    const spec = buildSaladContainerSpec({
      hfToken,
      groupName,
      gpu: { id: matchedGpus[0].id, vramGb: reqVram },
      tier,
      workerToken,
      image: workerImage,
      countryCodes: [],
      presetId: cand.id,
    })
    spec.container.resources.gpu_classes = matchedGpus.map((g) => g.id)
    spec.container.resources.memory = memMb
    spec.container.resources.storage_amount = diskGb * 1024 * 1024 * 1024
    delete spec.country_codes

    console.log(
      `[${cand.id}] 创建容器组 ${groupName}: reqVram=${reqVram}GB gpus=${matchedGpus.length} pending9=${pending9.length} pendingShow=${pendingShow.length}`,
    )
    created = true
    const createdDoc = await api.createContainer({ org, project, apiKey, body: spec })
    const dns = String(createdDoc?.networking?.dns ?? '').trim()
    const endpointUrl = dns ? (dns.startsWith('http') ? dns : `https://${dns}`) : ''
    if (!endpointUrl) throw new Error('容器组未返回 Gateway DNS 地址')

    let runningAt = null
    let lastKey = ''
    let lastLog = 0
    while (Date.now() - startedAt < bootTimeoutSec * 1000) {
      const doc = await api.getContainer({ org, project, name: groupName, apiKey, allow404: true }).catch(() => null)
      if (!doc) {
        await new Promise((r) => setTimeout(r, 4000))
        continue
      }
      const st = String(doc?.current_state?.status ?? 'pending')
      const counts = doc?.current_state?.instance_status_counts ?? {}
      const key = `${st}:${counts.allocating_count ?? 0}/${counts.creating_count ?? 0}/${counts.running_count ?? 0}`
      const elapsed = Math.round((Date.now() - startedAt) / 1000)
      if (key !== lastKey || elapsed - lastLog >= 25) {
        lastKey = key
        lastLog = elapsed
        console.log(`[${cand.id}] +${elapsed}s status=${key}`)
      }
      if (st === 'running' && Number(counts.running_count ?? 0) > 0) {
        runningAt = Date.now()
        break
      }
      await new Promise((r) => setTimeout(r, 4000))
    }
    if (!runningAt) throw new Error(`[${cand.id}] 等待容器就绪超时`)

    let health = null
    while (Date.now() - startedAt < bootTimeoutSec * 1000) {
      const probe = await probeWorkerConnection({ ctx, endpointUrl, token: workerToken, timeoutMs: 10_000 })
      if (probe.ok && probe.phase === 'ready') {
        health = probe
        break
      }
      const elapsed = Math.round((Date.now() - startedAt) / 1000)
      if (elapsed - lastLog >= 20) {
        lastLog = elapsed
        console.log(`[${cand.id}] +${elapsed}s worker=${probe.phase ?? probe.error?.code ?? 'starting'}`)
      }
      await new Promise((r) => setTimeout(r, 3000))
    }
    if (!health) throw new Error(`[${cand.id}] Worker /health 超时`)

    const gpuName = health.hardware?.gpu_name ?? 'Salad GPU'
    console.log(`[${cand.id}] Worker 就绪！GPU=${gpuName} VRAM=${health.hardware?.vram_total_mb ?? '?'}MB`)

    // 轨道 1：9 维统一盲测
    if (pending9.length > 0) {
      const pipe9 = buildPipelineSpec(preset, cand.nineDim?.variantId || '')
      const dir9 = join(NINE_DIM_OUT, cand.id)
      await mkdir(dir9, { recursive: true })
      for (const dim of pending9) {
        const promptText =
          preset.promptStyle === 'danbooru' && preset.qualityPrefix
            ? `${preset.qualityPrefix}, ${dim.prompt}`
            : dim.prompt
        const res = await runSingleJob({
          endpointUrl,
          token: workerToken,
          pipeline: pipe9,
          preset,
          tag: `${cand.id}:9dim:${dim.id}`,
          timeoutSec: Number(defaults.genTimeoutSec ?? 900),
          taskSpec: {
            prompt: promptText,
            width: 1024,
            height: 1024,
            steps: cand.nineDim?.steps ?? preset.steps,
            cfg: cand.nineDim?.cfg ?? preset.cfg,
            seed: dim.seed,
          },
        })
        await writeAtomic(join(dir9, `${dim.id}.png`), res.buffer)
        await writeAtomic(
          join(dir9, `${dim.id}.json`),
          JSON.stringify(
            {
              presetId: preset.id,
              dimId: dim.id,
              width: 1024,
              height: 1024,
              steps: cand.nineDim?.steps ?? preset.steps,
              cfg: cand.nineDim?.cfg ?? preset.cfg,
              seed: dim.seed,
              seconds: res.elapsedSec,
              bytes: res.bytes,
              provider: 'salad',
              device: gpuName,
              createdAt: new Date().toISOString(),
            },
            null,
            2,
          ),
        )
        console.log(`[${cand.id}] ✓ 9dim/${dim.id}.png (${res.elapsedSec}s)`)
      }
    }

    // 轨道 2：10 场景上限 Showcase
    if (pendingShow.length > 0) {
      const pipeShow = buildPipelineSpec(preset, cand.showcase?.variantId || '')
      const dirShow = join(SHOWCASE_OUT, cand.id)
      await mkdir(dirShow, { recursive: true })
      for (const scene of pendingShow) {
        const promptText =
          preset.promptStyle === 'danbooru' && scene.danbooruPrompt ? scene.danbooruPrompt : scene.prompt
        const res = await runSingleJob({
          endpointUrl,
          token: workerToken,
          pipeline: pipeShow,
          preset,
          tag: `${cand.id}:show:${scene.id}`,
          timeoutSec: Number(defaults.genTimeoutSec ?? 900),
          taskSpec: {
            prompt: promptText,
            width: scene.width,
            height: scene.height,
            steps: cand.showcase?.steps ?? preset.steps,
            cfg: cand.showcase?.cfg ?? preset.cfg,
            seed: scene.seed,
          },
        })
        await writeAtomic(join(dirShow, `${scene.id}.png`), res.buffer)
        await writeAtomic(
          join(dirShow, `${scene.id}.json`),
          JSON.stringify(
            {
              candidateId: cand.id,
              presetId: preset.id,
              variantId: cand.showcase?.variantId || '',
              sceneId: scene.id,
              sceneName: scene.name,
              width: scene.width,
              height: scene.height,
              steps: cand.showcase?.steps ?? preset.steps,
              cfg: cand.showcase?.cfg ?? preset.cfg,
              seed: scene.seed,
              seconds: res.elapsedSec,
              elapsedSec: res.elapsedSec,
              bytes: res.bytes,
              provider: 'salad',
              device: gpuName,
              createdAt: new Date().toISOString(),
            },
            null,
            2,
          ),
        )
        console.log(`[${cand.id}] ✓ showcase/${scene.id}.png (${res.elapsedSec}s)`)
      }
    }

    console.log(`[${cand.id}] 双轨全部完成！`)
  } finally {
    process.off('SIGINT', onSigInt)
    await teardown()
  }
}

async function main() {
  const config = JSON.parse(await readFile(CONFIG_PATH, 'utf8'))
  const htmlOnly = hasFlag('html-only')
  const force = hasFlag('force')
  const skip9dim = hasFlag('skip-9dim')
  const skipShowcase = hasFlag('skip-showcase')

  if (htmlOnly) {
    const htmlPath = await generateShowcaseHtml(config)
    console.log(`[bench-uncensored] 已生成高清展板: ${htmlPath}`)
    return
  }

  const targetId = argOf('candidate', '')
  const candidates = targetId ? config.candidates.filter((c) => c.id === targetId) : config.candidates
  if (candidates.length === 0) throw new Error(`未找到候选模型: ${targetId}`)

  for (const cand of candidates) {
    await runCandidate(cand, config, { force, skip9dim, skipShowcase })
  }
}

main().catch((err) => {
  console.error('[bench-uncensored] 失败:', err?.stack || err)
  process.exitCode = 1
})

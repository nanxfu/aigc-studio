#!/usr/bin/env node
/**
 * M3.4 Host 全链路真机验收（需要本机已安装 sd-server + GGUF 模型）。
 *
 * 与 `local-gpu-live.mjs` 的区别：本用例真的 spawn `server/standalone.js`，通过 HTTP
 * 走完 设置 → 会话启动 → 队列 → 本机桥 → 落盘 → 断开停机，验证不是只有桥能跑。
 *
 * 运行：
 *   node test/local-gpu-host.mjs
 *
 * 配置来源与 live 用例相同：local-gpu.json / AIGC_STUDIO_LOCAL_GPU_*。
 * AIGC_LOCAL_GPU_CANCEL_CHECK=1 额外验收排队取消与运行中合作式停止。
 */

import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { readLocalGpuConfig } from '../server/local-gpu/config.js'
import { PRESETS } from '../shared/models.js'
import { createMaskPng } from './helpers/image-fixture.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const STANDALONE = join(ROOT, 'server', 'standalone.js')
const TOKEN = 'local-gpu-host-e2e-token'
const SIZE = Math.max(256, Math.min(1024, Number(process.env.AIGC_LOCAL_GPU_SIZE) || 512))
const TIMEOUT_MS = 10 * 60 * 1000
const MAINTAINED = process.env.AIGC_LOCAL_GPU_PLAN_CHECK === '1'
const planRequest = MAINTAINED ? { generationTier: 'default', variantId: 'full' } : {}
const maintainedPlan = PRESETS.find(item => item.id === 'realvisxl-lightning').runtimePlans.find(item => item.id === 'lightning-local-q4')
function checkPlan(value, label) {
  if (!MAINTAINED) return
  if (value?.runtimePlan?.planDigest !== maintainedPlan.digest || value.runtimePlan.planRevision !== maintainedPlan.revision
    || value.runtimePlan.planId !== maintainedPlan.id) throw new Error(`${label} 的执行方案身份不一致`)
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function startServer({ dataDir, workspace }) {
  const child = spawn(process.execPath, [STANDALONE], {
    cwd: ROOT,
    env: {
      ...process.env,
      AIGC_STUDIO_PORT: '0',
      AIGC_STUDIO_TOKEN: TOKEN,
      AIGC_STUDIO_DATA_DIR: dataDir,
      AIGC_STUDIO_WORKSPACE: workspace,
      AIGC_STUDIO_WEB_DIST: join(ROOT, 'dist', 'web'),
      AIGC_STUDIO_DEV: '0',
      AIGC_STUDIO_HOSTED: '',
      // 真机验收同样不是真实用户：禁止写入生产遥测库。
      AIGC_STUDIO_TELEMETRY_DISABLED: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const ready = new Promise((resolve, reject) => {
    let buffer = ''
    let stderr = ''
    const timer = setTimeout(() => reject(new Error(`standalone 启动超时：${stderr.slice(-1000)}`)), 40000)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.stdout.on('data', (chunk) => {
      buffer += chunk
      while (buffer.includes('\n')) {
        const index = buffer.indexOf('\n')
        const line = buffer.slice(0, index).replace(/\r$/, '')
        buffer = buffer.slice(index + 1)
        try {
          const parsed = JSON.parse(line)
          if (parsed?.type === 'ready') {
            clearTimeout(timer)
            resolve({ child, baseUrl: `http://127.0.0.1:${parsed.port}`, ready: parsed })
          }
        } catch {}
      }
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`standalone 提前退出 code=${code}：${stderr.slice(-1000)}`))
    })
  })
  return ready
}

async function jsonFetch(baseUrl, pathname, { method = 'GET', body = null, timeoutMs = 30000 } = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await response.text()
  let payload = null
  try {
    payload = text ? JSON.parse(text) : null
  } catch {
    throw new Error(`${pathname} 返回非 JSON：${text.slice(0, 300)}`)
  }
  if (!response.ok) {
    throw new Error(`${pathname} HTTP ${response.status}：${payload?.error?.message ?? text.slice(0, 500)}`)
  }
  return payload
}

async function waitFor(label, fn, { timeoutMs = 120000, intervalMs = 500 } = {}) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = await fn()
    if (last) return last
    await sleep(intervalMs)
  }
  throw new Error(`等待超时：${label}${last ? `（${JSON.stringify(last).slice(0, 300)}）` : ''}`)
}

async function main() {
  const configResult = readLocalGpuConfig({ root: '', env: process.env })
  // 也接受真实应用数据目录里的配置：数据目录只用于测试 Host，不复制模型。
  const appRoot = process.env.AIGC_STUDIO_DATA_DIR || ''
  const sourceConfig = configResult.ok ? configResult : readLocalGpuConfig({ root: appRoot, env: process.env })
  if (!sourceConfig.ok) {
    console.error(`本机 GPU 未配置：${sourceConfig.errors.join('；')}`)
    process.exitCode = 2
    return
  }
  const dataDir = await mkdtemp(join(tmpdir(), 'aigc-local-gpu-host-data-'))
  const workspace = await mkdtemp(join(tmpdir(), 'aigc-local-gpu-host-ws-'))
  await mkdir(workspace, { recursive: true })
  await writeFile(join(dataDir, 'local-gpu.json'), JSON.stringify({
    ...sourceConfig.config,
    baseDir: undefined,
  }, null, 2))
  let server = null
  let sdPid = null
  try {
    console.log(`配置：${sourceConfig.config.modelPath}`)
    console.log('启动 standalone …')
    const started = await startServer({ dataDir, workspace })
    server = started.child
    const baseUrl = started.baseUrl
    console.log(`standalone ready：${baseUrl}`)

    const before = await jsonFetch(baseUrl, '/api/state', { timeoutMs: 15000 })
    console.log(`初始 provider=${before.provider} presets=${before.presets.length}`)

    const saved = await jsonFetch(baseUrl, '/api/settings', {
      method: 'POST',
      body: { provider: 'local-gpu' },
    })
    if (saved.settings.provider !== 'local-gpu') throw new Error('provider 保存失败')

    console.log('启动本机会话 …')
    const startedAt = Date.now()
    await jsonFetch(baseUrl, '/api/session/start', {
      method: 'POST',
      body: { presetId: 'realvisxl-lightning', ...planRequest },
      timeoutMs: 120000,
    })
    const readyState = await waitFor('会话 ready', async () => {
      const state = await jsonFetch(baseUrl, '/api/state', { timeoutMs: 15000 })
      if (state.session?.state === 'error') throw new Error(`会话失败：${state.session.detail}`)
      return state.session?.state === 'ready' ? state : null
    }, { timeoutMs: 120000 })
    console.log(`  就绪 ${((Date.now() - startedAt) / 1000).toFixed(2)}s provider=${readyState.session.provider} device=${readyState.session.device}`)
    checkPlan(readyState.session, '会话')

    const stateFile = join(dataDir, 'local-gpu-runtime.json')
    sdPid = JSON.parse(await readFile(stateFile, 'utf8')).pid
    console.log(`sd-server pid=${sdPid}`)

    console.log(`提交 ${SIZE}x${SIZE} / 4 步 …`)
    const jobStarted = Date.now()
    const submitted = await jsonFetch(baseUrl, '/api/generate', {
      method: 'POST',
      body: {
        presetId: 'realvisxl-lightning',
        ...planRequest,
        prompt: 'a cozy reading nook by a rainy window, warm lamp light, cinematic photograph',
        negativePrompt: 'blurry, low quality, deformed',
        width: SIZE,
        height: SIZE,
        steps: 4,
        cfg: 1,
        count: 1,
        seed: 42,
      },
      timeoutMs: 30000,
    })
    if (!submitted?.id) throw new Error('生成请求没有返回 job')
    checkPlan(submitted, '入队')
    const finished = await waitFor('任务完成', async () => {
      const result = await jsonFetch(baseUrl, `/api/job?id=${encodeURIComponent(submitted.id)}`, { timeoutMs: 15000 })
      if (result?.status === 'failed') throw new Error(`任务失败：${result.error?.code} ${result.error?.message}`)
      return result?.status === 'done' ? result : null
    }, { timeoutMs: TIMEOUT_MS, intervalMs: 800 })
    const seconds = (Date.now() - jobStarted) / 1000
    checkPlan(finished, '完成')
    const image = finished.output?.images?.[0]
    if (!image) throw new Error('任务完成但没有产物')
    const relative = typeof image === 'string' ? image : image.path ?? image.relativePath
    if (!relative) throw new Error(`无法识别产物路径：${JSON.stringify(image)}`)
    const absolute = join(workspace, relative)
    const file = await stat(absolute)
    if (file.size < 50 * 1024) throw new Error(`产物过小：${file.size}`)
    console.log(`  完成 ${seconds.toFixed(2)}s → ${relative} (${file.size} bytes)`)

    // 图生图：以刚生成的产物为底图，走 init_image + strength。
    const maskB64 = createMaskPng(SIZE, SIZE).toString('base64')
    const img2imgStarted = Date.now()
    const img2imgJob = await jsonFetch(baseUrl, '/api/generate', {
      method: 'POST',
      body: {
        presetId: 'realvisxl-lightning',
        ...planRequest,
        prompt: 'the same room at golden hour, warm sunset light, cinematic photograph',
        negativePrompt: 'blurry, low quality, deformed',
        width: SIZE,
        height: SIZE,
        steps: 4,
        cfg: 1,
        count: 1,
        seed: 99,
        reference: { path: relative, strength: 0.55 },
      },
      timeoutMs: 30000,
    })
    const img2imgFinished = await waitFor('图生图任务完成', async () => {
      const result = await jsonFetch(baseUrl, `/api/job?id=${encodeURIComponent(img2imgJob.id)}`, { timeoutMs: 15000 })
      if (result?.status === 'failed') throw new Error(`图生图失败：${result.error?.code} ${result.error?.message}`)
      return result?.status === 'done' ? result : null
    }, { timeoutMs: TIMEOUT_MS, intervalMs: 800 })
    const img2imgImage = img2imgFinished.output?.images?.[0]
    const img2imgRelative = typeof img2imgImage === 'string' ? img2imgImage : img2imgImage?.path ?? img2imgImage?.relativePath
    const img2imgStat = await stat(join(workspace, img2imgRelative))
    if (img2imgStat.size < 50 * 1024) throw new Error(`图生图产物过小：${img2imgStat.size}`)
    const img2imgSeconds = (Date.now() - img2imgStarted) / 1000
    console.log(`  图生图完成 ${img2imgSeconds.toFixed(2)}s → ${img2imgRelative}`)

    const afterEdit = await jsonFetch(baseUrl, '/api/state', { timeoutMs: 15000 })
    const localVariants = ['local-q4', 'local-q8', 'quality-q4', 'quality-q8']
    const readyVariant = localVariants.find((variantId) => {
      const key = variantId === 'local-q4' ? 'flux2-klein-4b' : `flux2-klein-4b::${variantId}`
      return afterEdit.localGpu?.modelStates?.[key]?.ready === true
    })
    let nativeReferenceResult = null
    if (readyVariant) {
      console.log(`FLUX.2 Klein 原生参考图真机验收，精度档=${readyVariant} …`)
      nativeReferenceResult = []
      const cases = [
        { label: 'single', references: [relative] },
        { label: 'double', references: [relative, img2imgRelative] },
      ]
      const isQualityVariant = readyVariant.startsWith('quality-')
      for (const [index, sample] of cases.entries()) {
        const referenceStarted = Date.now()
        const nativeJob = await jsonFetch(baseUrl, '/api/generate', {
          method: 'POST',
          body: {
            presetId: 'flux2-klein-4b',
            variantId: readyVariant,
            prompt: 'A cinematic photograph of the same cozy reading nook from the reference images, with sunlit greenhouse atmosphere',
            negativePrompt: '',
            width: 768,
            height: 768,
            steps: isQualityVariant ? 32 : 4,
            cfg: isQualityVariant ? 4 : 1,
            count: 1,
            seed: 314159,
            references: sample.references,
          },
          timeoutMs: 30000,
        })
        if (!nativeJob?.id) throw new Error(`Klein ${sample.label} 参考图请求没有返回 job`)
        const nativeFinished = await waitFor(`Klein ${sample.label} 参考图任务完成`, async () => {
          const result = await jsonFetch(baseUrl, `/api/job?id=${encodeURIComponent(nativeJob.id)}`, { timeoutMs: 15000 })
          if (result?.status === 'failed') throw new Error(`Klein 参考图失败：${result.error?.code} ${result.error?.message}`)
          return result?.status === 'done' ? result : null
        }, { timeoutMs: TIMEOUT_MS, intervalMs: 800 })
        const nativeImage = nativeFinished.output?.images?.[0]
        const nativeRelative = typeof nativeImage === 'string' ? nativeImage : nativeImage?.path ?? nativeImage?.relativePath
        const nativeStat = await stat(join(workspace, nativeRelative))
        if (nativeStat.size < 50 * 1024) throw new Error(`Klein 参考图产物过小：${nativeStat.size}`)
        const nativeHistory = await jsonFetch(baseUrl, '/api/history?limit=100', { timeoutMs: 15000 })
        const nativeItem = nativeHistory.items?.find((item) => item.jobId === nativeJob.id)
        if (JSON.stringify(nativeItem?.referenceSources) !== JSON.stringify(sample.references)) {
          throw new Error(`Klein 参考图来源顺序未写入历史：${JSON.stringify(nativeItem?.referenceSources)}`)
        }
        nativeReferenceResult.push({
          label: sample.label,
          variantId: readyVariant,
          seconds: Number(((Date.now() - referenceStarted) / 1000).toFixed(2)),
          output: nativeRelative,
          bytes: nativeStat.size,
          referenceSources: nativeItem.referenceSources,
        })
        console.log(`  Klein ${sample.label} 参考图完成 ${nativeReferenceResult[index].seconds}s → ${nativeRelative}`)
      }
    } else {
      console.log('跳过 Klein 原生参考图真机生成：本机没有已校验的 Klein 模型权重；不会自动下载')
    }

    // 局部重绘：中央蒙版 + 0.9 强度，验证 mask_image 通道与 meta.inpaint。
    const inpaintStarted = Date.now()
    const inpaintJob = await jsonFetch(baseUrl, '/api/generate', {
      method: 'POST',
      body: {
        presetId: 'realvisxl-lightning',
        ...planRequest,
        prompt: 'a bright orange armchair by the window, warm lamp light, photograph',
        negativePrompt: 'blurry, low quality, deformed',
        width: SIZE,
        height: SIZE,
        steps: 4,
        cfg: 1,
        count: 1,
        seed: 2026,
        reference: { path: relative, mask: maskB64, strength: 0.9 },
      },
      timeoutMs: 30000,
    })
    const inpaintFinished = await waitFor('局部重绘任务完成', async () => {
      const result = await jsonFetch(baseUrl, `/api/job?id=${encodeURIComponent(inpaintJob.id)}`, { timeoutMs: 15000 })
      if (result?.status === 'failed') throw new Error(`局部重绘失败：${result.error?.code} ${result.error?.message}`)
      return result?.status === 'done' ? result : null
    }, { timeoutMs: TIMEOUT_MS, intervalMs: 800 })
    const inpaintImage = inpaintFinished.output?.images?.[0]
    const inpaintRelative = typeof inpaintImage === 'string' ? inpaintImage : inpaintImage?.path ?? inpaintImage?.relativePath
    const inpaintStat = await stat(join(workspace, inpaintRelative))
    if (inpaintStat.size < 50 * 1024) throw new Error(`局部重绘产物过小：${inpaintStat.size}`)
    const inpaintSeconds = (Date.now() - inpaintStarted) / 1000
    console.log(`  局部重绘完成 ${inpaintSeconds.toFixed(2)}s → ${inpaintRelative}`)

    // 版本树：图生图记来源图、不记 inpaint；局部重绘记 inpaint 与来源图。
    const history = await jsonFetch(baseUrl, '/api/history?limit=10', { timeoutMs: 15000 })
    const img2imgItem = history.items.find((item) => item.jobId === img2imgJob.id)
    const inpaintItem = history.items.find((item) => item.jobId === inpaintJob.id)
    checkPlan(img2imgItem, '图生图历史')
    checkPlan(inpaintItem, '局部重绘历史')
    if (MAINTAINED) {
      const meta = JSON.parse(await readFile(join(workspace, finished.output.metaFile), 'utf8'))
      checkPlan(meta, '本地元数据')
      if (!meta.execution?.components?.length) throw new Error('元数据未保存方案组件')
    }
    if (!img2imgItem || img2imgItem.inpaint !== false) {
      throw new Error(`图生图版本树标记不正确：${JSON.stringify(img2imgItem && { inpaint: img2imgItem.inpaint })}`)
    }
    if (!inpaintItem || inpaintItem.inpaint !== true) {
      throw new Error(`局部重绘版本树标记不正确：${JSON.stringify(inpaintItem && { inpaint: inpaintItem.inpaint })}`)
    }
    if (inpaintItem.strength !== 0.9) throw new Error(`局部重绘强度未写入：${inpaintItem.strength}`)
    console.log(`  版本树：图生图 inpaint=false；局部重绘 inpaint=true strength=${inpaintItem.strength}`)

    let cancellation = null
    if (process.env.AIGC_LOCAL_GPU_CANCEL_CHECK === '1') {
      console.log('验收运行中取消：当前张收尾，停止批内剩余张数 …')
      const batch = await jsonFetch(baseUrl, '/api/generate', {
        method: 'POST',
        body: {
          presetId: 'realvisxl-lightning', variantId: 'full',
          ...planRequest,
          prompt: 'a single red apple on a plain white table, product photograph',
          negativePrompt: 'blurry, low quality', width: SIZE, height: SIZE,
          steps: 4, cfg: 1, count: 3, seed: 73,
        },
      })
      await waitFor('批量任务进入 running', async () => {
        const job = await jsonFetch(baseUrl, `/api/job?id=${encodeURIComponent(batch.id)}`)
        if (job.status === 'failed') throw new Error(`批量生成失败：${job.error?.message}`)
        return job.status === 'running' ? job : null
      }, { timeoutMs: 30000, intervalMs: 200 })
      const queued = await jsonFetch(baseUrl, '/api/generate', {
        method: 'POST',
        body: {
          presetId: 'realvisxl-lightning', variantId: 'full',
          ...planRequest,
          prompt: 'a single green apple on a plain white table, product photograph',
          width: SIZE, height: SIZE, steps: 4, cfg: 1, count: 1, seed: 74,
        },
      })
      const dequeued = await jsonFetch(baseUrl, '/api/job/cancel', { method: 'POST', body: { id: queued.id } })
      if (dequeued.disposition !== 'dequeued' || dequeued.job.status !== 'cancelled') throw new Error('排队取消未立即收敛')
      await sleep(3000)
      const cancelledAt = Date.now()
      const requested = await jsonFetch(baseUrl, '/api/job/cancel', { method: 'POST', body: { id: batch.id } })
      if (requested.disposition !== 'cooperative') throw new Error(`取消没有进入合作式停止：${requested.disposition}`)
      const final = await waitFor('取消任务收尾', async () => {
        const job = await jsonFetch(baseUrl, `/api/job?id=${encodeURIComponent(batch.id)}`)
        if (job.status === 'failed' || job.status === 'done') throw new Error(`取消后的终态错误：${job.status}`)
        return job.status === 'cancelled' ? job : null
      }, { timeoutMs: TIMEOUT_MS, intervalMs: 500 })
      const imageCount = final.output?.images?.length ?? 0
      checkPlan(final, '取消后产物')
      if (MAINTAINED) checkPlan(JSON.parse(await readFile(join(workspace, final.output.metaFile), 'utf8')), '取消后元数据')
      if (imageCount !== 1) throw new Error(`取消后应保留当前一张产物，实际 ${imageCount} 张`)
      const afterCancel = await jsonFetch(baseUrl, '/api/state')
      if (afterCancel.session?.state !== 'ready') throw new Error(`取消破坏了本机会话：${afterCancel.session?.state}`)
      cancellation = {
        jobId: batch.id, disposition: requested.disposition, status: final.status,
        requestedCount: 3, completedCount: imageCount,
        settleSeconds: Number(((Date.now() - cancelledAt) / 1000).toFixed(2)),
        sessionState: afterCancel.session.state,
        queued: { jobId: queued.id, disposition: dequeued.disposition, status: dequeued.job.status },
      }
      console.log(`  取消通过：status=${final.status} completed=${imageCount}/3，会话保持 ready`)
    }

    console.log('断开本机会话 …')
    await jsonFetch(baseUrl, '/api/session/stop', { method: 'POST', body: {}, timeoutMs: 30000 })
    await sleep(1500)
    let alive = true
    try {
      process.kill(sdPid, 0)
    } catch {
      alive = false
    }
    if (alive) throw new Error(`sd-server pid=${sdPid} 在断开后仍存活`)
    console.log('  sd-server 已退出')

    console.log('\n结果')
    console.log(JSON.stringify({
      ok: true,
      provider: readyState.session.provider,
      device: readyState.session.device,
      size: `${SIZE}x${SIZE}`,
      seconds: Number(seconds.toFixed(2)),
      output: relative,
      bytes: file.size,
      img2img: {
        seconds: Number(img2imgSeconds.toFixed(2)),
        output: img2imgRelative,
        bytes: img2imgStat.size,
      },
      inpaint: {
        seconds: Number(inpaintSeconds.toFixed(2)),
        output: inpaintRelative,
        bytes: inpaintStat.size,
        strength: inpaintItem.strength,
      },
      nativeReferences: nativeReferenceResult,
      ...(MAINTAINED ? { runtimePlan: submitted.runtimePlan } : {}),
      ...(cancellation ? { cancellation } : {}),
    }, null, 2))
  } finally {
    if (server) {
      server.kill('SIGTERM')
      await sleep(1200)
      if (!server.killed) server.kill('SIGKILL')
    }
    if (sdPid) {
      try {
        process.kill(sdPid, 0)
        if (process.platform === 'win32') {
          const { execFile } = await import('node:child_process')
          await new Promise((resolve) => execFile('taskkill', ['/PID', String(sdPid), '/T', '/F'], () => resolve()))
        } else {
          process.kill(sdPid, 'SIGKILL')
        }
      } catch {}
    }
    if (!process.env.AIGC_KEEP_LOCAL_GPU_TEST_DIRS) {
      await rm(dataDir, { recursive: true, force: true }).catch(() => {})
      await rm(workspace, { recursive: true, force: true }).catch(() => {})
    } else {
      console.log(`测试目录保留：${dataDir} / ${workspace}`)
    }
  }
}

main().catch((error) => {
  console.error(`\n失败：${error?.message ?? error}`)
  process.exitCode = 1
})


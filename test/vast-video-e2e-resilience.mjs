#!/usr/bin/env node
/**
 * Vast.ai + 开源视频（LTX-2.5 NSFW）全链路故障注入端到端演练（无真卡 / 零费用）。
 *
 * 完整串联真实模块：
 *   JobQueue → SessionManager → health-monitor → createVastProvider → 本地 TCP 代理（模拟 ssh -L）→ 本地假 Video Worker
 *
 * 覆盖今晚真机踩过的全部接缝：
 *  1. 选镜像：视频模型自动路由至 VAST.videoWorkerImage（ghcr.io/nanxfu/aigc-worker-video:edge）；
 *  2. 算参数：ltx-2.5-nsfw 480p / 16:9 / 5s 对齐 864×480（32 倍数）与 121 帧（8k+1）；
 *  3. 故障注入：推理中途强行杀死 SSH 隧道 Port A → checkAlive 重开 Port B → health-monitor 切到 Port B 且不误杀实例
 *     → waitForJob 与 fetchArtifacts 自动切换 Port B 续接完成并落盘 .mp4；
 *  4. 关机再生成：手动 session.stop() 置 stoppedByUser=true 后，新提交带 wakeIfStopped=true 的任务直接自动唤醒新实例并出片。
 *
 * 运行：node test/vast-video-e2e-resilience.mjs
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer, connect as netConnect } from 'node:net'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { VAST } from '../shared/contract.js'
import { JobQueue } from '../server/jobs.js'
import { createVastProvider } from '../server/providers/vast.js'
import { SessionManager } from '../server/session.js'
import { createCheckRunner } from './helpers/check.mjs'
import { workspaceContext } from './helpers/fake-context.mjs'

const { check, summary } = createCheckRunner()
const silentLog = { debug() {}, info() {}, warn() {}, error() {} }
const tempDirs = []

async function makeDir(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

/** 构造最小合法 ftyp+moov MP4 字节流（可通过 probeMp4Size / 落盘校验）。 */
function makeMinimalMp4Bytes() {
  return Buffer.from([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, // ftyp box (24 bytes)
    0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32,
    0x00, 0x00, 0x00, 0x08, 0x6d, 0x64, 0x61, 0x74, // mdat box (8 bytes)
  ])
}

/** 启动本地假 Video Worker（完整实现 /health、POST /generate、GET /job、GET /artifact）。 */
async function startFakeVideoWorker({ completeGate }) {
  const mp4 = makeMinimalMp4Bytes()
  const mp4Sha = createHash('sha256').update(mp4).digest('hex')
  const receivedGeneratePayloads = []
  const jobs = new Map()
  let seq = 0

  const server = createHttpServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          ok: true,
          phase: 'ready',
          device: 'NVIDIA GeForce RTX 3090',
          device_count: 1,
          version: 2,
          hardware: { vram_total_mb: 24576 },
          capabilities: {
            result_modes: ['inline', 'binary'],
            events: false,
            artifact_range: true,
            tools: ['generate', 'upscale', 'video'],
            worker_profile: 'video-runtime',
            video: {
              models: ['ltx-2.5', 'ltx-2.5-nsfw', 'wan22-i2v-a14b'],
              backends: ['ltx25', 'wan22'],
              nvfp4Ready: false,
              sageAttention: true,
            },
          },
        }),
      )
      return
    }
    if (req.method === 'POST' && url.pathname === '/generate') {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        receivedGeneratePayloads.push(body)
        const id = body.jobId || `rj-${++seq}`
        jobs.set(id, {
          id,
          modelId: body.modelId,
          width: body.video?.width,
          height: body.video?.height,
          fps: body.video?.fps,
          numFrames: body.video?.num_frames,
          polls: 0,
        })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, job_id: id }))
      })
      return
    }
    if (req.method === 'GET' && url.pathname === '/job') {
      const id = url.searchParams.get('id')
      const entry = jobs.get(id)
      if (!entry) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, code: 'unknown_job' }))
        return
      }
      entry.polls += 1
      if (!completeGate.allowComplete) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            status: 'running',
            phase: 'running',
            progress: { step: Math.min(3, entry.polls), steps: 4 },
          }),
        )
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          ok: true,
          status: 'done',
          model_id: entry.modelId,
          load_seconds: 1.2,
          results: [
            {
              index: 0,
              media_type: 'video/mp4',
              artifact_file: '0.mp4',
              sha256: mp4Sha,
              bytes: mp4.length,
              width: entry.width,
              height: entry.height,
              fps: entry.fps,
              num_frames: entry.numFrames,
              seed: 42,
            },
          ],
        }),
      )
      return
    }
    if (req.method === 'GET' && url.pathname === '/artifact') {
      res.writeHead(200, {
        'content-type': 'video/mp4',
        'content-length': String(mp4.length),
      })
      res.end(mp4)
      return
    }
    res.writeHead(404)
    res.end('not found')
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    port,
    mp4,
    receivedGeneratePayloads,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

/** 构造模拟 ssh -L 的本地 TCP 转发：可随时强行 kill 断链并逼 Vast 重开新端口。 */
function createProxySsh(workerPort) {
  const tunnels = []
  return {
    tunnels,
    async pickPort() {
      const probe = createNetServer()
      await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
      const { port } = probe.address()
      await new Promise((resolve) => probe.close(resolve))
      return port
    },
    async generateKey({ dir }) {
      return { keyPath: join(dir, 'id_ed25519'), publicKey: 'ssh-ed25519 AAAA e2e-test', dir }
    },
    async removeKey() {},
    async resolveHost(host) {
      return { ip: '127.0.0.1', source: 'literal', host }
    },
    openTunnel({ localPort }) {
      let alive = true
      const sockets = new Set()
      const proxy = createNetServer((client) => {
        if (!alive) {
          client.destroy()
          return
        }
        const upstream = netConnect(workerPort, '127.0.0.1')
        sockets.add(client)
        sockets.add(upstream)
        client.pipe(upstream)
        upstream.pipe(client)
        const cleanup = () => {
          sockets.delete(client)
          sockets.delete(upstream)
          client.destroy()
          upstream.destroy()
        }
        client.on('error', cleanup)
        upstream.on('error', cleanup)
        client.on('close', cleanup)
        upstream.on('close', cleanup)
      })
      proxy.listen(localPort, '127.0.0.1')
      const handle = {
        localPort,
        alive: () => alive,
        detail: () => (alive ? '' : 'Connection closed by remote host (fault injected)'),
        close() {
          alive = false
          for (const sock of sockets) sock.destroy()
          sockets.clear()
          try {
            proxy.close()
          } catch {}
        },
      }
      tunnels.push(handle)
      return handle
    },
  }
}

function createFakeVastApi() {
  let nextId = 90001
  const calls = { create: [], destroy: [], get: [] }
  const states = new Map()
  return {
    calls,
    states,
    async createInstance(input) {
      calls.create.push(input)
      const id = nextId++
      states.set(id, { actual_status: 'running', ssh_host: 'ssh.vast.test', ssh_port: 22022 })
      return { new_contract: id }
    },
    async attachSshKey() {
      return { success: true }
    },
    async getInstance({ id }) {
      calls.get.push(id)
      const s = states.get(id)
      return s ? { ...s } : null
    },
    async destroyInstance({ id }) {
      calls.destroy.push(id)
      states.delete(id)
      return {}
    },
  }
}

async function waitFor(label, predicate, { timeoutMs = 10000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = predicate()
    if (val) return val
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error(`等待超时：${label}`)
}

await check('端到端故障注入：Vast 视频生成中途 SSH 隧道断链换端口自动续接 + 关机后新任务自动唤醒', async () => {
  const dir = await makeDir('vast-video-e2e-')
  const ctx = workspaceContext(dir)
  const completeGate = { allowComplete: false }
  const worker = await startFakeVideoWorker({ completeGate })
  const ssh = createProxySsh(worker.port)
  const api = createFakeVastApi()

  const { selectVastHosts } = await import('../server/providers/vast-host-selector.js')
  const provider = createVastProvider({
    ctx,
    log: silentLog,
    api,
    ssh,
    options: {
      getVastConfig: () => ({ apiKey: 'vast-e2e-key', preference: 'balanced', maxHourlyBudget: 0.6 }),
    },
    selector: async ({ workload }) =>
      selectVastHosts(
        [
          {
            id: 1001,
            host_id: 2001,
            machine_id: 3001,
            gpu_name: 'RTX 3090',
            gpu_ram: 24576,
            cpu_ram: 65536,
            disk_space: 150,
            disk_bw: 2500,
            cuda_max_good: 12.8,
            compute_cap: 860,
            dph_total: 0.34,
            inet_down: 2000,
            inet_down_cost: 0.001,
            storage_cost: 0.2,
            reliability: 0.995,
            duration: 86400,
            direct_port_count: 10,
            dlperf: 110,
            geolocation: 'United States, US',
            rentable: true,
            verification: 'verified',
          },
        ],
        { workload, options: { maxHourlyBudget: 0.6, topK: 4 } },
      ),
  })

  const session = new SessionManager({
    ctx,
    log: silentLog,
    deps: { provider, getSettings: () => ({ provider: 'vast' }) },
    options: {
      provider: 'vast',
      pollIntervalMs: 30,
      healthyIntervalMs: 40,
      recoveryTimeoutMs: 5000,
    },
  })
  const queue = new JobQueue({
    ctx,
    session,
    log: silentLog,
    options: {
      pollMs: 40,
      sessionPollMs: 30,
      pollFailureGraceMs: 4000,
      pollBackoffMaxMs: 80,
      generateTimeoutMs: 15000,
    },
  })

  try {
    // 1. 发起 ltx-2.5-nsfw 480p / 16:9 / 5s 生成
    const sub1 = queue.submit({
      tool: 'video',
      presetId: 'ltx-2.5-nsfw',
      provider: 'vast',
      prompt: 'waves crashing on a rocky cliff at sunset',
      resolution: '480p',
      ratio: '16:9',
      duration: 5,
      autoStart: true,
      wakeIfStopped: true,
    })
    assert.equal(sub1.ok, true, sub1.message)

    // 等 Worker 收到 /generate（证明建机、选视频镜像、隧道握手、能力位校验全部通过）
    await waitFor('Worker 收到首个 /generate', () => worker.receivedGeneratePayloads.length === 1)
    assert.equal(api.calls.create[0].body.image, VAST.videoWorkerImage, '必须使用视频专用镜像')
    const sent = worker.receivedGeneratePayloads[0]
    assert.equal(sent.video.width, 864, 'LTX width 必须对齐 32 倍数')
    assert.equal(sent.video.height, 480, 'LTX height 必须对齐 32 倍数')
    assert.equal(sent.video.num_frames, 121, 'LTX frames 必须对齐 8k+1')

    const firstPort = ssh.tunnels[0].localPort
    assert.equal(session.connection().endpoint, `http://127.0.0.1:${firstPort}`)

    // 2. 故障注入：推理中途直接杀掉第一条 SSH 隧道（Port A）！
    ssh.tunnels[0].close()

    // 等待 health-monitor 触发 checkAlive 重建 Port B 并同步到 session.endpointUrl
    await waitFor('SSH 隧道重建并切换至新端口 Port B', () => {
      if (ssh.tunnels.length < 2) return false
      const secondPort = ssh.tunnels[1].localPort
      return secondPort !== firstPort && session.connection().endpoint === `http://127.0.0.1:${secondPort}`
    })
    assert.equal(api.calls.destroy.length, 0, '隧道闪断重连绝不能误杀正在跑任务的 Vast 实例')

    // 3. 放行 Worker 完成推理 → 验证 waitForJob 与 fetchArtifacts 自动通过 Port B 接回并落盘 MP4
    completeGate.allowComplete = true
    const done1 = await waitFor('任务 1 完成', () => {
      const cur = queue.get(sub1.job.id)
      return cur && (cur.status === 'done' || cur.status === 'failed') ? cur : null
    })
    assert.equal(done1.status, 'done', `任务 1 应成功完成，实际失败：${JSON.stringify(done1.error)}`)
    const mp4Path = join(dir, done1.output.dir, done1.output.images[0].file)
    const fileInfo = await stat(mp4Path)
    assert.equal(fileInfo.size, worker.mp4.length)
    assert.deepEqual(await readFile(mp4Path), worker.mp4)

    // 4. 手动关机后直接提交新任务（不点「唤醒」）：应自动清除 stoppedByUser 并重新拉起实例出片
    await session.stop()
    assert.equal(session.stoppedByUser, true)
    assert.equal(api.calls.destroy.length, 1, '手动 stop 应销毁旧实例')

    const sub2 = queue.submit({
      tool: 'video',
      presetId: 'ltx-2.5-nsfw',
      provider: 'vast',
      prompt: 'rain falling on neon street',
      resolution: '480p',
      ratio: '16:9',
      duration: 5,
      autoStart: true,
      wakeIfStopped: true,
    })
    assert.equal(sub2.ok, true, sub2.message)
    const done2 = await waitFor('关机后新任务自动唤醒并完成', () => {
      const cur = queue.get(sub2.job.id)
      return cur && (cur.status === 'done' || cur.status === 'failed') ? cur : null
    })
    assert.equal(done2.status, 'done', `关机后新任务应自动唤醒并成功，实际：${JSON.stringify(done2.error)}`)
    assert.equal(session.stoppedByUser, false)
    assert.equal(api.calls.create.length, 2)
  } finally {
    queue.dispose()
    await session.stop().catch(() => {})
    session.dispose()
    for (const t of ssh.tunnels) t.close()
    await worker.close()
  }
})

for (const dir of tempDirs) {
  await rm(dir, { recursive: true, force: true }).catch(() => {})
}

summary({ prefix: '\n' })

#!/usr/bin/env node
/**
 * MCP Server stdio 回归（M3.3）：真实 spawn `mcp/server.mjs`，用 mock 本地 API 走完整协议。
 *
 * 覆盖：
 *  - `initialize` → `tools/list`（7 个）→ `tools/call`（recipes / history / generate / cancel / session）；
 *  - stdout 只有 JSON-RPC（日志全部走 stderr）；
 *  - runtime.json 缺失时工具调用返回可读错误，不崩溃；
 *  - Token 只从 runtime.json 读取，请求头带 Bearer。
 *
 * 运行：node test/mcp-server.mjs
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createCheckRunner } from './helpers/check.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SERVER = join(ROOT, 'mcp', 'server.mjs')
const TOKEN = 'mcp-test-token'

const { check, results } = createCheckRunner()

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function json(res, code, payload) {
  const body = Buffer.from(JSON.stringify(payload))
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': body.length })
  res.end(body)
}

/** mock 本地 API：只实现 MCP 用到的路由并记录调用与客户端头。 */
function createMockApi() {
  const state = { calls: [], toolHeaders: [], authFailures: 0, jobs: new Map(), generateBodies: [], batchBodies: [], sessionBodies: [], workshopOps: [], meshOptimizeBodies: [], cancelBodies: [], videoConcatBodies: [] }
  let sequence = 0
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      state.authFailures += 1
      json(res, 401, { message: 'unauthorized' })
      return
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    state.calls.push(`${req.method} ${url.pathname}`)
    if (req.headers['x-aigc-tool']) state.toolHeaders.push(String(req.headers['x-aigc-tool']))
    if (req.method === 'GET' && url.pathname === '/api/history') {
      json(res, 200, {
        items: [
          {
            createdAt: '2026-11-22T00:00:00Z',
            presetId: 'sdxl-lightning',
            prompt: 'a cat',
            images: [{ path: 'outputs/20261122-000000-j_1/01.png' }],
          },
        ],
      })
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/generate') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
      state.generateBodies.push(body)
      if (body.prompt === 'slow-cancel-test') {
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
      sequence += 1
      const id = `j_mcp_${sequence}`
      // 图生 3D / 视频产物后缀按工具类型区分，mock 与宿主同形。
      const isMesh = body.tool === 'mesh3d' || body.tool === 'mesh3d-paint'
      const isVideo = body.tool === 'video'
      const file = isMesh ? '01.glb' : isVideo ? '01.mp4' : '01.png'
      state.jobs.set(id, {
        id,
        status: body.prompt === 'running-cancel-test' ? 'running' : body.prompt === 'multi-poll-async-test' ? 'running' : 'done',
        _pollsRemaining: body.prompt === 'multi-poll-async-test' ? 2 : 0,
        seconds: 1.2,
        tool: body.tool ?? 'generate',
        presetId: body.presetId ?? (isMesh ? body.mesh3d?.model ?? 'hunyuan3d-2mini' : 'sdxl-lightning'),
        params: {
          width: isMesh ? null : (body.width ?? (isVideo ? 1280 : 1024)),
          height: isMesh ? null : (body.height ?? (isVideo ? 720 : 1024)),
          steps: body.steps ?? 4,
          cfg: body.cfg ?? 0,
          seed: body.seed ?? 1,
          prompt: body.prompt ?? '',
          ...(isVideo && body.duration ? { duration: body.duration } : {}),
        },
        output: {
          images: [
            {
              path: `outputs/20261122-000000-${id}/${file}`,
              mediaType: isMesh ? 'mesh3d' : isVideo ? 'video' : 'image',
              width: isMesh ? null : 1,
              height: isMesh ? null : 1,
              seed: 1,
            },
          ],
        },
        error: null,
      })
      json(res, 200, state.jobs.get(id))
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/jobs/batch') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
      state.batchBodies.push(body)
      const jobs = (Array.isArray(body.items) ? body.items : []).map((item) => {
        sequence += 1
        const id = `j_mcp_${sequence}`
        state.jobs.set(id, {
          id,
          status: 'done',
          seconds: 1.2,
          presetId: item.presetId ?? 'sdxl-lightning',
          params: {
            width: item.width ?? 1024,
            height: item.height ?? 1024,
            steps: item.steps ?? 4,
            cfg: item.cfg ?? 0,
            seed: item.seed ?? 1,
            prompt: item.prompt ?? '',
          },
          output: {
            images: [{ path: `outputs/20261122-000000-${id}/01.png`, width: 1, height: 1, seed: 1 }],
          },
          error: null,
        })
        return { id, status: 'queued' }
      })
      json(res, 200, { ok: true, groupId: 'g_mcp_test', jobs })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/job') {
      const job = state.jobs.get(url.searchParams.get('id'))
      if (!job) {
        json(res, 404, { message: '任务不存在' })
        return
      }
      if (job._pollsRemaining > 0) {
        job._pollsRemaining -= 1
        if (job._pollsRemaining === 0) job.status = 'done'
      }
      json(res, 200, job)
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/job/cancel') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
      state.cancelBodies.push(body)
      const job = state.jobs.get(body.id) ?? null
      if (job && job.status === 'running') job.status = 'cancelled'
      json(res, 200, { ok: true, disposition: 'dequeued', job })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/state') {
      json(res, 200, {
        version: '0.15.0',
        protocol: '2.0.0',
        session: { state: 'ready', detail: '就绪', device: 'Mock GPU', deviceCount: 1 },
      })
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/session/start') {
      state.sessionBodies.push(JSON.parse((await readBody(req)).toString('utf8') || '{}'))
      json(res, 200, { ok: true, session: { state: 'ready', detail: '就绪' } })
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/session/stop') {
      json(res, 200, { ok: true, session: { state: 'stopped' } })
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/workshop/vectorize') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
      if (typeof body.path === 'string' && body.path.includes('fail-me')) {
        json(res, 422, { code: 'vectorize_failed', message: '模拟矢量化失败' })
        return
      }
      json(res, 200, { ok: true, path: body.path, svg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>', width: 64, height: 64, bytes: 46 })
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/workshop/op') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
      state.workshopOps.push(body)
      sequence += 1
      const id = `j_ws_${sequence}`
      // 工坊算子的产物路径在任务完成后才可知：mock 直接给一个确定路径。
      state.jobs.set(id, {
        id,
        status: 'done',
        seconds: 1.2,
        tool: body.op,
        presetId: body.op,
        params: { width: 64, height: 64, steps: 1, cfg: 0, seed: 1, prompt: '' },
        output: { images: [{ path: `outputs/20261122-000000-${id}/01.png`, width: 64, height: 64, seed: 1 }] },
        error: null,
      })
      json(res, 200, { ok: true, jobId: id })
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/mesh3d/optimize') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
      state.meshOptimizeBodies.push(body)
      json(res, 200, {
        ok: true,
        entry: {
          image: { path: `outputs/20261122-000000-${body.preset}/01.glb`, mediaType: 'mesh3d' },
          item: { jobId: 'local-mesh3d-optimize', mesh3d: { model: 'hunyuan3d-2mini' } },
        },
        report: {
          preset: body.preset,
          targetFaces: 15000,
          originalFaces: 124800,
          finalFaces: 14998,
          decimated: true,
          backend: 'pymeshlab',
        },
      })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/local-gpu/loras') {
      json(res, 200, { ok: true, loras: [{ assetId: 'a'.repeat(64), name: '像素道具 LoRA', family: 'flux2', triggers: ['pixel_item'] }] })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/lora-recipes') {
      json(res, 200, {
        ok: true,
        recipes: [{
          id: 'rec_1',
          name: '游戏像素配方',
          basePresetId: 'flux2-klein-4b',
          family: 'flux2',
          loras: [{ mode: 'single', id: 'pixel-art', source: 'hf', scale: 0.9, trigger: 'PXART4' }],
          params: { steps: 6, cfg: 1 },
          promptPrefix: 'pixel game icon',
        }],
      })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/poses/asset') {
      const buf = Buffer.alloc(24)
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
      buf.writeUInt32BE(13, 8)
      buf.write('IHDR', 12, 'latin1')
      buf.writeUInt32BE(512, 16)
      buf.writeUInt32BE(512, 20)
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': buf.length })
      res.end(buf)
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/file') {
      const reqPath = url.searchParams.get('path') || ''
      if (reqPath.endsWith('white.glb')) {
        const glb = Buffer.alloc(24)
        glb.writeUInt32LE(0x46546c67, 0)
        glb.writeUInt32LE(2, 4)
        glb.writeUInt32LE(24, 8)
        res.writeHead(200, { 'content-type': 'model/gltf-binary', 'content-length': glb.length })
        res.end(glb)
        return
      }
      if (reqPath.endsWith('.png')) {
        const png = Buffer.alloc(24)
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0)
        png.writeUInt32BE(13, 8)
        png.write('IHDR', 12, 'latin1')
        png.writeUInt32BE(64, 16)
        png.writeUInt32BE(64, 20)
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': png.length })
        res.end(png)
        return
      }
      json(res, 404, { message: 'file not found' })
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/video/concat') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
      state.videoConcatBodies.push(body)
      json(res, 200, {
        ok: true,
        mode: 'copy',
        reencoded: false,
        count: Array.isArray(body.paths) ? body.paths.length : 0,
        durationMs: 120,
        entry: {
          image: { path: 'outputs/20261122-000000-j_concat/merged.mp4', width: 1280, height: 720, duration: 10 },
        },
      })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/poses/catalog') {
      json(res, 200, {
        ok: true,
        groups: [{
          key: '全身单人・标准系::001',
          system: '全身单人・标准系',
          number: '001',
          category: '动作',
          name: '挥剑攻击',
          sfw: true,
          views: [{ id: 'pose_sword_front', angle: '正面' }, { id: 'pose_sword_side', angle: '侧面' }],
        }],
        categories: ['动作'],
      })
      return
    }
    json(res, 404, { message: 'unknown' })
  })
  return {
    state,
    listen: () =>
      new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve(server.address().port))
      }),
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

/** 极简 stdio JSON-RPC 客户端：按行解析，stdout 每行都必须是合法 JSON-RPC。 */
function createClient(child) {
  const pending = new Map()
  const stdoutLines = []
  let buffer = ''
  let nextId = 1
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8')
    let index = buffer.indexOf('\n')
    while (index !== -1) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line) {
        stdoutLines.push(line)
        let message = null
        try {
          message = JSON.parse(line)
        } catch {
          throw new Error(`stdout 出现非 JSON 输出：${line.slice(0, 200)}`)
        }
        if (message.id != null && pending.has(message.id)) {
          const { resolve, reject } = pending.get(message.id)
          pending.delete(message.id)
          if (message.error) reject(new Error(message.error.message ?? 'json-rpc error'))
          else resolve(message.result)
        }
      }
      index = buffer.indexOf('\n')
    }
  })
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  const notify = (method, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }
  return { request, notify, stdoutLines }
}

async function startMcp(runtimePath) {
  const child = spawn(process.execPath, [SERVER, '--runtime', runtimePath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk)
  })
  const client = createClient(child)
  const initialized = await client.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'mcp-test', version: '0.0.0' },
  })
  client.notify('notifications/initialized', {})
  return { child, client, initialized, stderrOf: () => stderr }
}

async function main() {
  const root = await mkdtemp(join(tmpdir(), 'aigc-mcp-test-'))
  const api = createMockApi()
  const port = await api.listen()
  const runtimePath = join(root, 'runtime.json')
  await writeFile(
    runtimePath,
    JSON.stringify({
      schema: 1,
      pid: process.pid,
      port,
      origin: `http://127.0.0.1:${port}`,
      token: TOKEN,
      version: '0.15.0',
      protocol: '2.0.0',
      workspace: root,
      startedAt: new Date().toISOString(),
    }),
  )

  let session = null
  try {
    await check('initialize 返回服务信息', async () => {
      session = await startMcp(runtimePath)
      assert.equal(session.initialized.serverInfo?.name, 'aigc-studio')
    })

    await check('tools/list 返回 14 个工具且含 JSON Schema', async () => {
      const result = await session.client.request('tools/list', {})
      assert.equal(result.tools.length, 14)
      assert.deepEqual(
        result.tools.map((tool) => tool.name),
        [
          'imagen_generate',
          'imagen_upscale',
          'imagen_batch',
          'imagen_recipes',
          'imagen_session',
          'imagen_history',
          'imagen_cancel',
          'imagen_workshop',
          'imagen_loras',
          'imagen_poses',
          'imagen_mesh3d',
          'imagen_pipeline',
          'imagen_job_status',
          'imagen_video',
        ],
      )
      for (const tool of result.tools) {
        assert.equal(tool.inputSchema.type, 'object')
      }
      const generate = result.tools.find((tool) => tool.name === 'imagen_generate')
      assert.equal(generate.inputSchema.properties.includeImage.type, 'boolean')
      const workshop = result.tools.find((tool) => tool.name === 'imagen_workshop')
      assert.equal(workshop.inputSchema.properties.includeImage.type, 'boolean')
      const mesh3d = result.tools.find((tool) => tool.name === 'imagen_mesh3d')
      assert.equal(mesh3d.inputSchema.properties.includeImage.type, 'boolean')
      // 流水线是纯编排工具：不应混入图片内联开关，但允许挂载客户端侧 exportTo。
      const pipeline = result.tools.find((tool) => tool.name === 'imagen_pipeline')
      assert.equal(pipeline.inputSchema.properties.includeImage, undefined)
      assert.equal(pipeline.inputSchema.properties.exportTo.type, 'string')
      assert.equal(generate.inputSchema.properties.exportTo.type, 'string')
    })

    await check('initialize 声明 tasks 能力（异步任务层可用）', () => {
      assert.ok(session.initialized.capabilities?.tasks, 'initialize 应声明 tasks 能力')
    })

    await check('imagen_workshop / imagen_loras / imagen_poses 完整走通', async () => {
      const vec = await session.client.request('tools/call', {
        name: 'imagen_workshop',
        arguments: { op: 'vectorize', path: 'outputs/20261122-000000-j_1/01.png' },
      })
      assert.match(vec.content[0].text, /SVG 矢量化完成/)

      const loras = await session.client.request('tools/call', {
        name: 'imagen_loras',
        arguments: { keyword: '像素', source: 'all' },
      })
      assert.match(loras.content[0].text, /像素道具 LoRA/)
      assert.match(loras.content[0].text, /游戏像素配方/)

      const poses = await session.client.request('tools/call', {
        name: 'imagen_poses',
        arguments: { keyword: '挥剑', angle: '侧面' },
      })
      assert.match(poses.content[0].text, /pose_sword_side/)
    })

    await check('imagen_recipes 纯本地检索（不请求服务）', async () => {
      const before = api.state.calls.length
      const result = await session.client.request('tools/call', {
        name: 'imagen_recipes',
        arguments: { keyword: '日系', limit: 2 },
      })
      assert.ok(result.content[0].text.length > 0)
      assert.equal(api.state.calls.length, before, '配方工具不应请求本地 API')
    })

    await check('暂停的修图图鉴只返回说明，不请求服务或返回配方', async () => {
      const before = api.state.calls.length
      const result = await session.client.request('tools/call', {
        name: 'imagen_recipes',
        arguments: { domain: 'photo-retouch', keyword: '电影', limit: 3 },
      })
      assert.match(result.content[0].text, /修图图鉴已暂停/)
      assert.doesNotMatch(result.content[0].text, /提示词：/)
      assert.equal(api.state.calls.length, before)
    })

    await check('imagen_history 映射 GET /api/history 并返回路径', async () => {
      const result = await session.client.request('tools/call', {
        name: 'imagen_history',
        arguments: { limit: 5 },
      })
      assert.match(result.content[0].text, /outputs\/20261122-000000-j_1\/01\.png/)
    })

    await check('imagen_generate 提交 + 轮询 + 文本汇总', async () => {
      const result = await session.client.request('tools/call', {
        name: 'imagen_generate',
        arguments: { prompt: 'a cat', count: 1, waitSeconds: 5 },
      })
      assert.equal(result.isError, undefined)
      assert.match(result.content[0].text, /任务 j_mcp_/)
      assert.match(result.content[0].text, /outputs\/20261122-000000-j_mcp_/)
      assert.ok(api.state.calls.includes('POST /api/generate'))
      assert.ok(api.state.calls.includes('GET /api/job'))
    })

    await check('imagen_session status 映射 /api/state', async () => {
      const result = await session.client.request('tools/call', {
        name: 'imagen_session',
        arguments: { action: 'status' },
      })
      assert.match(result.content[0].text, /会话状态：ready/)
      assert.match(result.content[0].text, /Mock GPU/)
    })
    await check('MCP 批量与启动透传固定方案字段，不能丢失档位/历史身份', async () => {
      const runtimePlan = { modelId: 'flux2-klein-4b', generationTier: 'quality', editionId: 'base',
        planId: 'base-cloud', planRevision: 1, planDigest: 'a'.repeat(64), providerId: 'kaggle' }
      const args = { presetId: 'flux2-klein-4b', generationTier: 'quality', variantId: 'quality', runtimePlan }
      const result = await session.client.request('tools/call', { name: 'imagen_batch', arguments: { ...args, waitSeconds: 0, items: [{ prompt: 'test' }] } })
      assert.equal(result.isError, undefined)
      const request = api.state.batchBodies.at(-1)?.items?.[0]
      for (const [key, value] of Object.entries(args)) assert.deepEqual(request[key], value)
      assert.ok(api.state.calls.includes('POST /api/jobs/batch'))
      await session.client.request('tools/call', { name: 'imagen_session', arguments: { ...args, action: 'start' } })
      assert.deepEqual(api.state.sessionBodies.at(-1), args)
    })

    await check('imagen_cancel 映射 POST /api/job/cancel', async () => {
      const result = await session.client.request('tools/call', {
        name: 'imagen_cancel',
        arguments: { jobId: 'j_mcp_1' },
      })
      assert.match(result.content[0].text, /已取消 j_mcp_1/)
      assert.ok(api.state.calls.includes('POST /api/job/cancel'))
    })

    await check('imagen_mesh3d 提交 3D 任务并按需接后处理', async () => {
      const result = await session.client.request('tools/call', {
        name: 'imagen_mesh3d',
        arguments: {
          path: 'outputs/20261122-000000-j_1/01.png',
          presetId: 'hunyuan3d-2mini',
          waitSeconds: 5,
          optimizePreset: 'standard',
        },
      })
      assert.equal(result.isError, undefined)
      assert.ok(api.state.calls.includes('POST /api/mesh3d/optimize'))
      assert.match(result.content[0].text, /游戏资产已生成/)
      assert.match(result.content[0].text, /124800 → 14998 面/)
      // 后处理请求带上的是 3D 产物路径，不是用户传的源图。
      const optimizeBody = api.state.meshOptimizeBodies.at(-1)
      assert.equal(optimizeBody.preset, 'standard')
      assert.match(optimizeBody.path, /\.glb$/)
    })

    await check('imagen_mesh3d 拒绝空 path 并给出可读错误', async () => {
      const result = await session.client.request('tools/call', {
        name: 'imagen_mesh3d',
        arguments: { path: '   ' },
      })
      assert.equal(result.isError, true)
      assert.match(result.content[0].text, /path 不能为空/)
    })

    await check('imagen_pipeline 按预设步骤链执行并把产物接到下一步', async () => {
      const result = await session.client.request('tools/call', {
        name: 'imagen_pipeline',
        arguments: {
          presetId: 'sprite-ready',
          paths: ['outputs/20261122-000000-j_1/01.png'],
          waitSeconds: 5,
        },
      })
      assert.equal(result.isError, undefined)
      assert.match(result.content[0].text, /流水线「序列帧就绪」/)
      // 先 cutout（GPU 任务），再把它的产物矢量化成 SVG。
      // 提交给队列的 op 是 `remove-bg`，不是工具 id `cutout`。
      assert.equal(api.state.workshopOps.at(-1).op, 'remove-bg')
      assert.match(result.content[0].text, /SVG（/)
      assert.match(result.content[0].text, /完成 1 张，失败 0 张/)
    })

    await check('imagen_pipeline 拒绝未知预设与超量批次', async () => {
      const unknown = await session.client.request('tools/call', {
        name: 'imagen_pipeline',
        arguments: { presetId: 'nope', paths: ['outputs/a/01.png'] },
      })
      assert.equal(unknown.isError, true)
      assert.match(unknown.content[0].text, /未知流水线预设/)

      const tooMany = await session.client.request('tools/call', {
        name: 'imagen_pipeline',
        arguments: {
          presetId: 'icon-vector',
          paths: Array.from({ length: 99 }, (_, i) => `outputs/a/${i}.png`),
        },
      })
      assert.equal(tooMany.isError, true)
      assert.match(tooMany.content[0].text, /最多/)
    })

    await check('P2：绝对路径可见、exportTo 跨项目导出与端到端 imagen_pipeline', async () => {
      const { readFile } = await import('node:fs/promises')
      const externalDir = join(root, 'external-project')

      // 1) imagen_generate 带 exportTo 导出 PNG + 返回本机路径
      const genExportPath = join(externalDir, 'hero.png')
      const genRes = await session.client.request('tools/call', {
        name: 'imagen_generate',
        arguments: { prompt: 'minimalist icon', count: 1, waitSeconds: 2, exportTo: genExportPath },
      })
      assert.equal(genRes.isError, undefined)
      assert.match(genRes.content[0].text, /本机路径：/)
      assert.match(genRes.content[0].text, /已导出至：/)
      const heroBytes = await readFile(genExportPath)
      assert.equal(heroBytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')

      // 2) 端到端 imagen_pipeline（generate.items → cutout → vectorize → exportTo 目录）
      const iconsDir = join(externalDir, 'icons')
      const pipeRes = await session.client.request('tools/call', {
        name: 'imagen_pipeline',
        arguments: {
          generate: {
            presetId: 'flux2-klein-4b',
            items: [{ prompt: 'red health potion' }, { prompt: 'blue mana potion' }],
          },
          steps: ['cutout', 'vectorize'],
          exportTo: `${iconsDir}/`,
          waitSeconds: 5,
        },
      })
      assert.equal(pipeRes.isError, undefined)
      assert.match(pipeRes.content[0].text, /完成 2 张，失败 0 张/)
      assert.match(pipeRes.content[0].text, /已导出至：/)
      const icon1 = await readFile(join(iconsDir, '01.svg'), 'utf8')
      const icon2 = await readFile(join(iconsDir, '02.svg'), 'utf8')
      assert.match(icon1, /<svg/)
      assert.match(icon2, /<svg/)

      // 3) 请求头携带 x-aigc-tool
      assert.ok(api.state.toolHeaders.includes('imagen_generate'))
      assert.ok(api.state.toolHeaders.includes('imagen_pipeline'))
    })

    await check('tasks：tools/call 带 task 参数返回句柄，tasks/get 轮询到 completed', async () => {
      const created = await session.client.request('tools/call', {
        name: 'imagen_generate',
        arguments: { prompt: 'a cat', count: 1, waitSeconds: 1 },
        task: { ttl: 60000 },
      })
      assert.ok(created.task, '应返回任务句柄而不是直接结果')
      assert.ok(['working', 'completed'].includes(created.task.status))
      const taskId = created.task.taskId
      assert.match(taskId, /^task_[0-9a-f]{12}$/)

      // 轮询到终态：mock 立即返回 done，一般第一次查询就是 completed。
      let view = null
      for (let attempt = 0; attempt < 40; attempt += 1) {
        view = await session.client.request('tasks/get', { taskId })
        if (['completed', 'failed', 'cancelled'].includes(view.status)) break
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      assert.equal(view.status, 'completed')
      assert.ok(view.result?.content?.[0]?.text, '完成的任务应带回原工具结果')
    })

    await check('tasks/list 能看到任务，tasks/get 对未知 id 报错', async () => {
      const listed = await session.client.request('tasks/list', {})
      assert.ok(Array.isArray(listed.tasks) && listed.tasks.length > 0)
      for (const task of listed.tasks) {
        assert.ok(['working', 'input_required', 'completed', 'failed', 'cancelled'].includes(task.status))
      }
      await assert.rejects(
        () => session.client.request('tasks/get', { taskId: 'task_does_not_exist' }),
        /未知任务/,
      )
    })

    await check('tasks：查询类工具带 task 参数时立即完成（不阻塞）', async () => {
      const created = await session.client.request('tools/call', {
        name: 'imagen_history',
        arguments: { limit: 1 },
        task: { ttl: 60000 },
      })
      // 协议要求带 task 的调用必须回 CreateTaskResult，所以查询类工具也包一层，
      // 但它在返回前就已经完成，客户端无需轮询。
      assert.ok(created.task, '带 task 参数应返回任务句柄')
      assert.equal(created.task.status, 'completed')
      const view = await session.client.request('tasks/get', { taskId: created.task.taskId })
      assert.equal(view.status, 'completed')
      assert.match(view.result?.content?.[0]?.text ?? '', /outputs\//)
    })

    await check('imagen_pipeline 单图 HTTP 失败不阻断同批其余图片', async () => {
      const result = await session.client.request('tools/call', {
        name: 'imagen_pipeline',
        arguments: {
          presetId: 'icon-vector',
          paths: ['outputs/fail-me/01.png', 'outputs/ok/02.png'],
          waitSeconds: 5,
        },
      })
      assert.equal(result.isError, undefined)
      assert.match(result.content[0].text, /outputs\/fail-me\/01\.png：失败于 vectorize/)
      assert.match(result.content[0].text, /outputs\/ok\/02\.png：SVG（/)
      assert.match(result.content[0].text, /完成 1 张，失败 1 张/)
    })

    await check('tasks/result 返回原工具 CallToolResult 负载', async () => {
      const created = await session.client.request('tools/call', {
        name: 'imagen_generate',
        arguments: { prompt: 'a dog', count: 1, waitSeconds: 1 },
        task: { ttl: 60000 },
      })
      const payload = await session.client.request('tasks/result', { taskId: created.task.taskId })
      assert.ok(Array.isArray(payload.content) && payload.content.length > 0)
      assert.match(payload.content[0].text, /outputs\//)
    })

    await check('tasks/cancel 后后台回调不会把 cancelled 覆写回 completed，且联动取消 Host 任务', async () => {
      const cancelCallsBefore = api.state.calls.filter((c) => c === 'POST /api/job/cancel').length
      const created = await session.client.request('tools/call', {
        name: 'imagen_generate',
        arguments: { prompt: 'slow-cancel-test', count: 1, waitSeconds: 2 },
        task: { ttl: 60000 },
      })
      const taskId = created.task.taskId
      assert.equal(created.task.status, 'working')
      const cancelled = await session.client.request('tasks/cancel', { taskId })
      assert.equal(cancelled.status, 'cancelled')
      // 等慢请求的后台回调执行完毕，确认状态仍停留在 cancelled 且联动调用了 POST /api/job/cancel。
      await new Promise((resolve) => setTimeout(resolve, 350))
      const after = await session.client.request('tasks/get', { taskId })
      assert.equal(after.status, 'cancelled')
      const cancelCallsAfter = api.state.calls.filter((c) => c === 'POST /api/job/cancel').length
      assert.ok(cancelCallsAfter > cancelCallsBefore, 'tasks/cancel 应联动调用 Host POST /api/job/cancel')
      await assert.rejects(
        () => session.client.request('tasks/result', { taskId }),
        /任务已取消/,
      )
    })

    await check('tasks/cancel 对运行中 Host 任务立即联动 POST /api/job/cancel，且异步 Task 支持多轮轮询', async () => {
      const cancelCountBefore = api.state.cancelBodies.length
      const created = await session.client.request('tools/call', {
        name: 'imagen_generate',
        arguments: { prompt: 'running-cancel-test', count: 1 },
        task: { ttl: 60000 },
      })
      const taskId = created.task.taskId
      await new Promise((resolve) => setTimeout(resolve, 150))
      const cancelled = await session.client.request('tasks/cancel', { taskId })
      assert.equal(cancelled.status, 'cancelled')
      assert.ok(api.state.cancelBodies.length > cancelCountBefore, '应对运行中的 Host jobId 调用 /api/job/cancel')

      const asyncDone = await session.client.request('tools/call', {
        name: 'imagen_generate',
        arguments: { prompt: 'multi-poll-async-test', count: 1 },
        task: { ttl: 60000 },
      })
      const result = await session.client.request('tasks/result', { taskId: asyncDone.task.taskId })
      assert.match(result.content[0].text, /done/)
    })

    await check('imagen_batch 不透传 Schema 未声明的 dependsOnIndex 字段', async () => {
      const result = await session.client.request('tools/call', {
        name: 'imagen_batch',
        arguments: {
          items: [{ prompt: 'first' }, { prompt: 'second', dependsOnIndex: [0] }],
          waitSeconds: 2,
        },
      })
      assert.equal(result.isError, undefined)
      const submittedItems = api.state.batchBodies.at(-1)?.items ?? []
      assert.equal(submittedItems.length, 2)
      assert.equal(submittedItems[1].dependsOnIndex, undefined, '未在 batchItemParameters 声明的 dependsOnIndex 不应死透传')
    })

    await check('Phase 2：MCP imagen_job_status、loraRecipeId 展开、controlnet(poseId) 与 reference 互斥', async () => {
      // 1) imagen_job_status
      const statusRes = await session.client.request('tools/call', {
        name: 'imagen_job_status',
        arguments: { jobId: 'j_mcp_1' },
      })
      assert.equal(statusRes.isError, undefined)
      assert.match(statusRes.content[0].text, /任务 j_mcp_1/)

      // 2) loraRecipeId 展开
      const recipeGen = await session.client.request('tools/call', {
        name: 'imagen_generate',
        arguments: { prompt: 'potion', loraRecipeId: 'rec_1', waitSeconds: 1 },
      })
      assert.equal(recipeGen.isError, undefined)
      const recipeBody = api.state.generateBodies.at(-1)
      assert.equal(recipeBody.presetId, 'flux2-klein-4b')
      assert.equal(recipeBody.steps, 6)
      assert.equal(recipeBody.cfg, 1)
      assert.equal(recipeBody.lora.id, 'pixel-art')
      assert.match(recipeBody.prompt, /^pixel game icon, potion/)

      // 3) controlnet(poseId)
      const poseGen = await session.client.request('tools/call', {
        name: 'imagen_generate',
        arguments: {
          prompt: 'hero',
          presetId: 'biglust-v16',
          controlnet: { poseId: 'pose_sword_front', mode: 'depth', strength: 0.75, end: 0.85 },
          waitSeconds: 1,
        },
      })
      assert.equal(poseGen.isError, undefined)
      const poseBody = api.state.generateBodies.at(-1)
      assert.equal(poseBody.control.mode, 'depth')
      assert.equal(poseBody.control.poseId, 'pose_sword_front')
      assert.ok(poseBody.control.image)

      // 4) reference 与 references 互斥拒绝
      const mixedRef = await session.client.request('tools/call', {
        name: 'imagen_generate',
        arguments: {
          prompt: 'bad',
          reference: { path: 'outputs/a/01.png', strength: 0.6 },
          references: ['outputs/b/01.png'],
        },
      })
      assert.equal(mixedRef.isError, true)
      assert.match(mixedRef.content[0].text, /互斥/)

      // 5) lora / loraRecipeId 与 loras 互斥拒绝
      const mixedLora = await session.client.request('tools/call', {
        name: 'imagen_generate',
        arguments: {
          prompt: 'bad lora mix',
          loraRecipeId: 'rec_1',
          loras: [{ id: 'pixel-art' }],
        },
      })
      assert.equal(mixedLora.isError, true)
      assert.match(mixedLora.content[0].text, /互斥/)
    })

    await check('Phase 3：imagen_video、imagen_mesh3d(paint)、MCP Prompts 与只读 Resources', async () => {
      assert.ok(session.initialized.capabilities?.prompts, 'initialize 应声明 prompts 能力')
      assert.ok(session.initialized.capabilities?.resources, 'initialize 应声明 resources 能力')

      // 1) prompts/list & prompts/get
      const promptList = await session.client.request('prompts/list', {})
      assert.deepEqual(
        promptList.prompts.map((p) => p.name),
        ['game-assets', 'character-sheet', 'ecommerce-graphic', 'short-video'],
      )
      const gotPrompt = await session.client.request('prompts/get', {
        name: 'short-video',
        arguments: { goal: '3 镜头赛博街角宣传片' },
      })
      assert.equal(gotPrompt.messages.length, 1)
      assert.match(gotPrompt.messages[0].content.text, /短视频分镜工作流规范/)
      assert.match(gotPrompt.messages[0].content.text, /3 镜头赛博街角宣传片/)

      // 2) resources/list & resources/read
      const resList = await session.client.request('resources/list', {})
      assert.deepEqual(
        resList.resources.map((r) => r.uri),
        ['aigc://workspace/history', 'aigc://session/state', 'aigc://models/catalog'],
      )
      const historyRes = await session.client.request('resources/read', { uri: 'aigc://workspace/history' })
      const historyJson = JSON.parse(historyRes.contents[0].text)
      assert.equal(historyJson.items[0].presetId, 'sdxl-lightning')

      const stateRes = await session.client.request('resources/read', { uri: 'aigc://session/state' })
      const stateJson = JSON.parse(stateRes.contents[0].text)
      assert.equal(stateJson.session.state, 'ready')

      const catalogRes = await session.client.request('resources/read', { uri: 'aigc://models/catalog' })
      const catalogJson = JSON.parse(catalogRes.contents[0].text)
      assert.ok(Array.isArray(catalogJson.presets) && catalogJson.presets.length > 0)
      assert.ok(Array.isArray(catalogJson.mesh3dModels) && catalogJson.mesh3dModels.length > 0)

      // 3) imagen_mesh3d(action="paint") 读取工作区 .glb 并提交 mesh3d-paint
      const paintRes = await session.client.request('tools/call', {
        name: 'imagen_mesh3d',
        arguments: {
          action: 'paint',
          path: 'outputs/20261122-000000-j_1/01.png',
          meshPath: 'outputs/20261122-000000-j_mesh/white.glb',
          seed: 77,
          waitSeconds: 1,
        },
      })
      assert.equal(paintRes.isError, undefined)
      const paintBody = api.state.generateBodies.at(-1)
      assert.equal(paintBody.tool, 'mesh3d-paint')
      assert.equal(paintBody.mesh3d.model, 'hunyuan3d-2.1')
      assert.equal(paintBody.mesh3d.seed, 77)
      assert.ok(paintBody.mesh3d.mesh_b64)

      // 4) imagen_video(generate + concat + 异步 Task)
      const videoTask = await session.client.request('tools/call', {
        name: 'imagen_video',
        arguments: {
          prompt: 'slow camera orbit around crystal sword',
          presetId: 'cloud:siliconflow:MiniMaxAI/MiniMax-H3',
          duration: 5,
          waitSeconds: 1,
        },
        task: { ttl: 60000 },
      })
      assert.ok(videoTask.task?.taskId)
      const videoResult = await session.client.request('tasks/result', { taskId: videoTask.task.taskId })
      assert.match(videoResult.content[0].text, /01\.mp4/)
      assert.equal(api.state.generateBodies.at(-1).tool, 'video')

      const concatRes = await session.client.request('tools/call', {
        name: 'imagen_video',
        arguments: {
          action: 'concat',
          paths: ['outputs/a/01.mp4', 'outputs/b/02.mp4'],
          title: 'trailer',
        },
      })
      assert.equal(concatRes.isError, undefined)
      assert.match(concatRes.content[0].text, /merged\.mp4/)
      assert.equal(api.state.videoConcatBodies.at(-1).title, 'trailer')
    })

    await check('stdout 只有 JSON-RPC，没有日志噪声', () => {
      for (const line of session.client.stdoutLines) {
        const message = JSON.parse(line)
        assert.equal(message.jsonrpc, '2.0')
      }
      assert.ok(session.client.stdoutLines.length >= 7)
    })

    await check('runtime.json 缺失时工具调用返回可读错误且进程不崩溃', async () => {
      const missing = await startMcp(join(root, 'missing-runtime.json'))
      try {
        const result = await missing.client.request('tools/call', {
          name: 'imagen_history',
          arguments: { limit: 1 },
        })
        assert.equal(result.isError, true)
        assert.match(result.content[0].text, /runtime_missing/)
        assert.match(result.content[0].text, /请先启动 AIGC Studio/)
      } finally {
        missing.child.stdin.end()
        await new Promise((resolve) => missing.child.on('exit', resolve))
      }
    })
  } finally {
    if (session) {
      session.child.stdin.end()
      await new Promise((resolve) => session.child.on('exit', resolve))
    }
    await api.close()
    await rm(root, { recursive: true, force: true })
  }

  const failed = results.filter((item) => !item.ok)
  if (failed.length > 0) {
    console.error(`\n${failed.length} 项失败`)
    process.exitCode = 1
    return
  }
  console.log(`\n全部通过（${results.length} 项）`)
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})

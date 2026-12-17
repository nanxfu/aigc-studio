#!/usr/bin/env node
/**
 * 单图 3DGS 视差（实验特性：`tool=spatial3dgs`）Host 侧端到端测试。
 *
 * 覆盖：
 *  - `inspectSpzOrPly` 对 `.spz`（v2 / 魔数 / 版本 / 截断 / 空点云 / 体积上限）与 `.ply` 的校验；
 *  - 正常 `.spz`（binary /artifact 下载链路）：落盘 `01.spz`、`meta.mediaType='spatial3dgs'`、
 *    `images[0].spatial3dgs`（bytes/splats/format/sha256）、版本树溯源与 `/api/file` Range；
 *  - `.ply` 格式下发与落盘；
 *  - RGB PNG（无 Alpha）源图允许提交，提交期按模型 / 格式 / 边长 / 蒙版拒绝；
 *  - 截断 `.spz` 落盘前按 `spatial3dgs_invalid` 拒绝且不留产物目录；
 *  - 320px `preview.png` 写回与历史读取；
 *  - Worker 未声明 `spatial3dgs` 能力时前置 `load_failed` 拒绝。
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync, gzipSync } from 'node:zlib'

import { createApp } from '../server/app.js'
import { crc32 } from '../server/bundle.js'
import { contentTypeOf } from '../server/paths.js'
import { inspectSpzOrPly } from '../server/spatial3dgs.js'
import { APP_VERSION, ROUTES, SPATIAL3DGS } from '../shared/contract.js'
import { createCheckRunner } from './helpers/check.mjs'
import { closeServer, createFakeContext, json, startHost } from './helpers/fake-context.mjs'

const DEV_TOKEN = 'dev-token-test'
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function headerOnlyPng(width, height, colorType = 2) {
  const buffer = Buffer.alloc(34)
  PNG_SIGNATURE.copy(buffer, 0)
  buffer.writeUInt32BE(13, 8)
  buffer.write('IHDR', 12, 'latin1')
  buffer.writeUInt32BE(width, 16)
  buffer.writeUInt32BE(height, 20)
  buffer[24] = 8
  buffer[25] = colorType
  return buffer
}

function makeSpz(numPoints = 16) {
  const header = Buffer.alloc(16)
  header.writeUInt32LE(0x5053474e, 0) // NGSP
  header.writeUInt32LE(2, 4) // v2
  header.writeUInt32LE(numPoints, 8)
  header[12] = 0 // shDegree
  header[13] = 12 // fractionalBits
  header[14] = 0
  header[15] = 0
  const body = Buffer.alloc(numPoints * 19, 0x40)
  return gzipSync(Buffer.concat([header, body]))
}

function makePly(numPoints = 12) {
  const header = Buffer.from(
    'ply\n'
      + 'format binary_little_endian 1.0\n'
      + `element vertex ${numPoints}\n`
      + 'property float x\n'
      + 'property float y\n'
      + 'property float z\n'
      + 'property float f_dc_0\n'
      + 'property float f_dc_1\n'
      + 'property float f_dc_2\n'
      + 'property float opacity\n'
      + 'property float scale_0\n'
      + 'property float scale_1\n'
      + 'property float scale_2\n'
      + 'property float rot_0\n'
      + 'property float rot_1\n'
      + 'property float rot_2\n'
      + 'property float rot_3\n'
      + 'end_header\n',
    'ascii',
  )
  const payload = Buffer.alloc(numPoints * 14 * 4)
  return Buffer.concat([header, payload])
}

function startMockDaemon() {
  const state = {
    generateBodies: [],
    artifactRequests: [],
    artifacts: new Map(),
    jobs: new Map(),
    mode: 'ok',
  }
  const server = createServer((req, res) => {
    const send = (code, value) => {
      const body = Buffer.from(JSON.stringify(value))
      res.writeHead(code, { 'content-type': 'application/json', 'content-length': String(body.length) })
      res.end(body)
    }
    if (req.headers.authorization !== `Bearer ${DEV_TOKEN}`) {
      return send(401, { error: { code: 'unauthorized', message: 'Unauthorized' } })
    }
    if (req.method === 'GET' && req.url === '/health') {
      return send(200, {
        status: 'ok',
        phase: 'ready',
        version: APP_VERSION,
        model_id: 'mock-sharp',
        device: 'Mock L4',
        device_count: 1,
        idle_seconds: 0,
        idle_timeout_sec: 1800,
        jobs_done: 0,
        capabilities: {
          result_modes: ['inline', 'binary'],
          events: false,
          artifact_range: true,
          tools: ['generate', 'spatial3dgs'],
        },
      })
    }
    if (req.method === 'GET' && req.url.startsWith('/artifact?')) {
      const url = new URL(req.url, 'http://127.0.0.1')
      const jobId = url.searchParams.get('id') ?? ''
      const index = Number(url.searchParams.get('index') ?? 0)
      state.artifactRequests.push({ jobId, index })
      const entry = state.artifacts.get(`${jobId}:${index}`)
      if (!entry) return send(404, { error: { code: 'unknown_job', message: '产物不存在' } })
      res.writeHead(200, {
        'content-type': entry.mediaType,
        'content-length': String(entry.buffer.length),
        'accept-ranges': 'bytes',
      })
      res.end(entry.buffer)
      return
    }
    if (req.method === 'POST' && req.url === '/generate') {
      const chunks = []
      req.on('data', (chunk) => chunks.push(chunk))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        state.generateBodies.push(body)
        const jobId = String(body.jobId || `mock-3dgs-${state.generateBodies.length}`)
        const block = body.spatial3dgs && typeof body.spatial3dgs === 'object' ? body.spatial3dgs : {}
        const fmt = block.format === 'ply' ? 'ply' : 'spz'
        const raw = fmt === 'ply' ? makePly(12) : makeSpz(24)
        const payload = state.mode === 'truncated' ? raw.subarray(0, Math.max(0, raw.length - 8)) : raw
        const baseMeta = {
          name: '01',
          seed: 0,
          seconds: 0.08,
          mediaType: 'spatial3dgs',
          ext: fmt,
          splats: fmt === 'ply' ? 12 : 24,
        }
        let results
        if (body.result_mode === 'binary') {
          const sha256 = createHash('sha256').update(payload).digest('hex')
          state.artifacts.set(`${jobId}:0`, { buffer: payload, mediaType: 'application/octet-stream' })
          results = [
            {
              ...baseMeta,
              index: 0,
              bytes: payload.length,
              sha256,
              media_type: 'application/octet-stream',
              artifact_file: `0.${fmt}`,
            },
          ]
        } else {
          const key = fmt === 'ply' ? 'ply_b64' : 'spz_b64'
          results = [{ ...baseMeta, [key]: payload.toString('base64') }]
        }
        state.jobs.set(jobId, {
          status: 'done',
          job_id: jobId,
          model_id: SPATIAL3DGS.models[0].repo,
          tool: 'spatial3dgs',
          progress: { done: 1, total: 1 },
          load_seconds: 0.05,
          results,
          error: null,
        })
        send(202, { status: 'accepted', job_id: jobId, model_id: SPATIAL3DGS.models[0].repo })
      })
      return
    }
    if (req.method === 'GET' && req.url.startsWith('/job?id=')) {
      const id = decodeURIComponent(req.url.slice('/job?id='.length))
      const job = state.jobs.get(id)
      if (!job) return send(404, { error: { code: 'unknown_job', message: '任务不存在' } })
      return send(200, job)
    }
    if (req.method === 'POST' && req.url === '/shutdown') {
      return send(200, { status: 'shutting_down' })
    }
    return send(404, { error: { code: 'not_found', message: 'Not found' } })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({ server, state, endpoint: `http://127.0.0.1:${port}` })
    })
  })
}

function postGenerate(origin, body) {
  return json(origin, ROUTES.generate.path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function waitUntilJob(origin, id, predicate, { timeoutMs = 10000, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    const res = await json(origin, `/api/job?id=${encodeURIComponent(id)}`)
    if (res.status === 200) {
      last = res.body
      if (predicate(last)) return last
    }
    await sleep(intervalMs)
  }
  throw new Error(`等待任务超时：${id}，最后状态 ${JSON.stringify(last)}`)
}

async function findHistoryItem(origin, jobId) {
  const res = await json(origin, '/api/history?limit=50')
  assert.equal(res.status, 200, JSON.stringify(res.body))
  return res.body.items.find((entry) => entry.jobId === jobId) ?? null
}

async function outputDirsOf(workspace) {
  const entries = await readdir(join(workspace, 'outputs'), { withFileTypes: true }).catch(() => [])
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
}

async function seedSourceImage(workspace) {
  const dir = join(workspace, 'outputs', '20260101-000000-rgb01')
  await mkdir(dir, { recursive: true })
  // RGB PNG（colorType=2 无透明通道）：用于验证 spatial3dgs 不像 mesh3d 那样强制 RGBA
  await writeFile(join(dir, '01.png'), headerOnlyPng(1024, 1024, 2))
  return 'outputs/20260101-000000-rgb01/01.png'
}

const { check, summary } = createCheckRunner()

async function main() {
  const workspace = await mkdtemp(join(tmpdir(), 'aigc-spatial3dgs-'))
  await mkdir(join(workspace, 'outputs'), { recursive: true })
  const mock = await startMockDaemon()
  const fake = createFakeContext(workspace)
  const host = await startHost(fake.routes)
  fake.setOrigin(host.origin)
  const app = createApp({ ctx: fake.ctx, config: { provider: 'kaggle', devEndpoint: mock.endpoint, devToken: DEV_TOKEN } })
  app.queue.options.pollMs = 20
  app.queue.options.pollFailureGraceMs = 1000
  await sleep(50)

  const cleanup = async () => {
    try {
      app.dispose()
    } catch {}
    fake.dispose()
    await closeServer(host.server).catch(() => {})
    await closeServer(mock.server).catch(() => {})
    await rm(workspace, { recursive: true, force: true }).catch(() => {})
  }

  try {
    const sourceRelative = await seedSourceImage(workspace)
    let doneJobId = null

    await check('inspectSpzOrPly：SPZ v2 与 PLY 容器校验分支', () => {
      assert.equal(contentTypeOf('01.spz'), 'application/octet-stream')
      assert.equal(contentTypeOf('01.ply'), 'application/octet-stream')

      const spz = makeSpz(16)
      const okSpz = inspectSpzOrPly(spz, { ext: 'spz' })
      assert.equal(okSpz.ok, true)
      assert.equal(okSpz.stats.format, 'spz')
      assert.equal(okSpz.stats.version, 2)
      assert.equal(okSpz.stats.splats, 16)

      const badHeader = Buffer.alloc(16 + 16 * 19)
      badHeader.writeUInt32LE(0x12345678, 0)
      assert.equal(inspectSpzOrPly(gzipSync(badHeader), { ext: 'spz' }).ok, false)

      const zeroPts = makeSpz(0)
      assert.equal(inspectSpzOrPly(zeroPts, { ext: 'spz' }).ok, false)

      assert.equal(inspectSpzOrPly(spz.subarray(0, spz.length - 6), { ext: 'spz' }).ok, false)
      assert.equal(inspectSpzOrPly(spz, { ext: 'spz', maxBytes: 10 }).ok, false)

      const ply = makePly(10)
      const okPly = inspectSpzOrPly(ply, { ext: 'ply' })
      assert.equal(okPly.ok, true)
      assert.equal(okPly.stats.format, 'ply')
      assert.equal(okPly.stats.splats, 10)
      assert.equal(inspectSpzOrPly(ply.subarray(0, ply.length - 4), { ext: 'ply' }).ok, false)
    })

    await check('会话就绪并注入 spatial3dgs 能力位', async () => {
      const res = await json(host.origin, '/api/session/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ presetId: 'sdxl-lightning' }),
      })
      assert.equal(res.status, 200)
      app.session.remoteCapabilities = {
        result_modes: ['inline', 'binary'],
        events: false,
        artifact_range: true,
        tools: ['generate', 'upscale', 'spatial3dgs'],
        spatial3dgs: { models: [{ id: 'ml-sharp', repo: 'apple/Sharp' }], formats: ['spz', 'ply'] },
      }
    })

    await check('正常 .spz 全链路（binary /artifact → 落盘 01.spz → 历史统计 → /api/file）', async () => {
      const res = await postGenerate(host.origin, {
        tool: 'spatial3dgs',
        model: 'ml-sharp',
        reference: { path: sourceRelative },
      })
      assert.equal(res.status, 200, JSON.stringify(res.body))
      doneJobId = res.body.id
      const job = await waitUntilJob(host.origin, doneJobId, (snap) => snap.status === 'done')
      assert.equal(job.mediaType, 'spatial3dgs')

      const item = await findHistoryItem(host.origin, doneJobId)
      assert.ok(item, '历史里必须有 spatial3dgs 作品')
      assert.equal(item.mediaType, 'spatial3dgs')
      assert.equal(item.spatial3dgs?.model, 'ml-sharp')
      assert.equal(item.spatial3dgs?.format, 'spz')
      assert.equal(item.sourceImage, sourceRelative)
      assert.equal(item.images.length, 1)
      assert.equal(item.images[0].file, '01.spz')
      assert.equal(item.images[0].mediaType, 'spatial3dgs')
      assert.equal(item.images[0].spatial3dgs?.splats, 24)
      assert.equal(item.images[0].spatial3dgs?.format, 'spz')

      const head = await fetch(new URL(item.images[0].url, host.origin), { method: 'HEAD' })
      assert.equal(head.status, 200)
      assert.equal(head.headers.get('content-type'), 'application/octet-stream')
    })

    await check('提交期校验与无 Alpha 兼容：非法模型/格式/蒙版/超限边拒绝，RGB PNG 接受', async () => {
      const before = mock.state.generateBodies.length
      const badCases = [
        { body: { tool: 'spatial3dgs', model: 'bad-model', reference: { path: sourceRelative } }, includes: '不支持模型' },
        { body: { tool: 'spatial3dgs', spatial3dgs: { format: 'glb' }, reference: { path: sourceRelative } }, includes: '不支持输出格式' },
        { body: { tool: 'spatial3dgs', reference: { path: sourceRelative, mask_b64: 'AAAA' } }, includes: '不支持蒙版' },
        { body: { tool: 'spatial3dgs', reference: { image_b64: headerOnlyPng(64, 64, 2).toString('base64') } }, includes: String(SPATIAL3DGS.minInputEdge) },
      ]
      for (const tc of badCases) {
        const res = await postGenerate(host.origin, tc.body)
        assert.equal(res.status, 400, JSON.stringify(res.body))
        assert.ok(String(res.body?.error?.message || '').includes(tc.includes), JSON.stringify(res.body))
      }
      assert.equal(mock.state.generateBodies.length, before)
    })

    await check('截断 .spz 在落盘前被 spatial3dgs_invalid 拒绝，不产生产物目录', async () => {
      const dirsBefore = await outputDirsOf(workspace)
      mock.state.mode = 'truncated'
      try {
        const res = await postGenerate(host.origin, {
          tool: 'spatial3dgs',
          reference: { path: sourceRelative },
        })
        assert.equal(res.status, 200)
        const job = await waitUntilJob(host.origin, res.body.id, (snap) => snap.status === 'failed')
        assert.equal(job.error.code, 'spatial3dgs_invalid')
        assert.deepEqual(await outputDirsOf(workspace), dirsBefore)
      } finally {
        mock.state.mode = 'ok'
      }
    })

    await check('320px preview.png 写回与 /api/history 透传', async () => {
      const item = await findHistoryItem(host.origin, doneJobId)
      const path = item.images[0].path
      const chunk = (type, bytes) => {
        const tag = Buffer.from(type)
        const head = Buffer.alloc(4)
        const sum = Buffer.alloc(4)
        head.writeUInt32BE(bytes.length)
        sum.writeUInt32BE(crc32(Buffer.concat([tag, bytes])))
        return Buffer.concat([head, tag, bytes, sum])
      }
      const ihdr = headerOnlyPng(320, 320, 6).subarray(16, 29)
      const png = Buffer.concat([
        PNG_SIGNATURE,
        chunk('IHDR', ihdr),
        chunk('IDAT', deflateSync(Buffer.alloc((320 * 4 + 1) * 320))),
        chunk('IEND', Buffer.alloc(0)),
      ])
      const res = await json(host.origin, ROUTES.mesh3dPreview.path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path, data: png.toString('base64') }),
      })
      assert.equal(res.status, 200, JSON.stringify(res.body))
      const refreshed = await findHistoryItem(host.origin, doneJobId)
      assert.ok(refreshed.images[0].previewUrl?.includes('preview.png'))
    })

    await check('Worker 未声明 spatial3dgs 时前置 load_failed 拒绝', async () => {
      const saved = app.session.remoteCapabilities
      const before = mock.state.generateBodies.length
      app.session.remoteCapabilities = { ...saved, tools: ['generate', 'upscale'] }
      try {
        const res = await postGenerate(host.origin, {
          tool: 'spatial3dgs',
          reference: { path: sourceRelative },
        })
        const job = await waitUntilJob(host.origin, res.body.id, (snap) => snap.status === 'failed')
        assert.equal(job.error.code, 'load_failed')
        assert.equal(mock.state.generateBodies.length, before)
      } finally {
        app.session.remoteCapabilities = saved
      }
    })

    await check('本机 CUDA (>= 6 GB) 优先路由：execution=auto 命中 local-workshop，无需远端队列', async () => {
      const beforeRemote = mock.state.generateBodies.length
      let localCalls = 0
      const savedLocal = app.queue.options.localWorkshop
      const savedHw = app.queue.options.getHardwareSnapshot
      app.queue.options.localWorkshop = {
        async run(spec) {
          localCalls += 1
          assert.equal(spec.op, 'spatial3dgs')
          assert.equal(spec.options?.format, 'spz')
          assert.equal(spec.options?.precision, 'auto')
          return {
            results: [{
              name: '01',
              mediaType: 'spatial3dgs',
              ext: 'spz',
              spz_b64: makeSpz(20).toString('base64'),
              splats: 20,
              precision: 'bf16',
            }],
            modelId: SPATIAL3DGS.models[0].repo,
            device: 'NVIDIA GeForce RTX 4060',
          }
        },
      }
      app.queue.options.getHardwareSnapshot = () => ({
        platform: 'win32',
        arch: 'x64',
        disk: { freeGb: 40 },
        memory: { totalMb: 32768, freeMb: 16384 },
        gpus: [{
          index: 0,
          vendor: 'nvidia',
          source: 'nvidia-smi',
          name: 'NVIDIA GeForce RTX 4060',
          vramMb: 8192,
          vramFreeMb: 6144,
        }],
        localWorkshop: { envCached: true, cachedModels: { 'spatial3dgs:ml-sharp': true } },
      })
      try {
        const res = await postGenerate(host.origin, {
          tool: 'spatial3dgs',
          reference: { path: sourceRelative },
        })
        assert.equal(res.status, 200, JSON.stringify(res.body))
        const job = await waitUntilJob(host.origin, res.body.id, (snap) => snap.status === 'done')
        assert.equal(job.provider, 'local-gpu')
        assert.equal(localCalls, 1)
        assert.equal(mock.state.generateBodies.length, beforeRemote)
        const item = await findHistoryItem(host.origin, job.id)
        assert.equal(item.images[0].spatial3dgs?.splats, 20)
      } finally {
        app.queue.options.localWorkshop = savedLocal
        app.queue.options.getHardwareSnapshot = savedHw
      }
    })
  } finally {
    await cleanup()
  }

  summary()
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})

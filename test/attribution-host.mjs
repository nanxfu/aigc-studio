// 白盒归因的宿主预算与取消链路：不启动真实 GPU，用假 sd-server 响应验证请求形状。
//
// 覆盖：
//  - 本机默认只发 1 个探针步、最多 4 段删词；
//  - 每步后检查 shouldYield，生图入队后不再发下一步；
//  - 外部 AbortSignal 中止在途请求并让整次归因优雅回落；
//  - HTTP 客户端断开后，路由把 AbortSignal 透传给打分器。
//
// 运行：node test/attribution-host.mjs

import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createCausalScorer } from '../server/prompt-engine/causal-scorer.js'
import { evaluatePostGeneration } from '../server/prompt-engine/post-eval.js'
import { createAttributionRoutes } from '../server/routes/attribution.js'
import { closeServer, startHost, workspaceContext } from './helpers/fake-context.mjs'

const noopLog = { info() {}, warn() {}, debug() {}, error() {} }
const PROMPT = 'red dress, blue hat, golden necklace, wooden bridge, rainy street, neon sign'

async function makeLocalImage() {
  const dir = await mkdtemp(join(tmpdir(), 'aigc-attribution-budget-'))
  const imgPath = join(dir, '01.png')
  await writeFile(imgPath, Buffer.from('png'))
  await writeFile(
    join(dir, 'meta.json'),
    JSON.stringify({
      version: 1,
      jobId: 'job-local-budget',
      provider: 'local-gpu',
      params: { prompt: PROMPT, negativePrompt: 'lowres', cfg: 4.5 },
      images: [{ file: '01.png', prompt: PROMPT, negativePrompt: 'lowres' }],
    }),
    'utf8',
  )
  const early = join(dir, '01.step001.latents.bin')
  const late = join(dir, '01.step009.latents.bin')
  await writeFile(early, Buffer.from('SDCPPLT1early'))
  await writeFile(late, Buffer.from('SDCPPLT1late'))
  return { dir, imgPath, early, late }
}

function deltaResponse(count) {
  return new Response(
    JSON.stringify({
      ok: true,
      degenerate: false,
      grid: 64,
      results: Array.from({ length: count }, (_, index) => ({
        index,
        causal_score: 0.8,
        map: [0.1, 0.2, 0.3],
      })),
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}

test('local causal scorer defaults to one latest probe step and evaluates all clauses in batches of 8', async () => {
  const { imgPath, late } = await makeLocalImage()
  const requests = []
  const scorer = createCausalScorer({
    getLocalGpuEndpoint: () => 'http://127.0.0.1:18080',
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body)
      requests.push(body)
      return deltaResponse(body.ablated_prompts.length)
    },
    logger: noopLog,
  })

  const result = await evaluatePostGeneration({
    imagePath: imgPath,
    prompt: PROMPT,
    causalScorer: scorer,
  })

  assert.equal(requests.length, 1)
  assert.equal(requests[0].latents, late)
  assert.equal(requests[0].ablated_prompts.length, 6)
  assert.equal(result.mode, 'whitebox_only')
  assert.equal(result.clauses.length, 6)
  assert.ok(result.clauses.every((c) => c.score === 0.8))

  // 超过 8 段从句时按每批 8 段自动分批全测
  const tenPrompt = Array.from({ length: 10 }, (_, i) => `clause_${i + 1}`).join(', ')
  const batchRequests = []
  const batchScorer = createCausalScorer({
    getLocalGpuEndpoint: () => 'http://127.0.0.1:18080',
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body)
      batchRequests.push(body)
      return deltaResponse(body.ablated_prompts.length)
    },
    logger: noopLog,
  })
  const tenResult = await evaluatePostGeneration({
    imagePath: imgPath,
    prompt: tenPrompt,
    force: true,
    causalScorer: batchScorer,
  })
  assert.deepEqual(
    batchRequests.map((r) => r.ablated_prompts.length),
    [8, 2],
  )
  assert.equal(tenResult.clauses.length, 10)
  assert.ok(tenResult.clauses.every((c) => c.score === 0.8))
})

test('local causal scorer stops before the next probe when a generation is queued', async () => {
  const { imgPath } = await makeLocalImage()
  let requests = 0
  const scorer = createCausalScorer({
    getLocalGpuEndpoint: () => 'http://127.0.0.1:18080',
    localProbeSteps: 2,
    shouldYield: () => (requests > 0 ? 'job_running' : false),
    fetchImpl: async (_url, init) => {
      requests += 1
      const body = JSON.parse(init.body)
      return deltaResponse(body.ablated_prompts.length)
    },
    logger: noopLog,
  })

  const result = await evaluatePostGeneration({
    imagePath: imgPath,
    prompt: PROMPT,
    causalScorer: scorer,
  })

  assert.equal(requests, 1)
  assert.equal(result.mode, 'whitebox_only')
})

test('local causal scorer aborts the in-flight probe and returns no whitebox result', async () => {
  const { imgPath } = await makeLocalImage()
  const controller = new AbortController()
  let requests = 0
  const scorer = createCausalScorer({
    getLocalGpuEndpoint: () => 'http://127.0.0.1:18080',
    localProbeSteps: 2,
    fetchImpl: async (_url, init) => {
      requests += 1
      controller.abort()
      const body = JSON.parse(init.body)
      return deltaResponse(body.ablated_prompts.length)
    },
    logger: noopLog,
  })

  const result = await evaluatePostGeneration({
    imagePath: imgPath,
    prompt: PROMPT,
    signal: controller.signal,
    causalScorer: scorer,
  })

  assert.equal(requests, 1)
  assert.equal(result.mode, 'unconfigured')
})

test('attribution route forwards client disconnect to the causal scorer', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'aigc-attribution-route-'))
  const outputDir = join(workspace, 'outputs')
  await mkdir(outputDir, { recursive: true })
  await writeFile(join(outputDir, '01.png'), Buffer.from('png'))

  let started
  const startedPromise = new Promise((resolve) => {
    started = resolve
  })
  let seenSignal = null
  const routes = createAttributionRoutes({
    ctx: workspaceContext(workspace),
    log: noopLog,
    causal: async ({ signal }) => {
      seenSignal = signal
      started()
      await new Promise((resolve) => {
        if (signal?.aborted) return resolve()
        signal?.addEventListener('abort', resolve, { once: true })
        return undefined
      })
      return null
    },
  })
  const route = routes.find((item) => item.name === 'output-evaluate')
  const { server, origin } = await startHost([route])
  try {
    const body = JSON.stringify({ path: 'outputs/01.png', prompt: 'red dress, blue hat' })
    const client = httpRequest(new URL('/api/outputs/evaluate', origin), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      },
    })
    client.on('error', () => {})
    client.end(body)
    await startedPromise
    assert.ok(seenSignal)
    assert.equal(seenSignal.aborted, false)
    const closed = new Promise((resolve) => {
      seenSignal.addEventListener('abort', resolve, { once: true })
    })
    client.destroy()
    const fallback = new Promise((resolve) => {
      const timer = setTimeout(resolve, 1000)
      timer.unref?.()
    })
    await Promise.race([closed, fallback])
    assert.equal(seenSignal.aborted, true)
  } finally {
    await closeServer(server)
  }
})

test('persists causal_delta sidecar for offline reuse and reports local_gpu_offline when uncached', async () => {
  const { imgPath } = await makeLocalImage()

  // 未缓存 sidecar 且本地推理引擎未启动时，应返回 local_gpu_offline 提示原因
  const offline = await evaluatePostGeneration({
    imagePath: imgPath,
    prompt: PROMPT,
    causalScorer: async () => null,
  })
  assert.equal(offline.mode, 'unconfigured')
  assert.equal(offline.reason, 'local_gpu_offline')

  // 首次因果差分成功后应落盘 <stem>.attr.json.gz
  const scorer = createCausalScorer({
    getLocalGpuEndpoint: () => 'http://127.0.0.1:18080',
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body)
      return deltaResponse(body.ablated_prompts.length)
    },
    logger: noopLog,
  })
  const first = await evaluatePostGeneration({
    imagePath: imgPath,
    prompt: PROMPT,
    causalScorer: scorer,
  })
  assert.equal(first.mode, 'whitebox_only')
  assert.equal(first.sidecar?.method, 'causal_delta')
  assert.equal(first.sidecar?.tokens.length, 6)

  // 重启后即使没有 causalScorer，也能直接从磁盘 sidecar 秒开热力图
  const cached = await evaluatePostGeneration({
    imagePath: imgPath,
    prompt: PROMPT,
  })
  assert.equal(cached.mode, 'whitebox_only')
  assert.equal(cached.sidecar?.method, 'causal_delta')
  assert.equal(cached.sidecar?.tokens.length, 6)

  // 有 causal_delta sidecar 时，未传 force 不应再次触发 GPU 侧 causalScorer；force: true 时才重算
  let scorerCalls = 0
  const spyScorer = async ({ clauses: list }) => {
    scorerCalls += 1
    return list.map((c) => ({ index: c.index, causalScore: 0.9, map_b64: '' }))
  }
  const reused = await evaluatePostGeneration({
    imagePath: imgPath,
    prompt: PROMPT,
    causalScorer: spyScorer,
  })
  assert.equal(scorerCalls, 0)
  assert.equal(reused.mode, 'whitebox_only')

  await evaluatePostGeneration({
    imagePath: imgPath,
    prompt: PROMPT,
    causalScorer: spyScorer,
    force: true,
  })
  assert.equal(scorerCalls, 1)
})

test('calibrates multi-clause causal_delta scores across all clauses without skipping boilerplate', async () => {
  const { imgPath } = await makeLocalImage()
  const prompt = 'raw nsfw photo, best quality, 1girl, red dress, blue hat, wooden bridge'
  const seenAblated = []
  const scorer = createCausalScorer({
    getLocalGpuEndpoint: () => 'http://127.0.0.1:18080',
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body)
      seenAblated.push(...body.ablated_prompts)
      const rawScores = [0.15, 0.05, 0.3, 0.2, 0.08, 0.02]
      return new Response(
        JSON.stringify({
          ok: true,
          degenerate: false,
          grid: 64,
          results: body.ablated_prompts.map((_, index) => ({
            index,
            causal_score: rawScores[index] ?? 0.02,
            map: [0.1, 0.5, 1.0],
          })),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    },
    logger: noopLog,
  })

  const evaluated = await evaluatePostGeneration({
    imagePath: imgPath,
    prompt,
    causalScorer: scorer,
  })

  assert.equal(seenAblated.length, 6)
  assert.equal(evaluated.clauses[0].visualStatus, 'miss')
  assert.equal(evaluated.clauses[1].visualStatus, 'miss')
  assert.equal(evaluated.clauses[2].visualStatus, 'hit')
  assert.equal(evaluated.clauses[2].causalScore, 0.3)
  assert.equal(evaluated.clauses[3].visualStatus, 'partial')
  assert.equal(evaluated.clauses[4].visualStatus, 'miss')
  assert.equal(evaluated.clauses[5].visualStatus, 'miss')

  // 若全部都是接近 0 的噪声（如 [0.02, 0.02, 0.02, 0.02]），不可强行抬成 hit
  const noiseResult = await evaluatePostGeneration({
    imagePath: imgPath,
    prompt: 'red dress, blue hat, golden necklace, wooden bridge',
    force: true,
    causalScorer: async ({ clauses: list }) =>
      list.map((c) => ({ index: c.index, causalScore: 0.02, map_b64: '' })),
  })
  assert.ok(noiseResult.clauses.every((c) => c.visualStatus === 'miss'))
})

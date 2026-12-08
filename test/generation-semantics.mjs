/**
 * 回归验证：生成链路产品语义修复
 *
 * 覆盖：
 *  1. net-stream.js：retryable === false（如体积超限）不降级 curl
 *  2. local-gpu/loras.js：无校验和自定义 URL LoRA 放宽上限至 2GB，日志不打 repo=undefined
 *  3. remote.js + jobs/progress.js：本机超时预算覆盖所有 variant、失活超时、本机错误文案、热机冷启动/耗时口径、准备耗时拆账
 *  4. local-gpu/bridge.js：同模型热机复用回报 cold_start=false 且 load_seconds=0，不扣减单图耗时
 *  5. routes/library.js：删图同步在 meta.json 写入 deletedAt 墓碑
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import {
  applyRemoteMetrics,
  generateTimeoutError,
  generationBudgetMs,
  traceMetricsOf,
} from '../server/jobs/progress.js'
import { mapSdJobToRemote } from '../server/local-gpu/bridge.js'
import { ensureLocalLora } from '../server/local-gpu/loras.js'
import { httpStream } from '../server/net-stream.js'
import { waitForJob } from '../server/remote.js'
import { createLibraryRoutes } from '../server/routes/library.js'
import { ROUTES, TIMEOUTS } from '../shared/contract.js'

let passed = 0
async function check(name, fn) {
  await fn()
  passed += 1
  console.log(`PASS ${name}`)
}

const originalFetch = globalThis.fetch

async function main() {
  const root = await mkdtemp(join(tmpdir(), 'aigc-semantics-'))
  try {
    await check('net-stream：体积超限（retryable:false）直接失败，不降级 curl', async () => {
      let curlCalled = false
      const ctx = {
        subprocess: {
          async resolveExecutable() {
            curlCalled = true
            return 'curl'
          },
        },
      }
      globalThis.fetch = async () =>
        new Response(Buffer.alloc(2048, 1), {
          status: 200,
          headers: { 'content-length': '2048' },
        })
      const destPath = join(root, 'oversize.bin')
      await assert.rejects(
        () =>
          httpStream(ctx, 'https://example.test/lora.safetensors', {
            destPath,
            maxBytes: 1024,
            timeoutMs: 3000,
          }),
        (err) => err?.code === 'artifact_failed' && err?.retryable === false,
      )
      assert.equal(curlCalled, false, '不可重试错误不应降级 curl')
    })

    await check('loras.js：URL LoRA 透传 2GB 上限且日志不打印 repo=undefined', async () => {
      const logs = []
      let capturedOptions = null
      const loraDir = join(root, 'loras')
      const result = await ensureLocalLora(
        {
          id: 'custom',
          source: 'url',
          downloadUrl: 'https://civitai.com/api/download/models/1417791',
          weight: 'lora.safetensors',
          name: 'Sample SDXL LoRA',
        },
        {
          loraDir,
          log: { info: (msg) => logs.push(msg) },
          download: async (_ctx, _url, opts) => {
            capturedOptions = opts
            const header = Buffer.from(
              JSON.stringify({
                'lora_unet_test.lora_down.weight': {
                  dtype: 'F32',
                  shape: [1],
                  data_offsets: [0, 4],
                },
              }),
            )
            const prefix = Buffer.alloc(8)
            prefix.writeBigUInt64LE(BigInt(header.length))
            const file = Buffer.concat([prefix, header, Buffer.alloc(4)])
            await writeFile(opts.destPath, file)
            return { bytes: file.length, sha256: 'abc' }
          },
        },
      )
      assert.equal(result.downloaded, true)
      assert.equal(capturedOptions.maxBytes, 2 * 1024 * 1024 * 1024)
      assert.ok(
        logs.some((line) => line.includes('source=url') && !line.includes('repo=undefined')),
        logs.join('\n'),
      )
    })

    await check(
      'progress.js：local-gpu 所有 variant 享 60 分钟总预算，文案区分本机与云端',
      async () => {
        const prodQueue = {
          options: { generateTimeoutMs: TIMEOUTS.remoteJobMs },
          generationBudgetMs: (job) => generationBudgetMs(prodQueue, job),
        }
        const testQueue = {
          options: { generateTimeoutMs: 1000 },
          generationBudgetMs: (job) => generationBudgetMs(testQueue, job),
        }

        const chromaJob = { provider: 'local-gpu', variantId: 'local-q8' }
        const cloudJob = { provider: 'vast', variantId: 'full' }
        assert.equal(generationBudgetMs(prodQueue, chromaJob), 60 * 60 * 1000)
        assert.equal(generationBudgetMs(prodQueue, cloudJob), TIMEOUTS.remoteJobMs)
        assert.equal(generationBudgetMs(testQueue, chromaJob), 1000, '测试显式小超时仍应生效')

        const stallErr = generateTimeoutError(prodQueue, chromaJob, {
          stalled: true,
          stallTimeoutMs: 360_000,
        })
        assert.match(stallErr.message, /本机 GPU/)
        assert.doesNotMatch(stallErr.message, /远端/)
        const cloudErr = generateTimeoutError(prodQueue, cloudJob)
        assert.match(cloudErr.message, /远端/)
      },
    )

    await check(
      'remote.js：waitForJob 在步数停滞超过 stallTimeoutMs 时抛出 stalled 超时',
      async () => {
        globalThis.fetch = async () =>
          new Response(
            JSON.stringify({
              status: 'running',
              phase: 'running',
              progress: { step: 2, steps: 10 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        await assert.rejects(
          () =>
            waitForJob('http://127.0.0.1:9999', 'tok', 'j_stall', {
              timeoutMs: 5000,
              stallTimeoutMs: 60,
              pollMs: 15,
            }),
          (err) => err?.code === 'generate_timeout' && err?.stalled === true,
        )
      },
    )

    await check(
      'bridge.js + progress.js：热机复用不误标 coldStart、不扣单图耗时，多图 loadSeconds 累加，下载拆入 downloadMs',
      async () => {
        const sdJob = {
          status: 'completed',
          started: 1000,
          completed: 51_000,
          progress: { stage: 'encoding', stage_elapsed_ms: 0 },
          result: { images: [{ b64_json: 'AA==', seed: 42 }] },
        }
        const cold = mapSdJobToRemote(sdJob, {
          id: 'j_1',
          steps: 6,
          width: 1360,
          height: 768,
          modelId: 'm.gguf',
          loadSeconds: 10,
          coldStart: true,
        })
        assert.equal(cold.cold_start, true)
        assert.equal(cold.load_seconds, 10)
        assert.equal(cold.results[0].seconds, 40)

        const warm = mapSdJobToRemote(sdJob, {
          id: 'j_2',
          steps: 6,
          width: 1360,
          height: 768,
          modelId: 'm.gguf',
          loadSeconds: 20,
          coldStart: false,
        })
        assert.equal(warm.cold_start, false)
        assert.equal(warm.load_seconds, 0)
        assert.equal(
          warm.results[0].seconds,
          50,
          '热机复用不应把 params=disk 的 20s 张量读取从单图耗时里扣掉',
        )

        const job = {
          createdAt: '2026-12-07T20:00:00.000Z',
          preparedAt: '2026-12-07T20:05:00.000Z',
          prepareMs: 300_000,
          startedAt: '2026-12-07T20:05:10.000Z',
        }
        applyRemoteMetrics(job, { load_seconds: 8, cold_start: true })
        applyRemoteMetrics(job, { load_seconds: 0, cold_start: false })
        assert.equal(job.loadSeconds, 8, '第 2 张图的 0 不应覆盖第 1 张图的冷加载耗时')
        assert.equal(job.coldStart, true)

        const metrics = traceMetricsOf(job, [{ seconds: 40 }, { seconds: 50 }], {
          startedAt: Date.parse(job.startedAt),
        })
        assert.equal(
          metrics.queueWaitMs,
          10_000,
          '排队耗时应从 preparedAt 起算，不含 5 分钟模型下载',
        )
        assert.equal(metrics.downloadMs, 300_000, '本机模型准备耗时应归入 downloadMs')
        assert.equal(metrics.coldStart, true)
      },
    )

    await check('routes/library.js：删图时同步在同目录 meta.json 打上 deletedAt 墓碑', async () => {
      const wsRoot = join(root, 'ws')
      const outDir = join(wsRoot, 'outputs', '20261208-050000-j_del1')
      await mkdir(outDir, { recursive: true })
      await writeFile(join(outDir, '01.png'), Buffer.from('png1'))
      await writeFile(join(outDir, '02.png'), Buffer.from('png2'))
      await writeFile(
        join(outDir, 'meta.json'),
        JSON.stringify(
          {
            jobId: 'j_del1',
            images: [
              { file: '01.png', seed: 1 },
              { file: '02.png', seed: 2 },
            ],
          },
          null,
          2,
        ),
      )

      const ctx = {
        get: (key) => (key === 'workingDirectory' ? { defaultDirectory: wsRoot } : null),
      }
      const routes = createLibraryRoutes({ ctx, log: { debug() {}, warn() {}, info() {} } })
      const delRoute = routes.find((r) => r.path === ROUTES.libraryDelete.path)
      assert.ok(delRoute)

      const body = JSON.stringify({ paths: ['outputs/20261208-050000-j_del1/01.png'] })
      const req = Object.assign(Readable.from([Buffer.from(body)]), {
        headers: { 'content-type': 'application/json' },
      })
      let statusCode = 0
      let payload = ''
      const res = {
        writeHead(code) {
          statusCode = code
        },
        end(chunk) {
          payload = String(chunk || '')
        },
      }
      await delRoute.handler(req, res)
      assert.equal(statusCode, 200, payload)
      const meta = JSON.parse(await readFile(join(outDir, 'meta.json'), 'utf8'))
      assert.ok(
        typeof meta.images[0].deletedAt === 'string' && meta.images[0].deletedAt.length > 0,
        '01.png 应带 deletedAt 墓碑',
      )
      assert.equal(meta.images[1].deletedAt, undefined, '未删除的 02.png 不应带 deletedAt')
    })

    console.log(`\n全部通过：${passed}/6 项`)
  } finally {
    globalThis.fetch = originalFetch
    await rm(root, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})

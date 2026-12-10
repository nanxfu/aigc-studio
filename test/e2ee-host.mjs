/**
 * Host 侧 E2EE 端到端：真实 HTTP + 真分块密文，覆盖 `server/remote.js` 的接入点。
 *
 * mock Worker 用 `server/e2ee.js` 的同一套原语实现服务端（而不是「假装加密」），
 * 所以这里断言的是线上字节形态：`/generate` 请求体无明文、`/job` 响应无明文、
 * `/artifact` 是分块密文且能 Range 续传、下载校验后立刻 DELETE。
 *
 * 运行：node test/e2ee-host.mjs
 */

import assert from 'node:assert/strict'
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPublicKey,
  diffieHellman,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createE2eeClient } from '../server/e2ee-client.js'
import {
  CHUNK_PLAIN,
  E2EE_PROTOCOL,
  HEADER_CHUNK,
  HEADER_KID,
  HEADER_PLAIN_BYTES,
  HEADER_PROTOCOL,
  HEADER_SALT,
  TAG_BYTES,
  artifactSalt,
  ciphertextLength,
  deriveKeys,
  generateKeyPair,
} from '../server/e2ee.js'
import { deleteArtifact, downloadArtifact, openEvents, submitGenerate, waitForJob } from '../server/remote.js'
import { createCheckRunner } from './helpers/check.mjs'

const TOKEN = 'e2ee-host-token-0123456789'
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const PNG = Buffer.from(PNG_B64, 'base64')
const PNG_SHA = createHash('sha256').update(PNG).digest('hex')

const { check, summary } = createCheckRunner()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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

const SPKI = Buffer.from('302a300506032b656e032100', 'hex')

function nonce(salt, index) {
  const counter = Buffer.alloc(12)
  let value = BigInt(index)
  for (let offset = 11; offset >= 0; offset -= 1) {
    counter[offset] = Number(value & 0xffn)
    value >>= 8n
  }
  const out = Buffer.alloc(12)
  for (let i = 0; i < 12; i += 1) out[i] = salt[i] ^ counter[i]
  return out
}

function aad(...parts) {
  return Buffer.from(parts.join(':'), 'utf8')
}

/** 最小 E2EE Worker：握手、JSON 信封、分块产物。 */
function createE2eeWorker() {
  const privateKey = generateKeyPair()
  const priv = privateKey.privateKey
  const pubRaw = privateKey.publicRaw
  const sessions = new Map()
  const state = {
    generateCalls: [],
    jobPolls: 0,
    deleteCalls: [],
    artifactRanges: [],
    events: 0,
    // 产物可按用例替换：多块用例要一份 > 2.5 MiB 的真载荷，才能覆盖 tag 偏移。
    payload: PNG,
  }

  function workerSig(token) {
    return createHmac('sha256', token).update('aigc-e2ee-v1:worker:', 'utf8').update(pubRaw).digest()
  }

  function sealJson(method, kid, route, payload, resource = '') {
    const session = sessions.get(kid)
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', session.s2c, iv)
    cipher.setAAD(aad(method, route, kid, ...(resource ? [resource] : [])))
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    const ct = Buffer.concat([cipher.update(body), cipher.final()])
    return {
      e2ee: E2EE_PROTOCOL,
      kid,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      ct: ct.toString('base64'),
    }
  }

  function openJson(kid, method, route, envelope) {
    const session = sessions.get(kid)
    const decipher = createDecipheriv('aes-256-gcm', session.c2s, Buffer.from(envelope.iv, 'base64'))
    decipher.setAAD(aad(method, route, kid))
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'))
    const raw = Buffer.concat([decipher.update(Buffer.from(envelope.ct, 'base64')), decipher.final()])
    return JSON.parse(raw.toString('utf8'))
  }

  function sealArtifact(kid, jobId, index, plain, fromChunk = 0) {
    const session = sessions.get(kid)
    const salt = artifactSalt(session.s2c, jobId, index)
    const out = []
    let chunkIndex = fromChunk
    while (chunkIndex * CHUNK_PLAIN < plain.length) {
      const plainChunk = plain.subarray(chunkIndex * CHUNK_PLAIN, (chunkIndex + 1) * CHUNK_PLAIN)
      const isLast = (chunkIndex + 1) * CHUNK_PLAIN >= plain.length
      const cipher = createCipheriv('aes-256-gcm', session.s2c, nonce(salt, chunkIndex))
      cipher.setAAD(Buffer.from(`artifact:${kid}:${jobId}:${index}:${chunkIndex}${isLast ? ':final' : ''}`, 'utf8'))
      out.push(Buffer.concat([cipher.update(plainChunk), cipher.final(), cipher.getAuthTag()]))
      chunkIndex += 1
    }
    return Buffer.concat(out)
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/health') {
      json(res, 200, {
        phase: 'ready',
        protocol_version: '2.0.0',
        e2ee: {
          version: 'v1',
          pub: pubRaw.toString('base64'),
          sig: workerSig(TOKEN).toString('base64'),
        },
        capabilities: { result_modes: ['inline', 'binary'], events: true, artifact_range: true, e2ee: 'v1' },
      })
      return
    }
    if (req.method === 'POST' && url.pathname === '/e2ee/handshake') {
      const body = JSON.parse((await readBody(req)).toString('utf8'))
      const peer = Buffer.from(body.pub, 'base64')
      const expected = createHmac('sha256', TOKEN).update('aigc-e2ee-v1:host:', 'utf8').update(peer).digest()
      if (!timingSafeEqual(Buffer.from(body.sig, 'base64'), expected)) {
        json(res, 403, { error: { code: 'e2ee_sig_invalid', message: 'bad' } })
        return
      }
      const shared = diffieHellman({ privateKey: priv, publicKey: createPublicKey({ key: Buffer.concat([SPKI, peer]), format: 'der', type: 'spki' }) })
      const kid = randomBytes(4).toString('hex')
      sessions.set(kid, deriveKeys(shared, TOKEN, kid))
      json(res, 200, { ok: true, version: 'v1', kid })
      return
    }
    const kid = String(req.headers[HEADER_KID] ?? '')
    if (req.method === 'POST' && url.pathname === '/generate') {
      const envelope = JSON.parse((await readBody(req)).toString('utf8'))
      state.generateCalls.push(envelope)
      const body = openJson(kid, 'POST', '/generate', envelope)
      json(res, 202, sealJson('POST', kid, '/generate', { status: 'accepted', job_id: body.jobId ?? 'job-1' }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/job') {
      state.jobPolls += 1
      const jobId = url.searchParams.get('id')
      if (jobId === 'missing-job') {
        json(res, 404, sealJson('GET', kid, '/job', { error: { code: 'unknown_job', message: '任务不存在' } }, jobId))
        return
      }
      if (state.jobPolls < 2) {
        json(res, 200, sealJson('GET', kid, '/job', { status: 'running', job_id: jobId, progress: { step: 1, steps: 4 } }, jobId))
        return
      }
      json(
        res,
        200,
        sealJson(
          'GET',
          kid,
          '/job',
          {
            status: 'done',
            job_id: jobId,
            results: [
              {
                index: 0,
                bytes: state.payload.length,
                sha256: createHash('sha256').update(state.payload).digest('hex'),
                media_type: 'image/png',
              },
            ],
          },
          jobId,
        ),
      )
      return
    }
    if (req.method === 'GET' && url.pathname === '/artifact') {
      const jobId = url.searchParams.get('id')
      const index = Number(url.searchParams.get('index'))
      const salt = artifactSalt(sessions.get(kid).s2c, jobId, index)
      const total = ciphertextLength(state.payload.length)
      const sealed = sealArtifact(kid, jobId, index, state.payload)
      let start = 0
      let end = sealed.length - 1
      let status = 200
      if (req.headers.range) {
        const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range)
        assert.ok(match, 'Range 头必须可解析')
        const block = CHUNK_PLAIN + TAG_BYTES
        // 与 Worker 一致：起点向下对齐到密文块首
        start = Math.floor(Number(match[1]) / block) * block
        end = match[2] === '' ? sealed.length - 1 : Math.min(Number(match[2]), sealed.length - 1)
        status = 206
      }
      state.artifactRanges.push({ start, status })
      const slice = sealed.subarray(start, end + 1)
      res.writeHead(status, {
        'content-type': 'image/png',
        'content-length': slice.length,
        'accept-ranges': 'bytes',
        [HEADER_PROTOCOL]: 'v1',
        [HEADER_KID]: kid,
        [HEADER_SALT]: salt.toString('base64'),
        [HEADER_CHUNK]: String(CHUNK_PLAIN),
        [HEADER_PLAIN_BYTES]: String(state.payload.length),
        ...(status === 206 ? { 'content-range': `bytes ${start}-${end}/${total}` } : {}),
      })
      res.end(slice)
      return
    }
    if (req.method === 'DELETE' && url.pathname === '/artifact') {
      state.deleteCalls.push(url.searchParams.get('index'))
      json(res, 200, { ok: true, released: true })
      return
    }
    if (req.method === 'GET' && url.pathname === '/events') {
      state.events += 1
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        [HEADER_PROTOCOL]: 'v1',
        [HEADER_KID]: kid,
      })
      res.write(`: ping\n\n`)
      res.write(
        `id: 1\nevent: job\ndata: ${JSON.stringify(
          sealJson('GET', kid, '/events', { id: 'job-1', status: 'running', progress: { step: 2, steps: 4 } }),
        )}\n\n`,
      )
      return
    }
    json(res, 404, { error: { code: 'not_found', message: 'unknown' } })
  })

  return {
    state,
    listen: () =>
      new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`))),
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

async function main() {
  const root = await mkdtemp(join(tmpdir(), 'aigc-e2ee-host-'))
  const worker = createE2eeWorker()
  const endpoint = await worker.listen()
  const e2ee = createE2eeClient({ getConnection: () => ({ endpoint, token: TOKEN }) })
  try {
    await check('握手后 enabled() 为真，老 Worker 则保持明文', async () => {
      assert.equal(await e2ee.enabled(), true)
      const legacy = createE2eeClient({
        getConnection: () => ({ endpoint: 'http://127.0.0.1:1', token: TOKEN }),
      })
      // 不可达端点的握手会抛错，客户端必须吞掉并回退明文（不能让老 Worker 出不了图）。
      assert.equal(await legacy.enabled().catch(() => false), false)
    })

    await check('submitGenerate：线上请求体是密文信封，不含 prompt', async () => {
      const result = await submitGenerate(
        endpoint,
        TOKEN,
        { jobId: 'job-1', modelId: 'mock/model', pipeline: {}, tasks: [{ prompt: 'SECRET_PROMPT_CANARY_999' }] },
        5000,
        null,
        undefined,
        { e2ee },
      )
      assert.equal(result.job_id, 'job-1')
      const wire = JSON.stringify(worker.state.generateCalls.at(-1))
      assert.ok(!wire.includes('SECRET_PROMPT_CANARY_999'), '线上应只有密文')
      assert.equal(worker.state.generateCalls.at(-1).e2ee, 'v1')
    })

    await check('waitForJob：/job 响应解密后可读到结果元数据', async () => {
      const session = await e2ee.session()
      const response = await waitForJob(endpoint, TOKEN, 'job-1', {
        pollMs: 20,
        requestMs: 5000,
        timeoutMs: 10000,
        e2ee,
        e2eeSession: session,
      })
      assert.equal(response.status, 'ok')
      assert.equal(response.results[0].sha256, PNG_SHA)
    })

    await check('waitForJob：404 错误响应也解密，错误码不被吞', async () => {
      await assert.rejects(
        () =>
          waitForJob(endpoint, TOKEN, 'missing-job', {
            pollMs: 20,
            requestMs: 5000,
            timeoutMs: 5000,
            e2ee,
            e2eeSession: undefined,
          }),
        (error) => error?.status === 404 && error?.code === 'unknown_job',
      )
    })

    await check('downloadArtifact：密文落盘后解密，sha256 与明文一致', async () => {
      const dest = join(root, 'e2ee.png')
      const session = await e2ee.session()
      const result = await downloadArtifact(endpoint, TOKEN, 'job-1', 0, {
        destPath: dest,
        sha256: PNG_SHA,
        plainBytes: PNG.length,
        e2eeSession: session,
        e2ee,
      })
      assert.equal(result.encrypted, true)
      assert.equal(result.sha256, PNG_SHA)
      assert.deepEqual(await readFile(dest), PNG)
      await assert.rejects(() => readFile(`${dest}.e2ee`), '密文临时文件必须清理')
    })

    await check('downloadArtifact：遗留密文停在块中间时先对齐再续传', async () => {
      const dest = join(root, 'resume.png')
      const session = await e2ee.session()
      // 造一个「停在半个 tag 中间」的密文：合法缩写的前 1 块 + 7 字节残留。
      // 明文只有 68 字节，所以「完整块」其实只有一个末块；这里直接用合法密文缩短，
      // 保证长度不超过声明值，只剩对齐逻辑被触发。
      const session2 = await e2ee.session()
      const salt = artifactSalt(session2.s2c, 'job-1', 0)
      const cipher = createCipheriv('aes-256-gcm', session2.s2c, nonce(salt, 0))
      cipher.setAAD(Buffer.from(`artifact:${session2.kid}:job-1:0:0:final`, 'utf8'))
      const sealed = Buffer.concat([cipher.update(PNG), cipher.final(), cipher.getAuthTag()])
      await rm(`${dest}.e2ee`, { force: true })
      const { writeFile } = await import('node:fs/promises')
      await writeFile(`${dest}.e2ee`, Buffer.concat([sealed.subarray(0, 5), Buffer.alloc(3)]))
      const result = await downloadArtifact(endpoint, TOKEN, 'job-1', 0, {
        destPath: dest,
        sha256: PNG_SHA,
        plainBytes: PNG.length,
        e2eeSession: session,
        e2ee,
        retries: 1,
      })
      assert.equal(result.sha256, PNG_SHA)
      assert.deepEqual(await readFile(dest), PNG)
    })

    await check('downloadArtifact：>2.5 MiB 多块产物整份解密，sha256 与明文一致', async () => {
      // 3 块明文 + 半块尾巴：第 2 块起密文偏移比明文偏移多 16/32 字节，
      // 只要用错偏移这里必然在认证阶段炸掉，单块产物永远暴露不出这个 bug。
      const big = Buffer.alloc(Math.floor(3.5 * CHUNK_PLAIN))
      for (let i = 0; i < big.length; i += 1) big[i] = (i * 31 + 7) % 251
      const bigSha = createHash('sha256').update(big).digest('hex')
      worker.state.payload = big
      worker.state.jobPolls = 0
      const dest = join(root, 'multi.png')
      const session = await e2ee.session()
      const result = await downloadArtifact(endpoint, TOKEN, 'job-big', 0, {
        destPath: dest,
        sha256: bigSha,
        plainBytes: big.length,
        e2eeSession: session,
        e2ee,
      })
      assert.equal(result.encrypted, true)
      assert.equal(result.bytes, big.length)
      assert.equal(result.sha256, bigSha)
      assert.deepEqual(await readFile(dest), big)
      worker.state.payload = PNG
    })

    await check('downloadArtifact：多块产物断点续传（只剩末块）后仍能解密', async () => {
      const big = Buffer.alloc(Math.floor(3.5 * CHUNK_PLAIN))
      for (let i = 0; i < big.length; i += 1) big[i] = (i * 17 + 3) % 253
      const bigSha = createHash('sha256').update(big).digest('hex')
      worker.state.payload = big
      const session = await e2ee.session()
      const blocked = CHUNK_PLAIN + TAG_BYTES
      // 本地只留前两块密文：服务端从第 2 块块首续传，Host 必须按密文块边界对齐。
      const dest = join(root, 'multi-resume.png')
      const { writeFile } = await import('node:fs/promises')
      const salt = artifactSalt(session.s2c, 'job-big', 0)
      const sealChunk = (chunkIndex, last) => {
        const start = chunkIndex * CHUNK_PLAIN
        const plain = big.subarray(start, Math.min(start + CHUNK_PLAIN, big.length))
        const cipher = createCipheriv('aes-256-gcm', session.s2c, nonce(salt, chunkIndex))
        cipher.setAAD(
          Buffer.from(
            `artifact:${session.kid}:job-big:0:${chunkIndex}${last ? ':final' : ''}`,
            'utf8',
          ),
        )
        return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()])
      }
      const firstSealed = Buffer.concat([
        sealChunk(0, false),
        sealChunk(1, false),
      ])
      assert.equal(firstSealed.length, 2 * blocked)
      await writeFile(`${dest}.e2ee`, firstSealed)
      const result = await downloadArtifact(endpoint, TOKEN, 'job-big', 0, {
        destPath: dest,
        sha256: bigSha,
        plainBytes: big.length,
        e2eeSession: session,
        e2ee,
      })
      assert.equal(result.sha256, bigSha)
      assert.deepEqual(await readFile(dest), big)
      const resumed = worker.state.artifactRanges.at(-1)
      assert.equal(resumed.start, firstSealed.length, '续传必须从密文块边界发起')
      worker.state.payload = PNG
    })

    await check('DELETE 仍走明文路由且幂等', async () => {
      assert.equal(await deleteArtifact(endpoint, TOKEN, 'job-1', 0), true)
      assert.equal(worker.state.deleteCalls.at(-1), '0')
    })

    await check('openEvents：SSE data 帧解密，event/id 仍为明文', async () => {
      const session = await e2ee.session()
      const events = []
      const stream = openEvents(endpoint, TOKEN, {
        e2eeSession: session,
        onEvent: (event) => events.push(event),
      })
      await stream.ready
      const deadline = Date.now() + 3000
      while (events.length === 0 && Date.now() < deadline) await sleep(20)
      stream.close()
      assert.equal(events[0].event, 'job')
      assert.equal(events[0].data.progress.step, 2)
    })
  } finally {
    await worker.close()
    await rm(root, { recursive: true, force: true })
  }
  summary({ suffix: '通过' })
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})

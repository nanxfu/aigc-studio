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
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createE2eeClient } from '../server/e2ee-client.js'
import {
  CHUNK_PLAIN,
  E2EE_PROTOCOL,
  E2eeSession,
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
import { createCausalScorer } from '../server/prompt-engine/causal-scorer.js'
import { JobQueue } from '../server/jobs.js'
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
    attributionCalls: [],
    events: 0,
    handshakes: 0,
    tamperHealthSig: false,
    injectPlaintextSse: false,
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
      const sig = workerSig(TOKEN)
      if (state.tamperHealthSig) sig[0] ^= 0xff
      json(res, 200, {
        phase: 'ready',
        protocol_version: '2.0.0',
        e2ee: {
          version: 'v1',
          pub: pubRaw.toString('base64'),
          sig: sig.toString('base64'),
        },
        capabilities: { result_modes: ['inline', 'binary'], events: true, artifact_range: true, e2ee: 'v1' },
      })
      return
    }
    if (req.method === 'POST' && url.pathname === '/e2ee/handshake') {
      state.handshakes += 1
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
      if (!sessions.has(kid)) {
        json(res, 409, { error: { code: 'e2ee_rehandshake', message: '会话不存在或已过期' } })
        return
      }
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
    if (req.method === 'POST' && url.pathname === '/attribution_delta') {
      const raw = JSON.parse((await readBody(req)).toString('utf8'))
      state.attributionCalls.push(raw)
      if (!sessions.has(kid)) {
        json(res, 409, { error: { code: 'e2ee_rehandshake', message: '会话不存在或已过期' } })
        return
      }
      const body = openJson(kid, 'POST', '/attribution_delta', raw)
      json(
        res,
        200,
        sealJson('POST', kid, '/attribution_delta', {
          ok: true,
          degenerate: false,
          results: body.ablatedPrompts.map((_, index) => ({ index, causal_score: 0.7 })),
        }),
      )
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
      if (state.injectPlaintextSse) {
        res.write(`id: 0\nevent: job\ndata: ${JSON.stringify({ id: 'job-1', status: 'done' })}\n\n`)
      }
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
    sessions,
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

    await check('openEvents：SSE data 帧解密且丢弃伪造明文帧，event/id 仍为明文', async () => {
      const session = await e2ee.session()
      worker.state.injectPlaintextSse = true
      const events = []
      const stream = openEvents(endpoint, TOKEN, {
        e2eeSession: session,
        onEvent: (event) => events.push(event),
      })
      await stream.ready
      const deadline = Date.now() + 3000
      while (events.length === 0 && Date.now() < deadline) await sleep(20)
      stream.close()
      worker.state.injectPlaintextSse = false
      assert.equal(events.length, 1)
      assert.equal(events[0].event, 'job')
      assert.equal(events[0].data.progress.step, 2)
    })

    await check('抗降级：中间人篡改 /health.e2ee.sig 时直接失败，绝不退回明文（含冷却期内二次调用）', async () => {
      const mitmClient = createE2eeClient({ getConnection: () => ({ endpoint, token: TOKEN }) })
      const callsBefore = worker.state.generateCalls.length
      worker.state.tamperHealthSig = true
      try {
        for (let i = 0; i < 2; i += 1) {
          await assert.rejects(
            () =>
              submitGenerate(
                endpoint,
                TOKEN,
                { jobId: `job-mitm-${i}`, modelId: 'mock/model', pipeline: {}, tasks: [{ prompt: 'DO_NOT_LEAK_MITM' }] },
                5000,
                null,
                undefined,
                { e2ee: mitmClient },
              ),
            (error) => error?.code === 'e2ee_sig_invalid',
          )
        }
        assert.equal(worker.state.generateCalls.length, callsBefore, '验签失败后绝不能发出明文 /generate')
      } finally {
        worker.state.tamperHealthSig = false
      }
    })

    await check('downloadArtifact：409 e2ee_rehandshake 后清理残片、重握手并成功下载解密', async () => {
      const freshClient = createE2eeClient({ getConnection: () => ({ endpoint, token: TOKEN }) })
      const staleSession = await freshClient.session()
      assert.ok(staleSession)
      worker.sessions.delete(staleSession.kid)
      const dest = join(root, 'rehandshake.png')
      await writeFile(`${dest}.e2ee`, Buffer.from('stale-cipher-prefix'))
      const result = await downloadArtifact(endpoint, TOKEN, 'job-1', 0, {
        destPath: dest,
        sha256: PNG_SHA,
        plainBytes: PNG.length,
        e2eeSession: staleSession,
        e2ee: freshClient,
        retries: 0,
      })
      assert.equal(result.encrypted, true)
      assert.equal(result.sha256, PNG_SHA)
      assert.deepEqual(await readFile(dest), PNG)
      await assert.rejects(() => readFile(`${dest}.e2ee`), '重握手完成后密文临时文件必须清理')
    })

    await check('多通道并发缓存隔离：local-gpu（无 E2EE）与 remote-gpu 交替解析不踩踏会话', async () => {
      const localMock = createServer((req, res) => {
        if (req.method === 'GET' && req.url === '/health') {
          json(res, 200, { phase: 'ready', protocol_version: '2.0.0', capabilities: { result_modes: ['inline'] } })
          return
        }
        json(res, 404, { error: { code: 'not_found', message: 'unknown' } })
      })
      const localEndpoint = await new Promise((resolve) =>
        localMock.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${localMock.address().port}`)),
      )
      try {
        let activeConn = { endpoint, token: TOKEN }
        const sharedClient = createE2eeClient({ getConnection: () => activeConn })
        const handshakesBefore = worker.state.handshakes
        const remoteSession1 = await sharedClient.session()
        assert.ok(remoteSession1)
        assert.equal(worker.state.handshakes, handshakesBefore + 1)

        activeConn = { endpoint: localEndpoint, token: 'local-token' }
        const localSession = await sharedClient.session()
        assert.equal(localSession, null)

        activeConn = { endpoint, token: TOKEN }
        const remoteSession2 = await sharedClient.session()
        assert.equal(remoteSession2?.kid, remoteSession1.kid)
        assert.equal(worker.state.handshakes, handshakesBefore + 1, '不能因另一条通道无 E2EE 而反复重新握手')

        // 定向覆盖 connOverride：外部上下文（如 cancel()）可指定连接且不污染当前连接
        assert.equal(await sharedClient.session({ endpoint: localEndpoint, token: 'local-token' }), null)
        assert.equal(sharedClient.headers().hasOwnProperty(HEADER_KID), true)
      } finally {
        await new Promise((resolve) => localMock.close(resolve))
      }
    })

    await check('E2eeSession.handshake：fetch 失败时通过 ctx 走 curl 代理兜底完成握手', async () => {
      const origFetch = globalThis.fetch
      const curlCalls = []
      const fakeCtx = {
        subprocess: {
          resolveExecutable: async () => 'curl',
          spawn: ({ argv, stdio }) => {
            curlCalls.push(argv)
            const target = argv.at(-1)
            const isHandshake = String(target).includes('/e2ee/handshake')
            let doneResolve
            const done = new Promise((resolve) => {
              doneResolve = resolve
            })
            let bodyText = ''
            const stdoutBuf = []
            const stdin = stdio?.stdin === 'pipe'
              ? {
                  on() {},
                  end(chunk) {
                    bodyText = chunk ? String(chunk) : ''
                  },
                }
              : null
            queueMicrotask(async () => {
              const res = await origFetch(target, {
                method: isHandshake ? 'POST' : 'GET',
                headers: {
                  authorization: `Bearer ${TOKEN}`,
                  ...(isHandshake ? { 'content-type': 'application/json' } : {}),
                },
                ...(isHandshake ? { body: bodyText } : {}),
              })
              const text = await res.text()
              stdoutBuf.push(`${text}\n__IMAGEN_HTTP_STATUS__:${res.status}`)
              doneResolve({ exitCode: 0 })
            })
            return {
              stdin,
              done,
              collected: {
                stdout: { readFrom: () => ({ text: stdoutBuf.join('') }) },
                stderr: { readFrom: () => ({ text: '' }) },
              },
            }
          },
        },
      }
      globalThis.fetch = async () => {
        throw new TypeError('simulated proxy fetch failure')
      }
      try {
        const session = await E2eeSession.handshake({ endpoint, token: TOKEN, ctx: fakeCtx })
        assert.ok(session?.kid)
        assert.equal(curlCalls.length, 2, 'GET /health 与 POST /e2ee/handshake 均应走 curl 兜底')
      } finally {
        globalThis.fetch = origFetch
      }
    })

    await check('causal-scorer：验签失败跳过归因不泄漏明文；遇到 409 自动重握手恢复', async () => {
      const attrImg = join(root, '01.png')
      await writeFile(attrImg, PNG)
      await writeFile(
        join(root, 'meta.json'),
        JSON.stringify({
          version: 1,
          jobId: 'job-attr',
          provider: 'worker',
          params: { prompt: 'SECRET_PROMPT, second clause', negativePrompt: '', cfg: 4.5 },
          images: [{ file: '01.png', prompt: 'SECRET_PROMPT, second clause' }],
        }),
        'utf8',
      )
      const scorerClient = createE2eeClient({ getConnection: () => ({ endpoint, token: TOKEN }) })
      const scorer = createCausalScorer({
        getWorkerConnection: () => ({ endpoint, token: TOKEN }),
        getE2ee: () => scorerClient,
        logger: { info() {}, warn() {}, debug() {}, error() {} },
      })
      const clauses = [{ index: 0, text: 'SECRET_PROMPT' }]
      const allClauses = [{ index: 0, text: 'SECRET_PROMPT' }, { index: 1, text: 'second clause' }]

      const attrBefore = worker.state.attributionCalls.length
      worker.state.tamperHealthSig = true
      try {
        const blocked = await scorer({ imagePath: attrImg, clauses, allClauses })
        assert.equal(blocked, null)
        assert.equal(worker.state.attributionCalls.length, attrBefore, '验签失败不得发出明文 /attribution_delta')
      } finally {
        worker.state.tamperHealthSig = false
      }

      scorerClient.invalidate()
      const established = await scorerClient.session()
      worker.sessions.delete(established.kid)
      const recovered = await scorer({ imagePath: attrImg, clauses, allClauses })
      assert.equal(recovered?.length, 1)
      assert.equal(recovered[0].causalScore, 0.7)
      const lastWire = JSON.stringify(worker.state.attributionCalls.at(-1))
      assert.ok(!lastWire.includes('second clause'), '归因请求体应为密文')
    })

    await check('JobQueue.cancel：远端开启 E2EE 时取消本机 local-gpu 任务不发错密文', async () => {
      const localCancelPayloads = []
      let localJobStatus = 'running'
      let localJobPolls = 0
      const localMock = createServer(async (req, res) => {
        if (req.method === 'GET' && req.url === '/health') {
          json(res, 200, { phase: 'ready', protocol_version: '2.0.0', capabilities: { result_modes: ['inline'], cancel: true } })
          return
        }
        if (req.method === 'POST' && req.url === '/generate') {
          json(res, 202, { status: 'ok', job_id: 'local-1', model_id: 'mock' })
          return
        }
        if (req.method === 'GET' && req.url.startsWith('/job')) {
          localJobPolls += 1
          json(res, 200, { status: localJobStatus, job_id: 'local-1', progress: { step: 1, steps: 4 } })
          return
        }
        if (req.method === 'POST' && req.url === '/cancel') {
          const body = JSON.parse((await readBody(req)).toString('utf8'))
          localCancelPayloads.push(body)
          localJobStatus = 'cancelled'
          json(res, 200, { ok: true, cancelled: true })
          return
        }
        json(res, 404, { error: { code: 'not_found', message: 'unknown' } })
      })
      const localEndpoint = await new Promise((resolve) =>
        localMock.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${localMock.address().port}`)),
      )
      const remoteSession = {
        isReady: true,
        snapshot: () => ({ state: 'ready', provider: 'private-worker', device: 'L4' }),
        capabilities: () => ({ result_modes: ['binary'], events: false, e2ee: 'v1' }),
        connection: () => ({ endpoint, token: TOKEN }),
      }
      const localSession = {
        isReady: true,
        snapshot: () => ({ state: 'ready', provider: 'local-gpu', device: 'RTX' }),
        capabilities: () => ({ result_modes: ['inline'], cancel: true }),
        connection: () => ({ endpoint: localEndpoint, token: 'local-tok' }),
      }
      const queue = new JobQueue({
        ctx: { dir: root },
        session: remoteSession,
        defaultPreset: 'z-image-turbo',
        options: {
          persistence: false,
          pollMs: 15,
          getSessionForLane: (lane) => (lane === 'local-gpu' ? localSession : remoteSession),
        },
      })
      try {
        // 先让 primarySession（remote）建立 E2EE 会话
        assert.ok(await queue.e2ee.session())
        const submitted = queue.submit({
          provider: 'local-gpu',
          presetId: 'z-image-turbo',
          prompt: 'local test',
          width: 512,
          height: 512,
          steps: 4,
          count: 1,
        })
        assert.equal(submitted.ok, true)
        const deadline = Date.now() + 3000
        while (localJobPolls === 0 && Date.now() < deadline) await sleep(10)
        assert.ok(localJobPolls > 0, 'local-gpu 任务应已进入 /job 轮询')
        queue.cancel(submitted.job.id)
        const done = await queue.waitFor(submitted.job.id, 5)
        assert.equal(done.status, 'cancelled')
        assert.equal(localCancelPayloads.length, 1)
        assert.equal(
          localCancelPayloads[0]?.id,
          'local-1',
          `local-gpu /cancel 必须收到明文 { id }，实际收到：${JSON.stringify(localCancelPayloads[0])}`,
        )
      } finally {
        queue.dispose()
        localMock.closeAllConnections?.()
        await new Promise((resolve) => localMock.close(resolve))
      }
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

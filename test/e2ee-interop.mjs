/**
 * E2EE v1 跨端互通：Node（Host）↔ Python（Worker）同一份线缆契约。
 *
 * 不启动 HTTP：两侧密码学对象直接对话，失败能定位到具体字段。HTTP 集成
 * （真实 socket 上的 426 / 409 / Range 206）在 test/remote-v2.mjs。
 *
 * 覆盖：双向 JSON 信封（AAD 绑路由与资源，跨路由重放必须失败）、3.5 MiB 多块
 * 产物加解密与从第 2 块续传、篡改 / 截断 / 未知 kid / 错 token 签名等负例。
 */

import { spawn } from 'node:child_process'
import { createPublicKey, diffieHellman } from 'node:crypto'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

import {
  CHUNK_PLAIN,
  E2eeSession,
  alignCipherOffset,
  ciphertextLength,
  deriveKeys,
  generateKeyPair,
  signHostPublicKey,
  verifyWorkerPublicKey,
} from '../server/e2ee.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const BRIDGE = join(ROOT, 'test', 'fixtures', 'e2ee_bridge.py')
const TOKEN = 'test-token-0123456789abcdef'

let failures = 0
let passes = 0

function check(label, condition, detail = '') {
  if (condition) {
    passes += 1
    console.log(`  ok   ${label}`)
  } else {
    failures += 1
    console.error(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`)
  }
}

function checkRejects(label, fn, expected) {
  try {
    fn()
    check(label, false, '没有抛异常')
  } catch (error) {
    const actual = expected === 'any' ? error?.name === 'E2eeError' : error?.code === expected
    check(label, actual, `code=${error?.code} message=${error?.message}`)
  }
}

function startBridge() {
  const child = spawn(process.env.PYTHON || 'python', [BRIDGE], {
    cwd: ROOT,
    env: {
      ...process.env,
      PYTHONPATH: [ROOT, join(ROOT, 'worker'), ...(process.env.PYTHONPATH ? [process.env.PYTHONPATH] : [])].join(
        process.platform === 'win32' ? ';' : ':',
      ),
      PYTHONIOENCODING: 'utf-8',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const lines = createInterface({ input: child.stdout })
  const queue = []
  const waiters = []
  lines.on('line', (line) => {
    if (!line.trim().startsWith('{')) return
    const payload = JSON.parse(line)
    const waiter = waiters.shift()
    if (waiter) waiter.resolve(payload)
    else queue.push(payload)
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk)
    if (stderr.length > 8000) stderr = stderr.slice(-8000)
  })
  const closed = new Promise((resolve) => child.on('close', resolve))
  return {
    call(command) {
      child.stdin.write(`${JSON.stringify(command)}\n`)
      if (queue.length > 0) return Promise.resolve(queue.shift())
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`bridge 超时：${JSON.stringify(command).slice(0, 200)}\n${stderr}`)), 60000)
        waiters.push({
          resolve: (value) => {
            clearTimeout(timer)
            resolve(value)
          },
        })
      })
    },
    async close() {
      child.stdin.end()
      await closed
      if (child.exitCode && child.exitCode !== 0) {
        throw new Error(`bridge 退出码 ${child.exitCode}\n${stderr}`)
      }
    },
  }
}

async function main() {
  console.log('E2EE v1 interop')
  const bridge = startBridge()
  try {
    // ---- 1. Worker 公钥 + 签名 ----
    const init = await bridge.call({ op: 'init', token: TOKEN })
    check('bridge starts with E2EE enabled', init.ok && init.result.enabled === true, JSON.stringify(init.error ?? null))
    const advert = init.result.advert
    const workerPub = Buffer.from(advert.pub, 'base64')
    check('worker advertises v1', advert.version === 'v1')
    check('worker signature verifies in Node', verifyWorkerPublicKey(TOKEN, workerPub, advert.sig))
    check('wrong token fails signature', !verifyWorkerPublicKey(`${TOKEN}x`, workerPub, advert.sig))

    // ---- 2. 握手并比对派生密钥 ----
    const host = generateKeyPair()
    const handshake = await bridge.call({
      op: 'handshake',
      payload: { version: 'v1', pub: host.publicRaw.toString('base64'), sig: signHostPublicKey(TOKEN, host.publicRaw).toString('base64') },
    })
    check('handshake returns kid', handshake.ok && typeof handshake.result.kid === 'string' && handshake.result.kid.length === 8, JSON.stringify(handshake.error ?? null))
    const kid = handshake.result.kid
    const shared = deriveShared(host, workerPub)
    const keys = deriveKeys(shared, TOKEN, kid)
    check('c2s keys match', keys.c2s.toString('hex') === handshake.result.c2s)
    check('s2c keys match', keys.s2c.toString('hex') === handshake.result.s2c)

    const session = new E2eeSession({ kid, ...keys, privateKey: host.privateKey, workerPublicRaw: workerPub })

    // ---- 3. JSON 信封 ----
    const replyEnvelope = (
      await bridge.call({
        op: 'seal_json',
        method: 'GET',
        route: '/job',
        resource: 'j-1',
        payload: { status: 'done', job_id: 'j-1' },
      })
    ).result
    const opened = session.openJson(replyEnvelope, 'GET', '/job', 'j-1')
    check('node opens python-sealed envelope', opened.status === 'done' && opened.job_id === 'j-1')
    checkRejects('envelope rejects wrong route', () => session.openJson(replyEnvelope, 'GET', '/generate', 'j-1'), 'e2ee_decrypt_failed')
    checkRejects('envelope rejects wrong resource', () => session.openJson(replyEnvelope, 'GET', '/job', 'j-2'), 'e2ee_decrypt_failed')
    checkRejects(
      'envelope rejects tampered ciphertext',
      () => {
        const bad = { ...replyEnvelope }
        const ct = Buffer.from(bad.ct, 'base64')
        ct[0] ^= 0xff
        bad.ct = ct.toString('base64')
        session.openJson(bad, 'GET', '/job', 'j-1')
      },
      'e2ee_decrypt_failed',
    )
    checkRejects('envelope rejects unknown kid', () => session.openJson({ ...replyEnvelope, kid: 'deadbeef' }, 'GET', '/job', 'j-1'), 'e2ee_rehandshake')

    const forward = session.sealJson('POST', '/attribution_delta', { jobId: 'j-9', prompt: '雪' })
    const forwarded = await bridge.call({ op: 'open_json', envelope: forward, method: 'POST', route: '/attribution_delta' })
    check('python opens node-sealed envelope', forwarded.ok && forwarded.result.prompt === '雪' && forwarded.result.jobId === 'j-9', JSON.stringify(forwarded.error ?? null))

    // ---- 4. 多块产物 ----
    const plain = Buffer.alloc(Math.floor(3.5 * CHUNK_PLAIN))
    for (let index = 0; index < plain.length; index += 1) plain[index] = index % 251
    const sealed = (
      await bridge.call({ op: 'seal_artifact', jobId: 'j-art', index: 0, plain: plain.toString('base64') })
    ).result
    const sealedBytes = Buffer.from(sealed.data, 'base64')
    check('sealed size = plain + 16B per chunk', sealedBytes.length === ciphertextLength(plain.length))
    const salt = session.artifactSalt('j-art', 0)
    check('artifact salt matches python', salt.toString('base64') === sealed.salt)
    check('chunk size negotiated', sealed.chunk === CHUNK_PLAIN)

    const full = session.decryptArtifactChunks({
      jobId: 'j-art',
      index: 0,
      salt,
      plainLen: plain.length,
      cipherOffset: 0,
      data: sealedBytes,
    })
    check('full multi-chunk decrypt matches', Buffer.concat(full.chunks).equals(plain))

    // 模拟「已落盘 2.5 块」的续传：密文偏移向下对齐到第 2 块块首。
    const aligned = alignCipherOffset(Math.floor(2.5 * (CHUNK_PLAIN + 16)))
    const resumed = session.decryptArtifactChunks({
      jobId: 'j-art',
      index: 0,
      salt,
      plainLen: plain.length,
      cipherOffset: aligned.offset,
      data: sealedBytes.subarray(aligned.offset),
    })
    check('resume decrypts from aligned chunk', Buffer.concat(resumed.chunks).equals(plain.subarray(aligned.firstPlain)))

    checkRejects(
      'truncated final chunk rejected',
      () =>
        session.decryptArtifactChunks({
          jobId: 'j-art',
          index: 0,
          salt,
          plainLen: plain.length,
          cipherOffset: 0,
          data: sealedBytes.subarray(0, sealedBytes.length - 1),
        }),
      'e2ee_truncated',
    )

    checkRejects(
      'tampered artifact chunk rejected',
      () => {
        const bad = Buffer.from(sealedBytes)
        bad[CHUNK_PLAIN + 16 + 3] ^= 0x01
        session.decryptArtifactChunks({ jobId: 'j-art', index: 0, salt, plainLen: plain.length, cipherOffset: 0, data: bad })
      },
      'e2ee_decrypt_failed',
    )

    // ---- 5. 负例：错 token 的 Host 签名 ----
    const wrong = await bridge.call({
      op: 'handshake',
      payload: { version: 'v1', pub: host.publicRaw.toString('base64'), sig: signHostPublicKey(`${TOKEN}x`, host.publicRaw).toString('base64') },
    })
    check('worker rejects bad host signature', wrong.ok === false && wrong.error?.code === 'e2ee_sig_invalid', JSON.stringify(wrong.error ?? null))
  } finally {
    await bridge.close()
  }

  console.log(`\n${passes} passed, ${failures} failed`)
  if (failures > 0) process.exitCode = 1
}

function deriveShared(host, workerPub) {
  const prefix = Buffer.from('302a300506032b656e032100', 'hex')
  return diffieHellman({
    privateKey: host.privateKey,
    publicKey: createPublicKey({ key: Buffer.concat([prefix, workerPub]), format: 'der', type: 'spki' }),
  })
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})

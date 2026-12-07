/**
 * Vast.ai 实例的 SSH 会合通道：本机临时 Ed25519 密钥 + 本地端口转发子进程。
 *
 * 为什么不用公网隧道：Vast 的容器入口点会被 SSH 模式替换，实例只保证 SSH 可达；
 * 把 Worker 钉在容器回环 8765 上、再从 Host 拉一条 `ssh -L` 是最短、最少暴露面的路径。
 *
 * 约束：
 *  - 私有密钥只落在工作区私有目录（0700/0600），会话结束即删除；
 *  - 所有参数走 spawn 的 argv 数组，绝不拼 shell 字符串；
 *  - 隧道进程由 `child_process.spawn` 托管，单拍 `status()` 只读，不建定时器；
 *   断线重拉由 Provider 的轮询节奏驱动；
 *  - 测试可整体替换 `createVastSsh` 的 `execFile` / `spawnImpl` / `pickPort`。
 *
 * @module server/providers/vast-ssh
 */

import { spawn as spawnProcess, execFile } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

import { VAST } from '../../shared/contract.js'
import { logText } from '../redact.js'

const execFileAsync = promisify(execFile)

/** 容器内 Worker 监听地址（Vast SSH 模式下从容器内部访问）。 */
export const VAST_REMOTE_WORKER_HOST = '127.0.0.1'
export const VAST_REMOTE_SSH_USER = 'root'

export const DEFAULT_DOH_URLS = Object.freeze([
  'https://1.1.1.1/dns-query',
  'https://cloudflare-dns.com/dns-query',
  'https://dns.google/resolve',
])

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/
const POLLUTED_PREFIXES = [
  '31.13.',
  '69.63.',
  '69.171.',
  '157.240.',
  '179.60.',
  '104.244.',
  '199.59.',
  '199.16.',
  '198.18.',
  '127.',
  '0.',
  '10.',
  '192.168.',
  '169.254.',
]

export function isValidIpv4(ip) {
  const m = IPV4_RE.exec(String(ip ?? '').trim())
  if (!m) return false
  return m.slice(1).every((part) => {
    const n = Number(part)
    return n >= 0 && n <= 255
  })
}

export function isPollutedIp(ip) {
  const clean = String(ip ?? '').trim()
  if (!isValidIpv4(clean)) return true
  if (POLLUTED_PREFIXES.some((prefix) => clean.startsWith(prefix))) return true
  const [a, b] = clean.split('.').map(Number)
  if (a === 172 && b >= 16 && b <= 31) return true
  return false
}

/**
 * 通过 DoH 解析 Vast SSH 主机真实 IP，绕过本地 DNS 污染。
 * 已是合法 IPv4 直接返回；全部 DoH 不可用时返回 null（调用方退回系统 DNS）。
 */
export async function resolveHostViaDoh(
  host,
  { fetchImpl = globalThis.fetch, dohUrls = DEFAULT_DOH_URLS, timeoutMs = 3000 } = {},
) {
  const target = String(host ?? '').trim()
  if (!target) return null
  if (isValidIpv4(target)) return { ip: target, source: 'literal' }
  if (typeof fetchImpl !== 'function') return null

  for (const base of dohUrls) {
    try {
      const url = `${base}?name=${encodeURIComponent(target)}&type=A`
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const res = await fetchImpl(url, {
          headers: { accept: 'application/dns-json' },
          signal: controller.signal,
        })
        if (!res?.ok) continue
        const data = await res.json()
        const answers = Array.isArray(data?.Answer) ? data.Answer : []
        for (const ans of answers) {
          if (Number(ans?.type) === 1 && !isPollutedIp(ans?.data)) {
            return { ip: String(ans.data).trim(), source: base }
          }
        }
      } finally {
        clearTimeout(timer)
      }
    } catch {
      // 单个 DoH 端点失败时自动尝试下一个。
    }
  }
  return null
}

/** 从字符串里抹掉 ip:port 之类可能出现在日志里的主机细节（保留可排障的端口号）。 */
function safeDetail(text) {
  return logText(String(text ?? ''), 200)
}

/**
 * 选一个本机空闲端口：监听 0 号端口拿到系统分配值后立即释放。
 * 存在微小竞态（释放到 ssh 绑定之间），失败时由隧道启动重试兜底。
 */
export async function pickLocalPort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

/**
 * 生成本机临时 Ed25519 密钥对，返回私钥路径与公钥内容。
 * 私钥目录 0700、文件 0600（Windows 忽略 mode 差异）。
 */
export async function generateSshKey({
  dir,
  exec = execFileAsync,
  label = 'aigc-studio-vast',
  timeoutMs = VAST.sshKeygenTimeoutMs,
} = {}) {
  const root = String(dir ?? '')
  if (!root) throw new Error('SSH 密钥目录未提供')
  await mkdir(root, { recursive: true, mode: 0o700 })
  const keyPath = join(root, 'id_ed25519')
  await rm(keyPath, { force: true }).catch(() => {})
  await rm(`${keyPath}.pub`, { force: true }).catch(() => {})
  await exec(
    'ssh-keygen',
    ['-q', '-t', 'ed25519', '-N', '', '-C', label, '-f', keyPath],
    { timeout: timeoutMs, windowsHide: true },
  )
  const { stdout } = await exec('ssh-keygen', ['-y', '-f', keyPath], {
    timeout: timeoutMs,
    windowsHide: true,
  })
  const publicKey = String(stdout ?? '').trim()
  if (!publicKey.startsWith('ssh-')) throw new Error('ssh-keygen 未返回合法公钥')
  return { keyPath, publicKey, dir: root }
}

/** 删除临时密钥（best-effort，不抛异常）。 */
export async function removeSshKey(keyPath) {
  if (!keyPath) return
  await rm(keyPath, { force: true }).catch(() => {})
  await rm(`${keyPath}.pub`, { force: true }).catch(() => {})
  const knownHosts = join(dirname(keyPath), 'known_hosts')
  await rm(knownHosts, { force: true }).catch(() => {})
}

/**
 * 打开一条 `ssh -N -L` 本地转发。返回可查询/可关闭的句柄。
 *
 * @param {object} input
 * @param {string} input.keyPath 私钥
 * @param {string} input.host 实例 SSH 主机
 * @param {number} input.port 实例 SSH 端口
 * @param {number} input.localPort 本机监听端口
 * @param {number} [input.remotePort] 容器内 Worker 端口
 * @param {(options: object) => object} [input.spawnImpl] 测试注入的 spawn
 */
export function openSshTunnel({
  keyPath,
  host,
  resolvedHost = '',
  port,
  localPort,
  remotePort = VAST.workerPort,
  spawnImpl = spawnProcess,
  log = null,
} = {}) {
  const knownHosts = join(dirname(String(keyPath)), 'known_hosts')
  void writeFile(knownHosts, '', { mode: 0o600 }).catch(() => {})
  const connectHost = String(resolvedHost || '').trim() || String(host ?? '').trim()
  const hostAliasArgs =
    connectHost && host && connectHost !== host ? ['-o', `HostKeyAlias=${host}`] : []
  const args = [
    '-N',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=no',
    '-o', `UserKnownHostsFile=${knownHosts}`,
    ...hostAliasArgs,
    '-o', `ConnectTimeout=${VAST.sshConnectTimeoutSec}`,
    '-o', `ServerAliveInterval=${VAST.tunnelKeepAliveSec}`,
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ExitOnForwardFailure=yes',
    '-L', `${VAST_REMOTE_WORKER_HOST}:${localPort}:${VAST_REMOTE_WORKER_HOST}:${remotePort}`,
    '-i', String(keyPath),
    '-p', String(port),
    `${VAST_REMOTE_SSH_USER}@${connectHost}`,
  ]
  const child = spawnImpl('ssh', args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  })
  let stderr = ''
  let spawnFailed = false
  child.once?.('error', (error) => {
    spawnFailed = true
    stderr = `${stderr}\n${error?.message ?? error}`.slice(-2000)
  })
  child.stderr?.on?.('data', (chunk) => {
    const text = String(chunk)
    // 只保留尾部，避免长连接把缓冲区撑大。
    stderr = `${stderr}${text}`.slice(-2000)
  })
  const handle = {
    args,
    localPort,
    child,
    pid: child.pid ?? -1,
    /** 隧道是否还活着（进程未退出且未触发启动错误）。 */
    alive() {
      return !spawnFailed && (child.exitCode === null || child.exitCode === undefined)
    },
    /** 最近一次 stderr 尾部（脱敏后供日志）。 */
    detail() {
      return safeDetail(stderr.trim())
    },
    close() {
      try {
        if (handle.alive()) child.kill('SIGTERM')
      } catch {
        // 进程可能已经退出：关闭是幂等的。
      }
    },
  }
  log?.debug?.(`vast_ssh_tunnel_spawn localPort=${localPort} pid=${handle.pid}`)
  return handle
}

/**
 * 默认通道实现（Provider 未注入替身时使用）。
 */
export function createVastSsh({
  exec = execFileAsync,
  spawnImpl = spawnProcess,
  pickPort = pickLocalPort,
  fetchImpl = globalThis.fetch,
} = {}) {
  return {
    pickPort: () => pickPort(),
    generateKey: (input) => generateSshKey({ ...input, exec }),
    removeKey: (keyPath) => removeSshKey(keyPath),
    resolveHost: (host) => resolveHostViaDoh(host, { fetchImpl }),
    openTunnel: (input) => openSshTunnel({ ...input, spawnImpl }),
  }
}

export default createVastSsh

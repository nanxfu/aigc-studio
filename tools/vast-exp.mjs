#!/usr/bin/env node
/**
 * 统一的 Vast.ai 远端 GPU 实验 Runner（给 AI 与人工实验共用）。
 *
 * 解决一线复盘中反复踩中的 8 类基础设施痛点：
 *  1. 本地 DNS 污染（ssh*.vast.ai 被解析为 31.13.* / 69.63.* 等假 IP）→ 内置 DoH 解析 + Hostname/HostKeyAlias；
 *  2. PUT /asks/ 里的 ssh_key 偶发不生效 → 建机后强制补 POST /v0/instances/{id}/ssh/；
 *  3. SSH 缺 </dev/null 挂起导致超时误杀实例 → 统一 setsid + 三流重定向；
 *  4. 断线重试叠加多进程抢同一张 GPU → 远端 flock 互斥锁 + 同 jobId 幂等；
 *  5. 增量日志按字符数推进遇到 \r 越界 → 严格按 Buffer 字节偏移；
 *  6. pkill -f 误杀自身 SSH 会话 → 记录 PGID 并按进程组终止；
 *  7. 余额烧光或停机丢数据 → 建机前余额预检 + 预算/时长硬止损 + 实例即焚（先 pull 再 DELETE）；
 *  8. 多套缓存路径重复下载几十 GB 权重 → 统一注入 HF_HOME / HF_HUB_CACHE / AIGC_VIDEO_CACHE_DIR。
 *
 * 环境变量：
 *  - VAST_API_KEY（必填，或通过 --api-key 传入）
 *  - VAST_EXP_STATE_DIR（可选，默认 .tmp/vast-exp）
 *
 * 常用子命令：
 *  - node tools/vast-exp.mjs balance
 *  - node tools/vast-exp.mjs provision --job <id> --ask-id <offerId> [--image ...] [--disk 60] [--max-budget 1.5]
 *  - node tools/vast-exp.mjs submit    --job <id> --script <local-file> [--args-file <json>] [--upload <path> ...]
 *  - node tools/vast-exp.mjs status    --job <id> [--tail-bytes 4096]
 *  - node tools/vast-exp.mjs pull      --job <id> --out <local-dir>
 *  - node tools/vast-exp.mjs kill      --job <id>
 *  - node tools/vast-exp.mjs destroy   --job <id> [--out <local-dir>] [--skip-pull]
 *  - node tools/vast-exp.mjs run       --job <id> --ask-id <offerId> --script <local-file> --out <local-dir> [--max-budget 1.5] [--max-minutes 45]
 *
 * @module tools/vast-exp
 */

import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { appendFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  createVastApi,
  instanceIdOf,
  instanceStateOf,
  sshInfoOf,
  unwrapInstance,
  VAST_DEAD_STATES,
  VAST_RUNNING_STATES,
} from '../server/providers/vast-api.js'
import { generateSshKey, removeSshKey } from '../server/providers/vast-ssh.js'

export const DEFAULT_STATE_DIR = resolve(process.cwd(), '.tmp', 'vast-exp')
export const REMOTE_EXP_ROOT = '/workspace/exp'
export const REMOTE_CACHE_ROOT = '/workspace/hf-cache'
export const REMOTE_GPU_LOCK = '/workspace/exp/.gpu.lock'

export const DEFAULT_DOH_URLS = Object.freeze([
  'https://1.1.1.1/dns-query',
  'https://cloudflare-dns.com/dns-query',
  'https://dns.google/resolve',
])

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

/** 常见 DNS 污染目标段（Facebook / Twitter 等）及不可路由私网段。 */
const POLLUTED_PREFIXES = [
  '31.13.',
  '69.63.',
  '69.171.',
  '157.240.',
  '179.60.',
  '104.244.',
  '199.59.',
  '199.16.',
  '127.',
  '0.',
  '10.',
  '192.168.',
  '169.254.',
]

const RETRYABLE_SSH_PATTERNS = [
  /kex_exchange_identification/i,
  /Permission denied \(publickey\)/i,
  /Connection closed/i,
  /Connection reset by peer/i,
  /Connection timed out/i,
  /banner exchange/i,
  /Operation timed out/i,
  /Connection refused/i,
  /Broken pipe/i,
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

export function isRetryableSshFailure(stderr = '', code = 0) {
  if (code === 0) return false
  const text = String(stderr ?? '')
  // LogLevel=ERROR 下 ssh 建连初期可能只返回退出码 255 而无 stderr 输出，属于瞬态建连失败。
  if (code === 255 && !text.trim()) return true
  return RETRYABLE_SSH_PATTERNS.some((re) => re.test(text))
}

/**
 * 通过 DoH 解析 Vast SSH 主机真实 IP，绕过本地 DNS 污染。
 * 已是 IPv4 则直接返回；解析失败时返回 null（调用方自行决定是否降级）。
 */
export async function resolveVastHost(
  host,
  { dohUrls = DEFAULT_DOH_URLS, fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {},
) {
  const clean = String(host ?? '').trim()
  if (!clean) return { host: '', resolvedIp: null, source: 'empty' }
  if (isValidIpv4(clean)) {
    return { host: clean, resolvedIp: clean, source: 'literal' }
  }
  if (typeof fetchImpl !== 'function') {
    return { host: clean, resolvedIp: null, source: 'no-fetch' }
  }
  for (const endpoint of dohUrls) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const url = `${endpoint}?name=${encodeURIComponent(clean)}&type=A`
      const res = await fetchImpl(url, {
        headers: { Accept: 'application/dns-json' },
        signal: controller.signal,
      })
      if (!res?.ok) continue
      const payload = await res.json()
      const answers = Array.isArray(payload?.Answer) ? payload.Answer : []
      for (const ans of answers) {
        if (Number(ans?.type) !== 1) continue
        const candidate = String(ans?.data ?? '').trim()
        if (!isPollutedIp(candidate)) {
          return { host: clean, resolvedIp: candidate, source: endpoint }
        }
      }
    } catch {
      // 尝试下一个 DoH 端点
    } finally {
      clearTimeout(timer)
    }
  }
  return { host: clean, resolvedIp: null, source: 'unresolved' }
}

/**
 * 组装 SSH 基础参数：当拿到 DoH 真实 IP 时使用 Hostname + HostKeyAlias 绕过本机 DNS 污染。
 */
export function buildSshBaseArgs({
  keyPath,
  host,
  resolvedIp = null,
  port,
  connectTimeoutSec = 15,
  knownHostsPath = null,
}) {
  const kh = knownHostsPath || (process.platform === 'win32' ? 'NUL' : '/dev/null')
  const args = [
    '-i',
    String(keyPath),
    '-p',
    String(port),
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=no',
    '-o',
    `UserKnownHostsFile=${kh}`,
    '-o',
    'LogLevel=ERROR',
    '-o',
    `ConnectTimeout=${connectTimeoutSec}`,
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=3',
  ]
  if (resolvedIp && resolvedIp !== host) {
    args.push('-o', `Hostname=${resolvedIp}`, '-o', `HostKeyAlias=${host}`)
  }
  return args
}

/** 构造 SCP 基础参数（端口选项为 -P）。 */
export function buildScpBaseArgs({
  keyPath,
  host,
  resolvedIp = null,
  port,
  connectTimeoutSec = 15,
  knownHostsPath = null,
}) {
  const kh = knownHostsPath || (process.platform === 'win32' ? 'NUL' : '/dev/null')
  const args = [
    '-i',
    String(keyPath),
    '-P',
    String(port),
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=no',
    '-o',
    `UserKnownHostsFile=${kh}`,
    '-o',
    'LogLevel=ERROR',
    '-o',
    `ConnectTimeout=${connectTimeoutSec}`,
  ]
  if (resolvedIp && resolvedIp !== host) {
    args.push('-o', `Hostname=${resolvedIp}`, '-o', `HostKeyAlias=${host}`)
  }
  return args
}

/** 指数退避重试（仅用于无副作用或远端幂等操作）。 */
export async function withSshRetry(
  fn,
  {
    maxAttempts = 6,
    baseDelayMs = 1500,
    maxDelayMs = 12000,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    onRetry = null,
  } = {},
) {
  let lastError = null
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn(attempt)
    } catch (error) {
      lastError = error
      const retryable =
        Boolean(error?.retryable) ||
        isRetryableSshFailure(error?.stderr ?? error?.message, error?.code ?? 1)
      if (!retryable || attempt >= maxAttempts) throw error
      const delay = Math.min(maxDelayMs, Math.round(baseDelayMs * 1.6 ** (attempt - 1)))
      if (typeof onRetry === 'function') onRetry({ attempt, maxAttempts, delayMs: delay, error })
      await sleep(delay)
    }
  }
  throw lastError
}

/**
 * 严格按 Buffer 字节数推进日志偏移，避免 \r 进度条或 UTF-8 多字节字符导致 tail -c 越界读空。
 */
export function advanceLogOffset(prevOffset, chunkBuffer) {
  const base = Math.max(0, Number(prevOffset) || 0)
  const buf = Buffer.isBuffer(chunkBuffer)
    ? chunkBuffer
    : Buffer.from(String(chunkBuffer ?? ''), 'utf8')
  return {
    nextOffset: base + buf.length,
    bytesRead: buf.length,
    text: buf.toString('utf8'),
  }
}

/** 建机前余额预检，避免欠费时反复打 /asks/。 */
export function checkBalanceGuard(userInfo, { minBalanceUsd = 0.2 } = {}) {
  const balance = Number(userInfo?.balance ?? 0)
  const credit = Number(userInfo?.credit ?? 0)
  const canPay = userInfo?.can_pay !== false
  const effective =
    (Number.isFinite(balance) ? balance : 0) + (Number.isFinite(credit) ? credit : 0)
  if (!canPay || effective < minBalanceUsd) {
    return {
      ok: false,
      effectiveUsd: Number(effective.toFixed(4)),
      reason: `Vast 账户可用余额不足（balance=${balance}, credit=${credit}, can_pay=${canPay}, 最低要求 $${minBalanceUsd}）`,
    }
  }
  return { ok: true, effectiveUsd: Number(effective.toFixed(4)), reason: '' }
}

/** 预算与运行时长硬止损检查。 */
export function evaluateBudgetGuard({
  startedAtMs,
  dphTotal = 0,
  maxBudgetUsd = 1.5,
  maxMinutes = 60,
  nowMs = Date.now(),
}) {
  const start =
    startedAtMs !== null && startedAtMs !== undefined && Number.isFinite(Number(startedAtMs))
      ? Number(startedAtMs)
      : nowMs
  const elapsedMs = Math.max(0, nowMs - start)
  const elapsedMinutes = elapsedMs / 60000
  const estimatedUsd = (elapsedMs / 3600000) * Math.max(0, Number(dphTotal) || 0)
  if (maxBudgetUsd > 0 && estimatedUsd >= maxBudgetUsd) {
    return {
      stop: true,
      reason: 'budget_exceeded',
      elapsedMinutes: Number(elapsedMinutes.toFixed(2)),
      estimatedUsd: Number(estimatedUsd.toFixed(4)),
      message: `预估费用 $${estimatedUsd.toFixed(3)} 达到上限 $${maxBudgetUsd}`,
    }
  }
  if (maxMinutes > 0 && elapsedMinutes >= maxMinutes) {
    return {
      stop: true,
      reason: 'time_exceeded',
      elapsedMinutes: Number(elapsedMinutes.toFixed(2)),
      estimatedUsd: Number(estimatedUsd.toFixed(4)),
      message: `运行时长 ${elapsedMinutes.toFixed(1)} min 达到上限 ${maxMinutes} min`,
    }
  }
  return {
    stop: false,
    reason: '',
    elapsedMinutes: Number(elapsedMinutes.toFixed(2)),
    estimatedUsd: Number(estimatedUsd.toFixed(4)),
    message: '',
  }
}

/**
 * 账户级并发闸门：默认同一账户最多允许 1 台活跃实例，避免多个 AI 会话同时开卡互烧余额。
 */
export function checkConcurrencyGuard(
  instances,
  { maxActiveInstances = 1, allowConcurrent = false } = {},
) {
  const list = Array.isArray(instances) ? instances : []
  const active = list.filter((item) => !VAST_DEAD_STATES.includes(instanceStateOf(item)))
  if (!allowConcurrent && active.length >= maxActiveInstances) {
    const summary = active
      .map(
        (x) =>
          `id=${x.id} label=${x.label || 'none'} gpu=${x.gpu_name || 'unknown'} $${Number(x.dph_total || 0).toFixed(3)}/h`,
      )
      .join('; ')
    return {
      ok: false,
      activeCount: active.length,
      active,
      reason: `账户已有 ${active.length} 台活跃实例（${summary}），拒绝并发建机；确认需要并机请显式传 --allow-concurrent`,
    }
  }
  return { ok: true, activeCount: active.length, active, reason: '' }
}

/** 解析 `nvidia-smi --query-gpu=memory.used,memory.total,utilization.gpu --format=csv,noheader`。 */
export function parseGpuMetrics(gpuLine) {
  const clean = String(gpuLine ?? '').trim()
  if (!clean || clean === 'no-gpu') return null
  const firstLine = clean.split(/\r?\n/)[0] ?? ''
  const parts = firstLine.split(',').map((s) => s.trim())
  if (parts.length < 3) return null
  const memUsedMb = Number.parseFloat(parts[0])
  const memTotalMb = Number.parseFloat(parts[1])
  const utilPct = Number.parseFloat(parts[2])
  if (![memUsedMb, memTotalMb, utilPct].every(Number.isFinite)) return null
  return { memUsedMb, memTotalMb, utilPct }
}

/** 解析 `du -sk` 输出（KB 整数），失败返回 null。 */
export function parseCacheKb(line) {
  const match = /^(\d+)/.exec(String(line ?? '').trim())
  if (!match) return null
  const value = Number.parseInt(match[1], 10)
  return Number.isFinite(value) && value >= 0 ? value : null
}

/**
 * GPU 空转看门狗：在冷启动/下载宽限期后，若 GPU 持续低于活跃阈值超过 maxIdleGpuMin 分钟，触发硬止损。
 * 若传入 `activityDetected: true`（例如 HF 缓存盘持续增长或日志持续推进），视为正在下载/加载，重置空转计时。
 */
export function evaluateIdleGuard({
  startedAtMs,
  gpuMetrics,
  prevIdleSinceMs = null,
  prevSamples = { active: 0, idle: 0 },
  warmupMin = 8,
  maxIdleGpuMin = 10,
  activeUtilThreshold = 5,
  activityDetected = false,
  nowMs = Date.now(),
}) {
  const samples = {
    active: Math.max(0, Number(prevSamples?.active) || 0),
    idle: Math.max(0, Number(prevSamples?.idle) || 0),
  }
  const start =
    startedAtMs !== null && startedAtMs !== undefined && Number.isFinite(Number(startedAtMs))
      ? Number(startedAtMs)
      : nowMs
  const elapsedMin = Math.max(0, (nowMs - start) / 60000)

  if (!gpuMetrics) {
    return {
      stop: false,
      reason: '',
      idleSinceMs: prevIdleSinceMs,
      idleMinutes: 0,
      samples,
      message: '',
    }
  }

  const isActive = gpuMetrics.utilPct >= activeUtilThreshold
  if (isActive) {
    samples.active++
    return {
      stop: false,
      reason: '',
      idleSinceMs: null,
      idleMinutes: 0,
      samples,
      message: '',
    }
  }

  samples.idle++
  // 下载/加载宽限期内，或检测到缓存/日志正在推进时，只记采样不计入空转熔断计时
  if (elapsedMin < warmupMin || activityDetected) {
    return {
      stop: false,
      reason: '',
      idleSinceMs: null,
      idleMinutes: 0,
      samples,
      message: '',
    }
  }

  const idleSinceMs = prevIdleSinceMs ?? nowMs
  const idleMinutes = Math.max(0, (nowMs - idleSinceMs) / 60000)
  if (maxIdleGpuMin > 0 && idleMinutes >= maxIdleGpuMin) {
    return {
      stop: true,
      reason: 'gpu_idle_abort',
      idleSinceMs,
      idleMinutes: Number(idleMinutes.toFixed(2)),
      samples,
      message: `GPU 利用率持续 <${activeUtilThreshold}% 已达 ${idleMinutes.toFixed(1)} min（上限 ${maxIdleGpuMin} min），疑似 CPU 空转/卡死`,
    }
  }
  return {
    stop: false,
    reason: '',
    idleSinceMs,
    idleMinutes: Number(idleMinutes.toFixed(2)),
    samples,
    message: '',
  }
}

const OOM_LOOP_RE = /CUDA out of memory|OutOfMemoryError|CUDA error:\s*device-side assert|\bOOM:/gi

export function countOomHits(logText) {
  const matches = String(logText ?? '').match(OOM_LOOP_RE)
  return matches ? matches.length : 0
}

/** OOM / CUDA assert 死循环熔断器。 */
export function evaluateOomGuard({ prevHits = 0, newLogText = '', maxOomHits = 5 } = {}) {
  const added = countOomHits(newLogText)
  const totalHits = Math.max(0, Number(prevHits) || 0) + added
  if (maxOomHits > 0 && totalHits >= maxOomHits) {
    return {
      stop: true,
      reason: 'oom_loop_abort',
      added,
      totalHits,
      message: `日志累计命中 ${totalHits} 次 OOM / CUDA assert（上限 ${maxOomHits} 次），熔断止损`,
    }
  }
  return { stop: false, reason: '', added, totalHits, message: '' }
}

/** 汇总本地 JSONL 成本账本，按实例输出费用、耗时、GPU 活跃占比与终止原因。 */
export function summarizeLedger(jsonlText) {
  const byInstance = new Map()
  for (const rawLine of String(jsonlText ?? '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    let row
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    const key = String(row.instanceId ?? row.jobId ?? 'unknown')
    const cur = byInstance.get(key) ?? {
      instanceId: row.instanceId ?? null,
      jobId: row.jobId ?? '',
      gpu: row.gpu ?? '',
      dphTotal: 0,
      startedAt: row.ts ?? '',
      endedAt: '',
      elapsedMinutes: 0,
      estimatedUsd: 0,
      gpuActiveSamples: 0,
      gpuIdleSamples: 0,
      gpuActiveRatio: null,
      stopReason: '',
    }
    if (row.jobId) cur.jobId = row.jobId
    if (row.gpu) cur.gpu = row.gpu
    if (Number(row.dphTotal) > 0) cur.dphTotal = Number(row.dphTotal)
    if (row.event === 'provision' && row.ts) cur.startedAt = row.ts
    if (row.event === 'destroy' && row.ts) cur.endedAt = row.ts
    if (Number(row.elapsedMinutes) > cur.elapsedMinutes) {
      cur.elapsedMinutes = Number(row.elapsedMinutes)
    }
    if (Number(row.estimatedUsd) > cur.estimatedUsd) {
      cur.estimatedUsd = Number(row.estimatedUsd)
    }
    if (Number(row.gpuActiveSamples) >= cur.gpuActiveSamples) {
      cur.gpuActiveSamples = Number(row.gpuActiveSamples)
    }
    if (Number(row.gpuIdleSamples) >= cur.gpuIdleSamples) {
      cur.gpuIdleSamples = Number(row.gpuIdleSamples)
    }
    if (row.stopReason) cur.stopReason = row.stopReason
    byInstance.set(key, cur)
  }

  const items = []
  let totalUsd = 0
  let totalMinutes = 0
  for (const item of byInstance.values()) {
    const totalSamples = item.gpuActiveSamples + item.gpuIdleSamples
    item.gpuActiveRatio =
      totalSamples > 0 ? Number((item.gpuActiveSamples / totalSamples).toFixed(3)) : null
    totalUsd += item.estimatedUsd
    totalMinutes += item.elapsedMinutes
    items.push(item)
  }
  return {
    instances: items,
    totalInstances: items.length,
    totalMinutes: Number(totalMinutes.toFixed(2)),
    totalEstimatedUsd: Number(totalUsd.toFixed(4)),
  }
}

export function shellQuote(value) {
  return `'${String(value ?? '').replace(/'/g, `'\\''`)}'`
}

export function sanitizeJobId(raw) {
  const clean = String(raw ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (!clean) throw new Error('必须提供合法的 --job <id>')
  return clean
}

/**
 * 生成远端执行的 wrapper.sh：
 *  - 统一 HF / 视频缓存目录环境变量；
 *  - flock 非阻塞排他锁防 GPU 争抢；
 *  - 记录 PID / PGID，原子写 state.json；
 *  - 产物统一落盘到 <remoteDir>/artifacts。
 */
export function buildRemoteWrapperScript({
  jobId,
  remoteDir,
  entryName,
  argsFileName = null,
  extraEnv = {},
  lockFile = REMOTE_GPU_LOCK,
  cacheRoot = REMOTE_CACHE_ROOT,
}) {
  const envLines = [
    `export HF_HOME=${shellQuote(cacheRoot)}`,
    `export HF_HUB_CACHE=${shellQuote(`${cacheRoot}/hub`)}`,
    `export AIGC_VIDEO_CACHE_DIR=${shellQuote(cacheRoot)}`,
    `export HF_XET_HIGH_PERFORMANCE='1'`,
    `export EXP_JOB_ID=${shellQuote(jobId)}`,
    `export EXP_DIR=${shellQuote(remoteDir)}`,
    `export EXP_ARTIFACTS_DIR=${shellQuote(`${remoteDir}/artifacts`)}`,
    argsFileName ? `export EXP_ARGS_FILE=${shellQuote(`${remoteDir}/${argsFileName}`)}` : '',
    ...Object.entries(extraEnv)
      .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
      .map(([k, v]) => `export ${k}=${shellQuote(v)}`),
  ].filter(Boolean)

  const runnerCmd = entryName.endsWith('.py')
    ? `python3 -u ${shellQuote(`${remoteDir}/${entryName}`)}`
    : entryName.endsWith('.mjs') || entryName.endsWith('.js')
      ? `node ${shellQuote(`${remoteDir}/${entryName}`)}`
      : `bash ${shellQuote(`${remoteDir}/${entryName}`)}`

  return `#!/usr/bin/env bash
set -uo pipefail
mkdir -p ${shellQuote(remoteDir)} ${shellQuote(`${remoteDir}/artifacts`)} ${shellQuote(`${cacheRoot}/hub`)}
${envLines.join('\n')}
if [ -z "\${HF_HUB_ENABLE_HF_TRANSFER:-}" ] && command -v python3 >/dev/null 2>&1; then
  if python3 -c "import hf_transfer" >/dev/null 2>&1; then
    export HF_HUB_ENABLE_HF_TRANSFER=1
  fi
fi

STATE_FILE=${shellQuote(`${remoteDir}/state.json`)}
LOCK_FILE=${shellQuote(lockFile)}
LOG_FILE=${shellQuote(`${remoteDir}/stdout.log`)}

write_state() {
  local status="$1"
  local exit_code="$2"
  local finished_at="$3"
  local tmp="\${STATE_FILE}.tmp.$$"
  cat > "$tmp" <<EOF
{"jobId":${JSON.stringify(jobId)},"status":"\${status}","pid":$$,"pgid":$(ps -o pgid= -p $$ | tr -d ' '),"startedAt":"\${STARTED_AT}","finishedAt":"\${finished_at}","exitCode":\${exit_code}}
EOF
  mv -f "$tmp" "$STATE_FILE"
}

STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "[vast-exp] GPU 锁已被占用（$LOCK_FILE），拒绝重复启动" >> "$LOG_FILE"
  write_state "locked" 75 "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  exit 75
fi

write_state "running" null ""
set +e
${runnerCmd} >> "$LOG_FILE" 2>&1
RC=$?
set -e
END_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
if [ "$RC" -eq 0 ]; then
  write_state "done" "$RC" "$END_AT"
else
  write_state "failed" "$RC" "$END_AT"
fi
exit "$RC"
`
}

/**
 * 构造不会挂起 SSH 会话的幂等启动命令：
 * 如果 state.json 显示 running 且 PID 仍存活，直接打印 already_running 并返回 0。
 */
export function buildIdempotentLaunchCommand(remoteDir) {
  const dir = shellQuote(remoteDir)
  return [
    `if [ -f ${dir}/state.json ]; then`,
    `  cur_pid=$(sed -n 's/.*"pid":\\([0-9][0-9]*\\).*/\\1/p' ${dir}/state.json | head -n1);`,
    `  cur_st=$(sed -n 's/.*"status":"\\([^"]*\\)".*/\\1/p' ${dir}/state.json | head -n1);`,
    `  if [ "$cur_st" = "running" ] && [ -n "$cur_pid" ] && kill -0 "$cur_pid" 2>/dev/null; then`,
    `    echo "ALREADY_RUNNING pid=$cur_pid"; exit 0;`,
    `  fi;`,
    `fi;`,
    `chmod +x ${dir}/wrapper.sh;`,
    `setsid bash ${dir}/wrapper.sh </dev/null >/dev/null 2>&1 &`,
    `echo "LAUNCHED"`,
  ].join(' ')
}

function runProcess(bin, args, { timeoutMs = 45000 } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(bin, args, { windowsHide: true })
    const stdoutChunks = []
    const stderrChunks = []
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)

    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk))
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk))
    child.on('error', (err) => {
      clearTimeout(timer)
      rejectPromise(err)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      const stdout = Buffer.concat(stdoutChunks)
      const stderr = Buffer.concat(stderrChunks).toString('utf8')
      if (timedOut) {
        const err = new Error(`${bin} 超时（>${timeoutMs}ms）`)
        err.code = 124
        err.stderr = stderr
        err.retryable = true
        return rejectPromise(err)
      }
      if (code !== 0) {
        const err = new Error(`${bin} 退出码 ${code}: ${stderr.trim().slice(0, 300)}`)
        err.code = code
        err.stdout = stdout
        err.stderr = stderr
        err.retryable = isRetryableSshFailure(stderr, code)
        return rejectPromise(err)
      }
      resolvePromise({ stdout, stderr, code: 0 })
    })
  })
}

async function sshExec(session, remoteCommand, { timeoutMs = 30000, maxAttempts = 6 } = {}) {
  const args = [
    ...buildSshBaseArgs({
      keyPath: session.keyPath,
      host: session.sshHost,
      resolvedIp: session.resolvedIp,
      port: session.sshPort,
    }),
    `root@${session.sshHost}`,
    remoteCommand,
  ]
  return withSshRetry(() => runProcess('ssh', args, { timeoutMs }), {
    maxAttempts,
    onRetry: ({ attempt, maxAttempts: max, delayMs, error }) => {
      console.error(
        `[vast-exp] SSH 重试 ${attempt}/${max}（${delayMs}ms 后）：${error.message.slice(0, 140)}`,
      )
    },
  })
}

async function scpUpload(
  session,
  localPath,
  remotePath,
  { timeoutMs = 60000, maxAttempts = 6 } = {},
) {
  const args = [
    ...buildScpBaseArgs({
      keyPath: session.keyPath,
      host: session.sshHost,
      resolvedIp: session.resolvedIp,
      port: session.sshPort,
    }),
    localPath,
    `root@${session.sshHost}:${remotePath}`,
  ]
  return withSshRetry(() => runProcess('scp', args, { timeoutMs }), {
    maxAttempts,
    onRetry: ({ attempt, maxAttempts: max, delayMs, error }) => {
      console.error(
        `[vast-exp] SCP 上传重试 ${attempt}/${max}（${delayMs}ms 后）：${error.message.slice(0, 140)}`,
      )
    },
  })
}

async function scpDownloadDir(
  session,
  remoteDir,
  localDir,
  { timeoutMs = 120000, maxAttempts = 4 } = {},
) {
  await mkdir(localDir, { recursive: true })
  const args = [
    '-r',
    ...buildScpBaseArgs({
      keyPath: session.keyPath,
      host: session.sshHost,
      resolvedIp: session.resolvedIp,
      port: session.sshPort,
    }),
    `root@${session.sshHost}:${remoteDir}`,
    localDir,
  ]
  return withSshRetry(() => runProcess('scp', args, { timeoutMs }), {
    maxAttempts,
    onRetry: ({ attempt, maxAttempts: max, delayMs, error }) => {
      console.error(
        `[vast-exp] SCP 拉取重试 ${attempt}/${max}（${delayMs}ms 后）：${error.message.slice(0, 140)}`,
      )
    },
  })
}

function stateFilePath(stateDir, jobId) {
  return join(stateDir, `${jobId}.json`)
}

async function saveSession(stateDir, jobId, session) {
  await mkdir(stateDir, { recursive: true })
  const target = stateFilePath(stateDir, jobId)
  await writeFile(target, `${JSON.stringify(session, null, 2)}\n`, 'utf8')
}

async function loadSession(stateDir, jobId) {
  const target = stateFilePath(stateDir, jobId)
  if (!existsSync(target)) {
    throw new Error(`未找到实验会话记录：${target}（请先执行 provision）`)
  }
  return JSON.parse(await readFile(target, 'utf8'))
}

function ledgerFilePath(stateDir) {
  return join(stateDir, 'ledger.jsonl')
}

async function appendLedgerEntry(stateDir, entry) {
  await mkdir(stateDir, { recursive: true })
  const line = JSON.stringify({ ts: new Date().toISOString(), ...entry })
  await appendFile(ledgerFilePath(stateDir), `${line}\n`, 'utf8')
}

/** 从仓库 `.env` 文件读取单个键值（环境变量缺失时兜底，避免 PowerShell 手工拆包）。 */
export function readDotEnvKey(envPath, key) {
  if (!envPath || !existsSync(envPath)) return ''
  try {
    const text = readFileSync(envPath, 'utf8')
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line || line.startsWith('#')) continue
      const idx = line.indexOf('=')
      if (idx <= 0) continue
      const k = line.slice(0, idx).trim()
      if (k !== key) continue
      let val = line.slice(idx + 1).trim()
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1)
      }
      return val.trim()
    }
  } catch {
    return ''
  }
  return ''
}

export function getApiKey(
  flags = {},
  { env = process.env, envPath = resolve(process.cwd(), '.env') } = {},
) {
  const fromFlag = typeof flags['api-key'] === 'string' ? flags['api-key'].trim() : ''
  const fromEnv = typeof env?.VAST_API_KEY === 'string' ? env.VAST_API_KEY.trim() : ''
  const fromDotEnv = readDotEnvKey(envPath, 'VAST_API_KEY')
  const key = fromFlag || fromEnv || fromDotEnv
  if (!key)
    throw new Error('缺少 Vast API Key：请设置环境变量 VAST_API_KEY、写入 .env 或传 --api-key')
  return key
}

/** 过滤并按“高可靠性 + 高下载带宽 + 低小时价”排序 offers，按 host_id 去重避免回退到同一台物理机。 */
export function filterAndRankOffers(
  offers,
  {
    gpuNames = [],
    maxDph = 0.5,
    minInet = 800,
    minVramGb = 12,
    minDiskGb = 40,
    minReliability = 0.96,
    excludeRegions = ['CN'],
    maxDownCostPerGb = 0.01,
  } = {},
) {
  const gpuSet = new Set(
    (Array.isArray(gpuNames) ? gpuNames : [])
      .map((s) => String(s).trim().toLowerCase())
      .filter(Boolean),
  )
  const regionExcludes = (Array.isArray(excludeRegions) ? excludeRegions : [])
    .map((s) => String(s).trim().toUpperCase())
    .filter(Boolean)

  const filtered = (Array.isArray(offers) ? offers : []).filter((offer) => {
    if (!offer || typeof offer !== 'object') return false
    if (offer.rentable === false || offer.rented === true) return false
    const dph = Number(offer.dph_total)
    const inet = Number(offer.inet_down)
    const vramMb = Number(offer.gpu_ram)
    const disk = Number(offer.disk_space)
    const rel = Number(offer.reliability2 ?? offer.reliability ?? 0)
    const downCost = Number(offer.inet_down_cost ?? 0)
    if (!Number.isFinite(dph) || dph <= 0 || dph > maxDph) return false
    if (!Number.isFinite(inet) || inet < minInet) return false
    if (!Number.isFinite(vramMb) || vramMb < minVramGb * 1024 - 1024) return false
    if (!Number.isFinite(disk) || disk < minDiskGb) return false
    if (!Number.isFinite(rel) || rel < minReliability) return false
    if (Number.isFinite(downCost) && downCost > maxDownCostPerGb) return false
    if (
      gpuSet.size > 0 &&
      !gpuSet.has(
        String(offer.gpu_name ?? '')
          .trim()
          .toLowerCase(),
      )
    ) {
      return false
    }
    const loc = String(offer.geolocation ?? '').toUpperCase()
    if (regionExcludes.some((code) => loc.includes(`, ${code}`) || loc === code)) {
      return false
    }
    return true
  })

  filtered.sort((a, b) => {
    const relDiff = Math.round(
      (Number(b.reliability2 ?? b.reliability ?? 0) -
        Number(a.reliability2 ?? a.reliability ?? 0)) *
        100,
    )
    if (relDiff !== 0) return relDiff
    const dphDiff = Number(a.dph_total) - Number(b.dph_total)
    if (Math.abs(dphDiff) > 0.03) return dphDiff
    return Number(b.inet_down ?? 0) - Number(a.inet_down ?? 0)
  })

  const deduped = []
  const seenHosts = new Set()
  for (const offer of filtered) {
    const hostKey = offer.host_id != null ? String(offer.host_id) : `offer-${offer.id}`
    if (seenHosts.has(hostKey)) continue
    seenHosts.add(hostKey)
    deduped.push(offer)
  }
  return deduped
}

function parseOfferOptions(flags) {
  const gpuRaw = typeof flags.gpu === 'string' ? flags.gpu : ''
  const gpuNames = gpuRaw
    ? gpuRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : ['RTX 3090', 'RTX 4090']
  const excludeRaw = flags['exclude-region']
  const excludeRegions =
    excludeRaw === ''
      ? []
      : typeof excludeRaw === 'string'
        ? excludeRaw
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : ['CN']
  return {
    gpuNames,
    maxDph: Number(flags['max-dph'] ?? 0.4),
    minInet: Number(flags['min-inet'] ?? 1200),
    minVramGb: Number(flags['min-vram'] ?? 23),
    minDiskGb: Math.max(20, Number(flags.disk ?? 60)),
    minReliability: Number(flags['min-rel'] ?? 0.98),
    excludeRegions,
  }
}

async function fetchOfferCandidates(api, apiKey, flags) {
  const opts = parseOfferOptions(flags)
  const query = {
    verified: { eq: true },
    rentable: { eq: true },
    rented: { eq: false },
    num_gpus: { eq: 1 },
    gpu_ram: { gte: Math.max(12, opts.minVramGb) * 1024 - 1024 },
    disk_space: { gte: opts.minDiskGb },
    allocated_storage: opts.minDiskGb,
    inet_down: { gte: opts.minInet },
    dph_total: { lte: opts.maxDph },
    cuda_max_good: { gte: 12.1 },
    type: 'on-demand',
    order: [['dph_total', 'asc']],
    limit: 60,
  }
  if (opts.gpuNames.length > 0) {
    query.gpu_name = { in: opts.gpuNames }
  }
  const res = await api.searchBundles({ body: query, apiKey })
  return filterAndRankOffers(res?.offers, opts)
}

async function cmdOffers(api, apiKey, flags) {
  const candidates = await fetchOfferCandidates(api, apiKey, flags)
  const limit = Math.max(1, Number(flags.limit ?? 10))
  console.log(
    JSON.stringify(
      candidates.slice(0, limit).map((o) => ({
        id: o.id,
        gpu: o.gpu_name,
        dph: Number(Number(o.dph_total).toFixed(4)),
        rel: Number(Number(o.reliability2 ?? o.reliability ?? 0).toFixed(3)),
        inetMbps: Math.round(Number(o.inet_down ?? 0)),
        diskGb: Math.round(Number(o.disk_space ?? 0)),
        loc: o.geolocation ?? '',
      })),
      null,
      2,
    ),
  )
}

export function parseCliArgs(argv) {
  const [command = 'help', ...rest] = argv
  const flags = { upload: [], env: [] }
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]
    if (!token.startsWith('--')) continue
    const key = token.slice(2)
    const next = rest[i + 1]
    const isBool = !next || next.startsWith('--')
    if (key === 'upload' || key === 'env') {
      if (!isBool) {
        flags[key].push(next)
        i++
      }
      continue
    }
    if (isBool) {
      flags[key] = true
    } else {
      flags[key] = next
      i++
    }
  }
  return { command, flags }
}

async function cmdBalance(api, apiKey) {
  const user = await api.getCurrentUser({ apiKey })
  const guard = checkBalanceGuard(user, { minBalanceUsd: 0.2 })
  const list = await api.listInstances({ apiKey })
  const instances = Array.isArray(list?.instances) ? list.instances : []
  console.log(
    JSON.stringify(
      {
        balance: user?.balance ?? null,
        credit: user?.credit ?? null,
        canPay: user?.can_pay ?? null,
        effectiveUsd: guard.effectiveUsd,
        readyToProvision: guard.ok,
        activeInstances: instances.map((x) => ({
          id: x.id,
          status: instanceStateOf(x),
          gpu: x.gpu_name,
          dph: x.dph_total,
          label: x.label,
        })),
      },
      null,
      2,
    ),
  )
}

async function waitForSshReady(session, { timeoutSec = 180 } = {}) {
  const deadline = Date.now() + Math.max(30, Number(timeoutSec) || 180) * 1000
  let attempt = 0
  let lastError = null
  while (Date.now() < deadline) {
    attempt++
    try {
      const res = await sshExec(session, 'echo READY', { timeoutMs: 20000, maxAttempts: 1 })
      if (res.stdout.toString('utf8').includes('READY')) return true
    } catch (err) {
      lastError = err
      const retryable =
        Boolean(err?.retryable) ||
        isRetryableSshFailure(err?.stderr ?? err?.message, err?.code ?? 1)
      if (!retryable) throw err
    }
    const delayMs = Math.min(10000, 1500 + attempt * 1000)
    await new Promise((r) => setTimeout(r, delayMs))
  }
  throw new Error(`SSH 在 ${timeoutSec}s 内未就绪：${lastError?.message ?? '连接关闭'}`)
}

async function provisionCandidate({ api, apiKey, flags, stateDir, jobId, candidate, startCredit }) {
  const askId = Number(candidate.id)
  const keyDir = join(stateDir, 'keys', jobId)
  const key = await generateSshKey({ dir: keyDir, label: `vast-exp-${jobId}` })
  const diskGb = Math.max(20, Number(flags.disk ?? 60))
  const image = String(flags.image ?? 'pytorch/pytorch:2.6.0-cuda12.4-cudnn9-runtime')
  const maxBudgetUsd = Number(flags['max-budget'] ?? 1.5)
  const maxMinutes = Number(flags['max-minutes'] ?? 60)
  const warmupMin = Number(flags['warmup-min'] ?? 8)
  const maxIdleGpuMin = Number(flags['max-idle-gpu-min'] ?? 10)
  const maxOomHits = Number(flags['max-oom-hits'] ?? 5)

  let created
  try {
    created = await api.createInstance({
      askId,
      apiKey,
      body: {
        client_id: 'me',
        image,
        disk: diskGb,
        runtype: 'ssh',
        ssh_key: key.publicKey,
        label: `exp-${jobId}`.slice(0, 64),
        env: {
          HF_HOME: REMOTE_CACHE_ROOT,
          HF_HUB_CACHE: `${REMOTE_CACHE_ROOT}/hub`,
          AIGC_VIDEO_CACHE_DIR: REMOTE_CACHE_ROOT,
          HF_XET_HIGH_PERFORMANCE: '1',
        },
      },
    })
  } catch (err) {
    await removeSshKey(key.keyPath)
    throw err
  }
  const instanceId = instanceIdOf(created)
  if (!instanceId) {
    await removeSshKey(key.keyPath)
    throw new Error(`创建实例失败，未返回 instanceId: ${JSON.stringify(created).slice(0, 200)}`)
  }

  const session = {
    jobId,
    instanceId,
    askId,
    image,
    diskGb,
    keyPath: key.keyPath,
    sshHost: '',
    sshPort: 0,
    resolvedIp: null,
    gpuName: String(candidate.gpu_name ?? ''),
    dphTotal: Number(candidate.dph_total ?? flags.dph ?? 0) || 0,
    startCredit: Number.isFinite(Number(startCredit)) ? Number(startCredit) : null,
    maxBudgetUsd,
    maxMinutes,
    warmupMin,
    maxIdleGpuMin,
    maxOomHits,
    idleSinceMs: null,
    gpuSamples: { active: 0, idle: 0 },
    oomHits: 0,
    lastCacheKb: 0,
    stopReason: '',
    startedAtMs: Date.now(),
    logOffset: 0,
    remoteDir: `${REMOTE_EXP_ROOT}/${jobId}`,
  }
  await saveSession(stateDir, jobId, session)

  // 一旦拿到 instanceId，任何就绪阶段异常都必须立即销毁实例防孤儿空烧
  try {
    // 修复 A-E4：PUT /asks/ 里的 ssh_key 在部分主机上不会生效，建机后强制补 POST /instances/{id}/ssh/。
    await api.attachSshKey({ id: instanceId, publicKey: key.publicKey, apiKey })

    const deadline = Date.now() + Number(flags['boot-timeout-sec'] ?? 300) * 1000
    while (Date.now() < deadline) {
      const info = await api.getInstance({ id: instanceId, apiKey })
      const st = instanceStateOf(info)
      if (VAST_DEAD_STATES.includes(st)) {
        throw new Error(`实例 ${instanceId} 启动失败，状态=${st}`)
      }
      const ssh = sshInfoOf(info)
      if (VAST_RUNNING_STATES.includes(st) && ssh) {
        const meta = unwrapInstance(info) ?? {}
        session.sshHost = ssh.host
        session.sshPort = ssh.port
        session.gpuName = String(meta.gpu_name ?? session.gpuName ?? '')
        session.dphTotal = Number(meta.dph_total ?? session.dphTotal) || session.dphTotal
        const dns = await resolveVastHost(ssh.host)
        session.resolvedIp = dns.resolvedIp
        await saveSession(stateDir, jobId, session)

        // 把容器内 sshd 启动等待也收口到 provision，失败立刻销毁并支持自动切换下一台候选机
        await waitForSshReady(session, { timeoutSec: Number(flags['ssh-timeout-sec'] ?? 180) })

        await appendLedgerEntry(stateDir, {
          event: 'provision',
          jobId,
          instanceId,
          gpu: session.gpuName,
          dphTotal: session.dphTotal,
          elapsedMinutes: 0,
          estimatedUsd: 0,
          gpuActiveSamples: 0,
          gpuIdleSamples: 0,
        })
        console.log(
          JSON.stringify(
            {
              ok: true,
              instanceId,
              askId,
              gpu: session.gpuName,
              dphTotal: session.dphTotal,
              sshHost: ssh.host,
              resolvedIp: dns.resolvedIp,
              sshPort: ssh.port,
              dnsSource: dns.source,
            },
            null,
            2,
          ),
        )
        return session
      }
      await new Promise((r) => setTimeout(r, 5000))
    }
    throw new Error(`等待实例 ${instanceId} 就绪超时`)
  } catch (err) {
    console.error(`[vast-exp] 实例 ${instanceId} 就绪失败，立即销毁防空烧：${err.message}`)
    await api.destroyInstance({ id: instanceId, apiKey }).catch(() => {})
    await removeSshKey(key.keyPath).catch(() => {})
    const failBudget = evaluateBudgetGuard({
      startedAtMs: session.startedAtMs,
      dphTotal: session.dphTotal,
      maxBudgetUsd: 0,
      maxMinutes: 0,
    })
    await appendLedgerEntry(stateDir, {
      event: 'destroy',
      jobId,
      instanceId,
      gpu: session.gpuName ?? '',
      dphTotal: session.dphTotal,
      elapsedMinutes: failBudget.elapsedMinutes,
      estimatedUsd: failBudget.estimatedUsd,
      gpuActiveSamples: 0,
      gpuIdleSamples: 0,
      stopReason: 'provision_failed',
    }).catch(() => {})
    throw err
  }
}

async function cmdProvision(api, apiKey, flags, stateDir) {
  const jobId = sanitizeJobId(flags.job)
  const minBalanceUsd = Number(flags['min-balance'] ?? 0.2)
  const user = await api.getCurrentUser({ apiKey })
  const balanceCheck = checkBalanceGuard(user, { minBalanceUsd })
  if (!balanceCheck.ok) throw new Error(balanceCheck.reason)

  const existing = await api.listInstances({ apiKey })
  const concurrencyCheck = checkConcurrencyGuard(existing?.instances, {
    maxActiveInstances: Math.max(1, Number(flags['max-active-instances'] ?? 1)),
    allowConcurrent: Boolean(flags['allow-concurrent']),
  })
  if (!concurrencyCheck.ok) throw new Error(concurrencyCheck.reason)

  const explicitAskId = Number(flags['ask-id'])
  let candidates
  if (Number.isFinite(explicitAskId) && explicitAskId > 0) {
    candidates = [{ id: explicitAskId, gpu_name: '', dph_total: Number(flags.dph ?? 0) }]
  } else {
    const maxCandidates = Math.max(1, Number(flags['max-candidates'] ?? 3))
    const ranked = await fetchOfferCandidates(api, apiKey, flags)
    if (ranked.length === 0) {
      throw new Error('未找到符合条件（--gpu / --max-dph / --min-inet / --disk）的 Vast 库存')
    }
    candidates = ranked.slice(0, maxCandidates)
  }

  let lastError = null
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]
    try {
      return await provisionCandidate({
        api,
        apiKey,
        flags,
        stateDir,
        jobId,
        candidate,
        startCredit: user?.credit,
      })
    } catch (err) {
      lastError = err
      if (i + 1 < candidates.length) {
        console.error(
          `[vast-exp] 候选 ${candidate.id}（${candidate.gpu_name || 'GPU'}）失败，尝试下一台（${i + 2}/${candidates.length}）：${err.message}`,
        )
      }
    }
  }
  throw lastError ?? new Error('建机失败')
}

async function cmdSubmit(flags, stateDir) {
  const jobId = sanitizeJobId(flags.job)
  const session = await loadSession(stateDir, jobId)
  const localScript = flags.script ? resolve(flags.script) : ''
  if (!localScript || !existsSync(localScript)) {
    throw new Error(`找不到本地脚本：${flags.script ?? '(未提供 --script)'}`)
  }

  // 重新确认 DoH 解析（防止会话中途 IP 变化）
  if (!session.resolvedIp && session.sshHost) {
    const dns = await resolveVastHost(session.sshHost)
    session.resolvedIp = dns.resolvedIp
    await saveSession(stateDir, jobId, session)
  }

  const entryName = basename(localScript)
  const argsFilePath = flags['args-file'] ? resolve(flags['args-file']) : null
  const argsFileName = argsFilePath ? basename(argsFilePath) : null
  const extraEnv = {}
  for (const pair of flags.env) {
    const idx = pair.indexOf('=')
    if (idx > 0) extraEnv[pair.slice(0, idx)] = pair.slice(idx + 1)
  }

  await sshExec(
    session,
    `mkdir -p ${shellQuote(session.remoteDir)} ${shellQuote(`${session.remoteDir}/artifacts`)}`,
    { maxAttempts: 16 },
  )
  await scpUpload(session, localScript, `${session.remoteDir}/${entryName}`)
  if (argsFilePath) {
    await scpUpload(session, argsFilePath, `${session.remoteDir}/${argsFileName}`)
  }
  for (const extra of flags.upload) {
    const abs = resolve(extra)
    const st = await stat(abs)
    if (!st.isFile()) throw new Error(`--upload 仅支持单个文件（目录请先打包 tar）：${abs}`)
    await scpUpload(session, abs, `${session.remoteDir}/${basename(abs)}`)
  }

  const wrapperLocal = join(stateDir, `${jobId}.wrapper.sh`)
  const wrapperText = buildRemoteWrapperScript({
    jobId,
    remoteDir: session.remoteDir,
    entryName,
    argsFileName,
    extraEnv,
  })
  await writeFile(wrapperLocal, wrapperText, 'utf8')
  await scpUpload(session, wrapperLocal, `${session.remoteDir}/wrapper.sh`)

  const launch = await sshExec(session, buildIdempotentLaunchCommand(session.remoteDir))
  const mode = launch.stdout.toString('utf8').trim()
  console.log(
    JSON.stringify({ ok: true, jobId, remoteDir: session.remoteDir, launch: mode }, null, 2),
  )
  return mode
}

async function cmdStatus(flags, stateDir) {
  const jobId = sanitizeJobId(flags.job)
  const session = await loadSession(stateDir, jobId)
  const offset = Math.max(0, Number(session.logOffset) || 0)

  const probeCmd = [
    `echo "__STATE__"`,
    `cat ${shellQuote(`${session.remoteDir}/state.json`)} 2>/dev/null || echo "{}"`,
    `echo "__GPU__"`,
    `nvidia-smi --query-gpu=memory.used,memory.total,utilization.gpu --format=csv,noheader 2>/dev/null || echo "no-gpu"`,
    `echo "__CACHE__"`,
    `du -sk ${shellQuote(REMOTE_CACHE_ROOT)} 2>/dev/null | cut -f1 || echo "0"`,
    `echo "__LOG__"`,
    `tail -c +${offset + 1} ${shellQuote(`${session.remoteDir}/stdout.log`)} 2>/dev/null || true`,
  ].join('; ')

  const { stdout } = await sshExec(session, probeCmd)
  const markerState = Buffer.from('__STATE__\n')
  const markerGpu = Buffer.from('__GPU__\n')
  const markerCache = Buffer.from('__CACHE__\n')
  const markerLog = Buffer.from('__LOG__\n')

  const idxState = stdout.indexOf(markerState)
  const idxGpu = stdout.indexOf(markerGpu)
  const idxCache = stdout.indexOf(markerCache)
  const idxLog = stdout.indexOf(markerLog)

  let stateJson = {}
  let gpuLine = ''
  let cacheLine = ''
  let logChunk = Buffer.alloc(0)
  if (idxState >= 0 && idxGpu > idxState) {
    const rawState = stdout
      .subarray(idxState + markerState.length, idxGpu)
      .toString('utf8')
      .trim()
    try {
      stateJson = JSON.parse(rawState || '{}')
    } catch {
      stateJson = { raw: rawState }
    }
  }
  if (idxGpu >= 0 && idxCache > idxGpu) {
    gpuLine = stdout
      .subarray(idxGpu + markerGpu.length, idxCache)
      .toString('utf8')
      .trim()
  } else if (idxGpu >= 0 && idxLog > idxGpu) {
    gpuLine = stdout
      .subarray(idxGpu + markerGpu.length, idxLog)
      .toString('utf8')
      .trim()
  }
  if (idxCache >= 0 && idxLog > idxCache) {
    cacheLine = stdout
      .subarray(idxCache + markerCache.length, idxLog)
      .toString('utf8')
      .trim()
  }
  if (idxLog >= 0) {
    logChunk = stdout.subarray(idxLog + markerLog.length)
  }

  const delta = advanceLogOffset(offset, logChunk)
  session.logOffset = delta.nextOffset

  const cacheKb = parseCacheKb(cacheLine)
  const prevCacheKb = Math.max(0, Number(session.lastCacheKb) || 0)
  const cacheGrowing = cacheKb !== null && cacheKb > prevCacheKb
  if (cacheKb !== null) session.lastCacheKb = cacheKb

  const gpuMetrics = parseGpuMetrics(gpuLine)
  const idleGuard = evaluateIdleGuard({
    startedAtMs: session.startedAtMs,
    gpuMetrics,
    prevIdleSinceMs: session.idleSinceMs ?? null,
    prevSamples: session.gpuSamples ?? { active: 0, idle: 0 },
    warmupMin: session.warmupMin ?? 8,
    maxIdleGpuMin: session.maxIdleGpuMin ?? 10,
    activityDetected: cacheGrowing || delta.bytesRead > 0,
  })
  session.idleSinceMs = idleGuard.idleSinceMs
  session.gpuSamples = idleGuard.samples

  const oomGuard = evaluateOomGuard({
    prevHits: session.oomHits ?? 0,
    newLogText: delta.text,
    maxOomHits: session.maxOomHits ?? 5,
  })
  session.oomHits = oomGuard.totalHits

  const guard = evaluateBudgetGuard({
    startedAtMs: session.startedAtMs,
    dphTotal: session.dphTotal,
    maxBudgetUsd: session.maxBudgetUsd,
    maxMinutes: session.maxMinutes,
  })

  const abortGuard = guard.stop
    ? guard
    : idleGuard.stop
      ? idleGuard
      : oomGuard.stop
        ? oomGuard
        : null
  if (abortGuard && !session.stopReason) {
    session.stopReason = abortGuard.reason
  }
  await saveSession(stateDir, jobId, session)

  const report = {
    jobId,
    instanceId: session.instanceId,
    state: stateJson,
    gpu: gpuLine,
    gpuMetrics,
    budget: guard,
    idleGuard,
    oomGuard,
    abort: abortGuard,
    logOffset: delta.nextOffset,
    newLogBytes: delta.bytesRead,
    newLog: delta.text,
  }
  console.log(JSON.stringify(report, null, 2))
  return report
}

async function cmdPull(flags, stateDir) {
  const jobId = sanitizeJobId(flags.job)
  const session = await loadSession(stateDir, jobId)
  const outDir = resolve(flags.out || join(stateDir, 'artifacts', jobId))
  await scpDownloadDir(session, `${session.remoteDir}/artifacts`, outDir)
  // 同步拉取 state.json 与 stdout.log 方便复盘
  await scpDownloadDir(session, `${session.remoteDir}/state.json`, outDir).catch(() => {})
  await scpDownloadDir(session, `${session.remoteDir}/stdout.log`, outDir).catch(() => {})
  console.log(JSON.stringify({ ok: true, jobId, outDir }, null, 2))
  return outDir
}

async function cmdKill(flags, stateDir) {
  const jobId = sanitizeJobId(flags.job)
  const session = await loadSession(stateDir, jobId)
  const dir = shellQuote(session.remoteDir)
  // 按 PGID 终止进程组，绝不使用会自杀的 pkill -f
  const killCmd = [
    `if [ -f ${dir}/state.json ]; then`,
    `  pgid=$(sed -n 's/.*"pgid":\\([0-9][0-9]*\\).*/\\1/p' ${dir}/state.json | head -n1);`,
    `  if [ -n "$pgid" ] && [ "$pgid" -gt 1 ]; then`,
    `    kill -TERM -- -"$pgid" 2>/dev/null || true;`,
    `    sleep 2;`,
    `    kill -KILL -- -"$pgid" 2>/dev/null || true;`,
    `    echo "KILLED pgid=$pgid";`,
    `  else echo "NO_PGID"; fi;`,
    `else echo "NO_STATE"; fi`,
  ].join(' ')
  const res = await sshExec(session, killCmd)
  console.log(
    JSON.stringify({ ok: true, jobId, result: res.stdout.toString('utf8').trim() }, null, 2),
  )
}

async function cmdDestroy(api, apiKey, flags, stateDir) {
  const jobId = sanitizeJobId(flags.job)
  const session = await loadSession(stateDir, jobId)
  if (!flags['skip-pull'] && flags.out) {
    await cmdPull(flags, stateDir).catch((err) => {
      console.error(`[vast-exp] 销毁前拉取产物失败（继续销毁止损）：${err.message}`)
    })
  }
  await api.destroyInstance({ id: session.instanceId, apiKey })
  await removeSshKey(session.keyPath)
  let actualChargedUsd = null
  if (Number.isFinite(Number(session.startCredit))) {
    const endUser = await api.getCurrentUser({ apiKey }).catch(() => null)
    const endCredit = Number(endUser?.credit)
    if (Number.isFinite(endCredit)) {
      actualChargedUsd = Math.max(0, Number((Number(session.startCredit) - endCredit).toFixed(4)))
    }
  }
  const finalBudget = evaluateBudgetGuard({
    startedAtMs: session.startedAtMs,
    dphTotal: session.dphTotal,
    maxBudgetUsd: 0,
    maxMinutes: 0,
  })
  await appendLedgerEntry(stateDir, {
    event: 'destroy',
    jobId,
    instanceId: session.instanceId,
    gpu: session.gpuName ?? '',
    dphTotal: session.dphTotal,
    elapsedMinutes: finalBudget.elapsedMinutes,
    estimatedUsd: finalBudget.estimatedUsd,
    actualChargedUsd,
    gpuActiveSamples: session.gpuSamples?.active ?? 0,
    gpuIdleSamples: session.gpuSamples?.idle ?? 0,
    stopReason: session.stopReason || flags.reason || 'completed',
  })
  console.log(
    JSON.stringify(
      {
        ok: true,
        jobId,
        destroyedInstanceId: session.instanceId,
        elapsedMinutes: finalBudget.elapsedMinutes,
        estimatedUsd: finalBudget.estimatedUsd,
        actualChargedUsd,
      },
      null,
      2,
    ),
  )
}

async function cmdReport(stateDir) {
  const path = ledgerFilePath(stateDir)
  const text = existsSync(path) ? await readFile(path, 'utf8') : ''
  console.log(JSON.stringify({ ledgerPath: path, ...summarizeLedger(text) }, null, 2))
}

async function cmdRun(api, apiKey, flags, stateDir) {
  sanitizeJobId(flags.job)
  const pollSec = Math.max(15, Number(flags['poll-sec'] ?? 30))
  await cmdProvision(api, apiKey, flags, stateDir)
  try {
    await cmdSubmit(flags, stateDir)
    while (true) {
      await new Promise((r) => setTimeout(r, pollSec * 1000))
      const report = await cmdStatus(flags, stateDir)
      const st = report?.state?.status
      if (st === 'done' || st === 'failed' || st === 'locked') {
        break
      }
      if (report?.abort?.stop) {
        console.error(`[vast-exp] 触发硬止损（${report.abort.reason}）：${report.abort.message}`)
        await cmdKill(flags, stateDir).catch(() => {})
        break
      }
    }
  } finally {
    await cmdDestroy(api, apiKey, flags, stateDir).catch((err) => {
      console.error(`[vast-exp] 销毁实例失败，请立即在 Vast 控制台手动清理：${err.message}`)
    })
  }
}

async function main(argv = process.argv.slice(2)) {
  const { command, flags } = parseCliArgs(argv)
  const stateDir = resolve(
    flags['state-dir'] || process.env.VAST_EXP_STATE_DIR || DEFAULT_STATE_DIR,
  )

  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(
      [
        '用法: node tools/vast-exp.mjs <balance|offers|provision|submit|status|pull|kill|destroy|run|report> [options]',
        '  balance   查询账户余额与当前活跃实例（支持自动读取 .env 中 VAST_API_KEY）',
        '  offers    [--gpu "RTX 3090,RTX 4090"] [--max-dph 0.4] [--min-inet 1200] [--min-vram 23] [--disk 60] [--exclude-region CN]',
        '  provision --job <id> [--ask-id <offerId> | --gpu ... --max-dph ...] [--image ...] [--disk 60] [--max-budget 1.5] [--max-minutes 60] [--max-idle-gpu-min 10] [--max-oom-hits 5] [--allow-concurrent]',
        '  submit    --job <id> --script <file> [--args-file <json>] [--upload <file> ...] [--env K=V ...]',
        '  status    --job <id>',
        '  pull      --job <id> --out <dir>',
        '  kill      --job <id>',
        '  destroy   --job <id> [--out <dir>] [--skip-pull]',
        '  run       一站式实例即焚（provision 含 SSH 就绪与失败兜底销毁 → submit → status 轮询与止损 → pull → destroy）',
        '  report    汇总本地成本与 GPU 利用率账本（.tmp/vast-exp/ledger.jsonl）',
        '',
        '模式选择（冷启动盈亏平衡）：',
        '  - 迭代调试（两轮间隔 <8 分钟）：provision 一次 → 反复 submit 复用 /workspace/hf-cache → 调通后 pull + destroy',
        '  - 批量/长跑（离线已验通脚本）：打包参数矩阵走 run 一站式跑完即焚',
        '  - 上机前必先本地通过语法/单测/依赖检查，不把付费 GPU 当语法调试器',
      ].join('\n'),
    )
    return 0
  }

  const api = createVastApi()
  if (command === 'balance') {
    await cmdBalance(api, getApiKey(flags))
  } else if (command === 'offers') {
    await cmdOffers(api, getApiKey(flags), flags)
  } else if (command === 'provision') {
    await cmdProvision(api, getApiKey(flags), flags, stateDir)
  } else if (command === 'submit') {
    await cmdSubmit(flags, stateDir)
  } else if (command === 'status') {
    await cmdStatus(flags, stateDir)
  } else if (command === 'pull') {
    await cmdPull(flags, stateDir)
  } else if (command === 'kill') {
    await cmdKill(flags, stateDir)
  } else if (command === 'destroy') {
    await cmdDestroy(api, getApiKey(flags), flags, stateDir)
  } else if (command === 'run') {
    await cmdRun(api, getApiKey(flags), flags, stateDir)
  } else if (command === 'report') {
    await cmdReport(stateDir)
  } else {
    throw new Error(`未知子命令：${command}`)
  }
  return 0
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  main().catch((err) => {
    console.error(`[vast-exp] 失败：${err?.message ?? err}`)
    process.exit(1)
  })
}

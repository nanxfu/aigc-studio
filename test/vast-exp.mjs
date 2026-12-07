#!/usr/bin/env node
/**
 * 统一远端实验 Runner（tools/vast-exp.mjs）离线单测。
 *
 * 覆盖：
 *  - DoH 解析与污染 IP 过滤（Facebook/Twitter 假 IP 自动过滤，放行真实 AWS IP）；
 *  - SSH / SCP 参数组装（DoH 命中时注入 Hostname + HostKeyAlias）；
 *  - 可重试 SSH 错误识别与退避重试；
 *  - Buffer 字节偏移推进（含 \r 进度条与多字节 UTF-8 中文不越界）；
 *  - 余额预检与预算/时长硬止损；
 *  - 远端 wrapper 脚本生成（统一缓存目录、flock 互斥锁、原子 state.json）与 setsid 幂等启动命令。
 *
 * 运行：node test/vast-exp.mjs
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { unwrapInstance } from '../server/providers/vast-api.js'
import {
  advanceLogOffset,
  buildIdempotentLaunchCommand,
  buildRemoteWrapperScript,
  buildScpBaseArgs,
  buildSshBaseArgs,
  checkBalanceGuard,
  checkConcurrencyGuard,
  countOomHits,
  evaluateBudgetGuard,
  evaluateIdleGuard,
  evaluateOomGuard,
  filterAndRankOffers,
  getApiKey,
  isPollutedIp,
  isRetryableSshFailure,
  isValidIpv4,
  parseCacheKb,
  parseCliArgs,
  parseGpuMetrics,
  readDotEnvKey,
  resolveVastHost,
  sanitizeJobId,
  summarizeLedger,
  withSshRetry,
} from '../tools/vast-exp.mjs'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()

await check('isValidIpv4 与 isPollutedIp 过滤已知 DNS 污染段与私网段', () => {
  assert.equal(isValidIpv4('3.222.113.240'), true)
  assert.equal(isValidIpv4('999.1.1.1'), false)
  assert.equal(isValidIpv4('ssh2.vast.ai'), false)

  // 真实 Vast AWS 网关 IP
  assert.equal(isPollutedIp('3.222.113.240'), false)
  // 日志中实际命中的污染 IP（Facebook / Twitter）
  assert.equal(isPollutedIp('31.13.88.169'), true)
  assert.equal(isPollutedIp('69.63.176.15'), true)
  assert.equal(isPollutedIp('179.60.193.9'), true)
  assert.equal(isPollutedIp('127.0.0.1'), true)
  assert.equal(isPollutedIp('172.16.0.1'), true)
})

await check('resolveVastHost 通过 DoH 跳过污染结果并返回真实 AWS IP', async () => {
  const calls = []
  const fakeFetch = async (url) => {
    calls.push(url)
    if (calls.length === 1) {
      return {
        ok: true,
        async json() {
          return {
            Answer: [
              { type: 1, data: '31.13.88.169' },
              { type: 1, data: '69.63.176.15' },
            ],
          }
        },
      }
    }
    return {
      ok: true,
      async json() {
        return {
          Answer: [
            { type: 5, data: 'alias.vast.ai.' },
            { type: 1, data: '3.222.113.240' },
          ],
        }
      },
    }
  }

  const res = await resolveVastHost('ssh2.vast.ai', {
    dohUrls: ['https://doh1.test/dns', 'https://doh2.test/dns'],
    fetchImpl: fakeFetch,
  })
  assert.equal(res.resolvedIp, '3.222.113.240')
  assert.equal(res.source, 'https://doh2.test/dns')
  assert.equal(calls.length, 2)

  const literal = await resolveVastHost('203.0.113.7', { fetchImpl: fakeFetch })
  assert.equal(literal.resolvedIp, '203.0.113.7')
  assert.equal(literal.source, 'literal')
})

await check(
  'buildSshBaseArgs / buildScpBaseArgs 在 DoH 命中时注入 Hostname 与 HostKeyAlias',
  () => {
    const sshArgs = buildSshBaseArgs({
      keyPath: '/tmp/id_ed25519',
      host: 'ssh2.vast.ai',
      resolvedIp: '3.222.113.240',
      port: 12345,
    })
    assert.ok(sshArgs.includes('-p'))
    assert.ok(sshArgs.includes('12345'))
    assert.ok(sshArgs.includes('Hostname=3.222.113.240'))
    assert.ok(sshArgs.includes('HostKeyAlias=ssh2.vast.ai'))

    const scpArgs = buildScpBaseArgs({
      keyPath: '/tmp/id_ed25519',
      host: 'ssh2.vast.ai',
      resolvedIp: '3.222.113.240',
      port: 12345,
    })
    assert.ok(scpArgs.includes('-P'))
    assert.ok(scpArgs.includes('Hostname=3.222.113.240'))
    assert.ok(scpArgs.includes('HostKeyAlias=ssh2.vast.ai'))
  },
)

await check('withSshRetry 只对可重试 SSH 瞬态错误做指数退避重试', async () => {
  assert.equal(
    isRetryableSshFailure('kex_exchange_identification: Connection closed by remote host', 255),
    true,
  )
  assert.equal(isRetryableSshFailure('Permission denied (publickey).', 255), true)
  assert.equal(isRetryableSshFailure('', 255), true)
  assert.equal(isRetryableSshFailure('scp: Connection closed', 255), true)
  assert.equal(isRetryableSshFailure('No such file or directory', 1), false)

  const delays = []
  let attempts = 0
  const result = await withSshRetry(
    async () => {
      attempts++
      if (attempts < 3) {
        const err = new Error('kex_exchange_identification: Connection closed')
        err.code = 255
        err.stderr = err.message
        throw err
      }
      return 'ok'
    },
    {
      maxAttempts: 5,
      baseDelayMs: 100,
      sleep: async (ms) => {
        delays.push(ms)
      },
    },
  )
  assert.equal(result, 'ok')
  assert.equal(attempts, 3)
  assert.equal(delays.length, 2)
  assert.ok(delays[1] > delays[0])
})

await check('advanceLogOffset 按 Buffer 字节数推进，不受 \\r 与多字节中文影响', () => {
  const chunk = Buffer.from('进度 50%\r进度 100%\n', 'utf8')
  const step1 = advanceLogOffset(0, chunk)
  // 字符串长度是 14，但 UTF-8 字节长度是 22；必须按字节推进
  assert.equal(step1.bytesRead, chunk.length)
  assert.equal(step1.nextOffset, chunk.length)
  assert.notEqual(step1.nextOffset, step1.text.length)

  const chunk2 = Buffer.from('done\n', 'utf8')
  const step2 = advanceLogOffset(step1.nextOffset, chunk2)
  assert.equal(step2.nextOffset, chunk.length + chunk2.length)
})

await check('checkBalanceGuard 与 evaluateBudgetGuard 准确拦截欠费与超支/超时', () => {
  const broke = checkBalanceGuard({ balance: -0.0702, credit: 0, can_pay: false })
  assert.equal(broke.ok, false)
  assert.match(broke.reason, /余额不足/)

  const ok = checkBalanceGuard({ balance: 5.0, credit: 0, can_pay: true })
  assert.equal(ok.ok, true)

  const overBudget = evaluateBudgetGuard({
    startedAtMs: 0,
    dphTotal: 0.5,
    maxBudgetUsd: 1.0,
    maxMinutes: 180,
    nowMs: 2.1 * 3600 * 1000,
  })
  assert.equal(overBudget.stop, true)
  assert.equal(overBudget.reason, 'budget_exceeded')

  const overTime = evaluateBudgetGuard({
    startedAtMs: 0,
    dphTotal: 0.1,
    maxBudgetUsd: 5.0,
    maxMinutes: 30,
    nowMs: 31 * 60 * 1000,
  })
  assert.equal(overTime.stop, true)
  assert.equal(overTime.reason, 'time_exceeded')
})

await check(
  'buildRemoteWrapperScript 与 buildIdempotentLaunchCommand 含统一缓存、flock 与三流重定向',
  () => {
    const wrapper = buildRemoteWrapperScript({
      jobId: 'probe-biglust',
      remoteDir: '/workspace/exp/probe-biglust',
      entryName: 'probe.py',
      argsFileName: 'args.json',
      extraEnv: { TEST_FLAG: '1' },
    })
    assert.match(wrapper, /export HF_HOME='\/workspace\/hf-cache'/)
    assert.match(wrapper, /export AIGC_VIDEO_CACHE_DIR='\/workspace\/hf-cache'/)
    assert.match(wrapper, /flock -n 9/)
    assert.match(wrapper, /mv -f "\$tmp" "\$STATE_FILE"/)
    assert.match(wrapper, /python3 -u '\/workspace\/exp\/probe-biglust\/probe\.py'/)

    const launch = buildIdempotentLaunchCommand('/workspace/exp/probe-biglust')
    assert.match(launch, /setsid bash/)
    assert.match(launch, /<\/dev\/null >\/dev\/null 2>&1 &/)
    assert.match(launch, /ALREADY_RUNNING/)
  },
)

await check('parseCliArgs 与 sanitizeJobId 正确解析多值参数与非法字符', () => {
  const parsed = parseCliArgs([
    'submit',
    '--job',
    'exp 01/test',
    '--script',
    'a.py',
    '--upload',
    'f1.json',
    '--upload',
    'f2.json',
    '--env',
    'A=1',
    '--skip-pull',
  ])
  assert.equal(parsed.command, 'submit')
  assert.equal(sanitizeJobId(parsed.flags.job), 'exp-01-test')
  assert.deepEqual(parsed.flags.upload, ['f1.json', 'f2.json'])
  assert.deepEqual(parsed.flags.env, ['A=1'])
  assert.equal(parsed.flags['skip-pull'], true)
})

await check('checkConcurrencyGuard 默认拦截多机并发，放行终态实例与显式并机', () => {
  const blocked = checkConcurrencyGuard([
    {
      id: 64457813,
      actual_status: 'running',
      label: 'aigc-tag-probe',
      gpu_name: 'RTX 3090',
      dph_total: 0.307,
    },
  ])
  assert.equal(blocked.ok, false)
  assert.match(blocked.reason, /64457813/)

  const onlyDead = checkConcurrencyGuard([
    { id: 1, actual_status: 'exited' },
    { id: 2, actual_status: 'destroyed' },
  ])
  assert.equal(onlyDead.ok, true)

  const allowed = checkConcurrencyGuard(
    [{ id: 64457813, actual_status: 'running', gpu_name: 'RTX 3090', dph_total: 0.307 }],
    { allowConcurrent: true },
  )
  assert.equal(allowed.ok, true)
})

await check('parseGpuMetrics 与 evaluateIdleGuard 在宽限期后拦截持续 GPU 0% 空转', () => {
  const m = parseGpuMetrics('11462 MiB, 24564 MiB, 0 %')
  assert.deepEqual(m, { memUsedMb: 11462, memTotalMb: 24564, utilPct: 0 })
  assert.equal(parseGpuMetrics('no-gpu'), null)

  // 冷启动 3 分钟内（< warmupMin=8）不触发空转熔断
  const warmup = evaluateIdleGuard({
    startedAtMs: 0,
    gpuMetrics: { memUsedMb: 0, memTotalMb: 24564, utilPct: 0 },
    warmupMin: 8,
    maxIdleGpuMin: 10,
    nowMs: 3 * 60_000,
  })
  assert.equal(warmup.stop, false)
  assert.equal(warmup.idleSinceMs, null)

  // 宽限期后首次测到 0% 开始计时，未满 10 分钟不熔断
  const t1 = evaluateIdleGuard({
    startedAtMs: 0,
    gpuMetrics: { memUsedMb: 1000, memTotalMb: 24564, utilPct: 0 },
    prevSamples: warmup.samples,
    warmupMin: 8,
    maxIdleGpuMin: 10,
    nowMs: 10 * 60_000,
  })
  assert.equal(t1.stop, false)
  assert.equal(t1.idleSinceMs, 10 * 60_000)

  // 持续 0% 超过 10 分钟触发 gpu_idle_abort
  const t2 = evaluateIdleGuard({
    startedAtMs: 0,
    gpuMetrics: { memUsedMb: 1000, memTotalMb: 24564, utilPct: 1 },
    prevIdleSinceMs: t1.idleSinceMs,
    prevSamples: t1.samples,
    warmupMin: 8,
    maxIdleGpuMin: 10,
    nowMs: 21 * 60_000,
  })
  assert.equal(t2.stop, true)
  assert.equal(t2.reason, 'gpu_idle_abort')

  // 只要 GPU 活跃一次即重置空闲计时
  const active = evaluateIdleGuard({
    startedAtMs: 0,
    gpuMetrics: { memUsedMb: 18000, memTotalMb: 24564, utilPct: 92 },
    prevIdleSinceMs: t1.idleSinceMs,
    prevSamples: t1.samples,
    warmupMin: 8,
    maxIdleGpuMin: 10,
    nowMs: 15 * 60_000,
  })
  assert.equal(active.stop, false)
  assert.equal(active.idleSinceMs, null)

  // 缓存盘或日志在推进时（正在下权重），即使 GPU 0% 也重置空转计时
  const downloading = evaluateIdleGuard({
    startedAtMs: 0,
    gpuMetrics: { memUsedMb: 4, memTotalMb: 24564, utilPct: 0 },
    prevIdleSinceMs: t1.idleSinceMs,
    prevSamples: t1.samples,
    warmupMin: 8,
    maxIdleGpuMin: 10,
    activityDetected: true,
    nowMs: 22 * 60_000,
  })
  assert.equal(downloading.stop, false)
  assert.equal(downloading.idleSinceMs, null)
})

await check('countOomHits 与 evaluateOomGuard 熔断 OOM/CUDA assert 死循环', () => {
  const sample =
    'OOM: 批大小降到 6 重试\nRuntimeError: CUDA out of memory.\nCUDA error: device-side assert triggered'
  assert.equal(countOomHits(sample), 3)

  const g1 = evaluateOomGuard({ prevHits: 0, newLogText: sample, maxOomHits: 5 })
  assert.equal(g1.stop, false)
  assert.equal(g1.totalHits, 3)

  const g2 = evaluateOomGuard({ prevHits: g1.totalHits, newLogText: sample, maxOomHits: 5 })
  assert.equal(g2.stop, true)
  assert.equal(g2.reason, 'oom_loop_abort')
  assert.equal(g2.totalHits, 6)
})

await check('summarizeLedger 按实例聚合成本、耗时与 GPU 活跃占比', () => {
  const jsonl = [
    JSON.stringify({
      ts: '2026-12-07T01:00:00Z',
      event: 'provision',
      jobId: 'tag-probe',
      instanceId: 64457813,
      gpu: 'RTX 3090',
      dphTotal: 0.307,
    }),
    JSON.stringify({
      ts: '2026-12-07T02:00:00Z',
      event: 'destroy',
      jobId: 'tag-probe',
      instanceId: 64457813,
      gpu: 'RTX 3090',
      dphTotal: 0.307,
      elapsedMinutes: 60,
      estimatedUsd: 0.307,
      gpuActiveSamples: 8,
      gpuIdleSamples: 2,
      stopReason: 'completed',
    }),
    JSON.stringify({
      ts: '2026-12-07T03:00:00Z',
      event: 'destroy',
      jobId: 'video-accept',
      instanceId: 64462982,
      gpu: 'RTX 4090',
      dphTotal: 0.407,
      elapsedMinutes: 30,
      estimatedUsd: 0.2035,
      gpuActiveSamples: 1,
      gpuIdleSamples: 9,
      stopReason: 'gpu_idle_abort',
    }),
  ].join('\n')

  const report = summarizeLedger(jsonl)
  assert.equal(report.totalInstances, 2)
  assert.equal(report.totalMinutes, 90)
  assert.equal(report.totalEstimatedUsd, 0.5105)
  assert.equal(report.instances[0].gpuActiveRatio, 0.8)
  assert.equal(report.instances[1].gpuActiveRatio, 0.1)
  assert.equal(report.instances[1].stopReason, 'gpu_idle_abort')
})

await check('readDotEnvKey 与 getApiKey 支持从 .env 自动回退读取 VAST_API_KEY', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vast-exp-env-'))
  try {
    const envPath = join(dir, '.env')
    writeFileSync(envPath, '# comment\nHF_TOKEN=hf_x\nVAST_API_KEY="vast_secret_123"\n', 'utf8')
    assert.equal(readDotEnvKey(envPath, 'VAST_API_KEY'), 'vast_secret_123')
    assert.equal(getApiKey({}, { env: {}, envPath }), 'vast_secret_123')
    assert.equal(getApiKey({}, { env: { VAST_API_KEY: 'from_env' }, envPath }), 'from_env')
    assert.equal(
      getApiKey({ 'api-key': 'from_flag' }, { env: { VAST_API_KEY: 'from_env' }, envPath }),
      'from_flag',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('filterAndRankOffers 过滤限流区与高价盘并按 host_id 去重', () => {
  const ranked = filterAndRankOffers(
    [
      {
        id: 1,
        host_id: 10,
        gpu_name: 'RTX 3090',
        dph_total: 0.15,
        inet_down: 2000,
        gpu_ram: 24576,
        disk_space: 80,
        reliability2: 0.99,
        geolocation: 'Beijing, CN',
      },
      {
        id: 2,
        host_id: 20,
        gpu_name: 'RTX 3090',
        dph_total: 0.25,
        inet_down: 4000,
        gpu_ram: 24576,
        disk_space: 80,
        reliability2: 0.995,
        geolocation: 'Paris, FR',
      },
      {
        id: 3,
        host_id: 20,
        gpu_name: 'RTX 3090',
        dph_total: 0.26,
        inet_down: 4000,
        gpu_ram: 24576,
        disk_space: 80,
        reliability2: 0.995,
        geolocation: 'Paris, FR',
      },
      {
        id: 4,
        host_id: 30,
        gpu_name: 'RTX 3090',
        dph_total: 0.22,
        inet_down: 2500,
        gpu_ram: 24576,
        disk_space: 80,
        reliability2: 0.985,
        geolocation: 'Texas, US',
      },
    ],
    { gpuNames: ['RTX 3090'], maxDph: 0.35, minInet: 1200, minVramGb: 23, minDiskGb: 60 },
  )
  assert.deepEqual(
    ranked.map((x) => x.id),
    [2, 4],
  )
})

await check('parseCacheKb、hf_transfer 自动探测与 unwrapInstance 正确工作', () => {
  assert.equal(parseCacheKb('1048576\t/workspace/hf-cache'), 1048576)
  assert.equal(parseCacheKb('0'), 0)
  assert.equal(parseCacheKb('bad'), null)

  const wrapper = buildRemoteWrapperScript({
    jobId: 'demo',
    remoteDir: '/workspace/exp/demo',
    entryName: 'run.sh',
  })
  assert.ok(wrapper.includes('HF_HUB_ENABLE_HF_TRANSFER=1'))
  assert.equal(
    unwrapInstance({ instances: { gpu_name: 'RTX 3090', dph_total: 0.27 } }).dph_total,
    0.27,
  )
})

summary()

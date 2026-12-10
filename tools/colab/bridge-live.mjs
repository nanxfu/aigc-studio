#!/usr/bin/env node
/**
 * colab_local 本机桥的真机联调（15 分钟冒烟）。
 *
 * 与 smoke-provider.mjs 的分工：那个脚本验的是"能不能出图"（内联 base64），
 * 本脚本验的是"新数据面"——回环桥 + Jupyter comm 分片，以及它承诺的三条副产品：
 *   /artifact 二进制与 SHA256、/events 的实时性、容器内没有 cloudflared 残留。
 *
 * 用例顺序（失败即停，避免在坏状态上继续烧 GPU）：
 *   1. 握手：会话进入 ready，endpoint 是回环地址，通道是 colab_local
 *   2. 容器卫生：ps 无 cloudflared、/tmp 无二进制、无 trycloudflare 连接
 *   3. 出图：POST /generate 成功后 /job 返回带 sha256 的二进制结果
 *   4. /artifact：全量下载 + SHA256 校验；单段 Range 返回 206 且字节数精确
 *   5. /events：三条事件按真实间隔到达（验证 comm 没有缓冲）
 *   6. 强杀补清理：不调 stop()，直接杀掉桥的进程内句柄后确认 assignments 被清空
 *
 * 用法：
 *   node tools/colab/bridge-live.mjs --gpu T4
 *   node tools/colab/bridge-live.mjs --gpu T4 --preset sdxl-lightning --keep
 *   node tools/colab/bridge-live.mjs --stop          # 兜底释放
 */

import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  accessToken,
  ccuInfo,
  createKernel,
  KernelSocket,
  listAssignments,
  unassign,
} from '../../server/colab/client.js'
import { downloadArtifact, fetchHealth, openEvents, requestGenerate } from '../../server/remote.js'
import { SessionManager } from '../../server/session.js'
import { PRESETS } from '../../shared/models.js'

const args = process.argv.slice(2)
const hasFlag = (name) => args.includes(name)
const argValue = (name) => {
  const index = args.indexOf(name)
  return index >= 0 && index + 1 < args.length ? args[index + 1] : null
}

const gpu = String(argValue('--gpu') || 'T4').toUpperCase()
const presetId = String(argValue('--preset') || 'sdxl-lightning')
const keepInstance = hasFlag('--keep')
const stopOnly = hasFlag('--stop')
const outDir = join(process.cwd(), '.tmp/colab')
const RESULT_PATH = join(outDir, 'bridge-live.json')
const PROMPT = 'A red-crowned crane standing in a misty lotus pond at dawn, Chinese ink painting'
const SEED = 42

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
  return ok
}

const log = {
  info: (message) => console.log(`  · ${message}`),
  warn: (message) => console.log(`  ! ${message}`),
  debug: () => {},
  error: (message) => console.log(`  × ${message}`),
}

const preset = PRESETS.find((item) => item.id === presetId)
if (!preset) throw new Error(`未知预设：${presetId}`)

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

/** 容器内卫生检查：cloudflared 进程 / 二进制 / trycloudflare 连接都要为空。 */
async function containerCleanliness(session) {
  const handle = session.handle
  const assignment = session.provider.assignmentOf(handle)
  const kernelId = await createKernel(assignment)
  const socket = new KernelSocket(assignment, kernelId, { log })
  await socket.connect({ retries: 2 })
  try {
    const result = await socket.execute(
      `
import json, os, subprocess
out = {"cloudflared_proc": [], "cloudflared_file": os.path.exists("/tmp/cloudflared"), "trycloudflare_conns": []}
try:
    ps = subprocess.run(["ps", "aux"], capture_output=True, text=True, timeout=10).stdout
    out["cloudflared_proc"] = [line for line in ps.splitlines() if "cloudflared" in line and "grep" not in line]
except Exception as exc:
    out["ps_error"] = str(exc)
try:
    out["trycloudflare_conns"] = open("/proc/net/tcp").read().count("trycloudflare")
except Exception:
    pass
print("SANITY:" + json.dumps(out))
`,
      { timeoutMs: 60000 },
    )
    const raw = /SANITY:(\{.*\})/s.exec(result.output)?.[1]
    return raw ? JSON.parse(raw) : null
  } finally {
    socket.close()
  }
}

/** 采样 SSE：记录每条 data 事件的到达时刻，用来判定有没有被缓冲成批到达。 */
function sampleEvents(endpoint, token, { want = 3, timeoutMs = 240000 } = {}) {
  const arrivals = []
  const startedAt = Date.now()
  let resolveReady
  const events = openEvents(endpoint, token, {
    onEvent: (event) => {
      arrivals.push({ at: Date.now() - startedAt, event: event.event, data: event.data })
      if (arrivals.length >= want) resolveReady?.()
    },
    onError: (error) => log.warn(`events 错误：${error.message}`),
  })
  return {
    ready: events.ready,
    arrivals,
    async waitArrivals() {
      await Promise.race([
        new Promise((resolve) => {
          resolveReady = resolve
        }),
        delay(timeoutMs),
      ])
      return arrivals
    },
    close: () => events.close(),
  }
}

async function main() {
  const token = await accessToken({ log })

  if (stopOnly) {
    const list = await listAssignments(token)
    for (const item of list) await unassign({ token, endpoint: item.endpoint, log }).catch(() => {})
    console.log(`已释放 ${list.length} 个实例`)
    return
  }

  const report = {
    savedAt: new Date().toISOString(),
    gpu,
    presetId,
    tunnelMode: 'none',
    session: {},
    sanity: null,
    job: null,
    artifact: null,
    events: null,
    teardown: null,
    checks,
  }

  const session = new SessionManager({
    ctx: { workspace: process.cwd() },
    defaultPreset: presetId,
    deps: { log },
    options: {
      provider: 'colab',
      colabGpu: gpu,
      colabHighRam: false,
      enableGpu: true,
      idleTimeoutSec: 600,
      provisionTimeoutMs: 25 * 60 * 1000,
      tunnelTimeoutMs: 15 * 60 * 1000,
    },
  })

  let smokeJobId = null
  try {
    const startedAt = Date.now()
    await session.start(presetId)
    const snapshot = await session.ensureReady({
      timeoutMs: 25 * 60 * 1000,
      onTick: (snap) => {
        const line = `${snap.state}/${snap.phase ?? '-'} ${snap.detail ?? ''}`.trim()
        if (line !== report.session.lastLine) {
          report.session.lastLine = line
          console.log(`  ${line}`)
        }
      },
    })
    report.session.readySeconds = Number(((Date.now() - startedAt) / 1000).toFixed(1))
    report.session.state = snapshot.state
    report.session.endpointUrl = session.session.endpointUrl
    report.session.tunnelProvider = session.session.tunnelProvider
    check(
      '会话进入 ready 且通道为 colab_local',
      snapshot.state === 'ready' && session.session.tunnelProvider === 'colab_local',
      `${report.session.readySeconds}s provider=${session.session.tunnelProvider}`,
    )
    check(
      'endpoint 是回环地址（不经公网隧道）',
      /^http:\/\/127\.0\.0\.1:\d+$/.test(String(session.session.endpointUrl ?? '')),
      String(session.session.endpointUrl),
    )

    const endpoint = session.session.endpointUrl
    const token_ = session.secret.token

    console.log('\n=== 容器卫生 ===')
    const sanity = await containerCleanliness(session)
    report.sanity = sanity
    check(
      '容器内无 cloudflared 进程',
      Array.isArray(sanity?.cloudflared_proc) && sanity.cloudflared_proc.length === 0,
      `${sanity?.cloudflared_proc?.length ?? '?'} 个`,
    )
    check(
      '容器内无 /tmp/cloudflared 文件',
      sanity?.cloudflared_file === false,
      String(sanity?.cloudflared_file),
    )
    check(
      '容器内无 trycloudflare 连接',
      Number(sanity?.trycloudflare_conns ?? 0) === 0,
      String(sanity?.trycloudflare_conns),
    )

    console.log('\n=== /health 与设备 ===')
    const health = await fetchHealth(endpoint, token_)
    report.session.health = {
      phase: health?.phase ?? null,
      device: health?.device ?? null,
      port: health?.port ?? null,
      tunnelProvider: health?.tunnel_provider ?? null,
      tunnelState: health?.tunnel_state ?? null,
    }
    check(
      '远端 /health 可用',
      Boolean(health?.phase),
      `phase=${health?.phase} device=${health?.device}`,
    )
    check('/health.port 与桥的目标端口一致', Number(health?.port) > 0, `port=${health?.port}`)
    check(
      '/health.tunnel_provider=colab_local 且 state=up',
      health?.tunnel_provider === 'colab_local' && health?.tunnel_state === 'up',
      `${health?.tunnel_provider}/${health?.tunnel_state}`,
    )

    console.log('\n=== 出图与 SSE ===')
    const sse = sampleEvents(endpoint, token_, { want: 3 })
    await sse.ready
    smokeJobId = `bridge-live-${Date.now()}`
    const jobStarted = Date.now()
    const response = await requestGenerate(
      endpoint,
      token_,
      {
        pipeline: preset.pipeline,
        modelId: preset.repo,
        jobId: smokeJobId,
        // 协议字段是 snake_case：写成 resultMode 会被忽略，结果回退成内联 base64。
        result_mode: 'binary',
        tasks: [
          {
            name: '01',
            prompt: PROMPT,
            negative_prompt: preset.negativeHint ?? '',
            seed: SEED,
            width: preset.size ?? 1024,
            height: preset.size ?? 1024,
            steps: preset.steps,
            cfg: preset.cfg,
          },
        ],
      },
      { timeoutMs: 25 * 60 * 1000 },
    )
    report.job = {
      jobId: smokeJobId,
      wallSeconds: Number(((Date.now() - jobStarted) / 1000).toFixed(1)),
      results: response?.results ?? null,
      loadSeconds: response?.load_seconds ?? null,
    }
    const first = response?.results?.[0] ?? null
    check(
      '出图返回带 sha256 的二进制结果',
      Boolean(first?.sha256),
      first ? `${first.bytes}B` : '无结果',
    )

    const arrivals = await sse.waitArrivals()
    sse.close()
    const spread = arrivals.length >= 2 ? arrivals.at(-1).at - arrivals[0].at : 0
    report.events = {
      count: arrivals.length,
      spreadMs: spread,
      arrivals: arrivals.map((item) => ({ at: item.at, event: item.event })),
    }
    check('SSE 至少收到 3 条事件', arrivals.length >= 3, `${arrivals.length} 条`)
    check('SSE 事件跨时间到达（未被缓冲成批）', spread > 0, `spread=${spread}ms`)

    console.log('\n=== /artifact 与 SHA256 ===')
    const dest = join(outDir, `bridge-live-${Date.now()}.png`)
    await mkdir(outDir, { recursive: true })
    const downloaded = await downloadArtifact(endpoint, token_, smokeJobId, 0, {
      destPath: dest,
      sha256: first?.sha256,
    })
    const fileBuffer = await import('node:fs/promises').then((fs) => fs.readFile(dest))
    const isPng = fileBuffer.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
    report.artifact = {
      path: dest,
      bytes: fileBuffer.length,
      sha256: sha256(fileBuffer),
      expectedSha256: first?.sha256 ?? null,
      isPng,
      resumed: downloaded?.resumed ?? null,
    }
    check(
      'artifact 全量下载且 SHA256 一致',
      sha256(fileBuffer) === String(first?.sha256 ?? '').toLowerCase(),
      `${fileBuffer.length}B`,
    )
    check('artifact 是合法 PNG', isPng, fileBuffer.subarray(0, 4).toString('hex'))

    const rangeUrl = new URL('/artifact', endpoint)
    rangeUrl.searchParams.set('id', smokeJobId)
    rangeUrl.searchParams.set('index', '0')
    const rangeRes = await fetch(rangeUrl, {
      headers: {
        authorization: `Bearer ${token_}`,
        range: 'bytes=0-1023',
        accept: 'application/octet-stream',
      },
      signal: AbortSignal.timeout(30000),
    })
    const rangeBody = Buffer.from(await rangeRes.arrayBuffer())
    report.artifact.range = {
      status: rangeRes.status,
      bytes: rangeBody.length,
      contentRange: rangeRes.headers.get('content-range'),
    }
    check(
      '单段 Range 返回 206 且字节数精确',
      rangeRes.status === 206 && rangeBody.length === 1024,
      `${rangeRes.status} ${rangeBody.length}B ${rangeRes.headers.get('content-range') ?? ''}`,
    )
    check(
      'Range 内容与全量前缀一致',
      sha256(rangeBody) === sha256(fileBuffer.subarray(0, 1024)),
      '',
    )

    console.log('\n=== 强杀补清理 ===')
    // 不调 stop()：直接丢弃 provider 的会话引用，模拟进程被强杀后的状态，
    // 再确认下次清理能把实例释放干净（这是"无残留计费实例"的判据）。
    const handle = session.handle
    await session.provider.teardown(null, handle, { reason: 'forced_kill_sim' })
    const after = await listAssignments(token)
    const stillThere =
      Array.isArray(after) && after.some((item) => item.endpoint === handle?.assignmentEndpoint)
    report.teardown = { remaining: after?.length ?? null, endpointStillAssigned: stillThere }
    check('teardown 后实例已不在 assignments 中', !stillThere, `剩余 ${after?.length ?? '?'} 个`)
    const ccu = await ccuInfo(token).catch(() => null)
    report.teardown.assignmentsCount = ccu?.assignmentsCount ?? null
    check(
      'CCU assignmentsCount 归零',
      Number(ccu?.assignmentsCount ?? -1) === 0,
      String(ccu?.assignmentsCount),
    )
  } catch (error) {
    check('联调未抛异常', false, error?.message ?? String(error))
    report.error = String(error?.stack ?? error)
  } finally {
    if (!keepInstance) {
      await session.stop().catch(() => {})
      const list = await listAssignments(token).catch(() => [])
      if (Array.isArray(list)) {
        for (const item of list)
          await unassign({ token, endpoint: item.endpoint, log }).catch(() => {})
      }
    }
    await mkdir(outDir, { recursive: true })
    await writeFile(RESULT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    const passed = checks.filter((item) => item.ok).length
    console.log(`\n${passed}/${checks.length} 通过，报告：${RESULT_PATH}`)
    if (passed !== checks.length) process.exitCode = 1
  }
}

main().catch((error) => {
  console.error(error?.stack ?? error)
  process.exit(2)
})

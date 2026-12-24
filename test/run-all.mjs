#!/usr/bin/env node
/**
 * 统一测试入口：按分组顺序执行全部离线回归。
 *
 * 用法：
 *   node test/run-all.mjs                  # 等价 --group all（contract + client + host）
 *   node test/run-all.mjs --group client   # 只跑客户端组
 *   node test/run-all.mjs --group worker   # 只跑 Python 端（python test/worker/run.py）
 *   node test/run-all.mjs --jobs 1         # 强制串行（实时透传 stdout/stderr，便于调试）
 *   node test/run-all.mjs --list           # 只打印将要执行的命令
 *
 * 分组（docs/MIGRATION_SPEC.md §9.3）：
 *   contract  契约 + 资产一致性（shared/contract.js 单源、worker/contract.json、模型资产）
 *   client    web 纯逻辑 / 渲染（需要先构建 test/.build/web.test.js，测试内部会自动构建）
 *   host      server 端到端（含新增 standalone-server / llm-client 两个真进程 / 真 HTTP 用例）
 *   worker    Python 执行端（python test/worker/run.py，与原 test/remote/run.py 等价）
 *
 * 约定：
 *  - 默认按 CPU 并发度（上限 8，可用 --jobs / AIGC_TEST_JOBS 覆盖）并行执行独立测试文件；
 *    各用例均使用随机端口（listen(0)）与独立临时目录（mkdtemp），并发模式下缓冲输出，
 *    失败时完整回放 stdout/stderr；--jobs 1 时保持 stdio inherit 实时输出；
 *  - 任一步失败不中断，跑完整组后以非零退出码收尾，并列出失败的步骤；
 *  - live 用例（kaggle-live.mjs / gpu-live.mjs）需要真实 Kaggle/Colab 凭据，不在默认分组内。
 */

import { spawn } from 'node:child_process'
import { availableParallelism, cpus } from 'node:os'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const GUARD_IMPORT_FLAG = `--import=${pathToFileURL(join(TEST_DIR, 'helpers', 'telemetry-guard.mjs')).href}`
const ROOT = dirname(TEST_DIR)

const NODE = 'node'
const PYTHON = 'python'

/**
 * host 组固定条目（server 端到端）。
 *
 * 前两条是新增的真实进程 / 真实 HTTP 测试：
 *  - standalone-server.mjs：spawn server/standalone.js，验证 ready / 401 / Token / 工作区切换 / 静态资源；
 *  - llm-client.mjs：本地 mock SSE 服务验证 server/llm 流式客户端与 invokeLlm 汇总。
 * 最后一条 smoke-image.mjs 是「带真实图片」的 Electron 冒烟：临时工作区放真实 PNG 后
 * 走 SMOKE_CAPTURE，校验 `/api/file` 的图 complete 且 naturalWidth>0（堵住空工作区测试盲区）；
 * 无 Electron 二进制时用例内部 SKIP 并返回 0。
 */
const hostGroup = [
  'electron-refactor.mjs',
  'server-host.mjs',
  'native-bridge-path-safety.mjs',
  'local-gpu-stability.mjs',
  'standalone-server.mjs',
  'events-sse.mjs',
  'workspace-db.mjs',
  'algo-perf-regression.mjs',
  'protocol-v3.mjs',
  'llm-client.mjs',
  'llm-models.mjs',
  'inspirations.mjs',
  'tags-host.mjs',
  'attribution-host.mjs',
  'agent-runtime.mjs',
  'agent-batch.mjs',
  'net-fallback.mjs',
  'host-e2e.mjs',
  'remote-v2.mjs',
  // 阶段 3 E2EE：Host 侧端到端（线上字节是密文）与 Node↔Python 线缆互通。
  'e2ee-host.mjs',
  'e2ee-interop.mjs',
  'mcp-server.mjs',
  'mcp-bridge.mjs',
  'import-host.mjs',
  'settings-host.mjs',
  'ui-state-host.mjs',
  'kaggle-direct.mjs',
  'kaggle-oauth.mjs',
  'colab-oauth.mjs',
  'colab-reliability.mjs',
  'colab-proxy-bridge.mjs',
  'host-log.mjs',
  'host-log-events.mjs',
  'kernel-package.mjs',
  'check-verify-model.mjs',
  'session-pure.mjs',
  'library-atomic.mjs',
  'jobs-wait.mjs',
  'jobs-upgrade.mjs',
  'jobs-provider.mjs',
  'runtime-plans-host.mjs',
  'runtime-environment.mjs',
  'smoke-image.mjs',
  'session-reliability.mjs',
  'session-pending-cleanup.mjs',
  'session-race.mjs',
  'session-restore.mjs',
  'session-worker.mjs',
  'worker-host.mjs',
  // M3.4 本机 GPU：配置 / sd-server 参数 / 协议映射 / 本机桥鉴权与幂等（不启真实 GPU）。
  'local-gpu-runtime.mjs',
  'transfer-rate.mjs',
  'cloud-api.mjs',
  'image-model-catalog.mjs',
  'salad-provider.mjs',
  'cloud-video.mjs',
  'vast-provider.mjs',
  'vast-host-selector.mjs',
  // 资产工坊（M4.2a/b）：复合资产包落盘 / ZIP 导出 / SVG 矢量，与抹除背景 / PBR 的队列链路。
  'host-workshop.mjs',
  'host-workshop-gpu.mjs',
  'host-local-pbr.mjs',
  // 工坊批量流水线（Phase 1.1）：多步算子链的链式推进、失败隔离与预算收尾。
  'workshop-pipeline.mjs',
  // 图生 3D（M4.4a-1）：契约 / 提交期校验 / GLB 校验与落盘 / 截断产物的拒绝分支。
  'host-mesh3d.mjs',
  'host-spatial3dgs.mjs',
  'mesh3d-live-checks.mjs',
  // 3D 游戏级交付后处理（Phase 1.3）：参数校验 + 纯 CPU 减面派生作品落盘与版本树溯源。
  'mesh3d-optimize.mjs',
  // 开源视频（WP4）：Wan 2.2 入队校验 / 双专家 LoRA 家族门控 / Vast 画像 / Worker 能力协商。
  'host-video-native.mjs',
  'game-styles.mjs',
  'lora-loop.mjs',
  'custom-models.mjs',
  'local-gpu-variants.mjs',
  'model-preparation.mjs',
  // 工坊 L2 端侧视觉（M4.2c Phase 2）：下载校验 / 缓存 / 冷却 / 串行推理 / 路由。
  'host-workshop-vision.mjs',
  // 本机端侧模型统一管理：清单、全局目录、旧工作区兼容、下载校验、清理与流式读取。
  'host-local-models.mjs',
  // 开箱即用内置资产定位、智能非 C 盘默认目录、姿势缓存回退与策略 B 后台预热。
  'host-builtin-and-warmup.mjs',
  'host-local-upscale.mjs',
  'update-check.mjs',
  'update-policy.mjs',
  'updater-main.mjs',
  'hot-update-phase1.mjs',
  'hot-update-phase2.mjs',
  'hot-update-phase3.mjs',
  'app-settings-update.mjs',
  'telemetry.mjs',
  'telemetry-reliability.mjs',
  'feedback.mjs',
  // 性能埋点本地账本：写入 / 脱敏 / 聚合 / 滚动归档 / 导出清空 / 路由。
  'traces.mjs',
  'traces-route.mjs',
  'traces-wiring.mjs',
  // 真实浏览器（Edge / Chromium）看板渲染回归；无浏览器时用例内部 SKIP。
  'browser-stats-check.mjs',
  'onboarding-host.mjs',
  'locale-detection.mjs',
  // 补齐此前遗漏的离线主机与调度回归，以及新增核心通道/事件总线/保留策略单测。
  'agent-pipeline.mjs',
  'cloud-inventory.mjs',
  'compute-lanes.mjs',
  'diagnostics-export.mjs',
  'events-bus.mjs',
  'jobs-retention.mjs',
  'queue-hardening.mjs',
  'salad-preflight.mjs',
  'vast-exp.mjs',
  'vast-preflight.mjs',
  'vast-video-e2e-resilience.mjs',
]

const contractGroup = [
  'check-contract.mjs',
  'check-variants.mjs',
  'check-runtime-plans.mjs',
  'generation-size.mjs',
  'tool-specs.mjs',
  'agent-batch.mjs',
  'check-clip-tokens.mjs',
  'check-lora-card.mjs',
  'check-phase3-cloud-video.mjs',
  'generation-semantics.mjs',
  'model-picker-experimental.mjs',
]

/** client 组：Vitest 真实 DOM / 逻辑测试 + 纯逻辑 Node 回归。 */
const clientGroup = [
  { command: NODE, args: [join('node_modules', 'vitest', 'vitest.mjs'), 'run'], name: 'vitest run' },
  'image-tool.mjs',
  'outpaint.mjs',
  'lineage.mjs',
  'check-shot-studio.mjs',
  'logs-diagnostics.mjs',
  'stats-logic.mjs',
  'poses.mjs',
  'spatial-research.mjs',
  'studio-transition.mjs',
]

/** worker 组：Python 执行端测试（原 test/remote/run.py，改名后为 test/worker/run.py）。 */
const workerGroup = [{ command: PYTHON, args: [join('test', 'worker', 'run.py')], name: 'test/worker/run.py' }]

function toStep(entry) {
  if (typeof entry === 'string') {
    return { name: `test/${entry}`, command: NODE, args: [join('test', entry)] }
  }
  return entry
}

function buildGroups() {
  return {
    contract: contractGroup.map(toStep),
    client: clientGroup.map(toStep),
    host: hostGroup.map(toStep),
    worker: workerGroup,
  }
}

const GROUP_NAMES = ['contract', 'client', 'host', 'worker']
/** 默认 npm test 只跑离线三组（worker 需要 Python，单独 --group worker / npm run test:worker）。 */
const DEFAULT_GROUPS = ['contract', 'client', 'host']

/** 重型用例优先调度（LPT），避免落在并发队列末尾拖长尾。 */
const PRIORITY_STEPS = new Set([
  'test/cloud-api.mjs',
  'test/browser-stats-check.mjs',
  'test/standalone-server.mjs',
  'test/host-e2e.mjs',
  'test/smoke-image.mjs',
  'test/cloud-video.mjs',
  'test/kernel-package.mjs',
  'test/session-reliability.mjs',
  'vitest run',
])

function defaultJobs() {
  const fromEnv = Number.parseInt(process.env.AIGC_TEST_JOBS || '', 10)
  if (Number.isFinite(fromEnv) && fromEnv >= 1) return fromEnv
  const detected = typeof availableParallelism === 'function' ? availableParallelism() : cpus().length
  return Math.max(1, Math.min(8, detected || 4))
}

function parsePositiveInt(raw, flag) {
  const value = Number.parseInt(String(raw ?? ''), 10)
  if (!Number.isFinite(value) || value < 1) {
    throw new Error(`${flag} 需要正整数，收到：${raw}`)
  }
  return value
}

function parseArgs(argv) {
  const options = {
    group: 'all',
    list: false,
    jobs: defaultJobs(),
    verbose: process.env.AIGC_TEST_VERBOSE === '1',
    exclude: new Set(),
    only: new Set(),
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--list') {
      options.list = true
      continue
    }
    if (arg === '--verbose' || arg === '-v') {
      options.verbose = true
      continue
    }
    if (arg === '--jobs' || arg === '-j') {
      options.jobs = parsePositiveInt(argv[index + 1], arg)
      index += 1
      continue
    }
    if (arg.startsWith('--jobs=')) {
      options.jobs = parsePositiveInt(arg.slice('--jobs='.length), '--jobs')
      continue
    }
    if (arg === '--exclude') {
      const value = argv[index + 1]
      if (!value) throw new Error('--exclude 需要一个值')
      options.exclude.add(value)
      index += 1
      continue
    }
    if (arg.startsWith('--exclude=')) {
      options.exclude.add(arg.slice('--exclude='.length))
      continue
    }
    if (arg === '--only') {
      const value = argv[index + 1]
      if (!value) throw new Error('--only 需要一个值')
      options.only.add(value)
      index += 1
      continue
    }
    if (arg.startsWith('--only=')) {
      options.only.add(arg.slice('--only='.length))
      continue
    }
    if (arg === '--group') {
      const value = argv[index + 1]
      if (!value) throw new Error(`--group 需要一个值：${['all', ...GROUP_NAMES].join(' | ')}`)
      options.group = value
      index += 1
      continue
    }
    if (arg.startsWith('--group=')) {
      options.group = arg.slice('--group='.length)
      continue
    }
    throw new Error(`未知参数：${arg}`)
  }
  if (options.group !== 'all' && !GROUP_NAMES.includes(options.group)) {
    throw new Error(`--group 只支持 ${['all', ...GROUP_NAMES].join(' | ')}，收到：${options.group}`)
  }
  return options
}

function matchesFilter(step, set) {
  if (set.has(step.name)) return true
  const bare = step.name.replace(/^test\//, '')
  return set.has(bare)
}

function runStep(step, { buffered = false } = {}) {
  const startedAt = performance.now()
  return new Promise((resolve) => {
    const childEnv = { ...process.env }
    if (step.command === NODE) {
      childEnv.AIGC_STUDIO_TELEMETRY_ENV = childEnv.AIGC_STUDIO_TELEMETRY_ENV || 'test'
      childEnv.NODE_OPTIONS = [childEnv.NODE_OPTIONS, GUARD_IMPORT_FLAG].filter(Boolean).join(' ')
    }
    const child = spawn(step.command, step.args, {
      cwd: ROOT,
      env: childEnv,
      stdio: buffered ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      shell: false,
    })
    let output = ''
    if (buffered) {
      child.stdout?.setEncoding('utf8')
      child.stderr?.setEncoding('utf8')
      child.stdout?.on('data', (chunk) => {
        output += chunk
      })
      child.stderr?.on('data', (chunk) => {
        output += chunk
      })
    }
    child.once('error', (error) => {
      resolve({ ok: false, error, durationMs: performance.now() - startedAt, output })
    })
    child.once('close', (code, signal) => {
      resolve({ ok: code === 0, code, signal, durationMs: performance.now() - startedAt, output })
    })
  })
}

function formatSec(ms) {
  return `${(ms / 1000).toFixed(2)}s`
}

function describe(step) {
  return `${step.command} ${step.args.join(' ')}`
}

async function runPool(steps, concurrency, onComplete) {
  let cursor = 0
  const workerCount = Math.max(1, Math.min(concurrency, steps.length))
  async function worker() {
    while (true) {
      const index = cursor
      cursor += 1
      if (index >= steps.length) return
      const step = steps[index]
      const result = await runStep(step, { buffered: true })
      onComplete(step, result)
    }
  }
  await Promise.all(Array.from({ length: workerCount }, () => worker()))
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const groups = buildGroups()
  const selected = options.group === 'all' ? DEFAULT_GROUPS : [options.group]

  // `agent-batch.mjs` 同时属于 contract 与 host 组：分组单跑时各跑一次，
  // `all` 里只保留第一次，避免同一条命令重复执行。
  const steps = []
  const seen = new Set()
  for (const name of selected) {
    for (const step of groups[name]) {
      const key = describe(step)
      if (selected.length > 1 && seen.has(key)) continue
      seen.add(key)
      if (options.only.size > 0 && !matchesFilter(step, options.only)) continue
      if (options.exclude.size > 0 && matchesFilter(step, options.exclude)) continue
      steps.push({ group: name, ...step })
    }
  }

  if (options.list) {
    for (const step of steps) console.log(`[${step.group}] ${describe(step)}`)
    console.log(`\n共 ${steps.length} 条命令，分组：${selected.join(', ')}`)
    return
  }

  const startedAt = performance.now()
  const concurrency = Math.max(1, Math.min(options.jobs, steps.length || 1))
  const failures = []
  const timings = []

  if (concurrency === 1) {
    let currentGroup = null
    for (const [index, step] of steps.entries()) {
      if (step.group !== currentGroup) {
        currentGroup = step.group
        console.log(`\n════════ ${currentGroup} (${steps.filter((item) => item.group === currentGroup).length} 步) ════════\n`)
      }
      console.log(`\n──── [${index + 1}/${steps.length}] ${describe(step)}\n`)
      const result = await runStep(step, { buffered: false })
      timings.push({ step, durationMs: result.durationMs })
      if (!result.ok) {
        const reason = result.error ? result.error.message : result.signal ? `signal ${result.signal}` : `exit ${result.code}`
        failures.push({ step, reason })
        console.log(`\n✗ 失败（${reason}，${formatSec(result.durationMs)}）：${describe(step)}`)
      }
    }
  } else {
    // 重型用例优先入队（LPT），避免落在队尾拉长总耗时。
    const ordered = [
      ...steps.filter((step) => PRIORITY_STEPS.has(step.name)),
      ...steps.filter((step) => !PRIORITY_STEPS.has(step.name)),
    ]
    console.log(`运行 ${ordered.length} 步（分组：${selected.join(', ')}，并发：${concurrency}）`)
    let completed = 0
    await runPool(ordered, concurrency, (step, result) => {
      completed += 1
      timings.push({ step, durationMs: result.durationMs })
      const prefix = `[${String(completed).padStart(String(ordered.length).length, ' ')}/${ordered.length}]`
      if (result.ok) {
        console.log(`✓ ${prefix} ${step.name} (${formatSec(result.durationMs)})`)
        if (options.verbose && result.output.trim()) {
          process.stdout.write(`${result.output.trimEnd()}\n`)
        }
        return
      }
      const reason = result.error ? result.error.message : result.signal ? `signal ${result.signal}` : `exit ${result.code}`
      failures.push({ step, reason })
      console.log(`✗ ${prefix} ${step.name} (${formatSec(result.durationMs)}) — ${reason}`)
      if (result.output.trim()) {
        process.stdout.write(`${result.output.trimEnd()}\n`)
      }
    })
  }

  const totalMs = performance.now() - startedAt
  if (timings.length >= 5) {
    const slowest = [...timings].sort((a, b) => b.durationMs - a.durationMs).slice(0, 5)
    console.log(`\n最慢 5 项：${slowest.map((item) => `${item.step.name} ${formatSec(item.durationMs)}`).join(' · ')}`)
  }

  console.log('')
  if (failures.length > 0) {
    console.log(`失败 ${failures.length}/${steps.length} 步（${formatSec(totalMs)}，jobs=${concurrency}）：`)
    for (const { step, reason } of failures) console.log(`  - [${step.group}] ${describe(step)}（${reason}）`)
    process.exitCode = 1
    return
  }
  console.log(`全部通过：${steps.length}/${steps.length} 步（${formatSec(totalMs)}，jobs=${concurrency}）`)
}

main().catch((error) => {
  console.error(error?.message ?? error)
  process.exitCode = 1
})

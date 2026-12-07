#!/usr/bin/env node
/**
 * 仓库验证门禁并行编排器（`npm run check` / `npm run check:fast`）。
 *
 * 相比 `package.json` 里用 `&&` 串联 12 次 `npm run ...`：
 *  - 直接 spawn 底层 Node/Python/工具二进制，省去多次 npm 壳进程启动开销；
 *  - 将互不冲突的静态检查、类型检查、契约/前端/宿主/Worker 测试与 `build:web` 并行调度；
 *  - 显式处理唯一写-读依赖：`test/smoke-image.mjs` 在 `build:web` 完成后立即启动，
 *    避免与 `vite build`（`emptyOutDir: true`）争抢 `dist/web`。
 *
 * 用法：
 *   node tools/check.mjs            # 完整门禁（并行）
 *   node tools/check.mjs --fast     # 快速门禁（等价原 check:fast）
 *   node tools/check.mjs --serial   # 串行执行（调试用）
 *   node tools/check.mjs --verbose  # 成功项也打印完整输出
 */

import { spawn } from 'node:child_process'
import { availableParallelism, cpus } from 'node:os'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const NODE = process.execPath
const PYTHON = 'python'

const BIN = {
  biome: join(ROOT, 'node_modules', '@biomejs', 'biome', 'bin', 'biome'),
  tsc: join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'),
  vitest: join(ROOT, 'node_modules', 'vitest', 'vitest.mjs'),
  vite: join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'),
}

function parseArgs(argv) {
  const options = {
    fast: false,
    serial: false,
    verbose: process.env.AIGC_CHECK_VERBOSE === '1',
  }
  for (const arg of argv) {
    if (arg === '--fast') {
      options.fast = true
    } else if (arg === '--serial') {
      options.serial = true
    } else if (arg === '--verbose' || arg === '-v') {
      options.verbose = true
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  return options
}

function buildTasks({ fast, serial }) {
  const detected = typeof availableParallelism === 'function' ? availableParallelism() : cpus().length
  const cpuCount = Math.max(2, detected || 4)
  // 顶层并行时给 test:host 留足并发额度；test:worker 默认单进程共享 torch/numpy 导入，
  // 避免 Windows 下多进程重复加载大型 C 扩展拖慢整体耗时。
  const hostJobs = serial ? 1 : Math.max(2, Math.min(8, cpuCount - 1))

  const fastTasks = [
    { id: 'lint', command: NODE, args: [BIN.biome, 'lint', '.'] },
    { id: 'lint:py', command: PYTHON, args: ['-m', 'ruff', 'check', '.'] },
    { id: 'lint:deps', command: PYTHON, args: [join('tools', 'check-test-deps.py')] },
    { id: 'lint:electron', command: NODE, args: [join('tools', 'check-electron-require.mjs')] },
    { id: 'models:check', command: NODE, args: [join('tools', 'build-assets.mjs'), '--check'] },
    { id: 'lexicon:check', command: NODE, args: [join('tools', 'build-tag-lexicon.mjs'), '--check'] },
    { id: 'icons:check', command: PYTHON, args: [join('tools', 'build-icons.py'), '--check'] },
    { id: 'contract:check:json', command: NODE, args: [join('tools', 'gen-contract-json.mjs'), '--check'] },
    { id: 'contract:check:protocol', command: NODE, args: [join('tools', 'gen-protocol.ts'), '--check'] },
    {
      id: 'test:contract',
      command: NODE,
      args: [join('test', 'run-all.mjs'), '--group', 'contract', '--jobs', String(serial ? 1 : Math.min(4, cpuCount))],
    },
  ]

  if (fast) return fastTasks

  return [
    ...fastTasks,
    { id: 'typecheck', command: NODE, args: [BIN.tsc, '-p', 'tsconfig.json'] },
    { id: 'test:client', command: NODE, args: [BIN.vitest, 'run'] },
    { id: 'build:web', command: NODE, args: [BIN.vite, 'build'] },
    {
      id: 'test:host',
      command: NODE,
      args: [
        join('test', 'run-all.mjs'),
        '--group',
        'host',
        '--jobs',
        String(hostJobs),
        '--exclude',
        'smoke-image.mjs',
      ],
    },
    {
      id: 'test:host:smoke',
      after: ['build:web'],
      command: NODE,
      args: [
        join('test', 'run-all.mjs'),
        '--group',
        'host',
        '--jobs',
        '1',
        '--only',
        'smoke-image.mjs',
      ],
    },
    {
      id: 'test:worker',
      command: PYTHON,
      args: [join('test', 'worker', 'run.py')],
    },
  ]
}

function formatSec(ms) {
  return `${(ms / 1000).toFixed(2)}s`
}

function runTask(task, { buffered }) {
  const startedAt = performance.now()
  return new Promise((resolve) => {
    const child = spawn(task.command, task.args, {
      cwd: ROOT,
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

async function runDag(tasks, { serial, verbose }) {
  const total = tasks.length
  const results = new Map()
  let completed = 0
  const width = String(total).length

  const report = (task, result) => {
    completed += 1
    const prefix = `[${String(completed).padStart(width, ' ')}/${total}]`
    if (result.skipped) {
      console.log(`- ${prefix} ${task.id} (skipped: ${result.reason})`)
      return
    }
    if (result.ok) {
      console.log(`✓ ${prefix} ${task.id} (${formatSec(result.durationMs)})`)
      if (verbose && result.output.trim()) {
        process.stdout.write(`${result.output.trimEnd()}\n`)
      }
      return
    }
    const reason = result.error ? result.error.message : result.signal ? `signal ${result.signal}` : `exit ${result.code}`
    console.log(`✗ ${prefix} ${task.id} (${formatSec(result.durationMs)}) — ${reason}`)
    if (result.output.trim()) {
      process.stdout.write(`${result.output.trimEnd()}\n`)
    }
  }

  if (serial) {
    for (const task of tasks) {
      const failedDep = (task.after || []).find((depId) => !results.get(depId)?.ok)
      if (failedDep) {
        const skipped = { ok: false, skipped: true, reason: `${failedDep} 失败`, durationMs: 0, output: '' }
        results.set(task.id, skipped)
        report(task, skipped)
        continue
      }
      console.log(`\n──── ${task.id} ────\n`)
      const result = await runTask(task, { buffered: false })
      results.set(task.id, result)
      report(task, result)
    }
    return results
  }

  const promises = new Map()
  const launch = (task) => {
    if (promises.has(task.id)) return promises.get(task.id)
    const promise = (async () => {
      const deps = task.after || []
      if (deps.length > 0) {
        await Promise.all(deps.map((depId) => promises.get(depId)))
        const failedDep = deps.find((depId) => !results.get(depId)?.ok)
        if (failedDep) {
          const skipped = { ok: false, skipped: true, reason: `${failedDep} 失败`, durationMs: 0, output: '' }
          results.set(task.id, skipped)
          report(task, skipped)
          return skipped
        }
      }
      const result = await runTask(task, { buffered: true })
      results.set(task.id, result)
      report(task, result)
      return result
    })()
    promises.set(task.id, promise)
    return promise
  }

  for (const task of tasks) launch(task)
  await Promise.all(promises.values())
  return results
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const tasks = buildTasks(options)
  const modeLabel = options.fast ? 'check:fast' : 'check'
  const execLabel = options.serial ? '串行' : '并行'
  console.log(`运行 ${modeLabel}（共 ${tasks.length} 项，${execLabel}）`)

  const startedAt = performance.now()
  const results = await runDag(tasks, options)
  const totalMs = performance.now() - startedAt

  const failures = []
  let sumMs = 0
  for (const task of tasks) {
    const res = results.get(task.id)
    sumMs += res?.durationMs || 0
    if (!res?.ok) {
      const reason = res?.skipped
        ? `skipped: ${res.reason}`
        : res?.error
          ? res.error.message
          : res?.signal
            ? `signal ${res.signal}`
            : `exit ${res?.code}`
      failures.push({ id: task.id, reason })
    }
  }

  console.log('')
  if (failures.length > 0) {
    console.log(`✗ ${modeLabel} 失败 ${failures.length}/${tasks.length} 项（实际 ${formatSec(totalMs)}，累计 ${formatSec(sumMs)}）：`)
    for (const item of failures) console.log(`  - ${item.id}（${item.reason}）`)
    process.exitCode = 1
    return
  }
  console.log(`✓ ${modeLabel} 全部通过：${tasks.length}/${tasks.length} 项（实际 ${formatSec(totalMs)}，累计 ${formatSec(sumMs)}）`)
}

main().catch((error) => {
  console.error(error?.message ?? error)
  process.exitCode = 1
})

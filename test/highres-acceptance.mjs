#!/usr/bin/env node

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

import {
  createReportCase,
  hostRamPreflight,
  runSerialCases,
} from '../tools/colab/highres-acceptance.mjs'

const workspace = resolve(import.meta.dirname, '..')
const tool = join(workspace, 'tools/colab/highres-acceptance.mjs')
const tempDir = mkdtempSync(join(tmpdir(), 'highres-acceptance-test-'))

function run(args, env = {}) {
  const result = spawnSync(process.execPath, [tool, ...args], {
    cwd: workspace,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    windowsHide: true,
    timeout: 30_000,
  })
  return {
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
  }
}

function connectionError(code) {
  const error = new TypeError('fetch failed')
  const cause = new Error(code)
  cause.code = code
  error.cause = cause
  return error
}

function preparedCase(id) {
  return {
    id,
    modelAlias: 'flux2',
    presetId: 'flux2-klein-4b',
    pipelineLoader: 'flux2',
    width: 2048,
    height: 2048,
    pipeline: { loader: 'flux2', base: 'test/flux2' },
    preset: { repo: 'test/flux2', steps: 1, cfg: 1 },
    blockers: [],
    runnable: true,
  }
}

function plannedReport(items) {
  return {
    cases: items.map((item) => ({ id: item.id, status: 'planned' })),
    session: { endpointStable: true, endpointHash: null },
    fatalError: null,
  }
}

try {
  const help = run(['--help'])
  assert.equal(help.status, 0)
  assert.match(help.stdout, /--models/)
  assert.match(help.stdout, /--report/)
  assert.match(help.stdout, /--min-ram-gb/)

  const ram = hostRamPreflight(32 * 1024 ** 3, 48)
  assert.equal(ram.ok, false)
  assert.equal(ram.error.code, 'host_ram_insufficient')
  assert.equal(hostRamPreflight(64 * 1024 ** 3, 48).ok, true)
  assert.equal(hostRamPreflight(32 * 1024 ** 3, 32).ok, true)

  const check = run(['--check', '--gpu', 'L4', '--min-ram-gb', '1'])
  assert.equal(check.status, 0, check.stderr)
  assert.match(check.stdout, /OFFLINE CHECK/)
  assert.match(check.stdout, /host-ram/)
  assert.match(check.stdout, /sdxl-hires-2k/)
  assert.match(check.stdout, /No SessionManager/)

  const reportPath = join(tempDir, 'dry.json')
  const token = 'hf_test_secret_that_must_not_appear_123456789'
  const dry = run(
    [
      '--dry-run',
      '--gpu',
      'L4',
      '--models',
      'sdxl,flux2,qwen,krea',
      '--cases',
      'sdxl-hires-2k,flux2-2k,qwen-2k,krea-2k',
      '--min-ram-gb',
      '1',
      '--report',
      reportPath,
    ],
    { HF_TOKEN: token },
  )
  assert.equal(dry.status, 0, dry.stderr)
  assert.match(dry.stdout, /DRY RUN/)
  assert.doesNotMatch(dry.stdout, new RegExp(token))
  const report = readFileSync(reportPath, 'utf8')
  assert.doesNotMatch(report, new RegExp(token))
  const parsed = JSON.parse(report)
  assert.equal(parsed.mode, 'dry-run')
  assert.equal(parsed.summary.total, 4)
  assert.equal(parsed.credentials.hfToken.source, 'env')

  const custom = run([
    '--dry-run',
    '--gpu',
    'L4',
    '--cases',
    'sdxl:1280x1280,sdxl:2048x2048:hires',
    '--min-ram-gb',
    '1',
    '--report',
    join(tempDir, 'custom.json'),
  ])
  assert.equal(custom.status, 0, custom.stderr)
  assert.match(custom.stdout, /sdxl-2048x2048-hires/)

  const invalid = run(['--dry-run', '--gpu', 'A100'])
  assert.notEqual(invalid.status, 0)
  assert.match(invalid.stderr, /只支持 T4 \/ L4/)

  const lowRamPath = join(tempDir, 'low-ram.json')
  const lowRam = run([
    '--dry-run',
    '--gpu',
    'L4',
    '--models',
    'sdxl',
    '--cases',
    'sdxl-1k',
    '--min-ram-gb',
    '100000',
    '--report',
    lowRamPath,
  ])
  assert.equal(lowRam.status, 0, lowRam.stderr)
  const lowRamReport = JSON.parse(readFileSync(lowRamPath, 'utf8'))
  assert.equal(lowRamReport.hostMemory.ok, false)
  assert.equal(lowRamReport.cases[0].status, 'blocked')
  assert.equal(lowRamReport.cases[0].error.code, 'host_ram_insufficient')
  assert.equal(lowRamReport.cases[0].error.evidencePath, lowRamPath)

  const noGpu = run([
    '--gpu',
    'L4',
    '--models',
    'sdxl',
    '--cases',
    'sdxl-1k',
    '--min-ram-gb',
    '100000',
    '--report',
    join(tempDir, 'no-gpu.json'),
  ])
  assert.equal(noGpu.status, 1)
  assert.match(noGpu.stderr, /未启动 GPU/)

  const resetItems = [preparedCase('flux2-first'), preparedCase('flux2-second'), preparedCase('qwen-third')]
  const resetReport = plannedReport(resetItems)
  const resetEvidence = {
    reportPath: join(tempDir, 'reset-evidence.json'),
    workerLogLines: ['[load] progress=80% token=[REDACTED]'],
  }
  const generateIds = []
  let resetHealthCalls = 0
  let resetLogCalls = 0
  await runSerialCases({
    report: resetReport,
    runnable: resetItems,
    session: { session: { endpointUrl: 'http://127.0.0.1:41001' } },
    connection: { endpoint: 'http://127.0.0.1:41001', token: 'test-token' },
    evidencePath: resetEvidence.reportPath,
    runCase: (item) => createReportCase(
      item,
      { endpoint: 'http://127.0.0.1:41001', token: 'test-token' },
      resetEvidence.reportPath,
      tempDir,
      { provider: { jobRequestTimeoutMs: 1000 } },
      { value: 0 },
      ['secret-value'],
      resetEvidence,
      {
        fetchHealth: async () => {
          resetHealthCalls += 1
          return { gpu_memory: { allocated_mb: 586 } }
        },
        requestGenerate: async (_endpoint, _token, _body, options) => {
          assert.equal(options.failureGraceMs, 0)
          assert.equal(options.resumeMaxAttempts, 0)
          generateIds.push(item.id)
          throw connectionError('ECONNRESET')
        },
        requestLogs: async () => {
          resetLogCalls += 1
          return { lines: [], next: 0 }
        },
      },
    ),
  })
  assert.deepEqual(generateIds, ['flux2-first'])
  assert.equal(resetHealthCalls, 1, '失联后不得再做 /health 复核')
  assert.equal(resetLogCalls, 0, '失联后不得再拉取日志或请求后续 case')
  assert.equal(resetReport.cases[0].status, 'infrastructure')
  assert.equal(resetReport.cases[0].error.code, 'worker_lost')
  assert.equal(resetReport.cases[0].error.category, 'infrastructure')
  assert.equal(resetReport.cases[0].error.causeCode, 'ECONNRESET')
  assert.equal(resetReport.cases[0].error.evidencePath, resetEvidence.reportPath)
  assert.ok(resetReport.cases[0].error.logLines.length > 0)
  for (const entry of resetReport.cases.slice(1)) {
    assert.equal(entry.status, 'skipped')
    assert.equal(entry.error.code, 'not_run')
  }

  const refusedItems = [preparedCase('flux2-refused'), preparedCase('flux2-after-refused')]
  const refusedReport = plannedReport(refusedItems)
  let refusedGenerateCalls = 0
  let refusedHealthCalls = 0
  let refusedLogCalls = 0
  await runSerialCases({
    report: refusedReport,
    runnable: refusedItems,
    session: { session: { endpointUrl: 'http://127.0.0.1:41002' } },
    connection: { endpoint: 'http://127.0.0.1:41002', token: 'test-token' },
    evidencePath: join(tempDir, 'refused-evidence.json'),
    runCase: (item) => createReportCase(
      item,
      { endpoint: 'http://127.0.0.1:41002', token: 'test-token' },
      join(tempDir, 'refused-evidence.json'),
      tempDir,
      { provider: { jobRequestTimeoutMs: 1000 } },
      { value: 0 },
      [],
      null,
      {
        fetchHealth: async () => {
          refusedHealthCalls += 1
          throw connectionError('ECONNREFUSED')
        },
        requestGenerate: async () => {
          refusedGenerateCalls += 1
        },
        requestLogs: async () => {
          refusedLogCalls += 1
          return { lines: [], next: 0 }
        },
      },
    ),
  })
  assert.equal(refusedGenerateCalls, 0, 'health refused 后不得发送生成请求')
  assert.equal(refusedHealthCalls, 1)
  assert.equal(refusedLogCalls, 0)
  assert.equal(refusedReport.cases[0].status, 'infrastructure')
  assert.equal(refusedReport.cases[0].error.code, 'worker_lost')
  assert.equal(refusedReport.cases[1].status, 'skipped')
  assert.equal(refusedReport.cases[1].error.code, 'not_run')

  console.log('highres-acceptance: ok')
} finally {
  rmSync(tempDir, { recursive: true, force: true })
}

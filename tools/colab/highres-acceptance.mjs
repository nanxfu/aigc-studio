#!/usr/bin/env node
/**
 * 高分辨率真机验收（Colab T4 / L4）。
 *
 * 一个 SessionManager、一个 endpoint、串行执行完整矩阵。每个 case 保存 PNG、
 * health.gpu_memory、executionReport、Hires Fix 执行信息与安全脱敏后的错误。
 * 无论成功或失败，只要会话已创建，finally 都会 stop()，并核对 assignments / CCU 归零。
 *
 * 用法：
 *   node tools/colab/highres-acceptance.mjs --check --gpu L4
 *   node tools/colab/highres-acceptance.mjs --dry-run --gpu L4
 *   node tools/colab/highres-acceptance.mjs --gpu L4 --models sdxl,flux2,qwen,krea
 *   node tools/colab/highres-acceptance.mjs --models moss --cases moss:1536x1536
 *
 * `--check` / `--dry-run` 不联网、不创建 SessionManager。真实 run 遇到尚未解锁的
 * runtime plan 或缺少 Krea 凭据时会跳过对应 case；其余可运行 case 仍复用一个实例执行。
 */

import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir, totalmem } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { generationSizePolicyOf } from '../../shared/generation-size.js'
import { PRESETS } from '../../shared/models.js'
import { mergeSettings } from '../../server/settings.js'
import { fetchHealth, requestGenerate, requestLogs } from '../../server/remote.js'
import { accessToken, ccuInfo, listAssignments } from '../../server/colab/client.js'
import { resolveHostRuntimePlan } from '../../server/runtime-plans.js'
import { SessionManager } from '../../server/session.js'

const WORKSPACE = process.cwd()
const ARGS = process.argv.slice(2)
const HELP = ARGS.includes('--help') || ARGS.includes('-h')
const CHECK_ONLY = ARGS.includes('--check')
const DRY_RUN = ARGS.includes('--dry-run')
const ACCEPTANCE_OVERRIDE = ARGS.includes('--acceptance-override')
const REQUEST_TIMEOUT_MS = 40 * 60 * 1000
const PROVISION_TIMEOUT_MS = 25 * 60 * 1000
const ENDPOINT_WAIT_SECONDS = 90
const PRELOAD_PRESET_ID = 'sdxl-lightning'
const DEFAULT_MIN_RAM_GB = 48
const MIB = 1024 * 1024
const GIB = 1024 * 1024 * 1024
const MOSS_PIP_CONSTRAINTS = Object.freeze([
  'transformers==5.23.0',
  'accelerate==1.15.0',
])

const PROMPT =
  'A red-crowned crane standing in a misty lotus pond at dawn, Chinese painting, soft light, fine feathers and lotus detail'
const SEED = 42
const PROMPT_NEGATIVE =
  'blurry, low quality, deformed, extra limbs, duplicate subject, visible tile seams'

const HIRES_FIX = Object.freeze({
  enabled: true,
  scale: 2,
  strength: 0.35,
  tiled: 'on',
})

const MODEL_ALIASES = Object.freeze({
  sdxl: 'sdxl-lightning',
  flux2: 'flux2-klein-4b',
  qwen: 'qwen-image-2.1',
  krea: 'krea-2',
  moss: 'moss-image',
})

const GPU_MEMORY_GB = Object.freeze({ T4: 16, L4: 24 })

const DEFAULT_CASES = Object.freeze([
  { id: 'sdxl-1k', modelAlias: 'sdxl', width: 1024, height: 1024 },
  {
    id: 'sdxl-hires-2k',
    modelAlias: 'sdxl',
    width: 2048,
    height: 2048,
    hiresFix: { ...HIRES_FIX },
  },
  { id: 'flux2-1.5k', modelAlias: 'flux2', width: 1408, height: 1408 },
  { id: 'flux2-2k', modelAlias: 'flux2', width: 2048, height: 2048 },
  { id: 'qwen-1.5k', modelAlias: 'qwen', width: 1408, height: 1408 },
  { id: 'qwen-2k', modelAlias: 'qwen', width: 2048, height: 2048 },
  { id: 'krea-2k', modelAlias: 'krea', width: 2048, height: 2048 },
  { id: 'moss-2k', modelAlias: 'moss', width: 2048, height: 2048 },
])

const sink = {
  debug: () => {},
  info: (...items) => console.log(`[info] ${items.join(' ')}`),
  warn: (...items) => console.log(`[warn] ${items.join(' ')}`),
  error: (...items) => console.log(`[error] ${items.join(' ')}`),
}

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))

function argValue(name) {
  const index = ARGS.indexOf(name)
  return index >= 0 && index + 1 < ARGS.length ? ARGS[index + 1] : null
}

function parseList(value) {
  if (!value) return null
  return [...new Set(String(value).split(',').map((item) => item.trim().toLowerCase()).filter(Boolean))]
}

function usage() {
  return [
    'Usage: node tools/colab/highres-acceptance.mjs [options]',
    '',
    '  --gpu T4|L4                  Colab GPU tier (default: L4)',
    '  --models <aliases>           sdxl,flux2,qwen,krea[,moss]',
    '  --cases <ids-or-specs>       default case ids, or model:WxH[:hires]',
    '  --report <path>              JSON report (default: .tmp/colab/highres-acceptance.json)',
    '  --out <dir>                  PNG directory (default: .tmp/colab/highres-acceptance)',
    '  --min-ram-gb <number>        minimum host RAM before GPU start (default: 48; 0 disables)',
    '  --check                      offline structural check; no network or GPU',
    '  --dry-run                    resolve/write the matrix; no network or GPU',
    '  --acceptance-override        bypass preflight size/VRAM gates for a patched acceptance Worker',
    '  --help, -h                   show this help',
    '',
    'Default L4 matrix: sdxl,flux2,qwen,krea. T4 defaults to sdxl,flux2.',
    'MOSS is opt-in. Runtime-plan or license blockers are reported and skipped;',
    'the remaining cases still run in one serial Colab session.',
  ].join('\n')
}

function validateCli() {
  const valueFlags = new Set([
    '--gpu',
    '--models',
    '--cases',
    '--report',
    '--out',
    '--min-ram-gb',
  ])
  const booleanFlags = new Set([
    '--check',
    '--dry-run',
    '--acceptance-override',
    '--help',
    '-h',
  ])
  for (let index = 0; index < ARGS.length; index += 1) {
    const token = ARGS[index]
    if (booleanFlags.has(token)) continue
    if (valueFlags.has(token)) {
      index += 1
      if (index >= ARGS.length || ARGS[index].startsWith('--')) {
        throw Object.assign(new Error(`${token} 缺少参数值`), { code: 'invalid_cli' })
      }
      continue
    }
    throw Object.assign(new Error(`未知参数：${token}`), { code: 'invalid_cli' })
  }
}

function minRamGbFromCli() {
  const raw = argValue('--min-ram-gb')
  if (raw === null) return DEFAULT_MIN_RAM_GB
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) {
    throw Object.assign(new Error(`--min-ram-gb 必须是非负数（收到 ${raw || '(empty)'}）`), {
      code: 'invalid_cli',
    })
  }
  return value
}

export function hostRamPreflight(totalBytes, minGb = DEFAULT_MIN_RAM_GB) {
  const totalGb = Number(totalBytes) / GIB
  const thresholdGb = Number(minGb)
  if (!Number.isFinite(totalGb) || totalGb <= 0 || !Number.isFinite(thresholdGb) || thresholdGb < 0) {
    return {
      totalGb: null,
      thresholdGb: Number.isFinite(thresholdGb) ? thresholdGb : null,
      ok: false,
      error: preflightError('host_ram_unknown', '无法读取主机物理内存'),
    }
  }
  const roundedTotal = Number(totalGb.toFixed(2))
  return {
    totalGb: roundedTotal,
    thresholdGb,
    ok: thresholdGb === 0 || totalGb >= thresholdGb,
    error: thresholdGb === 0 || totalGb >= thresholdGb
      ? null
      : preflightError(
        'host_ram_insufficient',
        `主机物理内存 ${roundedTotal} GiB 低于安全阈值 ${thresholdGb} GiB；拒绝启动付费 GPU`,
      ),
  }
}

function defaultModelsForGpu(gpu) {
  return gpu === 'T4' ? ['sdxl', 'flux2'] : ['sdxl', 'flux2', 'qwen', 'krea']
}

function normalizeAlias(value) {
  const raw = String(value || '').trim().toLowerCase()
  if (MODEL_ALIASES[raw]) return raw
  const entry = Object.entries(MODEL_ALIASES).find(([, presetId]) => presetId === raw)
  return entry?.[0] ?? null
}

function cloneCase(item) {
  return {
    id: item.id,
    modelAlias: item.modelAlias,
    width: item.width,
    height: item.height,
    ...(item.hiresFix ? { hiresFix: { ...item.hiresFix } } : {}),
  }
}

function parseCustomCase(spec) {
  const match = /^([^:]+):(\d+)x(\d+)(?::(hires|native))?$/i.exec(spec)
  if (!match) {
    throw Object.assign(
      new Error(`无效 case：${spec}；格式应为 sdxl:2048x2048:hires 或 flux2:1408x1408`),
      { code: 'invalid_case' },
    )
  }
  const modelAlias = normalizeAlias(match[1])
  if (!modelAlias) {
    throw Object.assign(new Error(`未知模型别名：${match[1]}`), { code: 'unknown_model' })
  }
  const width = Number(match[2])
  const height = Number(match[3])
  const hires = String(match[4] || '').toLowerCase() === 'hires'
  return {
    id: `${modelAlias}-${width}x${height}${hires ? '-hires' : ''}`,
    modelAlias,
    width,
    height,
    ...(hires ? { hiresFix: { ...HIRES_FIX } } : {}),
  }
}

function selectedCases(gpu) {
  const requestedModels = parseList(argValue('--models'))
  const modelAliases = requestedModels ?? defaultModelsForGpu(gpu)
  const normalizedModels = []
  for (const value of modelAliases) {
    const alias = normalizeAlias(value)
    if (!alias) {
      throw Object.assign(new Error(`未知模型别名：${value}`), { code: 'unknown_model' })
    }
    if (!normalizedModels.includes(alias)) normalizedModels.push(alias)
  }
  if (!requestedModels && normalizedModels.includes('moss')) {
    throw Object.assign(new Error('MOSS 只能通过 --models 或 --cases 显式选择'), {
      code: 'invalid_model_selection',
    })
  }

  const requestedCases = parseList(argValue('--cases'))
  let cases
  if (requestedCases) {
    cases = requestedCases.map((item) => {
      const preset = DEFAULT_CASES.find((candidate) => candidate.id === item)
      return cloneCase(preset ?? parseCustomCase(item))
    })
  } else {
    cases = DEFAULT_CASES.filter((item) => normalizedModels.includes(item.modelAlias)).map(cloneCase)
  }
  cases = cases.filter((item) => requestedCases || normalizedModels.includes(item.modelAlias))

  if (cases.length === 0) {
    throw Object.assign(new Error('没有可执行的 case；检查 --models / --cases'), {
      code: 'empty_matrix',
    })
  }
  const ids = new Set()
  for (const item of cases) {
    if (ids.has(item.id)) {
      throw Object.assign(new Error(`重复 case：${item.id}`), { code: 'duplicate_case' })
    }
    ids.add(item.id)
  }
  return cases
}

function pngSize(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null
  if (buffer.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return null
  if (buffer.subarray(12, 16).toString('ascii') !== 'IHDR') return null
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

function hashEndpoint(endpoint) {
  if (!endpoint) return null
  return createHash('sha256').update(String(endpoint)).digest('hex').slice(0, 12)
}

function ccuSummary(info) {
  if (!info || typeof info !== 'object') return null
  return {
    assignmentsCount: Number.isFinite(info.assignmentsCount) ? info.assignmentsCount : null,
    currentBalance: Number.isFinite(info.currentBalance) ? info.currentBalance : null,
    consumptionRateHourly: Number.isFinite(info.consumptionRateHourly)
      ? info.consumptionRateHourly
      : null,
  }
}

function assignmentSummary(list) {
  const values = Array.isArray(list) ? list : []
  return {
    count: Array.isArray(list) ? values.length : null,
    endpointHashes: values.map((item) => hashEndpoint(item?.endpoint)).filter(Boolean),
  }
}

function preflightError(code, message) {
  return { code: code || 'preflight_blocked', message: String(message || code || 'blocked') }
}

function runtimePipelineFor(preset, hfToken) {
  const resolved = resolveHostRuntimePlan(preset, {}, 'colab', {
    licenseAccepted: Boolean(hfToken),
  })
  if (!resolved.ok) {
    return { ok: false, code: resolved.code, message: resolved.message, binding: null }
  }
  return {
    ok: true,
    code: null,
    message: null,
    binding: resolved.binding ?? null,
    pipeline: resolved.binding?.pipeline ?? preset.pipeline,
  }
}

function casePreflight(item, preset, runtime, gpu) {
  const blockers = []
  if (!preset) {
    blockers.push(preflightError('missing_preset', `缺少模型预设 ${MODEL_ALIASES[item.modelAlias]}`))
    return blockers
  }
  if (!Number.isSafeInteger(item.width) || item.width <= 0
    || !Number.isSafeInteger(item.height) || item.height <= 0) {
    blockers.push(preflightError('invalid_size', `${item.width}x${item.height} 不是合法尺寸`))
    return blockers
  }
  const policy = generationSizePolicyOf(preset, { hiresFix: Boolean(item.hiresFix) })
  const aligned = item.width % policy.step === 0 && item.height % policy.step === 0
  const withinEdge = Math.max(item.width, item.height) <= policy.max
  const withinPixels = item.width * item.height <= policy.maxPixels
  if (!aligned || (!ACCEPTANCE_OVERRIDE && (!withinEdge || !withinPixels))) {
    blockers.push(
      preflightError(
        'contract_gated',
        `当前执行范围不支持 ${item.width}x${item.height}（step=${policy.step}, maxEdge=${policy.max}, maxPixels=${policy.maxPixels}）`,
      ),
    )
  }
  if (item.hiresFix && preset.supportsHiresFix !== true) {
    blockers.push(preflightError('hires_fix_unsupported', `${preset.id} 未声明 Hires Fix 支持`))
  }
  if (!runtime.ok) {
    blockers.push(preflightError(runtime.code, runtime.message))
  }
  if (!ACCEPTANCE_OVERRIDE && gpu === 'T4' && ['qwen', 'krea', 'moss'].includes(item.modelAlias)) {
    blockers.push(
      preflightError(
        'gpu_memory_unverified',
        `${preset.id} 在 T4 16G 上没有可用的高分验收预算，请使用 L4 24G`,
      ),
    )
  }
  return blockers
}

async function buildPlan(gpu) {
  const cases = selectedCases(gpu)
  const hostMemory = hostRamPreflight(totalmem(), minRamGbFromCli())
  const hfToken =
    ['HF_TOKEN', 'HUGGING_FACE_HUB_TOKEN']
      .map((name) => String(process.env[name] ?? '').trim())
      .find((value) => value.startsWith('hf_') && value.length > 16) ?? null
  const hfTokenSource = hfToken ? 'env' : 'none'

  const runtimeByAlias = new Map()
  const resolvedCases = []
  for (const item of cases) {
    const presetId = MODEL_ALIASES[item.modelAlias]
    const preset = PRESETS.find((candidate) => candidate.id === presetId) ?? null
    let runtime = { ok: false, code: 'missing_preset', message: `缺少模型预设 ${presetId}`, binding: null }
    if (preset && !runtimeByAlias.has(item.modelAlias)) {
      runtimeByAlias.set(item.modelAlias, runtimePipelineFor(preset, hfToken))
    }
    if (preset) runtime = runtimeByAlias.get(item.modelAlias)
    const blockers = casePreflight(item, preset, runtime, gpu)
    if (hostMemory.error) blockers.unshift(preflightError(hostMemory.error.code, hostMemory.error.message))
    const policy = preset
      ? generationSizePolicyOf(preset, { hiresFix: Boolean(item.hiresFix) })
      : null
    resolvedCases.push({
      ...item,
      preset,
      presetId,
      pipeline: runtime.pipeline ?? preset?.pipeline ?? null,
      pipelineLoader: runtime.pipeline?.loader ?? preset?.pipeline?.loader ?? null,
      runtimeBinding: runtime.binding,
      policy,
      blockers,
      runnable: blockers.length === 0,
    })
  }

  return {
    gpu,
    hfToken,
    hfTokenSource,
    acceptanceOverride: ACCEPTANCE_OVERRIDE,
    hostMemory,
    cases: resolvedCases,
    blockers: resolvedCases.flatMap((item) => item.blockers.map((error) => ({ caseId: item.id, ...error }))),
  }
}

function reportCase(item) {
  return {
    id: item.id,
    modelAlias: item.modelAlias,
    presetId: item.presetId,
    pipelineLoader: item.pipelineLoader,
    status: item.runnable ? 'planned' : 'blocked',
    requestedSize: { width: item.width, height: item.height },
    actualSize: null,
    wallSeconds: null,
    loadSeconds: null,
    imageSeconds: null,
    health: {
      gpuMemoryBefore: null,
      gpuMemoryAfter: null,
    },
    executionReport: null,
    requestedHiresFix: item.hiresFix ?? null,
    resultHiresFix: null,
    png: null,
    endpointHash: null,
    error: item.runnable
      ? null
      : preflightError(item.blockers[0]?.code, item.blockers.map((entry) => entry.message).join('；')),
    logLines: [],
  }
}

function makeReport(plan, mode, reportPath = null) {
  const cases = plan.cases.map(reportCase)
  for (const entry of cases) {
    if (entry.error) entry.error.evidencePath = reportPath
  }
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    mode,
    provider: 'colab',
    gpu: plan.gpu,
    gpuMemoryGb: GPU_MEMORY_GB[plan.gpu],
    hostMemory: plan.hostMemory,
    protocol: {
      prompt: PROMPT,
      negativePrompt: PROMPT_NEGATIVE,
      seed: SEED,
      serial: true,
      oneSession: true,
      acceptanceOverride: plan.acceptanceOverride === true,
      acceptanceOverrideScope: plan.acceptanceOverride === true
        ? 'preflight only; the remote Worker contract is patched separately'
        : null,
    },
    credentials: {
      colab: null,
      hfToken: { present: Boolean(plan.hfToken), source: plan.hfTokenSource },
    },
    session: {
      startCount: 0,
      state: 'not_started',
      preloadPresetId: PRELOAD_PRESET_ID,
      pipConstraintsApplied: false,
      endpointHash: null,
      endpointStable: null,
      provisionSeconds: null,
    },
    health: { initial: null, end: null },
    cases,
    summary: {
      total: cases.length,
      runnable: cases.filter((item) => item.status === 'planned').length,
      blocked: cases.filter((item) => item.status === 'blocked').length,
      completed: 0,
      failed: 0,
      infrastructure: 0,
      skipped: 0,
    },
    ccu: { before: null, after: null, delta: null },
    assignments: {
      before: { count: null, endpointHashes: [] },
      after: { count: null, endpointHashes: [] },
      ourReleased: null,
    },
    preflightBlockers: plan.blockers,
    evidence: {
      reportPath,
      workerLogLines: [],
    },
    fatalError: null,
    checks: [],
    ok: false,
  }
}

function safeText(value, secrets = []) {
  let text = String(value ?? '')
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 8) {
      text = text.split(secret).join('[REDACTED]')
    }
  }
  text = text
    .replace(/(?:Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bhf_[A-Za-z0-9]{16,}\b/g, 'hf_[REDACTED]')
    .replace(/\b(?:ya29\.|1\/\/)[A-Za-z0-9._~+/-]{12,}\b/g, '[REDACTED]')
  return text
}

function sanitizeDeep(value, secrets = []) {
  if (typeof value === 'string') return safeText(value, secrets)
  if (Array.isArray(value)) return value.map((item) => sanitizeDeep(item, secrets))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, sanitizeDeep(item, secrets)]),
    )
  }
  return value
}

async function writeReport(path, report, secrets = []) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(sanitizeDeep(report, secrets), null, 2)}\n`, 'utf8')
}

function errorRecord(error, fields = {}) {
  return {
    ...preflightError(error?.code, error?.message ?? error),
    ...fields,
  }
}

const WORKER_LOSS_CODES = new Set([
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETDOWN',
  'ENETRESET',
  'ENETUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'TimeoutError',
  'fetch_failed',
  'health_failed',
  'remote_unavailable',
  'worker_unreachable',
])

function errorChain(error) {
  const chain = []
  const seen = new Set()
  const visit = (item) => {
    if (!item || seen.has(item)) return
    if (typeof item === 'object') seen.add(item)
    chain.push(item)
    if (Array.isArray(item?.errors)) item.errors.forEach(visit)
    visit(item?.cause)
    visit(item?.reason)
  }
  visit(error)
  return chain
}

function workerCauseCodeOf(error) {
  const chain = errorChain(error)
  for (const item of chain) {
    const code = String(item?.code ?? item?.errno ?? '').trim()
    if (WORKER_LOSS_CODES.has(code)) return code
  }
  for (const item of chain) {
    const code = String(item?.code ?? item?.errno ?? '').trim()
    if (code && code !== 'generate_failed') return code
  }
  return null
}

export function isWorkerConnectionError(error) {
  if (error?.category === 'infrastructure' && error?.code === 'worker_lost') return true
  for (const item of errorChain(error)) {
    const code = String(item?.code ?? item?.errno ?? item?.name ?? '').trim()
    if (WORKER_LOSS_CODES.has(code)) return true
    const message = String(item?.message ?? '').toLowerCase()
    if (
      /connection reset|connection refused|socket hang up|fetch failed|network (?:error|unreachable)/
        .test(message)
      || /econnreset|econnrefused|enetunreach|ehostunreach|und_err_/.test(message)
    ) {
      return true
    }
  }
  return false
}

function workerLostRecord(error, phase, evidencePath, logLines = []) {
  const chain = errorChain(error)
  const cause = chain
    .filter((item) => {
      const code = String(item?.code ?? item?.errno ?? '')
      return WORKER_LOSS_CODES.has(code)
    })
    .map((item) => String(item?.message ?? item ?? '').trim())
    .find(Boolean)
    ?? chain
    .map((item) => String(item?.message ?? item ?? '').trim())
    .find(Boolean)
  return {
    code: 'worker_lost',
    category: 'infrastructure',
    message: `Worker 在${phase}失联；本批次已停止，不再发送后续 case 请求`,
    detail: cause || 'connection lost',
    causeCode: workerCauseCodeOf(error),
    evidencePath,
    logLines: [...logLines],
  }
}

function appendEvidenceLogs(evidence, lines) {
  if (!evidence || !Array.isArray(lines) || lines.length === 0) return
  evidence.workerLogLines = [
    ...new Set([...(evidence.workerLogLines ?? []), ...lines.map(String)]),
  ].slice(-200)
}

function interestingLogLines(lines) {
  return (Array.isArray(lines) ? lines : [])
    .filter((line) => /\[(?:load|gen|job|hires|pip)\]|Traceback|out of memory|OOM|tile|seam/i.test(String(line)))
    .slice(-40)
}

async function captureLogs(connection, since, deps = {}) {
  const readLogs = deps.requestLogs ?? requestLogs
  const payload = await readLogs(connection.endpoint, connection.token, Math.max(0, since))
  if (!payload) return { lines: [], next: since }
  return {
    lines: interestingLogLines(payload.lines),
    next: Number.isFinite(payload.next) ? payload.next : since,
  }
}

const CREDENTIALS_FILE = 'colab-credentials.json'

function studioDataDir() {
  const override = String(process.env.AIGC_STUDIO_DATA_DIR ?? '').trim()
  if (override) return resolve(override)
  if (process.platform === 'win32') {
    const base = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
    return join(base, 'aigc-studio')
  }
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'aigc-studio')
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'aigc-studio')
}

function findCredentialsFile() {
  return [
    join(studioDataDir(), 'credentials', CREDENTIALS_FILE),
    join(homedir(), '.aigc-studio', CREDENTIALS_FILE),
    join(homedir(), '.imagen', CREDENTIALS_FILE),
  ].find((path) => existsSync(path)) ?? null
}

function credentialSource() {
  const override = process.env.AIGC_STUDIO_COLAB_CREDENTIALS || process.env.IMAGEN_COLAB_CREDENTIALS
  if (override && existsSync(override)) return 'env'
  if (existsSync(join(WORKSPACE, '.tmp/colab', CREDENTIALS_FILE))) return 'workspace'
  return findCredentialsFile() ? 'file' : 'none'
}

function ensureWorkspaceCredentials() {
  const override = process.env.AIGC_STUDIO_COLAB_CREDENTIALS || process.env.IMAGEN_COLAB_CREDENTIALS
  if (override) return { mode: 'env' }
  const mirror = join(WORKSPACE, '.tmp/colab', CREDENTIALS_FILE)
  const original = findCredentialsFile()
  if (original) {
    mkdirSync(dirname(mirror), { recursive: true })
    copyFileSync(original, mirror)
  }
  process.env.AIGC_STUDIO_COLAB_CREDENTIALS = mirror
  process.env.IMAGEN_COLAB_CREDENTIALS = mirror
  return { mode: existsSync(mirror) ? 'workspace' : 'none' }
}

function printPlan(plan, mode) {
  console.log(`${mode}: gpu=${plan.gpu} cases=${plan.cases.length} serial=true oneSession=true`)
  console.log(
    `  host-ram ${plan.hostMemory.totalGb ?? 'unknown'} GiB / ` +
      `minimum ${plan.hostMemory.thresholdGb ?? 'unknown'} GiB ` +
      `(${plan.hostMemory.ok ? 'OK' : 'BLOCKED'})`,
  )
  for (const item of plan.cases) {
    const state = item.runnable ? 'READY  ' : 'BLOCKED'
    console.log(
      `  ${state} ${item.id.padEnd(20)} ${item.modelAlias.padEnd(5)} ` +
        `${item.width}x${item.height}${item.hiresFix ? ' hires=2x/tiled' : ''}`,
    )
    for (const blocker of item.blockers) {
      console.log(`           ${blocker.code}: ${blocker.message}`)
    }
  }
  if (!plan.hfToken && plan.cases.some((item) => item.modelAlias === 'krea')) {
    console.log('  WARN   Krea 需要 HF_TOKEN（值不会打印或写入报告）')
  }
}

async function offline(mode, plan, reportPath) {
  printPlan(plan, mode === 'dry-run' ? 'DRY RUN' : 'OFFLINE CHECK')
  const creds = credentialSource()
  console.log(`  Colab credentials: ${creds}; HF token: ${plan.hfToken ? plan.hfTokenSource : 'none'}`)
  if (mode === 'dry-run') {
    const report = makeReport(plan, 'dry-run', reportPath)
    report.evidence.reportPath = reportPath
    report.summary = {
      ...report.summary,
      runnable: plan.cases.filter((item) => item.runnable).length,
    }
    await writeReport(reportPath, report, [plan.hfToken])
    console.log(`  report: ${reportPath}`)
  }
  console.log('  No SessionManager, network request, or GPU resource was started.')
}

function gpuMemoryOf(health) {
  return health?.gpu_memory ?? null
}

function peakAllocatedDelta(before, after) {
  const beforePeak = Number(before?.max_allocated_mb)
  const afterPeak = Number(after?.max_allocated_mb)
  if (!Number.isFinite(beforePeak) || !Number.isFinite(afterPeak)) return null
  return Number((afterPeak - beforePeak).toFixed(1))
}

export async function createReportCase(
  item,
  connection,
  reportPath,
  outDir,
  session,
  logCursorRef,
  secrets,
  evidenceRef = null,
  remoteDeps = {},
) {
  const deps = {
    fetchHealth,
    requestGenerate,
    requestLogs,
    ...remoteDeps,
  }
  const evidence = evidenceRef ?? { reportPath, workerLogLines: [] }
  const resultEntry = reportCase(item)
  resultEntry.status = 'running'
  resultEntry.endpointHash = hashEndpoint(connection.endpoint)
  const pngPath = join(outDir, `${item.id}.png`)
  let healthBefore = null
  let cursorBefore = logCursorRef.value
  let workerLost = false
  try {
    try {
      healthBefore = await deps.fetchHealth(connection.endpoint, connection.token)
    } catch (error) {
      throw workerLostRecord(error, ' case /health 预检', reportPath, evidence.workerLogLines)
    }
    resultEntry.health.gpuMemoryBefore = gpuMemoryOf(healthBefore)
    const startedAt = Date.now()
    const jobId = `highres-${item.id}-${Date.now()}`
    const { preset } = item
    const response = await deps.requestGenerate(
      connection.endpoint,
      connection.token,
      {
        pipeline: item.pipeline,
        modelId: item.pipeline?.base ?? preset.repo,
        jobId,
        tasks: [
          {
            name: item.id,
            prompt: PROMPT,
            negative_prompt: PROMPT_NEGATIVE,
            seed: SEED,
            width: item.width,
            height: item.height,
            steps: preset.steps,
            cfg: preset.cfg,
          },
        ],
        ...(item.hiresFix ? { hiresFix: item.hiresFix } : {}),
      },
      {
        timeoutMs: REQUEST_TIMEOUT_MS,
        requestMs: session.provider.jobRequestTimeoutMs,
        failureGraceMs: 0,
        resumeMaxAttempts: 0,
      },
    )
    resultEntry.wallSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(1))
    const result = response.results?.[0] ?? null
    if (!result?.image_b64) {
      throw Object.assign(new Error('Worker 没有返回图片'), { code: 'empty_result' })
    }
    const png = Buffer.from(result.image_b64, 'base64')
    const actualSize = pngSize(png)
    if (!actualSize) {
      throw Object.assign(new Error('Worker 返回内容不是合法 PNG'), { code: 'invalid_png' })
    }
    await mkdir(outDir, { recursive: true })
    await writeFile(pngPath, png)
    resultEntry.status = 'done'
    resultEntry.actualSize = actualSize
    resultEntry.loadSeconds = response.load_seconds ?? null
    resultEntry.imageSeconds = result.seconds ?? null
    resultEntry.executionReport = result.executionReport ?? null
    resultEntry.resultHiresFix = result.hiresFix ?? null
    resultEntry.png = {
      path: pngPath,
      bytes: png.length,
      sha256: createHash('sha256').update(png).digest('hex'),
    }
    if (actualSize.width !== item.width || actualSize.height !== item.height) {
      throw Object.assign(
        new Error(`PNG 尺寸 ${actualSize.width}x${actualSize.height} 与请求 ${item.width}x${item.height} 不符`),
        { code: 'size_mismatch' },
      )
    }
    if (item.hiresFix && (
      !result.hiresFix
      || result.hiresFix.finalWidth !== item.width
      || result.hiresFix.finalHeight !== item.height
    )) {
      throw Object.assign(new Error('Hires Fix 执行元数据缺失或最终尺寸不符'), {
        code: 'hires_fix_contract_mismatch',
      })
    }
    console.log(
      `  DONE ${item.id}: ${actualSize.width}x${actualSize.height}, ` +
        `load=${resultEntry.loadSeconds}s, image=${resultEntry.imageSeconds}s, ` +
        `wall=${resultEntry.wallSeconds}s, PNG=${(png.length / 1024).toFixed(0)} KiB`,
    )
  } catch (error) {
    if (isWorkerConnectionError(error)) {
      workerLost = true
      resultEntry.status = 'infrastructure'
      resultEntry.error = error?.category === 'infrastructure' && error?.code === 'worker_lost'
        ? {
          ...error,
          evidencePath: reportPath,
          logLines: error.logLines?.length
            ? [...error.logLines]
            : [...evidence.workerLogLines].slice(-40),
        }
        : workerLostRecord(
          error,
          '生成请求期间',
          reportPath,
          evidence.workerLogLines,
        )
      console.log(`  STOP ${item.id}: worker_lost: ${resultEntry.error.detail}`)
    } else {
      resultEntry.status = 'failed'
      resultEntry.error = errorRecord(error, { evidencePath: reportPath, logLines: [] })
      console.log(`  FAIL ${item.id}: ${resultEntry.error.code}: ${resultEntry.error.message}`)
    }
  } finally {
    if (!workerLost) {
      try {
        const healthAfter = await deps.fetchHealth(connection.endpoint, connection.token)
        resultEntry.health.gpuMemoryAfter = gpuMemoryOf(healthAfter)
      } catch (error) {
        workerLost = true
        resultEntry.status = 'infrastructure'
        resultEntry.error = workerLostRecord(
          error,
          ' case 完成后 /health 复核',
          reportPath,
          evidence.workerLogLines,
        )
        console.log(`  STOP ${item.id}: worker_lost: ${resultEntry.error.detail}`)
      }
    }
    if (!workerLost) {
      try {
        const logs = await captureLogs(connection, cursorBefore, deps)
        const safeLines = logs.lines.map((line) => safeText(line, secrets))
        resultEntry.logLines = safeLines
        logCursorRef.value = Math.max(logCursorRef.value, logs.next)
        appendEvidenceLogs(evidence, safeLines)
      } catch (error) {
        if (isWorkerConnectionError(error)) {
          workerLost = true
          resultEntry.status = 'infrastructure'
          resultEntry.error = workerLostRecord(
            error,
            '日志证据拉取期间',
            reportPath,
            evidence.workerLogLines,
          )
          console.log(`  STOP ${item.id}: worker_lost: ${resultEntry.error.detail}`)
        } else {
          resultEntry.logCaptureError = errorRecord(error, { evidencePath: reportPath })
        }
      }
    }
    resultEntry.health.peakAllocatedDeltaMb = peakAllocatedDelta(
      resultEntry.health.gpuMemoryBefore,
      resultEntry.health.gpuMemoryAfter,
    )
    if (resultEntry.error) {
      if (!Array.isArray(resultEntry.error.logLines) || resultEntry.error.logLines.length === 0) {
        resultEntry.error.logLines = [...(evidence.workerLogLines ?? [])].slice(-40)
      }
      resultEntry.error.evidencePath = reportPath
    }
  }
  return resultEntry
}

function markCasesNotRun(report, items, causeCaseId, evidencePath, logLines = []) {
  const ids = new Set(items.map((item) => item.id))
  report.cases = report.cases.map((entry) => {
    if (!ids.has(entry.id) || entry.status !== 'planned') return entry
    return {
      ...entry,
      status: 'skipped',
      error: {
        code: 'not_run',
        category: 'skipped',
        message: causeCaseId
          ? `Worker 在 ${causeCaseId} 后失联；未发送此 case 请求`
          : 'Worker 在 case 开始前失联；未发送此 case 请求',
        evidencePath,
        logLines: [...logLines].slice(-40),
      },
    }
  })
}

export async function runSerialCases({
  report,
  runnable,
  session,
  connection,
  runCase,
  evidencePath,
}) {
  const byId = new Map(report.cases.map((item) => [item.id, item]))
  for (let index = 0; index < runnable.length; index += 1) {
    const item = runnable[index]
    const currentEndpoint = session.session.endpointUrl
    if (currentEndpoint !== connection.endpoint) {
      report.session.endpointStable = false
      const entry = byId.get(item.id)
      entry.status = 'failed'
      entry.error = preflightError('endpoint_changed', '模型切换期间 endpoint 发生变化')
      entry.error.evidencePath = evidencePath
      report.cases = report.cases.map((candidate) => (candidate.id === item.id ? entry : candidate))
      continue
    }
    console.log(`\n[${item.id}] ${item.presetId} ${item.width}x${item.height}`)
    const entry = await runCase(item)
    byId.set(item.id, entry)
    report.cases = report.cases.map((candidate) => (candidate.id === item.id ? entry : candidate))
    if (entry.status === 'infrastructure' && entry.error?.code === 'worker_lost') {
      report.fatalError = entry.error
      markCasesNotRun(
        report,
        runnable.slice(index + 1),
        item.id,
        evidencePath,
        entry.error.logLines,
      )
      break
    }
  }
  return report
}

async function waitAssignmentsEmpty(token, ourEndpoint, initialEndpointHash) {
  let list = null
  let ccu = null
  for (let attempt = 0; attempt <= Math.ceil(ENDPOINT_WAIT_SECONDS / 3); attempt += 1) {
    list = await listAssignments(token).catch(() => null)
    ccu = await ccuInfo(token).catch(() => null)
    const empty = Array.isArray(list) && list.length === 0
    const ccuZero = Number(ccu?.assignmentsCount) === 0
    const oursGone = Array.isArray(list)
      && !list.some((item) => item?.endpoint === ourEndpoint
        || hashEndpoint(item?.endpoint) === initialEndpointHash)
    if (Array.isArray(list) && empty && ccuZero && oursGone) return { list, ccu, oursGone }
    if (attempt < Math.ceil(ENDPOINT_WAIT_SECONDS / 3)) await sleep(3000)
  }
  const oursGone = Array.isArray(list)
    && !list.some((item) => item?.endpoint === ourEndpoint
      || hashEndpoint(item?.endpoint) === initialEndpointHash)
  return { list, ccu, oursGone }
}

async function live(plan, reportPath, outDir) {
  const report = makeReport(plan, 'live', reportPath)
  report.evidence.reportPath = reportPath
  const runnable = plan.cases.filter((item) => item.runnable)
  report.summary.runnable = runnable.length
  report.summary.blocked = plan.cases.length - runnable.length
  if (runnable.length === 0) {
    report.fatalError = {
      ...preflightError('no_runnable_cases', '所有 case 都被 preflight 阻止，未启动 GPU'),
      evidencePath: reportPath,
    }
    await writeReport(reportPath, report, [plan.hfToken])
    console.error(`全部 case 被阻止，未启动 GPU。报告：${reportPath}`)
    return 1
  }

  const creds = ensureWorkspaceCredentials()
  report.credentials.colab = { mode: creds.mode }
  let session = null
  let connection = null
  let ourEndpoint = null
  let beforeToken = null
  let initialEndpointHash = null
  let sessionStartedAt = null
  let readyAt = null
  const logCursorRef = { value: 0 }
  const secrets = [plan.hfToken].filter(Boolean)

  try {
    beforeToken = await accessToken({ log: sink })
    const beforeList = await listAssignments(beforeToken)
    report.assignments.before = assignmentSummary(beforeList)
    if (!Array.isArray(beforeList)) {
      throw Object.assign(new Error('无法读取 Colab assignments'), { code: 'assignment_read_failed' })
    }
    if (beforeList.length > 0) {
      throw Object.assign(
        new Error(`启动前已有 ${beforeList.length} 个 Colab assignment；拒绝清理其它实例`),
        { code: 'existing_assignments' },
      )
    }
    report.ccu.before = ccuSummary(await ccuInfo(beforeToken).catch(() => null))
    if (report.ccu.before?.assignmentsCount !== 0) {
      throw Object.assign(
        new Error(`启动前 CCU assignmentsCount=${report.ccu.before?.assignmentsCount ?? 'unknown'}`),
        { code: 'existing_ccu_assignment' },
      )
    }

    const runMoss = runnable.some((item) => item.modelAlias === 'moss')
    const pipConstraints = runMoss ? [...MOSS_PIP_CONSTRAINTS] : []
    const effective = mergeSettings(
      {},
      {
        provider: 'colab',
        colabGpu: plan.gpu,
        hfToken: plan.hfToken,
        pipConstraints,
      },
    )
    session = new SessionManager({
      ctx: { workspace: WORKSPACE },
      defaultPreset: PRELOAD_PRESET_ID,
      deps: { log: sink },
      options: {
        provider: effective.provider,
        colabGpu: effective.colabGpu,
        hfToken: plan.hfToken,
        pipConstraints,
        enableGpu: true,
        idleTimeoutSec: 900,
        provisionTimeoutMs: PROVISION_TIMEOUT_MS,
        tunnelTimeoutMs: 15 * 60 * 1000,
      },
    })

    console.log(`\nStarting one Colab ${plan.gpu} session for ${runnable.length} serial cases...`)
    sessionStartedAt = Date.now()
    session.startCount = (session.startCount || 0) + 1
    report.session.startCount = 1
    report.session.pipConstraintsApplied = pipConstraints.length > 0
    // MOSS's dependency set must not be the boot preload: its maintained manifest
    // covers more packages than the Colab image can satisfy during warm-up. Keep
    // SDXL as the fixed preload, then let the same Worker switch to each case.
    await session.start(PRELOAD_PRESET_ID, { provider: 'colab' })
    let lastTick = ''
    const snapshot = await session.ensureReady({
      timeoutMs: PROVISION_TIMEOUT_MS,
      onTick: (tick) => {
        const line = `${tick.state}/${tick.phase ?? '-'} ${tick.detail ?? ''}`.trim()
        if (line !== lastTick) {
          lastTick = line
          console.log(`  ${line}`)
        }
      },
    })
    readyAt = Date.now()
    report.session.provisionSeconds = Number(((readyAt - sessionStartedAt) / 1000).toFixed(1))
    report.session.state = snapshot.state
    connection = { endpoint: session.session.endpointUrl, token: session.secret.token }
    if (!connection.endpoint || !connection.token) {
      throw Object.assign(new Error('Session ready 但没有 endpoint/token'), {
        code: 'missing_connection',
      })
    }
    secrets.push(connection.token, connection.endpoint)
    ourEndpoint = session.handle?.assignmentEndpoint ?? null
    initialEndpointHash = hashEndpoint(connection.endpoint)
    report.session.endpointHash = initialEndpointHash
    report.session.endpointStable = true

    let workerAvailable = true
    try {
      report.health.initial = await fetchHealth(connection.endpoint, connection.token)
    } catch (error) {
      workerAvailable = false
      report.fatalError = workerLostRecord(
        error,
        '初始 /health 握手',
        reportPath,
        report.evidence.workerLogLines,
      )
      markCasesNotRun(report, runnable, null, reportPath, [])
    }
    if (workerAvailable) {
      try {
        const initialLogs = await captureLogs(connection, 0)
        const safeLines = initialLogs.lines.map((line) => safeText(line, secrets))
        logCursorRef.value = initialLogs.next
        appendEvidenceLogs(report.evidence, safeLines)
      } catch (error) {
        if (isWorkerConnectionError(error)) {
          workerAvailable = false
          report.fatalError = workerLostRecord(
            error,
            '初始日志证据拉取',
            reportPath,
            report.evidence.workerLogLines,
          )
          markCasesNotRun(report, runnable, null, reportPath, [])
        } else {
          report.initialLogError = errorRecord(error, { evidencePath: reportPath })
        }
      }
    }
    console.log(`  ready=${report.session.provisionSeconds}s endpoint=${initialEndpointHash}`)

    if (workerAvailable) {
      await runSerialCases({
        report,
        runnable,
        session,
        connection,
        evidencePath: reportPath,
        runCase: (item) => createReportCase(
          item,
          connection,
          reportPath,
          outDir,
          session,
          logCursorRef,
          secrets,
          report.evidence,
        ),
      })
    }
    if (workerAvailable && report.fatalError?.code !== 'worker_lost') {
      try {
        report.health.end = await fetchHealth(connection.endpoint, connection.token)
      } catch (error) {
        report.fatalError = workerLostRecord(
          error,
          '批次结束 /health 复核',
          reportPath,
          report.evidence.workerLogLines,
        )
      }
    }
  } catch (error) {
    report.fatalError = isWorkerConnectionError(error)
      ? workerLostRecord(error, '会话执行', reportPath, report.evidence.workerLogLines)
      : errorRecord(error, { evidencePath: reportPath, logLines: [] })
    if (report.fatalError.code === 'worker_lost') {
      markCasesNotRun(report, runnable, null, reportPath, report.evidence.workerLogLines)
    }
    console.error(`执行中止：${report.fatalError.code}: ${report.fatalError.message}`)
  } finally {
    report.session.state = session?.session?.state ?? report.session.state
    if (session) {
      console.log('\nStopping the single Colab session...')
      await session.stop().catch((error) => {
        console.error(`stop() 异常：${safeText(error?.message ?? error, secrets)}`)
      })
      const afterToken = await accessToken({ log: sink }).catch(() => null)
      const cleanup = afterToken
        ? await waitAssignmentsEmpty(afterToken, ourEndpoint, initialEndpointHash)
        : { list: null, ccu: null, oursGone: false }
      report.assignments.after = assignmentSummary(cleanup.list)
      report.assignments.ourReleased = cleanup.oursGone
      report.ccu.after = ccuSummary(cleanup.ccu)
      if (report.ccu.before?.currentBalance != null && report.ccu.after?.currentBalance != null) {
        report.ccu.delta = Number((report.ccu.before.currentBalance - report.ccu.after.currentBalance).toFixed(4))
      }
      session.dispose()
    }

    report.summary.completed = report.cases.filter((item) => item.status === 'done').length
    report.summary.failed = report.cases.filter((item) => item.status === 'failed').length
    report.summary.infrastructure = report.cases.filter((item) => item.status === 'infrastructure').length
    report.summary.skipped = report.cases.filter((item) => item.status === 'skipped').length
    report.summary.blocked = report.cases.filter((item) => item.status === 'blocked').length
    report.checks = [
      {
        name: 'single_session',
        ok: report.session.startCount <= 1,
        detail: `startCount=${report.session.startCount}`,
      },
      {
        name: 'endpoint_stable',
        ok: report.session.endpointStable === true,
        detail: `endpointHash=${report.session.endpointHash ?? 'none'}`,
      },
      {
        name: 'assignments_cleared',
        ok: report.assignments.after.count === 0 && report.assignments.ourReleased === true,
        detail: `after=${report.assignments.after.count ?? 'unknown'}`,
      },
      {
        name: 'ccu_assignments_zero',
        ok: report.ccu.after?.assignmentsCount === 0,
        detail: `after=${report.ccu.after?.assignmentsCount ?? 'unknown'}`,
      },
    ]
    report.ok =
      !report.fatalError
      && report.summary.blocked === 0
      && report.summary.failed === 0
      && report.summary.infrastructure === 0
      && report.summary.skipped === 0
      && report.summary.completed === runnable.length
      && report.checks.every((item) => item.ok)
    await writeReport(reportPath, report, secrets)
    console.log(`\nReport: ${reportPath}`)
    console.log(
      `Completed ${report.summary.completed}/${runnable.length}; failed ${report.summary.failed}; ` +
        `infrastructure ${report.summary.infrastructure}; skipped ${report.summary.skipped}; ` +
        `blocked ${report.summary.blocked}; ` +
        `assignments ${report.assignments.before.count ?? '?'}→${report.assignments.after.count ?? '?'}; ` +
        `CCU assignmentsCount ${report.ccu.before?.assignmentsCount ?? '?'}→${report.ccu.after?.assignmentsCount ?? '?'}`,
    )
  }
  return report.ok ? 0 : 1
}

async function main() {
  if (HELP) {
    console.log(usage())
    return 0
  }
  validateCli()
  const gpu = String(argValue('--gpu') || 'L4').trim().toUpperCase()
  if (!GPU_MEMORY_GB[gpu]) {
    throw Object.assign(new Error(`--gpu 只支持 T4 / L4（收到 ${gpu || '(empty)'}）`), {
      code: 'invalid_gpu',
    })
  }
  const reportPath = resolve(WORKSPACE, argValue('--report') || '.tmp/colab/highres-acceptance.json')
  const outDir = resolve(WORKSPACE, argValue('--out') || '.tmp/colab/highres-acceptance')
  if (CHECK_ONLY && DRY_RUN) {
    throw Object.assign(new Error('--check 与 --dry-run 只能二选一'), { code: 'invalid_cli' })
  }

  const plan = await buildPlan(gpu)
  if (CHECK_ONLY) {
    await offline('check', plan, reportPath)
    return 0
  }
  if (DRY_RUN) {
    await offline('dry-run', plan, reportPath)
    return 0
  }
  return live(plan, reportPath, outDir)
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : null
const modulePath = resolve(fileURLToPath(import.meta.url))
if (invokedPath === modulePath) {
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((error) => {
      console.error(`失败：${safeText(error?.message ?? error)}`)
      process.exitCode = 1
    })
}

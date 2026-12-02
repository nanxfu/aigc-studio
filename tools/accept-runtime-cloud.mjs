/** Targeted maintained-plan cloud bridge acceptance. Uses existing software
 * credentials; owns and releases only the session created by this invocation.
 * node tools/accept-runtime-cloud.mjs --provider kaggle|colab --model <id> */
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { PRESETS } from '../shared/contract.js'
import { SessionManager } from '../server/session.js'
import { JobQueue } from '../server/jobs/queue.js'
import { createRuntimeEnvironment } from '../server/runtime-environment.js'
import { fetchHealth, requestLogs } from '../server/remote.js'
import { readHfToken } from './verify-model.mjs'
import * as direct from '../server/kaggle-direct.js'
import { accessToken, ccuInfo, listAssignments } from '../server/colab/client.js'
import { logText } from '../server/redact.js'

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? fallback : process.argv[i + 1] }
const root = resolve('.')
const provider = arg('provider', 'kaggle')
assert(['kaggle', 'colab'].includes(provider))
const jobTimeoutMinutes = Number(arg('job-timeout-minutes', '15'))
const runTimeoutMinutes = Number(arg('run-timeout-minutes', '40'))
assert(Number.isFinite(jobTimeoutMinutes) && jobTimeoutMinutes >= 1 && jobTimeoutMinutes <= 120)
assert(Number.isFinite(runTimeoutMinutes) && runTimeoutMinutes >= jobTimeoutMinutes && runTimeoutMinutes <= 150)
const model = PRESETS.find(item => item.id === arg('model', provider === 'kaggle' ? 'flux2-klein-4b' : 'qwen-image-2.1'))
assert(model?.runtimePlans)
const variantId = arg('variant', 'full')
const size = Number(arg('size', String(model.size)))
assert(Number.isInteger(size) && model.sizeOptions.includes(size), 'size must be a maintained model size')
const promptFile = arg('prompt-file', '')
const prompt = promptFile ? (await readFile(resolve(promptFile), 'utf8')).trim()
  : 'A red-crowned crane standing in a misty lotus pond at dawn, soft light, fine detail'
const generationTier = model.id === 'flux2-klein-4b' ? (variantId === 'quality' ? 'quality' : 'fast') : 'default'
const out = join(root, 'bench-results/runtime-cloud', `${new Date().toISOString().replace(/[:.]/g, '-')}-${provider}`)
const workspace = join(out, 'workspace')
await mkdir(workspace, { recursive: true })
process.env.AIGC_STUDIO_COLAB_CREDENTIALS ||= join(root, '.aigc-studio-data/credentials/colab-credentials.json')
const hfToken = await readHfToken({ settingsFile: join(root, '.aigc-studio-data/workspace/.aigc-studio/settings.json') })
const ctx = { get: name => name === 'workingDirectory' ? { defaultDirectory: workspace } : undefined }
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const report = { startedAt: new Date().toISOString(), provider, modelId: model.id, variantId, generationTier,
  status: 'starting', checks: [], samples: [], outputDirectory: out, hfTokenConfigured: Boolean(hfToken) }
const save = () => writeFile(join(out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`)
const emit = message => console.log(`[${new Date().toISOString()} ${provider}] ${message}`)
const sleep = ms => new Promise(yes => setTimeout(yes, ms))
let queue, session, telemetry, deadlineTimer, stopping = false
async function cleanup() {
  if (stopping) return
  stopping = true
  clearInterval(telemetry); clearTimeout(deadlineTimer)
  queue?.dispose()
  if (session) {
    const ownedEndpoint = session.handle?.assignmentEndpoint
    const ownedKernel = session.handle?.kernelId
    report.ownedKernelId = provider === 'kaggle' ? ownedKernel : undefined
    await session.stop().catch(error => { report.cleanupError = error.message })
    session.dispose()
    if (provider === 'colab') {
      const token = await accessToken({ log: quiet })
      const assignments = await listAssignments(token)
      report.cleanup = { ownedAssignmentReleased: !assignments.some(item => item.endpoint === ownedEndpoint), remainingAssignments: assignments.length }
      report.usageAfter = await usage()
    } else {
      if (ownedKernel) await direct.deleteKernel(null, ownedKernel).catch(() => false)
      const status = ownedKernel ? await direct.kernelStatus(null, ownedKernel).catch(() => ({ ok: false })) : null
      report.cleanup = { sessionState: session.snapshot().state,
        kernelEndedOrMissing: status ? status.missing === true || ['COMPLETE', 'ERROR', 'CANCELLED'].includes(status.status) : null }
      report.usageAfter = await usage()
    }
  }
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => {
  report.status = 'interrupted'
  try { await cleanup() } finally { await save(); process.exit(1) }
})
async function usage() {
  if (provider === 'colab') {
    const token = await accessToken({ log: quiet })
    const value = await ccuInfo(token)
    return { balance: value.currentBalance, hourlyRate: value.consumptionRateHourly, assignmentCount: value.assignmentsCount }
  }
  const value = await direct.probeKaggle(null, { timeoutMs: 15000, quotaTimeoutMs: 15000 })
  return { auth: value.auth?.ok, remainingHours: value.quota?.remainingHours }
}
async function sample() {
  const connection = session.connection()
  if (!connection.endpoint || !connection.token) return
  const health = await fetchHealth(connection.endpoint, connection.token, 20000)
  const value = { at: new Date().toISOString(), phase: health.phase, hardware: health.hardware, resources: health.resources,
    gpuMemory: health.gpu_memory, versions: health.versions, jobsDone: health.jobs_done }
  report.samples.push(value)
  return health
}
async function generate(label, extras = {}) {
  const start = Date.now()
  const submitted = await queue.submitPrepared({ presetId: model.id, provider, generationTier, variantId,
    prompt, width: size, height: size, seed: 42, count: 1, ...extras })
  assert(submitted.ok, submitted.message)
  emit(`${label} submitted: ${submitted.job.id}`)
  const job = await queue.waitFor(submitted.job.id, jobTimeoutMinutes * 60 + 30)
  assert.equal(job.status, 'done', `${job.error?.code}: ${job.error?.message}`)
  const meta = JSON.parse(await readFile(join(workspace, job.output.metaFile), 'utf8'))
  assert.equal(meta.runtimePlan.planDigest, submitted.job.runtimePlan.planDigest)
  const png = await readFile(join(workspace, job.output.images[0].path))
  assert.equal(png.readUInt32BE(16), size); assert.equal(png.readUInt32BE(20), size)
  await writeFile(join(out, `${label}.png`), png)
  const record = { label, seconds: (Date.now() - start) / 1000, runtimePlan: job.runtimePlan, output: job.output, uncertainties: meta.execution.uncertainties }
  report.checks.push(record)
  await sample(); await save()
  emit(`${label} passed in ${record.seconds}s`)
  return job
}
try {
  report.usageBefore = await usage()
  await save(); emit(`authorized credentials ready; report ${out}`)
  const deps = provider === 'kaggle' ? {
    kaggleUsername: direct.kaggleUsername, pushKernel: direct.pushKernel, kernelStatus: direct.kernelStatus,
    kernelLogs: direct.kernelLogs, deleteKernel: direct.deleteKernel, log: quiet,
  } : { log: quiet }
  const environment = createRuntimeEnvironment({ getSession: () => session })
  session = new SessionManager({ ctx, defaultPreset: model.id, deps, options: {
    provider, colabGpu: arg('gpu', 'L4'), colabHighRam: false, hfToken,
    pipConstraints: ['diffusers==0.43.0'], idleTimeoutSec: 600, provisionTimeoutMs: 25 * 60000,
    tunnelTimeoutMs: 5 * 60000, tickMs: 3000, healthyIntervalMs: 15000,
    inspectRuntimeEnvironment: (id, model) => environment.inspect(id, model),
  } })
  queue = new JobQueue({ ctx, session, defaultPreset: model.id, options: {
    getProvider: () => provider, generateTimeoutMs: jobTimeoutMinutes * 60000,
    getHfToken: () => hfToken,
    inspectRuntimeEnvironment: (id, model) => environment.inspect(id, model),
  } })
  deadlineTimer = setTimeout(async () => { report.status = 'timeout'; await cleanup(); await save(); process.exit(1) }, runTimeoutMinutes * 60000)
  const start = Date.now()
  await session.start(model.id, { provider, generationTier, variantId })
  if (provider === 'kaggle') report.ownedKernelId = session.handle?.kernelId
  await save()
  let last
  while (!session.isReady) {
    const value = session.snapshot()
    if (value.state === 'error') throw new Error(`${value.error?.code}: ${value.error?.message}`)
    const status = `${value.state}/${value.phase}: ${value.detail}`
    if (status !== last) { emit(status); last = status; report.stage = status; await save() }
    if (Date.now() - start > 28 * 60000) throw new Error('Session readiness timeout')
    await sleep(3000)
  }
  report.startupSeconds = (Date.now() - start) / 1000
  const health = await sample()
  assert.equal(health.capabilities.maintained_plans, true)
  assert.equal(health.versions.diffusers, '0.43.0')
  report.sessionPlan = session.snapshot().runtimePlan
  report.status = 'generating'; await save(); emit(`ready ${report.startupSeconds}s ${health.device}, cards=${health.device_count}`)
  let sampling = false
  telemetry = setInterval(async () => { if (sampling) return; sampling = true; try { await sample(); await save() } catch {} finally { sampling = false } }, 10000)
  const first = await generate('text-to-image')
  if (model.supportsReference) await generate('reference', { references: [first.output.images[0].path], seed: 43,
    prompt: 'The same red-crowned crane from the reference standing in a snowy garden, soft light, fine detail' })
  await generate('warm-repeat', { seed: 44 })
  const connection = session.connection()
  const logs = await requestLogs(connection.endpoint, connection.token, 0, 30000).catch(() => null)
  if (logs) await writeFile(join(out, 'worker-logs.json'), `${JSON.stringify(logs, null, 2)}\n`)
  report.status = 'passed'
} catch (error) {
  report.status = 'failed'; report.error = error.message; emit(`FAILED ${error.message}`); process.exitCode = 1
  if (session?.handle) {
    // Provider logs may contain tunnel tokens; keep a short diagnosis only.
    const logs = await session.provider.readLogs(session, session.handle).catch(() => '')
    report.failureLog = logText(String(logs || ''), 10000)
  }
} finally {
  await cleanup().catch(error => { report.cleanupError = error.message })
  if (report.cleanupError || report.cleanup?.ownedAssignmentReleased === false || report.cleanup?.kernelEndedOrMissing === false) {
    report.status = 'cleanup-failed'; process.exitCode = 1
  }
  report.finishedAt = new Date().toISOString(); await save(); emit(`finished ${report.status}`)
}

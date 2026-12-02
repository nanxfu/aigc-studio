/** Fixed-plan nine-dimension benchmark on one owned Salad GPU.
 * Kaggle dual T4 cannot fit either full BF16 component under current offload plans.
 * node --env-file=.env tools/probes/bench-krea-moss.mjs [--models krea-2,moss-image] [--dry-run]
 */
import assert from 'node:assert/strict'
import { randomBytes, createHash } from 'node:crypto'
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises'
import { resolve, join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createZip, collectBundleEntries } from '../../server/bundle.js'
import { createSaladApi, buildSaladContainerSpec } from '../../server/providers/salad.js'
import { PRESETS } from '../../shared/contract.js'
import { BENCH_DIMS } from '../bench-9dim-prompts.mjs'
import { readHfToken } from '../verify-model.mjs'
import { resolveHostRuntimePlan } from '../../server/runtime-plans.js'
import { SessionManager } from '../../server/session.js'
import { JobQueue } from '../../server/jobs/queue.js'
import { createRuntimeEnvironment } from '../../server/runtime-environment.js'
import { fetchHealth, requestLogs } from '../../server/remote.js'
import { redactLogText } from '../../server/redact.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? fallback : process.argv[i + 1] }
const ids = arg('models', 'krea-2,moss-image').split(',')
assert(ids.length && ids.every(id => ['krea-2', 'moss-image'].includes(id)))
const models = ids.map(id => PRESETS.find(model => model.id === id))
const runId = new Date().toISOString().replace(/[:.]/g, '-')
const out = join(root, 'bench-results/krea-moss-9dim', runId)
const groupName = `aigc-km9-${randomBytes(5).toString('hex')}`
const token = randomBytes(32).toString('hex')
const report = { startedAt: new Date().toISOString(), status: 'preparing', groupName, models: ids,
  dimensions: BENCH_DIMS.map(dim => ({ id: dim.id, seed: dim.seed, prompt: dim.prompt })), checks: [], samples: [], events: [] }
if (process.argv.includes('--dry-run')) {
  for (const model of models) assert(resolveHostRuntimePlan(model, {}, 'private-worker', { licenseAccepted: true }).ok)
  console.log(`Dry run: ${ids.join(', ')} x ${BENCH_DIMS.length}; fixed snapshots, same prompts/seeds, no resource created.`)
  process.exit(0)
}
await mkdir(out, { recursive: true })
async function atomic(path, content) { const temp = path + '.tmp'; await writeFile(temp, content); await rename(temp, path) }
const save = () => atomic(join(out, 'report.json'), JSON.stringify(report, null, 2))
const emit = message => console.log(`[${new Date().toISOString()}] ${message}`)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const cfg = { org: String(process.env.SALAD_ORG || '').toLowerCase(), project: String(process.env.SALAD_PROJECT || 'default').toLowerCase(), apiKey: process.env.SALAD_API_KEY }
assert(cfg.org && cfg.apiKey, 'Missing Salad configuration')
const hfToken = await readHfToken({ settingsFile: join(root, '.aigc-studio-data/workspace/.aigc-studio/settings.json') })
assert(hfToken, 'HF token required')
const api = createSaladApi({ timeoutMs: 90000 })
let attempted = false, runningAt = null, endpoint, session, queue, cleaning = null
async function cleanup() {
  if (cleaning) return cleaning
  cleaning = (async () => {
    queue?.dispose()
    if (session) { await session.stop().catch(() => {}); session.dispose() }
    if (attempted) {
      report.cleanup = { confirmedAbsent: false }
      for (let attempt = 0; attempt < 4; attempt++) {
        try { await api.deleteContainer({ ...cfg, name: groupName }); report.cleanup.deleteRequested = true } catch (error) { report.cleanup.error = redactLogText(error.message) }
        const remaining = await api.getContainer({ ...cfg, name: groupName, allow404: true }).catch(() => undefined)
        if (remaining === null) { report.cleanup.confirmedAbsent = true; break }
        await sleep(2000)
      }
    }
    report.finishedAt = new Date().toISOString()
    report.estimatedGpuCostUsd = runningAt ? (Date.now() - runningAt) / 3600000 * report.hourlyPrice : 0
    await save()
  })()
  return cleaning
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { report.status = 'interrupted'; await cleanup(); process.exit(1) })
const hardDeadline = setTimeout(async () => { report.status = 'timeout'; await cleanup(); process.exit(1) }, 100 * 60000)
async function health() {
  const value = await fetchHealth(endpoint, token, 15000)
  report.samples.push({ at: new Date().toISOString(), phase: value.phase, hardware: value.hardware,
    versions: value.versions, resources: value.resources, gpuMemory: value.gpu_memory })
  return value
}
async function runDimension(model, dim) {
  const start = Date.now()
  const submitted = await queue.submitPrepared({ presetId: model.id, provider: 'private-worker', variantId: 'full',
    generationTier: 'default', prompt: dim.prompt, width: 1024, height: 1024, steps: model.steps,
    cfg: model.cfg, count: 1, seed: dim.seed })
  assert(submitted.ok, submitted.message)
  report.current = { modelId: model.id, dimId: dim.id, jobId: submitted.job.id }; await save()
  let result, previous = '', sampledAt = 0
  const deadline = Date.now() + 22 * 60000
  do {
    result = await queue.waitFor(submitted.job.id, 10)
    const status = `${result.status}/${result.progress?.step ?? ''}/${result.stage || ''}`
    if (status !== previous) { emit(`${model.id}/${dim.id} ${status}`); previous = status }
    if (Date.now() - sampledAt > 15000) { sampledAt = Date.now(); await health().catch(() => {}); await save() }
    if (['done', 'failed', 'cancelled'].includes(result.status)) break
  } while (Date.now() < deadline)
  assert.equal(result.status, 'done', result.error?.message || 'Dimension timed out')
  const output = result.output.images[0]
  const png = await readFile(join(out, 'workspace', output.path))
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  assert.equal(png.readUInt32BE(16), 1024); assert.equal(png.readUInt32BE(20), 1024)
  const meta = JSON.parse(await readFile(join(out, 'workspace', result.output.metaFile), 'utf8'))
  assert.equal(meta.runtimePlan.planDigest, submitted.job.runtimePlan.planDigest)
  const snapshot = await health()
  const record = { presetId: model.id, presetLabel: model.label, dimId: dim.id, dimIndex: dim.index,
    titleZh: dim.titleZh, titleEn: dim.titleEn, prompt: dim.prompt, seed: dim.seed, width: 1024, height: 1024,
    steps: model.steps, cfg: model.cfg, seconds: output.seconds, elapsedSeconds: (Date.now() - start) / 1000,
    pngBytes: png.length, sha256: createHash('sha256').update(png).digest('hex'), provider: 'salad',
    executionProvider: 'private-worker', device: snapshot.device, gpuMemory: snapshot.gpu_memory,
    versions: snapshot.versions, runtimePlan: result.runtimePlan, workspaceImagePath: output.path,
    generatedAt: new Date().toISOString(), report: join(out, 'report.json') }
  const dir = join(root, 'bench-results/9dim', model.id)
  await mkdir(dir, { recursive: true })
  await atomic(join(dir, dim.id + '.png'), png)
  await atomic(join(dir, dim.id + '.json'), JSON.stringify(record, null, 2))
  report.checks.push(record); report.current = null; await save()
  emit(`${model.id}/${dim.id} PASS inference=${output.seconds}s total=${record.elapsedSeconds}s`)
}
try {
  report.access = []
  for (const model of models) {
    const source = model.editions[0].source
    const response = await fetch(`https://huggingface.co/${source.repo}/resolve/${source.revision}/model_index.json`, { headers: { Authorization: `Bearer ${hfToken}` }, signal: AbortSignal.timeout(30000) })
    report.access.push({ modelId: model.id, status: response.status })
    assert(response.ok, `${model.id} access HTTP ${response.status}`)
  }
  const gpuDoc = await api.listGpuClasses(cfg)
  const gpu = gpuDoc.items.find(item => item.name === 'RTX A6000 (48 GB)')
  assert(gpu)
  report.gpu = { id: gpu.id, name: gpu.name }
  report.hourlyPrice = Number(gpu.prices.find(item => item.priority === 'medium').price)
  const entries = await collectBundleEntries()
  const requirements = (await readFile(join(root, 'tools/probes/requirements.txt'), 'utf8')) + '\ntorch==2.9.1\ntorchvision==0.24.1\n'
  entries.push({ name: 'probe-requirements.txt', data: requirements })
  const packed = createZip(entries)
  report.bundleSha256 = createHash('sha256').update(packed).digest('hex')
  const encoded = packed.toString('base64')
  const bootstrap = await readFile(join(root, 'tools/probes/source-worker-bootstrap.py'))
  const environment = { AIGC_BUNDLE_PARTS: String(Math.ceil(encoded.length / 60000)), AIGC_BUNDLE_SHA256: report.bundleSha256,
    AIGC_BOOTSTRAP: bootstrap.toString('base64'), HF_HUB_DISABLE_XET: '1', HF_XET_HIGH_PERFORMANCE: '0',
    PYTORCH_CUDA_ALLOC_CONF: 'expandable_segments:False', AIGC_WORKER_CPU_OFFLOAD: 'auto', PIP_NO_INPUT: '1' }
  for (let i = 0, start = 0; start < encoded.length; start += 60000, i++) environment['AIGC_BUNDLE_' + i] = encoded.slice(start, start + 60000)
  const spec = buildSaladContainerSpec({ hfToken, groupName, gpu: { id: gpu.id, vramGb: 48 }, tier: 'medium',
    workerToken: token, image: 'pytorch/pytorch:2.9.1-cuda12.8-cudnn9-runtime', countryCodes: [], presetId: 'moss-krea-9dim' })
  Object.assign(spec.container.environment_variables, environment)
  spec.container.command = ['python', '-u', '-c', "import base64,os;exec(compile(base64.b64decode(os.environ.pop('AIGC_BOOTSTRAP')),'<aigc-bootstrap>','exec'))"]
  spec.container.resources.cpu = 4; spec.container.resources.memory = 49152; spec.container.resources.storage_amount = 120 * 1024 ** 3
  spec.restart_policy = 'never'
  report.image = spec.container.image
  await save(); attempted = true
  const created = await api.createContainer({ ...cfg, body: spec })
  endpoint = `https://${created.networking.dns}`
  report.status = 'provisioning'; await save()
  emit(`Created ${groupName} ${gpu.name} $${report.hourlyPrice}/h; report ${out}`)
  const readyDeadline = Date.now() + 24 * 60000
  let last = ''
  while (Date.now() < readyDeadline) {
    const container = await api.getContainer({ ...cfg, name: groupName })
    if (container.current_state?.status === 'running' && !runningAt) runningAt = Date.now()
    try {
      const state = await fetchHealth(endpoint, token, 6000)
      if (state.phase === 'error') { report.bootstrap = state; throw Object.assign(new Error(state.error || state.detail || 'Worker error'), { fatal: true }) }
      if (state.phase === 'ready') { report.health = state; break }
      report.bootstrap = state
    } catch (error) { if (error.fatal) throw error }
    const label = `${container.current_state?.status}/${report.bootstrap?.stage || ''}`
    if (last !== label) { emit(label); last = label; report.events.push({ at: new Date().toISOString(), label }) }
    await save(); await sleep(7000)
  }
  assert.equal(report.health?.phase, 'ready', 'Provisioning timed out')
  const workspace = join(out, 'workspace'); await mkdir(workspace, { recursive: true })
  const ctx = { get: name => name === 'workingDirectory' ? { defaultDirectory: workspace } : undefined }
  const environmentInspector = createRuntimeEnvironment({ getSession: () => session })
  session = new SessionManager({ ctx, defaultPreset: models[0].id, options: {
    provider: 'private-worker', hfToken, workerEndpoint: endpoint, workerToken: token, tickMs: 2000,
    inspectRuntimeEnvironment: (provider, model) => environmentInspector.inspect(provider, model),
  } })
  await session.start(models[0].id)
  await session.ensureReady({ timeoutMs: 60000 })
  queue = new JobQueue({ ctx, session, defaultPreset: models[0].id, options: { getProvider: () => 'private-worker',
    getHfToken: () => hfToken, generateTimeoutMs: 22 * 60000,
    inspectRuntimeEnvironment: (provider, model) => environmentInspector.inspect(provider, model) } })
  report.status = 'generating'; await save()
  for (const model of models) for (const dim of BENCH_DIMS) await runDimension(model, dim)
  assert.equal(report.checks.length, models.length * BENCH_DIMS.length)
  report.status = 'passed'
} catch (error) { report.status = 'failed'; report.error = redactLogText(error.message); emit(`FAILED ${report.error}`); process.exitCode = 1 }
finally {
  clearTimeout(hardDeadline)
  if (endpoint) try { const logs = await requestLogs(endpoint, token, 0, 20000); await writeFile(join(out, 'worker-logs.json'), redactLogText(JSON.stringify(logs, null, 2))) } catch {}
  await cleanup()
  if (attempted && !report.cleanup.confirmedAbsent) { report.status = 'cleanup-failed'; await save(); process.exitCode = 1 }
  emit(`Finished ${report.status}; ${report.checks.length} samples; removed=${report.cleanup?.confirmedAbsent}; estimated $${report.estimatedGpuCostUsd.toFixed(4)}`)
}

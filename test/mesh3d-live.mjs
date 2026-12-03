/** Real Kaggle geometry acceptance. Explicit invocation consumes free GPU quota.
 * MESH3D_LIVE_ACCELERATOR selects the request; health.hardware is the actual card.
 * MESH3D_LIVE_QUEUE_MINUTES bounds the queue wait (default 15).
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SessionManager } from '../server/session.js'
import * as kaggle from '../server/kaggle/direct.js'
import { downloadArtifact, fetchHealth, requestLogs, submitGenerate, waitForJob } from '../server/remote.js'
import { inspectGlb } from '../server/mesh3d.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const out = join(root, 'bench-results', 'mesh3d-live', new Date().toISOString().replace(/[:.]/g, '-'))
const source = resolve(root, process.argv[2] || 'bench-results/gpu-live/2026-11-23T15-36-01/02-cutout-birefnet.png')
const provider = (process.env.MESH3D_LIVE_PROVIDER || 'kaggle').trim().toLowerCase()
assert.ok(['kaggle', 'colab'].includes(provider), `Unsupported provider: ${provider}`)
const accelerator = process.env.MESH3D_LIVE_ACCELERATOR || (provider === 'colab' ? 'T4' : 'NvidiaTeslaT4')
const queueMinutes = Number(process.env.MESH3D_LIVE_QUEUE_MINUTES || 15)
assert.ok(
  provider === 'colab'
    ? ['T4', 'L4', 'A100'].includes(accelerator)
    : ['NvidiaTeslaT4', 'NvidiaTeslaP100'].includes(accelerator),
  `Unsupported accelerator ${accelerator} for ${provider}`,
)
assert.ok(Number.isFinite(queueMinutes) && queueMinutes > 0 && queueMinutes <= 60, 'Queue timeout must be 1–60 minutes')
const ctx = {
  get(name) { if (name === 'workingDirectory') return { defaultDirectory: out } },
  webServer: { getOrigin: () => '' },
  subprocess: {
    async resolveExecutable(name) { return name },
    spawn({ argv, cwd, signal }) {
      const child = spawn(argv[0], argv.slice(1), { cwd: cwd || root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      const stdout = [], stderr = []
      child.stdout.on('data', (data) => stdout.push(data)); child.stderr.on('data', (data) => stderr.push(data))
      const done = new Promise((resolveDone) => { child.on('error', (error) => resolveDone({ exitCode: -1, error: error.message })); child.on('close', (code) => resolveDone({ exitCode: code })) })
      signal?.addEventListener('abort', () => child.kill(), { once: true })
      return { done, waitForExit: () => done, terminate: async () => child.kill(), collected: {
        stdout: { readFrom: () => ({ text: Buffer.concat(stdout).toString() }) },
        stderr: { readFrom: () => ({ text: Buffer.concat(stderr).toString() }) },
      } }
    },
  },
}
const session = new SessionManager({
  ctx,
  provider,
  defaultPreset: 'hunyuan3d-2mini',
  options: {
    enableGpu: true,
    accelerator,
    idleTimeoutSec: 900,
    provisionTimeoutMs: queueMinutes * 60 * 1000,
    tunnelTimeoutMs: 10 * 60 * 1000,
    kernelTimeoutSec: 3600,
  },
  ...(provider === 'kaggle'
    ? {
        deps: {
          kaggleUsername: kaggle.kaggleUsername,
          pushKernel: kaggle.pushKernel,
          kernelStatus: kaggle.kernelStatus,
          kernelLogs: kaggle.kernelLogs,
          deleteKernel: kaggle.deleteKernel,
        },
      }
    : {}),
})
const report = { provider, source, accelerator, startedAt: new Date().toISOString(), rounds: [], transitions: [] }
await mkdir(out, { recursive: true })
const persist = () => writeFile(join(out, 'report.json'), JSON.stringify(report, null, 2))
let connection
try {
  const image = (await readFile(source)).toString('base64')
  const snapshot = await session.start('hunyuan3d-2mini')
  report.kernelId = snapshot.kernelId
  if (snapshot.state === 'error') throw new Error(snapshot.error?.message || 'Kernel start failed')
  console.log('Kernel pushed:', snapshot.kernelId)
  await persist()
  let last = ''
  await session.ensureReady({ timeoutMs: queueMinutes * 60 * 1000, onTick(state) {
    const label = `${state.state}/${state.phase}/${state.kernelStatus}`
    if (label !== last) {
      console.log(label); last = label
      report.transitions.push({ at: new Date().toISOString(), state: state.state, phase: state.phase, kernelStatus: state.kernelStatus })
    }
  } })
  connection = session.connection()
  report.health = await fetchHealth(connection.endpoint, connection.token)
  report.actualHardware = report.health.hardware || { gpu_name: report.health.device }
  console.log('Actual GPU:', report.actualHardware.gpu_name)
  report.readyAt = new Date().toISOString()
  await persist()
  for (let index = 0; index < 3; index++) {
    const started = Date.now()
    const job = await submitGenerate(connection.endpoint, connection.token, { tool: 'mesh3d',
      jobId: `mesh-live-${Date.now()}-${index}`, reference: { image_b64: image },
      mesh3d: { model: 'hunyuan3d-2mini', targetFaces: 40000, texture: false }, result_mode: 'binary' })
    report.activeJob = { id: job.job_id, round: index + 1, submittedAt: new Date().toISOString() }
    await persist()
    let progress = ''
    const result = await waitForJob(connection.endpoint, connection.token, job.job_id, { timeoutMs: 15 * 60 * 1000,
      onProgress(state) { const next = JSON.stringify(state.progress); if (next !== progress) { console.log(`round ${index + 1}: ${next}`); progress = next } } })
    const artifact = result.results[0]
    assert.equal(artifact.media_type, 'model/gltf-binary')
    assert.equal(result.results.length, 1)
    const destPath = join(out, `0${index + 1}.glb`)
    await downloadArtifact(connection.endpoint, connection.token, job.job_id, 0, { destPath, sha256: artifact.sha256 })
    const inspection = inspectGlb(await readFile(destPath))
    assert.equal(inspection.ok, true, inspection.message)
    const health = await fetchHealth(connection.endpoint, connection.token)
    const seconds = Number(artifact.seconds)
    const peak = Number(health.gpu_memory?.max_allocated_mb)
    const gates = {
      geometry: inspection.stats.triangles > 0 && inspection.stats.triangles <= 40000,
      bytes: inspection.stats.bytes <= 30 * 1024 * 1024,
      seconds: Number.isFinite(seconds) && seconds <= 120,
      peakMemory: Number.isFinite(peak) && peak <= 8192,
      released: Number(health.gpu_memory?.allocated_mb) <= 512,
    }
    report.rounds.push({ wallSeconds: (Date.now() - started) / 1000, result, inspection, gpuMemory: health.gpu_memory, gates })
    report.activeJob = null
    await persist()
    console.log(`round ${index + 1} passed: ${inspection.stats.triangles} triangles`)
  }
  report.acceptance = report.rounds.length === 3 && report.rounds.every((round) => Object.values(round.gates).every(Boolean)) ? 'pass' : 'fail'
  if (report.acceptance !== 'pass') process.exitCode = 1
} catch (error) {
  report.error = { message: error.message, code: error.code }
  report.acceptance = report.rounds.length || report.activeJob ? 'fail' : 'not-run'
  console.error('3D live failed:', error.message)
  process.exitCode = 1
} finally {
  if (provider === 'kaggle' && report.kernelId) {
    const logs = await kaggle.kernelLogs(ctx, report.kernelId).catch(() => null)
    await writeFile(join(out, 'kernel-logs.json'), JSON.stringify(logs, null, 2))
  }
  if (connection) {
    const logs = await requestLogs(connection.endpoint, connection.token).catch(() => null)
    await writeFile(join(out, 'logs.json'), JSON.stringify(logs, null, 2))
  }
  report.stopped = await session.stop().then((state) => ({ state: state.state }), (error) => ({ error: error.message }))
  session.dispose()
  if (provider === 'kaggle' && report.kernelId) {
    report.kernelCleanup = await kaggle.deleteKernel(ctx, report.kernelId).then((result) => ({ ok: result.ok, missing: result.missing }), (error) => ({ ok: false, error: error.message }))
    const status = await kaggle.kernelStatus(ctx, report.kernelId).catch(() => null)
    report.kernelAfterCleanup = status ? { ok: status.ok, status: status.status, missing: status.missing } : null
  }
  report.finishedAt = new Date().toISOString()
  await writeFile(join(out, 'report.json'), JSON.stringify(report, null, 2))
  console.log('Report:', out, 'shutdown:', report.stopped.state || report.stopped.error)
}

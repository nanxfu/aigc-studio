/** Regression coverage for production telemetry failures; no external network/GPU. */
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hostErrorCodes, TIMEOUTS } from '../shared/contract.js'
import { ProviderError, classifyPushErrorKind, providerFailureCode, remoteBootFailureCode, PROVIDER_ERROR_CODES } from '../server/providers/provider.js'
import { KaggleProvider } from '../server/providers/kaggle.js'
import { classifyLocalDownloadFailure } from '../server/local-gpu/setup.js'
import { createTelemetryRoutes } from '../server/routes/telemetry.js'
import { createUpdater } from '../electron/updater.mjs'
import { SessionManager } from '../server/session.js'
import { emptySession } from '../server/session/state.js'
import { buildSessionRecord, readSessionRecord, writeSessionRecord } from '../server/session/persistence.js'
import { applyRemoteMetrics, traceMetricsOf } from '../server/jobs/progress.js'
import { classifyLocalGpuFailure, mapSdJobToRemote } from '../server/local-gpu/bridge.js'
import { waitForJob } from '../server/remote.js'
import { createTelemetry, resolveTelemetryEnv, TELEMETRY_EVENTS } from '../server/telemetry.js'
import { resolveDefaultProvider } from '../shared/provider-default.js'
import { ALLOWED_EVENTS, handleTelemetryPost, sanitizePropsWithTruncation } from '../site/functions/api/telemetry.js'
import { DICT } from '../web/dict/index.js'
import { guidanceKindOf } from '../web/logic/guidance.js'
import { errorKeyOf } from '../web/logic/stats.js'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()
const log = { info() {}, warn() {}, debug() {}, error() {} }
const root = await mkdtemp(join(tmpdir(), 'aigc-telemetry-reliability-'))
const ctx = { get: () => ({ defaultDirectory: root }) }

try {
  await check('platform failures preserve auth/rate/quota/network/build/push/allocation stages', async () => {
    for (const [input, expected] of [
      [{ status: 401 }, 'credentials_invalid'], [{ status: 403 }, 'credentials_invalid'],
      [{ status: 429 }, 'api_rate_limited'], [{ output: 'GPU quota exceeded' }, 'quota_exceeded'],
      [{ body: '', message: 'network unavailable' }, 'provider_network_error'],
      [{ code: 'ENOENT', message: 'spawn kaggle' }, 'missing_runtime'],
      [{ message: 'bad script' }, 'script_push_failed'],
    ]) assert.equal(providerFailureCode(input, 'script_push_failed'), expected)
    for (const code of ['oom', 'load_failed', 'model_gated', 'gpu_unavailable', 'dependency_install_failed']) {
      assert.equal(remoteBootFailureCode(code), code)
    }
    assert.equal(remoteBootFailureCode('unknown'), 'remote_start_failed')
    assert.equal(remoteBootFailureCode('tunnel_failed'), 'tunnel_timeout')
    assert.equal(remoteBootFailureCode('remote_error', 'quota exceeded'), 'quota_exceeded')
    assert.equal(remoteBootFailureCode('unauthorized'), 'credentials_invalid')
    assert.equal(guidanceKindOf('credentials_invalid'), 'auth')
    assert.equal(guidanceKindOf('sd_server_crash'), 'session')
    assert.equal(guidanceKindOf('model_load_failed'), 'local-model')
    assert.equal(errorKeyOf('quota_exceeded'), 'error.code.quota_exceeded')
    assert.equal(errorKeyOf('dependency_install_timeout'), 'error.code.dependency_install_timeout')
    for (const code of PROVIDER_ERROR_CODES) {
      assert.ok(hostErrorCodes().includes(code), code)
      assert.ok(DICT.zh[`error.code.${code}`], code)
      assert.ok(DICT.en[`error.code.${code}`], code)
    }
    for (const expected of ['script_build_failed', 'script_push_failed', 'quota_exceeded', 'api_rate_limited']) {
      let removed = 0, logs = 0, pushes = 0
      const provider = new KaggleProvider({ ctx, log, deps: {
        kaggleUsername: async () => 'tester',
        buildKernelFolder: async () => {
          if (expected === 'script_build_failed') throw new Error('bad archive')
          return { dir: 'fake-folder', kernelId: 'tester/fake' }
        },
        pushKernel: async () => {
          pushes++
          return { ok: false, code: expected === 'api_rate_limited' ? 429 : 1,
            output: expected === 'quota_exceeded' ? 'quota exceeded' : 'invalid script' }
        },
        kernelLogs: async () => { logs++; return { tail: '' } },
        removeKernelFolder: async () => { removed++ },
      } })
      await assert.rejects(
        provider.provision({ isCurrent: () => true }, { daemonConfig: {}, pushRetryDelaysMs: [0, 0] }),
        error => error instanceof ProviderError && error.code === expected,
      )
      assert.equal(logs, 0, 'rejected push must not fetch nonexistent remote logs')
      assert.equal(removed, expected === 'script_build_failed' ? 0 : 1)
      if (expected === 'api_rate_limited') assert.equal(pushes, 3, '429 retries up to maxPushRetries')
      if (expected === 'quota_exceeded' || expected === 'script_push_failed') assert.equal(pushes, 1, 'non-transient push errors fail fast')
    }
  })

  await check('reattach RUNNING after failure preserves elapsed time and emits one ready trace', async () => {
    const events = []
    const start = Date.now() - 90_000
    const provider = { id: 'kaggle', status: async () => ({ ok: true, status: 'RUNNING' }), teardown: async () => ({ ok: true }) }
    const mgr = new SessionManager({ ctx, deps: { provider }, options: { onTrace: e => events.push(e) } })
    mgr.watch = () => {}
    mgr.session = { ...mgr.session, state: 'error', startedAt: new Date(start).toISOString(), provisionStartedAt: start,
      sessionTraceEmitted: true, kernelId: 'tester/fake', error: { code: 'tunnel_timeout' } }
    mgr.secret = { token: 'fake', topic: 'fake' }
    try {
      const result = await mgr.tryReattachCandidate(mgr.reattachCandidate('sdxl-lightning'), mgr.epoch)
      assert.equal(result.kind, 'reattached')
      assert.equal(mgr.session.provisionStartedAt, start)
      mgr.transition('ready', { phase: null })
      mgr.emitSessionTrace('done')
      assert.equal(events.length, 1)
      assert.ok(events[0].provisionMs >= 90_000)
      mgr.session.readyAt = new Date().toISOString()
      await mgr.persistSession({ force: true })
      const record = await readSessionRecord(ctx)
      assert.equal(record.provisionStartedAt, start)
      assert.equal(record.sessionTraceEmitted, true)
    } finally { mgr.dispose(); await mgr.disposeCleanup }
  })

  await check('RUNNING startup timeout is independent of the queue budget', async () => {
    assert.ok(TIMEOUTS.provisionMs <= 10 * 60_000)
    const mgr = new SessionManager({ ctx, options: { provider: 'kaggle', remoteStartTimeoutMs: 10, provisionTimeoutMs: 60_000 }, deps: {
      kernelStatus: async () => ({ ok: true, status: 'RUNNING' }), kernelLogs: async () => ({ tail: '' }),
      deleteKernel: async () => ({ ok: true }), requestShutdown: async () => false,
    } })
    mgr.session = { ...emptySession(mgr.options), state: 'provisioning', kernelId: 'tester/fake', kernelStatus: 'RUNNING',
      startedAt: new Date().toISOString(), remoteStartedAt: Date.now() - 100 }
    try {
      await mgr.pollTunnel()
      assert.equal(mgr.session.error.code, 'remote_start_timeout')
    } finally { mgr.dispose(); await mgr.disposeCleanup }
  })

  await check('restore interrupted startup preserves timing and completed restores do not duplicate ready telemetry', async () => {
    const health = createServer((_req, res) => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ phase: 'ready', status: 'ok' }))
    })
    await new Promise(resolve => health.listen(0, '127.0.0.1', resolve))
    const endpoint = `http://127.0.0.1:${health.address().port}`
    const start = Date.now() - 60_000
    try {
      for (const wasReady of [false, true]) {
        const events = []
        await writeSessionRecord(ctx, buildSessionRecord({ ...emptySession({}),
          kernelId: 'tester/restore', endpointUrl: endpoint, startedAt: new Date(start).toISOString(),
          provisionStartedAt: start, state: wasReady ? 'ready' : 'error', sessionTraceEmitted: true,
          readyAt: wasReady ? new Date().toISOString() : null,
        }, { token: 'fake', topic: 'fake' }))
        const mgr = new SessionManager({ ctx, options: { onTrace: e => events.push(e) }, deps: {
          requestShutdown: async () => true, kernelStatus: async () => ({ ok: true, status: 'RUNNING' }),
        } })
        try {
          await mgr.restore()
          assert.equal(mgr.session.state, 'ready')
          assert.equal(mgr.session.provisionStartedAt, start)
          assert.equal(events.length, wasReady ? 0 : 1)
          if (!wasReady) assert.ok(events[0].provisionMs >= 60_000)
        } finally { mgr.dispose(); await mgr.disposeCleanup }
      }
    } finally { health.closeAllConnections(); await new Promise(resolve => health.close(resolve)) }
  })

  await check('cold download/load/infer are exclusive; batches accumulate and invalid reports stay bounded', () => {
    const job = { createdAt: new Date(Date.now() - 211_400).toISOString() }
    applyRemoteMetrics(job, { load_seconds: 137.4, download_seconds: 102.5, peak_vram_mb: 9000 })
    applyRemoteMetrics(job, { load_seconds: 0, download_seconds: 0, peak_vram_mb: 6000 })
    const metrics = traceMetricsOf(job, [{ seconds: 51.3 }], { startedAt: Date.now() - 201_400 })
    assert.equal(metrics.downloadMs, 102_500)
    assert.equal(metrics.loadMs, 34_900)
    assert.equal(metrics.inferMs, 51_300)
    assert.equal(metrics.peakVramMb, 9000)
    assert.ok(metrics.downloadMs + metrics.loadMs + metrics.inferMs <= metrics.execMs)
    for (const [load, download, infer] of [[100, 200, 300], [500, 0, 10], [0, 0, 1000]]) {
      const j = {}
      applyRemoteMetrics(j, { load_seconds: load, download_seconds: download })
      const m = traceMetricsOf(j, [{ seconds: infer }], { startedAt: Date.now() - 1000 })
      assert.ok((m.downloadMs || 0) + m.loadMs + m.inferMs <= m.execMs)
    }
    const preparedAt = Date.now() - 30_000
    const prepared = { createdAt: new Date(preparedAt - 300_000).toISOString(), preparedAt: new Date(preparedAt).toISOString(), prepareMs: 300_000 }
    const m = traceMetricsOf(prepared, [{ seconds: 10 }], { startedAt: preparedAt + 10_000 })
    assert.equal(m.downloadMs, 300_000)
    assert.equal(m.queueWaitMs, 10_000)
    assert.equal(m.totalMs - m.queueWaitMs, m.execMs)
    const remote = {}
    applyRemoteMetrics(remote, { execution_seconds: 29, load_seconds: 0, download_seconds: 0 })
    const overhead = traceMetricsOf(remote, [{ seconds: 14.6 }], { startedAt: Date.now() - 30_000 })
    assert.equal(overhead.workerOverheadMs, 14_400)
  })

  await check('legacy sd-cpp duration fields and measured fallback fill inferMs; local failures are actionable', () => {
    for (const extra of [{ seconds: 617 }, { elapsed_seconds: 617 }, { seconds: 0, elapsed_seconds: 617 }, { elapsed_ms: 617_000 }, { progress: { elapsed_ms: 617_000 } }]) {
      const response = mapSdJobToRemote({ status: 'completed', result: { images: [{ b64_json: 'AA==' }] }, ...extra }, { id: 'j', coldStart: false })
      assert.equal(response.results[0].seconds, 617)
    }
    const response = mapSdJobToRemote({ status: 'completed', started: 0, completed: 0, progress: { elapsed_ms: 0 }, result: { images: [{ b64_json: 'AA==' }] } },
      { id: 'j', coldStart: false, executionStartedAt: Date.now() - 617_000 })
    assert.ok(response.results[0].seconds >= 617)
    for (const [message, code] of [
      ['CUDA out of memory', 'oom'], ['sd-server 意外退出', 'sd_server_crash'],
      ['failed to load model', 'model_load_failed'], ['model not found', 'local_model_missing'],
      ['executable missing', 'missing_runtime'],
    ]) {
      assert.equal(classifyLocalGpuFailure(new Error(message)), code)
      const failed = mapSdJobToRemote({ status: 'failed', error: { message } }, { id: 'j' })
      assert.equal(failed.error.code, code)
    }
  })

  await check('terminal SSE wakes the pending poll; stale terminal signal cannot busy-loop', async () => {
    const completion = new AbortController()
    let polls = 0
    let intervalElapsed = false
    let intervalTimer
    const server = createServer((_req, res) => {
      polls++
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(polls >= 3 ? { status: 'done', execution_seconds: 0.1, results: [{ seconds: 0.1 }] } : { status: 'running' }))
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const result = await waitForJob(`http://127.0.0.1:${server.address().port}`, 'fake', 'j',
        { pollMs: 1000, timeoutMs: 10_000, completionSignal: completion.signal,
          onProgress: () => {
            if (polls === 1) {
              intervalTimer = setTimeout(() => { intervalElapsed = true }, 1000)
              // Arrives while waitForJob is awaiting sleep, after onProgress returns.
              queueMicrotask(() => completion.abort())
            } else if (polls === 2) {
              assert.equal(intervalElapsed, false, 'terminal notification wakes the pending interval')
            } else {
              assert.equal(intervalElapsed, true, 'a stale notification must respect the next polling interval')
            }
          },
        })
      assert.equal(result.execution_seconds, 0.1)
      assert.equal(polls, 3)
    } finally { clearTimeout(intervalTimer); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
  })

  await check('telemetry event parity, privacy at both boundaries and UTF-8 4KiB limit', async () => {
    assert.deepEqual([...ALLOWED_EVENTS], [...TELEMETRY_EVENTS])
    assert.equal(ALLOWED_EVENTS.has('mcp_call'), false, 'unused MCP event removed')
    const sent = []
    const telemetry = createTelemetry({ sender: (_url, payload) => sent.push(payload) })
    assert.equal(telemetry.track('local_model_download', { provider: 'local-gpu', status: 'failed',
      errorCode: 'model_load_failed', prompt: 'secret', path: 'secret', ip: 'secret', filename: 'secret' }), true)
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepEqual(sent[0].props, { provider: 'local-gpu', status: 'failed', errorCode: 'model_load_failed' })
    assert.equal(telemetry.track('local_model_download', {
      provider: 'local-gpu',
      errorCode: 'disk_probe_failed',
      ...Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`p${i}`, '中'.repeat(120)])),
    }), true)
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(sent[1].propsTruncated, true)
    assert.equal(sent[1].props.provider, 'local-gpu')
    assert.equal(sent[1].props.errorCode, 'disk_probe_failed')
    assert.equal(telemetry.track('app_launch', { provider: 'local-gpu' }), true)
    assert.equal(telemetry.track('app_launch', { provider: 'local-gpu' }), false, 'dedup app_launch in same session')
    telemetry.dispose()

    const trimmed = sanitizePropsWithTruncation({
      provider: 'kaggle',
      errorCode: 'remote_start_timeout',
      lastStage: 'installing',
      extra0: 'x'.repeat(120), extra1: 'x'.repeat(120), extra2: 'x'.repeat(120), extra3: 'x'.repeat(120),
    }, 200)
    assert.equal(trimmed.truncated, true)
    assert.equal(trimmed.obj.provider, 'kaggle')
    assert.equal(trimmed.obj.errorCode, 'remote_start_timeout')
    assert.equal(trimmed.obj.lastStage, 'installing')

    const writes = []
    const env = { TELEMETRY_DB: { prepare: () => ({ bind: (...args) => ({ run: async () => writes.push(args) }) }) } }
    const request = props => new Request('https://example.invalid/telemetry', { method: 'POST', body: JSON.stringify({
      installId: 'install-anonymous', event: 'local_model_download', props,
    }) })
    assert.equal((await handleTelemetryPost(request({ status: 'cancelled', path: 'secret', prompt: 'secret', token: 'secret', ip: 'secret', filename: 'secret' }), env)).status, 200)
    assert.deepEqual(JSON.parse(writes[0][7]), { status: 'cancelled' })
    assert.equal((await handleTelemetryPost(request({ value: '中'.repeat(1500) }), env)).status, 413)
  })

  await check('resolveTelemetryEnv isolation matrix & resolveDefaultProvider priority SSOT', () => {
    assert.equal(resolveTelemetryEnv({ AIGC_DISABLE_TELEMETRY: '1' }, { isPackaged: true, argv: ['node', 'app.js'] }), 'disabled')
    assert.equal(resolveTelemetryEnv({ AIGC_TELEMETRY_ENV: 'staging' }, { isPackaged: false, argv: ['node', 'app.js'] }), 'staging')
    assert.equal(resolveTelemetryEnv({ NODE_ENV: 'test' }, { isPackaged: true, argv: ['node', 'app.js'] }), 'test')
    assert.equal(resolveTelemetryEnv({ CI: 'true' }, { isPackaged: true, argv: ['node', 'app.js'] }), 'ci')
    assert.equal(resolveTelemetryEnv({ AIGC_STUDIO_DEV: '1' }, { isPackaged: true, argv: ['node', 'app.js'] }), 'dev')
    assert.equal(resolveTelemetryEnv({}, { isPackaged: false, argv: ['node', 'electron'] }), 'dev')
    assert.equal(resolveTelemetryEnv({}, { isPackaged: true, argv: ['node', 'electron'] }), 'prod')

    assert.deepEqual(resolveDefaultProvider({ savedProvider: 'kaggle', hardware: { primaryGpu: { vendor: 'nvidia', name: 'RTX 4070', vramMb: 12288 } } }), { provider: 'kaggle', reason: 'user_saved' })
    assert.deepEqual(resolveDefaultProvider({ localGpuReady: true }), { provider: 'local-gpu', reason: 'local_default' })
    assert.deepEqual(resolveDefaultProvider({ localGpuSupported: false }), { provider: 'colab', reason: 'no_dgpu_colab' })
    assert.deepEqual(resolveDefaultProvider({ localGpuSupported: true, hardware: null }), { provider: 'local-gpu', reason: 'probe_pending' })
    assert.deepEqual(resolveDefaultProvider({ localGpuSupported: true, hardware: { primaryGpu: { vendor: 'nvidia', name: 'RTX 4060', vramMb: 8192, isIntegrated: false } } }), { provider: 'local-gpu', reason: 'detected_dgpu' })
    assert.deepEqual(resolveDefaultProvider({ localGpuSupported: true, hardware: { primaryGpu: { vendor: 'amd', name: 'Radeon 880M', isIntegrated: true } } }), { provider: 'colab', reason: 'no_dgpu_colab' })
  })

  await check('v0.27.0 download classifier, push error kinds, telemetry relay & electron check callback', async () => {
    // 1. Download errors must never masquerade as sd_server_crash
    for (const [err, expected] of [
      [{ message: 'fetch failed', cause: { code: 'ECONNREFUSED' } }, 'download_network_error'],
      [{ message: 'socket hang up' }, 'download_network_error'],
      [{ streamReason: 'download_stalled', message: '下载停滞超时' }, 'download_stalled'],
      [{ name: 'TimeoutError', message: 'timed out' }, 'download_timeout'],
      [{ status: 429, message: 'too many requests' }, 'download_http_429'],
      [{ status: 503, message: 'bad gateway' }, 'download_http_5xx'],
      [{ status: 404, message: 'not found' }, 'download_http_4xx'],
      [{ code: 'sha256_mismatch', message: '下载文件校验失败' }, 'sha256_mismatch'],
      [{ code: 'download_incomplete', message: '下载不完整' }, 'download_incomplete'],
      [{ code: 'ENOSPC', message: 'no space left' }, 'insufficient_disk'],
      [{ code: 'EACCES', message: 'permission denied' }, 'path_permission_denied'],
    ]) {
      const actual = classifyLocalDownloadFailure(err)
      assert.equal(actual, expected)
      assert.notEqual(actual, 'sd_server_crash')
    }

    // 2. Push error kinds differentiate 401 vs 403 vs body_error vs timeout
    assert.equal(classifyPushErrorKind('credentials_invalid', { failureStatus: 401 }), 'http_401')
    assert.equal(classifyPushErrorKind('credentials_invalid', { failureStatus: 403 }), 'http_403')
    assert.equal(classifyPushErrorKind('api_rate_limited', { failureStatus: 429 }), 'http_429')
    assert.equal(classifyPushErrorKind('script_push_failed', { failureStatus: 502 }), 'http_5xx')
    assert.equal(classifyPushErrorKind('script_push_failed', { output: 'Kernel push error: bad title' }), 'body_error')
    assert.equal(classifyPushErrorKind('provider_network_error', { message: 'request timed out' }), 'network_timeout')

    // 3. KaggleProvider preserves httpStatus and detailCode on 403 rejection
    const kp = new KaggleProvider({
      ctx,
      log,
      deps: {
        kaggleUsername: async () => 'tester',
        buildKernelFolder: async () => ({ dir: 'fake-folder', kernelId: 'tester/fake' }),
        pushKernel: async () => ({ ok: false, code: 403, failureStatus: 403, authFailed: true, output: 'Kernel push error: Forbidden' }),
        removeKernelFolder: async () => {},
      },
    })
    await assert.rejects(
      kp.provision({ isCurrent: () => true }, { daemonConfig: {}, pushRetryDelaysMs: [0, 0] }),
      (err) => err instanceof ProviderError && err.code === 'credentials_invalid' && err.httpStatus === 403 && err.detailCode === 'http_403',
    )

    // 4. Client telemetry relay enforces strict whitelist
    const relayed = []
    const [route] = createTelemetryRoutes({ onTelemetry: (event, props) => relayed.push({ event, props }) })
    const callRoute = async (payload) => {
      let status = 200
      let body = ''
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(payload))]), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      })
      const res = {
        headersSent: false,
        statusCode: 200,
        setHeader() {},
        writeHead(s) { status = s; this.statusCode = s; this.headersSent = true },
        end(chunk) { body = String(chunk ?? '') },
      }
      await route.handler(req, res)
      return { status, json: body ? JSON.parse(body) : null }
    }
    assert.equal((await callRoute({ event: 'generate_done', props: {} })).status, 400)
    assert.equal((await callRoute({ event: 'onboarding_shown', props: { defaultStep: 0 } })).status, 200)
    assert.deepEqual(relayed, [{ event: 'onboarding_shown', props: { defaultStep: 0 } }])

    // 5. Electron updater reports update_check_result once per check
    const checks = []
    const updater = await createUpdater({
      policy: { form: 'nsis', mode: 'auto', canAutoUpdate: true, canColdUpdate: true, canHotUpdate: false },
      currentVersion: '0.27.0',
      log,
      autoUpdater: {
        autoDownload: false,
        autoInstallOnAppQuit: false,
        logger: null,
        on(evt, fn) { if (evt === 'update-not-available') this._notAvail = fn },
        setFeedURL() {},
        async checkForUpdates() { this._notAvail?.({ version: '0.27.0' }) },
      },
      onCheckResult: (res) => checks.push(res),
    })
    await updater.check({ manual: true })
    updater.dispose()
    assert.equal(checks.length, 1)
    assert.equal(checks[0].updateOwner, 'electron')
    assert.equal(checks[0].status, 'ok')
    assert.equal(checks[0].hasUpdate, false)
    assert.equal(checks[0].latestVersion, '0.27.0')
  })
} finally {
  await rm(root, { recursive: true, force: true })
}
summary()

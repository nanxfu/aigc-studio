/**
 * Vast.ai 开机前算力与费用预估 + 钦点 offerId 抢单离线单测。
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createVastProvider } from '../server/providers/vast.js'
import { buildVastOnStart } from '../server/providers/vast-api.js'
import { handleReadyHealthLoss } from '../server/session/health-monitor.js'
import {
  estimateCandidateForPreset,
  matchVastGpuSpec,
  normalizeVastOfferSelection,
} from '../shared/vast-preflight.js'

test('matchVastGpuSpec matches specific GPU models before generic ones', () => {
  assert.equal(matchVastGpuSpec('RTX 4090')?.id, 'rtx-4090')
  assert.equal(matchVastGpuSpec('RTX 3090 Ti')?.id, 'rtx-3090')
  assert.equal(matchVastGpuSpec('RTX 5090')?.id, 'rtx-5090')
  assert.equal(matchVastGpuSpec('RTX 4070 Ti Super')?.id, 'rtx-4070-ti-super')
  assert.equal(matchVastGpuSpec('L40S')?.id, 'l40s')
  assert.equal(matchVastGpuSpec('Unknown Exotic GPU'), null)
})

test('estimateCandidateForPreset marks real-GPU benchmark hit as measured and scales other GPUs', () => {
  const preset = {
    id: 'wan22-rapid-aio-nsfw',
    mediaType: 'video',
    measured: { peakVramMb: 12054, loadSeconds: 137.43, steadySeconds: 85 },
  }

  const cand3090 = {
    offerId: 101,
    gpuName: 'RTX 3090',
    vramGb: 24,
    estimate: { dphTotal: 0.2, coldStartSec: 120, downloadCost: 0.01 },
  }
  const res3090 = estimateCandidateForPreset(cand3090, preset, { durationSec: 5, resolution: '480p' })
  assert.equal(res3090.source, 'measured')
  assert.equal(res3090.perItemSec, 85)
  assert.equal(res3090.coldStartTotalSec, 257)
  assert.ok(res3090.perItemCostUsd > 0 && res3090.perItemCostUsd < 0.01)
  assert.ok(res3090.sampleBatchCostUsd > res3090.firstItemTotalCostUsd)
  assert.equal(res3090.vramTight, false)

  const cand4090 = {
    offerId: 102,
    gpuName: 'RTX 4090',
    vramGb: 24,
    estimate: { dphTotal: 0.36, coldStartSec: 80, downloadCost: 0 },
  }
  const res4090 = estimateCandidateForPreset(cand4090, preset, { durationSec: 5, resolution: '480p' })
  assert.equal(res4090.source, 'estimated')
  assert.ok(res4090.perItemSec < res3090.perItemSec, '4090 should estimate faster than 3090')

  const res720p = estimateCandidateForPreset(cand3090, preset, { durationSec: 8, resolution: '720p' })
  assert.equal(res720p.source, 'estimated')
  assert.ok(res720p.perItemSec > res3090.perItemSec * 2)
})

test('normalizeVastOfferSelection sanitizes and deduplicates offerIds and candidates', () => {
  assert.equal(normalizeVastOfferSelection(null), null)
  assert.equal(normalizeVastOfferSelection({ offerIds: ['bad', -1, 0] }), null)

  const out = normalizeVastOfferSelection({
    offerIds: [202, 202, 101, 'bad'],
    strict: true,
    candidates: [
      { offerId: 101, hostId: 11, gpuName: 'RTX 3090', vramGb: 24, dphTotal: 0.2 },
      { offerId: 202, hostId: 22, gpuName: 'RTX 4090', vramGb: 24, estimate: { dphTotal: 0.35 } },
    ],
  })
  assert.deepEqual(out.offerIds, [202, 101])
  assert.equal(out.strict, true)
  assert.equal(out.candidates.length, 2)
  assert.equal(out.candidates[1].dphTotal, 0.35)
})

test('vast provider honors user vastSelection without re-querying selector and exposes dphTotal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aigc-vast-preflight-'))
  try {
    let selectorCalls = 0
    const createdAskIds = []
    const provider = createVastProvider({
      ctx: { workspaceRoot: dir },
      options: { getVastConfig: () => ({ apiKey: 'test-key-123456' }) },
      selector: async () => {
        selectorCalls += 1
        throw new Error('selector should not be called when candidates are supplied')
      },
      api: {
        async createInstance({ askId }) {
          createdAskIds.push(askId)
          return { new_contract: 9001 }
        },
        async attachSshKey() {},
        async destroyInstance() {},
      },
      ssh: {
        async generateKey() {
          return { keyPath: join(dir, 'id_ed25519'), publicKey: 'ssh-ed25519 AAAA test' }
        },
        async removeKey() {},
      },
    })

    const { handle } = await provider.provision(
      { isCurrent: () => true },
      {
        presetId: 'wan22-rapid-aio-nsfw',
        vastSelection: {
          offerIds: [202, 101],
          strict: false,
          candidates: [
            { offerId: 101, hostId: '11', gpuName: 'RTX 3090', vramGb: 24, dphTotal: 0.2 },
            { offerId: 202, hostId: '22', gpuName: 'RTX 4090', vramGb: 24, dphTotal: 0.35, geolocation: 'DE' },
          ],
        },
      },
    )

    assert.equal(selectorCalls, 0)
    assert.deepEqual(createdAskIds, [202])
    assert.equal(handle.gpuName, 'RTX 4090')
    assert.equal(handle.dphTotal, 0.35)
    assert.equal(handle.geolocation, 'DE')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('vast provider strict vastSelection does not fall back when chosen offer fails', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aigc-vast-strict-'))
  try {
    const tried = []
    const provider = createVastProvider({
      ctx: { workspaceRoot: dir },
      options: { getVastConfig: () => ({ apiKey: 'test-key-123456' }) },
      selector: async () => {
        throw new Error('unexpected selector call')
      },
      api: {
        async createInstance({ askId }) {
          tried.push(askId)
          throw new Error('offer already rented')
        },
        async destroyInstance() {},
      },
      ssh: {
        async generateKey() {
          return { keyPath: join(dir, 'id_ed25519'), publicKey: 'ssh-ed25519 AAAA test' }
        },
        async removeKey() {},
      },
    })

    await assert.rejects(
      () => provider.provision(
        { isCurrent: () => true },
        {
          presetId: 'wan22-rapid-aio-nsfw',
          vastSelection: {
            offerIds: [202, 101],
            strict: true,
            candidates: [
              { offerId: 101, hostId: '11', gpuName: 'RTX 3090', vramGb: 24, dphTotal: 0.2 },
              { offerId: 202, hostId: '22', gpuName: 'RTX 4090', vramGb: 24, dphTotal: 0.35 },
            ],
          },
        },
      ),
      /Vast 抢单失败/,
    )
    assert.deepEqual(tried, [202])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('vast pollEndpoint reports detailed loading and SSH-port progress before tunnel opens', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vast-poll-detail-'))
  try {
    let stage = 'loading'
    const provider = createVastProvider({
      ctx: { get: () => ({ defaultDirectory: dir }) },
      options: { getVastConfig: () => ({ apiKey: 'test-key-123456' }) },
      selector: async () => ({
        ok: true,
        offers: [{ offerId: 101, hostId: '11', gpuName: 'RTX 3090', vramGb: 24, dphTotal: 0.34 }],
      }),
      api: {
        async createInstance() {
          return { new_contract: 777 }
        },
        async getInstance() {
          if (stage === 'loading') return { id: 777, actual_status: 'loading' }
          return { id: 777, actual_status: 'running' }
        },
        async destroyInstance() {},
      },
      ssh: {
        async generateKey() {
          return { keyPath: join(dir, 'id_ed25519'), publicKey: 'ssh-ed25519 AAAA test' }
        },
        async removeKey() {},
      },
    })

    const { handle } = await provider.provision(
      { isCurrent: () => true },
      {
        presetId: 'ltx-2.5-nsfw',
        vastSelection: {
          offerIds: [101],
          strict: true,
          candidates: [{ offerId: 101, hostId: '11', gpuName: 'RTX 3090', vramGb: 24, dphTotal: 0.34 }],
        },
      },
    )
    const loadingRes = await provider.pollEndpoint({ isCurrent: () => true }, handle)
    assert.match(loadingRes?.detail ?? '', /loading/)
    assert.match(loadingRes?.detail ?? '', /RTX 3090/)

    stage = 'running-no-ssh'
    const noSshRes = await provider.pollEndpoint({ isCurrent: () => true }, handle)
    assert.match(noSshRes?.detail ?? '', /SSH 端口/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('buildVastOnStart emits separate shell statements instead of joining set -eu with line continuations', () => {
  const script = buildVastOnStart({ port: 8765, workDir: '/workspace', logFile: '/workspace/aigc-worker.log' })
  const lines = script.split('\n')
  assert.equal(lines[0], 'set -eu')
  assert.equal(lines[1], "mkdir -p '/workspace'")
  assert.ok(lines[2].startsWith('nohup python3 /app/worker/worker_server.py '))
  assert.ok(!lines[0].endsWith('\\'))
  assert.ok(!lines[1].endsWith('\\'))
})

test('vast pollEndpoint destroys instance and stops billing after 3 consecutive tunnel drops', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vast-tunnel-drop-'))
  try {
    const destroyed = []
    let portSeq = 41000
    const provider = createVastProvider({
      ctx: { get: () => ({ defaultDirectory: dir }) },
      options: { getVastConfig: () => ({ apiKey: 'test-key-123456' }) },
      api: {
        async createInstance() {
          return { new_contract: 888 }
        },
        async getInstance() {
          return { id: 888, actual_status: 'running', ssh_host: 'ssh2.vast.ai', ssh_port: 22222 }
        },
        async destroyInstance({ id }) {
          destroyed.push(id)
        },
      },
      ssh: {
        async generateKey() {
          return { keyPath: join(dir, 'id_ed25519'), publicKey: 'ssh-ed25519 AAAA test' }
        },
        async removeKey() {},
        async pickPort() {
          return ++portSeq
        },
        openTunnel({ localPort }) {
          return {
            localPort,
            alive: () => false,
            detail: () => 'Permission denied (publickey)',
            close() {},
          }
        },
      },
    })

    const { handle } = await provider.provision(
      { isCurrent: () => true },
      {
        presetId: 'ltx-2.5-nsfw',
        vastSelection: {
          offerIds: [101],
          strict: true,
          candidates: [{ offerId: 101, hostId: '11', gpuName: 'RTX 4090', vramGb: 24, dphTotal: 0.34 }],
        },
      },
    )

    // 1st open + 2 drops still retry; 3rd drop trips the circuit breaker and destroys instance.
    await provider.pollEndpoint({ isCurrent: () => true, isReady: false }, handle)
    await provider.pollEndpoint({ isCurrent: () => true, isReady: false }, handle)
    await provider.pollEndpoint({ isCurrent: () => true, isReady: false }, handle)
    await assert.rejects(
      () => provider.pollEndpoint({ isCurrent: () => true, isReady: false }, handle),
      /SSH 隧道连续 3 次断开/,
    )
    assert.deepEqual(destroyed, [888])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('vast checkAlive returns reopened endpointUrl and health-monitor switches to it instead of killing ready session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vast-reopen-endpoint-'))
  try {
    let tunnelAlive = true
    let portSeq = 50000
    const provider = createVastProvider({
      ctx: { get: () => ({ defaultDirectory: dir }) },
      options: { getVastConfig: () => ({ apiKey: 'test-key-123456' }) },
      api: {
        async createInstance() {
          return { new_contract: 999 }
        },
        async getInstance() {
          return { id: 999, actual_status: 'running', ssh_host: 'ssh2.vast.ai', ssh_port: 22222 }
        },
        async destroyInstance() {},
      },
      ssh: {
        async generateKey() {
          return { keyPath: join(dir, 'id_ed25519'), publicKey: 'ssh-ed25519 AAAA test' }
        },
        async removeKey() {},
        async pickPort() {
          return ++portSeq
        },
        openTunnel({ localPort }) {
          return {
            localPort,
            alive: () => tunnelAlive,
            detail: () => '',
            close() {},
          }
        },
      },
    })

    const { handle } = await provider.provision(
      { isCurrent: () => true },
      {
        presetId: 'ltx-2.5-nsfw',
        vastSelection: {
          offerIds: [101],
          strict: true,
          candidates: [{ offerId: 101, hostId: '11', gpuName: 'RTX 3090', vramGb: 24, dphTotal: 0.34 }],
        },
      },
    )
    const first = await provider.pollEndpoint({ isCurrent: () => true, isReady: false }, handle)
    assert.equal(first?.endpointUrl, 'http://127.0.0.1:50001')

    // Simulate tunnel dying after session reached ready; checkAlive reopens on 50002.
    tunnelAlive = false
    let failedCode = null
    let restartedLoop = false
    const mgr = {
      epoch: 1,
      healthEpoch: 1,
      livenessCheck: null,
      provider,
      handle,
      healthMisses: 3,
      reconnectAttempts: 0,
      healthLossStartedAt: 0,
      options: { recoveryTimeoutMs: 60000 },
      session: { state: 'ready', endpointUrl: first.endpointUrl, kernelId: null, kernelStatus: null, detail: '' },
      log: { debug() {}, info() {}, warn() {} },
      canPoll: () => true,
      persistSession() {},
      startHealthLoop() {
        restartedLoop = true
      },
      fail(code) {
        failedCode = code
      },
    }
    await handleReadyHealthLoss(mgr, 1, 1)
    assert.equal(failedCode, null)
    assert.equal(restartedLoop, true)
    assert.equal(mgr.session.endpointUrl, 'http://127.0.0.1:50002')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

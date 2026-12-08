/**
 * Vast.ai 开机前算力与费用预估 + 钦点 offerId 抢单离线单测。
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createVastProvider } from '../server/providers/vast.js'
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

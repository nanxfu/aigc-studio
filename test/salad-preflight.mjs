import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import test from 'node:test'

import { createSaladProvider, pickSaladGpu, previewSaladGpus } from '../server/providers/salad.js'
import { estimateSaladCandidateForPreset, normalizeSaladSelection } from '../shared/salad-preflight.js'

const MOCK_GPU_CLASSES = [
  {
    id: 'gpu-4090',
    name: 'RTX 4090 (24 GB)',
    is_high_demand: true,
    prices: [
      { priority: 'high', price: '0.44' },
      { priority: 'medium', price: '0.347' },
      { priority: 'low', price: '0.253' },
      { priority: 'batch', price: '0.16' },
    ],
  },
  {
    id: 'gpu-3090',
    name: 'RTX 3090 (24 GB)',
    is_high_demand: false,
    prices: [
      { priority: 'high', price: '0.20' },
      { priority: 'medium', price: '0.163' },
      { priority: 'low', price: '0.127' },
      { priority: 'batch', price: '0.09' },
    ],
  },
  {
    id: 'gpu-3060',
    name: 'RTX 3060 (12 GB)',
    is_high_demand: false,
    prices: [
      { priority: 'high', price: '0.08' },
      { priority: 'medium', price: '0.06' },
      { priority: 'low', price: '0.04' },
      { priority: 'batch', price: '0.02' },
    ],
  },
]

test('estimateSaladCandidateForPreset uses measured benchmarks with $0 cold start and flags batch preemption', () => {
  const perf = estimateSaladCandidateForPreset(
    {
      id: 'gpu-4090',
      gpuName: 'RTX 4090 (24 GB)',
      vramGb: 24,
      prices: { high: 0.44, medium: 0.347, low: 0.253, batch: 0.16 },
    },
    { id: 'wan22-i2v-a14b', mediaType: 'video' },
    { tier: 'batch' },
  )
  assert.equal(perf.source, 'measured')
  assert.equal(perf.perItemSec, 309)
  assert.equal(perf.preemptionRisk, 'high')
  assert.equal(perf.preemptionWarning, true)
  // Salad cold start is $0 so firstItemTotalCostUsd equals perItemCostUsd
  assert.equal(perf.firstItemTotalCostUsd, perf.perItemCostUsd)
})

test('normalizeSaladSelection validates gpuClassIds, tier, and countryCodes', () => {
  assert.equal(normalizeSaladSelection(null), null)
  const sel = normalizeSaladSelection({
    gpuClassIds: [' gpu-4090 ', 'gpu-4090', 'gpu-3090'],
    gpuNames: ['RTX 4090 (24 GB)'],
    tier: 'high',
    countryCodes: ['US', 'bad', 'de'],
    strict: true,
  })
  assert.deepEqual(sel, {
    gpuClassIds: ['gpu-4090', 'gpu-3090'],
    gpuNames: ['RTX 4090 (24 GB)'],
    tier: 'high',
    countryCodes: ['us', 'de'],
    strict: true,
  })
})

test('previewSaladGpus filters by VRAM, computes tier availability, and suggests fallbacks on empty supply', async () => {
  const api = {
    async listGpuClasses() {
      return { items: MOCK_GPU_CLASSES }
    },
    async getQuotas() {
      return { container_groups_quotas: { container_replicas_used: 1, container_replicas_quota: 5 } }
    },
    async getGpuAvailability({ body }) {
      if (body.gpu_classes[0] === 'gpu-4090') {
        return { available_gpu_high: 12, available_gpu_medium: 0, available_gpu_low: 0, available_gpu_batch: 0 }
      }
      return { available_gpu_high: 5, available_gpu_medium: 0, available_gpu_low: 0, available_gpu_batch: 0 }
    },
  }

  const preview = await previewSaladGpus({
    config: { apiKey: 'test-key', org: 'acme-org', tier: 'medium' },
    presetId: 'wan22-i2v-a14b',
    tier: 'medium',
    countryCodes: ['us'],
    api,
  })
  assert.equal(preview.ok, true)
  assert.equal(preview.quota.ok, true)
  assert.equal(preview.candidates.length, 2) // 3060 12G filtered out for wan22-i2v-a14b
  assert.equal(preview.hint?.reason, 'empty_supply')
  assert.equal(preview.hint?.canRelaxCountries, true)
  assert.equal(preview.hint?.suggestedTier, 'high')
})

test('pickSaladGpu and provision honor user saladSelection', async () => {
  const picked = pickSaladGpu(MOCK_GPU_CLASSES, {
    tier: 'high',
    requiredVramGb: 16,
    preferredIds: ['gpu-3090', 'gpu-4090'],
  })
  assert.equal(picked.id, 'gpu-3090')

  const userDataDir = mkdtempSync(`${tmpdir()}/aigc-salad-test-`)
  let createdSpec = null
  const api = {
    async listGpuClasses() {
      return { items: MOCK_GPU_CLASSES }
    },
    async getQuotas() {
      return { container_groups_quotas: { container_replicas_used: 0, container_replicas_quota: 5 } }
    },
    async createContainer({ body }) {
      createdSpec = body
      return { id: 'cg-1', name: body.name, current_state: { status: 'creating' } }
    },
  }

  try {
    const provider = createSaladProvider({
      ctx: { userDataDir },
      options: {
        saladConfig: { apiKey: 'test-key', org: 'acme-org', project: 'default', tier: 'medium' },
      },
      api,
    })
    const res = await provider.provision(
      { isCurrent: () => true },
      {
        presetId: 'flux2-klein-9b',
        saladSelection: {
          gpuClassIds: ['gpu-4090'],
          tier: 'high',
          countryCodes: ['jp', 'sg'],
          strict: true,
        },
      },
    )
    assert.equal(createdSpec.priority, 'high')
    assert.deepEqual(createdSpec.country_codes, ['jp', 'sg'])
    assert.deepEqual(createdSpec.container.resources.gpu_classes, ['gpu-4090'])
    assert.equal(res.handle.dphTotal, 0.44)
    assert.equal(res.handle.tier, 'high')
  } finally {
    rmSync(userDataDir, { recursive: true, force: true })
  }
})

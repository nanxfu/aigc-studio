/**
 * Phase 3 离线单测：Vast.ai 视频选机硬门槛 + 5090/48G 性价比推荐 + 离线批量排单与空闲自动停机。
 */

import assert from 'node:assert/strict'

import {
  checkHardGates,
  estimateOfferSession,
  isHighValueVideoGpu,
  normalizeSelectorOptions,
  selectVastHosts,
  VAST_WORKLOAD_PROFILES,
} from '../server/providers/vast-host-selector.js'
import {
  createIdleAutoStopWatchdog,
  planOfflineBatch,
} from '../shared/offline-batch.js'
import { JobQueue } from '../server/jobs/queue.js'

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

function makeOffer(overrides = {}) {
  return {
    id: 1001,
    host_id: 2001,
    machine_id: 3001,
    gpu_name: 'RTX 4090',
    gpu_ram: 24576,
    cpu_ram: 65536,
    disk_space: 120,
    disk_bw: 1500,
    inet_down: 800,
    inet_down_cost: 0.001,
    dph_total: 0.45,
    cuda_max_good: 12.4,
    compute_cap: 890,
    reliability: 0.99,
    duration: 86400,
    verified: true,
    rentable: true,
    geolocation: 'US',
    ...overrides,
  }
}

test('video-wan22 workload enforces 24GB VRAM, >=64GB RAM, and >=500Mbps download bandwidth', () => {
  const workload = VAST_WORKLOAD_PROFILES['video-wan22']
  const opts = normalizeSelectorOptions({})
  assert.equal(workload.minVramGb, 24)
  assert.equal(workload.minRamGb, 64)
  assert.equal(workload.minDownMbps, 500)

  assert.equal(checkHardGates(makeOffer(), workload, opts), null)
  assert.equal(
    checkHardGates(makeOffer({ cpu_ram: 32768 }), workload, opts),
    'ram_insufficient',
  )
  assert.equal(
    checkHardGates(makeOffer({ inet_down: 350 }), workload, opts),
    'bandwidth_insufficient',
  )
  assert.equal(
    checkHardGates(makeOffer({ inet_up_cost: 0.05 }), workload, opts),
    'egress_cost_trap',
  )
  assert.equal(
    checkHardGates(makeOffer({ pcie_bw: 2.5 }), workload, opts),
    'pcie_too_slow',
  )

  // 下载有效速率封顶 8500 Mbps（万兆网卡物理上限）：虚标超高带宽不会无限拉低冷启估算
  const fastEst = estimateOfferSession(makeOffer({ inet_down: 25000, dlperf: 100, compute_cap: 890 }), workload, opts)
  const slowEst = estimateOfferSession(makeOffer({ inet_down: 16000, dlperf: 100, compute_cap: 890 }), workload, opts)
  assert.equal(fastEst.coldStartSec, slowEst.coldStartSec)
  assert.ok(fastEst.effectiveWorkUnitCost > 0)
})

test('selectVastHosts marks RTX 5090 / L40S / A6000 Ada within 1.5x 4090 price as valueRecommended', () => {
  assert.equal(isHighValueVideoGpu({ gpu_name: 'RTX 5090', dph_total: 0.65 }, 0.45), true)
  assert.equal(isHighValueVideoGpu({ gpu_name: 'RTX 5090', dph_total: 0.85 }, 0.45), false)
  assert.equal(isHighValueVideoGpu({ gpu_name: 'L40S', dph_total: 0.60 }, 0.45), true)

  const offers = [
    makeOffer({ id: 1, host_id: 11, gpu_name: 'RTX 4090', dph_total: 0.46 }),
    makeOffer({ id: 2, host_id: 12, gpu_name: 'RTX 5090', gpu_ram: 32768, dph_total: 0.65 }),
    makeOffer({ id: 3, host_id: 13, gpu_name: 'L40S', gpu_ram: 49152, dph_total: 0.95 }),
  ]
  const res = selectVastHosts(offers, {
    workload: VAST_WORKLOAD_PROFILES['video-wan22'],
    options: { maxHourlyBudget: 1.2 },
  })
  assert.equal(res.ok, true)
  const card5090 = res.candidates.find((c) => c.gpuName === 'RTX 5090')
  const cardL40s = res.candidates.find((c) => c.gpuName === 'L40S')
  assert.ok(card5090 && card5090.valueRecommended === true)
  assert.ok(cardL40s && !cardL40s.valueRecommended)
})

test('planOfflineBatch deduplicates prompt pre-encoding, forces offline text encoder for NSFW, and selects video-wan22', () => {
  const plan = planOfflineBatch([
    { id: 'j1', presetId: 'wan2.2-a14b-i2v', prompt: 'slow zoom in', seed: 1, loras: [{ name: 'act', nsfw: true }] },
    { id: 'j2', presetId: 'wan2.2-a14b-i2v', prompt: 'slow zoom in', seed: 2, loras: [{ name: 'act', nsfw: true }] },
    { id: 'j3', presetId: 'wan2.2-a14b-i2v', prompt: 'orbit around subject', seed: 3 },
  ])
  assert.equal(plan.totalJobs, 3)
  assert.equal(plan.uniquePrompts, 2)
  assert.equal(plan.savedEncodings, 1)
  assert.equal(plan.forceOfflineTextEncoder, true)
  assert.equal(plan.workloadProfileId, 'video-wan22')
  assert.equal(plan.unloadTextEncoderAfterPreencode, true)
})

test('createIdleAutoStopWatchdog cancels countdown when busy and triggers stop after idle timeout', () => {
  let fakeNow = 1000
  let stopped = null
  const watchdog = createIdleAutoStopWatchdog({
    idleTimeoutMs: 180_000,
    now: () => fakeNow,
    setTimer: () => 1,
    clearTimer: () => {},
    onIdleStop: (info) => {
      stopped = info
    },
  })

  watchdog.markBusy()
  assert.equal(watchdog.status().state, 'busy')

  watchdog.markIdle()
  assert.equal(watchdog.status().state, 'idle_countdown')
  fakeNow += 100_000
  assert.equal(watchdog.checkNow(), false)
  assert.equal(stopped, null)

  // New job arrives -> resets countdown
  watchdog.markBusy()
  assert.equal(watchdog.status().state, 'busy')

  // Queue finishes again -> expires after 180s
  watchdog.markIdle()
  fakeNow += 180_000
  assert.equal(watchdog.checkNow(), true)
  assert.ok(stopped && stopped.idleMs === 180_000)
  assert.equal(watchdog.status().state, 'stopped')
})

test('JobQueue control(auto-stop-idle) arms watchdog and invokes session.stop() after idle expiry', () => {
  let fakeNow = 5000
  let stopCalled = 0
  let scheduledCb = null
  const queue = new JobQueue({
    ctx: { get: () => null },
    session: {
      stop: async () => {
        stopCalled += 1
      },
    },
    defaultPreset: () => ({ id: 'sdxl-base' }),
    options: {
      persistence: false,
      now: () => fakeNow,
      setTimer: (fn) => {
        scheduledCb = fn
        return 42
      },
      clearTimer: () => {
        scheduledCb = null
      },
    },
  })

  try {
    const offStats = queue.queueStats()
    assert.equal(offStats.idleAutoStop.enabled, false)
    assert.equal(offStats.batchPlan, null)

    const res = queue.control({ action: 'auto-stop-idle', enabled: true, idleTimeoutSec: 180 })
    assert.equal(res.ok, true)
    assert.equal(res.queue.idleAutoStop.enabled, true)
    assert.equal(res.queue.idleAutoStop.timeoutMs, 180_000)
    assert.equal(res.queue.idleAutoStop.state, 'idle_countdown')
    assert.equal(typeof scheduledCb, 'function')

    fakeNow += 180_000
    scheduledCb()
    assert.equal(stopCalled, 1)
    assert.equal(queue.queueStats().idleAutoStop.state, 'stopped')
  } finally {
    queue.dispose()
  }
})

let passed = 0
for (const { name, fn } of tests) {
  try {
    await fn()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    console.error(error)
    process.exitCode = 1
  }
}
console.log(`\n${passed}/${tests.length} Phase 3 cloud video tests passed`)

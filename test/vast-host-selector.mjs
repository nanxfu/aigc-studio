#!/usr/bin/env node
/**
 * Vast.ai 主机选择器与 POST /api/vast/preview 路由离线回归。
 *
 * 覆盖：
 *  - 硬门禁：Ampere+ 架构、CUDA >= 12.4、慢盘、大陆节点、高流量费熔断、RAM 余量、verification 字符串兼容；
 *  - 综合评分：同价高速节点胜出、高停机盘费标红降分、省钱/速度偏好切换排序；
 *  - 回退与提示：按 host_id 去重、本地黑名单冷却、分阶放宽（Tier 0→1→2）、空池反推预算；
 *  - 模型推导与路由：PRESETS 推导 Workload、POST /api/vast/preview 本机假 API 端到端回归（不出外网）。
 *
 * 运行：node test/vast-host-selector.mjs
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'

import { ROUTES } from '../shared/contract.js'
import {
  VAST_WORKLOAD_PROFILES,
  buildVastBundleQuery,
  deriveWorkloadProfile,
  estimateOfferSession,
  previewVastHosts,
  resolveWorkloadProfile,
  selectVastHosts,
} from '../server/providers/vast-host-selector.js'
import { createVastRoutes } from '../server/routes/vast.js'

function makeOffer(overrides = {}) {
  return {
    id: 1001,
    host_id: 501,
    machine_id: 901,
    gpu_name: 'RTX 3090',
    gpu_ram: 24576,
    cpu_ram: 32768,
    disk_space: 120,
    disk_bw: 2500,
    cuda_max_good: 12.8,
    compute_cap: 860,
    dph_total: 0.28,
    inet_down: 1000,
    inet_down_cost: 0.0013,
    storage_cost: 0.2,
    reliability: 0.992,
    duration: 86400,
    direct_port_count: 10,
    dlperf: 55,
    geolocation: 'United Kingdom, GB',
    rentable: true,
    verification: 'verified',
    ...overrides,
  }
}

let passed = 0
async function test(name, fn) {
  await fn()
  passed += 1
  console.log(`  ok - ${name}`)
}

await test('硬门禁拦截老架构、未支持新架构(sm_120)、老CUDA、慢盘、大陆节点、高流量费和内存不足', () => {
  const offers = [
    makeOffer({ id: 1, host_id: 1, gpu_name: 'RTX 2080 Ti', compute_cap: 750 }),
    makeOffer({ id: 8, host_id: 8, gpu_name: 'RTX 5090', compute_cap: 1200 }),
    makeOffer({ id: 2, host_id: 2, cuda_max_good: 12.1 }),
    makeOffer({ id: 3, host_id: 3, disk_bw: 142 }),
    makeOffer({ id: 4, host_id: 4, geolocation: 'Henan, CN' }),
    makeOffer({ id: 5, host_id: 5, inet_down_cost: 0.039 }),
    makeOffer({ id: 6, host_id: 6, cpu_ram: 16384 }),
    makeOffer({ id: 7, host_id: 7, gpu_name: 'RTX 3090' }),
  ]
  const result = selectVastHosts(offers, {
    workload: VAST_WORKLOAD_PROFILES['2d-heavy'],
  })
  assert.equal(result.ok, true)
  assert.equal(result.candidates.length, 1)
  assert.equal(result.candidates[0].offerId, 7)
  assert.equal(result.rejectionCounts.arch_unsupported, 2)
  assert.equal(result.rejectionCounts.cuda_too_old, 1)
  assert.equal(result.rejectionCounts.disk_too_slow, 1)
  assert.equal(result.rejectionCounts.excluded_country, 1)
  assert.equal(result.rejectionCounts.ingress_cost_trap, 1)
  assert.equal(result.rejectionCounts.ram_insufficient, 1)
})

await test('同价 4090 时高速下载节点明显胜过慢速节点', () => {
  const deSlow = makeOffer({
    id: 10,
    host_id: 10,
    gpu_name: 'RTX 4090',
    cpu_ram: 65536,
    disk_space: 120,
    dph_total: 0.417,
    inet_down: 512,
    inet_down_cost: 0.0026,
    dlperf: 105,
    geolocation: 'Germany, DE',
  })
  const ieFast = makeOffer({
    id: 11,
    host_id: 11,
    gpu_name: 'RTX 4090',
    cpu_ram: 65536,
    disk_space: 120,
    dph_total: 0.417,
    inet_down: 14438,
    inet_down_cost: 0.0027,
    dlperf: 105,
    geolocation: 'Ireland, IE',
  })
  const result = selectVastHosts([deSlow, ieFast], {
    workload: VAST_WORKLOAD_PROFILES['video-ltx25'],
    options: { preference: 'balanced', maxHourlyBudget: 0.6 },
  })
  assert.equal(result.ok, true)
  assert.equal(result.recommended.offerId, 11)
  assert.ok(result.recommended.estimate.coldStartSec < 180)
})

await test('高磁盘费陷阱机被标记并降分', () => {
  const normal = makeOffer({ id: 20, host_id: 20, dph_total: 0.28, storage_cost: 0.2 })
  const highDisk = makeOffer({ id: 21, host_id: 21, dph_total: 0.28, storage_cost: 0.67 })
  const result = selectVastHosts([highDisk, normal], {
    workload: VAST_WORKLOAD_PROFILES['3d-trellis2'],
  })
  assert.equal(result.recommended.offerId, 20)
  const trap = result.candidates.find((c) => c.offerId === 21)
  assert.ok(trap.tags.some((tag) => tag.code === 'storage-trap'))
  assert.ok(result.recommended.score > trap.score)
})

await test('按 host_id 去重并支持本地黑名单冷却', () => {
  const offers = [
    makeOffer({ id: 30, host_id: 100, dph_total: 0.24 }),
    makeOffer({ id: 31, host_id: 100, dph_total: 0.25 }),
    makeOffer({ id: 32, host_id: 200, dph_total: 0.26 }),
    makeOffer({ id: 33, host_id: 300, dph_total: 0.27 }),
  ]
  const res1 = selectVastHosts(offers, { options: { topK: 5 } })
  assert.deepEqual(
    res1.candidates.map((c) => c.hostId),
    [100, 200, 300],
  )
  const res2 = selectVastHosts(offers, { options: { blockedHostIds: [100] } })
  assert.equal(res2.recommended.hostId, 200)
  assert.equal(res2.rejectionCounts.blocked_host, 2)
})

await test('理想池无命中时自动分阶放宽，空池时反推建议预算', () => {
  const tier1Only = makeOffer({
    id: 40,
    host_id: 40,
    inet_down: 450,
    inet_down_cost: 0.0045,
    dph_total: 0.3,
  })
  const relaxed = selectVastHosts([tier1Only], {
    options: { preference: 'balanced', maxHourlyBudget: 0.5 },
  })
  assert.equal(relaxed.ok, true)
  assert.equal(relaxed.tier, 1)
  assert.match(relaxed.relaxedReason, /放宽/)

  const offers = [
    makeOffer({ id: 50, host_id: 50, dph_total: 0.28 }),
    makeOffer({ id: 51, host_id: 51, dph_total: 0.31 }),
    makeOffer({ id: 52, host_id: 52, dph_total: 0.34 }),
  ]
  const empty = selectVastHosts(offers, { options: { maxHourlyBudget: 0.22 } })
  assert.equal(empty.ok, false)
  assert.equal(empty.hint.reason, 'budget_too_low')
  assert.equal(empty.hint.suggestedMaxHourlyBudget, 0.35)
  assert.equal(empty.hint.wouldMatchCount, 3)
})

await test('选机偏好(budget vs fast)真实改变 3090 与 4090 排序', () => {
  const card3090 = makeOffer({
    id: 60,
    host_id: 60,
    gpu_name: 'RTX 3090',
    dph_total: 0.25,
    inet_down: 900,
    dlperf: 52,
  })
  const card4090 = makeOffer({
    id: 61,
    host_id: 61,
    gpu_name: 'RTX 4090',
    dph_total: 0.43,
    inet_down: 4000,
    dlperf: 112,
  })
  const budgetRes = selectVastHosts([card3090, card4090], {
    options: { preference: 'budget', maxHourlyBudget: 0.6 },
  })
  const fastRes = selectVastHosts([card3090, card4090], {
    options: { preference: 'fast', maxHourlyBudget: 0.6 },
  })
  assert.equal(budgetRes.recommended.offerId, 60)
  assert.equal(fastRes.recommended.offerId, 61)
})

await test('PRESETS 推导 Workload 与查询体对齐真实磁盘/显存', () => {
  const wl = resolveWorkloadProfile({ presetId: 'flux2-klein-9b' })
  assert.match(wl.id, /^model:flux2-klein-9b/)
  assert.ok(wl.diskGb >= 70)
  const query = buildVastBundleQuery({ workload: wl })
  assert.equal(query.allocated_storage, wl.diskGb)
  assert.equal(query.compute_cap.gte, 800)

  const custom = deriveWorkloadProfile({
    id: 'demo',
    peakVramMb: 18500,
    downloadGb: 34.7,
    pipeline: { cpuOffload: true },
  })
  const est = estimateOfferSession(makeOffer(), custom, { sessionMode: 'standard' })
  assert.ok(est.stopBreakevenHours > 0)

  // 未实测轻量模型（如 SDXL 6.9GB 且无 cpuOffload）应落到 16GB 轻量档，命中 $0.20/h 内 16GB 卡
  const lightSdxl = resolveWorkloadProfile({ presetId: 'lustify-endgame-dmd2' })
  assert.equal(lightSdxl.minVramGb, 16)
  const hit16g = selectVastHosts(
    [makeOffer({ id: 777, host_id: 777, gpu_name: 'RTX A4000', gpu_ram: 16384, dph_total: 0.16 })],
    { workload: lightSdxl, options: { maxHourlyBudget: 0.2 } },
  )
  assert.equal(hit16g.ok, true)
  assert.equal(hit16g.recommended.offerId, 777)
})

await test('previewVastHosts 与 POST /api/vast/preview 路由通过本机假 API 端到端验证', async () => {
  let receivedAuth = ''
  let receivedStorage = 0
  const fakeVast = createServer((req, res) => {
    receivedAuth = req.headers.authorization || ''
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('end', () => {
      const body = JSON.parse(raw || '{}')
      receivedStorage = body.allocated_storage
      if (receivedAuth === 'Bearer bad-key') {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'unauthorized' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          offers: [
            makeOffer({ id: 888, host_id: 888, dph_total: 0.27, inet_down: 1800 }),
            makeOffer({ id: 889, host_id: 889, dph_total: 0.42, gpu_name: 'RTX 4090', dlperf: 110 }),
          ],
        }),
      )
    })
  })
  await new Promise((resolve) => fakeVast.listen(0, '127.0.0.1', resolve))
  const { port } = fakeVast.address()
  const endpoint = `http://127.0.0.1:${port}/bundles/`

  try {
    const okPreview = await previewVastHosts({
      apiKey: 'secret-test-key',
      workloadId: '3d-trellis2',
      options: { preference: 'budget', maxHourlyBudget: 0.5 },
      endpoint,
    })
    assert.equal(okPreview.ok, true)
    assert.equal(okPreview.recommended.offerId, 888)
    assert.equal(receivedAuth, 'Bearer secret-test-key')
    assert.equal(receivedStorage, 60)

    const badPreview = await previewVastHosts({ apiKey: 'bad-key', endpoint })
    assert.equal(badPreview.ok, false)
    assert.equal(badPreview.error.code, 'auth_required')
    assert.ok(!JSON.stringify(badPreview).includes('bad-key'))

    // 路由层测试
    const [route] = createVastRoutes({ endpoint })
    assert.equal(route.path, ROUTES.vastPreview.path)
    assert.equal(route.method, ROUTES.vastPreview.method)
    const appServer = createServer((req, res) => route.handler(req, res))
    await new Promise((resolve) => appServer.listen(0, '127.0.0.1', resolve))
    const appPort = appServer.address().port
    try {
      const resp = await fetch(`http://127.0.0.1:${appPort}${ROUTES.vastPreview.path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workloadId: '3d-trellis2',
          preference: 'budget',
          maxHourlyBudget: 0.5,
        }),
      })
      assert.equal(resp.status, 200)
      const json = await resp.json()
      assert.equal(json.ok, true)
      assert.equal(json.preview.recommended.offerId, 888)
    } finally {
      appServer.close()
    }
  } finally {
    fakeVast.close()
  }
})

await test('视频画像(video-wan22)放开 Blackwell sm_120 (RTX 5090 / PRO 6000)，2D 画像继续拦截', () => {
  const rtx5090 = makeOffer({
    id: 5090,
    host_id: 5090,
    gpu_name: 'RTX 5090',
    compute_cap: 1200,
    gpu_ram: 32768,
    cpu_ram: 65536,
    disk_space: 120,
    inet_down: 1500,
    pcie_bw: 24,
    dph_total: 0.58,
    dlperf: 200,
  })
  const queryVideo = buildVastBundleQuery({ workload: VAST_WORKLOAD_PROFILES['video-wan22'] })
  assert.equal(queryVideo.compute_cap.lte, 1200)
  const resVideo = selectVastHosts([rtx5090], {
    workload: VAST_WORKLOAD_PROFILES['video-wan22'],
    options: { maxHourlyBudget: 0.8 },
  })
  assert.equal(resVideo.ok, true)
  assert.equal(resVideo.candidates.length, 1)
  assert.equal(resVideo.candidates[0].offerId, 5090)

  const query2d = buildVastBundleQuery({ workload: VAST_WORKLOAD_PROFILES['2d-heavy'] })
  assert.equal(query2d.compute_cap.lte, 900)
})

await test('preferredMachineId 能在零额外请求下定位上次同机（Top-K 内 / Top-K 外 / 超预算 / 不兼容 / 不可用）', () => {
  const offers = [
    makeOffer({ id: 701, host_id: 701, machine_id: 9001, dph_total: 0.25, inet_down: 2200 }),
    makeOffer({ id: 702, host_id: 702, machine_id: 9002, dph_total: 0.29, inet_down: 1800 }),
    makeOffer({ id: 703, host_id: 703, machine_id: 9003, dph_total: 0.38, inet_down: 1200 }),
    makeOffer({ id: 704, host_id: 704, machine_id: 9004, dph_total: 0.95, inet_down: 1500 }),
    makeOffer({ id: 705, host_id: 705, machine_id: 9005, gpu_ram: 8192, dph_total: 0.15 }),
  ]

  // 1. 命中 Top-K 内
  const hitTop = selectVastHosts(offers, {
    workload: VAST_WORKLOAD_PROFILES['2d-light'],
    options: { topK: 2, maxHourlyBudget: 0.5, preferredMachineId: '9001' },
  })
  assert.equal(hitTop.ok, true)
  assert.equal(hitTop.preferredMachine?.status, 'available')
  assert.equal(hitTop.preferredMachine?.inTopK, true)
  assert.equal(hitTop.preferredMachine?.candidate?.offerId, 701)

  // 2. 命中 Top-K 外但合规可租：不污染 Top-K candidates，单独通过 preferredMachine 带回
  const hitOutside = selectVastHosts(offers, {
    workload: VAST_WORKLOAD_PROFILES['2d-light'],
    options: { topK: 2, maxHourlyBudget: 0.5, preferredMachineId: '9003' },
  })
  assert.equal(hitOutside.candidates.length, 2)
  assert.equal(hitOutside.candidates.some((c) => c.offerId === 703), false)
  assert.equal(hitOutside.preferredMachine?.status, 'available')
  assert.equal(hitOutside.preferredMachine?.inTopK, false)
  assert.equal(hitOutside.preferredMachine?.candidate?.offerId, 703)

  // 3. 超出当前预算
  const overBudget = selectVastHosts(offers, {
    workload: VAST_WORKLOAD_PROFILES['2d-light'],
    options: { topK: 2, maxHourlyBudget: 0.5, preferredMachineId: '9004' },
  })
  assert.equal(overBudget.preferredMachine?.status, 'over_budget')
  assert.equal(overBudget.preferredMachine?.withinBudget, false)
  assert.equal(overBudget.preferredMachine?.candidate?.offerId, 704)

  // 4. 在库存中但被硬护栏拦截（显存不足）
  const incompatible = selectVastHosts(offers, {
    workload: VAST_WORKLOAD_PROFILES['2d-heavy'],
    options: { topK: 2, maxHourlyBudget: 0.5, preferredMachineId: '9005' },
  })
  assert.equal(incompatible.preferredMachine?.status, 'incompatible')
  assert.equal(incompatible.preferredMachine?.candidate, null)

  // 5. 不在可租库存中（已被别人租走或离线）
  const unavailable = selectVastHosts(offers, {
    workload: VAST_WORKLOAD_PROFILES['2d-light'],
    options: { topK: 2, maxHourlyBudget: 0.5, preferredMachineId: '99999' },
  })
  assert.equal(unavailable.preferredMachine?.status, 'unavailable')
  assert.equal(unavailable.preferredMachine?.candidate, null)
})

console.log(`\nvast-host-selector: ${passed} passed`)

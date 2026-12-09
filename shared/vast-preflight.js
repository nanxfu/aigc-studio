/**
 * Vast.ai 开机前算力与费用预估（纯函数：Host / Web Client 共用，严禁 import `node:*`）。
 *
 * 将 Vast.ai 实时报价（$/h + 下载流量费 + 冷启时长）与仓库真机实测基准结合，
 * 把抽象的小时单价换算成创作者可直接对比的「单条成片耗时 / 单条边际成本 / 含冷启首条花销」。
 *
 * @module shared/vast-preflight
 */

/**
 * Vast.ai 常见云端显卡算力倍率（相对免费云端 Tesla T4 = 1.0x，与 `shared/gpu-benchmark.js` 对齐）。
 * 匹配顺序由更具体型号到通用型号，避免 `RTX 4070 Ti Super` 被 `4070` 抢先匹配。
 */
export const VAST_GPU_SPEED_TABLE = Object.freeze([
  Object.freeze({ id: 'h200', label: 'H200', speedVsT4: 7.5, keywords: ['h200'] }),
  Object.freeze({ id: 'h100', label: 'H100', speedVsT4: 6.5, keywords: ['h100'] }),
  Object.freeze({ id: 'rtx-pro-6000', label: 'RTX PRO 6000', speedVsT4: 6.2, keywords: ['pro 6000'] }),
  Object.freeze({ id: 'rtx-5090', label: 'RTX 5090', speedVsT4: 5.8, keywords: ['5090'] }),
  Object.freeze({ id: 'rtx-6000-ada', label: 'RTX 6000 Ada', speedVsT4: 4.6, keywords: ['6000 ada', 'a6000 ada'] }),
  Object.freeze({ id: 'rtx-4090', label: 'RTX 4090', speedVsT4: 4.5, keywords: ['4090'] }),
  Object.freeze({ id: 'l40s', label: 'L40S', speedVsT4: 4.4, keywords: ['l40s'] }),
  Object.freeze({ id: 'a100', label: 'A100', speedVsT4: 4.2, keywords: ['a100'] }),
  Object.freeze({ id: 'rtx-5080', label: 'RTX 5080', speedVsT4: 4.1, keywords: ['5080'] }),
  Object.freeze({ id: 'l40', label: 'L40', speedVsT4: 3.6, keywords: ['l40'] }),
  Object.freeze({ id: 'rtx-5070-ti', label: 'RTX 5070 Ti', speedVsT4: 3.5, keywords: ['5070 ti'] }),
  Object.freeze({ id: 'rtx-4080', label: 'RTX 4080', speedVsT4: 3.4, keywords: ['4080'] }),
  Object.freeze({ id: 'rtx-4070-ti-super', label: 'RTX 4070 Ti Super', speedVsT4: 2.8, keywords: ['4070 ti super', '4070 ti'] }),
  Object.freeze({ id: 'a6000', label: 'RTX A6000', speedVsT4: 2.7, keywords: ['a6000'] }),
  Object.freeze({ id: 'rtx-3090', label: 'RTX 3090', speedVsT4: 2.6, keywords: ['3090'] }),
  Object.freeze({ id: 'a40', label: 'A40', speedVsT4: 2.4, keywords: ['a40'] }),
  Object.freeze({ id: 'rtx-5060-ti', label: 'RTX 5060 Ti', speedVsT4: 2.4, keywords: ['5060 ti'] }),
  Object.freeze({ id: 'rtx-4070', label: 'RTX 4070', speedVsT4: 2.35, keywords: ['4070'] }),
  Object.freeze({ id: 'a5000', label: 'RTX A5000', speedVsT4: 2.1, keywords: ['a5000'] }),
  Object.freeze({ id: 'l4', label: 'L4', speedVsT4: 1.9, keywords: ['tesla l4', 'nvidia l4', ' l4'] }),
  Object.freeze({ id: 'rtx-4060-ti', label: 'RTX 4060 Ti', speedVsT4: 1.85, keywords: ['4060 ti'] }),
  Object.freeze({ id: 'rtx-3080', label: 'RTX 3080', speedVsT4: 1.8, keywords: ['3080'] }),
  Object.freeze({ id: 'quadro-rtx-titan', label: 'Quadro RTX / TITAN', speedVsT4: 1.75, keywords: ['quadro rtx', 'titan rtx', 'titan'] }),
  Object.freeze({ id: 't4', label: 'Tesla T4', speedVsT4: 1.0, keywords: ['tesla t4', ' t4'] }),
])

/**
 * 仓库真机实测视频基准表（与 `models/<id>/spec.json` 与 2026-12 Vast.ai 真机验证口径对齐）。
 */
export const VAST_MODEL_BENCHMARKS = Object.freeze({
  'wan22-rapid-aio-nsfw': Object.freeze({
    refGpuId: 'rtx-3090',
    refGpuLabel: 'RTX 3090',
    steadySeconds: 85,
    peakVramMb: 12054,
    loadSeconds: 137.4,
    defaultDurationSec: 5,
    defaultResolution: '480p',
    mediaType: 'video',
  }),
  'wan22-i2v-a14b': Object.freeze({
    refGpuId: 'rtx-4090',
    refGpuLabel: 'RTX 4090',
    steadySeconds: 308.6,
    peakVramMb: 21436,
    loadSeconds: 25.4,
    defaultDurationSec: 5,
    defaultResolution: '480p',
    mediaType: 'video',
  }),
  'minimax-h3-10eros-nsfw': Object.freeze({
    refGpuId: 'rtx-4090',
    refGpuLabel: 'RTX 4090',
    steadySeconds: 255.5,
    peakVramMb: 11419,
    loadSeconds: 32,
    defaultDurationSec: 5,
    defaultResolution: '480p',
    mediaType: 'video',
  }),
  'minimax-h3-turbo': Object.freeze({
    refGpuId: 'rtx-4090',
    refGpuLabel: 'RTX 4090',
    steadySeconds: 255.5,
    peakVramMb: 11419,
    loadSeconds: 32,
    defaultDurationSec: 5,
    defaultResolution: '480p',
    mediaType: 'video',
  }),
  'ltx-2.5': Object.freeze({
    refGpuId: 'rtx-4090',
    refGpuLabel: 'RTX 4090',
    steadySeconds: 21,
    peakVramMb: 13894,
    loadSeconds: 18,
    defaultDurationSec: 5,
    defaultResolution: '480p',
    mediaType: 'video',
  }),
  'ltx-2.5-nsfw': Object.freeze({
    refGpuId: 'rtx-4090',
    refGpuLabel: 'RTX 4090',
    steadySeconds: 21,
    peakVramMb: 13894,
    loadSeconds: 18,
    defaultDurationSec: 5,
    defaultResolution: '480p',
    mediaType: 'video',
  }),
})

function finiteOf(value, fallback = null) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/** 识别 Vast.ai `gpuName` 对应的标准卡算力规格。 */
export function matchVastGpuSpec(gpuName) {
  const raw = String(gpuName ?? '').trim().toLowerCase()
  if (!raw) return null
  for (const entry of VAST_GPU_SPEED_TABLE) {
    if (entry.keywords.some((kw) => raw.includes(kw))) return entry
  }
  return null
}

function speedById(gpuId) {
  const found = VAST_GPU_SPEED_TABLE.find((item) => item.id === gpuId)
  return found ? found.speedVsT4 : 1.0
}

/**
 * 计算某台 Vast.ai 候选机运行指定模型预设的实测/估算耗时与成片花销。
 *
 * @param {object} candidate `selectVastHosts()` 返回的单条候选对象
 * @param {object | null} preset 模型预设对象（含 `id`, `mediaType`, `measured`）
 * @param {{ durationSec?: number, resolution?: string, count?: number }} [params]
 */
export function estimateCandidateForPreset(candidate, preset = null, params = {}) {
  const estimate = candidate?.estimate && typeof candidate.estimate === 'object' ? candidate.estimate : {}
  const dphTotal = Math.max(0, finiteOf(estimate.dphTotal ?? candidate?.dphTotal, 0))
  const downloadCost = Math.max(0, finiteOf(estimate.downloadCost, 0))
  const infraColdStartSec = Math.max(0, Math.round(finiteOf(estimate.coldStartSec, 0)))

  const presetId = typeof preset?.id === 'string' ? preset.id : ''
  const isVideo = preset?.mediaType === 'video' || preset?.category === 'video'
  const bench = presetId && Object.hasOwn(VAST_MODEL_BENCHMARKS, presetId)
    ? VAST_MODEL_BENCHMARKS[presetId]
    : null

  const measured = preset?.measured && typeof preset.measured === 'object' ? preset.measured : null
  const refGpuId = bench?.refGpuId ?? (isVideo ? 'rtx-4090' : 't4')
  const refGpuLabel = bench?.refGpuLabel ?? (isVideo ? 'RTX 4090' : 'Tesla T4')
  const refSteadySec = finiteOf(bench?.steadySeconds ?? measured?.steadySeconds, null)
  const loadSeconds = Math.max(0, Math.round(finiteOf(bench?.loadSeconds ?? measured?.loadSeconds, 20)))
  const peakVramMb = finiteOf(bench?.peakVramMb ?? measured?.peakVramMb, null)

  const matchedGpu = matchVastGpuSpec(candidate?.gpuName)
  const refSpeed = speedById(refGpuId)
  const candidateSpeed = matchedGpu?.speedVsT4 ?? null

  let durationMultiplier = 1
  if (isVideo) {
    const reqDuration = finiteOf(params?.durationSec, null)
    const defaultDuration = finiteOf(bench?.defaultDurationSec ?? preset?.video?.duration?.default, 5)
    if (reqDuration && reqDuration > 0 && defaultDuration && defaultDuration > 0) {
      durationMultiplier = Math.max(0.5, Math.min(3.5, reqDuration / defaultDuration))
    }
  }

  let resolutionMultiplier = 1
  if (isVideo && typeof params?.resolution === 'string') {
    const res = params.resolution.trim().toLowerCase()
    if (res === '720p' || res === '768p') resolutionMultiplier = 1.85
    else if (res === '1080p') resolutionMultiplier = 3.2
  }

  const paramScale = durationMultiplier * resolutionMultiplier
  let perItemSec = null
  let source = 'unknown'
  if (refSteadySec !== null && refSteadySec > 0) {
    if (matchedGpu && matchedGpu.id === refGpuId && Math.abs(paramScale - 1) < 0.01) {
      perItemSec = Math.round(refSteadySec)
      source = 'measured'
    } else if (candidateSpeed && candidateSpeed > 0) {
      perItemSec = Math.max(2, Math.round((refSteadySec * (refSpeed / candidateSpeed)) * paramScale))
      source = 'estimated'
    } else {
      perItemSec = Math.max(2, Math.round(refSteadySec * paramScale))
      source = 'estimated'
    }
  }

  const coldStartTotalSec = infraColdStartSec + loadSeconds
  const perItemCostUsd = perItemSec !== null ? Number(((dphTotal * perItemSec) / 3600).toFixed(4)) : null
  const firstItemTotalCostUsd = perItemSec !== null
    ? Number((downloadCost + ((coldStartTotalSec + perItemSec) / 3600) * dphTotal).toFixed(4))
    : Number((downloadCost + (coldStartTotalSec / 3600) * dphTotal).toFixed(4))

  const sampleBatchCount = isVideo ? 3 : Math.max(1, Math.min(20, Math.round(finiteOf(params?.count, 4)) || 4))
  const sampleBatchCostUsd = perItemSec !== null
    ? Number((downloadCost + ((coldStartTotalSec + perItemSec * sampleBatchCount) / 3600) * dphTotal).toFixed(4))
    : null

  const vramGb = finiteOf(candidate?.vramGb, 0)
  const vramTight = peakVramMb !== null && vramGb > 0 && vramGb * 1024 < peakVramMb * 1.08

  return {
    mediaType: isVideo ? 'video' : 'image',
    source,
    refGpuId,
    refGpuLabel,
    refSteadySec: refSteadySec !== null ? Math.round(refSteadySec) : null,
    matchedGpuId: matchedGpu?.id ?? null,
    coldStartTotalSec,
    perItemSec,
    perItemCostUsd,
    firstItemTotalCostUsd,
    sampleBatchCount,
    sampleBatchCostUsd,
    peakVramMb: peakVramMb !== null ? Math.round(peakVramMb) : null,
    vramTight,
  }
}

/**
 * 规范化用户从开机前弹窗提交的 Vast 选机决策（供 Host submit / session / vast provider 共用）。
 *
 * @param {unknown} raw
 * @returns {{ offerIds: number[], strict: boolean, candidates: Array<object> } | null}
 */
export function normalizeVastOfferSelection(raw) {
  if (!raw || typeof raw !== 'object') return null
  const offerIds = []
  const seen = new Set()
  if (Array.isArray(raw.offerIds)) {
    for (const id of raw.offerIds) {
      const n = Number(id)
      if (!Number.isInteger(n) || n <= 0 || seen.has(n)) continue
      seen.add(n)
      offerIds.push(n)
      if (offerIds.length >= 10) break
    }
  }
  const candidates = []
  const seenCandidateIds = new Set()
  if (Array.isArray(raw.candidates)) {
    for (const item of raw.candidates) {
      if (!item || typeof item !== 'object') continue
      const offerId = Number(item.offerId ?? item.askId)
      if (!Number.isInteger(offerId) || offerId <= 0 || seenCandidateIds.has(offerId)) continue
      seenCandidateIds.add(offerId)
      const dphTotal = finiteOf(item.dphTotal ?? item.estimate?.dphTotal, 0)
      candidates.push({
        askId: offerId,
        offerId,
        hostId: item.hostId !== undefined && item.hostId !== null ? String(item.hostId) : '',
        machineId: item.machineId !== undefined && item.machineId !== null ? String(item.machineId) : '',
        gpuName: typeof item.gpuName === 'string' ? item.gpuName.trim() : '',
        vramGb: Math.max(0, finiteOf(item.vramGb, 0)),
        dphTotal: Math.max(0, dphTotal),
        geolocation: typeof item.geolocation === 'string' ? item.geolocation.trim() : '',
      })
      if (candidates.length >= 10) break
    }
  }
  if (offerIds.length === 0 && candidates.length === 0) return null
  return {
    offerIds: offerIds.length > 0 ? offerIds : candidates.map((c) => c.offerId),
    strict: raw.strict === true,
    candidates,
  }
}

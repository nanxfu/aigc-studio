/**
 * SaladCloud 开机前算力与费用预估（纯函数：Host / Web Client 共用，严禁 import `node:*`）。
 *
 * 复用 `shared/vast-preflight.js` 的显卡算力倍率与真机实测基准（生图 / 视频 / 3D），
 * 结合 SaladCloud 的 4 档优先级（high / medium / low / batch）、实时在线节点数与
 * 「冷启拉镜像 $0 计费、仅 running 按秒计费」规则，给出与 Vast 同级透明度的开机前预估。
 *
 * @module shared/salad-preflight
 */

import { SALAD } from './contract.js'
import { estimateCandidateForPreset } from './vast-preflight.js'

export const SALAD_COUNTRY_PRESETS = Object.freeze([
  Object.freeze({
    id: 'fast_west',
    codes: Object.freeze([...SALAD.countryCodes]),
  }),
  Object.freeze({
    id: 'apac',
    codes: Object.freeze(['jp', 'sg', 'kr', 'tw']),
  }),
  Object.freeze({
    id: 'global',
    codes: Object.freeze([]),
  }),
])

export const SALAD_TIER_RISK = Object.freeze({
  high: 'none',
  medium: 'low',
  low: 'medium',
  batch: 'high',
})

function finiteOf(value, fallback = null) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

export function saladPreemptionRiskOf(tier, perItemSec = 0) {
  const normalizedTier = SALAD.tierIds.includes(tier) ? tier : SALAD.defaultTier
  const sec = Number(perItemSec) || 0
  if (normalizedTier === 'batch' && sec > 120) return 'high'
  if (normalizedTier === 'low' && sec > 600) return 'medium'
  return SALAD_TIER_RISK[normalizedTier] ?? 'low'
}

/**
 * 计算 Salad 候选 GPU 卡型运行指定模型预设的实测/估算耗时与成片花销。
 * 冷启拉镜像阶段在 SaladCloud 完全免费（$0），只计入 running 阶段推理费用。
 *
 * @param {object} candidate 预览返回的单个 GPU 候选对象
 * @param {object | null} preset 模型预设对象
 * @param {{ tier?: string, durationSec?: number, resolution?: string, count?: number }} [params]
 */
export function estimateSaladCandidateForPreset(candidate, preset = null, params = {}) {
  const tier = SALAD.tierIds.includes(params?.tier) ? params.tier : SALAD.defaultTier
  const hourlyPrice = finiteOf(candidate?.prices?.[tier] ?? candidate?.hourlyPriceUsd, 0)
  const adapted = {
    gpuName: candidate?.gpuName ?? candidate?.name ?? '',
    vramGb: finiteOf(candidate?.vramGb, 0),
    dphTotal: Math.max(0, hourlyPrice),
    estimate: {
      dphTotal: Math.max(0, hourlyPrice),
      downloadCost: 0,
      coldStartSec: 0,
    },
  }
  const base = estimateCandidateForPreset(adapted, preset, params)
  const preemptionRisk = saladPreemptionRiskOf(tier, base.perItemSec)
  const coldStartWaitSec = base.coldStartTotalSec
  const batchOnlyRunCostUsd =
    base.perItemSec !== null && hourlyPrice > 0
      ? Number((((base.perItemSec * base.sampleBatchCount) / 3600) * hourlyPrice).toFixed(4))
      : base.perItemCostUsd !== null
        ? Number((base.perItemCostUsd * base.sampleBatchCount).toFixed(4))
        : null

  return {
    ...base,
    tier,
    hourlyPriceUsd: hourlyPrice,
    // Salad 拉镜像/分配节点阶段免费，仅 running 阶段计费
    coldStartWaitSec,
    firstItemTotalCostUsd: base.perItemCostUsd,
    sampleBatchCostUsd: batchOnlyRunCostUsd,
    preemptionRisk,
    preemptionWarning:
      (tier === 'batch' && (base.perItemSec ?? 0) > 120) ||
      (tier === 'low' && (base.perItemSec ?? 0) > 600),
  }
}

/**
 * 规范化用户从 Salad 开机前弹窗提交的选卡决策（供 Host submit / session / salad provider 共用）。
 *
 * @param {unknown} raw
 * @returns {{ gpuClassIds: string[], tier: string, countryCodes: string[], strict: boolean, gpuNames: string[] } | null}
 */
export function normalizeSaladSelection(raw) {
  if (!raw || typeof raw !== 'object') return null
  const gpuClassIds = []
  const seenIds = new Set()
  if (Array.isArray(raw.gpuClassIds)) {
    for (const id of raw.gpuClassIds) {
      const s = typeof id === 'string' ? id.trim() : ''
      if (!s || seenIds.has(s)) continue
      seenIds.add(s)
      gpuClassIds.push(s)
      if (gpuClassIds.length >= 6) break
    }
  }
  const gpuNames = []
  if (Array.isArray(raw.gpuNames)) {
    for (const name of raw.gpuNames) {
      const s = typeof name === 'string' ? name.trim() : ''
      if (s) gpuNames.push(s)
      if (gpuNames.length >= 6) break
    }
  }
  const tier = SALAD.tierIds.includes(raw.tier) ? raw.tier : SALAD.defaultTier
  const countryCodes = Array.isArray(raw.countryCodes)
    ? raw.countryCodes
        .map((c) => (typeof c === 'string' ? c.trim().toLowerCase() : ''))
        .filter((c) => /^[a-z]{2}$/.test(c))
        .slice(0, 50)
    : [...SALAD.countryCodes]

  if (gpuClassIds.length === 0 && !SALAD.tierIds.includes(raw.tier) && !Array.isArray(raw.countryCodes)) {
    return null
  }
  return {
    gpuClassIds,
    gpuNames,
    tier,
    countryCodes,
    strict: raw.strict === true,
  }
}

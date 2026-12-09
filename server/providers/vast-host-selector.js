/**
 * Vast.ai 主机选择器（纯函数内核 + 实时只读预览）。
 *
 * 设计目标：
 *  1. 硬门禁与 AIGC Studio 镜像 / 模型契约对齐：
 *     - CUDA >= 12.4、Ampere+（compute_cap >= 800，过滤 2080Ti/P40 等无原生 bf16 老卡）；
 *     - 默认排除中国大陆节点（海外 HF CDN 直连超时）；
 *     - 下载流量费熔断上限（防 $0.039/GB 类高流量费陷阱）；
 *     - 显存 / 系统内存（含 cpuOffload 余量）/ 磁盘容量 / 磁盘带宽最低门槛；
 *     - 本地 host_id / machine_id 冷却黑名单。
 *  2. 按「单次会话有效成本 + 冷启等待 + 算力吞吐 + 磁盘停机费 + 可靠性」综合打分，
 *     而非简单按 dph_total 排序。
 *  3. 三阶放宽（Tier 0 → Tier 1 → Tier 2）+ 按 host_id 去重输出 Top-K 抢单回退队列；
 *     空池时自动反推最小可命中预算，直接支撑设置页实时试算预览（POST /api/vast/preview）。
 *  4. 面向设置页只暴露 3 个心理预期维度（preference / maxHourlyBudget / sessionMode）
 *     和少量折叠高级项，底层安全护栏不可被调坏。
 *
 * @module server/providers/vast-host-selector
 */

import { VAST } from '../../shared/contract.js'
import { PRESETS } from '../../shared/models.js'
import { variantOf } from '../../shared/variants.js'
import { httpText } from '../net.js'
import { logText } from '../redact.js'

export const VAST_BUNDLES_ENDPOINT = `${VAST.apiBaseUrl}/bundles/`

/** 系统级硬安全护栏（不开放为普通用户滑块，防止调出不可用或天价账单组合）。 */
export const VAST_HARD_GATES = Object.freeze({
  minCudaVersion: VAST.minCudaVersion,
  minComputeCap: VAST.minComputeCap,
  maxComputeCap: VAST.maxComputeCap,
  minDiskBwMbPerSec: VAST.minDiskBwMbPerSec,
  minOffloadPcieBwGbPerSec: 6,
  maxCircuitBreakerDownCostPerGb: VAST.maxCircuitBreakerDownCostPerGb,
  maxCircuitBreakerUpCostPerGb: 0.02,
  minDurationSec: VAST.minDurationSec,
  bootOverheadSec: 25,
  downloadEffectiveRatio: 0.6,
  maxEffectiveDownloadMbps: 8500,
  storageTrapThresholdPerGbMonth: 0.35,
  defaultExcludeCountries: VAST.defaultExcludeCountries,
  defaultGpuCandidates: VAST.defaultGpuCandidates,
})

/** 设置页维度 1：选机偏好（映射底层权重与默认带宽门槛）。 */
export const VAST_PREFERENCE_PRESETS = Object.freeze({
  budget: Object.freeze({
    id: 'budget',
    label: '省钱优先',
    tier0MinDownMbps: 500,
    tier0MaxDownCostPerGb: 0.003,
    weights: VAST.preferenceWeights.budget,
  }),
  balanced: Object.freeze({
    id: 'balanced',
    label: '均衡（默认）',
    tier0MinDownMbps: 650,
    tier0MaxDownCostPerGb: 0.003,
    weights: VAST.preferenceWeights.balanced,
  }),
  fast: Object.freeze({
    id: 'fast',
    label: '速度优先',
    tier0MinDownMbps: 900,
    tier0MaxDownCostPerGb: 0.004,
    weights: VAST.preferenceWeights.fast,
  }),
})

/** 设置页维度 3：预计使用方式（决定一次性冷启/流量费与小时算力价的摊销时长）。 */
export const VAST_SESSION_MODES = Object.freeze({
  quick: Object.freeze({
    id: 'quick',
    label: '短测几张（~20 分钟）',
    expectedHours: VAST.sessionModeHours.quick,
    coldStartMultiplier: VAST.sessionModeMultipliers.quick.coldStart,
    reliabilityMultiplier: VAST.sessionModeMultipliers.quick.reliability,
  }),
  standard: Object.freeze({
    id: 'standard',
    label: '常规创作（~1 小时）',
    expectedHours: VAST.sessionModeHours.standard,
    coldStartMultiplier: VAST.sessionModeMultipliers.standard.coldStart,
    reliabilityMultiplier: VAST.sessionModeMultipliers.standard.reliability,
  }),
  heavy: Object.freeze({
    id: 'heavy',
    label: '重度连跑（2 小时+）',
    expectedHours: VAST.sessionModeHours.heavy,
    coldStartMultiplier: VAST.sessionModeMultipliers.heavy.coldStart,
    reliabilityMultiplier: VAST.sessionModeMultipliers.heavy.reliability,
  }),
})

/** 内置典型 Workload 画像（与 2026-11/12 实测口径对齐，也可由模型 spec 动态推导）。 */
export const VAST_WORKLOAD_PROFILES = Object.freeze({
  '2d-light': Object.freeze({
    id: '2d-light',
    label: '2D 轻量（SDXL / Flux2 4B）',
    imageGb: 3.16,
    modelDownloadGb: 10.0,
    minVramGb: 16,
    minRamGb: 24,
    diskGb: 50,
    cpuOffload: false,
    prefer48GbNoOffload: false,
  }),
  '2d-heavy': Object.freeze({
    id: '2d-heavy',
    label: '2D 满血重模型（Flux2 9B / Qwen / Z-Image）',
    imageGb: 3.16,
    modelDownloadGb: 30.5,
    minVramGb: 24,
    minRamGb: 32,
    diskGb: 80,
    cpuOffload: true,
    prefer48GbNoOffload: true,
  }),
  '3d-trellis2': Object.freeze({
    id: '3d-trellis2',
    label: '3D 资产（TRELLIS.2 瘦身镜像）',
    imageGb: 3.79,
    modelDownloadGb: 11.01,
    minVramGb: 24,
    minRamGb: 26,
    diskGb: 60,
    cpuOffload: false,
    prefer48GbNoOffload: false,
  }),
  'video-ltx25': Object.freeze({
    id: 'video-ltx25',
    label: '视频（LTX-2.5 音画一体）',
    imageGb: 3.81,
    modelDownloadGb: 28.7,
    minVramGb: 24,
    minRamGb: 48,
    minDownMbps: 500,
    diskGb: 80,
    cpuOffload: true,
    prefer48GbNoOffload: false,
    maxComputeCap: 1200,
  }),
  'video-wan22': Object.freeze({
    id: 'video-wan22',
    label: '视频（Wan 2.2 A14B MoE GGUF/FP8 双专家）',
    imageGb: 3.81,
    modelDownloadGb: 22.0,
    minVramGb: 24,
    minRamGb: 64,
    minDownMbps: 500,
    diskGb: 85,
    cpuOffload: true,
    prefer48GbNoOffload: true,
    maxComputeCap: 1200,
  }),
  'video-wan22-rapid': Object.freeze({
    id: 'video-wan22-rapid',
    label: '视频（Wan 2.2 Rapid AIO 单主干 4 步）',
    imageGb: 3.81,
    modelDownloadGb: 13.5,
    minVramGb: 16,
    minRamGb: 32,
    minDownMbps: 400,
    diskGb: 60,
    cpuOffload: true,
    prefer48GbNoOffload: false,
    maxComputeCap: 1200,
  }),
  'video-minimax-h3': Object.freeze({
    id: 'video-minimax-h3',
    label: '视频（MiniMax H3 Pruned NVFP4/INT8 音画一体，优先 5090）',
    imageGb: 3.81,
    modelDownloadGb: 24.0,
    minVramGb: 24,
    minRamGb: 48,
    minDownMbps: 500,
    diskGb: 85,
    cpuOffload: true,
    prefer48GbNoOffload: true,
    maxComputeCap: 1200,
  }),
})

/**
 * `video-ltx25` 的量化档位画像覆盖。
 *
 * 同一张 LTX-2.5 模型卡片通过 `quantTier` 切换权重（Q4 甜点档 / Q8 高保真 / NVFP4 5090 极速），
 * 三档的显存、系统内存、磁盘与下载量差一个量级；若共用 Q4 画像，选机要么租到跑不动的 24GB 卡
 * （Q8_0 需要 32GB+），要么为一个 13GB 的下载多付 40GB 磁盘费。这里按档位覆盖画像字段，
 * 只有显式存在的键才覆盖，其余沿用基础画像。
 *
 * 体积口径（HuggingFace `?blobs=true` 实测字节数，2026-12-08）：
 *   - UD-Q4_K_XL 14,000,234,880 B（13.04 GiB）→ 含 TE/VAE 约 24 GB 下载
 *   - Q8_0 22,779,666,816 B（21.22 GiB）→ 含 TE/VAE 约 34 GB 下载
 *   - NVFP4 13,572,563,959 B（12.64 GiB，DmitryDB）→ 含 TE/VAE 约 22 GB 下载
 */
export const LTX25_QUANT_TIER_PROFILES = Object.freeze({
  ud_q4_k_xl: Object.freeze({}),
  fp8: Object.freeze({
    minVramGb: 24,
    minRamGb: 40,
    diskGb: 85,
    modelDownloadGb: 30.5,
  }),
  q8_0: Object.freeze({
    minVramGb: 32,
    minRamGb: 48,
    diskGb: 95,
    modelDownloadGb: 34.0,
  }),
  nvfp4: Object.freeze({
    // sm_120 = Blackwell（RTX 5090 / RTX PRO 6000）。FP4 Tensor Core 只在 sm_120+ 存在，
    // 因此在 4090 上误选该档时必须在选机阶段就落空，而不是等远端跑出结果再报错。
    minComputeCap: 1200,
    minVramGb: 24,
    minRamGb: 40,
    diskGb: 75,
    modelDownloadGb: 22.0,
  }),
})

/**
 * NVFP4 档位的 Blackwell 卡池。
 *
 * `VAST.defaultGpuCandidates` 只覆盖 cu124 兼容的 sm_80~sm_90 卡，不含 50 系；
 * NVFP4 需要 sm_120+，因此该档单独走这份卡池，否则查询体永远筛不出一台可用机器。
 */
export const VAST_BLACKWELL_GPU_CANDIDATES = Object.freeze([
  'RTX 5090',
  'RTX PRO 6000',
  'RTX PRO 6000 Blackwell',
  'RTX 5060 Ti',
  'RTX 5070 Ti',
  'RTX 5080',
])

export const VAST_SELECTOR_DEFAULTS = Object.freeze({
  preference: VAST.defaultPreference,
  maxHourlyBudget: VAST.defaultMaxHourlyBudget,
  sessionMode: VAST.defaultSessionMode,
  minReliability: VAST.defaultMinReliability,
  allow48GbUpgrade: true,
  preferDirectPort: true,
  verifiedOnly: true,
  topK: 5,
  excludeCountries: VAST.defaultExcludeCountries,
  preferredCountries: Object.freeze([]),
})

function finiteOf(value, fallback = null) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value))
}

function upperCountryOf(geolocation) {
  if (typeof geolocation !== 'string' || !geolocation.trim()) return ''
  const parts = geolocation.split(',')
  return parts[parts.length - 1].trim().toUpperCase()
}

/**
 * 从 AIGC Studio 模型预设（id 或对象）与变体推导 Vast Workload 画像。
 * 与 server/providers/salad.js 的显存/内存估算口径保持一致。
 *
 * @param {string | object | null} presetOrId 预设 id 或 spec 对象
 * @param {string | object | null} [variantOrId] 变体 id 或变体对象
 * @param {{ imageGb?: number }} [extra]
 */
export function deriveWorkloadProfile(presetOrId, variantOrId = null, { imageGb = 3.16 } = {}) {
  const preset =
    typeof presetOrId === 'string'
      ? (PRESETS.find((item) => item.id === presetOrId) ?? null)
      : presetOrId && typeof presetOrId === 'object'
        ? presetOrId
        : null
  if (
    typeof preset?.vastProfile === 'string' &&
    Object.hasOwn(VAST_WORKLOAD_PROFILES, preset.vastProfile)
  ) {
    return VAST_WORKLOAD_PROFILES[preset.vastProfile]
  }
  const variant =
    typeof variantOrId === 'string'
      ? variantOrId
        ? variantOf(preset, variantOrId)
        : null
      : variantOrId && typeof variantOrId === 'object'
        ? variantOrId
        : null

  const pipeline =
    variant?.pipeline && typeof variant.pipeline === 'object' ? variant.pipeline : preset?.pipeline
  const peakMb = finiteOf(
    variant?.peakVramMb ?? preset?.peakVramMb ?? preset?.measured?.peakVramMb,
    0,
  )
  const gpus = Math.max(1, finiteOf(preset?.gpus, 1))
  const modelDownloadGb = Math.max(
    1,
    finiteOf(variant?.downloadGb ?? pipeline?.downloadGb ?? preset?.downloadGb, 12),
  )
  const cpuOffload = pipeline?.cpuOffload === true
  const defaultUnmeasuredVramGb = gpus === 1 && !cpuOffload && modelDownloadGb <= 10 ? 16 : 24
  const minVramGb =
    peakMb > 0
      ? Math.max(12, Math.min(48, Math.ceil((peakMb * gpus) / 1024) + 2))
      : defaultUnmeasuredVramGb
  const minRamGb = cpuOffload
    ? Math.max(32, Math.ceil((modelDownloadGb + 12) / 4) * 4)
    : modelDownloadGb >= 15
      ? 28
      : 24
  const diskGb = Math.max(50, Math.ceil((imageGb * 2.2 + modelDownloadGb * 1.6 + 15) / 10) * 10)
  return {
    id: preset?.id ? `model:${preset.id}${variant?.id ? `:${variant.id}` : ''}` : 'custom',
    label: preset?.name ?? preset?.id ?? '自定义模型',
    imageGb,
    modelDownloadGb,
    minVramGb,
    minRamGb,
    diskGb,
    cpuOffload,
    prefer48GbNoOffload: cpuOffload && modelDownloadGb >= 20,
  }
}

/**
 * 按量化档位覆盖 Workload 画像（当前只有 `video-ltx25` 声明了档位表）。
 *
 * 未声明档位表的画像原样返回，行为与改造前逐字一致。
 *
 * @param {object} workload 基础画像
 * @param {string} quantTier 档位标识（`ud_q4_k_xl` / `fp8` / `q8_0` / `nvfp4`）
 */
export function applyQuantTierProfile(workload, quantTier) {
  const tier = typeof quantTier === 'string' ? quantTier.trim().toLowerCase() : ''
  if (!tier || workload?.id !== 'video-ltx25') return workload
  const overrides = LTX25_QUANT_TIER_PROFILES[tier]
  if (!overrides || Object.keys(overrides).length === 0) return workload
  return { ...workload, ...overrides, quantTier: tier }
}

/** 根据 presetId / variantId / workloadId 归一出最终 Workload 画像。 */
export function resolveWorkloadProfile({
  presetId = '',
  variantId = '',
  workloadId = '',
  quantTier = '',
  imageGb = 3.16,
} = {}) {
  if (typeof workloadId === 'string' && Object.hasOwn(VAST_WORKLOAD_PROFILES, workloadId)) {
    return applyQuantTierProfile(VAST_WORKLOAD_PROFILES[workloadId], quantTier)
  }
  if (typeof presetId === 'string' && presetId.trim()) {
    const found = PRESETS.find((item) => item.id === presetId.trim())
    if (found) {
      return applyQuantTierProfile(deriveWorkloadProfile(found, variantId, { imageGb }), quantTier)
    }
  }
  return VAST_WORKLOAD_PROFILES['2d-light']
}

/** 规范化用户设置参数，防止非法值破坏选机逻辑。 */
export function normalizeSelectorOptions(raw = {}) {
  const preference = Object.hasOwn(VAST_PREFERENCE_PRESETS, raw.preference)
    ? raw.preference
    : VAST_SELECTOR_DEFAULTS.preference
  const sessionMode = Object.hasOwn(VAST_SESSION_MODES, raw.sessionMode)
    ? raw.sessionMode
    : VAST_SELECTOR_DEFAULTS.sessionMode
  const budgetRaw = raw.maxHourlyBudget
  const maxHourlyBudget =
    budgetRaw === null || budgetRaw === Number.POSITIVE_INFINITY || budgetRaw === 'unlimited'
      ? Number.POSITIVE_INFINITY
      : clamp(
          finiteOf(budgetRaw, VAST_SELECTOR_DEFAULTS.maxHourlyBudget),
          VAST.minHourlyBudget,
          VAST.maxHourlyBudget,
        )
  const minReliability = clamp(
    finiteOf(raw.minReliability, VAST_SELECTOR_DEFAULTS.minReliability),
    0.9,
    0.999,
  )
  const excludeCountries = Array.isArray(raw.excludeCountries)
    ? raw.excludeCountries.map((c) => String(c).trim().toUpperCase()).filter(Boolean)
    : [...VAST_HARD_GATES.defaultExcludeCountries]
  const preferredCountries = Array.isArray(raw.preferredCountries)
    ? raw.preferredCountries.map((c) => String(c).trim().toUpperCase()).filter(Boolean)
    : []
  const blockedHostIds = new Set(
    Array.isArray(raw.blockedHostIds) ? raw.blockedHostIds.map(String) : [],
  )
  const blockedMachineIds = new Set(
    Array.isArray(raw.blockedMachineIds) ? raw.blockedMachineIds.map(String) : [],
  )
  const preferredMachineId =
    raw.preferredMachineId != null && String(raw.preferredMachineId).trim()
      ? String(raw.preferredMachineId).trim()
      : null
  const topK = clamp(Math.floor(finiteOf(raw.topK, VAST_SELECTOR_DEFAULTS.topK)), 1, 20)

  return {
    preference,
    sessionMode,
    maxHourlyBudget,
    minReliability,
    allow48GbUpgrade: raw.allow48GbUpgrade !== false,
    preferDirectPort: raw.preferDirectPort !== false,
    verifiedOnly: raw.verifiedOnly !== false,
    topK,
    excludeCountries,
    preferredCountries,
    blockedHostIds,
    blockedMachineIds,
    preferredMachineId,
  }
}

/**
 * 构造 Vast.ai POST /api/v0/bundles/ 查询体。
 * 关键点：allocated_storage 按真实 workload.diskGb 传入，使返回的 dph_total 含准确磁盘费。
 */
export function buildVastBundleQuery({
  workload = VAST_WORKLOAD_PROFILES['2d-light'],
  options = {},
  gpuNames = null,
  limit = 120,
} = {}) {
  const opts = normalizeSelectorOptions(options)
  const maxComputeCap = finiteOf(workload?.maxComputeCap, VAST_HARD_GATES.maxComputeCap)
  const minComputeCap = Math.max(
    VAST_HARD_GATES.minComputeCap,
    finiteOf(workload?.minComputeCap, VAST_HARD_GATES.minComputeCap),
  )
  const query = {
    num_gpus: { eq: 1 },
    rentable: { eq: true },
    cuda_max_good: { gte: VAST_HARD_GATES.minCudaVersion },
    compute_cap: { gte: minComputeCap, lte: maxComputeCap },
    gpu_ram: { gte: Math.max(12, workload.minVramGb) * 1024 - 1024 },
    disk_space: { gte: workload.diskGb },
    reliability: { gte: opts.minReliability },
    inet_down_cost: { lte: VAST_HARD_GATES.maxCircuitBreakerDownCostPerGb },
    type: 'on-demand',
    order: [['dph_total', 'asc']],
    limit,
    allocated_storage: workload.diskGb,
  }
  if (opts.verifiedOnly) {
    query.verified = { eq: true }
  }
  if (Array.isArray(gpuNames) && gpuNames.length > 0) {
    query.gpu_name = { in: gpuNames }
  }
  return query
}

/** 对单个 offer 做硬门禁检查，不通过则返回明确原因码，便于调试和统计淘汰分布。 */
export function checkHardGates(offer, workload, opts) {
  if (!offer || typeof offer !== 'object') return 'invalid_offer'
  if (offer.rentable === false) return 'not_rentable'
  const isVerified =
    offer.verified === true || String(offer.verification || '').toLowerCase() === 'verified'
  if (opts.verifiedOnly && !isVerified) return 'unverified'

  const hostId = offer.host_id != null ? String(offer.host_id) : ''
  const machineId = offer.machine_id != null ? String(offer.machine_id) : ''
  if (hostId && opts.blockedHostIds.has(hostId)) return 'blocked_host'
  if (machineId && opts.blockedMachineIds.has(machineId)) return 'blocked_machine'

  const dph = finiteOf(offer.dph_total)
  if (dph === null || dph <= 0) return 'missing_price'

  const cuda = finiteOf(offer.cuda_max_good, 0)
  if (cuda < VAST_HARD_GATES.minCudaVersion) return 'cuda_too_old'

  const maxComputeCap = finiteOf(workload?.maxComputeCap, VAST_HARD_GATES.maxComputeCap)
  // 画像可抬高算力下限（NVFP4 要求 sm_120+）；系统级 minComputeCap 仍是最低线，不得被画像放宽。
  const minComputeCap = Math.max(
    VAST_HARD_GATES.minComputeCap,
    finiteOf(workload?.minComputeCap, VAST_HARD_GATES.minComputeCap),
  )
  const computeCap = finiteOf(offer.compute_cap, 0)
  if (computeCap > 0 && (computeCap < minComputeCap || computeCap > maxComputeCap)) {
    return 'arch_unsupported'
  }

  const vramGb = finiteOf(offer.gpu_ram, 0) / 1024
  if (vramGb < workload.minVramGb - 0.5) return 'vram_insufficient'
  if (!opts.allow48GbUpgrade && vramGb >= 40 && workload.minVramGb <= 24) {
    return 'vram_48g_disabled'
  }

  const ramGb = finiteOf(offer.cpu_ram, 0) / 1024
  if (ramGb < workload.minRamGb - 1.5) return 'ram_insufficient'

  const diskSpace = finiteOf(offer.disk_space, 0)
  if (diskSpace < workload.diskGb) return 'disk_insufficient'

  const diskBw = finiteOf(offer.disk_bw, 0)
  if (diskBw > 0 && diskBw < VAST_HARD_GATES.minDiskBwMbPerSec) return 'disk_too_slow'

  const rel = finiteOf(offer.reliability, 0)
  if (rel < opts.minReliability) return 'reliability_too_low'

  const duration = finiteOf(offer.duration)
  if (duration !== null && duration < VAST_HARD_GATES.minDurationSec) return 'duration_too_short'

  const downCost = finiteOf(offer.inet_down_cost, 0)
  if (downCost > VAST_HARD_GATES.maxCircuitBreakerDownCostPerGb) return 'ingress_cost_trap'

  const upCost = finiteOf(offer.inet_up_cost, 0)
  if (upCost > VAST_HARD_GATES.maxCircuitBreakerUpCostPerGb) return 'egress_cost_trap'

  const pcieBw = finiteOf(offer.pcie_bw, 0)
  if (
    workload?.cpuOffload === true &&
    pcieBw > 0 &&
    pcieBw < VAST_HARD_GATES.minOffloadPcieBwGbPerSec
  ) {
    return 'pcie_too_slow'
  }

  const minDownMbps = finiteOf(workload?.minDownMbps, 0)
  if (minDownMbps > 0 && finiteOf(offer.inet_down, 0) < minDownMbps) {
    return 'bandwidth_insufficient'
  }

  const country = upperCountryOf(offer.geolocation)
  if (country && opts.excludeCountries.includes(country)) return 'excluded_country'

  return null
}

/** 估算单次会话费用、冷启时长与停机保盘盈亏平衡点。 */
export function estimateOfferSession(offer, workload, opts) {
  const sessionPreset = VAST_SESSION_MODES[opts.sessionMode]
  const expectedHours = sessionPreset.expectedHours
  const totalDownloadGb = workload.imageGb + workload.modelDownloadGb

  const dphTotal = finiteOf(offer.dph_total, 0)
  const inetDownMbps = Math.max(50, finiteOf(offer.inet_down, 100))
  const inetDownCost = Math.max(0, finiteOf(offer.inet_down_cost, 0))
  const diskBw = Math.max(VAST_HARD_GATES.minDiskBwMbPerSec, finiteOf(offer.disk_bw, 1000))
  const storageCostPerGbMonth = Math.max(0, finiteOf(offer.storage_cost, 0.2))
  const vramGb = finiteOf(offer.gpu_ram, 0) / 1024

  const effectiveMbps = Math.min(
    inetDownMbps * VAST_HARD_GATES.downloadEffectiveRatio,
    VAST_HARD_GATES.maxEffectiveDownloadMbps,
  )
  const coldDownloadSec = (totalDownloadGb * 8 * 1000) / effectiveMbps
  const unpackLoadSec = (totalDownloadGb * 1024) / diskBw
  const coldStartSec = Math.round(coldDownloadSec + unpackLoadSec + VAST_HARD_GATES.bootOverheadSec)

  const computeCost = dphTotal * expectedHours
  const downloadCost = inetDownCost * totalDownloadGb
  const effectiveSessionCost = computeCost + downloadCost
  const effectiveHourlyCost = effectiveSessionCost / expectedHours

  // 单位有效算力成本（反映「跑完固定批次自动停机」的真实成片单价）：
  // sm_89+（4090/5090/L40S）在 FP8/SageAttention 下相对同 dlperf 的老架构有额外实测加速。
  const dlperf = Math.max(15, finiteOf(offer.dlperf, 30))
  const computeCap = finiteOf(offer.compute_cap, 0)
  const fp8Bonus = computeCap >= 890 ? 1.25 : 1.0
  const effectiveComputeFactor = Math.max(0.25, (dlperf / 60) * fp8Bonus)
  const effectiveWorkUnitCost = effectiveSessionCost / effectiveComputeFactor
  const pcieBwGbPerSec = finiteOf(offer.pcie_bw, null)

  const stoppedStoragePerHour = (storageCostPerGbMonth * workload.diskGb) / 730
  const rebuildOverheadCost = downloadCost + (coldStartSec / 3600) * dphTotal
  const stopBreakevenHours =
    stoppedStoragePerHour > 0
      ? rebuildOverheadCost / stoppedStoragePerHour
      : Number.POSITIVE_INFINITY

  const avoidsCpuOffload = workload.prefer48GbNoOffload === true && vramGb >= 40

  return {
    expectedHours,
    totalDownloadGb: Number(totalDownloadGb.toFixed(2)),
    dphTotal: Number(dphTotal.toFixed(4)),
    inetDownMbps: Math.round(inetDownMbps),
    inetDownCostPerGb: Number(inetDownCost.toFixed(5)),
    inetUpCostPerGb: Number(Math.max(0, finiteOf(offer.inet_up_cost, 0)).toFixed(5)),
    pcieBwGbPerSec: pcieBwGbPerSec !== null ? Number(pcieBwGbPerSec.toFixed(1)) : null,
    storageCostPerGbMonth: Number(storageCostPerGbMonth.toFixed(3)),
    stoppedStoragePerHour: Number(stoppedStoragePerHour.toFixed(4)),
    coldStartSec,
    computeCost: Number(computeCost.toFixed(4)),
    downloadCost: Number(downloadCost.toFixed(4)),
    effectiveSessionCost: Number(effectiveSessionCost.toFixed(4)),
    effectiveHourlyCost: Number(effectiveHourlyCost.toFixed(4)),
    effectiveWorkUnitCost: Number(effectiveWorkUnitCost.toFixed(4)),
    stopBreakevenHours: Number.isFinite(stopBreakevenHours)
      ? Number(stopBreakevenHours.toFixed(1))
      : null,
    avoidsCpuOffload,
  }
}

function rankPool(entries, workload, opts) {
  if (entries.length === 0) return []
  const pref = VAST_PREFERENCE_PRESETS[opts.preference]
  const sessionPreset = VAST_SESSION_MODES[opts.sessionMode]

  const rawWeights = {
    cost: pref.weights.cost,
    coldStart: pref.weights.coldStart * sessionPreset.coldStartMultiplier,
    compute: pref.weights.compute,
    reliability: pref.weights.reliability * sessionPreset.reliabilityMultiplier,
  }
  const weightSum = Object.values(rawWeights).reduce((acc, v) => acc + v, 0)
  const w = Object.fromEntries(Object.entries(rawWeights).map(([k, v]) => [k, v / weightSum]))

  const costs = entries.map((e) => e.estimate.effectiveSessionCost)
  const minCost = Math.min(...costs)
  const maxCost = Math.max(...costs)

  const unitCosts = entries.map((e) => e.estimate.effectiveWorkUnitCost)
  const minUnitCost = Math.min(...unitCosts)

  const dlperfs = entries.map((e) => Math.max(1, finiteOf(e.offer.dlperf, 30)))
  const maxDlperf = Math.max(...dlperfs)

  return entries
    .map((entry) => {
      const { offer, estimate } = entry
      const costRatioScore = clamp(minCost / Math.max(0.001, estimate.effectiveSessionCost), 0, 1)
      const costRangeScore =
        maxCost > minCost ? 1 - (estimate.effectiveSessionCost - minCost) / (maxCost - minCost) : 1
      const sessionCostScore = 0.65 * costRatioScore + 0.35 * costRangeScore
      const workUnitScore = clamp(minUnitCost / Math.max(0.001, estimate.effectiveWorkUnitCost), 0, 1)
      const costScore = 0.6 * sessionCostScore + 0.4 * workUnitScore

      const coldStartScore = clamp(1 - Math.max(0, estimate.coldStartSec - 60) / 840, 0, 1)

      const dlperf = Math.max(1, finiteOf(offer.dlperf, 30))
      let computeScore = clamp(dlperf / Math.max(1, maxDlperf), 0, 1)
      if (estimate.avoidsCpuOffload) {
        computeScore = clamp(computeScore + 0.25, 0, 1)
      }

      const rel = finiteOf(offer.reliability, 0.97)
      const relNorm = clamp((rel - 0.95) / 0.05, 0, 1)
      const hasDirectPort = finiteOf(offer.direct_port_count, 0) >= 1
      const portBonus = opts.preferDirectPort && hasDirectPort ? 0.12 : 0
      const country = upperCountryOf(offer.geolocation)
      const geoBonus =
        opts.preferredCountries.length > 0 && opts.preferredCountries.includes(country) ? 0.1 : 0
      const reliabilityScore = clamp(relNorm * 0.85 + portBonus + geoBonus, 0, 1)

      // 正常盘费已含在 dph_total，且退出一律销毁不留盘；仅对异常高盘费陷阱机施加风险扣分与标签。
      const isStorageTrap =
        estimate.storageCostPerGbMonth > VAST_HARD_GATES.storageTrapThresholdPerGbMonth
      const storagePenalty = isStorageTrap
        ? clamp(
            (estimate.storageCostPerGbMonth - VAST_HARD_GATES.storageTrapThresholdPerGbMonth) * 15,
            2,
            8,
          )
        : 0

      const totalScore = clamp(
        (w.cost * costScore +
          w.coldStart * coldStartScore +
          w.compute * computeScore +
          w.reliability * reliabilityScore) *
          100 -
          storagePenalty,
        0,
        100,
      )

      const highDownloadFee =
        estimate.downloadCost >= 0.08 &&
        estimate.effectiveSessionCost > 0 &&
        estimate.downloadCost / estimate.effectiveSessionCost >= 0.25

      // 标签同时带稳定的 code 与中文展示文案：前端按 code 决定警示配色，
      // 不再拿中文串做相等比较（否则切到英文界面就丢掉橙色）。
      const tags = []
      if (estimate.inetDownCostPerGb === 0) tags.push({ code: 'free-traffic', label: '免流量费' })
      if (estimate.inetDownMbps >= 2000) tags.push({ code: 'fast-download', label: '超高速下载' })
      if (estimate.avoidsCpuOffload) tags.push({ code: 'offload-free', label: '48G可关Offload' })
      if (highDownloadFee) tags.push({ code: 'high-traffic-fee', label: '高流量费' })
      if (isStorageTrap) {
        tags.push({ code: 'storage-trap', label: '停机盘费偏高' })
      }
      if (!hasDirectPort) tags.push({ code: 'tunnel-only', label: '仅隧道连通' })

      const inetUpMbps = finiteOf(offer.inet_up, null)
      const cudaMaxGood = finiteOf(offer.cuda_max_good, null)
      const cpuCores = finiteOf(offer.cpu_cores_effective ?? offer.cpu_cores, null)

      return {
        offerId: offer.id,
        hostId: offer.host_id ?? null,
        machineId: offer.machine_id ?? null,
        gpuName: offer.gpu_name,
        vramGb: Number((finiteOf(offer.gpu_ram, 0) / 1024).toFixed(1)),
        ramGb: Number((finiteOf(offer.cpu_ram, 0) / 1024).toFixed(1)),
        diskSpaceGb: Math.round(finiteOf(offer.disk_space, 0)),
        diskBwMbPerSec: Math.round(finiteOf(offer.disk_bw, 0)),
        inetUpMbps: inetUpMbps !== null && inetUpMbps > 0 ? Math.round(inetUpMbps) : null,
        cudaMaxGood: cudaMaxGood !== null && cudaMaxGood > 0 ? Number(cudaMaxGood.toFixed(1)) : null,
        driverVersion: typeof offer.driver_version === 'string' && offer.driver_version.trim()
          ? offer.driver_version.trim()
          : null,
        cpuCores: cpuCores !== null && cpuCores > 0 ? Number(cpuCores.toFixed(1)) : null,
        cpuName: typeof offer.cpu_name === 'string' && offer.cpu_name.trim() ? offer.cpu_name.trim() : null,
        verified: offer.verified === true || String(offer.verification || '').toLowerCase() === 'verified',
        reliability: Number(rel.toFixed(4)),
        geolocation: offer.geolocation ?? 'Unknown',
        directPortCount: finiteOf(offer.direct_port_count, 0),
        dlperf: Number(dlperf.toFixed(1)),
        score: Number(totalScore.toFixed(1)),
        breakdown: {
          cost: Number((costScore * 100).toFixed(1)),
          coldStart: Number((coldStartScore * 100).toFixed(1)),
          compute: Number((computeScore * 100).toFixed(1)),
          reliability: Number((reliabilityScore * 100).toFixed(1)),
        },
        tags,
        estimate,
      }
    })
    .sort(
      (a, b) =>
        b.score - a.score || a.estimate.effectiveSessionCost - b.estimate.effectiveSessionCost,
    )
}

function deduplicateByHost(ranked, topK) {
  const picked = []
  const seenHosts = new Set()
  for (const item of ranked) {
    const key = item.hostId != null ? String(item.hostId) : `offer:${item.offerId}`
    if (seenHosts.has(key)) continue
    seenHosts.add(key)
    picked.push(item)
    if (picked.length >= topK) break
  }
  return picked
}

function buildEmptyPoolHint(gatePassed, opts, tiers) {
  if (gatePassed.length === 0) {
    return {
      reason: 'no_qualified_hosts',
      message: '当前市场没有满足最低硬件/驱动/流量费安全护栏的主机，请稍后重试或切换模型。',
      suggestedMaxHourlyBudget: null,
      wouldMatchCount: 0,
    }
  }
  const relaxedTier = tiers[tiers.length - 1]
  const budgetless = gatePassed
    .filter(
      ({ offer }) =>
        finiteOf(offer.inet_down, 0) >= relaxedTier.minDownMbps &&
        finiteOf(offer.inet_down_cost, 0) <= relaxedTier.maxDownCostPerGb,
    )
    .sort((a, b) => finiteOf(a.offer.dph_total, 99) - finiteOf(b.offer.dph_total, 99))

  if (budgetless.length === 0) {
    return {
      reason: 'network_too_strict',
      message: '当前可用机器带宽偏低或下载流量费偏高，请稍后重试。',
      suggestedMaxHourlyBudget: null,
      wouldMatchCount: 0,
    }
  }

  const targetIdx = Math.min(2, budgetless.length - 1)
  const suggested = Number(
    (Math.ceil(finiteOf(budgetless[targetIdx].offer.dph_total, 0) * 20) / 20).toFixed(2),
  )
  const wouldMatchCount = budgetless.filter(
    ({ offer }) => finiteOf(offer.dph_total, 99) <= suggested,
  ).length

  return {
    reason: 'budget_too_low',
    message: `当前 $${opts.maxHourlyBudget.toFixed(2)}/h 上限无可用主机，放宽到 $${suggested.toFixed(2)}/h 可命中 ${wouldMatchCount} 台`,
    suggestedMaxHourlyBudget: suggested,
    wouldMatchCount,
  }
}

/** 识别 RTX 5090 (32GB) / L40S / A6000 Ada (48GB) 高阶视频卡，单价 <= 4090 基线 1.5x 时标为「高性价比推荐」。 */
export function isHighValueVideoGpu(offer, baseline4090Dph) {
  const gpuName = String(offer?.gpu_name ?? offer?.gpuName ?? '').toLowerCase()
  const isPremium =
    gpuName.includes('5090') ||
    gpuName.includes('l40s') ||
    (gpuName.includes('a6000') && gpuName.includes('ada')) ||
    gpuName.includes('rtx 6000 ada')
  if (!isPremium) return false
  const dph = finiteOf(offer?.dph_total ?? offer?.dphTotal ?? offer?.estimate?.dphTotal)
  const base = finiteOf(baseline4090Dph)
  if (dph === null || base === null || base <= 0) return false
  return dph <= base * 1.5
}

/** 计算当前池中 RTX 4090 的中位小时单价，用于高阶卡 1.5x 性价比判定。 */
function baseline4090PriceOf(entries) {
  const prices = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    const offer = entry?.offer || entry
    const name = String(offer?.gpu_name ?? offer?.gpuName ?? '').toLowerCase()
    if (!name.includes('4090')) continue
    const dph = finiteOf(offer?.dph_total ?? offer?.dphTotal ?? offer?.estimate?.dphTotal)
    if (dph !== null && dph > 0) prices.push(dph)
  }
  if (prices.length === 0) return null
  prices.sort((a, b) => a - b)
  return prices[Math.floor(prices.length / 2)]
}

function resolvePreferredMachine({
  preferredMachineId,
  rawList,
  gatePassed,
  ranked,
  candidates,
  baseline4090Dph,
  workload,
  opts,
}) {
  if (!preferredMachineId) return null
  const matchId = String(preferredMachineId)

  const inTopK = candidates.find((c) => c.machineId != null && String(c.machineId) === matchId)
  if (inTopK) {
    return {
      machineId: matchId,
      status: 'available',
      inTopK: true,
      withinBudget: true,
      reason: null,
      candidate: inTopK,
    }
  }

  const inRanked = ranked.find((c) => c.machineId != null && String(c.machineId) === matchId)
  if (inRanked) {
    const valueRecommended = isHighValueVideoGpu(inRanked, baseline4090Dph)
    const candidate = valueRecommended
      ? { ...inRanked, valueRecommended: true, valueBadge: '高性价比推荐' }
      : inRanked
    return {
      machineId: matchId,
      status: 'available',
      inTopK: false,
      withinBudget: true,
      reason: null,
      candidate,
    }
  }

  const gateHits = gatePassed.filter(
    ({ offer }) => offer.machine_id != null && String(offer.machine_id) === matchId,
  )
  if (gateHits.length > 0) {
    const best = rankPool(gateHits, workload, opts)[0]
    const withinBudget =
      finiteOf(best.estimate?.dphTotal, Number.POSITIVE_INFINITY) <= opts.maxHourlyBudget
    const valueRecommended = isHighValueVideoGpu(best, baseline4090Dph)
    const candidate = valueRecommended
      ? { ...best, valueRecommended: true, valueBadge: '高性价比推荐' }
      : best
    return {
      machineId: matchId,
      status: withinBudget ? 'available' : 'over_budget',
      inTopK: false,
      withinBudget,
      reason: withinBudget ? null : 'over_budget',
      candidate,
    }
  }

  const rawMatch = rawList.find(
    (offer) => offer?.machine_id != null && String(offer.machine_id) === matchId,
  )
  if (rawMatch) {
    const reason = checkHardGates(rawMatch, workload, opts) || 'incompatible'
    return {
      machineId: matchId,
      status: 'incompatible',
      inTopK: false,
      withinBudget: false,
      reason,
      candidate: null,
    }
  }

  return {
    machineId: matchId,
    status: 'unavailable',
    inTopK: false,
    withinBudget: false,
    reason: 'not_available',
    candidate: null,
  }
}

/**
 * 核心入口：从 Vast offers 列表中筛选、分阶放宽、评分并输出 Top-K 候选队列。
 *
 * @param {Array<object>} offers Vast /api/v0/bundles/ 返回的 offers 数组
 * @param {{ workload?: object, options?: object }} [input]
 */
export function selectVastHosts(
  offers,
  { workload = VAST_WORKLOAD_PROFILES['2d-light'], options = {} } = {},
) {
  const opts = normalizeSelectorOptions(options)
  const pref = VAST_PREFERENCE_PRESETS[opts.preference]
  const rawList = Array.isArray(offers) ? offers : []

  const rejectionCounts = {}
  const gatePassed = []
  for (const offer of rawList) {
    const reason = checkHardGates(offer, workload, opts)
    if (reason) {
      rejectionCounts[reason] = (rejectionCounts[reason] ?? 0) + 1
      continue
    }
    gatePassed.push({
      offer,
      estimate: estimateOfferSession(offer, workload, opts),
    })
  }

  const tiers = [
    {
      tier: 0,
      label: '理想池',
      minDownMbps: pref.tier0MinDownMbps,
      maxDownCostPerGb: pref.tier0MaxDownCostPerGb,
      relaxedReason: null,
    },
    {
      tier: 1,
      label: '小幅放宽带宽与流量费',
      minDownMbps: Math.max(300, Math.round(pref.tier0MinDownMbps * 0.65)),
      maxDownCostPerGb: 0.005,
      relaxedReason: '理想池无命中，已自动放宽下载带宽与流量费上限（≤$0.005/GB）',
    },
    {
      tier: 2,
      label: '兜底池（严守预算与流量熔断）',
      minDownMbps: 300,
      maxDownCostPerGb: 0.008,
      relaxedReason: '已启用兜底池（带宽 ≥300Mbps、流量费 ≤$0.008/GB），仍在你的小时预算内',
    },
  ]

  let matchedTier = null
  let matchedEntries = []
  for (const t of tiers) {
    const hits = gatePassed.filter(({ offer }) => {
      const dph = finiteOf(offer.dph_total, Number.POSITIVE_INFINITY)
      const down = finiteOf(offer.inet_down, 0)
      const downCost = finiteOf(offer.inet_down_cost, 0)
      return dph <= opts.maxHourlyBudget && down >= t.minDownMbps && downCost <= t.maxDownCostPerGb
    })
    if (hits.length > 0) {
      matchedTier = t
      matchedEntries = hits
      break
    }
  }

  if (!matchedTier) {
    const baseline4090Dph = baseline4090PriceOf(gatePassed)
    const preferredMachine = resolvePreferredMachine({
      preferredMachineId: opts.preferredMachineId,
      rawList,
      gatePassed,
      ranked: [],
      candidates: [],
      baseline4090Dph,
      workload,
      opts,
    })
    return {
      ok: false,
      tier: null,
      tierLabel: null,
      relaxedReason: null,
      totalScanned: rawList.length,
      gatePassedCount: gatePassed.length,
      matchedCount: 0,
      rejectionCounts,
      candidates: [],
      recommended: null,
      preferredMachine,
      hint: buildEmptyPoolHint(gatePassed, opts, tiers),
      workload,
      options: {
        preference: opts.preference,
        sessionMode: opts.sessionMode,
        maxHourlyBudget: Number.isFinite(opts.maxHourlyBudget) ? opts.maxHourlyBudget : null,
        minReliability: opts.minReliability,
        allow48GbUpgrade: opts.allow48GbUpgrade,
      },
    }
  }

  const ranked = rankPool(matchedEntries, workload, opts)
  const baseline4090Dph = baseline4090PriceOf(gatePassed)
  const candidates = deduplicateByHost(ranked, opts.topK).map((candidate) => {
    const valueRecommended = isHighValueVideoGpu(candidate, baseline4090Dph)
    return valueRecommended
      ? { ...candidate, valueRecommended: true, valueBadge: '高性价比推荐' }
      : candidate
  })
  const preferredMachine = resolvePreferredMachine({
    preferredMachineId: opts.preferredMachineId,
    rawList,
    gatePassed,
    ranked,
    candidates,
    baseline4090Dph,
    workload,
    opts,
  })

  return {
    ok: true,
    tier: matchedTier.tier,
    tierLabel: matchedTier.label,
    relaxedReason: matchedTier.relaxedReason,
    totalScanned: rawList.length,
    gatePassedCount: gatePassed.length,
    matchedCount: matchedEntries.length,
    rejectionCounts,
    candidates,
    recommended: candidates[0] ?? null,
    preferredMachine,
    hint: null,
    workload,
    options: {
      preference: opts.preference,
      sessionMode: opts.sessionMode,
      maxHourlyBudget: Number.isFinite(opts.maxHourlyBudget) ? opts.maxHourlyBudget : null,
      minReliability: opts.minReliability,
      allow48GbUpgrade: opts.allow48GbUpgrade,
    },
  }
}

/**
 * 只读拉取 Vast 实时库存并执行选机预览（供 POST /api/vast/preview 与探针共用）。
 * 绝不创建实例，也不在返回值或错误信息中泄露 API Key。
 */
export async function previewVastHosts({
  apiKey = '',
  presetId = '',
  variantId = '',
  workloadId = '',
  quantTier = '',
  options = {},
  ctx = null,
  endpoint = VAST_BUNDLES_ENDPOINT,
  gpuNames = VAST_HARD_GATES.defaultGpuCandidates,
  limit = 200,
  signal = undefined,
} = {}) {
  const workload = resolveWorkloadProfile({ presetId, variantId, workloadId, quantTier })
  // NVFP4 只在 sm_120+ 存在，默认卡池全是 sm_80~sm_90，必须换成 Blackwell 池，否则永远空池。
  const effectiveGpuNames =
    workload.quantTier === 'nvfp4' ? [...VAST_BLACKWELL_GPU_CANDIDATES] : gpuNames
  const opts = normalizeSelectorOptions(options)
  const query = buildVastBundleQuery({
    workload,
    options: opts,
    gpuNames: Array.isArray(effectiveGpuNames) && effectiveGpuNames.length > 0 ? [...effectiveGpuNames] : null,
    limit,
  })
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  }
  const cleanKey = typeof apiKey === 'string' ? apiKey.trim() : ''
  if (cleanKey) headers.Authorization = `Bearer ${cleanKey}`

  let response
  try {
    response = await httpText(ctx, endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(query),
      timeoutMs: VAST.requestTimeoutMs,
      signal,
    })
  } catch (error) {
    return {
      ok: false,
      error: {
        code: 'remote_error',
        message: `Vast 库存查询失败：${logText(error?.message || '网络异常')}`,
      },
      workload,
    }
  }

  if (response.status === 401 || response.status === 403) {
    return {
      ok: false,
      error: {
        code: 'auth_required',
        message: 'Vast API Key 无效或无权查询，请检查凭据',
      },
      workload,
    }
  }
  if (response.status < 200 || response.status >= 300) {
    return {
      ok: false,
      error: {
        code: 'remote_error',
        message: `Vast 库存接口返回 HTTP ${response.status}`,
      },
      workload,
    }
  }

  let payload
  try {
    payload = JSON.parse(response.text)
  } catch {
    return {
      ok: false,
      error: {
        code: 'remote_error',
        message: 'Vast 库存接口返回了非 JSON 内容',
      },
      workload,
    }
  }

  const offers = Array.isArray(payload?.offers) ? payload.offers : []
  const selection = selectVastHosts(offers, { workload, options: opts })
  return {
    ...selection,
    checkedAt: new Date().toISOString(),
    error: null,
  }
}

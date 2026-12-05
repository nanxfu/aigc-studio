#!/usr/bin/env node
/**
 * Vast.ai 主机选择器实时盘面验证探针（只读，不创建实例、不产生任何费用）。
 *
 * 复用 server/providers/vast-host-selector.js 的生产选机内核：
 *  - 支持按 4 种典型 Workload 画像（2d-light / 2d-heavy / 3d-trellis2 / video-ltx25）
 *    或直接按仓库模型预设（--preset flux2-klein-9b）查询；
 *  - 对比省钱(budget) / 均衡(balanced) / 速度(fast) 三档偏好的实际选机结果；
 *  - 兼容无 Key 公开只读查询，有 VAST_API_KEY（环境变量或仓库根 .env）时自动携带。
 *
 * 用法：
 *   node tools/probes/vast_selector_probe.mjs
 *   node tools/probes/vast_selector_probe.mjs --workload 2d-heavy --budget 0.55 --session standard
 *   node tools/probes/vast_selector_probe.mjs --preset flux2-klein-9b --budget 0.55
 *   node tools/probes/vast_selector_probe.mjs --all --json bench-results/vast-selector/summary.json
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  VAST_BUNDLES_ENDPOINT,
  VAST_HARD_GATES,
  VAST_PREFERENCE_PRESETS,
  VAST_SESSION_MODES,
  VAST_WORKLOAD_PROFILES,
  buildVastBundleQuery,
  resolveWorkloadProfile,
  selectVastHosts,
} from '../../server/providers/vast-host-selector.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const USER_AGENT =
  'Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)'

function optionalApiKey() {
  const fromEnv = String(process.env.VAST_API_KEY || '').trim()
  if (fromEnv) return fromEnv
  try {
    const text = readFileSync(resolve(ROOT, '.env'), 'utf8')
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(/^\s*VAST_API_KEY\s*=\s*(.*)\s*$/)
      if (!match) continue
      const value = match[1].replace(/^['"]|['"]$/g, '').trim()
      if (value) return value
    }
  } catch {
    // 无 .env 时走公开只读查询
  }
  return ''
}

function parseArgs(argv) {
  const args = {
    workload: '2d-heavy',
    preset: '',
    variant: '',
    budget: 0.55,
    sessionMode: 'standard',
    all: false,
    jsonPath: '',
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--workload' && argv[i + 1]) {
      args.workload = argv[++i]
    } else if (token === '--preset' && argv[i + 1]) {
      args.preset = argv[++i]
    } else if (token === '--variant' && argv[i + 1]) {
      args.variant = argv[++i]
    } else if (token === '--budget' && argv[i + 1]) {
      args.budget = Number(argv[++i])
    } else if (token === '--session' && argv[i + 1]) {
      args.sessionMode = argv[++i]
    } else if (token === '--all') {
      args.all = true
    } else if (token === '--json' && argv[i + 1]) {
      args.jsonPath = argv[++i]
    } else if (token === '--help' || token === '-h') {
      console.log(
        '用法: node tools/probes/vast_selector_probe.mjs [--workload 2d-light|2d-heavy|3d-trellis2|video-ltx25] [--preset <id>] [--variant <id>] [--budget 0.55] [--session quick|standard|heavy] [--all] [--json <path>]',
      )
      process.exit(0)
    }
  }
  return args
}

async function fetchOffers(workload, apiKey) {
  const query = buildVastBundleQuery({
    workload,
    gpuNames: [...VAST_HARD_GATES.defaultGpuCandidates],
    limit: 200,
  })
  const headers = {
    'User-Agent': USER_AGENT,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`

  const response = await fetch(VAST_BUNDLES_ENDPOINT, {
    method: 'POST',
    headers,
    body: JSON.stringify(query),
    signal: AbortSignal.timeout(25000),
  })
  const text = await response.text()
  if (!response.ok) {
    throw new Error(`Vast 查询失败: HTTP ${response.status} ${text.slice(0, 200)}`)
  }
  const payload = JSON.parse(text)
  return Array.isArray(payload?.offers) ? payload.offers : []
}

function formatCandidate(c) {
  const e = c.estimate
  const tags = c.tags.length > 0 ? ` [${c.tags.join(', ')}]` : ''
  return (
    `  #${c.offerId} ${c.gpuName} (${c.vramGb}G) | 分数:${c.score} | ` +
    `单次总账:$${e.effectiveSessionCost.toFixed(3)} (时价:$${e.dphTotal.toFixed(3)}, 流量:$${e.downloadCost.toFixed(3)}) | ` +
    `冷启:~${e.coldStartSec}s (${e.inetDownMbps}M) | 停机保盘盈亏:${e.stopBreakevenHours ?? '-'}h | ` +
    `RAM:${c.ramGb}G | rel:${c.reliability} | ${c.geolocation}${tags}`
  )
}

async function runForWorkload(workload, { budget, sessionMode }, apiKey) {
  const offers = await fetchOffers(workload, apiKey)
  console.log(
    `\n=== ${workload.label} (${workload.id}) | 盘:${workload.diskGb}G 下载:${(workload.imageGb + workload.modelDownloadGb).toFixed(1)}G | 预算<=$${budget}/h | 模式:${VAST_SESSION_MODES[sessionMode]?.label ?? sessionMode} (原始拉取 ${offers.length} 台) ===`,
  )

  const byPreference = {}
  for (const prefId of Object.keys(VAST_PREFERENCE_PRESETS)) {
    const res = selectVastHosts(offers, {
      workload,
      options: {
        preference: prefId,
        maxHourlyBudget: budget,
        sessionMode,
        topK: 3,
      },
    })
    byPreference[prefId] = res
    const prefLabel = VAST_PREFERENCE_PRESETS[prefId].label
    if (!res.ok) {
      console.log(`[${prefLabel}] 无命中 -> ${res.hint?.message}`)
      continue
    }
    const tierNote = res.relaxedReason ? ` (${res.relaxedReason})` : ` (Tier ${res.tier})`
    console.log(`[${prefLabel}] 命中 ${res.matchedCount} 台${tierNote}`)
    for (const c of res.candidates) {
      console.log(formatCandidate(c))
    }
  }
  return { workloadId: workload.id, rawCount: offers.length, byPreference }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const apiKey = optionalApiKey()
  const workloads = args.preset
    ? [resolveWorkloadProfile({ presetId: args.preset, variantId: args.variant })]
    : args.all
      ? Object.values(VAST_WORKLOAD_PROFILES)
      : [resolveWorkloadProfile({ workloadId: args.workload })]

  const results = []
  for (const wl of workloads) {
    results.push(await runForWorkload(wl, args, apiKey))
  }

  if (args.jsonPath) {
    const target = resolve(ROOT, args.jsonPath)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(
      target,
      `${JSON.stringify({ checkedAt: new Date().toISOString(), args, results }, null, 2)}\n`,
      'utf8',
    )
    console.error(`\n[vast-selector-probe] 已保存结果到 ${target}`)
  }
}

main().catch((err) => {
  console.error(err?.message ?? err)
  process.exitCode = 1
})

#!/usr/bin/env node
/**
 * 统一算法与数据结构微基准（Phase 0，对应 docs/plans/ALGORITHMIC_100X_PERFORMANCE_PLAN.md）。
 *
 * 用法：
 *   node tools/bench-algo.mjs --out .tmp/bench-algo-baseline.json
 *   node tools/bench-algo.mjs --only A
 *   node tools/bench-algo.mjs --compare .tmp/bench-algo-baseline.json --out .tmp/bench-algo-after.json
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'

import { serializeWithinBudget } from '../server/chat-store.js'
import { WorkspaceDb } from '../server/db/workspace-db.ts'
import { QueueStore } from '../server/jobs/store.js'
import { encodeClip, parseClipBpe } from '../shared/clip-tokens.js'
import { lintPrompt } from '../shared/prompt-linter.js'
import { createTagIndex } from '../shared/tag-lexicon.js'
import { applyDepthFx } from '../web/logic/depthFx.js'
import { buildLineage } from '../web/logic/lineage.js'
import { applyPhysicalRelight } from '../web/logic/relight.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  const out = { only: null, outPath: null, comparePath: null }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--only' && argv[i + 1]) {
      out.only = new Set(argv[++i].toUpperCase().split(',').map((s) => s.trim()).filter(Boolean))
    } else if (arg === '--out' && argv[i + 1]) {
      out.outPath = resolve(ROOT, argv[++i])
    } else if (arg === '--compare' && argv[i + 1]) {
      out.comparePath = resolve(ROOT, argv[++i])
    }
  }
  return out
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)))
  return sorted[idx]
}

function measure(name, fn, { warmup = 5, iterations = 100 } = {}) {
  for (let i = 0; i < warmup; i += 1) fn(i)
  const samples = new Array(iterations)
  let total = 0
  for (let i = 0; i < iterations; i += 1) {
    const t0 = performance.now()
    fn(i)
    const dt = performance.now() - t0
    samples[i] = dt
    total += dt
  }
  samples.sort((a, b) => a - b)
  return {
    name,
    iterations,
    p50Ms: Number(percentile(samples, 0.5).toFixed(4)),
    p95Ms: Number(percentile(samples, 0.95).toFixed(4)),
    meanMs: Number((total / iterations).toFixed(4)),
  }
}

function synthImageAndDepth(width, height) {
  const data = new Uint8ClampedArray(width * height * 4)
  const depth = new Float32Array(width * height)
  for (let y = 0; y < height; y += 1) {
    const ny = y / (height - 1)
    for (let x = 0; x < width; x += 1) {
      const nx = x / (width - 1)
      const i = y * width + x
      const o = i * 4
      data[o] = Math.round((0.5 + 0.5 * Math.sin(nx * 19 + ny * 7)) * 255)
      data[o + 1] = Math.round((0.5 + 0.5 * Math.cos(nx * 11 - ny * 13)) * 255)
      data[o + 2] = Math.round((0.5 + 0.5 * Math.sin((nx + ny) * 17)) * 255)
      data[o + 3] = 255
      const dx = nx - 0.5
      const dy = ny - 0.5
      const radial = Math.sqrt(dx * dx + dy * dy)
      depth[i] = Math.max(0, Math.min(1, 0.15 + radial * 1.15 + 0.08 * Math.sin(nx * 9)))
    }
  }
  return {
    image: { width, height, data },
    depth: { width, height, data: depth },
  }
}

function runTrackA(results) {
  const rows = JSON.parse(readFileSync(join(ROOT, 'shared/data/tag-lexicon.v1.json'), 'utf8'))
  const pinyin = JSON.parse(readFileSync(join(ROOT, 'shared/data/pinyin.json'), 'utf8'))
  const tBuild0 = performance.now()
  const index = createTagIndex({ rows, pinyin })
  const buildMs = Number((performance.now() - tBuild0).toFixed(2))
  console.log(`[Track A] createTagIndex(${rows.length} rows): ${buildMs} ms`)

  const zhQueries = ['水手', '少女']
  results.push(measure('A.lexicon.zh_infix', (i) => index.search(zhQueries[i % zhQueries.length], { limit: 12 }), { warmup: 10, iterations: 500 }))

  const enQueries = ['light', 'lightbulb']
  results.push(measure('A.lexicon.en_prefix_infix', (i) => index.search(enQueries[i % enQueries.length], { limit: 12 }), { warmup: 10, iterations: 500 }))

  const pyQueries = ['hs', 'heisi']
  results.push(measure('A.lexicon.pinyin', (i) => index.search(pyQueries[i % pyQueries.length], { limit: 12 }), { warmup: 10, iterations: 500 }))

  const prompt30 = [
    'mastepiece', 'best_qualty', '1girl', 'solo', 'long_har', 'blue_eys',
    'sailor_unform', 'school_unform', 'loking_at_viewer', 'smlinig',
    'white_shirt', 'pleated_skirt', 'neckerchief', 'ribbon', 'twintails',
    'blush', 'outdoors', 'cherry_blossoms', 'sky', 'clouds',
    'sunlight', 'depth_of_field', 'cinematic_lighting', 'upper_body', 'cowboy_shot',
    'wind', 'floating_hair', 'petals', 'absurdres', 'highres',
  ].join(', ')
  results.push(measure('A.linter.30tags_8typos', () => lintPrompt({ text: prompt30, style: 'danbooru', lexicon: index }), { warmup: 5, iterations: 200 }))

  const clipRaw = JSON.parse(readFileSync(join(ROOT, 'shared/data/clip-bpe.json'), 'utf8'))
  const bpeData = parseClipBpe(clipRaw)
  const baseWords = [
    'masterpiece', 'best', 'quality', 'ultra', 'detailed', 'cinematic', 'lighting',
    'cyberpunk', 'metropolis', 'neon', 'reflections', 'rainy', 'streets', 'holographic',
    'billboards', 'volumetric', 'atmosphere', 'intricate', 'architecture', 'portrait',
    'dramatic', 'shadows', 'iridescent', 'fabrics', 'photorealistic',
  ]
  const longPrompt = Array.from({ length: 200 }, (_, i) => baseWords[i % baseWords.length]).join(' ')
  results.push(measure('A.clip.encode_200words', () => encodeClip(bpeData, longPrompt), { warmup: 10, iterations: 500 }))
}

function runTrackB(results) {
  const { image, depth } = synthImageAndDepth(1024, 1024)
  results.push(measure('B.depthFx.dof_1024', () => applyDepthFx(image, depth, { mode: 'dof', blur: 9, aperture: 0.2, focusX: 0.5, focusY: 0.5 }), { warmup: 1, iterations: 3 }))
  results.push(measure('B.depthFx.parallax_1024', () => applyDepthFx(image, depth, { mode: 'parallax', amplitude: 18, shiftX: 0.6, shiftY: -0.4 }), { warmup: 1, iterations: 3 }))
  results.push(measure('B.depthFx.fog_1024', () => applyDepthFx(image, depth, { mode: 'fog', density: 0.65, startDepth: 0.15 }), { warmup: 1, iterations: 3 }))
  results.push(measure('B.relight.physical_1024', () => applyPhysicalRelight(image, depth, { intensity: 1.35, shadow: 0.85, rim: 0.7 }), { warmup: 1, iterations: 3 }))
}

function runTrackC(results) {
  const dir = mkdtempSync(join(tmpdir(), 'aigc-bench-db-'))
  try {
    const db = new WorkspaceDb({ workspaceDir: dir })
    const prompts = [
      'masterpiece, 1girl, cyberpunk neon city, rain, volumetric lighting',
      '赛博朋克 霓虹街头 少女 电影光影 雨夜倒影',
      'fantasy castle on floating island, clouds, sunrise, oil painting',
      '古风水墨 山水画 仙侠 云海 飞鹤',
      'photorealistic portrait, studio rim light, 85mm lens, shallow dof',
    ]
    db.transaction(() => {
      for (let i = 0; i < 20000; i += 1) {
        const suffix = i % 200 === 0 ? ' special_needle_target 赛博霓虹精选' : ''
        db.upsertWork({
          path: `out/work_${String(i).padStart(5, '0')}.png`,
          file: `work_${String(i).padStart(5, '0')}.png`,
          prompt: `${prompts[i % prompts.length]} #${i}${suffix}`,
          presetId: i % 3 === 0 ? 'sdxl' : 'flux',
          width: 1024,
          height: 1024,
          createdAt: new Date(1700000000000 + i * 1000).toISOString(),
        })
      }
      for (let t = 0; t < 500; t += 1) {
        for (let d = 0; d < 15; d += 1) {
          const parent = `tree/t${t}_d${d}.png`
          const child = `tree/t${t}_d${d + 1}.png`
          db.addLineageEdge(parent, child, 'iterate')
        }
      }
      for (let c = 0; c < 100; c += 1) {
        const paths = Array.from({ length: 100 }, (_, k) => `out/work_${String((c * 100 + k) % 20000).padStart(5, '0')}.png`)
        db.upsertCollection({
          id: `col_${c}`,
          name: `Collection ${c}`,
          paths,
        })
      }
    })

    results.push(measure('C.db.listWorks_search_en', () => db.listWorks({ search: 'special_needle', limit: 60 }), { warmup: 5, iterations: 50 }))
    results.push(measure('C.db.listWorks_search_zh', () => db.listWorks({ search: '赛博霓虹', limit: 60 }), { warmup: 5, iterations: 50 }))
    results.push(measure('C.db.getLineageTree_d15', (i) => db.getLineageTree(`tree/t${i % 500}_d15.png`), { warmup: 5, iterations: 100 }))
    results.push(measure('C.db.listCollections_100x100', () => db.listCollections(), { warmup: 5, iterations: 50 }))

    db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function runTrackD(results) {
  const items = []
  const trees = 250
  const depth = 20
  let ts = 1700000000000
  for (let t = 0; t < trees; t += 1) {
    let parent = ''
    for (let d = 0; d < depth; d += 1) {
      const path = `out/t${t}_d${d}.png`
      items.push({
        id: `it_${t}_${d}`,
        createdAt: new Date(ts).toISOString(),
        sourceImage: parent || undefined,
        prompt: `tree ${t} depth ${d}`,
        images: [{ path, file: `t${t}_d${d}.png`, width: 1024, height: 1024 }],
      })
      parent = path
      ts += 1000
    }
  }
  results.push(measure('D.lineage.build_5000nodes_d20', () => buildLineage({ items, pendingJobs: [] }), { warmup: 5, iterations: 50 }))
}

function runTrackE(results) {
  const payload = '这是一段用于测试预算裁剪的对话内容，包含中文与 ASCII 字符。'.repeat(60)
  const messages = Array.from({ length: 200 }, (_, i) => ({
    id: `m_${i}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `[${i}] ${payload}`,
    createdAt: 1700000000000 + i * 1000,
  }))
  results.push(measure('E.chat.serializeWithinBudget_200', () => serializeWithinBudget(messages), { warmup: 3, iterations: 30 }))

  const dir = mkdtempSync(join(tmpdir(), 'aigc-bench-store-'))
  try {
    const store = new QueueStore(dir)
    const snapshot = {
      pending: 100,
      paused: false,
      affinityBatching: true,
      jobs: Array.from({ length: 500 }, (_, i) => ({
        id: `j_${i.toString(16).padStart(6, '0')}`,
        status: i < 400 ? 'done' : 'queued',
        stage: i < 400 ? 'done' : 'queued',
        tool: 'txt2img',
        mediaType: 'image',
        presetId: 'sdxl',
        params: { prompt: `job ${i} masterpiece 1girl`, steps: 28, cfg: 6.5, width: 1024, height: 1024 },
        createdAt: 1700000000000 + i * 1000,
        output: i < 400 ? { images: [{ path: `out/j_${i}.png` }] } : undefined,
        requestSnapshot: { prompt: `job ${i}`, seed: 1000 + i },
      })),
    }
    results.push(measure('E.store.flush_500jobs', () => store.flush(snapshot), { warmup: 2, iterations: 20 }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const args = parseArgs(process.argv.slice(2))
const shouldRun = (track) => !args.only || args.only.has(track)
const results = []

if (shouldRun('A')) runTrackA(results)
if (shouldRun('B')) runTrackB(results)
if (shouldRun('C')) runTrackC(results)
if (shouldRun('D')) runTrackD(results)
if (shouldRun('E')) runTrackE(results)

const report = {
  timestamp: new Date().toISOString(),
  node: process.version,
  platform: process.platform,
  results,
}

if (args.outPath) {
  mkdirSync(dirname(args.outPath), { recursive: true })
  writeFileSync(args.outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
}

let baselineMap = null
if (args.comparePath) {
  const base = JSON.parse(readFileSync(args.comparePath, 'utf8'))
  baselineMap = new Map(base.results.map((r) => [r.name, r]))
}

console.log('\n| Benchmark | P50 (ms) | P95 (ms) |' + (baselineMap ? ' Base P50 | Speedup (P50) |' : ''))
console.log('|---|---:|---:|' + (baselineMap ? '---:|---:|' : ''))
for (const r of results) {
  if (baselineMap?.has(r.name)) {
    const b = baselineMap.get(r.name)
    const speedup = r.p50Ms > 0 ? (b.p50Ms / r.p50Ms).toFixed(1) : '∞'
    console.log(`| ${r.name} | ${r.p50Ms.toFixed(3)} | ${r.p95Ms.toFixed(3)} | ${b.p50Ms.toFixed(3)} | **${speedup}×** |`)
  } else {
    console.log(`| ${r.name} | ${r.p50Ms.toFixed(3)} | ${r.p95Ms.toFixed(3)} |`)
  }
}

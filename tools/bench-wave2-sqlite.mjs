#!/usr/bin/env node
/**
 * Wave 2 可复现性能基准：散落 `outputs/*\/meta.json` 全盘扫描 vs `node:sqlite` WAL 索引。
 *
 * 在同一临时磁盘目录下生成 500 / 2,000 / 5,000 份真实 `outputs/<job>/meta.json` + `library.json`，
 * 同机实测：
 *  1. 旧方案：全盘扫描 `outputs/*\/meta.json` + 内存排序分页 / 预设筛选 / 关键词检索；
 *  2. 一次性单事务无损迁移耗时（`migrateLegacyWorkspace`）；
 *  3. 新方案：`node:sqlite` WAL 首页分页（60 条）、收藏筛选、预设筛选、关键词检索、版本树查询的 P50 / P95 延迟。
 *
 * 运行方式：
 *   node tools/bench-wave2-sqlite.mjs
 */

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { migrateLegacyWorkspace } from '../server/db/migrate-legacy.ts'
import { WorkspaceDb } from '../server/db/workspace-db.ts'

const SCALES = [500, 2000, 5000]
const PRESETS = ['sdxl-lightning', 'flux-schnell', 'qwen-image', 'sdxl-turbo', 'chroma1-hd']
const PROMPTS = [
  'cyberpunk rainy alley neon reflection cinematic',
  'minimalist oak desk lamp studio photography',
  'ancient mountain temple fog ink painting',
  'isometric cozy coffee shop pixel art',
  'portrait of silver knight volumetric lighting',
]

function percentile(values, p) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Math.round(sorted[idx] * 1000) / 1000
}

function measureRuns(runs, fn) {
  const times = []
  for (let i = 0; i < runs; i += 1) {
    const t0 = performance.now()
    fn()
    times.push(performance.now() - t0)
  }
  return {
    p50: percentile(times, 50),
    p95: percentile(times, 95),
    min: percentile(times, 0),
  }
}

function seedLegacyWorkspace(wsDir, count) {
  const metaDir = join(wsDir, '.aigc-studio')
  const outputsDir = join(wsDir, 'outputs')
  mkdirSync(metaDir, { recursive: true })
  mkdirSync(outputsDir, { recursive: true })

  const favorites = []
  const baseTs = Date.parse('2026-11-01T00:00:00.000Z')
  for (let i = 0; i < count; i += 1) {
    const jobId = `job_${String(i).padStart(5, '0')}`
    const dir = join(outputsDir, jobId)
    mkdirSync(dir, { recursive: true })
    const presetId = PRESETS[i % PRESETS.length]
    const prompt = `${PROMPTS[i % PROMPTS.length]} variant ${i}`
    const createdAt = new Date(baseTs + i * 60_000).toISOString()
    const path = `outputs/${jobId}/01.png`
    if (i % 10 === 0) favorites.push(path)
    const parentPath = i > 0 && i % 4 === 0 ? `outputs/job_${String(i - 1).padStart(5, '0')}/01.png` : undefined
    writeFileSync(
      join(dir, 'meta.json'),
      JSON.stringify({
        jobId,
        presetId,
        provider: i % 2 === 0 ? 'local-gpu' : 'colab',
        prompt,
        parentPath,
        finishedAt: createdAt,
        params: { prompt, presetId, width: 1024, height: 1024, steps: 8, cfg: 2.0, seed: 1000 + i },
        images: [{ file: '01.png', path, width: 1024, height: 1024, seed: 1000 + i }],
      }),
    )
  }
  writeFileSync(
    join(metaDir, 'library.json'),
    JSON.stringify({
      favorites,
      deleted: [],
      collections: [{ id: 'c1', name: 'Bench Collection', paths: favorites.slice(0, 50) }],
    }),
  )
}

function legacyScanPage(wsDir, { presetId = '', search = '', limit = 60 } = {}) {
  const outputsDir = join(wsDir, 'outputs')
  const dirs = readdirSync(outputsDir)
  const items = []
  for (const dir of dirs) {
    const raw = readFileSync(join(outputsDir, dir, 'meta.json'), 'utf8')
    const meta = JSON.parse(raw)
    if (presetId && meta.presetId !== presetId) continue
    if (search && !String(meta.prompt || '').includes(search)) continue
    items.push(meta)
  }
  items.sort((a, b) => String(b.finishedAt || '').localeCompare(String(a.finishedAt || '')))
  return items.slice(0, limit)
}

const tempRoot = await mkdtemp(join(tmpdir(), 'aigc-bench-wave2-'))
const results = []

try {
  for (const count of SCALES) {
    const wsDir = join(tempRoot, `ws-${count}`)
    seedLegacyWorkspace(wsDir, count)

    const scanRuns = count >= 5000 ? 3 : 5
    const legacyPage = measureRuns(scanRuns, () => legacyScanPage(wsDir, { limit: 60 }))
    const legacyPreset = measureRuns(scanRuns, () => legacyScanPage(wsDir, { presetId: 'flux-schnell', limit: 60 }))

    const db = new WorkspaceDb({ workspaceDir: wsDir })
    try {
      const migration = migrateLegacyWorkspace(db)
      const sqlPage = measureRuns(50, () => db.listWorks({ limit: 60, offset: 0 }))
      const sqlFav = measureRuns(50, () => db.listWorks({ favoriteOnly: true, limit: 60 }))
      const sqlPreset = measureRuns(50, () => db.listWorks({ presetId: 'flux-schnell', limit: 60 }))
      const sqlSearch = measureRuns(50, () => db.listWorks({ search: 'oak desk', limit: 60 }))
      const sqlTree = measureRuns(50, () => db.getLineageTree(`outputs/job_${String(count - 4).padStart(5, '0')}/01.png`))

      results.push({
        works: count,
        legacyPageP50Ms: legacyPage.p50,
        legacyPageP95Ms: legacyPage.p95,
        legacyPresetP50Ms: legacyPreset.p50,
        migrationMs: migration.durationMs,
        sqlPageP50Ms: sqlPage.p50,
        sqlPageP95Ms: sqlPage.p95,
        sqlFavP50Ms: sqlFav.p50,
        sqlPresetP50Ms: sqlPreset.p50,
        sqlSearchP50Ms: sqlSearch.p50,
        sqlTreeP50Ms: sqlTree.p50,
        speedupPageX: Math.round((legacyPage.p50 / Math.max(0.001, sqlPage.p50)) * 10) / 10,
      })
    } finally {
      db.close()
    }
  }
} finally {
  await rm(tempRoot, { recursive: true, force: true }).catch(() => {})
}

console.log(JSON.stringify({ nodeVersion: process.version, platform: process.platform, results }, null, 2))

#!/usr/bin/env node
/**
 * 将 bench-results/9dim/ 下的实测 PNG 打包为：
 *   1. web/public/model-samples/<presetId>/<dimId>.webp（512×512 轻量化按需预览图）
 *   2. web/studio/modelSamples.generated.js（前端预览面板数据清单）
 *   3. web/studio/posters/<presetId>.webp（112×112 <4KB 真机实测卡片海报）
 *
 * 用法：
 *   node tools/build-model-samples.mjs
 *   node tools/build-model-samples.mjs --no-posters
 *   node tools/build-model-samples.mjs --models moss-image,krea-2
 *   node tools/build-model-samples.mjs --models moss-image,krea-2 --site
 */

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { BENCH_DIMS, POSTER_DIM_BY_MODEL } from './bench-9dim-prompts.mjs'

const REPO_ROOT = process.cwd()
const BENCH_DIR = resolve(REPO_ROOT, 'bench-results', '9dim')
const SHOWCASE_DIR = resolve(REPO_ROOT, 'bench-results', 'uncensored-showcase')
const PUBLIC_SAMPLES_DIR = resolve(REPO_ROOT, 'web', 'public', 'model-samples')
const POSTERS_DIR = resolve(REPO_ROOT, 'web', 'studio', 'posters')
const GENERATED_JS = resolve(REPO_ROOT, 'web', 'studio', 'modelSamples.generated.js')
const skipPosters = process.argv.includes('--no-posters')
const syncSite = process.argv.includes('--site')
const selectedIndex = process.argv.indexOf('--models')
const selectedModels = selectedIndex >= 0 ? new Set(String(process.argv[selectedIndex + 1] || '').split(',').filter(Boolean)) : null
if (selectedModels && (!selectedModels.size || [...selectedModels].some(id => !Object.hasOwn(POSTER_DIM_BY_MODEL, id)))) {
  throw new Error('--models 需要已登记的模型 ID，多个以逗号分隔')
}

/** 无审查模型优先从 uncensored-showcase 挑选最具代表性的 NSFW 能力海报（SFW 版已暂存 _sfw_backup/）。 */
const SHOWCASE_POSTER_BY_MODEL = Object.freeze({
  'biglust-v16': 'm03-male-rain-neon-leather',
  'lustify-endgame-dmd2': 's01-boudoir-silk',
  'chroma1-hd': 's08-dark-fantasy-siren',
  'wai-nsfw-illustrious': 's05-lace-chiaroscuro',
})

const MALE_POSTER_BY_MODEL = Object.freeze({
  'biglust-v16': 'm03-male-rain-neon-leather',
  'lustify-endgame-dmd2': 'm02-male-bedroom-morning',
  'chroma1-hd': 'm03-male-rain-neon-leather',
  'wai-nsfw-illustrious': 'm04-male-anime-bara-hero',
})

const FEMALE_POSTER_BY_MODEL = Object.freeze({
  'biglust-v16': 's01-boudoir-silk',
  'lustify-endgame-dmd2': 's01-boudoir-silk',
  'chroma1-hd': 's08-dark-fantasy-siren',
  'wai-nsfw-illustrious': 's05-lace-chiaroscuro',
})

const ALL_MODEL_IDS = Object.keys(POSTER_DIM_BY_MODEL)

function convertImagesWithPython(jobs) {
  if (jobs.length === 0) return
  const py = `
import json, sys
from pathlib import Path
from PIL import Image

jobs = json.loads(sys.stdin.read())
for job in jobs:
    src = Path(job["src"])
    dst = Path(job["dst"])
    dst.parent.mkdir(parents=True, exist_ok=True)
    size = int(job["size"])
    quality = int(job["quality"])
    max_bytes = int(job.get("maxBytes", 0))
    with Image.open(src) as im:
        im = im.convert("RGB")
        w, h = im.size
        edge = min(w, h)
        left = (w - edge) // 2
        top = (h - edge) // 2
        im = im.crop((left, top, left + edge, top + edge))
        im = im.resize((size, size), Image.Resampling.LANCZOS)
        q = quality
        while True:
            im.save(dst, "WEBP", quality=q, method=6)
            if max_bytes <= 0 or dst.stat().st_size <= max_bytes or q <= 45:
                break
            q -= 5
`
  execFileSync('python', ['-c', py], {
    input: JSON.stringify(jobs),
    stdio: ['pipe', 'inherit', 'inherit'],
  })
}

async function main() {
  const convertJobs = []
  // 原图不随仓库发布；定向更新必须保留其他模型已有的样片索引。
  const samplesByModel = selectedModels
    ? { ...(await import('../web/studio/modelSamples.generated.js')).MODEL_SAMPLES }
    : {}
  const updatedPosters = []
  const siteCopies = []

  for (const modelId of ALL_MODEL_IDS) {
    if (selectedModels && !selectedModels.has(modelId)) continue
    const modelDir = join(BENCH_DIR, modelId)
    if (selectedModels) {
      for (const dim of BENCH_DIMS) {
        for (const extension of ['png', 'json']) {
          const input = join(modelDir, `${dim.id}.${extension}`)
          if (!existsSync(input)) throw new Error(`缺少所选模型的九维原始结果：${input}`)
        }
      }
      samplesByModel[modelId] = {}
    }
    if (!existsSync(modelDir)) continue

    for (const dim of BENCH_DIMS) {
      const pngPath = join(modelDir, `${dim.id}.png`)
      const jsonPath = join(modelDir, `${dim.id}.json`)
      if (!existsSync(pngPath) || !existsSync(jsonPath)) continue

      const meta = JSON.parse(await readFile(jsonPath, 'utf8'))
      const webpPath = join(PUBLIC_SAMPLES_DIR, modelId, `${dim.id}.webp`)
      convertJobs.push({ src: pngPath, dst: webpPath, size: 512, quality: 78 })
      if (syncSite) siteCopies.push({ source: webpPath,
        dest: join(REPO_ROOT, 'site/public/assets/bench', modelId, `${dim.id}.webp`) })

      if (!samplesByModel[modelId]) samplesByModel[modelId] = {}
      samplesByModel[modelId][dim.id] = {
        url: `/model-samples/${modelId}/${dim.id}.webp`,
        seconds: typeof meta.seconds === 'number' ? Number(meta.seconds.toFixed(1)) : null,
        width: meta.width ?? 1024,
        height: meta.height ?? 1024,
        provider: meta.provider ?? null,
        device: meta.device ?? null,
      }

      if (!skipPosters && POSTER_DIM_BY_MODEL[modelId] === dim.id) {
        const showcaseScene = SHOWCASE_POSTER_BY_MODEL[modelId]
        const showcaseSrc = showcaseScene ? join(SHOWCASE_DIR, modelId, `${showcaseScene}.png`) : null
        const useShowcase = Boolean(showcaseSrc && existsSync(showcaseSrc))
        const posterPath = join(POSTERS_DIR, `${modelId}.webp`)
        convertJobs.push({ src: useShowcase ? showcaseSrc : pngPath, dst: posterPath, size: 112, quality: 70, maxBytes: 3900 })
        updatedPosters.push({ modelId, dimId: useShowcase ? `showcase/${showcaseScene}` : dim.id, posterPath })
        if (useShowcase) {
          // 同步暂存 SFW 海报到 _sfw_backup/，并分别导出整套男性/女性 NSFW 备选海报
          convertJobs.push({ src: pngPath, dst: join(POSTERS_DIR, '_sfw_backup', `${modelId}.webp`), size: 112, quality: 70, maxBytes: 3900 })
          const maleScene = MALE_POSTER_BY_MODEL[modelId]
          const maleSrc = maleScene ? join(SHOWCASE_DIR, modelId, `${maleScene}.png`) : null
          if (maleSrc && existsSync(maleSrc)) {
            convertJobs.push({ src: maleSrc, dst: join(POSTERS_DIR, '_male_posters', `${modelId}.webp`), size: 112, quality: 70, maxBytes: 3900 })
          }
          const femaleScene = FEMALE_POSTER_BY_MODEL[modelId]
          const femaleSrc = femaleScene ? join(SHOWCASE_DIR, modelId, `${femaleScene}.png`) : null
          if (femaleSrc && existsSync(femaleSrc)) {
            convertJobs.push({ src: femaleSrc, dst: join(POSTERS_DIR, '_female_posters', `${modelId}.webp`), size: 112, quality: 70, maxBytes: 3900 })
          }
        }
      }
    }
  }

  await mkdir(PUBLIC_SAMPLES_DIR, { recursive: true })
  convertImagesWithPython(convertJobs)
  for (const { source, dest } of siteCopies) {
    await mkdir(resolve(dest, '..'), { recursive: true })
    await copyFile(source, dest)
  }

  const dimsPayload = BENCH_DIMS.map((d) => ({
    id: d.id,
    index: d.index,
    shortZh: d.shortZh,
    shortEn: d.shortEn,
    titleZh: d.titleZh,
    titleEn: d.titleEn,
    focusZh: d.focusZh,
    focusEn: d.focusEn,
    featured: d.featured,
    seed: d.seed,
  }))

  const content = [
    '/**',
    ' * 自动生成文件，请勿手改：由 tools/build-model-samples.mjs 根据 bench-results/9dim/ 生成。',
    ' */',
    '',
    `export const SAMPLE_DIMS = ${JSON.stringify(dimsPayload, null, 2)}`,
    '',
    `export const MODEL_SAMPLES = ${JSON.stringify(samplesByModel, null, 2)}`,
    '',
  ].join('\n')

  await writeFile(GENERATED_JS, content, 'utf8')

  const totalModels = Object.keys(samplesByModel).length
  const totalSamples = Object.values(samplesByModel).reduce((n, m) => n + Object.keys(m).length, 0)
  console.log(`已生成 ${GENERATED_JS}：覆盖 ${totalModels} 款模型，共 ${totalSamples} 张实测样本。`)

  if (updatedPosters.length > 0) {
    let totalBytes = 0
    for (const p of updatedPosters) {
      const info = await stat(p.posterPath)
      totalBytes += info.size
      console.log(`  海报 ${p.modelId}.webp ← ${p.dimId}（${info.size} B）`)
    }
    console.log(`已更新 ${updatedPosters.length} 张 112×112 模型海报（合计 ${totalBytes} B）。`)
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})

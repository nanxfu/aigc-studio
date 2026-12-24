#!/usr/bin/env node
/**
 * 构建期随包内置模型准备脚本（不入 Git，仅打包前下载并严格校验 SHA-256）。
 *
 * 产物目录默认 `.tmp/builtin-models/`，由 `electron-builder.yml` 作为
 * `extraResources -> builtin-models/` 打入安装包：
 *  - `preview/`  ：taesdxl / taef1 / taef2（~30 MB）
 *  - `onnx/`     ：da3-small-int8 / realesrgan-x2plus-fp16 / mobileclip-s0-fp16 / rmbg-1.4-q8（~137 MB）
 *  - `semantic/multilingual-e5-small/`：model_quantized.onnx / tokenizer.json / tag-vectors.v1.bin（~118 MB + 向量）
 *
 * 用法：
 *   node tools/prepare-builtin-models.mjs --manifest-only   # 仅打印内置清单与预估体积（离线安全）
 *   node tools/prepare-builtin-models.mjs --dry-run         # 等同 manifest-only
 *   node tools/prepare-builtin-models.mjs                   # 拉取并校验全部内置资产
 *   node tools/prepare-builtin-models.mjs --skip-vectors    # 跳过离线向量编码（若已手动预置则保留）
 *   node tools/prepare-builtin-models.mjs --verify-only     # 仅校验本地 .tmp/builtin-models 完整性
 *   node tools/prepare-builtin-models.mjs --mirror          # 优先走 hf-mirror.com
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { LOCAL_MODELS } from '../shared/local-models.js'
import { LOCAL_GPU_PREVIEW_TAE_ASSETS } from '../shared/models.local-gpu.generated.js'
import {
  BUILTIN_ONNX_MODEL_IDS,
  BUILTIN_PREVIEW_TAE_FILES,
  BUILTIN_SEMANTIC_PROFILE,
} from '../server/builtin-models.js'
import { prepareAsset, validAsset } from '../server/local-gpu/assets.js'
import { httpStream } from '../server/net-stream.js'
import { SEMANTIC_PROFILES } from '../server/prompt-engine/semantic.js'

const execFileAsync = promisify(execFile)
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_OUT = join(ROOT, '.tmp', 'builtin-models')

function parseArgs(argv) {
  const args = {
    outDir: DEFAULT_OUT,
    dryRun: false,
    verifyOnly: false,
    skipVectors: false,
    mirror: process.env.HF_ENDPOINT?.includes('hf-mirror') || false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--dry-run' || a === '--manifest-only') args.dryRun = true
    else if (a === '--verify-only') args.verifyOnly = true
    else if (a === '--skip-vectors') args.skipVectors = true
    else if (a === '--mirror') args.mirror = true
    else if (a === '--out-dir' && argv[i + 1]) args.outDir = resolve(argv[++i])
  }
  return args
}

/** 汇集随包内置清单（单源来自 shared 与 server 注册表）。 */
export function buildBuiltinManifest() {
  const preview = []
  const seenPreview = new Set()
  for (const asset of Object.values(LOCAL_GPU_PREVIEW_TAE_ASSETS)) {
    if (!asset || seenPreview.has(asset.file)) continue
    if (!BUILTIN_PREVIEW_TAE_FILES.includes(asset.file)) continue
    seenPreview.add(asset.file)
    preview.push({
      id: asset.id,
      file: asset.file,
      relPath: `preview/${asset.file}`,
      url: asset.url,
      bytes: asset.bytes,
      sha256: asset.sha256,
    })
  }

  const onnx = BUILTIN_ONNX_MODEL_IDS.map((id) => {
    const spec = LOCAL_MODELS.find((item) => item.id === id)
    if (!spec) throw new Error(`未找到内置 ONNX 模型定义：${id}`)
    return {
      id: spec.id,
      file: spec.file,
      relPath: `onnx/${spec.file}`,
      url: spec.url,
      bytes: spec.bytes,
      sha256: spec.sha256,
    }
  })

  const profile = SEMANTIC_PROFILES[BUILTIN_SEMANTIC_PROFILE]
  if (!profile) throw new Error(`未找到内置语义档位定义：${BUILTIN_SEMANTIC_PROFILE}`)
  const semantic = {
    profile: profile.id,
    repo: profile.repo,
    sizeMb: profile.sizeMb,
    files: [
      {
        relPath: `semantic/${profile.id}/model_quantized.onnx`,
        upstreamPath: profile.files.model,
      },
      {
        relPath: `semantic/${profile.id}/tokenizer.json`,
        upstreamPath: profile.files.tokenizer,
      },
    ],
  }

  const knownBytes = [...preview, ...onnx].reduce((sum, item) => sum + (Number(item.bytes) || 0), 0)
    + (Number(profile.sizeMb) || 0) * 1024 * 1024

  return { preview, onnx, semantic, knownBytes }
}

async function downloadSimple(url, destPath, { modelSource }) {
  await mkdir(dirname(destPath), { recursive: true })
  const base = modelSource === 'hf-mirror'
    ? url.replace('https://huggingface.co', 'https://hf-mirror.com')
    : url
  const fallbacks = base === url ? ['https://hf-mirror.com' + new URL(url).pathname] : [url]
  await httpStream(null, base, {
    destPath,
    resume: true,
    fallbackUrls: fallbacks,
    timeoutMs: 30 * 60 * 1000,
  })
}

async function ensureSemanticVectors(outDir, profileId) {
  const targetDir = join(outDir, 'semantic', profileId)
  const targetBin = join(targetDir, 'tag-vectors.v1.bin')
  const targetMeta = join(targetDir, 'tag-vectors.meta.json')
  if (existsSync(targetBin) && existsSync(targetMeta)) {
    const info = await stat(targetBin)
    if (info.size > 0) {
      console.log(`  [ok] semantic vectors ready (${(info.size / 1024 / 1024).toFixed(1)} MB)`)
      return
    }
  }
  const cacheRoot = join(ROOT, '.tmp', 'builtin-semantic-cache')
  const cacheProfileDir = join(cacheRoot, 'prompt-engine', 'l2a', profileId)
  await mkdir(cacheProfileDir, { recursive: true })
  await copyFile(join(targetDir, 'model_quantized.onnx'), join(cacheProfileDir, 'model_quantized.onnx'))
  await copyFile(join(targetDir, 'tokenizer.json'), join(cacheProfileDir, 'tokenizer.json'))
  console.log(`  [build] encoding tag-vectors.v1.bin for ${profileId}…`)
  await execFileAsync(
    process.execPath,
    [join(ROOT, 'tools', 'build-tag-vectors.mjs'), '--profile', profileId, '--data-dir', cacheRoot],
    { cwd: ROOT, maxBuffer: 16 * 1024 * 1024 },
  )
  await copyFile(join(cacheProfileDir, 'tag-vectors.v1.bin'), targetBin)
  if (existsSync(join(cacheProfileDir, 'tag-vectors.meta.json'))) {
    await copyFile(join(cacheProfileDir, 'tag-vectors.meta.json'), targetMeta)
  }
  console.log(`  [ok] built ${targetBin}`)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const manifest = buildBuiltinManifest()
  const modelSource = args.mirror ? 'hf-mirror' : 'huggingface'

  if (args.dryRun) {
    console.log(JSON.stringify({
      outDir: args.outDir,
      approxTotalMb: Math.round(manifest.knownBytes / (1024 * 1024)),
      preview: manifest.preview.map((x) => x.relPath),
      onnx: manifest.onnx.map((x) => x.relPath),
      semantic: manifest.semantic.files.map((x) => x.relPath),
    }, null, 2))
    return
  }

  await mkdir(args.outDir, { recursive: true })

  for (const item of [...manifest.preview, ...manifest.onnx]) {
    const destPath = join(args.outDir, ...item.relPath.split('/'))
    if (args.verifyOnly) {
      const ok = await validAsset(destPath, item)
      if (!ok) throw new Error(`内置资产缺失或校验失败：${item.relPath}`)
      console.log(`  [ok] ${item.relPath}`)
      continue
    }
    await mkdir(dirname(destPath), { recursive: true })
    await prepareAsset(item, destPath, { modelSource })
    console.log(`  [ok] ${item.relPath} (${(item.bytes / 1024 / 1024).toFixed(1)} MB)`)
  }

  for (const file of manifest.semantic.files) {
    const destPath = join(args.outDir, ...file.relPath.split('/'))
    if (args.verifyOnly) {
      if (!existsSync(destPath)) throw new Error(`内置语义资产缺失：${file.relPath}`)
      console.log(`  [ok] ${file.relPath}`)
      continue
    }
    if (!existsSync(destPath)) {
      const url = `https://huggingface.co/${manifest.semantic.repo}/resolve/main/${file.upstreamPath}`
      await downloadSimple(url, destPath, { modelSource })
    }
    console.log(`  [ok] ${file.relPath}`)
  }

  if (!args.verifyOnly && !args.skipVectors) {
    await ensureSemanticVectors(args.outDir, manifest.semantic.profile)
  }
  console.log(`Builtin models ready: ${args.outDir}`)
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error?.message ?? error)
    process.exit(1)
  })
}

import { createHash } from 'node:crypto'
import { createReadStream, readFileSync, statSync } from 'node:fs'
import { copyFile, mkdir, open, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

import { STYLE_LORAS, normalizeLoraSpec } from '../../shared/game-styles.js'
import { applyLoraCard, familiesCompatible, mergeLoraCard, readLoraHeader } from '../../shared/lora-card.js'
import { httpStream } from '../net-stream.js'
import { enrichLoraCardWithLlm, lookupLoraByHash } from './lora-reader.js'

/**
 * 为本机 `sd-server --lora-model-dir` 生成扁平、安全的相对文件名，避免不同仓同名权重互相覆盖。
 */
export function localLoraFilename(lora) {
  if (lora?.source === 'local') return `${lora.assetId}.safetensors`
  const repo = String(lora?.repo || '').trim().replace(/[^A-Za-z0-9._-]+/g, '_')
  const weight = basename(String(lora?.weight || '').trim())
  return `${repo}__${weight}`
}

/** 构造 Hugging Face 权重直链。 */
export function localLoraUrl(lora) {
  const repo = String(lora?.repo || '').trim()
  const weight = String(lora?.weight || '').trim().replace(/^\/+/, '')
  return `https://huggingface.co/${repo}/resolve/main/${weight}`
}

async function fileSize(path) {
  const info = await stat(path).catch(() => null)
  return info?.isFile() ? info.size : 0
}

async function fileSha256(path, signal) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk)
  return hash.digest('hex')
}

function builtinChecksumOf(lora) {
  const builtin = STYLE_LORAS.find(
    (item) => item && item.id !== 'none' && item.repo === lora.repo && item.weight === lora.weight,
  )
  if (!builtin || !Number.isFinite(Number(builtin.bytes)) || !builtin.sha256) return null
  return { bytes: Number(builtin.bytes), sha256: String(builtin.sha256).toLowerCase() }
}

/** 同一目标文件的并发准备工作共享一次，避免两个请求同时下载 / 覆盖 `.part`。 */
const inflight = new Map()

/**
 * 确保本机 `--lora-model-dir` 内存在指定 LoRA `.safetensors` 文件。
 * 已就绪直接复用（内置 LoRA 核验字节与 SHA-256），缺失时流式下载并原子落盘。
 *
 * @param {object} rawLora `{ repo, weight, scale?, id? }`
 * @param {{ loraDir: string, download?: Function, signal?: AbortSignal, log?: object }} options
 * @returns {Promise<{ path: string, absolutePath: string, downloaded: boolean }>}
 */
export async function ensureLocalLora(rawLora, options = {}) {
  const { loraDir = '' } = options
  const dir = typeof loraDir === 'string' ? loraDir.trim() : ''
  if (!dir) throw new Error('本机 GPU 尚未配置 LoRA 目录')
  const norm = normalizeLoraSpec(rawLora)
  if (!norm.ok || !norm.value) {
    throw new Error(norm.ok ? 'LoRA 配置为空' : norm.message)
  }
  const lora = norm.value
  const relativePath = localLoraFilename(lora)
  const dest = join(dir, relativePath)
  const existing = inflight.get(dest)
  if (existing) return existing
  const task = (async () => {
    try {
      return await prepareLocalLora(lora, { ...options, loraDir: dir, relativePath, dest })
    } finally {
      if (inflight.get(dest) === task) inflight.delete(dest)
    }
  })()
  inflight.set(dest, task)
  return task
}

async function prepareLocalLora(lora, {
  loraDir,
  relativePath,
  dest,
  download = httpStream,
  signal,
  log,
  hfToken = '',
  store = null,
}) {
  const dir = loraDir
  if (lora.source === 'local') {
    const imported = store?.resolve(lora.assetId)
    if (!imported) throw new Error('本地 LoRA 资产不存在，请重新导入')
    if (await fileSize(dest) === imported.bytes && await fileSha256(dest, signal) === lora.assetId) return { path: relativePath, absolutePath: dest, downloaded: false }
    await mkdir(dir, { recursive: true })
    const part = `${dest}.part`
    await copyFile(imported.path, part)
    if (await fileSha256(part, signal) !== lora.assetId) { await rm(part, { force: true }); throw new Error('本地 LoRA 文件校验失败，请重新导入') }
    await rename(part, dest)
    return { path: relativePath, absolutePath: dest, downloaded: true }
  }
  const checksum = builtinChecksumOf(lora)

  const existingBytes = await fileSize(dest)
  if (existingBytes > 0) {
    if (!checksum) return { path: relativePath, absolutePath: dest, downloaded: false }
    if (existingBytes === checksum.bytes && (await fileSha256(dest, signal)) === checksum.sha256) {
      return { path: relativePath, absolutePath: dest, downloaded: false }
    }
  }

  await mkdir(dir, { recursive: true })
  const partPath = `${dest}.part`
  // 无校验和的远端 LoRA 无法证明旧 `.part` 的来源；复用后即使长度正确也可能被投毒。
  if (!checksum) await rm(partPath, { force: true })
  const url = localLoraUrl(lora)
  log?.info?.(`local_gpu_lora_download repo=${lora.repo} weight=${lora.weight} dest=${relativePath}`)
  const receipt = await download(null, url, {
    destPath: partPath,
    resume: Boolean(checksum),
    ...(hfToken ? { headers: { Authorization: `Bearer ${hfToken}` } } : {}),
    ...(checksum ? { maxBytes: checksum.bytes } : {}),
    timeoutMs: 30 * 60 * 1000,
    signal,
  })
  if (checksum) {
    if (receipt.bytes !== checksum.bytes) throw new Error('LoRA 下载不完整，请重试')
    if (receipt.sha256 !== checksum.sha256) {
      await rm(partPath, { force: true })
      throw new Error('LoRA 文件 SHA-256 校验失败，已清理损坏文件')
    }
  } else if (!receipt || !(receipt.bytes > 0)) {
    throw new Error('LoRA 下载为空文件')
  }
  const partBytes = await fileSize(partPath)
  if (!(partBytes > 0) || (receipt?.bytes > 0 && partBytes !== receipt.bytes)) {
    await rm(partPath, { force: true })
    throw new Error('LoRA 下载文件大小与回执不一致，已清理')
  }
  signal?.throwIfAborted?.()
  await rename(partPath, dest)
  return { path: relativePath, absolutePath: dest, downloaded: true }
}

/** Imported files belong to the app, so moving the user's original file does not break history. */
export function createLocalLoraStore({
  root,
  modelsDir,
  lookupByHash = lookupLoraByHash,
  enrichWithLlm = enrichLoraCardWithLlm,
}) {
  const dir = () => join(root || modelsDir(), 'local-loras')
  function resolve(id) {
    if (!/^[a-f0-9]{64}$/.test(id || '')) return null
    try {
      const saved = JSON.parse(readFileSync(join(dir(), `${id}.json`), 'utf8'))
      const path = join(dir(), `${id}.safetensors`)
      if (statSync(path).size !== saved.bytes) return null
      return { ...saved, path }
    } catch { return null }
  }
  async function importFile({
    path,
    family,
    basePresetId = '',
    compatibleModes = ['fast', 'quality'],
    allowRemoteLookup = false,
    allowLlm = true,
    ctx = null,
    locale = 'zh',
  }) {
    if (!/\.safetensors$/i.test(path || '') || !['sdxl', 'flux2', 'zimage', 'chroma', 'wan', 'ltx'].includes(family)) throw new Error('请选择 .safetensors LoRA 并指定适用底座')
    const info = await stat(path)
    if (!info.isFile() || info.size < 16 || info.size > 2 * 1024 ** 3) throw new Error('LoRA 文件必须在 16 字节至 2 GB 之间')
    const file = await open(path, 'r')
    let headerText = ''
    try {
      const prefix = Buffer.alloc(8)
      await file.read(prefix, 0, 8, 0)
      const headerBytes = Number(prefix.readBigUInt64LE())
      if (!Number.isSafeInteger(headerBytes) || headerBytes < 2 || headerBytes > 16 * 1024 ** 2 || headerBytes + 8 >= info.size) throw new Error('无效的 safetensors 文件头')
      const header = Buffer.alloc(headerBytes)
      await file.read(header, 0, headerBytes, 8)
      headerText = header.toString('utf8')
      const parsed = JSON.parse(headerText)
      const tensors = Object.entries(parsed).filter(([key]) => key !== '__metadata__')
      if (!tensors.length || !tensors.some(([key]) => /lora|hada|lokr/i.test(key))) throw new Error('文件未包含可识别的 LoRA 张量')
      for (const [, tensor] of tensors) {
        const offsets = tensor?.data_offsets
        if (!Array.isArray(offsets) || offsets.length !== 2 || !offsets.every(Number.isSafeInteger) || offsets[0] < 0 || offsets[1] < offsets[0] || offsets[1] > info.size - headerBytes - 8) throw new Error('LoRA 张量偏移无效')
      }
    } finally { await file.close() }
    // 读卡器第 1 层：头部信息直接生成能力卡（架构 / 维度 / 训练触发词 / 建议权重）。
    // 触发词原词写入，不做近义词改写；用户之后仍可手改。
    const layer1 = readLoraHeader(headerText, { fileName: basename(path), declaredFamily: family })
    if (layer1.ok && layer1.family && !familiesCompatible(layer1.family, family)) {
      throw new Error(`文件头显示这是 ${layer1.family} LoRA，与所选底座 ${family} 不匹配`)
    }
    await mkdir(dir(), { recursive: true })
    const id = await fileSha256(path)
    const dest = join(dir(), `${id}.safetensors`)
    const part = `${dest}.part`
    await copyFile(path, part)
    if (await fileSha256(part) !== id) { await rm(part, { force: true }); throw new Error('导入期间文件发生变化，请重试') }
    await rename(part, dest)

    // 读卡器第 2 层：SHA-256 哈希反查（仅在用户显式允许时外发，严守隐私红线）。
    const layer2 = allowRemoteLookup
      ? await lookupByHash(id, { allowRemoteLookup: true }).catch(() => ({ ok: false, reason: 'network_error' }))
      : null

    // 读卡器第 3 层：AI 语义读卡（有说明原文且已配置 LLM 时启用，未配置静默跳过绝不编造）。
    const layer3 = allowLlm && layer2?.ok && layer2.description
      ? await enrichWithLlm({
          name: layer2.name || basename(path),
          family: layer1.ok ? layer1.family : layer2.family || family,
          triggers: layer2.triggers?.length ? layer2.triggers : layer1.triggers || [],
          description: layer2.description,
          ctx,
          locale,
        }).catch(() => ({ ok: false, reason: 'llm_error' }))
      : null

    const card = mergeLoraCard(layer1.ok ? layer1 : null, layer2?.ok ? layer2 : null, layer3?.ok ? layer3 : null)
    const inspected = applyLoraCard(
      {
        family,
        basePresetId,
        compatibleModes,
        scale: undefined,
        trigger: '',
      },
      card,
    )
    const descriptor = {
      id: 'local',
      source: 'local',
      assetId: id,
      name: (card.ok && card.name) || basename(path),
      family: inspected.family || family,
      basePresetId,
      compatibleModes,
      bytes: info.size,
      card: card.ok
        ? {
            ok: true,
            layers: card.layers,
            baseModel: card.baseModel,
            networkModule: card.networkModule,
            dim: card.dim,
            alpha: card.alpha,
            triggers: card.triggers,
            requiredTriggers: card.requiredTriggers,
            optionalTriggers: card.optionalTriggers,
            weightRange: card.weightRange,
            summary: card.summary,
            conflicts: card.conflicts,
            strongTags: card.strongTags,
            nsfw: card.nsfw,
            previewUrl: card.previewUrl,
            sourceUrl: card.sourceUrl,
            provider: card.provider,
            trainedTags: card.trainedTags,
            tensorCount: card.tensorCount,
          }
        : { ok: false, reason: card.reason || layer1.reason },
      trigger: inspected.trigger || '',
      ...(inspected.weightRange ? { weightRange: inspected.weightRange } : {}),
    }
    await writeFile(join(dir(), `${id}.json`), JSON.stringify(descriptor), 'utf8')
    return descriptor
  }
  return { resolve, importFile }
}

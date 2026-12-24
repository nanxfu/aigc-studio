import { createHash } from 'node:crypto'
import { createReadStream, readdirSync, readFileSync, statSync } from 'node:fs'
import { copyFile, mkdir, open, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

import { normalizeLoraSpec, STYLE_LORAS } from '../../shared/game-styles.js'
import {
  applyLoraCard,
  familiesCompatible,
  isNonLoraAsset,
  mergeLoraCard,
  readLoraHeader,
} from '../../shared/lora-card.js'
import { httpStream } from '../net-stream.js'
import { createLoraCardAiCache, createLoraLookupCache } from './lora-cache.js'
import { civitaiTypeMessage, enrichLoraCardWithLlm, lookupLoraByHash } from './lora-reader.js'

const ALLOWED_DOWNLOAD_HOSTS = Object.freeze([
  'civitai.com',
  'civitai.red',
  'huggingface.co',
  'hf-mirror.com',
  'modelscope.cn',
])

const SHA256_RE = /^[a-f0-9]{64}$/i

export function loraAuthHeaderFor(rawUrl, { hfToken = '', civitaiApiKey = '' } = {}) {
  try {
    const host = new URL(String(rawUrl || '').trim()).hostname.toLowerCase()
    if (
      hfToken &&
      (host === 'huggingface.co' ||
        host.endsWith('.huggingface.co') ||
        host === 'hf-mirror.com' ||
        host.endsWith('.hf-mirror.com'))
    ) {
      return { Authorization: `Bearer ${hfToken}` }
    }
    if (
      civitaiApiKey &&
      (host === 'civitai.com' ||
        host.endsWith('.civitai.com') ||
        host === 'civitai.red' ||
        host.endsWith('.civitai.red'))
    ) {
      return { Authorization: `Bearer ${civitaiApiKey}` }
    }
  } catch {}
  return {}
}

function formatLoraDownloadError(error, { hasCivitaiKey = false, isCivitai = false } = {}) {
  const status = Number(error?.status)
  if (status === 429) {
    const wait = Number(error?.retryAfter)
    const sec = Number.isFinite(wait) && wait > 0 ? Math.ceil(wait) : 30
    return Object.assign(new Error(`Civitai 请求过于频繁，请等待 ${sec} 秒后重试`), {
      status: 429,
      code: 'api_rate_limited',
      retryAfter: sec,
    })
  }
  if (error?.htmlPage === true || (isCivitai && (status === 401 || status === 403))) {
    if (!hasCivitaiKey || status === 401) {
      return Object.assign(
        new Error('该模型需要 Civitai 登录鉴权，请在设置中填入 Civitai API Key 后重试'),
        { status: status || 401, code: 'auth_required' },
      )
    }
    return Object.assign(
      new Error('该模型可能处于 Early Access（需支持者会员）或受访问限制，当前 API Key 无权下载'),
      { status: 403, code: 'auth_required' },
    )
  }
  return error
}

function inferDownloadSource(rawUrl) {
  try {
    const host = new URL(String(rawUrl || '').trim()).hostname.toLowerCase()
    if (
      host === 'civitai.com' ||
      host.endsWith('.civitai.com') ||
      host === 'civitai.red' ||
      host.endsWith('.civitai.red')
    )
      return 'civitai'
    if (
      host === 'huggingface.co' ||
      host.endsWith('.huggingface.co') ||
      host === 'hf-mirror.com' ||
      host.endsWith('.hf-mirror.com')
    )
      return 'huggingface'
    if (host === 'modelscope.cn' || host.endsWith('.modelscope.cn')) return 'modelscope'
  } catch {}
  return 'url'
}

function inferDownloadName(name, url) {
  const clean = String(name || '').trim()
  if (clean) return clean.slice(0, 120)
  try {
    const parsed = new URL(String(url || '').trim())
    const last = decodeURIComponent(parsed.pathname.split('/').filter(Boolean).pop() || '')
    if (last) return last.slice(0, 120)
  } catch {}
  return 'LoRA'
}

function isAbortError(error) {
  if (!error) return false
  if (error.name === 'AbortError' || error.code === 'ABORT_ERR') return true
  return /aborted|cancelled|canceled/i.test(String(error.message || ''))
}

function isAllowedDownloadUrl(raw) {
  try {
    const parsed = new URL(String(raw || '').trim())
    if (parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    return ALLOWED_DOWNLOAD_HOSTS.some(
      (allowed) => host === allowed || host.endsWith(`.${allowed}`),
    )
  } catch {
    return false
  }
}

/**
 * 为本机 `sd-server --lora-model-dir` 生成扁平、安全的相对文件名，避免不同仓同名权重互相覆盖。
 */
export function localLoraFilename(lora) {
  if (lora?.source === 'local') return `${lora.assetId}.safetensors`
  if (lora?.source === 'url' && lora?.downloadUrl) {
    const hash = createHash('sha256')
      .update(String(lora.downloadUrl).trim())
      .digest('hex')
      .slice(0, 16)
    return `url_${hash}.safetensors`
  }
  const repo = String(lora?.repo || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
  const weight = basename(String(lora?.weight || '').trim())
  return `${repo}__${weight}`
}

/** 构造 Hugging Face 权重直链或透传白名单远端直链。 */
export function localLoraUrl(lora) {
  if (lora?.source === 'url' && lora?.downloadUrl) return String(lora.downloadUrl).trim()
  const repo = String(lora?.repo || '').trim()
  const weight = String(lora?.weight || '')
    .trim()
    .replace(/^\/+/, '')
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

async function prepareLocalLora(
  lora,
  {
    loraDir,
    relativePath,
    dest,
    download = httpStream,
    signal,
    log,
    hfToken = '',
    civitaiApiKey = '',
    store = null,
  },
) {
  const dir = loraDir
  if (lora.source === 'local') {
    const imported = store?.resolve(lora.assetId)
    if (!imported) throw new Error('本地 LoRA 资产不存在，请重新导入')
    if (
      (await fileSize(dest)) === imported.bytes &&
      (await fileSha256(dest, signal)) === lora.assetId
    )
      return { path: relativePath, absolutePath: dest, downloaded: false }
    await mkdir(dir, { recursive: true })
    const part = `${dest}.part`
    await copyFile(imported.path, part)
    if ((await fileSha256(part, signal)) !== lora.assetId) {
      await rm(part, { force: true })
      throw new Error('本地 LoRA 文件校验失败，请重新导入')
    }
    await rename(part, dest)
    return { path: relativePath, absolutePath: dest, downloaded: true }
  }
  const builtin = builtinChecksumOf(lora)
  const rawSha = String(lora.sha256 || '').trim().toLowerCase()
  const expectedSha256 = builtin?.sha256 || (SHA256_RE.test(rawSha) ? rawSha : '')

  const existingBytes = await fileSize(dest)
  if (existingBytes > 0) {
    if (!expectedSha256) {
      await assertSafetensorsLora(dest)
      return { path: relativePath, absolutePath: dest, downloaded: false }
    }
    if (
      (!builtin || existingBytes === builtin.bytes) &&
      (await fileSha256(dest, signal)) === expectedSha256
    ) {
      return { path: relativePath, absolutePath: dest, downloaded: false }
    }
  }

  await mkdir(dir, { recursive: true })
  const partPath = `${dest}.part`
  // 无校验和的远端 LoRA 无法证明旧 `.part` 的来源；复用后即使长度正确也可能被投毒。
  if (!expectedSha256) await rm(partPath, { force: true })
  const url = localLoraUrl(lora)
  const isCivitai = inferDownloadSource(url) === 'civitai'
  const target = lora.repo || lora.downloadUrl || lora.name || 'unknown'
  log?.info?.(
    `local_gpu_lora_download source=${lora.source || 'hf'} target=${target} weight=${lora.weight} dest=${relativePath}`,
  )
  // SDXL / Flux LoRA 常见体积 250MB–1.5GB，不能沿用 net-stream 通用 256MB 兜底上限。
  const maxBytes = builtin ? builtin.bytes : 2 * 1024 * 1024 * 1024
  const tracker =
    typeof store?._trackDownload === 'function'
      ? store._trackDownload({
          name: inferDownloadName(lora.name || lora.weight, url),
          source: inferDownloadSource(url),
          cancellable: false,
        })
      : null
  let receipt
  try {
    receipt = await download(null, url, {
      destPath: partPath,
      resume: Boolean(expectedSha256),
      headerResolver: (targetUrl) => loraAuthHeaderFor(targetUrl, { hfToken, civitaiApiKey }),
      concurrency: isCivitai ? 1 : 2,
      rejectHtml: true,
      maxBytes,
      timeoutMs: 30 * 60 * 1000,
      onProgress: (bytes, total) => tracker?.setProgress(bytes, total || builtin?.bytes || 0),
      signal,
    })
  } catch (error) {
    const mapped = formatLoraDownloadError(error, {
      hasCivitaiKey: Boolean(civitaiApiKey),
      isCivitai,
    })
    if (isAbortError(mapped) || signal?.aborted) tracker?.finish()
    else tracker?.fail(mapped?.message || 'LoRA 下载失败')
    throw mapped
  }
  tracker?.finish()
  if (builtin && receipt.bytes !== builtin.bytes) {
    throw new Error('LoRA 下载不完整，请重试')
  }
  if (expectedSha256) {
    const actualSha = receipt?.sha256 ? String(receipt.sha256).toLowerCase() : await fileSha256(partPath, signal)
    if (actualSha !== expectedSha256) {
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
  if (!builtin) await assertSafetensorsLora(partPath)
  signal?.throwIfAborted?.()
  await rename(partPath, dest)
  return { path: relativePath, absolutePath: dest, downloaded: true }
}

async function assertSafetensorsLora(path) {
  const info = await stat(path).catch(() => null)
  if (!info?.isFile() || info.size < 16) throw new Error('下载文件不是有效的 safetensors LoRA')
  const file = await open(path, 'r')
  try {
    const prefix = Buffer.alloc(8)
    await file.read(prefix, 0, 8, 0)
    const headerBytes = Number(prefix.readBigUInt64LE(0))
    if (
      !Number.isSafeInteger(headerBytes) ||
      headerBytes < 2 ||
      headerBytes > 16 * 1024 ** 2 ||
      headerBytes + 8 >= info.size
    ) {
      throw new Error('下载文件不是有效的 safetensors LoRA')
    }
    const header = Buffer.alloc(headerBytes)
    await file.read(header, 0, headerBytes, 8)
    const card = readLoraHeader(header.toString('utf8'))
    if (!card.ok && card.reason !== 'unknown_family') {
      throw new Error(
        card.reason === 'not_lora'
          ? '下载内容是完整底座模型（Checkpoint），不是 LoRA'
          : '下载文件头无法确认为 LoRA 权重',
      )
    }
  } finally {
    await file.close()
  }
}

/** Imported files belong to the app, so moving the user's original file does not break history. */
export function createLocalLoraStore({
  root,
  modelsDir,
  lookupByHash = lookupLoraByHash,
  enrichWithLlm = enrichLoraCardWithLlm,
  onDownloadChange = null,
}) {
  const dir = () => join(root || modelsDir(), 'local-loras')
  const cacheRoot = () => root || modelsDir() || ''
  const lookupCache = createLoraLookupCache({
    file: cacheRoot() ? join(cacheRoot(), 'cache', 'lora-hash-lookups.json') : '',
  })
  const aiCache = createLoraCardAiCache({
    file: cacheRoot() ? join(cacheRoot(), 'cache', 'lora-ai-cards.json') : '',
  })
  const downloads = new Map()
  let downloadSeq = 0

  function downloadSnapshot() {
    const items = []
    for (const entry of downloads.values()) {
      items.push({
        id: entry.id,
        name: entry.name,
        source: entry.source,
        phase: entry.phase,
        downloadedBytes: entry.downloadedBytes,
        totalBytes: entry.totalBytes,
        cancellable: entry.cancellable,
        message: entry.message,
        updatedAt: entry.updatedAt,
      })
    }
    return { downloads: items }
  }

  function emitDownloads() {
    try {
      onDownloadChange?.(downloadSnapshot())
    } catch {}
  }

  function _trackDownload({
    name = 'LoRA',
    source = 'url',
    cancellable = false,
    controller = null,
  } = {}) {
    // 若有历史同名失败条目，先清理再开始新下载，避免界面重复堆积。
    for (const [oldId, existing] of downloads.entries()) {
      if (existing.phase === 'error' && existing.name === name) downloads.delete(oldId)
    }
    const id = `lora-dl-${Date.now()}-${++downloadSeq}`
    const entry = {
      id,
      name: String(name || 'LoRA').slice(0, 120),
      source: String(source || 'url'),
      phase: 'downloading',
      downloadedBytes: 0,
      totalBytes: 0,
      cancellable: Boolean(cancellable && controller),
      controller,
      message: '',
      updatedAt: Date.now(),
    }
    downloads.set(id, entry)
    let lastEmitAt = 0
    emitDownloads()
    return {
      id,
      setProgress(bytes, total = 0) {
        if (!downloads.has(id) || entry.phase !== 'downloading') return
        const nextBytes = Math.max(0, Number(bytes) || 0)
        const nextTotal = Math.max(0, Number(total) || 0)
        if (nextBytes === entry.downloadedBytes && nextTotal === entry.totalBytes) return
        entry.downloadedBytes = nextBytes
        if (nextTotal > 0) entry.totalBytes = nextTotal
        entry.updatedAt = Date.now()
        if (entry.updatedAt - lastEmitAt >= 200) {
          lastEmitAt = entry.updatedAt
          emitDownloads()
        }
      },
      setPhase(phase, message = '') {
        if (!downloads.has(id)) return
        entry.phase = phase
        entry.message = String(message || '')
        entry.updatedAt = Date.now()
        lastEmitAt = entry.updatedAt
        emitDownloads()
      },
      finish() {
        if (!downloads.delete(id)) return
        emitDownloads()
      },
      fail(message = '') {
        if (!downloads.has(id)) return
        entry.phase = 'error'
        entry.cancellable = true
        entry.controller = null
        entry.message = String(message || '下载失败')
        entry.updatedAt = Date.now()
        emitDownloads()
      },
    }
  }

  function cancelDownload(id = '') {
    const targetId = String(id || '').trim()
    const targets = targetId
      ? downloads.has(targetId)
        ? [downloads.get(targetId)]
        : []
      : [...downloads.values()]
    let changed = false
    for (const entry of targets) {
      if (!entry) continue
      if (entry.phase === 'error') {
        downloads.delete(entry.id)
        changed = true
        continue
      }
      if (entry.cancellable && entry.controller) {
        entry.phase = 'cancelling'
        entry.updatedAt = Date.now()
        entry.controller.abort(new Error('已取消下载'))
        changed = true
      }
    }
    if (changed) emitDownloads()
    return downloadSnapshot()
  }
  function resolve(id) {
    if (!/^[a-f0-9]{64}$/.test(id || '')) return null
    try {
      const saved = JSON.parse(readFileSync(join(dir(), `${id}.json`), 'utf8'))
      const path = join(dir(), `${id}.safetensors`)
      if (statSync(path).size !== saved.bytes) return null
      return { ...saved, path }
    } catch {
      return null
    }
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
    hfToken = '',
    civitaiApiKey = '',
  }) {
    if (
      !/\.safetensors$/i.test(path || '') ||
      !['sdxl', 'flux2', 'zimage', 'chroma', 'wan', 'ltx'].includes(family)
    )
      throw new Error('请选择 .safetensors LoRA 并指定适用底座')
    const info = await stat(path)
    if (!info.isFile() || info.size < 16 || info.size > 2 * 1024 ** 3)
      throw new Error('LoRA 文件必须在 16 字节至 2 GB 之间')
    const file = await open(path, 'r')
    let headerText = ''
    try {
      const prefix = Buffer.alloc(8)
      await file.read(prefix, 0, 8, 0)
      const headerBytes = Number(prefix.readBigUInt64LE())
      if (
        !Number.isSafeInteger(headerBytes) ||
        headerBytes < 2 ||
        headerBytes > 16 * 1024 ** 2 ||
        headerBytes + 8 >= info.size
      )
        throw new Error('无效的 safetensors 文件头')
      const header = Buffer.alloc(headerBytes)
      await file.read(header, 0, headerBytes, 8)
      headerText = header.toString('utf8')
      const parsed = JSON.parse(headerText)
      const tensors = Object.entries(parsed).filter(([key]) => key !== '__metadata__')
      if (!tensors.length) throw new Error('safetensors 文件没有权重张量')
      const headerCard = readLoraHeader(parsed, {
        fileName: basename(path),
        declaredFamily: family,
      })
      if (!headerCard.ok && headerCard.reason !== 'unknown_family') {
        if (headerCard.reason === 'not_lora') {
          throw new Error(
            '这个 safetensors 文件不包含 LoRA 张量，看起来是完整底座模型（Checkpoint），不能作为 LoRA 导入',
          )
        }
        throw new Error('文件头无法确认为 LoRA 权重')
      }
      for (const [, tensor] of tensors) {
        const offsets = tensor?.data_offsets
        if (
          !Array.isArray(offsets) ||
          offsets.length !== 2 ||
          !offsets.every(Number.isSafeInteger) ||
          offsets[0] < 0 ||
          offsets[1] < offsets[0] ||
          offsets[1] > info.size - headerBytes - 8
        )
          throw new Error('LoRA 张量偏移无效')
      }
    } finally {
      await file.close()
    }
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
    if ((await fileSha256(part)) !== id) {
      await rm(part, { force: true })
      throw new Error('导入期间文件发生变化，请重试')
    }
    await rename(part, dest)

    // 读卡器第 2 层：SHA-256 哈希反查（仅在用户显式允许时外发，严守隐私红线）。
    // 按文件身份 `(inode, mtime, size)` 命中缓存，离线 / 失败优雅降级回第 1 层不阻塞导入。
    const identity = {
      ino: Number.isFinite(info.ino) && info.ino > 0 ? info.ino : 0,
      mtimeMs: Number.isFinite(info.mtimeMs) ? info.mtimeMs : Number(info.mtime || 0) * 1000,
      size: info.size,
    }
    let layer2 = null
    if (allowRemoteLookup) {
      const cached = lookupCache.getByIdentity(path, identity)
      if (cached) {
        layer2 = { ...cached, cached: true }
      } else {
        layer2 = await lookupByHash(id, {
          allowRemoteLookup: true,
          cache: lookupCache,
          civitaiApiKey,
          hfToken,
        }).catch(() => ({
          ok: false,
          reason: 'network_error',
        }))
        if (layer2?.ok) lookupCache.setIdentity(path, identity, id, layer2)
      }
    }
    if (layer2 && !layer2.ok && ['checkpoint', 'not_lora'].includes(layer2.reason)) {
      await rm(dest, { force: true })
      throw new Error(layer2.message || civitaiTypeMessage(layer2.reason, layer2.modelType))
    }

    // 读卡器第 3 层：AI 语义读卡（已配置 LLM 且前两层缺少触发词 / 中文标签时按需触发一次，
    // 结果按资源哈希落盘缓存，未配置时静默跳过绝不编造）。
    const layer3 =
      allowLlm && layer2?.ok && (layer2.description || (layer2.triggers?.length ?? 0) > 0)
        ? await enrichWithLlm({
            name: layer2.name || basename(path),
            family: layer1.ok ? layer1.family : layer2.family || family,
            triggers: layer2.triggers?.length ? layer2.triggers : layer1.triggers || [],
            zhTags: layer2.zhTags || [],
            description: layer2.description,
            ctx,
            locale,
            cache: aiCache,
            cacheKey: id,
          }).catch(() => ({ ok: false, reason: 'llm_error' }))
        : null

    const card = mergeLoraCard(
      layer1.ok ? layer1 : null,
      layer2?.ok ? layer2 : null,
      layer3?.ok ? layer3 : null,
    )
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
            zhTags: card.zhTags || [],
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

  const cardsFile = () => join(dir(), 'cards.json')

  function readRemoteCards() {
    try {
      const parsed = JSON.parse(readFileSync(cardsFile(), 'utf8'))
      return Array.isArray(parsed)
        ? parsed.filter((item) => item && typeof item === 'object' && item.cardId)
        : []
    } catch {
      return []
    }
  }

  async function writeRemoteCards(cards) {
    await mkdir(dir(), { recursive: true })
    const dest = cardsFile()
    const part = `${dest}.part`
    await writeFile(part, JSON.stringify(cards, null, 2), 'utf8')
    await rename(part, dest)
  }

  function listCards() {
    const localCards = []
    const localAssetIds = new Set()
    const localSourceUrls = new Set()
    try {
      const entries = readdirSync(dir())
      for (const entry of entries) {
        if (!/^[a-f0-9]{64}\.json$/.test(entry)) continue
        const assetId = entry.slice(0, 64)
        const resolved = resolve(assetId)
        if (!resolved) continue
        const { path: _ignoredPath, ...rest } = resolved
        localAssetIds.add(assetId)
        if (rest.card?.sourceUrl) localSourceUrls.add(String(rest.card.sourceUrl))
        if (rest.sourceUrl) localSourceUrls.add(String(rest.sourceUrl))
        localCards.push({
          ...rest,
          cardId: `local:${assetId}`,
          ready: true,
          updatedAt: rest.updatedAt || 0,
        })
      }
    } catch {}

    const remoteCards = readRemoteCards().filter((item) => {
      if (isNonLoraAsset(item)) return false
      if (item.assetId && localAssetIds.has(item.assetId)) return false
      if (item.url && localSourceUrls.has(String(item.url))) return false
      if (item.card?.sourceUrl && localSourceUrls.has(String(item.card.sourceUrl))) return false
      return true
    })

    return [...localCards, ...remoteCards].sort(
      (a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0),
    )
  }

  async function saveCard(raw) {
    if (!raw || typeof raw !== 'object') throw new Error('无效的 LoRA 卡片数据')
    if (
      isNonLoraAsset(raw) ||
      ['checkpoint', 'not_lora', 'unknown_model_type'].includes(raw.card?.reason)
    ) {
      throw new Error(
        civitaiTypeMessage(raw.card?.reason || 'not_lora', raw.modelType || raw.card?.modelType),
      )
    }
    const url = typeof raw.url === 'string' ? raw.url.trim() : ''
    const repo = typeof raw.repo === 'string' ? raw.repo.trim() : ''
    const weight = typeof raw.weight === 'string' ? raw.weight.trim() : ''
    const downloadUrl = typeof raw.downloadUrl === 'string' ? raw.downloadUrl.trim() : ''
    const provider =
      typeof raw.provider === 'string' ? raw.provider.trim() : repo ? 'huggingface' : ''
    const seedKey = url || (repo && weight ? `${repo}/${weight}` : downloadUrl)
    if (!seedKey) throw new Error('LoRA 卡片缺少来源链接或仓库信息')
    const cardId =
      typeof raw.cardId === 'string' && raw.cardId.trim()
        ? raw.cardId.trim()
        : `remote:${createHash('sha256').update(seedKey).digest('hex').slice(0, 16)}`
    const entry = {
      cardId,
      id: 'custom',
      source: repo && weight ? 'hf' : downloadUrl ? 'url' : provider || 'civitai',
      provider: provider || (repo ? 'huggingface' : 'civitai'),
      name: String(raw.name || raw.card?.name || weight || repo || 'Custom LoRA').slice(0, 160),
      url,
      repo,
      weight,
      downloadUrl,
      ...(SHA256_RE.test(String(raw.sha256 || '').trim())
        ? { sha256: String(raw.sha256).trim().toLowerCase() }
        : {}),
      ...(Number.isFinite(Number(raw.bytes)) && Number(raw.bytes) > 0
        ? { bytes: Number(raw.bytes) }
        : {}),
      ...(raw.assetType ? { assetType: String(raw.assetType).slice(0, 32) } : {}),
      ...(raw.modelType ? { modelType: String(raw.modelType).slice(0, 60) } : {}),
      family: String(raw.family || raw.card?.family || '')
        .trim()
        .toLowerCase(),
      trigger: String(raw.trigger || '')
        .trim()
        .slice(0, 120),
      scale: Number.isFinite(Number(raw.scale)) ? Number(raw.scale) : undefined,
      ...(raw.weightRange ? { weightRange: raw.weightRange } : {}),
      ...(raw.card && typeof raw.card === 'object' ? { card: raw.card } : {}),
      ready: Boolean((repo && weight) || isAllowedDownloadUrl(downloadUrl)),
      updatedAt: Date.now(),
    }
    const existing = readRemoteCards().filter(
      (item) => item.cardId !== cardId && (!url || item.url !== url),
    )
    const next = [entry, ...existing].slice(0, 120)
    await writeRemoteCards(next)
    return { card: entry, cards: listCards() }
  }

  async function removeCardsByUrl(url = '') {
    const targetUrl = String(url || '').trim()
    if (!targetUrl) return { removed: 0, cards: listCards() }
    const existing = readRemoteCards()
    const next = existing.filter(
      (item) => item.url !== targetUrl && item.card?.sourceUrl !== targetUrl,
    )
    const removed = existing.length - next.length
    if (removed > 0) await writeRemoteCards(next)
    return { removed, cards: listCards() }
  }

  async function deleteCard(cardId) {
    const id = String(cardId || '').trim()
    if (!id) throw new Error('请指定要删除的 LoRA 卡片')
    if (id.startsWith('local:')) {
      const assetId = id.slice('local:'.length)
      if (/^[a-f0-9]{64}$/.test(assetId)) {
        await rm(join(dir(), `${assetId}.json`), { force: true })
        await rm(join(dir(), `${assetId}.safetensors`), { force: true })
      }
      return { removed: id, cards: listCards() }
    }
    const existing = readRemoteCards()
    const next = existing.filter((item) => item.cardId !== id)
    if (next.length !== existing.length) await writeRemoteCards(next)
    return { removed: id, cards: listCards() }
  }

  async function importFromUrl({
    downloadUrl,
    url = '',
    family = '',
    basePresetId = '',
    name = '',
    card: existingCard = null,
    trigger = '',
    weightRange = null,
    bytes = null,
    sha256 = '',
    modelType = '',
    allowRemoteLookup = false,
    allowLlm = true,
    ctx = null,
    locale = 'zh',
    download = httpStream,
    hfToken = '',
    civitaiApiKey = '',
    signal,
  }) {
    const targetUrl = String(downloadUrl || '').trim()
    if (!isAllowedDownloadUrl(targetUrl)) {
      throw new Error('仅支持从 Civitai、HuggingFace 或 ModelScope 的 HTTPS 链接下载 LoRA')
    }
    const rawSha = String(sha256 || existingCard?.sha256 || '').trim().toLowerCase()
    const expectedSha256 = SHA256_RE.test(rawSha) ? rawSha : ''
    const isCivitai = inferDownloadSource(targetUrl) === 'civitai'
    await mkdir(dir(), { recursive: true })
    const tempFile = expectedSha256
      ? join(dir(), `url_${expectedSha256.slice(0, 16)}.safetensors.part`)
      : join(dir(), `dl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.safetensors`)
    const controller = new AbortController()
    const combinedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    const tracker = _trackDownload({
      name: inferDownloadName(name || existingCard?.name, url || targetUrl),
      source: inferDownloadSource(url || targetUrl),
      cancellable: true,
      controller,
    })
    let keepPartOnError = Boolean(expectedSha256)
    try {
      const receipt = await download(null, targetUrl, {
        destPath: tempFile,
        resume: Boolean(expectedSha256),
        headerResolver: (u) => loraAuthHeaderFor(u, { hfToken, civitaiApiKey }),
        concurrency: isCivitai ? 1 : 2,
        rejectHtml: true,
        timeoutMs: 30 * 60 * 1000,
        maxBytes: 2 * 1024 * 1024 * 1024,
        onProgress: (bytesDone, total) => tracker.setProgress(bytesDone, total || Number(bytes) || 0),
        signal: combinedSignal,
      })
      if (!receipt || !(receipt.bytes > 0)) {
        throw new Error('LoRA 下载为空文件，请确认链接有效或需要站点授权')
      }
      tracker.setPhase('verifying')
      const downloadedBytes = await fileSize(tempFile)
      if (expectedSha256) {
        const actualSha = receipt?.sha256
          ? String(receipt.sha256).toLowerCase()
          : await fileSha256(tempFile, combinedSignal)
        if (actualSha !== expectedSha256) {
          keepPartOnError = false
          throw new Error('LoRA 文件 SHA-256 校验失败，已清理损坏文件')
        }
      } else {
        const expectedBytes = Number(bytes)
        // Civitai sizeKB 为浮点 KB（通常保留 2 位小数），允许合理舍入误差，避免误杀合法 LoRA 下载。
        const byteTolerance = Math.max(4096, Math.round(expectedBytes * 0.002))
        if (
          Number.isFinite(expectedBytes) &&
          expectedBytes > 0 &&
          Math.abs(downloadedBytes - expectedBytes) > byteTolerance
        ) {
          throw new Error('下载文件大小与 Civitai LoRA 版本记录不一致，请重新读取卡片')
        }
      }
      const file = await open(tempFile, 'r')
      try {
        const prefix = Buffer.alloc(8)
        await file.read(prefix, 0, 8, 0)
        const headerBytes = Number(prefix.readBigUInt64LE(0))
        if (
          !Number.isSafeInteger(headerBytes) ||
          headerBytes < 2 ||
          headerBytes > 16 * 1024 ** 2 ||
          headerBytes + 8 >= downloadedBytes
        ) {
          throw new Error('下载文件不是有效的 safetensors LoRA')
        }
        const header = Buffer.alloc(headerBytes)
        await file.read(header, 0, headerBytes, 8)
        const detected = readLoraHeader(header.toString('utf8'), { declaredFamily: family })
        if (!detected.ok && detected.reason !== 'unknown_family') {
          throw new Error(
            detected.reason === 'not_lora'
              ? '下载文件包含完整底座模型（Checkpoint），不是 LoRA，已取消导入'
              : '下载文件头无法确认为 LoRA 权重，已取消导入',
          )
        }
      } finally {
        await file.close()
      }
      const detectedFamily = String(family || existingCard?.family || '')
        .trim()
        .toLowerCase()
      const targetFamily = ['sdxl', 'flux2', 'zimage', 'chroma', 'wan', 'ltx'].includes(
        detectedFamily,
      )
        ? detectedFamily
        : 'sdxl'
      const descriptor = await importFile({
        path: tempFile,
        family: targetFamily,
        basePresetId,
        compatibleModes: ['fast', 'quality'],
        allowRemoteLookup,
        allowLlm,
        ctx,
        locale,
        hfToken,
        civitaiApiKey,
      })
      const mergedCard =
        existingCard && typeof existingCard === 'object'
          ? mergeLoraCard(descriptor.card?.ok ? descriptor.card : null, existingCard, null)
          : descriptor.card
      const enriched = {
        ...descriptor,
        name: String(name || existingCard?.name || descriptor.name || '').slice(0, 160),
        family: (mergedCard?.ok && mergedCard.family) || descriptor.family,
        trigger:
          trigger ||
          descriptor.trigger ||
          mergedCard?.requiredTriggers?.[0] ||
          mergedCard?.triggers?.[0] ||
          '',
        ...(weightRange || mergedCard?.weightRange
          ? { weightRange: weightRange || mergedCard?.weightRange }
          : {}),
        ...(url ? { sourceUrl: url } : {}),
        card: mergedCard?.ok
          ? { ...mergedCard, ...(url ? { sourceUrl: url } : {}) }
          : descriptor.card,
        // 必须保留 descriptor.bytes（落盘文件的真实字节数），否则 resolve(id) 大小校验会失配。
        ...(modelType ? { modelType: String(modelType) } : {}),
        assetType: 'lora',
        updatedAt: Date.now(),
      }
      await writeFile(join(dir(), `${descriptor.assetId}.json`), JSON.stringify(enriched), 'utf8')
      // 若之前保存过对应远端卡片，下载完成后自动清理远端占位条目，避免重复展示。
      if (url || targetUrl) {
        const remote = readRemoteCards()
        const filtered = remote.filter((item) => item.url !== url && item.downloadUrl !== targetUrl)
        if (filtered.length !== remote.length) await writeRemoteCards(filtered)
      }
      tracker.finish()
      keepPartOnError = false
      return enriched
    } catch (error) {
      const mapped = formatLoraDownloadError(error, {
        hasCivitaiKey: Boolean(civitaiApiKey),
        isCivitai,
      })
      if (controller.signal.aborted || signal?.aborted || isAbortError(mapped)) {
        tracker.finish()
      } else {
        tracker.fail(mapped?.message || 'LoRA 下载失败')
      }
      throw mapped
    } finally {
      if (!keepPartOnError) {
        await rm(tempFile, { force: true }).catch(() => {})
      }
    }
  }

  return {
    resolve,
    importFile,
    importFromUrl,
    listCards,
    saveCard,
    removeCardsByUrl,
    deleteCard,
    downloadSnapshot,
    cancelDownload,
    _trackDownload,
  }
}

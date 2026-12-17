/**
 * 多源自定义底模存储、断点下载与本机路径管理。
 *
 * 设计要点：
 *  1. 持久化至 `<appConfig.root>/custom-models.json`（原子写入）；
 *  2. 原地引用（`storageMode: 'reference'`）绝不拷贝、绝不删除用户原文件；
 *  3. 托管下载（`storageMode: 'managed'`）写入 `<modelsDir>/custom-models/<id>/<fileName>`，
 *     下载前检查磁盘余量，使用 `headerResolver` 防止向 R2/S3 重定向泄漏鉴权头。
 */

import { existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, readFile, rename, rm, stat, statfs } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'

import {
  ALLOWED_CUSTOM_MODEL_HOSTS,
  customModelIdFromPresetId,
  customModelPresetIdOf,
  customModelToPreset,
  detectSafeModelFormat,
  isCustomModelPresetId,
  isSafeCustomModelId,
  isUnsafeModelExtension,
  normalizeCustomModelCard,
} from '../../shared/custom-models.js'
import { writeFileAtomic } from '../fs-atomic.js'
import { createLogger } from '../log.js'
import { httpStream } from '../net-stream.js'

const log = createLogger({ scope: 'custom-models' })

const STORE_FILE = 'custom-models.json'
const DISK_HEADROOM_BYTES = 512 * 1024 * 1024
const MAX_MODEL_DOWNLOAD_BYTES = 64 * 1024 * 1024 * 1024
const MODEL_DOWNLOAD_TIMEOUT_MS = 4 * 60 * 60 * 1000
const MODEL_STALL_TIMEOUT_MS = 45 * 1000
const MAX_SAFETENSORS_HEADER_BYTES = 64 * 1024 * 1024
const SHA256_RE = /^[a-f0-9]{64}$/i

export function customModelAuthHeaderFor(url, { hfToken = '', civitaiApiKey = '' } = {}) {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return {}
    const host = parsed.hostname.toLowerCase()
    if (host === 'huggingface.co' || host === 'hf-mirror.com') {
      return hfToken ? { Authorization: `Bearer ${hfToken}` } : {}
    }
    if (host === 'civitai.com' || host === 'www.civitai.com' || host === 'civitai.red' || host === 'www.civitai.red') {
      return civitaiApiKey ? { Authorization: `Bearer ${civitaiApiKey}` } : {}
    }
  } catch {}
  // 重定向到 Cloudflare R2 / AWS S3 等预签名域时返回空头，严禁透传 Authorization
  return {}
}

function isAbortError(error) {
  if (!error) return false
  if (error.name === 'AbortError' || error.code === 'ABORT_ERR') return true
  return /aborted|cancelled|canceled/i.test(String(error.message || ''))
}

function inferDownloadProvider(rawUrl) {
  try {
    const host = new URL(String(rawUrl || '')).hostname.toLowerCase()
    if (host === 'civitai.com' || host === 'www.civitai.com' || host === 'civitai.red' || host === 'www.civitai.red') {
      return 'civitai'
    }
    if (host === 'huggingface.co' || host === 'hf-mirror.com') return 'huggingface'
    if (host === 'modelscope.cn' || host === 'www.modelscope.cn') return 'modelscope'
  } catch {}
  return ''
}

function formatModelDownloadError(error, { hasCivitaiKey = false, hasHfToken = false, source = '' } = {}) {
  const status = Number(error?.status)
  if (status === 429) {
    const wait = Number(error?.retryAfter)
    const sec = Number.isFinite(wait) && wait > 0 ? Math.ceil(wait) : 30
    return Object.assign(new Error(`请求过于频繁（HTTP 429），请等待 ${sec} 秒后重试`), {
      status: 429,
      code: 'api_rate_limited',
      retryAfter: sec,
    })
  }
  if (error?.htmlPage === true || status === 401 || status === 403) {
    if (source === 'huggingface') {
      return Object.assign(
        new Error(
          hasHfToken
            ? '无权访问该 HuggingFace 模型（HTTP 403），请确认已同意仓库许可协议或检查 HF Token 权限'
            : '该 HuggingFace 模型需要鉴权，请在设置中填入 HF Token 后重试',
        ),
        { status: status || 401, code: 'auth_required' },
      )
    }
    if (source === 'civitai' || error?.htmlPage === true) {
      if (!hasCivitaiKey || status === 401) {
        return Object.assign(
          new Error('该模型需要 Civitai 登录鉴权，请在设置中填入 Civitai API Key 后重试'),
          { status: status || 401, code: 'auth_required' },
        )
      }
      return Object.assign(
        new Error('该模型可能处于 Early Access 或受访问限制，当前 Civitai API Key 无权下载'),
        { status: 403, code: 'auth_required' },
      )
    }
  }
  return error
}

async function computeFileSha256(filePath, signal) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath, { signal })) {
    hash.update(chunk)
  }
  return hash.digest('hex').toLowerCase()
}

async function assertModelWeightHeader(filePath, format = 'safetensors') {
  const info = await stat(filePath).catch(() => null)
  if (!info?.isFile() || info.size < 16) {
    throw Object.assign(new Error('下载文件过小或为空，可能被站点拦截'), { code: 'invalid_request', status: 400 })
  }
  const fh = await open(filePath, 'r')
  try {
    const probe = Buffer.alloc(16)
    const { bytesRead } = await fh.read(probe, 0, 16, 0)
    if (bytesRead < 9) {
      throw Object.assign(new Error('模型文件头不完整'), { code: 'unsafe_model_format', status: 400 })
    }
    if (format === 'gguf') {
      const magic = probe.subarray(0, 4).toString('ascii')
      const version = probe.readUInt32LE(4)
      if (magic !== 'GGUF' || version < 1 || version > 10) {
        throw Object.assign(new Error('下载内容不是有效的 GGUF 模型文件'), { code: 'unsafe_model_format', status: 400 })
      }
      return
    }
    const headerLenBig = probe.readBigUInt64LE(0)
    if (
      headerLenBig < 2n
      || headerLenBig > BigInt(MAX_SAFETENSORS_HEADER_BYTES)
      || Number(headerLenBig) + 8 > info.size
      || probe[8] !== 0x7b
    ) {
      throw Object.assign(
        new Error('下载内容不是有效的 SafeTensors 模型文件（可能返回了网页或已损坏）'),
        { code: 'unsafe_model_format', status: 400 },
      )
    }
  } finally {
    await fh.close()
  }
}

function isSizeWithinTolerance(actualBytes, expectedBytes, sourceType = '') {
  if (!Number.isFinite(actualBytes) || actualBytes <= 0) return false
  if (!Number.isFinite(expectedBytes) || expectedBytes <= 0) return false
  if (sourceType === 'civitai') {
    const tolerance = Math.max(4096, Math.round(expectedBytes * 0.002))
    return Math.abs(actualBytes - expectedBytes) <= tolerance
  }
  return actualBytes === expectedBytes
}

async function readSidecarMeta(metaPath) {
  try {
    const parsed = JSON.parse(await readFile(metaPath, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function resolveContainedModelDir(baseDir, cardId) {
  if (!baseDir || !isSafeCustomModelId(cardId)) return ''
  const rootDir = resolve(baseDir, 'custom-models')
  const targetDir = resolve(rootDir, cardId)
  const rel = relative(rootDir, targetDir)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return ''
  return targetDir
}

function isAllowedModelDownloadHost(rawUrl) {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false
    const host = parsed.hostname.toLowerCase()
    return ALLOWED_CUSTOM_MODEL_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`))
  } catch {
    return false
  }
}

export function createCustomModelStore({
  root = '',
  modelsDir = () => (root ? join(root, 'models') : ''),
  getHfToken = () => '',
  getCivitaiApiKey = () => '',
  download = httpStream,
  diskInfo = statfs,
} = {}) {
  const storePath = root ? join(root, STORE_FILE) : ''
  let cards = loadInitial()
  const activeDownloads = new Map()
  const lastDownloadErrors = new Map()

  function loadInitial() {
    if (!storePath || !existsSync(storePath)) return []
    try {
      const raw = JSON.parse(readFileSync(storePath, 'utf8'))
      const items = Array.isArray(raw?.models) ? raw.models : Array.isArray(raw) ? raw : []
      return items
        .map((item) => normalizeCustomModelCard(item))
        .filter((item) => item.id && isSafeCustomModelId(item.id))
    } catch (error) {
      log.warn('读取 custom-models.json 失败，已回退空列表', error?.message ?? error)
      return []
    }
  }

  async function persist() {
    if (!storePath) return
    await writeFileAtomic(
      storePath,
      `${JSON.stringify({ schemaVersion: 1, models: cards }, null, 2)}\n`,
      { ensureDir: true },
    )
  }

  function managedModelDirOf(card) {
    const baseDir = typeof modelsDir === 'function' ? modelsDir() : String(modelsDir || '')
    if (!baseDir || !card?.id) return ''
    return resolveContainedModelDir(baseDir, card.id)
  }

  function managedFilePathOf(card) {
    const modelDir = managedModelDirOf(card)
    if (!modelDir) return ''
    const rawFileName = basename(String(card.fileName || '').trim())
    const fileName = rawFileName && detectSafeModelFormat(rawFileName)
      ? rawFileName
      : `${card.id}.${card.format || 'safetensors'}`
    return join(modelDir, fileName)
  }

  function resolvedModelPathOf(card) {
    if (!card) return ''
    if (card.storageMode === 'reference') return card.localPath || ''
    return managedFilePathOf(card)
  }

  function modelReadyStateOf(card) {
    if (!card) return { ready: false, missingFile: false, filePath: '' }
    const filePath = resolvedModelPathOf(card)
    if (!filePath || !existsSync(filePath)) {
      return {
        ready: false,
        missingFile: card.storageMode === 'reference',
        filePath,
      }
    }
    return { ready: true, missingFile: false, filePath }
  }

  function publicCardOf(card) {
    const state = modelReadyStateOf(card)
    const dl = activeDownloads.get(card.id)
    const lastErr = !dl ? lastDownloadErrors.get(card.id) : null
    return {
      ...card,
      presetId: customModelPresetIdOf(card.id),
      ready: state.ready,
      missingFile: state.missingFile,
      resolvedPath: state.ready ? state.filePath : '',
      download: dl
        ? {
            phase: dl.phase,
            downloadedBytes: dl.downloadedBytes,
            totalBytes: dl.totalBytes,
            error: '',
          }
        : lastErr
          ? {
              phase: 'error',
              downloadedBytes: 0,
              totalBytes: card.sizeBytes || 0,
              error: lastErr.error,
              code: lastErr.code || '',
            }
          : null,
    }
  }

  function list() {
    return cards.map(publicCardOf)
  }

  function get(idOrPresetId) {
    const id = isCustomModelPresetId(idOrPresetId) ? customModelIdFromPresetId(idOrPresetId) : String(idOrPresetId || '').trim()
    return cards.find((item) => item.id === id) ?? null
  }

  function presets() {
    return cards.map((card) => customModelToPreset(card))
  }

  function presetById(presetId) {
    const card = get(presetId)
    return card ? customModelToPreset(card) : null
  }

  async function save(rawCard) {
    const normalized = normalizeCustomModelCard(rawCard)
    if (!normalized.id || !isSafeCustomModelId(normalized.id)) {
      throw Object.assign(
        new Error('自定义模型 id 非法（仅允许字母、数字、点、下划线与连字符，且不能包含路径穿越）'),
        { code: 'invalid_request', status: 400 },
      )
    }
    const targetName = normalized.localPath || normalized.fileName || normalized.downloadUrl
    if (isUnsafeModelExtension(targetName)) {
      throw Object.assign(
        new Error('不支持保存 .ckpt / .pt 等 Pickle 格式权重，仅支持 .safetensors 与 .gguf'),
        { code: 'unsafe_model_format', status: 400 },
      )
    }
    if (normalized.storageMode === 'reference') {
      if (!normalized.localPath || !existsSync(normalized.localPath)) {
        throw Object.assign(
          new Error(`本地引用文件不存在：${normalized.localPath || '空路径'}`),
          { code: 'model_file_missing', status: 404 },
        )
      }
      if (!detectSafeModelFormat(normalized.localPath)) {
        throw Object.assign(new Error('本地引用文件必须是 .safetensors 或 .gguf'), { code: 'unsafe_model_format', status: 400 })
      }
    } else {
      if (!normalized.downloadUrl || !isAllowedModelDownloadHost(normalized.downloadUrl)) {
        throw Object.assign(
          new Error('远程托管模型必须提供白名单域名内的合法下载地址（Civitai / HuggingFace / hf-mirror / ModelScope）'),
          { code: 'invalid_request', status: 400 },
        )
      }
    }

    const idx = cards.findIndex((item) => item.id === normalized.id)
    const now = new Date().toISOString()
    const saved = idx >= 0
      ? { ...normalized, createdAt: cards[idx].createdAt, updatedAt: now }
      : { ...normalized, createdAt: now, updatedAt: now }
    if (idx >= 0) cards[idx] = saved
    else cards.push(saved)
    await persist()
    return publicCardOf(saved)
  }

  async function remove(idOrPresetId, { deleteFiles = false } = {}) {
    const card = get(idOrPresetId)
    if (!card) return { ok: true, removed: false }
    if (activeDownloads.has(card.id)) {
      cancelDownload(card.id)
    }
    lastDownloadErrors.delete(card.id)
    cards = cards.filter((item) => item.id !== card.id)
    await persist()

    // 工程红线：原地引用模式绝不删除用户本地原文件！仅托管下载模式按需清理受控子目录。
    if (deleteFiles && card.storageMode === 'managed') {
      const modelDir = managedModelDirOf(card)
      if (modelDir) {
        await rm(modelDir, { recursive: true, force: true }).catch(() => {})
      }
    }
    return { ok: true, removed: true, id: card.id }
  }

  async function checkDiskBudget(dir, neededBytes) {
    if (!neededBytes || neededBytes <= 0 || typeof diskInfo !== 'function') return
    try {
      await mkdir(dir, { recursive: true })
      const fsStat = await diskInfo(dir)
      const avail = Number(fsStat.bavail) * Number(fsStat.bsize)
      if (Number.isFinite(avail) && avail > 0 && avail < neededBytes + DISK_HEADROOM_BYTES) {
        const needGb = ((neededBytes + DISK_HEADROOM_BYTES) / (1024 ** 3)).toFixed(1)
        const availGb = (avail / (1024 ** 3)).toFixed(1)
        throw Object.assign(
          new Error(`磁盘可用空间不足：需要约 ${needGb} GB，当前可用 ${availGb} GB`),
          { code: 'insufficient_disk', status: 400 },
        )
      }
    } catch (error) {
      if (error?.code === 'insufficient_disk') throw error
    }
  }

  async function downloadModel(idOrPresetId, { signal, onProgress } = {}) {
    const card = get(idOrPresetId)
    if (!card) {
      throw Object.assign(new Error('未找到对应的自定义模型'), { code: 'not_found', status: 404 })
    }
    if (card.storageMode === 'reference') {
      const state = modelReadyStateOf(card)
      if (!state.ready) {
        throw Object.assign(new Error(`原地引用的模型文件不存在：${card.localPath}`), { code: 'model_file_missing', status: 404 })
      }
      return publicCardOf(card)
    }
    if (!card.downloadUrl || !isAllowedModelDownloadHost(card.downloadUrl)) {
      throw Object.assign(new Error('该自定义模型缺少合法的远程下载地址'), { code: 'invalid_request', status: 400 })
    }
    const existing = activeDownloads.get(card.id)
    if (existing?.promise) return existing.promise

    const destPath = managedFilePathOf(card)
    if (!destPath) {
      throw Object.assign(new Error('自定义模型托管目录非法'), { code: 'invalid_request', status: 400 })
    }
    const destDir = managedModelDirOf(card)
    const partPath = `${destPath}.part`
    const metaPath = `${destPath}.meta.json`
    const controller = new AbortController()
    const combinedSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal

    const entry = {
      id: card.id,
      phase: 'downloading',
      downloadedBytes: 0,
      totalBytes: card.sizeBytes || 0,
      controller,
      promise: null,
    }
    lastDownloadErrors.delete(card.id)
    activeDownloads.set(card.id, entry)

    const hfToken = String(getHfToken?.() || '').trim()
    const civitaiApiKey = String(getCivitaiApiKey?.() || '').trim()
    const source = inferDownloadProvider(card.downloadUrl) || card.sourceType
    const isCivitai = source === 'civitai'
    const expectedSha256 = SHA256_RE.test(card.sha256 || '') ? card.sha256.toLowerCase() : ''

    const run = async () => {
      let keepPartOnError = Boolean(expectedSha256)
      try {
        await mkdir(destDir, { recursive: true })
        if (existsSync(destPath)) {
          const st = await stat(destPath).catch(() => null)
          if (st?.isFile() && st.size > 0) {
            const meta = await readSidecarMeta(metaPath)
            const shaMatches = expectedSha256
              ? (meta?.sha256?.toLowerCase() === expectedSha256 && meta?.size === st.size)
              : false
            const sizeReusable = shaMatches || !card.sizeBytes || isSizeWithinTolerance(st.size, card.sizeBytes, source)
            if (sizeReusable) {
              await assertModelWeightHeader(destPath, card.format)
              return publicCardOf(card)
            }
          }
        }
        await checkDiskBudget(destDir, card.sizeBytes)
        // 无校验和的远程文件无法验证旧 `.part` 来源，续传可能拼出脏文件。
        if (!expectedSha256) {
          await rm(partPath, { force: true }).catch(() => {})
        }

        const maxBytes = Math.max(
          card.sizeBytes > 0 ? card.sizeBytes + 64 * 1024 * 1024 : 0,
          MAX_MODEL_DOWNLOAD_BYTES,
        )
        const receipt = await download(null, card.downloadUrl, {
          destPath: partPath,
          signal: combinedSignal,
          resume: Boolean(expectedSha256),
          rejectHtml: true,
          concurrency: isCivitai ? 1 : 2,
          maxBytes,
          timeoutMs: MODEL_DOWNLOAD_TIMEOUT_MS,
          stallTimeoutMs: MODEL_STALL_TIMEOUT_MS,
          headerResolver: (targetUrl) => customModelAuthHeaderFor(targetUrl, { hfToken, civitaiApiKey }),
          onProgress: (downloaded, total) => {
            entry.downloadedBytes = downloaded
            entry.totalBytes = total || card.sizeBytes || downloaded
            onProgress?.({
              phase: 'downloading',
              downloadedBytes: entry.downloadedBytes,
              totalBytes: entry.totalBytes,
            })
          },
        })

        const partStat = await stat(partPath).catch(() => null)
        if (!partStat?.isFile() || partStat.size <= 0) {
          keepPartOnError = false
          throw Object.assign(new Error('模型下载为空文件，请检查链接或访问权限'), { code: 'invalid_request', status: 400 })
        }
        if (receipt?.bytes > 0 && partStat.size !== receipt.bytes) {
          keepPartOnError = false
          throw Object.assign(new Error('模型文件大小与下载回执不一致，已清理'), { code: 'invalid_request', status: 400 })
        }

        entry.phase = 'verifying'
        await assertModelWeightHeader(partPath, card.format).catch((err) => {
          keepPartOnError = false
          throw err
        })

        const actualSha256 = (receipt?.sha256 ? String(receipt.sha256) : await computeFileSha256(partPath, combinedSignal)).toLowerCase()
        if (expectedSha256 && actualSha256 !== expectedSha256) {
          keepPartOnError = false
          throw Object.assign(
            new Error(`模型文件 SHA-256 校验失败（期望 ${expectedSha256.slice(0, 12)}…，实际 ${actualSha256.slice(0, 12)}…）`),
            { code: 'sha256_mismatch', status: 400 },
          )
        }
        if (!expectedSha256 && card.sizeBytes > 0 && !isSizeWithinTolerance(partStat.size, card.sizeBytes, source)) {
          keepPartOnError = false
          throw Object.assign(
            new Error('下载文件大小与元数据记录不一致，已清理损坏文件'),
            { code: 'invalid_request', status: 400 },
          )
        }

        combinedSignal.throwIfAborted?.()
        await rename(partPath, destPath)
        await writeFileAtomic(
          metaPath,
          `${JSON.stringify({
            id: card.id,
            size: partStat.size,
            sha256: actualSha256,
            fileName: basename(destPath),
            sourceType: source,
            downloadedAt: new Date().toISOString(),
          }, null, 2)}\n`,
          { ensureDir: true },
        ).catch(() => {})
        keepPartOnError = false
        lastDownloadErrors.delete(card.id)
        return publicCardOf(card)
      } catch (error) {
        const mapped = formatModelDownloadError(error, {
          hasCivitaiKey: Boolean(civitaiApiKey),
          hasHfToken: Boolean(hfToken),
          source,
        })
        const aborted = combinedSignal.aborted || isAbortError(mapped)
        if (!keepPartOnError || mapped?.code === 'sha256_mismatch') {
          await rm(partPath, { force: true }).catch(() => {})
        }
        if (aborted) {
          lastDownloadErrors.delete(card.id)
        } else {
          lastDownloadErrors.set(card.id, {
            error: mapped?.message || '下载失败',
            code: mapped?.code || 'download_failed',
            at: Date.now(),
          })
        }
        throw mapped
      } finally {
        // 立即移出 activeDownloads，保证失败后用户可立刻点击重试而不会被旧 Promise 卡 15 秒。
        if (activeDownloads.get(card.id) === entry) activeDownloads.delete(card.id)
      }
    }

    entry.promise = run()
    return entry.promise
  }

  function cancelDownload(idOrPresetId) {
    if (!idOrPresetId) {
      for (const entry of activeDownloads.values()) {
        entry.controller?.abort()
      }
      activeDownloads.clear()
      return { ok: true }
    }
    const id = isCustomModelPresetId(idOrPresetId) ? customModelIdFromPresetId(idOrPresetId) : String(idOrPresetId).trim()
    const entry = activeDownloads.get(id)
    if (entry) {
      entry.controller?.abort()
      activeDownloads.delete(id)
    }
    return { ok: true }
  }

  return {
    list,
    get,
    presets,
    presetById,
    save,
    remove,
    downloadModel,
    cancelDownload,
    resolvedModelPathOf,
    modelReadyStateOf,
    publicCardOf,
  }
}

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
import { mkdir, rename, rm, stat, statfs } from 'node:fs/promises'
import { basename, join } from 'node:path'

import {
  ALLOWED_CUSTOM_MODEL_HOSTS,
  customModelIdFromPresetId,
  customModelPresetIdOf,
  customModelToPreset,
  detectSafeModelFormat,
  isCustomModelPresetId,
  isUnsafeModelExtension,
  normalizeCustomModelCard,
} from '../../shared/custom-models.js'
import { writeFileAtomic } from '../fs-atomic.js'
import { createLogger } from '../log.js'
import { httpStream } from '../net-stream.js'

const log = createLogger({ scope: 'custom-models' })

const STORE_FILE = 'custom-models.json'
const DISK_HEADROOM_BYTES = 512 * 1024 * 1024

export function customModelAuthHeaderFor(url, { hfToken = '', civitaiApiKey = '' } = {}) {
  try {
    const host = new URL(url).hostname.toLowerCase()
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

  function loadInitial() {
    if (!storePath || !existsSync(storePath)) return []
    try {
      const raw = JSON.parse(readFileSync(storePath, 'utf8'))
      const items = Array.isArray(raw?.models) ? raw.models : Array.isArray(raw) ? raw : []
      return items.map((item) => normalizeCustomModelCard(item)).filter((item) => item.id)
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

  function managedFilePathOf(card) {
    const baseDir = typeof modelsDir === 'function' ? modelsDir() : String(modelsDir || '')
    if (!baseDir || !card?.id) return ''
    const fileName = card.fileName || `${card.id}.${card.format || 'safetensors'}`
    return join(baseDir, 'custom-models', card.id, basename(fileName))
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
            error: dl.error || '',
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
    if (!normalized.id) {
      throw Object.assign(new Error('自定义模型 id 不能为空'), { code: 'invalid_request', status: 400 })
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
    } else if (normalized.downloadUrl && !isAllowedModelDownloadHost(normalized.downloadUrl)) {
      throw Object.assign(
        new Error('下载地址不在允许的白名单域名内（仅支持 Civitai / HuggingFace / hf-mirror / ModelScope）'),
        { code: 'invalid_request', status: 400 },
      )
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
    cards = cards.filter((item) => item.id !== card.id)
    await persist()

    // 工程红线：原地引用模式绝不删除用户本地原文件！仅托管下载模式按需清理目录。
    if (deleteFiles && card.storageMode === 'managed') {
      const target = managedFilePathOf(card)
      if (target) {
        const dir = join(target, '..')
        await rm(dir, { recursive: true, force: true }).catch(() => {})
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
    const destDir = join(destPath, '..')
    const partPath = `${destPath}.part`
    const controller = new AbortController()
    const combinedSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal

    const entry = {
      id: card.id,
      phase: 'downloading',
      downloadedBytes: 0,
      totalBytes: card.sizeBytes || 0,
      error: '',
      controller,
      promise: null,
    }
    activeDownloads.set(card.id, entry)

    const run = async () => {
      try {
        await mkdir(destDir, { recursive: true })
        if (existsSync(destPath)) {
          const st = await stat(destPath).catch(() => null)
          if (st?.isFile() && st.size > 0 && (!card.sizeBytes || st.size === card.sizeBytes)) {
            activeDownloads.delete(card.id)
            return publicCardOf(card)
          }
        }
        await checkDiskBudget(destDir, card.sizeBytes)

        const hfToken = String(getHfToken?.() || '').trim()
        const civitaiApiKey = String(getCivitaiApiKey?.() || '').trim()
        const isCivitai = /civitai\.(com|red)/i.test(card.downloadUrl)
        const expectedSha256 = /^[a-f0-9]{64}$/i.test(card.sha256 || '') ? card.sha256.toLowerCase() : ''

        await download(card.downloadUrl, partPath, {
          signal: combinedSignal,
          resume: Boolean(expectedSha256),
          rejectHtml: true,
          ...(expectedSha256 ? { sha256: expectedSha256 } : {}),
          ...(isCivitai ? { maxConnections: 1 } : {}),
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

        await rename(partPath, destPath)
        activeDownloads.delete(card.id)
        return publicCardOf(card)
      } catch (error) {
        const isAborted = combinedSignal.aborted || error?.name === 'AbortError'
        if (isAborted) {
          activeDownloads.delete(card.id)
          throw error
        }
        if (error?.code === 'sha256_mismatch') {
          await rm(partPath, { force: true }).catch(() => {})
        }
        entry.phase = 'error'
        entry.error = error?.message || '下载失败'
        setTimeout(() => {
          if (activeDownloads.get(card.id) === entry) activeDownloads.delete(card.id)
        }, 15000).unref?.()
        throw error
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

/**
 * 姿势库代理与本地磁盘缓存服务（上游：anhao/ai-pose-gallery-zh）。
 *
 * 设计要点：
 *  - 安装包不附带任何图库图片，由宿主按需拉取并缓存在 `<appData>/cache/poses/`；
 *  - 默认开启 SFW 过滤：仅展示「全身单人・标准系」与「上半身单人 / 可爱系」（490 条 / 98 组）；
 *  - 预览用素体白模缩略图（thumb），生图用一一对应的高清深度图（depth）；
 *  - 严格白名单校验姿势 ID，杜绝路径穿越；双源回退（Cloudflare Pages → GitHub Raw）。
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createSerialQueue, writeFileAtomic } from './fs-atomic.js'
import { parseImageHeader } from './image-meta.js'

export const POSE_UPSTREAM_BASES = Object.freeze([
  'https://ai-pose-gallery.anhao.app',
  'https://raw.githubusercontent.com/anhao/ai-pose-gallery-zh/main',
])

export const POSE_ANGLE_ORDER = Object.freeze(['正面', '斜侧', '侧面', '俯视', '仰视'])

const POSE_ID_RE = /^[A-Za-z0-9_-]{3,80}$/
const CATALOG_FRESH_MS = 7 * 24 * 60 * 60 * 1000
const CATALOG_MAX_BYTES = 4 * 1024 * 1024
const ASSET_MAX_BYTES = 4 * 1024 * 1024
const FETCH_TIMEOUT_MS = 12_000

export const POSE_ASSET_KINDS = Object.freeze({
  thumb: {
    upstreamPath: (id) => `thumbs/${id}.jpg`,
    cacheSubdir: 'thumbs',
    ext: '.jpg',
    contentType: 'image/jpeg',
  },
  preview: {
    upstreamPath: (id) => `img/${id}.png`,
    cacheSubdir: 'preview',
    ext: '.png',
    contentType: 'image/png',
  },
  depth: {
    upstreamPath: (id) => `img/depth/${id}.webp`,
    cacheSubdir: 'depth',
    ext: '.webp',
    contentType: 'image/webp',
  },
})

export function isValidPoseId(value) {
  return typeof value === 'string' && POSE_ID_RE.test(value)
}

/**
 * 默认 SFW 安全集判定：
 * 「全身单人・标准系」全量安全；「上半身单人」下仅「可爱系」安全。
 */
export function isSfwPose(item) {
  if (!item || typeof item !== 'object') return false
  const system = typeof item.体系 === 'string' ? item.体系.trim() : ''
  const category = typeof item.分类 === 'string' ? item.分类.trim() : ''
  if (system === '全身单人・标准系') return true
  if (system === '上半身单人' && category === '可爱系') return true
  return false
}

function normalizePoseRecord(raw) {
  if (!raw || typeof raw !== 'object') return null
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (!isValidPoseId(id)) return null
  const system = typeof raw.体系 === 'string' ? raw.体系.trim() : ''
  const number = typeof raw.姿势编号 === 'string' ? raw.姿势编号.trim() : ''
  const category = typeof raw.分类 === 'string' ? raw.分类.trim() : ''
  const name = typeof raw.姿势名称 === 'string' ? raw.姿势名称.trim() : id
  const angle = typeof raw.角度 === 'string' ? raw.角度.trim() : '正面'
  if (!system || !number) return null
  return {
    id,
    system,
    number,
    category: category || '其他',
    name,
    angle,
    sfw: isSfwPose(raw),
  }
}

function angleRank(angle) {
  const index = POSE_ANGLE_ORDER.indexOf(angle)
  return index >= 0 ? index : POSE_ANGLE_ORDER.length
}

/**
 * 将平铺的 pose-zh.json 按「体系 + 姿势编号」聚合成姿势组，并按固定 5 视角排序。
 */
export function groupPoses(rawItems, { sfw = true } = {}) {
  const list = Array.isArray(rawItems) ? rawItems : []
  const groupMap = new Map()
  const systemSet = new Set()
  const categorySet = new Set()
  let totalItems = 0

  for (const raw of list) {
    const item = normalizePoseRecord(raw)
    if (!item) continue
    if (sfw && !item.sfw) continue
    totalItems += 1
    systemSet.add(item.system)
    categorySet.add(item.category)

    const key = `${item.system}::${item.number}`
    let group = groupMap.get(key)
    if (!group) {
      group = {
        key,
        system: item.system,
        number: item.number,
        category: item.category,
        name: item.name,
        sfw: item.sfw,
        angles: [],
      }
      groupMap.set(key, group)
    }
    group.angles.push({ id: item.id, angle: item.angle })
  }

  const groups = [...groupMap.values()].map((group) => {
    group.angles.sort((a, b) => angleRank(a.angle) - angleRank(b.angle))
    const primary = group.angles[0]
    return {
      ...group,
      defaultId: primary ? primary.id : '',
      defaultAngle: primary ? primary.angle : '',
    }
  })

  return {
    source: 'ai-pose-gallery-zh',
    sfw: Boolean(sfw),
    totalItems,
    totalGroups: groups.length,
    systems: [...systemSet],
    categories: [...categorySet],
    groups,
  }
}

async function fetchWithFallback(
  relPath,
  { fetchImpl = globalThis.fetch, bases = POSE_UPSTREAM_BASES, maxBytes },
) {
  if (typeof fetchImpl !== 'function') {
    throw Object.assign(new Error('当前运行环境不支持网络请求'), { code: 'poses_upstream_failed' })
  }
  let lastError = null
  for (const base of bases) {
    const url = `${base.replace(/\/+$/, '')}/${relPath.replace(/^\/+/, '')}`
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    const timer = controller ? setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS) : null
    try {
      const response = await fetchImpl(url, {
        method: 'GET',
        signal: controller?.signal,
        headers: { accept: '*/*' },
      })
      if (!response?.ok) {
        const err = new Error(`姿势库上游返回 HTTP ${response?.status ?? 'error'}`)
        err.upstreamStatus = response?.status ?? null
        throw err
      }
      const bytes = Buffer.from(await response.arrayBuffer())
      if (bytes.length === 0) throw new Error('姿势库上游返回空内容')
      if (maxBytes && bytes.length > maxBytes) throw new Error('姿势库资源超出大小上限')
      return bytes
    } catch (error) {
      lastError = error
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  const message =
    lastError?.name === 'AbortError'
      ? '姿势库请求超时，请检查网络连接'
      : lastError?.message || '姿势库暂时无法加载'
  throw Object.assign(new Error(message), {
    code: 'poses_upstream_failed',
    upstreamStatus: lastError?.upstreamStatus ?? null,
  })
}

export function createPoseLibrary({
  cacheDir = '',
  legacyCacheDir = '',
  fetchImpl,
  bases = POSE_UPSTREAM_BASES,
  now = Date.now,
} = {}) {
  const resolveCacheDir = () => (typeof cacheDir === 'function' ? String(cacheDir() || '') : String(cacheDir || ''))
  const resolveLegacyDir = () => (typeof legacyCacheDir === 'function' ? String(legacyCacheDir() || '') : String(legacyCacheDir || ''))
  const catalogFileOf = (dir) => (dir ? join(dir, 'pose-zh.json') : '')
  const serializeCatalog = createSerialQueue()
  const pendingAssets = new Map()
  let catalogCache = null
  let catalogPending = null

  async function readDiskCatalogFrom(file) {
    if (!file) return null
    try {
      const info = await stat(file)
      if (!info.isFile() || info.size > CATALOG_MAX_BYTES) return null
      const parsed = JSON.parse(await readFile(file, 'utf8'))
      if (!Array.isArray(parsed) || parsed.length === 0) return null
      return { items: parsed, at: info.mtimeMs || now() }
    } catch {
      return null
    }
  }

  async function readDiskCatalog() {
    const primary = catalogFileOf(resolveCacheDir())
    const legacy = catalogFileOf(resolveLegacyDir())
    const fromPrimary = await readDiskCatalogFrom(primary)
    if (fromPrimary) return fromPrimary
    if (legacy && legacy !== primary) return readDiskCatalogFrom(legacy)
    return null
  }

  async function writeDiskCatalog(rawText) {
    const catalogFile = catalogFileOf(resolveCacheDir())
    if (!catalogFile) return
    await serializeCatalog(async () => {
      await writeFileAtomic(catalogFile, rawText, { ensureDir: true, fileMode: 0o600 })
    }).catch(() => {})
  }

  async function loadRawCatalog({ refresh = false, fetchImpl: overrideFetch } = {}) {
    const activeFetch = overrideFetch || fetchImpl
    const currentNow = now()
    if (!refresh && catalogCache && currentNow - catalogCache.at <= CATALOG_FRESH_MS) {
      return { items: catalogCache.items, cached: true }
    }

    let diskFallback = catalogCache
    if (!diskFallback) {
      diskFallback = await readDiskCatalog()
      if (diskFallback) catalogCache = diskFallback
    }
    if (!refresh && diskFallback && currentNow - diskFallback.at <= CATALOG_FRESH_MS) {
      return { items: diskFallback.items, cached: true }
    }

    if (!catalogPending) {
      catalogPending = (async () => {
        const bytes = await fetchWithFallback('data/pose-zh.json', {
          fetchImpl: activeFetch,
          bases,
          maxBytes: CATALOG_MAX_BYTES,
        })
        const text = bytes.toString('utf8')
        const parsed = JSON.parse(text)
        if (!Array.isArray(parsed) || parsed.length === 0) {
          throw Object.assign(new Error('姿势库索引格式无效'), { code: 'poses_upstream_failed' })
        }
        catalogCache = { items: parsed, at: now() }
        await writeDiskCatalog(text)
        return { items: parsed, cached: false }
      })().finally(() => {
        catalogPending = null
      })
    }

    try {
      return await catalogPending
    } catch (error) {
      if (diskFallback?.items?.length) {
        return { items: diskFallback.items, cached: true, stale: true }
      }
      throw error
    }
  }

  async function getCatalog({ sfw = true, refresh = false, fetchImpl: overrideFetch } = {}) {
    const {
      items,
      cached,
      stale = false,
    } = await loadRawCatalog({ refresh, fetchImpl: overrideFetch })
    return {
      ...groupPoses(items, { sfw }),
      cached,
      stale,
    }
  }

  async function getAsset({ id, kind, fetchImpl: overrideFetch } = {}) {
    if (!isValidPoseId(id)) {
      throw Object.assign(new Error('姿势 ID 格式无效'), { code: 'invalid_request', status: 400 })
    }
    const spec = POSE_ASSET_KINDS[kind]
    if (!spec) {
      throw Object.assign(new Error('姿势素材类型无效（仅支持 thumb / preview / depth）'), {
        code: 'invalid_request',
        status: 400,
      })
    }

    const activeCacheDir = resolveCacheDir()
    const legacyDir = resolveLegacyDir()
    const assetFile = activeCacheDir ? join(activeCacheDir, spec.cacheSubdir, `${id}${spec.ext}`) : ''
    const legacyAssetFile = legacyDir && legacyDir !== activeCacheDir
      ? join(legacyDir, spec.cacheSubdir, `${id}${spec.ext}`)
      : ''
    for (const candidate of [assetFile, legacyAssetFile].filter(Boolean)) {
      try {
        const info = await stat(candidate)
        if (info.isFile() && info.size > 0 && info.size <= ASSET_MAX_BYTES) {
          const buffer = await readFile(candidate)
          return { buffer, contentType: spec.contentType, cached: true }
        }
      } catch {
        // 缓存未命中，继续检查回退目录或回落上游拉取。
      }
    }

    const key = `${kind}:${id}`
    if (!pendingAssets.has(key)) {
      const task = (async () => {
        const buffer = await fetchWithFallback(spec.upstreamPath(id), {
          fetchImpl: overrideFetch || fetchImpl,
          bases,
          maxBytes: ASSET_MAX_BYTES,
        })
        if (assetFile) {
          await mkdir(dirname(assetFile), { recursive: true }).catch(() => {})
          await writeFileAtomic(assetFile, buffer, { ensureDir: true, fileMode: 0o600 }).catch(
            () => {},
          )
        }
        return { buffer, contentType: spec.contentType, cached: false }
      })().finally(() => {
        pendingAssets.delete(key)
      })
      pendingAssets.set(key, task)
    }

    return pendingAssets.get(key)
  }

  async function warmupFeatured({
    limit = 16,
    signal,
    shouldYield = () => false,
    onProgress = null,
    fetchImpl: overrideFetch,
  } = {}) {
    if (signal?.aborted || shouldYield()) return { warmed: 0, total: 0, paused: true }
    const catalog = await getCatalog({ sfw: true, fetchImpl: overrideFetch })
    const targets = (catalog.groups || [])
      .map((group) => group.defaultId)
      .filter((id) => isValidPoseId(id))
      .slice(0, Math.max(1, Number(limit) || 16))
    let warmed = 0
    for (let i = 0; i < targets.length; i += 1) {
      if (signal?.aborted || shouldYield()) {
        return { warmed, total: targets.length, paused: true }
      }
      const id = targets[i]
      try {
        await getAsset({ id, kind: 'thumb', fetchImpl: overrideFetch })
        warmed += 1
      } catch {
        // 单张失败不阻塞其余精选姿势预热。
      }
      onProgress?.(i + 1, targets.length)
    }
    return { warmed, total: targets.length, paused: false }
  }

  return {
    getCatalog,
    getAsset,
    warmupFeatured,
    clearMemoryCache() {
      catalogCache = null
    },
  }
}

const ROOT_DIR = dirname(dirname(fileURLToPath(import.meta.url)))

function isWebpBuffer(buffer) {
  return (
    Buffer.isBuffer(buffer) &&
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  )
}

function convertWebpWithPython(pythonBin, webpBuffer) {
  return new Promise((resolve) => {
    const child = execFile(
      pythonBin,
      [
        '-c',
        'import io,sys; from PIL import Image; im=Image.open(io.BytesIO(sys.stdin.buffer.read())); buf=io.BytesIO(); im.save(buf,"PNG"); sys.stdout.buffer.write(buf.getvalue())',
      ],
      { encoding: 'buffer', maxBuffer: 24 * 1024 * 1024, timeout: 15000, windowsHide: true },
      (error, stdout) => {
        if (error || !Buffer.isBuffer(stdout) || parseImageHeader(stdout)?.format !== 'png') {
          resolve(null)
          return
        }
        resolve(stdout)
      },
    )
    child.stdin?.end(webpBuffer)
  })
}

async function convertWebpWithElectron(webpBuffer, injectedNativeImage = null) {
  let nativeImage = injectedNativeImage
  if (!nativeImage && process.versions?.electron) {
    try {
      const mod = await import('electron')
      nativeImage = mod?.nativeImage ?? mod?.default?.nativeImage ?? null
    } catch {
      nativeImage = null
    }
  }
  if (!nativeImage || typeof nativeImage.createFromBuffer !== 'function') return null
  try {
    const img = nativeImage.createFromBuffer(webpBuffer)
    if (!img || img.isEmpty?.()) return null
    const pngBuffer = img.toPNG()
    return Buffer.isBuffer(pngBuffer) && parseImageHeader(pngBuffer)?.format === 'png' ? pngBuffer : null
  } catch {
    return null
  }
}

/**
 * 将姿势库深度图字节归一化为 ControlNet validator 接受的 PNG/JPEG base64。
 * 若上游返回 PNG/JPEG 直接编码；若返回 WebP，则优先通过 Electron nativeImage 转 PNG，
 * 不可用时再回退本机 Python Pillow 转码。
 */
export async function normalizePoseDepthBase64(buffer, options = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { ok: false, message: '姿势深度图为空' }
  }
  const header = parseImageHeader(buffer)
  if (header?.format === 'png' || header?.format === 'jpeg') {
    return { ok: true, base64: buffer.toString('base64') }
  }
  if (!isWebpBuffer(buffer)) {
    return { ok: false, message: '姿势深度图格式不受支持（需 PNG / JPEG / WebP）' }
  }
  const electronPng = await convertWebpWithElectron(buffer, options?.nativeImage ?? null)
  if (electronPng) {
    return { ok: true, base64: electronPng.toString('base64') }
  }
  const candidates = []
  if (typeof process.env.AIGC_PYTHON_BIN === 'string' && process.env.AIGC_PYTHON_BIN.trim()) {
    candidates.push(process.env.AIGC_PYTHON_BIN.trim())
  }
  const venvWin = join(ROOT_DIR, '.venv', 'Scripts', 'python.exe')
  if (existsSync(venvWin)) candidates.push(venvWin)
  const venvUnix = join(ROOT_DIR, '.venv', 'bin', 'python')
  if (existsSync(venvUnix)) candidates.push(venvUnix)
  candidates.push('python')
  for (const bin of candidates) {
    const pngBuffer = await convertWebpWithPython(bin, buffer)
    if (pngBuffer) {
      return { ok: true, base64: pngBuffer.toString('base64') }
    }
  }
  return { ok: false, message: '姿势深度图是 WebP 格式，本机缺少 Python Pillow 转码能力，无法转为 PNG' }
}

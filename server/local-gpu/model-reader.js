/**
 * 多源自定义底模读卡器（Civitai / Civitai.red / HuggingFace / hf-mirror / ModelScope / 本地磁盘原地读头）。
 *
 * 安全与工程红线：
 *  1. 格式安全门禁：严格拒绝 `.ckpt` / `.pt` / `.pth` / `.bin` / `.pkl`（Pickle 反序列化风险），
 *     仅允许 `.safetensors` 与 `.gguf`。
 *  2. 扫描门禁：Civitai 返回的 `pickleScanResult` / `virusScanResult` 必须为 `'Success'`（若存在该字段）。
 *  3. 零全量下载：HF / ModelScope 远程文件通过 HTTP `Range: bytes=0-65535` 读取文件头与总字节数；
 *     本地磁盘文件直接原地读头，绝不拷贝 6–24GB 权重。
 */

import { open, stat } from 'node:fs/promises'
import { basename, resolve } from 'node:path'

import {
  classifyBaseModelFamily,
  detectSafeModelFormat,
  isUnsafeModelExtension,
  parseBaseModelUrl,
} from '../../shared/custom-models.js'

const DEFAULT_TIMEOUT_MS = 10000
const HEADER_READ_BYTES = 65536

function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms)
  }
  return undefined
}

function makeError(code, message, status = 400, extra = {}) {
  return Object.assign(new Error(message), { code, status, ...extra })
}

function parseContentRangeTotal(headerValue) {
  const match = String(headerValue || '').match(/\/(\d+)\s*$/)
  if (!match) return 0
  const n = Number(match[1])
  return Number.isFinite(n) && n > 0 ? n : 0
}

/** 从 `.safetensors` 头部 buffer（至少 8 字节）解析 JSON 元数据与张量键名列表。 */
export function parseSafetensorsHeaderBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) return null
  const headerLenBig = buffer.readBigUInt64LE(0)
  if (headerLenBig <= 0n || headerLenBig > 64n * 1024n * 1024n) return null
  const headerLen = Number(headerLenBig)
  const sliceEnd = Math.min(buffer.length, 8 + headerLen)
  const jsonText = buffer.subarray(8, sliceEnd).toString('utf8')
  try {
    const parsed = JSON.parse(jsonText)
    if (!parsed || typeof parsed !== 'object') return null
    return {
      metadata: parsed.__metadata__ && typeof parsed.__metadata__ === 'object' ? parsed.__metadata__ : {},
      tensorKeys: Object.keys(parsed).filter((k) => k !== '__metadata__').slice(0, 60),
    }
  } catch {
    // 若 64KB 截断了完整 JSON，尝试用正则提取 __metadata__ 与部分键名做架构推断
    const keys = []
    const keyRe = /"([^"]{3,120})"\s*:\s*\{/g
    let match
    while ((match = keyRe.exec(jsonText)) !== null && keys.length < 60) {
      if (match[1] !== '__metadata__') keys.push(match[1])
    }
    return keys.length > 0 ? { metadata: {}, tensorKeys: keys } : null
  }
}

/** 从 GGUF 头部 buffer 校验魔数并提取可读字符串线索（如 `general.architecture` / `general.name`）。 */
export function parseGgufHeaderBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 16) return null
  if (buffer.subarray(0, 4).toString('ascii') !== 'GGUF') return null
  const version = buffer.readUInt32LE(4)
  if (version < 1 || version > 10) return null
  const ascii = buffer.subarray(0, Math.min(buffer.length, 16384)).toString('latin1')
  return { version, hints: ascii }
}

/** 根据文件头元数据、张量键名与文件名推断模型架构原型。 */
export function inferArchetypeFromHeader({ fileName = '', metadata = {}, tensorKeys = [], ggufHints = '' } = {}) {
  const joined = [
    fileName,
    metadata['modelspec.architecture'],
    metadata.ss_base_model_version,
    metadata.architecture,
    ...tensorKeys,
    ggufHints,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()

  if (/\bsd[\s._-]*3(?:\.5)?\b|sd3\.5|sd35|stable[-_ ]diffusion[-_ ]3|mmdit/i.test(joined)) {
    return {
      archetype: 'sd35',
      subtype: 'SD 3 / 3.5',
      unsupported: true,
      warning:
        '检测到 SD 3 / 3.5（MMDiT + T5-XXL + 16 通道 VAE）权重特征，与当前 SDXL / FLUX.2 管线不兼容，暂不支持导入。',
    }
  }
  if (
    /\bsd[\s._-]*1(?:\.5)?\b|sd1\.5|sd15|sd_v1|stable[-_ ]diffusion[-_ ]v?1|\bsd[\s._-]*2(?:\.1)?\b|sd2\.1|sd21/i.test(
      joined,
    )
  ) {
    return {
      archetype: 'sd15',
      subtype: 'SD 1.5 / 2.x',
      unsupported: true,
      warning:
        '检测到 SD 1.5 / 2.x（单 CLIP-L + 512 基线 UNet）权重特征，与当前 SDXL / FLUX.2 管线不兼容，暂不支持导入。',
    }
  }
  if (/wan\s*2\.?2|wan22|wan_i2v|blocks\.\d+\.cross_attn\.k_img/.test(joined)) {
    return { archetype: 'wan22', subtype: 'Wan 2.2', warning: '' }
  }
  if (/z-?image|z_image|cap_embedder/.test(joined)) {
    return { archetype: 'z-image', subtype: 'Z-Image', warning: '' }
  }
  if (/qwen[-_]?image|qwen_image/.test(joined)) {
    return { archetype: 'qwen', subtype: 'Qwen-Image', warning: '' }
  }
  if (/chroma/.test(joined)) {
    return { archetype: 'chroma', subtype: 'Chroma', warning: '' }
  }
  if (/\bflux[\s._-]*2\b|flux2/.test(joined)) {
    return { archetype: 'flux2', subtype: 'FLUX.2', warning: '' }
  }
  if (/\bflux[\s._-]*1\b|flux1|guidance_in\.weight/.test(joined)) {
    return {
      archetype: 'flux1',
      subtype: 'FLUX.1',
      unsupported: true,
      warning: '检测到 FLUX.1 权重特征，与当前 FLUX.2（Qwen3-4B + FLUX.2 VAE）不兼容。',
    }
  }
  if (/illustrious/.test(joined)) return { archetype: 'sdxl', subtype: 'Illustrious', warning: '' }
  if (/pony/.test(joined)) return { archetype: 'sdxl', subtype: 'Pony', warning: '' }
  if (/noobai/.test(joined)) return { archetype: 'sdxl', subtype: 'NoobAI', warning: '' }
  const hasSdxlMarkers =
    /sdxl|sd_xl|conditioner\.embedders\.1|text_encoder_2|label_emb\.|add_embedding\./.test(joined)
  if (hasSdxlMarkers) {
    return { archetype: 'sdxl', subtype: 'SDXL', warning: '' }
  }
  if (/model\.diffusion_model\.input_blocks|cond_stage_model\./.test(joined)) {
    return {
      archetype: 'sd15',
      subtype: 'SD 1.x',
      unsupported: true,
      warning:
        '检测到传统 SD 1.x / 2.x 单 UNet 结构（缺少 SDXL 双文本编码器与 label_emb 标记），与当前 SDXL / FLUX.2 管线不兼容，暂不支持导入。',
    }
  }
  if (/\bflux\b|double_blocks|single_blocks|img_in\.weight/.test(joined)) {
    return {
      archetype: 'flux2',
      subtype: 'FLUX',
      warning: '检测到 FLUX 类双/单流 DiT 结构，但无法区分 FLUX.1 与 FLUX.2，请确认后再保存。',
    }
  }
  if (/\bflux\b|double_blocks|single_blocks|img_in\.weight/.test(joined)) {
    return {
      archetype: 'flux2',
      subtype: 'FLUX',
      warning: '检测到 FLUX 类双/单流 DiT 结构，但无法区分 FLUX.1 与 FLUX.2，请确认后再保存。',
    }
  }
  return {
    archetype: 'sdxl',
    subtype: '',
    warning: '未能从文件头识别模型架构，请在保存前手动确认下方「模型架构」。',
  }
}

function slugId(prefix, raw) {
  const clean = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return `${prefix}-${clean || Date.now().toString(36)}`
}

/**
 * 原地读取本地磁盘模型文件头（`.safetensors` / `.gguf`），零拷贝生成预览卡片。
 */
export async function inspectLocalModelFile(rawPath) {
  const filePath = resolve(String(rawPath || '').trim())
  if (!filePath) throw makeError('invalid_request', '请提供本地模型文件路径', 400)
  if (isUnsafeModelExtension(filePath)) {
    throw makeError('unsafe_model_format', '出于安全考虑，不支持加载 .ckpt / .pt / .bin 等 Pickle 格式权重，请使用 .safetensors 或 .gguf', 400)
  }
  const format = detectSafeModelFormat(filePath)
  if (!format) {
    throw makeError('unsafe_model_format', '仅支持 .safetensors 或 .gguf 格式的本地模型文件', 400)
  }

  let fileStat
  try {
    fileStat = await stat(filePath)
  } catch {
    throw makeError('model_file_missing', `本地模型文件不存在：${filePath}`, 404)
  }
  if (!fileStat.isFile()) {
    throw makeError('invalid_request', `路径不是有效文件：${filePath}`, 400)
  }

  const handle = await open(filePath, 'r')
  let buf
  try {
    const readSize = Math.min(HEADER_READ_BYTES, fileStat.size)
    buf = Buffer.alloc(readSize)
    await handle.read(buf, 0, readSize, 0)
  } finally {
    await handle.close()
  }

  const fileName = basename(filePath)
  let inferred
  if (format === 'gguf') {
    const gguf = parseGgufHeaderBuffer(buf)
    if (!gguf) {
      throw makeError('unsafe_model_format', 'GGUF 文件头损坏或魔数校验失败', 400)
    }
    inferred = inferArchetypeFromHeader({ fileName, ggufHints: gguf.hints })
  } else {
    const st = parseSafetensorsHeaderBuffer(buf)
    if (!st) {
      throw makeError('unsafe_model_format', 'SafeTensors 文件头损坏或格式无效', 400)
    }
    inferred = inferArchetypeFromHeader({
      fileName,
      metadata: st.metadata,
      tensorKeys: st.tensorKeys,
    })
  }

  if (inferred.unsupported) {
    throw makeError('unsupported_architecture', inferred.warning, 400)
  }

  const displayName = fileName.replace(/\.(safetensors|gguf)$/i, '')
  return {
    id: slugId('local', displayName),
    name: displayName,
    archetype: inferred.archetype,
    subtype: inferred.subtype,
    sourceType: 'local',
    storageMode: 'reference',
    format,
    localPath: filePath,
    fileName,
    sourceUrl: '',
    downloadUrl: '',
    sha256: '',
    sizeBytes: fileStat.size,
    baseModel: inferred.subtype || inferred.archetype.toUpperCase(),
    triggers: [],
    previewUrl: '',
    ...(inferred.warning ? { warning: inferred.warning } : {}),
  }
}

async function fetchJsonWithRetry(url, { fetchImpl = fetch, headers = {}, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: { Accept: 'application/json', ...headers },
    signal: timeoutSignal(timeoutMs),
  })
  if (!response.ok) {
    const retryAfter = response.headers?.get?.('retry-after') || ''
    return { ok: false, status: response.status, retryAfter }
  }
  const data = await response.json().catch(() => null)
  if (!data || typeof data !== 'object') return { ok: false, status: response.status }
  return { ok: true, status: response.status, data }
}

function mapCivitaiAuthError(status, hasKey, retryAfter) {
  if (status === 429) {
    const sec = Number(retryAfter) > 0 ? Math.ceil(Number(retryAfter)) : 30
    return makeError('api_rate_limited', `Civitai 请求过于频繁，请等待 ${sec} 秒后重试`, 429)
  }
  if (status === 401 || (status === 403 && !hasKey)) {
    return makeError('auth_required', '该模型需要 Civitai 登录鉴权，请在设置中填入 Civitai API Key 后重试', status)
  }
  if (status === 403) {
    return makeError('auth_required', '该模型可能处于 Early Access 或受访问限制，当前 Civitai API Key 无权访问', 403)
  }
  return makeError('not_found', `Civitai 请求失败（HTTP ${status}）`, status >= 400 ? status : 400)
}

function pickSafeCivitaiFile(files = []) {
  if (!Array.isArray(files) || files.length === 0) return null
  const modelFiles = files.filter((f) => f && (f.type === 'Model' || !f.type))
  const pool = modelFiles.length > 0 ? modelFiles : files
  const safe = pool.find((f) => {
    const name = String(f.name || '')
    const fmt = String(f.metadata?.format || '').toLowerCase()
    return fmt === 'safetensor' || fmt === 'gguf' || detectSafeModelFormat(name)
  })
  if (safe) return safe
  const first = pool[0]
  if (first && (isUnsafeModelExtension(first.name) || /pickle/i.test(String(first.metadata?.format || '')))) {
    throw makeError('unsafe_model_format', '该 Civitai 模型仅提供 Pickle (.ckpt/.pt) 格式，存在安全风险，已拒绝导入', 400)
  }
  return null
}

async function inspectCivitaiBaseModel(parsed, { fetchImpl = fetch, civitaiApiKey = '', timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const key = String(civitaiApiKey || '').trim()
  const headers = key ? { Authorization: `Bearer ${key}` } : {}
  const origins = parsed.origin.endsWith('civitai.red')
    ? ['https://civitai.red', 'https://civitai.com']
    : ['https://civitai.com', 'https://civitai.red']

  let version = null
  let model = null
  let matchedOrigin = parsed.origin
  let lastFail = null

  for (const origin of origins) {
    if (parsed.versionId) {
      const res = await fetchJsonWithRetry(`${origin}/api/v1/model-versions/${parsed.versionId}`, {
        fetchImpl,
        headers,
        timeoutMs,
      })
      if (res.ok) {
        version = res.data
        matchedOrigin = origin
        if (version.modelId) {
          const modelRes = await fetchJsonWithRetry(`${origin}/api/v1/models/${version.modelId}`, {
            fetchImpl,
            headers,
            timeoutMs,
          })
          if (modelRes.ok) model = modelRes.data
        }
        break
      }
      if (!lastFail || res.status === 401 || res.status === 403 || res.status === 429) {
        lastFail = res
      }
      if (res.status === 429) break
    } else if (parsed.modelId) {
      const res = await fetchJsonWithRetry(`${origin}/api/v1/models/${parsed.modelId}`, {
        fetchImpl,
        headers,
        timeoutMs,
      })
      if (res.ok) {
        model = res.data
        matchedOrigin = origin
        const versions = Array.isArray(model.modelVersions) ? model.modelVersions : []
        version = parsed.versionId
          ? versions.find((v) => String(v.id) === String(parsed.versionId)) ?? versions[0]
          : versions[0]
        if (version) break
      }
      if (!lastFail || res.status === 401 || res.status === 403 || res.status === 429) {
        lastFail = res
      }
      if (res.status === 429) break
    }
  }

  if (!version) {
    if (lastFail && lastFail.status) throw mapCivitaiAuthError(lastFail.status, Boolean(key), lastFail.retryAfter)
    throw makeError('not_found', '未找到对应的 Civitai 模型版本', 404)
  }

  const modelType = String(model?.type || version.model?.type || '').trim()
  if (modelType && modelType.toLowerCase() !== 'checkpoint') {
    const message = /lora|locon|dora/i.test(modelType)
      ? '检测到这是 LoRA 权重，不是完整底模（Checkpoint）。请前往左侧风格面板的「LoRA 选择器」导入。'
      : `该 Civitai 资源类型为「${modelType}」，自定义底模仅支持 Checkpoint。`
    throw makeError('invalid_model_type', message, 400)
  }

  const file = pickSafeCivitaiFile(version.files)
  if (!file) {
    throw makeError('unsafe_model_format', '未找到可用的 SafeTensor 或 GGUF 模型文件', 400)
  }
  const pickleScan = String(file.pickleScanResult || '').trim()
  const virusScan = String(file.virusScanResult || '').trim()
  if ((pickleScan && pickleScan.toLowerCase() !== 'success') || (virusScan && virusScan.toLowerCase() !== 'success')) {
    throw makeError(
      'model_scan_failed',
      `该模型文件未通过 Civitai 安全扫描（Pickle: ${pickleScan || '未知'}, Virus: ${virusScan || '未知'}），已拦截`,
      400,
    )
  }

  const format = detectSafeModelFormat(file.name) || (String(file.metadata?.format || '').toLowerCase() === 'gguf' ? 'gguf' : 'safetensors')
  const baseModel = String(version.baseModel || model?.baseModel || '').trim()
  const classified = classifyBaseModelFamily(baseModel)
  if (!classified.supported) {
    throw makeError('unsupported_architecture', classified.reason, 400)
  }
  const modelName = String(model?.name || version.model?.name || version.name || file.name || '').trim()
  const versionName = String(version.name || '').trim()
  const displayName = versionName && !modelName.includes(versionName)
    ? `${modelName} (${versionName})`
    : modelName || `Civitai ${version.id}`
  const previewImg = Array.isArray(version.images)
    ? version.images.find((img) => img?.url && img.type !== 'video')?.url || ''
    : ''
  const sizeBytes = Number(file.sizeKB) > 0 ? Math.round(Number(file.sizeKB) * 1024) : 0
  const sha256 = String(file.hashes?.SHA256 || '').trim().toLowerCase()
  const downloadUrl = String(file.downloadUrl || `${matchedOrigin}/api/download/models/${version.id}`).trim()

  return {
    id: slugId('civitai', `${version.id}-${file.name || modelName}`),
    name: displayName,
    archetype: classified.archetype,
    subtype: classified.subtype,
    sourceType: 'civitai',
    storageMode: 'managed',
    format,
    localPath: '',
    fileName: String(file.name || `${slugId('civitai', String(version.id))}.${format}`),
    sourceUrl: parsed.url,
    downloadUrl,
    sha256,
    sizeBytes,
    baseModel,
    triggers: Array.isArray(version.trainedWords) ? version.trainedWords.filter(Boolean) : [],
    previewUrl: previewImg,
    scanStatus: { pickleScan: pickleScan || 'Success', virusScan: virusScan || 'Success' },
  }
}

async function probeRemoteHeader(url, { fetchImpl = fetch, headers = {}, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: {
      Range: `bytes=0-${HEADER_READ_BYTES - 1}`,
      ...headers,
    },
    signal: timeoutSignal(timeoutMs),
  })
  if (response.status === 401 || response.status === 403) {
    throw makeError('auth_required', `访问该模型文件需要鉴权（HTTP ${response.status}），请在设置中检查 Token`, response.status)
  }
  if (!response.ok) {
    throw makeError('not_found', `无法读取远程模型文件头（HTTP ${response.status}）`, response.status)
  }
  const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase()
  if (contentType.includes('text/html')) {
    throw makeError('auth_required', '远程链接返回了网页而非模型二进制文件，可能需要登录或检查直链地址', 403)
  }
  const totalBytes = parseContentRangeTotal(response.headers?.get?.('content-range'))
    || Number(response.headers?.get?.('content-length') || 0)
  const ab = await response.arrayBuffer()
  return {
    buffer: Buffer.from(ab),
    totalBytes: Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : 0,
  }
}

async function inspectRemoteDirectFile(parsed, { fetchImpl = fetch, hfToken = '', timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const fileName = basename(parsed.file || parsed.url.split('?')[0])
  if (isUnsafeModelExtension(fileName)) {
    throw makeError('unsafe_model_format', '出于安全考虑，不支持导入 .ckpt / .pt / .bin 等 Pickle 格式权重，请使用 .safetensors 或 .gguf', 400)
  }
  const format = detectSafeModelFormat(fileName)
  if (!format) {
    throw makeError('unsafe_model_format', '仅支持 .safetensors 或 .gguf 格式的模型文件链接', 400)
  }
  const headers = parsed.provider === 'huggingface' && hfToken
    ? { Authorization: `Bearer ${hfToken}` }
    : {}

  const { buffer, totalBytes } = await probeRemoteHeader(parsed.url, { fetchImpl, headers, timeoutMs })
  let inferred
  if (format === 'gguf') {
    const gguf = parseGgufHeaderBuffer(buffer)
    inferred = gguf
      ? inferArchetypeFromHeader({ fileName, ggufHints: gguf.hints })
      : inferArchetypeFromHeader({ fileName })
  } else {
    const st = parseSafetensorsHeaderBuffer(buffer)
    inferred = st
      ? inferArchetypeFromHeader({ fileName, metadata: st.metadata, tensorKeys: st.tensorKeys })
      : inferArchetypeFromHeader({ fileName })
  }

  if (inferred.unsupported) {
    throw makeError('unsupported_architecture', inferred.warning, 400)
  }

  const displayName = fileName.replace(/\.(safetensors|gguf)$/i, '')
  return {
    id: slugId(parsed.provider === 'modelscope' ? 'ms' : 'hf', `${parsed.repo || ''}-${displayName}`),
    name: displayName,
    archetype: inferred.archetype,
    subtype: inferred.subtype,
    sourceType: parsed.provider,
    storageMode: 'managed',
    format,
    localPath: '',
    fileName,
    sourceUrl: parsed.url,
    downloadUrl: parsed.url,
    sha256: '',
    sizeBytes: totalBytes,
    baseModel: inferred.subtype || inferred.archetype.toUpperCase(),
    triggers: [],
    previewUrl: '',
    ...(inferred.warning ? { warning: inferred.warning } : {}),
  }
}

async function inspectHfRepo(parsed, { fetchImpl = fetch, hfToken = '', timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const headers = hfToken ? { Authorization: `Bearer ${hfToken}` } : {}
  const treeUrl = `${parsed.origin}/api/models/${parsed.repo}/tree/${parsed.revision || 'main'}?recursive=1`
  const res = await fetchJsonWithRetry(treeUrl, { fetchImpl, headers, timeoutMs })
  if (!res.ok || !Array.isArray(res.data)) {
    throw makeError('not_found', `无法获取 HuggingFace 仓库文件列表（HTTP ${res.status || 404}）`, res.status || 404)
  }
  const candidates = res.data
    .filter((entry) => entry?.type === 'file' && detectSafeModelFormat(entry.path))
    .map((entry) => ({
      path: entry.path,
      format: detectSafeModelFormat(entry.path),
      sizeBytes: Number(entry.size || entry.lfs?.size || 0),
      sha256: String(entry.lfs?.oid || '').toLowerCase(),
      url: `${parsed.origin}/${parsed.repo}/resolve/${parsed.revision || 'main'}/${entry.path}`,
    }))
  if (candidates.length === 0) {
    throw makeError('unsafe_model_format', '该仓库中未发现 .safetensors 或 .gguf 权重文件', 400)
  }
  const picked = candidates.find((c) => !/vae|clip|text_encoder|t5|lora/i.test(c.path)) ?? candidates[0]
  const card = await inspectRemoteDirectFile(
    { ...parsed, file: picked.path, url: picked.url },
    { fetchImpl, hfToken, timeoutMs },
  )
  return {
    ...card,
    ...(picked.sha256 ? { sha256: picked.sha256 } : {}),
    ...(picked.sizeBytes > 0 ? { sizeBytes: picked.sizeBytes } : {}),
    candidates: candidates.map((c) => ({
      path: c.path,
      format: c.format,
      sizeBytes: c.sizeBytes,
      sha256: c.sha256,
      url: c.url,
    })),
  }
}

/**
 * 统一入口：识别并读取远程底模链接或本地磁盘文件路径。
 *
 * @param {{ url?: string, path?: string }} input
 * @param {{ fetchImpl?: Function, civitaiApiKey?: string, hfToken?: string, timeoutMs?: number }} [options]
 */
export async function inspectCustomBaseModel(input = {}, options = {}) {
  const localPath = String(input.path || '').trim()
  if (localPath) {
    return inspectLocalModelFile(localPath)
  }
  const rawUrl = String(input.url || '').trim()
  if (!rawUrl) {
    throw makeError('invalid_request', '请提供模型链接（Civitai / HuggingFace / ModelScope）或本地文件路径', 400)
  }
  const parsed = parseBaseModelUrl(rawUrl)
  if (!parsed) {
    throw makeError('invalid_request', '仅支持 Civitai（.com/.red）、HuggingFace（含 hf-mirror）或 ModelScope 链接', 400)
  }
  if (parsed.provider === 'civitai') {
    return inspectCivitaiBaseModel(parsed, options)
  }
  if (parsed.provider === 'huggingface') {
    if (parsed.file) return inspectRemoteDirectFile(parsed, options)
    return inspectHfRepo(parsed, options)
  }
  if (parsed.provider === 'modelscope') {
    if (parsed.file) return inspectRemoteDirectFile(parsed, options)
    throw makeError('invalid_request', '请提供 ModelScope 具体权重文件链接（含 /resolve/.../*.safetensors 或 .gguf）', 400)
  }
  throw makeError('invalid_request', '不支持的模型来源', 400)
}

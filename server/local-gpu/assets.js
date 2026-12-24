import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { rename, rm, stat } from 'node:fs/promises'

import { httpStream } from '../net-stream.js'

const HF_OFFICIAL_HOST = 'huggingface.co'
const HF_MIRROR_HOST = 'hf-mirror.com'
const PARALLEL_THRESHOLD_BYTES = 16 * 1024 * 1024

export function resolveAssetDownloadUrls(rawUrl, modelSource = 'huggingface') {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.hostname !== HF_OFFICIAL_HOST && parsed.hostname !== HF_MIRROR_HOST) {
      return { primaryUrl: rawUrl, fallbackUrls: [] }
    }
    const official = new URL(rawUrl)
    official.hostname = HF_OFFICIAL_HOST
    const mirror = new URL(rawUrl)
    mirror.hostname = HF_MIRROR_HOST
    if (String(modelSource).trim().toLowerCase() === 'hf-mirror') {
      return { primaryUrl: mirror.toString(), fallbackUrls: [official.toString()] }
    }
    return { primaryUrl: official.toString(), fallbackUrls: [mirror.toString()] }
  } catch {
    return { primaryUrl: rawUrl, fallbackUrls: [] }
  }
}

function hfAuthHeaderFor(url, hfToken) {
  if (!hfToken) return {}
  try {
    const host = new URL(url).hostname
    if (host === HF_OFFICIAL_HOST || host === HF_MIRROR_HOST) {
      return { Authorization: `Bearer ${hfToken}` }
    }
  } catch {}
  return {}
}

export async function fileBytes(path) {
  const info = await stat(path).catch(() => null)
  return info?.isFile() ? info.size : 0
}

export async function validAsset(path, asset, signal) {
  signal?.throwIfAborted()
  if (await fileBytes(path) !== asset.bytes) return false
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk)
  return hash.digest('hex') === asset.sha256
}

export async function prepareAsset(asset, path, {
  signal,
  onProgress,
  download = httpStream,
  hfToken = '',
  modelSource = 'huggingface',
  onSourceSwitch,
  onSlow,
} = {}) {
  if (await validAsset(path, asset, signal)) {
    onProgress?.(asset.bytes)
    return
  }
  const partial = `${path}.part`
  const partsMeta = `${partial}.parts.json`
  const partialBytes = await fileBytes(partial)
  if (partialBytes >= asset.bytes) {
    if (await validAsset(partial, asset, signal)) {
      signal?.throwIfAborted()
      await rename(partial, path)
      await rm(partsMeta, { force: true }).catch(() => {})
      onProgress?.(asset.bytes)
      return
    }
    await rm(partial, { force: true })
    await rm(partsMeta, { force: true }).catch(() => {})
  }
  onProgress?.(partialBytes < asset.bytes ? partialBytes : 0)
  const { primaryUrl, fallbackUrls } = resolveAssetDownloadUrls(asset.url, modelSource)
  const authHeaders = hfAuthHeaderFor(primaryUrl, hfToken)
  const receipt = await download(null, primaryUrl, {
    destPath: partial,
    resume: true,
    ...(Object.keys(authHeaders).length > 0 ? { headers: authHeaders } : {}),
    ...(hfToken ? { headerResolver: (url) => hfAuthHeaderFor(url, hfToken) } : {}),
    ...(fallbackUrls.length > 0 ? { fallbackUrls } : {}),
    concurrency: asset.bytes >= PARALLEL_THRESHOLD_BYTES ? 6 : 1,
    maxBytes: asset.bytes,
    timeoutMs: 4 * 60 * 60 * 1000,
    signal,
    onProgress,
    onSourceSwitch,
    onSlow,
  })
  if (receipt.bytes !== asset.bytes) {
    throw Object.assign(new Error('下载不完整，请重试以继续下载。'), { code: 'download_incomplete' })
  }
  if (receipt.sha256 !== asset.sha256) {
    await rm(partial, { force: true })
    await rm(partsMeta, { force: true }).catch(() => {})
    throw Object.assign(new Error('下载文件校验失败，请重试。'), { code: 'sha256_mismatch' })
  }
  signal?.throwIfAborted()
  await rename(partial, path)
  await rm(partsMeta, { force: true }).catch(() => {})
}

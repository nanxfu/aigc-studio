/**
 * SDXL ControlNet Union ProMax 的按需准备器。
 *
 * 单份权重服务项目内全部 SDXL 预设，存放在 `<modelsDir>/controlnet/`；下载后按
 * 固定字节数与 SHA-256 校验。权重较大（约 2.34 GiB），因此校验成功后按
 * `size + mtime` 记住结果，后续请求只做 stat，避免每个任务重复读 2.5GB。
 *
 * @module server/local-gpu/controlnet
 */

import { mkdir, stat } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

import { localGpuControlNetOf } from '../../shared/local-gpu-assets.js'
import { httpStream } from '../net-stream.js'
import { prepareAsset, validAsset } from './assets.js'

const verified = new Map()
const inflight = new Map()
const engineChecks = new Map()
const execFileAsync = promisify(execFile)

/** Combined conditioning is advertised only by the audited engine binary. */
export async function localControlImg2imgEngineReady(serverPath) {
  const info = await stat(serverPath || '').catch(() => null)
  if (!info?.isFile()) return false
  const key = `${serverPath}:${fileSignature(info)}`
  if (!engineChecks.has(key)) {
    const check = execFileAsync(serverPath, ['--help'], { windowsHide: true, timeout: 5000, maxBuffer: 256 * 1024 })
      .then(({ stdout, stderr }) => /commit da1c031\b/.test(`${stdout}\n${stderr}`))
      .catch(() => false)
    engineChecks.clear()
    engineChecks.set(key, check)
  }
  return engineChecks.get(key)
}

function fileSignature(info) {
  return `${Number(info?.size) || 0}:${Number(info?.mtimeMs) || 0}`
}

async function verifiedFile(path, asset, signal) {
  const info = await stat(path).catch(() => null)
  if (!info?.isFile() || info.size !== asset.bytes) return false
  const signature = `${asset.sha256}:${fileSignature(info)}`
  if (verified.get(path) === signature) return true
  const ok = await validAsset(path, asset, signal)
  if (ok) verified.set(path, signature)
  else verified.delete(path)
  return ok
}

/** 控制权重的默认缓存路径（与模型权重同目录，方便整体迁移 / 删除）。 */
export function localControlNetPathOf(modelsDir, asset = localGpuControlNetOf('sdxl')) {
  return modelsDir && asset ? join(modelsDir, 'controlnet', asset.file) : ''
}

/**
 * 确保指定预设可用的 ControlNet 权重已就绪。
 *
 * @returns {Promise<{path: string, asset: object|null, downloaded: boolean}>}
 *   `path` 为空表示当前预设不是 SDXL 或资产未登记。
 */
export async function ensureLocalControlNet(presetId, {
  modelsDir = '',
  variantId = '',
  download = httpStream,
  hfToken = '',
  modelSource = 'huggingface',
  signal = undefined,
  onProgress = undefined,
  log = null,
} = {}) {
  const asset = localGpuControlNetOf(presetId, variantId)
  const dir = typeof modelsDir === 'string' ? modelsDir.trim() : ''
  if (!asset || !dir) return { path: '', asset, downloaded: false }
  const destPath = localControlNetPathOf(dir, asset)
  const existingTask = inflight.get(destPath)
  if (existingTask) return existingTask

  const task = (async () => {
    if (await verifiedFile(destPath, asset, signal)) {
      return { path: destPath, asset, downloaded: false }
    }
    await mkdir(dirname(destPath), { recursive: true })
    let downloaded = false
    await prepareAsset(asset, destPath, {
      download: (client, url, options) => {
        downloaded = true
        log?.info?.(`local_gpu_controlnet_download id=${asset.id} file=${asset.file}`)
        return download(client, url, options)
      },
      hfToken,
      modelSource,
      signal,
      onProgress: typeof onProgress === 'function'
        ? (downloaded) => onProgress(downloaded, asset.bytes)
        : undefined,
    })
    const info = await stat(destPath)
    verified.set(destPath, `${asset.sha256}:${fileSignature(info)}`)
    return { path: destPath, asset, downloaded }
  })().finally(() => {
    if (inflight.get(destPath) === task) inflight.delete(destPath)
  })

  inflight.set(destPath, task)
  return task
}

/** 只读状态：不做网络请求，也不触发完整哈希（模型卡 / 设置页轮询用）。 */
export async function localControlNetState(presetId, { modelsDir = '', variantId = '' } = {}) {
  const asset = localGpuControlNetOf(presetId, variantId)
  const path = localControlNetPathOf(modelsDir, asset)
  if (!asset || !path) return { available: false, ready: false, path: '', bytes: 0, asset: null }
  const info = await stat(path).catch(() => null)
  return {
    available: true,
    ready: Boolean(info?.isFile() && info.size === asset.bytes),
    path,
    bytes: Number(info?.size) || 0,
    asset,
  }
}

export const __test = { verifiedFile }

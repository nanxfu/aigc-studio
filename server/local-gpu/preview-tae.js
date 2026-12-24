/**
 * 本机 GPU 高质量步进预览解码器（TAE）的按需准备器。
 *
 * 定位：
 *  - 纯预览增强资产（约 10 MB），按模型家族（sdxl / z-image / flux2）共享；
 *  - 存放在 `<modelsDir>/preview/<file>`，通过 `prepareAsset` 做精确字节与 SHA-256 校验；
 *  - 网络不可用或下载失败时仅记告警并返回空路径，调用方优雅降级为 `preview: 'proj'`，绝不阻塞生图。
 *
 * @module server/local-gpu/preview-tae
 */

import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { localGpuPreviewTaeOf } from '../../shared/local-gpu-assets.js'
import { resolveBundledAssetPath } from '../builtin-models.js'
import { httpStream } from '../net-stream.js'
import { prepareAsset, validAsset } from './assets.js'

const inflight = new Map()

/**
 * 确保指定模型家族（或 presetId）对应的轻量 TAE 预览解码器就绪。
 *
 * @param {string} loaderOrPresetId
 * @param {{
 *   modelsDir?: string,
 *   variantId?: string,
 *   download?: Function,
 *   hfToken?: string,
 *   signal?: AbortSignal,
 *   log?: object,
 * }} [options]
 * @returns {Promise<{ path: string, asset: object | null, downloaded: boolean }>}
 */
export async function ensureLocalPreviewTae(loaderOrPresetId, {
  modelsDir = '',
  variantId = '',
  download = httpStream,
  hfToken = '',
  modelSource = 'huggingface',
  signal = undefined,
  bundledDir = '',
  env = process.env,
  log = null,
} = {}) {
  const dir = typeof modelsDir === 'string' ? modelsDir.trim() : ''
  const asset = localGpuPreviewTaeOf(loaderOrPresetId, variantId)
  if (!asset) return { path: '', asset: null, downloaded: false }

  // 优先复用随包内置的只读 TAE 预览解码器（免联网、离线秒开）
  const bundled = resolveBundledAssetPath(['preview', asset.file], { env, bundledDir })
  if (bundled && await validAsset(bundled, asset, signal).catch(() => false)) {
    return { path: bundled, asset, downloaded: false, builtin: true }
  }
  if (!dir) return { path: '', asset: null, downloaded: false }

  const destPath = join(dir, 'preview', asset.file)
  const existing = inflight.get(destPath)
  if (existing) return existing

  const task = (async () => {
    try {
      await mkdir(dirname(destPath), { recursive: true })
      let downloaded = false
      await prepareAsset(asset, destPath, {
        download: (client, url, opts) => {
          downloaded = true
          log?.info?.(`local_gpu_preview_tae_download id=${asset.id} file=${asset.file}`)
          return download(client, url, opts)
        },
        hfToken,
        modelSource,
        signal,
      })
      return { path: destPath, asset, downloaded }
    } catch (error) {
      log?.warn?.(`本机 TAE 预览解码器准备失败（降级为 proj 预览）：${asset.id} ${String(error?.message ?? error).slice(0, 300)}`)
      return { path: '', asset, downloaded: false }
    }
  })().finally(() => {
    if (inflight.get(destPath) === task) inflight.delete(destPath)
  })

  inflight.set(destPath, task)
  return task
}

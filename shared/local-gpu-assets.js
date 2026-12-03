/**
 * 本机 GPU 资产查询入口。
 *
 * 权重清单的唯一来源是 `models/<id>/backends/sd-cpp.json` 与
 * `models/_shared/sd-cpp.json`，由 `tools/build-assets.mjs` 编译成
 * `shared/models.local-gpu.generated.js`；本文件只做适配与查询，不再维护第二份资产表。
 *
 * 渲染进程若要避免把下载 URL / SHA-256 打进前端包，应改读
 * `shared/models.ui.generated.js`（由 `shared/local-gpu-base.js` 提供同一套查询函数）。
 */

import {
  LOCAL_GPU_ENGINES,
  LOCAL_GPU_MODEL_ASSETS as GENERATED_MODEL_ASSETS,
  LOCAL_GPU_PREVIEW_TAE_ASSETS as GENERATED_PREVIEW_TAE_ASSETS,
  LOCAL_GPU_VARIANT_ASSETS as GENERATED_VARIANT_ASSETS,
} from './models.local-gpu.generated.js'
import { createLocalGpuApi, LOCAL_GPU_PRESET, localGpuModelKeyOf } from './local-gpu-base.js'
import { SDXL_CONTROLNET_UNION_PROMAX } from './controlnet-asset.js'

export { LOCAL_GPU_PRESET, localGpuModelKeyOf }

export const LOCAL_GPU_ENGINE_MARKER = 'engine.sha256'
export const LOCAL_GPU_ENGINE = LOCAL_GPU_ENGINES.vulkan
export const LOCAL_GPU_CUDA_ENGINE = LOCAL_GPU_ENGINES.cuda
export { LOCAL_GPU_ENGINES }

/** 同一权重文件在多个精度档之间保持对象身份一致（测试与缓存都依赖这一点）。 */
const frozenFiles = new Map()
function internFiles(asset) {
  if (!asset || !Array.isArray(asset.files)) return asset
  const files = asset.files.map((file) => {
    const key = `${file.file}\u0000${file.sha256}`
    const cached = frozenFiles.get(key)
    if (cached) return cached
    const frozen = Object.freeze({ ...file })
    frozenFiles.set(key, frozen)
    return frozen
  })
  return Object.freeze({ ...asset, files: Object.freeze(files) })
}

export const LOCAL_GPU_MODEL_ASSETS = Object.freeze(
  Object.fromEntries(Object.entries(GENERATED_MODEL_ASSETS).map(([key, asset]) => [key, internFiles(asset)])),
)
export const LOCAL_GPU_VARIANT_ASSETS = Object.freeze(
  Object.fromEntries(Object.entries(GENERATED_VARIANT_ASSETS).map(([key, asset]) => [key, internFiles(asset)])),
)
export const LOCAL_GPU_PREVIEW_TAE_ASSETS = Object.freeze(
  Object.fromEntries(Object.entries(GENERATED_PREVIEW_TAE_ASSETS).map(([key, asset]) => [key, Object.freeze({ ...asset })])),
)

/** 兼容旧调用：默认模型（RealVisXL）的权重文件表。 */
export const LOCAL_GPU_WEIGHTS = LOCAL_GPU_MODEL_ASSETS[LOCAL_GPU_PRESET].files

const api = createLocalGpuApi({
  modelAssets: LOCAL_GPU_MODEL_ASSETS,
  variantAssets: LOCAL_GPU_VARIANT_ASSETS,
  previewTae: LOCAL_GPU_PREVIEW_TAE_ASSETS,
})

export const localGpuAssetOf = api.localGpuAssetOf
export const localGpuModelStateOf = api.localGpuModelStateOf
export const localGpuAssetBytesOf = api.localGpuAssetBytesOf
export const localGpuAssetsForPreset = api.localGpuAssetsForPreset
export const localGpuAllModelAssets = api.localGpuAllModelAssets
export const localGpuReadyFilesOf = api.localGpuReadyFilesOf
export const localGpuNeededBytesOf = api.localGpuNeededBytesOf
export const localGpuDiskUsageBytesOf = api.localGpuDiskUsageBytesOf
export const localGpuPreviewTaeOf = api.localGpuPreviewTaeOf

export { SDXL_CONTROLNET_UNION_PROMAX }

/** SDXL 家族共享的 ControlNet Union 权重；非 SDXL 模型返回 null。 */
export function localGpuControlNetOf(loaderOrPresetId, variantId = '') {
  const key = typeof loaderOrPresetId === 'string' ? loaderOrPresetId.trim() : ''
  if (!key) return null
  const loader = localGpuAssetOf(key, variantId)?.loader || key
  return loader === 'sdxl' ? SDXL_CONTROLNET_UNION_PROMAX : null
}

export function localGpuEngineOf(backend = 'vulkan') {
  return LOCAL_GPU_ENGINES[backend === 'cuda' ? 'cuda' : 'vulkan']
}

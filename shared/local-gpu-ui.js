/**
 * 渲染进程的本机 GPU 资产查询入口（UI projection）。
 *
 * 数据来自 `models.ui.generated.js`：保留精度、体积、文件名与就绪判断所需字段，
 * **不含**下载 URL / SHA-256。Host 的下载与管理面继续用 `shared/local-gpu-assets.js`。
 */

import {
  LOCAL_GPU_UI_MODEL_ASSETS,
  LOCAL_GPU_UI_PREVIEW_TAE_ASSETS,
  LOCAL_GPU_UI_VARIANT_ASSETS,
} from './models.ui.generated.js'
import { createLocalGpuApi, LOCAL_GPU_PRESET, localGpuModelKeyOf } from './local-gpu-base.js'

export { LOCAL_GPU_PRESET, localGpuModelKeyOf }

const api = createLocalGpuApi({
  modelAssets: LOCAL_GPU_UI_MODEL_ASSETS,
  variantAssets: LOCAL_GPU_UI_VARIANT_ASSETS,
  previewTae: LOCAL_GPU_UI_PREVIEW_TAE_ASSETS,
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

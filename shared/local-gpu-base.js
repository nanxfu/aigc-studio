/**
 * 本机 GPU 资产表的纯函数层。
 *
 * 资产数据本身由 `tools/build-assets.mjs` 从 `models/<id>/backends/sd-cpp.json`
 * 编译成两份投影：
 *  - `models.local-gpu.generated.js`（Host / Worker 管理面，含下载 URL 与 SHA-256）；
 *  - `models.ui.generated.js`（渲染进程，只保留文件名 / 体积 / 精度，剥离 URL 与哈希）。
 *
 * 这里只放两端共用的查询逻辑，不 import `node:*`：Host 与 Web Client 都能消费，
 * 数据表由各自的适配模块注入。
 */

export const LOCAL_GPU_PRESET = 'realvisxl-lightning'

export function localGpuModelKeyOf(presetId, variantId = '') {
  const id = String(presetId || '').trim()
  if (id.includes('::')) return id
  return !variantId || ['auto', 'full', 'local-q4'].includes(variantId) ? id : `${id}::${variantId}`
}

/**
 * @param {{
 *   modelAssets: Record<string, { gated?: boolean, [key: string]: unknown }>,
 *   variantAssets: Record<string, { gated?: boolean, [key: string]: unknown }>,
 *   previewTae?: Record<string, object>,
 * }} tables
 */
export function createLocalGpuApi({ modelAssets, variantAssets, previewTae = {} }) {
  /**
   * @param {string} presetId
   * @param {string} [variantId]
   * @returns {{ gated?: boolean, [key: string]: unknown } | null}
   */
  const assetOf = (presetId, variantId = '') => {
    const id = typeof presetId === 'string' ? presetId.trim() : ''
    const key = localGpuModelKeyOf(id, variantId)
    return id ? variantAssets[key] ?? modelAssets[key] ?? null : null
  }

  /** 本机模型就绪状态与硬件估算分开判断；手动配置的模型也可使用。 */
  const modelStateOf = (presetId, localGpu = null, variantId) => {
    const key = localGpuModelKeyOf(presetId, variantId)
    const asset = assetOf(key)
    const downloaded = localGpu?.modelStates?.[key]?.ready === true
      || (variantId === undefined && Object.entries(localGpu?.modelStates || {}).some(([id, state]) => id.startsWith(`${presetId}::`) && state.ready === true))
      || (!localGpu?.modelStates && key === presetId && Array.isArray(localGpu?.configuredPresets) && localGpu.configuredPresets.includes(presetId))
    return {
      downloaded,
      downloadable: asset?.available === true,
      supported: downloaded || asset?.available === true,
    }
  }

  /** 列出指定预设关联的所有本机资产（主条目 + 精度/模式变体）。 */
  const assetsForPreset = (presetId) => {
    const id = typeof presetId === 'string' ? presetId.trim() : ''
    if (!id) return []
    const list = []
    const base = modelAssets[id]
    if (base) {
      const defaultVariantId = id === 'flux2-klein-4b' ? 'local-q4' : ''
      list.push({
        ...base,
        key: id,
        presetId: id,
        variantId: defaultVariantId,
        mode: base.mode || 'fast',
        precision: base.precision || (id === 'flux2-klein-4b' ? 'Q4_0' : ''),
      })
    }
    const prefix = `${id}::`
    for (const [key, item] of Object.entries(variantAssets)) {
      if (!key.startsWith(prefix) || !item) continue
      list.push({
        ...item,
        key,
        presetId: id,
        variantId: item.id,
        mode: item.mode || 'fast',
        precision: item.precision || '',
      })
    }
    return list
  }

  /** 返回全部已登记的本机生图资产与变体列表，供设置页统一管理。 */
  const allModelAssets = () => {
    const seen = new Set()
    const list = []
    for (const presetId of Object.keys(modelAssets)) {
      for (const item of assetsForPreset(presetId)) {
        if (seen.has(item.key)) continue
        seen.add(item.key)
        list.push(item)
      }
    }
    return list
  }

  /** 从 `/api/state.localGpu` 推导已在本地就绪的文件名集合（含共享 VAE / 文本编码器）。 */
  const readyFilesOf = (localGpu = null) => {
    const set = new Set()
    if (Array.isArray(localGpu?.readyFiles)) {
      for (const name of localGpu.readyFiles) {
        if (typeof name === 'string' && name) set.add(name)
      }
    }
    const states = localGpu?.modelStates
    if (states && typeof states === 'object') {
      for (const [key, state] of Object.entries(states)) {
        if (!state || state.ready !== true) continue
        const asset = assetOf(key)
        for (const file of asset?.files ?? []) {
          if (file?.file) set.add(file.file)
        }
      }
    }
    return set
  }

  /** 扣除本地已就绪的共享文件后，计算某资产还需增量下载的字节数。 */
  const neededBytesOf = (asset, localGpuOrReadyFiles = null) => {
    if (!asset || asset.available === false) return 0
    const files = Array.isArray(asset.files) ? asset.files : []
    const readySet = localGpuOrReadyFiles instanceof Set
      ? localGpuOrReadyFiles
      : readyFilesOf(localGpuOrReadyFiles)
    if (readySet.size === 0) return asset.bytes ?? 0
    return files.reduce((sum, file) => sum + (readySet.has(file.file) ? 0 : (Number(file.bytes) || 0)), 0)
  }

  /** 按文件名去重统计已就绪本机生图模型在磁盘上的实际总字节数。 */
  const diskUsageBytesOf = (localGpu = null) => {
    const states = localGpu?.modelStates
    if (!states || typeof states !== 'object') return 0
    const seen = new Map()
    for (const [key, state] of Object.entries(states)) {
      if (!state || state.ready !== true) continue
      const asset = assetOf(key)
      for (const file of asset?.files ?? []) {
        if (file?.file && !seen.has(file.file)) seen.set(file.file, Number(file.bytes) || 0)
      }
    }
    let total = 0
    for (const bytes of seen.values()) total += bytes
    return total
  }

  const previewTaeOf = (loaderOrPresetId, variantId = '') => {
    const key = typeof loaderOrPresetId === 'string' ? loaderOrPresetId.trim() : ''
    if (!key) return null
    if (previewTae[key]) return previewTae[key]
    const loader = assetOf(key, variantId)?.loader
    return loader ? previewTae[loader] ?? null : null
  }

  return {
    LOCAL_GPU_PRESET,
    localGpuModelKeyOf,
    localGpuAssetOf: assetOf,
    localGpuModelStateOf: modelStateOf,
    localGpuAssetBytesOf: (presetId, variantId = '') => assetOf(presetId, variantId)?.bytes ?? 0,
    localGpuAssetsForPreset: assetsForPreset,
    localGpuAllModelAssets: allModelAssets,
    localGpuReadyFilesOf: readyFilesOf,
    localGpuNeededBytesOf: neededBytesOf,
    localGpuDiskUsageBytesOf: diskUsageBytesOf,
    localGpuPreviewTaeOf: previewTaeOf,
  }
}

/** 模型卡、算力面板与提交入口共用的运行条件；选择/查看本身不执行准备。 */
import { localGpuAssetOf, localGpuModelKeyOf, localGpuModelStateOf } from '../../shared/local-gpu-ui.js'
import { providerIdOf } from '../../shared/models-guide.js'
import { presetAvailableForProvider, presetProvidersOf, supportsImg2Img, supportsInpaint } from './preset.js'

export function runConditionsOf({ provider, preset, variantId = '', operation = 'generate', localGpu, references, nativeOutpaint = false, allowPreparation = false } = {}) {
  const source = providerIdOf(provider)
  const model = preset?.short || preset?.label || preset?.id || ''
  const result = { ok: true, reason: '', blockedKey: '', blockedParams: null, recovery: '', downloaded: false, downloadable: false }
  const block = (reason, blockedKey, recovery = '', blockedParams = { model }) => ({ ...result, ok: false, reason, blockedKey, blockedParams, recovery })
  const usesModel = !['upscale', 'mesh3d', 'remove-bg', 'pbr', 'depth', 'relight'].includes(operation)
  if (usesModel && source === 'cloud-api' && preset?.cloud?.availability?.status === 'unavailable') {
    return block('cloud-model-unavailable', 'studio.preset.catalog.unavailableHint', 'models')
  }
  if (source === 'local-gpu') {
    if (operation === 'upscale') return block('tool', 'studio.compute.localGpu.toolUnsupported')
    if (!usesModel || !preset) return result
    const state = localGpuModelStateOf(preset.id, localGpu, variantId)
    Object.assign(result, state, { variantId, modelKey: localGpuModelKeyOf(preset.id, variantId), asset: localGpuAssetOf(preset.id, variantId) })
    // 环境字段缺失时保持旧宿主兼容，明确未准备时引导设置。
    if (localGpu && localGpu.engineReady === false && localGpu.ok !== true && !(allowPreparation && state.supported)) return block('local-engine-missing', 'studio.compute.localGpu.configureHint', 'settings')
    if (!state.downloaded && !(allowPreparation && state.downloadable)) return block(state.supported ? 'local-model-missing' : 'local-model-unavailable', state.supported ? 'studio.preset.localDownloadFirst' : 'studio.preset.localUnavailable', state.downloadable ? 'download' : 'models')
    if (nativeOutpaint) return block('tool', 'studio.compute.localGpu.toolUnsupported')
    if (Array.isArray(references) && references.length > 0) {
      if (operation === 'img2img') {
        if (!supportsImg2Img(preset)) return block('tool', 'studio.compute.localGpu.toolUnsupported')
      } else if (!result.asset?.supportsReference) return block('tool', 'studio.compute.localGpu.toolUnsupported')
      const maxCount = operation === 'img2img' ? 1 : result.asset?.maxReferences || 2
      if (references.length > maxCount) return block('reference', 'studio.reference.maxForModel', '', { max: maxCount })
    }
  }
  if (usesModel && preset && !(source === 'local-gpu' && result.downloaded) && !presetAvailableForProvider(preset, source)) {
    const neededList = presetProvidersOf(preset)
    return block('provider', 'studio.form.blockedProvider', '', {
      preset: model,
      provider: source,
      needed: neededList[0] || 'kaggle',
      neededProviders: neededList.length > 0 ? neededList : ['kaggle'],
    })
  }
  if ((operation === 'img2img' && !supportsImg2Img(preset))
    || (operation === 'inpaint' && !supportsInpaint(preset))) {
    return block('tool', 'studio.imageTool.blockedNoPreset')
  }
  return result
}

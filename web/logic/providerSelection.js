/** 自动选源规则只定义一次；显式选择本机后保留本机查看/准备上下文。 */
import { AUTO_SWITCH_PROVIDER_ORDER } from '../../shared/contract.js'
import { runConditionsOf } from './runConditions.js'
import { presetAvailableForProvider, presetProvidersOf } from './preset.js'

/**
 * @param {object|null} preset
 * @param {{
 *   provider?: string,
 *   configuredProviders?: string[],
 *   session?: object | null,
 *   imageApi?: object | null,
 *   localGpu?: object | null,
 *   variantId?: string,
 * }} [options]
 */
export function autoSwitchProviderOf(preset, { provider, configuredProviders = [], session, imageApi, localGpu, variantId = '' } = {}) {
  if (!preset || preset.inpaintOnly) return ''
  const configured = new Set(configuredProviders)
  if (presetAvailableForProvider(preset, provider)) return ''
  if (provider === 'local-gpu' && !preset.cloud?.vendor) return ''
  if (preset.cloud?.vendor) {
    const keys = imageApi?.apiKeysConfigured
    if (!configured.has('cloud-api') || (Array.isArray(keys) && !keys.includes(preset.cloud.vendor))) return ''
    return 'cloud-api'
  }
  const candidates = presetProvidersOf(preset).filter(id => configured.has(id))
  const local = runConditionsOf({ provider: 'local-gpu', preset, localGpu, variantId })
  if (local.downloaded && configured.has('local-gpu') && !candidates.includes('local-gpu')) candidates.push('local-gpu')
  if (session && !['absent', 'error'].includes(session.state) && candidates.includes(session.provider)) return session.provider
  if (local.downloaded && candidates.includes('local-gpu')) return 'local-gpu'
  return AUTO_SWITCH_PROVIDER_ORDER.find(id => candidates.includes(id)) || candidates[0] || ''
}

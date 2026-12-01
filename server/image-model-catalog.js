/** 项目维护模型能力；官方接口只核验账号可用性，不引入未适配模型。 */
import { createHash } from 'node:crypto'
import { imageApiVendorOf } from '../shared/image-providers.js'

const TTL_MS = 5 * 60_000
const RETRY_MS = 30_000

export function createImageModelCatalog({ getConfig, fetchImpl = fetch, now = Date.now } = {}) {
  let entry = null
  function current() {
    const config = getConfig?.() ?? {}
    const apiKey = config.keys?.siliconflow || (config.vendor === 'siliconflow' ? config.apiKey : '') || ''
    const baseUrl = config.vendor === 'siliconflow' && config.baseUrl
      ? config.baseUrl.replace(/\/+$/, '') : imageApiVendorOf('siliconflow').baseUrl
    const fingerprint = createHash('sha256').update(`${baseUrl}\0${apiKey}`).digest('hex')
    if (entry?.fingerprint !== fingerprint) {
      entry = { fingerprint, apiKey, baseUrl, ids: null, checkedAt: null, expiresAt: 0, pending: null,
        status: 'unknown', reason: apiKey ? 'not_checked' : 'not_configured', rejected: new Set() }
    }
    return entry
  }

  async function refresh({ force = false } = {}) {
    const target = current()
    if (!target.apiKey) return
    if (target.pending) return target.pending
    if (!force && target.expiresAt > now()) return
    target.status = 'checking'
    target.pending = Promise.resolve().then(async () => {
      try {
        // 不按模态筛选，同一份结果核验已适配的生图与视频模型。
        const response = await fetchImpl(`${target.baseUrl}/models`, {
          headers: { Authorization: `Bearer ${target.apiKey}`, Accept: 'application/json' },
          signal: AbortSignal.timeout(10_000),
        })
        if (!response.ok) {
          target.reason = [401, 403].includes(response.status) ? 'access_denied' : 'refresh_failed'
          target.status = 'unknown'
          target.expiresAt = now() + RETRY_MS
          return
        }
        const payload = await response.json()
        if (!Array.isArray(payload?.data) || !payload.data.every((item) => typeof item?.id === 'string' && item.id.trim())) {
          throw new Error('Invalid model list')
        }
        target.ids = new Set(payload.data.map((item) => item.id))
        if (force) target.rejected.clear()
        target.status = 'ready'
        target.reason = ''
        target.checkedAt = new Date(now()).toISOString()
        target.expiresAt = now() + TTL_MS
      } catch {
        // 不透传上游正文或异常，避免网关回显凭据。
        target.status = 'unknown'
        target.reason = 'refresh_failed'
        target.expiresAt = now() + RETRY_MS
      } finally {
        target.pending = null
      }
    })
    return target.pending
  }

  function availability(preset) {
    if (preset?.cloud?.vendor !== 'siliconflow') return null
    const target = current()
    const model = preset.cloud.model
    const rejected = target.rejected.has(model)
    const fresh = target.status === 'ready' && target.expiresAt > now()
    return {
      status: rejected || (fresh && !target.ids.has(model)) ? 'unavailable' : fresh ? 'available' : 'unknown',
      checking: target.status === 'checking',
      reason: rejected ? 'model_disabled' : fresh ? (target.ids.has(model) ? '' : 'not_listed') : target.reason || 'not_checked',
      checkedAt: target.checkedAt,
    }
  }

  function decorate(presets) {
    // 状态轮询不等待外网；同一凭据与端点共享请求，并受 TTL 约束。
    void refresh()
    return presets.map((preset) => {
      const state = availability(preset)
      return state ? { ...preset, cloud: { ...preset.cloud, availability: state } } : preset
    })
  }

  function observeFailure(preset, error) {
    if (preset?.cloud?.vendor !== 'siliconflow') return
    if (/\bmodel\b[^\n]*\b(?:disabled|deactivated|discontinued)\b/i.test(error?.message ?? '')) {
      current().rejected.add(preset.cloud.model)
    }
  }
  return { refresh, availability, decorate, observeFailure }
}

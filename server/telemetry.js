/**
 * 桌面端匿名使用遥测 v2（上报至官网 Cloudflare Pages Function `/api/telemetry` → D1 `events_v2`）。
 *
 * 隐私与安全约束：
 *  - 只发白名单事件与扁平脱敏属性（绝不传 prompt、图片、本地路径、API Key 或 IP）；
 *  - 默认开启，用户在设置中关闭后立即停止上报（每次 track 实时读取 appConfig）；
 *  - 异步 fire-and-forget，超时 3 秒即放弃，任何网络/解析异常静默吞掉；
 *  - 统一经 `resolveTelemetryEnv()` 判定环境：`dev` / `test` / `ci` / `disabled`
 *    默认禁止向生产端点发送任何请求（本地 runs.jsonl 账本不受影响）；
 *  - 属性超过上限时按优先级保留核心诊断字段并标记 `propsTruncated: true`，绝不静默清空为 `{}`。
 */

import { randomUUID } from 'node:crypto'
import { sep } from 'node:path'
import { httpText } from './net.js'

export const DEFAULT_TELEMETRY_ENDPOINT = 'https://aigc-studio-8rj.pages.dev/api/telemetry'
const DEFAULT_TIMEOUT_MS = 3000
const DEFAULT_MAX_PROPS_CHARS = 2048
const MAX_BODY_BYTES = 4096
const APP_LAUNCH_DEDUP_MS = 60_000
const INSTALL_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/
const TEST_PATH_SEGMENT = `${sep}test${sep}`
const VALID_ENVS = new Set(['prod', 'staging', 'dev', 'test', 'ci', 'disabled'])
const VALID_CHANNELS = new Set(['stable', 'beta', 'nightly', 'dev'])

export const TELEMETRY_EVENTS = Object.freeze([
  'app_launch',
  'generate_done',
  'generate_fail',
  'session_ready',
  'session_fail',
  'workshop_op',
  'provider_configured',
  'local_model_download',
  'provider_switched',
  'onboarding_shown',
  'onboarding_choice',
  'auth_check_result',
  'auth_modal_opened',
  'auth_modal_cancelled',
  'update_check_result',
  'feedback_opened',
])

const ALLOWED_EVENTS = new Set(TELEMETRY_EVENTS)
const FORBIDDEN_PROP_KEYS = new Set([
  'prompt',
  'negativeprompt',
  'apikey',
  'token',
  'hftoken',
  'endpoint',
  'endpointurl',
  'baseurl',
  'path',
  'filepath',
  'sourcepath',
  'workspace',
  'ip',
  'filename',
  'modelpath',
  'url',
])

const PRIORITY_PROP_KEYS = [
  'provider', 'errorCode', 'detailCode', 'httpStatus', 'kernelStatus', 'stage', 'lastStage', 'attemptIndex', 'attempts',
  'presetId', 'modelId', 'device', 'reason', 'status', 'phase', 'durationMs',
  'elapsedMs', 'provisionMs', 'defaultReason', 'updateOwner', 'source',
]

function isTruthyEnv(raw) {
  return /^(1|true|yes|on)$/i.test(String(raw ?? '').trim())
}

function isTestProcess(env = process.env, argv = process.argv) {
  if (env.NODE_ENV === 'test') return true
  if (env.VITEST || env.JEST_WORKER_ID || env.PLAYWRIGHT_TEST) return true
  const entry = String(argv?.[1] || '')
  return entry.includes(TEST_PATH_SEGMENT) || entry.includes('/test/')
}

/** 开发态判定：与 server/standalone.js 的 AIGC_STUDIO_DEV 语义保持一致。 */
function isDevProcess(env = process.env) {
  return isTruthyEnv(env.AIGC_STUDIO_DEV)
}

/** 统一解析当前进程的遥测运行环境，作为客户端三层隔离的单一来源。 */
export function resolveTelemetryEnv(env = process.env, { isPackaged = null, argv = process.argv } = {}) {
  if (isTruthyEnv(env.AIGC_STUDIO_TELEMETRY_DISABLED) || isTruthyEnv(env.AIGC_DISABLE_TELEMETRY)) {
    return 'disabled'
  }
  const explicit = String(env.AIGC_TELEMETRY_ENV || env.AIGC_STUDIO_TELEMETRY_ENV || '').trim().toLowerCase()
  if (explicit && VALID_ENVS.has(explicit)) return explicit
  if (isTestProcess(env, argv)) return 'test'
  if (isTruthyEnv(env.CI)) return 'ci'
  if (isDevProcess(env) || isPackaged === false) return 'dev'
  return 'prod'
}

export function isProductionTelemetryUrl(url) {
  try {
    const parsed = new URL(String(url || ''))
    const prod = new URL(DEFAULT_TELEMETRY_ENDPOINT)
    return parsed.hostname.toLowerCase() === prod.hostname.toLowerCase() && parsed.pathname === prod.pathname
  } catch {
    return false
  }
}

function cleanText(value, maxLen) {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen)
}

export function fitTelemetryProps(raw, maxChars = DEFAULT_MAX_PROPS_CHARS) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { props: {}, truncated: false }
  }
  const out = {}
  let count = 0
  let truncated = false
  for (const [key, value] of Object.entries(raw)) {
    const cleanKey = cleanText(key, 40)
    if (!cleanKey || FORBIDDEN_PROP_KEYS.has(cleanKey.toLowerCase())) continue
    if (count >= 16) {
      truncated = true
      break
    }
    if (typeof value === 'string') {
      const cleaned = cleanText(value, 120)
      if (cleaned !== '') {
        out[cleanKey] = cleaned
        count += 1
      }
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      out[cleanKey] = value
      count += 1
    } else if (typeof value === 'boolean') {
      out[cleanKey] = value
      count += 1
    }
  }
  if (Buffer.byteLength(JSON.stringify(out), 'utf8') <= maxChars) {
    return { props: out, truncated }
  }
  const prioritySet = new Set(PRIORITY_PROP_KEYS)
  const dropOrder = Object.keys(out).sort((a, b) => {
    const ai = prioritySet.has(a) ? PRIORITY_PROP_KEYS.indexOf(a) : 999
    const bi = prioritySet.has(b) ? PRIORITY_PROP_KEYS.indexOf(b) : 999
    return bi - ai
  })
  truncated = true
  for (const key of dropOrder) {
    if (Buffer.byteLength(JSON.stringify(out), 'utf8') <= maxChars) break
    delete out[key]
  }
  return { props: out, truncated }
}

export function sanitizeTelemetryProps(raw) {
  return fitTelemetryProps(raw).props
}

function resolveChannel(env = process.env, explicit = '') {
  const value = String(explicit || env.AIGC_STUDIO_CHANNEL || 'stable').trim().toLowerCase()
  return VALID_CHANNELS.has(value) ? value : 'stable'
}

/**
 * @param {object} [options]
 * @param {object | null} [options.ctx]
 * @param {object | null} [options.appConfig]
 * @param {string} [options.version]
 * @param {string} [options.lang]
 * @param {() => string | null} [options.getLang]
 * @param {boolean} [options.enabled]
 * @param {string} [options.endpoint]
 * @param {string} [options.channel]
 * @param {string} [options.updateOwner]
 * @param {string} [options.env]
 * @param {string} [options.sessionId]
 * @param {object | null} [options.log]
 * @param {() => number} [options.now]
 * @param {(endpoint: string, payload: object, signal: AbortSignal) => Promise<void> | void} [options.sender]
 */
export function createTelemetry({
  ctx = null,
  appConfig = null,
  version = '',
  lang = '',
  getLang = null,
  enabled = true,
  endpoint = '',
  channel = '',
  updateOwner = '',
  env = '',
  sessionId = '',
  log = null,
  now = () => Date.now(),
  sender = null,
} = {}) {
  const resolvedEnv = env && VALID_ENVS.has(env) ? env : resolveTelemetryEnv(process.env)
  const resolvedChannel = resolveChannel(process.env, channel)
  const instanceSessionId = cleanText(String(sessionId || ''), 80) || randomUUID()
  const devDisabled = isDevProcess(process.env)
  const envDisabled = resolvedEnv === 'disabled'
  const envEndpoint = cleanText(String(process.env.AIGC_STUDIO_TELEMETRY_ENDPOINT || ''), 240)
  const targetEndpoint = cleanText(String(endpoint || ''), 240) || envEndpoint || DEFAULT_TELEMETRY_ENDPOINT
  const explicitEndpoint = Boolean(endpoint || envEndpoint)
  const targetsProd = isProductionTelemetryUrl(targetEndpoint)
  // 三层硬隔离：非 prod 环境绝不允许静默打向生产 D1 端点；显式 loopback/staging 接收端允许离线联调。
  const allowedTransport = typeof sender === 'function'
    ? true
    : !envDisabled && !devDisabled && (
        resolvedEnv === 'prod'
        || (explicitEndpoint && !targetsProd)
        || (resolvedEnv === 'staging' && explicitEndpoint)
      )
  const globallyEnabled = enabled !== false && allowedTransport && (Boolean(sender) || Boolean(appConfig))

  const inflight = new Set()
  let disposed = false
  let lastLaunchAt = 0
  let launchEmitted = false

  function resolveConfig() {
    if (appConfig?.getTelemetry) {
      const cfg = appConfig.getTelemetry()
      if (!cfg || cfg.enabled === false) return null
      const installId = cleanText(String(cfg.installId || ''), 64)
      if (!INSTALL_ID_RE.test(installId)) return null
      return { installId }
    }
    if (sender) return { installId: 'test-install-id' }
    return null
  }

  async function dispatch(payload, signal) {
    if (typeof sender === 'function') {
      await sender(targetEndpoint, payload, signal)
      return
    }
    const body = JSON.stringify(payload)
    const headers = {
      'content-type': 'application/json',
      'x-telemetry-env': payload.env,
    }
    if (typeof ctx?.subprocess?.resolveExecutable === 'function') {
      await httpText(ctx, targetEndpoint, {
        method: 'POST',
        headers,
        body,
        timeoutMs: DEFAULT_TIMEOUT_MS,
        maxBytes: 4096,
        signal,
      })
      return
    }
    const combinedSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(DEFAULT_TIMEOUT_MS)])
      : AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
    await fetch(targetEndpoint, {
      method: 'POST',
      headers,
      body,
      signal: combinedSignal,
    })
  }

  function track(event, rawProps = {}, meta = {}) {
    if (disposed || !globallyEnabled) return false
    const cleanEvent = cleanText(String(event || ''), 48)
    if (!ALLOWED_EVENTS.has(cleanEvent)) return false
    const cfg = resolveConfig()
    if (!cfg) return false

    const ts = now()
    if (cleanEvent === 'app_launch') {
      if (launchEmitted || (lastLaunchAt > 0 && ts - lastLaunchAt < APP_LAUNCH_DEDUP_MS)) {
        return false
      }
      launchEmitted = true
      lastLaunchAt = ts
    }

    const { props, truncated } = fitTelemetryProps(rawProps)
    const resolvedLang = cleanText(String((typeof getLang === 'function' ? getLang() : '') || lang || ''), 16)
    const attemptId = cleanText(String(meta?.attemptId || ''), 80)
    const resolvedOwner = cleanText(String(meta?.updateOwner || updateOwner || props.updateOwner || ''), 24)
    const payload = {
      schemaVer: 2,
      eventId: randomUUID(),
      env: resolvedEnv === 'disabled' ? 'prod' : resolvedEnv,
      channel: resolvedChannel,
      installId: cfg.installId,
      sessionId: instanceSessionId,
      ...(attemptId ? { attemptId } : {}),
      ...(resolvedOwner ? { updateOwner: resolvedOwner } : {}),
      event: cleanEvent,
      version: cleanText(String(version || ''), 32),
      os: process.platform,
      lang: resolvedLang,
      occurredAt: new Date(ts).toISOString(),
      props,
      ...(truncated ? { propsTruncated: true } : {}),
    }
    if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_BODY_BYTES) {
      const compact = fitTelemetryProps(rawProps, 512)
      payload.props = compact.props
      payload.propsTruncated = true
      if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_BODY_BYTES) return false
    }

    const controller = new AbortController()
    const entry = { controller }
    inflight.add(entry)
    void Promise.resolve()
      .then(() => dispatch(payload, controller.signal))
      .catch((error) => {
        log?.debug?.('telemetry_send_skipped', cleanEvent, String(error?.message ?? error).slice(0, 120))
      })
      .finally(() => {
        inflight.delete(entry)
      })
    return true
  }

  function dispose() {
    disposed = true
    for (const entry of inflight) {
      try {
        entry.controller.abort()
      } catch {}
    }
    inflight.clear()
  }

  return {
    get enabled() {
      if (disposed || !globallyEnabled) return false
      return Boolean(resolveConfig())
    },
    env: resolvedEnv,
    sessionId: instanceSessionId,
    endpoint: targetEndpoint,
    track,
    dispose,
  }
}

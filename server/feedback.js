/**
 * 本地 Host 用户反馈转发与脱敏装配（`POST /api/feedback` → 云端 Cloudflare Pages Function）。
 *
 * 设计约束：
 *  - 与被动遥测开关解耦：用户关闭 `telemetry.enabled` 后仍可主动提交反馈；
 *  - `includeDiagnostics === false` 时不附带任何环境与会话上下文（`context: {}`）；
 *  - `includeDiagnostics === true` 时只合并白名单标量字段与 `buildDiagnosticEnv()` 布尔开关，
 *    绝不读取提示词、本地路径、日志原文或凭据；
 *  - 开发态（`AIGC_STUDIO_DEV=1`）或测试进程未显式指定端点 / sender 时走 dry-run，不污染生产 D1。
 */

import { sep } from 'node:path'

import { APP_VERSION, FEEDBACK } from '../shared/contract.js'
import { buildDiagnosticEnv } from './diagnostics.js'
import { httpText } from './net.js'

const INSTALL_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/
const ALLOWED_CATEGORIES = new Set(FEEDBACK.categories)
const TEST_PATH_SEGMENT = `${sep}test${sep}`

const ALLOWED_CLIENT_KEYS = new Set([
  'view',
  'presetId',
  'lastErrorCode',
  'errorKind',
  'panelMode',
  'mediaType',
])

const FORBIDDEN_CONTEXT_KEYS = new Set([
  'prompt',
  'negativeprompt',
  'apikey',
  'token',
  'hftoken',
  'civitaiapikey',
  'civitai_api_key',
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
  'contact',
  'cookie',
  'authorization',
  'password',
  'secret',
])

function isTestProcess() {
  if (process.env.NODE_ENV === 'test') return true
  const entry = String(process.argv[1] || '')
  return entry.includes(TEST_PATH_SEGMENT) || entry.includes('/test/')
}

function isDevProcess() {
  return /^(1|true|yes|on)$/i.test(String(process.env.AIGC_STUDIO_DEV ?? '').trim())
}

function cleanText(value, maxLen) {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen)
}

function cleanMessage(value) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '')
    .trim()
}

export function buildFeedbackContext({
  config = {},
  session = null,
  settings = null,
  clientContext = null,
} = {}) {
  const out = {}
  let count = 0

  if (clientContext && typeof clientContext === 'object' && !Array.isArray(clientContext)) {
    for (const [key, value] of Object.entries(clientContext)) {
      if (count >= FEEDBACK.maxContextKeys) break
      const cleanKey = cleanText(key, 40)
      if (!cleanKey || !ALLOWED_CLIENT_KEYS.has(cleanKey) || FORBIDDEN_CONTEXT_KEYS.has(cleanKey.toLowerCase())) {
        continue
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
  }

  const currentSettings = settings && typeof settings === 'object' ? settings : null
  const provider = cleanText(String(currentSettings?.provider || config?.provider || ''), 40)
  if (provider && count < FEEDBACK.maxContextKeys && !Object.hasOwn(out, 'provider')) {
    out.provider = provider
    count += 1
  }

  let sessionSnap = null
  try {
    sessionSnap = session && typeof session.snapshot === 'function' ? session.snapshot() : null
  } catch {
    sessionSnap = null
  }
  const sessionState = cleanText(String(sessionSnap?.state || ''), 32)
  if (sessionState && count < FEEDBACK.maxContextKeys && !Object.hasOwn(out, 'sessionState')) {
    out.sessionState = sessionState
    count += 1
  }

  const diagEnv = buildDiagnosticEnv({ config, session, settings: currentSettings })
  const boolEntries = [
    ['hasProxyEnv', Boolean(diagEnv.hasProxyEnv)],
    ['hasFallbackTunnel', Boolean(diagEnv.hasFallbackTunnel)],
    ['hasCustomDatasets', Boolean(diagEnv.hasCustomDatasets)],
    ['hasHfToken', Boolean(diagEnv.hasHfToken)],
  ]
  for (const [key, value] of boolEntries) {
    if (count >= FEEDBACK.maxContextKeys) break
    out[key] = value
    count += 1
  }

  // 保底控制序列化长度不超过云端 1024 字符限制。
  while (JSON.stringify(out).length > FEEDBACK.maxContextChars) {
    const keys = Object.keys(out)
    if (keys.length === 0) break
    delete out[keys[keys.length - 1]]
  }
  return out
}

function resolveInstallId(appConfig) {
  try {
    const cfg = appConfig?.getTelemetry?.()
    const raw = cleanText(String(cfg?.installId || ''), 64)
    if (INSTALL_ID_RE.test(raw)) return raw
  } catch {}
  return 'inst-local-fallback'
}

async function dispatchUpstream(ctx, targetEndpoint, payload, sender) {
  if (typeof sender === 'function') {
    return await sender(targetEndpoint, payload)
  }
  const body = JSON.stringify(payload)
  const headers = { 'content-type': 'application/json; charset=utf-8' }
  if (typeof ctx?.subprocess?.resolveExecutable === 'function') {
    return await httpText(ctx, targetEndpoint, {
      method: 'POST',
      headers,
      body,
      timeoutMs: FEEDBACK.timeoutMs,
      maxBytes: 16 * 1024,
    })
  }
  const res = await fetch(targetEndpoint, {
    method: 'POST',
    headers,
    body,
    signal: AbortSignal.timeout(FEEDBACK.timeoutMs),
  })
  const text = await res.text()
  return { ok: res.ok, status: res.status, text }
}

/**
 * 校验入参、按开关组装脱敏诊断上下文并转发到云端反馈端点。
 *
 * @param {object} deps
 * @param {object} input
 */
export async function submitFeedback(deps = {}, input = {}) {
  const {
    ctx = null,
    appConfig = null,
    config = {},
    settings = null,
    session = null,
    appVersion = APP_VERSION,
    lang = '',
    getLang = null,
    endpoint = '',
    sender = null,
    log = null,
  } = deps

  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, status: 400, code: 'invalid_request', message: '请求体必须是 JSON 对象' }
  }

  const category = cleanText(String(input.category || ''), 24)
  if (!ALLOWED_CATEGORIES.has(category)) {
    return { ok: false, status: 400, code: 'invalid_request', message: '反馈类型必须是 bug、feature 或 other' }
  }

  const message = cleanMessage(input.message)
  if (!message) {
    return { ok: false, status: 400, code: 'feedback_empty', message: '请填写反馈描述内容' }
  }
  if (message.length > FEEDBACK.maxMessageChars) {
    return {
      ok: false,
      status: 400,
      code: 'feedback_too_long',
      message: `反馈内容不能超过 ${FEEDBACK.maxMessageChars} 字`,
    }
  }

  const contact = cleanText(String(input.contact || ''), FEEDBACK.maxContactChars)
  const includeDiagnostics = input.includeDiagnostics !== false

  const currentSettings = typeof settings?.current === 'function' ? settings.current() : settings
  const context = includeDiagnostics
    ? buildFeedbackContext({
        config,
        session,
        settings: currentSettings,
        clientContext: input.clientContext,
      })
    : {}

  const resolvedLang = cleanText(String((typeof getLang === 'function' ? getLang() : '') || lang || ''), 16)
  const payload = {
    installId: resolveInstallId(appConfig),
    category,
    message,
    contact,
    version: cleanText(String(appVersion || APP_VERSION), 32),
    os: process.platform,
    lang: resolvedLang,
    context,
  }

  const envEndpoint = cleanText(String(process.env.AIGC_FEEDBACK_ENDPOINT || ''), 240)
  const targetEndpoint = cleanText(String(endpoint || ''), 240) || envEndpoint || FEEDBACK.defaultEndpoint
  const explicitTransport = Boolean(sender || endpoint || envEndpoint)

  if ((isDevProcess() || isTestProcess()) && !explicitTransport) {
    log?.info?.('feedback_dry_run', {
      category: payload.category,
      version: payload.version,
      os: payload.os,
      lang: payload.lang,
      includeDiagnostics,
      context: payload.context,
    })
    return { ok: true, dryRun: true }
  }

  let res
  try {
    res = await dispatchUpstream(ctx, targetEndpoint, payload, sender)
  } catch (error) {
    log?.warn?.('feedback_network_error', String(error?.message ?? error).slice(0, 120))
    return {
      ok: false,
      status: 502,
      code: 'feedback_network_error',
      message: '无法连接反馈服务，请检查网络后重试',
    }
  }

  if (res?.status === 429) {
    return {
      ok: false,
      status: 429,
      code: 'feedback_rate_limited',
      message: '提交过于频繁，请稍后再试',
    }
  }

  let parsed = null
  try {
    parsed = res?.text ? JSON.parse(res.text) : null
  } catch {
    parsed = null
  }

  if (!res?.ok) {
    const reason = cleanText(String(parsed?.error || ''), 64)
    log?.warn?.('feedback_rejected', { status: res?.status ?? 0, reason })
    return {
      ok: false,
      status: 502,
      code: 'feedback_rejected',
      message: '反馈服务暂不可用，请稍后重试',
    }
  }

  return {
    ok: true,
    ...(parsed?.deduplicated ? { deduplicated: true } : {}),
    ...(parsed?.skipped ? { skipped: true } : {}),
  }
}

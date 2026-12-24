/**
 * Cloudflare Pages Function：桌面端匿名遥测接收端点（v2 纯净表 + 30 天旧版薄分流）。
 *
 * 隐私与安全约束：
 *  - 只接受白名单事件名，绝不接收或落盘提示词、路径、密钥或 IP 地址；
 *  - 请求体限 4 KiB，属性最多 16 项、序列化上限 2048 字符；
 *  - 超限时按核心字段优先级裁剪并置 `props_truncated = 1`，绝不静默清空为 `{}`；
 *  - 非生产 env / 非 prod `X-Telemetry-Env` 请求头 / 匹配 mock 模拟设备的数据强行写入 `events_nonprod`；
 *  - 正式 `schemaVer=2` 且 `env='prod'` 的事件幂等写入 `events_v2`，并按 `internal_installs` 标记 `is_internal`；
 *  - 老客户端（无 `schemaVer=2`）在截止日期前静默分流到旧表 `events`，到期后返回 410；
 *  - 若 Cloudflare Dashboard 尚未绑定 D1 变量 `TELEMETRY_DB`，静默返回 202（不触发 500 告警）。
 */

const MAX_BODY_BYTES = 4096
const MAX_PROPS_CHARS = 2048
const MAX_PROPS_KEYS = 16
const INSTALL_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/
const EVENT_ID_RE = /^[a-zA-Z0-9_-]{8,80}$/
const ALLOWED_CHANNELS = new Set(['stable', 'beta', 'nightly', 'dev'])
const ALLOWED_ENVS = new Set(['prod', 'staging', 'dev', 'test', 'ci'])
export const LEGACY_CUTOFF_ISO = '2027-01-16T00:00:00Z'

export const ALLOWED_EVENTS = new Set([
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

const FORBIDDEN_PROP_KEYS = new Set([
  'prompt', 'negativeprompt', 'apikey', 'token', 'hftoken', 'endpoint', 'endpointurl',
  'baseurl', 'path', 'filepath', 'sourcepath', 'workspace', 'ip', 'filename', 'modelpath', 'url',
])

const PRIORITY_PROP_KEYS = [
  'provider', 'errorCode', 'detailCode', 'httpStatus', 'kernelStatus', 'stage', 'lastStage', 'attemptIndex', 'attempts',
  'presetId', 'modelId', 'device', 'reason', 'status', 'phase', 'durationMs',
  'elapsedMs', 'provisionMs', 'defaultReason', 'updateOwner', 'source',
]

const utf8Bytes = (text) => new TextEncoder().encode(text).byteLength

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function cleanText(value, maxLen) {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen)
}

function fallbackEventId() {
  if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID()
  return `evt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

export function sanitizePropsWithTruncation(raw, maxChars = MAX_PROPS_CHARS) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { obj: {}, encoded: '{}', truncated: false }
  }
  const out = {}
  let count = 0
  let dropped = false
  for (const [key, value] of Object.entries(raw)) {
    const cleanKey = cleanText(key, 40)
    if (!cleanKey || FORBIDDEN_PROP_KEYS.has(cleanKey.toLowerCase())) continue
    if (count >= MAX_PROPS_KEYS) {
      dropped = true
      break
    }
    if (typeof value === 'string') {
      out[cleanKey] = cleanText(value, 120)
      count += 1
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      out[cleanKey] = value
      count += 1
    } else if (typeof value === 'boolean') {
      out[cleanKey] = value
      count += 1
    }
  }
  let encoded = JSON.stringify(out)
  if (encoded.length <= maxChars) {
    return { obj: out, encoded, truncated: dropped }
  }
  const prioritySet = new Set(PRIORITY_PROP_KEYS)
  const orderedKeys = Object.keys(out).sort((a, b) => {
    const ai = prioritySet.has(a) ? PRIORITY_PROP_KEYS.indexOf(a) : 999
    const bi = prioritySet.has(b) ? PRIORITY_PROP_KEYS.indexOf(b) : 999
    return bi - ai
  })
  let truncated = true
  for (const key of orderedKeys) {
    if (encoded.length <= maxChars) break
    delete out[key]
    encoded = JSON.stringify(out)
  }
  if (encoded.length > maxChars) {
    const compact = {}
    for (const key of PRIORITY_PROP_KEYS) {
      if (!Object.hasOwn(out, key)) continue
      const candidate = { ...compact, [key]: typeof out[key] === 'string' ? out[key].slice(0, 40) : out[key] }
      if (JSON.stringify(candidate).length <= maxChars) compact[key] = candidate[key]
    }
    return { obj: compact, encoded: JSON.stringify(compact), truncated: true }
  }
  return { obj: out, encoded, truncated }
}

function isMockTraffic(propsObj, propsEncoded) {
  const device = String(propsObj?.device || '')
  if (/\bmock\b/i.test(device)) return true
  return /"device"\s*:\s*"[^"]*mock/i.test(propsEncoded)
}

function nonprodReasonOf(bodyEnv, headerEnv, mockDevice) {
  if (mockDevice) return 'mock_device'
  if (headerEnv && headerEnv !== 'prod') return headerEnv === 'ci' ? 'ci_header' : 'nonprod_header'
  if (bodyEnv && bodyEnv !== 'prod') return 'nonprod_env'
  return ''
}

export async function handleTelemetryPost(request, env) {
  const contentLength = Number(request.headers.get('content-length') || 0)
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return jsonResponse({ ok: false, error: 'payload_too_large' }, 413)
  }

  let rawText = ''
  try {
    rawText = await request.text()
  } catch {
    return jsonResponse({ ok: false, error: 'invalid_body' }, 400)
  }
  if (!rawText || utf8Bytes(rawText) > MAX_BODY_BYTES) {
    return jsonResponse({ ok: false, error: rawText ? 'payload_too_large' : 'empty_body' }, rawText ? 413 : 400)
  }

  let body
  try {
    body = JSON.parse(rawText)
  } catch {
    return jsonResponse({ ok: false, error: 'invalid_json' }, 400)
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonResponse({ ok: false, error: 'invalid_json' }, 400)
  }

  const event = cleanText(body.event || body.event_name, 48)
  if (!ALLOWED_EVENTS.has(event)) {
    return jsonResponse({ ok: false, error: 'unsupported_event' }, 400)
  }

  const installId = cleanText(body.installId || body.install_id, 64)
  if (!INSTALL_ID_RE.test(installId)) {
    return jsonResponse({ ok: false, error: 'invalid_install_id' }, 400)
  }

  const isV2 = body.schemaVer === 2 || body.schema_ver === 2
  const appVersion = cleanText(body.version || body.app_version, 32)
  const os = cleanText(body.os, 24)
  const lang = cleanText(body.lang || body.locale, 16)
  const country = cleanText(String(request.cf?.country || ''), 8)
  const { obj: propsObj, encoded: props, truncated: propsTruncated } = sanitizePropsWithTruncation(body.props)
  const rawBodyEnv = cleanText(String(body.env || ''), 16).toLowerCase()
  const bodyEnv = ALLOWED_ENVS.has(rawBodyEnv) ? rawBodyEnv : (isV2 ? 'prod' : '')
  const rawHeaderEnv = cleanText(String(request.headers.get('x-telemetry-env') || ''), 16).toLowerCase()
  const headerEnv = ALLOWED_ENVS.has(rawHeaderEnv) ? rawHeaderEnv : ''
  const mockDevice = isMockTraffic(propsObj, props)
  const nonprodReason = nonprodReasonOf(bodyEnv, headerEnv, mockDevice)
  const rawEventId = cleanText(String(body.eventId || body.event_id || ''), 80)
  const eventId = EVENT_ID_RE.test(rawEventId) ? rawEventId : fallbackEventId()
  const ts = Date.now()

  const db = env?.TELEMETRY_DB
  if (!db || typeof db.prepare !== 'function') {
    return jsonResponse({ ok: true, skipped: true }, 202)
  }

  try {
    if (nonprodReason) {
      await db
        .prepare(
          'INSERT OR IGNORE INTO events_nonprod (event_id, env, reason, app_version, event_name, props_json) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .bind(eventId, headerEnv || bodyEnv || 'unknown', nonprodReason, appVersion, event, props)
        .run()
      return jsonResponse({ ok: true, quarantined: true, reason: nonprodReason }, 200)
    }

    if (isV2) {
      const rawChannel = cleanText(String(body.channel || 'stable'), 16).toLowerCase()
      const channel = ALLOWED_CHANNELS.has(rawChannel) ? rawChannel : 'stable'
      const sessionId = cleanText(String(body.sessionId || body.session_id || ''), 80) || null
      const attemptId = cleanText(String(body.attemptId || body.attempt_id || ''), 80) || null
      const updateOwner = cleanText(String(body.updateOwner || body.update_owner || propsObj.updateOwner || ''), 24) || null
      const provider = cleanText(String(propsObj.provider || ''), 40) || null
      const modelId = cleanText(String(propsObj.presetId || propsObj.modelId || ''), 120) || null
      const stage = cleanText(String(propsObj.lastStage || propsObj.stage || propsObj.phase || ''), 48) || null
      const errorCode = cleanText(String(propsObj.errorCode || ''), 64) || null
      const rawOccurredAt = cleanText(String(body.occurredAt || body.occurred_at || ''), 40)
      const occurredAt = Number.isFinite(Date.parse(rawOccurredAt)) ? rawOccurredAt : new Date(ts).toISOString()
      const truncatedFlag = propsTruncated || body.propsTruncated === true ? 1 : 0
      await db
        .prepare(
          `INSERT OR IGNORE INTO events_v2 (
             event_id, schema_ver, env, channel, install_id, session_id, attempt_id,
             app_version, update_owner, os, locale, country, is_internal, event_name,
             provider, model_id, stage, error_code, props_json, props_truncated, occurred_at
           ) VALUES (
             ?, 2, 'prod', ?, ?, ?, ?, ?, ?, ?, ?, ?,
             COALESCE((SELECT 1 FROM internal_installs WHERE install_id = ?), 0),
             ?, ?, ?, ?, ?, ?, ?, ?
           )`,
        )
        .bind(
          eventId, channel, installId, sessionId, attemptId,
          appVersion, updateOwner, os, lang, country, installId,
          event, provider, modelId, stage, errorCode, props, truncatedFlag, occurredAt,
        )
        .run()
      return jsonResponse({ ok: true, schemaVer: 2 }, 200)
    }

    // Legacy v1 thin bridge: keep events_v2 100% pure; retire after 30-day window.
    if (ts > Date.parse(LEGACY_CUTOFF_ISO)) {
      return jsonResponse({ ok: false, error: 'legacy_schema_retired' }, 410)
    }
    await db
      .prepare(
        'INSERT INTO events (ts, install_id, event, app_version, os, lang, country, props) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(ts, installId, event, appVersion, os, lang, country, props)
      .run()
    return jsonResponse({ ok: true, legacy: true }, 200)
  } catch {
    return jsonResponse({ ok: false, error: 'storage_error' }, 500)
  }
}

export async function onRequestPost(context) {
  return handleTelemetryPost(context.request, context.env)
}

export async function onRequestOptions() {
  return new Response(null, {
    status: 204,
    headers: {
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': 'content-type, x-telemetry-env',
      'cache-control': 'no-store',
    },
  })
}

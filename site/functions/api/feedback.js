/**
 * Cloudflare Pages Function：桌面端用户主动反馈接收端点（写入 D1 `TELEMETRY_DB`）。
 *
 * 隐私与安全约束：
 *  - 只接受 `bug` / `feature` / `other` 分类，绝不落盘提示词、路径、密钥或 IP 地址；
 *  - 请求体限 8 KiB，正文限 2000 字，联系方式限 120 字，context 只保留扁平标量白名单字段；
 *  - 按 install_id 限流（1 小时最多 5 条）与 5 分钟内完全重复正文去重；
 *  - 若 Cloudflare Dashboard 尚未绑定 D1 变量 `TELEMETRY_DB`，静默返回 202；
 *  - 可选 `env.FEEDBACK_WEBHOOK_URL`：写入成功后通过 `waitUntil` 异步推送通知，失败不影响主响应。
 */

const MAX_BODY_BYTES = 8192
const MAX_MESSAGE_CHARS = 2000
const MAX_CONTACT_CHARS = 120
const MAX_CONTEXT_CHARS = 1024
const MAX_CONTEXT_KEYS = 16
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000
const RATE_LIMIT_MAX = 5
const DEDUP_WINDOW_MS = 5 * 60 * 1000
const WEBHOOK_TIMEOUT_MS = 5000
const INSTALL_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/

export const ALLOWED_CATEGORIES = new Set(['bug', 'feature', 'other'])

const FORBIDDEN_CONTEXT_KEYS = new Set([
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
  'contact',
  'cookie',
  'authorization',
  'password',
  'secret',
])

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

/** 保留换行符 `\n`，清除其余 ASCII 控制字符。 */
function cleanMessage(value) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '')
    .trim()
}

export function sanitizeFeedbackContext(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return '{}'
  const out = {}
  let count = 0
  for (const [key, value] of Object.entries(raw)) {
    if (count >= MAX_CONTEXT_KEYS) break
    const cleanKey = cleanText(key, 40)
    if (!cleanKey || FORBIDDEN_CONTEXT_KEYS.has(cleanKey.toLowerCase())) continue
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
  const encoded = JSON.stringify(out)
  return encoded.length <= MAX_CONTEXT_CHARS ? encoded : '{}'
}

function buildWebhookBody(webhookUrl, record) {
  const snippet = record.message.length > 260 ? `${record.message.slice(0, 260)}…` : record.message
  const lines = [
    `[AIGC Studio Feedback] #${record.category}`,
    `Version: ${record.appVersion || '-'} | OS: ${record.os || '-'} | Lang: ${record.lang || '-'}`,
    `Message: ${snippet}`,
  ]
  if (record.contact) lines.push(`Contact: ${record.contact}`)
  if (record.context && record.context !== '{}') lines.push(`Context: ${record.context}`)
  const summary = lines.join('\n')

  let host = ''
  try {
    host = new URL(webhookUrl).hostname.toLowerCase()
  } catch {}
  if (host.includes('feishu.cn') || host.includes('larksuite.com')) {
    return JSON.stringify({ msg_type: 'text', content: { text: summary } })
  }
  if (host.includes('discord.com') || host.includes('discordapp.com')) {
    return JSON.stringify({ content: summary })
  }
  return JSON.stringify({ text: summary, feedback: record })
}

async function dispatchWebhook(webhookUrl, record) {
  let parsed
  try {
    parsed = new URL(String(webhookUrl || '').trim())
  } catch {
    return
  }
  const allowed =
    parsed.protocol === 'https:'
    || (parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'))
  if (!allowed) return
  try {
    await fetch(parsed.toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: buildWebhookBody(parsed.toString(), record),
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    })
  } catch {
    // Webhook 通知失败不影响主请求状态。
  }
}

export async function handleFeedbackPost(request, env, ctx = null) {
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

  const category = cleanText(body.category, 24)
  if (!ALLOWED_CATEGORIES.has(category)) {
    return jsonResponse({ ok: false, error: 'invalid_category' }, 400)
  }

  const message = cleanMessage(body.message)
  if (!message) {
    return jsonResponse({ ok: false, error: 'empty_message' }, 400)
  }
  if (message.length > MAX_MESSAGE_CHARS) {
    return jsonResponse({ ok: false, error: 'message_too_long' }, 400)
  }

  const installId = cleanText(body.installId, 64)
  if (!INSTALL_ID_RE.test(installId)) {
    return jsonResponse({ ok: false, error: 'invalid_install_id' }, 400)
  }

  const contact = cleanText(body.contact, MAX_CONTACT_CHARS)
  const appVersion = cleanText(body.version, 32)
  const os = cleanText(body.os, 24)
  const lang = cleanText(body.lang, 16)
  const country = cleanText(String(request.cf?.country || ''), 8)
  const context = sanitizeFeedbackContext(body.context)
  const ts = Date.now()

  const db = env?.TELEMETRY_DB
  if (!db || typeof db.prepare !== 'function') {
    return jsonResponse({ ok: true, skipped: true }, 202)
  }

  try {
    const rateRow = await db
      .prepare('SELECT COUNT(*) AS cnt FROM feedback WHERE install_id = ? AND ts >= ?')
      .bind(installId, ts - RATE_LIMIT_WINDOW_MS)
      .first()
    if (Number(rateRow?.cnt ?? 0) >= RATE_LIMIT_MAX) {
      return jsonResponse({ ok: false, error: 'rate_limited' }, 429)
    }

    const dedupRow = await db
      .prepare('SELECT id FROM feedback WHERE install_id = ? AND ts >= ? AND message = ? LIMIT 1')
      .bind(installId, ts - DEDUP_WINDOW_MS, message)
      .first()
    if (dedupRow) {
      return jsonResponse({ ok: true, deduplicated: true }, 200)
    }

    await db
      .prepare(
        'INSERT INTO feedback (ts, install_id, category, message, contact, app_version, os, lang, country, context, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(ts, installId, category, message, contact, appVersion, os, lang, country, context, 'new')
      .run()

    const webhookUrl = typeof env?.FEEDBACK_WEBHOOK_URL === 'string' ? env.FEEDBACK_WEBHOOK_URL.trim() : ''
    if (webhookUrl) {
      const task = dispatchWebhook(webhookUrl, {
        ts,
        category,
        message,
        contact,
        appVersion,
        os,
        lang,
        country,
        context,
      })
      if (typeof ctx?.waitUntil === 'function') {
        ctx.waitUntil(task)
      } else {
        void task
      }
    }

    return jsonResponse({ ok: true }, 200)
  } catch {
    return jsonResponse({ ok: false, error: 'storage_error' }, 500)
  }
}

export async function onRequestPost(context) {
  return handleFeedbackPost(context.request, context.env, context)
}

export async function onRequestOptions() {
  return new Response(null, {
    status: 204,
    headers: {
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': 'content-type',
      'cache-control': 'no-store',
    },
  })
}

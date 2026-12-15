#!/usr/bin/env node
/**
 * 应用内用户反馈（云端 Pages Function + 本地 Host 脱敏转发 + /api/feedback 路由）离线回归。
 *
 * 运行：node test/feedback.mjs
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createAppConfig } from '../server/app-config.js'
import { submitFeedback } from '../server/feedback.js'
import { createFeedbackRoutes } from '../server/routes/feedback.js'
import { handleFeedbackPost, onRequestOptions } from '../site/functions/api/feedback.js'
import { createCheckRunner } from './helpers/check.mjs'
import { closeServer, json, startHost } from './helpers/fake-context.mjs'

const { check, summary } = createCheckRunner()
const silentLog = { debug() {}, info() {}, warn() {}, error() {} }
const tempDirs = []
const FEEDBACK_ENV_KEYS = ['AIGC_STUDIO_DEV', 'AIGC_FEEDBACK_ENDPOINT']

async function makeDir(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function withEnv(vars, run) {
  const saved = new Map()
  for (const key of FEEDBACK_ENV_KEYS) saved.set(key, process.env[key])
  try {
    for (const key of FEEDBACK_ENV_KEYS) delete process.env[key]
    Object.assign(process.env, vars)
    return await run()
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

/** 模拟内存版 D1 数据库（支持限流 COUNT、去重查询与 INSERT）。 */
function createMockD1() {
  const rows = []
  return {
    rows,
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async first() {
              if (sql.includes('COUNT(*) AS cnt')) {
                const [installId, sinceTs] = args
                const cnt = rows.filter((r) => r.install_id === installId && r.ts >= sinceTs).length
                return { cnt }
              }
              if (sql.includes('SELECT id FROM feedback')) {
                const [installId, sinceTs, message] = args
                const hit = rows.find(
                  (r) => r.install_id === installId && r.ts >= sinceTs && r.message === message,
                )
                return hit ? { id: hit.id } : null
              }
              return null
            },
            async run() {
              if (sql.startsWith('INSERT INTO feedback')) {
                const [ts, install_id, category, message, contact, app_version, os, lang, country, context, status] = args
                rows.push({
                  id: rows.length + 1,
                  ts,
                  install_id,
                  category,
                  message,
                  contact,
                  app_version,
                  os,
                  lang,
                  country,
                  context,
                  status,
                })
                return { success: true }
              }
              return { success: true }
            },
          }
        },
      }
    },
  }
}

async function startMockUpstream({ status = 200, responseBody = { ok: true }, delayMs = 0 } = {}) {
  const hits = []
  const server = createServer((req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('end', () => {
      try {
        hits.push(JSON.parse(raw))
      } catch {
        hits.push({ unparsable: raw })
      }
      setTimeout(() => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify(responseBody))
      }, delayMs)
    })
  })
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', resolveListen)
  })
  const { port } = server.address()
  return { hits, endpoint: `http://127.0.0.1:${port}/api/feedback`, close: () => closeServer(server) }
}

try {
  await check('云端：校验入参、体积上限、敏感字段剥离、202 降级与 OPTIONS 预检', async () => {
    const reqInit = (body) =>
      new Request('https://aigc-studio-8rj.pages.dev/api/feedback', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      })

    const optsRes = await onRequestOptions()
    assert.equal(optsRes.status, 204)

    // 未绑定 TELEMETRY_DB 时静默 202
    const skipped = await handleFeedbackPost(
      reqInit({
        installId: 'install-12345678',
        category: 'feature',
        message: '希望支持批量重命名',
      }),
      {},
    )
    assert.equal(skipped.status, 202)
    assert.deepEqual(await skipped.json(), { ok: true, skipped: true })

    const db = createMockD1()
    const env = { TELEMETRY_DB: db }

    // 非法 category -> 400
    const badCat = await handleFeedbackPost(
      reqInit({ installId: 'install-12345678', category: 'hack', message: 'hi' }),
      env,
    )
    assert.equal(badCat.status, 400)

    // 空 message -> 400
    const emptyMsg = await handleFeedbackPost(
      reqInit({ installId: 'install-12345678', category: 'bug', message: '  \n\t ' }),
      env,
    )
    assert.equal(emptyMsg.status, 400)

    // 超 2000 字 -> 400
    const tooLongMsg = await handleFeedbackPost(
      reqInit({ installId: 'install-12345678', category: 'bug', message: 'a'.repeat(2001) }),
      env,
    )
    assert.equal(tooLongMsg.status, 400)

    // 超 8 KiB 请求体 -> 413
    const tooLargeBody = await handleFeedbackPost(
      reqInit({
        installId: 'install-12345678',
        category: 'other',
        message: 'ok',
        extra: 'x'.repeat(8300),
      }),
      env,
    )
    assert.equal(tooLargeBody.status, 413)

    // 正常写入并彻底剥离敏感键
    const ok = await handleFeedbackPost(
      reqInit({
        installId: 'install-12345678',
        category: 'bug',
        message: 'Line 1\r\nLine 2\u0007',
        contact: 'user@example.com',
        version: '0.24.1',
        os: 'win32',
        lang: 'zh',
        context: {
          view: 'studio',
          provider: 'local-gpu',
          prompt: 'secret prompt must be stripped',
          apiKey: 'sk-secret',
          path: 'C:/Users/alice/outputs/1.png',
          token: 'ghp_secret',
          workspace: 'D:/secret',
          hasProxyEnv: true,
        },
      }),
      env,
    )
    assert.equal(ok.status, 200)
    assert.equal(db.rows.length, 1)
    assert.equal(db.rows[0].message, 'Line 1\nLine 2')
    const savedContext = JSON.parse(db.rows[0].context)
    assert.deepEqual(savedContext, {
      view: 'studio',
      provider: 'local-gpu',
      hasProxyEnv: true,
    })
  })

  await check('云端：5 分钟重复去重、1 小时 5 次限流 (429) 与可选 Webhook waitUntil 推送', async () => {
    const db = createMockD1()
    const webhookHits = []
    const webhookServer = createServer((req, res) => {
      let raw = ''
      req.setEncoding('utf8')
      req.on('data', (chunk) => {
        raw += chunk
      })
      req.on('end', () => {
        webhookHits.push(JSON.parse(raw))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"ok":true}')
      })
    })
    await new Promise((r) => webhookServer.listen(0, '127.0.0.1', r))
    const { port } = webhookServer.address()
    const pendingWaitUntil = []
    const ctx = { waitUntil: (promise) => pendingWaitUntil.push(promise) }
    const env = {
      TELEMETRY_DB: db,
      FEEDBACK_WEBHOOK_URL: `http://127.0.0.1:${port}/webhook`,
    }

    const makeReq = (message) =>
      new Request('https://aigc-studio-8rj.pages.dev/api/feedback', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          installId: 'rate-limit-user-01',
          category: 'bug',
          message,
          version: '0.24.1',
          os: 'win32',
          lang: 'zh',
        }),
      })

    try {
      const first = await handleFeedbackPost(makeReq('first bug'), env, ctx)
      assert.equal(first.status, 200)
      assert.deepEqual(await first.json(), { ok: true })

      // 相同正文 5 分钟内去重
      const dup = await handleFeedbackPost(makeReq('first bug'), env, ctx)
      assert.equal(dup.status, 200)
      assert.deepEqual(await dup.json(), { ok: true, deduplicated: true })
      assert.equal(db.rows.length, 1)

      // 再提交 4 条不同正文（共 5 条）均通过
      for (let i = 2; i <= 5; i += 1) {
        const res = await handleFeedbackPost(makeReq(`bug #${i}`), env, ctx)
        assert.equal(res.status, 200)
      }
      assert.equal(db.rows.length, 5)

      // 第 6 条触发 429 限流
      const limited = await handleFeedbackPost(makeReq('bug #6'), env, ctx)
      assert.equal(limited.status, 429)
      assert.deepEqual(await limited.json(), { ok: false, error: 'rate_limited' })

      await Promise.all(pendingWaitUntil)
      assert.equal(webhookHits.length, 5)
    } finally {
      await closeServer(webhookServer)
    }
  })

  await check('Host：telemetryEnabled=false 仍可主动提交；includeDiagnostics=false 不带上下文', async () => {
    const dataDir = await makeDir('aigc-feedback-cfg-')
    const appConfig = createAppConfig({ dataDir, log: silentLog })
    await appConfig.whenReady()
    await appConfig.saveSettings({ telemetry: { enabled: false } })
    assert.equal(appConfig.getTelemetry().enabled, false)

    const upstream = await startMockUpstream({ status: 200, responseBody: { ok: true } })
    const routes = createFeedbackRoutes({
      appConfig,
      config: { provider: 'local-gpu', fallbackTunnelCommand: ['cloudflared'] },
      settings: { current: () => ({ provider: 'local-gpu', hfToken: 'hf_secret' }) },
      session: { snapshot: () => ({ state: 'ready', startedAt: 1000, readyAt: 2000 }) },
      appVersion: '0.24.1',
      log: silentLog,
      endpoint: upstream.endpoint,
    })
    const host = await startHost(routes)

    try {
      // 关闭遥测后依然正常提交并附带脱敏快照
      const withDiag = await json(host.origin, '/api/feedback', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          category: 'bug',
          message: '模型加载慢',
          contact: 'dev@example.com',
          includeDiagnostics: true,
          clientContext: {
            view: 'studio',
            presetId: 'flux2-klein-4b',
            lastErrorCode: 'model_load_failed',
            prompt: 'must-never-appear',
          },
        }),
      })
      assert.equal(withDiag.status, 200)
      assert.equal(withDiag.body.ok, true)
      assert.equal(upstream.hits.length, 1)
      assert.equal(upstream.hits[0].installId, appConfig.getTelemetry().installId)
      assert.equal(upstream.hits[0].context.provider, 'local-gpu')
      assert.equal(upstream.hits[0].context.sessionState, 'ready')
      assert.equal(upstream.hits[0].context.hasHfToken, true)
      assert.equal(upstream.hits[0].context.presetId, 'flux2-klein-4b')
      assert.equal(upstream.hits[0].context.lastErrorCode, 'model_load_failed')
      assert.equal(Object.hasOwn(upstream.hits[0].context, 'prompt'), false)

      // includeDiagnostics: false 时 context 为空对象
      const noDiag = await json(host.origin, '/api/feedback', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          category: 'feature',
          message: '希望增加快捷键提示',
          includeDiagnostics: false,
          clientContext: { view: 'gallery', presetId: 'sdxl-base' },
        }),
      })
      assert.equal(noDiag.status, 200)
      assert.equal(upstream.hits.length, 2)
      assert.deepEqual(upstream.hits[1].context, {})
    } finally {
      await closeServer(host.server)
      await upstream.close()
    }
  })

  await check('Host：AIGC_STUDIO_DEV=1 无自定义 endpoint 时走 dry-run 不发外网', async () => {
    const dataDir = await makeDir('aigc-feedback-dev-')
    const appConfig = createAppConfig({ dataDir, log: silentLog })
    await appConfig.whenReady()
    await withEnv({ AIGC_STUDIO_DEV: '1', AIGC_FEEDBACK_ENDPOINT: '' }, async () => {
      const res = await submitFeedback(
        { appConfig, appVersion: '0.24.1', log: silentLog },
        { category: 'other', message: 'dev dry run check', includeDiagnostics: true },
      )
      assert.deepEqual(res, { ok: true, dryRun: true })
    })
  })

  await check('Host：空正文 / 超长 / 上游 429 / 网络失败均映射为结构化错误码', async () => {
    const dataDir = await makeDir('aigc-feedback-err-')
    const appConfig = createAppConfig({ dataDir, log: silentLog })
    await appConfig.whenReady()

    const empty = await submitFeedback(
      { appConfig, log: silentLog, sender: async () => ({ ok: true, status: 200, text: '{}' }) },
      { category: 'bug', message: '   ' },
    )
    assert.equal(empty.ok, false)
    assert.equal(empty.code, 'feedback_empty')
    assert.equal(empty.status, 400)

    const tooLong = await submitFeedback(
      { appConfig, log: silentLog, sender: async () => ({ ok: true, status: 200, text: '{}' }) },
      { category: 'bug', message: 'x'.repeat(2001) },
    )
    assert.equal(tooLong.ok, false)
    assert.equal(tooLong.code, 'feedback_too_long')
    assert.equal(tooLong.status, 400)

    const rateLimited = await submitFeedback(
      {
        appConfig,
        log: silentLog,
        sender: async () => ({ ok: false, status: 429, text: '{"ok":false,"error":"rate_limited"}' }),
      },
      { category: 'bug', message: 'too fast' },
    )
    assert.equal(rateLimited.ok, false)
    assert.equal(rateLimited.code, 'feedback_rate_limited')
    assert.equal(rateLimited.status, 429)

    const netErr = await submitFeedback(
      {
        appConfig,
        log: silentLog,
        sender: async () => {
          throw new Error('ECONNREFUSED')
        },
      },
      { category: 'bug', message: 'offline' },
    )
    assert.equal(netErr.ok, false)
    assert.equal(netErr.code, 'feedback_network_error')
    assert.equal(netErr.status, 502)
  })
} finally {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})))
}

summary()

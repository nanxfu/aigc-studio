#!/usr/bin/env node
/**
 * 桌面端匿名遥测（app-config.telemetry / createTelemetry / Pages Function）离线回归。
 *
 * 运行：node test/telemetry.mjs
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createAppConfig } from '../server/app-config.js'
import { createAppSettingsRoutes } from '../server/routes/app-settings.js'
import { startStandalone } from '../server/standalone.js'
import { createTelemetry } from '../server/telemetry.js'
import { handleTelemetryPost, LEGACY_CUTOFF_ISO } from '../site/functions/api/telemetry.js'
import { isBlockedProdTelemetryRequest } from './helpers/telemetry-guard.mjs'
import { createCheckRunner } from './helpers/check.mjs'
import { closeServer, json, startHost } from './helpers/fake-context.mjs'

const { check, summary } = createCheckRunner()
const silentLog = { debug() {}, info() {}, warn() {}, error() {} }
const tempDirs = []
const TELEMETRY_ENV_KEYS = ['AIGC_STUDIO_DEV', 'AIGC_STUDIO_TELEMETRY_DISABLED', 'AIGC_STUDIO_TELEMETRY_ENDPOINT']

async function makeDir(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

/** 临时改写进程环境，退出时恢复（createTelemetry 会实时读取 process.env）。 */
async function withEnv(vars, run) {
  const saved = new Map()
  for (const key of TELEMETRY_ENV_KEYS) saved.set(key, process.env[key])
  try {
    for (const key of TELEMETRY_ENV_KEYS) delete process.env[key]
    Object.assign(process.env, vars)
    return await run()
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

/** 本地接收端：记录 dev 模式下不应出现的对外上报。 */
async function startCaptureServer() {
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
      res.writeHead(202, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })
  })
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', resolveListen)
  })
  const { port } = server.address()
  return { hits, endpoint: `http://127.0.0.1:${port}/api/telemetry`, close: () => closeServer(server) }
}

try {
  await check('app-config 默认开启遥测并持久化匿名 installId，公开视图隐藏 installId', async () => {
    const dataDir = await makeDir('aigc-telemetry-cfg-')
    const appConfig = createAppConfig({ dataDir, log: silentLog })
    await appConfig.whenReady()

    const internal = appConfig.getTelemetry()
    assert.equal(internal.enabled, true)
    assert.match(internal.installId, /^[a-zA-Z0-9_-]{8,64}$/)

    const pub = appConfig.publicSettingsView()
    assert.deepEqual(pub.telemetry, { enabled: true, active: true })
    assert.equal(Object.hasOwn(pub.telemetry, 'installId'), false)

    // 重启后保持同一个 installId
    const appConfig2 = createAppConfig({ dataDir, log: silentLog })
    await appConfig2.whenReady()
    assert.equal(appConfig2.getTelemetry().installId, internal.installId)
  })

  await check('/api/app-settings 可开关 telemetry.enabled 并持久化，非法值返回 400', async () => {
    const dataDir = await makeDir('aigc-telemetry-route-')
    const appConfig = createAppConfig({ dataDir, log: silentLog })
    await appConfig.whenReady()
    const routes = createAppSettingsRoutes({ appConfig, version: '0.16.0', log: silentLog })
    const host = await startHost(routes)
    try {
      const bad = await json(host.origin, '/api/app-settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ telemetry: { enabled: 'yes' } }),
      })
      assert.equal(bad.status, 400)

      const off = await json(host.origin, '/api/app-settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ telemetry: { enabled: false } }),
      })
      assert.equal(off.status, 200)
      assert.deepEqual(off.body.settings.telemetry, { enabled: false, active: false })

      const saved = JSON.parse(await readFile(join(dataDir, 'app-config.json'), 'utf8'))
      assert.equal(saved.telemetry.enabled, false)
    } finally {
      await closeServer(host.server)
    }
  })

  await check('createTelemetry 测试进程默认禁用外部请求；mock sender 验证脱敏与开关控制', async () => {
    const dataDir = await makeDir('aigc-telemetry-send-')
    const appConfig = createAppConfig({ dataDir, log: silentLog })
    await appConfig.whenReady()

    // 未传入自定义 sender 时，test/ 目录脚本下默认禁用外部发送
    const defaultInstance = createTelemetry({ appConfig, version: '0.16.0', log: silentLog })
    assert.equal(defaultInstance.enabled, false)
    assert.equal(defaultInstance.track('app_launch', { provider: 'kaggle' }), false)

    const sent = []
    const telemetry = createTelemetry({
      appConfig,
      version: '0.16.0',
      getLang: () => 'zh',
      log: silentLog,
      sender: async (endpoint, payload) => {
        sent.push({ endpoint, payload })
      },
    })

    assert.equal(telemetry.enabled, true)
    assert.equal(
      telemetry.track('generate_done', {
        provider: 'kaggle',
        presetId: 'z-image-turbo',
        prompt: 'secret prompt must be stripped',
        apiKey: 'sk-secret',
        path: 'C:/secret/a.png',
        seconds: 4.2,
      }),
      true,
    )
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(sent.length, 1)
    assert.equal(sent[0].payload.event, 'generate_done')
    assert.equal(sent[0].payload.version, '0.16.0')
    assert.equal(sent[0].payload.lang, 'zh')
    assert.deepEqual(sent[0].payload.props, {
      provider: 'kaggle',
      presetId: 'z-image-turbo',
      seconds: 4.2,
    })

    // 关闭开关后立即停止上报
    await appConfig.saveSettings({ telemetry: { enabled: false } })
    assert.equal(telemetry.track('workshop_op', { action: 'vectorize' }), false)
    assert.equal(telemetry.track('unknown_event', {}), false)
    telemetry.dispose()
  })

  await check('createTelemetry 在开发态（AIGC_STUDIO_DEV=1）不发起任何对外请求', async () => {
    const dataDir = await makeDir('aigc-telemetry-dev-')
    const appConfig = createAppConfig({ dataDir, log: silentLog })
    await appConfig.whenReady()
    const capture = await startCaptureServer()
    try {
      await withEnv({ AIGC_STUDIO_DEV: '1', AIGC_STUDIO_TELEMETRY_ENDPOINT: capture.endpoint }, async () => {
        // 即使给了显式 endpoint（相当于「开发端点收到了上报地址」），dev 模式也必须静默。
        const telemetry = createTelemetry({ appConfig, version: '0.19.1', log: silentLog })
        assert.equal(telemetry.enabled, false)
        assert.equal(telemetry.track('app_launch', { provider: 'kaggle' }), false)
        assert.equal(telemetry.track('generate_done', { seconds: 1 }), false)
        telemetry.dispose()
      })
      await new Promise((resolve) => setTimeout(resolve, 50))
      assert.equal(capture.hits.length, 0, '开发态不应有任何出站遥测请求')
    } finally {
      await capture.close()
    }
  })

  await check('startStandalone 在 AIGC_STUDIO_DEV=1 时关闭对外遥测，生产态仍上报', async () => {
    const capture = await startCaptureServer()
    try {
      const bootHost = async (prefix, dev) => {
        const dataDir = await makeDir(prefix)
        const workspace = await makeDir(`${prefix}ws-`)
        return startStandalone({
          AIGC_STUDIO_PORT: '0',
          AIGC_STUDIO_TOKEN: `telemetry-${dev ? 'dev' : 'prod'}-token`,
          AIGC_STUDIO_DATA_DIR: dataDir,
          AIGC_STUDIO_WORKSPACE: workspace,
          AIGC_STUDIO_WEB_DIST: join(dataDir, 'missing-web-dist'),
          AIGC_STUDIO_DEV: dev ? '1' : '0',
          AIGC_STUDIO_TELEMETRY_DISABLED: '',
        })
      }
      // 显式 endpoint 打开「非测试进程」通道，确保观测的是 dev 门闩而不是测试态兜底。
      await withEnv({ AIGC_STUDIO_TELEMETRY_ENDPOINT: capture.endpoint }, async () => {
        const devHost = await bootHost('aigc-telemetry-standalone-dev-', true)
        try {
          assert.equal(devHost.app.telemetry.enabled, false, '开发态必须关闭匿名遥测')
        // 设置页保留用户偏好，但生效状态必须如实标为不上报。
          assert.equal(devHost.appConfig.publicSettingsView().telemetry.enabled, true)
        assert.equal(devHost.appConfig.publicSettingsView().telemetry.active, false)
        } finally {
          await devHost.shutdown('test-dev')
        }
        await new Promise((resolve) => setTimeout(resolve, 50))
        assert.equal(capture.hits.length, 0, '开发态不应有出站遥测写入生产库')

        const prodHost = await bootHost('aigc-telemetry-standalone-prod-', false)
        try {
          assert.equal(prodHost.app.telemetry.enabled, true, '生产态应保持匿名遥测开启')
        assert.equal(prodHost.appConfig.publicSettingsView().telemetry.active, true)
        } finally {
          await prodHost.shutdown('test-prod')
        }
        // app_launch 在 settings 就绪后异步发出：轮询等待，不依赖固定窗口。
        const deadline = Date.now() + 3000
        while (capture.hits.length === 0 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
        assert.equal(capture.hits.length, 1, '生产态应上报一次 app_launch')
        assert.equal(capture.hits[0].event, 'app_launch')
      })
    } finally {
      await capture.close()
    }
  })

  await check('Cloudflare Pages Function 校验事件、脱敏并在绑定 D1 时写入', async () => {
    const reqInit = (body) =>
      new Request('https://aigc-studio-8rj.pages.dev/api/telemetry', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      })

    // 未绑定 D1 时静默 202
    const unconfigured = await handleTelemetryPost(
      reqInit({
        installId: 'install-12345678',
        event: 'app_launch',
        version: '0.16.0',
        os: 'win32',
        lang: 'zh',
        props: { provider: 'kaggle' },
      }),
      {},
    )
    assert.equal(unconfigured.status, 202)

    // 非法事件返回 400
    const badEvent = await handleTelemetryPost(
      reqInit({ installId: 'install-12345678', event: 'evil_event' }),
      {},
    )
    assert.equal(badEvent.status, 400)

    // 绑定 mock D1 后写入成功（legacy v1 截止前分流到旧表 events）
    const boundArgs = []
    const mockEnv = {
      TELEMETRY_DB: {
        prepare(sql) {
          assert.match(sql, /^INSERT INTO events /)
          return {
            bind(...args) {
              boundArgs.push(args)
              return { run: async () => ({ success: true }) }
            },
          }
        },
      },
    }
    if (Date.now() <= Date.parse(LEGACY_CUTOFF_ISO)) {
      const ok = await handleTelemetryPost(
        reqInit({
          installId: 'install-12345678',
          event: 'generate_fail',
          version: '0.16.0',
          os: 'win32',
          lang: 'en',
          props: { provider: 'colab', errorCode: 'session_timeout', nested: { bad: 1 } },
        }),
        mockEnv,
      )
      assert.equal(ok.status, 200)
      assert.equal(boundArgs.length, 1)
      assert.equal(boundArgs[0][1], 'install-12345678')
      assert.equal(boundArgs[0][2], 'generate_fail')
      assert.equal(boundArgs[0][3], '0.16.0')
      assert.equal(boundArgs[0][7], JSON.stringify({ provider: 'colab', errorCode: 'session_timeout' }))
    }

    // v2 事件写入纯净 events_v2、幂等去重、隔离非生产与 mock 设备
    const sqlLog = []
    const v2Env = {
      TELEMETRY_DB: {
        prepare(sql) {
          return {
            bind(...args) {
              return { run: async () => { sqlLog.push({ sql, args }); return { success: true } } }
            },
          }
        },
      },
    }
    const v2Res = await handleTelemetryPost(
      reqInit({
        schemaVer: 2,
        eventId: 'evt-v2-12345678',
        env: 'prod',
        channel: 'stable',
        installId: 'install-12345678',
        sessionId: 'sess-12345678',
        attemptId: 'att-12345678-a2',
        updateOwner: 'electron',
        event: 'session_fail',
        version: '0.24.1',
        os: 'win32',
        lang: 'zh',
        props: { provider: 'kaggle', errorCode: 'remote_start_timeout', lastStage: 'installing', attempts: 2 },
      }),
      v2Env,
    )
    assert.equal(v2Res.status, 200)
    assert.match(sqlLog[0].sql, /INSERT OR IGNORE INTO events_v2/)
    assert.equal(sqlLog[0].args[0], 'evt-v2-12345678')
    assert.equal(sqlLog[0].args[11], 'session_fail')
    assert.equal(sqlLog[0].args[12], 'kaggle')
    assert.equal(sqlLog[0].args[14], 'installing')
    assert.equal(sqlLog[0].args[15], 'remote_start_timeout')

    const mockRes = await handleTelemetryPost(
      reqInit({
        schemaVer: 2,
        eventId: 'evt-mock-12345678',
        env: 'prod',
        installId: 'install-12345678',
        event: 'generate_done',
        props: { provider: 'private-worker', device: 'Mock RTX 3090' },
      }),
      v2Env,
    )
    assert.equal(mockRes.status, 200)
    assert.match(sqlLog[1].sql, /INSERT OR IGNORE INTO events_nonprod/)
    assert.equal(sqlLog[1].args[2], 'mock_device')

    const ciHeaderRes = await handleTelemetryPost(
      new Request('https://aigc-studio-8rj.pages.dev/api/telemetry', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-telemetry-env': 'ci' },
        body: JSON.stringify({
          schemaVer: 2,
          eventId: 'evt-ci-12345678',
          env: 'prod',
          installId: 'install-12345678',
          event: 'app_launch',
          props: { provider: 'local-gpu' },
        }),
      }),
      v2Env,
    )
    assert.equal(ciHeaderRes.status, 200)
    assert.match(sqlLog[2].sql, /INSERT OR IGNORE INTO events_nonprod/)
    assert.equal(sqlLog[2].args[2], 'ci_header')

    // 测试态网络守卫必须拦截生产遥测端点请求
    assert.equal(isBlockedProdTelemetryRequest('https://aigc-studio-8rj.pages.dev/api/telemetry'), true)
    assert.equal(isBlockedProdTelemetryRequest('http://127.0.0.1:4321/api/telemetry'), false)
    assert.throws(() => globalThis.fetch('https://aigc-studio-8rj.pages.dev/api/telemetry', { method: 'POST' }))
  })
} finally {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})))
}

summary()

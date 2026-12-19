#!/usr/bin/env node
/**
 * 热更新 Phase 3 单测：双轨编排、Portable 热更解锁、验签/哈希篡改拦截、跨 ABI 冷更降级、
 * 防烧额度护栏、前端动作派生与诊断包字段扩展。
 *
 * 运行：node test/hot-update-phase3.mjs
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'

import { buildDiagnosticArchive } from '../electron/diagnostics-export.mjs'
import { createUpdater } from '../electron/updater.mjs'
import { createBundleManager } from '../electron/updater/bundle-manager.mjs'
import { createHotUpdater } from '../electron/updater/hot-updater.mjs'
import { resolveInstallForm } from '../electron/updater/policy.mjs'
import { SHELL_ABI } from '../electron/updater/shell-abi.mjs'
import { signHotManifest } from '../electron/updater/signing-keys.mjs'
import { createTarGz } from '../electron/updater/tar.mjs'
import { canInstallNow, normalizeUpdateState } from '../shared/update-state.js'
import { generateEd25519Keypair } from '../tools/build-hot-bundle.mjs'
import { canApplyUpdate, installActionKey, updateActionsOf, updateStatusKey } from '../web/logic/update.js'
import { createCheckRunner } from './helpers/check.mjs'

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const { check, summary } = createCheckRunner()
const silentLog = { debug() {}, info() {}, warn() {}, error() {} }

class StubAutoUpdater extends EventEmitter {
  constructor() {
    super()
    this.checkCalls = 0
    this.downloadCalls = 0
    this.onCheck = null
  }
  async checkForUpdates() {
    this.checkCalls += 1
    if (this.onCheck) return this.onCheck()
    this.emit('update-not-available', { version: '0.24.1' })
    return null
  }
  async downloadUpdate() {
    this.downloadCalls += 1
  }
  quitAndInstall() {}
  setFeedURL() {}
}

function makeTestTar(version) {
  return createTarGz([
    { name: 'package.json', data: JSON.stringify({ name: 'aigc-studio', type: 'module', version }) },
    { name: 'dist/web/index.html', data: `<!doctype html><h1>${version}</h1>` },
    { name: 'server/standalone.js', data: `export const version = ${JSON.stringify(version)}\n` },
  ])
}

async function startFeedServer(routes) {
  const hits = []
  const srv = createServer((req, res) => {
    const path = (req.url || '/').split('?')[0]
    hits.push(path)
    const entry = routes[path]
    if (!entry) {
      res.writeHead(404)
      res.end('not found')
      return
    }
    const body = typeof entry.body === 'function' ? entry.body() : entry.body
    const status = entry.status ?? 200
    res.writeHead(status, {
      'content-type': entry.contentType || 'application/octet-stream',
      'content-length': Buffer.byteLength(body),
    })
    res.end(body)
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const port = srv.address().port
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    hits,
    close: () => new Promise((resolve) => srv.close(resolve)),
  }
}

await check('运行形态双轨能力矩阵：Portable / macOS 解锁热更，应急开关可关闭热更', () => {
  const portable = resolveInstallForm({
    isPackaged: true,
    platform: 'win32',
    env: { PORTABLE_EXECUTABLE_FILE: 'D:\\aigc-portable.exe' },
    execPath: 'D:\\aigc-portable.exe',
    resourcesPath: 'D:\\resources',
    hasUpdateConfig: false,
  })
  assert.equal(portable.form, 'portable')
  assert.equal(portable.canAutoUpdate, false)
  assert.equal(portable.canColdUpdate, false)
  assert.equal(portable.canHotUpdate, true)

  const mac = resolveInstallForm({
    isPackaged: true,
    platform: 'darwin',
    env: {},
    execPath: '/Applications/AIGC Studio.app/Contents/MacOS/AIGC Studio',
    resourcesPath: '/Applications/AIGC Studio.app/Contents/Resources',
    hasUpdateConfig: false,
  })
  assert.equal(mac.form, 'mac-unsigned')
  assert.equal(mac.canColdUpdate, false)
  assert.equal(mac.canHotUpdate, true)

  const unpacked = resolveInstallForm({
    isPackaged: true,
    platform: 'win32',
    env: {},
    execPath: 'D:\\win-unpacked\\AIGC Studio.exe',
    resourcesPath: 'D:\\win-unpacked\\resources',
    hasUpdateConfig: true,
  })
  assert.equal(unpacked.canColdUpdate, false)
  assert.equal(unpacked.canHotUpdate, false)

  const nsisDisabled = resolveInstallForm({
    isPackaged: true,
    platform: 'win32',
    env: { AIGC_STUDIO_DISABLE_HOT_UPDATE: '1' },
    execPath: 'C:\\Program Files\\AIGC Studio\\AIGC Studio.exe',
    resourcesPath: 'C:\\Program Files\\AIGC Studio\\resources',
    hasUpdateConfig: true,
  })
  assert.equal(nsisDisabled.canColdUpdate, true)
  assert.equal(nsisDisabled.canHotUpdate, false)
})

await check('Portable 热更双轨全链路：检查 → 下载 → 护栏拦截 → 热切生效', async () => {
  const tmpRoot = await mkdtemp(join(os.tmpdir(), 'aigc-hot-p3-ok-'))
  const { publicKeyPem, privateKeyPem } = generateEd25519Keypair()
  const tarBuf = makeTestTar('0.25.1')
  const sha512 = createHash('sha512').update(tarBuf).digest('base64')
  const manifest = signHotManifest(
    {
      schema: 1,
      channel: 'stable',
      version: '0.25.1',
      minShellAbi: SHELL_ABI,
      maxShellAbi: SHELL_ABI,
      releaseDate: '2026-12-20T00:00:00.000Z',
      releaseName: 'hot-v0.25.1',
      releaseNotes: '- 快速热更新验证',
      bundle: {
        tag: 'hot-v0.25.1',
        fileName: 'aigc-studio-bundle-0.25.1.tar.gz',
        size: tarBuf.length,
        sha512,
      },
    },
    privateKeyPem,
    'k1',
  )
  const feed = await startFeedServer({
    '/hot-manifest.json': { body: JSON.stringify(manifest), contentType: 'application/json' },
    '/aigc-studio-bundle-0.25.1.tar.gz': { body: tarBuf },
  })

  try {
    const bm = createBundleManager({
      dataDir: join(tmpRoot, 'data'),
      shellVersion: '0.24.1',
      shellAppPath: REPO_ROOT,
      logger: silentLog,
    })
    bm.resolveStartupBundle()

    const devEnv = {
      AIGC_STUDIO_UPDATE_DEV: '1',
      AIGC_STUDIO_HOT_PUBKEY: publicKeyPem,
    }
    const hotUpdater = createHotUpdater({ bundleManager: bm, env: devEnv, logger: silentLog })

    let sessionState = 'ready'
    const appliedVersions = []
    const portablePolicy = {
      form: 'portable',
      mode: 'readonly',
      canAutoUpdate: false,
      canColdUpdate: false,
      canHotUpdate: true,
      forcedDev: true,
      feedUrl: feed.baseUrl,
    }

    const updater = await createUpdater({
      policy: portablePolicy,
      bundleManager: bm,
      hotUpdater,
      currentVersion: '0.24.1',
      log: silentLog,
      getSettings: async () => ({ updateCheck: true, updateSource: 'custom', updateMirrorUrl: feed.baseUrl }),
      getServerState: async () => ({
        ok: true,
        at: Date.now(),
        session: { state: sessionState },
        queue: { running: false, pending: 0 },
        jobs: [],
      }),
      onHotInstallReady: async (version) => {
        appliedVersions.push(version)
        return { ok: true, version }
      },
    })

    const checked = await updater.check({ manual: true })
    assert.equal(checked.status, 'available')
    assert.equal(checked.updateKind, 'hot')
    assert.equal(checked.latest, '0.25.1')
    assert.equal(canApplyUpdate(checked), true)

    const downloaded = await updater.download()
    assert.equal(downloaded.status, 'downloaded')
    assert.equal(downloaded.updateKind, 'hot')
    assert.equal(bm.isBundleReady('0.25.1'), true)

    // 护栏拦截：云端会话活跃时禁止热切
    const blocked = await updater.install()
    assert.deepEqual(blocked, { ok: false, reason: 'session_active' })
    assert.equal(appliedVersions.length, 0)

    // 会话空闲后放行热切
    sessionState = 'absent'
    const applied = await updater.install()
    assert.deepEqual(applied, { ok: true, reason: null })
    assert.deepEqual(appliedVersions, ['0.25.1'])
    assert.equal(updater.getState().status, 'up-to-date')
    assert.equal(updater.getState().bundleVersion, '0.25.1')
  } finally {
    await feed.close()
    await rm(tmpRoot, { recursive: true, force: true })
  }
})

await check('安全拦截：篡改 hot-manifest 签名立即报 signature 且绝不下载压缩包；篡改包体报 checksum', async () => {
  const tmpRoot = await mkdtemp(join(os.tmpdir(), 'aigc-hot-p3-tamper-'))
  const { publicKeyPem, privateKeyPem } = generateEd25519Keypair()
  const tarBuf = makeTestTar('0.25.2')
  const sha512 = createHash('sha512').update(tarBuf).digest('base64')
  const signed = signHotManifest(
    {
      schema: 1,
      channel: 'stable',
      version: '0.25.2',
      minShellAbi: SHELL_ABI,
      maxShellAbi: SHELL_ABI,
      releaseDate: '2026-12-20T00:00:00.000Z',
      releaseName: 'hot-v0.25.2',
      releaseNotes: null,
      bundle: {
        tag: 'hot-v0.25.2',
        fileName: 'aigc-studio-bundle-0.25.2.tar.gz',
        size: tarBuf.length,
        sha512,
      },
    },
    privateKeyPem,
    'k1',
  )

  let serveTamperedManifest = true
  const feed = await startFeedServer({
    '/hot-manifest.json': {
      body: () =>
        JSON.stringify(
          serveTamperedManifest ? { ...signed, version: '0.25.9' } : signed,
        ),
      contentType: 'application/json',
    },
    '/aigc-studio-bundle-0.25.2.tar.gz': {
      body: Buffer.concat([tarBuf.subarray(0, tarBuf.length - 1), Buffer.from([tarBuf[tarBuf.length - 1] ^ 0xff])]),
    },
  })

  try {
    const bm = createBundleManager({
      dataDir: join(tmpRoot, 'data'),
      shellVersion: '0.24.1',
      shellAppPath: REPO_ROOT,
      logger: silentLog,
    })
    bm.resolveStartupBundle()

    const hotUpdater = createHotUpdater({
      bundleManager: bm,
      env: { AIGC_STUDIO_UPDATE_DEV: '1', AIGC_STUDIO_HOT_PUBKEY: publicKeyPem },
      logger: silentLog,
    })

    const updater = await createUpdater({
      policy: {
        form: 'nsis',
        mode: 'electron-updater',
        canAutoUpdate: true,
        canColdUpdate: true,
        canHotUpdate: true,
        forcedDev: true,
        feedUrl: feed.baseUrl,
      },
      autoUpdater: new StubAutoUpdater(),
      bundleManager: bm,
      hotUpdater,
      currentVersion: '0.24.1',
      log: silentLog,
      getSettings: async () => ({ updateCheck: true, updateSource: 'custom', updateMirrorUrl: feed.baseUrl }),
    })

    // 1) 篡改 manifest 字段 -> 验签拦截，且从未请求 .tar.gz
    const badCheck = await updater.check({ manual: true })
    assert.equal(badCheck.status, 'error')
    assert.equal(badCheck.error.code, 'signature')
    assert.equal(feed.hits.includes('/aigc-studio-bundle-0.25.2.tar.gz'), false)

    // 2) manifest 合法但压缩包字节被篡改 -> 下载校验报 checksum
    serveTamperedManifest = false
    const okCheck = await updater.check({ manual: true })
    assert.equal(okCheck.status, 'available')
    const badDownload = await updater.download()
    assert.equal(badDownload.status, 'error')
    assert.equal(badDownload.error.code, 'checksum')
  } finally {
    await feed.close()
    await rm(tmpRoot, { recursive: true, force: true })
  }
})

await check('跨 ABI 自动降级走冷更新：NSIS 调 autoUpdater，Portable 走只读冷更新提示', async () => {
  const tmpRoot = await mkdtemp(join(os.tmpdir(), 'aigc-hot-p3-abi-'))
  const { publicKeyPem, privateKeyPem } = generateEd25519Keypair()
  const tarBuf = makeTestTar('0.26.0')
  const sha512 = createHash('sha512').update(tarBuf).digest('base64')
  const manifestAbi2 = signHotManifest(
    {
      schema: 1,
      channel: 'stable',
      version: '0.26.0',
      minShellAbi: 2,
      maxShellAbi: 2,
      releaseDate: '2026-12-20T00:00:00.000Z',
      releaseName: 'hot-v0.26.0',
      releaseNotes: null,
      bundle: {
        tag: 'hot-v0.26.0',
        fileName: 'aigc-studio-bundle-0.26.0.tar.gz',
        size: tarBuf.length,
        sha512,
      },
    },
    privateKeyPem,
    'k1',
  )
  const feed = await startFeedServer({
    '/hot-manifest.json': { body: JSON.stringify(manifestAbi2), contentType: 'application/json' },
  })

  try {
    const bm = createBundleManager({
      dataDir: join(tmpRoot, 'data'),
      shellVersion: '0.24.1',
      shellAppPath: REPO_ROOT,
      shellAbi: 1,
      logger: silentLog,
    })
    bm.resolveStartupBundle()
    const hotUpdater = createHotUpdater({
      bundleManager: bm,
      env: { AIGC_STUDIO_UPDATE_DEV: '1', AIGC_STUDIO_HOT_PUBKEY: publicKeyPem },
      logger: silentLog,
    })

    // NSIS：ABI 不兼容时自动路由到 electron-updater 冷更新
    const fakeAuto = new StubAutoUpdater()
    fakeAuto.onCheck = async () => {
      fakeAuto.emit('update-available', { version: '0.26.0', releaseName: 'AIGC Studio 0.26.0' })
    }
    const nsisUpdater = await createUpdater({
      policy: {
        form: 'nsis',
        mode: 'electron-updater',
        canAutoUpdate: true,
        canColdUpdate: true,
        canHotUpdate: true,
        forcedDev: true,
        feedUrl: feed.baseUrl,
      },
      autoUpdater: fakeAuto,
      bundleManager: bm,
      hotUpdater,
      currentVersion: '0.24.1',
      log: silentLog,
      getSettings: async () => ({ updateCheck: true, updateSource: 'custom', updateMirrorUrl: feed.baseUrl }),
    })
    const nsisState = await nsisUpdater.check({ manual: true })
    assert.equal(fakeAuto.checkCalls, 1)
    assert.equal(nsisState.updateKind, 'cold')
    assert.equal(nsisState.status, 'available')
    assert.equal(nsisState.latest, '0.26.0')

    // Portable：ABI 不兼容时走只读冷更新提示（canDownload=false, primary='open-release'）
    const portableUpdater = await createUpdater({
      policy: {
        form: 'portable',
        mode: 'readonly',
        canAutoUpdate: false,
        canColdUpdate: false,
        canHotUpdate: true,
        forcedDev: true,
        feedUrl: feed.baseUrl,
      },
      bundleManager: bm,
      hotUpdater,
      currentVersion: '0.24.1',
      log: silentLog,
      getSettings: async () => ({ updateCheck: true, updateSource: 'custom', updateMirrorUrl: feed.baseUrl }),
      checkColdFallback: async () => ({
        latest: '0.26.0',
        hasUpdate: true,
        releaseUrl: 'https://github.com/nanxfu/aigc-studio/releases/tag/v0.26.0',
        releaseName: 'v0.26.0',
        checkedAt: new Date().toISOString(),
      }),
    })
    const portableState = await portableUpdater.check({ manual: true })
    assert.equal(portableState.updateKind, 'cold')
    assert.equal(portableState.status, 'available')
    assert.equal(canApplyUpdate(portableState), false)
    assert.equal(updateActionsOf(portableState).primary, 'open-release')
  } finally {
    await feed.close()
    await rm(tmpRoot, { recursive: true, force: true })
  }
})

await check('web/logic/update 动作派生与状态归一扩展（applying / hot 文案键 / Portable 护栏）', () => {
  const portableHotDownloaded = normalizeUpdateState({
    mode: 'readonly',
    form: 'portable',
    canAutoUpdate: false,
    canHotUpdate: true,
    updateKind: 'hot',
    current: '0.24.1',
    shellVersion: '0.24.1',
    bundleVersion: '0.24.1',
    shellAbi: 1,
    latest: '0.25.1',
    status: 'downloaded',
    installOnQuit: true,
  })
  assert.equal(portableHotDownloaded.status, 'downloaded')
  assert.equal(portableHotDownloaded.installOnQuit, true)
  assert.equal(installActionKey(portableHotDownloaded), 'studio.update.action.applyHotNow')
  assert.deepEqual(updateActionsOf(portableHotDownloaded), {
    canCheck: true,
    canDownload: false,
    canInstall: true,
    canInstallOnQuit: true,
    canOpenRelease: false,
    primary: 'install',
  })
  assert.deepEqual(
    canInstallNow({
      state: portableHotDownloaded,
      serverState: { ok: true, at: Date.now(), session: { state: 'absent' }, queue: { running: false, pending: 0 }, jobs: [] },
    }),
    { ok: true, reason: null },
  )

  const applyingState = normalizeUpdateState({
    ...portableHotDownloaded,
    status: 'applying',
  })
  assert.equal(applyingState.status, 'applying')
  assert.equal(updateStatusKey(applyingState), 'studio.update.status.applying')
  assert.equal(updateActionsOf(applyingState).canCheck, false)

  const coldState = normalizeUpdateState({
    mode: 'electron-updater',
    form: 'nsis',
    canAutoUpdate: true,
    updateKind: 'cold',
    current: '0.24.1',
    latest: '0.26.0',
    status: 'downloaded',
  })
  assert.equal(installActionKey(coldState), 'studio.update.action.installNow')
})

await check('热更新后台静默预下载：默认开启自动准备与退出应用、取消保留、关闭开关、失败退避、繁忙延后与 dispose', async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  const makeManifest = (version, shellAbi = 1) => ({
    schema: 1,
    channel: 'stable',
    version,
    minShellAbi: shellAbi,
    maxShellAbi: shellAbi,
    releaseDate: '2026-12-20T00:00:00.000Z',
    releaseName: `hot-v${version}`,
    releaseNotes: `- 自动预下载 ${version}`,
    bundle: {
      tag: `hot-v${version}`,
      fileName: `aigc-studio-bundle-${version}.tar.gz`,
      size: 1024,
      sha512: 'a'.repeat(86) + '==',
    },
  })

  const makePortablePolicy = () => ({
    form: 'portable',
    mode: 'readonly',
    canAutoUpdate: false,
    canColdUpdate: false,
    canHotUpdate: true,
    forcedDev: false,
    feedUrl: '',
  })

  // 1) 默认 autoHotUpdate=true：check() 立即返回 available，随后后台预下载并置 installOnQuit=true；
  //    用户取消退出应用后，同一版本再次 check() 不覆盖用户决定；出现更高版本时重新开启。
  {
    let currentManifest = makeManifest('0.25.2')
    const readyVersions = new Set()
    let downloadCalls = 0
    const fakeBm = {
      getActiveVersion: () => '0.25.0',
      getShellAbi: () => 1,
      getLastRollbackNotice: () => null,
      isBundleReady: (v) => readyVersions.has(v),
    }
    const fakeHot = {
      check: async () => ({ status: 'available', manifest: currentManifest }),
      download: async ({ manifest }) => {
        downloadCalls += 1
        readyVersions.add(manifest.version)
        return { version: manifest.version }
      },
    }
    const updater = await createUpdater({
      policy: makePortablePolicy(),
      bundleManager: fakeBm,
      hotUpdater: fakeHot,
      currentVersion: '0.25.0',
      log: silentLog,
      autoDownloadDelayMs: 20,
      getSettings: async () => ({ updateCheck: true, updateSource: 'github', updateMirrorUrl: '' }),
      getServerState: async () => ({ ok: true, at: Date.now(), session: { state: 'absent' }, queue: { running: false, pending: 0 }, jobs: [] }),
    })
    try {
      const checked = await updater.check()
      assert.equal(checked.status, 'available')
      assert.equal(updater.isAutoHotUpdateEnabled(), true)

      await sleep(80)
      assert.equal(downloadCalls, 1)
      assert.equal(updater.getState().status, 'downloaded')
      assert.equal(updater.getState().installOnQuit, true)

      // 用户手动取消退出应用，再 check 同版本必须保留 false
      updater.setInstallOnQuit(false)
      assert.equal(updater.getState().installOnQuit, false)
      const recheckedSame = await updater.check({ manual: true })
      assert.equal(recheckedSame.status, 'downloaded')
      assert.equal(recheckedSame.installOnQuit, false)

      // 新版本已就绪时应重新启用退出应用
      currentManifest = makeManifest('0.25.3')
      readyVersions.add('0.25.3')
      const recheckedNew = await updater.check({ manual: true })
      assert.equal(recheckedNew.status, 'downloaded')
      assert.equal(recheckedNew.latest, '0.25.3')
      assert.equal(recheckedNew.installOnQuit, true)
    } finally {
      updater.dispose()
    }
  }

  // 2) autoHotUpdate=false：不发起后台预下载
  {
    let downloadCalls = 0
    const updater = await createUpdater({
      policy: makePortablePolicy(),
      bundleManager: {
        getActiveVersion: () => '0.25.0',
        getShellAbi: () => 1,
        getLastRollbackNotice: () => null,
        isBundleReady: () => false,
      },
      hotUpdater: {
        check: async () => ({ status: 'available', manifest: makeManifest('0.25.4') }),
        download: async () => { downloadCalls += 1 },
      },
      currentVersion: '0.25.0',
      log: silentLog,
      autoDownloadDelayMs: 20,
      getSettings: async () => ({ updateCheck: true, autoHotUpdate: false, updateSource: 'github', updateMirrorUrl: '' }),
    })
    try {
      const checked = await updater.check()
      assert.equal(checked.status, 'available')
      assert.equal(updater.isAutoHotUpdateEnabled(), false)
      await sleep(80)
      assert.equal(downloadCalls, 0)
    } finally {
      updater.dispose()
    }
  }

  // 3) 后台下载失败：不标红（回到 available），退避窗口内不重触发，手动下载可绕过退避并报错
  {
    let nowMs = 100_000
    let downloadCalls = 0
    const updater = await createUpdater({
      policy: makePortablePolicy(),
      bundleManager: {
        getActiveVersion: () => '0.25.0',
        getShellAbi: () => 1,
        getLastRollbackNotice: () => null,
        isBundleReady: () => false,
      },
      hotUpdater: {
        check: async () => ({ status: 'available', manifest: makeManifest('0.25.5') }),
        download: async () => {
          downloadCalls += 1
          throw Object.assign(new Error('HTTP 503'), { status: 503 })
        },
      },
      currentVersion: '0.25.0',
      log: silentLog,
      now: () => nowMs,
      autoDownloadDelayMs: 15,
      autoDownloadBackoffBaseMs: 60_000,
      getSettings: async () => ({ updateCheck: true, autoHotUpdate: true, updateSource: 'github', updateMirrorUrl: '' }),
      getServerState: async () => ({ ok: true, at: nowMs, session: { state: 'absent' }, queue: { running: false, pending: 0 }, jobs: [] }),
    })
    try {
      await updater.check()
      await sleep(60)
      assert.equal(downloadCalls, 1)
      assert.equal(updater.getState().status, 'available')
      assert.equal(updater.getState().error, null)

      // 退避窗口内再 check 不应立即重下
      nowMs += 10_000
      await updater.check()
      await sleep(60)
      assert.equal(downloadCalls, 1)

      // 手动下载绕过退避并如实暴露错误
      const manualRes = await updater.download()
      assert.equal(downloadCalls, 2)
      assert.equal(manualRes.status, 'error')
      assert.equal(manualRes.error.code, 'http_5xx')
    } finally {
      updater.dispose()
    }
  }

  // 4) 队列繁忙时延后预下载；空闲后正常完成；dispose() 取消未触发定时器
  {
    let queueBusy = true
    let downloadCalls = 0
    const updater = await createUpdater({
      policy: makePortablePolicy(),
      bundleManager: {
        getActiveVersion: () => '0.25.0',
        getShellAbi: () => 1,
        getLastRollbackNotice: () => null,
        isBundleReady: () => false,
      },
      hotUpdater: {
        check: async () => ({ status: 'available', manifest: makeManifest('0.25.6') }),
        download: async () => { downloadCalls += 1 },
      },
      currentVersion: '0.25.0',
      log: silentLog,
      autoDownloadDelayMs: 15,
      autoDownloadBusyRetryMs: 35,
      getSettings: async () => ({ updateCheck: true, autoHotUpdate: true, updateSource: 'github', updateMirrorUrl: '' }),
      getServerState: async () => ({ ok: true, at: Date.now(), session: { state: 'absent' }, queue: { running: queueBusy, pending: queueBusy ? 1 : 0 }, jobs: [] }),
    })
    try {
      await updater.check()
      await sleep(50)
      assert.equal(downloadCalls, 0, '队列繁忙时应延后预下载')

      queueBusy = false
      await sleep(80)
      assert.equal(downloadCalls, 1, '队列空闲后应自动完成预下载')
      assert.equal(updater.getState().status, 'downloaded')
      assert.equal(updater.getState().installOnQuit, true)
    } finally {
      updater.dispose()
    }

    let disposedCalls = 0
    const disposedUpdater = await createUpdater({
      policy: makePortablePolicy(),
      bundleManager: {
        getActiveVersion: () => '0.25.0',
        getShellAbi: () => 1,
        getLastRollbackNotice: () => null,
        isBundleReady: () => false,
      },
      hotUpdater: {
        check: async () => ({ status: 'available', manifest: makeManifest('0.25.7') }),
        download: async () => { disposedCalls += 1 },
      },
      currentVersion: '0.25.0',
      log: silentLog,
      autoDownloadDelayMs: 40,
      getSettings: async () => ({ updateCheck: true, autoHotUpdate: true, updateSource: 'github', updateMirrorUrl: '' }),
    })
    await disposedUpdater.check()
    disposedUpdater.dispose()
    await sleep(80)
    assert.equal(disposedCalls, 0, 'dispose 后不应再触发后台预下载')
  }
})

await check('buildDiagnosticArchive 包含 shellVersion / bundleVersion / shellAbi / hotUpdateActive / blacklistedBundles', async () => {
  const tmpRoot = await mkdtemp(join(os.tmpdir(), 'aigc-diag-hot-'))
  try {
    await writeFile(join(tmpRoot, 'app-config.json'), '{}')
    const archive = await buildDiagnosticArchive({
      dataDir: tmpRoot,
      appVersion: '0.25.1',
      shellVersion: '0.24.1',
      bundleVersion: '0.25.1',
      shellAbi: 1,
      hotUpdateActive: true,
      blacklistedBundles: ['0.25.0'],
      updatePolicy: { form: 'portable', mode: 'readonly', canAutoUpdate: false, canColdUpdate: false, canHotUpdate: true },
    })

    // 解压 diagnostics.json 验证新增字段
    let offset = 0
    let diagJson = null
    while (offset + 30 <= archive.buffer.length) {
      if (archive.buffer.readUInt32LE(offset) !== 0x04034b50) break
      const method = archive.buffer.readUInt16LE(offset + 8)
      const compSize = archive.buffer.readUInt32LE(offset + 18)
      const nameLen = archive.buffer.readUInt16LE(offset + 26)
      const extraLen = archive.buffer.readUInt16LE(offset + 28)
      const name = archive.buffer.subarray(offset + 30, offset + 30 + nameLen).toString('utf8')
      const dataStart = offset + 30 + nameLen + extraLen
      const packed = archive.buffer.subarray(dataStart, dataStart + compSize)
      if (name === 'diagnostics.json') {
        const text = (method === 8 ? inflateRawSync(packed) : packed).toString('utf8')
        diagJson = JSON.parse(text)
        break
      }
      offset = dataStart + compSize
    }
    assert.ok(diagJson)
    assert.equal(diagJson.appVersion, '0.25.1')
    assert.equal(diagJson.shellVersion, '0.24.1')
    assert.equal(diagJson.bundleVersion, '0.25.1')
    assert.equal(diagJson.shellAbi, 1)
    assert.equal(diagJson.hotUpdateActive, true)
    assert.deepEqual(diagJson.blacklistedBundles, ['0.25.0'])
    assert.equal(diagJson.updatePolicy.canHotUpdate, true)
  } finally {
    await rm(tmpRoot, { recursive: true, force: true })
  }
})

summary()

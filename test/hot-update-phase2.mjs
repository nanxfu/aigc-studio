#!/usr/bin/env node
/**
 * 热更新 Phase 2 单测：BundleManager 落盘、ESM Junction 桥接、ServerHost 热切换、
 * 崩溃自动回滚与拉黑、冷包覆盖清理、退出时激活与应急停用开关。
 *
 * 运行：node test/hot-update-phase2.mjs
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ServerHost } from '../electron/server-host.mjs'
import {
  createBundleManager,
  DISABLE_HOT_UPDATE_ENV,
} from '../electron/updater/bundle-manager.mjs'
import { verifyHotManifest } from '../electron/updater/signing-keys.mjs'
import { createTarGz } from '../electron/updater/tar.mjs'
import { prepareMockFeed } from '../tools/mock-update-feed.mjs'
import { createCheckRunner } from './helpers/check.mjs'

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const { check, summary } = createCheckRunner()
const silentLog = { debug() {}, info() {}, warn() {}, error() {} }

function makeBundleTarBuffer(version, { crash = false, importPackage = false } = {}) {
  const serverCode = crash
    ? 'process.stderr.write("injected crash\\n"); process.exit(1)\n'
    : [
        "import { createServer } from 'node:http'",
        importPackage ? "import yaml from 'js-yaml'" : '',
        'const port = Number(process.env.AIGC_STUDIO_PORT) || 0',
        "const token = process.env.AIGC_STUDIO_TOKEN || 'tok'",
        importPackage ? 'const parsed = yaml.load("version: " + ' + JSON.stringify(version) + ')' : `const parsed = { version: ${JSON.stringify(version)} }`,
        'const srv = createServer((_req, res) => { res.writeHead(200); res.end(JSON.stringify(parsed)) })',
        "srv.listen(port, '127.0.0.1', () => {",
        '  const addr = srv.address()',
        "  process.stdout.write(JSON.stringify({ type: 'ready', port: addr.port, token, origin: 'http://127.0.0.1:' + addr.port }) + '\\n')",
        '})',
        "process.stdin.on('end', () => srv.close(() => process.exit(0)))",
        'process.stdin.resume()',
      ]
        .filter(Boolean)
        .join('\n')

  return createTarGz([
    { name: 'package.json', data: JSON.stringify({ name: 'aigc-studio', type: 'module', version }) },
    { name: 'dist/web/index.html', data: `<!doctype html><h1>${version}</h1>` },
    { name: 'server/standalone.js', data: serverCode },
  ])
}

await check('stageAndExtract + node_modules Junction：子进程 ESM 可透明导入壳层依赖', async () => {
  const tmpRoot = await mkdtemp(join(os.tmpdir(), 'aigc-bm-esm-'))
  try {
    const dataDir = join(tmpRoot, 'data')
    const bm = createBundleManager({
      dataDir,
      shellVersion: '0.24.1',
      shellAppPath: REPO_ROOT,
      logger: silentLog,
    })
    assert.equal(bm.resolveStartupBundle().isHot, false)

    const tgzPath = join(tmpRoot, 'bundle-0.25.1.tar.gz')
    await writeFile(tgzPath, makeBundleTarBuffer('0.25.1', { importPackage: true }))
    const staged = await bm.stageAndExtract({ version: '0.25.1', tgzPath })
    assert.ok(existsSync(join(staged.bundleDir, 'node_modules')))

    bm.beginPendingApply('0.25.1')
    const host = new ServerHost({
      serverEntry: join(bm.getActiveBundleDir(), 'server', 'standalone.js'),
      cwd: bm.getActiveBundleDir(),
      env: {
        AIGC_STUDIO_PORT: '0',
        AIGC_STUDIO_TOKEN: 'test-token',
      },
      logger: silentLog,
    })
    await host.start()
    try {
      const resp = await host.request('/')
      assert.equal(resp.version, '0.25.1')
    } finally {
      await host.dispose({ timeoutMs: 3000 })
    }

    assert.equal(bm.commitPending('0.25.1'), true)
    assert.equal(bm.getState().pending, null)
    assert.equal(bm.getState().active, '0.25.1')
  } finally {
    await rm(tmpRoot, { recursive: true, force: true })
  }
})

await check('热切坏包：ServerHost 启动失败时自动回滚至上一可用版本并拉黑坏版本', async () => {
  const tmpRoot = await mkdtemp(join(os.tmpdir(), 'aigc-bm-rollback-'))
  try {
    const dataDir = join(tmpRoot, 'data')
    const bm = createBundleManager({
      dataDir,
      shellVersion: '0.24.1',
      shellAppPath: REPO_ROOT,
      logger: silentLog,
    })
    bm.resolveStartupBundle()

    // 先激活并提交一个正常的 v0.25.0
    const goodTgz = join(tmpRoot, 'bundle-0.25.0.tar.gz')
    await writeFile(goodTgz, makeBundleTarBuffer('0.25.0'))
    await bm.stageAndExtract({ version: '0.25.0', tgzPath: goodTgz })
    bm.beginPendingApply('0.25.0')
    bm.commitPending('0.25.0')

    // 再切一个启动即崩溃的坏包 v0.25.1
    const badTgz = join(tmpRoot, 'bundle-0.25.1.tar.gz')
    await writeFile(badTgz, makeBundleTarBuffer('0.25.1', { crash: true }))
    await bm.stageAndExtract({ version: '0.25.1', tgzPath: badTgz })
    bm.beginPendingApply('0.25.1')

    const badHost = new ServerHost({
      serverEntry: join(bm.getActiveBundleDir(), 'server', 'standalone.js'),
      cwd: bm.getActiveBundleDir(),
      env: { AIGC_STUDIO_PORT: '0', AIGC_STUDIO_TOKEN: 'tok' },
      logger: silentLog,
    })
    await assert.rejects(() => badHost.start())
    await badHost.dispose({ timeoutMs: 2000 })

    // 回滚应恢复到 v0.25.0，并将 v0.25.1 拉黑
    const rb = bm.rollbackPending('boot_failed')
    assert.equal(rb.rolledBackTo, '0.25.0')
    assert.deepEqual(rb.rollbackNotice, { from: '0.25.1', to: '0.25.0', reason: 'boot_failed' })
    assert.ok(bm.getBlacklisted().includes('0.25.1'))
    assert.equal(bm.getActiveVersion(), '0.25.0')

    // 用回滚后的目录可以正常拉起服务
    const recoveredHost = new ServerHost({
      serverEntry: join(bm.getActiveBundleDir(), 'server', 'standalone.js'),
      cwd: bm.getActiveBundleDir(),
      env: { AIGC_STUDIO_PORT: '0', AIGC_STUDIO_TOKEN: 'tok' },
      logger: silentLog,
    })
    await recoveredHost.start()
    const res = await recoveredHost.request('/')
    assert.equal(res.version, '0.25.0')
    await recoveredHost.dispose({ timeoutMs: 2000 })
  } finally {
    await rm(tmpRoot, { recursive: true, force: true })
  }
})

await check('连续崩溃拉黑与冷启动自动回滚（attempts >= 2）', async () => {
  const tmpRoot = await mkdtemp(join(os.tmpdir(), 'aigc-bm-crash-'))
  try {
    const dataDir = join(tmpRoot, 'data')
    const bm1 = createBundleManager({
      dataDir,
      shellVersion: '0.24.1',
      shellAppPath: REPO_ROOT,
      logger: silentLog,
    })
    bm1.resolveStartupBundle()

    const badTgz = join(tmpRoot, 'bundle-0.25.2.tar.gz')
    await writeFile(badTgz, makeBundleTarBuffer('0.25.2', { crash: true }))
    await bm1.stageAndExtract({ version: '0.25.2', tgzPath: badTgz })
    bm1.beginPendingApply('0.25.2')
    // 模拟 30 秒健康窗口内崩溃 1 次（累计 attempts=2）后应用重启
    assert.equal(bm1.recordPendingCrash(), 2)

    const bm2 = createBundleManager({
      dataDir,
      shellVersion: '0.24.1',
      shellAppPath: REPO_ROOT,
      logger: silentLog,
    })
    const startup = bm2.resolveStartupBundle()
    assert.equal(startup.isHot, false)
    assert.equal(startup.version, '0.24.1')
    assert.ok(startup.blacklisted.includes('0.25.2'))
    assert.deepEqual(startup.rollbackNotice, { from: '0.25.2', to: '0.24.1', reason: 'startup_failed' })
  } finally {
    await rm(tmpRoot, { recursive: true, force: true })
  }
})

await check('冷更新覆盖与磁盘回收：新壳层启动自动停用并清理旧热更目录', async () => {
  const tmpRoot = await mkdtemp(join(os.tmpdir(), 'aigc-bm-cold-'))
  try {
    const dataDir = join(tmpRoot, 'data')
    const bmOld = createBundleManager({
      dataDir,
      shellVersion: '0.24.1',
      shellAppPath: REPO_ROOT,
      shellAbi: 1,
      logger: silentLog,
    })
    bmOld.resolveStartupBundle()
    for (const v of ['0.24.2', '0.24.3', '0.24.4']) {
      const tgz = join(tmpRoot, `bundle-${v}.tar.gz`)
      await writeFile(tgz, makeBundleTarBuffer(v))
      await bmOld.stageAndExtract({ version: v, tgzPath: tgz })
      bmOld.beginPendingApply(v)
      bmOld.commitPending(v)
    }
    await bmOld.cleanupOldBundles()
    // 最多保留 active(0.24.4) + previous(0.24.3)，0.24.2 应被清理
    assert.equal(existsSync(join(bmOld.bundlesDir, 'v0.24.2')), false)
    assert.equal(existsSync(join(bmOld.bundlesDir, 'v0.24.3')), true)
    assert.equal(existsSync(join(bmOld.bundlesDir, 'v0.24.4')), true)

    // 通过 NSIS 升级到冷包 0.25.0（>= 0.24.4）
    const bmNew = createBundleManager({
      dataDir,
      shellVersion: '0.25.0',
      shellAppPath: REPO_ROOT,
      shellAbi: 1,
      logger: silentLog,
    })
    const res = bmNew.resolveStartupBundle()
    assert.equal(res.isHot, false)
    assert.equal(res.version, '0.25.0')
    await bmNew.cleanupOldBundles()
    assert.equal(existsSync(join(bmNew.bundlesDir, 'v0.24.3')), false)
    assert.equal(existsSync(join(bmNew.bundlesDir, 'v0.24.4')), false)
  } finally {
    await rm(tmpRoot, { recursive: true, force: true })
  }
})

await check('退出时更新（activateOnNextLaunch）与应急停用开关 AIGC_STUDIO_DISABLE_HOT_UPDATE=1', async () => {
  const tmpRoot = await mkdtemp(join(os.tmpdir(), 'aigc-bm-quit-'))
  try {
    const dataDir = join(tmpRoot, 'data')
    const bm1 = createBundleManager({
      dataDir,
      shellVersion: '0.24.1',
      shellAppPath: REPO_ROOT,
      logger: silentLog,
    })
    bm1.resolveStartupBundle()
    const tgz = join(tmpRoot, 'bundle-0.25.1.tar.gz')
    await writeFile(tgz, makeBundleTarBuffer('0.25.1'))
    await bm1.stageAndExtract({ version: '0.25.1', tgzPath: tgz })
    assert.equal(bm1.scheduleActivateOnNextLaunch('0.25.1'), true)

    // 应急停用开关开启时强制回退内置基线
    const bmDisabled = createBundleManager({
      dataDir,
      shellVersion: '0.24.1',
      shellAppPath: REPO_ROOT,
      env: { [DISABLE_HOT_UPDATE_ENV]: '1' },
      logger: silentLog,
    })
    const disabledRes = bmDisabled.resolveStartupBundle()
    assert.equal(disabledRes.isHot, false)
    assert.equal(disabledRes.disabled, true)
    assert.equal(disabledRes.version, '0.24.1')

    // 正常冷启动则按预约激活 v0.25.1 并进入 pending 健康期
    const bm2 = createBundleManager({
      dataDir,
      shellVersion: '0.24.1',
      shellAppPath: REPO_ROOT,
      logger: silentLog,
    })
    const nextRes = bm2.resolveStartupBundle()
    assert.equal(nextRes.isHot, true)
    assert.equal(nextRes.version, '0.25.1')
    assert.equal(nextRes.pendingVersion, '0.25.1')
    assert.equal(bm2.commitPending('0.25.1'), true)
  } finally {
    await rm(tmpRoot, { recursive: true, force: true })
  }
})

await check('mock-update-feed 产出的好包与 --bad-bundle 坏包均可通过 Ed25519 验签', async () => {
  const tmpRoot = await mkdtemp(join(os.tmpdir(), 'aigc-mock-hot-'))
  try {
    const info = await prepareMockFeed({
      dir: tmpRoot,
      version: '0.25.9',
      badBundle: true,
    })
    const manifestRaw = await readFile(join(tmpRoot, 'hot-manifest.json'), 'utf8')
    const verified = verifyHotManifest(manifestRaw, { publicKeys: { k1: info.publicKeyPem } })
    assert.equal(verified.ok, true)
    assert.equal(verified.manifest.version, '0.25.9')
    assert.equal(existsSync(join(tmpRoot, info.hotFileName)), true)
  } finally {
    await rm(tmpRoot, { recursive: true, force: true })
  }
})

summary()

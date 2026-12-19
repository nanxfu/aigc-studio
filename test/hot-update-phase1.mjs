#!/usr/bin/env node
/**
 * 热更新 Phase 1 单测：契约、Canonical Ed25519 验签、tar.gz 打包与安全解压、SHELL_ABI 门禁。
 *
 * 运行：node test/hot-update-phase1.mjs
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

import { isShellAbiCompatible, SHELL_ABI } from '../electron/updater/shell-abi.mjs'
import {
  buildCanonicalManifestPayload,
  resolveHotBundleDownloadUrl,
  resolveHotManifestUrl,
  signHotManifest,
  validateHotManifest,
  verifyHotManifest,
} from '../electron/updater/signing-keys.mjs'
import { createTarGz, extractTarGz, validateSafeArchiveMemberPath } from '../electron/updater/tar.mjs'
import { buildHotBundle, generateEd25519Keypair } from '../tools/build-hot-bundle.mjs'
import { checkShellAbi, classifyChangedPaths, diffColdPackageFields } from '../tools/check-shell-abi.mjs'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()

function makeBaseManifest(overrides = {}) {
  const payload = Buffer.from('mock bundle bytes', 'utf8')
  const sha512 = createHash('sha512').update(payload).digest('base64')
  return {
    schema: 1,
    channel: 'stable',
    version: '0.25.1',
    minShellAbi: 1,
    maxShellAbi: 1,
    releaseDate: '2026-12-20T10:00:00.000Z',
    releaseName: 'hot-v0.25.1',
    releaseNotes: '- 修复 UI 样式\n- 优化路由',
    bundle: {
      tag: 'hot-v0.25.1',
      fileName: 'aigc-studio-bundle-0.25.1.tar.gz',
      size: payload.length,
      sha512,
    },
    ...overrides,
  }
}

await check('Canonical 待签载荷固定为 9 行 LF 拼接，不受 JSON 键序影响', () => {
  const manifestA = makeBaseManifest()
  const manifestB = {
    bundle: {
      sha512: manifestA.bundle.sha512,
      size: manifestA.bundle.size,
      fileName: manifestA.bundle.fileName,
      tag: manifestA.bundle.tag,
    },
    maxShellAbi: 1,
    minShellAbi: 1,
    version: '0.25.1',
    channel: 'stable',
    schema: 1,
  }
  const canonicalA = buildCanonicalManifestPayload(manifestA)
  const canonicalB = buildCanonicalManifestPayload(manifestB)
  assert.equal(canonicalA, canonicalB)
  assert.equal(canonicalA.split('\n').length, 9)
  assert.equal(canonicalA.endsWith('\n'), false)
})

await check('Ed25519 签名与验签：合法通过、篡改字段拦截、keyId 与 dev 覆盖规则', () => {
  const { publicKeyPem, privateKeyPem } = generateEd25519Keypair()
  const signed = signHotManifest(makeBaseManifest(), privateKeyPem, 'k1')

  const ok = verifyHotManifest(signed, { publicKeys: { k1: publicKeyPem } })
  assert.equal(ok.ok, true)
  assert.equal(ok.manifest.version, '0.25.1')

  // 篡改任意 9 个核心字段之一都必须验签失败
  const tamperedCases = [
    { ...signed, version: '0.25.2' },
    { ...signed, maxShellAbi: 2 },
    { ...signed, bundle: { ...signed.bundle, tag: 'hot-v0.25.2' } },
    { ...signed, bundle: { ...signed.bundle, fileName: 'other.tar.gz' } },
    { ...signed, bundle: { ...signed.bundle, size: signed.bundle.size + 1 } },
    { ...signed, bundle: { ...signed.bundle, sha512: 'A'.repeat(86) + '==' } },
  ]
  for (const mutated of tamperedCases) {
    const res = verifyHotManifest(mutated, { publicKeys: { k1: publicKeyPem } })
    assert.equal(res.ok, false)
    assert.equal(res.code, 'signature')
  }

  // 未知 keyId 拒绝
  const unknownKey = verifyHotManifest(signed, { publicKeys: { k2: publicKeyPem } })
  assert.equal(unknownKey.ok, false)
  assert.equal(unknownKey.code, 'signature')

  // 非 dev 态不采信 AIGC_STUDIO_HOT_PUBKEY
  const nonDevEnv = verifyHotManifest(signed, {
    env: { AIGC_STUDIO_UPDATE_DEV: '0', AIGC_STUDIO_HOT_PUBKEY: publicKeyPem },
  })
  assert.equal(nonDevEnv.ok, false)
  assert.equal(nonDevEnv.code, 'signature')

  // 仅 AIGC_STUDIO_UPDATE_DEV=1 + AIGC_STUDIO_HOT_PUBKEY 允许测试公钥
  const devEnv = verifyHotManifest(signed, {
    env: { AIGC_STUDIO_UPDATE_DEV: '1', AIGC_STUDIO_HOT_PUBKEY: publicKeyPem },
  })
  assert.equal(devEnv.ok, true)
})

await check('Manifest schema 校验：拦截危险文件名、非法 Tag、超大体积与 HTML 注入', () => {
  const { privateKeyPem } = generateEd25519Keypair()
  const badNames = ['../evil.tar.gz', 'https://evil.com/a.tar.gz', 'sub/a.tar.gz', 'a b.tar.gz']
  for (const fileName of badNames) {
    const manifest = signHotManifest(makeBaseManifest({ bundle: { ...makeBaseManifest().bundle, fileName } }), privateKeyPem)
    const res = validateHotManifest(manifest)
    assert.equal(res.ok, false)
    assert.equal(res.code, 'feed_invalid')
  }

  const badTag = signHotManifest(
    makeBaseManifest({ bundle: { ...makeBaseManifest().bundle, tag: 'v0.25.1' } }),
    privateKeyPem,
  )
  assert.equal(validateHotManifest(badTag).ok, false)

  const oversized = signHotManifest(
    makeBaseManifest({ bundle: { ...makeBaseManifest().bundle, size: 100 * 1024 * 1024 } }),
    privateKeyPem,
  )
  assert.equal(validateHotManifest(oversized).ok, false)

  const htmlNotes = signHotManifest(
    makeBaseManifest({ releaseNotes: '<h3>亮点</h3><ul><li>更快</li></ul><script>evil()</script>' }),
    privateKeyPem,
  )
  const validNotes = validateHotManifest(htmlNotes)
  assert.equal(validNotes.ok, true)
  assert.equal(validNotes.value.releaseNotes, '### 亮点\n\n- 更快')
})

await check('下载地址拼接与 shellAbi 兼容性判断', () => {
  const bundle = { tag: 'hot-v0.25.1', fileName: 'aigc-studio-bundle-0.25.1.tar.gz' }
  assert.equal(
    resolveHotManifestUrl({ source: 'github' }),
    'https://aigc-studio-8rj.pages.dev/updates/hot-manifest.json',
  )
  assert.equal(
    resolveHotManifestUrl({ source: 'custom', mirrorUrl: 'https://mirror.example.com/u/' }),
    'https://mirror.example.com/u/hot-manifest.json',
  )
  assert.equal(
    resolveHotBundleDownloadUrl({ source: 'github', bundle }),
    'https://github.com/nanxfu/aigc-studio/releases/download/hot-v0.25.1/aigc-studio-bundle-0.25.1.tar.gz',
  )
  assert.equal(
    resolveHotBundleDownloadUrl({ source: 'custom', mirrorUrl: 'https://mirror.example.com/u/', bundle }),
    'https://mirror.example.com/u/aigc-studio-bundle-0.25.1.tar.gz',
  )
  assert.equal(
    resolveHotBundleDownloadUrl({ source: 'custom', mirrorUrl: 'http://evil.example.com', bundle }),
    null,
  )

  assert.equal(isShellAbiCompatible(SHELL_ABI, SHELL_ABI, SHELL_ABI), true)
  assert.equal(isShellAbiCompatible(1, 1, 1), true)
  assert.equal(isShellAbiCompatible(1, 2, 1), true)
  assert.equal(isShellAbiCompatible(2, 2, 1), false)
  assert.equal(isShellAbiCompatible(2, 1, 1), false)
  assert.equal(isShellAbiCompatible(0, 1, 1), false)
})

await check('tar.gz 确定性打包与安全解压：支持长路径/中文，拒绝路径穿越与符号链接', async () => {
  const tmpRoot = await mkdtemp(join(os.tmpdir(), 'aigc-tar-test-'))
  try {
    const longPath = `server/nested/${'a'.repeat(60)}/${'b'.repeat(60)}/中文模块.js`
    const entries = [
      { name: 'package.json', data: Buffer.from('{"version":"0.25.1"}\n', 'utf8') },
      { name: longPath, data: Buffer.from('export const ok = true\n', 'utf8') },
    ]
    const tgz1 = createTarGz(entries)
    const tgz2 = createTarGz([...entries].reverse())
    assert.equal(Buffer.compare(tgz1, tgz2), 0, '相同条目乱序传入必须产出逐字节一致的 tar.gz')

    const outDir = join(tmpRoot, 'extracted')
    const res = await extractTarGz(tgz1, outDir)
    assert.equal(res.files, 2)
    assert.equal(await readFile(join(outDir, longPath), 'utf8'), 'export const ok = true\n')

    assert.throws(() => validateSafeArchiveMemberPath('../outside.txt'))
    assert.throws(() => validateSafeArchiveMemberPath('/etc/passwd'))
    assert.throws(() => validateSafeArchiveMemberPath('C:\\Windows\\system.ini'))

    // 构造含 symlink (typeflag='2') 的恶意 tar，验证解压期拦截
    const evilHeader = Buffer.alloc(512, 0)
    Buffer.from('link.txt', 'utf8').copy(evilHeader, 0)
    Buffer.from('0000777\0', 'ascii').copy(evilHeader, 100)
    Buffer.from('0000000\0', 'ascii').copy(evilHeader, 108)
    Buffer.from('0000000\0', 'ascii').copy(evilHeader, 116)
    Buffer.from('00000000000\0', 'ascii').copy(evilHeader, 124)
    Buffer.from('00000000000\0', 'ascii').copy(evilHeader, 136)
    evilHeader.fill(0x20, 148, 156)
    evilHeader.write('2', 156, 1, 'ascii')
    Buffer.from('ustar\0', 'ascii').copy(evilHeader, 257)
    Buffer.from('00', 'ascii').copy(evilHeader, 263)
    let sum = 0
    for (let i = 0; i < 512; i += 1) sum += evilHeader[i]
    evilHeader.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
    const evilTgz = gzipSync(Buffer.concat([evilHeader, Buffer.alloc(1024, 0)]))
    await assert.rejects(() => extractTarGz(evilTgz, join(tmpRoot, 'evil')), /不安全的 tar 条目类型/)
  } finally {
    await rm(tmpRoot, { recursive: true, force: true })
  }
})

await check('build-hot-bundle + verify-release --hot-only 端到端闭环与篡改拦截', async () => {
  const tmpRoot = await mkdtemp(join(os.tmpdir(), 'aigc-hot-build-'))
  try {
    const projectRoot = join(tmpRoot, 'repo')
    const outDir = join(tmpRoot, 'release')
    for (const dir of ['dist/web', 'server', 'shared', 'models', 'worker', 'mcp', 'docs/releases']) {
      await mkdir(join(projectRoot, dir), { recursive: true })
    }
    await writeFile(join(projectRoot, 'package.json'), JSON.stringify({ name: 'aigc-studio', version: '0.25.1' }))
    await writeFile(join(projectRoot, 'dist/web/index.html'), '<!doctype html><h1>ok</h1>')
    await writeFile(join(projectRoot, 'server/standalone.js'), 'export const v = "0.25.1"\n')
    await writeFile(join(projectRoot, 'shared/contract.js'), 'export const APP_VERSION = "0.25.1"\n')
    await writeFile(join(projectRoot, 'models/index.json'), '{}')
    await writeFile(join(projectRoot, 'worker/main.py'), 'print("ok")')
    await writeFile(join(projectRoot, 'mcp/server.mjs'), 'export {}')
    await writeFile(join(projectRoot, 'docs/releases/v0.25.1.md'), '- 修复若干已知问题\n')

    const { publicKeyPem, privateKeyPem } = generateEd25519Keypair()
    const pubPath = join(tmpRoot, 'pub.pem')
    await writeFile(pubPath, publicKeyPem, 'utf8')

    const built = await buildHotBundle({
      root: projectRoot,
      outDir,
      privateKey: privateKeyPem,
      keyId: 'k1',
    })
    assert.equal(built.manifest.version, '0.25.1')
    assert.equal(built.manifest.bundle.tag, 'hot-v0.25.1')
    assert.equal(built.manifest.releaseNotes, '- 修复若干已知问题')

    // verify-release.mjs --hot-only 通过
    execFileSync(
      'node',
      [
        'tools/verify-release.mjs',
        '--hot-only',
        '--dir',
        outDir,
        '--expect-version',
        '0.25.1',
        '--public-key',
        pubPath,
        '--quiet',
      ],
      { stdio: 'pipe' },
    )
    const sums = await readFile(join(outDir, 'SHA256SUMS.txt'), 'utf8')
    assert.ok(sums.includes('aigc-studio-bundle-0.25.1.tar.gz'))
    assert.ok(sums.includes('hot-manifest.json'))

    // 篡改压缩包后，verify-release.mjs 必须退出非 0
    await writeFile(built.bundlePath, Buffer.from('tampered bundle'))
    assert.throws(() =>
      execFileSync(
        'node',
        [
          'tools/verify-release.mjs',
          '--hot-only',
          '--dir',
          outDir,
          '--expect-version',
          '0.25.1',
          '--public-key',
          pubPath,
          '--quiet',
        ],
        { stdio: 'pipe' },
      ),
    )
  } finally {
    await rm(tmpRoot, { recursive: true, force: true })
  }
})

await check('check-shell-abi 门禁：纯业务改动放行，触及壳层/依赖阻断，递增 ABI 后冷审计通过', async () => {
  assert.deepEqual(
    classifyChangedPaths(['web/App.tsx', 'server/routes/all.js', 'shared/update-state.js']),
    { coldPaths: [], hotOnly: true },
  )
  assert.deepEqual(
    classifyChangedPaths(
      ['package.json', 'web/App.tsx'],
      {
        basePkg: { version: '0.25.0', dependencies: { react: '19.1.1' }, devDependencies: { electron: '44.4.2' } },
        headPkg: { version: '0.25.1', dependencies: { react: '19.1.1' }, devDependencies: { electron: '44.4.2' } },
      },
    ),
    { coldPaths: [], hotOnly: true },
  )
  assert.deepEqual(
    diffColdPackageFields(
      { dependencies: { react: '19.1.1' }, devDependencies: { electron: '44.4.2' } },
      { dependencies: { react: '19.1.1', foo: '1.0.0' }, devDependencies: { electron: '45.0.0' } },
    ),
    ['package.json#dependencies', 'package.json#devDependencies.electron'],
  )

  const repo = await mkdtemp(join(os.tmpdir(), 'aigc-abi-git-'))
  try {
    const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString('utf8').trim()
    git('init')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'Test')
    await mkdir(join(repo, 'electron/updater'), { recursive: true })
    await mkdir(join(repo, 'web'), { recursive: true })
    await writeFile(join(repo, 'package.json'), JSON.stringify({ version: '0.24.1', dependencies: { a: '1.0.0' } }))
    await writeFile(join(repo, 'electron/updater/shell-abi.mjs'), 'export const SHELL_ABI = 1\n')
    await writeFile(join(repo, 'electron/main.mjs'), 'export const m = 1\n')
    await writeFile(join(repo, 'web/app.js'), 'export const w = 1\n')
    git('add', '.')
    git('commit', '-m', 'init')
    git('tag', 'v0.24.1')

    // 仅业务层 + package.json.version 变更 -> 纯热更放行
    await writeFile(join(repo, 'package.json'), JSON.stringify({ version: '0.24.2', dependencies: { a: '1.0.0' } }))
    await writeFile(join(repo, 'web/app.js'), 'export const w = 2\n')
    git('add', '.')
    git('commit', '-m', 'hot fix')
    const hotOk = await checkShellAbi({ cwd: repo })
    assert.equal(hotOk.ok, true)

    // 触及 electron/main.mjs -> 阻断纯热更；--cold-check 未升 SHELL_ABI 也阻断
    await writeFile(join(repo, 'electron/main.mjs'), 'export const m = 2\n')
    git('add', '.')
    git('commit', '-m', 'touch electron')
    const blockedHot = await checkShellAbi({ cwd: repo })
    assert.equal(blockedHot.ok, false)
    assert.ok(blockedHot.coldPaths.includes('electron/main.mjs'))

    const blockedCold = await checkShellAbi({ cwd: repo, coldCheck: true })
    assert.equal(blockedCold.ok, false)

    // 递增 SHELL_ABI 到 2 -> --cold-check 通过
    await writeFile(join(repo, 'electron/updater/shell-abi.mjs'), 'export const SHELL_ABI = 2\n')
    git('add', '.')
    git('commit', '-m', 'bump shell abi')
    const passedCold = await checkShellAbi({ cwd: repo, coldCheck: true, head: 'HEAD' })
    assert.equal(passedCold.ok, true)
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})

summary()

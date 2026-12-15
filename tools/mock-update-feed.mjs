#!/usr/bin/env node
/**
 * 本地更新源（generic provider + 热更新通道）联调服务。
 *
 * 用途：不发布真实 Release 也能把「检查 → 有新版本 → 下载进度 → 已下载 → 热重启/回滚」跑通。
 * 生成的 exe 是假文件，**不要真的安装**；热更新包是可实际解压运行的轻量测试包（`--bad-bundle` 可注入启动崩溃包用于验证自动回滚）。
 *
 * 用法：
 *   node tools/mock-update-feed.mjs                 # 默认 0.15.1，端口 8787
 *   node tools/mock-update-feed.mjs --version 0.25.1 --port 9000
 *   node tools/mock-update-feed.mjs --version 0.25.1 --bad-bundle
 *
 * 桌面端开发态启用更新器：
 *   AIGC_STUDIO_UPDATE_DEV=1 AIGC_STUDIO_UPDATE_FEED=http://127.0.0.1:8787 npm run dev
 *
 * 产物写到 `.tmp/mock-update-feed/`：
 *   latest.yml + aigc-studio-<version>-x64.exe（含 .blockmap）
 *   hot-manifest.json + aigc-studio-bundle-<version>.tar.gz + hot-signing-pub.pem
 */

import { createHash, generateKeyPairSync } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { SHELL_ABI } from '../electron/updater/shell-abi.mjs'
import { signHotManifest } from '../electron/updater/signing-keys.mjs'
import { createTarGz } from '../electron/updater/tar.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

function parseArgs(argv) {
  const options = {
    port: 8787,
    version: '0.15.1',
    shellAbi: SHELL_ABI,
    badBundle: false,
    dir: join(ROOT, '.tmp', 'mock-update-feed'),
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--port') {
      options.port = Number(argv[index + 1])
      index += 1
    } else if (arg === '--version') {
      options.version = String(argv[index + 1] ?? '').trim() || options.version
      index += 1
    } else if (arg === '--shell-abi') {
      options.shellAbi = Number(argv[index + 1]) || SHELL_ABI
      index += 1
    } else if (arg === '--bad-bundle') {
      options.badBundle = true
    } else if (arg === '--dir') {
      options.dir = resolve(String(argv[index + 1] ?? ''))
      index += 1
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'node tools/mock-update-feed.mjs [--port 8787] [--version 0.15.1] [--shell-abi 1] [--bad-bundle] [--dir .tmp/mock-update-feed]',
      )
      process.exit(0)
    }
  }
  return options
}

const MIME = {
  '.yml': 'text/yaml; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.pem': 'application/x-pem-file; charset=utf-8',
  '.gz': 'application/gzip',
  '.exe': 'application/octet-stream',
  '.blockmap': 'application/octet-stream',
}

/**
 * 在目标目录生成模拟冷更 + 签名热更产物。
 *
 * @param {{ dir: string, version: string, shellAbi?: number, badBundle?: boolean }} options
 */
export async function prepareMockFeed({ dir, version, shellAbi = SHELL_ABI, badBundle = false }) {
  await mkdir(dir, { recursive: true })
  const artifact = `aigc-studio-${version}-x64.exe`
  // 假安装包：2 MB 的可辨识内容，足够让下载进度可见，又不会占磁盘。
  const payload = Buffer.alloc(2 * 1024 * 1024, 0x41)
  payload.write(`AIGC Studio mock update ${version} — do not install`, 0, 'utf8')
  const sha512 = createHash('sha512').update(payload).digest('base64')
  const blockmap = Buffer.from(`mock blockmap for ${version}\n`, 'utf8')
  const latestYml = [
    `version: ${version}`,
    'files:',
    `  - url: ${artifact}`,
    `    sha512: ${sha512}`,
    `    size: ${payload.length}`,
    `path: ${artifact}`,
    `sha512: ${sha512}`,
    `releaseDate: '${new Date().toISOString()}'`,
    `releaseName: Mock ${version}`,
    'releaseNotes: Local mock feed for UI development.',
    '',
  ].join('\n')
  await writeFile(join(dir, artifact), payload)
  await writeFile(join(dir, `${artifact}.blockmap`), blockmap)
  await writeFile(join(dir, 'latest.yml'), latestYml, 'utf8')

  // 同时生成可真实解压、验签与热启动（或模拟崩溃）的测试热更包
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publicKeyPem = publicKey.export({ format: 'pem', type: 'spki' }).toString().trim()
  const privateKeyPem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString().trim()

  const serverScript = badBundle
    ? 'process.stderr.write("mock bad bundle crash\\n"); process.exit(1);\n'
    : [
        "import { createServer } from 'node:http'",
        'const port = Number(process.env.AIGC_STUDIO_PORT) || 0',
        "const token = process.env.AIGC_STUDIO_TOKEN || 'mock-token'",
        'const srv = createServer((_req, res) => { res.writeHead(200); res.end(\'{"ok":true,"session":{"state":"absent"}}\') })',
        "srv.listen(port, '127.0.0.1', () => {",
        '  const addr = srv.address()',
        "  const origin = 'http://127.0.0.1:' + addr.port",
        "  process.stdout.write(JSON.stringify({ type: 'ready', port: addr.port, token, origin }) + '\\n')",
        '})',
        "process.stdin.on('end', () => srv.close(() => process.exit(0)))",
        'process.stdin.resume()',
      ].join('\n')

  const hotArchive = createTarGz([
    { name: 'package.json', data: JSON.stringify({ name: 'aigc-studio', version }, null, 2) },
    { name: 'dist/web/index.html', data: `<!doctype html><html><body>mock hot ${version}</body></html>` },
    { name: 'server/standalone.js', data: serverScript },
    { name: 'shared/contract.js', data: `export const APP_VERSION = ${JSON.stringify(version)}\n` },
  ])
  const hotFileName = `aigc-studio-bundle-${version}.tar.gz`
  const hotSha512 = createHash('sha512').update(hotArchive).digest('base64')
  const hotManifest = signHotManifest(
    {
      schema: 1,
      channel: 'stable',
      version,
      minShellAbi: shellAbi,
      maxShellAbi: shellAbi,
      releaseDate: new Date().toISOString(),
      releaseName: `hot-v${version}`,
      releaseNotes: badBundle
        ? '- [测试] 模拟启动崩溃的坏热更包'
        : '- [测试] 本地 mock 热更新包',
      bundle: {
        tag: `hot-v${version}`,
        fileName: hotFileName,
        size: hotArchive.length,
        sha512: hotSha512,
      },
    },
    privateKeyPem,
    'k1',
  )

  await writeFile(join(dir, hotFileName), hotArchive)
  await writeFile(join(dir, 'hot-manifest.json'), `${JSON.stringify(hotManifest, null, 2)}\n`, 'utf8')
  await writeFile(join(dir, 'hot-signing-pub.pem'), `${publicKeyPem}\n`, 'utf8')

  return {
    artifact,
    size: payload.length,
    hotFileName,
    hotSize: hotArchive.length,
    publicKeyPem,
    hotManifest,
  }
}

function safePath(root, requestPath) {
  const decoded = decodeURIComponent(requestPath.split('?')[0])
  const rel = normalize(decoded).replace(/^([/\\])+/, '')
  const target = resolve(root, rel)
  if (target !== root && !target.startsWith(`${root}${sep}`)) return null
  return target
}

async function startCli() {
  const options = parseArgs(process.argv.slice(2))
  if (!Number.isInteger(options.port) || options.port <= 0 || options.port > 65535) {
    console.error(`端口非法：${options.port}`)
    process.exit(1)
  }

  const info = await prepareMockFeed(options)

  const server = createServer(async (req, res) => {
    const target = safePath(options.dir, req.url ?? '/')
    if (!target) {
      res.writeHead(400)
      res.end('bad path')
      return
    }
    try {
      const body = await readFile(target)
      const extension = target.slice(target.lastIndexOf('.'))
      res.writeHead(200, {
        'content-type': MIME[extension] ?? 'application/octet-stream',
        'content-length': body.length,
      })
      res.end(body)
    } catch {
      res.writeHead(404)
      res.end('not found')
    }
  })

  server.listen(options.port, '127.0.0.1', () => {
    const base = `http://127.0.0.1:${options.port}`
    const escapedPub = info.publicKeyPem.replace(/\n/g, '\\n')
    console.log(`mock cold feed: ${base}/latest.yml (${info.artifact}, ${info.size} bytes)`)
    console.log(`mock hot feed:  ${base}/hot-manifest.json (${info.hotFileName}, ${info.hotSize} bytes, badBundle=${options.badBundle})`)
    console.log(`桌面端联调：AIGC_STUDIO_UPDATE_DEV=1 AIGC_STUDIO_UPDATE_FEED=${base} AIGC_STUDIO_HOT_MANIFEST_URL=${base}/hot-manifest.json AIGC_STUDIO_HOT_PUBKEY="${escapedPub}" npm run dev`)
    console.log('注意：exe 为假安装包勿点安装；hot bundle 可用于测试热更解压、验签与坏包回滚。')
  })

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      server.close(() => process.exit(0))
    })
  }
}

const isEntry = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])
if (isEntry) {
  void startCli()
}

/**
 * Host 离线回归测试：library / output 原子写与并发安全 + kaggle probe 超时判定。
 *
 * 不联网、不起端口、不调用真实 kaggle CLI：
 *  - 每个用例用独立临时工作区（mkdtemp），避免与并行任务抢目录；
 *  - kaggle 探测用假 ctx.subprocess（resolveExecutable/spawn）驱动。
 *
 * 运行：node test/library-atomic.mjs
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { probeKaggle, runCli } from '../server/kaggle/cli.js'
import { readLibrary, recordDeleted, setFavorite, updateCollections } from '../server/library.js'
import { saveJobOutput, stamp } from '../server/output.js'
import { createCheckRunner } from './helpers/check.mjs'

const tempDirs = []

async function makeWorkspace() {
  const dir = await mkdtemp(join(tmpdir(), 'imagen-library-test-'))
  tempDirs.push(dir)
  // 本文件的产物夹具用旧目录名 imagen-output/：预建目录让 outputRoot() 探测为旧工作区，
  // 覆盖迁移期兼容路径（新工作区 outputs/ 由 import-host.mjs 覆盖）。
  await mkdir(join(dir, 'imagen-output'), { recursive: true })
  return dir
}

function libraryContext(workspace) {
  return {
    get(name) {
      if (name === 'workingDirectory') return { defaultDirectory: workspace }
      return undefined
    },
  }
}

function libraryFile(workspace) {
  return join(workspace, '.aigc-studio', 'library.json')
}

async function readLibraryFile(workspace) {
  return JSON.parse(await readFile(libraryFile(workspace), 'utf8'))
}

function favoritePaths(prefix, count) {
  return Array.from({ length: count }, (_, index) => `imagen-output/${prefix}/img-${index}.png`)
}

// ---- output 测试数据 -----------------------------------------------------

// 1×1 透明 PNG：验证落盘内容是完整 PNG，不是半截文件。
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

function outputJob(id) {
  return {
    id,
    presetId: 'sdxl-turbo',
    createdAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:01.000Z',
    params: { prompt: '原子写测试', negativePrompt: 'blurry', width: 512, height: 512, steps: 4, cfg: 1, seed: 7, count: 2 },
  }
}

function outputResults(count) {
  return Array.from({ length: count }, (_, index) => ({
    image_b64: PNG_B64,
    seed: 7 + index,
    seconds: 0.1,
    width: 512,
    height: 512,
  }))
}

// ---- kaggle 假 CLI -------------------------------------------------------

function cliResult({ exitCode = 0, stdout = '', stderr = '', delayMs = 0 } = {}) {
  return {
    done: new Promise((resolve) => setTimeout(() => resolve({ exitCode }), delayMs)),
    collected: {
      stdout: { readFrom: () => ({ text: stdout }) },
      stderr: { readFrom: () => ({ text: stderr }) },
    },
  }
}

function hangingResult(signal) {
  return {
    collected: {
      stdout: { readFrom: () => ({ text: '' }) },
      stderr: { readFrom: () => ({ text: '' }) },
    },
    done: new Promise((_resolve, reject) => {
      if (signal?.aborted) return reject(new Error('aborted'))
      signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    }),
  }
}

/**
 * 假 CLI 上下文：exec(command, signal) 返回 runCli 期望的 handle。
 * @returns {{ ctx: object, started: Array<{command: string, at: number}> }}
 */
function cliContext({ missing = false, exec }) {
  const started = []
  const ctx = {
    get() {
      return undefined
    },
    subprocess: {
      async resolveExecutable(name) {
        if (missing) throw new Error(`command not found: ${name}`)
        return `${name}.exe`
      },
      spawn({ argv, signal }) {
        const command = argv.slice(1).join(' ')
        started.push({ command, at: Date.now() })
        return exec(command, signal)
      },
    },
  }
  return { ctx, started }
}

/** 把 >=1s 的定时器缩短到 10ms，让「30s CLI 超时」这类分支能在毫秒级测完。 */
async function withFastTimers(fn) {
  const realSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = (callback, delay, ...rest) =>
    realSetTimeout(callback, Number(delay) >= 1000 ? 10 : delay, ...rest)
  try {
    return await fn()
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
}

// ---- 测试驱动 -----------------------------------------------------------

const { check, summary } = createCheckRunner()

async function main() {
  // ================= library =================

  await check('首次使用：文件不存在时返回空库且不带 notes', async () => {
    const workspace = await makeWorkspace()
    const library = await readLibrary(libraryContext(workspace))
    assert.deepEqual(library, { favorites: [], deleted: [], collections: [] })
  })

  await check('20 个并发收藏无丢失，落盘为合法 JSON 且无临时文件残留', async () => {
    const workspace = await makeWorkspace()
    const ctx = libraryContext(workspace)
    const paths = favoritePaths('j1', 20)

    const saved = await Promise.all(paths.map((path) => setFavorite(ctx, path, true)))
    assert.equal(saved.length, 20)
    for (const item of saved) assert.equal(item.ok, true)

    const disk = await readLibraryFile(workspace)
    assert.deepEqual(disk.favorites, [...paths].sort(), '并发写入不应丢收藏')
    assert.deepEqual(disk.deleted, [])

    const entries = await readdir(join(workspace, '.aigc-studio'))
    assert.ok(
      !entries.some((name) => name.startsWith('library.json.tmp-')),
      `不应残留临时文件：${entries.join(', ')}`,
    )
  })

  await check('收藏与删除并发混跑：串行队列保证顺序，删除的收藏被剔除', async () => {
    const workspace = await makeWorkspace()
    const ctx = libraryContext(workspace)
    const favorites = favoritePaths('j2', 20)
    const removed = favorites.slice(0, 10)

    const writes = [
      ...favorites.map((path) => setFavorite(ctx, path, true)),
      ...removed.map((path) => recordDeleted(ctx, [path])),
    ]
    await Promise.all(writes)

    const library = await readLibrary(ctx)
    assert.ok(!library.notes, `不应报告损坏：${JSON.stringify(library.notes)}`)
    assert.deepEqual(library.favorites, favorites.slice(10).sort(), '已被删除的收藏应被剔除且其余收藏保留')
    assert.equal(library.deleted.length, 10, '删除记录不应丢失')
    for (const path of removed) assert.ok(library.deleted.some((item) => item.path === path), `缺少删除记录 ${path}`)
  })

  await check('并发读写：任意时刻读到的都是完整快照（不损坏、不重复、已排序）', async () => {
    const workspace = await makeWorkspace()
    const ctx = libraryContext(workspace)
    const paths = favoritePaths('j3', 30)
    const finalSet = new Set(paths)

    const writers = paths.map((path) => setFavorite(ctx, path, true))
    const snapshots = await Promise.all(Array.from({ length: 40 }, () => readLibrary(ctx)))
    await Promise.all(writers)

    for (const snapshot of snapshots) {
      assert.ok(!snapshot.notes, `读取不应命中损坏态：${JSON.stringify(snapshot.notes)}`)
      assert.equal(new Set(snapshot.favorites).size, snapshot.favorites.length, '快照内不应有重复项')
      assert.deepEqual(snapshot.favorites, [...snapshot.favorites].sort(), '快照应始终是有序的')
      for (const path of snapshot.favorites) assert.ok(finalSet.has(path), `快照出现未写入路径 ${path}`)
    }

    const finalLibrary = await readLibrary(ctx)
    assert.equal(finalLibrary.favorites.length, 30, '全部写完后 30 条收藏都应存在')
  })

  await check('损坏文件：readLibrary 给 notes，写入被拒绝且原文件保持完整', async () => {
    const workspace = await makeWorkspace()
    const ctx = libraryContext(workspace)
    const corrupt = '{"favorites": ["imagen-output/old/a.png"], '
    await mkdir(join(workspace, '.aigc-studio'), { recursive: true })
    await writeFile(libraryFile(workspace), corrupt, 'utf8')

    const before = await readLibrary(ctx)
    assert.deepEqual(before.favorites, [])
    assert.ok(Array.isArray(before.notes) && before.notes.length > 0, '损坏时应返回可展示的 notes，而不是静默空库')

    const saved = await setFavorite(ctx, 'imagen-output/new/b.png', true)
    assert.equal(saved.ok, false)
    assert.equal(saved.code, 'library_unreadable')
    assert.equal(await readFile(libraryFile(workspace), 'utf8'), corrupt, '读取失败时绝不能覆写原文件')

    const deleted = await recordDeleted(ctx, ['imagen-output/old/a.png'])
    assert.equal(deleted.ok, false)
    const collected = await updateCollections(ctx, { action: 'create', name: '不应创建' })
    assert.equal(collected.ok, false)
    assert.equal(await readFile(libraryFile(workspace), 'utf8'), corrupt, '所有写路径都必须拒绝覆写损坏文件')
  })

  await check('写入失败不破坏旧状态：目标不可替换时抛错且旧目录原样保留', async () => {
    const workspace = await makeWorkspace()
    const ctx = libraryContext(workspace)
    const target = libraryFile(workspace)
    await mkdir(target, { recursive: true })
    const marker = join(target, 'marker.txt')
    await writeFile(marker, 'keep', 'utf8')

    const result = await setFavorite(ctx, 'imagen-output/x/a.png', true)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'library_unreadable')

    assert.equal((await stat(target)).isDirectory(), true, '失败写入不应删除/替换已有目标')
    assert.equal(await readFile(marker, 'utf8'), 'keep', '已有内容不应被截断')
    const entries = await readdir(join(workspace, '.aigc-studio'))
    assert.ok(
      !entries.some((name) => name.startsWith('library.json.tmp-')),
      `失败后不应残留临时文件：${entries.join(', ')}`,
    )
  })

  await check('路径规范化与去重：反斜杠统一为斜杠，重复收藏/删除只记一次', async () => {
    const workspace = await makeWorkspace()
    const ctx = libraryContext(workspace)

    await setFavorite(ctx, 'imagen-output\\a\\b.png', true)
    await setFavorite(ctx, 'imagen-output/a/b.png', true)
    await setFavorite(ctx, 'imagen-output/a/b.png', true)
    let library = await readLibrary(ctx)
    assert.deepEqual(library.favorites, ['imagen-output/a/b.png'])

    await recordDeleted(ctx, ['imagen-output\\c\\d.png', 'imagen-output/c/d.png'])
    await recordDeleted(ctx, ['imagen-output/c/d.png'])
    library = await readLibrary(ctx)
    assert.equal(library.deleted.length, 1)
    assert.equal(library.deleted[0].path, 'imagen-output/c/d.png')
    assert.deepEqual(library.favorites, ['imagen-output/a/b.png'], '删除非收藏路径不影响收藏')
  })

  await check('集合：创建 / 重命名 / 加入 / 移出 / 删除，删图同步摘除引用', async () => {
    const workspace = await makeWorkspace()
    const ctx = libraryContext(workspace)

    const created = await updateCollections(ctx, { action: 'create', name: '角色素材' })
    assert.equal(created.ok, true)
    assert.equal(created.collections.length, 1)
    assert.equal(created.collections[0].name, '角色素材')
    const id = created.collections[0].id

    const duplicate = await updateCollections(ctx, { action: 'create', name: '角色素材' })
    assert.equal(duplicate.ok, false)
    assert.equal(duplicate.code, 'duplicate_name')

    const added = await updateCollections(ctx, {
      action: 'add',
      id,
      paths: ['imagen-output/a/1.png', 'imagen-output/a/2.png', 'imagen-output/a/1.png'],
    })
    assert.equal(added.ok, true)
    assert.deepEqual(added.collections[0].paths, ['imagen-output/a/1.png', 'imagen-output/a/2.png'])

    await recordDeleted(ctx, ['imagen-output/a/1.png'])
    let library = await readLibrary(ctx)
    assert.deepEqual(library.collections[0].paths, ['imagen-output/a/2.png'], '删图后集合不留失效路径')

    const renamed = await updateCollections(ctx, { action: 'rename', id, name: '主角素材' })
    assert.equal(renamed.ok, true)
    assert.equal(renamed.collections[0].name, '主角素材')

    const removed = await updateCollections(ctx, { action: 'remove', id, paths: ['imagen-output/a/2.png'] })
    assert.equal(removed.ok, true)
    assert.deepEqual(removed.collections[0].paths, [])

    const deleted = await updateCollections(ctx, { action: 'delete', id })
    assert.equal(deleted.ok, true)
    assert.deepEqual(deleted.collections, [])
    const disk = await readLibraryFile(workspace)
    assert.deepEqual(disk.collections, [])
  })

  // ================= output 原子写 =================

  await check('saveJobOutput：图片与 meta 完整落盘，无临时文件残留', async () => {
    const workspace = await makeWorkspace()
    const ctx = libraryContext(workspace)
    const job = outputJob('atomic-ok')
    const out = await saveJobOutput(ctx, job, outputResults(2))

    assert.equal(out.images.length, 2)
    assert.match(out.dir, /^imagen-output\/\d{8}-\d{6}-atomic-ok$/)
    const dirAbsolute = join(workspace, ...out.dir.split('/'))
    const entries = await readdir(dirAbsolute)
    assert.deepEqual([...entries].sort(), ['01.png', '02.png', 'meta.json'], `目录内容：${entries.join(', ')}`)

    for (const image of out.images) {
      const bytes = await readFile(join(dirAbsolute, image.file))
      assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${image.file} 不是完整 PNG`)
    }
    const meta = JSON.parse(await readFile(join(workspace, ...out.metaFile.split('/')), 'utf8'))
    assert.equal(meta.jobId, job.id)
    assert.equal(meta.images.length, 2)
    assert.equal(meta.params.prompt, '原子写测试')
    assert.ok(!entries.some((name) => name.includes('.tmp-')), `不应残留临时文件：${entries.join(', ')}`)
  })

  await check('saveJobOutput：写入失败不破坏已有产物且清理临时文件', async () => {
    const workspace = await makeWorkspace()
    const ctx = libraryContext(workspace)
    const job = outputJob('atomic-fail')
    const results = outputResults(2)

    // 产物目录名带秒级时间戳：在同一秒内先写一次，再把 01.png 换成同名目录，
    // 下一次 rename 的目标就不是文件，必然失败。跨秒会换目录，重试直到落在同一秒内。
    let prepared = null
    for (let attempt = 0; attempt < 5 && !prepared; attempt += 1) {
      const before = stamp()
      let out
      try {
        out = await saveJobOutput(ctx, job, results)
      } catch {
        continue
      }
      if (stamp() !== before) continue
      const dirAbsolute = join(workspace, ...out.dir.split('/'))
      await rm(join(dirAbsolute, '01.png'))
      await mkdir(join(dirAbsolute, '01.png'))
      if (stamp() !== before) continue
      let rejected = false
      try {
        await saveJobOutput(ctx, job, results)
      } catch {
        rejected = true
      }
      if (rejected) prepared = { dirAbsolute }
    }
    assert.ok(prepared, '未能在同一秒内构造写入失败场景')

    const entries = await readdir(prepared.dirAbsolute)
    assert.ok(!entries.some((name) => name.includes('.tmp-')), `失败后不应残留临时文件：${entries.join(', ')}`)
    assert.equal((await stat(join(prepared.dirAbsolute, '01.png'))).isDirectory(), true, '冲突目标不应被替换或删除')
    const meta = JSON.parse(await readFile(join(prepared.dirAbsolute, 'meta.json'), 'utf8'))
    assert.equal(meta.jobId, job.id, '旧 meta.json 应保持完整（未被半截覆盖）')
  })

  // ================= kaggle probe =================

  await check('runCli：可执行文件缺失时返回 failure=spawn 而不是抛异常', async () => {
    const { ctx } = cliContext({
      missing: true,
      exec() {
        throw new Error('should not spawn')
      },
    })
    const result = await runCli(ctx, ['kaggle', '--version'], 100)
    assert.equal(result.failure, 'spawn')
    assert.equal(result.code, -1)
    assert.match(result.stderr, /command not found/)
  })

  await check('runCli：命令卡死时返回 failure=timeout 且标注超时', async () => {
    const { ctx } = cliContext({
      exec: (_command, signal) => hangingResult(signal),
    })
    const result = await runCli(ctx, ['kaggle', '--version'], 25)
    assert.equal(result.failure, 'timeout')
    assert.equal(result.code, -1)
    assert.match(result.stderr, /timeout after 25ms/)
  })

  await check('probe：CLI 缺失时给出 cli_missing 与安装提示', async () => {
    const { ctx } = cliContext({
      missing: true,
      exec() {
        throw new Error('should not spawn')
      },
    })
    const probe = await probeKaggle(ctx)
    assert.equal(probe.cli.present, false)
    assert.equal(probe.auth.ok, false)
    assert.equal(probe.auth.errorCode, 'cli_missing')
    assert.ok(probe.notes.some((note) => note.includes('pip install -U kaggle')), `notes=${JSON.stringify(probe.notes)}`)
  })

  await check('probe：版本串不再重复，auth/quota/username 并发发起', async () => {
    const { ctx, started } = cliContext({
      exec(command) {
        if (command.includes('--version')) return cliResult({ stdout: 'Kaggle CLI 2.2.5', delayMs: 20 })
        if (command.includes('kernels list')) return cliResult({ exitCode: 0, delayMs: 20 })
        if (command.includes('quota')) return cliResult({ exitCode: 1, stderr: 'Connection reset by peer', delayMs: 20 })
        if (command.includes('config view')) {
          return cliResult({
            stdout: 'Configuration values from C:\\Users\\test\\.kaggle\n- username: alice\n- auth_method: ACCESS_TOKEN\n',
            delayMs: 20,
          })
        }
        throw new Error(`unexpected command: ${command}`)
      },
    })

    const probe = await probeKaggle(ctx)
    assert.equal(probe.cli.present, true)
    assert.equal(probe.cli.version, '2.2.5', `version=${probe.cli.version}`)
    assert.ok(probe.notes.includes('kaggle CLI 2.2.5'), `notes=${JSON.stringify(probe.notes)}`)
    assert.ok(
      !probe.notes.some((note) => /kaggle CLI CLI/.test(note)),
      `版本串不应重复：${JSON.stringify(probe.notes)}`,
    )
    assert.equal(probe.auth.ok, true)
    assert.equal(probe.quota.available, false, 'quota 失败只降级展示，不影响探测结果')
    assert.equal(probe.cli.username, 'alice')
    assert.ok(probe.notes.some((note) => note.includes('配额接口不可用')))

    const versionCall = started.find((item) => item.command.includes('--version'))
    const followUps = started.filter((item) => !item.command.includes('--version'))
    assert.ok(versionCall, '应先跑 kaggle --version')
    assert.deepEqual(
      followUps.map((item) => item.command.split(' ').slice(0, 2).join(' ')).sort(),
      ['config view', 'kernels list', 'quota'],
      `并发命令集合不符：${JSON.stringify(started.map((item) => item.command))}`,
    )
    const span = Math.max(...followUps.map((item) => item.at)) - Math.min(...followUps.map((item) => item.at))
    assert.ok(span <= 30, `三个检查应并发发起，实际启动间隔 ${span}ms`)
  })

  await check('probe：CLI 启动超时不再误报 cli_missing', async () => {
    const { ctx } = cliContext({
      exec: (_command, signal) => hangingResult(signal),
    })
    const probe = await withFastTimers(() => probeKaggle(ctx))
    assert.equal(probe.cli.present, true, '超时应判定为 CLI 存在但启动超时')
    assert.equal(probe.cli.version, null)
    assert.equal(probe.auth.ok, false)
    assert.equal(probe.auth.errorCode, 'cli_timeout')
    assert.ok(
      !probe.notes.some((note) => note.includes('未找到')),
      `不应再提示未找到 CLI：${JSON.stringify(probe.notes)}`,
    )
    assert.ok(probe.notes.some((note) => note.includes('启动超时')), `notes=${JSON.stringify(probe.notes)}`)
  })
}

try {
  await main()
} finally {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})))
  summary()
}

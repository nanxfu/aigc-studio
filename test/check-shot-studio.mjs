/**
 * Phase 2 Shot Studio 离线单元测试：
 *  - 视频 L1 运镜/动作/节奏词典与 I2V 静态词剥离（shared/video-prompt.js）
 *  - L1 Linter 视频模式规则（video.no_motion / video.static_heavy 一键精简）
 *  - 多模态 VLM「图转影（mode: 'i2v'）」翻译与本地兜底（server/enhance.js）
 *  - Shot Strip 分镜接力条纯逻辑（web/logic/shotStrip.js）
 *  - FFmpeg 无损拼接 + 重编码降级 + 缺 ffmpeg 报错（server/video-concat.js）
 */

import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { applyLintFix, lintPrompt } from '../shared/prompt-linter.js'
import {
  buildLocalI2vPrompt,
  searchVideoLexicon,
  stripStaticTermsForI2v,
} from '../shared/video-prompt.js'
import { enhancePrompt } from '../server/enhance.js'
import {
  buildConcatListContent,
  buildFfmpegConcatArgs,
  concatWorkspaceVideos,
  escapeConcatPath,
} from '../server/video-concat.js'
import {
  addShotToStrip,
  collectRecentVideoShots,
  continuationOf,
  draftShotOf,
  isDerivedFromFrame,
  nextShotNumber,
  removeShotFromStrip,
  reorderShots,
  shotStripPhaseOf,
  totalShotDuration,
} from '../web/logic/shotStrip.js'
import { readHistoryItem, scanHistory } from '../server/output.js'
import { createImportRoutes } from '../server/routes/import.js'

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

/** 构造一个尺寸可指定、像素全透明的合法 PNG（CRC 由 zlib 的 CRC32 表算法手写）。 */
const PNG_CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

function pngCrc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) crc = PNG_CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, 'latin1')
  const chunk = Buffer.alloc(12 + data.length)
  chunk.writeUInt32BE(data.length, 0)
  typeBytes.copy(chunk, 4)
  data.copy(chunk, 8)
  chunk.writeUInt32BE(pngCrc32(Buffer.concat([typeBytes, data])), 8 + data.length)
  return chunk
}

function makeSolidPng(width, height) {
  const raw = Buffer.alloc((width * 4 + 1) * height)
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

test('searchVideoLexicon: matches Chinese and English camera/motion/pacing cues', () => {
  const zoomHits = searchVideoLexicon('推镜')
  assert.ok(zoomHits.some((item) => item.tag === 'slow zoom in'))
  const windHits = searchVideoLexicon('风吹')
  assert.ok(windHits.some((item) => item.tag.includes('hair swaying')))
  const pacingHits = searchVideoLexicon('慢动作', { category: 'pacing' })
  assert.ok(pacingHits.some((item) => item.tag === 'gentle slow motion'))
})

test('stripStaticTermsForI2v: removes static Danbooru tags and preserves motion cues', () => {
  const input = 'masterpiece, best quality, 1girl, blue eyes, white dress, turns head toward camera'
  const result = stripStaticTermsForI2v(input)
  assert.equal(result.staticCount, 5)
  assert.ok(!result.cleaned.toLowerCase().includes('masterpiece'))
  assert.ok(!result.cleaned.toLowerCase().includes('1girl'))
  assert.ok(result.cleaned.includes('turns head toward camera'))
  assert.equal(result.hasMotion, true)

  const allStatic = stripStaticTermsForI2v('masterpiece, best quality, 1girl, solo, blue eyes')
  assert.ok(allStatic.cleaned.includes('subtle natural movement'))
})

test('buildLocalI2vPrompt: translates Chinese motion intent without copying static tags', () => {
  const out = buildLocalI2vPrompt('缓慢推镜，长发随风飘动，自然微笑')
  assert.ok(out.includes('slow zoom in'))
  assert.ok(out.includes('hair swaying'))
  const bridge = buildLocalI2vPrompt('', { hasLastFrame: true })
  assert.ok(bridge.toLowerCase().includes('ending frame'))
})

test('lintPrompt: fires video.no_motion even on natural style and offers one-click strip for video.static_heavy', () => {
  const noMotionIssues = lintPrompt({
    text: 'a girl standing under cherry blossoms in golden sunset',
    style: 'natural',
    mediaMode: 'i2v',
  })
  const noMotion = noMotionIssues.find((item) => item.id === 'video.no_motion')
  assert.ok(noMotion, 'video.no_motion should trigger on natural style in i2v mode')
  assert.ok(noMotion.fix && noMotion.fix.kind === 'append')

  const staticPrompt = 'masterpiece, best quality, 1girl, solo, long hair, blue eyes, white dress, looking at viewer'
  const staticIssues = lintPrompt({
    text: staticPrompt,
    style: 'natural',
    mediaMode: 'i2v',
  })
  const staticHeavy = staticIssues.find((item) => item.id === 'video.static_heavy')
  assert.ok(staticHeavy, 'video.static_heavy should trigger for static-heavy I2V prompt')
  assert.ok(staticHeavy.fix, 'video.static_heavy should provide a one-click strip fix')
  const fixed = applyLintFix(staticPrompt, staticHeavy.fix)
  assert.ok(!fixed.toLowerCase().includes('masterpiece'))
  assert.ok(fixed.toLowerCase().includes('movement'))
})

test('enhancePrompt(mode="i2v"): falls back cleanly when LLM is unconfigured', async () => {
  const ctx = { get: () => null }
  const result = await enhancePrompt(ctx, '缓慢推镜，微微转头', {
    mode: 'i2v',
    firstFramePath: 'output/nonexistent.png',
  })
  assert.equal(result.source, 'local')
  assert.equal(result.note, 'llm_unconfigured')
  assert.ok(result.prompt.includes('slow zoom in'))
  assert.ok(result.prompt.includes('turns head'))
})

test('enhancePrompt(mode="i2v"): sends firstFramePath as multimodal image block to configured VLM', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aigc-i2v-vlm-'))
  try {
    const outDir = join(root, 'outputs', 'clip1')
    await mkdir(outDir, { recursive: true })
    // 1x1 valid PNG header bytes
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
      'base64',
    )
    await writeFile(join(outDir, '01.png'), pngBytes)

    let capturedMessages = null
    const ctx = {
      get(name) {
        if (name === 'workingDirectory') return { defaultDirectory: root }
        if (name === 'agentDefaultModel') {
          return { currentSelection: () => ({ provider: 'openai', model: 'gpt-4o' }) }
        }
        if (name === 'llm') {
          return {
            describe: () => ({ configured: true }),
            async *stream(req) {
              capturedMessages = req.messages
              yield { type: 'text-delta', text: 'Slow zoom in as she turns her head gently toward the camera, hair swaying in the evening breeze.' }
            },
          }
        }
        return null
      },
    }

    const result = await enhancePrompt(ctx, '缓慢推镜，转头看镜头', {
      mode: 'i2v',
      firstFramePath: 'outputs/clip1/01.png',
    })
    assert.equal(result.source, 'model')
    assert.equal(result.visionUsed, true)
    assert.ok(result.prompt.includes('Slow zoom in'))
    assert.ok(Array.isArray(capturedMessages) && capturedMessages.length === 1)
    const blocks = capturedMessages[0].content
    assert.ok(blocks.some((b) => b.type === 'image' && b.mimeType === 'image/png' && b.data.length > 10))
    assert.ok(blocks.some((b) => b.type === 'text' && b.text.includes('缓慢推镜')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('shotStrip logic: add dedupes, reorder moves immutably, totalDuration sums, collectRecent excludes concat', () => {
  const e1 = { image: { path: 'output/a/01.mp4', url: '/files/a.mp4', mediaType: 'video', duration: 5 }, item: { prompt: 'shot 1' } }
  const e2 = { image: { path: 'output/b/01.mp4', url: '/files/b.mp4', mediaType: 'video', duration: 6 }, item: { prompt: 'shot 2' } }
  const eConcat = { image: { path: 'output/c/01.mp4', url: '/files/c.mp4', mediaType: 'video', duration: 11 }, item: { tool: 'concat' } }

  let strip = addShotToStrip([], e1)
  strip = addShotToStrip(strip, e1) // dedupe
  strip = addShotToStrip(strip, e2)
  assert.equal(strip.length, 2)
  assert.equal(totalShotDuration(strip), 11)

  const swapped = reorderShots(strip, 0, 1)
  assert.equal(swapped[0].path, 'output/b/01.mp4')
  assert.equal(strip[0].path, 'output/a/01.mp4')

  const removed = removeShotFromStrip(swapped, 'output/b/01.mp4')
  assert.equal(removed.length, 1)
  assert.equal(removed[0].path, 'output/a/01.mp4')

  const recent = collectRecentVideoShots([eConcat, e2, e1])
  assert.equal(recent.length, 2)
  assert.equal(recent[0].path, 'output/a/01.mp4')
})

test('shotStrip self-explaining states: phase, next number, draft card, continuation context', () => {
  const e1 = { image: { path: 'output/a/01.mp4', url: '/files/a.mp4', mediaType: 'video', duration: 5 } }
  const e2 = { image: { path: 'output/b/01.mp4', url: '/files/b.mp4', mediaType: 'video', duration: 5 } }
  assert.equal(shotStripPhaseOf([]), 'empty')
  assert.equal(shotStripPhaseOf(addShotToStrip([], e1)), 'single')
  assert.equal(shotStripPhaseOf(addShotToStrip(addShotToStrip([], e1), e2)), 'multi')
  assert.equal(nextShotNumber([]), 1)
  assert.equal(nextShotNumber([{}, {}]), 3)

  assert.equal(draftShotOf({ index: 0, url: '/frame.png' }), null, '段号必须从 1 起')
  assert.equal(draftShotOf({ index: 2, url: '' }), null, '没有缩略图不出草稿卡')
  assert.deepEqual(draftShotOf({ index: 2, url: '/frame.png' }), { index: 2, url: '/frame.png', status: 'draft' })
  assert.equal(draftShotOf({ index: 2, url: '/frame.png', status: 'generating' }).status, 'generating')

  const draft = { number: 2, framePath: 'output/frames/last.png', url: '/frame.png' }
  assert.deepEqual(
    continuationOf({ references: [{ path: 'output/frames/last.png' }], draft }),
    { number: 2, fromShot: 1 },
  )
  assert.equal(
    continuationOf({ references: [{ path: 'output/other.png' }], draft }),
    null,
    '首帧被换掉后不再是续写上下文',
  )
  assert.equal(continuationOf({ references: [], draft }), null, '没有锁帧就没有续写上下文')
  assert.equal(continuationOf({ references: [{ path: 'output/frames/last.png' }], draft: null }), null, '转视频不是续写')

  // 派生判定：只收编真正由当前草稿尾帧派生的新视频，避免点看无关旧视频时误吞草稿。
  assert.equal(
    isDerivedFromFrame({ item: { sourceImage: 'output/frames/last.png' } }, 'output/frames/last.png'),
    true,
  )
  assert.equal(
    isDerivedFromFrame(
      { item: { params: { references: [{ path: 'output/frames/last.png' }] } } },
      'output/frames/last.png',
    ),
    true,
  )
  assert.equal(
    isDerivedFromFrame({ item: { sourceImage: 'output/other.png', params: { references: [] } } }, 'output/frames/last.png'),
    false,
  )
  assert.equal(isDerivedFromFrame({ item: {} }, 'output/frames/last.png'), false)
})

test('hidden frame_ref import: readable asset, absent from history but returned via readback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aigc-hidden-frame-'))
  const workspace = join(root, 'workspace')
  await mkdir(join(workspace, 'outputs'), { recursive: true })
  const ctx = {
    get(name) {
      if (name === 'workingDirectory') return { defaultDirectory: workspace }
      return null
    },
  }
  const log = { warn() {}, debug() {}, info() {} }
  const routes = createImportRoutes({ ctx, log })
  const route = routes.find((entry) => entry.name === 'import-file')
  // 1×1 会被 minEdge 拒绝，用 768×768 的合法透明 PNG 走真实导入校验。
  const hiddenPng = makeSolidPng(768, 768)

  try {
    const call = (body) =>
      new Promise((resolve, reject) => {
        const req = {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          on() {},
          destroy() {},
        }
        // readJsonBody 监听 data/end；这里一次性投递完整 body，并让 handler 直接处理。
        req.on = (event, cb) => {
          if (event === 'data') setImmediate(() => cb(Buffer.from(JSON.stringify(body))))
          if (event === 'end') setImmediate(cb)
          return req
        }
        const res = {
          statusCode: 0,
          payload: null,
          writeHead(code) {
            this.statusCode = code
          },
          end(chunk) {
            this.payload = chunk ? JSON.parse(String(chunk)) : null
            resolve({ status: this.statusCode, body: this.payload })
          },
        }
        Promise.resolve(route.handler(req, res)).catch(reject)
      })

    const hidden = await call({ data: hiddenPng.toString('base64'), name: 'extend-last.png', purpose: 'frame_ref' })
    assert.equal(hidden.status, 200, JSON.stringify(hidden.body))
    assert.equal(hidden.body.entry.item.hidden, true, '回执如实透传 hidden')
    assert.equal(hidden.body.entry.item.source, 'import')
    const path = hidden.body.entry.image.path

    // 文件本身可读：/api/file 走 resolveOutputPath，不关心 hidden。
    const { resolveOutputPath } = await import('../server/paths.js')
    const resolved = await resolveOutputPath(ctx, path)
    assert.ok(resolved && resolved.absolute, '隐藏帧仍可被文件服务解析')

    const page = await scanHistory(ctx, { limit: 50, offset: 0 })
    assert.equal(page.items.length, 0, '隐藏帧不得出现在 /history')
    assert.equal(page.hasMore, false)

    // 直接读单条仍能拿到（导入回执路径），并且 hidden=true。
    const dirName = path.split('/')[1]
    const includeHidden = await readHistoryItem(ctx, join(workspace, 'outputs'), dirName, null, {
      includeHidden: true,
    })
    assert.equal(includeHidden.hidden, true)
    assert.equal(includeHidden.images[0].path, path)
    const hiddenSkipped = await readHistoryItem(ctx, join(workspace, 'outputs'), dirName)
    assert.equal(hiddenSkipped, null, '默认读取跳过隐藏帧')

    // 主动截帧不带 purpose：照旧进历史。
    const visible = await call({ data: hiddenPng.toString('base64'), name: 'capture-last.png' })
    assert.equal(visible.status, 200)
    assert.equal(visible.body.entry.item.hidden, false)
    const afterCapture = await scanHistory(ctx, { limit: 50, offset: 0 })
    assert.equal(afterCapture.items.length, 1, '主动截帧仍进历史')
    assert.equal(afterCapture.items[0].images[0].path, visible.body.entry.image.path)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('video-concat: list escaping, args, copy success, reencode fallback, and ffmpeg_missing error', async () => {
  assert.equal(escapeConcatPath("D:\\tmp\\o'neil\\a.mp4"), "D:/tmp/o'\\''neil/a.mp4")
  const listText = buildConcatListContent(['/tmp/1.mp4', '/tmp/2.mp4'])
  assert.equal(listText, "file '/tmp/1.mp4'\nfile '/tmp/2.mp4'")

  const copyArgs = buildFfmpegConcatArgs('/tmp/list.txt', '/tmp/out.mp4')
  assert.ok(copyArgs.includes('-c') && copyArgs.includes('copy'))
  const reencodeArgs = buildFfmpegConcatArgs('/tmp/list.txt', '/tmp/out.mp4', { reencode: true })
  assert.ok(reencodeArgs.includes('libx264'))

  const root = await mkdtemp(join(tmpdir(), 'aigc-concat-test-'))
  try {
    const outDir = join(root, 'outputs', 'clips')
    await mkdir(outDir, { recursive: true })
    const fakeMp4 = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex')
    await writeFile(join(outDir, '01.mp4'), fakeMp4)
    await writeFile(join(outDir, '02.mp4'), fakeMp4)
    const ctx = {
      get(name) {
        if (name === 'workingDirectory') return { defaultDirectory: root }
        return null
      },
    }

    // 1. Copy success
    const resCopy = await concatWorkspaceVideos(ctx, {
      paths: ['outputs/clips/01.mp4', 'outputs/clips/02.mp4'],
      totalDuration: 10,
      execFileImpl: async (_bin, args) => {
        const outPath = args[args.length - 1]
        await writeFile(outPath, fakeMp4)
      },
    })
    assert.equal(resCopy.ok, true)
    assert.equal(resCopy.mode, 'copy')
    assert.equal(resCopy.clipCount, 2)
    assert.equal(resCopy.image.mediaType, 'video')

    // 2. Copy fails -> automatic reencode fallback
    let calls = 0
    const resReencode = await concatWorkspaceVideos(ctx, {
      paths: ['outputs/clips/01.mp4', 'outputs/clips/02.mp4'],
      execFileImpl: async (_bin, args) => {
        calls += 1
        if (calls === 1) throw new Error('codec mismatch')
        const outPath = args[args.length - 1]
        await writeFile(outPath, fakeMp4)
      },
    })
    assert.equal(resReencode.ok, true)
    assert.equal(resReencode.mode, 'reencode')
    assert.equal(calls, 2)

    // 3. Missing ffmpeg -> 503 ffmpeg_missing
    await assert.rejects(
      () =>
        concatWorkspaceVideos(ctx, {
          paths: ['outputs/clips/01.mp4', 'outputs/clips/02.mp4'],
          execFileImpl: async () => {
            throw Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' })
          },
        }),
      (err) => err.code === 'ffmpeg_missing' && err.status === 503,
    )

    // 4. Fewer than 2 clips -> 400 invalid_request
    await assert.rejects(
      () => concatWorkspaceVideos(ctx, { paths: ['outputs/clips/01.mp4'] }),
      (err) => err.code === 'invalid_request' && err.status === 400,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

let passed = 0
for (const { name, fn } of tests) {
  try {
    await fn()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (error) {
    console.error(`FAIL ${name}`)
    console.error(error)
    process.exitCode = 1
  }
}
console.log(`\n${passed}/${tests.length} Shot Studio Phase 2 tests passed`)

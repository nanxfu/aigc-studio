/**
 * Phase 2 Shot Studio 离线单元测试：
 *  - 视频 L1 运镜/动作/节奏词典与 I2V 静态词剥离（shared/video-prompt.js）
 *  - L1 Linter 视频模式规则（video.no_motion / video.static_heavy 一键精简）
 *  - 多模态 VLM「图转影（mode: 'i2v'）」翻译与本地兜底（server/enhance.js）
 *  - Shot Strip 分镜接力条纯逻辑（web/logic/shotStrip.js）
 *  - FFmpeg 无损拼接 + 重编码降级 + 缺 ffmpeg 报错（server/video-concat.js）
 */

import assert from 'node:assert/strict'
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
  removeShotFromStrip,
  reorderShots,
  totalShotDuration,
} from '../web/logic/shotStrip.js'

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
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

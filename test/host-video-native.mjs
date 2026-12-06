/**
 * WP4 自托管开源视频 Host 双轨调度与云卡选机单测（离线，零真实网络/GPU）。
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { generate } from '../server/jobs/dispatcher.js'
import { normalizeVideoResults } from '../server/jobs/protocol.js'
import { JobQueue } from '../server/jobs/queue.js'
import { resolveWorkloadProfile } from '../server/providers/vast-host-selector.js'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()

function makeMockSession({ provider = 'vast', capabilities = null } = {}) {
  const caps = capabilities ?? {
    tools: ['generate', 'upscale', 'mesh3d', 'video'],
    result_modes: ['inline', 'binary'],
    video: { models: ['wan22-i2v-a14b'], backends: ['wan22'], nvfp4Ready: false, sageAttention: true },
  }
  return {
    provider: { id: provider },
    capabilities: () => caps,
    snapshot: () => ({
      state: 'ready',
      provider,
      capabilities: caps,
    }),
    connection: () => ({ endpoint: 'http://127.0.0.1:9999', token: 'tok-test' }),
    on: () => () => {},
  }
}

await check('wan22-i2v-a14b 自动命中 Vast video-wan22 画像（24G VRAM / 64G RAM / 500Mbps）', () => {
  const profile = resolveWorkloadProfile({ presetId: 'wan22-i2v-a14b' })
  assert.equal(profile.id, 'video-wan22')
  assert.ok(profile.minVramGb >= 24)
  assert.ok(profile.minRamGb >= 64)
  assert.ok(profile.minDownMbps >= 500)
})

await check('submit 入队校验：支持 Wan 2.2 三档模式、4k+1 帧数与双专家 LoRA 家族硬拦截', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aigc-video-host-'))
  try {
    const queue = new JobQueue({
      ctx: { workspaceDir: dir, outputsDir: join(dir, 'outputs') },
      session: makeMockSession({ provider: 'vast' }),
      defaultPreset: 'sdxl-lightning',
      options: { provider: 'vast' },
    })
    queue.paused = true

    // 1. 合法双专家 Wan LoRA 入队成功
    const okRes = queue.submit({
      presetId: 'wan22-i2v-a14b',
      prompt: 'A girl dancing in rain, cinematic camera pan',
      negativePrompt: 'blurry, static',
      duration: 5,
      resolution: '480p',
      ratio: '16:9',
      videoMode: 'balanced',
      loras: {
        highNoise: [{ name: 'wan-action', family: 'Wan', path: 'loras/wan_action.safetensors', scale: 0.9, nsfw: true }],
        lowNoise: [{ name: 'wan-detail', family: 'wan', url: 'https://huggingface.co/foo/bar/resolve/main/detail.safetensors', scale: 0.6 }],
      },
    })
    assert.equal(okRes.ok, true, okRes.message)
    assert.equal(okRes.job.tool, 'video')
    assert.equal(okRes.job.mediaType, 'video')
    assert.equal(okRes.job.params.videoMode, 'balanced')
    assert.equal(okRes.job.params.videoFps, 16)
    assert.equal(okRes.job.params.videoNumFrames, 81)
    assert.equal(okRes.job.params.loras.highNoise.length, 1)
    assert.equal(okRes.job.params.loras.lowNoise.length, 1)
    assert.equal(okRes.job.params.nsfw, true)

    // 1b. 720p 16:9 精确映射 1280x720（不误落 768p）
    const res720 = queue.submit({
      presetId: 'wan22-i2v-a14b',
      prompt: '720p test',
      resolution: '720p',
      ratio: '16:9',
      videoMode: 'fast',
    })
    assert.equal(res720.ok, true, res720.message)
    assert.equal(res720.job.params.width, 1280)
    assert.equal(res720.job.params.height, 720)

    // 2. 非法底座家族 LoRA 硬拦截
    const badFamily = queue.submit({
      presetId: 'wan22-i2v-a14b',
      prompt: 'test',
      loras: {
        highNoise: [{ name: 'sdxl-style', family: 'SDXL', path: 'loras/sdxl.safetensors', scale: 1.0 }],
      },
    })
    assert.equal(badFamily.ok, false)
    assert.equal(badFamily.code, 'invalid_request')

    // 3. 非 4k+1 帧数拒绝
    const badFrames = queue.submit({
      presetId: 'wan22-i2v-a14b',
      prompt: 'test',
      videoNumFrames: 80,
    })
    assert.equal(badFrames.ok, false)
    assert.equal(badFrames.code, 'invalid_request')

    // 4. 算力来源门控：kaggle 不在 wan22 providers 中
    const badProvider = queue.submit({
      provider: 'kaggle',
      presetId: 'wan22-i2v-a14b',
      prompt: 'test',
    })
    assert.equal(badProvider.ok, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await check('dispatcher 校验 /health.capabilities.video 缺失时返回 video_worker_unsupported', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aigc-video-disp-'))
  try {
    const queue = new JobQueue({
      ctx: { workspaceDir: dir, outputsDir: join(dir, 'outputs') },
      session: makeMockSession({
        provider: 'vast',
        capabilities: { tools: ['generate', 'upscale'], result_modes: ['binary'] },
      }),
      defaultPreset: 'sdxl-lightning',
      options: { provider: 'vast' },
    })
    const fakeJob = {
      id: 'j_vid_1',
      tool: 'video',
      mediaType: 'video',
      presetId: 'wan22-i2v-a14b',
      attempt: 1,
      params: { prompt: 'hello', width: 832, height: 480, count: 1, seed: 42, videoMode: 'balanced', videoFps: 16, videoNumFrames: 81 },
    }
    await assert.rejects(
      () => generate(queue, fakeJob),
      (err) => err && err.code === 'video_worker_unsupported',
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await check('normalizeVideoResults 规范化单段 MP4 结果并拦截空载荷', () => {
  const out = normalizeVideoResults([{ tempPath: '/tmp/0.mp4', width: 832, height: 480 }])
  assert.equal(out.length, 1)
  assert.equal(out[0].mediaType, 'video')
  assert.equal(out[0].ext, 'mp4')
  assert.equal(out[0].name, '01')

  assert.throws(() => normalizeVideoResults([]), (err) => err.code === 'empty_result')
  assert.throws(() => normalizeVideoResults([{ width: 832 }]), (err) => err.code === 'empty_result')
})

await check('WP5 前端纯逻辑：Wan 2.2 切档、双专家 LoRA 透传与脏状态检测', async () => {
  const { loraFamilyOf, supportsStyleLora } = await import('../shared/game-styles.js')
  const { PUBLIC_PRESETS } = await import('../shared/models.ui.generated.js')
  const { formSectionChangesOf, formSnapshotOf, styleLoraChangedOf } = await import('../web/logic/form.js')
  const { buildGenerateBody } = await import('../web/logic/generate.js')
  const { presetSelectPatch, videoRatioDimensions } = await import('../web/logic/preset.js')

  const wan = PUBLIC_PRESETS.find((item) => item.id === 'wan22-i2v-a14b')
  assert.ok(wan, 'PUBLIC_PRESETS 应包含 wan22-i2v-a14b')
  assert.equal(supportsStyleLora(wan, 'vast'), true)
  assert.equal(supportsStyleLora(wan, 'cloud-api'), false)
  assert.equal(loraFamilyOf(wan), 'wan')
  assert.deepEqual(videoRatioDimensions('16:9', '720p'), { width: 1280, height: 720 })

  const patch = presetSelectPatch(wan, { prompt: 'dance', width: 1024, height: 1024 }, PUBLIC_PRESETS)
  assert.equal(patch.mediaType, 'video')
  assert.equal(patch.videoMode, 'balanced')
  assert.equal(patch.resolution, '480p')

  const baseForm = {
    prompt: 'A girl dancing',
    presetId: 'wan22-i2v-a14b',
    mediaType: 'video',
    ratio: '16:9',
    duration: 5,
    resolution: '480p',
    videoMode: 'balanced',
    videoLoras: { highNoise: [], lowNoise: [] },
    width: 854,
    height: 480,
  }
  const baseline = formSnapshotOf(baseForm)
  const changedForm = {
    ...baseForm,
    videoMode: 'quality',
    videoLoras: {
      highNoise: [{ name: 'wan-act', family: 'Wan', path: 'loras/act.safetensors', scale: 0.9 }],
      lowNoise: [],
    },
  }
  assert.equal(formSectionChangesOf(changedForm, baseline).advanced, true)
  assert.equal(styleLoraChangedOf(changedForm, baseline), true)

  const body = buildGenerateBody(changedForm)
  assert.equal(body.videoMode, 'quality')
  assert.equal(body.loras.highNoise.length, 1)
  assert.equal(body.loras.lowNoise.length, 0)
})

summary()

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

await check('ltx-2.5 自动命中 Vast video-ltx25 画像（24G VRAM / 30G RAM / 16.8GB 下载）', () => {
  const profile = resolveWorkloadProfile({ presetId: 'ltx-2.5' })
  assert.equal(profile.id, 'video-ltx25')
  assert.ok(profile.minVramGb >= 16)
  assert.ok(profile.minRamGb >= 30)
  assert.ok(profile.modelDownloadGb >= 16)
})

await check('wan22-rapid-aio-nsfw 自动命中 Vast video-wan22-rapid 轻量画像（16G VRAM / 32G RAM）', () => {
  const profile = resolveWorkloadProfile({ presetId: 'wan22-rapid-aio-nsfw' })
  assert.equal(profile.id, 'video-wan22-rapid')
  assert.equal(profile.minVramGb, 16)
  assert.equal(profile.minRamGb, 32)
  assert.ok(profile.modelDownloadGb <= 15)
})

await check('minimax-h3-turbo 与 10eros-nsfw 命中 video-minimax-h3 画像并放行 RTX 5090（sm_120）', () => {
  for (const id of ['minimax-h3-turbo', 'minimax-h3-10eros-nsfw']) {
    const profile = resolveWorkloadProfile({ presetId: id })
    assert.equal(profile.id, 'video-minimax-h3')
    assert.equal(profile.maxComputeCap, 1200)
  }
})

await check('ltx-2.5 quantTier 覆盖选机画像：Q8_0 要 32G、NVFP4 锁 sm_120 并换 Blackwell 卡池', async () => {
  const { buildVastBundleQuery, checkHardGates, normalizeSelectorOptions, VAST_BLACKWELL_GPU_CANDIDATES } =
    await import('../server/providers/vast-host-selector.js')

  // 基础画像（Q4）24G / 30G RAM / 70G 磁盘
  const q4 = resolveWorkloadProfile({ presetId: 'ltx-2.5' })
  assert.equal(q4.minVramGb, 24)
  assert.equal(q4.quantTier, undefined)

  // Q8_0：显存与磁盘同步抬高
  const q8 = resolveWorkloadProfile({ presetId: 'ltx-2.5', quantTier: 'q8_0' })
  assert.equal(q8.id, 'video-ltx25')
  assert.equal(q8.quantTier, 'q8_0')
  assert.equal(q8.minVramGb, 32)
  assert.equal(q8.minRamGb, 48)
  assert.equal(q8.diskGb, 95)
  assert.equal(q8.modelDownloadGb, 34.0)

  // NVFP4：算力下限抬到 sm_120，显存/下载反而下降
  const nv = resolveWorkloadProfile({ presetId: 'ltx-2.5', quantTier: 'nvfp4' })
  assert.equal(nv.minComputeCap, 1200)
  assert.equal(nv.minVramGb, 24)
  assert.equal(nv.diskGb, 75)
  assert.ok(nv.modelDownloadGb < q8.modelDownloadGb)

  // 查询体与硬门禁必须真的消费 minComputeCap，否则画像只是装饰
  const query = buildVastBundleQuery({ workload: nv })
  assert.equal(query.compute_cap.gte, 1200)
  assert.equal(query.allocated_storage, 75)
  assert.equal(buildVastBundleQuery({ workload: q4 }).compute_cap.gte, 800)

  const opts = normalizeSelectorOptions({ maxHourlyBudget: 0.6 })
  /** 与 test/vast-host-selector.mjs 同口径的最小可过门禁 offer。 */
  const makeOffer = (overrides = {}) => ({
    id: 1001,
    host_id: 501,
    machine_id: 901,
    gpu_name: 'RTX 3090',
    gpu_ram: 24576,
    cpu_ram: 65536,
    disk_space: 200,
    disk_bw: 2500,
    cuda_max_good: 12.8,
    compute_cap: 860,
    dph_total: 0.28,
    inet_down: 1000,
    inet_down_cost: 0.0013,
    storage_cost: 0.2,
    reliability: 0.992,
    duration: 86400,
    direct_port_count: 10,
    dlperf: 55,
    geolocation: 'United Kingdom, GB',
    rentable: true,
    verification: 'verified',
    ...overrides,
  })
  const offer4090 = makeOffer({ gpu_name: 'RTX 4090', compute_cap: 890, gpu_ram: 24 * 1024, dph_total: 0.4 })
  const offer5090 = makeOffer({ gpu_name: 'RTX 5090', compute_cap: 1200, gpu_ram: 32 * 1024, dph_total: 0.6 })
  assert.equal(checkHardGates(offer5090, nv, opts), null)
  assert.equal(checkHardGates(offer4090, nv, opts), 'arch_unsupported')
  // 同一张 4090 在 Q4 档下是通过的
  assert.equal(checkHardGates(offer4090, q4, opts), null)

  // 显式档位未被识别的卡（compute_cap 缺省上界放宽）
  assert.ok(VAST_BLACKWELL_GPU_CANDIDATES.some((name) => name.includes('5090')))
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

    // 2b. 自定义同架构底模覆盖（Wan 放行并联动 nsfw，跨架构硬拦截）
    const okCkpt = queue.submit({
      presetId: 'wan22-i2v-a14b',
      prompt: 'custom checkpoint test',
      checkpoints: {
        highNoise: { name: 'wan22-nsfw-merge', family: 'Wan', path: 'models/wan22_high.gguf', nsfw: true },
        lowNoise: { name: 'wan22-low-fp8', family: 'wan', url: 'https://huggingface.co/org/repo/resolve/main/low.safetensors' },
      },
    })
    assert.equal(okCkpt.ok, true, okCkpt.message)
    assert.equal(okCkpt.job.params.checkpoints.highNoise.path, 'models/wan22_high.gguf')
    assert.equal(okCkpt.job.params.checkpoints.lowNoise.url, 'https://huggingface.co/org/repo/resolve/main/low.safetensors')
    assert.equal(okCkpt.job.params.nsfw, true)

    const badCkptFamily = queue.submit({
      presetId: 'wan22-i2v-a14b',
      prompt: 'bad checkpoint family',
      checkpoints: {
        highNoise: { name: 'ltx-merge', family: 'LTX', path: 'models/ltx.gguf' },
      },
    })
    assert.equal(badCkptFamily.ok, false)
    assert.equal(badCkptFamily.code, 'invalid_request')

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
  assert.equal(wan.video?.supportsLastFrame, true)
  assert.equal(wan.video?.maxReferences, 2)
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
    videoCheckpoints: {
      highNoise: 'models/wan22_nsfw_high.gguf',
      lowNoise: 'https://huggingface.co/org/repo/resolve/main/wan22_low.safetensors',
    },
  }
  assert.equal(formSectionChangesOf(changedForm, baseline).advanced, true)
  assert.equal(styleLoraChangedOf(changedForm, baseline), true)

  const body = buildGenerateBody({
    ...changedForm,
    videoAudio: {
      enabled: true,
      prompt: 'soft breathing, fabric rustling',
      checkpoint: 'https://huggingface.co/org/mmaudio-uncensored/resolve/main/v2a.safetensors',
    },
  })
  assert.equal(body.videoMode, 'quality')
  assert.equal(body.loras.highNoise.length, 1)
  assert.equal(body.loras.lowNoise.length, 0)
  assert.deepEqual(body.checkpoints, {
    highNoise: { path: 'models/wan22_nsfw_high.gguf' },
    lowNoise: { url: 'https://huggingface.co/org/repo/resolve/main/wan22_low.safetensors' },
  })
  assert.deepEqual(body.videoAudio, {
    enabled: true,
    backend: 'mmaudio',
    preset: 'custom',
    variant: 'large_44k_v2',
    prompt: 'soft breathing, fabric rustling',
    checkpoint: {
      url: 'https://huggingface.co/org/mmaudio-uncensored/resolve/main/v2a.safetensors',
    },
  })

  const nsfwAudio = buildGenerateBody({
    ...baseForm,
    videoAudio: { enabled: true, preset: 'nsfw_mm', prompt: 'breathing' },
  })
  assert.equal(nsfwAudio.videoAudio.variant, 'large_44k')
  assert.equal(nsfwAudio.videoAudio.negativePrompt, 'singing, music, talking')
  assert.equal(nsfwAudio.videoAudio.checkpoint.repo, 'GiorgioV/NSFW_MM')
  assert.equal(
    nsfwAudio.videoAudio.checkpoint.sha256,
    'f30ab5d3aa0add25fa6c5894a00fa72bad28673125a1618e1c082b70ed7b573a',
  )

  const audioSeed = buildGenerateBody({
    ...baseForm,
    videoAudio: { enabled: true, preset: 'generic', seed: '1234' },
  })
  assert.equal(audioSeed.videoAudio.seed, 1234)
  const badSeed = buildGenerateBody({
    ...baseForm,
    videoAudio: { enabled: true, preset: 'generic', seed: '12x4' },
  })
  assert.equal(Object.hasOwn(badSeed.videoAudio, 'seed'), false)

  const ltx = PUBLIC_PRESETS.find((item) => item.id === 'ltx-2.5')
  assert.ok(ltx, 'PUBLIC_PRESETS 应包含 ltx-2.5')
  assert.equal(ltx.video?.backend, 'ltx25')
  // LTX2Pipeline 没有 last_image 参数：尾帧条件需要 LTX2ConditionPipeline，当前未接入。
  assert.equal(ltx.video?.supportsLastFrame, false)
  assert.equal(ltx.video?.maxReferences, 1)
  assert.equal(supportsStyleLora(ltx, 'vast'), true)
  assert.equal(loraFamilyOf(ltx), 'ltx')

  const ltxNsfw = PUBLIC_PRESETS.find((item) => item.id === 'ltx-2.5-nsfw')
  assert.ok(ltxNsfw, 'PUBLIC_PRESETS 应包含 ltx-2.5-nsfw')
  assert.equal(ltxNsfw.video?.backend, 'ltx25')
  assert.deepEqual(ltxNsfw.video?.nsfwRoutes, ['fp8_scaled_turbo'])
  assert.equal(ltxNsfw.video?.defaultNsfwRoute, 'fp8_scaled_turbo')
  assert.deepEqual(ltxNsfw.video?.modes, ['fast', 'balanced'])
  assert.equal(loraFamilyOf(ltxNsfw), 'ltx')

  const rapid = PUBLIC_PRESETS.find((item) => item.id === 'wan22-rapid-aio-nsfw')
  assert.ok(rapid, 'PUBLIC_PRESETS 应包含 wan22-rapid-aio-nsfw')
  assert.equal(rapid.video?.backend, 'wan22')
  assert.equal(rapid.video?.supportsLastFrame, true)
  assert.equal(rapid.video?.supportsDualExpertLora, false)
  assert.equal(supportsStyleLora(rapid, 'vast'), true)
  assert.equal(loraFamilyOf(rapid), 'wan')

  const h3Eros = PUBLIC_PRESETS.find((item) => item.id === 'minimax-h3-10eros-nsfw')
  assert.ok(h3Eros, 'PUBLIC_PRESETS 应包含 minimax-h3-10eros-nsfw')
  assert.equal(h3Eros.video?.backend, 'minimax_h3')
  assert.equal(h3Eros.video?.supportsLastFrame, true)
  assert.equal(supportsStyleLora(h3Eros, 'vast'), true)
  assert.equal(loraFamilyOf(h3Eros), 'h3')
})

await check('validateVideoSubmission 归一化 LTX-2.5 NSFW 路线并把 nsfw 联动置位', async () => {
  const { validateVideoSubmission } = await import('../server/jobs/submit.js')
  const { PRESETS } = await import('../shared/models.generated.js')
  const preset = PRESETS.find((item) => item.id === 'ltx-2.5-nsfw')
  assert.ok(preset, 'PRESETS 应包含 ltx-2.5-nsfw')
  const fakeQueue = { options: {} }

  const base = {
    queue: fakeQueue,
    preset,
    tool: 'video',
    prompt: 'two lovers in a rain-soaked doorway',
    saveTo: 'workspace',
    seed: 7,
    isCloud: false,
  }

  // 未指定路线时落到卡片的 defaultNsfwRoute，且 nsfw 标记自动置位；LTX-2.5 分辨率必须按 sizeStep=32 对齐
  const defaulted = validateVideoSubmission({ ...base, request: { prompt: base.prompt } })
  assert.equal(defaulted.ok, true, defaulted.message)
  assert.equal(defaulted.params.nsfwRoute, 'fp8_scaled_turbo')
  assert.equal(defaulted.params.nsfw, true)
  assert.equal(defaulted.params.width % 32, 0, `LTX width 应为 32 倍数，实际 ${defaulted.params.width}`)
  assert.equal(defaulted.params.height % 32, 0, `LTX height 应为 32 倍数，实际 ${defaulted.params.height}`)

  const sd169 = validateVideoSubmission({
    ...base,
    request: { prompt: base.prompt, resolution: '480p', ratio: '16:9' },
  })
  assert.equal(sd169.ok, true, sd169.message)
  assert.deepEqual([sd169.params.width, sd169.params.height], [864, 480])

  const hd = validateVideoSubmission({
    ...base,
    request: { prompt: base.prompt, resolution: '720p', ratio: '16:9' },
  })
  assert.equal(hd.ok, true, hd.message)
  assert.equal(hd.params.width % 32, 0)
  assert.equal(hd.params.height % 32, 0)

  // 显式切到极速档
  const turbo = validateVideoSubmission({
    ...base,
    request: { prompt: base.prompt, nsfwRoute: 'fp8_scaled_turbo' },
  })
  assert.equal(turbo.ok, true, turbo.message)
  assert.equal(turbo.params.nsfwRoute, 'fp8_scaled_turbo')

  // 未知路线拒绝，不静默忽略
  const bogus = validateVideoSubmission({
    ...base,
    request: { prompt: base.prompt, nsfwRoute: 'turbo_magic' },
  })
  assert.equal(bogus.ok, false)
  assert.equal(bogus.code, 'invalid_request')

  // 未声明 nsfwRoutes 的卡片收到该字段直接拒绝
  const plainPreset = PRESETS.find((item) => item.id === 'wan22-i2v-a14b')
  const onPlain = validateVideoSubmission({
    ...base,
    preset: plainPreset,
    request: { prompt: base.prompt, nsfwRoute: 'fp8_scaled_turbo' },
  })
  assert.equal(onPlain.ok, false)
  assert.equal(onPlain.code, 'invalid_request')
})

await check('validateVideoSubmission 归一化 videoAudio 与无审查自定义 V2A checkpoint 的 nsfw 联动', async () => {
  const { validateVideoSubmission } = await import('../server/jobs/submit.js')
  const { PRESETS } = await import('../shared/models.generated.js')
  const preset = PRESETS.find((item) => item.id === 'wan22-rapid-aio-nsfw')
  assert.ok(preset)
  const fakeQueue = { options: {} }
  const okRes = validateVideoSubmission({
    queue: fakeQueue,
    preset,
    request: {
      prompt: 'soft studio lighting, subtle movement',
      videoMode: 'fast',
      videoAudio: {
        enabled: true,
        backend: 'mmaudio',
        variant: 'large_44k_v2',
        prompt: 'soft breathing and room ambience',
        checkpoint: {
          name: 'mmaudio-uncensored-v1',
          url: 'https://huggingface.co/org/repo/resolve/main/mmaudio_uncensored.safetensors',
          nsfw: true,
        },
      },
    },
    tool: 'video',
    prompt: 'soft studio lighting, subtle movement',
    saveTo: 'workspace',
    seed: 42,
    isCloud: false,
  })
  assert.equal(okRes.ok, true)
  assert.equal(okRes.params.videoAudio?.enabled, true)
  assert.equal(okRes.params.videoAudio?.backend, 'mmaudio')
  assert.equal(okRes.params.videoAudio?.preset, 'custom')
  assert.equal(okRes.params.videoAudio?.variant, 'large_44k_v2')
  assert.equal(okRes.params.videoAudio?.checkpoint?.name, 'mmaudio-uncensored-v1')
  assert.equal(okRes.params.nsfw, true)

  const nsfwPresetRes = validateVideoSubmission({
    queue: fakeQueue,
    preset,
    request: {
      prompt: 'close-up portrait',
      videoAudio: { enabled: true, preset: 'nsfw_mm', prompt: 'soft breathing' },
    },
    tool: 'video',
    prompt: 'close-up portrait',
    saveTo: 'workspace',
    seed: 7,
    isCloud: false,
  })
  assert.equal(nsfwPresetRes.ok, true, nsfwPresetRes.message)
  assert.equal(nsfwPresetRes.params.videoAudio?.preset, 'nsfw_mm')
  assert.equal(nsfwPresetRes.params.videoAudio?.variant, 'large_44k')
  assert.equal(nsfwPresetRes.params.videoAudio?.negativePrompt, 'singing, music, talking')
  assert.equal(nsfwPresetRes.params.videoAudio?.checkpoint?.repo, 'GiorgioV/NSFW_MM')
  assert.equal(
    nsfwPresetRes.params.videoAudio?.checkpoint?.sha256,
    'f30ab5d3aa0add25fa6c5894a00fa72bad28673125a1618e1c082b70ed7b573a',
  )
  assert.equal(nsfwPresetRes.params.nsfw, true)

  const bogusPresetRes = validateVideoSubmission({
    queue: fakeQueue,
    preset,
    request: { prompt: 'test', videoAudio: { enabled: true, preset: 'nope' } },
    tool: 'video',
    prompt: 'test',
    saveTo: 'workspace',
    seed: 1,
    isCloud: false,
  })
  assert.equal(bogusPresetRes.ok, false)
  assert.equal(bogusPresetRes.code, 'invalid_request')

  const badRes = validateVideoSubmission({
    queue: fakeQueue,
    preset,
    request: {
      prompt: 'test',
      videoAudio: { enabled: true, backend: 'unknown-v2a' },
    },
    tool: 'video',
    prompt: 'test',
    saveTo: 'workspace',
    seed: 1,
    isCloud: false,
  })
  assert.equal(badRes.ok, false)
  assert.equal(badRes.code, 'invalid_request')
})

await check('全量开源视频卡片端到端接缝校验：分辨率步进 / 帧数对齐 / 视频镜像 / 30 分钟超时预算', async () => {
  const { validateVideoSubmission } = await import('../server/jobs/submit.js')
  const { generationBudgetMs } = await import('../server/jobs/progress.js')
  const { resolveVastWorkerImage } = await import('../server/providers/vast.js')
  const { PRESETS } = await import('../shared/models.generated.js')
  const { TIMEOUTS, VAST } = await import('../shared/contract.js')

  const nativeVideoPresets = PRESETS.filter((item) => item.mediaType === 'video' && item.video?.kind === 'native')
  assert.ok(nativeVideoPresets.length >= 6, `应至少有 6 张开源视频卡片，实际 ${nativeVideoPresets.length}`)

  for (const preset of nativeVideoPresets) {
    const profile = resolveWorkloadProfile({ presetId: preset.id })
    assert.ok(profile.id.startsWith('video-'), `${preset.id} 应命中 video-* 画像`)
    assert.equal(resolveVastWorkerImage({ workload: profile }), VAST.videoWorkerImage, `${preset.id} 应路由至视频镜像`)

    const expectedStep = preset.sizeStep || 16
    const expectedFrameStep = preset.video.backend === 'ltx25' ? 8 : 4
    for (const resolution of preset.video.resolutions || ['480p']) {
      for (const ratio of preset.video.ratios || ['16:9']) {
        const res = validateVideoSubmission({
          queue: { options: {} },
          preset,
          tool: 'video',
          prompt: 'cinematic ocean waves at golden hour',
          saveTo: 'workspace',
          seed: 42,
          isCloud: false,
          request: { prompt: 'cinematic ocean waves at golden hour', resolution, ratio, duration: 5 },
        })
        assert.equal(res.ok, true, `${preset.id} ${resolution} ${ratio} 校验失败: ${res.message}`)
        assert.equal(res.params.width % expectedStep, 0, `${preset.id} ${resolution} ${ratio} width=${res.params.width}`)
        assert.equal(res.params.height % expectedStep, 0, `${preset.id} ${resolution} ${ratio} height=${res.params.height}`)
        assert.equal(
          (res.params.videoNumFrames - 1) % expectedFrameStep,
          0,
          `${preset.id} ${resolution} ${ratio} frames=${res.params.videoNumFrames}`,
        )
      }
    }
  }

  // 云端视频任务在生产默认超时下自动放宽至 30 分钟，防止冷下载 28-43GB 权重时 600s 误超时
  const budget = generationBudgetMs(
    { options: { generateTimeoutMs: TIMEOUTS.remoteJobMs } },
    { tool: 'video', provider: 'vast' },
  )
  assert.ok(budget >= 30 * 60 * 1000, `云端视频预算应 >= 30 分钟，实际 ${budget}ms`)
})

summary()

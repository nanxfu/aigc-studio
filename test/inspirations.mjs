import { EventEmitter } from 'node:events'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createInspirationBookmarks } from '../server/inspiration-bookmarks.js'

import {
  buildCivitaiSizedUrl,
  clearInspirationsCache,
  createInspirationFeed,
  createInspirationResourceCache,
  fetchInspirationFeed,
  matchesInspirationTerms,
  normalizeCivitaiItem,
  suggestInspirationTags,
} from '../server/inspirations.js'
import {
  extractSuggestedTags,
  matchesInspirationFilterTerms,
  matchPresetForInspiration,
  matchRatioIdForDimensions,
  resolvePresetMatchForInspiration,
} from '../web/logic/inspiration.js'
import { customModelToPreset } from '../shared/custom-models.js'
import { createInspirationRoutes } from '../server/routes/inspirations.js'
import { registerRoutes } from '../server/route-kit.js'
import { INSPIRATION_CACHE } from '../shared/inspiration-cache.js'
import { createInspirationCache } from '../web/logic/inspirationCache.js'

const upstreamResponse = (id = 42) => ({
  ok: true, status: 200,
  async json() {
    return {
      items: [{ id, url: 'https://image.civitai.com/a/b/original=true/b.jpeg', meta: { prompt: 'cached city' } }],
      metadata: { nextCursor: 'page-2' },
    }
  },
})

test('buildCivitaiSizedUrl rewrites original=true and existing width segments with optimized=true', () => {
  const raw = 'https://image.civitai.com/abc/def/original=true/def.jpeg'
  assert.equal(
    buildCivitaiSizedUrl(raw, 480),
    'https://image.civitai.com/abc/def/width=480,optimized=true/def.jpeg',
  )
  assert.equal(
    buildCivitaiSizedUrl('https://image.civitai.com/abc/def/width=450/def.jpeg', 1280),
    'https://image.civitai.com/abc/def/width=1280,optimized=true/def.jpeg',
  )
  assert.equal(
    buildCivitaiSizedUrl('https://image.civitai.com/abc/def/width=450,optimized=true/def.jpeg', 720),
    'https://image.civitai.com/abc/def/width=720,optimized=true/def.jpeg',
  )
})

test('normalizeCivitaiItem filters video, nsfw, and promptless entries', () => {
  const base = {
    id: 1001,
    type: 'image',
    nsfw: false,
    nsfwLevel: 'None',
    url: 'https://image.civitai.com/x/y/original=true/y.jpeg',
    width: 832,
    height: 1248,
    baseModel: 'Krea 2',
    username: 'artist',
    stats: { heartCount: 120, likeCount: 30, laughCount: 5 },
    meta: {
      prompt: 'cinematic portrait in rain',
      negativePrompt: 'blurry',
      Model: 'krea2_turbo',
      steps: 8,
      cfgScale: 1.5,
      sampler: 'Euler',
      seed: 42,
    },
  }

  const normalized = normalizeCivitaiItem(base)
  assert.equal(normalized.id, '1001')
  assert.equal(normalized.prompt, 'cinematic portrait in rain')
  assert.equal(normalized.negativePrompt, 'blurry')
  assert.equal(normalized.reactions, 155)
  assert.match(normalized.thumbUrl, /\/width=480,optimized=true\//)
  assert.match(normalized.previewUrl, /\/width=1280,optimized=true\//)

  assert.equal(normalizeCivitaiItem({ ...base, type: 'video' }), null)
  assert.equal(normalizeCivitaiItem({ ...base, nsfw: true }), null)
  assert.equal(normalizeCivitaiItem({ ...base, nsfwLevel: 'Mature' }), null)
  assert.equal(normalizeCivitaiItem({ ...base, meta: null }), null)
  assert.equal(normalizeCivitaiItem({ ...base, meta: { prompt: '   ' } }), null)

  const withResources = normalizeCivitaiItem({
    ...base,
    meta: {
      ...base.meta,
      civitaiResources: [
        { type: 'lora', modelVersionId: 778899, modelName: 'Cyber Ink', weight: 0.75 },
        { type: 'checkpoint', modelVersionId: 112233, modelName: 'BaseModel' },
        { type: 'lora', weight: 0.5 },
      ],
    },
  })
  assert.equal(withResources.resources.length, 2)
  assert.deepEqual(withResources.resources[0], {
    type: 'lora',
    modelVersionId: '778899',
    modelName: 'Cyber Ink',
    versionName: '',
    baseModel: 'Krea 2',
    weight: 0.75,
    triggers: [],
  })
})

test('fetchInspirationFeed queries withMeta=true & nsfw=None and caches results', async () => {
  clearInspirationsCache()
  let calls = 0
  const mockFetch = async (url) => {
    calls += 1
    assert.match(url, /withMeta=true/)
    assert.match(url, /nsfw=None/)
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          items: [
            {
              id: 1,
              type: 'image',
              nsfw: false,
              nsfwLevel: 'None',
              url: 'https://image.civitai.com/a/b/original=true/b.jpeg',
              width: 1024,
              height: 1024,
              baseModel: 'Flux.1 D',
              meta: { prompt: 'sunset over cyberpunk harbor' },
            },
            {
              id: 2,
              type: 'image',
              nsfw: false,
              nsfwLevel: 'None',
              url: 'https://image.civitai.com/a/c/original=true/c.jpeg',
              width: 1024,
              height: 1024,
              meta: null,
            },
          ],
          metadata: { nextCursor: 'next-123' },
        }
      },
    }
  }

  const first = await fetchInspirationFeed({ sort: 'Most Reactions', period: 'Week', limit: 16, fetchImpl: mockFetch })
  assert.equal(first.cached, false)
  assert.equal(first.items.length, 1)
  assert.equal(first.nextCursor, 'next-123')
  assert.equal(calls, 1)

  const second = await fetchInspirationFeed({ sort: 'Most Reactions', period: 'Week', limit: 16, fetchImpl: mockFetch })
  assert.equal(second.cached, true)
  assert.equal(calls, 1)

  const refreshed = await fetchInspirationFeed({ sort: 'Most Reactions', period: 'Week', limit: 16, refresh: true, fetchImpl: mockFetch })
  assert.equal(refreshed.cached, false)
  assert.equal(calls, 2)
})

test('matchPresetForInspiration matches built-in presets and respects provider availability', () => {
  const presets = [
    { id: 'krea-2', family: 'Krea', providers: ['colab', 'local-gpu'] },
    { id: 'flux2-klein-9b', family: 'FLUX', providers: ['colab', 'local-gpu'] },
    { id: 'anima-turbo-v1.1', family: 'Anima', providers: ['colab', 'local-gpu'] },
    { id: 'wai-nsfw-illustrious', family: 'SDXL', providers: ['salad', 'vast', 'private-worker', 'local-gpu'] },
    { id: 'realvisxl-lightning', family: 'SDXL', providers: ['colab'] },
    { id: 'sdxl-lightning', family: 'SDXL', providers: ['colab', 'local-gpu'] },
  ]

  assert.equal(matchPresetForInspiration({ baseModel: 'Krea 2 Turbo' }, presets, 'local-gpu')?.id, 'krea-2')
  assert.equal(matchPresetForInspiration({ baseModel: 'Flux.2 D' }, presets, 'local-gpu')?.id, 'flux2-klein-9b')
  assert.equal(matchPresetForInspiration({ baseModel: 'Anima' }, presets, 'colab')?.id, 'anima-turbo-v1.1')
  // Pony / Illustrious / NoobAI 在 SFW 与 NSFW 下均对齐同架构 SDXL 二次元底座，不再误归类为 Anima 同架构
  assert.equal(matchPresetForInspiration({ baseModel: 'Illustrious', rating: 'sfw' }, presets, 'local-gpu')?.id, 'wai-nsfw-illustrious')
  assert.equal(matchPresetForInspiration({ baseModel: 'Pony', rating: 'sfw' }, presets, 'local-gpu')?.id, 'wai-nsfw-illustrious')
  assert.equal(matchPresetForInspiration({ baseModel: 'NoobAI', rating: 'nsfw' }, presets, 'vast')?.id, 'wai-nsfw-illustrious')
  assert.equal(matchPresetForInspiration({ baseModel: 'SDXL 1.0', modelName: 'RealVisXL Photo' }, presets, 'colab')?.id, 'realvisxl-lightning')
  assert.equal(matchPresetForInspiration({ baseModel: 'SDXL 1.0', modelName: 'RealVisXL Photo' }, presets, 'local-gpu')?.id, 'sdxl-lightning')
  assert.equal(matchPresetForInspiration({ baseModel: 'UnknownModelX' }, presets, 'local-gpu'), null)
})

test('resolvePresetMatchForInspiration ranks exact_custom > subtype_custom > arch_builtin > style_fallback', () => {
  const builtinPresets = [
    { id: 'flux2-klein-9b', family: 'FLUX', providers: ['kaggle', 'colab', 'local-gpu'] },
    { id: 'anima-turbo-v1.1', family: 'Anima', providers: ['kaggle', 'colab'] },
    { id: 'wai-nsfw-illustrious', family: 'SDXL', providers: ['salad', 'vast', 'local-gpu'] },
    { id: 'sdxl-lightning', family: 'SDXL', providers: ['kaggle', 'colab', 'local-gpu'] },
  ]
  const customPony = customModelToPreset({
    id: 'my-pony-v6',
    name: 'Pony Diffusion V6 XL',
    archetype: 'sdxl',
    subtype: 'Pony',
    sourceType: 'civitai',
    storageMode: 'managed',
    downloadUrl: 'https://civitai.com/api/download/models/290640',
    sourceUrl: 'https://civitai.com/models/257749?modelVersionId=290640',
    baseModel: 'Pony',
  })
  const customIllustrious = customModelToPreset({
    id: 'my-illustrious',
    name: 'My Illustrious Custom',
    archetype: 'sdxl',
    subtype: 'Illustrious',
    sourceType: 'local',
    localPath: '/models/my-illustrious.safetensors',
    baseModel: 'Illustrious',
  })
  const allPresets = [...builtinPresets, customPony, customIllustrious]

  // 1. exact_custom: 命中 checkpointResources 的 modelVersionId（即使当前在 kaggle 也保留识别并提示所需算力）
  const exactHit = resolvePresetMatchForInspiration(
    {
      baseModel: 'Pony',
      modelName: 'Pony Diffusion V6 XL',
      rating: 'sfw',
      resources: [{ type: 'checkpoint', modelVersionId: '290640', modelName: 'Pony Diffusion V6 XL' }],
    },
    allPresets,
    'kaggle',
    { configuredProviders: ['kaggle', 'vast'] },
  )
  assert.equal(exactHit.preset?.id, 'custom:my-pony-v6')
  assert.equal(exactHit.matchTier, 'exact_custom')
  assert.equal(exactHit.crossArchitecture, false)
  assert.equal(exactHit.isCustom, true)
  assert.equal(exactHit.availableOnCurrentProvider, false)
  assert.equal(exactHit.recommendedProvider, 'vast')

  // 2. subtype_custom: 无 versionId 命中但同子类型自定义底模可用时优先命中
  const subtypeHit = resolvePresetMatchForInspiration(
    { baseModel: 'Pony', modelName: 'Some Other Pony Model', rating: 'sfw' },
    allPresets,
    'local-gpu',
  )
  assert.equal(subtypeHit.preset?.id, 'custom:my-pony-v6')
  assert.equal(subtypeHit.matchTier, 'subtype_custom')
  assert.equal(subtypeHit.crossArchitecture, false)
  assert.equal(subtypeHit.availableOnCurrentProvider, true)

  // 3. arch_builtin: 无匹配自定义模型时走同架构内置模型
  const builtinPony = resolvePresetMatchForInspiration(
    { baseModel: 'Pony', rating: 'sfw' },
    builtinPresets,
    'local-gpu',
  )
  assert.equal(builtinPony.preset?.id, 'wai-nsfw-illustrious')
  assert.equal(builtinPony.matchTier, 'arch_builtin')
  assert.equal(builtinPony.crossArchitecture, false)

  const builtinAnima = resolvePresetMatchForInspiration(
    { baseModel: 'Anima', rating: 'sfw' },
    builtinPresets,
    'kaggle',
  )
  assert.equal(builtinAnima.preset?.id, 'anima-turbo-v1.1')
  assert.equal(builtinAnima.matchTier, 'arch_builtin')
  assert.equal(builtinAnima.crossArchitecture, false)

  // 4. style_fallback: 仅当当前算力没有可用 SDXL 二次元底座时，Pony 才跨架构退回 Anima 并标 crossArchitecture: true
  const fallbackAnima = resolvePresetMatchForInspiration(
    { baseModel: 'Pony', rating: 'sfw' },
    builtinPresets,
    'kaggle',
  )
  assert.equal(fallbackAnima.preset?.id, 'anima-turbo-v1.1')
  assert.equal(fallbackAnima.matchTier, 'style_fallback')
  assert.equal(fallbackAnima.crossArchitecture, true)

  // Flux.1 D 跨架构近似到 FLUX.2，诚实标记 style_fallback + crossArchitecture: true
  const flux1Fallback = resolvePresetMatchForInspiration(
    { baseModel: 'Flux.1 D' },
    builtinPresets,
    'kaggle',
  )
  assert.equal(flux1Fallback.preset?.id, 'flux2-klein-9b')
  assert.equal(flux1Fallback.matchTier, 'style_fallback')
  assert.equal(flux1Fallback.crossArchitecture, true)
})

test('matchRatioIdForDimensions maps image aspect ratios to closest studio ratio', () => {
  assert.equal(matchRatioIdForDimensions(1024, 1024), '1:1')
  assert.equal(matchRatioIdForDimensions(1920, 1080), '16:9')
  assert.equal(matchRatioIdForDimensions(720, 1280), '9:16')
  assert.equal(matchRatioIdForDimensions(832, 1248), '2:3')
  assert.equal(matchRatioIdForDimensions(1200, 900), '4:3')
  assert.equal(matchRatioIdForDimensions(1248, 832), '3:2')
  assert.equal(matchRatioIdForDimensions(1536, 656), '21:9')
})

test('disk cache survives a new host and returns stale data before contacting the source', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aigc-inspirations-'))
  const cacheFile = join(dir, 'cache', 'inspirations.json')
  let clock = 1_800_000_000_000
  let calls = 0
  const fetchImpl = async () => { calls += 1; return upstreamResponse() }
  const firstHost = createInspirationFeed({ cacheFile, now: () => clock })
  const first = await firstHost.fetch({ fetchImpl })
  assert.equal(calls, 1)
  assert.equal(first.stale, false)
  assert.equal(JSON.parse(await readFile(cacheFile, 'utf8')).entries.length, 1)

  clock += INSPIRATION_CACHE.freshMs + 1
  const restarted = createInspirationFeed({ cacheFile, now: () => clock })
  const cached = await restarted.fetch({ fetchImpl })
  assert.equal(calls, 1, 'Restart should return disk content without waiting on the upstream')
  assert.equal(cached.cached, true)
  assert.equal(cached.stale, true)
  assert.equal(cached.cachedAt, first.cachedAt)
  assert.equal(cached.nextCursor, 'page-2')

  await assert.rejects(restarted.fetch({ refresh: true, fetchImpl: async () => { throw Error('offline') } }), /offline/)
  assert.equal((await restarted.fetch({ fetchImpl })).cachedAt, first.cachedAt, 'Failed refresh must preserve old data and timestamp')
  const updated = await restarted.fetch({ refresh: true, fetchImpl })
  assert.equal(calls, 2)
  assert.equal(updated.cachedAt, clock)
  assert.equal(updated.stale, false)
  clock += INSPIRATION_CACHE.retainMs + 1
  await restarted.fetch({ fetchImpl })
  assert.equal(calls, 3, 'Expired data must be fetched again')
})

test('cache separates pagination and filters, merges concurrent requests, and retries failures', async () => {
  const feed = createInspirationFeed()
  let calls = 0
  let release
  const gate = new Promise(resolve => { release = resolve })
  const fetchImpl = async () => { calls += 1; await gate; return upstreamResponse() }
  const tasks = Array.from({ length: 4 }, () => feed.fetch({ fetchImpl }))
  release()
  await Promise.all(tasks)
  assert.equal(calls, 1)
  await feed.fetch({ cursor: 'page-2', fetchImpl })
  await feed.fetch({ sort: 'Newest', fetchImpl })
  await feed.fetch({ period: 'Day', fetchImpl })
  assert.equal(calls, 4)
  await assert.rejects(feed.fetch({ refresh: true, fetchImpl: async () => ({ ok: false, status: 503 }) }), /503/)
  await feed.fetch({ refresh: true, fetchImpl })
  assert.equal(calls, 5)
})

test('corrupt and unwritable disk cache degrades to working network data', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aigc-inspirations-invalid-'))
  const cacheFile = join(dir, 'broken.json')
  await writeFile(cacheFile, '{broken')
  const repaired = await createInspirationFeed({ cacheFile }).fetch({ fetchImpl: async () => upstreamResponse() })
  assert.equal(repaired.items[0].id, '42')
  const blockedFile = join(dir, 'directory.json')
  await mkdir(blockedFile)
  const unwritable = await createInspirationFeed({ cacheFile: blockedFile }).fetch({ fetchImpl: async () => upstreamResponse() })
  assert.equal(unwritable.items[0].id, '42')
})

test('HTTP route exposes stale snapshot then forces an explicit refresh', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aigc-inspirations-route-'))
  const cacheFile = join(dir, 'inspirations.json')
  const seed = createInspirationFeed({ cacheFile, now: () => Date.now() - INSPIRATION_CACHE.freshMs - 1_000 })
  await seed.fetch({ fetchImpl: async () => upstreamResponse() })
  let calls = 0
  const [route] = createInspirationRoutes({ cacheFile, fetchImpl: async () => { calls += 1; return upstreamResponse(43) } })
  async function request(url) {
    let status
    let body
    await route.handler({ url }, { writeHead(code) { status = code }, end(value) { body = JSON.parse(value.toString()) } })
    assert.equal(status, 200)
    return body
  }
  const cached = await request('/api/inspirations')
  assert.equal(cached.stale, true)
  assert.equal(cached.items[0].id, '42')
  assert.equal(calls, 0)
  const updated = await request('/api/inspirations?refresh=1')
  assert.equal(updated.stale, false)
  assert.equal(updated.items[0].id, '43')
  assert.equal(calls, 1)
})

test('normalizeCivitaiItem supports video mode and requires poster thumbnail', () => {
  const videoRaw = {
    id: 2001,
    type: 'video',
    nsfw: false,
    nsfwLevel: 'None',
    url: 'https://image.civitai.com/x/v/original=true/v.mp4',
    thumbnail: {
      url: 'https://image.civitai.com/x/v/anim=false,transcode=true,optimized=true/v.jpeg',
      width: 1280,
      height: 720,
    },
    width: 1280,
    height: 720,
    baseModel: 'MiniMax H3',
    username: 'director',
    stats: { heartCount: 40, likeCount: 10, laughCount: 0 },
    meta: { prompt: 'slow drone shot over foggy valley at sunrise' },
  }

  const normalized = normalizeCivitaiItem(videoRaw, { mediaType: 'video' })
  assert.equal(normalized.id, '2001')
  assert.equal(normalized.mediaType, 'video')
  assert.equal(normalized.videoUrl, videoRaw.url)
  assert.equal(normalized.posterUrl, videoRaw.thumbnail.url)
  assert.equal(normalized.thumbUrl, videoRaw.thumbnail.url)
  assert.equal(normalized.reactions, 50)

  assert.equal(normalizeCivitaiItem({ ...videoRaw, type: 'image' }, { mediaType: 'video' }), null)
  assert.equal(normalizeCivitaiItem({ ...videoRaw, thumbnail: null }, { mediaType: 'video' }), null)
  assert.equal(normalizeCivitaiItem({ ...videoRaw, nsfwLevel: 'Mature' }, { mediaType: 'video' }), null)
  assert.equal(normalizeCivitaiItem({ ...videoRaw, meta: null }, { mediaType: 'video' }), null)
})

test('video feed passes type=video and isolates cache from image feed', async () => {
  const feed = createInspirationFeed()
  const urls = []
  const fetchImpl = async (url) => {
    urls.push(url)
    const isVideo = url.includes('type=video')
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          items: [
            isVideo
              ? {
                  id: 901,
                  type: 'video',
                  nsfw: false,
                  nsfwLevel: 'None',
                  url: 'https://image.civitai.com/a/v/original=true/v.mp4',
                  thumbnail: { url: 'https://image.civitai.com/a/v/anim=false/v.jpeg' },
                  width: 1280,
                  height: 720,
                  meta: { prompt: 'camera orbits a glowing lantern' },
                }
              : {
                  id: 900,
                  type: 'image',
                  nsfw: false,
                  nsfwLevel: 'None',
                  url: 'https://image.civitai.com/a/i/original=true/i.jpeg',
                  width: 1024,
                  height: 1024,
                  meta: { prompt: 'quiet mountain lake' },
                },
          ],
          metadata: { nextCursor: isVideo ? 'vid-next' : 'img-next' },
        }
      },
    }
  }

  const img = await feed.fetch({ mediaType: 'image', fetchImpl })
  const vid = await feed.fetch({ mediaType: 'video', fetchImpl })
  assert.equal(img.mediaType, 'image')
  assert.equal(img.items[0].id, '900')
  assert.equal(vid.mediaType, 'video')
  assert.equal(vid.items[0].id, '901')
  assert.equal(urls.length, 2)
  assert.match(urls[0], /type=image/)
  assert.match(urls[1], /type=video/)

  const [route] = createInspirationRoutes({ fetchImpl })
  let status
  let body
  await route.handler(
    { url: '/api/inspirations?type=video' },
    { writeHead(code) { status = code }, end(value) { body = JSON.parse(value.toString()) } },
  )
  assert.equal(status, 200)
  assert.equal(body.mediaType, 'video')
  assert.equal(body.items[0].videoUrl, 'https://image.civitai.com/a/v/original=true/v.mp4')
})

test('video preset & ratio matching stays scoped to video presets and allowed ratios', () => {
  const presets = [
    { id: 'krea-2', family: 'Krea', providers: ['colab'] },
    {
      id: 'MiniMaxAI/MiniMax-H3',
      family: 'MiniMax',
      mediaType: 'video',
      providers: ['cloud-api'],
      cloud: { vendor: 'siliconflow' },
    },
    { id: 'wan22-t2v', family: 'Wan', mediaType: 'video', providers: ['vast'] },
  ]
  assert.equal(
    matchPresetForInspiration({ baseModel: 'MiniMax H3', mediaType: 'video' }, presets, 'cloud-api')
      ?.id,
    'MiniMaxAI/MiniMax-H3',
  )
  assert.equal(
    matchPresetForInspiration({ baseModel: 'Wan 2.2', mediaType: 'video' }, presets, 'vast')?.id,
    'wan22-t2v',
  )
  assert.equal(
    matchPresetForInspiration({ baseModel: 'Krea 2', mediaType: 'video' }, presets, 'colab'),
    null,
  )
  assert.equal(matchRatioIdForDimensions(1280, 800, ['16:9', '9:16', '1:1']), '16:9')
  assert.equal(matchRatioIdForDimensions(576, 736, ['16:9', '9:16', '1:1']), '1:1')
  assert.equal(matchRatioIdForDimensions(576, 736, ['16:9', '9:16', '1:1', '3:4']), '3:4')
})

test('client inspiration cache isolates image and video buckets and selections', () => {
  const store = new Map()
  const storage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)) },
  }
  const cache = createInspirationCache({ storage, now: () => 1_800_000_000_000 })
  cache.select('Newest', 'Week', 'video')
  cache.write('Most Reactions', 'Month', [{ id: 'i1', prompt: 'img', originalUrl: 'https://example.com/i.jpg' }], null, 1_800_000_000_000, 'image')
  cache.write('Newest', 'Week', [{ id: 'v1', mediaType: 'video', prompt: 'vid', originalUrl: 'https://example.com/v.mp4', videoUrl: 'https://example.com/v.mp4', posterUrl: 'https://example.com/v.jpg' }], 'c2', 1_800_000_000_000, 'video')

  assert.deepEqual(cache.selection('image'), { sort: 'Most Reactions', period: 'Month' })
  assert.deepEqual(cache.selection('video'), { sort: 'Newest', period: 'Week' })
  assert.equal(cache.read('Most Reactions', 'Month', 'image')?.items[0].id, 'i1')
  assert.equal(cache.read('Most Reactions', 'Month', 'video'), null)
  assert.equal(cache.read('Newest', 'Week', 'video')?.items[0].id, 'v1')

  const reloaded = createInspirationCache({ storage, now: () => 1_800_000_000_000 })
  assert.deepEqual(reloaded.selection('video'), { sort: 'Newest', period: 'Week' })
  assert.equal(reloaded.read('Newest', 'Week', 'video')?.items[0].id, 'v1')
})

test('nsfw feed queries civitai.red with browsingLevel=28 and isolates cache from sfw', async () => {
  const feed = createInspirationFeed()
  const urls = []
  const fetchImpl = async (url) => {
    urls.push(url)
    const isNsfw = url.includes('civitai.red')
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          items: isNsfw
            ? [
                {
                  id: 3001,
                  type: 'image',
                  nsfw: true,
                  nsfwLevel: 'Mature',
                  url: 'https://image.civitai.com/r/m/original=true/m.jpeg',
                  width: 832,
                  height: 1216,
                  baseModel: 'Illustrious',
                  meta: { prompt: 'dramatic studio portrait' },
                },
                {
                  id: 3002,
                  type: 'image',
                  nsfw: false,
                  nsfwLevel: 'None',
                  url: 'https://image.civitai.com/r/s/original=true/s.jpeg',
                  meta: { prompt: 'pure sfw item should be skipped' },
                },
              ]
            : [
                {
                  id: 3000,
                  type: 'image',
                  nsfw: false,
                  nsfwLevel: 'None',
                  url: 'https://image.civitai.com/g/s/original=true/s.jpeg',
                  meta: { prompt: 'sunlit botanical garden' },
                },
              ],
          metadata: { nextCursor: isNsfw ? 'nsfw-next' : 'sfw-next' },
        }
      },
    }
  }

  const sfw = await feed.fetch({ rating: 'sfw', fetchImpl })
  const nsfw = await feed.fetch({ rating: 'nsfw', fetchImpl })
  assert.equal(sfw.rating, 'sfw')
  assert.equal(sfw.items[0].id, '3000')
  assert.equal(sfw.items[0].postUrl, 'https://civitai.com/images/3000')
  assert.equal(nsfw.rating, 'nsfw')
  assert.equal(nsfw.items.length, 1)
  assert.equal(nsfw.items[0].id, '3001')
  assert.equal(nsfw.items[0].postUrl, 'https://civitai.red/images/3001')
  assert.match(urls[0], /^https:\/\/civitai\.com\/api\/v1\/images\?/)
  assert.match(urls[0], /nsfw=None/)
  assert.match(urls[1], /^https:\/\/civitai\.red\/api\/v1\/images\?/)
  assert.match(urls[1], /browsingLevel=28/)

  const [route] = createInspirationRoutes({ fetchImpl })
  let status
  let body
  await route.handler(
    { url: '/api/inspirations?rating=nsfw' },
    { writeHead(code) { status = code }, end(value) { body = JSON.parse(value.toString()) } },
  )
  assert.equal(status, 200)
  assert.equal(body.rating, 'nsfw')
  assert.equal(body.items[0].id, '3001')
})

test('client inspiration cache isolates sfw and nsfw buckets and preset matching prefers nsfw presets', () => {
  const store = new Map()
  const storage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)) },
  }
  const cache = createInspirationCache({ storage, now: () => 1_800_000_000_000 })
  cache.write('Most Reactions', 'Month', [{ id: 's1', rating: 'sfw', prompt: 'sfw', originalUrl: 'https://example.com/s.jpg' }], null, 1_800_000_000_000, 'image', 'sfw')
  cache.write('Most Reactions', 'Month', [{ id: 'n1', rating: 'nsfw', prompt: 'nsfw', originalUrl: 'https://example.com/n.jpg' }], null, 1_800_000_000_000, 'image', 'nsfw')
  assert.equal(cache.read('Most Reactions', 'Month', 'image', 'sfw')?.items[0].id, 's1')
  assert.equal(cache.read('Most Reactions', 'Month', 'image', 'nsfw')?.items[0].id, 'n1')

  const presets = [
    { id: 'anima-turbo-v1.1', family: 'Anima', providers: ['colab', 'kaggle'] },
    { id: 'wai-nsfw-illustrious', family: 'SDXL', providers: ['salad', 'vast', 'local-gpu'] },
    { id: 'wan22-i2v-a14b', family: 'Wan', mediaType: 'video', providers: ['vast'] },
    { id: 'wan22-rapid-aio-nsfw', family: 'Wan', mediaType: 'video', providers: ['vast'] },
  ]
  assert.equal(matchPresetForInspiration({ baseModel: 'Illustrious', rating: 'nsfw' }, presets, 'local-gpu')?.id, 'wai-nsfw-illustrious')
  assert.equal(matchPresetForInspiration({ baseModel: 'Illustrious', rating: 'sfw' }, presets, 'local-gpu')?.id, 'wai-nsfw-illustrious')
  assert.equal(matchPresetForInspiration({ baseModel: 'Illustrious', rating: 'sfw' }, presets, 'colab')?.id, 'anima-turbo-v1.1')
  assert.equal(matchPresetForInspiration({ baseModel: 'Wan 2.2', mediaType: 'video', rating: 'nsfw' }, presets, 'vast')?.id, 'wan22-rapid-aio-nsfw')
})

test('include and exclude tag/keyword filters work across sfw and nsfw with multi-page refill', async () => {
  const feed = createInspirationFeed()
  let pageCalls = 0
  const fetchImpl = async (url) => {
    if (url.includes('/api/v1/models')) {
      return { ok: true, status: 200, async json() { return { items: [] } } }
    }
    pageCalls += 1
    assert.match(url, /withTags=true/)
    const isSecondPage = url.includes('cursor=p2')
    return {
      ok: true,
      status: 200,
      async json() {
        return isSecondPage
          ? {
              items: [
                {
                  id: 4003,
                  type: 'image',
                  nsfw: false,
                  nsfwLevel: 'None',
                  url: 'https://image.civitai.com/a/3/original=true/3.jpeg',
                  tags: [{ name: 'landscape' }, { name: 'architecture' }],
                  meta: { prompt: 'quiet alpine cabin' },
                },
              ],
              metadata: { nextCursor: null },
            }
          : {
              items: [
                {
                  id: 4001,
                  type: 'image',
                  nsfw: false,
                  nsfwLevel: 'None',
                  url: 'https://image.civitai.com/a/1/original=true/1.jpeg',
                  tags: [{ name: 'portrait' }, { name: 'anime' }],
                  meta: { prompt: 'character portrait' },
                },
                {
                  id: 4002,
                  type: 'image',
                  nsfw: false,
                  nsfwLevel: 'None',
                  url: 'https://image.civitai.com/a/2/original=true/2.jpeg',
                  tags: [{ name: 'landscape' }, { name: 'nature' }],
                  meta: { prompt: 'misty forest river' },
                },
              ],
              metadata: { nextCursor: 'p2' },
            }
      },
    }
  }

  const res = await feed.fetch({
    rating: 'sfw',
    period: 'AllTime',
    include: 'landscape',
    exclude: 'anime, architecture',
    limit: 8,
    fetchImpl,
  })
  assert.equal(pageCalls, 2)
  assert.equal(res.items.length, 1)
  assert.equal(res.items[0].id, '4002')
  assert.equal(res.nextCursor, null)
  assert.equal(res.periodFallbackUsed, false)

  const [route] = createInspirationRoutes({ fetchImpl })
  let status
  let body
  await route.handler(
    { url: '/api/inspirations?include=portrait&exclude=nature' },
    { writeHead(code) { status = code }, end(value) { body = JSON.parse(value.toString()) } },
  )
  assert.equal(status, 200)
  assert.equal(body.items.length, 1)
  assert.equal(body.items[0].id, '4001')
})

test('two-step include search resolves word-matched models and enforces both include and exclude filters', async () => {
  const feed = createInspirationFeed()
  const imageRequests = []
  const fetchImpl = async (url) => {
    if (url.includes('/api/v1/models')) {
      assert.match(url, /query=watercolor/)
      return { ok: true, status: 200, async json() { return { items: [{ id: 888, name: 'Watercolor XL', modelVersions: [{ id: 999 }] }] } } }
    }
    if (url.includes('/api/v1/tags')) {
      return { ok: true, status: 200, async json() { return { items: [{ name: 'watercolor' }, { name: 'watercolor style' }, { name: 'water\\' }] } } }
    }
    imageRequests.push(url)
    const cur = new URL(url).searchParams.get('cursor') || ''
    return {
      ok: true,
      status: 200,
      async json() {
        if (cur) {
          return {
            items: Array.from({ length: 17 }, (_, i) => {
              const id = 5010 + i
              return {
                id,
                type: 'image',
                nsfw: false,
                nsfwLevel: 'None',
                url: ['https:', '', 'image.civitai.com', 'a', id, 'original=true', `${id}.jpeg`].join('/'),
                tags: [{ name: 'watercolor' }],
                meta: { prompt: `watercolor study ${i}` },
              }
            }),
            metadata: { nextCursor: 'next-m2' },
          }
        }
        return {
          items: [
            {
              id: 5001,
              type: 'image',
              nsfw: false,
              nsfwLevel: 'None',
              url: 'https://image.civitai.com/a/5001/original=true/5001.jpeg',
              tags: [{ name: 'watercolor' }, { name: 'painting' }],
              meta: { prompt: 'soft botanical study' },
            },
            {
              id: 5002,
              type: 'image',
              nsfw: false,
              nsfwLevel: 'None',
              url: 'https://image.civitai.com/a/5002/original=true/5002.jpeg',
              tags: [{ name: 'watercolor' }, { name: '3d' }],
              meta: { prompt: 'excluded 3d render' },
            },
            {
              id: 5003,
              type: 'image',
              nsfw: false,
              nsfwLevel: 'None',
              url: 'https://image.civitai.com/a/5003/original=true/5003.jpeg',
              tags: [{ name: 'portrait' }],
              meta: { prompt: 'unrelated portrait without filter term' },
            },
          ],
          metadata: { nextCursor: 'next-m1' },
        }
      },
    }
  }

  const res = await feed.fetch({ include: 'watercolor', exclude: '3d', fetchImpl })
  assert.equal(imageRequests.length, 2)
  assert.ok(imageRequests.every(u => u.includes('modelVersionId=999')))
  assert.equal(res.items.length, 18)
  assert.equal(res.items[0].id, '5001')
  assert.ok(!res.items.some(i => i.id === '5002' || i.id === '5003'))
  assert.ok(res.nextCursor?.startsWith('m:'))
  const decodedCursor = JSON.parse(decodeURIComponent(res.nextCursor.slice(2)))
  assert.equal(decodedCursor.s, 'model-period')
  assert.equal(decodedCursor.c, 'next-m2')

  // Guard against stuck upstream pagination returning the same cursor forever.
  const loopFeed = createInspirationFeed()
  let loopCalls = 0
  const loopRes = await loopFeed.fetch({
    include: 'watercolor',
    period: 'AllTime',
    fetchImpl: async (url) => {
      if (url.includes('/api/v1/models')) return { ok: true, status: 200, async json() { return { items: [] } } }
      loopCalls += 1
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            items: [{
              id: 6100,
              type: 'image',
              nsfw: false,
              nsfwLevel: 'None',
              url: ['https:', '', 'image.civitai.com', 'a', '6100', 'a.jpeg'].join('/'),
              tags: [{ name: 'watercolor' }],
              meta: { prompt: 'watercolor loop check' },
            }],
            metadata: { nextCursor: 'stuck-cursor' },
          }
        },
      }
    },
  })
  assert.equal(loopCalls, 2)
  assert.equal(loopRes.nextCursor, null)

  const tags = await suggestInspirationTags({ query: 'water', fetchImpl })
  assert.deepEqual(tags, ['watercolor', 'watercolor style'])
})

test('include=male rejects female substring models, filters non-male model images, and falls back globally when model yields 0', async () => {
  const feed = createInspirationFeed()
  const queriedVersions = []
  const fetchImpl = async (url) => {
    if (url.includes('/api/v1/models')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            items: [
              { id: 1, name: 'AlbedoBase XL', modelVersions: [{ id: 101 }] },
              { id: 2, name: 'Female Portrait Studio', modelVersions: [{ id: 102 }] },
              { id: 3, name: 'Skin & Hands (male/female)', modelVersions: [{ id: 103 }] },
            ],
          }
        },
      }
    }
    const parsed = new URL(url)
    const ver = parsed.searchParams.get('modelVersionId')
    if (ver) {
      queriedVersions.push(ver)
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            items: [
              {
                id: 6001,
                type: 'image',
                nsfw: false,
                nsfwLevel: 'None',
                url: 'https://image.civitai.com/a/6001/original=true/6001.jpeg',
                tags: [{ name: 'female' }, { name: 'woman' }],
                meta: { prompt: 'female portrait in sunlight' },
              },
              {
                id: 6002,
                type: 'image',
                nsfw: false,
                nsfwLevel: 'None',
                url: 'https://image.civitai.com/a/6002/original=true/6002.jpeg',
                tags: [{ name: 'male focus' }],
                meta: { prompt: '1boy, portrait of a young man' },
              },
            ],
            metadata: { nextCursor: null },
          }
        },
      }
    }
    return { ok: true, status: 200, async json() { return { items: [], metadata: { nextCursor: null } } } }
  }

  const res = await feed.fetch({ include: 'male', period: 'AllTime', fetchImpl })
  assert.deepEqual(queriedVersions, ['103'])
  assert.deepEqual(res.items.map(i => i.id), ['6002'])

  // If the matched model only has female images, fall back to global /images scan.
  const fallbackFeed = createInspirationFeed()
  let hitGlobal = false
  const fallbackFetch = async (url) => {
    if (url.includes('/api/v1/models')) {
      return {
        ok: true,
        status: 200,
        async json() { return { items: [{ id: 3, name: 'Male/Female Mix', modelVersions: [{ id: 203 }] }] } },
      }
    }
    const parsed = new URL(url)
    if (parsed.searchParams.get('modelVersionId')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            items: [{
              id: 7001,
              type: 'image',
              nsfw: false,
              nsfwLevel: 'None',
              url: 'https://image.civitai.com/a/7001/original=true/7001.jpeg',
              tags: [{ name: 'female' }],
              meta: { prompt: 'female fashion editorial' },
            }],
            metadata: { nextCursor: null },
          }
        },
      }
    }
    hitGlobal = true
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          items: [{
            id: 7002,
            type: 'image',
            nsfw: false,
            nsfwLevel: 'None',
            url: 'https://image.civitai.com/a/7002/original=true/7002.jpeg',
            tags: [{ name: 'male' }],
            meta: { prompt: 'male knight in armor' },
          }],
          metadata: { nextCursor: null },
        }
      },
    }
  }

  const fallbackRes = await fallbackFeed.fetch({ include: 'male', fetchImpl: fallbackFetch })
  assert.equal(hitGlobal, true)
  assert.deepEqual(fallbackRes.items.map(i => i.id), ['7002'])
})

test('extractSuggestedTags ranks high-frequency tags and excludes active filter terms', () => {
  const sample = [
    { id: '1', tags: ['portrait', 'cinematic', '3d', 'portrait'] },
    { id: '2', tags: ['portrait', 'landscape', 'anime'] },
    { id: '3', tags: ['cinematic', 'landscape', '1'] },
  ]
  const suggested = extractSuggestedTags(sample, { include: ['portrait'], exclude: ['anime'], limit: 3 })
  assert.deepEqual(suggested, [
    { tag: 'cinematic', count: 2 },
    { tag: 'landscape', count: 2 },
    { tag: '3d', count: 1 },
  ])
})

test('createInspirationBookmarks persists snapshots, caches thumbnails, filters, and cleans up on remove', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aigc-inspire-bm-'))
  const file = join(dir, 'cache', 'inspiration-bookmarks.json')
  const thumbDir = join(dir, 'cache', 'inspiration-thumbs')
  let clock = 1_800_000_000_000
  let thumbFetchCount = 0
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02])

  const mockFetch = async (url) => {
    thumbFetchCount += 1
    assert.equal(url, 'https://image.civitai.com/a/b/width=480/b.webp')
    return {
      ok: true,
      status: 200,
      headers: {
        get: (name) => {
          if (name.toLowerCase() === 'content-type') return 'image/png'
          if (name.toLowerCase() === 'content-length') return String(pngBytes.length)
          return null
        },
      },
      async arrayBuffer() {
        return pngBytes.buffer.slice(pngBytes.byteOffset, pngBytes.byteOffset + pngBytes.byteLength)
      },
    }
  }

  const store = createInspirationBookmarks({ file, thumbDir, fetchImpl: mockFetch, now: () => clock })
  await assert.rejects(store.add({ id: '../bad', prompt: 'x', originalUrl: 'https://a.com/x.png' }), /缺少有效/)
  await assert.rejects(store.add({ id: '123', prompt: '   ', originalUrl: 'https://a.com/x.png' }), /缺少有效/)

  const added = await store.add({
    id: '501',
    mediaType: 'image',
    rating: 'sfw',
    thumbUrl: 'https://image.civitai.com/a/b/width=480/b.webp',
    previewUrl: 'https://image.civitai.com/a/b/width=1280/b.webp',
    originalUrl: 'https://image.civitai.com/a/b/original=true/b.webp',
    width: 832,
    height: 1216,
    prompt: 'cinematic portrait in rain, neon lights',
    negativePrompt: 'blurry',
    tags: ['Portrait', 'Neon'],
    baseModel: 'Flux.1 D',
  })
  assert.equal(added.added, true)
  assert.equal(added.counts.image.sfw, 1)

  // 等待后台缩略图预热完成（轮询有界上限，避免高并发 I/O 下固定延时抖动），再请求 getThumb 确认直接命中本地缓存。
  let thumbReady = false
  const waitDeadline = Date.now() + 3000
  while (Date.now() < waitDeadline) {
    const check = await store.list({ mediaType: 'image', rating: 'sfw' })
    if (check.items[0]?.hasLocalThumb) {
      thumbReady = true
      break
    }
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.equal(thumbReady, true, 'background thumbnail warmup should finish within 3s')
  const thumbRes = await store.getThumb({ id: '501' })
  assert.equal(thumbRes.cached, true)
  assert.equal(thumbRes.contentType, 'image/png')
  assert.deepEqual(thumbRes.buffer, pngBytes)
  assert.equal(thumbFetchCount, 1)

  // 添加一条 video + nsfw 收藏，验证筛选与跨重启持久化。
  clock += 5000
  await store.add({
    id: '502',
    mediaType: 'video',
    rating: 'nsfw',
    posterUrl: 'https://image.civitai.com/v/502/poster.jpg',
    videoUrl: 'https://image.civitai.com/v/502/video.mp4',
    originalUrl: 'https://image.civitai.com/v/502/video.mp4',
    prompt: 'cyberpunk drone flythrough',
    tags: ['cyberpunk', 'drone'],
  }, {
    fetchImpl: async () => ({ ok: false, status: 503 }),
  })

  const restarted = createInspirationBookmarks({ file, thumbDir, fetchImpl: mockFetch, now: () => clock })
  const sfwImages = await restarted.list({ mediaType: 'image', rating: 'sfw', include: 'neon' })
  assert.equal(sfwImages.items.length, 1)
  assert.equal(sfwImages.items[0].id, '501')
  assert.equal(sfwImages.items[0].hasLocalThumb, true)
  assert.equal(sfwImages.counts.total, 2)
  assert.equal(sfwImages.counts.video.nsfw, 1)

  const excluded = await restarted.list({ mediaType: 'image', rating: 'sfw', exclude: 'portrait' })
  assert.equal(excluded.items.length, 0)

  // 取消收藏应同时删除本地缩略图文件。
  const removed = await restarted.remove('501')
  assert.equal(removed.removed, true)
  assert.equal(removed.counts.total, 1)
  const remainingThumbFiles = await readdir(thumbDir)
  assert.equal(remainingThumbFiles.some((name) => name.startsWith('501.')), false)
})

test('createInspirationRoutes serves bookmark CRUD and cached thumb endpoints', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aigc-inspire-routes-'))
  const routes = createInspirationRoutes({
    cacheFile: join(dir, 'inspirations.json'),
    bookmarksFile: join(dir, 'bookmarks.json'),
    bookmarkThumbDir: join(dir, 'thumbs'),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'image/jpeg' : null) },
      async arrayBuffer() {
        return new Uint8Array([0xff, 0xd8, 0xff, 0xd9]).buffer
      },
    }),
  })
  const bmRoute = routes.find((r) => r.name === 'inspirationBookmarks')
  const thumbRoute = routes.find((r) => r.name === 'inspirationBookmarkThumb')
  assert.ok(bmRoute && thumbRoute)
  assert.deepEqual(bmRoute.method, ['GET', 'POST', 'DELETE'])
  assert.deepEqual(thumbRoute.method, ['GET', 'HEAD'])

  const registeredHandlers = new Map()
  registerRoutes(
    {
      effect(fn) {
        fn()
      },
      webServer: {
        register({ path, handler }) {
          registeredHandlers.set(path, handler)
          return () => registeredHandlers.delete(path)
        },
      },
    },
    routes,
  )

  function invokeRoute(route, { method = 'GET', url, body } = {}) {
    const handler = registeredHandlers.get(route.path) || route.handler
    return new Promise((resolve) => {
      const req = new EventEmitter()
      req.method = method
      req.url = url
      const res = {
        statusCode: 200,
        headers: {},
        writeHead(code, hdrs = {}) {
          this.statusCode = code
          this.headers = hdrs
        },
        end(chunk) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk || '')
          resolve({ status: this.statusCode, headers: this.headers, body: buf })
        },
      }
      void handler(req, res)
      if (body !== undefined) {
        req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'))
      }
      req.emit('end')
    })
  }

  const saveRes = await invokeRoute(bmRoute, {
    method: 'POST',
    url: '/api/inspirations/bookmarks',
    body: {
      item: {
        id: '901',
        mediaType: 'image',
        rating: 'sfw',
        thumbUrl: 'https://image.civitai.com/901/thumb.jpg',
        originalUrl: 'https://image.civitai.com/901/orig.jpg',
        prompt: 'minimalist studio lighting portrait',
      },
    },
  })
  assert.equal(saveRes.status, 200)
  assert.equal(JSON.parse(saveRes.body.toString('utf8')).item.id, '901')

  const listRes = await invokeRoute(bmRoute, { method: 'GET', url: '/api/inspirations/bookmarks' })
  assert.equal(listRes.status, 200)
  assert.equal(JSON.parse(listRes.body.toString('utf8')).items.length, 1)

  const imgRes = await invokeRoute(thumbRoute, { method: 'GET', url: '/api/inspirations/bookmarks/thumb?id=901' })
  assert.equal(imgRes.status, 200)
  assert.equal(imgRes.headers['content-type'], 'image/jpeg')
  assert.deepEqual(imgRes.body, Buffer.from([0xff, 0xd8, 0xff, 0xd9]))

  const delRes = await invokeRoute(bmRoute, { method: 'DELETE', url: '/api/inspirations/bookmarks?id=901' })
  assert.equal(delRes.status, 200)
  assert.equal(JSON.parse(delRes.body.toString('utf8')).removed, true)
})

test('video nsfw include filter ignores image-only models and backfills from global video feed', async () => {
  const feed = createInspirationFeed()
  const requestedUrls = []
  const fetchImpl = async (url) => {
    requestedUrls.push(url)
    if (url.includes('/api/v1/models')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            items: [
              { id: 1, name: 'Cute Girl Mix', modelVersions: [{ id: 16677, baseModel: 'SD 1.5' }] },
              { id: 2, name: 'Wan Girl Motion', modelVersions: [{ id: 2540892, baseModel: 'Wan Video 2.2 I2V-A14B' }] },
            ],
          }
        },
      }
    }
    const parsed = new URL(url)
    const ver = parsed.searchParams.get('modelVersionId')
    const cur = parsed.searchParams.get('cursor')
    if (ver === '2540892') {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            items: [
              {
                id: 8001,
                type: 'video',
                nsfw: true,
                nsfwLevel: 'X',
                url: 'https://image.civitai.com/v/8001/orig.mp4',
                thumbnail: { url: 'https://image.civitai.com/v/8001/poster.jpg' },
                tags: [{ name: 'girl' }],
                meta: { prompt: 'girl dancing in studio' },
              },
            ],
            metadata: { nextCursor: null },
          }
        },
      }
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          items: cur
            ? []
            : [
                {
                  id: 8002,
                  type: 'video',
                  nsfw: true,
                  nsfwLevel: 'Mature',
                  url: 'https://image.civitai.com/v/8002/orig.mp4',
                  thumbnail: { url: 'https://image.civitai.com/v/8002/poster.jpg' },
                  tags: [{ name: 'girl' }],
                  meta: { prompt: '1girl neon dance loop' },
                },
                {
                  id: 8003,
                  type: 'video',
                  nsfwLevel: 'None',
                  url: 'https://image.civitai.com/v/8003/orig.mp4',
                  thumbnail: { url: 'https://image.civitai.com/v/8003/poster.jpg' },
                  tags: [{ name: 'girl' }],
                  meta: { prompt: 'sfw girl should be rejected in nsfw mode' },
                },
              ],
          metadata: { nextCursor: cur ? null : 'global-v2' },
        }
      },
    }
  }

  const res = await feed.fetch({
    mediaType: 'video',
    rating: 'nsfw',
    include: 'girl',
    limit: 24,
    fetchImpl,
  })
  assert.equal(requestedUrls.some((u) => u.includes('modelVersionId=16677')), false)
  assert.deepEqual(res.items.map((i) => i.id), ['8001', '8002'])
  assert.equal(res.nextCursor, null)
  assert.ok(res.items.every((i) => i.mediaType === 'video' && i.rating === 'nsfw'))
})

test('matchPresetForInspiration matches LTXV and client cache isolates image/video filters and persists rating', () => {
  const presets = [
    { id: 'ltx-2.5', family: 'LTX', mediaType: 'video', providers: ['vast'] },
    { id: 'ltx-2.5-nsfw', family: 'LTX', mediaType: 'video', providers: ['vast'] },
  ]
  assert.equal(
    matchPresetForInspiration({ baseModel: 'LTXV', mediaType: 'video', rating: 'sfw' }, presets, 'vast')?.id,
    'ltx-2.5',
  )
  assert.equal(
    matchPresetForInspiration({ baseModel: 'LTXV', mediaType: 'video', rating: 'nsfw' }, presets, 'vast')?.id,
    'ltx-2.5-nsfw',
  )

  const store = new Map()
  const storage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)) },
  }
  const cache = createInspirationCache({ storage, now: () => 1_800_000_000_000 })
  cache.setRating('nsfw')
  cache.setFilters({ include: ['1girl'], exclude: ['blurry'] }, 'image')
  cache.setFilters({ include: ['dance'], exclude: ['3d'] }, 'video')

  const reloaded = createInspirationCache({ storage, now: () => 1_800_000_000_000 })
  assert.equal(reloaded.rating(), 'nsfw')
  assert.deepEqual(reloaded.filters('image'), { include: ['1girl'], exclude: ['blurry'], includeMode: 'and' })
  assert.deepEqual(reloaded.filters('video'), { include: ['dance'], exclude: ['3d'], includeMode: 'and' })
})

test('multi-term include defaults to AND, supports OR toggle, and normalizes sorted cache keys', async () => {
  const sampleBoth = { id: '1', tags: ['gay'], prompt: 'realistic studio portrait of two men' }
  const sampleOnlyRealistic = { id: '2', tags: ['realistic'], prompt: 'city street photo' }
  const sampleOnlyGay = { id: '3', tags: ['gay', 'anime'], prompt: 'anime couple illustration' }
  const sampleExcluded = { id: '4', tags: ['gay', 'realistic', '3d'], prompt: '3d render' }

  // Default is AND on both server and client helpers.
  assert.equal(matchesInspirationTerms(sampleBoth, { includeTerms: ['gay', 'realistic'] }), true)
  assert.equal(matchesInspirationTerms(sampleOnlyRealistic, { includeTerms: ['gay', 'realistic'] }), false)
  assert.equal(matchesInspirationTerms(sampleOnlyGay, { includeTerms: ['gay', 'realistic'] }), false)
  assert.equal(matchesInspirationTerms(sampleExcluded, { includeTerms: ['gay', 'realistic'], excludeTerms: ['3d'] }), false)
  assert.equal(matchesInspirationTerms(sampleOnlyRealistic, { includeTerms: ['gay', 'realistic'], includeMode: 'or' }), true)
  assert.equal(matchesInspirationTerms(sampleOnlyGay, { includeTerms: ['gay', 'realistic'], includeMode: 'or' }), true)
  assert.equal(matchesInspirationTerms(sampleExcluded, { includeTerms: ['gay', 'realistic'], excludeTerms: ['3d'], includeMode: 'or' }), false)

  assert.equal(matchesInspirationFilterTerms(sampleBoth, { include: ['gay', 'realistic'] }), true)
  assert.equal(matchesInspirationFilterTerms(sampleOnlyRealistic, { include: ['gay', 'realistic'] }), false)
  assert.equal(matchesInspirationFilterTerms(sampleOnlyRealistic, { include: ['gay', 'realistic'], includeMode: 'or' }), true)

  const feed = createInspirationFeed()
  let globalCalls = 0
  const fetchImpl = async (url) => {
    if (url.includes('/api/v1/models')) {
      return {
        ok: true,
        status: 200,
        async json() {
          // Single-term models must be skipped in AND mode so they don't dilute results.
          return {
            items: [
              { id: 1, name: 'RealVisXL Realistic', modelVersions: [{ id: 111 }] },
              { id: 2, name: 'Gay Anime Mix', modelVersions: [{ id: 222 }] },
            ],
          }
        },
      }
    }
    const parsed = new URL(url)
    assert.equal(parsed.searchParams.get('modelVersionId'), null)
    globalCalls += 1
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          items: [
            { id: 10, type: 'image', nsfw: false, nsfwLevel: 'None', url: 'https://image.civitai.com/10/a.jpg', tags: ['gay'], meta: { prompt: 'realistic portrait' } },
            { id: 11, type: 'image', nsfw: false, nsfwLevel: 'None', url: 'https://image.civitai.com/11/a.jpg', tags: ['realistic'], meta: { prompt: 'mountain photo' } },
            { id: 12, type: 'image', nsfw: false, nsfwLevel: 'None', url: 'https://image.civitai.com/12/a.jpg', tags: ['gay'], meta: { prompt: 'anime sketch' } },
          ],
          metadata: { nextCursor: null },
        }
      },
    }
  }

  const andRes = await feed.fetch({ include: 'gay,realistic', period: 'AllTime', fetchImpl })
  assert.equal(andRes.includeMode, 'and')
  assert.deepEqual(andRes.items.map(i => i.id), ['10'])
  assert.equal(globalCalls, 1)

  // Reversed term order shares the same cache bucket (no extra upstream fetch).
  const cachedReversed = await feed.fetch({ include: 'realistic,gay', period: 'AllTime', fetchImpl })
  assert.equal(cachedReversed.cached, true)
  assert.equal(globalCalls, 1)

  // Switching to OR uses a distinct cache bucket and queries both terms.
  const orFeed = createInspirationFeed()
  const queriedOrModels = []
  const orFetch = async (url) => {
    if (url.includes('/api/v1/models')) {
      const q = new URL(url).searchParams.get('query')
      return {
        ok: true,
        status: 200,
        async json() {
          if (q === 'gay') {
            return {
              items: [
                { id: 1, name: 'Gay Art 1', modelVersions: [{ id: 301 }] },
                { id: 2, name: 'Gay Art 2', modelVersions: [{ id: 302 }] },
              ],
            }
          }
          if (q === 'realistic') {
            return {
              items: [
                { id: 3, name: 'Realistic Pro 1', modelVersions: [{ id: 401 }] },
                { id: 4, name: 'Realistic Pro 2', modelVersions: [{ id: 402 }] },
              ],
            }
          }
          return { items: [] }
        },
      }
    }
    const ver = new URL(url).searchParams.get('modelVersionId')
    if (ver) {
      queriedOrModels.push(ver)
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            items: [{
              id: Number(ver) * 10,
              type: 'image',
              nsfw: false,
              nsfwLevel: 'None',
              url: `https://image.civitai.com/${ver}/a.jpg`,
              tags: [ver.startsWith('3') ? 'gay' : 'realistic'],
              meta: { prompt: 'sample prompt' },
            }],
            metadata: { nextCursor: null },
          }
        },
      }
    }
    return { ok: true, status: 200, async json() { return { items: [], metadata: { nextCursor: null } } } }
  }

  const orRes = await orFeed.fetch({ include: 'gay,realistic', includeMode: 'or', period: 'AllTime', fetchImpl: orFetch })
  assert.equal(orRes.includeMode, 'or')
  // Round-robin interleaving ensures both terms' models are queried up front instead of all from term 1.
  assert.deepEqual(queriedOrModels, ['301', '401', '302', '402'])
  assert.deepEqual(orRes.items.map(i => i.id), ['3010', '4010', '3020', '4020'])
})

test('filtered feed prioritizes selected period across model & global before falling back to AllTime with dedup', async () => {
  const feed = createInspirationFeed()
  const trace = []
  const makeRaw = (id, prompt = 'gay realistic portrait') => ({
    id,
    type: 'image',
    nsfw: false,
    nsfwLevel: 'None',
    url: `https://image.civitai.com/${id}/a.jpg`,
    tags: ['gay', 'realistic'],
    meta: { prompt },
  })
  const fetchImpl = async (url) => {
    if (url.includes('/api/v1/models')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            items: [
              { id: 1, name: 'Gay Realistic Studio', modelVersions: [{ id: 901 }] },
              { id: 2, name: 'Realistic Only', modelVersions: [{ id: 902 }] },
            ],
          }
        },
      }
    }
    const u = new URL(url)
    const ver = u.searchParams.get('modelVersionId') || 'global'
    const period = u.searchParams.get('period')
    trace.push(`${ver}:${period}`)
    if (ver === '901' && period === 'Week') {
      return { ok: true, status: 200, async json() { return { items: [makeRaw(1001)], metadata: { nextCursor: null } } } }
    }
    if (ver === 'global' && period === 'Week') {
      return { ok: true, status: 200, async json() { return { items: [makeRaw(1002)], metadata: { nextCursor: null } } } }
    }
    if (ver === '901' && period === 'AllTime') {
      // 1001 already appeared in Week and must be deduplicated cleanly.
      return { ok: true, status: 200, async json() { return { items: [makeRaw(1001), makeRaw(2001)], metadata: { nextCursor: null } } } }
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          items: [makeRaw(1002), makeRaw(2002)],
          metadata: { nextCursor: null },
        }
      },
    }
  }

  const res = await feed.fetch({ include: 'gay,realistic', period: 'Week', limit: 24, fetchImpl })
  assert.deepEqual(trace, ['901:Week', 'global:Week', '901:AllTime', 'global:AllTime'])
  assert.equal(res.periodFallbackUsed, true)
  assert.deepEqual(
    res.items.map(i => ({ id: i.id, scope: i.periodScope })),
    [
      { id: '1001', scope: 'period' },
      { id: '1002', scope: 'period' },
      { id: '2001', scope: 'alltime' },
      { id: '2002', scope: 'alltime' },
    ],
  )
})

test('period-to-AllTime deduplication works across paginated cursor boundaries without ID collisions', async () => {
  const feed = createInspirationFeed()
  const makeRaw = (id) => ({
    id,
    type: 'image',
    nsfw: false,
    nsfwLevel: 'None',
    url: `https://image.civitai.com/${id}/a.jpg`,
    tags: ['portrait'],
    meta: { prompt: 'portrait study' },
  })
  const page1Week = Array.from({ length: 18 }, (_, i) => makeRaw(13368 + i))
  const fetchImpl = async (url) => {
    if (url.includes('/api/v1/models')) return { ok: true, status: 200, async json() { return { items: [] } } }
    const u = new URL(url)
    const period = u.searchParams.get('period')
    const cur = u.searchParams.get('cursor')
    if (period === 'Week') {
      if (!cur) {
        return { ok: true, status: 200, async json() { return { items: page1Week, metadata: { nextCursor: 'w2' } } } }
      }
      return { ok: true, status: 200, async json() { return { items: [], metadata: { nextCursor: null } } } }
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          items: [makeRaw(13368), makeRaw('abc'), makeRaw(99999)],
          metadata: { nextCursor: null },
        }
      },
    }
  }

  const page1 = await feed.fetch({ include: 'portrait', period: 'Week', limit: 24, fetchImpl })
  assert.equal(page1.items.length, 18)
  assert.equal(page1.periodFallbackUsed, false)
  assert.ok(page1.nextCursor?.startsWith('m:'))

  const page2 = await feed.fetch({ include: 'portrait', period: 'Week', limit: 24, cursor: page1.nextCursor, fetchImpl })
  assert.equal(page2.periodFallbackUsed, true)
  // 13368 must be deduped (came from Week page 1), while non-numeric 'abc' (same base36 as 13368) MUST NOT collide!
  assert.deepEqual(page2.items.map(i => ({ id: i.id, scope: i.periodScope })), [
    { id: 'abc', scope: 'alltime' },
    { id: '99999', scope: 'alltime' },
  ])
})

test('bookmarks list honors includeMode and client cache isolates AND/OR and rejects legacy filtered buckets', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aigc-inspire-bm-mode-'))
  const store = createInspirationBookmarks({
    file: join(dir, 'bookmarks.json'),
    thumbDir: join(dir, 'thumbs'),
  })
  await store.add({ id: '1', mediaType: 'image', rating: 'sfw', originalUrl: 'https://a.com/1.jpg', prompt: 'gay realistic portrait', tags: ['gay', 'realistic'] })
  await store.add({ id: '2', mediaType: 'image', rating: 'sfw', originalUrl: 'https://a.com/2.jpg', prompt: 'realistic forest', tags: ['realistic'] })

  const andList = await store.list({ mediaType: 'image', rating: 'sfw', include: 'gay,realistic', includeMode: 'and' })
  assert.deepEqual(andList.items.map(i => i.id), ['1'])
  const orList = await store.list({ mediaType: 'image', rating: 'sfw', include: 'gay,realistic', includeMode: 'or' })
  assert.deepEqual(orList.items.map(i => i.id), ['2', '1'])

  const map = new Map()
  const storage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)) },
  }
  const now = () => 1_800_000_000_000
  const cache = createInspirationCache({ storage, now })
  cache.setFilters({ include: ['gay', 'realistic'], exclude: [], includeMode: 'or' }, 'image')
  cache.write('Most Reactions', 'Month', [{ id: 'a1', prompt: 'and item', originalUrl: 'https://a.com/a1.jpg' }], null, now(), 'image', 'sfw', 'gay,realistic', '', 'and')
  cache.write('Most Reactions', 'Month', [{ id: 'o1', prompt: 'or item', originalUrl: 'https://a.com/o1.jpg' }], null, now(), 'image', 'sfw', 'gay,realistic', '', 'or')

  assert.equal(cache.read('Most Reactions', 'Month', 'image', 'sfw', 'realistic,gay', '', 'and')?.items[0].id, 'a1')
  assert.equal(cache.read('Most Reactions', 'Month', 'image', 'sfw', 'realistic,gay', '', 'or')?.items[0].id, 'o1')

  // Inject a legacy filtered bucket missing includeMode; reload must discard it.
  const persisted = JSON.parse(map.get('aigc-studio:inspiration-feed:v1'))
  persisted.buckets.push({
    mediaType: 'image',
    rating: 'sfw',
    include: 'oldtag',
    exclude: '',
    sort: 'Most Reactions',
    period: 'Month',
    at: now(),
    items: [{ id: 'legacy1', prompt: 'legacy', originalUrl: 'https://a.com/l.jpg' }],
    nextCursor: null,
  })
  map.set('aigc-studio:inspiration-feed:v1', JSON.stringify(persisted))

  const reloaded = createInspirationCache({ storage, now })
  assert.equal(reloaded.filters('image').includeMode, 'or')
  assert.equal(reloaded.read('Most Reactions', 'Month', 'image', 'sfw', 'oldtag', '', 'and'), null)
  assert.equal(reloaded.read('Most Reactions', 'Month', 'image', 'sfw', 'gay,realistic', '', 'or')?.items[0].id, 'o1')
})

test('resource detail and civitaiResources preserve parenthesized trigger phrases without mid-group truncation', async () => {
  const trainedWords = [
    'Medium Pectoral Muscles.',
    'Large Pectoral Muscle. Big Pectoral Muscles.',
    'Oversized pectoral muscle size.',
    'His chest size is (AVGMALECHST, MALECHEST-AVERAGE, AVERAGEMALECHESTPECTORALSIZE)',
    'His Chest Size is (Medium Chest Pectorals, MEDMALECHST, MALECHEST-MEDIUM, MEDIUMMALECHESTPECTORALSIZE)',
    'His chest size is (Large Male Chest Pectorals, LARGEMALECHESTPECTORALSIZE, LRGMALECHST, MALECHEST-Large)',
    'His chest size is (Oversized, OVRSZDMLECHST, OVERSIZEDMALECHESTPECTORALSIZE)',
  ]

  const item = normalizeCivitaiItem({
    id: 2002,
    type: 'image',
    nsfw: false,
    nsfwLevel: 'None',
    url: 'https://image.civitai.com/x/y/original=true/y.jpeg',
    meta: {
      prompt: 'portrait',
      civitaiResources: [
        { type: 'lora', modelVersionId: 889900, modelName: 'Chest Slider', trainedWords },
      ],
    },
  })
  assert.deepEqual(item.resources[0].triggers, trainedWords)

  const resCache = createInspirationResourceCache()
  const fetchImpl = async (url) => {
    if (url.includes('/api/v1/model-versions/')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            id: 889900,
            modelId: 42,
            name: 'v1',
            baseModel: 'SDXL',
            trainedWords,
            model: { name: 'Chest Slider', type: 'LORA' },
            images: [],
          }
        },
      }
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return { id: 42, name: 'Chest Slider', type: 'LORA', creator: { username: 'author' } }
      },
    }
  }
  const { resource } = await resCache.fetch({ versionId: '889900', rating: 'sfw', fetchImpl })
  assert.deepEqual(resource.trainedWords, trainedWords)
})

test('bookmarks persist and reload associated LoRA and checkpoint resources', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aigc-inspire-bm-res-'))
  const file = join(dir, 'bookmarks.json')
  const store = createInspirationBookmarks({ file, thumbDir: join(dir, 'thumbs') })
  const resources = [
    {
      type: 'lora',
      modelVersionId: '3416753',
      modelName: "Improved Men's Pectorals & Chest Definition",
      versionName: 'MOSS v1.0',
      weight: 0.85,
      baseModel: 'MOSS Image',
      triggers: [
        'His chest size is (AVGMALECHST, MALECHEST-AVERAGE, AVERAGEMALECHESTPECTORALSIZE)',
      ],
    },
    {
      type: 'checkpoint',
      modelVersionId: '112233',
      modelName: 'BaseModel',
      versionName: '',
      weight: null,
      baseModel: 'MOSS Image',
      triggers: [],
    },
  ]

  await store.add({
    id: '555001',
    mediaType: 'image',
    rating: 'nsfw',
    originalUrl: 'https://image.civitai.com/x/y/original=true/y.jpeg',
    prompt: 'portrait study',
    baseModel: 'MOSS Image',
    resources,
  })

  const reloaded = createInspirationBookmarks({ file, thumbDir: join(dir, 'thumbs') })
  const listed = await reloaded.list({ mediaType: 'image', rating: 'nsfw' })
  assert.equal(listed.items.length, 1)
  assert.deepEqual(listed.items[0].resources, resources)
})

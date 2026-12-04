import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  buildCivitaiSizedUrl,
  clearInspirationsCache,
  createInspirationFeed,
  fetchInspirationFeed,
  normalizeCivitaiItem,
} from '../server/inspirations.js'
import {
  matchPresetForInspiration,
  matchRatioIdForDimensions,
} from '../web/logic/inspiration.js'
import { createInspirationRoutes } from '../server/routes/inspirations.js'
import { INSPIRATION_CACHE } from '../shared/inspiration-cache.js'

const upstreamResponse = (id = 42) => ({
  ok: true, status: 200,
  async json() {
    return {
      items: [{ id, url: 'https://image.civitai.com/a/b/original=true/b.jpeg', meta: { prompt: 'cached city' } }],
      metadata: { nextCursor: 'page-2' },
    }
  },
})

test('buildCivitaiSizedUrl rewrites original=true and existing width segments', () => {
  const raw = 'https://image.civitai.com/abc/def/original=true/def.jpeg'
  assert.equal(
    buildCivitaiSizedUrl(raw, 480),
    'https://image.civitai.com/abc/def/width=480/def.jpeg',
  )
  assert.equal(
    buildCivitaiSizedUrl('https://image.civitai.com/abc/def/width=450/def.jpeg', 1280),
    'https://image.civitai.com/abc/def/width=1280/def.jpeg',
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
  assert.match(normalized.thumbUrl, /\/width=480\//)
  assert.match(normalized.previewUrl, /\/width=1280\//)

  assert.equal(normalizeCivitaiItem({ ...base, type: 'video' }), null)
  assert.equal(normalizeCivitaiItem({ ...base, nsfw: true }), null)
  assert.equal(normalizeCivitaiItem({ ...base, nsfwLevel: 'Mature' }), null)
  assert.equal(normalizeCivitaiItem({ ...base, meta: null }), null)
  assert.equal(normalizeCivitaiItem({ ...base, meta: { prompt: '   ' } }), null)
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
    { id: 'realvisxl-lightning', family: 'SDXL', providers: ['colab'] },
    { id: 'sdxl-lightning', family: 'SDXL', providers: ['colab', 'local-gpu'] },
  ]

  assert.equal(matchPresetForInspiration({ baseModel: 'Krea 2 Turbo' }, presets, 'local-gpu')?.id, 'krea-2')
  assert.equal(matchPresetForInspiration({ baseModel: 'Flux.1 D' }, presets, 'local-gpu')?.id, 'flux2-klein-9b')
  assert.equal(matchPresetForInspiration({ baseModel: 'Illustrious' }, presets, 'local-gpu')?.id, 'anima-turbo-v1.1')
  assert.equal(matchPresetForInspiration({ baseModel: 'SDXL 1.0', modelName: 'RealVisXL Photo' }, presets, 'colab')?.id, 'realvisxl-lightning')
  assert.equal(matchPresetForInspiration({ baseModel: 'SDXL 1.0', modelName: 'RealVisXL Photo' }, presets, 'local-gpu')?.id, 'sdxl-lightning')
  assert.equal(matchPresetForInspiration({ baseModel: 'UnknownModelX' }, presets, 'local-gpu'), null)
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

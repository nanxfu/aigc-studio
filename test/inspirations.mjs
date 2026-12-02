import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildCivitaiSizedUrl,
  clearInspirationsCache,
  fetchInspirationFeed,
  normalizeCivitaiItem,
} from '../server/inspirations.js'
import {
  matchPresetForInspiration,
  matchRatioIdForDimensions,
} from '../web/logic/inspiration.js'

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
  assert.equal(matchRatioIdForDimensions(832, 1248), '3:4')
  assert.equal(matchRatioIdForDimensions(1200, 900), '4:3')
})

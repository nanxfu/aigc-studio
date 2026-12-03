import test from 'node:test'
import assert from 'node:assert/strict'

import { INSPIRATION_CACHE } from '../shared/inspiration-cache.js'
import { createInspirationCache, INSPIRATION_STORAGE_KEY } from '../web/logic/inspirationCache.js'

function memoryStorage() {
  const values = new Map()
  return { getItem: key => values.get(key) || null, setItem: (key, value) => values.set(key, value) }
}
const items = Array.from({ length: 24 }, (_, i) => ({ id: String(i), prompt: 'inspiration', originalUrl: 'https://example.com/image.webp' }))

test('restores filters, items and matching pagination across page reloads', () => {
  const storage = memoryStorage()
  let clock = 1_800_000_000_000
  const cache = createInspirationCache({ storage, now: () => clock })
  cache.select('Newest', 'Week')
  cache.write('Newest', 'Week', items, 'page-2')
  const restored = createInspirationCache({ storage, now: () => clock })
  assert.deepEqual(restored.selection(), { sort: 'Newest', period: 'Week' })
  const hit = restored.read('Newest', 'Week')
  assert.equal(hit.stale, false)
  assert.equal(hit.nextCursor, 'page-2')
  assert.deepEqual(hit.items, items)
  assert.equal(restored.read('Most Reactions', 'Month'), null)
  clock += INSPIRATION_CACHE.freshMs + 1
  assert.equal(restored.read('Newest', 'Week').stale, true)
  assert.equal(restored.read('Newest', 'Week').at, hit.at, 'Reading does not extend freshness')
  clock += INSPIRATION_CACHE.retainMs
  assert.equal(restored.read('Newest', 'Week'), null)
})

test('broken, incompatible, expired and future snapshots are ignored', () => {
  const storage = memoryStorage()
  for (const text of ['{broken', '{"version":2}', 'null']) {
    storage.setItem(INSPIRATION_STORAGE_KEY, text)
    assert.equal(createInspirationCache({ storage }).read('Most Reactions', 'Month'), null)
  }
  for (const patch of [{ at: Date.now() + 60_000 }, { at: 1 }, { items: [{ id: 1 }] }, { nextCursor: {} }]) {
    storage.setItem(INSPIRATION_STORAGE_KEY, JSON.stringify({ version: 1, buckets: [{ sort: 'Most Reactions', period: 'Month', at: Date.now(), items, nextCursor: null, ...patch }] }))
    assert.equal(createInspirationCache({ storage }).read('Most Reactions', 'Month'), null)
  }
})

test('blocked storage falls back to in-memory caching', () => {
  const storage = { getItem() { throw Error('blocked') }, setItem() { throw Error('quota') } }
  const cache = createInspirationCache({ storage })
  cache.write('Most Reactions', 'Month', items, 'page-2')
  assert.deepEqual(cache.read('Most Reactions', 'Month').items, items)
})

test('deep pagination persists a bounded snapshot without skipping any pages', () => {
  const storage = memoryStorage()
  const cache = createInspirationCache({ storage })
  cache.write('Newest', 'Day', items, 'page-2')
  const many = Array.from({ length: INSPIRATION_CACHE.maxItems + 20 }, (_, i) => ({ ...items[0], id: String(i) }))
  cache.write('Newest', 'Day', many, 'page-9')
  assert.equal(cache.read('Newest', 'Day').items.length, many.length)
  const restored = createInspirationCache({ storage }).read('Newest', 'Day')
  assert.equal(restored.items.length, items.length)
  assert.equal(restored.nextCursor, 'page-2')
})

test('oversized payloads stay in memory and never exceed the storage cap', () => {
  const storage = memoryStorage()
  const cache = createInspirationCache({ storage })
  cache.write('Newest', 'Day', [{ ...items[0], prompt: 'x'.repeat(INSPIRATION_CACHE.maxStorageChars + 1) }], null)
  assert.equal(cache.read('Newest', 'Day').items.length, 1)
  assert.ok(storage.getItem(INSPIRATION_STORAGE_KEY).length <= INSPIRATION_CACHE.maxStorageChars)
  assert.equal(createInspirationCache({ storage }).read('Newest', 'Day'), null)
})

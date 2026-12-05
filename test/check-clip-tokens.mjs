// CLIP 75-token 分词与预算测试。
//
// 词表与合并规则来自官方 `openai/clip-vit-large-patch14`（由 tools/gen-clip-bpe.py 导出）。
// 基准 id 由 Python `CLIPTokenizer.encode()` 生成，这里逐 id 对齐，防止 BPE 实现漂移。
//
// 运行：node test/check-clip-tokens.mjs

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  CLIP_CHUNK_SIZE,
  CLIP_SOFT_LIMIT,
  bpe,
  clipBudgetIssue,
  clipBudgetOf,
  encodeClip,
  loadClipBpe,
  presplit,
} from '../shared/clip-tokens.js'
import { createCheckRunner } from './helpers/check.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const { check, summary } = createCheckRunner()

const raw = JSON.parse(await readFile(join(ROOT, 'shared/data/clip-bpe.json'), 'utf8'))
const data = loadClipBpe(raw)

// 来自 Python CLIPTokenizer 的真实编码结果（含起止符）。
const REFERENCE = [
  ['a woman stands in the rain at night', [49406, 320, 2308, 6446, 530, 518, 2443, 536, 930, 49407]],
  ['rim light, shallow depth of field', [49406, 12199, 1395, 267, 23730, 10350, 539, 1570, 49407]],
  ['masterpiece, best quality, 1girl', [49406, 12066, 267, 949, 3027, 267, 272, 1611, 49407]],
  ['comfortable afternoon sunshine on skin', [49406, 8652, 2716, 5385, 525, 3575, 49407]],
  [
    '1girl, solo, (smile:1.2), 8k, 85mm lens',
    [49406, 272, 1611, 267, 5797, 267, 263, 3490, 281, 272, 269, 273, 2361, 279, 330, 267, 279, 276, 2848, 8666, 49407],
  ],
  [
    'candid photography of two friends laughing in a diner',
    [49406, 19206, 2108, 539, 1237, 1574, 8301, 530, 320, 16963, 49407],
  ],
  [
    'wet asphalt reflecting neon signs, teal and orange grading',
    [49406, 6682, 30574, 19700, 13919, 4659, 267, 22821, 537, 4287, 19016, 49407],
  ],
  [
    'cinematic shot, dolly in, slow motion, handheld camera',
    [49406, 25602, 2000, 267, 23821, 530, 267, 5444, 7860, 267, 26812, 3934, 49407],
  ],
  [
    "a photo of a cat's whiskers, close-up",
    [49406, 320, 1125, 539, 320, 2368, 568, 6024, 2880, 267, 2660, 268, 705, 49407],
  ],
  [
    'sunlight, shadow, 35mm film grain, kodak portra 400',
    [49406, 17996, 267, 7068, 267, 274, 276, 2848, 1860, 12109, 267, 30425, 817, 2483, 275, 271, 271, 49407],
  ],
  [
    'the quick brown fox jumps over the lazy dog',
    [49406, 518, 3712, 2866, 3240, 18911, 962, 518, 10753, 1929, 49407],
  ],
]

await check('CLIP BPE：词表规模与官方一致（49,408 token）', () => {
  assert.equal(raw.n, 49408)
  assert.equal(raw.vocab.split('\n').length, 49408)
  assert.equal(raw.merges.split('\u001f').length, 48894)
})

await check('CLIP BPE：预分词按官方正则切词，空白只作分隔', () => {
  // 与 Python `_tokenize` 的切分一致：缩写、单数字、标点都各自成词。
  assert.deepEqual(presplit("a cat's whisker, close-up"), [
    'a',
    'cat',
    "'s",
    'whisker',
    ',',
    'close',
    '-',
    'up',
  ])
  assert.deepEqual(presplit('1girl, 8k'), ['1', 'girl', ',', '8', 'k'])
})

await check('CLIP BPE：单词合并到完整词形（woman → woman</w>）', () => {
  assert.deepEqual(bpe('woman', data.ranks), ['woman</w>'])
  assert.deepEqual(bpe('a', data.ranks), ['a</w>'])
  assert.equal(data.encoder.get('woman</w>'), 2308)
})

await check('CLIP BPE：与 Python CLIPTokenizer 逐 id 对齐', () => {
  for (const [text, expected] of REFERENCE) {
    if (!expected) continue
    assert.deepEqual(encodeClip(data, text), expected, `编码不一致：${text}`)
  }
})

await check('CLIP 预算：75 token 首块、150 token 软上限', () => {
  assert.equal(CLIP_CHUNK_SIZE, 75)
  assert.equal(CLIP_SOFT_LIMIT, 150)
  const short = clipBudgetOf(2 + 12)
  assert.equal(short.chunks, 1)
  assert.equal(short.content, 12)
  assert.equal(short.tone, 'ok')
  const second = clipBudgetOf(2 + 80)
  assert.equal(second.chunks, 2)
  assert.equal(second.firstChunkFull, true)
  assert.equal(second.overflow, false)
  assert.equal(second.tone, 'info')
  const over = clipBudgetOf(2 + 160)
  assert.equal(over.chunks, 3)
  assert.equal(over.overflow, true)
  assert.equal(over.tone, 'warn')
})

await check('CLIP 预算：溢出时给出温和的 info 提示，未溢出保持静默', () => {
  assert.equal(clipBudgetIssue(clipBudgetOf(2 + 40)), null)
  const issue = clipBudgetIssue(clipBudgetOf(2 + 200))
  assert.equal(issue.id, 'clip.chunk_overflow')
  assert.equal(issue.level, 'info')
  assert.ok(issue.message.includes('3'))
})

await check('CLIP 预算：长句真实编码后块数与内容 token 一致', () => {
  const ids = encodeClip(data, REFERENCE[0][0])
  const budget = clipBudgetOf(ids.length)
  assert.equal(budget.count, ids.length)
  assert.equal(budget.content, ids.length - 2)
  assert.equal(budget.inChunk, budget.content)
})

summary()

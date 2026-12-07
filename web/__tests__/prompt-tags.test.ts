import { describe, expect, it } from 'vitest'

import { lintPrompt, scanSentencePhrases } from '../../shared/prompt-linter.js'
import { createTagIndex } from '../../shared/tag-lexicon.js'
import {
  fuseHybridResults,
  l2Normalize,
  parseVectorIndex,
  searchVectorIndex,
  serializeVectorIndex,
  shouldTriggerSemantic,
} from '../../shared/tag-semantic.js'
import {
  applyTagInsert,
  caretToken,
  caretTokenCandidates,
  nextSuggestionIndex,
  promptTagTokens,
} from '../logic/promptTags.js'

const SAMPLE_ROWS = [
  ['1girl', 0, 6_000_000, ['一个女孩', '少女'], [], ''],
  ['solo', 0, 5_000_000, ['单人'], [], ''],
  ['2girls', 0, 1_500_000, ['两个女孩'], [], ''],
  ['serafuku', 0, 342_100, ['水手服', '日式校服'], ['sailor_uniform', 'sailor_dress'], ''],
  ['black_pantyhose', 0, 290_000, ['黑丝', '黑色连裤袜'], ['black_tights'], ''],
  ['rim_light', 6, 85_000, ['轮廓光', '逆光'], ['backlighting'], 'p'],
  ['candid_photography', 6, 45_000, ['抓拍摄影'], [], 'p'],
  ['shallow_depth_of_field', 6, 40_000, ['浅景深'], [], 'p'],
  ['35mm_film', 6, 35_000, ['35毫米胶片'], [], 'p'],
  ['score_9', 5, 800_000, ['高分质量'], [], ''],
]

const SAMPLE_PINYIN = {
  黑: 'hei',
  丝: 'si',
  水: 'shui',
  手: 'shou',
  服: 'fu',
  逆: 'ni',
  光: 'guang',
}

describe('promptTags pure logic', () => {
  it('extracts danbooru caret token across commas and skips leading spaces', () => {
    const text = '1girl, seraf'
    const token = caretToken(text, text.length)
    expect(token).toMatchObject({ query: 'seraf', start: 7, end: 12, natural: false })
  })

  it('returns null when caret is inside a weighted tag', () => {
    const text = '1girl, (serafuku:1.2)'
    expect(caretToken(text, 15)).toBeNull()
  })

  it('extracts word-boundary token in natural mode for mid-sentence editing', () => {
    const text = 'a woman in a 逆光 dress'
    const caret = 'a woman in a 逆光'.length
    const token = caretToken(text, caret, { style: 'natural' })
    expect(token).toMatchObject({ query: '逆光', natural: true })
  })

  it('builds sliding multi-word candidates in natural mode while respecting script and stopword boundaries', () => {
    const enText = 'a woman in a shallow depth of f'
    const enCands = caretTokenCandidates(enText, enText.length, { style: 'natural' })
    expect(enCands.map((c) => c.query)).toEqual(['shallow depth of f', 'depth of f', 'of f', 'f'])

    const mixedText = 'a woman in a 逆光'
    const mixedCands = caretTokenCandidates(mixedText, mixedText.length, { style: 'natural' })
    expect(mixedCands.map((c) => c.query)).toEqual(['逆光'])

    const zhText = 'a woman, 黑色 连裤袜'
    const zhCands = caretTokenCandidates(zhText, zhText.length, { style: 'natural' })
    expect(zhCands.map((c) => c.query)).toEqual(['黑色 连裤袜', '连裤袜'])

    const stopwordText = 'a woman with a rim light'
    const stopCands = caretTokenCandidates(stopwordText, stopwordText.length, { style: 'natural' })
    expect(stopCands.map((c) => c.query)).toEqual(['with a rim light', 'rim light', 'light'])
  })

  it('inserts danbooru tag with trailing comma and keeps spacing tidy', () => {
    const text = '1girl, black,seraf'
    const token = caretToken(text, text.length)
    const inserted = applyTagInsert(text, token, 'serafuku')
    expect(inserted.text).toBe('1girl, black, serafuku, ')
    expect(inserted.caret).toBe(inserted.text.length)
  })

  it('inserts natural phrase mid-sentence without forcing a comma', () => {
    const text = 'a woman in a 逆光 dress'
    const caret = 'a woman in a 逆光'.length
    const token = caretToken(text, caret, { style: 'natural' })
    const inserted = applyTagInsert(text, token, 'rim_light', { style: 'natural' })
    expect(inserted.text).toBe('a woman in a rim light dress')
    expect(inserted.caret).toBe('a woman in a rim light'.length)
  })

  it('inserts natural phrase at end of text with trailing comma', () => {
    const text = 'a candid portrait, 浅景'
    const token = caretToken(text, text.length, { style: 'natural' })
    const inserted = applyTagInsert(text, token, 'shallow_depth_of_field', { style: 'natural' })
    expect(inserted.text).toBe('a candid portrait, shallow depth of field, ')
  })

  it('splits promptTagTokens with weights preserved', () => {
    const tokens = promptTagTokens('1girl, (serafuku:1.25), black pantyhose')
    expect(tokens.map((t) => ({ tag: t.tag, weight: t.weight }))).toEqual([
      { tag: '1girl', weight: null },
      { tag: 'serafuku', weight: 1.25 },
      { tag: 'black_pantyhose', weight: null },
    ])
  })

  it('wraps nextSuggestionIndex in both directions', () => {
    expect(nextSuggestionIndex(-1, 3, 1)).toBe(0)
    expect(nextSuggestionIndex(2, 3, 1)).toBe(0)
    expect(nextSuggestionIndex(0, 3, -1)).toBe(2)
    expect(nextSuggestionIndex(0, 0, 1)).toBe(-1)
  })
})

describe('tag-lexicon and prompt-linter integration', () => {
  const index = createTagIndex({ rows: SAMPLE_ROWS, pinyin: SAMPLE_PINYIN })

  it('resolves Chinese, pinyin initials, and aliases', () => {
    expect(index.search('黑丝', { limit: 3 })[0]?.tag).toBe('black_pantyhose')
    expect(index.search('hs', { limit: 3 })[0]?.tag).toBe('black_pantyhose')
    expect(index.search('sailor_uniform', { limit: 3 })[0]?.tag).toBe('serafuku')
  })

  it('resolves multi-word English (reordered, gapped, prefix tail) and multi-word Chinese queries', () => {
    expect(index.search('light rim', { limit: 3 })[0]?.tag).toBe('rim_light')
    expect(index.search('shallow field', { limit: 3 })[0]?.tag).toBe('shallow_depth_of_field')
    expect(index.search('black panty', { limit: 3 })[0]?.tag).toBe('black_pantyhose')
    expect(index.search('黑色 连裤袜', { limit: 3 })[0]?.tag).toBe('black_pantyhose')
    expect(index.search('黑丝 袜', { limit: 3 })[0]?.tag).toBe('black_pantyhose')
  })

  it('applies per-query L3 affinity overrides without rebuilding index', () => {
    const base = index.search('light', { limit: 5 })
    const boosted = index.search('light', {
      limit: 5,
      affinity: { strong: { rim_light: 0.98 }, weak: ['score_9'] },
    })
    expect(boosted[0]?.tag).toBe('rim_light')
    expect(boosted[0]?.affinity).toBeGreaterThanOrEqual(0.9)
    expect(base.length).toBeGreaterThan(0)
  })

  it('flags core static lint issues and provides deterministic fixes', () => {
    const issues = lintPrompt({
      text: '1girl, (solo:2.1, 2girls, sailor_uniform, 1girl, serafuku，black_pantyhose',
      style: 'danbooru',
      lexicon: { lookup: index.lookup, search: index.search, describe: index.describe },
    })
    const ids = new Set(issues.map((i) => i.id))
    expect(ids.has('syntax.zh_punctuation')).toBe(true)
    expect(ids.has('syntax.unbalanced_parens')).toBe(true)
    expect(ids.has('weight.out_of_range')).toBe(true)
    expect(ids.has('tag.duplicate')).toBe(true)
    expect(ids.has('tag.conflict')).toBe(true)
    expect(ids.has('tag.alias')).toBe(true)
    expect(issues.every((i) => !i.fix || typeof i.fix.kind === 'string')).toBe(true)
  })

  it('scans natural sentences for L3 weak/strong phrases and avoids false positives on long prose', () => {
    const text =
      'a woman standing by a rainy neon window shot on 35mm film with shallow depth of field and flat color'
    const hits = scanSentencePhrases([{ raw: text, core: text }], {
      strong: { '35mm_film': 0.92, shallow_depth_of_field: 0.9 },
      weak: new Set(['flat_color']),
      maxWords: 4,
    })
    expect(hits.some((h) => h.tag === '35mm_film' && h.kind === 'strong')).toBe(true)
    expect(hits.some((h) => h.tag === 'flat_color' && h.kind === 'weak')).toBe(true)

    const lintInput: Record<string, unknown> = {
      text,
      style: 'natural',
      affinity: { strong: { '35mm_film': 0.92 }, weak: ['flat_color'] },
      lexicon: { lookup: index.lookup, search: index.search, describe: index.describe },
      clipTokens: 162,
    }
    const issues = lintPrompt(lintInput as Parameters<typeof lintPrompt>[0])
    expect(issues.some((i) => i.id === 'model.low_affinity')).toBe(true)
    expect(issues.some((i) => i.id === 'clip.chunk_overflow')).toBe(true)
    expect(issues.some((i) => i.id === 'model.style_mismatch')).toBe(false)
  })
})

describe('L2-A tag-semantic vector index and hybrid fusion', () => {
  it('roundtrips AGTV v1 Int8 binary vector index and recalls top-K accurately', () => {
    const dims = 8
    const vecs = [
      l2Normalize([1, 0, 0, 0, 0, 0, 0, 0]),
      l2Normalize([0, 1, 0, 0, 0, 0, 0, 0]),
      l2Normalize([0.9, 0.43, 0, 0, 0, 0, 0, 0]),
    ]
    const bin = serializeVectorIndex({ dims, vectors: vecs })
    const parsed = parseVectorIndex(bin)
    expect(parsed).not.toBeNull()
    expect(parsed?.count).toBe(3)
    expect(parsed?.dims).toBe(dims)

    const queryVec = vecs[0]!
    const hits = searchVectorIndex(parsed!, queryVec, { limit: 2, minScore: 0.5 })
    expect(hits.map((h) => h.rowIndex)).toEqual([0, 2])
    expect(hits[0]?.score).toBeGreaterThan(0.98)
  })

  it('fuses semantic recall with lexical items and L3 affinity, and falls back when empty', () => {
    const lexical = [{ tag: '1girl', cat: 0, count: 6_000_000, zh: ['少女'] }]
    expect(fuseHybridResults({ lexicalItems: lexical, semanticHits: [], rows: SAMPLE_ROWS })).toEqual(
      lexical,
    )

    const fused = fuseHybridResults({
      lexicalItems: lexical,
      semanticHits: [
        { rowIndex: 5, score: 0.94 }, // rim_light
        { rowIndex: 9, score: 0.92 }, // score_9 (weak)
      ],
      rows: SAMPLE_ROWS,
      affinity: { strong: { rim_light: 0.95 }, weak: ['score_9'] },
      limit: 5,
      style: 'natural',
    })
    expect(fused[0]?.tag).toBe('rim_light')
    expect(fused[0]?.source).toBe('semantic')
    expect(fused.find((i) => i.tag === 'score_9')?.weak).toBe(true)
  })

  it('protects exact L1 matches from being displaced by semantic neighbors', () => {
    const lexical = [
      { tag: 'black_pantyhose', cat: 0, count: 290_000, zh: ['黑丝'], match: 'zhExact' },
    ]
    const fused = fuseHybridResults({
      lexicalItems: lexical,
      semanticHits: [{ rowIndex: 5, score: 0.96 }], // rim_light
      rows: SAMPLE_ROWS,
      limit: 5,
    })
    expect(fused[0]?.tag).toBe('black_pantyhose')
  })

  it('triggers semantic search for Chinese phrases and sparse lexical results, skipping exact dense hits', () => {
    expect(shouldTriggerSemantic('雨夜霓虹街头', [{ tag: 'a' }, { tag: 'b' }, { tag: 'c' }])).toBe(
      true,
    )
    expect(
      shouldTriggerSemantic('黑丝', [
        { tag: 'black_pantyhose', match: 'zhExact' },
        { tag: 'b' },
        { tag: 'c' },
      ]),
    ).toBe(false)
    expect(shouldTriggerSemantic('rainy neon street', [{ tag: 'a' }, { tag: 'b' }, { tag: 'c' }])).toBe(
      true,
    )
    expect(shouldTriggerSemantic('ser', [{ tag: 'a' }, { tag: 'b' }, { tag: 'c' }])).toBe(false)
    expect(shouldTriggerSemantic('ser', [{ tag: 'a' }])).toBe(true)
  })
})

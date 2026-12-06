// L1 提示词智能的纯逻辑测试（不需要浏览器、不需要构建）。
//
// 覆盖：词库索引（联想排序 / 别名 / 模糊拼写）、质检器各条规则与一键修复补丁、
// 输入框光标片段与插入逻辑。这些模块都在 shared / web/logic，可直接 import。
//
// 运行：node test/check-client-prompt-tags.mjs

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  applyLintFix,
  balancedBrackets,
  balanceBrackets,
  lintPrompt,
  lintSeverity,
  scanSentencePhrases,
  splitPromptSegments,
  toEnglishPunctuation,
  WEIGHT_RANGE,
} from '../shared/prompt-linter.js'
import { createTagIndex, normalizeTagKey, pinyinKeysOf } from '../shared/tag-lexicon.js'
import { applyTagInsert, caretToken, promptTagTokens } from '../web/logic/promptTags.js'
import { createCheckRunner } from './helpers/check.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const { check, summary } = createCheckRunner()

const rows = JSON.parse(await readFile(join(ROOT, 'shared/data/tag-lexicon.v1.json'), 'utf8'))
const pinyin = JSON.parse(await readFile(join(ROOT, 'shared/data/pinyin.json'), 'utf8'))
const index = createTagIndex({ rows, pinyin })

await check('词库索引：内置词表规模与中文覆盖达标', async () => {
  assert.ok(index.size >= 29000, `词库过小：${index.size}`)
  const general = rows.filter((row) => row[1] === 0 && row[2] > 0).sort((a, b) => b[2] - a[2])
  const withChinese = (limit) =>
    general.slice(0, limit).filter((row) => Array.isArray(row[3]) && row[3].length > 0).length
  assert.equal(withChinese(200), 200, 'Top 200 标签必须全部有中文译名')
  assert.ok(withChinese(3000) >= 2980, `Top 3000 中文覆盖不足：${withChinese(3000)}`)
})

await check('词库索引：中文 / 拼音 / 英文前缀都能命中标准标签', async () => {
  assert.equal(index.search('水手服', { limit: 1 })[0].tag, 'serafuku')
  const black = index.search('黑丝', { limit: 2 }).map((item) => item.tag)
  assert.ok(
    black.includes('black_thighhighs') || black.includes('black_pantyhose'),
    `黑丝 → ${black}`,
  )
  assert.equal(index.search('heisi', { limit: 1 })[0].tag, 'black_thighhighs')
  assert.equal(index.search('seraf', { limit: 1 })[0].tag, 'serafuku')
  assert.equal(index.search('rim li', { limit: 1 })[0].tag, 'rim_light')
})

await check('词库索引：别名查表优先落到规范主词', async () => {
  const found = index.lookup('sailor_uniform')
  assert.equal(found.match, 'alias')
  assert.equal(found.entry.tag, 'serafuku')
  assert.equal(index.lookup('serafuku').match, 'exact')
})

await check('词库索引：natural 模型把摄影词排在元标签前', async () => {
  const danbooru = index.search('rim', { limit: 12, style: 'danbooru' }).map((item) => item.tag)
  const natural = index.search('rim', { limit: 12, style: 'natural' }).map((item) => item.tag)
  const rank = (list, tag) => list.indexOf(tag)
  assert.equal(natural[0], 'rim_light', `natural 应把 rim_light 顶到第一：${natural.join(',')}`)
  assert.ok(rank(natural, 'rim_light') <= rank(danbooru, 'rim_light'), 'natural 应把摄影词提前')
})

await check('词库索引：单次查询可覆盖 L3 亲和度（切模型不重建索引）', async () => {
  const base = index.search('sailor', { limit: 5 }).map((item) => item.tag)
  const tuned = index.search('sailor', {
    limit: 5,
    affinity: { strong: { sailor_dress: 0.97 }, weak: ['sailor'] },
  })
  assert.equal(tuned[0].tag, 'sailor_dress')
  assert.equal(tuned[0].affinity, 0.97)
  assert.equal(tuned.some((item) => item.tag === 'sailor'), false)
  assert.ok(base.includes('sailor'))
})

await check('词库索引：拼音键生成与标签归一化', async () => {
  assert.deepEqual(pinyinKeysOf('黑丝', pinyin), { full: 'heisi', initials: 'hs' })
  assert.equal(normalizeTagKey('  Long Hair  '), 'long_hair')
  assert.equal(normalizeTagKey('long-hair'), 'long_hair')
})

await check('质检器：括号不配对 / 中文标点 / 权重越界 / 重复 / 冲突', async () => {
  const issues = lintPrompt({ text: 'solo, 2girls, (smile, smile:2.4, 中文，', style: 'danbooru' })
  const ids = new Set(issues.map((issue) => issue.id))
  for (const id of [
    'syntax.unbalanced_parens',
    'syntax.zh_punctuation',
    'weight.out_of_range',
    'tag.duplicate',
    'tag.conflict',
  ]) {
    assert.ok(ids.has(id), `缺少规则 ${id}：${[...ids].join(',')}`)
  }
  assert.equal(lintSeverity(issues), 'error')
})

await check('质检器：括号补全与中文标点替换是一键可用的确定性补丁', async () => {
  assert.equal(balanceBrackets('(a, b, (c)'), '(a, b, (c))')
  assert.equal(balanceBrackets('a) b'), 'a b')
  assert.equal(balancedBrackets('(a) [b]'), true)
  assert.equal(toEnglishPunctuation('水手服，黑丝、逆光：'), '水手服, 黑丝, 逆光: ')
  const issues = lintPrompt({ text: '(a, b，', style: 'danbooru' })
  const paren = issues.find((issue) => issue.id === 'syntax.unbalanced_parens')
  assert.equal(applyLintFix('(a, b，', paren.fix), '(a, b，)')
})

await check('质检器：修复补丁只改目标区域，不覆盖用户后来的编辑', async () => {
  const text = 'solo, (smile:2.4'
  const issues = lintPrompt({ text, style: 'danbooru' })
  const paren = issues.find((issue) => issue.id === 'syntax.unbalanced_parens')
  const weight = issues.find((issue) => issue.id === 'weight.out_of_range')
  // 用户在补丁生成之后又追加了内容：补丁仍只作用于自己的目标位置。
  const later = `${text}, 新增内容`
  assert.equal(applyLintFix(later, weight.fix), 'solo, (smile:1.3, 新增内容')
  assert.equal(applyLintFix(later, paren.fix), `${later})`)
  // 权重片段被用户改掉后，补丁放弃而不是误伤别处。
  assert.equal(applyLintFix('solo, (smile:0.9', weight.fix), 'solo, (smile:0.9')
})

await check('质检器：权重补丁把过高权重钳到安全值', async () => {
  const issues = lintPrompt({ text: 'smile:2.4, tree', style: 'danbooru' })
  const weight = issues.find((issue) => issue.id === 'weight.out_of_range')
  assert.ok(weight)
  assert.equal(applyLintFix('smile:2.4, tree', weight.fix), `smile:${WEIGHT_RANGE.safeMax}, tree`)
})

await check('质检器：别名与拼写只在 danbooru 系启用，natural 长句零误报', async () => {
  const alias = lintPrompt({
    text: 'sailor_uniform, black pantyhose',
    style: 'danbooru',
    lexicon: index,
  })
  assert.ok(alias.some((issue) => issue.id === 'tag.alias'))
  const typo = lintPrompt({ text: 'black_ponyhose', style: 'danbooru', lexicon: index })
  assert.ok(typo.some((issue) => issue.id === 'tag.typo'))
  const natural = lintPrompt({
    text: 'A woman stands in the rain at night, neon reflections on wet asphalt, rim light on her hair, 85mm lens, shallow depth of field.',
    style: 'natural',
    lexicon: index,
  })
  assert.deepEqual(
    natural.map((issue) => issue.id),
    [],
    `natural 不应误报：${natural.map((i) => i.id)}`,
  )
})

await check('质检器：natural 模型贴大段标签串时给出风格错配提示', async () => {
  const issues = lintPrompt({
    text: '1girl, solo, long hair, blue eyes, smile, skirt, school, window',
    style: 'natural',
  })
  assert.ok(issues.some((issue) => issue.id === 'model.style_mismatch'))
})

await check('质检器：natural 模型多逗号自然语言/混合描写不误报风格错配', async () => {
  const issues = lintPrompt({
    text: 'raw candid photo, portrait, two hikers resting on a foggy mountain ridge, one bearded man adjusting a weathered canvas backpack, the other looking out over sunlit pine valleys, crisp morning air, dramatic side shadows accentuating rugged textures, shot on 35mm film, shallow depth of field, natural lighting, photorealistic',
    style: 'natural',
    lexicon: index,
  })
  assert.equal(
    issues.some((issue) => issue.id === 'model.style_mismatch'),
    false,
    `不应把多逗号自然语言描写误判为标签串：${issues.map((i) => i.id).join(',')}`,
  )
})

await check('质检器：LoRA 触发词 / 权重区间 / 风格冲突', async () => {
  const issues = lintPrompt({
    text: 'a girl, smile, photorealistic',
    style: 'danbooru',
    activeLoras: [
      {
        name: 'Anime Style XL',
        triggers: ['anime_style'],
        weight: 0.95,
        weightRange: { min: 0.4, max: 0.8 },
        conflicts: ['photorealistic'],
      },
    ],
  })
  const ids = issues.map((issue) => issue.id)
  assert.ok(ids.includes('lora.missing_trigger'))
  assert.ok(ids.includes('lora.weight_out_of_range'))
  assert.ok(ids.includes('lora.style_conflict'))
  const trigger = issues.find((issue) => issue.id === 'lora.missing_trigger')
  assert.equal(applyLintFix('a girl, smile', trigger.fix), 'a girl, smile, anime_style')
})

await check('Phase 2 §6.1：句内 n-gram 扫描能命中 L3 强 / 弱锚点并给出精确 span', async () => {
  const text = 'a woman in the rain, rim light on her hair, shallow depth of field'
  const issues = lintPrompt({
    text,
    style: 'natural',
    affinity: {
      strong: { 'rim light': 0.96, 'shallow depth of field': 0.93 },
      weak: ['in the rain'],
    },
  })
  const strong = issues.filter((issue) => issue.id === 'model.strong_affinity')
  const weak = issues.filter((issue) => issue.id === 'model.low_affinity')
  assert.deepEqual(strong.map((issue) => issue.phrase).sort(), [
    'rim light',
    'shallow depth of field',
  ])
  assert.equal(weak.length, 1)
  assert.equal(weak[0].phrase, 'in the rain')
  // span 必须精确指向原文，前端才能高亮句内命中位置。
  for (const issue of [...strong, ...weak]) {
    assert.equal(text.slice(issue.span.start, issue.span.end), issue.phrase)
  }
})

await check('Phase 2 §6.1：最长匹配优先，短锚点不再重复命中', async () => {
  const phrases = scanSentencePhrases(
    [{ core: 'shallow depth of field blur', raw: ' shallow depth of field blur', at: 9 }],
    {
      strong: { 'shallow depth of field': 0.93, 'depth of field': 0.9, field: 0.88 },
      weak: new Set(),
    },
  )
  assert.deepEqual(
    phrases.map((item) => item.text),
    ['shallow depth of field'],
  )
})

await check('Phase 2 §6.1：口语写法可一键换成词表规范短语，规范写法不重复提示', async () => {
  const text = 'a woman in the rain, rim light on her hair'
  // 词表键是 `rim_light`，句子里的口语写法 `rim light` 应给出一条可采纳的替换。
  const withFix = lintPrompt({
    text,
    style: 'natural',
    affinity: { strong: { rim_light: 0.96 } },
  }).find((issue) => issue.id === 'model.strong_affinity')
  assert.ok(withFix, '应命中句内强锚点')
  // 已经与规范写法一致时不再给出无意义的补丁。
  assert.equal(withFix.fix, undefined)
})

await check('Phase 2 §6.1：标签串口径不受句内扫描影响', async () => {
  const issues = lintPrompt({
    text: 'rim light, shallow depth of field',
    style: 'danbooru',
    affinity: { strong: { 'rim light': 0.96 }, weak: [] },
  })
  // 标签串里每个片段本身就精确命中，不应再走句内扫描产出重复诊断。
  assert.equal(issues.filter((issue) => issue.id === 'model.strong_affinity').length <= 1, true)
})

await check('质检器：I2V 结构预检（缺运镜 / 静态词过多）', async () => {
  const staticOnly = lintPrompt({
    text: '1girl, solo, masterpiece, best quality, 8k, ultra detailed, beautiful eyes, long hair, blue eyes, smile, school uniform, classroom, sitting, window light',
    style: 'danbooru',
    mediaMode: 'i2v',
  })
  assert.ok(staticOnly.some((issue) => issue.id === 'video.no_motion'))
  assert.ok(staticOnly.some((issue) => issue.id === 'video.static_heavy'))
  const moving = lintPrompt({
    text: 'the girl turns and walks away, camera dollies in',
    style: 'natural',
    mediaMode: 'i2v',
  })
  assert.deepEqual(
    moving.map((issue) => issue.id),
    [],
  )
})

await check('质检器：L3 弱响应词提示与强响应词标注', async () => {
  const weak = lintPrompt({
    text: 'score_9, solo',
    style: 'danbooru',
    affinity: { weak: ['score_9'], strong: { solo: 0.92 } },
  })
  assert.ok(weak.some((issue) => issue.id === 'model.low_affinity'))
  assert.ok(weak.some((issue) => issue.id === 'model.strong_affinity'))
})

await check('质检器：空文本不产生任何诊断', async () => {
  assert.deepEqual(lintPrompt({ text: '   ' }), [])
})

await check('输入框：光标片段只取当前逗号区间', async () => {
  const text = '1girl, black, seraf'
  const token = caretToken(text, text.length)
  assert.equal(token.query, 'seraf')
  assert.equal(token.start, 14)
  assert.equal(caretToken('(smile:1.2', 11), null, '权重语法里不应触发联想')
})

await check('输入框：插入候选替换当前片段并补逗号', async () => {
  const text = '1girl, black, seraf'
  const inserted = applyTagInsert(text, caretToken(text, text.length), 'serafuku')
  assert.equal(inserted.text, '1girl, black, serafuku, ')
  assert.equal(inserted.caret, inserted.text.length)
  const natural = applyTagInsert('1girl, rim li', caretToken('1girl, rim li', 12), 'rim_light', {
    style: 'natural',
  })
  assert.equal(natural.text, '1girl, rim light, ')
})

await check('输入框：已输入标签切分保留权重', async () => {
  const tokens = promptTagTokens('1girl, (smile:1.2), black_thighhighs')
  assert.deepEqual(
    tokens.map((token) => token.tag),
    ['1girl', 'smile', 'black_thighhighs'],
  )
  assert.equal(tokens[1].weight, 1.2)
})

await check('输入框：natural 模型按词边界取片段，写英文句子也能联想', async () => {
  const text = 'a woman stands in the rain, looking at rim li'
  const token = caretToken(text, text.length, { style: 'natural' })
  assert.equal(token.query, 'li')
  assert.equal(token.natural, true)
  // 标签串模式下同一光标会取到整段，这是有意的口径差异。
  assert.equal(caretToken(text, text.length).query, 'looking at rim li')
})

await check('输入框：natural 句中插入不切断句子', async () => {
  const text = 'a woman in a camera dress'
  const caret = text.indexOf(' dress')
  const inserted = applyTagInsert(
    text,
    caretToken(text, caret, { style: 'natural' }),
    'rim_light',
    {
      style: 'natural',
    },
  )
  // 光标所在词 `camera` 被替换为 `rim light`，句子其余部分原样保留。
  assert.equal(inserted.text, 'a woman in a rim light dress')
  assert.equal(inserted.caret, 'a woman in a rim light'.length)
})

await check('提示词切分：括号内的逗号不当作片段边界', async () => {
  const segments = splitPromptSegments('(a, b), c')
  assert.deepEqual(
    segments.map((segment) => segment.text),
    ['(a, b)', ' c'],
  )
})

summary()

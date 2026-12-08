#!/usr/bin/env node
/**
 * 算法与数据结构性能优化等价性与回归测试（对应 docs/plans/ALGORITHMIC_100X_PERFORMANCE_PLAN.md §4.2）。
 */

import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

import { serializeWithinBudget } from '../server/chat-store.js'
import { WorkspaceDb } from '../server/db/workspace-db.ts'
import { QueueStore } from '../server/jobs/store.js'
import { CHAT_HISTORY } from '../shared/contract.js'
import { editDistance, lintPrompt, typoSuggestion } from '../shared/prompt-linter.js'
import { createTagIndex } from '../shared/tag-lexicon.js'
import { buildLineage } from '../web/logic/lineage.js'
import { createCheckRunner } from './helpers/check.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const { check, summary } = createCheckRunner()

await check('Track A：词库中文中缀、SymSpell 拼写纠错、空串与特殊字符边界', () => {
  const rows = JSON.parse(readFileSync(join(ROOT, 'shared/data/tag-lexicon.v1.json'), 'utf8'))
  const pinyin = JSON.parse(readFileSync(join(ROOT, 'shared/data/pinyin.json'), 'utf8'))
  const index = createTagIndex({ rows, pinyin })

  assert.deepEqual(index.search(''), [])
  assert.deepEqual(index.search('   '), [])
  assert.ok(index.search('^_^', { limit: 5 }).length > 0)

  // 中文中缀命中（通过 2-gram 倒排桶）
  const zhHits = index.search('水手服', { limit: 10 })
  assert.ok(zhHits.length > 0, '中文查询应返回结果')
  assert.ok(zhHits.some((h) => h.zh.some((z) => z.includes('水手服'))))

  // SymSpell 纠错 + Myers 位并行编辑距离
  assert.equal(editDistance('masterpiece', 'mastepiece', 2), 1)
  assert.equal(editDistance('smiling', 'smlinig', 2), 2)
  assert.equal(editDistance('abc', 'abcdef', 2), 3)

  const typo1 = typoSuggestion(index, 'long_har')
  assert.equal(typo1?.tag, 'long_hair')
  const typo2 = typoSuggestion(index, 'blue_eys')
  assert.equal(typo2?.tag, 'blue_eyes')

  const issues = lintPrompt({ text: 'long_har, 1girl, blue_eys', style: 'danbooru', lexicon: index })
  assert.ok(issues.some((i) => i.id === 'tag.typo' && i.fix?.to === 'long_hair'))
})

await check('Track C：schema_version 1 → 2 无损升级、FTS5 中英文检索与含环深树遍历', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aigc-track-c-test-'))
  try {
    // 1) 手动构造一个 v1 数据库（无 works_fts 虚表）
    const metaDir = join(dir, '.aigc-studio')
    mkdirSync(metaDir, { recursive: true })
    const dbFile = join(metaDir, 'studio.db')
    const raw = new DatabaseSync(dbFile)
    raw.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '1');
      CREATE TABLE works (
        id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, job_id TEXT, media_type TEXT NOT NULL DEFAULT 'image',
        width INTEGER, height INTEGER, preset_id TEXT, provider TEXT, device TEXT,
        prompt TEXT NOT NULL DEFAULT '', seed TEXT, params_json TEXT, meta_json TEXT,
        favorite INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT
      );
      INSERT INTO works (id, path, prompt, created_at, updated_at)
      VALUES ('w1', 'out/v1_a.png', 'cyberpunk neon rain girl', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
             ('w2', 'out/v1_b.png', '赛博朋克 霓虹雨夜 少女', '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z');
    `)
    raw.close()

    // 2) 用 WorkspaceDb 打开应自动无损升级至 v2 并重建 FTS5 索引
    const db = new WorkspaceDb({ workspaceDir: dir })
    const enRes = db.listWorks({ search: 'cyberpunk' })
    assert.equal(enRes.total, 1)
    assert.equal(enRes.items[0].path, 'out/v1_a.png')

    const zhRes = db.listWorks({ search: '霓虹雨夜' })
    assert.equal(zhRes.total, 1)
    assert.equal(zhRes.items[0].path, 'out/v1_b.png')

    // < 3 字符回落 LIKE 检索
    const shortRes = db.listWorks({ search: '少女' })
    assert.equal(shortRes.total, 1)

    // 3) 深树 + 环路防死循环测试
    for (let i = 0; i < 15; i += 1) {
      db.addLineageEdge(`out/n${i}.png`, `out/n${i + 1}.png`, 'iterate')
    }
    const deep = db.getLineageTree('out/n15.png')
    assert.equal(deep.root, 'out/n0.png')
    assert.equal(deep.edges.length, 15)

    // 人为制造环路：c0 -> c1 -> c2 -> c0
    db.addLineageEdge('out/c0.png', 'out/c1.png', 'iterate')
    db.addLineageEdge('out/c1.png', 'out/c2.png', 'iterate')
    db.addLineageEdge('out/c2.png', 'out/c0.png', 'iterate')
    const cyclic = db.getLineageTree('out/c1.png')
    assert.ok(cyclic.root.startsWith('out/c'))
    assert.ok(cyclic.edges.length <= 3)

    db.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

await check('Track D & E：5000 节点谱系树与 200 超限消息预算裁剪正确性', async () => {
  const items = []
  let ts = 1700000000000
  for (let t = 0; t < 250; t += 1) {
    let parent = ''
    for (let d = 0; d < 20; d += 1) {
      const path = `out/t${t}_d${d}.png`
      items.push({
        id: `it_${t}_${d}`,
        createdAt: new Date(ts).toISOString(),
        sourceImage: parent || undefined,
        images: [{ path, file: `t${t}_d${d}.png`, width: 512, height: 512 }],
      })
      parent = path
      ts += 1000
    }
  }
  const lin = buildLineage({ items, pendingJobs: [] })
  assert.equal(lin.nodes.length, 5000)
  assert.equal(lin.roots.length, 250)
  assert.equal(lin.byPath['out/t0_d19.png'].rootPath, 'out/t0_d0.png')
  assert.equal(lin.byPath['out/t0_d19.png'].depth, 19)

  const payload = '超预算裁剪验证文本-ABC-123。'.repeat(80)
  const messages = Array.from({ length: 200 }, (_, i) => ({
    id: `m_${i}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `[${i}] ${payload}`,
  }))
  const fitted = serializeWithinBudget(messages)
  assert.ok(fitted.messages.length > 0 && fitted.messages.length < 200)
  assert.ok(Buffer.byteLength(fitted.text, 'utf8') <= CHAT_HISTORY.maxBytes)
  assert.equal(fitted.messages[fitted.messages.length - 1].id, 'm_199')
  const parsed = JSON.parse(fitted.text)
  assert.equal(parsed.version, CHAT_HISTORY.version)
  assert.equal(parsed.messages.length, fitted.messages.length)

  // QueueStore 持久化 + blob 剥离往返校验
  const dir = await mkdtemp(join(tmpdir(), 'aigc-track-e-test-'))
  try {
    const store = new QueueStore(dir)
    const b64 = Buffer.from('hello-png-bytes').toString('base64')
    store.flush({
      pending: 1,
      paused: false,
      affinityBatching: true,
      jobs: [
        { id: 'j_000001', status: 'queued', params: { prompt: 'active', imageB64: `data:image/png;base64,${b64}` } },
        { id: 'j_000002', status: 'done', params: { prompt: 'done', imageB64: `data:image/png;base64,${b64}` } },
      ],
    })
    const loaded = store.load()
    assert.equal(loaded.jobs.length, 2)
    assert.equal(loaded.jobs[0].params.imageB64, `data:image/png;base64,${b64}`)
    assert.equal(loaded.jobs[1].params.imageB64, null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

summary()

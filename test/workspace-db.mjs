#!/usr/bin/env node
/**
 * Wave 2 数据层与无损迁移器测试（node:sqlite WAL + 同步盘防损坏 + v0.19/v0.20 自动迁移）。
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { migrateLegacyWorkspace } from '../server/db/migrate-legacy.ts'
import { isCloudSyncedOrNetworkPath, resolveWorkspaceDbPath } from '../server/db/schema.ts'
import { WorkspaceDb } from '../server/db/workspace-db.ts'
import { createCheckRunner } from './helpers/check.mjs'

const { check, summary } = createCheckRunner()

const tempRoot = await mkdtemp(join(tmpdir(), 'aigc-sqlite-test-'))

try {
  await check('同步盘与 UNC 网络路径检测，自动映射至 <dataDir>/workspace-indexes/', () => {
    assert.equal(isCloudSyncedOrNetworkPath('C:\\Users\\demo\\OneDrive\\AIGC'), true)
    assert.equal(isCloudSyncedOrNetworkPath('D:\\Dropbox\\ArtStudio'), true)
    assert.equal(isCloudSyncedOrNetworkPath('\\\\nas-server\\share\\studio'), true)
    assert.equal(isCloudSyncedOrNetworkPath('D:\\Projects\\aigc-local'), false)

    const mapped = resolveWorkspaceDbPath({
      workspaceDir: 'C:\\Users\\demo\\OneDrive\\AIGC',
      dataDir: join(tempRoot, 'app-data'),
    })
    assert.equal(mapped.externalIndex, true)
    assert.equal(mapped.reason, 'cloud_sync_or_network_path')
    assert.ok(mapped.dbPath.includes('workspace-indexes'))
  })

  await check('WorkspaceDb：WAL 模式、CRUD、分页筛选、收藏、软删除、版本树与合集', () => {
    const ws = join(tempRoot, 'ws-crud')
    const db = new WorkspaceDb({ workspaceDir: ws, dataDir: join(tempRoot, 'app-data') })
    try {
      assert.equal(db.journalMode, 'wal')
      assert.equal(db.externalIndex, false)

      db.transaction(() => {
        db.upsertWork({
          id: 'outputs/j1/01.png',
          path: 'outputs/j1/01.png',
          jobId: 'j1',
          presetId: 'sdxl-lightning',
          prompt: 'cyberpunk rainy street',
          width: 1024,
          height: 1024,
          createdAt: '2026-12-01T10:00:00.000Z',
        })
        db.upsertWork({
          id: 'outputs/j2/01.png',
          path: 'outputs/j2/01.png',
          jobId: 'j2',
          presetId: 'flux-schnell',
          prompt: 'minimalist oak desk lamp',
          width: 1024,
          height: 1024,
          createdAt: '2026-12-01T11:00:00.000Z',
        })
        db.upsertWork({
          id: 'outputs/j3/01.png',
          path: 'outputs/j3/01.png',
          jobId: 'j3',
          presetId: 'sdxl-lightning',
          prompt: 'cyberpunk rainy street upscaled',
          createdAt: '2026-12-01T12:00:00.000Z',
        })
        db.addLineageEdge('outputs/j1/01.png', 'outputs/j3/01.png', 'upscale')
      })

      assert.equal(db.setFavorite('outputs/j2/01.png', true), true)
      assert.deepEqual(db.listFavoritePaths(), ['outputs/j2/01.png'])

      const all = db.listWorks({ limit: 10 })
      assert.equal(all.total, 3)
      assert.equal(all.items[0].path, 'outputs/j3/01.png')

      const byPreset = db.listWorks({ presetId: 'sdxl-lightning' })
      assert.equal(byPreset.total, 2)

      const bySearch = db.listWorks({ search: 'oak desk' })
      assert.equal(bySearch.total, 1)
      assert.equal(bySearch.items[0].path, 'outputs/j2/01.png')

      const tree = db.getLineageTree('outputs/j3/01.png')
      assert.equal(tree.root, 'outputs/j1/01.png')
      assert.equal(tree.edges.length, 1)
      assert.equal(tree.edges[0].relationType, 'upscale')

      db.upsertCollection({
        id: 'col-1',
        name: '精选概念',
        paths: ['outputs/j1/01.png', 'outputs/j2/01.png'],
        createdAt: '2026-12-01T12:00:00.000Z',
        updatedAt: '2026-12-01T12:00:00.000Z',
      })
      assert.equal(db.listCollections().length, 1)
      assert.equal(db.listCollections()[0].paths.length, 2)

      assert.equal(db.softDeleteWorks(['outputs/j1/01.png']), 1)
      assert.equal(db.listWorks().total, 2)
    } finally {
      db.close()
    }
  })

  await check('无损迁移器：v0.20.0 旧工作区（含损坏 JSON 容错）单事务导入 + 只读备份 + 幂等', () => {
    const ws = join(tempRoot, 'ws-legacy')
    const metaDir = join(ws, '.aigc-studio')
    const out1 = join(ws, 'outputs', '20261201-job1')
    const out2 = join(ws, 'outputs', '20261201-job2')
    const outBad = join(ws, 'outputs', '20261201-corrupt')
    mkdirSync(metaDir, { recursive: true })
    mkdirSync(out1, { recursive: true })
    mkdirSync(out2, { recursive: true })
    mkdirSync(outBad, { recursive: true })

    writeFileSync(join(out1, '01.png'), 'fake-png-bytes')
    writeFileSync(
      join(out1, 'meta.json'),
      JSON.stringify({
        jobId: 'job1',
        presetId: 'sdxl-lightning',
        provider: 'local-gpu',
        prompt: 'forest temple at dawn',
        finishedAt: '2026-12-01T08:00:00.000Z',
        images: [{ file: '01.png', width: 1024, height: 1024, seed: 101 }],
      }),
    )
    writeFileSync(join(out2, '01.png'), 'fake-png-bytes-2')
    writeFileSync(
      join(out2, 'meta.json'),
      JSON.stringify({
        jobId: 'job2',
        tool: 'inpaint',
        parentPath: 'outputs/20261201-job1/01.png',
        presetId: 'sdxl-lightning',
        prompt: 'forest temple with glowing lanterns',
        finishedAt: '2026-12-01T09:00:00.000Z',
        images: [{ path: 'outputs/20261201-job2/01.png', width: 1024, height: 1024, seed: 202 }],
      }),
    )
    // 故意放一个损坏的 meta.json，验证容错不中断
    writeFileSync(join(outBad, 'meta.json'), '{broken json')

    writeFileSync(
      join(metaDir, 'library.json'),
      JSON.stringify({
        favorites: ['outputs/20261201-job2/01.png'],
        deleted: [],
        collections: [{ id: 'c1', name: '古寺系列', paths: ['outputs/20261201-job1/01.png'] }],
      }),
    )
    writeFileSync(
      join(metaDir, 'chat.json'),
      JSON.stringify({
        version: 1,
        messages: [
          { id: 'm1', role: 'user', text: '画一座森林古寺' },
          { id: 'm2', role: 'assistant', text: '已生成' },
        ],
      }),
    )
    writeFileSync(join(metaDir, 'settings.json'), JSON.stringify({ provider: 'local-gpu' }))

    const db = new WorkspaceDb({ workspaceDir: ws, dataDir: join(tempRoot, 'app-data') })
    try {
      const report = migrateLegacyWorkspace(db)
      assert.equal(report.migrated, true)
      assert.equal(report.worksImported, 2)
      assert.equal(report.edgesImported, 1)
      assert.equal(report.favoritesApplied, 1)
      assert.equal(report.collectionsImported, 1)
      assert.equal(report.chatMessagesImported, 2)
      assert.equal(report.settingsImported, true)
      assert.equal(report.warnings.length, 1, '损坏的 meta.json 应记入 warnings 而不中断迁移')

      // 验证旧 JSON 已移入只读备份，原 outputs 资产原封不动
      assert.equal(existsSync(join(metaDir, 'library.json')), false)
      assert.equal(existsSync(join(metaDir, 'legacy-backup', 'pre-sqlite', 'library.json')), true)
      assert.equal(existsSync(join(metaDir, 'legacy-backup', 'pre-sqlite', 'chat.json')), true)
      assert.equal(existsSync(join(metaDir, 'legacy-backup', 'pre-sqlite', 'settings.json')), true)
      assert.equal(existsSync(join(out1, '01.png')), true)

      // 验证版本树、收藏、软删除记录与对话（模拟 GET /api/library 读库口径）
      const tree = db.getLineageTree('outputs/20261201-job2/01.png')
      assert.equal(tree.root, 'outputs/20261201-job1/01.png')
      assert.equal(tree.edges[0].relationType, 'inpaint')
      assert.deepEqual(db.listFavoritePaths(), ['outputs/20261201-job2/01.png'])
      assert.equal(db.listCollections().length, 1)
      assert.equal(db.listCollections()[0].name, '古寺系列')
      assert.deepEqual(db.listDeletedRecords(), [])
      assert.equal(db.getChatMessages().length, 2)
      assert.deepEqual(db.getKv('workspace_settings'), { provider: 'local-gpu' })

      // 验证幂等：第二次调用直接跳过
      const second = migrateLegacyWorkspace(db)
      assert.equal(second.migrated, false)
      assert.equal(second.skippedReason, 'already_migrated')
    } finally {
      db.close()
    }
  })

  await check('空工作区迁移快速跳过并标记已迁移', () => {
    const ws = join(tempRoot, 'ws-empty')
    mkdirSync(ws, { recursive: true })
    const db = new WorkspaceDb({ workspaceDir: ws })
    try {
      const report = migrateLegacyWorkspace(db)
      assert.equal(report.migrated, false)
      assert.equal(report.skippedReason, 'empty_workspace')
    } finally {
      db.close()
    }
  })
} finally {
  await rm(tempRoot, { recursive: true, force: true }).catch(() => {})
}

summary()

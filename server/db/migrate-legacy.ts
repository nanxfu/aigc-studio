/**
 * v0.19.x / v0.20.0 工作区无损自动迁移器（Wave 2.4）。
 *
 * 红线保证：
 * 1. 单事务原子导入所有 outputs/*\/meta.json、library.json、chat.json、settings.json；
 * 2. 单条 JSON 损坏时记录 warning 跳过，不中断整库迁移；
 * 3. 事务提交成功后，仅把 .aigc-studio/ 下的旧 JSON 移入 `.aigc-studio/legacy-backup/pre-sqlite/`，
 *    绝不直接删除，绝不移动 outputs/ 下的图片、视频与 3D 资产；
 * 4. 幂等：通过 `kv_state['legacy_migrated_at']` 标记，重复调用直接跳过。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from 'node:fs'
import { join, posix } from 'node:path'

import type { WorkspaceDb } from './workspace-db.ts'

export interface LegacyMigrationReport {
  migrated: boolean
  skippedReason?: string
  worksImported: number
  edgesImported: number
  favoritesApplied: number
  deletedApplied: number
  collectionsImported: number
  chatMessagesImported: number
  settingsImported: boolean
  backedUpFiles: string[]
  warnings: string[]
  durationMs: number
}

function readJsonSafe(filePath: string, warnings: string[]): any {
  if (!existsSync(filePath)) return null
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch (error) {
    warnings.push(`跳过损坏 JSON：${filePath} (${String((error as Error)?.message || error)})`)
    return null
  }
}

function normalizePath(p: unknown): string {
  return typeof p === 'string' ? p.trim().replace(/\\/g, '/') : ''
}

function inferRelationType(meta: any): string {
  const tool = typeof meta?.tool === 'string' ? meta.tool : ''
  if (tool === 'inpaint' || tool === 'img2img' || tool === 'outpaint') return tool
  if (tool === 'upscale' || tool === 'hires-fix') return 'upscale'
  if (meta?.workshop === true || typeof meta?.workshopTool === 'string') return 'workshop'
  return 'iterate'
}

export function migrateLegacyWorkspace(db: WorkspaceDb): LegacyMigrationReport {
  const startedAt = performance.now()
  const warnings: string[] = []
  const backedUpFiles: string[] = []

  if (db.getKv('legacy_migrated_at')) {
    return {
      migrated: false,
      skippedReason: 'already_migrated',
      worksImported: 0,
      edgesImported: 0,
      favoritesApplied: 0,
      deletedApplied: 0,
      collectionsImported: 0,
      chatMessagesImported: 0,
      settingsImported: false,
      backedUpFiles,
      warnings,
      durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
    }
  }

  const metaDir = join(db.workspaceDir, '.aigc-studio')
  const outputsDir = join(db.workspaceDir, 'outputs')
  const legacyFiles = {
    library: join(metaDir, 'library.json'),
    chat: join(metaDir, 'chat.json'),
    settings: join(metaDir, 'settings.json'),
  }

  const hasOutputs = existsSync(outputsDir)
  const hasAnyJson =
    existsSync(legacyFiles.library) || existsSync(legacyFiles.chat) || existsSync(legacyFiles.settings)

  if (!hasOutputs && !hasAnyJson) {
    db.setKv('legacy_migrated_at', new Date().toISOString())
    return {
      migrated: false,
      skippedReason: 'empty_workspace',
      worksImported: 0,
      edgesImported: 0,
      favoritesApplied: 0,
      deletedApplied: 0,
      collectionsImported: 0,
      chatMessagesImported: 0,
      settingsImported: false,
      backedUpFiles,
      warnings,
      durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
    }
  }

  // 1. 读取旧版文件（事务外读盘，避免长持锁）
  const libraryData = readJsonSafe(legacyFiles.library, warnings)
  const chatData = readJsonSafe(legacyFiles.chat, warnings)
  const settingsData = readJsonSafe(legacyFiles.settings, warnings)

  const parsedMetas: Array<{ dirName: string; meta: any }> = []
  if (hasOutputs) {
    let entries: string[] = []
    try {
      entries = readdirSync(outputsDir)
    } catch (error) {
      warnings.push(`扫描 outputs/ 失败：${String((error as Error)?.message || error)}`)
    }
    for (const dirName of entries) {
      const metaPath = join(outputsDir, dirName, 'meta.json')
      if (!existsSync(metaPath)) continue
      const meta = readJsonSafe(metaPath, warnings)
      if (meta && typeof meta === 'object') {
        parsedMetas.push({ dirName, meta })
      }
    }
  }

  const favoriteSet = new Set<string>(
    Array.isArray(libraryData?.favorites) ? libraryData.favorites.map(normalizePath).filter(Boolean) : [],
  )
  const deletedMap = new Map<string, string>()
  if (Array.isArray(libraryData?.deleted)) {
    for (const item of libraryData.deleted) {
      const p = typeof item === 'string' ? normalizePath(item) : normalizePath(item?.path)
      if (!p) continue
      deletedMap.set(p, typeof item?.at === 'string' ? item.at : new Date().toISOString())
    }
  }

  let worksImported = 0
  let edgesImported = 0
  let favoritesApplied = 0
  let deletedApplied = 0
  let collectionsImported = 0
  let chatMessagesImported = 0
  let settingsImported = false

  // 2. 单事务原子写入 SQLite
  db.transaction(() => {
    for (const { dirName, meta } of parsedMetas) {
      const images = Array.isArray(meta.images) ? meta.images : []
      const createdAt =
        (typeof meta.finishedAt === 'string' && meta.finishedAt) ||
        (typeof meta.createdAt === 'string' && meta.createdAt) ||
        new Date().toISOString()
      const parentPath =
        normalizePath(meta.parentPath) ||
        normalizePath(meta.sourceImage) ||
        normalizePath(meta.params?.parentPath) ||
        normalizePath(meta.params?.reference?.sourcePath)
      const relationType = inferRelationType(meta)

      for (let i = 0; i < images.length; i += 1) {
        const img = images[i]
        if (!img || typeof img !== 'object') continue
        const relPath =
          normalizePath(img.path) ||
          (typeof img.file === 'string' && img.file ? posix.join('outputs', dirName, img.file) : '')
        if (!relPath) continue

        const isFav = favoriteSet.has(relPath)
        const deletedAt = deletedMap.get(relPath) ?? null
        db.upsertWork({
          id: relPath,
          path: relPath,
          jobId: typeof meta.jobId === 'string' ? meta.jobId : dirName,
          mediaType: typeof img.mediaType === 'string' ? img.mediaType : typeof meta.mediaType === 'string' ? meta.mediaType : 'image',
          width: Number.isFinite(Number(img.width ?? meta.params?.width)) ? Number(img.width ?? meta.params?.width) : null,
          height: Number.isFinite(Number(img.height ?? meta.params?.height)) ? Number(img.height ?? meta.params?.height) : null,
          presetId: typeof meta.presetId === 'string' ? meta.presetId : typeof meta.params?.presetId === 'string' ? meta.params.presetId : null,
          provider: typeof meta.provider === 'string' ? meta.provider : null,
          device: typeof meta.device === 'string' ? meta.device : null,
          prompt: typeof meta.prompt === 'string' ? meta.prompt : typeof meta.params?.prompt === 'string' ? meta.params.prompt : '',
          seed: img.seed != null ? String(img.seed) : meta.params?.seed != null ? String(meta.params.seed) : null,
          params: meta.params && typeof meta.params === 'object' ? meta.params : null,
          meta,
          favorite: isFav,
          createdAt,
          updatedAt: createdAt,
          deletedAt,
        })
        worksImported += 1
        if (isFav) favoritesApplied += 1
        if (deletedAt) deletedApplied += 1

        if (parentPath && parentPath !== relPath) {
          db.addLineageEdge(parentPath, relPath, relationType, createdAt)
          edgesImported += 1
        }
      }
    }

    if (Array.isArray(libraryData?.collections)) {
      for (const col of libraryData.collections) {
        if (!col || typeof col !== 'object' || typeof col.id !== 'string' || typeof col.name !== 'string') continue
        db.upsertCollection({
          id: col.id,
          name: col.name,
          paths: Array.isArray(col.paths) ? col.paths.map(normalizePath).filter(Boolean) : [],
          createdAt: typeof col.createdAt === 'string' ? col.createdAt : new Date().toISOString(),
          updatedAt: typeof col.updatedAt === 'string' ? col.updatedAt : new Date().toISOString(),
        })
        collectionsImported += 1
      }
    }

    const messages = Array.isArray(chatData?.messages) ? chatData.messages : Array.isArray(chatData) ? chatData : []
    if (messages.length > 0) {
      db.replaceChatMessages(messages, 'default')
      chatMessagesImported = messages.length
    }

    if (settingsData && typeof settingsData === 'object') {
      db.setKv('workspace_settings', settingsData)
      settingsImported = true
    }

    db.setKv('legacy_migrated_at', new Date().toISOString())
  })

  // 3. 事务提交成功后，将 .aigc-studio/ 下的旧 JSON 移入只读备份目录（绝不删除）
  const backupDir = join(metaDir, 'legacy-backup', 'pre-sqlite')
  for (const [name, srcPath] of Object.entries(legacyFiles)) {
    if (!existsSync(srcPath)) continue
    try {
      mkdirSync(backupDir, { recursive: true })
      const destPath = join(backupDir, `${name}.json`)
      renameSync(srcPath, destPath)
      backedUpFiles.push(`${name}.json`)
    } catch (error) {
      warnings.push(`备份旧文件 ${name}.json 失败（原文件保留）：${String((error as Error)?.message || error)}`)
    }
  }

  return {
    migrated: true,
    worksImported,
    edgesImported,
    favoritesApplied,
    deletedApplied,
    collectionsImported,
    chatMessagesImported,
    settingsImported,
    backedUpFiles,
    warnings,
    durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
  }
}

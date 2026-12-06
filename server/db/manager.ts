/**
 * 工作区 SQLite 生命周期管理器（Wave 2.3/2.4）。
 *
 * 负责维护当前工作区的 `WorkspaceDb` 实例，并在首次打开旧工作区或工作区热切换时
 * 原子完成「关闭旧库 → 打开新库 → 自动执行 v0.19/v0.20 无损迁移」。
 */

import { resolve } from 'node:path'

import { type LegacyMigrationReport, migrateLegacyWorkspace } from './migrate-legacy.ts'
import { WorkspaceDb } from './workspace-db.ts'

export interface WorkspaceDbManagerOptions {
  dataDir?: string
  logger?: { info?: (msg: string) => void; warn?: (msg: string) => void }
}

export class WorkspaceDbManager {
  private readonly dataDir?: string
  private readonly logger?: { info?: (msg: string) => void; warn?: (msg: string) => void }
  private activeDb: WorkspaceDb | null = null
  private activeDir = ''
  private lastMigration: LegacyMigrationReport | null = null

  constructor(options: WorkspaceDbManagerOptions = {}) {
    this.dataDir = options.dataDir
    this.logger = options.logger
  }

  open(workspaceDir: string): { db: WorkspaceDb; migration: LegacyMigrationReport } {
    const absDir = resolve(workspaceDir)
    if (this.activeDb && this.activeDb.isOpen && this.activeDir === absDir) {
      return {
        db: this.activeDb,
        migration: this.lastMigration ?? {
          migrated: false,
          skippedReason: 'already_open',
          worksImported: 0,
          edgesImported: 0,
          favoritesApplied: 0,
          deletedApplied: 0,
          collectionsImported: 0,
          chatMessagesImported: 0,
          settingsImported: false,
          backedUpFiles: [],
          warnings: [],
          durationMs: 0,
        },
      }
    }

    this.close()
    const db = new WorkspaceDb({ workspaceDir: absDir, dataDir: this.dataDir })
    const migration = migrateLegacyWorkspace(db)
    this.activeDb = db
    this.activeDir = absDir
    this.lastMigration = migration

    if (migration.migrated) {
      this.logger?.info?.(
        `workspace_db_migrated dir=${absDir} works=${migration.worksImported} edges=${migration.edgesImported} ` +
          `favs=${migration.favoritesApplied} cols=${migration.collectionsImported} ` +
          `chat=${migration.chatMessagesImported} durationMs=${migration.durationMs} ` +
          `externalIndex=${db.externalIndex}`,
      )
      for (const warning of migration.warnings) {
        this.logger?.warn?.(`workspace_db_migration_warn ${warning}`)
      }
    }
    return { db, migration }
  }

  switchWorkspace(nextWorkspaceDir: string): { db: WorkspaceDb; migration: LegacyMigrationReport } {
    return this.open(nextWorkspaceDir)
  }

  current(): WorkspaceDb | null {
    return this.activeDb && this.activeDb.isOpen ? this.activeDb : null
  }

  get currentDir(): string {
    return this.activeDir
  }

  get migrationReport(): LegacyMigrationReport | null {
    return this.lastMigration
  }

  close(): void {
    if (this.activeDb) {
      try {
        this.activeDb.close()
      } catch {}
      this.activeDb = null
      this.activeDir = ''
    }
  }
}

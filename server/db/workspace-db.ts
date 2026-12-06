/**
 * 工作区事务型数据库封装（基于 Node 22+ / Electron 44 内置 `node:sqlite`）。
 *
 * - 默认开启 WAL + NORMAL synchronous + foreign_keys + busy_timeout；
 * - 若工作区位于云同步盘/SMB 或开启 WAL 失败，自动回退至 `<dataDir>/workspace-indexes/<hash>.db`；
 * - 所有批量读写与旧工作区迁移均可包在 `transaction(() => ...)` 单事务内执行。
 */

import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { resolveWorkspaceDbPath, WORKSPACE_DB_SCHEMA_VERSION, WORKSPACE_SCHEMA_DDL } from './schema.ts'

export interface WorkRecord {
  id: string
  path: string
  jobId?: string | null
  mediaType?: string
  width?: number | null
  height?: number | null
  presetId?: string | null
  provider?: string | null
  device?: string | null
  prompt?: string
  seed?: string | null
  params?: Record<string, unknown> | null
  meta?: Record<string, unknown> | null
  favorite?: boolean
  createdAt?: string
  updatedAt?: string
  deletedAt?: string | null
}

export interface ListWorksQuery {
  limit?: number
  offset?: number
  favoriteOnly?: boolean
  presetId?: string
  search?: string
  includeDeleted?: boolean
}

export interface CollectionRecord {
  id: string
  name: string
  paths: string[]
  createdAt: string
  updatedAt: string
}

export interface JobRecord {
  id: string
  tool?: string
  status: string
  presetId?: string | null
  provider?: string | null
  seconds?: number | null
  errorCode?: string | null
  errorMessage?: string | null
  payload?: Record<string, unknown> | null
  createdAt?: string
  finishedAt?: string | null
}

function nowIso(): string {
  return new Date().toISOString()
}

function normalizeWorkPath(p: string): string {
  return String(p || '')
    .trim()
    .replace(/\\/g, '/')
}

function openSqliteWithWal(dbPath: string): { db: DatabaseSync; journalMode: string } {
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA busy_timeout = 5000;')
  db.exec('PRAGMA foreign_keys = ON;')
  const row = db.prepare('PRAGMA journal_mode = WAL;').get() as { journal_mode?: string } | undefined
  const journalMode = String(row?.journal_mode || '').toLowerCase()
  db.exec('PRAGMA synchronous = NORMAL;')
  db.exec('PRAGMA temp_store = MEMORY;')
  return { db, journalMode }
}

export class WorkspaceDb {
  readonly workspaceDir: string
  readonly dbPath: string
  readonly externalIndex: boolean
  readonly externalReason: string | null
  readonly journalMode: string
  private readonly db: DatabaseSync
  private closed = false
  private txDepth = 0
  private readonly stmtLineageTree: ReturnType<DatabaseSync['prepare']>
  private readonly stmtListCollections: ReturnType<DatabaseSync['prepare']>
  private readonly stmtListCollectionWorks: ReturnType<DatabaseSync['prepare']>

  constructor(options: { workspaceDir: string; dataDir?: string }) {
    this.workspaceDir = options.workspaceDir
    let resolved = resolveWorkspaceDbPath({ workspaceDir: options.workspaceDir, dataDir: options.dataDir })
    let opened: { db: DatabaseSync; journalMode: string }

    try {
      opened = openSqliteWithWal(resolved.dbPath)
      if (!resolved.externalIndex && opened.journalMode !== 'wal' && options.dataDir) {
        opened.db.close()
        resolved = resolveWorkspaceDbPath({
          workspaceDir: options.workspaceDir,
          dataDir: options.dataDir,
          forceExternal: true,
        })
        opened = openSqliteWithWal(resolved.dbPath)
      }
    } catch (error) {
      if (!resolved.externalIndex && options.dataDir) {
        resolved = resolveWorkspaceDbPath({
          workspaceDir: options.workspaceDir,
          dataDir: options.dataDir,
          forceExternal: true,
        })
        opened = openSqliteWithWal(resolved.dbPath)
      } else {
        throw error
      }
    }

    this.dbPath = resolved.dbPath
    this.externalIndex = resolved.externalIndex
    this.externalReason = resolved.reason
    this.db = opened.db
    this.journalMode = opened.journalMode

    let prevVersion = 0
    try {
      const row = this.db
        .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
        .get() as { value?: string } | undefined
      prevVersion = Number(row?.value || 0)
    } catch {
      prevVersion = 0
    }

    this.db.exec(WORKSPACE_SCHEMA_DDL)
    if (prevVersion > 0 && prevVersion < 2) {
      // Schema v1 → v2 无损升级：为已有 works 重建 FTS5 trigram 倒排索引
      this.db.exec("INSERT INTO works_fts(works_fts) VALUES('rebuild')")
    }
    this.db
      .prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)')
      .run('schema_version', String(WORKSPACE_DB_SCHEMA_VERSION))

    this.stmtLineageTree = this.db.prepare(
      `WITH RECURSIVE
        anc(node, depth, visited) AS (
          SELECT ?, 0, '|' || ? || '|'
          UNION ALL
          SELECT e.parent_work_id, a.depth + 1, a.visited || e.parent_work_id || '|'
          FROM anc a
          JOIN lineage_edges e ON e.child_work_id = a.node
          WHERE instr(a.visited, '|' || e.parent_work_id || '|') = 0
        ),
        root_pick(root) AS (
          SELECT node FROM anc ORDER BY depth DESC LIMIT 1
        ),
        down(parent, child, relation_type, depth, created_at, visited) AS (
          SELECT CAST(NULL AS TEXT), r.root, CAST(NULL AS TEXT), 0, '', '|' || r.root || '|'
          FROM root_pick r
          UNION ALL
          SELECT e.parent_work_id, e.child_work_id, e.relation_type, d.depth + 1, e.created_at, d.visited || e.child_work_id || '|'
          FROM down d
          JOIN lineage_edges e ON e.parent_work_id = d.child
          WHERE instr(d.visited, '|' || e.child_work_id || '|') = 0
        )
      SELECT parent, child, relation_type FROM down ORDER BY depth ASC, created_at ASC`,
    )
    this.stmtListCollections = this.db.prepare(
      'SELECT id, name, created_at, updated_at FROM collections ORDER BY updated_at DESC',
    )
    this.stmtListCollectionWorks = this.db.prepare(
      'SELECT collection_id, work_path FROM collection_works ORDER BY collection_id ASC, added_at ASC',
    )
  }

  get isOpen(): boolean {
    return !this.closed
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  transaction<T>(fn: () => T): T {
    const isOuter = this.txDepth === 0
    const sp = `sp_${this.txDepth}`
    this.db.exec(isOuter ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`)
    this.txDepth += 1
    try {
      const result = fn()
      this.txDepth -= 1
      this.db.exec(isOuter ? 'COMMIT' : `RELEASE SAVEPOINT ${sp}`)
      return result
    } catch (error) {
      this.txDepth -= 1
      try {
        this.db.exec(isOuter ? 'ROLLBACK' : `ROLLBACK TO SAVEPOINT ${sp}`)
        if (!isOuter) this.db.exec(`RELEASE SAVEPOINT ${sp}`)
      } catch {}
      throw error
    }
  }

  upsertWork(work: WorkRecord): void {
    const path = normalizeWorkPath(work.path)
    if (!path) throw new Error('work.path is required')
    const id = String(work.id || path)
    const ts = work.createdAt || nowIso()
    const updated = work.updatedAt || ts
    this.db
      .prepare(
        `INSERT INTO works (
          id, path, job_id, media_type, width, height, preset_id, provider, device,
          prompt, seed, params_json, meta_json, favorite, created_at, updated_at, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(path) DO UPDATE SET
          job_id = COALESCE(excluded.job_id, works.job_id),
          media_type = excluded.media_type,
          width = COALESCE(excluded.width, works.width),
          height = COALESCE(excluded.height, works.height),
          preset_id = COALESCE(excluded.preset_id, works.preset_id),
          provider = COALESCE(excluded.provider, works.provider),
          device = COALESCE(excluded.device, works.device),
          prompt = CASE WHEN excluded.prompt != '' THEN excluded.prompt ELSE works.prompt END,
          seed = COALESCE(excluded.seed, works.seed),
          params_json = COALESCE(excluded.params_json, works.params_json),
          meta_json = COALESCE(excluded.meta_json, works.meta_json),
          favorite = CASE WHEN excluded.favorite = 1 THEN 1 ELSE works.favorite END,
          updated_at = excluded.updated_at,
          deleted_at = excluded.deleted_at`,
      )
      .run(
        id,
        path,
        work.jobId ?? null,
        work.mediaType || 'image',
        work.width ?? null,
        work.height ?? null,
        work.presetId ?? null,
        work.provider ?? null,
        work.device ?? null,
        work.prompt || '',
        work.seed != null ? String(work.seed) : null,
        work.params ? JSON.stringify(work.params) : null,
        work.meta ? JSON.stringify(work.meta) : null,
        work.favorite ? 1 : 0,
        ts,
        updated,
        work.deletedAt ?? null,
      )
  }

  getWorkByPath(path: string): WorkRecord | null {
    const normalized = normalizeWorkPath(path)
    const row = this.db.prepare('SELECT * FROM works WHERE path = ?').get(normalized) as Record<string, any> | undefined
    return row ? this.hydrateWork(row) : null
  }

  listWorks(query: ListWorksQuery = {}): { items: WorkRecord[]; total: number } {
    const limit = Math.max(1, Math.min(500, Number(query.limit) || 60))
    const offset = Math.max(0, Number(query.offset) || 0)
    const clauses: string[] = []
    const params: any[] = []

    if (!query.includeDeleted) clauses.push('w.deleted_at IS NULL')
    if (query.favoriteOnly) clauses.push('w.favorite = 1')
    if (query.presetId) {
      clauses.push('w.preset_id = ?')
      params.push(query.presetId)
    }

    const searchTerm = query.search && query.search.trim() ? query.search.trim() : ''
    let fromClause = 'FROM works w'
    if (searchTerm) {
      if (searchTerm.length >= 3) {
        // 以 works_fts 为驱动表 JOIN works，迫使 SQLite 优先走 FTS5 trigram 倒排索引
        const escaped = `"${searchTerm.replace(/"/g, '""')}"`
        fromClause = 'FROM works_fts f JOIN works w ON w.rowid = f.rowid'
        clauses.unshift('works_fts MATCH ?')
        params.unshift(escaped)
      } else {
        clauses.push('w.prompt LIKE ?')
        params.push(`%${searchTerm}%`)
      }
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db
      .prepare(`SELECT w.*, COUNT(*) OVER() AS __total_cnt ${fromClause} ${where} ORDER BY w.created_at DESC, w.id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as Record<string, any>[]

    let total = 0
    const firstRow = rows[0]
    if (firstRow) {
      total = Number(firstRow.__total_cnt || 0)
    } else if (offset > 0) {
      const totalRow = this.db.prepare(`SELECT COUNT(*) AS cnt ${fromClause} ${where}`).get(...params) as { cnt: number }
      total = Number(totalRow?.cnt || 0)
    }

    return {
      items: rows.map((row) => this.hydrateWork(row)),
      total,
    }
  }

  setFavorite(path: string, favorite: boolean): boolean {
    const normalized = normalizeWorkPath(path)
    const res = this.db
      .prepare('UPDATE works SET favorite = ?, updated_at = ? WHERE path = ?')
      .run(favorite ? 1 : 0, nowIso(), normalized)
    return Number(res.changes) > 0
  }

  listFavoritePaths(): string[] {
    const rows = this.db
      .prepare('SELECT path FROM works WHERE favorite = 1 AND deleted_at IS NULL ORDER BY created_at DESC')
      .all() as { path: string }[]
    return rows.map((r) => r.path)
  }

  listDeletedRecords(): Array<{ path: string; at: string }> {
    const rows = this.db
      .prepare('SELECT path, deleted_at AS at FROM works WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT 500')
      .all() as Array<{ path: string; at: string }>
    return rows.map((r) => ({ path: r.path, at: r.at }))
  }

  softDeleteWorks(paths: string[]): number {
    const normalized = [...new Set(paths.map(normalizeWorkPath).filter(Boolean))]
    if (normalized.length === 0) return 0
    const ts = nowIso()
    let count = 0
    this.transaction(() => {
      const stmt = this.db.prepare('UPDATE works SET deleted_at = ?, updated_at = ? WHERE path = ? AND deleted_at IS NULL')
      for (const p of normalized) {
        count += Number(stmt.run(ts, ts, p).changes)
      }
    })
    return count
  }

  addLineageEdge(parentWorkId: string, childWorkId: string, relationType = 'iterate', createdAt = nowIso()): void {
    const parent = normalizeWorkPath(parentWorkId)
    const child = normalizeWorkPath(childWorkId)
    if (!parent || !child || parent === child) return
    this.db
      .prepare(
        'INSERT OR IGNORE INTO lineage_edges (parent_work_id, child_work_id, relation_type, created_at) VALUES (?, ?, ?, ?)',
      )
      .run(parent, child, relationType, createdAt)
  }

  getLineageTree(workPath: string): {
    root: string
    edges: Array<{ parent: string; child: string; relationType: string }>
  } {
    const start = normalizeWorkPath(workPath)
    if (!start) return { root: '', edges: [] }

    // 预编译单条 WITH RECURSIVE CTE：C 层一次完成寻根与整棵版本树展开
    const rows = this.stmtLineageTree.all(start, start) as Array<{
      parent: string | null
      child: string
      relation_type: string | null
    }>

    const first = rows[0]
    if (!first) return { root: start, edges: [] }
    const root = first.child || start
    const edges: Array<{ parent: string; child: string; relationType: string }> = []
    for (let i = 1; i < rows.length; i += 1) {
      const r = rows[i]
      if (r?.parent) {
        edges.push({ parent: r.parent, child: r.child, relationType: r.relation_type || 'iterate' })
      }
    }
    return { root, edges }
  }

  upsertCollection(col: CollectionRecord): void {
    const created = col.createdAt || nowIso()
    const updated = col.updatedAt || created
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO collections (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at`,
        )
        .run(col.id, col.name, created, updated)
      this.db.prepare('DELETE FROM collection_works WHERE collection_id = ?').run(col.id)
      const ins = this.db.prepare(
        'INSERT OR IGNORE INTO collection_works (collection_id, work_path, added_at) VALUES (?, ?, ?)',
      )
      for (const p of col.paths) {
        const normalized = normalizeWorkPath(p)
        if (normalized) ins.run(col.id, normalized, updated)
      }
    })
  }

  listCollections(): CollectionRecord[] {
    const cols = this.stmtListCollections.all() as Array<{
      id: string
      name: string
      created_at: string
      updated_at: string
    }>
    if (cols.length === 0) return []
    // 走覆盖索引 idx_collection_works_col_added 一次拉取全部关联，消灭 N+1 且避免跨表临时 B-Tree 排序
    const links = this.stmtListCollectionWorks.all() as Array<{
      collection_id: string
      work_path: string
    }>
    const byCol = new Map<string, string[]>()
    let lastId = ''
    let lastArr: string[] | null = null
    for (let i = 0; i < links.length; i += 1) {
      const row = links[i]
      if (!row) continue
      if (row.collection_id !== lastId) {
        lastId = row.collection_id
        lastArr = []
        byCol.set(lastId, lastArr)
      }
      lastArr?.push(row.work_path)
    }
    return cols.map((c) => ({
      id: c.id,
      name: c.name,
      paths: byCol.get(c.id) ?? [],
      createdAt: c.created_at,
      updatedAt: c.updated_at,
    }))
  }

  deleteCollection(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM collections WHERE id = ?').run(id).changes) > 0
  }

  replaceChatMessages(messages: unknown[], threadId = 'default'): void {
    const ts = nowIso()
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO chat_threads (id, title, created_at, updated_at) VALUES (?, '', ?, ?)
           ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at`,
        )
        .run(threadId, ts, ts)
      this.db.prepare('DELETE FROM chat_messages WHERE thread_id = ?').run(threadId)
      const ins = this.db.prepare(
        'INSERT INTO chat_messages (id, thread_id, seq, role, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      messages.forEach((raw, idx) => {
        const msg = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
        const msgId = typeof msg.id === 'string' && msg.id ? msg.id : `${threadId}-${idx}`
        const role = typeof msg.role === 'string' ? msg.role : 'assistant'
        const kind = typeof msg.kind === 'string' ? msg.kind : 'text'
        ins.run(msgId, threadId, idx, role, kind, JSON.stringify(msg), ts)
      })
    })
  }

  getChatMessages(threadId = 'default'): Record<string, unknown>[] {
    const rows = this.db
      .prepare('SELECT payload_json FROM chat_messages WHERE thread_id = ? ORDER BY seq ASC')
      .all(threadId) as Array<{ payload_json: string }>
    const out: Record<string, unknown>[] = []
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.payload_json)
        if (parsed && typeof parsed === 'object') out.push(parsed)
      } catch {}
    }
    return out
  }

  upsertJob(job: JobRecord): void {
    this.db
      .prepare(
        `INSERT INTO jobs (id, tool, status, preset_id, provider, seconds, error_code, error_message, payload_json, created_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           seconds = COALESCE(excluded.seconds, jobs.seconds),
           error_code = excluded.error_code,
           error_message = excluded.error_message,
           payload_json = COALESCE(excluded.payload_json, jobs.payload_json),
           finished_at = COALESCE(excluded.finished_at, jobs.finished_at)`,
      )
      .run(
        job.id,
        job.tool || 'generate',
        job.status,
        job.presetId ?? null,
        job.provider ?? null,
        job.seconds ?? null,
        job.errorCode ?? null,
        job.errorMessage ?? null,
        job.payload ? JSON.stringify(job.payload) : null,
        job.createdAt || nowIso(),
        job.finishedAt ?? null,
      )
  }

  listJobs(limit = 50): JobRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(500, limit))) as Record<string, any>[]
    return rows.map((row) => ({
      id: row.id,
      tool: row.tool,
      status: row.status,
      presetId: row.preset_id,
      provider: row.provider,
      seconds: row.seconds,
      errorCode: row.error_code,
      errorMessage: row.error_message,
      payload: row.payload_json ? safeJsonParse(row.payload_json) : null,
      createdAt: row.created_at,
      finishedAt: row.finished_at,
    }))
  }

  getKv<T = unknown>(key: string): T | null {
    const row = this.db.prepare('SELECT value_json FROM kv_state WHERE key = ?').get(key) as
      | { value_json: string }
      | undefined
    return row ? (safeJsonParse(row.value_json) as T) : null
  }

  setKv(key: string, value: unknown): void {
    this.db
      .prepare('INSERT OR REPLACE INTO kv_state (key, value_json, updated_at) VALUES (?, ?, ?)')
      .run(key, JSON.stringify(value), nowIso())
  }

  stats(): { works: number; favorites: number; collections: number; edges: number; chatMessages: number; jobs: number } {
    const count = (sql: string) => Number((this.db.prepare(sql).get() as { c: number })?.c || 0)
    return {
      works: count('SELECT COUNT(*) AS c FROM works WHERE deleted_at IS NULL'),
      favorites: count('SELECT COUNT(*) AS c FROM works WHERE favorite = 1 AND deleted_at IS NULL'),
      collections: count('SELECT COUNT(*) AS c FROM collections'),
      edges: count('SELECT COUNT(*) AS c FROM lineage_edges'),
      chatMessages: count('SELECT COUNT(*) AS c FROM chat_messages'),
      jobs: count('SELECT COUNT(*) AS c FROM jobs'),
    }
  }

  private hydrateWork(row: Record<string, any>): WorkRecord {
    return {
      id: row.id,
      path: row.path,
      jobId: row.job_id,
      mediaType: row.media_type,
      width: row.width,
      height: row.height,
      presetId: row.preset_id,
      provider: row.provider,
      device: row.device,
      prompt: row.prompt,
      seed: row.seed,
      params: row.params_json ? safeJsonParse(row.params_json) : null,
      meta: row.meta_json ? safeJsonParse(row.meta_json) : null,
      favorite: row.favorite === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      deletedAt: row.deleted_at,
    }
  }
}

function safeJsonParse(text: string): any {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

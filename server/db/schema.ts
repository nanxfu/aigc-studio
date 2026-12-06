/**
 * 工作区 SQLite Schema 定义、索引与同步盘 / SMB 路径安全解析（Wave 2.3）。
 *
 * 原则：
 * - 基于 Node 22+ / Electron 44 内置 `node:sqlite`（DatabaseSync），零外部 C++ 编译依赖；
 * - 若工作区位于 OneDrive / Dropbox / Google Drive / iCloud / UNC 网络共享路径，
 *   自动将索引库映射至 `<dataDir>/workspace-indexes/<hash>.db`，防止 `-wal`/`-shm` 损坏；
 * - 原图、视频与 3D 资产始终留在工作区 `outputs/`，数据库只做元数据与关系索引。
 */

import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'

export const WORKSPACE_DB_SCHEMA_VERSION = 2

const CLOUD_SYNC_PATTERNS = [
  /(?:^|[\\/])onedrive(?:\s*-\s*[^\\/]+)?(?:[\\/]|$)/i,
  /(?:^|[\\/])dropbox(?:[\\/]|$)/i,
  /(?:^|[\\/])google\s*drive(?:[\\/]|$)/i,
  /(?:^|[\\/])icloud\s*drive(?:[\\/]|$)/i,
  /(?:^|[\\/])mobile\s+documents[\\/]com~apple~clouddocs(?:[\\/]|$)/i,
  /(?:^|[\\/])box\s*sync(?:[\\/]|$)/i,
  /(?:^|[\\/])nutstore(?:[\\/]|$)/i,
]

/** 检测路径是否位于已知云同步盘或 SMB/UNC 网络共享目录。 */
export function isCloudSyncedOrNetworkPath(dirPath: string): boolean {
  const raw = String(dirPath || '').trim()
  if (!raw) return false
  // Windows UNC 共享路径 (\\server\share) 或 smb://
  if (raw.startsWith('\\\\') || raw.startsWith('//') || /^smb:\/\//i.test(raw)) {
    return true
  }
  const normalized = resolve(raw)
  return CLOUD_SYNC_PATTERNS.some((pattern) => pattern.test(normalized))
}

/** 计算工作区索引库的落盘位置及是否触发了同步盘外部索引映射。 */
export function resolveWorkspaceDbPath(options: {
  workspaceDir: string
  dataDir?: string
  forceExternal?: boolean
}): { dbPath: string; externalIndex: boolean; reason: string | null } {
  const absWorkspace = resolve(options.workspaceDir)
  const cloudOrNetwork = options.forceExternal === true || isCloudSyncedOrNetworkPath(absWorkspace)
  if (cloudOrNetwork && options.dataDir) {
    const hash = createHash('sha256').update(absWorkspace.toLowerCase()).digest('hex').slice(0, 16)
    return {
      dbPath: join(resolve(options.dataDir), 'workspace-indexes', `${hash}.db`),
      externalIndex: true,
      reason: options.forceExternal ? 'wal_fallback' : 'cloud_sync_or_network_path',
    }
  }
  return {
    dbPath: join(absWorkspace, '.aigc-studio', 'studio.db'),
    externalIndex: false,
    reason: null,
  }
}

export const WORKSPACE_SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS works (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  job_id TEXT,
  media_type TEXT NOT NULL DEFAULT 'image',
  width INTEGER,
  height INTEGER,
  preset_id TEXT,
  provider TEXT,
  device TEXT,
  prompt TEXT NOT NULL DEFAULT '',
  seed TEXT,
  params_json TEXT,
  meta_json TEXT,
  favorite INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_works_active_created
  ON works (deleted_at, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_works_favorite_created
  ON works (favorite, deleted_at, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_works_preset_created
  ON works (preset_id, deleted_at, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_works_job
  ON works (job_id);

CREATE VIRTUAL TABLE IF NOT EXISTS works_fts USING fts5(
  prompt,
  content='works',
  content_rowid='rowid',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS works_ai AFTER INSERT ON works BEGIN
  INSERT INTO works_fts(rowid, prompt) VALUES (new.rowid, new.prompt);
END;

CREATE TRIGGER IF NOT EXISTS works_ad AFTER DELETE ON works BEGIN
  INSERT INTO works_fts(works_fts, rowid, prompt) VALUES('delete', old.rowid, old.prompt);
END;

CREATE TRIGGER IF NOT EXISTS works_au AFTER UPDATE OF prompt ON works BEGIN
  INSERT INTO works_fts(works_fts, rowid, prompt) VALUES('delete', old.rowid, old.prompt);
  INSERT INTO works_fts(rowid, prompt) VALUES (new.rowid, new.prompt);
END;

CREATE TABLE IF NOT EXISTS lineage_edges (
  parent_work_id TEXT NOT NULL,
  child_work_id TEXT NOT NULL,
  relation_type TEXT NOT NULL DEFAULT 'iterate',
  created_at TEXT NOT NULL,
  PRIMARY KEY (parent_work_id, child_work_id)
);

CREATE INDEX IF NOT EXISTS idx_lineage_child
  ON lineage_edges (child_work_id);

CREATE INDEX IF NOT EXISTS idx_lineage_parent_created
  ON lineage_edges (parent_work_id, created_at ASC);

CREATE TABLE IF NOT EXISTS collections (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS collection_works (
  collection_id TEXT NOT NULL,
  work_path TEXT NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY (collection_id, work_path),
  FOREIGN KEY (collection_id) REFERENCES collections(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_collection_works_path
  ON collection_works (work_path);

CREATE INDEX IF NOT EXISTS idx_collection_works_col_added
  ON collection_works (collection_id, added_at ASC, work_path);

CREATE TABLE IF NOT EXISTS chat_threads (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL DEFAULT 'default',
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'text',
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (thread_id) REFERENCES chat_threads(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_thread_seq
  ON chat_messages (thread_id, seq ASC);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  tool TEXT NOT NULL DEFAULT 'generate',
  status TEXT NOT NULL,
  preset_id TEXT,
  provider TEXT,
  seconds REAL,
  error_code TEXT,
  error_message TEXT,
  payload_json TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_jobs_created
  ON jobs (created_at DESC);

CREATE TABLE IF NOT EXISTS kv_state (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`

-- AIGC Studio D1 Telemetry v2 纯净迁移（增量、非破坏式，绝不 DROP 旧表 events）
-- 演练：npx wrangler d1 execute aigc-studio-telemetry --local --file=site/functions/migrations/0001_telemetry_v2.sql
-- 生产：npx wrangler d1 execute aigc-studio-telemetry --remote --file=site/functions/migrations/0001_telemetry_v2.sql
-- 回滚：回退 Pages Function 部署即可恢复旧版写入，旧表 events 未做任何修改。

-- 1. 内部/测试机注册表（仅登记已确认的 3 台 AMD Radeon 880M 开发机；未知归属样本不强行写入）
CREATE TABLE IF NOT EXISTS internal_installs (
  install_id TEXT PRIMARY KEY,
  label      TEXT NOT NULL,
  reason     TEXT NOT NULL,
  added_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO internal_installs (install_id, label, reason) VALUES
  ('98f1439c-4639-48a9-a3b0-c3a37ae45b25', 'owner-dev-880m-main', 'owner_dev'),
  ('fc7a38bb-e07e-4529-8268-885cef216e2c', 'owner-dev-880m-early-1', 'owner_dev'),
  ('34646c68-97dd-4370-944d-de6d23587c7f', 'owner-dev-880m-early-2', 'owner_dev');

-- 2. 纯净生产事件主表（仅接收 schema_ver = 2 且 env = 'prod' 的请求）
CREATE TABLE IF NOT EXISTS events_v2 (
  event_id        TEXT PRIMARY KEY,
  schema_ver      INTEGER NOT NULL CHECK (schema_ver = 2),
  env             TEXT NOT NULL CHECK (env = 'prod'),
  channel         TEXT NOT NULL DEFAULT 'stable',
  install_id      TEXT NOT NULL,
  session_id      TEXT,
  attempt_id      TEXT,
  app_version     TEXT NOT NULL DEFAULT '',
  update_owner    TEXT,
  os              TEXT NOT NULL DEFAULT '',
  locale          TEXT NOT NULL DEFAULT '',
  country         TEXT NOT NULL DEFAULT '',
  is_internal     INTEGER NOT NULL DEFAULT 0 CHECK (is_internal IN (0, 1)),
  event_name      TEXT NOT NULL,
  provider        TEXT,
  model_id        TEXT,
  stage           TEXT,
  error_code      TEXT,
  props_json      TEXT NOT NULL DEFAULT '{}',
  props_truncated INTEGER NOT NULL DEFAULT 0 CHECK (props_truncated IN (0, 1)),
  occurred_at     TEXT NOT NULL,
  received_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_events_v2_received ON events_v2(received_at);
CREATE INDEX IF NOT EXISTS idx_events_v2_install  ON events_v2(install_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_events_v2_name     ON events_v2(event_name, received_at);
CREATE INDEX IF NOT EXISTS idx_events_v2_provider ON events_v2(provider, event_name, error_code);
CREATE INDEX IF NOT EXISTS idx_events_v2_attempt  ON events_v2(attempt_id);

-- 3. 非生产流量隔离表（拦截 dev / test / ci / staging 与模拟设备流量）
CREATE TABLE IF NOT EXISTS events_nonprod (
  event_id     TEXT PRIMARY KEY,
  env          TEXT NOT NULL,
  reason       TEXT NOT NULL,
  app_version  TEXT NOT NULL DEFAULT '',
  event_name   TEXT NOT NULL DEFAULT '',
  props_json   TEXT NOT NULL DEFAULT '{}',
  received_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_events_nonprod_received ON events_nonprod(received_at);
CREATE INDEX IF NOT EXISTS idx_events_nonprod_reason   ON events_nonprod(reason, received_at);

-- 4. 对外分析视图（默认剔除内部开发机）
CREATE VIEW IF NOT EXISTS v_events_prod_clean AS
SELECT e.*
FROM events_v2 e
LEFT JOIN internal_installs i ON i.install_id = e.install_id
WHERE e.is_internal = 0 AND i.install_id IS NULL;

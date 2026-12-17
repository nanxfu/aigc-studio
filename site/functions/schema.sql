-- AIGC Studio 桌面端匿名遥测表结构（Cloudflare D1）
-- 初始化方式（Cloudflare Dashboard → D1 → Console，或本地 wrangler d1 execute）：
--   npx wrangler d1 execute aigc-studio-telemetry --remote --file=site/functions/schema.sql
-- v2 纯净迁移见：site/functions/migrations/0001_telemetry_v2.sql（新增 internal_installs / events_v2 / events_nonprod / v_events_prod_clean）。
-- 去噪分析 SQL 见：site/functions/analysis_queries.sql。

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  install_id TEXT NOT NULL,
  event TEXT NOT NULL,
  app_version TEXT NOT NULL DEFAULT '',
  os TEXT NOT NULL DEFAULT '',
  lang TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT '',
  props TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
CREATE INDEX IF NOT EXISTS idx_events_event_ts ON events(event, ts);
CREATE INDEX IF NOT EXISTS idx_events_install_ts ON events(install_id, ts);

-- =====================================================================
-- 常用分析 SQL（直接在 Cloudflare D1 Console 粘贴查询）
-- =====================================================================
--
-- 1. 最近 7 天每日活跃安装数（DAU）与启动次数：
-- SELECT
--   date(ts / 1000, 'unixepoch', '+8 hours') AS day,
--   COUNT(DISTINCT install_id) AS dau,
--   COUNT(*) AS launches
-- FROM events
-- WHERE event = 'app_launch' AND ts >= (strftime('%s', 'now', '-7 days') * 1000)
-- GROUP BY day ORDER BY day DESC;
--
-- 2. 近 30 天算力来源（provider）与成功/失败分布：
-- SELECT
--   json_extract(props, '$.provider') AS provider,
--   SUM(CASE WHEN event = 'generate_done' THEN 1 ELSE 0 END) AS ok_count,
--   SUM(CASE WHEN event = 'generate_fail' THEN 1 ELSE 0 END) AS fail_count
-- FROM events
-- WHERE event IN ('generate_done', 'generate_fail')
--   AND ts >= (strftime('%s', 'now', '-30 days') * 1000)
-- GROUP BY provider ORDER BY ok_count DESC;
--
-- 3. 失败错误码 TOP 15（定位新用户卡点）：
-- SELECT
--   json_extract(props, '$.provider') AS provider,
--   json_extract(props, '$.errorCode') AS error_code,
--   COUNT(*) AS hits,
--   COUNT(DISTINCT install_id) AS affected_installs
-- FROM events
-- WHERE event = 'generate_fail' AND ts >= (strftime('%s', 'now', '-30 days') * 1000)
-- GROUP BY provider, error_code ORDER BY hits DESC LIMIT 15;
--
-- 4. 内置模型 / 工具热度排行：
-- SELECT
--   json_extract(props, '$.presetId') AS preset_id,
--   json_extract(props, '$.tool') AS tool,
--   COUNT(*) AS runs
-- FROM events
-- WHERE event = 'generate_done' AND ts >= (strftime('%s', 'now', '-30 days') * 1000)
-- GROUP BY preset_id, tool ORDER BY runs DESC;
--
-- 5. 资产工坊各算子使用次数：
-- SELECT
--   json_extract(props, '$.action') AS action,
--   COUNT(*) AS uses
-- FROM events
-- WHERE event = 'workshop_op' AND ts >= (strftime('%s', 'now', '-30 days') * 1000)
-- GROUP BY action ORDER BY uses DESC;
--
-- 本机配置后未生成的诊断：仅内置 presetId、阶段、状态与错误码，无路径/文件名。
-- SELECT json_extract(props, '$.status') AS status,
--        json_extract(props, '$.phase') AS phase,
--        json_extract(props, '$.errorCode') AS error_code,
--        COUNT(*) AS hits, COUNT(DISTINCT install_id) AS installs
-- FROM events WHERE event = 'local_model_download'
-- GROUP BY status, phase, error_code ORDER BY hits DESC;
--
-- Colab 非推理开销：transferMs 包括 /artifact 下载、解密、临时落盘；
-- pollOverheadMs 包括提交、远端排队、状态检测和响应传输（扣除 Worker 执行）。
-- Worker 内部其他耗时和最终落盘另存本地账本 workerOverheadMs / persistMs。
-- SELECT AVG(json_extract(props, '$.transferMs')) AS avg_transfer_ms,
--        AVG(json_extract(props, '$.pollOverheadMs')) AS avg_poll_overhead_ms
-- FROM events WHERE event = 'generate_done' AND json_extract(props, '$.provider') = 'colab';
--
-- 6. 各算力后端唤醒耗时（平均 / 中位 / P95）与成功率（session_ready + session_fail）：
-- SELECT
--   json_extract(props, '$.provider') AS provider,
--   SUM(CASE WHEN event = 'session_ready' THEN 1 ELSE 0 END) AS ok_count,
--   SUM(CASE WHEN event = 'session_fail' THEN 1 ELSE 0 END) AS fail_count,
--   ROUND(100.0 * SUM(CASE WHEN event = 'session_ready' THEN 1 ELSE 0 END)
--     / COUNT(*), 1) AS ok_rate,
--   ROUND(AVG(CASE WHEN event = 'session_ready'
--     THEN json_extract(props, '$.provisionMs') END) / 1000.0, 1) AS avg_ready_seconds,
--   ROUND(MIN(CASE WHEN event = 'session_ready'
--     THEN json_extract(props, '$.provisionMs') END) / 1000.0, 1) AS min_ready_seconds,
--   ROUND(MAX(CASE WHEN event = 'session_ready'
--     THEN json_extract(props, '$.provisionMs') END) / 1000.0, 1) AS max_ready_seconds
-- FROM events
-- WHERE event IN ('session_ready', 'session_fail')
--   AND ts >= (strftime('%s', 'now', '-30 days') * 1000)
-- GROUP BY provider ORDER BY ok_count DESC;
--
--   近似 P50 / P95（D1 支持窗口函数时；样本量小时仅作参考）：
-- SELECT provider, provision_seconds, ok_rate, ready_count,
--   (SELECT ROUND(provision_seconds, 1) FROM (
--      SELECT json_extract(props, '$.provisionMs') / 1000.0 AS provision_seconds
--      FROM events e2
--      WHERE e2.event = 'session_ready'
--        AND e2.ts >= (strftime('%s', 'now', '-30 days') * 1000)
--        AND json_extract(e2.props, '$.provider') = g.provider
--      ORDER BY provision_seconds
--      LIMIT 1 OFFSET (
--        SELECT CAST(COUNT(*) * 0.5 AS INTEGER) FROM events e3
--        WHERE e3.event = 'session_ready'
--          AND e3.ts >= (strftime('%s', 'now', '-30 days') * 1000)
--          AND json_extract(e3.props, '$.provider') = g.provider
--      ))) AS p50_ready_seconds
-- FROM (
--   SELECT json_extract(props, '$.provider') AS provider,
--     ROUND(100.0 * SUM(CASE WHEN event = 'session_ready' THEN 1 ELSE 0 END) / COUNT(*), 1) AS ok_rate,
--     COUNT(*) AS ready_count,
--     AVG(CASE WHEN event = 'session_ready' THEN json_extract(props, '$.provisionMs') END) / 1000.0 AS provision_seconds
--   FROM events
--   WHERE event IN ('session_ready', 'session_fail')
--     AND ts >= (strftime('%s', 'now', '-30 days') * 1000)
--   GROUP BY provider
-- ) AS g
-- ORDER BY ready_count DESC;
--
-- 7. 各模型 × 后端「冷启动 vs 热机」生图耗时拆解（generate_done）：
-- SELECT
--   json_extract(props, '$.provider') AS provider,
--   json_extract(props, '$.presetId') AS preset_id,
--   json_extract(props, '$.coldStart') AS cold_start,
--   COUNT(*) AS runs,
--   ROUND(AVG(json_extract(props, '$.queueWaitMs')) / 1000.0, 2) AS avg_queue_wait_s,
--   ROUND(AVG(json_extract(props, '$.downloadMs')) / 1000.0, 2) AS avg_download_s,
--   ROUND(AVG(json_extract(props, '$.loadMs')) / 1000.0, 2) AS avg_load_s,
--   ROUND(AVG(json_extract(props, '$.inferMs')) / 1000.0, 2) AS avg_infer_s,
--   ROUND(AVG(json_extract(props, '$.totalMs')) / 1000.0, 2) AS avg_total_s,
--   ROUND(AVG(json_extract(props, '$.peakVramMb')), 0) AS avg_peak_vram_mb
-- FROM events
-- WHERE event = 'generate_done'
--   AND ts >= (strftime('%s', 'now', '-30 days') * 1000)
-- GROUP BY provider, preset_id, cold_start
-- ORDER BY runs DESC;
--
-- 8. 后端唤醒失败 TOP 错误码（新用户卡在哪个启动环节）：
-- SELECT
--   json_extract(props, '$.provider') AS provider,
--   json_extract(props, '$.errorCode') AS error_code,
--   COUNT(*) AS hits,
--   COUNT(DISTINCT install_id) AS affected_installs,
--   ROUND(AVG(json_extract(props, '$.provisionMs')) / 1000.0, 1) AS avg_seconds
-- FROM events
-- WHERE event = 'session_fail'
--   AND ts >= (strftime('%s', 'now', '-30 days') * 1000)
-- GROUP BY provider, error_code
-- ORDER BY hits DESC LIMIT 20;
--
-- 9. 生图失败错误码 TOP 15（generate_fail，定位模型 / 显存 / 网络问题）：
-- SELECT
--   json_extract(props, '$.provider') AS provider,
--   json_extract(props, '$.presetId') AS preset_id,
--   json_extract(props, '$.errorCode') AS error_code,
--   COUNT(*) AS hits,
--   ROUND(AVG(json_extract(props, '$.elapsedMs')) / 1000.0, 1) AS avg_elapsed_s
-- FROM events
-- WHERE event = 'generate_fail'
--   AND ts >= (strftime('%s', 'now', '-30 days') * 1000)
-- GROUP BY provider, preset_id, error_code
-- ORDER BY hits DESC LIMIT 15;

-- =====================================================================
-- 应用内用户反馈表（User Feedback，POST /api/feedback）
-- =====================================================================

CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  install_id TEXT NOT NULL,
  category TEXT NOT NULL,          -- 'bug' | 'feature' | 'other'
  message TEXT NOT NULL,
  contact TEXT NOT NULL DEFAULT '',
  app_version TEXT NOT NULL DEFAULT '',
  os TEXT NOT NULL DEFAULT '',
  lang TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT '',
  context TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'new' -- 'new' | 'triaged' | 'resolved' | 'ignored'
);

CREATE INDEX IF NOT EXISTS idx_feedback_ts ON feedback(ts);
CREATE INDEX IF NOT EXISTS idx_feedback_install_ts ON feedback(install_id, ts);
CREATE INDEX IF NOT EXISTS idx_feedback_status_ts ON feedback(status, ts);

-- =====================================================================
-- 用户反馈常用排查 SQL
-- =====================================================================
--
-- 10. 最近 7 天未处理反馈（按时间倒序）：
-- SELECT
--   id,
--   datetime(ts / 1000, 'unixepoch', '+8 hours') AS submitted_at,
--   category,
--   app_version,
--   os,
--   lang,
--   contact,
--   message,
--   context
-- FROM feedback
-- WHERE status = 'new'
--   AND ts >= (strftime('%s', 'now', '-7 days') * 1000)
-- ORDER BY ts DESC
-- LIMIT 50;
--
-- 11. 近 30 天按反馈类型与版本分组统计：
-- SELECT
--   app_version,
--   category,
--   status,
--   COUNT(*) AS total
-- FROM feedback
-- WHERE ts >= (strftime('%s', 'now', '-30 days') * 1000)
-- GROUP BY app_version, category, status
-- ORDER BY app_version DESC, total DESC;
--
-- 12. 反馈状态流转示例（new -> triaged / resolved / ignored）：
-- UPDATE feedback SET status = 'triaged' WHERE id = ?;

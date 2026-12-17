-- AIGC Studio D1 去噪只读分析 SQL（对应 events_v2 与 v_events_prod_clean）
-- 注意：country 来自 Cloudflare request.cf.country 边缘出口。
-- 历史数据中 93% 为 zh 语言但 57.5% 出口显示为 JP，国内代理/VPN 会显著扭曲地域分布，
-- 切勿单独按 country 判断真实用户国籍或下载网络质量。
--
-- 可选离群单机开关：若要剔除历史上 2026-12-12 单机 374 图样本（归属未知，未写入 internal_installs），
-- 在 WHERE 子句追加：AND install_id != 'e5618fd9-bc90-409b-9e4b-b2d05880806e'

-- 1. 近 14 天 DAU 与核心漏斗（已自动剔除 internal_installs 与 mock/nonprod）：
SELECT
  date(received_at) AS day,
  COUNT(DISTINCT install_id) AS dau,
  COUNT(DISTINCT CASE WHEN event_name = 'app_launch' THEN install_id END) AS launched_u,
  COUNT(DISTINCT CASE WHEN event_name = 'provider_switched' THEN install_id END) AS switched_u,
  COUNT(DISTINCT CASE WHEN event_name = 'provider_configured' THEN install_id END) AS configured_u,
  COUNT(DISTINCT CASE WHEN event_name = 'session_ready' THEN install_id END) AS sess_ok_u,
  COUNT(DISTINCT CASE WHEN event_name = 'generate_done' THEN install_id END) AS gen_ok_u
FROM v_events_prod_clean
WHERE received_at >= datetime('now', '-14 days')
GROUP BY day
ORDER BY day DESC;

-- 2. 按算力来源拆分唤醒成功率、重排轮次与失败最后阶段（Kaggle 自动重排验证）：
SELECT
  provider,
  SUM(CASE WHEN event_name = 'session_ready' THEN 1 ELSE 0 END) AS ok_cnt,
  SUM(CASE WHEN event_name = 'session_fail' THEN 1 ELSE 0 END) AS fail_cnt,
  ROUND(100.0 * SUM(CASE WHEN event_name = 'session_ready' THEN 1 ELSE 0 END) / COUNT(*), 1) AS ok_rate_pct,
  ROUND(AVG(CASE WHEN event_name = 'session_ready' THEN json_extract(props_json, '$.provisionMs') END) / 1000.0, 1) AS avg_ready_s,
  ROUND(AVG(json_extract(props_json, '$.attempts')), 2) AS avg_attempts
FROM v_events_prod_clean
WHERE event_name IN ('session_ready', 'session_fail')
  AND received_at >= datetime('now', '-30 days')
GROUP BY provider
ORDER BY ok_cnt DESC;

-- 3. remote_start_timeout / queue_timeout 最后阶段与心跳滞后分布：
SELECT
  provider,
  error_code,
  COALESCE(stage, json_extract(props_json, '$.lastStage'), '(none)') AS last_stage,
  COUNT(*) AS hits,
  COUNT(DISTINCT install_id) AS installs,
  ROUND(AVG(json_extract(props_json, '$.provisionMs')) / 1000.0, 1) AS avg_wait_s,
  ROUND(AVG(json_extract(props_json, '$.heartbeatAgeMs')) / 1000.0, 1) AS avg_hb_age_s
FROM v_events_prod_clean
WHERE event_name = 'session_fail'
  AND received_at >= datetime('now', '-30 days')
GROUP BY provider, error_code, last_stage
ORDER BY hits DESC;

-- 4. 本机模型下载 checking / downloading 细分错误码（定位 3ms 秒败等）：
SELECT
  json_extract(props_json, '$.status') AS status,
  stage,
  error_code,
  json_extract(props_json, '$.detailCode') AS detail_code,
  COUNT(*) AS hits,
  COUNT(DISTINCT install_id) AS installs,
  ROUND(AVG(json_extract(props_json, '$.elapsedMs')), 0) AS avg_elapsed_ms
FROM v_events_prod_clean
WHERE event_name = 'local_model_download'
GROUP BY status, stage, error_code, detail_code
ORDER BY hits DESC;

-- 5. 首启默认来源分布与原因（验证 resolveDefaultProvider 生效）：
SELECT
  provider,
  COALESCE(json_extract(props_json, '$.defaultReason'), '(legacy)') AS default_reason,
  update_owner,
  COUNT(DISTINCT install_id) AS installs
FROM v_events_prod_clean
WHERE event_name = 'app_launch'
  AND received_at >= datetime('now', '-30 days')
GROUP BY provider, default_reason, update_owner
ORDER BY installs DESC;

-- 6. 自动更新检查结果（监控 updateOwner = local 升级触达）：
SELECT
  update_owner,
  json_extract(props_json, '$.status') AS status,
  json_extract(props_json, '$.hasUpdate') AS has_update,
  error_code,
  COUNT(*) AS hits,
  COUNT(DISTINCT install_id) AS installs
FROM v_events_prod_clean
WHERE event_name = 'update_check_result'
GROUP BY update_owner, status, has_update, error_code
ORDER BY hits DESC;

-- 7. 非生产/模拟设备隔离表审计：
SELECT env, reason, COUNT(*) AS hits
FROM events_nonprod
WHERE received_at >= datetime('now', '-30 days')
GROUP BY env, reason
ORDER BY hits DESC;

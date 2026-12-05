# 性能埋点、本地账本与设置页数据看板规划

> **状态**：已实施（2026-12-05）；Phase 1–3 与可选的 Worker 细分上报均已落地
> **定位**：为 AIGC Studio 建立统一的性能观测体系——**用户侧**在「设置 → 性能与统计」直观查看各算力后端启动耗时、冷启动拆解、模型端到端生图表现与最近运行明细；**产品/研发侧**通过现有 Cloudflare D1 匿名遥测拿到全量用户的唤醒、冷启、耗时与失败率分布，用真实数据驱动 Provider 选型与冷启动优化。
> **关联文档**：[`CLOUD_GPU_COLD_START_OPTIMIZATION_PLAN.md`](../../plans/CLOUD_GPU_COLD_START_OPTIMIZATION_PLAN.md)、[`AUTODL_WORKER_RESEARCH.md`](../research/AUTODL_WORKER_RESEARCH.md) §6、[`site/functions/schema.sql`](../../../site/functions/schema.sql)、[`server/telemetry.js`](../../../server/telemetry.js)。

---

## 1. 核心架构决策（已对齐）

1. **本地账本 + 云端 D1 双轨同源**：
   - Host 在每次后端唤醒与任务结束时生成同一份**脱敏结构化性能事件**；
   - **本地路径**：无条件追加写入 `%APPDATA%\aigc-studio\traces\runs.jsonl`（受用户「清空本地统计」控制），直接驱动设置页内置看板，支持一键导出 JSON/CSV 用于排障分享；
   - **云端路径**：仅在设置页「匿名使用遥测」开启时，将脱敏后的精简事件上报至现有 Cloudflare Pages Function（`/api/telemetry` → D1 `TELEMETRY_DB`）。关闭遥测后，**本地看板照常记录与展示，仅停止对外上报**。
2. **团队分析暂不建独立 Web 后台**：
   - 不额外增加鉴权与公网暴露面；先在 [`site/functions/schema.sql`](../../../site/functions/schema.sql) 补齐常用聚合 SQL（唤醒 P50/P95、冷/热生图拆解、Provider 成功率与错误码排行），直接在 Cloudflare D1 Console 查询。
3. **客户端看板形态与技术选型**：
   - 在设置抽屉新增**「性能与统计」**独立页签（展示核心 KPI、分段耗时图、趋势图与 Provider/模型排行）；
   - 提供**「展开宽屏视图」**按钮，弹出宽屏模态层查看多维对比矩阵、失败诊断分布、可筛选的最近运行明细表与导出/清空操作；
   - **纯轻量 SVG 自绘图表**，复用现有设计系统 Token（浅色/深色主题、减弱动态偏好），不引入 ECharts / Chart.js 等重型第三方图表库，避免安装包膨胀。

---

## 2. 指标体系与口径定义

为避免把「拉起机器慢」和「模型推理慢」混为一谈，将耗时严格拆为两类事件与 6 个正交阶段：

### 2.1 事件类型

| 事件类型 | 触发时机 | 覆盖对象 | 对应云端 D1 事件名 |
| :--- | :--- | :--- | :--- |
| **`session`** | 后端连接/唤醒进入 `ready` 或终止于 `error`/`timeout` | `kaggle` / `colab` / `salad` / `local-gpu` / `private-worker` | `session_ready` / `session_fail` |
| **`run`** | 生图、编辑、放大、视频、3D 等任务进入终态（`done` / `failed` / `canceled`） | 全部 6 个 Provider（含 `cloud-api`） | `generate_done` / `generate_fail` |

### 2.2 核心耗时与状态口径

| 字段 | 单位 | 语义说明 |
| :--- | :--- | :--- |
| `provisionMs` | `ms` | 后端启动/唤醒耗时：从发起 `session.start()` 到 `/health` 首次 `ready`（含实例分配、拉镜像、依赖安装、隧道建立）；对 `cloud-api` 不适用（0ms），对 `private-worker` 为首次健康探测耗时 |
| `queueWaitMs` | `ms` | 任务在本地队列排队 + 等待会话就绪的耗时（`generateStartedAt - job.createdAt`） |
| `downloadMs` | `ms` | Worker 侧本次任务触发的模型权重下载耗时（缓存命中为 `0`；初期若 Worker 未单列则记 `null`，后续由 Worker 细分回填） |
| `loadMs` | `ms` | Worker 侧模型加载/装配耗时（对应 `snapshot.load_seconds * 1000`；热机复用管线时为 `0`） |
| `inferMs` | `ms` | 纯模型推理/采样耗时（`sum(results[].seconds) * 1000`，不含下载、加载与产物回传）；本机 GPU 由协议桥观测 sd-server `loading / preparing` 阶段回填 `loadMs`，并用 `started → completed` 扣除加载与最终 `encoding` 后回填推理耗时。旧版本本地记录缺少该字段时，看板仅对本机来源用 `execMs - downloadMs - loadMs` 回退，防止整段 GPU 计算被误记为“其他”。 |
| `totalMs` | `ms` | 端到端总耗时（从任务提交/开始执行到产物落盘完成；看板同时区分「执行耗时 `execMs`」与「含排队总耗时 `totalMs`」） |
| `coldStart` | `boolean` | 本次任务是否触发了模型冷加载（`loadMs > 1000` 或 `downloadMs > 0`），用于区分**冷启首图**与**热机稳态** |
| `peakVramMb` | `MB` | 本次任务观测到的显存峰值（来自 Worker `/job` 或 `/health.gpu_memory.max_allocated_mb`，不可用时为 `null`） |
| `status` | `string` | `done` / `failed` / `canceled` |
| `errorCode` | `string` | 归一化错误码（如 `queue_timeout`、`tunnel_timeout`、`oom`、`model_gated`、`worker_unreachable` 等） |

---

## 3. 数据存储与隐私边界

### 3.1 本地账本：`runs.jsonl`

- **路径**：`path.join(appDataDir, 'traces', 'runs.jsonl')`（脱离单个工作区，跨项目聚合整机真实表现）。
- **轮转与体积护栏**：
  - 采用异步追加写（`fs.promises.appendFile`），任何 I/O 异常静默记 debug 日志，**绝不阻塞或影响出图主流程**；
  - 单文件超过 **10 MB**（约 25,000–35,000 条记录）时滚动归档为 `runs-YYYYMM.jsonl`，默认仅保留最近 **3 个归档文件 / 180 天**，超期自动清理。
- **单行 JSON 结构示例**：

```json
// 1) 后端启动/唤醒记录
{
  "v": 1,
  "type": "session",
  "ts": 1796410000000,
  "provider": "salad",
  "device": "NVIDIA GeForce RTX 3090",
  "vramTotalMb": 24576,
  "status": "done",
  "provisionMs": 184200,
  "coldStart": true,
  "errorCode": ""
}

// 2) 任务执行记录
{
  "v": 1,
  "type": "run",
  "ts": 1796410250000,
  "provider": "salad",
  "vendor": "",
  "tool": "generate",
  "presetId": "z-image-turbo",
  "variantId": "full",
  "device": "NVIDIA GeForce RTX 3090",
  "width": 1024,
  "height": 1024,
  "steps": 8,
  "count": 1,
  "status": "done",
  "coldStart": true,
  "queueWaitMs": 320,
  "downloadMs": null,
  "loadMs": 42100,
  "inferMs": 12800,
  "totalMs": 57400,
  "peakVramMb": 14100,
  "source": "studio",
  "errorCode": ""
}
```

### 3.2 隐私红线（本地与云端共同遵守）

- **严格禁止写入本地 `runs.jsonl` 及上报 D1**：`prompt`、`negativePrompt`、参考图/产物内容、本机绝对文件路径、工作区名、API Key / Token、自定义 Endpoint URL、用户 IP。
- **云端 D1 上报字段裁剪**：
  - 受 [`site/functions/api/telemetry.js`](../../../site/functions/api/telemetry.js) 的 `MAX_PROPS_KEYS = 16`、`MAX_PROPS_CHARS = 1024` 约束，上报属性保持扁平标量：
    - `session_ready`：`{ provider, device, vramTotalMb, provisionMs, coldStart }`
    - `session_fail`：`{ provider, provisionMs, errorCode }`
    - `generate_done`：`{ tool, provider, presetId, device, count, width, height, coldStart, queueWaitMs, loadMs, inferMs, totalMs, peakVramMb, source }`（14 个键，严格 ≤ 16）
    - `generate_fail`：`{ tool, provider, presetId, errorCode, elapsedMs, source }`
  - `telemetry.enabled === false` 时完全跳过网络发送，本地 `runs.jsonl` 仍正常工作。

---

## 4. 后端改造与接口设计

### 4.1 模块划分与代码触点

| 模块 / 文件 | 职责与改动 |
| :--- | :--- |
| **新增** `server/traces.js` | 本地账本读写与聚合引擎：`recordSession()`、`recordRun()`、`querySummary(filters)`（计算总数、成功率、P50/P95、按天趋势、按 Provider / 模型分组统计）、`queryRuns(filters)`（分页明细）、`exportTraces(format)`（JSON / CSV）、`clearTraces()` |
| **修改** `server/session.js` | 在 `provision()` 起始记录 `provisionStartedAt`；进入 `ready` 时回调 `onSessionTelemetry('session_ready', ...)` 并写本地 `session` 记录；失败/超时进入错误态时记录 `session_fail` 与耗时 |
| **修改** `server/jobs/dispatcher.js` & `server/jobs/progress.js` | 透传 `queueWaitMs`、`loadMs`（从 `snapshot.load_seconds` 取）、`inferMs`（从 `results[].seconds` 汇总）、`totalMs`、`peakVramMb`、`coldStart`；终态统一写入 `traces.recordRun()` 并触发精简 `onJobTelemetry()` |
| **可选增强** `worker/daemon.py` | 现有 `JOB_STORE.record_loaded(job, load_seconds)` 已回报加载耗时；后续可补传 `download_seconds` 与 `peak_vram_mb` 字段至 `/job` 快照，Host 自动兼容读取（缺省回退 `null`） |
| **新增** `server/routes/traces.js` | 注册本地只读/管理接口并在 `server/routes/all.js` 挂载 |
| **修改** `server/telemetry.js` & `site/functions/api/telemetry.js` | 白名单 `TELEMETRY_EVENTS` / `ALLOWED_EVENTS` 新增 `'session_ready'`、`'session_fail'` |
| **修改** `site/functions/schema.sql` | 补充 Cloudflare D1 Console 聚合 SQL（无需改表结构，全部通过 `json_extract(props, ...)` 查询） |

### 4.2 本地 HTTP API（供设置页看板调用）

所有接口沿用现有本地服务鉴权（Cookie / Bearer Token），不暴露公网：

- `GET /api/traces/summary?range=7d|30d|90d|all&provider=&presetId=`
  - 返回：`{ kpis, phaseBreakdown, dailyTrend, byProvider, byModel, errorDistribution, totalRecords, fileSizeBytes }`
- `GET /api/traces/runs?range=30d&type=all|run|session&provider=&presetId=&status=&limit=50&offset=0`
  - 返回：`{ items, total, hasMore }`（按时间倒序）
- `GET /api/traces/export?format=json|csv&range=all`
  - 返回脱敏后的文件下载流（`Content-Disposition: attachment`）
- `DELETE /api/traces`
  - 清空本机 `runs.jsonl` 及归档文件，返回 `{ ok: true }`

### 4.3 Cloudflare D1 新增聚合 SQL（写入 `site/functions/schema.sql`）

1. **各算力后端唤醒耗时（中位/平均/P95）与成功率**：聚合 `session_ready` 与 `session_fail`，按 `provider` 分组，计算 `ok_rate`、平均 `provisionMs` 及通过窗口函数计算近似 P50/P95。
2. **各模型 × 后端冷启动 vs 热机生图耗时拆解**：聚合 `generate_done`，按 `provider`、`presetId`、`coldStart` 分组，输出 `avg(queueWaitMs)`、`avg(loadMs)`、`avg(inferMs)`、`avg(totalMs)`、`avg(peakVramMb)`。
3. **后端唤醒失败 TOP 错误码**：聚合 `session_fail`，按 `provider`、`errorCode` 排序，直接定位线上新用户卡在哪个启动环节。

---

## 5. 客户端设置页看板 UI 设计

### 5.1 入口与双层视图架构

- **设置抽屉新增页签**：在设置抽屉导航中增加 **「性能与统计」**（`stats`），与现有「算力配置」「外观与语言」「应用更新」并列。
- **紧凑视图（抽屉内直接可见）**：
  1. **顶部筛选栏**：时间范围分段胶囊（`7天` / `30天` / `全部`）+ 算力来源下拉筛选 + 右侧 **「展开宽屏视图」** 按钮；
  2. **4 张 KPI 概览卡（2×2 网格）**：
     - 生成总次数 & 成功率（副标：失败次数）
     - 后端平均/中位唤醒时间（如 `Kaggle 1m 28s`）
     - 端到端生图 P50 / P95（区分冷启首图 vs 热机稳态）
     - 累计节省/最常用后端与模型摘要
  3. **耗时构成堆叠条（SVG）**：按 Provider 横向对比 `排队 / 下载 / 加载 / 推理` 四段占比，一眼看出慢在哪里（Hover 浮层显示精确秒数与占比）；
  4. **近期生成量与耗时趋势（SVG 双轨微图）**：柱状显示每日成功/失败次数，折线叠加中位生图耗时；
  5. **Provider 与模型排行摘要表**：Top 5 常用组合的 P50 耗时、冷启率与成功率。

- **宽屏视图（点击「展开宽屏视图」弹出 Modal）**：
  1. **完整对比矩阵**：`Provider × 模型` 表格，支持按「总次数 / P50 / P95 / 冷启耗时 / 显存峰值 / 成功率」排序；
  2. **失败诊断分布**：横向条形图展示各 `errorCode` 命中次数与中文可读解释；
  3. **最近运行明细表**：分页查看每次唤醒与生图记录，每行内置迷你分段耗时条，支持按类型（唤醒 / 生图）、状态（成功 / 失败）、Provider、模型筛选；
  4. **数据管理栏**：
     - **「导出脱敏数据（JSON / CSV）」**：一键保存用于反馈 Bug 或离线分析；
     - **「清空本地统计」**：二次确认后调用 `DELETE /api/traces`；
     - 底部状态提示明确说明“数据仅保存在本机，不会包含提示词与图片”以及当前匿名遥测开关状态。

### 5.2 前端模块规划与体验细节

- 新增组件目录 `web/studio/settings/stats/`：
  - `SettingsStatsSection.jsx`（抽屉内紧凑看板主入口）
  - `StatsWideModal.jsx`（宽屏明细与多维对比弹层）
  - `StatsCharts.jsx`（纯 React SVG 组件：堆叠条形图、双轨趋势图、失败分布条，全部使用 CSS 变量配色，天然适配浅/深色主题与 `prefers-reduced-motion`）
- **空态设计**：首次升级无历史记录时，展示清晰的引导插图/说明卡片（“完成一次唤醒或生图后，这里将自动记录各后端启动与推理耗时”），不展示全 0 的空图表。
- **零侵入性能**：仅当用户切到「性能与统计」页签或打开宽屏视图时才请求 `/api/traces/summary`，平时不增加主界面轮询负担。

---

## 6. 分阶段实施路线与验收标准

### Phase 1：埋点补齐、本地账本与 D1 扩展（后端 + 官网函数）
- [x] 实现 `server/traces.js`（写入、滚动归档、P50/P95 聚合、分页查询、JSON/CSV 导出、清空）及单元测试；
- [x] 接入 `server/session.js`（唤醒耗时与成功/失败埋点）与 `server/jobs/dispatcher.js` / `progress.js`（分段耗时、冷启标识、峰值显存）；
- [x] 注册 `server/routes/traces.js` 并在 `server/routes/all.js` 暴露；
- [x] 更新 `server/telemetry.js`、`site/functions/api/telemetry.js`（放行 `session_ready` / `session_fail`）与 `site/functions/schema.sql`（补齐聚合 SQL）；
- **验收**：离线单测覆盖账本读写/滚动/聚合/隐私字段脱敏/遥测关闭仍记本地；跑一次真实生成后 `runs.jsonl` 与 `/api/traces/summary` 返回准确分段耗时。

### Phase 2：设置抽屉「性能与统计」紧凑看板
- [x] 在设置抽屉新增「性能与统计」页签与中英文词典（`web/dict/zh.js`、`web/dict/en.js`）；
- [x] 完成 `SettingsStatsSection.jsx` 与 `StatsCharts.jsx`（KPI 卡、SVG 耗时拆解堆叠条、每日趋势图、Provider/模型排行、空态）；
- **验收**：浅色/深色主题、中英文切换、空态与多 Provider 模拟数据下布局无溢出、SVG Hover 提示准确、客户端单测通过。

### Phase 3：宽屏明细弹层、导出清理与端到端回归
- [x] 完成 `StatsWideModal.jsx`（多维排序矩阵、失败诊断分布、可筛选分页明细表、导出 JSON/CSV、清空二次确认）；
- [x] 真机/浏览器验证宽屏弹层交互、键盘 `Esc` 关闭、焦点恢复与导出文件内容脱敏校验；
- [x] （可选跟进）在 `worker/daemon.py` 补齐 `download_seconds` 细粒度上报，使下载阶段与加载阶段在看板上完全分离。

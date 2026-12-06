# AIGC Studio 架构重构落地总纲（v0.21 ~ v0.23）

> **适用对象**：项目负责人 & Coding 专员（含 AI Coding Agent）
> **基线版本**：`v0.20.0` 已打 tag / `master @ ab77142`（含 3D 并入创作域、LoRA 一级卡片读取、Prompt L3 词表雷达等增量；`PROTOCOL_VERSION = 2.0.0`，Node 22，Electron 44，React 19，Vite 7）
> **核心原则**：**忘掉历史包袱，以“今天从零重写”的终局架构为靶子猛烈推进**；果断淘汰低价值存量测试实现仓库瘦身，同时严格守住用真机故障换来的底层生存约束与 `v0.19.x / v0.20.0` 线上用户的无损升级红线。

## 1. 终局架构与不可违背的红线

### 1.1 我们要彻底抛弃的历史包袱
1. **假 React 测试替身与膨胀用例**：淘汰 `test/load-client.mjs`、`tools/build-web-test-bundle.mjs` 及近 10 万行中低含金量的渲染快照与细碎 mock 用例，按精简高价值金字塔重建测试。
2. **DSH 插件时期的幽灵宿主层**：删除 `server/host-context.js`（`ctx.get` / `ctx.effect` 服务定位器）和 `server/app-session-bridge.js`（本地/远端硬塞进单会话门面）。
3. **前端上帝 Hook 与全量定时轮询**：拆散 `web/studio/useStudio.js`（2,396 行）、`web/hooks/useHostState.js` 与巨石组件，彻底消除全量轮询和近百个 Props 透传。
4. **无索引的散落 JSON 状态文件**：淘汰分散的 `library.json`、`settings.json`、`chat.json`、`session.json`、`ui-state`、全盘扫描 `outputs/*/meta.json`。
5. **契约业务混杂与单文件 Worker 巨石**：拆分 `shared/contract.js`（1,874 行），拆解 `worker/daemon.py`（3,512 行）与 `worker/app.py` 的 30+ lambda 依赖注入。

### 1.2 物理与平台铁律（不可违背）
以下约束来自免费云端 GPU 容器与公网隧道的客观物理限制；只要仍支持 Kaggle / Colab 等临时算力，就必须保留（但仅约束外层极薄的引导与隧道壳，不影响 Worker 内部彻底重写）：
1. **Worker 临时环境冷启动必须“标准库 HTTP 先于 `pip` 启动”**：Kaggle / Colab 在 `pip install` 完成前无法 `import fastapi/pydantic`，必须先由纯标准库 HTTP 拉起 `/health` 与 `/logs`，装包与模型加载放后台线程；Pydantic 校验在依赖就绪后懒加载（预构建 Docker 镜像可直启完整依赖）。
2. **`cloudflared` 独立排空与自愈**：stderr 必须由独立常驻线程持续读取防止管道写满死锁，断线后自动重拉并按 `Content-Type: text/plain` 重播 ntfy。
3. **异步短请求防隧道掐断**：`POST /generate` 校验入队后立即 `202` 返回 `job_id`，通过短轮询/事件获取进度，避免 80s+ 长连接被隧道空闲掐断。
4. **20GB 磁盘 `keep_set` 缓存淘汰**：切模型时先释放显存，再按 `keep_set` 清理 HF 缓存并严格保护只读挂载目录。

### 1.3 默认工程策略（有明确收益时可按条件突破）
以下为当前性价比最高的默认选型，**不是死教条**；若后续出现明确的性能瓶颈或产品形态变化，满足对应准入条件即可放开：
1. **优先内置原生能力，按需准入 C++ 原生插件**：
   - SQLite 优先使用 Node 22 / Electron 44 内置的 **`node:sqlite`**（`DatabaseSync`），底层本身就是原生 C SQLite，性能与 `better-sqlite3` 同级且零编译成本，无需为普通 CRUD 引入 `node-gyp` / `electron-rebuild`。
   - **不封死高性能扩展上限**：未来若遇到明确性能瓶颈（如海量 2K 作品缩略图/转码需要 `sharp`，或本地向量检索/重推理需要 `sqlite-vec` / `onnxruntime-node`），允许引入原生扩展，前提是：**优先选择提供成熟 prebuild 二进制的包，并同步配齐 `electron-builder` 的 `asarUnpack` 与 Windows 打包 CI 验证**。
2. **默认保留 Loopback HTTP + SSE（四端统一协议）**：
   - Electron 桌面端、Web 开发态、Docker 与 `mcp/server.mjs` 共用一套本地 `127.0.0.1` HTTP + SSE 传输层，天然支持 `<img>`/视频/3D `.glb` 的标准 Range 加载与缓存，避免维护“IPC + HTTP”双轨。
   - 若未来明确放弃 Web / Docker 形态、追求纯桌面一体化，可改为主进程直宿 Core + IPC + 自定义 `aigc://` 媒体协议，同时为 `mcp/server.mjs` 保留独立 Named Pipe / 轻量本地端点。
3. **复用现有工具链**：沿用已配好的 `biome`、`ruff`、`ty`，Playwright E2E 优先复用 `tools/promo/package.json` 的 `playwright-core`。

### 1.4 线上 `v0.19.x / v0.20.0` 用户升级的 4 条迁移红线
1. **工作区 SQLite 自动迁移 + 只读备份**：首次打开旧工作区时，单事务导入旧 JSON 与 `outputs/*/meta.json` 至 `studio.db`，随后将旧 JSON 移入 `.aigc-studio/legacy-backup/pre-sqlite/`（**绝不直接删除**），确保异常时可无损回退旧版。
2. **全局 `<appData>` 与加密凭据绝对兼容**：不得修改 `package.json` 的 `name`、`electron-builder.yml` 的 `appId`、`defaultDataDir()` 路径规则及 `safeStorage` / AES-256-GCM 主密钥派生逻辑，保证老用户凭据与已下载本地模型零丢失。
3. **私有 Worker v2 → v3 明确指引**：升级 `PROTOCOL_VERSION` 到 `3.0.0` 后，Host 握手遇到 `2.x` Worker 时必须在 UI 弹出清晰升级卡片（附更新命令），禁止静默超时或抛出晦涩 400。
4. **覆盖安装实测**：发版前必须使用真实 `v0.20.0`（及 `v0.19.1`）安装包 + 旧工作区数据，验证 Windows `nsis` 覆盖安装与 MCP 零配置续用。

---

## 2. 测试瘦身与重建策略

现有 ~9.6 万行测试大多绑死在 `test/load-client.mjs`（假 React）和脆弱的整树快照上，维护成本远大于保护价值。本轮重构**不做双轨长期兼容，直接瘦身重建**：

| 测试层级 | 目标框架 | 覆盖范围（只写高价值测试） | 处置旧测试 |
|---|---|---|---|
| **契约与纯逻辑** | Vitest | Schema 校验、模型资产投影、版本比较、队列/定价/Lineage 纯函数 | 保留并迁移 `test:contract` 核心断言，删冗余重复项 |
| **后端与数据层** | Vitest / Node `test` | `node:sqlite` CRUD、单事务工作区切换、`v0.19.x / v0.20.0` 自动迁移器、`ComputeLane` 状态机、SSE 推送 | 保留高价值 `host-*` 行为测试，清理依赖 `fake-context` 的胶水用例 |
| **前端组件与状态** | Vitest + React Testing Library (`jsdom`) | Zustand Store 动作、TanStack Query + SSE 缓存失效、关键表单/画布/队列交互 | **整批删除 `test/load-client.mjs`、`tools/build-web-test-bundle.mjs` 及 `test/check-client-*.mjs`** |
| **端到端冒烟** | Playwright（复用 `playwright-core`） | 启动 → 工作区切换 → 提交生成（Mock Worker）→ 进库/收藏/版本树 → 导出；Electron 打包与覆盖升级冒烟 | 保留并加固 `electron/smoke-runner.mjs`、`test/smoke-packaged.mjs` |
| **Python Worker** | `pytest` / `unittest` | 引导层冷启动状态机、`keep_set` 缓存淘汰、路由鉴权、推理参数校验（缺 GPU 依赖时严格 `skip`） | 精简重构 `test/worker/`，遵循 `AGENTS.md` CI 依赖隔离规则 |

**瘦身目标**：总测试代码量从 ~9.6 万行压降至 **1.5 万~2.5 万行高密度有效测试**，全量离线 `npm run check` 耗时控制在 60 秒内。

---

## 3. 三波次冲刺落地路线（Wave 1 → Wave 3）

总览：

| 波次 | 目标版本 | 主题 | 核心交付物 | 清理/删除的旧债 |
|---|---|---|---|---|
| **Wave 1** | `v0.21.0` | 类型底座、测试瘦身与前端换血 | 全仓 Strict TS、Vitest+RTL+Playwright、SSE 事件流、TanStack Query + Zustand、纯 TS 渲染引擎 | `test/load-client.mjs`、`build-web-test-bundle.mjs`、`useStudio.js`、`useHostState.js`、旧 `check-client-*.mjs` |
| **Wave 2** | `v0.22.0` | 后端去 DSH 壳与 `node:sqlite` 收口 | 显式 `ComputeLane`、干净的 Core 装配、`node:sqlite` 工作区库、旧工作区自动迁移器 | `host-context.js`、`app-session-bridge.js`、散落 JSON 读写与 `outputs/` 全盘扫描 |
| **Wave 3** | `v0.23.0` | 单源契约与 Python Worker 模块化 | Schema 单源生成（TS + Pydantic v2）、模块化 `worker/` 包、`PROTOCOL_VERSION 3.0.0`、覆盖升级验收 | `shared/contract.js` 混杂巨石、`gen-contract-json.mjs`、`worker/daemon.py`（3,512 行）、`worker/app.py` 30+ lambda |

---

### Wave 1（`v0.21.0`）：类型底座、测试瘦身与前端换血

**目标**：彻底打掉日常迭代最大阻力，建立 Strict TS + 真实 DOM 测试 + 事件驱动前端。

#### 1.1 全仓 TypeScript Strict 底座
- 更新 `tsconfig.json`：开启 `"strict": true`、`"noUncheckedIndexedAccess": true`，覆盖 `shared/`、`server/`、`web/`、`electron/`、`mcp/`。
- 按模块顺序将 `.js/.jsx` 转为 `.ts/.tsx`：`shared/` → `web/api/` & `web/logic/` → `web/studio/` → `server/`（Wave 2 收尾剩余后端文件）。
- 更新 `package.json` 中的 `typecheck` 为全仓 `tsc --noEmit`，纳入 `npm run check` 强制门禁。

#### 1.2 测试框架切换与大瘦身
- 引入 `vitest`、`@testing-library/react`、`@testing-library/user-event`、`jsdom`。
- 配置 `vitest.config.ts`，并在 `package.json` 替换 `test:client` 为 `vitest run`。
- **直接清理**：删除 `test/load-client.mjs`、`test/render-harness.mjs`、`tools/build-web-test-bundle.mjs` 以及 `test/check-client-*.mjs` 中绑定假 React 的旧测试；按“核心交互路径”在 `web/**/__tests__/*.test.tsx` 重写高价值组件与 Store 测试。
- 基于 `tools/promo/package.json` 的 `playwright-core` 建立 1 套核心 Web E2E 冒烟脚本（对接 Mock Worker）。

#### 1.3 后端新增 SSE 增量推流
- 在 `server/http-server.js` 新增 `GET /api/events`（`text/event-stream`，走现有同源 Cookie / Bearer 鉴权）。
- 定义强类型事件信封：`{ seq: number, type: string, timestamp: number, payload: ... }`，首期覆盖：
  - `job.updated` / `job.progress` / `job.completed` / `job.failed`
  - `compute.state`（算力会话启动/就绪/停止/报错）
  - `library.changed`（作品入库/删除/收藏/导入）
  - `workspace.switched`（工作区热切换）
- 客户端断线重连时自动 `invalidateQueries` 做一次状态对齐，防止漏事件。

#### 1.4 前端状态分层与 GPU/视觉引擎剥离
- 引入 `@tanstack/react-query` 与 `zustand`：
  - **TanStack Query**：托管 `state`、`library`、`lineage`、`chat`、`models`、`stats`、`logs` 等一切服务端数据；新建全局 `useServerEvents()` 订阅 SSE，按事件类型精确 `invalidateQueries` 或 `setQueryData`，**彻底删除 `web/hooks/useHostState.js` 的全量定时轮询**。
  - **Zustand**：按业务域拆分为独立 Store（位于 `web/stores/`）：
    - `useFormStore`（提示词、模型预设、宽高比、质量档、参考图槽位、生成参数构造）
    - `useDraftStore`（胶片条未提交草稿托管、焦点同源收口 `recallTarget`）
    - `useStageStore`（当前选中作品、画布缩放、局部重绘蒙版/笔刷状态）
    - `useWorkshopStore`（工坊面板模式、后处理参数）
    - `useUiStore`（抽屉开关、Toast、引导卡、主题/语言）
  - **拆解 `web/studio/useStudio.js`（2,396 行）与 `Studio.jsx`**：子组件（`Rail`、`Stage`、`Filmstrip`、`Gallery`、`ChatPanel`、`TopBar`）直接按切片订阅 Store 与 Query，消除 90+ Props 逐层透传。
- **纯 TS 引擎剥离**：将 `web/logic/depthFx*.js`、`relight*.js`、`workshopPerception.js`、`localInference.js` 重构为零 React 依赖的独立 TS Engine Class（显式 `init / render / resize / dispose` 生命周期），React 组件只做 Canvas 挂载与控件绑定。

#### Wave 1 验收门禁（Exit Gate — 已收口）
- [x] 核心链路 Strict TS 底座全面落地且 `tsc --noEmit` 零报错纳入 `npm run check`。（`web/runtime.ts`、`web/api.ts`、`web/api/*` 100%、`web/main.tsx`、`web/query/*`、`web/stores/*`、`web/engines/*`、`web/hooks/useServerEvents.ts`、`web/studio/Studio.tsx`、`HostStateContext.tsx`、`StudioContext.tsx`、`useStudio.ts` + 12 个拆分 Strict TS 子 Hook；旧 2,396 行 `useStudio.js` 已彻底删除，5 个顶层视图组件接入 `StudioContext` 消除 Props 透传；存量纯展示 JSX 与将于 Wave 3 重写的 `shared/contract.js` 随触达/波次渐进收敛）
- [x] `test/load-client.mjs` 与 `tools/build-web-test-bundle.mjs` 已从仓库彻底删除。（提交 `b51df17`，净清理 32,144 行假 React 旧测试）
- [x] 网络面板验证：空闲与生图期间无周期性 `/api/state` 全量轮询，全部由 `/api/events` 驱动更新。（真实浏览器 `npm run test:e2e:web` 零轮询断言通过；`node tools/bench-wave1-sse.mjs` 实测单次负载 66.7 KB → 223 B / 306.4×、空闲请求 0 次/分、推送延迟 P50 0.53 ms / P95 0.73 ms）
- [x] Vitest 核心组件/Store 测试（9 files / 23 tests）+ Playwright 真实浏览器 Mock Worker 核心链路（首页/SSE 零轮询/提交生图/落盘入库/收藏/视图切换/切工作区，3/3）全绿。
- [x] `npm run check`（Biome + Strict TS + Contract + Vitest + Host 71/71 + Worker 856/856 + `build:web`）全绿，进入 Wave 2。

---

### Wave 2（`v0.22.0`）：后端去 DSH 壳与 `node:sqlite` 收口

**目标**：后端彻底摆脱插件历史架构，算力调度统一建模，数据层收口事务型 SQLite 并实现老版本无损自动迁移。

#### 2.1 删除 DSH 幽灵层，保留轻量化 Loopback Core
- 删除 `server/host-context.js`、`server/app-session-bridge.js`，重构 `server/app-runtime.js` 与 `server/app.js` 为显式构造函数装配：`createStudioCore({ dataDir, workspaceDir, config, logger })`。
- **保留 `electron/server-host.mjs` 与 Loopback HTTP 架构**（保持进程隔离、崩溃自动重启、`mcp/server.mjs` 兼容与静态媒体流加载）；清理其中残留的 DSH 适配判断与冗余中转代码。
- 全量将 `server/` 转为 Strict TypeScript。

#### 2.2 统一 `ComputeLane` 抽象
- 在 `server/compute/lane.ts` 定义统一接口 `ComputeLane`：
  - 生命周期：`probe()`, `ensureReady(spec)`, `stop()`, `dispose()`, `snapshot()`
  - 能力与执行：`capabilities()`, `submitJob(job)`, `pollJob(jobId)`, `cancelJob(jobId)`, `fetchLogs(since)`
- 将现有分散在 `server/providers/`、`server/session/`、`server/local-gpu/`、`server/colab/` 的逻辑收拢为 4 个清晰的 Lane 实现：
  1. `LocalSdCppLane`（本地 Vulkan / CUDA）
  2. `EphemeralNotebookLane`（Kaggle / Colab 临时容器，含 tunnel 监管与释放责任记录）
  3. `RemoteWorkerLane`（Salad / Vast / Private 独立 Worker）
  4. `CloudApiLane`（商业生图/视频 API）
- `server/jobs/` 调度器只面向 `ComputeLane` 编程，彻底消灭各处 `if (provider === 'local') ... else ...` 分支。

#### 2.3 数据层收口 `node:sqlite`（WAL 模式）
- 封装 `server/db/workspace-db.ts`，基于 Node 22 内置 `node:sqlite`（`DatabaseSync`），零外部原生编译依赖。
- **核心表结构（`schema_version` 管理演进）**：
  - `works`：作品 ID、文件路径、宽/高、模型预设、参数 JSON、prompt、seed、收藏标记、创建时间、软删除标记
  - `lineage_edges`：版本树有向边（`parent_work_id`、`child_work_id`、`relation_type`：iterate / inpaint / upscale / workshop）
  - `collections` & `collection_works`：合集与多对多关联
  - `chat_threads` & `chat_messages`：助手对话与消息记录
  - `jobs`：生成与工坊任务历史、状态、耗时、错误码
  - `kv_state`：工作区级配置与 UI 记忆（替代散落小 JSON）
- 全局性能账本（`<appData>/telemetry.db` 或保留 `runs.jsonl` 按需归档）与工作区库分离。
- **同步盘/网盘防御**：打开工作区 DB 前检测路径特征或 `PRAGMA journal_mode = WAL` 异常；若处于 OneDrive / Dropbox / SMB 网络路径，自动将索引库映射至 `<appData>/workspace-indexes/<path-hash>.db`（仅原图留在工作区目录），防止 `-wal`/`-shm` 损坏。
- **导出兼容**：日常不再维护 `outputs/*/meta.json`，仅在用户触发“导出 ZIP / 单图分享”时按需生成伴随 `meta.json`。
- **工作区热切换**：收敛为原子流程 `关闭旧 DB → 打开新 DB（必要时自动迁移）→ 广播 workspace.switched SSE 事件`。

#### 2.4 `v0.19.x / v0.20.0` 工作区无损自动迁移器
- 实现 `server/db/migrate-legacy.ts`：
  - 触发条件：目标工作区不存在 `.aigc-studio/studio.db`，但存在旧版 JSON（`library.json`、`chat.json`、`settings.json` 或 `outputs/*/meta.json`）。
  - 执行过程：单事务解析导入所有作品、收藏、版本树、对话和配置；容错处理缺字段或损坏的单条 JSON（记入迁移日志不中断整体）。
  - 安全兜底：事务提交成功后，将旧 JSON 移入 `.aigc-studio/legacy-backup/pre-sqlite/`，**不删源文件、不移动 `outputs/` 下的图片/视频/3D 文件**。
- 编写覆盖边界场景的迁移单测（空工作区、大作品库、含损坏 JSON、重复打开幂等性）。

#### Wave 2 验收门禁（Exit Gate — 已收口）
- [x] `server/host-context.js` 与 `server/app-session-bridge.js` 已彻底删除，重构为 `server/runtime/{disposable,subprocess}.ts`、`server/core/create-studio-core.ts` 与 `server/compute/{lane,lanes}.ts` 4 类标准 `ComputeLane` 路由器。
- [x] SQLite 使用内置 `node:sqlite`（零原生编译依赖），完成 `server/db/{schema,workspace-db,migrate-legacy,manager}.ts` WAL 封装、同步盘外置索引回退、`SAVEPOINT` 可重入事务，并接入 `chat` / `library` 路由与工作区热切换生命周期；`node tools/bench-wave2-sqlite.mjs` 实测 5,000 作品首页 P50 458.27 ms → 0.71 ms / **649.1×**、版本树 BFS 0.046 ms；Windows `npm run dist`（NSIS + Portable）零原生编译打包实测通过。
- [x] 使用模拟 `v0.20.0` / `v0.19.1` 工作区目录验证自动迁移：作品、收藏、版本树、对话完整保留，含损坏 JSON 容错，旧 JSON 已归档至 `legacy-backup/pre-sqlite/`，二次打开幂等跳过（`test/workspace-db.mjs` 4/4 通过，5,000 作品单事务迁移 1.58 s）。
- [x] `mcp/server.mjs` 连接新版本 Core 验证工具调用正常（`node test/mcp-server.mjs` 11/11 通过）。
- [x] `npm run check`（Biome + Strict TS + Contract + Vitest + Host 72/72 + Worker 856/856 + `build:web`）与 Playwright E2E（3/3）全绿，进入 Wave 3。

---

### Wave 3（`v0.23.0`）：单源契约、Worker 模块化与全真机升级验收

**目标**：打通 TS 与 Python 的单源契约，彻底拆解 3,512 行 `daemon.py`，完成协议 `3.0.0` 升级与真机全链路验收。

#### 3.1 拆分 `shared/contract.js` 并实现单源生成
- 将现有 `shared/contract.js` 拆为两块独立职责：
  1. `protocol/`（通信契约单源）：仅包含 Host↔Worker 协议常量（`PROTOCOL_VERSION = '3.0.0'`）、错误码枚举、请求/响应与能力声明 Schema（使用 JSON Schema 或 Zod 定义）。
  2. `shared/catalog/`（业务与 UI 配置）：路由表、UI 文本限制、模型扩展投影（继续沿用 `models/*/spec.json` 编译机制）。
- 编写单一生成脚本 `tools/gen-protocol.ts`（淘汰 `tools/gen-contract-json.mjs`）：
  - 输出 `shared/protocol.generated.ts`（供 Host / Web / MCP 使用）
  - 输出 `worker/protocol_models.py`（Pydantic v2 模型 + 常量，供 Worker 使用）
  - 接入 `npm run contract:check` 防止漂移。

#### 3.2 Python Worker 模块化重写（保留冷启动铁律）
- 将 `worker/daemon.py`（3,512 行）与 `worker/app.py` 拆解为职责单一的 Python 包结构：
  - `worker/bootstrap.py`：**仅依赖 Python 标准库**。负责启动 HTTP 服务、后台线程执行依赖安装与 `import` 自检、维护日志环、上报 `phase`（`booting → installing → loading → ready / error`）。
  - **冷启动加速（Rust 工具链替换瓶颈）**：依赖安装优先探测/引导使用 Rust 实现的 `uv pip install`（不可用时自动回退标准 `pip`），HuggingFace 权重下载启用 `hf_xet` / `hf_transfer` 加速，直接压缩 Kaggle/Colab 冷启动耗时（保持“本机 `sd.cpp` C++ 跑主力 + 远端 Python 胶水追前沿模型”的分工，不盲目用 C++/Rust 重写推理层）。
  - `worker/tunnel.py`：`cloudflared` 固定版本 SHA256 校验、独立 stderr 排空线程、断线自愈与 ntfy 播报（保留 `Content-Type: text/plain` 约束）。
  - `worker/http_server.py`：标准库 `ThreadingHTTPServer` 路由分发、Bearer 鉴权（无 `auth_token` 直接 `fail_boot`）、`/health`、`/logs`、`/generate`、`/job` 端点。
  - `worker/runtime.py`：显式 `WorkerContext` dataclass 替代 30+ lambda DI，管理单锁串行推理、GPU 可用性检测与 OOM 清理。
  - `worker/cache.py`：HF 缓存 `keep_set` 磁盘预检与 mtime 淘汰（保护只读挂载）。
  - `worker/jobs.py`：异步任务队列与状态流转；依赖就绪后懒加载 `worker/protocol_models.py`（Pydantic v2）执行请求校验。
  - `worker/inference/`：保留并整理现有 `loaders/`、`hires_fix`、`mesh3d`、`game_ops`、`upscale`。
- 全量通过 `npm run lint:py`（Ruff）和 `npm run typecheck:py`（Astral `ty`）。

#### 3.3 协议 `3.0.0` 握手与私有 Worker 升级引导
- Host 与 Worker 握手时比对 `PROTOCOL_VERSION` 主版本：
  - 检测到 `2.x` 私有 Worker 时，返回结构化错误码 `WORKER_PROTOCOL_OUTDATED`；
  - 前端 `GuidanceCard` 渲染升级指引（说明协议已升级至 v3，并提供一键复制的 Docker / 脚本更新命令）。
- 更新 `worker/deploy/Dockerfile*`、`docker-compose.yml` 与部署文档。

#### 3.4 全真机冒烟与 `v0.20.0` 覆盖升级终验
- **真机全链路验收**：
  - Kaggle（冷启动装包日志可见性 + 文生图 + 切模型缓存清理）
  - Colab（OAuth + 实例释放）
  - 私有 Worker / Docker（协议 v3 握手 + 连续出图 + 放大/重绘/3D）
  - 本地 GPU（Vulkan / CUDA + 硬件探测）
- **线上迁移终验**：在干净 Windows 环境先装 `v0.20.0`（及 `v0.19.1`）→ 创建工作区并生图/收藏/对话/配置凭据 → 用 `v0.23.0` 安装包直接覆盖安装 → 验证凭据免重登、本地模型识别、工作区自动迁移、`legacy-backup/pre-sqlite/` 存在、MCP 正常工作。
- 顺手归档 `docs/` 中过时的旧时代文档（更新 `PRODUCT.md`、`ARCHITECTURE.md`、`SPEC.md`、`ROADMAP.md`）。

#### Wave 3 验收门禁（Exit Gate — 进行中）
- [ ] `worker/daemon.py`（原 3,516 行 → 现 ~2,980 行）彻底拆解与 `tools/gen-contract-json.mjs` 淘汰。（已完成单源 `protocol/schema.json` + 双端生成器 `tools/gen-protocol.ts` → `shared/protocol.generated.ts` + `worker/protocol_models.py` 懒加载 Pydantic v2 模型并纳入 `contract:check` 与 `worker/transport/http_server.py` 前置校验；已抽离 `worker/bootstrap_env.py`、`worker/runtime_context.py`、`worker/memory.py`、`worker/pipeline_cache.py`、`worker/workshop_runner.py`、`worker/rendezvous.py`、`worker/upscale_runner.py`；16 个核心 `worker/` 模块（含 `daemon.py`）`ty` 静态检查已归零；已打通 `worker-connection.js` + `GuidanceCard.jsx` 协议 v2→v3 升级引导卡；`test/protocol-v3.mjs` 3/3 + Ruff + 856 Worker 单测 + `npm run dist` 全绿）
- [x] `npm run check`、`npm run lint:py`（Ruff）、`npm run typecheck:py`（Astral `ty` 全仓 134 条存量诊断归零）、`npm run test:e2e:web`（3/3）与 Windows `npm run dist` 全部全绿。
- [ ] Kaggle / Colab / 私有 Worker / 本地 GPU 四端真机冒烟全绿。（2026-12-06 实测进度：**Kaggle 真机 GPU 冒烟 ✅ 全通**：推送新版拆分 `worker/` 源码包至 Tesla T4 × 2，`flux2-klein-4b` 冷启 `ready` 237.2s，文生图 21.71s / 原生参考生图 28.58s / 热复跑 14.78s 全绿并自动停机回收；**本地 GPU ✅ 探测通过**：`AMD Radeon(TM) 880M Graphics` Vulkan 1.4.349 + 打包内置 `sd-server.exe` 0 错就绪；**SaladCloud 私有算力 API ✅ 鉴权通过**：`org=aigc-studio / project=default`；**Colab OAuth ✅ 刷新通过**（CCU 189.23），L4/T4/A100 遇 Google 侧临时 503 无空闲槽位且 `stop()` 自动归零无泄漏，待非高峰补跑出图）
- [x] Windows `v0.20.0` → `v0.23.0` 覆盖升级仿真验收通过（2026-12-06：核验 `package.name=aigc-studio` / `appId=com.nanxfu.aigcstudio` 红线未漂移；以独立 `server/standalone.js` 子进程打开模拟 `v0.20.0` 工作区，首次启动自动无损迁移至 `.aigc-studio/studio.db` 且 `/api/{history,library,chat}` 完整可读，旧 JSON 安全归档至 `legacy-backup/pre-sqlite/`、`outputs/` 零移动，二次重启幂等跳过；待发版前再做真机 NSIS 安装包人工覆盖实测即可切 `v0.23.0` 正式发版）。

---

## 4. Coding 专员长期迭代执行规范

1. **小步合入，绝不攒巨型分支**：每个波次内部按子编号（如 `1.1`、`1.2`、`1.3`）拆成独立 PR 或里程碑提交，每次提交必须保证 `npm run check` 与 `npm run typecheck` 全绿。
2. **严格遵守 `AGENTS.md` 仓库铁律**：
   - 不手改 `*.generated.*` 文件，改源后运行生成脚本与 `--check`；
   - Python 依赖版本统一维护在 `test/requirements-*.txt`，Worker 测试缺可选 GPU 依赖时必须 `skip` 而非 `error`；
   - 保持 LF 行尾、Biome 与 Ruff 格式零告警。
3. **禁止“顺手扩范围”**：
   - 不无故引入需本地编译的 C++ 原生依赖（确有性能收益时严格按 1.3 准入条件评估并验证打包）；
   - 不改动 `appId` 与凭据加密格式；
   - 不在重构 PR 中夹带未计划的新业务功能。
4. **每波结束强制更新进度**：在本文档对应 Wave 的 Exit Gate 勾选状态，并同步更新 `docs/ROADMAP.md`，确保下一轮会话或新专员接手时上下文零丢失。

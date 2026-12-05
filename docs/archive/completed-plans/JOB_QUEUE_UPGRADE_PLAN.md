# 任务队列升级与多通道调度规划（JOB_QUEUE_UPGRADE_PLAN）

> **日期**：2026-12-02
> **状态**：Phase 1–4 已实现，离线回归与本机 GPU / 商业 API 冒烟通过（2026-12-02）；双 GPU 冷启动、CUDA 工坊及持续压测待补
> **产品定位**：后台调度能力全面升级，前端交互坚持**顶栏轻弹层（`QueuePopover`）**形态——强内核、轻界面、零外部中间件。

---

## 1. 背景与现状基线

当前任务队列由以下核心文件承载：

- 后端队列与执行引擎：`server/jobs/queue.js`（2773 行）
- 路由层：`server/routes/jobs.js`
- 前后端共享契约：`shared/contract.js`
- 顶栏轻弹层 UI：`web/studio/QueuePopover.jsx`、`web/logic/queue.js`

当前实现是**纯内存、全局单槽位（`this.running`）、严格 FIFO** 的串行队列，存在四个结构性瓶颈：

1. **异构算力互卡**：无状态商业 API（`cloud-api`）、本机轻量工坊（`local-workshop`）、本机 GPU（`local-gpu`）与远端 GPU（Kaggle / Colab / Salad / 私有 Worker）共用同一个 `this.running` 槽位。远端冷启动或慢速 3D/视频任务会直接阻塞无需 GPU 的云端生图与本机抠图/PBR。
2. **模型与算力切换抖动**：队列按严格 FIFO 派发，交替提交不同模型或算力源（如 `Flux → Qwen → Flux`）会频繁触发权重卸载重载与容器重建。
3. **长队列不可控与容错弱**：仅支持 `submit` / `cancel` / `list` / `get`。缺少暂停/恢复、置顶/重排、原生后端重试（含多张失败仅补跑剩余张数）、瞬态错误自动退避重试与批量操作；UI 重试入口仅对当前 `focusedJob` 开放。
4. **易丢任务且缺乏编排能力**：进程重启即清空 `pending`；批量抽卡或 Agent 投递的子任务平铺刷屏，且不支持声明式前后置串联（如 `文生图 → 放大 → 抠图/PBR/3D`）。

---

## 2. 设计原则与非目标（红线）

### 2.1 设计原则

- **内核做强、前端保轻**：复杂调度、重试、持久化、依赖解析全部在 Host 侧完成；`QueuePopover` 保持 ~380px 宽度与轻弹层心智，不做常驻侧栏或节点画布。
- **契约向后兼容**：所有新增字段与路由均遵循 `shared/contract.js` 增量扩展原则，不破坏现有 `/api/generate`、`waitFor`、MCP Server 及旧客户端行为。
- **模块化拆分**：`server/jobs/queue.js` 已接近 2800 行，实施过程中应逐步抽离：
  - `server/jobs/scheduler.js`：通道映射（Lane）、并发占位、优先级与亲和性选单、DAG 依赖就绪判定；
  - `server/jobs/store.js`：工作区队列快照持久化、大体积 base64 载荷剥离与清理、重启恢复加载。

### 2.2 非目标（禁止事项）

- **禁止引入外部消息队列/数据库**（如 Redis、BullMQ、SQLite 重依赖）：桌面端单机宿主采用内存调度 + 原子 JSON 文件落盘即可。
- **禁止重启后自动盲跑**：恢复出的未完成任务必须处于暂停/待确认态，绝不自动拉起云端付费算力或消耗商业 API 额度。
- **禁止引入节点画布编辑器**：多步串联通过 `dependsOn` + `inputBinding` 声明式表达，不造 ComfyUI 式复杂画布。

---

## 3. 契约与数据结构增量

### 3.1 `job` 增量字段（`publicView` 同步透出）

以下字段全部可选，未提供时退化为当前默认行为：

```js
{
  // Phase 1
  priority: 0,                      // 整数，默认 0；越大越优先，同优先级按入队顺序
  retryOf: null,                    // string | null：由哪个失败任务重试/补跑而来
  attempt: 1,                       // number：当前执行次数（1 起）
  maxAttempts: 2,                   // number：瞬态错误自动重试上限（默认 2，可配置为 1 关闭）

  // Phase 2
  lane: 'remote-gpu',               // 'remote-gpu' | 'local-gpu' | 'local-workshop' | 'cloud-api'

  // Phase 4
  groupId: null,                    // string | null：批次/实验组 ID（如 g_a1b2c3）
  groupLabel: null,                 // string | null：批次展示名（如 "Flux 扫 4 组 Seed"）
  dependsOn: [],                    // string[]：前置任务 ID 列表
  inputBinding: null,               // { referenceFromJob?: string, imageIndex?: number } | null
  upstreamError: null,              // 'upstream_failed' | 'upstream_cancelled' | null
}
```

### 3.2 `GET /api/jobs` 的 `queue` 统计扩展

保留旧字段 `running` 与 `pending` 保证旧客户端兼容，增量补充通道与控制态：

```js
queue: {
  running: 'j_xxx' | null,          // 兼容旧字段：优先返回 remote-gpu/local-gpu 运行中 ID，否则任一运行中 ID
  pending: 5,                       // 兼容旧字段：总待办数
  paused: false,                    // 是否已暂停派发新任务
  affinityBatching: true,           // GPU 通道是否开启同模型/同算力聚类调度
  lanes: {
    'remote-gpu':     { running: ['j_1'], pending: 3, concurrency: 1 },
    'local-gpu':      { running: [],      pending: 0, concurrency: 1 },
    'local-workshop': { running: ['j_2'], pending: 1, concurrency: 2 },
    'cloud-api':      { running: ['j_3', 'j_4'], pending: 0, concurrency: 3 },
  },
  recoverableCount: 0,              // 重启后待用户确认恢复的任务数（Phase 3）
}
```

### 3.3 新增路由契约（注册于 `shared/contract.js` `ROUTES`）

| 阶段 | 路由名 | Method & Path | 请求体 | 语义 |
| :--- | :--- | :--- | :--- | :--- |
| Phase 1 | `queueControl` | `POST /api/queue/control` | `{ action: 'pause' \| 'resume' \| 'cancel-pending' \| 'retry-failed' \| 'set-policy', affinityBatching?: boolean }` | 队列级控制与策略切换 |
| Phase 1 | `jobReorder` | `POST /api/job/reorder` | `{ id: string, action: 'top' \| 'move', beforeId?: string }` | 调整 `queued` 任务顺序或置顶 |
| Phase 1 | `jobRetry` | `POST /api/job/retry` | `{ id: string, remainingOnly?: boolean }` | 复用原任务快照重入队；支持部分失败仅补跑剩余张数 |
| Phase 3 | `queueRecovery` | `POST /api/queue/recovery` | `{ action: 'resume' \| 'discard' }` | 处理重启后加载的未完成任务快照 |
| Phase 4 | `jobsBatch` | `POST /api/jobs/batch` | `{ groupLabel?: string, items: GenerateRequest[] }` | 一次提交一组关联任务（支持组内相对索引依赖） |
| Phase 4 | `jobGroupAction` | `POST /api/job/group-action` | `{ groupId: string, action: 'cancel' \| 'retry-failed' }` | 对指定批次一键取消或重试失败项 |

---

## 4. 分阶段实施路线与验收标准

### Phase 1：队列可控性与容错

**目标**：让现有单队列变得随时可控、失败可一键补跑、瞬态抖动不中断挂机。

- **核心改动**：
  1. **暂停 / 恢复（Pause / Resume）**：新增 `this.paused`。暂停后不再从 `pending` 取新任务，已在 `running` / `waiting-session` 的任务自然跑完；恢复后立刻触发 `runNext()`。
  2. **插队 / 重排（Reorder）**：仅允许对 `status === 'queued'` 的任务操作。`action: 'top'` 移至队首并提升 `priority`；`action: 'move'` 移动到指定 `beforeId` 之前。
  3. **原生重试与部分补跑（`retry(id, { remainingOnly })`）**：
     - 校验原任务处于 `failed` 或 `cancelled` 终态；
     - 深拷贝原任务请求快照（`params / presetId / provider / variantId / runtimePlan / reference / references / saveTo / tool`），生成新 `jobId` 并记录 `retryOf`；
     - 若原任务 `count > 1` 且已有 `kept = job.output?.images?.length > 0` 张落盘，`remainingOnly !== false` 时将新任务 `count` 设为 `total - kept`，并在有固定 `seed` 时偏移 `seed + kept`，避免重复生成已成功的图片。
  4. **批量控制**：`cancel-pending` 取消全部 `queued` 任务（不动 `running`）；`retry-failed` 批量重试队列中最近失败的任务。
  5. **瞬态错误自动退避重试**：
     - 在 `runNext` 失败收尾前判定 `isTransientError(job.error)`（仅限网络超时、远端 Worker 瞬断、Cloud API `429`/`502`/`503`/`504`；**明确排除** `cancelled`、`stopped`、`invalid_request`、显存不足 OOM、鉴权失败）；
     - 若 `job.attempt < job.maxAttempts` 且未取消，递增 `attempt`，延迟退避（如 2s → 5s）后重新放回 `pending` 队首，并更新 `stage` 为「瞬态异常，自动重试中 (2/2)」。
- **涉及文件**：`shared/contract.js`、`server/jobs/queue.js`、`server/routes/jobs.js`、`web/api/`、`web/studio/QueuePopover.jsx`、`web/dict/{zh,en}.js`。
- **验收标准**：
  - [ ] 离线单测覆盖：暂停不打断 running、恢复继续派发、置顶与移动顺序正确、非 `queued` 重排返回 400。
  - [ ] 离线单测覆盖：4 张任务第 3 张失败时，`retry({ remainingOnly: true })` 自动以 `count=2` 补跑；瞬态错误自动重试成功与超限失败两种路径。
  - [ ] 前端验证：`QueuePopover` 头部可暂停/继续与展开更多菜单；任意失败行可直接点重试，不再局限于 `focusedJob`。

---

### Phase 2：多通道并发（Lanes）+ 亲和性调度

**目标**：彻底消除异构算力队头阻塞，降低 GPU 通道内切模型与换容器的冷启动开销。

- **核心改动**：
  1. **抽离调度器 `server/jobs/scheduler.js`**，定义通道映射 `laneOf(job)` 与默认并发度：
     - `WORKSHOP_TOOLS.includes(job.tool) && job.execution === 'local'` → `local-workshop`（并发 2）
     - `isCloudApiProvider(job.provider)` → `cloud-api`（并发 3）
     - `job.provider === 'local-gpu'` → `local-gpu`（并发 1）
     - 其余远端算力（Kaggle / Colab / Salad / 私有 Worker）→ `remote-gpu`（并发 1）
  2. **独立槽位派发**：
     - 将单对象 `this.running` 替换为 `this.runningByLane`（`Map<lane, Set<job>>`）；
     - `runNext(targetLane?)` 检查各通道当前活跃数是否小于 `concurrency`，彼此互不阻塞；
     - `cancel(id)` 在释放 `waiting-session` 槽位时只释放对应通道槽位；`releaseAutoStartedSession()` 仅检查 `remote-gpu` 通道是否已清空，防止 `cloud-api` 或 `local-workshop` 任务干扰远端会话回收。
  3. **亲和性合批（Affinity Batching）**：
     - 默认开启（可通过 `POST /api/queue/control` 开关）；
     - 仅作用于 `remote-gpu` / `local-gpu` 通道，且**绝不覆盖显式高优先级（`priority > 0`）**；
     - 选单规则：同优先级内，优先挑取 `(provider, presetId, variantId)` 与当前已就绪 Session 一致的 `queued` 任务，其次按同模型聚类，最后按 FIFO。
- **涉及文件**：`server/jobs/scheduler.js`（新建）、`server/jobs/queue.js`、`web/logic/jobs.js`、`web/studio/QueuePopover.jsx`。
- **验收标准**：
  - [ ] 离线单测覆盖：`remote-gpu` 卡在 `waiting-session` 时，`cloud-api`（3 并发）与 `local-workshop`（2 并发）任务可立即并发完成，不互相阻塞。
  - [ ] 离线单测覆盖：向 `remote-gpu` 连续提交 `[A, B, A]`（同优先级）时，在 A 已就绪条件下实际执行顺序为 `A → A → B`；若 B 被置顶（`priority > 0`），则执行顺序为 `A → B → A`。
  - [ ] 回归验证：原有 `releaseAutoStartedSession`、`cancel` 合作式停止、`waitFor` 事件唤醒全部通过。

---

### Phase 3：轻量持久化与重启恢复

**目标**：关闭客户端或宿主异常重启后，未执行的排队任务不丢失，且恢复过程零隐性计费风险。

- **核心改动**：
  1. **新增存储模块 `server/jobs/store.js`**：
     - 状态文件路径：`<workspace>/.aigc/queue-state.json`，采用「写 `.tmp` → `rename`」原子落盘，并在状态变更时做 200ms 节流刷盘（`dispose()` 时同步落盘一次）；
     - **大体积二进制剥离**：若任务携带 `reference.imageB64` 或 `reference.maskB64`，入队时将其解码写入 `<workspace>/.aigc/queue-blobs/<jobId>.{ref,mask}.bin`，JSON 中仅保存相对路径引用；任务进入终态或被丢弃时删除对应 blob 文件。
  2. **重启恢复流程**：
     - 宿主初始化 `JobQueue` 时读取 `queue-state.json`；
     - 将上次未进入终态的任务（原 `queued` / `waiting-session` / `running`）统一标记为 `queued` 并放回 `pending`，同时置 `this.paused = true` 与 `this.recoverableCount = N`；
     - **安全护栏**：`paused === true` 期间绝不自动调用 `session.start()` 或发起任何远端/云端请求；
     - 用户调用 `POST /api/queue/recovery`：
       - `action: 'resume'`：清零 `recoverableCount`、`this.paused = false`、触发各通道 `runNext()`；
       - `action: 'discard'`：将待恢复任务统一置为 `cancelled`、清理关联 blob 文件、恢复队列为空闲态。
- **涉及文件**：`server/jobs/store.js`（新建）、`server/jobs/queue.js`、`server/routes/jobs.js`、`server/workspace.js`（切换工作区时正确隔离各自快照）、`web/studio/QueuePopover.jsx`。
- **验收标准**：
  - [ ] 离线单测覆盖：含 base64 参考图/蒙版的任务入队 → 模拟 `dispose()` 重建 `JobQueue` → 验证 `paused === true` 且未触发任何网络/会话调用 → 调用 `resume` 后正确读回 blob 完成出图。
  - [ ] 离线单测覆盖：调用 `discard` 后 `.aigc/queue-blobs/` 无残留文件；工作区切换时两套工作区队列快照互不串扰。

---

### Phase 4：任务组（Batch）与轻流水线（`dependsOn`）

**目标**：支持批量实验折叠管理与多步无人工干预串联，同时赋能 Studio 快捷组合与 Agent / MCP 自动化。

- **核心改动**：
  1. **批次分组（`groupId` / `groupLabel`）**：
     - `POST /api/jobs/batch` 接收 `{ groupLabel, items }`，统一分配 `groupId` 并校验每个子项（任一参数非法时整批拒绝，不留半截脏任务）；
     - `POST /api/job/group-action` 支持整组取消待办或整组重试失败项。
  2. **轻 DAG 依赖调度（`dependsOn` + `inputBinding`）**：
     - `jobsBatch` 允许子项通过 `dependsOnIndex: [0]` 引用同批次前置项，服务端入队时自动解析为真实的 `dependsOn: [job0.id]` 并做环检测（拒绝循环依赖）；
     - 调度器 `pickNext()` 只挑选所有 `dependsOn` 均为 `done` 的任务；
     - **级联失败收敛**：当某个上游任务进入 `failed` 或 `cancelled` 终态时，递归将依赖它的所有 `queued` 下游置为 `cancelled`（记录 `upstreamError: 'upstream_failed' | 'upstream_cancelled'`），并唤醒其 `waitFor` 等待者；
     - **动态产物绑定**：下游任务开始执行前，若配置了 `inputBinding.referenceFromJob`，自动从上游已完成任务的 `output.images[imageIndex ?? 0].path` 注入参考图路径，支持跨通道串联（例如 `cloud-api` 文生图 → `local-workshop` 抠图/PBR → `remote-gpu` 图生 3D）。
  3. **Agent / MCP 协同**：
     - Agent 批量抽卡工具自动附带 `groupId` / `groupLabel`，避免多条探索任务把顶栏弹层刷爆；
     - MCP `generate` 工具可选透传 `dependsOn` / `groupId`，支持外部客户端一次性投递整条管线。
- **涉及文件**：`server/jobs/scheduler.js`、`server/jobs/queue.js`、`server/routes/jobs.js`、`server/tools.js`、`mcp/server.mjs`、`web/studio/QueuePopover.jsx`。
- **验收标准**：
  - [ ] 离线单测覆盖：`A → B → C` 跨通道流水线（`cloud-api` → `local-workshop` → `remote-gpu`）自动注入上游产物并依次完成。
  - [ ] 离线单测覆盖：上游 A 失败或被取消时，B 与 C 立即级联置为 `cancelled`（带 `upstreamError`）并唤醒 `waitFor`；循环依赖提交被 400 拒绝。
  - [ ] 前端验证：同一 `groupId` 默认折叠为单行聚合进度卡，展开后可见子任务与 `↳ 等待前置` 依赖微标，支持整组取消/重试失败。

---

## 5. 顶栏轻弹层（`QueuePopover`）交互规格

在保持现有 `.ofs-queue-popover` 轻弹层体量（约 360–420px 宽）的前提下，控制视觉复杂度：

1. **头部紧凑控制区**：
   - 标题右侧仅放 2 个紧凑图标按钮：`暂停 / 继续` 切换按钮 + `更多 (···)` 菜单。
   - `更多` 菜单内收纳低频操作：「同模型优先聚类（开关）」「重试全部失败」「取消全部待办」「清空已完成」。
   - 队列处于暂停态时，顶栏入口胶囊与弹层副标题同步显示「已暂停」。
2. **重启恢复轻横幅（Phase 3）**：
   - 仅当 `recoverableCount > 0` 时渲染在 `PipelineBar` 上方，单行紧凑样式：`上次有 N 个未完成任务` + `[继续]` + `[丢弃]`；平时完全不占位。
3. **运行中多通道展示（Phase 2）**：
   - 不新增多 Tab，沿用现有 `active` 分组自然列出全部并行任务；
   - 每条任务元数据行增加一个轻量通道胶囊（如 `云端API`、`本机GPU`、`本机工坊`、`Colab·L4`），一眼区分并行来源。
4. **待办与失败行悬停微操作（Phase 1）**：
   - `queued` 任务行默认保持干净，悬停或键盘聚焦时在行尾浮现 `置顶` 与 `取消` 按钮；
   - 所有 `failed` 任务行均直接提供 `重试` 按钮；若有部分已落盘产物，tooltip 明确提示「补跑剩余 N 张」。
5. **批次折叠卡与链路微标（Phase 4）**：
   - 同一 `groupId` 下 >= 2 条任务时，默认折叠为单行聚合卡（显示 `groupLabel`、`done/total`、整体进度条及悬停整组取消/重试），点击原地展开子项；
   - 存在未满足 `dependsOn` 的任务在待办区缩进一级并显示 `↳ 等待前置` 灰标，不引入复杂连线。

---

## 6. 交付与回归建议

- **逐 Phase 独立合入**：每个 Phase 均可独立上线与回归，无需等待 4 个阶段全部做完。
- **测试基线**：每完成一个 Phase，必须补充对应 Node 离线测试（覆盖调度状态机、异常边界与契约校验），并运行现有队列与客户端测试套件确保零回归。
- **文档联动**：各 Phase 落地时同步更新 `docs/SPEC.md` 对应契约小节与 `docs/ROADMAP.md` 进度状态。

## 7. 本次实现记录（2026-12-02）

- 已抽离 `scheduler.js`（通道、亲和性、依赖就绪、瞬态错误）、`controls.js`（队列操作、重试、批次与恢复）、`store.js`（快照与 blob）；执行器继续复用既有逐张生成、落盘和合作式取消链路。
- 两个 GPU 通道使用独立 SessionManager 与会话记录目录；每次异步执行固定自己的会话连接。兼容 `running` 读数与原有 HTTP / MCP 返回形状。
- 保留 `generate_timeout` 的“远端结果尚未确认”状态文案，且不自动重试。新宿主的原生行操作支持显式补跑；旧宿主回退保持原有禁用重复生成的交互。
- 已完成任务的上传参考图/蒙版 blob 会清理，因此重启后的终态任务无法重放已清理的上传输入；尚未完成的恢复项保留完整输入。持久化由应用装配启用，独立内存队列/测试可不启用。
- UI 保留 412px 上限轻弹层，增加队列控制、恢复提示、通道信息、所有普通失败项重试与跨状态批次聚合。批次展开沿用活动/待办/待看分组。
- 离线新增 `test/jobs-upgrade.mjs`（15 项，含真实逐张补跑、恢复、会话连接隔离、完整批次列表及旧桥种子兜底）和 `test/check-client-queue.mjs`（3 项）。契约 5/5、客户端 38/38、Host 56/56；原有 jobs-wait 54/54、jobs-provider 9/9。浅/深色与 390px 窄屏已用真实 Chromium 检查。
- 主应用与 site 构建通过。后续真实调用完成本机/商业 API 并发、输入绑定、原生重试、部分补跑与正常/异常重启恢复，修复逐张种子元数据，范围与剩余验收见 [真实验收记录](../reports/JOB_QUEUE_LIVE_ACCEPTANCE_20261202.md)。

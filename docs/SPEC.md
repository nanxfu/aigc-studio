# 技术规格与接口契约 (SPEC)

> **MOSS-Image / Krea 2 云端与本机实验方案（2026-12-03；MOSS 4 步蒸馏档补充于 2026-12-08）**：MOSS-Image 已扩展为 `quality`（默认 SFT 30 步 / CFG 3，含云端 BF16 与本机 Q4_K/Q8_0 GGUF）与 `fast`（`distill-4step-cloud@1` 及本机 `distill-4step-local-q4@1` / `distill-4step-local-q8@1`，锁定 `lvladikov/MOSS-SFT-Distill-4step-LoRA` `chk00060000`，4/6/8 步、CFG 1、关闭 SLG，本机通过 `builtinLoraPath` 复用既有 GGUF 运行时挂载 LoRA）双档，Krea 2 仍为单 `default` 档（8 步 / CFG 0，需接受许可及获准 HF Token）；普通生成请求由 Host 绑定固定方案，权重按 revision 下载并逐文件核验，摘要随产物/历史保留。MOSS 保持 16,000 字符输入包络、含模板 4,096 token 编码限制；参考图、重绘与 Krea 2K 未开放，两款继续保持 `registered / autoRecommend:false`。详见 [接入记录](archive/reports/KREA2_AND_MOSS_IMAGE_INTEGRATION.md) 和 [九维测试](archive/reports/KREA2_AND_MOSS_IMAGE_9DIM_20261203.md)。

> **创作与工坊交互补充（2026-11-28）**：灵感可预读并原样带入，种子可即时抽取固定，对比可按住查看原图；序列帧支持保留播放头，PBR 查看使用同版本同尺寸的四张贴图。作品库与助手的复制反馈等待剪贴板写入成功，助手交接摘要读取实际表单；模型就绪入口保护设置草稿，后台完成提醒保持当前视图并显式回看。无新增 API 契约，行为和验证边界见 [`DELIGHT_ITERATION_20261128.md`](archive/reports/DELIGHT_ITERATION_20261128.md)。

> **云端 3D（M4.4，2026-12-03；2026-12-06 迁入创作域）**：`POST /api/generate` 的 `tool: mesh3d` 接收透明背景 PNG，可用 `reference.sourcePath` 保留缩放输入的来源作品。图生 3D 已从工坊迁入「创作（图片 / 视频 / 3D）」：创作台左栏默认开启本机 `rmbg-1.4` 自动去背，面板内不再提供独立的 `workshopCloudProvider` 下拉框，实际执行节点由 Host 按工具能力自动解析，顶栏算力胶囊展示借用状态。`POST /api/mesh3d/preview` 接收 `{ path, data }`，为当前工作区已登记的 GLB 写入静态预览；`GET /api/history` 通过 `images[].previewUrl` 返回。舞台以懒加载 Three.js 预览、旋转缩放、线框/法线和 GLB 导出；列表不创建 WebGL 上下文。RTX 3090/T4 已通过三次几何闭环；预编译 3D 镜像与 RTX 4090 的 Hunyuan3D-2.1 PBR 实机生成已通过（2026-12-02）；RTX 3090 同节点 2D→PBR→2D 显存切换于 2026-12-03 通过（PBR 结束分配/保留 8/20 MiB，恢复 2D 8.56s），详见 [`专项验收 §6`](plans/M4_4_CLOUD_3D_PLAN.md#6-真实-gpu-验收与兼容修复2026-11-28)。

> **数据单一来源**：路由、错误码、参数边界、超时、预设与远端协议字段统一由 [`shared/contract.js`](../shared/contract.js) 定义；
> 本文档只描述语义、请求/响应形状与使用约束，不重复维护数值。`node test/check-contract.mjs` 会校验
> 宿主注册的路由、宿主错误码、客户端文案与本文档是否跟随契约。

> **TRELLIS.2 实验版（2026-12-03）**：`mesh3d.model: "trellis2-4b"` 使用独立预编译运行时，仅当 Worker 明确上报该模型时才允许提交。公开会话快照含经过诊断过滤的 `capabilities.mesh3d` 副本（无已知 3D 能力时为 `null`），供界面提前拦截；原始远端能力与凭据不公开。默认 512/2K，独立镜像与 RTX 3090 五次实际 PBR/显存切换/浏览器预览已通过；拓扑与 UV 接缝需后处理，见 [`实机验收`](archive/reports/TRELLIS2_GPU_VALIDATION_20261203.md)。
>
> **版本**：产品版本 `0.19.1`（与 `package.json`、`shared/contract.js` 的 `APP_VERSION` 一致）；Host↔Worker 协议版本 `2.0.0`（`PROTOCOL_VERSION`）。自 M3.0 起两者独立升级：产品版本按发布节奏前进，协议版本只在字段/语义不兼容时提升主版本。本文档覆盖截至产品 `0.19.1` / 协议 `2.0.0` 的全部契约与接口。

---

## 1. 核心状态与生命周期

**商业模型账号可用性（2026-12-01）**：模型能力与精选清单仍由 `shared/image-providers.js` 维护。`GET /api/state` 的 SiliconFlow 预设增加 `cloud.availability: { status: 'available' | 'unavailable' | 'unknown', checking, reason, checkedAt }`；官方 `GET /v1/models` 只核验已适配模型，不将未适配的新模型直接上架。`POST /api/image-models/refresh` 使用已保存的凭据强制刷新，返回 `{ ok: true, presets }`；`ok` 表示刷新流程完成，各模型是否核验成功以 `availability` 为准。成功缓存 5 分钟、失败退避 30 秒，Key / 端点变更立即隔离旧缓存；网络与接口异常标记未验证，不判为停用。Agent 每轮先核验、排除不可用与未验证模型，工具枚举同步收窄，并拦截历史消息回流的非法选型；旧确认卡提交由任务队列再次拒绝已知不可用模型。其他服务商继续使用原有精选目录，暂不核验账号列表。

### 1.1 会话状态（Session State）

会话由 Host 单例管理，对应当前 `provider` 的远端 GPU 实例或本机 GPU 引擎；商业生图 API 为无状态来源，不建立可恢复会话：

| 状态 (`state`) | 含义 | 触发场景 / 转换条件 |
| :--- | :--- | :--- |
| `absent` | 未运行 | 初始状态，或已正常关机 / 远端超时退出 |
| `provisioning` | 启动排队中 | 正在申请当前来源的 GPU 实例或准备本机引擎 |
| `connecting` | 建立连接中 | 正在连接当前来源并探测执行端健康状态 |
| `warming` | 模型准备中 | 隧道已通，远端正在安装依赖或加载模型权重 |
| `ready` | 就绪 | 模型已装载完毕，随时可以接收生图请求 |
| `stopping` | 正在停止或断开 | 正在关闭远端实例、本机引擎或断开共享 Worker |
| `error` | 异常中断 | 任一阶段超时或失败（附带具体的错误码与日志片段） |

会话快照（`/state` 的 `session` 字段）包含：`state`、`phase`、`detail`、`presetId`、`kernelId`、`kernelUrl`、
`kernelStatus`、`endpointUrl`、`device`、`deviceCount`、`modelId`、`tunnelProvider`、`startedAt`、`readyAt`、`lastProbeAt`、
`idleTimeoutSec`、`idleSeconds`、`stoppedByUser`、`startedByJob`、`startedByWorkshopJob`、`workshopUsed`、
`error`（`null` 或 `{ code, message }`）。`startedByJob` 表示本轮会话由队列任务启动；`startedByWorkshopJob`
表示启动会话的任务来自工坊；`workshopUsed` 表示本轮会话曾承载云端工坊任务。它们用于恢复顶栏中的工坊借用状态。
鉴权 token 不进入任何对外快照
（只在 Host 内部用于请求远端；`endpointUrl` 会下发，供前端展示隧道是否建立）。
`tunnelProvider` 为 `cloudflare` / `custom` / `null`，对应 ready 事件与 `/health.tunnel_provider`。

**空闲自动关机（透明化）**：`idleTimeoutSec` 是当前生效的自动关机阈值（来自运行设置，默认 1800 秒），
`idleSeconds` 是远端 `/health` 上报的已空闲秒数（纯只读数值；会话未就绪或远端未上报时为 `null`）。
客户端据此展示「已空闲 X 分钟 / 满 Y 分钟自动关机」，不再让用户猜测实例为什么突然被回收。

**会话本地持久化**：Host 在启动流程的关键节点把 `kernelId`、`token`、`topic`、`endpointUrl` 等写入
`<workspace>/.aigc-studio/session.json`（原子写，目录 0700 / 文件 0600，Windows 忽略 mode 差异）。
下次 DSH 启动或插件热重载时，Host 先读取该记录：`/health` 探活成功则直接接管；地址失效但有 `topic`
则回 ntfy 会合点重新取隧道地址；Kernel 已结束或记录不可用时尽力关机并删除记录。
新写入的 `session.json` 包含 `workshopUsed` 与 `startInitiator`（`user` / `job` / `workshop-job`）；旧记录缺字段时分别按 `false` / `null` 处理。
记录含远端 Bearer Token，只落盘、不进任何日志与对外快照；成功的 `session/stop` 与成功的 `dispose` 会删除它。Colab 释放失败时保留现场，返回 `error / remote_error` 并显示“释放未确认”，不报告已关机；切换来源也须先确认旧 Colab 实例释放。
开发模式（`devEndpoint`）不读写该记录。

**记录版本（M3.0）**：notebook 型来源（Kaggle / Colab）仍写 `version: 1` 的扁平记录，旧客户端可读；
长驻 Worker 型来源（`private-worker` / `local-gpu` / `salad` / `vast`）写 `version: 2`：
`{ version, provider, endpointUrl, token, handle: { workerId, protocolVersion }, presetId, state, ... }`，
不含 `kernelId / topic`。新客户端同时接受 v1/v2；v2 里的未知 `provider` 整条记录判无效并清理，
**不会**回退成 Kaggle。恢复时会按记录自己的来源切换 provider：Worker 先 `GET /health`，就绪直接接管；
不可达则写入 `worker_unreachable` 并保留记录，等 Worker 恢复后由用户重新连接。
商业生图 API（`cloud-api`，M3.5）**不写会话记录**：它没有可恢复的远端会话，记录里只会留下 API Key；
每次启动 / 连接只按设置重新校验凭据，因此重启后无需恢复流程。

**卸载补清理（0.8.1 / M3.6）**：`dispose()` 不阻塞卸载，关机或删除容器只是 best-effort。若通知没能发出或失败，
Host 会**同步**把补清理所需的最小信息写入 `<workspace>/.aigc-studio/pending-cleanup.json`
（原子写，目录 0700 / 文件 0600），并删除 `session.json`（用户已明确退出，下次启动不应被 `restore()` 接手）。
Kaggle 记录含 `endpointUrl / token / kernelId / topic`；Colab 只需 `handle.assignmentEndpoint`、可选 `kernelId / accountId`，释放凭据从当前 OAuth 存储读取，不要求隧道就绪；Salad 记录只含 `groupName`、Vast 记录只含 `instanceId / hostId`（API Key 从当前加密配置读取）。
下次插件启动时先 `cleanupPendingSession()`，再执行 `restore()`：

- 补发成功 → 清掉待清理记录与残留会话记录；
- 补发失败 → `attempts` 累加后保留，等待下次启动再试；
- Kaggle：记录超过 24 小时、补发满 5 次或地址不可信 → 丢弃并记一条 warn；Colab 的旧单条 pending-cleanup 仍按 24 小时/5 次处理，但独立 assignment 责任记录不因此丢弃。
- Salad：不设 TTL / 尝试次数上限；只要记录还在就持续尝试 `DELETE /containers/{groupName}`，成功或 API 明确 404 后清记录，避免残留容器继续按秒计费。
- Vast：不设 TTL / 尝试次数上限；只要记录还在就持续尝试 `DELETE /instances/{id}/`，成功或 API 明确 404 后清记录，绝不停留在 `stop` 状态，避免「只 stop 不 destroy」持续计费。

记录含远端 Bearer Token，只落盘、不进日志；开发模式（`devEndpoint`）不写该记录。

**Colab 独立实例责任记录（2026-11-30）**：`<workspace>/.aigc-studio/colab-assignments/<sha256>.json` 每个申请/实例一条。申请前登记随机 `requestId`（原始 nbh）、加速器、High-RAM 与账号指纹；收到分配结果后立即登记 `endpoint / kernelId / accountId / cleanup / savedAt` 并移除申请记录。初始化和释放失败保留记录，避免单条 pending-cleanup 被后续实例覆盖。启动先清理遗留责任，保留有有效 session 记录且未请求清理的活跃实例。申请 POST 响应丢失时仅以同 nbh 做 GET 核对，不再 POST；无法确认则阻止新增分配，保留记录供核对。记录不含 OAuth 或代理 token。旧账号资源未释放时阻止替换为另一账号；旧版没有账号指纹的记录保持兼容。协议与真机验证边界见 [Colab 审计与修补记录](archive/reports/COLAB_PROVIDER_AUDIT_2026-11-30.md)。

**排队分级与「换新实例重排」（0.12.0）**：Kaggle 免费 GPU 的排队时长不稳定——本机历史日志里 6 次正常会话从推送完成到
隧道会合约 14–22 秒（从会话启动算 18–30 秒；Kernel 日志反推容器启动在推送后 3–6 秒），但偶发队列条目卡住（45 分钟仍
`QUEUED`）。样本很小，且集中在一个账号的几天内，这两组阈值只用于挑「提示时机」，**不代表 Kaggle 排队的普遍保证**。
Host 因此把排队等待拆成四档：

| 档位 | 触发条件 | 行为 |
| :--- | :--- | :--- |
| 正常 | `elapsed < queueSlowMs`（默认 3 分钟） | 胶囊显示「正在排队等 GPU」，流水线停在排队节点 |
| 变慢 | `elapsed ≥ queueSlowMs` | 流水线排队节点转琥珀并标「比平时久」，不弹卡、不改变胶囊色调 |
| 卡住 | `elapsed ≥ queueStalledMs`（默认 10 分钟） | 配置更长排队预算时显示「排队超过 N 分钟还没拿到 GPU」横幅；默认预算在此时直接硬超时 |
| 硬超时 | `elapsed ≥ provisionMs`（默认 10 分钟） | 收敛为 `error.queue_timeout`，客户端只给「换新实例重排」一个主操作 |

阈值随 `/state.queuePolicy` 下发（插件配置 `queueSlowMinutes` / `queueStalledMinutes` 可覆盖，卡住档不会早于慢档）。

**换新实例重排**：客户端调用 `POST /api/session/start` 并带队头任务的 `presetId`、`variantId`、固定 `provider` 与 `{ "forceNew": true, "replace": true }`。只允许同一来源等待中的任务重排；运行中任务或手动跨源替换活跃会话时返回 `409 session_in_use` 并保留原会话。
Host 会放弃当前会话、best-effort 删除旧 Kernel，然后推送一个新 Kernel（新的排队条目）；本地等待中的任务
继续等待新会话，不会被标记为 `stopped`。同样的旧 Kernel 清理也发生在：排队硬超时（`queue_timeout`）、
隧道握手超时（`tunnel_timeout`）、以及会话仍在排队时的主动关机。旧 Kernel 删除失败（网络/权限）时，
远端 daemon 的 `claim_timeout_sec`（默认 600 秒）兜底：启动后没有任何带 Token 的 Host 请求就自行退出，
避免空转到 `idle_timeout_sec` 才释放 GPU 配额。

#### 1.1.1 SaladCloud 容器资源与心跳恢复（2026-12-02，未发布）

- 创建时已分配 Gateway DNS 不代表 Worker 就绪：Provider 先返回不含可连接地址的句柄，由 `pollEndpoint` 确认容器组进入 `running` 后才开始 `/health` 握手。
- 资源估算由 `saladResourcesFor(presetId, variantId)` 统一提供。CPU 卸载模型在大模型基础内存下限之上，按权重体积加工作区并向上取整预留系统内存；Qwen-Image 2.1 当前估算申请 40GiB，尚非 Salad 真机内存验收结果。
- 容器句柄在 Host 内存中保存已申请的 `vramGb / memoryMb / storageGb`。串行队列在模型任务提交远端前检查三项容量，包括等待中的旧会话刚进入 `ready` 的情况；充足则复用，不足则通过 `replace` 释放旧容器并重新申请。容量字段不新增到公开会话契约，也不改变 v2 持久化句柄格式。
- 原 Salad 容器释放未确认时中止替换，保留原句柄、连接令牌及待清理线索，以 `error / remote_error` 呈现；不继续创建可能同时计费的新容器。
- 曾进入 `ready` 的 Salad 会话在 `ready / warming` 失联时保留地址并继续探活，使用 `recoveryTimeoutMs`（默认取 `TIMEOUTS.recoveryMs`）限制连续失联时长。控制面超时或异常响应属于状态未知；明确停止或不存在可立即结束，恢复窗口用尽才以 `health_failed` 释放容器。一次成功心跳重置窗口，既不按快速重试次数判死，也不无限等待。
- `/generate` 与 `/job` 收到网关 HTML 或 curl 失败时保留 HTTP / 网络归因，不记为成功响应的 JSON 协议错误；远端 JSON 业务错误继续透传原始 `code / message`。

默认值见 `shared/contract.js`，实现与回归入口、历史现场及实测限制见 [Salad 切模型排查记录](archive/reports/SALAD_MODEL_SWITCH_INCIDENT_2026-12-02.md)。本节不改变产品版本或 Host↔Worker 协议版本。

### 1.2 任务状态（Job Status）

| `status` | 含义 |
| :--- | :--- |
| `queued` | 已入本地队列，尚未开始 |
| `waiting-session` | 正在准备本机模型或等待/唤醒会话；本机文件准备使用 `stageCode: preparing-model` 与 `modelPreparation: { phase, downloadedBytes, totalBytes }`，完成后同一任务继续生成 |
| `running` | 远端生成中 |
| `done` | 完成，`output` 内有图片 |
| `failed` | 失败，`error` 内是错误码与原因 |
| `cancelled` | 已取消（终态）；取消前已完成的图片仍保留在 `output`，未开始/未完成的部分不再提交 |

### 1.3 错误码字典 (`error.code`)

错误响应统一为 `{ "error": { "code": "...", "message": "..." } }`。错误码词表见
`shared/contract.js` 的 `ERROR_CODES`；下表的 `HTTP` 列是宿主直接返回该码时的状态码。
远端 daemon 的 `{ error: { code, message } }` 由宿主原样透传（`remote` 层 5 个码在宿主字典中也有文案）。

**Host 层（50 个）**

| 错误码 | HTTP | 触发场景 |
| :--- | ---: | :--- |
| `aborted` | 499 | 客户端在请求体读完前断开（内部中断，通常不会写回响应） |
| `invalid_body` | 400 | 请求体缺失、不是合法 JSON 或缺少必填字段（如 `path` / `paths`） |
| `invalid_request` | 400 | 请求内容不合法（如 `/intent` 的对话内容为空或超过 2000 字符） |
| `invalid_ticket` | 401 | 独立浏览器态的启动票据已过期、已兑换或缺少同源会话 |
| `invalid_prompt` | 400 | 提示词为空或超过 2000 字符 |
| `invalid_path` | 400 | 路径不在 `outputs/` 内或格式非法 |
| `invalid_action` | 400 | 集合操作不是 `create` / `rename` / `delete` / `add` / `remove` |
| `invalid_name` | 400 | 集合名为空或超过长度上限 |
| `duplicate_name` | 400 | 已存在同名集合 |
| `too_many` | 400 | 删除图片、集合成员或批量导出的数量超过契约上限 |
| `too_large` | 400 | 批量导出所选作品合计超过体积上限 |
| `not_found` | 404 | 任务、文件或目标资源不存在 |
| `output_missing` | 404 | 产物目录尚不存在（`/reveal`） |
| `reveal_failed` | 500 | 调起系统文件管理器失败 |
| `vectorizer_unavailable` | 503 | 资产工坊的本机 SVG 矢量组件（`@visioncortex/vtracer` WASM）缺失或加载失败：只影响矢量导出，其余工坊算子与出图主链路不受影响 |
| `vision_unavailable` | 503 | 资产工坊的端侧 L2 视觉感知不可用：模型下载 / SHA-256 校验 / ONNX Runtime 初始化失败、用户用环境变量关闭，或推理异常。客户端必须静默保留 L1，不视为工具操作失败 |
| `local_model_not_found` | 404 | 本机端侧模型统一管理中请求的模型 id 未在注册表登记 |
| `local_model_unavailable` | 503 | 本机端侧模型下载 / SHA-256 校验 / 流式读取失败，或已被环境变量关闭 |
| `unsafe_model_format` | 400 | 自定义底模格式不受信任或不受支持（例如拒绝 `.ckpt`/`.pt` pickle 权重，仅允许 `.safetensors` 与 `.gguf`） |
| `invalid_model_type` | 400 | Civitai 资源类型不是完整底模（Checkpoint），无法作为自定义底模导入 |
| `unsupported_architecture` | 400 | 自定义底模架构尚未接入运行时（如 FLUX.1 / SD 1.5 / SD 3.5），已拦截导入 |
| `model_scan_failed` | 400 | 自定义底模在 Civitai 安全扫描（`pickleScanResult` / `virusScanResult`）中未通过 |
| `model_file_missing` | 404 | 原地引用的本机自定义底模文件在磁盘上不存在或已被移动 |
| `sha256_mismatch` | 400 | 自定义底模文件 SHA-256 校验失败，已清理损坏的临时文件 |
| `download_incomplete` | 502 | 模型或引擎文件下载字节数不完整，保留临时分片供重试续传 |
| `insufficient_disk` | 400 | 磁盘可用空间不足以容纳待下载的自定义底模权重与安全余量 |
| `vlm_not_installed` | 503 | 端侧 VLM 复盘运行时（llama.cpp 或权重）尚未下载，复盘降级为白盒 |
| `vlm_broken_engine` | 503 | 端侧复盘运行时解压后缺少 `llama-server`，需清理后重新下载 |
| `vlm_not_running` | 503 | 端侧复盘模型进程未就绪（冷启动或已空闲回收） |
| `logs_unavailable` | — | 远端日志暂时拉不到（会话在但 daemon 不可达 / 协议漂移） |
| `internal_error` | 500 | 未分类的宿主异常（`errorShape` 兜底码） |
| `library_unreadable` | 500 | 作品库 `library.json` 读取失败或 JSON 损坏；写操作拒绝覆盖以保护收藏 |
| `queue_full` | 400 | 本地待执行队列已满 |
| `stopped` | — | 用户主动关机导致任务未执行 |
| `session_absent` | — | 需要远端连接时会话不存在 |
| `session_timeout` | — | 等待会话就绪超时 |
| `session_error` | — | 会话进入错误态且没有更具体的错误码 |
| `empty_result` | — | 远端未返回任何图片 |
| `generate_failed` | — | 生成失败且没有更具体的错误码 |
| `generate_timeout` | — | 等待单张远端结果超时，结果尚未确认；远端可能仍在处理，不应提示已确定生成失败或直接引导重复生成 |
| `disposed` | — | 插件已卸载 / 已释放 |
| `auth_required` | — | 未找到 Kaggle 凭证或凭据失效 |
| `cli_missing` | — | 本机未安装 `kaggle` CLI |
| `cli_timeout` | — | `kaggle` CLI 启动超时 |
| `push_failed` | — | 旧版本构建/推送失败兜底；新路径按阶段分类 |
| `credentials_invalid` | — | 平台凭据失效或权限不足，重新授权 |
| `api_rate_limited` | — | 平台 API 限流（429），稍后重试 |
| `quota_exceeded` | — | GPU 权益、额度或余额不足 |
| `provider_network_error` | — | 控制面网络、DNS 或请求超时 |
| `instance_allocation_failed` | — | 实例分配失败或无容量 |
| `script_build_failed` | — | 本地启动器或源码包构建失败 |
| `script_push_failed` | — | Kernel 推送或远端代码上传失败 |
| `slug_conflict` | — | Kernel 标识冲突（自动更换新标识重试） |
| `remote_start_failed` | — | 远端进程启动崩溃（含导入前失败） |
| `remote_start_timeout` | — | RUNNING 后启动超时（默认 8 分钟，与排队预算独立，附最后阶段与心跳滞后） |
| `dependency_install_failed` | — | 远端依赖安装或导入校验失败 |
| `dependency_install_timeout` | — | 依赖安装命令超过 240 秒或导入自检超过 120 秒 |
| `cleanup_failed` | — | 上次 Colab 分配/释放尚未确认，阻止重复分配 |
| `tunnel_unreachable` | — | ready 端口无效或本机桥无法连通 |
| `missing_runtime` | — | 缺少 Kaggle CLI 或本机推理运行时 |
| `model_load_failed` | — | 本机模型或 LoRA 加载失败 |
| `sd_server_crash` | — | 本机 sd-server 退出或拒绝连接 |
| `model_unregistered` | 400 | 本机模型未在资产目录中登记，无法自动准备 |
| `disk_probe_failed` | 500 | 无法读取模型目录所在磁盘的剩余空间 |
| `gpu_not_detected` | 503 | 未检测到可用的 CUDA / Vulkan 显卡 |
| `device_probe_failed` | 503 | 本机显卡设备探测命令执行失败 |
| `path_permission_denied` | 403 | 无权限访问模型目录 |
| `queue_timeout` | — | Kaggle GPU 排队超时（单轮默认 6 分钟自动重排，最多 4 轮）；最终放弃时清理旧 Kernel |
| `tunnel_timeout` | — | 容器已启动但隧道未建立 / 会合失败 |
| `health_failed` | — | 隧道已建立但 `/health` 持续不可达 |
| `remote_error` | — | 远端 daemon 主动报告错误 |
| `session_ended` | — | Kernel 非预期结束（被平台回收等） |
| `unknown` | — | 探测/检查失败但无法归因 |
| `forbidden_origin` | 403 | 本地服务同源校验失败（带 `Origin` 且与监听地址不一致；`AIGC_STUDIO_DEV=1` 时放宽） |
| `workspace_busy` | 409 | 有活跃任务，拒绝切换工作区 |
| `workspace_unavailable` | 409 | 工作区目录不存在 / 不可创建 / 不可写 |
| `llm_not_configured` | 503 | 未配置创作助手模型（润色 / 意图解析 / Agent 调用前的可用性检查） |
| `llm_http_error` | — | 模型服务返回非 2xx（`message` 含状态码与原因） |
| `llm_provider_error` | — | 模型在流式响应里返回 error 事件 |
| `llm_no_fetch` | — | 运行环境缺少 `fetch`，无法调用模型服务 |
| `llm_network_error` | 502 | 调用模型服务时网络失败（DNS / TCP / TLS / 代理），未拿到任何 HTTP 响应 |
| `llm_aborted` | 408 | 模型请求被取消（`AbortSignal`）或超时，属可重试的中断而非上游错误 |
| `agent_failed` | 502 | 创作 Agent 工具循环执行失败 |
| `provision` | — | 算力来源启动失败（内部异常 / 未实现来源）；本机 GPU 配置缺失走 `worker_unreachable` |
| `teardown` | — | 算力来源关停失败（best-effort；本机 GPU 会继续杀进程树） |
| `capability` | — | 算力来源不支持请求的能力 |
| `worker_unreachable` | — | 私有 Worker 连接超时 / DNS / 拒绝（M3.1 起使用）：检查地址、容器、防火墙、SSH 隧道 |
| `worker_unauthorized` | — | 私有 Worker Token 缺失或错误：重新填写 Token |
| `protocol_mismatch` | — | Host↔Worker 协议主版本不一致：升级 Worker 或客户端 |
| `capability_missing` | — | Worker 缺少所需工具 / 模型加载器：换模型或升级 Worker |
| `local_model_missing` | 400 | 本机桥缺少所选模型映射，或手动启动时权重未下载：提供对应版本下载入口；支持自动准备的生成入口先入队准备 |
| `local_model_prepare_failed` | 503 | 本机模型准备 / 引擎加载前置失败或准备过程被取消：保留任务并给出可执行指引 |
| `session_in_use` | 409 | 当前会话仍被使用：保留已有任务，等待完成并关闭旧会话后再手动跨源连接 |
| `job_not_cancellable` | 409 | 本机 GPU 任务已经结束，或尚未提交到引擎：刷新任务状态后再决定是否重试 |
| `cancel_unsupported` | 409 | 当前本机 GPU 引擎不支持取消：等待任务完成或切换支持取消的引擎 |
| `cancel_failed` | 409 | 本机 GPU 引擎拒绝取消：稍后重试或等待任务自然结束 |
| `artifact_failed` | — | 二进制产物下载或 `sha256` 校验失败：可重试；仍失败看 Worker 日志 |
| `image_api_not_configured` | 400 | 尚未选择商业生图 API 服务商 / 模型或填写 Key（配置缺失，不是调用失败） |
| `image_api_unauthorized` | 401 | 商业生图 API 的 Key 缺失 / 错误 / 无模型权限（M3.5 Phase A） |
| `image_api_rate_limited` | 429 | 商业生图 API 限流或并发超限：稍后重试 |
| `image_api_insufficient_balance` | 402 | 商业生图 API 余额不足：充值或切回 Kaggle / 私有 Worker |
| `image_api_unsupported` | 400 | 当前厂商 / 模型不支持该能力（扩图、超分、参考图等） |
| `image_api_failed` | 502 | 商业生图 API 的其余上游失败（5xx / 响应格式异常 / 成图下载失败） |
| `video_api_not_configured` | 400 | 尚未选择商业视频 API 服务商 / 模型或填写 Key（配置缺失，不是调用失败） |
| `video_api_unauthorized` | 401 | 商业视频 API 的 Key 缺失 / 错误 / 无模型权限（M4.1） |
| `video_api_rate_limited` | 429 | 商业视频 API 限流或并发超限：稍后重试 |
| `video_api_insufficient_balance` | 402 | 商业视频 API 余额不足：充值或改用更短时长 / 切回免费算力 |
| `video_api_unsupported` | 400 | 当前视频模型不支持该能力（T2V 带首帧、参考图超过上限等） |
| `video_api_failed` | 502 | 视频上游失败、任务 Failed、轮询超时或视频下载失败 |
| `video_worker_unsupported` | 400 | 远端 Worker 未声明支持当前开源视频模型或 `tool=video` |
| `mesh3d_invalid` | — | 图生 3D 的 `.glb` 不是完整 glTF 2.0 容器（截断 / 长度不符 / JSON 块损坏 / 空网格）：落盘前拒绝，不留下打不开的产物 |
| `mesh3d_optimize_failed` | 500 | 3D 游戏级后处理失败：本机缺 `trimesh`/`numpy`、网格无法加载、减面后端报错、写出失败或超出 120 s 超时 |
| `spatial3dgs_invalid` | — | 实验性单图 3DGS（本机 `>= 6 GB` BF16/FP16 或云端 GPU，前端 PlayCanvas WebGPU 主推 / WebGL2 降级）返回的 `.spz` / `.ply` 未通过魔数、头部或大小校验：落盘前拒绝，不留下损坏目录 |
| `feedback_empty` | 400 | 用户反馈正文为空（strip 控制字符与空白后长度为 0） |
| `feedback_too_long` | 400 | 用户反馈正文超过 2000 字上限 |
| `feedback_rate_limited` | 429 | 反馈提交过于频繁（同一安装实例每小时最多 5 条） |
| `feedback_network_error` | 502 | 无法连接云端反馈端点或请求超时（10 s） |
| `feedback_rejected` | 502 | 云端反馈端点返回非 2xx 业务/存储异常 |

**Remote 层（6 个，远端产生、宿主透传）**

| 错误码 | 触发场景 |
| :--- | :--- |
| `unauthorized` | 远端 Bearer Token 缺失或错误（远端回 401） |
| `load_failed` | 依赖安装 / 模型加载失败 |
| `model_gated` | Hugging Face 受限模型（gated repo）未获访问权限：需要先在模型页同意许可，再配置有该仓库权限的 HF Token |
| `generation_failed` | 推理过程异常 |
| `cancelled` | 任务已取消（远端 Worker 或本机 GPU 引擎受理取消后中止当前张并返回） |
| `oom` | CUDA 显存不足（远端会先 `torch.cuda.empty_cache()` 再回错） |
| `gpu_unavailable` | 远端容器没有拿到 GPU（`torch.cuda.is_available()` 为 `False`）。Kaggle 账号未完成手机号验证时会静默降级 CPU，远端在启动阶段就明确报错并把该码写入 `/health.last_error_code` 与 ntfy `error` 事件，宿主透传到前端会话指引卡，不再用 CPU 硬跑出模糊的 CUDA 错误 |
| `unknown_job` | 任务 id 不存在或已过期（`/job`、`/artifact` 共用） |
| `artifact_not_found` | 二进制产物不存在或已随任务淘汰：明确终态，不再重试 |
| `shutdown_disabled` | 共享 Worker 未开启远程关机（启动时未加 `--allow-shutdown`） |
| `too_many_streams` | SSE 并发流超过上限（默认 4 条） |

> 远端也会复用 Host 层的 `invalid_request`（参数不合法，400）与 `not_found`（未知路径，404）。

**Client 层（6 个，仅客户端本地合成，不会由 Host/远端返回）**

`warming`（收到 503 但没有明确错误码，按可重试处理）、`timeout`（请求被 AbortController 取消）、
`network`（fetch 失败）、`need_prompt`（本地表单校验）、`delete_failed`（删除动作失败）、
`probe_failed`（环境检查失败）。

### 1.4 远端 `/health` 附加字段

远端 daemon 的 `GET /health` 除了 `phase` / `device` / `loaded` 等基础字段，还向宿主提供以下只读信息
（都由 Host 转换为会话快照或诊断数据，不直接暴露给客户端原始响应）：

| 字段 | 类型 | 宿主用途 |
| :--- | :--- | :--- |
| `idle_seconds` | number | → 会话快照 `idleSeconds`；工作台展示「已空闲 X 分钟 / 满 Y 分钟自动关机」 |
| `idle_timeout_sec` | integer | → 会话快照 `idleTimeoutSec`（远端实际生效的自动关机阈值） |
| `last_error_code` | string | 远端错误码；命中契约 `ERROR_CODES` 时宿主原样透传（如 `gpu_unavailable`、`oom`），否则回退 `remote_error` |
| `tunnel_provider` / `tunnel_state` / `tunnel_restarts` | string / string / integer | 会话快照的隧道提供方与重连状态展示 |
| `versions` | object | 依赖版本快照（python / torch / diffusers / transformers / accelerate / peft / huggingface_hub / safetensors / pillow）；纯版本号、无 token 与路径，供 `npm run test:gpu` 的 report 记录「已知良好版本参考（LKGR）」 |
| `gpu_memory` | object \| null | 只读显存诊断（M3）：`{ allocated_mb, reserved_mb, max_allocated_mb }`（MiB 取整）；torch 未加载 / CUDA 不可用 / 读取异常时为 `null`。用于真机验证图生图 `from_pipe` 复用底座时显存无额外增长，不参与会话状态判定 |
| `protocol_version` | string | Host↔Worker 协议版本（`PROTOCOL_VERSION`）；与 `version` 同值，保留 `version` 作为旧 Host 兼容别名 |
| `capabilities` | object | 能力协商：`{ result_modes, events, artifact_range, tools, loaders, reference, inpaint, quantization, style_lora, worker_profile, mesh3d }`。`worker_profile` 为 `runtime` 或 `3d-devel`；`mesh3d.geometry` 表示几何白模能力，`mesh3d.pbr` 与 `mesh3d.models[].texture` 只在旗舰 PBR 模型实际接入后为 `true`。Host 对缺少该能力的任务前置提示切换 Worker，不静默丢弃 |
| `worker_profile` | string | Worker 运行时档位：普通 2D `runtime` 或独立 24GB+ 3D `3d-devel`；只表示容器身份，不等同于 PBR 模型已加载 |
| `hardware` | object \| null | `{ gpu_name, vram_total_mb, count, cuda, driver }`；CPU 容器 / 驱动不可读时为 `null`，Host 只用于 UI 与模型建议，不做硬门槛 |

### 1.5 远端协议 v2（M3.1）

私有 Worker 是协议 v2 的参考实现，Kaggle/Colab daemon 在 M3.2 跟进；旧 Host 不调用新增端点，
行为完全不变（`result_mode` 缺省 `inline`）。

| 端点 | 鉴权 | 说明 |
| :--- | :--- | :--- |
| `GET /healthz` | 否 | 只回 `{"ok":true}` 的存活探针，不泄露 phase / 设备 / 版本 |
| `POST /generate` | 是 | 新增可选 `result_mode: 'inline' \| 'binary'`；binary 时 PNG 落盘到临时目录 |
| `GET /artifact?id=&index=` | 是 | `application/octet-stream`；`ETag`（sha256）、`Accept-Ranges`、单段 Range → 206 / 416；任务淘汰后 404 `artifact_not_found` |
| `GET /events` | 是 | SSE：`event: job`（`{id,status,progress{done,total}}`）与 `event: state`（`{phase,detail}`）；15 秒 `: ping` 心跳；`Last-Event-ID` 重放最近 200 条；并发上限 4 条（超出 429 `too_many_streams`） |
| `POST /shutdown` | 是 | 长驻 Worker 默认 403 `shutdown_disabled`（共享服务不应被误关）；本机托管显式 `--allow-shutdown` 才生效 |

- **binary 生命周期**：任务结束后 `results[]` 只保留 `{index,width,height,seed,seconds,media_type,bytes,sha256}`；
  Host 下载并校验 sha256 后再原子移动到产物目录（Host 侧下载在 M3.2 接入）。单张失败只影响该张，
  `artifact_not_found` 是明确终态，不无限重试。
- **SSE 不是完成信号**：断流不取消任务，最终状态仍以 `GET /job` 为准；Worker 不因订阅者退出而改变任务状态。
- **超时与容量**：`/events` 每条流一个线程，最多 4 条；心跳 15 秒，反代需关闭响应缓冲。

---

## 2. Host HTTP 路由

所有插件接口统一挂载在 `/api` 前缀下；除个别例外，成功响应为 `application/json; charset=utf-8`。
异常响应统一为 `{ "error": { "code": "...", "message": "..." } }`。方法不匹配时返回 `405`（带 `Allow` 头、无响应体）。

> **例外**：`GET /api/file` 返回图片二进制流（`image/png` 等），不是 JSON。

路由总览（57 条方法 / 48 个唯一路径，以 `shared/contract.js` 的 `ROUTES` 为准；同一 path 的 GET/POST 各占一行）：

| 方法 | 路径 | 用途 |
| :--- | :--- | :--- |
| GET | `/api/events` | 服务端增量事件推流（SSE，驱动前端缓存失效） |
| GET | `/api/state` | 插件运行状态全貌（前端轮询数据源） |
| POST | `/api/launch` | 独立浏览器态用 index.html 注入的一次性票据换取 Bearer Token（兑换后票据立即作废） |
| POST | `/api/probe` | 主动触发本地 Kaggle 环境检测 |
| GET | `/api/logs?since=` | 拉取远端 daemon 的增量运行日志 + Host 本地日志尾部（`hostLines`）与诊断环境指纹（`env`） |
| POST | `/api/session/start` | 启动远端 GPU 会话（幂等） |
| POST | `/api/session/stop` | 关机 |
| POST | `/api/generate` | 提交生图任务 |
| POST | `/api/runtime-plan/preview` | 只读预检当前来源的维护方案，返回身份、未知/下载/就绪状态与阻塞原因；不创建任务、启动会话或下载文件 |
| GET | `/api/job?id=` | 查询单个任务 |
| POST | `/api/job/cancel` | 取消任务（排队/等待会话立即失效；运行中合作式停止） |
| POST | `/api/queue/control` | 暂停/恢复队列、批量取消待办、批量重试失败、切换亲和性调度 |
| POST | `/api/job/reorder` | 将排队任务置顶或移动到另一任务之前 |
| POST | `/api/job/retry` | 从原始快照重试失败/取消任务，可只补跑剩余产物 |
| POST | `/api/queue/recovery` | 确认恢复或丢弃重启后待确认任务 |
| POST | `/api/jobs/batch` | 原子提交带任务组和依赖索引的批次 |
| POST | `/api/job/group-action` | 取消任务组或重试组内失败项 |
| GET | `/api/jobs?limit=` | 查询任务列表与队列概况 |
| GET | `/api/history?limit=&offset=` | 查询历史产物（分页，带 `hasMore`） |
| GET | `/api/history/tree?root=&limit=` | 按根作品返回整棵版本派生树（跨历史分页补齐版本链） |
| GET | `/api/file?path=` | 读取产物图片（二进制） |
| POST | `/api/import` | 本地图片导入：校验后落盘为「导入作品」（阶段十五 Phase A） |
| POST | `/api/local-upscale` | 本机端侧 2× 超分回传落盘：复用标准 upscale 产物 / 版本树（M3.5 Phase D） |
| GET | `/api/library` | 读取收藏 / 删除记录 |
| POST | `/api/library/favorite` | 收藏 / 取消收藏 |
| POST | `/api/library/delete` | 删除产物 |
| POST | `/api/workshop/perceive` | 端侧 L2 视觉感知（可选）：接收 256×256 RGB，返回场景 / Noul / 专业度（M4.2c Phase 2） |
| POST | `/api/workshop/tags` | 感知标签持久化：把收敛后的场景 / Noul / 推荐摘要写回作品 `meta.workshopPerception`（Phase 2.5） |
| GET | `/api/local-models` | 本机端侧模型统一管理：列出已登记模型、缓存目录与下载进度 |
| POST | `/api/local-models/download` | 触发指定本机模型的后台懒下载与 SHA-256 校验 |
| POST | `/api/local-models/delete` | 删除指定本机模型的本地缓存文件释放磁盘 |
| POST | `/api/local-models/toggle` | 启用或停用指定的本机端侧模型（持久化到 `app-config.json`） |
| POST | `/api/local-models/dir` | 设置或重置全局本机模型存储目录（持久化到 `app-config.json`） |
| GET | `/api/local-models/file?id=` | 按需下载并流式输出已校验的本机 ONNX 模型二进制 |
| GET | `/api/local-models/hardware` | 本机只读硬件探测与算力天梯评估（显卡、显存/统一内存、磁盘余量与 7 款模型适配清单） |
| POST | `/api/enhance` | 提示词润色 / 英译 / 图转影（`mode: 'refine' \| 'translate' \| 'i2v'`） |
| POST | `/api/video/concat` | Shot Studio 多段视频无损拼接导出（基于本机 FFmpeg，流拷贝优先、失败自动重编码） |
| POST | `/api/intent` | 对话意图解析 |
| GET | `/api/tags/search` | L1 标签联想（中文 / 拼音 / 英文前缀） |
| POST | `/api/tags/lint` | L1 提示词质检与一键修复 |
| POST | `/api/tags/analyze` | 聚合提示词分析：单次返回质检、正文区间标注（`annotations`）、悬停双语释义（`terms`）、SDXL CLIP 物理分块偏移（`boundaries`）、全量修复补丁（`fixAllPatch`）与引擎遥测 |
| GET | `/api/tags/status` | L1 内置词库状态 |
| POST | `/api/tags/budget` | SDXL CLIP 75-token 预算与分块位置 |
| GET | `/api/tags/affinity?presetId=` | L3 模型词表雷达：读取随包分发的 `tag-affinity.json`（强响应分 + 弱响应词） |
| POST | `/api/tags/semantic` | L2-A 语义检索：按自然语言描述召回标签（纯本地向量，不依赖外部服务） |
| GET | `/api/outputs/attribution` | 读取成图白盒/黑盒热力图 sidecar（`<stem>.attr.json.gz`，64×64 uint8） |
| POST | `/api/outputs/evaluate` | 成图后提示词生效度复盘与交叉根因诊断（支持客户端断线/取消 `AbortSignal` 透传；本机 `sd-server` 默认单探针步 × 最多 4 段删词，返回漏画从句 `annotations` 回流编辑器） |
| GET | `/api/inspirations` | 代理拉取公开生图 / 视频灵感作品流与提示词元数据（按 `type=image\|video`、`rating=sfw\|nsfw`、`includeMode=and\|or` 及排序后的词表隔离缓存；有筛选时按当前 `period` 优先、`AllTime` 去重补全；上游不可达回 `502 inspirations_upstream_failed`） |
| GET / POST / DELETE | `/api/inspirations/bookmarks` | 全局灵感收藏（书签）：按 `appConfig.root/cache/inspiration-bookmarks.json` 持久化完整作品快照并触发后台缩略图预热，支持按媒体类型 / 分级 / 关键词（含 `includeMode=and\|or`）过滤 |
| GET | `/api/inspirations/bookmarks/thumb` | 读取本地缓存的灵感收藏缩略图（`appConfig.root/cache/inspiration-thumbs/`）；未命中时按需回源并落盘 |
| GET | `/api/inspirations/resource` | 按 `versionId`（可选 `rating=sfw\|nsfw`）代理并缓存 Civitai 模型/LoRA 版本详情（触发词、基础架构、预览图与下载信息），用于灵感墙海报微卡片与详情弹窗 |
| GET | `/api/poses/catalog` | 代理并缓存姿势库中文索引（按姿势组聚合，默认 SFW 过滤；上游不可达回 `502 poses_upstream_failed`） |
| GET | `/api/poses/asset` | 按姿势 ID 按需拉取并缓存素体白模缩略图（`thumb`）或高清深度图（`depth`）；上游不可达回 `502 poses_upstream_failed` |
| POST | `/api/reveal` | 在文件管理器中打开产物目录 |
| GET | `/api/settings` | 读取运行设置的脱敏视图（`hfToken` 只回布尔与来源） |
| POST | `/api/settings` | 保存运行设置（空闲关机 / 加速器 / HF Token / 预挂载 / 依赖约束） |
| GET | `/api/ui-state` | 读取工作台界面状态（高级设置折叠等白名单字段） |
| POST | `/api/ui-state` | 保存工作台界面状态（合并白名单字段） |
| GET | `/api/kaggle/login` | 读取 Kaggle 直连登录态 |
| POST | `/api/kaggle/login` | 发起 / 取消登录，或提交粘贴的授权码 |
| GET | `/api/colab/login` | 读取 Colab Google 登录态与授权摘要 |
| POST | `/api/colab/login` | 发起 / 取消 Colab 登录，或提交回调参数 |
| GET | `/api/workspace` | 当前工作区 + 最近列表 + 是否可切换（桌面客户端） |
| POST | `/api/workspace` | 切换工作区（body `{ path }`；有活跃任务时 409 `workspace_busy`） |
| GET | `/api/app-settings` | 全局应用设置脱敏视图（界面语言主题 / 创作助手模型 / 私有 Worker、商业生图 API、SaladCloud 摘要 / 工作区 / 版本 / 更新配置） |
| POST | `/api/app-settings` | 合并保存全局应用设置（`ui`、`llm`、`clearLlmApiKey`、`update`、`worker`、`imageApi`、`salad`） |
| POST | `/api/update/check` | 手动触发一次只读版本检查（NSIS 安装态由主进程独占更新，回 `{ mode: 'electron' }` 占位） |
| POST | `/api/llm/models` | 获取 Provider 的模型列表（Host 代理 `/models`，失败降级 `pi-ai` 内置目录） |
| POST | `/api/worker/probe` | 探测私有 Worker（入参 `{ endpointUrl?, token? }`；返回脱敏 phase / protocolVersion / hardware / error，不落 Token） |
| POST | `/api/salad/probe` | 只读探测 SaladCloud 账号（`apiKey / org / project`，返回配额与资源计数，不创建容器） |
| POST | `/api/salad/preview` | 只读预览 SaladCloud 实时卡型、在线节点数、组织配额与基准耗时/成本预估，不创建容器 |
| POST | `/api/vast/preview` | 只读预览 Vast.ai 主机选择器（`preference / maxHourlyBudget / sessionMode / presetId`，返回 Top-K 候选与空池预算提示，不创建实例） |
| GET | `/api/cloud/inventory` | 读取云端付费算力控制面受管资源账本（SaladCloud / Vast.ai；支持 `?refresh=1` 强制实时拉取） |
| POST | `/api/cloud/inventory/sync` | 立即向已配置的付费云厂商控制面同步受管资源清单 |
| POST | `/api/cloud/inventory/destroy` | 销毁单个或全部受管云端付费实例并在控制面二次复核清零 |
| GET | `/api/local-gpu/config` | 读取本机 GPU 配置（`local-gpu.json` + 环境变量合并后的脱敏视图与校验结果） |
| POST | `/api/local-gpu/config` | 保存本机 GPU 配置到应用数据目录 `local-gpu.json`（`serverPath` / `modelPath` / `vaePath` / `paramsBackend` / `models` 等） |
| GET | `/api/local-gpu/loras` | 读取本机「我的 LoRA 卡片库」（合并已导入本机的 `<sha256>.json` Sidecar 卡片与 `cards.json` 中已解析保存的远端 LoRA 卡片） |
| POST | `/api/local-gpu/loras/cards` | `{ provider?, url?, repo?, weight?, downloadUrl?, name?, family?, trigger?, weightRange?, card? }` 保存或更新远端 LoRA 卡片到本机卡片库 |
| DELETE | `/api/local-gpu/loras/cards` | `{ cardId }` 删除指定 LoRA 卡片（本机卡片同步清理托管的 `.safetensors` 与 `.json`） |
| POST | `/api/local-gpu/loras/import` | `{ path, family, basePresetId?, compatibleModes?, allowRemoteLookup?, allowLlm? }` 导入本机 `.safetensors`（16 B–2 GiB），校验文件头与张量偏移并执行三层读卡（文件头 / 可选 SHA-256 反查 / 可选 AI 语义读卡），返回 `{ ok, lora, cards }`；SHA-256 托管，原文件可移动，仅限本机挂载 |
| POST | `/api/local-gpu/loras/import-url` | `{ downloadUrl, url?, family?, name?, card?, trigger?, weightRange?, allowRemoteLookup?, allowLlm? }` 从白名单域名（Civitai / HuggingFace / ModelScope）流式下载 `.safetensors` 到本机 LoRA 库并校验文件头，返回 `{ ok, lora, cards }` |
| GET | `/api/local-gpu/loras/download` | 查询当前本机 LoRA 下载/导入任务快照（`{ ok, downloads }`），供任务队列断线/刷新后对齐进度 |
| POST | `/api/local-gpu/loras/download/cancel` | `{ id? }` 取消正在进行的本机 LoRA 下载或清除失败提示条目，返回更新后的 `{ ok, downloads }` |
| POST | `/api/local-gpu/loras/inspect` | `{ url, family?, locale?, allowLlm?, saveCard? }` 解析 Civitai / HuggingFace / ModelScope LoRA 链接（HF 通过 Range 零全量下载读头），合并官方元数据与可选 AI 语义读卡并默认写入卡片库，返回 `{ ok, inspected, cards? }` |
| GET | `/api/lora-recipes` | 读取本机已保存的自定义 LoRA 配方列表（`<appData>/lora-recipes.json`，兼容 `single` 与 Wan 2.2 `dual` 双专家槽） |
| POST | `/api/lora-recipes` | `{ id?, name, basePresetId, family?, loras, params?, promptPrefix?, negativePrefix?, nsfw? }` 保存或更新自定义 LoRA 配方 |
| DELETE | `/api/lora-recipes` | `{ id }` 删除指定自定义 LoRA 配方 |
| POST | `/api/local-gpu/probe` | 探测本机 GPU 设备与权重文件状态（`sd-server --list-devices` / `vulkaninfo` 降级，不启动长驻进程） |
| GET | `/api/local-gpu/setup` | 查询 Windows x64 本机 GPU 自动准备状态；可传 `presetId` / `variantId`，按所选挡位读取就绪与进度。未指定目标时报告当前准备模型/变体及真实阶段，失败后保留目标和原因，供全局下载队列恢复 |
| POST | `/api/local-gpu/setup` | `{ action: 'start'|'cancel', presetId?, variantId? }` 校验下载或取消保留断点；缺省只准备引擎。共享 VAE/编码器校验后跳过，磁盘预算和进度只计缺失文件 |
| GET | `/api/local-gpu/controlnet` | 查询 SDXL 家族共享 ControlNet Union ProMax 权重状态（`presetId` / `variantId`，不触发下载） |
| POST | `/api/local-gpu/controlnet` | `{ presetId?, variantId? }` 按需下载并校验共享 ControlNet 权重；已就绪时直接返回状态 |
| POST | `/api/local-gpu/models/delete` | `{ presetId, variantId? }` 清理指定本机生图模型/变体权重并更新 `local-gpu.json`；其他已配置挡位仍在复用的共享文件自动保留 |
| GET | `/api/custom-models` | 读取已注册的多源自定义底模列表（含生图 + Wan 2.2 视频主干，附带原地引用可用性、托管下载进度与预设投影） |
| POST | `/api/custom-models/inspect` | `{ url?, path? }` 解析 Civitai / `.red` / HuggingFace / `hf-mirror` / ModelScope 底模链接（HF/MS 通过 Range 读头）或原地读取本地 `.safetensors`/`.gguf` 文件头，返回安全扫描状态、推断架构与元数据 |
| POST | `/api/custom-models` | 保存或更新自定义底模卡片到 `custom-models.json`（本地文件默认 `storageMode: 'reference'` 原地零拷贝引用；远程链接支持 `storageMode: 'managed'`） |
| POST | `/api/custom-models/delete` | `{ id, deleteFiles? }` 删除指定自定义底模卡片（原地引用模式绝不删除用户原文件；托管模式按需清理下载文件与 `.part`） |
| POST | `/api/custom-models/download` | `{ id }` 触发远程托管自定义底模的断点续传下载（含磁盘余量预检、`headerResolver` 防鉴权泄漏、SHA-256 校验与共享组件补齐） |
| POST | `/api/custom-models/download/cancel` | `{ id? }` 取消正在进行的自定义底模下载并保留 `.part` 断点 |
| GET | `/api/traces/summary` | 本地性能账本聚合（`range=7d\|30d\|90d\|all`，可选 `provider` / `presetId`）：KPI、成功样本分段耗时、每日趋势、Provider / 模型排行与归一失败分布 |
| GET | `/api/traces/runs` | 本地账本分页明细（`range` / `type=all\|run\|session` / `provider` / `presetId` / `status` / `limit` / `offset`），按时间倒序 |
| GET | `/api/traces/export` | 导出脱敏账本（`format=json\|csv`、`range`），`Content-Disposition: attachment`；不含提示词 / 图片 / 路径 |
| DELETE | `/api/traces` | 清空本机账本及归档文件，返回 `{ ok, removed }` |
| POST | `/api/agent/chat` | 创作 Agent 对话（SSE；请求体 `{ messages, system?, stream?, stage?, references?, locale?, presetId?, cfg? }`） |
| GET | `/api/chat` | 读取当前工作区持久化的助手对话历史（`<workspace>/.aigc-studio/chat.json`） |
| POST | `/api/chat` | 保存或清空当前工作区助手对话历史（body `{ messages }`） |
| POST | `/api/feedback` | 提交应用内用户反馈（`{ category, message, contact?, includeDiagnostics?, clientContext? }`），Host 脱敏装配环境指纹后转发至云端端点；开发态未配自定义端点走 dry-run |
| POST | `/api/telemetry-event` | 受限匿名遥测中继（仅白名单事件 `update_check_result` / `onboarding_shown` / `onboarding_choice` / `auth_modal_opened` / `auth_modal_cancelled` / `auth_check_result` / `feedback_opened`），复用本地隐私门禁与环境隔离 |
| GET | `/api/mcp/status` | 桌面端 MCP 接入中心自检（`?refresh=1` 强制重测 Node 版本）：返回 `environment`（Node ≥ 20 / `mcp/server.mjs` / `runtime.json`）、标准 `mcpServers` 片段、各主流客户端配置状态及最近外部 MCP 调用动态 |
| POST | `/api/mcp/install` | `{ clientId, action?: 'install'|'remove' }` 非破坏性合并写入或移除指定客户端（Cursor / Claude Code / Claude Desktop / Windsurf / Antigravity）的 `aigc-studio` MCP 配置，原文件 JSON 损坏时拒绝覆盖 |

> 桌面客户端（AIGC Studio）在原有路由之外新增了 `/api/workspace`、`/api/app-settings`、
> `/api/llm/models`、`/api/agent/chat` 四组接口，并把本地访问限制为 `127.0.0.1` + 启动期 Bearer Token
> （见 `docs/MIGRATION_SPEC.md` §2）。

### 2.1 会话与状态

#### `GET /api/state`

获取当前插件运行状态全貌（前端轮询面板与徽章的数据来源）。

- **响应字段**：

| 字段 | 说明 |
| :--- | :--- |
| `version` | 产品版本（与契约 `APP_VERSION` / `package.json` 一致） |
| `protocol` | Host↔Worker 协议版本（只读，`PROTOCOL_VERSION`）；客户端/诊断据此判断远端是否需要升级 |
| `defaultPreset` | 默认预设 id |
| `presets` | 预设的公开视图数组（见下） |
| `session` | 会话快照（字段见 §1.1） |
| `probe` | 最近一次环境检测结果；未检测时为 `null` |
| `probeAt` | 最近一次检测完成的时间戳（毫秒） |
| `probeLastGood` | 最近一次**成功**的检测结果（用于配额不可用时回退展示）；从未成功为 `null` |
| `probeLastGoodAt` | 最近一次成功检测的时间（ISO 字符串）；从未成功为 `null` |
| `jobs` | 最近 10 条任务（`Job` 公开视图，见 §2.2） |
| `lastJob` | 最近一条完成/失败的任务，或 `null` |
| `queue` | `{ running: id \| null, pending: number }` |
| `provider` | 当前创作算力来源设置；作为普通创作请求的缺省来源 |
| `settings.workshopCloudProvider` | 工坊显式云端通道偏好；未选择时为空，自动解析结果不写入设置 |
| `configuredProviders` / `workshopConfiguredProviders` | 创作可选来源与工坊可选云 GPU 来源目录 |
| `devMode` | 是否通过 `devEndpoint` 走本地联调 |
| `kaggleTransport` | 当前生效的 Kaggle 访问方式：`direct`（Node 直连 Kaggle API + 内置 OAuth 登录，**默认**）或 `cli`（调用本机 `kaggle` CLI，兼容退路） |
| `update` | 客户端版本检查快照：`current` / `latest` / `hasUpdate` / `releaseUrl` / `checkedAt` / `stale` / `error`（见下） |

- **响应示例**：

```json
{
  "version": "0.11.0",
  "defaultPreset": "sdxl-lightning",
  "presets": [
    {
      "id": "sdxl-lightning",
      "label": "SDXL Lightning",
      "family": "SDXL",
      "short": "Lightning",
      "description": {
        "zh": "4 步极速出图，平衡画质与耗时",
        "en": "4-step fast generation, balanced quality"
      },
      "repo": "stabilityai/stable-diffusion-xl-base-1.0 + ByteDance/SDXL-Lightning",
      "params": "3.5B + LoRA",
      "license": "OpenRAIL++",
      "licenseKind": "open",
      "gated": false,
      "gpus": 1,
      "downloadGb": 6.78,
      "size": 1024,
      "sizeOptions": [768, 1024, 1152],
      "steps": 4,
      "cfg": 0,
      "peakVramMb": 10347,
      "loadSeconds": 7.7,
      "steadySeconds": 6.2,
      "tier": "fast",
      "negativeHint": "blurry, low quality, deformed, extra limbs",
      "promptStyle": "concise",
      "qualityPrefix": "",
      "supportsImg2Img": true,
      "supportsInpaint": true,
      "supportsReference": false,
      "supportsNegative": true
    }
  ],
  "session": {
    "state": "ready",
    "phase": "warm",
    "detail": null,
    "presetId": "sdxl-lightning",
    "kernelId": "username/imagen-1a2b3c4d",
    "kernelUrl": "https://www.kaggle.com/code/username/imagen-1a2b3c4d",
    "kernelStatus": "RUNNING",
    "endpointUrl": "https://xxxx.trycloudflare.com",
    "device": "Tesla T4",
    "deviceCount": 2,
    "modelId": "sdxl-lightning",
    "tunnelProvider": "cloudflare",
    "startedAt": "2026-11-09T04:00:00.000Z",
    "readyAt": "2026-11-09T04:06:00.000Z",
    "lastProbeAt": "2026-11-09T04:07:02.000Z",
    "idleTimeoutSec": 1800,
    "error": null
  },
  "queuePolicy": { "slowMs": 180000, "stalledMs": 600000 },
  "update": {
    "current": "0.14.0",
    "latest": "0.15.0",
    "hasUpdate": true,
    "releaseUrl": "https://github.com/nanxfu/aigc-studio/releases/tag/v0.15.0",
    "checkedAt": "2026-11-16T00:00:00.000Z",
    "stale": false,
    "error": null
  },
  "probe": null,
  "probeAt": 0,
  "probeLastGood": null,
  "probeLastGoodAt": null,
  "jobs": [],
  "lastJob": null,
  "queue": { "running": null, "pending": 0 },
  "devMode": false
}
```

> `presets` 是 `publicPresets()` 的结果：不含 `pipeline`（下发远端 daemon 用的加载描述），避免同一份数据在
> 客户端快照里出现两份；`supportsImg2Img` / `supportsInpaint` / `supportsReference` / `supportsNegative`
> 等能力字段随公开视图下发，客户端据此决定统一参考图 / 底图槽的单图或多图形态、涂抹入口与
> 「排除项」是否可用；旧 Host 缺某个能力字段时客户端一律按 `false` 处理，不影响纯文生图。
> 当前客户端在同一左栏槽位承接两种不同请求：`supportsReference === true` 使用原生多图 `references`；
> `supportsImg2Img === true && supportsReference !== true && inpaintOnly !== true` 使用单图重绘 `reference + strength`。
> 两个模型能力位仍互斥；`inpaint`、`outpaint` 与 `upscale` 保持在舞台工具域。
>
> `queuePolicy` 是排队分级阈值（毫秒）：客户端据此决定「排队比平时久」提示与「换新实例重排」横幅的出现时机。
> 旧 Host 不下发该字段时，客户端回落到契约 `TIMEOUTS.queueSlowMs` / `queueStalledMs`。
>
> **历史说明**：以下 `update` 说明为 DSH 插件时期行为；独立桌面端已切至 `GET/POST /api/app-settings` 的 `update` 段（`updateCheck / autoHotUpdate / updateSource / updateMirrorUrl`）与双轨热/冷更新体系（见 [`HOT_AND_COLD_UPDATE_PLAN.md`](plans/HOT_AND_COLD_UPDATE_PLAN.md)）。
>
> `update` 是插件**自身**的版本检查快照，与云端会话版本无关：Host 只读查询 npm 注册表的
> `aigc-studio/latest`（npmjs 失败回退 npmmirror，单次 4 秒超时），成功结果缓存在
> `<workspace>/.aigc-studio/update-check.json`（24 小时有效），启动约 5 秒后首次检查、之后按 TTL 复查，
> 失败静默保留上一次成功结果。只有 `hasUpdate=true` 时客户端才在顶栏算力胶囊上显示红点，
> 并在算力弹层给出「新版本 vX 可用（当前 vY）」、`engines.dsh` 要求与 Release 说明链接；
> **不下载、不安装、不阻断出图**。开发模式（`devEndpoint`）或插件配置 `updateCheck: false` 时不发起请求。

#### `POST /api/probe`

主动触发本地 Kaggle 环境检测（安装/登录状态、配额）。检测会并发调用 `kaggle` CLI，首次约 20~30 秒。

- **响应**：`{ "ok": boolean, "probe": Probe }`，`ok = probe.auth.ok`。

`Probe` 结构：

| 字段 | 说明 |
| :--- | :--- |
| `provider` | 固定 `"kaggle"` |
| `cli.present` | CLI 是否存在 |
| `cli.version` | CLI 版本字符串（可能为 `null`） |
| `cli.username` | 读到的 Kaggle 用户名（可选） |
| `cli.error` | CLI 不可用时的原因（可选） |
| `auth.ok` | 鉴权是否通过 |
| `auth.checkedAt` | 检测时间（ISO 字符串） |
| `auth.errorCode` | 失败时的错误码：`cli_missing` / `cli_timeout` / `auth_required` / `unknown` |
| `auth.detail` | 失败详情（可选，截断 300 字符） |
| `quota.available` | 配额是否可读；不可读时只有 `raw` |
| `quota.usedHours` / `remainingHours` / `totalHours` / `refreshAt` | 配额明细（可读时） |
| `quota.raw` | CLI 原始输出片段 |
| `notes` | 给用户看的说明数组 |

- **响应示例**：

```json
{
  "ok": true,
  "probe": {
    "provider": "kaggle",
    "cli": { "present": true, "version": "2.2.5", "username": "someone" },
    "auth": { "ok": true, "checkedAt": "2026-11-09T04:07:02.000Z" },
    "quota": {
      "available": true,
      "usedHours": 0.72,
      "remainingHours": 29.28,
      "totalHours": 30,
      "refreshAt": "2026-11-14T00:00:00+00:00",
      "raw": "GPU  0.72h  29.28h  30.00h  2026-11-14T00:00:00+00:00"
    },
    "notes": ["kaggle CLI 2.2.5", "账号接入正常"]
  }
}
```

#### `POST /api/session/start`

启动指定来源的 GPU 会话。具备幂等性（同一来源的会话已在运行中直接返回当前快照；`error` 态可重试）。手动跨源启动不能替换仍在使用的会话。

- **请求体**：`{ "presetId": "sdxl-lightning", "provider": "kaggle", "variantId": "auto", "forceNew": false, "replace": false }`
  - `presetId` 可选；未知 id 回退 `defaultPreset`；
  - `provider` 可选，取契约 `PROVIDER_IDS`；省略时按请求接收时的运行设置处理，非法值返回 `400 invalid_request`。工作台在来源保存成功后显式携带，避免后续设置修改影响本次启动；
  - `variantId` 可选；影响容器资源估算及本机启动的实际权重，后续每次 `/api/generate` 仍独立解析并下发；本机按精确挡位切换文件，显式缺失不回退到其它档；
  - `forceNew: true`：跳过「接管旧排队」检查，直接推送新 Kernel（`error` 态重试时使用）；
  - `replace: true`：换新实例重排，允许在 `provisioning` / `connecting` 等活跃状态下放弃当前会话——
    Host 先 best-effort 删除旧 Kernel，再推送新 Kernel；同来源等待中的任务继续等待新会话。运行中任务禁止重排；手动跨源连接活跃会话返回 `409 session_in_use`，不停止旧任务或旧会话。旧 Host 会忽略该字段。
- **响应**：`{ "ok": true, "session": SessionSnapshot }`；启动流程失败时仍为 HTTP 200、`ok: false`，实际错误见 `session.error`。客户端同时检查 HTTP 状态和响应体 `ok`；本机权重缺失的 `local_model_missing` 提供对应模型/精度档下载指引。

#### `POST /api/session/stop`

关机。通知远端容器退出并清理本地连接状态（best-effort，不等待远端确认）。

- **响应**：`{ "ok": true, "session": { "state": "stopping" | "absent", ... } }`

#### `GET /api/logs?since=<n>`

把远端 daemon 的日志环增量透传给工作台日志抽屉（协议见 `worker/daemon.py` 的 `GET /logs`），
同时附带 Host 本地滚动日志的尾部，便于在会话未启动或隧道断开时排障。

- `since`：上次拿到的游标 `next`，非负整数，默认 0；环形缓冲只保留最近 400 行。
- `hostLines`：Host 本地日志文件 `<workspace>/.aigc-studio/logs/host.log` 的最近 120 行（已脱敏，旧的在前），
  与 `lines` **分开返回、不混排**；无文件或读取失败时为 `[]`。该字段在所有响应分支（成功 /
  `session_absent` / `logs_unavailable`）都会出现，老客户端忽略即可。
- `env`：诊断环境指纹，仅供前端「复制诊断信息」使用，**只含非敏感信息**：
  `{ platform, nodeVersion, hasProxyEnv, hasFallbackTunnel, hasCustomDatasets, hasPipConstraints, hasHfToken,
  timings: { sessionStartMs, sessionUptimeMs, readyUptimeMs } }`。布尔开关表示「是否配置」而不是配置值；
  `timings` 是毫秒耗时摘要（缺失为 `null`）。**不允许**出现代理 URL、Token、工作区绝对路径或 prompt 正文。
  该字段在所有响应分支都会出现，老客户端忽略即可。
- **响应**（始终 HTTP 200，用 `ok` 表达可用性，避免客户端把「暂时拿不到日志」当成网络故障）：

```json
{
  "ok": true,
  "since": 0,
  "next": 128,
  "lines": ["[boot] 运行时就绪…", "[tunnel] 隧道就绪：https://…"],
  "hostLines": ["[2026-11-11T23:10:00.123Z] [info] [index] 插件已加载", "[2026-11-11T23:10:03.456Z] [warn] [session] transition absent->starting"],
  "env": {
    "platform": "win32",
    "nodeVersion": "22.14.0",
    "hasProxyEnv": true,
    "hasFallbackTunnel": false,
    "hasCustomDatasets": false,
    "hasPipConstraints": false,
    "hasHfToken": true,
    "timings": { "sessionStartMs": 268000, "sessionUptimeMs": 540000, "readyUptimeMs": 272000 }
  }
}
```

- 会话未启动 / 没有远端连接：`{ "ok": false, "code": "session_absent", "message": "…", "since": 0, "next": 0, "lines": [], "hostLines": [...], "env": {…} }`
- 远端不可达或协议漂移：`{ "ok": false, "code": "logs_unavailable", "message": "…", "since": n, "next": n, "lines": [], "hostLines": [...], "env": {…} }`

### 2.2 出图任务

队列在 Host 侧串行执行：同一时刻最多 1 个 `running`，其余按提交顺序排队。

> **远端异步 job 协议（v0.5.0 起）**：Host 不再同步等待整段采样。提交路径是
> `POST /generate`（远端只校验并返回 `202 {status:"accepted", job_id}`，耗时 <100ms）+
> 每 `TIMEOUTS.remoteJobPollMs`（2s）一次 `GET /job?id=<job_id>` 轮询，
> 直到 `status=done`（带 `results`）、`failed`（带 `error.code`）或单张等待预算耗尽。
> 这样一条 HTTP 连接不会挂住几十秒而无任何响应字节，Cloudflare quick tunnel 与本地代理
> 不会把「空闲连接」判死；远端失败也仍能通过正常的 HTTP 语义（job 的 `error.code`）表达，
> 不需要提前写 200 而丢掉 500。
>
> **逐张提交**：为了实现运行中的合作式取消，Host 对 `count>1` 的任务**每张单独提交**一个远端 job
> （`tasks` 只含 1 项，幂等键为 `<宿主 job.id>-<两位序号>`），一张完成后才提交下一张；宿主侧
> 汇总 `job.progress = { done, total }`。取消 running 任务时，当前这张照常出完，剩余张数不再提交。
> `generateTimeoutMs` 是**每个远端 job**的等待预算（默认 10 分钟，含本张模型加载）；
> 前面的下载、出图与结果下载不会挤占下一张的窗口。单批仍受张数上限与合作式取消约束。
> 后续图片失败时，已接回的图片会落盘保留，队列显示已保留张数并允许查看。
> `/job.phase` 与 job SSE 事件提供 `queued / loading / running / finalizing` 阶段，
> Host 的 `stageCode` 使用 `remote-queued / loading / running / finalizing`；旧 Worker 缺少阶段字段时回落到状态与步数。
> `progress.step/steps` 透传到客户端，当前图片接回之前不提前显示下一张。
>
> **轮询容错与幂等续接**：隧道重建期间单次 `GET /job` 失败不判任务失败——连续失败只要
> 仍在持续时长窗口内（`TIMEOUTS.remoteJobPollFailureGraceMs`，默认 120 秒）就按指数退避
> 继续查同一个远端 job。窗口用尽后用**同一个幂等键**重新 `POST /generate`
> 接回原任务（远端命中幂等键会返回原 job，不重复入队），最多重投
> `TIMEOUTS.remoteJobResumeMaxAttempts`（默认 2）次；重投次数用尽或整体预算耗尽才判
> `generate_failed`；单张等待预算耗尽使用 `generate_timeout`。`404 unknown_job` 是明确的终态，不重试也不重投。

#### `POST /api/generate`

提交新的文生图请求。

- **请求体**：

| 字段 | 类型 | 约束（越界自动钳制，不报错） |
| :--- | :--- | :--- |
| `tool` | string | 可选，缺省 `generate`；取值 `REQUEST_TOOLS`（`generate` / `upscale` / `outpaint` / `mesh3d`），其它值 400 `invalid_request`。各类请求的差异见下方「高清放大」「扩图」与「图生 3D」 |
| `provider` | string | 可选，取契约 `PROVIDER_IDS`；非法值 400 `invalid_request`。省略时取请求接收时的运行设置；入队后固定为 `job.provider`，后续切换设置不迁移已有任务。工坊任务中表示提交时的创作来源上下文，实际执行来源可由工坊路由另行解析 |
| `workshopCloudProvider` | string | 可选，仅 `tool=mesh3d` 的旧客户端兼容字段：显式工坊云端通道偏好，取 `kaggle` / `colab` / `salad` / `private-worker`；非法值 400 `invalid_request`。现行客户端不再持久化或下发该字段，统一由 Host 按工具能力自动解析执行节点；过渡期 Host 仍接受显式值（见 [`3D_CREATION_SEMANTICS_REDESIGN.md`](archive/completed-plans/3D_CREATION_SEMANTICS_REDESIGN.md)） |
| `prompt` | string | `generate` / `outpaint` 必填，trim 后 1~2000 字符；空则 400 `invalid_prompt`。`upscale` 可空（只作为产物标题记录） |
| `negativePrompt` | string | 可选，截断到 1000 字符；默认空 |
| `presetId` | string | 可选，未知 id 回退默认预设；`upscale` 忽略该字段 |
| `variantId` | string | 云端未传或 `auto` 默认使用全精度 `full`；显式传入 `providers` 白名单允许的任意云端档位/量化变体（如 `compact-q4`、`dmd2`、`quality`）均放行，仅不在该算力白名单内时返回 400。本机提供 Q4/Q8，Klein 4B 未传/`auto`/旧 `full` 解析为 `local-q4`，另支持 `local-q8` / `quality-q4` / `quality-q8`；RealVisXL、Z-Image、Klein 9B、Qwen 本机 `full` 表示默认 Q4、`local-q8` 表示 Q8。具体档须命中实际可用方案，不静默回退 |
| `lora` | object | 可选风格：内置 `{ id, scale? }`、HF `{ repo, weight, family?, basePresetId?, compatibleModes?, scale?, trigger? }` 或本机 `{ source: 'local', assetId, scale?, trigger? }`；只用于 `tool=generate`（含图生图/蒙版重绘）。Host 校验底座/模式，本地资产从托管记录恢复兼容范围，只允许 `local-gpu` |
| `width` / `height` | integer | 全局绝对边界 256~3072，并按所选模型的 `executionSizeRange.step` 对齐；该范围是原生 `sizeRange` 与全部已登记 runtime plan 的交集，字段缺失时回退 `sizeRange`。模型级 `min` / `max` / `maxPixels` 更严格时优先。固定枚举云服务商会在入队时落到其真实输出尺寸。`upscale` 传源图宽高（长边不得超过 `UPSCALE.maxInputEdge` = 2048）；`outpaint` 传扩张后画布宽高 |
| `steps` | integer | 1~60；缺省取预设 `steps` |
| `cfg` | number | 0~20；缺省取预设 `cfg` |
| `seed` | integer | 0~2147483647；省略则随机。多张时第 `i` 张为 `seed + i` |
| `count` | integer | 1~4，默认 1 |
| `waitSeconds` | integer | 0~600：>0 时该请求最多等待任务结束 N 秒再返回（默认 0，立即返回） |
| `autoStart` | boolean | 默认 `true`；`false` 时不自动唤醒会话 |
| `reference` | object | 可选。单图整图重绘 / 局部重绘 / 舞台画布处理（M3 / 0.12.0）：`{ path?, image?, strength?, mask?, sourcePath?, outpaintContent? }`，`path` 与 `image` 二选一，`mask` 可叠加；`sourcePath` 是 `image` 来源的溯源路径（扩图用），`outpaintContent` 是 `image` 来源的原图内容框（扩图用，见下方「本地画布来源」）；详见下方「图生图参考图」 |
| `references` | string[] | 可选。仅原生参考模型使用 1~`LIMITS.referenceImages.maxCount`（2）个 `outputs/` 内路径；单图重绘由表单槽位转换成 `reference: { path, strength }`，不会发送 `references`。两种请求形状互斥；任何非空左栏参考槽都与 Hires Fix 互斥 |
| `duration` | integer | 可选，仅视频模型（M4.1）：5~15 秒，按模型 `video.duration` 钳制；固定时长模型（Wan 系列）忽略该字段 |
| `resolution` | string | 可选，仅视频模型：`480p` / `768p`，不在模型档位内时回落到模型默认值 |
| `targetFaces` | integer | 可选，仅 `tool=mesh3d`：4000~200000，越界按契约钳制；缺省 40000 |
| `texture` | boolean | 可选，仅 `tool=mesh3d`：按所选模型 `MESH3D.models[].texture` 校验；`hunyuan3d-2mini` 传 `true` 返回 400 `invalid_request`，`hunyuan3d-2.1` 需远端 `3d-devel` 容器上报 `capabilities.mesh3d.pbr=true` |

**图生 3D（`tool=mesh3d`，M4.4a）**：

- 实际执行走自有云 GPU（Kaggle / Colab / Salad / 私有 Worker）。请求里的 `provider` 保留创作来源上下文；
  队列另行解析并固定实际执行来源 `job.provider`。创作来源为 `cloud-api` 或 `local-gpu` 时不阻断图生 3D，
  工坊执行也不改写创作来源。
- 旧客户端的 `workshopCloudProvider` 仍被兼容解析；现行客户端不再下发。未显式指定时依次复用活跃云 GPU 会话、
  创作云 GPU 来源、已配置云 GPU 来源，最后回退 Kaggle；自动解析结果不持久化，也不改写创作来源。
- 源图复用 `reference`（`path` 或 `image_b64` / `image` 二选一），**必须是带透明通道的 PNG**（RGBA / LA /
  P+`tRNS`）：图生 3D 把输入当孤立物体，背景会被烧进网格。不传 alpha 或长边越界（256–1024）
  的图在 Host 提交期（base64 `400 invalid_request`）或执行前读盘（`path`）即拦截，不传过隧道。
  创作台 3D 面板默认先跑本机端侧 `rmbg-1.4` 自动去背；源图已是合格透明 RGBA 时直接复用，不重复处理。
  边界取契约 `limits.mesh3d`（长边 256–1024、原始字节 ≤ 8 MiB）。不接受蒙版与 `references`。
  输入超长边时缩放并保留 Alpha，通过 `reference.sourcePath` 记录原作品；Worker 在解码后还校验实际 Alpha 内容，全透明 / 全不透明均拒绝。
- 模型目录见契约 `MESH3D.models`：`hunyuan3d-2mini`（`tencent/Hunyuan3D-2mini`，
  `texture: false`，纯几何白模）与 `hunyuan3d-2.1`（`tencent/Hunyuan3D-2.1`，
  `texture: true`，需 `3d-devel` 容器与 24 GB+ 显存）。远端载荷为
  `{ tool, model, jobId, reference: { image_b64 }, mesh3d: { model, targetFaces, texture } }`，
  不读扩散 `pipeline` / `tasks`。
- 一条任务只出一个产物：`outputs/<...>/01.glb`。Host 在**创建目录之前**校验 GLB 容器
  （魔数 / glTF 2.0 / 声明长度与实际字节一致 / 分块边界 / JSON 块可解析 / 至少一个三角面 /
  ≤ `MESH3D.maxOutputBytes`（48 MiB）、网格与贴图没有外部资源 URI），失败按 `mesh3d_invalid` 让任务失败且不留下半截产物目录。
- 产物元数据：`meta.mediaType = "mesh3d"`，`meta.images[]` 每项 `mediaType: "mesh3d"` 与
  `mesh: { bytes, vertices, triangles, materials, hasTexture, pbrChannels, sha256, version, meshes, generator }`；
  `meta.mesh3d = { model, targetFaces, texture }` 记录网格参数。`meta.sourceImage` / `meta.rootImage`
  指向源作品，版本树把「概念图 → 去背 → `.glb`」串在同一棵树里。
- `Job.mediaType` 与历史条目同步透传 `mesh3d`；历史条目的 `images[].mesh` 只保留客户端需要的统计
  （`bytes / vertices / triangles / materials / hasTexture / pbrChannels / sha256`），`item.mesh3d` 是模型信息。
  `/api/file` 对 `.glb` 回 `model/gltf-binary` 并支持 Range 206，供 Three.js 直接加载。
- 当前运行时固定资产见 `worker/inference/mesh3d-assets.json`，白模无贴图与 UV 质量保证；已声明 `capabilities.tools` 的 Worker 若不含 `mesh3d`，Host 在远端提交前以 `load_failed` 提示更新。

**商业视频生成（`cloud-api`，M4.1）**：

- 视频模型与生图模型共用 `presetId` 命名空间（`cloud:<vendor>:<model>`），以预设 `mediaType: "video"`
  区分；目录见 [`shared/image-providers.js`](../shared/image-providers.js) 的 `videos`
  （硅基流动 `MiniMaxAI/MiniMax-H3`、`Wan-AI/Wan2.2-T2V-A14B`、`Wan-AI/Wan2.2-I2V-A14B`）。
- 参考图复用 `references` 槽位：第 1 张映射首帧、第 2 张映射尾帧（仅支持尾帧的模型接受 2 张）；
  模型不支持首帧时带参考图返回 `400 video_api_unsupported`。视频固定单条，`count` 钳制为 1；
  单图垫图 `reference` 与重绘蒙版不接受。
- 执行链路：`POST {baseUrl}/video/submit` → 轮询 `POST {baseUrl}/video/status`
  （`InQueue` / `InProgress` / `Succeed` / `Failed`）→ 立即下载到任务临时目录 →
  写 `outputs/<...>/01.mp4`。结果 URL 约 1 小时过期，必须即时下载；`stage` 依次为
  「提交视频任务 / 排队中 / 生成中 / 下载中」。
- 产物：`meta.mediaType = "video"`，`meta.images[]` 每项 `mediaType: "video"` 与 `duration`
  （秒；固定时长模型为 `null`）；`Job.mediaType` 与历史条目同步透传。`/api/file` 已支持
  `video/mp4` 与 Range 206，可直接播放与拖动。
- **画幅以容器为准**：厂商状态接口只回视频地址、不回分辨率，且**传参考图时输出画幅由图片比例决定**
  （真机实测：1024×1024 首帧 + `ratio=16:9` → 输出 640×640）。因此落盘前用 `probeMp4Size()`
  从 MP4 的 `stsd`/`avc1` 读真实宽高写入 `meta`，解析失败（非 MP4 / 分片）才退回按档位估算。

**图生图参考图（M3）与局部重绘蒙版（0.12.0）**：

- `reference.path`：`outputs/` 内作品的工作区相对路径（与 `/api/file?path=` 同一口径，
  严格限定在输出目录内、拒绝绝对路径与 `..`）；`reference.image`：前端上传/缩放后的 base64
  （可带 `data:image/png;base64,` 前缀），两者只能二选一。
- 体积上限 `LIMITS.reference.maxBytes`（24 MiB 原始字节），只接受 PNG / JPEG；长边上限
  `LIMITS.reference.maxEdge`（1536）由远端解码后等比缩小，小于 `LIMITS.reference.minEdge` 的图直接拒绝。
- `reference.strength`：重绘强度，按契约 `LIMITS.strength` 钳制并对齐（步长 0.05，默认 `0.6`）。
  不带蒙版的垫图上限是 `LIMITS.strength.max`（0.9）；带 `mask` 的局部重绘上限放宽到
  `LIMITS.strength.inpaintMax`（1.0）——大面积重绘需要更高的替换力度，只放宽这一档，
  img2img 的保守上限不变（Host 与 daemon 用同一口径）。
- `reference.mask`：可选，局部重绘蒙版。PNG base64（可带 `data:image/png;base64,` 前缀），
  黑白二值图：**白色为重绘区域、黑色为保留区域**；体积上限 `LIMITS.mask.maxBytes`（2 MiB）。
  只允许 PNG（蒙版是程序生成的二值图，JPEG 的压缩噪声会让边界不可控）。带 `mask` 时必须同时有
  `path` / `image` 之一（没有参考图就无从重绘），否则 `400 invalid_request`。远端解码后转灰度 `'L'`
  并用最近邻对齐到参考图精确宽高；未涂抹时不传该字段，请求体与纯图生图逐字一致。
  只对 `supportsInpaint = true` 的模型（当前 `sdxl-lightning` 与 `z-image-turbo`，前者为 Kaggle 兜底、
  后者仅 Colab）开放，其它 loader 由远端按白名单返回 `400 invalid_request`（文案明确「该模型不支持局部重绘」）。
- **空蒙版拦截**：解码对齐后统计白色（重绘）区域覆盖率，低于 `LIMITS.mask.minCoverage`
  （0.0005，即 0.05%）按空蒙版拒绝——任务在执行期、**加载模型前**以 `invalid_request` 失败，
  不浪费 GPU；全白（整图重绘）是合法请求，必须放行。客户端在导出前也用同一阈值拦住空涂抹。
- **羽化分档**：羽化半径随蒙版覆盖率自适应（精细小蒙版不波及周围像素）：覆盖率 < 0.5% → 2px，
  < 5% → 4px，更大按短边 0.8% 计算并钳在 6~8px。常量集中在 `worker/inference/reference_codec.py`
  顶部，真机复验后可只改常量。
- 首期只对 `supportsImg2Img = true` 的模型（当前 `sdxl-lightning` 与 `z-image-turbo`）开放参考图；
  远端对不支持的 loader 返回 `400 invalid_request`。参考图是 job 级参数：一张参考图跑整批 `count`（每张 seed 递增）。
- 专用局部重绘预设标记（`inpaintOnly = true`）：契约仍保留该能力位——这类预设只能带蒙版做局部重绘，
  **必须同时提供参考图与蒙版**；缺任一项时客户端拦下生成、Host 入队返回 `400 invalid_request`、
  daemon 提交期同样拒绝。阶段十七起 7 款现役资产均为 `inpaintOnly = false`（原 `sdxl-inpaint`
  专用 9 通道权重已下线），客户端仍有防御性兜底：选到该类预设时改用兜底预设并轻提示。
- 校验失败：路径/文件问题 → `400 invalid_path`；格式、体积、强度或模型能力问题 →
  `400 invalid_request`（执行阶段发现的问题让任务以 `invalid_path` / `invalid_request` 失败，
  不占用 GPU 加载模型）。
- 远端任务结果项在原有字段外带 `strength` / `referenceWidth` / `referenceHeight`（送入模型的参考图
  实际尺寸）；局部重绘再带 `inpaint: true` / `maskWidth` / `maskHeight`（客户端原始蒙版尺寸）。
  Host 只透传不消费，产物 `meta.json` 用 Host 自己的 `sourceImage` / `strength` / `inpaint` 记录出处。
- **非正方形参考图**：局部重绘分支给管线显式下传按 8 对齐的参考图宽高（`w // 8 * 8`、`h // 8 * 8`），
  不再依赖管线的缺省方形尺寸；管线不接受该参数时由 `__call__` 签名过滤丢弃，出图尺寸仍跟随参考图，
  像素合成（composite）保留为尺寸不一致时的兜底。日志会打印 `[gen] inpaint ... kw=...,height,...,width,...`。

**模型原生参考图（`references`，阶段十五 Phase C1，`supportsReference`）**：

- 与上面的单图垫图（`reference`）是**两条互斥路径**，同一个请求只能出现其中一个，同时给出时
  Host 入队前 400 `invalid_request`（不挑一条静默忽略）。`references` 只允许 `tool=generate`
  （`upscale` / `outpaint` 携带同样 400）。
- 请求形状：`references: ["outputs/<目录>/<文件>", ...]`，1~`LIMITS.referenceImages.maxCount`
  （2）个 `outputs/` 内作品的工作区相对路径（与 `reference.path` 同一套越界校验，
  拒绝绝对路径 / 盘符 / `..` / 非产物目录），重复路径直接拒绝。
- 能力门槛：所选预设必须 `supportsReference = true`（当前 `flux2-klein-4b`、`flux2-klein-9b`（仅 Colab）
  与 `qwen-image-2.1`（仅 Colab））；Host 入队前拦截，daemon 再按 loader 白名单
  （`reference_names()`，当前为 `flux2` 与 `qwen-image-2.1` 两个 loader）兜底，非支持模型收到参考图返回
  400 `invalid_request`（**不静默丢弃**）。
- 边界（`LIMITS.referenceImages`，契约唯一来源）：单张原始字节 ≤ 4 MiB、只接受 PNG / JPEG、
  长边 ≥ `minEdge`（128）；**每张参考图分别校验，不设 strength / 蒙版语义**（多传其它字段逐项 400）。
  Host 读盘后按 base64 膨胀估算总量，超过远端请求体预算（`TIMEOUTS.remoteGenerateMaxBytes`）
  时在执行阶段以 `invalid_request` 失败并给出「参考图总体积过大」的明确文案（不占用 GPU）。
- 推理语义：参考图只作为模型的图像条件（基础管线 `image=[PIL...]`，不经
  `AutoPipelineForImage2Image`、不吃 `strength`），**出图宽高严格取请求的 `width`/`height`**，
  不跟随参考图；执行期逐张完整解码一次、转 RGB、长边超过 `maxEdge`（1024）时等比缩小（不写盘）。
  参考图可带 RGBA 输入，解码时统一转 RGB（alpha 通道不参与条件）。
- 产物与溯源：`meta.json` 写 `referenceSources`（工作区相对路径数组）与 `source: "ai"`；
  这类产物**不折叠进参考图版本树**（`sourceImage` / `rootImage` 均为 `null`，每张候选图各自为根）。
  远端 results 不新增字段（图片实际宽高以 PNG 与 results 的 `width`/`height` 为准）。
- 校验失败：路径 / 文件问题 → `400 invalid_path`；格式、体积、数量、模型能力、互斥关系 →
  `400 invalid_request`；执行阶段发现的问题让任务以同码失败，不占用 GPU。
- **质量定位（真机实测，Kaggle 2×T4，Phase C1）**：Klein 4B 的参考条件属于**弱参考**——
  同 prompt / seed 下「1 张参考 vs 无参考」的输出 MAE 约 7.7/255，把参考图整体染蓝后 MAE
  约 19.2/255；构图与内容仍由**提示词与 seed 主导**，不是强风格迁移，也不保证主体强一致。
  产品文案不得写成「强一致参考 / 换脸级锁定」，参考图只作为模型条件参与，不保证成片与参考图一致。
- 耗时基线（同一批真机数据）：纯文生图 1024² 约 9.1s；1 张参考图约 21~22s；2 张约 31s；
  3 张约 52s。参考图使耗时近似线性增长而显存几乎不变（17941→17950/17959 MB），
  因此契约把 `maxCount` 收紧到 2（收益主要来自 1~2 张）。
- **原生局部重绘未接入（持续结论）**：diffusers 0.43 的 `AutoPipelineForInpainting` 映射
  不含 `flux2-klein`；原生 `Flux2KleinInpaintPipeline`（`image` + `mask_image` + 可选
  `image_reference`）必须按显式类加载，且其内部 1 MP 面积上限会**静默缩放画布**
  （如 1536×864 → 1360×768），出图尺寸与扩图接缝不可控，因此不接为默认局部重绘路径。
  扩图改走 `flux2-klein-4b` + Outpaint LoRA 的绿边画布条件生图（见下文「扩图」与 §5.20），
  该路线已在阶段十六真机验收（`ROADMAP.md` 第十六节）。

**高清放大（`tool: "upscale"`，阶段十五 Phase B1）**：

- 远端走**轻量超分**而非扩散推理：Real-ESRGAN `RRDBNet` x2（纯 torch 前向，权重 67 MB，
  不加载扩散 pipeline、不占扩散模型显存），产物固定 `UPSCALE.factor` = 2 倍。
- 请求体只需要 `reference`（源图，`path` 或 `image` 二选一）与源图宽高：`presetId` / `steps` /
  `cfg` / `seed` / `count` 不参与（`count` 固定 1、`waitSeconds` / `autoStart` 语义不变）。
  `reference` 不允许带 `mask` / `strength`（带了返回 400 `invalid_request`）。
- 上限：源图长边 ≤ `UPSCALE.maxInputEdge`（2048），超过时 Host 入队前 400；远端只接受
  PNG / JPEG 且长边 ≥ `LIMITS.reference.minEdge`。输出长边 = 源 × 2（≤ 4096）。
- 产物作为源图的派生子版本：`meta.json` 记 `sourceImage` / `rootImage` / `upscale: true` /
  `upscaleScale: 2` / `upscaleSource: { width, height }`，与「局部重绘 / 整图重绘」共用同一棵版本树。
- 远端差异：`tool=upscale` 时远端不读 `pipeline`、不加载扩散模型；任务结果项带
  `upscale: true` / `scale` / `sourceWidth` / `sourceHeight`（Host 只透传不消费），job 载荷与
  `/generate` 响应都带 `tool` 字段。
- 远端任务结果的额外字段见 §1.4 之后的「远端结果字段」；Host 只透传不消费。

**扩图（`tool: "outpaint"`，阶段十五 Phase B2）**：

- **现代扩图引擎（默认路径）**：扩图不在远端新增推理能力。客户端把原图放进更大的画布、新增区域铺
  `#00FF00` 纯绿底后导出画布（长边缩至 `LIMITS.referenceImages.maxEdge`），Host 按 `OUTPAINT_ENGINE`
  （`shared/contract.js`）组装请求：`presetId` 固定 `flux2-klein-4b`，`pipeline.lora` 注入
  `fal/flux-2-klein-4B-outpaint-lora`（`scale` 1.1），画布作为 1 张原生参考图（`referenceImages`）提交；
  用户未填补充描述时用固定指令 `Fill the green spaces according to the image`，填写则拼接追加。
  远端按 `flux2` 原生参考路径执行，`negative_prompt` 传空。
- **历史回退路径**：预设列表里没有现代扩图引擎时（旧宿主 / 测试替身），退回「扩张画布 + 白=新增区蒙版」
  的普通局部重绘提交。专用 9 通道 `sdxl-inpaint` 权重已在阶段十七下线，仅旧历史数据仍可能带
  `outpaint` 元数据，回填逻辑按非扩散产物处理。
- 回退路径的请求体与局部重绘相同，`reference` 用**本地画布来源**：`{ image: <扩张后画布 PNG base64>,
  mask: <白=新增区 PNG base64>, sourcePath: <原作品路径>, outpaintContent: {...}, strength: 1.0 }`。
  画布尺寸写进 `width` / `height`（256~1536、8 对齐）；新增区域占比由客户端保证 ≥ 2%，空蒙版/无画布
  在 Host 与客户端双重拦截。
- **本地画布来源（`reference.sourcePath`）**：`image` 来源新增可选溯源路径，校验规则与
  `reference.path` 完全一致（工作区相对、必须在 `outputs/` 内）；Host 用它写
  `meta.sourceImage` / `rootImage`，让扩图产物挂进原图版本树（`reference.path` 来源时即等于 `path`，
  老客户端不传时行为不变）。
- **原图内容框（`reference.outpaintContent`）**：`image` 来源可带的归一化矩形
  `{ x, y, width, height }`（各自 0~1、4 位小数、相对画布左上角），表示原图在扩张画布中的真实位置。
  校验：四个有限数、各自 0~1、`x + width ≤ 1`、`y + height ≤ 1`、面积 > 0（浮点容差 1e-3），非法
  `400 invalid_request`；`path` 来源携带该字段同样 400（内容框只属于本地画布来源）。Host 原样写入
  `meta.outpaintContent` 并在 `/history` 透传，客户端「对比原图」拉帘据此把原图放回对应位置。
- 产物 `meta.json` 除 `inpaint: true` / `strength` / `outpaint: true` 外再记 `outpaintContent`
  （无内容框的旧数据不写）；历史条目透传 `outpaint` 与 `outpaintContent`，版本面板显示「扩图」类型。
- **客户端画布口径**（`OUTPAINT`，契约唯一来源）：快捷比例为 `16:9` / `9:16` / `4:3` 与
  「四边扩 20%」（`expandRatio` = 1.2）；画布长边 ≤ `maxEdge`（1536）、总像素 ≤ `maxPixels`
  （1.6 MP）、各边 ≥ `minEdge`（256），宽高与内容框均按 8 对齐；内容框可按 anchor 拖动分配留白，
  默认居中。

- **响应**：**裸 `Job` 对象**（不是 `{ ok, job }` 包装）。`waitSeconds > 0` 时返回的是等待结束后的快照，
  任务可能仍在 `queued` / `running`。

`Job` 结构：

| 字段 | 说明 |
| :--- | :--- |
| `id` | 任务 id（`j_<hex>`） |
| `status` | `queued` / `waiting-session` / `running` / `done` / `failed` / `cancelled` |
| `stage` | 给人看的中文阶段文案（如「排队中」「生成中」「已取消」）。**只用于中文界面与日志，客户端不得解析它做本地化** |
| `stageCode` | 结构化阶段标识（稳定英文）：`queued` / `waiting-session` / `loading` / `running` / `done` / `failed` / `cancelled`。`loading` 专指会话就绪路径上远端仍在加载模型（`sessionState=warming`）；客户端按它选本地化文案 |
| `progress` | 仅在 `running` 时非 `null`：`{ done, total }`，`done` 是**已完成的张数**（0 起）。其余状态为 `null`；客户端用 `done + 1` 展示「正在生成第 k/总数 张」 |
| `cancelRequested` | 是否已收到取消请求（running 合作式停止中为 `true`）；终态/未取消为 `false` |
| `tool` | 本次任务的工具类型：`generate` / `upscale` / `outpaint` / `mesh3d`（缺省 `generate`）。客户端据此渲染版本树节点类型与助手镜像 |
| `presetId` | 实际使用的预设 id（`upscale` 为超分模型 id `realesrgan-x2plus`） |
| `variantId` / `precision` / `downloadGb` / `quantizationScheme` | 实际精度档（Q-03/Q-04）：云端旧客户端未传时为 `null`；本机 Klein 4B 总是记录解析后的 Q4/Q8 ID/精度。Python GGUF 的 `quantizationScheme='gguf'`，sd.cpp 本机 GGUF 通过挡位记录，`quantizationScheme` 保持 `null`。公开视图不暴露加载描述 |
| `params` | 归一化后的参数：`{ prompt, negativePrompt, width, height, steps, cfg, seed, count }`；图生图 / 局部重绘任务额外带 `reference: { sourcePath, strength }`（不包含参考图二进制，`mask` 只回布尔标记）；模型原生参考生图任务额外带 `referenceSources: string[]`（参考图工作区相对路径数组，不含二进制）；高清放大任务额外带 `reference: { sourcePath, upscale: true }` |
| `createdAt` / `startedAt` / `finishedAt` | ISO 时间；未发生为 `null` |
| `seconds` | 生成耗时（秒，1 位小数）或 `null` |
| `sessionState` | 任务执行时最近的会话状态 |
| `provider` | 入队时固定的执行来源：`kaggle` / `colab` / `salad` / `private-worker` / `local-gpu` / `cloud-api`；排队与等待会话时即可读取。工坊按已解析的本机/云端来源固定；执行与出处记录均不随设置修改 |
| `creationProvider` | 仅工坊任务可选：提交时的创作来源上下文；与实际执行来源 `provider` 分开记录 |
| `device` / `deviceCount` | 本次任务实际使用的 GPU 设备名与数量（如 `NVIDIA L4` / `1`）；未知为 `null` |
| `modelId` | 预设对应的仓库标识（远端可能回传实际值） |
| `output` | 完成时 `{ dir, metaFile, images[] }`，否则 `null` |
| `error` | 失败时 `{ code, message }`，否则 `null` |

`output.images[]` 每项：`{ file, path, url, width, height, seed, seconds, mediaType, duration, mesh? }`，其中
`path` 是工作区相对路径，`url` 是 `/api/file?path=...` 形式的预览地址；`mediaType` 为 `image` /
`video` / `mesh3d`，`duration` 只对视频有值（秒，固定时长模型为 `null`），`mesh` 只对 3D 有值
（网格统计，见「图生 3D」）。`Job.mediaType` 与 `output.images[].mediaType` 同源（M4.1 / M4.4a）。

- **响应示例**：

```json
{
  "id": "j_9f2c1a4b",
  "status": "queued",
  "stage": "排队中",
  "stageCode": "queued",
  "progress": null,
  "presetId": "sdxl-lightning",
  "params": {
    "prompt": "a cinematic portrait of an astronaut",
    "negativePrompt": "blurry, low quality",
    "width": 1024,
    "height": 1024,
    "steps": 4,
    "cfg": 0,
    "seed": 42,
    "count": 1
  },
  "createdAt": "2026-11-09T04:10:00.000Z",
  "startedAt": null,
  "finishedAt": null,
  "seconds": null,
  "sessionState": "ready",
  "modelId": "stabilityai/stable-diffusion-xl-base-1.0 + ByteDance/SDXL-Lightning",
  "output": null,
  "error": null
}
```

- **错误**：`400 invalid_prompt`（prompt 为空/超长）、`400 queue_full`（待执行队列已满）、
  `400 invalid_body`（请求体不是合法 JSON）、`400 invalid_path` / `400 invalid_request`（图生图参考图不合法）。

> **图生图产物**：`meta.json` 在原有字段外记录 `sourceImage`（参考图工作区相对路径；上传来源为 `null`）
> 与 `strength`（重绘强度），历史条目通过 `params.reference` 读取同一信息。0.14.0 起 `meta.json` 与
> `/history` 额外记录 `provider` / `device` / `deviceCount`（本次任务真正执行的算力来源与设备），
> 旧产物缺这些字段时读取端按 `null` 处理，不推断、不伪造出处。0.13.0 起再记录
> `rootImage`（版本树根作品图片路径，O(1) 归组整棵树）：落盘时读父作品所在目录的 `meta.json`，
> 有 `rootImage` 直接继承，旧 meta 没有则沿 `sourceImage` 链回溯（最多 8 层，成环/缺失即停），
> 读不到父 meta 时退回 `sourcePath` 本身；前端动态上传的参考图没有可归组的根，`sourceImage` /
> `rootImage` 均写 `null`。

#### `GET /api/job?id=<jobId>`

查询单个任务的状态与结果。

- **响应**：`Job` 对象（结构同上）。
- **错误**：`404 not_found`（任务不存在或已被裁剪）。

#### `POST /api/job/cancel`

取消任务。语义按任务当前状态区分：

- `queued` / `waiting-session`：**立即出队失效**，不占用队列位置；等待会话的任务会立刻中止会话等待，
  后续任务不必等到会话等待窗口超时才继续（解除队头阻塞）。取消最后一项、且该会话是任务自动拉起时，
  宿主同时放弃这轮启动，避免取消后残留没有任务的启动进度与空转实例；用户手动唤醒的会话保持运行。
- `running`：**合作式停止**——只置取消标记，当前正在画的这一张出完后不再提交批内剩余张数，
  不强杀线程、不改远端采样回调；取消前已完成的图片仍会落盘，任务最终收敛为 `cancelled`。
- `done` / `failed` / `cancelled`：终态，不做任何改变。

- **请求体**：`{ "id": "j_9f2c1a4b" }`
- **响应**：`{ "ok": true, "job": Job, "disposition": "dequeued" | "cooperative" | "already-finished" }`
  （`disposition` 取值与语义见 `shared/contract.js` 的 `JOB_CANCEL`）。
- **错误**：`404 not_found`（任务不存在）、`400 invalid_body`（请求体不是合法 JSON）。

#### 队列控制、多通道与恢复（2026-12-02）

`Job` 增量公开 `priority`（默认 0，越大越优先）、`retryOf`、`attempt` / `maxAttempts`（默认 1 / 2，最大 5）、`lane`、`groupId` / `groupLabel`、`dependsOn`、`inputBinding`、`upstreamError`。`queuePosition` 为当前待办索引，`retryAt` 为自动退避截止的毫秒时间戳。

`GET /api/jobs.queue` 和 `/api/state.queue` 保留 `running` / `pending`，新增 `paused`、`affinityBatching`、`recoverableCount`、`lanes`。四通道默认并发为 remote-gpu=1、local-gpu=1、local-workshop=2、cloud-api=3；两个 GPU 通道各持有独立会话，API 和本机工坊不占远端槽位。`running` 优先返回 GPU 活跃任务。`laneSessions` 在 state 中提供两套会话的脱敏视图。

- `POST /api/queue/control`：`{ action: 'pause' | 'resume' | 'cancel-pending' | 'retry-failed' | 'set-policy', affinityBatching?: boolean }`。暂停仅停止派发，运行中任务继续。恢复确认尚未完成时，普通 resume 返回 400。亲和性默认开启，只影响 GPU 同优先级选择，显式正优先级保持顺序。
- `POST /api/job/reorder`：`{ id, action: 'top' | 'move', beforeId? }`。只能操作 queued，top 提升优先级，move 移到 beforeId 之前；状态非法返回 400。
- `POST /api/job/retry`：`{ id, remainingOnly?: boolean }`，返回新 Job。只接受 failed / cancelled，沿用原请求及已解析参数，记录 retryOf。默认补跑剩余张数，固定种子偏移已保留张数；remainingOnly=false 重跑全部。内存中的上传参考图/蒙版可完整重放；重启后的终态任务已清理其上传 blob，需要重新提供已失效的上传输入。
- `POST /api/queue/recovery`：`{ action: 'resume' | 'discard' }`。工作区 `.aigc/queue-state.json` 用临时文件加 rename 保存，常规变更 200ms 合并，入队/终态/dispose 强制刷盘。参考图和蒙版 base64 写入 `.aigc/queue-blobs/`，JSON 只存受限文件名，终态/丢弃清理 blob。重启未完成项统一 queued 并暂停；resume 才派发，discard 取消恢复项。切换工作区重载对应快照。
- `POST /api/jobs/batch`：`{ groupLabel?, items }`，返回 `{ ok, groupId, jobs }`。所有参数通过后整批入队，非法项/循环依赖返回 400，不留下部分任务。`dependsOnIndex` 引用同批索引，`inputBinding: { referenceFromIndex, imageIndex? }` 转为实际任务 ID；也支持已有任务的 dependsOn / referenceFromJob。输入绑定必须属于前置依赖，不能混用静态参考图。扩图需要前端合成画布，不支持动态绑定。
- `POST /api/job/group-action`：`{ groupId, action: 'cancel' | 'retry-failed' }`。整组取消活动任务（运行中仍合作停止）或重试失败项，返回 jobs 与 rejected。队列批量重试也返回逐项 rejected，容量不足有明确反馈。

依赖全部 done 才派发，下游开始前用上游 `output.images[imageIndex ?? 0].path` 绑定参考图。上游失败/取消递归取消 queued 下游，写 `upstream_failed` / `upstream_cancelled` 并唤醒 waitFor。网络瞬断或 API 429/502/503/504 默认最多尝试两次，退避 2s（后续为 5s）；取消、主动停止、参数错误、OOM、鉴权、余额和能力错误不自动重试。已有产物保留，自动重试继续剩余序号。Agent / MCP 批量工具自动分配任务组；generate 工具可透传依赖与输入绑定。

#### `GET /api/jobs?limit=<n>`

查询最近任务列表与队列概况。

- `limit`：1~100，默认 20。
- **响应**：`{ "jobs": Job[], "queue": { "running": "j_... | null", "pending": 0 } }`

#### `GET /api/history?limit=<n>&offset=<n>`

获取工作区 `outputs/` 下的历史生成记录，按时间倒序。

- `limit`：1~100，默认 30。
- `offset`：跳过最近 `offset` 条有效记录（有 meta 且至少 1 张现存图片），非负整数，默认 0。
- **响应**：`{ "items": HistoryItem[], "limit": number, "offset": number, "hasMore": boolean }`。
  `items` 保持数组类型（旧客户端只读该字段即可向后兼容）；`hasMore=true` 表示还有更早的记录，
  客户端可在底部继续「加载更多」（前端翻页每次取契约上限 `LIMITS.history.pageSize` = 100 条；首屏启动与切换工作区先渐进取 24 条快速首绘，再于空闲时静默补齐首分页剩余条目）。

`HistoryItem`：`{ jobId, dir, createdAt, finishedAt, presetId, variantId, precision, downloadGb, quantizationScheme, provider, device, deviceCount, params, prompt, images[], source, sourceImage, rootImage, rootPrompt, rootPresetId, inpaint, strength, upscale, upscaleScale, outpaint, outpaintContent, referenceSources }`；
`variantId` / `precision` / `downloadGb` / `quantizationScheme` 由 `meta.json` 透传，旧产物为 `null`；
`params` 是完整的生成参数（用于「带回参数」），`images[]` 每项：
`{ file, path, absolute, url, width, height, seed, seconds }`（已按文件是否存在过滤，删除过的图不会出现）。
`source` 是作品来源（阶段十五 Phase A）：`"ai"` 为 AI 生成，`"import"` 为用户本地导入（见 §2.3 `/import`，导入图不参与 AI 生成计数）。
`sourceImage` / `rootImage` / `inpaint` / `strength` 是 0.13.0 起的版本链字段（语义见 §5.18）：`sourceImage`
是本次生成所用参考图的工作区相对路径（纯文生图或前端动态上传参考图时为 `null`）；`rootImage` 是整棵
派生树的根作品路径（无参考图的根作品为 `null`，每张候选图各自为根；旧 `meta.json` 缺该字段时由 Host 按
`sourceImage` 链回溯，回溯不到时退回 `sourceImage`）；`inpaint` 为局部重绘标记；`strength` 为重绘强度。
`upscale` / `upscaleScale` / `outpaint` 是阶段十五 Phase B 的后处理标记（字段恒存在）：高清放大产物
`upscale=true`、`upscaleScale` 为放大倍数（旧产物 `null`）；扩图产物 `outpaint=true`（同时 `inpaint=true`）。
`outpaintContent` 是扩图产物原图在画布中的归一化内容框 `{ x, y, width, height }`（0~1、4 位小数，
缺省 `null`），供舞台「对比原图」拉帘把原图放回真实位置；旧产物与其它类型均恒为 `null`。
`referenceSources` 是模型原生参考生图（Phase C1）的参考图来源数组：字段恒存在，值为
`outputs/` 内工作区相对路径数组；旧产物、纯文生图与其它类型均为 `null`。这类产物
不参与参考图版本树（`rootImage` 为 `null`），仅用 `referenceSources` 溯源。
`rootPrompt` / `rootPresetId` 是 M4.2c 的场景先验字段（字段恒存在、只读）：沿 `rootImage`
读根作品 `meta.json` 拿回的原生提示词（截断到 600 字符）与预设 id。工坊产物会把
`params.prompt` 覆写成作品名或工具 id，当前 `prompt` 已不可信，感知层据此还原「这张图最初
是被什么提示词生出来的」。根作品自身（`rootImage` 为 `null`）、本地导入图（`source="import"`）
与无 `params.prompt` 的旧产物均为 `null`；这两个字段不参与参数重现。

M4.2a/b 起 `HistoryItem` 追加复合资产包字段（字段恒存在，旧产物与普通产物按空值读取）：
`channels[]` 是主图之外的加工产物通道清单（PBR 的 `albedo / normal / roughness / metallic`、
空间滤镜的 `depth / depthfx`、重打光的 `relit`、SVG 矢量副本、序列帧 `atlas.json` 等），每项
`{ file, role, label, format, width, height, bytes, absolute, url }`（`format` 为 `png / svg / json`；
SVG / JSON 通道没有像素尺寸，`width` / `height` 为 `null`；文件不存在或角色非法的通道被丢弃，
因此该数组只列真实可访问的通道；字段恒存在，普通产物为 `[]`）。
`workshop`（boolean）标记该条目来自资产工坊，`workshopTool`（八类工具 id 或 `null`）与
`workshopParams`（工具参数快照或 `null`）记录加工方式；由 GPU 后处理算子
（`remove-bg / pbr / depth / relight`）产生的作品同样带这些字段。`remove-bg` / `pbr` 取第一个
通道结果作为主图；`depth` 保留源画面为主图，深度与法线只进 `channels[]`；`relight` 以
`relit` 为主图。

#### `GET /api/history/tree?root=<encodedPath>&limit=<n>`

按根作品返回整棵派生树（0.13.0 新增）。历史列表是分页的，版本链的根节点可能落在更早的页里；
作品条的版本派生面板按需调用该接口补齐整棵树，避免跨页断链。

- `root`：必填，`outputs/` 内作品的工作区相对路径（与 `/api/file?path=` 同一口径）；
  必须无路径穿越且落在输出目录内，否则 `400 invalid_request`。
- `limit`：1~100，默认 `LIMITS.history.pageSize`。
- **响应**：`{ "root": string, "items": HistoryItem[], "hasMore": boolean }`。`items` 包含根作品本身
  （`images` 里有 `root` 的那条记录）与全部 `rootImage === root` 的衍生作品，按时间倒序；
  `hasMore=true` 表示该树记录数超过 `limit`。
- **错误**：`400 invalid_request`（缺少 `root`、路径非法或越界）。
- 旧宿主没有该路由时返回 404，客户端降级为「仅使用已加载分页」并在版本面板提示不可用，不阻断浏览。

#### `GET /api/file?path=<encodedPath>`

读取产物图片二进制流，供前端直接预览。

- `path` 必须是工作区相对路径且落在 `outputs/` 内（越界路径返回 404，不做目录穿越猜测）。
- 支持 `HEAD`；成功响应带 `content-type`、`content-length`、`cache-control: public, max-age=31536000, immutable`。
- **错误**：`404 not_found`（路径非法、文件不存在或读取失败）。

### 2.3 收藏、文案与本地动作

#### `POST /api/import`

把用户选择的本地图片（PNG / JPEG）落盘为「导入作品」（阶段十五 Phase A）。

- **请求体**：`{ "data": "data:image/png;base64,…", "name": "photo.png", "purpose"?: "frame_ref" }`
  - `data`：dataURL 或裸 base64；解码后不超过 `IMPORT.maxBytes`（8 MiB）。
  - `name`：仅用于展示，清理控制字符后截断到 `IMPORT.maxNameChars`（120 字符），不参与落盘路径。
  - `purpose`：可选。`frame_ref` 表示「隐藏参考帧」——用于「从尾帧续写」自动抽取的尾帧这类**推理素材**：
    文件照常落盘、可被 `/api/file`、参考图槽与 I2V `references` 读取，但 `meta.json` 追加 `hidden: true` 与
    `purpose: "frame_ref"`，历史扫描（`/history`、`/history/tree`、Agent 的 `imagen_history`、SQLite 旧工作区迁移）
    整条跳过它，作品栏 / 胶片条 / 画廊不会凭空多出一张图。其它取值按普通导入处理；用户主动「截取首帧 / 尾帧」不带该字段，
    仍按普通导入作品入库。
- **校验**：PNG / JPEG 魔数、解析宽高、宽高均不小于 `IMPORT.minEdge`（128 像素）；按原长边落盘，不缩放（上限 `IMPORT.maxEdge` 只用于提示）。
- **落盘**：`outputs/<YYYYMMDD-HHmmss>-import-<6 位随机>/`，文件名为 `01.png` / `01.jpg`，`meta.json` 与生成产物同构并追加 `source: "import"`、`imported: true`；若 PNG 内含本插件写入的 tEXt 生成元数据（keyword `our-imagen`），解析后写入 `generation` 并用它覆盖 `params`（胶片条点该图可回填原生成参数）。
- **响应**：`{ "ok": true, "entry": { "image": { "file", "path", "url", "width", "height", "absolute" }, "item": <与 /history 条目同形，含 hidden>, "generation": object|null } }`
  （`generation` 只在 PNG 内嵌本插件生成元数据时非空；客户端据此提示「已识别生成参数」。隐藏参考帧的回执 `item.hidden === true`，
  客户端据此知道它不会出现在历史里，也就不必重拉作品栏）
- **错误**：`400 invalid_body`（字段缺失 / 非法 JSON）、`400 invalid_request`（超体积、不是 PNG/JPEG、尺寸过小）。
- 导入作品与生成作品一样出现在 `/history` 与 `/history/tree`（`item.source === "import"`，独立根 `v1`），画廊与胶片条显示「导入」角标，不计入 AI 生成数量。`purpose: "frame_ref"` 的隐藏参考帧例外，见上。

#### `POST /api/mesh3d/preview`

将舞台首次渲染的静态缩略图写回已有 3D 作品目录，供胶片条、版本树与作品库展示。

- **请求体**：`{ "path": "outputs/…/01.glb", "data": "<PNG base64 或 data:image/png;base64,…>" }`。
- `path` 必须指向当前工作区已登记、通过 GLB 校验且 `meta.mediaType = "mesh3d"` 的作品；不接受普通图片或工作区外路径。
- `data` 必须是 320×320、8-bit RGB / RGBA、非交错 PNG，原始字节不超过 1 MiB；校验分块 CRC、结束标记、解压像素长度与行滤波器，再原子写入同目录 `preview.png`。
- **响应**：`{ "ok": true }`；`GET /api/history` 的 `images[].previewUrl` 在文件存在时返回静态地址，否则为 `null`。预览写回失败不影响 GLB 查看与导出，再次打开时可重试。
- **错误**：请求体不可解析 / 超限为 `400 invalid_body`，路径 / 作品 / PNG 校验失败为 `400 invalid_request`。

#### `POST /api/mesh3d/optimize`

3D 游戏级交付后处理（Phase 1.3）：在纯 CPU 上对一个已保存的 3D 作品做清理、目标面数减面与 Y-up 底面归零，产出一个**新的派生作品**。

- **请求体**：`{ "path": "outputs/…/01.glb", "preset": "mobile", "targetFaces"?: number, "normalizeScale"?: boolean, "normalizePivot"?: boolean, "upAxis"?: "y"|"z", "keepSmallComponents"?: boolean, "saveTo"?: string }`
  - `preset` 取 `MESH3D.optimize.presets`（`mobile` 5,000 面 / `standard` 15,000 面 / `high` 30,000 面），缺省 `standard`；
  - `targetFaces` 覆盖档位面数，边界见 `MESH3D.optimize.targetFaces`（100–500,000）；
  - `normalizeScale` 把最大边长归一化到 1.0 米（默认关闭）；`normalizePivot` 缺省开启，显式 `false` 才跳过底面归零；
  - `keepSmallComponents` 保留小于主体 1% 的孤立碎片（默认剔除）；
  - `saveTo` 同时把 `.glb` 交付到工作区相对路径，语义与其他产物的 `saveTo` 一致。
- **前置条件**：`path` 必须是当前工作区 `outputs/` 内**已登记**的 3D 作品（目录有 `meta.json` 且 `meta.mediaType = "mesh3d"`、文件在 `meta.images[]` 里）。散落的 `.glb` 与普通图片一律拒绝，因为它们没有可继承的版本链。
- **执行**：子进程 `worker/mesh_postprocess.py --json`（纯 CPU，零额外显存）：合并重复顶点 → 移除重复/退化面与未引用顶点 → 剔除微小孤立碎片 → 减面（优先 `pymeshlab` 保拓扑/法线/边界，缺失时回落 `trimesh.simplify_quadric_decimation`）→ Y-up 底面中心对齐 `(0,0,0)` → 导出同格式文件。超时 `MESH3D.optimize.timeoutMs`（120 s）。
- **解释器选择**：按 `AIGC_PYTHON_BIN` → 仓库 `.venv` → 系统 `PATH` 的顺序探测 `import numpy, trimesh`，选中第一个可用的；全部不可用时返回 `mesh3d_optimize_failed` 并给出安装指引，不会退化成一条 Python traceback。
- **落盘**：复用 `saveJobOutput` 写一个新的标准产物目录（`tool: "mesh3d"`、`mediaType: "mesh3d"`），`sourceImage` / `rootImage` 指向源作品，因此版本树与「以源图重新生成」等既有交互无需改动即可用；`meta.mesh3d` 继承源作品的模型 id 与是否带贴图，另写 `meta.mesh3dOptimize`（原文见下）。`/api/history` 条目的 `mesh3dOptimize` 字段透出同一份报告（未做后处理的作品为 `null`）。
- **响应**：`{ "ok": true, "entry": { "image": {…}, "item": <与 /history 条目同形> }, "report": { "preset", "targetFaces", "originalFaces", "finalFaces", "originalVertices", "finalVertices", "removedComponents", "decimated", "normalizedPivot", "normalizedScale", "upAxis", "backend", "boundsMin", "boundsMax" } }`
- **错误**：`400 invalid_body`（坏 JSON / 非对象）、`400 invalid_request`（preset / targetFaces / 扩展名非法、源作品未登记或不是 3D 作品）、`400 invalid_path`（源文件不存在或越界）、`500 mesh3d_invalid`（后处理产物不是合法 GLB）、`500 mesh3d_optimize_failed`（Python 依赖缺失、网格加载失败、减面报错、写出失败或超时）。
- **不再写入源目录**：早期实现把派生文件写在源模型同目录（`<stem>-<preset>.glb`），会产生「文件存在但不在 `meta.images[]`」的影子产物；现在派生模型一律独立归档，作品库与版本树因此保持一致。

#### `POST /api/local-upscale`

本机端侧 Real-ESRGAN 2× 放大完成后的结果落盘（M3.5 Phase D S3）。推理、固定瓦片与重叠融合都在渲染进程完成，同时在前端接入顶栏任务队列（支持排队、进度/ETA、取消与完成回看），Host 侧负责校验与标准落盘。

- **请求形态（兼容两种）**：
  - **推荐二进制直传**：`Content-Type: image/png`（或 `application/octet-stream`），请求体为原始 PNG 字节流，元数据通过 query（`sourcePath` / `width` / `height` / `prompt` / `model` / `ep` / `elapsedMs`）传递，避免 base64 33% 膨胀与主线程 JSON 序列化卡顿；
  - **兼容 JSON 形态**：`{ "data": "data:image/png;base64,…", "sourcePath": "outputs/…/01.png", "width": 2656, "height": 2656, "model": "realesrgan-x2plus-fp16", "ep": "webgpu", "elapsedMs": 3210 }`；
  - 图片载荷不超过 `LOCAL_UPSCALE.maxSaveBytes`（64 MiB）；
  - `sourcePath`：当前工作区 `outputs/` 内的来源作品，必须真实存在；
  - `width` / `height` 可选，用于与图片头交叉校验；`model` / `ep` / `elapsedMs` 只写入溯源信息。
- **校验**：图片魔数与宽高解析、输出长边不超过 `UPSCALE.maxOutputEdge`（4096）、来源路径防越界。
- **落盘**：复用 `saveJobOutput` 写标准产物目录，`tool: "upscale"`、`meta.upscale = true`、`meta.upscaleScale = 2`、`meta.upscaleSource`、`sourceImage` / `rootImage` 全部与远端超分一致；设备记为「端侧 ONNX · WebGPU/WASM」。
- **响应**：`{ "ok": true, "entry": { "image": { "path", "url", "width", "height", … }, "item": <与 /history 条目同形> } }`
- **错误**：`400 invalid_body`、`400 invalid_request`（非图片 / 超限 / 宽高不一致）、`400 invalid_path`（来源不存在或越界）、`500 internal_error`。

#### `GET /api/library`

读取本地收藏与删除记录。

- **响应**：`{ "favorites": string[], "deleted": [{ "path": string, "at": string }], "notes"?: string[] }`
- `notes` 只在库文件损坏或读取失败时出现（如 `library.json 已损坏，暂按空库显示…`），前端据此提示而不是静默清空。

#### `POST /api/library/favorite`

- **请求体**：`{ "path": "outputs/…/1.png", "favorite": true }`
- **响应**：`{ "ok": true, "favorites": [...] }`
- **错误**：`400 invalid_body`（缺少 `path`）、`400 invalid_path`（路径为空或非法）。

#### `POST /api/library/delete`

- **请求体**：`{ "paths": ["outputs/…/1.png", ...] }`
- 单次最多 200 条（`400 too_many`）；只允许删除 `outputs/` 内的文件。
- **响应**：`{ "ok": boolean, "removed": string[], "failed": [{ "path": string, "code": string }], "favorites": string[] }`
  （`ok` 表示全部成功；越界/不存在的路径进 `failed`，不会中断其余删除）

#### 资产工坊（M4.2a / M4.2b）

工坊把「纯本机确定性算子」与「GPU 后处理算子」的产物统一落成**复合资产作品**：主图仍是
`images[0]`（画廊与胶片条只占一张卡），附属产物登记在 `meta.json.channels[]`（PBR 四通道、
SVG 矢量副本、`atlas.json` 等），并通过 `sourceImage` / `rootImage` 继承来源作品的版本树。
所有边界与白名单都在 `shared/contract.js` 的 `WORKSHOP`（通道角色 / 格式、保存与导出体积、
八类工具与各算子参数区间），Host 与客户端引用同一份。

#### `POST /api/workshop/save`

把本机确定性算子的产物保存成一条新的复合资产作品。

- **请求体**：

```json
{
  "tool": "pixel-snap",
  "name": "像素对齐结果",
  "base": { "path": "outputs/20261123-101500-j_ab12cd34/01.png" },
  "primary": { "data": "data:image/png;base64,…" },
  "channels": [
    { "role": "atlas", "label": "帧图集", "format": "json", "data": "{\"frames\":{…}}" },
    { "role": "svg", "label": "矢量稿", "format": "svg", "data": "<?xml …<svg …>" }
  ],
  "meta": { "cell": 4, "colors": 16 }
}
```

  - `tool`：`WORKSHOP.tools` 之一（`pixel-snap / sprite-slice / tile / vectorize / cutout / pbr / depth-fx / relight`）。
  - `primary`：主图，必须 PNG；`data` 接受 dataURL 或裸 base64，解码后 ≤ `WORKSHOP.save.maxPrimaryBytes`（12 MiB）。
  - `channels[]`：可选，≤ `WORKSHOP.channels.maxCount`（8）个；`role` / `format` 必须在契约白名单内；
    PNG 通道按魔数与图片头校验，`svg` 必须以 `<?xml` / `<svg` 开头，`json` 必须可解析；
    单通道 ≤ `WORKSHOP.channels.maxBytes`（8 MiB），主图 + 通道合计 ≤ `WORKSHOP.save.maxTotalBytes`（40 MiB）。
  - `base.path`：可选，来源作品图片的工作区相对路径；合法时写入 `sourceImage` 并继承 `rootImage`
    （父作品 meta 缺 `rootImage` 时沿 `sourceImage` 链回溯，与出图产物同一套规则），非法路径按独立根处理。
  - `name`：仅用于展示，清理控制字符后截断到 `WORKSHOP.save.maxNameChars`（120 字符），不参与落盘路径。
- **落盘**：`outputs/<YYYYMMDD-HHmmss>-workshop-<6 位随机>/`，主图 `01.png`，通道文件 `<role>.<ext>`
  （重复 role 依次追加 `-2`、`-3`），`meta.json` 与生成产物同构并追加 `workshop: true`、`workshopTool`、
  `workshopParams`、`channels[]`；先写文件、最后写 `meta.json`（commit 标记），中途失败时目录不会被历史扫描展示。
- **响应**：`{ "ok": true, "entry": { "image": { "file", "path", "url", "width", "height", "absolute" }, "item": <与 /history 条目同形> } }`
- **错误**：`400 invalid_body`（坏 JSON / 非对象 / 缺少 `primary.data`）、`400 invalid_request`
  （工具或通道角色非法、不是 PNG、超体积、非法 SVG / JSON）、`500 internal_error`（落盘或回读失败）。

#### `GET /api/workshop/export?path=<encodedPath>`

把一条作品目录整包导出为 ZIP（纯 JS `createZip`，不新增依赖）。

- `path`：`outputs/` 内的作品目录或作品内文件路径；越界或非 `outputs/` 前缀返回 `400 invalid_path`。
- 打包该目录下全部常规文件（`meta.json`、主图、`channels[]` 文件等），文件数 ≤ `WORKSHOP.export.maxFiles`（24）、
  合计 ≤ `WORKSHOP.export.maxBytes`（128 MiB）。
- **响应**：`200 application/zip`，`content-disposition: attachment; filename="<目录名>.zip"`，body 为 ZIP 字节流。
- **错误**：`400 invalid_path`（路径非法 / 越界）、`404 not_found`（目录不存在或没有可导出文件）、
  `400 too_many`（文件数超上限）、`400 invalid_request`（合计体积超上限）、`500 internal_error`（打包失败）。

#### `POST /api/workshop/vectorize`

把 `outputs/` 内的 PNG 矢量化为 SVG（Host 侧 Node WASM，0 Python / 0 GPU，不占用云端会话）。

- **请求体**：

```json
{ "path": "outputs/20261123-101500-j_ab12cd34/01.png",
  "options": { "colormode": "color", "hierarchy": "stacked", "mode": "spline",
               "colorPrecision": 6, "filterSpeckle": 4 } }
```

  - 源图必须是 `outputs/` 内的 PNG，长边 ≤ `WORKSHOP.vector.maxInputEdge`（2048）。
  - `options` 逐项按 `WORKSHOP.vector` 边界校验，非法值直接 400（不静默改写，避免预览与所选参数不一致）；
    缺省取契约默认值。
- **响应**：`{ "ok": true, "svg": "<?xml …", "width": number, "height": number, "bytes": number }`。
  本接口只返回 SVG 文本、不写盘；需要进作品库时把 SVG 作为 `channels[]` 的 `role: "svg"` 交给 `/api/workshop/save`。
- **错误**：`400 invalid_body`、`400 invalid_request`（非 PNG / 超长边 / 参数非法）、
  `503 vectorizer_unavailable`（本机矢量组件缺失或加载失败）。

#### `POST /api/workshop/op`

把 GPU 后处理算子提交到现有串行任务队列（与出图任务共用队列、会话与错误通道）。

- **请求体**：`{ "op": "remove-bg" | "pbr" | "depth" | "relight", "path": "outputs/…/01.png", "provider": "cloud-api", "workshopCloudProvider": "colab", "model": "rmbg-2.0", "execution": "cloud", "options": { "steps": 4 } }`
  - `provider` 可选，取契约 `PROVIDER_IDS`，非法值 `400 invalid_request`；表示提交时的创作来源上下文。云端工坊任务等待该来源保存完成后提交；本机 CUDA 工坊任务不等待创作来源保存。入队时固定实际执行来源 `job.provider`：本机 CUDA 为 `local-gpu`，云端按工坊路由解析。
  - `workshopCloudProvider` 可选，只表示显式工坊云端通道偏好，取 `kaggle` / `colab` / `salad` / `private-worker`；非法值 `400 invalid_request`。省略时按自动路由顺序复用活跃云 GPU 会话、创作云 GPU 来源、已配置云 GPU，最后回退 Kaggle；显式偏好优先。本机 CUDA 执行忽略该字段，自动结果不持久化。
  - `op`：`remove-bg`（抹除背景）、`pbr`（PBR 材质拆解）、`depth`（云端深度 / 法线）与 `relight`（IC-Light 重打光）。
  - `model`：对应 `WORKSHOP.<op>.models` 内的 id；缺省取各自默认模型。`depth` 只接受
    `runtime: "gpu-worker"` 的模型，端侧 `DA3-Small` 不走该路由。
  - 源图长边与体积按对应 `WORKSHOP.cutout / pbr / depth / relight` 边界校验；
    `pbr.options.steps` 与 `relight.options.steps` 按各自 `steps` 钳制，`relight.options.cfg`
    夹取到 `1..7`，`prompt` 最多 400 字符。
- **响应**：`{ "ok": true, "jobId": "j_…" }`；任务完成后的产物是一条带 `channels[]` 的复合资产作品
  （`remove-bg`：主图即透明前景，`channels[]` 含 `cutout` 通道；`pbr`：主图为 `albedo`，另含
  `normal / roughness / metallic` 三通道；`depth`：主图保留源画面，另含 `depth / normal`；
  `relight`：主图为 `relit`，另含可复用的 `depth / normal`），通过 `/state` 与 `/history`
  观察进度与结果。
- **错误**：`400 invalid_body`、`400 invalid_request`（op / model / 源图非法或越界）、
  队列错误码原样透传（如 `queue_full`、`session_absent`）。

#### `POST /api/workshop/perceive`

可选的端侧 L2 视觉感知。L1（纯前端规则 + 像素特征）仍同步产出首屏结果；本接口只用于
异步补足无 prompt 图片的语义，不替代任何工坊工具，也不改变保存 / 导出契约。

- **输入边界**：客户端先在渲染进程把当前作品缩成 **256×256 RGB**（短边缩放 + 中心裁切，
  透明区域合成白底），再提交裸 base64：

```json
{
  "pixels": {
    "width": 256,
    "height": 256,
    "data": "<196608 字节 RGB 的 base64，无 dataURL 前缀>"
  }
}
```

  - `data` 解码后必须恰好为 `256 × 256 × 3 = 196608` 字节；接受 dataURL、错误尺寸或非法
    base64 均返回 `400 invalid_request`。
  - 请求体上限 `WORKSHOP.vision.maxBodyBytes`（384 KiB）。Host **不接收作品路径、提示词或
    其它作品元数据**，也不读取用户磁盘上的原图。
- **模型与缓存**：视觉编码器为 `Xenova/mobileclip_s0` 的固定 revision / FP16 ONNX
  （约 22.9 MB，SHA-256 固定在 `WORKSHOP.vision`）。首次请求按固定 URL 下载到
  `<workspace>/.aigc-studio/models/mobileclip-s0/vision_model_fp16.onnx`，校验字节数与
  SHA-256 后原子落盘；同一进程复用 Session，推理串行执行。安装包不携带权重。
  - `AIGC_STUDIO_WORKSHOP_VISION=0` 可完全关闭 L2，不触发下载。
  - `AIGC_STUDIO_WORKSHOP_VISION_MODEL=<绝对路径>` 可供离线 / 内网镜像覆盖本地权重路径。
  - 权重受 **Apple ML-MobileCLIP License** 约束，当前不声明可商用（`license.commercial:
    "unverified"`）。
- **响应**：`{ "ok": true, "perception": WorkshopPerceptionResult }`。`perception` 与 L1 使用同一份
  输出口径：
  - `source: "l2-onnx-vision"`、`model`、`latencyMs`；
  - `scene`（六类场景之一）、`sceneProbs`（归一化概率）、`confidence: { scene, top, margin }`；
  - `noul`（`needsCutout / isGridSprite / isPixelGrid / isTileable / isVectorFriendly / wantsPbr`，均为 0~1）；
  - `professionalScore`、`recommendedTools`、`showStudioReturnHint`、`reasonKey` / `reasonParams`；
  - `features: null` 与空 `derived`：Host 不知道当前作品的版本树 / 通道状态，这部分仍由客户端的 L1 结果提供。
- **渐进融合（客户端）**：
  - L1 同步计算但不抢跑冷启动落焦：像素 + L2 落定后只切一次工具；已有 `l1-heuristic`
    标签时先按标签秒开，再由 L2 决定是否静默升级，已有 `l1+l2` 标签则不再推理；冷启动
    等待 L2 超过 2.5 秒会 abort 并静默回退 L1，不让首次下载 / 慢 Worker 无限挂起落焦。
  - L2 场景只有在 `confidence.top >= 0.5` 且 `top - second >= 0.12`，并通过 L1 像素证据门槛时，
    才允许覆盖 `illustration_or_photo` 等语义场景；已有透明通道、像素格、序列帧格线或接缝等
    确定性证据时以 L1 为准。
  - 用户在响应到达前手动点过工具、或已切换作品，迟到结果整体丢弃（连推荐点也不更新）；
    换图会同时 abort 上一请求，并用像素对象身份兜底防止旧响应串图。
  - 相同作品只自动落焦一次（`l2:<作品键>`），之后重新渲染 / 展开说明不会反复改当前工具。
- **失败语义**：模型下载 / 校验 / ORT / 推理失败统一返回 `503 vision_unavailable`，失败后进入
  60 秒冷却；客户端静默保留 L1，不写参数区状态、不弹 Toast、不禁用工坊。
- **错误**：`400 invalid_body`（坏 JSON / 非对象）、`400 invalid_request`（像素尺寸 / 长度 / 编码非法）、
  `503 vision_unavailable`（关闭、下载 / 校验 / ORT / 推理失败）。

#### `POST /api/workshop/tags`

工坊感知打标持久化（Phase 2.5）。把已经收敛的轻量决策摘要写入作品目录的
`meta.json`（单图写 `meta.workshopPerception`，多图批次按文件名写 `meta.workshopPerceptions[file]`），
切换作品时可先按标签落焦，不必等待像素解码与 L2 推理。

- **输入**：`{ path, tag }`；`path` 必须是 `outputs/` 内已存在的作品文件，Host 只定位其所在目录的
  `meta.json`。`tag` 只接受 `shared/workshop-scenes.js` 白名单字段：`version`（必须等于
  `WORKSHOP.perception.tagVersion`）、`source`（`l1-heuristic` / `l1+l2`）、`model`、`scene`、
  `professionalScore`、`recommendedTools`（1~3 项合法工具）、`showStudioReturnHint`、
  `noul`（六键 0~1）与 `updatedAt`（ISO 时间戳）。未知字段丢弃，非法 / 过期版本返回 400。
- **幂等**：已有同版本 `l1+l2` 标签时，迟到的 `l1-heuristic` 返回 `200 { ok:true, skipped:true }`，
  不降级覆盖；其余情况仅替换对应标签字段并通过原子写回保留 `createdAt` / `params` /
  `images` / `channels` 等既有字段。
- **读取**：`/api/history` 的每个 `images[]` 条目恒带 `workshopPerception`（单图同时同步在顶层
  `item.workshopPerception`，多图批次顶层为 `null` 以免同批串用）；版本不匹配、字段非法或
  旧产物没有标签时统一为 `null`，客户端按冷启动重算。工坊新建产物不继承父图标签。
- **错误**：`400 invalid_body` / `400 invalid_request` / `400 invalid_path` / `404 not_found` /
  `500 internal_error`（只影响可选打标，客户端静默忽略）。

#### `POST /api/enhance`

提示词润色与英译。按 `mode` 区分两种用途（`ENHANCE_MODES`）：

- `mode="refine"`（默认）：按光影 / 材质 / 构图 / 氛围四个维度返回可直接追加进提示词的英文短语。
- `mode="translate"`：把提示词转成英文提示词（只复用宿主已配置的模型，不接第三方重模型）。

**refine 模式**

- **请求体**：`{ "prompt": "雨夜街景", "presetId": "sdxl-lightning", "locale": "zh", "mode": "refine" }`
  （`presetId` / `locale` / `mode` 可选，locale 仅 `zh` / `en`）
- **响应**：

```json
{
  "ok": true,
  "source": "model",
  "groups": [
    {
      "dimension": "lighting",
      "options": [{ "id": "model-lighting-0", "text": "soft diffused light", "label": "柔和漫射光" }]
    },
    { "dimension": "material", "options": [] }
  ]
}
```

- 每条建议固定拆成两段：`text` 是要追加进 prompt 的英文短语（九个预设都按英文提示词训练，发给模型的只能是英文），
  `label` 是给用户看的 UI 语言短标签（`locale=en` 时与 `text` 相同）。
- `source`：`model`（宿主模型）/ `local`（同结构本地兜底）；空提示词返回空 `groups`、`source: "local"`。
- `presetId` 决定润色的书写口径：system prompt 由模型资产生成（当前模型的提示词配方与质量词前缀、速度档位、
  负向词能力，见 `shared/models-guide.js`），并要求「原文已覆盖的维度不再重复给同类建议」；`presetId` 缺失或未知时
  按通用口径处理，不把默认预设冒充成用户指定的模型。

**translate 模式**

- **请求体**：`{ "prompt": "雨夜街景", "presetId": "sdxl-lightning", "mode": "translate" }`
- **响应**：`{ "ok": true, "mode": "translate", "source": "model" | "local", "prompt": "..." }`
- `source`：`model` 表示模型返回了英文提示词；`local` 表示模型不可用（`note: "llm_unavailable"`）
  或输入为空（`note: "empty"`），此时 `prompt` 是原文、**没有翻译**。界面必须按「未翻译」明确提示，
  不得把原文当作译后结果展示。

#### `POST /api/intent`

对话模式意图解析（意图 JSON v2）：把一句话整理成可直接执行的生成参数，必要时返回通用澄清项或模型建议。

- **请求体**：

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `text` | string | 必填。本轮用户输入，trim 后 1~`LIMITS.intentText.maxChars`（2000）字符 |
| `previousPrompt` | string | 可选。上一轮英文提示词；`history` 为空时作为上一轮上下文（旧客户端兼容） |
| `locale` | string | 可选，`zh`（默认）/ `en`。只决定 `summary` / `clarify` / `modelHint.reason` 的语言，不影响 `prompt` / `negative` |
| `presetId` | string | 可选。当前预设 id，决定提示词书写口径与负向词能力；未知 id 回退默认预设 |
| `cfg` | number | 可选。客户端当前表单的 CFG，决定本次 `negative` 是否生效；非法 / 缺失时回落预设推荐值 |
| `history` | array | 可选。多轮上下文，元素 `{ role: "user" \| "assistant", content: string }`；Host 按 `LIMITS.intentHistory` 裁剪：角色白名单、单条非空且截断到 2000 字符、只保留最近 12 条，非法项丢弃不报错。`history` 非空时优先于 `previousPrompt` |

请求示例：

```json
{
  "text": "画一张横版的雨夜街景，不要文字",
  "locale": "zh",
  "presetId": "sdxl-lightning",
  "cfg": 0,
  "history": [
    { "role": "user", "content": "上一轮：雨夜街景" },
    { "role": "assistant", "content": "rainy night city street, wet pavement reflecting neon signs" }
  ]
}
```

- **错误**：`400 invalid_request`（`text` 为空或超过 `LIMITS.intentText.maxChars`）。

- **响应**：

```json
{
  "ok": true,
  "source": "model",
  "prompt": "rainy night city street in 16:9, wet pavement reflecting neon signs, cinematic lighting",
  "summary": "横版雨夜街景，湿润路面倒映霓虹招牌，电影感光影",
  "ratioId": "16:9",
  "negative": "text, watermark",
  "clarify": null,
  "modelHint": null
}
```

- `prompt` **恒为英文**，不随 `locale` 变化；`negative` 也恒为英文。
- `ratioId` 只取契约 `RATIO_IDS`（`1:1` / `16:9` / `9:16` / `4:3` / `3:4` / `3:2` / `2:3` / `21:9`），模型无法判断时为空串；不再有风格字段。
- `negative`：仅在 `negativePromptActive(preset, cfg)` 为 true 时可能非空，否则**必须为空串**（避免把无效参数带进表单）；长度受 `LIMITS.negativePrompt.maxChars` 限制。
- `summary`：给用户确认用的本轮画面概述（UI 语言），只进界面、不发给生图模型；截断到 `INTENT.summaryMaxChars`。
- `clarify`：`null` 或 `{ "question": string, "options": string[] }`。`question` ≤ `INTENT.clarifyQuestionMaxChars`；`options` 去重后 2~4 条、每条 ≤ `INTENT.clarifyOptionMaxChars`，不足 2 条时整条丢弃。澄清轮仍必须给出草稿 `prompt`，不再要求空提示词。
- `modelHint`：`null` 或 `{ "presetId": string, "reason": string }`。`presetId` 必须存在于契约 `PRESETS`、不能等于当前预设，且必须是主表单可选的文生图模型——`inpaintOnly` 专用重绘权重（主表单不可选、不能文生图）一律丢弃；Host 侧还会按当前算力来源（运行设置的 `provider`，非法 / 缺失按契约默认来源归一）过滤：`providers` 能力位与当前来源不符的模型（如仅 Colab）不进 system prompt 的模型目录、也不可作为建议目标。`reason` 是 UI 语言短理由（≤ `INTENT.modelHintReasonMaxChars`），模型没给理由时用该预设的定位描述兜底。模型建议只是弱提示，不改变本次生成使用的预设。
- 无可用模型或输出不可解析时 `source` 为 `local`：`prompt` 与 `summary` 都是用户原话，`ratioId` / `negative` 为空串，`clarify` / `modelHint` 为 `null`；界面会明确提示这是本地兜底结果。

#### `POST /api/reveal`

在系统文件管理器中打开产物目录（仅限 `<workspace>/outputs/`）。

- **请求体**：`{}`；`{ "dryRun": true }` 只解析目录、不唤起文件管理器（自检用）。
- **响应**：`{ "ok": true, "dir": "…/imagen-output" }`（dryRun 时多一个 `"dryRun": true`）。
- **错误**：`404 output_missing`（目录不存在）、`500 reveal_failed`（调起失败）。

#### `GET /api/tags/search`

L1 标签联想：在随包内置的双语词库（30,199 条 Danbooru Top-30k + 摄影 / 运镜锚点）里按
「中文 / 拼音 / 英文前缀 / 词中命中 / 多词交集」检索标准标签。纯内存、0 网络、0 显存，首次调用懒加载并常驻。

- **查询参数**（均可选）：
  - `q`：正在输入的片段；支持重复传多个 `q`（上限 6 个，按从长到短的滑动窗口排序，供 `natural` 模式单次请求完成多词选窗）；空串直接返回空数组
  - `limit`：候选条数，默认 `12`，钳制到 `1..50`
  - `style`：当前模型口径，`danbooru`（抬高词频）/ `natural`（抬高摄影词、压低元标签）；其它值按不限口径处理
  - `presetId`：当前预设 id。传入时把该模型的「专属词」并入候选（见下）
- **响应**：`{ "ok": true, "items": TagSuggestion[], "matchedIndex": number, "matchedQuery": string }`
  - 多窗口查询时，宿主先在内存中用 L1 + 模型专属词从长到短选出首个命中的窗口（全未命中则取首个适合语义检索的窗口），再至多对该单一窗口执行 1 次 L2-A 语义推理，通过 `matchedIndex` / `matchedQuery` 告知前端应替换的窗口。

每条 `TagSuggestion`：`tag`（规范下划线词）、`zh`（中文译名数组，最多 3 个）、`cat`（0 通用 / 1 画师 /
3 作品 / 4 角色 / 5 元标签 / 6 摄影 / 7 运镜）、`count`（Danbooru 图片数，摄影词为 0）、
`match`（`exact` / `zhExact` / `alias` / `prefix` / `zhPrefix` / `pinyin` / `multiWord` / `word` / `contains` 等）、
`score`、`affinity`（模型亲和度，未接入 L3 时为 0）、`weak`（是否在当前模型上响应很弱）、
`source`（`lora` / `semantic` / `model`，普通词库命中时为 `undefined`）。

**模型专属词直出**：词库只覆盖 Danbooru Top-30k，社区微调的私有触发词与实测专属短语不在其中。
`presetId` 存在时，除正常的亲和度重排外，还会把两处来源按前缀 / 子串匹配并入候选（`source: "model"`）：

| 来源 | 文件 | 说明 |
| :--- | :--- | :--- |
| 官方触发词 | `models/<presetId>/spec.json` 的 `triggerWords[]` | 作者要求写在提示词开头的激活 token（如 LUSTIFY 的 `score_9`）。顺序按声明保序，`affinity` 固定为 `1` |
| 实测专属词 | `models/<presetId>/tag-affinity.json` 的 `strong` 中**不在主词库**的词 | 由 `probe-model-tags.py --extra-tags --merge` 增量补测产出 |

`modelKind` 区分两条来源：`trigger`（官方触发词）/ `probed`（实测专属词）。触发词永远排在实测专属词之前。
空 `q` 只返回官方触发词 —— 实测专属词动辄数百条，全量铺开会淹没浮层。下划线与空格互认（`score 9` 命中 `score_9`）。

#### `POST /api/tags/lint`

L1 提示词质检：把当前文本与模型口径交给共享纯函数 `shared/prompt-linter.js`，返回可一键应用的诊断列表。

- **请求体**：

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `text` | string | 必填。提示词正文，超过 4000 字符截断 |
| `style` | string | 可选。`danbooru` 启用别名归一与拼写纠正；`natural` / `concise` 关闭这两条避免长句误报 |
| `mediaMode` | string | 可选。`i2v` / `t2v` 启用运镜预检（缺动作词、静态词占比过高） |
| `activeLoras` | array | 可选。`{ name, triggers[], weight, weightRange{min,max}, conflicts[] }`，最多 12 条；触发词缺失 / 权重越界 / 风格冲突分别报 `lora.*` |
| `affinity` | object | 可选。`{ strong: { tag: 0..1 }, weak: string[] }`，驱动 `model.low_affinity` / `model.strong_affinity` |

- **响应**：`{ "ok": true, "issues": LintIssue[] }`

`LintIssue`：`id`（如 `syntax.unbalanced_parens` / `weight.out_of_range` / `tag.alias` / `tag.typo` /
`tag.conflict` / `video.no_motion` / `lora.missing_trigger`）、`level`（`error` / `warning` / `info`）、
`message`（中英文案由前端本地化键决定展示）、`tag`（可定位到具体标签）、`fix`（可选补丁）。

`fix` 是**位置化**补丁，只改目标区域、不重写整段，因此用户点修复前继续编辑也不会被覆盖：
`{ kind: 'target', action: 'append' | 'strip', text }`（括号补全）、
`{ kind: 'punctuation' }`（中文标点逐字替换）、
`{ kind: 'weight', from, value }`（权重钳制）、
`{ kind: 'remove', from }`（去重 / 去冲突）、
`{ kind: 'append', tag }`（补 LoRA 触发词）。

#### `POST /api/tags/budget`

SDXL 家族的 CLIP 文本编码器按 75 token 分块，第一块权重最高、第 2 块之后主体绑定变弱。
该接口用随包分发的官方 CLIP BPE 词表（49,408 token）逐字计算真实 token 数，
供输入框显示预算胶囊与 `clip.chunk_overflow` 提醒。纯 CPU、单次 < 1ms、0 显存。

- **请求体**：

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `text` | string | 必填。提示词正文，超过 4000 字符截断 |
| `family` | string | 模型家族；仅 `sdxl`（不区分大小写）启用，其它返回 `enabled: false` |

- **响应**：`{ "ok": true, "enabled": boolean, "budget": ClipBudget | null }`

`ClipBudget`：`count`（含起止符 token 数）、`content`（用户内容 token 数）、`chunks`（编码器块数）、
`chunkSize`（75）、`inChunk`（内容落在当前块第几个 token）、`firstChunkFull`、
`overflow`（内容超过 150 tokens）、`tone`（`ok` / `info` / `warn`）。

`POST /api/tags/lint` 接受可选的 `family`：为 `sdxl` 且 token 超过 150 时追加
`clip.chunk_overflow`（`info` 级，不阻塞生图）。

#### `GET /api/tags/status`

内置词库状态：用于确认安装包里的词库可用、并给前端「内置 N 个标签」提示。

- **响应**：`{ "ok": true, "status": { ready, version, tags, withChinese, photoTerms, categories } }`

#### `GET /api/tags/affinity`

读取某个预设的 L3 词表亲和度（离线探针 `tools/probe-model-tags.py` 生成，随安装包分发）。

- **查询**：`presetId` 为目录名安全字符（`^[a-z0-9][a-z0-9-]{0,63}$`），否则按无数据返回。
- **响应**：`{ "ok": true, "enabled": boolean, "affinity": { "presetId", "probeMethod",
  "strong": { "<tag>": 0..1 }, "weak": string[] } | null }`。
- 没有文件 / 文件损坏时 `enabled: false`、`affinity: null`；检索与质检按无亲和度继续工作。

**文件字段**（`models/<presetId>/tag-affinity.json`，随安装包分发）：

| 字段 | 必填 | 说明 |
| :--- | :--- | :--- |
| `presetId` | 是 | 必须与目录名一致，不一致整份作废 |
| `probeMethod` | 是 | 证据链，如 `te_diff+unet_1step`；增量补测后追加 `+extra` |
| `strong` | 是 | `{ tag: 0..1 }`，最多取前 4000 条，越界分数夹到 `[0,1]` |
| `weak` | 是 | 低响应词，最多 2000 条 |
| `scaleLo` / `scaleP98` | 否 | 主跑的归一化刻度（最小值 / 98 分位）。增量补测据此把新词映射回同一把尺子 |
| `extraTags` | 否 | 增量补测写入并留存的高响应专属词（不在主词库） |
| `extraScaleSource` / `extraScaleResidual` | 否 | `stored`（沿用持久化刻度）/ `regressed`（由锚点回归反解）；残差用于判断刻度是否漂移 |

`normalizeAffinity()` 只返回 `presetId` / `probeMethod` / `strong` / `weak` 四个字段；`scaleLo` 等
元数据留在文件里供离线探针续跑使用，不经 `/api/tags/affinity` 暴露给客户端。

#### `GET /api/inspirations`

草稿舞台视觉灵感提示词代理接口：由宿主转发并清洗公开生图与视频社区作品流（当前上游为 Civitai Public REST API，免鉴权），避免浏览器 CORS 与前端直连限流。

- **查询参数**（均可选）：
  - `type`：`image`（默认）/ `video`，按媒体类型分别拉取并在内存、磁盘与前端本地缓存中独立分桶
  - `rating`（兼容 `nsfw`）：`sfw`（默认，`civitai.com` + `nsfw=None`）/ `nsfw`（`civitai.red` + `browsingLevel=28`）
  - `sort`：`Most Reactions`（默认）/ `Most Collected` / `Newest`
  - `period`：`Day` / `Week` / `Month`（默认）/ `AllTime`
  - `include` / `exclude`：逗号分隔的包含 / 屏蔽标签或关键词（去重小写，各最多 20 项，单条 ≤ 48 字符，英文词边界匹配；屏蔽任意命中即剔除）
  - `includeMode`：`and`（默认，需命中全部包含词）/ `or`（命中任意一个包含词即可）；磁盘与前端缓存键均对词表排序并纳入 `includeMode`（`DISK_CACHE_VERSION = 3`）
  - `suggest`：非空时走标签联想子模式，返回 `{ "ok": true, "tags": string[] }`
  - `cursor`：上游分页游标或内部 `m:` 四阶段状态游标（来自上一页 `nextCursor`）
  - `limit`：期望条目数（默认 `24`，范围 `8..48`）
  - `refresh`：`1` 或 `true` 时跳过宿主 3 分钟新鲜缓存强制拉新
- **清洗、筛选与时间范围优先策略**：服务端严格过滤分级不符、类型不符与缺少 `meta.prompt` 的条目；静态图生成轻量缩略图 URL（`width=480`）与高清预览图 URL（`width=1280`），视频条目要求具备静态封面 `thumbnail.url`（输出为 `posterUrl` / `thumbUrl`，原视频为 `videoUrl`）。启用包含/屏蔽筛选时执行四阶段优先瀑布：`model-period → global-period → model-alltime → global-alltime`，确保先返回当前所选 `period` 的匹配作品，不足或耗尽后再平滑补全 `AllTime` 并通过 `m:` 游标中的 `seen`（base36 数字 ID / `~` 前缀非数字 ID，上限 160）跨阶段跨页去重；AND 模式下模型两步检索仅采纳多词/全词命中的模型，OR 模式下按命中数降序并按首发匹配词轮询交错；内置 `rawNextC === c` 防死循环保护。
- **响应**：`{ "ok": true, "source": "civitai", "mediaType": "image" | "video", "rating": "sfw" | "nsfw", "sort": "...", "period": "...", "includeMode": "and" | "or", "items": [...], "nextCursor": string | null, "periodFallbackUsed": boolean, "cached": boolean }`
  每条 `item` 包含 `id / source / mediaType / rating / thumbUrl / previewUrl / posterUrl / videoUrl / originalUrl / width / height / prompt / negativePrompt / tags / baseModel / modelName / steps / cfgScale / sampler / seed / author / reactions / postUrl`（可选 `resources` 与 `periodScope: "period" | "alltime"`，当 `period !== "AllTime"` 且启用筛选时标注条目来源阶段）。
- **错误**：上游超时或非 2xx 时回 `502 inspirations_upstream_failed`。

#### `GET /api/inspirations/resource`

灵感墙资源详情代理接口：按 `versionId` 拉取并缓存 Civitai 模型 / LoRA 版本元数据，供灵感墙海报微卡片与详情弹窗展示。支持上游域名（`.com` / `.red`）回退。

- **查询参数**：
  - `versionId`：必填，Civitai 模型版本 ID
  - `rating`（可选）：`sfw` / `nsfw`，决定首选上游域名
- **响应**：`{ "ok": true, ...resource }`
- **错误**：上游超时或非 2xx 时回 `502 inspirations_upstream_failed`（或其他上游错误码）。

#### `GET /api/poses/catalog`

姿势库目录接口：代理拉取并本地缓存 `ai-pose-gallery-zh` 的 `pose-zh.json`（7 天 TTL，超时或断网时降级复用过期本地缓存），按姿势组聚合返回供工作台「姿势」弹窗检索。

- **查询参数**（均可选）：
  - `sfw`：`0` / `false` 时包含 18+ 姿势分区；默认 `1`（仅返回 `全身单人・标准系` 与 `上半身单人 / 可爱系` 共 490 条 / 98 组）
  - `refresh`：`1` / `true` 时跳过本地 7 天缓存强制拉新
- **响应**：`{ "ok": true, "source": "ai-pose-gallery-zh", "sfw": boolean, "totalItems": number, "totalGroups": number, "systems": string[], "categories": string[], "groups": PoseGroup[], "cached": boolean }`
- **错误**：无可用本地缓存且上游不可达时回 `502 poses_upstream_failed`。

#### `GET /api/poses/asset`

姿势素材按需代理与磁盘缓存接口：客户端预览看素体白模缩略图（`kind=thumb`），提交生成时拉取对应高清深度图（`kind=depth`）送入 ControlNet `depth` 链路。

- **查询参数**：
  - `id`：姿势条目 ID（严格白名单 `^[A-Za-z0-9_-]{3,80}$`）
  - `kind`：`thumb`（`thumbs/<id>.jpg`，`image/jpeg`）、`preview`（`img/<id>.png`，`image/png`）或 `depth`（`img/depth/<id>.webp`，`image/webp`）
- **错误**：参数非法回 `400 invalid_request`；上游不可达回 `502 poses_upstream_failed`。

### 2.4 运行设置（settings）

工作台「运行设置」抽屉的数据接口。静态默认值来自宿主插件配置（`config`），用户在抽屉里改过的项以覆盖项形式
持久化到 `<workspace>/.aigc-studio/settings.json`（目录 0700 / 文件 0600，同目录临时文件 + `rename` 原子写）。
字段边界与取值域见契约 `SETTINGS`。

#### `GET /api/settings`

- **响应**：`{ "ok": true, "settings": SettingsView }`

#### `POST /api/settings`

- **请求体**（都是可选字段，只提交用户改动过的项）：

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `idleTimeoutSec` | integer | 空闲自动关机秒数，按契约 `SETTINGS.idleTimeoutSec` 钳制 |
| `accelerator` | string | GPU 加速器，取值域 `SETTINGS.accelerators` |
| `provider` | string | 创作默认算力来源，取契约 `SETTINGS.providers` |
| `workshopCloudProvider` | string | 工坊显式云端通道：`kaggle` / `colab` / `salad` / `private-worker`；空串清除偏好并恢复自动模式 |
| `hfToken` | string | HuggingFace Token；空字符串表示「保持不变」 |
| `clearHfToken` | boolean | `true` 时清除本地保存的 Token |
| `datasetSources` | string[] | 预挂载 Kaggle Dataset（`owner/dataset`），去空去重、最多 32 项 |
| `pipConstraints` | string[] | pip 依赖约束（如 `diffusers==0.31.0`），去空去重、最多 32 项 |
| `localModels` | object | 本地权重映射 `repo → 容器内目录`（值必须以 `/` 开头），最多 32 项 |
| `kaggleTransport` | string | Kaggle 访问方式：`direct`（默认，免装 CLI）或 `cli`（兼容），取值域 `SETTINGS.kaggleTransports`；下次唤醒/探测生效 |

- **响应**：`{ "ok": true, "settings": SettingsView }`（与保存后的生效值一致）。
- **错误**：`400 invalid_body`（请求体不是合法 JSON 或不是对象）、`400 invalid_request`（字段值不合法）。

`SettingsView`（脱敏视图，**永不包含 `hfToken` 原文**）：

| 字段 | 说明 |
| :--- | :--- |
| `idleTimeoutSec` | 当前生效的空闲自动关机秒数 |
| `accelerator` | 当前生效的 GPU 加速器 |
| `provider` | 当前创作默认算力来源 |
| `workshopCloudProvider` | 当前保存的工坊云端通道；自动模式为空串 |
| `datasetSources` / `pipConstraints` | 当前生效的字符串数组 |
| `localModels` | 当前生效的本地权重映射 |
| `hasHfToken` | 是否已配置 HuggingFace Token（布尔） |
| `hfTokenSource` | `settings`（抽屉里设置的）/ `config`（宿主插件配置）/ `none` |
| `kaggleTransport` | 当前生效的 Kaggle 访问方式（`direct` / `cli`） |
| `effectiveOnNextSession` | 当前远端实例正在运行、改动要到下次唤醒才生效时为 `true` |

> 设置改动对**下一次** `session.start()` 生效：宿主要在构造下发配置前读取合并后的最新设置，
> 而不是只在插件加载时读一次静态 `config`。诊断环境指纹（`/logs` 的 `env`）同样使用合并后的设置，
> 且只输出布尔开关。
>
> **实现约束（同 path 的 GET/POST）**：DSH 宿主的 exact 路由表以 path 为键，同一 path 不允许注册两次。
> 因此 `/api/settings` 只注册一条路由，用 `method: [GET, POST]` 在 handler 内按方法分发；
> 方法不匹配时仍返回 `405` 且 `Allow: GET, POST`。契约里的 `settings` / `settingsSave` 是两条语义
> 条目、共用一个 path，新增同 path 方法时沿用这个做法。

---

### 2.5 工作台界面状态（ui-state）

把「表单高级设置折叠区是否展开」这类纯界面偏好持久化到 `<workspace>/.aigc-studio/ui-state.json`
（目录 0700 / 文件 0600，同目录临时文件 + `rename` 原子写），下次打开工作台沿用上次状态。

界面态不是业务数据：只允许契约 `UI_STATE.defaults` 登记的白名单字段，字段类型与默认值以契约为准；
文件不存在、损坏或超过 `UI_STATE.maxBytes` 时一律回落到默认值，绝不阻塞插件加载或出图主链路。
未登记的字段在保存时直接丢弃（不报错），已登记字段类型不匹配才按 `invalid_request` 拒绝。

#### `GET /api/ui-state`

- **响应**：`{ "ok": true, "uiState": UiStateView }`（始终返回白名单全量视图，不是稀疏补丁）

#### `POST /api/ui-state`

- **请求体**：扁平补丁（只提交改动过的字段），例如 `{ "advancedOpen": true }`
- **响应**：`{ "ok": true, "uiState": UiStateView }`（与保存后的生效值一致）
- **错误**：`400 invalid_body`（请求体不是合法 JSON 或不是对象）、`400 invalid_request`（已登记字段类型不匹配）

`UiStateView`：

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `advancedOpen` | boolean | 表单「高级设置」折叠区是否展开，默认 `false`（收起） |

> **实现约束（同 path 的 GET/POST）**：与 `/api/settings` 相同，DSH 宿主的 exact 路由表
> 以 path 为键、同一 path 不允许注册两次，因此只注册一条路由、用 `method: [GET, POST]` 在 handler
> 内按方法分发；方法不匹配时返回 `405` 且 `Allow: GET, POST`。

### 2.6 Kaggle 直连登录（kaggle/login）

直连模式（`kaggleTransport = direct`，**自本版起为默认**）不需要本机安装 `kaggle` CLI：宿主用标准 OAuth 2.0 + PKCE
（`client_id=kagglesdk`、`S256`、`scope=resources.admin:*`）完成授权。浏览器模式由宿主拉起系统浏览器，
并在本机回环端口监听回调；无法打开浏览器（无头环境等）时降级为「复制授权链接 + 粘贴授权码」。
成功后凭据写入 `%USERPROFILE%\.kaggle\credentials.json`（OAuth 凭据，含 `refresh_token`；目录 0700 /
文件 0600、同目录临时文件 + `rename` 原子写），与 `kaggle auth login` 完全同格式；`access_token` 过期时
宿主自动用 `refresh_token` 续期。token 不进入任何日志与对外快照。

#### `GET /api/kaggle/login`

- **响应**：`{ "ok": true, "login": LoginView }`

#### `POST /api/kaggle/login`

- **请求体**：

| `action` | 说明 |
| :--- | :--- |
| `start` | 发起登录（已有进行中的登录时直接返回当前态） |
| `cancel` | 取消等待中的登录 |
| `submit-code` | `manual` 模式下提交浏览器里拿到的授权码（必须带 `code`） |

- **响应**：`{ "ok": true, "login": LoginView }`
- **错误**：`400 invalid_request`（`action` 不在契约 `KAGGLE_LOGIN.actions` 内，或 `submit-code` 缺少 `code`）。

`LoginView`：

| 字段 | 说明 |
| :--- | :--- |
| `state` | `idle` / `pending` / `done` / `failed` / `cancelled`（取值域契约 `KAGGLE_LOGIN.states`） |
| `mode` | `browser` / `manual`（契约 `KAGGLE_LOGIN.modes`） |
| `url` | 需要用户手动打开的授权链接；`manual` 模式必填，其它情况为 `null` |
| `message` | 失败原因（可读、已脱敏）；非失败态为 `null` |
| `username` | 成功后回填的 Kaggle 用户名（Colab 登录回填 Google 邮箱） |
| `startedAt` / `finishedAt` | ISO 时间（未开始 / 未结束为 `null`） |

客户端按契约 `KAGGLE_LOGIN.pollMs` 轮询 GET 直到进入终态；超过 `KAGGLE_LOGIN.timeoutMs` 由宿主收敛为
`failed`。登录接口与传输方式解耦：CLI 模式下也能调用（`kaggle auth login` 与直连写同一份凭据文件），
界面只在直连模式下把 `cli_missing` / `auth_required` 指引卡的主操作切为「在浏览器中登录 Kaggle」。

#### `GET /api/colab/login` 与 `POST /api/colab/login`

- **用途**：Colab Google OAuth 2.0 登录状态机，动作与 `LoginView` 形状复用 `COLAB_LOGIN`（同 `KAGGLE_LOGIN`）。
- **GET 响应**：`{ "ok": true, "login": LoginView, "auth": { "authorized": boolean, "email": string | null } }`
- **POST 请求体**：`{ "action": "start" | "cancel" | "submit-code", "code"?: string }`
  - `start` 发起 Google OAuth 授权（`browser` 与 `manual` 均使用 `http://localhost:<port>` 本地回环回调，Google 已拒绝远程粘贴页）；
  - 每次 attempt 使用独立 PKCE S256；`submit-code` 支持粘贴完整回跳 URL（`http://localhost:.../?code=...&state=...`）或由本次 PKCE verifier 绑定的授权码正文。完整 URL 必须匹配本次 origin、端口、根路径与 state；无关回调不终止正常登录，自动/手动回调只消费一次。
  - 换码只取得结果，不写盘；校验当前 attempt、refresh token 与 Colab scope 后统一提交。取消、失败及旧账号迟到的刷新均不能覆盖新凭据，无邮箱时同样提交。
  - standalone/桌面默认写 `<appData>/credentials/colab-credentials.json`；`AIGC_STUDIO_COLAB_CREDENTIALS`（旧名 `IMAGEN_COLAB_CREDENTIALS`）可覆盖，模块独立使用时回退 `~/.aigc-studio/colab-credentials.json`。原子写、目录 `0700`/文件 `0600`；桌面提供主密钥时使用 AES-256-GCM，旧明文兼容，无主密钥时仍按文件权限回退。缺密钥的脚本不能读取或覆盖已有密文。
  - access token 过期后按凭据版本合并后台刷新，接受轮换 refresh token；控制面 401 先静默刷新重试一次，网络错误保留凭据，确定失效才标记重新授权。`auth` 为本地凭据摘要而非每次在线验证；凭据变化同步更新摘要，历史 `done` 不覆盖失效事实。仅返回脱敏状态与邮箱，绝不回传或打印令牌。

### 2.7 创作助手模型与 Agent（app-settings / llm-models / agent-chat）

独立客户端把「模型配置」与「创作助手」从运行设置里拆出来，作为全局应用设置的一部分：
配置跟随桌面客户端，不随工作区切换。

#### `GET/POST /api/app-settings`

- `GET` 返回 `{ ok, settings: { ui, llm, update, worker, imageApi, salad, vast, workspace, version } }`；`llm` 永不回传 Key 原文：
  `{ provider, baseUrl, model, hasApiKey, apiKeySource, reasoningEffort, providers, configured }`。
- `worker` 是私有 Worker 的脱敏连接摘要 `{ endpointUrl, tokenConfigured }`；Token 永不回传。
  地址存 `app-config.compute.privateWorker.endpointUrl`，Token 存 `credentials/workers.json`
  （AES-256-GCM；无主密钥时退化为 0600 明文，与 LLM Key 同口径）。
- `imageApi` 是商业生图 API 的脱敏摘要 `{ vendor, model, baseUrl, hasApiKey, apiKeysConfigured }`：
  服务商 / 模型 / 端点存 `app-config.compute.imageApi`，Key 按服务商存在
  `credentials/image-api.json`（AES-256-GCM，与 LLM Key 同口径），公开视图只回布尔与已配置服务商 id。
- `salad` 是 SaladCloud 的脱敏摘要 `{ org, project, tier, hasApiKey }`：组织 / 项目 / 档位存
  `app-config.compute.salad`，`Salad-Api-Key` 存 `credentials/salad.json`（AES-256-GCM，同口径）。
- `vast` 是 Vast.ai 的脱敏摘要 `{ preference, sessionMode, maxHourlyBudget, minReliability, hasApiKey }`：
  选机偏好 / 预算 / 使用方式 / 可靠性下限存 `app-config.compute.vast`，API Key 存
  `credentials/vast.json`（AES-256-GCM，同口径）；公开视图只回布尔。
- `providers` 是 `shared/llm-providers.js` 的脱敏元数据（`id / label / group / api / requiresKey /
  defaultModel / defaultBaseUrl / aliases / modelSource`），前端不再维护 Provider 白名单。
- `POST` 只接受白名单字段（`ui`、`llm`、`clearLlmApiKey`、`workspace`、`update`、`worker`、`imageApi`、`salad`、`vast`）；`llm` 的字段为
  `provider / baseUrl / model / apiKey / reasoningEffort`。`worker` 的字段为
  `endpointUrl / token / clearToken`：空 `endpointUrl` 清除配置，`token` 留空保持不变，
  `clearToken: true` 显式清除；非法地址（非回环 http、带凭据/query）返回
  `400 invalid_request`。`baseUrl` 空串表示「使用 Provider 默认端点」，
  切换服务商时由前端按此清空上一家的端点。`imageApi` 的字段为
  `vendor / model / baseUrl / apiKey / clearApiKey`：切换 `vendor` 时模型回到该服务商默认项、
  端点回空；`baseUrl` 只接受 https（回环 http 仅开发态），自定义端点必须填 Base URL 与模型；
  `apiKey` 留空保持不变，`clearApiKey: true` 清除当前服务商的 Key（其它服务商的 Key 保留）。
  `salad` 的字段为 `org / project / tier / apiKey / clearApiKey`：org / project 只接受小写字母、
  数字与连字符，project 留空回退 `default`；tier 为 `high / medium / low / batch`，默认 `medium`；
  API Key 留空保持不变，`clearApiKey: true` 删除加密凭据。
- `update` 是独立于工作区的更新配置：`{ updateCheck: boolean, autoHotUpdate: boolean,
  updateSource: 'github' | 'custom', updateMirrorUrl: string }`。`autoHotUpdate` 默认 `true`，
  仅控制热更新的后台预下载与退出后自动应用（冷安装包仍需用户确认）。镜像地址只接受 `https://`
  （开发联调允许回环 `http://127.0.0.1`），禁止用户名/密码、query、fragment，长度 ≤ 512；
  `updateSource=custom` 时不能为空。旧版写在 `compute.updateCheck` 的值在启动时一次性迁移到
  `update.updateCheck`。

支持的 Provider（顺序与分组即设置界面展示顺序）：

| 分组 | id | 默认协议 | 默认端点 |
| :--- | :--- | :--- | :--- |
| 国产直连 | `deepseek` | `openai-completions` | `https://api.deepseek.com/v1` |
| 国产直连 | `moonshot` | `openai-completions` | `https://api.moonshot.cn/v1` |
| 国产直连 | `qwen` | `openai-completions` | `https://dashscope.aliyuncs.com/compatible-mode/v1` |
| 国产直连 | `siliconflow` | `openai-completions` | `https://api.siliconflow.cn/v1` |
| 聚合网关 | `opencode` | 按模型自动路由 4 条协议 | `https://opencode.ai/inference/...` |
| 聚合网关 | `openrouter` | `openai-completions` | `https://openrouter.ai/api/v1` |
| 国际原生 | `gemini` | `google-generative-ai` | `https://generativelanguage.googleapis.com/v1beta` |
| 国际原生 | `openai` | `openai-completions` | `https://api.openai.com/v1` |
| 国际原生 | `anthropic` | `anthropic-messages` | `https://api.anthropic.com` |
| 本地与自定义 | `ollama` | `openai-completions` | `http://127.0.0.1:11434/v1` |
| 本地与自定义 | `custom` | `openai-completions` | 用户填写 |

> OpenCode 是多协议聚合网关：同一 Key 下不同模型分别走 `openai-completions` / `openai-responses` /
> `anthropic-messages` / `google-generative-ai`，端点也按模型切换；Host 会从 `pi-ai` 内置目录读取
> 每个模型的 `api` 与 `baseUrl`，并补上 `x-opencode-session` 会话头。`ollama` / `custom` 允许不填 Key。

#### `POST /api/llm/models`

浏览器直连第三方 `/models` 会撞 CORS，且已保存的 Key 只在 Host 侧，因此由 Host 代理。

- **请求体**：`{ provider, baseUrl?, apiKey?, showAll? }`
  - `apiKey` 缺失时，仅当请求的 provider 与已保存 provider 一致才复用已保存的 Key（跨 Provider 不复用）；
  - `baseUrl` 缺失时用 Provider 默认端点。
- **响应**：`{ ok: true, source: 'remote' | 'catalog' | 'mixed', models: [{ id, name, api, reasoning, vision, contextWindow }], warning }`
  - 在线探测失败 / 无 Key / 中转站禁用 `/models` 时降级为 `pi-ai` 内置目录（OpenCode、Gemini、DeepSeek、
    Kimi、OpenAI、Anthropic、OpenRouter），千问与硅基流动使用维护的推荐列表；
  - 默认过滤 `embedding / rerank / tts / whisper / moderation / 图像生成 / deep-research / computer-use`
    等非对话模型（`showAll: true` 时保留）；同 id 去重、按 id 排序，最多返回 400 条。

#### `POST /api/worker/probe`

设置抽屉「测试连接」使用，单次探测私有 Worker 的 `/health`。

- **请求体**：`{ endpointUrl?, token? }`
  - `endpointUrl` 省略时使用已保存地址；`token` 省略时，只有探测地址与已保存地址完全一致才回落到已保存 Token，
    绝不会把本地 Token 发给一个刚输入的陌生地址。
- **响应**：HTTP 200 + `{ ok, probe }`；`probe` 固定为
  `{ ok, phase, protocolVersion, hardware, capabilities, modelId, error }`，
  `error` 为 `{ code, message }`（`worker_unreachable / worker_unauthorized / protocol_mismatch /
  capability_missing / invalid_request`）。协议主版本不一致时 `ok=false`，但仍返回 Worker 上报的
  协议版本与 GPU 信息；响应与日志都不含 Token。
- 只有请求体不是合法 JSON 才是 400；连接 / 鉴权 / 协议问题都是用户可修复的配置问题，保持 200。

#### `POST /api/salad/probe`

设置抽屉的 SaladCloud「测试连接」使用，只读校验账号，不创建容器。

- **请求体**：`{ apiKey?, org?, project? }`；`apiKey` 省略时，只有 org / project 与已保存值一致才回落到
  `credentials/salad.json`，不会把旧 Key 发给陌生组织。
- **响应**：HTTP 200 + `{ ok, probe }`，`probe` 为
  `{ ok, org, project, quota: { replicasUsed, replicasQuota }, existingContainers, gpuClasses, error }`。
- 失败仍是 HTTP 200 + `ok:false`（`auth_required / invalid_request / worker_unreachable / remote_error`）；
  只有请求体不是合法 JSON 才是 400。响应与日志都不含 API Key。

#### `GET /api/cloud/inventory` · `POST /api/cloud/inventory/sync` · `POST /api/cloud/inventory/destroy`

云端付费算力控制面账本（SaladCloud / Vast.ai），独立于本地 `session.state`，直接以云厂商控制面 API 为唯一事实源：

- **`GET /api/cloud/inventory`**：返回当前控制面快照 `{ ok: true, inventory }`，支持 `?refresh=1` 触发实时拉取；`inventory` 包含 `checkedAt`、`syncing`、`activeCount`、`items[]`（仅受管前缀 `aigc-studio-*` 的资源）、`providers.{salad,vast}` 与 `unverifiedProviders[]`。控制面拉取失败时不清空已知运行中条目，并将对应厂商记入 `unverifiedProviders`。
- **`POST /api/cloud/inventory/sync`**：请求体 `{ providers?: string[] }`，立即向已配置付费厂商控制面同步并返回最新 `inventory`。
- **`POST /api/cloud/inventory/destroy`**：请求体 `{ provider, resourceId }` 或 `{ all: true, provider? }`，调用控制面销毁 API 并在删除后强制二次同步复核清零，返回 `{ ok, destroyed?, failed?, remaining?, unverifiedProviders?, inventory }`；同步或销毁结果同样纳入 `/api/state.cloudInventory` 与 Electron 退出硬门禁。

#### `POST /api/agent/chat`

单轨创作 Agent：所有输入统一走这个端点，「快速填卡 / Agent 对话」双模式已废除。

- **请求体**：`{ messages, system?, stream?, stage?, references?, locale?, presetId?, cfg? }`
  - `stage`：舞台当前选中图摘要 `{ imagePath, presetId, width, height, seed, prompt }`；
  - `references`（M2.7 已完成）：当前左栏/助手共用的参考图路径列表（`string[]`，服务端宽松归一后注入 Layer 2，与 `stage` 分列）；
  - `locale / presetId / cfg`：UI 语言、当前模型与 CFG（负向词能力说明、本地兜底口径）。
- **指定模型**：服务端从用户历史中的明确模型指令解析约束，跨澄清保留；工具执行前核对提案、草稿与生成目标，助手建议不覆盖用户要求。用户明确选择替代模型或解除指定后更新约束；该识别不是任意自然语言的完整意图解析。
- **思考档位**：`llm.reasoningEffort` 为空且模型支持思考时默认 `low`；显式 `off / minimal / medium / high`
  优先，模型不支持思考时不下发思考参数。
- **未配置模型**：不再返回 503，而是用本地规则产出一张提案卡（`source: 'local'`），保持「没配模型也能出图」。
- **SSE 事件**（`stream !== false`）：

| 事件 | payload | 说明 |
| :--- | :--- | :--- |
| `reasoning-delta` | `{ step, text }` | 思考过程（前端折叠展示） |
| `text-delta` / `text` | `{ step, text }` | 正文流 |
| `tool-start` / `tool-result` | `{ step, toolCallId, name, arguments?, ok, text, images? }` | 工具步骤 |
| `proposal` | `{ step, toolCallId?, summaryZh, prompt, negativePrompt?, presetId, variantId?, steps?, cfg?, ratioId?, width?, height?, count, seed?, notes? }` | 生图确认卡（`ui_propose_generation`）；非商业 API 的已解析提案固定版本与采样参数 |
| `clarify` | `{ step, toolCallId?, question, dimensions, options, draft? }` | 澄清卡（`ui_ask_clarify`），`draft` 供「先按当前设置」直接还原提案卡 |
| `decision` | `{ step, toolCallId?, question, options: [{ label, description, value, recommended }] }` | 方案选项卡（`ui_offer_choices`），点选后作为下一轮用户输入 |
| `explore` | `{ step, toolCallId?, strategy, maxRounds, maxImages, estCost, presetId, basePrompt, notes }` | 探索方案卡（`ui_propose_explore`，M3.5 Phase C），展示硬预算等待授权 |
| `job-bound` | `{ step, toolCallId, jobId, presetId, count, prompt }` | 绑定真实任务，前端显示实时进度 |
| `explore-progress` | `{ step, produced, maxImages, maxRounds }` | 探索预算进度（每次生图工具后累计，M3.5 Phase C） |
| `budget-exhausted` | `{ step, produced, maxImages }` | 达到硬预算上限，运行时自动收敛 |
| `done` | `{ steps, stopReason, text, images, pending? }` | 收口；`pending` 为挂起等待交互的卡片 |
| `error` | `{ code, message }` | 失败 |

> 展示 `proposal` / `clarify` / `decision` / `explore` 后本轮立即以 `stopReason: 'awaiting-user'` 结束，不再多跑一次 LLM。
> UI 卡片事件同时结算相同 `toolCallId` 的工具步骤，不额外重复发送 `tool-result`；`done.pending` 保留该 ID 供回退响应恢复。历史中已有结果卡的 UI 工具恢复为完成，缺结果的运行中工具标为中断。
> **探索授权（M3.5 Phase C）**：前端点「开始探索」时把 `exploreBudget: { maxRounds, maxImages }` 随下一轮
> `POST /api/agent/chat` 下发；运行时据此放大步数上限并强制计数，达到 `maxImages` 发 `budget-exhausted`
> 并以 `stopReason: 'budget-exhausted'` 收敛（`beforeToolCall` + `finishTurn` 双保险），用户随时点「停止生成」
> 由既有 `AbortSignal` 链路中止。未下发预算时保持默认 6 步上限，不自动批量抽卡。
> 系统提示词采用三层注入：角色与护栏（默认确认卡、参数真实性）→ 实时上下文（模型目录、GPU 会话状态、
> 舞台焦点）→ 领域提示词规范（五要素、去空洞词、否定词防误译、防多轮粘连）。

**本机生成准备（2026-12-03）**：

- 确认卡以具体 `variantId / steps / cfg` 提交；旧本机卡片没有版本时补齐目标模型的本机默认版本，不借用当前表单的其他版本。带入参数面板保留同一组字段。
- 可下载版本尚未就绪时显示「下载并生成」及首次下载量，点击后经 `POST /api/generate` 创建任务。宿主在该任务下完成文件下载、字节与 SHA-256 校验和引擎准备，再继续生成；表单后续编辑不改变任务快照。
- 准备期间 `status = waiting-session`、`stageCode = preparing-model`；`modelPreparation` 包含 `phase`（`checking / waiting / probing / downloading / saving / ready`）与字节进度。`waiting` 表示等待其他模型下载，准备完成前界面下载百分比最多为 99%。
- 取消生成任务立即结束其等待，不取消共享文件下载；独立下载可另行取消，等待它的任务以 `local_model_prepare_failed` 结束。失败重试创建引用原任务的新任务；同一次准备与生成沿用一个任务 ID。重启后按原任务快照确认恢复。
- Agent、确认卡和模型列表按具体版本说明就绪状态；顶栏双档摘要同时显示模式与精度。Lustify 默认本机 DMD2 Q8 为 6 步、CFG 1.5、LCM / exponential；质量档与云端使用各自采样配置。
- 当前固定的是既有版本和采样字段，不等于全目录已迁移到带修订号的 `runtimePlan`。验证与限制见 [交付记录](archive/reports/AGENT_MODEL_PREPARATION_20261203.md)。

**方案选项卡（2026-12-03）**：

- `ui_offer_choices` 用于比较创作方向、建议或下一步；需求补全继续使用 `ui_ask_clarify`，生成参数确认使用 `ui_propose_generation`。选项工具只展示方案，不执行 GPU 任务。
- 工具入参为 `{ question, options: [{ label, description, value?, recommended? }] }`。共享归一逻辑为 `shared/chat-decision.js`：问题最多 180 字符、标题 60、说明 180、回传值 800；按标题或回传值去重，最多保留 4 项且至少需要 2 项，最多保留一个推荐标记。`value` 缺失时回落到标题；可见文案使用 UI 语言，回传语义须与标题、说明一致。
- `decision` 事件与 `done.pending: { type: 'decision', ... }` 共用同一形状。客户端收到 `application/json` 回退响应时解析 JSON，不能因为响应有可读 body 就按 SSE 读取；同轮 `images` 在两条路径下均保留。
- 消息形状为 `{ kind: 'decision', decision: { question, options, selected?, dismissed? }, images?, ... }`。点选将问题、选项标题及不同于标题的 `value` 作为下一轮用户消息，原卡记录 `selected`（选项回传值）并收起选项。自由回复将未回答卡标记为 `dismissed: true`；正在处理、已回答或已收起的卡片不重复提交。
- 对话历史保留方案问题、选项、选择状态及产物图；选项卡与既有结果网格、图片操作同时显示。点选方向不扩大为未声明的直接出图、额外付费或批量授权；已授权的探索轮内不再次展示方案卡打断执行。

#### `POST /api/update/check`

手动触发一次只读版本检查（设置抽屉「立即检查」；自动检查关闭时也可用）。

- **响应**：`{ ok: true, mode: 'readonly', update: UpdateStateSnapshot }`；
  NSIS 安装态由主进程 `electron-updater` 与热更新器双轨托管（热更默认受 `update.autoHotUpdate` 控制进行后台预下载与退出后自动应用），返回 `{ ok: true, mode: 'electron', update: null }` 占位。
- **快照字段**：`{ current, latest, hasUpdate, source: 'github' | 'custom', releaseUrl, releaseName, checkedAt, stale, error }`。
  自定义镜像的 `releaseUrl` 指向同源安装包；`error` 为 `shared/contract.js` 登记的错误码
  （`offline / dns / timeout / http_404 / feed_invalid / ...`），由客户端翻译成「用户能做什么」。

---

## 3. DSH 会话 Agent 工具规范

插件向 DSH 会话模型注入 6 个标准 Tool，支持对话中直接出图：`imagen_generate`（单张/多张）、
`imagen_batch`（一次规划一组任务）、`imagen_recipes`（只读检索风格配方模板）、`imagen_session`、
`imagen_history`、`imagen_cancel`。

### 3.1 `imagen_generate`

- **描述**：在免费的 Kaggle GPU 上运行开源文生图模型并出图，图片保存到工作区 `outputs/` 目录。
  首次调用若远端会话未启动，会自动拉起 Kernel（可能需要排队 10 分钟以上）。
  等待超时不影响任务继续执行：返回里的 `jobId`（形如 `j_1a2b3c4d`）可配合 `imagen_cancel` 取消，或用
  `imagen_history` 轮询结果；传 `saveTo` 可把图片直接交付到工作区路径。
  描述末尾注入**模型库概要**：每个预设一行（名称 / 家族 / 步数 / 实测耗时 / 提示词写法 / 默认 CFG 与负向词能力 /
  是否支持垫图 / 定位），让 Agent 能按专长选模型，而不是只看到 id 枚举。目录与 `presetId` 枚举同口径：
  都已剔除 `inpaintOnly` 专用重绘权重（它只能带蒙版提交，宿主入队会拒，schema 源头不给这个选项）。
- **输入参数**（`additionalProperties: false`）：

| 参数 | 类型 | 必填 | 说明 |
| :--- | :--- | :---: | :--- |
| `prompt` | string | 是 | 画面描述，建议英文，不超过 2000 字符 |
| `negativePrompt` | string | 否 | 排除项（反向提示词）。只在所选模型真的消费负向词且 `CFG > 0` 时生效；`CFG=0` 的极速模型或不支持负向词的模型会忽略它，需要排除内容时改用正面描述 |
| `presetId` | string | 否 | 预设 id（枚举来自契约 `PRESETS` 剔除 `inpaintOnly` 专用重绘权重），默认 `sdxl-lightning`；具体写法与专长见工具描述里的模型库 |
| `width` | integer | 否 | 全局边界 256–3072，默认取预设；Host/Worker 继续按模型 `sizeRange` 与 `maxPixels` 收束 |
| `height` | integer | 否 | 全局边界 256–3072，默认取预设；Host/Worker 继续按模型 `sizeRange` 与 `maxPixels` 收束 |
| `steps` | integer | 否 | 采样步数 1–60，默认取预设 |
| `cfg` | number | 否 | CFG 0–20，默认取预设 |
| `seed` | integer | 否 | 随机种子，省略则随机 |
| `count` | integer | 否 | 张数 1–4，默认 1 |
| `waitSeconds` | integer | 否 | 最多等待累计秒数 0–600，默认 90；超时后任务仍在后台继续 |
| `saveTo` | string | 否 | 工作区内的相对交付路径，见下方「saveTo 交付规则」 |
| `references` | string[] | 否 | 模型原生参考图：1–`LIMITS.referenceImages.maxCount`（2）个 `outputs/` 内作品路径；仅 `supportsReference` 模型支持（如 `flux2-klein-4b`），与 `reference` 单图垫图互斥。参考图为**弱条件**（提示词与 seed 仍主导），出图宽高仍由 `width` / `height` 决定 |

**saveTo 交付规则**：

1. 原始归档照常生成：`outputs/<YYYYMMDD-HHmmss>-<jobId>/` + `meta.json` 不受影响；
   `saveTo` 在其之上做一次**原子复制交付**（同目录临时文件 + `rename`），交付成功的相对路径记入
   `job.output.deliveredPaths`，`describeJob()` 的产物段会逐条列出 `已交付至：<path>`。
2. 只接受非空相对路径；拒绝绝对路径、Windows 盘符前缀、`\0`、任何 `..` 段、以及落在
   `outputs/` / `.aigc-studio/` 内的目标。目标路径的最近已存在祖先会做 `realpath` 校验，
   工作区内指向工作区外的软链接同样拒绝。
3. 未写扩展名时自动补 `.png`；`count === 1` 直接落盘为目标文件名，`count > 1` 按 `-01`、`-02`
   追加序号（`docs/assets/hero.png` → `docs/assets/hero-01.png`、`hero-02.png`）。
4. 非法路径在入队前就返回 `invalid_path`（不占用队列、不触发远端生成）。
5. 父目录按需创建；写盘不残留 `.tmp-*` 临时文件。

- **返回**：文本（`{ "text": string }`），内容为任务状态 / 参数摘要 / 产物路径（完成时提示可用
  `![描述](URL)` 展示图片；交付过的副本单独列出）。

### 3.2 `imagen_batch`

- **描述**：按一组提示词批量出图（单次 1–8 条，适合文章配图、分镜与系列插画）。全部条目共享
  `presetId` / `width` / `height` / `steps` / `cfg`，逐条提交到同一串行队列，每条任务只出 1 张图。
  单条校验不通过或生成失败只影响该条；汇总给出成功产物路径与 URL、失败原因、未完成任务 `jobId`。
  需要风格参考时先用 `imagen_recipes` 检索模板，再把模板显式改写进各条 `prompt`（工具不会追加风格后缀）。
- **输入参数**（`additionalProperties: false`，必填 `items`）：

| 参数 | 类型 | 必填 | 说明 |
| :--- | :--- | :---: | :--- |
| `items` | array | 是 | 任务列表，1–`LIMITS.batch.maxItems`（8）条；每项 `{ prompt(必填), negativePrompt?, seed?, saveTo? }`，`additionalProperties: false` |
| `presetId` | string | 否 | 公共预设 id（枚举来自契约 `PRESETS` 剔除 `inpaintOnly` 专用重绘权重），默认 `sdxl-lightning` |
| `width` / `height` | integer | 否 | 公共宽高 256–3072，默认取预设；模型级范围与总像素上限同样生效 |
| `steps` | integer | 否 | 公共采样步数 1–60，默认取预设 |
| `cfg` | number | 否 | 公共 CFG 0–20，默认取预设 |
| `waitSeconds` | integer | 否 | **本次调用的总等待预算**（0–600，默认 90），不是每条任务的预算；预算用尽后返回未完成任务 `jobId`，任务仍在后台继续 |
| `references` | string[] | 否 | 可选：全部条目共用的模型原生参考图（1–`LIMITS.referenceImages.maxCount` 张，`outputs/` 内作品路径；仅 `supportsReference` 模型），适合同主角批量分镜；与单图 `reference` 互斥 |

- **行为**：条目数超过上限 → 整批拒绝、一条都不提交；`saveTo` 逐项走同一套交付校验（含软链接逃逸），
  非法或重复的条目只标记该条失败；`queue.submit` 抛异常也只影响该条。所有任务共享一个 deadline，
  按提交顺序串行等待，预算用尽即停止等待且**不取消**任务。
- **返回**：文本汇总，首行是「共 N 条，成功 X，失败 Y，未完成 Z」，随后逐条给出产物路径 / 尺寸 / seed / URL
  （成功）、`error.code: message`（失败）或 `jobId + 状态`（未完成），末尾给出用 `imagen_history` 轮询与
  `imagen_cancel` 取消的指引。

### 3.3 `imagen_recipes`

- **描述**：只读检索透明风格配方库，按关键词、风格分类、标签或 `presetId` 查找可读的提示词模板与适配模型。
  配方只返回可见文本（模板里用 `{subject}` 占位），不会替用户拼接任何样式后缀；无匹配时返回可执行的检索建议。
- **输入参数**（`additionalProperties: false`，全部可选）：

| 参数 | 类型 | 说明 |
| :--- | :--- | :--- |
| `keyword` | string | 风格关键词（如 `日系` / `赛博霓虹` / `极简海报`），多词用空格或逗号分隔，需全部命中 |
| `category` | string | 风格分类，枚举来自 `shared/recipes.js` 的 `RECIPE_CATEGORIES` |
| `presetId` | string | 按适配的模型预设过滤（枚举来自契约 `PRESETS`） |
| `tags` | array | 标签数组，需全部命中 |
| `limit` | integer | 返回条数 1–配方总数，默认 5 |

- **返回**：匹配配方的 `id` / 标题 / 分类 / 标签 / 适配预设 / 推荐比例 / 提示词模板（按目标模型的
  `promptStyle` 给出对应写法）/ 推荐负向词；无匹配时给出可执行的替代检索建议。

### 3.4 `imagen_session`

- **描述**：管理云端 GPU 会话（查询状态、主动开机、主动关机）。
- **输入参数**：`action`（必填，枚举 `start` / `stop` / `status`）、`presetId`（可选，枚举来自契约 `PRESETS`）。
- **返回**：会话状态摘要文本。

### 3.5 `imagen_history`

- **描述**：获取当前工作区最近生成的图片文件列表与参数信息。
- **输入参数**：`limit`（可选，1–30，默认 5）。
- **返回**：最近生成的条目文本（时间、预设、提示词摘要、图片路径）。

### 3.6 `imagen_cancel`

- **描述**：取消一个已提交的生图任务（排队任务立即出队失效；生成中任务合作式停止，当前这张出完后不再提交
  批内剩余张数，已出的图片仍保留）。
- **输入参数**（`additionalProperties: false`，必填 `jobId`）：

| 参数 | 类型 | 必填 | 说明 |
| :--- | :--- | :---: | :--- |
| `jobId` | string | 是 | 要取消的任务 ID（来自 `imagen_generate` 返回结果） |

- **返回**（按取消结果折叠成模型可读文本，与 `/api/job/cancel` 的 `disposition` 一一对应）：

| 场景 | 返回文本 |
| :--- | :--- |
| 任务不存在 | `未找到任务 <jobId>` |
| `dequeued` | `已取消任务 <jobId>（已从队列移除）` |
| `cooperative` | `已向任务 <jobId> 发送合作式取消请求：当前正在生成的单张完成后将停止，不再继续后续张数，已出图像仍保留` |
| `already-finished` | `任务 <jobId> 已处于终态（<status>），无需取消` |

### 3.7 `imagen_upscale`

- **描述**：把工作区 `outputs/` 里已有的一张作品高清放大 `UPSCALE.factor`（2）倍
  （Real-ESRGAN 轻量超分，不加载扩散模型、不占扩散显存）。只支持 PNG / JPEG，源图长边不超过
  `UPSCALE.maxInputEdge`（2048px）；输出作为该作品的派生子版本归档到 `outputs/`，
  可在 `imagen_history` 与版本树里看到（类型为「高清放大」）。
- **输入参数**（`additionalProperties: false`，必填 `path`）：

| 参数 | 类型 | 必填 | 说明 |
| :--- | :--- | :---: | :--- |
| `path` | string | 是 | 工作区相对的源图路径，必须是 `outputs/` 内的作品（如 `outputs/20260101-120000-j_1a2b3c4d/01.png`）；越界、不是可识别 PNG/JPEG 或长边超限时在提交前直接返回失败文本，不占用队列 |
| `waitSeconds` | integer | 否 | 最多等待多少秒（0–600，默认 90）；超时后任务仍在后台继续，可用返回的 `jobId` 配合 `imagen_history` / `imagen_cancel` |
| `saveTo` | string | 否 | 可选交付路径，规则与 `imagen_generate` 的 `saveTo` 相同（不允许绝对路径、`..`、`outputs/` 或 `.aigc-studio/`） |

- **返回**：与 `imagen_generate` 同形的任务摘要文本；高清放大任务的 `presetId` 为
  `realesrgan-x2plus`，`params.reference.sourcePath` 指向源图。
- **实现边界**：扩图暂不提供 Agent 工具——扩图画布需要像素级的等比缩放、内容框定位与纯绿画布合成，
  Host 保持零图像依赖（不引入 sharp / jimp）；扩图由用户在工作台舞台动作坞提交（见 §5.20）。

---

## 4. 模型基准与硬件实测数据

**实测环境**：Kaggle Nvidia Tesla T4（分配 2 块 T4，每卡可用显存 14.56 GiB，CUDA 12.x）与 Google Colab（Nvidia L4 / T4；Colab Pro 另有 A100 档）。
**数值以 `shared/contract.js` 的 `PRESETS` 为准**（`peakVramMb` 为实测峰值显存，`loadSeconds` 为首次加载耗时，
`steadySeconds` 为加载完成后的单张稳定耗时）。下表保留阶段十七七款蒸馏模型的历史基线，完整现行目录以 `models/*.json` 为准。

2026-12-03 新增 MOSS / Krea 的 RTX A6000 九维记录：1024²、BF16 + CPU offload，
分别为 30 步 / CFG 3 与 8 步 / CFG 0，九张推理中位数 66.86s / 50.99s。
该组测量单独记录于 [九维报告](archive/reports/KREA2_AND_MOSS_IMAGE_9DIM_20261203.md)，不混入旧 T4 / L4 性能表，
也不回填为跨设备的统一 `measured` 值或最低显存门槛。

`presets` 的公开视图随模型资产下发提示词与能力字段：`negativeHint`（该预设推荐的负向提示词，切换预设或把 CFG 抬到可用时自动回填模型负向层）、
`promptStyle`（`danbooru` / `natural` / `concise`，决定意图解析与润色时给模型的书写口径）、`qualityPrefix`（质量词前缀，无则为空串）、
`triggerWords`（作者声明的官方触发词数组，可选：必须在提示词开头书写，如 LUSTIFY 的 `score_9`；
缺省或空数组表示该模型没有激活 token。会进入 `/api/tags/search` 的「模型专属」直出，顺序按声明保序）、
`supportsImg2Img`（是否支持垫图重绘）、`supportsReference`（是否支持模型原生参考生图，与 `supportsImg2Img` 互斥、两种请求形状不同）
与 `supportsNegative`（管线是否真的消费 `negative_prompt`）。字段来源是 `models/*.json`。
负向词最终是否可用还要看 CFG 与推荐词，判定规则见 [`docs/MODEL_ASSET_SPEC.md`](MODEL_ASSET_SPEC.md) §2.3。

| 预设 ID | 基础模型与权重 | 默认尺寸（可选档位） | 步数 / CFG | 加载 / 单张耗时（实测环境） | 峰值显存 | 下载量 | 卡数 | 档位 | 算力来源 | 负向词 |
| :--- | :--- | :--- | :--- | :--- | ---: | ---: | ---: | :--- | :--- | :--- |
| **`sdxl-lightning`** *(默认)* | `stabilityai/stable-diffusion-xl-base-1.0` + `ByteDance/SDXL-Lightning` (4-step LoRA) | 1024（768 / 1024 / 1152） | 4 步 / 0 | 7.7s / 6.2s（Kaggle 2×T4） | 10347 MB | 6.78 GB | 1 | fast | Kaggle / Colab | 支持（默认隐藏） |
| **`sana-sprint-1.6b`** | `Efficient-Large-Model/Sana_Sprint_1.6B_1024px_diffusers`（1.6B 线性 DiT + Gemma-2-2B） | 1024（768 / 1024） | 2 步 / 4.5 | 35.2s / 4.07s（Colab L4） | 10329 MB | 9.07 GB | 1 | fast | Kaggle / Colab | 不支持 |
| **`z-image-turbo`** | `Tongyi-MAI/Z-Image-Turbo`（6B S3-DiT + Qwen3-4B） | 1024（768 / 1024 / 1152） | 9 步 / 0 | 131.7s / 30.66s（Colab L4，稳态中位数） | 12232 MB | 30.64 GB | 1 | fast | Colab / 私有 Worker / Salad | 不支持 |
| **`qwen-image-2.1`** | `Qwen/Qwen-Image-2.1-Turbo`（7B DiT + Qwen3-VL-8B） | 1024（768 / 1024） | 8 步 / 1 | 95.9s / 43.68s（Colab L4，稳态中位数） | 16764 MB | 30.26 GB | 1 | fast | Colab / 私有 Worker / Salad | 支持（CFG > 1 时生效，默认隐藏） |
| **`flux2-klein-4b`** | `black-forest-labs/FLUX.2-klein-4B` | 1024（768 / 1024） | 4 步 / 1.0 | 28.2s / 10.24s（Kaggle 2×T4） | 7929 MB | 16.0 GB | 2 | fast | Kaggle / Colab | 不支持 |
| **`flux2-klein-9b`** | `black-forest-labs/FLUX.2-klein-9B`（HF gated） | 1024（768 / 1024） | 4 步 / 1 | 98.9s / 130.87s（Colab L4） | 18107 MB | 34.7 GB | 1 | fast | Colab / 私有 Worker / Salad | 不支持 |
| **`anima-turbo-v1.1`** | `circlestone-labs/Anima`（2B DiT + Qwen3-0.6B） | 1024（768 / 1024 / 1152） | 10 步 / 1 | 102.7s / 21.56s（Colab T4） | 8469 MB | 5.25 GB | 1 | fast | Kaggle / Colab | 支持（`negativeHint` 为空，默认隐藏） |

> **算力来源列**：`providers` 缺省的预设（`sdxl-lightning`、`sana-sprint-1.6b`、`flux2-klein-4b`、`anima-turbo-v1.1`）
> 未声明来源限制的模型在全部已知来源上都可用；声明 `providers: ["colab", "private-worker", "salad"]` 的三款
> （`z-image-turbo`、`qwen-image-2.1`、`flux2-klein-9b`）可切到 Colab / 私有 Worker / SaladCloud 运行。
> 当前算力来源不匹配时，客户端模型卡置灰并标「仅 Colab / 私有 Worker / SaladCloud」，生成前置预检与
> `JobQueue.submit` 的 `providerGateOf` 双重拦截（`invalid_request`，不占队列、不静默换模型）。

> **负向词列**：「支持」表示默认配置下「排除项」可见；「支持（默认隐藏）」表示模型有负向词能力，但默认 CFG（0 或等于推荐值）
> 与推荐词条件下不展示，用户抬高 CFG 后出现；「不支持」表示管线 `__call__` 没有 `negative_prompt` 参数
> （`sana-sprint`、`zimage`、`flux2` 家族），传了也会被丢弃。`qwen-image-2.1` 走 `true_cfg_scale`，
> 仅当 CFG > 1.0 时远端才传递负向词。

> **双卡说明**：`flux2-klein-4b` 的 pipeline 使用 `deviceMap: "balanced"`，Kernel 申请 2×T4 时按 `gpus: 2` 下发；
> 其余预设单卡即可。
>
> **`flux2-klein-4b` 下载口径**：仓库根目录另有一份 7.75 GB 的单文件权重副本与示意图片，组件白名单
> （`pipeline.allowPatterns`）只取 `model_index.json` 与 `scheduler` / `text_encoder` / `tokenizer` /
> `transformer` / `vae` 目录，规划下载量 16.0 GB、`measured.downloadGb` 待新版白名单冷启动真机重测后回填。
> 该模型同时支持模型原生参考生图（`supportsReference`，`references` 1~2 张）与 `outpaint` 引擎（Outpaint LoRA），
> 耗时与「弱参考」定位见 §2.2「模型原生参考图」；`flux2-klein-9b` 同样 `supportsReference = true`，仅 Colab 可用。
>
> **首张生成延迟说明**：远端服务支持在 Kernel 启动时预载模型（`preload`）；但首次推理仍需建立 CUDA Context
> 与内存池，耗时高于 `steadySeconds`，从第二张开始进入稳定速度。

**切模型缓存清理（20GB 磁盘）**：Kaggle 免费容器磁盘约 20 GiB，权重通过 HuggingFace 缓存目录落盘，不会随切模型
自动释放。远端在加载新模型前按以下顺序处理，避免连续切换大模型时爆盘：

1. `release_pipeline()` 释放旧 pipeline，并 `gc.collect()` + `torch.cuda.empty_cache()`；
2. 按目标 pipeline 的全部依赖仓库（`base` / `vae` / `text_encoder` / `tokenizer` / `lora` / `refiner` 等）
   加 `local_models` 预挂载仓库构建不可删除的 keep_set；
3. 磁盘余量按 `hf_hub_cache_dir()` 所在盘测量（不是只看 `/kaggle/working`）；
4. 不足时把缓存目录下 `models--*` 按最近修改时间从旧到新逐出（跳过 keep_set 与预挂载目录），
   每次删除后重新测量，空间足够即停；日志逐条记录 `[cache] evicted <repo> freed=<X>GiB`；
5. 清完仍不足则抛 `load_failed`，文案写明「磁盘空间不足：需 X GiB / 可用 Y GiB」。

排障与真机验证方法见 [`docs/TROUBLESHOOTING.md`](TROUBLESHOOTING.md) 的「已知良好版本参考（LKGR）」章节。

> **实测环境说明（2026-11-13，2×Tesla T4）**：当前 Kaggle 镜像的 HF 缓存挂载在根卷 `/`
> （`[cache]` 探针实测约 966.6 GiB 可用），不在约 19.5 GiB 的 `/kaggle/working` 上；同一会话内
> 连续切换三种架构模型（合计约 27 GB 权重）未触发逐出、磁盘未爆。逐出逻辑是**小容量镜像 /
> 未来镜像变更时的兜底**，判断依据始终是缓存目录自己所在盘的余量，而不是写死 `/kaggle/working`。

---

## 5. 工作台交互与界面规范 (Studio UI Specification)

### 5.1 术语规范（去 AI 自嗨词汇）

界面与交互文案统一采用直观、平实的技术词汇，严禁生造花哨概念：

| 模块 / 概念 | 废弃旧词（AI 味 / 过于花哨） | 标准新词（平实、专业、直接） | 适用场景说明 |
| :--- | :--- | :--- | :--- |
| **主画面预览** | 焦点舞台 (`Focus Stage`) | **画面预览** (`Preview Stage`) | 用户审视大图的视觉主区域 |
| **最近生成栏** | 胶卷 / 胶卷坞 (`Filmstrip`) | **最近生成** (`Recent`) | 底部展示最近批次缩略图 |
| **顶部视图标签** | 工坊 (`Studio`) | **创作** (`Generate`) | 顶栏主创作工作区入口 |
| **历史产物视图** | 资产画廊 (`Asset Gallery`) | **作品画廊** (`Gallery`) | 本地历史生成资产管理 |
| **随机数生成** | 换种子抽卡 (`Reroll`) | **生成变体** (`New Variant`) | 换随机 seed 生成新图 |
| **参数复用** | 以此图微调 (`Iterate`) | **带回参数** (`Recall`) | 将历史图片的完整参数回填表单 |
| **出图模型** | 风格胶囊 (`Capsule`) / 风格预设 (`Style`) | **模型预设** (`Model preset`) | 顶栏模型选择卡里的出图模型及其推荐参数；画风由提示词内容与模型本身表达，0.10.0 起不再有静态风格选择器 |
| **算力状态** | 算力胶囊 (`Compute Pill`) | **GPU 状态** (`GPU Status`) | 顶栏远端算力状态指示条 |
| **额度展示** | 免费额度 (`Free Quota`) | **Kaggle 剩余算力** (`Kaggle Quota`) | 明确指出算力来源与属性 |

### 5.2 布局结构规范

工作台采用桌面优先的**单轨创作面板 + 居中画面自适应预览**布局：
1. **单轨面板 (320px 恒定)**：固定在左侧，自上而下为：提示词（输入框 / 英译与润色 / 英文软提示；灵感示例仅在提示词为空时出现，润色建议可收起）；参考图 / 底图槽（按模型能力使用原生多图参考或单图整图重绘；单图模式挂图后显示 `strength`）；人物姿势 / 结构控制；画面设置（出图宽高由当前算力与任务能力决定）；高级设置（默认折叠：可用时的排除项 + 步数 / 引导强度 / 随机种子，折叠态标题右侧显示读数摘要）；页脚（生成张数 1~4 → 立即生成 → 规格摘要）。
2. **顶部生图流水线 (约 40px 高)**：顶栏下方一条节点条，只在有等待时出现；等待超过 1.5 秒淡入（高度与透明度约 200ms 过渡）。左侧固定五节点「推送内核 → Kaggle 排队 → 建立隧道 → 准备模型 → 生成」，右侧「另有 K 个排队 · 已等待 mm:ss」。节点映射、生命周期与异常态见 §5.13。
3. **画面预览区 (自适应填充)**：大图按比例 contain 居中渲染，图下配操作胶囊（带回参数、生成变体、复制绝对路径、在文件夹中打开）。
4. **最近生成栏 (底部常驻)**：横向滚动展示待执行任务与最近批次缩略图（62×62、12px 圆角），支持快速点选切图。队列串行执行，但待执行任务可能不止一个：每个任务各占一张卡，按真实执行顺序从左到右排列——进行中的卡带一份显影扫描光与已用时间，排队中的卡只写位次与已排队时长。
5. **画廊卡片墙 (独立全宽视图)**：5 列自然高度卡片墙，不裁切图片，按时间线分段，支持搜索、模型筛选、批量管理与单张删除（卡片悬停「删除」→「确认删除」两步，删除失败保留确认态可重试）。

### 5.3 悬浮提示 (Tooltip) 部署明细

主界面保持极简，运作原理、生效约束与警示一律收敛于悬浮提示：

| 字段 / 区域 | 界面展示标签 | 悬浮图标 | 悬浮提示完整内容 (Tooltip Content) |
| :--- | :--- | :---: | :--- |
| **排除项** | 排除项 | `(ℹ)` | 画面中不希望出现的元素。仅在所选模型支持负向词且引导强度 (CFG) > 0 时可用；默认 4 步极速模型的 CFG 为 0，不适用排除项。 |
| **采样步数** | 采样步数 | `(ℹ)` | 模型迭代去噪的步数。SDXL Lightning 推荐 4~8 步，SDXL Base 推荐 25~30 步。 |
| **引导强度** | 引导强度 (CFG) | `(ℹ)` | 数值越高越贴合提示词，过高可能产生色彩失真。默认推荐 1.5~7.0。 |
| **Kaggle 账号** | 账号 | `(!)` | Kaggle 账号必须完成手机号绑定。未绑定的账号会被平台静默降级为 CPU，无法出图。 |
| **云端状态** | 云端就绪 / 正在准备模型 / 正在排队等 GPU | `(ℹ)` | 状态胶囊与生图流水线共用阶段文案：推送内核 → Kaggle 排队 → 建立隧道 → 准备模型 → 生成 → 出图完成；超过 3 分钟提示排队变慢，默认 10 分钟排队硬超时。RUNNING 后独立给 8 分钟启动预算（阈值非平台保证，可配置）。重试/恢复保留遥测原始启动计时，等待超时使用本轮恢复窗口。未配置 Kaggle/Colab 凭据时，执行入口先打开授权设置。 |
| **空闲休眠** | 闲置休眠阈值 | `(ℹ)` | 云端实例默认闲置 30 分钟自动关机，以节省你的每周 30 小时免费 GPU 额度。 |
| **提示词输入** | 提示词 | `(ℹ)` | 请尽量用英文：九个预设都按英文提示词训练，中文提示词容易偏离预期。输入含中文时会给一条软提示（不拦截生成）。建议包含主体、光影、构图与画风。 |

> 上表按默认算力来源（Kaggle）记录。切到 Colab 时，账号行改为「Google / Colab 授权」，配额行改为 CCU 余额 / 耗速，阶段文案改为「申请实例 → 启动运行时 → 建立隧道 → 准备模型 → 生成」，悬浮提示不再提手机号绑定、每周额度与 Kaggle 网页停 Kernel。

### 5.4 启发式灵感与模块化分层润色

1. **灵感示例**：仅在提示词为空时显示 5 个预置启发式场景卡（科幻街景、人像摄影、东方意境、3D 萌系、微距自然），点击直接填入；提示词非空时整块隐藏，不再长期占据首屏高度。
2. **结构化维度润色**：调用「润色」时按光影 / 材质 / 构图 / 氛围四个维度返回可点选追加的英文短语，界面显示对应语言的短标签；点击追加到提示词末尾、再次点击撤销，不强制替换原文本。润色区头部提供「收起 / 展开」（默认展开）；模型不可用时回退为同结构的通用建议并明确标注。
3. **模型配方对齐**：润色提示词按当前模型资产的书写配方、质量词前缀、速度档位与负向词能力生成，并要求避开原文已覆盖的维度；不再维护独立的硬编码模型名单。

### 5.5 第二批交互补充（取消 / 分页 / 英译 / 尺寸 / 日志诊断）

1. **任务取消**：最近生成栏的每张暗房卡（`queued` / `waiting-session` / `running`）带「取消」按钮；取消请求发出后按钮显示「正在停止…」并禁用，避免重复提交。`running` 任务为合作式停止，文案不得写成「已取消」直到任务真正进入 `cancelled` 终态。
2. **历史分页**：画廊底部在 `hasMore=true` 时显示「加载更多」（一次性追加下一页并去重），加载完显示「已加载全部作品」；加载失败保留已加载内容，不清空列表。
3. **一键转英文**：提示词输入框下方提供「转为英文」次级动作（与「润色」并列，不抢占底部生成按钮的实心样式）。只有服务端 `source="model"` 且返回非空译文时才替换表单内容；`source="local"` 必须提示「模型不可用，未能翻译」，不得把原文当作译文。
4. **画面尺寸**：「画面设置」在文生图时按「画幅比例 → 分辨率档位（长边）→ 自定义宽高」组织（0.10.0 起，详见 §5.11）；有参考图时只说明出图尺寸跟随参考图。比例高亮按约分后的长宽比匹配，自定义宽高只改对应一边、宽高互不联动。
5. **日志与诊断**：运行日志抽屉缺省展示远端日志，可手动切换到 Host 日志；远端日志为空且 Host 有内容时自动兜底并给出「已切换到 Host 本地日志」的来源说明。会话 / 网络 / 生成 / 通用 / 授权五类指引卡提供「查看日志」与「复制诊断信息」两个次级动作（普通 `ofs-chip`，不占用主操作的实心样式），复制的诊断文本包含脱敏环境指纹与阶段耗时，不含 token、代理 URL、绝对路径与提示词正文。

### 5.6 第三批交互补充（运行设置 / 新手卡点 / 空闲倒计时）

1. **运行设置入口**：顶栏「GPU 状态」弹层底部与日志入口旁各有一个「运行设置」按钮，打开右侧抽屉（与运行日志抽屉同一套焦点陷阱 / `Esc` 关闭 / 关闭归还焦点行为）。抽屉分三段：常规运行（空闲自动关机快捷档位 15/30/60/120 分钟 + 自定义、GPU 加速器）、模型下载与限流防护（HuggingFace Token，已配置时提示「留空保持不变」并提供「清除 Token」）、高级（默认折叠：预挂载 Kaggle Dataset、本地模型目录映射、pip 依赖约束）。高级项支持多行编辑与行级错误提示，非法行禁止保存并标出行号。
2. **设置生效提示**：当前云端实例运行中时，抽屉顶部展示温和提示「当前云端实例已运行，修改将在下次唤醒时生效」，不阻断编辑与保存。
3. **空闲倒计时**：顶栏 GPU 状态弹层在会话就绪时展示「已空闲 X 分钟 / 满 Y 分钟自动关机」，数据来自会话快照的 `idleSeconds` 与 `idleTimeoutSec`；远端未上报时不显示该行（不展示 0 或猜测值）。
4. **新手卡点加固**：
   - `cli_missing` 卡除「复制安装命令」外，明确提示 Windows 用户：安装后若仍提示找不到命令，请确认 Python Scripts 目录已加入系统 PATH 并重启 AIGC Studio。
   - `auth_required` 卡明确 `kaggle auth login` 会把 OAuth 凭据写入 `%USERPROFILE%\.kaggle\credentials.json`
     （含 `refresh_token`，过期可自动续期），同时说明网页端生成的 `%USERPROFILE%\.kaggle\access_token`
     与旧版 `%USERPROFILE%\.kaggle\kaggle.json` 仍然兼容，并提供打开 Kaggle 账户设置获取 API Token 的按钮。
   - `gpu_unavailable` 使用独立卡片（不复用「生成失败，重试一次」），主操作是打开 Kaggle 账户设置完成手机号验证，次级可重新唤醒云端。

### 5.7 第四批交互补充（确认卡行内微调 / 折叠记忆 / 凭据指引）

1. **意图确认卡行内微调**：对话模式生成的确认卡上，英文提示词与排除项都是可直接编辑的文本域（分别受
   `LIMITS.prompt.maxChars` / `LIMITS.negativePrompt.maxChars` 限制）；改完直接点「按此生成」，按卡片当前
   内容提交（不再合并任何风格后缀；负向词是否提交由当前模型 / CFG 是否真的可用决定），不必为改几个词重新发起对话。
   提示词被清空时「按此生成」禁用；卡片上的排除项清空后提交即真的不带负向词。0.10.0 起生成张数也可在卡上直接调整（见 §5.11）。
2. **高级设置折叠记忆**：表单「高级设置」折叠区默认收起，展开/收起状态通过 `/api/ui-state`
   持久化（见 §2.5），下次打开工作台沿用；读取失败静默回落默认收起，不弹错误提示。界面状态不进
   `/state` 快照，也不参与出图参数。
3. **凭据指引三口径**：`auth_required` 卡与 `/probe` 的说明使用同一口径——`kaggle auth login` 写入
   OAuth 凭据（`credentials.json`，含 `refresh_token` 自动续期）；网页端生成的 API Token 可保存为
   `access_token`；旧版 CLI 的 `kaggle.json` 仍兼容。三个路径都由客户端常量提供，文案里不写死反斜杠。

### 5.8 第五批交互补充（直连开关 / 内置 OAuth 登录）

1. **Kaggle 访问方式开关**：运行设置抽屉「高级」区「Kaggle 访问方式」：`direct`（直连 Kaggle + 内置 OAuth，
   **自本版起为默认**）与 `cli`（调用本机 kaggle CLI，兼容退路）。直连模式提示无需安装 kaggle CLI、登录凭据
   写入 `%USERPROFILE%\.kaggle\credentials.json`；改动在下次唤醒 / 探测时生效，可随时切回 CLI。
   设置文件带 `schema` 版本：v1 里存的 `cli` 视为当时的默认值，升级时丢弃一次；之后手动切回 `cli` 会以
   `schema=2` 落盘并被保留。
2. **内置 OAuth 登录**：直连模式下 `cli_missing` / `auth_required` 指引卡主操作改为「在浏览器中登录 Kaggle」：
   点击后显示「正在等待浏览器完成授权…」与「取消」；无法打开浏览器时切换为 manual 模式，展示可复制的
   授权链接与授权码输入框。成功后轻提示并自动重跑环境探测；失败给出可读原因可重试；整段流程受
   `KAGGLE_LOGIN.timeoutMs` 约束。
3. **直连模式展示**：顶栏/探测行的「CLI」字样改按当前传输方式显示「直连」；直连模式下不再出现
   `cli_missing`（提示安装 CLI）的指引卡，登录问题统一走 `auth_required` + 登录主操作。
4. **兼容与降级**：旧宿主没有 `kaggleTransport` / 登录接口时按 CLI 模式渲染，不弹错误；直连请求失败
   （401 / 网络）按鉴权失败与网络错误分别归类，token 不出现在界面错误详情与诊断文本里。

### 5.9 第六批交互补充（图生图 / 垫图重绘）

> **历史交互记录**：后续阶段将图生图入口迁至舞台；2026-12-13 又统一收回左栏参考图 / 底图槽。该节旧入口、显隐和切换规则不再代表当前行为，按 §5.35 执行。

1. **参考图槽位**：文生图界面与改造前完全一致——当前模型支持垫图（`supportsImg2Img`）且还没有参考图时，
   左栏出现空槽位（普通模型一行轻量入口；专用局部重绘模型展示虚线框与「先选参考图 → 再涂抹蒙版」两步
   说明，二者都带「从作品画廊选择」按钮）；不支持垫图的模型整块隐藏。有参考图时槽位显示缩略图 + 文件名
   + 「移除」，下方是「重绘强度」滑块（契约 `LIMITS.strength`，0.2~0.9、步长 0.05，默认 0.6；
   带蒙版时上限放宽到 `inpaintMax` 1.0）；支持局部重绘的模型再补蒙版覆盖率读数与「继续涂抹 / 清空蒙版」。
   见 §5.16。
2. **能力边界**：首期只有 SDXL 家族（模型资产 `supportsImg2Img = true`）支持垫图；当前预设不支持时，
   参考图槽位与强度滑块整块置灰并提示「当前模型不支持垫图重绘」，点生成会被**拦下**（提示先切换模型或
   移除参考图，不发请求、也不静默丢弃参考图）。`flux2` / `anima` 预设保持仅文生图。
3. **画廊一键带入**：作品画廊卡片与大图预览新增「以此图重绘」：把该作品设为参考图、切回「创作」视图；
   若当前预设不支持垫图，自动切到支持的预设（优先 `sdxl-lightning`）并轻提示预设名。「带回参数 /
   生成变体」行为不变。
4. **连续迭代**：提交成功后参考图保留在表单里，便于对同一张图连续重绘；用户点「移除」才回到纯文生图。
   参考图与强度随任务参数记录进产物 `meta.json`（`sourceImage` / `strength`），历史回看可知道出处。

### 5.10 第七批交互补充（画面尺寸收口）

> 0.10.0 起「画面设置」的结构再次调整（画幅比例 → 分辨率档位 → 自定义宽高折叠，见 §5.11），
> 本节保留输入与校验层面的规则，这些规则仍然生效。

1. **宽高编辑草稿**：宽 / 高输入框的编辑过程只维护本地草稿，失焦或按 `Enter` 才归一化写回表单；清空或纯空白
   失焦时恢复修改前的合法值（例如 `800`），不会因 `Number('') === 0` 静默跳成契约下限 `256`。输入有效数字
   但越界或未按当前模型 `sizeRange.step` 对齐时，按模型边界与总像素面积归一化。
2. **比例高亮语义**：比例高亮按归一化宽高比匹配（`ratioIdOf()`），不再要求像素精确相等——在 `1:1` 比例下点档位
   `768` / `1152` 同样高亮 `1:1`，`800 × 600` 高亮 `4:3`；比例高亮始终是当前尺寸的匹配反馈。
3. **文案与边界单一来源**：自定义宽高由 `shared/generation-size.js` 把全局、模型与云端边界求交后驱动；窄屏下
   「宽 × 高」保持单行不溢出。
4. **尺寸控件收口**：宽高输入与档位选择都在「画面设置」内，不再出现在「高级设置」；「高级设置」只保留采样参数
   （步数 / 引导强度 / 随机种子）与当前模型可用时的排除项。

### 5.11 第八批交互补充（参数面板减法与助手升级，0.10.0）

**参数面板**

1. **删除静态风格预设**：移除 5 个风格试印条、`StylePlate`、`toggleStyle` 与提交时的风格后缀 / 风格负向层拼接；
   风格由提示词内容与模型本身表达。
2. **排除项按真实能力显隐**：界面与提交共用 `shared/models-guide.js` 的 `negativePromptActive(preset, cfg)`。
   默认 `CFG=0` 的极速模型与不支持负向词的 `flux2-klein-4b` 默认不显示排除项；抬高 CFG 后出现，回到默认后再隐藏。
   隐藏时不渲染、不提交，避免「填了但后端忽略」；首次把 CFG 从不可用抬到可用且模型推荐词非空时，自动补上推荐负向词。
3. **画面设置与参考图互斥**：有参考图时不再渲染比例 / 档位 / 宽高控件，只在标题右侧显示尺寸读数，并在正文说明
   「出图尺寸跟随参考图 {size}」；没有宽高信息时显示「出图尺寸跟随参考图」。文生图时结构为：8 个画幅比例 →
   独立清晰度档位（1K / 1.5K / 2K，按目标面积、当前画幅、模型 `executionSizeRange` / `recommendedMaxPixels` 实时换算）→
   「自定义宽高」折叠（草稿 + 失焦 / 回车提交）。未通过模型推荐面积或执行边界验证的档位禁用，并在控件下方给出可读原因。
   OpenAI、fal.ai 与 SiliconFlow 固定枚举模型逐个展示其实际支持的固定尺寸（同一比例可保留多个官方尺寸），隐藏无意义的档位和自由宽高；入队参数先规范化到真实输出尺寸，同时在任务参数里保留 `requestedWidth` / `requestedHeight` / `requestedRatioId` / `sizeTierId`，供历史回填和重试恢复用户原始选择。

   本机 GPU 在 `>1.2MP` 首次请求时串行重启 `sd-server` 并启用文本编码器 CPU 执行；远端 Diffusers 同时启用幂等 VAE tiling/slicing。多图仍按 batch=1 逐张执行，高分图片之间释放 CUDA 分配器缓存。
4. **生成张数提权**：生成张数 1~4 改为页脚左侧带「张数」标签的分段选择器；立即生成按钮下方常驻规格摘要
   「`1024 × 1024 · 1:1 · 2 张`」，有参考图时补「参考图」，提示词为空时显示「先写画面描述」。
5. **高级设置自解释**：折叠态标题右侧显示读数摘要（如「4 步 · CFG 0 · 随机种子」）；随机种子输入框旁提供
   「恢复随机」；排除项行仅在可用时出现在高级设置内。
6. **灵感与润色**：灵感示例仅在提示词为空时出现；润色建议可收起 / 展开（默认展开），追加与撤销行为不变。

**创作助手**

7. **模型知识单一来源**：新增 `shared/models-guide.js`，把 `models/*.json` 的模型事实整理成提示词配方、负向词能力判断
   与模型用法摘要；`server/intent.js`、`server/enhance.js`、`server/tools.js` 与客户端共用，不再各自手写模型名单。
8. **三段式提示词**：system prompt 按「身份与使命 → 模型手册（当前模型 + 全库概要）→ 组织与沟通策略（软性引导）」组织；
   负向词写法、模型建议与澄清都由软性策略表达，不做硬分支规则。
9. **意图确认卡**：结构为标题「生成确认」→ 中文摘要（与提示词不同时才显示）→ 编辑提示 → 英文提示词文本域 → 比例 →
   模型建议弱提示（「更合适的模型：{model}（{reason}）」）→ 排除项（仅 `negativePromptActive` 为 true 时）→
   生成张数分段（默认 1 张）→「沿用上张构图（锁定种子）」（默认关闭，没有可复用的上张种子时禁用）→
   「按此生成」主按钮 + 「带入参数面板」次级动作。提示词 / 排除项 / 张数可直接编辑，提示词清空时按钮禁用。
10. **带入参数面板**：把确认卡的提示词、比例对应宽高、生成张数与可用时的排除项写进表单，切到「参数表单」并轻提示；
    提示词为空时不做改动、不切换。
11. **通用澄清卡**：`clarify` 非空时显示「想先确认一下」+ 问题 + 2~4 个选项 +「先按当前设置」。点选项 = 追加一条
    用户消息并以该卡草稿提示词走多轮重新解析（旧卡被新结果替换）；点「先按当前设置」= 只清掉澄清、还原成确认卡，
    不自动提交。
12. **多轮上下文与种子**：解析请求携带当前 `cfg` 与最近对话 `history`（只取用户原话与意图卡上的英文提示词，
    任务 / 错误气泡不进上下文）；Host 裁剪后作为多轮消息送入模型，`history` 非空时优先于 `previousPrompt`。
    确认卡默认随机种子，只有显式勾选「沿用上张构图」且表单未手填种子时才沿用上一张，避免跨主题对话构图僵化。
13. **空态示例**：点击灵感示例只填入对话草稿，不改动参数表单。
14. **方案选项卡（2026-12-03）**：问题下方提供 2～4 个整行可点击的方案，标题和说明并列呈现取舍，可用「推荐」文字标记一项。点选即续聊并显示「已选择」记录；「我有别的想法」聚焦现有输入框，保留草稿，发送自由回复后收起旧选项。两类入口均支持键盘，点击区域至少 44px；与同轮图片和图片操作共存，保持中英文与浅深主题同构。数据和状态规则见 §2.7 的 `decision` 事件。

### 5.12 第九批交互补充（排队分级与换新实例重排，0.12.0）

Kaggle 免费 GPU 的排队时长不可控：本机历史日志里 6 次正常会话从推送完成到隧道会合约 14–22 秒（样本仅 6 次、
集中在一个账号的几天内，只用于挑阈值，不代表平台保证），但偶发队列条目卡住（45 分钟仍 `QUEUED`），重新推送
一个 Kernel 往往几十秒就能拿到 GPU（同样受平台负载影响，不是保证）。界面据此把「继续等待」与「重排」拆成清晰的三层，不再让用户干等到
45 分钟才发现可能卡住。阈值只影响提示时机，重排永远是用户主动选择，不会自动执行。

1. **排队比平时久（3 分钟软提示）**：流水线排队节点转琥珀并标「比平时久」（悬停说明仍是「排队比平时久（多数会话几十秒内就能启动）」），
   胶囊标签与色调不变，不弹卡、不打断操作。阈值取契约 `TIMEOUTS.queueSlowMs`（默认 3 分钟，插件配置
   `queueSlowMinutes` 可覆盖）。
2. **排队卡住横幅（10 分钟档）**：顶部出现非错误态横幅「排队超过 {N} 分钟还没拿到 GPU」，说明里给出判断依据，
   动作只有两个：主操作「换新实例重排」（`forceNew + replace`：Host 删除旧 Kernel 后推新 Kernel）与
   「继续等待」（只收起横幅，不改变会话）。同一轮排队只弹一次，重排后换了 `startedAt` 才会再次触发。
   阈值取 `TIMEOUTS.queueStalledMs`（默认 10 分钟，配置 `queueStalledMinutes`）。
3. **10 分钟硬超时卡收敛**：`queue_timeout` 错误卡的「继续等待当前队列」「打开 Kaggle Kernel」两个动作删除，
   只保留主操作「换新实例重排」、次级「查看日志」与关闭；文案改为确定表述，不再出现「该 Kernel 可能仍在
   队列中」这类不确定提示，也不再要求用户去 Kaggle 网页手动停止旧任务（Host 会自动清理）。
4. **换新实例重排不打断排队任务**：重排只替换远端会话，本地 `waiting-session` / `queued` 任务继续等待新会话，
   不会被标记为 `stopped`；新旧会话切换期间进度条按新 `startedAt` 重新计时。
5. **旧 Kernel 自动清理**：排队超时、隧道握手超时、排队中主动关机与重排都会 best-effort 删除旧 Kernel；
   远端 daemon 的 `claim_timeout_sec`（默认 600 秒）在删除失败时兜底，避免孤儿 Kernel 空转到 30 分钟才释放配额。

### 5.13 生图流水线节点展示

顶栏下方的生图流水线只在有等待时出现，用固定五节点说明当前走到哪一步；不显示百分比，也不显示每阶段耗时。

**节点与数据映射**

| 节点 | 数据来源 | Colab 文案 |
| :--- | :--- | :--- |
| 推送内核 | `session.phase = push` | 申请实例 |
| Kaggle 排队 | `session.phase = queue` | 启动运行时 |
| 建立隧道 | `session.phase = tunnel` | 同左 |
| 准备模型 | `session.phase = warm` | 同左 |
| 生成 | `job.stageCode = running`，节点文字带「第 N/M 张」 | 同左 |

- 会话已就绪时前四节点折叠成一个起点「云端已就绪」，流水线只保留「云端已就绪 → 生成」。
- 只映射真实可观测的阶段；宿主没有每阶段时间戳与采样步进，界面不显示百分比、不显示每阶段耗时。
- 文案按算力来源取：字典基础键写 Kaggle 口径，`<key>.colab` 为 Colab 变体，缺变体时回落基础键
  （`web/logic/status.js` 的 `providerText`）。Colab 没有排队，`phase = queue` 是启动远端运行时；
  会话自带 `provider` 时以会话为准，设置里刚切换来源但旧会话仍在另一家时不会串档。

1. **生命周期**：有等待时出现，提供「另有 K 个排队」与总已等待；计时只在申请 GPU 阶段（推送 / 排队）从会话开始时刻算，有任务时从任务提交时刻算；连接与准备模型阶段没有可信起点，不显示计时（重连沿用旧会话开始时间，读数会虚高）。完成时最后节点点亮「出图完成」，停约 1.2 秒后整条淡出（宿主 2 秒轮询，实际可见约 1.2~3.2 秒）；取消直接淡出；失败停在失败节点并保持可见，直到开始下一次生成 / 关闭云端 / 收起指引提示。手动关闭云端只显示一行「正在关闭云端…」，不画节点。
2. **异常与升级**：失败节点红色；排队卡住时排队节点转琥珀并标「比平时久」。10 分钟排队卡与异常指引卡仍作为第二行横幅出现，动作留在横幅上。
3. **横幅配色**：横幅与流水线、创作面板使用同一套中性卡片材质；语义色只出现在左缘 2px 窄条（等待 = 琥珀、错误 = 红）与流水线小圆点上，不再使用整块琥珀 / 红底；主操作用墨黑实心胶囊。
4. **窄屏（≤820px）**：只保留当前节点文字，其余节点收成圆点；队列胶囊信息并入这一行。
5. **无障碍**：阶段切换时用 `role="status"` + `aria-live="polite"` 播报一次；每秒走字的计时与舞台胶囊不重复播报。

### 5.14 第十批交互补充（工作台双向同步与创作流转，0.12.0）

> 设计依据：[STUDIO_SYNC_AND_ITERATION_DESIGN.md](archive/completed-plans/STUDIO_SYNC_AND_ITERATION_DESIGN.md)。

1. **「新建对话」取代「清空对话」**：助手面板底部按钮语义是「开一个新上下文」，不是删记录。点击后清空线程与输入草稿；正在解析意图时点击，旧请求返回会被线程代次守卫整条丢弃，不会写进新上下文。
2. **表单提交同步进助手但不出现在模型上下文里**：从参数面板点生成后，助手线程出现一张参数同步卡（模型、比例与像素、张数、是否含参考图、种子策略，用胶囊呈现），与普通用户气泡在结构上区分；点击生成变体 / 重试来源的卡片各有标题。这类记录带 `kind='form'`，`intentHistory()` 会跳过，**不进入**发给意图模型的多轮上下文——在表单里顺手跑一张别的题材不会带偏后续对话。
3. **胶卷点击自动回填参数（仅创作视图）**：底部胶卷缩略图点击时，除了切换画面预览，还会把该作品参数回填进左侧表单（提示词、排除项、宽高、步数、CFG、预设，并保留原图的 Seed；作品没有有效 Seed 时恢复随机），同时清掉上一轮残留的参考图。画廊（Gallery）保持纯浏览心智，不改写表单。
4. **草稿保护**：表单与「干净基准快照」逐字段比较判断是否有未提交的手动修改（改回原样会重新变干净）。有草稿时点胶卷仍然切预览，但保留左侧草稿并提示「已保留当前草稿」；要从作品参数覆盖草稿，仍用大图上的「带回参数」。
5. **「版本微调」与「新建创作」边界**：回填后参数面板顶部显示「正在微调：<作品提示词>」并常驻「新建创作」按钮。新建创作只清掉绑定到上一张作品的状态（提示词、参考图、固定 Seed、微调来源与脏状态），排除项回到当前 CFG 下的预设推荐值；当前模型预设与画幅尺寸保留，避免每次重置都被打回默认。
6. **测试**：纯逻辑 `web/logic/form.js`（`formSnapshotOf` / `isFormDirty` / `newCreationPatch`）与 `web/logic/generate.js` 的 `formSummaryOf`、`iteratePatch` 增强；`check-client-logic` 71 项、`check-client-render` 86 项覆盖代次守卫、上下文隔离、草稿保护与新建创作边界。

### 5.15 第十一批交互补充（画布局部重绘 Inpaint，0.12.0）

> 设计依据：[AGENT_BATCH_AND_INPAINT_PLAN.md](archive/completed-plans/AGENT_BATCH_AND_INPAINT_PLAN.md) §三。

1. **入口与能力门控**：用「以此图重绘」挂上参考图后，画面预览出现「局部涂抹」；只有当前预设
   `supportsInpaint = true`（首期 SDXL 家族）才渲染入口，不支持的模型隐藏入口并说明原因。切到不支持
   的模型时**保留已画的蒙版**并提示会保留，切回支持的模型可继续用，不静默丢弃。
2. **涂抹层**：透明 canvas 蒙版叠在参考图上（screen 混合显示白色笔迹），画布按参考图比例缩放（长边
   1024，避免几 MB 的蒙版）；工具栏提供画笔大小（8~96，步长 4）、橡皮擦、清空蒙版、反选区域与完成。
   指针 / 触控用 Pointer Events + pointer capture，键盘用方向键移动、Space/Enter 落笔、Esc 完成，工具
   热区 ≥44px。
3. **导出与提交**：每笔结束把画布导出为黑底白字 PNG（`canvas.toDataURL()`），剥掉 data URL 前缀后写入
   表单 `reference.mask = { data, coverage, digest }`；提交体为 `reference.mask`（裸 base64，≤
   `LIMITS.mask.maxBytes`）。未涂抹 / 涂抹面积低于最小有效比例（0.05%）时**不出现** `mask` 字段，请求体
   与纯图生图逐字一致。
4. **清理语义**：换参考图、移除参考图、胶卷回填、新建创作都会清掉蒙版（`reference` 整块替换或置空）；
   生成变体 / 重试沿用当前参考图与蒙版；蒙版指纹纳入表单脏判定（`formSnapshotOf` 用 FNV-1a 指纹而不是
   把几 MB base64 拼进快照），画过一笔即视为有未提交修改，胶卷点击走草稿保护。
5. **降级**：当前数据里 `supportsInpaint = false` 的模型同时 `supportsImg2Img = false`，会被既有的
   「参考图与预设能力不匹配」拦下；若将来出现「支持垫图但不支持局部重绘」的模型，`buildBody` 不提交
   `mask`，界面提示会保留蒙版。
6. **测试**：`web/logic/mask.js` 纯逻辑（画笔 / 状态归一、画布比例、导出前置校验、指纹）与 `web/logic/preset.js`
   的 `supportsInpaint` 进 `check-client-logic`；`check-client-render` 覆盖入口按能力显隐、工具栏键盘 / 触控
   结构、导出后按 `reference.mask` 提交与清理入口。真机显存与画质验收见 ROADMAP 第十条。
7. **专用局部重绘预设（`sdxl-inpaint`，阶段十七已下线）**：9 通道 inpaint 专用权重，加载后即为局部重绘管线
   （不走 `from_pipe`）。它是 `inpaintOnly` 预设：只能带参考图 + 蒙版使用，缺任一项时生成按钮旁给出
   说明并拦下提交；参考图兜底预设与「以此图重绘」的自动切换会跳过它。真机验收（2026-11-16）
   结论：整图蒙版 + 提示词时文本遵循完整（如「蓝色大象」可完整生成）；**小蒙版时强度需要接近上限
   才会明显替换**（0.8 下原图上下文压过提示词），因此涂抹模式对这类预设的默认强度取 0.9
   （0.12.0 起带蒙版的上限放宽到 1.0，见 §2.2 与 §5.16）。
8. **重绘强度默认值与量化**：打开涂抹模式时进入「自动档」——强度未被用户手调过（仍是契约默认值
   `LIMITS.strength.default` 0.6，或上一轮仍是自动档）时，按当前预设抬到推荐档
   （通用模型 `MASK_STRENGTH_DEFAULT` 0.8 / `inpaintOnly` 预设 `MASK_STRENGTH_NATIVE` 0.9）；
   用户拖动滑块即退出自动档，之后不再覆盖；自动档下切换预设会跟随新预设的推荐档。
   依据是 2026-11-16 真机验收：4 步 SDXL Lightning 下 `strength=0.6` 只跑 2 步、蒙版区变化
   约 3.8/255（偏弱）；`≥0.76` 跑 3 步、约 25/255（明显重写）。注意 diffusers 的
   `int(num_inference_steps × strength)` 会量化有效步数：4 步模型上 0.76~1.0 都落到同一档（0.8 与 0.9
   输出逐字节相同），所以「强度再往上调」在这类模型上没有额外效果。大面积蒙版在高强度下边界可能有可见
   硬接缝（底座走 4 通道「每步混回未涂抹区」分支的固有表现），实际笔刷小区域更自然。
9. **测试口径**：`web/logic/mask.js` 的强度推荐档 / 自动档判定与 `web/logic/generate.js` 的 mask-aware
   强度归一由 `check-client-logic` 覆盖；`check-client-render` 覆盖滑块上限与提交体。

### 5.16 第十二批交互补充（状态流转与局部重绘可用性修复，0.12.0）

> 规划与问题清单见 [STUDIO_STATE_FLOW_AND_INPAINT_FIX_PLAN.md](archive/completed-plans/STUDIO_STATE_FLOW_AND_INPAINT_FIX_PLAN.md)，
> 本节只记录已生效的交互规则。

1. **胶片条保留参考图（决策 1）**：创作区胶卷点击的优先级固定为「切换预览 → 表单有参考图（含蒙版）则
   不回填并提示 → 有未提交草稿则保留草稿并提示 → 都没有才回填参数」。涂好的蒙版不会被隐式回填清掉；
   要换掉参考图请先点「移除」或使用大图上的「带回参数」。
2. **生成来源策略（决策 2）**：所有生成入口按来源统一决定参考图，调用方不得各自拼装——
   `form`（面板生成）沿用表单参考图与蒙版；`assistant`（确认卡）与 `variant`（生成变体）**强制纯文生图**
   （显式 `reference: null`），不静默带旧参考图；`retry` 从失败任务恢复参考图（见下）。
   当前预设为 `inpaintOnly` 时，助手 / 变体仅本次请求切到参考图兜底预设并轻提示，左栏表单不变。
3. **失败重试恢复参考图（决策 3）**：重试按失败任务参数恢复 `path` + `strength`；任务带蒙版且上一次提交体
   与失败任务同源时一并恢复完整蒙版，可直接重试；蒙版已不可恢复（跨刷新、提交体被覆盖）时不自动提交，
   改为把失败任务的参数**整体**填回表单：预设（原预设仍有垫图能力才用，否则退回兜底预设）、提示词、宽高、
   步数、CFG、张数、排除项与强度，再加上参考图，然后打开涂抹并提示「请重新涂抹后再生成」——重涂后点生成
   即等价重试，不会拿左栏里的旧参数去跑另一个任务。失败任务本来没有参考图时显式纯文生图，
   不会把表单里挂着的参考图串进重试。
4. **首次使用引导（决策 4）**：支持垫图的模型在无参考图时渲染空槽位（见 §5.9.1）；`inpaintOnly` 预设下
   从画廊「以此图重绘」成功后**自动进入涂抹态**（`paintRequest` 计数信号，跨视图挂载也能消费一次），
   通用模型保持手动，不打断纯图生图流程。
5. **连续重绘闭环（决策 5）**：舞台动作坞提供「以此结果继续重绘」：显式点击后把该结果设为新参考图、
   清空蒙版并自动进入涂抹，不自动切换以免打断对比；参考图区显示蒙版覆盖率、「继续涂抹 / 清空蒙版」，
   生成按钮下方标注「本次基于 <文件名> 重绘」。
6. **涂抹中切换作品（问题三.3b）**：涂抹态下点胶卷切换作品会退出涂抹态、预览跟随选中作品，已涂蒙版
   保留在表单里；换参考图 / 移除参考图仍按原语义收起涂抹态。
7. **画布比例与指针映射（问题三.2）**：蒙版编辑器画布宽度同时受容器宽与可用高度约束（与相纸 / 取景框
   一样用容器单位计算），竖图或矮窗口下整体等比缩小而不是被压扁；指针坐标与光标直径按 rect 的宽、高
   分别换算，压扁场景下笔迹不再变成椭圆。
8. **空舞台涂抹入口（问题三.3a）**：舞台没有选中作品、但表单已挂参考图且当前模型支持局部重绘时，
   空舞台同样显示涂抹入口与编辑器，不必先回画廊选图。
9. **强度档位联动（问题三.3c）**：见 §5.15.8；从通用模型（自动档 0.8）切到 `inpaintOnly` 预设后
   自动档跟随到 0.9，用户手调过的强度不受影响。
10. **契约与远端（决策 4/5/6，见 §2.2）**：带蒙版时 `strength` 上限 1.0；蒙版覆盖率低于 0.05% 的空蒙版
    在执行期、加载模型前以 `invalid_request` 失败（全白允许）；羽化半径按覆盖率分档（2 / 4 / 6~8px）；
    局部重绘显式下传按 8 对齐的参考图宽高，非正方形参考图不再被缺省方形推理后拉回。
11. **测试**：`check-client-logic` 85 项（+8：来源策略、重试恢复全分支、蒙版不可恢复的重试回填、能力预检、
    胶片条保护优先级、强度自动档、mask-aware 钳制、新文案键）；`check-client-render` 99 项（+10：四来源
    请求体、空槽位与画廊入口、蒙版读数与动作、paintRequest 自动涂抹、画布比例、续绘闭环、涂抹中切图、
    强度上限、重试恢复与蒙版丢失分支）；`check-client-locale` zh/en 各 477 键同构；`host-e2e` 50 项（+2）、
    `jobs-wait` 26 项（+1）、`test/worker/run.py` 390 项（+19）、`check-contract` 12 项（+1）。
    真机复验结果见 [`docs/ROADMAP.md`](ROADMAP.md) 第十一条与 [`CHANGELOG.md`](../CHANGELOG.md)。

### 5.17 第十三批交互补充（舞台图片处理工具栏与交互解耦，阶段十二）

> 设计依据：[STAGE_IMAGE_TOOLS_PLAN.md](archive/completed-plans/STAGE_IMAGE_TOOLS_PLAN.md)（方案 B）。
>
> **当前状态（2026-12-13）**：早期「左栏回归纯文生图、舞台提供整图 img2img inline 工具」方案已由 §5.21 后续的
> 统一参考图 / 底图槽取代。舞台工具现只提供局部重绘、扩图与一键高清放大；以下条目保留为阶段十二的历史实现记录。

1. **左栏主表单回归纯文生图**：参数面板不再承载参考图、蒙版与重绘强度，任何一次面板生成都是纯文生图
   （请求体不出现 `reference`）；「以此图重绘 / 挂参考图」链路与 `ReferenceSection` 一并删除。
   `inpaintOnly` 预设（如 `sdxl-inpaint`）不再出现在主表单预设选择器中，只在图片工具内部可选；
   旧界面态残留该预设时，面板生成自动切到支持文生图的兜底预设并轻提示，不静默失败。
2. **舞台动作坞**：图片下方的 `.ofs-dock` 分两组——图片处理（`局部涂抹`、`整图重绘`、`高清放大`/`扩图`
   占位）与创作复用（`带回参数`、`再画一张`）。高清放大 / 扩图在本阶段为禁用占位，0.13.0 起已可用
   （见 §5.20）；交互框架按 `instant / inline / canvas` 三类形态注册，后续接入只补描述符与远端能力。
   `复制路径` 只保留在图片右上角悬浮按钮里，动作坞不再重复。
3. **一步直达局部涂抹**：在舞台或大图预览点 `局部涂抹` 即以当前作品为底图打开画布，无需先「设为参考图」。
   工具内部自动选模：当前预设支持 Inpaint 时沿用，否则优先专用局部重绘权重（`sdxl-inpaint` 已于
   阶段十七下线，当前直接跳过）、再退支持垫图的兜底预设；
   自动改用只发生在工具内，**不回写左栏**的 `presetId`，并在工具条提示当前使用的模型。工具级预设可在
   支持的 Inpaint 预设间切换。
4. **画布 + 内置轻量提交栏**：画布沿用第十一阶段的蒙版能力（画笔 / 橡皮擦 / 清空 / 反选 / 覆盖率、
   指针与键盘操作、黑底白字 PNG 导出、`LIMITS.mask` 上限与空蒙版拦截）；底部内嵌提交栏提供修改描述、
   重绘强度、模型胶囊与「重绘选中区域」。修改描述默认留空、placeholder 显示原作品提示词，提交时为空则
   回退用原提示词；原作品也没有提示词时拦下并提示。强度按工具默认档（通用底座 0.8 / `inpaintOnly` 0.9）
   自动档与手调退出规则不变，带蒙版上限仍为 `LIMITS.strength.inpaintMax`。
5. **整图重绘轻量条**：`整图重绘` 不切画布，在舞台下方展开一行 Prompt + 强度（0.2~0.9）+「生成」；
   当前预设不支持垫图时，仅本次工具请求自动选用支持垫图的兜底预设，左栏表单不变。
6. **提交与失败恢复**：工具提交与面板生成走同一条队列流水线（`activeJob` / 待执行卡 / 取消语义一致），
   提示词与编辑状态记入工具的待提交草稿；失败时保留底图、提示词、强度与蒙版，动作坞出现「继续编辑」
   可原样恢复，不丢弃已涂内容。切换舞台作品只退出编辑态，草稿按作品路径保留（见 §5.18）。
7. **画廊 / 大图入口**：画廊卡片的「以此图重绘」与大图预览的同一动作改为「选中该作品 + 切回舞台 +
   打开局部涂抹」，不再改写左栏表单；宿主没有任何支持垫图的预设时 toast 说明不可用。
8. **状态隔离**：胶卷点击、对话助手、生成变体与左栏回填只服务文生图表单，不读取也不污染图片工具状态；
   图片工具只以「当前舞台作品」为底图，预览切换不影响已绑定的底图与草稿。
9. **测试**：新增 `test/image-tool.mjs`（19 项纯逻辑：注册表、自动选模与兜底、强度档位、请求体、蒙版门控、
   提示词回退、`inpaintOnly` 拦截、作品键）与 `test/image-tool-render.mjs`（6 项 hook / Stage 渲染）；
   `check-client-render` / `check-client-logic` 的旧参考图 / 涂抹 / 续绘 / 来源策略用例逐条改写为
   「主表单无 reference、图片工具提交体带 reference + mask、底图绑定不随预览切换」等新交互断言；
   文案键随左栏参考图区删除而收敛（阶段十二收口时 zh/en 各 470 键，最终键数见 §5.18）。

### 5.18 第十四批交互补充（显式新建绘图、多作品草稿与树状版本管理，阶段十三）

> 设计依据：[WORKSPACE_DRAFTS_AND_VERSIONING_PLAN.md](archive/completed-plans/WORKSPACE_DRAFTS_AND_VERSIONING_PLAN.md)。

1. **显式新建绘图态**：参数面板「新建创作」改为显式进入新建绘图态——舞台切为模糊动态背景 + 取景框
   （`prefers-reduced-motion` 下退化为静态），底部作品条最左端出现新建草稿卡（画幅比例、预设、
   「未提交」标记）。提交入队后草稿卡位置交接给排队 / 渲染卡，舞台显示本次任务的取景框与进度；
   等待期间点任意作品立即切回浏览态，不打断在途任务。任务完成后自动选中新出的作品。
2. **多作品草稿**：图片工具按作品路径（`workKey`）分别保存未提交的编辑草稿（工具、提示词、强度、
   预设、蒙版与改动项），切换作品再回来可继续编辑，不丢笔迹。草稿只存会话内存、不落盘；含蒙版的草稿
   LRU 上限 8，超出淘汰最久未编辑的草稿。缩略图与版本树节点上有草稿圆点，`title` 列出改动项
   （涂抹区域 / 提示词 / 参数），并支持一键清空该作品草稿。
3. **同批与树状版本**：一次提交产出的 1~4 张图各自是一棵独立版本树的根（`v1`）；对某张图做局部涂抹 /
   整图重绘产出的图作为子节点（`v2`），可继续派生（`v3`…）；同一父节点多次派生按创建顺序用 `v2a` /
   `v2b` 区分。产物 `meta.json` 与新 `/history` 字段记录 `sourceImage` / `rootImage`（§2.2），跨会话
   仍能还原整棵树；父作品被删除时子版本提升为局部根，版本面板不崩。
4. **作品条按根折叠**：作品条为每棵版本树保留一张卡，缩略图取该树最新活跃节点，右侧显示 `⎇ N`
   分支角标（无派生不显示）；避免连改几轮后作品条被 v1/v2/v3 撑满。普通点击仍是切预览 / 回填参数的
   既有语义。
5. **版本派生面板**：鼠标在缩略图停留超过 250ms 或点击分支角标时，在作品条上方弹出稳定的树状面板
   （hover bridge + 延迟收起，点击角标可固定展开，Esc 关闭，键盘可 Tab）；面板按层级展示版本行
   （`vN`、来源类型「涂抹 / 整图 / 文生」、缩略图），叠加草稿圆点与在途幽灵节点（哪个节点正在排队生成
   下一版）。点击任意节点把该版本切到舞台，并可基于它继续「局部涂抹 / 整图重绘」。
6. **跨分页补齐**：版本树的根节点可能不在已加载分页内；打开面板时按需调用 `/history/tree` 拉取整棵树
   （见 §2.2），旧宿主 404 时降级为仅用已加载分页并提示「宿主版本过低，无法展开完整版本树」。
7. **在途任务溯源**：提交时记录来源（新建绘图 / 局部涂抹 / 整图重绘 / 生成变体）与父作品路径，
   排队期间在版本树对应父节点下渲染幽灵节点，出图后自动归位到正确的版本树，即使等待期间用户已切去
   浏览其它作品。
8. **状态边界**：版本树与草稿只影响作品条 / 舞台展示，不改变左栏表单的干净基准与回填语义；删除作品后
   版本链与草稿键同步清理，不残留失效节点。
9. **测试**：`host-e2e` 54 项（版本树路由、rootImage 两级继承、动态上传、历史透传、旧 meta 回溯、tree 空树与
   越界、分页）、`jobs-wait` 31 项（rootImage 落盘与旧链回溯上限）；新增 `test/lineage.mjs` 17 项（索引、版本号、
   面板行、幽灵节点、LRU、草稿摘要）。客户端 `check-client-render` 104 项（含版本条根折叠、面板 hover / 固定 /
   Esc / 点行、按需拉树、旧宿主 404 降级、父删局部根、新建绘图态与完成切回）、`check-client-logic` 82 项、
   `check-client-locale` zh/en 各 495 键同构（相对 0.12.0 累计新增 51 键、删除 33 个死键）。

### 5.19 第十五批交互补充（交互语义对齐、双向助手闭环与本地导入，阶段十五 Phase A）

> 设计依据：[STUDIO_UX_POLISH_AND_MODERN_PIPELINE_PLAN.md](archive/completed-plans/STUDIO_UX_POLISH_AND_MODERN_PIPELINE_PLAN.md) §四 Phase A。
> **当前状态（2026-12-13）**：第 4 条列出的整图重绘助手镜像记录对应当时的舞台独立工具；当前整图重绘回填左栏并作为表单生成任务提交。

1. **动作语义收敛**：舞台动作坞下线「带回参数」（胶片条点击已自动回填），「生成变体」统一改名
   **「重新生成」**（按当前作品提示词与参数、换随机种子重抽 1 张纯文生图，产生新根 `v1`）。
   画廊卡片动作收敛为「在工作台打开（主点击同义）/ 重绘编辑 / 查看大图 / 收藏 / 删除」，
   不再在画廊原地盲发后台生图请求：所有创作与编辑动作都先切回工作台。
2. **左栏草稿托管**：点击胶片条作品 = 切预览 + 回填该作品原始参数（**不再因未提交修改被拦截**）。
   回填后修改任意表单字段即产生「未提交草稿」：作品条最左端草稿卡实时显示「未提交草稿 · 源自此图」，
   左栏顶部显示「正在新草稿中编辑（源自此图）」与常驻「还原原图」；舞台保持展示来源作品，不闪成空取景框。
   切到其他作品时先把当前编辑托管进草稿卡（已有草稿则覆盖）再回填，并提示「已保留当前草稿」；
   点草稿卡切到新建画布焦点并恢复草稿内容与来源（取景框注明「源自：{prompt}」）；
   「还原原图」恢复来源作品参数、清空草稿并回到该作品；草稿提交成功后清空并沿用「新建绘图」的出图切换，
   「新建创作」清空表单与草稿来源。全新画布上手改的内容仍按「正在配置新画布」展示，不抢占新建态。
3. **助手结果网格**：一次任务 1~4 张结果图在助手完成气泡中以缩略图网格完整展示（单张保持单图观感），
   点击任一图把舞台切到该图并进入**单图聚焦**：对话流替换为聚焦视图（大图 + 参数胶囊 + 快捷动作
   「对比原图 / 继续涂抹 / 重新生成 / 查看大图」），顶部出现「← 返回上一层（{label}）」面包屑；
   返回逐层出栈回到上级结果网格。聚焦与返回只改本地视图栈，不写 `messages`。
   **聚焦条目按需回填（第四轮补修）**：聚焦图不在已加载分页时（`/history` 尚未刷新完成，或该图在
   已加载分页之外），聚焦视图按图片路径向作品库请求 `/history/tree` 条目并并入已加载列表——回填落地后
   「对比原图」照常出现、「重新生成」能取到作品提示词与参数；旧宿主没有该路由（404）时只降级一次，
   回到栈项兜底（对比按钮不出现、重新生成提示缺提示词）。
4. **舞台工具动作镜像**：在舞台发起「局部涂抹 / 整图重绘」并提交成功后，助手线程追加一条镜像记录
   （底图缩略图 + 动作说明 + 可选重绘强度胶囊）与一条任务反馈气泡；完成后气泡展示新版本图。
   镜像记录、表单同步卡与结果卡都带独立 `kind`，不进入 `intentHistory`，不污染意图模型的多轮上下文。
5. **本地图片导入**：舞台支持拖入、粘贴与「选择图片」入口导入 PNG / JPEG（`POST /api/import`，见 §2.3）：
   导入图原样落盘为独立 `v1`，切到舞台焦点并可立即使用动作坞；新画布与空舞台的取景框提示
   「写提示词，或把图片拖入取景框」。图片工具编辑态拒绝导入并提示（不覆盖涂抹草稿）。
   画廊 / 胶片条对 `item.source === "import"` 的作品显示「导入」角标。（左栏在裸导入图焦点下的锁定规则及「设为参考图」联动由 **§5.23** 收口覆盖。）
6. **拉帘对比原图**：带 `sourceImage` 的派生作品（重绘 / 涂抹 / 扩图产物，含导入后加工）在舞台玻璃工具区
   出现「对比原图」开关；打开后在相纸位置以可拖动分隔线对比原图与当前版本（指针拖动、双击回 50%、
   ←/→ 4% 步进、Home/End；`role="slider"` + `aria-valuenow`）。切图或进入编辑态自动关闭对比。
7. **PNG 生成元数据**：Host 在生成产物 PNG 中写入 `tEXt` 元数据（keyword `our-imagen`，含提示词 / 排除项 /
   预设 / 尺寸 / 步数 / CFG / 种子 / 任务号）；再次导入这张 PNG 时解出元数据写进 `meta.json` 的
   `generation` 并回填参数，胶片条点该图即可还原原生成参数，并在导入成功时提示「已识别生成参数」。
   元数据写入失败不影响出图（退回原始字节）；JPEG 没有等价容器，导入时按「无元数据」处理。
8. **测试**：新增 `test/check-client-draft.mjs`（4 项，草稿托管状态流转与整页呈现）、
   `test/chat-timeline.mjs`（5 项，结果网格 / 聚焦栈 / 镜像记录与上下文隔离）、
   `test/import-client.mjs`（18 项，导入纯逻辑 + Stage 渲染集成）、`test/import-host.mjs`（17 项，导入路由 /
   PNG tEXt / 历史收录）；`check-client-chat` 19 项、`check-client-shell` 51 项、`check-client-logic` 83 项、
   `check-client-tools` 27 项、`image-tool-render` 6 项、`host-e2e` 56 项、`jobs-wait` 31 项，
   `check-client-locale` zh/en 各 539 键同构；`npm test` 36 步全绿。

### 5.20 第十六批交互补充（高清放大与扩图后处理闭环，阶段十五 Phase B）

> 设计依据：[STUDIO_UX_POLISH_AND_MODERN_PIPELINE_PLAN.md](archive/completed-plans/STUDIO_UX_POLISH_AND_MODERN_PIPELINE_PLAN.md) §四 Phase B。
> 两个工具都在舞台动作坞（`ImageDock`）里一步直达，产物统一作为当前作品的派生子版本进入版本树；
> 编辑态与左栏表单完全隔离，不写 `form`、不污染 `intentHistory`。
>
> **当前状态（2026-12-13）**：高清放大和扩图仍由舞台动作坞发起，局部重绘仍保留完整提交栏；整图重绘已改为回填左栏底图槽。
> 本节的旧蒙版扩图路径与四项工具清单仅作阶段十五历史实现记录，当前舞台注册表以 §5.35 为准。
>
> **阶段十六升级**：扩图默认路径已切到 `flux2-klein-4b` + Outpaint LoRA 的纯绿画布条件生图
> （协议见 §2.2「扩图」）。下文关于 9 通道权重 / 蒙版 / 边缘延拓的条目保留为阶段十五的历史实现说明；
> 当前客户端导出绿底画布、不再生成蒙版，专用 `sdxl-inpaint` 权重已于阶段十七下线。

1. **高清放大（`upscale`，instant 形态）**：动作坞点「高清放大」即提交，不进入编辑态、没有参数表单。
   源图固定按 `UPSCALE.factor`（2）倍放大（Real-ESRGAN 轻量超分，远端不加载扩散模型）。
   选中作品的长边超过 `UPSCALE.maxInputEdge`（2048px）时按钮置灰并提示当前尺寸与上限，
   不发请求、不占队列；旧记录没有宽高时放行，由远端解码后兜底。提交成功提示「已提交高清放大任务」，
   任务走同一条生图流水线；完成后产物作为源图的子版本归档（`meta.upscale = true` /
   `upscaleScale` / `upscaleSource`），版本面板类型显示「高清放大」，支持「对比原图」拉帘与「重新生成」。
   高清放大没有强度 / 提示词语义，助手镜像记录只显示动作与底图（不显示强度胶囊）。
   **回填与重新生成（第二轮补修）**：放大产物没有扩散参数（0 步 / 超分模型 id / 放大后尺寸），
   点击胶片条回填或「重新生成」时先按 `item.sourceImage` 在已加载历史里回溯父作品的真实扩散参数
   （最多 8 层、防成环；跳过裸导入父作品）；父作品不在已加载分页或被删除时走降级补丁——只保留
   有效提示词 / 排除项、尺寸取 `upscaleSource`（或钳到契约上限）、步数 / CFG 取当前表单或第一个
   可文生图预设的推荐值。**任何情况下都不会把 `realesrgan-x2plus`、`steps: 0` 或超过当前模型
   `sizeRange` / `recommendedMaxPixels` 的放大后尺寸写进左栏表单或发成「重新生成」请求。**
2. **扩图画布（`outpaint`，canvas 形态）**：动作坞点「扩图」进入画布态（与局部涂抹互斥，一次只开一个工具）。
   - **比例胶囊**：顶部固定「四边扩 20%（默认）」「16:9」「9:16」「4:3」四项，切换即重算画布；
     四边扩 = 画布尺寸 ×1.2、通常四边都有留白；目标画幅模式下内容等比放入后只在一个轴上加留白，
     另一轴铺满。比例与源图相同时提示「扩不出新增区域」。
   - **预览与微调**：画布按「扩张后的画面」呈现（新增区域用斜纹半透明着色、内容框虚线）；
     拖拽内容框（pointer capture）即可把原图在画布里的位置挪到任意一侧，方向键按 8px 微调，
     双击或点「回中」复位；拖拽过程只更新预览，松手才写回草稿并重新导出。画布与内容框尺寸
     全部按 8px 对齐，且受 `OUTPAINT.maxEdge`（1536）/ `maxPixels`（1.6 MP）/ `minEdge`（256）约束。
   - **提交栏**：模型默认现代扩图引擎 `flux2-klein-4b`（`OUTPAINT_ENGINE`，Host 注入 Outpaint LoRA
     并把画布作为原生参考图提交；预设列表缺少该引擎时才回退通用局部重绘模型）。
     修改描述留空时由 Host 拼接固定指令 `Fill the green spaces according to the image`，填写则追加在原指令后。
   - **提交与归档**：编辑器把画布导出为 `reference.image`（纯绿扩张画布 + 原图放进内容框）、
     `reference.sourcePath`（原作品路径）与 `reference.outpaintContent`（原图在画布里的归一化内容框，见 §2.2）；
     Host 判定现代引擎后注入 Outpaint LoRA、把画布转成 `referenceImages` 提交（不再传蒙版 / strength），写
     `meta.outpaint = true` / `meta.outpaintContent` 并把 `sourceImage` / `rootImage` 指回原作品，
     因此扩图产物直接挂在原图版本树下（类型「扩图」）。提交后助手线程追加
     镜像动作与任务气泡，完成后可用「对比原图」拉帘看新增边界。
   - **画布填充**：现代引擎下新增区域固定铺 `#00FF00` 纯绿（`OUTPAINT_ENGINE.green`），由模型按指令填充；
     历史回退路径才使用内容框四边 1px 边缘像素延拓（`outpaintEdgeStripsOf`，仅保留在纯逻辑与
     真机验收脚本中供旧路径使用）。
   - **对比原图对齐（第二轮补修）**：扩图产物的「对比原图」拉帘不再把原图放大铺满——按
     `outpaintContent` 把底图放回它在扩图画布中的真实位置（百分比定位、`object-fit: fill`），
     框外露出纸面背景；常规整图重绘 / 局部涂抹 / 高清放大产物没有该字段，仍按整幅对比。
   - **编辑保护与失败恢复**：扩图编辑态拒绝导入替换底图（沿用 Phase A 的编辑态保护）；提交失败保留
     底图 / 比例 / 锚点 / 提示词，动作坞「继续编辑」按原参数重开；换作品 / 换工具 / 新建创作清空画布草稿。
     草稿圆点把「比例 / 锚点」变化计为参数改动（`params`），与局部涂抹的蒙版圆点口径一致。
   - **体积与空态**：导出的画布超过契约体积（现代引擎按 `LIMITS.referenceImages.maxBytes` 4 MiB、
     历史回退路径按参考图 8 MiB / 蒙版 2 MiB）时就地提示、不提交；
     画布还没导出时提交按钮禁用并提示原因。
3. **版本树与助手统一**：版本类型新增 `upscale` / `outpaint`（`LINEAGE_KINDS`），
   版本面板显示对应文案与图标；在途任务的幽灵节点优先按 `job.tool` 判类型（其次 `sourceMode` /
   `reference`），提交后即可在父作品下看到「生成中」节点。助手镜像工具白名单扩到四类
   （局部涂抹 / 整图重绘 / 高清放大 / 扩图），镜像记录与结果卡仍带 `kind`，不进入意图上下文。
4. **无障碍与响应式**：比例胶囊与「回中」按钮触控热区 ≥ 44px，`aria-pressed` 标记当前比例；
   画布预览 `role="img"` + 画布说明，内容框是独立可聚焦控件（方向键 / Home 可用）；
   ≤720px 时顶部「标题 + 覆盖率」与比例胶囊改为上下两行，画布按容器等比缩放不溢出。
5. **测试**：新增 `test/outpaint.mjs`（20 项：比例 / 尺寸 / 8px 对齐 / anchor / 覆盖率 / 上限钳制 /
   边缘延拓条带的覆盖与互斥 / 内容框归一化）；
   `image-tool` 19 → 26、`image-tool-render` 6 → 12、`lineage` 17 → 18、`check-client-logic` 83 → 86，
   `check-client-locale` zh/en 各 566 → 586 键同构；Host `host-e2e` 56 → 62、`jobs-wait` 31 → 36、
   `agent-batch` 17 → 18；远端 `test/worker/run.py` 391 → 440（新增 `test_upscale.py` 49 项）。
   `npm test` 38 步全绿。真机验收数据见 [CHANGELOG](../CHANGELOG.md) 的 0.13.0 条目。

### 5.21 第十七批交互补充（左栏原生参考图槽，阶段十五 Phase C2）

> 设计依据：[STUDIO_UX_POLISH_AND_MODERN_PIPELINE_PLAN.md](archive/completed-plans/STUDIO_UX_POLISH_AND_MODERN_PIPELINE_PLAN.md)
> §2.2 / §2.3 与 Phase C2；Host 协议（请求体 `references`、产物 `meta.referenceSources`）以 §2.2 为准，
> 本节只定义客户端交互与状态语义。
>
> **质量口径（真机实测，勿改写）**：Klein 4B 的参考图是**弱条件**——同 prompt / seed 下「1 张参考 vs 无参考」
> 输出 MAE 约 7.7/255，构图与内容仍由**提示词与种子主导**；参考图会让耗时近似线性增长（纯文生图 9.1s →
> 1 张 21~22s → 2 张 31s），显存几乎不变。因此界面**不出现**「强一致 / 换脸级锁定」等承诺；实测口径留在本文，
> 左栏小节不再常驻解释文字（槽位本身即说明），只在能力不匹配时给降级引导。

> **当前统一语义（2026-12-13）**：本节早期仅针对 `supportsReference` 的交互已扩展为左栏共用「参考图 / 底图」槽。
> 原生参考模型继续使用多图 `references`；支持 `supportsImg2Img` 且不支持原生参考的模型使用单图底图与
> `strength`，写为 `reference: { path, strength }`。详细当前行为以 §5.35 为准；本节下方未更新内容仅作 Phase C2
> 历史记录，不再代表当前降级入口或模型切换行为。

1. **入口与位置**：左栏单轨面板新增「参考图」小节，位于**提示词之后、画面设置之前**，复用 `Fieldset` 结构与
   `ofs-*` 令牌。当前预设 `supportsReference !== true` 且槽位为空时整节隐藏（旧宿主 / SDXL 系不占左栏空间）；
   槽位非空时无论能力如何都显示（用户不能丢图）。
2. **来源只有已落盘作品路径**：槽位项固定为 `{ path, url, width, height, name }`，只有 `path` 进请求体。
   - 从电脑拖入 / 选择文件（PNG / JPEG）：先按 `LIMITS.referenceImages` 做客户端预检（单张 ≤ 4 MiB，
     小于 `minEdge` / 非 PNG、JPEG 拦下），再走现有 `POST /api/import` 落盘为独立 `v1`，
     成功后把 `entry.image.path` 追加进槽；**不传 base64、不占舞台焦点**（浏览中的作品保持不动）。
   - 「从作品选择」：复用已加载的 `/history` 分页（最多列 8 张、已在槽位里的不重复列出），点一张即入槽，不新造页面。
   - 动作坞「设为参考图」：把当前选中作品 path 送入槽位；去重 / 满额只提示不改槽位，成功后切回创作视图与参数表单。
3. **槽位操作与上限**：1~`LIMITS.referenceImages.maxCount`（2）张；未满时可追加，满额后隐藏添加入口并说明
   「参考图已满 N 张」；每张缩略图右上角可移除（原生 button，键盘可达，触控热区 ≥ 44px）。
   槽位项按路径去重；进入请求体前按契约上限裁剪。
   版面为一行 96px 方格：已挂的图与「选择图片」「从作品选择」两个入口同尺寸同圆角，未满时入口与图并排
   （空槽时两个入口平分整行），满额后两个入口一起收起；文件名只进 `title` / `alt`，不占版面
   （组件几何见 [`DESIGN.md`](DESIGN.md) §9）。
4. **状态语义（与 Phase A1 草稿托管一致）**：挂载 / 移除 / 换图都算「未提交修改」——`formSnapshotOf` 纳入
   references 有序路径指纹，草稿卡随之亮起、切作品时先托管进草稿卡；
   **点胶片条 / 画廊回填作品时清空槽位**（展示的是那张作品的干净基准，未提交槽位已在草稿卡里）；
   **新建创作 / 还原原图**清空槽位；点草稿卡恢复草稿时槽位一起回来；删除作品时按 `removed` 路径摘掉槽位里
   指向已删作品的项（避免生成时以 `invalid_path` 失败）。
5. （阶段 C2 历史）当时不支持原生参考的预设会提示并提供模型切换 / 舞台整图重绘入口；当前模型能力切换与
   多图转单图提示改按 §5.35 执行。
6. **请求链路统一出口**：阶段 C2 的原生参考请求形状保持不变；当前单图底图序列化与能力预检按 §5.35 执行。
7. **画幅 / 张数 / 种子不变**：参考图不锁定画幅，画面设置、张数分段与种子行为与纯文生图一致；
   提交成功后槽位保留，便于同一组参考图连续换提示词 / 画幅抽卡。
8. **产物归属**：参考生图产物是**独立新根 `v1`**，不折叠进参考图版本树；溯源字段 `meta.referenceSources`
   由 Host 写入并由 `/history` 透传，客户端不造 `sourceImage` / 版本树字段；版本面板「对比原图」因此不出现。
9. **无障碍与文案**：中英字典严格同构（`studio.reference.*`）；缩略图移除按钮有 `aria-label`，
   添加 / 作品选择按钮可键盘触发且热区 ≥ 44px；文案不出现「强一致参考」等承诺。
10. **测试**：新增 `test/reference.mjs`（17 项：槽位增删 / 去重 / 上限 / 路径归一 / 能力门控 / 请求体拼装 /
    裁剪与互斥 / dirty 指纹 / 新建创作与删除清理 / 重试恢复 / 4 MiB 文件预检 / Rail 空态与有图态 /
    满额与作品选择 / 不支持提示与两个动作 / 拖入 `/import` 入槽 / 动作坞「设为参考图」自动换模型 /
    点生成被拦下 / 主表单与助手路径带 references / 编辑态下仍可挂载）；
    `check-client-logic` 89 → 90（聚合出口校验，另改写表单快照用例纳入 references 指纹）、
    `check-client-shell` 52 → 53（整页工作台参考图槽）、`image-tool-render` 14 项（动作坞复用组
    6 个按钮，含「设为参考图」）；`check-client-locale` zh/en 各 616 键同构。

### 5.22 第十八批交互补充（模型算力来源门控，阶段十六）

> 设计依据：[MODEL_ASSET_SPEC.md](MODEL_ASSET_SPEC.md) §2.5 与 [ROADMAP.md](ROADMAP.md) 第十六节。
> 规范范围只限「模型可用性」：页面结构、生成请求体与远端协议均不变（`providers` 只影响可选性与预检）。
> **阶段十七起已有资产声明 `providers`**：`z-image-turbo`、`qwen-image-2.1`、`flux2-klein-9b`
> 声明 `["colab", "private-worker", "salad"]`，其余 4 款缺省（除 cloud-api 外全部已知来源都可用）；
> 门控从「预留能力」变为实际生效。

1. **资产能力位**：模型资产可在顶层声明可选 `providers: ('kaggle' | 'colab' | 'salad' | 'private-worker' | 'local-gpu' | 'cloud-api')[]`；
   **缺省 = 除 `cloud-api` 外的全部已知来源都可用**（本地 diffusers 管线无法在商业生图 API 上运行；
   云端模型由 `shared/image-providers.js` 生成 `providers: ['cloud-api']` 的预设），生成物里不出现该字段
   （旧资产与旧宿主预设保持一致语义）。
2. **模型卡置灰**：`ModelCardPicker` 对当前算力来源不可用的模型设置原生 `disabled` / `aria-disabled`、
   标「仅 <来源名>」（如「仅 Colab」）角标，`title` 说明原因（含当前来源与所需来源）；键盘上下键沿用既有
   `disabled` 过滤，自动跳过不可选项；已选中该预设时，触发器仍显示当前选择，但点击列表项不会切换。
3. **生成前预检**：`generateCapabilityOf` 在参考图与 `inpaintOnly` 检查之前先判算力来源；不匹配时返回
   `reason='provider'`、`blockedKey='studio.form.blockedProvider'`，toast 文案包含模型名与「当前 / 所需」
   两类来源。**不发宿主请求、不浪费远端配额、不静默换模型**；用户可切换算力来源（设置抽屉的 `provider`
   一旦改为 `colab`，下次生成即放行）或改用其它模型。Host 侧还有一道兜底：`JobQueue.submit` 用
   `providerGateOf(preset, request.provider ?? settings.provider)` 再判一次（Agent 工具 / 旧客户端 / 直连 API 都绕不过），
   不匹配时返回 `invalid_request` 与同口径说明，任务不占队列、不触发远端提交。
4. **来源归一**：判定只在组合层做一次——`compute.provider`（`state.provider → session.provider → kaggle`）
   传给模型卡与预检；`providerIdOf()` 对非法值回退契约 `SETTINGS.defaultProvider`（`kaggle`），避免旧宿主
   缺字段时把模型全部判成不可用。判定函数的唯一实现随第四轮补修上移到 `shared/models-guide.js`
   （`web/logic/preset.js` 改为薄 re-export），Host 与 Client 不再各持一份。
5. **意图模型推荐同口径过滤（第四轮补修）**：`POST /api/intent` 的 system prompt 模型目录与
   `modelHint` 归一都按当前算力来源过滤（`normalizeModelHint` 丢弃 `providers` 不含当前来源的目标、
   无条件丢弃 `inpaintOnly` 目标），客户端 `intentModelHint` 二次归一带上 `state.provider` 给旧宿主兜底；
   算力来源取运行设置的实时读数，切换来源后下一次解析即生效。阶段十七起 3 款大显存资产
   由该过滤排除在 Kaggle 来源的模型目录与 `modelHint` 目标之外。
6. **大显存资产口径（阶段十七已发布）**：`flux2-klein-9b` 为 9.08B distilled（4 步 / CFG 1.0）、
   `supportsReference=true`、组件权重 ~32.3 GiB（transformer 17.3 GiB + 8B Qwen3 文本编码器 15.3 GiB）、
   HF 受限仓库（需 HF Token，FLUX 非商用许可）；Kaggle 2×T4（双卡合计 29.1 GiB）必然 OOM，故声明
   `providers: ["colab", "private-worker", "salad"]`，真机验收在 Colab L4（实测 18,107 MiB / 加载 98.9s / 单张 130.87s）。
   同批声明大显存来源的还有 `z-image-turbo` 与 `qwen-image-2.1`；SaladCloud 端由 24GB 档位承接。
7. **文案与无障碍**：中英字典新增 5 键严格同构（来源展示名、仅 X 角标、阻断说明、×2 语言）；
   角标与置灰态不影响触控热区（选项本身 ≥44px）。
8. **测试**：新增 `test/check-client-provider.mjs`（5 项：置灰 + 角标、双向 / 英文、缺省与非法回退、
   不可用时点生成 0 请求且 toast 含模型名与来源、匹配时正常提交）；`check-client-logic` 90 → 93
   （能力位纯函数与预检阻断 / 放行）、`check-client-shell` 53（不受影响）、`check-client-locale` 616 → 621；
   `jobs-wait` 40 → 41（`providerGateOf` 纯函数 + `submit` 接线：被拒不占队列、切 colab 放行）；
   `check-contract` 仍为 14 项（阶段十七发布资产 7 个，其中 3 个声明 `providers`）。

#### 算力切换与执行边界修补（2026-11-29，已完成）

1. **选择与执行分开**：切换来源只保存选择并更新查看/配置上下文；已有任务在入队时固定 `job.provider`。`runJob` 与 `waitSessionReady` 只按该字段选择会话，`captureProvenance` 只补设备信息。新来源任务进入共享串行队列，当前任务收尾后才切源执行；手动跨源启动及运行中重排以 `session_in_use` 明确拒绝并保留原会话。
2. **来源保存与提交衔接**：`useProviderSelection` 串行保存创作来源；生成、启动、重排、图片工具与云端工坊提交等待同一份保存结果。本机 CUDA 工坊任务不等待创作来源保存。同步 ref 锁在第一个 `await` 前生效，React state 显示等待；依赖创作来源保存的动作遇到失败立即中止并保留错误。工坊请求把创作来源作为上下文，Host 按 `execution` 与工坊云路由固定实际 `job.provider`。
3. **本机自由查看与就地准备**：切换 `local-gpu` 保留当前模型、精度档和参数，不自动启动引擎、下载权重或弹出运行失败。模型卡与算力面板显示当前模型/精度档状态，提供「下载模型」入口；真正启动、生成或重绘才检查并引导准备。下载开始、轮询、取消和选用固定使用同一精度档。
4. **单一判定与反馈**：`runConditionsOf({ provider, preset, variantId, operation, localGpu, ... })` 由模型卡、算力面板、生成与图片工具共用；面板以表单当前选择为准，不能取旧会话模型或仅按 `configuredPresets` 判断。`autoSwitchProviderOf` 合并模型自动选源规则，切换成功提示仅在保存成功后出现。后端本机权重缺失使用 `local_model_missing`，错误卡定位对应模型与精度档下载，不沿用升级 Worker 指引。
5. **验证**：客户端新增 17 项、队列/会话新增 7 项；客户端 34/34 步、后端 51/51 步、契约 4/4 步、应用/官网构建通过。真实 Chromium 核对浅/深色及窄屏，切换查看只保存来源，明确点击 Q8 下载才发相应准备请求；未运行真实 GPU 生图。详情见 [`PROVIDER_INTERACTION_RULES.md`](PROVIDER_INTERACTION_RULES.md)。

### 5.23 第十九批交互补充（无参数导入图焦点隔离与左栏锁定，已完成）

> **当前状态（2026-12-13）**：本节提到的舞台四项图片处理工具和重绘派生链路是当时的工具清单。当前舞台动作坞
> 仅注册 `inpaint`、`outpaint`、`upscale`；「整图重绘」会把作品回填左栏底图槽，按 §5.35 走表单生成流程。

> 背景与语义收敛：此前在舞台选中裸本地导入图时，左栏虽已 `detachOrigin`，但一旦用户在左栏输入提示词
> 会临时弹出 `纯文生图 + 设为参考图 / 整图重绘` 胶囊条（`showStageLinkChip` / `.is-unlinked`），导致
> 「舞台焦点为导入 `v1`」与「左栏默认生成独立新 `v1`」的心智冲突、且与舞台动作坞按钮重复。本节统一改为
> **导入图焦点隔离**策略，明确区分「加工当前导入图」与「新建创作 / 参考图生新图」。
>
> 实施记录（2026-11-22）：判定纯函数 `isImportLockedOf(entry, items)` 落在 `web/logic/generate.js`；
> 组合层在 `useStudio` 只算一次 `library.importLocked`，`Rail` / `ChatPanel` / `Stage` 只消费布尔值。
> 锁定态用原生 `inert` 包住表单主体 / 页脚 / 助手输入区（字段值与草稿保留），视觉降饱和；
> 引导条与「新建创作」出口留在禁用区之外，助手坞里的「停止生成」也留在禁用区外，
> 避免切到导入图后无法中断在途请求。

1. **左栏锁定判定口径（统一纯函数）**：
   - 在 `web/logic/generate.js` 定义统一判定（如 `isImportLockedOf(entry, items)`），仅当
     `library.workspaceMode === 'work'` 且舞台当前选中作品属于以下两类时返回 `true`：
     - **裸本地导入图**（`isBareImportOf(entry)`：`source === 'import'` 且无 `steps / cfg / seed` 等生成参数）；
     - **由裸导入图直接放大等非扩散衍生、且沿 `sourceImage` 回溯仍无任何扩散生成参数的产物**
       （例如直接对裸导入图执行「高清放大」得到的 `v2`：父图链上未经过重绘 / 涂抹 / 扩图等带提示词的生成）。
   - **不触发锁定的情况**（照常回填并可用）：
     - 导入时解出 PNG `tEXt` 生成元数据的图片（`!isBareImportOf`）；
     - 对裸导入图做过「整图重绘 / 局部涂抹 / 扩图」后已有提示词与扩散参数的 `v2`（及其后续分支）；
     - `workspaceMode === 'new_draft'`（空白新建画布）或当前选中为 AI 生成作品。
2. **左栏整体禁用（表单 + 助手）与出口保留**：
   - **移除临时分流胶囊**：删除 `Rail.jsx` 中原本在打字后出现的 `showStageLinkChip`（`.ofs-tuning.is-unlinked` 及其对应的 `纯文生图 + 设为参考图 / 整图重绘` 按钮）。
   - **表单模式（`Rail.jsx`）**：处于左栏锁定态时，保留当前表单字段值与草稿不销毁，将表单主体区域（提示词、润色/翻译、参考图槽、画面设置、高级参数、生成张数与「生成」按钮）置为 `disabled` / 锁定呈现，并在左栏顶部展示紧凑的锁定引导（大意：“本地导入图 · 重绘 / 扩图 / 放大请用舞台底部工具”，同行给一键 **「新建创作」** 出口；不再复述面板里已有的信息）。
   - **助手模式（`ChatPanel.jsx`）**：助手对话采用工作区级全局单线程语义，**锁定期间必须完整保留已有消息列表 `messages`（不得清空）**；仅禁用对话输入框、发送按钮、示例词胶囊及已有确认卡/澄清卡的交互提交按钮，并展示同口径锁定提示与快捷 **「新建创作」** 按钮。切回 AI 作品或点击「新建创作」后，原对话上下文立即恢复可编辑。
   - **始终可用的逃逸出口**：顶部 `PanelModeTabs` 的 **「新建创作」**、**「表单 / 助手」Tab 切换**，以及底部 **胶片条 / 画廊切换其他作品** 必须保持可用，不被锁定。
3. **右侧舞台动作坞与「设为参考图」联动**：
   - **图片处理组**：舞台底部动作坞的 4 项工具（`局部重绘` / `整图重绘` / `高清放大` / `扩图`）在导入图上全部可用，在当前导入图上产出派生子版本 `v2`（同父多分支为 `v2a / v2b`）。
   - **复用组**：
     - `重新生成（reroll）` 保持禁用（`bareImport` 无原始生成参数；对裸导入图放大产物同样不可直接文生图重抽，沿用缺失提示词拦截或禁用态）；
     - **保留「设为参考图」**：当舞台处于左栏锁定态（裸导入图或其无参数放大产物）并点击动作坞「设为参考图」时，除将该图写入左栏参考图槽（若当前模型不支持 `supportsReference`，仍按 §5.21 自动切到支持参考的预设或提示）外，**必须同步解除锁定态——切到「新建创作」空白画布焦点（`new_draft`）并解锁左栏**，切回创作视图与表单模式，让用户直接编写提示词生成新作品。
     - *实现顺序约束*：在 `useStudio.js` 的 `useAsReference` 中，若当前处于导入锁定态需要切入 `new_draft`，应**先完成画布/表单状态重置（`library.newDraft()` + 清空旧绑定/草稿，注意不要清空目标参考图）再调用 `form.addReference(target)`**，防止刚加入槽位的参考图被 `newCreation` 清理；当处于普通 AI 作品预览态点「设为参考图」时，保持既有行为（不强清用户正在编辑的提示词）。
   - **「新建创作」后的参考图可见性**：本地导入图在落盘后已纳入 `/history`（`library.gallery`），因此用户点击「新建创作」进入空白画布后，也可直接在左栏参考图槽的「从作品选择」列表中看见并选中该导入图。
4. **版本树与全局对话线程语义对齐说明**：
   - **版本树编号规则（`web/logic/lineage.js`）**：唯一判据为 `sourceImage`。没有 `sourceImage` 的产物（本地导入图、纯文生图、左栏 `references` 参考生新图、助手改词重抽）均为独立新根 **`v1`**（同一批多张各自独立为 `v1`，不存在 `v1a`）；只有以某张图作为像素底图（写有 `sourceImage`）的加工产物（局部重绘 / 整图重绘 / 扩图 / 高清放大）才作为子版本 **`v2`** 挂入原树，同一父节点下多于 1 个平行子版本时编号为 **`v2a` / `v2b` …**。
   - **对话线程归属（`useChatThread.js` / `useStudio.js`）**：对话线程在当前工作区内为单一连续线程，不随插入新作品而清空或拆线程；每轮发送消息时通过 `getStage()` 动态传入右侧舞台当前选中作品作为焦点上下文。
5. **实施与测试清单（编码落地参考）**：
   - 逻辑与组合：`web/logic/generate.js`（`isImportLockedOf`）、`web/studio/useStudio.js`（`library.importLocked` / 生成前置兜底 / `useAsReference` 的重置顺序）；
   - 视图与文案：`web/studio/Rail.jsx`、`web/studio/ChatPanel.jsx`、`web/studio/Stage.jsx`（放大产物沿用导入角标与禁用的「重新生成」）、`web/styles/panel.css`（锁定引导与降饱和）、`web/dict/zh.js`、`web/dict/en.js`（删除 `is-unlinked` 样式与 `studio.rail.pureTextMode` 等失效文案键，新增 `studio.lock.*` 严格同构）；
   - 测试更新：`test/import-client.mjs` 改写原 `.is-unlinked` 断言并扩到 **22 项**，覆盖：裸导入图选中后左栏表单整块 `inert` + 生成按钮禁用、助手锁定态保留全部 `messages` 且输入 / 发送 / 确认卡 / 澄清卡禁用、「新建创作」解锁且参考图「从作品选择」可见该图、动作坞「设为参考图」自动切新画布并入槽解锁、裸导入图直接放大后的 `v2` 保持锁定、重绘后的 `v2` 解锁；
   - `test/check-client-logic.mjs` **97 项**（新增「导入图焦点隔离」纯逻辑用例：裸导入 / 带元数据导入 / 直接与链式放大 / AI 作品放大 / 重绘解锁 / 父链缺失 / 成环）；`check-client-locale` 821 键同构；`check-client-shell` 与 `check-client-chat` 结构断言不变。`npm test` 为 contract + client + host 共 45 步，其中 `smoke-image` 因本机已有客户端实例占用 Electron 单实例锁而无法启动（环境项，与本次改动无关）。

### 5.24 第二十批交互补充（助手显式参考图、多后端上下文与一步到位调度，已完成）

> **当前调度规则（2026-11-29）**：下方 2026-11-22 的实施记录保留历史依据；原在途任务拒绝与切换即关闭热机的规则由 §5.22「算力切换与执行边界修补」取代。已有任务固定来源继续执行，新来源提案可入队，轮到它时再切源；手动跨源连接另行保护旧会话。

> 对应路线图 `M2.7`；解决创作助手页面无法显式导入/感知参考图、模型能力与多后端状态信息缺失，以及跨模型/跨后端推荐无法在卡片上一步落地的问题。
>
> **Prompt 设计原则（禁止僵化）**：System Prompt 不写死“如果 X 就必须回复固定句子 Y”的机械话术或死板决策树；只在 Layer 2 注入干净、真实的**工作台客观事实**，在 Layer 1/3 声明清晰的高层目标与权衡原则，让大模型结合上下文自主推理与建议。
>
> 实施记录（2026-11-22）：`modelUsageLine` 补齐「支持参考图 / 仅 X / 需 HF Token」三枚能力标签，
> `modelCatalogText` 新增 `providers` 集合过滤（跨已配置后端可见）；`/api/agent/chat` 接收并宽松归一
> `references`，Layer 2 分列「舞台当前图 / 参考图槽 / 后端凭据账本 / HF Token」，Prompt 只给决策目标；
> 助手输入区新增共用参考图条（与 `form.form.references` 同源，本地选图 / 从作品 / 拖放 / 移除），
> 锁定态随输入区一起 `inert`；提案卡按钮按实时 `compute.provider` 计算，跨后端经
> `POST /api/settings` → 切预设 → 提交原子流转，含在途任务 / gated 预检 / 失败中止；
> `generate` 新增 `options.provider` 供切换后的能力预检使用；对话历史按工作区持久化
> （`web/studio/chatSnapshot.js`，任务气泡不落盘、中断态收敛），`agentThreadMessages` 回写
> Agent 产物路径；聚焦视图「继续涂抹」打开工具后自动退出聚焦。测试：`check-client-logic` 97→98、
> `check-client-chat` 23→28、`chat-timeline` 5→9、`agent-runtime` 12→14，`check-client-shell` 55 /
> `check-client-locale` 835 键保持通过。

1. **助手显式参考图入口（与左栏表单同源共享）**：
   - **共用槽位状态**：`ChatPanel.jsx` 与 `Rail.jsx` 共用 `form.form.references`（单轨面板双形态同源），消除此前“表单挂了参考图、助手看不见却在提交提案卡时暗中带出去”的割裂。
   - **界面呈现与入口**：在聊天输入区（`.ofs-chat-dock`）上方新增轻量的参考图条与 `+ 参考图` 操作（支持本地选择图片经 `POST /api/import` 落盘入槽、从已加载作品选择、或直接拖拽 PNG / JPEG 进输入区，上限沿用 `LIMITS.referenceImages.maxCount`）；槽位非空时在输入区上方直接展示带 `×` 移除按钮的缩略图条，用户随时可见可摘，并附轻量角色标注（如「作为参考生新图」），避免与右侧「舞台当前图」混淆或遗忘旧参考图。
   - **焦点隔离兼容**：当舞台处于 §5.23（M2.6）导入图锁定态时，助手输入区与参考图入口随同锁定；解锁（点「新建创作」或舞台「设为参考图」）后恢复可用。
2. **实时上下文与模型目录补全（`shared/models-guide.js`、`server/agent/prompt.js`、`server/routes/agent.js`）**：
   - **模型能力摘要补全**：`modelUsageLine(preset)` 补充声明 **`supportsReference`（支持原生参考图）**、**`providers`（如 `仅 Colab`）** 与 **`gated`（需 HF Token）** 标签，让模型从目录本身即可判断每款模型是否能接参考图、属于哪个算力来源、是否受 Token 门控及稳态耗时。
   - **已配置后端与凭据实时账本**：`/api/agent/chat` 汇总各算力来源的凭据配置与运行状态注入 Layer 2（例如：哪些后端已配置可用 / 未配置、当前生效的是哪个后端、当前云端会话处于休眠/排队/已就绪、以及 `hfTokenConfigured` 是否已配齐），并客观告知**远端为单例会话，跨后端切换意味着关闭当前实例并重新冷启动**。
   - **传真实参考图路径 & 区分舞台焦点**：前端在请求体 `references` 中传真实工作区相对路径列表（`string[]`，非仅数量），Layer 2 明确分开展示「舞台当前图（`stage`）」与「待生成参考图槽（`references`）」，使 Agent 无论是出提案卡还是直接调用 `imagen_generate` / `imagen_batch` 都能拿到真实路径，并在两者同时存在且意图模糊时主动询问。
   - **跨后端可见的目录过滤**：`buildAgentSystemPrompt` 按**所有已配置好凭据的后端集合**（而非仅当前单个 `provider`）过滤可推荐模型目录（未配置凭据的后端模型不放入推荐范围）；同时注入当前表单选中的 `presetId`（及是否支持原生参考）。
   - **非僵化引导目标**：Prompt 只约定高层意图——当用户挂载了参考图时，优先选用支持原生参考的模型（若当前模型不支持，在提案说明里如实告知为何改选，或提示何时更适合用舞台重绘）；当另一已配置后端的模型明显更契合（如参考一致性/文字排版需求）时，权衡当前热机与冷启动成本（以及 HF Token 是否就绪）向用户提出切换建议；未配置 LLM 时的 `localProposal` 兜底在 `references` 非空且当前模型不支持时，也优先改选当前后端支持原生参考的预设。
3. **跨模型与跨后端推荐的「一步到位」落地（`ChatPanel.jsx`、`useChatThread.js`）**：
   - **卡片按钮按实时状态动态判定**：提案卡主按钮是「按此生成」还是「切换到 {目标后端} 并按此生成」，必须根据**实时 `compute.provider` 与卡片 `presetId` 的可用后端集合动态计算**（不把按钮文案写死在历史消息里），确保手动切换后端或执行完一步切换后，线程里既有卡片的按钮状态依然准确。
   - **同后端改选模型**：AI 在 `ui_propose_generation` 提案卡选择支持当前任务的目标 `presetId` 并附带简明 `notes` 说明；卡片顶部模型胶囊明确标注推荐模型，点击 **「按此生成」** 自动切换预设并携带当前参考图提交（同时确认未锁种子且卡片未指定种子时，不误继承左栏残留的旧固定种子）。
   - **跨后端一步到位与队列护栏**：当提案卡推荐的 `presetId` 只能运行在另一个已配置后端（例如当前为 `kaggle`，提案模型为仅 `colab` 的 `qwen-image-2.1` 或 `flux2-klein-9b`）时：
     - 提案卡主按钮明确呈现为 **「切换到 {目标后端} 并按此生成」**。会话仍为单例，轮到新来源任务时才替换会话并冷启动；切换查看和提交排队本身不关闭旧会话。
     - **在途任务保护（2026-11-29）**：当前已有任务运行或排队时允许新来源提案入队，各任务固定自己的 `job.provider`，当前任务完成后才切源执行。手动「启动/连接」跨源及运行中重排另行提示并拒绝，不拆已有任务正在使用的会话。
     - **执行顺序**：点击后前端先检查跨后端门控（如目标模型为 `gated: true` 且未配置 HF Token 时提前给出提示），再依次执行 **`POST /api/settings` 保存 `provider` 并刷新状态 → 切换目标 `presetId` → `generateIntent` 携带明确 `provider` 提交生成**；保存失败立即中止并保留错误，不发生成请求。
   - **跨后端卡片上的「带入参数面板」保护**：若目标 `presetId` 属于另一后端而用户点击次按钮「带入参数面板」，不应静默把当前后端不可用的预设写进左栏表单（也不应越权静默切走用户当前的云端会话），而是提示需要切换后端、或保持当前后端并回落到兼容预设（同时 toast 说明）。
   - **推荐模型归属校验**：`ui_propose_generation` 与 `normalizeModelHint` 在跨后端可推荐场景下，允许目标 `presetId` 来自**任意已配置好凭据的后端**（仍剔除 `inpaintOnly` 与未配置后端的模型）。
4. **顺手收口的已知助手上下文与稳定性问题**：
   - **Agent 直接生图产物回写历史**：`agentMessagesFor()` 将 `kind === 'agent'` 气泡中已生成的图片路径（`msg.images`）以轻量文本摘要带入下一轮对话历史，避免“让助手直接画了一张图后紧接着说把它放大，下一轮却找不到路径”。
   - **聚焦态与工具镜像衔接**：在单图聚焦视图下点击「继续涂抹」并在舞台提交后，退出聚焦返回线程或给出进度直达提示，避免进度卡片被聚焦视图遮住。
   - **对话历史按工作区持久化与删图容错**：`chatSnapshot.js` 提供 `sessionStorage` 级 L1 瞬时恢复，Host 侧新增 `GET/POST /api/chat`（`server/chat-store.js` → `<workspace>/.aigc-studio/chat.json`，`CHAT_HISTORY` 上限 50 条 / 256 KiB）提供跨 Electron 重启端口变更的 L2 持久化（切工作区不串记录，「新建对话」同步清空）；若线程里早期卡片引用的图片已在画廊被删除，缩略图渲染需有安全占位（`onError` 降级）且点击时安全提示而非切到空路径。
   - **Kaggle 本地凭据感知**：`server/app.js` 的 `backendSummaries` 在未运行在线 `probe` 时也会通过 `hasLocalKaggleCredentials(ctx)`（纯本地读环境变量与凭据文件，零网络请求）判定本机是否已配好 Kaggle 凭据，使 Colab 下也能准确向 Agent 呈现可切回 Kaggle。
5. **实施与测试清单**：
   - 协议与逻辑：`shared/models-guide.js`、`web/logic/intent.js`、`server/intent.js`（本地兜底参考图适配）、`server/agent/prompt.js`、`server/agent/agui.js`、`server/routes/agent.js`、`server/app.js`（暴露后端已配置摘要与 `hfTokenConfigured` 给 agent 路由）；
   - 客户端交互：`web/studio/ChatPanel.jsx`、`web/studio/hooks/useChatThread.js`、`web/studio/useStudio.js`、`web/dict/zh.js`、`web/dict/en.js`；
   - 测试：`test/agent-runtime.mjs`、`test/check-client-chat.mjs`、`test/reference.mjs`、`test/check-client-locale.mjs` 补充覆盖助手页挂载/移除参考图、真实 `references` 路径透传、本地兜底适配参考图、动态卡片按钮计算、跨后端「切换并按此生成」原子流转/在途任务拦截/Token 门控预检/失败中止、「带入参数面板」跨后端保护、Agent 产物路径进历史、工作区隔离持久化，以及未配置后端不进入推荐目录。


### 5.25 第二十一批交互收敛（左栏草稿因果对齐、光桌分叉取景态与参考图飞入动效，已完成）

> 背景：此前左栏顶部的「基于此图：…」「已修改… · 尚未生成」横幅既重复说明已知信息，又让用户无法直观区分“修改左栏是否会改掉右图”。本批改由布局、动作文案、舞台空间层次与显式参考图动效直接传达因果。

1. **移除顶部状态横幅，确立顶/底与就地信号分工**：
   - `Rail.jsx` 移除 `.ofs-tuning` / `.ofs-tuning.is-draft`（同步清理 `studio.rail.tuning*`、`studio.rail.draftStatus*`、`studio.rail.draftChange.*` 词典键）；保留 `studio.lock.*` 导入图硬锁定引导。
   - `web/logic/form.js` 新增纯函数 `formSectionChangesOf(form, baseline)`；`Fieldset.jsx` 支持 `changed` 标示（6px `.ofs-fieldset-dot` + 微弱版口线着色），应用于「参考图 / 画面设置 / 排除项 / 高级设置 / 张数」，**「提示词」分区刻意不亮圆点与不变色**。
   - 当基于当前作品有未提交改动时，`PromptSection.jsx` 标题行右端出现 `重置参数`（`studio.rail.restoreOriginal`，零垂直占位）；页脚保持单一主按钮，文案切为 `生成新图` / `生成新视频`（`studio.generateNew*`）。
2. **光桌分叉取景态（`Stage.jsx` + `stage.css`）**：
   - 当 `workspaceMode === 'work'`、存在未提交表单改动（`draftView.active && draftView.source`）且未进入工具编辑 / 拉帘对比 / 锁定态 / 在途提交时，舞台进入 `.is-draft-fork`：原图 `.ofs-print-slot` 缩退微倾（悬停回浮），前景叠出跟随 `--ofs-fork-r` 过渡的虚线取景框 `.ofs-fork-frame` 与 `将生成新图 · {spec}` / `将生成新视频 · {spec}` 徽标；通过 `usePresence(isDraftFork, 220)` 实现可逆退场。
3. **作品切模型 / 设为参考图收口与抛物线飞入动效**：
   - `useStudioForm.js` 新增 `startNewDraftFromWork()`，`useStudio.js` 的 `applyModePreset` 与 `useAsReference` 在作品态触发时统一切入新建画布取景态；目标预设支持原生参考图且源作品非视频（`web/logic/reference.js` 过滤视频路径与 `mediaType === 'video'`）时自动携带该图进参考槽。
   - 新增 `web/studio/ReferenceFlyOverlay.jsx`，仅在显式「设为参考图」或「在作品上切换支持原生参考的模型」且目标路径匹配当前舞台图像时，使用 WAAPI 播放 580ms 非线性抛物线（上抛 → 下落 → 填充放大回弹）副本飞入左栏/助手 `[data-ref-path]` 槽位；减弱动态或无 DOM 测试环境自动跳过动效。
4. **验证记录**：`check-client-logic.mjs`（补充 `formSectionChangesOf`）、`check-client-draft.mjs`（补充就地亮点、顶部重置、`.ofs-fork-frame` 与切模型进新草稿）、`reference.mjs`（补充视频拦截与参考入槽）均通过；`npm run build`、`npm run test:contract`（3/3 步）与 `npm run test:client`（22/22 步）全绿。

### 5.26 第二十二批交互补充（资产工坊页、三段式导航与抹除背景，M4.2a）

> 背景：出图之后的高频加工（抠图、平铺、切片、矢量、像素修正）此前没有落点——要么塞进舞台动作坞污染创作参数，要么只能导出到外部工具。本批新增独立「工坊」页与复合资产包，把加工产物折叠回作品库与版本树。

1. **三段式导航（`TopBar.jsx`）**：顶栏由 `[创作 ▾ | 作品库]` 扩展为 `[创作 ▾ | 工坊 | 作品库]`。`创作` 仍是带下拉的创作类型入口（图片生成 / 视频生成，菜单高亮落在创作段）；`工坊` 进入 `.ofs-workshop` 整页视图；原「画廊」文案统一改为「作品库」（`studio.tab.gallery` = 作品库 / Works）。滑动指示条按 `data-thumb-key`（`studio / workshop / gallery`）定位，`ui.view` 新增 `'workshop'` 并纳入 sessionStorage 恢复白名单。**单击语义**：从作品库 / 工坊单击「创作」直接返回工作台并保留上一次的创作类型（上次是生图就回生图、是视频就回视频），不弹类型菜单、不需要二次确认；只有已经在创作页时点「创作」才开合类型菜单（用于切换生图 / 视频）。
2. **工坊页结构（`web/studio/workshop/`）**：
   - `Workshop.jsx` 编排三段：`.ofs-workshop-head`（六枚工具胶囊 `button.ofs-workshop-tool[data-tool]`：像素对齐 / 序列帧切片 / 无缝平铺 / SVG 矢量 / 抹除背景 / PBR 材质拆解，附 `返回创作`）、`.ofs-workshop-body`（左栏 `.ofs-workshop-side`：最近图片作品 `.ofs-workshop-work` + 本地上传 + `.ofs-workshop-params`；右侧预览 canvas + 棋盘格 + 网格 + 通道条 `.ofs-workshop-channels`）、`.ofs-workshop-foot`（`.ofs-workshop-save` / `.ofs-workshop-export` / `.ofs-workshop-status`）。
   - `WorkshopParams.jsx` 按工具渲染参数：像素对齐（自动探测格距 + 像素格距 / 颜色数 / Alpha 阈值 / 放大倍数）、序列帧（行数 / 列数 / 帧间隔 / 跳过全透明帧）、平铺（接缝读数 + 混边开关与强度）、SVG（颜色精度 / 噪点过滤 / 色彩模式 / 层叠方式 / 曲线模式）、抹除背景与 PBR（模型卡带协议标签与步数）。
   - `WorkshopStage.jsx` 负责预览：棋盘格透明底、网格叠加、2×2 平铺、rAF 逐帧动画、通道切换（原图 + `item.channels[]`）；`pixels.js` 封装 canvas 桥与 `web/logic/workshop.js` 纯算法的环境判空包装，Node 渲染测试可安全挂载。
3. **预览与应用分离**：调参只更新预览（防抖 180ms），永不写盘；点「应用」才产出可保存结果（`.ofs-workshop-status` → `结果 W×H · 可保存`）。保存时把主图 + 附属通道提交 `/api/workshop/save`，`base.path` 传当前源作品以继承版本树；成功后 toast 并把焦点切到新作品（导出 ZIP 立即可用）。
4. **舞台动作坞第三组（`ImageDock.jsx` / `Stage.jsx`，历史实现记录）**：动作坞新增 `.ofs-dock-group[data-group="asset"]`：`抹除背景`（`.ofs-dock-cutout`）与 `进工坊 ↗`（`.ofs-dock-workshop`）。当时记录的「商业 API 来源下禁用抹除背景」已由 §5.30 的算力作用域分层取代；当前可执行来源由本机 CUDA 能力及工坊云端路由决定，不因创作页选择 `cloud-api` 而禁用。
5. **抹除背景（GPU Worker）**：默认 `RMBG-2.0`（质量优先 · 非商用）与可选 `BiRefNet`（极速 · MIT），只在模型卡与提示里标注许可，不弹窗阻断；结果落成带 `cutout` 通道的复合资产作品，透明底用棋盘格检查白边。
6. **验证记录**：`check-client-workshop-logic.mjs` 13 项（含 >4096 色 Oklab 分箱回归）、`check-client-workshop.mjs` 8 项、`image-tool-render.mjs` 16 项、`check-client-tools.mjs` 27 项、`host-workshop.mjs` 14 项全部通过；真实浏览器端到端冒烟（导入 → 像素对齐 / SVG / 序列帧 / 平铺保存 → ZIP 导出 → 动作坞进工坊）15/15 通过。

### 5.27 第二十三批交互补充（像素对齐、序列帧切片与 PBR 拆解，M4.2b）

> 承接 5.26：工坊骨架就绪后补齐三类「专业加工」的算法质量与通道级预览。

1. **SOTA 像素对齐（`web/logic/workshop.js`）**：边缘梯度投影按相位求周期对比度自动探测真实格距与相位（低采样数收缩惩罚避免误判整数倍；无周期结构回退 1px），最近邻按格心重采样后做 **Oklab** 感知调色盘量化（加权中位切分给初始中心 + K-Means 精修；超过 4096 色走 4bit 分箱控制规模），Alpha 按阈值硬边二值化；输出尺寸 = `round(width/cell) × round(height/cell)`，`scale` 只做整数倍最近邻放大。UI 同时提供「自动探测」与手动格距，低置信度时以读数提示。
2. **序列帧切片与动画预览**：按行 × 列切帧（可跳过全透明格），画布叠加网格线与逐帧 rAF 播放；「应用」后同时产出 `spritesheet`（PNG）与 `atlas`（Aseprite 兼容 JSON，字段 `frame / trimmed / spriteSourceSize / sourceSize / pivot`，与 Worker 侧 `slice_sprite_sheet` 同口径）两个通道。
3. **PBR 材质拆解与通道切换条**：任务提交 `pbr`（`Marigold` 原生基线 / `Ubisoft CHORD` 研究许可；步数按契约钳制），完成后的作品主图为 `albedo`，另带 `normal / roughness / metallic` 通道；工坊右侧通道条按 `item.channels[]` 渲染「原图 + 四通道」缩略图，点选即切换主画布预览，棋盘格用于检查透明与法线方向。
4. **无缝平铺**：2×2 平铺预览不写盘；接缝用左右 / 上下边 RGB 平均绝对差（MAE）量化并给出「可无缝平铺 / 建议混边」读数，混边按半格滚动 + 余弦交叉渐隐（与 `game_ops.blend_seamless_edges` 同口径）。
5. **GPU 链路与验证**：`tool=remove-bg|pbr` 进入现有串行队列（校验模型白名单 / 源图边界 / steps），`Marigold` 与 `Ubisoft CHORD`（需 HF 协议授权与 Token）均已在 Worker 端接入并产出固定四通道顺序；`host-workshop-gpu.mjs`（9 项）、`test/worker/test_workshop.py` 与真实 Kaggle T4 端到端链路均已验证。

### 5.28 第二十四批交互补充（工坊静默感知、应用即落盘与 `workshop` 版本语义，M4.2c）

> 承接 5.26 / 5.27：工坊「能加工」之后，解决它与其他界面之间的三处割裂——按用途找工具靠猜、本地算子与 GPU 算子是两套保存心智、工坊产物在版本树里被当成「整图重绘」。以下为主旨，逐条实施记录见 [`WORKSHOP_GUIDED_UX_AND_PERCEPTION_PLAN.md`](archive/completed-plans/WORKSHOP_GUIDED_UX_AND_PERCEPTION_PLAN.md) §6。

1. **单行分栏顶栏 + 静默感知（Phase 1b）**：`.ofs-workshop-head` 压到单行，六个工具按 `平面与提取`（抹除背景 / SVG 矢量 / 无缝平铺）与 `游戏与 3D`（像素对齐 / 序列帧 / PBR 拆解）分栏**一次平铺**，两枚独立胶囊各带滑块；去掉标题块、`返回创作` 按钮与 6 枚场景芯片，感知改由 [`web/logic/workshopPerception.js`](web/logic/workshopPerception.js)（L1：`preset.sceneTags` + `rootPrompt` / `rootPresetId` 溯源 + 256px 采样像素特征，Choice / Noul / Score 三原语，`<10ms`）在后台决定首屏工具与推荐点；完整画作只在画布顶边飘一条可关闭的「返回创作台精修」轻提示。
2. **参数卡的工具说明（Phase 1b / 后续打磨）**：说明与 Before/After 示意图收进标题行 `?`（无偏好时默认展开，可点 `?` 收起并记 `localStorage`），探测读数保持单行；模型许可内联在「模型」标签行右侧，受限模型提醒仅在选中时出现。
3. **取消底栏，统一「预览不写盘，应用即落盘」（Phase 1c）**：删除 `.ofs-workshop-foot`（保存到作品库 / 导出 ZIP / 状态行）；本机算子点 `应用`、矢量点 `生成 SVG` 后直接 `POST /api/workshop/save` 落盘并切焦点到新作品（调 `actions.workshopSaved` + 全局 Toast），失败保留结果并在参数按钮下方留一行原因；GPU 算子的排队进度与报错同样落在这行小字上，完成走 Toast。`GET /api/workshop/export` 契约保留。
4. **接力胶囊迁入画布操作区（Phase 1c）**：`.ofs-workshop-canvas-actions` 同排左侧只放 1 个最匹配的下一步（`继续：拆解 PBR 材质 ›` 等），因已自动落盘，点击直接带着新作品切工具；只有测试注入 / 老数据里未落盘的 `result` 才兜底「先落盘再切焦点」。
5. **版本树 `workshop` 独立语义（Phase 1c）**：[`web/logic/lineage.js`](web/logic/lineage.js) 的 `LINEAGE_KINDS` 增加 `workshop`，判定顺序 `upscale → outpaint → inpaint → workshop → img2img/text`，节点透传 `workshopTool` / `channelCount`；`remove-bg` / `pbr` 在途任务同样判为工坊加工（`workshopToolOfJob` 映射到 `cutout` / `pbr`）。[`VersionPanel.jsx`](web/studio/filmstrip/VersionPanel.jsx) 按工具选图标、优先显示具体工具名，行摘要显示「工具名 · N 通道」，不再把 `cutout` 这类英文 slug 当生成提示词；工坊产物仍挂在来源作品的 `sourceImage` / `rootImage` 下，不另起作品卡。
6. **两处体验缺陷修复（Phase 1c）**：胶囊滑块改用 `background: #fff` + `mix-blend-mode: difference`（胶囊 `isolation: isolate`），文字不随选中态换色、由滑块就地反相，切换过程中不再出现白字落在浅色轨道上；`useSlidingThumb` 在容器里没有当前项时停用过渡，焦点换回另一枚胶囊时直接落定。最近作品由 4 列 + 高度封顶 + 内部滚动改为 **3 列 × 2 行、最多 6 张**，缩略图回到 ~84px、卡片高度恒定，不再出现半行裁切。
7. **端侧 L2 渐进感知（Phase 2）**：工坊在 L1 首屏态之后把 256×256 RGB 发给本机 Host，用
   MobileCLIP-S0 FP16 图像编码 + 静态场景 / Noul 锚点返回语义结果；仅在高置信度且不推翻像素硬证据时
   微调一次工具，用户已手动选择则迟到结果完全丢弃。模型按需下载并校验，失败静默保留 L1。
8. **验证记录**：`test/lineage.mjs` 19 项（工坊节点 + 在途 `remove-bg` / `pbr` 幽灵行）、`test/check-client-workshop.mjs` 29 项（应用即落盘成功 / 失败、`生成 SVG` 落盘、GPU 参数、新位置接力、版本面板工坊行与幽灵行、L2 渐进融合）、`test/check-client-workshop-perception.mjs` 25 项、`test/host-workshop-vision.mjs` 10 项、`test/check-client-logic.mjs` 新增「底栏键已清理」断言；客户端全组、契约与生产构建通过。Host 全组 37/38，工坊相关三组 34/34；唯一失败为 `smoke-image` 因本机已有 AIGC Studio 实例占用单实例锁（环境项）。

### 5.29 第二十五批交互补充（深度空间滤镜与双轨动态打光，M4.2e）

> 承接 5.26–5.28：工坊在「平面 / 游戏资产」之后新增第三个领域 `光影与空间`，把深度图变成一次推理、多玩法复用的空间底座。

1. **两个聚合工具**：`depth-fx`（空间滤镜）与 `relight`（动态打光）平铺在第三枚胶囊；工具条仍保持单行，窄屏横向滚动，不折叠、不下拉。
2. **深度状态条**：首次使用显示本机 `DA3-Small` / 云端高质量两种来源；计算完成后显示来源与耗时。已有 `depth` 通道的作品直接复用，不再推理。
3. **空间滤镜四模式**：
   - 雾效：四套预设、雾色、滤色 / 自然混合、起雾距离、贴地低雾、雾面高度；画布单击放置聚雾 / 散雾锚点，柔性画笔可拖动涂抹，前景低于起雾距离保持清晰。
   - 大气透视：远景减淡、去饱和、反差与空气色。
   - 景深：点击画布设置焦平面，调整对焦容差与最大散景，可切换移轴微缩模型。
   - 视差：机位呼吸预览，可在画布拖动镜头并落成当前静帧。
4. **物理打光**：工坊优先读取当前版本链的 PBR 四通道；没有时明确提示「原图 + 深度法线近似」。画布上拖动光球，实时改变方向、色温、主光强度、轮廓光和环境补光；WebGL shader 优先，CPU 同方程兜底，应用后落盘 `relit + depth + normal`。
5. **AI 环境光重绘**：切到第二轨道后选光线预设或写环境光提示词，提交 `relight` GPU 任务；`IC-Light` 以非商用静默标签展示，请求带 `prompt / steps / cfg / seed / preset`，完成后作品自动进版本树。
6. **版本与落盘**：深度任务保留源画面为主图，`depth / normal` 只进通道；空间滤镜落 `depthfx`，动态打光落 `relit`。这样从版本树重新打开时不会把灰度深度图误当作品主图。

### 5.30 第二十六批交互补充（算力与模型作用域分层：顶栏收敛创作域、工坊/3D 云端自治，已实施）

> 状态：已实施（2026-11-29；对应 `算力与模型作用域分层` ROADMAP 项，方案与验证记录见 [`WORKSHOP_HYBRID_COMPUTE_PLAN.md`](archive/completed-plans/WORKSHOP_HYBRID_COMPUTE_PLAN.md) §9）。自动模式的云端 GPU 优先级为活跃云 GPU 会话 → 创作云 GPU 来源 → 已配置云 GPU → Kaggle；自动结果不持久化。
>
> **3D 语义重构（2026-12-06）**：图生 3D 已迁入「创作（图片 / 视频 / 3D）」域，左栏默认开启本机自动去背，面板内独立的 `workshopCloudProvider` 下拉框已移除；执行节点由 Host 按工具能力自动借用，顶栏算力胶囊实时展示借用状态，详见 [`3D_CREATION_SEMANTICS_REDESIGN.md`](archive/completed-plans/3D_CREATION_SEMANTICS_REDESIGN.md)。

1. **顶栏模型选择卡（`ModelCardPicker`）限定创作域**：模型选择卡只服务「创作」页左栏的生图 / 视频预设，切到「工坊」或「作品库」时从顶栏收起，避免非创作视图产生“模型预设会影响工坊 / 3D”的心智干扰。
2. **创作算力与工坊/3D 执行路由解耦**：顶栏选择的 `compute.provider` 语义收敛为**创作页主算力路由**（生图 / 视频）；工坊端侧算子、本机 CUDA 算子与需云端 GPU 的工坊任务均不受创作页所选 `cloud-api` / `local-gpu` 阻断，且执行工坊任务绝不回写或篡改创作页的 `compute.provider`。
3. **统一云端算力路由（含 3D）**：
   - `mesh3d` 与云端工坊算子的执行来源由 Host 按工具能力解析；创作来源为 `cloud-api` / `local-gpu` 时不拦截任务，也不改写创作来源；
   - 旧客户端显式 `workshopCloudProvider` 仍被 Host 兼容解析，现行客户端不再下发或持久化；
   - 自动模式依次复用活跃云 GPU 会话、创作云 GPU 来源、已配置云 GPU 来源，最后回退 Kaggle；自动结果不写入偏好；
   - 3D 任务的实际节点在顶栏算力胶囊展示「借用中」，点击胶囊可切换节点、查看日志或关闭计费实例。
4. **全局算力监管与借用会话防隐身**：切入「工坊」与「作品库」后，顶栏仍保留算力胶囊、队列与设置入口以统一监管全局串行队列和远端会话生命周期；当后台活跃云端会话（例如 3D 任务借用了 `kaggle` 或按秒计费的 `salad`）与创作配置 `compute.provider`（如 `cloud-api`）不一致时，顶栏算力胶囊需显式露出借用中的活跃会话状态并直达日志与关机/断开按钮，防止出现隐形计费或配额占用。
   - 会话快照提供 `startedByJob` / `startedByWorkshopJob` / `workshopUsed`；`session.json` 可选保存 `startInitiator` 与 `workshopUsed`，旧记录缺字段时分别按 `null` / `false` 恢复。仅云端工坊任务标记云会话，本机 CUDA 工坊任务不会。

### 5.31 创作上下文与可恢复操作（2026-11-29）

本节更新此前关于新建、切模型、导入锁定及作品库主点击的约定，以本节为准。

1. **切换不清输入**：助手尚未发送的文字属于工作区对话状态；切换参数表单、作品库、工坊后仍保留。切换工作区隔离输入，返回原工作区可恢复。
2. **换模型只换配置**：保留当前作品、提示词、种子与显式参考图，按目标模型调整必要的兼容参数。不自动把当前作品加入参考槽、不自动新建画布；使用原图必须点击“设为参考图”。
3. **新建创作保留旧稿**：先托管当前表单，再打开空白画布并保留当前面板模式。空白画布只有提示词、用户手写排除项或参考图时才建立草稿；单独切模型、画幅、张数等设置不产生草稿卡。多份空白草稿在作品条显示为“保留的草稿”，可点回恢复；同一段提示词（或同一组参考图）只保留一张草稿卡，精度、画幅、种子等参数微调折叠进同一张卡，历史草稿最多保留 8 份不同内容。点自己正在运行的任务卡且创作内容未变时保留当前精度，不生成草稿副本。表单或助手发布成功会清理同提示词的当前草稿与历史副本，其它不同提示词的草稿及等待期间新写的内容保留；卡片读数来自对应草稿快照。恢复旧会话时过滤空参数快照、重复副本、同提示词副本和明确已提交的当前草稿。
4. **清空对话可撤销**：单会话入口明确命名“清空对话”，保留最近一次清空前的消息和未发送文字供撤销，恢复入口跨面板切换保留。清空和恢复按顺序写入持久化，旧请求不得回填已清空的线程；撤销能力限当前挂载会话，不承诺跨应用重启。
5. **导入图限制作用域**：无原始生成参数的图片仍禁止按原参数重抽，但允许助手输入、澄清、参考图操作及用户确认的新提案。提交新提案进入新画布流程，不把导入文件名当原始提示词。
6. **作品库就地预览**：图片与视频主点击就地打开大图/播放预览，“在工作台打开”和“重绘编辑”才进入创作台。返回作品库保留搜索词、模型/收藏筛选与滚动位置；切换工作区不沿用旧库筛选。
7. **明确生成对象**：作品动作“再抽一张”使用该作品原参数、随机种子与单张数量，不使用左栏改动；提示文字说明此区别。助手模式只保留助手内灵感入口，避免同时修改隐藏表单。

### 5.32 模型与出图档位的目标交互（2026-11-30，Host 显式绑定已实现、自动推荐与 UI 待迁移）

实施契约、当前模型盘点与验收见 [MODEL_TIERS_AND_RUNTIME_PLANS.md](plans/MODEL_TIERS_AND_RUNTIME_PLANS.md)。本节定义整体目标，当前已实施范围以下面的 Host 进展为准。

2026-11-30 Host 实施进展：新方案请求已支持档位/旧精度一致性校验、入队固定 plan 修订、精确历史身份复现、准备/启动/生成和产物绑定；旧请求保持兼容。指定本机 HTTP 链路已验收，自动精度推荐与 UI 迁移尚未上线，详见 [Host 第二阶段记录](archive/reports/MODEL_RUNTIME_HOST2_REPORT.md)。

后续环境接入：`POST /api/runtime-plan/preview` 只读采集当前来源的引擎、设备资源与已校验文件缓存；生成/启动/准备复用同一事实来源，异步提交在探测前固定来源与请求。未连接云端不租机，核显共享内存不当作独立显存，未知资源不显示就绪。历史证据已关联，RealVisXL 指定设备为 product 级；自动推荐仍待资源范围验收，见[环境记录](archive/reports/MODEL_RUNTIME_ENVIRONMENT_REPORT.md)。

云端档位状态：Klein 极速与 Qwen 档已有各自范围内的固定链路验收。Klein Base 已校验固定权重并完成双 T4 模型加载，但尚无 Host 出图结果，因此保持未验收且不自动推荐；这不改变已通过档位的状态。详见[云端验收记录](archive/reports/MODEL_RUNTIME_CLOUD_ACCEPTANCE_20261130.md)。

1. **模型 + 体验档位**：用户选择模型；单方案模型直接采用默认，有经过验证的区别才提供极速/质量。原版、蒸馏、Q4/Q8和运行引擎由内部执行方案维护，不作为默认必选项。
2. **方案自动、后果透明**：先在当前已选来源内匹配精度/引擎，后续再按算力偏好与授权预算跨源。界面显示就绪、增量下载、合理依据的等待/费用与解决动作；切换模型/档位本身不启动或租机。
3. **不静默改变意图**：模型身份、明确档位、参考图数量、透明输出与适配器需求必须满足；资源不够时解释并提供用户动作，不自动换成另一模型、降档或切收费来源。
4. **历史可追溯**：Host统一解析，下载/启动/生成引用同一执行方案修订，入队时固定来源和参数；作品记录模型、档位、实际方案及运行环境。旧 `variantId` 明确兼容，不补写不存在的历史方案。
5. **分阶段交付**：先数据契约与兼容解析，再固定来源下的档位体验，再硬件/预算内推荐。现行云端全精度、本机GGUF与队列/会话规则在对应阶段验收前继续有效。

### 5.33 创作输入分层、完成绑定与作品集合（2026-12-03）

1. **创作输入与运行配置分层**：提示词、负向词、参考图、画幅、张数、风格属于创作输入，参与脏判定、草稿身份与分叉预览；精度档、随机种子、步数、CFG 属于运行配置，仍随表单保存并进入生成请求，但单独变化不标脏、不新起草稿、不触发“生成新图”语义。两者在提交时合并为同一份请求体。
2. **完成后绑定收口**：显式新建画布的任务完成后，若表单没有新的创作改动，自动回填新图参数并绑定来源，“还原原图 / 继续微调”立即可用；若用户已在写下一轮内容，则保留输入并提示新图已就绪，不强行覆盖。
3. **草稿退路**：保留的空白草稿卡提供逐份“放弃”入口；草稿另写一份 localStorage 快照，应用重启后仍可接着写，超过 30 天自动丢弃。放弃草稿只移除槽位，不改动当前画布。
4. **作品集合**：Host 在 `library.json` 中持久化 `collections`（`id / name / paths / createdAt / updatedAt`），通过 `POST /api/library/collections` 支持创建、重命名、删除、批量加入与移出；删除作品时同步摘除集合内的失效路径。集合是路径引用，删除集合不删除作品。
5. **集合筛选与批量导出**：作品库按集合筛选，批量选择托盘提供“加入集合 / 移出集合”；“导出清单”生成 `aigc-studio.collection.v1` JSON（相对路径、提示词、模型、宽高、种子与生成参数），不写本机绝对路径；`POST /api/library/export` 把所选图片与同目录 `meta.json` 打包下载。复制绝对路径仍作为并行入口保留。

### 5.34 镜头接力工作台与「从尾帧续写」（2026-12-09；2026-12-10 工作台重构）

1. **默认收起、展开即工作台**：单段看片且无活跃接力链时，视频下方只保留一条紧凑单行入口条，直接提供「从尾帧续写下一段」与「多段拼接…」两个明确意图；点击「多段拼接…」或触发续写即展开工作台并自动将当前视频置为 `#1`，移除头部重复按钮与单卡上误导性的重抽图标。
2. **双路径统一于末端扩展槽**：展开工作台后，链条末尾的虚线扩展槽并行提供「从 `#N` 尾帧续写」与「+ 从作品库选片段」。后者复用 `WorkPickerModal`（`mediaFilter="video"`、`excludeConcat`），支持一次多选历史视频并按序追加到链尾、调序、连续预览与 FFmpeg 无损拼接导出。
3. **续写上下文与焦点闭环**：点击续写后先锁定来源段尾帧（当前舞台正播放该段时直接复用 `<video>`，否则离屏加载并 seek 尾帧后释放，确保不抽错段），以隐藏参考帧落盘（`POST /api/import` 带 `purpose: "frame_ref"`，`meta.hidden = true`，`/history`、`/history/tree`、胶片条与画廊整条跳过；主动「取首帧 / 取尾帧」仍正常入库），切入 `VideoDraftStage` 展示锁定尾帧、上下文与「聚焦动作词输入 / 回到 `#N` 预览」，并自动聚焦左侧提示词编辑器。
4. **跨视图持久与防串台**：接力工作台状态由独立 Zustand Store（`useShotStripStore`）维护，切去画廊再切回创作页不丢失，切换工作区时级联清空；工作台展开期间若预览链外视频，顶部显式展示「加入末尾 / 以此新建接力」上下文横条（旧链 ≥2 段或有草稿时需二次确认，按唯一路径重置确认态），不再把主按钮劫持成旧链草稿。
5. **收编有据**：只有真正由当前草稿尾帧派生的新视频才会被收进接力条并收起草稿卡；编辑草稿期间点看无关旧视频不会误吞草稿。

### 5.35 第二十七批交互收口（左栏整图重绘与舞台画布工具分域，2026-12-13）

1. **统一左栏槽位**：`useFormStore` 的 `references` 同时承载原生参考和单图底图，不复制第二份图片状态。
   `supportsReference === true` 时保持多图槽且不显示强度；`!supportsReference && supportsImg2Img && !inpaintOnly`
   时将同一槽位显示为单图底图，文件导入、从作品选择、作品拖入槽位及作品条拖放全部沿用现有动作，挂图后显示
   `LIMITS.strength` 范围内、步进 0.05 的滑块。其他预设空槽时隐藏该节；已有图时保留内容、提示能力不匹配并拦截生成。
2. **模型切换与多图保护**：SDXL 单图与 FLUX.2 / Qwen 原生多图共享并保留槽位数据，只切换能力呈现。多图切到单图
   模型时明确提示并提供「仅保留第 1 张」动作；生成预检要求恰好一张，不静默裁图。移除最后一张图后强度值保留，
   供下次单图重绘继续使用；新建创作按契约默认值重置。
3. **生成体与能力预检**：单图模式生成 `reference: { path, strength }`，原生参考模式生成 `references: string[]`；
   单图不输出 `references`，原生多图不输出单图 `reference`。ControlNet / 姿势可与单图底图共同提交，但仅在当前 Worker
   或本机能力协商通过时放行；本机还需 ControlNet 权重和运行内存就绪。原生多图继续与 ControlNet 互斥。任何非空
   参考槽都与 Hires Fix 互斥，面板与生成前预检使用同一规则。商业 `cloud-api` 不支持单图重绘，客户端明确拦截。
4. **尺寸语义**：本机 GPU 图生图按左栏所选宽高输出；云端 Worker 图生图跟随底图实际尺寸（解码长边上限
   `LIMITS.reference.maxEdge = 1536`）。因此，单图底图已挂载时 Hires Fix 不可选，画幅控件仍可用于本机 GPU；
   云端 Worker 的尺寸设置不改变图生图结果尺寸。
5. **舞台与高级参数边界**：舞台动作坞「整图重绘」把当前作品放入左栏单图槽，必要时切换到当前算力可用的
   `supportsImg2Img` 预设，转入表单面板并聚焦提示词。`IMAGE_TOOLS` 仅注册 `inpaint`、`outpaint`、`upscale`；
   `ToolSubmitBar` 与 `ToolAdvancedParameters` 继续完整服务 `inpaint` 的张数、Seed、负向词、Steps、CFG、LoRA，
   ControlNet 与姿势统一归左栏。旧 `Img2imgEntry`、`useImg2imgImport`、`InlineTool`、舞台 ControlNet 组件及专属样式删除。
6. **导入、回填与验证**：单图本地底图按 `LIMITS.reference.maxBytes = 24 MiB` 导入，原生多图仍按
   `LIMITS.referenceImages.maxBytes = 4 MiB`；两者都通过 `useImportImageMutation` 和 `/api/import` 落盘。
   重绘作品回填、重新生成与失败重试恢复 `reference.sourcePath` 与原 `strength`。客户端测试覆盖请求体、ControlNet
   协商、模型切换、多图保护、舞台动作回填与 Inpaint 高级参数；桌面和窄屏 Chromium 已检查中英文与明暗主题布局。

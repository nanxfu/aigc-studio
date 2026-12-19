# AIGC Studio 独立客户端演进路线图与待办清单（ROADMAP）

> **纯算法与数据结构性能优化（2026-12-06，Phase 0 + Track A–E 已完成）**：严守不加机器、零业务结果缓存红线，落地跨语言微基准 `tools/bench-algo.{mjs,py}` 并完成 5 大链路算法降阶——聊天历史超预算裁剪改 $O(M)$ 后缀和提速 **699.7×**（`150.5 ms → 0.215 ms`）；工坊 2K 无缝贴图改局部带状 NumPy 向量化提速 **45.7×**（`2,833 ms → 62 ms`，保留无 NumPy 兜底且 `max_abs_diff <= 1`）；SQLite `schema_version 1→2` 无损升级 FTS5 `trigram` 驱动表 JOIN + 预编译递归 CTE，2 万作品中英文检索提速 **31×–38×**；前端 1K 空间滤镜/重打光引入静态 Gamma LUT、双 `Int32Array` 乒乓队列与 2 级 Mipmap 提速 **3.6×–16.8×**；词库 SoA + 2/3-gram 倒排 + SymSpell/Myers 位并行 + 开放寻址 `Uint32Array` CLIP BPE 提速 **4×–6.4×**；新增 `test/algo-perf-regression.mjs` 纳入 `test/run-all.mjs`。详见 [`ALGORITHMIC_100X_PERFORMANCE_PLAN.md`](plans/ALGORITHMIC_100X_PERFORMANCE_PLAN.md)。
>
> **架构重构 v0.21 ~ v0.23（2026-12-06，Wave 1 & Wave 2 已收口，Wave 3 离线门禁全绿，进入四端真机与覆盖升级终验）**：
> - **Wave 1（`b51df17` → `be3bdf2`，✅ 已收口）**：全仓 Strict TS 门禁（`tsc --noEmit` 0 错纳入 `npm run check`）、删除假 React 替身与 32,144 行旧测试、切换 Vitest+RTL + Playwright Mock Worker 全链路 E2E（3/3）、落地 SSE `/api/events` + TanStack Query 精准失效（单次负载 66.7 KB → 223 B / 306.4×、空闲 0 次/分、推送 P50 0.53 ms）、5 域 Zustand Store、3 个纯 TS 引擎类、`web/api/` 100% TS 化、彻底拆解并删除 2,396 行 `useStudio.js`（12 个 Strict TS 子 Hook + `useStudio.ts`）、5 个顶层组件接入 `StudioContext` 消除 Props 透传。
> - **Wave 2（`1339398` → `b935b2d` → `401e2cb`，✅ 已收口）**：彻底删除 DSH 幽灵层 `server/host-context.js` 与 `server/app-session-bridge.js`，重构为 `server/runtime/{disposable,subprocess}.ts`、`server/core/create-studio-core.ts` 与 `server/compute/{lane,lanes}.ts`（4 类标准 `ComputeLane`）；落地零原生编译 `node:sqlite` WAL 工作区库（8 张表 + 同步盘外置索引回退 + `SAVEPOINT` 可重入事务）与 `v0.19/v0.20` 无损自动迁移器（旧 JSON 移入 `legacy-backup/pre-sqlite/`，`tools/bench-wave2-sqlite.mjs` 实测 5,000 作品首页 P50 458.27 ms → 0.71 ms / **649.1×**、版本树 BFS 0.046 ms）；`mcp/server.mjs`（11/11）、Windows `npm run dist`（NSIS + Portable）与全量 `npm run check` 全绿。
> - **Wave 3（`401e2cb` → `6099296`，离线门禁全绿 + Kaggle 真机 GPU 实测通过）**：落地单源协议 `protocol/schema.json` + `tools/gen-protocol.ts` 双端生成器（同步生成 `shared/protocol.generated.ts` 与标准库兼容懒加载 Pydantic v2 `worker/protocol_models.py`，纳入 `contract:check` 与 `worker/transport/http_server.py` 请求信封校验）；从 `worker/daemon.py` 抽离 7 个独立模块（`bootstrap_env.py`、`runtime_context.py`、`memory.py`、`pipeline_cache.py`、`workshop_runner.py`、`rendezvous.py`、`upscale_runner.py`）；全仓库 Astral `ty` 静态检查 **134 → 0 诊断**；打通 `worker-connection.js` + `GuidanceCard.jsx` 协议 v2→v3 升级引导卡；`npm run check` + `lint:py` + `typecheck:py` + `test:e2e:web` + `npm run dist` 全部全绿；**Kaggle 真机 Tesla T4 × 2 实测通过**（`flux2-klein-4b` 冷启 237.2s，文生图 21.71s / 参考生图 28.58s / 热复跑 14.78s + 自动停机），本地 Vulkan GPU / SaladCloud API / Colab OAuth 鉴权探测通过（Colab 遇 Google 侧临时 503 待补跑出图）。详见 [`REFACTOR_MASTER_PLAN.md`](REFACTOR_MASTER_PLAN.md)。

> **提示词智能 L1 + Phase 2 句子感知 / L3 雷达（2026-12-06 ~ 2026-12-07，已完成）**：内置 30,199 条中英词库（1.63 MB，Top 2000 中文覆盖 100%），离线联想 0.02–3ms；9 类质检规则 + LoRA / I2V 扩展规则，修复补丁全部位置化，不覆盖用户后续编辑。Phase 2 §6.1 句内 1~4 词 n-gram 扫描让 L3 锚点在整句里也能命中（带 `phrase` / `span`），§6.2 纯 JS CLIP BPE（官方 49,408 token）与 Python `CLIPTokenizer` 逐 id 对齐，SDXL 输入框显示 `token / 75 · 第 N 块` 并在超 2 块时给 `clip.chunk_overflow`。L3 链路（`tools/probe-model-tags.py`、`models:check` 校验、`GET /api/tags/affinity`、按 `presetId` 重排）已全部落地；4 个 SDXL 预设已完成主跑 + `--extra-tags --merge` 增量补测与锚点刻度回归（`scaleLo` / `scaleP98` 落盘，每预设保留 2,030–2,067 条 `strong` 含 30–67 条高响应词表外专属词），`searchTags()` 同步直出词库外的官方触发词与实测专属词（`source: "model"`）。详见 [`PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md`](plans/PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md)；后续配套的 CodeMirror 6 编辑器 UX、2026 语义底座升级（`Qwen3-Embedding-0.6B` / `EmbeddingGemma 2`）与生图前后生效度评估闭环（DAAM / ConceptAttention + FG-CLIP / UnifiedReward）详见 [`PROMPT_EDITOR_UX_AND_ATTRIBUTION_PLAN.md`](plans/PROMPT_EDITOR_UX_AND_ATTRIBUTION_PLAN.md)。

> **自定义 LoRA 读卡器第 1 层（2026-12-06，已完成）**：`shared/lora-card.js` 从 `.safetensors` 头部识别 SDXL/FLUX/Wan/LTX 架构指纹、维度 / alpha、`ss_tag_frequency` 训练触发词（原词锁定）与经验权重区间；本地导入时底座不符直接拒绝，风格面板展示读卡摘要与可点击触发词胶囊。第 2 层（SHA-256 反查）与第 3 层（AI 语义读卡）、配方与视频工作台待推进。详见 [`custom_lora_and_video_plan.md`](plans/custom_lora_and_video_plan.md)。

> **性能埋点、本地账本与设置页数据看板（2026-12-05，已完成）**：建立“本地 `runs.jsonl` 账本 + 云端 Cloudflare D1 匿名遥测”双轨同源观测体系，补齐后端唤醒（`session_ready` / `session_fail`）与任务分段耗时（排队/下载/加载/推理/显存峰值/冷启标识）埋点；客户端在设置抽屉新增「性能与统计」页签（纯轻量 SVG 自绘堆叠耗时图与趋势图）及「展开宽屏视图」（多维矩阵、失败诊断、分页明细与 JSON/CSV 导出），团队侧通过 `site/functions/schema.sql` 聚合 SQL 在 D1 Console 查询全量指标。详见 [`PERFORMANCE_TELEMETRY_AND_DASHBOARD_PLAN.md`](archive/completed-plans/PERFORMANCE_TELEMETRY_AND_DASHBOARD_PLAN.md)。

> **高分辨率生图、画幅/档位解耦与显存优化规划（2026-12-05，Phase 1–4 主体落地，待 2K 压测与进阶优化）**：已完成全仓 15 款模型原生边界建模、8 种画幅 × `1K/1.5K/2K` 解耦 UI、高分动态 VAE Tiling/Slicing、本机 `--clip-on-cpu`、FP8 Layerwise Casting + Group Offload、两阶段 Hires Fix（归一化加权分块融合 + 全局单调进度）及卸载内存彻底回收；**T4 16GB / RTX 3090 24GB 上 SDXL 2K 分块精修已真机验收通过**（显存峰值与 1K 持平、无接缝），`sdxl-lightning` 已解锁 `2K · 精修`，FLUX/Qwen/Krea/MOSS 保持当前档位。下一步为未量化主力模型 2K 真机压测解锁，以及 `offload_to_disk_path` / `use_stream=True` / TE 独立卸载 / `SageAttention` 收益实测（压测后再决定是否引入云端量化档），详见 [`HIGH_RESOLUTION_GENERATION_PLAN.md`](plans/HIGH_RESOLUTION_GENERATION_PLAN.md)。

> **云端 GPU 冷启动优化规划（2026-12-04，待执行）**：聚焦云端会话启动链路上除模型权重下载外的依赖安装、环境自检、运行期补装与原生/JIT 编译耗时。拆为 Phase 1（Kaggle/Colab 按需增量装包、去掉无脑 `-U`、消除 `verify_dependencies()` 独立子进程重复冷导入、优先 `uv`）、Phase 2（工坊运行期依赖打进镜像、Hunyuan 3D 多阶段瘦身迁移、持久化 `TRITON_CACHE_DIR`、`start-container.sh` 指纹跳过）与 Phase 3（可选 Kaggle 离线 Wheelhouse 挂载），详见 [`CLOUD_GPU_COLD_START_OPTIMIZATION_PLAN.md`](plans/CLOUD_GPU_COLD_START_OPTIMIZATION_PLAN.md)。

> **助手选模与本机自动准备（2026-12-03，已实施）**：明确指定模型跨澄清保留并在工具执行前核对；确认卡固定权重版本与采样参数，缺权重时先入队、下载校验后继续生成。补齐取消、共享下载、失败重试、重启确认恢复、具体版本状态与 UI 工具终态；Lustify 本机默认 DMD2 Q8 对齐 6 步 / CFG 1.5。离线专项、真实 Chromium 隔离流程及工作台/官网构建通过；真实大权重下载与 GPU 画质、任意自然语言意图解析、全目录 runtimePlan 迁移和提示词 token 预算仍未验收或实施。详见 [交付记录](archive/reports/AGENT_MODEL_PREPARATION_20261203.md)。

> **全仓代码审计与架构整改（2026-12-04，Phase 0–2 已完成）**：已完成 `server/`、`models/`、`server/local-gpu/`、`worker/`、`web/`、`shared/`、`electron/`、`mcp/` 全仓静态审计与高危核验，并拍板 5 项模型体系架构决策（ADR-1~5：Core-Extension 按端投影、多后端混合绑定、本机显存预算+OOM自降档、Worker 两级缓存+LoRA `hotswap`+哈希缓存、契约驱动双端校验）。整改分 Phase 0（P0 止血 10 项）/ Phase 1（显存泄漏、并发竞态与 ADR-3~5）/ Phase 2（ADR-1~2、巨型文件拆分与架构文档同步），执行方案见 [`CODE_AUDIT_AND_REFACTOR_PLAN.md`](archive/completed-plans/CODE_AUDIT_AND_REFACTOR_PLAN.md)。

> **M4.4 更新（2026-12-03）**：2mini 几何、Hunyuan PBR 与 TRELLIS.2 512/2K 运行闭环均已验收。TRELLIS.2 多阶段镜像进一步从 **7.931 GB 降至 3.787 GB（减少 52.25%）**，冷缓存 JIT、同配置五次实际 PBR/返回 2D/预览与清理通过，见 [瘦身验收](archive/reports/WORKER_IMAGE_SLIMMING_VALIDATION_20261203.md)。保留实验版；下一步为 [Hunyuan 瘦身迁移](plans/WORKER_IMAGE_SLIMMING_PLAN.md)、[重复装配提速与交付后处理](archive/reports/TRELLIS2_INTEGRATION.md#5-下一步优先级trellis2-瘦身已验收)。TRELLIS.2 实现已随 `v0.19.0` 正式整合发布。工作区产物分类及未提交边界见 [排查记录](archive/reports/WORKSPACE_ARTIFACT_AUDIT_20261203.md)。

> **MOSS-Image / Krea 2（2026-12-03；2026-12-08 补充 MOSS 4 步蒸馏档）**：云端实验接入与固定权重校验已完成，Krea 授权阻挡已解除；同一 RTX A6000 上各 9 张固定题集、Host 图片/元数据、模型海报、工作台预览及网站双语展示均通过。2026-12-08 为 MOSS-Image 新增云端与本机 4 步蒸馏加速档（`distill-4step-cloud@1`、`distill-4step-local-q4@1`、`distill-4step-local-q8@1`，`lvladikov/MOSS-SFT-Distill-4step-LoRA` `chk00060000`，CFG 1 / SLG 关，本机复用既有 GGUF 运行时挂载 LoRA）。两款保持 `registered / autoRecommend:false`；发布镜像、4 步蒸馏云端/本机实测、资源最低门槛、本机 GGUF/引擎回归、采样中取消和 Krea 2K 仍待验收。实施提交 `afd2ab0`、`70c71fa`，见 [接入记录](archive/reports/KREA2_AND_MOSS_IMAGE_INTEGRATION.md) 与 [九维测试](archive/reports/KREA2_AND_MOSS_IMAGE_9DIM_20261203.md)。

> **桌面检视与动效深化（2026-12-03）**：按用户要求降低空间滤镜优先级，完成舞台查看/编辑位置交接、版本与作品库来源交接、筛选/批选位移，以及模型样片九宫格展开归位和解码后题注同步。真实 Edge 覆盖浅色 1440×960、深色 1024×720、减弱动态、延迟加载、快速往返、涂抹暂存、扩图换比例与焦点恢复；无页面运行错误。交互反馈 5/5、工坊 56/56、版本关系 20/20 通过。客户端全组 29/39 文件通过，10 个失败文件与撤去本轮改动的同工作区基线具有相同失败项（主要为渲染未收敛，另一本机目录数量断言）；未将其记为全绿。记录见 `tools/.preview/desktop-overdrive/`，设计见 `DESIGN.md`“桌面检视与位置交接”。

> **无审查模型预设、双轨实测与画质修复（2026-12-02 ~ 12-03，私密自用阶段）**：新增 `chroma1-hd`（云端 Flash/原版 Q6_K + 本机 Flash/原版 Q4 & Q8 四档）、`biglust-v16`（SDXL 写实无审查）、`lustify-endgame-dmd2`（云端原版 BF16 + `dpmpp-2m-sde-karras` 25 步 / 本机 3.05 GB DMD2 Q8 极速 + v2.0 Q4 原版档）与 `wai-nsfw-illustrious`（切至正确 `scaling_factor=0.13025` 的 `votepurchase/waiNSFWIllustrious_v140` 根治发灰问题，本机 Q4/Q8/FP16 三档）共 4 款预设，算力限定 `salad / private-worker / local-gpu`；同步接入通用 SDXL `DMD2 4-step` LoRA、放开 Chroma LoRA 挂载与本机导入、补齐商业 LLM `content-filter` 降级提示；完成 SaladCloud 4 容器并行双轨实测（9 维 UI 样片 + 14 场景上限 Showcase 含 4 组健壮男性海报），补齐 `ModelSamplePreview` 99 张实测样本与 NSFW 能力海报（SFW / 男性 / 女性三套备选海报分类留存）。

> **修图图鉴暂停（2026-12-01）**：用户评审 27 张照片、4 个模型、3 类提示词共 327 张候选后，认为尚未达到拯救日常随手拍的成片标准，暂存此路线。关闭产品入口和助手图鉴推荐，样片与实验工具单独 stash，保留离线选片页、原图和运行记录；不继续批量试图或晋级样片。恢复说明见 [PHOTO_RETOUCH_ATLAS.md](plans/PHOTO_RETOUCH_ATLAS.md)。

> **Colab 授权与实例管理修补（2026-11-30）**：保留现有 Node OAuth provider；完成 PKCE/回调校验、取消与凭据提交隔离、刷新合并与确定失效分类、桌面凭据加密、逐实例持久清理责任、关机/切换释放确认和 WS 恢复修补。Colab 专项 15/15、OAuth 6/6、登录界面 12/12 通过；Google 端 PKCE、长时间运行和断网恢复待专项真机验收。完整退出/撤销授权入口及自有 OAuth client 尚未新增，详见 [审计与实施记录](archive/reports/COLAB_PROVIDER_AUDIT_2026-11-30.md)。

> **上位架构**：[`AIGC_STUDIO_STANDALONE_PLAN.md`](archive/completed-plans/AIGC_STUDIO_STANDALONE_PLAN.md)
> **专项规划**：[`LLM_CAPABILITY_AND_AGUI_PLAN.md`](archive/completed-plans/LLM_CAPABILITY_AND_AGUI_PLAN.md)（生图 Agent / AGUI / Provider 接入规划）、[`AUTO_UPDATE_PLAN.md`](archive/completed-plans/AUTO_UPDATE_PLAN.md)（发布流水线与自动更新架构）、[`M3_PRIVATE_WORKER_AND_MCP_PLAN.md`](archive/completed-plans/M3_PRIVATE_WORKER_AND_MCP_PLAN.md)（私有 Worker / 协议 v2 / MCP）、[`LOCAL_GPU_VULKAN_PLAN.md`](plans/LOCAL_GPU_VULKAN_PLAN.md)（本机非 N 卡 / AMD 核显 Vulkan `stable-diffusion.cpp` 验证与资源平缓优化方案）、[`LOCAL_INFERENCE_AND_MODELS_PLAN.md`](archive/completed-plans/LOCAL_INFERENCE_AND_MODELS_PLAN.md)（本机端侧 ONNX 统一托管与 WebGPU Worker 管线）、[`GPU_RUNTIME_BASELINE_PLAN.md`](plans/GPU_RUNTIME_BASELINE_PLAN.md)（RunPod / Vast.ai 容器运行环境基线与分阶段验收）、[`CLOUD_API_AND_AGENT_EXPLORE_PLAN.md`](archive/completed-plans/CLOUD_API_AND_AGENT_EXPLORE_PLAN.md)（商业生图 API 接入与 Agent 探索式批量抽卡）、[`MODELSCOPE_API_AND_LOCAL_UPSCALE_PLAN.md`](archive/completed-plans/MODELSCOPE_API_AND_LOCAL_UPSCALE_PLAN.md)（ModelScope `API-Inference` 在线扩图/语义编辑扩展与本机端侧 ONNX 超分放大）、[`M4_VIDEO_AND_GAME_ASSET_PLAN.md`](plans/M4_VIDEO_AND_GAME_ASSET_PLAN.md)（M4 视频量化部署与游戏素材/UI 基础设施）、[`M4_4_CLOUD_3D_PLAN.md`](plans/M4_4_CLOUD_3D_PLAN.md)（M4.4 云端 GPU 3D 自部署闭环：轻量 `.glb` 探路 + 24GB `devel` PBR 容器 + Three.js 预览）、[`WORKSHOP_GUIDED_UX_AND_PERCEPTION_PLAN.md`](archive/completed-plans/WORKSHOP_GUIDED_UX_AND_PERCEPTION_PLAN.md)（工坊场景化引导、防迷宫分层与类 Jev 智能感知）、[`WORKSHOP_DEPTH_AND_LIGHTING_PLAN.md`](archive/completed-plans/WORKSHOP_DEPTH_AND_LIGHTING_PLAN.md)（M4.2e 工坊 `MoGe-2` / `DA3` 深度几何底座、雾效/透视/景深/视差与双轨动态打光）、[`WORKSHOP_RELIGHT_UPGRADE_PLAN.md`](archive/completed-plans/WORKSHOP_RELIGHT_UPGRADE_PLAN.md)（工坊实时动态打光 WebGPU / 端侧几何 / SOTA 重打光升级选型与甜点试验规划）、[`WORKSHOP_HYBRID_COMPUTE_PLAN.md`](archive/completed-plans/WORKSHOP_HYBRID_COMPUTE_PLAN.md)（M4.2f 工坊强本机 GPU 混合调度、三层算力分级与云/本地智能切换提示）、[`QUALITY_TIERS_AND_LORA_PIPELINE_PLAN.md`](archive/completed-plans/QUALITY_TIERS_AND_LORA_PIPELINE_PLAN.md)（出图挡位联动、通用 LoRA 资产化与推理管线升级）、[`JOB_QUEUE_UPGRADE_PLAN.md`](archive/completed-plans/JOB_QUEUE_UPGRADE_PLAN.md)（任务队列升级：可控性与容错、多通道并发与亲和性调度、轻量持久化恢复、批次与轻流水线编排）、[`WEBSITE_SEO_GEO_PLAN.md`](archive/completed-plans/WEBSITE_SEO_GEO_PLAN.md)（中文官网、宣传物料与 SEO / GEO 落地方案）、[`CODE_AUDIT_AND_REFACTOR_PLAN.md`](archive/completed-plans/CODE_AUDIT_AND_REFACTOR_PLAN.md)（全仓代码审计、P0/P1 缺陷清零、模型体系 ADR-1~5 与 P2 架构重构执行计划）、[`CLOUD_GPU_COLD_START_OPTIMIZATION_PLAN.md`](plans/CLOUD_GPU_COLD_START_OPTIMIZATION_PLAN.md)（云端 GPU 冷启动依赖安装、自检与编译阶段优化规划）、[`HIGH_RESOLUTION_GENERATION_PLAN.md`](plans/HIGH_RESOLUTION_GENERATION_PLAN.md)（高分辨率生图、画幅/尺寸档位解耦、全模型分辨率硬上限与显存优化/Hires Fix 规划）、[`PERFORMANCE_TELEMETRY_AND_DASHBOARD_PLAN.md`](archive/completed-plans/PERFORMANCE_TELEMETRY_AND_DASHBOARD_PLAN.md)（性能埋点、本地 `runs.jsonl` 账本、Cloudflare D1 聚合 SQL 与设置页可视化看板规划）
> **迁移记录**：[`MIGRATION_NOTES.md`](archive/completed-plans/MIGRATION_NOTES.md)
> **历史插件路线图**：已归档至 [`archive/LEGACY_PLUGIN_ROADMAP.md`](archive/LEGACY_PLUGIN_ROADMAP.md)
> **模型与档位维护方向（2026-11-30，阶段 2 Host 显式绑定已验收）**：用户只选模型和出图档位，背后的版本/精度/引擎/GPU组合由维护表负责。三款模型 11 个方案、校验/修订台账/兼容投影/纯解析已落地；Host 已贯通显式方案的准备、启动、任务与历史，自动推荐与界面迁移待完成，详见 [Host 记录](archive/reports/MODEL_RUNTIME_HOST2_REPORT.md)。
> **Delight 体验收口（2026-11-28）**：灵感预览、种子骰子与按住看原图，以及序列帧时间线、四贴图材质查看、已选作品托盘、助手参数交接、本机模型就绪入口和后台成图提醒均已完成。构建与客户端 **33/33 步**通过，中英 / 浅深色 / 手机 / 键盘 / 减少动态效果与失败恢复已验证；详见 [`DELIGHT_ITERATION_20261128.md`](archive/reports/DELIGHT_ITERATION_20261128.md)。
> **个人创作闭环收口（2026-11-28）**：本地 LoRA 导入、HF Token、SDXL/Z-Image 风格与重绘继承、本机 Klein 极速/Base Q4/Q8 已完成代码、离线及浏览器验证；Worker 新镜像已发布并通过真实 Diffusers/PEFT CPU 检查。完整模型 GPU 出图仍未补测，详见 [`QUALITY_TIERS_AND_LORA_PIPELINE_PLAN.md`](archive/completed-plans/QUALITY_TIERS_AND_LORA_PIPELINE_PLAN.md) 第六节。远端本地文件上传、`recommendedLoras` 联动与全面真机回归未纳入本轮；其余冻结方向不据此恢复实施。
> **当前基线**：Phase 1（`eeb43fd`）+ 修复轮（`4ba6dc7`）+ M1.5（`1d4a1db`）+ **M2 安装包交付与真机验收（进行中）** + **M2.6 导入图焦点隔离（已完成）** + **M2.7 助手显式参考图与多后端调度（已完成）** + **M2.8 发布通道与应用内更新（A/B 代码已落地，真实升级演练待版本收口）** + **M3.0 协议与 Provider 底座（已完成，2026-11-22）** + **M3.1-a Worker 服务 / M3.1-b Host 接入与设置 UI（已完成，2026-11-22）** + **M3.2 云端协议 v2 / M3.3 MCP Server（已完成，2026-11-22）** + **GPU 运行时基线阶段 0（镜像/依赖/权限/压测开关/CI 已完成并实测 3.16GB 压缩 / 6.07GB 未压缩，2026-11-22）** + **M3.4 本机 Vulkan 文生图闭环（AMD Radeon 880M 真机 + Host 接入已完成，2026-11-25；图生图 / 局部重绘 2026-11-27）** + **M3.5 商业生图 API、Agent 探索抽卡与 Phase D 在线扩图 / 语义编辑 / 端侧超分全部完成（2026-11-27）** + **M4.0 底座算子 / M4.1 硅基流动视频主链路 / M4.2 多模态工作台与资产工坊（已完成，2026-11-23）** + **M4.2c 工坊引导与感知 Phase 1a/1b/1c/1d + Phase 2 端侧 L2（已完成，2026-11-25）** + **M4.2d 游戏 LoRA 风格锁定与 Ubisoft CHORD PBR（已完成并通过 Kaggle 2×T4 对比验收，2026-11-26）** + **M4.2e 深度几何 / 空间滤镜 / 双轨打光（工程闭环与离线验收完成，2026-11-27）**；M4.3 视频量化规划已按 H3 单卡实测收敛（2026-11-27），M4.4a-1～a-4 与 b-0/b-1 已通过 RTX 3090/T4 三次几何、真实工坊点击、预编译 PBR 镜像及 RTX 4090 完整 PBR 验收；RTX 3090 同节点 2D→PBR→2D 显存切换于 2026-12-03 通过，主链路收口。TRELLIS.2 b-2 也通过 RTX 3090 五次 512/2K PBR和同节点返回 2D。TRELLIS.2 瘦身镜像已验收（压缩 3.787 GB，减少 52.25%）；Hunyuan 瘦身迁移/装配提速/拓扑后处理、正式 Tag/默认分支推送、更多题材/分辨率对照与可选 SPAR3D 后续推进（[`M4_4_CLOUD_3D_PLAN.md`](plans/M4_4_CLOUD_3D_PLAN.md)）。
>
> **规划迭代（2026-11-23）**：M2.8 拆为「发布通道 → 应用内更新」两段（[`M2_8_RELEASE_AND_UPDATER_SPEC.md`](plans/M2_8_RELEASE_AND_UPDATER_SPEC.md)）；M3 拆为 4 个可独立验收的子阶段（[`M3_PRIVATE_WORKER_AND_MCP_PLAN.md`](archive/completed-plans/M3_PRIVATE_WORKER_AND_MCP_PLAN.md)）；新增 **M3.5（商业生图 API 与 Agent 探索抽卡）**，确立「商业 API 日常主力 + Kaggle / 私有 Worker 批量兜底」的双轨方向。


---

## 里程碑总览

| 阶段 | 主题 | 核心目标 | 状态 |
| :--- | :--- | :--- | :--- |
| **M1** | 独立客户端基线与链路修复 | 剥离 DSH 宿主；Electron + Vite + 本地服务 + Cookie/Bearer 双级鉴权 + HTTP Range + 多工作区 | ✅ 已完成 |
| **M1.5** | **`pi` 底座升级 & 桌面端交互打磨** | **接入 `pi-ai` / `pi-agent-core`；打通创作助手 Agent 闭环；重构顶栏入口、工作区精细切换、安全加固与原生桌面能力** | ✅ 已完成 |
| **M2** | 真机出图回归 & 安装包交付 | 真实 Kaggle/Colab 全链路真机出图 + NSIS/便携版安装包 + 干净环境安装验证 | ✅ 自动化部分完成；剩余人工托盘/页面联调 |
| **M2.5** | **LLM 能力扩容 & 助手单轨化（AGUI）** | **12 家 Provider 接入 + 模糊搜索 + 模型自动获取；废除快卡/Agent 双轨；提案卡 / 澄清卡 / 方案选项卡 / 作业卡成为标准交互** | ✅ 已完成 |
| **M2.6** | **导入图焦点隔离与左栏锁定** | **移除 `is-unlinked` 临时分流条；裸导入图及其无参数放大产物锁定左栏表单/助手，仅保留舞台加工、「设为参考图」自动切新画布与「新建创作」出口（[`SPEC.md §5.23`](SPEC.md#523-第十九批交互补充无参数导入图焦点隔离与左栏锁定已完成)）** | ✅ 已完成 |
| **M2.7** | **助手显式参考图与多后端智能调度** | **助手输入区外露共用参考图槽；补全模型参考能力与多后端凭据/热机实时上下文（非僵化 Prompt）；支持提案卡跨模型与跨后端「切换并生成」一步到位（[`SPEC.md §5.24`](SPEC.md#524-第二十批交互补充助手显式参考图多后端上下文与一步到位调度已完成)）** | ✅ 已完成 |
| **M2.8** | **发布通道与应用内更新** | **阶段 A：打 Tag → GitHub Actions → Release 资产（`latest.yml` / `sha512` / `.blockmap`）；阶段 B：`electron-updater` NSIS 差分更新、无签名构建的完整性校验、防烧额度安装护栏、弱网/镜像源；后续演进：冷/热双轨通道（`HOT_AND_COLD_UPDATE_PLAN.md`）、`autoHotUpdate` 静默预下载与退出自动应用（`SHELL_ABI=2`）** | 🚧 `v0.25.0` 冷基线与 `hot-v0.25.1` 已发布；`autoHotUpdate` + `SHELL_ABI=2` 待下一冷包发布与双轨 E2E 验收 |
| **M3.0** | **协议与 Provider 底座** | **产品版本 / 协议版本分离；Provider 注册表；会话记录 v1/v2 兼容；不动 Kaggle/Colab 行为** | ✅ 已完成 |
| **M3.1** | **私有 GPU Worker** | **长驻 `worker_server` + Docker/systemd；`private-worker` provider；原生 binary 产物 + SSE；Token 加密与连接探测** | 🚧 M3.1-a/b 已完成；AutoDL 冻结，M3.1-c 转向 RunPod / Vast.ai（[`GPU_RUNTIME_BASELINE_PLAN.md`](plans/GPU_RUNTIME_BASELINE_PLAN.md) **阶段 0 已完成**，待阶段 1 真机 MVP） |
| **M3.2** | **云端协议 v2** | **Kaggle/Colab daemon 跟进 binary/SSE；扩散步数进度；断流续传；旧 Host 兼容回退** | ✅ 已完成（2026-11-22） |
| **M3.3** | **MCP Server** | **stdio + `runtime.json` 发现；7 个工具映射本地 `/api/*`；打包与外部客户端验收** | ✅ 已完成（2026-11-22） |
| **M3.4** | **本机 GPU（可选）** | **非 N 卡 / 核显 Vulkan 文生图闭环（`stable-diffusion.cpp` + GGUF）；Host 托管进程、协议桥、模型卡与真机基线（见 [`LOCAL_GPU_VULKAN_PLAN.md`](plans/LOCAL_GPU_VULKAN_PLAN.md)）；N 卡 CUDA 按需路径** | 🚧 文生图 + 图生图 / 局部重绘已真机验收；Klein 原生参考图已完成 Host 桥接与离线验证，完整 Klein 权重 Vulkan 真机验收待补；N 卡 CUDA / macOS / Linux 待续 |
| **M3.5** | **商业生图 API 与 Agent 探索抽卡** | **`cloud-api` 算力接入（SiliconFlow / ModelScope / fal.ai / OpenAI 兼容）；Agent 多模态视觉回看与预算护栏批量变体；ModelScope 在线扩图 / 语义编辑与本机端侧超分（[`CLOUD_API_AND_AGENT_EXPLORE_PLAN.md`](archive/completed-plans/CLOUD_API_AND_AGENT_EXPLORE_PLAN.md)、[`MODELSCOPE_API_AND_LOCAL_UPSCALE_PLAN.md`](archive/completed-plans/MODELSCOPE_API_AND_LOCAL_UPSCALE_PLAN.md)）** | ✅ Phase A/B/C/D 全部完成（2026-11-27） |
| **M3.6** | **SaladCloud 按秒容器算力** | **零持久卷 `hf_xet` 现场拉取 + IPv6 双栈 Worker + 区域优选/慢节点 `reallocate` + 预算档位 UI（默认 `medium`、隐藏内部显卡选型）** | 🚧 正式 Provider / 设置 / 补清理已完成（2026-11-25）；扩展卡池压测待补 |
| **M3.7** | **任务队列升级与多通道调度** | **队列暂停/重排/原生重试、remote/local/workshop/cloud 四通道并发与亲和性调度、原子 JSON 恢复、任务组依赖流水线** | ✅ Phase 1–4 已落地；本机/商业 API 真实并发、补跑与重启恢复通过；双 GPU 冷启动和 CUDA 工坊待补（[验收记录](archive/reports/JOB_QUEUE_LIVE_ACCEPTANCE_20261202.md)，2026-12-02） |
| **智星云 GPU Provider** | **智星云（AI Galaxy）· `aigalaxy`** | **KVM 云主机 + OpenAPI v2 + SSH 隧道零公网暴露；预付费时长封顶、平台自动续费关闭、到期释放磁盘；`ephemeral` 优先，`Status=8` 保留盘零残留** | 📋 设计定稿、待 Phase 0 真机验证（[`AIGALAXY_PROVIDER_PLAN.md`](AIGALAXY_PROVIDER_PLAN.md)，2026-12-10） |
| **模型维护** | **模型与出图档位统一维护** | **用户只选模型和档位；内部维护版本、量化、引擎与 GPU/provider 组合，分阶段迁移并保留历史兼容（[专项规划](plans/MODEL_TIERS_AND_RUNTIME_PLANS.md)）** | 🚧 阶段 2 Host 显式绑定及本机验收完成；自动推荐与界面待迁移 |
| **工程治理** | **全仓代码审计与架构整改** | **P0 安全/逻辑/数据丢失缺陷止血 + ONNX/WebGPU 显存与并发治理 + 模型体系 ADR-1~5（Core-Extension 投影 / LoRA `hotswap` / 显存预算 / 双端契约校验）+ 四大巨型文件拆分（[`CODE_AUDIT_AND_REFACTOR_PLAN.md`](archive/completed-plans/CODE_AUDIT_AND_REFACTOR_PLAN.md)）** | ✅ Phase 0–2 代码与离线验收已完成（2026-12-04）；剩余实机项见 [`REAL_GPU_ACCEPTANCE.md`](REAL_GPU_ACCEPTANCE.md) |
| **云端冷启动** | **云端 GPU 依赖与编译阶段优化** | **Kaggle/Colab 按需增量安装 + 消除 `verify_dependencies()` 重复冷导入 + 优先 `uv`；容器工坊依赖固化 + Hunyuan 多阶段瘦身 + 持久化 `TRITON_CACHE_DIR` + 启动分项耗时埋点（[`CLOUD_GPU_COLD_START_OPTIMIZATION_PLAN.md`](plans/CLOUD_GPU_COLD_START_OPTIMIZATION_PLAN.md)）** | 📋 规划已定稿（2026-12-04）；待分阶段实施与真机 A/B 验收 |
| **高分辨率生图** | **尺寸放开、画幅/档位解耦与显存突破** | **全局绝对边界与全模型 `sizeRange`；8 种画幅 × `1K/1.5K/2K` 档位解耦；动态 VAE Tiling/Slicing / `--clip-on-cpu` / FP8 Layerwise Casting + Group Offload；两阶段 Hires Fix & Tiled Diffusion（[`HIGH_RESOLUTION_GENERATION_PLAN.md`](plans/HIGH_RESOLUTION_GENERATION_PLAN.md)）** | 🚧 Phase 1–4 主体与 SDXL 2K 真机验收已完成（2026-12-05）；待 FLUX/Qwen/Krea/MOSS 2K 压测解锁与进阶内存/显存优化实测 |
| **图片生成输入与舞台工具分域** | **左栏统一参考图 / 底图槽与单图重绘** | 原生多图参考与 SDXL 单图底图共用 `useFormStore.references`；单图附重绘强度、姿势 / ControlNet 和标准生成参数；舞台仅保留 `inpaint`、`outpaint`、`upscale`（[`SPEC.md §5.35`](SPEC.md#535-第二十七批交互收口左栏整图重绘与舞台画布工具分域2026-12-13)） | ✅ 客户端实现、离线测试与中英/明暗/桌面/窄屏 Chromium 检查完成（2026-12-13） |
| **性能看板** | **性能埋点、本地账本与设置页数据看板** | **本地 `runs.jsonl` 账本 + Cloudflare D1 匿名性能埋点（后端唤醒/冷启拆解/分段耗时/显存峰值）；设置抽屉「性能与统计」纯 SVG 看板 + 宽屏明细弹层与导出；D1 Console 聚合 SQL（[`PERFORMANCE_TELEMETRY_AND_DASHBOARD_PLAN.md`](archive/completed-plans/PERFORMANCE_TELEMETRY_AND_DASHBOARD_PLAN.md)）** | ✅ Phase 1–3、看板打磨与本机 GPU 归因修复已完成（2026-12-05） |
| **M4** | AI 视频、游戏/UI 基础设施与云端 3D 资产闭环 | 硅基流动/量化自建视频 + 轻量确定性游戏/UI 资产管线 + 云端 GPU `.glb` & Three.js 闭环（[`M4_VIDEO_AND_GAME_ASSET_PLAN.md`](plans/M4_VIDEO_AND_GAME_ASSET_PLAN.md)、[`M4_4_CLOUD_3D_PLAN.md`](plans/M4_4_CLOUD_3D_PLAN.md)） | 🚧 M4.1–M4.2f（含 Ubisoft CHORD / 深度空间 / 双轨打光 / 三层混合算力）已完成；M4.3（按 H3 单卡实测收敛为三阶段）待实施；M4.4a-1～a-4 与 b-0/b-1 已完成（2026-12-02）：3090/T4 三次几何、真实工坊 UI 点击及 RTX 4090 PBR 均通过；同节点 2D→PBR→2D 显存切换于 2026-12-03 通过；TRELLIS.2 b-2 的 RTX 3090 五次 512/2K PBR/返回 2D/预览也通过；TRELLIS.2 瘦身镜像已验收（3.787 GB）；保留实验版，Hunyuan 瘦身迁移/装配提速/拓扑后处理与正式 Tag/默认分支推送待续 |
| **GTM** | **中文官网、宣传物料与 SEO / GEO** | **暗房光桌独立 Astro 静态官网 + 真机实测对比 + 滚动粘性叙事 + 长尾指南页与 Cloudflare Pages 部署（[`WEBSITE_SEO_GEO_PLAN.md`](archive/completed-plans/WEBSITE_SEO_GEO_PLAN.md)）** | 🚧 官网加固、真机工坊对照、5 篇 SEO/GEO 指南、OG 图、统计埋点、README 大修与 Cloudflare Pages 上线已完成（`0.18.2` 收口）；待按需刷新最新截图/短片 |

## 近期收口：左栏整图重绘与舞台工具分域（2026-12-13，已完成）

详见当前交互规格 [`SPEC.md §5.35`](SPEC.md#535-第二十七批交互收口左栏整图重绘与舞台画布工具分域2026-12-13)。

- 原生参考与 SDXL 单图底图共用左栏 `references` 状态；单图强度进入表单快照、草稿及重置，生成请求按模型能力输出 `references` 或 `reference: { path, strength }`。
- 参考图片导入继续使用 Query mutation 和 `/api/import`；底图使用 24 MiB 上限，原生多图保持每张 4 MiB，并在多张切换到单图模型时保留数据、明确要求用户选择如何处理。
- 单图底图可和姿势 / ControlNet 共存；云端 Worker 与本机必须通过当前组合能力协商，本机还要满足权重和可运行内存预检。任何参考槽内容都与 Hires Fix 互斥。
- 舞台「整图重绘」把当前作品回填左栏并聚焦提示词；舞台工具收敛为局部重绘、扩图和一键放大。移除舞台整图重绘编辑器及独立结构控制行，Inpaint 的完整高级参数保留。
- 验证：`check:fast`、`typecheck`、`test:client`（46 文件 / 289 项）、`build:web` 通过；Chromium 检查中英文、明暗主题、桌面与窄屏布局。最终 `npm run check` 唯一失败为既有的 `test/inspirations.mjs` MiniMax H3 provider 可选性断言；`test/server-host.mjs` 单独复跑 6/6 通过。

## 近期推进：性能埋点、本地账本与设置页数据看板（2026-12-05，已完成）

> 完整指标口径、隐私边界、接口设计与三阶段验收标准见 [`PERFORMANCE_TELEMETRY_AND_DASHBOARD_PLAN.md`](archive/completed-plans/PERFORMANCE_TELEMETRY_AND_DASHBOARD_PLAN.md)。

- [x] **Phase 1（埋点补齐、本地账本与 D1 扩展）**：新增 `server/traces.js`（`%APPDATA%\aigc-studio\traces\runs.jsonl` 异步追加、滚动归档、P50/P95 聚合与导出/清空）及 `server/routes/traces.js`；在 `session.js` / `dispatcher.js` / `progress.js` 补齐 `session_ready`、`session_fail` 与任务分段耗时（`queueWaitMs`/`loadMs`/`inferMs`/`totalMs`/`coldStart`/`peakVramMb`）；更新 `server/telemetry.js`、`site/functions/api/telemetry.js` 白名单与 `site/functions/schema.sql` D1 Console 聚合 SQL。
- [x] **Phase 2（设置抽屉「性能与统计」紧凑看板）**：新增设置抽屉「性能与统计」页签（`SettingsStatsSection.jsx` + 纯轻量 SVG `StatsCharts.jsx`），展示核心 KPI 卡、分段耗时堆叠条、每日趋势图、Provider/模型排行与空态引导。
- [x] **Phase 3（宽屏明细弹层、导出清理与验收）**：实现 `StatsWideModal.jsx`（多维排序矩阵、失败错误码分布、分页筛选明细表、脱敏 JSON/CSV 导出与二次确认清空），完成中英文/浅深色/焦点恢复与脱敏端到端回归。

## 近期推进：全仓代码审计与架构整改（2026-12-04，Phase 0–2 已完成）

> 执行手册与精确文件行号见 [`CODE_AUDIT_AND_REFACTOR_PLAN.md`](archive/completed-plans/CODE_AUDIT_AND_REFACTOR_PLAN.md)，分三阶段交付，严禁破坏工作区无关改动。

- [x] **Phase 0（P0 立即止血，10 项）**：修复 `/` HTML 注入 `authToken` 鉴权绕过、`local-gpu` 3 个逻辑缺陷（`--diffusion-fa` 去重恒真 / 下载进度反置 / 已有模型磁盘余量误拒）、工作区切换四处分裂、`diffusers.py` 的 `styleLora` 崩溃与 Flux2 丢主 LoRA、`cleanupOrphan` PID 校验、`library.js` 读失败清空收藏、`POST /api/probe` 穿透误调 Kaggle、Electron 3s vs 10s 关机宽限期冲突。
- [x] **Phase 1（P1 稳定性与模型调度，8 项）**：补齐 ONNX & WebGPU/WebGL 显存释放、后端并发读写与流/进程泄漏修复、Electron IPC 安全边界与 Updater 状态机修复、前端裸 `fetch` 鉴权与 SSE/React 竞态修复、MCP 行为对齐；落地 **ADR-3**（本机显存公式预算+OOM 自动降档）、**ADR-4**（Worker `base/adapter` 两级缓存+Diffusers `hotswap`+`(inode,mtime,size)` 哈希缓存+大内存门控 RAM 缓存）、**ADR-5**（契约 JSON 驱动双端通用校验器）。
- [x] **Phase 2（P2 架构演进，5 项）**：落地 **ADR-1**（`models/<id>/spec.json` + `backends/*.json` 分目录与编译期按端投影，剥离前端 9,926 行模型配方）与 **ADR-2**（可控容器不可变锁定 + 动态云端/本机能力协商与 `executionReport`）；拆分 `queue.js` / `Workshop.jsx` / `useStudio.js` / `main.mjs` 四大巨型文件、合并 3 套 `/api/state` 轮询、日志异步轮转，并同步重写 `docs/ARCHITECTURE.md`。

## 近期推进：云端 GPU 冷启动优化（2026-12-04，待执行）

> 详细基线数据、改造点与验收标准见 [`CLOUD_GPU_COLD_START_OPTIMIZATION_PLAN.md`](plans/CLOUD_GPU_COLD_START_OPTIMIZATION_PLAN.md)，与权重预挂载 / 镜像瘦身正交互补。

- [ ] **Phase 1（Kaggle / Colab 动态依赖与自检瘦身）**：拆分核心必装集与按需包（`kornia`/`timm`/`gguf`），装前按 `importlib.metadata` 校验版本并去掉无脑 `-U`，仅检测到冲突 `torchao` 时卸载；消除 `verify_dependencies()` 独立子进程重复冷导入（Colab 基线单步 17s）；探测 `uv` 优先加速并输出 `[boot-timing]` 分项耗时。
- [x] **Phase 2 最小切片（容器/3D 编译前移与缓存持久化）**：`requirements-gpu-workshop.txt` 已把所有云镜像的工坊运行期依赖烘进构建期；新增 `Dockerfile.3d-slim` + `hunyuan3d-runtime-audit.py`（Hunyuan 多阶段候选，手动触发 CI 构建）；`worker/infra/compile_cache.py` 按 image fingerprint 分片落盘 `TRITON_CACHE_DIR` / `TORCHINDUCTOR_CACHE_DIR` / `CUDA_CACHE_PATH`；`deps_fingerprint.py` 让 `start-container.sh` 在清单与已安装版本都匹配时跳过 `pip install` 并优先 `uv`。真机验收（镜像体积/冷拉、Triton 命中、Hunyuan PBR、二次重启零 pip）尚未完成，见规划 §5.1。
- [ ] **Phase 3（可选：Kaggle 离线 Wheelhouse Dataset）**：在 Phase 1 真机 A/B 后按需复用 `datasetSources` 挂载本地 wheel 目录（`--find-links`），降低弱网下载抖动。

## 近期推进：高分辨率生图、画幅/档位解耦与显存优化（2026-12-05，Phase 1–4 已落地，进入压测解锁期）

> 全仓模型原生分辨率硬上限盘点、真机验收数据、后续压测与进阶优化方案见 [`HIGH_RESOLUTION_GENERATION_PLAN.md`](plans/HIGH_RESOLUTION_GENERATION_PLAN.md)。

- [x] **Phase 1（契约边界、模型能力与显存止血）**：已完成全局绝对边界 `3072px` / `4,227,072px²`、15 款开源模型的 `sizeRange` / `recommendedMaxPixels`、Host / 本机 bridge / Worker 三端归一化、`>1.2MP` 动态 `vae_tiling`/`vae_slicing`、本机高分 `--clip-on-cpu`、逐张缓存回收、卸载清引用 + `malloc_trim(0)` 及 RAM 软告警。
- [x] **Phase 2（画幅比例与清晰度档位解耦 UI）**：已完成 `3:2` / `2:3` / `21:9` 扩展、8 种画幅 × `1K/1.5K/2K` 正交切换、模型安全回落、自定义尺寸步长与推荐面积提示；主力模型已开放 `1.5K`，商业 API 放通至平台上限。
- [x] **Phase 3（Diffusers 进阶显存压缩底座）**：修复 `block_level` group offload 缺少 `num_blocks_per_group=1`；接入 Ampere+ / ≤20GB 高分 FP8 `Layerwise Casting` 与 `executionReport` 观测留痕。
- [x] **Phase 4（两阶段 Hires Fix 与归一化分块精修）**：接通 `hiresFix` 协议、归一化加权 9 瓦片融合（零接缝/零糊带）与全局单调进度；**T4 16GB（10,232 MiB / 66s）与 RTX 3090 24GB（5,639 MiB / 43s）SDXL 2K 精修真机验收通过**，`sdxl-lightning` 已解锁左栏 `2K · 精修`；舞台动作坞收敛回唯一的一键「高清放大」，Hires Fix 只服务左栏 2K 出图档。
- [ ] **迭代 1（2K 真机压测与逐模型解锁）**：补齐 FLUX.2 / Qwen-Image 2.1 / Z-Image / Krea 2 / MOSS-Image 未量化基线的 1.5K/2K 实测证据，按数据放宽 `recommendedMaxPixels` 与 `runtimePlans` 上限解锁 2K 按钮；按需为其他 SDXL 模型开放 `2K · 精修`。
- [ ] **迭代 2（进阶内存/显存优化收益实测）**：针对 16–32GB RAM / 16–24GB VRAM 场景实测 `offload_to_disk_path`（SSD 卸载）、`use_stream=True`（异步流预取）、文本编码器独立卸载 + 24GB 卡按需免全局 offload、以及 `SageAttention` 2K 提速收益。
- [ ] **迭代 3（按压测数据决策长期演进）**：视迭代 1–2 实测结果决定是否引入云端 FP8/GGUF 预量化档；待 Diffusers 上游适配后补齐 FLUX.2 Hires Fix。

## 近期推进：模型与出图档位维护（2026-11-30）

**阶段 1 已收口；阶段 2 的 Host 显式执行绑定与本机验收完成。** Klein 4B 六组合、RealVisXL 本机历史别名与 Qwen 参考能力差异已进入维护表；P1-01～P1-07 完成离线校验。Host 新方案请求已贯通准备/启动/队列/产物，见 [Host 记录](archive/reports/MODEL_RUNTIME_HOST2_REPORT.md)。下一步关联历史身份与真实环境，开放证据覆盖范围内的自动推荐，再迁移界面；只补测变化和缺口。11 个方案保持 registered，不以离线通过升级自动推荐。

**阶段 1 验收**：离线全量 90/90 步、Worker 686/686 项通过；RealVisXL Q4 在 AMD 880M / Vulkan 完成三轮 1024² 文生图、图生图、局部重绘及另轮取消/清理验证。其它 10 个方案未在该轮复跑，先关联历史数据；详见 [验收记录](archive/reports/MODEL_RUNTIME_ACCEPTANCE_20261130.md)。

**Host2 验收**：Host 52/52 步、Worker 694 项、扩充方案检查 10/10 项与契约组 5/5 通过；同一设备完成新方案身份下的生成、编辑、取消与进程清理，产物/历史 digest 一致。云端固定提交链路仍待部署验收，自动推荐未开放；详见 [Host 记录](archive/reports/MODEL_RUNTIME_HOST2_REPORT.md)。

**环境预检与证据关联**：Host 53/53 步、Worker 697 项、环境专项 8/8 与 MCP 专项 10/10 通过。只读预检、真实逐卡资源、本机哈希缓存、异步提交和执行前复核已接入；历史效果与负面证据关联维护表，RealVisXL Q4 为指定设备 product 级。实际预检不启动会话或入队，后续显式出图 digest 一致。资源需求仍有缺口，自动推荐继续关闭，见[环境记录](archive/reports/MODEL_RUNTIME_ENVIRONMENT_REPORT.md)。

**云端固定方案实测**：已使用软件凭证在 Kaggle 双 T4 跑通 Klein 极速、Colab L4 跑通 Qwen 的固定提交准备/哈希验证、1024² 文生图、单参考及热机出图，产物 digest 一致，维护状态提升为 product；Colab 已释放且 assignments=0、消耗速率=0。修正维护方案依赖版本约束不能被安装失败回退丢弃，Worker 698 项通过，见[云端验收记录](archive/reports/MODEL_RUNTIME_CLOUD_ACCEPTANCE_20261130.md)。本机缺口不阻止云端推进。

**Klein Base 后续尝试**：固定权重校验与双 T4 模型加载通过，Host 出图因首次等待上限不足、之后 Kaggle 隧道错误和 GPU 队列超时而未完成。Base 保持 `registered / autoRecommend:false`；该缺口只限制 Base 质量档，不影响已通过的 Klein 极速和 Qwen 档。验收入口现支持延长任务等待，详见[云端验收记录](archive/reports/MODEL_RUNTIME_CLOUD_ACCEPTANCE_20261130.md)。

**历史复用补充**：已找回 7 款模型 63 张云端九维度样张、Klein 单/双参考图及 Qwen CLI 能力/失败记录；迁移先复用并关联，只补测变更和缺口。Kaggle/Colab 已配置凭证均在线验证可用，见 [历史实测复用清单](archive/reports/MODEL_RUNTIME_HISTORICAL_EVIDENCE.md)。

**阶段 1 验收边界**：保持现有运行默认和界面行为，旧 `variantId`、模型身份、Klein 双档位与 Qwen 本机单参考规则兼容；离线通过不计为新方案 GPU 验收。

- [x] **阶段 0：产品约定与实施文档**。统一模型、权重版本、出图档位、执行方案和Provider职责；盘点八款现有模型，标清验证等级与旧策略优先级。
- [x] **阶段 1：维护数据与兼容投影**。Klein 4B、RealVisXL 与 Qwen 共 11 个方案；schema、执行digest/修订台账、兼容投影与纯解析落地。8 款模型旧快照一致，契约组 5/5 通过；UI/生产执行沿用原链路。
- [ ] **阶段 2：固定来源内按档位执行**。Host 显式方案解析、固定修订及准备/启动/生成/历史绑定已完成；剩余真实环境接入、范围内自动推荐与普通界面精度收敛，保留下载、等待和费用反馈。
- [ ] **阶段 3：真实硬件与算力偏好**。在已授权来源和预算内推荐GPU/provider；不换模型、不静默降档、不抢活跃会话，目标组合逐项真机验收。
- [ ] **阶段 4：逐模型维护与回退**。扩展其它模型和新候选；新默认须有证据，旧方案修订保留供历史读取与复现。

后续入口为 [Host 第二阶段记录的剩余事项](archive/reports/MODEL_RUNTIME_HOST2_REPORT.md#剩余边界与下一步)，复用历史证据补齐真实环境与目标范围，再开放自动推荐和迁移界面。

---

## M1.5：`pi` 底座接入与桌面端产品级打磨（已完成）

> 解决 Phase 1 “只求迁移跑通、界面与 Agent 未收口”的遗留债，把桌面端交互与 AI 底座做扎实。

### 1. 接入 `pi` 底座并打通创作助手闭环
- [x] **替换自研 LLM 层为 `pi-ai`**：
  - 引入 `@earendil-works/pi-ai` 替代手写 `server/llm/providers/*` 与 SSE 解析器；
  - 保留 `createLlmService` 对外契约（`getSelection / stream / prepareCall / complete / describe` + `agentTarget / piStreamFn`），使 `/api/enhance`、`/api/intent` 无缝切换；
  - OpenAI 兼容 / Anthropic / 自定义端点直连 `pi-ai`；Ollama 默认对接 `/v1` OpenAI 兼容端点；
  - 保留基于本地 mock HTTP 服务的离线回归测试（`test/llm-client.mjs`）。
- [x] **替换自研 Agent 循环为 `pi-agent-core`**：
  - 引入 `@earendil-works/pi-agent-core`，沿用 `server/tools.js` 既有 JSON Schema 工具注册表重构 `server/agent/runtime.js` 与 `message-adapter.js`；
  - 废除“把工具调用折叠成连续 `user` 文本”的临时写法，使用原生 `tool_use` / `tool_result` 多轮协议、`convertToLlm` 与 `AbortSignal` 中断控制（`test/agent-runtime.mjs`）。
- [x] **打通前端 `ChatPanel` ↔ `/api/agent/chat`**：
  - 创作助手支持流式输出文本、停止中断、Agent/快卡模式切换与工具调用状态胶囊（`imagen_recipes` / `imagen_history` / `imagen_batch` / `imagen_upscale` 等）；
  - 未配置 LLM Key 时静默降级为原有本地意图卡片，不阻塞基础出图。

### 2. 桌面端交互与产品体验打磨
- [x] **顶栏信息架构与品牌收口**：
  - [x] 左上角品牌名从「生图工作台 STUDIO」统一为 **`AIGC Studio`**（中英文词典同步）；
  - [x] 将「设置」齿轮按钮（`.ofs-topbar-settings`）提至顶栏右侧常驻入口，不再隐藏在「云端未启动 ∨」下拉弹层底部；
  - [x] 结合顶栏常驻设置入口、画布 `GuidanceCard` 与助手静默降级，保障未配置 Key/云端凭据时无阻塞引导。
- [x] **精细化工作区热切换（`rebaseWorkspace`）**：
  - [x] 切换工作区时**保留未提交的纯文本提示词、模型预设与画幅设置**，仅清理绑定旧工作区路径的 `origin`、`references` 和草稿表；
  - [x] 聊天记录过滤绑定旧工作区的 `form` / `tool` / `job` 卡与结果图，保留纯文字对话与意图卡，避免“切个目录把刚写的灵感全抹掉”。
- [x] **接通已封装的 Electron 原生能力**（`window.aigcStudio`）：
  - [x] **单图文件夹定位**：舞台工具条（`Stage.jsx`）增加「在文件夹中显示」，调用 `desktop().showItemInFolder(image.absolute)` 高亮对应产物；
  - [x] **后台出图桌面通知**：窗口隐藏/非前台时出图完成或失败，调用 `desktop().notify(...)` 提醒用户；
  - [x] **任务栏角标**：队列排队/运行中调用 `desktop().setBadge(...)`，清零后自动移除。
- [x] **安全与桌面资源收尾**：
  - [x] 应用图标 & 托盘图标替换（已生成 `build/icon.png` 256×256 与多尺寸 `build/icon.ico` 并接入打包与托盘；macOS `build/icon.icns` 留待 M2 macOS 打包补齐）；
  - [x] LLM API Key 优先通过 Electron `safeStorage` + AES-256-GCM 加密存储（支持环境变量主密钥与旧明文自动迁移，兜底 `0600` 保护）；
  - [x] 为本地 HTTP 服务补充 `Content-Security-Policy` 响应头；
  - [x] 构建层通过 Vite `manualChunks` 拆分 `vendor` chunk（11.99 kB）；面板级 `React.lazy` 拆分因客户端测试以 `react-test-renderer` 同步挂载暂留待后续引入异步挂载再做。

---

## M2：真机出图回归 & 安装包交付（进行中）

> 可重复执行的验收步骤与判定标准见 [`LIVE_ACCEPTANCE.md`](LIVE_ACCEPTANCE.md)；
> 本轮（2026-11-21）实测记录见该文档 §8。

### 1. 真实 Kaggle / Colab 真机全链路验收
- [x] **凭据与配额探测**：`npm run kaggle:probe` 直连鉴权正常（账号 mogudd），GPU 配额 30h 未使用；
- [x] **调度链路真机**：`node test/kaggle-live.mjs` 走通
      push → 排队 → cloudflared 隧道 → 握手 → `/health` → `/generate` → 关机（CPU 探针 Kernel，不占 GPU 配额）；
- [x] **文生图真机**：`node test/gpu-live.mjs` 在 Kaggle 2×Tesla T4 上跑通
      （`sdxl-lightning` 冷启动 88.6s，1024² / 4 步出图 9.69s，关机 `absent`；报告落 `bench-results/`）；
- [x] **图片工具与参考生图真机**（2026-11-21 全部 exit 0，2×Tesla T4，详见 `LIVE_ACCEPTANCE.md` §8）：
  - [x] 局部重绘：`--inpaint`（`from_pipe` 零加载、重绘 9.02s、未涂抹区逐像素保留）；
  - [x] 高清放大：`--upscale`（1024²→2048²，推理 1.39s，`outputMatchesSource=true`）；
  - [x] 扩图：`--outpaint-lora`（`flux2-klein-4b` + 扩图 LoRA，1536×864，绿边残留 0，推理 20.7s，对 sdxl-inpaint 基线提速 1.71×）；
  - [x] 多图参考：`--reference`（1/2 张参考图、1280×720 画幅保持，确定性 MAE 0，显存零增长）；
- [ ] **页面级联调**：安装版内点「唤醒」→ 生成 → 切换工作区（真实会话 + 人工）；
- [ ] **托盘交互人工清单**：会话活跃时关窗转托盘保活、托盘「彻底退出」远端关机与 `session.json` 清理、
      后台通知、任务栏角标、文件夹定位（清单见 `LIVE_ACCEPTANCE.md` §7）。

### 2. 正式安装包构建与干净环境验证
- [x] `npm run dist` 产出 Windows NSIS 安装包与便携版（`release/aigc-studio-0.14.0-x64.exe` / `-portable.exe`）；
- [x] 图标资产补齐：`tools/build-icons.py` 生成 1024 PNG + 16~256 ICO + 16~1024 ICNS（含 macOS `icon.icns`）；
- [x] win-unpacked 形态「带真实图片」冒烟：`npm run test:packaged` **10/10**；
- [x] 静默安装 → 冒烟 → 静默卸载全链路：`npm run test:installer` **9/9**（安装目录、版本资源、卸载清理均通过）；
- [x] 便携版冒烟：`npm run test:packaged -- --exe release/aigc-studio-0.14.0-portable.exe` **8/8**；
- [ ] macOS 打包（`dmg` / 公证）需在 macOS 上执行；Windows 侧已完成 `icon.icns` 与打包配置，留给 macOS 机器验证。

---

## M2.5：LLM 能力扩容与助手单轨化 / AGUI（已完成）

> 对应专项规划 [`LLM_CAPABILITY_AND_AGUI_PLAN.md`](archive/completed-plans/LLM_CAPABILITY_AND_AGUI_PLAN.md)，2026-11-21 一次性落地 A→D。

### 1. Provider 接入与配置零门槛
- [x] **单源 Provider 清单** `shared/llm-providers.js`：11 家（DeepSeek / Kimi / 千问 / 硅基流动 /
      OpenCode Zen / OpenRouter / Gemini / OpenAI / Anthropic / Ollama / 自定义），含分组、默认端点、
      是否需要 Key、推荐模型与中英文搜索别名；`/api/app-settings` 直接下发，前端不再硬编码白名单。
- [x] **4 条原生协议**：`openai-completions`、`openai-responses`、`anthropic-messages`、
      `google-generative-ai` 统一由 `piStreamFn` 分发；OpenCode 按模型读取内置目录的 `api` / `baseUrl`
      并补 `x-opencode-session` 会话头。
- [x] **`POST /api/llm/models`**：Host 代理厂商 `/models`（OpenAI 兼容 / Anthropic / Gemini / Ollama），
      失败或未填 Key 时降级 `pi-ai` 内置目录；噪音过滤、去重、能力标签补全与 400 条上限。
- [x] **设置抽屉**：可搜索 Provider 下拉（分组、↑↓/Enter/Esc）、标准预设折叠 Base URL、
      模型可搜索下拉 + 「获取模型」（填 Key 失焦自动拉取），并保留自由输入。

### 2. 助手单轨化与 AGUI
- [x] **废除 `intent` / `agent` 双模式开关**：前端统一走 `POST /api/agent/chat`；
      未配置模型时由服务端本地规则返回同一张提案卡（不再 503）。
- [x] **AGUI 工具**：`ui_propose_generation`（提案卡）、`ui_ask_clarify`（澄清卡，含草稿兜底）、
      `imagen_stage_context`（舞台焦点）；工具返回 `data.ui` 由运行时翻译成 `proposal` / `clarify` 事件，
      展示后本轮立即以 `awaiting-user` 结束，不再多跑一次 LLM。
- [x] **作业联动**：工具返回 `jobIds` 时发出 `job-bound`，前端追加真实任务气泡并沿用既有轮询进度。
- [x] **前端卡片**：提案卡复用确认卡（摘要 / 可编辑英文 Prompt / 模型胶囊 / 张数 / 种子）；
      多维度澄清卡支持单选即提交、多选累积后提交；「先按当前设置」有草稿时零请求还原提案卡；
      思考与工具步骤合并为可折叠时间线。

#### 方案决策扩展（2026-12-03）

- [x] **通用方案选项卡**：新增 `ui_offer_choices` / `decision` 事件，提供 2～4 个带说明的方案和一个可选推荐项；点选续聊，自定义回复沿用输入框，已选择/已收起状态随对话持久化。
- [x] **结果与请求边界**：保留同轮图片和操作，SSE / JSON 响应同构，防连点重复提交；生成确认和已授权探索预算继续生效。聊天 40/40、线程 16/16、Agent 29/29、Host 65/65及应用/官网构建通过，真实浏览器覆盖中英/浅深/390px/键盘与图片保留。详见 [实施记录](archive/completed-plans/LLM_CAPABILITY_AND_AGUI_PLAN.md#七方案选项卡2026-12-03已实施)。

### 3. 提示词与舞台上下文
- [x] **三层注入**（`server/agent/prompt.js`）：角色与确认护栏 / 实时模型目录 + GPU 会话状态 + 舞台焦点 /
      领域规范（五要素、去空洞词、否定词防误译、防多轮粘连）。
- [x] 前端每次对话上报舞台选中图摘要（路径 / 模型 / 尺寸 / seed / 原 Prompt）。

### 4. 测试与兼容
- [x] `test/llm-models.mjs`（新增）：Provider 搜索、四类探测、目录兜底、路由 Key 复用；
      `test/llm-client.mjs` 扩展 Responses / Gemini / OpenCode 分发；
      `test/agent-runtime.mjs` 扩展提案 / 澄清 / 作业绑定 / 舞台上下文 / 无 Key 降级；
      客户端测试覆盖单轨状态流、步骤时间线与 Phase A 设置交互。
- [x] **`/api/intent` 保留为兼容端点**（旧客户端与 host-e2e 仍在使用），前端不再调用；
      `server/intent.js` 同时作为 Agent 无 Key 时的本地兜底解析器。

---

## M2.6：导入图焦点隔离与左栏锁定（已完成）

> 对应交互规格 [`SPEC.md §5.23`](SPEC.md#523-第十九批交互补充无参数导入图焦点隔离与左栏锁定已完成)；解决本地导入裸图后左栏输词弹出「纯文生图 + 设为参考图 / 整图重绘」补丁条带来的心智割裂。

- [x] **统一导入锁定判定（`web/logic/generate.js`）**：新增纯函数 `isImportLockedOf(entry, items)`，识别「裸导入图（`isBareImportOf`）及由其直接高清放大等仍无扩散参数的衍生版本」——沿 `sourceImage` 回溯，遇到重绘 / 涂抹 / 扩图（有提示词与扩散参数）即解锁；父链不在已加载分页或成环时保守解锁。自带 PNG `tEXt` 元数据的导入图与重绘/涂抹/扩图后的 `v2` 保持解锁回填。
- [x] **左栏表单与助手锁定（`Rail.jsx`、`ChatPanel.jsx`、`panel.css`）**：移除 `showStageLinkChip`（`.is-unlinked`）胶囊条及配套样式 / 文案；锁定态用原生 `inert` 包住表单主体、页脚与助手输入区并降饱和，**完整保留表单字段值与全局对话历史 `messages`**；顶部 / 坞内给出锁定引导与「新建创作」按钮；顶部「新建创作」、模式 Tab、作品切换、助手「停止生成」保持可用；`useStudio.generate` 再加一道兜底，锁定时不发请求。
- [x] **舞台「设为参考图」联动与顺序收口（`useStudio.js`、`Stage.jsx`）**：动作坞 4 项图片工具照常可用；锁定态点「设为参考图」时先 `library.newDraft()` + `form.detachOrigin()` 重置画布/旧绑定（目标图在重置之后入槽，不会被清掉）再 `form.addReference(target)`，解锁左栏并切回创作视图；「新建创作」后参考图槽「从作品选择」可直接选用已落盘导入图。放大产物在舞台沿用「导入」角标，并禁用没有原始提示词的「重新生成」。
- [x] **双语文案与测试更新**：`web/dict/zh.js` / `en.js` 删除 `studio.rail.pureTextMode` 等失效键、新增 `studio.lock.*` 四键严格同构（821 键）；`test/import-client.mjs` 改写原 `.is-unlinked` 断言并扩到 **22 项**（锁定表单 / 保留对话 / 新建创作解锁 / 参考图联动 / 放大保持锁定 / 重绘解锁），`check-client-logic` **97 项**新增锁定判定纯逻辑用例；`check-client-shell` / `check-client-chat` / `check-client-locale` 全部通过，`npm test` 仅 `smoke-image` 因本机已有客户端实例占用单实例锁未启动（环境项）。

---

## M2.7：助手显式参考图与多后端智能调度（已完成）

> 对应交互规格 [`SPEC.md §5.24`](SPEC.md#524-第二十批交互补充助手显式参考图多后端上下文与一步到位调度已完成)；打通助手页面参考图能力、丰富事实上下文（不写死僵化 Prompt），并支持跨后端推荐一步到位。

> **交互修补（2026-11-29，已完成）**：任务在入队时固定来源，已有任务继续执行，新来源提案可按队列顺序入队；来源保存统一等待与失败中止，生成/启动/重排/图片工具/工坊提交使用同步防重入。手动跨源连接保护活跃会话，运行中禁止重排；模型卡、算力面板与提交共用模型/精度档判定，自动选源与成功反馈时机收口。后续规则以 [`PROVIDER_INTERACTION_RULES.md`](PROVIDER_INTERACTION_RULES.md) 为准，取代下方历史记录中的在途任务拒绝与即时热机关闭语义。

> 实施记录（2026-11-22）：`shared/models-guide.js` 为模型目录补齐「支持参考图 / 仅 X / 需 HF Token」标签并支持按已配置后端集合过滤；`/api/agent/chat` 接收真实 `references` 路径，Layer 2 分列舞台焦点、参考图槽、后端凭据账本（含 `hasLocalKaggleCredentials` 本地 Kaggle 凭据检查）与 HF Token 状态，Prompt 仅给决策目标（无固定话术）；助手输入区新增与表单同源的参考图条（本地选图 / 从作品 / 拖放 / 移除，锁定态随输入区 `inert`）；提案卡按钮按实时 `compute.provider` 计算，跨后端经 `POST /api/settings` → 切预设 → 提交原子流转，含在途任务拦截、gated 预检与失败中止；对话历史按工作区双层隔离持久化（`chatSnapshot.js` `sessionStorage` L1 + `GET/POST /api/chat` → `<workspace>/.aigc-studio/chat.json` L2 跨重启保留），Agent 直调产物路径回写上下文，聚焦视图打开涂抹工具后自动退出聚焦。测试：`check-client-logic` 98、`check-client-chat` 28、`chat-timeline` 10、`agent-runtime` 16、`check-contract` 14、`check-client-shell` 55 / `check-client-locale` 835 键保持通过。

- [x] **助手显式参考图（`ChatPanel.jsx`、`useStudio.js`）**：聊天输入区上方外露共用参考图条（与表单 `form.form.references` 同源，带轻角色标注防与舞台图混淆），支持 `+ 本地选图` / `从作品选择` / 拖放图片入槽与单张移除，消除表单与助手互相看不见参考图的状态割裂。
- [x] **模型能力与多后端实时上下文（`shared/models-guide.js`、`server/agent/prompt.js`、`server/routes/agent.js`）**：`modelUsageLine` 补齐 `supportsReference`、`providers` 与 `gated` 标签；`POST /api/agent/chat` 接收真实 `references` 路径列表，服务端注入各已配置后端凭据/热机/HF Token 状态、分清 `stage` 与 `references`，并跨已配置后端展示模型目录；`localProposal` 同步适配参考图；Prompt 只给事实与决策目标，不写死机械话术。
- [x] **同后端改选与跨后端「一步到位」（`ChatPanel.jsx`、`useChatThread.js`）**：提案卡按钮按实时 `compute.provider` 动态计算；同后端切模带参考图提交（清理无关旧固定种子残留）；跨后端按 `POST /api/settings` → 切预设 → 提交任务流转，保留 `gated` Token 预检与保存失败中止。已有任务不阻止新提案入队，执行时按各任务固定来源串行切换（2026-11-29）；跨后端点击「带入参数面板」仍做安全兜底，不写入不可用预设。
- [x] **上下文连续性与持久化收口**：`agentMessagesFor` 将 Agent 直调工具生成的 `images` 路径写回 LLM 上下文；处理单图聚焦视图下触发舞台工具后的进度可见性；实现按工作区隔离的对话历史持久化与已删图片占位容错，并更新对应客户端与 Agent 离线测试。

---

## M2.8：发布通道与应用内更新（阶段 A/B 代码已落地）

> **执行规格**：[`M2_8_RELEASE_AND_UPDATER_SPEC.md`](plans/M2_8_RELEASE_AND_UPDATER_SPEC.md)；设计取舍见 [`AUTO_UPDATE_PLAN.md`](archive/completed-plans/AUTO_UPDATE_PLAN.md)。
>
> **拆成两段**：阶段 A 先把「打 Tag → CI 出包 → Release 资产」做成可复现链路；阶段 B 再接 `electron-updater`。A 不做完不进入 B。
>
> **约束前提**：不购买代码签名证书；部分用户直连 GitHub Releases 可能不通畅；暂不引入纯前端/模型热更新；Linux AppImage 与未签名 macOS 本阶段只读提示，不启用自动更新。
>
> **入口条件**：M2 剩余托盘/页面级人工验收完成；版本收口 `0.15.0`；`package.json` 补 `repository/homepage/bugs`；README/FAQ 写好 SmartScreen 与 SHA256 校验说明。
>
> **实施记录（2026-11-22）**：
> - 阶段 A 已落地配置、校验脚本与 workflow（`8f2c33c`）：`electron-builder.yml` 的 `publish` / `differentialPackage`、`tools/check-release-version.mjs`、`tools/verify-release.mjs`、`.github/workflows/release.yml`；
> - 阶段 B 本轮落地：`shared/update-state.js`（状态契约 / 安装护栏 / 错误分类）、`electron/updater/policy.mjs`（七种形态判定）、`electron/updater.mjs`（事件状态机 / 进度节流 / 源切换）、`electron/preload.cjs` 的 `updater` 桥、`main.mjs` 的 `shutdown → quitAndInstall` 顺序、`server/update-source.js`（latest.yml 解析）与只读检查器双源、`app-config.update` 独立配置段、`/api/update/check`、顶栏独立更新入口与设置「版本与更新」区；
> - 测试新增 `update-policy` 12 项、`updater-main` 10 项、`app-settings-update` 4 项、`check-client-update` 5 项，`update-check` 扩到 16 项；`test:contract` / `test:client` / `test:host` 全绿；
> - **仍未执行**：Gate 0 的真实版本收口（`0.15.0`）与「`0.15.0` → `0.15.1` 真实升级 E2E」，因此本轮不改 `package.json.version`、不打 Tag、不创建 Release。本地 UI 联调可用 `npm run update:mock` + `AIGC_STUDIO_UPDATE_DEV=1`。

### 阶段 A：发布通道
- [x] **构建与发布配置**：`electron-builder.yml` 增加 `publish`（GitHub `nanxfu/aigc-studio`、`releaseType: draft`）、`generateUpdatesFilesForAllChannels: false`（只做 stable）、`nsis.differentialPackage: true`；`package.json` 增加 `electron-updater` 与发布元信息。
- [x] **产物校验**：新增 `tools/check-release-version.mjs`（Tag = `package.json` = 契约版本）与 `tools/verify-release.mjs`（`latest.yml` 的文件名/版本/大小/`sha512`/`.blockmap` 全量比对，生成 `SHA256SUMS.txt`）。
- [x] **自动化发版**：新增 `.github/workflows/release.yml`（`v*` Tag 触发；`workflow_dispatch` 只做 dry-run；Windows runner + Node 20 + Python 3.11；`permissions: contents: write`），构建 NSIS + Portable 并发布 Draft Release；上传后用 `gh release download` 回拉资产跑校验，失败删除 Draft。
- [ ] **首次发布演练**：`0.15.0` 手动安装验收 → 发布 `0.15.1` → 用已安装的 `0.15.0` 做第一次真实升级（`0.14.0` 没有更新器，只能手动装 `0.15.0`）。

### 阶段 B：应用内更新
- [x] **运行形态与状态契约**：`electron/updater/policy.mjs`（NSIS / portable / unpacked / dev / mac-unsigned / linux-appimage 判定）+ `shared/update-state.js`（`UpdateState`、进度、错误码、`canInstallNow`）；NSIS 安装态由主进程独占，服务端只读检查器禁用，避免双源。
- [x] **主进程更新器**：`electron/updater.mjs`（`autoDownload=false`、`autoInstallOnAppQuit=false`、`allowPrerelease=false`）、`preload.cjs` 暴露 `updater` 命名空间、`main.mjs` 安装护栏。
- [x] **防烧额度安装顺序**：安装前强制刷新 `/api/state` → 活跃会话/排队/出图任务时禁止「立即安装」，只给「退出时安装」或「先断开算力」→ `shutdown()`（`ServerHost.stop()` 完整走完）→ `quitAndInstall()`。
- [x] **弱网/镜像**：`updateSource`（github/custom）+ `updateMirrorUrl`（仅 `https://`，禁 userinfo/query/fragment）；只读检查器解析自定义 `latest.yml`；错误分类 `offline/dns/timeout/http_*/checksum/signature/feed_invalid/disk_full/...`；不静默吞错。
- [x] **UI 与测试**：顶栏独立更新入口 + 设置抽屉「版本与更新」区；`useUpdate` 优先订阅桥接、回退轮询；补齐形态判定/安装护栏/双源解析/客户端状态流单测。
- [ ] **真实 Tag 升级 E2E**：等待 Gate 0（`0.15.0` 收口 + `0.15.1` 正式 Release）后执行；本地可用 `tools/mock-update-feed.mjs` 做 UI 联调。
- **双轨热更新演进（2026-12-15 ～ 2026-12-18）**：详见 [`HOT_AND_COLD_UPDATE_PLAN.md`](plans/HOT_AND_COLD_UPDATE_PLAN.md)。`v0.25.0`（`SHELL_ABI=1`）已作为冷更基线发布，`hot-v0.25.1` 已验证独立热更通道（Cloudflare Pages 清单 + GitHub `--latest=false` Release + Ed25519 验签）；本轮工作区已新增 `update.autoHotUpdate`（默认 `true`，仅热更新后台静默预下载并在退出后自动应用、失败退避不标红、顶栏「应用 v{version}」胶囊、保留用户取消决定）并将 `SHELL_ABI` 递增至 `2`，待随下一冷包 `v*` 发布并完成干净 Windows 环境双轨验收。

---

## M3：私有 Worker、协议 v2 与 MCP（M3.0 / M3.1-a/b / M3.2 / M3.3 已完成，M3.1-c 待真机、M3.4 可选）

> **专项规划**：[`M3_PRIVATE_WORKER_AND_MCP_PLAN.md`](archive/completed-plans/M3_PRIVATE_WORKER_AND_MCP_PLAN.md)、[`GPU_RUNTIME_BASELINE_PLAN.md`](plans/GPU_RUNTIME_BASELINE_PLAN.md)（RunPod / Vast.ai 运行环境基线与阶段 0–3 验收）。
>
> **命名说明**：这里的 M3 指私有 Worker / 协议 v2 / MCP 阶段；历史文档中 0.12.0 的「M3 图生图」是旧编号，勿混淆。
>
> **四个决策**：① 拆成 M3.0~M3.3 四个可独立验收的子阶段；② 产品版本与协议版本分离；③ 私有 Worker 先作为协议 v2 参考实现，云端 daemon 再跟进；④ MCP 只做协议适配，通过本地 `/api/*` 调用，不复制队列/会话状态。本机 GPU 作为可选尾项，不阻塞 M3 完成。

### M3.0：协议与 Provider 底座（已完成）

> 实施记录（2026-11-22）：协议版本切到 `2.0.0`（产品版本仍 `0.15.0`，两者独立校验）；新增 `server/providers/index.js` 注册表与 `PROVIDERS` 能力位；会话记录支持 v1/v2；私有 Worker 的启动/断开/恢复/掉线路径由 `server/providers/fake-worker.js` + `test/session-worker.mjs` 离线回归覆盖（含地址 HTTPS 强制与协议握手）。Kaggle/Colab 全部既有套件零行为变化。

- [x] **版本分离**：`shared/contract.js` 新增 `APP_VERSION`（= `package.json`）与 `PROTOCOL_VERSION`（`2.0.0`），`VERSION` 保留为产品版本别名；`daemonContract().version` 与注入配置的 `version` 改为协议版本；`worker/daemon.py`、`worker/contract.json`、`test/mock-daemon.py`、`test/tunnel-probe.py` 同步；`check-contract` 拆成「产品版本」与「协议版本」两项校验，错误信息分别指出是哪一边不一致；`/api/state` 新增只读 `protocol`。
- [x] **Provider 注册表**：新增 `server/providers/index.js`（`createProvider / providerMetaOf / isWorkerProvider / instanceLostMessage`），能力位（`kind`、`reattach`、`pendingCleanup`、`remoteShutdown`、`idleTimeout`、`logs`、`binary`、`events`、`owned`）单源在契约 `PROVIDERS`；`server/session.js` 的 `providerFor / applyProviderSettings / provision` 不再写死 `kaggle/colab`，worker 型跳过 Kernel 目录、ntfy 会合、空闲关机与 dataset 挂载，掉线按固定地址重试而不是「回会合点」；地址安全策略（非回环强制 HTTPS、拒绝 URL 凭据/query）落在 `server/providers/worker-url.js`。
- [x] **会话记录 v1/v2**：Notebook 仍写 v1（旧客户端可读）；Worker 写 v2（`provider/endpointUrl/token/handle{workerId,protocolVersion}`，无 `kernelId/topic`）；读取同时接受 v1/v2，v2 未知来源整条判无效并清理，绝不猜成 Kaggle；恢复时按记录来源切换 provider，worker 不可达给出 `worker_unreachable` 并保留记录。
- [x] **设置与模型能力域**：`PROVIDERS` 登记 4 个来源，`SETTINGS.providers` 只取 `enabled` 的项（M3.0 时仍 `kaggle/colab`；M3.1-b 已加入 `private-worker`）；`models-guide` 的判定域改为全部已知来源，来源展示名与「仅 X」角标按 provider 名生成；设置合并/脱敏视图接受全部已知来源，保存补丁仍限制在当前可选集合。
- [x] **Agent 文案与错误码**：`server/tools.js` 的「Kaggle GPU / 拉起 Kernel」改为「当前算力来源 / 拉起会话」，会话摘要按 provider 类型输出 Kernel 或连接状态；`backendSummaries` 按当前可选来源生成；新增 `worker_unreachable / worker_unauthorized / protocol_mismatch / capability_missing / artifact_failed` 五个 Host 错误码与中英文案。
- [x] **验收**：`npm run test:contract`（15/15）、`npm run test:client`（19/19 步）、`npm run test:host`（30/30 步，含新增 `session-worker`）、`python test/worker/run.py`（528 项，24 skip）全部通过；fake worker 走通 `start / stop / restore`；协议主版本不一致与 Worker 不可达的错误文案可执行。

### M3.1：私有 GPU Worker（M3.1-a / M3.1-b 已完成，M3.1-c 转向 RunPod / Vast.ai 容器基线方案）

> 实施记录（M3.1-a，2026-11-22）：`worker/worker_server.py` 已成为可运行的常驻入口（默认 `127.0.0.1:8765`、Bearer 鉴权、stdout 只输出一行 ready JSON、SIGTERM 优雅退出）；运行时启动抽到 `worker/runtime.py` 与 `DaemonApp` 共用；HTTP 层新增 `/healthz`（免鉴权）、`/artifact`（单段 Range + ETag + sha256）、`/events`（SSE + 15 秒心跳 + `Last-Event-ID` 重放 + 4 条并发上限）；`/generate` 支持 `result_mode: inline|binary`，binary 结果落盘到临时目录并在任务淘汰/进程退出时清理；`/health` 补 `protocol_version / capabilities / hardware`；`/shutdown` 默认 403（`--allow-shutdown` 才生效）。部署文件与文档见 `worker/deploy/`。测试新增 18 项（`test/worker/test_protocol_v2.py`），Python 全套 546 项通过。

- [x] **服务端**：`worker/worker_server.py` 从占位改为可运行；抽取 `worker/runtime.py` 复用 GPU 探测/依赖/预加载；复用 `worker/transport/http_server.py` 与 `worker/jobs`；新增 `/artifact`（二进制 + Range）与 `/events`（SSE）；`/health` 增加 `protocol_version/capabilities/hardware`。
- [x] **部署**：`worker/deploy/Dockerfile` + `docker-compose.yml`（`--gpus all`、模型缓存卷、healthcheck）+ systemd 示例 + SSH 隧道 / 反代文档；默认不依赖 ntfy/cloudflared。
> 实施记录（M3.1-b，2026-11-22）：`private-worker` 已作为可选的算力来源开放。`server/providers/private-worker.js` 落地真实连接器（`/health` → 协议主版本 → phase 校验 → 句柄；共享 Worker `teardown` 只断开、不发 `/shutdown`）；连接判定抽到 `server/providers/worker-connection.js`，与 mock 替身、探针路由共用。地址写 app-config 的 `compute.privateWorker.endpointUrl`，Token 写 `credentials/workers.json`（AES-256-GCM，无主密钥时退回 0600 明文，与 LLM Key 同口径），公开视图只回 `tokenConfigured`；新增 `POST /api/worker/probe`（同地址才回落已保存 Token，绝不把 Token 发给陌生地址）。设置抽屉在私有 Worker 下只显示地址/Token/测试连接/协议与 GPU，隐藏空闲关机、HF Token、加速器与预挂载；顶栏显示「私有 Worker · 已连接（GPU）」与「连接/断开」，不显示 Kaggle/Colab 配额。三大 9B/大模型资产补 `private-worker` 来源；离线回归新增 `test/worker-host.mjs`（8 项）与 `test/check-client-worker.mjs`（5 项）。

- [x] **Host Provider**：`server/providers/private-worker.js` 实现 `provision/pollEndpoint/checkAlive/keepAlive/teardown/cleanupPending/readLogs`；共享 Worker 默认只断开不关机；Token 加密存储、非回环强制 HTTPS。
- [x] **设置与 UI**：设置抽屉按 provider 切换字段（地址/Token/测试连接/协议版本/GPU 型号）；新增 `POST /api/worker/probe`；顶栏显示「私有 Worker · 已连接/不可达/鉴权失败」；会话动作改为「连接/断开」。
- [ ] **M3.1-c 真机验收**：Docker 一条命令启动；生成/放大/参考生图/局部重绘四项通过；断开不杀共享 Worker；Token 不出现在响应/日志/状态快照；租用云 GPU 容器（AutoDL 等）部署/省钱/网络探索见 [`AUTODL_WORKER_RESEARCH.md`](archive/research/AUTODL_WORKER_RESEARCH.md)。**2026-11-22 进展与决策**：AutoDL 实名后创建 `v-48g` 实例实测，因基础镜像 Python 3.8 不兼容及 `v-48g` 单价 ¥30.30/小时过高，68 分钟消耗 ¥35.5、0 产出并已关机止损；**AutoDL 接入冻结**，转向容器原生平台 **RunPod / Vast.ai**（不锁死单家）。选型对比见 [`GPU_PROVIDER_COMPARISON.md`](GPU_PROVIDER_COMPARISON.md)，运行环境基线见 [`GPU_RUNTIME_BASELINE_PLAN.md`](plans/GPU_RUNTIME_BASELINE_PLAN.md)。
  - [x] **阶段 0：镜像与压测准备（不烧 GPU，2026-11-22 完成并 CI 实测）**：`worker/deploy/Dockerfile` 切到 `pytorch/pytorch:2.6.0-cuda12.4-cudnn9-runtime`（Python 3.11）并改为 root 运行；`worker/requirements-gpu.txt` 精确锁定 cu124 推理栈；新增 `worker/inference/policy.py`（`AIGC_WORKER_CPU_OFFLOAD` / `--cpu-offload` 的 auto/on/off 覆写，参与管线缓存键，`/health.cpu_offload` 上报）；新增 `.github/workflows/worker-image.yml`（清理 runner 磁盘 → 构建 → 体积闸门 ≤8GB/≤10GB → 无卡冒烟 → 推送 GHCR）与 `tools/check-worker-image.py`（`npm run worker:check`）；CI 实测**压缩 3.16GB / 未压缩 6.07GB**，镜像 `ghcr.io/nanxfu/aigc-worker:edge`（digest `sha256:0963c3aa…`，公开可拉取），Python 单测 566 项通过（新增 `test/worker/test_policy.py` 17 项）。
  - [ ] **阶段 1：MVP 端到端验收（待执行）**：RunPod A5000 24G（或 Vast 4090）+ 40–50GB Pod 卷，只验 `sdxl-lightning` + `flux2-klein-4b`（约 22.8GB）与四大工具、binary 下载、步数轮询、取消与断线重连；Token 不进日志；关机后计费归零。**配置清单与逐项验收见 [`RUNPOD_STAGE1_RUNBOOK.md`](plans/RUNPOD_STAGE1_RUNBOOK.md)**。
  - [ ] **阶段 2：全模型补齐与 `cpuOffload` 跨卡 A/B（待执行）**：24GB 开 offload 对比 32GB/48GB 关 offload，记录 `load_seconds` / `infer_seconds` / `max_allocated_mb` 与单张成本。

### M3.2：云端协议 v2（已完成）

> 实施记录（2026-11-22）：Host 新增 `server/net-stream.js`（流式下载 + sha256 + Range 续传 + curl 兜底）、`remote.downloadArtifact()/openEvents()`；`JobQueue` 按 `provider` 能力位 + `/health.capabilities` 双重协商，binary 模式先下载到 `%TEMP%/aigc-studio/artifacts/<jobId>/` 再交给 `saveJobOutput`（支持 `tempPath`），哈希不一致删除半截文件重试 2 次，收尾统一清理临时目录；SSE 只更新 `job.progress.step/steps`，终态仍以 `/job` 为准，断流静默回退轮询。Worker 侧 `Job/JobStore` 增加步数，daemon 按 pipeline 签名注入 `callback_on_step_end`（旧管线回退 `callback`，1 秒节流、每张归零），`/job` 与 `/events` 同步下发。Kaggle/Colab 的 `binary/events` 能力位打开（仍以远端自报为准，旧 daemon 自动回退 inline）。前端任务卡显示「第 x/y 张 · 12/28 步」。测试：`test/remote-v2.mjs` 7 项、Python 全套 549 项。

- [x] **daemon 跟进**：`result_mode=inline|binary`；binary 模式结果落临时目录；`/artifact` 单段 Range + ETag；`/events` SSE；diffusers 步数回调写入 `job.progress.step/steps`（1 秒节流）。
- [x] **Host 跟进**：新增 `server/net-stream.js`（流式下载 + sha256 + Range 续传）；`remote.downloadArtifact()`；`jobs/queue` 先下载再 `saveJobOutput`（支持 `tempPath`）；`openEvents()` 订阅进度，断流回退轮询。
- [x] **兼容**：旧 Host 对新 daemon 仍走 inline；新 Host 对旧 daemon 自动回退；`gpu-live.mjs --binary` 对比字节与峰值内存。
- [x] **离线验收**：`test/remote-v2.mjs` 覆盖完整下载 / 206 续传 / 哈希不一致重试 / SSE 解析 / binary 落盘 / inline 兼容；任务卡显示「第 x/y 张 · 12/28 步」。
- [ ] **真机验收**：`gpu-live.mjs --binary` 与云端真机回归待按 [`GPU_RUNTIME_BASELINE_PLAN.md`](plans/GPU_RUNTIME_BASELINE_PLAN.md) 转向 RunPod / Vast.ai 后一并执行（AutoDL 已冻结，见 `AUTODL_WORKER_RESEARCH.md` §7/§9）。

### M3.3：MCP Server（已完成）

> 实施记录（2026-11-22）：新增 `shared/tool-specs.js`（7 个工具的名称/描述/JSON Schema，纯数据），`server/tools.js` 只按名称取规格并附加 `execute`；新增 `server/runtime-file.js`，`server/standalone.js` 监听成功后原子写 `<dataDir>/runtime.json`（0600，含 pid/port/origin/token/version/protocol/workspace），正常退出删除；`mcp/server.mjs` 用 `@modelcontextprotocol/sdk` 的 stdio 传输实现 7 个工具，只连回环、每次调用重读 runtime.json、Token 只放请求头、stdout 只有 JSON-RPC，`--print-config` 输出客户端配置；`electron-builder.yml` 已含 `mcp/**` 与 `shared/**`，打包冒烟增加存在性检查。测试：`test/tool-specs.mjs` 5 项、`test/mcp-server.mjs` 9 项（真实 spawn + mock API）。

- [x] **工具单源**：抽取 `shared/tool-specs.js`（名称/描述/JSON Schema），`server/tools.js` 只附加执行函数；MCP 复用同一份规格。
- [x] **发现与进程**：本地服务启动后写 `<dataDir>/runtime.json`（0600，含 pid/port/token/origin/version/protocol）；`mcp/server.mjs` 只连回环、校验 pid、Bearer 调 `/api/*`；stdout 只走 JSON-RPC，日志走 stderr。
- [x] **工具映射**：`imagen_generate / batch / upscale / history / cancel / session / recipes` 七个工具映射现有路由；默认返回文本 + 路径，`includeImage` 可选返回图片块。
- [x] **打包与验收（离线）**：`electron-builder.yml` 的 `files` 加入 `mcp/**`，`@modelcontextprotocol/sdk` 进依赖；`--print-config` 输出 Claude Desktop/Cursor 配置；打包冒烟检查 `resources/app/mcp/server.mjs`；外部客户端完成「列工具 → 生成 → 查历史 → 取消」。

### M3.4：本机 GPU（可选）
> **交互修补（2026-11-29，已完成）**：切换本机保留当前模型、精度档和参数，不启动/下载、不影响已有云端任务；缺模型或当前精度档在模型卡/算力弹层显示就地下载入口，真正执行才拦截。新增 `local_model_missing` 与对应下载指引，下载开始/轮询/取消/选用贯通精度档。新增回归 24 项，客户端 34/34 步、后端 51/51 步、契约 4/4 步、应用/官网构建及真实 Chromium 浅/深色、窄屏与 Q8 请求检查通过；未运行真实 GPU 生图。
> **增量交付（2026-11-28）**：本机 LoRA 文件/HF 双来源、兼容底座校验、舞台重绘快照继承、Klein 4B 极速与 Base 各 Q4_0/Q8_0 共四档已接通；VAE/Qwen3 共享路径与 SHA-256，`presetId + variantId` 贯通配置/setup/生成/bridge。核显资源估算只提示，质量任务预算至少 60 分钟；本机新增完整模型画质未验收。
> **专项方案（非 N 卡 / AMD 核显 Vulkan 路线，2026-11-23）**：[`LOCAL_GPU_VULKAN_PLAN.md`](plans/LOCAL_GPU_VULKAN_PLAN.md)
> **实施记录（2026-11-25）**：AMD Radeon 880M（RDNA 3.5 / Vulkan 1.4）真机闭环完成。
> **实施记录（2026-11-27，图生图 / 局部重绘，历史实现）**：协议桥把 `init_image` / `mask_image` / `strength` 映射进 `/sdcpp/v1/img_gen`；`realvisxl-lightning` 打开 `supportsImg2Img` / `supportsInpaint`；蒙版按 1 通道灰度 PNG、最近邻缩放到与底图同宽高（sd.cpp 要求严格同尺寸，客户端涂抹画布长边上限 1024）。当时的舞台 img2img 入口和本机参考能力限制已由左栏统一参考图 / 底图槽取代，当前交互见 [`SPEC.md §5.35`](SPEC.md#535-第二十七批交互收口左栏整图重绘与舞台画布工具分域2026-12-13)。真机：512² 图生图 13.66s / 局部重绘 14.49s，768² 26.83s / 30.18s，Host 全链路 512² 14.63s / 16.29s。
> **实施记录（2026-11-29，Klein 原生参考图）**：锁定版 sd.cpp Klein 配方启用 `ref_images`；Host 将公共 `referenceImages` 有序映射到该字段，并按模型限制能力，保留张数 / 文件 / 尺寸 / 总请求体校验。桥和队列离线覆盖通过；当前机器没有 Klein 完整权重，Vulkan 真机编辑与画质验收待补。绿画布扩图及远端超分仍在本机前置拒绝。

- [x] **只读硬件探测与算力画像（前置落地）**：[`server/hardware-probe.js`](../server/hardware-probe.js) + [`shared/gpu-benchmark.js`](../shared/gpu-benchmark.js) 已实现 `nvidia-smi` / `vulkaninfo` / OS 显卡 / 磁盘余量四层离线探测，并在「设置 → 本机模型」及官网 `/hardware` 落地天梯评测。
- [x] **运行时与执行接入（Vulkan 路径）**：`stable-diffusion.cpp` `master-1127-79dc7ca` Windows Vulkan 预编译包 + RealVisXL V5 Lightning Q4_K（2.61 GB）+ FP16 VAE；零 Python / 零 CUDA 依赖。`probe.js` 校验二进制、模型、VAE、磁盘与 `Vulkan0` 设备；配置缺失 / 文件缺失在连接前明确报错。
- [x] **进程托管与资源平缓**：新增 `server/local-gpu/runtime.js`，spawn `sd-server.exe` 只绑定 `127.0.0.1` 随机端口；`BelowNormal` 优先级、`--params-backend disk`、`--vae-tiling`、`-t 8`、300 秒权重 TTL；异常退出最多重启 2 次；断开 / 应用重启按 `local-gpu-runtime.json` 回收进程树。
- [x] **Windows 一键准备**：Electron `beforePack` 预取锁定版本 Vulkan 引擎；首次使用先确认，再检查显卡与磁盘、断点下载并校验权重、支持取消与重启恢复，完成后配置本机 GPU 后端。
- [x] **协议桥与 Host 接线**：`server/local-gpu/bridge.js` 把 Host 的 `taskPayload` 翻译为 `/sdcpp/v1/img_gen`，再把任务状态映射回 `/job` 的 `running / done / failed`；Bearer Token 只在本进程内。`server/providers/local-gpu.js` 由占位改为真实 provider，`SessionManager` / `JobQueue` / 落盘 / 错误文案全部复用。模型卡新增 [`realvisxl-lightning`](../models/realvisxl-lightning.json)（仅 `local-gpu`）。
- [x] **图生图与局部重绘（2026-11-27，历史入口）**：桥把 `reference.image_b64` → `init_image`、`reference.mask_b64` → `mask_image`，`strength` 按契约钳制（普通垫图 ≤ `0.9`、带蒙版到 `1.0`，`null`/空值回落默认值）；新增 [`server/local-gpu/mask.js`](../server/local-gpu/mask.js) 读取底图 PNG / JPEG 宽高（含 `0xFF` 填充字节兼容），把蒙版最近邻缩放到同尺寸并归一为 1 通道灰度 PNG；`realvisxl-lightning` 打开 `supportsImg2Img` / `supportsInpaint`。当时舞台整图重绘入口和本机能力限制已由左栏统一参考图 / 底图槽取代；当前 UI 与请求规则见 [`SPEC.md §5.35`](SPEC.md#535-第二十七批交互收口左栏整图重绘与舞台画布工具分域2026-12-13)。局部涂抹仍在舞台复用既有链路及版本树（`meta.inpaint` / `strength`）；原生参考、绿画布扩图与远端超分仍按各算力能力门控。
- [x] **Windows 一键准备（2026-11-25）**：Electron `beforePack` 锁定 Vulkan 引擎版本并解压到安装资源；首次设置确认后先预检真实 Vulkan 设备与系统盘/模型盘空间，再执行引擎/权重下载、SHA-256 校验、断点续传、取消及重启状态恢复，成功后配置后端并启动本机 GPU 会话。
- [x] **验收（AMD Radeon 880M）**：`sd-cli` 512² **10.48s**、1024² **48.45s**（采样 26.3s + VAE 19.6s，峰值工作集 2.94 GB）；`sd-server` 冷 52.88s / 热 43.76s（1024²）；Host 全链路 512² **23.14s** / 1024² **62.47s**、会话 2.99s 就绪；60 秒级任务期间 `/health` 未误判；断开后 `sd-server` 确定退出。`test/local-gpu-runtime.mjs` 离线全绿，`test/local-gpu-live.mjs` / `test/local-gpu-host.mjs` 真机通过。
- [x] **图像编辑真机验收（2026-11-27）**：512² 图生图 **13.66s** / 局部重绘 **14.49s**，768² **26.83s** / **30.18s**，1024² 局部重绘 73.86s；底图与请求画幅不一致时引擎按请求画幅缩放（512² 底图 + 640×512 请求通过）；蒙版白 = 重绘、黑 = 保留，未涂抹区平均差约 2.2；`test/local-gpu-live.mjs` 增加半尺寸蒙版用例，`test/local-gpu-host.mjs` 覆盖 Host 全链路 `meta.inpaint` / `strength` 落盘。
- [ ] **后续**：Klein 原生参考图 Vulkan 真机与画质验收、N 卡 CUDA 真机、设置页安装 / 路径选择器与模型切换热加载的进一步收敛、macOS / Linux Vulkan 真机、低内存游戏电脑流式推理与启动入口适配（调研与规划见 [`LOCAL_GPU_STREAMING_AND_LAUNCHER_PLAN.md`](archive/completed-plans/LOCAL_GPU_STREAMING_AND_LAUNCHER_PLAN.md)）。

---

## M3.5：商业生图 API 与 Agent 探索式批量抽卡（Phase A / B / C / D 已完成）

> **专项规划**：[`CLOUD_API_AND_AGENT_EXPLORE_PLAN.md`](archive/completed-plans/CLOUD_API_AND_AGENT_EXPLORE_PLAN.md)
>
> **背景与定位（2026-11-23）**：云容器运维（AutoDL 冻结 / RunPod 阶段 1 暂缓）在桌面端零散出图场景下成本与维护负担偏高，转为「**商业生图 API（日常主力，0 等待按张付费）+ 免费 Kaggle / 私有 Worker（批量抽卡、自研 LoRA 扩图与超分兜底）**」双轨架构；同时打通 Agent 视觉反馈，支持探索式多轮变体精修。
>
> **实施记录（Phase A，2026-11-23）**：
> - 共享清单 `shared/image-providers.js`：4 家服务商（硅基流动 / fal.ai / OpenAI / 自定义 OpenAI 兼容端点）与 10 个云端模型，声明负向词 / 步数 / 引导强度 / 种子 / 单次张数 / 预估单价；`presetById('cloud:<vendor>:<model>')` 可解析，`/api/state.presets` 在 `cloud-api` 下只下发当前服务商的云端模型。
> - 契约与错误：`PROVIDERS['cloud-api']`（`kind: 'cloud-api'`，无补清理 / 不关机 / 无日志），6 个 `image_api_*` 错误码与中英文案；本地预设的缺省可用来源改为「除 cloud-api 外的全部来源」，避免商业 API 下出现不可用模型。
> - Host 执行：`server/image-api.js`（OpenAI Images / 硅基流动同步请求、fal 队列提交→轮询→取结果、成图下载与 content-type/体积护栏、上游错误归一）；`server/providers/cloud-api.js` 只校验配置；`SessionManager` 0 秒 ready 且不落会话记录；`JobQueue` 逐张请求并复用 `saveJobOutput` / 版本树 / 交付路径；扩图 / 超分 / 参考图 / 局部重绘在入队阶段明确拒绝。
> - 设置：`compute.imageApi`（vendor / model / baseUrl）+ 加密凭据 `credentials/image-api.json`（按服务商分仓）；`POST /api/app-settings` 新增 `imageApi` 字段；设置抽屉新增服务商 / 模型 / 端点 / Key 区块，隐藏空闲关机、HF Token 与预挂载。
> - Agent：`/api/agent/chat` 的模型目录改为「当前来源的预设」（`getPresets`），云端模型可被 Agent 正确推荐；本地无 Key 兜底提案同样使用云端预设。
> - 测试：`test/agent-runtime.mjs` 扩到 23 项（视觉回看 / 非 OpenCode 视觉门控端到端 / 探索卡 / 前瞻预算护栏与总结收口 / 授权注入）、`test/chat-timeline.mjs` 13 项（探索上下文回写 + 预算下发 + 实时 SSE 进度消费）、`test/check-client-chat.mjs` 33 项（探索卡渲染 / 实时 `exploreProgress` 气泡 / 并排对比 / 变体回流）、`test/host-e2e.mjs` 65 项（工具清单补齐）；`npm test` **57/57 步全绿**（含 `test:contract` 15/15、`test:client` 21/21 步、`test:host` 34/34 步）。
>
> **实施记录（Phase B / C，2026-11-23）**：
> - **Phase B 视觉回看**：新增 `imagen_inspect` 只读工具（`server/agent/agui.js`）与 `server/agent/inspect.js`；保持 Host 零图像依赖（不引入 sharp / jimp），直接读产物字节转 base64 成 pi-ai 原生 `image` 块，配 `INTENT.inspectMaxBytes`（2MB）/ `inspectMaxImages`（4）体积与数量护栏，越界/超大文件仅回文本原因；工具注册表新增 `content` 透传通道并补齐 `imagen_batch` 产图提取，视觉门控交给 pi-ai 底座（`server/llm/config.js` 的 `piModelOf()` 接入全量 `pi-ai` 内置目录与推荐列表判定 `vision/reasoning`，纯文本模型自动忽略、不烧 Token）；`server/agent/prompt.js` Layer 3 固化四维视觉审图规范（构图完整性 / 畸变 / 提示词命中率 / 色彩氛围）与针对性改词要求。
> - **Phase C 探索护栏**：新增 `ui_propose_explore` 方案卡（策略 / `maxRounds` / `maxImages` / 预估费用 / 基础 Prompt），运行时 `data.ui` 白名单与 `explore` SSE 事件扩展；前端点「开始探索」把 `exploreBudget` 经 `streamAgentChat` → `/api/agent/chat` → `agent.run` 下发，同时注入 system prompt「探索授权」段覆盖默认确认护栏；运行时放大步数上限（按轮数，最多 40）、`beforeToolCall` 做单次前瞻余量拦截（失败提交不扣预算）、逐次累计产图数发 `explore-progress`；达到 `maxImages` 发 `budget-exhausted` 并封禁后续生图工具同时保留最终文字总结轮，最终以 `stopReason='budget-exhausted'` 收敛，随时可由既有「停止生成」AbortSignal 中止。无预算时保持默认 6 步，不自动抽卡。
> - **Phase C 前端交互**：探索卡渲染硬预算胶囊与「开始探索」；授权后运行中助手气泡实时承接 `explore-progress` / `budget-exhausted` 展示进度条与结束标记；多图结果网格新增「并排对比 / 回到网格」切换（横向单行大图）；聚焦视图新增「选这张继续做变体」，带选中图路径回流新一轮对话；探索策略与预算写入 `agentThreadMessages` 多轮上下文；双语文案新增 `studio.chat.explore.*`（zh/en 1082 键同构）。
>
> **实施记录（Phase D，2026-11-27）**：
> - **在线扩图**：`shared/image-providers.js` 为 ModelScope `FLUX.2-klein-4B` 声明 `supportsOutpaint` 与受控 Outpaint LoRA 配置（`1536×1024 / 1.6MP`）；`server/image-api.js` 仅在该工具路径注入 `loras`，`JobQueue` 放行绿边画布扩图并按标准 `outpaint` 元数据落盘；舞台扩图在商业 API 下按能力解锁。
> - **语义编辑**：新增 `Qwen/Qwen-Image-Edit-2511`（参考图、2048 上限、约 75s），模型卡写明「语义编辑 · 非蒙版」，Agent Prompt 明确与 GPU Worker 像素蒙版重绘的边界。
> - **端侧超分**：登记 `skillsafe-ai/realesrgan-x2plus` 的 FP16 / FP32 ONNX（SHA-256 与字节数锁定），实现固定 192px 瓦片 / 32px overlap / Hann 融合、WebGPU 优先与 WASM 兜底、真实下载 / 瓦片进度与取消；`POST /api/local-upscale` 把结果按标准 `upscale` 子版本落盘，`cloud-api` / 本机 GPU / 远端未就绪时自动优先本机。AMD Radeon RDNA 3 无头 Chromium 实测 256×192 → 512×384：WebGPU FP16 4.99s、WASM FP32 31.05s，均落盘成功且无接缝。

- [x] **Phase A：商业生图 API Provider（`cloud-api`）**
  - [x] `PROVIDERS` 新增 `cloud-api`（0 秒就绪、无生命周期管理），Key 复用 AES-256-GCM 加密存储；
  - [x] `shared/image-providers.js` 单源清单，适配 **SiliconFlow**、**fal.ai** 与 **通用 OpenAI Images 兼容端点**；
  - [x] `JobQueue` 按 `kind === 'cloud-api'` 分流，成图下载后统一经 `saveJobOutput` 落盘 `outputs/`；按模型能力位门控，不支持扩图 / 超分 / 参考图时显式提示切换来源。
- [x] **Phase B：Agent 多模态视觉回看（`imagen_inspect`）**
  - [x] 只读工具校验产物路径（复用 `resolveOutputPath` 防软链接逃逸），图片 base64 注入 pi-ai 原生 `image` 块；2MB / 4 张双护栏；
  - [x] 视觉门控由 pi-ai 底座在 LLM 边界完成（纯文本模型自动跳过，不额外烧 Token）；
  - [x] 四维视觉审图与针对性改词规范固化到 `server/agent/prompt.js` Layer 3。
- [x] **Phase C：探索模式护栏与变体对比交互**
  - [x] `ui_propose_explore` 探索确认卡（`maxRounds` / `maxImages` / 预估费用），授权后客户端下发 `exploreBudget`；
  - [x] 运行时强制计数（步数上限按轮数放大 + `explore-progress` / `budget-exhausted` + 双保险收敛），随时「停止生成」中止；
  - [x] 聊天流多图「并排对比」切换与聚焦视图「选这张继续做变体」一键回流（带图片路径），探索策略写回多轮上下文。
- [x] **ModelScope 生态首期接入（已完成，2026-11-27）**
  - [x] 接入魔搭 `API-Inference` LLM（`Qwen3.5-35B-A3B` 等）与异步生图/Base64 参考图编辑（`Z-Image-Turbo`、`Qwen-Image-2.1-Turbo` / `2.1`、`FLUX.2-klein-4B` / `9B`），补充选型入口与能力角标；
  - [x] Worker 端统一下载器 `worker/hub_download.py` 与设置项 `modelSource`（`huggingface` / `hf-mirror` / `modelscope`），加速自部署实例拉取模型。
- [x] **Phase D：ModelScope 在线工具扩展与本机端侧超分（已完成，详见 [`MODELSCOPE_API_AND_LOCAL_UPSCALE_PLAN.md`](archive/completed-plans/MODELSCOPE_API_AND_LOCAL_UPSCALE_PLAN.md)）**
  - [x] **S1：ModelScope 在线扩图 (`outpaint`)**：`FLUX.2-klein-4B` 解锁 `supportsOutpaint`、`server/image-api.js` 透传受控 `loras`（`fal/flux-2-klein-4B-outpaint-lora`）并按扩图总像素口径（`1536×1024`）放行、`JobQueue` 与舞台 `扩图` 工具分流；
  - [x] **S2：ModelScope 语义编辑模型接入**：在目录中补充 `Qwen/Qwen-Image-Edit-2511` 用于自然语言局部改图，与严格像素蒙版 `inpaint` 明确区隔预期；
  - [x] **S3：本机端侧 ONNX 超分 (`local-upscale`)**：Real-ESRGAN FP16/FP32 ONNX 纳入统一注册表与 Worker 管线（WebGPU 优先 / WASM 兜底），固定 `192×192` 瓦片 + overlap 融合，无云端 GPU 直接 `2×` 放大并落盘子版本。

---

## M3.6：SaladCloud 按秒容器算力 Provider（已完成，2026-11-25）

> **镜像增量（2026-11-28）**：容器创建透传现有 `HF_TOKEN`；SDXL-Lightning 加速/风格双适配器和 Z-Image 风格挂载已进入 `manual-f310715`，默认配置固定镜像 digest `679870fa8e5c922f20f6661af9fae97029a0cde21deefa0dc2806dcd1be29f5a`。[CI 46033794905](https://github.com/nanxfu/aigc-studio/actions/runs/46033794905) 完成 CPU 微型模型与无卡 HTTP 验证；本轮未跑 Salad 完整模型出图或付费 GPU 任务。

> **背景与调研结论（2026-11-25）**：SaladCloud 为分布式消费级 GPU 容器网格，按秒计费且无持久化网络卷（本地临时盘最高 `250GB`，重启/抢占即清空）。通过欧美区域优选 + `hf_xet` 现场拉取方案，免除持久卷月租与重型烤模型镜像维护；同时经多卡真机压测验证了不同体积模型与卡型的实际成本、供给稀缺度与适用边界。

> **镜像与底座实测记录（2026-11-25，`762bba4` → `manual-c758bad`）**：
> - Worker 改造（`worker/transport/http_server.py`、`worker/deploy/docker-entrypoint.sh`、`worker/requirements-gpu.txt`、`worker/deploy/Dockerfile`）：支持 `--host auto` 双栈 `::` 监听（适配 Container Gateway 强制 IPv6 回源，禁 IPv6 宿主机自动回退 `0.0.0.0`），内置 `hf-xet>=1.2.0,<2.0.0`（`HF_XET_HIGH_PERFORMANCE=1`）并修复基础镜像 `jinja2` 版本过低导致的 `apply_chat_template` 报错（升级锁定 `jinja2>=3.1.6`）；CI 构建 `ghcr.io/nanxfu/aigc-worker:manual-c758bad`（压缩 `3.17GB` / 未压缩 `6.07GB`），Python 全套 `618` 项单测通过。
> - **多卡真机扩展压测结论（`medium` 档，`[us, ca, de, nl, gb]`，含 `hf_xet` 首次冷拉取至出图 + 第 2 张热出图）**：
>   - `sdxl-lightning`（`6.78GB` / `RTX 3090 24GB` `$0.163/hr`）：Gateway `250s` → `/health` `258s` → 首张冷图 `248.9s` → 热图 **`6.1s`** → 计费 `262.8s`，单次成本 **`$0.01190`**。
>   - `anima-turbo-v1.1`（`5.25GB` / `RTX 3060 12GB` `$0.067/hr`）：Gateway `334s` → `/health` `340s` → 首张冷图 `344s` → 热图 **`16.2s`** → 计费 `366.4s`，单次成本 **`$0.00682`**（轻量模型极致性价比）。
>   - `flux2-klein-4b`（`16.0GB` / `RTX 4060 Ti 16GB` `$0.12/hr`）：`143.6s` OOM 失败——实测暴露该模型 `peakVramMb: 7929` 系 `2×T4` (`gpus: 2`) 口径，单卡实际需 `>16GB`；已据此修复 `requiredVramGbOf()` 按 `peakVramMb * gpus` 计算（`18GB`），自动跳过 16GB 卡。
>   - `flux2-klein-4b`（`16.0GB` / `RTX 3090 24GB` `$0.163/hr`）：Gateway `331s` → `/health` `342s` → 首张冷图 `505.7s` → 热图 **`8.7s`** → 计费 `525.5s`，总成本 **`$0.02379`**。
>   - `flux2-klein-4b`（`16.0GB` / `RTX 4090 24GB` `$0.347/hr`）：触发一次慢节点自动 `reallocate`（`182.5s` / `21%` → 切快节点）→ Gateway `354s` → `/health` `365s` → 首张冷图 `226.5s` → 热图 **`5.6s`** → 计费 `242.9s`，总成本 **`$0.02341`**（节点下载快时，1–2 张短会话总价与 `3090` 几乎持平且出图更快）。
>   - `z-image-turbo`（`30.64GB` / `RTX A5000 24GB` `$0.197/hr` 及 `RTX 3090 24GB` `$0.163/hr`）：容器就绪后现场下载 `30.64GB` 权重均超过 `1200s` 超时；`RTX A5000` 另有一轮 `900s` 无节点可分（`machine=none`），`RTX A6000 (48GB)` 同在 `900s` 内 `machine=none` 排队超时——说明 `30GB+` 超大模型不适合消费级网格每次冷启现场拉取，且专业卡 `A5000`/`A6000` 池供给明显稀缺于 `3090`/`4090`。

- [x] **底座验证与策略锁定**：
  - [x] Worker 支持 IPv6 双栈监听、`jinja2>=3.1.6` 与 `hf_xet` 并发拉取；
  - [x] **无持久卷 + `hf_xet` 现场按需拉取**：保持 `3.17GB` 瘦镜像，开机后仅在任务命中某模型时现场下载至容器临时盘，不强推用户付费持久卷或重型烤模型镜像；
  - [x] **默认隐藏显卡选型**：不在主设置面直接暴露复杂显卡目录，由后端根据压测数据维护高性价比卡池（可在高级/隐藏配置中留有限覆盖项）；
  - [x] **预算/稳定性档位**：暴露 `high` / `medium`（**默认推荐**）/ `low` / `batch` 档位选择，并在 `?` 说明气泡中收敛单价差异、抢占风险与「被抢占重连后将重下权重」提示。
- [x] **显卡池扩展压测与策略调优（已完成，2026-11-25）**：
  - [x] 完成 `RTX 3060 (12GB)`、`RTX 4060 Ti (16GB)`、`RTX 3090 (24GB)`、`RTX A5000 (24GB)`、`RTX 4090 (24GB)`、`RTX A6000 (48GB)` 实测，确认 `RTX 3060`/`RTX 3090`/`RTX 4090` 供给稳健、`A5000`/`A6000` 排队稀缺、`30GB+` 权重冷拉取超 `20min` 边界；
  - [x] 据实测重排 `SALAD_GPU_POOLS.medium`（`RTX 3090` → `RTX 4090` → `RTX 4060 Ti` → `RTX 3060` → `RTX A5000`），拆分轻/重模型内存磁盘配额（`16GB/50GB` vs `24GB/80GB` 避免 32GB 宿主机过滤），且为 `>=48GB` 显存卡自动下发 `AIGC_WORKER_CPU_OFFLOAD=off` 避免大显存负优化。
- [x] **Host Provider 与契约接入（`salad`）**：
  - [x] `shared/contract.js` 登记 `salad` Provider 能力位、`ghcr.io/nanxfu/aigc-worker:manual-c758bad` 镜像与 `high / medium / low / batch` 档位枚举；`Salad-Api-Key` 加密落盘至 `credentials/salad.json`，`org / project / tier` 写 `compute.salad`；
  - [x] 新增 `server/providers/salad.js`：按 `peakVramMb * gpus` 取隐藏卡池，默认 `country_codes` 欧美优选区、`image_caching: true`、轻重分档内存与临时盘（`16GB/50GB` 或 `24GB/80GB`）；两段式慢节点检测（`>=180s && pull<25%` 或 `>=360s && pull<65%`）自动 `/instances/{id}/reallocate`，最多 3 次；允许连续 4 次 `/health` 瞬断容错；创建容器前先落待清理租约，`teardown` / `cleanupPending` 删除容器组，启动补清理不设 TTL，避免异常重启后持续计费；
  - [x] HTTP 统一走 `server/net.js` 的 `httpText`（fetch 失败降级系统代理 curl），GET / DELETE 幂等重试，POST 用固定容器组名避免重复创建；
  - [x] 会话状态机支持 `awaitEndpoint` Worker：先停在 provisioning，待 Container Gateway running 后再进入握手；停止 / 失败路径复用同一 `teardown`；
  - [x] `flux2-klein-9b` / `qwen-image-2.1` / `z-image-turbo` 能力位加入 `salad`（同时提醒大权重模型首次冷拉取耗时）。
- [x] **设置 UI 与离线测试**：设置抽屉补充 Salad 凭据区（API Key / Org / Project / 只读连接测试）、稳定性档位选择与 `?` 说明气泡（默认隐藏显卡选型）；新增 `test/salad-provider.mjs` 8 项（加密 / 选卡 / 容器规格 / reallocate / teardown / 补清理 / 会话握手 / API 错误）与 `test/check-client-salad.mjs` 5 项（表单 / 探测 / 保存 / 清除 / 算力弹层）。

> **实施记录（2026-11-25）**：完成 M3.6 全链路接入与多卡真机扩展压测；所有测试容器已核实销毁无残留（`active aigc-studio-* groups=0`）。`test/salad-provider.mjs` 8/8、`test/check-client-salad.mjs` 5/5、`npm run test:contract`、`npm run worker:check`、`npm run test:worker`（618 项）均通过。

---

## M4：AI 视频生成、游戏素材 / UI 基础设施与 3D 资产闭环（M4.1 视频主链路、M4.2 多模态工作台与资产工坊完成；M4.3 已收敛待实施；M4.4a 与 b-1/b-2 PBR 实机闭环完成）

> **专项规划**：[`M4_VIDEO_AND_GAME_ASSET_PLAN.md`](plans/M4_VIDEO_AND_GAME_ASSET_PLAN.md)、[`WORKSHOP_DEPTH_AND_LIGHTING_PLAN.md`](archive/completed-plans/WORKSHOP_DEPTH_AND_LIGHTING_PLAN.md)（M4.2e 深度几何底座与光影空间特效）、[`WORKSHOP_RELIGHT_UPGRADE_PLAN.md`](archive/completed-plans/WORKSHOP_RELIGHT_UPGRADE_PLAN.md)（`relight` WebGPU / 端侧几何 / AI 重打光升级选型草案）、[`WORKSHOP_HYBRID_COMPUTE_PLAN.md`](archive/completed-plans/WORKSHOP_HYBRID_COMPUTE_PLAN.md)（M4.2f 工坊强本机 GPU 混合调度与云/本地智能推荐）、[`M4_4_CLOUD_3D_PLAN.md`](plans/M4_4_CLOUD_3D_PLAN.md)（纯云端 GPU 3D 自部署闭环）、[`LOCAL_INFERENCE_AND_MODELS_PLAN.md`](archive/completed-plans/LOCAL_INFERENCE_AND_MODELS_PLAN.md)（本机模型统一管理与 WebGPU Worker 管线）
>
> **实施策略（2026-11-26 更新）**：面向通用个人创作者，商业 API 以**硅基流动**为主力（图/视频），游戏/UI 走**轻量确定性算子（路线 A）**；**模型选型坚持效果优先，不因非商用/研究限制舍弃较优模型（如 `RMBG-2.0`、`Ubisoft CHORD`、`Hunyuan3D` 系列），仅在界面显式标识协议属性（复用 `licenseKind`）**；3D 明确收敛为**纯云端 GPU 自部署闭环（暂不接商业 3D API）**，分「15–16 GB 轻量 `.glb` 闭环探路（M4.4a）→ 24 GB+ `aigc-worker-3d:devel` 完整 PBR 容器（M4.4b）」两阶段推进，详见 [`M4_4_CLOUD_3D_PLAN.md`](plans/M4_4_CLOUD_3D_PLAN.md)。
>
> **规划迭代（2026-11-27）**：M4.3 从「LTX-2 / Wan 2.2 双模型先行」收敛为「**先接已实测的 H3 Turbo Q4（单 3090 24GB）→ 协议与产物闭环 → 质量 / 成本门禁 → 按真实缺口再评估第二运行时**」；M4.4 的待拍板项按专项规划建议收敛（`Hunyuan3D-2mini` 先行、入口放工坊「游戏与 3D」分栏 + 舞台动作坞、默认输入为单张去背 RGBA），并拆成「契约落盘 → Worker 几何 → 预览与入口 → 旗舰 PBR」四段独立验收。两者共用的「预编译引擎 / 资产清单 / `/artifact` 二进制 / 能力位前置拦截」抽为**共同底座**，不各造一套。

- [x] **M4.0 底座算子与契约预备（已完成，2026-11-23）**：`worker/inference/quant_accel.py`（`torchao` FP8 / `GGUF` / `TeaCache` / `SageAttention` 能力探测与显存策略）+ `worker/inference/game_ops.py`（像素对齐 / 图集切片 / 无缝检测与 `CircularPaddingPatch` / `VTracer` / `BiRefNet` / `Marigold` PBR 接口）与离线单测；`python test/worker/run.py` 578 项通过。
- [x] **M4.1 硅基流动 `cloud-api` 视频与生图打通（已完成，2026-11-23）**：`shared/image-providers.js` 视频目录（MiniMax H3 / Wan 2.2 T2V / I2V）、`server/video-api.js` 提交 → 轮询 → 下载、`JobQueue` 视频任务与 `saveJobOutput` 的 `01.mp4` / `mediaType: "video"` 落盘、模型卡「视频」分类与时长 / 分辨率参数、Stage 原生视频播放；`test/cloud-video.mjs` 5 项离线回归。
- [x] **M4.2 多模态工作台与游戏/UI 基础设施（已完成，2026-11-23）**：
  - ✅ **M4.2 前半（已完成，2026-11-23）**：顶栏 `[生图 | 视频]` 模式分流 + 模型卡保留厂商主 Tab 与次级模态筛选（双向联动）；视频左栏专属画幅（`21:9` / 首帧跟随锁定 / 直出视频规格 / 首尾帧角标与对调）与暗色导演取景框；原生 `<video>` 播放（Range 206）与首/尾帧 `<canvas>` 抽帧落成普通作品。
  - ✅ **M4.2a（已完成，2026-11-23）**：`channels[]` 复合资产包契约（`shared/contract.js` 的 `WORKSHOP`）与纯 JS `createZip` 导出（整目录 ZIP）；顶栏三段式 `[创作 | 工坊 | 作品库]` + 独立工坊页（六类工具、棋盘格透明底、最近作品 / 本地上传、通道切换条）；Stage 动作坞保留 **`进工坊 ↗`**（后续 UI 收口中，抹除背景统一回到工坊内完成）；本机 `<canvas>` 2×2 无缝平铺预览与混边 + Host 侧 **`@visioncortex/vtracer`**（Node WASM）SVG 导出（0 Python、0 GPU、`cloud-api` 可用）；工坊产物继承版本树并支持 ZIP 导出。
  - ✅ **M4.2b（已完成，2026-11-23）**：SOTA 像素对齐（边缘周期网格自动探测 + **Oklab** 调色盘量化 + Alpha 硬边）、序列帧切片（网格叠加 + 逐帧动画预览 + `atlas.json` / `spritesheet` 通道）、`Marigold` / `Ubisoft CHORD` PBR 材质拆解与「原图 + 四通道」切换条；GPU 算子走 `remove-bg` / `pbr` 任务队列，mock daemon 与 worker 单测覆盖，真机 GPU 验收待补（见专项规划 §5 待办）。
- [x] **M4.2c 工坊智能感知与极简引导（Phase 1a / 1b / 1c / 1d / 2 / 2.5 已完成，2026-11-25）**：
  - ✅ **Phase 1a（已完成，2026-11-24）**：L1 感知引擎落在纯逻辑 [`web/logic/workshopPerception.js`](../web/logic/workshopPerception.js)，融合 `preset.sceneTags` + `rootPrompt` / `rootPresetId`（Host 沿 `rootImage` 溯源，只读字段）+ 256px 采样像素特征，输出 Choice / Noul / Score 三原语，`<10ms` 出首屏态且无模型、无网络；接力「先保存再切焦点」策略已锁定。
  - ✅ **Phase 1b（已完成，2026-11-24）**：按工具领域（`平面与提取` | `游戏与 3D`）单行分栏全部平铺、带 Icon 与滑动切换高亮（去掉了「返回创作」与折叠开关）；移除通栏 6 枚场景标签，感知转入静默，只在画布顶边留一条可关闭的「返回创作台精修」轻提示；参数卡改为控件优先（`?` 按需展开说明与 Before/After）、模型警告仅在选中受限模型时出现；同时修复 `samples.jsx` 箭头字符串传参与抠图示意透底两处渲染缺陷，词典净减 21 键、`workshop.css` 重写（详见 [`WORKSHOP_GUIDED_UX_AND_PERCEPTION_PLAN.md`](archive/completed-plans/WORKSHOP_GUIDED_UX_AND_PERCEPTION_PLAN.md) §2 与 §6.4）。
  - ✅ **Phase 1c（已完成，2026-11-24）**：移除 `.ofs-workshop-foot` 底栏（「保存到作品库 / 导出 ZIP」下线，`GET /api/workshop/export` 契约保留），本机算子与矢量改为「点应用 / 生成 SVG 即落盘 + Toast + 失败保留结果」，排队与报错落到参数按钮下方一行小字；接力胶囊迁入画布右下角操作区并直接复用已保存的新作品；[`web/logic/lineage.js`](../web/logic/lineage.js) 与 [`VersionPanel.jsx`](../web/studio/filmstrip/VersionPanel.jsx) 补齐独立 `workshop` 版本语义（工具名 + 通道数，含在途 `remove-bg` / `pbr` 幽灵行）；同时修复胶囊滑块「文字与底色错位」与最近作品缩略图「4 列挤成一团 + 半行裁切」两处体验缺陷（详见该规划 §6.5）。
  - ✅ **Phase 1d（已完成，2026-11-24）**：像素状态绑定作品路径与 URL，换图等待期间清除旧检测读数和照片提示，新像素到位后仍可自动落焦；用户等待期间手选工具或修改格距均优先保留，低于 `0.55` 置信度的格距只提示、显式「自动探测」可重新采用；旧派生记录按已加载图库的 `rootImage` 补齐原生提示词 / 模型先验（Host 字段优先，导入图与工坊作品名安全降级）。工坊渲染 **24/24**、感知 **19/19**、本机算子 **13/13**、客户端全组 **26/26 步**与生产构建通过；真实 Chromium 核对 `900×560` 深色六工具（说明展开时提交区均可见、整页无横向溢出）及浅色布局（详见该规划 §6.6）。
  - ✅ **Phase 2（已完成，2026-11-25）**：新增可选 `POST /api/workshop/perceive`，客户端只上传 256×256 RGB base64；Host 按固定 revision / 字节数 / SHA-256 懒下载 MobileCLIP-S0 FP16 视觉编码器（约 22.9 MB）到工作区缓存，复用 `onnxruntime-web` Session 并串行推理，与随包分发的静态 int8 场景 / Noul 锚点（约 14 KB）匹配。L1 先同步出首屏，L2 仅在 `top1 ≥ 0.5`、`margin ≥ 0.12` 且不推翻透明通道 / 像素格 / 序列帧格线 / 接缝等硬证据时微调一次；用户已手选工具或换图后迟到结果整体丢弃，任何失败静默保留 L1。模型权重受 Apple ML-MobileCLIP License 约束，当前不宣称可商用。Host 视觉 **10/10**、工坊渲染 **29/29**、感知 **25/25** 通过（含本机真实 FP16 前向）；全量回归与构建结果见规划 §6.7。Phase 3（云端语义）仍待推进。
  - ✅ **Phase 2.5（已完成，2026-11-25）**：新增 `POST /api/workshop/tags` 与 `WORKSHOP.perception.tagVersion`，把收敛后的场景 / Noul / 推荐摘要以白名单原子写入 `meta.workshopPerception`；`/history` 恒透传并对旧版本 / 脏字段降级为 `null`，工坊新产物不继承父标签。客户端增加标签内存缓存：`l1+l2` 首帧直接落焦且不再推理，`l1-heuristic` 先秒开再由 L2 静默升级，冷启动等待像素 + L2 一次落定并异步写回，L2 超过 2.5 秒静默回退 L1；无像素单关键词不再越过专业阈值（恢复裸词 `texture`，靠权重基线而非删词防误判），`pixelsOfUrl` 增加 8 张 / 64 MiB RGBA LRU。感知 **29/29**、Host 工坊 **19/19**、工坊渲染 **36/36**、契约 **15/15** 通过，生产构建通过；详见规划 §6.8。
- [x] **M4.2d 游戏 LoRA 风格锁定与 Ubisoft CHORD PBR 接入（已完成，2026-11-26）**：新增 `shared/game-styles.js`（`pixel-art` / `old-gods` / `spritesheet-2x2` + 自定义 HF LoRA）、Host 队列透传与左栏 `StyleSection.jsx`（跨新建创作锁定、触发词前置、回填/重抽），并在 [`worker/inference/game_ops.py`](../worker/inference/game_ops.py) 接入 `Ubisoft CHORD` PBR 四通道拆解（运行期隔离拉取源码、`sd2-community` 配置镜像、`safe_open` 流式权重、兼容 T4 FP16 与 `transformers 5.x` 键名），同时放开 `WORKSHOP.pbr.models.chord`（`gated: true`）。真实 Host → Kaggle 2×T4 同源对比验收（[`test/live-game-workshop.mjs`](../test/live-game-workshop.mjs)，结果归档 [`bench-results/game-workshop/2026-11-26T20-33-03/report.json`](../bench-results/game-workshop/2026-11-26T20-33-03/report.json)）跑通全链路：CHORD（56.5s）相对 Marigold（45.6s）彻底修正法线地面分割错位与非金属背景灰雾/金属反转，细节显著优于 Marigold。
- [x] **M4.2e 工坊深度几何底座与光影空间特效（工程闭环与 Kaggle 2×T4 真机实测通过，2026-11-27）**：新增第三组 `光影与空间`（`depth-fx` / `relight`），通道白名单扩展 `depth / normal / depthfx / relit`；深度产物把源画面保留为主图，`depth` / `normal` 只进通道，跨玩法直接复用。端侧 DA3-Small ONNX 实际下载校验（37,027,601 B / SHA-256 通过）并完成 CPU 前向（`187.5 ms`，输入 `image [1,3,378,504]`，输出 `depth [1,378,504]`）；GPU Worker 接入 DA3Mono-Large / DA3-Large / MoGe-2 ViT-L 与 IC-Light，并已于 Kaggle 2×T4 完成真机端到端实测与视觉验收（`DA3Mono-Large` 31.8s / `DA3-Large` 23.1s / `MoGe-2 ViT-L` 33.2s / `IC-Light` 48.9s，见 `bench-results/depth-relight-live/2026-11-27T11-04-48/report.json`）。
  - [x] **M4.2e-1 深度几何引擎接入**：端侧 `DA3-Small` 走统一 Inference Web Worker，GPU 高质量档登记 `MoGe-2 ViT-L` / `DA3Mono-Large` / `DA3-Large`（`CC BY-NC 4.0` 仅静默标签）；`depth` / `normal` 存入 `channels[]`，`/history` 与版本树可复用。
  - [x] **M4.2e-2 空间滤镜（`depth-fx` 四合一实时交互）**：雾效（四套预设、起雾距离、贴地低雾、画布聚雾/散雾锚点与柔性画笔）、大气透视、点击对焦景深 / 移轴、2.5D 视差呼吸预览；预览工作副本 `384px`（DoF 为 `256px`），应用时按原分辨率重算并落盘。
  - [x] **M4.2e-3 动态打光（`relight` 双轨闭环）**：物理轨道支持在画布拖动光源球、色温 / 强度 / 轮廓光 / 环境补光，优先使用 PBR 四通道，缺失时用原图 + 深度法线近似，并以 WebGL shader 预览、CPU 同方程兜底；AI 轨道经 GPU Worker 调用 IC-Light（`non-commercial` 静默标签），请求携带 prompt / steps / cfg / seed / preset。
- [x] **M4.2f 工坊强本机 GPU 混合调度与云/本地智能推荐（工程闭环完成，2026-11-27；M4.2f-3 真机 CUDA 校验因当前无 N 卡机器暂缓）**：复用 `hardwareProbe`、隔离 `uv` PyTorch/CUDA 环境与 `JobQueue` 串行队列，建立端侧 ONNX / 本机 CUDA / 仅云端三层算力矩阵，模型与挡位显示状态徽章（`端侧秒算 / 本机 GPU 可跑 / 建议上云 / 仅云端`），并在「主 Provider 选云 GPU 且本机空闲显存充裕」时弹出非阻塞轻提示条引导一键免排队切本机（仅用户确认后才触发下载，绝不改全局生图设定）。
  - [x] **M4.2f-1 能力矩阵与交互提示**：统一 `evaluateWorkshopCompute` 评估器，扩展 `/api/local-models/hardware` 返回共享环境 / 模型缓存状态，升级工坊四态徽章、未缓存时云端停靠与云/本地双向非侵入轻提示；PBR / 深度 / IC-Light 执行偏好独立记忆。
  - [x] **M4.2f-2 通用 `local-cuda` Runner 与队列调度**：新增 `server/local-cuda-runner.js` 与 `worker/local_workshop.py`，共享既有 `runtime/local-pbr/` 运行时并接入 `DA3Mono-Large` / `DA3-Large` / `MoGe-2 ViT-L` / `IC-Light`；执行前二次显存复核，Windows 进程树与 POSIX 进程组取消均已接入；并已完成 `cloud-api` 放行、`uv venv --seed` 预装深度依赖与无 `git` 安装回退修补（离线回归全通）。
  - [ ] **M4.2f-3 真机 CUDA 校验（暂缓，待具备 NVIDIA 显卡环境后补测）**：当前开发机无 NVIDIA GPU，已暂缓真实 CUDA 执行；待后续有 8 GB 与 12 GB+ N 卡环境时，再补跑三算子耗时 / 峰值显存（校准 `WORKSHOP_COMPUTE_PROFILES` 门槛）、Windows `taskkill /T /F` 显存回收与无 N 卡降级实测。
- [ ] **M4.2g 动态打光（`relight`）体验与 WebGPU / SOTA 方案升级（物理轨已完成合入 `324fec1`；AI 轨方向桥接于 2026-11-29 接入，真机视觉验收待做，详见 [`WORKSHOP_RELIGHT_UPGRADE_PLAN.md`](archive/completed-plans/WORKSHOP_RELIGHT_UPGRADE_PLAN.md)）**：
  - [x] **物理打光 WebGPU 升级与端侧深度选型验证（`324fec1`，2026-11-27）**：7 组多图实测淘汰 `MoGe-2 ViT-S`（剪纸光晕）与端侧 `DA3-Base` / `DA3Mono-Large Q4F16` 放大方案，确立 `DA3-Small` + WebGPU 甜点 1（`r32float` 深度 + 32 步投射阴影 + 7×7 双边去噪 + SSAO + 高频微凹凸 + 线性 GGX PBR + 自发光保护）与甜点 3（`2.5D 环境反弹光 GI` 开关）正式合入，并开放 `lightZ` / 投射阴影 / 聚光收束控件及 WebGL1/CPU 兜底。
  - [x] **AI 轨光球方向图桥接（甜点 4，接线完成，真机视觉验收待做）**：画布光球 X/Y/Z 与色温生成柔和方向条件图，传入现有 `IC-Light` 前景条件路径；新一代重打光模型继续按卡资源评估。
  - [x] **2026-11-29 重打光候选复核与小步试验**：[`WORKSHOP_RELIGHT_SOTA_RESEARCH.md`](archive/research/WORKSHOP_RELIGHT_SOTA_RESEARCH.md) 区分Cosmos/UniRelight授权、Lotus几何与LBM前景融合任务，补充已发布PIXLRelight候选；四图 × 左右灯位 × 七种消融共56张，含gain-only控制；隔离ORT 1.31.1仍未通过ShadeNet WebGPU数值门槛。AMD 880M预计算法线的512无GI预览p95约9.7ms，768无GI约16.4ms（不含舞台显示）；暂不替换默认模型。
  - [x] **斑驳诊断与质量优先实验（专项§8）**：四张旧问题图逐字节复现，6项独立解析shader检查通过；168张新对照拆分法线伪起伏与旧光照叠加。Lotus-D固定权重实际CPU推理512px约12–15s一次准备，灰材质几何比ShadeNet规整，直接着色仍有旧阴影。研究调度模拟1秒计算、50次连续输入仅2次执行，丢弃旧结果；用户允许约1秒更新，帧率不再作为优先筛选门槛。
  - [x] **同强度/旧光补偿与真实浏览器续测（2026-11-30，专项§9）**：32张方向响应统一到0.15/0.35 stops，Lotus在光滑碗面仍较少斑驳；16张九系数旧光拟合输出保留纹理但未解决硬阴影。研究调度器浏览器计时器绑定修复；实际1秒CPU Worker负载下50输入仅2次执行、最新结果约1.58s、rAF间隔p95约17.5ms，切图/取消通过。正式UI/默认模型尚未替换。
  - [x] **实际Worker预览核心与高亮/边缘保护（2026-11-30，专项§10）**：研究JavaScript核心准备旧光估计与几何缓存，真实CPU Worker完成64张消融、96步灯轨迹和120次实际调参；完整保护16组结果零新增饱和，alpha精确保留。512级改灯往返p95约274–645ms；队列每图30输入仅2次计算、最后参数可见约1.20–1.52s。发际旧轮廓光和旧硬阴影仍未过默认接入门槛，不替换产品默认模型。
  - [x] **混合边缘与本征模型推荐配置复核（2026-11-30，专项§11–12）**：6类解析混合场景+两图自动软分层证明边缘合成不等于去旧光；固定Marigold-IID-Lighting实际CPU推理，比较256/4步、256/20步、768/4步，推荐尺寸将解析重打光MAE从0.0388降到0.0178并保住纹理，低分辨率失败不再作为模型上限。真实两图512/768共4次推理、24模型成图、16同核心对照；推荐尺寸CPU准备约84–98s，直接底色替换仍改写细节，暂不改默认模型。
  - [x] **架构重选与现成模型发布核查（2026-11-30）**：[`WORKSHOP_RELIGHT_ARCHITECTURE_RETHINK.md`](archive/research/WORKSHOP_RELIGHT_ARCHITECTURE_RETHINK.md)核对14仓库、7模型与3个demo，提出将高质量主线由手工PBR再着色转为源图条件神经变换、按场景选型；优先Klein4B室外光球LoRA和PIXLRelight室内对照，FreeLit/DiFaReli++作专项候选，OLAT缓存为中期研究。仅调研/架构提案，候选推理和预览成片一致性待实测。
  - [x] **本地打光预览阶段收口（2026-11-30）**：当前端侧物理打光可用于灯位、方向和氛围预览，用户接受约1秒级更新；缓存条件后的研究Worker往返p95约274–645ms，节流队列保留最新输入。旧硬阴影、发丝亮边和本征误差仍限制成片，研究Worker未接入正式UI；本地阶段先告一段落，详见升级规划第0节与专项§10。
  - [ ] **恢复打光研发后的神经重塑验收**：转回本功能后，优先对照室外Klein4B Sun-Direction与室内PIXLRelight，测画质、预览/成片一致性及完整准备/更新成本；验证胜出后再规划模型分档和正式UI接入。
- [ ] **M4.2h 空间滤镜成熟化与轻量端侧感知（研究/缓存修复已完成，产品部分闭环于 2026-11-29 接入，质量门槛仍待验收）**：专项记录见 [`WORKSHOP_SPATIAL_SOTA_RESEARCH.md`](archive/research/WORKSHOP_SPATIAL_SOTA_RESEARCH.md)，复现实验见 [`tools/spatial/README.md`](../tools/spatial/README.md)。默认继续使用 DA3-Small 与现有视差管线。
  - [x] **E0 固定评测与两轮 E1/E2 对照**：16 张真实图 + 4 类解析场景 × 8 个等幅方向，冻结输入/渲染器哈希，保留软 Alpha、颜色恢复、二维 Pull-Push、样例块补洞和多层深度归属的逐项对照与失败例；完成 ShadeNet、ZipDepth、SHARP/UniSHARP、Qwen 分层及新一代打光方案的来源核查。第一轮模型/原型结果见专项 §8，第二轮实际客户端路径见 §9。
  - [x] **ZipDepth FP32 实际客户端预处理与原推理 Worker 复核**：固定官方源码/权重，保留原前向图导出，修正上游导出 helper 的平均池化近似；16 图两模型 Worker 与直接执行的归一化结果逐值一致。首图后处理链中位数 ZipDepth 约 **141ms**、现有 DA3 约 **3.80s**（均不含下载、图片解码与滤镜渲染）；局部画质未胜出，FP16 WebGPU 超误差门槛，不替换默认。
  - [x] **正式空间滤镜换图缓存修复**：WebGPU/WebGL 的少量抽样值指纹改为数组身份 + revision，防止同尺寸换图/换深度时复用旧纹理；真实浏览器验证两后端的源图、深度和原地编辑 revision 刷新。空间滤镜 **14/14**、研究检查、客户端 **31/31 步**及 `npm run build:web` 通过。
  - [ ] **E1 边界与遮挡质量门槛**：优先验证可靠 Alpha/trimap、连通区域分层和 LaMa 等一次性背景补全；栅栏露底、门窗结构、动漫发丝与轮廓残影需在同等位移下通过，不能仅按全图平均误差判赢；胜出后再做 1024px GPU/Worker 实现与内存/设备丢失验收。
  - [ ] **E2 轻量深度档首轮产品接线（实验档，完整验收待做）**：客户端已接入固定 ZipDepth FP32 revision / 字节数 / SHA-256，复用本机模型下载器和推理 Worker，提供显式可选模型、WebGPU→WASM 回退与取消；DA3-Small 仍为默认。完整交互延迟、设备分级、真实 UI 选择透传与薄结构画质门槛待验收，DA3 INT8 CPU/WASM 数值偏差继续用未量化参考调查。
  - [ ] **E4 姿态元数据首轮闭环（真实 UI 验收待做）**：视差提供循环预览与固定当前帧；应用保存实际 shift 与 `cameraState=fixed`，Host 限幅、落入工坊参数并在重开时恢复。自动姿态重置、已变形主图避免二次视差与真实浏览器往返仍待验收；高精度深度可逆保存、视角变化后的深度/法线像素对齐与循环视频导出语义仍待处理。
- [x] **工坊体验深化：逐帧与材质查看（2026-11-28）**：接续已有序列帧播放器和 PBR 组合预览，将播放/暂停、上/下一帧与播放头集中在时间线；新增「完整图集 / 逐帧预览」滑动胶囊，切图集暂停、往返保留当前帧，换作品/网格回首帧；补齐方向键、空格与 Home / End 操作以及当前缩略图条内定位。PBR 增加反照率原色对照、光源复位与立即跟手标记；组合效果不再高亮单通道，换通道/作品/工具关闭组合预览，拒绝跨版本/尺寸不一致的四图拼接。本提交工坊渲染 **50/50**、客户端 **33/33 步**通过；真实 Chromium 检查中英、浅/深色、1440×900 / 1024×720 / 900×560 / 390×844、减弱动态、逐帧像素与视图往返、光源鼠标/键盘、原色对照、CPU 降级与贴图失败恢复。设计规则见 [`DESIGN.md`](DESIGN.md)。
- [x] **算力与模型作用域分层（2026-11-29；3D 面板通道选择已由 2026-12-06 语义重构移除）**：顶栏 `ModelCardPicker` 仅在创作视图渲染；创作 `compute.provider` 与工坊 / `mesh3d` 执行路由分离，本机 CUDA 执行直达本机，云端工坊由显式偏好或统一自动优先级选择；自动复用不写入偏好。借用云会话标记持久化并在恢复后由顶栏展示，弹层提供实际会话的停止、日志与设置入口；本机 CUDA 工坊任务不标记云端借用。验证：全量 `npm test` 88/88 步、`npm run build:web`、`host-local-pbr` 18/18、`session-restore` 88 项、`host-mesh3d` 15/15。
- [ ] **M4.3 私有 Worker 视频生成与 H3 量化主链路（规划迭代 2026-11-27，待实施）**：商业 API 仍是视频的日常默认路径，M4.3 只服务**自有 GPU / 私有 Worker** 的批量、隐私与零边际成本场景。原「`LTX-2 Distilled` + `Wan 2.2 TI2V-5B` 双模型先行」调整为「**先接已实测的 H3 Turbo Q4，再按质量缺口决定是否引入第二运行时**」，依据 [`H3_VIDEO_GPU_LIVE_20261126.md`](archive/reports/H3_VIDEO_GPU_LIVE_20261126.md)（单 RTX 3090、832×480 / 124 帧 / 含 32kHz 立体声：8 步 Turbo 中位 **149.3s**、峰值 **16.29 GiB**、单条生成费约 **`$0.0115`**；20 步基础 Q3 为 **323.4s** / **13.84 GiB**）与 [`H3_VIDEO_ACCELERATION_RESEARCH.md`](archive/research/H3_VIDEO_ACCELERATION_RESEARCH.md)。
  - [ ] **M4.3a 协议与产物管线（离线可验收，不烧 GPU）**：
    - `REQUEST_TOOLS` / `PROTOCOL.daemon.requestTools` / [`worker/transport/validator.py`](../worker/transport/validator.py) 增加 `tool=video`：只读 `video{}`（时长 / 帧率 / 分辨率 / 是否带音轨），不读扩散 `pipeline` 白名单；
    - [`shared/contract.js`](../shared/contract.js) 新增 `VIDEO` 边界（时长 1–10s、帧率 8–30、帧数 ≤240、单产物 ≤64MB），与 `WORKSHOP` 平级，`worker/contract.json` 同步重生成；
    - `models/*.json` 支持 `mediaType: "video"` + `video{}` + `runtime`；[`tools/build-assets.mjs`](../tools/build-assets.mjs) 的 `projectPresets` 是字段白名单，**必须显式透传**，否则模型卡静默丢字段；生成的预设要与 `cloudVideoPresetOf` **同形**，参数区 / 舞台 / 版本树不新增第二条视频分支；
    - [`server/output.js`](../server/output.js) 的 `mediaType` 判定改为显式映射（`video → 01.mp4`），`meta` 补 `fps / frames / hasAudio / duration`；`/api/file` 的 Range 复用既有实现；
    - 舞台视频默认**静音**播放并给一个音量开关：`<video autoPlay>` 带音轨在 Chromium 自动播放策略下会被拦或突然出声，两条体验都不能接受；
    - 验收：mock daemon 产出「静音 MP4 / 带音轨 MP4 / 损坏产物」三态，`test/video-host.mjs` 覆盖提交 → 轮询 → `/artifact` 下载 → 落盘 → `meta` → 取消；`check-client-video` 扩到本地视频预设。
  - [ ] **M4.3b H3 运行时接入（sd.cpp GGUF，预编译引擎）**：
    - **引擎不现编**：实测 CUDA 编译 **17.8 分钟**，产品侧只能由 CI 多阶段构建 `sd-cli`（arch 80/86/89）→ SHA-256 锁定 → 运行时按需下载；沿用 M3.4 本机引擎「固定版本 + 校验 + 可取消」口径，不把二进制塞进 3.17GB 基础镜像；
    - **资产清单**：[`tools/probes/h3-sdcpp-assets.json`](../tools/probes/h3-sdcpp-assets.json) 升级为正式清单，默认档 `q4-turbo-clipproj`（**19.149 GiB**，8 步、含 4B 文本端 + ClipProj + 视频/音频 VAE），`q3-clipproj`（**16.701 GiB**）作小盘位备选；固定 HF revision + 逐文件 SHA-256，禁止 `main` 漂移；
    - **推理**：新增 `worker/inference/video.py` 组装 `sd-cli`（`--llm` / `--embeddings-connectors` / `--llm_vision`、视频与音频 VAE），stdout 进度映射到 `/job.progress.step`；`--offload-to-cpu`、线程数与 VAE 分块按 `/health.hardware` 自适应，任务间 `empty_cache`；
    - **能力位**：`/health.capabilities.tools` 增 `video`，并回 `{ engine, variants, audio, maxFrames }`；Host 对不支持视频的节点**前置拦截**，不等到跑一半再失败；
    - **排队**：复用 `JobQueue` 串行槽位，不新建视频专用队列；`cloud-api` 与 `private-worker` 用同一预设 id、按 provider 能力位分流；
    - 验收（24GB 单卡）：480p / 5s / 8 步中位 ≤180s、峰值 ≤18 GiB、连续 2 条不 OOM、取消 ≤5s 释放显存、断线重连后仍可续查任务。
  - [ ] **M4.3c 质量与成本门禁（不通过不上线）**：
    - 三条难度梯度（自然场景 / 产品 / 快速运动）与 `cloud-api` MiniMax-H3 **同提示词**对照，判「动作稳定性 / 主体一致性 / 音画同步」；音频目前只有响度统计，必须补人工听审；
    - 成本按「冷启下载 + 首次加载 + 热请求」三段记账，单条成本 = 整机小时价 × 秒数 ÷ 3600 ÷ 合格率；低频用户不默认冷启（与 Vast 暂缓决策一致，见 [`MODEL_QUANTIZATION_AND_CLOUD_GPU_PLAN.md`](archive/completed-plans/MODEL_QUANTIZATION_AND_CLOUD_GPU_PLAN.md) §1）；
    - **第二运行时按缺口引入（当前无自有实测数据）**：`LTX-2` 与 `Wan 2.2` 目前只有公开权重与立项估算（专项规划 §2.1 的「7–11s / 2–4 分钟」无 bench 产物，分辨率 / 步数 / 是否含音频与加载的口径也不同），**接入前必须先跑单卡探针**（下载量 / 加载 / 8 步 FP8 或 GGUF / 峰值显存 / 画质）；两者都要 `diffusers` + 14B/19B 级重依赖，与 H3 的 sd.cpp 单二进制路径不是同一量级；仅当 H3 在首尾帧 / 768p / 中文对白 / 多参考上不达标时才启动；`quant_accel.resolve_video_plan` 目前只是策略层（只产配置对象），需要配套真正的 loader；FP8 需 SM89+，**8 步蒸馏路径默认关闭 TeaCache**（`MIN_STEPS_FOR_CACHE = 12`）；
    - **明确不做**：不向 T4 / 16GB 承诺 H3 Turbo（实测峰值 16.29 GiB 已越过 T4 的 15GB）；不在容器里现场编译 CUDA；不自动租 Vast 类按量实例；不引入 ComfyUI 节点栈。
- [x] **M4.4 云端 GPU 3D 资产主链路闭环（2026-12-03，详见 [`M4_4_CLOUD_3D_PLAN.md`](plans/M4_4_CLOUD_3D_PLAN.md)）**：自有云 GPU 生成 `.glb` → 二进制回传 → Host 落盘 → Three.js 预览，本机只负责预览。a-1～a-4、3090/T4 三次几何、工坊真实 UI 点击、b-0/b-1 预编译镜像与 RTX 4090 完整 PBR、RTX 3090 同节点 2D→PBR→2D 显存切换均已通过。混合切换 PBR 峰值 13,693 MiB，结束分配/保留 8/20 MiB，恢复 2D 8.56s，容器清理确认不存在。TRELLIS.2 b-2 也已通过 RTX 3090 五次 512/2K PBR与同节点返回 2D。TRELLIS.2 瘦身镜像也已完成构建与实机回归（压缩 3.787 GB，减少 52.25%）。保留实验版，Hunyuan 瘦身迁移/装配提速/拓扑后处理、正式 `worker-3d-v*` Tag/默认分支推送和 SPAR3D 待续。
  - [x] **M4.4a-1 契约与落盘（历史基线，2026-11-27）**：`REQUEST_TOOLS` / `requestTools` / validator 增 `tool=mesh3d`（单张 RGBA，可选 `texture` / `targetFaces`）；[`server/paths.js`](../server/paths.js) 补 GLB MIME、Range 与资源扩展名；Host 落盘前校验 GLB，并统一预检 Alpha / 边长。**本条记录中的 `cloud-api` / `local-gpu` 来源拒绝是当时的规则，已由 2026-11-29 算力作用域分层取代；当前来源路由见 [`SPEC.md §5.30`](SPEC.md#530-第二十六批交互补充算力与模型作用域分层顶栏收敛创作域工坊3d-云端自治已实施)。**
  - [x] **M4.4a-2 Worker 几何生成（RTX 3090 与 Kaggle Tesla T4 ×2 双实机三次验收均通过，2026-12-02）**：固定源码/权重 revision 与 SHA-256，核实单个 3.82 GB safetensors 已合并 DiT/conditioner/VAE；RGBA 实际透明内容检查、先卸载扩散管线、5 步 turbo + marching cubes + trimesh 简化/GLB 导出、原始字节 binary 交付、30 GiB 专属 LRU 与异常清显存已落地。真实 RTX 3090（缓存 36.7–37.2s、峰值 4241 MiB、结束 8 MiB）与 **Kaggle Tesla T4 ×2（Transformers 5.24.1 / torch 2.11.0+cu130，缓存加载+推理+导出 76.1–76.3s ≤120s、峰值 4242 MiB、结束 9 MiB、三次 SHA-256 一致、Kernel 自动清理 `absent`）** 均连续三次通过；3D 专项 41 项通过。
  - [x] **M4.4a-3 前端 `Mesh3DViewer`（已完成并通过浏览器验证，2026-11-28）**：Three.js 独立懒加载（约 gzip 151 kB）；旋转缩放/键盘/归一居中/线框/法线/统计/GLB 导出、WebGL 丢失重试与离开 dispose；首次渲染生成 320×320 PNG，经 `POST /api/mesh3d/preview` 校验写回，胶片条/作品库静态缩略图 + `3D` 标记；版本树透传 mesh3d 媒体及父链。1440/1024、浅深色与窄屏检查通过，预览场景使用明确标记的合成几何。
  - [x] **M4.4a-4 入口与工坊协作（真实 UI 点击验收通过，2026-12-02）**：工坊末端与舞台动作坞均接入 `mesh3d` 独立任务；Alpha / 尺寸校验、1024 缩放与 sourcePath 继承、非商用提示、重复提交抑制、失败恢复和完成焦点保护已实现。[`tools/preview/verify-mesh3d-ui.mjs`](../tools/preview/verify-mesh3d-ui.mjs) 在真实 standalone Host + Chromium 下验证了舞台动作坞 → 工坊表单点击提交 → `/artifact` GLB → `Mesh3DViewer` → 320×320 缩略图写回 → 3D↔2D 切换全链路零报错；`host-mesh3d` 16/16。T4 三次几何与预编译 3D 镜像发布也已通过（专项规划 §6.2b/c）；同节点 GPU 显存切换于 2026-12-03 通过（专项规划 §6.2d）。样例非水密网格，不承诺直接 3D 打印。
  - [ ] **M4.4a-5（可选）`SPAR3D` 带贴图探路**：HF `gated` 需 Token、`texture_baker` 需现场编译，放在 a 段末尾验证「基础 PBR 先行」，不阻塞主链路；不通过就只保留 2mini 白模 + 工坊 PBR 通道。
  - [x] **M4.4b-1 旗舰 PBR 容器与 `Hunyuan3D-2.1` 实机闭环（2026-12-02，SaladCloud RTX 4090 24GB 实机验收通过）**：独立 `worker/deploy/Dockerfile.3d`（`cudnn9-devel` + CI `BUILD_3D_OPS=1` 预编译 `custom_rasterizer` + `mesh_inpaint_processor`，已发布 `ghcr.io/nanxfu/aigc-worker-3d:edge` / `sha-5772b40`）；`/health` 仅在 `3d-devel` 且双预编译扩展真实可用时上报 `mesh3d.pbr: true`；`mesh3d-assets.json` 锁定 25 个权重文件与源码归档 `sourceSha256`；`mesh3d.py` 对齐上游 `Hunyuan3DDiTFlowMatchingPipeline` / `Hunyuan3DPaintConfig` 并用纯 `trimesh` 打包二进制内嵌 PBR `.glb`（零 `bpy`/`pymeshlab`/`pytorch_lightning`）。**SaladCloud RTX 4090 24GB 实机完整 PBR 验收通过**（[`test/mesh3d-pbr-salad-live.mjs`](../test/mesh3d-pbr-salad-live.mjs)：加载+推理+导出 333.1s，Stage 1 171.7s + Stage 2 159.2s，**峰值显存 13,696 MiB，结束 8 MiB**，产出 7.66 MiB（8,033,428 字节） 内嵌 `albedo`+`metallicRoughness` `.glb` 并通过 `inspectGlb` 与真实 Chromium `Mesh3DViewer` 渲染，容器自动清理 `confirmedAbsent=true`）。RTX 3090 同节点 2D→PBR→2D 显存切换已通过（2026-12-03，专项规划 §6.2d）；TRELLIS.2 的独立 b-2 实机闭环见下条；后续按需打正式 Tag、推送默认分支、验证更多题材并优化镜像/交付质量。
    - [x] **M4.4b-0 devel 容器与能力门禁（2026-11-29）**：新增独立 `worker/deploy/Dockerfile.3d`、`requirements-gpu-3d.txt` 与 `.github/workflows/worker-3d-image.yml`；容器通过 `AIGC_WORKER_PROFILE=3d-devel` / `/health.worker_profile` / `capabilities.mesh3d` 显式标识运行时。Host 对带贴图的 3D 任务先检查远端 `mesh3d.pbr` / 模型能力位，普通 runtime 节点返回可执行的切换提示；该条为 b-0 历史基线；b-1 已完成双扩展预编译、真实 PBR 能力探测与 RTX 4090 推理验收。
  - **共同底座（与 M4.3 共用，不重复造）**：资产清单（固定 revision + 逐文件 SHA-256）、`/artifact` 二进制 + Range、`/health.capabilities` 能力位 + Host 前置拦截、前端 `mediaType` 三态（image / video / mesh3d）单点判定。
  - [x] **TRELLIS.2 镜像瘦身（2026-12-03）**：devel 编译/runtime 交付、177 个 ELF 动态链接与冷缓存 JIT、独立体积 CI 及 RTX 3090 五次 PBR/返回 2D/预览/清理均通过。压缩 **3.787 GB（减少 52.25%）**、未压缩 rootfs 导出 **7.553 GB**，见 [`瘦身验收`](archive/reports/WORKER_IMAGE_SLIMMING_VALIDATION_20261203.md)。
  - [ ] **Hunyuan 镜像瘦身迁移**：原压缩 7.619 GB；使用已验证的多阶段方式，独立复测双扩展、完整 PBR 和显存切换。见 [`WORKER_IMAGE_SLIMMING_PLAN.md`](plans/WORKER_IMAGE_SLIMMING_PLAN.md)。
  - [ ] **TRELLIS.2 连续生成装配提速（待实施）**：瘦身版缓存请求为 135.12–144.88s，模型装配占 88–102s；评估 CPU 内存驻留/有界缓存并保留 GPU 释放、2D 切换与异常清理，不把扣装配耗时当作实际请求时间。见 [`后续优先级`](archive/reports/TRELLIS2_INTEGRATION.md#5-下一步优先级trellis2-瘦身已验收)。
  - [x] **3D 创作语义重构与算力统一路由（2026-12-06，详见 [`3D_CREATION_SEMANTICS_REDESIGN.md`](archive/completed-plans/3D_CREATION_SEMANTICS_REDESIGN.md)）**：图生 3D 已从工坊迁入「创作（图片 / 视频 / 3D）」；左栏 3D 表单默认在本机自动去背（合格透明 RGBA 直接复用），舞台动作坞与顶栏模型卡改为原地切态；工坊移除 `mesh3d` 工具与参数面板，面板内独立的 `workshopCloudProvider` 下拉框已删除，Host 保留旧字段兼容解析，实际执行节点按工具能力自动解析并在顶栏算力胶囊展示借用状态。
  - [ ] **3D 资产交付后处理（待实施）**：按用途验证碎片/法线/网格修复、UV 接缝与贴图导出，保留原 GLB 和版本链；先做同条件 Hunyuan/TRELLIS 题材对照，再决定扩大到 1024/cascade 或 SPAR3D。
  - [x] **M4.4b-2 TRELLIS.2 4B 原生 PBR（2026-12-03，512/2K 实机闭环通过，保留实验版）**：固定 16 文件/11.01 GB，独立原生镜像已构建发布为 `aigc-worker-3d:trellis2-sha-19df525`（压缩 7.931 GB）。RTX 3090 同节点三次盾牌+雕塑+机器人全部 PBR 成功；缓存请求 140.65–146.26s，PyTorch 峰值 2,685 MiB、结束分配/保留 8/24 MiB，返回 2D 10.01s；五份实际 GLB 浏览器六模式/四方向及缩略图写回通过，实例删除确认不存在。Worker 3D 53 项、Host 17/17；模型细节可辨识，但 UV 接缝/非水密拓扑仍需后处理。见 [`实机验收`](archive/reports/TRELLIS2_GPU_VALIDATION_20261203.md)。

---

## GTM：中文官网、宣传物料与 SEO / GEO（主体上线，剩截图/短片刷新）

> **专项规划**：[`WEBSITE_SEO_GEO_PLAN.md`](archive/completed-plans/WEBSITE_SEO_GEO_PLAN.md)（独立工程位于 `site/`，不影响主客户端与 Electron 打包）。

- [x] **暗房光桌官网主体与交互落地（`c8704a4`，2026-11-24）**：完成暗房/日光双主题系统、全视口幻灯机首屏 + 35mm 胶片长卷、垂直领域 100vh 滚动幕帘叙事（`DomainStory.astro`）、桌面工作台反色插页粘性叙事（全尺寸含分屏自适应）、同题 7 模型 A/B + 2.4× 放大镜实测（`BenchCompare.astro`，接入 28 张真机 WebP）、工坊交互实验室（`WorkshopLab.astro`），以及 `/`、`/models`、`/workshop`、`/guides/free-gpu-no-comfyui` 与 SEO/GEO 基础设施。
- [x] **上线体验加固与 Cloudflare Pages 就绪（2026-11-24）**：通过 `@fontsource/noto-serif-sc`（unicode-range 分片）与 `@fontsource/instrument-serif` 实现零 Google Fonts 外链自托管；补齐 `≤ 900px` 移动端折叠导航抽屉；实现按 OS 识别的下载入口并诚实标注首批仅验证 Windows x64（macOS / Linux 支持源码运行）；新增 `PUBLIC_SITE_URL` 环境变量驱动动态 `robots.txt` / `llms.txt` / `sitemap`、`.node-version`、`wrangler.toml` 与 Cloudflare Pages `_headers` 强缓存配置。
- [x] **真机工坊对照与 OG 封面图落地（2026-11-24）**：从实测 GPU 产出与本机算子结果导出高清 WebP 与 `.svg` 至 `site/public/assets/workshop/`，全面替换 `WorkshopLab.astro` 的 CSS 假滤镜示意（BiRefNet 透明底、VTracer 实算 SVG、余弦混边 2×2 平铺、Oklab 像素对齐、4 帧真实动画回放、Marigold 四通道 PBR）；生成 1200×630 暗房风 `og-cover.png`（可由 `site/scripts/generate-assets.py` 一键复现）。
- [x] **全套 5 篇 SEO / GEO 长尾种子页与指南索引（2026-11-24）**：补齐 `/guides` 总索引及 `aigc-studio-vs-comfyui`、`ai-pixel-art-sprite`、`ai-image-to-svg`、`mcp-claude-cursor-image` 4 篇指南页，配齐 `Article` / `FAQPage` / `CollectionPage` JSON-LD 与互链，`llms.txt` 与 `sitemap-0.xml` 完整收录 9 个页面。
- [x] **根目录 `README.md` 大修与盲测模板拆出（2026-11-24）**：将 9 维盲测英文提示词迁出至 [`MODEL_BENCHMARK_PROMPTS.md`](plans/MODEL_BENCHMARK_PROMPTS.md)；README 补齐商业生图/视频 API、6 项资产工坊、11 家 LLM、MCP、官网及 5 篇指南入口，产品版本收口为 `0.16.0`。
- [x] **官网埋点预埋与 `pages.dev` 过渡配置（2026-11-24）**：`site/src/layouts/BaseLayout.astro` 支持 `PUBLIC_CF_BEACON_TOKEN`（Cloudflare Web Analytics）与 `PUBLIC_UMAMI_WEBSITE_ID`（`download-client` 自定义点击事件），清理冲突的 `pnpm` 锁文件，默认域名兜底对齐已上线的 `https://aigc-studio-8rj.pages.dev`。
- [x] **冷启动发布包就绪（2026-11-24，2026-11-29 对齐 `0.18.2`）**：完成 Release Notes 模板与分渠道首发文案草稿（[`GTM_LAUNCH_PACK.md`](archive/completed-plans/GTM_LAUNCH_PACK.md)），并同步中英文 `README` 互链、`/en` 官网跳转与 `0.18.2` 全端版本号。
- [x] **Cloudflare Pages 控制台建站与官网上线（已完成）**：已连接 GitHub 仓库（Root `site` / Build `npm run build` / Output `dist`）并正式上线，后续随 `master` 推送自动同步最新版本元信息（`0.18.2`）。
- [ ] **实机 UI 截图与宣传短片刷新（待软件 UI 优化稳定后）**：替换桌面工作台最新实机截图，补拍高质量 6–8 秒静音循环短片与 15–20 秒核心主宣传片。

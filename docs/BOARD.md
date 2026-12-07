# AIGC Studio 开发文档看板

> 自动生成于 **2026-12-07 09:43** · 数据源：`git status` + `git log` + `docs/` 实时扫描（**请勿手动编辑**，执行 `npm run docs:board` 一键刷新）。

- **进行中规划（`docs/plans/`）**：`19` 篇（近期活跃 `13` · 休眠防遗忘 `6` · 待办已清可归档 `0`）
- **工作区未提交文档**：`5` 篇
- **时间线范围**：最近 `14` 天（活跃 `14` 天，防遗忘阈值 `3` 天）

## 一、工作区未提交变动（Working Tree）

| 状态 | 文档 | 分类 | 标题 | 本地修改时间 |
| :--- | :--- | :--- | :--- | :--- |
| 📝 🔀 重命名 | [ALGORITHMIC_100X_PERFORMANCE_PLAN.md](archive/completed-plans/ALGORITHMIC_100X_PERFORMANCE_PLAN.md) | 归档 | 算法与数据结构 100× 性能优化落地计划 | 2026-12-06 20:24 |
| 📝 🔀 重命名 | [GPU_RUNTIME_BASELINE_PLAN.md](archive/completed-plans/GPU_RUNTIME_BASELINE_PLAN.md) | 归档 | GPU 运行环境基线规划（RunPod / Vast 方向） | 2026-12-05 20:39 |
| 📝 🔀 重命名 | [MODEL_TIERS_AND_RUNTIME_PLANS.md](archive/completed-plans/MODEL_TIERS_AND_RUNTIME_PLANS.md) | 归档 | 模型、出图档位与执行方案维护规划 | 2026-12-05 20:39 |
| 📝 ✏️ 修改 | [OPEN_VIDEO_WORKER_DELIVERY_PLAN.md](plans/OPEN_VIDEO_WORKER_DELIVERY_PLAN.md) | 规划 | 开源视频模型统一 Worker 骨架与 Wan 2.2 I2V A14B 交付方案 | 2026-12-07 07:10 |
| 📝 ✏️ 修改 | [UNRELEASED.md](releases/UNRELEASED.md) | 发版 | UNRELEASED.md | 2026-12-07 09:43 |

## 二、防遗忘提醒（`docs/plans/` 超过 3 天未更新）

| 提醒 | 规划文档 | 任务进度 | 最后更新 | 最近一次提交 |
| :--- | :--- | :--- | :--- | :--- |
| 🔴 休眠 3天 · 剩 2 项待办 | [LOCAL_GPU_VULKAN_PLAN.md](plans/LOCAL_GPU_VULKAN_PLAN.md)<br/><sub>本机 Vulkan（stable-diffusion.cpp）生图部署与资源平缓优化方案</sub> | 6/8 (75%) | 2026-12-04（3天前） | feat: add high-resolution generation safeguards |
| 🟡 休眠 16天 | [MODEL_EXPERIMENT_GUIDE.md](plans/MODEL_EXPERIMENT_GUIDE.md)<br/><sub>新模型候选与实跑试验指南 (MODEL_EXPERIMENT_GUIDE)</sub> | — | 2026-11-21（16天前） | chore(release): AIGC Studio 独立客户端 Phase 1 落地（El… |
| 🟡 休眠 14天 | [RUNPOD_STAGE1_RUNBOOK.md](plans/RUNPOD_STAGE1_RUNBOOK.md)<br/><sub>阶段 1 运行手册：RunPod A5000 24G 验收（不建 Network Vo…</sub> | — | 2026-11-23（14天前） | docs: 新增 RunPod 阶段 1 配置清单与逐项验收手册 |
| 🟡 休眠 6天 | [PHOTO_RETOUCH_ATLAS.md](plans/PHOTO_RETOUCH_ATLAS.md)<br/><sub>AI 修图提示词图鉴接入</sub> | — | 2026-12-01（6天前） | feat(photo-retouch): pause atlas entrypoints an… |
| 🟡 休眠 4天 | [FLUX3_KLEIN_PLAN.md](plans/FLUX3_KLEIN_PLAN.md)<br/><sub>FLUX.3 Image Klein 模型接入规划</sub> | — | 2026-12-03（4天前） | feat(models): add FLUX.3 Image Klein cloud plan… |
| 🟡 休眠 4天 | [MODEL_BENCHMARK_PROMPTS.md](plans/MODEL_BENCHMARK_PROMPTS.md)<br/><sub>模型九维统一测试提示词（Benchmark Prompts）</sub> | — | 2026-12-03（4天前） | docs(models): sync MOSS and Krea integration an… |

## 三、按天变更时间线（最近 14 天，不含归档）

### 2026-12-07 周一（新增 2 · 修改 6）

| 动作 | 分类 | 文档 | 变更说明 |
| :--- | :--- | :--- | :--- |
| 📝 🆕 新增 | 规划 | [OPEN_VIDEO_WORKER_DELIVERY_PLAN.md](plans/OPEN_VIDEO_WORKER_DELIVERY_PLAN.md)<br/><sub>开源视频模型统一 Worker 骨架与 Wan 2.2 I2V A14B 交付方案</sub> | 未提交（M）；feat(video): deliver unified open video worker s… (`50c077e`) |
| 📝 ✏️ 修改 | 发版 | [UNRELEASED.md](releases/UNRELEASED.md)<br/><sub>UNRELEASED.md</sub> | 未提交（M） |
| 🆕 新增 | 规划 | [PROMPT_EDITOR_UX_AND_ATTRIBUTION_PLAN.md](plans/PROMPT_EDITOR_UX_AND_ATTRIBUTION_PLAN.md)<br/><sub>提示词编辑器 UX 升级与生成前后生效度评估规划方案</sub> | feat(tags): complete L3 extra-tag GPU probe merge, mode… (`c94ad16`) |
| ✏️ 修改 | 规划 | [PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md](plans/PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md)<br/><sub>提示词智能与 Danbooru 标签系统设计方案（L1 + L2 + L3 必做）</sub> | feat(tags): complete L3 extra-tag GPU probe merge, mode… (`c94ad16`) |
| ✏️ 修改 | 规划 | [VAST_HOST_SELECTOR_PLAN.md](plans/VAST_HOST_SELECTOR_PLAN.md)<br/><sub>Vast.ai 主机选择器：防费用膨胀公式与接入规划</sub> | feat(vast): expand cu124 GPU pool across 16G-48G tiers … (`acc52e0`) |
| ✏️ 修改 | 核心 | [README.md](README.md)<br/><sub>AIGC Studio 文档索引</sub> | feat(tags): complete L3 extra-tag GPU probe merge, mode… (`c94ad16`) |
| ✏️ 修改 | 核心 | [ROADMAP.md](ROADMAP.md)<br/><sub>AIGC Studio 独立客户端演进路线图与待办清单（ROADMAP）</sub> | feat(tags): complete L3 extra-tag GPU probe merge, mode… (`c94ad16`) |
| ✏️ 修改 | 核心 | [SPEC.md](SPEC.md)<br/><sub>技术规格与接口契约 (SPEC)</sub> | feat(tags): complete L3 extra-tag GPU probe merge, mode… (`c94ad16`) |

### 2026-12-06 周日（新增 6 · 修改 10）

| 动作 | 分类 | 文档 | 变更说明 |
| :--- | :--- | :--- | :--- |
| 🆕 新增 | 规划 | ~~`ALGORITHMIC_100X_PERFORMANCE_PLAN.md`~~<br/><sub>ALGORITHMIC_100X_PERFORMANCE_PLAN.md</sub> | perf: algorithmic and data-structure optimizations acro… (`5c4d9ae`) |
| 🆕 新增 | 规划 | [VAST_HOST_SELECTOR_PLAN.md](plans/VAST_HOST_SELECTOR_PLAN.md)<br/><sub>Vast.ai 主机选择器：防费用膨胀公式与接入规划</sub> | feat(vast): add Vast.ai compute provider, host selector… (`5d2cf04`) |
| 🆕 新增 | 核心 | [POSE_LIBRARY.md](POSE_LIBRARY.md)<br/><sub>姿势库（Pose Library）产品与架构设计</sub> | feat(pose): add pose library UI and on-demand depth map… (`5d59e59`) |
| 🆕 新增 | 核心 | [REFACTOR_MASTER_PLAN.md](REFACTOR_MASTER_PLAN.md)<br/><sub>AIGC Studio 架构重构落地总纲（v0.21 ~ v0.23）</sub> | docs(wave3): record v0.20->v0.23 standalone upgrade acc… (`00d1113`) |
| 🆕 新增 | 发版 | [TEMPLATE.md](releases/TEMPLATE.md)<br/><sub>TEMPLATE.md</sub> | feat(release): add user-facing release notes pipeline, … (`f2806e7`) |
| 🆕 新增 | 发版 | [UNRELEASED.md](releases/UNRELEASED.md)<br/><sub>UNRELEASED.md</sub> | feat(release): add user-facing release notes pipeline, … (`f2806e7`) |
| ✏️ 修改 | 规划 | [custom_lora_and_video_plan.md](plans/custom_lora_and_video_plan.md)<br/><sub>自定义模型 / LoRA 卡、AI 读卡器与视频生成产品需求文档（PRD）</sub> | feat(lora): add LoRA card library, remote URL streaming… (`b84d5de`) |
| ✏️ 修改 | 规划 | [M2_8_RELEASE_AND_UPDATER_SPEC.md](plans/M2_8_RELEASE_AND_UPDATER_SPEC.md)<br/><sub>发布通道与应用内更新（里程碑 M2.8）实施规格</sub> | feat(release): add user-facing release notes pipeline, … (`f2806e7`) |
| ✏️ 修改 | 规划 | [M4_4_CLOUD_3D_PLAN.md](plans/M4_4_CLOUD_3D_PLAN.md)<br/><sub>M4.4 专项规划：云端 GPU 3D 资产自部署闭环</sub> | feat(3d): move image-to-3D into the creation domain and… (`ab77142`) |
| ✏️ 修改 | 规划 | [PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md](plans/PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md)<br/><sub>提示词智能与 Danbooru 标签系统设计方案（L1 + L2 + L3 必做）</sub> | docs: record prompt-intelligence L1/L3 status and LoRA … (`10b8bc9`) |
| ✏️ 修改 | 核心 | [DESIGN.md](DESIGN.md)<br/><sub>UI 设计规范与系统设计令牌 (DESIGN)</sub> | fix(brand): unify installer, window, tray and in-app ic… (`a468816`) |
| ✏️ 修改 | 核心 | [PRODUCT.md](PRODUCT.md)<br/><sub>Product</sub> | feat(3d): move image-to-3D into the creation domain and… (`ab77142`) |
| ✏️ 修改 | 核心 | [PROVIDER_INTERACTION_RULES.md](PROVIDER_INTERACTION_RULES.md)<br/><sub>算力选择与任务执行边界</sub> | feat(3d): move image-to-3D into the creation domain and… (`ab77142`) |
| ✏️ 修改 | 核心 | [README.md](README.md)<br/><sub>AIGC Studio 文档索引</sub> | feat(3d): move image-to-3D into the creation domain and… (`ab77142`) |
| ✏️ 修改 | 核心 | [ROADMAP.md](ROADMAP.md)<br/><sub>AIGC Studio 独立客户端演进路线图与待办清单（ROADMAP）</sub> | perf: algorithmic and data-structure optimizations acro… (`5c4d9ae`) |
| ✏️ 修改 | 核心 | [SPEC.md](SPEC.md)<br/><sub>技术规格与接口契约 (SPEC)</sub> | feat(lora): add LoRA card library, remote URL streaming… (`b84d5de`) |

### 2026-12-05 周六（新增 4 · 修改 15）

| 动作 | 分类 | 文档 | 变更说明 |
| :--- | :--- | :--- | :--- |
| 🆕 新增 | 规划 | [custom_lora_and_video_plan.md](plans/custom_lora_and_video_plan.md)<br/><sub>自定义模型 / LoRA 卡、AI 读卡器与视频生成产品需求文档（PRD）</sub> | docs: codebase (`d6bb063`) |
| 🆕 新增 | 规划 | [HIGHRES_ACCEPTANCE_TOOL.md](plans/HIGHRES_ACCEPTANCE_TOOL.md)<br/><sub>高分辨率真机验收工具</sub> | docs: sync high-resolution acceptance evidence and RAM … (`f78c7bd`) |
| 🆕 新增 | 规划 | [PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md](plans/PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md)<br/><sub>提示词智能与 Danbooru 标签系统设计方案（L1 + L2 + L3 必做）</sub> | chore(release): 0.19.0 (`712f0fb`) |
| 🆕 新增 | 核心 | [README.md](README.md)<br/><sub>AIGC Studio 文档索引</sub> | docs: reorganize flat docs into plans/archive, rewrite … (`0cad1b6`) |
| ✏️ 修改 | 规划 | [CLOUD_GPU_COLD_START_OPTIMIZATION_PLAN.md](plans/CLOUD_GPU_COLD_START_OPTIMIZATION_PLAN.md)<br/><sub>云端 GPU 冷启动优化规划（依赖安装与编译阶段）</sub> | perf(worker): phase-2 cold-start — baked workshop deps,… (`971b96d`) |
| ✏️ 修改 | 规划 | [HIGH_RESOLUTION_GENERATION_PLAN.md](plans/HIGH_RESOLUTION_GENERATION_PLAN.md)<br/><sub>高分辨率生图、画幅/档位解耦与显存优化调研及实施规划</sub> | feat(control): add depth control maps and unify stage u… (`7fc18e0`) |
| ✏️ 修改 | 规划 | [SDXL_CONTROLNET_UNION_PLAN.md](plans/SDXL_CONTROLNET_UNION_PLAN.md)<br/><sub>SDXL ControlNet Union ProMax 接入调研与实施方案</sub> | chore(release): 0.19.0；feat(control): gate ControlNet s… (`712f0fb`) |
| ✏️ 修改 | 核心 | [COLAB_TROUBLESHOOTING.md](COLAB_TROUBLESHOOTING.md)<br/><sub>Colab 登录、关机与恢复（2026-11-30）</sub> | docs: reorganize flat docs into plans/archive, rewrite … (`0cad1b6`) |
| ✏️ 修改 | 核心 | [DESIGN.md](DESIGN.md)<br/><sub>UI 设计规范与系统设计令牌 (DESIGN)</sub> | docs: scrub remaining DSH/plugin refs, add SECURITY/PR … (`fd0356c`) |
| ✏️ 修改 | 核心 | [GPU_PROVIDER_COMPARISON.md](GPU_PROVIDER_COMPARISON.md)<br/><sub>GPU 服务商选型：RunPod / Vast.ai / AutoDL（2026-…</sub> | docs: reorganize flat docs into plans/archive, rewrite … (`0cad1b6`) |
| ✏️ 修改 | 核心 | [LIVE_ACCEPTANCE.md](LIVE_ACCEPTANCE.md)<br/><sub>真机验收手册（M2）</sub> | docs: reorganize flat docs into plans/archive, rewrite … (`0cad1b6`) |
| ✏️ 修改 | 核心 | [MODEL_ASSET_SPEC.md](MODEL_ASSET_SPEC.md)<br/><sub>模型资产规范与录入指南 (MODEL_ASSET_SPEC)</sub> | docs: reorganize flat docs into plans/archive, rewrite … (`0cad1b6`) |
| ✏️ 修改 | 核心 | [MODEL_CARD_SPEC.md](MODEL_CARD_SPEC.md)<br/><sub>模型选择卡重构规格说明 (MODEL_CARD_SPEC)</sub> | docs: reorganize flat docs into plans/archive, rewrite … (`0cad1b6`) |
| ✏️ 修改 | 核心 | [PRODUCT.md](PRODUCT.md)<br/><sub>Product</sub> | docs: reorganize flat docs into plans/archive, rewrite … (`0cad1b6`) |
| ✏️ 修改 | 核心 | [PROVIDER_INTERACTION_RULES.md](PROVIDER_INTERACTION_RULES.md)<br/><sub>算力选择与任务执行边界</sub> | docs: reorganize flat docs into plans/archive, rewrite … (`0cad1b6`) |
| ✏️ 修改 | 核心 | [REAL_GPU_ACCEPTANCE.md](REAL_GPU_ACCEPTANCE.md)<br/><sub>真实 GPU / 设备验收清单（Phase 2 收尾）</sub> | docs: reorganize flat docs into plans/archive, rewrite … (`0cad1b6`) |
| ✏️ 修改 | 核心 | [ROADMAP.md](ROADMAP.md)<br/><sub>AIGC Studio 独立客户端演进路线图与待办清单（ROADMAP）</sub> | docs: reorganize flat docs into plans/archive, rewrite … (`0cad1b6`) |
| ✏️ 修改 | 核心 | [SPEC.md](SPEC.md)<br/><sub>技术规格与接口契约 (SPEC)</sub> | docs: scrub remaining DSH/plugin refs, add SECURITY/PR … (`fd0356c`) |
| ✏️ 修改 | 核心 | [TROUBLESHOOTING.md](TROUBLESHOOTING.md)<br/><sub>故障排查与已知环境问题 (TROUBLESHOOTING)</sub> | docs: scrub remaining DSH/plugin refs, add SECURITY/PR … (`fd0356c`) |
| 🔀 重命名 | 规划 | [M4_4_CLOUD_3D_PLAN.md](plans/M4_4_CLOUD_3D_PLAN.md)<br/><sub>M4.4 专项规划：云端 GPU 3D 资产自部署闭环</sub> | docs: reorganize flat docs into plans/archive, rewrite … (`0cad1b6`) |
| 🔀 重命名 | 规划 | [M4_VIDEO_AND_GAME_ASSET_PLAN.md](plans/M4_VIDEO_AND_GAME_ASSET_PLAN.md)<br/><sub>M4 专项规划：AI 视频部署、游戏素材 / UI 基础设施与渐进式演进</sub> | docs: reorganize flat docs into plans/archive, rewrite … (`0cad1b6`) |
| 🔀 重命名 | 规划 | [WORKER_IMAGE_SLIMMING_PLAN.md](plans/WORKER_IMAGE_SLIMMING_PLAN.md)<br/><sub>Worker 镜像瘦身待办（2026-12-03）</sub> | docs: reorganize flat docs into plans/archive, rewrite … (`0cad1b6`) |

### 2026-12-04 周五（新增 4 · 修改 5）

| 动作 | 分类 | 文档 | 变更说明 |
| :--- | :--- | :--- | :--- |
| 🆕 新增 | 规划 | [CLOUD_GPU_COLD_START_OPTIMIZATION_PLAN.md](plans/CLOUD_GPU_COLD_START_OPTIMIZATION_PLAN.md)<br/><sub>云端 GPU 冷启动优化规划（依赖安装与编译阶段）</sub> | feat: add high-resolution generation safeguards (`0832e49`) |
| 🆕 新增 | 规划 | [HIGH_RESOLUTION_GENERATION_PLAN.md](plans/HIGH_RESOLUTION_GENERATION_PLAN.md)<br/><sub>高分辨率生图、画幅/档位解耦与显存优化调研及实施规划</sub> | feat: add adaptive high-resolution refinement；feat: add… (`43e9e7e`) |
| 🆕 新增 | 规划 | [SDXL_CONTROLNET_UNION_PLAN.md](plans/SDXL_CONTROLNET_UNION_PLAN.md)<br/><sub>SDXL ControlNet Union ProMax 接入调研与实施方案</sub> | feat: add high-resolution generation safeguards；feat(lo… (`0832e49`) |
| 🆕 新增 | 核心 | [REAL_GPU_ACCEPTANCE.md](REAL_GPU_ACCEPTANCE.md)<br/><sub>真实 GPU / 设备验收清单（Phase 2 收尾）</sub> | docs: add real-device acceptance runbook and record gre… (`1ad934b`) |
| ✏️ 修改 | 规划 | [LOCAL_GPU_VULKAN_PLAN.md](plans/LOCAL_GPU_VULKAN_PLAN.md)<br/><sub>本机 Vulkan（stable-diffusion.cpp）生图部署与资源平缓优…</sub> | feat: add high-resolution generation safeguards (`0832e49`) |
| ✏️ 修改 | 核心 | [ARCHITECTURE.md](ARCHITECTURE.md)<br/><sub>架构设计与工程约束（ARCHITECTURE）</sub> | refactor(phase2): finish service/studio splits and reti… (`cad6fbb`) |
| ✏️ 修改 | 核心 | [MODEL_ASSET_SPEC.md](MODEL_ASSET_SPEC.md)<br/><sub>模型资产规范与录入指南 (MODEL_ASSET_SPEC)</sub> | feat: add high-resolution generation safeguards；feat(ph… (`0832e49`) |
| ✏️ 修改 | 核心 | [ROADMAP.md](ROADMAP.md)<br/><sub>AIGC Studio 独立客户端演进路线图与待办清单（ROADMAP）</sub> | feat: add high-resolution generation safeguards (`0832e49`) |
| ✏️ 修改 | 核心 | [SPEC.md](SPEC.md)<br/><sub>技术规格与接口契约 (SPEC)</sub> | feat: add high-resolution generation safeguards；feat(ph… (`0832e49`) |

### 2026-12-03 周四（新增 2 · 修改 12）

| 动作 | 分类 | 文档 | 变更说明 |
| :--- | :--- | :--- | :--- |
| 🆕 新增 | 规划 | [FLUX3_KLEIN_PLAN.md](plans/FLUX3_KLEIN_PLAN.md)<br/><sub>FLUX.3 Image Klein 模型接入规划</sub> | feat(models): add FLUX.3 Image Klein cloud plan, Modula… (`9dbf18c`) |
| 🆕 新增 | 规划 | [WORKER_IMAGE_SLIMMING_PLAN.md](plans/WORKER_IMAGE_SLIMMING_PLAN.md)<br/><sub>Worker 镜像瘦身待办（2026-12-03）</sub> | docs(workspace): record committed artifacts and concurr… (`4bca61b`) |
| ✏️ 修改 | 规划 | ~~`GPU_RUNTIME_BASELINE_PLAN.md`~~<br/><sub>GPU_RUNTIME_BASELINE_PLAN.md</sub> | docs(worker): accept TRELLIS.2 slim image and RTX 3090 … (`53d6472`) |
| ✏️ 修改 | 规划 | [M4_4_CLOUD_3D_PLAN.md](plans/M4_4_CLOUD_3D_PLAN.md)<br/><sub>M4.4 专项规划：云端 GPU 3D 资产自部署闭环</sub> | docs(workspace): record committed artifacts and concurr… (`4bca61b`) |
| ✏️ 修改 | 规划 | [M4_VIDEO_AND_GAME_ASSET_PLAN.md](plans/M4_VIDEO_AND_GAME_ASSET_PLAN.md)<br/><sub>M4 专项规划：AI 视频部署、游戏素材 / UI 基础设施与渐进式演进</sub> | docs(m44): align milestone summaries with accepted slim… (`eb84c7c`) |
| ✏️ 修改 | 规划 | [MODEL_BENCHMARK_PROMPTS.md](plans/MODEL_BENCHMARK_PROMPTS.md)<br/><sub>模型九维统一测试提示词（Benchmark Prompts）</sub> | docs(models): sync MOSS and Krea integration and benchm… (`68bd2d2`) |
| ✏️ 修改 | 规划 | ~~`MODEL_TIERS_AND_RUNTIME_PLANS.md`~~<br/><sub>MODEL_TIERS_AND_RUNTIME_PLANS.md</sub> | docs(models): sync MOSS and Krea integration and benchm… (`68bd2d2`) |
| ✏️ 修改 | 核心 | [ARCHITECTURE.md](ARCHITECTURE.md)<br/><sub>架构设计与工程约束（ARCHITECTURE）</sub> | feat(chat): add clickable assistant decision cards (`4a3f541`) |
| ✏️ 修改 | 核心 | [COLAB_TROUBLESHOOTING.md](COLAB_TROUBLESHOOTING.md)<br/><sub>Colab 登录、关机与恢复（2026-11-30）</sub> | fix(colab): recover unassigned requests and expose clea… (`ecd0081`) |
| ✏️ 修改 | 核心 | [DESIGN.md](DESIGN.md)<br/><sub>UI 设计规范与系统设计令牌 (DESIGN)</sub> | fix(agent): preserve model selection and prepare local … (`026c441`) |
| ✏️ 修改 | 核心 | [MODEL_CARD_SPEC.md](MODEL_CARD_SPEC.md)<br/><sub>模型选择卡重构规格说明 (MODEL_CARD_SPEC)</sub> | docs(models): sync MOSS and Krea integration and benchm… (`68bd2d2`) |
| ✏️ 修改 | 核心 | [PROVIDER_INTERACTION_RULES.md](PROVIDER_INTERACTION_RULES.md)<br/><sub>算力选择与任务执行边界</sub> | fix(agent): preserve model selection and prepare local … (`026c441`) |
| ✏️ 修改 | 核心 | [ROADMAP.md](ROADMAP.md)<br/><sub>AIGC Studio 独立客户端演进路线图与待办清单（ROADMAP）</sub> | fix(agent): preserve model selection and prepare local … (`026c441`) |
| ✏️ 修改 | 核心 | [SPEC.md](SPEC.md)<br/><sub>技术规格与接口契约 (SPEC)</sub> | fix(security): harden launch auth and workspace switchi… (`1b8806c`) |

### 2026-12-02 周三（修改 10）

| 动作 | 分类 | 文档 | 变更说明 |
| :--- | :--- | :--- | :--- |
| ✏️ 修改 | 规划 | [M4_4_CLOUD_3D_PLAN.md](plans/M4_4_CLOUD_3D_PLAN.md)<br/><sub>M4.4 专项规划：云端 GPU 3D 资产自部署闭环</sub> | docs(mesh3d): record SaladCloud RTX 4090 24GB Hunyuan3D… (`104a04d`) |
| ✏️ 修改 | 规划 | ~~`MODEL_TIERS_AND_RUNTIME_PLANS.md`~~<br/><sub>MODEL_TIERS_AND_RUNTIME_PLANS.md</sub> | feat(models): add RealVisXL V5.0 and FLUX.2 Klein 9B Ba… (`da5a7c7`) |
| ✏️ 修改 | 核心 | [ARCHITECTURE.md](ARCHITECTURE.md)<br/><sub>架构设计与工程约束（ARCHITECTURE）</sub> | fix(models): tune RealVisXL sampling and add per-model … (`e3d7769`) |
| ✏️ 修改 | 核心 | [DESIGN.md](DESIGN.md)<br/><sub>UI 设计规范与系统设计令牌 (DESIGN)</sub> | fix(studio): preserve local precision and track model d… (`1ad3ea4`) |
| ✏️ 修改 | 核心 | [MODEL_ASSET_SPEC.md](MODEL_ASSET_SPEC.md)<br/><sub>模型资产规范与录入指南 (MODEL_ASSET_SPEC)</sub> | fix(models): tune RealVisXL sampling and add per-model … (`e3d7769`) |
| ✏️ 修改 | 核心 | [MODEL_CARD_SPEC.md](MODEL_CARD_SPEC.md)<br/><sub>模型选择卡重构规格说明 (MODEL_CARD_SPEC)</sub> | fix(studio): preserve local precision and track model d… (`1ad3ea4`) |
| ✏️ 修改 | 核心 | [PROVIDER_INTERACTION_RULES.md](PROVIDER_INTERACTION_RULES.md)<br/><sub>算力选择与任务执行边界</sub> | fix(studio): preserve local precision and track model d… (`1ad3ea4`) |
| ✏️ 修改 | 核心 | [ROADMAP.md](ROADMAP.md)<br/><sub>AIGC Studio 独立客户端演进路线图与待办清单（ROADMAP）</sub> | feat(models): add uncensored model presets, local Q4/Q8… (`3704e1a`) |
| ✏️ 修改 | 核心 | [SPEC.md](SPEC.md)<br/><sub>技术规格与接口契约 (SPEC)</sub> | feat(studio): add visual inspiration prompt wall to dra… (`d49909c`) |
| ✏️ 修改 | 核心 | [TROUBLESHOOTING.md](TROUBLESHOOTING.md)<br/><sub>故障排查与已知环境问题 (TROUBLESHOOTING)</sub> | fix(salad): guard model switches and tolerate transient… (`9f6cd24`) |

### 2026-12-01 周二（修改 5）

| 动作 | 分类 | 文档 | 变更说明 |
| :--- | :--- | :--- | :--- |
| ✏️ 修改 | 规划 | [PHOTO_RETOUCH_ATLAS.md](plans/PHOTO_RETOUCH_ATLAS.md)<br/><sub>AI 修图提示词图鉴接入</sub> | feat(photo-retouch): pause atlas entrypoints and agent … (`a0cb477`) |
| ✏️ 修改 | 核心 | [ARCHITECTURE.md](ARCHITECTURE.md)<br/><sub>架构设计与工程约束（ARCHITECTURE）</sub> | feat(upscale): raise limits to 4K, tile remote SR, queu… (`0f2a002`) |
| ✏️ 修改 | 核心 | [ROADMAP.md](ROADMAP.md)<br/><sub>AIGC Studio 独立客户端演进路线图与待办清单（ROADMAP）</sub> | feat(photo-retouch): pause atlas entrypoints and agent … (`a0cb477`) |
| ✏️ 修改 | 核心 | [SPEC.md](SPEC.md)<br/><sub>技术规格与接口契约 (SPEC)</sub> | feat(upscale): raise limits to 4K, tile remote SR, queu… (`0f2a002`) |
| ✏️ 修改 | 核心 | [TROUBLESHOOTING.md](TROUBLESHOOTING.md)<br/><sub>故障排查与已知环境问题 (TROUBLESHOOTING)</sub> | feat(upscale): raise limits to 4K, tile remote SR, queu… (`0f2a002`) |

### 2026-11-30 周一（新增 3 · 修改 5）

| 动作 | 分类 | 文档 | 变更说明 |
| :--- | :--- | :--- | :--- |
| 🆕 新增 | 规划 | ~~`MODEL_TIERS_AND_RUNTIME_PLANS.md`~~<br/><sub>MODEL_TIERS_AND_RUNTIME_PLANS.md</sub> | docs(models): clarify incomplete Klein Base acceptance … (`1697b51`) |
| 🆕 新增 | 规划 | [PHOTO_RETOUCH_ATLAS.md](plans/PHOTO_RETOUCH_ATLAS.md)<br/><sub>AI 修图提示词图鉴接入</sub> | feat: integrate photo retouch atlas (`222fd06`) |
| 🆕 新增 | 核心 | [COLAB_TROUBLESHOOTING.md](COLAB_TROUBLESHOOTING.md)<br/><sub>Colab 登录、关机与恢复（2026-11-30）</sub> | fix(colab): harden OAuth and runtime cleanup (`ba7d77c`) |
| ✏️ 修改 | 规划 | [LOCAL_GPU_VULKAN_PLAN.md](plans/LOCAL_GPU_VULKAN_PLAN.md)<br/><sub>本机 Vulkan（stable-diffusion.cpp）生图部署与资源平缓优…</sub> | feat(models): add maintained runtime plans and phase-on… (`cc92c27`) |
| ✏️ 修改 | 核心 | [MODEL_ASSET_SPEC.md](MODEL_ASSET_SPEC.md)<br/><sub>模型资产规范与录入指南 (MODEL_ASSET_SPEC)</sub> | feat(models): bind maintained runtime plans through Hos… (`476f16a`) |
| ✏️ 修改 | 核心 | [PROVIDER_INTERACTION_RULES.md](PROVIDER_INTERACTION_RULES.md)<br/><sub>算力选择与任务执行边界</sub> | feat(models): bind maintained runtime plans through Hos… (`476f16a`) |
| ✏️ 修改 | 核心 | [ROADMAP.md](ROADMAP.md)<br/><sub>AIGC Studio 独立客户端演进路线图与待办清单（ROADMAP）</sub> | fix(colab): harden OAuth and runtime cleanup；docs(model… (`ba7d77c`) |
| ✏️ 修改 | 核心 | [SPEC.md](SPEC.md)<br/><sub>技术规格与接口契约 (SPEC)</sub> | fix(colab): harden OAuth and runtime cleanup；feat(model… (`ba7d77c`) |

### 2026-11-29 周日（新增 1 · 修改 5）

| 动作 | 分类 | 文档 | 变更说明 |
| :--- | :--- | :--- | :--- |
| 🆕 新增 | 核心 | [PROVIDER_INTERACTION_RULES.md](PROVIDER_INTERACTION_RULES.md)<br/><sub>算力选择与任务执行边界</sub> | chore: checkpoint local GPU model preparation work；fix(… (`acf02d4`) |
| ✏️ 修改 | 规划 | [LOCAL_GPU_VULKAN_PLAN.md](plans/LOCAL_GPU_VULKAN_PLAN.md)<br/><sub>本机 Vulkan（stable-diffusion.cpp）生图部署与资源平缓优…</sub> | feat(local-gpu): wire FLUX.2 Klein native ref_images br… (`37fdf48`) |
| ✏️ 修改 | 规划 | [M4_4_CLOUD_3D_PLAN.md](plans/M4_4_CLOUD_3D_PLAN.md)<br/><sub>M4.4 专项规划：云端 GPU 3D 资产自部署闭环</sub> | feat: add 3d-devel worker profile and mesh3d pbr gate；c… (`194433f`) |
| ✏️ 修改 | 核心 | [DESIGN.md](DESIGN.md)<br/><sub>UI 设计规范与系统设计令牌 (DESIGN)</sub> | fix(studio): preserve queued tasks across provider swit… (`aa888a6`) |
| ✏️ 修改 | 核心 | [ROADMAP.md](ROADMAP.md)<br/><sub>AIGC Studio 独立客户端演进路线图与待办清单（ROADMAP）</sub> | feat: add 3d-devel worker profile and mesh3d pbr gate；c… (`194433f`) |
| ✏️ 修改 | 核心 | [SPEC.md](SPEC.md)<br/><sub>技术规格与接口契约 (SPEC)</sub> | feat: add 3d-devel worker profile and mesh3d pbr gate；c… (`194433f`) |

### 2026-11-28 周六（修改 8）

| 动作 | 分类 | 文档 | 变更说明 |
| :--- | :--- | :--- | :--- |
| ✏️ 修改 | 规划 | [LOCAL_GPU_VULKAN_PLAN.md](plans/LOCAL_GPU_VULKAN_PLAN.md)<br/><sub>本机 Vulkan（stable-diffusion.cpp）生图部署与资源平缓优…</sub> | docs: record local generation workflow delivery and ver… (`3e40f10`) |
| ✏️ 修改 | 规划 | [M4_4_CLOUD_3D_PLAN.md](plans/M4_4_CLOUD_3D_PLAN.md)<br/><sub>M4.4 专项规划：云端 GPU 3D 资产自部署闭环</sub> | feat(mesh3d): complete cloud geometry and preview workf… (`fd58948`) |
| ✏️ 修改 | 规划 | [M4_VIDEO_AND_GAME_ASSET_PLAN.md](plans/M4_VIDEO_AND_GAME_ASSET_PLAN.md)<br/><sub>M4 专项规划：AI 视频部署、游戏素材 / UI 基础设施与渐进式演进</sub> | feat(mesh3d): complete cloud geometry and preview workf… (`fd58948`) |
| ✏️ 修改 | 核心 | [design-full.md](.impeccable/design-full.md)<br/><sub>UI 设计规范与系统设计令牌 (DESIGN)</sub> | feat(studio): refine status colors and continuous artwo… (`3590b0b`) |
| ✏️ 修改 | 核心 | [DESIGN.md](DESIGN.md)<br/><sub>UI 设计规范与系统设计令牌 (DESIGN)</sub> | feat(studio): add delight across creation and asset rev… (`394bde1`) |
| ✏️ 修改 | 核心 | [MODEL_ASSET_SPEC.md](MODEL_ASSET_SPEC.md)<br/><sub>模型资产规范与录入指南 (MODEL_ASSET_SPEC)</sub> | docs: record local generation workflow delivery and ver… (`3e40f10`) |
| ✏️ 修改 | 核心 | [ROADMAP.md](ROADMAP.md)<br/><sub>AIGC Studio 独立客户端演进路线图与待办清单（ROADMAP）</sub> | feat(mesh3d): complete cloud geometry and preview workf… (`fd58948`) |
| ✏️ 修改 | 核心 | [SPEC.md](SPEC.md)<br/><sub>技术规格与接口契约 (SPEC)</sub> | feat(mesh3d): complete cloud geometry and preview workf… (`fd58948`) |

### 2026-11-27 周五（新增 1 · 修改 5）

| 动作 | 分类 | 文档 | 变更说明 |
| :--- | :--- | :--- | :--- |
| 🆕 新增 | 规划 | [M4_4_CLOUD_3D_PLAN.md](plans/M4_4_CLOUD_3D_PLAN.md)<br/><sub>M4.4 专项规划：云端 GPU 3D 资产自部署闭环</sub> | feat(mesh3d): complete M4.4a-1 contract, host GLB valid… (`042ad7d`) |
| ✏️ 修改 | 规划 | [LOCAL_GPU_VULKAN_PLAN.md](plans/LOCAL_GPU_VULKAN_PLAN.md)<br/><sub>本机 Vulkan（stable-diffusion.cpp）生图部署与资源平缓优…</sub> | feat(local-gpu): support img2img and inpaint with mask … (`d0d5a01`) |
| ✏️ 修改 | 规划 | [M4_VIDEO_AND_GAME_ASSET_PLAN.md](plans/M4_VIDEO_AND_GAME_ASSET_PLAN.md)<br/><sub>M4 专项规划：AI 视频部署、游戏素材 / UI 基础设施与渐进式演进</sub> | feat(workshop): complete M4.2f hybrid compute, M3.5 Pha… (`7f76a1e`) |
| ✏️ 修改 | 核心 | [ARCHITECTURE.md](ARCHITECTURE.md)<br/><sub>架构设计与工程约束（ARCHITECTURE）</sub> | chore(release): 收口 0.17.0（M4.2e 光影空间工坊、心跳加固与双语文档对齐） (`5a96eda`) |
| ✏️ 修改 | 核心 | [ROADMAP.md](ROADMAP.md)<br/><sub>AIGC Studio 独立客户端演进路线图与待办清单（ROADMAP）</sub> | feat(mesh3d): complete M4.4a-1 contract, host GLB valid… (`042ad7d`) |
| ✏️ 修改 | 核心 | [SPEC.md](SPEC.md)<br/><sub>技术规格与接口契约 (SPEC)</sub> | feat(mesh3d): complete M4.4a-1 contract, host GLB valid… (`042ad7d`) |

### 2026-11-26 周四（新增 1 · 修改 7）

| 动作 | 分类 | 文档 | 变更说明 |
| :--- | :--- | :--- | :--- |
| 🆕 新增 | 核心 | [ONBOARDING.md](ONBOARDING.md)<br/><sub>安装后的初始引导</sub> | feat(onboarding): guide first-run setup with interactiv… (`641eed2`) |
| ✏️ 修改 | 规划 | [LOCAL_GPU_VULKAN_PLAN.md](plans/LOCAL_GPU_VULKAN_PLAN.md)<br/><sub>本机 Vulkan（stable-diffusion.cpp）生图部署与资源平缓优…</sub> | feat(compute): simplify compute loop and support on-dem… (`925a586`) |
| ✏️ 修改 | 规划 | [M4_VIDEO_AND_GAME_ASSET_PLAN.md](plans/M4_VIDEO_AND_GAME_ASSET_PLAN.md)<br/><sub>M4 专项规划：AI 视频部署、游戏素材 / UI 基础设施与渐进式演进</sub> | feat(workshop): implement Ubisoft CHORD PBR and enable … (`a495440`) |
| ✏️ 修改 | 核心 | [ARCHITECTURE.md](ARCHITECTURE.md)<br/><sub>架构设计与工程约束（ARCHITECTURE）</sub> | feat(workshop): implement Ubisoft CHORD PBR and enable … (`a495440`) |
| ✏️ 修改 | 核心 | [GPU_PROVIDER_COMPARISON.md](GPU_PROVIDER_COMPARISON.md)<br/><sub>GPU 服务商选型：RunPod / Vast.ai / AutoDL（2026-…</sub> | docs(video): archive H3 video live benchmark and probe … (`278a3d9`) |
| ✏️ 修改 | 核心 | [MODEL_ASSET_SPEC.md](MODEL_ASSET_SPEC.md)<br/><sub>模型资产规范与录入指南 (MODEL_ASSET_SPEC)</sub> | docs(salad): record compact cold-start variance；fix(sal… (`c08e5e8`) |
| ✏️ 修改 | 核心 | [ROADMAP.md](ROADMAP.md)<br/><sub>AIGC Studio 独立客户端演进路线图与待办清单（ROADMAP）</sub> | feat(workshop): implement Ubisoft CHORD PBR and enable … (`a495440`) |
| ✏️ 修改 | 核心 | [SPEC.md](SPEC.md)<br/><sub>技术规格与接口契约 (SPEC)</sub> | feat(workshop): implement Ubisoft CHORD PBR and enable … (`a495440`) |

### 2026-11-25 周三（新增 2 · 修改 8）

| 动作 | 分类 | 文档 | 变更说明 |
| :--- | :--- | :--- | :--- |
| 🆕 新增 | 规划 | [MODEL_BENCHMARK_PROMPTS.md](plans/MODEL_BENCHMARK_PROMPTS.md)<br/><sub>模型九维统一测试提示词（Benchmark Prompts）</sub> | feat(gtm): 收口 0.16.0 版本、大修 README、预埋官网埋点并同步 Pages 域名 (`e58c6f8`) |
| 🆕 新增 | 核心 | [WORKSHOP_COMPUTE.md](WORKSHOP_COMPUTE.md)<br/><sub>工坊执行位置</sub> | fix(launch-film): switch VO to wav, resync cues to new … (`b925684`) |
| ✏️ 修改 | 规划 | [LOCAL_GPU_VULKAN_PLAN.md](plans/LOCAL_GPU_VULKAN_PLAN.md)<br/><sub>本机 Vulkan（stable-diffusion.cpp）生图部署与资源平缓优…</sub> | chore(launch-film): wip scene polish before distill pas… (`935891a`) |
| ✏️ 修改 | 规划 | [M4_VIDEO_AND_GAME_ASSET_PLAN.md](plans/M4_VIDEO_AND_GAME_ASSET_PLAN.md)<br/><sub>M4 专项规划：AI 视频部署、游戏素材 / UI 基础设施与渐进式演进</sub> | chore(gtm): 更新预览脚本、文档截图与宣发短片素材 (`7eed501`) |
| ✏️ 修改 | 核心 | [design-full.md](.impeccable/design-full.md)<br/><sub>UI 设计规范与系统设计令牌 (DESIGN)</sub> | fix(studio): 稳定胶囊与作品列宽度并优化作品条 (`2cbe7ae`) |
| ✏️ 修改 | 核心 | [ARCHITECTURE.md](ARCHITECTURE.md)<br/><sub>架构设计与工程约束（ARCHITECTURE）</sub> | feat(launch-film): add subtitle layer synced to VO cues… (`07f1348`) |
| ✏️ 修改 | 核心 | [MODEL_ASSET_SPEC.md](MODEL_ASSET_SPEC.md)<br/><sub>模型资产规范与录入指南 (MODEL_ASSET_SPEC)</sub> | chore(launch-film): wip scene polish before distill pass (`935891a`) |
| ✏️ 修改 | 核心 | [MODEL_CARD_SPEC.md](MODEL_CARD_SPEC.md)<br/><sub>模型选择卡重构规格说明 (MODEL_CARD_SPEC)</sub> | chore(launch-film): wip scene polish before distill pass (`935891a`) |
| ✏️ 修改 | 核心 | [ROADMAP.md](ROADMAP.md)<br/><sub>AIGC Studio 独立客户端演进路线图与待办清单（ROADMAP）</sub> | feat(launch-film): add subtitle layer synced to VO cues… (`07f1348`) |
| ✏️ 修改 | 核心 | [SPEC.md](SPEC.md)<br/><sub>技术规格与接口契约 (SPEC)</sub> | feat(launch-film): add 3:4 cover for Douyin, full-scree… (`fec6bfb`) |

### 2026-11-24 周二（新增 2 · 修改 5）

| 动作 | 分类 | 文档 | 变更说明 |
| :--- | :--- | :--- | :--- |
| 🆕 新增 | 规划 | [LOCAL_GPU_VULKAN_PLAN.md](plans/LOCAL_GPU_VULKAN_PLAN.md)<br/><sub>本机 Vulkan（stable-diffusion.cpp）生图部署与资源平缓优…</sub> | docs: 补入本机非 N 卡 Vulkan 路线与 9 维模型评测提示词 (`eeca7dc`) |
| 🆕 新增 | 核心 | [design-full.md](.impeccable/design-full.md)<br/><sub>UI 设计规范与系统设计令牌 (DESIGN)</sub> | feat(studio): 新增 7×9 模型实测同题 Hover 样片预览、真机海报与工坊样式打磨 (`0fc449f`) |
| ✏️ 修改 | 规划 | [M4_VIDEO_AND_GAME_ASSET_PLAN.md](plans/M4_VIDEO_AND_GAME_ASSET_PLAN.md)<br/><sub>M4 专项规划：AI 视频部署、游戏素材 / UI 基础设施与渐进式演进</sub> | feat(workshop): 打磨工坊左栏与参数说明、助手参考图交互及新建草稿动作坞；feat(worksh… (`5c784e9`) |
| ✏️ 修改 | 核心 | [ARCHITECTURE.md](ARCHITECTURE.md)<br/><sub>架构设计与工程约束（ARCHITECTURE）</sub> | feat(workshop): 完成 M4.2c 静默感知与极简工坊引导 (`d855ebe`) |
| ✏️ 修改 | 核心 | [DESIGN.md](DESIGN.md)<br/><sub>UI 设计规范与系统设计令牌 (DESIGN)</sub> | feat(studio): 新增 7×9 模型实测同题 Hover 样片预览、真机海报与工坊样式打磨；feat… (`0fc449f`) |
| ✏️ 修改 | 核心 | [ROADMAP.md](ROADMAP.md)<br/><sub>AIGC Studio 独立客户端演进路线图与待办清单（ROADMAP）</sub> | feat(site): 官网上线加固、真机工坊对照、全套 SEO/GEO 指南与 Cloudflare Pag… (`f8e0907`) |
| ✏️ 修改 | 核心 | [SPEC.md](SPEC.md)<br/><sub>技术规格与接口契约 (SPEC)</sub> | feat(workshop): 打磨工坊左栏与参数说明、助手参考图交互及新建草稿动作坞；feat(worksh… (`5c784e9`) |

## 四、进行中规划全览（`docs/plans/`，按最近活跃倒序）

| 规划文档 | 状态 | 任务进度 | 最近活跃 | 创建日期 | 备注 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| [OPEN_VIDEO_WORKER_DELIVERY_PLAN.md](plans/OPEN_VIDEO_WORKER_DELIVERY_PLAN.md)<br/><sub>开源视频模型统一 Worker 骨架与 Wan 2.2 I2V A14B 交付方案</sub> | 📝 未提交修改 | 3/6 (50%) | 今天（未提交） | 2026-12-07 | 未登记 README |
| [PROMPT_EDITOR_UX_AND_ATTRIBUTION_PLAN.md](plans/PROMPT_EDITOR_UX_AND_ATTRIBUTION_PLAN.md)<br/><sub>提示词编辑器 UX 升级与生成前后生效度评估规划方案</sub> | 🟢 近期活跃 | — | 2026-12-07（0天前） | 2026-12-07 | — |
| [PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md](plans/PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md)<br/><sub>提示词智能与 Danbooru 标签系统设计方案（L1 + L2 + L3 必做）</sub> | 🟢 近期活跃 | — | 2026-12-07（0天前） | 2026-12-05 | — |
| [VAST_HOST_SELECTOR_PLAN.md](plans/VAST_HOST_SELECTOR_PLAN.md)<br/><sub>Vast.ai 主机选择器：防费用膨胀公式与接入规划</sub> | 🟢 近期活跃 | 4/6 (67%) | 2026-12-07（0天前） | 2026-12-06 | 内核、只读预览、正式 Provider 与设置页 UI 均已落地（2026… |
| [custom_lora_and_video_plan.md](plans/custom_lora_and_video_plan.md)<br/><sub>自定义模型 / LoRA 卡、AI 读卡器与视频生成产品需求文档（PRD）</sub> | 🟢 近期活跃 | — | 2026-12-06（1天前） | 2026-12-05 | — |
| [M2_8_RELEASE_AND_UPDATER_SPEC.md](plans/M2_8_RELEASE_AND_UPDATER_SPEC.md)<br/><sub>发布通道与应用内更新（里程碑 M2.8）实施规格</sub> | 🟢 近期活跃 | 0/26 (0%) | 2026-12-06（1天前） | 2026-11-22 | — |
| [M4_4_CLOUD_3D_PLAN.md](plans/M4_4_CLOUD_3D_PLAN.md)<br/><sub>M4.4 专项规划：云端 GPU 3D 资产自部署闭环</sub> | 🟢 近期活跃 | — | 2026-12-06（1天前） | 2026-11-27 | — |
| [CLOUD_GPU_COLD_START_OPTIMIZATION_PLAN.md](plans/CLOUD_GPU_COLD_START_OPTIMIZATION_PLAN.md)<br/><sub>云端 GPU 冷启动优化规划（依赖安装与编译阶段）</sub> | 🟢 近期活跃 | — | 2026-12-05（2天前） | 2026-12-04 | 规划已定稿（2026-12-04，待执行） |
| [HIGH_RESOLUTION_GENERATION_PLAN.md](plans/HIGH_RESOLUTION_GENERATION_PLAN.md)<br/><sub>高分辨率生图、画幅/档位解耦与显存优化调研及实施规划</sub> | 🟢 近期活跃 | — | 2026-12-05（2天前） | 2026-12-04 | — |
| [HIGHRES_ACCEPTANCE_TOOL.md](plans/HIGHRES_ACCEPTANCE_TOOL.md)<br/><sub>高分辨率真机验收工具</sub> | 🟢 近期活跃 | — | 2026-12-05（2天前） | 2026-12-05 | — |
| [M4_VIDEO_AND_GAME_ASSET_PLAN.md](plans/M4_VIDEO_AND_GAME_ASSET_PLAN.md)<br/><sub>M4 专项规划：AI 视频部署、游戏素材 / UI 基础设施与渐进式演进</sub> | 🟢 近期活跃 | — | 2026-12-05（2天前） | 2026-11-23 | M4.0 底座算子、M4.1 硅基流动视频主链路、M4.2a/b/c 资产… |
| [SDXL_CONTROLNET_UNION_PLAN.md](plans/SDXL_CONTROLNET_UNION_PLAN.md)<br/><sub>SDXL ControlNet Union ProMax 接入调研与实施方案</sub> | 🟢 近期活跃 | — | 2026-12-05（2天前） | 2026-12-04 | — |
| [WORKER_IMAGE_SLIMMING_PLAN.md](plans/WORKER_IMAGE_SLIMMING_PLAN.md)<br/><sub>Worker 镜像瘦身待办（2026-12-03）</sub> | 🟢 近期活跃 | 6/8 (75%) | 2026-12-05（2天前） | 2026-12-03 | — |
| [LOCAL_GPU_VULKAN_PLAN.md](plans/LOCAL_GPU_VULKAN_PLAN.md)<br/><sub>本机 Vulkan（stable-diffusion.cpp）生图部署与资源平缓优…</sub> | 🔴 休眠 3天 · 剩 2 项待办 | 6/8 (75%) | 2026-12-04（3天前） | 2026-11-24 | — |
| [FLUX3_KLEIN_PLAN.md](plans/FLUX3_KLEIN_PLAN.md)<br/><sub>FLUX.3 Image Klein 模型接入规划</sub> | 🟡 休眠 4天 | — | 2026-12-03（4天前） | 2026-12-03 | — |
| [MODEL_BENCHMARK_PROMPTS.md](plans/MODEL_BENCHMARK_PROMPTS.md)<br/><sub>模型九维统一测试提示词（Benchmark Prompts）</sub> | 🟡 休眠 4天 | — | 2026-12-03（4天前） | 2026-11-25 | — |
| [PHOTO_RETOUCH_ATLAS.md](plans/PHOTO_RETOUCH_ATLAS.md)<br/><sub>AI 修图提示词图鉴接入</sub> | 🟡 休眠 6天 | — | 2026-12-01（6天前） | 2026-11-30 | — |
| [RUNPOD_STAGE1_RUNBOOK.md](plans/RUNPOD_STAGE1_RUNBOOK.md)<br/><sub>阶段 1 运行手册：RunPod A5000 24G 验收（不建 Network …</sub> | 🟡 休眠 14天 | — | 2026-11-23（14天前） | 2026-11-23 | — |
| [MODEL_EXPERIMENT_GUIDE.md](plans/MODEL_EXPERIMENT_GUIDE.md)<br/><sub>新模型候选与实跑试验指南 (MODEL_EXPERIMENT_GUIDE)</sub> | 🟡 休眠 16天 | — | 2026-11-21（16天前） | 2026-11-21 | — |

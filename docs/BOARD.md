# AIGC Studio 开发文档看板

> 自动生成于 **2026-12-18 00:24** · 数据源：`git status` + `git log` + `docs/` 实时扫描（**请勿手动编辑**，执行 `npm run docs:board` 一键刷新）。

- **进行中规划（`docs/plans/`）**：`35` 篇（近期活跃 `5` · 休眠防遗忘 `30` · 待办已清可归档 `0`）
- **工作区未提交文档**：`7` 篇
- **时间线范围**：最近 `14` 天（活跃 `13` 天，防遗忘阈值 `3` 天）

## 一、工作区未提交变动（Working Tree）

| 状态 | 文档 | 分类 | 标题 | 本地修改时间 |
| :--- | :--- | :--- | :--- | :--- |
| 📝 ✏️ 修改 | [ARCHITECTURE.md](ARCHITECTURE.md) | 核心 | 架构设计与工程约束（ARCHITECTURE） | 2026-12-18 00:23 |
| 📝 ✏️ 修改 | [README.md](README.md) | 核心 | AIGC Studio 文档索引 | 2026-12-18 00:23 |
| 📝 ✏️ 修改 | [ROADMAP.md](ROADMAP.md) | 核心 | AIGC Studio 独立客户端演进路线图与待办清单（ROADMAP） | 2026-12-18 00:23 |
| 📝 ✏️ 修改 | [SPEC.md](SPEC.md) | 核心 | 技术规格与接口契约 (SPEC) | 2026-12-18 00:24 |
| 📝 ✏️ 修改 | [HOT_AND_COLD_UPDATE_PLAN.md](plans/HOT_AND_COLD_UPDATE_PLAN.md) | 规划 | 热更新 + 冷更新混合架构设计方案 | 2026-12-18 00:24 |
| 📝 ✏️ 修改 | [M2_8_RELEASE_AND_UPDATER_SPEC.md](plans/M2_8_RELEASE_AND_UPDATER_SPEC.md) | 规划 | 发布通道与应用内更新（里程碑 M2.8）实施规格 | 2026-12-18 00:23 |
| 📝 🆕 新增 | [UNRELEASED.md](releases/UNRELEASED.md) | 发版 | UNRELEASED.md | 2026-12-18 00:24 |

## 二、防遗忘提醒（`docs/plans/` 超过 3 天未更新）

| 提醒 | 规划文档 | 任务进度 | 最后更新 | 最近一次提交 |
| :--- | :--- | :--- | :--- | :--- |
| 🔴 休眠 14天 · 剩 2 项待办 | [LOCAL_GPU_VULKAN_PLAN.md](plans/LOCAL_GPU_VULKAN_PLAN.md)<br/><sub>本机 Vulkan（stable-diffusion.cpp）生图部署与资源平缓优化方案</sub> | 6/8 (75%) | 2026-12-04（14天前） | feat: add high-resolution generation safeguards |
| 🔴 休眠 13天 · 剩 2 项待办 | [WORKER_IMAGE_SLIMMING_PLAN.md](plans/WORKER_IMAGE_SLIMMING_PLAN.md)<br/><sub>Worker 镜像瘦身待办（2026-12-03）</sub> | 6/8 (75%) | 2026-12-05（13天前） | docs: reorganize flat docs into plans/archive, … |
| 🔴 休眠 10天 · 剩 2 项待办 | [AGENT_ASSISTANT_UPGRADE_PLAN.md](plans/AGENT_ASSISTANT_UPGRADE_PLAN.md)<br/><sub>创作助手（Agent）能力升级与多步工作流编排规划</sub> | 4/6 (67%) | 2026-12-08（10天前） | docs(plans): sync 2026-12-08 progress and commi… |
| 🔴 休眠 10天 · 剩 1 项待办 | [OPEN_VIDEO_WORKER_DELIVERY_PLAN.md](plans/OPEN_VIDEO_WORKER_DELIVERY_PLAN.md)<br/><sub>开源视频模型统一 Worker 骨架与 Wan 2.2 I2V A14B 交付方案</sub> | 5/6 (83%) | 2026-12-08（10天前） | feat(video): add Rapid AIO/LTX-2.5/MiniMax H3 p… |
| 🔴 休眠 10天 · 剩 4 项待办 | [PERSONA_WORKFLOWS_AND_PIPELINE_PLAN.md](plans/PERSONA_WORKFLOWS_AND_PIPELINE_PLAN.md)<br/><sub>面向多人群的端到端工作流补齐与现代技术落地规划</sub> | 6/10 (60%) | 2026-12-08（10天前） | feat(workflows,models,runtime): ship Phase 2.1/… |
| 🔴 休眠 10天 · 剩 1 项待办 | [VAST_HOST_SELECTOR_PLAN.md](plans/VAST_HOST_SELECTOR_PLAN.md)<br/><sub>Vast.ai 主机选择器：防费用膨胀公式与接入规划</sub> | 5/6 (83%) | 2026-12-08（10天前） | feat(video): set Wan 2.2 quality tier to 24-ste… |
| 🟡 休眠 27天 | [MODEL_EXPERIMENT_GUIDE.md](plans/MODEL_EXPERIMENT_GUIDE.md)<br/><sub>新模型候选与实跑试验指南 (MODEL_EXPERIMENT_GUIDE)</sub> | — | 2026-11-21（27天前） | chore(release): AIGC Studio 独立客户端 Phase 1 落地（El… |
| 🟡 休眠 17天 | [PHOTO_RETOUCH_ATLAS.md](plans/PHOTO_RETOUCH_ATLAS.md)<br/><sub>AI 修图提示词图鉴接入</sub> | — | 2026-12-01（17天前） | feat(photo-retouch): pause atlas entrypoints an… |
| 🟡 休眠 15天 | [FLUX3_KLEIN_PLAN.md](plans/FLUX3_KLEIN_PLAN.md)<br/><sub>FLUX.3 Image Klein 模型接入规划</sub> | — | 2026-12-03（15天前） | feat(models): add FLUX.3 Image Klein cloud plan… |
| 🟡 休眠 15天 | [MODEL_BENCHMARK_PROMPTS.md](plans/MODEL_BENCHMARK_PROMPTS.md)<br/><sub>模型九维统一测试提示词（Benchmark Prompts）</sub> | — | 2026-12-03（15天前） | docs(models): sync MOSS and Krea integration an… |
| 🟡 休眠 13天 | [CLOUD_GPU_COLD_START_OPTIMIZATION_PLAN.md](plans/CLOUD_GPU_COLD_START_OPTIMIZATION_PLAN.md)<br/><sub>云端 GPU 冷启动优化规划（依赖安装与编译阶段）</sub> | — | 2026-12-05（13天前） | perf(worker): phase-2 cold-start — baked worksh… |
| 🟡 休眠 13天 | [HIGHRES_ACCEPTANCE_TOOL.md](plans/HIGHRES_ACCEPTANCE_TOOL.md)<br/><sub>高分辨率真机验收工具</sub> | — | 2026-12-05（13天前） | docs: sync high-resolution acceptance evidence … |
| 🟡 休眠 13天 | [M4_VIDEO_AND_GAME_ASSET_PLAN.md](plans/M4_VIDEO_AND_GAME_ASSET_PLAN.md)<br/><sub>M4 专项规划：AI 视频部署、游戏素材 / UI 基础设施与渐进式演进</sub> | — | 2026-12-05（13天前） | docs: reorganize flat docs into plans/archive, … |
| 🟡 休眠 12天 | [M4_4_CLOUD_3D_PLAN.md](plans/M4_4_CLOUD_3D_PLAN.md)<br/><sub>M4.4 专项规划：云端 GPU 3D 资产自部署闭环</sub> | — | 2026-12-06（12天前） | feat(3d): move image-to-3D into the creation do… |
| 🟡 休眠 10天 | [MESH3D_POSTPROCESS_DESIGN.md](plans/MESH3D_POSTPROCESS_DESIGN.md)<br/><sub>3D 网格纯 CPU 游戏级交付后处理接口说明</sub> | — | 2026-12-08（10天前） | feat(pipeline,mcp,mesh3d): complete Phase 1 bat… |
| 🟡 休眠 10天 | [PROMPT_EDITOR_UX_AND_ATTRIBUTION_PLAN.md](plans/PROMPT_EDITOR_UX_AND_ATTRIBUTION_PLAN.md)<br/><sub>提示词编辑器 UX 升级与生成前后生效度评估规划方案</sub> | — | 2026-12-08（10天前） | feat(prompt,attribution): harden L2-A/M3/M4 pip… |
| 🟡 休眠 9天 | [LOCAL_JEV_DECISION_BENCHMARK_PLAN.md](plans/LOCAL_JEV_DECISION_BENCHMARK_PLAN.md)<br/><sub>本机真·类 Jev 多模态决策模型实测规划（Phase 2）</sub> | — | 2026-12-09（9天前） | docs(vlm): record P0/P1 768px downscaling and c… |
| 🟡 休眠 9天 | [LTX25_MATRIX_AND_5090_PLAN.md](plans/LTX25_MATRIX_AND_5090_PLAN.md)<br/><sub>LTX-2.5 社区矩阵、RTX 5090 分档与 NSFW 双路线落地计划</sub> | — | 2026-12-09（9天前） | feat(ltx25): align product semantics, ship 4-bi… |
| 🟡 休眠 9天 | [PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md](plans/PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md)<br/><sub>提示词智能与 Danbooru 标签系统设计方案（L1 + L2 + L3 必做）</sub> | — | 2026-12-09（9天前） | feat(prompt-intelligence): expand 5-category vi… |
| 🟡 休眠 9天 | [VLM_DECISION_MODEL_BENCHMARK_PLAN.md](plans/VLM_DECISION_MODEL_BENCHMARK_PLAN.md)<br/><sub>端侧多模态判别 / 决策模型（类 Jev）评测与选型实验规划</sub> | — | 2026-12-09（9天前） | docs(vlm): finalize Phase 1/2 decision model be… |
| 🟡 休眠 8天 | [COLAB_LOCAL_BRIDGE_PLAN.md](plans/COLAB_LOCAL_BRIDGE_PLAN.md)<br/><sub>Colab 本机桥（去 cloudflared）· Phase 0 结论与实现计划</sub> | — | 2026-12-10（8天前） | feat(colab): 用本机回环桥取代 cloudflared 数据面 |
| 🟡 休眠 8天 | [LOCAL_3D_TRELLIS_CPP_PLAN.md](plans/LOCAL_3D_TRELLIS_CPP_PLAN.md)<br/><sub>本机 GGML 3D 轨：trellis.cpp + trellis2-gguf 接入…</sub> | — | 2026-12-10（8天前） | feat(mesh3d): upgrade 3D creation workflow, UV-… |
| 🟡 休眠 8天 | [SHOT_STRIP_WORKBENCH_REDESIGN_PLAN.md](plans/SHOT_STRIP_WORKBENCH_REDESIGN_PLAN.md)<br/><sub>镜头接力工作台（Shot Strip Workbench）交互重构方案</sub> | — | 2026-12-10（8天前） | feat(video): redesign shot strip as collapsible… |
| 🟡 休眠 8天 | [WORKER_PRIVACY_AND_E2EE_PLAN.md](plans/WORKER_PRIVACY_AND_E2EE_PLAN.md)<br/><sub>Worker 隐私加固与端到端加密（E2EE v1）实施计划</sub> | — | 2026-12-10（8天前） | feat(privacy): zero-disk worker artifacts and E… |
| 🟡 休眠 7天 | [HYBRID_PROMPT_ATTRIBUTION_V2_PLAN.md](plans/HYBRID_PROMPT_ATTRIBUTION_V2_PLAN.md)<br/><sub>混合提示词归因与生效度评估 V2 规划方案（端侧无审查 VLM × 白盒因果差分 Δε）</sub> | — | 2026-12-11（7天前） | fix(attribution): calibrate causal scores, fix … |
| 🟡 休眠 7天 | [WAN22_RAPID_Q6_AND_NSFW_V2A_PLAN.md](plans/WAN22_RAPID_Q6_AND_NSFW_V2A_PLAN.md)<br/><sub>Wan 2.2 Rapid AIO 高精度量化（Q6_K）与 NSFW 离线配音（MM…</sub> | — | 2026-12-11（7天前） | feat(video): add Wan2.2 Rapid Q6 tier and MMAud… |
| 🟡 休眠 5天 | [custom_lora_and_video_plan.md](plans/custom_lora_and_video_plan.md)<br/><sub>自定义模型 / LoRA 卡、AI 读卡器与视频生成产品需求文档（PRD）</sub> | — | 2026-12-13（5天前） | Refactor img2img into the creation form |
| 🟡 休眠 5天 | [RUNPOD_STAGE1_RUNBOOK.md](plans/RUNPOD_STAGE1_RUNBOOK.md)<br/><sub>阶段 1 运行手册：RunPod A5000 24G 验收（不建 Network Vo…</sub> | — | 2026-12-13（5天前） | Refactor img2img into the creation form |
| 🟡 休眠 5天 | [SDXL_CONTROLNET_UNION_PLAN.md](plans/SDXL_CONTROLNET_UNION_PLAN.md)<br/><sub>SDXL ControlNet Union ProMax 接入调研与实施方案</sub> | — | 2026-12-13（5天前） | Refactor img2img into the creation form |
| 🟡 休眠 3天 | [TYPOGRAPHY_AND_CUSTOM_THEME_PLAN.md](plans/TYPOGRAPHY_AND_CUSTOM_THEME_PLAN.md)<br/><sub>字体升级与自定义主题架构方案</sub> | — | 2026-12-15（3天前） | feat(ui): bundle Inter and JetBrains Mono varia… |

## 三、按天变更时间线（最近 14 天，不含归档）

### 2026-12-18 周五（新增 1 · 修改 6）

| 动作 | 分类 | 文档 | 变更说明 |
| :--- | :--- | :--- | :--- |
| 📝 🆕 新增 | 发版 | [UNRELEASED.md](releases/UNRELEASED.md)<br/><sub>UNRELEASED.md</sub> | 未提交（??） |
| 📝 ✏️ 修改 | 规划 | [HOT_AND_COLD_UPDATE_PLAN.md](plans/HOT_AND_COLD_UPDATE_PLAN.md)<br/><sub>热更新 + 冷更新混合架构设计方案</sub> | 未提交（M） |
| 📝 ✏️ 修改 | 规划 | [M2_8_RELEASE_AND_UPDATER_SPEC.md](plans/M2_8_RELEASE_AND_UPDATER_SPEC.md)<br/><sub>发布通道与应用内更新（里程碑 M2.8）实施规格</sub> | 未提交（M） |
| 📝 ✏️ 修改 | 核心 | [ARCHITECTURE.md](ARCHITECTURE.md)<br/><sub>架构设计与工程约束（ARCHITECTURE）</sub> | 未提交（M） |
| 📝 ✏️ 修改 | 核心 | [README.md](README.md)<br/><sub>AIGC Studio 文档索引</sub> | 未提交（M） |
| 📝 ✏️ 修改 | 核心 | [ROADMAP.md](ROADMAP.md)<br/><sub>AIGC Studio 独立客户端演进路线图与待办清单（ROADMAP）</sub> | 未提交（M） |
| 📝 ✏️ 修改 | 核心 | [SPEC.md](SPEC.md)<br/><sub>技术规格与接口契约 (SPEC)</sub> | 未提交（M） |

### 2026-12-17 周四（新增 4 · 修改 7）

| 动作 | 分类 | 文档 | 变更说明 |
| :--- | :--- | :--- | :--- |
| 🆕 新增 | 规划 | [WORKSHOP_PARALLAX_LDI_AND_3DGS_PLAN.md](plans/WORKSHOP_PARALLAX_LDI_AND_3DGS_PLAN.md)<br/><sub>工坊空间视差架构渐进升级（LDI）与实验性 3DGS 规划</sub> | refactor(stage): switch WebGPU 3DGS renderer to PlayCan… (`2dd52cd`) |
| 🆕 新增 | 发版 | [UNRELEASED.md](releases/UNRELEASED.md)<br/><sub>UNRELEASED.md</sub> | chore(release): release v0.25.0；feat(inspire,custom-mod… (`5577633`) |
| 🆕 新增 | 发版 | [v0.25.0.md](releases/v0.25.0.md)<br/><sub>v0.25.0.md</sub> | chore(release): release v0.25.0 (`5577633`) |
| 🆕 新增 | 发版 | [v0.25.1.md](releases/v0.25.1.md)<br/><sub>v0.25.1.md</sub> | fix(workshop): stabilize depth parallax hot update (`444d4a9`) |
| ✏️ 修改 | 规划 | [CIVITAI_ONE_CLICK_SETUP_PLAN.md](plans/CIVITAI_ONE_CLICK_SETUP_PLAN.md)<br/><sub>Civitai 社区一键配置 LoRA 与模型实施方案</sub> | feat(inspire,custom-models): align LoRA/model architect… (`2509a74`) |
| ✏️ 修改 | 规划 | [HIGH_RESOLUTION_GENERATION_PLAN.md](plans/HIGH_RESOLUTION_GENERATION_PLAN.md)<br/><sub>高分辨率生图、画幅/档位解耦与显存优化调研及实施规划</sub> | fix(size): align SDXL hires-fix 2K tiers, clarify tier … (`26b85fa`) |
| ✏️ 修改 | 规划 | [HOT_AND_COLD_UPDATE_PLAN.md](plans/HOT_AND_COLD_UPDATE_PLAN.md)<br/><sub>热更新 + 冷更新混合架构设计方案</sub> | feat(workshop,stage): add depth-fx LDI parallax and Web… (`9f032fe`) |
| ✏️ 修改 | 规划 | [M2_8_RELEASE_AND_UPDATER_SPEC.md](plans/M2_8_RELEASE_AND_UPDATER_SPEC.md)<br/><sub>发布通道与应用内更新（里程碑 M2.8）实施规格</sub> | docs: sync dual-track release workflow, Pages project n… (`7538789`) |
| ✏️ 修改 | 核心 | [README.md](README.md)<br/><sub>AIGC Studio 文档索引</sub> | docs: sync dual-track release workflow, Pages project n… (`7538789`) |
| ✏️ 修改 | 核心 | [SPEC.md](SPEC.md)<br/><sub>技术规格与接口契约 (SPEC)</sub> | feat(inspire): add AND/OR filter toggle and period-firs… (`5dfe85e`) |
| ✏️ 修改 | 发版 | [TEMPLATE.md](releases/TEMPLATE.md)<br/><sub>TEMPLATE.md</sub> | docs: sync dual-track release workflow, Pages project n… (`7538789`) |

### 2026-12-16 周三（新增 2 · 修改 1）

| 动作 | 分类 | 文档 | 变更说明 |
| :--- | :--- | :--- | :--- |
| 🆕 新增 | 规划 | [CIVITAI_ONE_CLICK_SETUP_PLAN.md](plans/CIVITAI_ONE_CLICK_SETUP_PLAN.md)<br/><sub>Civitai 社区一键配置 LoRA 与模型实施方案</sub> | feat(inspire): add inspiration bookmarks, Civitai LoRA … (`54fda45`) |
| 🆕 新增 | 核心 | [AIGALAXY_PROVIDER_PLAN.md](AIGALAXY_PROVIDER_PLAN.md)<br/><sub>智星云（AI Galaxy）接入方案</sub> | feat(inspire): add inspiration bookmarks, Civitai LoRA … (`54fda45`) |
| ✏️ 修改 | 核心 | [SPEC.md](SPEC.md)<br/><sub>技术规格与接口契约 (SPEC)</sub> | feat(inspire): add inspiration bookmarks, Civitai LoRA … (`54fda45`) |

### 2026-12-15 周二（新增 4 · 修改 2）

| 动作 | 分类 | 文档 | 变更说明 |
| :--- | :--- | :--- | :--- |
| 🆕 新增 | 规划 | [HOT_AND_COLD_UPDATE_PLAN.md](plans/HOT_AND_COLD_UPDATE_PLAN.md)<br/><sub>热更新 + 冷更新混合架构设计方案</sub> | feat(updater): implement hot-and-cold dual-track update… (`088efca`) |
| 🆕 新增 | 规划 | [TYPOGRAPHY_AND_CUSTOM_THEME_PLAN.md](plans/TYPOGRAPHY_AND_CUSTOM_THEME_PLAN.md)<br/><sub>字体升级与自定义主题架构方案</sub> | feat(ui): bundle Inter and JetBrains Mono variable fonts (`4427a7b`) |
| 🆕 新增 | 核心 | [USER_FEEDBACK_PLAN.md](USER_FEEDBACK_PLAN.md)<br/><sub>应用内用户反馈功能方案（User Feedback）</sub> | feat(feedback): implement in-app feedback modal, host p… (`0a33c18`) |
| 🆕 新增 | 发版 | [v0.24.1.md](releases/v0.24.1.md)<br/><sub>v0.24.1.md</sub> | chore(release): release v0.24.1 (`9731412`) |
| ✏️ 修改 | 核心 | [SPEC.md](SPEC.md)<br/><sub>技术规格与接口契约 (SPEC)</sub> | feat(feedback): implement in-app feedback modal, host p… (`0a33c18`) |
| ✏️ 修改 | 发版 | [v0.24.0.md](releases/v0.24.0.md)<br/><sub>v0.24.0.md</sub> | docs(release): finalize v0.24.0 release notes and chang… (`a53249c`) |

### 2026-12-13 周日（修改 9）

| 动作 | 分类 | 文档 | 变更说明 |
| :--- | :--- | :--- | :--- |
| ✏️ 修改 | 规划 | [custom_lora_and_video_plan.md](plans/custom_lora_and_video_plan.md)<br/><sub>自定义模型 / LoRA 卡、AI 读卡器与视频生成产品需求文档（PRD）</sub> | Refactor img2img into the creation form (`6f01a4b`) |
| ✏️ 修改 | 规划 | [RUNPOD_STAGE1_RUNBOOK.md](plans/RUNPOD_STAGE1_RUNBOOK.md)<br/><sub>阶段 1 运行手册：RunPod A5000 24G 验收（不建 Network …</sub> | Refactor img2img into the creation form (`6f01a4b`) |
| ✏️ 修改 | 规划 | [SDXL_CONTROLNET_UNION_PLAN.md](plans/SDXL_CONTROLNET_UNION_PLAN.md)<br/><sub>SDXL ControlNet Union ProMax 接入调研与实施方案</sub> | Refactor img2img into the creation form (`6f01a4b`) |
| ✏️ 修改 | 核心 | [DESIGN.md](DESIGN.md)<br/><sub>UI 设计规范与系统设计令牌 (DESIGN)</sub> | Refactor img2img into the creation form (`6f01a4b`) |
| ✏️ 修改 | 核心 | [ONBOARDING.md](ONBOARDING.md)<br/><sub>安装后的初始引导</sub> | chore: shift positioning to local-first personal AIGC w… (`6511525`) |
| ✏️ 修改 | 核心 | [PRODUCT.md](PRODUCT.md)<br/><sub>Product</sub> | Refactor img2img into the creation form；chore: shift po… (`6f01a4b`) |
| ✏️ 修改 | 核心 | [ROADMAP.md](ROADMAP.md)<br/><sub>AIGC Studio 独立客户端演进路线图与待办清单（ROADMAP）</sub> | Refactor img2img into the creation form (`6f01a4b`) |
| ✏️ 修改 | 核心 | [SPEC.md](SPEC.md)<br/><sub>技术规格与接口契约 (SPEC)</sub> | Refactor img2img into the creation form (`6f01a4b`) |
| ✏️ 修改 | 核心 | [TROUBLESHOOTING.md](TROUBLESHOOTING.md)<br/><sub>故障排查与已知环境问题 (TROUBLESHOOTING)</sub> | Refactor img2img into the creation form (`6f01a4b`) |

### 2026-12-12 周六（新增 1 · 修改 2）

| 动作 | 分类 | 文档 | 变更说明 |
| :--- | :--- | :--- | :--- |
| 🆕 新增 | 核心 | [TELEMETRY_RELIABILITY_2026-12-12.md](TELEMETRY_RELIABILITY_2026-12-12.md)<br/><sub>线上遥测故障修复（2026-12-12）</sub> | fix: improve provider startup telemetry and timing (`51451ef`) |
| ✏️ 修改 | 核心 | [SPEC.md](SPEC.md)<br/><sub>技术规格与接口契约 (SPEC)</sub> | fix: improve provider startup telemetry and timing (`51451ef`) |
| ✏️ 修改 | 核心 | [TROUBLESHOOTING.md](TROUBLESHOOTING.md)<br/><sub>故障排查与已知环境问题 (TROUBLESHOOTING)</sub> | fix: improve provider startup telemetry and timing (`51451ef`) |

### 2026-12-11 周五（新增 1 · 修改 4）

| 动作 | 分类 | 文档 | 变更说明 |
| :--- | :--- | :--- | :--- |
| 🆕 新增 | 规划 | [WAN22_RAPID_Q6_AND_NSFW_V2A_PLAN.md](plans/WAN22_RAPID_Q6_AND_NSFW_V2A_PLAN.md)<br/><sub>Wan 2.2 Rapid AIO 高精度量化（Q6_K）与 NSFW 离线配音（…</sub> | feat(video): add Wan2.2 Rapid Q6 tier and MMAudio V2A N… (`343d1a0`) |
| ✏️ 修改 | 规划 | [HYBRID_PROMPT_ATTRIBUTION_V2_PLAN.md](plans/HYBRID_PROMPT_ATTRIBUTION_V2_PLAN.md)<br/><sub>混合提示词归因与生效度评估 V2 规划方案（端侧无审查 VLM × 白盒因果差分 …</sub> | fix(attribution): calibrate causal scores, fix worker h… (`7c41d8e`) |
| ✏️ 修改 | 核心 | [ROADMAP.md](ROADMAP.md)<br/><sub>AIGC Studio 独立客户端演进路线图与待办清单（ROADMAP）</sub> | feat(video): add Wan2.2 Rapid Q6 tier and MMAudio V2A N… (`343d1a0`) |
| ✏️ 修改 | 核心 | [SPEC.md](SPEC.md)<br/><sub>技术规格与接口契约 (SPEC)</sub> | fix(attribution): calibrate causal scores, fix worker h… (`7c41d8e`) |
| ✏️ 修改 | 发版 | [v0.24.0.md](releases/v0.24.0.md)<br/><sub>v0.24.0.md</sub> | fix(attribution): calibrate causal scores, fix worker h… (`7c41d8e`) |

### 2026-12-10 周四（新增 4 · 修改 3）

| 动作 | 分类 | 文档 | 变更说明 |
| :--- | :--- | :--- | :--- |
| 🆕 新增 | 规划 | [COLAB_LOCAL_BRIDGE_PLAN.md](plans/COLAB_LOCAL_BRIDGE_PLAN.md)<br/><sub>Colab 本机桥（去 cloudflared）· Phase 0 结论与实现计划</sub> | feat(colab): 用本机回环桥取代 cloudflared 数据面 (`3d8ccb5`) |
| 🆕 新增 | 规划 | [LOCAL_3D_TRELLIS_CPP_PLAN.md](plans/LOCAL_3D_TRELLIS_CPP_PLAN.md)<br/><sub>本机 GGML 3D 轨：trellis.cpp + trellis2-gguf …</sub> | feat(mesh3d): upgrade 3D creation workflow, UV-aware de… (`c7bd972`) |
| 🆕 新增 | 规划 | [SHOT_STRIP_WORKBENCH_REDESIGN_PLAN.md](plans/SHOT_STRIP_WORKBENCH_REDESIGN_PLAN.md)<br/><sub>镜头接力工作台（Shot Strip Workbench）交互重构方案</sub> | feat(video): redesign shot strip as collapsible workben… (`c0e6432`) |
| 🆕 新增 | 规划 | [WORKER_PRIVACY_AND_E2EE_PLAN.md](plans/WORKER_PRIVACY_AND_E2EE_PLAN.md)<br/><sub>Worker 隐私加固与端到端加密（E2EE v1）实施计划</sub> | feat(privacy): zero-disk worker artifacts and E2EE v1 t… (`1db9b30`) |
| ✏️ 修改 | 核心 | [PRODUCT.md](PRODUCT.md)<br/><sub>Product</sub> | feat(studio): make creation types first-class and finis… (`13ae404`) |
| ✏️ 修改 | 核心 | [SPEC.md](SPEC.md)<br/><sub>技术规格与接口契约 (SPEC)</sub> | feat(video): redesign shot strip as collapsible workben… (`c0e6432`) |
| ✏️ 修改 | 发版 | [v0.24.0.md](releases/v0.24.0.md)<br/><sub>v0.24.0.md</sub> | feat(video): redesign shot strip as collapsible workben… (`c0e6432`) |

### 2026-12-09 周三（新增 4 · 修改 4）

| 动作 | 分类 | 文档 | 变更说明 |
| :--- | :--- | :--- | :--- |
| 🆕 新增 | 规划 | [HYBRID_PROMPT_ATTRIBUTION_V2_PLAN.md](plans/HYBRID_PROMPT_ATTRIBUTION_V2_PLAN.md)<br/><sub>混合提示词归因与生效度评估 V2 规划方案（端侧无审查 VLM × 白盒因果差分 …</sub> | feat(attribution): wire whitebox causal delta scorer in… (`80dfaeb`) |
| 🆕 新增 | 规划 | [LOCAL_JEV_DECISION_BENCHMARK_PLAN.md](plans/LOCAL_JEV_DECISION_BENCHMARK_PLAN.md)<br/><sub>本机真·类 Jev 多模态决策模型实测规划（Phase 2）</sub> | docs(vlm): record P0/P1 768px downscaling and compact G… (`b23bc43`) |
| 🆕 新增 | 规划 | [VLM_DECISION_MODEL_BENCHMARK_PLAN.md](plans/VLM_DECISION_MODEL_BENCHMARK_PLAN.md)<br/><sub>端侧多模态判别 / 决策模型（类 Jev）评测与选型实验规划</sub> | docs(vlm): finalize Phase 1/2 decision model benchmark … (`bfc5e97`) |
| 🆕 新增 | 发版 | [v0.24.0.md](releases/v0.24.0.md)<br/><sub>v0.24.0.md</sub> | feat(video): make shot-strip extend self-explaining and… (`3f37693`) |
| ✏️ 修改 | 规划 | [LTX25_MATRIX_AND_5090_PLAN.md](plans/LTX25_MATRIX_AND_5090_PLAN.md)<br/><sub>LTX-2.5 社区矩阵、RTX 5090 分档与 NSFW 双路线落地计划</sub> | feat(ltx25): align product semantics, ship 4-bit Gemma4… (`332f259`) |
| ✏️ 修改 | 规划 | [PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md](plans/PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md)<br/><sub>提示词智能与 Danbooru 标签系统设计方案（L1 + L2 + L3 必做）</sub> | feat(prompt-intelligence): expand 5-category video lexi… (`8675390`) |
| ✏️ 修改 | 核心 | [SPEC.md](SPEC.md)<br/><sub>技术规格与接口契约 (SPEC)</sub> | feat(video): make shot-strip extend self-explaining and… (`3f37693`) |
| ✏️ 修改 | 核心 | [TROUBLESHOOTING.md](TROUBLESHOOTING.md)<br/><sub>故障排查与已知环境问题 (TROUBLESHOOTING)</sub> | feat(diagnostics): add one-click redacted diagnostics b… (`fa390bc`) |

### 2026-12-08 周二（新增 4 · 修改 9）

| 动作 | 分类 | 文档 | 变更说明 |
| :--- | :--- | :--- | :--- |
| 🆕 新增 | 规划 | [AGENT_ASSISTANT_UPGRADE_PLAN.md](plans/AGENT_ASSISTANT_UPGRADE_PLAN.md)<br/><sub>创作助手（Agent）能力升级与多步工作流编排规划</sub> | docs(plans): sync 2026-12-08 progress and commit index … (`ec7f36d`) |
| 🆕 新增 | 规划 | [LTX25_MATRIX_AND_5090_PLAN.md](plans/LTX25_MATRIX_AND_5090_PLAN.md)<br/><sub>LTX-2.5 社区矩阵、RTX 5090 分档与 NSFW 双路线落地计划</sub> | docs(ltx25): document product semantics gaps, release c… (`d8784ca`) |
| 🆕 新增 | 规划 | [MESH3D_POSTPROCESS_DESIGN.md](plans/MESH3D_POSTPROCESS_DESIGN.md)<br/><sub>3D 网格纯 CPU 游戏级交付后处理接口说明</sub> | feat(pipeline,mcp,mesh3d): complete Phase 1 batch pipel… (`f57577f`) |
| 🆕 新增 | 规划 | [PERSONA_WORKFLOWS_AND_PIPELINE_PLAN.md](plans/PERSONA_WORKFLOWS_AND_PIPELINE_PLAN.md)<br/><sub>面向多人群的端到端工作流补齐与现代技术落地规划</sub> | feat(workflows,models,runtime): ship Phase 2.1/2.4 pers… (`e77bc16`) |
| ✏️ 修改 | 规划 | [OPEN_VIDEO_WORKER_DELIVERY_PLAN.md](plans/OPEN_VIDEO_WORKER_DELIVERY_PLAN.md)<br/><sub>开源视频模型统一 Worker 骨架与 Wan 2.2 I2V A14B 交付方案</sub> | feat(video): add Rapid AIO/LTX-2.5/MiniMax H3 presets a… (`3c120bd`) |
| ✏️ 修改 | 规划 | [PROMPT_EDITOR_UX_AND_ATTRIBUTION_PLAN.md](plans/PROMPT_EDITOR_UX_AND_ATTRIBUTION_PLAN.md)<br/><sub>提示词编辑器 UX 升级与生成前后生效度评估规划方案</sub> | feat(prompt,attribution): harden L2-A/M3/M4 pipeline, h… (`5fda799`) |
| ✏️ 修改 | 规划 | [PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md](plans/PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md)<br/><sub>提示词智能与 Danbooru 标签系统设计方案（L1 + L2 + L3 必做）</sub> | feat(prompt-intelligence): support multi-word L1 recall… (`ccda4c3`) |
| ✏️ 修改 | 规划 | [VAST_HOST_SELECTOR_PLAN.md](plans/VAST_HOST_SELECTOR_PLAN.md)<br/><sub>Vast.ai 主机选择器：防费用膨胀公式与接入规划</sub> | feat(video): set Wan 2.2 quality tier to 24-step native… (`750404e`) |
| ✏️ 修改 | 核心 | [ARCHITECTURE.md](ARCHITECTURE.md)<br/><sub>架构设计与工程约束（ARCHITECTURE）</sub> | fix(jobs,sse): harden queue scheduling, blob persistenc… (`316158c`) |
| ✏️ 修改 | 核心 | [DESIGN.md](DESIGN.md)<br/><sub>UI 设计规范与系统设计令牌 (DESIGN)</sub> | docs: sync CHANGELOG and DESIGN with studio UX polish a… (`51d056d`) |
| ✏️ 修改 | 核心 | [PROVIDER_INTERACTION_RULES.md](PROVIDER_INTERACTION_RULES.md)<br/><sub>算力选择与任务执行边界</sub> | fix(vast,models): fix GPU guidance/16GB fallback and un… (`5107d57`) |
| ✏️ 修改 | 核心 | [ROADMAP.md](ROADMAP.md)<br/><sub>AIGC Studio 独立客户端演进路线图与待办清单（ROADMAP）</sub> | feat(moss-image,local-gpu): add 4-step distilled fast t… (`82a970a`) |
| ✏️ 修改 | 核心 | [SPEC.md](SPEC.md)<br/><sub>技术规格与接口契约 (SPEC)</sub> | feat(moss-image,local-gpu): add 4-step distilled fast t… (`82a970a`) |

### 2026-12-07 周一（新增 3 · 修改 5）

| 动作 | 分类 | 文档 | 变更说明 |
| :--- | :--- | :--- | :--- |
| 🆕 新增 | 规划 | [OPEN_VIDEO_WORKER_DELIVERY_PLAN.md](plans/OPEN_VIDEO_WORKER_DELIVERY_PLAN.md)<br/><sub>开源视频模型统一 Worker 骨架与 Wan 2.2 I2V A14B 交付方案</sub> | fix(video): restore Wan 2.2 I2V official quality baseli… (`d2abb6b`) |
| 🆕 新增 | 规划 | [PROMPT_EDITOR_UX_AND_ATTRIBUTION_PLAN.md](plans/PROMPT_EDITOR_UX_AND_ATTRIBUTION_PLAN.md)<br/><sub>提示词编辑器 UX 升级与生成前后生效度评估规划方案</sub> | feat(tags): complete L3 extra-tag GPU probe merge, mode… (`c94ad16`) |
| 🆕 新增 | 发版 | [v0.23.0.md](releases/v0.23.0.md)<br/><sub>v0.23.0.md</sub> | chore(release): prepare v0.23.0 version parity and rele… (`bfebbf5`) |
| ✏️ 修改 | 规划 | [PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md](plans/PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md)<br/><sub>提示词智能与 Danbooru 标签系统设计方案（L1 + L2 + L3 必做）</sub> | feat(tags): complete L3 extra-tag GPU probe merge, mode… (`c94ad16`) |
| ✏️ 修改 | 规划 | [VAST_HOST_SELECTOR_PLAN.md](plans/VAST_HOST_SELECTOR_PLAN.md)<br/><sub>Vast.ai 主机选择器：防费用膨胀公式与接入规划</sub> | feat(vast): expand cu124 GPU pool across 16G-48G tiers … (`acc52e0`) |
| ✏️ 修改 | 核心 | [README.md](README.md)<br/><sub>AIGC Studio 文档索引</sub> | feat(tags): complete L3 extra-tag GPU probe merge, mode… (`c94ad16`) |
| ✏️ 修改 | 核心 | [ROADMAP.md](ROADMAP.md)<br/><sub>AIGC Studio 独立客户端演进路线图与待办清单（ROADMAP）</sub> | feat(tags): complete L3 extra-tag GPU probe merge, mode… (`c94ad16`) |
| ✏️ 修改 | 核心 | [SPEC.md](SPEC.md)<br/><sub>技术规格与接口契约 (SPEC)</sub> | feat(video): add video inspiration wall with hover prev… (`c7d8751`) |
| 🗑️ 删除 | 发版 | [UNRELEASED.md](releases/UNRELEASED.md)<br/><sub>UNRELEASED.md</sub> | chore(release): prepare v0.23.0 version parity and rele… (`bfebbf5`) |

### 2026-12-06 周日（新增 5 · 修改 10）

| 动作 | 分类 | 文档 | 变更说明 |
| :--- | :--- | :--- | :--- |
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

## 四、进行中规划全览（`docs/plans/`，按最近活跃倒序）

| 规划文档 | 状态 | 任务进度 | 最近活跃 | 创建日期 | 备注 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| [HOT_AND_COLD_UPDATE_PLAN.md](plans/HOT_AND_COLD_UPDATE_PLAN.md)<br/><sub>热更新 + 冷更新混合架构设计方案</sub> | 📝 未提交修改 | — | 今天（未提交） | 2026-12-15 | — |
| [M2_8_RELEASE_AND_UPDATER_SPEC.md](plans/M2_8_RELEASE_AND_UPDATER_SPEC.md)<br/><sub>发布通道与应用内更新（里程碑 M2.8）实施规格</sub> | 📝 未提交修改 | 0/26 (0%) | 今天（未提交） | 2026-11-22 | — |
| [CIVITAI_ONE_CLICK_SETUP_PLAN.md](plans/CIVITAI_ONE_CLICK_SETUP_PLAN.md)<br/><sub>Civitai 社区一键配置 LoRA 与模型实施方案</sub> | 🟢 近期活跃 | — | 2026-12-17（1天前） | 2026-12-16 | 未登记 README |
| [HIGH_RESOLUTION_GENERATION_PLAN.md](plans/HIGH_RESOLUTION_GENERATION_PLAN.md)<br/><sub>高分辨率生图、画幅/档位解耦与显存优化调研及实施规划</sub> | 🟢 近期活跃 | — | 2026-12-17（1天前） | 2026-12-04 | — |
| [WORKSHOP_PARALLAX_LDI_AND_3DGS_PLAN.md](plans/WORKSHOP_PARALLAX_LDI_AND_3DGS_PLAN.md)<br/><sub>工坊空间视差架构渐进升级（LDI）与实验性 3DGS 规划</sub> | 🟢 近期活跃 | — | 2026-12-17（1天前） | 2026-12-17 | Milestone 1–4 已完成本地实现与离线门禁校验（2026-12-… |
| [TYPOGRAPHY_AND_CUSTOM_THEME_PLAN.md](plans/TYPOGRAPHY_AND_CUSTOM_THEME_PLAN.md)<br/><sub>字体升级与自定义主题架构方案</sub> | 🟡 休眠 3天 | — | 2026-12-15（3天前） | 2026-12-15 | 未登记 README |
| [custom_lora_and_video_plan.md](plans/custom_lora_and_video_plan.md)<br/><sub>自定义模型 / LoRA 卡、AI 读卡器与视频生成产品需求文档（PRD）</sub> | 🟡 休眠 5天 | — | 2026-12-13（5天前） | 2026-12-05 | — |
| [RUNPOD_STAGE1_RUNBOOK.md](plans/RUNPOD_STAGE1_RUNBOOK.md)<br/><sub>阶段 1 运行手册：RunPod A5000 24G 验收（不建 Network …</sub> | 🟡 休眠 5天 | — | 2026-12-13（5天前） | 2026-11-23 | — |
| [SDXL_CONTROLNET_UNION_PLAN.md](plans/SDXL_CONTROLNET_UNION_PLAN.md)<br/><sub>SDXL ControlNet Union ProMax 接入调研与实施方案</sub> | 🟡 休眠 5天 | — | 2026-12-13（5天前） | 2026-12-04 | — |
| [HYBRID_PROMPT_ATTRIBUTION_V2_PLAN.md](plans/HYBRID_PROMPT_ATTRIBUTION_V2_PLAN.md)<br/><sub>混合提示词归因与生效度评估 V2 规划方案（端侧无审查 VLM × 白盒因果差分 …</sub> | 🟡 休眠 7天 | — | 2026-12-11（7天前） | 2026-12-09 | 未登记 README |
| [WAN22_RAPID_Q6_AND_NSFW_V2A_PLAN.md](plans/WAN22_RAPID_Q6_AND_NSFW_V2A_PLAN.md)<br/><sub>Wan 2.2 Rapid AIO 高精度量化（Q6_K）与 NSFW 离线配音（…</sub> | 🟡 休眠 7天 | — | 2026-12-11（7天前） | 2026-12-11 | 未登记 README |
| [COLAB_LOCAL_BRIDGE_PLAN.md](plans/COLAB_LOCAL_BRIDGE_PLAN.md)<br/><sub>Colab 本机桥（去 cloudflared）· Phase 0 结论与实现计划</sub> | 🟡 休眠 8天 | — | 2026-12-10（8天前） | 2026-12-10 | 未登记 README |
| [LOCAL_3D_TRELLIS_CPP_PLAN.md](plans/LOCAL_3D_TRELLIS_CPP_PLAN.md)<br/><sub>本机 GGML 3D 轨：trellis.cpp + trellis2-gguf …</sub> | 🟡 休眠 8天 | — | 2026-12-10（8天前） | 2026-12-10 | 未登记 README · 暂缓（Phase 3 设计归档；Phase 1–2 已于 2026-12-… |
| [SHOT_STRIP_WORKBENCH_REDESIGN_PLAN.md](plans/SHOT_STRIP_WORKBENCH_REDESIGN_PLAN.md)<br/><sub>镜头接力工作台（Shot Strip Workbench）交互重构方案</sub> | 🟡 休眠 8天 | — | 2026-12-10（8天前） | 2026-12-10 | 未登记 README · 已实施（2026-12-10，规范见 docs/SPEC.md §5.34） |
| [WORKER_PRIVACY_AND_E2EE_PLAN.md](plans/WORKER_PRIVACY_AND_E2EE_PLAN.md)<br/><sub>Worker 隐私加固与端到端加密（E2EE v1）实施计划</sub> | 🟡 休眠 8天 | — | 2026-12-10（8天前） | 2026-12-10 | 未登记 README |
| [LOCAL_JEV_DECISION_BENCHMARK_PLAN.md](plans/LOCAL_JEV_DECISION_BENCHMARK_PLAN.md)<br/><sub>本机真·类 Jev 多模态决策模型实测规划（Phase 2）</sub> | 🟡 休眠 9天 | — | 2026-12-09（9天前） | 2026-12-09 | 未登记 README |
| [LTX25_MATRIX_AND_5090_PLAN.md](plans/LTX25_MATRIX_AND_5090_PLAN.md)<br/><sub>LTX-2.5 社区矩阵、RTX 5090 分档与 NSFW 双路线落地计划</sub> | 🟡 休眠 9天 | — | 2026-12-09（9天前） | 2026-12-08 | 未登记 README · WP1 / WP2 / WP4（RTX 5090 UD-Q4_K_XL、Q… |
| [PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md](plans/PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md)<br/><sub>提示词智能与 Danbooru 标签系统设计方案（L1 + L2 + L3 必做）</sub> | 🟡 休眠 9天 | — | 2026-12-09（9天前） | 2026-12-05 | — |
| [VLM_DECISION_MODEL_BENCHMARK_PLAN.md](plans/VLM_DECISION_MODEL_BENCHMARK_PLAN.md)<br/><sub>端侧多模态判别 / 决策模型（类 Jev）评测与选型实验规划</sub> | 🟡 休眠 9天 | — | 2026-12-09（9天前） | 2026-12-09 | 未登记 README |
| [AGENT_ASSISTANT_UPGRADE_PLAN.md](plans/AGENT_ASSISTANT_UPGRADE_PLAN.md)<br/><sub>创作助手（Agent）能力升级与多步工作流编排规划</sub> | 🔴 休眠 10天 · 剩 2 项待办 | 4/6 (67%) | 2026-12-08（10天前） | 2026-12-08 | 未登记 README · 核心升级已落地并验收（2026-12-08）· 对应基线 v0.23.0 |
| [MESH3D_POSTPROCESS_DESIGN.md](plans/MESH3D_POSTPROCESS_DESIGN.md)<br/><sub>3D 网格纯 CPU 游戏级交付后处理接口说明</sub> | 🟡 休眠 10天 | — | 2026-12-08（10天前） | 2026-12-08 | 未登记 README |
| [OPEN_VIDEO_WORKER_DELIVERY_PLAN.md](plans/OPEN_VIDEO_WORKER_DELIVERY_PLAN.md)<br/><sub>开源视频模型统一 Worker 骨架与 Wan 2.2 I2V A14B 交付方案</sub> | 🔴 休眠 10天 · 剩 1 项待办 | 5/6 (83%) | 2026-12-08（10天前） | 2026-12-07 | 未登记 README |
| [PERSONA_WORKFLOWS_AND_PIPELINE_PLAN.md](plans/PERSONA_WORKFLOWS_AND_PIPELINE_PLAN.md)<br/><sub>面向多人群的端到端工作流补齐与现代技术落地规划</sub> | 🔴 休眠 10天 · 剩 4 项待办 | 6/10 (60%) | 2026-12-08（10天前） | 2026-12-08 | 未登记 README · Phase 1 全部收口（2026-12-08）· 对应基线 v0.23.0 |
| [PROMPT_EDITOR_UX_AND_ATTRIBUTION_PLAN.md](plans/PROMPT_EDITOR_UX_AND_ATTRIBUTION_PLAN.md)<br/><sub>提示词编辑器 UX 升级与生成前后生效度评估规划方案</sub> | 🟡 休眠 10天 | — | 2026-12-08（10天前） | 2026-12-07 | — |
| [VAST_HOST_SELECTOR_PLAN.md](plans/VAST_HOST_SELECTOR_PLAN.md)<br/><sub>Vast.ai 主机选择器：防费用膨胀公式与接入规划</sub> | 🔴 休眠 10天 · 剩 1 项待办 | 5/6 (83%) | 2026-12-08（10天前） | 2026-12-06 | 内核、只读预览、正式 Provider 与设置页 UI 均已落地（2026… |
| [M4_4_CLOUD_3D_PLAN.md](plans/M4_4_CLOUD_3D_PLAN.md)<br/><sub>M4.4 专项规划：云端 GPU 3D 资产自部署闭环</sub> | 🟡 休眠 12天 | — | 2026-12-06（12天前） | 2026-11-27 | — |
| [CLOUD_GPU_COLD_START_OPTIMIZATION_PLAN.md](plans/CLOUD_GPU_COLD_START_OPTIMIZATION_PLAN.md)<br/><sub>云端 GPU 冷启动优化规划（依赖安装与编译阶段）</sub> | 🟡 休眠 13天 | — | 2026-12-05（13天前） | 2026-12-04 | 规划已定稿（2026-12-04，待执行） |
| [HIGHRES_ACCEPTANCE_TOOL.md](plans/HIGHRES_ACCEPTANCE_TOOL.md)<br/><sub>高分辨率真机验收工具</sub> | 🟡 休眠 13天 | — | 2026-12-05（13天前） | 2026-12-05 | — |
| [M4_VIDEO_AND_GAME_ASSET_PLAN.md](plans/M4_VIDEO_AND_GAME_ASSET_PLAN.md)<br/><sub>M4 专项规划：AI 视频部署、游戏素材 / UI 基础设施与渐进式演进</sub> | 🟡 休眠 13天 | — | 2026-12-05（13天前） | 2026-11-23 | M4.0 底座算子、M4.1 硅基流动视频主链路、M4.2a/b/c 资产… |
| [WORKER_IMAGE_SLIMMING_PLAN.md](plans/WORKER_IMAGE_SLIMMING_PLAN.md)<br/><sub>Worker 镜像瘦身待办（2026-12-03）</sub> | 🔴 休眠 13天 · 剩 2 项待办 | 6/8 (75%) | 2026-12-05（13天前） | 2026-12-03 | — |
| [LOCAL_GPU_VULKAN_PLAN.md](plans/LOCAL_GPU_VULKAN_PLAN.md)<br/><sub>本机 Vulkan（stable-diffusion.cpp）生图部署与资源平缓优…</sub> | 🔴 休眠 14天 · 剩 2 项待办 | 6/8 (75%) | 2026-12-04（14天前） | 2026-11-24 | — |
| [FLUX3_KLEIN_PLAN.md](plans/FLUX3_KLEIN_PLAN.md)<br/><sub>FLUX.3 Image Klein 模型接入规划</sub> | 🟡 休眠 15天 | — | 2026-12-03（15天前） | 2026-12-03 | — |
| [MODEL_BENCHMARK_PROMPTS.md](plans/MODEL_BENCHMARK_PROMPTS.md)<br/><sub>模型九维统一测试提示词（Benchmark Prompts）</sub> | 🟡 休眠 15天 | — | 2026-12-03（15天前） | 2026-11-25 | — |
| [PHOTO_RETOUCH_ATLAS.md](plans/PHOTO_RETOUCH_ATLAS.md)<br/><sub>AI 修图提示词图鉴接入</sub> | 🟡 休眠 17天 | — | 2026-12-01（17天前） | 2026-11-30 | — |
| [MODEL_EXPERIMENT_GUIDE.md](plans/MODEL_EXPERIMENT_GUIDE.md)<br/><sub>新模型候选与实跑试验指南 (MODEL_EXPERIMENT_GUIDE)</sub> | 🟡 休眠 27天 | — | 2026-11-21（27天前） | 2026-11-21 | — |

# AIGC Studio 文档索引

本目录按「**核心真相源 → 进行中规划 → 历史归档**」三层治理，避免过程文档与现行规范混杂。

## 一、核心真相源（常驻 `docs/` 根目录）

| 文档 | 职责 |
| :--- | :--- |
| [`PRODUCT.md`](PRODUCT.md) | 产品定位、用户场景、能力边界与无障碍约束（当前基准：`v0.19.0`） |
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | 系统拓扑、Core+Extension 模型元数据投影与模块边界 |
| [`SPEC.md`](SPEC.md) | API 契约、状态机与错误码权威语义（由 `node test/check-contract.mjs` 自动校验同步） |
| [`DESIGN.md`](DESIGN.md) | 视觉系统、色彩语义、交互动效与文案规范 |
| [`ROADMAP.md`](ROADMAP.md) | 里程碑总览、当前基线与近期推进清单 |
| [`ONBOARDING.md`](ONBOARDING.md) | 安装后初始引导与低门槛配置原则 |
| [`TROUBLESHOOTING.md`](TROUBLESHOOTING.md) | 多算力来源（本机 / Kaggle / Colab / Salad / 商业 API）故障排查手册 |
| [`COLAB_TROUBLESHOOTING.md`](COLAB_TROUBLESHOOTING.md) | Google Colab 专项排障手册 |
| [`LIVE_ACCEPTANCE.md`](LIVE_ACCEPTANCE.md) / [`REAL_GPU_ACCEPTANCE.md`](REAL_GPU_ACCEPTANCE.md) | 真实 GPU 与发版前真机验收基线与记录 |
| [`PRE_RELEASE_SPEC.md`](PRE_RELEASE_SPEC.md) | 发版前质量门禁与验证口径 |
| [`MODEL_ASSET_SPEC.md`](MODEL_ASSET_SPEC.md) / [`MODEL_CARD_SPEC.md`](MODEL_CARD_SPEC.md) | 模型资产结构与模型卡展示规范 |
| [`PROVIDER_INTERACTION_RULES.md`](PROVIDER_INTERACTION_RULES.md) | 多算力来源交互与切换约束 |
| [`GPU_PROVIDER_COMPARISON.md`](GPU_PROVIDER_COMPARISON.md) / [`WORKSHOP_COMPUTE.md`](WORKSHOP_COMPUTE.md) | 算力平台横向对比与资产工坊混合算力说明 |

## 二、进行中 / 待执行的专项规划（`docs/plans/`）

仅存放尚未完全闭环的规划与运行手册（主要条目）：

- [`CLOUD_GPU_COLD_START_OPTIMIZATION_PLAN.md`](plans/CLOUD_GPU_COLD_START_OPTIMIZATION_PLAN.md)
- [`custom_lora_and_video_plan.md`](plans/custom_lora_and_video_plan.md)
- [`VAST_HOST_SELECTOR_PLAN.md`](plans/VAST_HOST_SELECTOR_PLAN.md)
- [`FLUX3_KLEIN_PLAN.md`](plans/FLUX3_KLEIN_PLAN.md)
- [`GPU_RUNTIME_BASELINE_PLAN.md`](archive/completed-plans/GPU_RUNTIME_BASELINE_PLAN.md)
- [`HIGHRES_ACCEPTANCE_TOOL.md`](plans/HIGHRES_ACCEPTANCE_TOOL.md)
- [`HIGH_RESOLUTION_GENERATION_PLAN.md`](plans/HIGH_RESOLUTION_GENERATION_PLAN.md)
- [`HOT_AND_COLD_UPDATE_PLAN.md`](plans/HOT_AND_COLD_UPDATE_PLAN.md)
- [`LOCAL_GPU_VULKAN_PLAN.md`](plans/LOCAL_GPU_VULKAN_PLAN.md)
- [`M2_8_RELEASE_AND_UPDATER_SPEC.md`](plans/M2_8_RELEASE_AND_UPDATER_SPEC.md)
- [`M4_4_CLOUD_3D_PLAN.md`](plans/M4_4_CLOUD_3D_PLAN.md)
- [`M4_VIDEO_AND_GAME_ASSET_PLAN.md`](plans/M4_VIDEO_AND_GAME_ASSET_PLAN.md)
- [`MODEL_BENCHMARK_PROMPTS.md`](plans/MODEL_BENCHMARK_PROMPTS.md)
- [`MODEL_EXPERIMENT_GUIDE.md`](plans/MODEL_EXPERIMENT_GUIDE.md)
- [`MODEL_TIERS_AND_RUNTIME_PLANS.md`](archive/completed-plans/MODEL_TIERS_AND_RUNTIME_PLANS.md)
- [`PHOTO_RETOUCH_ATLAS.md`](plans/PHOTO_RETOUCH_ATLAS.md)
- [`PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md`](plans/PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md)
- [`PROMPT_EDITOR_UX_AND_ATTRIBUTION_PLAN.md`](plans/PROMPT_EDITOR_UX_AND_ATTRIBUTION_PLAN.md)
- [`RUNPOD_STAGE1_RUNBOOK.md`](plans/RUNPOD_STAGE1_RUNBOOK.md)
- [`SDXL_CONTROLNET_UNION_PLAN.md`](plans/SDXL_CONTROLNET_UNION_PLAN.md)
- [`WORKER_IMAGE_SLIMMING_PLAN.md`](plans/WORKER_IMAGE_SLIMMING_PLAN.md)
- [`WORKSHOP_PARALLAX_LDI_AND_3DGS_PLAN.md`](plans/WORKSHOP_PARALLAX_LDI_AND_3DGS_PLAN.md)

## 三、历史归档（`docs/archive/`）

已交付或已冻结的过程文档统一沉淀在归档目录，仅供追溯与复盘，不再作为现行实现依据：

- **`docs/archive/completed-plans/`**（40 篇）：已完成的阶段规划与历史重构/迁移设计稿（含代码审计 Phase 0–2 整改计划、性能看板规划、3D 创作语义重构等）
- **`docs/archive/reports/`**（25 篇）：按日期留存的 GPU 真机实测、验收报告、事故复盘与外部审计核验
- **`docs/archive/research/`**（12 篇）：模型量化、视频加速、空间感知与重打光等前置技术调研
- **`docs/archive/2026-11-refactor/`** 与 **`docs/archive/legacy-specs/`**：早期架构审计与旧版插件时代规格

## 四、面向用户的在线帮助文档（`site/src/content/docs/`）

面向终端用户的特性手册与分步实战统一维护在官网 Astro Content Collections（`site/src/content/docs/*.md`），按 `track: 'feature' | 'scenario'` 分为「特性讲解」与「实例落地」两条线；配图与循环 WebP 演示由 `node tools/capture-docs-media.mjs` 基于离线预览自动生成至 `site/public/assets/docs/`。

## 五、文档闭环约定（发版前必检）

1. **新增路由或错误码**：同步更新 `docs/SPEC.md`，并确保 `npm run test:contract` 通过。
2. **完成专项规划**：在 `docs/ROADMAP.md` 中勾选完成状态，并将对应 `*_PLAN.md` 从 `docs/plans/` 迁入 `docs/archive/completed-plans/`。
3. **新增实机验收报告**：直接放入 `docs/archive/reports/`，不要平铺到 `docs/` 根目录。
4. **涉及用户可见特性或交互改动**：同步更新 `site/src/content/docs/` 对应文档，UI 变化较大时执行 `node tools/capture-docs-media.mjs` 刷新配图与动图，并在 `site/` 运行 `npm run build` 校验。

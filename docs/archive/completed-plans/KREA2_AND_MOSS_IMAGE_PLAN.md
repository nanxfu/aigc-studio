# Krea 2 与 MOSS-Image 模型接入规划

制定日期：2026-12-02。状态：云端实验接入完成；MOSS 已取得 A6000 真实出图及 Host 证据，
Krea 仓库访问已恢复，两款模型的九维题集、实测海报和预览均已补齐；
发布镜像、资源门槛和本机引擎验收待执行。

> [2026-12-03 九维测试与模型海报](../reports/KREA2_AND_MOSS_IMAGE_9DIM_20261203.md)：
> MOSS / Krea 各 9 张，固定提示词、种子及权重身份，已接入工作台与中英文网站。

> [2026-12-02 至 12-03 GPU 实测](../reports/KREA2_AND_MOSS_IMAGE_GPU_VALIDATION_20261202.md)：
> 按 Kaggle → Salad 顺序完成 MOSS 实测，定位并修复可扩展 CUDA 显存段兼容性问题。

> 实施记录与核对差异见 [首轮接入记录](../reports/KREA2_AND_MOSS_IMAGE_INTEGRATION.md)。两款模型仅登记云端
> `registered / autoRecommend:false` 方案；Krea 当前 gated、Turbo 引导固定 0；两款官方 VAE 与现有
> 资产摘要不同。本机方案、Salad 和 Krea 2K 尚未开放。下文保留原规划，实际接入边界以记录和模型 JSON 为准。

## 当前执行状态（2026-12-03）

| 工作项 | 状态与证据 |
| --- | --- |
| 固定云端模型与 Host 执行身份 | 已完成，提交 `afd2ab0`；单默认档，Colab / 私有 Worker，发布状态 `registered` |
| Krea 权限与完整权重下载 | 已完成，授权访问 HTTP 200；两款全部运行文件逐一核验 |
| 九维题集、模型海报与预览 | 已完成，提交 `70c71fa`；18/18，工作台和网站双语展示已验证 |
| Salad 产品方案与发布镜像 | 待验收；实验租卡使用源码启动包及 `private-worker` 身份，未开放 Salad 产品入口 |
| 最低资源、采样中取消及跨设备/尺寸 | 待补；A6000 allocator 峰值不代表最低显存 |
| 本机 GGUF 与引擎升级 | 待实施固定资产登记和既有本机模型回归 |
| Krea 2K 与统计质量评估 | 待执行；当前每维一张、1024²，不提供盲评分数 |

以下为 2026-12-02 原始选型和阶段路线；其中 VAE 复用、CFG、来源与尺寸的假设已由
[接入记录](../reports/KREA2_AND_MOSS_IMAGE_INTEGRATION.md) 更正，不能直接当作当前可执行配置。

本文档规划将 **MOSS-Image**（OpenMOSS）与 **Krea 2**（Krea AI）纳入模型维护列表，严格遵循 [模型、出图档位与执行方案维护规划](../../plans/MODEL_TIERS_AND_RUNTIME_PLANS.md) 的数据契约与产品边界：

- 用户选择模型与体验目标，不将 Base/蒸馏、Q4/Q8、GGUF/Diffusers 或组件卸载暴露为默认选择轴；
- 所有外部文件必须固定 commit revision 与字节/哈希校验，未经真实下载与校验前不伪造元数据；
- 新接入方案初始状态一律为 `registered` 且 `autoRecommend: false`，补齐对应设备与链路的实测证据后方可开放自动推荐。

---

## 1. 引入动机与阵容定位

对照当前已维护的 8 款模型（`sdxl-lightning`、`realvisxl-lightning`、`sana-sprint-1.6b`、`z-image-turbo`、`qwen-image-2.1`、`flux2-klein-4b`、`flux2-klein-9b`、`anima-turbo-v1.1`），两款新模型的差异化价值与接入优先级如下：

| 模型 | 建议模型 ID | 核心差异化定位 | 许可与商用边界 | 建议接入顺序 |
| :--- | :--- | :--- | :--- | :--- |
| **MOSS-Image** | `moss-image` | **中英双语长文本渲染 + JSON/自然语言精确布局控制 + 4K 长提示词**；填补海报、UI、信息图、精准文字排版场景空缺 | **Apache-2.0**（`licenseKind: "open"`，无商用与托管 API 限制） | **P0（优先）** |
| **Krea 2** | `krea-2` | **12B 高审美写实与风格化文生图**，Turbo 版 8 步支持 1K–2K 原生高分辨率；定位于高端美学主力候选 | **Krea 2 Community License**（`licenseKind: "restricted"`；过去 12 个月公司总营收 < 100 万美元可免费商用，对外托管 API 或超限需企业授权） | **P1（云端盲测后推进）** |

> 为什么 **MOSS-Image 优先于 Krea 2**：
> 1. 现有列表已有 `z-image-turbo`（6B 8 步写实）和 `flux2-klein-9b`（9B 4 步），Krea 2 在通用文生图上属于“更高审美上限的升级替代”，需先盲测验证质感收益是否覆盖 12B 的下载与显存成本；
> 2. MOSS-Image 具备现有模型均不具备的**结构化布局与密集双语排版**能力，协议为 Apache-2.0，且 `stable-diffusion.cpp` 已提供原生 C++/GGUF 支持，云端与本机双路线落地确定性更高。

---

## 2. 技术架构与组件复用盘点

| 维度 | MOSS-Image | Krea 2 |
| :--- | :--- | :--- |
| **主干 DiT** | ~5B 单流 DiT（42 层） | ~12B（12.9B）DiT |
| **文本编码器** | **Qwen3.5-9B**（新增资产） | **Qwen3-VL-4B-Instruct**（新增资产） |
| **VAE** | **FLUX.2 VAE**（可复用现有 `flux2-klein-*` 资产） | **Qwen-Image VAE**（~254 MB，可复用现有 `qwen-image-2.1` 资产） |
| **官方权重仓库** | `OpenMOSS-Team/MOSS-Image-SFT`（主力）<br>`OpenMOSS-Team/MOSS-Image-Base`（底模/微调） | `krea/Krea-2-Turbo`（主力）<br>`krea/Krea-2-Raw`（底模/微调） |
| **国内镜像** | ModelScope 官方/社区镜像可用 | ModelScope 官方/社区镜像可用 |
| **全精度 BF16 显存** | ~28 GB（含 9B 编码器；开 `cpuOffload` 可降峰值） | ~26–32 GB+（开 `cpuOffload` 可降峰值） |
| **量化体量（估算）** | GGUF `Q4_K_M` / `UD-Q4_K_XL` 主干 + 编码器可在 12–16 GB 显存运行 | DiT `Q4_K_M` ~7.49 GB、`Q8` ~13.7 GB、FP8 ~12–13 GB；配编码器量化可在 12–16 GB 显存运行 |
| **云端推理框架** | 自定义 `MOSSImagePipeline`（`pipeline_moss_image.py`，含 SLG 跳层引导） | Diffusers 原生 `Krea2Pipeline`（需核对最低 `diffusers` 版本） |
| **本机 `sd.cpp` 支持** | 已有原生支持（需升级当前锁定的 `stable-diffusion.cpp` release） | 需实测目标 release 对 Krea 2 DiT + Qwen3-VL-4B 的完整支持度 |

---

## 3. 模型维护目录与档位设计

遵循 `runtimePlanSchemaVersion: 1` 契约，两款模型均以 `models/<id>.json` 作为唯一可编辑来源，本机文件通过资产键引用 [shared/local-gpu-assets.js](../../../shared/local-gpu-assets.js)，不复制 URL 或哈希。

### 3.1 `models/moss-image.json` 规划

#### 版本与档位策略
- **首轮仅开放单默认档（`default`）**，底层绑定 `editions[].id = "sft"`（`OpenMOSS-Team/MOSS-Image-SFT`）。
- **不直接暴露 `MOSS-Image-Base`**：Base 面向微调与 LoRA 训练，出图对齐弱且参数敏感，不符合普通用户开箱体验目标。
- **二期双档预留**：若后续验证社区 8/12 步蒸馏加速 LoRA 在中英排版和布局保真度上不退化，再按以下结构升级双档：
  - `fast`：`sft-turbo`（SFT + 固定 revision 的加速 LoRA，8–12 步，`cfg: 1`）
  - `quality`：`sft`（SFT 原版，25–50 步，`cfg: 3.0`，含 SLG）

#### 核心字段规划
- **基础元数据**：
  - `id`: `"moss-image"`，`family`: `"MOSS-Image"`，`license`: `"Apache-2.0"`，`licenseKind`: `"open"`，`gated`: `false`
  - `supportsChinese`: `true`，`supportsNegative`: `true`（配合 CFG / SLG），`supportsImg2Img`: `false`（首轮声明不支持，后续若接入 Edit LoRA 再按方案级能力开启），`supportsInpaint`: `false`，`supportsReference`: `false`
  - `size`: `1024`，`sizeOptions`: `[768, 1024, 1280]`（宽高须为 16 的倍数，总像素建议 1M–2M 范围）
- **首轮规划的 `runtimePlans`**：
  1. `sft-cloud`（`editionId: "sft"`，`tierIds: ["default"]`）
     - `runtime`: `{ engine: "diffusers", loader: "moss_image", backends: ["cuda"], options: { dtype: "bf16", cpuOffload: true, slg: { enabled: true, layer: 22 } } }`
     - `sampling`: `steps: 30`（范围 `25–50`），`cfg: 3.0`（范围 `2.5–6.0`），`scheduler: "flow-match-euler"`，`shift: 5.0`
     - `providerIds`: `["colab", "private-worker", "salad"]`（暂不纳入 Kaggle 双 T4，待实测单/双卡内存与下载时长后决定）
  2. `sft-local-q4`（`editionId: "sft"`，`tierIds: ["default"]`）
     - `runtime`: `{ engine: "stable-diffusion.cpp", backends: ["cuda", "vulkan"], loader: "moss_image" }`
     - `components`:
       - `diffusion`: MOSS-Image-SFT GGUF `Q4_K_M`（新增资产键）
       - `textEncoder`: Qwen3.5-9B GGUF `Q4_K_M` / `UD-Q4_K_XL`（新增资产键）
       - `vae`: 复用现有 `FLUX.2 VAE` 资产键
     - `providerIds`: `["local-gpu"]`
  3. `sft-local-q8`（`editionId: "sft"`，`tierIds: ["default"]`）：同上，DiT 切换为 `Q8_0`，面向 16GB–24GB 本机独显。

#### 特色能力演进（产品层预留）
- MOSS-Image 支持 4K token 长提示词与 JSON 布局控制（精确框定物体与多语言文字区域）。
- 第一阶段作为标准文生图接入（确保不阻塞现有 Studio 提示词流程，仅放开该模型的提示词长度截断限制）；
- 第二阶段在创作面板/Agent 工具中为具备 `structuredLayout` 能力的模型提供可选的“排版/布局模式”模板生成。

---

### 3.2 `models/krea-2.json` 规划

#### 版本与档位策略
- **首轮仅开放单默认档（`default`）**，底层绑定 `editions[].id = "turbo"`（`krea/Krea-2-Turbo`）。
- **不接入 `Krea-2-Raw` 作为质量档**：Raw（52 步）定位是训练与 LoRA 微调底模（官方推荐工作流为 *Train on Raw, Run on Turbo*），遵循规划原则“不能把多跑几步自动称为质量提升”，除非实测证明 Raw 在生图质量上显著压倒 Turbo，否则不增加维护负担。

#### 核心字段规划
- **基础元数据**：
  - `id`: `"krea-2"`，`family`: `"Krea"`，`license`: `"Krea 2 Community License"`，`licenseKind`: `"restricted"`，`gated`: 待核实仓库当前访问策略（若需同意协议则置 `true`）
  - `supportsChinese`: `true`，`supportsNegative`: `false`（Turbo 引导已蒸馏，`cfg` 固定在 0.0–1.0），`supportsImg2Img`: `false`（原生偏向风格参考而非像素重绘，首轮保守声明 `false`），`supportsInpaint`: `false`，`supportsReference`: `false`（待验证风格参考链路后再评估）
  - `size`: `1024`，`sizeOptions`: `[768, 1024, 1536, 2048]`（Turbo 原生支持 1K–2K，高分辨率档位须按显存实测划定范围）
- **首轮规划的 `runtimePlans`**：
  1. `turbo-cloud`（`editionId: "turbo"`，`tierIds: ["default"]`）
     - `runtime`: `{ engine: "diffusers", loader: "krea2", backends: ["cuda"], options: { dtype: "bf16", cpuOffload: true } }`
     - `sampling`: `steps: 8`（范围 `6–12`），`cfg: 1.0`（范围 `0.0–1.0`），`scheduler: "flow-match-euler"`，`shift: 1.15`
     - `providerIds`: `["colab", "private-worker", "salad"]`
  2. `turbo-cloud-fp8`（可选备选方案）：若 24GB 级云端卡上 BF16 + `cpuOffload` 耗时过长，再评估引入 FP8 权重方案（须独立验收，不擅自改变现有云端全精度政策）。
  3. `turbo-local-q4` / `turbo-local-q8`（二期，待 `sd.cpp` 兼容性实测通过后登记）
     - `components`:
       - `diffusion`: Krea-2-Turbo GGUF `Q4_K_M`（~7.49 GB）/ `Q8`（~13.7 GB）
       - `textEncoder`: Qwen3-VL-4B-Instruct 量化权重（新增资产键）
       - `vae`: 复用现有 `Qwen-Image VAE`（~254 MB）资产键

---

## 4. 代码与资产改动范围

以下为实施阶段预计涉及的模块，实际改动前须以当前工作区源码为准：

### 4.1 云端 Worker（Python）
1. **依赖核查（`worker/pipeline_loader.py`）**：
   - 核实 `PIP_INSTALL` 中 `diffusers`、`transformers` 版本是否原生包含 `Krea2Pipeline` 以及 Qwen3.5 / Qwen3-VL 模型架构支持；
   - 若升级最低版本，需验证不影响现有 `sdxl`、`flux2`、`zimage`、`qwen-image`、`anima`、`chroma1-hd` 加载器。
2. **新增 Loader（`worker/inference/loaders/diffusers.py` 及分派入口）**：
   - `moss_image` loader：加载 `MOSSImagePipeline`（优先确认将官方精简 pipeline 逻辑内置到 Worker，而非无限制开启 `trust_remote_code=True`），支持 `shift=5.0` 与 SLG 跳层参数透传；
   - `krea2` loader：加载 `Krea2Pipeline`，处理 `dtype="bf16"`、`cpuOffload` 与 `guidance_scale=1.0` 参数过滤。
3. **单元测试（`test/worker/test_loaders.py`）**：
   - 为 `moss_image` 与 `krea2` 补充离线 mock 加载、参数签名过滤、OOM / Gated 错误透传测试。

### 4.2 本机 GPU 引擎与资产表（Node / Shared）
1. **升级 `stable-diffusion.cpp` 引擎版本（[shared/local-gpu-assets.js](../../../shared/local-gpu-assets.js)）**：
   - 当前锁定版本为 `master-1133-52491bd`；升级到支持 MOSS-Image（及可能支持 Krea 2）的官方 release tag；
   - 更新 `LOCAL_GPU_ENGINE`（Vulkan）与 `LOCAL_GPU_CUDA_ENGINE`（CUDA + cudart）的 `file`、`url`、`bytes`、`sha256`；
   - **强制回归**：升级引擎后必须抽测现有 `realvisxl-lightning`、`flux2-klein-4b`、`z-image-turbo`、`qwen-image-2.1` 的本机出图与参考图链路，防止引擎升级引入退化。
2. **登记共享与新增文件资产（[shared/local-gpu-assets.js](../../../shared/local-gpu-assets.js)）**：
   - 复用已有 `FLUX.2 VAE` 与 `Qwen-Image VAE` 条目；
   - 新增 MOSS-Image-SFT GGUF（Q4/Q8）、Qwen3.5-9B GGUF 的固定 revision、精确字节数与 SHA-256。

### 4.3 模型目录与台账校验
- 新增 `models/moss-image.json`、`models/krea-2.json`；
- 如涉及新的 `loader` 枚举值或 `capabilities` 扩展（如 `structuredLayout`），同步更新 `shared/runtime-plan-schema.js`；
- 每次新增或修订方案后执行标准校验链路：

```powershell
npm run models:build -- --update-plan-lock
npm run models:check
npm run test:contract
```

---

## 5. 分阶段实施与验收路线

### 阶段 0：前置探针与质量盲测（不改主目录）
- **MOSS-Image 探针**：
  1. 在目标云端 GPU 上运行 `OpenMOSS-Team/MOSS-Image-SFT`，记录首次加载时间、稳态出图耗时、峰值显存（含开启/关闭 `cpuOffload`）；
  2. 用最新 `stable-diffusion.cpp` 二进制在本机实测 `MOSS-Image-SFT` Q4 GGUF + Qwen3.5-9B GGUF + FLUX.2 VAE，记录实际可用显存门槛与出图耗时；
  3. 跑一套中英海报/长文本/JSON 布局测试集，留存样张至 `bench-results/moss-image/`。
- **Krea 2 探针**：
  1. 核查 `krea/Krea-2-Turbo` 仓库是否 gated、当前 `diffusers` 版本加载是否顺畅；
  2. 在云端跑 [MODEL_BENCHMARK_PROMPTS.md](../../plans/MODEL_BENCHMARK_PROMPTS.md) / `bench-realism` 盲测，与 `z-image-turbo`、`flux2-klein-9b` 横向对比 1K 与 2K 质感、中文准确度与耗时，留存样张至 `bench-results/krea-2/`；
  3. 确认 Krea 2 许可条款与产品当前分发模式（桌面客户端由用户自行拉取权重 vs 云端自建 worker）无合规冲突。

### 阶段 1：MOSS-Image 正式接入（`registered`）
- 合入 `moss_image` 云端 loader、升级 `stable-diffusion.cpp` 并完成既有本机模型回归；
- 提交 `models/moss-image.json`（含通过 HF/ModelScope API 核对的精确 revision 与 SHA-256），更新 `shared/runtime-plans.lock.json`；
- 完成离线契约回归（`npm run models:check`、`npm run test:contract`、Worker 单测）。

### 阶段 2：MOSS-Image 产品链路验收与启用推荐
- 在目标设备完成 Host HTTP 出图、取消、缓存复用与元数据落盘验收，写入验收记录文档；
- 将 `runtimePolicy` 中已验收方案的 `validation.level` 提升至 `product` 并按实测结果补齐 `requirements`（显存/内存/磁盘），再决定开启 `autoRecommend`。

### 阶段 3：Krea 2 正式接入（按阶段 0 盲测结论决策）
- 若盲测收益显著，按同流程先上线 `krea-2` 云端 `turbo-cloud` 方案（显式标注 `licenseKind: "restricted"` 与商用提示）；
- 本机 GGUF 路线待 `stable-diffusion.cpp` 对 Krea 2 + Qwen3-VL-4B 的支持稳定后再单独追加 `runtimePlans`。

---

## 6. 风险与待确认事项

| 风险 / 未知项 | 影响 | 缓解措施 |
| :--- | :--- | :--- |
| **`stable-diffusion.cpp` 跨版本升级回归** | 可能影响现有 4 款已登记本机模型的采样、显存或参考图链路 | 升级前在隔离环境跑完既有本机模型的最小出图回归，再更新 [shared/local-gpu-assets.js](../../../shared/local-gpu-assets.js) |
| **MOSS-Image 自定义 Pipeline 安全与维护** | `trust_remote_code=True` 在云端 Worker 有版本漂移与安全风险 | 优先将上游 `MOSSImagePipeline` 精简审计后内置到 `worker/inference/loaders/`，锁定依赖版本 |
| **9B 文本编码器磁盘与内存压力** | MOSS-Image 虽主干仅 5B，但 Qwen3.5-9B 编码器会拉高首次下载量与 RAM 占用 | 云端与本机分别实测真实下载字节数、峰值 VRAM 与系统 RAM，不凭主干参数量估算 |
| **Krea 2 许可合规边界** | 年营收 100 万美元限制 + 禁止未经授权对外提供托管 API | `models/krea-2.json` 明确标注 `licenseKind: "restricted"`；产品 UI 与文档同步展示许可提示；不将其纳入面向外部用户的公共托管 API 池 |
| **两款模型均非原生 Inpaint / 像素级编辑模型** | 用户误以为所有新模型都支持局部重绘或多参考图编辑 | 在 `capabilities` 与顶层能力字段严格声明 `false`，前端自动隐藏不支持的操作入口 |

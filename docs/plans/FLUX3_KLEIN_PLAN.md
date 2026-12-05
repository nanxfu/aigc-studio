# FLUX.3 Image Klein 模型接入规划

制定日期：2026-12-03。状态：阶段 1 云端实验接入完成；已取得 Salad RTX A6000 三维真实出图、热缓存与 Host 元数据证据，并已将 VAE 解码精度调整为 FP32；完整九维对比、参考图链路与本机 `sd.cpp` 引擎升级待执行。

> [2026-12-03 首轮云端 GPU 实测记录](../archive/reports/FLUX3_KLEIN_GPU_VALIDATION_20261203.md)：
> 完成 19 个固定文件校验（18.93 GiB）、3 张 1024² 出图（稳态 8.70–8.78s，峰值显存 21.2 GiB）；
> 定位并修复 `ModularPipeline._blocks` 深拷贝跳过 `prompt_upsampler` 的问题，实测后已将 VAE 调整为 FP32。
> 当前仍保持 `registered / autoRecommend: false`。

本文档规划将 **FLUX.3 Image Klein**（Black Forest Labs，`black-forest-labs/flux-3-image-klein`）纳入模型维护列表，严格遵循 [模型、出图档位与执行方案维护规划](MODEL_TIERS_AND_RUNTIME_PLANS.md) 的数据契约与产品边界，并吸收 [MOSS-Image / Krea 2 首轮接入记录](../archive/reports/KREA2_AND_MOSS_IMAGE_INTEGRATION.md) 的实测经验：

- 用户选择模型与体验目标，不将 Base/蒸馏、Q4/Q8、GGUF/Diffusers 或组件卸载暴露为默认选择轴；
- 所有外部文件必须固定 commit revision 与字节/哈希校验，未经真实下载与校验前不伪造元数据；
- 新接入方案初始状态一律为 `registered` 且 `autoRecommend: false`，补齐对应设备与链路的实测证据后方可开放自动推荐；
- **组件复用必须以精确字节数与 SHA-256 为准**，不凭家族名称默认复用。

---

## 1. 引入动机、阵容定位与优先级

对照当前模型矩阵中的 FLUX 与新锐主力候选，**FLUX.3 Image Klein** 的定位与优势如下：

| 维度 | `flux2-klein-9b`（现有主力） | `krea-2`（实验接入） | **FLUX.3 Image Klein**（`flux3-klein`） |
| :--- | :--- | :--- | :--- |
| **参数体量** | 9.08B DiT + 8B 编码器（~34.7 GiB） | 12B DiT + Qwen3-VL-4B（~33.23 GiB） | **5.6B DiT + Qwen3-VL-4B-Instruct（~18.93 GiB）** |
| **核心能力** | 文生图 + 多图参考 | 纯文生图（首轮无参考图） | **文生图 + 最多 10 图参考编辑 + Bounding-Box 布局控制** |
| **默认步数 / CFG** | 4 步（蒸馏） / 32 步（Base） | 8 步（`cfg: 0`） | **16 步（蒸馏，免 CFG）**；配套 `klein-base`（50 步，可作二期质量档） |
| **许可与商用边界** | FLUX Non-Commercial（非商用） | Krea 2 Community（营收 < \$1M，托管 API 需授权） | **FLUX Kommunity License**（营收 < \$5M 可免费商用/自托管，`licenseKind: "restricted"`，`gated: true`） |
| **双端引擎支持** | Diffusers + `sd.cpp` | Diffusers 原生（`sd.cpp` 待实测） | **Diffusers `ModularPipeline` 正式支持 + `sd.cpp` Day-0 原生支持** |

> **优先级结论**：
> 1. 建议将 `flux3-klein` 排在 `krea-2` 之前（与 `moss-image` 同属高优先级），作为 FLUX 家族与通用 T2I + 多图参考的下一代主力候选；
> 2. 与 `moss-image` 合并做**同一轮 `stable-diffusion.cpp` 引擎升级**，避免重复执行全量本机回归测试；
> 3. **不捆绑官方 9B Prompt Upsampler（`flux-3-image-klein-pup`）**，避免将原本轻量的 18.9 GiB 运行集膨胀到 35 GiB+；短提示词扩写复用工作台现有的 LLM 提示词增强能力。

---

## 2. 技术核查结果与组件复用盘点

以下元数据核查于 2026-12-03 通过 Hugging Face `/api/models/<repo>?blobs=true` 与 PyPI 接口实时获取：

### 2.1 官方与社区仓库快照

| 仓库 | 角色 | 核查时最新 Commit | `gated` | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `black-forest-labs/flux-3-image-klein` | 云端主力（时间步蒸馏版） | `3b767ff9b5261d71645e2ec49d87d298d955238d` | `auto`（`true`） | 含 `modular_model_index.json`、Diffusers 分片及重复单文件/FP8r/NVFP4 |
| `black-forest-labs/flux-3-image-klein-base` | 二期质量档候选（未蒸馏 Base） | `617a460237d514f6affc64684ca4e7fb2edecd5c` | `auto`（`true`） | 面向 50 步 CFG 与微调，首轮不接入 |
| `leejet/flux-3-image-klein-GGUF` | 本机 `sd.cpp` GGUF 候选 | `57dfa91df2284f4985a4107c399d05d12e0f9b63` | `false` | 9 个文件，`sd.cpp` 作者维护 |
| `unsloth/flux-3-image-klein-GGUF` | 本机动态量化 GGUF 备选 | `12ef13ce920d53f45fe805093910c899668b9e76` | `false` | 17 个文件，含 `UD-Q4_K_XL` / `Q8_0` 等 |

### 2.2 云端 Diffusers 最小运行集（必须做 `allowPatterns` 过滤）

`black-forest-labs/flux-3-image-klein` 根目录同时打包了单文件权重 `model.safetensors`（11.10 GB）、`ae.safetensors`（336 MB）以及 `variants/fp8r/`（6.27 GB）、`variants/nvfp4/`（5.28 GB）。云端 Diffusers 方案**必须通过 `allowPatterns` 严格排除上述重复文件与变体目录**（可节省约 23 GB 下载量），仅保留以下 23 个运行文件：

- 入口配置：`modular_model_index.json`（2,115 bytes）
- **Transformer（5.6B DiT）**：`transformer/config.json` + 2 个分片 + index，合计 **11,097,445,803 bytes（~10.34 GiB）**
- **Text Encoder（Qwen3-VL-4B-Instruct）**：`text_encoder/config.json` + tokenizer/processor 配置 + 2 个分片 + index，合计 **~8.27 GiB**
- **VAE（AutoencoderKLFlux2）**：`vae/config.json` + `vae/diffusion_pytorch_model.safetensors`（**336,213,556 bytes**，SHA-256 `d64f3a68e1cc4f9f4e29b6e0da38a0204fe9a49f2d4053f0ec1fa1ca02f9c4b5`）
- **云端下载总量：约 18.93 GiB**（显著小于 `moss-image` 的 25.35 GiB、`krea-2` 的 33.23 GiB 与 `flux2-klein-9b` 的 34.7 GiB）。

### 2.3 组件复用核对结论

1. **本机 VAE 确认可 100% 字节级复用**：
   - `black-forest-labs/flux-3-image-klein` 中的 `ae.safetensors` 为 **336,211,292 bytes**，LFS SHA-256 为 `868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3`；
   - 与 [shared/local-gpu-assets.js](../../shared/local-gpu-assets.js) 中已登记的 `flux2-vae-9b.safetensors`（`336_211_292` bytes，SHA-256 `868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3`）**逐字节一致**。
   - 因此本机 `sd.cpp` 方案可直接复用该 VAE 资产键，无需新增重复下载。
2. **云端 Diffusers VAE 独立按官方快照登记**：
   - 官方 Diffusers 目录下的 `vae/diffusion_pytorch_model.safetensors`（336,213,556 bytes，FP32）与 `flux2-klein-4b` 的 BF16 VAE（168,120,878 bytes）不同，云端清单照官方快照独立登记。
3. **Text Encoder（`Qwen3-VL-4B-Instruct`）跨模型共享潜力**：
   - 本机 GGUF 方案新增 `Qwen3-VL-4B-Instruct` 量化资产键后，后续若推进 `krea-2` 本机方案也可直接复用。

---

## 3. 模型目录与执行方案设计（`models/flux3-klein.json`）

遵循 `runtimePlanSchemaVersion: 1` 契约，以 `models/flux3-klein.json` 作为唯一可编辑来源，启用 `requiresRuntimePlan: true`。

### 3.1 版本与档位策略

- **首轮仅开放单默认档（`default`）**，底层绑定 `editions[].id = "distilled"`（`black-forest-labs/flux-3-image-klein`）。
- **二期双档预留**：待 `distilled` 在云端与本机稳定验收，且画质盲测确认 `flux-3-image-klein-base`（50 步 + CFG）相比 16 步蒸馏版有显著质感收益后，再按 `fast`（`distilled`）/ `quality`（`base`）扩展双档。

### 3.2 核心元数据规划

- **基础字段**：
  - `id`: `"flux3-klein"`，`order`: `38`（紧随 `moss-image` / `krea-2` 或调整至 FLUX 序列前），`family`: `"FLUX"`，`short`: `"FLUX.3 Klein"`
  - `params`: `"5.6B DiT + Qwen3-VL-4B"`
  - `license`: `"FLUX Kommunity License"`，`licenseKind`: `"restricted"`，`gated`: `true`
  - `licenseNotice`（中英双语）：明确标注“年总营收低于 500 万美元的个人与企业可免费商用与自托管，超限需商业授权；需先在 Hugging Face 接受许可并配置有效 Token，并遵守内容安全与 AI 标识要求”。
- **能力声明**：
  - `supportsChinese`: `true`（基于 Qwen3-VL-4B 编码器，阶段 0 需实测中文指令与文字渲染表现）
  - `supportsNegative`: `false`（蒸馏版免 CFG）
  - `supportsImg2Img`: `false`（首轮不走传统像素加噪重绘，参考编辑统一走 `supportsReference`）
  - `supportsInpaint`: `false`
  - `supportsReference`: **首轮云端先保守置 `false` 或仅在探针验证 `ModularPipeline` 参考图入参后再置 `true`**（阶段 0 重点验证 1–4 张及多图参考链路；验证通过后即可按方案级开启）
  - `size`: `1024`，`sizeOptions`: `[768, 1024]`（后续按显存实测决定是否开放 1280/1536）
- **采样默认参数（`distilled`）**：
  - `steps`: `16`（`stepRange`: `min: 4, max: 20, step: 1, fast: 8, balanced: 16, fine: 20`；具体下限以阶段 0 步数对照实测为准）
  - `cfg`: `1`（或按 `ModularPipeline` 实际签名过滤，不传无效负向词）

### 3.3 `runtimePlans` 规划

1. **`distilled-cloud`**（阶段 1 首批上线，`editionId: "distilled"`，`tierIds: ["default"]`）
   - `runtime`: `{ engine: "diffusers", loader: "flux3", backends: ["cuda"], options: { dtype: "bf16", cpuOffload: true } }`
   - `providerIds`: `["colab", "private-worker"]`（Salad 镜像待发布验收后再加入；Kaggle 双 T4 待实测磁盘与显存后评估）
   - `dependencyVersions`: 核实是否沿用与 `moss-image` / `krea-2` 一致的 `diffusers==0.43.0` + `torch==2.9.1` + `transformers==5.23.0`（或确认 `ModularPipeline` / `Flux3AutoBlocks` 所需的最低 `diffusers` 版本）
2. **`distilled-local-q4` / `distilled-local-q8`**（阶段 2，与 `moss-image` 同批次升级 `sd.cpp` 后登记）
   - `runtime`: `{ engine: "stable-diffusion.cpp", backends: ["cuda", "vulkan"], loader: "flux3" }`
   - `components`:
     - `diffusion`: `leejet/flux-3-image-klein-GGUF` 或 `unsloth/flux-3-image-klein-GGUF` 中的 `Q4_K_M` / `Q8_0`（新增资产键，按真实下载后填写字节数与 SHA-256）
     - `textEncoder`: `Qwen3-VL-4B-Instruct` GGUF 量化权重（新增资产键）
     - `vae`: 直接复用 [shared/local-gpu-assets.js](../../shared/local-gpu-assets.js) 现有 `flux2-vae-9b.safetensors`（`336,211,292` bytes）
   - `providerIds`: `["local-gpu"]`

> **产品层特色能力预留（二期）**：
> - **Bounding-Box 布局控制**：FLUX.3 Klein 原生支持在指令中嵌入边界框坐标控制主体位置，首轮先作为标准自然语言文生图/参考编辑接入，二期可在画布/Agent 工具中与 `moss-image` 的 JSON 布局模式统一抽象为结构化布局辅助能力。

---

## 4. 代码与资产改动范围

### 4.1 云端 Worker（Python）

1. **新增 `flux3` Loader（[worker/inference/loaders/diffusers.py](../../worker/inference/loaders/diffusers.py)）**：
   - **关键技术点**：`black-forest-labs/flux-3-image-klein` 采用 `modular_model_index.json`，需要适配 Diffusers 的 **`ModularPipeline`（`Flux3AutoBlocks`）**，与现有单体 `DiffusionPipeline.from_pretrained` 加载路径不同：
     - 加载流程：`ModularPipeline.from_pretrained(local_dir, local_files_only=True)` → `pipe.load_components(dtype=torch.bfloat16)` → `cpuOffload` / `to("cuda")`；
     - 严格禁止 `trust_remote_code=True`（所有依赖类须由固定版本 `diffusers` / `transformers` 原生提供）；
     - 确认推理调用的输入/输出契约（`output="images"`、步进回调 `callback_on_step_end` 兼容性、参考图入参名与张数上限）；
     - 做好 OOM、Gated 401/403、缺失原生类时的明确错误分类与显存回收。
2. **依赖预检（`worker/pipeline_loader.py` & `worker/transport/validator.py`）**：
   - 在下载权重前先校验当前 Python 环境是否包含 `ModularPipeline` 与 `Flux3Transformer2DModel`，避免下完 18.9 GiB 才报 `ImportError`。
3. **单元测试（`test/worker/test_loaders.py`）**：
   - 覆盖 `flux3` loader 的离线 mock 构建、`ModularPipeline` 调用签名过滤、BF16 + `cpuOffload`、无负向词过滤、Gated / OOM 报错透传、多图参考入参校验。

### 4.2 本机 GPU 引擎与资产表（Node / Shared）

1. **与 `moss-image` 合并升级 `stable-diffusion.cpp`（[shared/local-gpu-assets.js](../../shared/local-gpu-assets.js)）**：
   - 当前锁定版本为 `master-1133-52491bd`；升级至同时包含 `moss-image` 与 `flux3`（2026-10 已合入 `docs/models/flux3.md`）的官方 release tag；
   - 更新 `LOCAL_GPU_ENGINE`（Vulkan）与 `LOCAL_GPU_CUDA_ENGINE`（CUDA + cudart）的 `file`、`url`、`bytes`、`sha256`；
   - 适配本机 CLI 参数（`--diffusion-model`、`--llm`、`--vae` 及参考图编辑参数）；
   - **强制回归**：升级引擎后必须回归 `realvisxl-lightning`、`flux2-klein-4b`、`z-image-turbo`、`qwen-image-2.1` 的本机出图与参考图链路。
2. **资产登记**：
   - 复用现有 `flux2-vae-9b.safetensors`；
   - 经真实下载与哈希校验后，新增 `flux3-klein` GGUF（Q4/Q8）与 `Qwen3-VL-4B-Instruct` GGUF 条目。

### 4.3 目录与契约校验

每次新增或更新 `models/flux3-klein.json` 后执行标准校验链：

```powershell
npm run models:build -- --update-plan-lock
npm run models:check
npm run test:contract
```

---

## 5. 分阶段实施与验收路线

### 阶段 0：前置探针与依赖验证（不改主目录）

1. **确认 Diffusers 0.43.0 原生支持度**：
   - 检查 `diffusers==0.43.0` wheel 中是否已原生包含 `ModularPipeline`、`Flux3AutoBlocks` 与 `Flux3Transformer2DModel`（以及对应的 `transformers` 对 `Qwen3-VL` 的支持情况）；若需要更新版本，记录确切版本并验证不破坏既有 loader。
2. **确认 HF 仓库访问权限**：
   - 用户在 Hugging Face 接受 `black-forest-labs/flux-3-image-klein` 的 FLUX Kommunity License，确认 Token 对固定 commit `3b767ff9b5261d71645e2ec49d87d298d955238d` 的配置文件返回 HTTP 200。
3. **云端 GPU 探针与九维盲测**：
   - 在隔离云端 GPU（Colab A100/L4 或 Salad 24GB/A6000）实测：
     - 首次冷加载时间、稳态出图耗时、峰值显存（含/不含 `cpuOffload`）；
     - 步数对照（4 / 8 / 12 / 16 步），确定默认步数与 `stepRange`；
     - 复用 `tools/bench-9dim-prompts.mjs` 的九维统一提示词与种子，与 `flux2-klein-9b`、`z-image-turbo`、`moss-image` 横向对照，同时抽测 1–2 张参考图编辑与中文指令效果，样张留存至 `bench-results/flux3-klein/`。

### 阶段 1：云端正式接入（`registered / autoRecommend: false`）

- 合入 `flux3` loader 与 Worker 单测；
- 通过 HF API 拉取 `3b767ff9b5261d71645e2ec49d87d298d955238d` 的 23 个文件精确字节数与哈希，提交 `models/flux3-klein.json`（含中英双语 `licenseNotice`）并更新 `shared/runtime-plans.lock.json`；
- 完成离线契约回归（`models:check`、`test:contract`、Host 固定方案测试、Worker 单测、前后端构建）；
- 执行端到端 Host 云端验收入口并输出验收记录文档。

### 阶段 2：本机 GGUF 接入（与 `moss-image` 合并引擎升级）

- 升级 `stable-diffusion.cpp` 至支持 `flux3` + `moss-image` 的官方 release，完成既有本机模型回归；
- 在 8–16GB 消费卡实测 `flux3-klein` Q4/Q8 GGUF + `Qwen3-VL-4B-Instruct` GGUF + 复用 `flux2-vae-9b.safetensors` 的出图速度、显存门槛与参考图链路；
- 登记 `distilled-local-q4` / `distilled-local-q8` 方案；完成产品级验收后将 `validation.level` 提升至 `product`，按需评估开放 `autoRecommend`。

---

## 6. 风险与待确认事项

1. **`ModularPipeline` 在离线/受限环境下的行为**：Diffusers 模块化管线比传统 `DiffusionPipeline` 更依赖组件动态组装，必须实测 `local_files_only=True` 与禁用远程代码时是否完全不发起外网请求，并确认 `enable_model_cpu_offload()` 与步进回调的行为一致。
2. **Gated 许可与本机 GGUF 分发边界**：官方仓库为 `gated: auto`（FLUX Kommunity License），而社区 `leejet`/`unsloth` GGUF 仓库为 `gated: false`。本机模型卡与下载前提示仍应保留 FLUX Kommunity License 说明，避免向用户传递“无条件开源”的误导。
3. **本机提示词长度与画质退化**：未启用 9B Prompt Upsampler 时，极短提示词（如 3–5 个词）的出图上限可能低于官方样张；需在 `promptGuide` 中引导具体自然语言描写，并鼓励结合工作台 LLM 提示词增强。
4. **与 `flux2-klein-9b` / `krea-2` 的去留决策**：若阶段 0 九维盲测中 `flux3-klein` 在画质、速度、参考图与商用条款上全面压倒 `flux2-klein-9b` 与 `krea-2`，后续可考虑将 `flux3-klein` 设为默认推荐并精简重复模型维护成本。

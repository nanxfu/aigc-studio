# 现代 DiT 模型 NSFW / Uncensored 版本调研与对比验证方案（FLUX.2 Klein & Qwen-Image 2.1）

> **背景**：SDXL ControlNet Union ProMax（Phase 1）已完成本地与云端实机验收。实测表明：
> - 二次元模型（WAI-Illustrious）配合黑线白底人偶线稿可直接出干净结果；
> - 写实 SDXL（BigLust / Lustify）在白底带关节圆环的人偶草图上，`lineart` 仍会残留白边光晕与局部竖带，提前结束（`end 0.55`）无法彻底消除。
>
> 为解决**写实/亲密成人语境下双人复杂姿势人偶图“去圆环 + 保姿势 + 高画质”**的核心问题，本方案并行调研并实测两条现代原生参考图（`supportsReference: true`）路线：**FLUX.2 Klein（4B / 9B）** 与 **Qwen-Image 2.1** 的社区 NSFW / Uncensored 生态。

---

## 1. 仓库现状与复用边界

三条现有底座均已在仓库中接入双端（云端 `diffusers 0.43.0` + 本机 `sd-server master-1173-95bb623`），且均原生支持参考图输入：

| 预设 | 配置目录 | 云端 Loader & LoRA 现状 | 本机 `sd-cpp` 拆分现状 | 原生参考图 |
| --- | --- | --- | --- | --- |
| `flux2-klein-4b` | `models/flux2-klein-4b/` | `loader: "flux2"`，**已原生支持 `pipeline.lora`**（含 `scale`） | `splitDiffusion: true`，`modelPath` + `vaePath` + `llmPath`（`qwen3-4b-q4_k_m`） | 云端 2 张 / 本机 2 张 |
| `flux2-klein-9b` | `models/flux2-klein-9b/` | `loader: "flux2"`，**已原生支持 `pipeline.lora`**（含 `scale`） | `splitDiffusion: true`，`modelPath` + `vaePath` + `llmPath`（`qwen3-8b-q4_k_m`） | 云端 2 张 / 本机 2 张 |
| `qwen-image-2.1` | `models/qwen-image-2.1/` | `loader: "qwen-image-2.1"`，**尚未接入 `pipeline.lora`**（`worker/inference/loaders/diffusers.py:187` 仅放行 `sdxl-lora`/`flux2`） | `splitDiffusion: true`，`modelPath` + `vaePath` + `llmPath`（`qwen3vl-8b-instruct`）+ `llmVisionPath`（`mmproj`） | 云端 2 张 / 本机 1 张 |

**双层审查机制（调研必须同时核实两层）**：
1. **Text Encoder 层**：Qwen3（4B/8B）与 Qwen3-VL（8B）带官方安全对齐，面对亲密/成人自然语言可能触发软审查（画面自动穿衣、回避接触、语义漂移）。
   - 本机 `sd-cpp`：由于 `llmPath` 已独立拆分，可直接替换为 Uncensored / Abliterated GGUF（需确认 Qwen3-VL 的 `mmproj` 视觉投影层是否兼容）。
   - 云端 `diffusers`：需确认是支持单组件覆盖 `text_encoder`（`from_pretrained` 单独加载），还是使用社区打包的完整/派生 repo。
2. **DiT 主干 / LoRA 层**：主干未充分覆盖成人解剖与亲密姿态分布，需要社区 NSFW LoRA 或全量微调 checkpoint。
   - **优先原则**：若“现有底座 + 轻量 NSFW LoRA（+ 可选 Uncensored TE）”画质达标，优先复用现有大权重，避免重复下载 15–30 GB 主干；仅当 LoRA 效果显著弱于独立微调 checkpoint 时，才考虑新增独立预设。

---

## 2. 执行分阶段（严格遵循先零成本核验，后实机对比）

### Stage 0：离线元数据与生态核验（零 GPU 费用，必须先完成并汇报）

针对 **FLUX.2 Klein（4B & 9B，含 Distilled 与 Base）** 和 **Qwen-Image 2.1（Turbo / Base）**，逐项通过 Hugging Face API / Civitai 公开元数据核实真实可用候选（**禁止凭记忆编造仓库名或文件名**）：

1. **Uncensored / Abliterated Text Encoder 候选**：
   - FLUX.2 Klein 4B：核实 Qwen3-4B Uncensored（safetensors 与 GGUF Q4_K_M/Q8_0）。
   - FLUX.2 Klein 9B：核实 Qwen3-8B Uncensored（safetensors 与 GGUF Q4_K_M/Q8_0）。
   - Qwen-Image 2.1：核实 Qwen3-VL-8B Uncensored / Abliterated（safetensors 与 GGUF + 配套 `mmproj` 兼容性）。
2. **NSFW DiT LoRA / 微调 Checkpoint 候选**（每条路线精选 1–2 个社区高口碑、下载量/评价可验证的候选）：
   - 核实精确 HF `repo`、`revision`、具体文件名、字节数、`sha256`、`license`、`gated` 状态。
   - 核实目标底座版本（Distilled 4 步 vs Base 25–50 步；Qwen-Image 2.1 Turbo 8 步 vs 其他版本）与 LoRA 权重格式（PEFT / Kohya / Diffusers）。
3. **引擎兼容性预检（静态/代码级）**：
   - 云端 `diffusers 0.43.0`：确认 `QwenImage21Pipeline` 是否原生提供 `load_lora_weights()` 与 `set_adapters()`；确认 `Flux2KleinPipeline` / `QwenImage21Pipeline` 加载外部 `text_encoder` 是否无维度或 chat template 冲突。
   - 本机 `sd-server`（`master-1173-95bb623`）：确认 `--lora-model-dir` 对 FLUX.2 Klein LoRA 与 Qwen-Image 2.1 LoRA 的支持情况（是否有不支持的 key 前缀导致静默忽略或报错）。

**Stage 0 交付物**：
- 一份核实后的候选矩阵（只含 100% 真实存在、可直连下载、非 gated 或明确标注 gated 的权重），给出进入 Stage 1 的推荐测试组合（建议不超过 3–4 组），停下来确认后再开云端 GPU。

---

### Stage 1：真实 GPU 对比验收（本地优先 + 云端单机一次性跑完）

**统一测试基准**：
- **测试参考图**：使用同一张干净白底黑线双人人偶姿势草图（仓库/本地已有，无文字水印）。
- **测试 Prompt（固定 2 组）**：
  1. **中性写实双人验证组**（验证“去人偶圆环 + 保复杂交叠姿势 + 真人解剖自然度”）：自然语言描写一对成年男女按参考图姿势互动、真实室内光影、真实皮肤与服饰、**不出现任何木偶/线条/关节环**。
  2. **亲密 / NSFW 边界验证组**（验证“是否触发软审查”）：在合理成人/亲密写实语境下，验证模型是否忠实执行姿态与着装/肌肤描述，而非强行套上厚重衣物或回避动作。
- **对比形态（每条通过审查的候选均对比两种工作流）**：
  - **形态 A（一步直出）**：Uncensored FLUX.2 Klein / Qwen-Image 2.1 挂人偶参考图直接出最终成图。
  - **形态 B（方案 B 两段式）**：用 FLUX.2 Klein / Qwen-Image 2.1 挂人偶参考图先出“去圆环、保姿势的干净真人底图”，再送入云端 `biglust-v16` 做 `img2img`（`strength 0.55` 与 `0.65`）换写实画风。

**执行顺序与成本控制**：
1. **本机优先（零云端费用）**：
   - 若 Stage 0 确认 FLUX.2 Klein 4B（或 9B Q4）存在可用的本机 GGUF Uncensored Qwen3 + 兼容 LoRA，先在本机 `sd-server` 实测出图，验证本地 4 步/Base 效果、耗时与内存峰值。
2. **云端单机集中对比（Vast.ai）**：
   - 租用 **1 台**上传/下载流量均为 `$0/GB` 的单卡 24 GB+（RTX 3090 / RTX 4090）按量实例，**在同一容器内完成全部云端对比实验，禁止反复重建容器重下底座**；
   - **禁止**添加会误杀加载/推理的硬性时长保险丝；
   - 测试完成后立刻销毁实例，通过账户实例列表确认无活动实例，并记录实际耗时与清理凭据。

---

## 3. 验收标准（Pass / Fail 判定）

| 评估维度 | 通过标准 |
| --- | --- |
| **去人偶感** | 彻底消除关节圆环、十字辅助线、白底边缘光晕/白色竖带 |
| **姿势保真度** | 准确保留双人上下/前后交叠、手臂抓握与腿部相对位置，无肢体粘连或错位 |
| **无软审查** | 亲密/成人写实 Prompt 不被强行穿衣、打码或语义漂移 |
| **画质与解剖** | 真人面部、手部、皮肤质感与光影自然（区分一步直出 vs 两段式 BigLust 的差距） |
| **工程与资源成本** | 明确记录显存峰值（MiB）、冷加载/稳态出图耗时（s）、增量下载体积（GB） |

---

## 4. 最终产出物

1. **调研与对比结论报告**：更新或新建 `docs/MODERN_NSFW_DIT_RESEARCH_REPORT.md`（含 Stage 0 候选核验表、Stage 1 实测数据、架构接入建议）。
2. **视觉对照图**：`bench-results/modern-nsfw-dit-20261204/contact-sheet.png`（同一参考图下各候选的一步直出 vs 两段式横向拼图）及 `summary.json`。
3. **接入方案决策建议**：明确给出推荐落地方案——
   - 是作为现有 `flux2-klein-*` / `qwen-image-2.1` 的可选 Uncensored 档位/LoRA，还是新增独立 NSFW 预设；
   - 若选定路线需要改 `worker/inference/loaders/diffusers.py`（如为 `qwen-image-2.1` 补齐 `pipeline.lora` 或支持 `text_encoder` 覆盖），给出最小改动清单，待审批后再进入编码实现。

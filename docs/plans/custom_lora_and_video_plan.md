# 自定义模型 / LoRA 卡、AI 读卡器与视频生成产品需求文档（PRD）

> **关联项目**：`nanxfu/aigc-studio`（基于 v0.19.0 架构演进）
>
> **前置文档**：`docs/plans/PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md`、`docs/plans/M4_VIDEO_AND_GAME_ASSET_PLAN.md`、`docs/MODEL_CARD_SPEC.md`
>
> **实测依据**：`docs/archive/reports/LTX25_CLOUD_COST_EXPERIMENT_20261204.md`、`docs/archive/research/LTX25_LOCAL_POC_RESEARCH_20261204.md`
>
> **整理日期**：2026-12-05

## 1. 背景与核心范式转变

> **前置进度（2026-12-06）**：Phase 0（`PROMPT_INTELLIGENCE` L1 闭环）已完成——
> 内置 30,199 条中英词库（1.63 MB）、9 类质检规则、光标联想与一键修复已上线，
> 并预留 `activeLoras` / `mediaMode` 两个动态插槽（`shared/prompt-linter.js` 已实现
> `lora.missing_trigger` / `lora.weight_out_of_range` / `lora.style_conflict` 与
> `video.no_motion` / `video.static_heavy`，Phase 1/2 只需把真实数据接进 Hook）。
>
> **Phase 1 进度（2026-12-06 收官 ✅）**：自定义模型/LoRA 卡 + 三层递进读卡器 + URL 抓卡 + 配方（Recipe）+ L1 深度联动已全部落地——
> - 第 1 层（safetensors 文件头）：`shared/lora-card.js` 识别 SDXL/FLUX/Wan/LTX 架构指纹、网络维度与 `ss_tag_frequency` 训练触发词（原词锁定），导入时底座不符直接拒绝；
> - 第 2 层（SHA-256 哈希反查 & URL 抓卡）：`server/local-gpu/lora-reader.js` 支持 Civitai 哈希反查（带隐私关闭零外发开关）、Civitai/HF/ModelScope 链接解析，HF `.safetensors` 通过 HTTP Range 零全量下载直接读头；
> - 第 3 层（AI 语义读卡）：复用 `server/host-llm.js` 从作者原文/README 提取一句话定位、必选/可选触发词（双重原词锁定防幻觉）、推荐权重与冲突词，未配置 LLM 时静默跳过；
> - 配方（Recipe）与双专家槽：`shared/lora-recipes.js` 与 `server/local-gpu/lora-recipes.js` 原生支持多 LoRA 列表与 Wan 2.2 `{ highNoise, lowNoise }` 双专家槽，提供 `/api/lora-recipes` CRUD 与风格面板一键保存/切换；
> - L1 深度联动：`useStudioForm.js` 透传 `activeLoras` 与 `mediaMode` 激活全部 5 条动态质检规则；`usePromptTags.js` + `TagSuggest.jsx` 将当前挂载 LoRA 的触发词与高频词自动置顶至联想下拉最前方并展示 `LoRA` 徽标。
>
> **Phase 2 进度（2026-12-06 收官 ✅）**：Shot Studio 视频工作台交互骨架 + 商业 API 闭环已全部落地——Stage「转视频」一键锁首帧、多模态 VLM「图转影（`mode: 'i2v'`）」翻译层、视频 L1 运镜/动作/节奏词典与 `video.static_heavy` 一键精简、底部 Shot Strip 接力条（从尾帧续写 Extend + 连续预览 + 调序 + `POST /api/video/concat` FFmpeg 无损拼接导出）。
>
> **Phase 3 进度（2026-12-06 核心底座落地 ✅）**：零 ComfyUI 轻量原生视频核心底座已落地——`worker/inference/quant_accel.py`（MagCache 前 20% 步动作锁定、CFG=1 蒸馏 NAG、LTX FFN Chunking、RTX 5090 NVFP4 能力位）、`worker/inference/video_native.py`（GGUF Runtime LoRA Hook、Wan 2.2 双专家三档分阶段路由、LTX 隐私/NSFW 离线文本路由、2 MB Conditioning 磁盘缓存）、`server/providers/vast-host-selector.js`（`video-wan22` 24G/64G/500Mbps 硬筛选与 5090/48G 性价比推荐）及 `shared/offline-batch.js`（离线批量排单预编码规划与 4 分钟空闲自动停机看门狗）。

### 1.1 问题复盘

1. **固定模型组合效率低、追不上社区**：此前在解决 NSFW 与垂直画风时，曾引入 ControlNet（当时 `LIMITS.controlEnabled = false`，目前已恢复启用），未开放自定义 LoRA，而是试图让 AI 从固定模型搭配中选择方案。实际运行中 AI 盲选效率低、命中率差，且无法覆盖社区快速迭代的垂直底座与 LoRA。

2. **裸开放 LoRA 上手门槛高**：直接像传统 WebUI 那样只给一个 LoRA 文件列表，用户仍需自己记触发词、权重区间、兼容底座与采样器配置，违背 `aigc-studio`「开箱即用、低认知负担」的产品原则。

3. **视频能力尚停留在基础 API 链路**：目前已完成硅基流动商业视频 API 适配（`server/video-api.js`）与首尾帧抽帧回流版本树（`web/logic/video.js`），但缺少面向创作者的完整视频交互闭环、视频 LoRA 体系与可落地的云卡成本策略。

### 1.2 核心转变方向与架构红线

* **生图与视频共用「开放自定义模型/LoRA 卡 + AI 读卡器 + 常用配方」体系**：把 AI 的角色从「替用户硬选固定模型」转为「读懂模型介绍卡、自动提取配置与有效词、辅助配菜与排雷」。

* **视频定位为「单镜头生成 + 多镜头接力台（Shot Studio）」**：不做重型多轨非线性剪辑软件，围绕「出好图 → 图转影（I2V）→ 首尾帧接力 → 挑镜头拼片导出」打通轻量创作闭环。

* **双轨算力互补**：商业 API 解决零冷启动随手试片；高性价比云卡（4090+ / 高下行带宽 / 量化 + 分阶段混挂）解决自定义 LoRA、NSFW 无审查与批量抽卡。

* **架构红线——零 ComfyUI 依赖，保持轻量高性能**：**不引入庞大的 ComfyUI 运行时或易碎的 `custom_nodes` 容器栈**。所有社区验证有效的能力（GGUF/FP8 量化、SageAttention、MagCache、FFN Chunking、NAG、Conditioning 预编码与动态 LoRA 注入）均按需以最小原生依赖（`diffusers`、`gguf`、`torchao`、`sageattention` 等）直接集成进 `aigc-studio` 自研 Python Worker（沿用 `cu124` + 无 `nvcc` 瘦身镜像基线）。

## 2. 模块一：自定义模型 / LoRA 卡与 AI 读卡器

### 2.1 导入与三层递进读卡机制

支持两种导入入口：**本地 `.safetensors` 文件拖入**、**粘贴 Civitai / HuggingFace / ModelScope 链接**。借鉴社区标杆 `ComfyUI-Lora-Manager` 的工程实践，将读卡拆为三层并落盘为同目录 Sidecar JSON 永久缓存：

| 层级 | 信息来源 | 算力消耗 | 提取内容 | 核心作用 |
| :--- | :--- | :--- | :--- | :--- |
| **1. 确定性文件头层** | `.safetensors` Header 元数据 | 0 算力（本地瞬时） | `ss_tag_frequency`、`ss_base_model_version`、`ss_network_dim`、tensor key 前缀指纹 | **架构防错配**（精确识别 SDXL / FLUX / Wan / LTX，杜绝跨底座混挂炸图）；提取原生高频训练词 |
| **2. SHA-256 哈希反查层** | Civitai / HF / ModelScope 元数据接口 | 0 算力（轻量网络请求） | 官方触发词、预览图、底座版本、作者原文介绍、示例参数 | **消灭「三无裸文件」死角**：即便本地文件被改名或清掉了 Header 元数据，凭 SHA-256 仍可自动拉回完整卡片信息 |
| **3. AI 语义读卡层** | 介绍卡原文、README、示例图参数 | 外部 LLM 或本地规则兜底 | 必选/可选触发词（**原词锁定**）、推荐权重区间（如 `0.6–0.9`）、推荐采样器/CFG、强响应词、冲突词、一句话定位 | 把散乱的社区说明转为结构化能力卡，直接驱动前端 UI 与提示词质检 |

> **触发词原词锁定原则**：微调 LoRA 的触发词与 NSFW 细分动作词往往在文本编码器中没有通用近义词对应，AI 读卡器提取后必须**原样锁定**，禁止润色 LLM 擅自改写成近义词。

### 2.2 数据结构要点（兼容图片单文件与视频双专家）

* **单/双权重槽设计**：除普通 `single` 单文件 LoRA 外，原生支持 `{ highNoise, lowNoise }` 双权重槽，直接兼容 **Wan 2.2 A14B MoE** 社区常见的成对 LoRA（动作/NSFW 概念 LoRA 与加速 LoRA 均常按 High/Low 成对发布）。

* **字段对齐现有资产体系**：沿用 `models/<id>/spec.json` 的 `family`、`licenseKind`、`providers` 能力约束，自定义卡支持标记兼容底座家族、默认权重范围、内容分级（`sfw` / `nsfw`）、SHA-256 哈希与来源类型（`local` 本地文件 / `remote` 远端 URL）。

### 2.3 「配方（Recipe / Stack）」抽象

允许用户将常用搭配打包为一张可一键切换的**自定义配方卡**（与内置模型卡并列或分栏展示）：

* 组成：`底座模型 + 1~N 个 LoRA（含各自权重与挂载阶段） + 默认采样器/CFG/步数 + 固定正负向质量前后缀`。

* 价值：解决「不同风格配不同 LoRA」的重复操作痛点，切风格退化为一次点击。

### 2.4 与 `PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN` 的深度联动

以「**官方底座预制 L3 管大盘 + 自定义 LoRA 读卡管专属词**」的互补架构，将自定义 LoRA 能力卡动态接入 L1 提示词引擎：

1. **L1 联想置顶与响应强弱胶囊**：
   * 挂载某个 LoRA 后，其触发词与 `ss_tag_frequency` 高频词自动置顶至输入框联想下拉最前方，附带 LoRA 徽标，支持点击胶囊一键插入。
   * 输入框下方的 Tag 胶囊按「底座 L3 亲和度 + LoRA 能力卡」展示状态强弱：**绿色**（强响应 / 命中 LoRA 触发词）、**灰色**（通用常规）、**黄色虚线**（当前模型响应极弱或风格错配，悬停可一键替换等效强词）。
2. **L1 Linter 新增 3 条动态规则与 `promptStyle` 隔离**（接入 `shared/prompt-linter.js`）：
   * `lora.missing_trigger`（warning）：挂载了带必选触发词的 LoRA 但 Prompt 未包含 → 一键补全。
   * `lora.weight_out_of_range`（info/warning）：当前权重超出能力卡建议区间（易过拟合或烧图）→ 一键重置为推荐值。
   * `lora.style_conflict`（warning）：当前 Prompt 含有与该 LoRA 冲突的风格标签 → 提示并支持移除。
   * **`promptStyle` 规则隔离**：在 `natural` 自然语言模型（FLUX / Qwen / Wan 2.2 / LTX-2.5）下自动关闭 `tag.typo` 与 `tag.alias` 检查，避免英文长句触发满屏误报；仅在 `danbooru` 系（SDXL / Illustrious / Anima）启用别名归一化。
3. **底座不匹配硬拦截**：切换底座模型时，不兼容的 LoRA 自动置灰/标记失效，提交前明确拦截，不静默丢弃。
4. **远期可选扩展（以图反推标签）**：复用项目已有的 `onnxruntime-web`，后续可按需接入 **Camie Tagger v2（ONNX，覆盖 70,527 个 Danbooru 标签）**，实现「拖入参考图 → 本地秒抽标准标签 → 进入 L1 质检与模型亲和重排」。

### 2.5 多算力分发与隐私边界

* **远端直拉源（HF / Civitai URL）**：各云端 Worker（Colab / Salad / Private Worker）按需直拉并按哈希缓存。

* **本机私有文件（`local`）**：默认仅在 `local-gpu` 可用；切到私有 Worker / 持久盘云卡时支持按 SHA-256 增量同步上传；切到不支持的算力（如商业 API）时在 UI 明确灰显原因。

* **NSFW 隐私体验**：支持工作区级「内容模糊 / 隐私模式」开关；本地导入与读卡严守零外部图床上传原则（隐私模式下关闭自动哈希外发查询，由用户手动确认）。

## 3. 模块二：视频生成产品定位与核心交互（Shot Studio）

### 3.1 产品边界

* **定位**：单镜头生成与多镜头接力台（Shot Studio）。

* **不做**：多轨非线性剪辑时间轴、音频轨道混音、关键帧动画曲线（避免前端复杂度失控）。

### 3.2 核心交互链路

1. **以「图生视频（I2V）」为第一入口**：
   * 在图片 Stage 动作坞新增 **「转视频（Animate）」**，点击后当前成品图自动锁入**首帧槽**，左栏平滑切入视频参数上下文。
   * 支持从画廊或版本树拖入第二张图作为**尾帧槽（Keyframes）**，用于控制镜头终点姿态与转场（已由 `MiniMax-H3` 验证闭环）。
   * 保留独立 T2V 入口，服务纯文字起稿场景。

2. **视频 LoRA 三层交互拆解**（避免所有 LoRA 堆在一个下拉框）：
   * **加速/蒸馏 LoRA**：隐式绑定至「⚡ 极速试错 / ⚖️ 动效均衡 / ✨ 纯原版精出」挡位开关，不暴露给普通用户手配。
   * **运镜与动效 LoRA**：推镜、环绕、手持微晃、慢动作等控制类 LoRA 以可视化标签/微动效胶囊呈现，点选即挂并自动注入触发词。
   * **画风 / 角色 / 专项动作（含 NSFW）LoRA**：复用模块一的自定义 LoRA 槽、读卡器与配方体系。

3. **「图转影」多模态 VLM 提示词翻译层**：
   * 从图片点「转视频」时，**不直接照搬原图的静态 Danbooru 标签**（在 I2V 中重复描述静态外观反而抑制运动、引发画面僵硬）。
   * **直接复用已接入的 12 家外部 LLM/VLM 服务商（如 Qwen3-VL / Gemini 等）**：把首帧图片 + 用户一句话动作意图交给 VLM，只输出「接下来发生的动作、运镜方向、节奏与环境反馈」，零本地 5 GB Prompt Enhancer 显存负担。
   * 在 L1 词库中扩充 `camera / motion / pacing` 视频专属维度；L1 Linter 在 I2V 模式下执行**结构预检**——检测到静态外貌/画质词占比过高且缺少动作/运镜词时，给出「预计画面动效偏弱」提示并提供一键精简。

4. **镜头接力条（Shot Strip）**：
   * 基于现有 `web/logic/video.js` 的抽尾帧逻辑，在视频播放器下方提供 **「从尾帧续写下一段（Extend）」**：自动静默抽尾帧作下段首帧，继承配方与画幅，用户只需修改下一段动作词。
   * 同一版本树分支下接力生成的多段视频在底部排成横向分镜条，支持**连续预览、单段重抽、拖拽调序、一键 FFmpeg 无损拼接导出完整 MP4**。

5. **两阶段抽卡与透明账单**：
   * 支持低分辨率/极速档（如 LTX-2.5 Q4 或 Wan 2.2 全蒸馏 480p）快速验动效，满意后锁首尾帧与 Prompt 切高精度档位或商业 API 出成片。
   * 生成按钮旁直白展示：`当前算力轨道 · 预计耗时 · 预估单次费用（API）或显存/租时参考（云卡）`。

## 4. 模块三：算力选型、社区优化技术栈与 NSFW LoRA 保障

### 4.1 成本实测与盈亏平衡分析

基于 `LTX25_CLOUD_COST_EXPERIMENT_20261204.md` 实测数据与 Wan 2.2 RTX 4090（24GB）社区基准：

| 方案 | 单条 5 秒耗时 | 纯推理单条成本 | 跑 10 条（含冷启动与少量空转）总价 | 最佳适用场景 |
| :--- | :--- | :--- | :--- | :--- |
| **商业 API（硅基流动 MiniMax-H3）** | ~1–2 分钟（0 冷启动） | ¥1.5–¥2.1（\$0.21–\$0.29） | ¥15–¥21 | 偶尔生 1~2 条、零等待、无自定义 LoRA/NSFW 需求 |
| **租 4090 跑 Wan 2.2（4 步全蒸馏）** | ~60–90 秒 | ¥0.04–¥0.08 | ¥1.0–¥1.5 | 批量快速试错、测构图与首尾帧 |
| **租 4090 跑 Wan 2.2（分阶段混挂 + MagCache）** | ~1.5–2.5 分钟 | ¥0.07–¥0.14 | ¥1.3–¥2.2 | **NSFW / 大幅度动作主力**（动作自然不僵） |
| **租 3090/4090 跑 LTX-2.5 Q4 UD（实测）** | ~42–68 秒（热推） | ¥0.01–¥0.06 | ¥0.7–¥1.0 | 极速动效预览、有声短片批量抽卡 |
| **租 4090 跑 Wan 2.2（纯原版 + MagCache）** | ~3–5 分钟 | ¥0.16–¥0.28 | ¥2.5–¥3.8 | 追求零蒸馏干扰的高质量成片与复杂 NSFW 动作 |

> **核心结论**：租卡单条推理比商业 API 便宜 10~50 倍，真正的成本黑洞是**冷启动下载时间 + 想提示词时的空转时间**。

### 4.2 轻量原生优化技术栈（文本编码器 + 视频主干）

全部采用轻量 Python 依赖直连 `aigc-studio` Worker，**不依赖 ComfyUI**：

#### A. 文本编码器优化
1. **深度量化减体积与显存**：
   * **Wan 2.2（UMT5-XXL）**：默认采用 **GGUF `Q4_K_M`（3.5 GB，占 ~4.5 GB 内存/显存）** 或 **FP8（6.3 GB）**，相比原版 FP16（11 GB+）体积砍半以上且语义几乎无损。
   * **LTX-2.5（Gemma 4 12B）**：离线模式采用量化 GGUF（如 `IQ4_XS` / `Q4_K_M` 压至 ~6.6–10.6 GB）；SFW/非隐私场景可选用 Lightricks 官方免费云端文本编码 API（亚秒级、0 下载、0 显存）。
2. **单机批量预编码 + Conditioning 缓存复用**：
   * 同一批次队列开机后，Worker 先一次性加载量化文本端，将全部待跑 Prompt 编码为仅 **~2 MB** 的 conditioning 缓存文件落盘，随即**彻底卸载文本编码器释放显存与内存**，后续只留视频 DiT 常驻连续出片。
   * 同 Prompt 换 Seed、调 LoRA 权重或微调首尾帧多轮抽卡时，直接复用 2 MB 缓存，零编码耗时。
3. **NAG（Normalized Attention Guidance）**：
   * 在 `CFG = 1.0` 的蒸馏加速阶段引入 NAG，不增加前向次数即可恢复负向提示词控制，压制肢体畸形与画面崩坏。

#### B. 视频主干与算子优化
1. **模型与量化选型分级**：
   * **Wan 2.2 A14B MoE**：主力采用 **GGUF `Q4_K_M` / `Q5_K_M`**（双专家合计 ~16–20 GB）或 **FP8 Scaled**，配合 UMT5 `Q4_K_M`（3.5 GB）+ VAE，整套下载压在 **20–24 GB**。
   * **LTX-2.5**：云卡主力固定使用 **Q4 UD Distilled（14.0 GB**，加 VAE/上采样器共 16.8 GB，已实测）；**Q2 UD（9.5 GB）** 因画质下降明显（LPIPS 0.416 vs Q4 0.320），仅作本机低显存探索，不作云卡默认档。
   * **RTX 5090 远期预留**：预留 **NVFP4 + 稀疏注意力** 能力位（检测到 Blackwell 硬件时按需解锁，4090/3090 仍走 FP8/GGUF）。
2. **零损算子与显存峰值保护（默认全开）**：
   * **SageAttention（8-bit 量化注意力）**：在 `sm_80+`（3090/4090/5090）以预编译 wheel 启用，端到端提速 15%~40%；环境不支持时静默回退 PyTorch SDPA。
   * **LTX FFN Chunking**：对 LTX 前馈层启用 `ffn_chunks=8~16` 分块计算，将高分辨率/长帧峰值显存压至 1/8。
   * **Block Swap / 逐层 Offload + VAE Tiling**：保障 24GB 4090 稳定运行 720p 与双专家切换不 OOM。
3. **MagCache 步间特征缓存（专攻原版多步提速）**：
   * 在原版多步阶段启用 **MagCache**（只需单样本校准，比 TeaCache 更稳），可实现 **1.5×–2.5×** 加速。
   * **安全门控铁律**：4 步蒸馏阶段**自动禁用 MagCache**，避免步数过少叠加跳步导致糊帧。

### 4.3 NSFW LoRA 兼容性与效果专项保障（核心风险对策）

针对「量化 + 步间缓存 + 蒸馏混挂会不会导致 NSFW LoRA 失效、冲突或动作僵硬」的核心担忧，在架构层定死 4 条工程保障：

1. **量化底座上的动态 LoRA 注入（无需 ComfyUI）**：
   * GGUF 量化权重无法直接静态融合（static fuse）LoRA，在自研 Python Worker 中对线性层统一采用 **运行时低秩旁路累加（Runtime LoRA Hook：`x @ W_dequant + scale * (x @ A @ B)`）**。
   * 优势：不破坏 GGUF 显存优势、支持多 LoRA 热插拔与独立权重滑块调节、不依赖 ComfyUI 节点栈；FP8 Scaled 路径则按 BF16 精度动态注入。
2. **Wan 2.2 双专家 MoE 的 NSFW LoRA 路由与防僵硬策略**：
   * 社区 Wan 2.2 NSFW 动作 LoRA 大多成对发布（**High-Noise 管肢体交互、体位结构与动作幅度**；**Low-Noise 管皮肤质感与局部细节**）。
   * **⚡ 极速试错档**：High + Low 全挂 LightX2V 蒸馏（4~6 步），仅用于快速看构图，UI 明确标注「可能压低动作幅度」。
   * **⚖️ 动效/NSFW 主力档（Split-Phase 混挂）**：**High-Noise 阶段绝不挂加速蒸馏 LoRA**，只挂用户的 High-Noise NSFW LoRA 跑原版多步（8~12 步，CFG 3.5~5.0）+ 保守 MagCache，完整保住动作幅度与自然度；**Low-Noise 阶段**叠加 Low-Noise NSFW LoRA 与可选的 Low-Noise 蒸馏 LoRA（3~4 步 + NAG）快速收尾。
   * **✨ 纯原版 + MagCache 兜底档**：如果某些强风格/高权重 NSFW LoRA 在 Low-Noise 阶段与蒸馏 LoRA 产生细节打架，提供一键关闭蒸馏、退回「High + Low 全原版 + MagCache」（约 3~5 分钟）的干净通道。
3. **MagCache 动作幅度保护**：
   * 当任务挂载了动作/NSFW 类 LoRA 时，自动收紧 MagCache 残差容差阈值，并强制锁定**前 20% 关键动作去噪步不跳步**，防止跳步吞掉关键肢体位移。
4. **NSFW 隐私与文本端安全路由**：
   * 只要当前工作区开启隐私模式或挂载了标记为 `nsfw` 的模型/LoRA，**自动禁止调用 LTX 官方免费 API 文本编码**（防止 Prompt 外发或触发服务端审核拦截），无缝切回离线量化文本端 + 本地/云卡预编码缓存。

### 4.4 云卡机房筛选硬门槛与离线批量排单

1. **显卡与内存绑定筛选**：
   * 基线为 **RTX 4090（24GB）**，且必须绑定 **系统内存 ≥ 64GB**（防止 Wan 2.2 双专家 offload 时因内存交换拖慢 20~40 秒/条）。
   * 算力选择器支持识别 **RTX 5090（32GB）** / **L40S / A6000 Ada（48GB）**：当小时单价不高于 4090 的 1.5 倍时自动标为「高性价比推荐」。
2. **网络带宽与持久化策略**：
   * 无持久卷竞价机（Vast.ai / SaladCloud）：硬性过滤 **`inet_down >= 500 Mbps`（优选 ≥ 1 Gbps）**，Worker 默认启用 8 路分片断点续传（将 17–24 GB 下载压进 5 分钟内）。
   * 高频视频创作优先推荐**持久化网盘**（RunPod Network Volume / AutoDL 数据盘 / 私有固定机）：底座与自定义 LoRA 只下一次，后续开机 30~60 秒热就绪。
3. **「离线排单 → 一键开机批量跑 → 空闲自动停机」工作流**：
   * 允许用户在未租卡状态下，利用本地 L1 提示词引擎与本地作品库排好多个视频任务（首尾帧 + 动作词 + LoRA 配方）进入 `JobQueue`。
   * 点击「启动云卡并执行队列」后，Worker 先集中预编码全部 Prompt 落盘 2 MB 缓存、卸载文本端、再连续跑完整个队列；空闲超过阈值（3–5 分钟）自动关机，把空转费压到接近零。

## 5. 分阶段实施路线与前置依赖顺序

为避免被离线小模型工程拖慢核心功能上线，建议按以下交错顺序推进：

| 阶段 | 核心交付 | 目标验收 |
| :--- | :--- | :--- |
| **进展（2026-12-06）** | Phase 0 ✅ 全部落地；Phase 1 ✅ 全部落地；Phase 2 ✅ 全部落地；Phase 3 ✅ 核心架构落地（GGUF Runtime LoRA Hook + Wan 2.2 双专家分阶段路由 + MagCache/NAG/FFN Chunking/5090 NVFP4 能力位 + LTX 隐私文本路由 + 2 MB Conditioning 缓存 + Vast.ai 24G/64G/500Mbps 硬筛选与 5090/48G 性价比推荐 + 离线批量排单与空闲自动停机看门狗） | 全阶段核心底座、契约、UI 与离线单测闭环完成；后续按实际真机云卡压测继续微调参数与 UI 体验 |
| **Phase 0（强前置）：`PROMPT_INTELLIGENCE` L1 闭环** | 精校 Top 2,000 中文译名的 `tag-lexicon.v1.json.gz`、`shared/prompt-linter.js`（含 `promptStyle` 规则隔离）、前端联想与质检条，并预留 `activeLoras` 与 `mediaMode` 两个动态插槽 | 离线输入中文 5ms 内出标准 Tag；`natural` 模型写长句零误报；为后续 LoRA 与视频插件做好接口承接 |
| **Phase 1：自定义模型/LoRA 卡 + 三层读卡器（图片先跑通）** | `.safetensors` 文件头解析 + 架构指纹校验；SHA-256 哈希反查 Civitai/HF/ModelScope + Sidecar JSON 持久化；AI 语义读卡（触发词原词锁定）；配方（Recipe）保存；接入 L1 触发词置顶、响应胶囊与 3 条动态质检规则 | 拖入改名裸 LoRA 或贴链接 10 秒内生成能力卡；跨底座误挂 100% 拦截；挂 LoRA 忘写触发词可一键修复 |
| **Phase 2：视频工作台交互骨架 + 商业 API 闭环** | Stage「转视频」入口、首尾帧槽、多模态 VLM「图转影」提示词翻译层、视频 L1 运镜/动作词典与静态词结构预检、底部镜头接力条（Extend + 连续预览 + 无损拼接导出） | 选任意图片 2 步内发出 I2V；支持从尾帧一键续写 2~3 段并拼出完整 MP4 |
| **Phase 3：轻量原生视频 Worker（Wan 2.2 / LTX-2.5）+ NSFW LoRA 与离线排单** | 零 ComfyUI 轻量 Worker；GGUF Runtime LoRA Hook + Wan 2.2 双专家 LoRA 槽；SageAttention + MagCache + NAG + 批量 2 MB Conditioning 缓存；24GB/64GB/500Mbps+ 选机过滤与自动停机 | 4090 跑通 Wan 2.2 动效/NSFW 主力档（~2 分钟/条）且双槽 NSFW LoRA 正常生效不僵硬；支持 5+ 任务离线排单无人值守跑完自动释放 |
| **独立支线（不阻塞主线）：`PROMPT_INTELLIGENCE` L3 / L2** | **L3 探针**：修正为「全图均值 + 空间 Top-5% 局部峰值位移」双指标，支持冻结编码器模型跳过阶段 2；**L2-A**：语料补充二次元/NSFW 俗称黑话与 `query:/passage:` 前缀；**L2-B（`TIPO-200M`）**：因需引入 `llama.cpp` 运行时且仅覆盖静态 Danbooru，降级为可选插件择机推进 | 不拖慢 Phase 0–3 主线；弱机（≤8GB 内存）支持按需卸载与已配 API Key 自动跳过 L2-B 下载 |

### 5.1 Phase 1 交付明细（2026-12-06 收官 ✅）

| 交付 | 路径 | 说明 |
| :--- | :--- | :--- |
| 第 1 层读卡 & 合并 | `shared/lora-card.js` | 张量前缀 + `ss_network_module` 推断底座；读 `ss_network_dim` / `alpha`、`ss_tag_frequency`；URL 解析、Civitai 映射、`mergeLoraCard` 三层合并（双重**原词锁定**防 LLM 幻觉）、`styleLoraToActiveLoras` 与 `pinLoraSuggestions` |
| 第 2/3 层读卡器 | `server/local-gpu/lora-reader.js` | `lookupLoraByHash`（Civitai SHA-256 反查，隐私模式 `allowRemoteLookup=false` 零外发）；`readRemoteSafetensorsHeader`（HF HTTP Range 零全量下载读头）；`enrichLoraCardWithLlm`（复用 `host-llm.js`，未配置静默跳过）；`inspectLoraUrl` |
| 导入与卡片库 | `server/local-gpu/loras.js`、`worker/inference/loaders/diffusers.py` | 底座与文件头冲突硬拦截；三层读卡落盘 `${id}.json` sidecar + `cards.json` 卡片库持久化（`listCards/saveCard/deleteCard/importFromUrl`）；白名单 HTTPS 直链（Civitai / HF / ModelScope）支持本机 GPU 与云端 Worker（Vast/Colab/Salad/Private）全链路直拉缓存与热切换 |
| 配方 & 双专家槽 | `shared/lora-recipes.js`、`server/local-gpu/lora-recipes.js` | 兼容 `single` 与 Wan 2.2 `{ highNoise, lowNoise }` 双专家槽，`<appData>/lora-recipes.json` 原子持久化 |
| 契约与路由 | `shared/contract.js`、`server/routes/local-gpu.js`、`docs/SPEC.md` | 新增 `GET /api/local-gpu/loras`、`POST/DELETE /api/local-gpu/loras/cards`、`POST /api/local-gpu/loras/import-url`、`POST /api/local-gpu/loras/inspect` 与 `GET/POST/DELETE /api/lora-recipes` |
| 前端与 L1 联动 | `web/studio/rail/StyleSection.jsx`、`ModelCardOption.jsx`、`TagSuggest.jsx`、`useStudioForm.js`、`usePromptTags.js` | 我的 LoRA 卡片库、链接一键读卡、模型选择器 `LoRA` 能力标签、按家族兼容与跨家族一键切换适配底座、切模型自动清理不兼容 LoRA、精确冲突原因拆分；`activeLoras`/`mediaMode` 透传激活 L1 动态质检与触发词置顶 |
| 测试 | `test/check-lora-card.mjs`（13）、`test/lora-loop.mjs` | 三层读卡、原词锁定、隐私零外发、HF Range 读头、L1 联动与置顶、配方/双专家槽 CRUD |

### 5.2 Phase 2 交付明细（2026-12-06 收官 ✅）

| 交付 | 路径 | 说明 |
| :--- | :--- | :--- |
| 视频 L1 词典与静态词精简 | `shared/video-prompt.js`、`shared/prompt-linter.js` | `camera / motion / pacing` 视频专属中英词典；`stripStaticTermsForI2v`；修复 `natural` 模型下 `video.no_motion` 漏报；为 `video.static_heavy` 提供一键精简 `fix` |
| 多模态 VLM 图转影 | `server/host-llm.js`、`server/llm/service.js`、`server/enhance.js`、`server/routes/prompts.js` | 放行 `pi-ai` 多模态 `image` 块（非视觉模型静默降级）；`POST /api/enhance` 新增 `mode: 'i2v'`，结合首尾帧 + 动作意图仅输出动作/运镜/节奏，未配 LLM 走本地兜底 |
| FFmpeg 无损拼接导出 | `server/video-concat.js`、`server/routes/video.js`、`shared/contract.js`、`docs/SPEC.md` | 新增 `POST /api/video/concat`：优先 `-c copy` 无损拼接，流参数不一致自动降级 `libx264+aac` 重编码并归档为工作区视频作品 |
| Stage 转视频 & Shot Strip | `web/studio/stage/ImageDock.jsx`、`ShotStrip.jsx`、`Stage.jsx`、`web/logic/shotStrip.js`、`useStudioReferenceActions.ts`、`useStudioNavigation.ts` | 图片舞台「转视频」一键锁首帧并清空静态词；视频下方「从尾帧续写（Extend）」+ 横向接力条（连续预览、调序、单段重抽、FFmpeg 无损拼接导出） |
| 左栏图转影 & 运镜胶囊 | `web/studio/hooks/usePromptRefine.js`、`usePromptTags.js`、`PromptSection.jsx`、`Rail.jsx` | 首帧锁定时显示「图转影」按钮；视频模式快捷运镜/动效胶囊 + L1 视频词典联想 + 页脚单次预估费用摘要 |
| 测试 | `test/check-shot-studio.mjs`（8） | 覆盖视频 L1 词典、静态词一键精简、VLM 多模态 `image` 块透传与兜底、Shot Strip 逻辑、FFmpeg 拼接与降级 |

### 5.3 Phase 3 交付明细（2026-12-06 核心底座落地 ✅）

| 交付 | 路径 | 说明 |
| :--- | :--- | :--- |
| 硬件门控与算子规划 | `worker/inference/quant_accel.py` | 新增 `magcache`（挂载动作/NSFW LoRA 锁定前 20% 步、收紧阈值至 0.12，4 步蒸馏强禁用）、`CFG=1` 蒸馏自动启用 `nag_enabled`、LTX 低显存 `ffn_chunks=8`、RTX 5090 `sm_100` `nvfp4_ready` 能力位 |
| 轻量原生视频核心（零 ComfyUI） | `worker/inference/video_native.py` | `RuntimeLoraHook`（GGUF 量化底座运行时低秩旁路累加与动态滑块调权）；`resolve_wan22_split_phase`（极速 / 动效与 NSFW 主力 Split-Phase / 纯原版三档，High-Noise 绝不挂蒸馏）；`resolve_ltx_text_encoder_route`（隐私/NSFW 强制离线 GGUF）；`ConditioningCache`（~2 MB 磁盘预编码缓存） |
| Vast.ai 视频选机深化 | `server/providers/vast-host-selector.js` | 新增 `video-wan22` 画像（24GB VRAM + ≥64GB RAM + ≥500Mbps 硬门槛）；`checkHardGates` 增加 `bandwidth_insufficient`、`egress_cost_trap`（上行流量费熔断 `>$0.02/GB`）与 `pcie_too_slow`（Offload 画像拦截 `<6 GB/s` 矿机延长线）；`estimateOfferSession` 增加 8500 Mbps 有效下载物理封顶与 `effectiveWorkUnitCost`（跑完即停单位算力成本，`sm_89+` FP8 加权）；`isHighValueVideoGpu` 自动标出高性价比 RTX 5090 / L40S / A6000 Ada |
| 离线批量排单与自动停机 | `shared/offline-batch.js` | `planOfflineBatch`（按模型/Prompt 去重一次性预编码清单 + NSFW 离线文本端判定 + Wan 2.2 画像提升）；`createIdleAutoStopWatchdog`（默认 4 分钟空闲自动触发停机释放云卡） |
| 测试 | `test/worker/test_video_native.py`（7）、`test/check-phase3-cloud-video.mjs`（4） | 全量覆盖零重库离线 Python 单测、Ruff/ty 静态校验、Vast.ai 硬门槛与性价比推荐、批量排单与看门狗状态机 |

## 6. 关键决策落地结论

1. **Phase 1 与 Phase 2 节奏**：✅ 已按顺序逐阶段落地并收官（Phase 0 → Phase 1 → Phase 2 → Phase 3 核心底座）。

2. **自定义 LoRA 卡片首期来源**：✅ 已同时落地本地 `.safetensors` 拖入读头 + SHA-256 哈希反查与 Civitai / HF / ModelScope URL 一键抓卡（HF 支持 Range 零全量读头）。

3. **首期租卡 Provider 聚焦**：✅ 首期已深化 **Vast.ai** 视频选机硬门槛（`video-wan22` 24GB VRAM / ≥64GB RAM / ≥500Mbps 硬过滤 + RTX 5090 / L40S / A6000 Ada 1.5× 性价比推荐）；RunPod / AutoDL 持久盘可在后续按实际使用频次平滑扩展。

## 7. 调研参考资料

* **自定义 LoRA 卡、哈希反查与配方管理**：[willmiao/ComfyUI-Lora-Manager (GitHub)](https://github.com/willmiao/ComfyUI-Lora-Manager) · [ComfyUI LoRA Manager, Folders & Metadata Guide (Numonic)](https://www.numonic.ai/blog/managing-lora-files-comfyui)
* **离线提示词扩写与以图反推标签**：[TIPO: Text to Image with Text Presampling (arXiv / ICLR 2026)](https://arxiv.org/html/2411.08127v6) · [TIPO ICLR 2026 Paper](https://proceedings.iclr.cc/paper_files/paper/2026/file/d611d06e3207330555fbc10810e70163-Paper-Conference.pdf) · [Camie Tagger v2 (Hugging Face / ONNX)](https://huggingface.co/Camais03/camie-tagger)
* **Wan 2.2 官方仓库与低显存卸载**：[Wan-Video/Wan2.2 (GitHub)](https://github.com/Wan-Video/Wan2.2)
* **Wan 2.2 文本编码器量化（UMT5-XXL）**：[wangkanai/wan22-qx-encoders-gguf (GGUF Q3–Q8)](https://huggingface.co/wangkanai/wan22-qx-encoders-gguf) · [wangkanai/wan22-fp8-encoders (FP8 6.3GB)](https://huggingface.co/wangkanai/wan22-fp8-encoders)
* **Wan 2.2 主干 GGUF 速度与显存实测**：[Wan 2.2 GGUF Guide (2026)](https://wan27.org/blog/wan-2-2-gguf-guide) · [Lyceum Cloud GPU VRAM & Cost](https://lyceum.technology/magazine/running-wan-2-2-on-cloud-gpu-vram/)
* **Wan 2.2 蒸馏慢动作/僵硬问题与分阶段混挂实测**：[LightX2V Wan2.2-Lightning Slow Motion Discussion](https://huggingface.co/lightx2v/Wan2.2-Lightning/discussions/26) · [Reddit Wan 2.2 High/Low Split-Phase 实测](https://www.reddit.com/r/StableDiffusion/comments/1mfzvl5/debate_best_wan_22_t2v_settings_steps_sampler_cfg/) · [Wan 2.2 双阶段工作流说明](https://comfy.org/hub/workflows/wan-2-2-14b-fun-camera-control-9dac2dae8bfc/)
* **Wan 2.2 算子与缓存加速（SageAttention / MagCache / NVFP4 / NAG）**：[ModelTC/LightX2V (GitHub)](https://github.com/modeltc/lightx2v) · [MagCache 项目页](https://zehong-ma.github.io/MagCache/) · [MagCache Wan 2.2 支持与提速实测](https://github.com/Zehong-Ma/MagCache/issues/19) · [Voltage Park Wan 2.2 3.1× 提速实测](https://voltagepark.com/blog/accelerating-wan2-2-from-4-67s-to-1-5s-per-denoising-step-through-targeted-optimizations) · [How to Make WAN 2.2 Faster (MagCache 与蒸馏互斥说明)](https://aiidelist.com/blog/how-to-make-wan-2-2-video-generation-faster) · [AInVFX MagCache + NAG 实测](https://www.youtube.com/watch?v=YGTUQw9ff4E)
* **LTX-2 / LTX-2.5 量化、FFN Chunking 与免费 API 编码**：[LTX-2.5 官方工作流文档](https://docs.comfy.org/ja/tutorials/video/ltx/ltx-2-5) · [LTX-2 16GB 显存优化与 Gemma GGUF / FFN Chunking 实测](https://note.com/moral_pony5099/n/nae66a6391b3f?hl=en) · [ComfyUI-GGUF-Loader (LTX-2.5 架构支持)](https://github.com/ChrisColeTech/ComfyUI-GGUF-Loader)

# 提示词编辑器 UX 升级与生成前后生效度评估规划方案

> 关联文档：[`PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md`](./PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md) · [`docs/DESIGN.md`](../DESIGN.md) · [`docs/PRODUCT.md`](../PRODUCT.md)
> 适用范围：AIGC Studio 桌面工作台（创作左栏 `PromptSection`、助手 `ChatComposer`、宿主 `server/prompt-engine/`、Diffusers GPU Worker 与成图检视画布）
> 状态：M1–M4 主线落地与云端实机预跑已基本闭环（2026-12-08：M1 全验收、M2 Qwen3-0.6B 30k 向量库 + SDXL/DiT 探针、M3 Diffusers 白盒接线与双向联动、M4 GenAI-Bench 校准 AUROC 0.9283）

---

## 0. 目标与核心架构原则

在 `PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md` 已落地 L1 离线双语词库/质检、L2-A 语义检索链路、L3 模型词表探针框架与 SDXL CLIP 75-Token 预算的基础上，本方案解决三个高价值问题：

1. **交互承接升级**：用现代轻量编辑器引擎 **CodeMirror 6** 替代原生 `<textarea>`，将底层已经产出的字符区间（`span`）、双语释义、模型亲和度与 CLIP 分块边界直接映回正文，建立专业、克制、可信赖的创作体验。
2. **生图前预测升级（不自建高成本造数飞轮）**：将 L2-A 本地语义底座升级至 2025–2026 新一代多语编码器（高精主力 **`Qwen3-Embedding-0.6B`** + 轻量端侧 **`EmbeddingGemma 2 (270M)`**，并保留 `multilingual-e5-base` 作为零改动快速过渡档），直接复用开源细粒度人工标注集（`EvalMuse-40K`、`RichHF-18K`、`UnifiedReward-Flex-SFT-90K`、`GenAI-Bench`）微调轻量风险预测头，叠加单模型 1-step 离线探针与 CLIP 物理分块，实现纯 CPU `< 40ms` 的实时翻车预警。
3. **成图后响应闭环（白盒 + 黑盒双轨融合，去外部商业 VLM 依赖）**：在自控 Diffusers GPU Worker 上以零训练成本接入 **DAAM（SDXL）** 与 **ConceptAttention（FLUX / SD3）** 输出像素级词归因热力图；同时提供覆盖全部 7 种算力（含本机 `sd.cpp` 与商业 API）的本地无审查黑盒复盘（极速双塔 **FG-CLIP** 本地打分器 + 白盒 `whitebox_only` 路径，明确跳过外部商业 VLM VQAScore 接线），实现“画布 ↔ 编辑器”双向定位与根因诊断。

### 核心防累赘原则：编辑器与算法三通道彻底解耦

前端 `<PromptEditor />` **禁止**为单个后端实验性算法（如句内 n-gram 扫描、风险预测头、成图复盘回流）编写定制 UI 组件或耦合状态，统一只消费三份稳定协议：

```ts
/** 通道 1：正文区间标注（L1 质检 / L3 弱词 / 生图前风险 / 成图后漏画回流 统一走此通道） */
export interface PromptAnnotation {
  id: string
  from: number              // UTF-16 字符起止偏移，与纯文本 1:1 对齐
  to: number
  kind: 'error' | 'warning' | 'risk' | 'weak' | 'strong' | 'clause_miss'
  source: 'lint' | 'affinity' | 'pre_predict' | 'post_vqa' | 'post_attn'
  title: string             // 简短状态标签（中英双语 i18n）
  detail?: string           // 悬停说明或根因分析
  zh?: string               // 词/短语中文释义（供 hoverTooltip 展示）
  score?: number            // 0..1 亲和度或预计/实测命中率
  fix?: {
    label: string
    replaceFrom: number
    replaceTo: number
    replacement: string
  }
}

/** 通道 2：光标联想条目（L1 字面 / L2-A 语义 / L3 重排 / LoRA / 视频运镜 统一走此通道） */
export interface PromptSuggestion {
  tag: string
  zh?: string[]
  cat?: number
  count?: number
  source: 'lexicon' | 'semantic' | 'lora' | 'video'
  affinity?: number
  weak?: boolean
  badge?: string
}

/** 通道 3：底栏轻量遥测（模型口径 + CLIP 物理分块 + 引擎就绪态） */
export interface PromptTelemetry {
  promptStyle: 'danbooru' | 'natural'
  clipBudget?: {
    content: number
    chunkSize: number       // 75
    chunks: number
    boundaries: number[]    // 第 75、150 token 在原文中的字符偏移，供行内淡灰标尺渲染
    tone: 'ok' | 'info' | 'warn'
  } | null
  engineStatus?: {
    lexiconCount: number
    semanticState: 'ready' | 'downloading' | 'paused' | 'idle' | 'error'
    semanticProfile?: string
    semanticProgress?: number
    hasAffinity: boolean
    prePredictorReady: boolean
  }
}
```

**收益**：后端任何子算法（例如 §6.1 句内 n-gram）未来升级、替换或下线，前端零返工、零死代码。

---

## 1. 模块一：CodeMirror 6 提示词编辑器与配套 UI/UX 升级

### 1.1 技术选型与体量约束

| 依赖 | 用途 | 体积（gzip 估算） |
| :--- | :--- | :--- |
| `@codemirror/state` + `@codemirror/view` | 增量 DOM 渲染、纯文本偏移映射、`Decoration.mark` / `Decoration.widget`、`hoverTooltip` | ~38 KB |
| `@codemirror/commands` | 原生撤销/重做栈、选区操作、自定义快捷键绑定 | ~6 KB |
| `@codemirror/autocomplete` | 真·光标跟随补全浮层、自动视口翻转（flip）、键盘导航与 IME 兼容 | ~10 KB |
| `@floating-ui/dom`（可选） | 底栏遥测刻度、引擎状态与未配置引导 Popover 防裁切定位 | ~3 KB |

- **约束校验**：总前端增量 ≤ 65 KB gzip；零外部字体与位图依赖；保持纯字符串文档模型，兼容现有 `useStudio` / Zustand 状态与草稿去重逻辑。

### 1.2 视觉与交互设计规格（对齐 `docs/DESIGN.md` 黑白灰印相室）

本界面属于 **Operate（任务操作型）** 表面：画布与图片是绝对主角，编辑器必须克制、精准、不抢戏。

1. **语法微感知与快捷调权（`web/studio/editor/promptSyntax.ts`）**
   - 括号配对高亮：光标贴近 `(...)` / `[...]` 时在配对括号上做轻量灰阶底色反馈（`--ofs-ink-wash`）。
   - 权重语法渲染：`(masterpiece:1.2)` 中的冒号与数字以等宽小字微弱降对比度，结构清晰但不引入彩色语法高亮。
   - **快捷步进调权**：选中词或光标位于词内时，按 **`Ctrl/Cmd + ↑/↓`** 以 `0.1` 步长调整权重（自动包裹 `(tag:1.1)`、回退到 `1.0` 时自动脱括号、钳制在 `[0.3, 1.6]` 安全范围），并同步支持 `Ctrl/Cmd + Enter` 直接提交生成。

2. **原位语义装饰与悬停双语卡（`hoverTooltip`）**
   - **下划线克制分级**：
     - `error`（括号未闭合）：`1.5px` `--ofs-error`（`#c04444`）下划线；
     - `warning`（拼错/重复/冲突/权重溢出）：`1.5px` `--ofs-warn`（`#e6613e`）下划线；
     - `risk` / `clause_miss`（生图前高漏画风险 / 成图后漏画从句）：`1px dashed` `--ofs-warn` 下划线；
     - `weak`（L3 弱响应词）：`1px dotted` `--ofs-ink-4` 弱化下划线；
     - `strong`（L3 强响应词）：**默认不染色**，避免“圣诞树效应”；仅在光标落入、悬停或成图热力图联动时短暂浮现 `--ofs-ok-soft`（`#eaf5ef`）极淡底色。
   - **原位双语与修复卡**：鼠标悬停任意已识别英文词、短语或标注区间（延迟 180ms 防闪烁），原位浮出轻量灰阶卡片，展示：
     - `英文原词` + `中文主译名` + 词类标签；
     - 若存在 L3 亲和度或预估/实测命中分，展示一条 `40px × 3px` 微型状态条（强响应绿 / 低效灰 / 风险橙）；
     - 若存在 `fix` 补丁，卡片底部直接提供单行文本按钮一键替换。
   - **取舍**：有了原位 `hoverTooltip` 后，不再在输入框下方常驻一片厚重的 Tag 胶囊墙，保住左栏宝贵的垂直高度。

3. **真·光标跟随联想浮层（替代固定底边 `.ofs-tag-suggest`）**
   - 由 `@codemirror/autocomplete` 接管定位，紧贴光标所在行弹出，触底自动向上翻转，彻底解决左栏滚动裁切问题。
   - 补齐 `panel.css` 缺失的 `.is-semantic` 徽章样式（采用中性冷灰描边与 `语义` 文案，与 `--ofs-ok` 绿色 `推荐` / `LoRA` 明确区分），每行最多亮 1 个最高优先级徽章（优先级：`LoRA` > `推荐` > `语义` > `视频`）。
   - 浮层底部增加 `18px` 极淡快捷键脚标（`↑↓ 选择 · Tab 插入 · Esc 收起`，仅桌面端显示）。

4. **SDXL CLIP 75-Token 视觉标尺与底栏遥测收敛**
   - **行内分界标**：当 `clipBudget.boundaries` 非空时，在原文第 75 / 150 token 落点处通过 `Decoration.widget` 插入一枚 `1px` 淡灰竖标 + `9.5px` 角标（`75` / `150`），不占字符偏移、不可选中、不影响复制粘贴。
   - **底栏左侧**：升级为 **3 段式 2px 微型刻度条** + 紧凑读数（`58/75`）+ **模型口径微标**（`标签式` / `自然句`，切模型时 180ms 轻过渡）。悬停弹出 Popover 展示：
     - 各 Chunk 用量与权重衰减说明；
     - 离线引擎状态（L1 词库条数、L2-A 语义检索就绪/后台下载百分比/生图让路暂停态、L3 亲和雷达覆盖态、生图前风险预判就绪态），呼应 `PRODUCT.md`「等待过程完全透明」。

5. **压缩左栏纵向堆叠 + `PromptLintBar` 闭环**
   - 移除 `PromptSection.jsx` 第 361 行冗余的 `.ofs-prompt-lang-hint` 独立段落（保留底栏「英译」按钮上的高亮提示即可）。
   - `PromptLintBar` 保留在输入框下方作为可折叠摘要条：
     - 点击任意诊断项，自动聚焦编辑器、滚动并选中对应 `[from, to]` 区间；
     - 当存在 `>= 2` 条带确定性补丁的问题时，右上角提供 **「修复全部 (N)」** 文本动作，一次批处理写回。

6. **组件复用边界**
   - 主创作栏（`web/studio/rail/PromptSection.jsx`）：完整启用 `<PromptEditor mode="studio" />`（全部装饰、CLIP 标尺、调权快捷键、双向热力联动）。
   - 创作助手输入坞（`web/studio/chat/ChatComposer.jsx`）：复用 `<PromptEditor mode="compact" />`（仅开启光标联想 + 悬停双语释义，不挂 CLIP 标尺与诊断条）。
   - 离线扩写（Phase 4 L2-B 落地后）：直接复用底栏「润色/扩写」入口与现有 `PromptCompareModal` 双栏对比/一键还原，不新造弹窗。

### 1.3 显式设计红线（Anti-Goals）

- **禁止彩虹语法高亮**：严禁按 Danbooru 词类（画师/角色/版权/通用）染五颜六色，严格遵守黑白灰印相室 + 绿/橙/红三色状态语义。
- **禁止单屏双实心主按钮**：输入框内所有修复、润色、英译、复盘触发均为轻量文本/幽灵按钮，实心深色主按钮全屏仅保留底部「生成」。
- **动效与无障碍**：所有过渡限制在 `150–250ms` 且仅表达状态变化；`prefers-reduced-motion` 下移除位移动效；键盘焦点环遵循 `--ofs-focus-ring`；所有新增文案严格保持 `web/dict/zh.js` 与 `web/dict/en.js` 键集合同构。

---

## 2. 模块二：生图前预测升级（更大语义底座 + 开源标注集零造数微调）

### 2.1 L2-A 语义底座升级（2025–2026 现代多语编码器）

当前 `server/prompt-engine/semantic.js` 默认为 `Xenova/multilingual-e5-small`（384 维，~118 MB），面对复杂中英混合长句语义表征容易翻车。升级 `SEMANTIC_PROFILES` 为分层架构，优先采用 2025–2026 新一代开源编码器：

| Profile ID | 模型仓库 | 维度 | 参数量 / INT8 ONNX 体积 | 30k 词库 Int8 向量体积 | 定位与工程说明 |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **`qwen3-embedding-0.6b`（新默认主力）** | [Qwen/Qwen3-Embedding-0.6B](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B)（[INT8 ONNX](https://huggingface.co/onnx-community/Qwen3-Embedding-0.6B-INT8-ONNX)） | **1024**（支持 MRL 裁剪至 512/768） | 0.6B / **~752 MB** | ~23–31 MB | MTEB Multilingual v2 **64.33**，100+ 语言与自定义指令支持，中文与长句跨语种召回精度最佳（需补齐 BPE tokenizer） |
| **`embeddinggemma-2`（轻量端侧档）** | `EmbeddingGemma 2`（Google，270M） | **768** | 270M / **~280–350 MB** | ~23 MB | MTEB Multilingual v2 **61.36**，内存占用极低，适合常规笔记本与 8–16 GB 内存设备 |
| `multilingual-e5-base`（零改动过渡档） | [intfloat/multilingual-e5-base](https://huggingface.co/intfloat/multilingual-e5-base) | 768 | 278M / ~270 MB | ~23 MB | 与现有 Unigram tokenizer / `query: ` 前缀 / mean pooling **100% 协议兼容**，可在 BPE tokenizer 落地前先行零改动切换 |
| `multilingual-e5-small`（弱机回退档） | `Xenova/multilingual-e5-small` | 384 | 118M / ~118 MB | ~11.5 MB | 低内存设备（≤ 8 GB RAM）或低带宽环境自动回退 |

- **资源隔离不变**：继续通过 `onnxruntime-web` 纯 CPU WASM 执行，与本机 GPU/UMA 显存 100% 隔离；后台断点续传下载继续遵循 `shouldYield()`（生图或下主模型时自动让路暂停）。
- **工程改造点**：
  - `server/prompt-engine/semantic.js`：扩展 `SEMANTIC_PROFILES` 与轻量 BPE `tokenizer.json` 解码器（兼容 `Qwen3-Embedding-0.6B` / `EmbeddingGemma 2`，或按需引入轻量 tokenizer 模块），按 `os.totalmem()` 自动选择合适档位并在设置页开放手动切换；
  - `tools/build-tag-vectors.mjs`：按目标 profile 的 `dims`（支持 MRL 裁剪至 768 维以压缩体积）生成对应 `tag-vectors.<profile>.v1.bin`（`AGTV` 格式头已内置 `dims` 字段，无需改二进制格式）。

### 2.2 通用长句漏画风险预判器（直接复用开源标注集，零生图造数成本）

不自建烧 GPU 的造数飞轮，直接复用学界已开源的大规模**细粒度词/元素级人工对齐标注集**与 **2026 多维评判集**：

| 开源数据集 | 规模与核心标注字段 | 在本方案中的作用 |
| :--- | :--- | :--- |
| **[EvalMuse-40K](https://huggingface.co/datasets/DY-Evalab/EvalMuse)** | 40,000 对图文，含元素级细粒度对齐人工标注与 `prompt_meaningless`（过于抽象/无主体） | 主训练集：学习哪些英文短语/抽象修饰/复杂元素容易画漏 |
| **[RichHF-18K](https://github.com/google-research-datasets/richhf-18k)** | 18,000 条样本，直接带 Token 级未对齐标注 `prompt_misalignment_label` | 主训练集：提供精准的 Token 级漏画监督信号 |
| **[UnifiedReward-Flex-SFT-90K](https://github.com/codegoat24/UnifiedReward)** | 90,000 条多维评判数据（2026.02 开源，覆盖中英双语长短提示词与新一代模型） | 增强训练集：补足中文提示词与 FLUX / Qwen 时代新模型分布 |
| **[GenAI-Bench](https://huggingface.co/datasets/BaiqiL/GenAI-Bench)** | 1,600 条真实设计师提示词，含 Basic/Advanced 组合技能标签 + 多模型 1–5 分人工评分 | 离线验证集：评估复杂组合（计数/空间/比较/否定）下的校准精度（AUROC / ECE） |

#### 架构与训练/部署链路
1. **特征复用（极小体积增量）**：离线训练脚本 `tools/train-prompt-risk-head.py` 冻结（或微调顶层 2 层）L2-A 语义编码器（`Qwen3-Embedding-0.6B` 或 `EmbeddingGemma 2`），只在其输出的 token hidden states 上训练一个轻量 2 层 MLP 风险头（输出每个 token/span 的 `miss_prob ∈ [0, 1]` + 抽象度标记 `meaningless_prob`）。
2. **模型家族先验注入**：将目标模型家族（`sdxl` / `flux` / `qwen` / `danbooru`）编码为轻量条件嵌入输入预测头，结合各家族已知能力边界（如 SDXL 弱于多主体属性绑定与精确计数，FLUX 强于自然语言与排版）。
3. **推理与防误报校准**：
   - 导出轻量 ONNX 风险头（约 **2–8 MB**），宿主侧复用 L2-A 已加载的编码器一次前向同步产出向量与 token 隐状态，CPU 延迟 `< 40ms`；
   - **高置信度阈值**：仅在温度校准后 `miss_prob >= 0.72` 时发出 `kind: 'risk'` 的温和虚线提醒，避免高频误报干扰创作心流。

### 2.3 单模型专属吃词偏好（L3 探针扩展 + 词表外专属词增量补测）

开源标注集覆盖通用句式规律，但覆盖不到社区微调模型（如 `biglust-v16`、`wai-nsfw-illustrious`、`lustify-endgame-dmd2`、`anima-turbo-v1.1`）的私有词表偏好。此部分由离线探针补齐，且**不浪费已跑完的 3,000 词主轮成果**：

1. **增量补测模式（`--extra-tags <file>` + `--merge`，单模型 ~1–2 分钟）**：
   - **来源 A（文件头训练元数据实测）**：将 Stage 1 从 `.safetensors` 头部读取的 `ss_tag_frequency` 词库外高频词送入 Stage 3 实测 UNet 响应，去伪存真（剔除合并模型残留但已失效的旧词）；
   - **来源 B（模型卡抓取 + AI 词表外扩展）**：抓取 Civitai / HF 模型卡中作者推荐的触发词、质量前缀与示例图短语，并由 LLM 按模型定位补充 50–300 个词表外候选短语（如 `score_9`、摄影/材质/画风专属词），统一送入 Stage 3 增量实测，**仅保留实测高响应词写回 `tag-affinity.json`，不响的直接淘汰**；
   - **刻度对齐红线（禁止小批次内部独立归一化）**：在 `tag-affinity.json` 持久化主跑时的 `scaleLo / scaleP98` 标量（或增量时重跑 5–10 个已知高/低锚点词对齐刻度），确保增量词与主跑 3,000 词落在同一把归一化尺子上。
2. **模型专属词直出联想（补齐 `lexicon.js` 盲区）**：
   - 当前 `server/prompt-engine/lexicon.js` 的 `affinity` 仅用于重排共享词库中已有的词；扩展 `searchTags()` 与 `pinLoraSuggestions` 对齐，将 `tag-affinity.json` 中不在主词库的 `strong` 词及 `models/<presetId>/spec.json` 声明的官方触发词直接并入联想候选，并标注「模型专属」徽章。
3. **跨架构探针扩展**：
   - 扩展 `tools/probe-model-tags.py`：除现有 SDXL UNet 1-step 噪声位移外，新增 **DiT 1-step velocity 位移探针**（`‖v(z_t, t, p) - v(z_t, t, "")‖_2`），覆盖 `flux2-klein-4b/9b`、`z-image-turbo`、`qwen-image-2.1`，并纳入高频双词/三词摄影与材质短语；产物经 `npm run models:check` 校验随包分发。

#### 落地状态（2026-12-07）

已完成（含 4 个 SDXL 预设远端 GPU 增量补测合并落盘）：

| 项 | 实现 | 验证 |
| :--- | :--- | :--- |
| 增量补测 CLI | `tools/probe-model-tags.py` 新增 `--extra-tags` / `--merge` / `--repo` / `--no-header-tags`，`write_affinity` `strong` 上限同步扩展至 `4000`（与 `affinity.js` / `build-assets.mjs` 一致） | `--self-test` 覆盖刻度回归、锚点选点、词表外过滤、txt/json 解析、合并语义与 4000 容量不截断 |
| 刻度对齐 | `scale_of` / `normalize_with_scale` / `fit_scale_from_anchors` / `scale_residual`；主跑/合并均写 `scaleLo` / `scaleP98`，老产物用锚点最小二乘反解 | 4 模型实测残差：`wai` `0.0018`、`lustify` `0.0068`、`realvisxl` `0.0095`、`biglust` `0.0736` |
| 来源 A（头信息） | `header_extra_tags()` 读 `ss_tag_frequency`，只作候选、必须过 Stage 3 | 实测：这四个 checkpoint 的 UNet 分片 `__metadata__` 只有 `format`，该渠道为空（见下「已知限制」） |
| 来源 B（词表外候选） | 4 个预设均补充 106–107 条词表外候选（含模型卡质量前缀、摄影/材质/画风/NSFW 组合短语）经 Vast RTX 3090 1-step UNet 实测并保留高响应词写回 `tag-affinity.json` | `wai` 2030 strong（+30 extra）/ 125 weak；`biglust` 2059 strong（+59 extra）/ 19 weak；`lustify` 2067 strong（+67 extra）/ 149 weak；`realvisxl` 2034 strong（+34 extra）/ 28 weak |
| 专属词直出 | `lexicon.js` 的 `modelTagSuggestions()`；`affinity.js` 的 `readSpecTriggers()` | `test/tags-host.mjs` 19/19 与 4 预设 `searchTags` 实测均召回 `source: 'model'`（`trigger` + `probed`） |
| 徽章 | `TagSuggest.jsx` + `panel.css` 的 `.is-model` 灰阶 | — |
| 官方触发词落库 | `models/biglust-v16/spec.json`、`models/lustify-endgame-dmd2/spec.json` 写入 `triggerWords` / `triggerPrefix` 并修正 `promptGuide` | `npm run models:check` 通过 |

后续扩展（DiT 家族，如 `flux2-klein` / `z-image-turbo` / `qwen-image-2.1`）：按 §2.3 第 3 项补齐 DiT 1-step velocity 探针后再跑。

#### 已知限制

- **`ss_tag_frequency` 渠道在本批 checkpoint 上为空**：WAI / bigLUST / LUSTIFY 仓库只有 diffusers 分片（`unet/diffusion_pytorch_model.safetensors` 的 `__metadata__` 仅 `format`），RealVisXL 的单文件 checkpoint 同样没有 metadata。来源 A 在这四个模型上无产出，属数据现状而非实现缺陷。
- **官方触发词只有两个模型有**：`score_9` / `score_8` / `score_7`（LUSTIFY 血缘）与 `score_7_up`（bigASP 血缘）；`wai-nsfw-illustrious` 与 `realvisxl-lightning` 的作者从未声明任何激活 token（Civitai `trainedWords` 全版本为空，HF 模型卡为占位 stub）。`triggerWords` 允许为空数组。
- **锚点回归要求 ≥3 个未被夹断的点**：若某模型的 strong 全集中在 `[0,1]` 两端，`fit_scale_from_anchors()` 会拒绝合并并报错，而不是拿假刻度污染词库。

---

## 3. 模块三：成图后响应（白盒热力图 + 黑盒细粒度复盘双轨融合）

### 3.1 轨道 A：Diffusers GPU Worker 白盒像素级归因热力图（免训练）

覆盖所有自控 PyTorch / Diffusers 算力源（Kaggle / Colab / SaladCloud / Vast.ai / Private Worker）：

| 模型家族 | 采用算法 | 核心机制 |
| :--- | :--- | :--- |
| **SDXL 家族** | **[DAAM](https://github.com/castorini/daam)** | 拦截 UNet Cross-Attention 权重，按词聚合空间响应图 |
| **FLUX / SD3 家族** | **[ConceptAttention](https://github.com/helblazer811/ConceptAttention)** | 复用 MMDiT `MMAttn` 层输出空间的线性投影生成锐利概念显著图（无需额外训练） |

#### 性能与存储约束
- **采样窗口优化**：仅聚合去噪进度 `30%–70%` 区间（构图与语义绑定最稳定的窗口），额外显存与耗时开销控制在 **`< 5%`**；支持在生成请求参数中透传 `returnAttribution: boolean`（云端 Diffusers 默认开启，高分极限显存保护触发时自动降级关闭）。
- **紧凑二进制落盘**：每个词/短语热力图双线性降采样至 **`64×64` `uint8`** 并做 gzip 压缩，单张图全词热力包约 **20–60 KB**，作为 sidecar 文件 `<stem>.attr.json.gz` 存于工作区 `outputs/`，与 `meta.json` 同生命周期（删除/导出作品同步处理）。
- **前端画布 ↔ 编辑器双向联动**：
  - 鼠标悬停编辑器中的词/短语 → 右侧舞台图片叠加一层纯 Canvas 渲染的半透明热力蒙版（采用 `DESIGN.md` 安全灯橙 `#e6613e` 等高柔光，遵循 `prefers-reduced-motion`）；
  - 按住 Alt 或开启「检视归因」点击画面某区域 → 反向计算该像素坐标响应 Top-3 词，在左侧编辑器原位高亮对应 `span`。

### 3.2 轨道 B：全后端通用黑盒细粒度语义复盘（覆盖 `sd.cpp` 与商业 API）

解决两个问题：① 本机 `sd.cpp`（GGUF）与商业云 API 拿不到内部 Attention 张量；② 白盒热力图能定位“词落在哪”，但无法判断“左右关系有没有画反、属性有没有串色”。

- **触发方式**：在作品舞台详情或图库动作栏提供按需入口「检查提示词生效度」（不自动抢占生图后显存，用户点击才运行）。
- **无外部商业 VLM 依赖的双路评估策略**（明确跳过外部商业 VLM VQAScore，避免审查拦截与额外 API 成本）：
  1. **本地无审查快检（`local_scorer`，毫秒级）**：**[FG-CLIP](https://github.com/360CVGroup/FG-CLIP)**（2025.05，16 亿长描述 + 4000 万区域框 + 1000 万难负样本训练），彻底克服传统 CLIP 词袋缺陷，零 VLM 自回归开销，支持将提示词按从句批量编码后毫秒级打分；同时利用其区域对齐能力，将成图 ViT Patch 特征与词文本向量做点积，直接投射出**黑盒版词空间热力图**，让 `sd.cpp` 与商业 API 成图无需改底层引擎也能获得“悬停词 → 画面亮区域”交互。
  2. **白盒直出复盘（`whitebox_only`）**：当存在 Diffusers Worker 落盘的 `<stem>.attr.json.gz` sidecar 且未加载本地打分器时，直接基于各词热力图峰值、CLIP 75-Token 分块与 L3 弱词表产出交叉根因诊断与一键修复补丁。
  3. **未就绪引导（`unconfigured`）**：既无本地打分器也无白盒 sidecar 时，返回轻量状态引导，不阻塞正常生图。

### 3.3 白盒 + 黑盒交叉根因诊断与一键回流

当黑盒复盘发现某条从句命中率 `< 0.45`（`未生效`）时，宿主自动结合白盒热力图（如有）与 CLIP 75-Token 分块做交叉归因，并支持**一键回流到左侧 `<PromptEditor />`**：

| 交叉信号 | 判定根因 | 给用户的可执行动作（一键回流） |
| :--- | :--- | :--- |
| 热力图峰值极低 + 位于 CLIP 第 2/3 块 | **位置衰减** | 「移至句首」自动重排至 Chunk 1 |
| 热力图峰值极低 + L3 判定为弱词 | **当前模型不吃该词** | 展示 L3 同义强响应词一键替换 |
| 热力图高激活 + 与另一主体热力图高重叠（IoU > 0.5） | **注意力竞争 / 属性串色** | 提示拆分描写或直接带入该区域蒙版进入「局部重绘」 |
| 无白盒数据（`sd.cpp`/API）+ 黑盒未命中 | **从句未体现** | 回编辑器高亮该从句 `span`，提供快捷提权（`+0.15`）或前置 |

### 3.4 本机 `stable-diffusion.cpp` 轻量白盒补丁方案（M3.5 进阶增强）

本机 GGUF 引擎（`sd-server`）默认不暴露去噪中间张量；在 M3 通过 FG-CLIP Patch 热力图补齐全算力可用性后，若需让本机 GGUF 也获得与 Diffusers 等级的原生去噪白盒热力图，可按低侵入补丁模式推进（不阻塞 M3 主线）：

- **极简拦截架构（约 150–250 行独立 C++）**：不把累加逻辑侵入各模型 `forward`，而是仅在目标张量上标记 `ggml_set_name(t, "ofs_attr_...")`，并在独立头文件 `attribution_hook.hpp` 中通过 `ggml_backend_sched_set_eval_callback` 按名拦截，只在 `30%–70%` 步拷贝至 CPU 累加并降采样至 `64×64` 写入统一 `<stem>.attr.json.gz` sidecar。
- **Flash Attention 兼容策略**：
  - **SDXL（DAAM）**：开启 `--export-attribution` 时仅在 Cross-Attention 层关闭 `ggml_flash_attn_ext`（文本长度仅 77 token，显存开销极小；Self-Attention 保持开启）；
  - **FLUX / DiT（ConceptAttention）**：直接截取注意力层输出空间特征做线性投影，**完全无需关闭 Flash Attention**。
- **维护与构建边界**：需配套 fork + GitHub Actions 自动构建 Windows Vulkan / CUDA 引擎包（上游升级时 rebase）；补丁做成通用 `--export-attribution` 可选开关，成熟后尝试向上游 `leejet/stable-diffusion.cpp` 提 PR 以消除长期 fork 维护成本。

---

## 4. 工程目录与接口契约规划

### 4.1 新增与改造模块落位

```text
shared/
  prompt-protocol.js          # 新增：PromptAnnotation / PromptSuggestion / PromptTelemetry 契约与校验
  prompt-linter.js            # 扩展：输出对齐 PromptAnnotation；新增一键全部修复合并补丁 applyAllLintFixes()
  clip-tokens.js              # 扩展：除 chunks/content 外，返回第 75 / 150 token 对应的原文字符偏移 boundaries[]

server/
  prompt-engine/
    lexicon.js                # 扩展：searchTags() 支持将 tag-affinity.json 词库外强词与 spec.json 官方触发词直出联想（「模型专属」）
    semantic.js               # 升级：新增 Qwen3-Embedding-0.6B (主力) / EmbeddingGemma 2 (端侧) / e5-base (过渡) + BPE 支持
    risk-predictor.js         # 新增：复用 L2-A 隐状态执行生图前漏画风险 ONNX 推理头（<40ms CPU）
    post-eval.js              # 新增：成图后复盘调度（本地无审查 FG-CLIP `localScorer` + 白盒 `whitebox_only` 交叉根因诊断，去外部 VLM 依赖）
  routes/
    tags.js                   # 扩展：POST /api/tags/analyze（合并 lint + risk + clipBudget 一次返回，减少前端往返）
    attribution.js            # 新增：GET /api/outputs/:id/attribution（读取热力图 sidecar）、POST /api/outputs/:id/evaluate

worker/
  attribution/
    daam_hook.py              # 新增：SDXL Diffusers 30%–70% 步 Cross-Attention 聚合与 64×64 uint8 导出
    concept_attn_hook.py      # 新增：FLUX / SD3 ConceptAttention MMAttn 输出空间投影与导出

web/
  studio/
    editor/
      PromptEditor.jsx        # 新增：CodeMirror 6 封装组件（支持 studio / compact 双模式）
      promptSyntax.ts         # 新增：括号配对、权重语法弱化、Ctrl+↑/↓ 快捷调权扩展
      promptDecorations.ts    # 新增：Annotation 下划线、CLIP 75/150 行内标尺、hoverTooltip 双语与修复卡
      promptAutocomplete.ts   # 新增：对接 /api/tags/search 的光标跟随联想源
    rail/
      PromptSection.jsx       # 改造：接入 PromptEditor、升级底栏 3 段刻度与引擎状态 Popover、移除冗余中文提示行
      PromptLintBar.jsx       # 改造：新增「修复全部 (N)」与点击诊断聚焦选中 span
    stage/
      AttributionOverlay.jsx  # 新增：成图 Canvas 热力图叠层与画布↔编辑器双向悬停联动
    chat/
      ChatComposer.jsx        # 改造：按需接入 PromptEditor (mode="compact")

tools/
  build-tag-vectors.mjs       # 扩展：支持按 profile (qwen3-embedding-0.6b / embeddinggemma-2 / e5-base / e5-small) 构建对应维度向量库
  train-prompt-risk-head.py   # 新增：基于 EvalMuse-40K + RichHF-18K + UnifiedReward-Flex-SFT-90K 离线训练并导出风险预测 ONNX 头
  probe-model-tags.py         # 扩展：新增 --extra-tags + --merge 增量补测（含锚点刻度对齐、ss_tag_frequency 实测、模型卡/AI 候选词）与 DiT (FLUX / Qwen-Image) 1-step 探针
```

### 4.2 宿主接口整合（减少打字期请求抖动）

新增聚合端点 `POST /api/tags/analyze`，一次防抖（200ms）同时返回：
- `annotations: PromptAnnotation[]`（合并 L1 质检、L3 强/弱词、生图前风险预判）；
- `clipBudget`（含 `boundaries: number[]`）；
- `fixAllPatch`（若存在 `>= 2` 条确定性无冲突修复，预计算整段修复文本）。

原有 `/api/tags/lint` 与 `/api/tags/budget` 保持向后兼容。

---

## 5. 分阶段实施路线与验收标准

| 阶段 | 核心交付 | 验收标准（含硬门槛） | 落地状态（2026-12-08） |
| :--- | :--- | :--- | :--- |
| **M1：编辑器底座与视觉升级** | 引入 CodeMirror 6，落地 `<PromptEditor />`、三通道协议、原位下划线、`hoverTooltip` 双语与修复卡、光标跟随联想、`Ctrl+↑/↓` 调权、CLIP 3 段刻度与 `75/150` 行内标尺、`PromptLintBar` 定位与「全部修复」 | 中文 IME 组合输入与粘贴/撤销零异常；浮层在左栏滚动底部自动翻转不裁切；`npm run check`（Biome + tsc + Vitest + RTL + `build:web`）全绿；`tools/preview.mjs` 浅/深色截图符合 `DESIGN.md` 黑白灰克制规范；中英双语键完全同构 | **已验收通过**（含 `preview.mjs` 浅/深色视觉检查与 5,851 字符长文本中文 IME + `Ctrl+↑/↓` 压测） |
| **M2：L2-A 底座升级 + 全模型 L3 探针** | `semantic.js` 支持 BPE 并升级至 `Qwen3-Embedding-0.6B`（主力）与 `EmbeddingGemma 2`（端侧），保留 `e5-base` 过渡与 `e5-small` 弱机回退；重构 30k 向量库；`probe-model-tags.py` 新增 `--extra-tags --merge` 增量补测（含 `ss_tag_frequency`、模型卡与 AI 扩展词及刻度对齐）与 FLUX/Qwen DiT 探针；`lexicon.js` 支持模型专属词直出联想 | 复杂中文画面短语 Top-5 语义召回率显著优于 `e5-small`；CPU 单次查询 `< 60ms`；生图/下模型期间后台下载严格暂停；切模型时联想重排、弱词提醒与「模型专属」词表外触发词均即时生效 | **生产闭环已落地**（`onnxruntime-node` 多线程 CPU 实测 Qwen3-0.6B 单次 **54 ms** / 0 显存，补齐 `position_ids`、`last_hidden_state` 精简 fetch、实例级 `setProfile()` + `active-profile.json`、可选空闲 GPU 加速与生图退回 CPU、以及 `net-stream.js` 6 路并发 Range 续传下载；四家 tokenizer 逐 id 对齐；SDXL 4 预设 + DiT `flux2-klein-4b` / `z-image-turbo` 已落库） |
| **M3：成图后双轨响应（白盒 + 黑盒）** | Diffusers Worker 落地 DAAM（SDXL）与 ConceptAttention（FLUX）热力图 sidecar（含 `returnAttribution` 透传、显存保护、落盘与删除联动清理）；前端 `AttributionOverlay` 实现画布↔编辑器双向联动；落地 `post-eval.js`（本地无审查 FG-CLIP `localScorer` + 白盒 `whitebox_only`，去外部商业 VLM 依赖）与交叉根因回流 | Diffusers 开启归因后单图耗时与显存增量 `< 5%`；热力图 sidecar 体积 `< 80 KB/图`；悬停提示词与点击画面双向响应流畅（≥ 60fps）；无白盒数据时可通过本地打分器标出漏画从句并一键回流编辑器定位 | **双轨生产链路已落地**（已导出并托管 INT8 量化双塔 `nanxfu/fg-clip2-base-onnx-int8` 合计 **414.8 MB** 较 FP32 缩减 73%，`fgclip.js` 分时单塔驻留 WASM32 实测 6.8s 通过 0 OOM；设置页整合为单卡一键包、新手引导默认后台准备、支持纯 JS JPEG 解码、作品 ZIP 附带 `.attr.json.gz`、白盒 `peak` 相对归一化精度修正；待真实样张标定 `FGCLIP_CALIBRATION`） |
| **M3.5：本机 `sd.cpp` 原生白盒补丁（进阶）** | 基于 `ggml_set_name` + `cb_eval` 回调实现 `sd-server` `--export-attribution` 补丁与 CI 自动编译分发（Vulkan / CUDA） | 产出与 Diffusers 完全同构的 `<stem>.attr.json.gz`；SDXL Cross-Attention 与 FLUX 输出空间投影均通过真机验证，本机 GGUF 无感从黑盒热力图升级为原生白盒热力图 | **可选进阶，待排期** |
| **M4：开源数据集生图前风险预判** | 运行 `tools/train-prompt-risk-head.py`（基于 `EvalMuse-40K` + `RichHF-18K` + `UnifiedReward-Flex-SFT-90K`，在 `GenAI-Bench` 校准验证），导出 ONNX 风险头并接入 `server/prompt-engine/risk-predictor.js`（`danbooru` 默认关闸，校准阈值 `>= 0.72`） | 复用 L2-A 编码器后增量模型体积 `< 10 MB`；单次 CPU 推理 `< 40ms`；验证集校准后高置信度预警（`>= 0.72`）精确率达标，不在正常短提示词上乱报误警 | **已随包落地生产推理**（`server/assets/prompt-engine/m4/prompt-risk-head.onnx` 仅 **0.77 MB**，AUROC **0.9283** / ECE **0.0408** / `T=0.9`；生产路径复用 L2-A 句向量 + 串行锁推理，并同时校验 `profile` 与 `dims` 防跨编码器误报，`danbooru` 默认关闸） |

---

## 6. 离线预跑清单与前置实验/标定矩阵

为避免上线后出现卡顿、高频误报或分数失真，专员在推进 M1–M4 时必须按以下清单完成一次性离线产物生成与小样本标定：

### 6.1 必须执行的一次性离线预跑 / 轻量训练（3 项）

| 离线任务 | 对应脚本 | 算力与耗时 | 触发频率 |
| :--- | :--- | :--- | :--- |
| **L3 模型词表雷达预跑** | `tools/probe-model-tags.py` | 每个内置主力模型约 2–5 分钟云端 GPU | 仅新增/更换内置模型时补跑 |
| **L2-A 词库向量预编码** | `tools/build-tag-vectors.mjs` | 本机或云端几分钟 | 仅词库或语义底座换代时重跑 |
| **M4 风险预测头轻量微调** | `tools/train-prompt-risk-head.py` | 单张云端 GPU 约 15–30 分钟（直接复用开源集，零生图造数） | 一次性训练，后续长期复用 |

### 6.2 实施前/中必做的 6 项小样本实验与参数标定

| 实验项 | 所属阶段 | 核心验证目标与风险 | 验证方法 |
| :--- | :---: | :--- | :--- |
| **1. L2-A 单线程 WASM 延迟与召回基准** | M2 | 验证 `Qwen3-Embedding-0.6B` 在 `onnxruntime-web` 单线程 WASM 下是否超过 150ms；若超标则改以 `EmbeddingGemma 2` / `e5-base` 为默认档，或评估切原生 `onnxruntime-node` | 50 条真实中文模糊描述（写实+二次元+运镜），对比各档位及 MRL 512d/768d 的耗时、内存峰值、Top-5 召回率与混合融合权重 |
| **2. 蒸馏/极速模型（2–6 步）探针时间步校准** | M2 | 确认 `sdxl-lightning`、`lustify-dmd2`、`flux2-klein-4b`、`sana-sprint` 等极速模型的最佳 1-step 探测时间步 `t` | 抽 20 强词 + 20 弱词，在 SDXL 蒸馏与 FLUX 模型上测探针分与真实出图生效度的 Spearman 相关系数 |
| **3. 生图前风险头误报率与风格分流标定** | M4 | 防止自然语言训练出的风险头把 Danbooru 逗号标签串大面积误判为高风险 | 用仓库样张提示词 + 100 条社区好评 Danbooru 串做负样本误报压测，做 Temperature Scaling 校准，并确定 `danbooru` 模式是否默认关闭自然语言风险头 |
| **4. 4 步模型 + 2K 高分下的白盒热力图实测** | M3 | 确认 4 步模型需改为全步聚合（避免仅剩 1–2 步发糊），以及 16GB T4 / 24GB 3090 跑 2K 精修时的峰值显存安全边界 | 真机 GPU 对比 4 步 vs 25 步热力图清晰度与显存/耗时增量，定出高分自动关闸阈值 |
| **5. FG-CLIP 分数映射与黑盒热力图归一化** | M3 | 双塔余弦分通常集中在 `0.18–0.36` 窄区间，直接展示会失真；Patch 相似度图需阈值截断与平滑去噪 | 复用 `docs/assets/showcase/` 现成样张并人工篡改单个颜色/物体造反例，标定「高命中 / 弱体现 / 未生效」映射曲线与热力图平滑参数 |
| **6. 超长文本 + Windows 中文 IME 压测** | M1 | `moss-image` 支持 16,000 字符输入，防止海量 `Decoration` 刷新导致中文输入法光标跳位或掉帧 | 构造 5,000–16,000 字符混合长提示词，在 Electron 真机测微软拼音/搜狗输入法组合态、粘贴、撤销与 `Ctrl+↑/↓` 调权 |

---

## 7. 风险与降级边界

1. **客户端内存与低配机保护**：`Qwen3-Embedding-0.6B`（~752 MB）与 `EmbeddingGemma 2`（~280–350 MB）均为后台按需加载；检测到本机内存 `<= 8 GB` 时默认回退 `multilingual-e5-small`，且所有 L2/评估资产均可在设置页一键清理或关闭，不阻塞首张出图。
2. **异构后端能力分级透明**：在 UI 中清晰区分「Diffusers / M3.5 本机白盒原生去噪热力图」与「全算力可用的 FG-CLIP 黑盒热力图与分句复盘」，不因底层引擎能力差异报错或展示空白卡片。
3. **测试与真机验收纪律**：前端编辑器交互与三通道协议由 Vitest + RTL 覆盖；Worker 白盒热力图（DAAM / ConceptAttention）、L3 探针产物与上述 6 项标定实验均须经真实环境运行验证，严禁以离线 mock 替代实机验收。

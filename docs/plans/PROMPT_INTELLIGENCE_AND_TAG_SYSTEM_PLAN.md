# 提示词智能与 Danbooru 标签系统设计方案（L1 + L2 + L3 必做）

> 目标：将 **离线中英双语词典 + 实时标签质检（L1）**、**多语语义检索 + 专用离线扩写小模型（L2）** 与 **模型专属词表雷达（L3）** 全部纳入 **开箱即用（OOBE）必做能力**，在不配置外部 LLM API、不抢占生图显存的前提下，显著降低中文用户使用 Danbooru 系与写实系模型的提示词门槛。

---

## 1. 背景与第一性原理分析

### 1.1 当前痛点
1. **词表鸿沟**：Danbooru 系模型（SDXL / Illustrious / Pony / NoobAI / Anima 等）强依赖受控规范词表（如“水手服”是 `serafuku` 而非 `sailor uniform`，“黑丝”是 `black pantyhose`），中文用户很难靠记忆写出高命中率标签。
2. **外部 LLM 强依赖**：当前 [server/enhance.js](../../server/enhance.js) 的润色与英译强依赖外部 LLM API；未配置时退回 `note: 'llm_unconfigured'`，新用户开箱后无法完成“中文想法 → 规范英文标签”的闭环。
3. **静默失效与风格错配**：拼写错误、重复标签、语义冲突（如 `solo` + `2girls`）、括号不配对、权重溢出（如 `:2.4`），以及给 `natural` 写实模型（如 `biglust-v16`）贴二次元标签，目前在提交生图前缺乏实时反馈。
4. **不同模型吃词差异大**：所有 SDXL 模型共用同一套 49,408 个 CLIP BPE 子词表，但不同微调底座（如 `biglust-v16` vs `lustify-endgame-dmd2`）对不同词的实际画面拉动力差异很大，用户无从得知哪些词在当前模型上有效。

### 1.2 为什么不用“内置通用翻译小模型”？
- **不认受控词表**：通用翻译小模型（MarianMT / NLLB / 通用 0.5B LLM）直译出的英文经常不在 Danbooru 高频词表中，喂给扩散模型响应弱。
- **算力与延迟冲突**：打字联想需要 `<10ms` 响应；通用翻译模型推理慢，且若常驻内存/显存会与本机生图（尤其是核显/8GB 显存设备）争抢资源。

### 1.3 现代最优解：三层必做分层架构

```mermaid
flowchart TD
    U["用户输入（中文 / 英文 / 粘贴 Tag 串）"] --> L1["L1 离线双语词典 + 实时质检器\n安装包内置 · ~1.5MB · 0显存 · <5ms"]
    U --> L2A["L2-A 轻量多语语义检索\nONNX INT8 · ~118MB · CPU"]
    U --> L2B["L2-B 专用标签扩写引擎 TIPO-200M\nGGUF Q4 · ~132MB · CPU · 用完即卸"]
    L3["L3 模型词表雷达\n离线探针生成静态 JSON · 0算力"] --> L1
    L3 --> L2A
    L2A --> L1
    L2B --> L1
    L1 --> E["最终干净提示词 → 生图队列 / 外部 LLM 润色兜底"]
```

---

## 2. 开箱体验（OOBE）渐进就绪策略

为了做到 **L1/L2/L3 全部必做** 且 **绝不阻塞用户首张出图、不膨胀主安装包**：

| 层级 | 分发方式 | 体积预算 | 就绪时机 | 显存占用 |
| :--- | :--- | :--- | :--- | :--- |
| **L1 词典 + 质检器** | 随应用安装包内置（gzip 静态资产） | ~1.5–2.0 MB | **安装即就绪（0 秒等待）** | 0 MB |
| **L3 模型词表雷达** | 随 `models/` 资产清单一起内置 | ~100–300 KB / 模型 | **安装即就绪（0 秒等待）** | 0 MB |
| **L2-A 语义检索模型** | 首次启动后台静默拉取（支持镜像源与断点续传） | ~118 MB（`multilingual-e5-small` q8）+ ~15 MB 向量库 | 后台下载完成后无缝激活“语义找词” | 0 MB（纯 CPU） |
| **L2-B 离线扩写模型** | 首次启动后台静默拉取（次优先级，排在生图模型之后） | ~132 MB（`TIPO-200M` Q4 GGUF） | 后台下载完成后，无外部 LLM 时也能离线一键扩写 | 0 MB（纯 CPU，空闲 60s 自动卸载） |

> **关键约束**：
> 1. 后台下载 L2 资产时自动限速/让路：一旦用户开始下载生图主模型或正在本机生图，暂停 L2 后台下载与加载；
> 2. L2 推理严格固定在 **CPU** 执行，与 `sd-server` 的 GPU/UMA 显存完全隔离。

---

## 3. L1 必做：离线中英双语词典与实时质检器

### 3.1 词库数据规格
合并社区开源的 Danbooru 高频标签（Top 30,000，按 `post_count` 截断）与精选写实摄影/光影/镜头/材质词（~2,000 条，服务 `biglust-v16`、`flux2` 等 `natural` 模型），打包为压缩二进制/JSONL 索引 `shared/data/tag-lexicon.v1.json.gz`：

```json
{
  "t": "serafuku",
  "zh": ["水手服", "日式校服"],
  "cat": 0,
  "cnt": 342100,
  "ali": ["sailor_uniform", "sailor_dress"],
  "style": "danbooru"
}
```
- `cat`：`0=通用`, `1=画师`, `3=版权`, `4=角色`, `5=元标签/画质`, `6=摄影/光影`。
- 启动时在 Web Worker 或主进程内存构建前缀 Trie + 拼音首字母 + 中文倒排索引，单次检索 `<5ms`。

### 3.2 交互能力（接入 `web/studio/Rail.jsx` 与 `ChatComposer.jsx`）
1. **中英瞬时联想下拉**：输入中文（如 `黑丝`、`逆光`、`水手服`）或英文前缀时，实时按「当前模型亲和度（L3） × 热度」排序弹出候选项，显示 `英文原词 · 中文译名 · 热度`，回车/Tab 插入。
2. **双语悬浮释义**：鼠标悬停在输入框下方的 Tag 胶囊或粘贴的英文 Prompt 上，直接显示每个标签的中文含义与分类，无需逐词查字典。
3. **风格自适应分隔符**：对 `promptStyle === 'danbooru'` 自动用 `, ` 拼接并规范下划线/空格；对 `natural` 模型支持插入自然短语。

### 3.3 实时标签质检器（Prompt Linter）
纯前端/共享纯函数模块 `shared/prompt-linter.js`，防抖 120ms 实时运行，返回结构化诊断列表（`error` / `warning` / `info` + 一键修复补丁 `fix`）：

| 规则 ID | 检测内容 | 级别 | 一键修复动作 |
| :--- | :--- | :--- | :--- |
| `syntax.unbalanced_parens` | `(` / `)` 或 `[` / `]` 未闭合 | error | 自动补全或移除孤立括号 |
| `syntax.zh_punctuation` | 误用全角逗号 `，`、顿号 `、`、中文冒号 `：` | warning | 统一替换为英文 `, ` / `:` |
| `weight.out_of_range` | 权重超过 `1.6` 或低于 `0.3`（易烧图或失效） | warning | 钳制到安全区间（如 `1.3`） |
| `tag.duplicate` | 同一标签重复出现（忽略大小写与 `_`/空格差异） | warning | 保留首次出现并去重 |
| `tag.alias` | 使用了非规范别名（如 `sailor_uniform`） | info | 替换为规范主词（`serafuku`） |
| `tag.typo` | 不在词表内的疑似拼错词（编辑距离 ≤ 2） | warning | 推荐最接近的高频词一键替换 |
| `tag.conflict` | 互斥概念冲突（`solo`+`2girls`、`day`+`night`、`short hair`+`very long hair` 等） | warning | 提示冲突对并支持保留其一 |
| `model.style_mismatch` | 当前模型 `promptStyle` 与输入风格错配（如 `biglust-v16` 贴入大段二次元质量前缀，或 Danbooru 模型写长散文） | info | 提供“一键适配当前模型”入口 |
| `model.low_affinity` | （联动 L3）该标签在当前模型的探测响应分极低 | info | 展示替代高响应词 |

---

## 4. L2 必做：多语语义检索 + 离线专用扩写引擎

L1 解决“知道关键词怎么拼、怎么排雷”，但当用户脑海里只有模糊的中文画面描述（如“雨夜霓虹街头回头微笑的少女”），或者没有配置外部 LLM API 时，必须由 L2 接管，保证**开箱零配置即可获得现代化 AI 提示词辅助**。

### 4.1 L2-A：轻量多语语义检索（中文意图 → 标准 Tag）
- **模型选型**：
  - 首选 **`Xenova/multilingual-e5-small`（ONNX INT8 量化版，~118 MB，384 维）**：原生支持 100+ 语言跨语种对齐，中文查询与英文/双语标签落在同一向量空间；
  - 备选极简档（弱机/低带宽）：`Xenova/bge-small-zh-v1.5`（INT8 ~35 MB，专注中文检索）。
- **离线预计算向量库**：
  - 在构建期用同一 Embedding 模型把 L1 词库中 Top 30,000 条（拼接 `英文原词 + 中文译名 + 简短释义`）预先编码为 `Float16` / `Int8` 量化矩阵 `tag-vectors.v1.bin`（30,000 × 384 × 1B ≈ **11.5 MB**，gzip 后 ~9 MB）。
  - 客户端**无需重算词库向量**，仅在用户输入自然语言查询时，对查询短语跑一次前向编码（CPU 约 15~30ms），再做 SIMD/TypedArray 点积 Top-K 召回（<10ms）。
- **推理运行时复用**：
  - 项目 `package.json` 已依赖 `onnxruntime-web`（1.22.0）；宿主侧可按需挂载轻量 ONNX CPU 会话（限制 `intraOpNumThreads <= 2`），避免影响 UI 与后台生图。
- **混合召回策略**：
  - 将 L1 的字面/拼音匹配分、L2-A 的余弦语义相似度、标签热度 `log(post_count)` 以及 L3 的当前模型亲和分做加权融合：
    `score = 0.45 * semantic + 0.25 * lexical + 0.15 * popularity + 0.15 * model_affinity`
  - 即使 L2-A 尚在首次后台下载中，系统自动以 L1 + L3 无缝工作，下载完成后静默升级为混合召回。

### 4.2 L2-B：专用离线标签扩写引擎（TIPO-200M）
- **为什么选 `TIPO-200M` 而不是通用小 LLM？**
  - `KBlueLeaf/TIPO-200M`（Apache-2.0 协议，为 `DanTagGen` / `Dart` 的最新继任者）是专门针对文生图提示词“预采样优化（Text Presampling）”训练的 200M 参数模型；
  - **Q4 量化 GGUF 仅 ~132 MB**，纯 CPU 推理 1 秒内即可把简短的种子词/短句扩写成结构规范、细节丰富的 Danbooru 标签串，且不会胡乱编造不在词表里的英文词。
- **架构集成与资源隔离**：
  - 放置于独立宿主服务 `server/prompt-engine/`，仅在用户触发“离线扩写 / 一键补全”时按需加载到 **CPU 内存**，**60 秒无请求自动卸载释放内存**，绝不与 `sd-server` 抢占 GPU 显存。
  - **中文闭环**：当用户输入纯中文且未配置外部 LLM 时，先由 **L2-A 语义检索**将中文拆解为标准英文种子标签，再送入 **L2-B `TIPO-200M`** 扩展补全光影/构图/服饰细节，最后经过 **L1 质检器**去重排雷输出。
  - **与现有 [server/enhance.js](../../server/enhance.js) 的协同**：
    - 用户**已配置外部 LLM** 时：优先走外部 LLM 润色（自然语言与复杂语义理解更强），但输出后**强制经过 L1 质检 + L3 亲和标注**，自动校准 LLM 编造的非标准词；
    - 用户**未配置外部 LLM** 时：不再只能弹“请先配置 API Key”，而是自动切换到 **L2-A + L2-B 离线管线**完成开箱即用的提示词优化与翻译。

---

## 5. L3 必做：模型专属词表雷达（Model Vocabulary Radar）

不同模型底座对同一批标签的响应差异巨大（例如 `biglust-v16` 是 SDXL 写实自然语言底座，强吃 `candid photography`、`natural skin pores`、`50mm lens`，而对很多生僻二次元 Danbooru 标签几乎无感；`lustify-endgame-dmd2` / `anima-turbo-v1.1` 则有各自偏好的高频视觉锚点）。

### 5.1 离线三阶段探针流水线（`tools/probe-model-tags.py`）
不在用户机器上消耗 GPU，而是在发版/新增模型时，由离线脚本在云端 GPU 对每个内置主力模型跑一次，生成极小的静态亲和度文件，**客户端零算力开箱即用**：

1. **阶段 1：文件头 Metadata 提取（0 算力）**
   - 自动扫描 `.safetensors` / `.gguf` 文件头，提取 `ss_tag_frequency` 等原生训练词频（若存在，直接作为高置信先验）。
2. **阶段 2：Text Encoder / Cross-Attention 漂移扫描（全词库 30,000 词，秒级）**
   - 对同家族模型（如 `biglust-v16` vs 原版 `SDXL Base 1.0`），对 L1 词库中的 30,000 个候选词分别计算：
     - CLIP-L / CLIP-G 文本向量漂移量 `Δ_te(tag) = ‖E_model(tag) - E_base(tag)‖`；
     - UNet Cross-Attention `to_k` / `to_v` 投影响应变化量 `Δ_ca(tag)`；
   - 快速筛出 Top 3,000 个“微调重点强化词”与典型通用锚点。
3. **阶段 3：1-Step UNet 真实画面拉动力探针（Top 3,000 词，云端 GPU 约 2~5 分钟/模型）**
   - 固定初始噪声 `z_T`（取 3 组固定 seed 求均值）与中间去噪步 `t = 500`，只跑 **1 步 UNet 前向**（非完整采样），计算相对空提示词的预测噪声位移：
     `sensitivity(tag) = mean_seed(‖ε(z_T, t, tag) - ε(z_T, t, "")‖_2)`
   - 归一化到 `[0.0, 1.0]`，直接量化“这个词对该模型到底管不管用”。

### 5.2 静态产物与客户端接入
- 每个主力模型生成 `models/<presetId>/tag-affinity.json`（仅记录 Top 2,000 强响应词 + 常见低效/失效词黑名单，gzip 后约 **50–150 KB**），由 `npm run models:build` 合并进生成资产：
  ```json
  {
    "presetId": "biglust-v16",
    "probeMethod": "te_diff+unet_1step",
    "strong": { "candid photography": 0.96, "natural skin pores": 0.93, "50mm lens": 0.89 },
    "weak": ["score_9", "source_anime", "flat_color"]
  }
  ```
- **前端体验闭环**：
  - **联想重排**：切到 `biglust-v16` 时，输入框联想自动把 `strong` 词置顶并标注 `推荐`；切到 Danbooru 模型时，自动切换为对应模型的强响应词；
  - **质检提示**：当用户在 `biglust-v16` 里写了 `weak` 列表中的标签时，L1 质检器自动给出温和提示（`该标签在当前模型响应较弱`）并推荐等效强响应词。

---

## 6. 工程目录规划与接口契约

### 6.1 模块落位
- `shared/data/tag-lexicon.v1.json.gz`：L1 压缩中英双语词库（Danbooru Top 30k + 摄影词 2k）。
- `shared/prompt-linter.js`：L1 纯函数质检引擎（前后端同源，零外部依赖）。
- `server/prompt-engine/lexicon.js`：L1 词库加载、Trie/拼音/中文检索与 L3 亲和重排。
- `server/prompt-engine/semantic.js`：L2-A ONNX 多语 Embedding 检索与后台下载管理。
- `server/prompt-engine/expander.js`：L2-B `TIPO-200M` GGUF CPU 扩写托管（含 60s 空闲卸载）。
- `server/routes/prompts.js`：扩展路由 `/api/tags/search`、`/api/tags/lint`、`/api/tags/expand`、`/api/tags/status`。
- `tools/build-tag-lexicon.mjs`：L1 词库清洗、去重、压缩与 L2-A 向量库构建脚本。
- `tools/probe-model-tags.py`：L3 模型离线词表探针脚本。
- `web/studio/prompt/`：前端联想浮层、双语悬浮胶囊、质检提示条与一键修复 UI。

### 6.2 分阶段实施路线与验收标准

| 阶段 | 核心交付 | 验收标准 |
| :--- | :--- | :--- |
| **Phase 1（L1 闭环）** | 构建 `tag-lexicon.v1.json.gz`、`shared/prompt-linter.js`、前端联想下拉 + 悬浮中文译文 + 实时质检条 | 离线零网络下输入中文 5ms 内出标准 Tag；覆盖全部 9 类质检规则并单测通过；安装包增量 ≤ 2.5 MB |
| **Phase 2（L3 雷达）** | 完成 `tools/probe-model-tags.py`，为首批主力模型（`biglust-v16`、`lustify-endgame-dmd2`、`sdxl-lightning`、`anima-turbo-v1.1`）生成 `tag-affinity.json` 并接入重排与质检 | 切换模型时联想排序与弱响应提醒即时生效；客户端新增内存 < 5 MB，0 GPU 占用 |
| **Phase 3（L2-A 语义检索）** | 接入 `multilingual-e5-small` INT8 ONNX + 预计算向量库，实现首次启动静默拉取与混合召回 | 输入自然中文长短语可稳定召回对应标准 Tag；生图期间自动暂停后台下载；单次查询 < 50ms |
| **Phase 4（L2-B 离线扩写）** | 接入 `TIPO-200M` Q4 GGUF 纯 CPU 扩写并与 [server/enhance.js](../../server/enhance.js) 融合 | 未配置外部 LLM API 时仍可一键离线扩写高质量标签；60s 空闲自动卸载，内存回落；不抢占 `sd-server` 显存 |

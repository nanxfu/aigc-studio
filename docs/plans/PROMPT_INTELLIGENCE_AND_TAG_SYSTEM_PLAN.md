# 提示词智能与 Danbooru 标签系统设计方案（L1 + L2 + L3 必做）

> 目标：将 **离线中英双语词典 + 实时标签质检（L1）**、**多语语义检索 + 专用离线扩写小模型（L2）** 与 **模型专属词表雷达（L3）** 全部纳入 **开箱即用（OOBE）必做能力**，在不配置外部 LLM API、不抢占生图显存的前提下，显著降低中文用户使用 Danbooru 系与写实系模型的提示词门槛。
>
> **配套升级文档（2026-12-07）**：本文档作为 L1/L2/L3 引擎基础设施设计基线；配套的 **CodeMirror 6 编辑器 UI/UX 升级、L2-A 语义底座换代（`Qwen3-Embedding-0.6B` / `EmbeddingGemma 2`）、开源数据集生图前漏画预判，以及成图后双轨归因（DAAM + ConceptAttention 白盒 / FG-CLIP + UnifiedReward 黑盒）** 详见 [`PROMPT_EDITOR_UX_AND_ATTRIBUTION_PLAN.md`](./PROMPT_EDITOR_UX_AND_ATTRIBUTION_PLAN.md)。

## 0. 实施状态（2026-12-06）

| 阶段 | 状态 | 落地位置 |
| :--- | :--- | :--- |
| **Phase 1 / L1 闭环** | ✅ 已完成 | 见 §0.1 |
| **Phase 2 / L3 雷达 + 句子感知** | ✅ 已完成（含 4 预设主跑 + 增量补测合并随包） | §6.1 句内扫描、§6.2 CLIP 预算已落地；`tools/probe-model-tags.py`（阶段 1/2/3 + `--extra-tags --merge` 增量与刻度对齐）+ `models:check` 校验 + `/api/tags/affinity`；`searchTags()` 已直出词库外官方触发词与实测专属词（`source: "model"`），4 个 SDXL 预设均已写入合并后的 `tag-affinity.json` |
| **Phase 3 / L2-A 语义检索** | ✅ 代码链路完成；待下载 ONNX 权重并构建 `tag-vectors.v1.bin` | 见 §0.3：`shared/tag-semantic.js` + `server/prompt-engine/semantic.js` + `tools/build-tag-vectors.mjs` 已接入 `/api/tags/search` 与 `/api/tags/status`（未就绪时自动静默降级至 L1+L3） |
| **Phase 4 / L2-B 离线扩写** | ⬜ 未开始（按 custom_lora_and_video_plan §5 降级为可选插件） | — |

### 0.1 L1 交付明细

| 交付 | 路径 | 说明 |
| :--- | :--- | :--- |
| 词库构建 | `tools/build-tag-lexicon.mjs` | `npm run lexicon:build` / `lexicon:check`，已接入 `npm run check` 与 GitHub CI |
| 词库输入 | `tools/data/{danbooru-tags.csv,danbooru-zh/*,photo-terms.json,tag-aliases.json}` | 全部 MIT 来源，vendored 提交；`tools/data/README.md` 记录更新流程 |
| 词库产物 | `shared/data/tag-lexicon.v1.json` + `tag-lexicon.meta.json` | 30,199 条（Danbooru Top 30k + 203 摄影/运镜锚点），**1.63 MB**，中文覆盖 23,498 条 |
| 拼音表 | `shared/data/pinyin.json`（`tools/gen-pinyin.py` 生成） | 3,945 个汉字，支持 `hs` / `heisi` 联想 |
| 检索索引 | `shared/tag-lexicon.js` | Trie 前缀 + 中文 / 拼音 / 别名哈希 + 词级索引；单次检索实测 0.02–3ms |
| 质检器 | `shared/prompt-linter.js` | 9 类静态规则 + LoRA 3 条 + I2V 2 条 + L3 2 条，全部带确定性修复补丁 |
| 宿主路由 | `server/routes/tags.js` + `server/prompt-engine/lexicon.js` | 懒加载词库，`GET /api/tags/search`、`POST /api/tags/lint`、`GET /api/tags/status` |
| 前端 | `web/studio/rail/{TagSuggest,PromptLintBar}.jsx`、`web/logic/promptTags.js`、`web/studio/hooks/usePromptTags.js` | 光标处联想下拉（↑/↓/Tab/Enter/Esc）、双语胶囊、质检条与一键修复 |
| 测试 | `web/__tests__/prompt-tags.test.ts`（15 项）、`web/__tests__/prompt-ui.test.tsx`（4 项）、`test/tags-host.mjs`（15 项） | Vitest + RTL 前端纯逻辑/组件测试 + 真 HTTP 宿主路由测试 |

**验收对照**：离线输入中文 5ms 内出标准 Tag（实测 0.02–3ms）✅；9 类质检规则覆盖并单测 ✅；
`natural` 模型写长句零误报 ✅；安装包增量 1.63 MB（预算 2.5 MB）✅。

### 0.2 Phase 2 交付明细（2026-12-06）

| 交付 | 路径 | 说明 |
| :--- | :--- | :--- |
| 句内扫描 | `shared/prompt-linter.js` | `scanSentencePhrases()` 对 3 词以上片段做 1~4 词最长匹配、跳过已占用区间；诊断带 `phrase` / `span`，可一键换成规范短语 |
| 词边界与多词联想 | `web/logic/promptTags.js` + `shared/tag-lexicon.js` | `caretTokenCandidates(…, { style: 'natural' })` 回溯 1~4 词窗口单次请求后端选窗（至多 1 次 L2-A 语义推理）；L1 支持中英文多词乱序/跳词/尾词前缀交集召回，句中插入按命中窗口替换且不强制补逗号 |
| CLIP 预算 | `shared/clip-tokens.js` + `shared/data/clip-bpe.json` | 官方 CLIP BPE（49,408 token / gzip 398 KB），与 Python `CLIPTokenizer` **11 条基准逐 id 对齐**，单次 < 1ms |
| 预算接口 | `POST /api/tags/budget` | 仅 `family === 'sdxl'` 返回 `{ chunkSize: 75, chunks, overflow, tone }`；FLUX / Qwen 静默 |
| 预算 UI | `web/studio/rail/PromptSection.jsx` | 底栏 `内容 token / 75 · 第 N 块`，超 2 块转暖色；质检器给 `clip.chunk_overflow`（info，不阻塞） |
| 词表雷达 | `tools/probe-model-tags.py`（`npm run tags:probe`） | 阶段 1 读 safetensors 头部词频；阶段 2（双 CLIP 嵌入漂移）与阶段 3（1-step UNet 敏感度 + weak 词提取）均已实现，缺 torch/diffusers/CUDA/权重时明确 SKIP，绝不伪造 |
| 亲和度加载 | `server/prompt-engine/affinity.js` | presetId 白名单、分数 0..1、4000/2000 条上限；缺文件降级为 null |
| 亲和度路由 | `GET /api/tags/affinity` | 按预设返回强 / 弱响应词；`search` / `lint` 接受 `presetId` 做「热度 × 亲和度」重排与弱词降权 |
| 专属词直出 | `server/prompt-engine/lexicon.js` + `affinity.js` | `presetId` 存在时把 `spec.json` 的 `triggerWords` 与 `tag-affinity.json` 中不在主词库的 strong 词按前缀/子串并入候选，标记 `source: "model"`；`modelKind` 区分 `trigger` / `probed` |
| 资产校验 | `tools/build-assets.mjs` | `models:check` 校验可选 `tag-affinity.json` 并在预设上标记 `hasTagAffinity` |
| 测试 | `test/check-clip-tokens.mjs`（7）、`test/tags-host.mjs`（15）、`web/__tests__/prompt-tags.test.ts`（15）、`web/__tests__/prompt-ui.test.tsx`（4） | 真实 CLIP 基准 id、临时 models/向量库驱动真实重排与混合召回、RTL 组件测试 |

**落盘状态（2026-12-07）**：已在 Vast RTX 3090 上完成 `wai-nsfw-illustrious`、`biglust-v16`、`lustify-endgame-dmd2`、`realvisxl-lightning` 四个 SDXL 预设的主跑 + `--extra-tags --merge` 增量补测与锚点刻度回归，生成 `models/<presetId>/tag-affinity.json` 随包分发；后续 DiT 家族（`flux2-klein` / `z-image-turbo` / `qwen-image-2.1`）探针扩展见 [`PROMPT_EDITOR_UX_AND_ATTRIBUTION_PLAN.md` §2.3](./PROMPT_EDITOR_UX_AND_ATTRIBUTION_PLAN.md#23-单模型专属吃词偏好l3-探针扩展--词表外专属词增量补测)。

### 0.3 Phase 3（L2-A 语义检索）交付明细（2026-12-06）

| 交付 | 路径 | 说明 |
| :--- | :--- | :--- |
| 向量库与融合 | `shared/tag-semantic.js` | `AGTV` v1 Int8 量化二进制格式编解码、TypedArray 点积 Top-K 召回、`0.45*semantic + 0.25*lexical + 0.15*popularity + 0.15*affinity` 混合融合与触发门控 |
| 宿主语义引擎 | `server/prompt-engine/semantic.js` | `onnxruntime-web` 纯 CPU 推理（`intraOpNumThreads <= 2`）、内置 Unigram/WordPiece `tokenizer.json` 编码器、HTTP Range 断点续传与生图/下模型让路暂停（`shouldYield`） |
| 路由与降级 | `server/prompt-engine/lexicon.js` + `server/routes/tags.js` | `/api/tags/search` 在 L2-A 就绪且为中文/自然语言或字面稀少查询时自动混合召回；`/api/tags/status` 暴露 `semantic` 状态；未就绪时零开销退回 L1+L3 |
| 向量构建脚本 | `tools/build-tag-vectors.mjs`（`npm run lexicon:vectors`） | 读取 `tag-lexicon.v1.json` 预编码生成 `tag-vectors.v1.bin` + `tag-vectors.meta.json`，支持 `--self-test` 离线自检 |

### 0.4 视频提示词智能扩展（2026-12-09）

| 交付 | 路径 | 说明 |
| :--- | :--- | :--- |
| 5 维视频短语库 | `shared/video-prompt.js` | 从 21 条（3 分类）扩充至 **61 条中英双语短语（5 分类）**：`camera / motion / pacing / framing / audio`（含 LTX-2.5 / MiniMax H3 原生环境音、Foley 与对白引号模板），同步扩充 `VIDEO_MOTION_HINTS` |
| 本地 Wildcards 加载 | `server/prompt-engine/wildcards.js` + `server/prompt-engine/lexicon.js` + `server/routes/tags.js` | 自动扫描 `<workspace>/.aigc-studio/wildcards/` 与 `<workspace>/wildcards/`（及 `AIGC_STUDIO_WILDCARDS_DIR`）下的 `.txt` 词表（兼容 `wan2gp-wildcards` / Dynamic Prompts `N::` 权重与 `phrase \| 中文` 格式，5s 轻量缓存），检索时与 L1 融合并置顶展示分组徽章；`/api/tags/status` 暴露加载统计 |
| M4 视频模式分流 | `server/prompt-engine/risk-predictor.js` + `server/prompt-engine/lexicon.js` | `predict()` 接入 `mediaMode`，视频模式（`mediaMode !== 'image'`）自动跳过基于静态图 `GenAI-Bench` 的风险头，避免拿 SDXL 静态分布对视频长句误报 |
| 前端联动 | `web/api/core.ts` + `web/studio/hooks/usePromptTags.js` + `web/studio/editor/promptAutocomplete.ts` | `/api/tags/search` 透传 `mediaMode`，补齐 `Framing` / `Audio` / `Wildcard` 徽章渲染，修复视频候选中文释义数组口径 |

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
合并社区开源的 Danbooru 高频标签（Top 30,000，按 `post_count` 截断）与精选写实摄影/光影/镜头/材质词（~2,000 条，服务 `biglust-v16`、`flux2` 等 `natural` 模型），打包为静态 JSON 索引 `shared/data/tag-lexicon.v1.json`：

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
  - 初期基线为 `Xenova/multilingual-e5-small`（INT8 ONNX，~118 MB，384 维，现保留为 ≤ 8 GB 弱机自动回退档）与 `Xenova/bge-small-zh-v1.5`；
  - **2026 升级路线**（见 [`PROMPT_EDITOR_UX_AND_ATTRIBUTION_PLAN.md` §2.1](./PROMPT_EDITOR_UX_AND_ATTRIBUTION_PLAN.md#21-l2-a-语义底座升级20252026-现代多语编码器)）：主力档升级为 **`Qwen3-Embedding-0.6B`**（INT8 ONNX，1024d 支持 MRL 裁剪），轻量端侧档引入 **`EmbeddingGemma 2 (270M)`**（768d），并以 `multilingual-e5-base`（768d）作为 Unigram 零改动过渡档。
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

> **已落地（2026-12-06）**：阶段 1（safetensors metadata）可离线运行，阶段 2/3 在缺依赖/权重时 SKIP；产物由 `models:check` 校验，客户端经 `/api/tags/affinity` 或 `presetId` 检索参数消费。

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

## 6. 自然语言句子感知与生效度评估方案（Natural Prompt Awareness）

L1/L3 现有链路以**逗号切分后的整段精确查表**为核心，对纯 Danbooru 标签串很准，但在写实/自然语言模型（如 `lustify-endgame-dmd2`、`biglust-v16`、FLUX、Qwen-Image）下，当用户输入 1~2 句连贯英文或「短锚点 + 英文描写从句」的混合提示词时，整句会被视为单个巨型片段，导致联想哑火、L3 强/弱词雷达无法命中、也无法感知句子的实际生效度。

为在不增加日常显存占用的前提下补齐英文句子感知，按「生成前实时（必做）」与「生成后复盘（可选）」分为三层渐进落地：

### 6.1 Layer A（必做 · 随 Phase 2 落地）：句内短语扫描与词边界联想

> **已落地（2026-12-06）**：`scanSentencePhrases()` 对 3 词以上片段做 2~4 词最长匹配、跳过已占用区间，产出带 `phrase` / `span` 的亲和度诊断；`caretToken(…, { style: "natural" })` 按词边界取片段，句中插入不再强制补逗号。§6.2 CLIP 75-Token 预算条亦已落地；待补：GPU 实跑生成各模型 L3 探针产物。
1. **句内 n-gram 短语扫描（`shared/prompt-linter.js`）**：
   - 当 `style === 'natural'` 且某个逗号片段词数 `>= 3` 时，不再只用整段 `term.key` 查表，而是对片段运行 **1~4 词滑动窗口（最长匹配优先，跳过已占用区间）**，匹配 L3 `affinity.strong` / `affinity.weak` 与词库摄影/光影锚点。
   - 诊断项附带短语原文与区间信息（`span: { start, end }`、`phrase`），前端可在长句下方直接展示「句内命中的强响应锚点（如 `35mm film`、`shallow depth of field`）」与「弱响应词提醒」，让 L3 在自然语言句子里同样可用。
   - `model.style_mismatch` 仅在短标签（`<= 2` 词）数量 `>= 8`、占比 `>= 70%` 且不存在 `>= 6` 词的自然语言从句时触发，避免误伤 SDXL 写实混合写法。
2. **自然语言光标多词滑动窗口联想（`web/logic/promptTags.js` + `server/prompt-engine/lexicon.js`）**：
   - `caretToken` 在 `style === 'natural'` 下识别当前光标所在的词/连续中文片段，`caretTokenCandidates` 进一步向前回溯最多 4 个同语种词（遇标点、中英切换即停，跳过常见英文虚词开头）生成从长到短的候选窗口；
   - 前端将多窗口通过重复 `q` 参数在单次 `GET /api/tags/search` 中发给宿主，宿主先在内存中用 L1（含中英文多词交集）与模型专属词选出最长命中窗口，再至多执行 1 次 L2-A 语义推理并返回 `matchedIndex`；
   - `applyTagInsert` 按实际命中的多词窗口整体替换，句中插入保留空格衔接、仅句末补 `, `。

### 6.2 Layer B（必做 · 纯前端零显存）：SDXL CLIP 75-Token 分块与位置衰减感知

> **已落地（2026-12-06）**：`shared/clip-tokens.js` + `shared/data/clip-bpe.json`（官方 CLIP BPE，
> 49,408 token）实现纯 JS 分词，与 Python `CLIPTokenizer.encode()` 逐 id 对齐（11 条基准，单次 < 1ms）；
> `POST /api/tags/budget` 只对 `family === 'sdxl'` 返回预算，输入框底栏显示 `内容 token / 75 · 第 N 块`，
> 超 150 tokens 时质检器追加 `clip.chunk_overflow`（info，不阻塞）。

- **痛点**：SDXL 家族（`lustify-endgame-dmd2`、`biglust-v16`、`wai-nsfw-illustrious` 等）使用双 CLIP 75-token 分块机制，首块（1–75 tokens）权重最高，跨块后语义绑定减弱、超过 2 块尾部细节容易被稀释。相比泛泛建议“写成短句”，直接展示 token 预算对判断英文句子是否生效实用得多。
- **实现方案（`shared/clip-tokens.js`）**：
  - 仅对 `family === 'SDXL'` 等 CLIP 分块模型启用（FLUX / Qwen 等长上下文编码器不误报）；
  - 使用纯 JS 轻量 CLIP BPE 分词器（离线静态表，压缩后 ≤ 300 KB，0 显存，单次 `< 2ms`）实时计算总 token 数与分块位置（`Chunk 1: 1–75`、`Chunk 2: 76–150`、`Chunk 3: 151+`）；
  - 前端在输入框底栏显示紧凑预算胶囊（如 `58 / 75 · 首块满权重` / `112 / 150 · 第 2 块，核心主体建议前移`）；
  - 接入 `lintPrompt`：超过 150 tokens 时给出温和 `info` 级提示（`clip.chunk_overflow`），不阻塞生图。

### 6.3 Layer C（已演进为白盒 + 黑盒双轨成图复盘）

> **2026-12-07 演进说明**：本节已升级扩展为完整双轨方案，详见 [`PROMPT_EDITOR_UX_AND_ATTRIBUTION_PLAN.md` §3](./PROMPT_EDITOR_UX_AND_ATTRIBUTION_PLAN.md#3-模块三成图后响应白盒热力图--黑盒细粒度复盘双轨融合)：
> - **轨道 A（Diffusers GPU 白盒热力图）**：SDXL 接入 **DAAM**，FLUX / SD3 接入 **ConceptAttention**，仅采样 `30%–70%` 关键去噪步并落盘 `64×64` 量化 sidecar，实现画布 ↔ 编辑器双向悬停联动；
> - **轨道 B（全后端通用黑盒复盘）**：引入毫秒级长句对齐 **FG-CLIP**（快检）+ 中英双语图文视频统一评判 **UnifiedReward-Think-qwen3vl (2B/4B)**（深度复盘，空闲 60s 卸载），保留外部 VLM **VQAScore** 作为零本地显存兜底。

---

## 7. 工程目录规划与接口契约

### 7.1 模块落位
- `shared/data/tag-lexicon.v1.json`：L1 中英双语词库（Danbooru Top 30k + 摄影词 203 条）。
- `shared/prompt-linter.js`：L1 纯函数质检引擎（前后端同源，零外部依赖；Phase 2 扩展句内 n-gram 短语扫描与 `clip.chunk_overflow`）。
- `shared/clip-tokens.js`：CLIP 75-Token 轻量分词与分块位置计算（纯前端/共享纯函数，0 显存）。
- `shared/tag-semantic.js`：L2-A Int8 量化向量库编解码、点积 Top-K 召回与 L1+L2+L3 混合融合。
- `server/prompt-engine/lexicon.js`：L1 词库加载、Trie/拼音/中文检索、L3 亲和重排与 L2-A 混合召回协调。
- `server/prompt-engine/semantic.js`：L2-A ONNX 多语 Embedding 检索、断点续传下载与生图让路暂停。
- `server/prompt-engine/expander.js`：L2-B `TIPO-200M` GGUF CPU 扩写托管（含 60s 空闲卸载）。
- `server/routes/tags.js`：宿主路由 `/api/tags/search`、`/api/tags/lint`、`/api/tags/status`（后续扩展 `/api/tags/expand`）。
- `tools/build-tag-lexicon.mjs`：L1 词库清洗、去重、压缩与 L2-A 向量库构建脚本。
- `tools/probe-model-tags.py`：L3 模型离线词表探针脚本。
- `web/studio/rail/`：前端联想浮层、双语悬浮胶囊、CLIP Token 预算指示、质检提示条与一键修复 UI。

### 7.2 分阶段实施路线与验收标准

| 阶段 | 核心交付 | 验收标准 |
| :--- | :--- | :--- |
| **Phase 1（L1 闭环）** | 构建 `tag-lexicon.v1.json`、`shared/prompt-linter.js`、前端联想下拉 + 悬浮中文译文 + 实时质检条 | 离线零网络下输入中文 5ms 内出标准 Tag；覆盖全部 9 类质检规则并单测通过；安装包增量 ≤ 2.5 MB（✅ 已完成） |
| **Phase 2（L3 雷达 + 句子感知）** | 完成 `tools/probe-model-tags.py` 生成主力模型 `tag-affinity.json`；落地 **§6.1 句内短语扫描 + 词边界联想** 与 **§6.2 CLIP 75-Token 预算条** | 切换模型时联想排序与弱响应提醒即时生效；在 `lustify-endgame-dmd2` / `biglust-v16` 写连贯英文句子也能命中 L3 强/弱锚点并显示 Chunk 1/2 预算；客户端新增内存 < 5 MB，0 GPU 占用 |
| **Phase 3（L2-A 语义检索）** | 接入 `multilingual-e5-small` INT8 ONNX + 预计算向量库，实现首次启动静默拉取与混合召回 | 输入自然中文长短语可稳定召回对应标准 Tag；生图期间自动暂停后台下载；单次查询 < 50ms |
| **Phase 4（L2-B 离线扩写 · 可选）** | 接入 `TIPO-200M` Q4 GGUF 纯 CPU 扩写并与 [server/enhance.js](../../server/enhance.js) 融合 | 未配置外部 LLM API 时仍可一键离线扩写高质量标签；60s 空闲自动卸载，内存回落；不抢占 `sd-server` 显存 |
| **Phase 5（Layer C 成图复盘 · 可选）** | 在图库/成图详情按需接入分句 VQAScore 对齐复盘（兼容 `sd.cpp` 与云端后端） | 仅用户手动触发时运行；能把英文长句拆成 3~8 条从句并标出成图命中/漏画项，不增加日常显存常驻 |

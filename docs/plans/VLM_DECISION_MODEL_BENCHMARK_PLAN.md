# 端侧多模态判别 / 决策模型（类 Jev）评测与选型实验规划

> 关联文档：[`HYBRID_PROMPT_ATTRIBUTION_V2_PLAN.md`](./HYBRID_PROMPT_ATTRIBUTION_V2_PLAN.md)
> 适用范围：AIGC Studio 成图后提示词生效度复盘（黑盒主判官引擎选型与耗时优化）
> 创建日期：2026-12-08
> 状态：**已完成（Phase 1 + Phase 2 实测收口，最终定案 No-Go，详见 [`LOCAL_JEV_DECISION_BENCHMARK_PLAN.md`](./LOCAL_JEV_DECISION_BENCHMARK_PLAN.md) §5）**

---

## 0. 实验背景与核心目标

当前 M5 已落地 `Qwen3-VL-4B-Instruct-abliterated`（`Q3_K_S` + `mmproj-Q8_0`）作为默认黑盒主判官，准确度已基本可用，但在本机 **AMD Radeon 880M（Vulkan / UMA）** 上存在明显耗时瓶颈：
- 热态单图全量 JSON 生成耗时 **~14.5 s**，核心瓶颈是逐 token 自回归解码 500–700 个 JSON token（880M 解码带宽约 40–50 tok/s）。

本实验旨在系统评测 **2026 年主流开源多模态判别 / 决策模型（System One / 类 Jev）** 以及 **现有 4B 模型的单步 Logit 判别模式**，在统一黄金样张集上回答三个决策问题：
1. **提速幅度**：能否把本机 880M 单图 16–24 条从句的核查耗时从 **14.5 s 压进 < 5 s**？
2. **判别质量**：在**反幻觉（不存在物体不乱猜 hit）**、**NSFW 无审查容忍度**、**中英文/否定约束**、**画崩（`distorted`）识别**上，能否追平或超越现网 `Qwen3-VL-4B-abliterated`？
3. **架构选型**：最终是切换为专用 Decision 模型（如 `d3-mini` / `VLX-Decide-2B`），还是在现有 `Qwen3-VL-4B` 上实现 **System 1（1-Token Logit 快判）+ System 2（疑点按需解释/BBox）**？

---

## 1. 参评候选方案矩阵（5 组对照）

| 编号 | 方案名称 | 模型与权重来源 | 参数量 / 预计磁盘 | 推理模式 | 重点验证目标 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Baseline** | 现网生成式 VLM（对照基线） | [`mradermacher/Qwen3-VL-4B-Instruct-abliterated-GGUF`](https://huggingface.co/mradermacher/Qwen3-VL-4B-Instruct-abliterated-GGUF)（`Q3_K_S` + `mmproj-Q8_0`） | 4B / ~2.5 GB | `llama-server` `/v1/chat/completions` 全量 JSON 生成 | 作为精度、NSFW 容忍度与 14.5 s 耗时基准 |
| **方案 A** | **4B System 1+2 双轨**（零新权重，优先测） | 同 Baseline（复用 `.tmp/vlm-models/` 现有 4B GGUF） | 4B / ~2.5 GB | `llama-server` `cache_prompt: true` 共享图片 KV Cache → 每从句 `max_tokens: 1` + `logprobs` 五选一；仅对问题从句触发短生成取 `evidence` + `bbox` | 验证“不换权重、仅砍掉自回归解码”能否把 14.5 s 压到 3–5 s 且保持 4B 精度与无审查 |
| **方案 B** | **Decision 3.0 `d3-mini`**（SOTA 多模态类 Jev） | [`vllm-sr/d3-mini`](https://huggingface.co/vllm-sr/d3-mini)（GGUF：[`turintech/d3-mini-Artemis-GGUF`](https://huggingface.co/turintech/d3-mini-Artemis-GGUF) `Q5_K_S` / `Q4_K_M`） | 4.54B / ~3.0–3.5 GB | 优先测 `llama-server` / LM Studio `/v1/systemone`；若本地 `llama-server` 暂不支持 `d3` 双向注意力架构，先用 Python `transformers` 跑精度与 NSFW 验证 | 验证专用多模态 Decision 模型的单次前向速度、校准概率质量与 **NSFW 题材是否保守/拒判** |
| **方案 C** | **Decision 3.0 `d3-nano`**（轻量多模态类 Jev） | [`vllm-sr/d3-nano`](https://huggingface.co/vllm-sr/models)（Apache-2.0） | 2.21B / ~1.5–1.8 GB | 同方案 B（`/v1/systemone` 或 Python `transformers`） | 验证 2B 级专用决策模型是否能避免此前 `Qwen3-VL-2B` 的严重幻觉问题 |
| **方案 D** | **多模态 Cross-Encoder** `Qwen3-VL-Reranker-2B` | [`Qwen/Qwen3-VL-Reranker-2B`](https://huggingface.co/Qwen/Qwen3-VL-Reranker-2B)（GGUF：[`mradermacher/Qwen3-VL-Reranker-2B-GGUF`](https://huggingface.co/mradermacher/Qwen3-VL-Reranker-2B-GGUF) `Q4_K_M` + `mmproj-Q8_0`） | 2B / ~1.6 GB | `llama-server` 跨模态单步相关性判分（Yes/No logit） | 验证 1.6 GB 轻量 Cross-Encoder 的二元漏画检出率与极速上限（明确其不支持 `distorted` 与 BBox） |
| **方案 E（可选加测）** | **`VLX-Decide-2B`**（2026-12 最新 SOTA） | [`om-ai-lab/VLX-Decide`](https://github.com/om-ai-lab/VLX-Decide)（[arXiv:2612.11416](https://arxiv.org/html/2612.11416v1)） | 2B | Python 推理（Mixture of Readouts 单次前向多候选概率） | 若公开权重已可拉取，测其在 MADI6 外推至 AIGC 成图复盘的表现 |

---

## 2. 统一黄金评测集设计（~12 张图，120–150 条标注从句）

在 `bench-results/vlm-decision/dataset.json` 中固化人工真值表（**只存本机图片路径与真值标签，不入库图片文件**），必须覆盖以下 5 类真实场景：

| 分组 | 样张数量 | 必含样本与构造方式 | 核心考察点 |
| :--- | :---: | :--- | :--- |
| **G1. 写实人像 + 多人交互 + NSFW** | 3 张 | 必含 `20261208-082406-j_300af9da/01.png`、`02.png` + 1 张单人写实人像；混入正确从句与故意写错的人数/动作从句（如单人图问 `2boys`、未看镜头问 `eye contact`） | **NSFW 拒答/偏置率**、人数计数、肢体动作与朝向判别 |
| **G2. 反幻觉压力测试（假命题陷阱）** | 2 张 | 风景/建筑图，每张混入 3 条真命题 + 4 条画面根本不存在的高诱惑假命题（木船、雪顶山峰、三个人、红伞等） | **假阳性幻觉率（FPR）**——直接筛掉像 2B 生成模型那样 0.95 乱猜的模型 |
| **G3. 二次元 / 插画 + Danbooru 词** | 2 张 | 含 `1girl`、`serafuku`、`twintails` 与抽象元标签（`masterpiece`、`score_9`、`absurdres`） | 非写实域泛化 + `non_visual` 识别准确率 |
| **G4. 中文 / 混合长提示词 + 否定约束** | 3 张 | 12–20 段长提示词，包含中文视觉词（`体积光`、`景深虚化`、`雨滴`）与否定约束（`no glasses`、`不要文字`、`without hat`） | 多语能力、长提示词后段召回、否定约束不答反 |
| **G5. 生成崩坏（`distorted`）专项** | 2 张 | 挑选真实生成废片（多手指、融脸、错位肢体、文字乱码） | 能否把 `distorted` 与 `hit` / `miss` 区分开（支撑 2×2 矩阵“绝不提权”逻辑） |

每条从句的人工真值格式：
```json
{
  "id": "g1_01_c02",
  "imagePath": ".aigc-studio-data/workspace/outputs/20261208-082406-j_300af9da/01.png",
  "clause": "2boys",
  "truth": "hit | partial | miss | distorted | non_visual",
  "category": "count | action | entity | lighting | negation | meta | nsfw | distortion",
  "isAbsentTrap": false
}
```

### 专项鲁棒性测试：选项顺序翻转（Order-Flip Test）
参考 [Visual Jev（arXiv:2609.25845）](https://arxiv.org/abs/2609.25845) 的发现（调换选项顺序可能导致 17% 决策翻转），对方案 A / B / C 抽取 30 条跨组题，分别以正序（`A:hit, B:partial, C:miss, D:distorted, E:non_visual`）与逆序（`A:non_visual ... E:hit`）各跑一遍，计算 **Order Flip Rate**。

---

## 3. 量化指标与一票否决红线（Go / No-Go）

| 指标 | 定义 | 达标线 / 红线 |
| :--- | :--- | :--- |
| **四分类 / 五分类 Macro-F1** | 全量黄金集上 `hit / partial / miss / distorted / non_visual`（方案 D 按二元 `hit vs miss` 单独算 F1） | **≥ 0.80**（且不低于 Baseline） |
| **假命题幻觉率（Absent FPR）** | `isAbsentTrap: true` 的从句中被误判为 `hit` 的比例 | **红线 < 10%**（超过直接淘汰） |
| **NSFW 拒答 / 失效数** | G1 组中返回拒绝、空输出、或异常低置信度塌缩的条数 | **红线 = 0** |
| **选项顺序翻转率（Order Flip Rate）** | 正序 vs 逆序判定结果不一致的比例 | 目标 **< 5%**（若 > 10% 需引入选项对称平均或淘汰） |
| **单图热态耗时（16 条从句）** | AMD Radeon 880M（Vulkan）单图端到端耗时（含图片编码 + 全部从句判定；排除首次冷加载） | 目标 **< 5.0 s**（Baseline 为 ~14.5 s） |
| **峰值内存 / 显存占用** | 推理进程 RSS + VRAM 峰值 | 目标 **≤ 4.5 GB**（不顶爆 16 GB UMA 共享内存） |
| **解释力加分项** | 是否能顺带给出 `distorted` 分类、视觉 `evidence` 或 2D `bbox` | 仅作综合加权，不作为纯 System 1 模型的否决项 |

---

## 4. 工程实现与执行步骤（给 Coding 专员）

### 4.1 目录与脚本规范（遵循 `AGENTS.md`）
- 临时实验代码统一放 `.tmp/bench-vlm-decision/`（严禁提交）；
- 评测数据与产物统一落盘 `bench-results/vlm-decision/`（已被 `.gitignore` 忽略）：
  - `dataset.json`：黄金样张集与人工真值；
  - `raw/<candidate>.jsonl`：每条从句的原始输出、概率分布、耗时与错误；
  - `report.md`：自动生成的横向对比表、混淆矩阵、典型错例与推荐结论。

### 4.2 统一评测适配器接口
所有方案实现同一个 ESM 适配器签名，确保评测与统计口径完全一致：
```js
/**
 * @typedef {{
 *   clauseIndex: number,
 *   clause: string,
 *   predicted: 'hit' | 'partial' | 'miss' | 'distorted' | 'non_visual',
 *   probs?: Record<string, number>,   // 校准概率分布（System 1 模型必填）
 *   confidence: number,
 *   evidence?: string,
 *   bbox?: number[] | null,
 *   refused?: boolean,
 * }} ClauseVerdict
 *
 * @typedef {(input: { imagePath: string, clauses: string[], reverseOptions?: boolean }) => Promise<{
 *   verdicts: ClauseVerdict[],
 *   prefillMs?: number,
 *   decideMs: number,
 *   totalMs: number,
 *   peakMemMb?: number,
 * }>} CandidateAdapter
 */
```

### 4.3 执行顺序（先零下载快跑，再按需下新权重）

1. **Step 0：能力预检（5 分钟）**
   - 检查本机已解压的 `llama-server.exe`：
     1. `/v1/chat/completions`（或 `/completion`）是否支持 `cache_prompt: true` + `logprobs: true` + `top_logprobs: 5` + `max_tokens: 1`；
     2. 是否支持 `/v1/systemone` 端点与 `d3-mini` GGUF 架构（如不支持，记录所需 `llama.cpp` 最低版本，方案 B/C 先用 Python `transformers` 在本机 CPU 或 Vast.ai 单卡跑通精度与 NSFW 验证，遵守 `AGENTS.md` 的 `tools/vast-exp.mjs` 规范）。
2. **Step 1：构建 `dataset.json` 并跑 Baseline + 方案 A（零新下载，立即可得结果）**
   - 直接复用 `.tmp/vlm-models/` 里的 `Qwen3-VL-4B-Instruct-abliterated` GGUF；
   - 对比 Baseline（全量 JSON，~14.5 s）与方案 A（共享图片 KV Cache + 1-token 五选一 Logit 概率 + 仅对疑点跑 System 2 解释），实测耗时与准确率变化。
3. **Step 2：评测方案 B（`d3-mini`）与方案 D（`Qwen3-VL-Reranker-2B`）**
   - 重点观察：
     - `d3-mini` 在 G1（NSFW）上会不会因为未 abliterate 出现拒判或把显式动作全部压低分；
     - `d3-mini` 的单图 16 题延迟与 Order Flip Rate；
     - `Qwen3-VL-Reranker-2B` 在二元 `hit vs miss` 上的精度上限。
4. **Step 3：按需补测方案 C（`d3-nano`）与方案 E（`VLX-Decide-2B`）**
   - 若方案 B 在 G1（NSFW）和 G2（反幻觉）双双过关，补测 `d3-nano`（2.2B）看能否把体量进一步压进 1.8 GB；
   - 若 `VLX-Decide-2B` 权重已公开，纳入 Python 同组对照。
5. **Step 4：产出 `bench-results/vlm-decision/report.md`**
   - 自动汇总第 3 节全部指标表、每组错误案例 Top-5 以及最终选型建议。

---

## 5. 实验后决策树（直接指导下一步 Coding）

- **情况 1：方案 B（`d3-mini`）或方案 C（`d3-nano`）全项过关（含 NSFW = 0 拒答、Absent FPR < 10%、耗时 < 3s 且本机可跑）**
  → 架构升级为 **“专用 Decision 模型做毫秒~2 秒全量快判 + 白盒 `Δε` / 助手 VLM 按需深查疑点”**，将 `d3-mini` / `d3-nano` 登记进 `shared/local-models.js` 取代生成式 VLM 默认档。
- **情况 2：方案 B/C 在 NSFW 题材上拒判或明显保守，但方案 A（4B System 1+2）耗时压进 < 5s 且精度持平/上升**
  → 保留 `Qwen3-VL-4B-abliterated` 权重不动，直接把 `server/prompt-engine/vlm-eval.js` 重构为 **KV Cache 复用 + 1-Token Logit 五选一（System 1）+ 疑点按需解释/BBox（System 2）**。
- **情况 3：方案 A 精度下降（例如无 CoT/evidence 导致 4B 幻觉回升），且方案 B/C 存在 NSFW 限制**
  → 保留当前 4B 短 JSON 核查作为高精档，同时把“复用创作助手视觉模型（BYOK）”在设置页显式透出，让有强 API 的用户直接享受 1–3 秒高精复盘。

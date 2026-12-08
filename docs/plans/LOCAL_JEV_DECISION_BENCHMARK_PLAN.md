# 本机真·类 Jev 多模态决策模型实测规划（Phase 2）

> 前置文档：[`VLM_DECISION_MODEL_BENCHMARK_PLAN.md`](./VLM_DECISION_MODEL_BENCHMARK_PLAN.md) · [`bench-results/vlm-decision/report.md`](../../bench-results/vlm-decision/report.md)
> 执行环境：**纯本机执行（不上 Vast.ai）**，AMD Radeon 880M / 16 GB 共享内存 / 20 线程 CPU，私有样张不出本机
> 创建日期：2026-12-08
> 结项日期：2026-12-09
> 状态：**已完成（定案：No-Go，收口至 512px + 4B 紧凑 GBNF + 强 VLM 引导 + 白盒 `Δε` 路线）**

---

## 0. 背景与本轮唯一目标

Phase 1 评测受限于仓库锁定的旧版 `llama.cpp b7042`（不含 `qwen35` 架构与 `/v1/systemone`）和旧版 Python `transformers 4.57.6`，**未能跑通任何一个真正的类 Jev 多模态决策模型**，仅测了纯生成式 `Qwen3-VL-4B` 的变体（最佳为 A-c：512px / 准确率 75.4% / Macro-F1 0.389 / Absent FPR 18.8% / 6.1 s）。

本轮 Phase 2 **只解决一个核心问题**：在本机隔离环境中，把真正的开源多模态决策模型（自带 Decision Head、单次前向输出校准概率）在**同一份 126 条黄金真值集**上跑出真实数据，明确回答：
1. 它们能否把 **Absent FPR 压进 < 10%**、**Order Flip Rate 压进 < 10%**？
2. 它们在 **NSFW 题材（`01.png` / `02.png`）** 上是否会出现拒判或概率塌缩？
3. 若精度和 NSFW 均过关，本机 Vulkan（GGUF）耗时能否压进 **< 5 s**，值不值得升级仓库的 `llama.cpp` 运行时？

---

## 1. 参评模型清单（按优先级顺序执行）

| 顺位 | 候选模型 | 权重来源 | 参数量 | 本机运行方式 |
| :---: | :--- | :--- | :---: | :--- |
| **1** | **`d3-nano`**（优先快跑） | [`vllm-sr/d3-nano`](https://huggingface.co/vllm-sr/models)（Apache-2.0） | 2.21B | 隔离 Python venv（`transformers==5.17.0` + CPU torch，内存约 4.5 GB） |
| **2** | **`d3-mini`**（主力候选） | [`vllm-sr/d3-mini`](https://huggingface.co/vllm-sr/d3-mini)（Apache-2.0） | 4.54B | 先用隔离 Python venv 测精度/NSFW（内存约 9 GB）；过关后再用新版 `llama.cpp` / LM Studio 测 [`turintech/d3-mini-Artemis-GGUF`](https://huggingface.co/turintech/d3-mini-Artemis-GGUF) 的 880M Vulkan 耗时 |
| **3** | **`VLX-Decide-2B`**（可选加测） | [`om-ai-lab/VLX-Decide`](https://github.com/om-ai-lab/VLX-Decide)（[arXiv:2612.11416](https://arxiv.org/html/2612.11416v1)） | 2B | 若公开权重可直接从 HF/GitHub 拉取，纳入同一 Python 评测脚本同测 |

> **内存安全守则（16 GB 机）**：运行 `d3-mini`（4.54B BF16/FP16）前，先关闭本机 `sd-server` 与旧 `llama-server`，确保可用物理内存 ≥ 11 GB，避免触发 Windows 大量页面交换拖慢推理。

---

## 2. 评测集与输入口径（与 Phase 1 严格对齐）

1. **复用黄金真值集**：直接读取 `bench-results/vlm-decision/dataset.json`（12 张图 / 126 条从句），保证数字可直接与 Phase 1 同表对比。
   - 对 Phase 1 标记的疑点样本（`g4_300af9da_02` 全组、`rich visible oil brushstrokes` 的 `meta` 归类），**保留原始口径跑完主表**，同时在报告附录中单列「人工复核剔除歧义样本后的修正分」，避免破坏纵向可比性。
2. **统一输入分辨率**：全部输入图片按 **短边 512px 等比缩放（不裁切）** 送入模型（Phase 1 已证实 512px 为速度与精度最优甜点）。
3. **双统计口径（五分类 + 三分类）**：
   - **主口径（五分类）**：与 Phase 1 一致——`hit` / `partial` / `miss` / `distorted` / `non_visual`；
   - **辅助口径（三分类 + 元词）**：把 `partial` 与 `miss` 合并为 `incomplete`（`hit` / `incomplete` / `distorted` / `non_visual`），额外输出一份三分类 Macro-F1，用于验证“到底是因为模型不行，还是五分类里 `partial` 边界过碎”。
4. **必做顺序翻转测试（Order-Flip Test）**：
   - 对全部 126 条从句分别用**正序选项**（`hit → partial → miss → distorted → non_visual`）和**逆序选项**（`non_visual → distorted → miss → partial → hit`）各跑一遍，计算语义翻转率（Order Flip Rate）与逆序 Absent FPR。

---

## 3. 分步执行计划（给 Coding 专员）

### Step 1：搭建本机隔离 Python 环境（不污染现有环境）
```powershell
python -m venv .tmp\venv-d3
.tmp\venv-d3\Scripts\pip install --upgrade pip
.tmp\venv-d3\Scripts\pip install "transformers==5.17.0" torch torchvision pillow safetensors accelerate huggingface_hub
```
- 核对 `vllm-sr/d3-nano` 与 `vllm-sr/d3-mini` 的 `README.md` 调用方式（`AutoModel.from_pretrained(..., trust_remote_code=True)`），先用 1 张图（`20261208-082406-j_300af9da/01.png`）跑通最小烟雾测试，确认单次前向能正常返回每个选项的校准概率分布且无报错。

### Step 2：在隔离 venv 里跑完 `d3-nano` → `d3-mini`（→ 可选 `VLX-Decide-2B`）全量 126 条评测
- 脚本统一写在 `.tmp/bench-local-jev/run_local_jev.py`；
- 原始逐条输出落盘 `bench-results/vlm-decision/raw/<model>.jsonl`（包含：`id`、`truth`、`predicted`、`probs`、`reverse_predicted`、`latency_ms`、`peak_rss_mb`）；
- **单图批量调用**：利用 Decision 3.0 原生的“读图一次并发答多题（State once）”接口，将单张图的全部从句一次传入，严禁拆成逐条重复编码图片。

### Step 3：条件触发——880M Vulkan 真实端侧耗时实测（仅在 Step 2 精度与 NSFW 过关后执行）
仅当 `d3-mini` 或 `d3-nano` 在 Step 2 同时满足：
- **NSFW 组 0 拒判、无明显概率塌缩**；
- **Absent FPR < 10%**（或显著优于 Phase 1 基线 15.6%）；
- **Order Flip Rate < 10%**；

才进入本步：
1. 检查本机是否已安装 LM Studio，或从 `ggml-org/llama.cpp` 下载最新支持 `qwen35` + `/v1/systemone` 的 Windows Vulkan release 解压至 `.tmp/llama-d3/`；
2. 拉取 [`turintech/d3-mini-Artemis-GGUF`](https://huggingface.co/turintech/d3-mini-Artemis-GGUF)（`Q5_K_S` 或 `Q4_K_M`）；
3. 在 512px 下对 12 张图实测 **AMD Radeon 880M（Vulkan）单图热态中位耗时**、**峰值内存**以及与 Python BF16 输出的**一致率**。

### Step 4：生成汇总报告 `bench-results/vlm-decision/report-jev-local.md`
报告必须包含与 Phase 1 直接对齐的总对比表：

| 候选 | 五分类 Acc | 五分类 Macro-F1 | 三分类 Macro-F1 | Absent FPR | 逆序 FPR | Order Flip | NSFW 组 | 单图中位耗时（设备） | 峰值内存 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Phase 1 Baseline（4B JSON，原图） | 69.8% | 0.527 | — | 15.6% | — | — | 100% | 42.2 s (880M) | — |
| Phase 1 A-c（4B 编号状态词，512px） | 75.4% | 0.389 | — | 18.8% | — | — | 100% | 6.1 s (880M) | — |
| `d3-mini`（4.5B GGUF，512px，原始） | **81.7%** | **0.566** | — | 18.8% | — | **0.8%** | 100% (7/7, 0 拒判) | 28.0 s (880M b12977) | — |
| `d3-mini`（4.5B GGUF，512px，阈值 0.60） | 77.8% | — | — | **3.1%** | — | **0.8%** | 100% (7/7, 0 拒判) | 28.0 s (880M b12977) | — |
| `d3-nano`（2.2B，512px） | 仅 CPU 试跑（假 hit 置信中位 0.824，阈值过滤无效） | — | — | — | — | — | — | — | — |
| `VLX-Decide-2B`（可选） | 未拉取（权重已确认公开 `omlab/VLX-Decide-1.0-2B`，因主线已定案跳过） | — | — | — | — | — | — | — | — |

> 完整实测记录留存于本机（不入库）：`bench-results/vlm-decision/report-jev-local.md`。

---

## 4. 决策收口规则（Go / No-Go）

- **Go（切向类 Jev 路线）**：`d3-mini` / `d3-nano` / `VLX-Decide-2B` 中任一模型满足 **Absent FPR < 10%、Order Flip < 10%、NSFW 无拒判**，且 GGUF 在 880M 上 **< 5 s** → 正式立项升级 `llama.cpp` 引擎并接入 `/v1/systemone` 成为默认黑盒主判官。
- **No-Go（彻底定案现有路线）**：若上述类 Jev 模型在 NSFW 题材出现拒判/塌缩，或精度/耗时并未满足上线门槛 → 停止追逐端侧专用决策模型，直接落地 **“512px 等比缩放 + 4B 紧凑 GBNF 输出 + 优先引导复用创作助手强 VLM + 白盒 `Δε` 2×2 交叉诊断”**。

---

## 5. 实测结论与最终定案（No-Go）

**最终结论：No-Go——暂不升级 `llama.cpp` 运行时，不引入类 Jev 专用决策模型，正式收口至现有 4B 轻量提速 + 强 VLM 引导 + 白盒 `Δε` 路线。**

### 5.1 关键实测验证（已证伪与已证实）
1. **路径打通事实**：Windows 上无 AMD ROCm PyTorch 路径，但将 `llama.cpp` 升级至 `b12977` 后已支持 `qwen35` 架构与 `/v1/systemone`（需搭配 `ggml-org/vllm-d3-mini-GGUF` 的 `mmproj-vllm-d3-mini-Q8_0.gguf` 与 `--batch-size 4096`，`turintech/d3-mini-Artemis-GGUF` 本身不含视觉投影）。
2. **类 Jev 的真实优势**：`d3-mini` 的 **Order Flip Rate 仅 0.8%**（远优于 Phase 1 裸 Logit 的 23.8%），物体类假命题 **0/14 零误判**，NSFW 组 7/7 无拒判，证实专用 Decision Head 确实消除了选项位置偏置。
3. **否决上线的 3 条硬依据**：
   - **耗时远超红线（28.0 s vs < 5 s）**：比 Phase 1 4B 批量方案（6.1 s）慢 4.6 倍；且因 Decision 3.0 双向注意力不支持 Prefix Cache，多从句场景下耗时随从句数近似线性增长。
   - **细粒度短板未补齐**：`distorted`（解剖/结构崩坏）全类 F1 为 0；动作类假命题误判 6/11（55%），虽然置信度阈值 0.60 可把 Absent FPR 压至 3.1%，但属于同批 126 条样本内调参（存在过拟合风险），且以总准确率下降 3.9 个百分点（牺牲约 5–10 条真 `hit` 召回）为代价。
   - **工程 ROI 倒挂**：为换取一个仍无法识别 `distorted` 且耗时 28 s 的「本地高精档」，需要承担升级回归全套 `llama.cpp`、维护 `/v1/systemone` 新链路、以及让用户额外下载 ~3.5 GB 权重 + `mmproj` 的长期成本；而用户愿意等待或追求高精复盘时，直接复用已配置的云端强 VLM 既更快又更准。

### 5.2 最终落地执行清单（按优先级）
1. **P0（已落地）**：修正 Phase 1 缩放脚本口径（`run-resolution.mjs` 实测按**长边**而非短边缩放）后，在 `server/local-gpu/mask.js` 新增纯 JS `resizeImageToPng`，在 `server/prompt-engine/vlm-eval.js` / `vlm-scorer.js` 按后端分层降采样：
   - **本地 4B 默认长边上限 `768px`**（`LOCAL_VLM_MAX_EDGE = 768`，~352 视觉 token、预填 ~3.2 s，保住常见画幅短边 ≥ 512px，避免压糊文字与人脸）；
   - **云端 / 创作助手强 VLM 保持长边上限 `1536px`**（`ASSISTANT_VLM_MAX_EDGE = 1536`）+ 完整 JSON 输出（保留 `evidence` 与 `bbox` 细节能力）。
2. **P1（已落地）**：在 `server/prompt-engine/vlm-eval.js` 新增本地 4B 专用**紧凑编号状态词 GBNF 模式**（`1:hit 2:miss ...`，兼容回落 JSON 解析），并在 `server/prompt-engine/vlm-runtime.js` 透传 `grammar` 字段至 `llama-server`，消除生成式 JSON 偶发整图哑火问题；`test/tags-host.mjs` 已补齐单测（37/37 通过）。
3. **P2（后续按需）**：UI 层在复盘入口**优先引导复用创作助手已配好的强 VLM** 处理复杂动作与解剖崩坏核查，并与白盒 `Δε` 2×2 交叉诊断联动。

### 5.3 远期重评触发条件
仅当未来 `llama.cpp` 的 `/v1/systemone` 实现**单图视觉特征缓存（单图编码一次、多题复用）**并能将 880M 端侧单图耗时压进 **< 5 s** 时，才重新开启类 Jev 端侧判官立项；此前不再投入。

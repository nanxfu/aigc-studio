# Wan 2.2 Rapid AIO 高精度量化（Q6_K）与 NSFW 离线配音（MMAudio）升级计划

- **日期**：2026-12-10
- **状态**：待实施（可交由 Coding Agent 执行）
- **关联文档**：`docs/plans/OPEN_VIDEO_WORKER_DELIVERY_PLAN.md`、`docs/archive/reports/MINIMAX_H3_FLASH_4B_BASELINE_20261204.md`

## 1. 背景与前期调研结论

1. **为什么优先升级 `Wan 2.2 Rapid AIO`，而不是新增 `SulphurAI/Sulphur-3` 独立模型**：
   - `SulphurAI/Sulphur-3` 是 MiniMax H3 的 33B 全量微调去审查底模（BF16 40.2 GB，无内置步数蒸馏），社区实测动态幅度弱于原版 H3 且推理耗时高；仓库已接入的 `minimax-h3-10eros-nsfw`（`TenStrip/10Eros-Max v1.0`）本身已融合 Sulphur-3 + 8 步 Turbo，但 RTX 4090 上 5.27s 仍需 **255.5 s**（纯算力约 `$0.039/条`）。
   - `HyperFlow H3 Flash`（14B 剪枝 6 步，`q4-4b` 档 4090 上 480p 仅 **81 s**）适合做通用有声主力，但因删减了原版 H3 的 3 个 DiT block 并做了低秩分解，目前无现成 NSFW 融合底模，且常规 H3 LoRA 无法直接加载（需要专用 block 重映射加载器）。
   - 相比之下，`wan22-rapid-aio-nsfw`（v10）在 RTX 3090（`$0.2718/h`）上热态仅 **85.5–95.3 s**（纯算力约 `$0.0065/条`）、峰值显存仅 **12,054 MiB**，动作流畅度与性价比最优；且 24GB 卡尚有约一半显存余量，适合升档量化并补齐 NSFW 拟音/人声配音。

## 2. 改动范围与工作量评估

总体属于**小到中等改动**（约 6–8 个文件，核心逻辑改动 ~150–200 行，不含大规模重构），拆为两个独立子任务：

### 任务 A：Wan 2.2 Rapid AIO v10 按显存分档（`Q4_K_S` / `Q6_K`）

当前 `models/wan22-rapid-aio-nsfw/backends/diffusers.json` 固定使用 `Q4_K_S`（9.95 GB）。同仓库已提供更高精度 GGUF：

| 档位 | 仓库与文件名 | 体积 | 适用显存 | 说明 |
| :--- | :--- | ---: | :--- | :--- |
| `q4_k_s`（16GB 兜底） | `desirel/WAN2.2-14B-Rapid-AllInOne-GGUF-NSFW-v10` / `wan2.2-i2v-rapid-aio-v10-nsfw-Q4_K_S.gguf` | 9.95 GB | 16 GB | 现有基线（SHA256 `5e2d1506fcf581ec8ce0ef884d89340acc322b9a1644e17c74f6eac6c12a9b49`） |
| `q5_1`（可选） | 同仓库 / `wan2.2-i2v-rapid-aio-v10-nsfw-Q5_1.gguf` | 12.6 GB | 16–24 GB | SHA256 `379642e9ea45d480032cd7567eb35cf99c58f2fd133a3ad5881ed87fd2019485` |
| **`q6_k`（24GB+ 推荐）** | 同仓库 / `wan2.2-i2v-rapid-aio-v10-nsfw-Q6_K.gguf` | 13.7 GB | 24 GB+ | 皮肤质感、人脸稳定性与暗部噪点改善最明显（需在接入前核验最新 SHA256） |

**具体实现**：
1. 在 `models/wan22-rapid-aio-nsfw/backends/diffusers.json` 的 `videoAssets` 中增加显存分档配置（参考 `video_ltx25.py` 的 `quantTier` 自动选档模式）：
   - `< 22 GB` VRAM：走 `wan2.2-i2v-rapid-aio-v10-nsfw-Q4_K_S.gguf`；
   - `>= 22 GB` VRAM（RTX 3090 / 4090 / 5090）：默认走 `wan2.2-i2v-rapid-aio-v10-nsfw-Q6_K.gguf`（总下载量约 17.2 GB）。
2. 在 `worker/inference/video_wan22.py` 读取 `highNoiseTransformer` 时接入显存分档解析，并保持用户自定义底模覆盖槽（`custom_ckpt`）最高优先级。
3. 可选：24GB+ 档同步评估将 `textEncoder` 从 `umt5-xxl-encoder-Q4_K_M.gguf` 升至 `Q5_K_M` 或 `Q8_0`（视实测显存余量决定）。
4. 更新 `models/wan22-rapid-aio-nsfw/spec.json` 描述与 `downloadGb`，运行 `npm run models:build` 和 `npm run contract:gen` 同步生成文件（**禁止手改 `*.generated.js` 与 `worker/contract.json`**）。

### 任务 B：MMAudio 离线配音接入社区 NSFW 微调预设

当前 `worker/inference/video_audio_v2a.py` 默认使用 `large_44k_v2`，对亲密场景的喘息/呻吟发声覆盖不足；但其已完整实现 `resolve_v2a_checkpoint_path()`（支持 HF `repo + file` 与 `.safetensors`）和 `large_44k` 架构。

**目标权重**：
- **Repo**：`GiorgioV/NSFW_MM`（基于 `cloud19/NSFW_MMaudio` / `phazei/NSFW_MMaudio` 的 FP16 优化版，MIT 许可）
- **File**：`mmaudio_large_44k_nsfw_gold_8.5k_final_fp16.safetensors`（**2.06 GB**）
- **SHA256**：`f30ab5d3aa0add25fa6c5894a00fa72bad28673125a1618e1c082b70ed7b573a`
- **架构要求**：**必须使用 `variant = "large_44k"`**（不可与 `large_44k_v2` 混用）
- **推荐默认负面词**：`singing, music, talking`（避免误生成背景音乐或乱码说话）

**具体实现**：
1. **Worker & Host 契约**：
   - 在 `worker/inference/video_audio_v2a.py` 中允许预设或显式参数切换 `variant`（`large_44k_v2` / `large_44k`），并确保选用 `NSFW_MM` 预设时自动切到 `large_44k` 且带上默认负面词（若用户未手填）。
   - 检查 `server/jobs/submit.js` 与 `server/jobs/dispatcher.js` 透传 `v2a` 预设/权重/负面词/独立 seed 字段。
2. **前端 UI（`web/studio/rail/StyleSection.jsx`、`web/dict/zh.js`、`web/dict/en.js`、`web/logic/generate.js`）**：
   - 在现有离线配音区域增加轻量「配音模型预设」选择：
     - 通用拟音（默认 `MMAudio large_44k_v2`）
     - 社区亲密/NSFW 人声拟音（`NSFW_MM · large_44k`，按需从 HF 拉取，不随安装包分发）
     - 自定义权重（保留现有自定义槽）
   - 选 NSFW 预设时自动填充/提示负面词 `singing, music, talking`。
3. **可选 P2 体验增强（可单独排期）**：
   - 支持对已生成视频做「仅重配音（换 V2A Seed）」：MMAudio 热态仅 **2.7 s + 0.11 s 混流**，大幅降低 V2A 抽卡成本。

## 3. 验收与门禁清单

1. **离线门禁（必跑，遵循 `AGENTS.md`）**：
   - `npm run models:build && npm run contract:gen`
   - `npm run check`（Biome / `models:check` / `contract:check` / client / host / worker 单测 / `build:web`）
   - `npm run lint:py && npm run typecheck:py`
   - `npm run typecheck`
   - 补充单测：覆盖 `wan22-rapid-aio-nsfw` 在 16GB vs 24GB 显存下的 GGUF 自动选档，以及 `NSFW_MM` 预设自动绑定 `large_44k` 与 SHA256 校验。
2. **Vast.ai 真卡冒烟（按 `AGENTS.md` 复用单实例规则）**：
   - 使用 `tools/vast-exp.mjs provision` → `submit` → `pull` → `destroy`（禁止对未验证脚本直接用 `run`）。
   - 在单张 RTX 3090（24GB）上验证：
     1. `Q6_K` 49 帧 832×480 的峰值显存、冷载耗时、稳态推理耗时与画质对比（对照 `.tmp/vast-exp/compare-01/wan22-rapid/`）；
     2. 串联 `GiorgioV/NSFW_MM`（`large_44k`）配音的显存峰值、热态耗时与人声/喘息同步效果；
     3. 拉取成片后销毁实例并确认无残留计费实例。

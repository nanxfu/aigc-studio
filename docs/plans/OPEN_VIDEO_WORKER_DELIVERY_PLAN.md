# 开源视频模型统一 Worker 骨架与 Wan 2.2 I2V A14B 交付方案

> **文档定位**：面向开发专员的端到端交付设计文档（Implementation Spec），可直接按章节拆单实现与验收。
>
> **上游 PRD**：`docs/plans/custom_lora_and_video_plan.md`（Phase 3 策略底座已落地，本文档补齐从模型卡、Worker 推理管线、Host 调度到前端 UI 的完整闭环）
>
> **架构基线**：`aigc-studio` v0.19.1 · 协议 `PROTOCOL_VERSION = 2.0.0` · **零 ComfyUI 依赖**
>
> **制定日期**：2026-12-06

---

## 1. 交付目标与范围边界

### 1.1 已确定的产品与架构决策
1. **分批节奏**：先搭建**统一视频 Worker 骨架**（`tool: "video"` 协议 + MP4 二进制产物链路 + `VideoBackend` 插件化接口），**首批一步到位接入 `Wan 2.2 I2V A14B`**（含双专家分阶段混挂、自定义 LoRA 动态注入、MagCache/NAG、Conditioning 2 MB 缓存与离线批量排单）；**第二批再按同一骨架接入 `LTX-2.5 Q4 UD`**（本文档同步预留扩展位，不在首期实现）。
2. **目标算力**：**云卡优先**（Vast.ai 24GB+ / Private Worker / Salad），同时兼容本机 24GB+ GPU（RTX 3090/4090/5090）。首期不做 12GB 以下消费级显卡极限裁剪。
3. **双轨共存**：保留现有商业视频 API（硅基流动 `MiniMax-H3`）路径不破坏；自托管开源视频模型通过 `models/<id>/spec.json` 注册，与商业 API 共用前端 Shot Studio（转视频、VLM 图转影、Shot Strip 尾帧续写与 FFmpeg 拼接导出）。

### 1.2 现状与缺口清单
以下 Phase 3 策略模块已存在于仓库中，**禁止重复造轮子，必须直接复用**：
- `worker/inference/video_native.py`：`RuntimeLoraHook`、`attach_runtime_lora_hooks`、`detach_runtime_lora_hooks`、`resolve_wan22_split_phase`、`resolve_ltx_text_encoder_route`、`ConditioningCache`（当前零推理引用，待接线）。
- `worker/inference/quant_accel.py`：MagCache 动作保护、CFG=1 NAG、LTX FFN Chunking、RTX 5090 `nvfp4_ready` 能力位（待接线）。
- `server/providers/vast-host-selector.js`：`video-wan22` 画像（24GB VRAM / ≥64GB RAM / ≥500Mbps 硬过滤 + 5090/48G 1.5× 性价比推荐）。
- `shared/offline-batch.js` & `server/jobs/queue.js`：`planOfflineBatch` 批量去重预编码清单 + `createIdleAutoStopWatchdog` 空闲 4 分钟自动停机。
- `shared/lora-recipes.js`：原生支持 `{ highNoise, lowNoise }` 双专家 LoRA 槽。

**本次交付需要补齐的 6 个工作包（WP1–WP6）**：
1. **WP1 契约与模型卡注册**：协议新增 `tool: "video"`，注册 `models/wan22-i2v-a14b/`。
2. **WP2 Worker 统一视频骨架与 MP4 产物链路**：`validator.py` + `artifacts.py` + `daemon.py` + `video_runner.py` 抽象层。
3. **WP3 Wan 2.2 A14B 原生推理后端**：GGUF/FP8 加载、UMT5 批量预编码卸载、双专家 Split-Phase 路由、Runtime LoRA Hook、MagCache/NAG、VAE Tiling + MP4 编码。
4. **WP4 Host 双轨调度与云卡闭环**：`submit.js` + `dispatcher.js` + `/health` 能力协商 + `vast-host-selector` 自动切画像。
5. **WP5 前端最小增量交互**：自托管视频模型展示、Wan 2.2 三档模式（极速/主力/纯原版）、双专家 LoRA 槽绑定与费用/耗时提示。
6. **WP6 镜像、CI Parity 离线测试与真机验收**：`Dockerfile.video`、全量离线单测与 Vast.ai RTX 4090 真机端到端验证。

---

## 2. 系统端到端数据流

```mermaid
flowchart LR
  UI["Web Shot Studio<br/>选 Wan 2.2 / 首帧 / 档位 / 双专家 LoRA"] --> Submit["Host submit.js<br/>校验参数与双专家 LoRA 兼容性"]
  Submit --> Queue["JobQueue + offline-batch.js<br/>生成预编码清单 / 自动停机看门狗"]
  Queue -->|preset.cloud 存在| CloudAPI["server/video-api.js<br/>硅基流动 MiniMax-H3"]
  Queue -->|自托管 mediaType=video| Dispatch["Host dispatcher.js<br/>POST /generate (tool=video)"]
  Dispatch --> Validator["Worker validator.py<br/>校验 video 载荷与首帧头"]
  Validator --> Daemon["Worker daemon.py<br/>job.tool == 'video'"]
  Daemon --> Runner["worker/inference/video_runner.py<br/>VideoBackendRegistry"]
  Runner --> Wan22["Wan22VideoBackend<br/>UMT5预编码卸载 → High/Low双专家<br/>RuntimeLoraHook + MagCache/NAG"]
  Wan22 --> Artifacts["worker/jobs/artifacts.py<br/>video_bytes 落盘 0.mp4"]
  Artifacts -->|GET /artifact Range| Dispatch
  Dispatch -->|probeMp4Size + 归档| Workspace["工作区 01.mp4 + meta.json<br/>回流 Shot Strip 接力条"]
```

---

## 3. 分模块详细实施规范

### WP1：契约扩展与模型卡注册

#### 1.1 共享契约（`shared/contract.js`）
- `PROTOCOL.daemon.requestTools`：追加 `'video'`，变为 `['generate', 'upscale', 'remove-bg', 'pbr', 'depth', 'relight', 'mesh3d', 'video']`。
- `VIDEO` 常量扩展自托管参数边界（保留现有商业 API 字段不破坏）：
  ```js
  native: Object.freeze({
    modes: Object.freeze(['fast', 'balanced', 'quality']),
    defaultMode: 'balanced',
    fps: Object.freeze({ min: 8, max: 30, default: 16 }),
    numFrames: Object.freeze({ min: 17, max: 161, step: 4, default: 81 }), // Wan 2.2: 4k+1，81帧@16fps ≈ 5s
    maxWidth: 1280,
    maxHeight: 1280,
    sizeStep: 16,
    maxLorasPerStage: 4,
    firstFrameMaxBytes: 16 * 1024 * 1024,
  }),
  ```
- 运行 `npm run contract:gen` 同步更新 `worker/contract.json` 与 `protocol/schema.json`（**严禁手改生成文件**）。

#### 1.2 模型卡注册（`models/wan22-i2v-a14b/`）
新建目录 `models/wan22-i2v-a14b/`：
- `spec.json` 关键字段：
  - `id`: `"wan22-i2v-a14b"`
  - `label`: `"Wan 2.2 I2V A14B"`
  - `family`: `"Wan"`（与 `shared/lora-card.js` 架构指纹识别口径一致）
  - `mediaType`: `"video"`
  - `category`: `"video"`
  - `promptStyle`: `"natural"`
  - `supportsReference`: `true`（首帧槽）、`supportsNegative`: `true`、`supportsChinese`: `true`
  - `providers`: `["vast", "private-worker", "salad", "local-gpu"]`
  - `vastProfile`: `"video-wan22"`（驱动 Vast.ai 选机强制启用 24G VRAM / ≥64G RAM / ≥500Mbps 硬过滤）
  - `video` 能力块：
    ```json
    {
      "kind": "native",
      "backend": "wan22",
      "supportsFirstFrame": true,
      "supportsLastFrame": false,
      "maxReferences": 1,
      "supportsDualExpertLora": true,
      "modes": ["fast", "balanced", "quality"],
      "defaultMode": "balanced",
      "fps": 16,
      "duration": { "min": 3, "max": 8, "step": 1, "default": 5 },
      "resolutions": ["480p", "720p"],
      "defaultResolution": "480p",
      "ratios": ["16:9", "9:16", "1:1"],
      "defaultRatio": "16:9"
    }
    ```
- `backends/diffusers.json`：登记 Wan 2.2 资产清单（主干 High/Low GGUF `Q4_K_M` 与 FP8 备选、UMT5-XXL GGUF `Q4_K_M` 3.5 GB、Wan2.1/2.2 VAE、LightX2V Low-Noise / High-Noise 蒸馏 LoRA 仓库与文件 SHA-256 校验位）。
- 更新 `tools/build-assets.mjs`（如当前校验脚本只允许 image 字段，需放行 `mediaType: 'video'` 与 `video` 块），运行 `npm run models:build` 生成 `shared/models.generated.js`，并用 `npm run models:check` 校验通过。

---

### WP2：Worker 统一视频骨架与 MP4 产物链路

参照现有 `mesh3d`（`tool == "mesh3d"`）架构范式，保证视频推理不污染现有生图 `LoaderRegistry`：

#### 2.1 二进制产物落盘（`worker/jobs/artifacts.py`）
- 新增 `MEDIA_TYPE_MP4 = "video/mp4"`。
- `PAYLOAD_KINDS` 追加 `"video_b64": ("mp4", MEDIA_TYPE_MP4)`。
- 在 `materialize_results()` 中对称支持 `video_bytes`（直接写 `<root>/<job_id>/<index>.mp4`，避免 20–50 MB 视频走 base64 编码放大内存；`result_mode != "binary"` 时回退转 `video_b64`）。
- 产物元数据自动补充 `media_type: "video/mp4"`、`artifact_file: "0.mp4"`、`bytes`、`sha256`。

#### 2.2 协议校验（`worker/transport/validator.py` & `worker/transport/http_server.py`）
- `REMOTE_TOOLS` 追加 `"video"`，新增常量 `VIDEO_TOOL = "video"`。
- 新增 `validate_video_spec(spec, *, limits_for)`：
  - 校验 `video.backend`（当前白名单 `("wan22",)`，后续扩 `"ltx25"`）、`video.mode`（`fast`/`balanced`/`quality`）、`video.width`/`height`（16 的倍数且不超过上限）、`video.num_frames`（`4k+1`）、`video.fps`。
  - 校验首帧图片（复用现有参考图头解析，限制 ≤16 MB）。
  - 校验 `video.loras`：支持扁平列表或 `{ high_noise: [...], low_noise: [...] }`，校验每个槽位数量 ≤ `maxLorasPerStage`、权重范围与合法来源（本地白名单路径或 Civitai/HF/ModelScope HTTPS 白名单直链，复用 `worker/inference/loaders/diffusers.py` 的 URL 安全校验）。
  - 校验 `video.privacy_mode`（布尔值）与 `video.preencode_prompts`（可选离线批量预编码列表）。
- `/health` 接口的 `capabilities` 新增 `video` 能力声明：
  ```json
  "video": {
    "models": ["wan22-i2v-a14b"],
    "backends": ["wan22"],
    "nvfp4Ready": false,
    "sageAttention": true
  }
  ```

#### 2.3 统一视频调度器（新增 `worker/inference/video_runner.py` & 接入 `worker/daemon.py`）
- 设计 `VideoBackend` 协议基类（顶层零重库导入，遵循 Worker 懒加载原则）：
  - `name: str`（如 `"wan22"`、预留 `"ltx25"`）
  - `preencode_batch(prompts, *, negative_prompt, privacy_mode, has_nsfw_lora) -> list[Path]`
  - `generate(job, *, progress_cb, cancel_check) -> list[dict]`（返回含 `video_bytes`、`width`、`height`、`fps`、`num_frames`、`duration`、`seed`、`seconds`、`execution_report` 的结果列表）
  - `unload() -> None`（释放显存与系统内存）
- 在 `worker/daemon.py` 任务主循环中，紧接 `if job.tool == MESH3D_TOOL:` 之后新增 `if job.tool == VIDEO_TOOL:` 独立分支：
  - 先卸载常驻的生图扩散 pipeline（防止与 24GB 视频主干抢显存）；
  - 调用 `run_video_job(job)` → `_attach_execution_report` → `materialize_results` → `JOB_STORE.set_results` → `_finish_job`。

---

### WP3：Wan 2.2 I2V A14B 轻量原生推理后端（零 ComfyUI）

新增 `worker/inference/video_wan22.py` 实现 `Wan22VideoBackend`，将 Phase 3 已有策略模块全量接线：

#### 3.1 资产下载与缓存（8 路分片断点续传）
- 复用 `worker` 缓存目录，对 14B 双专家权重（GGUF `Q4_K_M` 合计 ~16–20 GB）与 UMT5-XXL `Q4_K_M`（3.5 GB）启用**8 路 HTTP Range 分片并发下载 + SHA-256 校验**（参考 `docs/archive/reports/LTX25_CLOUD_COST_EXPERIMENT_20261204.md` 验证过的 64 MiB 分块策略，将 20 GB 下载压进 5 分钟内）。
- 自定义 LoRA 支持按 SHA-256 缓存至 `<cache>/loras/`，支持本机路径与白名单远端直链按需拉取。

#### 3.2 阶段 1：文本编码与 2 MB Conditioning 磁盘缓存
- 接入 `worker/inference/video_native.py` 的 `ConditioningCache`：
  1. 对当前任务（及可选 `preencode_prompts` 整批队列）按 `(model_id, prompt, negative_prompt)` 查缓存；
  2. 命中则跳过文本编码器加载（**0 显存、0 耗时**）；
  3. 未命中则按需加载 UMT5-XXL GGUF `Q4_K_M`（或 FP8），一次性编码全部未命中 Prompt 落盘为 `~2 MB` `.pt` 缓存文件，随后**立即彻底卸载 UMT5 并 `gc.collect() + torch.cuda.empty_cache()`**。

#### 3.3 阶段 2：Wan 2.2 双专家 Split-Phase 路由与动态 LoRA
- 调用 `resolve_wan22_split_phase(mode, high_noise_loras=..., low_noise_loras=..., has_action_or_nsfw_lora=..., negative_prompt=...)` 生成执行计划 `Wan22SplitPhasePlan`：
  - **`fast`（极速试错）**：总计 8 步（4+4，官方 `boundary_ratio = 0.9` + `flow_shift = 5.0` 下 High 3–4 步 + Low 4–5 步，匹配 4 步 Lightning 蒸馏训练步数），双阶段全挂 LightX2V 蒸馏，CFG=1.0，**强禁 MagCache**，有负向词时自动开 NAG。
  - **`balanced`（分段非均匀 `sigmas` 混挂主力，Round 6 定版）**：严格保持官方 `boundary_ratio = 0.9` + `flow_shift = 5.0`，通过 `_build_piecewise_wan22_sigmas(8, 4)` + `FlowMatchEulerDiscreteScheduler(shift=1.0)` 精确切分高噪段（`sigma: 1.0 → 0.9167`，8 步原版 `CFG = 3.5` 保动作）与低噪段（`sigma: 0.8995 → 0.4885 → 0.0`，4 步 LightX2V 蒸馏 `CFG = 1.0` 跳过冗余 `uncond`，有负向词开 NAG），关闭 MagCache；81 帧热推从 24 步纯原版的 `617.22 s` 压缩至 **`308.63 s`**（2.00× 提速，无重影无条纹）。传入 `piecewiseSigmas: false` 或 `cleanBaseline: true` 可一键回退 24 步（12+12）双原生 `CFG = 3.5` 基线。
  - **`quality`（纯原版主力精出，Round 7 定版）**：总计 24 步（12+12），双专家均走原生 `CFG = 3.5`、零蒸馏、零 MagCache；Round 7 挂肌肉 LoRA 81 帧热推 **`649.74 s`**（~10.8 分钟），为肉眼观感最优的实用纯原版档位。
- **GGUF 动态 LoRA 注入**：通过 `video_native.py` 的 `attach_runtime_lora_hooks()` 将用户的 `.safetensors` LoRA 解析为 `LoraAdapterSpec` 旁路挂载到量化线性层，**严禁静态融合**；单次推理结束后调用 `detach_runtime_lora_hooks()` 恢复纯净底座，保证下一任务零串味、零重载。
- **算子加速**：检测到 `sm_80+` 且 `sageattention` 可用时自动切换 8-bit SageAttention，不可用时静默回退 PyTorch SDPA 并写入 `execution_report`。

#### 3.4 阶段 3：VAE Tiling 解码与 MP4 封装
- 启用 Wan VAE 时空分块解码（Tiling），将 Latent 解码为 RGB 帧序列。
- 使用 `imageio-ffmpeg`（或系统 `ffmpeg`）将帧序列无损/高质量封装为兼容浏览器 `<video>` 播放器的标准 MP4：`libx264`、`-pix_fmt yuv420p`、`-crf 18`、`-movflags +faststart`，输出 `video_bytes`。
- 每完成 1 步去噪通过 `progress_cb` 回报进度（含当前阶段 `preencode` / `high_noise` / `low_noise` / `vae_decode` / `encode_mp4`），并响应取消信号及时中断释放显存。

---

### WP4：Host 双轨调度与云卡闭环

#### 4.1 入队校验（`server/jobs/submit.js`）
- 将当前仅在 `cloudPreset.mediaType === 'video'` 中执行的视频校验提取为公共函数 `validateVideoSubmission({ preset, request, ... })`，同时服务商业 API 与自托管视频预设。
- 自托管视频预设额外校验并落盘入队字段：`videoMode`（`fast`/`balanced`/`quality`）、`videoFps`、`videoNumFrames`、`loras`（拆分为 `highNoise` / `lowNoise` 并按 `shared/lora-card.js` 检查底座家族必须是 `Wan`，不兼容直接硬拦截）。

#### 4.2 远端派发（`server/jobs/dispatcher.js`）
- 在非 `cloud` 预设派发入口新增分支：当 `preset.mediaType === 'video'` 时走 `dispatchRemoteVideo(queue, job, preset)`（对齐 `dispatchRemoteMesh3d`）：
  1. 校验远端 Worker `/health` 的 `capabilities.video.models` 包含 `preset.id`（未支持则明确报 `video_worker_unsupported`，引导用户切云卡或切视频镜像）；
  2. 读取首帧参考图编码为 base64，附带同批待跑的 `preencode_prompts`（从 `planOfflineBatch` 获取）；
  3. 提交 `POST /generate`（`tool: 'video'`），轮询状态并映射阶段进度；
  4. 任务完成后通过 `GET /artifact?id=&index=0` 流式下载 `.mp4` 至临时文件，调用 `server/video-api.js` 已有的 `probeMp4Size()` 校验真实像素尺寸，写入工作区 `01.mp4` 与 `meta.json`（`mediaType: 'video'`）。
- **私有本地 LoRA 同步**：若用户挂载了 `source: 'local'` 的私有 LoRA 且目标是远端云卡，通过已有的 SHA-256 增量上传接口同步到 Worker 缓存后再派发任务（云端已命中 SHA-256 则跳过上传）。

#### 4.3 Vast.ai 选机与离线排单联动（`server/providers/vast-host-selector.js` & `server/jobs/queue.js`）
- 当用户点击「启动云卡并执行队列」且队列中存在 `vastProfile === 'video-wan22'` 任务时，自动以 `video-wan22` 画像调用 `vast-host-selector.js`（硬筛 24GB VRAM / ≥64GB RAM / ≥500Mbps / 拦截高昂上行流量费与 `<6 GB/s` PCIe 矿机），并优先标出高性价比 RTX 5090 / L40S / A6000 Ada。
- 队列跑完后由 `queue.js` 中已挂载的 `idleWatchdog`（默认 4 分钟空闲）自动触发云卡停机释放。

---

### WP5：前端最小增量交互

最大程度复用 Phase 1/2 已完成的 UI 组件，只做精准增量：
1. **模型选择器（`web/studio/modelPicker/`）**：
   - 将 `models.generated.js` 中 `mediaType === 'video'` 的开源视频模型纳入视频分类展示（与 `MiniMax H3` 同栏，以「云卡 / 本机独享」「支持 LoRA」徽标区分商业 API）。
2. **参数面板（`web/studio/rail/ParamsSection.jsx`）**：
   - 选中 Wan 2.2 时，展示三档生成档位（已按 Round 6 RTX 4090 实测数据校准文案与预期耗时/成本）：
     - `极速预览`（8 步双蒸馏，4090 热推约 2 分钟 · `~$0.017`/条）
     - `动作均衡`（默认推荐：分段 8+4 High 原版 + Low 蒸馏，4090 热推约 5 分钟 · `~$0.04`/条）
     - `原版精出`（24 步零加速纯原版，4090 热推约 11 分钟 · `~$0.08`/条）
   - 展示分辨率（480p / 720p）、画幅（16:9 / 9:16 / 1:1）、时长（3–8s）与估算耗时/云卡费用参考。
3. **风格与 LoRA 面板（`web/studio/rail/StyleSection.jsx`）**：
   - 选中 `supportsDualExpertLora: true` 模型时，展示 **动作与构图 · High-Noise** 与 **质感与细节 · Low-Noise** 双槽，直接读写 `shared/lora-recipes.js` 的 `{ highNoise, lowNoise }` 结构。
4. **Shot Studio 零改造复用**：
   - 产物落盘格式与商业 API 完全同构（`mediaType: 'video'` + `.mp4`），因此 Stage「转视频」、VLM「图转影」、底部 Shot Strip 尾帧续写（Extend）与 FFmpeg 无损拼接导出自动全量兼容。

---

### WP6：容器镜像、依赖规范与第二批 LTX-2.5 扩展预留

1. **轻量容器镜像（零 ComfyUI）**：
   - 新增 `worker/requirements-gpu-video.txt`（固定版本声明：`diffusers`、`gguf`、`accelerate`、`imageio-ffmpeg`、可选预编译 `sageattention` wheel）。
   - 新增 `worker/deploy/Dockerfile.video`：采用 `pytorch/pytorch:2.7.1-cuda12.8-cudnn9-runtime`（无 `nvcc` 瘦身基线，支持 Blackwell `sm_120` 如 RTX 5090 / RTX PRO 6000，并由 `vast-host-selector.js` 按视频画像放开 `maxComputeCap: 1200`），严禁引入 ComfyUI 或 `custom_nodes`。
   - 遵循 `AGENTS.md` CI Parity 规则：测试依赖统一登记在 `test/requirements-test.txt`，确保 `python tools/check-test-deps.py` 与 `npm run worker:check` 通过。
2. **第二批 LTX-2.5 扩展预留（首期不实现，仅保接口兼容）**：
   - `video_runner.py` 的 `VideoBackendRegistry` 按 `backend` 字段路由，二期只需新增 `models/ltx-2.5/` 与 `worker/inference/video_ltx25.py`，复用同一套 `tool: 'video'`、`artifacts.py`、Host `dispatcher.js` 及 `video_native.py` 里的 `resolve_ltx_text_encoder_route()` + `quant_accel.py` 的 `ffn_chunks=8`，无需再改协议或前端主链路。

---

## 4. 专员交付拆分与验收标准

### 4.1 推荐并行/串行实施顺序
1. **Milestone 1（契约与模型卡）**：完成 WP1 → 通过 `npm run contract:check` & `npm run models:check`。
2. **Milestone 2（Worker 骨架 + Wan 2.2 后端）**：完成 WP2 + WP3 → 补齐离线单测（所有 `torch`/`diffusers`/`gguf` 导入必须严格按 `AGENTS.md` 加全量 `skipUnless` 门控）。
3. **Milestone 3（Host 调度 + 前端 UI）**：完成 WP4 + WP5 → 补齐 Host 派发单测与前端组件测试。
4. **Milestone 4（容器与真机验收）**：完成 WP6，在 Vast.ai RTX 4090（24GB VRAM / ≥64GB RAM / ≥500Mbps）真机验证闭环。

### 4.2 强制验证门禁（CI & 本地离线）
每次提交前必须全部通过：
- `npm run check`（Biome lint + TypeScript `typecheck` + `lint:deps` + `models:check` + `contract:check` + `test:contract` + `test:client` + `test:host` + `test:worker` + `build:web`）
- `npm run lint:py`（Ruff）
- `npm run typecheck:py`（Astral `ty`）
- `npm run worker:check`

### 4.3 真机端到端验收清单（Definition of Done）
- [x] **选机与启动**：Vast.ai RTX 4090 24GB 实例（Round 1/2：`64485298`；Round 3：`64496051`）创建成功，依赖版本与 `/health` 全部对齐（`worker_profile: "video-runtime"`、`video.models` 含 `wan22-i2v-a14b`、`sageAttention: true`）；8 路并发冷下载与 SHA-256 校验全量资产 **42.913 GB / 185.23 s**（≤ 300 s 达标），`high_fp8` / `low_fp8` 等真实 SHA-256 与 MagCache 校准比值已回填 `models/wan22-i2v-a14b/backends/diffusers.json`。
  - 注：本机无 Docker，Vast 容器无 `CAP_SYS_ADMIN`，按 `Dockerfile.video` 同一份 requirements 在 Vast 宿主校验运行；GHCR 镜像发布由 GitHub Actions workflow 负责。
- [x] **批量预编码**：UMT5-XXL BF16 批量预编码 **10.283 s**，生成 2 份 `8,390,040 B` `.cond.bin` 后彻底卸载释放显存；同 Prompt 换 Seed 与双专家 LoRA 复跑均命中 `conditioning_cache_hit: true`（`preencode = 0.004–0.014 s`），内存双专家缓存命中 `expertsCacheHit: true`（`load_models = 0.0 s`）。
- [x] **主力档出片（Round 4 画质修复验收通过 ✅）**：修复 `boundary_ratio = 0.9`（移除 `_boundary_ratio_for_steps` 覆盖）+ 480p `flow_shift = 5.0` 校准 + UMT5 `<pad>` 置零（`ConditioningCache.KEY_VERSION = 2`）+ `AutoencoderKLWan` 独立 `torch.float32` 加载后，在 Vast.ai RTX 4090 24GB（Round 4 实例 `64503458`）实测 17 帧纯净基线与单项二分全数通过视觉硬断言（`corr = 0.9996–0.9997`、`maeAll = 4.42–4.78`、`gridMae = 3.87–4.33`），81 帧 `balanced`（832×480 / 16fps / 5.06s）热推理 **`257.73 s`**（峰值显存 **`23,332 MiB`**），抽帧验证第 0 帧与输入首帧高度还原（`corr = 0.9998`、`maeAll = 5.428`、`gridMae = 5.038`、`motionMae = 46.880`、`hf = 2.613/2.733`），已拉回 `.tmp/wan22-e2e/pulled-r4` 并销毁实例确认 `activeInstances: []`。
- [ ] **双专家 LoRA 生效（机制已通过，待后续随 81f 精出抽检）**：`r3-dual-lora` 已验证 High/Low 动态挂载（`loraHooks: {high_noise: 1, low_noise: 400}`）、`use_distill_lora == false`、`step_cache == "magcache"` 且 `retention_ratio == 0.2`，卸载后 Clean Replay `MAE = 0.000000`。
- [x] **Shot Studio 接力闭环（达标 ✅）**：`.tmp/wan22-e2e/verify_host_and_stage.mjs` 实测 `probeMp4Size`、`concatWorkspaceVideos`（`mode: "copy"`，`0.2 s`）以及 Electron `<video>` 真实解码播放（`balanced_81f`: 832×480 / 5.063 s / `readyState=4`；`merged.mp4`: 2.125 s / `readyState=4`）全部通过。
- [x] **自动停机（达标 ✅）**：`.tmp/wan22-e2e/verify_idle_watchdog.mjs` 实测真实 `JobQueue` 空闲 `240,005 ms`（4 分钟）触发 `idleWatchdog` 自动销毁实例 `64485298`；Round 3（`64496051`）与 Round 4（`64503458`）验收完成后均已销毁，经 `vast-exp.mjs balance` 确认 `activeInstances: []` 零残留计费。

**真机实测数据（2026-12-07，Vast.ai RTX 4090 24GB，Round 4 画质修复最终验收 `64503458`）**

| 测试项 | 帧数 | 耗时 | 首帧 MAE / 8×8 Grid MAE | 结构相关性 (`corr`) | 动作幅度 (`motionMae`) | 视觉验收 |
| --- | --- | --- | --- | --- | --- | --- |
| `c0_clean_17f`（纯净基线：修复项 1–3 + 原生 SDPA + layerwise BF16） | 17f | `178.4 s` 热推（冷载 `425.3 s`） | `4.659` / `4.178` | **`0.9996`** | `32.047` | 通过 ✅ |
| `c1_magcache_17f`（+ MagCache） | 17f | `160.38 s`（`-18.0 s`） | `4.424` / `3.871` | **`0.9996`** | `29.648` | 首帧通过，但中尾帧因旧比值跳步导致重影（已下线 ❌） |
| `c2_sage1_17f`（+ SageAttention 1.0.6 桥接） | 17f | `180.68 s`（未生效/同 SDPA） | `4.659` / `4.178` | **`0.9996`** | `32.047` | 无增益（默认走原生 SDPA） |
| `c3_lowcfg_17f`（+ Low-Noise 跳过冗余 uncond） | 17f | `150.11 s`（`-28.3 s`） | `4.662` / `4.181` | **`0.9996`** | `32.047` | 通过 ✅（仅 `CFG<=1.05` 生效） |
| `c4_scaled_mm_17f`（+ 原生 `torch._scaled_mm` FP8） | 17f | `198.3 s` 含冷载（冷载 **`37.4 s`**，提速 11.4×） | `4.779` / `4.328` | **`0.9997`** | `31.889` | 通过 ✅（保留） |
| `final_81f_balanced`（旧 14 步半蒸馏 + 旧 MagCache） | 81f | `257.73 s`（峰值显存 `23,332 MiB`） | `5.428` / `5.038` | `0.9998` | `46.880` | 首帧清晰，但肉眼抽检中尾帧出现重影（已在 Round 5 修复） |

**后续维护与升级边界（防埋雷备忘）**：
- **宿主机门槛**：FP8 全量资产 42.913 GB 且双专家常驻内存缓存约 28 GB+ RAM，云卡选机需保持 **磁盘 ≥ 60 GB、系统内存 ≥ 48–64 GB**。
- **官方配方红线**：必须保持 `boundary_ratio = 0.9`、480p `flow_shift = 5.0`、UMT5 `<pad>` 置零（`ConditioningCache.KEY_VERSION = 2`）及 `AutoencoderKLWan` 独立 `torch.float32` 加载；所有 E2E 脚本必须导出 `f0/f_mid/f_last.jpg` 并通过首帧相关性/区域 MAE 硬断言。
- **Diffusers 升级复测**：低噪跳过冗余 `uncond` 依赖 `_dispatch_step` 动态改写 `_pipe._guidance_scale`（`diffusers==0.43.0` 已验证）；可通过 `cleanBaseline` / `lowCfgSkipUncond` 开关一键回退。
- **镜像与编译依赖**：`_quantize_fp8_tensorwise` 使用 `@torch.compile(dynamic=True)` 融合量化，`Dockerfile.video` 需保留 `gcc`（缺失时会静默退回 eager 量化，约慢 10–15 s）。
- **长时长显存边界**：24 GB 卡 ≤480p 自动关闭 `vae_tiling` 已在 81 帧 `float32` VAE 下验证（峰值 `23,332 MiB`）；若后续 8 秒（129 帧）或 20 GB 卡压测在 VAE 阶段触发 OOM，可追加 `num_frames > 97` 自动开回 `vae_tiling`。

**真机实测数据（2026-12-07，Vast.ai RTX 4090 24GB，Round 5 步数/LoRA 修复最终验收 `64508875`）**

| 档位 | 配置（`boundary_ratio=0.9` / `flow_shift=5.0` / `float32` VAE / `_scaled_mm` FP8 / 原生 SDPA / 零 MagCache） | 帧数 | 实测耗时 | 峰值显存 | 首帧 MAE / Grid MAE / `corr` | 中/尾帧动作 (`motionMid` / `motionLast`) | 视觉验收 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `fast_81f` | 8 步双蒸馏（High 4 + Low 4，`CFG=1.0`） | 81f（5.06s） | `190.24 s`（含首次冷载 `31.07 s` + 编译，热推 ~`135 s`） | `22,102 MiB` | `3.323` / `2.276` / **`0.9997`** | `23.98` / `27.25`（`hf 2.68/3.28/2.73`） | **通过 ✅** |
| `balanced_81f` | 24 步双原生（High 12 + Low 12，`CFG=3.5`） | 81f（5.06s） | `617.22 s`（热载 `0.0 s`） | `22,102 MiB` | `4.412` / `3.282` / **`0.9996`** | `30.15` / `28.26`（`hf 2.73/2.81/2.73`） | **通过 ✅** |

- 实例 `64508875`（耗时 `25.04 min`，实付 `$0.2847`）已销毁并确认 `activeInstances: []`，全套 5 节点抽帧（`f0/f_q1/f_mid/f_q3/f_last.jpg`）与 MP4 落盘于 `.tmp/wan22-e2e/pulled-r5/artifacts/`。

**真机实测数据（2026-12-07，Vast.ai RTX 4090 24GB，Round 6 分段非均匀 Sigmas 验收 `64596887`）**

在严格保持官方 `boundary_ratio = 0.9`、`flow_shift = 5.0`、`float32` VAE、原生 `_scaled_mm` FP8、原生 SDPA 与零 MagCache 的前提下，通过 `_build_piecewise_wan22_sigmas(8, 4, boundary=0.9, flow_shift=5.0)` 将高噪段（`sigma: 1.0 → 0.9167`，8 步原版 `CFG=3.5`）与低噪段（`sigma: 0.8995 → 0.4885 → 0.0`，4 步 LightX2V 蒸馏 `CFG=1.0` 跳过冗余 `uncond`）分段采样，彻底解除均匀时间轴死锁：

| 方案 | 调度器 | 帧数 | 实测耗时 | 峰值显存 | 首帧 MAE / Grid MAE / `corr` | 中/尾帧动作 (`motionMid` / `motionLast`) | 视觉验收 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `pw_euler_8h4l_17f` | `FlowMatchEuler` (`shift=1.0`) | 17f | `109.74 s`（含首次冷载 `25.43 s`） | `21,436 MiB` | `4.421` / `3.852` / **`0.9997`** | `13.93` / `19.29` | **通过 ✅** |
| `pw_unipc_8h4l_17f` | `UniPC`（跨 `0.9` 边界重置历史） | 17f | `61.93 s`（热载 `0.0 s`） | `21,436 MiB` | `4.468` / `3.897` / **`0.9996`** | `15.13` / `19.85` | **通过 ✅** |
| `pw_euler_8h4l_81f` | `FlowMatchEuler` (`shift=1.0`) | 81f（5.06s） | **`308.63 s`**（热载 `0.0 s`，较 R5 `balanced` **提速 2.00×**） | **`21,436 MiB`** | `3.237` / `2.254` / **`0.9998`** | **`27.59` / `28.06`**（`rgbDrift 3.13/3.15`，`gx/gy 0.98–1.00`） | **通过 ✅（定为主力默认）** |
| `pw_unipc_8h4l_81f` | `UniPC`（跨 `0.9` 边界重置历史） | 81f（5.06s） | `309.11 s`（热载 `0.0 s`） | `21,436 MiB` | `3.195` / `2.098` / **`0.9998`** | `28.62` / `28.27`（`rgbDrift 3.55/3.75`，略偏锐） | **通过 ✅（保留可选）** |

- 实例 `64596887`（耗时 `24.01 min`，估算 `$0.1993`）已销毁并经 `vast-exp.mjs balance` 确认 `activeInstances: []`，全套 17f/81f 抽帧、对比拼图与 MP4 落盘于 `.tmp/wan22-e2e/pulled-r6/artifacts/`。
- **裁定**：`pw_euler_8h4l_81f` 肉眼抽检无重影、无橘色条纹、无涂抹畸变，动作幅度（`27.59/28.06`）接近 24 步纯原版（`30.15/28.26`）且明显优于 `fast`（`23.98/27.25`），同时将 81 帧耗时从 `617.22 s` 砍半至 **`308.63 s`**、峰值显存降至 **`21,436 MiB`**。已将 `balanced` 默认切换为 `8+4` 分段 `sigmas` + `FlowMatchEuler`（`cleanBaseline: true` 或 `piecewiseSigmas: false` 可一键回退 24 步双原生）。

**真机实测数据（2026-12-08，Vast.ai RTX 4090 24GB，Round 7 肌肉 LoRA 三档 81 帧同源盲测 `64628909`）**

挂载 `[Wan2.2] Muscle slider`（`Wan2.2_muscle_slider_v1_high_noise.safetensors`，`scale=0.85`，`nsfw=true`，400 层 `RuntimeLoraHook` 生效），同首帧（832×480 / 81f / 16fps）、同 Prompt、同 `seed=907`：

| 档位 | 配置 | 实测耗时 | 峰值显存 | 首帧 `corr` / `gridMae` | 动作位移 (`Q1/Mid/Q3/Last`) | 帧间连续动态 (`stepMotion`) | 肉眼观感裁定 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `r7_fast_81f` | 8 步双蒸馏（`CFG=1.0`） | `205.18 s`（热推 ~`171 s`） | `22,424 MiB` | `0.9998` / `2.161` | `48.2 / 49.5 / 53.2 / 57.9` | `11.08`（偏克制） | 试构图可用，动作偏硬 |
| `r7_balanced_8h4l_81f` | 8+4 分段混合（High 原版 + Low 蒸馏） | **`301.74 s`**（提速 **2.15×**） | `22,424 MiB` | `0.9998` / `2.160` | `49.4 / 54.3 / 54.9 / 64.5` | `13.98` | 折中提速档 |
| `r7_native_24_81f` | 24 步纯原版（12+12，零蒸馏 `CFG=3.5`） | `649.74 s`（~10.8 分钟） | `22,424 MiB` | `0.9998` / **`1.548`** | `48.5 / 50.2 / 53.9 / 70.0` | `12.64` | **整体观感最佳 ✅（定为 `quality` 档）** |

- 实例 `64628909`（耗时 `28.17 min`，估算 `$0.2212`）已销毁确认 `activeInstances: []`，产物落盘 `.tmp/wan22-e2e/pulled-r7/artifacts/`。依据肉眼裁定，将 `quality` 档由 40 步（~16 分钟）收口为实用 **24 步纯原版（12+12，~10.8 分钟）**，并同步将 `Dockerfile.video` 升至 `cu128`、在 `vast-host-selector.js` 中对视频画像放开 Blackwell `sm_120`（RTX 5090 / PRO 6000）。

**原加速方案真机去留结论（Round 4 + Round 5 + Round 6 裁定）**：
- **保留且实测无损 ✅**：原生 `torch._scaled_mm` FP8 GEMM（冷载提速 11× 至 `25–37 s`）、UMT5 批量预编码 + `ConditioningCache` v2（热命中 `0.004–0.009 s`）、双专家内存热缓存（`load_models = 0.0 s`）、`enable_model_cpu_offload` + 480p 关 `vae_tiling`（峰值显存 `21.4–22.1 GB < 24 GB`）、`fast` 8 步双阶段 LightX2V 蒸馏（81f 热推 ~`135 s`）、**`balanced` 分段非均匀 `sigmas` 8+4 混挂 + `FlowMatchEuler`**（`boundary_ratio=0.9`，81f 热推 **`308.63 s`**，较 24 步纯原版提速 **2.00×**）。
- **否决并下线 ❌**：① `_boundary_ratio_for_steps` 覆盖 `0.546`（致纯噪点）；② 均匀时间轴下的 `balanced` 半蒸馏混挂（Low 4 步蒸馏跑超步数致重影）与坏边界旧 `magcacheRatios` 跳步（已清空比值，改由分段非均匀 `sigmas` 精确锁定 Low=4 步）；③ `sageattention==1.0.6` 桥接（在 `diffusers==0.43.0` 下无加速收益，默认回落原生 SDPA）；④ 4090 上“纯原版 81f 压进 150 s”目标（实测纯原版 24 步为 `617 s`，≤150 s 场景由 `fast` 8 步双蒸馏承接，~5 分钟档由 `balanced` 8+4 分段混挂承接）。

**待办 1：Wan 2.2 画面纯噪点与重影畸变根因修复（Round 4 + Round 5 已全部闭环 ✅）**：
- **Round 4 消除纯噪点**：恢复官方 `boundary_ratio = 0.9` + 480p `flow_shift = 5.0`；`_encode_prompts_umt5` 严格对齐 Diffusers `_get_t5_prompt_embeds` 置零 `<pad>` 并升级 `ConditioningCache.KEY_VERSION = 2`；`AutoencoderKLWan` 恢复 `torch.float32` 独立加载；新增 `cleanBaseline` 与视觉相似度硬断言。
- **Round 5 消除重影/异常形变**：清空 `backends/diffusers.json` 坏边界下旧 `magcacheRatios`；`resolve_wan22_split_phase` 修正为 `fast` 8 步双蒸馏、`balanced` 24 步双原生 `CFG = 3.5`（关 MagCache、零半蒸馏错配）、`quality` 40 步双原生；已实测 `fast_81f` 与 `balanced_81f` 均通过 81 帧视觉验收。

**待办 2：中长期架构演进决策（路线 B + 路线 C，替代易碎的 24 GB 手搓黑魔法）**：
- **路线 B（成熟推理引擎替代手搓 Diffusers 补丁）**：评估将 Wan 2.2 底层推理委托给上游原生维护的视频推理框架（如 **LightX2V**，零 ComfyUI，原生维护 FP8/INT8 算子、缓存与 4 步/8 步 Lightning 蒸馏），逐步退役脆弱的 `sageattention 1.0.6` monkey-patch、手写 `_Fp8ScaledLinear` 与 `_pipe._guidance_scale` 私有属性 hack，降低单人维护成本。
- **路线 C（模型分层，避免 14B×2 MoE 硬扛全部场景）**：
  - **日常试错 / 24 GB 轻量主力档**：引入 **Wan 2.2 TI2V-5B**（5B 单体模型，24 GB 显存直接全常驻零 offload，无需显存黑魔法），配合 A14B `fast` 档承接快速迭代；
  - **高质量精出档**：保留 **Wan 2.2 A14B**，在 4090 上优先保证官方标准画质（允许耗时放宽至 ~3 分钟级），或在 Vast 选机侧提供一键切 **48 GB L40S / 80 GB 卡** 的免 offload 精出路径。

---

## 5. 实施进度与阶段 Review 记录（2026-12-06 / 2026-12-07）

### 5.1 当前完成状态
- **WP1（契约与模型卡注册）— 已完成 ✅**
  - `shared/contract.js` & `protocol/schema.json`：已追加 `tool: "video"`、`REQUEST_TOOLS` 含 `'video'`、`VIDEO.native` 边界、`daemonContract().limits.video` 与 `video_worker_unsupported` 错误码，并重新生成 `worker/contract.json`、`shared/protocol.generated.ts`、`worker/protocol_models.py`。
  - `tools/build-assets.mjs` & `models/wan22-i2v-a14b/{spec.json,backends/diffusers.json}`：已将 `mediaType`、`category`、`vastProfile`、`video` 纳入一等公民校验与投影，并重新生成 `shared/models*.generated.js`。
- **WP2（Worker 统一视频骨架）— 已完成 ✅**
  - `worker/jobs/artifacts.py`（`video_bytes`/`video_b64` → `0.mp4`）、`worker/observability/capabilities.py`（`video_capabilities()`）、`worker/transport/validator.py`（`VIDEO_TOOL`、`validate_video_spec`、`parse_video_reference`）、`worker/inference/video_runner.py`（`VideoBackend` 与 `VideoBackendRegistry`）、`worker/daemon.py`（`VIDEO_TOOL` 执行分支、首帧校验分流、`/health.capabilities.video`）全部闭环。
- **WP3（Wan 2.2 A14B 原生推理后端）— 已完成 ✅**
  - `worker/inference/video_wan22.py`：8 路 HTTP Range 断点续传下载 + 写锁保护、UMT5 批量预编码 + `ConditioningCache`、双专家 Split-Phase + FP8 回退 + `RuntimeLoraHook` + MagCache/NAG 参数透传 + MP4 封装；新增 `test/worker/test_video_worker.py`。
  - 门禁：`npm run lint:py`、`npm run typecheck:py`、`npm run test:worker`（872/872）全绿。
- **WP4（Host 双轨调度与云卡闭环）— 已完成 ✅**
  - `server/jobs/submit.js`（公共 `validateVideoSubmission` + 双专家 LoRA `Wan` 家族硬拦截）、`server/jobs/dispatcher.js`（`tool === 'video'` 远端派发 + `/health.capabilities.video` fail-closed 协商 + `preencode_prompts` 附带 + `probeMp4Size`）、`server/jobs/protocol.js`（`normalizeVideoResults`）、`server/jobs/progress.js`、`server/providers/vast-host-selector.js`（`vastProfile` 优先命中 `video-wan22`）。
  - 新增 `test/host-video-native.mjs`（已注册进 `test/run-all.mjs`），`host-video-native`（5/5，覆盖 WP4 + WP5）、`cloud-video`（6/6）、`npm run typecheck` 全绿。
- **WP5（前端最小增量交互）— 已完成 ✅**
  - `shared/game-styles.js`：`STYLE_LORA_LOADERS` 纳入 `'video-wan22'`，`supportsStyleLora()` 放行自托管双专家视频模型，`loraFamilyOf()` 映射 `wan`/`ltx`。
  - `web/logic/{preset,generate,form}.js` & `web/studio/hooks/{useStudioForm.js,useStudioGenerate.ts}`：表单态与脏检查同步支持 `videoMode` 与 `videoLoras`（`{ highNoise, lowNoise }`），提交体透传 `videoMode` 与 `loras`。
  - `web/studio/rail/{ParamsSection,StyleSection,ReferenceSection}.jsx`、`web/studio/modelPicker/ModelCardOption.jsx`、`web/styles/lora-picker.css`、`web/dict/{zh,en}.js`：新增 Wan 2.2 三档生成档位（极速预览 / 动作均衡 / 原版精出）及 RTX 4090 实测耗时与成本提示、动作与构图 / 质感与细节双专家 LoRA 槽位及样式、单首帧模型能力感知提示、「云卡 / 本机独享」与「LoRA」徽标。
- **WP6（容器镜像、CI Parity 离线测试与真机验收）— 已完成 ✅**
  - `worker/requirements-gpu-video.txt` & `worker/deploy/Dockerfile.video`：采用 `pytorch/pytorch:2.7.1-cuda12.8-cudnn9-runtime`（无 `nvcc` 瘦身基线、零 ComfyUI、原生支持 Blackwell `sm_120`），精确锁定 `imageio-ffmpeg==0.6.0` 与 `av==14.2.0`（14.4.0 只发 sdist、无 cp311 manylinux wheel，镜像会构建失败）。
  - `tools/check-worker-image.py`：新增 `check_video_image()` 校验 `Dockerfile.video`、`requirements-gpu-video.txt` 与零 ComfyUI 红线。

### 5.2 阶段 Review 记录（均已闭环修复）
- **Milestone 2 Review（已全部修复 ✅）**：修复 `validator.py` `_decode_base64_field`/`_open_image_header` 关键字参数签名、`VideoBackend` Protocol 只读属性、`video_wan22.py` 断点续传 `.chunks.json` + 写锁 + FP8 回退 + MagCache 参数配置、`quant_accel.py` 测试 mock 安全探测、`test_workshop.py` 断言同步。
- **WP4 Review（已全部修复 ✅）**：
  1. `server/video-api.js` `nominalVideoSize()` 补齐 `720p` 精确分支（同步修复 `web/logic/preset.js` `videoRatioDimensions()`）；
  2. `server/jobs/dispatcher.js` `tool === 'video'` 的 `/health.capabilities.video` 校验收紧为 fail-closed。
- **WP5 Review（已全部修复 ✅）**：
  1. `web/logic/form.js` `formSnapshotOf` / `formSectionChangesOf` / `styleLoraChangedOf` 补齐 `videoMode` 与 `videoLoras` 脏状态追踪；
  2. `web/studio/hooks/useStudioGenerate.ts` 放行已绑定 `body.loras` 的双专家视频提交，避免被旧单槽 `!body.lora` 误拦；
  3. `web/styles/lora-picker.css` 补齐 `.ofs-dual-lora-*` 样式规则。

### 5.3 离线门禁与真机验收摘要（2026-12-07）
- `npm run worker:check`：✅ PASS（7 核心 + 5 3D + 4 工坊 + 3 视频依赖，零 ComfyUI 校验通过）
- `npm run lint:py` & `npm run typecheck:py`：✅ PASS（Ruff / Astral `ty` 0 报错）
- `npm run check`：✅ PASS（14/14 项全绿，含 `models:check` / `contract:check` / `typecheck` / `test:client` / `test:host` / `test:worker` / `build:web`）
- **2026-12-07 Round 4 + Round 5 + Round 6 真机闭环**：Vast.ai RTX 4090 24GB（Round 4 `64503458` / Round 5 `64508875` / Round 6 `64596887`）已完成画质修复、重影消除与分段非均匀 `sigmas` 加速验收：`fast_81f`（8 步双蒸馏）热推 ~`135 s`（含冷载 `190.24 s`、`corr=0.9997`）；`balanced_81f` 升级为 `8+4` 分段 `sigmas` + `FlowMatchEuler`（`boundary_ratio=0.9`），热推 **`308.63 s`**（较 R5 24 步纯原版 `617.22 s` 提速 **2.00×**，`corr=0.9998`，峰值显存 `21,436 MiB`），实例均已销毁确认 `activeInstances: []`。详见 §4.3。

### 5.4 2026-12-08 开源视频矩阵扩展、真卡横向对比与离线 MMAudio V2A 闭环
- **全栈能力扩展（已完成 ✅）**：
  - **首尾帧与自定义同架构底模覆盖**：`wan22-i2v-a14b` 开放 `supportsLastFrame: true`（`maxReferences: 2`）；`submit.js` / `dispatcher.js` / `validator.py` / `video_wan22.py` 与前端 `StyleSection.jsx` 全链路支持 `.gguf` / `.safetensors` 自定义底模覆盖与缓存隔离。
  - **新模型与后端落地**：新增 `wan22-rapid-aio-nsfw`（单主干 4 步 Rapid AIO、`video-wan22-rapid` 16G 画像）、`ltx-2.5`（`video_ltx25.py`，隐私/NSFW 强制本地 GGUF 文本编码）、`minimax-h3-turbo` 与 `minimax-h3-10eros-nsfw`（`video_minimax_h3.py`、`video-minimax-h3` 画像，支持 RTX 5090 `sm_120`）。
  - **离线无审查 Video-to-Audio（MMAudio）配音后处理**：新增 `worker/inference/video_audio_v2a.py`（默认 MIT `large_44k_v2` 44.1kHz，`ffmpeg -c:v copy` 无损混流，支持 `.safetensors`/`.pth`/`.pt` 自定义社区无审查 V2A 权重覆盖），在 `video_runner.py` 释放视频主干显存后串联执行，Host 与前端面板（`StyleSection.jsx`）全链路接通。
- **真卡横向对比与 V2A 实测（Vast.ai，实例均已销毁确认 `activeInstances: []`）**：
  - **Wan 2.2 Rapid AIO (NSFW v10)**（RTX 3090 24GB，`$0.2718/h`）：4 步 CFG 1.0，49 帧 832×480 推理 **85.49 s**，峰值显存 **12,054 MB**，动作流畅度与性价比最优（主力抽卡方案）。
  - **MiniMax H3 · 10Eros-Max v1.0 (NSFW)**（RTX 4090 24GB，`$0.5506/h`）：8 步 124 帧 864×480（5.27s @ 24fps）含 32kHz 立体声耗时 **255.5 s**；音效出色但动作自然度弱于 Wan 2.2 Rapid AIO，已将实测耗时与定位回填至 `models/minimax-h3-10eros-nsfw/spec.json`。
  - **MMAudio `large_44k_v2` 离线配音**（RTX 3090 24GB，`$0.259/h`，实耗 `$0.0588`）：直接运行产品代码 `worker/inference/video_audio_v2a.py` 为上述 Wan 2.2 Rapid AIO 成片配音，热态推理 **2.7 s** + 无损混流 **0.11 s**，峰值显存 **8,684.5 MB**，输出 44.1kHz AAC 有声 MP4；后续若探索更高音效上限，可直接往面板「自定义 V2A 权重」槽挂载社区无审查权重。
- **离线门禁（2026-12-08）**：`models:build`、`contract:gen`、`check:fast`（10/10）、`lint:py`、`typecheck:py`、`host-video-native`（9/9）、`test_video_worker.py`（33/33）、`build:web` 全绿。

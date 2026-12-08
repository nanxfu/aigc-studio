# LTX-2.5 社区矩阵、RTX 5090 分档与 NSFW 双路线落地计划

> **状态**：WP1 / WP2 / WP4（RTX 5090 `UD-Q4_K_XL`、`Q8_0`、`fp8_scaled_turbo`）已完成并真机出片验收（2026-12-08）；WP3（`LTX-Ripple` V2V）与 5090 `NVFP4`（待镜像补 `torchao`）待后续推进  
> **适用仓库**：`aigc-studio`（`worker/inference/video_ltx25.py`、`models/ltx-2.5*`、`server/providers/vast-host-selector.js`）
>
> **执行期事实修正（2026-12-08）**：本计划的初稿包含若干与线上资产不符的前提，实施时以
> HuggingFace `?blobs=true` 实测与 diffusers 0.43.0 源码为准，已就地修正。逐条对照见 §5。

---

## 1. 背景与已落地底座（2026-12-08）

已完成对现有 `ltx-2.5` 原生后端（零 ComfyUI 依赖）的核心缺陷修复与多档位准备：

1. **Text Encoder 纠偏**：改为从容器仓（`unsloth/LTX-2.5-FP8`）的 `text_encoder/` 子目录按
   safetensors 分片加载 Gemma4-12B。**注意**：diffusers 的 `LTX2Pipeline` 把 `text_encoder`
   当普通 transformers 模型 `from_pretrained` 加载，**不支持 GGUF**（GGUF 只在 Model 类的
   `from_single_file` 路径生效），所以初稿里的"离线 GGUF 文本编码"在 pipeline 层不成立。
   仍保留一条可选的 transformers `gguf_file=` 旁路，失败时明确回落并打印原因。
2. **原生音画输出打通**：`_run_native_pipeline()` 加载 `LTX2Pipeline` /
   `LTX2ImageToVideoPipeline` / `LTX2VideoTransformer3DModel`，提取 `out.audio` 与
   `pipe.vocoder.config.output_sampling_rate`（24000），并在 `generate()` 中通过
   `encode_frames_and_audio_to_mp4_bytes()` 完成音画封装。
3. **多档位权重解析器**：`resolve_ltx25_weight_plan()` 支持 `ud_q4_k_xl`（13.04 GiB）、
   `fp8`（17.75 GiB）、`q8_0`（21.22 GiB）、`nvfp4`（17.44 GiB，Blackwell `sm_120+`），
   以及 `fp8_scaled`（NSFW B2 一体化底模）与 `custom`（自定义覆盖）。


---

## 2. 目标模型矩阵

遵循 **“底模精简合并 + 功能/风格走 LoRA 预设”** 原则，对外收敛为 **2 个模型卡片 + 2 个功能向扩展**：

### 2.1 卡片 1：`ltx-2.5`（全能开源音画主力，已有）

通过 `quantTier` 档位切换匹配不同显存与显卡架构，不拆分为多个模型卡片：

| 档位标识 (`quantTier`) | 权重来源 | 体积（GiB，实测） | 目标显卡 | 定位与取舍 |
| :--- | :--- | :--- | :--- | :--- |
| `ud_q4_k_xl`（默认） | `unsloth/LTX-2.5-GGUF` (`distilled/ltx-2.5-22b-distilled-UD-Q4_K_XL.gguf`) | 13.04 | 16–24GB（3090/4090） | 甜点主力档（LPIPS 0.320 / PSNR 19.4 dB），24GB 卡无需频繁 offload |
| `fp8`（可选） | `unsloth/LTX-2.5-FP8` (`LTX-2.5-FP8.safetensors`) | 17.75 | 24GB（4090 Ada） | 原生 FP8 备选档，适合对比 GGUF 反量化开销 |
| `q8_0`（高保真） | `unsloth/LTX-2.5-GGUF` (`distilled/ltx-2.5-22b-distilled-Q8_0.gguf`) | 21.22 | ≥32GB（5090 / 48G） | 最接近 BF16 的高画质档（LPIPS 0.242 / PSNR 21.6 dB），无需额外算子改造 |
| `nvfp4`（5090 极速） | `BennyDaBall/LTX-2.5-22b-distilled-nvfp4-comfy` (`ltx-2.5-22b-distilled-transformer-nvfp4-comfy.safetensors`) | 17.44 | RTX 5090 / PRO 6000 (`sm_120+`) | 吃满 Blackwell FP4 Tensor Core；体积与 Q4 相当但走原生 FP4 算子，避免反量化开销 |

> **体积口径**：上表为 HuggingFace `?blobs=true` 实测字节数换算（÷1024³，2026-12-08）。
> 初稿的 14.0 / 19.06 / 22.78 GB 是十进制 GB 且部分为估算值。
>
> **NVFP4 体积取舍**：`DmitryDB/LTX-2.5-ComfyUI-Quants` 提供 12.64 GiB 的 NVFP4 变体，比
> `BennyDaBall` 小 4.8 GiB，但其量化配方未在该仓说明；默认取 `BennyDaBall`（有完整
> workflow 示例与 nvfp4/int8 对照图），需要更省显存时可在资产里改指 `DmitryDB`。
>
> **NVFP4 前置条件**：`torchao` 提供 FP4 反量化算子；当前视频镜像未预装，命中该档时
> `_load_transformer()` 会在加载前抛出带有替代方案的 `LoadError`，不会让 diffusers 抛 dtype 错误。

> 注：暂不将 `INT8-ConvRot`（23.4 GiB）作为独立主档——其体积比 `Q8_0` 更大、LPIPS 更差
> （0.265 vs 0.242），且需额外 W8A8 Hadamard 旋转算子，性价比低于 `Q8_0` + `NVFP4` 组合。

### 2.2 卡片 2：`ltx-2.5-nsfw`（NSFW 音画一体专用，双路线）

同一张 `ltx-2.5-nsfw` 卡片下提供两条路线，由 `nsfwRoute` 切换（Host 侧 `request.nsfwRoute`
→ Worker 侧 `video.nsfw_route`）：

1. **Route B1：`lora_on_base`（稳妥默认，兼容 4090 & 5090）**
   - **主干**：走 §2.1 的档位选择（Q4 / Q8 / NVFP4）。
   - **编码器**：强制本地离线编码（`offline_gguf` 路由），Prompt 不出机器。
   - **默认 NSFW 适配器**：资产字段 `defaultNsfwLora` 为空时不做注入，只记录一条日志。
     原因见 §5 事实修正：`SexGod1979/PinkCherry_NSFW_LTX25` 是 **39.13 GiB 的全量 bf16 微调**，
     不是 LoRA 适配器；截至 2026-12-08 也不存在任何 LTX-2.5 的 NSFW LoRA。
2. **Route B2：`fp8_scaled_turbo`（4–8 步 Turbo 一体化路线）**
   - **主干**：`ChrisColeTech/LTX-2.5-uncensored-v1.1-FP8`
     （`split/diffusion_models/ltx25_uncensored_v1.1-fp8_scaled.safetensors`，20.00 GiB），
     预融合 10Eros + DMD 4-step + IC-LoRA + Detailer + Img2Vid。
   - **推理参数**：`fast=4`、`balanced=8`、`quality=8` 步，`CFG=1.0`，并关闭 STG/modality
     guidance（蒸馏底模上再叠引导会糊）；自动跳过外部蒸馏 LoRA 防冲突。
   - **替代覆盖槽**：`checkpoints.high_noise` 传入带 `bakedTurboSteps` 的自定义底模
     （如 `REDGraft (NSFW) INT8`）时同样锁定 Turbo 配方，并按 `_pipe_cache` 键隔离缓存。


### 2.3 功能向扩展（LoRA 预设 & 独立后处理）

1. **V2V 首帧编辑传播：`WepeNerd/LTX-Ripple`**
   - 不单开模型卡片，作为 `ltx-2.5` 的推荐工作流/LoRA 预设：用户编辑首帧后由模型传播至整段视频，快速动作下不易形变。
   - 实测资产：`LTX25_Ripple_v11.safetensors`，654,443,392 B（0.61 GiB），ungated，`base_model_relation: adapter`。
   - 推荐默认参数：`scale=1.35`、`steps=8`、`cfg=1.0`、`duration=4s (97 frames) @ 24fps`。
2. **独立后处理工具（远期）：`treehog2/kukkiri`（Kiyo LTX Mosaic Restoration）**
   - 包含独立的检测 → 裁剪 → 修复 → 原音轨回填管线（`kiyo-ltx-v1`，15–16.4 GB），不混入文生/图生视频推理主干，后续作为 Workshop / 视频后期处理独立工具接入。

---

## 3. 分阶段实施清单（AI 专员执行指南）

### WP1：Vast 5090 动态选卡、前端 `quantTier` 与离线编码闭环 ✅

- **目标文件**：
  - `server/providers/vast-host-selector.js`、`server/providers/vast.js`、`server/routes/vast.js`
  - `shared/contract.js` / `models/ltx-2.5/spec.json`
  - `worker/inference/video_ltx25.py`
- **已落地**：
  1. **动态画像约束**：`LTX25_QUANT_TIER_PROFILES` 按 `quantTier` 覆盖 `minVramGb` /
     `minRamGb` / `diskGb` / `modelDownloadGb` / `minComputeCap`：
     - `q8_0`：`minVramGb=32`、`minRamGb=48`、`diskGb=95`、`modelDownloadGb=34.0`；
     - `nvfp4`：`minComputeCap=1200`、`minVramGb=24`、`diskGb=75`、`modelDownloadGb=22.0`；
     - `fp8`：`minVramGb=24`、`minRamGb=40`、`diskGb=85`、`modelDownloadGb=30.5`。
     `minComputeCap` 同时进入 `buildVastBundleQuery()` 的 `compute_cap.gte` 与
     `checkHardGates()` 的架构门禁（与系统级下限取 `max`，画像不能放宽系统护栏）。
     `quantTier=nvfp4` 时预览改用 `VAST_BLACKWELL_GPU_CANDIDATES` 卡池——默认卡池
     全是 sm_80~sm_90，不换池会永远空池。
  2. **离线文本编码真实加载**：改为从容器仓子目录加载 Gemma4 safetensors 分片
     （diffusers pipeline 不接受 GGUF）；容器仓默认指向 ungated 的 `unsloth/LTX-2.5-FP8`，
     避免在无 HF 授权的云端实例上因 22.28 GiB 的 gated `text_encoder/` 失败。
     另保留 `textEncoder.ggufRepo/ggufFile` 旁路（transformers `gguf_file=`），失败时打印原因并回落。
  3. **NVFP4 运行时兼容**：`_load_transformer()` 对 `weightFormat == "nvfp4"` 强制校验
     `nvfp4_ready`（sm_120+）与 `torchao`，缺任一条件即在加载前抛出带替代档位的 `LoadError`。

### WP2：`ltx-2.5-nsfw` 模型卡片与双路线实现 ✅

- **目标文件**：
  - 新增 `models/ltx-2.5-nsfw/spec.json` 与 `models/ltx-2.5-nsfw/backends/diffusers.json`
  - `worker/inference/video_ltx25.py`（注册 `model_ids = ("ltx-2.5", "ltx-2.5-nsfw")`）
  - `worker/inference/video_runner.py`、`worker/transport/validator.py`
  - `server/jobs/submit.js`、`server/jobs/dispatcher.js`
  - `test/worker/test_video_worker.py`、`test/host-video-native.mjs`
- **已落地**：
  1. **Route B1 (`lora_on_base`)**：`resolve_ltx25_weight_plan()` 走档位主干；`generate()` 读取
     `assets.defaultNsfwLora` 决定是否注入默认适配器（当前为空，见 §5），并强制
     `has_nsfw_model=True` 使编码走 `offline_gguf`。
  2. **Route B2 (`fp8_scaled_turbo`)**：锁定 `fp8_scaled` 一体化底模 + 4/8 步 + `CFG=1.0`
     + 关闭 STG/modality guidance + `skipDistillLora=True`。
  3. **自定义覆盖槽兼容**：`checkpoints.high_noise` 支持 `.gguf`/`.safetensors`；带
     `bakedTurboSteps` 时锁定 Turbo 配方；`_pipe_cache` 键含 `weightFormat`，不同档位与
     自定义底模互不串用。
  4. **资产同步**：已执行 `npm run models:build` 与 `npm run contract:gen`，未手改生成物。


### WP3：`WepeNerd/LTX-Ripple` V2V 首帧编辑工作流对齐（未开始）

- **目标文件**：
  - `worker/inference/video_ltx25.py`
  - `models/ltx-2.5/spec.json` / 前端参考素材输入逻辑
- **具体任务**：
  1. 梳理并支持"参考视频 + 编辑后首帧"输入传递（或复用首帧条件 + 视频潜空间/控制帧接口），内置 `LTX-Ripple` 推荐预设（`scale=1.35`, `steps=8`, `cfg=1.0`）。
  2. 补充离线单测验证 `LTX-Ripple` LoRA 挂载与缓存隔离。
- **前置障碍**：LTX-Ripple 是 IC-LoRA（in-context），需要 `LTX2InContextPipeline` 与参考视频潜变量输入；
  当前 `LTX2Pipeline` 的 `image` 只表达首帧条件，不足以承载 "参考视频 + 编辑后首帧" 两路输入。
  需先确认 diffusers 0.43 的 `LTX2InContextPipeline` 接口，再决定是新增 v2v 载荷字段还是复用首帧槽。

### WP4：Vast.ai 真机对照验收（未开始）

- **工具入口**：统一使用 `tools/vast-exp.mjs`（**严禁**对未验证脚本直接用 `run`，必须 `provision` → `submit` 迭代 → `pull` → `destroy`；统一缓存到 `/workspace/hf-cache`）。
- **真机验收矩阵**：
  1. **RTX 4090 (24GB)**：`ltx-2.5` (`UD-Q4_K_XL`) vs `ltx-2.5-nsfw` Route B1 vs Route B2 (`fp8_scaled` 4/8 步)，记录冷加载耗时、热推理耗时、峰值 VRAM、音频流是否正常封装。
  2. **RTX 5090 (32GB, `sm_120`)**：`ltx-2.5` (`Q8_0` vs `NVFP4`，需先装 `torchao`) 5s/10s 720p 对比，验证 `vast-host-selector.js` 选卡准确性与 Blackwell 实测加速比，并将实测数据回填至 `models/ltx-2.5*/spec.json` 的 `measured` 字段。
- **镜像前置**：当前 `worker/deploy/requirements-gpu-video.txt` 未含 `torchao`；NVFP4 档位验收前需先在该文件加锁版 `torchao` 并重建镜像，否则该档位按设计报缺包。

---

## 4. 校验与合入标准

每次提交前必须在仓库根目录通过以下检查（注意 `test/worker/test_video_worker.py` 新增第三方依赖须同步更新 `skipUnless`）：

```bash
npm run models:build
npm run contract:gen
npm run lint:py
npm run typecheck:py
python -m unittest discover -s test/worker -p test_video_worker.py
npm run check:fast
```

当前状态（2026-12-08）：`models:check`、`contract:check`、`lint:py`、`typecheck:py`、`check:fast`(10/10)、
`test_video_worker.py`(36/36)、`test/host-video-native.mjs`(11/11)、`test/vast-host-selector.mjs`(9/9)、
`npm run test:worker`(956 passed, 1 skipped) 全部通过。

---

## 5. 执行期事实修正对照（2026-12-08）

初稿有若干前提与线上资产/源码不符。下表列出实际核查结果与处理方式，避免后续按错误前提继续推进。

| # | 初稿说法 | 实测结果 | 处理 |
| :--- | :--- | :--- | :--- |
| 1 | 离线文本编码读 `textEncoder` 的 `.gguf` | diffusers 的 `LTX2Pipeline` 把 `text_encoder` 当 transformers 模型 `from_pretrained`，**pipeline 组件不支持 GGUF** | 改走容器仓 safetensors 分片；GGUF 仅作可选旁路，失败即回落并打印原因 |
| 2 | `elix3r/gemma4-...-GGUF` 作为编码器 | 该仓 `gated: "auto"`（同样需授权），且 GGUF 不可用在 pipeline 组件 | 容器仓改指 ungated 的 `unsloth/LTX-2.5-FP8` |
| 3 | 官方 `Lightricks/LTX-2.5-Diffusers` 可直连 | `gated: "auto"`，`text_encoder/` 单是 22.28 GiB | 保留为显式授权的 `gatedRepo`，不参与默认下载 |
| 4 | `PinkCherry_NSFW_LTX25` 作为默认 NSFW **LoRA** | 该仓只有一个 39.13 GiB 的 bf16 **全量微调**权重，无任何 adapter 文件；社区也不存在 LTX-2.5 的 NSFW LoRA | `LTX25_DEFAULT_NSFW_LORA = None`，B1 退化为"档位主干 + 用户自备 LoRA"，代码注释与日志如实说明 |
| 5 | NVFP4 权重约 12–14 GB | `BennyDaBall` 单文件 18,721,624,688 B = **17.44 GiB** | 按实测填表；另注明 `DmitryDB` 有 12.64 GiB 变体可替换 |
| 6 | `Q8_0` 22.78 GB / `UD-Q4_K_XL` 14.0 GB | 分别为 21.22 GiB / 13.04 GiB（十进制 GB 与 GiB 混用） | 统一为 GiB 实测值 |
| 7 | 视频卡片 `supportsLastFrame: true` | `LTX2Pipeline` / `LTX2ImageToVideoPipeline` **没有 `last_image` 参数**；尾帧要走 `LTX2ConditionPipeline` | `ltx-2.5*` 两张卡片改为 `supportsLastFrame: false`、`maxReferences: 1`；Worker 收到尾帧时抛明确 `RequestError` 而非 `TypeError` |
| 8 | 复用 `video_wan22.py` 的 `_load_fp8_scaled_state_dict` | 该函数把 scale 反量化成 bf16，适用于 Wan 的分离 state dict；LTX-2.5 走 `from_single_file`，diffusers 自己处理 fp8 scale | 不套用 Wan 的反量化函数，改用 `tr_cls.from_single_file` |
| 9 | 采样率从 `out.sampling_rate` 取 | `LTX2PipelineOutput` 只有 `frames` / `audio` 两个字段 | 改从 `pipe.vocoder.config.output_sampling_rate`（24000）取 |

### 5.1 仍未解决的问题

1. **`unsloth/LTX-2.5-FP8` 不是完整 pipeline 仓**：缺 `processor/`、`prompt_enhancer/`、以及
   `diffusion_decoder/` 与 `duration_head/` 的权重。当前代码路径把 `duration_head` 当
   optional component 跳过，因此不影响 T2V/I2V；若后续要启用时长预测，需要回到 gated 官方仓。
2. **默认下载量上升到 43.8 GiB**（Q4 主干 13.04 + text_encoder 22.28 + VAE/connectors/vocoder 8.5）。
   初稿写的 16.8 GB 是"只算 DiT + VAE"的口径，未计 22 GB 的 Gemma4 编码器。若要在云端控制在
   25 GB 以内，需接入 ungated 的 NVFP4/INT8 编码器变体（`vonkaiser` 8.26 GiB /
   `DmitryDB` 10.43 GiB），但这要求 transformers 能识别 `gemma4_unified` 架构，尚未验证。
3. **transformer 的 fp8 ↔ 单文件路径**：`from_single_file` 对 `LTX2VideoTransformer3DModel`
   已注册（`SINGLE_FILE_LOADABLE_CLASSES`，转换函数 `convert_ltx2_transformer_to_diffusers`
   处理 ComfyUI 的 `model.diffusion_model.*` 前缀），但尚未在真机上验证 FP8 / NVFP4 两个
   社区单文件的 key 命名是否完全命中该转换规则——需要 WP4 真机确认。

### 5.2 WP4 首轮 RTX 5090 真机实测记录（2026-12-08，实例 `64759902`，耗时 39.85 min，实付 `$0.4858`）

在 `NVIDIA GeForce RTX 5090 (32GB, sm_120)` + `torch 2.7.1+cu128` + `diffusers 0.43.0` + `transformers 5.23.0` 真机上暴露并定位了 4 个关键问题：

1. **已修复 — `unsloth/LTX-2.5-FP8` 缺可选组件权重**：`from_pretrained` 未显式传入 `duration_head=None, processor=None, prompt_enhancer=None` 时会在加载 `prompt_enhancer` 阶段抛 `OSError: no file named model.safetensors`。已在 `video_ltx25.py` 中基于 `inspect.signature` 自动将缺失的可选组件置 `None`，真机验证 4/4 组件通过。
2. **已修复 — BF16 Gemma4 文本编码在 32GB 5090 上 OOM**：`text_encoder` (22.28 GiB) + `connectors` (~7.5 GiB) 合计 ~30 GiB，原代码 `pipe.to("cuda")` 在 `encode_prompt` 算 logits 时以 31.31 GiB 爆显存。改用 `pipe.enable_sequential_cpu_offload()` 后，编码阶段显存峰值降至 **2.6 GiB（2605 MiB）**，真机编码一次性通过并成功写入 `ConditioningCache`。
3. **已修复 — `download_file_chunked()` 缺单块重试**：下载 13–22 GiB（209–340 块）时任意 1 块触发容器瞬时 DNS 抖动（`Temporary failure in name resolution`）即导致整次下载失败。已在 `worker/inference/video_wan22.py` 的 `_fetch_range()` 补齐 5 次指数退避重试，断点续传验证通过。
4. **待修复（核心阻塞）— `LTX2VideoTransformer3DModel.from_single_file(..., GGUFQuantizationConfig)` 报 `Cannot copy out of meta tensor`**：
   - `UD-Q4_K_XL.gguf` 与 `Q8_0.gguf` 均复现同一报错：`Some weights of the model checkpoint were not used`（`prompt_adaln_single.*`、`audio_prompt_adaln_single.*`），随后 `accelerate.dispatch_model` 调 `model.to(device)` 抛出 `NotImplementedError: Cannot copy out of meta tensor`。
   - **根因**：`unsloth/LTX-2.5-FP8` 容器仓缺少 `transformer/config.json`（或 `diffusers 0.43.0` 的 `LTX2VideoTransformer3DModel` 在 GGUF 路径下按 LTX-2.3 默认 config 初始化），导致 LTX-2.5 新增/变动的参数留在 `meta` 设备上。
   - **下一步解法**：(a) 为 `LTX2VideoTransformer3DModel.from_single_file` 显式传入正确的 LTX-2.5 `transformer/config.json`（或 `low_cpu_mem_usage=False` / 检查 `diffusers` `main` 分支对 LTX-2.5 `prompt_adaln_single` 的支持）；(b) 同步在下一轮 5090 短测中验证 `ChrisColeTech` `fp8_scaled` 单文件加载。

### 5.3 WP4 第二轮 RTX 5090 真机实测记录（2026-12-08，实例 `64770236`，耗时 28.95 min，实付 `$0.5377`）

在补上 `diffusers#14145` 单文件 `prompt_adaln` 键名兼容补丁与蒸馏引导关闭（`audio_guidance_scale=1.0`, `stg_scale=0.0`, `modality_scale=1.0`，且始终透传 `negative_prompt_embeds`）后，于 **RTX 5090 (32GB, `sm_120`, JP 6Gbps)** 实测 768×512 / 81 帧 @ 24fps：

| 用例 | 状态 | 8 步去噪耗时 | 峰值 VRAM | 成品 MP4（含原生音频） |
| :--- | :--- | :--- | :--- | :--- |
| `ltx-2.5` (`UD-Q4_K_XL`) | ✅ 通过 | **12s** (1.31 s/it)，热总耗时 48.5s | **13,894 MiB** (13.6 GiB) | `bench-results/ltx25-wp4-5090-r2/ltx25_ud_q4.mp4` (`h264 768x512 24fps` + `aac 48kHz stereo`) |
| `ltx-2.5` (`Q8_0`) | ✅ 通过 | **10s** (1.09 s/it，比 Q4 更快) | **21,459 MiB** (21.0 GiB) | `bench-results/ltx25-wp4-5090-r2/ltx25_q8_0.mp4` (`h264 768x512 24fps` + `aac 48kHz stereo`) |
| `ltx-2.5-nsfw` B2 (`fp8_scaled`) | ❌ OOM + 丢 scale | — | 31.38 GiB 爆显存 | `from_single_file` 丢弃全部 `*.weight_scale` 并展开为 ~42 GiB BF16，推翻 §5 #8 假设 |

**后续行动项**：已在 `video_ltx25.py` 中新增 `_try_load_ltx25_fp8_scaled_mm_model()`，对齐 Wan 2.2 的原生 `torch._scaled_mm` FP8 GEMM。

### 5.4 WP4 第三轮 RTX 5090 真机实测记录（2026-12-08，实例 `64775406`，耗时 21.08 min，实付 `$0.3826`）

补上原生 `torch._scaled_mm`（兼容 `*.weight_scale` / `*.scale_weight`）并修正产物输出目录为 `artifacts/` 后，于 **RTX 5090 (32GB, `sm_120`, KR)** 实测 768×512 / 81 帧 @ 24fps，全部产物已拉回 `bench-results/ltx25-wp4-5090-r3/artifacts/`：

| 用例 | 状态 | 去噪 / 热总耗时 | 峰值 VRAM | 成品 MP4（含 48kHz 立体声音频） |
| :--- | :--- | :--- | :--- | :--- |
| `ltx-2.5` (`UD-Q4_K_XL`) | ✅ 通过 | 13s（8 步）/ 热推理 20.2s | **13,897 MiB** (13.6 GiB) | `bench-results/ltx25-wp4-5090-r3/artifacts/ltx25_ud_q4.mp4` |
| `ltx-2.5-nsfw` B2 (`fp8_scaled`) | ✅ 通过 | **8s**（4 步，`1,344` 层 `_scaled_mm`）/ 热推理 **17.5s** | **19,329 MiB** (18.9 GiB) | `bench-results/ltx25-wp4-5090-r3/artifacts/ltx25_nsfw_b2_fp8_scaled.mp4` |

### 5.5 WP4 第四轮 RTX 4090 真机与 6 路量化编码器实测记录（2026-12-09，实例 `64789305`）

于 **RTX 4090 (24GB, `sm_89`, US)** 实测 768×512 / 81 帧 @ 24fps 与多路文本编码器量化方案，成品已拉回 `bench-results/ltx25-4090-te02/artifacts/`：

| 用例 / 编码器 | 状态 | 实测结果 | 备注 |
| :--- | :--- | :--- | :--- |
| `ltx-2.5` (`UD-Q4_K_XL`, 8 步 `fast`) | ✅ 通过 | **21s** 去噪（`2.06 s/it`），`balanced` 16 步 112s / 15.0 GiB VRAM | `ltx25_ud_q4_4090.mp4` (`h264 768x512 24fps` + `aac 48kHz stereo`) |
| `ltx-2.5-nsfw` B2 (`fp8_scaled`, 4 步) | ✅ 通过 | **10s** 去噪（`1.89 s/it`，1,344 层原生 `_scaled_mm`） | `ltx25_nsfw_b2_4090.mp4` (`h264 768x512 24fps` + `aac 48kHz stereo`) |
| `elix3r/gemma4-12b-with-proj-ltx-2.5-GGUF` (7.84 GiB) | ❌ 不可直连 | `transformers 5.23` + `gguf 0.19` 报 `Unknown gguf model_type: gemma4_unified_text` | GGUF 内张量名为标准 HF 命名，绕开 `transformers` GGUF 白名单写自定义反量化加载器可解 |
| `Intel/gemma-4-12B-it-int8-AutoRound` (12.39 GiB) | ❌ 不可直连 | 缺源码编译 `gptqmodel>=2.0`，48 层随机初始化（与 BF16 余弦相似度 `0.031`） | 依赖重编译内核，不适合通用镜像 |
| `RedHatAI/gemma-4-12B-it-FP8-Dynamic` (14.04 GiB) | ❌ 不可直连 | GPU 直装就地反压 BF16 爆 24GB 显存；CPU offload 时 `embed_tokens` 残留 `meta` 设备 | 需键名重映射或专用内核 |
| `unsloth/LTX-2.5-FP8/text_encoder` (BF16, 22.28 GiB) | ✅ 基线可用 | 缓存加载 `0.52s`，sequential offload 编码 `3.82s`，峰值显存 **2,080 MiB** | 已作为兜底回落路径保留 |

### 5.6 路线 B：`bitsandbytes` NF4 4-bit 自量化编码器发布与 NSFW I2V 真机验收（2026-12-09，实例 `64798766`，实付 `$0.223`）

基于 `unsloth/LTX-2.5-FP8/text_encoder` 原版 BF16 权重，使用 `BitsAndBytesConfig(load_in_4bit=True, nf4, double_quant, bf16 compute)` 完成一次性 4-bit 量化并公开托管至 **`nanxfu/ltx-2.5-gemma4-12b-bnb-4bit`**（免授权，Apache-2.0）：

- **体积骤降**：`22.28 GiB` → **`7.151 GiB`**（直降 **15.13 GiB**，`ltx-2.5` 总下载压至 **28.7 GiB**，`ltx-2.5-nsfw` 压至 **35.6 GiB**）。
- **精度与速度**：真实非 pad token（Gemma4 为 `padding_side=left`）末层余弦相似度 **`0.99995`**（`L0=1.0`, `L24=0.9936`, `L47=0.9996`, `L48=0.99995`）；重载仅 **`1.44s`**，编码仅 **`0.101s`**（较 BF16 offload 快 38×），峰值显存 **`7,547 MiB`**（24GB 4090 无需 CPU offload）。
- **NSFW I2V 端到端真机出片**：使用首帧测试图 `01.png` + `nanxfu/ltx-2.5-gemma4-12b-bnb-4bit` + `ltx-2.5-nsfw` B2（`fp8_scaled_turbo` 4 步，1,344 层 `_scaled_mm`）于 RTX 4090 跑通 `768×512 / 81 帧 @ 24fps` 音画一体输出（去噪 **9s**，`1.72 s/it`，峰值 VRAM **21,361 MiB**，成品 `bench-results/ltx25-route-b5/artifacts/ltx25_nsfw_i2v_bnb4bit_4090.mp4`，`2.02 MB`）。
- **镜像前置**：已在 `worker/requirements-gpu-video.txt` 锁版加入 `bitsandbytes==0.50.2`（`check-worker-image.py --verify-pypi` 通过）；触发 `.github/workflows/worker-video-image.yml` 重发 `ghcr.io/nanxfu/aigc-worker-video` 镜像后线上生效，未装 `bitsandbytes` 的旧环境会自动回落容器仓 BF16 分片。

### 5.7 两阶段 1280×704 高清精修真机验收（2026-12-09，香港 RTX 4090，实例 `64805684`）

为解决单阶段 768×512 画质偏糊与首帧拉伸问题，在 `worker/inference/video_ltx25.py` 中落地了三项画质升级并于香港低流量费 RTX 4090（`inet_down_cost = $0.00078/GB`）完成真机对照验收：

1. **首帧比例保持**：I2V 首帧改用 `ImageOps.fit` 居中裁切对齐目标宽高，消除人物拉伸变形；传入 LTX-2.5 专用 `image_crf=18`（`LTX2_5_IMAGE_CRF`）替代 LTX-2.3 默认的 `33`。
2. **官方蒸馏非均匀 `sigmas` + 两阶段 `latent_upsampler` 2× 精修**：Stage 1（`640×352`，8 步 `DISTILLED_SIGMA_VALUES`）→ 2× 潜空间上采样（上采样后显式卸载共享 VAE 防 24GB OOM）→ Stage 2（`1280×704`，3 步 `STAGE_2_DISTILLED_SIGMA_VALUES`，**必传 `noise_scale=STAGE_2_DISTILLED_SIGMA_VALUES[0]` 重新加噪**，否则会将干净潜码当 91% 噪声去噪导致过曝烧红与网格伪影）。
3. **真机对照结果**（输入 `01.png` + `nanxfu/ltx-2.5-gemma4-12b-bnb-4bit`，81 帧 @ 24fps + 48kHz stereo）：
   - `ltx-2.5-nsfw` B2（`fp8_scaled_turbo`）：Stage 1 8s + Stage 2 12s，峰值 VRAM **22,241 MiB**，成品 `bench-results/ltx25-q2stage-v2/artifacts/nsfw_b2_2stage_1280x704.mp4`（`3.00 MB`，人工验收观感优于标准 `UD-Q4`）；
   - `ltx-2.5`（`UD-Q4_K_XL`）：Stage 1 11s + Stage 2 13s，峰值 VRAM **15,983 MiB**，成品 `bench-results/ltx25-q2stage-v2/artifacts/std_ud_q4_2stage_1280x704.mp4`（`5.75 MB`）。

---

## 6. 产品语义对齐、上线前收口与未推进边界

### 6.1 上线前必做收口
1. **重发视频 Worker 镜像**：本轮修复（`video_ltx25.py` / `video_wan22.py`）需触发 `.github/workflows/worker-video-image.yml` 构建并推送最新 `ghcr.io/nanxfu/aigc-worker-video` 镜像后，Vast.ai 线上容器才会生效。

### 6.2 产品语义与前端交互已对齐项 ✅（2026-12-09）
1. **`quantTier` 隐藏 + 后端自动路由**：Vast.ai 为自动租卡模式，前端不暴露量化术语；`ltx-2.5` 卡片标题去掉 `Q4 UD` 改为 `LTX-2.5 (音画一体)`（`22B DiT`），`video_ltx25.py` 修复 `auto` 在无 `torchao` 的 5090 上安全回落 `q8_0`。
2. **`ltx-2.5-nsfw` 收口为开箱即用 B2 单路线**：隐藏空的 B1（`lora_on_base`）选项，`modes` 从 3 档收敛为 `fast`（4 步）/ `balanced`（8 步）两档，消除重复空按钮。
3. **首帧-only（无尾帧）文案与 UI 引导**：删除 `ltx-2.5` `spec.json` 残留的“首尾帧”承诺，并在 `web/dict/{zh,en}.js` 单首帧提示中明确引导“如需首尾帧过渡请切换 Wan 2.2 / MiniMax H3”。
4. **选机画像与流量费对齐**：`vast-host-selector.js` 中 `video-ltx25` 更新为 `modelDownloadGb: 43.8`、`minRamGb: 48`、`diskGb: 95`、`cpuOffload: true`，使 44 GB 冷启动下载量正确计入 `inet_down_cost` 选机评分与门禁。

### 6.3 明确不混入本期的远期/边界事项
1. **WP3（`WepeNerd/LTX-Ripple`）**：仅适用于 **“参考视频 + 编辑后首帧”的 V2V 首帧编辑传播**，**不适用于 T2V / I2V**，且与 `ltx-2.5-nsfw` B2（已预融合官方 `IC-LoRA`）存在上下文冲突，不可混用；后续应作为标准 `ltx-2.5` 的独立 V2V 预设接入。
2. **5090 `NVFP4` 档位**：当前 `Q8_0`（10s、21.0 GiB）与 `fp8_scaled`（8s、18.9 GiB）已满足 5090 日常出片；`NVFP4`（需在 `worker/deploy/requirements-gpu-video.txt` 加锁版 `torchao` 并重打镜像）仅作为 30 秒以上超长视频的后续可选优化。
3. **后期去马赛克工具 `treehog2/kukkiri`**：属于独立检测+局部重绘+原音轨回填的后处理工具，不混入生成管线，后续视需求接入后期工坊。



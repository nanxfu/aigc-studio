# MiniMax-H3 家族（HyperFlow H3 Flash / 10Eros-Max）本机及云端视频生成接入调研交接文档

- **日期**：2026-12-03
- **状态**：已完成文档核查与 24GB 4090 基线实测（2026-12-04）；核查报告见 [MINIMAX_H3_LOCAL_VIDEO_RESEARCH_VERIFICATION_20261204.md](MINIMAX_H3_LOCAL_VIDEO_RESEARCH_VERIFICATION_20261204.md)，实测见 [MINIMAX_H3_FLASH_4B_BASELINE_20261204.md](../reports/MINIMAX_H3_FLASH_4B_BASELINE_20261204.md)
- **目标读者**：负责后续技术调研、原型验证与方案落地的 Coding 专员

> **核查更新（2026-12-04）**：当前 `master-1173-95bb623` 已包含 H3、HyperFlow two-time 与 `/sdcpp/v1/vid_gen`，无需再升级引擎；原文的 `JOB_TTL_MS`、8GB 显存、输出封装和 10Eros v1.0 GGUF 判断需要按核查报告修正。本机为 AMD 880M 核显，无法完成 H3 视频实机验收；24GB 4090 的 4B/32B 基线已完成。Qwen3.5-9B 与 4B/8B ClipProj 的补充核查见核查报告 §11。

---

## 1. 背景与核心结论

### 1.1 原始动机
目前 `aigc-studio` 的视频生成仅接入了商业云端 API（`server/video-api.js`），存在按条计费、排队慢、审查严格等问题。考虑到线上商业渲染本就耗时较长，**本机离线（即使中低显存显卡耗时十多分钟）能免费生成带立体声的高质量视频，在产品体验上是完全成立的**。

### 1.2 核心结论（TL;DR）
1. **不建议直接接入 `VideoRebirthAI/hyperflow` 原版**：它不是独立模型，而是针对 ~31B 参数 MiniMax-H3 基座的 8 步加速 LoRA，基座体积过大，消费级与常规云卡负担过重。
2. **推荐以 MiniMax-H3 共享底座为核心，走 `sd-server`（`stable-diffusion.cpp`）+ GGUF 路线，一套管线同时承接两档模型**：
   - **官方轻量通用档**：`VideoRebirthAI/hyperflow-h3-flash`（结构化剪枝至 ~14B，默认 6 步、无 CFG，官方提供 GGUF `Q3_K_M`–`Q8_0`）。
   - **社区融合去审查档**：`TenStrip/10Eros-Max`（Sulphur 3 + MiniMax-H3 融合，8 步 Turbo 出片，兼顾去审查与动作稳定性），**采用社区 GGUF 量化版**（如 `Q4_K_M`），与 Flash 共用同一套 Qwen3-VL 文本编码器、Video VAE、Audio VAE。
3. **避坑：不要在 `aigc-studio` 本机端硬接 `W4A8` / `Hybrid INT8`（`int8_convrot` / `native_int8_protected_edges`）**：
   - 这些格式高度绑定 ComfyUI / PyTorch 自定义量化算子，本机 C++ 引擎 `sd-server` 无法直接加载；强行引入 Python + ComfyUI/Triton 栈会破坏我们 Windows 本机端零 Python 依赖的架构优势。
4. **基建复用价值**：一旦打通 `aigc-studio` 的本地 GPU 视频链路（`dispatcher.js` → `local-gpu/bridge.js` → `sd-server /sdcpp/v1/vid_gen`），后续接入 Wan、LTX 等开源视频模型可直接复用同一套协议与落盘管线。

---

## 2. 候选模型与量化格式对比

| 定位 | 模型 / 仓库 | 底层架构 | 推荐步数 / CFG | 建议格式 | 关键特点与定位 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 不推荐 | `VideoRebirthAI/hyperflow` | MiniMax-H3 (~31B) + 8 步 LoRA | 8 步 | BF16 + PEFT LoRA | 基座过大（全精度含编码器 ~124GB），不适合作为首接目标 |
| **推荐（通用轻量）** | `VideoRebirthAI/hyperflow-h3-flash` | 剪枝版 MiniMax-H3 (~13.7B–13.9B) | 4/6/8 步（默认 6 步），CFG 1.0 | **GGUF**（`Q3_K_M` ~7.2GB / `Q4_K_M` ~9.1GB / `Q8_0` ~15GB） | 官方剪枝加速，原生输出 24fps 视频 + 32kHz 立体声；支持 `t2va` / `fl2va` / `ref2va` |
| **推荐（去审查融合）** | `TenStrip/10Eros-Max`（Turbo 8 步版） | MiniMax-H3 融合（Sulphur 3 + MiniMax-H3） | 8 步（Turbo） | **社区 GGUF**（如 `Abiray/10Eros-Max-Turbo-Beta7-GGUF` 的 `Q4_K_M` 等；待核查 v1.0 GGUF） | 与软件现有 `biglust-v16` / `lustify-endgame-dmd2` 定位一致；共享 MiniMax-H3 编码器与 VAE |
| 仅作参考（不走 `sd-server`） | `TenStrip/10Eros-Max` 原仓 `W4A8` / `Hybrid INT8` | 同上 | 8 步 | `.safetensors`（`w4a8` / `int8_convrot`） | ComfyUI 生态专用，需自定义 PyTorch/CUDA 量化算子，不适合本机 `sd-server` |

### 共享重型组件说明（磁盘去重关键）
MiniMax-H3 家族模型均依赖以下公共组件，在 `models/_shared/sd-cpp.json` 体系下只需下载一次：
- **Text Encoder**：Qwen3-VL 对应版本的 **GGUF 量化权重**（注意：必须核对与 MiniMax-H3 / `stable-diffusion.cpp` 匹配的 hidden states 版本，切勿直接拉取 50GB+ 的 BF16 原版）
- **Video VAE**：`minimax_h3_video_vae_fp16.safetensors`
- **Audio VAE**：`minimax_h3_audio_vae_fp32.safetensors`

---

## 3. 与 `aigc-studio` 现有架构的映射

| 模块 / 文件 | 现状 | 接入 MiniMax-H3 视频所需改动 |
| :--- | :--- | :--- |
| `models/_shared/sd-cpp.json` | 当前锁定 `leejet/stable-diffusion.cpp` 的 `master-1173-95bb623`（含 Vulkan & CUDA 12 Windows 二进制）。 | 核查并升级到正式支持 MiniMax-H3、`hyperflow-h3-flash` 及 `sd-server /sdcpp/v1/vid_gen` 的上游 release；登记公共 Qwen3-VL GGUF 与 Video/Audio VAE 文件。 |
| `server/local-gpu/runtime.js` | 已实现 `sd-server` 常驻进程托管、`BelowNormal` 低优先级、以及 `--offload-to-cpu` / `--params-backend disk` / `--vae-tiling` 显存自适应降档。 | 1. 扩展启动参数支持 `--audio-vae` 及视频模式参数；<br>2. 显存与**系统内存（RAM）+ 磁盘空间**前置预算校验（避免 16GB RAM 机器直接卡死）。 |
| `server/local-gpu/bridge.js` | 已实现 Host daemon v2 协议到 `sd-server /sdcpp/v1/*` 的异步翻译；当前 `JOB_TTL_MS = 10 * 60 * 1000`（10 分钟），且仅支持生图接口。 | 1. 新增视频任务分支，对接 `POST /sdcpp/v1/vid_gen` 与 `GET /sdcpp/v1/jobs/{id}`；<br>2. 放宽视频任务的 `JOB_TTL_MS` 与轮询超时（至少支持 20–30 分钟）；<br>3. 核查返回产物格式，必要时补充音视频封装（MP4 mux）；<br>4. 验证 `/cancel` 能否及时中止视频采样并释放显存。 |
| `server/jobs/dispatcher.js` | 第 631–775 行目前 `preset.mediaType === 'video'` 仅分发给 `requestCloudVideo`（`server/video-api.js`）。 | 扩展视频任务分发，允许 `local-gpu`（以及未来远端 GPU Worker）承载 `mediaType: 'video'` 任务，复用现有 MP4 落盘与历史记录结构。 |
| `worker/requirements-gpu.txt`（备选路线） | 已锁定 `Python 3.11 + torch==2.6.0+cu124 + diffusers==0.43.0 + transformers==5.23.0 + peft==0.21.3 + gguf==0.19.0`。 | **天然满足** `VideoRebirthAI/hyperflow`（要求 `torch>=2.6`, `diffusers>=0.40`, `transformers>=4.57`）依赖基线。若后续做云端/私有 GPU Worker 视频生成，仅需补视频输出封装（如 `ffmpeg`）与 Worker 侧 loader。 |

---

## 4. 给 Coding 专员的深度调研清单（Checklist）

在编写任何正式业务代码之前，请 Coding 专员按以下顺序完成核查与最小实机冒烟，并把结论回填到设计文档中：

### 任务 1：核查 `stable-diffusion.cpp` 上游支持状态
- [ ] 检查 `leejet/stable-diffusion.cpp` 最新 release（对比当前 `master-1173-95bb623`），确认：
  1. MiniMax-H3 与 `hyperflow-h3-flash-4/6/8` 是否已合入官方 `master` release 二进制（Windows CUDA 12 & Vulkan）；
  2. `sd-server` 是否已支持 `POST /sdcpp/v1/vid_gen`、`GET /sdcpp/v1/jobs/{id}` 以及取消接口；
  3. 是否支持 `t2va`（文生音视频）、`fl2va`（首帧/首尾帧图生音视频）、`ref2va`（参考图生音视频）的 HTTP 请求字段定义。
- **产出**：确切的 release tag、CLI / `sd-server` 请求与响应 JSON Schema。

### 任务 2：核查 `sd-server` 视频输出格式与音轨封装
- [ ] 实测确认 `POST /sdcpp/v1/vid_gen` 完成后返回的是：
  - **情况 A**：直接包含视频+32kHz 立体声音轨的完整 MP4 文件/字节流；
  - **情况 B**：帧序列（PNG/WebP/AVI）+ 独立 WAV 音频文件。
- **产出**：若是情况 B，评估 Host 侧封装方案（轻量 `ffmpeg` 静态二进制 vs 现有依赖）及其体积/许可影响。

### 任务 3：锁定最小可运行 GGUF 权重清单（含 SHA256 与体积）
- [ ] 在 Hugging Face 核实并固定 revision、文件大小与 SHA256：
  1. `VideoRebirthAI/hyperflow-h3-flash` 中的 `fl2va_gguf`（`Q3_K_M` / `Q4_K_M` / `Q8_0`）；
  2. `TenStrip/10Eros-Max` 最新稳定版（v1.0 或最新 Turbo 版）对应的**社区 GGUF 仓库**（确认是否与 `stable-diffusion.cpp` 完全兼容，不报错、不出 NaN）；
  3. 配套的 **Qwen3-VL GGUF 文本编码器**、**Video VAE**、**Audio VAE** 确切文件（确认两款模型是否 100% 共享同一套编码器与 VAE）。
- **产出**：可直接填入 `models/_shared/sd-cpp.json` 的资产清单表。

### 任务 4：本机实机冒烟测试（关键性能与稳定性数据）
- [ ] 在测试机上用 `sd-cli` / `sd-server` 分别跑通 `HyperFlow H3 Flash (Q4_K_M)` 与 `10Eros-Max Turbo (GGUF)` 各一条 480p / 720p 生成：
  1. 记录真实 **VRAM 峰值**、**系统 RAM 峰值**、**总耗时**（6 步 / 8 步）及 **画面+立体声音频质量**；
  2. 验证 `--offload-to-cpu`、`--params-backend disk`、`--max-vram` 在 8GB / 12GB / 16GB 显存档位下的稳定性；
  3. 验证任务运行期间的实时进度粒度（能否按步数汇报）以及**中途取消**后显存/内存释放情况；
  4. 明确硬件分档建议（推荐档：`12GB–16GB+ VRAM & 32GB RAM`；可用偏慢档：`8GB VRAM & 32GB RAM` 或 `16GB RAM + 虚拟内存` 的实测下限）。

### 任务 5：评估云端 Worker（Diffusers）是否同步规划
- [ ] 核查 `worker/requirements-gpu.txt` 现有环境运行 `VideoRebirthAI/hyperflow-h3-flash`（Python 包 / Diffusers 管线）是否需要新增系统包（如 `ffmpeg`）或自定义模型类（`HyperFlowH3FlashTransformer3DModel`）。
- **产出**：明确首版是“纯本机 `sd-server` 先行”，还是“本机 + 云端 Worker 双端同步”。

### 任务 6：合规与产品交互边界确认
- [ ] 审阅 **MiniMax H3 Community License Agreement** 原文条款：
  - 地域限制（欧美、英国、韩国等地区部署需事先获得 MiniMax 书面授权）；
  - 商业年营收门槛（超过 2000 万美元需书面许可）；
  - 生成物署名/标识义务。
- **产出**：设计下载前许可确认弹窗/说明文案（参考 `models/krea-2` 的 `gated` / 许可声明模式，绝不随安装包分发权重）。

---

## 5. 风险与注意事项

1. **内存门槛高于显存门槛**：社区宣称的“极限 8GB 显存 + 16GB 内存”在 Windows 上依赖激进的 CPU 卸载与超大页面文件，极易导致系统卡顿或 OOM。产品侧必须把**系统内存（推荐 ≥32GB）与剩余磁盘空间（≥30–40GB）**作为硬性前置提示。
2. **长任务超时链条**：生成耗时在 10–15 分钟级时，除了 `local-gpu/bridge.js` 的 `JOB_TTL_MS`，还需同步排查 `shared/contract.js` 中 `TIMEOUTS`、前端 SSE/轮询保活以及 Electron 空闲休眠策略，避免任务跑到 90% 被宿主误判超时杀死。
3. **10Eros-Max 迭代频繁**：该社区仓库存在多个 `beta` 与 `v1.0` 分支，GGUF 往往由第三方（如 `Abiray` 等）转制，接入时必须按 `revision` 锁定具体 commit 与 SHA256，防止上游删改文件导致下载校验失败。

---

## 6. 参考资料与调研链接清单

### 官方模型与代码仓库（HyperFlow / MiniMax-H3）
- **HyperFlow 8 步 LoRA（Hugging Face）**：https://huggingface.co/VideoRebirthAI/hyperflow
- **HyperFlow LoRA Loader 与示例（GitHub）**：https://github.com/Video-Rebirth/hyperflow
- **HyperFlow H3 Flash 14B 剪枝版权重（Hugging Face，含 GGUF）**：https://huggingface.co/VideoRebirthAI/hyperflow-h3-flash
- **HyperFlow H3 Flash 推理代码与 CLI（GitHub）**：https://github.com/Video-Rebirth/hyperflow-h3-flash
- **ComfyUI 官方节点参考（GitHub）**：https://github.com/Video-Rebirth/ComfyUI-HyperFlow-Flash
- **HyperFlow-Infinity 长视频 Agent Harness（GitHub，仅作生态参考）**：https://github.com/Video-Rebirth/hyperflow-infinity

### 社区融合版与 GGUF 权重（10Eros-Max）
- **10Eros-Max 主仓库（Hugging Face，含 W4A8 / INT8 / Turbo 等）**：https://huggingface.co/TenStrip/10Eros-Max
- **10Eros-Max 文件列表页**：https://huggingface.co/TenStrip/10Eros-Max/tree/main
- **社区 GGUF 仓库示例（Turbo 8 步 GGUF）**：https://huggingface.co/Abiray/10Eros-Max-Turbo-Beta7-GGUF
- **社区 GGUF 仓库示例（Hybrid GGUF）**：https://huggingface.co/Abiray/10Eros-Max-Hybrid-Beta5-GGUF
- **社区 GGUF 仓库示例（ref2va GGUF）**：https://huggingface.co/Abiray/10Eros-Max-ref2va-Beta2-GGUF
- **社区量化参考（INT8 ConvRot / NVFP4）**：https://huggingface.co/DmitryDB/MiniMax-H3-10Eros-Max-Quants

### 上游推理引擎与项目内相关文件
- **上游 C/C++ 引擎仓库**：https://github.com/leejet/stable-diffusion.cpp
- **ComfyUI GGUF 加载器参考**：https://github.com/city96/ComfyUI-GGUF
- **项目内相关代码参考**：
  - `models/_shared/sd-cpp.json`（当前 `sd-server` 引擎与共享资产清单）
  - `server/local-gpu/runtime.js`（本机 `sd-server` 进程托管与显存降档）
  - `server/local-gpu/bridge.js`（`sd-server` `/sdcpp/v1/*` 协议桥）
  - `server/jobs/dispatcher.js`（任务分发，含当前云端视频分支）
  - `server/video-api.js`（当前商业视频 API 适配与 MP4 尺寸探测）
  - `worker/requirements-gpu.txt`（云端/私有 GPU Worker 的 Python/Diffusers 依赖基线）

# MiniMax-H3 本机视频研究文档核查报告（2026-12-04）
核查对象：[MINIMAX_H3_LOCAL_VIDEO_RESEARCH_20261203.md](MINIMAX_H3_LOCAL_VIDEO_RESEARCH_20261203.md)

核查方式：上游 `stable-diffusion.cpp` 源码与发行版、Hugging Face API 文件树/LFS SHA-256、项目现有代码与实测记录。未下载 30GB 级权重，未在 NVIDIA GPU 上执行生成；本文把“已证实”“未证实”分开标注。

## 1. 结论先行
**方向成立，而且比原文预期更接近可落地。** 当前项目锁定的 `master-1173-95bb623` 已经是截至 2026-12-02 的最新发行版，源码和 Windows 二进制都包含 MiniMax-H3、HyperFlow two-time 低秩权重以及 `/sdcpp/v1/vid_gen`，不需要先升级引擎。项目也已有 H3 探针和 RTX 3090 实测记录，可以直接复用。

但原文不能按字面直接排期，主要有 8 处需要修正：

1. **`JOB_TTL_MS` 不是长任务超时。** 它只清理已完成超过 10 分钟的记录；真正会把 10–15 分钟视频杀在轮询阶段的是 `TIMEOUTS.remoteJobMs = 600000` 和 `generationBudgetMs()`。
2. **“8GB 显存可跑”没有官方依据。** 官方只测了 24GB/32GB GPU，16GB 明确写“未测”；8GB 更没有任何 H3 生成证据。
3. **输出格式不是“帧序列 + WAV”或“直接 MP4”二选一。** `sd-server` 返回单个已编码容器（`result.b64_json`），但 H3 音轨在 WebM/MP4 中需要 FFmpeg；发行 zip 不自带 ffmpeg，AVI 才有内置 PCM 音轨。
4. **10Eros-Max v1.0 没有 GGUF。** 现有社区 GGUF 是 Beta7、Beta5、Test4 等版本；Beta7 的 Q4_K_M 是 10.77GiB，且 README 只写 ComfyUI 加载。
5. **文本编码器不是“小 GGUF”这么简单。** sd.cpp 官方推荐 Qwen3-VL-32B 的 Q4_K_M GGUF，单文件 16.97GiB；Flash Q4 整套约 30.81GiB。30–40GB 磁盘估算成立，但 16GB RAM 需要实测。
6. **本机无法做实机冒烟。** 当前机器是 AMD Radeon 880M 核显、约 27.8GB 内存、无 NVIDIA CUDA 设备。
7. **本机视频接入不止改 `dispatcher.js` 和 `bridge.js`。** `submit.js` 只有商业 API 分支会创建 video job；本机/私有 Worker 的 video 入队、校验、能力位、超时和结果落盘都需要补。
8. **许可比原文写的更重。** H3 许可排除欧盟、英国、韩国、美国；商业产品还需在 UI 显著展示 “MiniMax H3”，公开传播生成物需明确标注 AI 生成内容。10Eros 还叠加 LTX 2.3、Wan 2.2、Krea 2 的许可。

## 2. 逐项事实核查
| 原文说法 | 核查结果 | 证据与修正 |
| --- | --- | --- |
| HyperFlow 是 31B MiniMax-H3 的 8 步 LoRA，不适合首接 | **成立** | `VideoRebirthAI/hyperflow` 存在；模型卡定位为全尺寸 H3 的 8-step LoRA。 |
| HyperFlow H3 Flash 是剪枝版，13.7B（fl2va）/13.9B（ref2va） | **成立** | 官方模型卡明确写 13.7B / 13.9B，少于 31B 的一半。 |
| Flash 默认 6 步、CFG 1.0，支持 4/6/8 步 | **成立** | 官方模型卡；sd.cpp 提供 `hyperflow-h3-flash-4/6/8` sigma 预设。 |
| Flash 输出 24fps + 32kHz 立体声 | **成立** | 官方模型卡；`sd-server` 的视频结果携带音频。 |
| 支持 `t2va` / `fl2va` / `ref2va` | **基本成立，需限定** | `t2va` 由 `fl2va_*` 分区承担；GGUF 的 `ref2va` 只支持图片参考，视频/音频参考需要 Python 包。 |
| GGUF 有 Q3_K_M / Q4_K_M / Q8_0 | **成立** | 实际文件：Q3_K_M 6.72GiB、Q4_K_M 8.43GiB、Q8_0 13.90GiB。原文的 7.2/9.1/15GB 是十进制 GB，口径不同，不是错误。 |
| `stable-diffusion.cpp` 已支持 H3 / HyperFlow / `vid_gen` | **成立，且比原文预期更早** | 锁定版 `master-1173-95bb623` 源码已有 `minimax_h3.hpp` two-time、低秩块和 `api.md` 的 `/sdcpp/v1/vid_gen`；发行日期 2026-12-02。 |
| 需要“升级到正式支持 H3 的 release” | **不需要** | `master-1173-95bb623` 已是 latest；当前 `models/_shared/sd-cpp.json` 的 `engine.releaseTag` 正是它。 |
| `sd-server` 支持 `POST /sdcpp/v1/vid_gen`、`GET /jobs/{id}`、`POST /jobs/{id}/cancel` | **成立** | `examples/server/api.md` 明确列出；Windows 发行 zip 包含 `sd-server.exe`。 |
| 当前 `JOB_TTL_MS = 10 分钟`，需要放宽以支持 20–30 分钟视频 | **部分错误** | `JOB_TTL_MS` 只清理 `completedAt` 超时的已完成记录，不杀运行中任务；真正的问题是默认 10 分钟轮询预算。 |
| `sd-server` 结果可能是帧序列 + WAV，需要 Host 侧封装 | **不准确** | 成功结果是一个已编码容器（`result.b64_json` / `mime_type` / `fps` / `frame_count`）。但 WebM/MP4 带音轨要求 FFmpeg；AVI 内置 PCM 音轨。 |
| 10Eros-Max v1.0 有社区 GGUF，可与 Flash 共用组件 | **未证实，且 v1.0 GGUF 不存在** | `TenStrip/10Eros-Max` 有 v1.0 safetensors / INT8；社区 GGUF 只有 Beta7、Beta5、Test4 等。Beta7 Q4_K_M 为 10.77GiB，README 只写 ComfyUI。 |
| 10Eros 与 Flash 共用同一套 Qwen3-VL、Video/Audio VAE | **很可能，但模型卡未明确保证** | 同为 H3 衍生，工作流通常复用标准 H3 组件；但 10Eros 有 “Fast Omni timestep / refolded” 等改动，必须实测加载与音画结果。 |
| 不低于 32GB 系统内存是推荐配置 | **成立，建议保留** | 官方 24GB/32GB GPU 档位配 16GB 系统内存的 ComfyUI `--fast-disk` 有数据；sd.cpp `--offload-to-cpu` 的 16GB 未验证。32GB 更稳妥。 |
| 8GB 显存 + 32GB RAM 或 16GB RAM + 虚拟内存可用 | **不成立/未证实** | 官方明确写 16GB GPU 未测；24GB 是已测档位。8GB 只能作为实验，不应写成产品下限。 |
| 10Eros 8 步 Turbo 出片 | **v1.0 是 8stepTurbo，但 GGUF 只有 Beta7** | `10Eros_Max_8stepTurbo_v1.0_hybrid.safetensors` 存在；Beta7 README 推荐 6–8 步。两者不是同一权重。 |
| 许可排除欧美、英国、韩国，2000 万美元需授权 | **成立，但原文漏了 UI 与 AI 标识** | 许可原文：Excluded Territories 为 EU、UK、韩国、美国；年营收超过 2000 万美元需书面授权；商业产品 UI 必须显著展示 “MiniMax H3”；公开内容需披露 AI 生成。 |

## 3. 上游能力与 API 事实
### 3.1 引擎版本
- 当前锁定：`master-1173-95bb623`，发布页日期 `2026-12-02T17:14:33Z`，是 latest。
- 该 release 的 Windows Vulkan zip 包含 `sd-server.exe` 和 `sd-cli.exe`；本机运行 `sd-server.exe --help` 能看到 `--audio-vae`、`--diffusion-model`、`--offload-to-cpu`、`--params-backend`、`--vae-tiling`。
- 本机运行 `sd-cli.exe --list-devices` 能枚举 `AMD Radeon(TM) 880M Graphics` 的 Vulkan 设备；这只能证明引擎可启动，不代表能跑 14B 视频。
- 上游 `docs/models/minimax_h3.md` 在 `95bb623` 已列出 HyperFlow FL2VA/Ref2VA 配方；`src/model/diffusion/minimax_h3.hpp` 已包含 `two_time`、`endpoint_time_embedder`、`LowRankShape`。HF 模型卡里“apply patch to 3be2378”是旧版说明，当前发行版不需要再打补丁。

### 3.2 `vid_gen` 请求
`POST /sdcpp/v1/vid_gen` 返回 `202`，响应含 `id`、`kind`、`status`、`created`、`poll_url`。关键字段：

| 字段 | 说明 |
| --- | --- |
| `prompt` / `negative_prompt` | H3 使用 `CFG=1`，负向词留空。 |
| `width` / `height` | 必须是 32 的倍数；H3 默认 1344×768，480p 可用 864×480。 |
| `video_frames` / `fps` | H3 按 `17n + 5` 向上对齐，最小 5，固定 24fps；124 帧约 5.2 秒，362 帧约 15 秒。 |
| `init_image` / `end_image` | 首帧 / 首尾帧。 |
| `ref_images` | H3 Ref2VA 图片参考；不能与 `init_image` / `end_image` 同时使用。 |
| `sample_params.sample_steps` | Flash 默认 6；也支持 4/8。 |
| `sample_params.custom_sigmas` | 传 HyperFlow 的 6 步 sigma 数组；不能用 CLI 的 `--sigmas hyperflow-h3-flash-6` 字符串直接代替 API 数组。 |
| `sample_params.guidance.txt_cfg` | `1.0`。 |
| `output_format` | `webm` / `webp` / `avi` / `mp4`；默认取当前构建支持的第一个格式。 |

完成后的 `GET /sdcpp/v1/jobs/{id}` 返回：

```json
{
  "status": "completed",
  "result": {
    "output_format": "webm",
    "mime_type": "video/webm",
    "fps": 24,
    "frame_count": 124,
    "b64_json": "..."
  }
}
```

这与当前 `bridge.js` 假设的 `result.images[]` 不同，必须新增视频分支。

### 3.3 音轨与 FFmpeg
- `POST /vid_gen` 成功时返回单个容器，不是帧目录。
- WebM 内置编码器遇到音频会抛错；只有检测到 FFmpeg 才回退到 FFmpeg 编码（`src/dgl/ops/media_encoding.cpp`）。
- MP4 始终走 FFmpeg，输出 fragmented H.264/AAC。
- AVI 使用内置 MJPEG + PCM 音轨，不依赖 FFmpeg，但浏览器兼容性差。
- 发行 zip 不包含 ffmpeg。本机虽然能通过 PATH 找到 `D:\software\ffmpeg\bin\ffmpeg.exe`，但终端用户不能假设存在。

**结论：** 若产品要直接交付浏览器可播放的 MP4/WebM 带音轨视频，必须把 FFmpeg 作为本机运行时依赖一起准备（或先落 AVI 再由 Host 转码）。原文提到的“评估 ffmpeg 静态二进制”是必要的，不是可选项。

## 4. 项目代码接入差距
### 4.1 已具备、无需改动的部分
- `server/output.js` 已支持 `result.tempPath` + `mediaType: 'video'`，会写 `01.mp4` 并记录 `duration`；视频落盘不必重写。
- `server/jobs/progress.js` 已能识别 `video/webm` / `video/mp4` 扩展名。
- `server/local-gpu/runtime.js` 已支持 `--diffusion-model`（有 `llmPath` 时）、`--vae`、`--llm`、`--llm_vision`、`--params-backend`、`--offload-to-cpu`、`--vae-tiling`。
- `models/_shared/sd-cpp.json` 已是“引擎 + 共享资产”的登记处；`models/<id>/spec.json` + `models/<id>/backends/sd-cpp.json` 经 `npm run models:build` 生成前端目录。

### 4.2 必须补的代码点
| 文件 | 现状 | 需要补 |
| --- | --- | --- |
| `models/_shared/sd-cpp.json` | 没有 H3 资产 | 新增 Flash Q4/Q3 主干、Qwen3-VL-32B Q4 GGUF、Video VAE、Audio VAE 的 `url`、`bytes`、`sha256`、固定 revision。 |
| `models/<new-id>/spec.json` | 无本机视频 preset | 新增 `mediaType: "video"`、`gated: true`、许可文案、24GB `minVramMb`、24fps、`17n+5` 帧约束、6 步/CFG 1、T2VA/FL2VA/Ref2VA 能力位。 |
| `models/<new-id>/backends/sd-cpp.json` | 无 | 填 `modelPath`、`vaePath`、`llmPath`、`audioVaePath`，以及 6 步 `customSigmas`。 |
| `server/local-gpu/config.js:27` | `EXTRA_MODEL_PATH_KEYS` 不含 `audioVaePath` | 加入 `audioVaePath`，否则配置归一/存在性校验会丢掉音频 VAE。 |
| `server/local-gpu/runtime.js:424` | 启动参数没有 `--audio-vae` | 在 `buildServerArgs` 中按 `config.audioVaePath` 追加 `--audio-vae`。 |
| `server/local-gpu/runtime.js:60` | `activationOverheadBytes()` 按图片画幅估算 | H3 124–362 帧的激活远高于图片；需要视频专用预算，或至少用 `minVramMb >= 24000` 覆盖公式。 |
| `server/local-gpu/runtime.js:751` | `submit()` 硬编码 `/sdcpp/v1/img_gen` | 增加 `submitVideo()` 或 `mode` 参数，提交到 `/sdcpp/v1/vid_gen`。 |
| `server/local-gpu/runtime.js:28` | 启动超时 60 秒 | 首次加载 30GB 权重可能超过 60 秒；需按视频模型放宽，或确认权重只在首个 job 内加载。 |
| `server/local-gpu/bridge.js:383` | `buildSdRequest` 固定 `output_format: 'png'`、`batch_count: 1` | 新增视频分支：`video_frames`、`fps`、`init_image`/`end_image`、`ref_images`、`custom_sigmas`、`output_format`。 |
| `server/local-gpu/bridge.js:484` | `mapSdJobToRemote` 只读 `result.images` | 新增 `result.b64_json` 分支，写入临时文件并返回 `tempPath` / `mediaType: 'video'`。 |
| `server/local-gpu/bridge.js:565` | 能力位没有 video | `/health` 增加 `video: true`、视频输出格式/时长范围，避免前端把本机视频当成不可用。 |
| `server/jobs/submit.js:231` | 只有 `isCloudApiProvider` 分支创建 video job | 增加 local-gpu / private-worker 视频入队分支；校验参考图、时长、分辨率，设置 `mediaType: 'video'`。 |
| `server/jobs/dispatcher.js:631` | video 分支只在 `generateCloud()` | 在本地/远端执行路径前置 video 分支，或让 `generateCloudVideo` 同时支持 local-gpu。 |
| `server/jobs/progress.js:210` | 只有 local quality-q4/q8 放宽到 1 小时 | 增加 `job.mediaType === 'video'` 的预算（建议 45–60 分钟），否则 10 分钟默认预算会杀死长视频。 |
| `shared/contract.js:917` | `remoteJobMs = 600000` | 视频需要单独预算，不能直接改全局图片超时；至少给 video 一个明确上限。 |
| `shared/contract.js:928` | `remoteGenerateMaxBytes = 48MB` | 15 秒 768p MP4 的 base64 可能接近/超过 48MB；建议提高到 128MB 或改走 artifact 下载。 |
| `server/providers/local-gpu.js:180` | 模型路径列表不含 `audioVaePath` | 加入 `audioVaePath`，并在 `modelRuntimeChanged`（`bridge.js:96`）中加入，保证切换模型时重建进程。 |
| `server/local-gpu/runtime.js:269` | `vaeBytes` 只统计 `vaePath` | 把 `audioVaePath` 计入预算，避免低估约 0.6GiB。 |
| Worker | `worker/requirements-gpu.txt` 的 Python 依赖满足 HyperFlow 基线 | 但 `worker/daemon.py` 没有 video 生成/输出链路；首版不应同时承诺本机 + Worker 双端。 |

### 4.3 关键误判：`JOB_TTL_MS`
`server/local-gpu/bridge.js:611` 的逻辑是：

```js
if (record.completedAt && record.completedAt < Date.now() - JOB_TTL_MS) jobs.delete(id)
```

它只删除**已经完成**的记录，不会中止正在采样的任务。真正会让 20 分钟视频失败的是：

- `server/jobs/progress.js:210` 的 `generationBudgetMs()` 返回 `TIMEOUTS.remoteJobMs`（600000ms）；
- `waitForJob` 在这个预算内轮询，超时后抛 `generate_timeout`；
- 本机提交本身有 35 分钟窗口（`progress.js:223`），但轮询预算仍是 10 分钟。

因此，正确改动是给 video job 单独的 generation budget，而不是只改 `JOB_TTL_MS`。`JOB_TTL_MS` 可以顺带从 10 分钟提到 30 分钟，用于客户端重连后取回已完成结果。

## 5. 资产清单（已核对）
以下均为 Hugging Face API 返回的实际字节数与 LFS SHA-256；下载 URL 应使用 `/resolve/<revision>/<path>` 固定 revision。

### 5.1 HyperFlow H3 Flash 首版推荐
仓库 revision：`6834923e1a9ca4d15a2349a622b6677bea1404cb`

| 组件 | 文件 | 字节 | GiB | SHA-256 |
| --- | --- | ---: | ---: | --- |
| FL2VA 主干 Q4_K_M | `fl2va_gguf/minimax_h3_fl2va_hyperflow_flash_14b-Q4_K_M.gguf` | 9,053,456,480 | 8.43 | `ee251661dffdebfa4a8c2555d2967b642f0efe9f2e350830a6e5c691935e23c3` |
| FL2VA 主干 Q3_K_M | `fl2va_gguf/...-Q3_K_M.gguf` | 7,215,807,072 | 6.72 | `f43bf830bb0097046eb6332c7aa95ede02885f0485e989f98031928b7bcd3d06` |
| FL2VA 主干 Q8_0 | `fl2va_gguf/...-Q8_0.gguf` | 14,929,689,696 | 13.90 | `9b7aebc17bd1be998bb82aa65409514c85e97e7b63559b75f206c44db17f7b2b` |
| Ref2VA 主干 Q4_K_M | `ref2va_gguf/minimax_h3_ref2va_hyperflow_flash_14b-Q4_K_M.gguf` | 9,220,352,512 | 8.59 | `a6b3018230cfcc35c552d7c2b2c5533fe37067f03f413ce7f9ddf7fcdea6ec2d` |
| Qwen3-VL-32B 文本编码器 Q4_K_M | `leejet/MiniMax-H3-GGUF` / `qwen3vl_32b_minimax_h3-Q4_K_M.gguf` | 18,218,065,024 | 16.97 | `11e6efe70a57ce7f4838c47bdbd1a1c4b8ce10e2b7747f1b065990b70f4b05fc` |
| Video VAE | `Comfy-Org/MiniMax-H3` / `vae/minimax_h3_video_vae_fp16.safetensors` | 5,207,808,496 | 4.85 | `7c1f131492e7eddacaac9069a61b81bdd39de5cc96561e677c5eab1cdce5e522` |
| Audio VAE | `Comfy-Org/MiniMax-H3` / `vae/minimax_h3_audio_vae_fp32.safetensors` | 605,254,808 | 0.56 | `8e505d95dd1561d47abd43d4238fd40d9bb1ae9e147ed0a4cba778d76ae4db48` |

**Q4 整套合计：33,084,584,808 字节 = 30.81GiB（33.08GB）**；Q3 合计 29.10GiB；Q8 合计 36.29GiB。实际下载还要留解压/临时空间，建议磁盘余量 ≥40GB。

文本编码器不要拉 ComfyUI 的 `nvfp4_awq` 14.61GB 文件给 sd.cpp；sd.cpp 需要 GGUF 或它能识别的 safetensors。`Comfy-Org` 的 BF16 文本编码器 47.97GB 虽可用，但不适合作为首版下载。

### 5.2 Ref2VA 的额外条件
- GGUF 的 `ref2va` 只接受图片参考；视频/音频参考需要 HyperFlow Python 包。
- Ref2VA 需要 Qwen3-VL 的视觉塔/DeepStack 信息。`leejet/MiniMax-H3-GGUF` 没有单列 mmproj 文件，SDK 是否从同一 GGUF 读取视觉塔需要在 24GB 机器上实测；若分离，启动参数还要加 `--llm_vision`。
- 不要用 FL2VA 权重跑 Ref2VA；两者是不同分区。

### 5.3 ClipProj 轻量文本端（建议并行验证）
项目现有探针已经有 `q4-clipproj` / `q3-clipproj` 档：Qwen3-VL-4B Q4 + `mmproj` 视觉塔 + `mmh3-4b-ClipProj-v3.1.safetensors`。整套约 19.18GiB，适合 16GB RAM / 较小显存的实验，但它是社区校准，输出与 32B 编码器“接近但不相同”。在产品质量验收前，不能把它当成 32B 的等价替代。

### 5.4 10Eros-Max 现状
- `TenStrip/10Eros-Max` revision `e2411fbe43e7a4629e271aba9aad68fe3a5c0137`，有 v1.0 8stepTurbo safetensors（37.46GB）和 INT8（21.32GB），**没有 v1.0 GGUF**。
- `Abiray/10Eros-Max-Turbo-Beta7-GGUF` revision `7cb7c1c94c994af5cc0adb3acb6c7b6a26eb0c52`，Q4_K_M 文件 11,564,180,576 字节（10.77GiB），SHA-256 `f3cc25a3434f8a99d755f40be7185cb1df207702414dbe157b821bad69976945`。
- 该 GGUF 的 README 只给出 ComfyUI `UnetLoaderGGUF` 用法，没有 sd.cpp 配方；10Eros 的 “Fast Omni timestep / refolded / hybrid” 是否被 sd.cpp 的 H3 loader 完整识别，未验证。
- 10Eros 比 Flash Q4 大 2.34GiB；不能按 Flash 的 14B 剪枝体积推算它的显存档位。

## 6. 性能与硬件判断
### 6.1 官方 Flash 数据（ComfyUI，1344×768，6 步）
| GPU | 5.2 秒 | 15 秒 | 备注 |
| --- | ---: | ---: | --- |
| RTX 5090 32GB | 99s | 575s | GGUF Q4_K_M，≥64GB RAM |
| RTX 4090 24GB | 157s | 830s | GGUF Q4_K_M |
| RTX 3090 24GB | 315s | 1835s | GGUF Q4_K_M |

官方明确：Q4_K_M 最小体积 9.1GB；在 24GB/32GB GPU、16GB 系统内存的 PC 上有 `--fast-disk` 数据；**16GB GPU 未测**。

### 6.2 项目已有实测（不是 HyperFlow Flash）
2026-11-26 的单 RTX 3090 实测使用 31B H3 + 8-step Turbo 衍生权重，832×480、124 帧、24fps、带 32kHz 立体声：

- 8-step Turbo Q4：中位 149.274 秒，GPU 峰值 16.29GiB，进程 RSS 峰值 18.43GiB；
- 20-step 基础 Q3：中位 323.415 秒，GPU 峰值 13.84GiB。

这证明“sd.cpp + H3 + 音频 + AVI/MP4 转码”链路可行，但**不能直接当成 Flash 14B 的成绩**；Flash 更小，理论上更快，但需要重新测。原文“10–15 分钟”对 3090 的 5 秒 480p 偏悲观；对 15 秒 768p 或更小卡则可能接近。

### 6.3 本机硬件
- GPU：AMD Radeon 880M 核显；无 NVIDIA CUDA。
- 内存：约 27.8GB。
- D 盘可用：约 163GB。
- Vulkan 设备枚举成功，但没有 24GB 级显存。

**结论：本机只能做协议、配置、二进制和单元测试，不能完成 H3 视频实机验收。** 需要 24GB NVIDIA（3090/4090）云机或私有 Worker。8GB/16GB 档位必须等 24GB 基线跑通后再单独测，不能写进首版支持矩阵。

## 7. 许可与产品边界
H3 Community License 的关键条款（原文见 `MiniMaxAI/MiniMax-H3/LICENSE`）：

- **地域**：仅限 Applicable Territory，排除欧盟、英国、韩国、美国；这些地区部署需 MiniMax 事先书面授权。
- **商业收入**：商业产品或服务年营收超过 2000 万美元，需事先书面授权（`api@minimax.io`）。
- **UI 标识**：商业产品/服务界面必须显著展示 “MiniMax H3”。
- **AI 内容披露**：向公共环境生成/传播内容时，必须清晰、显著地披露是机器生成。
- **再分发**：必须附带许可协议和 NOTICE，修改文件要显著标注，不能附加额外条款。
- **使用限制**：不得用输出改进其他 AI 模型；Hosted Service 必须实现第 V.5 条的安全保障、用户约束和举报机制。

10Eros-Max 的模型卡还明确：它带有来自 LTX 2.3、Wan 2.2、Krea 2 的角色/数据，这些源模型的社区许可也适用于对应部分。`models/krea-2/spec.json` 已记录 Krea 2 的营收门槛和托管 API 企业授权要求。**因此 10Eros 的合规审查成本明显高于 Flash，不应作为首版。**

项目已有 gated 模式可复用：`models/krea-2/spec.json` 中 `gated: true`、`licenseKind: "restricted"`、`licenseNotice` 双语说明；下载前必须让用户接受许可，且不随安装包分发权重。

## 8. 建议落地顺序
### P0：24GB 云机验证（先做，不改产品代码）
复用 `tools/probes/h3_sdcpp_probe.py` 和 `tools/probes/h3-sdcpp-assets.json`，新增 HyperFlow Flash profile：

- 3090 或 4090 24GB，32GB+ RAM，40GB+ 磁盘；
- Flash Q4_K_M，864×480 / 124 帧 / 6 步 / CFG 1；
- T2VA、FL2VA、Ref2VA（图片）各至少 3 条；
- 记录 VRAM/RSS/总耗时、音频是否非静音、MP4/AVI 播放、取消后显存释放；
- 再测 1344×768 / 124 帧与 15 秒（362 帧），确认 48MB 响应上限。

### P1：本机 `local-gpu` 视频纵切
只支持 24GB+ NVIDIA，明确拒绝 8GB/16GB：

- 新增 H3 Flash spec/backend 与 `_shared` 资产；
- 补 `audioVaePath`、`--audio-vae`、`vid_gen` 提交、`result.b64_json` 落盘；
- 补 video 入队、能力位、45–60 分钟预算；
- 准备 FFmpeg（或先落 AVI 再由 Host 转 MP4）；
- 前端按 24fps、`17n+5` 帧、1344×768/864×480、5.2–15 秒做约束，隐藏负向词。

### P2：10Eros 仅做独立研究
- 先确认 v1.0 是否有可用 GGUF；目前没有。
- 用 Beta7 Q4 在 24GB 卡上验证 sd.cpp 能否加载、是否 NaN/闪烁、音画是否正常。
- 同时做 LTX/Wan/Krea 许可叠加审查；未通过前不进入产品模型目录。

### P3：16GB/8GB 档位
只有在 24GB 基线、ClipProj 4B 文本端和 `--params-backend disk` 都验证后，才讨论 16GB；8GB 不应作为首版承诺。

## 9. 仍需实测的开放问题
1. Flash Q4/Q3 在 3090/4090 上的 sd.cpp 真实耗时与 VRAM（官方数据来自 ComfyUI，不是 sd.cpp）。
2. Ref2VA GGUF 是否需要单独的 `--llm_vision`，以及图片参考质量。
3. WebM/MP4 带音轨在 Windows 发行 zip 上的 FFmpeg 发现路径与打包方式。
4. 15 秒 768p 的 `result.b64_json` 是否超过 48MB；超过时应改 artifact 或提高上限。
5. `POST /jobs/{id}/cancel` 在视频采样中的实际延迟与显存释放。
6. 10Eros Beta7 GGUF 在 sd.cpp 的加载/数值稳定性。
7. 16GB 系统内存 + `--offload-to-cpu` 的真实下限。
8. Electron 长时间任务期间的休眠/断电策略是否需要在视频任务中额外阻止睡眠。

## 10. 主要证据链接
- 当前引擎发行版：https://github.com/leejet/stable-diffusion.cpp/releases/tag/master-1173-95bb623
- H3 上游文档：https://github.com/leejet/stable-diffusion.cpp/blob/95bb623/docs/models/minimax_h3.md
- `sd-server` API：https://github.com/leejet/stable-diffusion.cpp/blob/95bb623/examples/server/api.md
- HyperFlow H3 Flash：https://huggingface.co/VideoRebirthAI/hyperflow-h3-flash
- HyperFlow H3 Flash 文件树：https://huggingface.co/VideoRebirthAI/hyperflow-h3-flash/tree/main
- Qwen3-VL-32B H3 GGUF：https://huggingface.co/leejet/MiniMax-H3-GGUF
- MiniMax-H3 共享 VAE：https://huggingface.co/Comfy-Org/MiniMax-H3/tree/main/vae
- MiniMax-H3 许可：https://huggingface.co/MiniMaxAI/MiniMax-H3/blob/main/LICENSE
- 10Eros-Max：https://huggingface.co/TenStrip/10Eros-Max
- 10Eros Beta7 GGUF：https://huggingface.co/Abiray/10Eros-Max-Turbo-Beta7-GGUF
- 项目已有 3090 实测：`docs/H3_VIDEO_GPU_LIVE_20261126.md`
- 项目已有探针：`tools/probes/h3_sdcpp_probe.py`、`tools/probes/h3-sdcpp-assets.json`

## 11. 补充核查：Qwen3.5-9B 与 4B/8B ClipProj 方案（2026-12-04 追加）
### 11.1 `Alissonerdx/Qwen3.5-9B-Minimax-H3` 的真实形态
仓库 revision：`d47830a2576ffac2f20ff31bcf754d73250dea33`。

- 根目录只有 **projection（0.36GiB）+ LoRA（0.13GiB）**，没有适配器 GGUF，也没有完整 9B 文本编码器。
- `minimax_h3_qwen3.5_9b_projection.safetensors` 的 header 已核对：`W [4096,5120]`、`mean_in/std_in [4096]`、`mean_out/std_out [5120]`、`mlp.0 [8192,4096]`、`mlp.2 [5120,8192]`。这些张量名和维度与 sd.cpp 的 `ClipProjConnector` 对齐，**格式层面不是障碍**。
- 基座是 `Qwen/Qwen3.5-9B`（`model_type=qwen3_5`、32 层、hidden 4096、混合线性注意力）；其 GGUF 存在，例如 `unsloth/Qwen3.5-9B-GGUF` 的 Q4_K_M 为 5.29GB。但 9B 适配器本身没有 GGUF，LoRA 仍是 safetensors。

**不能直接接入 sd.cpp 的原因（按严重度排序）：**

1. **训练 tap 不一致。** 9B 模型卡明确写 projection/LoRA 使用 `tap=20`；sd.cpp 在 H3 路径把 ClipProj 的输出层硬编码为 `24`（`src/conditioning/llm_conditioner.cpp:720-721`）。直接把 projection 接进去会取错隐藏层，输出分布不对。
2. **架构不一致。** sd.cpp 的 H3 路径固定使用 `LLMArch::QWEN3_VL`（`llm_conditioner.cpp:99`）；`QWEN3_5` 只在 MOSS-Image 路径使用（`:102-104`）。Qwen3.5-9B 的 GGUF 需要 `QWEN3_5` 加载器，当前 H3 分支不会自动切过去。
3. **LoRA 没有被 sd.cpp 合并。** 9B 的 projection-only 指标是 text cosine `0.8919` / overall `0.8396`；联合 LoRA 后才是 `0.9507` / `0.9193`。sd.cpp 的 H3 文本编码路径没有“给 text encoder 合并 LoRA”的入口，直接用 projection 会明显掉质量。
4. **训练目标只覆盖 Ref2VA。** 模型卡把它定位为 MiniMax-H3 **Ref2VA** 的多模态编码器；T2VA / FL2VA 没有验证数据。不能用它直接替代 Flash 的文本/首帧生成。

**结论：** 9B 的 projection 文件格式兼容 sd.cpp，但语义上不兼容当前实现。要落地至少需要上游改三处：H3 分支识别 `qwen3_5`、ClipProj tap 可配置（20）、text-encoder LoRA 合并或离线转换。这不是“换个 `--llm` 参数”的成本，应先作为独立 spike，而不是首版方案。

### 11.2 sd.cpp 原生可用的“8B 档”
如果目标只是比 4B 更好的提示词/多语言表现，优先试 **Qwen3-VL-8B + ClipProj 8B**，不要先用 Qwen3.5-9B：

| 方案 | 文本编码器 | Projection | Flash Q4 整套 | sd.cpp 现状 |
| --- | --- | --- | ---: | --- |
| 4B ClipProj | `Qwen3VL-4B-Instruct-Q4_K_M.gguf` 2.49GB + mmproj 0.84GB | `mmh3-4b-ClipProj-v3.1-mlp` 0.50GB | 约 17.4GiB | 4B 已随 base H3 Q3 在 3090 验证；Flash 需另测 |
| 8B ClipProj | `Qwen3VL-8B-Instruct-Q4_K_M.gguf` 5.03GB + mmproj 1.16GB | `mmh3-8b-ClipProj-v3.1-mlp` 0.60GB | 约 20.2GiB | 同一套 4096→5120 / tap24 契约，参数级兼容 |
| Qwen3.5-9B | `Qwen3.5-9B-Q4_K_M.gguf` 5.29GB | 9B projection 0.36GiB + LoRA | 约 19.3GiB | 需要改 arch + tap + LoRA，不能直接跑 |

ClipProj 官方 v3.1 报告给出的 held-out cosine：4B `0.7944`，8B `0.7970`；并明确写“image scores 没有可测量差距”，主要收益在多语言发音。**所以 8B 是轻微升级，不是 9B 级别的跃迁；4B 仍是性价比最高的首选。**

### 11.3 880M 核显能否跑 4B ClipProj 冒烟
技术上“能加载”的概率不低，但“跑完整 480p 5 秒”没有产品意义：

- 4B ClipProj + Flash Q4 整套约 **17.4GiB**；本机 27.8GB 内存、163GB 空闲磁盘，纸面够用。
- 880M 是 UMA 核显（约 4GB 专用显存，可共享系统内存），没有 24GB 级显存；官方 16GB GPU 都未测，8GB 更无数据。
- 3090 的 480p/124 帧/20 步实测中位 323 秒；880M 计算规模远低于 3090，完整 5 秒/6 步可能到 **1–3 小时**，且有 17GiB 权重 + 激活导致的 OOM/系统卡顿风险。
- 合理的 bounded smoke 是 **480p、5 帧、1 步**，加 `--params-backend disk --offload-to-cpu --max-vram ... --vae-tiling`；通过后再试 **33 帧、1 步**。这能拿到“能加载、能出音视频、单步耗时”的数据，但不能当作 5 秒成片性能或产品验收。

**建议：** 先用 24GB 3090/4090 做 Flash Q4 + 4B ClipProj 的画质/耗时基线；880M 只做可选的加载冒烟。若 4B 画质可接受，再考虑 8B ClipProj；9B 作为独立上游兼容性课题，不进入当前排期。

## 12. 24GB 4090 基线实测（2026-12-04 完成）
已在单张 RTX 4090 24GB（加拿大节点，CUDA 12.4）完成 `Flash Q4_K_M + 4B ClipProj v3.1 MLP` 与 `32B 文本端` 的对照，共 8 条 124 帧 T2VA：

| 档位 | 480p 冷进程 | 720p 冷进程 | GPU 峰值 | 进程 RSS |
| --- | ---: | ---: | ---: | ---: |
| 4B ClipProj | 80.9–81.9s | 239.0s | 13,415 / 18,615MiB | 9,277MiB |
| 32B | 89.3–89.7s | 246.2s | 13,415 / 18,615MiB | 16,606MiB |

- 4B 在三条 480p 提示词上均通过主体、动作、字幕/对白与 32kHz stereo 校验；32B 通常更暖、更有细节，4B 略平但可用。
- 4B 比 32B 快约 9%（480p）和 3%（720p），RSS 低约 44%；GPU 峰值相同。
- 本轮 Vast 实例总账单 **$0.722**（GPU $0.598、下载 $0.099、存储/上传 $0.025）；32B 增量下载没有耗尽余额。

完整方法、逐条指标、接触表、成本与限制见 [MINIMAX_H3_FLASH_4B_BASELINE_20261204.md](../reports/MINIMAX_H3_FLASH_4B_BASELINE_20261204.md)。结论：**24GB 默认接 4B ClipProj，32B 作为可选高画质档**；下一步补 15 秒、Ref2VA 和多 seed。

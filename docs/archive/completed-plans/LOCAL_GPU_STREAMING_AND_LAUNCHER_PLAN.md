# 低内存流式推理与「游戏电脑模型启动入口」适配方案

> **制定日期**：2026-11-28  
> **状态**：📋 规划与调研大纲已落档，待后续深度调研与真机摸底后实施  
> **关联文档**：[`COMPUTE_AND_LOCAL_GPU_LOOP_PLAN.md`](COMPUTE_AND_LOCAL_GPU_LOOP_PLAN.md)、[`LOCAL_GPU_VULKAN_PLAN.md`](../../plans/LOCAL_GPU_VULKAN_PLAN.md)、[`MINIMAX_H3_IMAGE_SPEC.md`](MINIMAX_H3_IMAGE_SPEC.md)、[`H3_VIDEO_ACCELERATION_RESEARCH.md`](../research/H3_VIDEO_ACCELERATION_RESEARCH.md)

---

## 1. 第一性原理与产品机会判断

### 1.1 问题起源

近期社区验证了 `nihui/h3-ncnn-vulkan` 与 `nihui/h3image-ncnn-vulkan` 可以在 **4 GB 内存 + 6 GB 显存** 的机器上通过 **自动权重流式换页（Weight Streaming）+ 分块 VAE** 跑通完整 BF16 的 MiniMax-H3 视频（~128 GB）与图像（~93.5 GB）模型，不依赖 Python、PyTorch 或 CUDA。

回到创作者和主流 PC 玩家（常见配置：**8–16 GB 内存 + 4–8 GB 显存 + PCIe NVMe SSD**，如 GTX 1650 / RTX 2060 / 3050 / 3060 6G / 4060 8G）的真实需求，这带来一个核心判断：

1. **百 GB BF16 视频模型不适合作为普通用户默认本地入口**：磁盘门槛（~128 GB）与百帧时空注意力流式换页耗时过高；
2. **流式推理 + 量化生图模型 + 零 Python 客户端 = 极具潜力的「游戏电脑本地 AI 模型启动入口」**：
   - 生图只有单帧计算，配合 GGUF 量化，主流模型体积集中在 **2.6–12 GB**，比视频小一个数量级；
   - 游戏电脑普遍具备 **NVMe SSD** 与中端独显算力，缺的是“内存/显存装不下完整模型”；
   - `aigc-studio` 已具备 ~31 MB 随包 Vulkan 引擎（及按需 CUDA 引擎）、自动挑独显、SHA-256 校验下载与同界面云端兜底，**相比 ComfyUI / WebUI 的 Python 依赖墙，天然更适合成为普通玩家打开即用的模型启动器**。

---

## 2. 必须区分的两条模型资产口径与「多档位量化 + 小文本端替代」策略

### 2.1 两条底座路线（避免混淆）

后续调研与文档引用中，严格区分「量化版」与「完整 BF16」：

| 路线 | 精度与体量 | 代表模型 | 适用场景 |
| :--- | :--- | :--- | :--- |
| **`stable-diffusion.cpp` GGUF 路线（主力）** | **多档位量化 + 可选全精度**（`Q4_K`/`Q4_0`/`Q5_K_M`/`Q6_K`/`Q8_0`/FP16；VAE 保持 FP16/原精度），单套约 **2.6–16+ GB** | **已入表**：`realvisxl-lightning`（Q4_K）、`flux2-klein-4b`（Q4_0 / Q8_0 / Base + Qwen3-4B Q4_K_M）、`z-image-turbo`（Q4_K + Qwen3-4B Q4_K_M）<br>**待调研补表**：`sdxl-lightning`、`anima-turbo-v1.1`、`qwen-image-2.1`、`flux2-klein-9b`、`MiniMax-H3-Image`（多档 GGUF + ClipProj） | **面向普通与进阶游戏电脑的日常生图主入口** |
| **`nihui/ncnn-vulkan` 路线（可选扩展）** | **完整 BF16 非量化**（DiT 与文本端保持 BF16，VAE/视觉塔 FP32），整套约 **93.5 GB（图） / 128 GB（音视频）** | `h3image-ncnn-vulkan`、`h3-ncnn-vulkan` | 追求无量化原画质、极低 RAM 不炸且不介意大盘空间的极客 / 专项用途 |

> [!NOTE]
> 仓内 [`shared/gpu-benchmark.js`](../../../shared/gpu-benchmark.js) 中每个模型的 `downloadGb`（原版 FP16/BF16）与 `ggufDownloadGb`（GGUF 量化版）必须分开看：`Z-Image Turbo` 原版 30.64 GB → GGUF 套包约 6.5 GB；`FLUX.2 Klein 9B` 原版 34.7 GB → GGUF 预估 ~12 GB；`Qwen-Image 2.1` 原版 30.26 GB → GGUF 预估 ~11.5 GB。

### 2.2 多档位量化策略：不唯低比特，支持「系统自动择优 + 进阶手动切档」

过激的极低比特量化（如 `Q2_K`、`Q3_K` 或无敏感层保护的 `Q4`）容易在部分模型上出现画面崩坏、伪影或文字排版失效（如 [`MINIMAX_H3_IMAGE_SPEC.md`](MINIMAX_H3_IMAGE_SPEC.md) 已记录的 `Q2_K` 画质明显下降与无敏感层保护引发网格伪影的问题）。结合我们已有流式换页与变体机制（参考 [`models/flux2-klein-4b.json`](../models/flux2-klein-4b.json) 的 `variants` 体系）：

1. **同一模型记录多档量化**：每个本地模型资产不再只录一个最低比特版本，而是按上游成熟度记录 **标准均衡档（`Q4_K_M` / `Q5_K_M`）、高保真档（`Q6_K` / `Q8_0`）乃至原精度/FP8 档**（优先选择保留敏感层为 FP32/BF16 的优质 GGUF）。
2. **默认 `auto` 自动抉择 + 进阶显式可选**：
   - **默认模式（`auto`）**：由系统结合当前探测到的 **可用显存 × 空闲系统内存 × 模型盘余量/介质** 自动挑选“不爆内存且质量损失最小”的最佳量化档位（例如 12–16 GB 显卡或大内存可自动选 `Q8_0`/`Q6_K`，6–8 GB 游戏卡选 `Q4_K_M`/`Q5_K_M`）；
   - **进阶用户覆盖**：在模型卡/变体选择器中允许用户显式锁定更高或更低量化档位，同时给出清晰的体积与耗时预期。

### 2.3 MiniMax H3 文本端降维方案调研：`ClipProj`（Qwen3-VL-4B / 8B 投影替代 32B）

社区及我们前期调研（[`H3_VIDEO_ACCELERATION_RESEARCH.md`](../research/H3_VIDEO_ACCELERATION_RESEARCH.md#L35-L49)）均关注到 **MiniMax H3 原版硬绑 50 层截断版 `Qwen3-VL-32B` 文本编码器** 的瓶颈（哪怕做 NVFP4/Q4 量化，编码阶段显存仍高达 ~12–15.7 GB，是消费卡最大的拦路虎）：

- **社区核心思路（`NicoLab28/ClipProj-MiniMax-H3`）**：由于 `Qwen3-VL-4B`、`Qwen3-VL-8B` 与 `Qwen3-VL-32B` 共享同一套 151,936 词表与分词布局，可用约 240–288 MB 的轻量化投影矩阵，把 `4B`/`8B` 的隐藏层状态直接映射到原版 `32B` 的条件输入空间，将文本端内存/显存门槛压至 **~3–5 GB**。
- **社区衍生变体与工程约束**：
  - **线性投影 vs `-mlp` 残差网络**：早期为岭回归线性矩阵，后续新增 `-mlp` 残差网络版与 `-celeb` 人名增强版；
  - **仓内已知边界**：截至 `2026-11-26` 固定版本，`sd.cpp` 已原生支持 `--llm` + `--embeddings-connectors` + `--llm_vision` 的**线性投影**加载，尚不支持 `-mlp` 残差版；
  - **与流式推理的协同**：在支持磁盘流式与多档选择后，**H3 的文本端同样可以分档**：`4B + ClipProj`（低门槛快速出图） vs `8B + ClipProj`（更高语义遵循） vs `原版 32B 磁盘/CPU 流式`（追求严格提示词/中文还原的保真档）。

### 2.4 已验证结论同步：H3 视频 Base 20 步各量化档资源账本与适用边界

基于 [`tools/probes/h3-sdcpp-assets.json`](../../../tools/probes/h3-sdcpp-assets.json)、[`bench-results/h3-video-20261126/measurements.csv`](../bench-results/h3-video-20261126/measurements.csv)（RTX 3090 24 GB、832×480 / 124 帧 ≈ 5.17s / 24fps + 32kHz 立体声、`--offload-to-cpu` + `te=cpu`）及 [`H3_VIDEO_GPU_LIVE_20261126.md`](../reports/H3_VIDEO_GPU_LIVE_20261126.md) 实测与推算结论：

> 公共底座固定 **8.55 GiB**（视频 VAE 4.85 GiB + 音频 VAE 0.56 GiB + `4B ClipProj` 文本端 3.13 GiB）；若改回原版 `32B Q4_K_M` 文本端（16.97 GiB），整套下载需在此基础上 **再加 +13.84 GiB**。

| 档位（Base 20 步 + 4B ClipProj） | 主干体积 | 整套下载 | 3090 显存峰值 | 进程 RSS 峰值 | 3090 单条耗时 | 结论 |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| **`Q3_K`（已实测）** | 8.16 GiB | 16.70 GiB | **13.84 GiB** | **16.34 GiB** | **5.39 分钟** | 24 GB 卡稳跑 |
| **`Q4_K`（同体积 Turbo 实测推算）** | 10.64 GiB | 19.18 GiB | **~16.29 GiB** | **~18.43 GiB** | **~5.3–5.5 分钟** | **24 GB 单卡甜点**；建议 ≥ 32 GB 内存 |
| **`Q6_K`（推算）** | ~15.44 GiB | ~24.0 GiB | ~20.5–22.0 GiB | ~23–25 GiB | ~6–8 分钟+ | 24 GB 单卡临界，需 `disk` 流式或 32 GB+ 卡 |
| **`Q8_0`（推算）** | ~19.95 GiB | ~28.5 GiB | > 24 GiB | ~28–32 GiB+ | 10 分钟+ | 24 GB 放不下整块，需 `disk` 流式 / 双卡或 32 GB+ 卡 |

- **质量归因结论**：此前实测中 `turbo-q4`（8 步，`Q4_K_M`）在「纸飞机快速运动」上的机翼变形比 `base-q3`（20 步，`Q3_K`）更明显，说明 **8 步蒸馏本身对快速刚体几何有显著影响**。后续若重启 H3 评估，优先花 ~1 分钟用已接通的商业 API（硅基流动原版 `MiniMaxAI/MiniMax-H3`）做同提示词对照，先排除模型先天上限，再决定是否加测 `Base 20 步 Q6_K/Q8_0`。
- **产品定位收敛**：在 **6–12 GB 显存普通游戏电脑** 上，H3 视频即便开 `--params-backend disk` 把显存压到 4–8 GB，20 步 × 10.6–20 GiB 换页读取也将导致单条耗时达数十分钟级，不具备日常本机视频实用价值；**低内存流式主战场坚定聚焦 2.6–12 GB 的生图模型**。

---

## 3. 现行代码缺口诊断

对照当前仓内核心实现，存在四个直接制约低/中显存游戏电脑能力的短板：

1. **硬件探测丢掉了系统内存信息**
   - [`server/hardware-probe.js`](../../../server/hardware-probe.js#L228-L286) 已采集 `systemRamMb`、`systemFreeRamMb` 与 `diskFreeGb`，但调用 `evaluateDeviceCapability(profile, { diskFreeGb })` 时未传入内存指标。
2. **`buildServerArgs` 未按「显存 × 空闲内存 × 模型体积」三维分置**
   - [`server/local-gpu/runtime.js`](../../../server/local-gpu/runtime.js#L145-L203) 构造了 `hardware.systemFreeMb`，但 `buildServerArgs` 仅按 `vramMb` 分三档（`< 8000` / `8000–14000` / `>= 14000`）：
     - 8–14 GB 显存档默认下发 `--params-backend cpu --offload-to-cpu`，未检查空闲内存是否够容纳 DiT + 4B/7B LLM；在 16 GB 内存游戏机跑大模型时存在撑爆系统内存风险；
     - 未根据组件结构（`splitDiffusion`）评估组件级 `--params-backend`、`--clip-on-cpu` 等精细卸载参数。
3. **天梯表与模型卡把 4G/6G/8G 游戏卡一刀切锁死**
   - [`shared/gpu-benchmark.js`](../../../shared/gpu-benchmark.js#L660-L686) 只要 `vramMb < model.ggufVramMb` 即判 `unsupported`；
   - [`web/studio/ModelCardPicker.jsx`](../../../web/studio/ModelCardPicker.jsx#L925-L980) 将 `unsupported` 设成 `aria-disabled="true"` 禁止选中与下载（仅第 921 行对 `flux2-klein-4b` 写了特判）。导致 6 GB 卡无法试跑 `z-image-turbo`、8 GB 卡（如 RTX 4060）无法试跑 `qwen-image-2.1` / `flux2-klein-9b`。
4. **可下载本地资产偏少，缺少外部模型挂载与第二引擎插槽**
   - [`shared/local-gpu-assets.js`](../../../shared/local-gpu-assets.js) 仅覆盖 3 个可运行模型；[`server/providers/local-gpu.js`](../../../server/providers/local-gpu.js) 假设唯一后端为常驻 HTTP `sd-server`。

---

## 4. 后续深度调研任务清单（给后续模型 / 研究专员）

在改动生产代码前，先按以下 4 项完成系统性调研与真机摸底（全部以实测数据和可校验 revision/SHA-256 为准，不凭估算写配置）：

### R1：`sd.cpp` 低内存/低显存流式参数与分段卸载策略矩阵（含 `VideoTurko` / `wan22-pascal-4gb` 对照）
- 核对仓内固定版本 `sd-server`（[`shared/local-gpu-assets.js`](../../../shared/local-gpu-assets.js) `RELEASE_TAG`）及最新上游 `leejet/stable-diffusion.cpp` 对以下参数的真实行为：
  - `--params-backend disk` vs `cpu` vs 组件级语法（如 `diffusion=disk,llm=cpu` / `llm=disk`）
  - `--offload-to-cpu`、`--clip-on-cpu`、`--vae-on-cpu`、`--vae-tiling`、`--diffusion-fa`
  - `--weight-staging-ttl` / `--weight-residency-ttl` 在低空闲内存下的回收表现
- **吸收 `alexturkey/VideoTurko` 与 `alexturkey/wan22-pascal-4gb` 分段调度思路**：
  - 调研上述 4 GB Pascal 极限方案将 **Text Encoder → DiT 主干 → VAE** 严格分段互斥驻留、严格限制缓冲区并强制 VAE CPU/分块解码的做法（`VideoTurko` 在 4 GB GTX 1050 Ti 上把峰值压至 3,777 MiB，但单条 8.7s 视频耗时约 57 分钟）；
  - 原则：**不自研维护定制 C++ fork**（避免跟进新模型反复解冲突重编），只评估上游 `sd.cpp` 原生参数组合能否复现同等“Encode 后即卸 → Sample → `--vae-on-cpu` / `--vae-tiling`”低峰值效果，并将该思路**迁移至 4–8 步生图场景**（耗时可控在几十秒～两分钟）。
- 在真实低/中配硬件（如核显 880M、4–6 GB 独显、8 GB 独显 + 16 GB 内存模拟或实机）记录：
  - `RealVisXL` / `FLUX.2 Klein 4B` / `Z-Image Turbo` 的**进程 RSS 峰值、VRAM 峰值、磁盘读取量、冷/热生成耗时**；
  - 确定 `768×768` / `1024×1024` 在 4 GB / 6 GB 显存下**不触发 OOM 的安全分辨率与 VAE 分块边界**。

### R2：待补模型多档位量化资产与 H3 小文本端调研（与 `models/*.json` 对齐）
- 按「固定 HF commit revision + 文件字节数 + 逐文件 SHA-256」纪律，对每个模型**调研多档量化规格**（避免只收录低比特导致不可用或画质崩坏，记录 `Q4_K_M` / `Q5_K_M` / `Q6_K` / `Q8_0` 等可用变体及敏感层保留情况）：
  1. `sdxl-lightning`
  2. `anima-turbo-v1.1`
  3. `qwen-image-2.1`
  4. `flux2-klein-9b`
  5. `MiniMax-H3-Image` / `MiniMax-H3`（对照 [`MINIMAX_H3_IMAGE_SPEC.md`](MINIMAX_H3_IMAGE_SPEC.md) 的 `Abiray/MiniMax-H3-Image-GGUF` `Q3_K_M/Q4_K_M/Q5_K_M`、主干敏感层保护补丁与有效分辨率 `4–20 MP` 下限，以及 `NicoLab28/ClipProj-MiniMax-H3` 的 `Qwen3-VL-4B / 8B` 线性 vs `-mlp` 投影方案）
- 重点核实：
  - `sd.cpp` 当前主线是否已支持对应架构、以及是否跟进支持 `ClipProj -mlp` 残差投影；
  - `4B ClipProj` vs `8B ClipProj` vs `原版 32B` 在复杂英文提示词、中文字符渲染与人名/实体一致性上的画质差异；
  - 各量化档位的最低可用底线（标记哪些极端量化档位存在崩图风险、不应作为默认推荐）与商业/非商用协议标识（`licenseKind`）。

### R3：`ncnn-vulkan` 引擎路线与极低显存分段调度对照评估
- 同硬件对比 **`h3image-ncnn-vulkan`（`ncnn` 逐层 Weight Streaming + Rough-mode）**、**上游 `sd.cpp`（Vulkan / CUDA + `--params-backend disk`）** 与 **`VideoTurko` / `wan22-pascal-4gb` 分段卸载方案** 的四项指标：**单步耗时、VRAM/RAM 分配曲线、SSD I/O 吞吐要求、架构通用性**；
- 核实 `ncnn-vulkan` 系列 CLI 参数、进度输出格式、可取消性（进程树终止）、Windows/Linux/macOS 预编译发行包稳定性及许可约束；
- 明确边界：若接入 `ncnn-vulkan`，仅作为**可选第二本机引擎（优先支持用户绑定本地已有模型目录，不在默认新手流程强推 ~94–128 GB 下载）**。

### R4：启动入口体验与竞品对比调研
- 调研普通游戏玩家在 Windows 上使用本地生图工具的障碍（驱动探测、CUDA 下载体积 vs Vulkan 开箱即用、已有 `.gguf` / `.safetensors` 文件复用、NVMe vs 机械硬盘识别）；
- 评估是否需要在 [`server/hardware-probe.js`](../../../server/hardware-probe.js) 增加模型盘介质类型探测（SSD vs HDD，用于对磁盘流式档位给出准确风险提示）。

### R5：ModelScope（魔搭社区）国内模型源 / 镜像与校验规范调研
- **工程接口核验**：[`server/session/provisioner.js`](../../../server/session/provisioner.js#L33) 与 [`server/local-cuda-runner.js`](../../../server/local-cuda-runner.js#L306) 已预留 `modelSource`（`huggingface` / `hf-mirror` / `modelscope`），需补齐调研如何打通至 [`server/local-gpu/assets.js`](../../../server/local-gpu/assets.js) 无头 Node 下载器：
  - 验证 ModelScope Git LFS（单文件上限 50 GB）的 `/resolve/<revision>/<file>` HTTP 直链在无浏览器 Cookie / 免登录条件下对 Node `fetch`、`Range` 断点续传与重定向的稳定性；
  - 验证多源冗余策略（`modelscope` / `hf-mirror` / `huggingface` 同文件 SHA-256 一致性校验，支持按网络连通性自动/手动切源）。
- **合规与维护边界（硬约束）**：
  - **严格按许可证分类托管**：仅将 **Apache-2.0 / MIT / OpenRAIL++ 等允许再分发** 的开源权重或自研兼容配置/补丁托管至自维护 ModelScope 镜像仓，并锁定 `commit revision` + 逐文件 SHA-256 防止上游漂移；
  - 对 **MiniMax H3 Community License、FLUX Non-Commercial、Qwen Research** 等带商用或再分发限制的模型，**禁止私自搬运转存用于产品分发**，优先直连原发布方或 ModelScope 上官方已有的认证仓库 URL。
- **成本边界重申**：ModelScope 只解决**国内用户本地电脑一次性下载的连通性与速度**；对于按 GB 收取入站流量费的云按量实例（如 Vast.ai），不能消除冷启下载费用。

---

## 5. 分阶段工程适配蓝图（待调研结论收口后实施）

### Phase 1：释放 `sd.cpp` 磁盘流式能力 + 四态天梯解锁
1. **三维自适应启动参数**（`server/hardware-probe.js` → `server/local-gpu/runtime.js`）：
   - `evaluateDeviceCapability` 与 `buildServerArgs` 同时接收 `vramMb`、`systemRamMb`、`systemFreeRamMb` 与当前预设权重体量；
   - 空闲内存不足以承载 `--params-backend cpu` 时，自动降级为 `disk`（或组件级部分放 `disk`），防止 8 GB 显卡 + 16 GB 内存设备在重模型上触发系统 OOM。
2. **四态适配分级替换一刀切封锁**（`shared/gpu-benchmark.js`、`web/studio/ModelCardPicker.jsx`）：
   - 将本地适配细分出 **「流畅（ready） / 偏紧（tight） / 磁盘流式可跑（streamable，UI 温和归入警告态并提示需 SSD 且耗时较长） / 确实不可用（unsupported）」**；
   - 取消 `flux2-klein-4b` 单点硬编码特判，让 6 GB / 8 GB 游戏卡按统一规则解锁 `Z-Image Turbo`、`Klein 9B`、`Qwen-Image` 试跑，并保留清晰的一键切云端入口。
3. **低显存流式护栏**：
   - 在前端/队列对处于流式档位的组合给出默认安全画幅建议（如优先 768²/1024²），避免高分辨率激活峰值直接打满 4–6 GB 显存。

### Phase 2：多档位资产扩展 + 自动择优 + 本地文件挂载 + 多引擎插槽
1. **扩充 [`shared/local-gpu-assets.js`](../../../shared/local-gpu-assets.js) 与多量化档位体系**：
   - 接入 R2 验证通过的多量化档位（如 `Q4_K_M` / `Q5_K_M` / `Q6_K` / `Q8_0`）及 MiniMax-H3 `ClipProj` 小文本端组合；
   - 实现 `auto` 硬件自动择优逻辑（按真实显存、空闲系统内存、磁盘余量挑最佳可用档位），同时开放进阶用户手动切档。
2. **支持挂载本机已有权重目录**：允许熟悉模型的用户直接关联已下载的 GGUF / `ncnn` 权重文件夹，免重复下载，复用既有的模型目录和 `local-gpu.json` 映射。
3. **打通本机下载多源切换**（`server/local-gpu/assets.js`）：结合 R5 结论为本机 `local-gpu` 下载器接入 `modelSource`（`modelscope` / `hf-mirror` / `huggingface`），所有镜像源共享同一份 SHA-256 校验表。
4. **本机多引擎适配层**（`server/providers/local-gpu.js`）：
   - 将运行器从单一 `sd-server` 抽象为按模型资产 `engine` 字段分派（如 `'sdcpp'` 常驻服务 vs `'ncnn-cli'` 单次进程 Runner）；
   - 如 R3 论证成立，按需挂载 `h3image-ncnn-vulkan` / `h3-ncnn-vulkan`（输出 `.webm` 对接既有产物管线与 [M4.3 规划](../../ROADMAP.md#L400-L419)）。
5. **补齐 Linux / macOS Vulkan 引擎包**：打通跨平台预编译引擎校验，覆盖 SteamOS / Linux 桌面与 Apple Silicon。

---

## 6. 验收标准（实施阶段沿用）

1. **契约与离线测试**：修改 `shared/gpu-benchmark.js`、`shared/local-gpu-assets.js`、`server/local-gpu/runtime.js` 后，`node test/check-contract.mjs`、`node test/local-gpu-runtime.mjs`、`node test/check-client-local-gpu.mjs` 与全量 `npm test` 全部通过；新增覆盖「4 GB/6 GB 显存」「8 GB 显存 + 低空闲内存」「流式分级 verdict」单元测试。
2. **真机对照回归**：在真实设备对比优化前后的冷/热耗时、峰值显存、进程 RSS 与连续出图稳定性，确保无进程残留与系统卡死。

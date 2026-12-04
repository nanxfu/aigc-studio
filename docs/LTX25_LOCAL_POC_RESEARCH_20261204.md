# LTX-2.5 本机 PoC 调研记录

调研日期：2026-12-04（Asia/Shanghai）
工作目录：`D:\aigc-local`（独立于 AIGC Studio 仓库）

## 本机环境

| 项目 | 实测 / 结果 |
|---|---|
| 电脑 | MECHREVO XINGYAO，AMD Ryzen AI 9 H 365（10 核 / 20 线程） |
| GPU | Radeon 880M 核显；Windows 报告 4 GiB Dedicated AdapterRAM。ROCm/PyTorch 报告约 14.42 GiB GPU 可寻址内存（APU 与系统共用内存，不是 14 GiB 独立显存） |
| GPU 栈 | Windows 11 build 26200；AMD 显示驱动 32.0.31019.2002；官方 ROCm 7.2.1 PyTorch `2.9.1+rocm7.2.1` |
| 系统内存 | 27.8 GiB；空闲量随 ComfyUI / 桌面程序变化，本轮服务启动后约 8.9–9.8 GiB |
| D 盘 | 初始可用 156.3 GiB；安装/准备后约 144 GiB |
| ComfyUI | `0.47.0`，独立安装于 `D:\aigc-local\ComfyUI`；Python 3.12 venv 在 `D:\aigc-local\comfy-env` |
| 扩展 | `ComfyUI-LTXVideo` HEAD `ced6bad`；`ComfyUI-GGUF` HEAD `6ea2651` |
| 凭据 | Hugging Face 当前未登录；ComfyUI 本地没有 LTX API Key |

### 已验证

- AMD ROCm 7.2.1 在本机成功识别 `AMD Radeon(TM) 880M Graphics`，PyTorch CUDA/HIP 兼容设备接口返回 `True`，并实际完成 FP16 GPU 矩阵运算。
- ComfyUI 在本机 GPU 上启动成功，`http://127.0.0.1:8188/system_stats` 返回正常。它只监听回环地址。
- ComfyUI core、LTXVideo 与 GGUF 扩展均可导入；`/object_info` 已注册 `GemmaAPITextEncode`、`UnetLoaderGGUF`、`CLIPLoaderGGUF`、LTXV 节点。Windows 扩展导入退出时有原生库清理等待；它没有阻止服务器启动与响应。
- 已获取官方 LTX-2.5 两阶段 T2V/I2V 工作流模板，并为核显另存低显存草稿：Q2 蒸馏 GGUF 主干、视频 Conv VAE、API 文本编码器、8 步主采样 + 3 步 refine。该工作流通过 JSON 解析及编码器 metadata selector 检查；还未执行真实推理。
- `D:\aigc-local\ComfyUI\models\diffusion_models\ltx-2.5-api-selector-only.safetensors` 为 240 字节的 metadata-only 文件，供 LTX API 编码节点读取 `gemma_source_checkpoint`。它不是模型权重，也不包含 embedding / tensor 权重。
- `D:\aigc-local\ComfyUI\run-local.ps1` 是启动脚本，`D:\aigc-local\ComfyUI\user\default\workflows\` 下已有官方模板和本机低显存草稿。

## 对原方案的核实与修正

- **硬件目标不匹配。** LTX 官方开源模型要求写明为至少 NVIDIA 32 GiB VRAM、32 GiB 系统 RAM、100 GiB 空闲磁盘、CUDA 12.7+、Python 3.12+。本机虽然 ROCm GPU 运算可用，RAM 比建议值少约 4.2 GiB，且是 Radeon 核显共享内存；14.42 GiB GPU-addressable memory 不能当成 14.42 GiB 可独占 VRAM。
- **Q4 不应作为本机起点。** Unsloth 报告蒸馏 Q4 UD 权重约 14.00 GB；当前 ComfyUI / 显示桌面已经占用一部分共享 GPU 内存。建议先试 9.50 GB 的 Q2 UD 蒸馏权重，但它只是风险较低的候选，并不保证本机完整 5 秒工作流能跑完。Q2 蒸馏对 BF16 的官方均值为 LPIPS 0.416 / PSNR 17.1 dB；Q4 为 0.320 / 19.4 dB，Q2 画质明显降低。Q4 与 Q5 的部分指标接近，但不能概括为动态 Q4 在所有版本和场景都“画质持平 Q5”。
- **尽量不在本机加载 Gemma 4 12B。** LTX 官方 ComfyUI 节点文档确认提示词编码 API 免费、亚秒级、不消耗视频生成 credits；但 prompt 会发给 Lightricks API。当前官方节点的 LTX-2.5 选择器读取 `gemma_source_checkpoint` 中的 `ltx_version` / `gemma_version`，不能照抄 LTX-2.3 的旧 `model_id` 配置。已准备对应 2.5 metadata selector；但尚未用真实 API Key 发请求验证。
- **本地 Gemma GGUF 路径需补丁。** 当前主线 ComfyUI-GGUF 的 `TXT_ARCH_LIST` 不包含 `gemma4`，加载公开的 LTX-2.5 Gemma4 GGUF 会报 “Unexpected text model architecture type in GGUF file”。上游 elix3r 发布了 compatibility patch，但 HF 仓库同样需要授权且本机没有 HF 凭据。因此此次草稿绕开本地 Gemma，优先使用 LTX API 文本编码。
- **Conv VAE 是官方支持的低内存选项。** 官方文件大小约 1.45 GB；音频 VAE 约 0.36 GB。视频 Conv VAE 比官方 DiffVAE 更适合低显存测试。两阶段 x2 latent upscaler 约 1.00 GB；首次单阶段或短片诊断时可省略两阶段上采样器。
- **帧与尺寸约束。** 官方工作流要求帧数为 `1 + 8n`。24 fps 下 5 秒对应 121 帧；10 秒对应 241 帧。宽高应取 32 的倍数；1280×704 可用作 ComfyUI 本地基准尺寸，1280×720 不满足此本地约束。Distilled 主模型用固定 8 步，two-stage refine 另 3 步；CFG 保持 1。
- **缓存节点名称有变化。** 当前 LTXVideo 提供 `LTXVLoadConditioning`；保存节点在 ComfyUI core 中叫 `Save Conditioning`，输出到 output，再移入 `models/embeddings` 使用。原文 `LTXVSaveConditioning` 名称在当前注册表未找到。
- **商业授权描述须按最新协议细读。** LTX-2.5 的权重与量化衍生物采用 LTX-2.x Community License，不是纯 Apache。年营收至少 1000 万美元的 Commercial Entity 原则上需要付费授权；协议 §2.2 允许 Commercial Entity 在无直接/间接付款的前提下，于非生产/开发环境进行测试、评估或非商业 R&D。上线、与终端用户交互、产生收入或商业化微调须重新审查协议及授权。

## 建议的本机实验顺序

1. 先关闭占用大量内存的应用，只保留本机 ComfyUI 服务；不改 AIGC Studio 仓库环境。
2. 在 Hugging Face 登录并接受 Lightricks/LTX-2.5 仓库协议；提供官方 Conv video VAE、audio VAE 到本机 `models/vae/`。若继续两阶段，再加 1.00 GB latent upscaler。
3. 先下载/加载 Q2 distilled UD 主干。在服务的 `/object_info` 确认 GGUF 被枚举，并以短 prompt / 短视频长度试运行。
4. API Key 只由用户粘贴到 ComfyUI 的 API key 输入框；先做正向与负向提示词编码检查。每次生成仍在本机执行，但 prompt encoding 走云端。
5. 先用 17 或 25 帧、384×256 左右的短诊断片，采样器保持模型要求的 8 步；成功后再测 49 帧、768×512，最后才测 121 帧与 1280×704。两阶段工作流按 8+3 步跑；每次记录显存、RAM、采样/解码时间与 OOM 情况。
6. 仅当上述管线成功且有足够可用内存，再测两阶段 x2 输出、I2V 首帧条件。不要在这台核显上先做 Dev 30 步或 LoRA 对照。

## API 费用对照（官方 1280×720 价目）

LTX-2.5 Fast 为 `$0.09/生成秒`，Pro 为 `$0.12/生成秒`。不含重试及税费时：

| 输出时长 | Fast | Pro |
|---:|---:|---:|
| 5 秒 | $0.45 | $0.60 |
| 10 秒 | $0.90 | $1.20 |

API 文本编码本身免费，视频生成 API 按秒计费。本机试跑尚未完成，不能给出真实速度、峰值显存、峰值 RAM、画质评分或本地 ROI。

## 当前尚缺的输入

- Lightricks 官方仓库是 gated：本机没有 HF 登录态，尚未下载 Conv video VAE / audio VAE / upscaler。
- 本机没有 LTX API Key；提示词编码未做实际 API 网络验证。
- Q2 GGUF 主干完整下载尚未完成；当前只见 HF Hub 临时下载缓存，无法加载或运行生成。
- 下载授权拦截：自动审批复核阻止了重试下载 9.50 GB 的 `unsloth/LTX-2.5-GGUF` Q2 蒸馏主干，并要求先取得用户对这份具体文件下载的明确授权。此前已经存在的传输状态未清理。

相关一手资料：

- [LTX-2.5 官方模型与授权仓库](https://huggingface.co/Lightricks/LTX-2.5)
- [LTX 开源模型硬件要求](https://docs.ltx.io/open-source-model/getting-started/system-requirements/)
- [LTX ComfyUI 模板的本地权重配置](https://docs.ltx.io/open-source-model/integration-tools/comfy-ui/)
- [LTX ComfyUI 节点（免费 API 编码、条件缓存）](https://docs.ltx.io/open-source-model/integration-tools/ltx-comfy-ui-nodes/)
- [Unsloth LTX-2.5 GGUF 模型卡和量化指标](https://huggingface.co/unsloth/LTX-2.5-GGUF)
- [ComfyUI-GGUF 插件](https://github.com/city96/ComfyUI-GGUF)
- [LTX 官方 API 价格](https://docs.ltx.io/pricing/)
- [LTX-2.x Community License](https://github.com/Lightricks/LTX-2/blob/main/LICENSE-2_x)

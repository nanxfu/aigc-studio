<div align="right"><a href="README.en.md">English</a> · 中文</div>

<div align="center">

# AIGC Studio

<img src="docs/assets/banner.png" alt="AIGC Studio Banner" width="100%">

**本机部署的个人 AIGC 工作台，数据留在本地，算力按需切换。**<br/>
一个基于 Electron + React + Node.js 的开源桌面端创作工作台。<br/>
免 Python、免 PyTorch、免折腾 ComfyUI，安装包打开即用。支持本机核显 / 独显离线推理（Vulkan / CUDA），也可按需挂载私有 GPU、按秒云卡（Vast.ai / SaladCloud）、商业 API 或 Kaggle / Colab 免费云端额度。<br/>
生图、原生视频、图生 3D、局部重绘、高清放大与 8 项离线资产工坊（像素对齐、背景抠图、SVG 矢量化、PBR 贴图拆解等）全部收在一处，所有原图与参数完全保存在本地硬盘。

[![Version](https://img.shields.io/badge/Version-0.23.0-blue?style=flat-square)](https://github.com/nanxfu/aigc-studio/releases)
[![Website](https://img.shields.io/badge/Website-aigc--studio--8rj.pages.dev-e6613e?style=flat-square)](https://aigc-studio-8rj.pages.dev)
[![Electron](https://img.shields.io/badge/Electron-Desktop-47848F?style=flat-square)](https://www.electronjs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-black?style=flat-square)](package.json)
[![GitHub Stars](https://img.shields.io/github/stars/nanxfu/aigc-studio?style=flat-square)](https://github.com/nanxfu/aigc-studio)

[实测样张](#实测样张) · [项目介绍](#项目介绍) · [算力支持](#算力支持) · [内置模型](#内置模型) · [安装与运行](#安装与运行) · [帮助文档](https://aigc-studio-8rj.pages.dev/docs) · [常见问答](#常见问答)

</div>

---
> 本项目仍处于测试阶段，更稳定的交互方式和功能正在持续打磨中...

## 项目介绍

做这个项目，最初是为了让普通电脑也能免折腾跑开源生图模型；随着功能逐步完善，它现在已经演进为一个**本机部署、算力可插拔的个人 AIGC 桌面工作台**。

界面、作品库、版本树、提示词词库、资产工坊与 MCP 服务 100% 运行并留存在本机，推理算力则按当前任务自由切换：

- **本机 GPU（Vulkan / CUDA）**：AMD、Intel、Nvidia 显卡与核显直接离线运行 GGUF 量化模型与本地工坊工具，零额外算力费、数据不出本机。
- **私有 Worker**：接入自有 Linux / RunPod / Vast.ai 长驻 GPU 主机，支持协议 v2 二进制直传与端到端加密（E2EE）。
- **Vast.ai / SaladCloud**：跑自定义 LoRA、Wan 2.2 / LTX-2.5 原生视频或 3D PBR 等重显存任务时按秒租卡（Vast.ai 内置四维防流量费膨胀选机），用完即毁。
- **商业 API**：接入硅基流动、魔搭 ModelScope、fal.ai、OpenAI 等在线服务，零冷启动即点即出。
- **Kaggle / Colab**：作为零成本云端体验通道，利用免费 GPU 额度快速试玩开源模型与轻量抽卡。

另一件让我觉得值得做的事，是生成图片之后的处理。

尤其是做游戏素材时，AI 生成一张像素画只是开始。网格可能歪，颜色可能乱，角色动作还得切帧。原本需要打开好几个软件才能完成的工作，现在可以直接在工坊里处理。

所以这个项目不只是一个生图界面，也把一些生成之后经常要做的小工具放了进来。

工作台里还内置了一个对话助手（支持整理中英文提示词、匹配模型和多轮自动测试），所有生成的原图、视频和 `meta.json` 参数都会保存在本地 `outputs/` 目录，断网也能随时回看。

<div align="center">
  <img src="docs/assets/workbench.png" alt="AIGC Studio 桌面工作台" width="92%" />
  <p><sub>主工作台：参数设置、图片预览、局部重绘和历史版本管理</sub></p>
</div>

---

## 实测样张

以下图片均由内置开源模型生成。

测试使用统一的提示词，方便对比不同模型在画面风格、细节和文字生成方面的表现。

[九维统一测试提示词](docs/plans/MODEL_BENCHMARK_PROMPTS.md) · [在线同题 A/B 对比](https://aigc-studio-8rj.pages.dev/models) · [MOSS / Krea 九维实测与海报](docs/archive/reports/KREA2_AND_MOSS_IMAGE_9DIM_20261203.md)

2026-12-03 追加 MOSS-Image / Krea 2 Turbo 各 9 张固定提示词与种子样本，模型卡海报、工作台预览和网站展示均已补齐。两款使用 RTX A6000 和各自默认采样参数，与早期 T4 / L4 数据分开记录；每维一张样本，不构成统计盲评或性能排名。

<table>
<tr>
<td width="50%">
<div align="center">
  <img src="docs/assets/showcase/sdxl-lightning-cyberpunk-street.webp" alt="SDXL Lightning 生成的雨夜霓虹街道" width="100%" />
  <p><sub>SDXL Lightning · 雨夜霓虹街道 · Kaggle 2×T4 · 约 9.8 秒</sub></p>
</div>
</td>
<td width="50%">
<div align="center">
  <img src="docs/assets/showcase/flux2-klein-4b-kyoto-poster.webp" alt="FLUX.2 Klein 4B 生成的极简京都旅行海报" width="100%" />
  <p><sub>FLUX.2 Klein 4B · 极简京都旅行海报 · Kaggle 2×T4 · 约 6.8 秒</sub></p>
</div>
</td>
</tr>
<tr>
<td width="50%">
<div align="center">
  <img src="docs/assets/showcase/flux2-klein-9b-clockmaker-bench.webp" alt="FLUX.2 Klein 9B 生成的黄金时刻钟表匠工作台" width="100%" />
  <p><sub>FLUX.2 Klein 9B · 黄金时刻钟表匠工作台 · Colab L4 · 113.1 秒</sub></p>
</div>
</td>
<td width="50%">
<div align="center">
  <img src="docs/assets/showcase/sana-sprint-1.6b-crane-pond.webp" alt="SANA-Sprint 1.6B 生成的红冠鹤与晨间荷塘" width="100%" />
  <p><sub>SANA-Sprint 1.6B · 红冠鹤与晨间荷塘 · Colab L4 · 4.07 秒</sub></p>
</div>
</td>
</tr>
</table>

<table>
<tr>
<td width="33.3%">
<div align="center">
  <img src="docs/assets/showcase/z-image-turbo-alley-bookstore.webp" alt="Z-Image Turbo 生成的雨巷旧书店" width="100%" />
  <p><sub>Z-Image Turbo · 雨巷旧书店 · Colab L4 · 29.19 秒</sub></p>
</div>
</td>
<td width="33.3%">
<div align="center">
  <img src="docs/assets/showcase/qwen-image-2.1-botanica-poster.webp" alt="Qwen-Image 2.1 生成的温室植物志海报" width="100%" />
  <p><sub>Qwen-Image 2.1 · 温室植物志海报 · Colab L4 · 39.25 秒</sub></p>
</div>
</td>
<td width="33.3%">
<div align="center">
  <img src="docs/assets/showcase/anima-turbo-v1.1-seaside-station.webp" alt="Anima Turbo v1.1 生成的黄昏海边站台少女" width="100%" />
  <p><sub>Anima Turbo v1.1 · 黄昏海边站台少女 · Colab L4 · 9.81 秒</sub></p>
</div>
</td>
</tr>
</table>

### 多题材创作实测

<table>
<tr>
<td width="33.3%">
<div align="center">
  <img src="site/public/assets/domains/photo-portrait.webp" alt="写实人像摄影" width="100%" />
  <p><sub>写实人像 · 光影与皮肤质感</sub></p>
</div>
</td>
<td width="33.3%">
<div align="center">
  <img src="site/public/assets/domains/graphic-poster.webp" alt="平面海报与文字排版" width="100%" />
  <p><sub>平面海报 · 中英文字排版</sub></p>
</div>
</td>
<td width="33.3%">
<div align="center">
  <img src="site/public/assets/domains/game-anime.webp" alt="二次元游戏原画" width="100%" />
  <p><sub>游戏原画 · 二次元角色立绘</sub></p>
</div>
</td>
</tr>
<tr>
<td width="33.3%">
<div align="center">
  <img src="site/public/assets/domains/game-scifi.webp" alt="科幻场景概念图" width="100%" />
  <p><sub>概念设计 · 大尺度科幻场景</sub></p>
</div>
</td>
<td width="33.3%">
<div align="center">
  <img src="site/public/assets/domains/3d-diorama.webp" alt="等距微缩景观" width="100%" />
  <p><sub>3D 微缩 · 等距视角箱庭景观</sub></p>
</div>
</td>
<td width="33.3%">
<div align="center">
  <img src="site/public/assets/domains/3d-crystal.webp" alt="透明材质与折射" width="100%" />
  <p><sub>材质渲染 · 玻璃与晶体折射</sub></p>
</div>
</td>
</tr>
</table>

### 同题盲测横评（中式美学同一提示词）

<table>
<tr>
<td width="25%">
<div align="center">
  <img src="site/public/assets/bench/qwen-image-2.1/06-chinese-aesthetics.webp" alt="Qwen-Image 2.1 中式美学" width="100%" />
  <p><sub>Qwen-Image 2.1</sub></p>
</div>
</td>
<td width="25%">
<div align="center">
  <img src="site/public/assets/bench/z-image-turbo/06-chinese-aesthetics.webp" alt="Z-Image Turbo 中式美学" width="100%" />
  <p><sub>Z-Image Turbo</sub></p>
</div>
</td>
<td width="25%">
<div align="center">
  <img src="site/public/assets/bench/flux2-klein-4b/06-chinese-aesthetics.webp" alt="FLUX.2 Klein 4B 中式美学" width="100%" />
  <p><sub>FLUX.2 Klein 4B</sub></p>
</div>
</td>
<td width="25%">
<div align="center">
  <img src="site/public/assets/bench/sdxl-lightning/06-chinese-aesthetics.webp" alt="SDXL Lightning 中式美学" width="100%" />
  <p><sub>SDXL Lightning</sub></p>
</div>
</td>
</tr>
</table>

### 编辑工作流实测（局部重绘 / 扩图 / 多图参考 / 高清放大）

<table>
<tr>
<td width="25%">
<div align="center">
  <img src="docs/assets/live-acceptance/inpaint-lantern-2026-11-21.webp" alt="局部涂抹重绘" width="100%" />
  <p><sub>局部重绘（Inpaint）</sub></p>
</div>
</td>
<td width="25%">
<div align="center">
  <img src="docs/assets/live-acceptance/outpaint-lora-2026-11-21.webp" alt="扩图 Outpaint LoRA" width="100%" />
  <p><sub>扩图（Outpaint LoRA）</sub></p>
</div>
</td>
<td width="25%">
<div align="center">
  <img src="docs/assets/live-acceptance/reference-2refs-2026-11-21.webp" alt="多图参考生成" width="100%" />
  <p><sub>多图参考（2 Refs）</sub></p>
</div>
</td>
<td width="25%">
<div align="center">
  <img src="docs/assets/live-acceptance/upscale-2x-2026-11-21.webp" alt="2 倍高清放大" width="100%" />
  <p><sub>2× 高清放大（Upscale）</sub></p>
</div>
</td>
</tr>
</table>

---

## 算力支持

工作台本身部署在本机，日常出图与资产后处理可直接离线完成；遇到大显存模型、视频或 3D 任务时，按需挂载云端算力即可。

切换只改变当前查看和后续提交的来源，已有任务继续使用入队时选定的算力。新来源的任务按队列顺序执行；主动连接其他来源前，请等待当前任务结束并关闭旧会话。切到本机 GPU 会保留模型与参数，未下载的模型或精度档在面板内提供「下载模型」入口，切换本身不启动引擎或下载。

| 算力来源 | 配置 | 费用 | 用途 |
| :--- | :--- | :--- | :--- |
| **本机 GPU** | Vulkan / CUDA（AMD / Intel / Nvidia） | 无额外算力费用 | 离线运行 GGUF 模型与本地工坊工具，隐私不出本机 |
| **私有 Worker** | 自有 Linux / RunPod / 持久盘主机 | 自定 | 已有服务器或独显主机，常驻免冷启 |
| **Vast.ai** | RTX 4090 / 3090 / 48GB 卡 | 按秒计费 | 挂自定义 LoRA、原生视频（Wan 2.2 / LTX-2.5）、3D 与批量出图（内置流量费防膨胀选机） |
| **SaladCloud** | RTX 3060–A6000 | 按秒计费 | 临时按需租卡，不用长期养着一张 GPU |
| **商业 API** | 硅基流动 / 魔搭 ModelScope / fal.ai / OpenAI | 按量计费 | 零冷启动即点即出 |
| **Kaggle** | 2× Tesla T4 | 免费额度 | 零成本云端体验，适合无独显用户轻量抽卡 |
| **Google Colab** | T4 / L4 / A100 | 免费 / Pro | 补充云端免费或订阅显存额度 |

> 完整功能说明（Vast.ai 选机、LoRA 卡片库与配方、姿势库、Shot Studio 视频与 3D、排障手册）与分步实例见 [在线帮助文档](https://aigc-studio-8rj.pages.dev/docs)（源码位于 `site/src/content/docs/`）。

所有云端 GPU 会话都内置空闲自动关机与退出清理护栏：窗口关闭时若仍有任务在跑会缩到系统托盘，选择「彻底退出」后会主动回收对应的云端实例和容器，避免忘记关机导致额度或余额流失。

<table>
<tr>
<td width="50%">
<div align="center">
  <img src="docs/assets/compute-popover.png" alt="算力来源切换弹层" width="100%" />
  <p><sub>顶栏算力来源直切：一键切换免费/按秒/商业/本机算力</sub></p>
</div>
</td>
<td width="50%">
<div align="center">
  <img src="docs/assets/model-picker-dark.png" alt="跨算力统一模型选择器" width="100%" />
  <p><sub>深色主题模型选择器：按算力分组并显示实测参考</sub></p>
</div>
</td>
</tr>
</table>

---

## 功能细节

### 1. 图片与视频生成

- **图片编辑与控图**：左栏「参考图 / 底图」槽按模型能力承接 FLUX.2 / Qwen 的 1~2 张原生参考，或 SDXL 单图整图重绘（带重绘强度，并与提示词、姿势、LoRA 和生成参数共用同一流程）；舞台保留局部重绘（Inpaint）、扩图（Outpaint）与 2 倍高清放大。另含内置姿势库深度控图（ControlNet）与风格 LoRA 卡片库。高清放大优先在本机用 Real-ESRGAN ONNX 分块执行；原生参考模型保留带透明通道的多图参考支持。
- **提示词智能**：内置 30,199 条中英双语标签词库、语义联想、模型词表亲和度雷达与 SDXL CLIP 75-token 预算检查，不配外部 LLM 也能快速组词与质检。
- **视频与 3D 创作**：Shot Studio 支持商业 API（硅基流动 MiniMax H3）与 Vast.ai 原生视频（Wan 2.2 I2V A14B，支持双专家 LoRA 槽位、首尾帧控图与 FFmpeg 无损分镜接力拼接）；顶部主创作流内置图生 3D（自动去背 + Hunyuan3D / TRELLIS.2）。
- **批量任务与离线看门狗**：支持一次提交多个任务，队列显示实时推理步数，可插队或取消；队列清空空闲 4 分钟自动触发云卡停机防空转。
- **版本管理**：同一张图片经过多次重绘、扩图或放大后，会按修改关系组织成版本树（底层基于 `node:sqlite` WAL 索引），方便查看和复用。

<table>
<tr>
<td width="50%">
<div align="center">
  <img src="docs/assets/studio-light.png" alt="浅色工作台界面" width="100%" />
  <p><sub>浅色主题工作台：参数面板 + 实时画布 + 版本胶卷</sub></p>
</div>
</td>
<td width="50%">
<div align="center">
  <img src="docs/assets/studio-inpaint.png" alt="局部涂抹重绘" width="100%" />
  <p><sub>局部涂抹重绘（Inpaint）：画笔遮罩与局部重绘工作流</sub></p>
</div>
</td>
</tr>
</table>

<div align="center">
  <img src="docs/assets/studio-queue.png" alt="批量队列与实时步数回传" width="92%" />
  <p><sub>批量任务队列与实时推理步数回传</sub></p>
</div>

### 2. 创作助手

创作助手可以根据自然语言描述整理提示词、选择模型，并生成出图方案。

- **生成方案**：将中文需求整理为英文提示词，并根据需求推荐模型。正式生成前会展示可编辑的提案卡，需要用户确认后才会提交任务。
- **点选决策**：AI 可以将创作方向或下一步建议整理成 2～4 个带说明的选项，并标记推荐方案；点选后直接继续对话，保留选择记录，也可以输入自己的想法。
- **图片分析**：可以读取已生成的图片，根据画面问题调整下一轮提示词。
- **多轮测试**：设置生成张数和预算后，可以自动运行多轮对比，选出合适的结果继续调整。
- **模型服务**：支持 12 家模型服务商，包括 DeepSeek、Kimi、通义千问、硅基流动、魔搭（ModelScope）、OpenRouter、Gemini、OpenAI、Anthropic 和本地 Ollama 等。配置 API Key 后可以获取对应模型列表。

没有配置大模型 API Key 时，也可以使用内置规则进行提示词整理和补全。

<div align="center">
  <img src="docs/assets/chat-tool.png" alt="创作助手与提案卡" width="92%" />
  <p><sub>通过对话整理提示词和生成方案</sub></p>
</div>

### 3. 资产工坊

生成的图片不一定能直接拿来用，尤其是游戏素材。

比如 AI 画出来的像素角色，乍一看挺漂亮，放大后却发现像素网格乱七八糟；角色动作图生成好了，还得自己切帧；一张插画想放进 Figma 继续编辑，又得找工具转 SVG。

这些事情工坊都能处理。

| 工具 | 能做什么 | 输出 |
| :--- | :--- | :--- |
| **像素对齐** | 检测像素网格、整理颜色、清理边缘杂色 | 规整的像素图 |
| **序列帧切片** | 按行列切割角色动作图，支持动画预览 | `spritesheet`、`atlas.json` |
| **无缝平铺** | 处理贴图边缘，减少拼接时的接缝 | 无缝贴图 |
| **SVG 矢量转换** | 将扁平插画转换为可编辑的矢量路径 | `.svg` |
| **抹除背景** | 使用 `BiRefNet` / `RMBG-2.0` 移除背景 | 透明 PNG |
| **PBR 材质拆解** | 从单张图片提取颜色、法线、粗糙度和金属度 | 四张材质贴图 |
| **空间滤镜** | 用深度图实时调雾效、大气透视、景深与 2.5D 视差 | 空间光影成品 + 深度 / 法线通道 |
| **动态打光** | 拖动 3D 光源做物理重打光，或用 `IC-Light` 重绘环境光 | 重打光成品 + 可复用光照通道 |

其中像素对齐、序列帧切片、无缝平铺、SVG 转换、空间滤镜和物理打光都能在本机完成，无需云端显卡；深度图默认使用约 37 MB 的 `DA3-Small` ONNX，背景移除默认内置端侧 `RMBG-1.4`（WebGPU/WASM）并支持云端 `BiRefNet` / `RMBG-2.0`，PBR 材质拆解支持本机 CUDA（8 GB+ N 卡）或云端 GPU，AI 环境光重绘由云端 GPU 执行。

<details>
<summary>关于工坊本地视觉识别的说明（可选组件）</summary>

工坊默认使用本地规则推荐处理工具。

如果开启视觉识别辅助，首次使用时会下载约 22.9 MB 的 MobileCLIP-S0 FP16 权重，用于分析本地 256×256 缩略图，不会上传图片。

该组件受 Apple ML-MobileCLIP License 约束，当前不声明可商用。

如果下载失败，或设置 `AIGC_STUDIO_WORKSHOP_VISION=0`，程序会自动使用基础规则，不影响其他工具。

</details>

<table>
<tr>
<td width="50%">
<div align="center">
  <img src="docs/assets/workshop-pbr.png" alt="资产工坊：PBR 材质拆解" width="100%" />
  <p><sub>PBR 材质拆解：提取反照率、法线、粗糙度与金属度通道</sub></p>
</div>
</td>
<td width="50%">
<div align="center">
  <img src="docs/assets/workshop-vectorize.png" alt="资产工坊：SVG 矢量转换" width="100%" />
  <p><sub>SVG 矢量转换：支持路径统计与拉帘前后对比</sub></p>
</div>
</td>
</tr>
</table>

### 4. MCP：接入 Claude Desktop / Cursor

项目内置 MCP Server（[`mcp/server.mjs`](mcp/server.mjs)），可以让 Claude Desktop、Cursor 等支持 MCP 的客户端直接调用本地生图、批量生成和高清放大功能。

MCP Server 会连接正在运行的桌面应用，共用当前算力会话和 `outputs/` 目录。

运行以下命令生成配置：

```powershell
npm run mcp:config
```

具体配置方法见 [MCP 使用说明](mcp/README.md)。

### 5. 本地归档与安全

- **本地保存**：图片、视频和 `meta.json` 生成参数保存在 `outputs/<YYYYMMDD-HHmmss>-<jobId>/`。画廊支持按时间和收藏状态筛选，也可以复用历史图片的生成参数。
- **本地服务**：服务默认监听 `127.0.0.1`，每次启动生成随机认证 Token。
- **密钥存储**：API Key 使用 Electron `safeStorage` 和 AES-256-GCM 加密存储，不以明文写入配置文件。

<div align="center">
  <img src="docs/assets/gallery.png" alt="作品画廊" width="92%" />
  <p><sub>本地画廊：查看历史作品、模型和生成参数</sub></p>
</div>

---

## 内置模型

模型配置位于 [`models/`](models/)，下表列出常用模型及本轮新增的实验模型；完整目录和运行能力以模型定义为准。源码中的未发布接入不代表当前安装包已包含。

| 模型 | 特点 | 支持算力 | 开源协议 |
| :--- | :--- | :--- | :--- |
| `SDXL Lightning` | 默认模型，4 步生成，支持图生图和局部重绘 | Kaggle / Colab / Salad / 私有 Worker | OpenRAIL++ |
| `RealVisXL V5 Lightning` | 本机运行，4 步生成，1024² 约 44–49 秒 | Kaggle / Colab / Salad / 私有 Worker / 本机 GPU | CreativeML OpenRAIL++-M |
| `SANA-Sprint 1.6B` | 2 步生成，1024px 约 4 秒，适合快速测试构图 | Kaggle / Colab / Salad / 私有 Worker | Apache-2.0 |
| `FLUX.2 Klein 4B` | 4 步生成，支持中文提示词、多图参考和扩图 | Kaggle / Colab / Salad / 私有 Worker / 本机 GPU | Apache-2.0 |
| `Anima Turbo v1.1` | 2B 二次元模型，支持自然语言和 Danbooru 标签 | Kaggle / Colab / Salad / 私有 Worker | CircleStone Labs 非商用 |
| `Z-Image Turbo` | 6B 写实模型，中英文招牌文字表现较好，支持局部重绘 | Colab / Salad / 私有 Worker / 本机 GPU | Apache-2.0 |
| `Qwen-Image 2.1` | 中文文字排版和海报设计，支持带透明底的多图参考 | Colab / Salad / 私有 Worker | Qwen Research（非商用） |
| `FLUX.2 Klein 9B` | 静物材质和光影表现较好，适合精细编辑 | Colab / Salad / 私有 Worker（需 HF 授权） | FLUX Non-Commercial |
| `MOSS-Image`（实验） | 中英长文本与 JSON 布局文生图；支持 4 步蒸馏极速档（CFG 1）与 SFT 质量档（30 步 / CFG 3） | Colab / Vast / 私有 Worker / 本机 GPU（Q4 / Q8 GGUF） | Apache-2.0 |
| `Krea 2 Turbo`（实验） | 12B 文生图，默认 8 步 / CFG 0 | Colab / 私有 Worker（需 HF 授权） | Krea 2 Community License |

两款新增模型保持 `registered / autoRecommend:false`，仅文生图，暂不开放本机 GPU、Salad 产品入口、参考图或重绘。MOSS 输入上限 16,000 字符，实际编码限制为含模板的 4,096 token。Krea 需接受许可并配置获准 Token；过去 12 个月公司总营收低于 100 万美元可免费商用，超限或对外托管 API 需企业授权。固定权重、A6000 实测及剩余验收见 [接入记录](docs/archive/reports/KREA2_AND_MOSS_IMAGE_INTEGRATION.md)。

使用商业 API 时，还可以调用以下服务：

- **硅基流动**：`Qwen-Image`、`Kolors`、`FLUX.1`、`MiniMax H3` 视频。
- **魔搭（ModelScope）**：`API-Inference` 在线生图，同时支持模型权重下载镜像源切换。
- **fal.ai**：`FLUX 1.1 Pro`。
- **OpenAI**：`GPT Image 1`、`DALL·E 3`。

---

## 更多教程与对比

- 项目官网：[aigc-studio-8rj.pages.dev](https://aigc-studio-8rj.pages.dev)（[模型实测](https://aigc-studio-8rj.pages.dev/models) · [资产工坊](https://aigc-studio-8rj.pages.dev/workshop) · [全部指南](https://aigc-studio-8rj.pages.dev/guides)）
- 使用教程：
  - [零独显白嫖开源生图模型完整教程](https://aigc-studio-8rj.pages.dev/guides/free-gpu-no-comfyui)
  - [AIGC Studio 和 ComfyUI 分别适合什么人？](https://aigc-studio-8rj.pages.dev/guides/aigc-studio-vs-comfyui)
  - [如何把 AI 像素画整理成游戏可用的序列帧 Atlas](https://aigc-studio-8rj.pages.dev/guides/ai-pixel-art-sprite)
  - [零显存把 AI 插画转成可编辑 SVG](https://aigc-studio-8rj.pages.dev/guides/ai-image-to-svg)
  - [在 Claude Desktop / Cursor 里通过 MCP 直接生图](https://aigc-studio-8rj.pages.dev/guides/mcp-claude-cursor-image)

---

## 安装与运行

### 方式 A：下载安装包（Windows x64）

前往 [GitHub Releases](https://github.com/nanxfu/aigc-studio/releases/latest) 下载：

- `aigc-studio-<version>-x64.exe`：标准安装版，支持桌面快捷方式和应用内检查更新。
- `aigc-studio-<version>-portable.exe`：便携版，无需安装，下载后即可运行。

macOS 和 Linux 用户可以通过源码启动。

### 方式 B：从源码运行（Windows / macOS / Linux）

需要 Node.js ≥ 24，推荐使用 26 或更新版本。只有在自行运行 GPU Worker 或执行 Python 单元测试时，才需要 Python 3.10+。

```powershell
git clone https://github.com/nanxfu/aigc-studio.git
cd aigc-studio

npm install
Copy-Item .env.example .env

# 启动完整桌面客户端
npm run dev
```

如需单独调试前端热更新，也可以分两个终端运行：

```powershell
npm run dev:server          # 终端 1：启动本地服务（默认 127.0.0.1:5130）
npm run dev:web             # 终端 2：启动 Vite 前端（默认 http://127.0.0.1:5173）
```

### 自行打包桌面安装包

```powershell
# 构建免安装目录（输出至 release/win-unpacked/）
npm run pack

# 构建 Windows 安装包与单文件便携版（输出至 release/）
npm run dist
```

### 应用内更新与手动校验

安装版（NSIS）开启「自动检查」后，启动 10 秒检查一次新版本，之后每 6 小时复查；只检查，不自动下载，下载与安装均需确认。便携版、解压版与开发态只提示新版本并打开发布页。设置抽屉 →「版本与更新」可关闭自动检查，或切换为自建 `https://` 更新镜像源。

| 情况 | 说明 |
| :--- | :--- |
| SmartScreen 提示「未知发布者」 | 开源版本暂未购买代码签名证书，属预期行为；确认从本仓库 Releases 下载后，点「更多信息 → 仍要运行」。 |
| 手动校验安装包完整性 | Releases 附 `SHA256SUMS.txt`：Windows 运行 `certutil -hashfile <exe> SHA256`，macOS / Linux 运行 `shasum -a 256 <exe>`，比对摘要。 |
| 云端任务运行时能否安装更新 | 有活跃云端会话或排队任务时，「立即重启安装」会被拦截，避免 Kaggle / Colab 继续消耗额度；可等任务结束或选「退出时安装」。 |
| GitHub 直连较慢或失败 | 可在「版本与更新」填写自定义 `https://` 镜像地址，或开启系统代理。 |

---

## 常见问答

<details>
<summary>Q1: 使用 AIGC Studio 要花钱吗？每周 30 小时免费 GPU 够用吗？</summary>

软件本身以 MIT 协议开源。默认算力来自 Kaggle 向已验证手机号用户提供的每周 30 小时免费 GPU（2×T4，30GB 显存），足够个人日常探索与创作。如需免等待出图或生成视频，可切换硅基流动等按次计费的商业 API。
</details>

<details>
<summary>Q2: 我的电脑需要独立显卡吗？</summary>

不强制需要。默认模型加载和推理在云端执行（Kaggle / Colab / 私有 Worker / 商业 API），本地只负责界面展示、LLM 路由、文件归档，以及零显存的本机工坊后处理。若想完全离线，可在设置中准备本机推理引擎，再从顶栏模型卡按需下载受支持的模型，本机可完成文生图、整图重绘与局部重绘（蒙版）；N 卡会按需使用 CUDA，A 卡 / 核显使用随包 Vulkan。速度取决于显卡带宽与可用显存 / 内存。

本机风格区支持导入 `.safetensors` LoRA；文件导入后由应用托管，仅供本机使用。FLUX.2 Klein 4B 的极速和 Base 质量挡均提供 Q4_0 / Q8_0，在高级设置中准备所选挡位，VAE 与文本编码器自动共享。质量挡默认 32 步，核显可选择但耗时较长；本轮新增链路通过离线测试，完整模型出图效果仍待专项真机验证。
</details>

<details>
<summary>Q3: 首次开机为什么要等几分钟？</summary>

Kaggle / Colab 冷启动包括分配云端实例、检查运行环境与拉取模型权重三个步骤，通常需要 3~10 分钟。就绪后连续出图只需数秒；默认空闲 30 分钟自动关机，也可随时手动关机。如需免去冷启动等待，可将算力来源切换为「商业 API」。
</details>

<details>
<summary>Q4: 图片和密钥会传到第三方图床吗？</summary>

不会。远端生成的图片经当次会话的临时 Bearer Token 隧道加密传回本地（或由商业 API 直接下载回本机），随即保存到你指定的工作区 `outputs/` 目录；API Key 与 Worker Token 加密存储在本地系统密钥库。
</details>

---

## 开发与测试

| 操作 | 命令 | 说明 |
| :--- | :--- | :--- |
| 运行全部离线测试 | `npm test` | 含 `contract` / `client` / `host` 与 Electron 有图冒烟 |
| Worker 离线单测 | `python test/worker/run.py` | Python GPU 执行端离线测试 |
| 契约 / 模型 / 图标校验 | `npm run contract:check` / `models:check` / `icons:check` | 校验前后端契约、模型资产与图标完整度 |
| 打包产物冒烟测试 | `npm run test:packaged` / `test:installer` | 校验 `win-unpacked` 目录与 NSIS 静默安装 / 卸载（需先 `npm run dist`） |
| Release 版本与产物校验 | `node tools/check-release-version.mjs` / `npm run release:verify` | 校验 Tag / `package.json` / 契约版本一致性与 `latest.yml` 摘要 |
| Kaggle 环境只读探测 | `npm run kaggle:probe` | 检查本地 Kaggle 凭据与剩余 GPU 配额，不消耗配额 |
| 真机 GPU 验收 | `node test/gpu-live.mjs` | 真实云端 GPU 全链路验收（消耗配额） |

---

## 关注作者与加入社群

- 作者抖音账号：**Lumen流明**（抖音号 `42906749348`）
- **AIGC Studio 交流 QQ 群**：`1129644492`

<div align="center">
  <img src="docs/assets/social/douyin-lumen.webp" alt="抖音 Lumen流明 账号二维码" width="260" />
  <img src="docs/assets/social/qq-group.jpg" alt="AIGC Studio QQ 交流群二维码" width="260" />
</div>

---

## 开源许可与致谢

- 本项目基于 **MIT License** 开源（见 [`package.json`](package.json)）。
- 感谢 Kaggle 与 Google Colab 为开发者提供云端 GPU 算力支持。
- 感谢 Hugging Face `diffusers`、`@visioncortex/vtracer`、[`pi-ai` / `pi-agent-core`](https://github.com/badlogic/pi-mono) 与各大开源模型团队。

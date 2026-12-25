<div align="right"><a href="README.en.md">English</a> · 中文</div>

<div align="center">

# AIGC Studio

<img src="docs/assets/banner.png" alt="AIGC Studio Banner" width="100%">

**装在自己电脑上的个人 AIGC 创作工作台——作品、素材库与后期留在本地，算力按任务插拔。**<br/>
免配 Python、PyTorch 或 ComfyUI，安装包打开即用。轻任务直接跑本机显卡，重任务按需借云卡或 API，用完自动关机；从找灵感、出图、局部改、转视频/3D 到后期交付，全部收在同一个本地工作区里。

[![Version](https://img.shields.io/badge/Version-0.29.0-blue?style=flat-square)](https://github.com/nanxfu/aigc-studio/releases)
[![Website](https://img.shields.io/badge/Website-aigc--studio--8rj.pages.dev-e6613e?style=flat-square)](https://aigc-studio-8rj.pages.dev)
[![Electron](https://img.shields.io/badge/Electron-Desktop-47848F?style=flat-square)](https://www.electronjs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-black?style=flat-square)](package.json)
[![GitHub Stars](https://img.shields.io/github/stars/nanxfu/aigc-studio?style=flat-square)](https://github.com/nanxfu/aigc-studio)

[一条完整的创作动线](#一条完整的创作动线) · [按需切换算力](#按需切换算力) · [实测样张](#实测样张) · [支持的模型](#支持的模型) · [安装与运行](#安装与运行) · [帮助文档](https://aigc-studio-8rj.pages.dev/docs) · [常见问答](#常见问答)

</div>

> 本项目仍在持续迭代中，部分前沿模型与云端链路依赖外部算力环境，具体前置条件见下方说明。

## 为什么做这个工具

自己用开源模型做视觉素材，从装环境出第一张图，到最后把成品整理好，中间常常要跨过好几道坎：

- 想离线跑开源模型，得先折腾 Python 环境、CUDA 版本和节点连线；
- 自己电脑显卡不够、想借云端 GPU，又得去各个平台抄脚本，还得时时盯着后台怕忘了关机持续扣费；
- 好不容易出了一张能看的图，接下来还要改局部、让画面动起来、转 3D 进引擎，或者对齐像素网格、切序列帧、转 SVG、拆 PBR 贴图——每做一步都要换一个软件，源文件、提示词和参数散落一地。

AIGC Studio 想把这几件事收拢到一个安静的桌面客户端里：界面、作品画廊、版本树、资产工坊与 MCP 服务都在你电脑上运行；推理算力则根据当前任务自由切换——日常出图跑本机显卡或免费云额度，跑视频、3D 或自定义 LoRA 时按秒借一张云卡，做完就回收。所有原图、视频、模型和 `meta.json` 参数都存在本地硬盘，断网也能随时回看和复用。

<div align="center">
  <img src="docs/assets/workbench.png" alt="AIGC Studio 桌面工作台" width="96%" />
  <p><sub>主工作台：本机 GPU 离线就绪，顶栏切换图片 / 视频 / 3D、画廊与资产工坊，底部胶卷条追踪版本</sub></p>
</div>

## 一条完整的创作动线

### 1. 从灵感墙起手，到看得懂、改得动的出图

打开空白画布时，舞台不会只丢给你一个空输入框，而是直接铺开一面**灵感墙**：以多列瀑布流浏览公开生图作品，支持按热度/收藏/最新筛选、标签包含/屏蔽与联想补全（全部/任一命中，优先当前时间范围并在不足时补全全部时间）、SFW/NSFW 切换以及本地收藏。点开任意一张图，左侧看原图、右侧看完整提示词和参数，看中哪张一键「做同款」，提示词、画幅比例、匹配模型乃至关联 LoRA 会直接带进左栏表单（网络断开时保留本地缓存，并自动回退为内置文字灵感）。

自己写提示词时，内置 **30,199 条中英双语标签词库**与实时联想，不配任何外部 LLM 也能顺手组词；如果只想用大白话描述想法，可以交给**创作助手**把需求整理成带模型、参考图、LoRA 和步数的可编辑提案卡，确认后再提交，也可以开启多轮自动对比。助手支持 DeepSeek、Kimi、通义千问、硅基流动、OpenRouter、Gemini、OpenAI、Anthropic 与本地 Ollama 等 12 家模型服务。

图出来之后不满意，不用靠猜来改提示词：

- **白盒提示词因果归因**：直接基于扩散模型内部推理计算热力图，标出到底哪几个词在起作用、哪些词被忽略了（支持云端与本机推理，无需外接商业 VLM）。
- **原地精修与控图**：在舞台直接涂抹局部重绘（Inpaint）、扩图（Outpaint）、1～2 张参考图生图、姿势库深度控图（ControlNet）、2 倍高清放大，以及导入本地 `.safetensors` LoRA（自动读取文件头识别底座、维度与训练触发词）。
- **版本树与画廊**：同一张图经过多次重绘、扩图或放大后，自动按父子关系收进版本树；画廊支持按时间、收藏和集合管理，删图提供 5 秒内联撤销。

<div align="center">
  <img src="docs/assets/inspiration-wall.png" alt="AIGC Studio 视觉灵感墙" width="96%" />
  <p><sub>灵感墙：按热度、时间与标签筛选公开作品，点开即可看完整提示词并一键「做同款」</sub></p>
</div>

### 2. 满意的静态图，原地继续做视频和 3D

很多时候一张图只是中间产物。顶栏直接提供 **图片 / 视频 / 3D** 三个创作域，当前舞台上的作品可以原地送进下一阶段：

- **视频（Shot Studio）**：把满意的图直接当首帧或首尾帧，调用 Wan 2.2 I2V A14B（支持双专家 LoRA 与 8+4 动作均衡档）、Wan 2.2 Rapid AIO、LTX-2.5（原生 48kHz 立体声音画同出）或商业 API 生成镜头；底部可展开**镜头接力工作台**，自动抽取上段尾帧作为下段首帧继续续写、多段无损拼接成片，并支持用 MMAudio 离线合成拟音和环境音效。
- **图生 3D**：提交前先在本机端侧自动去背并预览透明底，再交由 Hunyuan3D 2mini / 2.1 或 TRELLIS.2 4B 生成三维网格；支持对工作区内已有的 `.glb` 白模结合参考图独立重烘焙 PBR 贴图，并用内置纯 CPU 后处理完成非流形清理、5K / 15K / 30K 减面与 Y-up 底面归零，直接导出 GLB / OBJ / STL。也可以在 3D 视口里摆好角度，截一张深度图或法线图回流给 2D 继续画。

### 3. 在本地资产工坊里，把半成品做成能直接交付的素材

AI 生成的图片往往不能直接进游戏引擎或设计稿：像素画网格容易歪、角色动作图需要切帧、扁平插画进了 Figma 没法改路径、材质贴图缺少法线和粗糙度通道。资产工坊把这 8 件事收在了同一个本地界面里，画廊也支持多选图片批量跑工坊流水线并打包 ZIP 导出：

| 工具 | 解决的问题 | 输出 | 运行位置 |
| :--- | :--- | :--- | :--- |
| **像素对齐** | 检测像素网格、整理调色板、清理边缘杂色 | 规整像素图 | 本机离线 |
| **序列帧切片** | 按行列切分动作图并实时预览动画 | `spritesheet`、`atlas.json` | 本机离线 |
| **无缝平铺** | 修复贴图四边接缝 | 可平铺贴图 | 本机离线 |
| **SVG 矢量转换** | 把扁平插画转为可编辑矢量路径，支持拉帘对比 | `.svg` | 本机离线 |
| **抹除背景** | 端侧 `RMBG-1.4` 或云端 `BiRefNet` / `RMBG-2.0` 抠图 | 透明 PNG | 本机 / 云端 |
| **PBR 材质拆解** | 从单张图提取反照率、法线、粗糙度、金属度 | 四张 PBR 贴图 | 本机 CUDA / 云端 |
| **空间滤镜** | 基于深度图实时调雾效、大气透视、景深与 2.5D 视差 | 成品 + 深度/法线通道 | 本机离线 |
| **动态打光** | 拖动 3D 光源做物理重打光，或用 `IC-Light` 重绘环境光 | 重打光成品 | 本机离线 / 云端 |

<details>
<summary>关于工坊本地视觉识别（可选组件）</summary>

工坊默认按本地规则推荐处理工具。如果开启视觉识别辅助，首次使用会下载约 22.9 MB 的 MobileCLIP-S0 FP16 权重，仅在本地分析 256×256 缩略图，不上传图片。该组件受 Apple ML-MobileCLIP License 约束，当前不声明可商用；设置 `AIGC_STUDIO_WORKSHOP_VISION=0` 或下载失败时会自动退回基础规则。

</details>

<div align="center">
  <img src="docs/assets/workshop-pbr.png" alt="资产工坊：PBR 材质拆解" width="96%" />
  <p><sub>资产工坊：一键拆解反照率、法线、粗糙度与金属度通道，并支持像素对齐、切帧与离线转 SVG</sub></p>
</div>

### 4. 让 Cursor / Claude 直接调用你的本地工作台（MCP）

写代码、做独立游戏或写文档需要配图时，不必来回切窗口搬文件。AIGC Studio 内置标准 **MCP Server**（[`mcp/server.mjs`](mcp/server.mjs)），与正在运行的桌面端共用同一份算力会话和作品目录：

- 暴露 **14 个工具**（生图、批量、放大、视频、3D 建模与上色、工坊算子与多步流水线、LoRA/姿势库查询、任务进度与取消）、**4 份领域工作流模板**（游戏素材、角色三视图、电商平面、短视频）与 **3 项只读工作区状态**；
- 支持长耗时任务异步轮询（最高 30 分钟），并支持 MCP 专属参数 `exportTo`，把最终的 PNG / SVG / GLB / MP4 直接落盘到你正在开发的项目目录；
- 在桌面端 **设置 → MCP 接入** 里可一键将配置合并写入 Cursor、Claude Code、Claude Desktop、Windsurf 等客户端，也可以运行 `npm run mcp:config` 打印配置（详见 [MCP 使用说明](mcp/README.md)）。

## 按需切换算力

工作台本身不绑定任何一家云厂商。你可以按手头的硬件和当下任务随时切换算力，界面与作品库保持不变：

| 算力来源 | 适合的场景 | 费用 | 说明 |
| :--- | :--- | :--- | :--- |
| **本机 GPU** | 日常离线生图、局部重绘与本地工坊 | 无额外费用 | 支持 AMD / Intel / Nvidia（Vulkan / CUDA），首次启动自动检测显卡与磁盘推荐入门模型，数据不出本机 |
| **Kaggle / Colab** | 无独显时的零成本云端试玩 | 免费 / Pro | Kaggle 提供每周免费 2×T4 额度；Colab 使用本机回环桥连接，不依赖第三方隧道 |
| **Vast.ai / SaladCloud** | 原生视频（Wan 2.2 / LTX-2.5）、3D、自定义 LoRA 与大批量出图 | 按秒计费 | RTX 3090 / 4090 / 5090 等按需租用，内置选机防流量费膨胀 |
| **私有 Worker** | 已有 Linux / 独显主机或长驻云主机 | 自定 | 协议 v2 零落盘直传，支持 X25519 + AES-256-GCM 端到端加密（E2EE） |
| **商业 API** | 追求零冷启动、即点即出 | 按量计费 | 支持硅基流动、魔搭 ModelScope、fal.ai、OpenAI 等在线接口 |

**围绕云卡费用与本地隐私做的几道护栏**：

- **开机前先看账单**：Vast.ai / SaladCloud 冷启动前会弹出确认窗，直观列出候选显卡、实时单价、预估单条耗时、冷启等待与单条成本，确认后再开机；
- **防忘记关机持续扣费**：队列空闲自动触发云卡停机；应用内置云端实例全局盘点，彻底退出前会主动核验并清零在跑实例，未确认清零前会弹窗拦阻并提供控制台直达链接；
- **数据与密钥留在本地**：所有作品与 `meta.json` 存放在本地工作区 `outputs/`，API Key 与 Worker Token 经系统密钥库加密保存，本地服务仅监听 `127.0.0.1` 且每次启动生成随机认证 Token；
- **日常顺手的小细节**：提供 4 套视觉皮肤（含浅色 / 深色）、`Cmd/Ctrl + K` 全局命令面板、空白画布草稿自动保存，以及一键导出脱敏诊断 ZIP 包方便排查问题。

<div align="center">
  <img src="docs/assets/model-picker-dark.png" alt="深色主题模型选择器" width="96%" />
  <p><sub>跨算力模型选择器（深色主题）：按模型特点与算力能力分组，直观查看实测参考</sub></p>
</div>

## 实测样张

以下图片均由工作台内置开源模型实测生成。完整的九维同题横评与在线 A/B 对比见 [项目官网模型页](https://aigc-studio-8rj.pages.dev/models)（[测试提示词](docs/plans/MODEL_BENCHMARK_PROMPTS.md)）。

<table>
<tr>
<td width="33.3%">
<div align="center">
  <img src="docs/assets/showcase/flux2-klein-4b-kyoto-poster.webp" alt="FLUX.2 Klein 4B 极简京都旅行海报" width="100%" />
  <p><sub>FLUX.2 Klein 4B · 极简京都旅行海报</sub></p>
</div>
</td>
<td width="33.3%">
<div align="center">
  <img src="docs/assets/showcase/z-image-turbo-alley-bookstore.webp" alt="Z-Image Turbo 雨巷旧书店" width="100%" />
  <p><sub>Z-Image Turbo · 雨巷旧书店</sub></p>
</div>
</td>
<td width="33.3%">
<div align="center">
  <img src="docs/assets/showcase/qwen-image-2.1-botanica-poster.webp" alt="Qwen-Image 2.1 温室植物志海报" width="100%" />
  <p><sub>Qwen-Image 2.1 · 温室植物志海报</sub></p>
</div>
</td>
</tr>
<tr>
<td width="33.3%">
<div align="center">
  <img src="docs/assets/showcase/sana-sprint-1.6b-crane-pond.webp" alt="SANA-Sprint 1.6B 红冠鹤与晨间荷塘" width="100%" />
  <p><sub>SANA-Sprint 1.6B · 红冠鹤与晨间荷塘</sub></p>
</div>
</td>
<td width="33.3%">
<div align="center">
  <img src="docs/assets/showcase/flux2-klein-9b-clockmaker-bench.webp" alt="FLUX.2 Klein 9B 黄金时刻钟表匠工作台" width="100%" />
  <p><sub>FLUX.2 Klein 9B · 钟表匠工作台</sub></p>
</div>
</td>
<td width="33.3%">
<div align="center">
  <img src="docs/assets/showcase/anima-turbo-v1.1-seaside-station.webp" alt="Anima Turbo v1.1 黄昏海边站台少女" width="100%" />
  <p><sub>Anima Turbo v1.1 · 黄昏海边站台</sub></p>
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
  <img src="docs/assets/live-acceptance/outpaint-lora-2026-11-21.webp" alt="扩图 Outpaint" width="100%" />
  <p><sub>扩图（Outpaint）</sub></p>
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

## 支持的模型

模型清单与采样参数定义在 [`models/`](models/)，下表列出常用开源模型与能力归属：

### 图像模型

| 模型 | 特点 | 适用算力 | 开源协议 |
| :--- | :--- | :--- | :--- |
| `SDXL Lightning` | 4 步出图，支持图生图、局部重绘、Hires Fix 与 ControlNet | Kaggle / Colab / Salad / 私有 Worker | OpenRAIL++ |
| `RealVisXL V5 Lightning` | 4 步写实出图，适合本机入门 | Kaggle / Colab / Salad / 私有 Worker / 本机 GPU | CreativeML OpenRAIL++-M |
| `SANA-Sprint 1.6B` | 2 步极速出图，适合快速验证构图 | Kaggle / Colab / Salad / 私有 Worker | Apache-2.0 |
| `FLUX.2 Klein 4B` | 4 步生成，支持中文提示词、多图参考与扩图，本机提供 Q4/Q8 档 | Kaggle / Colab / Salad / 私有 Worker / 本机 GPU | Apache-2.0 |
| `FLUX.2 Klein 9B` | 静物材质与光影表现精细，适合高质编辑 | Colab / Salad / 私有 Worker（需 HF 授权） | FLUX Non-Commercial |
| `Z-Image Turbo` | 6B 写实模型，中英文招牌文字准确，支持局部重绘 | Colab / Salad / 私有 Worker / 本机 GPU | Apache-2.0 |
| `Qwen-Image 2.1` | 中文文字排版与海报设计，支持带透明底的多图参考 | Colab / Salad / 私有 Worker | Qwen Research（非商用） |
| `Anima Turbo v1.1` | 2B 二次元模型，支持自然语言与 Danbooru 标签 | Kaggle / Colab / Salad / 私有 Worker | CircleStone Labs 非商用 |
| `MOSS-Image` | 中英长文本与布局文生图，提供 4 步蒸馏档与 SFT 质量档 | Colab / Vast / 私有 Worker / 本机 GPU | Apache-2.0 |
| `Krea 2 Turbo` | 12B 文生图（需接受许可并配置 HF Token） | Colab / 私有 Worker | Krea 2 Community License |

### 视频与 3D 模型

| 领域 | 模型 | 说明 |
| :--- | :--- | :--- |
| **原生视频** | `Wan 2.2 I2V A14B` / `Wan 2.2 Rapid AIO` | 图生视频、首尾帧过渡、双专家 LoRA 槽位、8+4 动作均衡档（Vast.ai / 私有 Worker） |
| **原生音画视频** | `LTX-2.5` | 原生 48kHz 立体声与画面同出，支持 RTX 5090 FP8 加速档（Vast.ai / 私有 Worker） |
| **视频音效** | `MMAudio` | 为已生成视频离线合成拟音与环境音轨 |
| **图生 3D** | `Hunyuan3D 2mini` / `2.1`、`TRELLIS.2 4B` | 自动去背、白模生成与独立 PBR 贴图重烘焙、纯 CPU 减面导出 |

接入**商业 API** 时，还可直接调用硅基流动（`Qwen-Image`、`Kolors`、`FLUX.1`、`MiniMax H3` 视频）、魔搭 ModelScope、fal.ai（`FLUX 1.1 Pro`）与 OpenAI（`GPT Image 1`、`DALL·E 3`）。

## 安装与运行

### 方式 A：下载安装包（Windows x64）

前往 [GitHub Releases](https://github.com/nanxfu/aigc-studio/releases/latest) 下载：

- `aigc-studio-<version>-x64.exe`：标准安装版，支持桌面快捷方式与应用内更新；
- `aigc-studio-<version>-portable.exe`：便携版，免安装直接运行。

macOS 与 Linux 目前请通过源码启动。

### 方式 B：从源码运行（Windows / macOS / Linux）

需要 **Node.js ≥ 24**。仅在自行部署 GPU Worker 或运行 Python 单元测试时才需要 Python 3.10+。

```powershell
git clone https://github.com/nanxfu/aigc-studio.git
cd aigc-studio

npm install
Copy-Item .env.example .env

# 启动完整桌面客户端
npm run dev
```

如需单独调试前端热更新，可分两个终端运行：

```powershell
npm run dev:server   # 本地服务（默认 127.0.0.1:5130）
npm run dev:web      # Vite 前端（默认 http://127.0.0.1:5173）
```

打包 Windows 安装包与便携版：

```powershell
npm run pack         # 构建免安装目录（输出至 release/win-unpacked/）
npm run dist         # 自动编译 NSIS UI 插件并构建安装包与便携版（输出至 release/）
```

> `npm run dist` 会先执行 `npm run nsis-ui:build` 编译 `build/nsis-ui/` 安装/卸载界面插件（自动探测 MSVC x86 `cl.exe` 或便携版 `llvm-mingw` `i686-w64-mingw32-g++`）。

### 更新与前置预期

- **热 / 冷双轨更新**：业务层更新（前端界面、本地服务与模型清单等，覆盖安装版、便携版与未签名 macOS）通过独立签名热更通道免重装下发；涉及 Electron 主程序或原生依赖变更时走常规安装包更新。自下一冷安装包起（`SHELL_ABI=2`），兼容热更新默认后台静默预下载并在下次退出后自动生效（顶栏同步提供「应用」快捷胶囊，可在「设置 → 版本与更新」关闭），常规安装包仍需手动确认；活跃云端任务期间会拦阻立即重启，避免云卡继续计费。
- **Windows SmartScreen 提示**：开源版本暂未购买代码签名证书，首次运行弹出「未知发布者」属正常情况；确认来自本仓库 Releases 后点「更多信息 → 仍要运行」。
- **手动校验完整性**：Releases 附带 `SHA256SUMS.txt`，Windows 可用 `certutil -hashfile <exe> SHA256` 比对摘要；若 GitHub 直连偏慢，可在「设置 → 版本与更新」切换自定义镜像源。

## 常见问答

<details>
<summary>Q1：使用 AIGC Studio 要花钱吗？</summary>

软件本身以 MIT 协议开源免费。本机 GPU 离线生图和本地工坊完全零算力费；没有独显时，也可以用 Kaggle 向已验证手机号用户提供的每周免费 GPU 额度（2×T4）试玩。只有在你主动选择 Vast.ai / SaladCloud 按秒租卡或接入商业 API 时，才会按对应平台标准计费。
</details>

<details>
<summary>Q2：电脑没有独立显卡能用吗？</summary>

可以。你可以把推理交给 Kaggle / Colab、按秒云卡、私有 Worker 或商业 API，本机只跑界面、画廊与离线工坊；如果本机有核显或独显，首次启动会自动检测显存与磁盘空间并推荐能跑的本地模型（Nvidia 走 CUDA，AMD / Intel 走内置 Vulkan），出图速度取决于显卡带宽与可用显存。
</details>

<details>
<summary>Q3：云端算力首次开机为什么要等几分钟？</summary>

Kaggle、Colab、Vast.ai 等云端 GPU 冷启动需要分配机器、准备环境并拉取模型权重，通常耗时 3～10 分钟；就绪后连续出图只需数秒。如果不想等冷启，可以把算力切到本机 GPU 或商业 API。
</details>

<details>
<summary>Q4：图片和 API Key 会上传到第三方服务器吗？</summary>

不会。远端推理生成的产物经临时认证通道（私有 Worker 与云端通道支持端到端加密且零落盘）传回后直接写入你本机的 `outputs/` 目录；API Key 与凭据使用系统密钥库加密存储，不以明文落盘。
</details>

## 更多文档与开发命令

- 项目官网与完整帮助文档：[aigc-studio-8rj.pages.dev](https://aigc-studio-8rj.pages.dev)（[文档中心](https://aigc-studio-8rj.pages.dev/docs) · [模型实测](https://aigc-studio-8rj.pages.dev/models) · [资产工坊](https://aigc-studio-8rj.pages.dev/workshop) · [全部指南](https://aigc-studio-8rj.pages.dev/guides)）
- 精选教程：[零独显跑开源生图模型](https://aigc-studio-8rj.pages.dev/guides/free-gpu-no-comfyui) · [AIGC Studio 与 ComfyUI 怎么选](https://aigc-studio-8rj.pages.dev/guides/aigc-studio-vs-comfyui) · [把 AI 像素画整理成游戏序列帧](https://aigc-studio-8rj.pages.dev/guides/ai-pixel-art-sprite) · [本地把插画转成可编辑 SVG](https://aigc-studio-8rj.pages.dev/guides/ai-image-to-svg) · [在 Cursor / Claude 里通过 MCP 生图](https://aigc-studio-8rj.pages.dev/guides/mcp-claude-cursor-image)

| 开发与验证命令 | 说明 |
| :--- | :--- |
| `npm run check` | 完整离线门禁（Biome lint、依赖对齐、契约/模型校验、全部离线单测与前端构建） |
| `npm run check:fast` | 开发期快速校验（lint + 同步校验 + 契约测试） |
| `npm test` | 运行全部离线测试（含 Electron 冒烟） |
| `python test/worker/run.py` | Python GPU Worker 离线单测 |
| `npm run kaggle:probe` | 只读检查本地 Kaggle 凭据与剩余配额 |
| `node test/gpu-live.mjs` | 真机云端 GPU 全链路验收（消耗配额） |

## 关注作者与加入社群

- 作者抖音账号：**Lumen流明**（抖音号 `42906749348`）
- **AIGC Studio 交流 QQ 群**：`1129644492`

<div align="center">
  <img src="docs/assets/social/douyin-lumen.webp" alt="抖音 Lumen流明 账号二维码" width="260" />
  <img src="docs/assets/social/qq-group.jpg" alt="AIGC Studio QQ 交流群二维码" width="260" />
</div>

## 开源许可与致谢

- 基于 **MIT License** 开源（见 [`package.json`](package.json)）。
- 感谢 Kaggle 与 Google Colab 为个人开发者提供免费云端 GPU 算力。
- 感谢 Hugging Face `diffusers`、`stable-diffusion.cpp`、`@visioncortex/vtracer`、[`pi-ai` / `pi-agent-core`](https://github.com/badlogic/pi-mono) 与所有开源模型团队。

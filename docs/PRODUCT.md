# Product

<!-- impeccable:product-schema 1 -->

## Platform

desktop（Electron 44 + React 19 + Vite + 本地 Node.js 20+ Standalone Host）

## Users

在个人电脑上工作的独立创作者、游戏美术、设计师与开发者。本机未必配备高端独立显卡（或不愿维护复杂的 Python / CUDA / ComfyUI 环境），需要在一个轻量桌面工作台内完成出图、精修、资产后处理、对比挑选与本地归档；同时覆盖希望通过 MCP 让外部 AI 客户端调用生图与队列能力的开发者。

## Product Purpose

将 **7 种算力来源**（免费云 GPU、按秒计费容器、按小时竞价主机、私有 GPU Worker、商业 API 与本机核显/独显）接入同一套独立桌面工作台，打通「创作出图 → 局部编辑 / 高清放大 / 扩图 → 资产工坊后处理 / 实验 3D → 本地作品库归档」的完整链路。所有原图、视频、3D `.glb` 资产与 `meta.json` 参数 100% 留存在本地工作区的 `outputs/` 目录，断网可回看与复现。

## Positioning

本机部署、算力可插拔的开源个人 AIGC 桌面工作台。控制面、作品库、工坊后处理与 MCP 服务 100% 留在本地，默认支持本机 Vulkan / CUDA 离线推理，同时可按需挂载私有 Worker、按秒云卡、商业 API 与 Kaggle / Colab 免费云端额度，无需在多个独立软件间来回切换。

## Operating Context

- **独立桌面宿主**：基于 Electron 桌面壳（`electron/`）启动本地回环 HTTP 服务（`server/standalone.js`，`port=0` 随机端口 + Bearer Token / HttpOnly Cookie 双级鉴权），提供系统托盘保活、任务栏角标、后台完成通知、文件夹定位与应用内自动更新（`electron-updater`）。
- **7 种算力来源（`server/providers/`）**：
  - **Kaggle（`kaggle`）**：免费 2×Tesla T4（需账号绑定手机号），支持内置 OAuth 直连与空闲自动关机；
  - **Google Colab（`colab`）**：免费 T4 或 Colab Pro L4 / A100，内置 Google OAuth 授权与逐实例持久清理责任；
  - **SaladCloud（`salad`）**：按秒计费容器算力，支持预算档位、区域优选、慢节点重分配与 120 秒失联恢复窗口；
  - **Vast.ai（`vast`）**：按小时竞价的 GPU 租赁，开机前按预算与安全护栏实时选机（架构、CUDA、磁盘与流量费逐台过筛），支持 SSH 隧道接入、慢启动诊断与实例销毁；
  - **私有 GPU Worker（`private-worker`）**：对接自建/租用长驻 Docker/systemd Worker，支持协议 v2 原生二进制产物与 SSE 步数回传；
  - **本机 GPU（`local-gpu`）**：内嵌 `stable-diffusion.cpp`（Vulkan / CUDA）与 GGUF 量化模型，支持 AMD / Intel 核显与独立显卡，具备显存预算、OOM 自动降档与本地 LoRA 导入；
  - **商业生图与视频 API（`cloud-api`）**：接入硅基流动（SiliconFlow）、魔搭（ModelScope）、fal.ai、OpenAI Images 及自定义 OpenAI 兼容端点，零冷启动即点即出，支持账号级模型可用性核验。
- **资产本地化与多工作区**：支持多工作区事务化切换；所有生成产物落盘于当前工作区的 `outputs/` 目录，集合与收藏存于 `library.json`，支持批量导出清单与 ZIP（图片 + `meta.json`），零外部图床上传。
- **性能观测与隐私边界**：跨工作区维护本地脱敏运行账本（`%APPDATA%\aigc-studio\traces\runs.jsonl`，10 MB 滚动归档，入口丢弃提示词/路径/Token），并在「设置 → 性能与统计」提供纯 SVG 看板与 JSON/CSV 导出；匿名遥测可随时关闭，关闭后本地账本照常记录。开发态（`AIGC_STUDIO_DEV=1`）与未打包的 Electron 运行不会对外上报，设置页会明确标注，「性能与统计」页脚同步显示「仅本机记录」。
- **国际化**：中英双语严格同构，文案键集合由自动化测试强制校验一致（`web/dict/zh.js` 与 `web/dict/en.js`）。

## Capabilities and Constraints

- **15 款内置开源模型 + 商业 API 目录**：
  - 模型元数据采用 Core + Extension 分目录架构（`models/<id>/spec.json` + `backends/*.json`），经 `tools/build-assets.mjs` 编译期按端投影，前端仅消费无权重 URL/Python 配方的 `PUBLIC_PRESETS`。
  - 15 款内置模型覆盖 7 大家族：
    - **SDXL 家族**：`sdxl-lightning`（默认 4 步极速，已解锁 `2K · 精修`）、`realvisxl-lightning`（写实极速）、`biglust-v16`、`lustify-endgame-dmd2`、`wai-nsfw-illustrious`；
    - **FLUX 家族**：`flux2-klein-4b`（Apache-2.0，多图参考与扩图引擎）、`flux2-klein-9b`（9B 蒸馏编辑模型）、`flux3-klein`（云端实验 `registered`）；
    - **Z-Image / Qwen / SANA / Chroma / Anima / MOSS / Krea**：`z-image-turbo`（6B，双语文字与原生局部重绘）、`qwen-image-2.1`（强排版、多图参考编辑与真透明 RGBA 输出）、`sana-sprint-1.6b`（2 步极速）、`chroma1-hd`、`anima-turbo-v1.1`（二次元）、`moss-image`（云端实验，支持 16,000 字符输入包络）、`krea-2`（云端实验，需 HF 许可与 Token）。
  - 模型可用性由当前算力来源、模型 `providers` 能力位与 `runtimePlans` 共同约束，不匹配或缺失本机权重时明确提示并拦截，不静默换模型。
- **8 种画幅 × `1K / 1.5K / 2K` 清晰度解耦**：
  - 支持 **8 种画幅比例**（`1:1`、`16:9`、`9:16`、`4:3`、`3:4`、`3:2`、`2:3`、`21:9`）与 **3 档清晰度**（`1K`、`1.5K`、`2K`）正交组合，外加折叠自定义宽高与推荐面积提示。
  - 全局绝对尺寸上限为长边 **3072px**、总像素 **4,227,072px²（约 4.23MP）**；对齐步长按家族区分（SDXL 为 8px，FLUX / Qwen / Z-Image / Chroma / MOSS / Krea / Anima 为 16px）。各模型通过 `sizeRange` 与 `recommendedMaxPixels` 限定安全范围，跨模型切换自动保留画幅并安全回落；`sdxl-lightning` 在左栏开放两阶段归一化分块 `2K · 精修`（Hires Fix）；高分请求自动启用动态 VAE Tiling/Slicing、本机 `--clip-on-cpu` 与 FP8 Layerwise Casting 等显存保护。
- **能力驱动的显隐与编辑工作流**：
  - 左栏共用「参考图 / 底图」槽：FLUX.2 / Qwen 等原生参考模型支持 1~2 张条件图，SDXL `supportsImg2Img` 模型使用单张底图、重绘强度与统一的提示词 / 姿势 / LoRA / 张数 / Seed / 立即生成流程。舞台动作坞只保留局部涂抹、扩图与一键 2× 高清放大（云端 CUDA Real-ESRGAN 或本机端侧 ONNX WebGPU/WASM 超分）。
  - 裸导入图及其无参数放大产物实行焦点隔离与左栏锁定，避免导入素材误触发无来源的原参数重抽；用户可明确将作品设为参考图或整图重绘底图。
  - SDXL ControlNet Union ProMax（`lineart` / `scribble` / `canny` / `depth`）由左栏人物姿势 / 结构控制入口配置；单图底图可在 Worker 或本机能力协商和本机权重预检通过时共同提交，原生多图参考仍与 ControlNet 互斥。
- **资产工坊（Workshop）与创作 3D**：
  - 资产工坊内置 **8 项后处理工具**，覆盖游戏与设计素材全链路：像素对齐（`pixel-snap`）、序列帧切分（`sprite-slice`）、无缝平铺（`tile`）、SVG 矢量化（`vectorize`）、背景抠图（`cutout`）、PBR 材质拆解（`pbr`，支持 Ubisoft CHORD 云端/本机 CUDA 混合调度）、深度空间特效（`depth-fx`）与动态打光（`relight`）；配套场景化引导与端侧 ONNX 视觉感知。
  - **图生 3D（`mesh3d` / `mesh3d-paint`，创作域）**：从「创作 → 3D」或舞台动作坞原地进入，提交前在本机显式去背并在中央棋盘格光桌预览前景与边缘（合格透明 RGBA 直接复用）；支持 `seed` 与分辨率档位、`Hunyuan3D-2mini`（纯几何白模 + FlashVDM 可选加速）、`Hunyuan3D-2.1`（PBR 贴图及独立 `mesh3d-paint` 白模上色，24GB+ `3d-devel` 容器）与 `TRELLIS.2 4B`（原生 PBR，512 / 1024 分辨率，独立瘦身镜像 3.787 GB）；内置 Three.js 交互预览、保 UV/PBR 的多格式交付（`.glb` / `.obj` + 贴图拆包 / `.stl`）以及当前视角截深度图/法线图/参考图回流 2D 创作。执行节点由 Host 按工具能力自动借用，顶栏算力胶囊展示借用状态。
- **创作助手（AGUI）与 MCP Server**：
  - 创作助手基于 `pi-ai` + `pi-agent-core` 构建，内置 **12 家 LLM 服务商**（DeepSeek / Kimi / 通义千问 / 硅基流动 / 魔搭 / OpenCode Zen / OpenRouter / Gemini / OpenAI / Anthropic / Ollama / 自定义），默认思考档位 `low`，未配置 Key 时静默降级为本地规则提案卡。
  - 单轨 AGUI 交互涵盖提案卡（`ui_propose_generation`）、多维澄清卡（`ui_ask_clarify`）、方案选项卡（`ui_offer_choices`）与作业绑定卡，支持显式参考图、跨模型/跨算力一步调度、缺权重自动入队下载及多模态探索抽卡。
  - 标准 **MCP Server**（`mcp/server.mjs`，stdio + `runtime.json` 自动发现）对外暴露 **7 个工具**：`imagen_generate`、`imagen_upscale`、`imagen_batch`、`imagen_recipes`、`imagen_session`、`imagen_history`、`imagen_cancel`。
- **多通道任务队列与创作流转**：
  - 支持多通道并发调度（远端 / 本机 / 商业 API / 工坊）、队列暂停/重排/原生重试与原子 JSON 重启恢复。
  - 创作输入与运行配置分层：调整精度、步数、种子不标脏、不分裂草稿；草稿按提示词去重并跨重启持久化；作品库支持时间线归档、树状版本对比、集合管理与批量导出。
- **技术与架构约束**：
  1. **构建与投影边界**：前端经 Vite 构建至 `dist/web`，只导入 `shared/model-catalog.js` 与 `shared/local-gpu-ui.js`，构建产物严禁包含 Python 推理配方或权重直链。
  2. **离线视觉资产**：模型海报与图标均内置随包分发，运行时零外部字体或图片依赖，图标统一采用 1.6px 圆角描边手写 SVG。
  3. **协议版本解耦**：产品版本（`APP_VERSION`）与 Host↔Worker 协议版本（`PROTOCOL_VERSION = 2.0.0`）分离，客户端小版本更新不强迫私有 Worker 同步升级。

## Brand Commitments

- 产品名统一为 **AIGC Studio**（中文简称「创作工作室 / AIGC Studio」）；
- 视觉延续「黑白灰数字印相室」克制美学，中文语气现代、专业、克制（规范见 [`docs/SPEC.md`](SPEC.md) 与 [`docs/DESIGN.md`](DESIGN.md)）；
- 图标统一采用 1.6px 圆角描边线稿；
- 中英双语必须严格同时成立且键集合同构。

## Evidence on Hand

- 模型示例墙与九维对比样张存放于 `docs/assets/showcase/`（含 `manifest.json`）与 `site/public/assets/bench/`，均由真实 GPU（Kaggle 2×T4、Colab L4、RTX 3090/4090、RTX A6000）实测产出；
- 编辑工作流（局部重绘、扩图 LoRA、双参考图、2× 放大）真机验收图存于 `docs/assets/live-acceptance/`；
- 界面视觉与交互真相以 `tools/preview.mjs`（Vite + 真实 Chromium / React 19）生成的截图与实时代码为准；
- 性能与显存基线以 `bench-results/` 及 `docs/archive/reports/` 下带日期的实机验收记录为准，离线测试不替代真实 GPU 验收。

## Product Principles

1. **图片是绝对主角**：界面控件退到边缘灰阶卡片中，画布与作品占据最大视觉重心。
2. **等待过程完全透明**：排队、连接、下载、加载与推理均呈现清晰阶段与实时进度，杜绝阻塞式黑盒转圈。
3. **专业能力顺手可达**：高级采样、LoRA、工坊参数默认收拢保持轻盈，需要微调时一步展开。
4. **资产绝对本地化**：生成产物、版本链与性能账本全部落盘本机，路径直接可见可导出，零隐私外泄。
5. **状态先于装饰**：任何动效与视觉装饰不得削弱算力状态感知、任务队列反馈与交互可用性。

## Accessibility & Inclusion

- **快捷键交互**：`Ctrl/Cmd + Enter` 立即提交生成，`Esc` 退出大图预览、宽屏视图与抽屉。
- **焦点感知**：所有交互元素（含宽屏统计排序表头、时间线播放头与抽屉关闭回焦）具备清晰键盘焦点环。
- **动效减退**：严格支持系统级 `prefers-reduced-motion`，减退模式下禁用过渡位移动效。
- **色彩可读性**：正文与背景保持 ≥ 4.5:1 对比度，图表仅使用 CSS 变量配色，浅/深色主题自动适配且清晰可辨。

# 面向多人群的端到端工作流补齐与现代技术落地规划

> **状态**：Phase 1 全部收口（2026-12-08）· 对应基线 `v0.23.0`  
> **已落地提交**：`7870210`（工具扩容/配方/Skill）、`5acc47b`（流水线 AGUI/批量工坊/3D 纯 CPU 减面）、`1aeb7cb`（流水线全链路接线/批量工坊加固）、`83879d0`（人群快启芯片/Host 3D 封装）、`917cdf7`（3D 路径修复/画幅平台提示）、`ea6e928`（官网 3 篇实战文档/8 项工坊双语同步）  
> **本轮收口**：Phase 1.1 多步流水线执行器、单源算子映射与批量 ZIP、1.2 MCP 12 工具与异步 Tasks 层（含 `tasks/result`）、1.3 `POST /api/mesh3d/optimize` 路由与 3D 舞台「导出游戏资产」面板  
> **配套规划**：[`AGENT_ASSISTANT_UPGRADE_PLAN.md`](AGENT_ASSISTANT_UPGRADE_PLAN.md)（创作助手全域工具、多步流水线编排与领域 Skill 建设）

---

## 1. 背景与核心诊断

截至 `v0.23.0`，AIGC Studio 已具备 15 款开源模型、6+1 类算力（Kaggle / Colab / Vast.ai / SaladCloud / 私有 Worker / 本机 Vulkan / 商业 API）、8 项工坊工具、姿势库、LoRA 读卡器、Shot Studio 视频与实验性 3D 生成等完整底座。但从**终端用户的交付闭环**审视，仍存在三类结构性断层：

1. **单点工具齐全，端到端链路存在最后一公里断点**：例如可批量生成游戏图标，但工坊仅支持单图手工操作；可生成 3D `.glb`，但缺少面向游戏引擎的减面与朝向归一化；有抠图与打光，但未串起电商“保主体换背景”。
2. **心智偏向“从零文生图”，弱化了“带图进来改”**：外部导入图目前处于焦点隔离与左栏锁定态，电商换底、画师线稿上色、日常物体消除缺乏直达入口。
3. **配方库、MCP 与官网叙事滞后于产品能力**：`shared/recipes.js` 仅 8 条基础配方，`mcp/server.mjs` 仅暴露 7 个基础生图工具，官网展示停留在早期 7 模型 / 6 工坊工具 / 4 题材。

### 1.1 6 类人群现状与战略定位

| 目标人群 | 战略优先级 | 已有核心能力 | 关键断点 |
| :--- | :--- | :--- | :--- |
| **独立游戏开发 / 游戏美术** | **P0 核心壁垒** | 游戏 LoRA、像素对齐、序列帧切片（`atlas.json`）、无缝平铺、PBR 四通道、抠图、实验 3D | 工坊不支持批处理；3D 缺少减面/清理/归零交付；缺少角色跨动作一致性 |
| **开发者 / AI 工作流用户** | **P0 核心壁垒** | 内置 MCP Server（7 个基础工具），可接入 Claude / Cursor | 工坊、编辑、视频、3D、LoRA 配方全未暴露给 MCP；长任务缺少现代异步 Task 协议 |
| **角色设定 / 二次元画师** | **P1 重点补齐** | Anima / SDXL、LoRA 卡片库与远程流式加载、1,439 条 5 视角姿势库、L1/L3 词库 | ControlNet 仅外露姿势库（`depth`），缺 `lineart`/`scribble` 线稿上色与人脸/手部局部精修 |
| **平面设计 / 新媒体 / 电商** | **P1 重点补齐** | FLUX.2 / Qwen-Image 2.1 中文出字、扩图/重绘/2×放大、本机 VTracer 转 SVG、抠图 | 缺“保商品主体换背景 + 光影融合”一键流；缺海报分层改字（PSD）与社媒尺寸预设 |
| **短视频 / 内容创作者** | **P2 渐进完善** | Shot Studio（静图转视频、首尾帧、VLM 图转影、分镜接力拼接、Vast.ai Wan 2.2） | 缺上游脚本自动拆镜与下游配音/环境音效、口型同步 |
| **摄影 / 日常修图用户** | **P3 战略克制** | 写实文生图、`depth-fx`、`relight`（`photo-recipes` 已暂存关闸） | 仅补齐“导入图无痕消除物体”等确定性刚需，不强推全能 AI 精修废片 |

---

## 2. 现代技术方案选型与许可边界（2025–2026 基准）

本轮补齐坚持**“原生多模态模型优先于堆叠老旧插件、确定性 CPU/WASM 工具优先于重型权重、严格标注非商用许可”**三项原则：

| 赛道 | 选型方案 | 运行位置与资源 | 开源许可与商用红线 | 架构决策 |
| :--- | :--- | :--- | :--- | :--- |
| **角色一致与指令编辑** | 吃透现有 **FLUX.2 Klein** 多图参考 + **Qwen-Image 2.1 / Qwen-Image-Edit**；按需接入 **FLUX.1 Kontext** | 云端 16–24GB / 商业 API | FLUX.2 Klein 4B Apache-2.0；Kontext [dev] 权重非商用（产物可商用） | 不再引入重型 SDXL/FLUX 人脸插件（如 InfiniteYou BF16 需 ~43GB），通过工作流编排释放原生上下文编辑能力 |
| **电商保主体换背景** | **双轨制**：① 免费/本地轨：`cutout` 反向蒙版 + FLUX.2 参考换景 + 现有 `relight`；② 棚拍轨：商业 API 接入 **IC-Light v2 (`fal-ai/iclight-v2`)**（可选开源 **IC-Light v1** 兜底） | ① T4 / 本机；② fal.ai 按 MP 计费 | IC-Light v1 Apache-2.0；v2 权重非商用（API 按条款使用） | 零新增自建显存负担，复用已有 `fal.ai` 商业通道提供高质量光影融合 |
| **平面/电商智能拆图层** | **Qwen-Image-Layered**（`diffusers` 原生 `QwenImageLayeredPipeline`）+ `psd-tools` | 云端 24GB+（Colab L4 / Vast.ai） | 开源权重（按 Qwen 协议标注） | 新增工坊工具 `layer-decompose`：将成品图拆为 3–8 个独立 RGBA 图层并支持导出 `.psd`，直击改字、换底、人物背景分离 |
| **3D 游戏级交付后处理** | **PyMeshLab**（2025.07+ 支持 ARM64/GLB）+ `trimesh` 纯 CPU 管线 | 本机或云端 **CPU**（零额外显存） | 独立子进程隔离调用 | 不上重型 AI 重拓扑；在 Hunyuan3D / TRELLIS.2 输出后增加一键“游戏引擎交付打包”：清理非流形 → 目标面数减面（5K/15K/30K）→ 底面归零/朝向归一化 → GLB/OBJ/FBX |
| **导入图无痕消除** | 端侧 **LaMa ONNX**（常规快速）+ 可选云端 **ObjectClear (CVPR'26)**（含阴影/倒影消除） | LaMa 本机 CPU/WebGPU；ObjectClear 云端 GPU | LaMa Apache-2.0；ObjectClear 为非商用研究许可（NTU S-Lab 1.0） | 给导入图提供独立“物体消除”入口，与创意“局部重绘（Inpaint）”解耦，避免原位脑补杂物 |
| **短视频音画收口** | 同步音效 **MMAudio**（157M，~1s 出 8s 音效）+ 可选口型同步 **LatentSync 1.6**（~18GB 显存） | 云端 16–24GB（Vast.ai / Colab） | MMAudio 代码 MIT / **权重 CC-BY-NC 4.0**；LatentSync 仓库 Apache-2.0（核对权重条款） | 在 Shot Studio 分镜拼接出口挂载可选“一键配环境音效”，显式标记非商用许可提示 |
| **MCP 异步流水线** | 对齐 **MCP Tasks 扩展（`io.modelcontextprotocol/tasks`，2026-07-28 正式版）** | 本机 Host（`mcp/server.mjs`） | 开放协议标准 | 服务端主导返回 Task Handle（`working / input_required / completed / failed / cancelled`），支持 `tasks/get`、`tasks/update`、`tasks/cancel`，彻底解决生图与工坊批处理超时问题 |

---

## 3. 分阶段实施路线与任务清单

### Phase 1：零新权重快赢——焊死游戏美术与开发者闭环（P0）

核心目标：不引入新大模型权重，充分释放现有多通道队列、工坊工具与 MCP 的复利价值。

- [x] **1.1 工坊批量流水线（Workshop Batch Pipeline）**
  - **契约与后端**：`shared/contract.js` 新增 `WORKSHOP_PIPELINE`（`sprite-ready` / `pixel-ready` / `icon-vector` 三条预设、单源算子映射 `stepOpOfTool`、链长上限 `maxSteps=4`、批量上限沿用 `LIMITS.batch.maxItems`），Host 侧执行器为 `server/workshop-pipeline.js`（`validatePipelinePreset` / `runPipeline`），客户端封装在 `web/api/workshop.ts` 的 `runWorkshopPipeline`。链式语义：GPU 算子提交后必须等任务产出真实图片路径才能接下一步；`vectorize` 产出 SVG 文本而非新作品，因此必须是链尾。单图任一步失败只淘汰该图，不阻断同批其余图片。
  - **前端交互**：已在 `web/studio/gallery/BatchWorkshopMenu.jsx` 与 `web/studio/Gallery.jsx` 落地作品库批选托盘「批量送入工坊」菜单（单步批量抠图/转 SVG/拆 PBR/深度估计，以及多步流水线预设与批量 ZIP 打包），逐张进度、取消、单张失败隔离齐备，并通过 `web/__tests__/batch-workshop.test.tsx` 验证（2026-12-08）。
- [x] **1.2 MCP Server 能力对齐与异步 Tasks 扩展**
  - **工具扩容**：`shared/tool-specs.js`、`server/tools.js` 与 `mcp/server.mjs` 现共暴露 **12 个工具**：在既有 10 个之上新增 `imagen_mesh3d`（图生 3D，可选接一次纯 CPU 后处理）与 `imagen_pipeline`（按 `WORKSHOP_PIPELINE` 预设跑多步链，单图 HTTP 失败隔离且预算用尽即断路）；`imagen_workshop` 支持单图/批量 `cutout` / `pbr` / `depth` / `relight` / `vectorize`。`test/mcp-server.mjs` 23/23、`test/tool-specs.mjs` 5/5、`test/agent-batch.mjs` 23/23 端到端回归（2026-12-08）。剩余 `imagen_inpaint` / `imagen_video` 未接。
  - **异步协议升级**：`mcp/server.mjs` 已实现 `io.modelcontextprotocol/tasks` 语义层——`initialize` 声明 `tasks.requests.tools.call` + `list` + `cancel` 能力，长耗时工具在客户端带 `task` 参数时返回稳定 `taskId`，并提供 `tasks/get`、`tasks/result`（阻塞等待终态并返回原 `CallToolResult` 负载）、`tasks/cancel`（防后台回调覆写竞态）与 `tasks/list`；状态取值与 MCP `TaskStatusSchema` 一致，任务表有 TTL 与条数上限（契约 `MCP_TASKS`）。按协议要求，查询类工具带 `task` 参数时返回**立即完成**的任务句柄而非同步结果。
- [x] **1.3 3D 资产游戏引擎交付后处理（纯 CPU）**
  - **处理管线与 Host 服务**：`worker/mesh_postprocess.py` 纯 CPU 后处理模块与 CLI、`server/mesh3d-optimize.js` 安全子进程调用封装、`POST /api/mesh3d/optimize` 路由、离线单测 `test/worker/test_mesh_postprocess.py` 与 `test/mesh3d-optimize.mjs`（7/7，已接入 `npm run check` 的 host 组）、以及接口设计说明 `docs/plans/MESH3D_POSTPROCESS_DESIGN.md`（2026-12-08）。
  - **UI 交付**：3D 预览舞台（`web/studio/stage/Mesh3DViewer.jsx`）新增「导出游戏资产」面板：三档面数（手游 5K / 常规 15K / 高模 30K）、统一到 1 米、保留碎片开关，展示优化前后面数与减面后端，并可直接下载派生模型。
  - **落盘语义修正**：后处理产物不再写进源作品目录（那会产生「文件存在但不在 `meta.images[]`」的影子文件），改为经 `saveJobOutput` 归档为**独立派生作品**，`sourceImage` / `rootImage` 指向源模型，`meta.mesh3dOptimize` 记录完整前后对比。`/api/history` 条目的 `mesh3dOptimize` 字段透出同一份报告。
  - **解释器选择修正**：按 `AIGC_PYTHON_BIN` → 仓库 `.venv` → 系统 `PATH` 探测 `import numpy, trimesh` 并选中第一个可用的解释器；仓库 `.venv` 常存在但未装 trimesh，原先按路径硬优先级会让本机明明能跑的后处理直接失败。

### Phase 2：补齐高价值设计、电商与画师断点（P1）

核心目标：打通“带图进来改”的核心路径，补齐电商与平面设计的交付王牌。

- [x] **2.1 导入图快捷工作流入口（解耦纯修图与文生图）**
  - 保留裸导入图的左栏参数保护机制（M2.6），并在舞台动作坞上方新增 `web/studio/stage/ImportWorkflowBar.jsx`，按场景提供 4 个清晰动作：**「消除物体」**（直达局部重绘画笔）、**「保主体换背景」**（直达工坊 `cutout` 提取主体）、**「线稿/草图上色」**（自动解锁新建创作、切换支持 `lineart` 的 SDXL 模型并预载 ControlNet 线稿控制图）、**「拆分为图层」**（明示 Phase 2.3 规划占位）；通过 `web/__tests__/import-workflow-bar.test.tsx` 验证（2026-12-08）。
- [ ] **2.2 电商“保主体换背景 + 光影融合”双轨流**
  - **免费/本地轨**：编排 `cutout` 自动生成前景与反向背景蒙版 → 用户输入目标场景词（或选电商场景配方）→ 调用支持参考/重绘的模型生成融合背景 → 可选自动衔接 `relight` 调光。
  - **商业 API 棚拍轨**：在 `server/providers/` 的 `fal.ai` 适配器中接入 `fal-ai/iclight-v2`，在换背景面板内提供“商业棚拍级重打光（按 MP 计费）”开关，明确展示费用估算与非商用/API 条款提示。
- [ ] **2.3 智能拆图层导出 PSD（`layer-decompose`）**
  - 在云端 Worker 接入 `Qwen-Image-Layered`（`QwenImageLayeredPipeline`）与 `psd-tools`；在工坊新增「智能拆图层」工具，支持选择拆分层数（3–8 层）、前端独立隐藏/显隐各层预览、以及一键导出透明 PNG 组或可编辑 `.psd` 文件。
- [x] **2.4 画师控图补全与常用尺寸预设**
  - 已放开底层已就绪的 SDXL ControlNet `lineart` / `scribble` / `canny` 模式：在左栏 `web/studio/Rail.jsx` 与姿势库并列挂载轻量可折叠的「线稿 / 草图参考」卡片（`ControlSection.jsx`），并与 `PoseSection.jsx`（`depth`）按模式严格隔离，互不误亮；通过 `web/__tests__/control-section.test.tsx` 验证（2026-12-08）。
  - 已在 `web/studio/rail/FrameSection.jsx` 为 8 种画幅比例按钮补齐中英双语常用平台规格悬停提示（电商主图 `1:1`、小红书 `3:4`、短视频 `9:16`、B站/YouTube `16:9`、公众号头图 `21:9` 等，2026-12-08）。

### Phase 3：短视频音画收口、无痕消除与生态叙事同步（P2）

- [ ] **3.1 导入图无痕消除模式**
  - 优先接入端侧 **LaMa ONNX**（复用 `web/logic/localInference` 端侧 ONNX 托管体系，零显存离线秒出）；云端可选接入 **ObjectClear** 用于复杂阴影/倒影消除（界面显式标注研究/非商用许可）。
- [ ] **3.2 Shot Studio 音效收口**
  - 在云端视频 Worker 接入轻量 **MMAudio**（157M），在 Shot Studio 分镜拼接条提供「为成片配环境音效」可选步骤（标明 CC-BY-NC 4.0 非商用权重提示），并按需调研后续接入 **LatentSync** 口型同步。
- [x] **3.3 配方库与官网/帮助文档全景同步**
  - 扩充 `shared/recipes.js`：已新增 `game`（游戏与图标）分类，从 8 条扩充至 **14 条**（补齐像素道具、扁平矢量 UI 图标、等距 3D 箱庭、角色三视图、无缝材质贴图、电商商品展示场景，2026-12-08）。
  - 同步官网与帮助文档：已补齐 `site/src/data/site.ts` 中英双语 8 项工坊工具（新增 `depth-fx`、`relight` 并更新 `pbr` 引擎），新增 `case-game-batch-assets.md`、`case-mcp-agent-pipeline.md`、`case-ecommerce-product-scene.md` 三篇端到端实战文档并通过 `site/` 构建验收（2026-12-08）。

---

## 4. 验收标准与工程红线

1. **零回归门禁**：所有契约、工具规格与任务队列改动必须通过 `npm run check`、`npm run typecheck`、`npm run lint:py`、`npm run typecheck:py`；新增 MCP 工具必须补齐 `test/mcp-*.mjs` 离线回归测试。
2. **许可与费用透明**：凡涉及非商用权重（`MMAudio`、`ObjectClear`、`IC-Light v2` 等）或按量商业 API，必须在模型/工具卡与确认环节明示许可边界和计费口径，严禁静默切换计费通道。
3. **单源防漂移**：所有新工坊工具、流水线步骤与配方必须定义在 `shared/` 下，保证 Host、Web Client、内置创作助手与外部 MCP Server 消费同一份 Schema。

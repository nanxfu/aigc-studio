# 创作助手（Agent）能力升级与多步工作流编排规划

> **状态**：核心升级已落地并验收（2026-12-08）· 对应基线 `v0.23.0`  
> **已落地提交**：`7870210`、`5acc47b`、`1aeb7cb`、`83879d0`、`917cdf7`  
> **配套规划**：[`PERSONA_WORKFLOWS_AND_PIPELINE_PLAN.md`](PERSONA_WORKFLOWS_AND_PIPELINE_PLAN.md)（面向多人群的端到端工作流与现代技术落地方案）

---

## 1. 现状盘点与核心短板

AIGC Studio 的创作助手已完成 `pi-ai` + `pi-agent-core` 底座重构与单轨 AGUI 改造（`server/agent/{runtime,agui,prompt,tools,turn-context}.js`），具备 12 家 LLM 服务商、提案卡（`ui_propose_generation`）、澄清卡（`ui_ask_clarify`）、方案选项卡（`ui_offer_choices`）、探索抽卡预算护栏以及缺权重自动入队下载能力。

但结合“面向各个人群的完整工作流”目标，当前助手存在 **5 处明显短板**：

1. **工具面停留在“纯文生图 + 放大”**：`shared/tool-specs.js` 仅暴露 7 个基础工具（`imagen_generate` / `imagen_batch` / `imagen_upscale` / `imagen_recipes` / `imagen_session` / `imagen_history` / `imagen_cancel`）。助手完全无法调用**工坊 8 项工具、图生视频（Shot Studio）、图生 3D、姿势库检索、自定义 LoRA 配方查询**。
2. **有底层依赖调度，但缺多步流水线 AGUI**：`generateParameters` 虽已支持 `groupId` / `dependsOn` / `inputBinding`，但前端聊天区只能渲染单步生图确认卡，无法让用户在一张卡片里确认“先批量出图 → 自动抠图 → 转 SVG / 像素对齐”或“拆 4 个分镜 → 批量出首帧 → 逐镜转视频”。
3. **缺少工作区级资产上下文感知**：`server/agent/prompt.js` 的 Layer 2 仅注入算力、模型目录、当前舞台图与临时参考槽，助手看不到用户已保存的 **LoRA 配方（`lora-recipes`）**、**作品库集合/角色设定图**，也看不到当前图的**工坊感知标签（`meta.workshopPerception`）**。
4. **静态大 Prompt 难以承接多人群专业导演能力**：所有引导规则堆叠在 `prompt.js` 中，既消耗上下文 token，又无法在“游戏美术 / 角色设定 / 电商海报 / 短视频分镜”场景下提供针对性的专业决策流程。
5. **缺“出图后视觉自审 → 一键修补”闭环**：普通生图/加工完成后，助手不会主动针对场景痛点做质量复核（如海报文字拼写、角色手脸崩坏、像素对齐杂色），导致用户仍需人工反复试错。

---

## 2. 升级架构：四大核心支柱

### 支柱一：全域工具扩容（与 MCP 共享唯一数据源）

保持 `shared/tool-specs.js` 为内置 Agent 与外部 MCP Server 的唯一 Schema 源，按需补齐以下工具（只读检索类自动执行，GPU/计费执行类受确认护栏或探索预算约束）：

| 新增工具 | 类型 | 作用 | 适用人群 |
| :--- | :--- | :--- | :--- |
| `imagen_workshop` | 执行 | 对单张或批量 `outputs/` 图片执行工坊算子（`cutout` / `vectorize` / `pixel-snap` / `sprite-slice` / `tile` / `pbr` / `relight` / `depth-fx` / `layer-decompose`） | 游戏美术 / 平面设计 / 电商 |
| `imagen_poses` | 只读 | 按中文动作、视角（5 视角）、构图关键词检索本地姿势库索引，返回推荐 `poseId` 与深度图路径 | 角色设定 / 二次元画师 |
| `imagen_loras` | 只读 | 查询当前工作区已导入的本地 LoRA 卡片、内置风格 LoRA 与已保存的 LoRA 配方（`lora-recipes`） | 角色设定 / 游戏美术 |
| `imagen_video` | 执行 | 提交图生视频 / 首尾帧视频任务（对接 Shot Studio 队列与 VLM 动态词优化） | 短视频创作者 |
| `imagen_mesh3d` | 执行 | 提交图生 3D（`.glb`）及可选 CPU 减面交付任务 | 独立游戏 / 3D 创作 |
| `imagen_pipeline` | 执行 | 提交多阶段有向无环图（DAG）任务组（如 `generate/batch → workshop → export`），复用 `server/jobs/` 级联依赖与失败隔离 | 全人群高频交付 |

### 支柱二：多步流水线 AGUI（`ui_propose_pipeline`）

在 `server/agent/agui.js` 与 `web/studio/chat/` 新增 **流水线提案卡（Pipeline Card）**：

- **结构化展示**：以清晰的步骤条呈现每个阶段（例如 `步骤 1：FLUX.2 Klein 4B 批量生成 6 张药水图标` → `步骤 2：批量抠图（BiRefNet）` → `步骤 3：本机像素对齐（32×32）`），标注预计耗时、算力来源、是否涉及计费与非商用权重。
- **可控交互**：支持用户在确认前勾选/取消某个后处理步骤、调整张数或替换底座，点击一次「启动流水线」即按 `groupId` + `dependsOn` 依次入队，并在聊天气泡内复用现有 `job-bound` 机制实时展示每步进度与最终产物网格。
- **短视频分镜特化**：支持把一句话故事拆解为 3–6 个分镜的流水线卡，用户先审阅/编辑每镜提示词与画幅，先跑完所有首帧图确认画风一致，再一键触发逐镜转视频与拼接。

### 支柱三：项目级上下文与领域 Skill 渐进路由

1. **轻量项目上下文注入（`server/agent/prompt.js` Layer 2 扩展）**：
   - 注入当前舞台图的 `meta.workshopPerception` 摘要（如“识别为像素画 / 扁平图标，已执行：无，推荐工具：pixel-snap / vectorize”），助手开口就能给出精准的下一步加工建议。
   - 注入当前工作区的 **LoRA 配方名录（仅 id / 名称 / 底座 / 触发词摘要）** 与 **收藏集合名录**（如“主角设定集”），用户说“按主角设定集风格再画一张俯视拔剑图”时，助手可自动查配方、查姿势库并组装完整提案。
2. **领域工作流 Skill（按意图渐进加载）**：
   - 在 `server/agent/skills/` 下维护 4 份轻量领域指南（Markdown/纯数据，不常驻 System Prompt）：
     - `game-assets`：像素/序列帧/PBR/3D 资产规范（如强提示白底纯色利于抠图、像素画步长与色板约束、游戏 3D 减面档位）。
     - `character-sheet`：角色三视图、5 视角姿势库组合、LoRA 配方与触发词锁定规范。
     - `ecommerce-graphic`：中英文海报排版选模策略（Qwen-Image 2.1 vs FLUX.2）、保主体换背景与拆图层工作流、平台尺寸规范。
     - `short-video`：静图转视频的动态提示词写法（去静态形容词、强化镜头运动与物理变化）、首尾帧接力与分镜节奏控制。
   - 新增只读工具 `agent_load_skill`（或由轻量意图分类在回合前自动挂载对应 1 份领域指南），把常驻 System Prompt 维持在精简水平，同时显著提升垂直场景的专业度。

### 支柱四：视觉自审与一键修补闭环（Vision Critique Loop）

- **按需触发（不拖慢常规速度）**：当模型支持多模态视觉且处于「质检模式 / 探索模式 / 用户点击“让助手检查瑕疵”」时，复用现有 `server/agent/inspect.js` 读取产物图与 `meta.json`，针对场景执行结构化检查：
  - 海报场景：核对画面文字是否与目标文案一致；
  - 角色场景：核对肢体/手部/面部崩坏与动作是否贴合所选姿势；
  - 游戏/电商场景：核对背景是否干净、主体边缘是否完整、风格是否与参考图一致。
- **动作化收口**：检查结果不输出冗长点评，而是直接给出一张可点击的**修补提案卡**（如“局部重绘修复标题文字”、“切到 `cutout` 抹除残留白边”或“调高姿势贴合度重跑种子”）。

---

## 3. 分阶段实施清单

### Phase 1：工具面扩容与项目上下文感知（与工作流规划 Phase 1 同步）

- [x] **1.1 补齐只读资产检索工具**：在 `shared/tool-specs.js`、`server/tools.js`、`server/app.js` 与 `mcp/server.mjs` 落地 `imagen_poses`（查姿势库）、`imagen_loras`（查本地/内置 LoRA 与配方），并补齐 `test/tool-specs.mjs` / `test/mcp-server.mjs` / `test/agent-batch.mjs` 离线单测（2026-12-08）。
- [/] **1.2 接入 `imagen_workshop` 与 `imagen_pipeline`**：已完成 `imagen_workshop` 单图/批量工坊调用（支持 `cutout` / `pbr` / `depth` / `relight` / `vectorize` + `saveTo`），内置 Agent 与 `mcp/server.mjs` 共用同一份 Schema（2026-12-08）；剩余 `imagen_pipeline` 组合 DAG 提交待接续。
- [/] **1.3 扩展 `prompt.js` Layer 2 上下文**：已完成舞台图 `workshopPerception` 场景与推荐工具摘要注入（2026-12-08）；工作区 LoRA 配方摘要与集合摘要注入待接续。

### Phase 2：多步流水线 AGUI 与领域 Skill 路由

- [x] **2.1 实现 `ui_propose_pipeline` 后端与前端卡片**：已在 `server/agent/agui.js`、`server/agent/runtime.js`、`server/agent/prompt.js`、`web/studio/hooks/useChatThread.js`、`web/studio/ChatPanel.jsx` 与 `web/studio/chat/PipelineProposalCard.jsx` 打通全链路（SSE `pipeline` 事件 → 可勾选步骤确认卡 → 一键确认触发按步骤执行），并补齐 `test/agent-pipeline.mjs` 与 `web/__tests__/pipeline-card.test.tsx`（2026-12-08）。
- [x] **2.2 落地 4 份领域工作流 Skill**：已建立 `server/agent/skills/index.js`（`game-assets` / `character-sheet` / `ecommerce-graphic` / `short-video`），在 `server/agent/agui.js` 注册 `agent_load_skill` 只读工具并在 `prompt.js` Layer 1 注入极简索引（2026-12-08）。
- [ ] **2.3 接入视频与 3D 执行工具**：新增 `imagen_video` 与 `imagen_mesh3d`，支持助手从脚本拆镜到首帧生图再到转视频的半自动引导。

### Phase 3：视觉自审闭环与体验打磨

- [ ] **3.1 结构化视觉质检与一键修补卡**：在产物卡片与聊天气泡增加「助手质检」快捷触发，输出具体问题定位 + 一键修补提案（局部重绘 / 换模型 / 进工坊）。
- [x] **3.2 助手快捷启动芯片（ChatEmptyState）**：已在 `web/studio/chat/ChatEmptyState.jsx` 新增面向 4 大核心人群的场景快启芯片（像素游戏道具包 / 固定画风角色多动作 / 海报排版与商品换景 / 一句话拆短视频分镜），点击直填结构化工作流指令（2026-12-08）。

---

## 4. 关键约束与验收指标

1. **延迟与 Token 预算**：默认思考档位维持 `low`；新增 Layer 2 摘要与领域 Skill 必须设置硬字符上限，避免小上下文/本地 Ollama 模型爆窗或首字延迟显著劣化。
2. **确认护栏不可绕过**：涉及多张 GPU 生成、商业 API 计费、或耗时较长的多步流水线，除用户明确发出立即执行指令外，必须先经 `ui_propose_pipeline` / `ui_propose_generation` 确认。
3. **无 Key 降级兼容**：未配置 LLM Key 时，保持现有本地规则提案卡可用，不阻塞工作台基础创作与手动工坊批处理。
4. **双端一致与门禁**：`shared/tool-specs.js` 变更后必须通过 `npm run check`、`test/tool-specs.mjs`、`test/agent-runtime.mjs` 与 MCP 回归测试。

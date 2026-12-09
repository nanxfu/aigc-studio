# Shot Strip「从尾帧续写」交互与自解释重构方案

> **状态**：已实施（2026-12-09）。落地范围与最终形态见 [SPEC.md §5.34](../../SPEC.md) 与 [`v0.24.0` 发版说明](../../releases/v0.24.0.md)。
>
> 日期：2026-12-09  
> 背景：当前点击视频舞台底部的「镜头接力条 → 从尾帧续写」时，会出现作品栏头部突兀插入一张静态图片、舞台莫名跳进灵感瀑布流、切回原视频后看不懂界面状态等严重断层。本文档定义本次 UX/链路重构的目标、改造点与验收标准。

---

## 一、现状根因定位

1. **尾帧污染作品栏（胶片条 & 画廊）**
   - `web/studio/Stage.jsx` (`extendFromLastFrame`) → `web/studio/useStudio.ts` (`extendVideoFrame`) → `web/studio/hooks/useStudioNavigation.ts` (`importFrame({ silent: true })`) → `POST /api/import` (`server/routes/import.js`)。
   - 后端把抽出的尾帧作为普通「导入作品」落盘到 `outputs/<stamp>-import-...` 并调用 `library.loadHistory()`，导致作品栏头部凭空多出一张孤立的 PNG 图片。用户点的是「续写视频」，并不是「保存截图进作品库」。
2. **跳转后直接掉进灵感瀑布流（丢失所有续写上下文）**
   - `extendVideoFrame` 复用 `refs.animateImage(entry)`（`web/studio/hooks/useStudioReferenceActions.ts`），触发 `form.startNewDraftFromWork(...)` + `library.focusDraft()`，把舞台切至 `showNewDraft`。
   - `web/studio/useStudio.ts` 中 `draftFrom` 恒为空字符串 `''`，而 `web/studio/Stage.jsx` 判定 `showVisualInspiration` 的条件为 `!draftCard.pending && !stageJob && !draftCard.draftFrom`。
   - 结果：只要还没提交生成，**舞台直接展示 `InspirationWall`（灵感瀑布流）**，刚锁入左侧首帧槽的尾帧、刚加入底栏的 `#1` 镜头全部消失，只有一条转瞬即逝的 toast，用户完全不知道发生了什么。
3. **切回原视频舞台后缺乏自解释**
   - 用户困惑地点回原视频时，`previewWork` 会把续写草稿收起并把表单切回原视频参数；舞台底部的 `ShotStrip`（`web/studio/stage/ShotStrip.jsx`）此时只显示 `镜头接力条 1 段分镜 · 5s` + 按钮 `从尾帧续写` + 一张带 `← → 重抽 ×` 的 `#1` 缩略图。
   - 界面没有交代：① `#1` 为什么出现在这里；② 刚才抽出的尾帧和续写草稿去哪了；③ 接力条的完整工作流是什么（#1 抽尾帧 → 生成 #2 自动衔接 → 满 2 段解锁连续预览与 FFmpeg 无损拼接）。

---

## 二、设计目标（产品心智模型）

让用户**不看文档、不靠 toast**，仅凭界面就能一眼看懂整个闭环：

1. **所见即所得的续写草稿舞台**：点击「从尾帧续写」后，用户留在清晰的「续写第 N 段」工作态，而不是被踢回灵感瀑布流；舞台中央直接呈现已锁定的首帧画面与明确上下文提示。
2. **不污染主作品栏**：自动抽取的尾帧只是接力续写的参考帧素材，不作为独立作品插入胶片条/画廊头部（用户主动想存图仍走现有「截帧」入口）。
3. **接力条贯穿「原视频预览态 ↔ 续写草稿态」**：`ShotStrip` 不再只在看完原视频时孤立出现，而是作为一个持续可见的微型分镜链，清楚标出已完成片段与「编辑中的下一段草稿」，支持一步来回切换。
4. **界面自解释**：0 段、1 段、编辑中、2+ 段四种状态各有清晰的视觉提示，直接告诉用户「现在在哪一步、下一步做什么、满 2 段能做什么」。

---

## 三、具体改造方案

### 1. 后端与资产流：尾帧不进主作品列表

- **改造点**：`server/routes/import.js`、`server/output.js`（及 SQLite 历史索引/查询层，先检查 `server/db/` 与 `server/output.js` 的过滤逻辑）、`web/api/library.ts`、`web/studio/hooks/useStudioNavigation.ts`。
- **要求**：
  - `POST /api/import` 支持可选参数 `purpose: 'frame_ref'`（或 `hidden: true`），落盘后的文件仍可通过既有 `path` / `url`（`GET /outputs/...`）被前端预览、首帧槽与视频推理接口（I2V `references`）正常读取，且**不会出现在历史列表（`/api/history`）、胶片条与画廊中**。
  - 实现方式优先选最轻、无破坏性迁移的路径（例如：写入 `meta.json` 的 `hidden: true` 并在历史扫描/SQLite 列表查询中排除，或落盘至 `outputs/_frames/` 并确保文件服务放行而历史扫描忽略 `_` 前缀目录；具体以当前 `server/output.js` / `server/routes/outputs.js` / `server/db/` 约束为准，确保单测覆盖且不影响 `sourceImage` 版本树）。
  - `extendVideoFrame` 调用 `importFrame` 时传入该标记，并且**不再触发 `library.loadHistory()` 导致作品栏头部跳动**。
  - 保留独立的「截取首帧/尾帧」工具按钮行为不变（主动截帧仍可正常入库）。

### 2. 草稿舞台：锁首帧时屏蔽灵感墙，展示「首帧续写预览舞台」

- **改造点**：`web/studio/Stage.jsx`、`web/studio/hooks/useStudioReferenceActions.ts`、`web/studio/useStudio.ts`、`web/styles/stage.css`。
- **要求**：
  - 修正 `showVisualInspiration` 判定条件（`Stage.jsx`）：当视频草稿已锁入参考图/首帧（`isVideoDraft && refs.length > 0`），或草稿带有续写上下文时，**绝不展示 `InspirationWall`**。
  - 在 `showNewDraft && isVideoDraft && refs.length > 0`（覆盖「从尾帧续写」与图片舞台「转视频」）时，舞台中央渲染清晰的**首帧续写舞台**：
    - 背景/主图直接展示 `refs[0].url`（锁定的首帧画面，如同时锁了尾帧可并排或角标显示首/尾帧），带清晰标签：
      - 来自「从尾帧续写」时：顶部上下文条显示 **`续写第 {n} 段 · 首帧取自 #{n-1} 尾帧`**，并提供一个轻量的「回到 #{n-1} 预览」按钮。
      - 来自普通「转视频」时：显示 **`图生视频草稿 · 首帧已锁定`**。
    - 画面下方/底部给出极简、直接的下一步引导（例如：`在左侧输入这一段的动作与运镜描述，点击「生成」即可接在 #{n-1} 后方`），不再只靠一闪而过的 toast。
    - 保持现有 `VideoWaitingMonitor`（提交生成后的等待态）无缝衔接。

### 3. ShotStrip 跨态持久与自解释 UI

- **改造点**：`web/studio/stage/ShotStrip.jsx`、`web/studio/Stage.jsx`、`web/logic/shotStrip.js`、`web/styles/stage.css`、`web/dict/zh.js`、`web/dict/en.js`。
- **要求**：
  - **跨态可见**：当 `shotStrip.length > 0` 时，不仅在视频预览态（`isVideo`）展示 `ShotStrip`，在**视频草稿态（`showNewDraft && isVideoDraft`）**底部也继续展示 `ShotStrip`，避免跳转后接力条凭空消失。
  - **呈现「草稿中」的下一段节点**：
    - 当用户点击「从尾帧续写」进入续写草稿后，接力条末尾显示一个**高亮的「第 N 段 · 编辑中」虚拟卡片**（缩略图用已锁定的尾帧 + 虚线/主题色边框 + `草稿` 角标）。
    - 如果用户中途点回 `#1` 预览原视频，该「第 N 段 · 草稿」卡片仍保留在 `#1` 右侧；点击该草稿卡即可一键切回刚才的续写草稿（调用 `focusNewDraft()`），不再断片。
    - 提交生成后，草稿卡可显示「生成中」状态；生成完成后自动替换为正式视频分镜卡（复用现有自动追加逻辑）。
  - **各状态的界面自解释**：
    - **0 段（首次看单个视频）**：标题旁给一句极简副标题，如 `串联多段镜头并无损拼接为完整 MP4`；主按钮明确为 `从尾帧续写下一段`。
    - **1 段且未在续写草稿中**：在 `#1` 卡片右侧展示一个虚线占位槽位 **`+ 第 2 段（从尾帧续写）`**（整卡可点击，等价于点击「从尾帧续写」），并在头部元信息处用浅色提示 `满 2 段可连续预览与拼接导出`。
    - **2 段及以上**：保持并高亮「连续预览」与「拼接导出 MP4」按钮；弱化单卡上冗余的 `← →` 按钮（仅在 `list.length >= 2` 时显示调序箭头，1 段时不展示无意义的禁用箭头，减少视觉噪音）。

### 4. 中英文文案同步

- 同步更新 `web/dict/zh.js` 与 `web/dict/en.js`，保持克制、直白、无术语堆砌，不引入生硬翻译。

---

## 四、验收标准与回归检查

1. **端到端交互路径验证**：
   - 路径 A（视频续写）：打开任意已生成视频 → 点击「从尾帧续写」→
     - 作品栏（胶片条）头部**不会**突然插入静态 PNG 图片；
     - 舞台**不会**跳进灵感瀑布流，而是展示「续写第 2 段 · 首帧取自 #1 尾帧」+ 锁定尾帧预览 + 下一步引导；
     - 舞台底部仍可见 `ShotStrip`：`[#1 原视频] → [#2 草稿中]`。
   - 路径 B（来回切换不迷路）：在路径 A 中点击底栏 `#1` 或作品栏原视频回到原视频舞台 → 底栏仍清楚展示 `[#1 当前] → [#2 草稿]` → 点击 `#2 草稿` 立刻回到续写草稿态，左侧首帧与已填动作词完好保留。
   - 路径 C（图片转视频不回归）：在图片舞台点击「转视频」→ 同样不再掉进灵感瀑布流，直接展示首帧已锁定的视频草稿舞台。
   - 路径 D（主动截帧不回归）：视频播放器上点击主动「截取首帧/尾帧」→ 仍按原逻辑保存为独立图片作品进入作品栏。
   - 路径 E（满 2 段闭环）：续写生成第 2 段完成后，自动替换草稿卡进入接力条，支持连续预览、调序与 FFmpeg 无损拼接导出 MP4。
2. **代码与测试门禁**（遵循 `AGENTS.md`）：
   - 补充/更新 `test/check-shot-studio.mjs`（覆盖隐藏参考帧导入不进历史列表、ShotStrip 草稿态/1 段状态逻辑）。
   - 执行 `npm run check`（Biome lint + 契约/模型同步 + 离线单测 + `build:web`）与 `npm run typecheck` 全绿通过。

> **验收记录（2026-12-09）**：路径 A–E 已在真实 Host + 真实 Chromium 上用临时工作区副本逐条跑通（A：历史条数不变、胶片条无新增 PNG、锁帧舞台 + 上下文条 + `[#1]→[#2 草稿]`；B：回到 #1 后草稿卡仍在、一键回草稿；C：转视频不进灵感墙且不带旧草稿卡；D：主动截尾帧仍入库；E：两段经 `/api/video/concat` 无损拼接出 MP4）。`test/check-shot-studio.mjs` 增加隐藏参考帧与接力条状态用例并接入 `test/run-all.mjs` client 组；`npm run check` 16/16 通过。


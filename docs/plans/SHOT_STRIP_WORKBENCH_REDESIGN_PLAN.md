# 镜头接力工作台（Shot Strip Workbench）交互重构方案

> **状态**：已实施（2026-12-10，规范见 `docs/SPEC.md` §5.34）  
> **日期**：2026-12-10  
> **定位**：显式多镜头续写与拼接工作台（方向 B）  
> **关联前置**：`docs/archive/completed-plans/SHOT_STRIP_EXTEND_UX.md`

---

## 一、背景与现状痛点

当前 `ShotStrip.jsx` + `VideoDraftStage.jsx` + `Stage.jsx` 已打通「尾帧静默抽取（`purpose: 'frame_ref'`）→ 续写第 2 段 → 连播 → FFmpeg 无损拼接导出」的技术链路，但在真实使用中仍存在 5 个核心交互断层，导致用户点进去后不知道如何操作：

1. **入口与“当前视频”脱节**：打开任意视频时底部常驻一块空的「镜头接力条」，同时并排显示「从尾帧续写下一段」和「+ 加入接力条」；加入第 1 段后又同时出现右上角主按钮与虚线槽位两个“续写”入口，心智混乱。
2. **续写后视线与操作焦点断层**：点击「从尾帧续写」后，舞台切到静态 `VideoDraftStage` 并清空左侧提示词，但舞台内无输入/生成动作，且未自动聚焦左侧提示词框，仅靠底部小字提示“去左侧输入”。
3. **已有视频拼片路径过绕**：没有“从作品库挑选视频”的入口，用户想拼接已有的多段视频，必须在左侧作品栏与底部接力条之间反复点击切换。
4. **状态归属飘忽、切视频易串台**：`shotStrip` / `stripDraft` 存在 `Stage.jsx` 的局部 `useState` 中——切去画廊再回来会直接丢失；而浏览到无关视频 B 时，底部仍显示视频 A 的链条并把主按钮顶成「继续编辑 #2 草稿」，且单卡上的「重抽（reroll）」出片后不会替换原卡。
5. **非拼接场景的视觉噪音**：仅做单段视频抽卡时，底部常驻一整块空接力条与说明文字，占空间且干扰浏览。

---

## 二、设计目标（方向 B：显式多镜头拼接 / 续写工作台）

把「镜头接力条」从“常驻底部的一段说明书 + 几个零散按钮”重构为一个**按需展开、归属明确、支持双路径（续写 + 挑片）的轻量工作台**：

1. **默认收起，不打扰单段看片**：无活跃接力链时，视频下方只保留一条极轻的单行入口条，直接给出两个明确意图：**「从尾帧续写下一段」** 和 **「多段拼接…」**。
2. **展开即显式工作台，当前视频自动成为 `#1`**：用户不再需要先理解“加入接力条”再开始操作。
3. **单一清晰的末端扩展槽**：链条末尾的虚线扩展槽提供两个并列动作——**「从 `#N` 尾帧续写」** 与 **「+ 从作品库选片段」**（复用 `WorkPickerModal` 视频多选），彻底去掉头部重复按钮。
4. **切视频不串台**：浏览不在当前链条里的外部视频时，明确提示并提供「加入当前链」或「以此视频新建接力」。
5. **跨视图不丢失**：接力工作台状态迁入 Zustand Store，切去画廊再切回创作页仍完好保留。

---

## 三、交互与状态机设计

### 1. 两种显式形态

| 形态 | 触发条件 | 底部展示内容 |
| --- | --- | --- |
| **收起入口条（Collapsed）** | `open === false` 且无活跃草稿 | 单行轻量栏：左侧图标 + 文案 `镜头接力`；右侧 2 个按钮：**「从尾帧续写下一段」**（主按钮）与 **「多段拼接…」**（次按钮）。 |
| **展开工作台（Expanded）** | 点击「从尾帧续写下一段」或「多段拼接…」，或存在活跃接力链 | 完整分镜链工作台：头部标题/总时长 + 全局操作（连续预览、拼接导出 MP4、收起/清空） + 横向分镜链 + 末端扩展槽（或 `#N 草稿中` 卡片）。 |

### 2. 核心用户路径

- **路径 1：单段视频 → 一键续写**
  1. 在收起入口条点击「从尾帧续写下一段」。
  2. 自动展开工作台、将当前视频置为 `#1`、静默抽取尾帧（继续严格使用 `purpose: 'frame_ref'`，不入历史/作品栏）并锁入首帧槽，生成 `#2 草稿` 虚拟卡。
  3. 舞台切入 `VideoDraftStage` 展示锁定尾帧与上下文；**同时自动聚焦左侧提示词输入框**（并在舞台底部提供「聚焦动作词输入」或清晰的下一步引导 + 「回到 `#1` 预览」）。
  4. 提交生成期间，`#2` 草稿卡显示「生成中」；生成完成后自动替换为正式 `#2` 视频卡，解锁「连续预览」与「拼接导出 MP4」。

- **路径 2：已有视频 → 多段拼片**
  1. 在收起入口条点击「多段拼接…」。
  2. 自动展开工作台并将当前预览视频置为 `#1`。
  3. 点击链条末尾槽位的 **「+ 从作品库选片段」**，弹出 `WorkPickerModal`（`mediaFilter="video"`，`mode="multiple"`）。
  4. 一次勾选 1~N 段历史视频确认，按勾选顺序追加到链条末尾（已在链中的视频灰态不可重复选）。
  5. 通过卡片左右箭头（支持键盘与点击；可选 HTML5 拖拽重排）调整顺序 → 点击「连续预览」验证衔接 → 点击「拼接导出 MP4」。

- **路径 3：在工作台展开期间，浏览链外其他视频（防串台）**
  1. 工作台已展开（如链中有 `#1 A`、`#2 B`），用户点击左侧作品栏查看链外视频 `C`。
  2. 接力条顶部出现一条轻量上下文横条（Context Banner）：
     - 文案：`当前预览未在接力链中`
     - 动作 1：**「加入末尾」**（把 `C` 追加为 `#3`）
     - 动作 2：**「以此新建接力」**（清空旧链并以 `C` 作为新的 `#1`；若旧链 ≥2 段或存在未提交草稿，先给轻量确认或在同栏内提供「确认替换 / 取消」防误清）。
  3. **不再**在看链外视频时把主按钮顶成旧链的「继续编辑草稿」；若旧链有未提交草稿，草稿卡仍安静待在旧链末尾，点击它随时切回。

- **路径 4：从链条末端续写（确保不抽错尾帧）**
  - 末端扩展槽的「从 `#N` 尾帧续写」永远以**链条最后一段 `shots[shots.length - 1]`** 作为来源视频，并在文案中明确写出来源段号（如 `从 #2 尾帧续写`）。
  - 实现抽帧时：若当前主舞台 `<video>` 正好是最后一段且已就绪，直接复用该节点 seek 到尾帧；否则使用离屏 `<video>` 加载 `lastShot.url` 完成 `loadedmetadata` + `seeked` 后抽帧并释放，**杜绝把当前正在看的前序/链外视频错当成尾帧**。

- **路径 5：单卡操作精简与收起工作台**
  - **移除接力卡上的误导性 `reroll`（重抽）按钮**（此前点重抽会走全局 `reroll` 且产物不替换原卡）。单卡只保留：点击缩略图预览、左右调序（`shots.length >= 2` 时显示）、移出片段（`×`）。
  - 当链条被用户手动删到 0 段且无草稿时，自动回到收起态（或保留空工作台带「+ 从作品库选片段」+「收起」按钮，推荐：若当前正在预览某视频则自动收起回到单行入口条，避免出现死空框）。
  - 点击头部「清空并收起」（或「退出接力」）：停止连播、清空链条与草稿卡、回到收起入口条（不影响已生成的视频作品和历史记录）。

---

## 四、技术改造清单

### 1. 新增独立客户端状态 Store：`web/stores/useShotStripStore.ts`
遵循 `AGENTS.md` 状态分层规则（跨视图/组件共享客户端状态归 `web/stores/`，新文件使用 `.ts` Strict TypeScript，模块边界不使用 `any`）：
- 状态字段：
  - `open: boolean`（工作台是否展开）
  - `shots: ShotItem[]`（有序分镜列表，复用 `web/logic/shotStrip.js` 的纯函数）
  - `draft: ShotStripDraft | null`（`{ number: number; url: string; framePath: string; status: 'draft' | 'generating' }`）
  - `sequentialPlaying: boolean`
- 核心 Actions：
  - `openWithShot(entry)`：展开工作台；若 `shots` 为空则自动放入 `entry` 作为 `#1`。
  - `addShots(entries)`：批量去重追加（供 `WorkPickerModal` 多选回填与外部视频「加入末尾」使用）。
  - `replaceWithShot(entry)`：清空当前链与草稿，以 `entry` 作为新 `#1` 展开。
  - `moveShot(from, to)` / `removeShot(path)` / `setDraft(draft)` / `dismissDraft()` / `setSequentialPlaying(playing)` / `closeAndClear()`。
- 生命周期：Zustand 内存持久（切去画廊/设置再切回创作页不丢失）；当切换工作区（workspace switch）时调用 `closeAndClear()`，避免跨工作区残留失效路径。

### 2. 扩展 `web/studio/WorkPickerModal.tsx` 支持视频多选
- `WorkPickerImage` 补充可选 `duration?: number`；`WorkPickerItem` 补充可选 `tool?: string`。
- `WorkPickerModalProps` 新增：
  - `mediaFilter?: 'image' | 'video'`（默认 `'image'`，完全兼容现有图片调用方）
  - `excludeConcat?: boolean`（默认 `false`；接力选片时可传 `true` 排除已拼接汇总产物，或在卡片角标注明）
- 当 `mediaFilter === 'video'` 时：
  - 过滤函数只保留 `entry.image.mediaType === 'video'`（且当 `excludeConcat` 为 true 时排除 `entry.item?.tool === 'concat'`）；
  - 卡片缩略图改为渲染 `<video src={`${entry.image.url}#t=0.1`} muted preload="metadata" className="..." />`，并在角标展示时长（如 `5s`）与分辨率；
  - 保持现有搜索、收藏/合集筛选、分页「加载更多」、`selectedPaths` 防重复灰态与多选序号角标完全可用。

### 3. 重构 `web/studio/stage/ShotStrip.tsx`（或重写 `ShotStrip.jsx`）
- 支持 `open`（收起态 / 展开态）渲染：
  - **收起态（Collapsed）**：极简单行条，仅展示标题 + 「从尾帧续写下一段」 + 「多段拼接…」。
  - **展开态（Expanded）**：
    - **头部**：`镜头接力 · N 段 · Xs` + 右侧动作区：`连续预览 / 停止连播`（≥2 段启用）、`拼接导出 MP4`（≥2 段启用）、`退出接力`（收起并清空）。
    - **链外视频横条（External Banner）**：仅在 `!isDraftMode && currentVideoEntry && !currentInStrip` 时出现，提供「加入末尾」与「以此新建接力」。
    - **分镜链区域**：
      - 已完成分镜卡（缩略图 + `#N` + 时长 + 激活态边框；悬停/底部精简控制栏仅保留 `←` `→`（≥2 段）和 `×`，移除 `reroll`）；
      - 若存在 `draft`：末尾渲染 `#N 草稿` 虚拟卡（点击回草稿，`×` 收起草稿卡）；
      - 若无 `draft` 且 `!isDraftMode`：末尾渲染**双动作虚线扩展槽**：
        - 上/左按钮：`从 #{last} 尾帧续写`
        - 下/右按钮：`+ 从作品库选片段`
- 样式更新 `web/styles/stage.css` & `web/styles/responsive.css`：遵循 "The Monochrome Print Room" 风格，克制边框、低饱和层次、清晰焦点环，收起态高度控制在紧凑单行（约 40–44px）。

### 4. 改造 `web/studio/Stage.jsx` & `web/studio/stage/VideoDraftStage.jsx`
- `Stage.jsx` 移除局部 `shotStrip` / `stripDraft` / `sequentialPlaying` 的 `useState`，改为订阅 `useShotStripStore`。
- 封装 `captureLastFrameOfShot(shot, activeVideoNode)`：优先复用当前 `<video>`（当 `shot.path === image?.path`），否则创建离屏 `<video>` 静默加载并抽取尾帧，保证从任意预览态点击「从 `#last` 尾帧续写」都不会抽错视频。
- `Stage.jsx` 挂载 `WorkPickerModal`（`mediaFilter="video"`，`mode="multiple"`，`maxSelect={12}`，`selectedPaths={shots.map(s => s.path)}`），接入 `library.gallery` / `favorites` / `collections` / `hasMore` / `loadMore`。
- **提示词自动聚焦**：触发「从尾帧续写」进入 `VideoDraftStage` 后，派发轻量焦点请求（例如通过 `ui` / `form` 回调或自定义事件聚焦左侧提示词编辑器），并在 `VideoDraftStage` 底部提供明确的引导与一键回到上一段按钮。
- 严格保留 `purpose: 'frame_ref'` 隐藏参考帧逻辑及 `isDerivedFromFrame` 自动收编逻辑。

### 5. 文案与测试门禁
- 同步更新 `web/dict/zh.js` 与 `web/dict/en.js`，删除过时的冗余说明文案，补齐收起入口条、双动作扩展槽、链外视频提示条、视频选择器标题与空态文案。
- 更新/新增测试：
  - `web/__tests__/shot-strip-extend.test.tsx`：覆盖收起态/展开态切换、自动收编 `#1`、双动作扩展槽、链外视频横条（加入末尾 / 以此新建）、草稿态与切视频不串台、移除单卡 reroll。
  - `web/__tests__/work-picker-modal.test.tsx`：覆盖 `mediaFilter="video"` 过滤、`<video>` 缩略图渲染、`excludeConcat` 过滤与多选回填。
  - `test/check-shot-studio.mjs`：保持 `purpose: 'frame_ref'` 与纯逻辑回归全绿。
- 遵循 `AGENTS.md` 执行完整门禁：`npm run check` 与 `npm run typecheck`，并在真实浏览器验证核心 5 条端到端路径。

---

## 五、验收标准

1. **单段视频默认清爽**：打开视频时底部只显示单行收起入口条（`从尾帧续写下一段` / `多段拼接…`），无空接力大框和说明书。
2. **多段拼片零横跳**：点「多段拼接…」立即以当前视频为 `#1` 展开工作台；点末尾「+ 从作品库选片段」在弹窗里一次多选历史视频加入链条，可调序、连播并 FFmpeg 拼接导出 MP4。
3. **续写焦点不迷路**：点「从尾帧续写下一段」或末端「从 `#N` 尾帧续写」后，尾帧不污染作品栏、舞台显示 `VideoDraftStage`、左侧提示词输入框自动获得焦点、底栏持续可见 `[#1] → [#2 草稿]`。
4. **切视频不串台、切画廊不丢失**：工作台展开时看链外视频明确显示「加入末尾 / 以此新建接力」；切去画廊再切回创作页，接力条与草稿状态完整保留。
5. **抽帧来源始终准确**：即使当前预览的是 `#1` 或链外视频，点击末端「从 `#last` 尾帧续写」也能准确抽取 `#last` 的尾帧。
6. **门禁全绿**：`npm run check`、`npm run typecheck` 全部通过，且无新增 Biome/TS 告警。

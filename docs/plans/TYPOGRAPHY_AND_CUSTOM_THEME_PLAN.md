# 字体升级与自定义主题架构方案

> 状态：Phase 1（字体替换）进行中；Phase 2（自定义主题预设与有限定制）待实施
> 关联文件：`web/styles/tokens.css`、`web/main.tsx`、`web/index.html`、`web/logic/appSettings.js`、`web/studio/settings/SettingsAppSections.jsx`

---

## 一、背景与现状诊断

1. **当前字体栈痛点**
   - `web/styles/tokens.css` 的 `--ofs-font` 使用纯系统字体栈，在 Windows 10 环境下回退到 `Segoe UI` + `Microsoft YaHei`。微软雅黑在 `11px–13px` 高密度面板中存在英文基线对齐偏松、Bold 字重偏糊的问题。
   - **Token 缺失与散落**：`panel.css`、`stage.css`、`drawers.css`、`model-picker.css`、`lora-picker.css` 已引用 `var(--ofs-font-mono)` 与 `var(--ofs-mono)`，但 `tokens.css` 中尚未定义这两个变量；同时 `chat.css`、`guidance.css`、`workshop.css`、`onboarding.css` 存在硬编码的 `ui-monospace` 栈。

2. **当前主题架构**
   - 视觉体系以 `web/styles/tokens.css` 为核心（黑白灰工作室 / Monochrome Print Room），明暗由 `data-theme="light" | "dark" | "system"` 控制。
   - 主题状态耦合在三处：`web/index.html` 的首屏防闪烁内联脚本、`web/main.tsx` 的 `applyTheme()` 与 `localStorage`、以及 `web/logic/appSettings.js`（`APP_THEMES`）。

---

## 二、Phase 1：字体替换方案（本次实施）

### 1. 选型策略
采用 **本地打包西文/数字可变字体 + 优先现代中文系统回退栈**，兼顾离线可用性、零 FOUT 闪烁与包体控制（相比打包 10–15MB 全量 CJK 字体，仅增加约 500 KB）：
- **UI 正文字体**：引入 `@fontsource-variable/inter`（`Inter Variable`，覆盖 100–900 字重），并在中文字体回退栈中将 `"HarmonyOS Sans SC"`、`"MiSans"`、`"PingFang SC"` 置于 `"Microsoft YaHei"` 之前。
- **等宽字体**：引入 `@fontsource-variable/jetbrains-mono`（`JetBrains Mono Variable`），在 `tokens.css` 中正式定义 `--ofs-font-mono` 并保留 `--ofs-mono` 别名，统一所有参数读数、Seed、VRAM 指标与代码/Prompt 徽章的等宽渲染。

### 2. 落地清单
- 安装 `@fontsource-variable/inter` 与 `@fontsource-variable/jetbrains-mono`。
- 在 `web/main.tsx` 最顶部（`./styles/tokens.css` 之前）引入两个字体包的 CSS，确保 Vite 自动打包 `.woff2` 资源并离线内联/加载。
- 更新 `web/styles/tokens.css`：定义 `--ofs-font` 与 `--ofs-font-mono` / `--ofs-mono`。
- 将 `web/styles/` 中散落的硬编码 `ui-monospace, ...` 收敛到 `var(--ofs-font-mono)`。
- 同步更新 `docs/DESIGN.md` 中的字体栈说明（如适用）并通过 `npm run check` 全量校验。

---

## 三、Phase 2：自定义主题与有限定制（后续规划）

### 1. 设计原则
- **保持「出图是唯一主角」**：不开放全自由 RGB 取色器，避免用户误调导致 `--ofs-ink-2/3` 对比度失效或破坏「光桌 > 相纸 > 卡片」的明度层级。
- **明暗基底与皮肤分离**：保留 `data-theme="light" | "dark" | "system"` 控制明暗逻辑（复用 `pose-picker.css` 等深色反相规则），新增 `data-skin`（或皮肤标识）控制色调与几何圆角。

### 2. 预设皮肤矩阵（拟定 4 套）
| 皮肤 ID | 视觉意象 | 明暗基底 | 核心特征 |
| :--- | :--- | :--- | :--- |
| `studio`（默认） | 黑白灰工作室 | Light / Dark | 现有中性灰基底 + 墨黑主操作 |
| `warm-paper` | 书斋暖纸 | Light | 暖象牙纸面（`#F6F4EF`）+ 暖炭黑墨色，适合长时间文字与生图 |
| `safelight` | 暗房安全灯 | Dark | 低对比度深暖灰 + 克制暗红/琥珀强调色，夜间不刺眼 |
| `archive` | 工业档案 | Light / Dark | 冷陶瓷灰 / 深靛蓝基底，收窄圆角（`--ofs-r-lg` 降至 `4px`） |

### 3. 有限自定义维度
在 `SettingsAppSections.jsx` 外观设置中，除主题/皮肤选择外，可额外提供 2–3 个轻量级组合开关：
- **强调色点缀（Accent）**：墨黑 / 暗房红 / 钴蓝 / 森林绿（仅作用于主按钮、选中态与焦点环）。
- **圆角风格**：柔和（当前 `18px/14px/10px`） / 锐利（`4px/3px/2px`）。
- **字体风格切换（可选）**：标准无衬线（`Inter`）/ 标题衬线混排（引入 `Instrument Serif` + 衬线展示变量 `--ofs-font-display`）。

### 4. 工程前置改造项
1. **收敛硬编码色值**：清理 `stage.css`、`lora-picker.css`、`drawers.css` 等文件中残留的硬编码 hex 色值，全部映射到 `--ofs-*` 语义变量。
2. **首屏防闪烁同步**：更新 `web/index.html` 内联脚本，同时读取 `aigc-studio:theme` 与 `aigc-studio:skin`（及背景兜底色），避免非默认皮肤启动闪屏。
3. **设置与持久化**：扩展 `web/logic/appSettings.js`、Zustand `useUiStore.ts` 与 `SettingsAppSections.jsx` 预览卡片。

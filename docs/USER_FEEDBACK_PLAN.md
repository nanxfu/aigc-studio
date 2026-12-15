# 应用内用户反馈功能方案（User Feedback）

> 状态：**设计定稿 · 待实施**
> 日期：2026-12-15
> 范围：桌面端反馈入口与弹窗、本地 Host 脱敏转发路由、Cloudflare Pages Function + D1 存储与限流
> 说明：本文档仅做方案落地，暂不改动业务代码。

---

## 1. 背景与目标

### 1.1 现状缺口

- **遥测只能看「发生了什么」，看不到「用户为什么卡住」**：项目已具备匿名遥测（`server/telemetry.js` → `site/functions/api/telemetry.js` → Cloudflare D1 `events` 表），能统计错误码与耗时分布，但无法覆盖交互困惑、模型诉求、功能建议等主观反馈。
- **GitHub Issue 对普通创作者门槛过高**：桌面端面向大量非开发者用户（尤其是 Windows 创作者），注册 GitHub 账号并按模板提 Issue 的转化率极低；`LogsDrawer` 虽然已有「复制诊断信息 / 导出诊断包」，但缺少一步直达的提交出口。

### 1.2 设计原则

1. **入口克制，不打扰创作流**：放在顶栏工具区与排障上下文，不做常驻悬浮球。
2. **30 秒内完成，无需登录**：不强迫注册账号或跳出应用，同时保留 GitHub Issue 外链给习惯开源流程的用户。
3. **隐私边界透明**：默认附带脱敏后的环境与最近错误码摘要，支持展开预览并一键取消勾选；明确排除提示词、生成图片、本地路径与任何凭据。
4. **与遥测开关解耦**：关闭被动遥测后，用户**主动点击提交反馈**仍可正常使用；是否附带环境摘要完全由弹窗内的勾选框控制。
5. **零新增运维成本**：直接复用现有的 Cloudflare Pages Functions 与 D1 `TELEMETRY_DB`。

---

## 2. 入口与交互设计

### 2.1 触发入口

| 入口位置 | 形态 | 带入的默认上下文 | 阶段 |
| :--- | :--- | :--- | :--- |
| `web/studio/TopBar.jsx` 左侧工具区（`UpdateEntry` 与设置齿轮之间） | 图标按钮（`ofs-icon-btn`）+ Tooltip「反馈问题或建议」 | 当前 `view`、`provider`、`presetId` | Phase 1 |
| `web/studio/LogsDrawer.jsx` 头部/底部操作区 | 次要按钮「反馈此问题」 | 默认选中 `category = 'bug'`，附带当前 `provider`、会话状态与最近错误码 | Phase 1 |
| `web/studio/GuidanceCard.jsx` / 任务失败提示 | 轻量文本链接「反馈此问题」 | 默认选中 `category = 'bug'`，附带对应失败错误码与算力来源 | Phase 2 |

### 2.2 反馈弹窗（`web/studio/FeedbackModal.tsx`）

遵循工作台「Monochrome Print Room」视觉风格与无障碍规范（复用 `useFocusTrap`，支持 Esc / 遮罩关闭）：

1. **反馈类型（单选分段）**：`遇到问题`（`bug`）/ `功能建议`（`feature`）/ `其他`（`other`），默认 `bug` 或由入口上下文预选。
2. **描述内容（必填文本框）**：占位提示引导用户写清「做了什么、预期结果、实际现象」；非空且上限 2000 字，实时显示字数提示。
3. **联系方式（选填单行输入）**：支持填写邮箱 / 微信 / QQ 等（≤ 120 字），副文案注明「选填，仅在需要进一步定位或回复时联系你」。
4. **附带脱敏诊断信息（Checkbox，默认勾选）**：
   - 副文案明确说明：「包含应用版本、系统、当前算力来源、模型预设与最近错误码，不含提示词、图片、本地路径或密钥」。
   - 提供可折叠的「查看将发送的信息」区域，直接展示脱敏 JSON 预览，建立用户信任。
5. **底部操作栏**：
   - 左侧次要外链：`习惯用 GitHub？前往提交 Issue`（指向 `https://github.com/nanxfu/aigc-studio/issues/new`，Electron 环境走 `desktop.openExternal`）。
   - 右侧主按钮：`提交反馈`（提交中禁用并展示 loading）。
6. **提交结果反馈**：
   - 成功：关闭弹窗并弹出成功 Toast（「感谢反馈，已收到」）。
   - 失败（网络异常 / 429 限流）：**保留弹窗和用户已输入文本**，在弹窗内联显示具体原因（如「提交过于频繁，请稍后再试」或「网络不可达，可复制内容前往 GitHub 提交」）。

---

## 3. 系统架构与数据流

```text
FeedbackModal.tsx (TanStack Query useMutation)
        │  POST /api/feedback
        ▼
Local Host: server/routes/feedback.js → server/feedback.js
  - 校验入参、采集脱敏环境快照 (buildDiagnosticEnv + session snapshot)
  - 统一经 server/net.js (httpText) 继承应用/系统代理配置
  - 开发态 / 单测默认拦截，避免污染生产 D1
        │  POST https://aigc-studio-8rj.pages.dev/api/feedback
        ▼
Cloudflare Pages Function: site/functions/api/feedback.js
  - 8 KiB 体积上限 + 字段白名单清洗 + install_id 限流 (5 条/小时)
  - 写入 D1 `TELEMETRY_DB` 的 `feedback` 表
  - (可选) waitUntil 异步推送 Webhook 通知
```

### 为什么由本地 Host 转发，而不是浏览器直连 Cloudflare？

1. **代理一致性**：桌面端许多国内用户依赖系统代理或应用内代理访问外网，复用 `server/net.js` 可避免渲染进程直连超时。
2. **脱敏集中收口**：`installId`、系统版本、`buildDiagnosticEnv()`、会话状态等由 Host 侧统一按白名单组装，前端不接触底层配置路径。
3. **测试与开发态可控**：Host 层可直接识别 `AIGC_STUDIO_DEV` / `NODE_ENV=test` 或自定义 `AIGC_FEEDBACK_ENDPOINT`，便于离线单测且防止调试流量写入生产库。

---

## 4. 存储与接口契约

### 4.1 Cloudflare D1 表结构（追加至 `site/functions/schema.sql`）

```sql
CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  install_id TEXT NOT NULL,
  category TEXT NOT NULL,          -- 'bug' | 'feature' | 'other'
  message TEXT NOT NULL,
  contact TEXT NOT NULL DEFAULT '',
  app_version TEXT NOT NULL DEFAULT '',
  os TEXT NOT NULL DEFAULT '',
  lang TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT '',
  context TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'new' -- 'new' | 'triaged' | 'resolved' | 'ignored'
);

CREATE INDEX IF NOT EXISTS idx_feedback_ts ON feedback(ts);
CREATE INDEX IF NOT EXISTS idx_feedback_install_ts ON feedback(install_id, ts);
CREATE INDEX IF NOT EXISTS idx_feedback_status_ts ON feedback(status, ts);
```

上线前在 Cloudflare D1 执行迁移：

```bash
npx wrangler d1 execute aigc-studio-telemetry --remote --file=site/functions/schema.sql
```

### 4.2 Cloudflare 端点：`POST /api/feedback`（`site/functions/api/feedback.js`）

- **请求体（JSON，上限 8 KiB）**：
  ```json
  {
    "installId": "inst_xxxxxxxx",
    "category": "bug",
    "message": "切换到本地 GPU 后点击生成一直卡在准备模型",
    "contact": "user@example.com",
    "version": "0.24.0",
    "os": "win32",
    "lang": "zh",
    "context": {
      "view": "studio",
      "provider": "local-gpu",
      "presetId": "flux-schnell",
      "sessionState": "error",
      "lastErrorCode": "model_load_failed",
      "hasProxyEnv": true
    }
  }
  ```
- **服务端校验与清洗**：
  - `category` 仅允许 `bug` / `feature` / `other`。
  - `message` 去除控制字符（保留换行 `\n`）并 trim，要求长度 `1 ~ 2000`。
  - `contact` 去除控制字符，上限 `120` 字符。
  - `installId` 校验正则与 `telemetry.js` 保持一致（`/^[a-zA-Z0-9_-]{8,64}$/`）。
  - `context` 仅保留扁平标量字段（最多 16 键、序列化后 ≤ 1024 字符），复用 `FORBIDDEN_PROP_KEYS`（禁止 `prompt`、`apikey`、`token`、`path`、`workspace`、`ip`、`url` 等字段入库）。
- **防刷限流与去重**：
  - 同一 `install_id` 最近 1 小时内提交达到 **5 条** → 返回 `429` `{ ok: false, error: 'rate_limited' }`。
  - 同一 `install_id` 最近 5 分钟内存在完全相同的 `message` → 返回 `200` `{ ok: true, deduplicated: true }`，避免双击或网络重试产生重复记录。
- **降级与通知**：
  - 若 `env.TELEMETRY_DB` 未绑定，返回 `202` `{ ok: true, skipped: true }`（与 `telemetry.js` 一致）。
  - 可选环境变量 `env.FEEDBACK_WEBHOOK_URL`：写入 D1 成功后，用 `context.waitUntil(...)` 异步推送摘要卡片到飞书/Discord/Slack，Webhook 失败不影响主请求返回 `200`。

### 4.3 本地 Host 路由：`POST /api/feedback`（`server/routes/feedback.js`）

- **请求体**：
  ```json
  {
    "category": "bug",
    "message": "...",
    "contact": "",
    "includeDiagnostics": true,
    "clientContext": {
      "view": "studio",
      "presetId": "flux-schnell",
      "lastErrorCode": "model_load_failed"
    }
  }
  ```
- **Host 处理逻辑（`server/feedback.js`）**：
  - 校验 `category` 与 `message`（空文本返回 `400` `feedback_empty`，超长返回 `400` `feedback_too_long`）。
  - 若 `includeDiagnostics === true`，合并 `clientContext` 与 Host 侧脱敏快照（当前 `provider`、`session.state`、`buildDiagnosticEnv()` 的布尔开关如 `hasProxyEnv`，**不读取**日志原文、提示词与路径）。
  - 转发到 `DEFAULT_FEEDBACK_ENDPOINT`（支持环境变量 `AIGC_FEEDBACK_ENDPOINT` 覆盖），超时 `10_000 ms`。
  - 开发态（`AIGC_STUDIO_DEV=1`）未设置 `AIGC_FEEDBACK_ENDPOINT` 时不发外网，直接返回 `{ ok: true, dryRun: true }` 并在 Host 日志打印脱敏 payload，方便本地联调。
  - 透传错误语义：上游 `429` → `{ ok: false, code: 'feedback_rate_limited' }`；超时/断网 → `{ ok: false, code: 'feedback_network_error' }`。

---

## 5. 代码改动清单（遵循 `AGENTS.md` 规范）

### 5.1 云端（`site/`）

- `site/functions/schema.sql`：新增 `feedback` 表、索引与常用查询 SQL 注释（如最近 7 天未处理反馈、按类型/版本分组统计）。
- `site/functions/api/feedback.js`：实现 `handleFeedbackPost` / `onRequestPost` / `onRequestOptions`（导出纯处理函数便于 `test/feedback.mjs` 直接单测）。

### 5.2 本地 Host（`server/`）

- `server/feedback.js`：封装 `submitFeedback()`、诊断快照组装与白名单脱敏、开发态 dry-run 保护。
- `server/routes/feedback.js`：挂载 `POST /api/feedback`，并在 `server/routes/all.js` 注册。

### 5.3 前端（`web/`）

遵循 `AGENTS.md` 前端状态与 TS 规范（新文件使用 `.ts` / `.tsx`，Server state 走 TanStack Query，共享 UI state 走 `useUiStore`）：

- `web/stores/useUiStore.ts`：新增 `feedbackOpen: boolean`、`feedbackContext: FeedbackContext | null` 及 `openFeedback` / `closeFeedback` actions。
- `web/studio/hooks/useStudioUi.js`：透出 `feedbackOpen`、`feedbackContext`、`openFeedback(opener, context?)`、`closeFeedback()`（含焦点恢复）。
- `web/api.ts`：补充 `submitFeedback(payload)` 请求函数。
- `web/query/useFeedbackMutation.ts`：基于 `useMutation` + `unwrapApi` 封装提交突变，业务 `{ ok: false }` 按规范抛出 `ApiError`。
- `web/studio/FeedbackModal.tsx`：反馈弹窗组件（严格 TS、无 `any`、`useFocusTrap`、诊断摘要可折叠预览）。
- `web/studio/TopBar.jsx`：在左侧工具区新增反馈图标按钮。
- `web/studio/LogsDrawer.jsx`：在操作区新增「反馈此问题」按钮，点击后带入当前会话与错误上下文打开弹窗。
- `web/studio/Studio.tsx`：挂载 `FeedbackModal`。
- `web/studio/icons.jsx`：补充反馈图标（如 `messageSquare` / `feedback`）。
- `web/dict/zh.js` & `web/dict/en.js`：补充中英文案与错误提示。
- 样式文件：补充弹窗与诊断预览折叠区样式，适配亮/暗双主题。

---

## 6. 分阶段实施计划

### Phase 1：MVP 闭环（核心交付）

1. 完成 `site/functions/schema.sql` 与 `site/functions/api/feedback.js` 及单测。
2. 完成 `server/feedback.js`、`server/routes/feedback.js` 及单测。
3. 完成 `useUiStore`、`useFeedbackMutation.ts`、`FeedbackModal.tsx`、`TopBar` 入口、`LogsDrawer` 快捷入口与双语文案。
4. 跑通全量检查（`npm run check`、`npm run typecheck`、`site/` `npm run build`）。
5. 部署 `site/` 并在 Cloudflare D1 执行 `schema.sql`，真机端到端验证入库与 429 限流。

### Phase 2：场景触达与运营闭环（按需跟进）

1. 在 `GuidanceCard.jsx` 与常见任务失败态增加「反馈此问题」快捷入口，自动带入失败 `errorCode`。
2. 配置 `FEEDBACK_WEBHOOK_URL`（飞书 / Discord / Telegram），实现新反馈实时提醒。
3. 视反馈量增加轻量排查脚本或 D1 状态流转查询（`new` → `triaged` → `resolved`）。

---

## 7. 测试与验收清单

- [ ] **云端单测（`test/feedback.mjs`）**：
  - 正常写入 `feedback` 表并返回 `200`；
  - 非法 `category`、空 `message`、超 8 KiB 请求体返回 `400` / `413`；
  - `context` 中的敏感键（`prompt`、`apikey`、`path` 等）被彻底剥离；
  - 同一 `install_id` 1 小时超 5 次返回 `429`；5 分钟内重复正文命中去重；
  - 未绑定 `TELEMETRY_DB` 时静默返回 `202`。
- [ ] **Host 单测（`test/feedback.mjs`）**：
  - `telemetryEnabled: false` 时主动反馈仍可正常提交；
  - `includeDiagnostics: false` 时不附带环境与会话上下文；
  - `AIGC_STUDIO_DEV=1` 且无自定义 endpoint 时走 dry-run 不发外网；
  - 上游 `429` 与网络超时正确映射为结构化错误码。
- [ ] **前端单测（`web/__tests__/feedback-modal.test.tsx`）**：
  - 从 `TopBar` 与 `LogsDrawer` 打开弹窗、Esc 关闭、焦点回归；
  - 空文本禁止提交；展开诊断预览可见脱敏 JSON；取消勾选后请求中 `includeDiagnostics: false`；
  - 提交成功触发 Toast 并关闭弹窗；失败（429 / 网络错）保留输入内容并展示错误提示。
- [ ] **仓库门禁**：
  - 根目录 `npm run check` 与 `npm run typecheck` 全部通过；
  - `site/` 目录 `npm run build` 通过；
  - 生产 D1 建表后完成 1 次真实提交验证并清理测试记录。

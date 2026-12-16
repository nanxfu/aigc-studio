# Civitai 社区一键配置 LoRA 与模型实施方案

> 状态：Draft（待执行）  
> 目标范围：打通「Civitai 发现 / 链接粘贴 → 元数据与底模校验 → 自动带入触发词与权重 → 本机断点续传落盘 / 云端算力直连」一键配置闭环，并补齐 Civitai 下载限流、鉴权与 `.red` 双域容错。

---

## 1. 背景与现状盘点

AIGC Studio 定位为「本地优先（Local-First）+ 可插拔算力」的桌面端创作工作台。代码库中已具备大部分 Civitai 基础设施，但尚未串成稳定的一键配置体验：

| 能力域 | 已有实现 | 当前缺口 |
| :--- | :--- | :--- |
| 灵感流聚合 | `server/inspirations.js` 已接入 Civitai Public REST API，支持 `civitai.com`（SFW）与 `civitai.red`（NSFW `browsingLevel=28`）双域分流与缓存 | 返回给前端的 `normalizeCivitaiItem` 未透出作品关联的 LoRA / 模型版本引用（`meta.civitaiResources` / `modelVersions`），用户看到喜欢的图无法「一键同款配置」 |
| URL 解析与读卡 | `server/local-gpu/lora-reader.js` 的 `inspectLoraUrl()` 已支持 Civitai URL，通过 `civitaiVersionToCard()` 提取触发词、底模家族（`family`）、`downloadUrl`、`sha256`、`weightRange` | 1. 仅请求 `civitai.com/api/v1`，遇到仅在 `.red` 域可见的条目或需鉴权资源时未带用户 Key 或回退 `.red`<br>2. `sha256` 未透传给 `importFromUrl()` / `prepareLocalLora()` 用于断点续传 |
| 本机下载与校验 | `server/local-gpu/loras.js` + `server/net-stream.js` 已支持流式写盘、Range 断点续传（`httpStream`）、`headerResolver`（防重定向透传鉴权头）、`assertSafetensorsLora()` 文件头校验 | 1. `ALLOWED_DOWNLOAD_HOSTS` 缺少 `civitai.red`<br>2. 无内置校验和时 `prepareLocalLora` 强制 `resume: false` 并删除 `.part`，大文件掉速断连只能从头重下<br>3. 本机仅注入 `hfToken`，未读取与透传用户配置的 `civitaiApiKey`<br>4. 缺乏针对 Cloudflare/R2 429 限流与下载页面返回 HTML 登录页的明确错误提示 |
| Worker 云端下载 | `worker/inference/loaders/diffusers.py`、`worker/inference/video_wan22.py` 已读取 `CIVITAI_API_KEY`；`worker/transport/validator.py` 校验白名单域名 | `_ALLOWED_LORA_HOSTS` 与 `VIDEO_ALLOWED_LORA_HOSTS` 缺少 `civitai.red` |
| 用户凭证配置 | `server/app-config/state.js`、`server/defaults.js`、`server/app-runtime.js` 已管理 `hfToken` | 尚未提供 `civitaiApiKey` 的配置项、脱敏状态字段及设置页 UI |

---

## 2. 核心设计原则与边界

1. **安全与合规边界**：
   - 严禁在客户端或服务端内置任何公共 Civitai API Key（违反官方规范且易触发全局 429 连坐）。
   - Civitai API Key 为**用户可选配置**；公开模型默认无 Key 直连，仅在遇到 `401/403`（作者开启需登录下载或 Early Access）时引导用户在设置中填入自己的 Key。
   - 任何向 Civitai 发送请求或下载权重时，**必须使用 `headerResolver`**：仅对 `civitai.com` / `civitai.red` 域名附加 `Authorization: Bearer <key>`，重定向到 Cloudflare R2 / S3 预签名地址后**绝不透传 `Authorization` 头**（防止 S3/R2 签名校验报错 `400/403`）。
2. **抗限速与下载韧性**：
   - Civitai 无固定硬性限速，但存在 Cloudflare 边缘 429 防护、高峰期带宽拥堵及大文件（>4GB）连接掉速问题。
   - 下载 Civitai 资源时**限制单文件并发分片数**（避免触发 Cloudflare 反爬风控），启用 `net-stream.js` 的 `stallTimeoutMs` 停滞检测与指数退避重试，并在拿到 Civitai API 返回的 `hashes.SHA256` 后安全开启 Range 断点续传。
   - 严格校验响应 `Content-Type`（拦截 `text/html` 登录页/风控页）与 `.safetensors` 文件头，防止把错误页当模型落盘。
3. **分期推进，严控兼容性风险**：
   - **Phase 1（优先落地）**：LoRA 一键配置全闭环（粘贴链接 / 灵感流一键同款 + 本机断点续传 + `civitaiApiKey` + `.red` 域支持）。
   - **Phase 2（后续扩展）**：白名单架构底座 Checkpoint（优先 SDXL / Illustrious / Pony 系）一键下载与注册。

---

## 3. Phase 1：LoRA 一键配置与下载韧性改造（可执行任务清单）

### Step 1：用户 `civitaiApiKey` 配置与透传链路

1. **状态与默认值**：
   - 在 `server/defaults.js` 新增 `civitaiApiKey: null`。
   - 在 `server/app-config/state.js` 持久化字段列表新增 `'civitaiApiKey'`。
   - 在 `server/feedback.js` 脱敏关键词列表补充 `'civitaiapikey'` / `'civitai_api_key'`，并在 `server/diagnostics.js` 增加 `hasCivitaiApiKey` 布尔标记（绝不输出明文）。
   - 在 `server/app-runtime.js` 暴露 `getCivitaiApiKey: () => settings?.current?.()?.civitaiApiKey ?? config.civitaiApiKey`，并在运行态快照中暴露 `civitaiApiKeyConfigured: Boolean(...)`。
2. **路由与设置 UI**：
   - 核对设置保存路由（`server/routes/` 下 `settings` / `config` 相关路由）允许读写 `civitaiApiKey`（参照 `hfToken` 的掩码与保存方式）。
   - 在前端设置抽屉（`SettingsDrawer`）Hugging Face Token 下方增加 **Civitai API Key** 输入框（密码掩码态 + 已配置状态指示 + 获取链接 `https://civitai.com/user/account`）。
   - 同步更新 `web/dict/zh.js`、`web/dict/en.js` 文案。
3. **云端 Worker 透传**：
   - 当任务派发至云端 Worker（Vast.ai / SaladCloud / Private Worker / 智星云）且作业包含 Civitai URL LoRA 时，由任务派发层按当前 `hfToken` 透传机制将用户 `civitaiApiKey` 注入 Worker 请求上下文或环境变量（需遵循 E2EE/脱敏日志规范，不在日志打印 Key）。

### Step 2：`.red` 双域支持与白名单对齐

1. **Host 白名单统一**：
   - `server/local-gpu/loras.js`：`ALLOWED_DOWNLOAD_HOSTS` 增加 `'civitai.red'`。
   - `worker/inference/loaders/diffusers.py`：`_ALLOWED_LORA_HOSTS` 增加 `"civitai.red"`，鉴权判断同时匹配 `"civitai.com"` 和 `"civitai.red"`。
   - `worker/inference/video_wan22.py`：鉴权判断同时匹配 `"civitai.com"` 和 `"civitai.red"`。
   - `worker/transport/validator.py`：`VIDEO_ALLOWED_LORA_HOSTS` 增加 `"civitai.red"`。
2. **URL 解析与元数据回源**：
   - `server/local-gpu/lora-reader.js`：
     - `parseLoraUrl()` 同时识别 `https://civitai.com/...` 与 `https://civitai.red/...`（保留原始 origin 或支持主站/镜像互转）。
     - `inspectLoraUrl(rawUrl, options)` 支持接收 `options.civitaiApiKey`；当某条链接在 `civitai.com` 返回 404/403 时，若原链接为 `.red` 或配置了 NSFW 权限，自动使用对应域名的 `/api/v1/...` 端点重试一次，并附带 `Authorization: Bearer <civitaiApiKey>`。

### Step 3：SHA-256 断点续传与防限速下载策略

1. **引入 `headerResolver` 防止 R2/S3 鉴权泄漏**：
   - 在 `server/local-gpu/loras.js` 中参照 `server/local-gpu/assets.js` 实现 `loraAuthHeaderFor(url, { hfToken, civitaiApiKey })`：
     - `huggingface.co` / `hf-mirror.com` → `Bearer ${hfToken}`
     - `civitai.com` / `civitai.red` → `Bearer ${civitaiApiKey}`
     - 其他域名（包括 `*.r2.cloudflarestorage.com`、`*.amazonaws.com` 等重定向目标）→ `{}`（空对象）。
   - 将 `headerResolver` 传入 `httpStream` 调用中。
2. **利用 API 元数据解锁安全断点续传**：
   - `inspectLoraUrl()` 与 `importFromUrl()` 打通 `sha256` 与 `fileBytes`（从 Civitai `modelVersions[].files[]` 的 `hashes.SHA256` 与 `sizeKB * 1024` 获取；注意：`sizeKB` 为浮点估算值，最终以实际下载字节 + `SHA256` 校验为准）。
   - 在 `prepareLocalLora()` 中：若调用方传入了有效的 `expectedSha256`（64 位 hex），即使不是内置 `STYLE_LORAS`，也允许开启 `resume: true` 复用 `.part` 文件；落盘前必须通过完整 SHA-256 校验，不匹配则删除 `.part` 并报错。
3. **限流、HTML 拦截与友好报错**：
   - 在 `server/net-stream.js` 或 `loras.js` 针对 Civitai 下载域限制并发（单文件禁用高并发分片或将 `maxConnections` 压低至 1–2），避免触发 Cloudflare bot 限流。
   - 若响应状态码为 `429`，解析 `Retry-After` 响应头，向前端抛出明确提示（例如：`Civitai 请求过于频繁，请等待 N 秒后重试`）。
   - 若响应状态码为 `401` / `403` 或响应 `Content-Type` 包含 `text/html`，立即中止流写入并提示具体原因：
     - 未配置 Key → `该模型需要 Civitai 登录鉴权，请在设置中填入 Civitai API Key 后重试`；
     - 已配置 Key 仍 `403` → `该模型可能处于 Early Access（需支持者会员）或受访问限制，当前 API Key 无权下载`。

### Step 4：前端「灵感流一键同款」与 LoRA 面板无缝配置

1. **灵感流透出资源元数据（`server/inspirations.js`）**：
   - 在 `normalizeCivitaiItem()` 中解析 `raw.meta?.civitaiResources`（以及 `raw.meta?.hashes` / `raw.meta?.Model` 等常见字段），提取结构化 `resources` 数组（每项含 `type`、`modelVersionId`、`modelName`、`weight`、`baseModel`、`triggers`）。
   - 严格过滤非合法类型或损坏数据，保持既有 SFW/NSFW 分级隔离逻辑不变。
2. **前端一键配置交互（`web/`）**：
   - 遵循 `AGENTS.md` 状态规范：所有 API 调用经 `web/api/` + `web/query/`（`useMutation` + `unwrapApi`），不在组件内手写 `fetch` 与 `loading` 状态。
   - **灵感详情弹窗 / 卡片操作**：当灵感条目包含可识别的 Civitai LoRA 资源时，提供「应用同款 LoRA」按钮：
     1. 自动调用 `inspectLoraUrl` 拉取能力卡并校验是否与当前选中生图模型的 `family` 兼容（不兼容则给出明确底座提示与切换建议，不静默失败）；
     2. 确认兼容后自动保存到本地 LoRA 卡片库（`saveCard`），在生图表单选中该 LoRA 并填入推荐权重（`weight`）与锁定触发词（`triggers`，遵守「原词锁定」红线）；
     3. 若当前处于本机 GPU 模式且尚未下载权重，自动触发或提示一键「下载到本机」，复用现有进度条与 `cancelDownload` 能力。
   - **风格面板粘贴链接**：复用现有 `StyleSection` 的 URL 导入入口，确保在弹出 `401/403` 鉴权错误时提供一键跳转设置页填写 `civitaiApiKey` 的快捷入口。

---

## 4. Phase 2（后续规划，不在本次代码改动范围）

在 Phase 1 跑通且稳定后，再按以下边界开放底座 Checkpoint 一键配置：
- **架构白名单限制**：仅允许可由现有 `sd-server` / `diffusers` 管线直接加载的标准化架构（优先 `SDXL 1.0`、`Pony`、`Illustrious`、`NoobAI` 等单文件 `.safetensors` 权重），拒绝未适配的多组件或自定义管线模型。
- **独立存储与磁盘预算检查**：Checkpoint 体积 6–12 GB，需写入 `local-models` 统一目录并配合 `disk-budget` 剩余空间前置检查与强制 SHA-256 校验。
- **元数据校验**：下载前通过 Civitai API `files[].pickleScanResult === 'Success'` 与 `virusScanResult === 'Success'` 做安全前置过滤，仅允许 `SafeTensor` 格式。

---

## 5. 验证与回归要求

Coding Agent 完成 Phase 1 改动后，必须执行并全部通过以下离线与构建门禁：

1. **新增 / 补充单元测试（全离线 mock `fetchImpl` / `download`，严禁测试联网请求真实 Civitai）**：
   - `test/`（Host 侧）：
     - `inspectLoraUrl` 对 `civitai.com` 与 `civitai.red` 的 URL 解析、API Key 注入、`401/403/429` 错误映射；
     - `loras.js` 的 `headerResolver` 行为（Civitai 域名带 Bearer，重定向后的 R2/S3 域名不带 `Authorization`）；
     - 带 `expectedSha256` 的远端 LoRA 允许 `resume: true` 且校验失败时自动清理 `.part`；
     - `inspirations.js` 的 `normalizeCivitaiItem` 正确提取 `civitaiResources`。
   - `web/__tests__/`（Client 侧）：
     - 设置页 `civitaiApiKey` 状态展示与保存；
     - 灵感流 / 风格面板触发 `401/403` 鉴权引导与一键应用 LoRA 表单联动。
2. **仓库标准门禁**（仓库根目录执行）：
   ```bash
   npm run check
   npm run typecheck
   ```
   若修改了 `worker/*.py`，额外执行：
   ```bash
   npm run lint:py
   npm run typecheck:py
   ```

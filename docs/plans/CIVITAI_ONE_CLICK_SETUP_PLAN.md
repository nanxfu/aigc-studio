# Civitai 社区一键配置 LoRA 与模型实施方案

> 状态：Phase 1 与 Phase 2 均已交付并完成运行路径与边界收口  
> 目标范围：
> - **Phase 1（已完成）**：打通「Civitai 发现 / 链接粘贴 → 元数据与底模校验 → 自动带入触发词与权重 → 本机断点续传落盘 / 云端算力直连」LoRA 一键配置闭环，并补齐 Civitai 下载限流、鉴权与 `.red` 双域容错。
> - **Phase 2（已完成并收口）**：打通「多源自定义底模（Image + Video）统一语义与架构原型 → Civitai / `.red` / HuggingFace / `hf-mirror` / ModelScope 远程读卡与断点下载 / 本地磁盘原地零拷贝引用 → `ModelCardPicker` 直接展示、灵感墙与 LoRA 冲突弹窗跨面板联动及诚实算力边界执行」。  
> **当前已验证的云端边界**：远程 `sdxl` `.safetensors` 支持本机与云端 Worker 直连；`wan22` 云端单文件 `custom_backbone_url` 走 Rapid-AllInOne 路线（双专家模式需分别提供 `high_noise` / `low_noise` 覆盖）；`sdxl` `.gguf` 以及 `flux2` / `z-image` / `chroma` / `qwen` 自定义单文件底模目前仅限 `local-gpu`（云端 Loader 入口 fail-closed 报错，不静默回退默认底座）。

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

## 4. Phase 2：多源自定义底模管理、注册与统一执行（可执行实施方案）

在 Phase 1 跑通且稳定后，按已确认的三大产品语义决策落地自定义底模闭环：
1. **统一覆盖生图 + 视频主干**：同一套自定义模型语义同时覆盖生图架构（`sdxl` 含 Illustrious/Pony/NoobAI、`flux2`、`z-image`、`chroma`、`qwen`）与视频主干（`wan22` 等）。
2. **本地大文件原地零拷贝引用**：本机磁盘已有的 `.safetensors` / `.gguf` 文件默认采用**原地路径引用（`storageMode: 'reference'`）**，不向 `localModels` 目录做 6–24GB 拷贝；仅远程来源（Civitai / HuggingFace / `hf-mirror` / ModelScope）下载到统一托管目录（`storageMode: 'managed'`）。
3. **ModelCardPicker 直接出现**：已注册的自定义底模直接出现在顶栏 `ModelCardPicker` 的「自定义 / Custom」分组中，展示来源、架构徽标与本机就绪/需下载/引用状态，并可一键切换使用。

### Step 1：契约、原型目录与统一 Preset 解析（`shared/` + `docs/SPEC.md`）

1. **架构原型目录（`shared/custom-models.js`）**：
   - 定义 `CUSTOM_MODEL_ARCHETYPES`（`sdxl`、`flux2`、`z-image`、`chroma`、`qwen`、`wan22`），每个原型声明：
     - `id`、`label`、`family`、`mediaType`（`image` / `video`）、`loraFamily`；
     - 默认采样边界与能力（`sizeRange`、`steps`、`cfg`、`defaultSampler`、`capabilities`）；
     - 推理管线模板（`pipeline.loader`、`video.backend`）与 `sd-server` 所需共享组件引用（从 `models/_shared/sd-cpp.json` 复用 `sdxl-vae-fp16-fix-235745af`、`flux2-vae-ca70d220`、`qwen3-4b-q4_k_m-f6f85177` 等，避免重复下载 VAE / Text Encoder）。
   - 定义 `normalizeCustomModelCard()`、`customModelPresetIdOf(id)`（`custom:<id>`）、`isCustomModelPresetId(id)`、`customModelToPreset(card)`：将自定义模型卡片无损投影为与内置 `PRESETS` 完全同构的 Preset 对象。
   - 定义 `parseBaseModelUrl(rawUrl)`：识别 `civitai.com`、`civitai.red`、`huggingface.co`、`hf-mirror.com`、`modelscope.cn` 的底模页面或直链。
2. **动态 Preset 解析（`shared/models.js`）**：
   - 仿照 `cloudPresetById(id)` 机制，增加 `registerCustomPresetResolver(fn)` 与 `customPresetById(id)`；Host 侧在运行时注册自定义模型存储查询器，前端通过 `state.presets` 与本地自定义模型列表合并查询，保证 `presetById('custom:...')` 在队列、校验器、调度器、Agent 与 UI 中行为一致。
3. **API 契约与错误码（`shared/contract.js` + `docs/SPEC.md`）**：
   - 新增路由：`customModelsList` (`GET /api/custom-models`)、`customModelsInspect` (`POST /api/custom-models/inspect`)、`customModelsSave` (`POST /api/custom-models`)、`customModelsDelete` (`POST /api/custom-models/delete`)、`customModelsDownload` (`POST /api/custom-models/download`)、`customModelsDownloadCancel` (`POST /api/custom-models/download/cancel`)。
   - 新增/复用错误码：`unsafe_model_format`（拒绝 `.ckpt`/`.pt` 等不安全 pickle 格式）、`invalid_model_type`（拒绝 Civitai 非 `Checkpoint` 资源如 LoRA）、`unsupported_architecture`（区分 `FLUX.1` / `FLUX.2`，拦截 `FLUX.1` / `SD 1.5` / `SD 3.5` 等未接入架构）、`model_scan_failed`（Civitai 病毒/pickle 扫描未通过）、`model_file_missing`（原地引用路径失效）、`sha256_mismatch`（下载校验失败并清理临时 `.part`）。

### Step 2：多源读卡器与安全前置校验（`server/local-gpu/model-reader.js`）

1. **Civitai（`.com` & `.red`）**：
   - 拉取 `/api/v1/model-versions/:id`（支持用户 `civitaiApiKey` 与 `.red` 回退）。
   - 安全门禁：校验 `model.type === 'Checkpoint'`（拦截 LoRA 等非底模资源）；仅放行 `SafeTensor` / `GGUF`（拒绝 `.ckpt`/`.pt`）；若 API 返回 `pickleScanResult` / `virusScanResult`，必须均为 `'Success'`，否则抛出 `model_scan_failed`。
   - 从 `baseModel` 严格分类架构原型（`classifyBaseModelFamily()`）：`Illustrious` / `Pony` / `NoobAI` / `SDXL*` → `sdxl`；`Flux.2*` → `flux2`；`Z-Image*` → `z-image`；`Chroma*` → `chroma`；`Qwen*` → `qwen`；`Wan*2.2*` → `wan22`；明确拦截 `Flux.1*` 及未接入架构（`SD 1.5` / `SD 3.5` 等），不再静默兜底为 `sdxl` / `flux2`。
   - `.com` / `.red` 双域在 `404` / `403` 时均执行回退重试，兜底 `downloadUrl` 使用实际命中的 origin；提取 `sha256`、`sizeBytes`、`downloadUrl`、`trainedWords`、`previewUrl`。
2. **HuggingFace / `hf-mirror.com` / ModelScope**：
   - 支持单文件直链（`.../blob|resolve/<rev>/<file>.safetensors|.gguf`）或仓库主页 URL（自动枚举仓库内 `.safetensors`/`.gguf` 权重列表供选择）。
   - 通过 HTTP `Range: bytes=0-65535` 零整包下载读取 `.safetensors` JSON Header 或 GGUF Header，推断架构、张量精度与文件总大小（`Content-Range`）。
3. **本地磁盘文件原地读卡（`inspectLocalModelFile(filePath)`）**：
   - 校验绝对路径存在性与扩展名（仅 `.safetensors` / `.gguf`，拒绝 `.ckpt`/`.pt`）。
   - 直接读取本地文件头部元数据（`readSafetensorsHeaderFromFile` / `readGgufHeaderFromFile`）推断架构原型与文件字节数；不拷贝文件，直接生成 `storageMode: 'reference'` 预览卡。

### Step 3：自定义模型存储、共享组件复用、断点下载与算力调度（`server/`）

1. **持久化存储（`server/local-gpu/custom-models.js`）**：
   - 持久化至 `<appConfig.root>/custom-models.json`（`writeFileAtomic` 原子写入）。
   - 记录管理：`list()`、`get(id)`、`save(card)`、`remove(id, { deleteFiles })`（`reference` 模式删除卡片**绝不删除用户原磁盘文件**；`managed` 模式按需清理托管目录与 `.part` 残留）。
2. **断点下载与磁盘预算（`custom-models.js`）**：
   - 下载目录：`<localModelsDir>/custom-models/<id>/<filename>`。
   - 前置校验：`statfs` 检查剩余空间是否满足 `sizeBytes + 512MB` 安全余量；使用 `httpStream` + `headerResolver`（严禁对 R2/S3 重定向透传 `Authorization`）、`rejectHtml: true`、`resume: Boolean(sha256)`、`sha256` 落盘校验、以及 `401/403/429` 语义化错误映射。
3. **本机 GPU 执行适配（`server/local-gpu/config.js` & `setup.js`）**：
   - `resolveLocalGpuModel(config, 'custom:<id>')`：直接解析原地引用 `localPath` 或已下载的托管文件路径，并按原型 `sharedDeps` 从 `models/_shared/sd-cpp.json` 解析公共 VAE / Text Encoder / LLM 路径（已在 `localModelsDir` 中存在的共享组件零重复下载）。
   - `setup.js`：`isLocalGpuModelReady` 与 `ensure` 支持 `custom:<id>`，缺失共享组件时按需补齐共享组件、缺失托管底模时拉起断点下载。
4. **远端算力与队列联动（`server/jobs/dispatcher.js`、`server/app-runtime.js`）**：
   - `app-runtime.js` 将自定义模型通过 `customModelToPreset()` 注入 `statePayload().presets`（保持 `custom:<id>` 前缀与 `isCustom: true` 元数据），并向 `shared/models.js` 注册解析器。
   - `dispatcher.js` 向云端 Worker 下发 `custom:<id>` 任务时，附带 `pipeline.singleFileUrl`（或视频 `video.customBackboneUrl`）及脱敏透传的用户 `civitaiApiKey` / `hfToken`。

### Step 4：云端 Worker 单文件 / GGUF 远程直连（`worker/`）

1. **`worker/transport/validator.py`**：
   - 白名单校验 `pipeline.singleFileUrl` 与 `video.customBackboneUrl`：仅允许 `https://` 且 Host 在 `civitai.com`、`civitai.red`、`huggingface.co`、`hf-mirror.com`、`modelscope.cn` 内，路径扩展名必须为 `.safetensors` 或 `.gguf`。
2. **`worker/inference/loaders/diffusers.py` & `worker/inference/video_wan22.py`**：
   - 使用自定义 `_StripAuthOnCrossHostRedirect` + `add_unredirected_header` 在跨站重定向到 R2/S3/CDN 时剥离 `Authorization` / `Cookie`；拒绝 `text/html` / `application/json` / `text/plain` 响应（`video_wan22.py` 分片下载命中非权重响应立即终止，不做无意义退避重试）；落盘前与缓存命中时复核 SafeTensors / GGUF 文件头；Civitai 下载强制单并发。
   - `SdxlLoader` 仅支持远程 `.safetensors` 单文件（拒绝 `.gguf` 与 `nativeInpaint`）；其余生图 Loader 对非空 `singleFileUrl` 执行 fail-closed 报错；`video_wan22.py` 的 Rapid-AllInOne 路线消费 `custom_backbone_url`，双专家模式在缺少 `high_noise`/`low_noise` 时明确抛错。

### Step 5：前端 `ModelCardPicker` 直接展示、注册弹窗与跨面板联动（`web/`）

1. **API & Query 层（`web/api/customModels.ts`、`web/query/useCustomModelsQueries.ts`）**：
   - 遵循 `AGENTS.md` 状态规范，封装 `fetchCustomModels`、`inspectCustomModel`、`saveCustomModel`、`deleteCustomModel`、`downloadCustomModel`、`cancelCustomModelDownload` 及对应 TanStack Query hooks。
2. **`ModelCardPicker` 直接出现与快捷入口（`web/studio/ModelCardPicker.jsx`、`modelPickerLogic.js`）**：
   - 在模型选择卡中直接渲染「自定义模型 / Custom Models」分区，展示每个已注册自定义底模卡片（支持生图与视频筛选联动），清晰标识 `原地引用` / `已下载` / `需下载` / `仅云端` / `文件缺失` 状态，并提供下载、取消、删除及「+ 添加自定义模型」入口。
3. **注册弹窗（`web/studio/modelPicker/CustomModelModal.jsx`）**：
   - 支持「在线链接导入（Civitai / HuggingFace / ModelScope）」与「本地磁盘文件引用（原地零拷贝）」双标签流：自动识别架构原型并允许用户微调确认、展示安全扫描与文件大小、支持一键保存并在本机模式下立即触发下载。
4. **跨面板联动与匹配语义**：
   - `InspirationWall.jsx` & `web/logic/inspiration.js`：遇到含 `Checkpoint` 资源的灵感图时支持「注册并应用底模」（带入链接自动解析并提示下载/切换）；按 `exact_custom > subtype_custom > arch_builtin > style_fallback` 四级匹配自定义底模与内置底座（`Pony` / `Illustrious` / `NoobAI` 对齐 SDXL 架构不再在 SFW 下误归类为 `Anima` 同架构），注册并切到自定义底模后再点「带入创作」保持不覆盖回退，跨架构兜底提前警示 LoRA 兼容性，应用同款 LoRA 时同步切至匹配底模。
   - `StyleSection.jsx` / `LoraPickerModal.jsx`：当 LoRA 与当前底模不兼容时，按算力可用性与本地就绪优先推荐切换至已注册的兼容自定义底模或内置底座，并支持快速跳转添加对应架构自定义底模。
   - 同步补全 `web/dict/zh.js` 与 `web/dict/en.js` 国际化文案。

---

## 5. 验证与回归要求

Coding Agent 完成每个阶段改动后，必须执行并全部通过以下离线与构建门禁：

1. **新增 / 补充单元测试（全离线 mock `fetchImpl` / `download` / 临时测试文件，严禁测试联网请求真实 Civitai / HF / ModelScope）**：
   - `test/`（Host 侧）：
     - Phase 1：`inspectLoraUrl`、`headerResolver`、`resume: true` SHA-256 校验、`inspirations.js` 资源提取（`test/lora-loop.mjs`、`test/inspirations.mjs`）。
     - Phase 2（`test/custom-models.mjs` 并接入 `test/run-all.mjs`）：
       - `shared/custom-models.js` 原型映射、`customModelToPreset()` 投影与 `presetById('custom:...')` 解析；
       - `model-reader.js` 对 Civitai（`.com`/`.red`）、HF/`hf-mirror`、ModelScope URL 解析与安全拦截（拒绝 `.ckpt`/`.pt`、拦截扫描失败），以及本地 `.safetensors` / GGUF 文件头读取；
       - `custom-models.js` CRUD、原地引用删除不删原文件、托管下载（`headerResolver`、断点续传、磁盘空间检查）；
       - `config.js` `resolveLocalGpuModel('custom:...')` 原地路径与共享组件解析。
   - `test/worker/`（Worker 侧）：
     - `validator.py` 对 `pipeline.singleFileUrl` / `video.customBackboneUrl` 的域名白名单与 `.safetensors`/`.gguf` 扩展名校验（拒绝非法域名与 `.ckpt`）。
   - `web/__tests__/`（Client 侧）：
     - Phase 1：设置页 `civitaiApiKey` 状态展示与保存、灵感流一键应用 LoRA；
     - Phase 2：`ModelCardPicker` 直接渲染自定义模型分组、`CustomModelModal` 链接读卡与本地路径注册流程。
2. **仓库标准门禁**（仓库根目录执行）：
   ```bash
   npm run lint
   npm run typecheck
   npm run lint:py
   npm run typecheck:py
   npm run contract:check
   npm run test:contract
   npm run test:host
   npm run test:client
   npm run test:worker
   ```

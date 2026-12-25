# 更新日志 (CHANGELOG)

## 0.29.0 (2026-12-25)

### 全新极简暗房安装 / 卸载程序 UI（`SHELL_ABI=4`）

- **自研纯 Win32 + GDI+ + DWM 安装器 UI 插件（`build/nsis-ui/`）**：编写轻量 `x86-unicode` NSIS 插件（`AigcSetupUI.dll`，仅依赖 8 个 Windows 系统 DLL，无第三方运行时与商业皮肤依赖），实现无边框圆角暗房风格与高呼吸感极简排版：安装 4 态（首屏 / 自定义安装位置 / 正在安装 / 已就绪）+ 卸载 3 态（卸载确认 / 正在卸载 / 已卸载）。
- **交互与高 DPI 适配**：支持线程级 `Per-Monitor V2` 缩放、Win11 原生圆角投影（Win10 回退圆角区域）、现代文件夹选择框（`IFileOpenDialog`）、实时磁盘可用空间探测、快捷方式开关（桌面 / 开始菜单）、平滑进度条与 `AntiAliasGridFit` 抗锯齿渲染。
- **零侵入接入与静默旁路（`build/installer.nsh`、`electron-builder.yml`）**：通过 `nsis.include` 接入并启用 `AutoCloseWindow true` / `SetAutoClose true` 避免完成后停在隐藏原生页；静默安装（`/S`、`/D=...`）与应用内自动更新（`--updated`）完全旁路自定义 UI，保留 `.blockmap` 差分更新与原有卸载流程。
- **跨工具链构建与 CI 集成（`tools/build-nsis-ui.mjs`、`.github/workflows/release.yml`）**：优先使用 MSVC `cl.exe`（CI `windows-latest` 通过 `ilammy/msvc-dev-cmd@v1` 自动编译），本地无 MSVC 时自动回退免管理员便携版 `llvm-mingw`；预编译 DLL 输出至 `.tmp/nsis-ui/`，不入仓库。
- **发版说明**：触及冷更新层 `build/` 与 `electron-builder.yml`，`SHELL_ABI` 由 `3` 递增至 `4`，走完整冷更新 Tag `v0.29.0`；归档 `docs/releases/v0.29.0.md`。

## 0.28.1 (2026-12-25)

### 自动更新通道与错误分类修复（`SHELL_ABI=3`）

- **修复冷更新检查误拉 `stable.yml` 导致 404 失败**：移除 `electron/updater.mjs` 中显式的 `autoUpdater.channel = 'stable'`，使 `electron-updater` 在 GitHub 与自定义镜像源均使用默认 `latest` 通道读取 `latest.yml`。
- **补齐更新错误分类**：`shared/update-state.js` 补齐 `ERR_UPDATER_CHANNEL_FILE_NOT_FOUND`（`http_404`）、`ERR_UPDATER_INVALID_UPDATE_INFO`（`feed_invalid`）及消息中 `HttpError: <code>` / `stable.yml` 识别，避免清单缺失时被兜底提示为「更新失败：请稍后重试，或切换更新源」。
- **回归测试**：`test/updater-main.mjs` 与 `test/update-policy.mjs` 补充默认通道与错误分类断言。
- **发版说明**：触及冷更新层 `electron/updater.mjs`，保持 `SHELL_ABI=3`，走完整冷更新 Tag `v0.28.1`；归档 `docs/releases/v0.28.1.md`。

## 0.28.0 (2026-12-25)

### 内置离线模型、统一存储、后台自动准备与更新体验升级（`SHELL_ABI=3`）

- **常用能力随包内置离线可用**：`electron-builder.yml` 与 `tools/prepare-local-gpu-engine.mjs` 将步进预览解码器、提示词语义找词默认模型与预建向量库，以及工坊常用深度/超分/视觉感知/去背模型一并随安装包分发（`33a08fa`）。
- **统一存储目录与策略 B 空闲预热**：收口语义找词与姿势缓存至「本机模型目录」并兼容旧路径；便携版与非系统受保护盘安装版默认就近存储避免灌爆 C 盘（`f41d4ff`）；移除左栏手动下载姿势引擎按钮，新增队列「后台准备」分组、≥10 GB 空间保护与空闲自动预热（`5c594eb`、`f1d58c9`、`78b6fe7`）。
- **问题反馈弹窗简化**：默认附带脱敏诊断信息并移除冗长勾选项与预览折叠区（`e9bd9e3`）。
- **更新应用与算力断开衔接**：`shared/session-activity.js`、`shared/update-state.js`、`electron/main.mjs`、`server/compute/lanes.ts`、`server/routes/session.js` 与前端更新组件不再误拦空闲本机 GPU / 私有 Worker / 商业 API，对付费/配额型云端会话提供明确来源提示与一键「断开并立即更新」。
- **热更新界面降噪与异常防护**：精简 `UpdateEntry.jsx` 与中英文文案（移除冗余复选框、内部 `hot-v*` tag 与实现细节小字）；`electron/updater/hot-updater.mjs` 识别 Cloudflare Pages HTTP 200 HTML 回退页为 `unavailable`，防止阻塞后续冷更新检查。
- **CI / Worker 构建与发布流程优化**：优化 `.github/workflows/*` 缓存与构建配置（含 `hot-release.yml` 固定 `--branch=master` 与 `release.yml` Electron/pip 缓存）及 `worker/deploy/Dockerfile.3d*`。
- **发版说明**：`SHELL_ABI` 由 `2` 递增至 `3`，走完整冷更新 Tag `v0.28.0`；归档 `docs/releases/v0.28.0.md`。

## 0.27.1 (2026-12-25) · `hot-v0.27.1`

### 灵感墙外部媒体 CSP 修复（热更新通道验证）

- **修复正式版灵感墙「图片暂时无法显示」**：`server/http-server.js` 的 `INDEX_CSP` 放行被动媒体 `img-src 'self' data: blob: https:` 与 `media-src 'self' blob: https:`，并将 `connect-src` 最小化放行 `https://image.civitai.com` / `https://images.civitai.com` / `https://image.civitai.red` 以支持「封面作首帧 + 填词」拉图；保持 `script-src` / `object-src 'none'` 严格不变。
- **回归测试**：`test/standalone-server.mjs` 补齐 `INDEX_CSP` 放行断言（20/20 通过）。
- **发版方式**：无冷更新层变更（`SHELL_ABI=2`），通过 `hot-v0.27.1` 验证热更新签名、Pages `hot-manifest.json` 发布与客户端自动应用链路。

## 0.27.0 (2026-12-25)

### 线上遥测排查修复、诊断闭环与稳定性基线（2026-12-25）

- **本机模型下载错误分类与源状态可观测**：`server/local-gpu/setup.js` 新增 `classifyLocalDownloadFailure()`，将 `fetch failed` / `ECONNREFUSED` / `socket hang up`、停滞、超时、HTTP `429`/`5xx`/`4xx`、`sha256_mismatch`、`download_incomplete` 与 `sd_server_crash` 彻底分离，不再把下载断网误判为推理引擎崩溃；仅下载 Vulkan 引擎时 `presetId` 统一标记为 `'__engine__'`（修复库内为 `null` 的问题）；`local_model_download` 新增 `source` / `sourceSwitched` / `slowDetected` 字段；`server/local-gpu/assets.js`、`server/local-gpu/engine.js` 与 `server/net-stream.js` 补齐 `onSlow` 告警回调，避免备用源仍极慢时静默卡死。同步登记 `download_incomplete` 到 `shared/contract.js`、`web/dict/{zh,en}.js` 与 `docs/SPEC.md`。
- **Kaggle / Colab 唤醒诊断与阶段心跳补齐**：`server/providers/provider.js` 新增 `classifyPushErrorKind()` 并在 `ProviderError` 上携带脱敏的 `detailCode` / `httpStatus`；`server/providers/kaggle.js` 与 `server/kaggle/direct.js` 区分 `401` / `403` / `429` / `5xx` / 响应体业务错误 / 元数据异常；`server/session.js` 与 `server/app-runtime.js` 在 `session_fail` 中透传 `detailCode` / `httpStatus` / `kernelStatus`；`worker/daemon.py` 与 `server/colab/provider.js` 补齐 Colab `ENDPOINT_FILE` 阶段心跳（保护 `ready` / `error` / 关机态不被覆盖），`worker/_entry.py` 在解包与导包前即上报 `unpacking` / `importing` 早期阶段；`server/telemetry.js` 与 `site/functions/api/telemetry.js` 将 `httpStatus` / `kernelStatus` 加入高优先级保留字段（无需迁移 D1 表结构）。
- **Electron 更新检查与漏斗遥测闭环**：新增受限中继路由 `POST /api/telemetry-event`（`server/routes/telemetry.js`，已登记 `shared/contract.js` 与 `docs/SPEC.md`），统一复用本地隐私开关、环境隔离与 4 KiB 限制；`electron/updater.mjs` 与 `electron/main.mjs` 接入 `onCheckResult` 上报 `update_check_result`；`server/routes/{oauth-login,kaggle,colab}.js` 接入 `auth_modal_opened` / `auth_modal_cancelled` / `auth_check_result`；新增 `web/logic/telemetry.ts`，在 `Onboarding.jsx` 与 `FeedbackModal.tsx` 接入 `onboarding_shown` / `onboarding_choice` / `feedback_opened`。
- **灵感墙骨架屏动画重名修复与 CSS 门禁**：修复 `web/styles/stage.css` 中因 `9ec7804` 新增同名 `@keyframes ofs-inspire-shimmer`（`translateX`）静默覆盖骨架屏渐变扫光动画（`background-position`），导致骨架屏卡片整体左右平移的缺陷（海报遮罩动画已重命名为 `ofs-inspire-res-shimmer`）；`test/check-contract.mjs` 新增校验 `r`，禁止全仓 `web/styles/*.css` 出现重复 `@keyframes`。
- **工作区在途迭代收口与测试确定性修复**：整合自定义底模架构显式 fail-closed 拦截（SD 1.5 / SD 3.5）、LoRA 缓存/卡片/配方、`worker/boot_timing.py` 等改动，并修复 `test/worker/test_config.py` 中 `PipConstraintsTest` 受本机 `uv` 可用性影响的偶发失败（patch `pipeline_loader.detect_uv_bin` 为 `None`）。
- **发版说明**：`v0.26.0` 未公开发布，本版本作为正式公开的稳定基线冷更新版（含 `SHELL_ABI=2` 冷/热双轨自动下载与退出后自动安装），请通过完整安装包升级；已归档 `docs/releases/v0.27.0.md`。

## 0.26.0 (2026-12-19)

### 冷/热双轨后台自动下载与退出后自动应用（`SHELL_ABI=2`，2026-12-18 至 2026-12-19）

- **配置契约与壳层 ABI 递增**：`electron/updater/shell-abi.mjs` 将 `SHELL_ABI` 由 `1` 递增至 `2`；`server/app-config/{state,preferences}.js`、`server/app-config.js`、`web/logic/appSettings.js`、`electron/diagnostics-export.mjs` 与 `docs/SPEC.md` 新增独立更新配置 `update.autoHotUpdate`（默认 `true`）。
- **冷热双轨静默预下载、退避与取消记忆**：`electron/updater.mjs` 统一将后台静默预下载、队列/任务繁忙延后 `60s`、按版本指数退避（`5 min` → `6 h`）、下载完成后默认开启 `installOnQuit: true` 及显式取消记忆（`declinedQuitKey`）扩展至**热更新与冷更新双轨**；手动下载绕过退避并升级并发态为前台报错，退出激活与立即应用均受 `canInstallNow` / `isSessionActive` 防烧额度护栏拦截。
- **界面、样式与双语同步**：`web/logic/update.js`、`web/studio/UpdateEntry.jsx`、`web/styles/shell.css`、`web/studio/settings/SettingsUpdateSection.jsx` 与 `web/dict/{zh,en}.js` 新增「自动准备热更新」开关、热更就绪/退出应用状态文案及顶栏「应用 v{version}」快捷胶囊（点击直调 `install()`，受阻时展开弹层展示出口）。
- **文档与发版说明**：同步更新 `docs/plans/{HOT_AND_COLD_UPDATE_PLAN,M2_8_RELEASE_AND_UPDATER_SPEC}.md`、`docs/ROADMAP.md`、`docs/ARCHITECTURE.md`、`docs/README.md`、`README{,.en}.md` 并归档 `docs/releases/v0.26.0.md`。本版本触及 `electron/**` 冷更新层，走完整冷更新 Tag `v0.26.0`。

### 工坊 2.5D 视差 DIBR 重建与参数百分比化（2026-12-19）

- **分层 DIBR 管线与 Matte 融合**：重建 CPU / WebGPU / WebGL 与 Python Worker 共用的分层 DIBR 视差管线（`web/logic/depthLayers.js`、`web/logic/depthFx*.js`、`web/logic/localInpaint.js`、`worker/inference/game_ops.py`），以深度跳变切断替代拉伸，加入背景深度对齐、紧致前景补洞遮罩、主体 Matte 融合、4x RGSS AA 与场景质量门控。
- **视差幅度改为短边百分比**：`shared/contract.js` 将 `WORKSHOP.parallax.amplitude` 由像素（`0–64`，默认 `18`）调整为相对短边的单边百分比（`0–4.5%`，步长 `0.1%`，默认 `1.8%`），移除冗余 `cameraStates`，同步更新 `server/workshop.js`、工坊参数面板与预览样式。

### 灵感墙模型 / LoRA 海报微卡片与详情视图（2026-12-19）

- **资源详情接口与海报微卡片**：新增 `GET /api/inspirations/resource`（同步补齐 `docs/SPEC.md`），上线 `InspirationResourceCard.jsx` 海报微卡片与详情弹窗，展示触发词、基础架构、预览图与下载信息。
- **触发词布局与域名回退修复**：修复详情弹窗中触发词缺乏自动换行导致的文字溢出与整段误复制问题，拆分逗号分隔标签，并补齐 `.com` / `.red` 上游域名回退。

- 验证：`node tools/check-shell-abi.mjs --cold-check`（`base=1 -> head=2`）、`node test/check-contract.mjs`（17/17）、`test/hot-update-phase1.mjs`（7/7）、`test/updater-main.mjs`（13/13）、`test/update-policy.mjs`（13/13）、`test/app-settings-update.mjs`（5/5）与 `npm run lint:electron` 通过。

## 0.25.1 (2026-12-17) · `hot-v0.25.1`

### 深度视差稳定性收口与热更新通道首验（2026-12-17）

- **2.5D 视差斜向限幅与 LDI 失败回退**：`web/studio/workshop/spatialPreview.js` 新增 `normalizeParallaxShift()` 将斜向拖拽与循环预览统一收敛到单位圆内，避免斜向幅度高于横/纵方向；`web/studio/workshop/Workshop.jsx` 在 LDI 背景补全模型准备或推理失败时自动回退至基础深度模式（JFA 几何补洞）并给出状态提示。
- **本机模型分片下载容错**：`server/local-models.js` 在分片下载后出现 SHA-256 不一致时清理 `.part` 与分片元信息并自动重试一次。
- **独立热更 Tag**：推送 `hot-v0.25.1`（`444d4a9`），一并包含 `v0.25.0` 之后的工坊 LDI / PlayCanvas WebGPU 3DGS（`9f032fe`、`2dd52cd`）、首次引导与自定义模型导入打磨（`9206a10`、`3a49581`）以及灵感墙 AND/OR 筛选与 AllTime 补全（`5dfe85e`）。

## 0.25.0 (2026-12-17)

### 灵感墙筛选 AND/OR 切换与时间范围优先补全（2026-12-17）

- **默认 AND 语义与 AND/OR 切换**：`shared/inspiration-cache.js` 统一定义 `INSPIRATION_INCLUDE_MODES`（`'and' | 'or'`）与 `INSPIRATION_PERIOD_SCOPES`（`'period' | 'alltime'`）；`server/inspirations.js`（`matchesInspirationTerms`）与 `web/logic/inspiration.js`（`matchesInspirationFilterTerms`）将多词「包含」默认由 `.some()`（OR）改为 `.every()`（AND），并透传 `includeMode` 至 `/api/inspirations` 与 `/api/inspirations/bookmarks`；`InspirationWall.jsx` 筛选浮层新增「匹配规则」（全部命中 / 任一命中）分段开关，收起后的筛选条在包含词 ≥ 2 个时提供一键切换胶囊，同步按 `includeMode` 过滤收藏视图；修复 `addFilterTerm` 未清理包含/屏蔽同名冲突的问题。
- **四阶段时间范围优先瀑布与跨页去重**：`server/inspirations.js` 在启用筛选时按 `model-period → global-period → model-alltime → global-alltime` 执行，先展示所选 `period` 内匹配作品（不再将模型流硬编码为 `AllTime`），不足或耗尽后再平滑补全 `AllTime`；`m:` 状态游标使用 base36（非数字加 `~` 前缀）编解码 `seen`（上限 160）跨阶段跨页去重防碰撞，并加 `rawNextC === c` 防死循环保护。AND 模式模型两步检索仅采纳多词/全词命中的模型，OR 模式按命中数降序并按首发匹配词轮询交错；前端在出现 `periodScope === 'alltime'` 时以分割条区分补充区域（当前范围 0 命中时顶部提示）并保持预览弹窗跨区连续翻页。
- **缓存键归一化与旧缓存隔离**：`DISK_CACHE_VERSION` 升至 `3`；前后端缓存键与 query key 均纳入 `includeMode` 并对词表排序；客户端 `inspirationCache.js` 按媒体类型持久化 `includeMode` 并丢弃缺失 `includeMode` 的旧版筛选缓存桶。
- 验证：修复 `test/inspirations.mjs` 中后台缩略图预热固定 40ms 睡眠导致的并发抖动（改为 3s 有界轮询），补充多词 AND/OR、四阶段优先补全、跨页去重、游标死循环防护与 UI 切换/分割条回归测试；`node --test test/inspirations.mjs`（28/28）、`node test/run-all.mjs --group host`（101/101，含 `test:host:smoke`）通过，其余 15/16 项 `npm run check` 检查（含 `lint`、`typecheck`、`test:client`、`build:web`、`test:contract`、`test:worker`）均在前次全量运行中通过。

### 自定义底模与灵感墙匹配及架构语义收口（2026-12-17）

- **修正 LoRA 家族兼容性与自定义底模 `loraFamily` 键名**：`shared/lora-card.js` 将 `anima` 从 `sdxl` 别名集合剥离保持独立，并在 `mapBaseModelFamily()` 中区分 `FLUX.1`（`flux1`）与 `FLUX.2`（`flux2`）及 `qwen`；`shared/custom-models.js` 将 `z-image`、`wan22` 的 `loraFamily` 统一为 `zimage`、`wan`；`shared/game-styles.js` 的 `loraFamilyOf()` 与 `LORA_FAMILY_LABELS` 同步补全 `qwen` / `anima` / `flux1`。
- **灵感墙四级模型匹配与跨架构语义**：`web/logic/inspiration.js` 新增 `resolvePresetMatchForInspiration()`（`matchPresetForInspiration()` 保留原返回值形态向后兼容），支持按 `exact_custom`（解析 `checkpointResources` `modelVersionId` 与模型名）> `subtype_custom`（同子类型/原型自定义底模）> `arch_builtin`（`Pony` / `Illustrious` / `NoobAI` 在 SFW/NSFW 下对齐 SDXL 体系 `wai-nsfw-illustrious`，`Anima` 对齐 `anima-turbo-v1.1`）> `style_fallback`（仅无同架构可用底座时跨架构兜底并标 `crossArchitecture: true`）分层匹配，并透出跨算力切换建议（`availableOnCurrentProvider` / `recommendedProvider`）。
- **灵感墙、自定义底模弹窗与风格区体验闭环**：`web/studio/hooks/useStudioForm.js`、`web/studio/useStudio.ts`、`web/studio/Stage.jsx` 与 `web/studio/stage/InspirationWall.jsx` 防止弹窗注册并切至自定义底模后被「带入创作」回切覆盖，在预览弹窗与外层卡片 Toast 区分展示自定义匹配、跨算力提示（含一键切换入口）与跨架构 LoRA 警示；应用兼容 LoRA 时同步切换匹配的底模，不可挂载外部 LoRA 的目标模型禁用对应按钮；`web/studio/modelPicker/CustomModelModal.jsx` 支持带入 `initialUrl` 时自动解析并区分 `local-gpu` 主次保存按钮；`web/studio/rail/StyleSection.jsx` 按算力可用性与本地就绪优先推荐同家族切换模型；同步补全 `web/dict/{zh,en}.js` 与 `web/styles/stage.css`。
- 验证：补充 `test/check-lora-card.mjs`、`test/custom-models.mjs`、`test/inspirations.mjs`、`web/__tests__/inspiration-wall.test.tsx` 与 `web/__tests__/style-section.test.tsx` 用例；`npm run check:fast`（10/10）、`npm run lint`、`npm run typecheck`、`npm run build:web`、`npm run test:contract`、`npm run test:client`、`npm run test:host:smoke`、`npm run test:worker` 全部通过（高负载并发下偶发时序超时的 `test/inspirations.mjs`、`test/host-e2e.mjs`、`test/jobs-wait.mjs` 单跑分别 24/24、70/70、56/56 通过）。

### Civitai Phase 1/2 自定义底模下载、安全门禁与跨面板联动收口（2026-12-17）

- **修复托管下载签名、完整性校验与重试锁死**：`server/local-gpu/custom-models.js` 对齐 `httpStream(null, url, { destPath, ... })` 真实签名（64 GiB 上限、4h 总超时、45s 停滞超时、Civitai 单并发、`onProgress` 双参），补齐 SafeTensors/GGUF 文件头校验、SHA-256 校验（不匹配即删 `.part`）、Civitai `sizeKB` 容差复用与 `.meta.json` sidecar；拆分 `activeDownloads` 与 `lastDownloadErrors`，支持失败后立即重试并透出 `429`/`401`/`403`/HTML 拦截原因；`server/net-stream.js` 的 `416` 重试分支补回 `headerResolver` 与 `rejectHtml`。
- **补齐安全门禁、架构精准分类与诚实算力边界**：`shared/custom-models.js` 新增 `isSafeCustomModelId()`（防路径穿越/保留名）与 `isCloudSingleFileSupported()`，严格区分 `FLUX.2` 与 `FLUX.1` 并拦截 `SD 1.5`/`SD 3.5` 等未接入架构；支持 Civitai `/models/versions/:id` 与 ModelScope `?file=` 直链改写；`server/local-gpu/model-reader.js` 补齐 `model.type === 'Checkpoint'` 门禁、`403/404` `.com ↔ .red` 双域回退及裸 `flux` 警告；`server/app-runtime.js`、`server/app.js` 与 `server/local-gpu/config.js` 补全 `customModels` 路由注入与变体共享组件检索；`shared/contract.js`、`server/routes/custom-models.js`、`web/dict/{zh,en}.js` 与 `docs/SPEC.md` 同步登记 `invalid_model_type`、`unsupported_architecture`、`sha256_mismatch` 错误码。
- **Worker 跨站重定向防泄漏与 fail-closed 边界**：`worker/inference/loaders/diffusers.py` 与 `worker/inference/video_wan22.py` 接入 `_StripAuthOnCrossHostRedirect` + `add_unredirected_header`（跳 R2/S3/CDN 剥离 `Authorization`/`Cookie`）、拒绝 HTML/JSON/纯文本响应（分片命中立即中止，不做退避重试）及落盘前/缓存命中文件头复核（修复 `.part` 后缀跳过校验隐患）；`SdxlLoader` 拒绝对云端传 `.gguf`/`nativeInpaint`，其余生图 Loader 对非空 `singleFileUrl` fail-closed 报错；`video_wan22.py` Rapid-AllInOne 路线消费 `custom_backbone_url`，双专家缺双端权重时显式报错；`server/jobs/dispatcher.js` 改为严格 hostname 匹配并补判视频 `customBackboneUrl` 的 Civitai Key 注入。
- **前端样式、交互护栏与跨面板闭环**：新增 `web/styles/custom-models.css`；`CustomModelModal.jsx` 接入 `createPortal`、`useFocusTrap`、重开重置草稿、HF 仓库 `candidates` 量化切换、Electron `desktop().pickFile` 本地选文件与 `requiredFamily` 提示；`ModelCardPicker.jsx` 在 `cloud-api` 下折叠自定义模型组、按算力标示「仅本机 / 仅云端」、内联显示下载错误与重试、删除改为两步确认条；打通灵感墙 `buildCivitaiDownloadUrl` 与保存后真实切模、以及 LoRA 冲突弹窗注册后自动刷新并保留当前 LoRA；`TopBar.jsx` 支持透传 `meta.tab` / `meta.field`。
- 验证：`test/custom-models.mjs`（本地 HTTP 真 `httpStream` 回归）、`test/worker/test_custom_models.py`（5/5）与 `web/__tests__/custom-models.test.tsx`（3/3）及 `npm run check` 全套门禁验证通过（并行高负载下瞬时超时的 `test/host-e2e.mjs` 单跑 70/70 通过）。

### 算力会话自动重排、本机 GPU 探测诊断与遥测 v2 隔离（2026-12-17）

- **Kaggle 排队饥饿自动重排与阶段心跳 fencing**：`server/session.js`、`server/session/tunnel-watcher.js`、`server/session/persistence.js`、`server/session/provisioner.js`、`server/session/rendezvous.js`、`server/session/state.js`、`server/providers/kaggle.js`、`server/colab/provider.js`、`server/providers/provider.js` 与 `worker/{_entry,config,daemon}.py` 新增 `attempt_id` 回调 fencing、瞬态推送/建机退避重试、`slug_conflict` 自动换名重推、`booting`/`installing`/`loading`/`ready` 阶段心跳及 Kaggle 排队超时自动重排；`server/local-gpu/{bridge,engine,probe,runtime}.js` 补齐 `startupTimings`、跳过 CUDA 冗余 `vulkaninfo` 及细分错误码（`model_unregistered` / `disk_probe_failed` / `gpu_not_detected` / `device_probe_failed` / `path_permission_denied`）；同步更新 `docs/SPEC.md`、`web/logic/{formReconcile,guidance,runConditions,stats}.js`。
- **匿名遥测 v2 隔离与首启默认算力单源化**：新增 `shared/provider-default.js`、`site/functions/migrations/0001_telemetry_v2.sql`、`site/functions/analysis_queries.sql` 与 `test/helpers/telemetry-guard.mjs`；升级 `server/telemetry.js`、`site/functions/api/telemetry.js`、`electron/main.mjs`（注入 `AIGC_STUDIO_TELEMETRY_ENV`）、`server/standalone.js`、`server/update-check.js`、`server/routes/{settings,app-settings}.js` 与 `server/settings.js`，实现 `events_v2` / `events_nonprod` / `internal_installs` 分表隔离、超长属性按优先级截断标记及测试态生产端点网络拦截。
- **灵感墙视频 NSFW 过滤与预览稳定性**：`server/inspirations.js` 严格收紧 SFW/NSFW 分级过滤、视频模型检索仅认视频底模并支持全局回填；`web/logic/inspirationCache.js` 按媒体类型隔离筛选词并持久化分级；`web/logic/inspiration.js` 完善 `ltx` 匹配正则；更新 `tools/preview/{app.jsx,scenarios.mjs}` 预览等待收敛。
- **只读态更新徽标与双轨发版文档同步**：`web/studio/UpdateEntry.jsx` 与 `web/styles/shell.css` 为只读态新增新版本直达胶囊；同步 `AGENTS.md`、`CONTRIBUTING.md`、`docs/README.md`、`docs/plans/{HOT_AND_COLD_UPDATE_PLAN,M2_8_RELEASE_AND_UPDATER_SPEC}.md`、`docs/releases/TEMPLATE.md` 与 `site/README.md` 的冷/热双轨发版规范与 Pages 项目名（`aigc-studio`）。
- **发版注意**：因相对 `v0.24.1` 存在冷更新层变更（含本次 `electron/main.mjs` 及先前提交的 `electron/updater/**`、`package.json#dependencies`），下次正式发版须走完整冷更新 `v*` 标签（禁止 `hot-v*`）。

### 清晰度档位边界与精修提示语义收口（2026-12-17）

- **修复 SDXL 家族非方形画幅 `2K · 精修` 取整溢出**：`shared/generation-size.js` 的 `generationSizePolicyOf(..., { hiresFix: true })` 纳入 `hiresFixMaxPixels` 约束，并在 `tierGenerationSizeForAspect` 的精修分支复用 `normalizeGenerationSize(..., { hiresFix: true })` 做步长与像素/长边钳制；`sdxl-lightning`、`realvisxl-lightning`、`biglust-v16`、`lustify-endgame-dmd2`、`wai-nsfw-illustrious` 现已在全部 8 种画幅下稳定开放 `1.5K · 精修` 与 `2K · 精修`。
- **消除清晰度档位提示指代模糊与语义矛盾**：`web/studio/rail/FrameSection.jsx` 与 `web/dict/{zh,en}.js` 将不可用提示改为点名具体未开放档位（`{tiers}`）；精修启用提示改为仅在当前高分尺寸实际走精修时展示，并移除与后端拦截行为不符的“如后端不支持会自动停用”措辞。
- **同步「灵感墙做同款」与「参数带回」的 `hiresFix` 状态**：`web/studio/hooks/useStudioForm.js` 统一收口 `applyRatio`、`applyResolutionTier`、`applyIntent` 与 `applyInspirationItem` 的 `hiresFix` 联动，避免做同款切换模型或回落 `1K` 后残留旧的精修状态。
- 验证：新增 `web/__tests__/frame-section.test.tsx`，扩展 `test/generation-size.mjs` 与 `web/__tests__/inspiration-wall.test.tsx`；`npm run check`（16/16）与 `npm run typecheck` 全部通过。

### 灵感墙、双轨更新、MCP 接入中心、反馈入口与体验打磨（2026-12-15 至 2026-12-16）

- **灵感墙与 Civitai LoRA 一键配置**：新增 SFW / NSFW 内容分级切换、标签/关键词包含与屏蔽筛选（含联想补全与词边界匹配）、模型版本检索、作品收藏与本地缩略图缓存（`server/inspiration-bookmarks.js`），以及 Civitai LoRA 一键解析配置闭环与空态/404 打磨。
- **冷/热双轨更新架构**：落地 `electron/updater/**`（`bundle-manager.mjs`、`hot-updater.mjs`、`shell-abi.mjs`、`signing-keys.mjs`、`tar.mjs`）、`.github/workflows/hot-release.yml`、`tools/check-shell-abi.mjs` 与 `tools/build-hot-bundle.mjs`，建立首个壳层基线 `SHELL_ABI=1`。
- **MCP 接入设置中心与跨工程导出**：新增 `web/studio/settings/SettingsMcpSection.tsx` 与 `server/mcp-bridge.js`，支持自动检测并一键写入 Cursor / Claude Code / Claude Desktop / Windsurf / Antigravity 配置；`mcp/server.mjs` 支持 `exportTo` 跨工程直落盘与生成起步的端到端流水线；同步收敛算力供应商元数据与生命周期钩子。
- **应用内反馈、主题皮肤与内置字体**：新增反馈弹窗、Host 代理与 D1 接口（`server/feedback.js`、`site/functions/api/feedback.js`、`web/studio/FeedbackModal.tsx`）；内置 `@fontsource-variable/inter` 与 `@fontsource-variable/jetbrains-mono`，新增「黑白灰工作室 / 书斋暖纸 / 暗房安全灯 / 工业档案」四套视觉主题并修复 `app-settings` 查询解包。
- **E2EE 加固与界面交互打磨**：修复端到端加密通道明文降级并隔离多通道会话；局部重绘面板重构进左侧参数栏设计语言；资产工坊优化对比、缩放平移、版本与批量操作菜单；打磨弹窗动效、文案与首次引导交互。

## 0.24.1 (2026-12-15)

### 创作助手与 MCP 能力全面升级（Phase 1–3）

- **Phase 1（关键链路修复与执行闭环）**：修复 `imagen_batch` 顶层 `presetId` 模型护栏误拦截并补齐 `ui_propose_pipeline` 的 `steps[].params.presetId` 校验；打通 `stage.workshopPerception` 经 `stageOf` 进入 System Prompt 的注入链路；补全 `ui_propose_pipeline` 从勾选确认（含完整 `step.params` 与放宽步数预算 `pipelineBudget`）到对话历史序列化的闭环；修正 `imagen_workshop` 产物读取路径（`job.output.images`）；补齐前端时间线全部新工具中英文展示标签；修复 MCP `tasks/cancel` 联动 Host `POST /api/job/cancel` 中止底层 GPU 任务，并支持异步任务分段续期等待（至 1800s）。
- **Phase 2（参数、姿势库与实时状态闭环）**：`ui_propose_generation` 支持可选 `lora`、`references`、`steps`、`cfg` 并可在提案卡直接落表单/提交；`imagen_generate` / `imagen_batch` 打通姿势库 `controlnet.poseId`（含 WebP 深度图优先走 Electron `nativeImage` 转 PNG，无 Electron 时回退 Pillow）、单图垫图 `reference + strength`（与 `references` 显式互斥）及 `loraRecipeId` / `loras`（与 `lora` 显式互斥）；新增 `imagen_job_status` 对接 `GET /api/job` 查询实时状态与进度。
- **Phase 3（视频 / 3D PBR 贴图 / 上下文记忆 / MCP 协议扩展）**：新增 `imagen_video`（Shot Studio 文/图生视频与 FFmpeg 多镜头无损拼接，纳入 `MCP_TASKS.asyncToolNames`）与 `imagen_mesh3d(action="paint")`（读取已有 `.glb` 白模重烘焙 PBR 贴图）；System Prompt Layer 2 新增受字符上限保护的工作区 LoRA 配方摘要与收藏集合名录，对话历史回写已生成图片附带轻量参数摘要（`presetId · width×height · seed`）；MCP 服务端新增 `prompts/list` & `prompts/get`（暴露 4 份领域工作流 Skill）与只读 `resources/list` & `resources/read`（`aigc://workspace/history`、`aigc://session/state`、`aigc://models/catalog`）。
- 验证：`npm run check`（16/16）、`npm run typecheck`、`check-release-version` 与 `resolve-release-notes` 全部通过。

## 0.24.0 (2026-12-15)

### 发版收口、局部重绘精简、本机引导与定位升级（2026-12-12 至 2026-12-15）

- **局部重绘（Inpaint）与图生图工作流重构**：将局部重绘编辑控件迁移至右侧独立面板（`web/studio/rail/InpaintPanel.tsx`、`ToolSubmitBar.tsx`）并精简遮罩编辑与提交交互；将图生图（Img2Img）并入主创作表单，补齐 SDXL 云端 Hires Fix 与单通道 ControlNet Union 联用（`StableDiffusionXLControlNetUnionImg2ImgPipeline`）；设置页新增「实验特性」标签（`SettingsExperimentalSection.tsx`）收纳线稿/草图 ControlNet。
- **本地优先定位与本机 GPU 智能引导**：产品文案与默认推荐全面转向本地优先个人 AIGC 工作台；升级首次启动引导（`OnboardingCompute.jsx`、`localGpuRecommendations.js`），支持自动检测本机显卡与存储空间、推荐入门模型、展示 4 步准备进度与实时下载速率，并在不满足硬件条件时一键回退免费云算力。
- **算力启动遥测、归因校准与发版前稳定性收口**：细化 Kaggle / Colab / 本机 GPU 启动失败分类、排队与自检超时预算；校准白盒因果归因打分、Worker Hook 与长提示词分批计算；修复工坊等待预算耗尽时误报成功、Colab 桥接异常断开清理、以及模型选择器缺失 LTX-2.5 / Wan 2.2 Rapid 海报映射；补齐 `test/compute-lanes.mjs`、`test/events-bus.mjs`、`test/jobs-retention.mjs` 离线回归测试。
- 验证：`npm run check`（16/16）、`npm run typecheck`、`npm run lint:py`、`npm run typecheck:py`、`npm run icons:check`、`npm run worker:check`、`site` 构建（44 页）与 `check-release-version` / `resolve-release-notes` 全部通过。

### 白盒归因取消链路、本机预算收敛与空闲 GPU/CPU 占用优化（2026-12-11）

- **前端归因防重复触发与全链路取消**：修复 `web/studio/Stage.jsx` 中 `useEffect` 依赖 `evaluatingAttribution` 导致点击归因后 loading 态瞬间清零、允许重复触发排队的问题（改为仅在图片路径变化或组件卸载时中止并清理），进行中保持按钮 `disabled`、`aria-busy` 与旋转反馈并新增显式取消按钮；打通 `web/api/core.ts` → `web/query/useStageQueries.ts` → `server/routes/attribution.js`（改用 `req 'aborted'` + `res 'close'` 并以 `!res.writableEnded` 排除正常结束，避免 Node 读完请求体即触发 `req 'close'` 误杀长请求）→ `server/prompt-engine/post-eval.js` → `server/prompt-engine/causal-scorer.js` 的 `AbortSignal` 透传，切图、卸载或取消均会立即中止在途请求。
- **本机 `sd-server` 归因预算收敛与让路检查**：`server/prompt-engine/causal-scorer.js` 的 `local-gpu` 路径默认收敛为单探针步（最新探针）与最多 4 段删词（第 5 段起保持 `unknown`，不再伪造分数；云端/私有 Worker 仍保留 8 段），每个探针步前后均检查 `signal?.aborted` 与 `shouldYield()`，新任务入队后不再发起下一步；同时修正 `patches/sd-cpp/0002-attribution-delta-endpoint.patch` 中 `PredictionExecution` 的 `ExecutionScope` 独占锁作用域。
- **消除 Electron 前台空闲 GPU/CPU 持续占用**：移除 `web/studio/rail/PoseSection.jsx` 常驻 60fps `scrollLeft` 自动滚动 `rAF` 循环；`web/styles/base.css`、`web/styles/chat.css`、`web/styles/shell.css` 与 `web/studio/TopBar.jsx` 将状态点与更新角标动画从非合成 `box-shadow` 改为伪元素 `transform`/`opacity`，普通 `ok` 在线态不再持续脉动；`web/styles/stage.css` 将草稿舞台背景的三层 `filter: blur(46px)` 无限漂移动画替换为静态径向渐变。
- 验证：新增 `web/__tests__/stage-attribution.test.tsx` 与 `test/attribution-host.mjs`；`npm run test:client`（40 文件 / 229 用例）、`npm run test:host`（82/82）、`npm run check:fast`（10/10）、`npm run build:web` 全部通过；AMD Radeon 880M 10 秒空闲复采确认 Electron 与 `sd-server` 均无持续 GPU 占用。

### 云端付费算力控制面同步、接管与退出硬门禁（2026-12-09）

- **以云端控制面为唯一事实源（Cloud Inventory）**：新增 `server/cloud-inventory.js` 与 `server/routes/cloud-inventory.js`，直连 SaladCloud（`aigc-studio-*` 容器组）与 Vast.ai（`aigc-studio*` 实例）控制面 API 定期同步并在启动、会话失败/503 与停机后立即复核，结果随 `/api/state.cloudInventory` 下发；控制面同步失败时不清空已知计费条目并记入 `unverifiedProviders`，避免断网隐藏正在扣费的实例。新增 `GET /api/cloud/inventory`、`POST /api/cloud/inventory/sync`、`POST /api/cloud/inventory/destroy`（销毁后强制二次复核清零），同步更新 `shared/contract.js`、`worker/contract.json` 与 `docs/SPEC.md`。
- **修复 Salad 停机静默放行与全局计费态统一**：`server/providers/salad.js` 的 `releaseFailure` 补齐 `phase='stop'` 失败拦阻，不再在删除未确认时静默重置为未启动；`shared/session-activity.js` 将 `hasActiveCloudInventory()` 纳入 `isSessionActive()` 唯一判定入口，确保生图 503 导致会话进入 `error` 后仍能触发关闭拦截与托盘计费提示。
- **Electron 退出硬门禁与前端显性告警**：`electron/main.mjs` 在彻底退出前调用 `/api/cloud/inventory/destroy`（`{ all: true }`）并核验清零，若仍有残留实例或控制面无法连通核验则弹窗阻断退出并提供云控制台直达链接；`web/studio/TopBar.jsx` 与 `web/studio/ComputePopover.jsx` 新增「云端计费 N」红/橙告警徽章与受管实例清单（支持手动同步、一键销毁与跳转控制台），补齐 `web/dict/{zh,en}.js` 与 `electron/i18n.mjs`。
- 验证：`node test/cloud-inventory.mjs`（7/7）、`node test/salad-provider.mjs`（14/14）、`node test/vast-provider.mjs`（13/13）、`npm run check:fast`（10/10）、`npm run typecheck`、`npm run test:client`（21 文件 / 111 用例）、`npm run build:web` 全部通过。

### 一键导出脱敏诊断包与生产态日志盲区补齐（2026-12-09）

- **一键导出脱敏诊断 ZIP 包**：新增 `electron/diagnostics-export.mjs`（纯 Node 离线可测，复用 `server/bundle.js` 的 `createZip` 与 `server/redact.js` 的 `redactLogText`，并自动掩码用户主目录名），将 `electron.log(.1)`、`host.log(.1)`（服务离线时从 `app-config.json` 兜底解析工作区）、近期 120 条 `traces/runs.jsonl`、在线时的远端 Worker 日志及 `diagnostics.json`（系统/硬件/会话/队列/服务健康与脱敏配置摘要）打包成单个 ZIP，导出后自动在文件管理器中定位；通过 `electron/tray.mjs`（托盘菜单兜底）、`web/studio/LogsDrawer.jsx` 与 `web/components/ErrorBoundary.tsx`（白屏页兜底）三处入口触发，同步补齐 `electron/i18n.mjs`、`electron/preload.cjs`、`electron/native-bridge.mjs` 与 `web/dict/{zh,en}.js`。
- **生产态前端异常落盘与噪声过滤**：`electron/main.mjs` 的 `console-message` 改为经 `shouldLogRendererConsole` 过滤，生产打包态保留 `warning`/`error` 并屏蔽 `ResizeObserver loop` 高频无害噪声；`web/main.tsx` 与 `web/components/ErrorBoundary.tsx` 新增 `reportRendererError` IPC，将全局未捕获错误、`unhandledrejection` 与 React 崩溃堆栈直接落盘至 `electron.log`。
- **本机推理日志降噪与子进程尾部落盘**：`server/local-gpu/runtime.js` 新增 `isSdServerProgressNoise` 过滤 `sd-server` 采样/张量加载进度条与 ANSI 控制符，避免高频进度刷新冲空 `host.log`；`server/prompt-engine/vlm-runtime.js` 与 `server/local-cuda-runner.js` 在子进程异常退出或超时时将末尾日志/stderr 写入 `host.log`。
- 验证：`node --test test/diagnostics-export.mjs`（3/3）、`node --test test/logs-diagnostics.mjs`、`npm run test:local-gpu`、`npm run lint`、`npm run lint:electron`、`npm run typecheck`、`npm run test:client`（21 文件 / 111 用例）、`npm run build:web` 全部通过。

### 舞台视频控制栏防跳变与启动作品加载加速（2026-12-09）

- **消除视频加载期原生控制栏窄→宽跳变**：`web/studio/Stage.jsx` 与 `web/studio/stage/Lightbox.jsx` 按视频 `imageKey`/`url` 跟踪元数据就绪状态，仅在 `loadedmetadata`/`loadeddata`/`canplay`/`error`（或缓存命中 `readyState >= 1`）后再挂载 `<video controls>`；缺失宽高的视频默认按 `16:9` 占位并在元数据就绪后同步真实画幅比；`web/styles/stage.css` 为 `.ofs-print--video` 补上 `overflow: hidden` 与延迟 140ms 淡入的加载指示器（`.ofs-video-loading`）。
- **加速程序启动与切工作区作品加载**：
  - `server/output.js`：`scanHistory()` 与 `listHistoryItems()` 预解析单次 `outputDirName(ctx)` 并按 16 并发批量 `Promise.all` 扫描产物目录（保持倒序与早停语义）；
  - `web/studio/hooks/useWorkLibrary.js`：首屏与切换工作区改为渐进加载（先取前 24 条渲染首屏，再于空闲时静默补齐至 `LIMITS.history.pageSize`）；
  - `web/studio/Filmstrip.jsx` 与 `web/studio/gallery/GalleryCard.jsx`：胶片条仅首屏前 12 张直接挂载媒体，其余卡片由 `IntersectionObserver`（`rootMargin: '0px 240px'`）靠近视口时再挂载，缩略图统一补齐 `decoding="async"` 与低优先级 `fetchPriority="low"`，并将 `ResizeObserver` 同步合批至 `requestAnimationFrame` 消除 `ResizeObserver loop` 告警。
- 验证：`npm run test:client`（21 文件 / 110 用例）、`node test/jobs-wait.mjs`、`npm run lint`、`npm run typecheck`、`npm run build:web` 全部通过。

### 性能与统计口径修复与视频/3D 分段埋点补齐（2026-12-09）

- **排除失败与取消记录对耗时和分段的污染**：`server/traces.js` 的 `addRun()` 改为仅对 `status === 'done'` 记录统计 `p50/p95TotalMs`、冷热启中位耗时、冷启率、显存峰值与 `phaseBreakdown`（使用同一批成功样本对齐分子分母，0 次成功的后端不再画出全灰假柱）；`addSession()` 的唤醒耗时（`avg/median/p95ProvisionMs`）仅统计成功就绪的会话，并修正 `canceled` 会话误计入 `sessionOk` 的问题。
- **失败诊断去重与错误码补齐**：`server/traces.js` 与 `web/logic/stats.js` 归一同义错误码（`generation_failed` → `generate_failed`），补齐 `gpu_unavailable`、`video_worker_unsupported`、`disposed`、`provision_timeout` 中英文词典与 `PROVIDER_LABELS` 中的 `vast: 'Vast.ai'`；新增 `aggregateErrorRows()` 按展示文案合并跨 `session`/`run` 与同义错误码并在悬停展示原始明细，副标题在存在唤醒失败时明确拆分 `任务失败 / 唤醒失败` 计数。
- **视频与 3D 分段埋点补齐**：`worker/daemon.py` 的 `VIDEO_TOOL` 与 `MESH3D_TOOL` 分支补调 `JOB_STORE.record_loaded()` 与 `_record_job_resources()`；`worker/inference/video_ltx25.py` 与 `video_minimax_h3.py` 补齐扣除加载后的 `seconds` 与 `load_seconds`；`server/jobs/progress.js` 兼容旧视频 Worker 的 `elapsed_seconds` / `report.loadSeconds` 并防止加载与推理重叠；`web/logic/stats.js` 的 `phaseSegmentsOf()` 为自托管 GPU Worker 历史缺失 `inferMs` 记录提供 `execMs` 回退。
- 验证：`node test/traces.mjs`（14/14）、`node test/stats-logic.mjs`（16/16）、`node test/traces-wiring.mjs`（5/5）、`node test/traces-route.mjs`（1/1）、`python -m unittest discover -s test/worker -p test_video_native.py`（7/7）、`npm run typecheck`、`npm run lint`、`npm run lint:py`、`npm run build:web` 全部通过。

### Vast.ai 开机前算力与费用确认弹窗与钦点选机（2026-12-09）

- **实测基准与单条成片成本估算**：新增 `shared/vast-preflight.js`（Host / Web 共用纯函数），内置视频模型真机实测基准与常见 Vast 云卡算力倍率表，将实时 `$/h` 与下载流量费换算为单条耗时（区分「实测」与「估算」）、首次冷启等待、单条边际算力成本与含冷启批跑总花销，并标记显存偏紧风险。
- **后端钦点 `offerId` 抢单与实时费率透传**：`server/providers/vast.js`、`server/session.js`、`server/session/state.js`、`server/jobs/submit.js` 与 `server/jobs/dispatcher.js` 支持透传 `vastSelection`（优先按用户选中的 `offerId` 与预览候选队列抢单，避免二次查询报价跳变，支持 `strict` 开关控制是否自动顺延回退），并将 `dphTotal`（`hourlyCost`）与 `gpuName`、`vramTotalMb` 实时写入会话快照。
- **前端开机前确认弹窗与运行中透明展示**：新增 `web/studio/VastPreflightModal.jsx`（挂载于 `.ofs-root` 并对齐 `--ofs-*` 深浅色设计变量），在 `web/studio/hooks/useStudioGenerate.ts` 仅于 Vast.ai 冷启动前拦截弹窗（已开机复用实例不打扰），支持弹窗内切换偏好/预算、空池一键放宽与跳过确认开关；`web/studio/ComputePopover.jsx` 同步展示运行中的当前显卡与实时费率；补齐 `web/dict/{zh,en}.js` 与 `site/src/content/docs/compute-and-vast.md`。
- 验证：`node --test test/vast-preflight.mjs test/vast-provider.mjs test/vast-host-selector.mjs`（7/7）、`node --test test/jobs-provider.mjs`、`npm run check:fast`（10/10）、`npm run build:web`、`site` 构建全部通过。

### 提示词编辑器崩溃修复与归因/异步状态链路加固（2026-12-09）

- **修复 CodeMirror `RangeError` 连续报错与白屏**：`web/studio/editor/promptDecorations.ts` 在写入 `annotations` / `terms` / `clipBoundaries` effect 时按 `tr.newDoc.length` 裁剪越界偏移，并在 `tr.docChanged` 调用 `tr.changes.mapPos` 前钳制到 `[0, tr.changes.length]`；`web/studio/hooks/usePromptTags.js` 清空提示词时递增 `analyzeSequence` 丢弃在途分析结果；新增顶层 `web/components/ErrorBoundary.tsx` 接入 `web/main.tsx`。
- **派生偏移源文本绑定与双轨归因下标解耦**：`web/studio/editor/attributionStore.ts` 新增 `sourcePrompt`、`activeClauseIndex` 与统一 `setActiveCaretPos(pos)`，彻底解耦白盒 `tokens[]` 与 VLM `clauses[]` 下标；`web/studio/rail/PromptSection.jsx` 仅在 `sourcePrompt === prompt` 时叠加 `postAnnotations` 与反向选词；`web/studio/hooks/usePromptRefine.js` 为 `fixAllPatch` / `applyAnnotationFix` 补齐源文本校验，并为润色/翻译/微调引入 `contextEpochRef` 防止切图后过期回写；`web/studio/Stage.jsx` 新增 `evalSeqRef` 防切图竞态，`web/studio/Studio.tsx` 在顶层 `selectedPath` 同步时清理过期归因态。
- **CodeMirror 受控更新优化**：`web/studio/editor/PromptEditor.jsx` 与 `web/studio/editor/promptAutocomplete.ts` 改为最小公共前后缀差分替换、避让中文 IME 组词、移除挂载重复派发与默认空数组引用抖动。
- 验证：`npm run lint`、`npm run test:client`（21 文件 / 108 用例，含新增越界防崩溃、双轨下标解耦与源文本隔离回归测试）、`npm run build:web` 全部通过。

### LTX-2.5 RTX 5090 分档、原生 FP8 (`_scaled_mm`) 与 NSFW 双路线接入（2026-12-08）

- **LTX-2.5 原生音画管线与 5090 多档位路由**：`worker/inference/video_ltx25.py` 修复 `LTX2Pipeline` / `LTX2ImageToVideoPipeline` 原生音画封装（`encode_frames_and_audio_to_mp4_bytes`，48kHz 立体声 AAC）、补齐 `diffusers#14145` 单文件 `prompt_adaln_single` 键名兼容补丁、为 BF16 Gemma4 编码启用 `enable_sequential_cpu_offload()`（编码峰值显存从 OOM 降至 `2.6 GiB`）、并显式过滤精简容器仓缺失的可选组件；新增 `resolve_ltx25_weight_plan()` 与 `server/providers/vast-host-selector.js` 的 `LTX25_QUANT_TIER_PROFILES`（`ud_q4_k_xl` / `fp8` / `q8_0` / `nvfp4`，5090 `nvfp4` 自动切 `VAST_BLACKWELL_GPU_CANDIDATES`）。
- **新增 `ltx-2.5-nsfw` 卡片与原生 `torch._scaled_mm` FP8 GEMM**：新增 `models/ltx-2.5-nsfw/`（双路线：`fp8_scaled_turbo` 默认 4/8 步 `ChrisColeTech/LTX-2.5-uncensored-v1.1-FP8` + `lora_on_base`），在 `video_ltx25.py` 新增 `_try_load_ltx25_fp8_scaled_mm_model()` 原位加载 `float8_e4m3fn` 并挂载 1,344 层 `torch._scaled_mm`（避免 `from_single_file` 丢 scale 膨胀至 42 GiB BF16）；`worker/inference/video_wan22.py` 的 `download_file_chunked()` 补齐分片下载 5 次指数退避重试。
- **RTX 5090 真机验收（Vast.ai 实例 `64770236` / `64775406`，768×512 · 81 帧 @ 24fps）**：`UD-Q4_K_XL` 去噪 12–13s、峰值显存 `13,897 MiB`；`Q8_0` 去噪 **10s**、峰值显存 `21,459 MiB`；`ltx-2.5-nsfw` B2 (`fp8_scaled`) 4 步去噪 **8s**（热推理 `17.5s`）、峰值显存 **`19,329 MiB`**，三者均稳定输出含 48kHz 立体声音轨的 MP4（已回填 `models/ltx-2.5*/spec.json` 与 `docs/plans/LTX25_MATRIX_AND_5090_PLAN.md`）。
- 验证：`npm run models:build`、`npm run contract:gen`、`npm run lint:py`、`npm run typecheck:py`（`video_ltx25.py`）、`test/worker/test_video_worker.py`（36/36）、`test/host-video-native.mjs`（11/11）、`test/vast-host-selector.mjs`（9/9）、`npm run check:fast`（10/10）全部通过。

### MOSS-Image 4 步蒸馏加速档接入（云端 + 本机 GPU）（2026-12-08）

- **云端与本机双端 4 步蒸馏**：`models/moss-image/backends/diffusers.json` 新增 `distill-4step` edition（锁定 `lvladikov/MOSS-SFT-Distill-4step-LoRA` `chk00060000` / `a4d7d0e0...`，标准版 `moss_sft_4step_rank_64_lora.safetensors`，SHA-256 校验），将 `generationTiers` 拆分为 `quality`（默认，SFT 25–50 步 CFG 3）与 `fast`（`distill-4step-cloud@1` 及本机 `distill-4step-local-q4@1` / `distill-4step-local-q8@1`，4/6/8 步、CFG 1、关闭 SLG），原三档 SFT 方案升至 `revision: 3` 并更新 `shared/runtime-plans.lock.json`。
- **Worker 与本机 `sd-cpp` 挂载**：`worker/inference/moss_image.py` 新增 `apply_moss_lora()` 剥离 `diffusion_model.` / `transformer.` 前缀并按 `(alpha / rank) * scale` 融合至 `MOSSImageTransformer` 线性层，`MossImageLoader` 禁用 `switch_adapters()` 热切换防串权重；本机 `models/_shared/sd-cpp.json`、`models/moss-image/backends/sd-cpp.json`、`server/local-gpu/config.js` 与 `bridge.js` 新增 `builtinLoraPath` 复用现有 SFT Q4_K/Q8_0 GGUF，启动前将 595 MB LoRA 硬链/复制到 `loraDir` 并随 `img_gen` 请求叠加，切档无需重启 `sd-server`。
- 验证：`npm run models:build -- --update-plan-lock`、`node test/check-runtime-plans.mjs`（20/20）、`node test/runtime-plans-host.mjs`（12/12）、`node test/local-gpu-runtime.mjs`、`node test/model-preparation.mjs`（8/8）、`python test/worker/test_moss_krea.py`（11/11）、`test_model_contract.py`、`test_loaders.py`（31/31）通过；真机出图待验收（`registered`）。

### 工作台状态管理重构与任务调度/持久化/SSE 加固（2026-12-08）

- **表单上下文唯一收口层与跨任务串参根治**：新增 `web/logic/formReconcile.js`，将模型/算力切换、作品回填、草稿恢复与在途任务回看的参数不变量（`styleLora` 硬冲突清理、`control` / `hiresFix` 裁剪、视频双专家 `videoLoras` / `videoCheckpoints` 家族过滤、固定步数采样对齐）统一收口到 `reconcileFormForContext()`；新增 `jobParamsToFormPatch()` 取代 `reviewJob` 的手写局部字段拼接（修复 `negativePrompt`、`seed: -1` 与跨模型 LoRA 残留）。同步加固 `rerollOverrides` / `retryOverrides` / `degradedRerollOverrides`（显式写入 `lora` / `hiresFix` / `control` / `references` 阻断左栏表单穿透）及 `useImageTool` 跨模型继承校验。
- **单一 Zustand 表单 Store 与版本化持久化**：`web/stores/useFormStore.ts` 接入工作台作为 `form / cleanBaseline / origin / workFormDrafts / blankDraft / previousBlankDrafts` 的唯一事实来源（新增 `hydrateSession` / `commitSession` / `updateForm` / `snapshotSession`），从 `web/studio/hooks/useStudioForm.js` 移除 6 组并行 `useState + useRef` 镜像与 `pendingCleanBaselineRef`（净减 216 行）；5 处分散的本地存储读写统一收口到 `web/studio/sessionSnapshot.js`（引入 `schemaVersion: 2` 并向后兼容 v1 快照）。
- **队列调度、持久化与 SSE 同步加固**：
  - `web/hooks/useServerEvents.ts` 修复非 200 响应在 `try`/`finally` 重复触发 `scheduleReconnect()` 导致的重连风暴；
  - `server/jobs/store.js` 修复 `BLOB_KEYS` 落盘剥离 `data:` 前缀及误伤文件路径字符串的问题，并持久化 `retryKept`；
  - `server/jobs/queue.js` 与 `server/jobs/dispatcher.js` 新增 `startingSession` 串行守卫消除取消 `waiting-session` 与在途 `session.start()` 的并发竞态、`lastFinished` 改为按 `finishedAt` 取最新终态任务、`syncIdleAutoStop()` 仅按 `remote-gpu` 通道判定忙碌、本机模型准备成功/失败按 `modelKey` 同步收敛同模型排队任务防雪崩重试；
  - `server/jobs/controls.js`、`server/routes/jobs.js` 与 `server/jobs/retention.js` 新增 `retryPrepared()` 走运行时方案校验、补齐 `groupAction('retry-failed')` 去重、批量操作改用 `suppressDispatch` 防 `paused` 闪烁、`trim()` 保护失败待重试任务的上游依赖。
- 验证：`npm run test:client`（15 文件 / 81 用例）、`node test/queue-hardening.mjs`（4/4）、`node test/jobs-upgrade.mjs`（18/18）、`node test/model-preparation.mjs`（8/8）、`node test/check-phase3-cloud-video.mjs`（5/5）、`node test/game-styles.mjs`（3/3）、`node test/studio-transition.mjs`（12/12）、`node test/lora-loop.mjs`、`npm run lint`、`npm run build:web` 全部通过。

### Wan 2.2 纯原版档位收口（24 步）与视频线 Blackwell (cu128) 支持（2026-12-08）

- **Round 7 肌肉 LoRA 同源对照与 `quality` 档定版**：在 Vast.ai RTX 4090（实例 `64628909`）挂载 `[Wan2.2] Muscle slider` High-Noise LoRA（`scale=0.85`，400 层 `RuntimeLoraHook` 生效）实测 81 帧三档对比：`fast`（8 步双蒸馏，热推 ~171s）动作偏克制（`stepMotion=11.08`）、`balanced`（8+4 混合，`301.74 s`）动作活跃、`native_24`（24 步纯原版，`649.74 s`）综合观感最佳。据此将 `worker/inference/video_native.py` 的 `quality` 档由 40 步（~16 分钟）收口为实用 **24 步纯原版（High 12 + Low 12，`CFG=3.5`，零蒸馏）**，并同步更新 `web/dict/{zh,en}.js` 的 4090 实测耗时与成本预期（~11 分钟 · `~$0.08`/条）。
- **视频线升级 `cu128` 并按画像放开 Blackwell（`sm_120`）**：`worker/deploy/Dockerfile.video` 基础镜像升级至 `pytorch/pytorch:2.7.1-cuda12.8-cudnn9-runtime`（过滤 `requirements-gpu.txt` 中 `cu124` torch/torchvision 行以保留 `2.7.1+cu128`），`tools/check-worker-image.py` 扩展支持视频镜像独立 `cu128` 断言；`server/providers/vast-host-selector.js` 仅为 `video-wan22` / `video-ltx25` 画像放开 `maxComputeCap: 1200`（支持 RTX 5090 / RTX PRO 6000），2D/3D 画像继续保持 `900` 守住 `cu124` 兼容边界。
- 验证：`npm run worker:check`、`npm run lint:py`、`npm run typecheck:py`、`npm run test:worker`（902/902）、`node test/vast-host-selector.mjs`（9/9）、`npm run check:fast`（10/10）全部通过。

### 本机模型磁盘对账与档位选择稳定性修复（2026-12-08）

- **磁盘就绪模型无阻塞对账**：`server/local-gpu/setup.js` 在 `ensure()` 进入等待队列前新增 `reconcileReady()`，磁盘已有完整校验通过的权重但尚未登记进 `local-gpu.json` 时直接写入登记并放行，不再排队等待或抢占队列中其他模型的下载任务，也不覆写 `defaultPreset`/`defaultVariantId`。
- **模型卡跨算力切换保留显式档位**：`web/studio/ModelCardPicker.jsx`、`web/studio/TopBar.jsx` 与 `web/studio/hooks/useStudioForm.js` 在触发 `autoSwitchTo` 且用户显式点选模式/精度芯片时保留 `variantId` 并将目标 `provider` 透传给 `patchForm`，避免被旧算力来源静默回退到 `full`（极速档）。
- **本机显式 FP16 变体保留**：`shared/variants.js` 修复 `variantSelectPatch` 与 `providerVariantPatch` 对显式 FP16 变体（如 `quality-fp16`、`local-fp16`）被旧 `q4`/`q8` 偏好覆盖的问题，同时保持云端↔本机往返的量化偏好恢复语义。
- 验证：`test/model-preparation.mjs`（7/7）、`test/check-variants.mjs`（22/22）、`test/local-gpu-variants.mjs`、`test/studio-transition.mjs`（12/12）、`npm run lint`、`npm run build:web` 全部通过。

### Wan 2.2 I2V A14B 分段非均匀 Sigmas Split-Phase 混挂（2026-12-08）

- **分段非均匀 `sigmas` 调度器**：`worker/inference/video_wan22.py` 新增 `_build_piecewise_wan22_sigmas`、`_configure_piecewise_wan22_scheduler` 与 `_reset_multistep_scheduler_state`，在严格保持官方 `boundary_ratio = 0.9` 与 480p `flow_shift = 5.0` 的前提下，将 `balanced` 高噪段精确锁定为 8 步原版（`CFG = 3.5`，保动作幅度与连贯性）、低噪段精确锁定为 4 步 LightX2V 蒸馏（`CFG = 1.0` 跳过冗余 `uncond`，无超步数重影）。
- **主力档 `balanced` 默认切换与一键回退**：经 Vast.ai RTX 4090 24GB（Round 6 实例 `64596887`）17 帧与 81 帧真机验收，`FlowMatchEuler` 分段 `8+4` 将 81 帧（832×480 / 5.06s）热推理耗时从 `617.22 s` 砍半至 **`308.63 s`**（提速 **2.00×**），峰值显存 `21,436 MiB`，首帧 `corr = 0.9998`、中尾帧无重影无条纹；`resolve_wan22_split_phase` 与 `_resolve_wan22_runtime_flags` 已默认启用该方案（仅对 `balanced` 生效，`cleanBaseline: true` 或 `piecewiseSigmas: false` 可一键回退 24 步双原生，`fast` / `quality` 保持不变）。
- **视频产品语义与实测预期校准**：`models/wan22-i2v-a14b/spec.json`（及生成的 `shared/models*.generated.js`）同步 Round 6 实测数据并移除已下线 MagCache 描述；`web/dict/{zh,en}.js` 将三档模式收口为创作者语言（极速预览 / 动作均衡 / 原版精出）并标注 4090 实测耗时与预估成本、双专家 LoRA 槽位改为用途优先；`web/studio/rail/ReferenceSection.jsx` 按模型帧上限区分单首帧与首尾帧提示。
- 验证：`npm run lint:py`、`npm run typecheck:py`、`npm run worker:check`、`npm run test:worker`（892/892）、`npm run check:fast`（10/10）、`npm run test:client`（15 文件 / 71 用例）、`npm run build:web` 全部通过。

### 工作台响应性、撤销容错与键盘优先打磨（2026-12-08）

围绕响应速度、动效节奏、容错信任与底层事件同步对工作台做了一轮端到端交互打磨：

- **SSE 背压合并与增量状态同步**：`server/events-bus.js` 为高频 `job.progress` 增加 100ms trailing coalesce 与写入背压保护（背压期间跳过非关键进度帧，终态事件必达）；`server/events-watcher.js` 在进度负载中补齐 `stageCode`、`done`/`total` 与运行中 `preview`；`web/query/useStudioEventSync.ts` 同阶段步数更新原地合并 `job.progress` 对象，阶段/状态跃迁再触发权威 `/api/state` 失效对齐。
- **提交幂等与并发竞态防护**：`web/studio/hooks/useStudioGenerate.ts` 与 `server/jobs/submit.js` 接入 60 秒滑动窗口 `clientRequestId` 去重，避免超时重试重复扣算力；`useWorkLibrary.js` 为 `loadHistory` / `loadLibrary` 补齐同工作区单调请求序号，丢弃晚到的旧响应。
- **Undo over Confirm 与乐观反馈**：`Toast.jsx` / `useStudioUi.js` 支持内联操作按钮与 5.2 秒停留；画廊删图改为乐观隐藏 + 5.2 秒延迟落盘撤销（连续删图合并为同一撤销批次，切工作区自动取消旧计时器）；集合 `add`/`remove`/`rename`/`delete` 接入本地乐观更新与失败回滚。
- **Keyboard-First 命令面板与草稿自动保存**：新增 `CommandPalette.jsx` 与 `useStudioShortcuts.ts`，任意焦点 `Cmd/Ctrl + K` 检索并切换视图、模式、模型、算力与近期作品，非输入且无模态弹层时支持 `G` / `N` / `R` 单键直达；`useStudioForm.js` 对空白画布上已手动编辑的未提交提示词做 300ms 防抖 `localStorage` 自动保存，重启自动恢复且不污染查看历史作品。
- **意图预取、首屏骨架、高频动效降级与历史耗时参考**：新增 `web/studio/prefetch.js` 在缩略图/画廊卡悬停或聚焦时提前异步预解码原图；`Filmstrip.jsx` 与 `Gallery.jsx` 补齐首屏几何对齐骨架屏与 `--ofs-r-inner-*` 同心圆角变量；`workMotion.js` 新增 800ms 高频交互动效降级；`PipelineBar.jsx` 接入本机历史 `p50` 冷/热耗时参考（样本 `< 2` 不显示）并在异常预警节点提供一键查看日志入口。
- 验证：`npm run check:fast`（10/10）、`npm run typecheck`、`npm run test:client`（14 文件 / 63 用例）、`npm run test:host`（75/75）、`npm run build:web` 全部通过。

### 图生 3D 迁入创作域与统一算力路由（2026-12-06）

`mesh3d` 从「工坊 → 游戏与 3D」迁入「创作（图片 / 视频 / 3D）」，工坊回归纯 2D 加工；3D 面板内
独立的「工坊云端通道」下拉框已移除，由顶栏算力胶囊按工具能力统一展示借用节点。

- **创作 3D 表单**：顶栏创作菜单与 `ModelCardPicker` 的 `3D` 模态均进入原地 3D 模式；左栏只保留
  源图槽、自动去背、三款契约模型（`Hunyuan3D 2mini` / `2.1` / `TRELLIS.2 4B`）与 10k/40k/100k
  面档位。舞台动作坞「转 3D 模型」改为原地切态并带上当前作品，不再跳转工坊。
- **自动前置去背**：默认开启。源图已是合格透明 RGBA 时直接复用；否则提交前在本机端侧跑
  `rmbg-1.4`，输出统一缩到契约长边 1024。关闭开关后回退严格 RGBA 校验。
- **算力路由**：客户端不再读取 / 持久化 / 下发 `workshopCloudProvider`；Host 保留旧字段兼容解析，
  现行请求由任务调度按 `tool=mesh3d` 能力自动借用活跃 / 已配置云 GPU，未配置时在面板与胶囊提示配置。
  PBR 模型缺少 `3d-devel` / `mesh3d.pbr` 能力时在表单底部前置拦截。
- **工坊收敛**：移除 `Mesh3DAction.jsx`、工坊工具条 3D 入口、面板内云端通道下拉框与设置页对应开关；
  保留 2D 工具与 `WORKSHOP.tools` 契约不变。作品库仍按 `mediaType: 'mesh3d'` / `preview.png` 展示。
- 验证：`npm run check`（contract 15/15、client 47/47、host 70/70、worker 856 项、web 构建）通过；
  `check-client-workshop` 57/57、`check-client-tools` 28/28、`check-client-logic` 108/108。

### 自定义 LoRA 卡：文件头读卡（2026-12-06）

- 新增 `shared/lora-card.js`：纯函数解析 `.safetensors` 头部，识别 SDXL / FLUX / Wan / LTX 架构指纹
  （张量前缀 + `ss_network_module`）、网络维度 / alpha、`ss_tag_frequency` 训练触发词（**原词锁定**）
  与经验权重区间（LyCORIS 0.4~0.8、低秩 0.7~1.0、其余 0.5~0.9）。
- 本地 LoRA 导入（`POST /api/local-gpu/loras/import`）现在会跑读卡：底座与文件头证据不符直接拒绝；
  导入结果携带 `card` / `trigger` / `weightRange`，前端风格面板显示「读卡：sdxl · 维度 32 · 建议权重」
  并把训练触发词以胶囊列出，点击即填入。
- 验证：`check-lora-card` 7/7（架构、脏数据、权重区间、合并语义），`lora-loop` 与
  `check-client-lora-loop` 覆盖导入 → 卡片渲染 → 触发词复用。

### 提示词智能 L1：内置中英词库、实时联想与一键质检（2026-12-06）

不配置外部 LLM、不占显存，开箱即可完成「中文想法 → 规范英文标签」的闭环，也是自定义 LoRA 卡与
视频工作台（`docs/plans/custom_lora_and_video_plan.md` Phase 0）的前置能力。

**Phase 2 L3 词表雷达（本批）**：新增 `tools/probe-model-tags.py`（`npm run tags:probe`）：
阶段 1 读 `.safetensors` 头部 `ss_tag_frequency` 直接得到原生高频词，阶段 2/3（文本编码器漂移、
1-step UNet 探针）在缺 torch/CUDA/权重时明确 SKIP，绝不伪造数据；`--self-test` 可离线验证解析。
产物 `models/<id>/tag-affinity.json` 由 `models:check` 校验（presetId 对齐、分数 0..1、条数上限），
客户端通过 `GET /api/tags/affinity` 或直接带 `presetId` 检索获得「热度 × 亲和度」重排与弱词降权。
当前仓库尚未随包分发任何亲和度文件，功能保持静默就绪。

**Phase 2 §6.2（CLIP 预算，本批）**：新增 `shared/clip-tokens.js` 与随包词表
`shared/data/clip-bpe.json`（官方 CLIP BPE，1.05 MB / gzip 398 KB），纯 JS 分词与 Python
`CLIPTokenizer` 逐 id 对齐（11 条基准）。SDXL 家族输入框底栏显示 `内容 token / 75` 与块数，
超过 2 块转暖色并在质检器给出 `clip.chunk_overflow`（info，不阻塞）；FLUX / Qwen 等长上下文
编码器不提示。新增 `POST /api/tags/budget`。

**Phase 2 §6.1（句子感知，本批）**：`scanSentencePhrases()` 对 3 词以上的逗号片段做 1~4 词最长匹配、
跳过已占用区间，把 L3 强 / 弱锚点在连贯英文句子里也识别出来（诊断带 `phrase` / `span`，
质检条显示起止字符），并支持把口语写法一键换成词表规范短语；自然语言模式下 `caretToken` 改为按词边界
取片段、句中插入不再强制补逗号，写整句时联想同样可用。

- **内置词库**：新增 `tools/build-tag-lexicon.mjs`（`npm run lexicon:build` / `lexicon:check`，已接入
  `npm run check` 与 CI），由仓库内 vendored 的 MIT 数据源（Danbooru Top-30k、amenorira 中文译名、
  本项目摄影词表）生成 `shared/data/tag-lexicon.v1.json`：**30,199 条 / 1.63 MB**，其中 23,498 条带中文译名，
  另有 201 个摄影锚点与 29 个运镜锚点。Top 2,000 标签中文覆盖 100%，Top 3,000 覆盖 99.9%。
  拼音表 `shared/data/pinyin.json` 由 `tools/gen-pinyin.py` 离线生成，支持 `hs` / `heisi` 输入。
- **检索层**：`shared/tag-lexicon.js` 用二分前缀 + 中文 / 拼音 / 别名哈希 + 词级索引，单次检索实测
  **0.02–3 ms**；按 `promptStyle` 重排（`natural` 抬摄影词、压二次元元标签），并接受 L3 亲和度与弱响应词表。
- **质检器**：`shared/prompt-linter.js` 覆盖括号 / 中文标点 / 权重越界 / 重复 / 别名 / 拼写 / 语义冲突 /
  风格错配 / 模型弱响应，另含 LoRA 触发词·权重·风格冲突与 I2V 运镜预检。所有修复都是**位置化补丁**
  （只改目标区域、不重写整段），用户在点修复前继续编辑也不会被覆盖。
- **宿主**：`server/prompt-engine/lexicon.js` 懒加载词库常驻内存；新增 `GET /api/tags/search`、
  `POST /api/tags/lint`、`GET /api/tags/status`，全部只读内存、0 网络 0 显存。
- **前端**：左栏提示词框内光标处联想下拉（中文 / 拼音 / 英文前缀，↑/↓ 选择、Tab/Enter 插入、Esc 收起）、
  候选显示「英文原词 · 中文译名 · 热度 · 分类 · 推荐标」，质检条按级别配色并支持一键修复 / 单条忽略；
  空态占位与角标显示内置词库规模。
- **预留插槽**：`activeLoras` / `mediaMode` / `affinity` 已从 Hook 贯通到路由与质检器，
  Phase 1 自定义 LoRA 卡与 Phase 2 视频工作台只需填入真实数据，无需再改接口。
- 验证：`check-client-prompt-tags` 20/20、`check-client-prompt-ui` 9/9、`tags-host` 8/8；
  contract 15/15、client 47/47、host 70/70；真实浏览器（Vite + Edge）实测三种输入与一键修复均正常。

### CI 稳定性收口（根因修复，非重跑绕过）

近期 `ci` / `release` 反复在 push 后变红，逐条定位到四个独立根因，均已从机制上修复：

- **Electron 缺失不是 SKIP 而是 ENOENT**：`ci.yml` 故意设置 `ELECTRON_SKIP_BINARY_DOWNLOAD=1`，但 `test/check-client-lightbox.mjs` 硬编码 `node_modules/electron/dist/electron` 并直接 spawn，CI 因此报 `spawn … ENOENT`。新增 `test/helpers/electron-binary.mjs` 统一解析二进制；两个测试在缺失时干净 SKIP 并返回 0。
- **Python 测试依赖缺失被当成失败**：Worker 单测少数用例确实会 import `numpy` / `packaging` / `Pillow`，CI 与 release runner 都没装，于是从 `SKIP` 变成 `ERROR`（`v0.19.0` 的 `ModuleNotFoundError: numpy / packaging` 即此）。依赖收敛到 `test/requirements-test.txt`，两个 workflow 用 `-r` 安装。
- **工具版本漂移**：`ruff` / `ty` 不锁版本，上游新增规则会让「没改代码的 CI」变红。版本收敛到 `test/requirements-lint.txt` 并锁定；同时修正 `pyproject.toml` 里过期的 ty 规则名（`unresolved-import` → `import-not-found`）。
- **冒烟测试时序竞态**：`electron/smoke-runner.mjs` 只等 4s 且无重试，慢 runner 上把「图还没下载完」误判成「图坏了」。改为专门等待 `/api/file` 图、放宽窗口并做有界重试。
- **本地门禁缺席**：`lefthook.yml` 之前从未安装（lefthook 不是依赖、也无 prepare 钩子），提交时只有 CI 兜底。现随 `npm install` 自动装 pre-commit / pre-push，push 前即可发现同类红灯。

## 0.19.1 (2026-12-05)

- 修复 `0.19.0` Release 构建中的 Worker 测试环境差异：Windows runner 不预装 `numpy` / `packaging`，测试 job 现在只补这两个轻量依赖，不改 GPU 运行时镜像。
- 修正两个固定执行方案用例在 8.3 短路径（`RUNNER~1`）下的字符串比较，改为解析后比较同一路径。
- 验证：本机 Python 3.11 / 3.12 的 Worker 825 项均通过；Tag 推送后由 Release workflow 重新执行完整构建。

## 0.19.0 (2026-12-05)

在 `0.18.2` 基础上完成 **自适应高分生图与 2K 精修**、**本机性能埋点与统计看板**、**ControlNet 深度控图与发版关闸**、**任务队列多通道/恢复与创作助手决策卡**、**TRELLIS.2 3D 自部署与 MOSS-Image / Krea 2 云端方案**，以及 **代码审计 Phase 0–2 架构整改**。

### 发布收口

- 产品版本统一提升至 `0.19.0`。本批新增契约字段、模型资产与 Host / Worker 行为变更，建议整包升级；Host↔Worker 协议版本仍为 `2.0.0`，不影响已握手 Worker 的兼容性。
- 结构控制入口在发版前暂时关闭（`LIMITS.controlEnabled = false`），相关已知问题与恢复步骤见下方「发版前临时关闭结构控制入口」。

### 发版前临时关闭结构控制入口（2026-12-05）

- 在 `shared/contract.js` 增加功能总闸 `LIMITS.controlEnabled`，当前为 `false`：左栏结构控制面板、工坊「作为深度控图」入口一并隐藏；客户端预检、宿主 `normalizeControl`、Worker 请求校验、本机权重准备接口同时拒绝 `control` 载荷（`capability_missing`）。
- 关闭期间旧会话 / 草稿中残留的控制图在装载时直接丢弃（含多作品草稿与空白草稿），避免面板隐藏后用户无法移除、每次生成都被拦下。
- 同时修正左栏「未提交修改」圆点：改为与干净基准的 `control` 指纹比较，提交成功后圆点会熄灭（此前只要挂着控制图就常亮）。
- 恢复方式：仅把 `LIMITS.controlEnabled` 改回 `true` 并重新生成 `worker/contract.json`、重新构建前端，不做任何分支逻辑改动。待后续集中修复：队列重启丢控制图（`server/jobs/store.js` 的 `JOB_FIELDS` 缺 `control`）、工坊深度图 `source` 非图片 URL 导致切模式失败、控制图 128px 下限两端校验、已入队失败任务改走宿主 `retry(id)`。
- 验证：`test:client` 44/44、`test:host` 67/67、contract 6/6、Worker 825 通过，`npm run build:web` 通过。

### 性能统计本机 GPU 归因修复（2026-12-05）

- 修复本机 GPU 生图在「性能与统计」中显示「其他」接近 100%：协议桥此前只回传 `load_seconds`，未把 sd-server 的逐张生成耗时写入 `results[].seconds`，导致账本 `inferMs=0`，而前端只能把总耗时余量归入 `other`。
- 本机桥现通过轮询 sd-server 的 `loading / preparing` 阶段回填模型加载耗时，并按 `started → completed` 扣除加载与最终 PNG `encoding` 后回传单张推理耗时；批量返回时按张均分，保持汇总不超过实际生成耗时。
- 旧版本留下的 `local-gpu` 记录没有可回填的推理字段，看板对这类记录使用实测 `execMs - downloadMs - loadMs` 归入推理，其他来源仍不猜测缺失字段。
- 验证：`test/local-gpu-runtime.mjs` 与 `test/stats-logic.mjs` 覆盖完成态耗时、编码扣减与旧本地记录回退。

### Phase 2A：ControlNet `depth` 模式全栈开放（2026-12-05）

- 契约与资产：`LIMITS.control` 新增 `depth`（`localTypes.depth='depth'`、`modesIndex.depth=1`）；BigLust / Lustify / RealVisXL / WAI 四个 SDXL 预设的 `controlNetModes` 追加 `depth`，`worker/contract.json` 与 `models*.generated.js` 重新生成。ProMax 权重、Revision 与 SHA-256 不变，零新增模型权重。
- 极性双红线：`web/logic/control.js` 新增 `depthPixels()`，只做 BT.601 灰度，保留连续 0–255 灰阶，绝不复用 `lineArtPixels()` 的阈值压噪；默认 `invert=false / autoInvert=false`，仅手动勾选时输出 `255-gray`。`worker/inference/reference_codec.py::decode_control_image()` 只对 `lineart/scribble + invert=true` 反转，`depth` 无论 `invert` 真假都按原像素直传。
- 前端：左栏结构控制新增「深度图」模式；工坊空间工具在深度就绪后新增「作为姿势深度控图」——把已算好的深度场转成白近黑远连续灰阶 PNG，写入控制槽并回到创作台（当前预设不支持时自动切到声明 `depth` 的 SDXL 预设）。中英文字典同步补齐。
- 配方与校验：`shared/recipes.js` 新增 `CONTROL_MODE_RECIPES` / `validateControlModes()`，把「depth 白近黑远、不自动反相」写成可执行自检；`normalizeControl()` 与桥接层按契约放行 `depth`，未挂 ProMax 或非 SDXL 模型明确拒绝。
- 本机引擎核验（`95bb623`）：`controlnet union: num_control_types = 8`；`img_gen` 提交 `control_type="depth"` 出图 72.9 s，`generation_info` 记录 `controlnet::apply(..., type = "depth")`，无未知类型或静默回退；同 seed 无控制基线 MAE 46.194、`>30` 像素占 73.78%。产物在 `bench-results/depth-local-20261205/`。
- 本机真实链路验收：独立 Host + `POST /api/generate`（RealVisXL Q8、768×1024、5 步 / CFG 1.5、`depth 0.65/0.75`、`invert=false`）产出 `outputs/20261205-172934-j_ea011e9a/01.png`，任务 `done`、262.5 s，`meta.json` 完整记录控制参数；双人姿势 1:1 还原，无白线光晕与关节圆环。零云端费用。
- 验证：Worker **825/825**（`test_controlnet_polarity.py` 9/9）、契约 **15/15**、Node 全量 **116/116 步**、`depthPixels` 单测 4/4、前端与官网生产构建通过。

### 性能与统计看板打磨（2026-12-05）

- 紧凑看板恢复与「创作助手 / 本机模型」一致的内边距（`18px 22px 22px`），副标题不再贴边裁切；读数改成一张横向样张：次数 + 成功率当主角，唤醒 / 端到端耗时 / 最常用组合并列，`720px` 收成 2×1、`520px` 收成单列，390px 无横向溢出。
- 修复来源筛选自锁：候选改为取「同范围、不带 `provider`」的汇总（`providerOptionsOf`），选中 Kaggle 后「全部来源」与其它来源仍在；无筛选时复用同一次请求，不重复拉取。模型一律显示产品名（`presetLabelOf`，如 Z-Image Turbo），成功率按绿 / 橙档位上色。
- 图表收敛配色与刻度：耗时构成改为一条灰阶阶梯（排队最淡 → 加载最深）+ 推理绿 + 失败红，图例色块与分段共用同一组变量；趋势图补右轴中位耗时刻度、折线节点圆点与足够底边距，基线不再压日期；新增紧凑「失败诊断」卡，按根因优先稳定排序并显示次数 + 占比。
- 宽屏视图：排序表头改为真按钮（键盘可达）并与静态表头基线对齐；显存按 GB、`0ms` 归一、状态用成功 / 失败 / 取消胶囊，清空改用危险态胶囊；底部补「仅本机记录 · 遥测 · 账本体积」注脚。
- 验证：`test/stats-logic.mjs` 14/14、`test/check-client-stats.mjs` 7/7、`test/traces*.mjs` 18/18，`check-client-locale` 中英键同构通过；浅色 / 深色 / 英文与 390px 真实浏览器截图复核。

### 舞台动作坞高清放大收口（2026-12-05）

- 舞台图片工具注册表移除 `hires-fix` 即时入口，动作坞图片处理组收敛为「局部重绘 / 整图重绘 / 高清放大 / 扩图」四项；`web/studio/Stage.jsx` 去掉对应能力门控，`useImageTool` 的即时提交只保留 Real-ESRGAN 2× 高清放大。
- `studio.imageTool.upscale` 中英文案恢复为统一的「高清放大 / Upscale」，删除仅服务舞台即时精修的 `hiresFix*` 文案键；左栏 `2K · 精修`、`shared/hires-fix.js`、Host/Worker `hiresFix` 协议与历史回填/重试逻辑保持不变。
- 验证：`npm run test:client` 44/44 通过（含 `image-tool.mjs`、`image-tool-render.mjs` 与全部 `check-client-*.mjs`），`npm run test:contract` 6/6 通过，前端与官网生产构建通过。

### 性能埋点、本地账本与设置页数据看板（2026-12-05）

- 新增 `server/traces.js`：跨工作区追加写入 `%APPDATA%\aigc-studio\traces\runs.jsonl`，只保留白名单脱敏字段（prompt / 参考图 / 路径 / Token 一律在入口丢弃）；10 MB 滚动归档 `runs-YYYYMM.jsonl` 并只留最近 3 个归档；异步写失败静默记 debug，不影响出图主流程。
- `SessionManager` 在进入 `provisioning` 时开始计时、`ready` / `error` 时落一条 `session` 事件（含唤醒耗时、设备、显存总量与错误码）；`JobQueue` 在任务终态（done / failed / canceled）落 `run` 事件（排队 / 下载 / 加载 / 推理 / 总耗时、冷启标识、显存峰值）。
- 新增 `/api/traces/summary`（KPI、分段耗时、每日趋势、Provider / 模型排行、失败分布）、`/api/traces/runs`（分页明细）、`/api/traces/export`（JSON / CSV 脱敏导出）、`DELETE /api/traces`（清空）。
- 设置抽屉新增「性能与统计」页签：KPI 读数面、纯 SVG 分段堆叠条与双轨趋势图、常用组合排行、失败诊断与空态引导（读数面与图表在后续「性能与统计看板打磨」中收敛）；「展开宽屏视图」弹层提供 Provider × 模型对比矩阵（可排序）、失败诊断分布、可筛选 / 分页的最近运行明细、导出与清空二次确认。图表只用 CSS 变量配色，浅 / 深色主题与 `prefers-reduced-motion` 自动适配。
- 匿名遥测白名单新增 `session_ready` / `session_fail`；`generate_done` 增补分段字段、`generate_fail` 增补 `elapsedMs`；关闭遥测只停止上报，本地账本照常记录。
- `site/functions/schema.sql` 补齐唤醒 P50/P95 / 成功率、冷 vs 热分段拆解、唤醒与生图失败错误码排行等 D1 聚合 SQL。
- Worker 可选单列 `download_seconds`（本轮权重下载累计耗时，缓存命中为 0）与 `peak_vram_mb`（`max_allocated_mb`）；Host 缺省回退 `null`，看板据此把「下载」与「加载」拆开。
- 验证：新增 `test/traces.mjs`（13）、`test/traces-route.mjs`（1）、`test/traces-wiring.mjs`（4）、`test/stats-logic.mjs`（10）、`test/check-client-stats.mjs`（7）与真实浏览器 `test/browser-stats-check.mjs`（5，浅色 / 深色 / 英文 / 宽屏 Esc 焦点 / 清空确认）；Host 67/67、地方前端生产构建与官网 `npm run build` 通过、Worker 816 项与契约 15/15 通过。客户端整组 43/44，唯一失败 `image-tool.mjs` 来自本次工作之外、既有的 `shared/models.generated.js` hiresFix 未提交改动。

### 高分辨率生图基础与画幅/档位解耦（2026-12-04）

- 15 款本地模型新增统一的 `sizeRange`（长边、总像素与对齐步长）和 `recommendedMaxPixels`；生成阶段再与全部已登记 runtime plan 取交集为 `executionSizeRange`，公开预设、Host、本机 bridge 与 Worker 契约共用同一份可执行边界。
- 画面设置扩展为 8 种画幅，并加入独立的 1K / 1.5K / 2K 清晰度档位。档位按目标面积与当前画幅换算，只开放落在模型推荐面积内的选项；超出推荐面积的自定义尺寸显示风险提示，跨模型切换会保留画幅并回落到目标模型的安全范围。
- 普通生成、云端适配、历史回填、本机协议桥与 Worker 均按模型范围归一化；OpenAI、SiliconFlow、fal 的固定枚举通过 `sizeVariants` 在入队前落到真实输出尺寸，并保留用户原始画幅/档位供回填与重试，固定 API 的界面不再展示虚构档位或自由尺寸。
- 高分请求超过 1.2MP 时为实际执行的 Diffusers 管线幂等启用 VAE tiling + slicing；Host / Worker 保持单次 batch=1、逐张串行，并在高分图片之间释放 CUDA 分配器缓存。Worker 即使收到未登记模型，也受全局 4,227,072 像素与步长约束。
- 本机 `local-gpu` 首次进入高分请求时串行重启 `sd-server`，追加一次兼容参数 `--clip-on-cpu`（等价于 `--backend te=cpu`）并强制本次请求启用 VAE tiling；同一次本机服务内后续高分任务复用该进程。
- FLUX.2 Klein 4B/9B、Qwen-Image 2.1、Z-Image Turbo、Chroma1-HD 的 `sizeStep` 与 `sizeRange.step` 修正为 16px；SDXL 家族仍为 8px。

### ControlNet Prompt 与附件重跑记录（2026-12-04）

- 本地 Lustify DMD2 6 步复跑使用真人摄影正向 Prompt、`mannequin / doll / joint lines` 负向词，附件双人支撑姿势保持 768×1024；lineart / scribble `strength=0.45` 分别用时 119.5 / 109.4 秒。人物材质较旧人偶 Prompt 自然，但关节标记与姿势偏差仍可见。
- 云端最终用单台 Vast RTX 3090（实例 `64044769`）完成 BigLust 25 步 / CFG 5 的 resident 与 `cpuOffload` 实测：ProMax 2.51 GB 下载 160.5 s / 15.66 MB/s，BigLust 6.94 GB 下载 324.3 s / 21.41 MB/s；常驻首张 338.2 s（含加载），后续同参图 52–58 s，峰值 20,340 MiB；offload lineart 532.1 s、峰值 16,092 MiB，无 `cpu vs cuda` 报错；offload 与 resident 三组同参图 SHA-256 完全一致，进程退出后 GPU 14 MiB。
- 实机发现云端 Diffusers/ProMax 的**极性缺陷**：自动反色后的白线黑底会把 BigLust 压成扁平插画、头部变成帽状；原图黑线白底才恢复真人肤质/头发/光影，但会有白底线稿光晕。当前 Worker 只记录 `control.invert` 而未执行反转，后续需按后端区分极性或在 Worker 统一还原黑线白底。
- 本轮修复了测试夹具中的硬编码 `lineart`、300 s 首载超时、`nvidia-smi` 高频轮询、顶层 `daemon` 与 `worker.daemon` 双重模块、受控任务误释放管线、`HF_HUB_OFFLINE` 阻止 ProMax revision 解析等问题；offload 进程退出等待已改为 SIGKILL 后继续采样。
- 极性补丁落地：`worker/inference/reference_codec.py::decode_control_image()` 在 `lineart` / `scribble` 且 `invert=true` 时反转回黑线白底，`canny` 不变；新增 `test/worker/test_controlnet_polarity.py`，5/5 通过，相邻 `test_reference` 84/84、`test_reference_images` 36/36、`test_inference` 48/48 通过。真实控制图反转后与原图逐像素 `mean=0.0 / max=0`。
- 最终云端实例 `64076715`：BigLust 两张 `invert=true`（`0.65/0.55` 354.1 s、`0.70/0.75` 53.5 s，峰值 20,341 MiB）恢复真人面部/头发/服装；但白线光晕在 `end 0.55` 与 `0.75` 都仍存在，提前结束不能消除。WAI 26 步 / CFG 6 offload 两张（`0.65/0.55` 719.1 s、`0.70/0.75` 142.9 s，峰值 16,095 / 16,093 MiB）画面干净、无明显白边。实例最终 GPU 11 MiB，已确认缺席；GPU 名义 `$0.377`。
- 保险丝事故：65 分钟自动停机保险丝在 WAI 加载时误停实例；重启同一实例、保留磁盘与 WAI 13.8 GB 权重后原地续跑，未重建容器/未重下权重，最终结果完整。后续不再用该保险丝中断验收。
- **Phase 1 工程收口（2026-12-05 确认）**：双端契约、ProMax 加载、`from_pipe`、resident/offload、显存释放、极性补丁与 BigLust/WAI 实机闭环；BigLust 白线光晕、Lustify 6 步关节残留与 WAI 面部细节作为已知画质限制转 Phase 2，不阻塞工程收口。若“无白底线稿感”作为硬性 DoD，BigLust 仍保持 PARTIAL，不写成 PASS。
- Phase 2 方案 B 已立项（原生参考图 → SDXL img2img 两段式），不新增 ONNX；Depth/OpenPose 保留为按需扩展，后续单开任务。实测图、报告与 clean-up 文件在 `bench-results/controlnet-corrected-20261204/`。
- 附件双人立体人偶图原图（768×1024，511.4 KB）与反色控制图（768×1024，429.9 KB）已归档到 `docs/assets/controlnet/`，计划文档改为稳定相对路径并嵌入原图，不再依赖 `.tmp`。
- 验证：契约 6/6、客户端逻辑 105/105 与渲染外壳 80/80 通过；Host 全量、本机 GPU 运行测试与 Worker 793 项通过。2K 档位仍默认关闭，待具名 GPU 的显存峰值、耗时与画质证据回填 `recommendedMaxPixels` 后再开放。

### SDXL ControlNet Union ProMax 结构控制（2026-12-04）

- 四个 SDXL 预设（BigLust、Lustify、WAI、RealVisXL）新增 `lineart / scribble / canny` 结构控制能力；左栏新增单图控制槽，白底线稿自动反色、Canny 端侧提边并实时预览。
- 新增独立 `control` 请求契约与 Host/Worker 双重校验，和 `reference` / `references` 在 Phase 1 互斥；元数据只记录模式、强度、结束进度与反色，不落控制图 base64。
- 本机按需切换共享 ControlNet Union ProMax 权重（固定字节数 + SHA-256），提供独立准备入口；常规任务不挂 `--control-net`。云端按需加载 `ControlNetUnionModel` 并通过 `from_pipe` 复用 SDXL 底座。
- 验证：模型/契约生成与校验通过、Worker 787/787、前端生产构建通过；AMD Radeon 880M Vulkan + pinned `sd-server` `95bb623` 实际加载 ProMax 并完成 RealVisXL、修复后 Lustify DMD2 与用户附件人偶图测试。附件图反相后，Lustify 6 步 lineart / scribble（均强度 0.55、end 0.80）保留双人支撑姿势，但残留明显人偶关节圆环。Vast 严格 0/0 流量费 RTX 3090 上 ProMax 下载 91.3 MB/s、Worker `phase=ready` / `control=true`；HTTP smoke 因 BigLust 8 步低于合法最小 18 步被请求校验拒绝，未产生云端图片。实例 29.5 分钟后销毁，估算 GPU 费 `$0.1386`、流量费 `$0`。云端常驻/offload from_pipe 已在后续单实例 `64044769` 复测通过；WAI 暂缓，详见上方“ControlNet Prompt 与附件重跑记录”。重跑五项本机回归时，`local-gpu-variants`、`check-variants`（21/21）与 `model-preparation`（6/6）通过；`check-runtime-plans` 为 18/19（`sdxl-lightning` Host compatibility digest 漂移），`local-gpu-runtime` 有两项画幅步幅拒绝断言失败。

### 代码审计 Phase 2 架构整改（2026-12-04）

- P2-1：15 款模型完成 Core+Extension 迁移与四份按端投影；移除旧 `variants` / `legacyVariantsOf` 兼容层，`shared/variants.js` 改由 `runtimePlans[].presentation` 与本机资产清单构建，Host 变体清单单源化。
- P2-2：依赖精确固定或 `minVersion` 下界协商；Worker `/health` 上报 `execution_environment`；每次结果附带 `executionReport` 并写入 `meta.json` 与 `/history`。
- P2-3：`queue.js`（submit/dispatcher/progress/retention）、`app.js`（runtime/session bridge/routes）、`app-config.js`（1,438→776 行，按域拆分）与 `session.js`（Provider 能力钩子）完成拆分；顶层 `kaggle*.js` 迁入 `server/kaggle/`，`server/llm.js` 改名 `server/host-llm.js`，`isPlainObject` 单源到 `server/utils/object.js`。
- P2-4：`Workshop.jsx` 2,711→1,957 行（pixels/perception/depthFx/export 四个域 hook + 叶子画布，视差 rAF 下沉）；`useStudio` 引入 HostState 上下文、DOM ref 注册表与 400ms 草稿防抖；`/api/state` 轮询单源；`depthFxWebGPU` / `relightWebGPU` 共用 `webgpuContext.js`。
- P2-5：Electron `main.mjs` 拆分、`port=0` 启动、异步轮转日志、`docs/ARCHITECTURE.md` 同步；真实打包 `npm run pack` 与 `npm run test:packaged` 10/10 通过。
- 验证：`models:check` / `contract:check` / `test:contract`（5/5）通过，Host 63/63、Worker 787/787、本机 GPU 全通过、`build:web` 通过；客户端 37/42，剩余 5 项为改造前既有基线失败。真实 GPU 显存/OOM、WebGPU/WebGL 设备切换与 Salad/Private Worker 镜像升级仍需实机验收。

### 代码审计 Phase 0 / Phase 1 整改（2026-12-03）

- Phase 0 十项高危问题清零：HTML 不再暴露 Bearer Token（浏览器改用一次性票据换 Token）、本机 GPU 参数/进度/磁盘门槛修复、工作区切换事务化并同步队列/设置/日志/runtime.json、多风格 LoRA 与 Flux2 主 LoRA 修复、PID 身份校验、作品库读失败拒写、Provider 探测分流，以及 Electron 15 秒关停预算。
- Phase 1 完成客户端资源生命周期、后端文件/流/进程竞态、Electron IPC 与更新器状态机、前端鉴权/SSE/React 竞态、Worker 两级缓存与 hotswap/offload 梯度、契约驱动双端校验、本机 GPU 公式预算与 OOM 自动降档、MCP 行为对齐。
- 验证：契约 5/5、Worker 786/786、Host 62/62、本机 GPU 全通过、模型与契约一致性及前端构建通过。客户端 37/42 步，其余 5 项已在 `HEAD` 快照复现为既有精度标签与旧空白取景框断言，不计入本轮回归；真实 GPU 显存/OOM 与真实 WebGPU/WebGL 设备切换仍需实机验收。

### 创作助手选模与本机模型自动准备（2026-12-03）

- 明确指定 BigLust 等模型后，要求跨澄清保留；工具执行前阻止擅自换模。确认卡固定具体权重版本、步数和 CFG，Agent 按版本读取文件状态，避免原版质量 Q8 已下载却误报极速 DMD2 Q8 就绪。
- 缺少可下载的本机权重时，点击「下载并生成」立即创建任务，下载、校验和引擎准备完成后按原请求继续；期间修改表单不改变已提交任务。共享下载、取消等待、失败重试和重启确认恢复已覆盖，任务与关联下载不重复计数。
- 修正 Lustify 本机默认 DMD2 Q8 为 6 步、CFG 1.5；顶栏显示「极速/质量 · 精度」，UI 工具返回卡片后结束执行状态，并修复旧历史残留。
- 自动准备专项 6/6、版本契约 19/19、本机客户端 21/21、聊天 41/41、时间线 17/17、外壳 79/79、公共契约 15/15 及工作台/官网构建通过。Chromium 使用隔离文件与模拟推理走通确认到 PNG 落盘；未新增真实大权重下载或 GPU 画质验收。范围与剩余事项见 [交付记录](docs/archive/reports/AGENT_MODEL_PREPARATION_20261203.md)。

### 工作区稳定产物归档（2026-12-03）

- 分 8 个提交归档 55 个稳定文件：TRELLIS.2 完整接入/瘦身、Colab 申请恢复、本机模型管理、Lustify 定义、海报、Salad 检查、基准工具与整改规划。TRELLIS.2 实现已整合到本地默认分支 `7b98710`，已验收镜像 digest 保留。
- Worker 744/744、模型/契约与生产构建、真实 TRELLIS.2 浏览器链路通过。离线全组首次 97/102；4 项在旧基线复现，Electron 图片冒烟单独复测 5/5，未将全组记为全绿。正在变化的草稿、助手、自动准备模型和合集工作保留。见 [产物排查](docs/archive/reports/WORKSPACE_ARTIFACT_AUDIT_20261203.md)。

### 创作助手思考档位默认 low（2026-12-03）

- 创作助手未配置思考档位时，支持思考的模型默认以 `low` 运行，减少提案与改词环节直接凭直觉回答；显式选择 `off` 或模型不支持思考时仍保持关闭，`minimal / medium / high` 等显式档位优先。
- Agent 运行时 33/33 通过（新增默认 `low`、显式 `high` 与 `off` 三组请求断言），未新增真实 LLM 调用验收。

### 创作输入分层、完成绑定与作品集合（2026-12-03）

- 拆分创作输入与运行配置：精度、种子、步数、CFG 仍随表单提交，但单独切换不再标脏、不再生成草稿卡或分叉预览；草稿、脏判定与“生成新图”只跟随提示词 / 参考图 / 画幅 / 张数 / 风格等创作项。
- 新建画布任务完成后补齐“最后一厘米”：表单没有新改动时自动回填新图参数并绑定来源；用户已在写下一轮内容时保留输入并提示，不再停在“已选中但未绑定”的半状态。
- 保留草稿支持逐份放弃；草稿另存 localStorage，应用重启后仍可接着写（30 天过期）。工作台构建、草稿专项 32/32、纯逻辑 102/102、集合专项 2/2、Host 端到端 67/67、作品库原子写 15/15、契约 15/15 通过。
- 作品库新增“集合”：创建 / 重命名 / 删除、批量加入或移出、按集合筛选；`library.json` 持久化成员路径，删图自动摘除失效引用。批量选择新增“导出清单”与“导出 ZIP”（所选图片 + 同目录 `meta.json`），复制绝对路径保留。
- 客户端全量仍有 5 个与本轮无关的既有失败：`check-client-download-flow` / `check-client-quality-tiers` 的精度标签断言（实际显示“极速 · Q8 / 质量 · Q4”），以及 `check-client-tools` / `reference.mjs` / `import-client.mjs` 的舞台灵感墙替代空白取景框旧断言；草稿、助手、集合、作品库与 Host 用例均通过。

### 草稿卡去重与生成期残留修复（2026-12-03）

- 修复同一段提示词在生成任务旁堆出多张「保留的草稿」：精度档、画幅、种子等执行参数微调不再分裂出新的草稿卡，草稿以提示词（或参考图）为身份只保留最新一份，历史最多 8 份。
- 表单或助手发布成功后，同提示词的当前草稿与历史副本一并清理；恢复旧会话时同样折叠，避免跨侧栏切换后旧副本复活。点自己正在运行的任务卡且创作内容未变时保留当前精度，不再托管出草稿副本。
- 草稿专项 32/32（新增同提示词去重、运行卡精度、完成绑定、放弃与跨重启用例）、客户端纯逻辑 102/102、工作台与测试包构建通过；修复前用真实会话快照复现 3 张同提示词草稿，修复后恢复即归零，另一份不同提示词草稿保留。

### 创作助手方案选项卡（2026-12-03）

- 新增 `ui_offer_choices`：AI 可提供 2～4 个带简短说明的方案并标记一个推荐项，用户点选后直接继续对话，也可以通过「我有别的想法」回到输入框。
- 选择后保留问题与「已选择」记录，自由回复会收起旧选项；防止连点重复请求。选择方向继续遵守既有生成确认与探索预算规则。
- 同轮图片及查看大图等操作与选项一同保留；SSE 与 JSON 回退响应均可恢复方案卡和图片。支持中英双语、浅深主题、键盘操作与至少 44px 的自定义回复点击区域。
- 聊天渲染 40/40、线程 16/16、Agent 29/29、Host 65/65 检查及应用/官网构建通过；真实 Chromium 验证桌面、390px 窄屏、连点、自定义回复和图片保留。预览使用受控响应，未新增真实 LLM 或 GPU 出图验收。协议见 [SPEC](docs/SPEC.md#post-apiagentchat)，实现说明见 [AGUI 记录](docs/archive/completed-plans/LLM_CAPABILITY_AND_AGUI_PLAN.md#七方案选项卡2026-12-03已实施)。

### TRELLIS.2 4B 云端 PBR 与实机验收（2026-12-03）

- 新增独立 TRELLIS.2 512/2K PBR 运行时与工坊实验版选项，锁定主模型、辅助编码器和 16 个权重文件（11.01 GB）。Host 按模型能力拒绝错投；许可提示保留 DINOv3 辅助权重的独立条款。
- 独立镜像 `aigc-worker-3d:trellis2-sha-19df525` 已构建/公开发布（压缩 7.931 GB），修复派生 RoPE 缓存、`plyfile` 依赖及 Transformers 5.23 DINOv3 层命名。RTX 3090 同节点三次盾牌、雕塑、机器人 PBR 全部成功；缓存请求 140.65–146.26s（含装配 93–107s），PBR 结束分配/保留显存 8/24 MiB，返回 2D 10.01s。
- 五份实际 GLB 的六显示模式、四方向材质预览与 320px 缩略图写回通过，实例和临时 SSH key 已清理。网格非水密且有 UV 接缝，保留实验版；不宣称生产拓扑或打印就绪。Worker 3D 53 项、Host 17/17、契约 15/15及工作台构建通过。
- TRELLIS.2 多阶段瘦身镜像 `trellis2-slim-sha-0d830ac` 已公开发布并验收：压缩 **3.787 GB（减少 52.25%）**、未压缩 rootfs 导出 **7.553 GB**，177 个 ELF 链接与首次 Triton JIT、五次实际 PBR/全部浏览器预览、同节点切回 2D 和资源清理通过。缓存请求 135.12–144.88s，PBR 结束分配/保留 8/24 MiB，返回 2D 10.41s；原 digest 保留回退，详见 [瘦身验收](docs/archive/reports/WORKER_IMAGE_SLIMMING_VALIDATION_20261203.md)。
- 提交级镜像来自隔离验收分支，默认分支合并与正式 Release Tag 尚待收口。Hunyuan 瘦身迁移与模型装配提速继续登记在 [瘦身计划](docs/plans/WORKER_IMAGE_SLIMMING_PLAN.md)。

### MOSS-Image / Krea 2 接入与九维样片（2026-12-03）

- 新增固定 revision、逐文件字节数及哈希校验的 MOSS-Image SFT / Krea 2 Turbo 云端文生图方案；Host 绑定执行身份并将摘要保留到产物元数据。MOSS 支持 16,000 字符输入包络（编码上限含模板 4,096 token），Krea 默认 8 步 / CFG 0，并展示 HF 授权与许可提示。
- 按 Kaggle → Salad 顺序验证：当前完整 BF16 方案无法用 Kaggle 双 T4 的显存相加执行；在 Salad 租用 RTX A6000，经私有 Worker 链路完成两款各 9 张、共 18/18 样本。模型卡海报、工作台九维预览与网站中英文展示已补齐，网站尚未部署。
- 修复 WSL2 上 `expandable_segments:True` 导致的 CUDA unknown error，保留用户显式分配器设置。九维单张推理耗时中位数为 Krea 50.99s、MOSS 66.86s；本轮估算 $0.2193，容器已清理。资源观测不视为最低硬件保证，两款仍为 `registered / autoRecommend:false`，发布镜像、本机和 Krea 2K 待验收。
- 隔离验证：契约组 5/5、客户端逻辑 102/102、工作台与网站构建、样片完整性及浏览器检查通过；外壳测试 59/79，与 `15ddb40` 基线失败项一致。代码提交为 `afd2ab0`、`70c71fa`；详见 [接入记录](docs/archive/reports/KREA2_AND_MOSS_IMAGE_INTEGRATION.md) 与 [九维实测](docs/archive/reports/KREA2_AND_MOSS_IMAGE_9DIM_20261203.md)。

### 本机精度选择与下载队列状态修复（2026-12-02）

- 明确选择尚未下载的 Q8 也同步到生成表单；关闭重开模型卡、生成前拦截和下载请求均保留同一精度档。选择本身不启动下载，失败模型也须点击下载或重试按钮才重新准备。
- 本机生图模型与引擎下载纳入顶栏任务队列，显示档位、阶段、已下载量、总量和按进度采样的实际速度；切到作品库或工坊仍持续跟踪。未知总量显示不定进度，完成前不显示 100%，普通下载保持灰阶。
- 修复设置刷新覆盖在途目标、迟到响应覆盖取消、取消误触发自动选用及下载完成抢回新选择；取消失败保留真实下载状态，保存配置阶段禁止取消。生成重试提交成功后才移除原失败记录；本机待机不再显示云端启动文案。
- 下载专项 9/9、本机 GPU 20/20、来源切换 19/19、精度与双语检查及 Host 下载/多变体回归通过；真实 Edge 覆盖中文 1440×900 与英文深色 390×844，应用和官网构建通过。浏览器使用受控下载响应，未新增完整权重下载或真实 GPU 出图验收。全量回归及并行改动边界见 [交互规则与验证记录](docs/PROVIDER_INTERACTION_RULES.md#本机精度选择与下载队列2026-12-02未发布)。

### SaladCloud 切换模型与连接恢复（2026-12-02）

- 切换模型前检查容器显存、系统内存与临时盘，容量不足时先确认释放旧容器再重新申请；释放失败保留清理现场并中止新建。
- CPU 卸载模型按权重体积预留系统内存与工作区，Qwen-Image 2.1 从 24GiB 调整为估算 40GiB；已分配 Gateway DNS 仍须等待容器组 `running` 后才握手。
- 已就绪及切模型加载期间的 Salad 心跳丢失按持续时长恢复，默认保留 120 秒窗口；控制面暂时不可达不判为容器死亡。网关 HTML 与 curl 失败保留 HTTP / 网络归因。
- 相关 10 组离线回归通过；未重新租用 GPU 复现，最初断连是否由 OOM 引起仍未确认。故障时间线、只读资源核验与生效范围见 [排查记录](docs/archive/reports/SALAD_MODEL_SWITCH_INCIDENT_2026-12-02.md)。

## 0.18.2 (2026-11-29)

- 修复无 Pillow / `cp1252` 控制台与 Windows 短路径下的 Worker 单元测试及 `mesh3d.prune_cache` 路径比对问题。

## 0.18.1 (2026-11-29)

- 修复 Windows Server CI 环境（默认关闭系统动画）下 `test/helpers/lightbox-browser.cjs` 跳过入场位移动效及图片解码竞态导致 `check-client-lightbox.mjs` 失败的问题。

## 0.18.0 (2026-11-29)

在 `0.17.0` 基础上完成 **M4.4a 云端 3D 几何生成与 Three.js 交互预览**、**M3.4 本机 GPU 图生图/局部重绘与本地 LoRA / FLUX.2 本机四档**、**Delight 体验收口与工坊逐帧/材质查看**，以及 **算力切换、任务来源固定与本机模型准备边界重构**。

### Delight 体验收口、逐帧与材质查看及过渡动效打磨（2026-11-28）

- **创作与审阅体验**：新增灵感预览、种子骰子与按住对比原图；完善已选作品托盘、助手参数交接回执、本机模型工具入口与后台成图提醒，并清理舞台、工坊与完成通知的过渡动画竞争。
- **工坊逐帧与材质**：序列帧播放头与「完整图集 / 逐帧预览」切换集中至时间线并补齐键盘操作；PBR 查看增加反照率原色对照、光源复位与立即跟手，严格校验跨版本/同尺寸拼接。详见 [`DELIGHT_ITERATION_20261128.md`](docs/archive/reports/DELIGHT_ITERATION_20261128.md)。

### 算力切换、任务来源与本机模型准备（2026-11-29）

- 切换算力只更新查看与配置上下文，已有任务保留入队时的 `job.provider`；新来源任务按队列顺序执行，当前任务收尾后才切源。手动跨源连接与运行中重排以 `session_in_use` 拒绝，保留旧会话。
- 生成、启动、重排、图片工具与工坊提交共用来源保存等待逻辑，使用同步 ref 锁抑制重复提交；保存失败中止执行并保留错误，执行请求携带明确来源。
- 切到本机 GPU 保留当前模型、精度档与参数，不自动启动或下载。模型卡、算力面板和提交入口共用运行条件判定；缺模型或当前精度档时显示下载入口，下载开始、轮询、取消与选用固定使用同一精度档。
- 本机模型缺失使用独立 `local_model_missing`，错误卡直接定位对应模型和精度档下载。自动选源规则合并，成功提示等待保存成功后出现。
- 验证：新增客户端 17 项、队列/会话 7 项；`test:client` 34/34 步、`test:host` 51/51 步、`test:contract` 4/4 步与应用/官网构建通过。真实 Chromium 核对浅色、深色、1440×900 / 1024×768 的切换查看、生成拦截与 Q8 下载请求；未运行真实 GPU 生图。规则见 [`PROVIDER_INTERACTION_RULES.md`](docs/PROVIDER_INTERACTION_RULES.md)。

### M4.4a 云端 3D 几何生成、预览与工坊入口（2026-11-28）

- Worker 接入固定源码 / 权重 revision 与 SHA-256 的 Hunyuan3D-2mini：3.82 GB 合并权重、透明 RGBA 预检、5 步 turbo、网格简化及原始 GLB 二进制交付；任务间释放扩散 / 几何模型，专属缓存 LRU 默认 30 GiB。修复 Transformers 5 DINOv2 键名 / SwiGLU 兼容与 headless PyMeshLab 聚合导入问题，无需 CUDA 扩展或 libGL，基础 2D 镜像依赖清单未变。
- 工坊「游戏与 3D」与舞台动作坞新增「转 3D 模型」，支持输入缩放与来源版本继承、重复提交抑制、完成自动查看及后台不抢焦点；保持 `mesh3d` 为独立任务。Three.js 懒加载提供旋转 / 缩放 / 键盘操作、材质 / 线框 / 法线、复位与 GLB 导出；首次预览通过 `POST /api/mesh3d/preview` 写回 320×320 PNG，列表只显示静态缩略图。
- 真实 RTX 3090 同一透明盾牌 / seed 连续三次生成通过：每份 40,000 三角面 / 961,092 字节，缓存完整请求约 46s、峰值 4,241 MiB，Host 落盘 / 预览 / 缩略图写回均通过；实例及 Kaggle Kernel 已清理。`npm test` 86/86 步、Worker 683 项（3D 专项 38 项）、Host 3D 15/15 与构建通过，详见 [`专项验收`](docs/plans/M4_4_CLOUD_3D_PLAN.md#6-真实-gpu-验收与兼容修复2026-11-28)。
- 修复后 T4 性能、工坊真实点击提交、2D→3D→2D 混合切换、多题材质量与新 Worker 镜像发布仍待完成。当前为非商用几何白模，样例非水密，无纹理 / UV / PBR 或直接 3D 打印保证；SPAR3D 与旗舰 PBR 容器继续待实施。

### 个人创作闭环：本地 LoRA、重绘继承与 FLUX.2 本机四档（2026-11-28）

- 风格区支持选择/填写本地 `.safetensors` 文件，校验后以 SHA-256 资产 ID 托管；本轮仅供 `local-gpu` 使用，未实现远端文件上传。本机 HF 模型/LoRA 下载与 Salad 容器复用现有 HF Token。
- SDXL / RealVisXL / Z-Image 开放兼容风格 LoRA；舞台图生图/局部重绘快照继承 LoRA、挡位与步数/CFG，跨底座不兼容时明确提示，可仅为本次重绘移除。SDXL-Lightning 加速与风格使用两个命名适配器同时激活。
- Klein 4B 质量挡显式 BF16，极速挡显式 FP16 保持原行为；本机增加 `local-q4` / `local-q8` / `quality-q4` / `quality-q8`，VAE/Qwen3 共用文件和校验，setup、配置、门禁、会话、bridge 及产物均按实际挡位处理。核显/内存紧张只提示，质量生成预算至少 60 分钟。
- Salad 默认镜像锁定 `sha256:679870fa8e5c922f20f6661af9fae97029a0cde21deefa0dc2806dcd1be29f5a`（`manual-f310715`）；[CI](https://github.com/nanxfu/aigc-studio/actions/runs/46033794905) 通过真实 Diffusers/PEFT 微型 Z-Image 普通/GGUF LoRA 前向、重绘适配器继承与无卡 HTTP 冒烟。旧私有 Worker 需更新镜像。
- 验证：`npm test` 85/85 步、Python 672 项、模型/契约检查、应用/官网构建通过；Chromium 核对导入、Q8 准备、中英/深色/窄屏。未创建付费 GPU 容器，未跑完整模型真机出图；`recommendedLoras` 联动继续暂缓。
- 一并收口此前未提交的模型下载状态与 Agent 推荐门禁、下载取消/重试、既有质量抠图本机 CUDA 路由与依赖修补；桌面图片冒烟使用独立 Chromium 目录，避免与用户运行中的应用争抢单实例锁。

### M4.4a-1 图生 3D 契约与落盘（2026-11-27）

> 对应 [`M4_4_CLOUD_3D_PLAN.md`](docs/plans/M4_4_CLOUD_3D_PLAN.md) 的分段推进：先用零 CUDA 编译的轻量模型把「自有云 GPU 生成 `.glb` → 二进制回传 → Host 落盘 → Three.js 预览」的协议跑通，再上 24GB `devel` 容器。本条目只含 **a-1（契约与落盘，离线可验收）**，真实几何推理在 a-2 接入。

- **契约**：[`shared/contract.js`](shared/contract.js) 新增 `MESH3D`（模型目录 `hunyuan3d-2mini`、源图长边 256–1024、原始字节 ≤ 8 MiB、产物 ≤ 30 MB、`targetFaces` 4000–200000、`texture: false` 白模）；`REQUEST_TOOLS` 与 `PROTOCOL.daemon.requestTools` 增加 `mesh3d`，`daemonContract().limits.mesh3d` 下发远端并重新生成 `worker/contract.json`。3D 是任务不是通道，**不新增** `WORKSHOP.tools`，也不写 `meta.channels[]`。
- **远端校验**：[`worker/transport/validator.py`](worker/transport/validator.py) 新增 `tool=mesh3d`：不读扩散 `pipeline`，源图只收带 Alpha 的 PNG（RGBA / LA / P+`tRNS`），校验模型白名单、`targetFaces` 钳制与 `texture` 能力。[`worker/daemon.py`](worker/daemon.py) 新增 `run_mesh3d_job` 占位——a-1 阶段以 `mesh3d_unavailable` + `load_failed` 明确失败，不落进扩散分支；[`worker/jobs/artifacts.py`](worker/jobs/artifacts.py) 的 binary 模式支持 `glb_b64`（`0.glb` + `model/gltf-binary` + sha256）。
- **Host 落盘**：新增 [`server/mesh3d.js`](server/mesh3d.js)（GLB 容器校验与顶点 / 三角面 / 材质统计），[`server/output.js`](server/output.js) 在**创建目录之前**校验 3D 产物，写 `01.glb`、`meta.mediaType='mesh3d'`、`images[].mesh` 统计与 `meta.mesh3d` 参数；[`server/paths.js`](server/paths.js) 补 `.glb` / `.gltf` / `.bin` / `.ktx2` 的 MIME；[`server/jobs/queue.js`](server/jobs/queue.js) 增加提交与执行分支，`cloud-api` 与 `local-gpu` 在入队阶段直接拒绝，`fetchArtifacts` 按 `artifact_file` / 媒体类型保留 `.glb` 临时扩展名；[`server/jobs/validator.js`](server/jobs/validator.js) 与 [`server/jobs/reference-loader.js`](server/jobs/reference-loader.js) 共用 `validateMesh3dPngBuffer` 对 `image_b64` 与 `reference.path` 预检 Alpha 通道与 256–1024 边长。
- **错误码与文档**：`ERROR_CODES` 增 `mesh3d_invalid`（产物不是完整 glTF 2.0 容器 / 空网格），中英字典同步；[`docs/SPEC.md`](docs/SPEC.md) 补 `tool`、`mediaType`、`mesh3d_invalid` 与 3D 产物字段。
- **测试**：新增 [`test/host-mesh3d.mjs`](test/host-mesh3d.mjs)（12 项：binary `/artifact` 落盘与 meta / inline 回退 / `.glb` MIME 与 Range / 提交期与 `reference.path` 预检拒绝 / 来源门控 / `targetFaces` 钳制 / `saveTo` 补扩展名 / 截断产物不落盘 / `inspectGlb` 分支）与 [`test/worker/test_mesh3d.py`](test/worker/test_mesh3d.py)（27 项，含 mock daemon 的 3D 校验与 GLB 构造）；[`test/mock-daemon.py`](test/mock-daemon.py) 增加 mesh3d 分支与 `--mesh3d-truncate` 负向模式。`npm run test:contract` 15/15、`npm test` 81/81 步、`npm run test:worker` 668 项全部通过。

### M3.4 本机 GPU 图生图与局部重绘（2026-11-27）

> 对应 [`LOCAL_GPU_VULKAN_PLAN.md`](docs/plans/LOCAL_GPU_VULKAN_PLAN.md) §0.2：本机 Vulkan 从「只能文生图」补到「垫图 + 蒙版重绘」，并在 AMD Radeon 880M 上完成真机验收。

- **协议桥**：[`server/local-gpu/bridge.js`](server/local-gpu/bridge.js) 把 Host 的 `reference.image_b64` / `mask_b64` / `strength` 映射为 `/sdcpp/v1/img_gen` 的 `init_image` / `mask_image` / `strength`；强度按契约钳制（普通垫图 ≤ 0.9、带蒙版到 1.0，`null`/空值回落默认值），参考图只收 PNG / JPEG 并校验体积，失败在桥入口给出可读原因；请求体上限与远端生成请求同口径（32 MB）。
- **蒙版尺寸归一**：新增 [`server/local-gpu/mask.js`](server/local-gpu/mask.js)（纯 Node、零图像库）——读 PNG / JPEG 头部宽高（兼容连续 `0xFF` 填充字节），蒙版解码为灰度后最近邻缩放到与底图同宽高，再编码为 1 通道 PNG。sd.cpp 要求两者严格同尺寸（否则只报 `VAE encode failed`），而客户端涂抹画布长边上限 1024；实测 1024² RGBA 蒙版缩放到 1536×1024 约 93 ms。
- **能力位与门控**：[`models/realvisxl-lightning.json`](models/realvisxl-lightning.json) 打开 `supportsImg2Img` / `supportsInpaint` 并重新生成 `shared/models.generated.js`，舞台「整图重绘 / 局部重绘」与版本树（`meta.inpaint` / `strength`）复用既有链路；模型原生参考图、绿画布扩图与远端超分对 `local-gpu` 在入队及桥入口以 `capability_missing` 拒绝，不拉起本机引擎。
- **真机与测试**：512² 图生图 13.66 s / 局部重绘 14.49 s，768² 26.83 s / 30.18 s，Host 全链路 512² 14.63 s / 16.29 s；未涂抹区平均像素差约 2.2/255（潜空间混合后整体重解码，非逐像素保留）。`test/local-gpu-runtime.mjs` 覆盖字段映射、强度钳制与蒙版归一，`test/local-gpu-live.mjs` 增加半尺寸蒙版用例，`test/local-gpu-host.mjs` 覆盖 Host 全链路 `meta.inpaint` / `strength`；`test/jobs-wait.mjs` 45/45、`test/host-e2e.mjs` 65/65、`test/check-client-logic.mjs` 103/103 通过。

## 0.17.0 (2026-11-27)

在 `0.16.0` 基础上完成 **M3.4 本机多模型 GGUF/CUDA/Vulkan 闭环**、**M3.5 Phase D ModelScope 在线扩图 / 语义编辑 / 端侧超分**、**M3.6 SaladCloud 按秒容器**、**ModelScope 商业接口与 Hub 镜像源**、**出图极速/质量挡位联动与游戏风格 LoRA 锁定**、**Ubisoft CHORD PBR**，以及 **M4.2e 深度几何底座、空间滤镜与双轨动态打光**；同时补齐隧道心跳冷却与中英文 README / 官网版本同步。

### M3.5 Phase D：ModelScope 在线工具扩展与本机端侧超分（2026-11-27）

> 对应 [`MODELSCOPE_API_AND_LOCAL_UPSCALE_PLAN.md`](docs/archive/completed-plans/MODELSCOPE_API_AND_LOCAL_UPSCALE_PLAN.md) 的 S1 / S2 / S3：商业 API 从「文生图 / 参考图编辑」扩到绿边画布扩图，同时把 Real-ESRGAN 2× 超分下沉到本机 ONNX，不再依赖云端 GPU。

- **ModelScope 在线扩图**：[`shared/image-providers.js`](shared/image-providers.js) 为 `black-forest-labs/FLUX.2-klein-4B` 增加 `supportsOutpaint`、`1536×1024 / 1.6MP` 画布边界与受控 `fal/flux-2-klein-4B-outpaint-lora` 配置；[`server/image-api.js`](server/image-api.js) 只在该工具路径注入 `loras`，[`server/jobs/queue.js`](server/jobs/queue.js) 放行带 `sourcePath` / `outpaintContent` 的绿边画布，并按标准 `tool='outpaint'` 落盘。舞台扩图在 `cloud-api` + ModelScope 下自动选中该模型；其它云端模型给出明确切换提示。
- **语义编辑模型**：新增 `Qwen/Qwen-Image-Edit-2511`（参考图、2048 上限、约 75s），模型卡显示「语义编辑 · 非蒙版」；Agent Prompt 明确“只改涂抹区、周围完全不变”应切到 GPU Worker 的局部重绘，不得用云端参考图编辑冒充 inpaint。
- **本机端侧超分**：[`shared/local-models.js`](shared/local-models.js) 登记 `skillsafe-ai/realesrgan-x2plus` 的 FP16（33,771,615 B）与 FP32（67,076,136 B）ONNX，SHA-256 已锁定；[`web/logic/localUpscale.js`](web/logic/localUpscale.js) 实现固定 192px 瓦片、160px 步长、32px overlap、反射边界与 Hann 融合，WebGPU FP16 优先 / WASM FP32 兜底，支持真实下载与逐瓦片进度、取消。新增 `POST /api/local-upscale`，复用 `saveJobOutput` 写标准 `upscale` 子版本（`upscale: true`、`upscaleScale: 2`、`sourceImage` / `rootImage`）。
- **交互策略**：`cloud-api`、本机 GPU 或远端会话未就绪时，「高清放大」自动走端侧；Kaggle / Colab / 私有 Worker 已就绪时保留原 CUDA 超分快路径。舞台动作坞显示下载 / 载入 / 瓦片进度与取消按钮，完成后切到新子版本。
- **真机 / 浏览器验证（AMD Radeon RDNA 3）**：256×192 源图、2 块瓦片 → 512×384；WebGPU FP16 **4.99s**、WASM FP32 **31.05s**，两者都成功回传 `POST /api/local-upscale` 并写出 `upscale: true / upscaleScale: 2 / sourceImage / rootImage`；WebGPU 输出目视无接缝、无黑边。
- **测试**：新增 [`test/host-local-upscale.mjs`](test/host-local-upscale.mjs) 与端侧像素几何用例；`cloud-api` 覆盖 LoRA / 1536×1024 / outpaint 元数据，`image-tool` 覆盖云端扩图选模与请求体，`image-tool-render` 覆盖端侧放大不占队列。`npm run test:contract` 4/4、`test:client` 30/30、`test:worker` 639/639、`npm run build` 通过；`test:host` 46/47，唯一失败为本机已运行的 Electron 触发单实例锁（`smoke-image`），与本轮无关。

### M4.2e 深度几何、空间滤镜与双轨动态打光（2026-11-27）

> 对应 [`WORKSHOP_DEPTH_AND_LIGHTING_PLAN.md`](docs/archive/completed-plans/WORKSHOP_DEPTH_AND_LIGHTING_PLAN.md)：工坊从「平面 / 游戏资产」扩展到「光影与空间」，一次深度推理即可复用雾效、大气透视、景深、2.5D 视差与物理打光。

- **端侧深度底座**：[`shared/local-models.js`](shared/local-models.js) 新增 `da3-small-int8`（`ohaiibuzzle/DA3-ONNX`，37,027,601 B）。实际下载校验 SHA-256 通过，ONNX CPU 前向输入 `image [1,3,378,504]`、输出 `depth [1,378,504]`，约 `187.5 ms`；浏览器走统一 Inference Web Worker。新增 [`web/logic/localDepth.js`](web/logic/localDepth.js) 负责张量构造、分位归一与“远 = 大 → 近 0 / 远 1”转换。
- **契约与通道**：`WORKSHOP.tools` 扩展为 8 项，新增 `depth-fx` / `relight`；通道白名单新增 `depth / depthfx / relit`；`REQUEST_TOOLS` 与 daemon `requestTools` 增加 `depth / relight`，`WORKSHOP.depth` / `depthFx` / `relight` 登记模型、许可、参数边界与预览预算。
- **空间滤镜**：新增 [`web/logic/depthFx.js`](web/logic/depthFx.js)，纯函数实现深度采样、法线生成、雾效（预设色板 / 起雾距离 / 贴地低雾 / 聚散雾锚点 / 柔性画笔）、大气透视、点击对焦景深 / 移轴与 2.5D 视差。预览工作副本 512px（DoF 256px），取消按钮、Before/After 对比与像素锐化边界同步修整。
- **双轨动态打光**：新增 [`web/logic/relight.js`](web/logic/relight.js) 与 [`web/logic/relightWebGL.js`](web/logic/relightWebGL.js)，同一光照方程提供 WebGL 实时预览与 CPU 兜底；画布可拖动光源球、改色温 / 主光 / 轮廓光 / 环境补光，有 PBR 四通道时直接复用，没有时以原图 + 深度法线近似。GPU Worker 接入 IC-Light（`non-commercial` 静默标签），支持 prompt / steps / cfg / seed / preset。
- **落盘、心跳加固与版本树**：`server/output.js` / [`server/workshop.js`](server/workshop.js) 支持四个工坊算子；`depth` 任务保留源画面为主图，`depth / normal` 只进 `channels[]`；`relight` 以 `relit` 为主图。同步修复 `server/session.js` / `tunnel-watcher.js` / `health-monitor.js` 对失效 Cloudflare Tunnel URL 的指数退避冷却与最新 URL 选择。
- **UI**：工坊第三枚胶囊 `光影与空间`，深度状态条、四模式分段控件、雾效预设 / 画布锚点 / 画笔、景深对焦框、视差拖动、可拖动光球与 AI 光轨表单；中英文案各新增 70+ 键。
- **验证**：`npm run test:contract` 4/4、`npm run test:client` 30/30、`npm run test:host` 46/46、Worker 639/639 全部通过，并于 Kaggle 2×T4 完成 DA3Mono-Large（31.8s）、DA3-Large（23.1s）、MoGe-2 ViT-L（33.2s）与 IC-Light（48.9s）真机端到端与视觉验收（见 `bench-results/depth-relight-live/2026-11-27T11-04-48/report.json`）。

### M4.2f 工坊三层混合算力与通用本机 CUDA Runner（2026-11-27）

> 对应 [`WORKSHOP_HYBRID_COMPUTE_PLAN.md`](docs/archive/completed-plans/WORKSHOP_HYBRID_COMPUTE_PLAN.md)：工坊不再只有 PBR 能走本机，PBR / 高质量深度 / IC-Light 统一进入「端侧 ONNX → 本机 CUDA → 云端 GPU」三层调度。

- **统一能力矩阵**：[`shared/workshop-compute.js`](shared/workshop-compute.js) 新增 `WORKSHOP_COMPUTE_PROFILES` 与 `evaluateWorkshopCompute`，覆盖 `marigold`、`chord`、`da3-small`、`da3mono-large`、`da3-large`、`moge-2-vitl`、`ic-light`；统一输出 `localEligible / recommended / badge / reasonCode / needsDownload / downloadText`，并保留 `evaluateLocalPbr` 旧形状。
- **缓存状态与 UI**：`/api/local-models/hardware` 与 `/api/state.hardware` 返回 `localWorkshop: { envCached, cachedModels }`（旧 `localPbr.prepared` 保留一版）；PBR / 深度 / IC-Light 各显示「端侧秒算 / 本机 GPU 可跑 / 建议上云 / 仅云端」徽章。云端主来源 + 未缓存时先停云端，并给出非阻塞「切换为本机运行 / 继续用云端」提示，执行偏好按工具独立记忆，绝不修改全局生图 Provider。
- **通用本机 Runner**：新增 [`server/local-cuda-runner.js`](server/local-cuda-runner.js) 与 [`worker/local_workshop.py`](worker/local_workshop.py)，复用既有 `runtime/local-pbr/` 与 `uv` 环境；PBR 走 Marigold 双管线，深度 / IC-Light 直接复用 `worker/inference/game_ops.py` 的云端同源算法。执行前二次探测显存 / 内存 / 磁盘；Windows 用 `taskkill /T /F`，POSIX 用独立进程组回收 Python 子进程。
- **队列与验证**：`JobQueue` 统一接受本地 PBR / 深度 / IC-Light，共享串行槽位与取消信号；`test/host-local-pbr.mjs` 14/14、`test/check-client-workshop.mjs` 44/44、客户端全组 30/30 步、Worker 639 项与生产构建通过。真实 Chromium 核对 1440×900 / 900×560 三工具侧栏，无横向溢出；8 GB / 12 GB+ 本机 CUDA 性能复测留作发布前复核。

### 算力闭环与本机多模型推理（2026-11-26）

- **顶栏算力 Popover**：只展示已配置来源；单一来源不再渲染切换矩阵；本机 GPU 改为“引擎就绪 / 需配置”的人话状态，不再透出路径、环境变量或引擎报错原文。
- **设置页职责收口**：`云端算力` 更名为 `生图算力`；本机 GPU 仅保留引擎状态、显卡检测结论与共享模型目录；空闲关机 / HF Token 移入折叠高级区；本机模型页签只保留离线辅助组件与存储。
- **模型卡按需下载**：新增 RealVisXL V5 Lightning、FLUX.2 Klein 4B、Z-Image Turbo 三套可校验 GGUF；下载按 `presetId` 参数化，支持行内进度、取消、完成后自动选中，运行中的服务会在新模型提交时热切换。
- **跨卡自适应**：优先选择独显并显式传入 `--backend`；按显存分档选择磁盘分页 / CPU offload / 全显存加载与 VAE 分块。N 卡检测到独显时按需准备 CUDA 引擎与 cudart，A 卡 / 核显继续使用随包 Vulkan。
- **验证**：契约、客户端本机 GPU、运行时与全量 `npm test`、`npm run build:web` 均通过；Windows x64 的 AMD Radeon 880M 实机跑通 RealVisXL 512² / 4 步冷启动 **17.92 s**、热复用 **13.96 s**。

### M3.6 SaladCloud 按秒容器 Provider（2026-11-25）

- **正式 Provider**：新增 `salad` 算力来源与 `server/providers/salad.js`。按模型峰值显存从隐藏卡池选卡，默认 `medium` 档位；创建容器前先写待清理租约，`downloading / creating` 在同一机器 180 秒无拉取进度才自动 `reallocate`（最多 3 次），创建到 running 总预算 15 分钟；停止、失败与异常重启都会删除容器组，避免按秒计费持续燃烧。
- **零持久卷策略**：容器固定开启 `image_caching`，模型由 Worker 在首个任务命中时通过 `hf-xet` 现场拉取到 `/tmp/hf`；欧美优选区 `us / ca / de / nl / gb`，80GB 本地临时盘，不引入持久卷月租。
- **契约与凭据**：`shared/contract.js` 登记 `salad` 能力位、档位与资源边界；`Salad-Api-Key` 加密保存到 `credentials/salad.json`，公开视图只回 `hasApiKey`。新增只读路由 `POST /api/salad/probe`。
- **设置 UI**：设置 → 云端算力新增 SaladCloud 凭据区（API Key / Org / Project / 连接测试）与稳定性档位；`?` 说明单价、等待与抢占后重下权重的代价，显卡选型保持隐藏。
- **模型能力位**：`flux2-klein-9b`、`qwen-image-2.1`、`z-image-turbo` 声明支持 `salad`。
- **测试**：`test/salad-provider.mjs` 8 项、`test/check-client-salad.mjs` 5 项；覆盖加密落盘、隐藏卡池选择、容器规格、慢节点换机、teardown / 补清理、`awaitEndpoint` 会话握手与 API 401 归一。新增可选 `test/salad-live.mjs` 真机冒烟；已实测创建 / 换机 / 删除且无残留，当次镜像拉取超过 10 分钟，完整 `/health` 与扩展卡池压测仍待补。

## 0.16.0 (2026-11-24)

首个面向公开社区发布的完整多模态桌面工作台版本：在 `0.15.0` 基础上补齐 **M3.0–M3.3 协议 v2 / 私有 GPU Worker / MCP Server**、**M3.5 商业生图 API 与 Agent 视觉探索抽卡**、**M4.1–M4.2c 视频主链路与 6 项资产工坊**，以及 **GTM 中文官网与项目文档收口**。

### GTM 与发布收口（2026-11-24）

- **项目门面与评测文档**：大修根目录 [`README.md`](README.md)（补齐商业生图/视频 API、6 项资产工坊、11 家 LLM、MCP 与官网/5 篇指南链接），并将 9 维统一盲测提示词迁出至独立文档 [`docs/MODEL_BENCHMARK_PROMPTS.md`](docs/plans/MODEL_BENCHMARK_PROMPTS.md)。
- **版本收口与发布包**：全仓产品版本收口为 `0.16.0`（协议版本保持 `2.0.0`），预埋官网 Cloudflare Web Analytics 与 Umami 自定义下载按钮事件追踪，并同步准备 GitHub Release Notes 与分渠道首发文案包。

### M4.2c 工坊静默感知与极简引导（2026-11-24）

> 对应 [`docs/WORKSHOP_GUIDED_UX_AND_PERCEPTION_PLAN.md`](docs/archive/completed-plans/WORKSHOP_GUIDED_UX_AND_PERCEPTION_PLAN.md)：工坊的「类 Jev」感知层在本地静默工作，界面则收束成黑白灰工作室该有的样子——单行顶栏、工具分栏一次平铺、控件优先的参数卡、画布操作区一个接力胶囊。**Phase 1a** 落地感知底座与 Host 溯源；**Phase 1b** 按评审把初版 UI 收束回产品调性；**Phase 1c** 移除底栏、统一「应用即落盘」，并补齐版本树里的 `workshop` 语义；**Phase 1d** 收口切图与手动参数；**Phase 2** 接入端侧 L2 视觉感知，并在不打断用户的前提下渐进微调。

#### Phase 1a：感知底座与溯源

- **感知层（新模块）**：[`web/logic/workshopPerception.js`](web/logic/workshopPerception.js) 把三路信号融合成一份确定性输出（Choice 六类场景概率分布 / Noul 六个动作概率 / Score 专业倾向度）——`preset.sceneTags`（模型天生擅长什么）+ `rootPrompt` 原生提示词关键词 + 256px 采样像素特征（Alpha 占比、外框纯色度、主体色数与集中度、纯色像素占比、3×3 分块均匀度、序列帧空白格线、周期像素格）。纯函数、无 DOM、无网络、无模型，`<10ms` 出首屏态；提示词与模型标签只做加分，不越过强的图像证据。
- **契约（`shared/contract.js`）**：`WORKSHOP` 新增 `scenes`（`illustration_or_photo` / `isolated_prop` / `pixel_art` / `sprite_sheet` / `seamless_texture` / `flat_icon_logo`）与 `professionalThreshold: 0.45`。工具 id、通道白名单与保存契约完全不变。
- **Host 溯源**：[`server/output.js`](server/output.js) 的 `readHistoryItem` 追加只读 `rootPrompt` / `rootPresetId`——沿 `rootImage` 读根作品 meta 拿回原生提示词与预设 id（`memo.contexts` 缓存、600 字符截断、导入图与无上级根为 `null`），因为工坊保存会把 `params.prompt` 覆写成作品名或工具 id，当前 prompt 已不可信。`params.prompt` 的既有重现语义零改动。
- **模型资产**：`models/*.json` 允许可选 `sceneTags`（按契约白名单校验、去重、非空数组，[`tools/build-assets.mjs`](tools/build-assets.mjs) 投影透传），[`shared/models-guide.js`](shared/models-guide.js) 新增 `presetSceneTags(preset)`。首个使用者 `anima-turbo-v1.1`（`["illustration_or_photo"]`）。

#### Phase 1b：界面收束

- **单行顶栏 + 按领域分栏全平铺（[`Workshop.jsx`](web/studio/workshop/Workshop.jsx)）**：去掉「资产工坊 + 两行副标题」标题块与「返回创作」按钮（全局 TopBar 已常驻三段切换），顶栏压到单行约 46px；六个工具按 `平面与提取`（抹除背景 / SVG 矢量 / 无缝平铺）与 `游戏与 3D`（像素对齐 / 序列帧 / PBR）分栏**一次平铺**，组间用极小号组名与细竖线分隔，**不折叠、不下拉、不二级切换**，窄屏横向顺滑滚动；每个工具带 `<Icon>`，首推工具旁一枚轻量推荐点（不再是文字角标）。
- **切换动效**：工具条复用顶栏同源的 `useSlidingThumb` 滑动高亮胶囊（`--ofs-time-slide` / `--ofs-ease-spring`），左侧参数卡按 `key={tool}` 重新挂载并播一次 `--ofs-time-feedback` 切入过渡；`prefers-reduced-motion` 由 `base.css` 全局规则统一降到 0.01ms。
- **静默感知，前台不做选择题**：删除通栏 `.ofs-workshop-scene` 卡片、6 枚场景芯片与「手动覆盖 / 恢复自动识别」，`perceiveWorkshopWork` 同步去掉 `sceneOverride` 入参与 `overridden` 出参（分类器只做内部实现）；判定为完整画作 / 摄影且专业度低时，只在 `.ofs-workshop-canvas-stage` 顶部边缘飘一条半透明、可关闭（`✕`）的提示，带纯文字链接 `返回创作台精修 ›`（不放实心主按钮）。
- **参数卡说明（[`WorkshopParams.jsx`](web/studio/workshop/WorkshopParams.jsx)）**：说明与示意图收进参数卡标题右侧 `?` 按钮，**无本地记录时默认展开、可收起并记忆偏好**，展开后是「一句话说明 → Before/After 示意 → 识别场景解读」；像素格距 / 接缝 MAE / 帧尺寸保持单行轻提示；`ModelSelect` 许可移到「模型」标签行右侧（`免登录 · 极速 · MIT`），去掉灰色通栏协议块，`RMBG-2.0` / `Ubisoft CHORD` 的受限提醒只在**选中它时**以紧凑警告出现（`cutoutHint` / `pbrHint` 随之删除）。
- **示意图渲染修复（[`samples.jsx`](web/studio/workshop/samples.jsx)）**：修掉 `<Arrow x="56" />` 字符串传参导致 `x + 5.6` 变成 `"565.6"`、箭头头部飞出画布只剩横杠的 Bug（改为 `x={56}`，并在渲染测试里加断言防回潮）；`CutoutSample` 在棋盘格一侧先垫一层实心底色再叠主体，抠图后的椭圆不再透出格子。
- **底栏原位接力**：删除独立 `.ofs-workshop-handoff` 卡片行，底栏状态行右侧只放 **1 个**最匹配的接力胶囊（`继续：拆解 PBR 材质 ›`），`title` 带「为什么推荐 / 会先保存」；点击仍是**先落盘再切焦点**，版本树可追溯且不丢中间产物。
- **清理**：词典由 1298 键精简到 1277 键（删场景芯片、折叠开关、说明标题、协议长文等 21 个冗余键），[`workshop.css`](web/styles/workshop.css) 按新骨架重写（旧的分组开关 / 场景卡 / 接力卡样式全部移除），[`responsive.css`](web/styles/responsive.css) 同步收口。

#### Phase 1b 补丁：顶栏焦点与左栏高度（2026-11-24 二次打磨）

- **工具分栏各成一枚胶囊**：两个领域不再共用一条轨道——`平面与提取` 与 `游戏与 3D` 各自一枚独立胶囊（组名在胶囊最左，与按钮之间一条 hairline），胶囊之间留白分隔；窄屏仍整体横向滚动。新增 `.ofs-workshop-cluster` / `-cluster-label` / `-cluster-thumb`，移除旧的 `.ofs-workshop-tools-group` / `-tools-sep` / `-tools-thumb`。
- **选中项改成墨色实心胶囊**：原来白底 pill 落在 `#f4f4f6` 轨道上、明度差约 3%，几乎看不出当前工具；现在选中项是 `--ofs-accent-grad` 实心胶囊 + 反白文字（深色主题自动反相成浅色胶囊），推荐点也随底反相，成为整页唯一的强焦点。首帧未测量时由 `.is-on` 自带墨色底兜底，不会出现白字压在浅底上。
- **滑块支持多容器（[`useSlidingThumb.js`](web/studio/hooks/useSlidingThumb.js)）**：容器里找不到当前项时收起滑块（不再停在旧坐标），两枚胶囊各持一个实例；顶栏 tab 的行为不变。
- **最近作品高度封顶**：缩略图网格 `max-height: clamp(96px, 26vh, 208px)` + 内部滚动（允许最后一行露半格，常显细滚动条），作品再多也不会把工具参数顶出首屏；`本地上传` 从整行虚线按钮 + 一行说明收进该卡标题行（`+ 本地上传`），再省约 52px。
- **修掉模型许可占位符丢失**：`studio.workshop.modelLicenseInline` 词典值曾被写成 `{license}`，界面上只剩「MIT」；补回 `{grade} · {license}`（显示 `免登录 · 极速 · MIT`），并在渲染测试里断言许可文案必须同时含档位与协议，`zh` / `en` 的占位符集合也做了一次交叉核对。

- **工具链与测试**：[`tools/preview/app.jsx`](tools/preview/app.jsx) 补漏掉的 `workshop.css` 引入，[`tools/preview/scenarios.mjs`](tools/preview/scenarios.mjs) 新增 `workshop-tools` / `workshop-dark` 两个预览场景；[`test/check-client-workshop.mjs`](test/check-client-workshop.mjs) 重写为 15 项（单行顶栏结构、静默感知与轻提示可关闭、`?` 展开与箭头几何断言、底栏接力先保存），[`test/check-client-workshop-perception.mjs`](test/check-client-workshop-perception.mjs) 17 项（分组名改为 `plane` / `game3d`，并断言外部 `sceneOverride` 被忽略），[`test/host-workshop.mjs`](test/host-workshop.mjs) 15 项（根作品先验溯源）。`npm run test:client` 25/25 步、`npm run test:contract` 3/3 步、`npm run test:host` 37/37 步、`npm run build` 全绿；`tools/preview` 浅 / 深色对比图已重新截取。

#### Phase 1c：底栏取消（应用即落盘）与工坊版本语义

- **移除 `.ofs-workshop-foot`（[`Workshop.jsx`](web/studio/workshop/Workshop.jsx)、[`workshop.css`](web/styles/workshop.css)）**：整行底栏（保存到作品库 / 导出 ZIP / 状态行）删除，页面回到「单行工具顶栏 + 两栏主体」，画布与操作区吃满全高；后端 `GET /api/workshop/export` 契约与 [`web/api/workshop.js`](web/api/workshop.js) 的 ZIP 下载函数保留，只是不在工坊占 UI。
- **统一「预览不写盘，应用即落盘」**：调参只更新前端实时预览；本机确定性算子点「应用」、矢量点「生成 SVG」后直接 `POST /api/workshop/save` 落盘进作品库，随后切焦点到新作品（`actions.workshopSaved`）、发全局 Toast；保存失败保留当前结果，只在参数按钮下方留一行 `保存失败：原因`。GPU 算子（抹除背景 / PBR）仍是「提交任务 → 宿主落盘」，提交成功后由排队进度接上单行读数，完成走 Toast。`keepResultRef` / `keepToolOnNextWorkRef` 防止切焦点时清掉刚算出的结果或让感知改掉当前工具。
- **接力胶囊迁入画布操作区**：[`WorkshopStage.jsx`](web/studio/workshop/WorkshopStage.jsx) 的 `.ofs-workshop-canvas-actions` 同排左侧只放 1 个最匹配的下一步；应用即落盘后 `data-needs-save="false"`，点击直接带着已保存的新作品切工具、不重复保存，只有测试注入 / 老数据里未落盘的 `result` 才兜底先保存。
- **版本树独立 `workshop` 语义（[`web/logic/lineage.js`](web/logic/lineage.js)、[`VersionPanel.jsx`](web/studio/filmstrip/VersionPanel.jsx)、[`Filmstrip.jsx`](web/studio/Filmstrip.jsx)）**：`LINEAGE_KINDS` 增加 `workshop`，判定顺序改为 `upscale → outpaint → inpaint → workshop → img2img/text`，节点透传 `workshopTool` / `channelCount`；新增 `workshopToolOfJob()`（`remove-bg → cutout`、`pbr → pbr`），在途 GPU 任务的幽灵行也标成工坊加工。版本行按工具选图标、优先显示具体工具名，摘要显示「工具名 · N 通道」，不再把 `cutout` 这类英文 slug 当生成提示词。
- **修复两处体验缺陷**：
  - **胶囊滑块切换时文字与底色错位**：滑块改为 `background: #fff` + `mix-blend-mode: difference`（胶囊 `isolation: isolate`），文字不随选中态换色、由滑块就地反相——不再出现「白字先跑到浅色轨道上」，深浅主题自动反相；`useSlidingThumb` 在容器里没有当前项时停用过渡，焦点换回另一枚胶囊时直接落定，不从上一次的旧坐标滑进来。
  - **最近作品缩略图挤成一团**：4 列在 302px 侧栏里只剩 59px，`max-height` + 内部滚动还让最后一行露半格；改为 3 列 × 2 行、最多 6 张（`MAX_RECENT_WORKS`），卡片高度恒定、不再裁切，第 7 张起提示行改口「只列最近 6 张；更多在作品库」。
- **文案与测试**：删除保存 / 导出 / 状态行等 14 个失效键，新增 `appliedSaved` / `vectorizedSaved` / `sideHintMore` / `filmstrip.versionKind.workshop` / `filmstrip.workshopChannels`，`生成 SVG` 双语文案同步（zh/en 1268 键同构）；[`test/lineage.mjs`](test/lineage.mjs) 19 项（工坊节点 + 在途幽灵），[`test/check-client-workshop.mjs`](test/check-client-workshop.mjs) 19 项（应用即落盘成功 / 失败、SVG 落盘、GPU 参数、新位置接力、版本面板工坊行与幽灵行），[`test/check-client-logic.mjs`](test/check-client-logic.mjs) 增加「底栏键已清理」断言、渲染测试新增可选 canvas 替身（`createTestClient({ canvas: true })`）覆盖真实编码路径。

#### Phase 2：端侧 L2 视觉感知（2026-11-25）

- **可选感知端点（[`server/routes/workshop.js`](server/routes/workshop.js)、[`server/workshop-vision.js`](server/workshop-vision.js)）**：新增 `POST /api/workshop/perceive`。客户端只上传 `256×256×3` 的裸 base64 RGB，透明区域先合成白底、短边缩放并中心裁切；Host 严格校验尺寸、编码与 196 608 字节长度，不接收作品路径、提示词或版本树，也不解码原图。失败统一 `503 vision_unavailable`，客户端静默保留 L1。
- **模型与静态锚点**：运行时只加载 `Xenova/mobileclip_s0` 固定 revision 的 `vision_model_fp16.onnx`（22,876,479 B，SHA-256 固定），用 `onnxruntime-web` 单线程 WASM 输出 512 维图像嵌入；六类场景与六个 Noul 的文本锚点在开发期量化并固化为约 14 KB 的 [`shared/workshop-vision-anchors.generated.js`](shared/workshop-vision-anchors.generated.js)，不随运行时加载 85 MB 文本编码器。权重首次按固定 URL 下载到 `<workspace>/.aigc-studio/models/mobileclip-s0/`，校验字节数与 SHA-256 后原子落盘；Session 复用、推理串行、失败 60 秒冷却。
- **渐进融合（[`web/logic/workshopPerception.js`](web/logic/workshopPerception.js)、[`Workshop.jsx`](web/studio/workshop/Workshop.jsx)）**：L1 仍同步出首屏；L2 仅当 `top1 ≥ 0.5`、`top1-top2 ≥ 0.12` 且不推翻透明通道 / 像素格 / 序列帧格线 / 接缝等像素硬证据时覆盖语义场景，否则只补充可信 Noul。用户手动点过工具后迟到结果整体丢弃；换图立即 abort 并按像素对象身份丢弃旧响应；相同作品只允许一次 L2 自动落焦。任何失败不写状态、不弹 Toast、不禁用工具。
- **隐私与开关**：默认不携带任何原图 / 文件名 / 作品元数据出渲染进程，只有当前画面的 256×256 RGB 进入本机 Host。`AIGC_STUDIO_WORKSHOP_VISION=0` 可完全关闭 L2；`AIGC_STUDIO_WORKSHOP_VISION_MODEL=<path>` 可覆盖本地权重，供离线 / 内网镜像。
- **打包与依赖**：新增 `onnxruntime-web@1.22.0`；[`electron-builder.yml`](electron-builder.yml) 白名单携带 ORT 的 Node ESM 入口和单线程 WASM（`asar: false`），安装包不携带模型权重。
- **测试与限制**：`test/host-workshop-vision.mjs` 10 项、`test/check-client-workshop.mjs` 29 项、`test/check-client-workshop-perception.mjs` 25 项通过；Host 用例覆盖真实 FP16 前向（仅本机夹具存在时运行，默认 CI 不下载）。真实素材场景回归约 31/51，Noul 精选标签 27/27（覆盖有限，不作为通用准确率宣传）；FP16 前向约 235 ms，因此只做异步补证。权重受 **Apple ML-MobileCLIP License** 约束，当前不声明可商用。

### M4.2a/b 资产工坊与复合资产包（2026-11-23）

> 对应 [`docs/M4_VIDEO_AND_GAME_ASSET_PLAN.md`](docs/plans/M4_VIDEO_AND_GAME_ASSET_PLAN.md) 的 M4.2 后半段：出图之后的高频加工第一次有了落点——独立「工坊」页、复合资产包（一张作品带多通道）、纯本机确定性算子，以及走任务队列的抹除背景 / PBR 拆解。同时修复切视频工作台时的 `presetAvailableForProvider` 未定义崩溃。

- **修复（切视频工作台报错）**：[`web/logic/preset.js`](web/logic/preset.js) 用 `export ... from` 转发算力来源判定，但模块内的 `modePresetCandidateOf()` 会直接调用 `presetAvailableForProvider`；纯 re-export 不建立本地绑定，切「视频」时抛 `ReferenceError: presetAvailableForProvider is not defined`、界面无反应。改为先 import 再 export，并在 [`test/check-client-video.mjs`](test/check-client-video.mjs) 补带 `provider` 的候选解析回归用例。
- **契约（`shared/contract.js`）**：新增 `WORKSHOP`（六类工具 id、通道角色 / 格式白名单、保存与导出体积上限、像素 / 序列帧 / 平铺 / 矢量 / 抹除背景 / PBR 的算子边界与模型清单）与 4 条路由（`/api/workshop/save`、`/export`、`/vectorize`、`/op`）；`REQUEST_TOOLS` 扩展为五类（`generate / upscale / outpaint / remove-bg / pbr`），`daemonContract().limits.workshop` 随协议下发远端；新增 host 错误码 `vectorizer_unavailable`（503）。
- **Host**：新增 [`server/workshop.js`](server/workshop.js) 与 [`server/routes/workshop.js`](server/routes/workshop.js)——复合资产包落盘（主图 `01.png` + `<role>.<ext>` 通道 + `meta.channels[]`，`sourceImage` / `rootImage` 继承来源作品版本树）、ZIP 导出（复用 [`server/bundle.js`](server/bundle.js) 的纯 JS `createZip`，整目录打包）、SVG 矢量（[`@visioncortex/vtracer`](package.json) Node WASM，0 Python / 0 GPU，失败回 503）、GPU 算子提交（`remove-bg` / `pbr` 进现有串行队列）；[`server/output.js`](server/output.js) 的历史条目新增 `channels[]` / `workshop` / `workshopTool` / `workshopParams`，并支持 `results[].channel` 多通道落盘（第一个通道即画廊主图，PBR 四通道仍是一张卡）。
- **客户端工作台**：顶栏改为三段 `[创作 ▾ | 工坊 | 作品库]`（原「画廊」文案统一为「作品库」）；新增独立工坊页 [`web/studio/workshop/Workshop.jsx`](web/studio/workshop/Workshop.jsx) + `WorkshopParams.jsx` / `WorkshopStage.jsx` / `pixels.js`（预览与应用分离、棋盘格透明底、网格、2×2 平铺、逐帧动画、通道切换条、保存 / 导出 ZIP）；本机算法落在 [`web/logic/workshop.js`](web/logic/workshop.js)（像素网格探测、Oklab 调色盘量化、接缝 MAE 与余弦混边、序列帧切片与 atlas、平铺几何）；舞台动作坞新增第三组「抹除背景 / 进工坊 ↗」（[`ImageDock.jsx`](web/studio/stage/ImageDock.jsx)），视频作品仍不渲染动作坞。
- **导航细节**：从作品库 / 工坊单击「创作」直接回到工作台并保留上一次的创作类型（生图 / 视频），不再先弹类型菜单等二次确认；已在创作页时点「创作」才开合类型菜单。`check-client-workshop.mjs` 补两个视图来源的回归用例，真实浏览器冒烟 8/8。
- **M4.2b 专业加工**：像素对齐（边缘周期网格自动探测 + Oklab 中位切分 / K-Means 量化 + Alpha 硬边）、序列帧切片（网格 + 动画预览 + `atlas.json` + `spritesheet` 双通道）、无缝平铺（接缝读数 + 混边）、PBR 材质拆解（`Marigold` 基线 / `Ubisoft CHORD` 研究许可，albedo / normal / roughness / metallic 四通道切换条）。
- **GPU 后处理链路**：[`server/jobs/validator.js`](server/jobs/validator.js)、[`server/jobs/queue.js`](server/jobs/queue.js) 支持 `remove-bg` / `pbr`（模型白名单、源图边界、steps 钳制、结果按通道归一）；[`worker/daemon.py`](worker/daemon.py)、[`worker/transport/validator.py`](worker/transport/validator.py)、[`worker/config.py`](worker/config.py) 新增工坊分支（RMBG-2.0 / BiRefNet 抠图、Marigold PBR 四通道、`chord` 未接入时明确失败），执行结束统一释放模型与显存；[`test/mock-daemon.py`](test/mock-daemon.py) 同步支持两种工具。
- **文档与测试**：[`docs/DESIGN.md`](docs/DESIGN.md) 新增 §16「资产工坊」、[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) 新增 §2.25、[`docs/SPEC.md`](docs/SPEC.md) 补 4 条路由与 §5.26/§5.27；新增 [`test/host-workshop.mjs`](test/host-workshop.mjs)（14 项）、[`test/host-workshop-gpu.mjs`](test/host-workshop-gpu.mjs)（9 项）、[`test/check-client-workshop.mjs`](test/check-client-workshop.mjs)（10 项）、[`test/check-client-workshop-logic.mjs`](test/check-client-workshop-logic.mjs)（13 项）、[`test/worker/test_workshop.py`](test/worker/test_workshop.py)（36 项）。真实浏览器端到端冒烟（导入 → 四种本机算子保存 → SVG 通道读回 → ZIP 导出 → 动作坞进工坊）15/15 通过。
- **补修与真机 GPU 验收（Kaggle Tesla T4，2026-11-23）**：
  - 修复 [`server/paths.js`](server/paths.js) 缺 `.svg` MIME 类型（`image/svg+xml; charset=utf-8`）、[`Workshop.jsx`](web/studio/workshop/Workshop.jsx) GPU 完成后异步切换回 `source` 的竞态、[`WorkshopStage.jsx`](web/studio/workshop/WorkshopStage.jsx) 对 `svg`/`atlas.json` 通道的文本/图片预览支持、以及[`workshop.css`](web/styles/workshop.css)/[`responsive.css`](web/styles/responsive.css) 侧栏阴影裁切、窄标签省略、禁态按钮与窄屏工具条换行问题。
  - 修复真机暴露的两处 Worker 缺陷与一处分类缺口：[`worker/inference/game_ops.py`](worker/inference/game_ops.py) 的 Marigold PBR 改走 `iid_pipe.image_processor.visualize_intrinsics(...)` 并显式清理管线句柄、BiRefNet 输入张量对齐模型权重 `fp16` `dtype` 并在 `.sigmoid()` 后转回 `fp32`；[`worker/daemon.py`](worker/daemon.py) 的 `classify_workshop_failure` 接入 `is_gated_repo_error` 返回 `model_gated`。
  - 真机实测（[`test/gpu-live.mjs`](test/gpu-live.mjs) `--workshop`，768×768，`result_mode=binary` + `/artifact` SHA-256 校验）：`BiRefNet` 12.1s 完成 RGBA 去背（峰值显存 8889 MiB，前景实心 `alpha=255` 更干净）；带授权 `HF_TOKEN` 实测 `RMBG-2.0` 11.4s 完成（峰值显存 10193 MiB，外缘收紧更干脆；无授权时准确返回 `model_gated`）；`Marigold` PBR（4 步）35.2s 完成四通道（峰值 10837 MiB，`albedo/normal` 质量佳，`roughness/metallic` 在纯色棚拍背景道具上受限于 InteriorVerse 室内域先验）；释放显存后复测 `sdxl-lightning` 3.52s 正常出图不 OOM。已将 `WORKSHOP.cutout.defaultModel`（[`shared/contract.js`](shared/contract.js)）切换为免登录开箱即用的 `birefnet`，并在卡片与提示文案标注 `RMBG-2.0` 的受限授权要求。

### 交互收敛：草稿因果对齐、光桌分叉态与参考图飞入动效（2026-11-23）

- **左栏状态去横幅化**：移除 [`web/studio/Rail.jsx`](web/studio/Rail.jsx) 顶部「基于此图：…」「已修改… · 尚未生成」文字状态条（清理对应字典键与 `.ofs-tuning*` 样式），查看历史作品与开始改词时不再出现顶部警告条和输入跳动。
- **就地信号与顶/底分工**：
  - 顶部「提示词」标题行右侧在相对原作品有改动时给出轻量 `重置参数`（`.ofs-reset-params`，零额外行高），不给「提示词」分组亮圆点或变色；
  - 其余分组（「参考图 / 画面设置 / 排除项 / 高级参数 / 张数」）在相对原作品有改动时于标题旁亮起与胶片条同色系的 `.ofs-fieldset-dot`（纯逻辑 `formSectionChangesOf` 落在 [`web/logic/form.js`](web/logic/form.js)）；
  - 页脚保持单一主按钮，在改写态切为 `生成新图` / `生成新视频`，直接说明提交后果。
- **光桌分叉取景态**：[`web/studio/Stage.jsx`](web/studio/Stage.jsx) 在作品预览态且左栏存在未提交修改时进入 `.is-draft-fork`——原图相纸柔顺缩退微倾（悬停可回浮查看细节），前景叠出实时跟随目标画幅 `--ofs-fork-r` 滑移的虚线取景框 `.ofs-fork-frame` 与 `将生成新图 · {spec}` 徽标，点「重置参数」通过 `usePresence` 播 220ms 退场并回弹原图。
- **模型切换 / 设为参考图收口与抛物线飞入动效**：[`web/studio/useStudio.js`](web/studio/useStudio.js) 与 [`web/studio/hooks/useStudioForm.js`](web/studio/hooks/useStudioForm.js) 新增 `startNewDraftFromWork()`，在作品上切模型或点「设为参考图」时统一切入新建草稿并按能力位挂入参考图（[`web/logic/reference.js`](web/logic/reference.js) 拦截视频条目）；新增 [`web/studio/ReferenceFlyOverlay.jsx`](web/studio/ReferenceFlyOverlay.jsx)，当舞台作品显式加入支持原生参考的左栏/助手槽位时，播放 580ms 非线性抛物线（上抛 → 下落 → 回弹填充放大）副本飞入动效。
- **文档与测试**：同步 [`docs/DESIGN.md`](docs/DESIGN.md) §15 与 [`docs/SPEC.md`](docs/SPEC.md) §5.25；[`test/check-client-logic.mjs`](test/check-client-logic.mjs)、[`test/check-client-draft.mjs`](test/check-client-draft.mjs)、[`test/reference.mjs`](test/reference.mjs) 补充对应断言；`npm run build`、`npm run test:contract`（3/3 步）与 `npm run test:client`（22/22 步）通过。

### M4.2 视频舞台与抽帧接力（2026-11-23）

> 对应 [`docs/M4_VIDEO_AND_GAME_ASSET_PLAN.md`](docs/plans/M4_VIDEO_AND_GAME_ASSET_PLAN.md) 的 M4.2 前半段：视频产物第一次「能看、能玩、能接着做」——原生播放、逐分辨率读数、首尾帧一键取回成普通作品。

- **舞台播放**：视频作品在 [`web/studio/Stage.jsx`](web/studio/Stage.jsx) 用原生 `<video controls autoPlay loop playsInline preload="metadata">` 播放（`/api/file` 早已支持 Range 206 与 `video/mp4`），放大层同样换成 `<video>`；不再挂「点开大图」「对比原图」「以此图重绘」这些图片专属动作，动作坞整体让位。
- **抽帧接力**：新增 [`web/logic/video.js`](web/logic/video.js)（目标时刻 `frameSeekOf` / 产物命名 `frameNameOf` / 画布尺寸 `frameCanvasSize` / 可抽帧判定）与舞台抽帧条（`取首帧` / `取尾帧`）：渲染进程用 `<canvas>` 把该帧导成 PNG，经 `/api/import` 落成一张**普通作品**——之后既能进参考图槽做 I2V，也能直接开图片工具重绘，版本树与历史全部复用现有链路，Host 不依赖 ffmpeg。[`web/studio/useStudio.js`](web/studio/useStudio.js) 新增 `importFrame` action（复用导入预检与体积护栏）。
- **读数口径**：题注、胶片条、聊天气泡统一显示片长（`5 秒`）而不是生成耗时；聊天聚焦视图的视频结果换成带控制条的播放器，隐藏「继续涂抹」这类图像动作。
- **双模式工作台与视频创作体验完善**：顶栏新增 `[生图 | 视频]` 创作模式切换，与 [`ModelCardPicker.jsx`](web/studio/ModelCardPicker.jsx) 双向联动并恢复「本地 / 各服务商」主 Tab + 次级模态筛选条；视频左栏替换为「视频画幅」（含 `21:9`、挂首帧自动锁定）、一级展开的「视频参数」、带 `首帧 / 尾帧` 角标与「对调首尾」的首尾帧槽（过滤视频作品）；视频空白/等待态舞台改用暗色导演取景框与运镜灵感；修复请求体显式透传 `ratio` 防止 `21:9` 768p 被宽高钳制误判。
- **文档与测试**：[`docs/DESIGN.md`](docs/DESIGN.md) 更新 §14、[`docs/ROADMAP.md`](docs/ROADMAP.md) 与 [`docs/M4_VIDEO_AND_GAME_ASSET_PLAN.md`](docs/plans/M4_VIDEO_AND_GAME_ASSET_PLAN.md) 同步 M4.2 前半与 M4.2a/b 规格；[`test/check-client-cloud.mjs`](test/check-client-cloud.mjs) 与 [`test/check-client-video.mjs`](test/check-client-video.mjs) 补全二维模型卡、模式切换、视频画幅/首尾帧与导演取景框用例；`npm run test:client` 22/22 步通过，`npm run build:web` 构建通过。

### M4.1 硅基流动视频主链路（2026-11-23）

> 对应 [`docs/M4_VIDEO_AND_GAME_ASSET_PLAN.md`](docs/plans/M4_VIDEO_AND_GAME_ASSET_PLAN.md) 的 M4.0 / M4.1：把商业 API 从「文生图」扩展到「文生视频 / 首尾帧图生视频」，并让视频产物进入同一套任务、落盘、历史与舞台。

- **共享目录**：[`shared/image-providers.js`](shared/image-providers.js) 为硅基流动新增视频模型目录（现役 `MiniMaxAI/MiniMax-H3`，另保留 `Wan-AI/Wan2.2-T2V-A14B` / `Wan-AI/Wan2.2-I2V-A14B` 兼容条目、默认模型卡不展示），与生图模型共用 `cloud:<vendor>:<model>` 预设 id；新增 `cloudVideoPresetOf()` / `videoApiModelOf()`，预设带 `mediaType: 'video'`、`category: 'video'` 与 `video` 能力块（时长档位 / 分辨率 / 画幅 / 首尾帧上限）。模型卡按既有 `presetCategoryOf` 自动出现「视频」分类。
- **契约**：[`shared/contract.js`](shared/contract.js) 新增 `VIDEO`（5–15 秒、480p/768p、6 种画幅、15 分钟轮询预算、128 MiB 下载上限）与 6 个 `video_api_*` 错误码；[`server/image-api.js`](server/image-api.js) 的错误归一支持 `codePrefix`，视频复用同一套「余额 → 鉴权 → 限流 → 能力 → 其他」判定。
- **适配层**：新增 [`server/video-api.js`](server/video-api.js)：`POST /video/submit` → 轮询 `POST /video/status`（`InQueue` / `InProgress` / `Succeed` / `Failed`）→ 立即下载到任务临时目录。支持两种提交体形状：MiniMax 的 `duration` / `resolution` / `ratio` + `images[{ url, role }]`（首帧 `first_frame`、尾帧 `last_frame`，data URL）与 Wan 的 `image_size` + `image`（首帧 data URL，可带负向词）；结果 URL 过期前即时落盘，单拍轮询抖动不判死。落盘前用 `probeMp4Size()` 从 MP4 `stsd`/`avc1` 读真实宽高——传参考图时输出画幅由图片比例决定，不能按请求参数推算。
- **真机验收（2026-11-23，硅基流动 MiniMax-H3，480p / 5 秒）**：文生视频 389.2s 出片（含约 4s 排队）→ 864×480 / 756 KB；首帧图生视频 75.6s 出片 → 640×640 / 809 KB（首帧为 1024×1024，验证「画幅随图」）；两份 `.mp4` 均为 h264、5.17s，`ffprobe` 与 `probeMp4Size()` 读数一致。**Host 端到端**（起真实 `server/standalone.js` → 写入凭据 → 切 `cloud-api` → 提交视频任务）105.6s 完成：阶段「提交视频任务 → 生成中 → 下载中 → 完成」，产物 `01.mp4` 864×480 / 887 KB / `duration=5`，`/history` 条目 `mediaType=video` 且 `provider=cloud-api`，`/api/file` 带 `Range` 返回 `206 video/mp4`。产物样张仅本地保留（`.tmp/m4-live/`，不入库）。
- **队列与落盘**：[`server/jobs/queue.js`](server/jobs/queue.js) 新增视频任务分支（`mediaType: 'video'`、固定单条、参考图槽映射首尾帧、T2V 带参考图入队即拒），阶段依次为「提交视频任务 / 排队中 / 生成中 / 下载中」；[`server/output.js`](server/output.js) 支持写 `01.mp4`、`meta.mediaType = 'video'`、`images[].mediaType` / `duration`，历史条目同步透传；`saveTo` 按媒体类型补 `.mp4`，[`server/paths.js`](server/paths.js) 登记 `video/mp4` / `video/webm`。
- **界面**：模型卡视频模型展示单条估价与「时长 · 分辨率」，不再显示固定步数；左栏高级设置对视频模型切换为「视频参数」（时长滑杆 5–15 秒、480p/768p 分段、随机种子），固定时长模型只读展示；页脚改为「时长 · 分辨率 · 单条」并隐藏张数；舞台用原生 `<video controls autoPlay loop>` 播放，放大层同样可播放，胶片条与画廊卡片用首帧缩略图；表单快照 / 作品回填 / 重新生成补齐 `duration` / `resolution` / `mediaType`。
- **测试**：新增 [`test/cloud-video.mjs`](test/cloud-video.mjs) 6 项（视频目录与预设解析、MP4 容器宽高解析、MiniMax 提交体与首尾帧 role、Wan I2V 提交体、错误归一、JobQueue 端到端落盘与历史条目）；`npm run test:contract` 15/15、`npm run test:client` 21/21 步、`npm run test:host` 35/35 步、`python test/worker/run.py` 578 项通过。

### M3.5 Phase B/C：Agent 视觉回看与探索护栏（2026-11-23）

> 对应 [`docs/CLOUD_API_AND_AGENT_EXPLORE_PLAN.md`](docs/archive/completed-plans/CLOUD_API_AND_AGENT_EXPLORE_PLAN.md) Phase B / C。补齐「Agent 真的看得见图」与「授权后按硬预算自动抽卡」两块能力；`npm test` 57/57 步全绿。

- **视觉回看（Phase B）**：新增 [`server/agent/inspect.js`](server/agent/inspect.js) 与 `imagen_inspect` 只读工具。沿用 Host 零图像依赖原则（不引入 sharp / jimp / PIL），直接读产物字节转 pi-ai 原生 `image` 块，靠 `INTENT.inspectMaxBytes`（2MB）/ `inspectMaxImages`（4）与 `resolveOutputPath` 路径护栏控制成本；视觉门控由 pi-ai 在 LLM 边界完成（纯文本模型自动忽略），[`server/llm/config.js`](server/llm/config.js) 的 `piModelOf()` 接入全量 `pi-ai` 内置目录与推荐列表（未命中时才回退 `modelCapabilitiesOf`），`server/agent/tools.js` 新增 `content` 透传通道并补齐 `imagen_batch` 产图提取。系统提示 Layer 3 固化四维审图规范与「针对具体缺陷改词」要求。
- **探索护栏（Phase C 服务端）**：`ui_propose_explore` 方案卡（策略 / 轮数 / 总张数 / 预估费用）触发新的 `explore` SSE 事件；授权后 `exploreBudget` 经 `streamAgentChat` → `/api/agent/chat` → `agent.run` 全链路下发，运行时按轮数放大步数上限（封顶 40）、`beforeToolCall` 做单次前瞻余量拦截（失败提交不扣预算）、逐次累计产图数并发 `explore-progress`，达到 `maxImages` 发 `budget-exhausted` 并封禁后续生图工具同时保留最终文字总结轮，最终以 `stopReason='budget-exhausted'` 收敛。未授权时保持默认 6 步，不自动抽卡。
- **探索交互（Phase C 前端）**：探索卡展示硬预算胶囊与「开始探索」；点击后运行中助手气泡实时承接 `explore-progress` / `budget-exhausted` 渲染 `exploreProgress` 进度条与结束标记；多图结果网格新增「并排对比 / 回到网格」切换；聚焦视图新增「选这张继续做变体」，带图片路径回流新一轮对话；探索策略与预算经 `agentThreadMessages` 写回多轮上下文。双语新增 `studio.chat.explore.*`（1082 键同构）。
- **文档与测试**：[`docs/SPEC.md`](docs/SPEC.md) 补 3 个 SSE 事件与预算下发说明，[`docs/ROADMAP.md`](docs/ROADMAP.md) / 专项规划标记 Phase A/B/C 全部完成；`agent-runtime` 23 项、`chat-timeline` 13 项、`check-client-chat` 33 项、`host-e2e` 65 项（工具清单补齐 12 个）。

### 界面收敛：算力弹层与运行设置（2026-11-23）

> 一次只做「减法」的整理：两个界面的信息都在，但复述、嵌套与永远点不动的控件被拿掉了。

- **算力状态弹层**：从 [`web/studio/TopBar.jsx`](web/studio/TopBar.jsx) 拆出 [`web/studio/ComputePopover.jsx`](web/studio/ComputePopover.jsx)（顶栏只剩触发胶囊，弹层的取数、2 分钟节流静默刷新与呈现都归自己），面板收成四段「状态 → 额度 → 环境检查 → 动作」，一段一条发丝线：状态段把来源、设备、实测秒/张、闲置关机并成一行读数；额度段去掉重复的「3 / 30 小时 + 已用 3 / 30 小时」，Kaggle 只留环形仪表 + 已用/总量，Colab 的 CCU 改 56px 读数位（余额 <15 / <3 转琥珀 / 红，不再画没有分母的圆环）；环境检查三项全过收成一行「环境检查通过」，失败项才各占一行并带 `标签 · 读数`，「检查环境」降为这一行的三级动作；动作区只给当下可执行的一个（唤醒 / 关闭云端），不再摆永远置灰的另一半。配额读不到时整段换成回退说明，不再同时显示空环。阶段徽章与就绪态提示语删除（标签与读数已经说完）。
- **运行设置（云端算力）**：[`web/studio/settings/SettingsForm.jsx`](web/studio/settings/SettingsForm.jsx) 的来源 / 加速器 / 显卡改为统一的单选胶囊（原生单选点隐去，选中态只由底色 + 描边 + 字重表达，`:has(input:focus-visible)` 保留键盘焦点环）；Colab 授权块并入来源区块、去掉了「卡里套卡」与重复的「Colab Pro（需授权）」标题，状态胶囊挂到区块标题行右端；三步进度只在未授权时出现，已授权时下方只留一句「凭据保存在本机」；重复的「仅保存在本机 / 授权一次即可复用」脚注删除。
- **弹层修正（第二轮）**：Colab 余额已读到、耗速没读到时不再反过来说「还没读到额度」——额度面板改成按来源显式分支，缺哪一段就少一行；未启动的会话不再显示「闲置 30 分钟关机」（没有可关的东西）；授权成功时账号行省掉「账号」两字，把整行宽度让给邮箱，长地址不再被截断成 `xxx@gmail.c…`。
- **运行设置（续）**：Colab / 私有 Worker / 商业 API 三块共用一套 `.ofs-settings-block-head`（裸图标 + 来源名 + 一行状态 / 说明 + 可选状态胶囊），删掉两套几乎一样的头部实现与 28px 描边图标方块；来源胶囊改成两行式（名字 + 限定词，限定词 11px `ink-3`），四个来源并排成一行，名字统一取 `providerLabelOf`（与顶栏胶囊、状态弹层同名），因此删掉 `studio.settings.provider.{kaggle,colab,private-worker,cloud-api}` 四个长名键与 `studio.settings.cloudApi.title`；HF Token 占位符去掉与「来源：宿主配置」重复的「已配置」；折叠行补 32px 热区与悬停底色。
- **商业 API 区块（第三轮）**：四段灰字各压成一句——副标题改成功能口径「按张计费，不占用会话与队列。」，「模型在创作页顶栏的模型选择器里切换。」只在没有模型字段时出现（custom 端点自带说明，不再两句都说一遍），Key 状态去掉重复的服务商名（`硅基流动 已保存 Key` → `已保存 Key`），`Key 加密保存在本机，只用于直接调用所选服务商。` → `Key 加密保存在本机。`，能力边界压成一句「阶段 A 仅支持文生图；重绘、扩图等请切回 Kaggle 或私有 Worker。」。接口地址从「用动作当标签」改成字段行（`接口地址 + 当前端点 + 修改`），custom 端点始终展开；选中项不再显示「已配」角标（Key 行已经说了），外链「获取 Key ↗」降为次级字重，占位符不再重复「多个用逗号分隔」。
- **设计规范**：[`docs/DESIGN.md`](docs/DESIGN.md) 新增 §12「算力状态弹层」与 §13「运行设置（云端算力）」，§3 补单选胶囊的写法（含两行式与四列矩阵）。
- **预览与测试**：`tools/preview` 新增 `settings-compute*` / `settings-appearance` / `compute-popover-*`（离线 / 排队 / 失败 / Colab / Worker / 商业 API / 深色）场景，SettingsForm 首次有可截图的对版入口；`test/check-client-shell.mjs`、`test/check-client-kaggle.mjs` 的结构断言改为新骨架（健康卡 3 张 → 检查区 1 行）。`npm run test:client` 21/21 步通过；`npm test` 56/57 步通过，唯一失败项为 `smoke-image`（本机已有实例在运行，单实例锁按设计退出，与本轮无关）。

### M3.5 Phase A：商业生图 API（2026-11-23）

> 对应 [`docs/CLOUD_API_AND_AGENT_EXPLORE_PLAN.md`](docs/archive/completed-plans/CLOUD_API_AND_AGENT_EXPLORE_PLAN.md) Phase A：先打通「填 Key → 文生图 → 落本地 outputs」的主链路，Agent 看图（Phase B）与探索预算（Phase C）后续迭代。

- **契约与清单**：新增 [`shared/image-providers.js`](shared/image-providers.js) 作为商业生图服务商与云端模型的唯一来源（硅基流动 / fal.ai / OpenAI / 自定义 OpenAI 兼容端点），模型声明能力位（负向词 / 步数 / 引导强度 / 种子 / 单次张数 / 预估单价）；`shared/contract.js` 的 `PROVIDERS` 新增 `cloud-api`（`kind: 'cloud-api'`，0 秒就绪、无生命周期管理），并新增 6 个可执行错误码（`image_api_not_configured / unauthorized / rate_limited / insufficient_balance / unsupported / failed`）与双语文案。
- **云端模型进现有目录**：`presetById()` 支持 `cloud:<vendor>:<model>` 预设；`/api/state.presets` 在 `cloud-api` 下只下发当前服务商的云端模型，切回 Kaggle / Colab / 私有 Worker 时恢复本地 7 个 diffusers 预设。本地预设的缺省可用来源改为「除 cloud-api 外的全部来源」，避免商业 API 下出现「看起来可选、点了必失败」的模型卡。
- **执行链路**：新增 [`server/image-api.js`](server/image-api.js)（OpenAI Images / 硅基流动同步请求、fal 队列提交→轮询→取结果、成图下载与体积/类型护栏、上游错误归一）与 [`server/providers/cloud-api.js`](server/providers/cloud-api.js)（只校验服务商 / 模型 / Key，不产生远端会话）；`SessionManager` 为 cloud-api 提供「校验凭据 → ready」分支，不挂健康轮询、不写会话记录、不参与空闲关机；`JobQueue` 按 provider 分流，逐张请求并复用 `saveJobOutput` / 版本树 / 交付路径。
- **能力门控**：阶段 A 只支持文生图；扩图 / 超分 / 参考图 / 局部重绘在入队阶段返回 `image_api_unsupported` 并提示切换算力来源，不静默丢参数。模型不支持的负向词 / 步数 / 引导强度也不下发，`meta.params` 里记 0 / 空串。
- **设置存储**：`app-config` 新增 `compute.imageApi`（vendor / model / baseUrl）与加密凭据 `credentials/image-api.json`（按服务商分仓，切换服务商不丢上一家的 Key），公开视图只回 `hasApiKey` / `apiKeysConfigured`；`POST /api/app-settings` 新增 `imageApi` 白名单字段，`/api/state` 与 `/api/app-settings` 下发脱敏摘要。
- **设置界面**：算力来源新增「商业生图 API（按张计费）」；设置抽屉新增服务商 / 模型 / 端点 / Key 区块，隐藏空闲关机、HF Token 与预挂载，并说明阶段 A 的能力边界；模型不支持的参数在卡片上直接标注。
- **图片适配细节**：硅基流动按模型推荐画幅就近映射（Qwen-Image 16:9 → `1664x928`，Kolors 竖幅 → `720x1280` 等）；OpenAI 按比例映射到合法尺寸（`1536x1024` / `1024x1536` / `1024x1024`）；fal 队列在总预算内轮询，网络抖动不判死。
- **测试**：新增 [`test/cloud-api.mjs`](test/cloud-api.mjs) 8 项（清单与来源门控、三类厂商协议、错误归一、provider 凭据、SessionManager 0 秒 ready、JobQueue 端到端落盘与能力拒绝）与 [`test/check-client-cloud.mjs`](test/check-client-cloud.mjs) 3 项（设置表单脏判定 / 换服务商重置 / 设置抽屉渲染 / 云端模型卡）；`npm run test:contract` 15/15、`test:client` 21/21 步、`test:host` 34/34 步全部通过。

### GPU 运行时基线阶段 0（2026-11-22）

> 对应 [`docs/GPU_RUNTIME_BASELINE_PLAN.md`](docs/plans/GPU_RUNTIME_BASELINE_PLAN.md) §10 阶段 0：只做镜像与压测准备，不启动任何 GPU 实例。

- **镜像基线**：[`worker/deploy/Dockerfile`](worker/deploy/Dockerfile) 从 `nvidia/cuda:12.4.1-cudnn-runtime-ubuntu22.04`（Python 3.10）切到 `pytorch/pytorch:2.6.0-cuda12.4-cudnn9-runtime`（Python 3.11 + torch 2.6.0 + CUDA 12.4），base 经 `ARG BASE_IMAGE` 传入以便 CI 固定 digest；构建期断言解释器版本、`torch 2.6.0`、`torch.version.cuda == '12.4'` 与六个核心包的精确版本，任一不符即失败。
- **依赖锁定**：[`worker/requirements-gpu.txt`](worker/requirements-gpu.txt) 全部精确锁定（`torch==2.6.0+cu124` / `torchvision==0.21.0+cu124` / `diffusers==0.43.0` / `transformers==5.23.0` / `accelerate==1.15.0` / `peft==0.21.3` / `huggingface_hub==1.33.0` / `safetensors==0.8.0` / `pillow==13.0.0`），避免 pip 在构建期把预装 torch 换成新版。
- **容器权限**：镜像改为 **root 运行**，消除 `USER worker` 与 RunPod `/workspace`（`root:root`）的写入权限死锁（此前会静默回退 `/tmp/hf` 并写爆容器盘）；入口脚本的 `/tmp/hf` 回退只作为显式 `--user` 覆盖时的安全网，并新增一行 `cpu_offload` / `hf_home` 启动日志。
- **`cpuOffload` 压测开关**：新增 [`worker/inference/policy.py`](worker/inference/policy.py)（`auto` / `on` / `off` 纯函数）与 `worker_server.py --cpu-offload`（等价环境变量 `AIGC_WORKER_CPU_OFFLOAD`）；覆写在 `daemon.ensure_pipeline` 计算缓存键**之前**生效，切模式会重新加载而不是命中旧管线；`/health.cpu_offload` 上报 `{mode, source, effective}`。默认 `auto` 返回原 spec，缓存键与改造前逐字节一致。
- **CI 构建**：新增 [`.github/workflows/worker-image.yml`](.github/workflows/worker-image.yml)：清理 runner 预装工具链释放磁盘 → 离线基线校验 → buildx 构建（GHA 缓存）→ 体积闸门（压缩 ≤8GB / 未压缩 ≤10GB）→ 无卡冒烟（镜像内断言协议版本、Python 3.11、torch/diffusers/transformers 版本、`cpu_offload=off` 生效、Token 不进 `/health`、无卡时 `gpu_unavailable`）→ 推送 GHCR（`edge` / `sha-*` / `worker-v*` 版本号）。
- **离线校验**：新增 [`tools/check-worker-image.py`](tools/check-worker-image.py)（`npm run worker:check`），交叉校验 base tag、root 运行、依赖锁定与 Dockerfile 断言是否自洽、入口脚本 Token/`--no-install`、`.dockerignore` 与「海外节点不得设 hf-mirror」。
- **部署文档**：[`worker/deploy/README.md`](worker/deploy/README.md) 补充 GHCR 取镜像、镜像体积闸门、`cpuOffload` 开关与「RunPod / Vast 不要设 `HF_ENDPOINT=hf-mirror.com`」；`start-container.sh` 不再默认设国内镜像源，增量安装改为复用锁定清单。
- **测试**：新增 `test/worker/test_policy.py` 17 项（模式归一、优先级、覆写不就地修改、缓存键随模式变化、`build_pipeline` 直连路径）；`test_health.py` 补齐 `cpu_offload` 字段断言；`python test/worker/run.py` 566 项通过（24 skip）。
- **CI 实测闭环（2026-11-22）**：`worker-image` 在 GitHub 托管 runner 上构建通过（[run 45028811155](https://github.com/nanxfu/aigc-studio/actions/runs/45028811155) / [run 45030026313](https://github.com/nanxfu/aigc-studio/actions/runs/45030026313)）：**压缩 3.16GB / 未压缩 6.07GB**（闸门 8GB / 10GB），无卡冒烟通过；镜像 `ghcr.io/nanxfu/aigc-worker:edge`（`sha-e316532`，digest `sha256:0963c3aa…`）已公开可拉取。体积闸门同时修正口径：`docker image inspect .Size` 对拉取镜像等于压缩层之和，未压缩改用容器内 `du -skx /`。

### M3.2 云端协议 v2 / M3.3 MCP（2026-11-22）

#### M3.2 云端协议 v2（Host + Worker 步数）

- **二进制产物通道**：新增 [`server/net-stream.js`](server/net-stream.js)（流式写盘 + 边下边算 sha256 + 单段 Range 续传，fetch 失败降级 curl）；`server/remote.js` 新增 `downloadArtifact()` 与 `openEvents()`（SSE 解析、`Last-Event-ID`、断流不影响任务）。
- **能力协商**：`JobQueue` 用 `provider.binary/events` + `/health.capabilities` 双重确认；只有远端真的声明 `result_modes` 含 `binary` 才下发 `result_mode=binary`，旧 daemon / 旧 Worker 自动回退 inline，行为与 0.15 一致。Kaggle/Colab 的能力位同步打开（仍以远端自报为准）。
- **产物落盘**：`saveJobOutput` 支持 `result.tempPath`（binary 下载到 `%TEMP%/aigc-studio/artifacts/<jobId>/`），哈希不一致删除半截文件并重试；单张失败重试 2 次后报 `artifact_failed`（Host 按单张拆分远端 job，失败会明确报出而不是静默丢图），任务收尾统一清理临时目录。
- **扩散步数**：`Job` / `JobStore` 增加 `step/steps`，`/job` 与 `/events` 的 `progress` 同步下发；`worker/daemon.py` 按 pipeline `__call__` 签名注入 `callback_on_step_end`（旧管线回退 `callback`），1 秒节流、每张开始归零。
- **UI**：任务卡 / 进度胶囊显示「正在生成第 x/y 张 · 12/28 步」，超分等无步数任务保持原文案。
- **轮询兜底**：Host 的 `onProgress` 同时读取 `/job` 的 `progress.step/steps`，即使 SSE 被代理 100 秒超时切断（RunPod HTTP proxy）也能显示步数。
- **容器入口**：新增 `worker/deploy/docker-entrypoint.sh`，支持 `AIGC_WORKER_TOKEN` 环境变量与 `HF_HOME` 不可写时回退 `/tmp/hf`，便于 RunPod / Vast 直接跑镜像；选型见 `docs/GPU_PROVIDER_COMPARISON.md`。
- **测试**：新增 [`test/remote-v2.mjs`](test/remote-v2.mjs) 8 项（完整下载 / 206 续传 / 416 重下 / 哈希校验 / SSE 解析 / binary 落盘 / inline 兼容）；Python 全套 549 项通过（新增步数进度 3 项）。

#### M3.3 MCP Server

- **工具规格单源**：新增 [`shared/tool-specs.js`](shared/tool-specs.js)（名称 / 描述 / JSON Schema，纯数据）；`server/tools.js` 只按名称取规格并附加 `execute`，不再维护第二份描述。
- **发现文件**：新增 [`server/runtime-file.js`](server/runtime-file.js)；`server/standalone.js` 监听成功后原子写 `<dataDir>/runtime.json`（0600，含 `pid/port/origin/token/version/protocol/workspace`），正常退出删除（Windows 硬杀残留由 MCP 的 pid 存活检查识别）。
- **MCP 入口**：[`mcp/server.mjs`](mcp/server.mjs) 使用 `@modelcontextprotocol/sdk` 的 stdio 传输，7 个 `imagen_*` 工具映射本地 `/api/*`；只连回环、每次调用重读 runtime.json、Token 只放请求头、stdout 只有 JSON-RPC；`--print-config` 输出 Claude Desktop / Cursor 配置。
- **打包**：`electron-builder.yml` 的 `files` 已含 `mcp/**` 与 `shared/**`；`test:packaged` 增加 `mcp/server.mjs` 与 `shared/tool-specs.js` 存在性检查。
- **测试**：新增 [`test/mcp-server.mjs`](test/mcp-server.mjs) 9 项（initialize / tools/list / 生成 / 历史 / 取消 / stdout 纯净 / runtime 缺失）与 [`test/tool-specs.mjs`](test/tool-specs.mjs) 5 项（规格与注册面逐字一致）。

#### M3.1-c 真机部署（AutoDL）

- 新增 [`worker/deploy/start-container.sh`](worker/deploy/start-container.sh)：自动选数据盘（`/root/autodl-tmp` → `/workspace` → 当前目录）、复用/生成 0600 Token、预装 torch 时只增量装 diffusers、后台启动并等待 `/healthz`。
- `worker/worker_server.py` 新增 `--prepare-only` 与 `--preload-json`：无卡模式只装依赖 + 按白名单预拉权重，不启动 HTTP、不检查 CUDA。
- **状态（已冻结）**：AutoDL 实名后创建 `v-48g` 实例实测，因基础镜像 Python 3.8 不兼容及 `v-48g` 单价过高，68 分钟 0 产出后已关机止损并冻结 AutoDL 接入（见 [`docs/AUTODL_WORKER_RESEARCH.md`](docs/archive/research/AUTODL_WORKER_RESEARCH.md) §7/§9），转向 RunPod / Vast.ai 容器方案（见 [`docs/GPU_RUNTIME_BASELINE_PLAN.md`](docs/plans/GPU_RUNTIME_BASELINE_PLAN.md)）。

### M3.0 底座 / M3.1-a 私有 Worker 服务（2026-11-22）

- **产品版本与协议版本分离**：`shared/contract.js` 新增 `APP_VERSION`（`0.15.0`，与 `package.json` 一致）与 `PROTOCOL_VERSION`（`2.0.0`）；`daemonContract().version`、注入配置版本、`worker/daemon.py`、`worker/contract.json`、`test/mock-daemon.py`、`test/tunnel-probe.py` 统一为协议版本。客户端小版本升级不再要求远端 daemon / 私有 Worker 同步重装。
- **算力来源注册表**：新增契约 `PROVIDERS` 能力位（`kind` / `reattach` / `pendingCleanup` / `remoteShutdown` / `idleTimeout` / `logs` / `binary` / `events` / `owned`）与 `server/providers/index.js`；`server/session.js` 不再写死 `kaggle/colab`，长驻 Worker 走「连接 + 协议校验 + 健康轮询」，跳过 Kernel 目录、ntfy 会合与空闲关机。
- **会话记录 v1/v2**：Kaggle/Colab 仍写 v1；Worker 写 v2（`provider/endpointUrl/token/handle`），新客户端同时读取，v2 未知来源安全拒绝；恢复按记录来源切换 provider，Worker 不可达写入 `worker_unreachable` 并保留记录。
- **设置与模型能力域**：`SETTINGS.providers` 只含当前可选项（仍为 Kaggle/Colab），模型能力判定与展示名改用全部已知来源；Agent 工具与提示词里的「Kaggle GPU / Kernel」改为「当前算力来源 / 会话」；新增 5 个 Worker 错误码与双语文案。
- **测试**：新增 `test/session-worker.mjs`（注册表、记录 v2、fake worker 的 start/stop/restore、协议不匹配、token 不泄漏）；`npm run test:contract` 15/15、`test:client` 19/19 步、`test:host` 30/30 步、`test:worker` 528 项全部通过。

#### M3.1-a 私有 Worker 服务（Host 接入待续）

- **常驻入口**：`worker/worker_server.py` 可运行（默认 `127.0.0.1:8765`、Bearer 鉴权、`--token-file`/`AIGC_WORKER_TOKEN`、SIGTERM 优雅退出、stdout 只输出一行 ready JSON）；运行时启动抽到 `worker/runtime.py`，与 Kaggle/Colab daemon 共用 GPU 探测 / 依赖 / 预加载逻辑。
- **协议 v2 端点**：`/healthz`（免鉴权存活探针）、`/artifact`（单段 Range + ETag + sha256，`result_mode=binary` 时 PNG 落盘）、`/events`（SSE、15 秒心跳、`Last-Event-ID` 重放 200 条、并发 4 条）；`/health` 增加 `protocol_version / capabilities / hardware`；`/shutdown` 默认 403，仅 `--allow-shutdown` 生效。
- **产物生命周期**：binary 结果写入临时目录，`results[]` 只带元数据；任务淘汰与进程退出清理；同机多 Worker 只清自己的目录。
- **部署**：`worker/deploy/Dockerfile`、`docker-compose.yml`（`--gpus all`、模型缓存卷、healthcheck）、systemd 单元、SSH 隧道 / Caddy TLS 文档；`worker/requirements-gpu.txt`。
- **测试**：新增 `test/worker/test_protocol_v2.py` 18 项（产物落盘/Range/416/304、事件重放/上限、`/healthz`、关机闸门、`result_mode` 校验）；Python 全套 546 项通过。

## 0.15.0 (2026-11-22)

首个独立桌面端发布候选版本，包含完整的本地工作台、多后端云端 GPU 调度、创作助手与自动更新链路：

- **独立桌面客户端（M1 / M1.5 / M2）**：脱离 DSH 宿主的 Electron 桌面端，支持多工作区切换、`safeStorage` + AES-256-GCM 凭据加密、系统托盘防烧额度保护、后台完成桌面通知与任务栏角标。
- **云端 GPU 与多模型生态**：支持 Kaggle（CLI / 内置 OAuth）与 Google Colab 双后端；覆盖 `SDXL-Lightning`、`SANA-Sprint 1.6B`、`Z-Image-Turbo`、`Qwen-Image 2.1`、`FLUX.2 Klein 4B/9B`、`Anima Turbo v1.1` 等 7 套模型，支持文生图、局部重绘、高清放大、扩图（LoRA）与多图参考生成。
- **创作助手单轨化与智能调度（M2.5 / M2.6 / M2.7）**：接入 `pi-ai` / `pi-agent-core`，支持 11 家 LLM 服务商与模型自动拉取、共用参考图条、跨后端「切换并生成」一步到位、导入裸图焦点隔离锁定，以及按工作区隔离的对话持久化。
- **发布通道与应用内更新（M2.8）**：接入 GitHub Releases 自动化构建与产物校验（`latest.yml` + `.blockmap` + `SHA256SUMS.txt`），支持 NSIS 差分更新、活跃会话/任务安装防烧额度护栏、自定义 `https://` 镜像源，以及便携版/开发态只读降级提示。

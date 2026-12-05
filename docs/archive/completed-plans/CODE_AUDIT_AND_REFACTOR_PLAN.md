# AIGC Studio 全仓代码审计与架构整改执行计划

> **文档日期**：2026-12-03
> **适用对象**：Coding 专员 / 模块负责人
> **前置依据**：对 `server/`、`models/`、`server/local-gpu/`、`worker/`、`web/`、`shared/`、`electron/`、`mcp/` 及 `docs/ARCHITECTURE.md` 的全仓静态审计与源码核验。
> **状态**：整改规划；各问题在实施前仍须逐项复现并核对最新源码。本轮归档不代表整改已经完成，文中行号以审计时版本为准。
> **执行原则**：按 **Phase 0（P0 止血）→ Phase 1（P1 稳定性与模型调度）→ Phase 2（P2 架构演进）** 分批次提交；每个子任务独立可验证，**严禁破坏工作区中与当前任务无关的既有修改**。

---

## 0. Coding 专员执行守则与验证基线

1. **环境约定**（遵循根目录 `AGENTS.md`）：
   - Windows 下使用 `pwsh` 并显式传递工作目录，避免隐式依赖上一条命令的 `cwd`。
   - 修改 `models/`、`shared/` 或 `worker/` 契约后必须重新生成并校验产物；修改 `web/` 后必须验证构建。
2. **标准验证命令**：
   - 全量 JS 单元测试：`npm test`（或分组 `npm run test:contract` / `npm run test:client` / `npm run test:host`）
   - 本机 GPU 单元测试：`npm run test:local-gpu` / `npm run test:local-gpu:host`
   - Python Worker 测试：`npm run test:worker`
   - 模型与契约一致性校验：`npm run models:check` && `npm run contract:check`
   - 前端构建验证：`npm run build:web`

---

## 1. 已拍板的模型体系架构决策（ADR 摘要）

以下 5 项决策已与项目负责人最终确认，Phase 1 与 Phase 2 的所有模型相关改动必须严格遵循：

| 编号 | 决策主题 | 已拍板方案 | 落地阶段 |
| :--- | :--- | :--- | :--- |
| **ADR-1** | 模型元数据治理 | **按模型分目录的 Core-Extension + 编译期按端投影**：`models/<id>/spec.json`（引擎无关产品语义）+ `models/<id>/backends/{diffusers,sd-cpp,cloud-api}.json`（引擎资产）；`build-assets.mjs` 编译期交叉校验并拆出轻量前端包 `models.ui.generated.js`、本机包 `models.local-gpu.generated.js` 与 `worker/contract.json`，彻底废弃旧 `variants` 与 `local-gpu-assets.js` 的重复定义。 | Phase 2 |
| **ADR-2** | 多后端执行方案绑定 | **混合方案**：Salad / Private Worker 等可控容器走不可变镜像锁定（废弃运行期 `pip install -U`）；Colab / Kaggle / 本机走能力协商（`/health` 上报版本/显存）+ 版本下界（`>=`）+ 有序降级链，统一返回 `executionReport` 记录实际落地引擎/精度/offload。 | Phase 2 |
| **ADR-3** | 本机 GPU 显存与量化档位 | **公式预算 + 实测画像自降档叠加**：启动 `sd-server` 时结合 `modelBytes + encoderBytes + vaeBytes + activationOverhead(W, H)` 与可用显存动态计算 `--offload-to-cpu` / `--params-backend` / `--vae-tiling`；命中 `gpu-benchmark` 实测画像直接套用；遇 OOM 自动按梯度降档并持久化本地覆写。 | Phase 1 |
| **ADR-4** | Worker 管线缓存与 LoRA 调度 | **三层渐进方案**：(1) 必做：`pipeline_key` 拆为 `base_key + adapter_key`，底座命中时优先用 Diffusers 原生 `hotswap=True`（不支持架构回退受控 `unload + gc + empty_cache`），常用内置风格可用 `set_adapters()`，全局启用 `PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True`，并给模型哈希加 `(inode, mtime, size)` 缓存；(2) 显存降级梯度：`full CUDA` → `GGUF + model_cpu_offload` → `group_offloading`（避免默认走 `sequential_cpu_offload`）；(3) 可选门控：提供 `WORKER_MAX_CACHE_RAM_GB`（默认 `0` 关闭，仅 `hostRamGb >= 48` 且显式开启时允许 CPU RAM 留 1 个热备底座）。 | Phase 1 |
| **ADR-5** | 跨端参数校验统一 | **契约 JSON 驱动双端通用校验器**：将 `sizeStep`（8/16）、`promptMaxChars`、`stepsRange`、`supportedOperations` 全部下沉进 `worker/contract.json` 与 `shared/models*.generated.js`，`server/local-gpu/bridge.js` 与 `worker/transport/validator.py` 改为纯数据驱动校验，删除所有按 `loader`/`repo` 硬编码的 `if`。 | Phase 1 |

---

## 2. Phase 0：P0 立即止血（实锤 Bug / 安全漏洞 / 数据丢失）

> 目标：1~2 天内优先清零所有高危实锤缺陷，不做大范围重构，保持 diff 精准可控。

### P0-1：修复本地 Bearer Token 经 `/` HTML 泄露的鉴权绕过
- **位置**：`server/http-server.js:248-255, 292-295, 373-374`
- **问题**：免鉴权的 `GET /` 与 `/index.html` 直接把完整 `authToken: token` 注入返回 HTML（`window.__AIGC_STUDIO__`），本机任何进程无认证请求 `/` 即可提取完整 Token，架空 `/api/*` 鉴权与 `runtime.json` 的 `0600` 权限保护。
- **整改要求**：
  - Electron 托管模式下（`hosted === true`），停止在免鉴权 HTML 中注入 `authToken`，改为仅通过 `electron/main.mjs` 的 `webRequest` 请求头注入或 `preload.cjs` 安全桥接传递 Token；
  - 独立浏览器模式（非托管）如需自动登录，采用一次性短期启动票据（one-time nonce，换取 HttpOnly `SameSite=Strict` Session Cookie 后立即作废），禁止在免鉴权 HTML 中长期明文暴露 API Bearer Token。
- **验收**：`curl http://127.0.0.1:<port>/` 响应体中不包含完整 `authToken`；桌面端与浏览器端页面及 `/api/file` 均正常鉴权工作。

### P0-2：修复本机 GPU `--diffusion-fa` 去重条件恒为真
- **位置**：`server/local-gpu/runtime.js:195`
- **问题**：`!Array.isArray(config.extraArgs)?.some?.(...)` 对布尔值调用 `?.some?.()` 恒得 `undefined`，取反恒为 `true`，用户传 `--flash-attn` / `--fa` / `--diffusion-fa` 仍会重复追加。
- **整改要求**：改为 `const hasFaFlag = Array.isArray(config.extraArgs) && config.extraArgs.some((a) => a === '--diffusion-fa' || a === '--flash-attn' || a === '--fa')`，再用 `if (splitDiffusion && !hasFaFlag)`。
- **验收**：补充单测覆盖 `extraArgs` 含 `--flash-attn` 时不重复追加 `--diffusion-fa`。

### P0-3：修复本机模型下载进度 100% / 0 反置
- **位置**：`server/local-gpu/setup.js:202-204, 216`
- **问题**：`targetBytes` 累加的是**缺失**文件大小，L216 写成 `downloadedBytes: state.phase !== 'idle' ? state.downloadedBytes : engineBytes ? 0 : targetBytes`，把「待下载字节」当成「已下载字节」返回。
- **整改要求**：分别计算 `totalModelBytes`（清单总大小）与 `existingModelBytes`（已就绪文件总大小），idle 态 `downloadedBytes` 应返回 `existingModelBytes`（而非缺失的 `targetBytes`），`totalBytes` 返回 `engineBytes + totalModelBytes`（或按 UI 进度条语义统一 `downloadedBytes / totalBytes`）。
- **验收**：未下载模型返回 `downloadedBytes === 0`，完全就绪返回 `downloadedBytes === totalBytes`，部分下载返回已存在字节数；补充 `test:local-gpu` 用例。

### P0-4：修复已有模型因磁盘余量小于自身体积被拒绝启动
- **位置**：`server/local-gpu/probe.js:279-282`
- **问题**：`disk.freeBytes < model.bytes` 把**已在磁盘上**的模型体积当成剩余空间门槛（10 GB 模型在剩余 8 GB 盘上直接报错拒启）。
- **整改要求**：启动已有模型时，磁盘余量只需校验最小运行/临时输出缓冲门槛（例如固定阈值 `512 MB` 或 `1 GB` 的 warning/error），仅在**下载新模型前**（`setup.js`）校验 `freeBytes >= missingBytes + margin`。
- **验收**：磁盘余量 2 GB、模型体积 10 GB 时 `probe` 通过。

### P0-5：修复工作区切换导致队列、设置、`runtime.json`、日志四处分裂
- **位置**：
  - `server/routes/app-settings.js:89-110`
  - `server/routes/workspace.js:63-82`
  - `server/standalone.js:182-189`
  - `server/log.js:72` + `server/app.js:117`
- **问题**：
  1. `POST /api/app-settings` 切工作区后完全漏调 `queue.switchWorkspace()` 与 `settings.reload()`；
  2. `POST /api/workspace` 先 `isBusy()` 后跨两个 `await` 存在并发竞态，且 `catch` 吞掉 `Queue workspace is busy` 返回 200；
  3. 切工作区后不重写 `runtime.json`，导致 MCP 按旧目录读图；`activeFileLog` 未重新绑定到新工作区。
- **整改要求**：
  - 抽取单一事务化的 `switchWorkspaceAtomic(targetPath)` 服务函数，内部加串行互斥锁，依次执行：校验 `isBusy()` → `workspaceManager.switchTo()` → `queue.switchWorkspace()` → `settings.reload()` → `rebindFileLog()` → `updateRuntimeFile({ workspace })`；失败时回滚并返回明确 `409/400/500`，**禁止吞异常返回 200**。
  - `routes/workspace.js` 与 `routes/app-settings.js` 均统一调用该函数。
- **验收**：两条路由切工作区后，队列、设置、`runtime.json`、日志文件全部指向新工作区；有运行中任务时并发切换稳定返回 409。

### P0-6：修复 `styleLora` 导致 5 个 Diffusers Loader 抛 `TypeError` 及 Flux2 丢主 LoRA
- **位置**：`worker/inference/loaders/diffusers.py:261-268, 678, 866, 919, 947, 1045, 1123`
- **问题**：
  1. `len(local_styles) == 1` 无条件传入 `local_style_weight`，但 `SanaSprintLoader`、`QwenImage21Loader`、`Krea2Loader`、`Flux3Loader`、`MossImageLoader` 的 `construct()` 不接受该参数；
  2. `len(local_styles) > 1` 时的 `local_style_weights` 没有任何子类声明；
  3. `Flux2Loader`（L678）条件 `if lora is not None and not _has_style_lora(spec):` 在同时传主 `lora` 与 `styleLora` 时静默丢弃主 `lora`。
- **整改要求**：
  - 将本地风格 LoRA 权重应用统一收口到基类 `DiffusersLoader` 的后置挂载步骤（或统一通过 `inspect.signature` 校验/统一参数协议），支持单/多 `styleLora`；
  - 修复 `Flux2Loader` 同时存在主 `lora` 与 `styleLora` 时的多 adapter 叠加逻辑。
- **验收**：`npm run test:worker` 覆盖上述 5 个 loader 传 1 个和 2 个 `styleLora` 以及 `Flux2` 同时传主 `lora` + `styleLora`。

### P0-7：修复 Windows PID 复用误杀无关进程
- **位置**：`server/providers/local-gpu.js:58-75`
- **问题**：`cleanupOrphan()` 读取 `local-gpu-runtime.json` 残留 PID 直接执行 `taskkill /PID <pid> /T /F`，未校验进程身份。
- **整改要求**：记录并持久化 `{ pid, startedAt, executableName: 'sd-server.exe' }`；清理前先查询该 PID 的进程名/命令行（Windows 下可用 `Get-CimInstance Win32_Process -Filter "ProcessId=..."` 或 `tasklist /FI "PID eq ..." /FO CSV /NH`），仅当进程名匹配 `sd-server.exe` 时才执行 `taskkill`。
- **验收**：对非 `sd-server.exe` 的 PID 不触发强杀并安全清理过期 pid 文件。

### P0-8：修复 `library.js` 读盘瞬态异常后覆写清空用户收藏
- **位置**：`server/library.js:91-135`
- **问题**：`readLibrary()` 遇瞬态 `EBUSY`/`EPERM` 或解析错误返回空库 + `notes`，`setFavorite()` 与 `recordDeleted()` 未检查错误态即合并覆写 `library.json`，永久清空收藏。
- **整改要求**：区分 `ENOENT`（合法空库，允许初始化写入）与 I/O/解析异常（返回 `{ ok: false, error }` 或抛错，**禁止在读取失败时覆盖原文件**）；同时把写路径纳入与读路径一致的串行化保护。
- **验收**：模拟 `library.json` 读权限/JSON 损坏时，`setFavorite` 拒绝覆写并返回错误，原文件保持完整。

### P0-9：修复 `POST /api/probe` 在非 Kaggle 来源下穿透误调 Kaggle 探测
- **位置**：`server/app.js:568-676`、`server/routes/session.js:30`
- **问题**：`provider` 为 `local-gpu`、`private-worker`、`salad` 时穿透落入 `kaggleTransport.probeKaggle(ctx)` 并污染 `cache.probe`。
- **整改要求**：在 `probes.run()` 中显式按 `provider.id` 分派（或由各 Provider 实现可选 `probe()` 接口），仅 `kaggle` 分支调用 `kaggleTransport.probeKaggle`，其余返回对应 provider 的健康/探活结果或明确的 `not_applicable`。

### P0-10：修复 Electron 关机宽限期冲突（3s vs 10s）导致防烧额度被硬杀
- **位置**：`electron/server-host.mjs:34, 274-296` vs `server/standalone.js:43`
- **问题**：`STOP_GRACE_MS = 3_000`ms 远小于服务端 `10_000`ms 的关机预算，服务端还在发远端 `/shutdown` 或写 `pending-cleanup.json` 时即被 `taskkill /T /F` 强杀。
- **整改要求**：将 `STOP_GRACE_MS` 调整为至少 `12_000`ms（大于服务端 10s 预算留出余量），并补齐 `electron/main.mjs:1199-1217` (`failStart`)、`L1361-1374` (`smokeFail`) 的子进程树清理，修复 `restartServer()`（L1083-1090）与 `shutdown()` 的并发竞态。

---

## 3. Phase 1：P1 稳定性、显存治理与模型核心升级

> 目标：3~5 天内解决所有高危内存/显存泄漏、文件竞态、协议缺陷，并落地 **ADR-3 / ADR-4 / ADR-5**。

### P1-1：修复前端 ONNX 与 WebGPU/WebGL 显存永久泄漏
- **位置**：
  - `web/logic/localInference.worker.js:10, 33-63, 85-96`
  - `web/logic/localInference.js:16, 19, 135-175, 190-193, 255-259`
  - `web/logic/depthFxWebGPU.js:1078-1219`、`web/logic/relightWebGPU.js:471-591`、`web/logic/depthFxWebGL.js:896-956`
- **整改要求**：
  1. `localInference.worker.js`：`sessions` 改为容量上限 1~2 的 LRU 缓存（驱逐时 `await session.release()`），每次推理 `finally` 块中释放 `inputTensor.dispose?.()` 与输出张量；增加显式 `dispose` / `cancel` 消息处理；
  2. `localInference.js`：`ensureHostLocalModel` 增加最大超时与 `signal` 绑定；`runViaWorker` abort 时向 Worker 发送取消指令；
  3. `depthFxWebGPU.js` / `relightWebGPU.js` / `depthFxWebGL.js`：补齐并导出 `dispose()`（销毁全部 `textures`、`uniformBuffer`/`pointsBuffer`/`jfaBuffers`、`device` 或 WebGL context），并在 `Workshop` 卸载或切离深度/重打光工具时调用；为 `depthFxWebGL.js:942-945` 的 `isContextLost` 重试增加最大次数保护。

### P1-2：修复后端文件竞态、队列落盘可靠性与流/进程泄漏
- **位置**：
  - `server/chat-store.js:58-84`、`server/ui-state.js:61-86`
  - `server/jobs/store.js:16, 66-68`
  - `server/http.js:53-109`、`server/http-server.js:323-328`、`server/net-stream.js:173-189`
  - `server/jobs/queue.js:1567-1600, 2580, 2629, 2671`
  - `server/local-gpu/runtime.js:323-325, 346-366, 526-546`、`server/local-gpu/bridge.js:550-557`、`server/local-gpu/engine.js:108-113`、`server/local-gpu/loras.js:53-107`、`server/local-gpu/mask.js:184`、`server/providers/local-gpu.js:153`
- **整改要求**：
  1. `chat-store.js` / `ui-state.js`：移除读路径上的 `removeStaleTemps`（或仅清理 `mtime` 超过 5 分钟的陈旧临时文件且纳入 `serialize`），防止删掉并发写入中的 `.tmp-*`；
  2. `jobs/store.js`：改用 `server/fs-atomic.js` 的唯一临时文件名 + Windows 重试原子替换；评估 `.aigc` 目录向 `META_DIR`（`.aigc-studio`）迁移或兼容读取；
  3. `http.js`：`readJsonBody` / `readRawBody` 补监听 `aborted`/`close` 防止 Promise 永久挂起；`http-server.js:323` 静态文件流绑定 `res.on('close', () => stream.destroy())`；`net-stream.js` 把 `removeEventListener` 移入 `finally` 并在 `spawn` 前检查 `signal?.aborted`；
  4. `jobs/queue.js`：重试分支清空 `job.error` 且不在重试时上报 `generate_fail`；3 处 `generateTimeoutError()` 补传 `job` 参数；
  5. `local-gpu` 稳定性一揽子修复：
     - `runtime.js`：`waitUntilServing()` 超时后强制终止子进程；`child.once('exit')` 校验 `this.child === child` 再置空；缓存键补 `llmVisionPath`；
     - `bridge.js`：`changed` 判断补 `tokenizerPath` 与 `splitDiffusion`，并暴露取消路由打通 `runtime.cancel(id)`；
     - `providers/local-gpu.js:153`：`switchRuntime` 按目标 `presetId/configHash` 校验并发切换，避免返回前一次切换的旧 Promise；
     - `engine.js:108-113`：先将旧引擎 `rename` 到 `backup`，新引擎就位后再删 `backup`，失败则回滚；
     - `loras.js:53-107`：增加按 `dest` 的 `inflight` Map 去重下载，禁止复用来历不明的无校验 `.part`；
     - `mask.js:184`：`inflateSync` 传入 `maxOutputLength` 上限防止 PNG 炸弹 OOM；
     - `server/local-models.js:166, 222`：改为流式 SHA-256，与 `local-gpu/assets.js` 对齐，并修复 L354 误报文案。

### P1-3：修复 Electron IPC 安全边界与 Updater 状态机
- **位置**：
  - `electron/native-bridge.mjs:164-278`
  - `electron/updater.mjs:249, 273-281, 293-321`、`electron/main.mjs:1119-1129`
  - `electron/server-host.mjs:475-479`、`tools/dev.mjs:216-224`
- **整改要求**：
  1. `native-bridge.mjs`：所有 IPC handler 统一校验 `event.sender === mainWindow.webContents`；`aigc:show-item-in-folder` 拦截 UNC 路径（`^\\\\` / `^//`）并校验路径合法性；
  2. `updater.mjs`：`check()` 统一返回归一后的 `state`（避免暴露不可克隆的原始 `UpdateCheckResult`）；`download()` 增加同步锁防双击并发，且允许从 `status: 'error'` 重试；去重 `on('error')` 与 `.catch` 的双重状态广播；
  3. `main.mjs:1119-1129`：`installOnQuit` 判定前实时查询 `/api/state`（带短超时）而非依赖最多滞后 5s 的 `latestState`；`server-host.mjs:475` 消除 `#failStart` 异步覆盖 `stopped` 状态的竞态；`tools/dev.mjs` 退出时按进程树清理。

### P1-4：修复前端裸 `fetch` 鉴权遗漏、SSE 解析与 React 竞态
- **位置**：
  - `web/studio/workshop/Workshop.jsx:1563`、`web/studio/workshop/WorkshopStage.jsx:187`、`web/studio/stage/OutpaintEditor.jsx:95`、`web/studio/stage/Mesh3DViewer.jsx:22-32`
  - `web/api/resources.js:600-613`、`web/studio/hooks/useChatThread.js:223, 298-303`
  - `web/studio/hooks/useStudioForm.js:309-331`、`web/studio/hooks/useUpdate.js:81-129`、`web/hooks/useHostState.js:118-127`、`web/studio/ModelCardPicker.jsx:308-320`
- **整改要求**：
  1. 将 4 处组件裸 `fetch` 收口到 `web/api/`，统一附带 `authHeaders()`；`Mesh3DViewer` 挂载前判空 `host.current` 且检查 `signal.aborted`；
  2. `streamAgentChat` 兼容 `\r\n\r\n` 与 `\n\n` 事件分隔，在 `try/finally` 中安全释放 `reader`；`useChatThread` 卸载时调用 `stopAgent()`；
  3. `useStudioForm.js:309-331` 将 `setCleanBaseline` 移出 `setForm` updater 纯函数；`useUpdate.js` 改用 `useRef` 同步锁防双击并发；`useHostState.js` `resetHostStateStore` 补置空 `inFlightPromise = null`；`ModelCardPicker` 卸载清理 `openingTimerRef`。

### P1-5：落地 ADR-4（Worker 两级缓存 + LoRA `hotswap` + 哈希缓存 + Offload 梯度）
- **位置**：`worker/daemon.py:805`、`worker/inference/loaders/base.py:149-166`、`worker/inference/loaders/diffusers.py:801-807`
- **整改要求**：
  1. **权重哈希缓存**：在 `loaders/base.py` 为本地文件 SHA-256 增加 `(inode, mtime_ns, size)` 内存/磁盘索引缓存（对齐 `server/local-gpu/plan.js:12`），消除切回已缓存模型时重算 25GB+ 哈希的阻塞；
  2. **修复 GGUF `computeDtype` 硬编码**：`diffusers.py:801-807` 改为读取 `quantization.computeDtype` 配置（而非写死 `torch.bfloat16`），兼容 Turing T4 (`sm_75`)；
  3. **底座与 Adapter 两级缓存**：
     - 将 `daemon.py` 缓存键拆为 `base_key`（底座 + 量化 + offload + 加速选项）与 `adapter_key`（`lora` / `styleLoras`）；
     - 底座命中仅切换 LoRA 时：对支持 Diffusers 原生 `enable_lora_hotswap` 的 UNet/Transformer 管线优先使用 `load_lora_weights(..., hotswap=True)`；内置高频风格 LoRA 支持 `set_adapters()` 零延迟切换；不支持 hotswap 的架构或 Text Encoder LoRA 回退受控 `unload_lora_weights() + gc.collect() + torch.cuda.empty_cache()`；
     - 严禁在 `enable_model_cpu_offload()` 激活时手动对单个 LoRA 调 `.to("cpu")`；
     - Worker 启动入口默认设置 `PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True`（若未显式覆盖）；
  4. **显存 Offload 梯度**：默认按 `full CUDA`（24GB+ 且模型可全驻）→ `GGUF + model_cpu_offload`（16GB 主力）→ `group_offloading(offload_type="block_level")`（8~12GB 降级），不再默认落入 `sequential_cpu_offload`；
  5. **大内存门控可选 RAM 缓存**：新增 `WORKER_MAX_CACHE_RAM_GB` 环境变量（默认 `0` 关闭）；仅当 `hostRamGb >= 48` 且显式配置 `> 0` 时，允许将最多 1 个非活跃底座移至 CPU RAM 做 LRU 缓存。
- **验收**：`npm run test:worker` 通过；同底座切不同 `styleLora` 实测不再触发底座重载，连续切换 20 次无显存单调增长。

### P1-6：落地 ADR-5（契约 JSON 驱动双端通用参数校验器）
- **位置**：`tools/build-assets.mjs`、`tools/gen-contract-json.mjs`、`server/local-gpu/bridge.js:229-234, 467, 566-567`、`worker/transport/validator.py:742-789`
- **整改要求**：
  - 将模型级约束（`sizeStep: 8 | 16`、`promptMaxChars`、`stepsRange`、`cfgRange`、`supportedOperations: { img2img, inpaint, reference }`）统一导出至 `worker/contract.json` 与 `shared/models*.generated.js`；
  - `bridge.js` 与 `validator.py` 改为按模型契约做通用校验，删除 `validator.py:742, 776` 对 `moss_image`/`krea2`/`flux3` 的硬编码，删除 `bridge.js:467` 无条件 `inpaint: true` 和 L566 的 loader 字符串白名单。
- **验收**：`npm run contract:check` 通过；前后端、本机桥、Python Worker 对同一模型边界输入返回一致的校验结果。

### P1-7：落地 ADR-3（本机 GPU 显存公式预算 + OOM 自动降档持久化）
- **位置**：`server/local-gpu/runtime.js:152-156`、`server/local-gpu/probe.js`、`shared/gpu-benchmark.js`、`server/local-gpu/config.js`
- **整改要求**：
  1. 替换 `runtime.js` 中静态 `<8G / 8~14G / >=14G` 阈值，改为基于当前选中模型的 `modelBytes + textEncoderBytes + vaeBytes + activationOverhead(W, H)` 与 `vramFreeMb` 动态决策 `--offload-to-cpu`、`--params-backend (cpu|disk)`、`--vae-tiling`；
  2. 接入 `gpu-benchmark` 实测画像优先套用；若 `sd-server` 推理报 CUDA/Vulkan OOM，自动按 `开 vaeTiling → 切 cpu offload → 切 disk params` 降档重试一次，并将降档后的覆盖项持久化到本地模型覆写配置（同时记录提示供用户感知与一键重置）。
- **验收**：低显存（8 GB）加载大模型自动开启降档参数；高显存（16 GB+）加载小模型（SDXL Q4）不再无谓启用慢速降档。

### P1-8：对齐 MCP Server 与 `server/tools.js` 行为并修复容错
- **位置**：`mcp/server.mjs:64-75, 188, 312-366, 368-442, 514-516`
- **整改要求**：
  1. `imagen_recipes` 移到 `loadRuntime()` 之前执行，确保离线/未启动桌面端时可用；
  2. 复用 `server/app-config.js` 的 `defaultDataDir` 与 `server/image-meta.js` 的图片头解析，`inlineImages` 按真实魔数设置 `mimeType`（PNG/JPEG/WebP）；
  3. `imagen_batch` 改为调用后端 `POST /api/jobs/batch` 并校验 `LIMITS.batch.maxItems`，`imagen_generate` 对齐 `withPresetProvider` 逻辑；
  4. `waitJob()` 轮询遇到瞬态网络/5xx 抖动时进行有限退避重试（不直接丢 `jobId`），修正 401 误导提示文案。

---

## 4. Phase 2：P2 中长期架构演进与债务清理

> 目标：按模块分阶段演进，消除巨型上帝文件、统一元数据体系、同步架构文档。

### P2-1：落地 ADR-1（模型元数据 Core-Extension 分目录 + 编译期按端投影）
- **范围**：`models/`、`shared/local-gpu-assets.js`、`shared/image-providers.js`、`shared/contract.js`、`tools/build-assets.mjs`
- **目标结构**：
  ```text
  models/
    <model-id>/
      spec.json                 # 引擎无关产品语义（~80 行：文案、默认采样、画幅、能力边界、提示词配方）
      backends/
        diffusers.json          # Python Worker 资产、量化、loader、版本要求
        sd-cpp.json             # 本机 GGUF/TAE/minVramMb/文件 SHA256
        cloud-api.json          # 商业 API 映射（如适用）
  ```
- **编译期按端投影**：
  - `build-assets.mjs` 统一做跨文件 Schema 校验（彻底消除 `zimage` vs `z-image` 类命名漂移），并分别生成：
    1. `shared/models.ui.generated.js`（仅前端消费：剥离全部 Python `pipeline` 与权重 URL，体积缩减 ~90%）；
    2. `shared/models.local-gpu.generated.js`（本机 GPU 引擎消费）；
    3. `worker/contract.json`（Python Worker 消费）；
  - 完成全部 15 款模型迁移后，删除旧 `variants` 兼容层与 `shared/local-gpu-assets.js` 中的重复资产表，解耦 `shared/contract.js` 对全量 `models.generated.js` 的直接 re-export。

### P2-2：落地 ADR-2（多后端执行方案混合绑定）
- **范围**：`worker/inference/loaders/base.py:121-123`、`worker/pipeline_loader.py:23`、`server/runtime-plans.js`、`shared/runtime-plans.js`
- **整改要求**：
  - **可控容器（Salad / Private Worker）**：镜像构建期锁定全部 Python 依赖，移除运行期 `pip install -U diffusers`，保持 `planDigest` + 严格版本校验；
  - **动态环境（Colab / Kaggle / 本机）**：Worker `/health` 上报 `diffusers/torch/cuda` 版本、支持 loader 与显存；方案支持版本下界（如 `>=0.43.0`）与有序降级链；
  - 每次生成结果统一附带 `executionReport`（记录实际引擎、精度、offload 策略、是否降级），便于排障与性能对比。

### P2-3：后端 `server/` 目录规整与巨型文件拆分
- **整改重点**：
  1. **拆分四大巨型文件**：
     - `server/jobs/queue.js`（2,904 行，单方法 `submitValidated` 930 行）→ 按职责拆为 `submit.js`（校验与入队）、`dispatcher.js`（本地/远端/云端/工坊/3D 分派器）、`progress.js`（SSE 与输出拉取）、`retention.js`（回收）；
     - `server/app.js`（`createApp` 755 行）→ 拆出 `createRuntimeDeps`、`createSessionBridge`（消除 `Proxy` 穿透和未初始化闭包）、`registerAllRoutes`；消除 `statePayload()` 重复同步读盘；
     - `server/session.js`（1,541 行）→ 收敛状态机核心，将 `provider.id === 'salad' / 'colab'` 硬编码下沉为 Provider 能力钩子；
     - `server/app-config.js`（1,442 行）→ 按配置域拆分（凭证、Worker、本地 GPU、偏好）。
  2. **目录对称性规整**：
     - 将顶层 6 个 `server/kaggle*.js` 收敛入 `server/kaggle/`；`server/colab/provider.js` 与 `server/providers/` 统一注册风格（全工厂函数）；重命名顶层 `server/llm.js`（如 `server/host-llm.js`）以消除与 `server/llm/*` 的重名混淆；
     - 抽出公共 `server/utils/object.js`（消除 11 处重复 `isPlainObject`）并统一路由成功/错误响应信封格式；
     - 消除 `server/agent/runtime.js:143` 用中文正则切割工具描述的脆弱逻辑（改为结构化返回工具描述片段）；`server/routes/agent.js:220` 接入 `shared/contract.js` 的 `ROUTES`。

### P2-4：前端 `web/` 状态层解耦与巨型组件拆分
- **整改重点**：
  1. **拆分巨型组件与 Hook**：
     - `web/studio/workshop/Workshop.jsx`（2,802 行，99 Hooks，23 Effects）→ 按子域拆分为 `useWorkshopPixels`、`useWorkshopDepthFx`、`useWorkshopPerception`、`useWorkshopExport` 与独立画布子组件；**将 `requestAnimationFrame` 视差驱动（L1114-1138）下沉到仅渲染画布的叶子组件或 ref 驱动**，彻底消除每帧触发 2,800 行顶层树重渲染；
     - `web/studio/useStudio.js`（2,023 行）→ 引入轻量 Context/Store 分层（`HostStateContext` / `StudioFormStore` / `ChatStore`），对 `compute`、`libraryView`、`actions` 做 `useMemo` 稳定化；给 `sessionStorage` 草稿保存（L590-622）加 300~500ms 防抖；将 7 处 `document.querySelector` DOM 坐标采集改为 `ref` 注册表。
  2. **合并 `/api/state` 轮询**：移除 `useUpdate.js:57-64` 与 `useStudioUi.js:388-397` 的独立轮询，统一订阅 `useHostState` 单一数据源。
  3. **抽离公共 WebGPU 上下文模块**：合并 `depthFxWebGPU.js` 与 `relightWebGPU.js` 中重复的 `ensureGPU`/`writeRgbaTexture`/`colorTuple`。

### P2-5：Electron 主进程瘦身、日志异步化与文档同步
- **整改重点**：
  1. 拆分 `electron/main.mjs`（1,417 行）：将只读/自动更新 IPC（L823-1002）迁入 `electron/updater/`；将 185 行 Smoke 自检（L1219-1403）拆为独立 `electron/smoke-runner.mjs`；修复 `refreshServerState()` 每 5 秒双倍请求 `/api/state`（L1013-1019）；用 `port=0` 替代 `findFreePort()` 消除 TOCTOU；显式传 `AIGC_STUDIO_HOSTED=1` 替代隐式 `'ipc'` 管道开关；清理 `aigc:server-event` 死代码（或前端接入消费）；
  2. `electron/logger.mjs`：改为异步缓冲写入 + 运行期按大小自动轮转，避免高频 `appendFileSync` 阻塞主进程；
  3. 重写 `docs/ARCHITECTURE.md`：移除过时的「DSH 插件 / 7 款模型 / `OUR_FREE_IMAGEN_*`」描述，补充完整的桌面端（Electron）、本地 HTTP Server、Local GPU（`sd.cpp`）、Colab/Kaggle/Salad/Private Worker、Cloud API、MCP 与自动更新架构图。

---

## 5. 执行验收总表

| 阶段 | 核心退出标准 |
| :--- | :--- |
| **Phase 0 验收** | `P0-1 ~ P0-10` 全部合入并附回归单测；`npm test`、`npm run test:local-gpu`、`npm run test:worker` 全绿；本地无认证访问 `/` 不泄露 `authToken`；工作区切换后四处状态完全同步。 |
| **Phase 1 验收** | 工坊反复切图/切模型/离页后 GPU/ONNX 显存可回落；Worker 同底座切换 `styleLora` 不触发底座重载且 20 次无显存泄漏；双端校验器通过 `npm run contract:check`；本机 GPU 8GB/16GB 显存预算与 OOM 降档实测通过。 |
| **Phase 2 验收** | `models/` 完成 Core-Extension 迁移且前端构建产物不再包含 Python `pipeline` 配方；`queue.js` / `Workshop.jsx` / `useStudio.js` / `main.mjs` 完成拆分；`docs/ARCHITECTURE.md` 与实际代码 100% 一致；`npm run build` 与 `npm run models:check` 全绿。 |

---

## 6. 本轮执行状态（2026-12-04）

| 范围 | 状态 | 落地摘要 |
| :--- | :--- | :--- |
| **Phase 0（P0-1 ~ P0-10）** | 已完成 | 启动票据替代 HTML Bearer、FA 参数去重、下载进度口径、已有模型磁盘门槛、事务化工作区切换、多风格 LoRA/Flux2、PID 身份校验、作品库读失败拒写、Provider 探测分派、Electron 15 秒关停预算。 |
| **Phase 1（P1-1 ~ P1-8）** | 已完成 | 客户端 ONNX/WebGPU/WebGL 生命周期、文件/流/进程竞态、Electron IPC 与更新器、前端鉴权/SSE/React 竞态、Worker 两级缓存与 hotswap/offload 梯度、契约驱动双端校验、本机 GPU 公式预算与 OOM 降档、MCP 对齐。 |
| **Phase 2（P2-1 ~ P2-5）** | 已完成（2026-12-04） | P2-1 全量 15 款模型 Core+Extension 迁移、共享资产去重与四份按端投影；旧 `variants` / `legacyVariantsOf` 兼容层已移除，`shared/variants.js` 改由 `runtimePlans[].presentation` + 本机资产清单构建。P2-2 依赖固定/下界协商、`/health.execution_environment` 与 `executionReport`（meta.json / history 落盘）。P2-3 `queue.js`（submit/dispatcher/progress/retention）与 `app.js`（runtime/session bridge/routes）拆分；`session.js` 收敛为 Provider 能力钩子；`app-config.js` 1,438→776 行并按域拆分；顶层 `kaggle*.js` 迁入 `server/kaggle/`、`server/llm.js` 改名 `host-llm.js`、`isPlainObject` 单源。P2-4 `Workshop.jsx` 2,711→1,957 行（4 个域 hook + 叶子画布）、视差 rAF 下沉；`useStudio` HostState 上下文 / ref 注册表 / 草稿 400ms 防抖；`/api/state` 轮询单源；`depthFxWebGPU` / `relightWebGPU` 共用 `webgpuContext.js`。P2-5 Electron `main.mjs` 拆分、`port=0` 启动、异步轮转日志、`docs/ARCHITECTURE.md` 重写与真实打包冒烟。 |

**本轮验证**

- `npm run test:contract`：5/5 步通过。
- `npm run test:worker`：786/786 通过（非沙箱，测试需要回环端口）。
- `npm run test:host`：62/62 步通过（非沙箱）。
- `npm run test:local-gpu`：全通过（非沙箱）。
- `npm run models:check` / `npm run contract:check`：通过。
- `npm run build:web`：通过（仅既有 chunk 体积警告）。
- 客户端全量 37/42 步；剩余 5 项已在 `HEAD` 临时快照复现，属于基线既有失败：`check-client-download-flow`、`check-client-quality-tiers` 的精度标签断言，以及 `check-client-tools`、`reference`、`import-client` 的旧空白取景框断言。`logs-diagnostics` 与浏览器 lightbox 在非沙箱环境通过。

**Phase 2（本轮）验证**

- `npm run models:check`：通过（15 款模型目录 + 4 份投影同步）。
- `npm run contract:check`：通过；`worker/contract.json` 含 `limits.control` 与 15 个模型契约。
- `npm run test:contract`：5/5 步通过；`node test/check-runtime-plans.mjs` 19/19、`node test/check-variants.mjs` 20/20。
- `npm run test:host`：63/63 步通过（含 `server/jobs/queue.js` / `server/app.js` 拆分后的全部 Host 用例）。
- `npm run test:worker`：787/787 通过（非沙箱）。
- `npm run test:client`：42/42；已把精度标签、灵感墙与「下载并生成」旧断言更新到当前 UI；`check-client-provider-transitions` 23/23、`check-client-resource-lifecycle` 7/7、`check-client-depth-fx` 15/15。
- `npm run build:web`：通过；构建产物已无 `allowPatterns` / `deviceMap` / `diffusion_pytorch_model`，权重 URL 从 69 处降至 10 处（剩余来自 `shared/local-models.js` 等 UI 合法资产）。
- `npm run pack`：通过；`npm run test:packaged` 10/10（渲染、`/api/state`、产物图加载、退出清理）。

**未完成实测**

- 实机验收步骤与证据要求见 [`docs/REAL_GPU_ACCEPTANCE.md`](../../REAL_GPU_ACCEPTANCE.md)。
- 尚无真实 GPU 上的 8 GB / 16 GB 显存预算与 OOM 降档实机验收。
- 尚无真实 WebGPU/WebGL 驱动下的工坊反复进出设备冒烟。
- 尚无真实 Salad / Private Worker 镜像升级后的 `minVersion` 与 `executionReport` 验收。
- P2-3 仍有 `server/session/{health-monitor,restorer,persistence}.js` 的 provider 分支可继续下沉为能力钩子；`app-config.js` 保留编排与文件 I/O。

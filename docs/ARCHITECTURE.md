# 架构设计与工程约束（ARCHITECTURE）

> 更新日期：2026-12-18。本文描述**当前代码**，不再保留 DSH 插件时代的过时描述。
> 契约字段的权威说明仍是 [`docs/SPEC.md`](SPEC.md)；本文件说明模块边界、数据流与避坑点。

## 1. 系统拓扑

```
┌──────────────────────── Electron 桌面壳（electron/） ────────────────────────┐
│ main.mjs / preload.cjs / server-host.mjs / updater/ / logger.mjs / smoke    │
│  - 启动本地 HTTP Server 子进程（port=0，回环地址，进程内随机 Token）       │
│  - 注入 Bearer Token、托盘、自动更新、原生对话框与单实例锁                  │
└──────────────────────────────────┬──────────────────────────────────────────┘
                                   │ IPC / webRequest
┌──────────────────────────────────▼──────────────────────────────────────────┐
│ Web Client（web/，Vite 构建到 dist/web）                                     │
│  - Studio / Workshop / Gallery / Chat / Settings，纯浏览器代码              │
│  - 只读 shared/model-catalog.js（UI 投影），不含 Python pipeline / 权重 URL │
└──────────────────────────────────┬──────────────────────────────────────────┘
                                   │ HTTP /api/*（Bearer Token）
┌──────────────────────────────────▼──────────────────────────────────────────┐
│ Standalone Host（server/，Node 20+）                                          │
│  app.js → app-runtime.js / app-session-bridge.js / routes/all.js            │
│  - 会话状态机（session/）、任务队列（jobs/）、工作区与作品库（library/output）│
│  - 算力来源：kaggle / colab / salad / private-worker / local-gpu / cloud-api │
│  - MCP 通过 runtime.json 发现端口与 Token（mcp/）                            │
└───────────────┬───────────────────────────────┬──────────────────────────────┘
                │ Kaggle/Colab/Salad/私有 Worker │ 本机 GPU（sd.cpp）
┌───────────────▼──────────────────┐  ┌─────────▼────────────────────────────┐
│ Python Worker（worker/）           │  │ sd-server 子进程（本机引擎）           │
│  daemon / loaders / transport      │  │  Vulkan / CUDA + GGUF + ControlNet     │
│  /health 能力协商 + executionReport│  │  显存预算、OOM 自动降档、PID 身份校验  │
└────────────────────────────────────┘  └──────────────────────────────────────┘
```

产品版本（`APP_VERSION`）与 Host↔Worker 协议版本（`PROTOCOL_VERSION`）分离；协议版本随
`daemonContract()` 下发并由 `worker/contract.json` 固化，前端小版本升级不要求远端 Worker 同步升级。

## 2. 契约与模型元数据（ADR-1 / ADR-5）

### 2.1 单一来源

模型定义按 **Core + Extension** 分目录存放：

```
models/
  _shared/sd-cpp.json          # 跨模型共享：引擎压缩包、共享 VAE/文本编码器、预览 TAE
  <model-id>/
    spec.json                  # 引擎无关产品语义：文案、默认采样、画幅、能力位、提示词配方
    backends/
      diffusers.json           # Python Worker 资产：pipeline、editions、runtimePlans、变体
      sd-cpp.json              # 本机资产：量化档位、精度、minVramMb、文件引用
      cloud-api.json           # 可选：商业 API 映射（如有）
```

约束：

- 目录名必须等于 `spec.json.id`；`order` 唯一；跨文件引用的 edition / tier / plan / 资产 key
  在编译期交叉校验，杜绝 `zimage` vs `z-image` 一类命名漂移；
- `sd-cpp.json` 只写 `{ key, ref }` 引用共享文件目录；URL / SHA-256 只存在 `_shared` 一处；
- `runtimePlans` 的 `local-file` 组件必须能解析到本模型默认档或变体，不满足直接构建失败。

### 2.2 编译期按端投影

`tools/build-assets.mjs` 一次生成四份产物，禁止手改：

| 产物 | 消费者 | 内容 |
| :--- | :--- | :--- |
| `shared/models.ui.generated.js` | 渲染进程 | `PUBLIC_PRESETS` + 本机资产 UI 投影（文件名 / 体积 / 精度，**无 URL / 哈希 / pipeline**） |
| `shared/models.local-gpu.generated.js` | Host / 下载器 | 完整本机资产表（含固定 URL 与 SHA-256）、引擎包、预览 TAE |
| `shared/models.contract.generated.js` | `shared/contract.js` | Worker 契约子集（loader/base/sizeStep/采样范围/能力位） |
| `shared/models.generated.js` | Host / 工具 / 兼容层 | 完整 `PRESETS`（含 pipeline、variants、runtimePlans） |

模块边界：

- 浏览器只可 import `shared/model-catalog.js` 与 `shared/local-gpu-ui.js`；
- Host 读 `shared/models.js` / `shared/contract.js`（`MODEL_CONTRACTS`）/ `shared/local-gpu-assets.js`；
- `shared/contract.js` 不再 re-export 全量 `models.generated.js`，因此前端构建产物不含 Python 配方。

校验命令：

```powershell
npm run models:build
npm run models:check
npm run contract:check
node test/check-contract.mjs
node test/check-runtime-plans.mjs
```

## 3. Standalone Host（server/）

### 3.1 组合根

`server/app.js` 只负责编排，不再承载具体实现：

- `app-runtime.js`：构造配置、日志、队列、会话、Provider、工作区等依赖；
- `app-session-bridge.js`：显式晚绑定访问器，替代未初始化闭包与 `Proxy` 穿透；
- `routes/all.js`：注册全部 `/api/*` 路由；路由模块保持按域拆分；
- `statePayload()` 每次请求只读一次磁盘快照，避免重复同步 IO。

### 3.2 任务队列

`server/jobs/queue.js` 保留 `JobQueue` 公共面，内部按职责拆分：

- `submit.js`：参数归一 / 校验 / 入队；
- `dispatcher.js`：本地 / 远端 / 云端 / 工坊 / 3D 分派；
- `progress.js`：SSE、轮询、产物拉取；
- `retention.js`：保留策略与清理；
- `protocol.js`、`scheduler.js`、`controls.js`、`validator.js`、`store.js` 仍为独立协作模块。

单个 GPU 通道串行执行，`remote-gpu` / `local-gpu` / `local-workshop` / `cloud-api` 分槽并行：`startingSession` 串行化远端会话启动防取消竞态；`lastFinished` 按 `finishedAt` 取最新终态；`syncIdleAutoStop()` 仅跟踪 `remote-gpu` 通道；HTTP 重试走 `retryPrepared()` 保留运行时方案校验；`QueueStore` 落盘 blob 保留 `dataPrefix` 与 `retryKept` 且不误伤路径字符串；`trim()` 同时保护未终态与失败待重试任务的上游依赖。

### 3.3 数据与工作区

- 所有持久文件（`library.json` / `settings.json` / `ui-state.json` / 队列快照）使用
  `server/fs-atomic.js` 的唯一临时文件 + 原子替换；
- 工作区切换通过单个事务函数串行化：busy 检查 → 切换 → 队列 → 设置 → 日志 → `runtime.json`；
  失败返回明确 4xx/5xx，禁止吞异常返回 200；
- 删除作品 / 清空回收站前校验路径仍在当前工作区，拒绝软链接逃逸。

### 3.4 鉴权

- 桌面端 Bearer Token 只通过 Electron `webRequest` / preload 安全桥传递，免鉴权 HTML 不再内联 Token；
- 独立浏览器通过一次性启动票据换取 HttpOnly `SameSite=Strict` 会话 Cookie；
- `/api/*` 与静态资源分别校验，`runtime.json` 仅本机可读。

## 4. 算力来源与执行方案（ADR-2）

### 4.1 Provider 能力

`server/providers/` 下每个来源都是工厂函数：Kaggle、Colab、Salad、Private Worker、
Local GPU、Cloud API。`session/` 只依赖 Provider 能力钩子，不按 `provider.id` 写硬分支。

`POST /api/probe` 按 `provider.id` 显式分派：只有 Kaggle 走 `kaggleTransport.probeKaggle`，
其余返回各自健康视图或 `not_applicable`，不再穿透污染 `cache.probe`。

### 4.2 固定执行方案

`runtimePlans` 是唯一的执行口径：

- `editions`：固定 revision + 文件清单 + 许可；
- `runtimePlans`：引擎、版本、后端、组件、采样范围、能力、资源需求；
- `runtimePolicy`：是否接收新任务、是否自动推荐、验收证据；
- `shared/runtime-plans.lock.json` 为 append-only 摘要账本：执行内容变更必须提升 revision。

版本要求支持两种形态：

- `version`：精确锁定（Salad / Private Worker 等不可变镜像）；
- `minVersion`：下界（Colab / Kaggle / 本机等动态环境）。

`shared/version-requirements.js` 与 `worker/version_requirements.py` 保持同一语义；
非语义化精确版本（如 sd.cpp `master-1173-95bb623`）按逐字比较。

### 4.3 执行报告

Worker 在每个结果上附加归一化 `executionReport`：

```json
{
  "engine": "sd-cpp",
  "engineVersion": "master-1173-95bb623",
  "precision": "Q4_K_M",
  "backend": "vulkan",
  "offload": "none",
  "downgraded": false
}
```

Host 将其写入作品 `meta.json.executionReport` 并在 `/history` 透传，用于排障与性能对比；
缺省为 null，不伪造。

## 5. 本机 GPU（sd.cpp）

- **资产**：引擎压缩包与共享权重在 `models/_shared/sd-cpp.json`；模型量化档在各自
  `backends/sd-cpp.json`；下载器按 SHA-256 校验，已登记 `.part` 不得跨来源复用；
- **显存预算**：`runtime.js` 按 `modelBytes + encoderBytes + vaeBytes + activationOverhead(W,H)`
  与可用显存决定 `--offload-to-cpu` / `--params-backend` / `--vae-tiling`；
  命中 `shared/gpu-benchmark.js` 实测画像优先；
- **OOM 降档**：`vaeTiling → cpu offload → disk params` 梯度重试一次，覆盖项持久化到
  本地配置并支持一键重置；
- **进程安全**：清理遗留进程前校验 PID 对应的可执行文件名，只强杀 `sd-server.exe`；
- **ControlNet**：SDXL 家族共享 Union ProMax 权重，按需下载 / 校验；契约
  `limits.control` 下发模式、强度与固定权重身份；
- **预览**：TAE 资产按 loader 选择，缺失时优雅回退到低分辨率潜在预览。

## 6. Python Worker（worker/）

- `daemon.py` 是 HTTP/队列/状态机外壳；推理细节在 `inference/`（loaders、codec、upscale、
  game_ops、depth 等）；
- `/health` 返回 phase、capabilities、hardware、resources、dependency versions、
  `execution_environment`（引擎 / 后端 / GPU 显存 / 已加载 loader）；
- 依赖准备：可控容器使用镜像内固定版本；动态环境支持 `minVersion`；
  运行期不再无脑 `pip install -U diffusers`；
- 管线缓存：`base_key`（底座 + 量化 + offload + 加速）+ `adapter_key`（LoRA / 风格 LoRA）；
  支持时用 Diffusers `hotswap` / `set_adapters`，不支持时受控卸载 + `gc + empty_cache`；
- LoRA 权重哈希按 `(inode, mtime_ns, size)` 缓存，避免重复计算 25GB+ 文件；
- 结果统一返回 `executionReport`；上传 / 3D / 工坊 / 放大分支同样附带。

## 7. Web Client（web/）

- `web/studio/useStudio.ts` 是薄编排层；`HostStateContext.tsx` 基于 TanStack Query + `useStudioEventSync`（`useServerEvents.ts` 单链退避 SSE 重连）维护宿主状态快照，`useUpdate` / `useStudioUi` 只投影其状态；
- `web/stores/useFormStore.ts` 作为表单与多作品草稿状态机的单一 Zustand 事实来源，`useStudioForm.js` 通过 `commitSession` 原子提交；所有模型/任务/草稿切换统一经过 `web/logic/formReconcile.js` 的 `reconcileFormForContext()` 与 `jobParamsToFormPatch()` 收口不兼容参数，本地持久化统一收口于 `web/studio/sessionSnapshot.js`（`schemaVersion: 2`）；
- 模型目录只读 UI 投影；本机资产查询走 `shared/local-gpu-ui.js`；
- 工坊（`web/studio/workshop/`）按 `useWorkshop{Pixels,Perception,DepthFx,Export}` 拆分，
  视差逐帧更新收敛在 `WorkshopSpatialPreview` 叶子；深度/重打光共用
  `web/logic/webgpuContext.js` 的 device/纹理生命周期；
  所有 GPU 资源在组件卸载或切离工具时 `dispose()`；
- ONNX 推理 Worker 使用容量 1~2 的会话 LRU，推理结束释放输入/输出张量；
- 所有 `fetch` 统一走 `web/api/`，自动附带鉴权头；SSE 解析兼容 `\r\n\r\n` 与 `\n\n`。

## 8. Electron 生命周期

- `server-host.mjs` 以 `port=0` 启动服务并等待就绪握手；停止宽限期大于服务端 10s 关机预算；
- `refreshServerState()` 每 tick 只发一次 `/api/state`，慢请求不会叠加；
- `updater/` 管理冷/热双轨检查、下载与安装状态机（`SHELL_ABI=2`；冷包由 `electron-updater` 手动确认，热包支持 Ed25519 验签、默认 `autoHotUpdate` 后台静默预下载、退出后自动激活与 30 秒健康期回滚拉黑）；`main.mjs` 只保留窗口、托盘与生命周期编排；
- 冒烟自检在 `smoke-runner.mjs`，失败时清理整个子进程树；
- `logger.mjs` 使用异步缓冲写入 + 运行期按大小轮转，热路径不再 `appendFileSync`。

## 9. MCP（mcp/）

- stdio 服务只做 MCP ↔ 本地 HTTP 适配，不持有队列 / 会话；
- `imagen_recipes` 在读取 `runtime.json` 之前提供，离线可用；
- `imagen_batch` 走 `/api/jobs/batch` 并复用契约上限；图片内联按真实魔数标注 MIME；
- `waitJob()` 对瞬态网络 / 5xx 做有限退避，401 提示明确指向 Token / 登录问题。

## 10. 验证矩阵

| 范围 | 命令 |
| :--- | :--- |
| 契约 / 模型 / 客户端逻辑 | `npm run test:contract` |
| Host 全量 | `npm run test:host` |
| Python Worker | `npm run test:worker` |
| 本机 GPU 离线 | `npm run test:local-gpu` |
| 前端构建 | `npm run build:web` / `npm run build` |
| 模型与契约同步 | `npm run models:check` && `npm run contract:check` |

真实 GPU（8GB/16GB 显存预算、OOM 降档）、真实 WebGPU/WebGL 驱动与真实容器镜像升级
仍需在对应硬件/平台上单独验收，离线测试不能替代。

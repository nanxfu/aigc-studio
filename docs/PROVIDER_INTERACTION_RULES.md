# 算力选择与任务执行边界

已实施并验证（2026-11-29）。适用当前共享串行任务队列及单会话架构。

## 按模型档位选方案的目标（2026-11-30，待实施）

目标与分阶段验收见 [MODEL_TIERS_AND_RUNTIME_PLANS.md](MODEL_TIERS_AND_RUNTIME_PLANS.md)。普通用户选择模型和出图档位；工作台在已授权的来源、实际硬件和预算范围内解析维护的执行方案。第一阶段只新增兼容数据与纯解析，第二阶段先在当前已选来源内自动匹配精度/引擎，后续才加入算力偏好与自动跨源。

模型身份、明确档位和所需能力不静默改变；配置付费账号不等于授权自动花费。来源兼容白名单不能替代实际 GPU、后端与资源判断。方案、来源和参数在入队时固定，下载/启动/生成必须引用同一方案修订。现有串行队列、来源保存失败中止、活跃会话保护和云端全精度策略继续生效；下面的 Q4/Q8 选择入口在阶段 2 验收后收进内部，本次文档不改变运行默认。

2026-11-30 实施更新：新 `generationTier` 与精确历史方案请求已接入 Host 固定绑定，旧请求仍兼容；自动推荐未启用。旧 Worker 缺少 `maintained_plans` 能力时拒绝新请求，Salad 新方案入口在镜像验收前拒绝启动计费实例。范围与真机结果见 [Host 第二阶段记录](MODEL_RUNTIME_HOST2_REPORT.md)。

## 云端与本机模型策略（2026-11-29，覆盖旧量化默认策略）

- 云端 GPU 使用原版 FP16/BF16，不显示量化精度选择；`auto` 始终解析为全精度，Salad 不再自动选择 `compact-q4`。显式请求旧云端量化档会被拒绝，旧作品的精度记录仍可读取。
- 本机使用 GGUF 权重，模型卡提供 Q4/Q8；极速/质量继续在左侧面板选择，模型卡只展示当前档位的量化精度。切换来源保留画幅、采样参数和精度偏好，云端使用全精度，返回本机恢复对应偏好。
- 本机清单：RealVisXL V5 Lightning、Z-Image Turbo、FLUX.2 Klein 4B、FLUX.2 Klein 9B、Qwen-Image 2.1。五款提供 Q4/Q8 主干；Klein 4B 的极速和质量各有 Q4/Q8。共享编码器和 VAE 只下载一次，权重 URL 固定 revision、字节数与 SHA-256。
- Qwen 本机包含独立视觉编码器和专用采样曲线；只开放单张参考图，拒绝第二张，避免沿用云端多参考能力。FLUX 4B/9B 允许双参考图。
- 本机目录和协议接入不代表全部型号已做本机出图质量验收。RealVisXL Q4 有 880M 实测，Qwen/FLUX 9B Q4 有 CUDA CLI 探针；新增 Q8 与完整本机 HTTP 路径仍需设备实测，不展示云端耗时作为本机性能。

验证：`npm test` 89/89 步、应用和官网构建通过。真实 Chromium 覆盖中英文、浅深色、390–1440px：云端全目录无量化按钮，本机五款各显示 Q4/Q8；同模式换精度保留采样参数，往返极速/质量恢复质量参数。离线验证云端自动全精度、旧量化请求拒绝、本机变体元数据、Qwen 视觉编码器路径保存与启动、专用 sigma 数组、单参考限制及 FLUX 双参考。此次没有新增完整权重 GPU 出图实测。

切换算力来源只保存选择、更新查看和配置上下文。切换到本机 GPU 时保留当前模型、精度档和创作参数，不启动引擎、不下载模型，也不迁移已提交的任务。

任务入队时固定 `job.provider`。`runJob` 和 `waitSessionReady` 只读该字段；出处记录只补充设备信息。队列串行执行，新来源任务等当前任务收尾后才切换会话。商业 API 和本机工坊也在入队时固定其执行来源。

手动启动和连接不替换另一来源的活跃会话。界面给出说明，后端以 `session_in_use` 拒绝且保留旧会话。运行中的任务也禁止手动重排；等待中的任务仍可显式在同一来源重排。

`useProviderSelection` 串行保存创作来源；生成、启动、重排、图片工具和云端工坊提交等待同一份保存结果。保存失败中止本次执行并保留错误。工坊任务把创作来源作为上下文提交，Host 入队时另行固定实际 `job.provider`；本机 CUDA 工坊任务不等待创作来源保存，实际来源固定为 `local-gpu`。工坊只在显式选择时提交 `workshopCloudProvider`，自动复用结果不写入偏好。生成与各执行入口在跨越第一个 await 前获取同步 ref 锁，并用 React state 呈现等待状态。

`runConditionsOf` 是模型卡、算力面板、生成、启动和图片工具共用的纯函数，检查来源、模型、当前精度档和操作类型。缺少本机模型或精度档在面板内显示并提供下载入口；真正启动或提交才拦截。下载开始、轮询与取消固定使用同一个精度档。

后端本机模型未下载使用 `local_model_missing`，异常卡给出本机下载指引。`capability_missing` 保留 Worker 工具/加载器和本机暂不支持的能力语义。模型自动选源共用 `autoSwitchProviderOf`；切换成功提示仅在保存成功后出现。

回归入口：`test/jobs-provider.mjs`、`test/check-client-provider-transitions.mjs`。前者覆盖固定来源、串行换源与单会话保护；后者覆盖来源保存延迟/失败、防重入、本机自由查看、精度档状态和准确错误指引。

## 接口与实现入口

- `POST /api/generate`、`POST /api/session/start` 与 `POST /api/workshop/op` 支持可选 `provider`；已更新的工作台在需要等待创作来源保存的路径上显式携带该字段，旧客户端省略时按请求接收时的设置处理。工坊任务另按工具执行位置固定实际 `job.provider`；`mesh3d` 与云端工坊任务可携带显式 `workshopCloudProvider`。
- `web/studio/hooks/useProviderSelection.js` 负责来源保存顺序、失败回退和执行前等待；`web/logic/providerSelection.js` 定义模型自动选源规则。
- `web/logic/runConditions.js` 定义来源、模型、精度档与操作的纯函数判定；`generateCapabilityOf` 在此基础上保留原生参考图能力与专用重绘模型的检查。
- `server/jobs/queue.js` 在各入队分支固定 `job.provider`；`captureProvenance` 只补充设备，`runJob` / `waitSessionReady` 不再读取实时设置换源。`server/session.js` 与启动路由共同保护手动连接。

## 验证记录

当前回归记录：client 34/34 步、contract 4/4 步；2026-11-29 收口时全量 `npm test` 88/88 步、`npm run build:web`、会话恢复 88 项与 `host-local-pbr` 18/18 通过。

真实 Chromium 核对浅色/深色、1440×900 / 1024×768：Kaggle 等待任务存在时切到本机仅发来源保存请求；模型卡和算力面板显示下载入口，生成拦截不创建任务；明确点击 Q8 下载后才发送携带 `variantId: local-q8` 的准备请求。浏览器无运行错误。本次未运行真实 GPU 生图。

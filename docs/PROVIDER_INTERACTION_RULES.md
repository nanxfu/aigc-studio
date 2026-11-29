# 算力选择与任务执行边界

已实施并验证（2026-11-29）。适用当前共享串行任务队列及单会话架构。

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

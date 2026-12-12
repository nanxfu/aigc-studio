# 线上遥测故障修复（2026-12-12）

输入为 2026-12-02 至 2026-12-12 的线上统计（180 个安装、880 条事件）。本次先核对源码、调用链和既有测试，再实现修复；验证使用离线 HTTP/Kernel/CUDA 替身，没有申请付费 GPU 或调用生产 D1。

## P0：Kaggle / Colab 唤醒

**确认的根因**：Kaggle 将目录构建、CLI/API 推送异常统一归为 `push_failed`，Colab 将实例分配、上传、创建 Kernel、WS 启动异常也归为同一码。Kaggle ntfy 将除 `tunnel_failed` 之外的启动错误全部归为 `remote_error`；Colab 的白名单同样会抹掉 `load_failed`、`oom`。因此 3–4 秒拒绝属于启动前控制面/推送路径，旧事件无法区分具体拒绝原因。

远端依赖安装的流式子进程没有超时，导入自检最多等 600 秒；启动器在解包/导入失败时只打印堆栈，无法通知 Host。Host 默认排队预算为 45 分钟，connecting 兜底还会叠加 15 分钟隧道预算。这些代码路径解释了长等风险，但现有统计没有原始 Kernel 日志，不能证明每一条 582 秒失败具体是哪条路径。

`tryReattachCandidate` 整体替换 session 后，RUNNING 分支直接进入 connecting，跳过仅在 provisioning 初始化的 `provisionStartedAt`；restore 也未保存该字段。上报入口又将缺失时长写成 0，导致恢复成功事件失真。

**修改**：

- `server/providers/provider.js`、Kaggle / Colab Provider、Kaggle direct client、session rendezvous / health：新增固定阶段错误码，保留业务 HTTP 200 内的 429 状态与 Worker 已登记错误，拒绝推送后不再同步拉取不存在的 Kernel 日志。
- `worker/infra/process.py`、`worker/runtime.py`、`worker/_entry.py`、Colab 启动代码：安装命令限制为 240 秒，导入自检限制为 120 秒；区分安装失败/超时；启动器导入失败通知 ntfy / endpoint 文件；Colab 监听 daemon 非零退出并清除陈旧 ready 文件。
- `shared/contract.js`、session：默认排队 10 分钟，RUNNING 后独立启动预算 8 分钟；显式配置更长排队预算仍有效。远端健康轮询也检查启动预算，覆盖已获得隧道但依赖/模型未就绪的路径。
- session persistence / restorer：保存原始唤醒计时；重试 RUNNING、重启后恢复首次启动均能产生非零 ready 时长；已 ready 会话重连不重复记首次唤醒。
- `server/app-runtime.js`、frontend provider selection / configured lists：当前选择的 Kaggle/Colab 不再自动视为已配置；执行入口先打开授权设置。新错误码同步中英文文案、状态短标签、指引动作和统计看板。

**验证**：`kaggle-direct` 18/18、`colab-reliability` 19/19、`session-reliability` 60/60、`session-race` 44/44、`session-restore` 90/90；新增回归覆盖重试/恢复计时、独立启动预算、启动器崩溃通知和无输出安装进程超时。

## P1：Colab 热机单图非推理开销

**确认的路径**：Host 逐张执行 submit → /job 轮询 → /artifact 下载/解密/临时写盘 → saveJobOutput。原默认轮询为 2 秒，且在每次请求完成后等待；SSE 已订阅终态但没有用于唤醒轮询。Colab 桥按 comm 帧直接转发，下行分块不逐块等待 ACK；产物下载默认单流，未进入 15 秒 Range 预探测；E2EE 会话已缓存，远端 DELETE 已异步。因此没有证据把全部约 15 秒归因于一个固定 sleep。

**修改**：Colab /job 轮询间隔改为 1 秒；终态 SSE 立即唤醒等待中的轮询，结果仍以 /job 为准，断流继续轮询。Colab 会合读取 ready 文件不再等待独立 WS 心跳。产物批次复用一次 E2EE 会话解析。新增：

- `transferMs`：artifact 下载、重试、解密和临时写盘的总耗时。
- `pollOverheadMs`：submit 至获得终态响应的耗时减 Worker 执行区间，包含提交/响应传输、远端排队及检测延迟，并非纯 sleep 时长。
- `workerOverheadMs`（本地账本）：Worker 执行区间减下载/加载/推理，覆盖编码、资源清理与其他 Worker 工作。
- `persistMs`（本地账本）：最终产物保存耗时。

`worker/jobs` 回传 `execution_seconds`，使用同一 Worker 时钟的区间，避免 Host/Worker 时钟偏移。前两个指标同步匿名遥测；四个指标均保留在本地 JSONL / CSV。`generate_done` 保持最多 16 个扁平属性。

**验证**：`remote-v2` 12/12 覆盖二进制下载/落盘、指标接线及云端/账本一致；新增测试验证终态 SSE 少等一个轮询间隔，并避免陈旧终态通知造成忙循环。现阶段不声称已实测消除 15 秒；下一批真实 Colab 指标用于区分 Worker 内部与链路开销。

## P1：资源与性能账本

**确认的根因与修改**：

- `worker/daemon.py` 在 ensure_pipeline 之后、推理之前读取峰值，热机又不重置：改为每任务清除旧下载统计，加载后记下载并 reset peak，推理后读峰值。3D/视频保留推理后的读取，特殊分支也重置任务统计。多图 Host 取本次任务最大峰值。
- ensure_pipeline 的 load_seconds 包含下载：`server/jobs/progress.js` 在每个响应边界减去 download_seconds 再累加，下载也按批次累加。示例由 102.5 + 137.4 + 51.3 秒改为 102.5 + 34.9 + 51.3 秒；不再因重复下载倒扣正确推理。异常分段有执行预算约束。本机预下载早于 startedAt，execMs 包含准备耗时，保持 totalMs − queueWaitMs = execMs。
- sd-cpp 桥只读取 started/completed 或 progress.elapsed_ms，旧引擎缺字段时不回填 seconds：增加 seconds / elapsed_seconds / duration_ms 兼容与桥接实测兜底。兜底包含旧引擎未拆出的排队、编码和轮询延迟，不能等同精确 GPU 采样时间。
- `mcp_call` 在两个白名单存在，但 MCP stdio 入口没有上报方：清理死白名单。MCP 生图来源继续使用已有 source=mcp；本次没有新增跨进程遥测转发接口。

**验证**：`test_jobs.py` 38/38（新增推理前 reset → 推理 → 峰值读取顺序、连续冷/热任务、读取失败不影响生成、Worker 执行不含队列等待）；`traces-wiring` 5/5；新增线上数值案例、异常值边界、旧 sd-cpp 617 秒回填与多图统计回归。

## P2：本机失败与配置后流失

**确认的根因**：`errorOfSdJob`、submit 异常、状态读取异常只区分 oom / generation_failed；Provider 把配置/启动异常归为 worker_unreachable，健康错误归为 remote_error。本机一键准备只有本地状态，没有失败/取消事件，无法观察“配置了引擎但模型未准备好”的卡点。

**修改**：`server/local-gpu/bridge.js` 与 Provider 统一固定分类，保留已有 `oom` 兼容显存/内存保护与自动降档；新增 `sd_server_crash`、`model_load_failed`、`missing_runtime`，保留 `local_model_missing`。native 结构化错误码经 runtime 请求透传。

`server/local-gpu/setup.js` 新增 `local_model_download` 的 started / done / failed / cancelled 事件，只发内置 presetId、阶段、固定错误码、耗时、字节量。两个遥测白名单同步；接收端同样剔除提示词、路径、密钥、IP 和文件名键；发送和接收均按 UTF-8 字节限制 4 KiB。保持用户关闭遥测、开发/测试默认不联网的规则。

**验证**：本机 GPU 离线套件全通过，新增成功/失败/取消事件唯一性及隐私断言；`telemetry-reliability` 8/8；前端授权引导 2/2。原有 telemetry 测试随完整 Host 套件通过。

## 验证范围

完整 `npm run check` 的 16 个检查全部通过，包含 Biome、依赖 pin、生成物同步、合同/前端/Host/Worker 离线测试、TypeScript 和 Web 构建；Python Ruff 与 `ty` 通过，`site/` 的 `npm run build` 通过，`git diff --check` 通过。

线上成功率和约 15 秒开销的改善仍需发布后真实遥测验证。本次保留仓库原有未提交改动，没有提交、发布或修改生产 D1。

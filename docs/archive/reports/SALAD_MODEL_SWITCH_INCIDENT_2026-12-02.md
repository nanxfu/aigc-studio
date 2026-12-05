# Salad 切模型中断排查（2026-12-02）

状态：修复已进入当前源码，尚未发布安装包。运行规则同步至 [接口规格](../../SPEC.md)、[架构](../../ARCHITECTURE.md)、[算力交互规则](../../PROVIDER_INTERACTION_RULES.md)与[故障排查](../../TROUBLESHOOTING.md)。

## 现场与时间线

依据用户粘贴的 0.18.2 诊断，以及开发工作区 `.aigc-studio-data/workspace/.aigc-studio/logs/host.log`。
下列时间均为北京时间（UTC+8）。

| 时间 | 证据 |
| --- | --- |
| 15:19:48 | `aigc-studio-mx5sld4w-2c6d60` 握手成功，RTX 3090。 |
| 15:22:48 | FLUX.2 Klein 4B 成功生成 3 张。 |
| 15:39:18 | Qwen-Image 2.1 任务复用同一容器，未检查新模型资源需求。 |
| 15:44:17 | `/health` 从 `loading` 回到 `ready`，诊断 `modelId` 已是 Qwen；模型已完成加载，未见图片成功返回。 |
| 15:45:22 起 | 出现 curl 超时，其后出现网关 HTML 响应。 |
| 15:46:00—15:46:12 | 连续两轮心跳确认均得到容器组 `running`，但第二轮达到计数上限，触发 `health_failed`。`SessionManager.fail()` 随即异步删除容器组。 |
| 15:47:45 | 原任务继续查询已释放的端点，最终失败；队列自动开始下一项 RealVisXL 任务并创建新容器组。 |
| 15:49:28—15:49:29 | 用户主动停止新会话并完成清理。 |
| 15:50:07 | 本地服务退出。 |

不能从 `running` 证明 Worker 进程当时健康，也不能从 HTTP 超时证明容器已被抢占。
原容器已删除，无法补取其运行时内存峰值、退出状态或 OOM 记录。最初失联的根因仍可能是内存压力、节点/网关异常或本地网络问题。

## 已修复的逻辑缺口

- CPU 卸载内存估算：此前所有大模型固定申请 24GiB 系统内存。改为权重估计加 8GiB 工作区，向上取整到 4GiB；Qwen 由 24GiB 提高到 40GiB。这是保守估算，尚不是该模型在 Salad 的实测内存要求，会减少可匹配节点。
- 跨模型复用：句柄保存实际申请的显存、内存和磁盘；队列提交任务前检查三项容量，资源足够则复用，不足则释放旧容器并重新申请。等待中的旧会话刚就绪也执行检查。
- 释放失败保护：旧 Salad 容器释放未确认时停止新建，保留旧句柄及待清理记录，避免覆盖清理线索或同时计费。
- 冷启动握手：创建返回的 DNS 只保存在内部跟踪中，容器组进入 `running` 后才交给健康轮询。
- 心跳恢复：已就绪会话（包括切模型的 `warming`）按连续失联时长判断，默认保留 120 秒恢复窗口；控制面网络错误记为状态未知，不等同于容器死亡。明确停止或丢失则及时结束，长期失联仍释放资源。
- 错误归因：网关 HTML、curl 失败不再刷成 JSON 解析错误；任务保留 HTTP 状态与网络归因，远端 JSON 业务错误仍原样透传。

## 云端只读核验

2026-12-02 **16:06:52 北京时间**，直接读取 Salad API：

- 组织：`aigc-studio`；项目：`default`。
- 原故障容器：单独查询确认不存在。
- 当前项目容器列表：空。
- 组织已用容器副本配额：`0`。

本轮排查只读取云端状态，没有创建、删除、停止或重启任何云端资源。以上为标注时刻的历史快照，不代表后续实时状态。可复查的本地快照位于 `.tmp/salad-readonly-audit.json`，不含 API Key 或 Worker Token；该文件为本地诊断产物，不进入提交。

## 验证与生效范围

以下离线回归均通过：

- `test/salad-provider.mjs`（11 项），含资源不足、冷启动、控制面暂时不可达、ready/warming 恢复、释放失败保护。
- `test/jobs-provider.mjs`（9 项）。
- `test/jobs-wait.mjs`（52 项），含网关 HTML 与 JSON 业务错误归因。
- `test/session-worker.mjs`、`test/session-reliability.mjs`、`test/session-race.mjs`。
- `test/session-pending-cleanup.mjs`、`test/session-restore.mjs`。
- `test/remote-v2.mjs`、`test/colab-reliability.mjs`。

未启动付费 GPU 复现；没有宣称确认 OOM、完成 Qwen 云端实测或已发布安装包。此次仅修改 Host 源码与测试，从该源码启动并重启本地服务后生效；已有打包版本需重新构建发布。

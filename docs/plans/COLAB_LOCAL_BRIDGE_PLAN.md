# Colab 本机桥（去 cloudflared）· Phase 0 结论与实现计划

目标：移除 Colab 算力路径里的 cloudflared 二进制下载、隧道进程与
`*.trycloudflare.com` 流量，改由 Host 在本机起回环 HTTP 桥，经 Colab 官方
`runtimeProxyInfo` 通道转发到容器内 Worker。Kaggle 路径不变。

## Phase 0：runtimeProxyInfo 端口反代可行性（已完成）

探针为一次性脚本（已随结论删除，避免仓库里留不可维护的探测代码）；
证据保存在本节表格与 `.tmp/colab/phase0-bridge.json`。

### 判据（预定，先写后测）

方案 A（HTTP 反代）必须三条同时通过，任一条失败即锁方案 B：

1. `GET /healthz` 返回 JSON、`port` 与目标端口一致、< 2s；
2. 20 MB 下载 ≤ 60s，且单段 `Range: bytes=0-1048575` 返回 206、字节数精确、
   SHA256 与容器内计算值一致；
3. SSE 三条事件每条间隔 ≥ 3.0s（服务端每 2s 一条）、首条 ≤ 2.0s。

### 结果（三次独立实例，2026-12-10）

| 实例 | 对照组 1：原样 host `/api/contents` | 对照组 2：`8080-<endpoint>` 同构造 | `8765-<endpoint>` | `/proxy/8765/`、`/8765/`、`/colab/proxy/8765/` |
| --- | --- | --- | --- | --- |
| `gpu-t4-s-usw4b1-3gp1xwu25apov` | 200 | — | 404（header/query/both 三种） | 404 |
| `gpu-t4-s-usc1f0-1sv91y19ns00h` | 200 | 200 | 404 | 404 |
| `gpu-t4-s-usc1b1-100d5qxx4vw8i` | 200 | 200 | 404 | 404 |

第三轮补充：OS 临时端口（`44559`）走同一构造同样 404。

### 结论

- **决定性对照成立**：`8080-<endpoint>-<zone>.prod.r.colab.dev` 与
  `8765-<endpoint>-<zone>...` 使用完全相同的 URL 构造、查询参数与两个鉴权头，
  前者 200、后者 404。因此 404 不是「拼错」或「令牌没带上」，而是**代理只路由
  Jupyter 端口（8080）**。
- 临时端口同样 404 → 端口前缀路由不是白名单问题，而是**只有 8080 这个端口存在**。
- 旧记录（`docs/archive/research/COLAB_BACKEND_RESEARCH.md`）中端口前缀子域那条
  候选确实拼错了（`8000-8080-...`），但修正拼法后结论不变：**方案 A 不成立**。

### 决策

**锁方案 B（HTTP-over-Jupyter-Comm）**，远端代理使用独立 Kernel，不与 30s
`BEAT_CODE` 心跳共用。方案 A 的代码路径不实现，仅保留本文档作为否定证据。

`port: 0` 的例外条款不生效：方案 A 未命中，Worker 端仍按内核分配的临时端口监听，
`payload.port` 作为唯一权威。

## Phase 0b：方案 B 的帧能力边界（已完成）

探针同上（一次性脚本，已删除）；证据保存在本节表格与
`.tmp/colab/phase0-{frames,down,text}.json`。

### 二进制缓冲区：双向都不可用

| 用例 | 结果 |
| --- | --- |
| B1 裸二进制帧 16B（无前置文本帧） | 通过，连接存活 |
| B2 文本 `execute_request` + 16B 二进制帧 | **1006 断开** |
| B3 文本 `comm_msg` + 1KB 缓冲区 | **1006 断开** |
| D1 内核 → Host 单帧 1KB 缓冲区 | 无回执，连接存活 |
| D2 内核 → Host 单帧 1MB 缓冲区 | **1006 断开** |

结论：二进制帧能以**孤立帧**通过代理，但一旦与 JSON 头构成一条 multipart
消息就被打断。Jupyter v5 的 buffers 机制在 Colab 代理上不可用。

### 纯文本 comm：可用，且有明确上限

| 用例 | 结果 |
| --- | --- |
| T0 上行 1KB 回显 | 1384 B / 715 B，通过 |
| T1–T3 上行 256 KB / 1 MB / 4 MB | 通过，1.2 s / 1.4 s / 2.7 s |
| T4 上行单条 26.7 MB 字符 | **超时**（单条消息过大） |
| U1 上行分片 20 MB（8 × 3.4 MB 字符） | 通过，5.1 s |
| D1–D3 下行 256 KB / 1 MB / 4 MB（base64） | 通过，约 0.8–1.4 s |
| D4 下行单条 27.9 M 字符（20 MB 产物的 base64） | 通过，1.0 s |
| H1 大消息期间同连接 `execute` | 通过，396 ms |

结论：

- **上行有单条上限**（26.7 MB 超时、4 MB 通过），必须分片；
- **下行单条没有触发上限**（27.9 M 字符一次可回），但不应依赖这个余量；
- 大消息期间 `execute` 不被阻塞，因此方案 B 不强制独立 Kernel —— 但
  comm handler 一旦做同步 HTTP 转发仍会占住内核主线程，见下。

## 待续（第二轮设计，未定稿）

依赖 Phase 0 结论展开的分支：

- 传输编码：所有 data 走 JSON 字符串 + base64，**不使用 buffers**；
- 分片参数：上行 3.4 MB 字符/片已验证，需定最终片大小与背压窗口；
- 远端代理形态：独立 Kernel 内的后台线程 + `aigc.http_bridge` comm target；
- `KernelSocket` 的 comm 事件派发（不涉及二进制编解码）；
- SSE 取消帧 `req_abort`、重连后重新 `comm_open`；
- `server/colab/proxy-bridge.js` 与 transports 的文件拆分。

## 退场条件（一个 release 周期后执行）

灰度期用 `AIGC_STUDIO_COLAB_TUNNEL=cloudflare` 回退到旧隧道。该开关只保留一个
release 周期，到期后连同下面的死代码一起删除：

- `server/colab/provider.js` 的 `colabTunnelMode()` 与 `tunnelMode === 'none'` 分支判断
  （保留 `tunnel_mode: 'none'` 的固定下发）；
- `worker/config.py` 的 `TUNNEL_MODES` 与非法值回退分支（`cloudflare` 不再是合法值）；
- `worker/app.py` 里 `cloudflare` 分支的 `tunnel_boot` 调用（Kaggle 路径仍需要它，
  因此只删 Colab 侧的条件判断，不删函数）；
- 删除前先确认连续两个 release 的 Colab 会话日志中没有 `colab_tunnel_mode mode=cloudflare`。

## 真机联调（2026-12-10，T4，17/17 通过）

脚本：`tools/colab/bridge-live.mjs`，报告 `.tmp/colab/bridge-live.json`。

| 项 | 实测 |
| --- | --- |
| 冷启动到 ready | 137.5 s（assign ~3s + 上传 + 装依赖 + 加载模型） |
| endpoint | `http://127.0.0.1:50798`（回环，无公网隧道） |
| 容器内 cloudflared 进程 / 二进制 / 连接 | 0 / 不存在 / 0 |
| `/health` | `phase=ready`，`tunnel_provider=colab_local`，`tunnel_state=up`，`port=38885` |
| 出图 | 9.2 s，1,241,850 B，带 sha256 |
| `/artifact` 全量 + SHA256 | 一致 |
| 单段 Range | `206`，1024 B，`bytes 0-1023/1241850`，前缀哈希一致 |
| `/events` | 14 条，时间跨度 7.8 s（未被缓冲成批） |
| teardown 后 | assignments 0，CCU assignmentsCount 0 |
| 成本 | 约 0.56 CU |

写脚本时踩到两个真实坑，都属工具层而非桥本身：

1. `POST /generate` 的字段是 `result_mode`（snake_case）；写成 `resultMode` 会被
   静默忽略并回退成内联 base64，导致 `/artifact` 必然 404。
2. 单测遗留的 `colab-assignments` 记录会把 `teardown` 拦在账号校验上（记录里的
   accountId 与当前凭据不符），表现为「请登录创建旧实例的原账号」。

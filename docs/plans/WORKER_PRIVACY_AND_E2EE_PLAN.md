# Worker 隐私加固与端到端加密（E2EE v1）实施计划

本文档汇总 `aigc-studio` 远端算力数据隐私加固的三阶段路线：**三个阶段均已实现**，第三阶段（应用层 E2EE v1）的落地细节见下。

> **总体安全边界**：本路线覆盖「中转网关/隧道窃听」与「远端磁盘残留/日志侧漏」，不试图也无法防御「推理进行期间拥有宿主机 root 权限的恶意物理机主直接 dump 进程内存或显存」（消费级 GPU 无硬件 TEE）。

---

## 已完成工作同步

### 阶段 1：Colab 本机桥去 `cloudflared`（已完成并提交）

详见 `docs/plans/COLAB_LOCAL_BRIDGE_PLAN.md`。核心变更：
- 彻底移除 Colab 路径的 `cloudflared` 二进制下载与 `*.trycloudflare.com` 外连，改为 Host 侧本地回环桥（`server/colab/proxy-bridge.js`、`jupyter-comm-transport.js`、`comm-protocol.js`）经独立 Kernel 的纯文本 Jupyter Comm（上行 256 KB / 下行 1 MB 分片 + 窗口 4 信用流控）转发到容器内 `127.0.0.1:<port>` 的 `worker/colab_bridge_agent.py`（请求池 8 / SSE 池 4、`comm.send` 线程锁、零落盘流式直通）。
- Worker 新增 `tunnel_mode="none"`、`port: 0` 动态端口分配与 `/health.port`；`colab_local` 会话在 `session.json` 中抹除 `endpointUrl`（`attach()` 重读 `endpoint_file` 重建桥）。
- 具备 WS 断线自动刷新代理令牌与 `reopen()` 重连能力；保留 `AIGC_STUDIO_COLAB_TUNNEL=cloudflare` 应急回退开关（1 个 release 周期后退场）。
- **验证状态**：单测全绿，Colab T4 真机冒烟 **17/17 通过**（零 `cloudflared`、1.24 MB 出图、14 条 SSE、Range 206 + SHA256、0 残留实例）。剩余独立待办：合入后单跑 65 分钟跨令牌刷新长会话验证。

### 阶段 2：全算力通用远程零落盘（已完成并提交）

覆盖所有远端算力（Vast.ai / SaladCloud / Colab / Kaggle / Private Worker），核心变更：
- **匿名内存临时文件（`worker/infra/ephemeral.py`）**：Linux 路径全面切换 `os.memfd_create` + `pass_fds`（绕过 Vast/Salad 默认 64 MB `/dev/shm` 限制），依赖扩展名的 3D/音频库经 `/dev/shm` 符号链接指向 `memfd`；MP4 封装保留 `-movflags +faststart` + `-f mp4`（已在 Linux + ffmpeg 5.1.9 实测通过：`moov` 位于 `mdat` 之前）。启动时检测 `/proc/swaps`，非空打 WARN；Windows/非 Linux 开发机按 `zero_disk=0` 回退并打一次性告警。
- **内存产物池与阅后即焚（`worker/jobs/artifacts.py`、`worker/transport/http_server.py`、`server/remote.js`、`server/jobs/progress.js`）**：
  - 默认 `AIGC_WORKER_ZERO_DISK=1`、硬上限 `AIGC_WORKER_ARTIFACT_MAX_MB=1024`（`docker-compose.yml` 显式覆盖为 `256`）；预算不足前先触发 `prune()` 清理过期任务，仍不足则整单失败 `artifact_memory_exhausted` 并回滚本批已入池产物（不降级 inline base64）。
  - 内存条目带 `readers` 引用计数，支持并发 `GET /artifact`（含 200/206/304/416 与全路径 `try...finally` 归还 reader 防泄露）与 `DELETE /artifact`（单份 `?id=&index=` 与整单 `?id=`），引用归零后原地写零再扣减已用字节并释放。
  - Host 在下载并校验 SHA256 后无条件 best-effort 调 `DELETE /artifact`，终态 `finally` 再按 job 释放一次，吞掉 404/405/501/网络异常。
- **派生缓存与日志清洗**：
  - `worker/attribution/causal_delta.py` 内存模式改发 `latentsKey`，进程内 LRU（8 份 / 256 MB，随 `on_evict` 清理）；`worker/inference/video_native.py` 的 `ConditioningCache`（原带 prompt 哈希落持久盘）在 `zero_disk=True` 时切为进程内 LRU。
  - 所有来自请求负载的路径、自定义 URL、上传权重 basename 与 prompt 在日志中统一清洗为 `opaque()`（长度 + `sha256[:8]`）。
  - 行为边界已写入 `worker/deploy/README.md` §2.3（内存模式不支持隔天重跑归因；用户上传的 LoRA / custom checkpoint 属功能性权重输入，不在零落盘范围内；`worker/mesh_postprocess.py` 跑在 Host 本机，不在远端威胁模型内）。
- **验证状态**：Worker 全量 1015 项通过、Host 回归通过、`check:fast` 10/10 通过。

---

## 阶段 3（已实现）：Worker ↔ Host 应用层端到端加密（E2EE v1）

### 1. 目标与边界

- **目标**：在现有 HTTPS / WebSocket / Colab Comm 传输之上，增加一层 **X25519 + HKDF-SHA256 + AES-256-GCM** 应用层加密，使经过中转网关（Google Colab Proxy、Salad Container Gateway、Cloudflare Quick Tunnel、第三方 Nginx/FRP 反代）的用户隐私载荷全程不可读、不可篡改。
- **前向保密**：会话密钥由双方临时 X25519 密钥对动态协商派生，`auth_token` 仅用于对双方公钥做 HMAC 鉴权防中间人替换。即使中转网关截获 `auth_token` 和全部历史流量，也无法解密任何密文。
- **加密范围**：
  - **加密**：`POST /generate` 请求体、`POST /attribution_delta` 请求/响应体、`GET /job` 响应体、`GET /events` SSE 事件的 `data` 字段、`GET /artifact` 二进制响应体。
  - **保持明文**：`/healthz`、`/health`、`/e2ee/handshake`、`/logs`（已完成零 Prompt 清洗）、`/shutdown`、`DELETE /artifact`。
- **开关与兼容策略**：
  - Worker 环境变量 `AIGC_WORKER_E2EE=auto|require|off`（默认 `auto`）：
    - `auto`：Python 环境存在 `cryptography` 时启用并在 `/health.capabilities` 声明 `e2ee: "v1"`；缺失时打 WARN 并优雅降级明文（保冷启动不挂）。
    - `require`：强制开启；缺少 `cryptography` 拒绝启动，且拒绝未加密的敏感路由（返回 `426` 或 `400 e2ee_required`）。
    - `off`：关闭。
  - Host 向下兼容老 Worker：仅当 `/health` 声明 `e2ee.version === "v1"` 时自动握手启用，否则保持明文协议。

### 2. 密码学与线缆协议（`e2ee v1`）

#### 2.1 密钥协商（`POST /e2ee/handshake`）
1. **Worker 启动期**：
   - 在内存生成临时 X25519 密钥对（`worker_priv`, `worker_pub`）；
   - 计算 `sig = HMAC-SHA256(auth_token, b"aigc-e2ee-v1:worker:" + worker_pub_raw)`；
   - 在 `GET /health` 中返回：
     ```json
     "e2ee": { "version": "v1", "pub": "<b64 32B>", "sig": "<b64 32B>" }
     ```
2. **Host 握手**：
   - 拿到 `/health.e2ee` 后，先用 `auth_token` 恒定时间验证 `sig`（防网关 MITM 替换公钥）；
   - 生成临时 X25519 密钥对（`host_priv`, `host_pub`），计算 `host_sig = HMAC-SHA256(auth_token, b"aigc-e2ee-v1:host:" + host_pub_raw)`；
   - 发送 `POST /e2ee/handshake`，正文 `{ "version": "v1", "pub": "<b64>", "sig": "<b64>" }`；
   - Worker 验签通过后分配随机 8 字节 hex `kid`，返回 `{ "ok": true, "version": "v1", "kid": "<kid>" }`；
   - 双方各自计算 `shared = X25519(priv, peer_pub)`，用 `HKDF-SHA256(ikm=shared, salt=SHA256(auth_token), info=...)` 派生两把独立对称密钥（分离上下行避免 nonce 碰撞）：
     - `c2s_key`（32B，`info = b"aigc-e2ee-v1:c2s:" + kid.encode("ascii")`）：Host → Worker；
     - `s2c_key`（32B，`info = b"aigc-e2ee-v1:s2c:" + kid.encode("ascii")`）：Worker → Host。
   - Worker 维护有界内存会话表（例如最多保留最近 8 个 `kid`），进程退出自动销毁；未知 `kid` 返回 `409 e2ee_rehandshake` 触发 Host 重握手。

#### 2.2 JSON 路由信封（兼容 `httpText`、`curl` 兜底与 Colab 文本 Comm）
- 请求/响应头携带 `X-AIGC-E2EE: v1` 与 `X-AIGC-E2EE-Kid: <kid>`，保持 `Content-Type: application/json`，正文为：
  ```json
  { "e2ee": "v1", "kid": "<kid>", "iv": "<b64 12B>", "tag": "<b64 16B>", "ct": "<b64>" }
  ```
- **AAD（附加认证数据）**：绑定 `f"{method}:{path}:{kid}"`（不含 query 中与路由无关的动态项，或明确约定规范路径），防止跨路由重放。
- **SSE `/events`**：`event:` 与 `id:` 保持明文，仅将 `data:` 行替换为上述 JSON 信封字符串；`parseSseBlock` 检测到 `e2ee === "v1"` 后透明解密。

#### 2.3 二进制 `/artifact` 分块流式加密（兼容流式写盘、Range 续传与 `curl`）
- **分块参数**：固定明文块大小 `CHUNK_PLAIN = 1048576`（1 MiB），每块经 AES-256-GCM 加密后为 `plain_len + 16` 字节（密文 + 16B tag）。
- **响应头元数据**：
  - `X-AIGC-E2EE: v1`
  - `X-AIGC-E2EE-Kid: <kid>`
  - `X-AIGC-E2EE-Salt: <b64 12B>`（单产物随机盐，按 `(kid, job_id, index)` 稳定对应，保证 Range 续传拿到同一 salt）
  - `X-AIGC-E2EE-Chunk: 1048576`
  - `X-AIGC-E2EE-Plain-Bytes: <明文总字节数>`
- **块 Nonce 与 AAD**：
  - 第 `i` 块（从 0 起）nonce = `salt XOR big_endian_12B(i)`；
  - AAD = `f"artifact:{kid}:{job_id}:{index}:{i}{':final' if is_last else ''}"`（`:final` 防截断攻击）。
- **Range 续传与明文 SHA256**：
  - Host 侧边流式解密每块边写入 `destPath` 并计算**明文 SHA256**（直接复用 `/job` 中的 `item.sha256` 校验，零整文件内存缓冲）；
  - 断线续传时，将已落盘明文长度向下对齐到 `CHUNK_PLAIN` 整数倍（截断未满一块的尾片），换算为密文偏移 `chunk_idx * (CHUNK_PLAIN + 16)` 发 `Range: bytes=<enc_start>-`；
  - `curl` 兜底路径同样按块解密落盘并删除密文临时文件。

### 3. 分阶段改动清单

1. **Phase 1：密码学模块与跨端互通向量**
   - 新建 `worker/transport/e2ee.py`（懒加载 `cryptography`，缺失时不阻塞 import）。
   - 新建 `server/e2ee.js`（纯 `node:crypto`，零新增 npm 依赖）。
   - 新增 Node ↔ Python 交叉加解密单测（JSON 信封 + 多块流式产物 + Range 从第 `k` 块起解 + 篡改/截断负例）。
2. **Phase 2：Worker 侧接入**
   - 修改 `worker/transport/http_server.py`、`worker/daemon.py`、`worker/observability/capabilities.py`、`worker/observability/health.py`、`worker/deploy/Dockerfile*`。
   - 新增 `POST /e2ee/handshake`，接入敏感路由的透明解包/加密与 `409 e2ee_rehandshake`。
   - 确认 `Dockerfile*` 预装 `cryptography`（Colab/Kaggle 默认已有，镜像侧补齐）。
3. **Phase 3：Host 侧接入**
   - 修改 `server/remote.js`、`server/net-stream.js`、`server/providers/worker-connection.js`、`server/session.js`。
   - 握手拿到 `/health.e2ee` 后自动建 `e2eeSession` 挂在会话连接上下文；遇到 `409 e2ee_rehandshake` 自动重握手并重试一次。
   - `publicCapabilitiesOf` 白名单透出 `e2ee`。

### 4. 验收与测试清单

- **跨端互通**：Node ↔ Python 双向加解密（JSON 信封 + 3.5 MiB 多块 `/artifact` + Range 从第 2 块续传）。
- **安全负例**：
  - 篡改 `/health.e2ee.sig` → Host 握手拒绝；
  - 篡改密文 / IV / Tag / 截断末块 → 解密失败且不留脏文件；
  - 未知 `kid` → Worker 回 `409 e2ee_rehandshake`，Host 自动重握手恢复；
  - `AIGC_WORKER_E2EE=require` 时发明文 `/generate` → Worker 拒绝。
- **兼容性与回归**：
  - 老 Worker（无 `e2ee` 字段）→ Host 自动明文兼容；
  - Python 缺 `cryptography` 且 `auto` 模式 → 优雅降级并 WARN，不炸冷启动；
  - `check:fast`、Worker 全量单测、Host 单测全绿；Mock 代理层断言 `/generate`、`/job`、`/events`、`/artifact` 线缆上零 Prompt/图片明文。

### 5. 实现落点（与本计划的差异）

- **`worker/transport/e2ee.py`**：`E2eeServer` 持有临时 X25519 密钥对与有界会话表（8 个 kid，45 分钟 TTL）；`LazyE2ee` 按 `CONFIG.auth_token` 懒建，token 轮换即重建密钥对。JSON 信封的 AAD 用**规范路由**（`POST:/generate`）而不是线上路径——反代剥前缀时两端才不会分叉；`/job` 额外绑定 `id` 资源，防跨任务重放。
- **`worker/transport/http_server.py`**：`/generate`、`/attribution_delta`、`/job` 收发信封；`/events` 只加密 `data:`，`id:`/`event:` 保持明文；`GET /artifact` 输出 1 MiB 分块密文，`Range` 起点由 Worker **向下对齐到密文块首**并如实回报 `Content-Range`（GCM 只能整块认证）。`require` 模式下明文请求一律 `426 e2ee_required`。
- **`server/e2ee.js`**：Host 侧纯 `node:crypto` 实现（X25519 / HKDF-SHA256 / AES-256-GCM），与 Python 逐字节同构；**`server/e2ee-client.js`** 负责会话缓存、409 重握手、密文文件对齐与就地解密。密文临时文件是 `${destPath}.e2ee`，与最终产物同目录，留在 Host 本机盘上。
- **`server/remote.js`**：`submitGenerate` / `waitForJob` / `downloadArtifact` / `openEvents` 都吃 `{ e2ee }` 选项；未传或握手失败一律回落明文，与老 Worker 完全兼容。`waitForJob` 在循环外只握手一次，遇 `409 e2ee_rehandshake` 重建会话并重试当前轮。
- **`server/colab/proxy-bridge.js`**：`x-aigc-e2ee` / `x-aigc-e2ee-kid` 加入转发白名单，否则 Colab Comm 通道上的加密头会被静默丢弃。
- **依赖**：`cryptography==46.0.3` 进 `worker/requirements-gpu.txt` 与 `test/requirements-test.txt`；`auto` 模式缺库只 WARN，`require` 模式缺库或缺 token 在启动时失败（`worker_server.py` 提前校验，不等第一个请求）。
- **测试**：`test/worker/test_e2ee.py`（真实回环 HTTP，14 项）、`test/e2ee-interop.mjs`（Node↔Python 21 项）、`test/e2ee-host.mjs`（Host 端到端 7 项）已并入 `test/run-all.mjs` 的 host 组。
- **行为边界**：`/health`、`/logs`、`/shutdown`、`/healthz`、`/e2ee/handshake`、`DELETE /artifact` 保持明文（不含用户载荷）；`ConditioningCache` 与归因快照的内存化沿用阶段 2。

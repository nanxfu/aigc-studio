# 智星云（AI Galaxy）接入方案

> 状态：**设计定稿 · 未实施**（2026-12-10，三轮拍板完成）；Phase 0 首轮已完成（签名、计费、生命周期、SSH 隧道、零残留），阻塞在镜像可达性
>
> **P0 首轮已跑完（2026-12-10 13:05–14:11，实付 ¥0.8325 + ¥0.77，退回 ¥0.187 算力券）**，结论见 §1.2a。零残留已核实：`statusKeeppedDisk=0`、`statusRunning=0`。
> 本轮只新增本文档，未改动任何业务代码；`git status` 里的其他文件是仓库既有未提交工作。
> 日期：2026-12-10
>  Provider ID：`aigalaxy`
> 结论：**技术上可接入，且必须按「预付费时长封顶 + 不自动续费 + 到期释放磁盘」设计，否则会留下持续计费的保留磁盘。**

### 已拍板（2026-12-10，第一轮）

| 决策 | 结论 |
| :--- | :--- |
| 初始预付费时长 | 2D 默认 **2 小时**；视频 / 3D 默认 **3 小时**；硬上限 **8 小时** |
| 到期保护 | 剩余 **15 分钟**且仍有任务在跑时，自动续租 **1 小时**；每次续租前查 `renew_instance_query_price` |
| 磁盘策略 | Phase 1 MVP **只做 `ephemeral`**，强制 `due_mode=-1` 并确保不残留 `Status=8`；`keep` 等 Phase 0 确认换卡复用后，Phase 2 再开放 |
| SSH 密码引导 | 动态 `import('ssh2')`，只用于首次密码登录注入临时公钥；之后统一走 `ssh-tunnel.js` 的密钥隧道 |
| 镜像交付 | 阿里云 ACR 公开镜像为主，CI 做 GHCR → ACR 同步并固定 digest。**实测 GHCR 直拉 900s 0 字节、Docker Hub 直连不通、DAOCloud 不含自有仓库 → ACR 同步已从「优化项」升级为 Phase 1 的阻塞项** |
| 镜像内容 | 不把权重烤进镜像；3D 镜像仍基于 cu124，因此 3D 不开放 5090 |
| 选机 | 完全基于 `get_configs` 实时值动态选机；大显存候选纳入 4090 48G / A800 80G / A100 40G / 5090 32G / A6000·A40 48G，缺货再降 24G |
| 退款粒度 | Phase 0 必须实测 `stop_instance_with_refund` 是按分钟退还是按整小时扣 |

### 已拍板（2026-12-10，第二轮）

| 决策 | 结论 |
| :--- | :--- |
| 续租失败 | 余额不足 / 权限类**确定性错误直接短路**；仅超时与 5xx 重试 **3 次**。失败后**只停止接新任务**，不强杀正在收尾的任务；到期前完成仍正常拉回产物，真正到期失联才标记 `billing_session_expired` |
| 「仍有任务」判定 | `run.options.getBusyJob()` 非空（remote-gpu lane 有 running），或队列里存在同 provider 的 `queued` / `waiting-session` 任务；纯 `ready` 空闲不续租 |
| 预算分档 | 2D 默认 **¥6/h**，视频/3D 默认 **¥10/h**；Phase 0 拿到实时价位后校准。`fast` 偏好**不得静默超预算**，超限必须显式确认 |
| CUDA 硬门槛 | 选机必须过 `workload × image × computeCap`：5090（sm_120）仅对 cu128 视频镜像开放；2D 与 3D 镜像均为 cu124（sm_80–90），排除 5090 |
| Phase 1 边界 | Host API 客户端 + `tools/aigalaxy-probe.mjs` + 设置抽屉（凭据 / 预算 / 只读预览），`enabled:false`；自动创建与补清理留 Phase 2 |
| 地域与 HF | 优先已实测可达内网 HF 节点的机房；其他机房允许但显式提示公网超时风险；Phase 0 记录无内网节点机房的 hf-mirror / modelscope 实测速度 |
| 常驻隧道 | `ssh2` 只负责首次密码注入临时公钥；常驻隧道统一复用抽离后的系统 `ssh-tunnel.js`（`ssh -N -L`） |

### 已拍板（2026-12-10，第三轮）

| 决策 | 结论 |
| :--- | :--- |
| 到期错误码 | 新增 `billing_session_expired`，同步 `PROVIDER_ERROR_CODES`、`ERROR_CODES`、`web/dict/*` 与 `web/logic/guidance.js` |
| 超预算错误码 | 新增 `budget_exceeded`；自动队列路径硬拒绝，仅手动选机路径允许一次显式确认 |
| Phase 0 预算 | 总硬上限 **¥150**；按 P0 → P1 → P2 顺序执行，预算不足时从 P2 开始砍 |
| P0（必测） | OpenAPI 鉴权与 `get_configs` 实时价目；退款粒度与 `release_keepped_disk` 零残留；各机房内网 HF 与公网回退速度；1 次 2D 端到端（`ssh2` 引导 + `ssh -L` + 出图回传） |
| P1（次优先） | 1 次视频短片端到端（大显存卡限时 1h）；共享云盘 / 保留盘跨实例复用验证 |
| P2（可延后） | 3D 完整真机演练；多卡型横向重复对比 |

---

## 0. 一句话结论

智星云是完整 KVM 云主机（原生 Docker + 公网 SSH + 小时计费），不是容器按秒平台。它的 OpenAPI v2 能覆盖询价、创建、查询、SSH 信息、提前退租、释放保留磁盘与共享盘挂载；但 **提前退租默认不释放磁盘**，实例会进入 `Status=8` 并按小时继续收磁盘费。接入的核心不是「怎么创建」，而是「怎么保证任何异常路径都能走到 `Status=0` 且 `DiskReleaseTime` 已写入」。

---

## 1. 外部事实（已核实）

### 1.1 域名与文档

| 项 | 值 |
| :--- | :--- |
| 官网 | `https://www.ai-galaxy.com` / `https://www.ai-galaxy.cn` |
| 控制台 | `https://gpu.ai-galaxy.com` |
| OpenAPI 根地址 | `https://app.ai-galaxy.cn` |
| 业务前缀 | `/openapi/v2/...` |
| 官方接口文档 | Apifox 共享文档 `shared-b0fc397f-c455-4c9a-9d82-875fc48ae106` |
| 运维文档 | `https://gpu.ai-galaxy.cn/docs_v2/` |

排除项：`www.aigpu.cn` 是「共绩算力」，不是智星云；`www.aigalaxy.com.cn` 不存在。

### 1.2 鉴权与请求形态

- 全部接口 `POST`，`application/x-www-form-urlencoded`（Apifox 部分写 `multipart/form-data`，实测 form 可用）。
- 公共参数：`apikey`（AccessKey）、`timestamp`（秒）、`nonce`（≥8 位随机串）、`sign`。
- 签名：把除 `sign` / `secret` 外的非空参数按 key 字母升序拼成 `k=v&...`，末尾追加 `&secret=<SecretKey>`，取 MD5。
- 前置条件：账号完成实名认证（个人实名可用）；控制台「开放API → AccessKey 管理」创建，SecretKey 再次查看需要短信验证，支持 IP 白名单。
- 响应：HTTP 200 + `{ success, code, message, data }`，`code` 是字符串 `"2000"` / `"4000"`。未签名时网关返回 `{ "status":1, "reason":"请求被拒绝" }`，**必须同时兼容两种错误体**。
- 官方提供 `POST /openapi/v2/tools/validate_request_sign` 做签名自检。

**IP 白名单实测（2026-12-10）**：用 `GALAXY_ACCESS` / `GALAXY_SECRET` 调 8 个只读接口，全部返回 HTTP 200 + `code:"4000"` + `当前IP不在AccessKey允许的IP白名单中!`。这说明**签名已经通过**，请求是在鉴权后的白名单环节被拒。本机出口有两条：

- 国内直连出口 `1.48.138.158`（中国电信，动态公网 IP）——`app.ai-galaxy.cn` 解析到阿里云国内地址 `47.111.188.25`，走直连；
- 代理出口 `104.28.192.157` / `38.190.176.187`——`api.ipify.org`、`ipinfo.io` 等被 Clash Verge 规则分流到代理。

接入影响：如果 AccessKey 必须配置 IP 白名单，那么**家庭宽带/移动网络的动态 IP 会让 Provider 在 IP 变化后整体失效**，且错误只表现为 `4000`，很容易被误判成签名或 Key 错误。见 §8.1 风险 13。

**白名单已放行（2026-12-10）**：把 `1.48.138.158` 填进 AccessKey 白名单后，8 个只读接口全部返回 `2000`。注意 `0.0.0.0` 不是「允许所有」的同义词，平台会判定不匹配。

可以确定的是：**签名算法本身正确**（否则会返回签名错误而不是白名单错误）。Phase 0 后续只需解决白名单，不需要再调签名。

### 1.2a P0 首轮实测结果（2026-12-10）

**已证实（可直接用于实现）**

| 项 | 实测值 |
| :--- | :--- |
| 签名 + 白名单 | 签名正确；白名单未放行时返回 `code:"4000"` + `当前IP不在AccessKey允许的IP白名单中!`，放行后 8/8 接口 `2000` |
| 实时卡型 | `GpuMemoryMap` 共 24 种，含 **`GeForce RTX 4090PLUS` = 48GB**、**`GeForce RTX 5090` = 32GB**、RTX PRO 5000 72G / 6000D 84G |
| 实时 KVM 小时价 | 4090 ¥1.65 · 4090PLUS ¥2.53 · 5090 ¥3.16 · A100-40G ¥2.75 · A100-80G ¥8 · A6000 ¥2.4 · 3080 ¥0.77 |
| 库存 | 探测时 4090 / 3090 / A800 / A40 / A6000 为 0；可租：3080、4090PLUS、5090、A100-40G/80G、RTX PRO 5000/6000D、V100 |
| 地域 | selector 只有 `js`（上海）；`get_configs` 另有 `js4`，selector 不返回 |
| 磁盘单价 | **0.0006 元/GB·h**（接口实时值；文档正文与示例 0.0004 都不对） |
| 退租手续费 | **5%**（`OriginalResourcePrice.RefundServiceFeePercent`，详情里也有 `User.RefundServiceFee`） |
| 退款粒度 | **按分钟折退**：剩余 0.236111h → `CanRefundMoney=0.1967` ≈ 0.8325×0.236111；实退 ¥0.187 = 0.1967×0.95 |
| 退款去向 | **只退到 `PowerMoney`（算力券）**；现金 `Money` 不变（3.3975 → 3.3975，power 0 → 0.187） |
| 退租释放 | `release_disk=1` 后立即 `Status=0` 且写入 `DiskReleaseTime`，**未落到 `Status=8`** |
| 到期释放 | `due_mode=-1` 到期后约 **85 秒**自动 `Status=0` 并写 `DiskReleaseTime`，`KeeppedDiskCost=0` |
| 零残留 | `statusKeeppedDisk=0`、`statusRunning=0`；账单仅两笔租金 + 一笔 0.187 退费，无 KeptDisk 扣费 |
| 实例系统 | Ubuntu 24.04，驱动 **550.78 / CUDA 12.4**，Docker **26.1.0**（overlay2 + cgroup v2），nvidia runtime 已配 |
| 系统盘 | 200GB，实可用 **171GB**；24GB 内存档 + 3GB swap；8 核 |
| SSH | 密码登录 `root@Url -p SshPort` 可用；注入公钥后密钥登录可用 |
| SSH 隧道 | `ssh -L 18765:127.0.0.1:8765` 本机返回 200，零公网暴露成立 |
| `ssh2` 库 | Windows 下完成 KEX/login/exec/SFTP；**短时间连续重连会被断开**，需约 60s 退避 |

**推翻原假设的实测结论**

- **内网 HF 节点不可用**：`http://192.168.50.202:18090/` 返回 **500**（uvicorn 报错），`/api/models/...`、`/resolve/...` 均 10–15s 超时，200MB 文件 504。`js` 机房无法用它加速，§1.7 与 §5.2 的默认方案必须降级。
- **hf-mirror 极慢**：60s 只拉到 2.27MB / 440MB，约 **38 KB/s**；44GB 权重按此速度需 13 天。
- **直拉 GHCR 不可行**：`ghcr.io/nanxfu/aigc-worker:edge` 15 分钟 0 字节（900s 超时）。
- **DAOCloud 公共镜像不覆盖我们的仓库**：`ghcr.m.daocloud.io/nanxfu/aigc-worker` 返回 403「不在白名单」。
- **Docker Hub 直连也不通**：`hello-world` 60s 未完成。
- **可用的是 Docker Hub 国内代理**：`docker.1ms.run` 与 `docker.m.daocloud.io` 能拉 `library/alpine`（7.81MB）和 `nvidia/cuda:12.4.1-base-ubuntu22.04`（约 300s）；`dockerproxy.net` 失败。
- **`keyword` 不匹配 `Note`**：`keyword=aigc-studio`、`keyword=<extRid>`、`keyword=<完整 note>` 全部 0 条。**崩溃后靠 `Note` 反查实例不成立**，必须依赖本地 pending intent 的 `instanceName` 或全量列表 + 时间窗。
- **`extRid` 不回显于列表**（只在详情），进一步说明不能靠它远端反查。

**仍未验证**

- 真实 Worker 镜像的拉取与启动（自有 GHCR 仓库需先同步到 ACR 或白名单可用的代理）。
- `docker run --gpus all` 能否真正拿到 GPU（CUDA 镜像拉完时实例已到期）。
- 2D 出图端到端、保留盘 `Status=8` 的 `KeeppedDiskCost` 增长、共享盘挂载。

### 1.3 生命周期接口

| 能力 | 接口 |
| :--- | :--- |
| 账号余额 | `/openapi/v2/account/get_main_account_info`（`Money` 现金、`PowerMoney` 算力券） |
| 基础配置 | `/openapi/v2/store/get_configs`（地域、卡型、显存、镜像映射） |
| 实时价格 | `/openapi/v2/store/get_price_info`（KVM / Docker 两套价目 + CPU/内存/磁盘/带宽单价） |
| 可用库存 | `/openapi/v2/store/get_kvm_available_selector` |
| 规格列表 | `/openapi/v2/store/get_instance_specifications`（`spec_name` / `HourPrice` / `Disabled`） |
| 库存调度 | `/openapi/v2/store/query_kvm_dispatch_status` |
| 创建询价 | `/openapi/v2/store/create_kvm_instance_query_price` |
| 创建实例 | `/openapi/v2/store/create_kvm_instance` |
| 实例详情 | `/openapi/v2/instance/get_instance_detail` |
| 实例列表 | `/openapi/v2/instance/get_instance_list`（`status_type` / `instance_names` / `keyword`） |
| SSH/VNC | `/openapi/v2/instance/get_vnc_and_ssh` |
| 重启 | `/openapi/v2/instance/restart_instance` / `restart_instance_from_shutdown` |
| 提前退租询价 | `/openapi/v2/instance/stop_instance_with_refund_query_price` |
| 提前退租 | `/openapi/v2/instance/stop_instance_with_refund` |
| 异常退费 | `/openapi/v2/instance/error_refund` |
| 释放保留磁盘 | `/openapi/v2/instance/release_keepped_disk` |
| 从保留磁盘重建 | `/openapi/v2/instance/create_kvm_instance_from_keepped_disk` |
| 共享盘列表/挂载 | `/openapi/v2/shareddisk/get_disk_list` / `mount_disk` / `unmount_disk` |
| 费用汇总/明细 | `/openapi/v2/billing/get_instance_cost_summary` / `get_instance_cost_list` |

创建参数（必填）：`gpu_type`、`gpu_num`（0/1/2/4/8）、`image_name`、`pack_time`、`unit`（hour/day）、`pay_type_first`（power/money）、`autorenew_on`、`autorenew_unit`、`add_disk_size`、`bandwidth`（默认 32）、`due_mode`（1 到期保留 / -1 到期释放）、`spec_name`。

注意：即使 `autorenew_on=false`，`autorenew_unit` 仍是必填，传 `hour` 即可；`add_disk_size` 传 `0`；`bandwidth` 传 `32`（免费额度）。

可选：`ext_uid`（外部用户标识）、`ext_rid`（幂等键，同值拒绝重复创建）、`district`、`note`、`performance`、`use_ssd`。

返回的 `Container_name` 是后续所有接口的 `instance_name`。**该字段通常包含手机号，日志必须脱敏。**

### 1.4 实例状态码（官方）

| Status | 含义 | 是否计费 |
| :--- | :--- | :--- |
| `-2` | 启动错误，已手动退费 | 否（可能仍有保留磁盘） |
| `-1` | 启动错误，可手动退费 | 否（可能仍有保留磁盘） |
| `0` | 已结束 / 已释放 | 否 |
| `1` | 运行中 | 是 |
| `4` | 启动中 | 是（已创建） |
| `5` | 重启中 | 是 |
| `7` | 重启失败，需运维 | 是 |
| `8` | 磁盘保留中 | **是，按磁盘 GB × 小时持续计费** |

`IsAbnormal` 是独立维度：`Status=1` 也可能是异常机器。

### 1.5 计费与保留磁盘

- 计费粒度：小时单价 × 小时数；按天/按月也换算成小时。未发现按秒/按分钟计费证据。
- 实例费用 = `Total_cost + BandwidthCost + AddDiskCost + KeeppedDiskCost`。
- `KeeppedDiskCost = (系统盘 + 数据盘 GB) × DiskPricePerHour × 小时`。
- Linux 系统盘固定 **200GB**，Windows 350GB；数据盘最多 16 块，不可删除。
- 磁盘单价文档写 `0.0006 元/GB·h`，接口示例是 `0.0004`，**以 `get_price_info` 实时值为准**。
- 以 0.0004 计算：200GB 保留盘 ≈ `0.08 元/h` ≈ **1.92 元/天 ≈ 57.6 元/月**；再加 100GB 数据盘 ≈ `0.12 元/h` ≈ **2.88 元/天 ≈ 86.4 元/月**。

**关键结论：`stop_instance_with_refund` 的 `release_disk` 默认是 `0`，只退租金，不释放磁盘。** 只有 `release_keepped_disk` 能把 `Status=8` 变成 `Status=0` 并停止磁盘计费；它不退已产生的磁盘费，只停止后续计费。

**2026-12-10 实测补充**：

- 退租**按分钟折退**，不是按整小时扣。剩余 0.236111h 时 `CanRefundMoney=0.1967`，与 `0.8325 × 0.236111` 完全吻合。
- 手续费 **5%**，`release_disk=1` 时实退 = 可退 × 0.95（0.1967 → 0.187）。
- 退款**只进 `PowerMoney`（算力券）**，现金余额不变。这意味着「提前退租」不会把钱还回银行卡/支付宝，只能继续在平台消费。
- `due_mode=-1` 到期后约 85 秒自动 `Status=0` + 写 `DiskReleaseTime`，全程 `KeeppedDiskCost=0`。**到期释放是可靠的兜底**，但不要依赖它来省事——85 秒内实例仍在计费。

### 1.6 共享盘 vs 保留磁盘 vs 云盘

| 形态 | 是否可挂进 VM | 是否跨实例持久 | 计费 | 适合存权重缓存？ |
| :--- | :--- | :--- | :--- | :--- |
| 共享盘（AI 模型库） | 是，KVM 热挂载 qcow2 | 否，费用绑定实例剩余时长 | 容量 × 剩余时长，卸载按比例退 | 否。平台预置模型盘，不是用户卷 |
| 保留磁盘（Status=8） | 是，从保留盘重建实例 | 是，但换卡/换机房复用未确认 | 按 GB × 小时持续计费 | 有条件：只适合重度用户的热池 |
| 云盘（个人网盘） | 否，走 SFTP | 是，按机房隔离 | 5GB 免费，扩容另计 | 否，只能人工中转 |

### 1.7 内网 HuggingFace 节点

- 官方文档明确：`export HF_ENDPOINT=http://192.168.50.202:18090`，然后 `huggingface-cli download ...`。
- 说明：**只支持 `huggingface-cli`**；首次未命中缓存按正常速度下载，命中缓存走内网加速。
- 公网映射为 `http://223.109.239.18:18090`，本机探测空响应，大概率有 IP 白名单；`192.168.50.202` 只能在实例内访问。
- `huggingface_hub` 的 `/api/models/...`、`/{repo}/resolve/...` 路径大概率兼容，但未承诺完整 Hub 协议；`hf_xet` 是否可用未知，需实测并在必要时 `HF_HUB_DISABLE_XET=1`。

### 1.8 VM 能力

- 官方文档：AI 云主机默认预装 Docker，可直接 `docker pull` / `docker run --gpus=all`。
- 系统盘不可改大小；数据盘可加不可删；CPU/内存只能升不能降。
- 支持自定义镜像：挂起实例 → 创建镜像询价 → 从实例创建镜像 → 续费/退订；镜像单独计费。
- SSH：Linux 用户固定 `root`，地址 `Url` + `SshPort`，密码 `Init_passwd`；**创建时不能注入公钥**。

### 1.9 未确认项（Phase 0 必须实测）

1. 4090 24G / 4090 48G / A800 / 5090 的实时单价与可用地域（文档示例价目表没有 48G / 5090；L40 / H800 在官方 `GpuMemoryMap` 中未出现，不纳入候选）。
2. 是否存在竞价/Spot（文档只有 `Use_mode 1=套餐 / 0=分时`）。
3. 小时计费是否向上取整：10 分钟任务是否按 1 小时收费；提前退租手续费比例。
4. 退款到算力券后能否提现/抵扣后续消费（官方写明退至算力券账户）。
5. 磁盘单价 0.0004 还是 0.0006。
6. 是否有出网流量费。
7. 共享盘单价与是否跨机房/跨卡型复用。
8. 内网 HF 节点是否仅特定地域可达；`huggingface_hub` 1.x 与 `hf_xet` 兼容性。
9. 保留磁盘能否换卡型/换机房重建。
10. OpenAPI 限流阈值；个人实名账号是否有卡型/额度限制。
11. 基础镜像 `ubuntu24_nvram_base` 的 NVIDIA 驱动版本（决定 cu124 2D 镜像与 cu128 视频镜像是否可跑）。

---

## 2. 架构与契约设计

### 2.1 Provider 能力位

`shared/contract.js` 新增：

```js
aigalaxy: Object.freeze({
  kind: 'worker',
  group: 'cloud-gpu',
  enabled: false,          // Phase 0 通过后翻 true
  preview: true,           // 可配置 / 可预览，不可作为执行来源（设置抽屉可见）
  reattach: false,         // 隧道与临时密钥不落盘，重启即释放
  pendingCleanup: true,
  remoteShutdown: false,   // 不向共享 Worker 发 /shutdown；销毁走平台 API
  idleTimeout: false,      // 不向 Worker 注入空闲关机；由 Host 的续租/teardown 负责
  logs: true,
  binary: true,
  events: true,
  owned: true,
}),
```

`PROVIDER_GROUPS` 的 `cloud-gpu.providers` 增加 `'aigalaxy'`。

> `enabled: false` 是刻意的：契约注释要求「不要提前暴露一个点了就报未实现的选项」。`preview: true` 让设置抽屉仍能展示配置与只读预览，但 `SETTINGS.providers` 不包含它，不能选为执行来源。Phase 0 的 P0 全绿后再把 `enabled` 翻 true，`SETTINGS.providers` 由 `ENABLED_PROVIDER_IDS` 自动派生。P1 的项目可以在 enabled 之后再补验收，不阻塞 Phase 1 上线。

### 2.2 共享常量

```js
export const AIGALAXY = Object.freeze({
  apiBaseUrl: 'https://app.ai-galaxy.cn',
  apiPrefix: '/openapi/v2',
  accessKeyMaxChars: 128,
  secretKeyMaxChars: 256,
  requestTimeoutMs: 20000,

  preferenceIds: Object.freeze(['budget', 'balanced', 'fast']),
  defaultPreference: 'balanced',
  sessionModeIds: Object.freeze(['quick', 'standard', 'heavy']),
  defaultSessionMode: 'standard',

  // 人民币预算：按单卡小时价钳制，避免把美元口径混进来。
  minHourlyBudgetCny: 1,
  maxHourlyBudgetLimitCny: 30,
  defaultMaxHourlyBudget2dCny: 6,    // 仅作为 `normalize` 的默认值
  defaultMaxHourlyBudgetHeavyCny: 10,

  // 默认卡型策略：2D 用 24G；视频/3D 按「显存档位 + 性价比」动态排序。
  // 实际卡型以 get_configs / get_price_info 实时值为准，下列只是排序权重里的优先名。
  defaultGpuTypes: Object.freeze(['GeForce RTX 4090', 'RTX 4090']),
  preferredHighVramGpuTypes: Object.freeze([
    'GeForce RTX 4090 48G',
    'RTX 4090 48G',
    // A800 只出现在 get_configs 的 GpuMemoryMap，未出现在 get_price_info 示例价目；
    // 只有实时接口同时给出 HourPrice 时才进入候选。
    'NVIDIA A800 80GB PCIE',
    'NVIDIA A800 80G NVLINK',
    'NVIDIA A100-PCIE-40GB',
    'NVIDIA A100-SXM4-40GB',
    'RTX A6000',
    'NVIDIA A40',
  ]),
  // 5090 32G 只在平台实时清单出现且驱动 ≥ cu128 时进入候选；不在文档示例表里，不能假设存在。
  // 3D 镜像当前全部基于 cu124，因此 3D 的 computeCap 上限仍是 90；5090 不参与 3D。

  // 通用显存下限；具体模型以 workload profile 的 minVramGb 为准。
  minVramGb: 16,

  // 预付费封顶：这是「失控时的最大损失」，不是建议运行时长。退租退到算力券，所以默认克制。
  initialPackHours2d: 2,
  initialPackHoursHeavy: 3,
  minPackHours: 1,
  maxPackHours: 8,
  maxSessionHours: 8,      // 初始 pack_time + 所有续租的合计硬上限
  renewStepHours: 1,
  renewRetryMax: 3,        // 仅超时 / 5xx 重试；余额、权限等确定性错误直接短路
  dueMode: -1,             // 到期释放磁盘，绝不保留
  autoRenew: false,        // 平台自动续费永远关闭；续租由 Host 在「仍有任务」时显式发起
  defaultBandwidthMbps: 32,
  defaultDataDiskGb: 0,
  maxDataDiskGb: 200,

  workerPort: 8765,
  workerImage: 'registry.cn-hangzhou.aliyuncs.com/<ns>/aigc-worker@sha256:<digest>',
  videoWorkerImage: 'registry.cn-hangzhou.aliyuncs.com/<ns>/aigc-worker-video@sha256:<digest>',
  workerImage3d: 'registry.cn-hangzhou.aliyuncs.com/<ns>/aigc-worker-3d@sha256:<digest>',
  imagePullTimeoutMs: 10 * 60 * 1000,

  provisionDeadlineMs: 15 * 60 * 1000,
  instancePollMs: 5000,
  tunnelReadyMs: 180000,
  sshConnectTimeoutSec: 15,
  tunnelKeepAliveSec: 15,
  // 到期前保护窗口：剩余不足 15 分钟且仍有任务在跑时，按小时续租一次。
  renewBeforeExpiryMs: 15 * 60 * 1000,
  releaseConfirmMs: 120000,
  cooldownMs: 30 * 60 * 1000,

  // 智星云内网 HF 缓存；仅实例内可达。
  hfEndpoint: 'http://192.168.50.202:18090',
});
```

### 2.3 配置结构（`app-config.compute.aigalaxy`）

非敏感字段：

```js
{
  preference: 'balanced',        // budget / balanced / fast
  sessionMode: 'standard',       // quick / standard / heavy
  maxHourlyBudget2dCny: 6,       // 2D 单卡小时上限
  maxHourlyBudgetHeavyCny: 10,   // 视频/3D 单卡小时上限
  initialPackHours2d: 2,         // 2D 初始预付费时长
  initialPackHoursHeavy: 3,      // 视频/3D 初始预付费时长
  maxSessionHours: 8,            // 初始时长 + 续租合计硬上限
  maxPackHours: 8,               // 单次购买上限，超过 maxSessionHours 也无意义
  gpuMode: 'auto',               // auto | specific
  gpuType: '',                   // gpuMode=specific 时生效
  minVramGb: 16,
  diskMode: 'ephemeral',         // ephemeral | keep
  dataDiskGb: 0,
  district: '',                  // '' 自动
  imageSource: 'acr',            // acr | ghcr | custom
  customImage: '',
  modelEndpointMode: 'aigalaxy', // aigalaxy | hf-mirror | modelscope
  payTypeFirst: 'power',         // power（算力券优先）| money（余额优先）
}
```

凭据：`credentials/aigalaxy.json`（AES-256-GCM，与 vast/salad 同口径），内容 `{ accessKey, secretKey }`。公开视图只回 `hasAccessKey` / `hasSecretKey`，永不回原文。

`diskMode` 与 `due_mode` 的映射：

- `ephemeral` → 创建时 `due_mode=-1`，停止时 `stop_instance_with_refund(release_disk=1)`，并复查 `Status==0`。
- `keep` → 创建时 `due_mode=1`，停止时 `stop_instance_with_refund(release_disk=0)`，实例进入 `Status=8`；UI 必须常驻「保留盘计费中」和「立即释放」。

`keep` 只对同一卡型/规格的重建有意义；Phase 0 确认跨卡型复用之前，不要在 UI 上承诺「换卡复用」。

Phase 1 的配置归一必须强制 `diskMode='ephemeral'`：即使旧配置文件里出现 `keep`，也回退到 `ephemeral` 并在公开视图里标注「本轮未开放」。

入队侧还有一道隐式放行：`server/jobs/submit.js` 只校验 `PROVIDER_IDS.includes(provider)`，因此只要 `PROVIDERS.aigalaxy` 存在，请求就能带着 `provider:'aigalaxy'` 入队，哪怕 `enabled:false`。Phase 1 必须在 `submit.js` 的 `hostProvider` 计算之后增加显式拒绝（同时看 `request.provider` 与继承来的 `hostProvider`，否则省略 `provider` 的请求会绕过）：

```js
if (hostProvider === 'aigalaxy' && PROVIDERS.aigalaxy?.enabled !== true) {
  return { ok: false, code: 'invalid_request', message: '智星云尚未开放执行，仅支持配置与预览' }
}
```

不为「未开放」新增错误码：它不是运行时失败，而是请求被拒绝；`message` 负责说明。

`server/settings.js` 的 `SETTINGS.providers.includes(provider)` 已经会挡住切换来源，但不会挡住「旧队列快照/手工请求」携带 aigalaxy；两处都要有。

### 2.4 模块拆分

```text
server/providers/
  ssh-tunnel.js          # 从 vast-ssh.js 抽出的通用 SSH 隧道层
  vast-ssh.js            # 变成薄 re-export，保证 test/vast-provider.mjs 零改动
  aigalaxy-api.js        # 签名、请求、错误归一、响应解包
  aigalaxy-selector.js   # 卡型/规格选择、预算过滤、代价估算（纯函数为主）
  aigalaxy-bootstrap.js  # 远端引导脚本：装公钥、拉镜像、起容器
  aigalaxy.js            # Provider：provision/pollEndpoint/checkAlive/teardown/cleanupPending
```

选机内核先过硬门槛，再打分：

```text
硬门槛（任一不满足直接淘汰）：
  VRAM >= 模型所需显存（来自 workload profile）
  数据盘 >= 镜像 + 权重 + 产物峰值（来自 workload.diskGb）
  computeCap ∈ 目标镜像支持范围：
    2D cu124   → sm_80–90
    视频 cu128 → sm_80–120
    3D cu124   → sm_80–90（Dockerfile.3d / trellis2 / 3d-slim 均基于 cu124）
  HourPrice <= 当前负载档的 maxHourlyBudget（2D / 视频·3D）
  Disabled == false

  5090（sm_120）只在视频 cu128 镜像下通过；2D 与 3D 直接淘汰。

评分（只在通过硬门槛的候选里排序）：
  cost       0.45   （HourPrice 越低越高）
  speed      0.30   （按 GPU_BENCHMARKS 的相对 T4 倍率）
  fit        0.25   （显存余量：刚好够 24G 的视频任务不应被 48G 高价卡挤掉）
```

视频/3D 的 48G 优先不是「无条件选最贵」：48G 卡只有在模型确实需要 >24G、或 24G 候选的预计耗时明显更长时才加分。缺货时按 `preferredHighVramGpuTypes` 顺序回退，最后才降 24G；若模型在 24G 下必须开 offload 且预计耗时超过 `maxSessionHours`，直接报 `gpu_unavailable`，不静默降级。

### 2.5 SSH 隧道层复用

现状：`vast-ssh.js` 已经包含 DoH 解析、污染 IP 过滤、端口选择、Ed25519 密钥生成、`ssh -N -L` 子进程与状态查询。它的问题是与 Vast 常量耦合（`VAST.workerPort`、`root`、`vast_ssh_tunnel_spawn` 日志名）。

改动方案：

1. 新建 `ssh-tunnel.js`，导出与现文件同名的 `isValidIpv4`、`isPollutedIp`、`resolveHostViaDoh`、`pickLocalPort`、`generateSshKey`、`removeSshKey`、`openSshTunnel`、`createSshTunnel`。
2. 参数化：`remoteHost`、`remotePort`、`user`、`hostKeyAlias`、`logScope`；**只接受 `keyPath`，不接受密码**。密码只存在于 `aigalaxy-bootstrap.js` 的一次性 `ssh2` 会话里，永不进入常驻隧道层。
3. `vast-ssh.js` 改为：

```js
export * from './ssh-tunnel.js'
export { createSshTunnel as createVastSsh } from './ssh-tunnel.js'
export default createVastSsh
```

这样 `test/vast-provider.mjs` 的 `import('../server/providers/vast-ssh.js')` 与 `createVastSsh()` 调用完全不变。

> 风险控制：先做「纯搬运 + 默认参数保持 Vast 行为」，跑 `node test/vast-provider.mjs` 与 `node test/vast-live.mjs --dry` 后再接 aigalaxy。不要在同一次改动里重写隧道实现。

### 2.6 密码登录与公钥引导

智星云创建实例时不能注入公钥，只给 `Init_passwd`。三条路线：

| 路线 | 做法 | 代价 |
| :--- | :--- | :--- |
| A. 新增 `ssh2` 依赖 | 纯 JS SSH 客户端，密码登录执行一次 `authorized_keys` 写入，再复用密钥隧道 | 新增约 1MB 依赖；无原生编译；跨平台 |
| B. 系统 `ssh` + `SSH_ASKPASS` | 用临时 askpass 脚本喂密码 | Windows OpenSSH 行为不稳定，容易弹窗/挂起 |
| C. 自定义镜像预置公钥 | 镜像内固定一把引导公钥 | 每用户一把密钥不可行；固定密钥等于后门 |

`ssh2` 只在 `aigalaxy-bootstrap.js` 里动态 `import()`，Vast 路径不加载。引导脚本只做三件事：

```sh
mkdir -p /root/.ssh && chmod 700 /root/.ssh
grep -qxF '<PUBKEY>' /root/.ssh/authorized_keys 2>/dev/null || echo '<PUBKEY>' >> /root/.ssh/authorized_keys
chmod 600 /root/.ssh/authorized_keys
```

引导成功后立即关闭密码会话，后续隧道只用临时私钥；私钥随会话删除。

`ssh2` 的依赖约束：

- 精确版本（不用 `^`），MIT 许可，无原生编译；`npm audit` 必须无高危。
- 只在 `provision` 的引导阶段 `await import('ssh2')`；未选择 aigalaxy 的运行路径不会加载它。
- **`Init_passwd` 永不落盘**：只在内存里存到引导完成，随即置空；pending record 只存 `instanceName` / `extRid` / `note` / `stage`，不含密码。补清理只需要平台 API，不需要 SSH。

### 2.7 零公网暴露

- Worker 容器：`docker run --gpus all -p 127.0.0.1:8765:8765 ...`，只绑 VM 回环。
- Host：`ssh -L 127.0.0.1:<localPort>:127.0.0.1:8765`，得到 `http://127.0.0.1:<localPort>`。
- 不使用平台 `ExtraPort` p1–p6，不把 8765 映射到公网。
- 隧道层沿用 `worker-url.js` 的回环校验：`http://127.0.0.1:*` 允许明文，其他地址必须 https。

### 2.8 镜像交付

> **2026-12-10 实测修正**：直拉 GHCR（900s 超时）、Docker Hub（hello-world 60s 不通）、DAOCloud 仓库镜像（不在白名单）全部失败；`docker.1ms.run` 与 `docker.m.daocloud.io` 可用。ACR 仍是唯一可靠主路径，但必须**先把自有镜像同步进去**，否则 Provider 连镜像都拉不到。

| 路线 | 冷启动 | 维护成本 | 结论 |
| :--- | :--- | :--- | :--- |
| ACR 镜像仓库（推荐） | 3–6GB 压缩镜像，100MB/s ≈ 30–60s；20MB/s ≈ 3–5min | CI 增加 GHCR→ACR 同步；需要仓库账号与白名单 | 主选 |
| 直拉 GHCR | **实测 900s 拉 0 字节，不可用** | 零额外设施 | 否决 |
| Docker Hub 国内代理（1ms.run / daocloud） | 可拉通用镜像，`nvidia/cuda` 约 300s | 只代理 Docker Hub，不代理 GHCR | 备选 / 过渡 |
| 平台 PyTorch 镜像 + 启动脚本 pip | 10–30min，易被网络/编译打断 | 每次冷启都赌网络 | 拒绝 |
| 智星云自定义镜像 | 本地克隆快 | 镜像单独计费、按账号、更新要重建 | 后续可选优化，尤其 3D/视频大镜像 |

镜像仍遵守「镜像只装代码与依赖，不烤权重」的既有红线。ACR 只做搬运，不改变镜像内容与 digest。

ACR 同步的具体约束：

- 用**公开**仓库（`registry.cn-hangzhou.aliyuncs.com/<ns>/aigc-worker`），拉取不需要凭据，实例内不做 `docker login`。
- 同步 job 在 `worker-v*` tag、`worker-image` 成功后、或手动触发时跑；用 `skopeo copy --all` 保留 multi-arch 与 digest。默认分支的 `:edge` 也同步，供 Phase 0/2 试用；但 `AIGALAXY.workerImage` 只钉验收过的 `sha-*` / `worker-v*`。
- `shared/contract.js` 里固化 **digest**（`@sha256:`），不写 `:latest` / `:edge`，保证创建拉到的镜像与验收镜像一致。
- 同步失败不阻塞 GHCR 发布；Provider 侧在 ACR 拉取失败时回退 GHCR，并记录 `image_source=acr|ghcr` 与耗时，供 Phase 0 对比。

CI 落点：不改现有 `worker-image.yml` 的构建逻辑，新增一个独立的 `worker-image-acr.yml`，由 `workflow_run`（`worker-image` 成功后）或 `worker-v*` tag 触发：

```text
permissions: packages: read（拉 GHCR）+ 无 contents 写
secrets: ACR_REGISTRY / ACR_NAMESPACE / ACR_USERNAME / ACR_PASSWORD
steps:
  1. docker login ghcr.io（GITHUB_TOKEN）
  2. skopeo copy --all docker://ghcr.io/<owner>/aigc-worker:<tag>
       docker://<ACR>/<ns>/aigc-worker:<tag>
  3. docker buildx imagetools inspect 取 digest，写进 job summary
  4. 失败只红这个 job，不回滚 GHCR 发布
```

Phase 0 只需要人工 `docker pull` 对比，不要求 CI 先就绪；CI 可以在 Phase 1 收尾时再上。

---

## 3. 生命周期与防空烧状态机

### 3.1 正常启动

```text
读配置 → 校验 AccessKey/SecretKey
  → 拉 get_price_info / get_configs / get_available_selector / get_specifications
  → 按预算与卡型偏好选 spec
  → create_kvm_instance_query_price（预算闸门）
  → 写 pending intent（ext_rid + note，尚无 instanceName）
  → create_kvm_instance（due_mode=-1, autorenew_on=false, pack_time=N）
  → 立即写 pending record（instanceName）
  → 轮询 get_instance_detail 到 Status=1
  → 取 Url / SshPort / Init_passwd
  → 密码登录安装公钥
  → 上传并 nohup 执行引导脚本（docker pull + docker run）
  → 建 SSH 隧道 → 本机 endpoint
  → SessionManager /health 握手 → ready
```

关键点：

- `due_mode=-1`：即使 Host 完全失联，到期也会释放磁盘，不会进入 `Status=8`。
- `autorenew_on=false`：不会因为 Host 崩溃而无限续费；最坏损失 = `pack_time` 小时租金。
- `ext_rid`：创建超时重试时平台拒绝重复创建。`ext_rid` / `ext_uid` **不会**回显在实例详情里，所以不能靠它们反查；反查依赖 `note`。
- `note`：写成 `aigc-studio/<shortRid>`。**实测 `keyword` 不搜 `Note`**（三种关键词均 0 条），这条反查路径不成立。
- 预算闸门（自动路径）：`query_price` 返回的总价必须 ≤ `当前负载档 maxHourlyBudget（2D ¥6 / 视频·3D ¥10）× pack_time`，否则直接拒绝，不创建，错误码 `budget_exceeded`。手动选机路径可由用户在确认弹层里显式允许本次超预算；该授权只对本次请求有效，不写回设置。
- **到期保护**：初始 `pack_time` 是预付费封顶（2D 默认 2h，视频/3D 默认 3h），不是预期时长。`pollEndpoint` / `checkAlive` 同时检查 `Due_time`：剩余不足 15 分钟且仍有任务时，调用 `renew_instance` 续 1 小时；初始 `pack_time` 与所有续租合计受 `maxSessionHours=8` 与预算上限约束。
- **续租失败分级**：余额不足 / 权限 / 参数类确定性错误**直接短路**，不重试；仅超时与 5xx 重试 **3 次**。失败后只把会话标成「不再接新任务」，**不强杀正在跑的任务**；任务若在到期前完成，仍正常拉回产物；真正到期失联才写 `billing_session_expired`。
- 「仍有任务」= `run.options.getBusyJob()` 非空（当前 Host 队列的 remote-gpu lane 有 running），或 `queue.list()` 里存在同 provider 的 `queued` / `waiting-session` 任务；纯 `ready` 空闲不续租。`getBusyJob` 已在 `app-runtime.js` 注入，不需要新接口。
- **创建超时**：`provisionDeadlineMs=15min` 内没到 `Status=1`，按状态处理：`Status=-1` 先 `error_refund` → 再 `release_keepped_disk`；`Status=1/4/5/7` 直接 `stop_instance_with_refund(release_disk=1)`；最后复查 `Status=0`。不允许「超时了先留着看看」，那会按小时继续计费。

### 3.2 正常停止

```text
SessionManager.stop
  → provider.teardown
  → 关隧道、删私钥
  → stop_instance_with_refund(release_disk=1)
  → 轮询 detail 到 Status=0 且 DiskReleaseTime>0
  → 清 pending record
```

`release_disk=1` 是第一步，不是唯一一步：部分实例/异常路径可能仍落到 `Status=8`，所以第二步必须检查并调用 `release_keepped_disk`。

`release_disk=1` 的语义只覆盖「随实例释放磁盘」；如果平台在退租时返回成功、但异步处理尚未完成，仍可能出现短暂的 `Status=8`。Provider 必须把「退租成功」和「释放确认」分开：前者是接口返回，后者是轮询到 `Status=0 && DiskReleaseTime>0`。

### 3.2a 停止与释放的幂等契约

`teardown()` 与 `cleanupPending()` 共用同一个内部函数 `releaseInstance(instanceName, { reason })`：

```text
1. 查 detail
   - 明确不存在（平台返回 not found）→ 视为已释放，返回 ok
   - Status=0 且 DiskReleaseTime>0 → 返回 ok
2. Status ∈ {1,4,5,7}
   → stop_instance_with_refund(release_disk=1)
   → 回到第 1 步复查（最多 2 轮；若复查变成 8，落入第 3 步）
3. Status=8
   → release_keepped_disk
   → 回到第 1 步复查
4. Status=-1
   → error_refund → release_keepped_disk → 回到第 1 步
   （error_refund 失败时仍继续释放磁盘；两者是独立动作）
5. Status=-2
   → release_keepped_disk → 回到第 1 步
6. 任意一步 API 失败
   → 返回 ok:false，保留 pending record；不抛异常
```

关键约束：

- 函数**幂等**：重复调用不会重复退租或报错；已 `Status=0` 直接返回成功。
- 只有 `Status=0` 且 `DiskReleaseTime>0` 才算「干净」；其他一切状态都继续尝试。
- `teardown()` 返回 `ok:false` 时，`SessionManager` 会写 pending record 并阻止切换来源（`releaseFailure`），与 Vast 一致。

### 3.3 异常中断（进程崩溃 / 断电 / 强杀）

| 崩溃时刻 | 平台侧残留 | 下次启动如何发现 | 如何释放 |
| :--- | :--- | :--- | :--- |
| create 请求已发出、响应未落盘 | 实例已创建，`instanceName` 未知 | pending intent 的 `ext_rid` + `note` 前缀；`get_instance_list(statusAll)` 反查 | stop+release |
| 实例已创建、pending 已写 | `Status=1/4` | pending record | stop+release |
| 已退租、磁盘未释放 | `Status=8` | pending record 或实例列表 `statusKeeppedDisk` | `release_keepped_disk` |
| 已 release、确认前崩溃 | `Status=0` | pending record | 查询确认后清记录 |

### 3.4 启动补清理（cleanupPending）

`cleanupPending(record)` 的决策表：

| 平台状态 | 动作 |
| :--- | :--- |
| 实例不存在（明确 not found） | 视为已释放，清记录 |
| `Status=1/4/5/7` | `stop_instance_with_refund(release_disk=1)` |
| `Status=8` | `release_keepped_disk` |
| `Status=-1` | `error_refund` → `release_keepped_disk`（`error_refund` 失败时仍继续释放磁盘） |
| `Status=-2` | `release_keepped_disk`（已退租金，但磁盘可能仍保留） |
| `Status=0` 且 `DiskReleaseTime>0` | 完成，清记录 |
| `Status=0` 但 `DiskReleaseTime=0` | 继续轮询/重试，不清理 |
| API 不可达 / 5xx | 保留记录，下次继续；**不消耗 TTL、不丢记录** |

> 与 notebook 的补清理不同，计费实例不能套用「24 小时 TTL / 5 次上限后放弃」。参照 `vast.cleanupPending`：只累计 `attempts` 供排障，永不因次数或时间丢弃记录。

### 3.5 应用重启恢复

与 Vast 一致：`runRestore` 遇到 `provider === 'aigalaxy'` 的记录，直接调用 `releaseRecord` 销毁实例，清本地会话记录，不尝试接管。

原因：SSH 私钥、隧道、Worker Token 都只在内存；保留实例只会继续计费。下次「连接」按当前预算重新创建。

> 实测补充：`reset` 后不能靠 `keyword` 找回实例（`keyword` 不搜 `Note`）。`pending-cleanup.json` 里的 `instanceName` 必须具备两个条件才可读：release 时 `Status=0` 且有 `DiskReleaseTime` 才删除；否则 `releaseRecord(record)` 必须直接查询 `instanceName` 详情并继续释放，不能依赖列表搜索。

### 3.6 切换算力来源

`releaseFailure(result, { phase: 'abandon' })` 返回中止切换的文案：如果 aigalaxy 实例释放未确认，不允许切走，避免用户以为已经停止而实际在计费。

### 3.7 费用失控的兜底顺序

1. `due_mode=-1`：到期自动释放磁盘（实测约 85 秒后 `Status=0`，这期间仍计费，不是即时兜底）。
2. `autorenew_on=false`：不自动续费。
3. 初始 `pack_time` + 续租合计 ≤ 8h：最长计费窗口。
4. Host 侧 `teardown`：正常/手动停止立即退租。
5. `cleanupPending`：崩溃后下次启动补释放。
6. 云端账本 `cloud-inventory`：**全量列表 + `Ctime` 时间窗**筛选（`keyword` 不搜 `Note`，只能按「最近 N 分钟创建、`ExtUid` 匹配、`Note` 前缀匹配」本地过滤），支持一键销毁（Phase 2）。
7. UI：`Status=8` 或未确认释放时持续显示「仍在计费」警告。

---

## 4. 前后端契约与配置

### 4.1 后端路由

新增：

| 路由 | 方法 | 作用 |
| :--- | :--- | :--- |
| `/api/aigalaxy/probe` | POST | 用未保存的 AccessKey/SecretKey 只读校验账号、余额、实名与权限 |
| `/api/aigalaxy/preview` | POST | 只读拉取卡型/库存/价格，跑选机打分，返回候选与预计单次成本；不创建实例 |

两条路由都返回 HTTP 200 + `{ ok, preview/probe }`，失败时带 `error.code/message`，便于设置抽屉展示空池与建议预算。

`probe` 的请求体是 `{ accessKey?, secretKey? }`：字段缺省时回退到已保存凭据；显式传入时只用于本次只读请求，不落盘。响应只回账号名/余额/实名状态/可用卡型，不回凭据。

### 4.2 前端设置抽屉

新增 `web/studio/settings/SettingsAigalaxySection.tsx`（Strict TS）：

- AccessKey / SecretKey 两个凭据字段（SecretKey 只显示已配置，不回显）。
- 人民币小时预算滑块：2D 默认 `¥6`，视频/3D 默认 `¥10`，范围 `¥1–¥30`；切换 `fast` 偏好时只影响排序权重，若最优候选超过预算，必须弹「超预算候选」确认，不得静默选中。
- 卡型偏好：自动 / 指定（下拉来自预览返回的实时卡型，不硬编码）。
- 显存下限：16G / 24G / 48G。
- 磁盘策略：Phase 1 固定「用完即弃」，只读展示；`keep` 在 Phase 2 才作为可选开关出现。
- 数据盘大小：0–200GB。
- 地域：自动 / 实时列表。
- 预付费时长：2D 默认 2 小时，视频/3D 默认 3 小时，可调 1–8 小时。
- 支付优先级：算力券优先 / 余额优先。
- 只读预览：库存漏斗、候选机、预计小时价与单次总账。
- 计费说明折叠块：明确「提前退租默认不释放磁盘」「保留盘按小时计费」「退款至算力券」。
- 地域提示：已实测有内网 HF 节点的机房显示「内网加速」；其他机房显示「公网下载，可能超时」。

`SettingsForm.jsx` 增加 aigalaxy 配置面板分支；判断条件不是 `form.provider === 'aigalaxy'`，而是下面 §4.2a 的 `openProviderPanel === 'aigalaxy'`。

### 4.2a `enabled:false` 与设置入口的可达性（必须解决）

现状 `SettingsForm.jsx` 用 `SETTINGS.providers`（= `ENABLED_PROVIDER_IDS`）过滤 `PROVIDER_GROUPS`，所以 `enabled:false` 的 aigalaxy **不会出现在设置抽屉里**。直接加一个 `form.provider === 'aigalaxy'` 分支是死代码。

Phase 1 的解决办法是在契约里增加一个可选能力位：

```js
aigalaxy: Object.freeze({
  ...,
  enabled: false,
  preview: true,   // 可配置、可预览，但不能被选为执行来源
})
```

- `SETTINGS.providers` 仍只含 `enabled:true`，`server/settings.js` 的来源校验不变。
- `SettingsForm.jsx` 的 `providerGroups` 过滤条件改为 `enabled.has(id) || PROVIDERS[id].preview === true`。
- `CommandPalette.jsx` / `ComputePopover.jsx` / `useProviderSelection.ts` / `web/logic/settings.js` 继续只读 `SETTINGS.providers`，因此预览项不会出现在算力弹层、命令面板或来源选择里；只有设置抽屉的配置入口可见。这是刻意的，不要为了「一致性」把这些入口也放行。
- 预览项单独渲染在 `cloud-gpu` 组末尾，带「预览 / 未开放」徽标；点击只展开配置面板，**不调用 `patchForm({ provider: id })`**。因此 `SettingsForm.jsx` 不能只靠 `form.provider === 'aigalaxy'` 判断是否渲染面板，要增加一个独立的 `openProviderPanel` 本地状态（或 `previewProvider`），否则预览项永远看不到配置区。
- `configuredProvidersOf()` 只有在 `enabled` 后才把 aigalaxy 计入已配置来源，避免工坊提前路由。
- `test/check-contract.mjs` 的必填能力位循环保持原样；另外单独断言：`preview` 若存在必须是布尔；`preview===true && enabled===true` 视为冗余，提示清理。
- `test/check-contract.mjs` 的注册表扫描只检查 `server/providers/index.js` 是否包含 `'aigalaxy'` 字面量；`createProvider` 的 `case` 分支与 `PROVIDER_IDS` 必须同时存在，否则运行期会落到 `default: throw`。Phase 1 即使不启用自动创建，也要先注册一个「读取配置 + probe/preview」的最小 Provider，不能让 `createProvider('aigalaxy')` 抛「未注册」。

这样 Phase 0 的账号/价格/预览数据可以直接在产品里验证，又不会让用户选到一个还不能执行任务的来源。Phase 0 P0 全绿后，把 `enabled` 翻 true，预览徽标自动消失。

### 4.3 TanStack Query

- `web/query/keys.ts` 增加 `aigalaxyQuote(params)`，命名空间 `['studio','aigalaxy-quote',params]`。
- `web/api/providers.ts` 增加 `probeAigalaxy` / `previewAigalaxy`。
- `web/query/useProviderQueries.ts` 增加 `useAigalaxyQuote` / `useRefreshAigalaxyQuote`。
- 设置保存走现有 `POST /api/app-settings { aigalaxy }`，`useComputeMutations.ts` 增加对应 mutation 或复用通用设置保存。

### 4.4 会话快照与计价显示

现状 `hourlyCost` 被界面默认当美元（TopBar 写死 `$`，`meteredSessionOf` 只认 `vast/salad`）。智星云是人民币，必须显式区分：

在 `shared/contract.js` 增加纯函数：

```js
export function providerCurrencyOf(provider) {
  return provider === 'aigalaxy' ? 'CNY' : 'USD'
}
```

`web/logic/status.js` 的 `meteredSessionOf` 增加 `aigalaxy`，返回 `currency`；`TopBar.jsx` 按 `currency` 选 `¥` / `$`。不做快照字段迁移，避免旧客户端读不到。

### 4.5 模型来源白名单

`models/*/spec.json` 里显式声明 `providers` 的模型不会自动获得新来源。需要逐项确认后追加 `'aigalaxy'`，并跑 `npm run models:build`、`npm run models:check`。

首批建议只放开 2D + 视频：

- 2D：`sdxl-lightning`、`flux2-klein-4b`、`z-image-turbo`、`qwen-image-2.1` 等。
- 视频：`wan22-i2v-a14b`、`ltx-2.5`、`minimax-h3-turbo`（视镜像与显存）。
- 3D：Trellis2 / Hunyuan3D 不在 `models/*/spec.json` 白名单里，而是走 `mesh3d` 能力位；它们通过 Worker `/health.capabilities.mesh3d` 暴露，因此不需要改模型资产，但选机必须按 cu124（sm_80–90）与 24G+ 显存过滤，Phase 0 验收后再对 aigalaxy 开放。

`shared/workshop-compute.js` 的 `WORKSHOP_CLOUD_PROVIDER_IDS` 与 `server/app-runtime.js` 的 `workshopConfiguredProvidersOf()` 也要同步，否则工坊不会把 aigalaxy 当作可用云端。

另一个必须处理的隐式默认：`shared/models-guide.js` 的 `LOCAL_PROVIDER_IDS` 是
`PROVIDER_IDS.filter(id => PROVIDERS[id]?.kind !== 'cloud-api')`，所以**只要新增 aigalaxy，所有未显式声明 `providers` 的模型都会自动被认为支持 aigalaxy**。这会在开放当天把未经真机验证的模型一起放出去。

处理方式：

- Phase 1（`enabled:false`）不受影响，因为 aigalaxy 不可选为执行来源（`preview:true` 只放行设置抽屉）。
- 翻 `enabled:true` 的同一个提交里，把 `aigalaxy` 从「隐式默认集合」排除：

```js
const DEFAULT_PROVIDER_IDS = LOCAL_PROVIDER_IDS.filter(
  (id) => id !== 'local-gpu' && id !== 'aigalaxy',
)
```

- 想要在 aigalaxy 上跑的模型必须在 `models/*/spec.json` 显式列出 `'aigalaxy'`；这与 `local-gpu` 的既有策略一致。
- `test/check-contract.mjs` 增加断言：`presetProvidersOf({})` 不含 `aigalaxy`，防止以后有人误改回隐式包含。

### 4.6 云端账本

`server/cloud-inventory.js` 增加：

- `normalizeAigalaxyInstances(payload)`：过滤 `Note` 前缀 `aigc-studio`，`billing = Status ∈ {1,4,5,7,8}`（`7` 重启失败仍需运维介入，仍可能计费）。
- `sync` 的 `providers` 列表加入 `aigalaxy`。
- `destroyResource('aigalaxy:<instanceName>')` 调用同一套 stop+release 流程。
- 控制台链接：`https://gpu.ai-galaxy.com/console/...`（具体路径 Phase 0 确认）。

Phase 1 可先只做只读账本，Phase 2 再接一键销毁与 UI。

### 4.7 探针工具契约（`tools/aigalaxy-probe.mjs`）

Phase 1 的验收与 Phase 0 的复测都走同一个入口，避免再写一次性脚本：

> 当前 `.tmp/aigalaxy/p0-readonly.mjs` 是 Phase 0 的临时只读探针；Phase 1 把它收编成 `tools/aigalaxy-probe.mjs` 的 `price` / `sweep` 子命令后，`.tmp` 脚本即可删除。

```text
node tools/aigalaxy-probe.mjs price
  → 打印 get_price_info / get_configs 的卡型、显存、小时价、地域

node tools/aigalaxy-probe.mjs quote --workload 2d --gpu "GeForce RTX 4090" --hours 2
  → 只读：selector + specifications + create_kvm_instance_query_price，不创建

node tools/aigalaxy-probe.mjs create --workload 2d --hours 1 --yes
  → 真正创建实例；必须显式 --yes；创建后立即打印 instanceName 与 pending 记录路径

node tools/aigalaxy-probe.mjs status --name <instanceName>
  → 打印 Status / Due_time / DiskReleaseTime / KeeppedDiskCost / 计费字段

node tools/aigalaxy-probe.mjs release --name <instanceName> --yes
  → 走 releaseInstance() 的同一套幂等函数；打印最终 Status 与 DiskReleaseTime

node tools/aigalaxy-probe.mjs sweep
  → 列出所有 Note 前缀为 aigc-studio 的实例；只读，不自动删除

node tools/aigalaxy-probe.mjs sweep --release --yes
  → 对列表里 Status ∈ {-2,-1,0,1,4,5,7,8} 的实例逐个走 releaseInstance()；
    先打印将释放的清单，确认后才执行；结果逐条打印
```

约束：

- 所有写操作必须 `--yes`；默认只读。`sweep --release --yes` 必须先打印清单再执行，不能静默批量删。
- `sweep --release` 释放**所有** `aigc-studio-*` 实例，包括另一个工作区/另一个客户端正在用的实例；只应在确认没有其他活跃会话时使用。
- `create` 必须显式 `--hours`，且受 `maxSessionHours=8` 与 `maxHourlyBudget` 钳制。
- 输出同时支持 `--json`，便于 Phase 0 把数字直接贴进 §7.7。
- 凭据从 app-config 的加密凭据读取，或 `GALAXY_ACCESS` / `GALAXY_SECRET` 环境变量（与本地 `.env` 同名，避免再造一套前缀）；不写进 argv。

---

## 5. 权重拉取与持久化

### 5.1 三条路线对比

| 路线 | 冷启动 | 热启动 | 日均存储成本 | 适用 |
| :--- | :--- | :--- | :--- | :--- |
| 纯临时盘 + 内网 HF | 10–45GB，命中缓存按内网速度 | 每次都重下 | 0 | 默认 |
| 保留磁盘（Status=8） | 无下载 | 从保留盘重建 | ≈1.92–2.88 元/天 | 重度用户可选 |
| 共享盘 | 平台预置模型 | 挂载即用 | 绑定实例剩余时长 | 只有平台模型，不能当自有缓存 |

### 5.2 `worker/hub_download.py` 扩展

> **2026-12-10 实测修正**：内网 HF 节点在 `js` 机房返回 500 / 超时，hf-mirror 实测 38 KB/s。**内网加速不能作为默认路径**，必须实现为「可选探测 + 自动回退」，且回退目标要能在可接受时间内下载完 10–45GB。

现状：`apply_model_source('hf-mirror')` 会把 `HF_ENDPOINT` 设为 `https://hf-mirror.com`；`huggingface_hub` 在**导入时**读取 `HF_ENDPOINT`。所以最稳的做法不是运行时再改环境变量，而是 Host 在 `docker run -e HF_ENDPOINT=...` 时就把内网地址注入进程环境，Python 启动即生效。

**实测后的新策略**：

1. 启动时对候选端点做一次 5 秒探活（`HEAD /` 或 `GET /api/models/<小仓库>`）；内网节点只在返回 200 时才启用。
2. 内网不可用时，按 `modelscope` → `hf-mirror` → `huggingface` 顺序尝试，但每个端点先测 10 秒吞吐，低于 **2 MB/s** 直接跳过——38 KB/s 的端点用了只会把 `pack_time` 耗尽。
3. 如果所有端点都低于阈值，Provider 在创建实例前就返回 `budget_exceeded` 之外的明确错误（新增内部原因 `model_download_unavailable`），**不要创建一个注定下不完权重的实例**。
4. 权重下载进度必须能反馈给 Host（Worker 已有下载进度事件），用于「剩余时间 vs `Due_time`」的续租判断。

需要补的是「未命中/不可达时的回退」：

1. 新增 `AIGC_MODEL_ENDPOINT`（当前自定义端点）与 `AIGC_MODEL_ENDPOINT_FALLBACKS`（逗号分隔，如 `https://hf-mirror.com,https://huggingface.co`）。
2. `hub_file_download` / `hub_snapshot_download`：先试自定义端点；捕获连接/超时/404 后，**在子进程里**用下一个回退端点重试；全部失败再抛原错误。
3. `modelscope` 路径保持现有优先级：先魔搭，失败回退 HF 链。
4. 自定义端点下默认 `HF_HUB_DISABLE_XET=1`，避免 `hf_xet` 不走镜像；可用环境变量显式覆盖。
5. 失败日志只记端点 host 与错误类型，不打印 Token。

注意：回退必须按「单个文件/单次快照」进行，不能把 `HF_ENDPOINT` 永久改成回退值。`huggingface_hub` 1.x 在导入时读取 `HF_ENDPOINT`，进程内再改环境变量**不会**让未重建的客户端换端点；这也是为什么当前 `apply_model_source()` 必须在 import 前调用。实现上二选一：

1. 每次尝试起**子进程**（`python -c` 或 `multiprocessing`），带不同的 `HF_ENDPOINT` 环境；最稳，但多一次解释器启动。
2. 在进程内显式改 `huggingface_hub.constants.ENDPOINT` 并重建 `HfApi`，用 `try/finally` 恢复；快，但依赖 1.x 内部符号。

推荐 1，尤其视频/3D 这种单次几十 GB 的下载——多 1 秒解释器启动远小于一次错误端点重试的时间。

`worker/inference/video_wan22.py` 的 `_hf_resolve_url` 也读 `HF_ENDPOINT`，需要同样的回退循环；`_auth_headers_for_url` 目前只对 `huggingface.co` / `hf-mirror.com` 加 Token，自定义内网端点默认不加，避免把 Token 发给内网缓存。

### 5.3 保留磁盘的决策

默认 `ephemeral`：权重每次从内网 HF 拉。理由：

- 200GB 系统盘已包含在实例价内，不额外收存储费。
- 保留盘每月 57.6 元起，对低频用户不划算。
- 换卡复用未确认；如果保留盘只能回原规格，热池价值有限。

`keep` 模式**不在 Phase 1 开放**：先只落地 `ephemeral` 闭环，确保任何路径都不残留 `Status=8`。Phase 0 确认保留盘能换卡/换规格复用后，再在 Phase 2 开放开关与 UI 管理入口；届时必须显式开启，并在 UI 常驻「保留盘计费中」提示与「立即释放」按钮。释放动作与 teardown 的第二步共用同一个幂等函数。

---

## 6. 完整文件改动清单

### 6.1 契约与配置

| 文件 | 改动 |
| :--- | :--- |
| `shared/contract.js` | `PROVIDERS.aigalaxy`、`PROVIDER_GROUPS`、`AIGALAXY` 常量、`providerCurrencyOf()`、`ROUTES.aigalaxyProbe/aigalaxyPreview` |
| `shared/contract.js`（错误码） | `ERROR_CODES` 增加 `billing_session_expired`、`budget_exceeded`（`layer: 'host'`，均配客户端文案） |
| `shared/contract.js`（能力位） | `PROVIDERS.aigalaxy.preview = true`；`test/check-contract.mjs` 校验布尔与「enabled 时 preview 冗余」 |
| `shared/workshop-compute.js` | `WORKSHOP_CLOUD_PROVIDER_IDS` 增加 `aigalaxy` |
| `shared/models-guide.js` | `DEFAULT_PROVIDER_IDS` 排除 `aigalaxy`，要求模型显式声明 |
| `server/app-config/state.js` | `COMPUTE_KEYS` 增加 `'aigalaxy'` |
| `server/app-config/aigalaxy.js` | 新增：归一、patch 校验、凭据双字段 |
| `server/app-config.js` | `aigalaxy.json` 凭据读写、`getAigalaxyConfig`、`publicAigalaxyView`、`saveAigalaxySettings` |
| `server/routes/app-settings.js` | 处理 `body.aigalaxy` 与 telemetry |

### 6.2 Provider 与路由

| 文件 | 改动 |
| :--- | :--- |
| `server/providers/ssh-tunnel.js` | 新增：从 `vast-ssh.js` 抽出的通用隧道层 |
| `server/providers/vast-ssh.js` | 改为 re-export，行为不变 |
| `server/providers/aigalaxy-api.js` | 新增：签名、POST、错误归一、SSH/状态字段解包 |
| `server/providers/aigalaxy-selector.js` | 新增：预算/卡型/规格选择与成本估算 |
| `server/providers/aigalaxy-bootstrap.js` | 新增：密码装公钥、上传脚本、docker pull/run |
| `server/providers/aigalaxy.js` | 新增：Provider 生命周期 |
| `server/providers/index.js` | 注册 `aigalaxy`；Phase 1 先给一个最小实现（provision 抛 `invalid_request`，probe/preview 走 API 客户端），Phase 2 再补完整生命周期 |
| `server/providers/provider.js` | `PROVIDER_ERROR_CODES` 增加 `billing_session_expired`、`budget_exceeded`；`ComputeProvider.id` 注释补 `aigalaxy` |
| `server/routes/aigalaxy.js` | 新增：probe / preview |
| `server/routes/all.js` | 注册路由 |
| `server/app-runtime.js` | 注入 `getAigalaxyConfig`；`configuredProvidersOf` / `workshopConfiguredProvidersOf` 增加 aigalaxy |
| `server/cloud-inventory.js` | 实例归一、sync、销毁、控制台链接 |
| `server/session/pending-cleanup.js` | 新增 `provider='aigalaxy'` 的记录分支（instanceName/extRid/note/stage） |
| `server/session/restorer.js` | `provider==='aigalaxy'` 时 `releaseRecord` 后清记录 |
| `server/jobs/submit.js` | `enabled:false` 时显式拒绝 `provider:'aigalaxy'`（旧队列快照/手工请求兜底） |
| `server/providers/index.js` | `instanceLostMessage` 增加 aigalaxy 文案（同文件内，`server/session.js` 只 import，不改） |

### 6.3 Worker

| 文件 | 改动 |
| :--- | :--- |
| `worker/hub_download.py` | 自定义 `AIGC_MODEL_ENDPOINT` + `AIGC_MODEL_ENDPOINT_FALLBACKS` + `HF_HUB_DISABLE_XET` |
| `worker/config.py` | 无需改；回退链通过 docker `-e` 注入的 `AIGC_MODEL_ENDPOINT_FALLBACKS` 读取（若选择走 CLI 参数再透传） |
| `worker/worker_server.py` | 无需改；现有 `apply_model_source()` 已足够 |
| `worker/inference/video_wan22.py` | URL 回退链；自定义端点不加 HF Token |
| `worker/deploy/docker-entrypoint.sh` | 自定义端点时默认禁用 Xet（可选） |

### 6.4 前端

| 文件 | 改动 |
| :--- | :--- |
| `web/api/providers.ts` | `probeAigalaxy` / `previewAigalaxy` |
| `web/query/keys.ts` | `aigalaxyQuote` |
| `web/query/useProviderQueries.ts` | `useAigalaxyQuote` |
| `web/query/useComputeMutations.ts` | aigalaxy 设置保存 mutation |
| `web/studio/settings/SettingsAigalaxySection.tsx` | 新增设置区 |
| `web/studio/settings/SettingsForm.jsx` | 增加 `openProviderPanel` 状态与配置面板分支（不依赖 `form.provider`） |
| `web/studio/settings/SettingsForm.jsx`（分组） | `providerGroups` 放行 `preview===true`；预览项点击写 `openProviderPanel`，不切换 `form.provider` |
| `web/studio/settings/providerIcons.jsx` | 图标 |
| `web/studio/ComputePopover.jsx` | `isAigalaxy` 分支、人民币费率；Phase 1 不展示磁盘模式（只有 ephemeral），Phase 2 再加 |
| `web/logic/status.js` | `meteredSessionOf` 增加 aigalaxy 与 currency |
| `web/studio/TopBar.jsx` | 按 currency 显示 `¥` / `$` |
| `web/dict/zh.js` / `web/dict/en.js` | 新增 `error.code.billing_session_expired`、`error.code.budget_exceeded` 与所有 aigalaxy 文案 |
| `web/logic/guidance.js` | `billing_session_expired` → 续费/缩短任务引导；`budget_exceeded` → 预算/选机引导 |
| `package.json` / `package-lock.json` | 新增 `ssh2`（精确版本，仅 bootstrap 动态 import） |

### 6.5 模型与测试

| 文件 | 改动 |
| :--- | :--- |
| `models/*/spec.json` | 首批 2D/视频模型 `providers` 追加 `aigalaxy` |
| `models/*/backends/diffusers.json` | 如该后端声明了 providers，同步追加 |
| `test/aigalaxy-api.mjs` | 签名向量、错误体兼容、状态解包（纯离线） |
| `test/aigalaxy-admission.mjs` | `enabled:false` 时：settings 拒绝切换、submit 拒绝入队、设置抽屉可见但不可选 |
| `test/ssh-tunnel.mjs` | 隧道抽取回归：Vast 参数化后 DoH/端口/密钥/子进程行为不变 |
| `test/aigalaxy-provider.mjs` | 创建→隧道→销毁→补清理全链路（假 API/假 SSH） |
| `test/run-all.mjs` | host 组加入上述测试 |
| `test/vast-provider.mjs` | 不改，作为隧道抽取的回归 |
| `tools/aigalaxy-probe.mjs` | 新增：price / quote / create / status / release / sweep（写操作必须 `--yes`） |

### 6.6 发布与镜像

| 文件 | 改动 |
| :--- | :--- |
| `.github/workflows/worker-image-acr.yml` | 新增独立同步 workflow（`workflow_run` 触发，`skopeo copy --all`，不阻断 GHCR 发布） |
| `worker/deploy/README.md` | 补充智星云 KVM + Docker 运行说明 |
| `docs/GPU_PROVIDER_COMPARISON.md` | 增加智星云条目与计费红线 |
| `docs/ROADMAP.md` | ✅ 已在 `**M3.7**` 之后追加「智星云 GPU Provider」条目，引用本文并标注「设计定稿、待 Phase 0」 |

---

## 7. Phase 0 真机验证清单

> 目标：不写业务代码，先用 `private-worker` + `ssh -L` 验证平台事实与成本模型。所有临时脚本放 `.tmp/`，不提交。

### 7.1 账号与 OpenAPI

> **执行顺序与预算**：总硬上限 **¥150**。先跑 P0，再跑 P1；P2 只在 P0/P1 完成后仍有余额时做。P0 内部也按 7.1 → 7.2 → 7.3 → 7.4 顺序，前三步每步尽量复用同一台实例。
>
> **最小成本读法**：7.1 的价格/库存/退款询价都是只读接口，0 元；7.2 与 7.3 可在同一台 4090 24G 上完成（1 小时）；7.4 复用同一台实例直到出图结束。P0 的理论最低成本约为 **1–2 个 4090 小时（按示例价 ¥2.5/h 约 ¥2.5–¥5）+ 少量续租**；实际以 `get_price_info` 为准。

- [x] 完成个人实名认证。
- [x] 控制台创建 AccessKey/SecretKey；白名单填 `0.0.0.0` 会被判定不匹配，改填 `1.48.138.158` 后放行。
- [x] 用 `curl --noproxy '*' https://myip.ipip.net` 记录国内直连出口 IP（`1.48.138.158`）；`api.ipify.org` 走代理，不能用。
- [x] 调 `get_main_account_info`：`Money=5`、`PowerMoney=0`、`VipLevel=0`、`CustomDiscount=1`。
- [x] 调 `get_configs` / `get_price_info` / `get_kvm_available_selector` / `get_instance_specifications`：24 种卡型，`js` 单地域，磁盘 0.0006。
- [x] **`keyword` 不搜 `Note`**：三种关键词均 0 条，反查路径不成立。
- [x] 确认 4090 ¥1.65（无货）、4090PLUS 48G ¥2.53（有货）、3090 ¥1.1（无货）、A6000 ¥2.4（无货）。
- [x] **按分钟折退**：剩余 0.236111h 可退 0.1967；实退 0.187（扣 5%），退至 `PowerMoney`。

### 7.2 创建与 SSH

- [x] 创建 1×3080（4090 无货），`image_name=ubuntu24_nvram_base`，`pack_time=1`，`due_mode=-1`，`autorenew_on=false`，`add_disk_size=0`，`bandwidth=32`，`pay_type_first=power`。
- [x] 记录 `Container_name`；`Status` 从 4 → 1 约 **40 秒**。
- [x] 用 `Init_passwd` 登录成功；注入公钥后密钥登录也成功。
- [x] `nvidia-smi`：**550.78 / CUDA 12.4**；`docker 26.1.0`；`lsblk` + `df -h` 已记录。
- [x] 系统盘 200GB（实可用 171GB）、Docker 可用（API 侧）；`docker run --gpus all` 因实例到期未跑完，待补。

### 7.3 内网 HF 与镜像

- [x] 实例内 `http://192.168.50.202:18090/` 返回 **500**，`/api/models`、`/resolve` 超时 → **内网节点在 `js` 不可用**。
- [x] hf-mirror 实测 **38 KB/s**（60s 2.27MB/440MB）；modelscope 首页 302 可达，未测下载速率。
- [~] 只测了 `js`；`js4` 未开实例。`hfAcceleratedDistricts` 当前应为空。
- [x] `huggingface_hub` 路径未测通（节点本身 500），无需再分兼容性。
- [ ] `HF_HUB_DISABLE_XET=1` 未测。
- [x] `docker pull` GHCR **900s 0 字节**；Docker Hub 直连 `hello-world` 60s 不通；`docker.1ms.run` / `docker.m.daocloud.io` 可用（alpine 7.81MB、CUDA base 约 300s）；DAOCloud 不含自有仓库。
- [ ] `docker run --gpus all -p 127.0.0.1:8765:8765 -e AIGC_WORKER_TOKEN=... <image>`，实例内 `curl 127.0.0.1:8765/healthz`。

### 7.4 Host 侧隧道与出图

> P0：前四条（隧道 + 2D 出图）必做。后两条视频/3D 属于 P1/P2，按预算执行。

- [x] Windows 上 `ssh -N -L 18765:127.0.0.1:8765` 建立成功（密钥登录），本机返回 200。
- [ ] 真实 Worker 的 `/healthz` 未测（实例上没有 Worker 镜像）。
- [ ] AIGC Studio 选 `private-worker`，填 `http://127.0.0.1:8765` + Token。
- [ ] 跑 SDXL / FLUX.2 Klein 4B 文生图，验证二进制产物回传与哈希。
- [ ] **P1**：跑一次 Wan 2.2 或 LTX-2.5（10–45GB 权重），大显存卡限时 1h，记录权重下载、加载、生成、MP4 回传。
- [ ] **P2**：跑一次 Trellis2 / Hunyuan3D（如镜像与 24G/48G 可用），记录显存峰值与磁盘占用。

### 7.5 共享盘 / 保留盘 / 零残留

> P1。若 P0 已用掉大半预算，本节只做「保留盘进入 `Status=8` → `release_keepped_disk` → `Status=0`」这一条，共享盘跨实例复用留到 Phase 2。

- [ ] `shareddisk/get_disk_list` 找一块模型盘；`mount_disk_query_price` → `mount_disk`；实例内 `lsblk` 确认挂载点；`unmount_disk` 后退费。
- [x] **零残留已用另一种方式验证**：两台都以 `release_disk=1` / `due_mode=-1` 结束，`statusKeeppedDisk=0`、`statusRunning=0`，账单无 KeptDisk 扣费。
- [ ] `stop_instance_with_refund(release_disk=0)` → `Status=8` 的路径未实测（预算内没制造保留盘）。
- [ ] 等 1 小时，查 `get_instance_detail` 的 `KeeppedDiskCost` 是否增长；确认计费口径。
- [ ] `create_kvm_instance_from_keepped_disk` 同卡型重建；再试不同卡型，确认是否允许换卡。
- [ ] `release_keepped_disk`，确认 `Status=0`、`DiskReleaseTime>0`、后续不再计费。
- [x] `statusAll` 仍有 2 条历史记录，但 `status=0` 且 `DiskReleaseTime` 已写；`statusKeeppedDisk=0`、`statusRunning=0`。
- [x] `get_balance_change_list`：仅两笔租金 + 一笔 0.187 算力券退费，无 KeptDisk 扣费。

### 7.6 崩溃恢复演练

> P1 收尾项，不单独租卡：复用 7.5 的实例，在 Host 侧 kill 进程模拟崩溃即可。3D 完整演练与多卡型横向对比属于 P2，预算不足时直接延后。

- [ ] 创建实例后立即 kill 掉 Host 进程（模拟崩溃），重启后按 pending 记录补清理。
- [ ] 在 `Status=8` 时 kill，重启后确认 `release_keepped_disk` 被调用。
- [ ] 断网 5 分钟后恢复，确认 `cleanupPending` 重试且不丢记录。

### 7.7 结果回填模板

Phase 0 每完成一项，直接把数字填进下面这张表；表里没有的结论不要写「已确认」。

| 项 | 实测值 | 证据 |
| :--- | :--- | :--- |
| AccessKey 是否可用 / 实名前置 |  |  |
| 白名单留空是否放行 |  | 控制台设置 + 探针结果 |
| 国内直连出口 IP（填白名单用） |  | `curl --noproxy '*' https://myip.ipip.net` |
| `get_configs` 卡型清单（含 4090 48G / 5090 / A800） |  | 原始 JSON |
| `get_instance_list?keyword=` 是否能搜到 `Note` |  | 实例列表响应 |
| 4090 24G 实时小时价 |  | `get_price_info` |
| 4090 48G 实时小时价 / 库存 |  | `get_price_info` + selector |
| 磁盘单价（0.0004 / 0.0006 / 其他） |  | `get_price_info` |
| 10 分钟退租的已付 / 可退 / 手续费 |  | `stop_instance_with_refund_query_price` |
| 50 分钟退租的已付 / 可退 / 手续费 |  | 同上 |
| 200GB 保留盘 1 小时的 `KeeppedDiskCost` 增量 |  | `get_instance_detail` |
| `release_keepped_disk` 后 `Status` / `DiskReleaseTime` |  | `get_instance_detail` |
| 各机房 `192.168.50.202:18090` 可达性 |  | 实例内 `curl` |
| 内网首次 / 二次下载 MB/s |  | `huggingface-cli` |
| hf-mirror / modelscope 公网 MB/s |  | 实例内 |
| ACR / GHCR `docker pull` 耗时 |  | 实例内 |
| 4090 24G 从创建到 `Status=1` 的耗时 |  | 轮询记录 |
| 2D 出图端到端耗时 / 产物哈希 |  | 工作台 |
| 视频短片耗时 / 峰值显存 / MP4 哈希 |  | 工作台（P1） |

---

## 8. 风险与决策记录

### 8.1 阻塞性风险（未关闭的都由 Phase 0 收口，不再需要产品拍板）

| # | 风险 | 影响 | 缓解 |
| :--- | :--- | :--- | :--- |
| 1 | 个人实名账号的 OpenAPI 权限/额度未知 | 可能拿不到 AccessKey 或卡型受限 | Phase 0 第一天验证 |
| 1a | `get_configs` 是否真能列出 4090 48G / 5090 32G / A800；`get_price_info` 是否给实时价 | 选机候选与预算闸门可能基于不存在的卡型 | Phase 0 第一步导出原始 JSON；缺失则从候选表自动剔除，不 fallback 到硬编码 |
| 2 | 4090 48G 是否真实可租、价格未知 | 「优先 48G」可能落空 | 以 `get_configs` 实时值为准；auto 模式回退 24G |
| 3 | SSH 只有密码，无公钥注入 | 必须引入 `ssh2` 或复杂 askpass | 推荐 `ssh2`，只在 aigalaxy 路径动态加载 |
| 4 | ACR 命名空间 / CI 权限待配置（选型已定） | 镜像同步 job 无法落地 | Phase 0 后申请 ACR 公开仓库；Provider 先支持 ACR/GHCR 双源 |
| 5 | 保留盘换卡复用未确认 | 「热池」价值不确定 | 默认 ephemeral；保留盘仅实验 |
| 6 | 退款只到算力券 | 预付费过多会锁资金 | 初始 2h/3h，续租合计 ≤ 8h，平台自动续费永远关闭 |
| 7 | `instance_name` 含手机号 | 日志泄露隐私 | 统一脱敏为 `aigalaxy-<hash>` |
| 8 | 小时计费可能向上取整 | 短任务成本高于预期 | Phase 0 实测退款/账单 |
| 9 | 3D 镜像全部基于 cu124（`Dockerfile.3d` / `trellis2` / `3d-slim`） | 5090 / Blackwell 跑不了 3D，A800/A100 可跑 | 3D 选机硬门槛限 sm_80–90；5090 的 3D 支持推迟到 cu128 3D 镜像 |
| 10 | 续租发生在 `pollHealth` 每 3s 一拍内，可能重复触发 | 多续 1 小时、重复扣费 | 用 `singleFlight('renew')` + 本地 `lastRenewAt` 去抖，同一个 `Due_time` 只续一次 |
| 11 | `renew_instance` 可能与任务自然结束竞争 | 任务已完成却多买 1 小时 | 续租前再查一次 `getBusyJob()`；续租后若 5 分钟内无任务，立即 `stop_instance_with_refund(release_disk=1)` |
| 12 | 视频/3D 权重 10–45GB，内网节点未命中时按公网速度可能 2.5–12h | 直接超过初始 `pack_time` 与 8h 硬顶 | Phase 0 记录各机房公网 MB/s；预计下载 > `maxSessionHours×0.5` 时在预览阶段直接标红并拒绝自动入队 |
| 13 | AccessKey 的 IP 白名单与动态公网 IP 冲突：实测本机国内出口 `1.48.138.158` 被拒 | 家庭宽带换 IP 后所有 OpenAPI 调用返回 `code:"4000"`，但文案是「IP 不在白名单」，容易被误判为签名/Key 错误 | Provider 侧把这条 `4000` 文案归一为 `auth_ip_not_allowed`（内部码，不新增用户可见错误码），引导用户去控制台更新白名单；不要自动重试。产品上应考虑「部署在固定出口的 Host」或「白名单留空」两种模式，Phase 0 需确认白名单是否可留空 |
| 14 | 本机存在 Clash Verge 分流：`app.ai-galaxy.cn` 走国内直连，`api.ipify.org` 走代理，出口 IP 不同 | 用户按「我的 IP」页面填白名单时可能填错（填成代理 IP） | 文档与 UI 都明确要求用 `curl --noproxy '*' https://myip.ipip.net` 或访问 `app.ai-galaxy.cn` 同线路的探测地址；Phase 0 用 `1.48.138.158` 验证 |
| 15 | `keyword` 不搜 `Note`，`ExtRid` 不回显列表 | 「创建请求已发出但响应未落盘」时无法反查实例，可能留下孤儿计费 | 创建前**同步**写 pending intent（`extRid` + 期望参数 + 时间窗），恢复时用「全量列表 + `Ctime` 时间窗 + `ExtUid` + `Note` 前缀」本地过滤；找不到就报警，不能静默 |
| 16 | 内网 HF 节点实测 500，hf-mirror 38 KB/s | 44GB 权重需 13 天，`pack_time` 必被耗尽 | 启动前做端点探活与 10s 吞吐抽样，低于 2 MB/s 直接判不可用并拒绝创建实例 |
| 17 | 直拉 GHCR 900s 0 字节；Docker Hub 直连不通；DAOCloud 不含自有仓库 | 实例起来后拉不到 Worker 镜像，白烧租金 | 唯一可靠路径是 ACR；Provider 需要在创建前用 `docker manifest inspect` 或 `curl -I` 预检镜像可达性，不可达就不创建 |
| 18 | `ssh2` 短时间连续重连会被服务端断开（首次成功、后续失败） | 引导后立刻建隧道会失败，误判为实例不可用 | 引导完成后等待 ≥60s 再建 `ssh -L`；失败按 60s 退避重试，最多 3 次 |
| 19 | 平台到期释放有约 85 秒延迟 | 到期后短暂仍计费；若在窗口内做状态判断会误读 | 以 `Status=0 && DiskReleaseTime>0` 为唯一「已释放」判据，不把 `Due_time` 当停止计费时刻 |
| 20 | 退租款只进算力券 | 用户以为「退租=退钱」 | UI 必须写「退款进入算力券账户，扣除 5% 手续费」，并在释放确认弹层显示实退金额 |

### 8.2 决策记录（已拍板）

| # | 决策 | 选项 | 结论 |
| :--- | :--- | :--- | :--- |
| D1 | 默认磁盘策略 | ephemeral / keep | **ephemeral**；Phase 1 不开放 keep，Phase 2 再评估 |
| D2 | 预付费时长 | 2D 2h / 视频 3D 3h / 统一 3h | **2D 默认 2h，视频/3D 默认 3h**；剩余 15min 且有任务时续 1h；8h 硬上限 |
| D3 | SSH 密码引导 | `ssh2` / 系统 ssh+askpass / 自定义镜像 | **`ssh2`** |
| D4 | 镜像仓库 | ACR / GHCR / 平台自定义镜像 | **ACR**，digest 固定 |
| D5 | 默认卡型 | 4090 24G / 4090 48G / 自动 | **自动**：2D 24G；视频/3D 按 48G+ 显存和性价比排序，缺货回退 24G |
| D6 | 上线开关 | 立即 enabled / Phase 0 后 enabled | **Phase 0 的 P0 全绿后**；P1 不阻塞 |
| D7 | 货币显示 | 统一美元 / 按 provider 显示人民币 | **按 provider 显示 `¥`** |
| D8 | 支付优先级 | 算力券优先 / 余额优先 | **算力券优先**（避免券过期） |
| D9 | 云端账本 | Phase 1 只读 / Phase 2 一键销毁 | **Phase 1 只读 + Phase 2 销毁** |
| D10 | 模型范围 | 全量 / 2D+视频 / 仅 2D | **2D+视频先行**，3D 验收后放开 |
| D11 | 共享盘 | 接入 / 不接入 | **不接入**（不是用户权重卷） |
| D12 | 续租失败处理 | 强杀 / 等待收尾 / 无限重试 | **只停新任务，不杀在跑任务；到期失联才标 `billing_session_expired`** |
| D13 | 预算分档 | 全局 ¥6 / 全局 ¥10 / 按负载 | **2D ¥6，视频/3D ¥10**；fast 不得静默超预算 |
| D14 | 5090 范围 | 全负载 / 仅视频 / 排除 | **仅 cu128 视频**；2D 与 3D（cu124）排除 |
| D15 | Phase 1 边界 | 仅 API / API+设置 / 含自动创建 | **API + 探针 + 设置抽屉，`enabled:false` + `preview:true`** |
| D16 | 地域策略 | 白名单 / 全部允许 / 优先实测 | **优先有内网 HF 的机房，其他显式提示公网风险** |
| D17 | 常驻隧道 | `ssh2` 长连接 / 系统 ssh | **系统 `ssh -N -L`**（`ssh2` 只做一次性引导） |
| D18 | 到期错误码 | 复用 / 新增 | **新增 `billing_session_expired`** |
| D19 | 超预算行为 | 硬拒绝 / 软确认 | **自动硬拒绝（`budget_exceeded`），手动确认一次** |
| D20 | Phase 0 预算 | ¥80 / ¥150 / ¥300 / 不设限 | **¥150 硬上限**，P0 → P1 → P2 顺序执行 |

---

## 9. 分阶段实施建议

| 阶段 | 内容 | 退出条件 |
| :--- | :--- | :--- |
| Phase 0 | 本文第 7 节真机验证，不写业务代码；总预算 ≤ ¥150（首轮已花 ¥1.60，退 ¥0.187 算力券） | P0 机制类全绿；**剩余阻塞：ACR 同步后重跑镜像/GPU/出图**；P1 未开始 |
| Phase 1 | Host API 客户端 + `tools/aigalaxy-probe.mjs` + 设置抽屉（凭据/预算/只读预览），`enabled:false` + `preview:true`；**只做 `ephemeral`** | `test/aigalaxy-api.mjs` 离线全绿；探针能创建/查询/销毁；设置抽屉可见但不可选为执行来源；任何路径无 `Status=8` 残留 |
| Phase 2 | Provider 自动创建 + SSH 隧道 + 补清理；Phase 0 确认换卡复用后，再开放 `keep` 开关与 UI | `test/aigalaxy-provider.mjs` 全绿；崩溃演练通过 |
| Phase 3 | 云端账本 + UI 计费警告 + 保留盘管理 | 无残留实例；保留盘可一键释放 |
| Phase 4 | 模型白名单 + 视频/3D 验收 + 镜像同步 CI | 2D/视频/3D 各一条真机产物 |

---

## 10. 文档验收标准

本文档作为 Phase 1 的输入。打勾的是**文档已闭合**；未打勾的是**实现或 Phase 0 的输入**，不是新的产品决策。

- [x] 文档已给出 `PROVIDERS.aigalaxy` 的能力位（含 `preview`）、`AIGALAXY` 常量、两条新错误码的唯一来源；实现时以 `test/check-contract.mjs` 校验。
- [x] 释放状态机（§3.2a）的文档覆盖 `Status` 的 `-2/-1/0/1/4/5/7/8` 全部分支；离线用例在 Phase 1 实现。
- [x] 退款粒度、磁盘单价、`keyword` 行为、内网 HF 状态均已实测并写回 §1.2a / §1.5 / §5.2 / §8.1。
- [ ] **剩余 P0**：真实 Worker 镜像可达（阻塞在 ACR 同步）、`docker run --gpus all`、2D 出图、`Status=8` 保留盘成本、`js4` 机房。
- [x] `keep`、5090、共享盘、3D 的开放条件都写死在文档里，不依赖口头约定。
- [x] 任何「未确认」项都明确标注为 Phase 0 或 Phase 2 的输入，不阻塞 Phase 1 的 `ephemeral` 闭环。

---

## 11. 参考

- OpenAPI v2 文档：`https://s.apifox.cn/b0fc397f-c455-4c9a-9d82-875fc48ae106/doc-5644954`
- 接口签名：`https://s.apifox.cn/b0fc397f-c455-4c9a-9d82-875fc48ae106/doc-5644959`
- 实例状态：`https://s.apifox.cn/b0fc397f-c455-4c9a-9d82-875fc48ae106/doc-6898147`
- 实例费用：`https://s.apifox.cn/b0fc397f-c455-4c9a-9d82-875fc48ae106/doc-6898243`
- 提前退租：`https://s.apifox.cn/b0fc397f-c455-4c9a-9d82-875fc48ae106/api-298742527`
- 释放保留磁盘：`https://s.apifox.cn/b0fc397f-c455-4c9a-9d82-875fc48ae106/api-242528020`
- 内网 HF 节点：`https://gpu.ai-galaxy.cn/docs_v2/智星云内网huggingface 加速节点使用教程.html`
- Docker 指南：`https://gpu.ai-galaxy.cn/docs_v2/智星云AI主机docker使用指南.html`
- 云盘说明：`https://gpu.ai-galaxy.cn/docs_v2/如何使用云盘.html`


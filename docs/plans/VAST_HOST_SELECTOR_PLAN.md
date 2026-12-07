# Vast.ai 主机选择器：防费用膨胀公式与接入规划

> **状态：内核、只读预览、正式 Provider 与设置页 UI 均已落地（2026-12-06）**
> **实现模块**：[`server/providers/vast-host-selector.js`](../../server/providers/vast-host-selector.js) · [`server/providers/vast.js`](../../server/providers/vast.js)（生命周期）· [`server/providers/vast-api.js`](../../server/providers/vast-api.js) · [`server/providers/vast-ssh.js`](../../server/providers/vast-ssh.js)（SSH 隧道）· [`server/routes/vast.js`](../../server/routes/vast.js) · [`web/studio/settings/SettingsVastSection.jsx`](../../web/studio/settings/SettingsVastSection.jsx)（设置页）· [`shared/contract.js`](../../shared/contract.js) (`VAST` / `PROVIDERS.vast` / `ROUTES.vastPreview`)
> **验证工具**：[`test/vast-host-selector.mjs`](../../test/vast-host-selector.mjs)（离线回归） · [`test/vast-provider.mjs`](../../test/vast-provider.mjs)（Provider 离线回归） · [`test/check-client-vast.mjs`](../../test/check-client-vast.mjs)（设置页渲染 / 交互） · [`tools/probes/vast_selector_probe.mjs`](../../tools/probes/vast_selector_probe.mjs)（只读实时盘面探针）
> **背景依据**：[`GPU_PROVIDER_COMPARISON.md`](../GPU_PROVIDER_COMPARISON.md) · [`MODEL_QUANTIZATION_AND_CLOUD_GPU_PLAN.md`](../archive/completed-plans/MODEL_QUANTIZATION_AND_CLOUD_GPU_PLAN.md)（2026-11-26 真机实测 `$0.039/GB` 流量费占单实例成本 81% 的事故复盘）

---

## 1. 为什么要防费用膨胀（三大隐性账单陷阱）

在 Vast.ai 这类市场型 GPU 平台上，**简单按小时标价 `dph_total` 从低到高排序会系统性踩坑**：

1. **入站下载流量费陷阱（`inet_down_cost`）**：部分高带宽机器的 `dph_total` 看似很低，但 `inet_down_cost` 高达 `$0.039/GB`。冷启拉取镜像 + 大模型权重（约 `13–34 GB`）时，仅一次冷启下载费就可达 `$1.17–$1.51`，超过整小时 GPU 算力费。
2. **默认小盘虚低报价（`allocated_storage` 未对齐）**：不传 `allocated_storage` 时，API 返回的 `dph_total` 只按极小默认盘计算；实际挂载 `50–80 GB` 磁盘后，小时总价和停机留盘费会明显上涨。
3. **高停机盘费与慢冷启空烧（`storage_cost` / `inet_down` / `disk_bw`）**：
   - `storage_cost` 偏高（如 `$0.67/GB/月`）的机器，停机保盘几小时就比销毁重租还贵；
   - `inet_down` 或 `disk_bw` 过低，会把冷启等待拖长到 5–15 分钟，期间 GPU 空转照常按秒计费。

---

## 2. 核心防费用膨胀公式

选择器在查询与评估阶段统一按真实工作负载（`workload`）计算**单次会话有效成本**与**停机保盘盈亏平衡点**，而不是看裸小时价。

### 2.1 查询阶段口径对齐

向 Vast `POST /api/v0/bundles/` 发起查询时，强制传入：

- `allocated_storage = workload.diskGb`（使返回的 `dph_total` 已包含真实所需磁盘的按小时费用）
- `inet_down_cost <= $0.01/GB`（熔断上限，先在 API 层过滤天价流量机器）

### 2.2 冷启耗时与单次会话有效成本

设工作负载总下载量为：

$$
D_{\text{total}} = \text{imageGb} + \text{modelDownloadGb} \quad (\text{GB})
$$

考虑实际下载折算系数（`downloadEffectiveRatio = 0.6`）与容器启动固定开销（`bootOverheadSec = 25s`），冷启耗时估算为：

$$
B_{\text{eff}} = \max(50,\ \text{inet\_down}) \times 0.6 \quad (\text{Mbps})
$$

$$
T_{\text{cold}} = \text{round}\left(\frac{D_{\text{total}} \times 8 \times 1000}{B_{\text{eff}}} + \frac{D_{\text{total}} \times 1024}{\max(300,\ \text{disk\_bw})} + 25\right) \quad (\text{秒})
$$

根据用户选择的预计使用方式 `sessionMode` 确定摊销时长 $H_{\text{expected}}$：

| `sessionMode` | 语义 | $H_{\text{expected}}$ | 冷启权重倍率 | 稳定性权重倍率 |
| :--- | :--- | ---: | ---: | ---: |
| `quick` | 短测几张（~20 分钟） | `0.35 h` | `1.40` | `0.90` |
| `standard` | 常规创作（~1 小时，默认） | `1.00 h` | `1.00` | `1.00` |
| `heavy` | 重度连跑（2 小时+） | `2.50 h` | `0.60` | `1.35` |

**单次会话有效成本（核心防膨胀指标）**与**等效小时成本**定义为：

$$
C_{\text{session}} = \text{dph\_total} \times H_{\text{expected}} + \text{inet\_down\_cost} \times D_{\text{total}}
$$

$$
C_{\text{hourly, eff}} = \frac{C_{\text{session}}}{H_{\text{expected}}} = \text{dph\_total} + \frac{\text{inet\_down\_cost} \times D_{\text{total}}}{H_{\text{expected}}}
$$

> **直觉含义**：短测场景（`quick`，0.35h）下，一次性下载流量费会被放大 $1 / 0.35 \approx 2.86$ 倍摊入等效小时成本；即使某台机器小时标价便宜 `$0.05/h`，只要流量费高，其 $C_{\text{session}}$ 就会立即暴露并被降排。

### 2.3 停机保盘盈亏平衡点（`stopBreakevenHours`）

用于判断「停机保留磁盘」与「销毁后下次重租冷启」哪个更省钱：

$$
C_{\text{stop/h}} = \frac{\text{storage\_cost} \times \text{diskGb}}{730}
$$

$$
C_{\text{rebuild}} = \text{inet\_down\_cost} \times D_{\text{total}} + \frac{T_{\text{cold}}}{3600} \times \text{dph\_total}
$$

$$
H_{\text{breakeven}} = \frac{C_{\text{rebuild}}}{C_{\text{stop/h}}} \quad (\text{小时})
$$

- 当 `storage_cost > $0.35/GB/月`（`storageTrapThresholdPerGbMonth`）时，候选卡片自动打上 `停机盘费偏高` 标签，并在总分中施加 `2–8` 分的风险扣分。
- AIGC Studio 的 Vast 生命周期退出一律 `DELETE` 销毁、不停留 `stop` 留盘；运行期磁盘费已通过 `allocated_storage` 计入 `dph_total`，因此正常盘费不单独占常驻权重。$H_{\text{breakeven}}$ 保留在 `estimate` 中供探针与成本复盘参考。

---

## 3. 硬门禁与三阶放宽策略

### 3.1 不可调坏的系统级硬安全护栏（`VAST_HARD_GATES`）

| 门禁项 | 阈值 / 规则 | 目的 |
| :--- | :--- | :--- |
| `cuda_max_good` | `>= 12.4` | 对齐 Worker 基础镜像 CUDA 运行时 |
| `compute_cap` | 2D/3D：`800–900`；视频（`video-wan22`/`video-ltx25`）：`800–1200` | 过滤 2080Ti/P40 等无原生 `bf16` 老卡；2D/3D 防止 `torch 2.6.0+cu124` 误选 Blackwell（`1200`），视频线随 `Dockerfile.video` (`cu128`) 放开 RTX 5090 / RTX PRO 6000 |
| `disk_bw` | `>= 300 MB/s` | 防止慢盘拖垮模型解包与加载 |
| `inet_down_cost` | `<= $0.01/GB` | 入站流量费熔断上限 |
| `excludeCountries` | 默认排除 `CN` | 避免海外 Hugging Face CDN 直连超时 |
| `reliability` | 默认 `>= 0.97`（可调 `[0.9, 0.999]`） | 过滤高掉线率主机 |
| `duration` | `>= 3600s`（1 小时） | 避免刚拉起模型即到期被回收 |
| 显存 / 内存 / 磁盘 | 按 `workload` 推导（含 `cpuOffload` 内存余量） | 防止加载期 OOM 或磁盘写满 |
| 本地冷却黑名单 | `blockedHostIds` / `blockedMachineIds` | 跳过近期失败或被抢占的机器 |

### 3.1.1 分层卡池与 Blackwell（50 系）升级备忘

试算（`previewVastHosts`）与真机启动（`server/providers/vast.js`）统一共用 `VAST.defaultGpuCandidates`（19 张 `cu124` 兼容卡，天然避开 ARM64 `GB10` 与矿卡 `CMP 170HX`）：

- **16G 轻量档（`$0.11–$0.22/h`）**：`RTX A4000`、`RTX 4060 Ti`、`RTX 4070S Ti`、`RTX 4080S`、`RTX 4080`
- **20–24G 主力档（`$0.21–$0.49/h`）**：`RTX 4000Ada`、`RTX 3090`、`RTX 3090 Ti`、`RTX A5000`、`RTX 4500Ada`、`L4`、`RTX 4090`
- **32–48G 高阶档（`$0.44–$0.84/h`）**：`RTX 5000Ada`、`RTX A6000`、`RTX 5880Ada`、`L40`、`A40`、`L40S`、`RTX 6000Ada`

> **Blackwell（50 系 / `sm_120`）分线解禁进度**：视频线（`video-wan22` / `video-ltx25`）已于 2026-12-08 随 `Dockerfile.video` 升级至 `PyTorch 2.7.1 + CUDA 12.8` 并放宽 `maxComputeCap: 1200`（支持 `RTX 5090 32G`、`RTX PRO 6000 96G` 等 Blackwell 卡）；2D/3D 主镜像仍为 `cu124`（`maxComputeCap: 900`），待主镜像升 `cu128` 后再将 `RTX 5060 Ti` / `5070 Ti` / `5080` / `PRO 4000` / `PRO 5000` 并入默认 2D 候选卡池。

### 3.2 三阶放宽与空池预算反推

在严格守住 `dph_total <= maxHourlyBudget`（默认 `$0.55/h`）与硬门禁的前提下，按以下三阶依次匹配：

- **Tier 0（理想池）**：`budget`（`>= 500 Mbps`, `<= $0.003/GB`）/ `balanced`（`>= 650 Mbps`, `<= $0.003/GB`）/ `fast`（`>= 900 Mbps`, `<= $0.004/GB`）。
- **Tier 1（小幅放宽）**：下载带宽放宽至 $\max(300,\ \text{round}(\text{tier0MinDownMbps} \times 0.65))\text{ Mbps}$，流量费放宽至 `<= $0.005/GB`。
- **Tier 2（兜底池）**：下载带宽 `>= 300 Mbps`，流量费 `<= $0.008/GB`。

若三阶全部为空池：
- 在满足硬门禁与 Tier 2 网络条件的候选里，按 `dph_total` 升序取第 3 台（不足 3 台取最后一台），以 `$0.05/h` 为步长向上取整，反推 `suggestedMaxHourlyBudget` 并提示可命中台数，直接服务设置页实时试算。

---

## 4. 四维综合打分公式（0–100 分）

通过硬门禁与预算筛选的候选池，按 `host_id` 去重输出 Top-K（默认 5）抢单队列。总分计算为：

$$
S = \text{clamp}\left(100 \times \left(w_{\text{cost}} S_{\text{cost}} + w_{\text{cold}} S_{\text{cold}} + w_{\text{compute}} S_{\text{compute}} + w_{\text{rel}} S_{\text{rel}}\right) - P_{\text{storage}},\ 0,\ 100\right)
$$

其中基础权重由 `preference` 决定，`coldStart` 与 `reliability` 再乘以 `sessionMode` 倍率（前后端共享 `VAST.sessionModeMultipliers`）后归一化：

| 偏好档位 | 成本 `cost` | 冷启 `coldStart` | 算力 `compute` | 可靠性 `reliability` |
| :--- | ---: | ---: | ---: | ---: |
| `budget`（省钱优先） | `0.56` | `0.18` | `0.16` | `0.10` |
| `balanced`（均衡，默认） | `0.40` | `0.26` | `0.24` | `0.10` |
| `fast`（速度优先） | `0.18` | `0.34` | `0.38` | `0.10` |

各归一化子分（均在 $[0, 1]$）：

- **成本分 $S_{\text{cost}}$**：基于单次会话有效成本 $C_{\text{session}}$（非裸小时价），结合比值与极差：
  $$S_{\text{cost}} = 0.65 \cdot \frac{C_{\min}}{C_{\text{session}}} + 0.35 \cdot \left(1 - \frac{C_{\text{session}} - C_{\min}}{C_{\max} - C_{\min}}\right)$$
- **冷启分 $S_{\text{cold}}$**：60 秒以内满分，之后线性衰减至 900 秒（15 分钟）归零：
  $$S_{\text{cold}} = \text{clamp}\left(1 - \frac{\max(0,\ T_{\text{cold}} - 60)}{840},\ 0,\ 1\right)$$
- **算力分 $S_{\text{compute}}$**：按池内最高 `dlperf` 归一化；当模型需要 `cpuOffload` 且该卡显存 `>= 40 GB`（如 48G 卡可关闭 Offload）时额外 `+0.25`。
- **可靠性分 $S_{\text{rel}}$**：`reliability` 在 `[0.95, 1.00]` 线性映射到 `[0, 0.85]`，若存在直连端口（`direct_port_count >= 1`）加 `0.12`，命中偏好国家加 `0.10`。
- **异常高盘费惩罚 $P_{\text{storage}}$**：`storage_cost <= $0.35/GB/月` 时为 `0`；超过 `$0.35/GB/月` 时施加 $\text{clamp}((\text{storage\_cost} - 0.35) \times 15,\ 2,\ 8)$ 分惩罚并标注 `停机盘费偏高`。

---

## 5. 当前状态与后续接入清单

- [x] **选机内核与纯函数测试**：`server/providers/vast-host-selector.js`、`test/vast-host-selector.mjs`（8 项离线回归通过）
- [x] **只读预览接口与实时探针**：`POST /api/vast/preview`（`server/routes/vast.js`）、`tools/probes/vast_selector_probe.mjs`
- [x] **正式 Provider 接入**：`PROVIDERS.vast`（worker / owned / pendingCleanup）+ `server/providers/index.js` 注册；`server/providers/vast.js` 实现 Top-K 抢单回退、`PUT /asks/{id}/` 创建、`GET /instances/{id}/` 轮询、本机临时 Ed25519 密钥 + `ssh -L` 隧道会合、`DELETE /instances/{id}/` 销毁、运行时黑名单冷却与待清理补销毁（`test/vast-provider.mjs` 8 项离线回归）
- [x] **设置页与顶栏弹层 UI 集成**：`web/studio/settings/SettingsVastSection.jsx` 接入 `POST /api/vast/preview`，展示 `preference` / `sessionMode` 实时联动生效的四维权重条与预算滑块；`web/studio/ComputePopover.jsx` 提供启动前「本次预计时长」快捷切换
- [ ] **完整版 vs 量化版冷启/成本反向建议**：当模型同时提供完整版与 FP8/Q4 量化变体，且处于短测（`quick`）或估算冷启 > 3 分钟时，在 `POST /api/vast/preview` 附带一条量化变体对比建议（预计节省的冷启时长、单次总账及可下探的 16G 低价卡档位），支持一键切变体
- [x] **视频线 Blackwell（`sm_120`）解禁**：`Dockerfile.video` 已升至 `PyTorch 2.7.1 + CUDA 12.8`，`vast-host-selector.js` 已对 `video-wan22` / `video-ltx25` 放开 `maxComputeCap: 1200`（`test/vast-host-selector.mjs` 9/9 通过）；2D/3D 线待主镜像升 `cu128` 后再统一并入 50 系默认卡池

### 5.1 待补跑：真机（付费）验收

> **状态：离线内核 / Provider / 界面均已通过，真机链路未跑（2026-12-06，用户决定有需求时再顺手跑）。**
> 只读实时盘面已用 `.env` 里的 `VAST_API_KEY` 验证（见 `bench-results/vast-selector/preflight-20261206.json`，gitignored）；
> 但「抢单创建实例 → SSH 隧道 → Worker 握手 → 出图 → 销毁」这条**计费链路**尚未在真实账户跑过。

补齐方法（一条命令，自动销毁并二次核对，不打印任何密钥）：

```bash
# 最小成本：只验证到 Worker ready，不出图（2d-light）
node --env-file=.env test/vast-live.mjs

# 完整验收：出一张冷图 + 一张热图（复用同一实例），最后强制销毁
node --env-file=.env test/vast-live.mjs --preset sdxl-lightning --budget 0.55 --generate --warm
```

脚本在成功 / 失败 / 超时 / Ctrl-C 后都会 `teardown`（`DELETE /instances/{id}/`），最后再 `getInstance` 复查实例已不存在；
若清理未完成会以非零退出码提示你去 Vast 控制台确认，并保留工作区里的待清理记录供下次启动补销毁。
跑完后把 `[live] summary` 与 `own instance still present=false` 那两行贴回本节即可勾掉此待办。

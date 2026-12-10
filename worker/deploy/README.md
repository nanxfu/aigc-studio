# 私有 GPU Worker 部署

**云端 3D（2026-12-03，预编译 PBR 镜像与混合切换已验收）**：`tool=mesh3d` 支持固定 revision/SHA 的 Hunyuan3D-2mini 白模和 Hunyuan3D-2.1 完整 PBR。2mini 已通过 RTX 3090 与 Kaggle T4 三次几何验收（T4 缓存 76.1–76.3s、峰值 4,242 MiB），无需 CUDA 扩展 / libGL / PyMeshLab。PBR 使用独立 `ghcr.io/nanxfu/aigc-worker-3d:sha-5772b40` 镜像（预编译 `custom_rasterizer` + `mesh_inpaint_processor`），RTX 4090 24GB 实机通过（333.1s、峰值 13,696 MiB、结束 8 MiB），不需要 `bpy` / `pymeshlab` / `pytorch_lightning`。Host 依据 `/health.capabilities.mesh3d` 检查模型与 PBR 能力；普通 runtime 节点不会虚标 PBR。RTX 3090 同节点 2D→PBR→2D 切换也已通过（PBR 结束分配/保留 8/20 MiB，恢复 2D 8.56s，容器清理确认不存在）。正式 `worker-3d-v*` Tag 尚未发布，基础 2D 镜像独立维护；详见 [`专项规划 §6`](../../docs/M4_4_CLOUD_3D_PLAN.md#6-真实-gpu-验收与兼容修复2026-11-28)。

长驻 Worker 是「固定地址 + Bearer Token」的 HTTP 服务，不依赖 ntfy / cloudflared。
本文覆盖 Docker、systemd、SSH 隧道与反代四种形态，以及排障命令。

> 协议：Host↔Worker `2.0.0`。客户端连接后先读 `GET /health.protocol_version`，
> 主版本不一致会拒绝发送任务（`protocol_mismatch`）。

**风格 LoRA 镜像（2026-11-28）**：Salad 默认与私有 Worker 可使用 `ghcr.io/nanxfu/aigc-worker@sha256:679870fa8e5c922f20f6661af9fae97029a0cde21deefa0dc2806dcd1be29f5a`（`manual-f310715`）。新能力位 `style_lora=true` 支持 SDXL-Lightning 加速/风格双适配器及 Z-Image 风格 LoRA；旧镜像需更新。受限 HF 仓库通过已有 `HF_TOKEN` 环境变量访问，Host 创建 Salad 时读取现有 Token 配置注入，新容器生效。桌面导入的本地文件本轮只支持 `local-gpu`，不会上传到私有 Worker/Salad。

[CI 46033794905](https://github.com/nanxfu/aigc-studio/actions/runs/46033794905) 已完成镜像构建、体积检查、真实 Diffusers/PEFT 的 CPU 微型 Z-Image 普通/GGUF LoRA 前向与重绘继承、无卡 HTTP 冒烟；这不是完整模型的 GPU 画质/性能验收。

## 1. 生成 Token

```bash
python3 -c "import secrets; print(secrets.token_hex(32))" > worker-token.txt
chmod 600 worker-token.txt
```

Token 只通过 `Authorization: Bearer <token>` 传输；不要写进 URL、不要提交到仓库。
共享 Worker **不要**打开 `--allow-shutdown`：Host 的「断开」默认只释放连接。

## 2. Docker（推荐）

```bash
# 仓库根目录
docker compose -f worker/deploy/docker-compose.yml up -d --build
docker compose -f worker/deploy/docker-compose.yml logs -f worker
```

- 基础镜像 `pytorch/pytorch:2.6.0-cuda12.4-cudnn9-runtime`（Python 3.11 + torch 2.6.0 + CUDA 12.4，
  驱动要求 **≥550**），依赖版本在 `worker/requirements-gpu.txt` 精确锁定，构建期断言版本；
- **容器以 root 运行**：RunPod Network Volume 挂到 `/workspace` 后属主是 `root:root`，
  非 root 用户写不进去会静默回退 `/tmp/hf`（不持久 + 写爆容器盘）；
- 端口默认绑定 `127.0.0.1:8765`（只给本机/SSH 隧道用）；
- 模型缓存在命名卷 `hf-cache`（`/models/hf`），容器重建不重下权重；
- 依赖在镜像构建期安装，启动带 `--no-install`；
- 工坊依赖（`omegaconf` / `opencv-python-headless` / `scipy` / `imageio` / `addict` / `vtracer`）已烘进
  `worker/requirements-gpu-workshop.txt`，首次 remove-bg / pbr / depth 任务不会联网 pip；固定镜像可设
  `AIGC_WORKSHOP_AUTO_INSTALL=off`，缺包时直接报错；
- 健康检查走免鉴权的 `/healthz`；
- 受限模型需要 HuggingFace Token：在 compose 的 `environment` 里加 `HF_TOKEN`，
  或启动参数加 `--hf-token`（两者都只注入进程环境，不落日志）。

裸机 / 租用容器用 `--work-dir /root/autodl-tmp` 时，Worker 会自动把 `HF_HOME`
与 `AIGC_WORKER_ARTIFACT_DIR` 指到该盘（已显式设置的环境变量优先），避免写爆系统盘。

同一数据盘还承载 `compile-cache/<image-fingerprint>/{triton,inductor,cuda}`：Triton / TorchInductor /
CUDA driver 在 import 时决定缓存目录，所以必须在 `import torch` 之前写入。指纹包含 Python、torch/torchvision/triton
版本与 torch 模块身份，镜像升级后不会误用旧 ABI 的 `.cubin`。`AIGC_COMPILE_CACHE=off` 可关闭；显式设置的
`TRITON_CACHE_DIR` 等变量永远优先。容器入口只在真正持久化的卷上启用（overlay / tmpfs 会被排除）。

公网访问：让 Caddy/Nginx 终止 TLS 后反代到 `127.0.0.1:8765`，或直接用 SSH 隧道。
**不要**把 8765 明文暴露到公网。

### 2.1 镜像从哪来（GHCR / 本地构建）

CI 在改动 `worker/**` 或打 `worker-v*` Tag 时构建并推送镜像
（[`.github/workflows/worker-image.yml`](../../.github/workflows/worker-image.yml)）：

| Tag | 用途 |
| :--- | :--- |
| `ghcr.io/<owner>/aigc-worker:edge` | 默认分支（master / main）最新，用于试跑 |
| `ghcr.io/<owner>/aigc-worker:sha-<7位>` | 可复现的提交级镜像 |
| `ghcr.io/<owner>/aigc-worker:<版本>` / `:latest` | `worker-v<版本>` Tag 构建（镜像版本与客户端版本解耦） |

平台侧直接填镜像地址即可，不需要在实例里装环境。本地构建：

```bash
docker build -f worker/deploy/Dockerfile -t ghcr.io/<owner>/aigc-worker:dev .
# 固定基础镜像 digest（推荐用于可复现构建）
docker build --build-arg BASE_IMAGE=pytorch/pytorch@sha256:<digest> \
  -f worker/deploy/Dockerfile -t ghcr.io/<owner>/aigc-worker:dev .
```

构建前可先跑离线一致性校验（基础镜像形态、root 运行、版本锁定与断言是否自洽）：

```bash
npm run worker:check        # 等价于 python tools/check-worker-image.py
```

镜像体积闸门（CI 强制）：压缩 ≤ 8GB、未压缩 ≤ 10GB。超限先查
`worker/requirements-gpu.txt` 是否被解除锁定、或是否有大体积包被意外装进镜像。
2026-11-22 实测：**压缩 3.16GB（15 层）/ 未压缩 6.07GB**；现成公开镜像
`ghcr.io/nanxfu/aigc-worker:edge`（`worker-v*` Tag 构建后为版本号与 `latest`），可匿名拉取。

### 2.1a 完整 3D PBR 镜像

Hunyuan3D-2.1 使用独立预编译镜像；建议 24GB+ NVIDIA GPU、20GB+ 主机内存与 50GB+ 可写磁盘。权重在首次任务下载并逐文件校验，镜像内不包含权重。已验收的提交级镜像为 `ghcr.io/nanxfu/aigc-worker-3d:sha-5772b40`；正式 `worker-3d-v*` Tag 发布后才产生对应版本号与 `:devel` 别名。

```bash
export AIGC_WORKER_TOKEN="$(cat worker-token.txt)"
docker run -d --name aigc-worker-3d --gpus all \
  -p 127.0.0.1:8765:8765 \
  -e AIGC_WORKER_TOKEN -e AIGC_WORKER_PROFILE=3d-devel \
  -v hf-cache:/models/hf \
  ghcr.io/nanxfu/aigc-worker-3d:sha-5772b40
```

连接后检查 `/health.worker_profile` 为 `3d-devel`、`capabilities.mesh3d.geometry` 和 `pbr` 均为 `true`，且 `models` 包含 `hunyuan3d-2.1`。`BUILD_3D_OPS=0` 的本机构建只具备白模能力；需要完整 PBR 时使用已发布镜像，或按 `worker-3d-image` CI 固定源码/哈希并预编译双扩展。

可在仓库根目录执行混合切换验收（使用 `.env` 中的 Salad 凭据，消耗按秒算力）：

```bash
node --env-file=.env test/mesh3d-pbr-salad-live.mjs \
  --image ghcr.io/nanxfu/aigc-worker-3d:sha-5772b40 \
  --multi-gpu --max-price 0.25
```

脚本依次执行 SDXL-Lightning → Hunyuan3D-2.1 PBR → SDXL-Lightning，记录二进制产物、哈希、像素尺寸与显存；要求 PBR 结束后分配/保留显存均 ≤128 MiB，并在结束后删除本次容器组、通过明确的 404 复查清理。报告写入本机 `bench-results/mesh3d-pbr-salad/`；网络查询失败不能视为清理成功。多卡池成本按池内最高挂牌价估算，非实付账单。

**TRELLIS.2 原实验镜像** `ghcr.io/nanxfu/aigc-worker-3d:trellis2-sha-19df525` 已通过独立构建/发布、原生 ABI、RTX 3090 五次 512/2K PBR 与同节点显存切换验收（digest 见 [`原实机验收`](../../docs/TRELLIS2_GPU_VALIDATION_20261203.md)）。原缓存请求约 141–146s，PBR 结束分配/保留 8/24 MiB，恢复 2D 10.01s，现保留作为回退基线。UV 接缝和非水密拓扑需后处理；普通 Hunyuan PBR 标签不提供该模型。

**TRELLIS.2 瘦身版本已验收**：`ghcr.io/nanxfu/aigc-worker-3d:trellis2-slim-sha-0d830ac`，固定为 `ghcr.io/nanxfu/aigc-worker-3d@sha256:2815203a4590a9479f748c9d8b034e4cf5d1c8cf296599bff8cef05d45207d46`。压缩 **3.787 GB（减少 52.25%）**、未压缩 rootfs 导出 **7.553 GB**；同配置五次 PBR、首次 Triton JIT/热 kernel、2D→PBR→2D、五份 GLB 预览与清理通过。缓存请求 135.12–144.88s、返回 2D 10.41s，原 `trellis2-sha-19df525` digest 保留回退。模型权重仍另行下载，见 [`瘦身验收`](../../docs/WORKER_IMAGE_SLIMMING_VALIDATION_20261203.md)。

各镜像均为提交级验收版本，TRELLIS.2 实现已在本地默认分支 `7b98710` 整合，默认分支推送与正式 Release Tag 尚待完成。连接时以 `capabilities.mesh3d.models` 确认模型；同属 `3d-devel` profile 不代表两种 PBR 运行时可互换。Hunyuan 瘦身迁移与重复装配提速的顺序见 [`接入记录 §5`](../../docs/TRELLIS2_INTEGRATION.md#5-下一步优先级trellis2-瘦身已验收)。

### 2.2 显存策略开关（`cpuOffload` 压测）

模型资产把 `pipeline.cpuOffload` 写死（`flux2-klein-9b` / `qwen-image-2.1` / `z-image-turbo`
都是 `true`）。要在 24GB（开 offload）与 32GB/48GB（关 offload）之间做 A/B，用运行时开关，
不改模型 JSON、不改 Host 协议：

```bash
# 环境变量（容器平台最方便）
docker run -e AIGC_WORKER_CPU_OFFLOAD=off ...
# 或启动参数（优先级高于环境变量）
python worker/worker_server.py --cpu-offload off
```

| 取值 | 行为 |
| :--- | :--- |
| `auto`（默认） | 跟随模型资产，行为与改造前逐字一致 |
| `on` | 强制 `cpuOffload: true`（小模型也能统一压测口径） |
| `off` | 强制 `cpuOffload: false`，`deviceMap` / `.to("cuda")` 重新生效；显存不足会 OOM（预期） |

开关会参与管线缓存键：切模式会重新加载模型，不会命中旧管线。`/health.cpu_offload`
回报 `{mode, source, effective}`，压测账本按它区分本次跑的是开还是关。

### 2.3 零落盘（`zero_disk`）

远端算力的系统临时目录是持久卷或容器可写层，用户 prompt 的产物写进去就留下了痕迹。
默认 `AIGC_WORKER_ZERO_DISK=1`：

- 产物（PNG / GLB / MP4）留在进程内存，Host 校验 sha256 后调 `DELETE /artifact` 释放；
  `AIGC_WORKER_ARTIFACT_MAX_MB`（默认 1024）是硬上限，超限整单失败 `artifact_memory_exhausted`。
- 3D / 音视频的中间文件走 `memfd` 或 `/dev/shm` 里的符号链接，退出即销毁；`+faststart`
  的 MP4 形态不变。
- 归因潜变量快照进进程内 LRU（8 份 / 256MB），**不支持隔天重跑归因**——这是行为变更。
- 不在范围内：HF 权重与 JIT 缓存（公开资产）、用户上传的 LoRA / 自定义 checkpoint
  （`HF_HOME` 下的功能输入）、以及 Host 本机的 `worker/mesh_postprocess.py`。
- `/health.capabilities` 回报 `zero_disk` / `artifact_delete` / `artifact_max_mb`；
  `docker-compose.yml` 给私有部署压到 256MB，避免和常驻管线抢内存。

排障时可显式关掉：`AIGC_WORKER_ZERO_DISK=0` 或 `--no-zero-disk`（CLI 优先）。容器需要
更大的 `/dev/shm` 时用 `--shm-size=1g`；本仓库的启动路径不传这个 flag，库里也没有
`shm_size`。

### 2.4 应用层端到端加密（`AIGC_WORKER_E2EE`）

零落盘解决「数据留在远端盘上」，E2EE 解决「数据在中转网关里是明文」。两者独立的层：
即使远端一切正常，Colab Proxy / Salad Gateway / Cloudflare Tunnel / 自建反代也都能
看到请求体。

- `auto`（默认）：解释器有 `cryptography` 就启用并在 `/health.e2ee` 公布公钥，缺库时
  WARN 一行并保持明文——冷启动不能因为一个可选依赖失败。
- `require`：缺库或缺 `auth_token` 直接拒绝启动；明文请求打 `426 e2ee_required`。
  对外暴露的 Worker 用这个。
- `off`：关闭，Host 自动走明文协议。

线缆协议：X25519 临时密钥对 + HKDF-SHA256 派生上下行两把 AES-256-GCM 密钥，
`auth_token` 只用于给公钥做 HMAC 签名（防中间人替换），不参与密钥派生——所以
token 泄露也解不开历史会话。

| 路由 | 状态 |
| --- | --- |
| `POST /generate`、`POST /attribution_delta`、`GET /job` | 请求/响应体为 `{e2ee,kid,iv,tag,ct}` 信封 |
| `GET /events` | `data:` 行为信封，`id:` / `event:` 保持明文 |
| `GET /artifact` | 1 MiB 分块密文；`Range` 按密文偏移，Worker 会向下对齐到块首 |
| `/healthz`、`/health`、`/e2ee/handshake`、`/logs`、`/shutdown`、`DELETE /artifact` | 明文 |

Host 侧兼容：只认 `/health.e2ee.version === "v1"` 才握手；老 Worker 缺字段就保持
原有明文协议。Worker 的会话表是有界 LRU（8 个），Host 遇到 `409 e2ee_rehandshake`
会自动重握手并重试一次。

**防不住什么**：推理期间拥有宿主机 root 的人可以直接 dump 进程内存。消费级 GPU
没有 TEE，这一层只覆盖「传输链路与磁盘」，不覆盖「物理机主」。

## 3. 裸机 systemd

```bash
sudo useradd --system --create-home aigc
sudo mkdir -p /opt/aigc-studio /etc/aigc /var/lib/aigc/{hf,artifacts}
sudo chown -R aigc:aigc /opt/aigc-studio /var/lib/aigc
sudo -u aigc python3 -m venv /opt/aigc-studio/.venv
sudo -u aigc /opt/aigc-studio/.venv/bin/pip install -r /opt/aigc-studio/worker/requirements-gpu.txt

sudo install -m 600 -o root -g root worker-token.txt /etc/aigc/worker-token
sudo cp worker/deploy/aigc-worker.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now aigc-worker
sudo journalctl -u aigc-worker -f
```

`/etc/aigc/worker-token` 由 root 持有即可：服务以 `aigc` 用户运行，读取 0600 文件需要
把属主改成 `aigc`（`chown aigc:aigc`），或改用 `AIGC_WORKER_TOKEN` 环境变量（systemd
`EnvironmentFile`，同样 0600）。

## 3.5 租用容器（AutoDL / 恒源云 / RunPod）

这类环境本身就是一个运行中的容器：不能 Docker-in-Docker，也没有 systemd；系统盘通常只有
30GB，数据盘在 `/root/autodl-tmp`。用通用脚本启动：

```bash
# 仓库放到实例上（git clone 或 scp 整个仓库）
cd /root/aigc-studio

# 有卡启动（默认 127.0.0.1:8765，自动选数据盘、生成 Token、增量装依赖）
bash worker/deploy/start-container.sh

# AutoDL 自定义服务（控制台 6006 端口 → HTTPS 域名）
bash worker/deploy/start-container.sh --port 6006

# 无卡模式准备：只装依赖 + 预拉权重，不启动 HTTP、不要求 CUDA
#   pipeline.json 与 /generate 的 pipeline 同形（可从 models/*.json 的 pipeline 字段复制）
bash worker/deploy/start-container.sh --prepare-only --preload-json @/root/autodl-tmp/pipeline.json
```

脚本行为：

- 数据盘按 `/root/autodl-tmp` → `/workspace` → `$HOME/aigc-worker` → `$PWD/aigc-worker` 选择，
  `HF_HOME` / `HF_HUB_CACHE` / `AIGC_WORKER_ARTIFACT_DIR` 全部指到该盘；
- 预装 `torch` 时只增量安装 `diffusers / transformers / accelerate / peft / sentencepiece` 等，
  不重下 3GB torch；没有 torch 时按 `requirements-gpu.txt` 安装 cu124；
- Token 生成到 `<data>/worker-token`（0600），启动完成后打印一次，粘贴到客户端设置页；
- 后台启动并等待 `/healthz` 就绪，日志写 `<data>/worker.log`；
- `HF_ENDPOINT` 默认不设置（直连 HuggingFace 官方 CDN）；国内机器可显式设
  `HF_ENDPOINT=https://hf-mirror.com` 加速，海外节点**不要**设。

> **停止进程 ≠ 停止计费**：AutoDL 等按小时计费平台只有实例关机才停 GPU 费用。
> 断开客户端连接、`kill` Worker 进程都不会停止计费；结束实验务必在控制台或 API 关机。

## 3.6 RunPod / Vast.ai（容器原生平台）

这两个平台支持直接跑我们的镜像，不需要在实例里装环境。镜像由 CI 构建推送到 GHCR
（见 §2.1），也可以本地构建：

```bash
# 本地构建（仓库根目录）
docker build -f worker/deploy/Dockerfile -t ghcr.io/<owner>/aigc-worker:dev .
docker push ghcr.io/<owner>/aigc-worker:dev
```

平台侧只需要：

- Image：`ghcr.io/nanxfu/aigc-worker:edge`（当前仓库的公开镜像；也可用 `sha-<7位>` 固定到某次提交，
  或 `worker-v*` Tag 构建出的版本号）；
- Port：`8765`（RunPod 加到 Expose HTTP Ports；Vast 用 `-p 8765:8765`）；
- Env：`AIGC_WORKER_TOKEN=<32 字节随机 hex>`、`HF_HOME=/workspace/hf`；
  **不要**设 `HF_ENDPOINT=hf-mirror.com`（海外机房跨太平洋回源会被限速/限流）；
  需要压测 A/B 时加 `AIGC_WORKER_CPU_OFFLOAD=on|off`（见 §2.2）；
- 存储：RunPod 挂 Network Volume 到 `/workspace`；Vast 选 50GB+ 本地盘；
- 驱动：Vast 选 host 时筛选驱动 **≥550**（镜像基于 CUDA 12.4）；
- Vast 会替换镜像入口点（SSH 模式），需在 `onstart` 里执行
  `python3 /app/worker/worker_server.py --host 0.0.0.0 --port 8765 --no-install`。

入口脚本 `docker-entrypoint.sh` 会把 `AIGC_WORKER_TOKEN` 写成容器内 0600 临时文件；
镜像以 root 运行，`/workspace` 挂载卷可直接写，不再回退 `/tmp/hf`。RunPod 的 HTTPS 代理
地址形如 `https://<pod-id>-8765.proxy.runpod.net`；Vast 用 SSH 隧道后填
`http://127.0.0.1:8765`。RunPod 代理有 100 秒单连接超时，SSE 会被切断，但 Host 已支持从
`/job` 轮询驱动步数，不影响任务与进度。完整对比见
[`docs/GPU_PROVIDER_COMPARISON.md`](../../docs/GPU_PROVIDER_COMPARISON.md)。

## 4. SSH 隧道（内网机器，不开公网端口）

```bash
ssh -N -L 8765:127.0.0.1:8765 user@gpu-box
```

Host 端地址填 `http://127.0.0.1:8765`。回环地址允许明文 HTTP；这是唯一允许 `http://` 的场景。

## 5. 反代 + TLS

Caddy 示例（Worker 只监听回环，公网只开 443）：

```caddyfile
gpu.example.com {
    reverse_proxy 127.0.0.1:8765
}
```

SSE（`/events`）需要关闭缓冲：Caddy 默认不缓冲；Nginx 要加 `proxy_buffering off;`
与 `proxy_read_timeout 3600s;`，否则进度事件会被攒着不发。

## 6. 接口速查

| 端点 | 鉴权 | 说明 |
| :--- | :--- | :--- |
| `GET /healthz` | 否 | 存活探针，只回 `{"ok":true}` |
| `GET /health` | 是 | `phase / protocol_version / capabilities / hardware / queue_depth / cpu_offload / versions` |
| `POST /generate` | 是 | 入队；`result_mode: inline \| binary` |
| `GET /job?id=` | 是 | 任务状态；binary 模式的 results 只带元数据 |
| `GET /artifact?id=&index=` | 是 | 二进制产物；单段 Range + ETag |
| `GET /events` | 是 | SSE：`job` / `state`，15 秒心跳，`Last-Event-ID` 重放 |
| `GET /logs?since=` | 是 | 日志环尾部 |
| `POST /shutdown` | 是 | 默认 403；仅 `--allow-shutdown` 时生效 |

## 7. 排障

```bash
# 存活
curl -s http://127.0.0.1:8765/healthz

# 详细健康（含能力与 GPU）
TOKEN=$(cat worker-token.txt)
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8765/health | python3 -m json.tool

# 事件流（Ctrl-C 退出）
curl -N -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8765/events
```

常见错误码：

| 错误 | 含义 | 处理 |
| :--- | :--- | :--- |
| `load_failed: 无法确认 GPU 可用性` | 容器没拿到 GPU / torch 装错 | 检查 `docker run --gpus all`、驱动与 CUDA 版本 |
| `gpu_unavailable` | `torch.cuda.is_available()` 为 False | 同上；确认 `nvidia-smi` 在容器内可见 |
| `worker_unreachable`（Host） | 地址不通 | 检查端口、防火墙、SSH 隧道 |
| `worker_unauthorized`（Host） | Token 不匹配 | 重新填写 Token |
| `protocol_mismatch`（Host） | 协议主版本不一致 | 升级 Worker 或客户端 |
| `shutdown_disabled` | 共享 Worker 未开远程关机 | 这是预期行为；本机托管再加 `--allow-shutdown` |

## 8. 从 AIGC Studio 连接

本机 Docker / SSH 隧道就绪后，在客户端「运行设置 → 云端算力」选择「私有 Worker」：

1. **Worker 地址**：本机 Docker 或 SSH 隧道填 `http://127.0.0.1:8765`；
   远程反代填 `https://gpu.example.com`（非回环地址必须 HTTPS）。
2. **访问令牌**：粘贴第 1 节生成的 Token；Token 只保存在应用数据目录的
   `credentials/workers.json`（AES-256-GCM），不会写进设置文件或日志。
3. **测试连接**：显示协议版本、GPU 型号与显存；协议主版本不一致会直接提示升级。
4. 保存后点顶栏「连接」；断开只释放本地连接，**不会**停止共享 Worker 进程。
   空闲退出由 Worker 启动参数 `--idle-timeout` 决定（默认 0 = 常驻）。

> 反向代理挂在子路径（如 `https://example.com/worker`）时，Health / Artifact / Events
> 会沿该子路径拼接；代理需要同时转发 `/worker/health`、`/worker/artifact`、`/worker/events`。

## 9. 安全基线

- 默认只监听 `127.0.0.1`；容器内 `0.0.0.0` 仅用于端口映射，宿主机侧绑回环；
- 非回环地址必须 `https://`（Host 侧强制），公网明文 HTTP 会被拒绝；
- Token 32 字节随机 hex，文件 0600，不进日志、不进 `/health`；
- `/healthz` 不泄露 phase / 设备 / 版本；
- 不接受任意 shell：Worker 只执行协议内的 `pipeline/tasks`；
- 产物目录 0700 / 文件 0600，任务淘汰与进程退出时清理。

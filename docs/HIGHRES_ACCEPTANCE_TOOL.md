# 高分辨率真机验收工具

`tools/colab/highres-acceptance.mjs` 在单个 Colab Session 内串行执行高分矩阵。模型切换只切换 pipeline，不重启实例；`finally` 始终调用 `stop()`，并核对 Colab assignments、本会话 endpoint 与 CCU `assignmentsCount` 是否归零。

## 先做无费用检查

```powershell
node tools/colab/highres-acceptance.mjs --check --gpu L4
node tools/colab/highres-acceptance.mjs --dry-run --gpu L4
node tools/colab/highres-acceptance.mjs --dry-run --gpu L4
```

这两个模式不联网、不创建 `SessionManager`、不启动 GPU。`--dry-run` 会写出结构化计划，但不会创建 PNG 目录。

启动真实任务前会读取当前 Node 进程所在主机的物理内存。默认最低 `32 GiB`，低于阈值时所有 case 都是 `host_ram_insufficient`，工具会在读取 Colab 凭据和创建 `SessionManager` 之前退出；可用 `--min-ram-gb <number>` 提高或降低阈值，`0` 表示关闭该闸门。若客户端和远端 Worker 不在同一台机器，主机预检不能证明 Worker 的 RAM，执行前仍需确认 Worker 资源规格。

Worker 侧的同一容量检查只写 `WARN`，不会硬拦加载：容器 `/proc/meminfo` 与 cgroup 口径可能不同，`downloadGb` 也可能高估量化或纯 GPU 常驻模型的真实占用。32 GiB 宿主已经实测在加载 FLUX 时被内核终止，因此它不是 FLUX/Qwen/Krea/MOSS 全量验收的成功环境；正式全量矩阵建议显式传 `--min-ram-gb 64`，32 GiB 仅用于已证明可完成的单模型实验。

## 真机运行

```powershell
$env:HF_TOKEN = '<Krea gated repo token>'
node tools/colab/highres-acceptance.mjs --gpu L4
```

默认 L4 矩阵为 `sdxl,flux2,qwen,krea`；默认 T4 矩阵为 `sdxl,flux2`。MOSS 必须显式选择：

```powershell
node tools/colab/highres-acceptance.mjs --gpu L4 --models sdxl,flux2,qwen --report .tmp/colab/highres.json --out .tmp/colab/highres
node tools/colab/highres-acceptance.mjs --gpu L4 --models moss --cases moss:1536x1536
```

Session 始终以 `sdxl-lightning` 预热，再在同一 endpoint 上串行切换其它模型；不会用 MOSS 作为 boot preload。矩阵包含可运行 MOSS case 时，工具会同时下发 `transformers==5.23.0` 与 `accelerate==1.15.0`，报告只记录 `session.pipConstraintsApplied` 布尔值。

## 断连与 OOM killer

`/health` 在 case 开始前失败、生成轮询收到连接重置/拒绝，或 case 后 `/health` 复核失联时，当前 case 会写成：

```json
{
  "status": "infrastructure",
  "error": {
    "code": "worker_lost",
    "category": "infrastructure"
  }
}
```

对应 `runCase` 使用零秒连接失败宽限和零次幂等重投，首个 `ECONNRESET` / `ECONNREFUSED` 会把控制权立即交回矩阵循环。循环随即 `break`，剩余可运行 case 写为 `skipped` + `not_run`，不会再发送 case、`/health` 或 `/logs` 请求。`finally` 仍会执行 Session teardown，以免异常路径遗留计费实例。

固定 case id 为：

| case | 默认模型 | 输出 |
| --- | --- | --- |
| `sdxl-1k` | SDXL Lightning | `1024x1024` |
| `sdxl-hires-2k` | SDXL Lightning | `2048x2048`，2x Hires Fix，strength 0.35，tiled on |
| `flux2-1.5k` | FLUX.2 Klein 4B | `1408x1408` |
| `flux2-2k` | FLUX.2 Klein 4B | `2048x2048` |
| `qwen-1.5k` | Qwen Image 2.1 | `1408x1408` |
| `qwen-2k` | Qwen Image 2.1 | `2048x2048` |
| `krea-2k` | Krea 2 | `2048x2048` |
| `moss-2k` | MOSS Image | `2048x2048`，仅显式选择 |

也可以使用 `sdxl:2048x2048:hires` 一类自定义 case。当前 runtime plan 尚未支持的目标会标为 `blocked` 并从该批次跳过；其余可运行 case 仍会复用同一 Session 串行执行，避免白启一张卡。整批无 runnable case 时不会启动 GPU。

## 产物与机读字段

默认 JSON 报告：`.tmp/colab/highres-acceptance.json`。默认 PNG 目录：`.tmp/colab/highres-acceptance/`。

每个 case 记录请求/实际尺寸、wall/load/image 秒数、`/health.gpu_memory` 前后快照、`executionReport`、Hires Fix tile/base/final 信息、PNG 路径/字节数/SHA-256，以及安全裁剪后的错误和日志。错误对象和报告顶层都带 `evidencePath`，本轮见过的安全 Worker 日志保存在 `evidence.workerLogLines`，当前 case 还会保留 `error.logLines` 尾部。报告只记录 HF Token 是否存在及其来源 `env | settings`，不记录 Token、Bearer、Colab token 或完整临时 endpoint；endpoint 仅保留 SHA-256 前缀用作稳定性核对。

`summary` 会分别统计 `completed`、`failed`、`infrastructure`、`skipped` 和 `blocked`。`worker_lost` 或 `not_run` 都不会被误报成模型业务失败。

需要的环境变量名称：

- `AIGC_STUDIO_COLAB_CREDENTIALS`：可选，指向现有 Colab 凭据；未设置时工具镜像到 `.tmp/colab/colab-credentials.json`。
- `HF_TOKEN` 或 `HUGGING_FACE_HUB_TOKEN`：Krea gated 仓库所需；工具只从环境变量读取。
- `AIGC_STUDIO_DATA_DIR`：可选，覆盖应用数据目录。

# 真实 GPU / 设备验收清单（Phase 2 收尾）

> 目的：补齐离线测试无法覆盖的四类实机验收——本机显存预算与 OOM 降档、Worker LoRA
> 切换、工坊 WebGPU/WebGL 反复进出、Salad/Private Worker 镜像升级。
>
> 当前开发机为 AMD Radeon 880M 核显，只能跑公式/回退路径；以下步骤需在对应目标机执行。
> 每项验收把命令、日志、JSON 与截图统一存入 `D:\aigc-accept\<日期-机器>`，不要提交
> Token、API Key 或包含个人目录的完整日志。

## 0. 证据目录

```powershell
$env:EVIDENCE = "D:\aigc-accept\$(Get-Date -Format yyyyMMdd)-$env:COMPUTERNAME"
New-Item -ItemType Directory -Force -Path $env:EVIDENCE | Out-Null
```

每项结束把 `*.log` / `*.json` / `*.png` 放进子目录，并在
[`docs/CODE_AUDIT_AND_REFACTOR_PLAN.md`](archive/completed-plans/CODE_AUDIT_AND_REFACTOR_PLAN.md) 的验收结论里
追加一行「机器 / 结论 / 证据文件」。

## 1. 本机 GPU：8 GB / 16 GB 显存预算与 OOM 降档

前提：

- 已安装 `sd-server`（`sd.cpp`）与至少一套 SDXL GGUF + VAE；
- 目标机为 NVIDIA 独显（8 GB 与 16 GB 各跑一轮），驱动与 CUDA 正常；
- `<AIGC_STUDIO_DATA_DIR>/local-gpu.json` 已指向正确的 server / model / vae。

### 1.1 预算与正常出图

```powershell
$env:AIGC_STUDIO_DATA_DIR = "C:\path\to\aigc-studio-data"
$env:AIGC_LOCAL_GPU_SERVER = "C:\path\to\sd-server.exe"
$env:AIGC_LOCAL_GPU_MODEL  = "C:\models\sdxl-lightning-q8.gguf"
$env:AIGC_LOCAL_GPU_VAE    = "C:\models\sdxl-vae.safetensors"
$env:AIGC_LOCAL_GPU_SIZE   = "1024"
$env:AIGC_LOCAL_GPU_STEPS  = "8"
node test/local-gpu-live.mjs *>&1 | Tee-Object "$env:EVIDENCE\local-gpu-live.log"
```

通过标准：

- 首张真机出图成功，PNG 落盘；第二张命中热复用（不重复加载底座）；
- 启动日志出现一次 `tuning=<level> params=<backend> offload=<0/1> vaeTiling=<0/1> requiredMb=<n>`；
- `GET /api/local-gpu/config` 的 `runtimeTuning` 与日志一致；
- 8 GB 显卡在推荐画幅下 `level` 不是 `disk`；若为 `balanced`，允许 `params=cpu`
  且 `vaeTiling=1`，但不得 OOM；
- 16 GB 显卡同画幅应为 `full`（或模型预算允许的更轻档位），且 `offload=0`。

同时采样真实显存峰值（另开一个 PowerShell 窗口）：

```powershell
while ($true) {
  nvidia-smi --query-gpu=timestamp,memory.used,memory.total --format=csv,noheader |
    Add-Content "$env:EVIDENCE\vram.csv"
  Start-Sleep -Milliseconds 250
}
```

### 1.2 OOM 自动降档与持久化

在 8 GB 卡上故意超预算：

```powershell
$env:AIGC_LOCAL_GPU_SIZE = "1536"
$env:AIGC_LOCAL_GPU_STEPS = "20"
node test/local-gpu-live.mjs *>&1 | Tee-Object "$env:EVIDENCE\local-gpu-oom.log"
```

通过标准：

- 日志出现 `local_gpu_oom_downgrade`，随后出现 `local_gpu_oom_retry ... level=<更轻档位>`；
- 第二次任务复用降档后的 `runtimeTuning`（`source: "oom-downgrade"`），不重复 OOM；
- `local-gpu.json` 的 `runtimeTuning` 已写盘，重启 Host 后仍生效；
- 若预算本身判定无法运行，应返回明确错误而不是静默输出黑图。

证据：`local-gpu-oom.log`、`vram.csv`、`local-gpu.json`（脱敏后）、OOM 前后 `/health`。

## 2. Worker：LoRA 切换走 hotswap 还是回退

前提：Colab / Salad / Private Worker 已连上，任一 SDXL 预设可正常出图。

步骤：

1. 同一底座、同一 seed 连续提交两次：先挂风格 LoRA A，再挂风格 LoRA B
   （两张都用同一 `presetId`，仅 `styleLora` / `lora` 不同）。
2. 通过 Worker `/logs`（Host 日志面板或 `requestLogs`）抓取两次任务的完整片段。
3. 对照 `/health` 的 `gpu_memory` 与 `execution_environment`。

通过标准：

- 第二次任务日志出现 `set_adapters` / `hotswap` / `adapter swap` 之一，
  且**没有**重复加载主底座（无第二次 `[load] 加载底座` / 大权重下载）；
- 若引擎不支持 hotswap，必须看到显式回退：受控卸载 + `gc + empty_cache`，
  且 `/health.gpu_memory` 回落，不能静默叠加两份 LoRA；
- `executionReport` 记录实际引擎、精度、offload 策略；结果 `meta.json` 与 `/history`
  透传一致。

证据：`worker-a.log`、`worker-b.log`、两次 `/health` JSON、`meta.json`。

## 3. 工坊：WebGPU / WebGL 反复进出设备

前提：Chrome/Edge 已开启 WebGPU（`chrome://gpu` 显示 WebGPU: Hardware accelerated），
或在打包版 Electron 中启用对应开关。

步骤：

1. 打开工坊，选择 `data-tool="depth-fx"`（景深/空间滤镜），出预览后退出工具；
2. 选择 `data-tool="relight"`（物理打光），出预览后退出；
3. 循环 5 次，每次退出后观察 `chrome://gpu` / 任务管理器中的 GPU 内存；
4. 切换模型/画幅后再各跑一次，确认缓存失效但不泄漏。

通过标准：

- 每次退出后 `disposeDepthFxWebGPU` / `disposePhysicalRelightWebGPU` 路径被触发，
  GPU 内存回落到进入前水平（允许驱动缓存少量波动）；
- 无 `WebGPU device lost`、无页面卡死；无 WebGPU 时安全回退 WebGL / CPU；
- 连续 5 次后仍能重新创建管线并出图。

证据：`about:gpu` 截图、进出前后 GPU 内存截图、浏览器 Console 日志。

## 4. Salad / Private Worker：镜像升级与执行报告

前提：新镜像已构建，Python 依赖在镜像内固定，Worker 启动后 `/health` 可访问。

步骤：

1. 升级镜像并重建容器；
2. `GET /health` 记录 `execution_environment`（引擎、版本、CUDA、显存、已加载 loader）；
3. 跑一张真实出图，检查请求的 `runtimePlan` 与 `planDigest` 是否被严格校验；
4. 检查 `meta.json.executionReport` 与 `/history` 返回值。

通过标准：

- 镜像内版本满足 Host 的精确锁定或 `minVersion` 下界；
- 版本不满足时明确拒绝并提示升级，不静默降级到未知依赖；
- `executionReport` 包含实际引擎 / 精度 / offload / 是否降级；
- 常规任务（无 ControlNet）不加载 ControlNet 权重，显存预算不被误抬高。

证据：`health.json`、`meta.json`、Host 日志、镜像构建摘要（含版本锁定）。

## 5. 结论回填

四项完成后，在 `docs/CODE_AUDIT_AND_REFACTOR_PLAN.md` 的「未完成实测」下逐条标注：

- 机器型号 / 驱动版本 / 显存；
- 通过项与失败项；
- 证据目录；
- 若失败，附最小复现命令与日志行号。

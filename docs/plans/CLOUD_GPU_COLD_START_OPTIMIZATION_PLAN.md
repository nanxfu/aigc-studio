# 云端 GPU 冷启动优化规划（依赖安装与编译阶段）

> **状态：规划已定稿（2026-12-04，待执行）**
> **定位**：聚焦云端 GPU 会话启动链路上除模型权重下载外的**依赖安装、环境自检、运行期补装与原生/JIT 编译**耗时，按后端类型（Kaggle / Colab、容器化私有 Worker / Salad / Vast、通用租用容器脚本）拆分可独立验收的优化阶段。
> **关联文档**：[`WORKER_IMAGE_SLIMMING_PLAN.md`](WORKER_IMAGE_SLIMMING_PLAN.md)（3D 镜像瘦身）、[`GPU_RUNTIME_BASELINE_PLAN.md`](GPU_RUNTIME_BASELINE_PLAN.md)（容器运行环境基线）、[`MODEL_RUNTIME_CLOUD_ACCEPTANCE_20261130.md`](../archive/reports/MODEL_RUNTIME_CLOUD_ACCEPTANCE_20261130.md)（云端实测基线）、[`CODE_AUDIT_AND_REFACTOR_PLAN.md`](../archive/completed-plans/CODE_AUDIT_AND_REFACTOR_PLAN.md)（ADR-2/ADR-4 架构约束）、[`PERFORMANCE_TELEMETRY_AND_DASHBOARD_PLAN.md`](../archive/completed-plans/PERFORMANCE_TELEMETRY_AND_DASHBOARD_PLAN.md)（性能埋点、本地账本与设置页数据看板）。

---

## 1. 问题拆解与实测基线

云端 GPU 冷启动总耗时由四段构成：`实例申请/拉镜像` → `依赖安装与自检` → `模型权重下载与装配` → `首次推理 JIT 编译`。其中“安装依赖 / 编译”阶段在不同后端的表现完全不同：

### 1.1 Kaggle / Colab（无状态临时 Notebook 环境）

每次启动均由 `worker/runtime.py` 调用 `worker/daemon.py:install_dependencies()`（约 L629–L678），以 Colab L4 实测日志 [`boot-log-redacted.txt`](../bench-results/runtime-cloud/2026-11-30T09-26-02-360Z-colab/boot-log-redacted.txt) 为基线：

| 阶段 | 代码位置 | 实测耗时（Colab L4） | 根因分析 |
| :--- | :--- | ---: | :--- |
| 卸载冲突包 `torchao` | `worker/daemon.py:640` | ~0.9s | 镜像预装旧版 `torchao` 与新版 `diffusers` 冲突 |
| `pip install -U` 7 个核心包 | `worker/pipeline_loader.py:23,105` | ~21.6s | 无条件带 `-U`，即使 `transformers`/`accelerate`/`peft`/`timm` 预装版本已兼容也会强制卸载重装；`kornia`/`timm`/`gguf` 对多数文生图模型非必需却每次必装；单线程 `pip` 解包慢 |
| `verify_dependencies()` 独立子进程导入自检 | `worker/daemon.py:606-612` | **~17.0s** | 另起独立 Python 子进程重新冷导入 `torch` + `diffusers` + `transformers` + `accelerate` + `peft`，主进程随后加载模型时又会重复导入一遍 |
| **小计** | — | **~39.5s** | Kaggle 磁盘 I/O 与 CPU 更弱，该段通常膨胀至 **60–120s** |

### 1.2 容器化云 GPU（Salad / Vast / RunPod / 私有 Docker）

2D 镜像（`worker/deploy/Dockerfile`）与已验收的 TRELLIS.2 瘦身镜像（`worker/deploy/Dockerfile.trellis2`，压缩 3.787 GB）已将依赖安装与 CUDA 扩展编译前移至镜像构建期，入口脚本 `worker/deploy/docker-entrypoint.sh` 默认带 `--no-install`，启动期不再执行 `pip` 或 `nvcc`。当前残留三类隐性开销：

1. **Hunyuan 3D 镜像尚未迁移多阶段瘦身**：`worker/deploy/Dockerfile.3d` 仍继承 `cuda-devel` 基底（压缩 **7.619 GB**，97% 为基底与开发工具链），导致节点冷拉取镜像耗时翻倍。
2. **首次 Triton JIT 编译**：冷容器中 `TRITON_CACHE_DIR` 为空，首次执行需要 Triton 的算子（如 TRELLIS.2 / FlexGEMM）时现场调用 GCC 编译 CUDA kernel。
3. **运行期按需 `pip install`**：`worker/inference/game_ops.py`（L494–L535）在缺少 `omegaconf`、`vtracer` 或 GitHub 源码依赖时会于推理中途现场触发 `pip install`，不可预期地拉长首次任务耗时。

### 1.3 通用租用容器脚本（AutoDL / 恒源云等）

- `worker/deploy/start-container.sh`（L98–L114）默认每次启动都会对 `requirements-gpu.txt`（跳过 `torch`）跑一遍 `pip install --no-cache-dir`；虽已有 `--prepare-only` 与 `--no-install` 选项，但默认路径未做“已满足跳过”，也未优先调用 `uv`。

---

## 2. 优化目标与第一性原理取舍

- **核心原则**：
  1. **不重装已满足的版本**：动态环境优先检查当前 Python 环境是否已满足目标执行方案（`dependencyVersions` / `minVersion`）与基础兼容下限，满足即跳过，避免无脑 `-U` 导致耗时与版本漂移。
  2. **不重复做冷导入**：消除无意义的独立子进程重复 `import torch / diffusers`。
  3. **编译彻底前移（AOT）或跨会话持久化**：严禁在生产云容器内现场跑 `nvcc` / C++ 扩展编译；Triton JIT 产物在有持久化卷的环境中落盘复用。
  4. **安全与可复现优先**：维护方案（`maintainedPlan`）的精确版本锁定门禁不可削弱（见 [`MODEL_RUNTIME_CLOUD_ACCEPTANCE_20261130.md`](../archive/reports/MODEL_RUNTIME_CLOUD_ACCEPTANCE_20261130.md)）；`torchao` 冲突防护不可退化。
- **量级预期**：
  - Kaggle / Colab：依赖安装 + 自检阶段从 **40–120s** 压降至 **5–25s**（预装已满足时趋近于零）。
  - 容器化 3D / 工坊：消除运行期突发性装包与重复 JIT 编译；Hunyuan 镜像拉取体积减半。
  - **边界说明**：端到端冷启动的另一大头是 **10–35 GB 模型权重下载与装配**（实测常占 2–4 分钟），本文档不替代权重预挂载（Kaggle Dataset / 持久化数据盘 / `hf_xet`）与 TRELLIS.2 连续请求装配优化，而是与它们正交互补。

---

## 3. 分阶段实施方案

### Phase 1：Kaggle / Colab 动态依赖安装与自检瘦身（高收益、低风险）

> 目标：不改平台约束，纯 Python 侧改造，立即砍掉每次冷启动 25–60s+ 的无效耗时。

1. **按需检查与增量安装（替换无脑 `-U`）**
   - 位置：`worker/pipeline_loader.py`、`worker/daemon.py:install_dependencies()`、`worker/dependency_plan.py`。
   - 策略：
     - 将 `PIP_INSTALL` 拆分为**核心必装集**（`diffusers`, `transformers`, `accelerate`, `peft`）与**按模型/算子按需集**（`kornia`, `timm`, `gguf==0.19.0`）；文生图/图生图预加载阶段不再无条件安装 `kornia` / `timm` / `gguf`，仅当模型 loader 或工坊算子实际声明需要时才补装。
     - 安装前先通过 `importlib.metadata.version()` 检查每个目标包：
       - 若存在 `maintainedPlan` 或 Host 注入 `pipConstraints`：仅安装**未安装或版本不满足约束**的包（去掉对已满足包的 `-U`）；
       - 若无约束：仅在缺失或低于内置最低可用版本（`minVersion`）时才升级，避免把 Colab/Kaggle 已预装的最新兼容版卸掉重装。
     - 仅当环境中实际存在冲突版本 `torchao` 时才执行 `pip uninstall -y torchao`（用 `importlib.metadata` 快速探测，免去无谓的 pip 启动开销）。
2. **消除 `verify_dependencies()` 独立子进程冷 import**
   - 位置：`worker/daemon.py:verify_dependencies()`（L606–L612）。
   - 策略：
     - 本次启动**未改动任何包**且后续马上进入 `ensure_pipeline` 时，跳过独立子进程重导，改由进程内轻量版本校验（`importlib.metadata` + 实际加载阶段捕获 `ImportError` 归一为 `load_failed`）。
     - 即使发生过安装，也优先在主进程内执行一次性的导入校验（主进程马上要加载 `torch` / `diffusers`，导入结果直接复用进 `sys.modules`，避免双份冷导入），仅在需要隔离探测 ABI 崩溃的显式诊断模式下才起子进程。
3. **优先使用 `uv pip install` 加速（可选探测、无侵入回退）**
   - 位置：`worker/pipeline_loader.py`、`worker/inference/game_ops.py`、`worker/deploy/start-container.sh`。
   - 策略：检测 `shutil.which("uv")`（部分云镜像已预装 `uv`），存在时自动走 `uv pip install --python <sys.executable> --system` 并发下载解包；不存在时无缝回退 `python -m pip`。

### Phase 2：容器化与 3D 镜像编译前移 + 缓存持久化（最小切片已落地，待真机验收）

> 目标：让 Docker / Salad / Vast / AutoDL 真正做到“拉完镜像即推理”，消除运行期编译与突发性 `pip install`。

1. **将工坊运行期按需依赖收进基础/3D 镜像**
   - 位置：`worker/requirements-gpu.txt`、`worker/inference/game_ops.py`、`worker/deploy/Dockerfile*`。
   - 策略：将 `omegaconf`、`vtracer` 等轻量且许可合规的工坊依赖锁定进镜像构建期清单，`_ensure_pip_packages()` 仅作动态环境（Kaggle/Colab）兜底，容器内不再触发在线装包。
   - **落地**：新增 `worker/requirements-gpu-workshop.txt`（`omegaconf==2.3.0` / `opencv-python-headless==4.11.0.86` /
     `scipy==1.15.2` / `imageio==2.37.0` / `addict==2.4.0` / `vtracer==1.0.0`，wheel 合计约 **85 MiB**）。
     `Dockerfile`、`Dockerfile.3d`、`Dockerfile.3d-slim`、`Dockerfile.trellis2` 全部安装；`_ensure_pip_packages()` 仅作
     Kaggle/Colab 兜底，固定镜像可设 `AIGC_WORKSHOP_AUTO_INSTALL=off`，缺包时直接报错而不是在线补装。
2. **Hunyuan 3D 镜像迁至多阶段瘦身（对齐 TRELLIS.2）**
   - 位置：`worker/deploy/Dockerfile.3d`（承接 [`WORKER_IMAGE_SLIMMING_PLAN.md`](WORKER_IMAGE_SLIMMING_PLAN.md) 未完成项）。
   - 策略：devel 阶段预编译 `custom_rasterizer` + `mesh_inpaint_processor`，runtime 阶段仅携带增量 venv 与推理源码，将压缩体积从 7.619 GB 压至 ~3.8 GB 档位，显著缩短 Salad / Vast 冷拉镜像时间。
   - **落地**：新增 `worker/deploy/Dockerfile.3d-slim`（与 `Dockerfile.trellis2` 同构：devel 编译 → runtime 只带 venv 增量 +
     `/app/worker`，构建期删除 `third_party`）与 `worker/deploy/hunyuan3d-runtime-audit.py`（双扩展导入、venv 全量 ELF `ldd`、
     断言无 `nvcc` 与构建源码残留、保留 `gcc`/libc 头文件供 Triton 首次 driver JIT）。`Dockerfile.3d` 保留为构建/编译档；
     Hunyuan 发布工作流尚未切到 slim 文件，替换前必须完成 §5 真机验收。
3. **持久化 Triton / Inductor JIT 缓存（`TRITON_CACHE_DIR`）**
   - 位置：`worker/deploy/docker-entrypoint.sh`、`worker/deploy/start-container.sh`、`worker/worker_server.py`。
   - 策略：在有数据盘/挂载卷的环境（如 AutoDL `/root/autodl-tmp`、RunPod `/workspace`、自有服务器 `--work-dir`）中，自动将 `TRITON_CACHE_DIR`（及 `TORCHINDUCTOR_CACHE_DIR`）指向 `<work_dir>/triton-cache`（仅在用户未显式覆盖时 `setdefault`），跨重启直接命中已编译 `.cubin`，避免每次冷启重走 GCC/Triton JIT。
   - **落地**：`worker/infra/compile_cache.py` 统一装配 `TRITON_CACHE_DIR` / `TORCHINDUCTOR_CACHE_DIR` / `CUDA_CACHE_PATH`，
     实际布局 `<work_dir>/compile-cache/<image-fingerprint>/{triton,inductor,cuda}`。指纹 = Python 版本 + torch/torchvision/triton
     发行版本 + torch 模块路径/大小/mtime + 可选 `AIGC_WORKER_BUILD_ID`（CI 传 commit SHA），镜像升级后旧 `.cubin` 自动失配。
     写入时机严格在 `import torch` 之前（`worker_server --work-dir` 与两个容器入口）；入口脚本只在持久卷上启用
     （排除 overlay/tmpfs），显式环境变量与 `AIGC_COMPILE_CACHE=off` 始终优先。
4. **租用容器脚本 `start-container.sh` 增量跳过与 `uv` 适配**
   - 位置：`worker/deploy/start-container.sh`。
   - 策略：写入环境指纹标记（基于 `requirements-gpu.txt` SHA-256 + Python 路径），同一容器重启且清单未变时自动跳过重复 `pip install`；需要安装时优先用 `uv`。
   - **落地**：`worker/deploy/deps_fingerprint.py` 维护 `<data>/.deps-fingerprint.json`。指纹覆盖 resolved 清单
     （base + workshop）内容、解释器绝对路径与版本、预装 torch 版本、可选 build id；跳过的前提是**同时**逐条校验已安装
     版本（缺包 / 半清空的 site-packages 会重新安装），安装后无条件再复核一次才写标记。`uv pip install` 失败回退
     `python -m pip`。

### Phase 3：Kaggle 离线 Wheelhouse 加速（可选进阶）

> 目标：针对 Kaggle 弱网/慢磁盘环境的进一步提速，仅在 Phase 1 实测后仍有明显下载耗时时推进。

- 复用现有 `datasetSources` 挂载机制（`server/kernel.js`），支持可选挂载预打包的 Wheelhouse Dataset（`/kaggle/input/<wheelhouse>`）；`install_dependencies()` 检测到本地 wheel 目录时优先附加 `--find-links <dir>`，减少外网 PyPI 下载抖动。

---

## 4. 明确不做与风险护栏

- **明确不做**：
  - 不在云容器或 Notebook 运行时现场编译 C++/CUDA 扩展（`nvcc` / `sd.cpp` / `custom_rasterizer` / `flash-attn` 等一律在 CI 预编译并做 SHA-256 / ABI 校验）。
  - 不为追求冷启动速度而静默放宽 `maintainedPlan` 的精确依赖版本门禁（防止出现“装错了版本但假绿”的隐蔽回归）。
  - 不在零持久卷的 Salad 临时容器内强行预烘焙多架构 Triton 全量缓存（会导致镜像膨胀，且不同 GPU `sm_80/86/89` 不通用，先只对有持久卷的环境落盘缓存）。
- **回退与观测要求**：
  - 每次启动日志需清晰打印分项耗时：`[boot-timing] deps_check=Xs pip_install=Xs verify=Xs`（以及跳过原因），方便前后 A/B 对比，杜绝凭感觉优化。

---

## 5. 验收标准

1. **离线单测全绿**：覆盖“版本已满足跳过”、“部分缺失增量安装”、“`maintainedPlan` 精确版本冲突不跳过”、“`torchao` 存在/不存在分支”、“`uv` 可用/不可用回退”、“主进程校验失败正确映射为 `load_failed`”。
2. **Colab / Kaggle 真机 A/B 实测**：同一模型（如 `qwen-image-2.1` / `flux2-klein-4b`）冷启动对比改造前基线日志，`installing` + `verify` 总耗时可观测下降 **≥50%**，且出图质量与产物 `runtimePlan` digest 一致。
3. **容器与 3D 回归**：`docker-entrypoint.sh` / `start-container.sh` 二次重启零 `pip` 调用；持久化卷环境下二次启动 Triton 缓存命中（无重编日志）；Hunyuan 瘦身镜像通过双扩展导入、完整 PBR 与同节点 2D→PBR→2D 显存切换回归。

### 5.1 Phase 2 验收分工（2026-12-05）

**本地已完成（离线可复现）**

- `npm run worker:check`：镜像基线、工坊依赖锁定、四个 Dockerfile 安装清单、缓存装配与指纹脚本一致性全部通过。
- `npm run test:worker`：852 项通过，含新增 `test/worker/test_cold_start_phase2.py`（缓存指纹分片、显式覆盖优先、禁用开关、
  非持久挂载排除、依赖指纹读写与版本校验、`AIGC_WORKSHOP_AUTO_INSTALL=off`）。
- `python -m ruff check .` 通过；Biome 无新增错误。

**待真机验收（离线无法证明，禁止写成已通过）**

- 真实镜像构建与体积：`Dockerfile.3d-slim` 的压缩层总量、`docker export` rootfs、双扩展 `ldd` 与 Triton 首次 JIT；
  目标对齐 TRELLIS.2 的 ~3.8 GB 档位，需 CI 产出 digest 后核验。
- 冷拉取 A/B：同区域 Vast / Salad 上 `aigc-worker-3d:sha-5772b40`（7.619 GB）对 slim 候选的首次拉取 + 解压耗时。
- 缓存命中 A/B：持久卷下第二次冷启动的 `[boot-timing]` 与 Triton `.cubin` 命中；同时验证镜像升级后 fingerprint
  变化确实触发重编，而不是误用旧缓存。
- 二次重启零 `pip`：AutoDL / RunPod 连续两次 `start-container.sh`，第二次应打印「依赖指纹…跳过」且无 pip 输出。
- Hunyuan PBR 回归：完整 PBR、同节点 2D→PBR→2D 显存切换、GLB 内嵌贴图与结束显存 ≤128 MiB。
- Kaggle / Colab：Phase 2 未改 Phase 1 路径，A/B 数据仍按 Phase 1 验收清单执行。

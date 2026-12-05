# 云端 GPU 冷启动 Phase 2 调研与落地记录（2026-12-05）

> **范围**：Phase 1 合入后的剩余非权重耗时、工坊运行期补装、Hunyuan 3D 镜像瘦身可行性、
> 持久化 JIT 缓存与依赖指纹边界。基线 `v0.20.0`，代码基线 `8013250`。
> **状态**：离线可验证部分已完成并通过 `npm run check`；真机项列在 §5，未移入"已通过"。

---

## 1. 启动路径盘点（Phase 1 之后剩下的非权重耗时）

以 Phase 1 改后的代码与 `bench-results/runtime-cloud/2026-11-30T09-26-02-360Z-colab/boot-log-redacted.txt`
（Colab L4，torch 2.14.1+cu130，改造前基线）为参照：

| 路径 | 入口 | 剩余耗时段 | 现状与结论 |
| :--- | :--- | :--- | :--- |
| Kaggle / Colab | `worker/runtime.py` → `daemon.install_dependencies()` | pip 解包 ~21.6s、独立子进程自检 ~17s | Phase 1 已用 metadata 跳过 + 主进程校验 + `uv` 覆盖；本阶段**未再改动**，避免与既有 A/B 口径混杂 |
| Kaggle / Colab | 同上 | cloudflared 下载 + 隧道建立 ~4.2s | 与依赖无关的网络固定成本，不计入本阶段 |
| 2D 私有 Worker（RunPod / Vast / Salad） | `docker-entrypoint.sh` → `worker_server.py --no-install` | **0s 依赖安装**，但首次 remove-bg / pbr / depth 会现场 `pip install` | **本阶段修复**：工坊依赖全部烘进镜像 |
| 2D 私有 Worker | 同上 | `HF_HOME` 卷上的模型下载 | 10–35 GB 权重，正交项，不在本阶段范围 |
| 3D 专用（TRELLIS.2 slim） | 同上 | 冷容器首次 Triton/FlexGEMM JIT；`TRITON_CACHE_DIR` 默认在容器层 | **本阶段修复**：持久卷 + fingerprint 分片 |
| 3D 专用（Hunyuan devel） | `Dockerfile.3d` | 压缩 **7.619 GB**，其中 devel 基底 7.391 GB（97%） | **本阶段产出瘦身候选**，体积待 CI 实测 |
| 租用容器（AutoDL / 恒源云） | `start-container.sh` | 每次启动都对 base 清单 `pip install --no-cache-dir`；未走 `uv` | **本阶段修复**：指纹跳过 + `uv` 优先 |

关于"容器入口重复自检"：`docker-entrypoint.sh` 只做 Token 落盘、`HF_HOME` 可写性检查与
`exec python3`，**没有**重复 pip / nvcc；真正的重复自检在 `start-container.sh` 的安装段，
本阶段已用 `deps_fingerprint.py` 收敛。

## 2. 工坊运行期补装的可固化性

`worker/inference/game_ops.py` 里会触发在线安装的入口：

| 函数 | 依赖 | 触发路径 | 是否可固化 |
| :--- | :--- | :--- | :--- |
| `run_chord_pbr` → `_ensure_omegaconf` | `omegaconf`（0.24 MiB） | `tool=pbr model=chord` | 可，无传递依赖冲突 |
| `_depth_estimate_via_da3` | `einops` / `omegaconf` / `addict` / `opencv-python-headless` / `scipy` | `tool=depth model=da3-*` | 可；3D 清单已锁 `omegaconf/scipy/opencv` 同版本 |
| `_depth_estimate_via_moge` | `utils3d-moge`（GitHub 固定 commit）/ `opencv` / `scipy` | `tool=depth model=moge-*` | **不适合**：Git 源码依赖需要固定 revision + 构建，且许可证需单独审计；保留运行期兜底 |
| `vectorize_to_svg` | `vtracer`（1.17 MiB，abi3 wheel） | 图标矢量化 | 可，纯 CPU、无版本耦合 |
| `prepare_runtime`（mesh3d） | `trimesh/skimage/cv2/omegaconf/fast-simplification` | 图生 3D 白模 | 已由 `requirements-gpu-3d.txt` 覆盖，本次把差额补进 3D 镜像 |

量化（PyPI 轮子大小，x86_64）：`omegaconf` 0.08 + `opencv-python-headless` 47.65 +
`scipy` 35.90 + `imageio` 0.30 + `addict` ~0 + `vtracer` 1.17 ≈ **85 MiB（压缩前）**。
这些包在 3D 镜像里本来就有 4 个，2D 镜像新增全部 6 个；相对 3.16 GB 的 2D 镜像基线，
增量约 **+2.5%**，远小于体积闸门（压缩 ≤8 GB）余量。

依赖冲突评估：`scipy` / `opencv` / `omegaconf` 与现有 `torch 2.6.0+cu124`、`diffusers 0.43.0`
无版本约束交集；`timm` / `kornia` 已在 `requirements-gpu.txt`，本次不重复声明，避免解析器
在两条清单里看到不同下限。结论：**可直接固化，没有观察到体积或冲突风险**。

## 3. Hunyuan 3D 复用 TRELLIS.2 瘦身方案的可行性

TRELLIS.2 已验收路径（`Dockerfile.trellis2`）：devel 阶段 `--system-site-packages` venv 编译，
runtime 阶段只复制 venv 增量 + 推理源码 + 许可 + autotune db，压缩 7.931 → 3.787 GB（-52.25%），
未压缩 rootfs 7.553 GB，并保留 gcc/libc 头文件供 Triton 首次 driver JIT。

Hunyuan 的差异点与结论：

1. **扩展更少**：只需 `custom_rasterizer`（pip 安装）与 `mesh_inpaint_processor`（pybind11 单文件编译），
   没有 flash-attn 级别的长编译，devel 阶段时长明显低于 TRELLIS.2。
2. **运行时共享库**：`trimesh`/`scipy`/`cv2` 由 wheel 自带；`libgfortran5` 必须显式安装
   （TRELLIS.2 已踩过 `libquadmath.so.0` 缺失的坑），`gcc`/`libc6-dev`/`binutils`、
   Python 头文件（Triton C driver）必须保留；`nvcc` 与 `third_party` 构建源码必须不存在。
3. **ELF 校验口径**：直接复用 TRELLIS.2 的 `trellis2-runtime-audit.py` 判定规则——对 venv 内全部
   `*.so*` 做 `ldd`，缺失项里只允许 `libcuda.so.1`（由 NVIDIA container runtime 提供），
   并把被检查库所在目录加入该次 `ldd` 的 `LD_LIBRARY_PATH`，以还原 auditwheel 的 RPATH 语义。
   实现见 `worker/deploy/hunyuan3d-runtime-audit.py`。
4. **预计收益**：与 TRELLIS.2 同为"devel 7.391 GB → runtime 3.314 GB"的基底替换，
   项目层 Hunyuan 比 TRELLIS.2 少（0.228 GB vs venv 0.473 GB），因此**压缩体积预计落在
   3.5–3.8 GB**，冷拉取减少约 **50%**；该数字是估算，需 CI 产出 digest 后以 manifest 层求和确认。

## 4. 缓存目录与指纹跳过的边界条件

### 4.1 `TRITON_CACHE_DIR` / `TORCHINDUCTOR_CACHE_DIR`

- **写入时机**：Triton / TorchInductor / CUDA driver 都在 import 时读环境变量。`worker_server.py`
  在 `import worker.daemon` 之前调用 `_apply_work_dir_defaults()`，两个容器入口在 `exec python`
  之前 source 生成的 env 文件，因此不存在"设晚了"的窗口。
- **只落持久卷**：`is_persistent_mount()` 取最近存在祖先的 `/proc/mounts` 最长前缀，排除
  `overlay`（容器层）、`tmpfs`（重启即失）、`rootfs` 等；这是为了避免 Colab / Kaggle 的
  20 GB 临时盘被 `.cubin` 挤占。
- **镜像升级不误用旧缓存**：目录为 `<root>/<image-fingerprint>/`，指纹含 `torch`/`torchvision`/`triton`
  发行版本、torch 模块路径+大小+mtime、Python 版本与 `AIGC_WORKER_BUILD_ID`（CI 传 commit SHA）。
  镜像换 torch build 时 mtime 与 build id 至少一项变化 → 新目录 → 不会加载旧 ABI 的 kernel。
- **GPU 架构不进指纹**：Triton/Inductor 的 kernel key 本身包含 `sm_XX`，把架构放进目录名只会让
  同一块盘在不同卡之间重复编译；当前口径允许共存。
- **显式优先**：已设置的 `TRITON_CACHE_DIR` 等变量保持原值；`AIGC_COMPILE_CACHE=off` 完全关闭。
  每次不落盘时都会**清空** env 文件，防止上一轮残留被 source。

### 4.2 `start-container.sh` 的依赖指纹

指纹 = `version` 常量 + 机器架构 + 解释器绝对路径/版本 + **预装 torch 版本** + 两个清单的
SHA-256 + 可选 build id。跳过条件是**两件事同时成立**：

1. 标记文件存在且指纹一致；
2. 清单里每个 `==` 固定版本都已安装且版本一致，未锁版本的包也存在。

因此覆盖了这些误用场景：

- 镜像升级 / 换 Python / 换 torch → 指纹变 → 重装；
- 有人手工 `pip uninstall` 或 site-packages 半清空 → 版本校验失败 → 重装；
- 清单新增/改 pin → 文件摘要变 → 重装。

额外门禁：预装 torch 的 release 低于锁定版本时直接失败（`check-torch`），而不是跳过安装后
在第一次推理时才暴露 ABI/API 不兼容。torch 版本高于锁定时允许继续（与 Phase 1 的
"已满足即跳过"一致）。

## 5. 落地清单

| 目标 | 文件 |
| :--- | :--- |
| 工坊依赖锁清单 | `worker/requirements-gpu-workshop.txt`（6 个包，全部 `==`） |
| 2D 镜像烘入 | `worker/deploy/Dockerfile` |
| 3D devel 镜像烘入 + build id | `worker/deploy/Dockerfile.3d` |
| TRELLIS.2 镜像烘入 + build id | `worker/deploy/Dockerfile.trellis2` |
| Hunyuan 多阶段瘦身候选 | `worker/deploy/Dockerfile.3d-slim` |
| 瘦身镜像运行期审计 | `worker/deploy/hunyuan3d-runtime-audit.py` |
| JIT 缓存装配 | `worker/infra/compile_cache.py`、`worker/worker_server.py`、`worker/deploy/docker-entrypoint.sh`、`worker/deploy/start-container.sh` |
| 依赖指纹 | `worker/deploy/deps_fingerprint.py`、`worker/deploy/start-container.sh` |
| 固定镜像禁在线装包 | `worker/inference/game_ops.py`（`AIGC_WORKSHOP_AUTO_INSTALL=off`） |
| 基线一致性守卫 | `tools/check-worker-image.py`（4 个 Dockerfile + 缓存 + 指纹脚本） |
| 手动 slim 构建 CI | `.github/workflows/worker-3d-slim-image.yml` |
| 单测 | `test/worker/test_cold_start_phase2.py`（21 项） |

## 6. 本地已验证 vs 待真机验收

**本地已验证（离线可复现）**

- `npm run check`：Biome + `lint:deps` + `models:check` + `contract:check` + contract/client/host/worker
  离线套件 + `build:web` 全绿（exit 0）。
- `npm run worker:check`：4 个 Dockerfile 均安装工坊清单、缓存脚本与指纹脚本自洽、锁定口径一致。
- `npm run test:worker`：855 项通过；新增 21 项覆盖指纹分片、显式覆盖优先、`off` 开关、
  非持久挂载排除、标记文件读写/损坏、未锁版本缺包、`check-torch` 门禁、禁用在线装包。
- `python -m ruff check .` 通过。
- 四个 workflow YAML 可解析；`worker-3d-slim-image.yml` 仅在 `workflow_dispatch` 触发，不影响常规 CI。

**待真机验收（离线无法证明）**

1. `Dockerfile.3d-slim` 真实构建：压缩层总量、`docker export` rootfs、双扩展 `ldd`、Triton 首次 JIT；
   目标是压缩 ≤ 0.8 × 7.619 GB 且 rootfs ≤ 14 GB。
2. 同区域 Vast/Salad 冷拉取 A/B：`sha-5772b40` vs slim 候选的首拉拉取 + 解压耗时。
3. 持久卷缓存命中 A/B：第二次启动的 `[boot-timing]`、`.cubin` 命中、镜像升级后确实重编。
4. AutoDL/RunPod 连续两次 `start-container.sh`：第二次必须打印「跳过 pip install」且无 pip 输出；
   另需验证把 torch 换成旧版本时 `check-torch` 会拒绝。
5. Hunyuan 完整 PBR + 同节点 2D→PBR→2D 显存切换 + GLB 内嵌贴图 + 结束显存 ≤128 MiB。
6. Kaggle/Colab：本阶段未改 Phase 1 代码，A/B 数据按 Phase 1 验收清单执行即可。

## 7. 明确未做

- 未把 `utils3d-moge` 这类 GitHub 源码依赖烘进镜像（许可证与固定 revision 需单独审计）。
- 未在运行期编译任何扩展；`Dockerfile.3d` 的 `BUILD_3D_OPS` 仍只在 CI 构建期生效。
- 未改动 `shared/contract.js` 的 `LIMITS.controlEnabled=false`，也未改任何 Host 协议字段。
- 未替换已验收镜像 digest；slim 候选通过全部真机验收前，生产仍用 `sha-5772b40` / TRELLIS.2 `0d830ac`。

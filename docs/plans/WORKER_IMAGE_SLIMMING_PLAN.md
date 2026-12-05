# Worker 镜像瘦身待办（2026-12-03）

> **状态：TRELLIS.2 瘦身镜像验收通过，Hunyuan 待迁移。** 新镜像压缩 **3.787 GB（减少 52.25%）**、未压缩 rootfs 导出 **7.553 GB**；冷缓存 JIT、RTX 3090 五次 512/2K PBR、同节点 2D→PBR→2D、五份 GLB 浏览器预览与资源清理均通过。见 [`瘦身验收`](../archive/reports/WORKER_IMAGE_SLIMMING_VALIDATION_20261203.md)，原 digest 保留回退。

## 1. 实际分层基线

2026-12-03 通过公开 Registry 的 linux/amd64 manifest/history 核验，以下为压缩层总和（十进制 GB），不含按需下载的模型权重：

| 镜像 | 压缩体积 |
| :--- | ---: |
| 官方 PyTorch 2.6.0 / CUDA 12.4 runtime | 3.314 GB |
| 官方 PyTorch 2.6.0 / CUDA 12.4 devel | 7.391 GB |
| `aigc-worker:manual-f310715` | 3.414 GB |
| `aigc-worker-3d:sha-5772b40` | 7.619 GB |
| `aigc-worker-3d:trellis2-sha-19df525`（原基线） | 7.931 GB |
| `aigc-worker-3d:trellis2-slim-sha-0d830ac`（已验收） | 3.787 GB |

Hunyuan PBR 镜像的 7.391 GB（97.01%）直接继承官方 devel 基底；项目新增层仅 0.228 GB。主要层为 `/opt/conda`（3.276 GB）、系统 CUDA 库（1.374 GB）、CUDA 开发库/编译工具/性能分析工具（2.646 GB）。本机分层报告保存在 `.tmp/worker-image-size-audit/`，按仓库约定忽略。

TRELLIS.2 已验收基线 digest 为 `sha256:3ab0d6869dacd6f68980b136a4d67152c4ed1f5a4526da8f83b4ffe8e193a72a`，分层报告位于本机 `bench-results/trellis2-image/trellis2-sha-19df525.json`。模型权重仍为另外下载的 11.01 GB，不计入镜像体积。

## 2. 实施项

- [x] TRELLIS.2 多阶段构建：devel 阶段编译，runtime 阶段只携带必要扩展、Python 增量与推理源码；已完成实机回归。
- [ ] Hunyuan 迁移同一构建方式，并独立验收其双扩展/PBR 与显存切换。
- [x] TRELLIS.2 venv 内 177 个 ELF 的动态链接检查及七原生扩展导入通过，复用匹配基础镜像的 torch/CUDA 运行库。
- [x] TRELLIS.2 最终镜像不含 nvcc、系统 CUDA 开发工具、Git 克隆和构建中间目录；保留推理源码、`.pth` 目标、许可及 FlexGEMM 调优数据库。GCC/libc/Python 头文件保留供 Triton 首次 driver 编译。
- [x] 冷缓存完整原生初始化、Triton JIT/热 kernel 与五次实际 PBR 通过，未依赖完整 CUDA devel toolkit。
- [ ] 进一步逐文件审计基础 `/opt/conda` 内可裁剪/重复库；本轮通过替换 devel 基底与仅复制 venv 增量减重，没有手动删除基础运行库。
- [x] 2D/3D 实际 loader 与同节点 2D→PBR→2D 均通过，原锁定推理栈和资产保持一致。
- [x] 压缩层总和、独立 rootfs 导出量与逐层差值已记录，独立 3D 体积闸门通过；体积工具 7/7 检查通过。

## 3. 验收

固定 torch/CUDA ABI、模型与源码 revision、输入 PNG、采样参数和 GPU。完整原生 import 冒烟、GLB 内嵌 PBR 检查、真实浏览器预览、同节点 2D→3D→2D 切换及异常显存清理均通过后，才能替换已验收镜像。记录冷启动、缓存推理、显存峰值及可见质量差异，并保留旧 digest 供回退。

## 4. 建议实施顺序

TRELLIS.2 的最终 runtime 层、冷缓存 JIT 与五样本复测已完成。下一步将验证过的构建方式用于 Hunyuan，再优化连续请求的模型装配。比较压缩下载量、解压体积、节点拉取时间和推理表现；降低镜像体积不等同于缩短模型装配时间，后者单独优化。

## 5. 本轮执行顺序（2026-12-03）

先提交 M4.4 相关文档，固定已验收 digest、体积与 GPU 数据；随后实施 TRELLIS.2 多阶段构建。构建/链接检查与真实 GPU 回归分别记录，候选镜像通过完整验收前继续使用原 digest。Hunyuan 的构建方式在 TRELLIS.2 验证后再迁移。文档提交不等同于隔离验收分支的实现已合并，也不代表正式 Release 已发布。

## 6. 实施记录

- 工作区实现归档：`7b98710` 已将 TRELLIS.2 接入、Host/UI 门禁和瘦身构建脚本整合到本地默认分支；已验收镜像 digest 保持一致。其余工作区产物及并发边界见 [`工作区排查`](../archive/reports/WORKSPACE_ARTIFACT_AUDIT_20261203.md)。

- 文档提交：`c362687`（主工作区，仅 M4.4 文档）；隔离瘦身分支 `codex/worker-trellis2-slim` 基于已验收 `19df525`，保留其他模型/界面并发改动。
- 多阶段实现：`afca01d`。devel 阶段通过 `--system-site-packages` venv 复用基础 torch，编译原生扩展；最终使用匹配的 torch 2.6.0 / CUDA 12.4 runtime 基底，只复制 venv 增量、推理 Python 源码、依赖许可和 FlexGEMM autotune 数据库。没有整目录复制 `/opt/conda` 或 CUDA toolkit。
- 最终镜像保留 GCC/libc 头文件供 Triton C driver JIT；通过 [`trellis2-runtime-audit.py`](../../worker/deploy/trellis2-runtime-audit.py) 检查 `.pth` 目标、Python/torch ABI、2D/3D 导入及 venv 中全部 ELF 动态链接，真实 GPU 使用 `--gpu` 在独立冷缓存子进程验证首次 JIT/热 kernel。
- 独立 3D 体积闸门：压缩量至少减少 20%、未压缩 rootfs 导出 ≤14 GB（十进制），本次实测均通过。未发布模式只检查 rootfs 口径，报告明确标记。
- 3D 回归 **53/53**、现有镜像基线检查、Python 语法与工作流 YAML 检查通过；体积工具 **7/7** 验证了 amd64/digest 解析、压缩/rootfs 超限、未发布模式与临时导出容器清理。
- [首轮 CI 47041174025](https://github.com/nanxfu/aigc-studio/actions/runs/47041174025) 已完成原生编译及最终 runtime 七个扩展导入。逐库 `ldd` 检查因遗漏 auditwheel wheel 内部兄弟库搜索路径而失败；这是检查脚本缺陷，OpenCV 导入已通过。`0d830ac` 为每个被检查库补充其所在目录，仅用于该次 `ldd` 调用，不改变推理进程的库搜索路径。
- [修正后构建 CI 47045487373](https://github.com/nanxfu/aigc-studio/actions/runs/47045487373) 与 [独立 rootfs 体积 CI 47051122647](https://github.com/nanxfu/aigc-studio/actions/runs/47051122647) 均通过。Docker containerd store 的 `inspect Size` 不能作为解压量，`9db8918` 已改用未压缩 `docker export` 流计量，未重新构建已验收镜像。
- `trellis2-slim-sha-0d830ac` 固定 digest、五次实际 PBR/全部浏览器预览与质量回归见 [`WORKER_IMAGE_SLIMMING_VALIDATION_20261203.md`](../archive/reports/WORKER_IMAGE_SLIMMING_VALIDATION_20261203.md)。缓存请求 **135.12–144.88s**，装配 **88–102s**，PBR 峰值 **2,685 MiB**、结束 **8/24 MiB**，返回 2D **10.41s**；实例/临时 key 已删除复查。

# Worker 镜像瘦身待办（2026-12-03）

> **状态：TRELLIS.2 多阶段实现已提交，Linux 镜像构建中。** 原独立镜像和 RTX 3090 五次 512/2K PBR、同节点 2D→PBR→2D 基线已验收，见 [`TRELLIS2_GPU_VALIDATION_20261203.md`](TRELLIS2_GPU_VALIDATION_20261203.md)。瘦身版本的体积、冷缓存 JIT 与真实 GPU 复测尚待记录，原 digest 继续作为回退基线。

## 1. 实际分层基线

2026-12-03 通过公开 Registry 的 linux/amd64 manifest/history 核验，以下为压缩层总和（十进制 GB），不含按需下载的模型权重：

| 镜像 | 压缩体积 |
| :--- | ---: |
| 官方 PyTorch 2.6.0 / CUDA 12.4 runtime | 3.314 GB |
| 官方 PyTorch 2.6.0 / CUDA 12.4 devel | 7.391 GB |
| `aigc-worker:manual-f310715` | 3.414 GB |
| `aigc-worker-3d:sha-5772b40` | 7.619 GB |
| `aigc-worker-3d:trellis2-sha-19df525` | 7.931 GB |

Hunyuan PBR 镜像的 7.391 GB（97.01%）直接继承官方 devel 基底；项目新增层仅 0.228 GB。主要层为 `/opt/conda`（3.276 GB）、系统 CUDA 库（1.374 GB）、CUDA 开发库/编译工具/性能分析工具（2.646 GB）。本机分层报告保存在 `.tmp/worker-image-size-audit/`，按仓库约定忽略。

TRELLIS.2 已验收基线 digest 为 `sha256:3ab0d6869dacd6f68980b136a4d67152c4ed1f5a4526da8f83b4ffe8e193a72a`，分层报告位于本机 `bench-results/trellis2-image/trellis2-sha-19df525.json`。模型权重仍为另外下载的 11.01 GB，不计入镜像体积。

## 2. 实施项

- [ ] Hunyuan 与 TRELLIS.2 改成多阶段构建：devel 阶段编译，runtime 阶段只携带必要扩展、Python 依赖与推理源码。
- [ ] 对每个原生 `.so` 执行动态链接依赖检查；核实 CUDA runtime、cuBLAS、cuSPARSE、NCCL 等实际需求，避免整套开发库被复制到最终镜像。
- [ ] 移除仅供构建使用的 nvcc、头文件、静态库、Nsight/nvprof、构建中间文件及无运行用途的 Git 数据/源码归档。TRELLIS.2 必须保留其 Python 推理源码及 `.pth` 引用目标；编译器和开发库能否全部移除，须先核验下一项 JIT 依赖。
- [ ] 单独验证 Triton 的首次 GPU kernel JIT、驱动模块构建及其编译器/NVRTC 依赖；原生扩展预编译不代表运行期零编译。冷缓存与热缓存均测试，保留确实需要的运行期工具。
- [ ] 审计 `/opt/conda` 与 `/usr/local/cuda` 中重叠库，确定可移除范围；不能仅凭文件名相同就删除。
- [ ] Python 包按实际 loader/运行时需求核对；保留验收要求的同节点 2D→3D→2D 能力，不通过删除必需推理库换体积。
- [ ] 构建后输出压缩/解压体积与逐层差值，建立独立 3D 镜像体积闸门；未测量前不承诺缩到某个数值。

## 3. 验收

固定 torch/CUDA ABI、模型与源码 revision、输入 PNG、采样参数和 GPU。完整原生 import 冒烟、GLB 内嵌 PBR 检查、真实浏览器预览、同节点 2D→3D→2D 切换及异常显存清理均通过后，才能替换已验收镜像。记录冷启动、缓存推理、显存峰值及可见质量差异，并保留旧 digest 供回退。

## 4. 建议实施顺序

先处理 TRELLIS.2 的构建中间文件与最终 runtime 层，完成冷启动/首次 JIT/五样本复测，再将验证过的构建方式用于 Hunyuan。比较压缩下载量、解压体积、节点拉取时间和推理表现；降低镜像体积不等同于缩短模型装配时间，后者单独优化。

## 5. 本轮执行顺序（2026-12-03）

先提交 M4.4 相关文档，固定已验收 digest、体积与 GPU 数据；随后实施 TRELLIS.2 多阶段构建。构建/链接检查与真实 GPU 回归分别记录，候选镜像通过完整验收前继续使用原 digest。Hunyuan 的构建方式在 TRELLIS.2 验证后再迁移。文档提交不等同于隔离验收分支的实现已合并，也不代表正式 Release 已发布。

## 6. 实施记录

- 文档提交：`c362687`（主工作区，仅 M4.4 文档）；隔离瘦身分支 `codex/worker-trellis2-slim` 基于已验收 `19df525`，保留其他模型/界面并发改动。
- 多阶段实现：`afca01d`。devel 阶段通过 `--system-site-packages` venv 复用基础 torch，编译原生扩展；最终使用匹配的 torch 2.6.0 / CUDA 12.4 runtime 基底，只复制 venv 增量、推理 Python 源码、依赖许可和 FlexGEMM autotune 数据库。没有整目录复制 `/opt/conda` 或 CUDA toolkit。
- 最终镜像保留 GCC/libc 头文件供 Triton C driver JIT；通过 [`trellis2-runtime-audit.py`](../worker/deploy/trellis2-runtime-audit.py) 检查 `.pth` 目标、Python/torch ABI、2D/3D 导入及 venv 中全部 ELF 动态链接，真实 GPU 使用 `--gpu` 在独立冷缓存子进程验证首次 JIT/热 kernel。
- 新增独立 3D 体积闸门：发布镜像压缩层总和须至少低于 7,930,971,029 字节基线的 20%，解压体积上限 14 GB（十进制）；这是候选验收条件，尚非实测结果。未发布模式只检查解压口径，报告明确标记。
- 3D 回归 **53/53**、现有镜像基线检查、Python 语法与工作流 YAML 检查通过。[Linux 构建 CI 47041174025](https://github.com/nanxfu/aigc-studio/actions/runs/47041174025) 正在执行；候选标签 `trellis2-slim-sha-afca01d`，不会覆盖已验收标签。

# TRELLIS.2 4B 接入（2026-12-03）

> **状态：512/2K PBR 实机闭环验收通过。** 独立镜像构建/公开发布、RTX 3090 五次实际 PBR、同节点 2D→PBR→2D、五份实际 GLB 浏览器预览与清理均通过。盾牌/雕塑/机器人三题材已复核；UV 接缝和非水密拓扑仍需后处理，保留实验版。TRELLIS.2 使用同一公开包下独立构建的 `trellis2-sha-*` 与 `trellis2-slim-sha-*` 标签，普通 Hunyuan 标签不包含其运行时。

原镜像构建、性能、实际质量、产物哈希与清理证据在 [`TRELLIS2_GPU_VALIDATION_20261203.md`](TRELLIS2_GPU_VALIDATION_20261203.md)。后续多阶段镜像 **3.787 GB / 减少 52.25%** 已通过同配置五次 PBR 与预览复测，当前瘦身版本为 `trellis2-slim-sha-0d830ac`，详见 [`瘦身验收`](WORKER_IMAGE_SLIMMING_VALIDATION_20261203.md)。下文首版性能数字保留原基线口径。

## 1. 首版范围与上游证据

- 主模型为 [`microsoft/TRELLIS.2-4B`](https://huggingface.co/microsoft/TRELLIS.2-4B)，源码固定 [`75fbf0183001ed9876c8dbb35de6b68552ee08bd`](https://github.com/microsoft/TRELLIS.2/tree/75fbf0183001ed9876c8dbb35de6b68552ee08bd)，源码归档 SHA-256 `65729b2e0d6a96b429379e4cf04c67be38880fcca57e4673e94f300854e75389`。主模型 revision 为 `af44b45f2e35a493886929c6d786e563ec68364d`。
- 首版使用 **512 管线、每段 12 步、2K 贴图、`low_vram=True`**，不加载 1024/cascade 相关模型或训练编码器。声明 Linux、24GB+ CUDA GPU、至少 18 GiB 空闲显存；实际验收节点为 Vast RTX 3090、27,146 MiB 主机 RAM、60 GB 磁盘。缓存请求 140.65–146.26s（含 93–107s 装配），纯推理/导出约 29–37s；只代表本轮 512/2K 配置。
- 上游 `pipeline.json` 除主模型外还引用 `microsoft/TRELLIS-image-large` 的稀疏结构解码器和 `facebook/dinov3-vitl16-pretrain-lvd1689m` 图像编码器。首版 **16 个锁定文件共 11,010,790,603 字节（11.01 GB / 10.25 GiB）**，逐文件 SHA-256 与三个仓库 revision 见 [`trellis2-assets.json`](../../../worker/inference/trellis2-assets.json)。
- 官方 DINOv3 仓库为 manual gated，本机已有 HF Token 对 `config.json` 实测 HTTP 403。已选用公开 `camenduru/dinov3-vitl16-pretrain-lvd1689m`，逐文件比对官方 Git blob/LFS SHA：配置、权重与许可文件均一致。权重 SHA-256 `dcb2e45127cccbf1601e5f42fef165eea275c8e5213197e8dcf3f48822718179`；镜像不重命名、不转换权重，也不将不同编码器当作替代品。
- **主模型/源码为 MIT，辅助 DINOv3 权重与 NVIDIA 原生依赖保留各自许可**。工坊许可文案按所选模型显示，避免将整条依赖链宣称为纯 MIT。

## 2. 实现

[`worker/inference/trellis2.py`](../../../worker/inference/trellis2.py) 顺序处理：输入 RGBA 检查 → 原生运行时与显存检查 → 固定仓库/revision 下载并校验 → 从本地六个检查点严格装配 → Shape/Texture 分阶段低显存运行 → `o_voxel.postprocess.to_glb` 按目标面数烘焙 → 共用 `export_geometry` 输出内嵌 PNG 的 GLB → 释放管线、网格和 CUDA 缓存。

加载器直接构造上游 `Trellis2ImageTo3DPipeline`，避免其 `from_pretrained` 内部未固定 revision 的网络回退；不加载上游自动去背模型 `briaai/RMBG-2.0`，输入仍沿用工坊已去背 PNG。透明主体需要至少一个 alpha >204 的像素，防止上游 alpha >0.8 包围盒为空。目标面数、产物大小、二进制传输和版本树复用现有 `mesh3d` 契约。

能力探测使用 `PathFinder` 检查源码与原生扩展位置，不执行包初始化或在 `/health` 加载重库。仅安装完整 TRELLIS.2 原生依赖且 profile 为 `3d-devel` 的节点才上报 `{ id: "trellis2-4b", texture: true }`；Hunyuan 能力位与 TRELLIS.2 各自独立。

Host 对所选模型做明确能力检查，`texture=false` 也不能向不支持的节点错投。会话快照通过现有诊断过滤器公开 `capabilities.mesh3d` 的副本，UI 可以提前禁用不支持的模型；原始能力载荷与凭据不公开。入口标记“实验版”。

## 3. 独立镜像与验收入口

TRELLIS.2 多阶段 runtime 瘦身已完成构建、体积和真实 GPU 复测，见 [`瘦身验收`](WORKER_IMAGE_SLIMMING_VALIDATION_20261203.md)。首次 Triton JIT 的运行期依赖保留并单独验证，原 digest 继续作为回退基线；Hunyuan 迁移见 [`瘦身计划`](../../plans/WORKER_IMAGE_SLIMMING_PLAN.md)。

[`Dockerfile.trellis2`](../../../worker/deploy/Dockerfile.trellis2) 固定 torch 2.6.0 + CUDA 12.4 ABI，devel 阶段独立构建 `CuMesh`、`FlexGEMM`、`o-voxel`、Flash Attention 和 nvdiffrast，新增匹配 runtime 阶段交付。源码/submodule 使用固定 Git commit；主源码同时核验归档 SHA-256，构建结束真实 import 原生扩展。`nvdiffrec` 与 HDR/视频渲染不在当前 GLB 导出路径中，未增加这部分依赖。新 runtime 交付方式的构建/实机结果以瘦身记录为准，不沿用旧镜像的验收结论。

原生构建脚本为 [`build-trellis2.py`](../../../worker/deploy/build-trellis2.py)。通过 [`worker-trellis2-image.yml`](../../../.github/workflows/worker-trellis2-image.yml) 手动触发构建，可选择是否推送实验镜像，避免普通 Worker 改动时自动编译整套 CUDA 依赖。本机没有 Docker，已通过隔离验收分支的 GitHub Actions 完成真实原生编译/发布/检查。原基线镜像为 `ghcr.io/nanxfu/aigc-worker-3d:trellis2-sha-19df525`，固定 digest `sha256:3ab0d6869dacd6f68980b136a4d67152c4ed1f5a4526da8f83b4ffe8e193a72a`，压缩约 7.931 GB。见 [原构建 CI](https://github.com/nanxfu/aigc-studio/actions/runs/46962730365) 与专项实机报告。当前已验收瘦身镜像为 `ghcr.io/nanxfu/aigc-worker-3d:trellis2-slim-sha-0d830ac`，固定 digest `sha256:2815203a4590a9479f748c9d8b034e4cf5d1c8cf296599bff8cef05d45207d46`；压缩 3.787 GB，原 digest 保留回退。

Salad 下复测已验收配置的命令如下（消耗云 GPU 配额，固定镜像 digest；本轮成功实机证据来自 Vast）：

```powershell
node --env-file=.env test/mesh3d-pbr-salad-live.mjs --model trellis2-4b --image ghcr.io/nanxfu/aigc-worker-3d@sha256:2815203a4590a9479f748c9d8b034e4cf5d1c8cf296599bff8cef05d45207d46 --multi-gpu --max-price 0.25 --repeats 3
```

TRELLIS.2 必须显式指定镜像，不会默认套用 Hunyuan 镜像。验收继续要求 SDXL → PBR → SDXL 同节点切换、完整 PNG 像素、GLB/PBR 通道和哈希、真实显存快照、PBR 结束后分配/保留显存 ≤128 MiB，以及删除容器并明确复查不存在。

## 4. 已验证与剩余工作

- Worker 3D 离线 **53 项**通过，包含固定资产、无副作用能力探测、严格本地装配、派生 RoPE 缓存、DINOv3 层命名兼容、拒绝错投、内嵌 PBR 导出及成功/失败 CUDA 清理。健康快照 **25 项**通过。
- Host 3D **17/17**通过，包括 `texture=true/false` 均要求 Worker 明确声明 TRELLIS.2，快照深拷贝及仅公开过滤后的 3D 字段。
- 真实 Chromium 两条浏览器流程通过：Hunyuan 节点禁用 TRELLIS.2 后继续提交 Hunyuan；模拟 TRELLIS.2 节点点击提交 → Host → 二进制 GLB → PBR 通道预览/320px 缩略图 → 2D/3D 切换 → 版本树模型记录，全程零页面异常。该流程使用明确标记的合成 PBR 几何。
- Linux 原生构建、镜像 ABI/能力检查、RTX 3090 实机五次 PBR、2D→PBR→2D 和五份实际模型浏览器验收均通过。PBR 结束分配/保留显存 8/24 MiB，返回 2D 10.01s，实例已删除并确认不存在。
- `npm run build:web`、契约 **15/15**与现有 Worker 镜像基线检查通过。TRELLIS.2 瘦身镜像进一步通过构建/体积、首次 JIT、五次 PBR 与浏览器回归；压缩 **3.787 GB**，缓存请求 **135.12–144.88s**，返回 2D **10.41s**。后续为 Hunyuan 瘦身迁移、装配提速、拓扑/接缝后处理与同条件模型对照，仍保留实验标记。

## 5. 下一步优先级（TRELLIS.2 瘦身已验收）

| 顺序 | 工作 | 依据与验收目标 |
| :--- | :--- | :--- |
| 1 | Hunyuan 多阶段镜像瘦身 | TRELLIS.2 已从 7.931 GB 降至 3.787 GB，并通过同配置实机回归；迁移到原压缩 7.619 GB 的 Hunyuan，独立验证其双扩展、PBR 和显存切换。 |
| 2 | 连续生成的模型装配提速 | 瘦身版缓存请求为 135.12–144.88s，装配 88–102s，扣装配约 28–36s。评估 CPU 内存驻留与有界缓存、装配路径；GPU 任务结束仍须释放，2D 切换和异常清理继续验收。 |
| 3 | 网格/贴图交付后处理 | 已有 UV 接缝、非水密和较多连通片。按用途验证清理碎片、法线、接缝与材质导出，保留原模型和版本关系；GLB 可预览不等于可直接打印/绑定动画。 |
| 4 | 同条件模型/分辨率对照 | 在同一 GPU、同一输入及统一目标面数下比较 Hunyuan 与 TRELLIS.2，再决定是否增加 1024/cascade。当前 512 显存实测不能外推到更高分辨率。 |

TRELLIS.2 实现已在本地默认分支提交 `7b98710`，正式 Release Tag 与默认分支推送仍待完成；当前已发布的是隔离验收分支的提交级镜像，详见实机报告。SPAR3D 为补充低成本快速 PBR 的可选探路，排在上述工作之后。

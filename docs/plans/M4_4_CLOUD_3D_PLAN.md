# M4.4 专项规划：云端 GPU 3D 资产自部署闭环

> **状态（2026-12-03）**：M4.4a-1～a-4、Hunyuan PBR b-0/b-1 与 TRELLIS.2 b-2 的运行闭环均已通过。2mini 完成 RTX 3090/T4 三次几何；工坊真实 UI 点击、GLB 落盘/预览/缩略图与版本关系通过。Hunyuan 2.1 在 RTX 4090 完成 PBR，并在 RTX 3090 通过 2D→PBR→2D（§6.2c/d）；TRELLIS.2 在 RTX 3090 完成三次盾牌、雕塑、机器人共五次 512/2K PBR与同节点返回 2D，见 [`实机验收`](../archive/reports/TRELLIS2_GPU_VALIDATION_20261203.md)。TRELLIS.2 保留实验版：UV 接缝、非水密与碎片需要后处理。TRELLIS.2 瘦身镜像已验收（压缩 3.787 GB，减少 52.25%）。下一步优先 Hunyuan 瘦身迁移和重复装配提速；正式 Release Tag、默认分支推送、更多题材/分辨率对照与可选 SPAR3D 仍待完成。工坊路由与来源语义以 [`SPEC.md §5.30`](../SPEC.md#530-第二十六批交互补充算力与模型作用域分层顶栏收敛创作域工坊3d-云端自治已实施) 为准。
> **后续语义重构（2026-12-06）**：图生 3D 迁入「创作」域、补齐默认自动去背，并砍掉面板内独立 `workshopCloudProvider` 下拉框改为顶栏算力胶囊按模型能力统一路由，详见 [`3D_CREATION_SEMANTICS_REDESIGN.md`](../archive/completed-plans/3D_CREATION_SEMANTICS_REDESIGN.md)（本文件 §4.2 历史入口选型由该规划取代）。
> **上位文档**：[`ROADMAP.md`](../ROADMAP.md)、[`M4_VIDEO_AND_GAME_ASSET_PLAN.md`](M4_VIDEO_AND_GAME_ASSET_PLAN.md)、[`GPU_RUNTIME_BASELINE_PLAN.md`](GPU_RUNTIME_BASELINE_PLAN.md)

> **镜像瘦身补充（2026-12-03）**：TRELLIS.2 多阶段 runtime 镜像已发布并通过同配置五次 PBR/返回 2D/实际预览与清理；压缩 **3.787 GB（减少 52.25%）**、rootfs 导出 **7.553 GB**，冷缓存 Triton JIT 通过。缓存请求 **135.12–144.88s**，返回 2D **10.41s**，见 [`瘦身验收`](../archive/reports/WORKER_IMAGE_SLIMMING_VALIDATION_20261203.md)。下一步镜像任务为 Hunyuan 迁移，装配提速与拓扑后处理继续独立推进。

---

## 1. 目标与明确边界

**后续模型进展（2026-12-03）**：TRELLIS.2 4B 512/2K 实机闭环已通过：独立原生镜像构建/公开发布、RTX 3090 五次 PBR（盾牌×3/雕塑/机器人）、同节点返回 2D、五份实际 GLB 浏览器预览与清理。缓存请求 140.65–146.26s，PBR 结束分配/保留显存 8/24 MiB，返回 2D 10.01s；UV 接缝与非水密拓扑仍需后处理，保留实验版。详见 [`实机验收`](../archive/reports/TRELLIS2_GPU_VALIDATION_20261203.md)。

1. **只走云端 GPU 自部署闭环，暂不接入商业 3D API**：不依赖 Tripo / Meshy / Hunyuan3D 商业托管接口，核心推理运行在自有云端 GPU 后端（Kaggle / Colab / RunPod / Vast.ai / SaladCloud / 私有 Docker Worker）。
2. **本机不做 3D 模型生成，只做 `.glb` 交互预览**：端侧无 CUDA 核显（如 AMD 880M）与轻量本机通过 Three.js 在桌面客户端预览模型、切换线框/材质与导出 `.glb`；拆解贴图 `.zip` 导出留待后续。
3. **不破坏现有 3.16 GB 轻量 2D/视频容器基线**：2D 扩散、LoRA 与工坊（`BiRefNet` / `Marigold` / `Ubisoft CHORD`）继续沿用 `pytorch:2.6.0-cuda12.4-cudnn9-runtime` 镜像；凡强依赖 `nvcc` 现场编译 CUDA 光栅化算子的重型 3D 管线，独立拆出 **`aigc-worker-3d:devel`** 镜像，与现有 `aigc-worker` 隔离发布。

---

## 2. 开源 Image-to-3D 选型调研（2026-11-26，已接入模型更新至 2026-12-03）

2mini、Hunyuan 2.1 和 TRELLIS.2 均已有本项目实机证据；表中未明确标注实测的硬件/速度仍为上游资料或规划估算。TRELLIS.2 实测只覆盖 512/2K 低显存配置，不能外推到 1024/cascade。

3D 生成通常分为 **几何网格 Shape** 与 **多视角纹理/PBR 烘焙 Paint/Texture**。纹理、体素解码和光栅化可引入 CUDA 原生扩展；完整高分辨率配置的上游显存要求较高，但本项目已验收的低显存方案明显更低，应以具体模型/分辨率实测为准。

| 模型 / 仓库 | 许可与门控 | 实查权重规模 | 核心依赖与编译门槛 | 显存与耗时定位 | 产物能力 | 结论定位 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **[`microsoft/TRELLIS.2-4B`](https://huggingface.co/microsoft/TRELLIS.2-4B)** | 主模型/源码 **MIT**；DINOv3 辅助权重与 NVIDIA 依赖另有许可 | **首版必要文件 11.01 GB**（512 模型+辅助编码器/解码器）；历史全阶段权重估算 16.24 GB | 独立 `Dockerfile.trellis2`：CuMesh + FlexGEMM + o-voxel + flash-attn + nvdiffrast，原生扩展预编译；Triton kernel 仍可首次 JIT | **RTX 3090 512/2K 实测**：缓存请求 140.65–146.26s，装配 93–107s，PyTorch 峰值 2,685 MiB；仍声明 24GB+ GPU | 内嵌 albedo/metallicRoughness `.glb` | **b-2 实机运行/材料/基础可视质量闭环通过**；非水密/UV 接缝，保留实验版 |
| **[`tencent/Hunyuan3D-2.1`](https://huggingface.co/tencent/Hunyuan3D-2.1)** | 社区研究/非商用（免登录） | **14.91 GB**（Shape + Paint PBR） | 独立 `Dockerfile.3d`：预编译 custom_rasterizer + mesh_inpaint_processor；项目使用 trimesh，无 bpy/pymeshlab | **RTX 4090 实测**：加载/推理/导出 333.1s、峰值 13,696 MiB；RTX 3090 同节点 2D/PBR 切换通过 | 内嵌 albedo/metallicRoughness `.glb` | **b-0/b-1 24GB PBR 实机闭环通过**，详见 §6.2c/d |
| **[`tencent/Hunyuan3D-2mini`](https://huggingface.co/tencent/Hunyuan3D-2mini)** | 同上（免登录） | **3.82 GB 合并权重 + config**（已含 DiT / conditioner / VAE） | **仅 Shape 无 CUDA 编译**（标准 PyTorch + `trimesh`/等值面提取） | **RTX 3090 实测峰值 4,241 MiB / 缓存约 46s**；**Kaggle Tesla T4 实测峰值 4,242 MiB / 缓存 76.1s**（总墙钟 ~92.7s） | 纯几何白模 `.glb`（若再接贴图仍需 Paint 管线） | **M4.4a 已接入并通过 3090 与 Kaggle T4 双实机三次闭环**（详见 §6） |
| **[`stabilityai/stable-point-aware-3d`](https://huggingface.co/stabilityai/stable-point-aware-3d)（SPAR3D）** | Stability AI Community License（HF `gated: auto`） | **7.33 GB** 单 `model.safetensors` | **轻编译**：`texture_baker`（单 CUDA/C++ 扩展）+ `uv_unwrapper`（纯 C++ 扩展）+ AlphaCLIP | 默认 **10.5 GB**，`SPAR3D_LOW_VRAM=1` 压至 **~7 GB**（T4 16GB 可跑） | 秒级前馈 UV 展开 + 基础 PBR `.glb`（含 delighting / roughness / metallic） | **16GB T4 带贴图轻量候选**（几何精细度弱于 Hunyuan2.1/TRELLIS.2，但速度快、适合 Kaggle/Colab） |
| [`VAST-AI/TripoSG`](https://huggingface.co/VAST-AI/TripoSG) | **MIT**（免登录） | **7.95 GB** | 纯 PyTorch / `diffusers` + `diso` / `trimesh` | **~8 GB** | 仅高保真几何白模（无自带纹理模块） | 备选白模 |
| [`stepfun-ai/Step1X-3D`](https://huggingface.co/stepfun-ai/Step1X-3D) | Apache-2.0（免登录） | 19.64 GB | `pytorch3d` + `kaolin` + `torch-cluster` | **27–29 GB 起步**（32GB+ 推荐） | PBR `.glb` | **暂不纳入**（对 24GB 4090/A5000 过于苛刻） |

---

## 3. 分阶段云端架构路线（M4.4a → M4.4b）

核心原则：**先用低编译门槛方案把「Worker 生成 `.glb` → `/artifact` 二进制传输 → Host 落盘 → 版本树与 Three.js 预览」整条协议闭环跑通，再上线 24GB+ `devel` 旗舰容器**，避免一开始被 5 个 CUDA 扩展编译卡死在第一步。

### 阶段一（M4.4a）：协议与端到端闭环先行（目标 15–16 GB 云 GPU，已在 RTX 3090 验证）

1. **模型切入点**：
   - 已接入 **`Hunyuan3D-2mini`（`turbo` 3.82 GB 合并权重、几何白模）**，无需 CUDA 扩展编译；`SPAR3D`（`7.33 GB`，带纹理 `.glb`）为可选后续探路，不在当前运行时内；
   - 输入必须为干净 RGBA。创作台 3D 面板（2026-12-06 起）默认提交前在本机跑 `rmbg-1.4` 自动去背；源图已是合格透明 RGBA 时直接复用。工坊 `BiRefNet` 去背作品仍可直接选择。
2. **已落地的协议与工程改动（复用现有协议 v2）**：
   - **Worker（[`worker/`](../../worker)）**：
     - [`worker/transport/validator.py`](../../worker/transport/validator.py) 新增远端工坊/生成工具 `tool = "mesh3d"`（与 `pbr` 同构，接收单张预处理参考图）；
     - 新增 `worker/inference/mesh3d.py` 运行推理导出标准 `.glb` 到临时产物目录；
     - 复现工坊内存守则：几何/贴图阶段严格顺序释放模型并 `gc.collect()` + `torch.cuda.empty_cache()`，防止连续出 2D/3D 爆内存；
     - 复用 [`worker/transport/http_server.py`](../../worker/transport/http_server.py) 的 `GET /artifact?id=&index=` 与 `media_type="model/gltf-binary"` 二进制传输。runner 直接交付原始字节，旧 Host 的 inline 模式兼容 `glb_b64`，不走图片 `image_b64`。
   - **Host（[`server/`](../../server)）**：
     - [`shared/contract.js`](../../shared/contract.js) 使用专门的 `MESH3D` 参数边界与 `limits.mesh3d`：3D 是任务不是通道，不登记进 `WORKSHOP.tools`，也不写 `meta.channels[]`；
     - [`server/output.js`](../../server/output.js) 的 `saveJobOutput` 支持 `mediaType === 'mesh3d'`：落盘前校验 GLB，将二进制写入 **`01.glb`**，在 `meta.json` 写 `mediaType: 'mesh3d'`。首次预览写回 `preview.png`，供作品库/胶片条静态展示；
     - `GET /api/file` 对 `.glb` 返回 `model/gltf-binary` 并支持 Range；创作来源只作路由上下文，实际执行节点由 Host 按 `tool` 能力自动解析，见 SPEC §5.30。
   - **前端（[`web/`](../../web)）**：
     - **`three@0.180.0`** 按需懒加载（`GLTFLoader` + `OrbitControls` + 轻量环境光/方向光，仅打开 3D 产物时动态 `import()`）；
     - 新增 **`web/studio/stage/Mesh3DViewer.jsx`**：支持鼠标旋转缩放、线框切换（Wireframe）、法线着色切换、自动居中归一化尺寸、底部保留一键导出 `.glb`（后续可扩展导出 `.zip` 拆解贴图包）；
     - **胶片条 / 版本树兼容**：利用现有 `rootImage` 追溯链路，将「2D 道具概念图 → 去背 RGBA → `.glb` 3D 模型」完整串在同一棵作品版本树下（`lineage.js` 新增 `mesh3d` 图标/类型，胶片条缩略图优先展示 `preview.png` 渲染预览图或 3D 角标）。

### 阶段二（M4.4b）：PBR 自部署容器（b-0/b-1/b-2 已验收，24GB+ 云 GPU）

已按模型拆分并通过实机验收；以下保留架构边界，当前发布方式以部署说明和固定 digest 为准：
1. **独立镜像定义**：Hunyuan 使用 `worker/deploy/Dockerfile.3d`，TRELLIS.2 使用 `Dockerfile.trellis2`。当前交付为各自提交级标签/digest，正式版本及 `:devel` 别名仍待 Release Tag 收口：
   - 基础镜像切换为 **`pytorch/pytorch:2.6.0-cuda12.4-cudnn9-devel`**（含 `nvcc` 完整工具链，仅在 GitHub Actions 按 3D Tag/手动触发构建，不影响现有 3.16 GB 2D 镜像）；
   - Hunyuan 镜像预编译并锁定 **`custom_rasterizer` + `mesh_inpaint_processor`**；TRELLIS.2 原生扩展独立构建。容器不现场编译这些扩展，但 Triton 的首次 kernel JIT 及其依赖仍须验证；
   - 通过 `/health` 扩展 `capabilities: ["image", "workshop", "mesh3d"]`（或 `worker_profile: "3d-devel"`），使 Host 能明确识别当前连上的云端 GPU 节点是否支持完整 3D PBR 模型，**在 15GB/runtime 节点上提前拦截不支持的重型 3D 模型**而不是等跑一半报错。
2. **旗舰模型接入优先级**：
   - **第一主力：`Hunyuan3D-2.1`**：已在单卡 24 GB 验证分段卸载策略（Stage 1 Shape 加载 → 导出白模 → 卸载 Shape & 清显存 → Stage 2 `hy3dpaint` 生成多视角 PBR 贴图 → 烘焙导出带 PBR 材质的 `.glb`）；若接入 Kaggle 2×T4，还可验证 `device_shape=cuda:0` + `device_paint=cuda:1` 双卡分配方案；
   - **第二运行时：`TRELLIS.2-4B`**：使用独立 `Dockerfile.trellis2` 和专用标签，512/2K 实机闭环已通过。主模型/源码为 MIT，DINOv3 等辅助依赖保留独立许可；现阶段保留实验版与拓扑后处理边界。

---

## 4. 已收敛的关键取舍（历史调研）

以下分叉已按路线图建议收敛：2mini 几何白模、创作台 3D 模式 + 动作坞入口、单张透明物体图。保留原始选型依据：

1. **M4.4a 探路第一模型的选择**：
   - 选 **`Hunyuan3D-2mini`（Shape-only 白模）** 优先，还是直接上 **`SPAR3D`（含基础贴图，但需先解决 HF gated 与 `texture_baker` 在 Kaggle T4 的现场编译测试）**？
   - *建议*：用 **`Hunyuan3D-2mini`**（免登录、免编译 CUDA 扩展）在 1–2 天内先把 `/artifact → 01.glb → Three.js Mesh3DViewer` 全闭环彻底跑稳；紧接着就能在已有基础设施上平滑插入 `SPAR3D` 和 `Dockerfile.3d`（`Hunyuan3D-2.1` / `TRELLIS.2`），风险最低。
2. **3D 在 UI 中的入口位置**（*已由 [`3D_CREATION_SEMANTICS_REDESIGN.md`](../archive/completed-plans/3D_CREATION_SEMANTICS_REDESIGN.md) 修订并实施：2026-12-06 起位于「创作 → 3D」，工坊不再保留 3D 工具，面板内独立云端通道下拉框已移除*）：
   - 作为独立工坊工具第 7 项（`工坊 → 生成 3D`，直接对当前去背图/道具图出 `.glb`，沿用工坊「一图一任务 + 版本树」心智），还是放在顶部 `[创作 | 工坊 | 作品库]` 的模型卡 `3D` Tab 里？
   - *定案*：**Image-to-3D 属于生成新模态资产**：入口放在**「创作 → 3D」+ Stage 动作坞原地切态**，左栏默认自动去背；「工坊」回归 2D 后处理与资产拆解。
3. **2D → 3D 的多视角协作**：
   - 现有 `spritesheet-2x2` LoRA 后续优化后可作为辅助，但 `Hunyuan3D-2mini / 2.1` 与 `TRELLIS.2` 本身针对**单张透明背景正视/斜45°孤立道具图**效果最佳，默认流程应优先喂入**去背后的单物体 RGBA 图**。

## 5. 已实现范围与离线 / 浏览器验证（2026-11-28）

### 实现范围

- **a-2 已接入，RTX 3090 与 Kaggle Tesla T4 ×2 三次实测通过（见 §6）**：[`worker/inference/mesh3d.py`](../../worker/inference/mesh3d.py) 使用固定源码提交 `f8db63096c8282cb27354314d896feba5ba6ff8a`，源码归档与权重逐文件 SHA-256 见 [`mesh3d-assets.json`](../../worker/inference/mesh3d-assets.json)。权重 revision 为 `f90a0f7df7d5e6f71109cf333f6a95a0ae3194a6`，通过 `hf_hub_download` 固定下载后从本地配置/权重装配，避免上游 `from_pretrained` 内部忽略 revision。safetensors 头部已核实同时包含 `conditioner / model / vae`，因此本实现只需要 **3,822,584,202 字节（3.82 GB）单权重 + config**，无需另拉 0.41 GB VAE；调研阶段的 4.23 GB 估算已更正。
- 扩散旧管线先卸载，源图 RGBA 完整保留并检查真实 Alpha 内容，空透明/全不透明均拒绝。5 步 turbo、256 marching cubes、目标面数简化、GLB 上限 30 MiB、执行期至少 6 GiB 空闲显存。任务结束及失败均关闭源图、释放管线并清 CUDA 缓存。单独的 `mesh3d-models/<revision>/` 缓存按 LRU 限额 30 GiB，仅清理自身 revision 目录，不影响其他模型与预挂载目录。
- **a-3 代码与浏览器验收完成**：Three.js / GLTFLoader / OrbitControls 懒加载独立 chunk（约 594 kB，gzip 151 kB）。真实 GLB 加载、居中缩放、鼠标与方向键/加减键、材质/线框/法线、复位、导出、上下文丢失重试与离开 dispose。单例交互上下文；静态列表使用 `preview.png` 或立方体占位 + `3D` 标记。
- `POST /api/mesh3d/preview` 仅接受当前工作区已登记且通过 GLB 校验的作品，验证 PNG 尺寸、分块 CRC、压缩像素长度后原子写入 320×320 PNG；历史读取透传 `previewUrl`。源图/越界路径/假 PNG 不可写。GLB 外部资源拒绝，网格与材质资源必须内嵌。
- **a-4 客户端入口、Host 提交与真实 UI 点击验收已完成（2026-12-02）**：工坊末端和舞台动作坞接入独立 `mesh3d` 任务。表单显示模型选择、面数、许可和耗时；校验透明内容与最小尺寸、输入缩至 1024 并保留 `reference.sourcePath`。新增 [`tools/preview/verify-mesh3d-ui.mjs`](../../tools/preview/verify-mesh3d-ui.mjs)，启动真实 standalone Host 与协议级 mock Worker，在真实 Chromium 中走通「舞台动作坞快捷入口 → 工坊 3D 表单选模型/改面数真实点击提交 → `/artifact` GLB 落盘 → `Mesh3DViewer` PBR 通道（反照率/粗糙度/金属度）与线框/法线/复位 → 320×320 PNG 写回 → 3D↔2D 切换零报错」。
- **b-1 旗舰 PBR 工程闭环（`Hunyuan3D-2.1`，离线/浏览器及 Salad RTX 4090 24GB 实机验证通过，2026-12-02）**：
  - 契约与 Host：`shared/contract.js` 新增 `hunyuan3d-2.1`（`texture: true`, `requiresProfile: '3d-devel'`, `minVramGb: 24`）并将 `maxOutputBytes` 提升至 48 MiB；`server/mesh3d.js` 与 `server/output.js` 解析并白名单持久化 `pbrChannels[]`；
  - Worker 与容器：`worker/observability/capabilities.py` 通过 `find_spec` 同时诚实探测 `custom_rasterizer` 与 `mesh_inpaint_processor`，仅在 `3d-devel` 且双扩展可用时上报 `mesh3d.pbr: true`；`worker/inference/mesh3d-assets.json` 已锁定 `tencent/Hunyuan3D-2.1@0b94677654c57bb9a6b6845cd7b704ccf551d327`（25 个权重文件逐文件 SHA-256）及源码归档 `82920d643c0dc2f7bfd7255f45f62d386edfe60c`（`sourceSha256: c26df80198...`）；`worker/inference/mesh3d.py` 对齐上游真实接口：`prepare_pbr_runtime` 校验源码归档，Stage 1 `Hunyuan3DDiTFlowMatchingPipeline.from_pretrained(root, subfolder=...)` 含 Transformers 5 DINOv2 严格键兼容 → 卸载清显存 → Stage 2 `Hunyuan3DPaintConfig` + `Hunyuan3DPaintPipeline`（离线 `snapshot_download` 复用本地校验目录、`use_remesh=False, save_glb=False` 绕过 `bpy`/`pymeshlab`、缺失 `realesrgan` 时回退 PIL Lanczos、`pack_pbr_obj_to_glb` 用纯 `trimesh` 打包二进制内嵌 PBR `.glb`）→ 卸载清显存；`worker/requirements-gpu-3d.txt`、`worker/deploy/Dockerfile.3d` 与 `.github/workflows/worker-3d-image.yml` 已接入 CI 校验拉取源码并开启 `BUILD_3D_OPS=1` 预编译 `custom_rasterizer` + `mesh_inpaint_processor`；24GB 实机完整 Stage 1/2 PBR 推理已在 Salad RTX 4090 通过（§6.2c）；此前 Colab L4/A100/G4 探针因 503 无库存未取得证据；
  - 前端：`Mesh3DAction.jsx` 新增 3D 模型选择与 `3d-devel` 能力门禁提示；`mesh3d-renderer.js` 与 `Mesh3DViewer.jsx` 支持 PBR 贴图探测及「反照率 / 粗糙度 / 金属度」通道拆解查看（白模保持精简工具栏，离开完整释放临时材质）。

### 验证记录与剩余门槛

- `test/host-mesh3d.mjs` **15/15**：binary/inline、截断拒绝、路径/来源门控、Range、版本关系、预览写回与旧 Worker 能力拦截。
- Worker 3D 专项 **38 项**：RGBA 调度、异常清理、原始字节交付、固定资产/损坏哈希、LRU 边界、真实 trimesh 简化导出再读取、DINOv2 权重兼容与 headless 导入。全量 Worker **683 项**通过；此处为离线回归，真实 GPU 证据另见 §6。
- 历史记录：该轮 `npm test` 全量 **86/86 步**、契约 **15/15**与 `npm run build` 通过。2026-11-29 当前工作区收口后，全量 `npm test` **88/88 步**、`npm run build:web`、`host-mesh3d` **15/15**、`host-local-pbr` **18/18** 与会话恢复 **88 项**通过。
- 真实 Chrome：GLB 可见几何像素、显示模式、键盘操作、复位、导出、WebGL 丢失重载、去背图入口、320×320 PNG 编码验证；1440×900 / 1024×720、浅深色与 390px 工坊截图。独立界面复核的许可遮挡及触控尺寸两项均修复；窄屏按钮/面数选择框实测 44px。预览用 torus 是明确标记的合成几何，**不是模型生成样本**。
- [`test/mesh3d-live.mjs`](../../test/mesh3d-live.mjs) 为可重复 T4 验收入口，默认复用已有 BiRefNet 透明盾牌，连续生成 3 次，二进制下载、SHA/GLB 校验、记录每次耗时与显存，并在 finally 关闭实例。执行 `node test/mesh3d-live.mjs [透明PNG路径]` 消耗 Kaggle 免费 GPU 配额。首次排队 20 分钟超时、未开始生成；后续真实 T4 失败、兼容修复与 3090 成功记录见 §6。
- **当前验收范围（2026-12-03）**：2mini 几何、Hunyuan PBR、TRELLIS.2 512/2K PBR、真实工坊 UI/实际 GLB 预览和两种 PBR 运行时的同节点显存切换均通过。TRELLIS.2 三题材有基本可视质量证据，非生产拓扑承诺。TRELLIS.2 瘦身镜像已完成独立体积与实机回归（缓存 135.12–144.88s、返回 2D 10.41s）。下一步为 Hunyuan 瘦身迁移、装配提速、网格/接缝后处理；正式 Tag、默认分支推送、更多题材/高分辨率对照与 SPAR3D 另行推进。

## 6. 真实 GPU 验收与兼容修复（2026-11-28 / 2026-12-02 / 2026-12-03）

**结论：RTX 3090 与 Kaggle Tesla T4 ×2 均已通过连续三次生成与产物闭环（全部门槛通过）。** 两轮均使用同一张 768×768 BiRefNet 透明盾牌、同一个 `seed=0`，验证稳定性、显存回收与确定性，不代表多题材质量评测。

### 6.1 真实失败与修复

1. **Kaggle 首轮到达真实 T4，权重载入失败**：请求的 accelerator 是 `NvidiaTeslaP100`，但 `/health.hardware` 实际为 **Tesla T4 ×2 / 14,911 MiB / torch 2.11.0+cu130 / Transformers 5.24.1**。DINOv2 的旧 checkpoint 使用 `attention.attention.query/key/value`、`attention.output.dense` 与融合 `mlp.weights_in/out`，Transformers 5 目标模型改为 `q_proj/k_proj/v_proj/o_proj` 与 `gate_proj/up_proj/down_proj`。报告和错误栈见 [`Kaggle 失败报告`](../bench-results/mesh3d-live/2026-11-28T06-27-50-652Z/report.json)。
2. **严格兼容装配**：新增 `conditioner_state_for`，仅在实际目标参数存在时重命名，融合 SwiGLU 权重/偏置沿输出维等分；保留 `strict=True`，不忽略缺失/多余参数。通过真实 Transformers **4.57.6 → 5.23.0** 小型 DINOv2（两层、含 SwiGLU）同输入前向对照，最大绝对误差 **0.0**。不修改进程内 Transformers 全局行为，也不降级 2D 推理栈。
3. **Headless runtime 入口失败**：在 `pytorch/pytorch:2.6.0-cuda12.4-cudnn9-runtime` 上，上游 `shapegen/__init__.py` 会额外导入无需使用的 PyMeshLab postprocessor，触发 `libGL.so.1` 缺失。修复为只登记包搜索路径、直接导入原始 `pipelines/models`，不执行该聚合入口；几何简化与导出继续走 trimesh / fast-simplification。**不安装 PyMeshLab、libGL 或任何 CUDA 扩展**，runtime 镜像依赖基线不变。失败证据见验收目录 `setup.log`，修复后执行见 `retry.log`。
4. **验收脚本强化**：[`test/mesh3d-live.mjs`](../../test/mesh3d-live.mjs) 增加请求 accelerator/排队时限、实际硬件、阶段变化、活跃任务、性能门槛与主动删除后的复查；以 `hunyuan3d-2mini` 启动避免预加载无关 SDXL。修复后两轮 Kaggle 分别等待 **15 分钟 / 10 分钟**超时，均已删除 Kernel 并确认 `missing=true`。不得把 3090 数据换算成 T4 实测。

### 6.2 RTX 3090 三次结果

节点 `62981598`（单 RTX 3090 / 24,124 MiB，Vast），Python 3.11.11、torch 2.6.0+cu124、diffusers 0.43.0、Transformers 5.23.0、PEFT 0.21.3。调用真实 `worker_server` 的 `POST /generate` → `GET /job` → `GET /artifact`，下载后逐文件 SHA-256 与 Host GLB 校验均通过。

| 轮次 | 完整请求（含准备/校验/收尾） | 模型加载 | 模型加载+推理+导出 | 推理+导出 | 峰值分配显存 | 结束后分配显存 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1，首次权重下载 | 121.56s | 28.52s | 43.20s | 14.69s | 4,241 MiB | 8 MiB |
| 2，缓存已有 | 46.26s | 22.89s | 37.23s | 14.34s | 4,241 MiB | 8 MiB |
| 3，缓存已有 | 46.27s | 22.49s | 36.71s | 14.21s | 4,241 MiB | 8 MiB |

每张 **20,000 顶点 / 40,000 三角面 / 961,092 字节**，无贴图；三次 SHA-256 完全相同：`13068b7235f49bb93a46e1454fc8506848a924d81e47261498c28942247c3af2`。三次均无 OOM，峰值及结束后显存没有递增。冷请求 121.56s 包含现场准备与 3.82 GB 权重下载；不能用其中的 43.20s 宣称冷启动总时长。

### 6.2b Kaggle Tesla T4 ×2 三次结果（2026-12-02，验收通过）

Kernel `mogudd/imagen-80a5e7cb`（请求 `NvidiaTeslaP100`，实际分配 **Tesla T4 ×2 / 14,911 MiB**），Python 3.13.16、torch 2.11.0+cu130、diffusers 0.43.0、Transformers **5.24.1**、PEFT 0.22.0。`/health.capabilities.mesh3d` 诚实上报 `{ geometry: true, pbr: false }`。

| 轮次 | 总墙钟（含请求/下载/校验） | 模型加载 | 加载+推理+导出 | 峰值分配显存 | 结束后分配显存 | 全部 5 项门槛 |
| :--- | ---: | ---: | ---: | ---: | ---: | :---: |
| 1，首次权重下载 | 131.64s | 35.64s | 90.05s | 4,242 MiB | 9 MiB | PASS |
| 2，缓存已有 | 92.64s | 26.66s | 76.09s | 4,242 MiB | 9 MiB | PASS |
| 3，缓存已有 | 92.84s | 26.65s | 76.27s | 4,242 MiB | 9 MiB | PASS |

每张 **20,002 顶点 / 40,000 三角面 / 961,140 字节**，`pbrChannels: []`；三次 SHA-256 完全一致：`bf75c143c164e91397b030db224986ffa013756fec5683b87629af1da0da76ee`。连续三次无 OOM，峰值及结束后显存零增长；结束后 Kernel 已自动删除并确认 `absent`（报告见本地 `bench-results/mesh3d-live/2026-12-01T17-15-46-796Z/report.json`）。

### 6.2c SaladCloud RTX 4090 24GB `Hunyuan3D-2.1` 完整 PBR 实机验收（2026-12-02，验收通过）

通过 GitHub Actions `worker-3d-image` 构建并发布的预编译镜像 `ghcr.io/nanxfu/aigc-worker-3d:sha-5772b40`（`BUILD_3D_OPS=1`，预编译 `custom_rasterizer` + `mesh_inpaint_processor`，无 `bpy` / `pymeshlab` / `pytorch_lightning`），在 SaladCloud 多卡池（`medium`）调度至 **NVIDIA GeForce RTX 4090（24,563 MiB, CUDA 12.4）** 执行 [`test/mesh3d-pbr-salad-live.mjs`](../../test/mesh3d-pbr-salad-live.mjs)（`--multi-gpu --skip-2d-switch`），输入同一张 768×768 BiRefNet 透明盾牌：

- `/health` 实机上报：`worker_profile: "3d-devel"`，`capabilities.mesh3d: { geometry: true, pbr: true, models: [hunyuan3d-2mini, hunyuan3d-2.1] }`；
- **完整两段式 PBR 推理（Stage 1 Shape 30 步 → 卸载清显存 → Stage 2 `hy3dpaint` 6 视角 PBR 烘焙 → 纯 `trimesh` 打包内嵌 `.glb` → 卸载清显存）**：
  - 首次含 14.91 GB 权重与 147 MiB 源码下载+SHA-256 校验总墙钟：**744.13s**；
  - 模型加载+推理+烘焙+导出：**333.08s**（Stage 1 Shape 加载 **154.74s** / 总计 **171.73s**；Stage 2 Paint PBR **159.24s**）；
  - **峰值分配显存：`13,696 MiB`（13.4 GiB，远低于 24 GiB 上限，零 OOM）**；
  - **任务结束后显存：`8 MiB`（reserved `40 MiB`）**；
- **真实 PBR `.glb` 产物与浏览器验收**：
  - 文件体积 **8,033,428 字节（7.66 MiB）**，**28,454 顶点 / 40,000 三角面 / 1 材质**；
  - SHA-256：`401dc4fe18c3db68a45b594fefc526489589ffd7ebea6b15b824e0cee687cc38`；
  - Host `inspectGlb` 校验通过：`hasTexture: true`，`pbrChannels: ["albedo", "metallicRoughness"]`，纯二进制内嵌零外部 URI；
  - 经 `saveJobOutput` + 真实 Chromium `Mesh3DViewer`（[`tools/preview/render-mesh3d-previews.mjs`](../../tools/preview/render-mesh3d-previews.mjs)）成功渲染材质/线框/法线预览图（产物与报告位于本地 `bench-results/mesh3d-pbr-salad/2026-12-02T14-56-46-093Z/`）；
- **清理复查**：容器组 `aigc-studio-3d-88c1d1d8` 已自动删除且二次核实 `confirmedAbsent: true, ownLeftover: false`。

### 6.2d SaladCloud RTX 3090 同节点 2D → PBR → 2D 显存切换（2026-12-03，通过）

使用同一预编译镜像 `ghcr.io/nanxfu/aigc-worker-3d:sha-5772b40`、单个容器组与同一张透明盾牌，执行 [`test/mesh3d-pbr-salad-live.mjs`](../../test/mesh3d-pbr-salad-live.mjs)（`--multi-gpu --max-price 0.25`，不跳过 2D）。实际硬件为 **NVIDIA GeForce RTX 3090（24,575 MiB，CUDA 12.4）**，主机内存 20 GiB、临时盘 50 GiB。

| 顺序 | 任务与产物 | 请求墙钟 | 模型加载 / 推理 | 结束分配 / 保留显存 | 分配显存峰值 |
| :--- | :--- | ---: | :--- | :--- | ---: |
| 1 | SDXL-Lightning 4 步，1024×1024 RGB PNG，1,208,361 字节 | 98.23s | 加载 94.0s / 推理 1.98s | 6,999 / 12,296 MiB | 11,257 MiB |
| 2 | Hunyuan3D-2.1 完整 PBR，40,000 面、1 材质、7,033,312 字节 GLB | 375.11s | 加载+推理+导出 162.604s；Shape 54.265s / Paint 104.314s；Shape 加载 22.294s | **8 / 20 MiB** | **13,693 MiB** |
| 3 | 恢复 SDXL-Lightning 4 步，1024×1024 RGB PNG，935,056 字节 | **8.56s** | 重新加载 6.4s / 推理 1.25s | 6,999 / 12,296 MiB | 11,257 MiB |

- 三份二进制产物均校验 MIME、声明字节数与 SHA-256；两张 PNG 实际解码出完整 1024×1024 像素。PBR GLB 经 Host `inspectGlb` 验证内嵌 `albedo` 与 `metallicRoughness`，无外部资源。
- PBR GLB SHA-256：`ddcb16086573ee1c12073a0cea17e0df1ea036c14281b0442b96e6e129d55395`。网格 **22,869 顶点 / 40,000 三角面 / 1 材质**。本轮 GPU/纹理结果与此前 4090 样本不同，不宣称跨硬件逐字节确定性。
- 显存断言要求每阶段真实快照、峰值不超过实机容量，且 PBR 结束后 `allocated_mb` / `reserved_mb` 均 ≤128 MiB。实测为 8 / 20 MiB，随后同节点重新加载 2D 无 OOM，`acceptance: "pass"`。
- 新产物经真实 Chromium `Mesh3DViewer` 验证材质、反照率、粗糙度、金属度、线框与法线六种模式；逐模式断言存在可见网格像素、按钮选中状态正确，320×320 PNG 写回 HTTP 200，零 `pageerror`。
- 容器组 `aigc-studio-3d-fc4f35fa` 自动删除并复查 `confirmedAbsent: true, ownLeftover: false`。运行态墙钟 517.8s，按池内最高挂牌价 $0.197/小时估算 **$0.02834**，非实际账单且不含提供商可能计费的部署阶段。
- 原始报告、GLB、2D 图片与六模式截图位于本机 `bench-results/mesh3d-pbr-salad/2026-12-02T15-51-56-579Z/`（`report.json`、`browser-qa.json`、`preview-*.png`）；浏览器检查脚本为本机 `.tmp/m44-browser-qa.mjs`。这些本机验收文件按仓库约定忽略。
- 本轮离线回归：Host 3D **16/16**、Salad **11/11**、Worker 3D **43 项**、验收断言与清理测试 **8/8**、契约 **15/15**。断言/清理测试已加入 `npm test` 的 Host 组，免费离线回归不创建云实例。

### 6.3 产物检查与限制

- 三份 GLB 均通过 trimesh 读取：顶点/法线全有限，法线长度约 1，面朝向一致，单一连通体。**非水密网格（`watertight=false`）**；盾牌可辨识，轮廓、铆钉及主体纹饰可见，但没有证明可直接用于 3D 打印，也没有纹理、UV/PBR、拓扑重建或多题材质量承诺。
- 实际三份模型依次经过 Host `saveJobOutput` → `/api/file` → `Mesh3DViewer` → 材质/线框/法线 → `POST /api/mesh3d/preview`。浏览器无 pageerror，三次预览写回均 **HTTP 200**，历史返回有效 `previewUrl`、PNG 为 320×320。结果见 [`browser-qa.json`](../bench-results/mesh3d-live/vast-62981598/outputs/browser-qa.json)，真实预览截图同目录 `01-preview.png` / `01-normals.png` / `01-wireframe.png`；这些是实际模型结果，不是先前的合成 torus。
- 固定模型 GPU 路径、T4/3090 连续几何生成、真实工坊点击与预编译 24GB PBR 产物预览均已取得证据。同节点 2D→3D→2D 混合切换也已通过（§6.2d）；不同题材质量仍待验证，正式镜像 Tag 属后续发布项。

### 6.4 证据、成本与清理

下列 `bench-results/` 原始报告、GLB、截图与 `scripts/` 检查脚本均指本机验收目录，按仓库约定被 Git 忽略，不随提交分发。本节保留硬件、版本、指标、产物哈希、限制与清理结论作为可追溯的仓库记录。

- 汇总：[`summary.json`](../bench-results/mesh3d-live/vast-62981598/summary.json)；逐任务原始结果：[`outputs/report.json`](../bench-results/mesh3d-live/vast-62981598/outputs/report.json)；几何检查：[`geometry-qa.json`](../bench-results/mesh3d-live/vast-62981598/outputs/geometry-qa.json)；真实 GLB 与截图位于同目录；运行/检查脚本保留于 `scripts/`。
- GPU 兼容修复后回归：Worker **683 项**通过、3D 专项 **38 项**，Host 3D **15/15**；全量应用与浏览器验证见 §5。
- 节点挂牌 **$0.193148/小时**，上下行流量单价均 **$0/GB**；从创建至销毁约 990 秒，按挂牌价估算 **$0.0531**，非账单实付值。节点已 destroy，账户列表确认 `absent=true`；见 [`cleanup.json`](../bench-results/mesh3d-live/vast-62981598/cleanup.json)。Kaggle 本轮测试 Kernel 也全部清理，未保留计费实例。

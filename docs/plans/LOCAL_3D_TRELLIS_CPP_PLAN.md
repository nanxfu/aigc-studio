# 本机 GGML 3D 轨：`trellis.cpp` + `trellis2-gguf` 接入方案

> **状态**：暂缓（Phase 3 设计归档；Phase 1–2 已于 2026-12-10 落地，当前先转向其他任务，待排期回归后再进编码）。
> **前置阅读**：`server/local-gpu/runtime.js`（sd-server 生命周期）、`server/local-gpu/assets.js`（按文件精确下载 + SHA-256）、`shared/local-models.js`（量化分档与显存预算）、`docs/plans/M4_4_CLOUD_3D_PLAN.md`。

## 1. 目标与边界

把「本机零 Python 的图生 3D」做成与现有多模态创作同构的一条通道：

- **目标**：本机有 NVIDIA 卡时，不连云端也能从去背后的源图抽出 `.glb`，并尽量在本机完成重拓扑与 PBR 贴图重烘焙。
- **复用而非重写**：进程托管、闲置回收、低优先级、显存预算、按文件精确下载与校验全部沿用 `local-gpu` 的既有机制，不新造第二套运行时。
- **不做的**：不引入 Python 运行时；不做文生 3D；不下载整仓权重。
- **风险前提**：`pwilkin/trellis.cpp` 与 `ilintar/trellis2-gguf` 均为社区项目，版本与 CLI 会漂移。本文档所有命令行都标为「需在锁定 revision 上复核」，不能当作永久契约。

## 2. 组件选型

| 组件 | 角色 | 关键事实（需二次核实） |
| --- | --- | --- |
| `pwilkin/trellis.cpp` | 常驻 HTTP 服务，跑 TRELLIS.2 图生 3D | CUDA + Vulkan 后端、零 Python 运行时；需确认其 HTTP 契约（端口、`/health`、推理接口字段） |
| `ilintar/trellis2-gguf` | 量化权重仓库 | 按 `q4` / `q8` / `fp16` 分套；**必须按显存精确拉取单套**，严禁 `snapshot_download` 整仓 |
| 现有 `server/local-gpu/*` | 宿主侧进程与资产层 | `runtime.js` 已有 spawn / 健康探测 / 闲置回收；`assets.js` 已有逐文件 SHA-256 与下载回执 |

## 3. 生命周期（复用 sd-server 模式）

`trellis-server` 与 `sd-server` 同构，放在 `server/local-gpu/` 下作为第二个托管进程：

1. **按需启动**：首个本机 3D 任务到达时才 spawn；启动前先做显存预算（见 §4）。
2. **健康握手**：轮询其 `/health`（或等价健康端点）拿到 `ready`；超时即失败并回退云端，不阻塞队列。
3. **常驻与回收**：沿用 `idleTimeoutSec` 语义（现为 60–3600 s，默认 300 s），闲置到期结束整个进程树。
4. **低优先级**：同 `sd-server`，`BelowNormal` 启动，避免桌面卡顿。
5. **单实例**：同一时刻只允许一个 `trellis-server` 进程；端口从配置读取，冲突即报错而不是静默换端口。

## 4. 显存预算与量化分档

沿用 `shared/local-models.js` 的「量化档 → 显存下限」结构，为 3D 单独加一组：

| 档位 | 权重形态 | 目标显存下限 | 适用 |
| --- | --- | --- | --- |
| `q4` | 4-bit GGUF 单套 | 8 GB | 消费级 3060 / 4060 |
| `q8` | 8-bit GGUF 单套 | 12 GB | 4070 / 3080 |
| `fp16` | 半精度单套 | 20 GB+ | 3090 / 4090 |

启动前流程：

1. 读本机可用显存（`nvidia-smi` 或现有 probe）。
2. 按上表选「放得下的最高档」；全部放不下则**不启动本机**，回退云端 Worker。
3. 把实际选中的档位写进任务元数据（`execution.runtime`），产物 meta 可追溯。

## 5. 按文件精确下载（禁止整仓）

`trellis2-gguf` 一个量化档通常对应若干 `.gguf` 分片 + 配置 + tokenizer。落地规则：

1. 每个档位在仓库里维护一份**逐文件清单**（`path` / `bytes` / `sha256`），与 `mesh3d-assets.json` 同形。
2. 下载只按清单逐文件拉取，落到 `<cache>/trellis2-gguf/<revision>/<tier>/`。
3. 每个文件下载后立即校验 SHA-256；不匹配就删除并报错，不保留半套权重。
4. 缓存按「修订目录」做 LRU，只清理本轨道自己的目录，不碰 sd-server 的模型缓存。
5. 清单在首次接入时**现场锁定**：拉取远端文件列表 → 记录 size 与 sha256 → 写进仓库；此后只认这份快照。

## 6. 与现有 3D 链路的关系

本机轨是云端 `mesh3d` 的**同位替代**，不是新工具：

- 请求形状不变：仍是 `tool: 'mesh3d'` + 源图 + `mesh3d: { model, seed, resolution }`；
- 路由判定：顶栏算力选 `local-gpu` 且本机 `trellis-server` 可用 → 走本机；否则按现有策略借用云端；
- 产物落盘：仍走 `saveJobOutput` 的 `mediaType: 'mesh3d'` 分支，版本树、Viewer、交付面板零改动；
- 失败语义：本机启动/推理失败时，按 `load_failed` 报错并给出「切换云端」的下一步，不静默换后端重跑（那会让用户以为本机成功了）。

## 7. 内置重拓扑与 PBR 重烘焙评估

`trellis.cpp` 声称内置 `--retopo` 与 `--retopo-dual-pbr`。评估路径：

1. **先验能力**：在锁定 revision 上跑一份 30k 面白模，比较「无 retopo」与「`--retopo`」的三角面数、流形性、UV 覆盖率。
2. **与现有后处理对照**：用 `worker/mesh_postprocess.py` 的保 UV 减面做基线；若 `--retopo-dual-pbr` 在 UV 接缝与贴图对齐上不劣于基线，则本机交付可直接用它，省掉一次 PyMeshLab 往返。
3. **不达标就只做几何**：若 retopo 会破 UV 或产生非流形，则本机轨只出白模，PBR 仍交给 Viewer 的「生成 PBR 贴图」（云端 Paint 段）或本机后处理。
4. **判定门槛**：面数落进目标档 ±5%、无非流形边、UV 覆盖 ≥ 95%、贴图接缝无明显拉伸。任一项不达标即判「不采用」。

## 8. 前端呈现

- 模型卡新增运行位置徽章：`本机 GGML` / `云端 Worker`，与现有 `可商用 / 非商用`、`白模 / PBR` 并列。
- 本机档位选择放在「设置 → 本机模型」的 3D 分组，与现有本机生图档位同构；不在创作左栏再造一个显存下拉。
- 首次使用提示：需下载单套量化权重（给出实际 GB 数），下载进度复用现有本机模型下载 UI。

## 9. 验收与回滚

- **离线**：清单校验、显存档位选择、进程生命周期（spawn / 健康超时 / 闲置回收 / 端口冲突）全部可在无 GPU 环境单测。
- **真机**：`test/local-gpu-live.mjs` 同构加一条 3D 用例，只在检测到 `trellis-server` 可执行文件时运行，否则 SKIP。
- **回滚**：本机轨以开关控制（设置项 + 契约能力位）；关闭后请求完全回到现有云端路径，无需数据迁移。
- **禁止项**：不在本机轨里跑 Python；不整仓下载；不在启动失败时自动换档重试（会让显存预算失真）。

## 10. 阶段拍板记录（后续重启编码前只需补真机实测）

1. **HTTP vs CLI**：优先核实 `trellis.cpp` server 接口稳定性；若偏 demo 则改为 CLI 单次调用 + 临时目录，进程回收更干净。
2. **许可边界**：`TRELLIS.2-4B` 主权重为 MIT 可商用、DINOv3 辅助权重另有许可，沿用现有 `trellis2-4b` 的 `licenseKind: 'mit'` 口径（不标 `non-commercial`）。
3. **显存下限**：启动编码前先做一次真机 `q4` / `q8` 峰值显存与耗时基准，再锁死 §4 下限表。
4. **多视图**：Phase 3 先专注单图（与 TRELLIS.2 原生能力一致），请求形状保持与现有 `mesh3d` 兼容即可。

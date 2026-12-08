# 3D 网格纯 CPU 游戏级交付后处理接口说明

> **对应实现**：`worker/mesh_postprocess.py`（Python 管线）· `server/mesh3d-optimize.js`（Host 封装与派生作品落盘）  
> **单测**：`test/worker/test_mesh_postprocess.py`、`test/mesh3d-optimize.mjs`（已接入 `npm run check` 的 host 组）  
> **路由**：`POST /api/mesh3d/optimize`（契约见 `docs/SPEC.md`）

## 1. 模块职责

在 Hunyuan3D-2mini / Hunyuan3D-2.1 / TRELLIS.2 生成原始 `.glb` 后，在纯 CPU 上完成游戏引擎（Unity / Godot / Blender）可直接导入的确定性优化：

1. **网格清理**：合并重复顶点、移除重复面/退化面与未引用顶点，可选剔除微小孤立碎片（`< 1%` 主体面数）。
2. **目标面数减面**：内置 `mobile`（5,000 面）、`standard`（15,000 面）、`high`（30,000 面）三档预设及自定义 `target_faces`；优先调用 `pymeshlab`（保拓扑/法线/边界），未安装时自动回退至 `trimesh.simplify_quadric_decimation`。
3. **Pivot 与尺度归一化**：默认按 glTF / Unity / Godot 的 Y-up 坐标将模型底面中心对齐至 `(0, 0, 0)`，可选将最大边长归一化至 `1.0m`。

## 2. CLI 与 Python API

```bash
python worker/mesh_postprocess.py \
  --input outputs/xxx/mesh.glb \
  --output outputs/xxx/mesh-standard.glb \
  --preset standard \
  --json
```

JSON 返回结构：

```json
{
  "ok": true,
  "preset": "standard",
  "target_faces": 15000,
  "original_faces": 124800,
  "final_faces": 14998,
  "original_vertices": 62402,
  "final_vertices": 7501,
  "removed_components": 2,
  "decimated": true,
  "normalized_pivot": true,
  "normalized_scale": false,
  "up_axis": "y",
  "backend": "pymeshlab",
  "bounds_min": [-0.42, 0.0, -0.38],
  "bounds_max": [0.42, 1.15, 0.38],
  "elapsed_ms": 412,
  "note": ""
}
```

## 3. Host 与前端接入

已落地（2026-12-08）：

- **Host 路由**：`POST /api/mesh3d/optimize`（参数 `{ path, preset, targetFaces?, normalizePivot?, normalizeScale?, upAxis?, keepSmallComponents?, saveTo? }`）。
  - `path` 必须是当前工作区 `outputs/` 内**已登记**的 3D 作品（目录有 `meta.json`、`meta.mediaType = "mesh3d"`、文件在 `meta.images[]` 里）；散落的 `.glb` 与普通图片一律拒绝，因为它们没有可继承的版本链。
  - 实现见 `server/mesh3d-optimize.js`（`optimizeMesh3dWork`）与 `server/routes/jobs.js` 的 `mesh3d-optimize` 路由。
- **落盘语义**：产物经 `saveJobOutput` 归档为**独立派生作品**（`tool: "mesh3d"`、`mediaType: "mesh3d"`），不再写进源模型同目录。
  - 早期实现在源目录写 `<stem>-<preset>.glb`，会产生「文件存在但不在 `meta.images[]`」的影子产物：作品库看不到、`meta` 与实际文件不一致。
  - 现在 `sourceImage` / `rootImage` 指向源作品，版本树与「以源图重新生成」等既有交互无需改动即可用。
  - `meta.mesh3d` 继承源作品的模型 id 与是否带贴图；`meta.mesh3dOptimize` 记录完整前后对比（`preset` / `targetFaces` / `originalFaces` / `finalFaces` / `decimated` / `normalizedPivot` / `normalizedScale` / `upAxis` / `backend` / `boundsMin` / `boundsMax`）。`/api/history` 条目的 `mesh3dOptimize` 字段透出同一份报告（未做后处理的作品为 `null`）。
- **解释器选择**：`candidateMeshPythonBins()` 给出 `AIGC_PYTHON_BIN` → 仓库 `.venv` → 系统 `PATH` 的偏好顺序；`pickMeshPythonBin()` 实际探测 `import numpy, trimesh` 并选中第一个可用的解释器（结果按候选列表缓存）。
  - 只按路径硬优先级会踩坑：仓库 `.venv` 常存在但没装 trimesh（本仓库即是），而系统 Python 装了，机械优先 `.venv` 会让本机明明能跑的后处理直接失败。
  - 全部候选都不可用时返回 `mesh3d_optimize_failed` 并给出安装指引，不退化成一条 Python traceback。
- **前端 3D 舞台**：`web/studio/stage/Mesh3DViewer.jsx` 的「导出游戏资产」面板提供 `手游 5K / 常规 15K / 高模 30K` 三档、统一到 1 米、保留碎片三个开关，展示优化前后面数与减面后端，并可直接下载派生模型。
- **MCP / Agent**：`imagen_mesh3d` 工具在 `optimizePreset` 存在时于生成成功后自动接一次后处理；后处理失败不影响已生成的原始模型。

## 4. 已知限制

- 减面优先 `pymeshlab`（保拓扑 / 法线 / 边界）；未安装时回落 `trimesh.simplify_quadric_decimation`，复杂网格的边界与法线质量会下降。报告的 `backend` 字段会如实写明用了哪个。
- 后处理是纯 CPU 单进程，30K 面一线的模型通常在数秒内完成；48 MiB 上限内的超密网格可能接近 `MESH3D.optimize.timeoutMs`（120 s）。
- 仅处理 `outputs/` 内已登记的 3D 作品；不支持直接对任意路径的模型文件做一次性减面。

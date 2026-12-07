# 3D 网格纯 CPU 游戏级交付后处理接口说明

> **对应实现**：`worker/mesh_postprocess.py` · **单测**：`test/worker/test_mesh_postprocess.py`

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

## 3. 后续 Host 与前端接入点

- **Host 路由**：新增 `POST /api/mesh3d/optimize`（参数 `{ path, preset, targetFaces?, normalizeScale? }`），复用 `resolveOutputPath` 校验源 `.glb` 路径，经子进程调用 `worker/mesh_postprocess.py --json` 并将派生 `.glb` 落盘至同作品目录并登记版本链。
- **前端 3D 舞台**：在 `mesh3d` 预览动作坞新增「导出游戏资产」弹层，提供 `手游 5K / 常规 15K / 高模 30K` 三档按钮，展示优化前后面数对比与直接下载。

"""Pure-CPU 3D mesh game-engine delivery post-processing pipeline.

Cleanup (duplicate vertices, degenerate faces, small isolated fragments),
UV-aware face-count decimation, pivot/scale normalization (base centered at the
origin on the requested up axis), PBR texture unpacking, and structured JSON
metrics for `.glb` / `.obj` / `.stl` export.

Texture policy: a mesh that arrives with UVs and PBR maps is never rebuilt from
bare vertex/face arrays. Decimation runs through PyMeshLab's *texture* quadric
collapse (OBJ round-trip, since that is the only documented wedge-UV path), or
is skipped with an explicit report flag. A textured input therefore degrades to
"cleanup + pivot only" with a stated reason, never to a white model that lies
about carrying PBR.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import sys
import tempfile
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

PRESET_TARGET_FACES: dict[str, int] = {
    "mobile": 5_000,
    "standard": 15_000,
    "high": 30_000,
}

SUPPORTED_INPUT_EXTS: frozenset[str] = frozenset({".glb", ".obj", ".gltf", ".stl"})
SUPPORTED_UP_AXES: frozenset[str] = frozenset({"y", "z"})
EXPORT_FORMATS: frozenset[str] = frozenset({"glb", "obj", "stl"})
FORMAT_EXTENSION: dict[str, str] = {"glb": ".glb", "obj": ".obj", "stl": ".stl"}


@dataclass(frozen=True)
class MeshOptimizeReport:
    input_path: str
    output_path: str
    preset: str
    target_faces: int
    original_faces: int
    final_faces: int
    original_vertices: int
    final_vertices: int
    removed_components: int
    decimated: bool
    normalized_pivot: bool
    normalized_scale: bool
    up_axis: str
    backend: str
    bounds_min: list[float]
    bounds_max: list[float]
    elapsed_ms: int
    note: str = ""
    output_format: str = "glb"
    # 输入是否带 UV + PBR 材质，以及 UV / 贴图是否原样带到了产物里。
    texture_input: bool = False
    texture_preserved: bool = False
    # 贴图拆包产物（与输出同目录）：albedo.png / roughness.png / metallic.png / normal.png。
    texture_files: list[str] = field(default_factory=list)
    # 需要与主文件一起落盘的附属文件（.mtl）。
    companions: list[str] = field(default_factory=list)
    # 因保 UV 而放弃减面时的机器可读原因；界面据此解释「面数为什么没降」。
    decimation_skipped: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def resolve_target_faces(preset: str = "standard", target_faces: int | None = None) -> int:
    """Resolve and validate the target triangle count."""
    if target_faces is not None:
        if isinstance(target_faces, bool) or not isinstance(target_faces, int):
            raise ValueError("target_faces must be a positive integer")
        if target_faces < 100 or target_faces > 500_000:
            raise ValueError("target_faces must be between 100 and 500000")
        return target_faces
    if preset not in PRESET_TARGET_FACES:
        valid = ", ".join(sorted(PRESET_TARGET_FACES))
        raise ValueError(f"Unsupported preset '{preset}'; expected one of: {valid}")
    return PRESET_TARGET_FACES[preset]


def compute_pivot_transform(
    bounds_min: list[float] | tuple[float, float, float],
    bounds_max: list[float] | tuple[float, float, float],
    *,
    up_axis: str = "y",
    normalize_scale: bool = False,
) -> tuple[list[float], float]:
    """Compute translation and uniform scale to center base on ground plane at 0."""
    if up_axis not in SUPPORTED_UP_AXES:
        raise ValueError(f"Unsupported up_axis '{up_axis}'; expected 'y' or 'z'")
    if len(bounds_min) != 3 or len(bounds_max) != 3:
        raise ValueError("bounds_min and bounds_max must be 3-element sequences")

    extents = [float(bounds_max[i]) - float(bounds_min[i]) for i in range(3)]
    max_extent = max(extents)
    scale = (1.0 / max_extent) if (normalize_scale and max_extent > 1e-8) else 1.0

    center_x = (float(bounds_min[0]) + float(bounds_max[0])) * 0.5
    if up_axis == "y":
        center_z = (float(bounds_min[2]) + float(bounds_max[2])) * 0.5
        translation = [-center_x, -float(bounds_min[1]), -center_z]
    else:
        center_y = (float(bounds_min[1]) + float(bounds_max[1])) * 0.5
        translation = [-center_x, -center_y, -float(bounds_min[2])]
    return translation, scale


def _has_module(name: str) -> bool:
    return importlib.util.find_spec(name) is not None


def _uv_of(mesh: Any) -> Any:
    """Per-vertex UV array, or None when the visual carries no usable UVs."""
    import numpy as np

    visual = getattr(mesh, "visual", None)
    uv = getattr(visual, "uv", None) if visual is not None else None
    if uv is None:
        return None
    array = np.asarray(uv, dtype=np.float64)
    if array.ndim != 2 or array.shape[1] < 2 or array.shape[0] != len(mesh.vertices):
        return None
    return array


def _material_of(mesh: Any) -> Any:
    visual = getattr(mesh, "visual", None)
    return getattr(visual, "material", None) if visual is not None else None


def _has_texture(mesh: Any) -> bool:
    """UVs plus at least one PBR map. UVs alone are kept but not claimed as PBR."""
    if _uv_of(mesh) is None:
        return False
    material = _material_of(mesh)
    if material is None:
        return False
    return any(
        getattr(material, name, None) is not None
        for name in ("baseColorTexture", "metallicRoughnessTexture", "normalTexture", "emissiveTexture")
    )


def _load_trimesh_mesh(input_path: Path) -> Any:
    import trimesh

    loaded = trimesh.load(str(input_path), force="mesh", process=False)
    if isinstance(loaded, trimesh.Scene):
        geometries = [
            g for g in loaded.geometry.values() if isinstance(g, trimesh.Trimesh) and len(g.faces) > 0
        ]
        if not geometries:
            raise ValueError(f"No triangle mesh geometry found in {input_path}")
        if len(geometries) > 1:
            # 多几何体合并会丢材质槽且无法保证 UV 一致：宁可明确失败也不静默产白模。
            if any(getattr(g.visual, "uv", None) is not None for g in geometries):
                raise ValueError(
                    f"{input_path.name} 包含多个带贴图的网格；请先在建模软件中合并为单一网格再处理"
                )
            return trimesh.util.concatenate(geometries)
        return geometries[0]
    if not isinstance(loaded, trimesh.Trimesh) or len(loaded.faces) == 0:
        raise ValueError(f"Input is not a valid non-empty triangle mesh: {input_path}")
    return loaded


def _remove_small_components(mesh: Any, min_face_ratio: float = 0.01) -> tuple[Any, int]:
    """Drop tiny disconnected fragments via a face mask.

    Splitting then concatenating rebuilds vertex arrays and loses UVs / materials,
    which is exactly the bug this pipeline exists to not reintroduce.
    """
    import numpy as np
    import trimesh

    if len(mesh.faces) < 2 or len(mesh.face_adjacency) == 0:
        return mesh, 0
    components = trimesh.graph.connected_components(
        mesh.face_adjacency,
        nodes=np.arange(len(mesh.faces)),
        min_len=1,
    )
    if not components or len(components) <= 1:
        return mesh, 0
    sizes = np.array([len(component) for component in components])
    threshold = max(4, int(int(sizes.max()) * min_face_ratio))
    keep = sizes >= threshold
    if not keep.any():
        keep[int(sizes.argmax())] = True
    removed = int((~keep).sum())
    if removed == 0:
        return mesh, 0
    mask = np.zeros(len(mesh.faces), dtype=bool)
    for component, kept in zip(components, keep):
        if kept:
            mask[np.asarray(component, dtype=np.int64)] = True
    mesh.update_faces(mask)
    mesh.remove_unreferenced_vertices()
    return mesh, removed


def _write_uv_obj(vertices: Any, faces: Any, uv: Any, destination: Path) -> None:
    """Write a minimal OBJ with per-corner `v/vt` indices.

    PyMeshLab's textured decimation requires per-wedge texture coordinates, and the
    only documented way to feed those in is an OBJ carrying `vt`. trimesh's own OBJ
    exporter drops `vt` for glTF-sourced vertices often enough that this hand-written
    path is the reliable one. trimesh already normalizes glTF UVs into bottom-left
    (OBJ) convention on load, so V is written as-is without flipping.
    """
    lines = ["# aigc-studio mesh bridge", "o mesh"]
    for vertex in vertices:
        lines.append(f"v {vertex[0]:.7f} {vertex[1]:.7f} {vertex[2]:.7f}")
    for texcoord in uv:
        lines.append(f"vt {texcoord[0]:.7f} {texcoord[1]:.7f}")
    for face in faces:
        a, b, c = (int(index) + 1 for index in face)
        lines.append(f"f {a}/{a} {b}/{b} {c}/{c}")
    destination.write_text("\n".join(lines) + "\n", encoding="utf-8")


def _decimate_textured(mesh: Any, target_faces: int, material: Any) -> Any:
    """Texture-preserving quadric collapse through a PyMeshLab OBJ round-trip."""
    import numpy as np
    import pymeshlab
    import trimesh

    uv = _uv_of(mesh)
    if uv is None:
        raise ValueError("textured decimation requires per-vertex UVs")
    with tempfile.TemporaryDirectory(prefix="aigc-mesh-obj-") as work:
        working = Path(work)
        source_obj = working / "in.obj"
        _write_uv_obj(np.asarray(mesh.vertices, dtype=np.float64), np.asarray(mesh.faces, dtype=np.int64), uv, source_obj)
        mesh_set = pymeshlab.MeshSet()
        mesh_set.load_new_mesh(str(source_obj))
        mesh_set.meshing_remove_duplicate_vertices()
        mesh_set.meshing_remove_duplicate_faces()
        mesh_set.meshing_remove_null_faces()
        if mesh_set.current_mesh().face_number() > target_faces:
            mesh_set.meshing_decimation_quadric_edge_collapse_with_texture(
                targetfacenum=target_faces,
                preserveboundary=True,
                preservenormal=True,
                planarquadric=True,
                qualitythr=0.3,
                extratcoordw=1.0,
            )
        out_obj = working / "out.obj"
        mesh_set.save_current_mesh(str(out_obj), save_textures=False)
        reduced = trimesh.load(str(out_obj), force="mesh", process=False)

    reduced_uv = _uv_of(reduced)
    if reduced_uv is None or len(reduced.faces) == 0:
        raise ValueError("textured decimation lost UVs")
    return trimesh.Trimesh(
        vertices=np.asarray(reduced.vertices, dtype=np.float64),
        faces=np.asarray(reduced.faces, dtype=np.int64),
        visual=trimesh.visual.TextureVisuals(uv=reduced_uv, material=material),
        process=False,
    )


def _decimate_plain_pymeshlab(mesh: Any, target_faces: int) -> Any:
    """Geometry-only quadric collapse for meshes without UVs."""
    import numpy as np
    import pymeshlab
    import trimesh

    mesh_set = pymeshlab.MeshSet()
    mesh_set.add_mesh(
        pymeshlab.Mesh(
            vertex_matrix=np.asarray(mesh.vertices, dtype=np.float64),
            face_matrix=np.asarray(mesh.faces, dtype=np.int32),
        )
    )
    mesh_set.meshing_remove_duplicate_vertices()
    mesh_set.meshing_remove_duplicate_faces()
    mesh_set.meshing_remove_null_faces()
    mesh_set.meshing_repair_non_manifold_edges()
    if mesh_set.current_mesh().face_number() > target_faces:
        mesh_set.meshing_decimation_quadric_edge_collapse(
            targetfacenum=target_faces,
            preserveboundary=True,
            preservenormal=True,
            preservetopology=True,
        )
    out = mesh_set.current_mesh()
    return trimesh.Trimesh(
        vertices=out.vertex_matrix(),
        faces=out.face_matrix(),
        process=False,
    )


def _decimate_with_trimesh(mesh: Any, target_faces: int) -> tuple[Any, bool, str]:
    try:
        return mesh.simplify_quadric_decimation(face_count=target_faces), True, ""
    except TypeError:
        try:
            return mesh.simplify_quadric_decimation(target_faces), True, ""
        except Exception as exc:
            return mesh, False, f"trimesh decimation unavailable: {exc}"
    except Exception as exc:
        return mesh, False, f"trimesh decimation unavailable: {exc}"


def _as_rgb_array(value: Any) -> Any:
    """PIL image / path / ndarray → HxWx3 uint8 array, or None."""
    import numpy as np

    if value is None:
        return None
    if isinstance(value, (str, Path)):
        from PIL import Image

        with Image.open(value) as opened:
            return np.asarray(opened.convert("RGB"), dtype=np.uint8)
    if hasattr(value, "convert"):
        return np.asarray(value.convert("RGB"), dtype=np.uint8)
    array = np.asarray(value)
    if array.ndim == 2:
        array = np.stack([array] * 3, axis=-1)
    if array.ndim == 3 and array.shape[2] >= 3:
        return array[:, :, :3].astype(np.uint8)
    return None


def _write_png(array: Any, path: Path) -> bool:
    import numpy as np
    from PIL import Image

    if array is None:
        return False
    data = np.asarray(array)
    Image.fromarray(data.astype(np.uint8), mode="L" if data.ndim == 2 else "RGB").save(path)
    return True


def _write_texture_pack(material: Any, directory: Path) -> list[str]:
    """Unpack a glTF metallic-roughness material into single-purpose PNG maps."""
    written: list[str] = []
    if material is None:
        return written
    for channel, attribute in (
        ("albedo", "baseColorTexture"),
        ("normal", "normalTexture"),
        ("emissive", "emissiveTexture"),
    ):
        array = _as_rgb_array(getattr(material, attribute, None))
        if array is not None and _write_png(array, directory / f"{channel}.png"):
            written.append(f"{channel}.png")
    combined = _as_rgb_array(getattr(material, "metallicRoughnessTexture", None))
    if combined is not None:
        # glTF 2.0: G = roughness, B = metallic. Public delivery packs want them apart.
        if _write_png(combined[:, :, 1], directory / "roughness.png"):
            written.append("roughness.png")
        if _write_png(combined[:, :, 2], directory / "metallic.png"):
            written.append("metallic.png")
    return written


def _write_obj(
    mesh: Any,
    destination: Path,
    *,
    texture_files: list[str],
    material: Any,
) -> tuple[list[str], bool]:
    """Write OBJ + MTL with exact UV orientation; returns (companions, uv_written)."""
    import numpy as np

    uv = _uv_of(mesh)
    lines = ["# aigc-studio delivery export", "o mesh"]
    # 产物最终文件名由 Host 的归档规则决定（01.obj），这里用占位符，
    # Host 落盘时把 __STEM__ 替换成真实文件名，避免 MTL 引用一个不存在的临时名。
    if texture_files:
        lines.append("mtllib __STEM__.mtl")
    for vertex in mesh.vertices:
        lines.append(f"v {vertex[0]:.6f} {vertex[1]:.6f} {vertex[2]:.6f}")
    if uv is not None:
        for texcoord in uv:
            lines.append(f"vt {texcoord[0]:.6f} {texcoord[1]:.6f}")
    if texture_files:
        lines.append("usemtl material_0")
    for face in np.asarray(mesh.faces):
        a, b, c = (int(index) + 1 for index in face)
        lines.append(f"f {a}/{a} {b}/{b} {c}/{c}" if uv is not None else f"f {a} {b} {c}")
    destination.write_text("\n".join(lines) + "\n", encoding="utf-8")

    companions: list[str] = []
    if texture_files:
        mtl_name = "__STEM__.mtl"
        mtl = ["newmtl material_0", "Ka 1.000 1.000 1.000", "Kd 1.000 1.000 1.000", "Ks 0.000 0.000 0.000", "d 1.0", "illum 2"]
        if "albedo.png" in texture_files:
            mtl.append("map_Kd albedo.png")
        if "roughness.png" in texture_files:
            mtl.append("map_Pr roughness.png")
        if "metallic.png" in texture_files:
            mtl.append("map_Pm metallic.png")
        if "normal.png" in texture_files:
            mtl.append("norm normal.png")
        if "emissive.png" in texture_files:
            mtl.append("map_Ke emissive.png")
        metallic = getattr(material, "metallicFactor", None)
        roughness = getattr(material, "roughnessFactor", None)
        if isinstance(metallic, (int, float)):
            mtl.append(f"Pm {float(metallic):.4f}")
        if isinstance(roughness, (int, float)):
            mtl.append(f"Pr {float(roughness):.4f}")
        (destination.parent / mtl_name).write_text("\n".join(mtl) + "\n", encoding="utf-8")
        companions.append(mtl_name)
    return companions, uv is not None


def optimize_mesh(
    input_path: str | Path,
    output_path: str | Path,
    *,
    preset: str = "standard",
    target_faces: int | None = None,
    normalize_pivot: bool = True,
    normalize_scale: bool = False,
    up_axis: str = "y",
    remove_small_components: bool = True,
    output_format: str = "glb",
    texture_pack: bool = False,
) -> MeshOptimizeReport:
    """Clean, decimate, normalize pivot/scale, and export a 3D mesh on CPU."""
    started = time.perf_counter()
    resolved_target = resolve_target_faces(preset, target_faces)
    if up_axis not in SUPPORTED_UP_AXES:
        raise ValueError(f"Unsupported up_axis '{up_axis}'; expected 'y' or 'z'")
    if output_format not in EXPORT_FORMATS:
        raise ValueError(
            f"Unsupported output_format '{output_format}'; expected one of: {', '.join(sorted(EXPORT_FORMATS))}"
        )

    src = Path(input_path)
    dst = Path(output_path)
    if not src.is_file():
        raise FileNotFoundError(f"Input mesh not found: {src}")
    if src.suffix.lower() not in SUPPORTED_INPUT_EXTS:
        raise ValueError(f"Unsupported input extension '{src.suffix}'")
    if dst.suffix.lower() != FORMAT_EXTENSION[output_format]:
        raise ValueError(f"Output path must end with {FORMAT_EXTENSION[output_format]} for format {output_format}")

    if not _has_module("trimesh") or not _has_module("numpy"):
        raise RuntimeError("trimesh and numpy are required for 3D mesh post-processing")

    mesh = _load_trimesh_mesh(src)
    original_faces = int(len(mesh.faces))
    original_vertices = int(len(mesh.vertices))

    texture_input = _has_texture(mesh)
    material = _material_of(mesh) if texture_input else None
    # 贴图网格不能整并顶点：UV 接缝处两个顶点位置相同但贴图坐标不同，合并会把接缝拉花。
    if not texture_input:
        mesh.merge_vertices()
    mesh.update_faces(mesh.unique_faces())
    mesh.update_faces(mesh.nondegenerate_faces())
    mesh.remove_unreferenced_vertices()

    removed_components = 0
    if remove_small_components:
        mesh, removed_components = _remove_small_components(mesh)

    backend = "none"
    decimated = False
    note = ""
    decimation_skipped = ""

    if len(mesh.faces) > resolved_target:
        if texture_input:
            if _has_module("pymeshlab"):
                mesh = _decimate_textured(mesh, resolved_target, material)
                backend = "pymeshlab-texture"
                decimated = True
            else:
                decimation_skipped = "pymeshlab-missing"
                note = (
                    "带贴图模型未减面：当前环境缺少 pymeshlab，无法在保留 UV 的前提下减面；"
                    "已执行清理与坐标归一。安装 pymeshlab 后重试可压面数。"
                )
        elif _has_module("pymeshlab"):
            mesh = _decimate_plain_pymeshlab(mesh, resolved_target)
            backend = "pymeshlab"
            decimated = True
        else:
            mesh, decimated, note = _decimate_with_trimesh(mesh, resolved_target)
            backend = "trimesh" if decimated else "none"
    else:
        note = "input face count already within target_faces"

    if normalize_pivot or normalize_scale:
        bmin = [float(v) for v in mesh.bounds[0]]
        bmax = [float(v) for v in mesh.bounds[1]]
        translation, scale = compute_pivot_transform(
            bmin,
            bmax,
            up_axis=up_axis,
            normalize_scale=normalize_scale,
        )
        if normalize_pivot:
            mesh.apply_translation(translation)
        if normalize_scale and scale != 1.0:
            mesh.apply_scale(scale)

    dst.parent.mkdir(parents=True, exist_ok=True)
    texture_files: list[str] = []
    companions: list[str] = []
    texture_preserved = False

    if output_format == "glb":
        mesh.export(str(dst))
        texture_preserved = texture_input and _uv_of(mesh) is not None
    elif output_format == "stl":
        mesh.export(str(dst), file_type="stl")
        if texture_input:
            note = (note + " " if note else "") + "STL 只含几何，UV 与贴图未随产物导出。"
    else:
        if texture_pack and texture_input:
            texture_files = _write_texture_pack(material, dst.parent)
        companions, uv_written = _write_obj(
            mesh,
            dst,
            texture_files=texture_files,
            material=material,
        )
        texture_preserved = bool(texture_files) or (texture_input and uv_written)

    if texture_input and not texture_preserved and output_format != "stl":
        raise RuntimeError(
            "带贴图的模型在本次导出中丢失了 UV / 贴图：请改用 GLB 或 OBJ + 贴图拆包后重试。"
        )

    final_bmin = [round(float(v), 6) for v in mesh.bounds[0]]
    final_bmax = [round(float(v), 6) for v in mesh.bounds[1]]
    return MeshOptimizeReport(
        input_path=str(src),
        output_path=str(dst),
        preset=preset,
        target_faces=resolved_target,
        original_faces=original_faces,
        final_faces=int(len(mesh.faces)),
        original_vertices=original_vertices,
        final_vertices=int(len(mesh.vertices)),
        removed_components=removed_components,
        decimated=decimated,
        normalized_pivot=normalize_pivot,
        normalized_scale=normalize_scale,
        up_axis=up_axis,
        backend=backend,
        bounds_min=final_bmin,
        bounds_max=final_bmax,
        elapsed_ms=int(round((time.perf_counter() - started) * 1000)),
        note=note,
        output_format=output_format,
        texture_input=texture_input,
        texture_preserved=texture_preserved,
        texture_files=texture_files,
        companions=companions,
        decimation_skipped=decimation_skipped,
    )


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Pure-CPU 3D mesh game-ready post-processing CLI")
    parser.add_argument("--input", required=True, help="Input mesh path (.glb / .obj / .gltf / .stl)")
    parser.add_argument("--output", required=True, help="Output mesh path (.glb / .obj / .stl)")
    parser.add_argument(
        "--preset",
        default="standard",
        choices=sorted(PRESET_TARGET_FACES),
        help="Target face-count preset: mobile (5k), standard (15k), high (30k)",
    )
    parser.add_argument("--target-faces", type=int, default=None, help="Explicit face-count override")
    parser.add_argument("--up-axis", default="y", choices=sorted(SUPPORTED_UP_AXES), help="Up axis (default: y)")
    parser.add_argument(
        "--format",
        dest="output_format",
        default=None,
        choices=sorted(EXPORT_FORMATS),
        help="Delivery format; inferred from --output extension when omitted",
    )
    parser.add_argument(
        "--texture-pack",
        action="store_true",
        help="Unpack PBR maps next to an OBJ (albedo / roughness / metallic / normal)",
    )
    parser.add_argument("--no-normalize-pivot", action="store_true", help="Skip base-at-origin pivot centering")
    parser.add_argument("--normalize-scale", action="store_true", help="Scale largest dimension to 1.0m")
    parser.add_argument("--keep-small-components", action="store_true", help="Do not drop small isolated fragments")
    parser.add_argument("--json", action="store_true", help="Print structured JSON report to stdout")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    output_format = args.output_format
    if output_format is None:
        suffix = Path(args.output).suffix.lower()
        output_format = next((name for name, ext in FORMAT_EXTENSION.items() if ext == suffix), None)
        if output_format is None:
            message = f"无法从输出扩展名 {suffix or '(空)'} 推断格式；请传 --format"
            print(json.dumps({"ok": False, "error": message}, ensure_ascii=False) if args.json else f"error: {message}", file=sys.stdout if args.json else sys.stderr)
            return 1
    try:
        report = optimize_mesh(
            args.input,
            args.output,
            preset=args.preset,
            target_faces=args.target_faces,
            normalize_pivot=not args.no_normalize_pivot,
            normalize_scale=args.normalize_scale,
            up_axis=args.up_axis,
            remove_small_components=not args.keep_small_components,
            output_format=output_format,
            texture_pack=args.texture_pack,
        )
    except Exception as exc:
        if args.json:
            print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        else:
            print(f"error: {exc}", file=sys.stderr)
        return 1

    if args.json:
        print(json.dumps({"ok": True, **report.to_dict()}, ensure_ascii=False))
    else:
        print(
            f"Optimized {report.original_faces} -> {report.final_faces} faces "
            f"(backend={report.backend}, elapsed={report.elapsed_ms}ms) -> {report.output_path}"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

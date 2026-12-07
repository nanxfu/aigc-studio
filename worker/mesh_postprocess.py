"""Pure-CPU 3D mesh game-engine delivery post-processing pipeline.

Provides cleanup (duplicate vertices, degenerate faces, small isolated fragments),
face-count decimation (pymeshlab preferred, graceful fallback to trimesh),
pivot/scale normalization (Y-up glTF/Unity/Godot standard, base centered at y=0),
and structured JSON metrics for `.glb` / `.obj` export.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import sys
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

PRESET_TARGET_FACES: dict[str, int] = {
    "mobile": 5_000,
    "standard": 15_000,
    "high": 30_000,
}

SUPPORTED_OUTPUT_EXTS: frozenset[str] = frozenset({".glb", ".obj", ".gltf"})
SUPPORTED_UP_AXES: frozenset[str] = frozenset({"y", "z"})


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


def _load_trimesh_mesh(input_path: Path) -> Any:
    import trimesh

    loaded = trimesh.load(str(input_path), force="mesh")
    if isinstance(loaded, trimesh.Scene):
        geometries = [
            g for g in loaded.geometry.values() if isinstance(g, trimesh.Trimesh) and len(g.faces) > 0
        ]
        if not geometries:
            raise ValueError(f"No triangle mesh geometry found in {input_path}")
        return trimesh.util.concatenate(geometries)
    if not isinstance(loaded, trimesh.Trimesh) or len(loaded.faces) == 0:
        raise ValueError(f"Input is not a valid non-empty triangle mesh: {input_path}")
    return loaded


def _remove_small_components(mesh: Any, min_face_ratio: float = 0.01) -> tuple[Any, int]:
    """Drop tiny disconnected fragments below min_face_ratio of the largest component."""
    import trimesh

    parts = mesh.split(only_watertight=False)
    if len(parts) <= 1:
        return mesh, 0
    max_faces = max(len(part.faces) for part in parts)
    threshold = max(4, int(max_faces * min_face_ratio))
    kept = [part for part in parts if len(part.faces) >= threshold]
    if not kept:
        kept = [max(parts, key=lambda p: len(p.faces))]
    removed = len(parts) - len(kept)
    if removed == 0:
        return mesh, 0
    return trimesh.util.concatenate(kept), removed


def _decimate_with_pymeshlab(mesh: Any, target_faces: int) -> Any:
    import numpy as np
    import pymeshlab
    import trimesh

    ms = pymeshlab.MeshSet()
    ms.add_mesh(
        pymeshlab.Mesh(
            vertex_matrix=np.asarray(mesh.vertices, dtype=np.float64),
            face_matrix=np.asarray(mesh.faces, dtype=np.int32),
        )
    )
    ms.meshing_remove_duplicate_vertices()
    ms.meshing_remove_duplicate_faces()
    ms.meshing_remove_null_faces()
    ms.meshing_repair_non_manifold_edges()
    if ms.current_mesh().face_number() > target_faces:
        ms.meshing_decimation_quadric_edge_collapse(
            targetfacenum=target_faces,
            preserveboundary=True,
            preservenormal=True,
            preservetopology=True,
        )
    out = ms.current_mesh()
    return trimesh.Trimesh(
        vertices=out.vertex_matrix(),
        faces=out.face_matrix(),
        process=False,
    )


def _decimate_with_trimesh(mesh: Any, target_faces: int) -> tuple[Any, bool, str]:
    try:
        simplified = mesh.simplify_quadric_decimation(face_count=target_faces)
        return simplified, True, ""
    except TypeError:
        try:
            simplified = mesh.simplify_quadric_decimation(target_faces)
            return simplified, True, ""
        except Exception as exc:
            return mesh, False, f"trimesh decimation unavailable: {exc}"
    except Exception as exc:
        return mesh, False, f"trimesh decimation unavailable: {exc}"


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
) -> MeshOptimizeReport:
    """Clean, decimate, normalize pivot/scale, and export a 3D mesh on CPU."""
    started = time.perf_counter()
    resolved_target = resolve_target_faces(preset, target_faces)
    if up_axis not in SUPPORTED_UP_AXES:
        raise ValueError(f"Unsupported up_axis '{up_axis}'; expected 'y' or 'z'")

    src = Path(input_path)
    dst = Path(output_path)
    if not src.is_file():
        raise FileNotFoundError(f"Input mesh not found: {src}")
    if dst.suffix.lower() not in SUPPORTED_OUTPUT_EXTS:
        valid_exts = ", ".join(sorted(SUPPORTED_OUTPUT_EXTS))
        raise ValueError(f"Unsupported output extension '{dst.suffix}'; expected one of: {valid_exts}")

    if not _has_module("trimesh") or not _has_module("numpy"):
        raise RuntimeError("trimesh and numpy are required for 3D mesh post-processing")

    mesh = _load_trimesh_mesh(src)
    original_faces = int(len(mesh.faces))
    original_vertices = int(len(mesh.vertices))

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

    if len(mesh.faces) > resolved_target:
        if _has_module("pymeshlab"):
            mesh = _decimate_with_pymeshlab(mesh, resolved_target)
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
    mesh.export(str(dst))

    final_bmin = [round(float(v), 6) for v in mesh.bounds[0]]
    final_bmax = [round(float(v), 6) for v in mesh.bounds[1]]
    elapsed_ms = int(round((time.perf_counter() - started) * 1000))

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
        elapsed_ms=elapsed_ms,
        note=note,
    )


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Pure-CPU 3D mesh game-ready post-processing CLI")
    parser.add_argument("--input", required=True, help="Input mesh path (.glb / .obj / .gltf)")
    parser.add_argument("--output", required=True, help="Output mesh path (.glb / .obj / .gltf)")
    parser.add_argument(
        "--preset",
        default="standard",
        choices=sorted(PRESET_TARGET_FACES),
        help="Target face-count preset: mobile (5k), standard (15k), high (30k)",
    )
    parser.add_argument("--target-faces", type=int, default=None, help="Explicit face-count override")
    parser.add_argument("--up-axis", default="y", choices=sorted(SUPPORTED_UP_AXES), help="Up axis (default: y)")
    parser.add_argument("--no-normalize-pivot", action="store_true", help="Skip base-at-origin pivot centering")
    parser.add_argument("--normalize-scale", action="store_true", help="Scale largest dimension to 1.0m")
    parser.add_argument("--keep-small-components", action="store_true", help="Do not drop small isolated fragments")
    parser.add_argument("--json", action="store_true", help="Print structured JSON report to stdout")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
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

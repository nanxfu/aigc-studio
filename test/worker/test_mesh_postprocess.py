"""Offline unit tests for worker/mesh_postprocess.py.

Follows AGENTS.md CI parity rule: tests importing trimesh/numpy/pymeshlab are
strictly gated via unittest.skipUnless so missing optional deps SKIP cleanly.
"""

from __future__ import annotations

import importlib.util
import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

from worker.mesh_postprocess import (
    PRESET_TARGET_FACES,
    compute_pivot_transform,
    main,
    optimize_mesh,
    resolve_target_faces,
)

HAS_TRIMESH = importlib.util.find_spec("trimesh") is not None
HAS_NUMPY = importlib.util.find_spec("numpy") is not None
HAS_PYMESHLAB = importlib.util.find_spec("pymeshlab") is not None


class TestMeshPostprocessPure(unittest.TestCase):
    def test_resolve_target_faces_presets_and_override(self) -> None:
        self.assertEqual(resolve_target_faces("mobile"), PRESET_TARGET_FACES["mobile"])
        self.assertEqual(resolve_target_faces("standard"), 15_000)
        self.assertEqual(resolve_target_faces("high"), 30_000)
        self.assertEqual(resolve_target_faces("mobile", target_faces=8_000), 8_000)

    def test_resolve_target_faces_rejects_invalid_inputs(self) -> None:
        with self.assertRaises(ValueError):
            resolve_target_faces("ultra")
        with self.assertRaises(ValueError):
            resolve_target_faces("standard", target_faces=10)
        with self.assertRaises(ValueError):
            resolve_target_faces("standard", target_faces=True)  # type: ignore[arg-type]

    def test_compute_pivot_transform_y_up_and_z_up(self) -> None:
        translation, scale = compute_pivot_transform([1.0, 2.0, -3.0], [5.0, 6.0, 1.0], up_axis="y")
        self.assertEqual(translation, [-3.0, -2.0, 1.0])
        self.assertEqual(scale, 1.0)

        translation_z, scale_z = compute_pivot_transform(
            [0.0, 0.0, 2.0],
            [4.0, 2.0, 6.0],
            up_axis="z",
            normalize_scale=True,
        )
        self.assertEqual(translation_z, [-2.0, -1.0, -2.0])
        self.assertAlmostEqual(scale_z, 0.25)

    def test_cli_json_error_on_missing_input(self) -> None:
        buf = io.StringIO()
        with redirect_stdout(buf):
            code = main(["--input", "nonexistent_mesh_xyz.glb", "--output", "out.glb", "--json"])
        self.assertEqual(code, 1)
        payload = json.loads(buf.getvalue())
        self.assertFalse(payload["ok"])
        self.assertIn("not found", payload["error"].lower())


@unittest.skipUnless(HAS_TRIMESH and HAS_NUMPY, "requires trimesh and numpy")
class TestMeshPostprocessTrimesh(unittest.TestCase):
    def test_normalize_pivot_and_export_glb(self) -> None:
        import trimesh

        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "box.glb"
            dst = Path(tmp) / "box_out.glb"
            mesh = trimesh.creation.icosphere(subdivisions=3, radius=2.0)
            mesh.apply_translation([5.0, 3.0, -4.0])
            mesh.export(str(src))

            report = optimize_mesh(
                src,
                dst,
                preset="mobile",
                target_faces=500,
                normalize_pivot=True,
                normalize_scale=True,
            )
            self.assertTrue(dst.is_file())
            self.assertEqual(report.original_faces, len(mesh.faces))
            self.assertAlmostEqual(report.bounds_min[1], 0.0, places=4)
            self.assertAlmostEqual(report.bounds_max[1] - report.bounds_min[1], 1.0, places=3)


@unittest.skipUnless(HAS_TRIMESH and HAS_NUMPY and HAS_PYMESHLAB, "requires trimesh, numpy and pymeshlab")
class TestMeshPostprocessPymeshlab(unittest.TestCase):
    def test_pymeshlab_decimation_reduces_faces(self) -> None:
        import trimesh

        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "sphere.obj"
            dst = Path(tmp) / "sphere_low.glb"
            mesh = trimesh.creation.icosphere(subdivisions=4, radius=1.0)
            mesh.export(str(src))

            report = optimize_mesh(src, dst, target_faces=1_000)
            self.assertEqual(report.backend, "pymeshlab")
            self.assertTrue(report.decimated)
            self.assertLessEqual(report.final_faces, 1_100)


if __name__ == "__main__":
    unittest.main()

"""``worker/mesh_postprocess.py`` 的 UV / PBR 保真回归。

这一套用例盯住旧实现的缺陷：减面时只把 ``vertex_matrix`` / ``face_matrix`` 交给
PyMeshLab，UV 与材质贴图被整体丢弃，最后导出一个「标着 hasTexture 的白模」。

覆盖：
1. 贴图 GLB 经过 GLB 交付：UV 与 PBR 贴图仍在产物里；
2. 贴图 GLB 经过 OBJ + 贴图拆包：albedo / roughness / metallic 落盘，MTL 引用齐全；
3. 没有 pymeshlab 时贴图模型**不减面**，但报告明确写出 ``decimation_skipped``；
4. 无贴图模型仍然正常减面；
5. STL 交付照实说明「不含 UV / 贴图」，不谎报 ``texture_preserved``。

依赖 trimesh / numpy / Pillow 的用例全部带 ``skipUnless``：缺依赖时是 SKIP 而不是 ERROR。
"""

from __future__ import annotations

import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HAS_TRIMESH = importlib.util.find_spec("trimesh") is not None
HAS_NUMPY = importlib.util.find_spec("numpy") is not None
HAS_PIL = importlib.util.find_spec("PIL") is not None
HAS_PYMESHLAB = importlib.util.find_spec("pymeshlab") is not None

ROOT = Path(__file__).resolve().parent.parent.parent
SCRIPT = ROOT / "worker" / "mesh_postprocess.py"

REQUIRES_RUNTIME = unittest.skipUnless(
    HAS_TRIMESH and HAS_NUMPY and HAS_PIL,
    "需要 trimesh / numpy / Pillow",
)


def _textured_glb(path: Path, *, subdivisions: int = 3) -> None:
    """写一个带 UV 与 baseColor / metallicRoughness 贴图的 icosphere。"""
    import numpy as np
    import trimesh
    from PIL import Image

    sphere = trimesh.creation.icosphere(subdivisions=subdivisions)
    vertices = np.asarray(sphere.vertices, dtype=np.float64)
    faces = np.asarray(sphere.faces, dtype=np.int64)
    u = 0.5 + np.arctan2(vertices[:, 2], vertices[:, 0]) / (2 * np.pi)
    v = 0.5 - np.arcsin(np.clip(vertices[:, 1], -1.0, 1.0)) / np.pi
    albedo = Image.new("RGB", (32, 32), (201, 122, 44))
    metallic_roughness = Image.new("RGB", (32, 32), (255, 128, 32))
    material = trimesh.visual.material.PBRMaterial(
        name="fixture",
        baseColorTexture=albedo,
        metallicRoughnessTexture=metallic_roughness,
        metallicFactor=1.0,
        roughnessFactor=1.0,
    )
    mesh = trimesh.Trimesh(
        vertices=vertices,
        faces=faces,
        visual=trimesh.visual.TextureVisuals(uv=np.stack([u, v], axis=-1), material=material),
        process=False,
    )
    mesh.export(str(path))
    for image in (albedo, metallic_roughness):
        image.close()


def _plain_glb(path: Path, *, subdivisions: int = 3) -> None:
    import trimesh

    trimesh.creation.icosphere(subdivisions=subdivisions).export(str(path))


def _run_script(args: list[str], *, python: str | None = None) -> dict:
    result = subprocess.run(
        [python or sys.executable, str(SCRIPT), *args, "--json"],
        capture_output=True,
        text=True,
        timeout=240,
        cwd=str(ROOT),
    )
    if result.returncode != 0:
        raise AssertionError(f"postprocess failed: {result.stdout}\n{result.stderr}")
    return json.loads(result.stdout.strip())


@REQUIRES_RUNTIME
class MeshPostprocessTextureTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory(prefix="aigc-postprocess-")
        self.dir = Path(self.temp.name)

    def tearDown(self) -> None:
        self.temp.cleanup()

    def test_glb_delivery_keeps_uv_and_maps(self) -> None:
        source = self.dir / "in.glb"
        _textured_glb(source)
        output = self.dir / "out.glb"
        report = _run_script(["--input", str(source), "--output", str(output), "--preset", "mobile"])
        self.assertTrue(report["texture_input"])
        self.assertTrue(report["texture_preserved"])

        import trimesh

        back = trimesh.load(str(output), force="mesh", process=False)
        uv = getattr(back.visual, "uv", None)
        self.assertIsNotNone(uv, "GLB 产物必须保留 UV")
        material = getattr(back.visual, "material", None)
        self.assertIsNotNone(getattr(material, "baseColorTexture", None), "GLB 产物必须保留 albedo 贴图")

    def test_textured_mesh_is_not_decimated_without_pymeshlab(self) -> None:
        """没有保 UV 减面能力时，宁可保留面数并说明原因，也不偷偷丢贴图。"""
        if HAS_PYMESHLAB:
            self.skipTest("运行环境装了 pymeshlab；降级语义只在缺少它的环境可复现")
        source = self.dir / "in.glb"
        _textured_glb(source, subdivisions=4)
        output = self.dir / "out.glb"
        report = _run_script([
            "--input", str(source),
            "--output", str(output),
            "--target-faces", "400",
        ])
        self.assertFalse(report["decimated"])
        self.assertEqual(report["decimation_skipped"], "pymeshlab-missing")
        self.assertTrue(report["texture_preserved"])
        self.assertIn("pymeshlab", report["note"])

    def test_obj_delivery_writes_texture_pack(self) -> None:
        source = self.dir / "in.glb"
        _textured_glb(source)
        output = self.dir / "out.obj"
        report = _run_script([
            "--input", str(source),
            "--output", str(output),
            "--format", "obj",
            "--texture-pack",
        ])
        self.assertEqual(report["output_format"], "obj")
        names = set(report["texture_files"])
        self.assertIn("albedo.png", names)
        self.assertIn("roughness.png", names)
        self.assertIn("metallic.png", names)
        for name in [*report["texture_files"], *report["companions"]]:
            self.assertTrue((self.dir / name).is_file(), f"{name} 应已落盘")
        # 脚本不知道 Host 的最终归档名，MTL 用 __STEM__ 占位，由 Host 落盘时改写。
        self.assertEqual(report["companions"], ["__STEM__.mtl"])
        mtl = (self.dir / "__STEM__.mtl").read_text(encoding="utf-8")
        self.assertIn("map_Kd albedo.png", mtl)
        self.assertIn("map_Pr roughness.png", mtl)
        self.assertIn("map_Pm metallic.png", mtl)
        obj = (self.dir / "out.obj").read_text(encoding="utf-8")
        self.assertIn("vt ", obj, "OBJ 必须保留 UV")
        self.assertIn("mtllib __STEM__.mtl", obj, "OBJ 的 mtllib 引用必须与 MTL 同名")

    def test_stl_delivery_reports_texture_loss(self) -> None:
        source = self.dir / "in.glb"
        _textured_glb(source)
        output = self.dir / "out.stl"
        report = _run_script(["--input", str(source), "--output", str(output), "--format", "stl"])
        self.assertEqual(report["output_format"], "stl")
        self.assertFalse(report["texture_preserved"])
        self.assertIn("STL", report["note"])

    def test_uv_v_axis_not_flipped(self) -> None:
        """trimesh 内部 UV 已是左下角约定，OBJ 往返与 OBJ 导出不得额外做 1-v 翻转。"""
        import numpy as np
        import trimesh
        from PIL import Image

        source = self.dir / "asym.glb"
        sphere = trimesh.creation.icosphere(subdivisions=3)
        vertices = np.asarray(sphere.vertices, dtype=np.float64)
        faces = np.asarray(sphere.faces, dtype=np.int64)
        u = np.linspace(0.1, 0.9, len(vertices))
        # 非对称 V 区间 [0.1, 0.3]（均值 ~0.2）；若被错误翻成 1-v，均值会跳到 ~0.8。
        v = np.linspace(0.1, 0.3, len(vertices))
        albedo = Image.new("RGB", (16, 16), (120, 180, 220))
        material = trimesh.visual.material.PBRMaterial(name="asym", baseColorTexture=albedo)
        trimesh.Trimesh(
            vertices=vertices,
            faces=faces,
            visual=trimesh.visual.TextureVisuals(uv=np.stack([u, v], axis=-1), material=material),
            process=False,
        ).export(str(source))
        albedo.close()

        glb_out = self.dir / "asym-out.glb"
        _run_script(["--input", str(source), "--output", str(glb_out), "--target-faces", "400"])
        back_glb = trimesh.load(str(glb_out), force="mesh", process=False)
        self.assertLess(float(np.mean(back_glb.visual.uv[:, 1])), 0.4, "GLB 产物 UV 的 V 轴被意外翻转")

        obj_out = self.dir / "asym-out.obj"
        _run_script([
            "--input", str(source),
            "--output", str(obj_out),
            "--format", "obj",
            "--target-faces", "400",
        ])
        back_obj = trimesh.load(str(obj_out), force="mesh", process=False)
        self.assertLess(float(np.mean(back_obj.visual.uv[:, 1])), 0.4, "OBJ 产物 UV 的 V 轴被意外翻转")

    def test_plain_mesh_still_decimates(self) -> None:
        source = self.dir / "plain.glb"
        _plain_glb(source, subdivisions=4)
        output = self.dir / "plain-out.glb"
        report = _run_script(["--input", str(source), "--output", str(output), "--target-faces", "500"])
        self.assertTrue(report["decimated"])
        self.assertLessEqual(report["final_faces"], report["original_faces"])
        self.assertFalse(report["texture_input"])

    def test_format_must_match_extension(self) -> None:
        source = self.dir / "in.glb"
        _textured_glb(source)
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "--input", str(source), "--output", str(self.dir / "x.fbx"),
             "--format", "glb", "--json"],
            capture_output=True,
            text=True,
            timeout=60,
            cwd=str(ROOT),
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("must end with", result.stdout)


if __name__ == "__main__":
    unittest.main()

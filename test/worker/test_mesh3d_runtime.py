"""Offline 3D runtime boundaries, real trimesh export, hashes and LRU safety."""
from pathlib import Path
import hashlib
import importlib.util
import tempfile
import unittest
from unittest import mock

from support import DaemonUnitTest
from worker.inference import mesh3d
from worker.errors import LoadError, RequestError


class Mesh3dRuntimeTest(DaemonUnitTest):
    def test_conditioner_legacy_key_mapping_is_target_aware(self):
        class Tensor:
            shape = (4, 2)
            def chunk(self, count, dim):
                return ('gate-half', 'up-half')
        prefix = 'main_image_encoder.model.encoder.layer.0.'
        state = {prefix + 'attention.attention.query.weight': 'query',
                 prefix + 'mlp.weights_in.weight': Tensor(),
                 prefix + 'mlp.weights_out.bias': 'down'}
        expected = [prefix + suffix for suffix in ('attention.q_proj.weight', 'mlp.gate_proj.weight',
                                                   'mlp.up_proj.weight', 'mlp.down_proj.bias')]
        mapped = mesh3d.conditioner_state_for(state, expected)
        self.assertEqual(mapped, dict(zip(expected, ('query', 'gate-half', 'up-half', 'down'))))
        self.assertEqual(mesh3d.conditioner_state_for(state, state), state)
        self.assertIn(prefix + 'attention.attention.query.weight', mesh3d.conditioner_state_for(state, []))

    def test_conditioner_rejects_projection_collision_and_odd_fused_tensor(self):
        class OddTensor:
            shape = (3, 2)
        with self.assertRaises(LoadError):
            mesh3d.conditioner_state_for({'x.mlp.weights_in.weight': OddTensor()},
                                        ['x.mlp.gate_proj.weight', 'x.mlp.up_proj.weight'])
        with self.assertRaises(LoadError):
            mesh3d.conditioner_state_for({'x.attention.q_proj.weight': 1,
                                         'x.attention.attention.query.weight': 2},
                                        ['x.attention.q_proj.weight'])

    def test_shape_runtime_does_not_import_optional_pymeshlab_initializer(self):
        import sys
        fake_root = Path(tempfile.gettempdir()) / 'mesh3d-runtime-test'
        packages = []
        # Use real package specs but isolate module registration to this scope.
        with mock.patch('worker.inference.game_ops._ensure_pip_packages', side_effect=lambda items, **_: packages.extend(items)), mock.patch(
            'worker.inference.game_ops._ensure_archive_repo', return_value=fake_root
        ), mock.patch('worker.inference.game_ops._runtime_cache_root', return_value=fake_root), mock.patch.dict(sys.modules):
            for name in list(sys.modules):
                if name == 'hy3dgen' or name.startswith('hy3dgen.'):
                    sys.modules.pop(name)
            old_path = list(sys.path)
            try:
                mesh3d.prepare_runtime()
                self.assertNotIn('pymeshlab', [name for name, _ in packages])
                self.assertEqual(sys.modules['hy3dgen.shapegen'].__path__, [str(fake_root / 'hy3dgen' / 'shapegen')])
                self.assertNotIn('hy3dgen.shapegen.postprocessors', sys.modules)
            finally:
                sys.path[:] = old_path

    @unittest.skipUnless(importlib.util.find_spec('torch'), 'torch required')
    def test_fused_swiglu_split_preserves_forward_values(self):
        import torch
        generator = torch.Generator().manual_seed(17)
        source = torch.randn(2, 3, generator=generator)
        weight = torch.randn(8, 3, generator=generator)
        bias = torch.randn(8, generator=generator)
        fused = torch.nn.functional.linear(source, weight, bias)
        gate, up = fused.chunk(2, dim=-1)
        expected = torch.nn.functional.silu(gate) * up
        mapped = mesh3d.conditioner_state_for({'x.mlp.weights_in.weight': weight, 'x.mlp.weights_in.bias': bias},
                                            ['x.mlp.gate_proj.weight', 'x.mlp.up_proj.weight',
                                             'x.mlp.gate_proj.bias', 'x.mlp.up_proj.bias'])
        actual = torch.nn.functional.silu(torch.nn.functional.linear(source, mapped['x.mlp.gate_proj.weight'], mapped['x.mlp.gate_proj.bias']))
        actual *= torch.nn.functional.linear(source, mapped['x.mlp.up_proj.weight'], mapped['x.mlp.up_proj.bias'])
        torch.testing.assert_close(actual, expected)

    def test_checksum_rejects_corrupt_asset(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "weights"
            path.write_bytes(b"original")
            expected = hashlib.sha256(b"original").hexdigest()
            mesh3d.verified_file(path, expected)
            path.write_bytes(b"corrupt")
            with self.assertRaises(LoadError):
                mesh3d.verified_file(path, expected)

    def test_lru_only_evicts_owned_revision_directories(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            old, keep, unrelated = root / ("a" * 40), root / ("b" * 40), root / "user-models"
            for path in (old, keep, unrelated):
                path.mkdir()
                (path / "weights").write_bytes(b"1234567890")
            mesh3d.prune_cache(root, keep=keep, incoming=10, limit=10)
            self.assertFalse(old.exists())
            self.assertTrue(keep.exists())
            self.assertTrue(unrelated.exists())

    def test_download_uses_pinned_revision_and_checks_every_file(self):
        with tempfile.TemporaryDirectory() as directory:
            spec = {"repo": "example/mini", "revision": "c" * 40, "config": "config.yaml",
                    "files": [{"path": "config.yaml", "sha256": hashlib.sha256(b"config").hexdigest()}]}
            config = Path(directory) / "config.yaml"
            config.write_bytes(b"config")
            download = mock.Mock(return_value=str(config))
            with mock.patch.object(mesh3d, "asset_manifest", return_value=spec), mock.patch(
                "worker.inference.game_ops._runtime_cache_root", return_value=Path(directory) / "cache"
            ):
                self.assertEqual(mesh3d.prepare_assets(download=download), config)
            self.assertEqual(download.call_args.kwargs["revision"], "c" * 40)

    @unittest.skipUnless(importlib.util.find_spec("PIL"), "Pillow required")
    def test_alpha_content_rejects_opaque_and_empty_images(self):
        from PIL import Image
        for alpha in (0, 255):
            with Image.new("RGBA", (256, 256), (100, 100, 100, alpha)) as image:
                with self.assertRaises(RequestError):
                    mesh3d.validate_source(image)
        with Image.new("RGBA", (256, 256), (0, 0, 0, 0)) as image:
            image.putpixel((100, 100), (100, 100, 100, 255))
            mesh3d.validate_source(image)

    @unittest.skipUnless(importlib.util.find_spec("trimesh") and importlib.util.find_spec("fast_simplification"), "trimesh required")
    def test_real_mesh_simplifies_exports_and_reloads(self):
        import io
        import trimesh
        mesh = trimesh.creation.icosphere(subdivisions=3)
        result = mesh3d.export_geometry(mesh, target_faces=1000, max_bytes=1024 * 1024)
        self.assertLessEqual(result["triangles"], 1000)
        loaded = trimesh.load(io.BytesIO(result["data"]), file_type="glb", force="mesh")
        self.assertEqual(len(loaded.faces), result["triangles"])
        self.assertTrue(loaded.is_watertight)
        with self.assertRaises(LoadError):
            mesh3d.export_geometry(mesh, target_faces=1000, max_bytes=16)

    def test_pbr_assets_fail_closed_when_hashes_not_pinned(self):
        manifest = mesh3d.asset_manifest()
        self.assertEqual(len(manifest["pbrModels"]["hunyuan3d-2.1"]["revision"]), 40)
        self.assertGreaterEqual(len(manifest["pbrModels"]["hunyuan3d-2.1"]["files"]), 20)
        unpinned = {"pbrModels": {"hunyuan3d-2.1": {"repo": "tencent/Hunyuan3D-2.1", "revision": "", "files": []}}}
        with mock.patch.object(mesh3d, "asset_manifest", return_value=unpinned):
            with self.assertRaises(LoadError) as ctx:
                mesh3d.prepare_pbr_assets("hunyuan3d-2.1")
            self.assertIn("SHA-256", str(ctx.exception))

    def test_pbr_runner_requires_precompiled_ops_and_unloads_between_stages(self):
        events = []

        class FakeMesh:
            vertices = [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]]
            faces = [[0, 1, 2]]
            vertex_normals = [[0.0, 0.0, 1.0]] * 3
            visual = type("V", (), {"material": object()})()

            def remove_unreferenced_vertices(self):
                pass

            def export(self, file_type="glb"):
                return b"glTF" + b"\x00" * 32

        class FakeShapePipe:
            def __call__(self, **kwargs):
                events.append("shape_run")
                kwargs["callback"](0, 0, None)
                return [FakeMesh()]

        class FakePaintPipe:
            def __call__(self, mesh, image=None):
                events.append("paint_run")
                return mesh

        fake_cuda = type("FakeCuda", (), {
            "is_available": staticmethod(lambda: True),
            "mem_get_info": staticmethod(lambda: (22 * 1024**3, 24 * 1024**3)),
            "reset_peak_memory_stats": staticmethod(lambda: None),
            "empty_cache": staticmethod(lambda: events.append("empty_cache")),
        })
        fake_torch = type("FakeTorch", (), {
            "cuda": fake_cuda,
            "float16": "fp16",
            "Generator": lambda device=None: type("G", (), {"manual_seed": lambda self, s: self})(),
        })
        fake_img = type("FakeImg", (), {
            "mode": "RGBA",
            "getchannel": lambda self, ch: type("A", (), {"getextrema": lambda self: (0, 255), "close": lambda self: None})(),
        })()

        # 缺少预编译 custom_rasterizer 时必须在加载模型前拒绝
        import sys
        with mock.patch.dict(sys.modules, {"torch": fake_torch}), \
                mock.patch.object(mesh3d, "has_pbr_ops", return_value=False):
            with self.assertRaises(LoadError) as ctx:
                mesh3d.run_mesh3d(fake_img, model_id="hunyuan3d-2.1", texture=True)
            self.assertIn("custom_rasterizer", str(ctx.exception))

        # 具备预编译扩展时：Shape -> 卸载清显存 -> Paint -> 卸载清显存
        events.clear()
        steps = []
        with mock.patch.dict(sys.modules, {"torch": fake_torch}), \
                mock.patch.object(mesh3d, "has_pbr_ops", return_value=True), \
                mock.patch.object(mesh3d, "prepare_pbr_assets", return_value={"shape_dir": Path("s"), "paint_dir": Path("p")}), \
                mock.patch.object(mesh3d, "load_pbr_shape_pipeline", return_value=FakeShapePipe()), \
                mock.patch.object(mesh3d, "load_pbr_paint_pipeline", return_value=FakePaintPipe()):
            result = mesh3d.run_mesh3d(
                fake_img,
                model_id="hunyuan3d-2.1",
                texture=True,
                report_step=lambda s, t: steps.append((s, t)),
            )
        self.assertTrue(result["hasTexture"])
        self.assertEqual(result["materials"], 1)
        self.assertEqual(events, ["shape_run", "empty_cache", "paint_run", "empty_cache"])
        self.assertGreaterEqual(len(steps), 3)


if __name__ == "__main__":
    unittest.main()

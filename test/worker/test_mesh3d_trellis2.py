"""TRELLIS.2 protocol, pinned assets, honest capabilities and cleanup; no GPU downloads."""
from __future__ import annotations

import hashlib
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest import mock

from support import DaemonUnitTest, d, fake_pil_for, FakePILImage, make_reference
from worker.errors import LoadError
from worker.inference import trellis2
from worker.observability.capabilities import mesh3d_capabilities


class Trellis2Test(DaemonUnitTest):
    def test_manifest_pins_only_required_512_models_and_auxiliary_weights(self):
        spec = trellis2.asset_manifest()
        self.assertEqual(spec["pipelineType"], "512")
        self.assertEqual(len(spec["sourceRevision"]), 40)
        self.assertEqual(len(spec["sourceSha256"]), 64)
        self.assertEqual(len(spec["modelPaths"]), 6)
        self.assertIn("plyfile", spec["requiresOps"])
        self.assertFalse(any("1024" in path for path in spec["modelPaths"].values()))
        for repo in spec["repositories"].values():
            self.assertEqual(len(repo["revision"]), 40)
            for entry in repo["files"]:
                self.assertEqual(len(entry["sha256"]), 64)
                self.assertGreater(entry["bytes"], 0)
        encoder = spec["repositories"]["encoder"]
        self.assertEqual(encoder["originalRepo"], "facebook/dinov3-vitl16-pretrain-lvd1689m")
        weight = next(item for item in encoder["files"] if item["path"] == "model.safetensors")
        self.assertEqual(weight["sha256"], "dcb2e45127cccbf1601e5f42fef165eea275c8e5213197e8dcf3f48822718179")

    def test_discovery_does_not_execute_package_initializers(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            package = root / "native_probe"
            package.mkdir()
            (package / "__init__.py").write_text("raise RuntimeError('must never import')", encoding="utf-8")
            (package / "_C.py").write_text("raise RuntimeError('must never import')", encoding="utf-8")
            with mock.patch.object(sys, "path", [str(root), *sys.path]):
                self.assertTrue(trellis2._find_without_import("native_probe._C"))
                self.assertFalse(trellis2._find_without_import("native_probe.missing"))
            self.assertNotIn("native_probe", sys.modules)

    def test_capabilities_only_offer_the_model_when_its_own_runtime_exists(self):
        self.assertEqual([item["id"] for item in mesh3d_capabilities(pbr=True)["models"]], ["hunyuan3d-2mini", "hunyuan3d-2.1"])
        caps = mesh3d_capabilities(trellis2=True)
        self.assertTrue(caps["pbr"])
        self.assertEqual([item["id"] for item in caps["models"]], ["hunyuan3d-2mini", "trellis2-4b"])
        with mock.patch.object(trellis2, "_find_without_import", return_value=False):
            self.assertFalse(trellis2.runtime_available())

    def test_worker_accepts_trellis2_contract(self):
        self.contract_config()
        body = {"tool": "mesh3d", "mesh3d": {"model": "trellis2-4b", "texture": True}, "reference": make_reference()}
        with mock.patch.dict(sys.modules, fake_pil_for(FakePILImage((512, 512), mode="RGBA"))):
            pipeline, repo, tasks, tool = d.validate_generate_spec(body)
        self.assertEqual(repo, "microsoft/TRELLIS.2-4B")
        self.assertTrue(pipeline["mesh3d"]["texture"])
        self.assertTrue(pipeline["mesh3d"]["implemented"])
        self.assertEqual(len(tasks), 1)
        self.assertEqual(tool, "mesh3d")

    def test_asset_downloads_pin_every_repo_and_reject_tampering(self):
        contents = b"verified weights"
        entry = {"path": "model.bin", "bytes": len(contents), "sha256": hashlib.sha256(contents).hexdigest()}
        spec = {"sourceRevision": "a" * 40, "repositories": {key: {"repo": f"test/{key}", "revision": char * 40, "files": [entry]} for key, char in [("main", "b"), ("decoder", "c"), ("encoder", "d")]}}
        with tempfile.TemporaryDirectory() as directory:
            def download(**kwargs):
                path = Path(kwargs["local_dir"]) / kwargs["filename"]
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(contents)
                return str(path)
            mocked = mock.Mock(side_effect=download)
            with mock.patch.object(trellis2, "asset_manifest", return_value=spec), mock.patch("worker.inference.game_ops._runtime_cache_root", return_value=Path(directory)):
                trellis2.prepare_assets(download=mocked)
                self.assertEqual([call.kwargs["revision"] for call in mocked.call_args_list], ["b" * 40, "c" * 40, "d" * 40])
                bad = Path(directory) / "bad.bin"
                bad.write_bytes(b"corrupt")
                with self.assertRaises(LoadError):
                    trellis2.prepare_assets(download=lambda **_: str(bad))

    def test_pipeline_uses_strict_local_weights_and_never_loads_background_model(self):
        spec = trellis2.asset_manifest()
        main_config = {"args": {}}
        for stage in ("sparse_structure", "shape_slat", "tex_slat"):
            main_config["args"][f"{stage}_sampler"] = {"name": "FakeSampler", "args": {}, "params": {"steps": 99}}
        for stage in ("shape_slat", "tex_slat"):
            main_config["args"][f"{stage}_normalization"] = {}
        strict = []
        class FakeModel:
            def load_state_dict(self, state, *, strict):
                self.strict = strict
            def eval(self):
                strict.append(self.strict)
        factory = mock.Mock(side_effect=lambda **kwargs: kwargs)
        encoder = mock.Mock(return_value=types.SimpleNamespace(model=types.SimpleNamespace(layer=[])))
        mods = {"trellis2": types.SimpleNamespace(models=types.SimpleNamespace(FakeModel=FakeModel)),
                "trellis2.pipelines": types.SimpleNamespace(Trellis2ImageTo3DPipeline=factory, samplers=types.SimpleNamespace(FakeSampler=lambda: "sampler")),
                "trellis2.modules.image_feature_extractor": types.SimpleNamespace(DinoV3FeatureExtractor=encoder),
                "safetensors.torch": types.SimpleNamespace(load_file=lambda path: {})}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "main").mkdir()
            (root / "main" / "pipeline.json").write_text(json.dumps(main_config))
            for relative in spec["modelPaths"].values():
                path = (root / relative).with_suffix(".json")
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(json.dumps({"name": "FakeModel", "args": {}}))
            with mock.patch.dict(sys.modules, mods):
                result = trellis2.load_pipeline(root)
            self.assertEqual(strict, [True] * 6)
            self.assertIsNone(result["rembg_model"])
            self.assertTrue(result["low_vram"])
            self.assertEqual(result["default_pipeline_type"], "512")
            encoder.assert_called_once_with(model_name=str(root / "encoder"), image_size=512)

    def test_runner_releases_cuda_on_success_and_failure(self):
        spec = {**trellis2.asset_manifest(), "steps": 2}
        events = []
        alpha = types.SimpleNamespace(getextrema=lambda: (0, 255), close=lambda: None)
        image = types.SimpleNamespace(mode="RGBA", getchannel=lambda name: alpha)
        pipe = types.SimpleNamespace(cuda=lambda: events.append("cuda"))
        for stage in ("sparse_structure", "shape_slat", "tex_slat"):
            setattr(pipe, f"{stage}_sampler", types.SimpleNamespace(sample_once=lambda: None))
        def inference(*args, **kwargs):
            self.assertEqual(kwargs["pipeline_type"], "512")
            for stage in ("sparse_structure", "shape_slat", "tex_slat"):
                for _ in range(2):
                    getattr(pipe, f"{stage}_sampler").sample_once()
            return [types.SimpleNamespace(faces=[1])]
        pipe.run = inference
        cuda = types.SimpleNamespace(is_available=lambda: True, mem_get_info=lambda: (20 * 1024**3, 24 * 1024**3),
                                     reset_peak_memory_stats=lambda: events.append("reset"), empty_cache=lambda: events.append("clear"))
        steps = []
        with mock.patch.dict(sys.modules, {"torch": types.SimpleNamespace(cuda=cuda)}), mock.patch.object(trellis2, "asset_manifest", return_value=spec), \
                mock.patch.object(trellis2, "runtime_available", return_value=True), mock.patch.object(trellis2, "prepare_assets", return_value=Path("local")), \
                mock.patch.object(trellis2, "load_pipeline", return_value=pipe), mock.patch.object(trellis2, "export_mesh", return_value={"data": b"glTF"}) as export:
            result = trellis2.run_trellis2(image, report_step=lambda step, total: steps.append((step, total)))
            self.assertEqual(result["data"], b"glTF")
            self.assertEqual(steps[-1], (8, 8))
            self.assertEqual(events[-1], "clear")
            export.side_effect = RuntimeError("baking failed")
            with self.assertRaisesRegex(RuntimeError, "baking failed"):
                trellis2.run_trellis2(image)
            self.assertEqual(events[-1], "clear")
        with mock.patch.object(trellis2, "runtime_available", return_value=False), mock.patch.object(trellis2, "prepare_assets") as assets:
            with self.assertRaisesRegex(LoadError, "独立"):
                trellis2.run_trellis2(image)
            assets.assert_not_called()

    @unittest.skipUnless(importlib.util.find_spec("torch"), "torch required")
    def test_missing_rope_cache_uses_generated_buffer_and_learned_keys_stay_strict(self):
        import torch
        model = torch.nn.Linear(2, 2)
        model.register_buffer("rope_phases", torch.ones((3, 2), dtype=torch.complex64))
        state = {key: value for key, value in model.state_dict().items() if key != "rope_phases"}
        patched = trellis2.checkpoint_state_for(model, state, "SparseStructureFlowModel")
        self.assertIs(patched["rope_phases"], model.rope_phases)
        model.load_state_dict(patched, strict=True)
        with self.assertRaises(RuntimeError):
            model.load_state_dict({key: value for key, value in patched.items() if key != "weight"}, strict=True)
        self.assertIs(trellis2.checkpoint_state_for(model, state, "OtherModel"), state)
        self.assertNotIn("rope_phases", state)

    @unittest.skipUnless(importlib.util.find_spec("torch"), "torch required")
    def test_dinov3_nested_layers_keep_pre_norm_feature_values(self):
        import torch
        image = torch.arange(12, dtype=torch.float32).reshape(1, 3, 4)
        embedding = lambda image, **_: image.transpose(1, 2)
        layers = [lambda hidden, **_: hidden + 1, lambda hidden, **_: hidden * 2]
        base = {"embeddings": mock.Mock(side_effect=embedding), "rope_embeddings": lambda _: (None, None)}
        base["embeddings"].patch_embeddings = types.SimpleNamespace(weight=torch.zeros(1))
        old = types.SimpleNamespace(**base, layer=layers)
        nested = types.SimpleNamespace(**base, model=types.SimpleNamespace(layer=layers), norm=mock.Mock(side_effect=AssertionError("learned norm must not run")))
        old_features = trellis2.extract_dinov3_features(types.SimpleNamespace(model=old), image)
        new_features = trellis2.extract_dinov3_features(types.SimpleNamespace(model=nested), image)
        torch.testing.assert_close(old_features, new_features)
        nested.norm.assert_not_called()

    @unittest.skipUnless(importlib.util.find_spec("trimesh") and importlib.util.find_spec("PIL"), "trimesh/Pillow required")
    def test_baked_export_keeps_embedded_pbr_materials_and_obeys_size_limit(self):
        import io
        import numpy as np
        import trimesh
        from PIL import Image
        mesh = trimesh.creation.icosphere(subdivisions=1)
        pixels = Image.new("RGB", (2, 2), (180, 120, 40))
        mesh.visual = trimesh.visual.TextureVisuals(
            uv=np.zeros((len(mesh.vertices), 2)),
            material=trimesh.visual.material.PBRMaterial(baseColorTexture=pixels, metallicRoughnessTexture=pixels),
        )
        bake = mock.Mock(return_value=mesh)
        voxel = types.SimpleNamespace(vertices="vertices", faces="faces", attrs="attrs", coords="coords", layout="layout", voxel_size=1 / 512)
        with mock.patch.dict(sys.modules, {"o_voxel": types.SimpleNamespace(postprocess=types.SimpleNamespace(to_glb=bake))}):
            result = trellis2.export_mesh(voxel, target_faces=1000, texture=True, texture_size=2048, max_bytes=1024 * 1024)
            self.assertTrue(result["hasTexture"])
            loaded = trimesh.load(io.BytesIO(result["data"]), file_type="glb", force="mesh")
            self.assertIsNotNone(loaded.visual.material.baseColorTexture)
            self.assertIsNotNone(loaded.visual.material.metallicRoughnessTexture)
            self.assertEqual(bake.call_args.kwargs["decimation_target"], 1000)
            self.assertFalse(bake.call_args.kwargs["remesh"])
            with self.assertRaises(LoadError):
                trellis2.export_mesh(voxel, target_faces=1000, texture=True, texture_size=2048, max_bytes=16)


if __name__ == "__main__":
    unittest.main()

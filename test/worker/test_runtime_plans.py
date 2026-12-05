"""Fixed snapshot loading: version/topology before download, manifest integrity,
mounted weights and no fallback to mutable sources. No GPU packages required."""
from __future__ import annotations

import hashlib
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

from support import DaemonUnitTest
from worker.inference.loaders.base import ModelLoader, LoadContext
from worker.inference.loaders.diffusers import DiffusersLoader
from worker.observability.capabilities import capabilities_payload


class MaintainedPlanTest(DaemonUnitTest):
    def setUp(self):
        super().setUp()
        self.temp = tempfile.TemporaryDirectory(prefix="aigc-plan-worker-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        data = b'{"_class_name":"Fixture"}'
        (self.root / "model_index.json").write_bytes(data)
        sha1 = hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()
        weights = b"immutable-weights"
        (self.root / "model.safetensors").write_bytes(weights)
        self.spec = {"loader": "flux2", "base": "test/model", "maintainedPlan": {
            "engine": "diffusers", "version": "0.43.0", "gpu": {"count": 2},
            "repo": "test/model", "revision": "a" * 40, "files": [
                {"path": "model_index.json", "bytes": len(data), "hash": {"algorithm": "git-sha1", "value": sha1}},
                {"path": "model.safetensors", "bytes": len(weights), "hash": {"algorithm": "sha256", "value": hashlib.sha256(weights).hexdigest()}},
            ]}}
        self.cache = mock.Mock()
        self.cache.resolve_local_model.return_value = None
        self.ctx = LoadContext(cache=self.cache, log=lambda *_: None, error_cls=RuntimeError,
                               request_error_cls=ValueError, release_gpu=lambda: None)
        self.loader = ModelLoader()
        cuda = types.SimpleNamespace(is_available=lambda: True, device_count=lambda: 2)
        self.addCleanup(mock.patch.stopall)
        mock.patch.dict("sys.modules", {"torch": types.SimpleNamespace(cuda=cuda)}).start()
        mock.patch("importlib.metadata.version", return_value="0.43.0").start()
        self.download = mock.patch("hub_download.hub_snapshot_download", return_value=str(self.root)).start()

    def test_exact_snapshot_manifest_and_local_loading(self):
        # Windows runner 会把 Temp 目录交给 8.3 短路径（RUNNER~1），而 prepare_base
        # 返回解析后的长路径；比较路径语义而不是原始字符串。
        self.assertEqual(Path(self.loader.prepare_base(self.spec, self.ctx)).resolve(), self.root.resolve())
        self.download.assert_called_once_with("test/model", revision="a" * 40,
                                              allow_patterns=["model_index.json", "model.safetensors"], log=self.ctx.log)
        self.cache.prefetch_weights.assert_not_called()

    def test_mount_integrity_checked_without_network(self):
        self.cache.resolve_local_model.return_value = str(self.root)
        self.assertEqual(Path(self.loader.prepare_base(self.spec, self.ctx)).resolve(), self.root.resolve())
        self.download.assert_not_called()
        (self.root / "model.safetensors").write_bytes(b"X" * len(b"immutable-weights"))
        with self.assertRaisesRegex(RuntimeError, "校验失败"):
            self.loader.prepare_base(self.spec, self.ctx)

    def test_missing_file_does_not_fall_back(self):
        (self.root / "model.safetensors").unlink()
        with self.assertRaisesRegex(RuntimeError, "不完整"):
            self.loader.prepare_base(self.spec, self.ctx)
        self.cache.prefetch_weights.assert_not_called()

    def test_wrong_version_fails_before_download(self):
        with mock.patch("importlib.metadata.version", return_value="0.44.0"):
            with self.assertRaisesRegex(RuntimeError, "diffusers"):
                self.loader.prepare_base(self.spec, self.ctx)
        self.download.assert_not_called()

    def test_wrong_topology_fails_before_download(self):
        torch = types.SimpleNamespace(cuda=types.SimpleNamespace(is_available=lambda: True, device_count=lambda: 1))
        with mock.patch.dict("sys.modules", {"torch": torch}):
            with self.assertRaisesRegex(RuntimeError, "GPU 数量"):
                self.loader.prepare_base(self.spec, self.ctx)
        self.download.assert_not_called()

    def test_invalid_paths_and_floating_revision_rejected(self):
        for name in ("../secret", "/absolute", "C:/absolute", "a\\b"):
            self.spec["maintainedPlan"]["files"][0]["path"] = name
            with self.assertRaisesRegex(ValueError, "非法文件路径"):
                self.loader.prepare_base(self.spec, self.ctx)
        self.download.assert_not_called()
        self.spec["maintainedPlan"]["revision"] = "main"
        with self.assertRaisesRegex(ValueError, "仓库版本"):
            self.loader.prepare_base(self.spec, self.ctx)

    def test_cpu_offload_does_not_silently_fall_back(self):
        pipe = mock.Mock(spec=["to"])
        with self.assertRaisesRegex(RuntimeError, "cpuOffload"):
            DiffusersLoader._place_pipe(pipe, {**self.spec, "cpuOffload": True}, used_device_map=False, log=lambda *_: None)
        pipe.to.assert_not_called()

    def test_capability_is_explicit(self):
        self.assertIs(capabilities_payload()["maintained_plans"], True)


if __name__ == "__main__":
    unittest.main()

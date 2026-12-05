"""ADR-4 offline coverage: two-level cache, hash cache, dtype, offload, RAM gate.

No torch/diffusers/GPU is required.  Fakes only cover the exact APIs the worker
uses so these tests can run in CI and on the local Windows shell.
"""

from __future__ import annotations

import hashlib
import os
import sys
import tempfile
import types
import unittest
import weakref
from pathlib import Path
from unittest import mock

from support import DaemonUnitTest, d

import worker.inference.cache_policy as cache_policy
import worker.inference.loaders.base as base_loader
import worker.inference.loaders.diffusers as diffusers_loader
from worker.execution_report import execution_report_of_spec
from worker.inference import policy
from worker.inference.loaders.base import FileHashCache, LoadContext
from worker.inference.loaders.diffusers import (
    FLUX2_LORA_ADAPTER,
    STYLE_LORA_ADAPTER,
    ZImageLoader,
    remember_loaded_adapters,
    switch_pipeline_adapters,
)


class PipelineCacheKeyTest(unittest.TestCase):
    def test_adapter_fields_are_removed_from_base_key(self) -> None:
        first = {
            "loader": "flux2",
            "base": "org/model",
            "quantization": {"scheme": "gguf"},
            "styleLora": {"repo": "org/style", "weight": "a.safetensors"},
        }
        second = {
            **first,
            "styleLora": {"repo": "org/style", "weight": "b.safetensors"},
        }
        first_base, first_adapter = cache_policy.split_pipeline_cache_keys(first)
        second_base, second_adapter = cache_policy.split_pipeline_cache_keys(second)
        self.assertEqual(first_base, second_base)
        self.assertNotEqual(first_adapter, second_adapter)

    def test_base_changing_fields_change_base_key(self) -> None:
        base = {"loader": "flux2", "base": "org/model", "cpuOffload": False}
        comparisons = (
            {**base, "base": "org/other"},
            {**base, "cpuOffload": True},
            {**base, "quantization": {"scheme": "gguf"}},
            {**base, "accel": {"vaeTiling": True}},
        )
        key = cache_policy.split_pipeline_cache_keys(base)[0]
        for changed in comparisons:
            self.assertNotEqual(cache_policy.split_pipeline_cache_keys(changed)[0], key)

    def test_null_and_empty_adapter_fields_normalize_to_none(self) -> None:
        self.assertEqual(
            cache_policy.split_pipeline_cache_keys({"loader": "flux2", "lora": None})[1],
            cache_policy.split_pipeline_cache_keys({"loader": "flux2"})[1],
        )
        self.assertEqual(
            cache_policy.split_pipeline_cache_keys(
                {"loader": "flux2", "styleLoras": []}
            )[1],
            cache_policy.split_pipeline_cache_keys({"loader": "flux2"})[1],
        )

    def test_combined_key_tracks_both_parts(self) -> None:
        base, adapter = cache_policy.split_pipeline_cache_keys(
            {"loader": "flux2", "base": "org/model", "lora": {"repo": "x", "weight": "y"}}
        )
        self.assertEqual(
            cache_policy.combined_pipeline_key(base, adapter),
            cache_policy.combined_pipeline_key(base, adapter),
        )
        self.assertNotEqual(
            cache_policy.combined_pipeline_key(base, adapter),
            cache_policy.combined_pipeline_key(base, "{}"),
        )


class FileHashCacheTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory(prefix="aigc-hash-cache-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.cache_path = self.root / "index.json"
        self.file = self.root / "weights.bin"
        self.file.write_bytes(b"AAAA")

    def _cache(self) -> FileHashCache:
        return FileHashCache(self.cache_path)

    def test_same_identity_uses_memory_hit(self) -> None:
        cache = self._cache()
        expected = hashlib.sha256(b"AAAA").hexdigest()
        with mock.patch.object(
            base_loader, "_hash_file_sha256", wraps=base_loader._hash_file_sha256
        ) as hasher:
            self.assertEqual(cache.cached_sha256(self.file), expected)
            self.assertEqual(cache.cached_sha256(self.file), expected)
        self.assertEqual(hasher.call_count, 1)
        self.assertEqual(cache.hits, 1)
        self.assertEqual(cache.misses, 1)

    def test_size_and_mtime_changes_invalidate(self) -> None:
        cache = self._cache()
        original = self.file.stat()
        first = cache.cached_sha256(self.file)
        self.file.write_bytes(b"BBBB")
        os.utime(
            self.file,
            ns=(original.st_atime_ns, original.st_mtime_ns + 10_000_000),
        )
        second = cache.cached_sha256(self.file)
        self.assertNotEqual(first, second)
        self.file.write_bytes(b"BBBBB")
        third = cache.cached_sha256(self.file)
        self.assertNotEqual(second, third)
        self.assertEqual(cache.misses, 3)
        self.assertEqual(cache.hits, 0)

    def test_persisted_index_survives_new_cache_instance(self) -> None:
        first = self._cache()
        digest = first.cached_sha256(self.file)
        second = self._cache()
        with mock.patch.object(
            base_loader, "_hash_file_sha256", wraps=base_loader._hash_file_sha256
        ) as hasher:
            self.assertEqual(second.cached_sha256(self.file), digest)
        self.assertEqual(hasher.call_count, 0)
        self.assertEqual(second.hits, 1)

    def test_inode_change_invalidates_even_when_mtime_and_size_match(self) -> None:
        cache = self._cache()
        first_identity = {
            "path": str(self.file.resolve()),
            "size": 4,
            "mtime_ns": 10,
            "dev": 1,
            "ino": 100,
        }
        second_identity = {**first_identity, "ino": 101}
        with mock.patch.object(
            base_loader,
            "_file_identity",
            side_effect=[first_identity, first_identity, second_identity, second_identity],
        ), mock.patch.object(
            base_loader, "_hash_file_sha256", side_effect=["a" * 64, "b" * 64]
        ) as hasher:
            self.assertEqual(cache.cached_sha256(self.file), "a" * 64)
            self.assertEqual(cache.cached_sha256(self.file), "b" * 64)
        self.assertEqual(hasher.call_count, 2)

    def test_inode_fallback_comparison_includes_ctime(self) -> None:
        first = {
            "path": "/tmp/model",
            "size": 4,
            "mtime_ns": 10,
            "dev": None,
            "ino": None,
            "ctime_ns": 20,
        }
        second = {**first, "ctime_ns": 21}
        self.assertTrue(FileHashCache._matches(first, dict(first)))
        self.assertFalse(FileHashCache._matches(first, second))


class _FakeGgufQuantizationConfig:
    def __init__(self, compute_dtype=None) -> None:
        self.compute_dtype = compute_dtype


def _fake_torch(*, capability=(7, 5)):
    module = types.ModuleType("torch")
    module.bfloat16 = "bfloat16"
    module.float16 = "float16"
    module.float32 = "float32"
    module.cuda = types.SimpleNamespace(
        is_available=lambda: True,
        get_device_capability=lambda _index: capability,
        device_count=lambda: 1,
    )
    return module


class GgufComputeDtypeTest(unittest.TestCase):
    def _run(self, compute_dtype, *, capability=(7, 5)):
        seen: dict = {}

        class FakeTransformer:
            @staticmethod
            def from_single_file(path, *, dtype=None, config=None, subfolder=None, quantization_config=None):
                seen["dtype"] = dtype
                seen["quantization"] = quantization_config
                seen["path"] = path
                return object()

        fake_diffusers = types.ModuleType("diffusers")
        fake_diffusers.ZImageTransformer2DModel = FakeTransformer
        fake_diffusers.GGUFQuantizationConfig = _FakeGgufQuantizationConfig
        quantization = {
            "scheme": "gguf",
            "computeDtype": compute_dtype,
            "components": {
                "transformer": {
                    "repo": "org/gguf",
                    "file": "model.gguf",
                    "configRepo": "org/base",
                    "configSubfolder": "transformer",
                }
            },
        }
        with mock.patch.dict(
            sys.modules, {"torch": _fake_torch(capability=capability), "diffusers": fake_diffusers}
        ):
            ZImageLoader._load_gguf_transformer(
                {"base": "org/base"},
                source="/not-a-local-dir",
                quantization=quantization,
                local_quantized_weight="/cache/model.gguf",
            )
        return seen

    def test_bf16_is_downgraded_to_fp16_on_turing(self) -> None:
        seen = self._run("bf16", capability=(7, 5))
        self.assertEqual(seen["dtype"], "float16")
        self.assertEqual(seen["quantization"].compute_dtype, "float16")

    def test_configured_fp16_is_honored(self) -> None:
        seen = self._run("fp16", capability=(8, 6))
        self.assertEqual(seen["dtype"], "float16")
        self.assertEqual(seen["quantization"].compute_dtype, "float16")

    def test_unsupported_compute_dtype_is_request_error(self) -> None:
        with self.assertRaisesRegex(ValueError, "computeDtype"):
            self._run("int4")


class OffloadPolicyTest(unittest.TestCase):
    def test_full_cuda_when_peak_fits_without_explicit_offload(self) -> None:
        self.assertEqual(
            policy.select_offload_strategy(
                {"peakVramMb": 9000},
                total_vram_mb=24576,
                free_vram_mb=20000,
            ),
            "cuda",
        )

    def test_16gb_class_uses_model_offload(self) -> None:
        self.assertEqual(
            policy.select_offload_strategy(
                {"cpuOffload": True, "peakVramMb": 18000},
                total_vram_mb=24576,
                free_vram_mb=22000,
            ),
            "model_cpu_offload",
        )

    def test_low_vram_uses_group_offload_not_sequential(self) -> None:
        for total in (8192, 12288, 15360):
            self.assertEqual(
                policy.select_offload_strategy(
                    {"cpuOffload": True},
                    total_vram_mb=total,
                    free_vram_mb=total - 1000,
                ),
                "group_offload",
            )

    def test_explicit_user_configuration_wins(self) -> None:
        self.assertEqual(
            policy.select_offload_strategy(
                {"cpuOffload": False, "offload": "group_offload"},
                total_vram_mb=8192,
                free_vram_mb=4096,
            ),
            "group_offload",
        )
        self.assertEqual(
            policy.select_offload_strategy(
                {"cpuOffload": True, "offload": "sequential_cpu_offload"},
                total_vram_mb=24576,
                free_vram_mb=22000,
            ),
            "sequential_cpu_offload",
        )
        self.assertEqual(
            policy.select_offload_strategy(
                {"cpuOffload": False, "peakVramMb": 99999},
                total_vram_mb=24576,
                free_vram_mb=1000,
            ),
            "cuda",
        )

    def test_legacy_no_peak_keeps_full_cuda(self) -> None:
        self.assertEqual(policy.select_offload_strategy({}), "cuda")


def _fake_torch_with_vram(total_gb: int, free_gb: int | None = None):
    total = int(total_gb * 1024**3)
    free = int((total_gb if free_gb is None else free_gb) * 1024**3)
    module = types.ModuleType("torch")
    module.cuda = types.SimpleNamespace(
        is_available=lambda: True,
        mem_get_info=lambda: (free, total),
        get_device_properties=lambda _index: types.SimpleNamespace(total_memory=total),
    )
    module.device = lambda name: f"device({name})"
    module.bfloat16 = "bfloat16"
    module.float16 = "float16"
    module.float32 = "float32"
    return module


class _PlacementPipe:
    def __init__(self, *, group_error: Exception | None = None) -> None:
        self.calls: list[tuple] = []
        self.group_error = group_error

    def to(self, device):
        self.calls.append(("to", device))
        return self

    def enable_group_offload(
        self,
        onload_device,
        *,
        offload_device="cpu",
        offload_type="block_level",
        num_blocks_per_group=None,
        **kwargs,
    ):
        if self.group_error is not None:
            raise self.group_error
        if offload_type == "block_level" and num_blocks_per_group is None:
            raise ValueError("num_blocks_per_group is required for block_level")
        self.calls.append(
            (
                "group",
                {
                    "onload_device": onload_device,
                    "offload_device": offload_device,
                    "offload_type": offload_type,
                    "num_blocks_per_group": num_blocks_per_group,
                    **kwargs,
                },
            )
        )

    def enable_model_cpu_offload(self):
        self.calls.append(("model",))

    def enable_sequential_cpu_offload(self):
        self.calls.append(("sequential",))


class OffloadPlacementTest(unittest.TestCase):
    def test_low_vram_group_placement_calls_block_level(self) -> None:
        pipe = _PlacementPipe()
        with mock.patch.dict(sys.modules, {"torch": _fake_torch_with_vram(12)}):
            diffusers_loader.DiffusersLoader._place_pipe(
                pipe, {"loader": "flux2", "cpuOffload": True}, used_device_map=False
            )
        self.assertEqual(
            pipe.calls,
            [
                (
                    "group",
                    {
                        "onload_device": "device(cuda)",
                        "offload_device": "device(cpu)",
                        "offload_type": "block_level",
                        "num_blocks_per_group": 1,
                    },
                )
            ],
        )

    def test_group_offload_error_falls_back_to_model_offload(self) -> None:
        pipe = _PlacementPipe(group_error=TypeError("unsupported block_level"))
        logs: list[str] = []
        with mock.patch.dict(sys.modules, {"torch": _fake_torch_with_vram(12)}):
            diffusers_loader.DiffusersLoader._place_pipe(
                pipe,
                {"loader": "flux2", "cpuOffload": True},
                used_device_map=False,
                log=logs.append,
            )
        self.assertEqual(pipe.calls, [("model",)])
        self.assertEqual(pipe._imagen_offload_strategy, "model_cpu_offload")
        self.assertFalse(hasattr(pipe, "_imagen_group_blocks_per_group"))
        self.assertEqual(pipe._imagen_memory_fallback, "group_offload_failed")
        self.assertTrue(any("WARN enable_group_offload 失败" in line for line in logs))
        self.assertFalse(any("已启用 enable_group_offload" in line for line in logs))

    def test_group_offload_missing_api_is_not_reported_as_enabled(self) -> None:
        class ModelOnlyPipe:
            def __init__(self) -> None:
                self.calls: list[str] = []

            def enable_model_cpu_offload(self):
                self.calls.append("model")

        pipe = ModelOnlyPipe()
        logs: list[str] = []
        with mock.patch.dict(sys.modules, {"torch": _fake_torch_with_vram(12)}):
            diffusers_loader.DiffusersLoader._place_pipe(
                pipe,
                {"loader": "flux2", "cpuOffload": True},
                used_device_map=False,
                log=logs.append,
            )
        self.assertEqual(pipe.calls, ["model"])
        self.assertEqual(pipe._imagen_offload_strategy, "model_cpu_offload")
        self.assertEqual(pipe._imagen_memory_fallback, "group_offload_unsupported")
        self.assertTrue(any("管线不支持 enable_group_offload" in line for line in logs))

    def test_execution_report_exposes_fallback_without_claiming_group_offload(self) -> None:
        report = execution_report_of_spec(
            {"loader": "flux2", "dtype": "bf16"},
            engine_version="0.43.0",
            device="cuda:0",
            offload_strategy="model_cpu_offload",
            memory_fallback="group_offload_failed",
        )
        self.assertEqual(report["offloadStrategy"], "model_cpu_offload")
        self.assertEqual(report["memoryFallback"], "group_offload_failed")
        self.assertNotIn("groupBlocksPerGroup", report)

    def test_model_offload_on_16gb_or_larger(self) -> None:
        pipe = _PlacementPipe()
        with mock.patch.dict(sys.modules, {"torch": _fake_torch_with_vram(24)}):
            diffusers_loader.DiffusersLoader._place_pipe(
                pipe, {"loader": "flux2", "cpuOffload": True}, used_device_map=False
            )
        self.assertEqual(pipe.calls, [("model",)])

    def test_missing_offload_methods_never_fall_into_sequential(self) -> None:
        class Passthrough:
            def __init__(self) -> None:
                self.calls = []

            def to(self, device):
                self.calls.append(("to", device))
                return self

        pipe = Passthrough()
        with mock.patch.dict(sys.modules, {"torch": _fake_torch_with_vram(24)}):
            diffusers_loader.DiffusersLoader._place_pipe(
                pipe, {"loader": "flux2", "cpuOffload": True}, used_device_map=False
            )
        self.assertEqual(pipe.calls, [("to", "cuda")])
        self.assertEqual(pipe._imagen_offload_strategy, "cuda")
        self.assertEqual(pipe._imagen_memory_fallback, "model_cpu_offload_unsupported")


class _AdapterPipe:
    def __init__(self, *, hotswap=True, text_encoder=False) -> None:
        self.calls: list[tuple] = []
        self.loaded: dict[str, str] = {}
        self.text_encoder = text_encoder
        if hotswap:
            self.enable_lora_hotswap = self._enable_lora_hotswap
        else:
            self.enable_lora_hotswap = None

    def _enable_lora_hotswap(self):
        self.calls.append(("enable",))

    def load_lora_weights(self, source, *, weight_name, adapter_name, hotswap=False):
        self.calls.append(("load", source, weight_name, adapter_name, hotswap))
        self.loaded[adapter_name] = weight_name

    def unload_lora_weights(self):
        self.calls.append(("unload",))
        self.loaded.clear()

    def set_adapters(self, names, adapter_weights=None):
        self.calls.append(("activate", list(names), list(adapter_weights or [])))

    def delete_adapters(self, names):
        self.calls.append(("delete", list(names)))
        for name in names:
            self.loaded.pop(name, None)

    def get_list_adapters(self):
        component = "text_encoder" if self.text_encoder else "transformer"
        return {component: list(self.loaded)}


class AdapterHotswapTest(unittest.TestCase):
    def _ctx(self):
        released: list[bool] = []

        class Cache:
            @staticmethod
            def resolve_local_weight(_repo, weight):
                return f"/cache/{weight}"

        ctx = LoadContext(
            cache=Cache(),
            log=lambda *_args: None,
            error_cls=RuntimeError,
            request_error_cls=ValueError,
            release_gpu=lambda: released.append(True),
        )
        return ctx, released

    @staticmethod
    def _style(weight: str, scale: float = 0.5):
        return {"styleLora": {"repo": "org/style", "weight": weight, "scale": scale}}

    def test_changed_style_uses_native_hotswap_without_unload(self) -> None:
        pipe = _AdapterPipe()
        ctx, released = self._ctx()
        remember_loaded_adapters(pipe, self._style("a.safetensors"), "flux2", ValueError)
        strategy = switch_pipeline_adapters(
            pipe, self._style("b.safetensors"), ctx, loader_name="flux2"
        )
        self.assertEqual(strategy, "hotswap")
        self.assertEqual(
            [call for call in pipe.calls if call[0] == "load"],
            [("load", "/cache", "b.safetensors", STYLE_LORA_ADAPTER, True)],
        )
        self.assertNotIn(("unload",), pipe.calls)
        self.assertEqual(released, [])
        self.assertIn(("activate", [STYLE_LORA_ADAPTER], [0.5]), pipe.calls)

    def test_same_adapter_with_new_scale_uses_set_adapters_only(self) -> None:
        pipe = _AdapterPipe()
        ctx, _released = self._ctx()
        remember_loaded_adapters(pipe, self._style("a.safetensors", 0.4), "flux2", ValueError)
        strategy = switch_pipeline_adapters(
            pipe, self._style("a.safetensors", 0.9), ctx, loader_name="flux2"
        )
        self.assertEqual(strategy, "set_adapters")
        self.assertEqual(
            [call for call in pipe.calls if call[0] in {"load", "enable"}],
            [],
        )
        self.assertIn(("activate", [STYLE_LORA_ADAPTER], [0.9]), pipe.calls)

    def test_unsupported_hotswap_falls_back_to_controlled_unload(self) -> None:
        pipe = _AdapterPipe(hotswap=False)
        ctx, released = self._ctx()
        remember_loaded_adapters(pipe, self._style("a.safetensors"), "flux2", ValueError)
        strategy = switch_pipeline_adapters(
            pipe, self._style("b.safetensors"), ctx, loader_name="flux2"
        )
        self.assertEqual(strategy, "fallback")
        self.assertIn(("unload",), pipe.calls)
        self.assertIn(
            ("load", "/cache", "b.safetensors", STYLE_LORA_ADAPTER, False),
            pipe.calls,
        )
        self.assertEqual(released, [True])
        self.assertFalse(any(call[0] == "to" for call in pipe.calls))

    def test_text_encoder_adapter_forces_fallback(self) -> None:
        pipe = _AdapterPipe(text_encoder=True)
        ctx, released = self._ctx()
        remember_loaded_adapters(pipe, self._style("a.safetensors"), "flux2", ValueError)
        strategy = switch_pipeline_adapters(
            pipe, self._style("b.safetensors"), ctx, loader_name="flux2"
        )
        self.assertEqual(strategy, "fallback")
        loads = [call for call in pipe.calls if call[0] == "load"]
        self.assertEqual([call[-1] for call in loads], [True, False])
        self.assertEqual(released, [True])

    def test_flux2_main_and_style_weights_survive_hotswap(self) -> None:
        pipe = _AdapterPipe()
        ctx, _released = self._ctx()
        first = {
            "lora": {"repo": "org/main", "weight": "main-a.safetensors", "scale": 0.4},
            **self._style("style-a.safetensors", 0.6),
        }
        second = {
            "lora": {"repo": "org/main", "weight": "main-b.safetensors", "scale": 0.8},
            **self._style("style-b.safetensors", 0.7),
        }
        remember_loaded_adapters(pipe, first, "flux2", ValueError)
        switch_pipeline_adapters(pipe, second, ctx, loader_name="flux2")
        activations = [call for call in pipe.calls if call[0] == "activate"]
        self.assertEqual(
            activations[-1],
            ("activate", [FLUX2_LORA_ADAPTER, STYLE_LORA_ADAPTER], [0.8, 0.7]),
        )


class RamCacheGateTest(unittest.TestCase):
    def test_default_and_invalid_values_are_disabled(self) -> None:
        for raw in (None, "", "0", "-1", "nan", "inf", "abc", True):
            self.assertEqual(cache_policy.cache_ram_limit_gb(raw, env={}), 0.0, raw)
        self.assertEqual(cache_policy.cache_ram_limit_gb(env={}), 0.0)

    def test_positive_limit_requires_48gb_host(self) -> None:
        self.assertFalse(cache_policy.should_cache_inactive_base(8, 47.9, 4))
        self.assertTrue(cache_policy.should_cache_inactive_base(8, 48, 4))
        self.assertFalse(cache_policy.should_cache_inactive_base(8, None, 4))
        self.assertFalse(cache_policy.should_cache_inactive_base(4, 64, 8))

    def test_host_ram_budget_uses_artifact_size_and_explicit_override(self) -> None:
        self.assertEqual(
            d.required_host_ram_mb({"downloadGb": 16}),
            int(16 * 1024 * 1.10) + 4096 + 1,
        )
        self.assertEqual(d.required_host_ram_mb({"downloadGb": 16, "ramMb": 24000}), 24000)
        self.assertEqual(
            d.required_host_ram_mb({"maintainedPlan": {"ramMb": 32000}}),
            32000,
        )

    def test_host_ram_budget_warns_without_blocking_pipeline_construction(self) -> None:
        spec = {"loader": "flux2", "base": "org/flux", "downloadGb": 16}
        logged = []
        with mock.patch.object(d, "log", side_effect=logged.append):
            self.assertTrue(d.check_host_ram_for_load(spec, available_mb=8192))
            self.assertFalse(d.check_host_ram_for_load(spec, available_mb=30000))
        self.assertEqual(len(logged), 1)
        self.assertIn("WARN 宿主可用内存偏紧", logged[0])
        self.assertNotIn("64GB", logged[0])


class _RamPipe:
    def __init__(self) -> None:
        self.device = None
        self.removed_hooks = 0

    def to(self, device):
        self.device = device
        return self

    def remove_all_hooks(self):
        self.removed_hooks += 1


class RamCacheDaemonTest(DaemonUnitTest):
    def _set_active(self, spec: dict) -> _RamPipe:
        pipe = _RamPipe()
        base_key, adapter_key = cache_policy.split_pipeline_cache_keys(spec)
        with d.STATE_LOCK:
            d.STATE.pipe = pipe
            d.STATE.pipeline_spec = dict(spec)
            d.STATE.base_key = base_key
            d.STATE.adapter_key = adapter_key
            d.STATE.pipeline_key = cache_policy.combined_pipeline_key(base_key, adapter_key)
        return pipe

    def test_gate_off_never_moves_base_to_cpu(self) -> None:
        pipe = self._set_active(
            {"loader": "sdxl", "base": "org/base", "downloadGb": 4}
        )
        with mock.patch.object(d, "cache_ram_limit_gb", return_value=0), mock.patch.object(
            d, "free_cuda_cache"
        ):
            self.assertFalse(d._cache_active_pipeline_in_ram())
        self.assertIsNone(pipe.device)
        self.assertIs(d.STATE.pipe, pipe)
        self.assertIsNone(d.STATE.ram_cached_pipe)

    def test_gate_on_moves_exactly_one_base_to_ram(self) -> None:
        pipe = self._set_active(
            {"loader": "sdxl", "base": "org/base", "downloadGb": 4}
        )
        with mock.patch.object(d, "cache_ram_limit_gb", return_value=8), mock.patch.object(
            d, "host_ram_gb", return_value=64
        ), mock.patch.object(d, "free_cuda_cache"):
            self.assertTrue(d._cache_active_pipeline_in_ram())
        self.assertEqual(pipe.device, "cpu")
        self.assertIsNone(d.STATE.pipe)
        self.assertIs(d.STATE.ram_cached_pipe, pipe)

    def test_active_offload_hook_is_never_moved_as_a_whole_pipeline(self) -> None:
        pipe = self._set_active(
            {"loader": "sdxl", "base": "org/base", "downloadGb": 4}
        )
        pipe._imagen_offload_strategy = "model_cpu_offload"
        with mock.patch.object(d, "cache_ram_limit_gb", return_value=8), mock.patch.object(
            d, "host_ram_gb", return_value=64
        ), mock.patch.object(d, "free_cuda_cache"):
            self.assertFalse(d._cache_active_pipeline_in_ram())
        self.assertIsNone(pipe.device)
        self.assertIs(d.STATE.pipe, pipe)

    def test_host_ram_below_48gb_stays_disabled(self) -> None:
        pipe = self._set_active(
            {"loader": "sdxl", "base": "org/base", "downloadGb": 4}
        )
        with mock.patch.object(d, "cache_ram_limit_gb", return_value=8), mock.patch.object(
            d, "host_ram_gb", return_value=32
        ), mock.patch.object(d, "free_cuda_cache"):
            self.assertFalse(d._cache_active_pipeline_in_ram())
        self.assertIsNone(pipe.device)
        self.assertIs(d.STATE.pipe, pipe)

    def test_model_larger_than_limit_stays_disabled(self) -> None:
        pipe = self._set_active(
            {"loader": "sdxl", "base": "org/base", "downloadGb": 12}
        )
        with mock.patch.object(d, "cache_ram_limit_gb", return_value=8), mock.patch.object(
            d, "host_ram_gb", return_value=64
        ), mock.patch.object(d, "free_cuda_cache"):
            self.assertFalse(d._cache_active_pipeline_in_ram())
        self.assertIsNone(pipe.device)
        self.assertIs(d.STATE.pipe, pipe)

    def test_release_clears_caller_reference_before_gc_and_heap_trim(self) -> None:
        pipe = self._set_active(
            {"loader": "sdxl", "base": "org/base", "downloadGb": 4}
        )
        pipe.cycle = pipe
        reference = weakref.ref(pipe)
        del pipe
        calls = []

        def cache_released():
            calls.append(reference())

        with mock.patch.object(d, "free_cuda_cache", side_effect=cache_released), mock.patch.object(
            d, "trim_process_heap"
        ) as trim:
            d.release_pipeline()

        self.assertEqual(calls, [None])
        trim.assert_called_once_with()

    def test_ram_restore_resets_peak_instrumentation(self) -> None:
        spec = {"loader": "sdxl", "base": "org/base", "downloadGb": 4}
        base_key, adapter_key = cache_policy.split_pipeline_cache_keys(spec)
        pipe = _RamPipe()
        with mock.patch.object(
            d,
            "_take_ram_cached_pipeline",
            return_value=(pipe, dict(spec), base_key, adapter_key),
        ), mock.patch.object(d, "_activate_pipeline_state"), mock.patch.object(
            d, "reset_peak_memory_stats"
        ) as reset, mock.patch.object(d, "set_phase"):
            restored = d._restore_ram_cached_pipeline(
                spec, base_key, adapter_key, "ready"
            )
        self.assertIsNotNone(restored)
        self.assertEqual(pipe.device, "cuda")
        reset.assert_called_once_with()


class DaemonAdapterCacheTest(DaemonUnitTest):
    def test_same_base_style_switch_does_not_rebuild(self) -> None:
        first = {
            "loader": "flux2",
            "base": "org/base",
            "styleLora": {"repo": "org/style", "weight": "a.safetensors", "scale": 0.4},
        }
        second = {
            **first,
            "styleLora": {"repo": "org/style", "weight": "b.safetensors", "scale": 0.6},
        }
        pipe = _AdapterPipe()
        remember_loaded_adapters(pipe, first, "flux2", ValueError)
        base_key, adapter_key = cache_policy.split_pipeline_cache_keys(first)
        with d.STATE_LOCK:
            d.STATE.pipe = pipe
            d.STATE.pipeline_spec = dict(first)
            d.STATE.base_key = base_key
            d.STATE.adapter_key = adapter_key
            d.STATE.pipeline_key = cache_policy.combined_pipeline_key(base_key, adapter_key)
            d.STATE.phase = "ready"
            d.STATE.loaded = ["flux2:org/base"]
        with mock.patch.object(d.CACHE, "resolve_local_weight", side_effect=lambda _r, w: f"/cache/{w}"), mock.patch.object(
            d, "build_pipeline", side_effect=AssertionError("底座不应重载")
        ), mock.patch.object(d, "reset_peak_memory_stats") as reset:
            loaded, elapsed = d.ensure_pipeline(second)
        self.assertIs(loaded, pipe)
        self.assertGreaterEqual(elapsed, 0.0)
        self.assertEqual(d.STATE.adapter_key, cache_policy.split_pipeline_cache_keys(second)[1])
        self.assertEqual(d.STATE.base_key, base_key)
        reset.assert_not_called()


if __name__ == "__main__":
    unittest.main()

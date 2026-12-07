"""Phase 3 轻量原生视频推理离线单测（零 torch / ComfyUI 依赖）。"""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from worker.inference.quant_accel import probe_accel_capabilities, resolve_video_plan
from worker.inference.video_native import (
    ConditioningCache,
    LoraAdapterSpec,
    RuntimeLoraHook,
    attach_runtime_lora_hooks,
    detach_runtime_lora_hooks,
    resolve_ltx_text_encoder_route,
    resolve_wan22_split_phase,
)


class _FakeHandle:
    def __init__(self, hooks: list, fn) -> None:  # noqa: ANN001
        self._hooks = hooks
        self._fn = fn
        self.removed = False

    def remove(self) -> None:
        self.removed = True
        if self._fn in self._hooks:
            self._hooks.remove(self._fn)


class _FakeLinear:
    def __init__(self) -> None:
        self.hooks: list = []

    def register_forward_hook(self, fn):  # noqa: ANN001, ANN201
        self.hooks.append(fn)
        return _FakeHandle(self.hooks, fn)


class _FakeModel:
    def __init__(self) -> None:
        self.proj = _FakeLinear()

    def named_modules(self):  # noqa: ANN201
        return [("blocks.0.attn.to_q", self.proj)]


class TestQuantAccelPhase3(unittest.TestCase):
    def test_magcache_locks_first_20_percent_for_action_or_nsfw_lora(self) -> None:
        caps = probe_accel_capabilities(gpu_cc=(8, 9), vram_mb=24576, module_probe=lambda name: name in ("gguf", "sageattention"))
        plan = resolve_video_plan(
            {
                "quantization": "auto",
                "ggufFile": "wan22-q4.gguf",
                "stepCache": "magcache",
                "steps": 20,
                "hasNsfwLora": True,
            },
            capabilities=caps,
        )
        self.assertEqual(plan.quantization, "gguf")
        self.assertEqual(plan.attention, "sage")
        self.assertEqual(plan.step_cache, "magcache")
        self.assertAlmostEqual(plan.magcache_retention_ratio, 0.2)
        self.assertAlmostEqual(plan.magcache_threshold, 0.12)
        self.assertIn("magcache:action_lora_lock_first_20pct", plan.reasons)

    def test_distilled_disables_magcache_and_enables_nag_for_negative_prompt(self) -> None:
        caps = probe_accel_capabilities(gpu_cc=(8, 9), vram_mb=24576, module_probe=lambda _: False)
        plan = resolve_video_plan(
            {
                "stepCache": "magcache",
                "distilled": True,
                "steps": 4,
                "cfg": 1.0,
                "negativePrompt": "blurry, deformed hands",
            },
            capabilities=caps,
        )
        self.assertEqual(plan.step_cache, "none")
        self.assertTrue(plan.nag_enabled)

    def test_ltx_low_vram_enables_ffn_chunking_and_5090_flags_nvfp4(self) -> None:
        caps_4090 = probe_accel_capabilities(gpu_cc=(8, 9), vram_mb=24576, module_probe=lambda _: False)
        plan_ltx = resolve_video_plan({"family": "ltx-2.5", "steps": 8, "distilled": True}, capabilities=caps_4090)
        self.assertEqual(plan_ltx.ffn_chunks, 8)
        self.assertFalse(plan_ltx.nvfp4_ready)

        caps_5090 = probe_accel_capabilities(gpu_cc=(10, 0), vram_mb=32768, module_probe=lambda _: False)
        plan_5090 = resolve_video_plan({"family": "wan2.2", "steps": 20}, capabilities=caps_5090)
        self.assertTrue(plan_5090.nvfp4_ready)


class TestVideoNativePhase3(unittest.TestCase):
    def test_runtime_lora_hook_bypass_math_and_dynamic_scale(self) -> None:
        # x: [[1, 2]] (1x2), lora_down: [[1, 0]] (1x2), lora_up: [[2], [3]] (2x1)
        # hidden = x @ down^T = [[1]], delta = [[2, 3]] * scale
        spec = LoraAdapterSpec(
            name="action-lora",
            scale=0.5,
            lora_down=[[1.0, 0.0]],
            lora_up=[[2.0], [3.0]],
        )
        hook = RuntimeLoraHook([spec])

        class _Vec(list):
            def __add__(self, other):  # noqa: ANN001, ANN204
                return [[a + b for a, b in zip(r1, r2, strict=True)] for r1, r2 in zip(self, other, strict=True)]

        out = hook(None, ([[1.0, 2.0]],), _Vec([[10.0, 20.0]]))
        self.assertEqual(out, [[11.0, 21.5]])

        self.assertTrue(hook.set_scale("action-lora", 0.0))
        out_zero = hook(None, ([[1.0, 2.0]],), _Vec([[10.0, 20.0]]))
        self.assertEqual(out_zero, [[10.0, 20.0]])

        model = _FakeModel()
        handles = attach_runtime_lora_hooks(model, {"blocks.0.attn.to_q": [spec]})
        self.assertEqual(len(handles), 1)
        self.assertEqual(len(model.proj.hooks), 1)
        self.assertEqual(detach_runtime_lora_hooks(handles), 1)
        self.assertEqual(len(model.proj.hooks), 0)

    def test_wan22_split_phase_protects_high_noise_from_distill(self) -> None:
        balanced = resolve_wan22_split_phase(
            "balanced",
            high_noise_loras=[{"name": "hi-nsfw", "nsfw": True}],
            low_noise_loras=[{"name": "lo-nsfw", "nsfw": True}],
            negative_prompt="bad anatomy",
        )
        self.assertFalse(balanced.high_noise.use_distill_lora)
        self.assertTrue(balanced.low_noise.use_distill_lora)
        self.assertFalse(balanced.high_noise.magcache_enabled)
        self.assertFalse(balanced.low_noise.magcache_enabled)
        self.assertEqual((balanced.high_noise.steps, balanced.low_noise.steps), (8, 4))
        self.assertAlmostEqual(balanced.high_noise.cfg, 3.5)
        self.assertAlmostEqual(balanced.low_noise.cfg, 1.0)
        self.assertTrue(balanced.low_noise.nag_enabled)
        self.assertAlmostEqual(balanced.high_noise.magcache_retention_ratio, 0.2)
        self.assertFalse(balanced.may_dampen_motion)

        balanced_native = resolve_wan22_split_phase(
            "balanced",
            high_noise_loras=[{"name": "hi-nsfw", "nsfw": True}],
            low_noise_loras=[{"name": "lo-nsfw", "nsfw": True}],
            negative_prompt="bad anatomy",
            piecewise_sigmas=False,
        )
        self.assertFalse(balanced_native.high_noise.use_distill_lora)
        self.assertFalse(balanced_native.low_noise.use_distill_lora)
        self.assertEqual(balanced_native.high_noise.steps + balanced_native.low_noise.steps, 24)
        self.assertAlmostEqual(balanced_native.low_noise.cfg, 3.5)

        fast = resolve_wan22_split_phase("fast", negative_prompt="blurry")
        self.assertTrue(fast.high_noise.use_distill_lora)
        self.assertTrue(fast.low_noise.use_distill_lora)
        self.assertEqual(fast.high_noise.steps + fast.low_noise.steps, 8)
        self.assertFalse(fast.high_noise.magcache_enabled)
        self.assertTrue(fast.low_noise.nag_enabled)
        self.assertTrue(fast.may_dampen_motion)

        quality = resolve_wan22_split_phase("quality", has_action_or_nsfw_lora=True)
        self.assertFalse(quality.high_noise.use_distill_lora)
        self.assertFalse(quality.low_noise.use_distill_lora)
        self.assertEqual(quality.high_noise.steps + quality.low_noise.steps, 40)
        self.assertFalse(quality.high_noise.magcache_enabled)

    def test_ltx_text_encoder_blocks_cloud_api_on_privacy_or_nsfw(self) -> None:
        sfw = resolve_ltx_text_encoder_route(privacy_mode=False, has_nsfw_lora=False, allow_cloud_api=True)
        self.assertEqual(sfw["route"], "lightricks_cloud_api")
        self.assertTrue(sfw["cloud_api_allowed"])

        nsfw = resolve_ltx_text_encoder_route(privacy_mode=False, has_nsfw_lora=True, allow_cloud_api=True)
        self.assertEqual(nsfw["route"], "offline_gguf")
        self.assertFalse(nsfw["cloud_api_allowed"])
        self.assertIn("nsfw_lora", nsfw["reasons"])

        priv = resolve_ltx_text_encoder_route(privacy_mode=True, has_nsfw_lora=False, allow_cloud_api=True)
        self.assertEqual(priv["route"], "offline_gguf")
        self.assertFalse(priv["cloud_api_allowed"])

    def test_conditioning_cache_roundtrip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cache = ConditioningCache(Path(tmp) / "cond")
            k1 = cache.key_for(model_id="wan2.2", prompt="slow zoom in", negative_prompt="blurry", offline=True)
            k2 = cache.key_for(model_id="wan2.2", prompt="slow zoom in", negative_prompt="blurry", offline=True)
            self.assertEqual(k1, k2)
            self.assertFalse(cache.has(k1))
            payload = b"cond-tensor-bytes"
            cache.put_bytes(k1, payload)
            self.assertTrue(cache.has(k1))
            self.assertEqual(cache.get_bytes(k1), payload)
            self.assertEqual(cache.stats()["entries"], 1)
            self.assertEqual(cache.stats()["bytes"], len(payload))


if __name__ == "__main__":
    unittest.main()

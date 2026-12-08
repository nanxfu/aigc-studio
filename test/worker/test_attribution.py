"""离线回归：Diffusers 白盒归因热力图（DAAM / ConceptAttention）与 sidecar 体积校验。"""

from __future__ import annotations

import base64
import tempfile
import unittest
from pathlib import Path

from worker.attribution import (
    GRID_SIZE,
    downsample_to_64x64_uint8,
    extract_prompt_spans,
    read_attribution_sidecar,
    should_disable_for_vram,
    should_record_step,
    write_attribution_sidecar,
)
from worker.attribution.concept_attn_hook import ConceptAttentionCollector
from worker.attribution.daam_hook import DaamAttributionCollector


class TestAttributionHooks(unittest.TestCase):
    def test_step_window_and_vram_guard(self) -> None:
        # 4 步极速模型全步聚合，避免仅剩 1–2 步发糊
        self.assertEqual([should_record_step(i, 4) for i in range(4)], [True, True, True, True])
        # 25 步常规模型仅聚合 30%–70% 区间
        active_25 = [i for i in range(25) if should_record_step(i, 25)]
        self.assertTrue(all(7 <= i <= 17 for i in active_25))
        self.assertGreaterEqual(len(active_25), 9)
        # 16 GB 显存下 2K 图自动降级关闭
        self.assertTrue(should_disable_for_vram(2048, 2048, 16.0))
        self.assertFalse(should_disable_for_vram(1024, 1024, 16.0))

    def test_downsample_and_spans(self) -> None:
        grid = [[0.0, 1.0], [0.5, 0.25]]
        raw = downsample_to_64x64_uint8(grid)
        self.assertEqual(len(raw), GRID_SIZE * GRID_SIZE)
        self.assertEqual(max(raw), 255)
        self.assertEqual(min(raw), 0)

        spans = extract_prompt_spans("1girl, serafuku, rim light")
        self.assertEqual(len(spans), 3)
        self.assertEqual(spans[1], {"text": "serafuku", "from": 7, "to": 15})

    def test_daam_collector_and_sidecar_size(self) -> None:
        prompt = ", ".join(f"tag{i}" for i in range(20))
        collector = DaamAttributionCollector(None, prompt, total_steps=4, width=1024, height=1024)
        # 构造 1 head, 4x4 空间, 64 seq 的合成注意力图
        attn = [[[(0.9 if pos == 0 else 0.1) for _ in range(64)] for pos in range(16)]]
        collector.record_attention(attn, spatial_h=4, spatial_w=4)
        collector.on_step_end(step_index=0)
        gz_bytes = collector.export_sidecar()
        # 验收硬门槛：单张图 20 词 sidecar 体积 < 80 KB
        self.assertLess(len(gz_bytes), 80 * 1024)

        with tempfile.TemporaryDirectory() as tmp:
            img = Path(tmp) / "shot_001.png"
            img.write_bytes(b"png")
            sidecar_path = write_attribution_sidecar(img, gz_bytes)
            self.assertEqual(sidecar_path.name, "shot_001.attr.json.gz")
            loaded = read_attribution_sidecar(sidecar_path)
            self.assertEqual(loaded["method"], "daam")
            self.assertEqual(loaded["grid"], 64)
            self.assertEqual(len(loaded["tokens"]), 20)
            decoded = base64.b64decode(loaded["tokens"][0]["map"])
            self.assertEqual(len(decoded), 64 * 64)

    def test_concept_attention_collector(self) -> None:
        collector = ConceptAttentionCollector(
            None, "red dress, blue sky", total_steps=4, width=1024, height=1024
        )
        img_out = [[1.0, 0.0], [0.0, 1.0], [1.0, 0.0], [0.0, 1.0]]
        txt_out = [[1.0, 0.0], [1.0, 0.0], [0.0, 0.0], [0.0, 1.0], [0.0, 1.0]]
        collector.record_outputs(img_out, txt_out, spatial_h=2, spatial_w=2)
        collector.on_step_end(step_index=0)
        gz_bytes = collector.export_sidecar()
        with tempfile.TemporaryDirectory() as tmp:
            sidecar_path = write_attribution_sidecar(Path(tmp) / "flux.png", gz_bytes)
            loaded = read_attribution_sidecar(sidecar_path)
            self.assertEqual(loaded["method"], "concept_attention")
            self.assertEqual(len(loaded["tokens"]), 2)
            self.assertGreater(loaded["tokens"][0]["peak"], 0.9)

    def test_daam_context_wraps_and_restores_attn2_processors(self) -> None:
        orig_attn1 = object()
        orig_attn2 = lambda *a, **kw: "ok"  # noqa: E731

        class FakeUnet:
            def __init__(self) -> None:
                self.attn_processors = {
                    "down.attn1.processor": orig_attn1,
                    "down.attn2.processor": orig_attn2,
                }

            def set_attn_processor(self, procs: dict) -> None:
                self.attn_processors = dict(procs)

        class FakePipe:
            unet = FakeUnet()

        pipe = FakePipe()
        collector = DaamAttributionCollector(pipe, "1girl, serafuku", total_steps=4, width=1024, height=1024)
        with collector:
            self.assertIs(pipe.unet.attn_processors["down.attn1.processor"], orig_attn1)
            self.assertIsNot(pipe.unet.attn_processors["down.attn2.processor"], orig_attn2)
        self.assertIs(pipe.unet.attn_processors["down.attn2.processor"], orig_attn2)

    def test_concept_attention_hooks_and_cleans_up_transformer_blocks(self) -> None:
        removed: list[int] = []

        class FakeHandle:
            def __init__(self, idx: int) -> None:
                self._idx = idx

            def remove(self) -> None:
                removed.append(self._idx)

        class FakeBlock:
            def __init__(self, idx: int) -> None:
                self._idx = idx
                self.hooks: list = []

            def register_forward_hook(self, fn) -> FakeHandle:  # noqa: ANN001
                self.hooks.append(fn)
                return FakeHandle(self._idx)

        class FakeTransformer:
            def __init__(self) -> None:
                self.transformer_blocks = [FakeBlock(i) for i in range(8)]

        class FakePipe:
            transformer = FakeTransformer()

        pipe = FakePipe()
        collector = ConceptAttentionCollector(pipe, "red dress, blue sky", total_steps=4, width=1024, height=1024)
        with collector:
            hooked = [b._idx for b in pipe.transformer.transformer_blocks if b.hooks]
            self.assertGreater(len(hooked), 0)
            self.assertLessEqual(len(hooked), 4)
        self.assertEqual(sorted(removed), sorted(hooked))

    def test_validator_parses_return_attribution(self) -> None:
        from worker.errors import RequestError
        from worker.transport.validator import validate_generate_spec

        limits = {
            "width": {"min": 256, "max": 2048, "step": 8},
            "height": {"min": 256, "max": 2048, "step": 8},
            "steps": {"min": 1, "max": 100},
            "cfg": {"min": 0.0, "max": 20.0},
            "seed": {"max": 2**32 - 1},
            "prompt": {"max": 16000},
            "negativePrompt": {"max": 4000},
        }
        base_spec = {
            "pipeline": {"loader": "sdxl", "base": "test/sdxl"},
            "modelId": "test/sdxl",
            "tasks": [{"prompt": "1girl", "width": 512, "height": 512, "steps": 4, "cfg": 1.0}],
        }
        _, _, tasks_on, _ = validate_generate_spec(
            {**base_spec, "returnAttribution": True},
            limits_for=lambda key: limits.get(key, {}),
            max_tasks=4,
            supported_loaders=("sdxl",),
            supported_img2img_loaders=("sdxl",),
            upscale_pipeline={},
            upscale_model_id="upscale",
        )
        self.assertTrue(tasks_on[0].get("return_attribution"))

        with self.assertRaises(RequestError):
            validate_generate_spec(
                {**base_spec, "returnAttribution": "yes"},
                limits_for=lambda key: limits.get(key, {}),
                max_tasks=4,
                supported_loaders=("sdxl",),
                supported_img2img_loaders=("sdxl",),
                upscale_pipeline={},
                upscale_model_id="upscale",
            )

    def test_relative_peak_normalization_preserves_tiny_softmax_peaks(self) -> None:
        from worker.attribution import serialize_attribution_sidecar

        blank = bytes(GRID_SIZE * GRID_SIZE)
        gz_bytes = serialize_attribution_sidecar(
            method="daam",
            prompt="a, b, c",
            width=512,
            height=512,
            steps_used=4,
            tokens=[
                {"text": "a", "from": 0, "to": 1, "peak": 1e-4, "map_bytes": blank},
                {"text": "b", "from": 3, "to": 4, "peak": 2e-4, "map_bytes": blank},
                {"text": "c", "from": 6, "to": 7, "peak": 4e-4, "map_bytes": blank},
            ],
        )
        with tempfile.TemporaryDirectory() as tmp:
            sidecar_path = write_attribution_sidecar(Path(tmp) / "tiny.png", gz_bytes)
            loaded = read_attribution_sidecar(sidecar_path)
            peaks = [item["peak"] for item in loaded["tokens"]]
            self.assertEqual(peaks, [0.25, 0.5, 1.0])


if __name__ == "__main__":
    unittest.main()

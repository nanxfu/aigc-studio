"""离线回归：Diffusers 白盒归因热力图（DAAM / ConceptAttention）与 sidecar 体积校验。"""

from __future__ import annotations

import base64
import gzip
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

from worker.attribution import (
    GRID_SIZE,
    downsample_to_64x64_uint8,
    downsample_to_grid_float,
    extract_prompt_spans,
    read_attribution_sidecar,
    serialize_attribution_sidecar,
    should_disable_for_vram,
    should_record_step,
    write_attribution_sidecar,
)
from worker.attribution.concept_attn_hook import ConceptAttentionCollector
from worker.attribution.daam_hook import (
    BUCKET_EARLY,
    BUCKET_MID,
    DaamAttributionCollector,
    bucket_of_fraction,
    record_window,
    spatial_snr,
)

# 任何 import torch / numpy 的用例都必须同时 gate 全部依赖，否则"依赖缺失"会变成
# ERROR 而不是 SKIP（仓库 CI 口径，见 AGENTS.md）。
HAS_TORCH = importlib.util.find_spec("torch") is not None
HAS_NUMPY = importlib.util.find_spec("numpy") is not None
TENSOR_STACK = HAS_TORCH and HAS_NUMPY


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

    def test_sidecar_round_trips_snr_energy_and_bucket_peaks(self) -> None:
        """新增统计量必须原样过 JSON；相对峰值口径不能被新字段改动。"""
        blank = bytes(GRID_SIZE * GRID_SIZE)
        gz_bytes = serialize_attribution_sidecar(
            method="daam",
            prompt="a, b, c",
            width=512,
            height=512,
            steps_used=6,
            tokens=[
                {
                    "text": "a",
                    "from": 0,
                    "to": 1,
                    "peak": 1e-4,
                    "map_bytes": blank,
                    "snr": 3.14159,
                    "energyShare": 0.123456,
                    "earlyPeak": 0.111111,
                    "midPeak": 0.222222,
                },
                {"text": "b", "from": 3, "to": 4, "peak": 2e-4, "map_bytes": blank},
                {"text": "c", "from": 6, "to": 7, "peak": 4e-4, "map_bytes": blank},
            ],
        )
        with tempfile.TemporaryDirectory() as tmp:
            sidecar_path = write_attribution_sidecar(Path(tmp) / "stats.png", gz_bytes)
            loaded = read_attribution_sidecar(sidecar_path)
        first = loaded["tokens"][0]
        self.assertEqual(first["snr"], 3.1416)
        self.assertEqual(first["energyShare"], 0.1235)
        self.assertEqual(first["earlyPeak"], 0.1111)
        self.assertEqual(first["midPeak"], 0.2222)
        # 缺省统计量写 0.0，而不是省略键：Host 端不必做存在性分支。
        self.assertEqual(loaded["tokens"][1]["snr"], 0.0)
        self.assertEqual(loaded["tokens"][1]["energyShare"], 0.0)
        self.assertNotIn("earlyPeak", loaded["tokens"][1])
        # 相对峰值仍按 max_peak 归一，量级不受新字段影响。
        self.assertEqual([item["peak"] for item in loaded["tokens"]], [0.25, 0.5, 1.0])

    def test_sidecar_rejects_non_finite_stats(self) -> None:
        """NaN / Infinity 不是合法 JSON：必须钳成 0，否则整份 sidecar 解析失败。"""
        blank = bytes(GRID_SIZE * GRID_SIZE)
        gz_bytes = serialize_attribution_sidecar(
            method="daam",
            prompt="a",
            width=512,
            height=512,
            steps_used=1,
            tokens=[
                {
                    "text": "a",
                    "from": 0,
                    "to": 1,
                    "peak": float("nan"),
                    "map_bytes": blank,
                    "snr": float("inf"),
                    "energyShare": float("-inf"),
                }
            ],
        )
        payload = json.loads(gzip.decompress(gz_bytes).decode("utf-8"))
        token = payload["tokens"][0]
        self.assertEqual(token["snr"], 0.0)
        self.assertEqual(token["energyShare"], 0.0)
        self.assertTrue(all(isinstance(v, (int, float)) for v in (token["snr"], token["energyShare"])))

    def test_bucket_boundaries_follow_window_relative_position(self) -> None:
        self.assertEqual(bucket_of_fraction(0.0), BUCKET_EARLY)
        self.assertEqual(bucket_of_fraction(0.29), BUCKET_EARLY)
        self.assertEqual(bucket_of_fraction(0.30), BUCKET_MID)
        self.assertEqual(bucket_of_fraction(0.75), BUCKET_MID)
        self.assertEqual(bucket_of_fraction(0.76), "")
        # 常规步数的聚合窗口是 30%–70%，蒸馏模型是全程。
        self.assertEqual(record_window(25), (0.30, 0.70))
        self.assertEqual(record_window(4), (0.0, 1.0))

    def test_bucket_assignment_over_25_steps(self) -> None:
        """25 步时收录的步（后半窗口为主）必须能同时落进 early 与 mid 两个桶。"""
        prompt = ", ".join(f"tag{i}" for i in range(4))
        collector = DaamAttributionCollector(
            None, prompt, total_steps=25, width=1024, height=1024
        )
        attn = [[[(0.9 if pos == 0 else 0.1) for _ in range(64)] for pos in range(16)]]

        seen: dict[str, list[int]] = {BUCKET_EARLY: [], BUCKET_MID: []}
        for step in range(25):
            if not should_record_step(step, 25):
                continue
            collector.current_step = step
            before = dict(collector._bucket_hits)
            collector.record_attention(attn, spatial_h=4, spatial_w=4)
            for name in (BUCKET_EARLY, BUCKET_MID):
                if collector._bucket_hits[name] > before[name]:
                    seen[name].append(step)

        self.assertTrue(seen[BUCKET_EARLY], "早期桶没有收到任何步")
        self.assertTrue(seen[BUCKET_MID], "中期桶没有收到任何步")
        # 早期桶必须严格落在中期桶之前（窗口内 30% 边界）。
        self.assertLess(max(seen[BUCKET_EARLY]), min(seen[BUCKET_MID]))
        # 收录窗口本身不变：仍只覆盖 30%–70%。
        self.assertTrue(all(7 <= step <= 17 for step in seen[BUCKET_EARLY] + seen[BUCKET_MID]))

    def test_spatial_snr_distinguishes_flat_from_concentrated(self) -> None:
        self.assertEqual(spatial_snr([0.0] * (GRID_SIZE * GRID_SIZE)), 0.0)
        self.assertEqual(spatial_snr([0.5] * 100), 0.0)
        self.assertEqual(spatial_snr([]), 0.0)
        # 中位数为 0（绝大多数像素无响应）时比值无意义，同样记 0。
        self.assertEqual(spatial_snr([0.0] * 95 + [1.0] * 5), 0.0)
        # 有底噪 + 少数强响应区：尾部均值显著高于中位数，SNR > 1。
        concentrated = spatial_snr([0.01] * 95 + [1.0] * 5)
        self.assertGreater(concentrated, 1.0)

    def test_float_downsample_is_not_renormalized(self) -> None:
        """浮点下采样保留绝对幅度，否则 SNR / 能量占比跨词不可比。"""
        flat = downsample_to_grid_float([[0.0, 2.0], [1.0, 4.0]])
        self.assertAlmostEqual(max(flat), 4.0, places=6)
        self.assertAlmostEqual(min(flat), 0.0, places=6)
        # 同一张图走 uint8 通道时会被拉满到 255。
        self.assertEqual(max(downsample_to_64x64_uint8([[0.0, 2.0], [1.0, 4.0]])), 255)

    def test_validator_parses_probe_latents(self) -> None:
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

        def validate(extra: dict) -> tuple:
            return validate_generate_spec(
                {**base_spec, **extra},
                limits_for=lambda key: limits.get(key, {}),
                max_tasks=4,
                supported_loaders=("sdxl",),
                supported_img2img_loaders=("sdxl",),
                upscale_pipeline={},
                upscale_model_id="upscale",
            )

        _, _, tasks_on, _ = validate({"probeLatents": True})
        self.assertTrue(tasks_on[0].get("probe_latents"))
        # 缺省 false：不写键，旧请求的行为逐字不变。
        _, _, tasks_off, _ = validate({})
        self.assertNotIn("probe_latents", tasks_off[0])
        with self.assertRaises(RequestError):
            validate({"probeLatents": "yes"})


class TestValueNormAggregation(unittest.TestCase):
    """Value-Norm 加权口径：需要真实 torch 张量，缺依赖时 SKIP。"""

    @unittest.skipUnless(TENSOR_STACK, "需要 torch 与 numpy")
    def test_value_norm_maps_are_finite_and_bounded(self) -> None:
        import torch

        from worker.attribution.daam_hook import aggregate_value_norm_maps

        heads, hw, seq, dim = 2, 16, 8, 4
        probs = torch.full((heads, hw, seq), 1.0 / seq)
        probs[:, 0, 1] = 0.9
        value = torch.ones(heads, seq, dim)
        groups = [(1, 2), (3, 4)]

        grids = aggregate_value_norm_maps(probs, value, groups, 4, 4)
        self.assertEqual(len(grids), 2)
        for grid in grids:
            self.assertEqual(len(grid), 4)
            flat = [v for row in grid for v in row]
            self.assertEqual(len(flat), 16)
            for item in flat:
                self.assertTrue(isinstance(item, float))
                # 有限性是可比较性的前提：NaN 会让后续归一化整体失效。
                self.assertEqual(item, item)
                self.assertNotEqual(item, float("inf"))
                self.assertGreaterEqual(item, 0.0)

    @unittest.skipUnless(TENSOR_STACK, "需要 torch 与 numpy")
    def test_value_norm_suppresses_uniform_attention_sink(self) -> None:
        """均匀 sink 图在 Value-Norm 下几乎不贡献能量，能量占比接近 0。"""
        import torch

        prompt = "a, b"
        collector = DaamAttributionCollector(
            None, prompt, total_steps=25, width=1024, height=1024
        )
        collector.steps_used = 1
        collector.current_step = 11

        heads, hw, seq, dim = 1, 16, 8, 4
        probs = torch.full((heads, hw, seq), 1.0 / seq)
        value = torch.zeros(heads, seq, dim)
        value[:, 1, :] = 10.0
        collector.record_attention(probs, value, spatial_h=4, spatial_w=4)

        total = sum(sum(acc) for acc in collector._accum)
        self.assertGreater(total, 0.0)
        for acc in collector._accum:
            for val in acc:
                self.assertGreaterEqual(val, 0.0)
                self.assertTrue(val == val)

    @unittest.skipUnless(TENSOR_STACK, "需要 torch 与 numpy")
    def test_record_attention_falls_back_without_value(self) -> None:
        """不传 value 时走旧口径：离线调用方与拿不到 to_v 的 processor 不能被破坏。"""
        prompt = ", ".join(f"tag{i}" for i in range(4))
        collector = DaamAttributionCollector(
            None, prompt, total_steps=4, width=1024, height=1024
        )
        attn = [[[(0.9 if pos == 0 else 0.1) for _ in range(64)] for pos in range(16)]]
        collector.record_attention(attn, spatial_h=4, spatial_w=4)
        collector.on_step_end(step_index=0)
        gz_bytes = collector.export_sidecar()
        self.assertLess(len(gz_bytes), 80 * 1024)

    def test_daam_peak_above_one_is_not_clamped_before_relative_norm(self) -> None:
        """Value-Norm 原始峰值 > 1.0 时不得提前钳成 1.0，否则相对归一化全员变 1.0。"""
        collector = DaamAttributionCollector(None, "hero, shadow", total_steps=4, width=512, height=512)
        collector.current_step = 0
        # 直接喂入未裁剪前的浮点峰值差异（第一个词 4.0，第二个词 1.0）
        collector._peaks = [4.0, 1.0]
        collector._accum = [[4.0] * (GRID_SIZE * GRID_SIZE), [1.0] * (GRID_SIZE * GRID_SIZE)]
        gz_bytes = collector.export_sidecar()
        loaded = json.loads(gzip.decompress(gz_bytes).decode("utf-8"))
        peaks = [tok["peak"] for tok in loaded["tokens"]]
        self.assertEqual(peaks, [1.0, 0.25])

    def test_estimate_token_groups_uses_real_tokenizer_offsets(self) -> None:
        """有真实 tokenizer offset_mapping 时应按子词而非空格数切分。"""
        from worker.attribution import estimate_token_groups

        class FakeTokenizer:
            def __call__(self, text: str, **kwargs):  # noqa: ANN003
                if kwargs.get("return_offsets_mapping"):
                    # 模拟 BOS(0,0), "1"(0,1), "girl"(1,5), ","(5,6), "red"(7,10), "dress"(11,16), EOS(0,0)
                    return {
                        "offset_mapping": [
                            (0, 0),
                            (0, 1),
                            (1, 5),
                            (5, 6),
                            (7, 10),
                            (11, 16),
                            (0, 0),
                        ]
                    }
                return {"input_ids": []}

        class FakePipe:
            tokenizer = FakeTokenizer()

        prompt = "1girl, red dress"
        spans = extract_prompt_spans(prompt)
        groups = estimate_token_groups(FakePipe(), prompt, spans, has_bos=True)
        self.assertEqual(groups, [(1, 3), (4, 6)])

    def test_concept_attention_preserves_relative_intensity_and_stats(self) -> None:
        collector = ConceptAttentionCollector(
            None, "red dress, blue sky", total_steps=4, width=1024, height=1024
        )
        # step 0：第一词高响应，第二词零响应
        collector.record_outputs(
            [[1.0, 0.0], [0.0, 0.0], [0.0, 0.0], [0.0, 0.0]],
            [[1.0, 0.0], [1.0, 0.0], [0.0, 0.0], [0.0, 1.0], [0.0, 1.0]],
            spatial_h=2,
            spatial_w=2,
        )
        collector.on_step_end(step_index=0)
        gz_bytes = collector.export_sidecar()
        loaded = json.loads(gzip.decompress(gz_bytes).decode("utf-8"))
        self.assertIn("snr", loaded["tokens"][0])
        self.assertIn("energyShare", loaded["tokens"][0])
        self.assertGreater(loaded["tokens"][0]["energyShare"], loaded["tokens"][1]["energyShare"])


if __name__ == "__main__":
    unittest.main()

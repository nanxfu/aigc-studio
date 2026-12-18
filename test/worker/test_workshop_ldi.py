"""LDI 双层深度补全管线单元测试（零网络、零权重、纯模拟测试）。

覆盖：
1. ``worker/transport/validator.py`` 对 ``depth`` 算子 ``options.ldi`` 布尔参数的校验；
2. ``worker/workshop_runner.py`` 在 ``options.ldi=True`` 时透传 ``ldi=True`` 并输出五通道；
3. ``build_ldi_occlusion_mask`` 与 ``align_background_depth`` 的数值与尺寸不变式。

运行：python test/worker/test_workshop_ldi.py
"""

from __future__ import annotations

import importlib.util
import unittest

HAS_NUMPY = importlib.util.find_spec("numpy") is not None
HAS_PILLOW = importlib.util.find_spec("PIL") is not None

from support import (  # noqa: E402
    CONTRACT_DOC,
    DaemonUnitTest,
    FakePILImage,
    make_reference,
    make_workshop_spec,
)

import worker.transport.validator as remote_validator  # noqa: E402
from worker.workshop_runner import run_workshop_job  # noqa: E402


class FakeEncodedPng:
    def __init__(self, size=(64, 48)):
        self.size = size
        self.closed = False

    def save(self, buffer, format="PNG"):  # noqa: A002
        buffer.write(b"fake-png")

    def close(self) -> None:
        self.closed = True


class WorkshopLdiProtocolTest(DaemonUnitTest):
    def test_validator_parses_depth_ldi_option(self) -> None:
        limits_for = lambda k: CONTRACT_DOC["limits"].get(k, {})  # noqa: E731
        spec = make_workshop_spec("depth", model="da3mono-large")
        spec["workshop"]["options"] = {"ldi": True}
        _, _, _, _, options = remote_validator._parse_workshop_spec(spec, tool="depth", limits_for=limits_for)
        self.assertEqual(options, {"ldi": True})

        bad = make_workshop_spec("depth", model="da3mono-large")
        bad["workshop"]["options"] = {"ldi": "yes"}
        with self.assertRaises(remote_validator.RequestError):
            remote_validator._parse_workshop_spec(bad, tool="depth", limits_for=limits_for)

    def test_workshop_runner_depth_ldi_emits_five_channels(self) -> None:
        seen = {}

        def fake_depth(img, *, model_id: str = "", repo_id: str = "", ldi: bool = False):
            seen["ldi"] = ldi
            return {
                "depth": FakeEncodedPng(img.size),
                "normal": FakeEncodedPng(img.size),
                "bg_inpaint": FakeEncodedPng(img.size),
                "bg_depth": FakeEncodedPng(img.size),
                "fg_alpha": FakeEncodedPng(img.size),
            }

        class FakeJob:
            job_id = "job-ldi-1"
            tool = "depth"
            reference = make_reference()
            tasks = [{"name": "01", "seed": 0, "steps": 0, "cfg": 0.0}]
            pipeline = {
                "workshop": {
                    "model": "da3mono-large",
                    "repo": "depth-anything/DA3MONO-LARGE",
                    "steps": 0,
                    "options": {"ldi": True},
                }
            }

        class FakeLock:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        class FakeState:
            last_active = 0.0

        class FakeStore:
            def clear_reference(self, job):
                pass

        results = run_workshop_job(
            FakeJob(),
            state=FakeState(),
            state_lock=FakeLock(),
            job_store=FakeStore(),
            decode_reference_image_fn=lambda ref: FakePILImage((64, 48)),
            run_cutout_fn=lambda *a, **kw: None,
            run_pbr_fn=lambda *a, **kw: None,
            run_depth_fn=fake_depth,
            run_relight_fn=lambda *a, **kw: None,
            pbr_channels_fn=lambda: ("albedo", "normal", "roughness", "metallic"),
            encode_channel_fn=lambda img, ch, task: {"channel": ch, "size": img.size},
            release_memory_fn=lambda: None,
            log_fn=lambda msg: None,
        )
        self.assertTrue(seen["ldi"])
        self.assertEqual(
            [item["channel"] for item in results],
            ["depth", "normal", "bg_inpaint", "bg_depth", "fg_alpha"],
        )


@unittest.skipUnless(HAS_NUMPY and HAS_PILLOW, "numpy / Pillow 缺失时跳过")
class WorkshopLdiMathTest(unittest.TestCase):
    def test_build_ldi_occlusion_mask_dilates_foreground(self) -> None:
        import numpy as np
        from worker.inference.game_ops import build_ldi_occlusion_mask

        alpha = np.zeros((32, 32), dtype=np.float32)
        alpha[12:20, 12:20] = 1.0
        depth = np.full((32, 32), 0.8, dtype=np.float32)
        depth[12:20, 12:20] = 0.2
        mask = build_ldi_occlusion_mask(alpha, depth, dilate_px=3)
        self.assertEqual(mask.shape, (32, 32))
        self.assertEqual(int(mask[15, 15]), 255)
        # 膨胀覆盖到前景边界外 3px
        self.assertEqual(int(mask[10, 15]), 255)
        self.assertEqual(int(mask[0, 0]), 0)

    def test_align_background_depth_preserves_unmasked_and_maps_scale(self) -> None:
        import numpy as np
        from worker.inference.game_ops import align_background_depth

        fg_depth = np.linspace(0.2, 0.8, 32 * 32, dtype=np.float32).reshape(32, 32)
        raw_bg = (fg_depth - 0.1) * 0.5
        mask = np.zeros((32, 32), dtype=np.uint8)
        mask[12:20, 12:20] = 255
        aligned = align_background_depth(fg_depth, raw_bg, mask)
        self.assertEqual(aligned.shape, (32, 32))
        self.assertAlmostEqual(float(aligned[0, 0]), float(fg_depth[0, 0]), places=4)
        self.assertAlmostEqual(float(aligned[16, 16]), float(fg_depth[16, 16]), delta=0.05)

    def test_compute_disocclusion_mask_covers_non_subject_cliff(self) -> None:
        import numpy as np
        from worker.inference.game_ops import build_ldi_occlusion_mask, compute_disocclusion_mask

        depth = np.full((96, 96), 0.9, dtype=np.float32)
        depth[40:56, 44:52] = 0.2
        mask = compute_disocclusion_mask(depth, radius=7)
        self.assertEqual(mask.shape, (96, 96))
        # 非主体柱子（无 fgAlpha）同样进入几何去遮挡掩码
        self.assertEqual(int(mask[48, 48]), 255)
        self.assertEqual(int(mask[48, 40]), 255)
        # 距柱体 > 7px 的纯背景保持 0
        self.assertEqual(int(mask[48, 20]), 0)
        self.assertEqual(int(mask[10, 10]), 0)
        # 与显著性无关：fg_alpha 全 0 的 build_ldi_occlusion_mask 仍覆盖断崖
        legacy = build_ldi_occlusion_mask(np.zeros((96, 96), dtype=np.float32), depth, dilate_px=7)
        self.assertEqual(int(legacy[48, 48]), 255)
        self.assertEqual(int(legacy[10, 10]), 0)

    def test_align_background_depth_boundary_continuous_and_visibility(self) -> None:
        import numpy as np
        from worker.inference.game_ops import align_background_depth, compute_disocclusion_mask

        w = 48
        h = 48
        fg_depth = np.full((h, w), 0.6, dtype=np.float32)
        yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
        fg_depth = np.where((xx >= 18) & (xx < 30) & (yy >= 16) & (yy < 32), 0.2, 0.6 + (yy / h) * 0.3).astype(np.float32)
        raw_bg = ((fg_depth - 0.1) * 0.5 + 0.02).astype(np.float32)
        mask = compute_disocclusion_mask(fg_depth, radius=6)
        aligned = align_background_depth(fg_depth, raw_bg, mask)
        inside = mask > 0
        self.assertEqual(aligned.shape, (h, w))
        # 物理可见性不变量：被遮挡背景不得比遮挡它的前景更近
        self.assertGreaterEqual(float(np.min(aligned[inside] - fg_depth[inside])), -1e-4)
        # 掩码外保持原深度
        outside = ~inside
        self.assertTrue(np.allclose(aligned[outside], fg_depth[outside], atol=1e-4))
        # 掩码边界无深度台阶
        jump_right = np.abs(aligned[:, 1:] - aligned[:, :-1])
        boundary = inside[:, 1:] != inside[:, :-1]
        self.assertLess(float(np.max(jump_right[boundary])), 0.02)

    def test_refine_and_crisp_reduce_wide_depth_ramp(self) -> None:
        import numpy as np
        from worker.inference.game_ops import crisp_depth_edge_aware, refine_depth_edge_aware

        w = 96
        h = 96
        rgb = np.zeros((h, w, 3), dtype=np.float32)
        depth = np.zeros((h, w), dtype=np.float32)
        xs = np.arange(w, dtype=np.float32)[None, :]
        t = np.clip((xs - 32.0) / 16.0, 0.0, 1.0)
        t = np.broadcast_to(t, (h, w))
        rgb[..., 0] = 220.0 * (1 - t) + 20.0 * t
        rgb[..., 1] = 30.0 * (1 - t) + 40.0 * t
        rgb[..., 2] = 30.0 * (1 - t) + 210.0 * t
        depth = (0.15 + 0.75 * t).astype(np.float32)
        refined = refine_depth_edge_aware(depth, rgb)
        crisp = crisp_depth_edge_aware(refined, rgb)
        mid_raw = int(np.count_nonzero((depth > 0.25) & (depth < 0.8)))
        mid_crisp = int(np.count_nonzero((crisp > 0.25) & (crisp < 0.8)))
        self.assertGreater(mid_raw, 0)
        self.assertEqual(mid_crisp, 0)
        # 近 / 远高原深度保持
        self.assertAlmostEqual(float(crisp[48, 10]), 0.15, delta=0.02)
        self.assertAlmostEqual(float(crisp[48, 86]), 0.9, delta=0.02)

    def test_coverage_alpha_from_depth_soft_transition(self) -> None:
        import numpy as np
        from worker.inference.game_ops import coverage_alpha_from_depth

        fg = np.full((32, 32), 0.9, dtype=np.float32)
        bg = np.full((32, 32), 0.9, dtype=np.float32)
        mask = np.full((32, 32), 255, dtype=np.uint8)
        fg[:, :16] = 0.2
        alpha = coverage_alpha_from_depth(fg, bg, mask)
        self.assertGreater(float(alpha[16, 4]), 0.9)
        self.assertLess(float(alpha[16, 28]), 0.1)
        outside_mask = coverage_alpha_from_depth(fg, bg, np.zeros((32, 32), dtype=np.uint8))
        self.assertTrue(np.allclose(outside_mask, 1.0))

    def test_fuse_foreground_matte_blocks_bloat_and_keeps_non_subject(self) -> None:
        import numpy as np
        from worker.inference.game_ops import fuse_foreground_matte

        w = h = 64
        matte = np.zeros((h, w), dtype=np.float32)
        coverage = np.zeros((h, w), dtype=np.float32)
        matte[:, 20:32] = 1.0
        coverage[:, 20:36] = 1.0  # 主体右侧发胖 4px
        coverage[:, 48:54] = 1.0  # 独立非主体柱子
        fused = fuse_foreground_matte(matte, coverage)
        self.assertAlmostEqual(float(fused[32, 24]), 1.0, places=3)
        # 发胖带（距 matte 3px，guard=6）被抑制
        self.assertEqual(float(fused[32, 34]), 0.0)
        # 非主体柱子由深度覆盖率接管
        self.assertAlmostEqual(float(fused[32, 51]), 1.0, places=3)

    def test_compute_foreground_inpaint_mask_is_tight(self) -> None:
        import numpy as np
        from worker.inference.game_ops import compute_foreground_inpaint_mask

        w = h = 64
        depth = np.full((h, w), 0.9, dtype=np.float32)
        depth[20:44, 20:32] = 0.2
        depth[20:44, 48:54] = 0.2
        matte = np.zeros((h, w), dtype=np.float32)
        mask = compute_foreground_inpaint_mask(matte, depth)
        self.assertEqual(int(mask[32, 24]), 255)
        self.assertEqual(int(mask[32, 51]), 255)
        # 余量很小：远处背景不得被挖进补洞掩码
        self.assertEqual(int(mask[32, 40]), 0)
        self.assertEqual(int(mask[32, 60]), 0)
        # matte 存在而深度平坦时仍覆盖主体 + 小余量
        flat = np.full((h, w), 0.9, dtype=np.float32)
        matte[20:44, 20:32] = 1.0
        matte_mask = compute_foreground_inpaint_mask(matte, flat)
        self.assertEqual(int(matte_mask[32, 24]), 255)
        self.assertEqual(int(matte_mask[32, 33]), 255)
        self.assertEqual(int(matte_mask[32, 38]), 0)

    def test_assess_parallax_quality_levels(self) -> None:
        import numpy as np
        from worker.inference.game_ops import assess_parallax_quality

        w = h = 48
        flat = np.full((h, w), 0.8, dtype=np.float32)
        matte = np.zeros((h, w), dtype=np.float32)
        matte[16:30, 16:30] = 1.0
        good = assess_parallax_quality(matte, flat)
        self.assertEqual(good["level"], "good")
        self.assertEqual(good["recommendedAmplitudePct"], 1.8)

        yy, xx = np.mgrid[0:h, 0:w]
        busy = np.where((xx + yy) % 2 == 0, 0.2, 0.9).astype(np.float32)
        poor = assess_parallax_quality(matte, busy)
        self.assertEqual(poor["level"], "poor")
        self.assertLessEqual(poor["recommendedAmplitudePct"], 1.0)

        full_matte = np.ones((h, w), dtype=np.float32)
        self.assertEqual(assess_parallax_quality(full_matte, flat)["level"], "poor")

    def test_guided_layer_coverage_soft_edge(self) -> None:
        import numpy as np
        from worker.inference.game_ops import compute_layer_coverage

        w = h = 64
        rgb = np.zeros((h, w, 3), dtype=np.float32)
        rgb[:, :32] = [220, 30, 30]
        rgb[:, 32:] = [20, 40, 210]
        fg = np.full((h, w), 0.9, dtype=np.float32)
        bg = np.full((h, w), 0.9, dtype=np.float32)
        mask = np.full((h, w), 255, dtype=np.uint8)
        fg[:, :32] = 0.2
        alpha = compute_layer_coverage(rgb, fg, bg, mask)
        self.assertGreater(float(alpha[32, 10]), 0.9)
        self.assertLess(float(alpha[32, 54]), 0.1)
        band = alpha[32, 29:35]
        self.assertTrue(bool(np.any((band > 0.02) & (band < 0.98))))


if __name__ == "__main__":
    unittest.main()

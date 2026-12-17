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


if __name__ == "__main__":
    unittest.main()

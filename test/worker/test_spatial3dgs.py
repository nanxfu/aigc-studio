"""实验性单图前馈 3DGS（``tool=spatial3dgs``）单元测试。

覆盖：
1. SPZ v2 二进制编码器头部魔数、长度、低不透明度裁剪与 RDF→RUB 坐标变换；
2. PLY 编码器头部字段与二进制浮点载荷；
3. ``worker/transport/validator.py`` 对 ``spatial3dgs`` 的模型/格式/参考图校验；
4. ``worker/spatial3dgs_runner.py`` 返回 ``spz_bytes`` 并释放内存。

运行：python test/worker/test_spatial3dgs.py
"""

from __future__ import annotations

import gzip
import importlib.util
import struct
import sys
import unittest
from unittest import mock

HAS_NUMPY = importlib.util.find_spec("numpy") is not None
HAS_PILLOW = importlib.util.find_spec("PIL") is not None

from support import CONTRACT_DOC, DaemonUnitTest, FakePILImage, fake_pil_for, make_reference  # noqa: E402
import worker.transport.validator as remote_validator  # noqa: E402


class Spatial3dgsValidatorTest(DaemonUnitTest):
    def test_validate_spatial3dgs_spec_and_reference(self) -> None:
        limits_for = lambda k: CONTRACT_DOC["limits"].get(k, {})  # noqa: E731
        pipeline, repo, tasks = remote_validator.validate_spatial3dgs_spec(
            {"tool": "spatial3dgs", "model": "ml-sharp", "spatial3dgs": {"format": "spz", "precision": "bf16"}},
            limits_for=limits_for,
        )
        self.assertEqual(repo, "apple/Sharp")
        self.assertEqual(pipeline["loader"], "spatial3dgs")
        self.assertEqual(pipeline["spatial3dgs"]["format"], "spz")
        self.assertEqual(pipeline["spatial3dgs"]["precision"], "bf16")
        self.assertEqual(len(tasks), 1)

        with self.assertRaises(remote_validator.RequestError):
            remote_validator.validate_spatial3dgs_spec(
                {"tool": "spatial3dgs", "model": "unknown-model"},
                limits_for=limits_for,
            )

        with self.assertRaises(remote_validator.RequestError):
            remote_validator.validate_spatial3dgs_spec(
                {"tool": "spatial3dgs", "spatial3dgs": {"format": "obj"}},
                limits_for=limits_for,
            )

        with mock.patch.dict(sys.modules, fake_pil_for(FakePILImage((512, 384)))):
            ref = remote_validator.parse_spatial3dgs_reference(
                make_reference(),
                limits_for=limits_for,
            )
        self.assertEqual((ref["width"], ref["height"]), (512, 384))


@unittest.skipUnless(HAS_NUMPY, "numpy 缺失时跳过")
class Spatial3dgsCodecTest(unittest.TestCase):
    def test_prune_and_encode_spz_v2_and_ply(self) -> None:
        import numpy as np
        from worker.inference.spatial3dgs import (
            SPZ_MAGIC,
            SPZ_VERSION,
            encode_ply,
            encode_spz_v2,
            prune_gaussians,
        )

        xyz = np.array([[0.1, 0.2, 1.5], [0.0, 0.0, 1.0]], dtype=np.float32)
        scales = np.array([[0.05, 0.05, 0.05], [0.02, 0.02, 0.02]], dtype=np.float32)
        quats = np.array([[1.0, 0.0, 0.0, 0.0], [1.0, 0.0, 0.0, 0.0]], dtype=np.float32)
        colors = np.array([[0.8, 0.2, 0.1], [0.1, 0.9, 0.2]], dtype=np.float32)
        # 第二点不透明度低于裁剪阈值 0.004，应被裁掉
        opacities = np.array([0.9, 0.001], dtype=np.float32)

        p_xyz, p_s, p_q, p_c, p_o = prune_gaussians(xyz, scales, quats, colors, opacities)
        self.assertEqual(p_xyz.shape[0], 1)

        spz_bytes = encode_spz_v2(p_xyz, p_s, p_q, p_c, p_o)
        raw = gzip.decompress(spz_bytes)
        magic, version, num_pts, sh_deg, frac_bits, flags, reserved = struct.unpack("<IIIBBBB", raw[:16])
        self.assertEqual(magic, SPZ_MAGIC)
        self.assertEqual(version, SPZ_VERSION)
        self.assertEqual(num_pts, 1)
        self.assertEqual(sh_deg, 0)
        self.assertEqual(frac_bits, 12)
        self.assertEqual((flags, reserved), (0, 0))
        # 16 + 1 * (9 pos + 1 alpha + 3 color + 3 scale + 3 rot) = 35 bytes
        self.assertEqual(len(raw), 35)

        ply_bytes = encode_ply(p_xyz, p_s, p_q, p_c, p_o)
        self.assertTrue(ply_bytes.startswith(b"ply\nformat binary_little_endian 1.0\nelement vertex 1\n"))
        header_end = ply_bytes.index(b"end_header\n") + len(b"end_header\n")
        # 14 float32 属性 = 56 bytes
        self.assertEqual(len(ply_bytes) - header_end, 56)


@unittest.skipUnless(HAS_PILLOW, "Pillow 缺失时跳过")
class Spatial3dgsRunnerTest(unittest.TestCase):
    def test_run_spatial3dgs_job_returns_spz_bytes_and_cleans_up(self) -> None:
        import io
        from PIL import Image
        from worker.spatial3dgs_runner import run_spatial3dgs_job

        buf = io.BytesIO()
        Image.new("RGB", (64, 64), (10, 20, 30)).save(buf, format="PNG")

        class FakeJob:
            job_id = "gs-1"
            reference = {"image_bytes": buf.getvalue()}
            pipeline = {"spatial3dgs": {"model": "ml-sharp", "format": "spz"}}

        released = {"pipeline": False, "memory": False, "loaded": None}

        class FakeStore:
            def clear_reference(self, job):
                pass

            def record_loaded(self, job, secs):
                released["loaded"] = secs

        with mock.patch(
            "worker.inference.spatial3dgs.run_spatial3dgs",
            return_value={"data": b"fake-spz", "ext": "spz", "splats": 10, "load_seconds": 0.42},
        ):
            out = run_spatial3dgs_job(
                FakeJob(),
                job_store=FakeStore(),
                release_pipeline_fn=lambda: released.__setitem__("pipeline", True),
                update_job_step_fn=lambda *a: None,
                release_memory_fn=lambda: released.__setitem__("memory", True),
            )
        self.assertTrue(released["pipeline"])
        self.assertTrue(released["memory"])
        self.assertEqual(released["loaded"], 0.42)
        self.assertEqual(out[0]["mediaType"], "spatial3dgs")
        self.assertEqual(out[0]["spz_bytes"], b"fake-spz")


class Spatial3dgsQuantizationTest(unittest.TestCase):
    def test_select_amp_dtype_prefers_bf16_on_ampere_and_fp16_on_turing(self) -> None:
        from types import SimpleNamespace
        from worker.inference.spatial3dgs import _select_amp_dtype

        dev_cuda = SimpleNamespace(type="cuda")
        fake_torch_ampere = SimpleNamespace(
            bfloat16="BF16",
            float16="FP16",
            cuda=SimpleNamespace(
                is_bf16_supported=lambda: True,
                get_device_capability=lambda _d: (8, 9),
            ),
        )
        dtype, tag = _select_amp_dtype(fake_torch_ampere, dev_cuda, "auto")
        self.assertEqual((dtype, tag), ("BF16", "bf16"))

        fake_torch_turing = SimpleNamespace(
            bfloat16="BF16",
            float16="FP16",
            cuda=SimpleNamespace(
                is_bf16_supported=lambda: False,
                get_device_capability=lambda _d: (7, 5),
            ),
        )
        dtype2, tag2 = _select_amp_dtype(fake_torch_turing, dev_cuda, "auto")
        self.assertEqual((dtype2, tag2), ("FP16", "fp16"))

        dtype3, tag3 = _select_amp_dtype(fake_torch_ampere, dev_cuda, "fp32")
        self.assertEqual((dtype3, tag3), (None, "fp32"))


if __name__ == "__main__":
    unittest.main()

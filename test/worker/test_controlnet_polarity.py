"""ControlNet 控制图极性：客户端 invert 标记在 Diffusers 入口还原一次。

覆盖 ``decode_control_image()`` 的边界：

1. ``lineart`` / ``scribble`` + ``invert=True``：黑底白线 → 黑线白底；
2. ``lineart`` / ``scribble`` + ``invert=False``：保持原图；
3. ``canny`` + ``invert=True``：按契约不反转，保持黑底白边；
4. 即使输入已经是黑线白底，``invert=True`` 也按标记机械反转（由客户端保证语义）；
5. **Phase 2A ``depth``**：无论 ``invert`` 真假都逐像素保持原图（云端严禁二次反转），
   且契约 ``modesIndex["depth"] == 1``、``parse_control_spec`` 放行 ``depth``。

本地 sd-server 的 bridge 不经过这里，因此不会影响它需要的黑底白线输入。
依赖真实 Pillow 构造像素级用例；无 Pillow 的 CI 自动跳过。
"""

from __future__ import annotations

import io
import unittest

from support import CONTRACT_DOC, HAS_PILLOW, _RealPILImage

from worker.inference import reference_codec as codec


def _limits_for(key: str) -> dict:
    return CONTRACT_DOC["limits"][key]


def _control_image_png(*, white_line_on_black: bool) -> bytes:
    """128×128 PNG：一条竖线 + 纯色背景，便于断言反转后的像素。"""
    image = _RealPILImage.new("RGB", (128, 128), "black" if white_line_on_black else "white")
    line = "white" if white_line_on_black else "black"
    for y in range(128):
        image.putpixel((1, y), (255, 255, 255) if line == "white" else (0, 0, 0))
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


def _decode(mode: str, invert: bool, image_bytes: bytes):
    return codec.decode_control_image(
        {
            "mode": mode,
            "invert": invert,
            "image_bytes": image_bytes,
            "width": 128,
            "height": 128,
        },
        limits_for=_limits_for,
    )


def _depth_png(values) -> bytes:
    """128×128 的连续灰阶深度图（白近黑远）：每一行重复同一组灰阶，不做任何阈值化。

    高度必须 ≥ 契约 ``control.minEdge``（128），否则解码阶段会按「控制图过小」拒绝。
    """
    width = max(128, len(values))
    image = _RealPILImage.new("RGB", (width, 128), (0, 0, 0))
    for y in range(128):
        for x, value in enumerate(values):
            image.putpixel((x, y), (value, value, value))
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


class ControlDepthContractTest(unittest.TestCase):
    """不依赖 Pillow：契约索引与提交期白名单必须放行 depth。"""

    def test_depth_mode_index_is_one(self) -> None:
        self.assertEqual(_limits_for("control")["modesIndex"]["depth"], 1)
        self.assertIn("depth", _limits_for("control")["modes"])
        self.assertEqual(_limits_for("control")["localTypes"]["depth"], "depth")

    @unittest.skipUnless(HAS_PILLOW, "需要真实 Pillow 才能构造合法 PNG")
    def test_parse_control_spec_accepts_depth(self) -> None:
        spec = codec.parse_control_spec(
            {
                "mode": "depth",
                "image_b64": __import__("base64").b64encode(_depth_png([0, 64, 128, 255, 200, 32])).decode("ascii"),
                "strength": 0.65,
                "end": 0.55,
                "invert": False,
            },
            limits_for=_limits_for,
        )
        self.assertEqual(spec["mode"], "depth")
        self.assertEqual(spec["mode_index"], 1)
        self.assertFalse(spec["invert"])
        self.assertEqual((spec["width"], spec["height"]), (128, 128))


@unittest.skipUnless(HAS_PILLOW, "需要真实 Pillow 才能断言像素")
class ControlNetPolarityTest(unittest.TestCase):
    def test_lineart_invert_restores_black_lines_on_white(self) -> None:
        image = _decode("lineart", True, _control_image_png(white_line_on_black=True))
        try:
            self.assertEqual(image.size, (128, 128))
            self.assertEqual(image.mode, "RGB")
            self.assertEqual(image.getpixel((1, 0)), (0, 0, 0))
            self.assertEqual(image.getpixel((0, 0)), (255, 255, 255))
            self.assertEqual(image._imagen_source_size, (128, 128))
        finally:
            image.close()

    def test_scribble_invert_restores_black_lines_on_white(self) -> None:
        image = _decode("scribble", True, _control_image_png(white_line_on_black=True))
        try:
            self.assertEqual(image.getpixel((1, 0)), (0, 0, 0))
            self.assertEqual(image.getpixel((0, 0)), (255, 255, 255))
        finally:
            image.close()

    def test_lineart_without_invert_is_unchanged(self) -> None:
        image = _decode("lineart", False, _control_image_png(white_line_on_black=True))
        try:
            self.assertEqual(image.getpixel((1, 0)), (255, 255, 255))
            self.assertEqual(image.getpixel((0, 0)), (0, 0, 0))
        finally:
            image.close()

    def test_canny_ignores_invert_flag(self) -> None:
        image = _decode("canny", True, _control_image_png(white_line_on_black=True))
        try:
            self.assertEqual(image.getpixel((1, 0)), (255, 255, 255))
            self.assertEqual(image.getpixel((0, 0)), (0, 0, 0))
        finally:
            image.close()

    def test_black_lines_on_white_with_invert_still_flips(self) -> None:
        image = _decode("lineart", True, _control_image_png(white_line_on_black=False))
        try:
            self.assertEqual(image.getpixel((1, 0)), (255, 255, 255))
            self.assertEqual(image.getpixel((0, 0)), (0, 0, 0))
        finally:
            image.close()

    def test_depth_without_invert_preserves_grayscale(self) -> None:
        values = [0, 32, 90, 128, 200, 255]
        image = _decode("depth", False, _depth_png(values))
        try:
            self.assertEqual(image.size, (128, 128))
            self.assertEqual(image.mode, "RGB")
            for x, value in enumerate(values):
                self.assertEqual(image.getpixel((x, 0)), (value, value, value))
                self.assertEqual(image.getpixel((x, 127)), (value, value, value))
        finally:
            image.close()

    def test_depth_with_invert_still_preserves_grayscale(self) -> None:
        """云端红线：depth 无论 invert 真假都绝不二次反转。"""
        values = [0, 32, 90, 128, 200, 255]
        image = _decode("depth", True, _depth_png(values))
        try:
            for x, value in enumerate(values):
                self.assertEqual(image.getpixel((x, 0)), (value, value, value))
                self.assertEqual(image.getpixel((x, 127)), (value, value, value))
        finally:
            image.close()


    def test_parse_and_decode_reject_under_128px(self):
        import base64
        from worker.errors import RequestError

        for size in ((64, 64), (127, 128), (128, 127)):
            buf = io.BytesIO()
            _RealPILImage.new("RGB", size, "white").save(buf, format="PNG")
            raw = buf.getvalue()
            b64 = base64.b64encode(raw).decode("ascii")
            with self.assertRaises(RequestError) as parse_ctx:
                codec.parse_control_spec(
                    {"mode": "depth", "image_b64": b64, "invert": False},
                    limits_for=_limits_for,
                )
            self.assertIn("128px", str(parse_ctx.exception))
            with self.assertRaises(RequestError) as dec_ctx:
                codec.decode_control_image(
                    {"mode": "depth", "invert": False, "image_bytes": raw},
                    limits_for=_limits_for,
                )
            self.assertIn("128px", str(dec_ctx.exception))

if __name__ == "__main__":
    unittest.main()

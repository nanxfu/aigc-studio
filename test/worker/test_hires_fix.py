from __future__ import annotations

import base64
import io
import unittest
from unittest import mock

from support import d

try:
    from PIL import Image
except ImportError:  # pragma: no cover
    Image = None

from worker.inference import hires_fix
from worker.execution_report import normalize_execution_report


class HiresFixPlanningTests(unittest.TestCase):
    def test_execution_report_exposes_actual_memory_strategy(self) -> None:
        report = normalize_execution_report({
            "engine": "diffusers",
            "offload": True,
            "offloadStrategy": "group_offload",
            "groupBlocksPerGroup": 1,
            "layerwiseCasting": "fp8_e4m3fn",
        })
        self.assertEqual(report["offloadStrategy"], "group_offload")
        self.assertEqual(report["groupBlocksPerGroup"], 1)
        self.assertEqual(report["layerwiseCasting"], "fp8_e4m3fn")

    def test_normalizes_plan_and_derives_safe_base_canvas(self) -> None:
        plan = hires_fix.normalize_hires_fix(
            {"enabled": True, "scale": 2, "strength": 0.38, "tiled": "auto"},
            target_width=2048,
            target_height=2048,
            size_step=8,
            model_min=256,
            model_max=1344,
            model_max_pixels=1_200_000,
            limits={
                "scales": [1.5, 2],
                "strength": {"min": 0.2, "max": 0.5, "step": 0.05, "default": 0.35},
                "tiledModes": ["auto", "on", "off"],
                "tiledAbovePixels": 2 * 1024 * 1024,
                "tileSize": 1024,
                "tileOverlap": 128,
            },
        )
        self.assertEqual(plan["baseWidth"], 1024)
        self.assertEqual(plan["baseHeight"], 1024)
        self.assertEqual(plan["finalWidth"], 2048)
        self.assertEqual(plan["finalHeight"], 2048)
        self.assertEqual(plan["strength"], 0.4)
        self.assertTrue(plan["tiledActive"])
        self.assertEqual(
            hires_fix.normalize_hires_fix(
                {"tiled": False},
                target_width=1024,
                target_height=1024,
                size_step=8,
                model_min=256,
                model_max=1024,
                model_max_pixels=1_048_576,
                limits={
                    "scales": [1.5, 2],
                    "strength": {"min": 0.2, "max": 0.5, "step": 0.05, "default": 0.35},
                    "tiledModes": ["auto", "on", "off"],
                },
            )["tiled"],
            "off",
        )

    def test_invalid_scale_and_mode_are_rejected(self) -> None:
        spec = {
            "scales": [1.5, 2],
            "strength": {"min": 0.2, "max": 0.5, "step": 0.05, "default": 0.35},
            "tiledModes": ["auto", "on", "off"],
        }
        with self.assertRaisesRegex(ValueError, "scale"):
            hires_fix.normalize_hires_fix(
                {"scale": 3},
                target_width=1024,
                target_height=1024,
                size_step=8,
                model_min=256,
                model_max=1024,
                model_max_pixels=1_048_576,
                limits=spec,
            )
        with self.assertRaisesRegex(ValueError, "tiled"):
            hires_fix.normalize_hires_fix(
                {"tiled": "random"},
                target_width=1024,
                target_height=1024,
                size_step=8,
                model_min=256,
                model_max=1024,
                model_max_pixels=1_048_576,
                limits=spec,
            )

    def test_tile_geometry_covers_canvas_without_gaps(self) -> None:
        boxes = hires_fix.tile_regions(2048, 1152, tile_size=1024, overlap=128)
        self.assertEqual(boxes[0], (0, 0, 1024, 1024))
        self.assertIn((1024, 0, 2048, 1024), boxes)
        self.assertIn((0, 128, 1024, 1152), boxes)
        for y in (0, 128, 512, 1151):
            for x in (0, 128, 1024, 1536, 2047):
                self.assertTrue(any(left <= x < right and top <= y < bottom for left, top, right, bottom in boxes))


@unittest.skipIf(Image is None, "Pillow is required")
class HiresFixRuntimeTests(unittest.TestCase):
    def test_feather_masks_natural_edges_and_blends_exact_canvas(self) -> None:
        mask = hires_fix.feather_mask(
            1024,
            1024,
            overlap=128,
            left_edge=False,
            top_edge=True,
            right_edge=True,
            bottom_edge=True,
        )
        self.assertEqual(mask.getpixel((0, 0)), 0)
        self.assertEqual(mask.getpixel((512, 512)), 255)
        canvas = Image.new("RGB", (1536, 1024), (0, 0, 0))
        refined = Image.new("RGB", (1024, 1024), (255, 0, 0))
        hires_fix.blend_tile(canvas, refined, (512, 0, 1536, 1024), overlap=128)
        self.assertEqual(canvas.getpixel((1024, 512)), (255, 0, 0))

    def test_runtime_runs_two_stages_and_returns_only_final_image(self) -> None:
        calls = []

        def png_b64(image):
            buffer = io.BytesIO()
            image.save(buffer, format="PNG")
            # run_task owns and closes result images; keep the helper independent.
            return base64.b64encode(buffer.getvalue()).decode("ascii")

        def fake_run_task(_pipe, task, reference_image=None, reference_strength=None, **_kwargs):
            calls.append({
                "width": task["width"],
                "height": task["height"],
                "reference": reference_image.size if reference_image is not None else None,
                "strength": reference_strength,
            })
            size = reference_image.size if reference_image is not None else (task["width"], task["height"])
            color = (20, 80, 140) if reference_image is None else (30, 140, 200)
            return {
                "name": task["name"],
                "seed": task["seed"],
                "seconds": 0.1,
                "width": size[0],
                "height": size[1],
                "steps": task["steps"],
                "cfg": task["cfg"],
                "image_b64": png_b64(Image.new("RGB", size, color)),
            }

        plan = {
            "enabled": True,
            "scale": 2,
            "strength": 0.35,
            "tiled": "auto",
            "baseWidth": 512,
            "baseHeight": 512,
            "finalWidth": 2048,
            "finalHeight": 2048,
            "tiledActive": True,
            "tileSize": 1024,
            "tileOverlap": 128,
        }
        task = {
            "name": "01",
            "prompt": "x",
            "negative_prompt": "",
            "seed": 42,
            "width": 2048,
            "height": 2048,
            "steps": 4,
            "cfg": 1,
        }
        with mock.patch.object(d, "run_task", side_effect=fake_run_task), mock.patch.object(d, "free_cuda_cache"):
            result = d.run_hires_fix_task(None, task, plan)
        self.assertEqual(result["width"], 2048)
        self.assertEqual(result["height"], 2048)
        self.assertEqual(result["hiresFix"]["baseWidth"], 512)
        self.assertEqual(result["hiresFix"]["tileCount"], 9)
        self.assertEqual(len(calls), 10)
        self.assertEqual(calls[0]["width"], 512)
        self.assertTrue(all(call["strength"] == 0.35 for call in calls[1:]))

    def test_runtime_can_refine_an_existing_image_without_stage_one(self) -> None:
        calls = []

        def fake_run_task(_pipe, task, reference_image=None, reference_strength=None, **_kwargs):
            calls.append((task["width"], task["height"], reference_image.size, reference_strength))
            image = Image.new("RGB", reference_image.size, (40, 120, 80))
            buffer = io.BytesIO()
            image.save(buffer, format="PNG")
            image.close()
            return {
                "name": task["name"],
                "seed": task["seed"],
                "seconds": 0.1,
                "width": reference_image.size[0],
                "height": reference_image.size[1],
                "steps": task["steps"],
                "cfg": task["cfg"],
                "image_b64": base64.b64encode(buffer.getvalue()).decode("ascii"),
            }

        plan = {
            "scale": 2,
            "strength": 0.35,
            "tiled": "auto",
            "baseWidth": 512,
            "baseHeight": 512,
            "finalWidth": 1024,
            "finalHeight": 1024,
            "tiledActive": False,
            "tileSize": 1024,
            "tileOverlap": 128,
        }
        task = {
            "name": "01",
            "prompt": "x",
            "negative_prompt": "",
            "seed": 7,
            "width": 1024,
            "height": 1024,
            "steps": 4,
            "cfg": 1,
        }
        source = Image.new("RGB", (512, 512), (20, 40, 60))
        with mock.patch.object(d, "run_task", side_effect=fake_run_task):
            result = d.run_hires_fix_task(None, task, plan, reference_image=source)
        source.close()
        self.assertEqual((result["width"], result["height"]), (1024, 1024))
        self.assertEqual(result["hiresFix"]["stage1Seconds"], 0)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][2], (1024, 1024))


if __name__ == "__main__":
    unittest.main()

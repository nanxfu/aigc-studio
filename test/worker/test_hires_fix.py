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
    def test_zero_step_guard_and_progress_use_actual_truncated_schedule(self) -> None:
        for steps, strength, expected in ((4, 0.2, 1), (4, 0.35, 1), (5, 0.35, 1), (6, 0.35, 2), (25, 0.35, 8), (30, 0.35, 10)):
            with self.subTest(steps=steps, strength=strength):
                events, calls = [], []

                def fake_run(_pipe, task, reference_image=None, reference_strength=None, on_step=None, **_kwargs):
                    from worker.inference.sampling import img2img_steps

                    budget = steps if reference_image is None else img2img_steps(steps, reference_strength)
                    calls.append((reference_image is not None, budget, reference_strength))
                    for index in range(budget):
                        on_step(index + 1, budget)
                    image = Image.new("RGB", (task["width"], task["height"]), (20, 30, 40))
                    buffer = io.BytesIO()
                    image.save(buffer, format="PNG")
                    image.close()
                    return {"image_b64": base64.b64encode(buffer.getvalue()).decode("ascii")}

                task = {"name": "01", "prompt": "portrait", "negative_prompt": "", "seed": 7, "width": 256, "height": 256, "steps": steps, "cfg": 5}
                plan = {"strength": strength, "scale": 2, "tiled": "off", "tiledActive": False, "baseWidth": 128, "baseHeight": 128}
                with mock.patch.object(d, "run_task", side_effect=fake_run), mock.patch.object(d, "_sync_cuda"):
                    result = d.run_hires_fix_task(None, task, plan, on_step=lambda s, total: events.append((s, total)))
                total = steps + expected
                self.assertEqual(calls[1][1], expected)
                self.assertEqual(result["hiresFix"]["stage2Steps"], expected)
                self.assertEqual(result["hiresFix"]["requestedStrength"], strength)
                self.assertEqual(events[0], (0, total))
                self.assertEqual(events[-1], (total, total))
                self.assertEqual({value for _, value in events}, {total})
                self.assertEqual([s for s, _ in events], sorted(s for s, _ in events))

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

    def test_accumulator_leaves_zero_base_bleed_in_overlaps_and_corners(self) -> None:
        boxes = hires_fix.tile_regions(1536, 1536, tile_size=1024, overlap=128)
        self.assertEqual(len(boxes), 4)
        fallback = Image.new("RGB", (1536, 1536), (0, 0, 0))
        acc = hires_fix.TileBlendAccumulator(1536, 1536, overlap=128)
        tile = Image.new("RGB", (1024, 1024), (255, 40, 10))
        try:
            for box in boxes:
                acc.add(tile, box)
            out = acc.finalize(fallback=fallback)
        finally:
            tile.close()
            fallback.close()
        try:
            # Seam center (x=768, y=200) and 4-way corner center (x=768, y=768)
            # must be 100% refined color with zero black fallback bleed.
            self.assertEqual(out.getpixel((768, 200)), (255, 40, 10))
            self.assertEqual(out.getpixel((768, 768)), (255, 40, 10))
            self.assertEqual(out.getpixel((0, 0)), (255, 40, 10))
            self.assertEqual(out.getpixel((1535, 1535)), (255, 40, 10))
        finally:
            out.close()

    def test_tiled_runtime_crops_clean_bridge_and_reports_monotonic_progress(self) -> None:
        tile_inputs = []
        step_events = []
        preview_stages = []

        def png_b64(image):
            buffer = io.BytesIO()
            image.save(buffer, format="PNG")
            return base64.b64encode(buffer.getvalue()).decode("ascii")

        def fake_run_task(_pipe, task, reference_image=None, reference_strength=None, on_step=None, on_preview=None, **_kwargs):
            if on_preview is not None:
                preview_stages.append(task["name"])
            sub_total = 4 if reference_image is None else 2
            if on_step is not None:
                for step in range(1, sub_total + 1):
                    on_step(step, sub_total)
            if reference_image is None:
                img = Image.new("RGB", (task["width"], task["height"]), (10, 20, 30))
            else:
                tile_inputs.append(reference_image.getpixel((0, 0)))
                img = Image.new("RGB", reference_image.size, (200, 150, 100))
            try:
                encoded = png_b64(img)
                size = img.size
            finally:
                img.close()
            return {
                "name": task["name"],
                "seed": task["seed"],
                "seconds": 0.05,
                "width": size[0],
                "height": size[1],
                "steps": task["steps"],
                "cfg": task["cfg"],
                "image_b64": encoded,
            }

        plan = {
            "enabled": True,
            "scale": 2,
            "strength": 0.5,
            "tiled": "on",
            "baseWidth": 768,
            "baseHeight": 768,
            "finalWidth": 1536,
            "finalHeight": 1536,
            "tiledActive": True,
            "tileSize": 1024,
            "tileOverlap": 128,
        }
        task = {
            "name": "01",
            "prompt": "x",
            "negative_prompt": "",
            "seed": 42,
            "width": 1536,
            "height": 1536,
            "steps": 4,
            "cfg": 1,
        }
        with mock.patch.object(d, "run_task", side_effect=fake_run_task), mock.patch.object(d, "free_cuda_cache"):
            result = d.run_hires_fix_task(
                None,
                task,
                plan,
                on_step=lambda s, t: step_events.append((s, t)),
                on_preview=lambda *_args: None,
            )
        # Every tile must read the clean (10, 20, 30) bridge, never a prior (200, 150, 100) tile.
        self.assertEqual(tile_inputs, [(10, 20, 30)] * 4)
        # Only stage 1 receives full-canvas on_preview; tiled passes skip local tile jitter.
        self.assertEqual(preview_stages, ["01"])
        # Global progress must be strictly non-decreasing with a constant total.
        totals = {total for _, total in step_events}
        self.assertEqual(len(totals), 1)
        steps = [step for step, _ in step_events]
        self.assertEqual(steps, sorted(steps))
        self.assertEqual(steps[-1], next(iter(totals)))
        # Decoded final image center corner must be 100% refined color.
        final_img = Image.open(io.BytesIO(base64.b64decode(result["image_b64"])))
        try:
            self.assertEqual(final_img.getpixel((768, 768)), (200, 150, 100))
        finally:
            final_img.close()


if __name__ == "__main__":
    unittest.main()

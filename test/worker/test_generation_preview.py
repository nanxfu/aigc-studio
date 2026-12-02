"""Real tensor/JPEG coverage when torch is installed, plus dependency-free fallbacks."""
from __future__ import annotations

import base64
import importlib.util
import io
import unittest

from support import DaemonUnitTest, d, TASKS
from unittest import mock
from worker.inference.preview import LatentPreview


class GenerationPreviewTest(DaemonUnitTest):
    def test_unsupported_pipeline_does_not_import_or_touch_latents(self):
        emit = mock.Mock()
        LatentPreview(emit)(object(), object(), 1, 4)
        emit.assert_not_called()

    def test_execute_routes_preview_to_polling_and_sse(self):
        job, _ = d.JOB_STORE.submit({"loader": "sdxl"}, "model", TASKS)
        d.JOB_STORE.mark_running(job)
        preview = {"image_b64": "jpeg", "width": 32, "height": 32, "step": 1, "steps": 4}

        def sample(*args, on_preview=None, **kwargs):
            on_preview.emit(preview)
            self.assertEqual(d.JOB_STORE.payload(job)["preview"], preview)
            return []

        with mock.patch.object(d, "ensure_pipeline", return_value=(object(), 0)), mock.patch.object(d, "run_tasks", side_effect=sample):
            d.execute_job(job)
        self.assertEqual(job.status, d.JOB_STATUS_DONE)
        events = [item["data"] for item in d.EVENTS.replay() if item["data"].get("preview")]
        self.assertEqual(events[-1]["preview"], preview)
        self.assertNotIn("preview", d.JOB_STORE.payload(job))

    @unittest.skipUnless(all(importlib.util.find_spec(name) for name in ("torch", "PIL", "numpy")), "optional tensor stack")
    def test_real_tensor_jpeg_is_bounded_throttled_and_never_decodes_vae(self):
        import torch
        from PIL import Image

        emitted = []
        clock = [0.0]
        pipe = type("StableDiffusionXLPipeline", (), {"vae": None})()
        latent = torch.randn(1, 4, 96, 64)
        before = latent.clone()
        preview = LatentPreview(emitted.append, clock=lambda: clock[0])
        preview(pipe, latent, 1, 4)
        preview(pipe, latent, 2, 4)
        self.assertEqual(len(emitted), 1)
        clock[0] = 1.1
        preview(pipe, latent, 3, 4)
        self.assertEqual(len(emitted), 2)
        self.assertTrue(torch.equal(latent, before))
        with Image.open(io.BytesIO(base64.b64decode(emitted[0]["image_b64"]))) as image:
            self.assertEqual(image.format, "JPEG")
            self.assertEqual(image.size, (64, 96))
        self.assertLess(len(emitted[0]["image_b64"]), 48_000)
        clock[0] = 2.2
        preview(pipe, torch.randn(1, 4, 192, 96), 4, 4)
        self.assertEqual((emitted[-1]["width"], emitted[-1]["height"]), (64, 128))
        # A transport failure disables preview without raising into generation.
        broken = LatentPreview(lambda value: (_ for _ in ()).throw(RuntimeError("offline")))
        broken(pipe, latent, 1, 4)
        self.assertTrue(broken.disabled)


if __name__ == "__main__":
    unittest.main()

"""Cheap SDXL latent previews. Never decode the VAE or allocate another model."""

from __future__ import annotations

import base64
import io
import time


class LatentPreview:
    """Project four SDXL latent channels to an approximate RGB thumbnail, at most 1 Hz.

    Other latent formats deliberately return nothing. Preview errors disable this
    instance and never interrupt inference; all imports stay lazy for CPU-only hosts.
    """

    def __init__(self, emit, *, clock=time.monotonic):
        self.emit = emit
        self.clock = clock
        self.last_at = None
        self.disabled = False

    def __call__(self, pipe, latents, step: int, steps: int) -> None:
        if self.disabled or latents is None:
            return
        now = self.clock()
        if self.last_at is not None and now - self.last_at < 1.0:
            return
        # The projection is specific to SDXL, including derived img2img/inpaint pipes.
        if not type(pipe).__name__.startswith("StableDiffusionXL"):
            return
        self.last_at = now
        try:
            import torch
            from PIL import Image

            if latents.ndim != 4 or latents.shape[1] != 4:
                self.disabled = True
                return
            with torch.no_grad():
                sample = latents[:1].detach().float()
                height, width = sample.shape[2:]
                scale = min(1.0, 128 / max(height, width))
                sample = torch.nn.functional.interpolate(
                    sample, size=(max(1, round(height * scale)), max(1, round(width * scale))),
                    mode="bilinear", align_corners=False,
                )[0]
                factors = sample.new_tensor([
                    [0.365, 0.423, 0.434], [-0.253, -0.004, -0.106],
                    [0.107, 0.111, -0.036], [-0.316, -0.249, -0.218],
                ])
                rgb = torch.einsum("chw,cr->hwr", sample, factors)
                pixels = ((rgb / 2 + 0.5).clamp(0, 1) * 255).byte().cpu().numpy()
            with Image.fromarray(pixels) as image:
                buffer = io.BytesIO()
                image.save(buffer, format="JPEG", quality=65)
                self.emit({
                    "image_b64": base64.b64encode(buffer.getvalue()).decode("ascii"),
                    "width": image.width, "height": image.height,
                    "step": int(step), "steps": int(steps),
                })
        except Exception:
            self.disabled = True

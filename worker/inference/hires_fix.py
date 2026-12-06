"""Pure planning helpers for two-stage Hires Fix.

The runtime executor lives in :mod:`worker.daemon`; this module only contains
normalization, base-canvas derivation and tile geometry so it can be tested
without torch or CUDA.
"""

from __future__ import annotations

import math


def _positive_number(value, default):
    try:
        number = float(value)
    except (TypeError, ValueError):
        return float(default)
    return number if math.isfinite(number) and number > 0 else float(default)


def _align(value, step):
    return max(step, int(math.floor(value / step)) * step)


def base_size_for_target(
    width,
    height,
    *,
    scale,
    step,
    minimum,
    maximum,
    max_pixels,
):
    """Derive the stage-1 canvas from the final target without changing ratio."""
    scale = _positive_number(scale, 2)
    step = int(step)
    raw_width = int(math.floor(int(width) / scale / step) * step)
    raw_height = int(math.floor(int(height) / scale / step) * step)
    base_width = max(int(minimum), min(int(maximum), raw_width))
    base_height = max(int(minimum), min(int(maximum), raw_height))
    pixel_scale = min(1.0, math.sqrt(max(1, int(max_pixels)) / max(1, base_width * base_height)))
    if pixel_scale < 1:
        base_width = max(int(minimum), _align(base_width * pixel_scale, step))
        base_height = max(int(minimum), _align(base_height * pixel_scale, step))
    return {"width": base_width, "height": base_height}


def normalize_hires_fix(
    raw,
    *,
    target_width,
    target_height,
    size_step,
    model_min,
    model_max,
    model_max_pixels,
    limits: dict,
):
    """Return a normalized job-level Hires Fix plan.

    ``target_width`` / ``target_height`` are final output dimensions. Invalid
    plans raise ``ValueError`` with a user-facing message.
    """
    if raw in (None, False, ""):
        return None
    if not isinstance(raw, dict):
        raise ValueError("hiresFix 必须是对象")
    if raw.get("enabled") is not None and not isinstance(raw.get("enabled"), bool):
        raise ValueError("hiresFix.enabled 必须是布尔值")
    if raw.get("enabled") is False:
        return None

    allowed_scales = tuple(float(item) for item in (limits.get("scales") or (1.5, 2)))
    scale = _positive_number(raw.get("scale"), limits.get("defaultScale") or 2)
    if not any(abs(scale - item) < 1e-9 for item in allowed_scales):
        raise ValueError(f"hiresFix.scale 只支持 {' / '.join(str(item) for item in allowed_scales)}")

    raw_strength_spec = limits.get("strength")
    strength_spec: dict = raw_strength_spec if isinstance(raw_strength_spec, dict) else {}
    minimum = float(strength_spec.get("min") or 0.2)
    maximum = float(strength_spec.get("max") or 0.5)
    step = float(strength_spec.get("step") or 0.05)
    strength = _positive_number(raw.get("strength"), strength_spec.get("default") or 0.35)
    strength = min(maximum, max(minimum, strength))
    strength = minimum + round((strength - minimum) / step) * step
    strength = round(min(maximum, max(minimum, strength)), 2)

    tiled_modes = tuple(str(item) for item in (limits.get("tiledModes") or ("auto", "on", "off")))
    raw_tiled = raw.get("tiled")
    if raw_tiled is True:
        raw_tiled = "on"
    elif raw_tiled is False:
        raw_tiled = "off"
    tiled = str(raw_tiled or limits.get("defaultTiled") or "auto").strip().lower()
    if tiled not in tiled_modes:
        raise ValueError(f"hiresFix.tiled 只支持 {' / '.join(tiled_modes)}")

    base = base_size_for_target(
        target_width,
        target_height,
        scale=scale,
        step=size_step,
        minimum=model_min,
        maximum=model_max,
        max_pixels=model_max_pixels,
    )
    target_pixels = int(target_width) * int(target_height)
    tiled_active = tiled == "on" or (
        tiled == "auto" and target_pixels > int(limits.get("tiledAbovePixels") or 2 * 1024 * 1024)
    )
    return {
        "enabled": True,
        "scale": scale,
        "strength": strength,
        "tiled": tiled,
        "baseWidth": base["width"],
        "baseHeight": base["height"],
        "finalWidth": int(target_width),
        "finalHeight": int(target_height),
        "tiledActive": bool(tiled_active),
        "tileSize": int(limits.get("tileSize") or 1024),
        "tileOverlap": int(limits.get("tileOverlap") or 128),
        "bridge": "lanczos",
    }


def tile_regions(width, height, *, tile_size=1024, overlap=128):
    """Return full-coverage, overlap-aware tile boxes as ``(left, top, right, bottom)``."""
    width = max(1, int(width))
    height = max(1, int(height))
    tile_size = max(64, int(tile_size))
    overlap = max(0, min(tile_size - 1, int(overlap)))
    stride = max(1, tile_size - overlap)
    tile_width = min(tile_size, width)
    tile_height = min(tile_size, height)
    xs = []
    x = 0
    while True:
        x = min(x, max(0, width - tile_width))
        if x not in xs:
            xs.append(x)
        if x + tile_width >= width:
            break
        x += stride
    ys = []
    y = 0
    while True:
        y = min(y, max(0, height - tile_height))
        if y not in ys:
            ys.append(y)
        if y + tile_height >= height:
            break
        y += stride
    return [
        (x, y, x + tile_width, y + tile_height)
        for y in ys
        for x in xs
    ]


def _feather_axes(width, height, *, overlap, left_edge, top_edge, right_edge, bottom_edge):
    """Build separable 1D cosine feather weights; canvas-edge sides stay 1.0."""
    width = max(1, int(width))
    height = max(1, int(height))
    overlap = max(1, min(int(overlap), width, height))
    x_weights = [1.0] * width
    y_weights = [1.0] * height
    if not left_edge:
        for index in range(overlap):
            x_weights[index] = 0.5 - 0.5 * math.cos(math.pi * index / overlap)
    if not right_edge:
        for index in range(overlap):
            x_weights[width - overlap + index] = min(
                x_weights[width - overlap + index],
                0.5 + 0.5 * math.cos(math.pi * index / overlap),
            )
    if not top_edge:
        for index in range(overlap):
            y_weights[index] = 0.5 - 0.5 * math.cos(math.pi * index / overlap)
    if not bottom_edge:
        for index in range(overlap):
            y_weights[height - overlap + index] = min(
                y_weights[height - overlap + index],
                0.5 + 0.5 * math.cos(math.pi * index / overlap),
            )
    return x_weights, y_weights


def feather_mask(width, height, *, overlap, left_edge, top_edge, right_edge, bottom_edge):
    """Build a separable cosine feather mask; canvas-edge sides stay opaque."""
    from PIL import Image

    width = max(1, int(width))
    height = max(1, int(height))
    x_weights, y_weights = _feather_axes(
        width,
        height,
        overlap=overlap,
        left_edge=left_edge,
        top_edge=top_edge,
        right_edge=right_edge,
        bottom_edge=bottom_edge,
    )
    mask = Image.new("L", (width, height))
    pixels = mask.load()
    assert pixels is not None
    for y in range(height):
        yw = y_weights[y]
        for x in range(width):
            pixels[x, y] = max(0, min(255, round(x_weights[x] * yw * 255)))
    return mask


class TileBlendAccumulator:
    """Normalized cosine-weighted tile accumulator (zero unrefined bleed).

    Sequential ``Image.paste`` with feathered edges leaks 25%–56% of the blurry
    Lanczos base image into tile seams and 4-way corners. Accumulating
    ``sum(tile * weight) / sum(weight)`` guarantees 100% refined pixels across
    every overlap band and corner intersection.
    """

    def __init__(self, width, height, *, overlap=128):
        self.width = max(1, int(width))
        self.height = max(1, int(height))
        self.overlap = max(1, int(overlap))
        try:
            import numpy as np
        except ImportError:  # pragma: no cover - fallback when numpy absent
            np = None
        self._np = np
        self._rgb: object
        self._weight: object
        if np is not None:
            self._rgb = np.zeros((self.height, self.width, 3), dtype=np.float32)
            self._weight = np.zeros((self.height, self.width), dtype=np.float32)
        else:
            size = self.width * self.height
            self._rgb = [[0.0, 0.0, 0.0] for _ in range(size)]
            self._weight = [0.0] * size

    def add(self, refined, box) -> None:
        left, top, right, bottom = box
        tile_w = right - left
        tile_h = bottom - top
        x_weights, y_weights = _feather_axes(
            tile_w,
            tile_h,
            overlap=self.overlap,
            left_edge=left == 0,
            top_edge=top == 0,
            right_edge=right == self.width,
            bottom_edge=bottom == self.height,
        )
        # Keep a tiny positive floor so outer overlap edges still contribute if
        # only one tile lands on a boundary pixel (avoids division by zero).
        eps = 1e-4
        if self._np is not None:
            from typing import Any, cast

            np = self._np
            rgb_arr = cast(Any, self._rgb)
            weight_arr = cast(Any, self._weight)
            xw = np.maximum(np.asarray(x_weights, dtype=np.float32), eps)
            yw = np.maximum(np.asarray(y_weights, dtype=np.float32), eps)
            weights = yw[:, None] * xw[None, :]
            tile_arr = np.asarray(refined.convert("RGB"), dtype=np.float32)
            rgb_arr[top:bottom, left:right, :] += tile_arr * weights[:, :, None]
            weight_arr[top:bottom, left:right] += weights
            return
        from typing import Any, cast

        rgb_list = cast(list[list[float]], self._rgb)
        weight_list = cast(list[float], self._weight)
        rgb_tile = refined.convert("RGB")
        src = rgb_tile.load()
        assert src is not None
        for ty in range(tile_h):
            yw = max(y_weights[ty], eps)
            row_offset = (top + ty) * self.width + left
            for tx in range(tile_w):
                w = yw * max(x_weights[tx], eps)
                r, g, b = cast(Any, src[tx, ty])
                idx = row_offset + tx
                cell = rgb_list[idx]
                cell[0] += r * w
                cell[1] += g * w
                cell[2] += b * w
                weight_list[idx] += w

    def finalize(self, *, fallback=None):
        from typing import Any, cast
        from PIL import Image

        if self._np is not None:
            np = self._np
            rgb_arr = cast(Any, self._rgb)
            weight_arr = cast(Any, self._weight)
            mask = weight_arr > 0
            safe_w = np.where(mask, weight_arr, 1.0)
            out = rgb_arr / safe_w[:, :, None]
            if fallback is not None and not bool(np.all(mask)):
                fb = np.asarray(fallback.convert("RGB"), dtype=np.float32)
                out = np.where(mask[:, :, None], out, fb)
            arr = np.clip(np.rint(out), 0, 255).astype(np.uint8)
            return Image.fromarray(arr, mode="RGB")

        rgb_list = cast(list[list[float]], self._rgb)
        weight_list = cast(list[float], self._weight)
        result = Image.new("RGB", (self.width, self.height))
        dst = result.load()
        assert dst is not None
        fb_px = fallback.convert("RGB").load() if fallback is not None else None
        for y in range(self.height):
            row = y * self.width
            for x in range(self.width):
                idx = row + x
                w = weight_list[idx]
                if w > 0:
                    r, g, b = rgb_list[idx]
                    dst[x, y] = (
                        max(0, min(255, round(r / w))),
                        max(0, min(255, round(g / w))),
                        max(0, min(255, round(b / w))),
                    )
                elif fb_px is not None:
                    dst[x, y] = fb_px[x, y]
        return result


def blend_tile(canvas, refined, box, *, overlap):
    """Feather one refined tile into the full canvas and return the new canvas."""
    left, top, right, bottom = box
    width = right - left
    height = bottom - top
    full_width, full_height = canvas.size
    mask = feather_mask(
        width,
        height,
        overlap=overlap,
        left_edge=left == 0,
        top_edge=top == 0,
        right_edge=right == full_width,
        bottom_edge=bottom == full_height,
    )
    region = canvas.crop(box)
    blended = region.copy()
    blended.paste(refined, (0, 0), mask)
    canvas.paste(blended, (left, top))
    region.close()
    blended.close()
    return canvas

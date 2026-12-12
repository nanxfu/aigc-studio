"""Sampling budgets shared by img2img progress, Hires Fix and Union guidance."""

from __future__ import annotations

import math


def img2img_steps(steps: int, strength: float) -> int:
    """Match Diffusers' truncated schedule, including its floor rounding."""
    return min(int(steps), max(0, int(int(steps) * float(strength))))


def refinement_strength(steps: int, strength: float) -> float:
    """Keep the selected schedule and add only enough noise to avoid zero steps."""
    if img2img_steps(steps, strength) > 0:
        return float(strength)
    return min(1.0, math.nextafter(1.0 / max(1, int(steps)), 1.0))


def control_guidance_end(end: float, effective_steps: int) -> float:
    """Ensure the first retained step receives control even for one-step edits."""
    return min(1.0, max(float(end), 1.0 / max(1, int(effective_steps))))

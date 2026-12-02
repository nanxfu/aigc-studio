"""Choose the allocator before torch import; WSL does not support CUDA VMM here."""
from __future__ import annotations

import os
import platform


def configure_cuda_allocator(env=None, *, release=None) -> str:
    values = os.environ if env is None else env
    # Both PyTorch aliases are user-owned when explicitly set.
    configured = values.get("PYTORCH_ALLOC_CONF") or values.get("PYTORCH_CUDA_ALLOC_CONF")
    if configured:
        return configured
    kernel = platform.release() if release is None else release
    is_wsl = "microsoft" in kernel.lower() or "wsl" in kernel.lower()
    selected = "expandable_segments:False" if is_wsl else "expandable_segments:True"
    values["PYTORCH_CUDA_ALLOC_CONF"] = selected
    return selected

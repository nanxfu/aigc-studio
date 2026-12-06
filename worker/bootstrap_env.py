"""Worker 冷启动环境加速探测（纯标准库，严禁在模块顶层导入三方依赖）。

遵循物理铁律 1：Kaggle / Colab 临时容器在 pip install 完成前就会导入本模块，
因此仅使用 Python 标准库探测 `uv`、`hf_xet` 与 `hf_transfer`，并在不覆盖用户
显式环境变量的前提下开启高性能权重下载加速。
"""

from __future__ import annotations

import importlib.util
import os
import shutil
from typing import Any


def detect_uv_binary() -> str | None:
    """探测本机/容器内可用的 Rust `uv` 可执行文件。"""
    return shutil.which("uv")


def configure_hf_download_acceleration(env: dict[str, str] | None = None) -> dict[str, Any]:
    """在不覆盖显式配置的前提下，自动开启 hf_xet / hf_transfer 下载加速。"""
    target = os.environ if env is None else env
    applied: dict[str, str] = {}

    if "HF_XET_HIGH_PERFORMANCE" not in target:
        target["HF_XET_HIGH_PERFORMANCE"] = "1"
        applied["HF_XET_HIGH_PERFORMANCE"] = "1"

    has_hf_xet = importlib.util.find_spec("hf_xet") is not None
    has_hf_transfer = importlib.util.find_spec("hf_transfer") is not None

    if has_hf_transfer and "HF_HUB_ENABLE_HF_TRANSFER" not in target:
        target["HF_HUB_ENABLE_HF_TRANSFER"] = "1"
        applied["HF_HUB_ENABLE_HF_TRANSFER"] = "1"

    return {
        "uv_bin": detect_uv_binary(),
        "hf_xet_installed": has_hf_xet,
        "hf_transfer_installed": has_hf_transfer,
        "hf_xet_high_performance": target.get("HF_XET_HIGH_PERFORMANCE", ""),
        "hf_transfer_enabled": target.get("HF_HUB_ENABLE_HF_TRANSFER", ""),
        "applied": applied,
    }

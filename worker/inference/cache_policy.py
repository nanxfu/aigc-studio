"""Pure policies for worker pipeline caching and CPU-RAM residency.

The daemon keeps these decisions separate from I/O and torch handles:

* ``split_pipeline_cache_keys`` removes LoRA/style adapter fields from the base
  identity so a base-cache hit can switch adapters without rebuilding weights.
* ``cache_ram_limit_gb`` / ``should_cache_inactive_base`` implement the
  ``WORKER_MAX_CACHE_RAM_GB`` opt-in gate.  The default is disabled, and even an
  explicit positive value is ignored on hosts with less than 48 GB RAM.

Keeping this module pure makes the expensive/unsafe parts easy to unit test and
prevents the cache policy from drifting between the load path and diagnostics.
"""

from __future__ import annotations

import json
import math
import os

CACHE_RAM_ENV = "WORKER_MAX_CACHE_RAM_GB"
MIN_CACHE_RAM_HOST_GB = 48.0

# Adapter-only fields.  Everything else (base, dtype, quantization, offload,
# scheduler, acceleration switches, downloads, ...) belongs to the base key.
ADAPTER_FIELDS = ("lora", "styleLora", "styleLoras")


def _canonical(value) -> str:  # noqa: ANN001
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), default=str)


def _has_adapter_value(value) -> bool:  # noqa: ANN001
    if value is None:
        return False
    if isinstance(value, (list, tuple, dict, str)) and not value:
        return False
    return True


def split_pipeline_cache_keys(spec: dict) -> tuple[str, str]:
    """Return ``(base_key, adapter_key)`` for a pipeline spec.

    Adapter entries are removed from the base key and normalized independently.
    A missing adapter field and an explicit ``None``/empty list therefore map to
    the same adapter key, which avoids pointless reloads for generated assets
    that keep optional keys with null values.
    """
    if not isinstance(spec, dict):
        raise TypeError("pipeline spec 必须是对象")
    base = {key: value for key, value in spec.items() if key not in ADAPTER_FIELDS}
    adapter = {
        key: spec[key]
        for key in ADAPTER_FIELDS
        if key in spec and _has_adapter_value(spec[key])
    }
    return _canonical(base), _canonical(adapter)


def combined_pipeline_key(base_key: str, adapter_key: str) -> str:
    """Stable compatibility key for callers that still read ``pipeline_key``."""
    return _canonical([base_key, adapter_key])


def cache_ram_limit_gb(raw=None, *, env=None) -> float:  # noqa: ANN001
    """Parse the opt-in RAM-cache ceiling; invalid/disabled values return ``0``.

    ``raw`` is useful for tests.  In production it is read from
    ``WORKER_MAX_CACHE_RAM_GB`` and must be a finite positive number.  Values
    such as ``nan``/``inf`` are rejected rather than leaking an unbounded cache.
    """
    values = os.environ if env is None else env
    value = values.get(CACHE_RAM_ENV) if raw is None else raw
    if value is None or isinstance(value, bool):
        return 0.0
    try:
        parsed = float(str(value).strip())
    except (TypeError, ValueError):
        return 0.0
    if not math.isfinite(parsed) or parsed <= 0:
        return 0.0
    return parsed


def should_cache_inactive_base(
    limit_gb: float,
    host_ram_gb: float | None,
    estimated_gb: float | None = None,
) -> bool:
    """Return whether one inactive base may be parked in CPU RAM.

    The gate requires **all** of:

    * an explicitly enabled positive limit;
    * at least 48 GB host RAM;
    * a known estimate no larger than the configured ceiling (when available).

    Unknown host RAM fails closed.  Unknown model size is allowed because the
    caller may only have remote/download metadata; the single-entry cap still
    bounds the cache.
    """
    if not isinstance(limit_gb, (int, float)) or isinstance(limit_gb, bool):
        return False
    if not math.isfinite(float(limit_gb)) or float(limit_gb) <= 0:
        return False
    if host_ram_gb is None:
        return False
    try:
        host = float(host_ram_gb)
    except (TypeError, ValueError):
        return False
    if not math.isfinite(host) or host < MIN_CACHE_RAM_HOST_GB:
        return False
    if estimated_gb is None:
        return True
    try:
        estimate = float(estimated_gb)
    except (TypeError, ValueError):
        return True
    if not math.isfinite(estimate) or estimate < 0:
        return True
    return estimate <= float(limit_gb)


def host_ram_gb() -> float | None:
    """Best-effort physical RAM probe without adding a hard psutil dependency."""
    try:
        import psutil

        return float(psutil.virtual_memory().total) / (1024**3)
    except Exception:
        pass
    try:
        sysconf = getattr(os, "sysconf", None)
        if callable(sysconf):
            pages = sysconf("SC_PHYS_PAGES")
            page_size = sysconf("SC_PAGE_SIZE")
            if isinstance(pages, int) and isinstance(page_size, int) and pages > 0 and page_size > 0:
                return float(pages * page_size) / (1024**3)
    except Exception:
        pass
    return None


def estimate_spec_gb(spec: dict) -> float | None:
    """Small helper for the RAM gate using model/download metadata when present."""
    if not isinstance(spec, dict):
        return None
    # CPU RAM must hold the actual weights, so the download-size estimate is a
    # closer proxy than the (often lower, offload-assisted) peak VRAM reading.
    for key in ("downloadGb", "download_gb"):
        value = spec.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0:
            return float(value)
    for key in ("peakVramMb", "peak_vram_mb"):
        value = spec.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0:
            return float(value) / 1024.0
    return None

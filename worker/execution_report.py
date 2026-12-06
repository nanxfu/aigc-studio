"""Normalize what actually ran for a completed generation result.

Mirrors ``shared/execution-report.js``.  The loaded pipeline spec is the
authoritative source: a plan may request BF16 while the loader fell back to a
different dtype or offload strategy during OOM recovery.
"""

from __future__ import annotations

import re
import importlib.metadata

from worker.version_requirements import normalize_version

_PLAN_DIGEST_RE = re.compile(r"^[a-f0-9]{64}$")
_ENGINES = ("diffusers", "sd-cpp", "cloud-api")


def _text(value, limit=160):  # noqa: ANN001, ANN202
    if not isinstance(value, str):
        return None
    text = value.strip()
    return text[:limit] if text else None


def _version(value):  # noqa: ANN001, ANN202
    normalized = normalize_version(value)
    return normalized[1][:80] if normalized else None


def _bool(value):  # noqa: ANN001, ANN202
    return value if isinstance(value, bool) else None


def normalize_execution_report(value) -> dict | None:  # noqa: ANN001
    if not isinstance(value, dict):
        return None
    engine = value.get("engine") if value.get("engine") in _ENGINES else None
    report = {
        "engine": engine,
        "engineVersion": _version(value.get("engineVersion")),
        "precision": _text(value.get("precision"), 40),
        "backend": _text(value.get("backend"), 24),
        "offload": _bool(value.get("offload")),
        "downgraded": value.get("downgraded") is True,
    }
    offload_strategy = _text(value.get("offloadStrategy"), 40)
    if offload_strategy:
        report["offloadStrategy"] = offload_strategy
    blocks = value.get("groupBlocksPerGroup")
    if isinstance(blocks, int) and not isinstance(blocks, bool) and blocks > 0:
        report["groupBlocksPerGroup"] = blocks
    layerwise = _text(value.get("layerwiseCasting"), 60)
    if layerwise:
        report["layerwiseCasting"] = layerwise
    memory_fallback = _text(value.get("memoryFallback"), 120)
    if memory_fallback:
        report["memoryFallback"] = memory_fallback
    plan_id = _text(value.get("planId"))
    if plan_id:
        report["planId"] = plan_id
    digest = value.get("planDigest")
    if isinstance(digest, str) and _PLAN_DIGEST_RE.match(digest):
        report["planDigest"] = digest
    return report


def execution_report_of_spec(spec: dict | None, *, plan: dict | None = None, engine_version=None,
                             device=None, downgraded=False, offload_strategy=None,
                             group_blocks_per_group=None, layerwise_casting=None,
                             memory_fallback=None) -> dict | None:  # noqa: ANN001
    """Build a report from the pipeline spec that was actually loaded."""
    if not isinstance(spec, dict):
        return None
    plan = plan if isinstance(plan, dict) else spec.get("executionPlan")
    plan = plan if isinstance(plan, dict) else {}
    components = plan.get("components")
    diffusion = next((item for item in components if isinstance(item, dict) and item.get("role") == "diffusion"), None) if isinstance(components, list) else None
    loader = spec.get("loader")
    engine = "diffusers" if loader else None
    backend = "cuda" if isinstance(device, str) and device.startswith("cuda") else "cpu"
    runtime = plan.get("runtime")
    runtime = runtime if isinstance(runtime, dict) else {}
    raw_option = runtime.get("options")
    option: dict = raw_option if isinstance(raw_option, dict) else {}
    offload = option.get("cpuOffload")
    if offload is None:
        offload = spec.get("cpuOffload")
    return normalize_execution_report({
        "engine": engine,
        "engineVersion": engine_version or _installed("diffusers") or runtime.get("version") or runtime.get("minVersion"),
        "precision": (diffusion or {}).get("precision") or spec.get("dtype"),
        "backend": backend,
        "offload": offload if isinstance(offload, bool) else None,
        "downgraded": downgraded is True,
        "offloadStrategy": offload_strategy,
        "groupBlocksPerGroup": group_blocks_per_group,
        "layerwiseCasting": layerwise_casting,
        "memoryFallback": memory_fallback,
        "planId": plan.get("id") or spec.get("planId"),
        "planDigest": plan.get("digest") or spec.get("planDigest"),
    })


def _installed(package: str) -> str | None:
    try:
        return importlib.metadata.version(package)
    except Exception:
        return None

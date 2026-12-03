"""Plan-owned dependency checks for maintained execution.

Containers must run the versions baked into their image.  Dynamic hosts may
declare a lower bound instead.  This module is intentionally free of torch /
diffusers imports so it can run before those libraries are installed.
"""

from __future__ import annotations

import importlib.metadata

from worker.version_requirements import version_satisfies

DEPENDENCY_PACKAGES = ("torch", "torchvision", "transformers", "accelerate", "peft", "diffusers")


def installed_version(package: str) -> str | None:
    """Return the installed distribution version, or None when absent."""
    try:
        return importlib.metadata.version(package)
    except Exception:
        return None


def requirement_of(entry) -> dict | None:  # noqa: ANN001
    """Normalize a plan entry: string = exact version, object = version/minVersion."""
    if isinstance(entry, str):
        return {"version": entry} if entry.strip() else None
    if isinstance(entry, dict):
        if isinstance(entry.get("version"), str):
            return {"version": entry["version"]}
        if isinstance(entry.get("minVersion"), str):
            return {"minVersion": entry["minVersion"]}
    return None


def plan_requirements(spec: dict | None) -> dict[str, dict]:
    """Extract dependency requirements from a pipeline spec + maintained manifest."""
    spec = spec or {}
    pins = spec.get("dependencyVersions") or {}
    requirements: dict[str, dict] = {}
    if isinstance(pins, dict):
        for name, entry in pins.items():
            if name not in DEPENDENCY_PACKAGES:
                raise ValueError(f"pipeline.dependencyVersions 包含不支持的包：{name}")
            requirement = requirement_of(entry)
            if requirement is None:
                raise ValueError(f"pipeline.dependencyVersions.{name} 必须声明 version 或 minVersion")
            requirements[name] = requirement
    manifest = spec.get("maintainedPlan")
    if isinstance(manifest, dict) and manifest.get("engine") == "diffusers":
        exact = manifest.get("version")
        minimum = manifest.get("minVersion")
        if isinstance(exact, str):
            requirements["diffusers"] = {"version": exact}
        elif isinstance(minimum, str):
            requirements.setdefault("diffusers", {"minVersion": minimum})
    return requirements


def dependency_errors(spec: dict | None, *, versions=None) -> list[str]:  # noqa: ANN001
    """Return human-readable mismatches; an empty list means the plan is satisfied."""
    errors: list[str] = []
    for name, requirement in plan_requirements(spec).items():
        actual = (versions or {}).get(name) if isinstance(versions, dict) else None
        if actual is None:
            actual = installed_version(name)
        if actual is None:
            errors.append(f"缺少 {name}（执行方案要求 {format_requirement(requirement)}）")
        elif not version_satisfies(actual, requirement):
            errors.append(
                f"{name} 版本不满足执行方案：当前 {actual}，要求 {format_requirement(requirement)}"
            )
    return errors


def format_requirement(requirement: dict) -> str:
    if isinstance(requirement.get("version"), str):
        return f"=={requirement['version']}"
    if isinstance(requirement.get("minVersion"), str):
        return f">={requirement['minVersion']}"
    return "(未声明)"

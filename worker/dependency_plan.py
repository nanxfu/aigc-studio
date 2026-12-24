"""Plan-owned dependency checks for maintained execution.

Containers must run the versions baked into their image.  Dynamic hosts may
declare a lower bound instead.  This module is intentionally free of torch /
diffusers imports so it can run before those libraries are installed.
"""

from __future__ import annotations

import importlib.metadata
import re

from worker.version_requirements import compare_versions, version_satisfies

DEPENDENCY_PACKAGES = ("torch", "torchvision", "transformers", "accelerate", "peft", "diffusers")

# Built-in minimum compatible versions for dynamic environments (Kaggle/Colab)
# when neither maintainedPlan nor Host pipConstraints specifies a tighter rule.
DEFAULT_MIN_VERSIONS: dict[str, str] = {
    "diffusers": "0.35.0",
    "transformers": "4.45.0",
    "accelerate": "1.0.0",
    "peft": "0.13.0",
}

_SPEC_NAME_RE = re.compile(r"^\s*([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*(.*)$")
_CLAUSE_RE = re.compile(r"^(==|!=|>=|<=|>|<)\s*([^\s,;]+)$")


def normalize_package_name(name: str) -> str:
    """Normalize a Python distribution name per PEP 503."""
    return re.sub(r"[-_.]+", "-", str(name or "").strip()).lower()


def installed_version(package: str) -> str | None:
    """Return the installed distribution version, or None when absent."""
    try:
        return importlib.metadata.version(package)
    except Exception:
        return None


def parse_requirement_spec(spec: str) -> tuple[str, list[tuple[str, str]] | None]:
    """Parse ``name[extra] op ver, op ver`` into ``(normalized_name, clauses)``."""
    match = _SPEC_NAME_RE.match(str(spec or "").strip())
    if not match:
        return "", None
    name = normalize_package_name(match.group(1))
    rest = match.group(2).strip()
    if not rest:
        return name, []
    if ";" in rest or "@" in rest:
        return name, None
    clauses: list[tuple[str, str]] = []
    for raw_clause in rest.split(","):
        clause = raw_clause.strip()
        if not clause:
            continue
        cm = _CLAUSE_RE.match(clause)
        if not cm:
            return name, None
        clauses.append((cm.group(1), cm.group(2)))
    return name, clauses


def spec_satisfies(actual: str | None, spec: str) -> bool:
    """Return True iff installed version ``actual`` satisfies PEP-508-ish ``spec``."""
    if not actual:
        return False
    name, clauses = parse_requirement_spec(spec)
    if not name or clauses is None:
        return False
    for op, target in clauses:
        order = compare_versions(actual, target)
        if order is None:
            if op == "==":
                if str(actual).strip() != target.strip():
                    return False
                continue
            if op == "!=":
                if str(actual).strip() == target.strip():
                    return False
                continue
            return False
        if op == "==" and order != 0:
            return False
        if op == "!=" and order == 0:
            return False
        if op == ">=" and order < 0:
            return False
        if op == "<=" and order > 0:
            return False
        if op == ">" and order <= 0:
            return False
        if op == "<" and order >= 0:
            return False
    return True


def conflicting_packages_installed(
    packages: tuple[str, ...] = ("torchao",),
    *,
    conflict_below: dict[str, str] | None = None,
) -> list[tuple[str, str]]:
    """Detect conflicting preinstalled packages via ``importlib.metadata``.

    ``conflict_below`` maps a distribution name to the first *compatible* version:
    a package installed at or above it is not a conflict.  Without that bound the
    old behavior remains ("installed at all ⇒ uninstall"), which is what the
    Kaggle image needed for ``torchao 0.10.0`` — but it also deleted the newer
    ``torchao`` that the video image's NVFP4 tier depends on.  Keeping the
    version gate here (instead of in the caller) keeps "what counts as a
    conflict" next to the metadata probe that decides it.
    """
    bounds = {normalize_package_name(k): v for k, v in (conflict_below or {}).items()}
    found: list[tuple[str, str]] = []
    for pkg in packages:
        ver = installed_version(pkg)
        if ver is None:
            continue
        floor = bounds.get(normalize_package_name(pkg))
        if floor and version_satisfies(ver, {"minVersion": floor}):
            continue
        found.append((pkg, ver))
    return found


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


def resolve_install_packages(
    target_packages,  # noqa: ANN001
    *,
    spec: dict | None = None,
    constraints=(),  # noqa: ANN001
    min_versions: dict[str, str] | None = None,
) -> tuple[list[str], list[str], list[str]]:
    """Filter target packages against installed versions via ``importlib.metadata``."""
    plan_reqs = {normalize_package_name(k): v for k, v in plan_requirements(spec).items()}
    floors = DEFAULT_MIN_VERSIONS if min_versions is None else min_versions

    constraint_map: dict[str, str] = {}
    for item in constraints or ():
        cname, _ = parse_requirement_spec(item)
        if cname:
            constraint_map[cname] = str(item).strip()

    ordered: dict[str, str] = {}
    for raw in target_packages or ():
        text = str(raw or "").strip()
        if not text:
            continue
        name, clauses = parse_requirement_spec(text)
        if not name:
            ordered[text] = text
            continue
        if name not in ordered or clauses:
            ordered[name] = text

    for name, req in plan_reqs.items():
        if name not in ordered:
            ordered[name] = f"{name}{format_requirement(req)}"

    to_install: list[str] = []
    retry_packages: list[str] = []
    skipped: list[str] = []

    for name, raw_spec in ordered.items():
        _, raw_clauses = parse_requirement_spec(raw_spec)
        actual = installed_version(name)

        if actual is None:
            to_install.append(raw_spec)
            retry_packages.append(raw_spec)
            continue

        if name in plan_reqs:
            req = plan_reqs[name]
            if not version_satisfies(actual, req):
                pinned = f"{name}{format_requirement(req)}"
                to_install.append(pinned)
                retry_packages.append(pinned)
                continue
        if name in constraint_map:
            cspec = constraint_map[name]
            if not spec_satisfies(actual, cspec):
                to_install.append(cspec)
                retry_packages.append(raw_spec)
                continue
        if raw_clauses is None or raw_clauses:
            if not spec_satisfies(actual, raw_spec):
                to_install.append(raw_spec)
                retry_packages.append(raw_spec)
                continue
        elif name not in plan_reqs and name not in constraint_map:
            floor = floors.get(name)
            if floor and not version_satisfies(actual, {"minVersion": floor}):
                upgraded = f"{name}>={floor}"
                to_install.append(upgraded)
                retry_packages.append(upgraded)
                continue

        skipped.append(f"{name}=={actual}")

    for cname, cspec in constraint_map.items():
        if cname in ordered:
            continue
        actual = installed_version(cname)
        if actual is not None and not spec_satisfies(actual, cspec):
            to_install.append(cspec)

    return to_install, retry_packages, skipped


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

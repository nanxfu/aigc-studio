"""Version-requirement normalization shared with ``shared/version-requirements.js``.

Runtime plans describe exact container pins, but dynamic environments may run
a newer compatible build.  Keep one evaluator for both shapes:

* ``version``: exact normalized version (local build metadata is ignored);
* ``minVersion``: inclusive lower bound.

The release portion is what gets compared, so ``2.6.0+cu124`` (Kaggle / Colab
torch wheels carry a CUDA local tag) still equals ``2.6.0``.  ``+`` and ``!``
are accepted by :data:`VERSION_RE` for exactly that reason: rejecting them made
every CUDA-tagged torch fail the exact pin, so ``resolve_install_packages``
always considered it unsatisfied and reinstalled ~3 GB on each cold start.

No third-party dependency is allowed here: the Worker must be importable before
torch/diffusers are installed.
"""

from __future__ import annotations

import re

VERSION_RE = re.compile(r"^\d+(?:\.\d+)*(?:[A-Za-z0-9.+!_-]*)?$")
_RELEASE_RE = re.compile(r"^(\d+(?:\.\d+)*)")


def normalize_version(value) -> tuple[tuple[int, ...], str] | None:  # noqa: ANN001
    """Return ``((major, minor, ...), text)`` for a PEP-440-ish version."""
    if not isinstance(value, str):
        return None
    text = value.strip()
    if text[:1].lower() == "v":
        text = text[1:]
    if not text or not VERSION_RE.match(text):
        return None
    match = _RELEASE_RE.match(text)
    if not match:
        return None
    release = tuple(int(part) for part in match.group(1).split("."))
    return release, text


def compare_versions(left, right) -> int | None:  # noqa: ANN001
    """Compare normalized versions: negative / zero / positive."""
    a = normalize_version(left)
    b = normalize_version(right)
    if a is None or b is None:
        return None
    first, second = a[0], b[0]
    length = max(len(first), len(second))
    for index in range(length):
        av = first[index] if index < len(first) else 0
        bv = second[index] if index < len(second) else 0
        if av != bv:
            return -1 if av < bv else 1
    return 0


def version_satisfies(actual, requirement: dict | None = None) -> bool:  # noqa: ANN001
    """Does ``actual`` satisfy an exact ``version`` pin or a ``minVersion`` bound?"""
    requirement = requirement if isinstance(requirement, dict) else {}
    if isinstance(requirement.get("version"), str):
        # 非语义化精确版本（如 sd.cpp 的 ``master-1173-95bb623``）只做逐字比较。
        if normalize_version(requirement["version"]) is None:
            return str(actual).strip() == str(requirement["version"]).strip()
        if normalize_version(actual) is None:
            return False
        return compare_versions(actual, requirement["version"]) == 0
    if normalize_version(actual) is None:
        return False
    if isinstance(requirement.get("minVersion"), str):
        order = compare_versions(actual, requirement["minVersion"])
        return order is not None and order >= 0
    return True

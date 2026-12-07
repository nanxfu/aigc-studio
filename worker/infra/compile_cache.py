"""Persistent Triton / TorchInductor / CUDA driver JIT cache selection.

Why this module exists separately from the runtime: Triton and TorchInductor decide
their cache location at **import** time.  Every caller (``worker_server``, container
entrypoints, tests) must therefore set the environment before ``import torch`` /
``import triton``; doing it later silently has no effect.

Cache safety rules (see docs/plans/CLOUD_GPU_COLD_START_OPTIMIZATION_PLAN.md §3 Phase 2):

1. A mounted volume is the only place worth persisting compiled kernels.  Without one
   a "cache" would only grow the container layer, so callers pass an existing work dir.
2. A rebuilt image must never reuse kernels compiled against a different
   torch/triton/Python/ABI.  Every cache root is therefore scoped by
   :func:`image_fingerprint`, derived from distribution metadata, the torch package
   identity (path/size/mtime) and the optional baked ``AIGC_WORKER_BUILD_ID``.
3. Explicit user configuration always wins: variables that are already set are left
   untouched, and ``AIGC_COMPILE_CACHE=off`` disables the automatic wiring entirely.

The module is deliberately stdlib-only and side-effect free at import, so it can run
before the GPU stack is installed (Kaggle/Colab) and inside a minimal container.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import importlib.util
import json
import os
import platform
import re
import shlex
import sys
from pathlib import Path

MODE_ENV = "AIGC_COMPILE_CACHE"
ROOT_ENV = "AIGC_COMPILE_CACHE_DIR"
BUILD_ID_ENV = "AIGC_WORKER_BUILD_ID"

# Variable -> subdirectory name.  All three are read by their consumers at import time.
CACHE_VARIABLES: dict[str, str] = {
    "TRITON_CACHE_DIR": "triton",
    "TORCHINDUCTOR_CACHE_DIR": "inductor",
    "CUDA_CACHE_PATH": "cuda",
}

DISABLE_VALUES = frozenset({"0", "off", "false", "no", "disabled"})

# Bump when the fingerprint recipe changes: stale marker files then stop matching.
FINGERPRINT_VERSION = 1


def _values(env: dict[str, str] | None) -> dict[str, str] | os._Environ[str]:  # noqa: SLF001
    return os.environ if env is None else env


def is_disabled(env: dict[str, str] | None = None) -> bool:
    """Return True when the operator explicitly opted out of cache wiring."""
    return str(_values(env).get(MODE_ENV) or "").strip().lower() in DISABLE_VALUES


def _distribution_version(name: str) -> str:
    try:
        return importlib.metadata.version(name)
    except Exception:
        return "absent"


def _module_identity(module: str) -> str:
    """Path/size/mtime of the installed module: changes whenever the image replaces it."""
    try:
        spec = importlib.util.find_spec(module)
    except Exception:
        return "unknown"
    origin = getattr(spec, "origin", None) if spec is not None else None
    if not origin:
        return "unknown"
    try:
        stat = os.stat(origin)
    except OSError:
        return str(origin)
    return f"{origin}:{stat.st_size}:{int(stat.st_mtime)}"


def image_fingerprint(env: dict[str, str] | None = None) -> str:
    """Short, stable key scoping compiled kernels to the current image/ABI.

    A rebuilt image with the same pinned Python packages but a different torch build
    changes the module identity; an explicitly baked build id changes the key as well.
    The GPU architecture is intentionally *not* part of the key: Triton/Inductor
    already include the target in each kernel's own key, and sharing one volume
    across different cards should not throw away unrelated kernels.
    """
    values = _values(env)
    parts = [
        f"version={FINGERPRINT_VERSION}",
        f"machine={platform.machine() or 'unknown'}",
        f"python={sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}",
    ]
    for package in ("torch", "torchvision", "triton"):
        parts.append(f"{package}={_distribution_version(package)}")
    parts.append(f"torch_module={_module_identity('torch')}")
    build_id = str(values.get(BUILD_ID_ENV) or "").strip()
    if build_id:
        parts.append(f"build={build_id}")
    digest = hashlib.sha256("|".join(parts).encode("utf-8")).hexdigest()
    return digest[:16]


def cache_root_for_work_dir(work_dir: str, env: dict[str, str] | None = None) -> Path | None:
    """Resolve the cache base for a persistent work dir (explicit env wins)."""
    values = _values(env)
    override = str(values.get(ROOT_ENV) or "").strip()
    if override:
        return Path(override).expanduser()
    text = str(work_dir or "").strip()
    if not text:
        return None
    return Path(text).expanduser() / "compile-cache"


def read_mount_table() -> list[tuple[str, str]]:
    """Read ``/proc/mounts`` as ``(mount_point, fstype)`` pairs; empty on failure."""
    points: list[tuple[str, str]] = []
    try:
        with open("/proc/mounts", encoding="utf-8", errors="replace") as handle:
            for line in handle:
                fields = line.split()
                if len(fields) < 3:
                    continue
                mount = re.sub(
                    r"\\([0-7]{3})",
                    lambda match: chr(int(match.group(1), 8)),
                    fields[1],
                )
                if mount.startswith("/"):
                    points.append((mount, fields[2]))
    except OSError:
        return []
    return points


def is_persistent_mount(
    path: str | Path,
    points: list[tuple[str, str]] | None = None,
) -> bool:
    """True when the nearest existing ancestor of ``path`` is a non-root mount.

    Root-only containers (plain ``docker run`` without a volume) must not grow the
    image layer with compiled kernels; a real volume mount (``/models``, ``/workspace``,
    ``/root/autodl-tmp``) qualifies.  Pseudo and copy-on-write filesystems never do:
    ``overlay`` is the container layer itself, ``tmpfs`` does not survive a restart.
    """
    candidates = read_mount_table() if points is None else points
    current = Path(path).expanduser()
    while not current.exists():
        parent = current.parent
        if parent == current:
            return False
        current = parent
    real = os.path.normcase(os.path.realpath(str(current)))
    best = ""
    best_type = ""
    for point, fs_type in candidates:
        # 兼容符号链接与 Windows 8.3 短路径（如 RUNNER~1 → runneradmin）
        real_point = os.path.normcase(os.path.realpath(point))
        sep = "\\" if ("\\" in real_point and "/" not in real_point) else "/"
        prefix = real_point.rstrip("/\\") + sep
        if real == real_point or real.startswith(prefix):
            if len(real_point) > len(best):
                best = real_point
                best_type = fs_type
    if not best:
        return False
    ephemeral = {"overlay", "tmpfs", "devtmpfs", "proc", "sysfs", "cgroup", "cgroup2", "ramfs", "rootfs"}
    return best_type not in ephemeral


def configure(
    root: str | Path,
    env: dict[str, str] | None = None,
    *,
    fingerprint: str | None = None,
    create: bool = True,
) -> dict:
    """Wire JIT cache variables under ``root/<fingerprint>/``.

    Returns a report describing what was written and what was intentionally kept.
    Never raises for filesystem problems: a read-only volume must not break boot, it
    only means the cache is not persisted.
    """
    values = _values(env)
    report: dict = {
        "root": str(root),
        "fingerprint": "",
        "set": {},
        "kept": [],
        "disabled": False,
        "errors": [],
    }
    if is_disabled(env):
        report["disabled"] = True
        return report

    key = fingerprint or image_fingerprint(env)
    report["fingerprint"] = key
    base = Path(root).expanduser() / key
    for variable, subdir in CACHE_VARIABLES.items():
        current = str(values.get(variable) or "").strip()
        if current:
            report["kept"].append(variable)
            continue
        target = base / subdir
        if create:
            try:
                target.mkdir(parents=True, exist_ok=True)
            except OSError as exc:
                report["errors"].append(f"{variable}: {type(exc).__name__}")
                continue
        values[variable] = str(target)
        report["set"][variable] = str(target)
    return report


def configure_for_work_dir(
    work_dir: str,
    env: dict[str, str] | None = None,
    *,
    require_persistent: bool = True,
) -> dict | None:
    """Convenience wrapper for ``--work-dir`` based launches; no-op without a work dir.

    ``require_persistent`` keeps Kaggle/Colab (overlay root) from filling their 20 GB
    session disk with compiled kernels.  An explicit ``AIGC_COMPILE_CACHE_DIR`` always
    wins, because the operator has then stated that the path is durable.
    """
    root = cache_root_for_work_dir(work_dir, env)
    if root is None:
        return None
    values = _values(env)
    explicit = bool(str(values.get(ROOT_ENV) or "").strip())
    if require_persistent and not explicit and not is_persistent_mount(work_dir):
        return {"root": str(root), "skipped": "not-a-persistent-mount"}
    return configure(root, env)


def _main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Wire persistent Triton/Inductor caches.")
    parser.add_argument("--root", required=True, help="Cache base directory (persistent volume)")
    parser.add_argument(
        "--print-env",
        action="store_true",
        help="Print KEY=value lines for shells to export; prints nothing when disabled",
    )
    parser.add_argument("--json", action="store_true", help="Print the full report as JSON")
    parser.add_argument(
        "--write-env",
        metavar="FILE",
        help="Write a POSIX-shell sourceable KEY='value' file instead of printing",
    )
    parser.add_argument(
        "--mount-check",
        metavar="PATH",
        help="Only wire caches when PATH is backed by a non-root mount; otherwise print nothing",
    )
    options = parser.parse_args(argv)
    if options.mount_check and not (str(os.environ.get(ROOT_ENV) or "").strip() or is_persistent_mount(options.mount_check)):
        report = {"root": str(options.root), "skipped": "not-a-persistent-mount"}
        if options.write_env:
            # Always truncate: a stale env file from a previous boot must never be sourced.
            Path(options.write_env).write_text("", encoding="utf-8")
        print(json.dumps(report, ensure_ascii=False) if not options.print_env else "")
        return 0
    report = configure(options.root)
    if options.write_env:
        lines = [f"export {name}={shlex.quote(value)}" for name, value in report["set"].items()]
        Path(options.write_env).write_text("\n".join(lines) + ("\n" if lines else ""), encoding="utf-8")
        return 0
    if options.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0
    if options.print_env:
        for variable, value in report["set"].items():
            # Paths never contain '=' in practice; keep the format shell-friendly.
            print(f"{variable}={value}")
        return 0
    print(json.dumps(report, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(_main())

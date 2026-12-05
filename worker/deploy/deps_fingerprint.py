"""Requirements fingerprint + installed-version gate for rented GPU containers.

``start-container.sh`` used to run ``pip install -r requirements-gpu.txt`` on every
boot.  On AutoDL / RunPod / Vast the container is restarted far more often than the
image or the requirements change, so that is pure cold-start waste.  This helper
provides the two halves of a safe skip:

* **fingerprint**: SHA-256 over the requirement files, the target interpreter and the
  torch distribution version.  A rebuilt image (new base torch, new pins) changes it.
* **verify**: every exact pin resolved by the current interpreter via
  ``importlib.metadata`` — cheap enough to run at boot, and it catches a half-wiped
  site-packages that a bare marker file would trust.

Only packages that would actually be installed participate: the caller passes
``--skip torch --skip torchvision`` when the rented image already ships them.

CLI (invoked with the target interpreter, not the repo's Python):

    python deps_fingerprint.py fingerprint --requirements worker/requirements-gpu.txt
    python deps_fingerprint.py verify --requirements ... --marker <data>/.deps.json
    python deps_fingerprint.py verify --requirements ... --skip-marker
    python deps_fingerprint.py write --requirements ... --marker <data>/.deps.json

Exit codes: 0 = satisfied / written, 1 = install needed, 2 = usage or IO error.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import json
import os
import platform
import re
import sys
import tempfile
from pathlib import Path

MODE_ENV = "AIGC_DEPS_FINGERPRINT"
BUILD_ID_ENV = "AIGC_WORKER_BUILD_ID"
FINGERPRINT_VERSION = 2

PIN_RE = re.compile(r"^\s*(?P<name>[A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*==\s*(?P<version>[^\s;#]+)")
NAME_RE = re.compile(r"^\s*(?P<name>[A-Za-z0-9][A-Za-z0-9._-]*)")


def normalize_name(name: str) -> str:
    """PEP 503 normalized distribution name."""
    return re.sub(r"[-_.]+", "-", str(name or "").strip()).lower()


def _effective_lines(text: str):
    for raw in text.splitlines():
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        if line.startswith("-"):
            # --extra-index-url / --find-links / -r: not a package pin.
            continue
        yield line


def parse_pins(paths) -> dict[str, str]:
    """Return ``{normalized_name: exact_version}`` for all ``name==version`` lines."""
    pins: dict[str, str] = {}
    for path in paths:
        text = Path(path).read_text(encoding="utf-8")
        for line in _effective_lines(text):
            match = PIN_RE.match(line)
            if match:
                pins[normalize_name(match.group("name"))] = match.group("version")
    return pins


def declared_names(paths) -> list[str]:
    """Package names without pins (e.g. ``sentencepiece``): useful for diagnostics."""
    names: list[str] = []
    for path in paths:
        text = Path(path).read_text(encoding="utf-8")
        for line in _effective_lines(text):
            if "@" in line or "==" in line or ";" in line:
                continue
            match = NAME_RE.match(line)
            if match:
                names.append(normalize_name(match.group("name")))
    return names


def _file_digest(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def _distribution_version(name: str) -> str | None:
    try:
        return importlib.metadata.version(name)
    except Exception:
        return None


def fingerprint(paths, *, env: dict[str, str] | None = None) -> str:
    """Stable key for "same requirements + same interpreter + same torch build"."""
    values = os.environ if env is None else env
    parts = [
        f"version={FINGERPRINT_VERSION}",
        f"machine={platform.machine() or 'unknown'}",
        f"python={Path(sys.executable).resolve()}",
        f"python_version={sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}",
        f"torch={_distribution_version('torch') or 'absent'}",
    ]
    build_id = str(values.get(BUILD_ID_ENV) or "").strip()
    if build_id:
        parts.append(f"build={build_id}")
    for raw in sorted(str(Path(path).resolve()) for path in paths):
        path = Path(raw)
        parts.append(f"{path.name}:{_file_digest(path)}")
    return hashlib.sha256("|".join(parts).encode("utf-8")).hexdigest()


def verify_pins(pins: dict[str, str], *, skip=()) -> list[str]:
    """Return human-readable mismatches for exact pins (empty list = satisfied)."""
    skip_names = {normalize_name(name) for name in skip}
    problems: list[str] = []
    for name, wanted in sorted(pins.items()):
        if name in skip_names:
            continue
        actual = _distribution_version(name)
        if actual is None:
            problems.append(f"{name} 未安装（需要 {wanted}）")
        elif str(actual).strip() != str(wanted).strip():
            problems.append(f"{name} 版本 {actual} ≠ {wanted}")
    return problems


def read_marker(path: Path) -> dict | None:
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, ValueError):
        return None
    return doc if isinstance(doc, dict) else None


def write_marker(path: Path, key: str, paths) -> None:
    """Atomic write: a crash must not leave a half-written marker that looks valid."""
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "version": FINGERPRINT_VERSION,
        "fingerprint": key,
        "python": str(Path(sys.executable).resolve()),
        "torch": _distribution_version("torch"),
        "requirements": [str(Path(item).resolve()) for item in paths],
    }
    fd, temp_path = tempfile.mkstemp(prefix=".deps-", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp_path, path)
    except Exception:
        try:
            os.unlink(temp_path)
        except OSError:
            pass
        raise


def _paths_requested(options) -> list[Path]:
    paths = [Path(item).expanduser() for item in options.requirements]
    missing = [str(path) for path in paths if not path.is_file()]
    if missing:
        raise SystemExit(f"依赖清单不存在：{', '.join(missing)}")
    return paths


def _main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Requirements fingerprint for rented containers")
    parser.add_argument("mode", choices=("fingerprint", "verify", "write"))
    parser.add_argument("--requirements", action="append", required=True)
    parser.add_argument("--marker")
    parser.add_argument("--skip", action="append", default=[], help="Package to ignore (repeatable)")
    parser.add_argument(
        "--skip-marker",
        action="store_true",
        help="Verify installed versions only, ignoring any existing marker (post-install gate)",
    )
    options = parser.parse_args(argv)
    paths = _paths_requested(options)

    if options.mode == "fingerprint":
        print(fingerprint(paths))
        return 0

    if options.mode == "write":
        if not options.marker:
            parser.error("write 需要 --marker")
        write_marker(Path(options.marker), fingerprint(paths), paths)
        print("[deps] 已写入依赖指纹")
        return 0

    problems = verify_pins(parse_pins(paths), skip=options.skip)
    if problems:
        print("[deps] 依赖不满足：" + "；".join(problems), file=sys.stderr)
        return 1
    if options.skip_marker:
        print("[deps] 已安装版本满足清单")
        return 0
    if not options.marker:
        parser.error("verify 需要 --marker（或用 --skip-marker 只校验已安装版本）")
    marker = read_marker(Path(options.marker))
    if marker is None:
        print("[deps] 无依赖指纹标记，需要安装", file=sys.stderr)
        return 1
    current = fingerprint(paths)
    if str(marker.get("fingerprint") or "") != current:
        print("[deps] 依赖指纹已变化（镜像/清单/解释器更新），需要重装", file=sys.stderr)
        return 1
    print("[deps] 依赖指纹与已安装版本匹配")
    return 0


if __name__ == "__main__":
    raise SystemExit(_main())

#!/usr/bin/env python3
"""Build pinned TRELLIS.2 native dependencies inside a Linux CUDA devel image."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import sysconfig
import urllib.request


def run(*args, cwd=None):
    subprocess.run(args, cwd=cwd, check=True)


def clone_pinned(repo, revision, destination):
    if not re.fullmatch(r"[a-f0-9]{40}", revision):
        raise ValueError("Git dependencies require an exact commit")
    run("git", "init", str(destination))
    run("git", "remote", "add", "origin", repo, cwd=destination)
    run("git", "fetch", "--depth", "1", "origin", revision, cwd=destination)
    run("git", "checkout", "--detach", "FETCH_HEAD", cwd=destination)
    run("git", "submodule", "update", "--init", "--recursive", "--depth", "1", cwd=destination)
    actual = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=destination, text=True).strip()
    if actual != revision:
        raise ValueError("Git revision mismatch")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--manifest", default="/app/worker/inference/trellis2-assets.json")
    parser.add_argument("--dest", default="/opt/trellis2-build")
    parser.add_argument("--runtime-source", default=None,
                        help="Export inference Python source and licenses; exclude clones/build intermediates")
    args = parser.parse_args()
    spec = json.loads(Path(args.manifest).read_text(encoding="utf-8"))
    root = Path(args.dest).resolve()
    root.mkdir(parents=True, exist_ok=True)
    source = root / "source"
    clone_pinned(spec["sourceRepo"], spec["sourceRevision"], source)
    # Also verify the archive recorded during upstream inspection; this is never done at boot.
    archive = root / "source.tar.gz"
    urllib.request.urlretrieve(spec["sourceUrl"], archive)
    if hashlib.sha256(archive.read_bytes()).hexdigest() != spec["sourceSha256"]:
        raise ValueError("TRELLIS.2 source archive SHA-256 mismatch")
    for dep in spec["buildDependencies"]:
        target = root / dep["id"]
        clone_pinned(dep["repo"], dep["revision"], target)
        run(sys.executable, "-m", "pip", "install", "--no-build-isolation", "--no-deps", str(target))
    run(sys.executable, "-m", "pip", "install", "--no-build-isolation", "--no-deps", str(source / "o-voxel"))
    runtime_source = source
    if args.runtime_source:
        runtime_source = Path(args.runtime_source).resolve()
        runtime_source.mkdir(parents=True, exist_ok=True)
        shutil.copytree(source / "trellis2", runtime_source / "trellis2",
                        ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
        # Preserve all upstream/native dependency license files even though their Git clones stay in builder.
        for target in (source, *(root / dep["id"] for dep in spec["buildDependencies"])):
            for path in target.rglob("*"):
                if path.is_file() and path.name.lower().startswith(("license", "copying", "notice")):
                    relative = path.relative_to(target)
                    if ".git" in relative.parts or "build" in relative.parts:
                        continue
                    destination = runtime_source / "licenses" / target.name / relative
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(path, destination)
        (runtime_source / "source-lock.json").write_text(json.dumps({
            "repo": spec["sourceRepo"], "revision": spec["sourceRevision"],
            "sourceSha256": spec["sourceSha256"], "dependencies": spec["buildDependencies"],
        }, indent=2) + "\n", encoding="utf-8")
    Path(sysconfig.get_paths()["purelib"], "aigc_trellis2.pth").write_text(str(runtime_source) + "\n", encoding="utf-8")
    # FlexGEMM's Python initializer invokes Triton driver discovery on CPU-only CI.
    # Validate native ABI directly here; full pipeline imports are checked on real GPU.
    run(sys.executable, str(Path(__file__).with_name("trellis2-native-smoke.py")))


if __name__ == "__main__":
    main()

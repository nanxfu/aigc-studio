#!/usr/bin/env python3
"""Build pinned TRELLIS.2 native dependencies inside a Linux CUDA devel image."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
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
    Path(sysconfig.get_paths()["purelib"], "aigc_trellis2.pth").write_text(str(source) + "\n", encoding="utf-8")
    # Import the exact extensions: package discovery alone cannot certify a built image.
    run(sys.executable, "-c",
        "import torch, trellis2, cumesh._C, cumesh._cubvh, cumesh._cumesh_xatlas, "
        "flex_gemm.kernels.cuda, o_voxel._C, flash_attn_2_cuda, _nvdiffrast_c; "
        "from trellis2.pipelines import Trellis2ImageTo3DPipeline; "
        "from worker.inference.trellis2 import runtime_available; assert runtime_available(); "
        "print('TRELLIS.2 native imports verified')")


if __name__ == "__main__":
    main()

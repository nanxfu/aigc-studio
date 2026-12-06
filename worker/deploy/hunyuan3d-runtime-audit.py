#!/usr/bin/env python3
"""Audit the slim Hunyuan3D-2.1 runtime: ABI, both extensions, ELF linkage.

The builder compiles; this script is the gate that the *delivered* image still has
everything the inference path imports while carrying no CUDA development toolkit.
"""
from __future__ import annotations

import argparse
import importlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import sysconfig


def audit_runtime() -> dict:
    import torch
    import torchvision

    assert sys.version_info[:2] == (3, 11), sys.version
    assert torch.__version__ == "2.6.0+cu124", torch.__version__
    cuda_ver = getattr(getattr(torch, "version", None), "cuda", None)
    assert cuda_ver == "12.4", cuda_ver
    assert torchvision.__version__ == "0.21.0+cu124", torchvision.__version__
    assert Path(torch.__file__).is_relative_to("/opt/conda"), "torch must reuse the runtime base"
    assert sys.prefix == "/opt/hunyuan3d-env", sys.prefix
    assert shutil.which("gcc"), "Triton driver JIT needs a C compiler"
    assert Path(sysconfig.get_path("include"), "Python.h").is_file(), "Triton needs Python headers"
    assert shutil.which("nvcc") is None, "CUDA build toolkit leaked into the runtime"
    assert not Path("/app/worker/third_party").exists(), "vendored extension sources leaked"

    # The exact modules imported by run_mesh3d_pbr / prepare_pbr_runtime.
    for name in (
        "diffusers",
        "transformers",
        "accelerate",
        "peft",
        "huggingface_hub",
        "PIL.Image",
        "trimesh",
        "scipy",
        "cv2",
        "skimage",
        "omegaconf",
        "yaml",
        "safetensors",
        "xatlas",
        "pygltflib",
        "fast_simplification",
        "custom_rasterizer",
        "mesh_inpaint_processor",
    ):
        importlib.import_module(name)

    purelib = Path(sysconfig.get_path("purelib"))
    ext_suffix = str(sysconfig.get_config_var("EXT_SUFFIX") or "")
    assert ext_suffix, "EXT_SUFFIX unavailable"
    assert (purelib / f"mesh_inpaint_processor{ext_suffix}").is_file()
    assert any(purelib.glob("custom_rasterizer*.so")), "custom_rasterizer extension missing"

    # Supply the actual CUDA/torch library directories to ldd without modifying the
    # inference process search path. auditwheel wheels resolve siblings via RPATH.
    libraries = [str(Path(torch.__file__).parent / "lib")]
    libraries.extend(str(path) for path in Path("/opt/conda/lib/python3.11/site-packages/nvidia").glob("*/lib"))
    environment = dict(
        os.environ,
        LD_LIBRARY_PATH=":".join(libraries + [os.environ.get("LD_LIBRARY_PATH", "")]),
    )
    extensions: list[dict] = []
    failures: list[dict] = []
    for path in sorted(purelib.rglob("*.so*")):
        if not path.is_file():
            continue
        with path.open("rb") as binary:
            if binary.read(4) != b"\x7fELF":
                continue
        link_environment = dict(
            environment,
            LD_LIBRARY_PATH=f"{path.parent}:{environment['LD_LIBRARY_PATH']}",
        )
        result = subprocess.run(["ldd", str(path)], env=link_environment, text=True, capture_output=True)
        missing = [line.strip() for line in result.stdout.splitlines() if "not found" in line]
        # libcuda is provided by the NVIDIA container runtime on GPU hosts.
        unexpected = [line for line in missing if not line.startswith("libcuda.so.1 ")]
        record = {
            "path": str(path),
            "bytes": path.stat().st_size,
            "missingDriverLibraries": missing,
            "links": result.stdout.splitlines(),
        }
        extensions.append(record)
        if unexpected or result.returncode:
            failures.append({"path": str(path), "missing": unexpected, "stderr": result.stderr})
    assert extensions, "no native extensions audited"
    assert not failures, json.dumps(failures, indent=2)
    return {
        "torch": torch.__version__,
        "cuda": torch.version.cuda,
        "python": sys.version,
        "gcc": shutil.which("gcc"),
        "extensions": extensions,
        "overlayBytes": sum(path.stat().st_size for path in purelib.rglob("*") if path.is_file()),
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output")
    options = parser.parse_args()
    result = audit_runtime()
    if options.output:
        Path(options.output).write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(
        json.dumps(
            {
                "runtimeAudit": "pass",
                "nativeLibraries": len(result["extensions"]),
                "overlayBytes": result["overlayBytes"],
            }
        )
    )


if __name__ == "__main__":
    main()

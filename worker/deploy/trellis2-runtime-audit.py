#!/usr/bin/env python3
"""Audit the final Linux runtime, not the builder. --gpu also exercises fresh Triton JIT."""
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
import tempfile
import time


def audit_runtime():
    import torch
    import torchvision
    from trellis2_native_smoke import main as native_smoke

    assert sys.version_info[:2] == (3, 11), sys.version
    assert torch.__version__ == "2.6.0+cu124", torch.__version__
    cuda_ver = getattr(getattr(torch, "version", None), "cuda", None)
    assert cuda_ver == "12.4", cuda_ver
    assert torchvision.__version__ == "0.21.0+cu124", torchvision.__version__
    assert Path(torch.__file__).is_relative_to("/opt/conda"), "torch must reuse runtime base"
    assert sys.prefix == "/opt/trellis2-env", sys.prefix
    assert shutil.which("gcc"), "Triton driver JIT needs a C compiler"
    assert Path(sysconfig.get_path("include"), "Python.h").is_file(), "Triton needs Python headers"
    assert shutil.which("nvcc") is None, "CUDA build toolkit leaked into runtime"
    assert not Path("/opt/trellis2-build").exists(), "build source/intermediates leaked into runtime"
    purelib = Path(sysconfig.get_path("purelib"))
    source = Path((purelib / "aigc_trellis2.pth").read_text().strip())
    assert (source / "trellis2" / "__init__.py").is_file(), "missing .pth target"
    assert not list(source.rglob(".git")), "Git history leaked into inference source"
    assert Path("/root/.flex_gemm/autotune_cache.json").is_file(), "missing FlexGEMM autotune database"
    # Validate the common 2D stack as well as the dedicated 3D stack.
    for name in ("diffusers", "transformers", "accelerate", "peft", "huggingface_hub",
                 "PIL.Image", "trimesh", "scipy", "cv2", "plyfile", "utils3d"):
        importlib.import_module(name)
    native_smoke()

    # torch preloads libraries when imported. Supply their actual locations to ldd as well,
    # without copying the devel image's CUDA libraries or modifying inference search paths.
    libraries = [str(Path(torch.__file__).parent / "lib")]
    libraries.extend(str(path) for path in Path("/opt/conda/lib/python3.11/site-packages/nvidia").glob("*/lib"))
    environment = dict(os.environ, LD_LIBRARY_PATH=":".join(libraries + [os.environ.get("LD_LIBRARY_PATH", "")]))
    extensions = []
    failures = []
    for path in sorted(purelib.rglob("*.so*")):
        if not path.is_file():
            continue
        with path.open("rb") as binary:
            if binary.read(4) != b"\x7fELF":
                continue
        # auditwheel bundles are resolved through the importing extension's RPATH.
        # Inspecting a bundled library alone loses that parent search path; supply its own
        # sibling directory only for this ldd invocation, matching the wheel's import context.
        link_environment = dict(environment, LD_LIBRARY_PATH=f"{path.parent}:{environment['LD_LIBRARY_PATH']}")
        result = subprocess.run(["ldd", str(path)], env=link_environment, text=True, capture_output=True)
        missing = [line.strip() for line in result.stdout.splitlines() if "not found" in line]
        # libcuda is supplied by the NVIDIA container runtime on GPU hosts, never baked in.
        unexpected = [line for line in missing if not line.startswith("libcuda.so.1 ")]
        record = {"path": str(path), "bytes": path.stat().st_size, "missingDriverLibraries": missing,
                  "links": result.stdout.splitlines()}
        extensions.append(record)
        if unexpected or result.returncode:
            failures.append({"path": str(path), "missing": unexpected, "stderr": result.stderr})
    assert extensions, "no native extensions audited"
    assert not failures, json.dumps(failures, indent=2)
    return {"torch": torch.__version__, "cuda": getattr(getattr(torch, "version", None), "cuda", None), "python": sys.version,
            "source": str(source), "gcc": shutil.which("gcc"), "nativeLibraries": extensions,
            "overlayBytes": sum(path.stat().st_size for path in purelib.rglob("*") if path.is_file())}


triton = None
tl = None


def gpu_jit():
    # This must execute in its own process with fresh cache settings before importing Triton/FlexGEMM.
    global triton, tl
    import torch
    assert torch.cuda.is_available(), "--gpu requires a real CUDA GPU"
    import triton
    import triton.language as tl

    @triton.jit
    def add_kernel(a, b, output, count: tl.constexpr, block: tl.constexpr):
        offsets = tl.program_id(0) * block + tl.arange(0, block)
        mask = offsets < count
        tl.store(output + offsets, tl.load(a + offsets, mask=mask) + tl.load(b + offsets, mask=mask), mask=mask)

    # Full package initializers invoke driver discovery, unlike the CPU-only ABI smoke.
    for name in ("cumesh", "flex_gemm", "o_voxel", "flash_attn", "nvdiffrast.torch", "trellis2"):
        importlib.import_module(name)
    a = torch.arange(4097, dtype=torch.float32, device="cuda")
    b = torch.sin(a)
    output = torch.empty_like(a)
    timings = []
    for _ in range(2):
        start = time.perf_counter()
        add_kernel[(triton.cdiv(a.numel(), 256),)](a, b, output, a.numel(), 256)
        torch.cuda.synchronize()
        torch.testing.assert_close(output, a + b)
        timings.append(time.perf_counter() - start)
    assert list(Path(os.environ["TRITON_CACHE_DIR"]).rglob("*.cubin")), "fresh cache did not compile a CUDA kernel"
    return {"gpu": torch.cuda.get_device_name(), "triton": triton.__version__,
            "coldJitSeconds": timings[0], "warmKernelSeconds": timings[1], "cache": "fresh temporary directory"}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--output")
    parser.add_argument("--gpu", action="store_true")
    parser.add_argument("--jit-child", action="store_true", help=argparse.SUPPRESS)
    options = parser.parse_args()
    if options.jit_child:
        result = gpu_jit()
    else:
        # Load the sibling script with its existing hyphenated filename.
        import importlib.util
        spec = importlib.util.spec_from_file_location("trellis2_native_smoke", Path(__file__).with_name("trellis2-native-smoke.py"))
        assert spec is not None and spec.loader is not None
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
        result = audit_runtime()
        if options.gpu:
            with tempfile.TemporaryDirectory(prefix="trellis2-jit-") as cache:
                environment = dict(os.environ, TRITON_CACHE_DIR=str(Path(cache) / "triton"),
                                   CUDA_CACHE_PATH=str(Path(cache) / "cuda"))
                target = Path(cache) / "result.json"
                subprocess.run([sys.executable, __file__, "--jit-child", "--output", str(target)], env=environment, check=True)
                result["gpuJit"] = json.loads(target.read_text())
    if options.output:
        Path(options.output).write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"runtimeAudit": "pass", "nativeLibraries": len(result.get("nativeLibraries", [])),
                      "overlayBytes": result.get("overlayBytes"), "gpuJit": result.get("gpuJit", result if options.jit_child else None)}))


if __name__ == "__main__":
    main()

"""Check native extension ABI without running GPU-only Python package initializers."""
from importlib.machinery import PathFinder
import importlib
import importlib.machinery
import sys
import types


def main():
    import torch  # noqa: F401  # preload torch CUDA libs before native extensions
    for name in ("cumesh", "flex_gemm", "flex_gemm.kernels", "o_voxel"):
        parent = name.rpartition(".")[0]
        paths = sys.modules[parent].__path__ if parent else None
        spec = PathFinder.find_spec(name, paths)
        if spec is None or spec.submodule_search_locations is None:
            raise ImportError(f"Missing native package {name}")
        module = types.ModuleType(name)
        module.__path__ = list(spec.submodule_search_locations)
        module.__spec__ = spec
        sys.modules[name] = module
    for name in ("cumesh._C", "cumesh._cubvh", "cumesh._cumesh_xatlas",
                 "flex_gemm.kernels.cuda", "o_voxel._C", "flash_attn_2_cuda", "_nvdiffrast_c"):
        module = importlib.import_module(name)
        mod_file = getattr(module, "__file__", None) or ""
        if not any(mod_file.endswith(suffix) for suffix in importlib.machinery.EXTENSION_SUFFIXES):
            raise ImportError(f"Not a native extension: {name}")
        print(f"Native ABI import verified: {name}")


if __name__ == "__main__":
    main()

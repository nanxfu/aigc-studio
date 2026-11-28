"""Pinned Hunyuan3D-2mini geometry runner. No texture/CUDA extension stack."""

from __future__ import annotations

import gc
import hashlib
import json
import os
from pathlib import Path
import sys
import shutil
import time

from worker.errors import LoadError, RequestError

MANIFEST = Path(__file__).with_name("mesh3d-assets.json")


def asset_manifest() -> dict:
    return json.loads(MANIFEST.read_text(encoding="utf-8"))


def verified_file(path: Path, expected: str) -> None:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(8 * 1024 * 1024), b""):
            digest.update(block)
    if digest.hexdigest() != expected:
        raise LoadError(f"3D 资产 SHA-256 校验失败：{path.name}；请清除此文件后重试")


def prepare_assets(*, download=None) -> Path:
    """Download only the two required files; never allow upstream to resolve main."""
    if download is None:
        from huggingface_hub import hf_hub_download
        download = hf_hub_download
    spec = asset_manifest()
    from worker.inference.game_ops import _runtime_cache_root
    root = _runtime_cache_root("mesh3d-models").resolve()
    target = root / spec["revision"]
    prune_cache(root, keep=target, incoming=sum(entry.get("bytes", 4096) for entry in spec["files"]))
    target.mkdir(parents=True, exist_ok=True)
    paths = {}
    for entry in spec["files"]:
        path = Path(download(repo_id=spec["repo"], revision=spec["revision"], filename=entry["path"], local_dir=str(target)))
        verified_file(path, entry["sha256"])
        paths[entry["path"]] = path
    os.utime(target, None)
    return paths[spec["config"]]


def prune_cache(root: Path, *, keep: Path, incoming: int, limit=None) -> None:
    """Only this runner's revision directories participate in the 30 GiB LRU."""
    import re
    root = root.resolve()
    keep = keep.resolve()
    limit = limit if limit is not None else 30 * 1024**3
    entries = []
    for path in root.glob("*"):
        if not re.fullmatch(r"[0-9a-f]{40}", path.name) or path.is_symlink() or not path.is_dir():
            continue
        if path.resolve().parent != root:
            continue
        size = sum(file.stat().st_size for file in path.rglob("*") if file.is_file() and not file.is_symlink())
        entries.append((path, size, path.stat().st_mtime))
    current = next((size for path, size, _ in entries if path == keep), 0)
    total = sum(size for _, size, _ in entries) + max(0, incoming - current)
    for path, size, _ in sorted(entries, key=lambda item: item[2]):
        if total <= limit:
            break
        if path == keep:
            continue
        shutil.rmtree(path)
        total -= size
    if total > limit:
        raise LoadError("3D 模型超过 30 GiB 缓存上限，请清理 3D 缓存后重试")


def prepare_runtime() -> None:
    from worker.inference.game_ops import _ensure_archive_repo, _ensure_pip_packages, _runtime_cache_root

    # Geometry export uses trimesh; upstream postprocessors are not part of this runner.
    _ensure_pip_packages([
        ("trimesh", "trimesh==4.6.8"),
        ("skimage", "scikit-image==0.25.2"), ("cv2", "opencv-python-headless==4.11.0.86"),
        ("omegaconf", "omegaconf==2.3.0"), ("fast_simplification", "fast-simplification==0.1.10"),
    ], purpose="Hunyuan3D-2mini")
    spec = asset_manifest()
    root = _ensure_archive_repo(
        _runtime_cache_root("hunyuan3d-src") / spec["sourceRevision"],
        archive_url=spec["sourceUrl"],
        markers=("hy3dgen/shapegen/pipelines.py", "LICENSE"), label="Hunyuan3D",
        sha256=spec["sourceSha256"],
    )
    if str(root) not in sys.path:
        sys.path.insert(0, str(root))
    # The upstream shapegen initializer eagerly imports optional PyMeshLab/GL plugins.
    # Register only the package path; real pipelines/models execute unchanged below it.
    import importlib.util
    for name, path in [('hy3dgen', root / 'hy3dgen'),
                       ('hy3dgen.shapegen', root / 'hy3dgen' / 'shapegen')]:
        if name not in sys.modules:
            package_spec = importlib.util.spec_from_loader(name, loader=None, is_package=True)
            module = importlib.util.module_from_spec(package_spec)
            module.__path__ = [str(path)]
            sys.modules[name] = module


def validate_source(image) -> None:
    if image.mode != "RGBA":
        raise RequestError("转 3D 模型需要 RGBA 图像，请先抹除背景")
    alpha = image.getchannel("A")
    try:
        low, high = alpha.getextrema()
        if low == 255 or high == 0:
            raise RequestError("转 3D 模型需要有主体和透明背景的图片，请先抹除背景")
    finally:
        alpha.close()


def export_geometry(mesh, *, target_faces: int, max_bytes: int) -> dict:
    import numpy as np
    if mesh is None or len(mesh.faces) == 0 or not np.isfinite(mesh.vertices).all():
        raise LoadError("3D 模型没有有效几何，请换一张轮廓清晰的单物体图片")
    mesh.remove_unreferenced_vertices()
    if len(mesh.faces) > target_faces:
        mesh = mesh.simplify_quadric_decimation(face_count=target_faces)
    if len(mesh.faces) == 0 or not np.isfinite(mesh.vertex_normals).all():
        raise LoadError("3D 模型简化后没有有效几何或法线")
    data = mesh.export(file_type="glb")
    if not isinstance(data, bytes) or data[:4] != b"glTF" or len(data) > max_bytes:
        raise LoadError("3D 模型导出失败或超过产物大小上限")
    return {"data": data, "vertices": len(mesh.vertices), "triangles": len(mesh.faces),
            "materials": 0, "hasTexture": False, "bytes": len(data)}


def conditioner_state_for(state: dict, expected) -> dict:
    """Transformers 5 DINOv2 renamed attention and split fused SwiGLU projections.

    Keep strict loading: only rewrite legacy keys when the actual target exists.
    Transformers 4 keeps its original state dictionary, without a global patch.
    """
    target_keys = set(expected)
    output = {}
    attention = {
        '.attention.attention.query.': '.attention.q_proj.',
        '.attention.attention.key.': '.attention.k_proj.',
        '.attention.attention.value.': '.attention.v_proj.',
        '.attention.output.dense.': '.attention.o_proj.',
        '.mlp.weights_out.': '.mlp.down_proj.',
    }
    for key, value in state.items():
        if key in target_keys:
            output[key] = value
            continue
        if '.mlp.weights_in.' in key:
            gate = key.replace('.mlp.weights_in.', '.mlp.gate_proj.')
            up = key.replace('.mlp.weights_in.', '.mlp.up_proj.')
            if gate in target_keys and up in target_keys:
                if value.shape[0] % 2:
                    raise LoadError(f'DINOv2 fused SwiGLU tensor cannot be split: {key}')
                output[gate], output[up] = value.chunk(2, dim=0)
                continue
        mapped = key
        for old, new in attention.items():
            if old in key:
                candidate = key.replace(old, new)
                if candidate in target_keys:
                    mapped = candidate
                break
        if mapped in output:
            raise LoadError(f'DINOv2 duplicate checkpoint key: {mapped}')
        output[mapped] = value
    return output


def load_shape_pipeline(config_path, *, device, dtype):
    """Equivalent upstream single-file assembly with strict DINOv2 compatibility."""
    import yaml
    from safetensors.torch import load_file
    from hy3dgen.shapegen.pipelines import Hunyuan3DDiTFlowMatchingPipeline, instantiate_from_config

    config_path = Path(config_path)
    config = yaml.safe_load(config_path.read_text())
    checkpoint = {}
    for key, value in load_file(str(config_path.parent / 'model.fp16.safetensors'), device='cpu').items():
        group, name = key.split('.', 1)
        checkpoint.setdefault(group, {})[name] = value
    model = instantiate_from_config(config['model'])
    model.load_state_dict(checkpoint['model'])
    vae = instantiate_from_config(config['vae'])
    vae.load_state_dict(checkpoint['vae'], strict=False)  # upstream includes unused encoder weights
    conditioner = instantiate_from_config(config['conditioner'])
    conditioner.load_state_dict(conditioner_state_for(checkpoint['conditioner'], conditioner.state_dict()))
    return Hunyuan3DDiTFlowMatchingPipeline(
        model=model, vae=vae, conditioner=conditioner,
        scheduler=instantiate_from_config(config['scheduler']),
        image_processor=instantiate_from_config(config['image_processor']), device=device, dtype=dtype,
    )


def run_mesh3d(image, *, model_id="hunyuan3d-2mini", target_faces=40000, report_step=None) -> dict:
    validate_source(image)
    if model_id != "hunyuan3d-2mini":
        raise RequestError(f"不支持的 3D 模型：{model_id}")
    import torch
    if not torch.cuda.is_available():
        raise LoadError("转 3D 模型需要云端 NVIDIA GPU，请连接支持 3D 的 Worker")
    free, _total = torch.cuda.mem_get_info()
    if free < 6 * 1024**3:
        raise LoadError("转 3D 模型至少需要 6 GiB 空闲显存，请释放显存后重试")
    prepare_runtime()
    config = prepare_assets()
    spec = asset_manifest()
    pipe = None
    started = time.monotonic()
    torch.cuda.reset_peak_memory_stats()
    try:
        pipe = load_shape_pipeline(config, device='cuda', dtype=torch.float16)
        load_seconds = time.monotonic() - started
        def progress(index, _timestep, _outputs):
            if report_step:
                report_step(index + 1, spec["steps"])
        meshes = pipe(image=image, num_inference_steps=spec["steps"], guidance_scale=0.0,
                      generator=torch.Generator(device="cuda").manual_seed(0),
                      octree_resolution=256, num_chunks=8000, mc_algo="mc",
                      callback=progress, callback_steps=1, enable_pbar=False)
        result = export_geometry(meshes[0] if meshes else None, target_faces=target_faces,
                                 max_bytes=30 * 1024 * 1024)
        result.update(seconds=round(time.monotonic() - started, 3), load_seconds=round(load_seconds, 3))
        return result
    finally:
        pipe = None
        gc.collect()
        torch.cuda.empty_cache()

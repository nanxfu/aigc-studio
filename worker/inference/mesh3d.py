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


def export_geometry(mesh, *, target_faces: int, max_bytes: int, has_texture: bool = False) -> dict:
    import numpy as np
    if mesh is None or len(mesh.faces) == 0 or not np.isfinite(mesh.vertices).all():
        raise LoadError("3D 模型没有有效几何，请换一张轮廓清晰的单物体图片")
    mesh.remove_unreferenced_vertices()
    if not has_texture and len(mesh.faces) > target_faces:
        mesh = mesh.simplify_quadric_decimation(face_count=target_faces)
    if len(mesh.faces) == 0 or not np.isfinite(mesh.vertex_normals).all():
        raise LoadError("3D 模型简化后没有有效几何或法线")
    data = mesh.export(file_type="glb")
    if not isinstance(data, bytes) or data[:4] != b"glTF" or len(data) > max_bytes:
        raise LoadError("3D 模型导出失败或超过产物大小上限")
    visual = getattr(mesh, "visual", None)
    material = getattr(visual, "material", None) if visual is not None else None
    materials = 1 if (has_texture or material is not None) else 0
    return {"data": data, "vertices": len(mesh.vertices), "triangles": len(mesh.faces),
            "materials": materials, "hasTexture": bool(has_texture), "bytes": len(data)}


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


def has_pbr_ops(op_name: str = "custom_rasterizer") -> bool:
    """检查 3D PBR 预编译 CUDA 扩展是否已安装在当前容器中（禁止运行期现场编译）。"""
    import importlib.util
    try:
        return importlib.util.find_spec(op_name) is not None
    except Exception:
        return False


def pbr_model_spec(model_id: str) -> dict:
    spec = asset_manifest()
    pbr_models = spec.get("pbrModels") if isinstance(spec, dict) else None
    if not isinstance(pbr_models, dict) or model_id not in pbr_models:
        raise RequestError(f"不支持的 3D PBR 模型：{model_id}")
    return pbr_models[model_id]


def prepare_pbr_assets(model_id: str, *, download=None) -> dict:
    """按固定 revision 与逐文件 SHA-256 准备 24GB PBR 模型资产。"""
    spec = pbr_model_spec(model_id)
    revision = str(spec.get("revision") or "").strip()
    files = spec.get("files") if isinstance(spec.get("files"), list) else []
    if not revision or not files:
        raise LoadError(
            f"3D PBR 模型 {model_id} 尚未锁定权重 revision/SHA-256："
            "请先在 24GB 3d-devel 容器完成资产锁定后再启用"
        )
    if download is None:
        from huggingface_hub import hf_hub_download
        download = hf_hub_download
    from worker.inference.game_ops import _runtime_cache_root
    root = _runtime_cache_root("mesh3d-models").resolve()
    target = root / revision
    prune_cache(root, keep=target, incoming=sum(entry.get("bytes", 4096) for entry in files))
    target.mkdir(parents=True, exist_ok=True)
    paths = {}
    for entry in files:
        path = Path(download(repo_id=spec["repo"], revision=revision, filename=entry["path"], local_dir=str(target)))
        verified_file(path, entry["sha256"])
        paths[entry["path"]] = path
    os.utime(target, None)
    return {
        "root": target,
        "shape_dir": target / str(spec.get("shapeSubfolder") or "hunyuan3d-dit-v2-1"),
        "paint_dir": target / str(spec.get("paintSubfolder") or "hunyuan3d-paintpbr-v2-1"),
        "files": paths,
    }


def load_pbr_shape_pipeline(shape_dir: Path, *, device, dtype):
    """加载 Hunyuan3D-2.1 Stage 1 几何管线（含 Transformers 5 DINOv2 严格键兼容）。"""
    import torch
    from hy3dshape.pipelines import Hunyuan3DDiTFlowMatchingPipeline

    orig_load = torch.nn.Module.load_state_dict

    def _compat_load(self, state_dict, strict=True, assign=False):
        if type(self).__name__ == "SingleImageEncoder":
            state_dict = conditioner_state_for(state_dict, self.state_dict())
        return orig_load(self, state_dict, strict=strict, assign=assign)

    torch.nn.Module.load_state_dict = _compat_load
    try:
        return Hunyuan3DDiTFlowMatchingPipeline.from_pretrained(
            str(shape_dir), device=device, dtype=dtype, local_files_only=True
        )
    finally:
        torch.nn.Module.load_state_dict = orig_load


def load_pbr_paint_pipeline(paint_dir: Path, *, device, dtype, low_vram_mode: bool = True):
    """加载 Hunyuan3D-2.1 Stage 2 hy3dpaint PBR 多视角贴图与烘焙管线。"""
    from hy3dpaint.textureGenPipeline import Hunyuan3DPaintPipeline
    return Hunyuan3DPaintPipeline.from_pretrained(
        str(paint_dir), device=device, dtype=dtype, low_vram_mode=low_vram_mode, local_files_only=True
    )


def _clear_cuda_memory() -> None:
    gc.collect()
    try:
        import torch
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


def run_mesh3d_pbr(
    image,
    *,
    model_id: str = "hunyuan3d-2.1",
    target_faces: int = 40000,
    texture: bool = True,
    report_step=None,
    max_bytes: int = 48 * 1024 * 1024,
) -> dict:
    """Hunyuan3D-2.1 两段式分段卸载 PBR 管线（Stage 1 Shape → 卸载 → Stage 2 Paint）。"""
    validate_source(image)
    spec = pbr_model_spec(model_id)
    import torch
    if not torch.cuda.is_available():
        raise LoadError("转 3D PBR 模型需要云端 NVIDIA GPU，请连接 3d-devel Worker")
    min_free_gb = int(spec.get("minFreeVramGb") or 18)
    free, _total = torch.cuda.mem_get_info()
    if free < min_free_gb * 1024**3:
        raise LoadError(f"3D PBR 生成至少需要 {min_free_gb} GiB 空闲显存（当前约 {free / 1024**3:.1f} GiB），请使用 24GB+ GPU 容器")
    op_name = str(spec.get("requiresOp") or "custom_rasterizer")
    if texture and not has_pbr_ops(op_name):
        raise LoadError(
            f"当前容器缺少预编译 3D CUDA 扩展（{op_name}），请切换到 aigc-worker-3d:devel 镜像或改用 Hunyuan3D 2mini 白模"
        )
    assets = prepare_pbr_assets(model_id)
    shape_steps = int(spec.get("shapeSteps") or 30)
    paint_steps = int(spec.get("paintViews") or 6) if texture else 0
    total_steps = shape_steps + paint_steps

    shape_pipe = None
    paint_pipe = None
    started = time.monotonic()
    torch.cuda.reset_peak_memory_stats()
    try:
        # Stage 1: Shape 几何生成（完成后立刻释放显存，给 Stage 2 Paint 腾出 24GB 空间）
        shape_pipe = load_pbr_shape_pipeline(assets["shape_dir"], device="cuda", dtype=torch.float16)
        shape_load_seconds = time.monotonic() - started

        def shape_progress(index, _timestep, _outputs):
            if report_step:
                report_step(min(index + 1, shape_steps), total_steps)

        meshes = shape_pipe(
            image=image,
            num_inference_steps=shape_steps,
            generator=torch.Generator(device="cuda").manual_seed(0),
            octree_resolution=256,
            num_chunks=8000,
            callback=shape_progress,
            callback_steps=1,
            enable_pbar=False,
        )
        mesh = meshes[0] if meshes else None
        if mesh is None or len(mesh.faces) == 0:
            raise LoadError("3D 几何阶段没有生成有效网格，请换一张轮廓清晰的单物体图片")
        if len(mesh.faces) > target_faces:
            mesh = mesh.simplify_quadric_decimation(face_count=target_faces)
        shape_seconds = time.monotonic() - started
    finally:
        shape_pipe = None
        _clear_cuda_memory()

    if not texture:
        result = export_geometry(mesh, target_faces=target_faces, max_bytes=max_bytes, has_texture=False)
        result.update(seconds=round(time.monotonic() - started, 3), load_seconds=round(shape_load_seconds, 3))
        return result

    # Stage 2: Paint PBR 多视角贴图与烘焙（low_vram_mode 压进 24GB 单卡）
    try:
        paint_started = time.monotonic()
        paint_pipe = load_pbr_paint_pipeline(
            assets["paint_dir"],
            device="cuda",
            dtype=torch.float16,
            low_vram_mode=bool(spec.get("lowVramMode", True)),
        )
        if report_step:
            report_step(shape_steps + 1, total_steps)
        textured_mesh = paint_pipe(mesh, image=image)
        if report_step:
            report_step(total_steps, total_steps)
        paint_seconds = time.monotonic() - paint_started
        result = export_geometry(textured_mesh, target_faces=target_faces, max_bytes=max_bytes, has_texture=True)
        result.update(
            seconds=round(time.monotonic() - started, 3),
            load_seconds=round(shape_load_seconds, 3),
            shape_seconds=round(shape_seconds, 3),
            paint_seconds=round(paint_seconds, 3),
        )
        return result
    finally:
        paint_pipe = None
        _clear_cuda_memory()


def run_mesh3d(image, *, model_id="hunyuan3d-2mini", target_faces=40000, texture=False, report_step=None) -> dict:
    validate_source(image)
    if model_id != "hunyuan3d-2mini":
        spec = asset_manifest()
        pbr_models = spec.get("pbrModels") if isinstance(spec, dict) else {}
        if isinstance(pbr_models, dict) and model_id in pbr_models:
            return run_mesh3d_pbr(
                image,
                model_id=model_id,
                target_faces=target_faces,
                texture=bool(texture),
                report_step=report_step,
            )
        raise RequestError(f"不支持的 3D 模型：{model_id}")
    if texture:
        raise RequestError("Hunyuan3D-2mini 只支持几何白模（texture=false），带贴图请选择 Hunyuan3D-2.1")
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

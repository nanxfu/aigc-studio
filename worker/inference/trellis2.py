"""Pinned TRELLIS.2 512 PBR runner; CUDA extensions are built in its own image."""

from __future__ import annotations

import gc
from importlib.machinery import PathFinder
import json
import os
from pathlib import Path
import time
from types import MethodType

from worker.errors import LoadError, RequestError

MANIFEST = Path(__file__).with_name("trellis2-assets.json")


def asset_manifest() -> dict:
    return json.loads(MANIFEST.read_text(encoding="utf-8"))


def runtime_available() -> bool:
    """Only advertise installed source and native extensions, never launch a compiler."""
    try:
        return all(_find_without_import(name) for name in asset_manifest()["requiresOps"])
    except (ImportError, ModuleNotFoundError, ValueError, KeyError, OSError):
        return False


def _find_without_import(name: str) -> bool:
    parts = name.split(".")
    paths = None
    for index in range(len(parts)):
        spec = PathFinder.find_spec(".".join(parts[:index + 1]), paths)
        if spec is None:
            return False
        paths = spec.submodule_search_locations
        if paths is None and index < len(parts) - 1:
            return False
    return True


def prepare_assets(*, download=None) -> Path:
    from worker.inference.game_ops import _runtime_cache_root
    from worker.inference.mesh3d import prune_cache, verified_file

    spec = asset_manifest()
    repositories = spec.get("repositories") or {}
    if not repositories or any(
        len(repo.get("revision", "")) != 40 or not repo.get("files")
        or any(len(entry.get("sha256", "")) != 64 for entry in repo["files"])
        for repo in repositories.values()
    ):
        raise LoadError("TRELLIS.2 资产必须固定 revision 与逐文件 SHA-256")
    if download is None:
        from huggingface_hub import hf_hub_download
        download = hf_hub_download
    root = _runtime_cache_root("trellis2-models").resolve()
    target = root / spec["sourceRevision"]
    incoming = sum(entry["bytes"] for repo in repositories.values() for entry in repo["files"])
    prune_cache(root, keep=target, incoming=incoming)
    target.mkdir(parents=True, exist_ok=True)
    for key, repo in repositories.items():
        local = target / key
        for entry in repo["files"]:
            try:
                path = Path(download(repo_id=repo["repo"], revision=repo["revision"], filename=entry["path"], local_dir=str(local)))
            except Exception as exc:
                raise LoadError(f"TRELLIS.2 资产下载失败（{key}/{entry['path']}），请检查网络与 HF 访问权限") from exc
            verified_file(path, entry["sha256"])
    os.utime(target, None)
    return target


def load_pipeline(root: Path, *, resolution: int = 512):
    """Assemble only six 512 models from local files; bypass upstream unpinned fallbacks."""
    from safetensors.torch import load_file
    from trellis2 import models
    from trellis2.pipelines import Trellis2ImageTo3DPipeline, samplers
    from trellis2.modules.image_feature_extractor import DinoV3FeatureExtractor

    spec = asset_manifest()
    config = json.loads((root / "main" / "pipeline.json").read_text(encoding="utf-8"))["args"]
    # 1024 档按分辨率裁剪：只要 512 时绝不加载 1024 的两套流模型（约 5.2 GB 显存与下载量）。
    resolution = 1024 if int(resolution) == 1024 else 512
    suffix = "_1024" if resolution == 1024 else "_512"
    # 上游 `run()` 按 `shape_slat_flow_model_512` / `_1024` 的名字取模型，键名必须带后缀。
    flow_prefixes = ("shape_slat_flow_model_", "tex_slat_flow_model_")
    model_paths = {
        key: value
        for key, value in spec["modelPaths"].items()
        if not key.startswith(flow_prefixes) or key.endswith(suffix)
    }
    loaded = {}
    try:
        for key, relative in model_paths.items():
            stem = root / relative
            model_config = json.loads(stem.with_suffix(".json").read_text(encoding="utf-8"))
            model = getattr(models, model_config["name"])(**model_config["args"])
            state = checkpoint_state_for(model, load_file(str(stem.with_suffix(".safetensors"))), model_config["name"])
            model.load_state_dict(state, strict=True)
            model.eval()
            loaded[key] = model
        encoder = DinoV3FeatureExtractor(model_name=str(root / "encoder"), image_size=512)
        if not hasattr(encoder.model, "layer"):
            if not hasattr(getattr(encoder.model, "model", None), "layer"):
                raise LoadError("TRELLIS.2 DINOv3 编码器结构不受支持，请更新 Worker")
            encoder.extract_features = MethodType(extract_dinov3_features, encoder)
        # 上游按 `{key}_sampler` / `{key}_normalization` 取名，加载时每一段都是单套模型，
        # 因此只保留与分辨率无关的 sampler 与 normalization 块。
        kwargs = {"models": loaded, "image_cond_model": encoder, "rembg_model": None,
                  "low_vram": True, "default_pipeline_type": str(resolution)}
        for key in ("sparse_structure", "shape_slat", "tex_slat"):
            sampler = config[f"{key}_sampler"]
            kwargs[f"{key}_sampler"] = getattr(samplers, sampler["name"])(**sampler["args"])
            kwargs[f"{key}_sampler_params"] = {**sampler["params"], "steps": spec["steps"]}
        for key in ("shape_slat", "tex_slat"):
            kwargs[f"{key}_normalization"] = config[f"{key}_normalization"]
        return Trellis2ImageTo3DPipeline(**kwargs)
    except Exception:
        loaded.clear()
        raise


def checkpoint_state_for(model, state: dict, model_name: str) -> dict:
    """Keep strict learned weights while supplying the constructor's deterministic RoPE cache."""
    if model_name == "SparseStructureFlowModel" and "rope_phases" not in state:
        buffers = dict(model.named_buffers())
        if "rope_phases" in buffers and "rope_phases" not in dict(model.named_parameters()):
            return {**state, "rope_phases": buffers["rope_phases"]}
    return state


def extract_dinov3_features(extractor, image):
    """Transformers 5.23 nests encoder layers; preserve upstream features before learned norm."""
    import torch.nn.functional as functional
    model = extractor.model
    image = image.to(model.embeddings.patch_embeddings.weight.dtype)
    hidden = model.embeddings(image, bool_masked_pos=None)
    positions = model.rope_embeddings(image)
    layers = model.layer if hasattr(model, "layer") else model.model.layer
    for layer in layers:
        hidden = layer(hidden, position_embeddings=positions)
    return functional.layer_norm(hidden, hidden.shape[-1:])


def track_sampler_progress(pipe, report_step, steps: int) -> None:
    if report_step is None:
        return
    completed = 0
    total = steps * 3 + 2
    for key in ("sparse_structure", "shape_slat", "tex_slat"):
        sampler = getattr(pipe, f"{key}_sampler")
        original = sampler.sample_once

        def tracked(*args, _original=original, **kwargs):
            nonlocal completed
            result = _original(*args, **kwargs)
            completed += 1
            report_step(min(completed + 1, total - 1), total)
            return result

        sampler.sample_once = tracked


def export_mesh(mesh, *, target_faces: int, texture: bool, texture_size: int, max_bytes: int) -> dict:
    from worker.inference.mesh3d import export_geometry
    if texture:
        import o_voxel
        output = o_voxel.postprocess.to_glb(
            vertices=mesh.vertices, faces=mesh.faces, attr_volume=mesh.attrs,
            coords=mesh.coords, attr_layout=mesh.layout, voxel_size=mesh.voxel_size,
            aabb=[[-0.5, -0.5, -0.5], [0.5, 0.5, 0.5]],
            decimation_target=target_faces, texture_size=texture_size, remesh=False,
            verbose=False, use_tqdm=False,
        )
    else:
        import trimesh
        output = trimesh.Trimesh(vertices=mesh.vertices.detach().cpu().numpy(),
                                 faces=mesh.faces.detach().cpu().numpy(), process=False)
    # Shared export preserves baked UV/materials and emits ordinary PNG textures in GLB.
    return export_geometry(output, target_faces=target_faces, max_bytes=max_bytes, has_texture=texture)


def run_trellis2(
    image,
    *,
    target_faces=40000,
    texture=True,
    seed=0,
    resolution=512,
    report_step=None,
    max_bytes=48 * 1024 * 1024,
) -> dict:
    from worker.inference.mesh3d import validate_source
    validate_source(image)
    if not runtime_available():
        raise LoadError("TRELLIS.2 需要独立 aigc-worker-trellis2 镜像与预编译 CUDA 扩展；当前 Hunyuan/runtime 镜像不能执行该模型")
    alpha = image.getchannel("A")
    try:
        # Upstream crops foreground at alpha > 0.8; reject its empty bounding box explicitly.
        if alpha.getextrema()[1] <= 204:
            raise RequestError("TRELLIS.2 输入主体透明度过低，请使用清晰的去背 PNG")
    finally:
        alpha.close()
    import torch
    spec = asset_manifest()
    resolution = 1024 if int(resolution) == 1024 else 512
    if resolution == 1024:
        # 1024 档尚未在 3090 实机验证：只在 40GB+ 设备放行，避免把 OOM 当成模型失败。
        _free, capacity = torch.cuda.mem_get_info()
        if capacity < 40 * 1024**3:
            raise LoadError("TRELLIS.2 1024 档需要 40GB+ 显存；24GB 卡请使用 512 档")
    if not torch.cuda.is_available():
        raise LoadError("TRELLIS.2 需要云端 NVIDIA CUDA GPU")
    free, capacity = torch.cuda.mem_get_info()
    # Driver-reserved memory makes nominal 24GB boards report slightly under 24 GiB.
    if capacity < spec["minVramGb"] * 1024**3 - 256 * 1024**2 or free < spec["minFreeVramGb"] * 1024**3:
        raise LoadError("TRELLIS.2 需要 24GB+ GPU 与至少 18 GiB 空闲显存")
    total_steps = spec["steps"] * 3 + 2
    if report_step:
        report_step(0, total_steps)
    root = prepare_assets()
    started = time.monotonic()
    pipe = None
    meshes = None
    torch.cuda.reset_peak_memory_stats()
    try:
        pipe = load_pipeline(root, resolution=resolution)
        pipe.cuda()  # low_vram moves individual models only while their stage is active.
        load_seconds = time.monotonic() - started
        track_sampler_progress(pipe, report_step, spec["steps"])
        if report_step:
            report_step(1, total_steps)
        # 上游 `run()` 内部就是 `torch.manual_seed(seed)`；1024 档 token 数按分辨率放大，
        # 否则 1024 只是把模型换大、序列仍按 512 截断，白花显存。
        max_tokens = int(spec["maxNumTokens"]) * (4 if resolution == 1024 else 1)
        meshes = pipe.run(
            image, num_samples=1, seed=int(seed) & 0x7FFFFFFF, preprocess_image=True,
            pipeline_type=str(resolution), max_num_tokens=max_tokens,
        )
        if not meshes or len(meshes[0].faces) == 0:
            raise LoadError("TRELLIS.2 没有生成有效网格，请换一张轮廓清晰的单物体图片")
        result = export_mesh(meshes[0], target_faces=target_faces, texture=bool(texture),
                             texture_size=spec["textureSize"], max_bytes=max_bytes)
        if report_step:
            report_step(total_steps, total_steps)
        result.update(
            seconds=round(time.monotonic() - started, 3),
            load_seconds=round(load_seconds, 3),
            resolution=resolution,
        )
        return result
    finally:
        meshes = None
        pipe = None
        gc.collect()
        torch.cuda.empty_cache()

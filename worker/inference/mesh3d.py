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


def load_flashvdm_vae(*, download=None):
    """为 FlashVDM 解码器装配 turbo VAE（固定 revision + 单文件 SHA-256）。

    为什么不用上游 `pipeline.enable_flashvdm()`：它会用 `ShapeVAE.from_pretrained`
    按 HF 仓库名现拉 `hunyuan3d-vae-v2-mini-turbo`，绕开了本仓库「只拉固定 revision、
    逐文件校验」的资产规则，而且会在推理中途联网。这里只装配 VAE 本体，
    解码器替换交给 `enable_flashvdm_decoder()`，语义与上游一致。
    """
    import torch
    import yaml
    from safetensors.torch import load_file
    from hy3dgen.shapegen.pipelines import instantiate_from_config

    spec = asset_manifest()
    turbo = spec.get("flashVdm") if isinstance(spec, dict) else None
    if not isinstance(turbo, dict) or not turbo.get("files"):
        raise LoadError("Hunyuan3D 资产清单没有登记 FlashVDM turbo VAE")
    if download is None:
        from huggingface_hub import hf_hub_download
        download = hf_hub_download
    from worker.inference.game_ops import _runtime_cache_root
    revision = str(turbo.get("revision") or "").strip()
    if len(revision) != 40:
        raise LoadError("FlashVDM turbo VAE 必须固定 revision")
    root = _runtime_cache_root("mesh3d-models").resolve()
    target = root / revision
    prune_cache(root, keep=target, incoming=sum(entry.get("bytes", 4096) for entry in turbo["files"]))
    target.mkdir(parents=True, exist_ok=True)
    paths = {}
    for entry in turbo["files"]:
        path = Path(download(repo_id=spec["repo"], revision=revision, filename=entry["path"], local_dir=str(target)))
        verified_file(path, entry["sha256"])
        paths[entry["path"]] = path
    config_path = paths.get(str(turbo.get("config") or ""))
    weight_path = paths.get(str(turbo.get("weight") or ""))
    if config_path is None or weight_path is None:
        raise LoadError("FlashVDM turbo VAE 的 config / weight 不在资产清单里")
    config = yaml.safe_load(config_path.read_text())
    vae = instantiate_from_config(config)
    state = load_file(str(weight_path), device="cpu")
    # 与上游一致：turbo VAE 的 checkpoint 是纯 decoder 权重，ctor 里未使用的 encoder 不参与加载。
    vae.load_state_dict(state, strict=False)
    vae = vae.to(device="cuda", dtype=torch.float16)
    return vae, turbo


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
            assert package_spec is not None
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


def has_pbr_ops(op_names="custom_rasterizer") -> bool:
    """检查 3D PBR 预编译 CUDA/C++ 扩展是否已安装在当前容器中（禁止运行期现场编译）。"""
    import importlib.util
    names = [op_names] if isinstance(op_names, str) else list(op_names)
    try:
        return all(importlib.util.find_spec(name) is not None for name in names)
    except Exception:
        return False


def pbr_model_spec(model_id: str) -> dict:
    spec = asset_manifest()
    pbr_models = spec.get("pbrModels") if isinstance(spec, dict) else None
    if not isinstance(pbr_models, dict) or model_id not in pbr_models:
        raise RequestError(f"不支持的 3D PBR 模型：{model_id}")
    return pbr_models[model_id]


def prepare_pbr_runtime(model_id: str = "hunyuan3d-2.1") -> Path:
    """按固定 revision 与 SHA-256 准备 Hunyuan3D-2.1 推理源码并注册 sys.path。"""
    import importlib
    import importlib.util
    spec = pbr_model_spec(model_id)
    source_rev = str(spec.get("sourceRevision") or "").strip()
    source_url = str(spec.get("sourceUrl") or "").strip()
    source_sha = str(spec.get("sourceSha256") or "").strip()
    if not source_rev or not source_url or len(source_sha) != 64:
        raise LoadError(
            f"3D PBR 模型 {model_id} 尚未锁定源码归档 SHA-256，拒绝拉取未校验源码"
        )
    from worker.inference.game_ops import _ensure_archive_repo, _runtime_cache_root
    root = _ensure_archive_repo(
        _runtime_cache_root("hunyuan3d21-src") / source_rev,
        archive_url=source_url,
        markers=("hy3dshape/hy3dshape/pipelines.py", "hy3dpaint/textureGenPipeline.py", "LICENSE"),
        label="Hunyuan3D-2.1",
        sha256=source_sha,
    )
    for entry in (root / "hy3dshape", root / "hy3dpaint", root):
        text = str(entry)
        if text not in sys.path:
            sys.path.insert(0, text)
    _install_headless_hy3dpaint_shims()
    # 上游 hy3dshape/__init__.py 导入 postprocessors (pymeshlab/libGL)，
    # hunyuanpaintpbr/__init__.py 导入训练模块 unet/model.py (pytorch_lightning)；
    # 仅注册包搜索路径，让推理 pipelines/modules 直接运行而避开无用训练/后处理依赖。
    for pkg_name, pkg_path in (
        ("hy3dshape", root / "hy3dshape" / "hy3dshape"),
        ("hunyuanpaintpbr", root / "hy3dpaint" / "hunyuanpaintpbr"),
        ("hunyuanpaintpbr.unet", root / "hy3dpaint" / "hunyuanpaintpbr" / "unet"),
    ):
        if pkg_name not in sys.modules:
            pkg_spec = importlib.util.spec_from_loader(pkg_name, loader=None, is_package=True)
            assert pkg_spec is not None
            pkg_mod = importlib.util.module_from_spec(pkg_spec)
            pkg_mod.__path__ = [str(pkg_path)]
            sys.modules[pkg_name] = pkg_mod
    # Dockerfile.3d 将 mesh_inpaint_processor 编译安装到 site-packages 顶层，
    # 而上游 DifferentiableRenderer/MeshRender.py 使用相对导入 `.mesh_inpaint_processor`，在此桥接。
    if importlib.util.find_spec("mesh_inpaint_processor") is not None:
        mip_mod = importlib.import_module("mesh_inpaint_processor")
        sys.modules.setdefault("DifferentiableRenderer.mesh_inpaint_processor", mip_mod)
        sys.modules.setdefault("hy3dpaint.DifferentiableRenderer.mesh_inpaint_processor", mip_mod)
    return root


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


def load_pbr_shape_pipeline(model_root: Path, *, device, dtype, subfolder: str = "hunyuan3d-dit-v2-1"):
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
            str(model_root),
            subfolder=subfolder,
            device=device,
            dtype=dtype,
            local_files_only=True,
        )
    finally:
        torch.nn.Module.load_state_dict = orig_load


def _install_headless_hy3dpaint_shims() -> None:
    """避免上游 hy3dpaint 顶层无条件导入 bpy/pymeshlab 破坏无头容器，实际减面与 GLB 打包均走纯 trimesh。"""
    import importlib.util
    import types
    for optional_mod in ("bpy", "pymeshlab"):
        if optional_mod not in sys.modules and importlib.util.find_spec(optional_mod) is None:
            sys.modules[optional_mod] = types.ModuleType(optional_mod)


class _LanczosSuperFallback:
    """当容器未安装 RealESRGAN/BasicSR 或未提供超分权重时的纯 PIL 安全回退。"""

    def __init__(self, _config=None) -> None:
        pass

    def __call__(self, image):
        from PIL import Image
        w, h = image.size
        return image.resize((w * 2, h * 2), Image.Resampling.LANCZOS)


def load_pbr_paint_pipeline(
    model_root: Path,
    source_root: Path,
    *,
    device,
    dtype,
    views: int = 6,
    resolution: int = 512,
    low_vram_mode: bool = True,
):
    """加载 Hunyuan3D-2.1 Stage 2 hy3dpaint PBR 多视角贴图与烘焙管线（严格离线复用已校验权重）。"""
    import importlib.util
    import diffusers
    import huggingface_hub

    _install_headless_hy3dpaint_shims()
    import textureGenPipeline as tgp
    from textureGenPipeline import Hunyuan3DPaintConfig, Hunyuan3DPaintPipeline

    conf = Hunyuan3DPaintConfig(int(views), int(resolution))
    conf.device = str(device)
    conf.multiview_cfg_path = str(source_root / "hy3dpaint" / "cfgs" / "hunyuan-paint-pbr.yaml")
    conf.custom_pipeline = "hunyuanpaintpbr"
    conf.multiview_pretrained_path = str(model_root)
    if hasattr(conf, "low_vram_mode"):
        conf.low_vram_mode = bool(low_vram_mode)

    orig_snapshot = huggingface_hub.snapshot_download
    orig_from_pretrained = diffusers.DiffusionPipeline.from_pretrained
    orig_super = getattr(tgp, "imageSuperNet", None)
    resolved_source = source_root.resolve()
    use_fallback_super = (
        importlib.util.find_spec("realesrgan") is None
        or importlib.util.find_spec("basicsr") is None
        or not Path(str(getattr(conf, "realesrgan_ckpt_path", ""))).exists()
    )

    def _offline_snapshot(repo_id, *args, **kwargs):
        if str(repo_id) == str(model_root):
            return str(model_root)
        return orig_snapshot(repo_id, *args, **kwargs)

    @classmethod
    def _trusted_local_from_pretrained(cls, pretrained_model_name_or_path, *args, **kwargs):
        # 仅对经过 SHA-256 校验的本地 source_root 下的 custom_pipeline 启用 trust_remote_code=True
        custom = kwargs.get("custom_pipeline")
        if isinstance(custom, (str, Path)):
            try:
                Path(custom).resolve().relative_to(resolved_source)
                kwargs.setdefault("trust_remote_code", True)
                kwargs.setdefault("local_files_only", True)
            except ValueError:
                pass
        return orig_from_pretrained.__func__(cls, pretrained_model_name_or_path, *args, **kwargs)

    setattr(huggingface_hub, "snapshot_download", _offline_snapshot)
    setattr(diffusers.DiffusionPipeline, "from_pretrained", _trusted_local_from_pretrained)
    if use_fallback_super and orig_super is not None:
        tgp.imageSuperNet = _LanczosSuperFallback
    try:
        return Hunyuan3DPaintPipeline(conf)
    finally:
        setattr(huggingface_hub, "snapshot_download", orig_snapshot)
        setattr(diffusers.DiffusionPipeline, "from_pretrained", orig_from_pretrained)
        if use_fallback_super and orig_super is not None:
            tgp.imageSuperNet = orig_super


def _find_pbr_map(stem: Path, suffixes: tuple[str, ...]) -> Path | None:
    for suffix in suffixes:
        candidate = Path(f"{stem}{suffix}")
        if candidate.is_file():
            return candidate
    return None


def pack_pbr_obj_to_glb(obj_path: Path, *, target_faces: int, max_bytes: int) -> dict:
    """将 hy3dpaint 导出的 OBJ + PBR 贴图打包为纯二进制内嵌 .glb（零 bpy、零外部 URI）。"""
    import numpy as np
    from PIL import Image
    import trimesh

    mesh = trimesh.load(str(obj_path), force="mesh", process=False)
    stem = obj_path.with_suffix("")
    albedo_path = _find_pbr_map(stem, (".jpg", ".png", "_albedo.png", "_albedo.jpg"))
    metallic_path = _find_pbr_map(stem, ("_metallic.jpg", "_metallic.png"))
    roughness_path = _find_pbr_map(stem, ("_roughness.jpg", "_roughness.png"))
    normal_path = _find_pbr_map(stem, ("_normal.jpg", "_normal.png"))

    albedo_img = None
    mr_img = None
    normal_img = None
    try:
        if albedo_path is not None:
            with Image.open(albedo_path) as img:
                albedo_img = img.convert("RGBA")
        if metallic_path is not None or roughness_path is not None:
            if roughness_path is not None:
                with Image.open(roughness_path) as r_in:
                    r_arr = np.array(r_in.convert("L"), dtype=np.uint8)
            else:
                r_arr = None
            if metallic_path is not None:
                with Image.open(metallic_path) as m_in:
                    m_arr = np.array(m_in.convert("L"), dtype=np.uint8)
            else:
                m_arr = None
            if r_arr is None:
                r_arr = np.full_like(m_arr, 255)
            if m_arr is None:
                m_arr = np.zeros_like(r_arr)
            if m_arr.shape != r_arr.shape:
                m_arr = np.array(
                    Image.fromarray(m_arr).resize((r_arr.shape[1], r_arr.shape[0]), Image.Resampling.BILINEAR),
                    dtype=np.uint8,
                )
            # glTF 2.0 规范：R=AO(255), G=Roughness, B=Metallic
            combined = np.stack([np.full_like(r_arr, 255), r_arr, m_arr], axis=-1)
            mr_img = Image.fromarray(combined, mode="RGB")
        if normal_path is not None:
            with Image.open(normal_path) as n_in:
                normal_img = n_in.convert("RGB")

        import trimesh.visual
        import trimesh.visual.material

        pbr_material = trimesh.visual.material.PBRMaterial(
            name="Hunyuan3D_PBR",
            baseColorTexture=albedo_img,
            metallicRoughnessTexture=mr_img,
            normalTexture=normal_img,
            metallicFactor=1.0,
            roughnessFactor=1.0,
        )
        uv = getattr(getattr(mesh, "visual", None), "uv", None)
        setattr(mesh, "visual", trimesh.visual.TextureVisuals(uv=uv, material=pbr_material))
        return export_geometry(mesh, target_faces=target_faces, max_bytes=max_bytes, has_texture=True)
    finally:
        for img in (albedo_img, mr_img, normal_img):
            if img is not None:
                img.close()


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
    seed: int = 0,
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
    required_ops = spec.get("requiresOps") or [str(spec.get("requiresOp") or "custom_rasterizer")]
    if texture and not has_pbr_ops(required_ops):
        ops_label = " / ".join(required_ops)
        raise LoadError(
            f"当前容器缺少预编译 3D CUDA/C++ 扩展（{ops_label}），请切换到 aigc-worker-3d:devel 镜像或改用 Hunyuan3D 2mini 白模"
        )
    source_root = prepare_pbr_runtime(model_id)
    assets = prepare_pbr_assets(model_id)
    shape_steps = int(spec.get("shapeSteps") or 30)
    paint_steps = int(spec.get("paintViews") or 6) if texture else 0
    total_steps = shape_steps + paint_steps

    shape_pipe = None
    paint_pipe = None
    started = time.monotonic()
    torch.cuda.reset_peak_memory_stats()
    from worker.infra.ephemeral import ephemeral_dir

    # hy3dpaint 按后缀判断格式并写出 OBJ 的 .mtl 与贴图 PNG：这些副文件是真文件，
    # 目录本身就是 /dev/shm 里的短命目录，退出时整目录删除。中间网格走 memfd 软链。
    with ephemeral_dir("aigc-mesh3d-pbr-", min_free_bytes=64 * 1024 * 1024) as work:
        shape_glb = work.path("shape.glb")
        try:
            # Stage 1: Shape 几何生成（完成后立刻释放显存，给 Stage 2 Paint 腾出 24GB 空间）
            shape_pipe = load_pbr_shape_pipeline(
                assets["root"],
                device="cuda",
                dtype=torch.float16,
                subfolder=str(spec.get("shapeSubfolder") or "hunyuan3d-dit-v2-1"),
            )
            shape_load_seconds = time.monotonic() - started

            def shape_progress(index, _timestep, _outputs):
                if report_step:
                    report_step(min(index + 1, shape_steps), total_steps)

            meshes = shape_pipe(
                image=image,
                num_inference_steps=shape_steps,
                generator=torch.Generator(device="cuda").manual_seed(int(seed) & 0x7FFFFFFF),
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
            if not texture:
                result = export_geometry(mesh, target_faces=target_faces, max_bytes=max_bytes, has_texture=False)
                result.update(seconds=round(time.monotonic() - started, 3), load_seconds=round(shape_load_seconds, 3))
                return result
            Path(shape_glb).write_bytes(bytes(mesh.export(file_type="glb")))
        finally:
            shape_pipe = None
            _clear_cuda_memory()

        # Stage 2: Paint PBR 多视角贴图与烘焙（low_vram_mode 压进 24GB 单卡）
        try:
            paint_started = time.monotonic()
            paint_pipe = load_pbr_paint_pipeline(
                assets["root"],
                source_root,
                device="cuda",
                dtype=torch.float16,
                views=int(spec.get("paintViews") or 6),
                resolution=int(spec.get("paintResolution") or 512),
                low_vram_mode=bool(spec.get("lowVramMode", True)),
            )
            if report_step:
                report_step(shape_steps + 1, total_steps)
            source_png = work.root / "source.png"
            image.save(source_png, format="PNG")
            textured_obj = work.path("textured.obj")
            out_result = paint_pipe(
                mesh_path=str(shape_glb),
                image_path=str(source_png),
                output_mesh_path=str(textured_obj),
                use_remesh=False,
                save_glb=False,
            )
            if report_step:
                report_step(total_steps, total_steps)
            paint_seconds = time.monotonic() - paint_started
            if isinstance(out_result, (str, Path)):
                result = pack_pbr_obj_to_glb(Path(out_result), target_faces=target_faces, max_bytes=max_bytes)
            else:
                result = export_geometry(out_result, target_faces=target_faces, max_bytes=max_bytes, has_texture=True)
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


def run_mesh3d(
    image,
    *,
    model_id="hunyuan3d-2mini",
    target_faces=40000,
    texture=False,
    seed=0,
    resolution=512,
    flash_vdm=True,
    report_step=None,
) -> dict:
    validate_source(image)
    if model_id == "trellis2-4b":
        from worker.inference.trellis2 import run_trellis2
        return run_trellis2(
            image, target_faces=target_faces, texture=texture,
            seed=seed, resolution=resolution, report_step=report_step,
        )
    if model_id != "hunyuan3d-2mini":
        spec = asset_manifest()
        pbr_models = spec.get("pbrModels") if isinstance(spec, dict) else {}
        if isinstance(pbr_models, dict) and model_id in pbr_models:
            return run_mesh3d_pbr(
                image,
                model_id=model_id,
                target_faces=target_faces,
                texture=bool(texture),
                seed=seed,
                report_step=report_step,
            )
        raise RequestError(f"不支持的 3D 模型：{model_id}")
    if texture:
        raise RequestError("Hunyuan3D-2mini 只支持几何白模（texture=false），带贴图请选择 Hunyuan3D-2.1")
    # 2mini 是单一 512 档；显式传入其它档位说明调用方拼错了请求，不应静默降级。
    if int(resolution or 512) != 512:
        raise RequestError("Hunyuan3D-2mini 只支持 512 分辨率档；1024 请选择 TRELLIS.2")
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
        decoder = "mc"
        accel = {"flashVdm": False}
        if flash_vdm:
            # FlashVDM：先用固定 revision 的 turbo VAE 替换解码器，再让 pipeline 走它的
            # 稀疏体素解码 + dmc 抽面。装配失败只降级到标准解码，不让整次抽卡失败。
            try:
                turbo_vae, turbo_spec = load_flashvdm_vae()
                pipe.vae = turbo_vae
                decoder = str(turbo_spec.get("mcAlgo") or "dmc")
                pipe.enable_flashvdm(
                    topk_mode=str(turbo_spec.get("topkMode") or "merge"),
                    mc_algo=decoder,
                )
                accel = {"flashVdm": True}
            except Exception as exc:  # noqa: BLE001 - 加速失败回退标准解码
                # 回退只影响速度与拓扑质量，不影响产物合法性；把原因写进结果供界面展示。
                accel = {"flashVdm": False, "flashVdmWarning": f"{type(exc).__name__}: {exc}"[:200]}
        load_seconds = time.monotonic() - started
        def progress(index, _timestep, _outputs):
            if report_step:
                report_step(index + 1, spec["steps"])
        meshes = pipe(image=image, num_inference_steps=spec["steps"], guidance_scale=0.0,
                      generator=torch.Generator(device="cuda").manual_seed(int(seed) & 0x7FFFFFFF),
                      octree_resolution=256, num_chunks=8000, mc_algo=decoder,
                      callback=progress, callback_steps=1, enable_pbar=False)
        result = export_geometry(meshes[0] if meshes else None, target_faces=target_faces,
                                 max_bytes=30 * 1024 * 1024)
        result.update(seconds=round(time.monotonic() - started, 3), load_seconds=round(load_seconds, 3), **accel)
        return result
    finally:
        pipe = None
        gc.collect()
        torch.cuda.empty_cache()


def run_mesh3d_paint(
    mesh_bytes: bytes,
    image,
    *,
    model_id: str = "hunyuan3d-2.1",
    target_faces: int = 40000,
    max_bytes: int = 48 * 1024 * 1024,
    report_step=None,
) -> dict:
    """只为已有网格烘焙 PBR 贴图（两段式工作流的第二段）。

    只加载 Paint 段：Geometry 段在「先形后色」流程里已经跑过，重跑一遍只是
    白白多花一次显存与时间。源图只提供多视角参考色，不参与几何约束。
    """
    validate_source(image)
    if not mesh_bytes:
        raise RequestError("贴图需要已生成的 .glb 网格")
    spec = pbr_model_spec(model_id)
    import torch
    if not torch.cuda.is_available():
        raise LoadError("3D 贴图烘焙需要云端 NVIDIA GPU，请连接 3d-devel Worker")
    min_free_gb = int(spec.get("minPaintFreeVramGb") or 10)
    free, _total = torch.cuda.mem_get_info()
    if free < min_free_gb * 1024**3:
        raise LoadError(
            f"3D 贴图烘焙至少需要 {min_free_gb} GiB 空闲显存（当前约 {free / 1024**3:.1f} GiB），请使用 24GB+ GPU 容器"
        )
    required_ops = spec.get("requiresOps") or [str(spec.get("requiresOp") or "custom_rasterizer")]
    if not has_pbr_ops(required_ops):
        raise LoadError(
            "当前容器缺少预编译 3D CUDA/C++ 扩展（" + " / ".join(required_ops) + "），请切换到 aigc-worker-3d:devel 镜像"
        )
    source_root = prepare_pbr_runtime(model_id)
    assets = prepare_pbr_assets(model_id)
    paint_steps = int(spec.get("paintViews") or 6)

    started = time.monotonic()
    torch.cuda.reset_peak_memory_stats()
    paint_pipe = None
    from worker.infra.ephemeral import ephemeral_dir

    with ephemeral_dir("aigc-mesh3d-paint-", min_free_bytes=64 * 1024 * 1024) as work:
        scene_path = work.path("scene.glb")
        Path(scene_path).write_bytes(mesh_bytes)
        source_png = work.root / "source.png"
        image.save(source_png, format="PNG")
        textured_obj = work.path("textured.obj")
        try:
            if report_step:
                report_step(0, paint_steps)
            paint_pipe = load_pbr_paint_pipeline(
                assets["root"],
                source_root,
                device="cuda",
                dtype=torch.float16,
                views=paint_steps,
                resolution=int(spec.get("paintResolution") or 512),
                low_vram_mode=bool(spec.get("lowVramMode", True)),
            )
            load_seconds = time.monotonic() - started
            if report_step:
                report_step(1, paint_steps)
            out_result = paint_pipe(
                mesh_path=str(scene_path),
                image_path=str(source_png),
                output_mesh_path=str(textured_obj),
                use_remesh=False,
                save_glb=False,
            )
            if report_step:
                report_step(paint_steps, paint_steps)
            if isinstance(out_result, (str, Path)):
                result = pack_pbr_obj_to_glb(Path(out_result), target_faces=target_faces, max_bytes=max_bytes)
            else:
                result = export_geometry(out_result, target_faces=target_faces, max_bytes=max_bytes, has_texture=True)
            result.update(
                seconds=round(time.monotonic() - started, 3),
                load_seconds=round(load_seconds, 3),
            )
            return result
        finally:
            paint_pipe = None
            _clear_cuda_memory()

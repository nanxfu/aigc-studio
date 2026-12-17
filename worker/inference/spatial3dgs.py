"""单图前馈 3DGS（Apple SHARP / ml-sharp）推理与 SPZ v2 / PLY 编码器。

设计边界：
1. 只调用 ``sharp`` 纯 PyTorch 前向预测（不调用 ``--render``），零 ``gsplat`` / ``nvcc`` 编译依赖；
2. 权重从固定 revision（``spatial3dgs-assets.json``）下载并校验 SHA-256；
3. 导出前执行低不透明度裁剪，并用纯 NumPy + gzip 实现 Niantic SPZ v2 紧凑编码（RDF → RUB 坐标对齐 Three.js），将 ~75 MB 原始 PLY 压缩至 ~4–10 MB。
"""

from __future__ import annotations

import gc
import gzip
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import struct
import sys
import time
from typing import Any, Callable

from worker.errors import LoadError

MANIFEST = Path(__file__).with_name("spatial3dgs-assets.json")
SPZ_MAGIC = 0x5053474E  # 'NGSP' little-endian
SPZ_VERSION = 2
SPZ_FRACTIONAL_BITS = 12
SPZ_COLOR_SCALE = 0.15
SH_C0 = 0.28209479177387814


def asset_manifest() -> dict[str, Any]:
    return json.loads(MANIFEST.read_text(encoding="utf-8"))


def verified_file(path: Path, expected: str) -> None:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(8 * 1024 * 1024), b""):
            digest.update(block)
    if digest.hexdigest() != expected:
        raise LoadError(f"3DGS 资产 SHA-256 校验失败：{path.name}；请清除此文件后重试")


def _module_available(name: str) -> bool:
    if name in sys.modules:
        return sys.modules[name] is not None
    try:
        return importlib.util.find_spec(name) is not None
    except ValueError:
        return False


def runtime_available() -> bool:
    """只探测基础 PyTorch 是否可用（SHARP 前向无需编译 CUDA 扩展）。"""
    return _module_available("torch") and _module_available("numpy")


def _prune_cache(root: Path, *, keep: Path, incoming: int, limit: int = 20 * 1024**3) -> None:
    import re

    root = root.resolve()
    keep = keep.resolve()
    entries = []
    for path in root.glob("*"):
        if not re.fullmatch(r"[0-9a-f]{40}", path.name) or path.is_symlink() or not path.is_dir():
            continue
        if path.resolve().parent != root:
            continue
        size = sum(f.stat().st_size for f in path.rglob("*") if f.is_file() and not f.is_symlink())
        entries.append((path, size, path.stat().st_mtime))
    current = next((s for p, s, _ in entries if p == keep), 0)
    total = sum(s for _, s, _ in entries) + max(0, incoming - current)
    for path, size, _ in sorted(entries, key=lambda item: item[2]):
        if total <= limit:
            break
        if path == keep:
            continue
        shutil.rmtree(path)
        total -= size


def prepare_assets(*, download=None) -> tuple[Path, Path]:
    """确保固定 revision 的 SHARP 权重与 ml-sharp 源码归档就绪并校验哈希。"""
    from worker.inference.game_ops import _ensure_archive_repo, _ensure_pip_packages, _runtime_cache_root

    spec = asset_manifest()
    if download is None:
        from huggingface_hub import hf_hub_download

        download = hf_hub_download

    weight_spec = spec["weight"]
    override = (os.environ.get("AIGC_STUDIO_SHARP_CKPT") or "").strip()
    if override:
        weight_path = Path(override)
        if not weight_path.is_file():
            raise LoadError(f"SHARP 权重文件不存在：{weight_path}")
    else:
        root = _runtime_cache_root("spatial3dgs-models").resolve()
        target = root / spec["revision"]
        _prune_cache(root, keep=target, incoming=int(weight_spec.get("bytes") or 0))
        target.mkdir(parents=True, exist_ok=True)
        weight_path = Path(
            download(
                repo_id=spec["repo"],
                revision=spec["revision"],
                filename=weight_spec["path"],
                local_dir=str(target),
            )
        )
        verified_file(weight_path, weight_spec["sha256"])
        os.utime(target, None)

    _ensure_pip_packages([("timm", "timm"), ("scipy", "scipy")], purpose="Apple SHARP 3DGS")
    src_spec = spec["source"]
    src_root = _ensure_archive_repo(
        _runtime_cache_root("ml-sharp-src"),
        archive_url=src_spec["archiveUrl"],
        markers=(src_spec["marker"],),
        label="Apple ml-sharp",
    )
    return weight_path, src_root


def prune_gaussians(
    xyz,
    scales,
    quats,
    colors_srgb,
    opacities,
    *,
    min_opacity: float = 0.004,
):
    """过滤非有限数值与极低透明度（< min_opacity）基元，显著减小体积而不损观感。"""
    import numpy as np

    xyz_f = np.asarray(xyz, dtype=np.float32).reshape(-1, 3)
    scales_f = np.asarray(scales, dtype=np.float32).reshape(-1, 3)
    quats_f = np.asarray(quats, dtype=np.float32).reshape(-1, 4)
    colors_f = np.asarray(colors_srgb, dtype=np.float32).reshape(-1, 3)
    opac_f = np.asarray(opacities, dtype=np.float32).reshape(-1)

    valid = (
        np.isfinite(xyz_f).all(axis=1)
        & np.isfinite(scales_f).all(axis=1)
        & (scales_f > 1e-8).all(axis=1)
        & np.isfinite(quats_f).all(axis=1)
        & np.isfinite(colors_f).all(axis=1)
        & np.isfinite(opac_f)
        & (opac_f >= float(min_opacity))
    )
    return (
        xyz_f[valid],
        scales_f[valid],
        quats_f[valid],
        np.clip(colors_f[valid], 0.0, 1.0),
        np.clip(opac_f[valid], 1e-5, 1.0 - 1e-5),
    )


def encode_spz_v2(
    xyz,
    scales,
    quats_wxyz,
    colors_srgb,
    opacities,
    *,
    from_opencv_rdf: bool = True,
) -> bytes:
    """将 3DGS 参数按 Niantic SPZ v2 规范纯 NumPy 编码为 gzip 字节流。

    参数语义：
    - ``xyz``: ``(N, 3)`` 中心坐标（OpenCV RDF: +X right, +Y down, +Z forward）
    - ``scales``: ``(N, 3)`` 线性标准差尺度（编码时取自然对数 log(scale)）
    - ``quats_wxyz``: ``(N, 4)`` 四元数 ``(w, x, y, z)``
    - ``colors_srgb``: ``(N, 3)`` ``[0, 1]`` sRGB 颜色
    - ``opacities``: ``(N, )`` ``(0, 1)`` 激活后不透明度
    """
    import numpy as np

    n = int(xyz.shape[0])
    pos = np.asarray(xyz, dtype=np.float32).copy()
    q_wxyz = np.asarray(quats_wxyz, dtype=np.float32).copy()

    # OpenCV RDF (+X right, +Y down, +Z forward) -> OpenGL/Three.js RUB (+X right, +Y up, -Z forward)
    if from_opencv_rdf and n > 0:
        pos[:, 1] = -pos[:, 1]
        pos[:, 2] = -pos[:, 2]
        # 绕 X 轴旋转 180° 的共轭作用：保留 w, x，翻转 y, z
        q_wxyz[:, 2] = -q_wxyz[:, 2]
        q_wxyz[:, 3] = -q_wxyz[:, 3]

    header = struct.pack(
        "<IIIBBBB",
        SPZ_MAGIC,
        SPZ_VERSION,
        n,
        0,  # shDegree = 0
        SPZ_FRACTIONAL_BITS,
        0,  # flags
        0,  # reserved
    )
    if n == 0:
        return gzip.compress(header, compresslevel=6)

    # 1) 位置：24-bit 有符号定点数（fractionalBits=12 -> 1 << 12 = 4096）
    scale_factor = float(1 << SPZ_FRACTIONAL_BITS)
    fixed = np.clip(np.rint(pos * scale_factor), -8388608, 8388607).astype(np.int32)
    u32_pos = fixed.view(np.uint32).reshape(-1)
    pos_bytes = np.empty((u32_pos.size, 3), dtype=np.uint8)
    pos_bytes[:, 0] = u32_pos & 0xFF
    pos_bytes[:, 1] = (u32_pos >> 8) & 0xFF
    pos_bytes[:, 2] = (u32_pos >> 16) & 0xFF

    # 2) Alpha：uint8(round(opacity * 255))
    alpha_bytes = np.clip(np.rint(opacities * 255.0), 0, 255).astype(np.uint8)

    # 3) 颜色：SH DC -> SPZ uint8(sh_dc * (0.15 * 255) + 0.5 * 255)
    sh_dc = (colors_srgb - 0.5) / SH_C0
    color_bytes = np.clip(
        np.rint(sh_dc * (SPZ_COLOR_SCALE * 255.0) + (0.5 * 255.0)), 0, 255
    ).astype(np.uint8)

    # 4) 尺度：uint8((log(scale) + 10.0) * 16.0)
    log_scales = np.log(np.maximum(scales, 1e-8))
    scale_bytes = np.clip(np.rint((log_scales + 10.0) * 16.0), 0, 255).astype(np.uint8)

    # 5) 旋转：SPZ v2 存储归一化四元数的 (x, y, z)，若 w < 0 取反使其 w >= 0
    norms = np.linalg.norm(q_wxyz, axis=1, keepdims=True)
    q_norm = q_wxyz / np.maximum(norms, 1e-8)
    neg_mask = q_norm[:, 0:1] < 0
    q_pos_w = np.where(neg_mask, -q_norm, q_norm)
    q_xyz = q_pos_w[:, 1:4]
    rot_bytes = np.clip(np.rint(q_xyz * 127.5 + 127.5), 0, 255).astype(np.uint8)

    raw = (
        header
        + pos_bytes.tobytes()
        + alpha_bytes.tobytes()
        + color_bytes.tobytes()
        + scale_bytes.tobytes()
        + rot_bytes.tobytes()
    )
    return gzip.compress(raw, compresslevel=6)


def encode_ply(xyz, scales, quats_wxyz, colors_srgb, opacities, *, from_opencv_rdf: bool = True) -> bytes:
    """编码标准 binary_little_endian 3DGS ``.ply``（SH0）。"""
    import numpy as np

    n = int(xyz.shape[0])
    pos = np.asarray(xyz, dtype=np.float32).copy()
    q_wxyz = np.asarray(quats_wxyz, dtype=np.float32).copy()
    if from_opencv_rdf and n > 0:
        pos[:, 1] = -pos[:, 1]
        pos[:, 2] = -pos[:, 2]
        q_wxyz[:, 2] = -q_wxyz[:, 2]
        q_wxyz[:, 3] = -q_wxyz[:, 3]

    header = (
        "ply\n"
        "format binary_little_endian 1.0\n"
        f"element vertex {n}\n"
        "property float x\n"
        "property float y\n"
        "property float z\n"
        "property float f_dc_0\n"
        "property float f_dc_1\n"
        "property float f_dc_2\n"
        "property float opacity\n"
        "property float scale_0\n"
        "property float scale_1\n"
        "property float scale_2\n"
        "property float rot_0\n"
        "property float rot_1\n"
        "property float rot_2\n"
        "property float rot_3\n"
        "end_header\n"
    ).encode("ascii")
    if n == 0:
        return header

    sh_dc = (colors_srgb - 0.5) / SH_C0
    op_clipped = np.clip(opacities, 1e-5, 1.0 - 1e-5)
    opacity_logits = np.log(op_clipped / (1.0 - op_clipped)).astype(np.float32)[:, None]
    log_scales = np.log(np.maximum(scales, 1e-8)).astype(np.float32)
    table = np.concatenate(
        [pos.astype(np.float32), sh_dc.astype(np.float32), opacity_logits, log_scales, q_wxyz.astype(np.float32)],
        axis=1,
    )
    return header + np.ascontiguousarray(table, dtype="<f4").tobytes()


def _select_amp_dtype(torch, target_device, precision: str = "auto"):  # noqa: ANN001, ANN202
    """按显卡算力与精简策略选择低显存推理精度（优先 BF16/FP16 以适配 6–8 GB 本机显卡）。"""
    mode = str(precision or "auto").strip().lower()
    if mode == "fp32" or target_device.type != "cuda":
        return None, "fp32"
    if mode == "bf16":
        if torch.cuda.is_bf16_supported():
            return torch.bfloat16, "bf16"
        return torch.float16, "fp16"
    if mode == "fp16":
        return torch.float16, "fp16"
    major, _minor = torch.cuda.get_device_capability(target_device)
    if major >= 8 and torch.cuda.is_bf16_supported():
        return torch.bfloat16, "bf16"
    return torch.float16, "fp16"


def run_spatial3dgs(
    source_image,
    *,
    model_id: str = "ml-sharp",
    output_format: str = "spz",
    device: str | None = None,
    precision: str = "auto",
    report_step: Callable[[int, int], None] | None = None,
) -> dict[str, Any]:
    """执行单图前馈 3DGS 推理并输出紧凑 `.spz`（或 `.ply`）字节。

    支持 BF16/FP16 低显存半精度推理（权重直接半精度上卡，显存峰值显著下降），
    并在半精度出现数值退化时自动回退 FP32。
    """
    import contextlib
    import numpy as np
    import torch

    if not torch.cuda.is_available():
        raise RuntimeError("单图 3DGS 推理需要 CUDA GPU")

    fmt = "ply" if str(output_format).lower() == "ply" else "spz"
    rgb = source_image.convert("RGB")
    img_np = np.asarray(rgb, dtype=np.uint8)
    height, width = img_np.shape[:2]
    # 标准 35mm 等效视场角推算像素焦距（ml-sharp 默认无 EXIF 兜底逻辑）
    f_px = float(max(width, height)) * 0.85

    t0 = time.monotonic()
    weight_path, src_root = prepare_assets()
    src_dir = str((src_root / "src").resolve())
    added_path = False
    if src_dir not in sys.path:
        sys.path.insert(0, src_dir)
        added_path = True

    predictor = None
    try:
        from sharp.cli.predict import predict_image
        from sharp.models import PredictorParams, create_predictor
        from sharp.utils import color_space as cs_utils

        target_device = torch.device(device or "cuda")
        amp_dtype, active_precision = _select_amp_dtype(torch, target_device, precision=precision)
        state_dict = torch.load(weight_path, weights_only=True, map_location="cpu")
        predictor = create_predictor(PredictorParams())
        predictor.load_state_dict(state_dict)
        del state_dict
        predictor.eval()
        if amp_dtype is not None:
            predictor.to(device=target_device, dtype=amp_dtype)
        else:
            predictor.to(target_device)
        load_seconds = round(time.monotonic() - t0, 3)

        if callable(report_step):
            report_step(1, 2)

        def _forward_pass(use_dtype):  # noqa: ANN001, ANN202
            ctx = (
                torch.amp.autocast("cuda", dtype=use_dtype)
                if use_dtype is not None
                else contextlib.nullcontext()
            )
            with torch.inference_mode(), ctx:
                gaussians = predict_image(predictor, img_np, f_px, target_device)
                srgb_tensor = cs_utils.linearRGB2sRGB(gaussians.colors.flatten(0, 1).float())
                arrays = (
                    gaussians.mean_vectors.flatten(0, 1).detach().float().cpu().numpy(),
                    gaussians.singular_values.flatten(0, 1).detach().float().cpu().numpy(),
                    gaussians.quaternions.flatten(0, 1).detach().float().cpu().numpy(),
                    srgb_tensor.detach().cpu().numpy(),
                    gaussians.opacities.flatten(0, 1).detach().float().cpu().numpy(),
                )
                del gaussians, srgb_tensor
                return arrays

        xyz_np, scales_np, quats_np, colors_np, opac_np = _forward_pass(amp_dtype)
        xyz_p, scales_p, quats_p, colors_p, opac_p = prune_gaussians(
            xyz_np, scales_np, quats_np, colors_np, opac_np
        )
        # 若半精度出现数值溢出/空点，安全回退 FP32 再试一次，避免产空文件。
        if amp_dtype is not None and int(xyz_p.shape[0]) < 64:
            predictor.to(device=target_device, dtype=torch.float32)
            active_precision = "fp32"
            xyz_np, scales_np, quats_np, colors_np, opac_np = _forward_pass(None)
            xyz_p, scales_p, quats_p, colors_p, opac_p = prune_gaussians(
                xyz_np, scales_np, quats_np, colors_np, opac_np
            )

        if callable(report_step):
            report_step(2, 2)

        payload = (
            encode_ply(xyz_p, scales_p, quats_p, colors_p, opac_p)
            if fmt == "ply"
            else encode_spz_v2(xyz_p, scales_p, quats_p, colors_p, opac_p)
        )
        return {
            "data": payload,
            "ext": fmt,
            "splats": int(xyz_p.shape[0]),
            "model_id": model_id,
            "precision": active_precision,
            "load_seconds": load_seconds,
        }
    finally:
        if predictor is not None:
            del predictor
        if added_path and src_dir in sys.path:
            try:
                sys.path.remove(src_dir)
            except ValueError:
                pass
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

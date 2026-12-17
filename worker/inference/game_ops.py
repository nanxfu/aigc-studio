"""游戏素材与 UI 专用确定性算子及轻量后处理基础设施（M4 路线 A）。

定位与许可原则：
- **纯 CPU 确定性算子**：像素网格对齐（Pixel-Snap + 调色盘量化）、序列帧图集切片
  （Sprite Sheet + Atlas JSON）、四方连续无缝检测与修复（Seamless Check & Blend）、
  矢量 SVG 转换（``VTracer``），零显存占用且响应 < 100ms。
- **效果优先的轻量 GPU 算子（界面显式标识协议属性）**：
  - 透明抠图兼容 ``RMBG-2.0``（``briaai/RMBG-2.0``，非商用）与 ``BiRefNet``（``ZhengPeng7/BiRefNet``，MIT）；
  - PBR 材质拆解提供 ``diffusers`` 原生 ``MarigoldIntrinsicsPipeline`` + ``MarigoldNormalsPipeline`` 与 ``Ubisoft CHORD``（单步链式 SVBRDF 拆解，研究许可 / HF 受限仓库），输出同构四通道；
  - 无缝纹理生成使用临时上下文补丁 ``CircularPaddingPatch``，退出作用域自动恢复
    ``Conv2d.padding_mode``，绝不污染已缓存的推理管线。

顶层不直接 import ``PIL`` / ``torch`` / ``diffusers`` / ``vtracer``，便于离线按需测试。
"""

from __future__ import annotations

import io
import math
from pathlib import Path


class MissingDependencyError(RuntimeError):
    """可选后处理依赖缺失时抛出的显式错误（携带安装提示）。"""


class CircularPaddingPatch:
    """推理期临时把 PyTorch 模块里的 ``Conv2d`` 切为 ``padding_mode='circular'``。

    专为 SDXL 等卷积型底座生成四方连续（Seamless）游戏地面/墙面材质设计；
    退出 ``with`` 上下文时无条件恢复原始 ``padding_mode``，避免污染共享缓存底座。
    """

    def __init__(self, *modules) -> None:  # noqa: ANN002
        self._modules = [m for m in modules if m is not None]
        self._saved: list[tuple[object, str]] = []

    def __enter__(self) -> "CircularPaddingPatch":
        import torch.nn as nn

        self._saved.clear()
        for root in self._modules:
            for mod in root.modules():
                if isinstance(mod, nn.Conv2d) and getattr(mod, "padding_mode", "zeros") != "circular":
                    self._saved.append((mod, mod.padding_mode))
                    mod.padding_mode = "circular"
        return self

    def __exit__(self, exc_type, exc, tb) -> None:  # noqa: ANN001
        for mod, original_mode in self._saved:
            setattr(mod, "padding_mode", original_mode)
        self._saved.clear()


def pixel_snap_and_quantize(
    img,
    target_width: int,
    target_height: int,
    *,
    colors: int = 16,
    scale_back: int = 1,
    alpha_threshold: int = 128,
):
    """消除 AI 像素画抗锯齿与半像素偏移：网格最近邻对齐 + 调色盘量化。

    - 严格保留 Alpha 通道并在降采样后做二值化硬边缘处理（像素风不需要半透明灰边）；
    - ``scale_back > 1`` 时按整数倍最近邻放大，方便桌面端高清预览且不破坏像素格。
    """
    from PIL import Image

    if not (1 <= target_width <= 1024 and 1 <= target_height <= 1024):
        raise ValueError(f"像素目标尺寸必须在 1..1024 之间，收到 {target_width}x{target_height}")
    if not (2 <= colors <= 256):
        raise ValueError(f"调色盘颜色数必须在 2..256 之间，收到 {colors}")
    if not (1 <= scale_back <= 16):
        raise ValueError(f"整数放大倍数必须在 1..16 之间，收到 {scale_back}")

    rgba = img.convert("RGBA")
    snapped = rgba.resize((target_width, target_height), Image.Resampling.NEAREST)

    r, g, b, a = snapped.split()
    alpha_clean = a.point(lambda v: 255 if v >= alpha_threshold else 0)

    rgb = Image.merge("RGB", (r, g, b))
    quantized_rgb = rgb.quantize(colors=colors, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE).convert("RGB")
    qr, qg, qb = quantized_rgb.split()
    out = Image.merge("RGBA", (qr, qg, qb, alpha_clean))

    if scale_back > 1:
        out = out.resize(
            (target_width * scale_back, target_height * scale_back),
            Image.Resampling.NEAREST,
        )
    return out


def slice_sprite_sheet(
    img,
    *,
    rows: int | None = None,
    cols: int | None = None,
    frame_width: int | None = None,
    frame_height: int | None = None,
    trim_alpha: bool = True,
    prefix: str = "frame",
) -> tuple[list[tuple[str, object]], dict]:
    """将序列帧大图按行列或固定格尺寸切片，并生成通用游戏引擎 ``atlas`` 元数据。"""
    rgba = img.convert("RGBA")
    sheet_w, sheet_h = rgba.size

    if rows is not None and cols is not None:
        if rows <= 0 or cols <= 0:
            raise ValueError("rows 与 cols 必须为正整数")
        fw = sheet_w // cols
        fh = sheet_h // rows
        grid_rows, grid_cols = rows, cols
    elif frame_width is not None and frame_height is not None:
        if frame_width <= 0 or frame_height <= 0:
            raise ValueError("frame_width 与 frame_height 必须为正整数")
        fw, fh = frame_width, frame_height
        grid_cols = max(1, sheet_w // fw)
        grid_rows = max(1, sheet_h // fh)
    else:
        raise ValueError("必须成对提供 (rows, cols) 或 (frame_width, frame_height)")

    if fw <= 0 or fh <= 0:
        raise ValueError(f"单帧尺寸无效：{fw}x{fh}（原图 {sheet_w}x{sheet_h}）")

    frames_out: list[tuple[str, object]] = []
    atlas_frames: dict[str, dict] = {}
    index = 0

    for r_idx in range(grid_rows):
        for c_idx in range(grid_cols):
            x0 = c_idx * fw
            y0 = r_idx * fh
            x1 = x0 + fw
            y1 = y0 + fh
            if x1 > sheet_w or y1 > sheet_h:
                continue

            tile = rgba.crop((x0, y0, x1, y1))
            trimmed = False
            src_box = {"x": 0, "y": 0, "w": fw, "h": fh}

            if trim_alpha:
                bbox = tile.getbbox()
                if bbox is None:
                    # 完全透明的空占位格跳过导出
                    continue
                if bbox != (0, 0, fw, fh):
                    trimmed = True
                    tile = tile.crop(bbox)
                    src_box = {
                        "x": bbox[0],
                        "y": bbox[1],
                        "w": bbox[2] - bbox[0],
                        "h": bbox[3] - bbox[1],
                    }

            name = f"{prefix}_{index:03d}.png"
            index += 1
            frames_out.append((name, tile))
            atlas_frames[name] = {
                "frame": {"x": x0 + src_box["x"], "y": y0 + src_box["y"], "w": src_box["w"], "h": src_box["h"]},
                "trimmed": trimmed,
                "spriteSourceSize": src_box,
                "sourceSize": {"w": fw, "h": fh},
                "pivot": {"x": 0.5, "y": 0.5},
            }

    atlas = {
        "meta": {
            "app": "aigc-studio",
            "format": "RGBA8888",
            "size": {"w": sheet_w, "h": sheet_h},
            "frameSize": {"w": fw, "h": fh},
            "count": len(frames_out),
        },
        "frames": atlas_frames,
    }
    return frames_out, atlas


def analyze_seamless_tile(img, *, threshold: float = 12.0) -> dict:
    """量化评估图像四边平铺接缝误差（左右边 / 上下边 RGB 平均绝对差 MAE）。"""
    w, h = img.size
    if w < 2 or h < 2:
        raise ValueError("图像尺寸至少为 2x2")

    try:
        import numpy as np
    except ImportError:
        np = None

    if np is not None:
        # 先裁取四条 1px 边界再转 RGB，避免对整张 2K/4K RGBA 图做全量通道转换
        left_col = np.asarray(img.crop((0, 0, 1, h)).convert("RGB"), dtype=np.int16)
        right_col = np.asarray(img.crop((w - 1, 0, w, h)).convert("RGB"), dtype=np.int16)
        top_row = np.asarray(img.crop((0, 0, w, 1)).convert("RGB"), dtype=np.int16)
        bot_row = np.asarray(img.crop((0, h - 1, w, h)).convert("RGB"), dtype=np.int16)
        h_mae = float(np.abs(left_col - right_col).mean())
        v_mae = float(np.abs(top_row - bot_row).mean())
    else:
        rgb = img.convert("RGB")
        px = rgb.load()
        assert px is not None
        h_diff = 0.0
        for y in range(h):
            l_r, l_g, l_b = px[0, y]
            r_r, r_g, r_b = px[w - 1, y]
            h_diff += abs(l_r - r_r) + abs(l_g - r_g) + abs(l_b - r_b)
        h_mae = h_diff / (h * 3)

        v_diff = 0.0
        for x in range(w):
            t_r, t_g, t_b = px[x, 0]
            b_r, b_g, b_b = px[x, h - 1]
            v_diff += abs(t_r - b_r) + abs(t_g - b_g) + abs(t_b - b_b)
        v_mae = v_diff / (w * 3)

    max_mae = max(h_mae, v_mae)
    return {
        "horizontalSeamMae": round(h_mae, 3),
        "verticalSeamMae": round(v_mae, 3),
        "maxSeamMae": round(max_mae, 3),
        "isSeamless": max_mae <= threshold,
        "threshold": threshold,
    }


def make_tile_preview_2x2(img, *, max_side: int = 1024):
    """生成 2×2 平铺预览图，供桌面端舞台直观校验接缝。"""
    from PIL import Image

    rgb = img.convert("RGBA")
    w, h = rgb.size
    canvas = Image.new("RGBA", (w * 2, h * 2))
    canvas.paste(rgb, (0, 0))
    canvas.paste(rgb, (w, 0))
    canvas.paste(rgb, (0, h))
    canvas.paste(rgb, (w, h))
    if max(canvas.size) > max_side:
        canvas.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)
    return canvas


def blend_seamless_edges(img, *, border_ratio: float = 0.1):
    """纯 CPU 兜底：通过半格平移 + 余弦交叉渐隐消除显式接缝（优先 NumPy 向量化）。"""
    from PIL import Image

    if not (0.02 <= border_ratio <= 0.45):
        raise ValueError("border_ratio 必须在 0.02..0.45 之间")

    rgba = img.convert("RGBA")
    w, h = rgba.size
    half_x, half_y = w // 2, h // 2
    band_x = max(2, int(w * border_ratio))
    band_y = max(2, int(h * border_ratio))

    try:
        import numpy as np
    except ImportError:
        np = None

    if np is not None:
        # 零拷贝 uint8 视图 + 仅对中心十字带（weight > 0）做局部 float32 融合，省去整图 64MB×N 内存分配
        arr_u8 = np.asarray(rgba)
        cy = h - half_y
        cx = w - half_x
        out = np.roll(arr_u8, shift=(cy, cx), axis=(0, 1))

        dy = np.abs(np.arange(h, dtype=np.float32) - cy)
        wy_1d = np.where(
            dy < band_y,
            0.5 * (1.0 + np.cos(np.pi * np.minimum(1.0, dy / band_y))),
            0.0,
        ).astype(np.float32)
        dx = np.abs(np.arange(w, dtype=np.float32) - cx)
        wx_1d = np.where(
            dx < band_x,
            0.5 * (1.0 + np.cos(np.pi * np.minimum(1.0, dx / band_x))),
            0.0,
        ).astype(np.float32)

        y0 = max(0, cy - band_y + 1)
        y1 = min(h, cy + band_y)
        x0 = max(0, cx - band_x + 1)
        x1 = min(w, cx + band_x)

        # 1) 水平十字带 [y0:y1, :]（覆盖中心交叉区，取 max(wy, wx)）
        if y1 > y0:
            w_h = np.maximum(wy_1d[y0:y1, None], wx_1d[None, :])[..., None]
            src_h = arr_u8[y0:y1].astype(np.float32)
            dst_h = out[y0:y1].astype(np.float32)
            out[y0:y1] = np.rint(dst_h + (src_h - dst_h) * w_h).clip(0, 255).astype(np.uint8)

        # 2) 垂直十字带上下两段（排除已处理的 [y0:y1]，此时 wy == 0，权重仅为 wx）
        if x1 > x0:
            w_v = wx_1d[None, x0:x1, None]
            if y0 > 0:
                src_top = arr_u8[:y0, x0:x1].astype(np.float32)
                dst_top = out[:y0, x0:x1].astype(np.float32)
                out[:y0, x0:x1] = np.rint(dst_top + (src_top - dst_top) * w_v).clip(0, 255).astype(np.uint8)
            if y1 < h:
                src_bot = arr_u8[y1:, x0:x1].astype(np.float32)
                dst_bot = out[y1:, x0:x1].astype(np.float32)
                out[y1:, x0:x1] = np.rint(dst_bot + (src_bot - dst_bot) * w_v).clip(0, 255).astype(np.uint8)

        return Image.fromarray(out, mode="RGBA")

    # 无 NumPy 环境兜底：纯 PIL 实现
    rolled = Image.new("RGBA", (w, h))
    rolled.paste(rgba.crop((half_x, half_y, w, h)), (0, 0))
    rolled.paste(rgba.crop((0, half_y, half_x, h)), (w - half_x, 0))
    rolled.paste(rgba.crop((half_x, 0, w, half_y)), (0, h - half_y))
    rolled.paste(rgba.crop((0, 0, half_x, half_y)), (w - half_x, h - half_y))

    from typing import Any, cast

    src = cast(Any, rgba.load())
    dst = cast(Any, rolled.load())
    assert src is not None and dst is not None

    for y in range(h):
        dy = abs(y - (h - half_y))
        wy = 0.5 * (1.0 + math.cos(math.pi * min(1.0, dy / band_y))) if dy < band_y else 0.0
        for x in range(w):
            dx = abs(x - (w - half_x))
            wx = 0.5 * (1.0 + math.cos(math.pi * min(1.0, dx / band_x))) if dx < band_x else 0.0
            weight = max(wx, wy)
            if weight > 0.0:
                sr, sg, sb, sa = src[x, y]
                dr, dg, db, da = dst[x, y]
                dst[x, y] = (
                    int(round(dr * (1.0 - weight) + sr * weight)),
                    int(round(dg * (1.0 - weight) + sg * weight)),
                    int(round(db * (1.0 - weight) + sb * weight)),
                    int(round(da * (1.0 - weight) + sa * weight)),
                )
    return rolled


def vectorize_to_svg(
    image_input,
    *,
    colormode: str = "color",
    hierarchical: str = "stacked",
    mode: str = "spline",
    color_precision: int = 6,
    filter_speckle: int = 4,
) -> str:
    """将栅格图标/UI PNG 矢量化为 SVG 字符串（基于 Rust ``vtracer``，纯 CPU）。"""
    try:
        import vtracer
    except ImportError as exc:
        raise MissingDependencyError(
            "缺少矢量转换依赖 vtracer，请执行 `pip install vtracer` 后重试"
        ) from exc

    from PIL import Image

    if isinstance(image_input, (str, Path)):
        img = Image.open(image_input).convert("RGBA")
    elif isinstance(image_input, bytes):
        img = Image.open(io.BytesIO(image_input)).convert("RGBA")
    else:
        img = image_input.convert("RGBA")

    buf = io.BytesIO()
    img.save(buf, format="PNG")
    svg_str = vtracer.convert_raw_image_to_svg(
        buf.getvalue(),
        img_format="png",
        colormode=colormode,
        hierarchical=hierarchical,
        mode=mode,
        color_precision=int(color_precision),
        filter_speckle=int(filter_speckle),
    )
    return svg_str


def _normalize_array_to_pil(value):  # noqa: ANN001, ANN202
    """把 diffusers / numpy 原始张量规整成 uint8 PIL.Image（兜底可视化路径）。"""
    if hasattr(value, "save"):
        return value
    import numpy as np
    from PIL import Image

    arr = np.asarray(value)
    while arr.ndim > 3 and arr.shape[0] == 1:
        arr = arr[0]
    if arr.ndim == 3 and arr.shape[0] in (1, 3, 4) and arr.shape[-1] not in (1, 3, 4):
        arr = np.transpose(arr, (1, 2, 0))
    if np.issubdtype(arr.dtype, np.floating):
        arr = np.clip(arr * 255.0, 0, 255).round().astype(np.uint8)
    else:
        arr = np.clip(arr, 0, 255).astype(np.uint8)
    if arr.ndim == 3 and arr.shape[-1] == 1:
        arr = arr[:, :, 0]
    if arr.ndim == 2:
        return Image.fromarray(arr, mode="L").convert("RGB")
    if arr.ndim == 3 and arr.shape[-1] == 4:
        return Image.fromarray(arr, mode="RGBA")
    return Image.fromarray(arr, mode="RGB")


def run_birefnet_cutout(
    img,
    *,
    repo_id: str = "ZhengPeng7/BiRefNet",
    device: str | None = None,
    input_size: tuple[int, int] = (1024, 1024),
):
    """使用 ``BiRefNet`` / ``RMBG-2.0`` 提取高精度透明前景，返回带 Alpha 的 RGBA PIL.Image。"""
    import torch
    from PIL import Image
    from torchvision import transforms
    from transformers import AutoModelForImageSegmentation

    target_device = device or ("cuda" if torch.cuda.is_available() else "cpu")
    model = AutoModelForImageSegmentation.from_pretrained(repo_id, trust_remote_code=True)
    try:
        model.to(target_device).eval()
        first_param = next(model.parameters(), None)
        model_dtype = getattr(first_param, "dtype", None) or torch.float32

        rgb = img.convert("RGB")
        orig_size = rgb.size
        transform = transforms.Compose(
            [
                transforms.Resize(input_size),
                transforms.ToTensor(),
                transforms.Normalize([0.485, 0.456, 0.406], [0.229, 0.224, 0.225]),
            ]
        )
        # ZhengPeng7/BiRefNet 官方权重以 fp16 存档：输入张量必须对齐模型权重 dtype，
        # 推理完再转回 fp32 给 ToPILImage，避免 Input (float) 与 bias (Half) 冲突。
        tensor = transform(rgb).unsqueeze(0).to(device=target_device, dtype=model_dtype)

        with torch.no_grad():
            preds = model(tensor)[-1].sigmoid().float().cpu()

        mask = transforms.ToPILImage()(preds[0].squeeze()).resize(orig_size, Image.Resampling.BILINEAR)
        out = rgb.copy()
        out.putalpha(mask)
        return out
    finally:
        del model
        if target_device.startswith("cuda") and torch.cuda.is_available():
            torch.cuda.empty_cache()


def run_marigold_pbr(
    img,
    *,
    intrinsics_repo: str = "prs-eth/marigold-iid-appearance-v1-1",
    normals_repo: str = "prs-eth/marigold-normals-v1-1",
    steps: int = 4,
    include_normals: bool = True,
    device: str | None = None,
) -> dict[str, object]:
    """使用 ``diffusers`` 原生 Marigold 管线拆解 PBR 材质通道。

    返回字典包含：``albedo``、``roughness``、``metallic`` 及可选 ``normal``（均为 PIL.Image）。
    """
    import torch
    from diffusers import MarigoldIntrinsicsPipeline, MarigoldNormalsPipeline

    target_device = device or ("cuda" if torch.cuda.is_available() else "cpu")
    dtype = torch.float16 if target_device.startswith("cuda") else torch.float32
    rgb = img.convert("RGB")

    iid_pipe = MarigoldIntrinsicsPipeline.from_pretrained(
        intrinsics_repo,
        variant="fp16" if dtype == torch.float16 else None,
        torch_dtype=dtype,
    ).to(target_device)
    try:
        iid_out = iid_pipe(rgb, num_inference_steps=steps)
        image_processor = getattr(iid_pipe, "image_processor", None)
        visualize_fn = getattr(image_processor, "visualize_intrinsics", None)
        target_props = getattr(iid_pipe, "target_properties", None)
        if callable(visualize_fn) and target_props is not None:
            vis = visualize_fn(iid_out.prediction, target_props)[0]
            result: dict[str, object] = {
                "albedo": _normalize_array_to_pil(vis["albedo"]),
                "roughness": _normalize_array_to_pil(vis["roughness"]),
                "metallic": _normalize_array_to_pil(
                    vis.get("metallic") if vis.get("metallic") is not None else vis["metallicity"]
                ),
            }
        else:
            preds = iid_out.prediction
            if hasattr(preds, "ndim") and preds.ndim == 5 and preds.shape[0] == 1:
                preds = preds[0]
            result = {
                "albedo": _normalize_array_to_pil(preds[0]),
                "roughness": _normalize_array_to_pil(preds[1]),
                "metallic": _normalize_array_to_pil(preds[2]),
            }
    finally:
        del iid_pipe
        if target_device.startswith("cuda") and torch.cuda.is_available():
            torch.cuda.empty_cache()

    if include_normals:
        norm_pipe = MarigoldNormalsPipeline.from_pretrained(
            normals_repo,
            variant="fp16" if dtype == torch.float16 else None,
            torch_dtype=dtype,
        ).to(target_device)
        try:
            norm_out = norm_pipe(rgb, num_inference_steps=steps)
            result["normal"] = norm_pipe.image_processor.visualize_normals(norm_out.prediction)[0]
        finally:
            del norm_pipe
            if target_device.startswith("cuda") and torch.cuda.is_available():
                torch.cuda.empty_cache()

    return result


CHORD_ARCHIVE_URL = "https://github.com/ubisoft/ubisoft-laforge-chord/archive/refs/heads/main.tar.gz"
CHORD_SD21_CONFIG_REPO = "sd2-community/stable-diffusion-2-1-base"
CHORD_WEIGHT_FILENAME = "chord_v1.safetensors"
DA3_ARCHIVE_URL = "https://github.com/ByteDance-Seed/Depth-Anything-3/archive/refs/heads/main.tar.gz"
MOGE_ARCHIVE_URL = "https://github.com/microsoft/MoGe/archive/refs/heads/main.tar.gz"


def _runtime_cache_root(folder_name: str) -> Path:
    """返回运行期按需拉取源码的缓存根目录（位于仓库外，保持许可隔离）。"""
    import os

    hf_home = (os.environ.get("HF_HOME") or "").strip()
    if hf_home:
        return Path(hf_home) / folder_name
    hf_hub_cache = (os.environ.get("HF_HUB_CACHE") or "").strip()
    if hf_hub_cache:
        return Path(hf_hub_cache).parent / folder_name
    return Path.home() / ".cache" / "huggingface" / folder_name


def _chord_cache_root() -> Path:
    """返回 Ubisoft CHORD 源码与配置的运行期缓存根目录（位于仓库外，不混入 MIT 源码）。"""
    return _runtime_cache_root("ubisoft-laforge-chord-src")


def _normalize_pip_spec(spec: str, *, has_git: bool) -> str:
    """无 git 环境时把 GitHub git+https 依赖转为源码归档 URL，避免报找不到 git。"""
    if not has_git and spec.startswith("git+https://github.com/"):
        body = spec[len("git+https://github.com/"):]
        if "@" in body:
            repo_part, rev = body.split("@", 1)
            repo_part = repo_part[:-4] if repo_part.endswith(".git") else repo_part
            if repo_part and rev:
                return f"https://github.com/{repo_part}/archive/{rev}.tar.gz"
    return spec


def _ensure_pip_packages(requirements: list[tuple[str, str]], *, purpose: str) -> None:
    """按需确保轻量运行期依赖可导入；缺失时仅补装未安装项。

    容器镜像已经把工坊依赖预装到 ``requirements-gpu-workshop.txt``，这里通常只做
    一次 ``importlib.metadata`` 探测就返回。Kaggle/Colab 没有镜像构建期，仍保留
    在线补装作为兜底；``AIGC_WORKSHOP_AUTO_INSTALL=off`` 可强制关闭（固定容器）。
    """
    import importlib
    import importlib.util
    import os
    import shutil
    import subprocess
    import sys

    missing = []
    for import_name, pip_spec in requirements:
        try:
            importlib.import_module(import_name)
        except ImportError:
            missing.append((import_name, pip_spec))
    if not missing:
        return
    if str(os.environ.get("AIGC_WORKSHOP_AUTO_INSTALL") or "").strip().lower() in (
        "0",
        "off",
        "false",
        "no",
    ):
        specs = " ".join(spec for _, spec in missing)
        raise MissingDependencyError(
            f"{purpose} 需要依赖 {specs}；当前已禁用运行期自动安装"
            "（AIGC_WORKSHOP_AUTO_INSTALL=off），请在镜像中预装后重试"
        )
    has_git = shutil.which("git") is not None
    specs_to_install = [_normalize_pip_spec(spec, has_git=has_git) for _, spec in missing]
    try:
        uv_bin = (os.environ.get("AIGC_STUDIO_UV_PATH") or "").strip() or shutil.which("uv")
        if uv_bin:
            cmd = [uv_bin, "pip", "install", "--python", sys.executable, "--system", "-q", *specs_to_install]
        elif importlib.util.find_spec("pip") is not None:
            cmd = [sys.executable, "-m", "pip", "install", "-q", "--progress-bar", "off", *specs_to_install]
        else:
            raise RuntimeError("当前 Python 环境既没有 pip，也未找到 uv")
        subprocess.check_call(cmd)
        for import_name, _ in missing:
            importlib.import_module(import_name)
    except Exception as exc:  # noqa: BLE001 - 统一转成缺失依赖可读提示
        specs = " ".join(specs_to_install)
        raise MissingDependencyError(
            f"{purpose} 需要依赖 {specs}（自动安装失败：{type(exc).__name__}: {exc}）；"
            f"请执行 `pip install {specs}` 后重试"
        ) from exc


def _ensure_omegaconf() -> None:
    """按需确保 omegaconf 可导入；Kaggle/容器镜像未预装时在线补装。"""
    _ensure_pip_packages([("omegaconf", "omegaconf")], purpose="Ubisoft CHORD")


def _ensure_archive_repo(
    cache_dir: Path,
    *,
    archive_url: str,
    markers: tuple[str, ...],
    label: str,
    sha256: str | None = None,
) -> Path:
    """下载并原子解压 GitHub 源码归档到缓存目录，避免重装镜像与许可污染。"""
    import shutil
    import tarfile
    import tempfile
    import urllib.request

    if all((cache_dir / marker).is_file() for marker in markers):
        return cache_dir

    cache_dir.parent.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=f"{cache_dir.name}.tmp-", dir=str(cache_dir.parent)))
    try:
        with urllib.request.urlopen(archive_url, timeout=60) as resp:
            archive_bytes = resp.read()
        if sha256:
            import hashlib
            if hashlib.sha256(archive_bytes).hexdigest() != sha256:
                raise RuntimeError(f"{label} 源码 SHA-256 校验失败")
        with tarfile.open(fileobj=io.BytesIO(archive_bytes), mode="r:gz") as tf:
            resolved_staging = staging.resolve()
            for member in tf.getmembers():
                parts = Path(member.name).parts
                if len(parts) <= 1:
                    continue
                rel = Path(*parts[1:])
                dest = (resolved_staging / rel).resolve()
                if not dest.is_relative_to(resolved_staging):
                    raise ValueError(f"非法的归档路径：{member.name}")
                if member.isdir():
                    dest.mkdir(parents=True, exist_ok=True)
                elif member.isfile():
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    src = tf.extractfile(member)
                    if src is None:
                        continue
                    with src, open(dest, "wb") as out_f:
                        shutil.copyfileobj(src, out_f)
        if not all((staging / marker).is_file() for marker in markers):
            raise RuntimeError(f"{label} 源码归档缺少必要文件：{', '.join(markers)}")
        if cache_dir.exists():
            shutil.rmtree(cache_dir, ignore_errors=True)
        staging.replace(cache_dir)
        return cache_dir
    except Exception:
        shutil.rmtree(staging, ignore_errors=True)
        raise


def ensure_chord_repo(
    cache_dir: Path | str | None = None,
    *,
    archive_url: str = CHORD_ARCHIVE_URL,
) -> Path:
    """运行期按需拉取 Ubisoft CHORD 官方推理代码到工作区外缓存目录。"""
    target = Path(cache_dir) if cache_dir is not None else _chord_cache_root()
    return _ensure_archive_repo(
        target,
        archive_url=archive_url,
        markers=("chord/__init__.py", "config/chord.yaml"),
        label="Ubisoft CHORD",
    )


def run_chord_pbr(
    img,
    *,
    repo_id: str = "ubisoft/ubisoft-laforge-chord",
    sd21_config_repo: str = CHORD_SD21_CONFIG_REPO,
    device: str | None = None,
    code_dir: Path | str | None = None,
) -> dict[str, object]:
    """使用 ``Ubisoft CHORD`` 拆解 SVBRDF 4 通道（albedo / normal / roughness / metallic）。

    设计要点：
    1. 权重 ``chord_v1.safetensors`` 从受限仓库（需 HF Token 并同意协议）拉取；
    2. 官方源码硬编码的 ``RedbeardNZ/stable-diffusion-2-1-base`` 已失效（401），这里先通过
       ``snapshot_download`` 仅拉取公开镜像 ``sd2-community/stable-diffusion-2-1-base`` 的
       网络结构配置与分词器（< 2MB，不下载 SD2.1 大权重）再经 ``hf_key`` 注入本地目录；
    3. 规避 ``chord.io`` 对 ``imageio`` 的多余依赖，直接用 ``numpy`` / ``PIL`` / ``safetensors`` 完成张量与图像转换。
    """
    import gc
    import os
    import sys

    import numpy as np
    import safetensors
    import torch
    from hub_download import hub_file_download, hub_snapshot_download
    from safetensors.torch import load_file
    from torchvision.transforms import v2

    _ensure_omegaconf()
    from omegaconf import OmegaConf

    chord_root = Path(code_dir) if code_dir is not None else ensure_chord_repo()
    chord_root_str = str(chord_root)
    added_to_path = chord_root_str not in sys.path
    if added_to_path:
        sys.path.insert(0, chord_root_str)

    target_device = device or ("cuda" if torch.cuda.is_available() else "cpu")
    token = (os.environ.get("HF_TOKEN") or os.environ.get("HUGGING_FACE_HUB_TOKEN") or "").strip() or None
    hf_repo = "Ubisoft/ubisoft-laforge-chord" if str(repo_id).lower() == "ubisoft/ubisoft-laforge-chord" else repo_id

    model = None
    state_dict = None
    x = None
    output = None
    try:
        from chord import ChordModel

        ckpt_path = hub_file_download(hf_repo, CHORD_WEIGHT_FILENAME, token=token)
        sd21_dir = hub_snapshot_download(
            sd21_config_repo,
            allow_patterns=[
                "unet/config.json",
                "vae/config.json",
                "text_encoder/config.json",
                "tokenizer/*",
                "scheduler/scheduler_config.json",
            ],
        )

        config = OmegaConf.load(str(chord_root / "config" / "chord.yaml"))
        config.model.stable_diffusion.hf_key = str(sd21_dir)
        use_cuda = target_device.startswith("cuda") and torch.cuda.is_available()
        if not use_cuda:
            config.model.stable_diffusion.fp16 = False
            compute_dtype = torch.float32
        else:
            config.model.stable_diffusion.fp16 = True
            major, _minor = torch.cuda.get_device_capability(target_device)
            # Turing (SM 7.5, e.g. T4) 无原生 bf16 Tensor Core：改用 float16 提速并对齐 autocast。
            compute_dtype = torch.bfloat16 if major >= 8 else torch.float16

        model = ChordModel(config)
        model.to(device=target_device, dtype=compute_dtype)
        inner = getattr(model, "model", None)
        if inner is not None:
            inner.dtype = compute_dtype
            inner.device = torch.device(target_device)
            sd = getattr(inner, "sd", None)
            if sd is not None:
                sd.dtype = compute_dtype
                sd.device = torch.device(target_device)

        safe_open = getattr(safetensors, "safe_open", None)
        if callable(safe_open) and hasattr(model, "named_parameters"):
            # 流式逐张量拷贝，避免 9.4GB 权重整包常驻 CPU 内存；
            # 同时兼容 transformers 5.x 将 CLIPTextModel.text_model 扁平化后的键名变化，并保留非持久化缓冲区。
            model_tensors = dict(model.named_parameters())
            model_tensors.update(dict(model.named_buffers()))
            non_persistent = set()
            for mod in model.modules():
                non_persistent.update(getattr(mod, "_non_persistent_buffers_set", ()) or ())
            with safe_open(ckpt_path, framework="pt", device="cpu") as f:
                ckpt_keys = list(f.keys())
                resolved: list[tuple[str, object]] = []
                unexpected: list[str] = []
                matched_targets: set[str] = set()
                for ckpt_key in ckpt_keys:
                    target_key = ckpt_key
                    if target_key not in model_tensors and ckpt_key.startswith("model.sd.text_encoder.text_model."):
                        alt_key = "model.sd.text_encoder." + ckpt_key[len("model.sd.text_encoder.text_model."):]
                        if alt_key in model_tensors:
                            target_key = alt_key
                    if target_key in model_tensors:
                        resolved.append((ckpt_key, model_tensors[target_key]))
                        matched_targets.add(target_key)
                    else:
                        unexpected.append(ckpt_key)
                missing = [
                    k
                    for k in model_tensors
                    if k not in matched_targets and k.rsplit(".", 1)[-1] not in non_persistent
                ]
                if missing or unexpected:
                    raise RuntimeError(
                        f"CHORD 权重键不匹配（missing={len(missing)}, unexpected={len(unexpected)}）"
                    )
                with torch.no_grad():
                    from typing import Any, cast

                    for ckpt_key, target_tensor in resolved:
                        t_ref = cast(Any, target_tensor)
                        src_tensor = f.get_tensor(ckpt_key)
                        t_ref.copy_(src_tensor.to(device=t_ref.device, dtype=t_ref.dtype))
                        del src_tensor
        else:
            state_dict = load_file(ckpt_path, device="cpu")
            model.load_state_dict(state_dict)
            del state_dict
            state_dict = None
        gc.collect()
        model.eval()

        rgb = img.convert("RGB")
        arr = np.asarray(rgb, dtype=np.float32) / 255.0
        img_tensor = torch.from_numpy(arr).permute(2, 0, 1).to(target_device)
        ori_h, ori_w = img_tensor.shape[-2:]
        x = v2.Resize(size=(1024, 1024), antialias=True)(img_tensor).unsqueeze(0)

        with torch.no_grad():
            if use_cuda:
                with torch.autocast(device_type="cuda", dtype=compute_dtype):
                    output = model(x)
            else:
                output = model(x)

        resizer = v2.Resize(size=(ori_h, ori_w), antialias=True)
        channel_map = (
            ("albedo", "basecolor"),
            ("normal", "normal"),
            ("roughness", "roughness"),
            ("metallic", "metalness"),
        )
        result: dict[str, object] = {}
        for out_key, chord_key in channel_map:
            tensor = output.get(chord_key)
            if tensor is None:
                raise RuntimeError(f"Ubisoft CHORD 输出缺少 {chord_key} 通道")
            if tensor.dim() == 3:
                tensor = tensor.unsqueeze(1)
            resized = resizer(tensor).clamp(0.0, 1.0)
            result[out_key] = _normalize_array_to_pil(resized[0].detach().float().cpu().numpy()).convert("RGB")
        return result
    finally:
        del output, x, state_dict, model
        if added_to_path and chord_root_str in sys.path:
            try:
                sys.path.remove(chord_root_str)
            except ValueError:
                pass
        gc.collect()
        if target_device.startswith("cuda") and torch.cuda.is_available():
            torch.cuda.empty_cache()


def _normalize_depth_array(value):  # noqa: ANN001, ANN202
    """把任意深度网络输出压成 ``[0,1]``（0=近，1=远）的二维数组。"""
    import numpy as np

    arr = np.asarray(value, dtype=np.float32)
    while arr.ndim > 2 and arr.shape[0] == 1:
        arr = arr[0]
    if arr.ndim == 3:
        # 少数导出返回 [H,W,1]；多通道时优先取第一通道，避免把 RGB 误当深度。
        if arr.shape[-1] == 1:
            arr = arr[..., 0]
        elif arr.shape[0] == 1:
            arr = arr[0]
        else:
            arr = arr[..., 0]
    if arr.ndim != 2:
        raise RuntimeError(f"深度模型输出维度异常：{arr.shape}")
    finite = np.isfinite(arr)
    if not finite.any():
        raise RuntimeError("深度模型输出没有有效数值")
    valid = arr[finite]
    low, high = np.percentile(valid, [2.0, 98.0])
    if not np.isfinite(low) or not np.isfinite(high) or high - low < 1e-6:
        return np.zeros_like(arr, dtype=np.float32)
    # 无效像素（NaN / inf）按最近值填零：下游法线与通道编码不能把 NaN 传到 uint8。
    normalized = np.nan_to_num((arr - low) / (high - low), nan=0.0, posinf=1.0, neginf=0.0)
    return np.clip(normalized, 0.0, 1.0).astype(np.float32)


def depth_to_normal(depth, *, strength: float = 2.4):  # noqa: ANN001, ANN202
    """由归一化深度生成可复用的 OpenGL 风格表面法线（RGB PIL）。"""
    import numpy as np
    from PIL import Image

    field = np.asarray(depth, dtype=np.float32)
    if field.ndim != 2:
        raise ValueError("depth 必须是二维数组")
    # 先做一次 3×3 均值，削弱单像素噪声导致的彩色法线毛刺。
    padded = np.pad(field, 1, mode="edge")
    smooth = (
        padded[:-2, :-2] + 2 * padded[:-2, 1:-1] + padded[:-2, 2:]
        + 2 * padded[1:-1, :-2] + 4 * padded[1:-1, 1:-1] + 2 * padded[1:-1, 2:]
        + padded[2:, :-2] + 2 * padded[2:, 1:-1] + padded[2:, 2:]
    ) / 16.0
    dz_dx = np.gradient(smooth, axis=1) * strength
    dz_dy = np.gradient(smooth, axis=0) * strength
    nx = dz_dx
    ny = -dz_dy
    nz = np.ones_like(smooth)
    length = np.sqrt(nx * nx + ny * ny + nz * nz)
    normal = np.stack((nx / length, ny / length, nz / length), axis=-1)
    rgb = np.clip((normal * 0.5 + 0.5) * 255.0, 0, 255).astype(np.uint8)
    return Image.fromarray(rgb, mode="RGB")


def _depth_estimate_via_pipeline(rgb, repo_id: str, device: str):  # noqa: ANN001, ANN202
    """优先走 transformers 原生 DepthEstimation 管线，兼容 DA3 / MoGe 导出。"""
    import numpy as np
    from PIL import Image
    from transformers import AutoImageProcessor, AutoModelForDepthEstimation
    import torch

    processor = AutoImageProcessor.from_pretrained(repo_id, trust_remote_code=True)
    model = AutoModelForDepthEstimation.from_pretrained(repo_id, trust_remote_code=True)
    try:
        model.to(device).eval()
        inputs = processor(images=rgb, return_tensors="pt")
        inputs = {key: value.to(device) if hasattr(value, "to") else value for key, value in inputs.items()}
        with torch.no_grad():
            output = model(**inputs)
        predicted = getattr(output, "predicted_depth", None)
        if predicted is None:
            raise RuntimeError(f"{repo_id} 没有返回 predicted_depth")
        while predicted.ndim > 2 and predicted.shape[0] == 1:
            predicted = predicted[0]
        if predicted.ndim == 3 and predicted.shape[0] == 1:
            predicted = predicted[0]
        field = _normalize_depth_array(predicted.detach().float().cpu().numpy())
        gray = Image.fromarray(
            np.clip((1.0 - field) * 255.0, 0, 255).astype(np.uint8),
            mode="L",
        ).resize(rgb.size, Image.Resampling.BILINEAR)
        return field, gray
    finally:
        del model
        if device.startswith("cuda") and torch.cuda.is_available():
            torch.cuda.empty_cache()


def _depth_estimate_via_da3(rgb, repo_id: str, device: str):  # noqa: ANN001, ANN202
    """使用官方 ``depth_anything_3`` 包加载 DA3Mono-Large / DA3-Large。"""
    import importlib
    import sys
    import types

    import numpy as np
    import torch
    from PIL import Image

    stubbed: list[str] = []
    try:
        mod = importlib.import_module("depth_anything_3.api")
        added_path = None
    except ImportError:
        _ensure_pip_packages(
            [
                ("einops", "einops"),
                ("omegaconf", "omegaconf"),
                ("addict", "addict"),
                ("cv2", "opencv-python-headless"),
                ("scipy", "scipy"),
            ],
            purpose="Depth Anything 3",
        )
        root = _ensure_archive_repo(
            _runtime_cache_root("da3-src"),
            archive_url=DA3_ARCHIVE_URL,
            markers=("src/depth_anything_3/api.py",),
            label="Depth Anything 3",
        )
        added_path = str(root / "src")
        if added_path not in sys.path:
            sys.path.insert(0, added_path)
        # export / pose_align 依赖 plyfile / trimesh / moviepy / evo 等 3D 导出库，
        # 单图深度推理阶段不调用它们；仅在缺失时注入轻量占位模块。
        for mod_name, attrs in (
            ("depth_anything_3.utils.export", {"export": None}),
            ("depth_anything_3.utils.pose_align", {"align_poses_umeyama": None}),
        ):
            if mod_name in sys.modules:
                continue
            try:
                importlib.import_module(mod_name)
            except ImportError:
                stub = types.ModuleType(mod_name)
                for attr_name, attr_val in attrs.items():
                    setattr(stub, attr_name, attr_val)
                sys.modules[mod_name] = stub
                stubbed.append(mod_name)
        mod = importlib.import_module("depth_anything_3.api")

    DepthAnything3 = getattr(mod, "DepthAnything3")
    model = DepthAnything3.from_pretrained(repo_id).to(device=device)
    try:
        model.eval()
        prediction = model.inference([rgb])
        raw_depth = getattr(prediction, "depth", None)
        if raw_depth is None:
            raise RuntimeError(f"{repo_id} 没有返回 depth")
        if hasattr(raw_depth, "detach"):
            raw_depth = raw_depth.detach().float().cpu().numpy()
        field = _normalize_depth_array(raw_depth[0] if np.asarray(raw_depth).ndim >= 3 else raw_depth)
        gray = Image.fromarray(
            np.clip((1.0 - field) * 255.0, 0, 255).astype(np.uint8),
            mode="L",
        ).resize(rgb.size, Image.Resampling.BILINEAR)
        return field, gray, None
    finally:
        del model
        for mod_name in stubbed:
            sys.modules.pop(mod_name, None)
        if added_path and added_path in sys.path:
            try:
                sys.path.remove(added_path)
            except ValueError:
                pass
        if device.startswith("cuda") and torch.cuda.is_available():
            torch.cuda.empty_cache()


def _depth_estimate_via_moge(rgb, repo_id: str, device: str):  # noqa: ANN001, ANN202
    """使用官方 ``microsoft/MoGe`` 加载 MoGe-2 ViT-L Normal（同时提取原生法线）。"""
    import importlib
    import sys

    import numpy as np
    import torch
    from PIL import Image

    try:
        mod = importlib.import_module("moge.model.v2")
        added_path = None
    except ImportError:
        _ensure_pip_packages(
            [
                ("utils3d_moge", "git+https://github.com/EasternJournalist/utils3d-moge.git@62f09d58509485564e24d5d9f6aac9ee9ebc0c37"),
                ("cv2", "opencv-python-headless"),
                ("scipy", "scipy"),
            ],
            purpose="MoGe-2",
        )
        root = _ensure_archive_repo(
            _runtime_cache_root("moge-src"),
            archive_url=MOGE_ARCHIVE_URL,
            markers=("moge/model/v2.py",),
            label="MoGe-2",
        )
        added_path = str(root)
        if added_path not in sys.path:
            sys.path.insert(0, added_path)
        mod = importlib.import_module("moge.model.v2")

    MoGeModel = getattr(mod, "MoGeModel")
    model = MoGeModel.from_pretrained(repo_id).to(device).eval()
    try:
        arr = np.asarray(rgb, dtype=np.float32) / 255.0
        tensor = torch.from_numpy(arr).permute(2, 0, 1).to(device)
        with torch.no_grad():
            output = model.infer(tensor)
        raw_depth = output.get("depth") if isinstance(output, dict) else None
        if raw_depth is None and isinstance(output, dict) and output.get("points") is not None:
            raw_depth = output["points"][..., 2]
        if raw_depth is None:
            raise RuntimeError(f"{repo_id} 没有返回 depth")
        field = _normalize_depth_array(
            raw_depth.detach().float().cpu().numpy() if hasattr(raw_depth, "detach") else raw_depth
        )
        gray = Image.fromarray(
            np.clip((1.0 - field) * 255.0, 0, 255).astype(np.uint8),
            mode="L",
        ).resize(rgb.size, Image.Resampling.BILINEAR)
        normal_pil = None
        raw_normal = output.get("normal") if isinstance(output, dict) else None
        if raw_normal is not None:
            n_arr = raw_normal.detach().float().cpu().numpy() if hasattr(raw_normal, "detach") else np.asarray(raw_normal, dtype=np.float32)
            while n_arr.ndim > 3 and n_arr.shape[0] == 1:
                n_arr = n_arr[0]
            if n_arr.ndim == 3 and n_arr.shape[0] == 3 and n_arr.shape[-1] != 3:
                n_arr = np.transpose(n_arr, (1, 2, 0))
            if n_arr.ndim == 3 and n_arr.shape[-1] == 3:
                # MoGe 相机空间法线统一归一化并翻转 Z 朝向观察者（与 OpenGL 切空间法线一致）。
                norm = np.linalg.norm(n_arr, axis=-1, keepdims=True)
                n_arr = n_arr / np.maximum(norm, 1e-6)
                n_arr[..., 2] = np.abs(n_arr[..., 2])
                normal_pil = Image.fromarray(
                    np.clip((n_arr * 0.5 + 0.5) * 255.0, 0, 255).astype(np.uint8),
                    mode="RGB",
                ).resize(rgb.size, Image.Resampling.BILINEAR)
        return field, gray, normal_pil
    finally:
        del model
        if added_path and added_path in sys.path:
            try:
                sys.path.remove(added_path)
            except ValueError:
                pass
        if device.startswith("cuda") and torch.cuda.is_available():
            torch.cuda.empty_cache()


def estimate_depth(
    img,
    *,
    repo_id: str = "depth-anything/DA3MONO-LARGE",
    device: str | None = None,
) -> dict[str, object]:
    """统一深度估计：返回 ``depth``（近白远黑的灰度）与 ``normal``（RGB）两张 PIL。"""
    import numpy as np
    import torch
    from PIL import Image

    target_device = device or ("cuda" if torch.cuda.is_available() else "cpu")
    rgb = img.convert("RGB")
    lower = repo_id.lower()
    native_normal = None

    if "moge" in lower:
        field, depth_image, native_normal = _depth_estimate_via_moge(rgb, repo_id, target_device)
    elif "depth-anything/da3" in lower:
        field, depth_image, native_normal = _depth_estimate_via_da3(rgb, repo_id, target_device)
    else:
        try:
            field, depth_image = _depth_estimate_via_pipeline(rgb, repo_id, target_device)
        except Exception as primary_error:  # noqa: BLE001
            from transformers import pipeline

            pipe = pipeline(
                "depth-estimation",
                model=repo_id,
                trust_remote_code=True,
                device=0 if target_device.startswith("cuda") else -1,
            )
            try:
                result = pipe(rgb)
                predicted = result.get("predicted_depth") if isinstance(result, dict) else None
                if predicted is not None:
                    field = _normalize_depth_array(
                        predicted.detach().float().cpu().numpy() if hasattr(predicted, "detach") else predicted
                    )
                    depth_image = Image.fromarray(
                        np.clip((1.0 - field) * 255.0, 0, 255).astype(np.uint8),
                        mode="L",
                    )
                else:
                    value = result.get("depth") if isinstance(result, dict) else None
                    if not isinstance(value, Image.Image):
                        raise RuntimeError(
                            f"无法加载深度模型 {repo_id}：{type(primary_error).__name__}: {primary_error}"
                        ) from primary_error
                    gray = value.convert("L")
                    field = 1.0 - np.asarray(gray, dtype=np.float32) / 255.0
                    depth_image = gray
                depth_image = depth_image.resize(rgb.size, Image.Resampling.BILINEAR)
            finally:
                del pipe
                if target_device.startswith("cuda") and torch.cuda.is_available():
                    torch.cuda.empty_cache()
    field = np.asarray(field, dtype=np.float32)
    if field.shape != (rgb.height, rgb.width):
        field = np.asarray(
            depth_image.resize((rgb.width, rgb.height), Image.Resampling.BILINEAR),
            dtype=np.float32,
        ) / 255.0
        field = 1.0 - field
    normal = native_normal if native_normal is not None else depth_to_normal(field)
    return {"depth": depth_image, "normal": normal}


IC_LIGHT_BASE_REPO = "stablediffusionapi/realistic-vision-v51"
IC_LIGHT_WEIGHT_REPO = "lllyasviel/ic-light"
IC_LIGHT_WEIGHT_FILE = "iclight_sd15_fc.safetensors"


def run_ic_light(
    img,
    *,
    prompt: str = "",
    steps: int = 16,
    guidance: float = 2.0,
    seed: int = 12345,
    output_edge: int = 768,
    light_x: float = 0.42,
    light_y: float = 0.3,
    light_z: float = 0.42,
    light_color: str = '#FFF4E0',
    base_repo: str = IC_LIGHT_BASE_REPO,
    weight_repo: str = IC_LIGHT_WEIGHT_REPO,
    device: str | None = None,
):
    """IC-Light 前景条件重打光（SD1.5 + 8 通道 UNet 偏移权重）。"""
    import numpy as np
    import torch
    from diffusers import (
        AutoencoderKL,
        DPMSolverMultistepScheduler,
        StableDiffusionPipeline,
        UNet2DConditionModel,
    )
    from hub_download import hub_file_download
    from PIL import Image, ImageOps
    from safetensors.torch import load_file
    from transformers import CLIPTextModel, CLIPTokenizer

    target_device = device or ("cuda" if torch.cuda.is_available() else "cpu")
    use_cuda = target_device.startswith("cuda") and torch.cuda.is_available()
    dtype = torch.float16 if use_cuda else torch.float32
    rgb = img.convert("RGB")
    if "A" in img.getbands():
        rgba = img.convert("RGBA")
        bg = Image.new("RGBA", rgba.size, (128, 128, 128, 255))
        rgb = Image.alpha_composite(bg, rgba).convert("RGB")

    # SD1.5 的 latent 长宽必须是 8 的倍数；输出长边按 64 对齐，既省显存也便于
    # 在 16GB T4 上运行。比例只做轻微拉伸，不做中心裁切，避免构图被吃掉。
    ratio = rgb.width / max(1, rgb.height)
    long_edge = max(256, min(1024, int(output_edge)))
    if ratio >= 1:
        target_w = long_edge
        target_h = max(256, int(round(long_edge / ratio)))
    else:
        target_h = long_edge
        target_w = max(256, int(round(long_edge * ratio)))
    target_w = max(256, int(round(target_w / 64)) * 64)
    target_h = max(256, int(round(target_h / 64)) * 64)
    conditioned = ImageOps.fit(rgb, (target_w, target_h), method=Image.Resampling.LANCZOS)

    # Sweet-spot 4 bridge: make IC-Light's foreground condition explicitly encode
    # the canvas light direction/color while preserving the source luminance.
    # IC-Light's FC model expects a neutral gray background with the foreground
    # lighting condition baked into the image; compositing a soft colored field
    # here carries the physical light orb into its existing 4-channel condition.
    light_condition = make_ic_light_direction_condition(
        conditioned,
        light_x=light_x,
        light_y=light_y,
        light_z=light_z,
        light_color=light_color,
        output_edge=max(target_w, target_h),
    )

    tokenizer = CLIPTokenizer.from_pretrained(base_repo, subfolder="tokenizer")
    text_encoder = CLIPTextModel.from_pretrained(base_repo, subfolder="text_encoder")
    vae = AutoencoderKL.from_pretrained(base_repo, subfolder="vae")
    unet = UNet2DConditionModel.from_pretrained(base_repo, subfolder="unet")
    weight_path = hub_file_download(weight_repo, IC_LIGHT_WEIGHT_FILE)
    try:
        from typing import Any, cast

        with torch.no_grad():
            old_conv = unet.conv_in
            new_conv = torch.nn.Conv2d(
                8,
                old_conv.out_channels,
                cast(Any, old_conv.kernel_size),
                cast(Any, old_conv.stride),
                cast(Any, old_conv.padding),
            )
            new_conv.weight.zero_()
            new_conv.weight[:, :4, :, :].copy_(old_conv.weight)
            new_conv.bias = old_conv.bias
            unet.conv_in = new_conv
            del old_conv

        original_forward = unet.forward

        def hooked_forward(sample, timestep, encoder_hidden_states, **kwargs):  # noqa: ANN001
            concat = kwargs["cross_attention_kwargs"]["concat_conds"].to(sample)
            concat = torch.cat([concat] * (sample.shape[0] // concat.shape[0]), dim=0)
            merged = torch.cat([sample, concat], dim=1)
            kwargs["cross_attention_kwargs"] = {}
            return original_forward(merged, timestep, encoder_hidden_states, **kwargs)

        unet.forward = hooked_forward
        offsets = load_file(weight_path, device="cpu")
        state = unet.state_dict()
        for key in state.keys():
            if key in offsets:
                state[key] = state[key] + offsets[key]
        unet.load_state_dict(state, strict=True)
        del offsets, state

        scheduler = DPMSolverMultistepScheduler(
            num_train_timesteps=1000,
            beta_start=0.00085,
            beta_end=0.012,
            algorithm_type="sde-dpmsolver++",
            use_karras_sigmas=True,
            steps_offset=1,
        )
        pipe_cls = cast(Any, StableDiffusionPipeline)
        pipe = pipe_cls(
            vae=vae,
            text_encoder=text_encoder,
            tokenizer=tokenizer,
            unet=unet,
            scheduler=scheduler,
            safety_checker=None,
            requires_safety_checker=False,
            feature_extractor=None,
            image_encoder=None,
        ).to(device=target_device, dtype=dtype)
        pipe.set_progress_bar_config(disable=True)
        try:
            generator = torch.Generator(device=target_device).manual_seed(int(seed) & 0x7FFFFFFF)
            image_tensor = torch.from_numpy(
                np.asarray(light_condition, dtype=np.float32) / 127.5 - 1.0
            ).permute(2, 0, 1).unsqueeze(0).to(target_device, dtype=pipe.vae.dtype)
            with torch.no_grad():
                latent = pipe.vae.encode(image_tensor).latent_dist.mode() * pipe.vae.config.scaling_factor
            prompt_embeds, negative_embeds = pipe.encode_prompt(
                prompt=prompt or "natural light",
                device=target_device,
                num_images_per_prompt=1,
                do_classifier_free_guidance=True,
                negative_prompt="lowres, bad anatomy, bad hands, cropped, worst quality",
            )
            result = pipe(
                prompt_embeds=prompt_embeds,
                negative_prompt_embeds=negative_embeds,
                width=target_w,
                height=target_h,
                num_inference_steps=max(1, int(steps)),
                guidance_scale=float(guidance),
                generator=generator,
                cross_attention_kwargs={"concat_conds": latent},
                output_type="pil",
            ).images[0]
            return result.resize(rgb.size, Image.Resampling.LANCZOS)
        finally:
            del pipe
    finally:
        del unet, vae, text_encoder, tokenizer
        if use_cuda:
            torch.cuda.empty_cache()


def make_ic_light_direction_condition(
    image,
    *,
    light_x=0.42,
    light_y=0.3,
    light_z=0.42,
    light_color="#FFF4E0",
    output_edge=768,
):
    """Build a source-preserving colored light condition from the canvas light orb."""
    import numpy as np
    from PIL import Image, ImageOps

    rgb = image.convert("RGB")
    long_edge = max(256, min(1024, int(output_edge)))
    ratio = rgb.width / max(1, rgb.height)
    if ratio >= 1:
        width, height = long_edge, max(256, int(round(long_edge / ratio)))
    else:
        width, height = max(256, int(round(long_edge * ratio))), long_edge
    width = max(256, int(round(width / 64)) * 64)
    height = max(256, int(round(height / 64)) * 64)
    source = ImageOps.fit(rgb, (width, height), method=Image.Resampling.LANCZOS)
    color = str(light_color or "#FFF4E0").strip().lstrip("#")
    if len(color) == 3:
        color = "".join(char * 2 for char in color)
    if len(color) != 6 or any(char not in "0123456789abcdefABCDEF" for char in color):
        color = "FFF4E0"
    light_rgb = tuple(int(color[index:index + 2], 16) for index in (0, 2, 4))
    x = max(0.0, min(1.0, float(light_x)))
    y = max(0.0, min(1.0, float(light_y)))
    z = max(0.08, min(1.2, float(light_z)))
    yy, xx = np.mgrid[0:height, 0:width]
    radius = 0.24 + z * 0.44
    falloff = np.exp(-0.5 * (((xx - x * width) / (radius * width)) ** 2
                            + ((yy - y * height) / (radius * height)) ** 2))
    source_rgb = np.asarray(source, dtype=np.float32) / 255.0
    light_rgb = np.asarray(light_rgb, dtype=np.float32) / 255.0
    energy = min(1.0, 0.72 / max(0.45, z))
    influence = falloff[:, :, None] * energy
    # IC-Light's FC concat condition anchors foreground structure. Keep the source
    # as that anchor and express direction through a gentle colored illumination.
    # Unlike blending toward neutral gray, this leaves pixels outside the light
    # field byte-identical and never lifts black or washes out source contrast.
    multiplier = 1.0 + influence * (light_rgb[None, None, :] - 1.0) * 0.12
    conditioned_rgb = source_rgb * multiplier
    return Image.fromarray(np.clip(conditioned_rgb * 255.0, 0, 255).astype(np.uint8), mode="RGB")


BIG_LAMA_URL = (
    "https://github.com/enesmsahin/simple-lama-inpainting/releases/download/v0.1.0/big-lama.pt"
)
BIG_LAMA_MIN_BYTES = 100 * 1024 * 1024


def _ensure_lama_checkpoint() -> Path:
    """定位或下载 Apache-2.0 ``big-lama.pt`` TorchScript 权重（支持环境变量覆写）。"""
    import os
    import urllib.request

    override = (os.environ.get("AIGC_STUDIO_LAMA_MODEL") or "").strip()
    if override:
        path = Path(override)
        if not path.is_file():
            raise FileNotFoundError(f"LaMa 权重不存在：{path}")
        return path

    root = _runtime_cache_root("lama-inpaint")
    root.mkdir(parents=True, exist_ok=True)
    target = root / "big-lama.pt"
    if target.is_file() and target.stat().st_size >= BIG_LAMA_MIN_BYTES:
        return target

    tmp = root / f"big-lama.pt.tmp-{os.getpid()}"
    try:
        req = urllib.request.Request(BIG_LAMA_URL, headers={"User-Agent": "aigc-studio"})
        with urllib.request.urlopen(req, timeout=300) as resp, tmp.open("wb") as handle:
            while True:
                chunk = resp.read(1024 * 1024)
                if not chunk:
                    break
                handle.write(chunk)
        if tmp.stat().st_size < BIG_LAMA_MIN_BYTES:
            raise RuntimeError(f"下载的 LaMa 权重不完整（{tmp.stat().st_size} 字节）")
        tmp.replace(target)
        return target
    finally:
        if tmp.exists():
            tmp.unlink(missing_ok=True)


def build_ldi_occlusion_mask(fg_alpha, depth_field, *, dilate_px: int | None = None):  # noqa: ANN001, ANN202
    """联合前景软遮罩与深度断崖，生成用于背景纹理补全的扩边二值掩码（uint8 0/255）。"""
    import numpy as np
    from PIL import Image, ImageFilter

    alpha = np.asarray(fg_alpha, dtype=np.float32)
    if alpha.ndim == 3:
        alpha = alpha[..., 0]
    if alpha.max() > 1.0:
        alpha = alpha / 255.0
    depth = np.asarray(depth_field, dtype=np.float32)
    if depth.shape != alpha.shape:
        raise ValueError(f"fg_alpha {alpha.shape} 与 depth_field {depth.shape} 尺寸不一致")

    # 3x3 邻域最大远度：若邻域远度明显高于当前像素，说明位于前景遮挡断崖边缘。
    padded = np.pad(depth, 1, mode="edge")
    local_max = np.maximum.reduce(
        [
            padded[:-2, :-2], padded[:-2, 1:-1], padded[:-2, 2:],
            padded[1:-1, :-2], padded[1:-1, 1:-1], padded[1:-1, 2:],
            padded[2:, :-2], padded[2:, 1:-1], padded[2:, 2:],
        ]
    )
    cliff_fg = (local_max - depth) > 0.08
    fg_core = (alpha > 0.22) | (cliff_fg & (alpha > 0.05))
    raw_mask = Image.fromarray(np.where(fg_core, 255, 0).astype(np.uint8), mode="L")
    radius = (
        max(1, int(dilate_px))
        if dilate_px is not None
        else max(8, min(20, int(round(max(alpha.shape) / 64.0))))
    )
    kernel = radius * 2 + 1
    dilated = raw_mask.filter(ImageFilter.MaxFilter(kernel))
    return np.asarray(dilated, dtype=np.uint8)


def align_background_depth(fg_depth, raw_bg_depth, mask):  # noqa: ANN001, ANN202
    """将补全背景的估深仿射对齐到原图深度坐标系（0=近，1=远），并平滑过渡掩码边界。"""
    import numpy as np
    from PIL import Image, ImageFilter

    fg = np.asarray(fg_depth, dtype=np.float32)
    bg = np.asarray(raw_bg_depth, dtype=np.float32)
    mask_bool = np.asarray(mask, dtype=np.float32) > 0.5
    if fg.shape != bg.shape or fg.shape != mask_bool.shape:
        raise ValueError("fg_depth、raw_bg_depth 与 mask 尺寸必须一致")

    valid = (~mask_bool) & np.isfinite(fg) & np.isfinite(bg)
    if int(np.count_nonzero(valid)) >= 16:
        x = bg[valid]
        y = fg[valid]
        var_x = float(np.var(x))
        if var_x > 1e-6:
            scale = float(np.cov(x, y, ddof=0)[0, 1] / var_x)
            scale = max(0.25, min(4.0, scale))
            shift = float(np.median(y - scale * x))
        else:
            scale = 1.0
            shift = float(np.median(y - x))
        aligned = np.clip(bg * scale + shift, 0.0, 1.0)
    else:
        aligned = np.clip(bg, 0.0, 1.0)

    # 仅在掩码内使用重估深度，掩码外保持原图背景深度，并在边界做轻量羽化消除接缝。
    mask_u8 = Image.fromarray(np.where(mask_bool, 255, 0).astype(np.uint8), mode="L")
    blend = np.asarray(mask_u8.filter(ImageFilter.BoxBlur(2)), dtype=np.float32) / 255.0
    blended = fg * (1.0 - blend) + aligned * blend
    return np.clip(blended, 0.0, 1.0).astype(np.float32)


def inpaint_lama(img, mask_img, *, device: str | None = None):  # noqa: ANN001, ANN202
    """使用 ``big-lama.pt`` 补全被前景遮挡的背景区域，掩码外保留原图像素。"""
    import numpy as np
    import torch
    from PIL import Image, ImageFilter

    target_device = device or ("cuda" if torch.cuda.is_available() else "cpu")
    rgb = img.convert("RGB")
    src_w, src_h = rgb.size
    max_edge = 1536
    scale = min(1.0, float(max_edge) / float(max(src_w, src_h))) if max(src_w, src_h) > max_edge else 1.0
    work_size = (max(8, int(round(src_w * scale))), max(8, int(round(src_h * scale)))) if scale < 1.0 else (src_w, src_h)
    work_rgb = rgb.resize(work_size, Image.Resampling.LANCZOS) if scale < 1.0 else rgb
    work_mask_l = mask_img.convert("L").resize(work_size, Image.Resampling.NEAREST)
    arr = np.asarray(work_rgb, dtype=np.float32) / 255.0
    mask_arr = (np.asarray(work_mask_l, dtype=np.float32) > 127.5).astype(np.float32)
    if not np.any(mask_arr > 0):
        return rgb.copy()

    h, w = arr.shape[:2]
    pad_h = (8 - (h % 8)) % 8
    pad_w = (8 - (w % 8)) % 8
    chw = np.transpose(arr, (2, 0, 1))
    chw_pad = np.pad(chw, ((0, 0), (0, pad_h), (0, pad_w)), mode="symmetric")
    m_pad = np.pad(mask_arr[None, :, :], ((0, 0), (0, pad_h), (0, pad_w)), mode="symmetric")

    ckpt = _ensure_lama_checkpoint()
    model = torch.jit.load(str(ckpt), map_location=target_device)
    model.eval()
    try:
        img_t = torch.from_numpy(chw_pad).unsqueeze(0).to(device=target_device, dtype=torch.float32)
        msk_t = torch.from_numpy(m_pad).unsqueeze(0).to(device=target_device, dtype=torch.float32)
        with torch.inference_mode():
            if target_device.startswith("cuda"):
                try:
                    amp_dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
                    with torch.amp.autocast("cuda", dtype=amp_dtype):
                        out = model(img_t, msk_t)
                except Exception:
                    out = model(img_t, msk_t)
            else:
                out = model(img_t, msk_t)
        pred = out[0, :, :h, :w].float().permute(1, 2, 0).detach().cpu().numpy()
        pred_u8 = np.clip(pred * 255.0, 0.0, 255.0).astype(np.uint8)
        pred_pil = Image.fromarray(pred_u8, mode="RGB")
        if pred_pil.size != rgb.size:
            pred_pil = pred_pil.resize(rgb.size, Image.Resampling.LANCZOS)
        # 掩码外部保留原图像素，边界处 1px 羽化避免接缝。
        full_mask = mask_img.convert("L").resize(rgb.size, Image.Resampling.NEAREST)
        soft_mask = np.asarray(full_mask.filter(ImageFilter.BoxBlur(1)), dtype=np.float32) / 255.0
        comp = np.asarray(rgb, dtype=np.float32) * (1.0 - soft_mask[:, :, None]) + np.asarray(pred_pil, dtype=np.float32) * soft_mask[:, :, None]
        return Image.fromarray(np.clip(comp, 0.0, 255.0).astype(np.uint8), mode="RGB")
    finally:
        del model
        if target_device.startswith("cuda") and torch.cuda.is_available():
            torch.cuda.empty_cache()


def estimate_depth_ldi(
    img,
    *,
    depth_repo_id: str = "depth-anything/DA3MONO-LARGE",
    cutout_repo_id: str = "ZhengPeng7/BiRefNet",
    device: str | None = None,
) -> dict[str, object]:
    """LDI 双层深度管线：产出 ``depth`` / ``normal`` / ``bg_inpaint`` / ``bg_depth`` / ``fg_alpha``。"""
    import gc

    import numpy as np
    import torch
    from PIL import Image

    from typing import Any, cast

    target_device = device or ("cuda" if torch.cuda.is_available() else "cpu")
    rgb = img.convert("RGB")

    # 1) 原始前景+背景深度与法线
    fg_est = estimate_depth(rgb, repo_id=depth_repo_id, device=target_device)
    depth_pil = cast(Any, fg_est["depth"])
    normal_pil = fg_est["normal"]
    fg_field = 1.0 - np.asarray(depth_pil.convert("L"), dtype=np.float32) / 255.0
    gc.collect()
    if target_device.startswith("cuda") and torch.cuda.is_available():
        torch.cuda.empty_cache()

    # 2) 前景软 Alpha 遮罩（BiRefNet）
    rgba_cutout = run_birefnet_cutout(rgb, repo_id=cutout_repo_id, device=target_device)
    fg_alpha_pil = rgba_cutout.getchannel("A")
    rgba_cutout.close()
    gc.collect()
    if target_device.startswith("cuda") and torch.cuda.is_available():
        torch.cuda.empty_cache()

    # 3) 联合掩码 + LaMa 补全背景纹理
    occ_mask_arr = build_ldi_occlusion_mask(np.asarray(fg_alpha_pil, dtype=np.float32) / 255.0, fg_field)
    occ_mask_pil = Image.fromarray(occ_mask_arr, mode="L")
    bg_inpaint_pil = inpaint_lama(rgb, occ_mask_pil, device=target_device)
    gc.collect()
    if target_device.startswith("cuda") and torch.cuda.is_available():
        torch.cuda.empty_cache()

    # 4) 对补全背景重新估深并尺度对齐到原图深度坐标系
    bg_est = estimate_depth(bg_inpaint_pil, repo_id=depth_repo_id, device=target_device)
    raw_bg_pil = cast(Any, bg_est["depth"])
    raw_bg_field = 1.0 - np.asarray(raw_bg_pil.convert("L"), dtype=np.float32) / 255.0
    aligned_bg_field = align_background_depth(fg_field, raw_bg_field, occ_mask_arr)
    bg_depth_pil = Image.fromarray(
        np.clip((1.0 - aligned_bg_field) * 255.0, 0.0, 255.0).astype(np.uint8),
        mode="L",
    )
    close_raw = getattr(raw_bg_pil, "close", None)
    if callable(close_raw):
        close_raw()
    bg_normal = bg_est.get("normal")
    close_norm = getattr(bg_normal, "close", None)
    if callable(close_norm):
        close_norm()
    occ_mask_pil.close()

    return {
        "depth": depth_pil,
        "normal": normal_pil,
        "bg_inpaint": bg_inpaint_pil,
        "bg_depth": bg_depth_pil,
        "fg_alpha": fg_alpha_pil,
    }

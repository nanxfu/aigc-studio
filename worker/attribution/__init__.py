"""Diffusers GPU Worker 白盒像素级词归因热力图包（DAAM / ConceptAttention）。

统一输出紧凑 `<stem>.attr.json.gz` sidecar（每词 64×64 uint8 + base64 + gzip，单图 20–60 KB），
与 `meta.json` 同生命周期。
"""

from __future__ import annotations

import base64
import gzip
import json
import math
from pathlib import Path
from typing import Any

GRID_SIZE = 64
SIDECAR_VERSION = 1


def should_record_step(step_index: int, total_steps: int) -> bool:
    """判定当前去噪步是否参与热力图聚合。

    - 常规步数（> 6 步）：只聚合 30%–70% 构图与语义绑定最稳定窗口，额外开销 < 5%；
    - 极速蒸馏模型（≤ 6 步，如 4 步 Lightning / Klein）：改为全步聚合，避免仅剩 1–2 步发糊。
    """
    if total_steps <= 0 or step_index < 0 or step_index >= total_steps:
        return False
    if total_steps <= 6:
        return True
    frac = step_index / max(1, total_steps - 1)
    return 0.30 <= frac <= 0.70


def should_disable_for_vram(width: int, height: int, vram_gb: float | None = None) -> bool:
    """高分极限显存保护：2K 以上在 ≤16 GB 显存设备上自动降级关闭白盒挂钩。"""
    pixels = max(0, int(width)) * max(0, int(height))
    if vram_gb is not None and vram_gb <= 16.5 and pixels >= 1920 * 1920:
        return True
    return pixels >= 2560 * 2560


def downsample_to_64x64_uint8(grid: Any, size: int = GRID_SIZE) -> bytes:
    """将任意 2D 浮点热力图双线性重采样至 `size × size` 并归一化为 `uint8` 字节流。"""
    if hasattr(grid, "detach"):
        # torch.Tensor 快路径
        import torch  # type: ignore[import-not-found]
        import torch.nn.functional as f  # type: ignore[import-not-found]

        tensor = grid.detach().float()
        if tensor.ndim == 2:
            tensor = tensor.unsqueeze(0).unsqueeze(0)
        elif tensor.ndim == 3:
            tensor = tensor.unsqueeze(0)
        resized = f.interpolate(tensor, size=(size, size), mode="bilinear", align_corners=False)
        flat = resized.squeeze().reshape(-1)
        lo = float(flat.min().item()) if flat.numel() > 0 else 0.0
        hi = float(flat.max().item()) if flat.numel() > 0 else 0.0
        if hi - lo > 1e-8:
            norm = ((flat - lo) / (hi - lo) * 255.0).clamp(0.0, 255.0).to(torch.uint8)
        else:
            norm = torch.zeros(size * size, dtype=torch.uint8)
        return bytes(norm.cpu().tolist())

    src_h = len(grid)
    src_w = len(grid[0]) if src_h > 0 else 0
    if src_h == 0 or src_w == 0:
        return bytes(size * size)

    sampled = [0.0] * (size * size)
    for y in range(size):
        sy = (y + 0.5) * src_h / size - 0.5
        y0 = max(0, min(src_h - 1, math.floor(sy)))
        y1 = max(0, min(src_h - 1, y0 + 1))
        wy = max(0.0, min(1.0, sy - y0))
        row0 = grid[y0]
        row1 = grid[y1]
        for x in range(size):
            sx = (x + 0.5) * src_w / size - 0.5
            x0 = max(0, min(src_w - 1, math.floor(sx)))
            x1 = max(0, min(src_w - 1, x0 + 1))
            wx = max(0.0, min(1.0, sx - x0))
            v00 = float(row0[x0])
            v01 = float(row0[x1])
            v10 = float(row1[x0])
            v11 = float(row1[x1])
            top = v00 + (v01 - v00) * wx
            bot = v10 + (v11 - v10) * wx
            sampled[y * size + x] = top + (bot - top) * wy

    lo = min(sampled)
    hi = max(sampled)
    if hi - lo <= 1e-8:
        return bytes(size * size)
    scale = 255.0 / (hi - lo)
    return bytes(max(0, min(255, int(round((val - lo) * scale)))) for val in sampled)


def attention_map_peak(grid: Any) -> float:
    """把原始 cross-attention 图映射到 `[0, 1]` 的可比较响应分。

    注意力概率经过 softmax，单 token 在典型 SDXL 分辨率下的峰值只有
    `1e-3` 量级；如果直接把这个数写进 sidecar 的 `peak`，后端用 0.25 / 0.5
    做阈值判定时会把所有从句都判成“低响应”。

    这里用同一张图内各词/短语的峰值做相对归一化（`peak / max_peak`），
    既保留“哪个词激活更强”的信息，又让阈值在真实数据上可解释。
    """
    values = []
    if hasattr(grid, "detach"):
        tensor = grid.detach().float()
        if tensor.numel() > 0:
            values = [float(tensor.max().item())]
    else:
        for row in grid or []:
            for val in row or []:
                values.append(float(val))
    return max(values, default=0.0)


def extract_prompt_spans(prompt: str) -> list[dict[str, Any]]:
    """按逗号/短语切分提示词并记录 UTF-16 字符起止偏移，供白盒热力图与编辑器 1:1 映射。"""
    text = str(prompt or "")
    spans: list[dict[str, Any]] = []
    start = 0
    for idx, ch in enumerate(text):
        if ch in (",", "\n", "，"):
            seg = text[start:idx]
            lead = len(seg) - len(seg.lstrip())
            trail = len(seg) - len(seg.rstrip())
            seg_from = start + lead
            seg_to = max(seg_from, idx - trail)
            if seg_to > seg_from:
                spans.append({"text": text[seg_from:seg_to], "from": seg_from, "to": seg_to})
            start = idx + 1
    if start < len(text):
        seg = text[start:]
        lead = len(seg) - len(seg.lstrip())
        trail = len(seg) - len(seg.rstrip())
        seg_from = start + lead
        seg_to = max(seg_from, len(text) - trail)
        if seg_to > seg_from:
            spans.append({"text": text[seg_from:seg_to], "from": seg_from, "to": seg_to})
    return spans


def serialize_attribution_sidecar(
    tokens: list[dict[str, Any]],
    *,
    method: str,
    width: int,
    height: int,
    steps_used: int,
    prompt: str,
    grid: int = GRID_SIZE,
) -> bytes:
    """将聚合后的词热力图序列化为 gzip 压缩 JSON（`<stem>.attr.json.gz`）。"""
    encoded_tokens: list[dict[str, Any]] = []
    for item in tokens:
        raw_map = item.get("map_bytes")
        if isinstance(raw_map, (bytes, bytearray)):
            map_b64 = base64.b64encode(raw_map).decode("ascii")
        elif isinstance(item.get("map"), str):
            map_b64 = item["map"]
        else:
            continue
        peak = float(item.get("peak", 0.0))
        encoded_tokens.append(
            {
                "text": str(item.get("text", "")),
                "from": int(item.get("from", 0)),
                "to": int(item.get("to", 0)),
                "peak": peak,
                "map": map_b64,
            }
        )
    # 相对响应归一化：先在未舍入的原始浮点上求 max_peak 并除法，最后再保留 4 位小数，
    # 防止 SDXL cross-attention 1e-4 量级的峰值被提前 round(..., 4) 截断为 0。
    max_peak = max((item["peak"] for item in encoded_tokens), default=0.0)
    if max_peak > 1e-8:
        for item in encoded_tokens:
            item["peak"] = round(item["peak"] / max_peak, 4)
    else:
        for item in encoded_tokens:
            item["peak"] = round(item["peak"], 4)
    payload = {
        "v": SIDECAR_VERSION,
        "method": method,
        "grid": int(grid),
        "width": int(width),
        "height": int(height),
        "stepsUsed": int(steps_used),
        "prompt": str(prompt or ""),
        "tokens": encoded_tokens,
    }
    raw_json = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return gzip.compress(raw_json, compresslevel=6)


def write_attribution_sidecar(image_path: Path, gzipped_bytes: bytes) -> Path:
    """与成品图同目录写出 `<stem>.attr.json.gz`。"""
    sidecar_path = image_path.with_name(f"{image_path.stem}.attr.json.gz")
    sidecar_path.write_bytes(gzipped_bytes)
    return sidecar_path


def read_attribution_sidecar(sidecar_path: Path) -> dict[str, Any]:
    """读取并解压 `<stem>.attr.json.gz`。"""
    raw = gzip.decompress(sidecar_path.read_bytes())
    return json.loads(raw.decode("utf-8"))

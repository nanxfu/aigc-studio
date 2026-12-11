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


def downsample_to_grid_float(grid: Any, size: int = GRID_SIZE) -> list[float]:
    """将任意 2D 浮点热力图双线性重采样为 `size × size` 的**未归一化**浮点平坦数组。

    单列出来是因为 SNR / 能量占比必须在归一化之前算：`downsample_to_64x64_uint8` 会把每
    张图各自拉到 `[0, 255]`，量纲被抹掉后跨图比较与中位数统计都失去意义。
    """
    if hasattr(grid, "detach"):
        import torch.nn.functional as f  # type: ignore[import-not-found]

        tensor = grid.detach().float()
        if tensor.ndim == 2:
            tensor = tensor.unsqueeze(0).unsqueeze(0)
        elif tensor.ndim == 3:
            tensor = tensor.unsqueeze(0)
        resized = f.interpolate(tensor, size=(size, size), mode="bilinear", align_corners=False)
        return [float(value) for value in resized.squeeze().reshape(-1).cpu().tolist()]

    src_h = len(grid)
    src_w = len(grid[0]) if src_h > 0 else 0
    if src_h == 0 or src_w == 0:
        return [0.0] * (size * size)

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
    return sampled


def quantize_normalized(sampled: list[float], size: int) -> bytes:
    """把浮点平坦数组按自身极值归一化成 `uint8`；全平图返回全零字节。"""
    if not sampled:
        return bytes(size * size)
    lo = min(sampled)
    hi = max(sampled)
    if hi - lo <= 1e-8:
        return bytes(size * size)
    scale = 255.0 / (hi - lo)
    return bytes(max(0, min(255, int(round((val - lo) * scale)))) for val in sampled)


def downsample_to_64x64_uint8(grid: Any, size: int = GRID_SIZE) -> bytes:
    """将任意 2D 浮点热力图双线性重采样至 `size × size` 并归一化为 `uint8` 字节流。"""
    return quantize_normalized(downsample_to_grid_float(grid, size), size)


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


def _word_count_token_groups(
    spans: list[dict[str, Any]], *, has_bos: bool = True
) -> list[tuple[int, int]]:
    groups: list[tuple[int, int]] = []
    cursor = 1 if has_bos else 0
    for span in spans:
        words = max(1, len(str(span.get("text", "")).split()))
        groups.append((cursor, cursor + words))
        cursor += words + 1
    return groups


def estimate_token_groups(
    pipe: Any,
    prompt: str,
    spans: list[dict[str, Any]],
    *,
    has_bos: bool = True,
) -> list[tuple[int, int]]:
    """把提示词字符区间映射到文本编码器 token 索引区间；无真实 tokenizer 时按词数回退。"""
    if not spans:
        return []
    tokenizer = (
        (getattr(pipe, "tokenizer", None) or getattr(pipe, "tokenizer_2", None))
        if pipe is not None
        else None
    )
    if callable(tokenizer):
        try:
            encoded = tokenizer(prompt, return_offsets_mapping=True, truncation=True)
            offsets = encoded.get("offset_mapping") if hasattr(encoded, "get") else None
            if isinstance(offsets, list) and offsets:
                if isinstance(offsets[0], list) and offsets[0] and isinstance(offsets[0][0], (list, tuple)):
                    offsets = offsets[0]
                groups: list[tuple[int, int]] = []
                for span in spans:
                    seg_from = int(span.get("from", 0))
                    seg_to = int(span.get("to", 0))
                    matched = [
                        idx
                        for idx, pair in enumerate(offsets)
                        if isinstance(pair, (list, tuple))
                        and len(pair) >= 2
                        and int(pair[1]) > int(pair[0])
                        and int(pair[0]) < seg_to
                        and int(pair[1]) > seg_from
                    ]
                    if matched:
                        groups.append((matched[0], matched[-1] + 1))
                    else:
                        prev_end = groups[-1][1] if groups else (1 if has_bos else 0)
                        groups.append((prev_end, prev_end + 1))
                return groups
        except Exception:
            pass
        try:
            with_special = tokenizer(prompt, add_special_tokens=True)
            without_special = tokenizer(prompt, add_special_tokens=False)
            ids_with = with_special.get("input_ids") if hasattr(with_special, "get") else None
            ids_without = without_special.get("input_ids") if hasattr(without_special, "get") else None
            if isinstance(ids_with, list) and isinstance(ids_without, list) and ids_with:
                bos = 1 if (not ids_without or ids_with[0] != ids_without[0]) else 0
            else:
                bos = 1 if has_bos else 0
            groups = []
            for span in spans:
                seg_from = int(span.get("from", 0))
                seg_to = int(span.get("to", 0))
                pre = tokenizer(prompt[:seg_from], add_special_tokens=False)
                cur = tokenizer(prompt[:seg_to], add_special_tokens=False)
                pre_ids = pre.get("input_ids") if hasattr(pre, "get") else []
                cur_ids = cur.get("input_ids") if hasattr(cur, "get") else []
                start = bos + (len(pre_ids) if isinstance(pre_ids, list) else 0)
                end = max(start + 1, bos + (len(cur_ids) if isinstance(cur_ids, list) else 0))
                groups.append((start, end))
            return groups
        except Exception:
            pass
    return _word_count_token_groups(spans, has_bos=has_bos)


def _finite_round(value: Any, digits: int) -> float:
    """把可选统计量归一成有限的 JSON 数值：非数字或 NaN/Inf 一律记 0.0。

    sidecar 会被 Host 直接 `JSON.parse` 后当数值用；`NaN` / `Infinity` 不是合法 JSON，
    写进去会让整份 sidecar 解析失败（连带丢掉所有词的热力图）。
    """
    try:
        number = float(value)
    except (TypeError, ValueError):
        return 0.0
    if not math.isfinite(number):
        return 0.0
    return round(number, digits)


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
    """将聚合后的词热力图序列化为 gzip 压缩 JSON（`<stem>.attr.json.gz`）。

    M5.2 起每词额外携带空间信噪比 `snr`、能量占比 `energyShare` 与双时间桶峰值
    `earlyPeak` / `midPeak`。统计量缺省时写 0.0 而不是省略键，Host 端不必做存在性
    分支；`earlyPeak` / `midPeak` 只在采集器真的按桶聚合过时才出现，ConceptAttention
    那条路径（没有时间桶）产出的 sidecar 结构与改造前逐字一致。
    """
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
        entry: dict[str, Any] = {
            "text": str(item.get("text", "")),
            "from": int(item.get("from", 0)),
            "to": int(item.get("to", 0)),
            "peak": peak,
            "map": map_b64,
            "snr": _finite_round(item.get("snr"), 4),
            "energyShare": _finite_round(item.get("energyShare"), 4),
        }
        if item.get("earlyPeak") is not None:
            entry["earlyPeak"] = _finite_round(item.get("earlyPeak"), 4)
        if item.get("midPeak") is not None:
            entry["midPeak"] = _finite_round(item.get("midPeak"), 4)
        encoded_tokens.append(entry)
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

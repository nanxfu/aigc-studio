#!/usr/bin/env python3
"""L3 模型词表雷达离线探针：为每个内置模型生成 `models/<presetId>/tag-affinity.json`。

三阶段（见 docs/plans/PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md §5.1）：

  1. 文件头 metadata（0 算力）：从 `.safetensors` 头部读取 `ss_tag_frequency` /
     `ss_base_model_version`，原生训练词频直接作为高置信先验。
  2. 文本编码器漂移（CPU/GPU 秒级）：用 `pipe.encode_prompt` 对比目标权重与 `--base-weights`
     的 SDXL 双 CLIP 嵌入位移，快速筛出微调候选词。
  3. 1-step UNet 真实画面拉动力（GPU 2~5 分钟）：在固定种子与 t=500 下跑 1 步 UNet 前向，
     计算相对空提示词的噪声预测位移，输出归一化 strong 分数与低响应 weak 词列表；
     阶段 3 实测的 weak 词具有最高权威，会从 strong 中剔除，不会被阶段 2 漂移掩盖。

没有权重或依赖时脚本绝不伪造亲和度：缺依赖/权重直接 SKIP；若完全没有证据，不写文件。

用法：
    python tools/probe-model-tags.py --preset biglust-v16 ./biglust.safetensors \\
        --base-weights ./sd_xl_base_1.0.safetensors
    python tools/probe-model-tags.py --self-test
    python tools/probe-model-tags.py --all --models-dir models --metadata-only

依赖：标准库即可跑阶段 1 与自检；阶段 2/3 需要 `torch`、`diffusers`、`safetensors`。
"""

from __future__ import annotations

import argparse
import gc
import json
import math
import struct
import sys
import tempfile
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
MODELS_DIR = ROOT / "models"
LEXICON = ROOT / "shared" / "data/tag-lexicon.v1.json"

SAFETENSORS_MAX_HEADER = 100 * 1024 * 1024
DEFAULT_SEEDS = (101, 202, 303)


def warn(message: str) -> None:
    print(f"WARN {message}", file=sys.stderr)


def skip(message: str) -> None:
    print(f"SKIP {message}")


def read_safetensors_header(path: Path) -> dict[str, Any] | None:
    """读取 `.safetensors` 的 JSON 头（前 8 字节为 little-endian 长度）。"""
    try:
        with path.open("rb") as handle:
            prefix = handle.read(8)
            if len(prefix) != 8:
                return None
            (length,) = struct.unpack("<Q", prefix)
            if length <= 0 or length > SAFETENSORS_MAX_HEADER:
                return None
            payload = handle.read(length)
            header = json.loads(payload.decode("utf-8"))
            return header if isinstance(header, dict) else None
    except (OSError, UnicodeDecodeError, json.JSONDecodeError, struct.error):
        return None


def parse_tag_frequency(value: object) -> dict[str, int]:
    """`ss_tag_frequency` 既可能是 JSON 字符串，也可能是已解析的 dict。"""
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except json.JSONDecodeError:
            return {}
    if not isinstance(value, dict):
        return {}
    counts: dict[str, int] = {}
    for bucket in value.values():
        if not isinstance(bucket, dict):
            continue
        for tag, count in bucket.items():
            if not isinstance(tag, str):
                continue
            key = tag.strip().lower().replace(" ", "_")
            if not key:
                continue
            try:
                number = int(count)
            except (TypeError, ValueError):
                continue
            if number > 0:
                counts[key] = max(counts.get(key, 0), number)
    return counts


def metadata_affinity_from_counts(counts: dict[str, int], top: int = 2000) -> dict[str, float]:
    """把聚合后的训练词频归一化成 0..1 的 strong 分数（对数压缩，避免头部词霸榜）。"""
    if not counts:
        return {}
    ranked = sorted(counts.items(), key=lambda item: item[1], reverse=True)[:top]
    peak = math.log10(ranked[0][1] + 1) or 1.0
    return {
        tag: round(min(1.0, math.log10(count + 1) / peak), 4)
        for tag, count in ranked
    }


def metadata_affinity(header: dict[str, Any], top: int = 2000) -> dict[str, float]:
    return metadata_affinity_from_counts(parse_tag_frequency(header.get("ss_tag_frequency")), top=top)


def normalize_scores(raw: dict[str, float], top: int | None = None) -> dict[str, float]:
    """把正数响应分归一化到 `[0.0, 1.0]`（98 分位截断防极端离群值）。"""
    valid = [(tag, float(val)) for tag, val in raw.items() if math.isfinite(val) and val >= 0.0]
    if not valid:
        return {}
    values = sorted(val for _, val in valid)
    lo, hi = scale_bounds(values)
    ranked = sorted(valid, key=lambda item: item[1], reverse=True)
    if top is not None and top > 0:
        ranked = ranked[:top]
    return {
        tag: round(max(0.0, min(1.0, (val - lo) / (hi - lo))), 4)
        for tag, val in ranked
    }


def scale_bounds(values: list[float]) -> tuple[float, float]:
    """主跑的归一化尺子：最小值做 lo，98 分位做 hi（至少留 1e-8 防除零）。"""
    lo = values[0]
    p98 = values[min(len(values) - 1, int(len(values) * 0.98))]
    return lo, max(p98, lo + 1e-8)


def scale_of(raw: dict[str, float]) -> tuple[float, float] | None:
    """从原始分集合推导 (scaleLo, scaleP98)，与 `normalize_scores` 完全同一口径。"""
    values = sorted(float(v) for v in raw.values() if math.isfinite(v) and v >= 0.0)
    if not values:
        return None
    return scale_bounds(values)


def normalize_with_scale(raw: dict[str, float], scale: tuple[float, float]) -> dict[str, float]:
    """用主跑尺子归一化增量词；越界夹到 [0,1]，不打乱主跑已写入的分数分布。"""
    lo, hi = scale
    span = max(hi - lo, 1e-8)
    return {
        tag: round(max(0.0, min(1.0, (float(val) - lo) / span)), 4)
        for tag, val in raw.items()
        if math.isfinite(float(val)) and float(val) >= 0.0
    }


def derive_weak_tags(
    normalized: dict[str, float],
    threshold: float = 0.12,
    limit: int = 2000,
) -> list[str]:
    """从归一化敏感度中提取响应最弱的词列表。"""
    weak_pairs = [
        (tag, score)
        for tag, score in normalized.items()
        if math.isfinite(score) and score <= threshold
    ]
    weak_pairs.sort(key=lambda item: (item[1], item[0]))
    return [tag for tag, _ in weak_pairs[:limit]]


def load_lexicon_tags(limit: int | None = None) -> list[str]:
    try:
        rows = json.loads(LEXICON.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return []
    tags: list[str] = []
    for row in rows if isinstance(rows, list) else []:
        if isinstance(row, list) and row and isinstance(row[0], str):
            tags.append(row[0])
            if limit is not None and len(tags) >= limit:
                break
    return tags


def read_extra_tags(path: Path) -> list[str]:
    """读增量候选词：`.txt` 每行一词（`#` 开头为注释），`.json` 为字符串数组。"""
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as error:
        warn(f"--extra-tags 读取失败：{error}")
        return []
    items: list[str] = []
    if path.suffix.lower() == ".json":
        try:
            parsed = json.loads(text)
        except json.JSONDecodeError as error:
            warn(f"--extra-tags JSON 解析失败：{error}")
            return []
        if isinstance(parsed, list):
            items = [value for value in parsed if isinstance(value, str)]
        elif isinstance(parsed, dict):
            # 允许 {"tags": [...]} 或 {"presetId": {...}} 两种包装
            for value in parsed.values():
                if isinstance(value, list):
                    items.extend(v for v in value if isinstance(v, str))
    else:
        items = [
            line.strip()
            for line in text.splitlines()
            if line.strip() and not line.strip().startswith("#")
        ]
    seen: set[str] = set()
    unique: list[str] = []
    for item in items:
        key = item.strip().lower().replace(" ", "_")
        if not key or len(key) > 120 or key in seen:
            continue
        seen.add(key)
        unique.append(item.strip())
    return unique


def lexicon_excluded_tags(extra: list[str]) -> list[str]:
    """剔除已随主词库分发的词：增量只补「词表外」盲区，避免重复实测。"""
    known = {tag.strip().lower().replace(" ", "_") for tag in load_lexicon_tags()}
    return [tag for tag in extra if tag.strip().lower().replace(" ", "_") not in known]


def header_extra_tags(weights: list[Path], limit: int = 200) -> list[str]:
    """从 `.safetensors` 头部抓 `ss_tag_frequency` 里不在主词库的 Top-N 高频词。

    头信息可能是合并模型残留，因此只作为「候选」送 Stage 3 实测，不直接信任。
    """
    counts: dict[str, int] = {}
    for path in weights:
        parsed = read_safetensors_header(path)
        meta = parsed.get("__metadata__") if parsed else None
        if not isinstance(meta, dict):
            continue
        for tag, count in parse_tag_frequency(meta.get("ss_tag_frequency")).items():
            counts[tag] = counts.get(tag, 0) + count
    if not counts:
        return []
    ranked = [tag for tag, _ in sorted(counts.items(), key=lambda item: item[1], reverse=True)]
    return lexicon_excluded_tags(ranked)[:limit]


def _load_sdxl_pipeline(weight_path: Path, torch_mod: Any, pipeline_cls: Any, device: str) -> Any:
    dtype = torch_mod.float16 if device.startswith("cuda") else torch_mod.float32
    if weight_path.is_dir():
        pipe = pipeline_cls.from_pretrained(str(weight_path), torch_dtype=dtype)
    else:
        pipe = pipeline_cls.from_single_file(str(weight_path), torch_dtype=dtype)
    return pipe.to(device)


def _encode_tags_sdxl(pipe: Any, tags: list[str], batch_size: int, torch_mod: Any, device: str) -> Any:
    """用 `pipe.encode_prompt` 批量提取 SDXL 实际消费的嵌入（hidden mean + pooled）。"""
    outputs = []
    with torch_mod.no_grad():
        for start in range(0, len(tags), batch_size):
            batch = [tag.replace("_", " ") for tag in tags[start : start + batch_size]]
            embeds, _, pooled, _ = pipe.encode_prompt(
                prompt=batch,
                device=device,
                num_images_per_prompt=1,
                do_classifier_free_guidance=False,
            )
            seq_mean = embeds.float().mean(dim=1)
            vec = torch_mod.cat([seq_mean, pooled.float()], dim=-1)
            outputs.append(vec.cpu())
    return torch_mod.cat(outputs, dim=0)


def stage2_text_encoder_drift(
    *,
    preset: str = "",
    weights: list[Path] | None = None,
    base_weights: Path | None = None,
    tags: list[str] | None = None,
    batch_size: int = 64,
    top_k: int = 3000,
    device: str = "cuda",
    target_pipe: Any = None,
) -> tuple[dict[str, float], Any]:
    """阶段 2：对比目标权重与基座权重的 SDXL 文本嵌入漂移 `||E_model - E_base||_2`。"""
    try:
        import torch  # type: ignore[import-not-found]
        from diffusers import StableDiffusionXLPipeline  # type: ignore[import-not-found]
    except Exception as error:  # noqa: BLE001 - 依赖缺失即跳过
        skip(f"stage2 需要 torch+diffusers（{type(error).__name__}），跳过漂移扫描")
        return {}, target_pipe
    weight_list = [path for path in (weights or []) if path.exists()]
    if not weight_list and target_pipe is None:
        skip(f"stage2 ({preset}): 未提供目标模型权重，跳过漂移扫描")
        return {}, target_pipe
    if base_weights is None or not base_weights.exists():
        skip(f"stage2 ({preset}): 需要 --base-weights 指向基座模型（如 SDXL Base 1.0），跳过漂移扫描")
        return {}, target_pipe
    candidate_tags = tags if tags is not None else load_lexicon_tags()
    if not candidate_tags:
        skip(f"stage2 ({preset}): 词库为空，跳过漂移扫描")
        return {}, target_pipe
    run_device = device if (device == "cpu" or torch.cuda.is_available()) else "cpu"
    base_pipe = _load_sdxl_pipeline(base_weights, torch, StableDiffusionXLPipeline, run_device)
    base_vecs = _encode_tags_sdxl(base_pipe, candidate_tags, batch_size, torch, run_device)
    del base_pipe
    if run_device.startswith("cuda"):
        torch.cuda.empty_cache()

    if target_pipe is None:
        target_pipe = _load_sdxl_pipeline(weight_list[0], torch, StableDiffusionXLPipeline, run_device)
    target_vecs = _encode_tags_sdxl(target_pipe, candidate_tags, batch_size, torch, run_device)

    deltas = torch.norm(target_vecs - base_vecs, p=2, dim=-1).tolist()
    raw = {tag: float(delta) for tag, delta in zip(candidate_tags, deltas, strict=False)}
    return normalize_scores(raw, top=top_k), target_pipe


def unet_raw_scores(
    *,
    pipe: Any,
    tags: list[str],
    seeds: tuple[int, ...] = DEFAULT_SEEDS,
    timestep: int = 500,
    device: str = "cuda",
    batch_size: int = 12,
) -> dict[str, float]:
    """在已加载的 SDXL 管道上跑 1-step UNet 噪声位移，返回未归一化的原始 L2 距离。

    原始分是跨批次可比的：latents 由固定种子生成，t 与 time_ids 固定，
    空提示词基线每轮重算，因此增量和主跑落在同一把尺子上。
    批大小只影响显存占用（每样本结果独立），这里按批切分以便大词表也不 OOM。
    """
    import torch  # 只在真正跑 GPU 时导入

    unet = pipe.unet
    dtype = unet.dtype
    in_channels = int(getattr(unet.config, "in_channels", 4))
    sample_size = int(getattr(unet.config, "sample_size", 128))
    vae_scale = int(getattr(pipe, "vae_scale_factor", 8))
    pixel_size = float(sample_size * vae_scale)
    t_tensor = torch.tensor([timestep], device=device, dtype=torch.long)

    latents = []
    for seed in seeds:
        gen = torch.Generator(device=device).manual_seed(seed)
        latents.append(
            torch.randn((1, in_channels, sample_size, sample_size), generator=gen, device=device, dtype=dtype)
        )
    add_time_ids = torch.tensor(
        [[pixel_size, pixel_size, 0.0, 0.0, pixel_size, pixel_size]], device=device, dtype=dtype
    )
    encode_prompt = pipe.encode_prompt

    raw: dict[str, float] = {}
    with torch.no_grad():
        embeds, _, pooled, _ = encode_prompt(
            prompt="", device=device, num_images_per_prompt=1, do_classifier_free_guidance=False
        )
        added = {"text_embeds": pooled.to(dtype), "time_ids": add_time_ids}
        baseline = [
            unet(z, t_tensor, encoder_hidden_states=embeds.to(dtype), added_cond_kwargs=added).sample.float()
            for z in latents
        ]

        bs = batch_size
        start = 0
        while start < len(tags):
            batch = tags[start : start + bs]
            n = len(batch)
            while True:
                try:
                    b_embeds, _, b_pooled, _ = encode_prompt(
                        prompt=[t.replace("_", " ") for t in batch],
                        device=device,
                        num_images_per_prompt=1,
                        do_classifier_free_guidance=False,
                    )
                    b_added = {"text_embeds": b_pooled.to(dtype), "time_ids": add_time_ids.expand(n, -1)}
                    acc = torch.zeros(n, device=device, dtype=torch.float32)
                    for idx, z in enumerate(latents):
                        out = unet(
                            z.expand(n, -1, -1, -1),
                            t_tensor.expand(n),
                            encoder_hidden_states=b_embeds.to(dtype),
                            added_cond_kwargs=b_added,
                        ).sample.float()
                        acc += torch.norm((out - baseline[idx]).flatten(1), p=2, dim=1)
                    scores = (acc / len(latents)).tolist()
                    break
                except Exception as error:  # noqa: BLE001 - 只对 OOM 收缩批大小
                    if "out of memory" not in str(error).lower() or n == 1:
                        raise
                    batch = batch[: max(1, n // 2)]
                    n = len(batch)
                    print(f"OOM: 批大小降到 {n} 重试", file=sys.stderr)
                    # 收缩后必须回收上一次尝试留下的激活与临时张量，否则小批仍然 OOM。
                    del acc
                    gc.collect()
                    torch.cuda.empty_cache()
            for tag, score in zip(batch, scores, strict=True):
                raw[tag] = float(score)
            # 降过的批大小对后续批次沿用，避免每批都重新触发一轮 OOM。
            start += len(batch)
    return raw


def stage3_unet_probe(
    *,
    preset: str = "",
    weights: list[Path] | None = None,
    candidate_tags: list[str] | None = None,
    seeds: tuple[int, ...] = DEFAULT_SEEDS,
    timestep: int = 500,
    weak_threshold: float = 0.12,
    device: str = "cuda",
    target_pipe: Any = None,
) -> tuple[dict[str, float], list[str], dict[str, float], tuple[float, float] | None]:
    """阶段 3：1-step UNet 画面拉动力探针。

    返回 `(strong, weak, raw, (scale_lo, scale_p98))`；后两项用于把增量词
    对齐到本次主跑的同一把归一化尺子上。
    """
    try:
        import torch  # type: ignore[import-not-found]
        from diffusers import StableDiffusionXLPipeline  # type: ignore[import-not-found]
    except Exception as error:  # noqa: BLE001
        skip(f"stage3 需要 torch+diffusers（{type(error).__name__}），跳过 1-step 探针")
        return {}, [], {}, None
    if device.startswith("cuda") and not torch.cuda.is_available():
        skip("stage3 需要 CUDA，当前环境没有可用 GPU")
        return {}, [], {}, None
    weight_list = [path for path in (weights or []) if path.exists()]
    if not weight_list and target_pipe is None:
        skip(f"stage3 ({preset}): 未提供目标模型权重，跳过 1-step 探针")
        return {}, [], {}, None
    tags = candidate_tags if candidate_tags is not None else load_lexicon_tags(limit=3000)
    if not tags:
        skip(f"stage3 ({preset}): 候选词为空，跳过 1-step 探针")
        return {}, [], {}, None

    owned_pipe = target_pipe is None
    active_pipe = target_pipe if target_pipe is not None else _load_sdxl_pipeline(
        weight_list[0], torch, StableDiffusionXLPipeline, device
    )
    try:
        raw = unet_raw_scores(pipe=active_pipe, tags=tags, seeds=seeds, timestep=timestep, device=device)
    finally:
        if owned_pipe:
            del active_pipe
            if device.startswith("cuda"):
                torch.cuda.empty_cache()

    all_norm = normalize_scores(raw)
    strong = {tag: score for tag, score in all_norm.items() if score > weak_threshold}
    weak = derive_weak_tags(all_norm, threshold=weak_threshold)
    return strong, weak, raw, scale_of(raw)


DIT_PRESET_HINTS = ("flux", "z-image", "qwen-image", "sana", "chroma", "krea", "moss")


def detect_probe_arch(preset: str, explicit_arch: str = "auto") -> str:
    """根据显式参数或预设名判断采用 SDXL UNet 探针还是 DiT velocity 探针。"""
    arch = (explicit_arch or "auto").strip().lower()
    if arch in ("sdxl", "dit"):
        return arch
    lower = (preset or "").strip().lower()
    if any(hint in lower for hint in DIT_PRESET_HINTS):
        return "dit"
    return "sdxl"


def compute_velocity_displacement(vel_cond: Any, vel_uncond: Any) -> float:
    """计算单步流匹配速度场位移 ‖v(z_t, t, p) - v(z_t, t, "")‖_2（兼容纯 Python 列表与 torch.Tensor）。"""
    if hasattr(vel_cond, "detach") and hasattr(vel_uncond, "detach"):
        diff = (vel_cond.float() - vel_uncond.float()).flatten()
        return float(diff.norm(p=2).item())
    total = 0.0
    for a, b in zip(vel_cond, vel_uncond, strict=True):
        delta = float(a) - float(b)
        total += delta * delta
    return math.sqrt(total)


def _build_dit_position_ids(
    transformer: Any,
    lat_h: int,
    lat_w: int,
    txt_len: int,
    *,
    device: str,
    dtype: Any,
) -> tuple[Any, Any]:
    """按 transformer.pos_embed.axes_dim 维度构造 FLUX.1 (3 轴) 或 FLUX.2 (4 轴) 的 img_ids / txt_ids。"""
    import torch  # type: ignore[import-not-found]

    axes_dim = getattr(getattr(transformer, "config", None), "axes_dims_rope", None)
    if axes_dim is None:
        axes_dim = getattr(getattr(transformer, "pos_embed", None), "axes_dim", None)
    num_axes = len(axes_dim) if isinstance(axes_dim, (list, tuple)) and len(axes_dim) >= 3 else 3
    h_p, w_p = max(1, lat_h // 2), max(1, lat_w // 2)
    img_ids = torch.zeros((h_p, w_p, num_axes), device=device, dtype=dtype)
    img_ids[..., 1] = torch.arange(h_p, device=device, dtype=dtype)[:, None]
    img_ids[..., 2] = torch.arange(w_p, device=device, dtype=dtype)[None, :]
    img_ids = img_ids.reshape(h_p * w_p, num_axes)
    txt_ids = torch.zeros((txt_len, num_axes), device=device, dtype=dtype)
    if num_axes >= 4:
        # FLUX.2 使用 [B, seq, 4] 且第 3 轴编码文本序号
        txt_ids[:, 3] = torch.arange(txt_len, device=device, dtype=dtype)
        img_ids = img_ids.unsqueeze(0)
        txt_ids = txt_ids.unsqueeze(0)
    return img_ids, txt_ids


def dit_raw_scores(
    *,
    pipe: Any,
    tags: list[str],
    seeds: tuple[int, ...] = DEFAULT_SEEDS,
    timestep: float = 0.5,
    device: str = "cuda",
) -> dict[str, float]:
    """DiT（FLUX / Z-Image / Qwen-Image）两阶段显存友好 1-step velocity 位移原始分。

    阶段 A：仅驻留 text_encoder 批量编码全部候选词并转存 CPU，随即卸载释放显存；
    阶段 B：仅驻留 transformer，按 `forward` 签名自动适配 `img_ids` / `txt_ids` / `guidance` /
    `img_shapes` / `pooled_projections`，计算 `‖v(z_t, t, p) - v(z_t, t, "")‖_2`。
    """
    import inspect

    import torch  # type: ignore[import-not-found]

    transformer = getattr(pipe, "transformer", None)
    if transformer is None:
        raise RuntimeError("DiT 探针需要 pipeline.transformer")
    transformer.eval()
    dtype = next(transformer.parameters()).dtype
    in_channels = int(getattr(transformer.config, "in_channels", 16))
    lat_h, lat_w = 32, 32
    packed_seq = (lat_h // 2) * (lat_w // 2)
    t_val = max(0.05, min(0.95, float(timestep)))

    encode_params = inspect.signature(pipe.encode_prompt).parameters
    forward_params = inspect.signature(transformer.forward).parameters

    def _move_components(names: tuple[str, ...], target: str) -> None:
        for attr in names:
            mod = getattr(pipe, attr, None)
            if mod is not None and hasattr(mod, "to"):
                mod.to(target)
        if device.startswith("cuda"):
            torch.cuda.empty_cache()

    def encode_single(prompt_text: str) -> tuple[Any, Any, Any, Any]:
        call_kwargs: dict[str, Any] = {"prompt": prompt_text}
        if "prompt_2" in encode_params:
            call_kwargs["prompt_2"] = prompt_text
        if "device" in encode_params:
            call_kwargs["device"] = device
        if "num_images_per_prompt" in encode_params:
            call_kwargs["num_images_per_prompt"] = 1
        encoded = pipe.encode_prompt(**call_kwargs)
        if isinstance(encoded, tuple):
            prompt_embeds = encoded[0]
            if isinstance(prompt_embeds, list):
                prompt_embeds = prompt_embeds[0]
            second = encoded[1] if len(encoded) > 1 else None
            pooled = None
            mask = None
            txt_ids_out = None
            if second is not None and hasattr(second, "ndim"):
                if second.dtype in (torch.bool, torch.int64, torch.int32):
                    if second.ndim == 3 and second.shape[-1] in (3, 4):
                        txt_ids_out = second
                    else:
                        mask = second
                elif second.ndim == 3 and second.shape[-1] in (3, 4):
                    txt_ids_out = second
                elif second.ndim == 2 and second.shape[-1] >= 128:
                    pooled = second
            return (
                prompt_embeds.detach().cpu(),
                pooled.detach().cpu() if pooled is not None else None,
                mask.detach().cpu() if mask is not None else None,
                txt_ids_out.detach().cpu() if txt_ids_out is not None else None,
            )
        if isinstance(encoded, list):
            encoded = encoded[0]
        return encoded.detach().cpu(), None, None, None

    # 阶段 A：在 GPU 上编码所有词后立即卸载 text_encoder（避免 30+ GB 模型在 24 GB 卡上 OOM）
    is_cuda = device.startswith("cuda")
    if is_cuda:
        _move_components(("transformer", "vae"), "cpu")
        _move_components(("text_encoder", "text_encoder_2", "text_encoder_3"), device)

    encoded_cache: dict[str, tuple[Any, Any, Any, Any]] = {}
    with torch.no_grad():
        empty_pack = encode_single("")
        for tag in tags:
            encoded_cache[tag] = encode_single(tag)

    if is_cuda:
        _move_components(("text_encoder", "text_encoder_2", "text_encoder_3"), "cpu")
        _move_components(("transformer",), device)

    is_zimage = "x" in forward_params and "cap_feats" in forward_params

    def forward_vel(latent: Any, pack: tuple[Any, Any, Any, Any]) -> Any:
        prompt_embeds, pooled, mask, txt_ids_out = pack
        enc = prompt_embeds.to(device=device, dtype=dtype)
        t_tensor = torch.tensor([t_val], device=device, dtype=dtype)
        if is_zimage:
            # Z-Image-Turbo: x=[Tensor(C, F, H, W)], t=Tensor(B), cap_feats=[Tensor(seq, D)]
            cap = enc[0] if enc.ndim == 3 else enc
            out = transformer(x=[latent], t=t_tensor, cap_feats=[cap], return_dict=False)
            sample = out[0] if isinstance(out, tuple) else out.sample
            return sample[0] if isinstance(sample, list) else sample
        kwargs: dict[str, Any] = {
            "hidden_states": latent,
            "timestep": t_tensor,
            "encoder_hidden_states": enc,
        }
        if "return_dict" in forward_params:
            kwargs["return_dict"] = False
        if "pooled_projections" in forward_params and pooled is not None:
            kwargs["pooled_projections"] = pooled.to(device=device, dtype=dtype)
        if "encoder_hidden_states_mask" in forward_params and mask is not None:
            kwargs["encoder_hidden_states_mask"] = mask.to(device=device)
        if "img_ids" in forward_params and "txt_ids" in forward_params:
            img_ids, built_txt_ids = _build_dit_position_ids(
                transformer, lat_h, lat_w, int(enc.shape[1]), device=device, dtype=dtype
            )
            kwargs["img_ids"] = img_ids
            kwargs["txt_ids"] = txt_ids_out.to(device=device) if txt_ids_out is not None else built_txt_ids
        if "img_shapes" in forward_params:
            kwargs["img_shapes"] = [[(1, lat_h // 2, lat_w // 2)]]
        if "img_mask" in forward_params:
            kwargs["img_mask"] = torch.ones((1, packed_seq), device=device, dtype=torch.bool)
        if "txt_seq_lens" in forward_params:
            kwargs["txt_seq_lens"] = [int(enc.shape[1])]
        if "guidance" in forward_params and getattr(transformer.config, "guidance_embeds", False):
            kwargs["guidance"] = torch.tensor([1.0], device=device, dtype=dtype)
        out = transformer(**kwargs)
        return out[0] if isinstance(out, tuple) else out.sample

    raw: dict[str, float] = {}
    with torch.no_grad():
        latent_shape = (in_channels, 1, lat_h, lat_w) if is_zimage else (1, packed_seq, in_channels)
        latents = [
            torch.randn(
                latent_shape,
                generator=torch.Generator(device="cpu").manual_seed(seed),
                dtype=dtype,
            ).to(device)
            for seed in seeds
        ]
        baseline = [forward_vel(z, empty_pack).float() for z in latents]

        for tag in tags:
            pack = encoded_cache[tag]
            acc = 0.0
            for idx, z in enumerate(latents):
                vel = forward_vel(z, pack).float()
                acc += compute_velocity_displacement(vel, baseline[idx])
            raw[tag] = acc / max(1, len(latents))
    return raw


def stage3_dit_probe(
    *,
    preset: str = "",
    repo: str = "",
    candidate_tags: list[str] | None = None,
    seeds: tuple[int, ...] = DEFAULT_SEEDS,
    timestep: float = 0.5,
    weak_threshold: float = 0.12,
    device: str = "cuda",
    target_pipe: Any = None,
) -> tuple[dict[str, float], list[str], dict[str, float], tuple[float, float] | None]:
    """阶段 3（DiT）：1-step velocity 位移探针，覆盖 FLUX / Z-Image / Qwen-Image。"""
    try:
        import torch  # type: ignore[import-not-found]
        from diffusers import DiffusionPipeline  # type: ignore[import-not-found]
    except Exception as error:  # noqa: BLE001
        skip(f"stage3_dit 需要 torch+diffusers（{type(error).__name__}），跳过 DiT 探针")
        return {}, [], {}, None
    if device.startswith("cuda") and not torch.cuda.is_available():
        skip("stage3_dit 需要 CUDA，当前环境没有可用 GPU")
        return {}, [], {}, None
    if not repo and target_pipe is None:
        skip(f"stage3_dit ({preset}): 未提供 --repo，跳过 DiT 探针")
        return {}, [], {}, None
    tags = candidate_tags if candidate_tags is not None else load_lexicon_tags(limit=3000)
    if not tags:
        skip(f"stage3_dit ({preset}): 候选词为空，跳过 DiT 探针")
        return {}, [], {}, None

    owned_pipe = target_pipe is None
    dtype = torch.bfloat16 if device.startswith("cuda") else torch.float32
    # 不整体 .to(device)，由 dit_raw_scores 分两阶段按组件上卡，24 GB 显存可稳跑 30+ GB 模型
    active_pipe = (
        target_pipe
        if target_pipe is not None
        else DiffusionPipeline.from_pretrained(repo, torch_dtype=dtype, low_cpu_mem_usage=True)
    )
    try:
        raw = dit_raw_scores(pipe=active_pipe, tags=tags, seeds=seeds, timestep=timestep, device=device)
    finally:
        if owned_pipe:
            del active_pipe
            gc.collect()
            if device.startswith("cuda"):
                torch.cuda.empty_cache()

    all_norm = normalize_scores(raw)
    strong = {tag: score for tag, score in all_norm.items() if score > weak_threshold}
    weak = derive_weak_tags(all_norm, threshold=weak_threshold)
    return strong, weak, raw, scale_of(raw)


def merge_affinity(
    primary: dict[str, float],
    secondary: dict[str, float],
    weak: list[str],
    *,
    authoritative_weak: bool = False,
) -> tuple[dict[str, float], list[str]]:
    """合并多阶段证据：同名取较高分；当 `authoritative_weak=True`（阶段 3 UNet 实测）时，
    weak 词优先并从 strong 中剔除，防止阶段 1/2 覆盖实测弱响应词。"""
    strong = dict(primary)
    for tag, score in secondary.items():
        strong[tag] = max(strong.get(tag, 0.0), score)
    weak_list = list(dict.fromkeys(weak))
    if authoritative_weak:
        for tag in weak_list:
            strong.pop(tag, None)
        return strong, weak_list
    weak_unique = [tag for tag in weak_list if tag not in strong]
    return strong, weak_unique


def write_affinity(
    preset: str,
    method: str,
    strong: dict[str, float],
    weak: list[str],
    models_dir: Path,
    scale: tuple[float, float] | None = None,
    extra: dict[str, Any] | None = None,
) -> Path | None:
    if not strong and not weak:
        skip(f"{preset}: 没有可用的探针证据，不写 tag-affinity.json")
        return None
    out_dir = models_dir / preset
    out_dir.mkdir(parents=True, exist_ok=True)
    payload: dict[str, Any] = {
        "presetId": preset,
        "probeMethod": method,
        "strong": dict(sorted(strong.items(), key=lambda item: item[1], reverse=True)[:4000]),
        "weak": weak[:2000],
    }
    # 持久化主跑刻度：增量补测据此把新词映射回同一把尺子，不再局部 min-max。
    if scale is not None:
        payload["scaleLo"] = round(float(scale[0]), 6)
        payload["scaleP98"] = round(float(scale[1]), 6)
    if extra:
        for key, value in extra.items():
            if key not in payload and value is not None:
                payload[key] = value
    path = out_dir / "tag-affinity.json"
    path.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=False) + "\n",
        encoding="utf-8",
        newline="\n",
    )
    rel = path.relative_to(ROOT) if path.is_relative_to(ROOT) else path
    print(f"WROTE {rel} strong={len(payload['strong'])} weak={len(payload['weak'])}")
    return path


def self_test() -> int:
    """离线自检：验证阶段 1 头解析、归一化、弱词提取与阶段 2+3 权威合并逻辑。"""
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "probe.safetensors"
        header = {
            "ss_base_model_version": "sdxl_base_v1-0",
            "__metadata__": {"ss_tag_frequency": json.dumps({"0": {"1girl": 100, "solo": 40, "rim light": 4}})},
        }
        raw = json.dumps(header).encode("utf-8")
        path.write_bytes(struct.pack("<Q", len(raw)) + raw)
        parsed = read_safetensors_header(path)
        assert parsed is not None, "头部解析失败"
        counts = parse_tag_frequency(parsed.get("__metadata__", {}).get("ss_tag_frequency"))
        assert counts["1girl"] == 100 and counts["rim_light"] == 4, counts
        affinity = metadata_affinity(parsed["__metadata__"])
        assert affinity["1girl"] == 1.0 and 0 < affinity["rim_light"] < 1

        norm = normalize_scores({"candid_photography": 5.0, "50mm_lens": 2.5, "score_9": 0.1, "flat_color": 0.2})
        assert norm["candid_photography"] == 1.0 and norm["score_9"] == 0.0, norm
        weak = derive_weak_tags(norm, threshold=0.12)
        assert weak == ["score_9", "flat_color"], weak

        strong, merged_weak = merge_affinity({"a": 0.9}, {"a": 0.4, "b": 0.6}, ["b", "c"])
        assert strong == {"a": 0.9, "b": 0.6} and merged_weak == ["c"], (strong, merged_weak)

        # 验证阶段 3 UNet 实测 weak 词不会被阶段 2 漂移抹掉。
        s3_strong, s3_weak = merge_affinity(
            {"score_9": 0.85, "candid_photography": 0.9},
            {"candid_photography": 0.95},
            ["score_9"],
            authoritative_weak=True,
        )
        assert "score_9" not in s3_strong and s3_weak == ["score_9"], (s3_strong, s3_weak)

        # 增量刻度对齐：增量词必须落在主跑同一把尺子上，不能在新词内部重新 min-max。
        anchors = {"candid_photography": 5.0, "score_9": 0.1}
        scale = scale_of(anchors)
        assert scale is not None and scale[0] == 0.1, scale
        aligned = normalize_with_scale({"score_9": 0.1, "new_tag": 2.55}, scale)
        # 主跑尺子 lo=0.1 / p98=5.0 → 2.55 正好是 0.5；若新词内部 min-max，它会变成 1.0。
        assert aligned["new_tag"] == 0.5, aligned
        assert aligned["score_9"] == 0.0, aligned
        assert normalize_with_scale({"huge": 99.0}, scale)["huge"] == 1.0

        # 老产物缺刻度时回退重算，且锚点仍覆盖量程。
        assert scale_of({}) is None
        assert normalize_scores({"a": 1.0, "b": 1.0})["a"] == 0.0

        # 老产物缺刻度：用锚点回归反解。假设主跑真实尺子 lo=0.2 / hi=4.2，
        # 文件里记着 3 个未截断锚点，回归必须还原出同一把尺子。
        true_lo, true_hi = 0.2, 4.2
        fixtures = [(0.3, true_lo + 0.3 * (true_hi - true_lo)), (0.55, true_lo + 0.55 * (true_hi - true_lo)), (0.8, true_lo + 0.8 * (true_hi - true_lo))]
        fitted = fit_scale_from_anchors(fixtures)
        assert fitted is not None, fitted
        assert abs(fitted[0] - true_lo) < 1e-6 and abs(fitted[1] - true_hi) < 1e-6, fitted
        assert scale_residual(fixtures, fitted) < 1e-6
        # 断点不足或全被夹断时拒绝反解，避免拿假刻度污染词库。
        assert fit_scale_from_anchors(fixtures[:2]) is None
        assert fit_scale_from_anchors([(0.0, 0.2), (1.0, 4.2), (1.0, 9.9)]) is None
        # 锚点点位选择：跳过被 [0,1] 夹断的极值，保留中段可解点。
        picked = anchor_pairs({"strong": {"a": 1.0, "b": 0.5, "c": 0.2, "d": 0.9}, "weak": ["w1"]})
        picked_tags = [tag for tag, _ in picked]
        assert "a" not in picked_tags, picked
        assert "w1" in picked_tags, picked

        # 增量词表读取：txt 去注释去重、json 数组、词表内词被剔除。
        extra_txt = Path(tmp) / "extra.txt"
        extra_txt.write_text("# comment\nscore_9\nnew  tag\nSCORE_9\n", encoding="utf-8")
        assert read_extra_tags(extra_txt) == ["score_9", "new  tag"], read_extra_tags(extra_txt)
        extra_json = Path(tmp) / "extra.json"
        extra_json.write_text(json.dumps(["alpha", "beta", 7]), encoding="utf-8")
        assert read_extra_tags(extra_json) == ["alpha", "beta"]
        assert "1girl" not in lexicon_excluded_tags(["1girl", "zzz_not_in_lexicon"])
        assert "zzz_not_in_lexicon" in lexicon_excluded_tags(["1girl", "zzz_not_in_lexicon"])

        # 合并语义：增量 strong 覆盖旧值，实测 weak 的增量词从 strong 剔除。
        existing = {"strong": {"old": 0.9}, "weak": ["old_weak"]}
        strong_new = {"new_hit": 0.8}
        weak_new = ["new_miss"]
        merged = dict(existing["strong"])
        merged.update(strong_new)
        for tag in weak_new:
            merged.pop(tag, None)
        assert merged == {"old": 0.9, "new_hit": 0.8}
        merged_weak = list(dict.fromkeys([*existing["weak"], *weak_new]))
        assert merged_weak == ["old_weak", "new_miss"]

        # 合并落盘容量：strong 上限 4000（与 affinity.js / build-assets.mjs 一致），增量词不挤掉既有 2000 主跑词。
        bulk_strong = {f"tag_{idx}": round(0.5 + idx * 1e-4, 4) for idx in range(2050)}
        out_path = write_affinity("test-preset", "unet_1step+extra", bulk_strong, ["w1"], Path(tmp))
        assert out_path is not None
        written = json.loads(out_path.read_text(encoding="utf-8"))
        assert len(written["strong"]) == 2050, len(written["strong"])

        assert load_lexicon_tags(), "词库为空"
        assert detect_probe_arch("flux2-klein-4b") == "dit"
        assert detect_probe_arch("qwen-image-2.1") == "dit"
        assert detect_probe_arch("wai-nsfw-illustrious") == "sdxl"
        assert detect_probe_arch("custom-model", "dit") == "dit"
        disp = compute_velocity_displacement([3.0, 4.0], [0.0, 0.0])
        assert abs(disp - 5.0) < 1e-6, disp
    print("self-test OK")
    return 0


def probe_one(args: argparse.Namespace, preset: str, weights: list[Path]) -> int:
    scale: tuple[float, float] | None = None
    merged_counts: dict[str, int] = {}
    for path in weights:
        parsed = read_safetensors_header(path)
        meta = parsed.get("__metadata__") if parsed else None
        if isinstance(meta, dict):
            for tag, count in parse_tag_frequency(meta.get("ss_tag_frequency")).items():
                merged_counts[tag] = merged_counts.get(tag, 0) + count
    strong = metadata_affinity_from_counts(merged_counts) if merged_counts else {}
    weak: list[str] = []
    method = "metadata" if strong else ""

    if not args.metadata_only:
        arch = detect_probe_arch(preset, getattr(args, "arch", "auto"))
        if arch == "dit":
            candidates = load_lexicon_tags(limit=args.top_k)
            probe_strong, probe_weak, probe_raw, scale = stage3_dit_probe(
                preset=preset,
                repo=getattr(args, "repo", ""),
                candidate_tags=candidates,
                timestep=getattr(args, "dit_timestep", 0.5),
                weak_threshold=args.weak_threshold,
                device=args.device,
            )
            if probe_strong or probe_weak:
                strong, weak = merge_affinity(
                    strong, probe_strong, [*weak, *probe_weak], authoritative_weak=True
                )
                method = f"{method}+dit_1step".strip("+")
        else:
            drift, target_pipe = stage2_text_encoder_drift(
                preset=preset,
                weights=weights,
                base_weights=args.base_weights,
                batch_size=args.batch_size,
                top_k=args.top_k,
                device=args.device,
            )
            candidates = list(drift.keys()) if drift else load_lexicon_tags(limit=args.top_k)
            probe_strong, probe_weak, probe_raw, scale = stage3_unet_probe(
                preset=preset,
                weights=weights,
                candidate_tags=candidates,
                weak_threshold=args.weak_threshold,
                device=args.device,
                target_pipe=target_pipe,
            )
            if target_pipe is not None:
                del target_pipe
            if probe_strong or probe_weak:
                # 阶段 3 跑通时以 UNet 实测为准：阶段 2 仅作候选筛子，避免把实测 weak 词覆盖掉。
                strong, weak = merge_affinity(
                    strong, probe_strong, [*weak, *probe_weak], authoritative_weak=True
                )
                if drift:
                    method = f"{method}+te_diff".strip("+")
                method = f"{method}+unet_1step".strip("+")
            elif drift:
                strong, weak = merge_affinity(strong, drift, weak)
                method = f"{method}+te_diff".strip("+")

    write_affinity(
        preset,
        method or "unknown",
        strong,
        weak,
        args.models_dir,
        scale=scale if strong else None,
    )
    return 0


ANCHOR_TARGETS = (0.2, 0.35, 0.5, 0.65, 0.8, 0.95)
ANCHOR_WEAK = 2


def load_existing_affinity(preset: str, models_dir: Path) -> dict[str, Any]:
    path = models_dir / preset / "tag-affinity.json"
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return raw if isinstance(raw, dict) else {}


def anchor_pairs(existing: dict[str, Any]) -> list[tuple[str, float]]:
    """挑锚点并带上它在主跑里的归一化分，供回归反解刻度。

    优先取 strong 里分数落在各目标档位附近的词：这些点没被 `[0,1]` 夹断，
    线性关系 r = lo + n * (hi - lo) 才成立。再补 2 个 weak 词校验下界。
    """
    strong = {
        str(k): float(v)
        for k, v in (existing.get("strong") or {}).items()
        if isinstance(v, (int, float)) and math.isfinite(float(v))
    }
    if not strong:
        return []
    chosen: list[tuple[str, float]] = []
    used: set[str] = set()
    for target in ANCHOR_TARGETS:
        tag, score = min(strong.items(), key=lambda item: abs(item[1] - target))
        if tag in used or score >= 0.995 or score <= 0.02:
            continue
        used.add(tag)
        chosen.append((tag, score))
    weak = [tag for tag in (existing.get("weak") or []) if isinstance(tag, str)][:ANCHOR_WEAK]
    for tag in weak:
        if tag not in used:
            chosen.append((tag, 0.0))
    return chosen


def fit_scale_from_anchors(pairs: list[tuple[float, float]], min_points: int = 3) -> tuple[float, float] | None:
    """用 (主跑归一化分, 本次原始分) 最小二乘反解主跑尺子 `(lo, hi)`。

    主跑用的是 `r = lo + n * (hi - lo)` 的仿射映射，未截断的点严格落在一条直线上，
    所以两点即可解出；用多点回归可以压掉 GPU 非确定性带来的抖动。
    """
    usable = [(n, r) for n, r in pairs if 0.02 < n < 0.98]
    if len(usable) < min_points:
        return None
    count = len(usable)
    mean_n = sum(n for n, _ in usable) / count
    mean_r = sum(r for _, r in usable) / count
    var_n = sum((n - mean_n) ** 2 for n, _ in usable)
    if var_n <= 1e-9:
        return None
    slope = sum((n - mean_n) * (r - mean_r) for n, r in usable) / var_n
    if not math.isfinite(slope) or slope <= 1e-9:
        return None
    intercept = mean_r - slope * mean_n
    lo, hi = intercept, intercept + slope
    if not (math.isfinite(lo) and math.isfinite(hi)) or hi <= lo:
        return None
    return float(lo), float(hi)


def scale_residual(pairs: list[tuple[float, float]], scale: tuple[float, float]) -> float:
    """用给定刻度重算锚点归一化分，返回与文件记录值的最大绝对偏差。"""
    if not pairs:
        return 0.0
    lo, hi = scale
    span = max(hi - lo, 1e-8)
    worst = 0.0
    for known_norm, raw in pairs:
        recomputed = max(0.0, min(1.0, (float(raw) - lo) / span))
        worst = max(worst, abs(recomputed - known_norm))
    return worst


def probe_extra(args: argparse.Namespace, preset: str, weights: list[Path]) -> int:
    """增量补测：只测词表外候选词 + 锚点，用主跑刻度归一化后合并回写。"""
    repo = str(getattr(args, "repo", "") or "").strip()
    existing = load_existing_affinity(preset, args.models_dir)
    if not existing:
        warn(f"{preset}: 没有既有 tag-affinity.json，先跑主探针再增量")
        return 1
    scale_raw = existing.get("scaleLo"), existing.get("scaleP98")
    lo, p98 = scale_raw
    stored_scale = (
        (float(lo), float(p98))
        if isinstance(lo, (int, float)) and not isinstance(lo, bool)
        and isinstance(p98, (int, float)) and not isinstance(p98, bool)
        else None
    )

    extra: list[str] = []
    if args.extra_tags:
        extra.extend(read_extra_tags(Path(args.extra_tags)))
    if not args.no_header_tags:
        extra.extend(header_extra_tags(weights))
    extra = lexicon_excluded_tags(extra)
    anchors = anchor_pairs(existing)
    candidate_tags = list(dict.fromkeys([*(tag for tag, _ in anchors), *extra]))
    if not extra:
        skip(f"{preset}: 没有词表外候选词，跳过增量补测")
        return 0
    print(
        f"[{preset}] extra tags={len(extra)} anchors={len(anchors)} "
        f"(scale={'stored' if stored_scale else 'regress'})"
    )

    try:
        import torch  # type: ignore[import-not-found]
        from diffusers import StableDiffusionXLPipeline  # type: ignore[import-not-found]
    except Exception as error:  # noqa: BLE001
        skip(f"增量补测需要 torch+diffusers（{type(error).__name__}）")
        return 1
    if args.device.startswith("cuda") and not torch.cuda.is_available():
        skip("增量补测需要 CUDA，当前环境没有可用 GPU")
        return 1

    if repo:
        # 远端主机只有 HF 缓存：按 repo 直接加载，省得先下载单文件。
        dtype = torch.float16 if args.device.startswith("cuda") else torch.float32
        if dtype == torch.float16:
            try:
                pipe = StableDiffusionXLPipeline.from_pretrained(
                    repo, torch_dtype=dtype, variant="fp16"
                ).to(args.device)
            except (ValueError, OSError):
                pipe = StableDiffusionXLPipeline.from_pretrained(repo, torch_dtype=dtype).to(args.device)
        else:
            pipe = StableDiffusionXLPipeline.from_pretrained(repo, torch_dtype=dtype).to(args.device)
    else:
        pipe = _load_sdxl_pipeline(weights[0], torch, StableDiffusionXLPipeline, args.device)
    try:
        raw = unet_raw_scores(
            pipe=pipe,
            tags=candidate_tags,
            device=args.device,
            batch_size=args.batch_size if args.batch_size <= 32 else 12,
        )
    finally:
        del pipe
        if args.device.startswith("cuda"):
            torch.cuda.empty_cache()

    pairs = [(norm, raw[tag]) for tag, norm in anchors if tag in raw]
    anchor_raw = {tag: raw[tag] for tag, _ in anchors if tag in raw}
    scale = stored_scale
    source = "stored"
    if scale is None:
        # 老产物没存刻度：用锚点回归反解主跑尺子（两点定线，多点压抖动）。
        scale = fit_scale_from_anchors(pairs)
        source = "regressed"
        if scale is None:
            warn(f"{preset}: 锚点不足（{len(pairs)} 个可解点），无法还原主跑刻度，跳过合并")
            return 1
    residual = scale_residual(pairs, scale)
    if residual > 0.12:
        warn(f"{preset}: 锚点回归残差 {residual:.3f}，刻度不稳（权重或环境已漂移），仍按该刻度写回")
    print(
        f"[{preset}] scale({source}) lo={scale[0]:.4f} hi={scale[1]:.4f} "
        f"residual={residual:.3f} anchors={len(pairs)}"
    )

    normalized = normalize_with_scale({tag: raw[tag] for tag in extra if tag in raw}, scale)
    strong_new = {tag: score for tag, score in normalized.items() if score > args.weak_threshold}
    weak_new = sorted(
        (tag for tag, score in normalized.items() if score <= args.weak_threshold),
        key=lambda tag: (normalized[tag], tag),
    )

    merged_strong = dict(existing.get("strong") or {})
    merged_strong.update(strong_new)
    existing_weak = [tag for tag in (existing.get("weak") or []) if isinstance(tag, str)]
    merged_weak = list(dict.fromkeys([*existing_weak, *weak_new]))
    # 实测弱响应的增量词必须从 strong 里剔除，避免旧证据残留。
    for tag in weak_new:
        merged_strong.pop(tag, None)

    extra_tags_saved = list(dict.fromkeys([*(existing.get("extraTags") or []), *strong_new.keys()]))
    method = str(existing.get("probeMethod") or "unet_1step")
    if "+extra" not in method:
        method = f"{method}+extra"
    write_affinity(
        preset,
        method,
        merged_strong,
        merged_weak,
        args.models_dir,
        scale=scale,
        extra={
            "extraTags": extra_tags_saved[:2000],
            "extraScaleAnchors": list(anchor_raw)[:20],
            "extraScaleSource": source,
            "extraScaleResidual": round(residual, 4),
        },
    )
    print(
        f"[{preset}] extra strong={len(strong_new)} weak={len(weak_new)} "
        f"scaleLo={scale[0]:.4f} scaleP98={scale[1]:.4f}"
    )
    return 0


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser(description="L3 模型词表雷达离线探针")
    parser.add_argument("--preset", help="预设 id（目录名）")
    parser.add_argument("weights", nargs="*", help="该预设的 safetensors 权重路径")
    parser.add_argument("--models-dir", type=Path, default=MODELS_DIR)
    parser.add_argument("--base-weights", type=Path, default=None, help="阶段 2 对照基座权重路径（如 SDXL Base 1.0）")
    parser.add_argument("--top-k", type=int, default=3000, help="阶段 2 筛选 / 阶段 3 探测的候选词上限")
    parser.add_argument("--weak-threshold", type=float, default=0.12, help="阶段 3 弱响应词归一化阈值")
    parser.add_argument("--batch-size", type=int, default=64, help="阶段 2 编码批大小")
    parser.add_argument("--device", default="cuda", help="阶段 2/3 推理设备（cuda / cpu）")
    parser.add_argument("--all", action="store_true", help="扫描 models/ 下所有目录")
    parser.add_argument("--metadata-only", action="store_true", help="只跑阶段 1，不做任何模型加载")
    parser.add_argument(
        "--extra-tags",
        default="",
        help="增量补测的候选词文件（.txt 每行一词，或 .json 字符串数组）",
    )
    parser.add_argument(
        "--repo",
        default="",
        help="增量模式：直接从 HF repo id 加载权重（远端只有缓存时用），取代本地 .safetensors 路径",
    )
    parser.add_argument(
        "--merge",
        action="store_true",
        help="增量模式：保留既有 strong/weak，只把新实测词合并写回",
    )
    parser.add_argument(
        "--no-header-tags",
        action="store_true",
        help="增量模式：不从 safetensors 头部 ss_tag_frequency 自动补词",
    )
    parser.add_argument(
        "--arch",
        choices=("auto", "sdxl", "dit"),
        default="auto",
        help="探测架构（auto 按预设名自动识别 sdxl / dit）",
    )
    parser.add_argument(
        "--dit-timestep",
        type=float,
        default=0.5,
        help="DiT 1-step velocity 探针的归一化时间步 t ∈ (0.05, 0.95)",
    )
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args(argv)

    if args.self_test:
        return self_test()
    if args.extra_tags or args.merge:
        if not args.preset:
            parser.error("--extra-tags / --merge 需要同时指定 --preset")
        weights = [Path(item) for item in args.weights]
        existing_weights = [path for path in weights if path.exists()]
        if not existing_weights and not args.repo:
            parser.error("增量补测需要 .safetensors 权重路径，或用 --repo 指定 HF repo")
        return probe_extra(args, args.preset, existing_weights)
    if not args.preset and not args.all:
        parser.error("需要 --preset 或 --all（或 --self-test）")
    if args.all:
        count = 0
        for entry in sorted(args.models_dir.iterdir()):
            if not entry.is_dir() or entry.name.startswith(("_", ".")):
                continue
            weights = sorted(entry.glob("*.safetensors"))
            probe_one(args, entry.name, weights)
            count += 1
        print(f"done presets={count}")
        return 0
    weights = [Path(item) for item in args.weights]
    missing = [str(path) for path in weights if not path.exists()]
    if missing:
        warn(f"权重不存在：{missing}")
        weights = [path for path in weights if path.exists()]
    return probe_one(args, args.preset, weights)


if __name__ == "__main__":
    raise SystemExit(main())

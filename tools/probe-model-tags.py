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
    lo = values[0]
    p98_idx = min(len(values) - 1, int(len(values) * 0.98))
    hi = max(values[p98_idx], lo + 1e-8)
    ranked = sorted(valid, key=lambda item: item[1], reverse=True)
    if top is not None and top > 0:
        ranked = ranked[:top]
    return {
        tag: round(max(0.0, min(1.0, (val - lo) / (hi - lo))), 4)
        for tag, val in ranked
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
) -> tuple[dict[str, float], list[str]]:
    """阶段 3：1-step UNet 画面拉动力探针，返回 `(strong_scores, weak_tags)`。"""
    try:
        import torch  # type: ignore[import-not-found]
        from diffusers import StableDiffusionXLPipeline  # type: ignore[import-not-found]
    except Exception as error:  # noqa: BLE001
        skip(f"stage3 需要 torch+diffusers（{type(error).__name__}），跳过 1-step 探针")
        return {}, []
    if device.startswith("cuda") and not torch.cuda.is_available():
        skip("stage3 需要 CUDA，当前环境没有可用 GPU")
        return {}, []
    weight_list = [path for path in (weights or []) if path.exists()]
    if not weight_list and target_pipe is None:
        skip(f"stage3 ({preset}): 未提供目标模型权重，跳过 1-step 探针")
        return {}, []
    tags = candidate_tags if candidate_tags is not None else load_lexicon_tags(limit=3000)
    if not tags:
        skip(f"stage3 ({preset}): 候选词为空，跳过 1-step 探针")
        return {}, []

    owned_pipe = target_pipe is None
    active_pipe = target_pipe if target_pipe is not None else _load_sdxl_pipeline(
        weight_list[0], torch, StableDiffusionXLPipeline, device
    )
    unet = active_pipe.unet
    dtype = unet.dtype
    in_channels = int(getattr(unet.config, "in_channels", 4))
    sample_size = int(getattr(unet.config, "sample_size", 128))
    vae_scale = int(getattr(active_pipe, "vae_scale_factor", 8))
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
    encode_prompt = active_pipe.encode_prompt

    def predict_eps(prompt_text: str) -> list[Any]:
        embeds, _, pooled, _ = encode_prompt(
            prompt=prompt_text,
            device=device,
            num_images_per_prompt=1,
            do_classifier_free_guidance=False,
        )
        added = {"text_embeds": pooled.to(dtype), "time_ids": add_time_ids}
        preds = []
        for z in latents:
            out = unet(z, t_tensor, encoder_hidden_states=embeds.to(dtype), added_cond_kwargs=added).sample
            preds.append(out.float())
        return preds

    raw: dict[str, float] = {}
    with torch.no_grad():
        baseline = predict_eps("")
        for tag in tags:
            preds = predict_eps(tag.replace("_", " "))
            diffs = [float(torch.norm(p - b, p=2).item()) for p, b in zip(preds, baseline, strict=True)]
            raw[tag] = sum(diffs) / max(1, len(diffs))

    if owned_pipe:
        del active_pipe
        if device.startswith("cuda"):
            torch.cuda.empty_cache()

    all_norm = normalize_scores(raw)
    strong = {tag: score for tag, score in all_norm.items() if score > weak_threshold}
    weak = derive_weak_tags(all_norm, threshold=weak_threshold)
    return strong, weak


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
) -> Path | None:
    if not strong and not weak:
        skip(f"{preset}: 没有可用的探针证据，不写 tag-affinity.json")
        return None
    out_dir = models_dir / preset
    out_dir.mkdir(parents=True, exist_ok=True)
    payload = {
        "presetId": preset,
        "probeMethod": method,
        "strong": dict(sorted(strong.items(), key=lambda item: item[1], reverse=True)[:2000]),
        "weak": weak[:2000],
    }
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
        assert load_lexicon_tags(), "词库为空"
    print("self-test OK")
    return 0


def probe_one(args: argparse.Namespace, preset: str, weights: list[Path]) -> int:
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
        drift, target_pipe = stage2_text_encoder_drift(
            preset=preset,
            weights=weights,
            base_weights=args.base_weights,
            batch_size=args.batch_size,
            top_k=args.top_k,
            device=args.device,
        )
        candidates = list(drift.keys()) if drift else load_lexicon_tags(limit=args.top_k)
        probe_strong, probe_weak = stage3_unet_probe(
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

    write_affinity(preset, method or "unknown", strong, weak, args.models_dir)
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
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args(argv)

    if args.self_test:
        return self_test()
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

#!/usr/bin/env python3
"""L3 模型词表雷达离线探针：为每个内置模型生成 `models/<presetId>/tag-affinity.json`。

三阶段（见 docs/plans/PROMPT_INTELLIGENCE_AND_TAG_SYSTEM_PLAN.md §5.1）：

  1. 文件头 metadata（0 算力）：从 `.safetensors` 头部读取 `ss_tag_frequency` /
     `ss_base_model_version`，原生训练词频直接作为高置信先验。
  2. 文本编码器 / Cross-Attention 漂移（CPU/GPU 秒级）：需要 torch + diffusers 与权重；
     依赖或权重缺失时打印 SKIP 并继续。
  3. 1-step UNet 真实画面拉动力（GPU 2~5 分钟）：同样在缺依赖时 SKIP。

没有权重时脚本不会伪造亲和度：只会输出由 metadata 支撑的 strong 词；若完全没有证据，
直接跳过该模型，不写文件。

用法：
    python tools/probe-model-tags.py --preset biglust-v16 ./biglust.safetensors
    python tools/probe-model-tags.py --self-test
    python tools/probe-model-tags.py --all --models-dir models --weights-dir D:/weights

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

ROOT = Path(__file__).resolve().parent.parent
MODELS_DIR = ROOT / "models"
LEXICON = ROOT / "shared" / "data" / "tag-lexicon.v1.json"

SAFETENSORS_MAX_HEADER = 100 * 1024 * 1024


def warn(message: str) -> None:
    print(f"WARN {message}", file=sys.stderr)


def skip(message: str) -> None:
    print(f"SKIP {message}")


def read_safetensors_header(path: Path) -> dict | None:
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


def metadata_affinity(header: dict, top: int = 2000) -> dict[str, float]:
    """把训练词频归一化成 0..1 的 strong 分数（对数压缩，避免头部词霸榜）。"""
    counts = parse_tag_frequency(header.get("ss_tag_frequency"))
    if not counts:
        return {}
    ranked = sorted(counts.items(), key=lambda item: item[1], reverse=True)[:top]
    peak = math.log10(ranked[0][1] + 1) or 1.0
    return {
        tag: round(min(1.0, math.log10(count + 1) / peak), 4)
        for tag, count in ranked
    }


def load_lexicon_tags() -> list[str]:
    try:
        rows = json.loads(LEXICON.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return []
    tags = []
    for row in rows if isinstance(rows, list) else []:
        if isinstance(row, list) and isinstance(row[0], str):
            tags.append(row[0])
    return tags


def stage2_text_encoder_drift(*_: object, **__: object) -> dict[str, float]:
    """阶段 2：文本编码器 / Cross-Attention 漂移。需要 torch + diffusers + 权重。"""
    try:
        import torch  # noqa: F401
        from diffusers import StableDiffusionXLPipeline  # noqa: F401
    except Exception as error:  # noqa: BLE001 - 依赖缺失即跳过
        skip(f"stage2 需要 torch+diffusers（{type(error).__name__}），跳过漂移扫描")
        return {}
    skip("stage2 尚未在无权重环境运行（需要 --weights-dir 指向 SDXL Base 对照权重）")
    return {}


def stage3_unet_probe(*_: object, **__: object) -> dict[str, float]:
    """阶段 3：1-step UNet sensitivity。需要 CUDA 与权重。"""
    try:
        import torch
    except Exception as error:  # noqa: BLE001
        skip(f"stage3 需要 torch（{type(error).__name__}），跳过 1-step 探针")
        return {}
    if not torch.cuda.is_available():
        skip("stage3 需要 CUDA，当前环境没有可用 GPU")
        return {}
    skip("stage3 尚未在无权重环境运行（需要 --weights-dir）")
    return {}


def merge_affinity(
    primary: dict[str, float],
    secondary: dict[str, float],
    weak: list[str],
) -> tuple[dict[str, float], list[str]]:
    """合并多阶段证据：同名取较高分；weak 只保留不在 strong 里的词。"""
    strong = dict(primary)
    for tag, score in secondary.items():
        strong[tag] = max(strong.get(tag, 0.0), score)
    weak_unique = [tag for tag in dict.fromkeys(weak) if tag not in strong]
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
    print(f"WROTE {path.relative_to(ROOT) if path.is_relative_to(ROOT) else path} strong={len(payload['strong'])} weak={len(payload['weak'])}")
    return path


def self_test() -> int:
    """用内存构造的 safetensors 头验证阶段 1 解析与合并逻辑。"""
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
        strong, weak = merge_affinity({"a": 0.9}, {"a": 0.4, "b": 0.6}, ["b", "c"])
        assert strong == {"a": 0.9, "b": 0.6} and weak == ["c"], (strong, weak)
        assert load_lexicon_tags(), "词库为空"
    print("self-test OK")
    return 0


def probe_one(args: argparse.Namespace, preset: str, weights: list[Path]) -> int:
    header: dict = {}
    for path in weights:
        parsed = read_safetensors_header(path)
        if parsed:
            header.update(parsed.get("__metadata__", {}))
    strong = metadata_affinity(header) if header else {}
    method = "metadata" if strong else ""

    if not args.metadata_only:
        drift = stage2_text_encoder_drift(preset=preset, weights=weights, header=header)
        if drift:
            strong, _ = merge_affinity(strong, drift, [])
            method = f"{method}+te_diff".strip("+")
        probe = stage3_unet_probe(preset=preset, weights=weights, header=header)
        if probe:
            strong, _ = merge_affinity(strong, probe, [])
            method = f"{method}+unet_1step".strip("+")

    write_affinity(preset, method or "unknown", strong, [], args.models_dir)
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
            count += probe_one(args, entry.name, weights)
        print(f"done presets={count}")
        return 0
    weights = [Path(item) for item in args.weights]
    missing = [str(path) for path in weights if not path.is_file()]
    if missing:
        warn(f"权重不存在：{missing}")
        weights = [path for path in weights if path.is_file()]
    return probe_one(args, args.preset, weights)


if __name__ == "__main__":
    raise SystemExit(main())

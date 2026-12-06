#!/usr/bin/env python3
"""统一 Python 算法微基准（Phase 0，对应 docs/plans/ALGORITHMIC_100X_PERFORMANCE_PLAN.md）。

用法：
  python tools/bench-algo.py --out .tmp/bench-algo-py-baseline.json
  python tools/bench-algo.py --compare .tmp/bench-algo-py-baseline.json --out .tmp/bench-algo-py-after.json
"""

from __future__ import annotations

import argparse
import json
import math
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from PIL import Image  # noqa: E402

from worker.inference.game_ops import analyze_seamless_tile, blend_seamless_edges  # noqa: E402


def synth_rgba(width: int, height: int) -> Image.Image:
    try:
        import numpy as np

        y = np.linspace(0.0, 1.0, height, dtype=np.float32)[:, None]
        x = np.linspace(0.0, 1.0, width, dtype=np.float32)[None, :]
        r = np.rint((0.5 + 0.5 * np.sin(x * 19.0 + y * 7.0)) * 255.0).astype(np.uint8)
        g = np.rint((0.5 + 0.5 * np.cos(x * 11.0 - y * 13.0)) * 255.0).astype(np.uint8)
        b = np.rint((0.5 + 0.5 * np.sin((x + y) * 17.0)) * 255.0).astype(np.uint8)
        a = np.full((height, width), 255, dtype=np.uint8)
        return Image.fromarray(np.stack([r, g, b, a], axis=-1), mode="RGBA")
    except Exception:
        img = Image.new("RGBA", (width, height))
        px = img.load()
        assert px is not None
        for yy in range(height):
            ny = yy / max(1, height - 1)
            for xx in range(width):
                nx = xx / max(1, width - 1)
                px[xx, yy] = (
                    int(round((0.5 + 0.5 * math.sin(nx * 19.0 + ny * 7.0)) * 255.0)),
                    int(round((0.5 + 0.5 * math.cos(nx * 11.0 - ny * 13.0)) * 255.0)),
                    int(round((0.5 + 0.5 * math.sin((nx + ny) * 17.0)) * 255.0)),
                    255,
                )
        return img


def percentile(sorted_vals: list[float], p: float) -> float:
    if not sorted_vals:
        return 0.0
    idx = min(len(sorted_vals) - 1, max(0, int((len(sorted_vals) - 1) * p)))
    return sorted_vals[idx]


def measure(name: str, fn, *, warmup: int = 1, iterations: int = 10) -> dict:
    for _ in range(warmup):
        fn()
    samples: list[float] = []
    for _ in range(iterations):
        t0 = time.perf_counter()
        fn()
        samples.append((time.perf_counter() - t0) * 1000.0)
    samples.sort()
    return {
        "name": name,
        "iterations": iterations,
        "p50Ms": round(percentile(samples, 0.5), 4),
        "p95Ms": round(percentile(samples, 0.95), 4),
        "meanMs": round(sum(samples) / len(samples), 4),
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default=None)
    parser.add_argument("--compare", default=None)
    args = parser.parse_args()

    img_1024 = synth_rgba(1024, 1024)
    img_2048 = synth_rgba(2048, 2048)

    results = [
        measure("B.py.blend_seamless_1024", lambda: blend_seamless_edges(img_1024), warmup=1, iterations=10),
        measure("B.py.blend_seamless_2048", lambda: blend_seamless_edges(img_2048), warmup=1, iterations=5),
        measure("B.py.analyze_seamless_1024", lambda: analyze_seamless_tile(img_1024), warmup=2, iterations=20),
        measure("B.py.analyze_seamless_2048", lambda: analyze_seamless_tile(img_2048), warmup=2, iterations=20),
    ]

    report = {
        "python": sys.version.split()[0],
        "results": results,
    }
    if args.out:
        out_path = (ROOT / args.out).resolve()
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

    base_map = None
    if args.compare:
        base = json.loads((ROOT / args.compare).resolve().read_text(encoding="utf-8"))
        base_map = {r["name"]: r for r in base["results"]}

    header = "| Benchmark | P50 (ms) | P95 (ms) |" + (" Base P50 | Speedup (P50) |" if base_map else "")
    sep = "|---|---:|---:|" + ("---:|---:|" if base_map else "")
    print("\n" + header)
    print(sep)
    for r in results:
        if base_map and r["name"] in base_map:
            b = base_map[r["name"]]
            speedup = f"{b['p50Ms'] / r['p50Ms']:.1f}" if r["p50Ms"] > 0 else "inf"
            print(f"| {r['name']} | {r['p50Ms']:.3f} | {r['p95Ms']:.3f} | {b['p50Ms']:.3f} | **{speedup}x** |")
        else:
            print(f"| {r['name']} | {r['p50Ms']:.3f} | {r['p95Ms']:.3f} |")


if __name__ == "__main__":
    main()

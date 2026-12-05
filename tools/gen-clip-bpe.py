#!/usr/bin/env python3
"""生成 `shared/data/clip-bpe.json`：SDXL / SD1.5 文本编码器用的 CLIP BPE 词表。

来源：HuggingFace `openai/clip-vit-large-patch14` 的 `tokenizer.json`
（49,408 token / 48,894 合并规则）。产物用于 `shared/clip-tokens.js` 做
75-token 预算计算，与 Python `CLIPTokenizer.encode()` 逐 id 对齐。

只在词表来源升级时重跑；产物已 vendored 提交。

用法：
    python tools/gen-clip-bpe.py [tokenizer.json 路径]

依赖：仅标准库；默认从本机 HuggingFace 缓存读取（可用 `huggingface_hub` 下载）。
"""

from __future__ import annotations

import gzip
import io
import json
import os
import glob

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "shared", "data", "clip-bpe.json")


def default_tokenizer_path() -> str:
    pattern = os.path.join(
        os.path.expanduser("~"), ".cache", "huggingface", "hub",
        "models--openai--clip-vit-large-patch14", "snapshots", "*", "tokenizer.json",
    )
    hits = sorted(glob.glob(pattern))
    if not hits:
        raise SystemExit("找不到 CLIP tokenizer.json；请先下载或作为参数传入")
    return hits[-1]


def main(argv: list[str]) -> None:
    path = argv[1] if len(argv) > 1 else default_tokenizer_path()
    with io.open(path, encoding="utf-8") as handle:
        tokenizer = json.load(handle)
    vocab = tokenizer["model"]["vocab"]
    tokens = [token for token, _ in sorted(vocab.items(), key=lambda item: item[1])]
    merges = tokenizer["model"]["merges"]
    # 词表按换行、合并项按 \u001f 分隔：两者都不会出现在 token 内部，体积最小。
    payload = json.dumps(
        {"v": 1, "n": len(tokens), "vocab": "\n".join(tokens), "merges": "\u001f".join(merges)},
        ensure_ascii=False,
        separators=(",", ":"),
    )
    with io.open(OUT, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(payload)
    raw = payload.encode("utf-8")
    print(f"clip-bpe.json tokens={len(tokens)} merges={len(merges)} raw={len(raw)} gzip={len(gzip.compress(raw, 9))}")


if __name__ == "__main__":
    import sys

    main(sys.argv)

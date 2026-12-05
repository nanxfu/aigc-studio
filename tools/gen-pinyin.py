#!/usr/bin/env python3
"""生成 `shared/data/pinyin.json`：汉字 → 拼音（不含声调），供词库附加拼音首字母。

这不是 CI 步骤：产物已 vendored 提交，只有词库输入变化时才需要重跑。

用法：
    python tools/gen-pinyin.py

依赖：`pypinyin`（仅本机生成时需要）。
"""

from __future__ import annotations

import csv
import glob
import io
import json
import os

from pypinyin import Style, pinyin

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "tools", "data")
OUT = os.path.join(ROOT, "shared", "data", "pinyin.json")


def zh_columns() -> set[str]:
    chars: set[str] = set()
    for path in sorted(glob.glob(os.path.join(DATA, "danbooru-zh", "*.csv"))):
        with io.open(path, encoding="utf-8", newline="") as handle:
            reader = csv.DictReader(handle)
            for row in reader:
                chars.update((row.get("zh") or "").strip())
    with io.open(os.path.join(DATA, "photo-terms.json"), encoding="utf-8") as handle:
        for term in json.load(handle).get("terms", []):
            for value in term.get("zh") or []:
                chars.update(value)
    return chars


def main() -> None:
    mapping: dict[str, str] = {}
    for char in sorted(zh_columns()):
        if not "\u3400" <= char <= "\u9fff":
            continue
        reading = pinyin(char, style=Style.NORMAL, heteronym=False, errors="ignore")
        if reading and reading[0]:
            mapping[char] = reading[0][0]
    with io.open(OUT, "w", encoding="utf-8", newline="\n") as handle:
        json.dump(mapping, handle, ensure_ascii=False, separators=(",", ":"))
    print(f"pinyin.json chars={len(mapping)}")


if __name__ == "__main__":
    main()

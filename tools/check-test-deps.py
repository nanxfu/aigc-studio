#!/usr/bin/env python3
"""Python 依赖单一来源一致性检查（防「改了一处、忘了另一处」的 CI 红）。

背景：CI 会装两类 Python 包，历史上它们各自散落在 workflow 的 pip 行里：

  - 测试依赖（numpy / packaging / Pillow）：``test/requirements-test.txt``；
  - 静态检查工具（ruff / ty）：``test/requirements-lint.txt``。

三者（两个 requirements 文件 + 两个 workflow）只要有一处漂移，就会出现
「本地全绿、CI 全红」或「CI 装到最新版被新规则打中」。

本脚本把 workflow 里所有 ``name==version`` 锁定与两份 requirements 做双向比对：
  - requirements-test.txt 的每个包都必须出现在 ci.yml 与 release.yml；
  - requirements-lint.txt 的每个包都必须出现在 ci.yml（release 不做 lint）；
  - workflow 里不能出现两份文件都未登记的锁定。

用法：
    python tools/check-test-deps.py
    python tools/check-test-deps.py --fix-preview   # 打印可直接粘贴的锁定列表

退出码：0 通过，1 不一致，2 文件缺失。
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
# (requirements 文件, 必须安装它的 workflow)
SOURCES = [
    (
        ROOT / "test" / "requirements-test.txt",
        "test/requirements-test.txt",
        ["ci.yml", "release.yml"],
    ),
    (ROOT / "test" / "requirements-lint.txt", "test/requirements-lint.txt", ["ci.yml"]),
]
WORKFLOWS = {name: ROOT / ".github" / "workflows" / name for name in ("ci.yml", "release.yml")}

# `numpy==2.3.4` / `pillow==13.0.0` 这类精确锁定；允许分隔符两侧有空格。
PIN_RE = re.compile(r"(?P<name>[A-Za-z0-9_.-]+)\s*==\s*(?P<version>[0-9][^\s;#]*)")
# `pip install ... -r test/requirements-test.txt` 形式的单一来源引用。
REQUIREMENTS_REF_RE = re.compile(r"(?P<path>test/requirements-[A-Za-z0-9_-]+\.txt)")
# `pip install ... foo` 里没带 == 的裸包名（只认显式列出的 token，跳过 -r / 选项 / 本地路径）。
UNPINNED_RE = re.compile(r"pip install\b(?P<args>[^\n]*)")


def referenced_requirements(text: str) -> set[str]:
    """workflow 里以 ``-r test/requirements-*.txt`` 方式引用的文件（仓库相对路径）。"""
    return {match.group("path") for match in REQUIREMENTS_REF_RE.finditer(text)}


def unpinned_installs(text: str) -> list[str]:
    """找出 ``pip install`` 里既不是 ``-r`` 引用、也没写 ``==`` 的裸包名。"""
    bare: list[str] = []
    for match in UNPINNED_RE.finditer(text):
        for token in match.group("args").split():
            if token.startswith("-") or "==" in token or "/" in token or "\\" in token:
                continue
            if re.fullmatch(r"[A-Za-z0-9_.\-\[\]]+", token):
                bare.append(token)
    return sorted(set(bare))


def read_pins(text: str) -> dict[str, str]:
    """从任意文本里抽取 `name==version` 形式的锁定，返回按小写包名归一化的字典。"""
    pins: dict[str, str] = {}
    for match in PIN_RE.finditer(text):
        pins[match.group("name").lower().replace("-", "_")] = match.group("version")
    return pins


def main(argv: list[str] | None = None) -> int:
    # Windows 的默认 stdout 编码是 cp1252（GitHub Actions 的 PowerShell 也一样），
    # 直接 print 中文会抛 UnicodeEncodeError 让检查本身失败——把「校验通过」变成「CI 红」。
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser(
        description="校验 Python 测试依赖在 requirements 与 workflows 间一致"
    )
    parser.add_argument("--quiet", action="store_true", help="只输出失败项与结论")
    parser.add_argument(
        "--fix-preview", action="store_true", help="打印可直接粘贴的 requirements 文本"
    )
    options = parser.parse_args(argv)

    for path in [source for source, _, _ in SOURCES]:
        if not path.is_file():
            print(f"缺少 {path.relative_to(ROOT)}", file=sys.stderr)
            return 2
    for label, path in WORKFLOWS.items():
        if not path.is_file():
            print(f"缺少 .github/workflows/{label}", file=sys.stderr)
            return 2

    expected: dict[str, str] = {}
    required_by: dict[str, list[str]] = {}
    source_of: dict[str, str] = {}
    for path, relative, workflows in SOURCES:
        pins = read_pins(path.read_text(encoding="utf-8"))
        if not pins:
            print(f"{path.relative_to(ROOT)} 里没有任何 name==version 锁定", file=sys.stderr)
            return 1
        for name, version in pins.items():
            if name in expected and expected[name] != version:
                print(
                    f"{path.relative_to(ROOT)}: {name} 与另一份 requirements 的版本冲突",
                    file=sys.stderr,
                )
                return 1
            expected[name] = version
            required_by.setdefault(name, []).extend(workflows)
            source_of.setdefault(name, relative)

    if options.fix_preview:
        for name, version in sorted(expected.items()):
            print(f"{name}=={version}")
        return 0

    failures: list[str] = []
    for label, path in WORKFLOWS.items():
        text = path.read_text(encoding="utf-8")
        referenced = referenced_requirements(text)
        direct = read_pins("\n".join(line for line in text.splitlines() if "pip install" in line))
        bare = unpinned_installs(text)
        for name, version in sorted(expected.items()):
            if label not in required_by[name]:
                continue
            source = source_of[name]
            if name in direct:
                # 行内锁定优先级最高：它若与单一来源冲突，必须报错，不能被 -r 引用掩盖。
                if direct[name] != version:
                    failures.append(
                        f"{label}: {name} 的行内锁版本为 {direct[name]}，但 {source} 要求 {version}"
                    )
                continue
            if source not in referenced:
                failures.append(f"{label}: 没有安装 {name}（既未引用 {source}，也没有显式锁定）")
        if bare:
            failures.append(
                f"{label}: 存在未锁版本的安装 {bare}（请改为 -r requirements 或 name==version）"
            )
        for name in direct:
            if name not in expected:
                failures.append(f"{label}: 行内锁定 {name} 未登记在 test/requirements-*.txt")

    if failures:
        for failure in failures:
            print(f"FAIL {failure}")
        print(
            "\n修复：workflow 用 `-r test/requirements-{test,lint}.txt` 引用单一来源，不要在行内手写版本。"
        )
        return 1
    if not options.quiet:
        print(f"通过：{len(expected)} 个 Python 依赖在 requirements 与 workflow 安装行间一致")
    return 0


if __name__ == "__main__":
    sys.exit(main())

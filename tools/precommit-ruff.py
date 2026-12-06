#!/usr/bin/env python3
"""pre-commit 用的 Ruff 包装：工具未安装时给出安装提示并放行，而不是让提交无法进行。

为什么不让钩子直接调用 `ruff`：
  - Ruff 不是运行时依赖，只装在 CI（`test/requirements-lint.txt`）或开发者自己的环境里；
  - 裸命令在没装 Ruff 的机器上会直接失败，于是「本地钩子」变成「无法提交」——
    这正是钩子最容易被人 `--no-verify` 绕过的原因，绕过后反而彻底失去防护；
  - 真正的硬门禁始终是 CI 的 `npm run lint:py`，钩子只负责尽早发现。

用法（由 lefthook 调用）：python tools/precommit-ruff.py <file> [...]
退出码：0 通过或跳过；非零 = Ruff 真报错。
"""

from __future__ import annotations

import shutil
import subprocess
import sys


def ruff_command() -> list[str] | None:
    """优先用当前解释器的模块（与 requirements-lint.txt 的安装方式一致）。"""
    if (
        subprocess.run(
            [
                sys.executable,
                "-c",
                "import importlib.util,sys;sys.exit(0 if importlib.util.find_spec('ruff') else 1)",
            ],
            capture_output=True,
        ).returncode
        == 0
    ):
        return [sys.executable, "-m", "ruff"]
    found = shutil.which("ruff")
    return [found] if found else None


def main(argv: list[str]) -> int:
    # Windows 的默认 stdout 编码可能是 cp1252，直接 print 中文会抛 UnicodeEncodeError。
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            reconfigure(encoding="utf-8", errors="replace")
    files = [path for path in argv if path.endswith(".py")]
    if not files:
        return 0
    command = ruff_command()
    if command is None:
        print("SKIP Ruff：未安装（安装：python -m pip install -r test/requirements-lint.txt）")
        return 0
    return subprocess.run([*command, "check", *files]).returncode


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

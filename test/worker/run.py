#!/usr/bin/env python3
"""远端守护进程单测的入口：按域发现 ``test/worker/test_*.py`` 并并行执行。

拆分口径见 ``docs/REFACTOR_ARCHITECTURE_SPEC.md`` §4.1（切片⑥f）：原 ``test/daemon-unit.py``
一个 4000 行文件已无法定位"哪一域坏了"，按域拆开后每片独立可跑：

    python test/worker/run.py                  # 全部（默认按 CPU 并发子进程，隔离 sys.modules）
    python test/worker/run.py -j 1             # 强制单进程串行
    python test/worker/run.py -k tunnel        # 只跑某域（按模块名过滤）
    python test/worker/test_tunnel.py          # 单个文件，调试用
    python test/worker/test_tunnel.py -k drain # 单个用例

不引入 pytest：这些用例只依赖标准库 unittest + ThreadPoolExecutor/subprocess，
CI 与本机行为一致（Pillow 可选）。每个测试文件在独立子进程中执行，避免
``mock.patch.dict(sys.modules, {"torch": ...})`` 跨模块污染 PyTorch C 扩展状态。
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import fnmatch
import os
from pathlib import Path
import subprocess
import sys
import time
import unittest

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent

# 实测耗时最长的模块优先调度（LPT），避免落在并发池末尾拖长尾。
PRIORITY_MODULES = (
    "test_workshop",
    "test_protocol_v2",
    "test_mesh3d_trellis2",
    "test_mesh3d_runtime",
    "test_upscale",
    "test_hires_fix",
    "test_generation_preview",
    "test_cache",
)


def _ensure_sys_path() -> None:
    here_str = str(HERE)
    root_str = str(ROOT)
    if here_str not in sys.path:
        sys.path.insert(0, here_str)
    if root_str not in sys.path:
        sys.path.insert(0, root_str)


def build_suite(pattern: str) -> unittest.TestSuite:
    """按 ``test_*.py`` 发现用例；``support`` 不是测试模块，不会进套件。"""
    _ensure_sys_path()
    loader = unittest.TestLoader()
    return loader.discover(str(HERE), pattern=pattern, top_level_dir=str(HERE))


def _default_jobs() -> int:
    raw = os.environ.get("AIGC_WORKER_TEST_JOBS", "").strip()
    if raw.isdigit() and int(raw) >= 1:
        return int(raw)
    # 默认单进程共享 torch/numpy/PIL 导入（实测 Windows 上多进程重复加载大型扩展反而更慢）；
    # 如需按模块隔离并发，可通过 -j N 或 AIGC_WORKER_TEST_JOBS=N 开启。
    return 1


def _discover_module_paths(pattern: str) -> list[Path]:
    matched = sorted(
        path for path in HERE.glob("test_*.py") if fnmatch.fnmatch(path.name, pattern)
    )
    priority_rank = {name: idx for idx, name in enumerate(PRIORITY_MODULES)}
    matched.sort(key=lambda path: (priority_rank.get(path.stem, len(PRIORITY_MODULES)), path.name))
    return matched


def _run_module_subprocess(
    path: Path, verbose: bool
) -> tuple[str, bool, int, float, str]:
    """在独立子进程中运行单个测试文件，避免 sys.modules / torch C 扩展跨模块污染。"""
    started = time.perf_counter()
    cmd = [sys.executable, "-m", "unittest", path.stem]
    if verbose:
        cmd.append("-v")
    env = os.environ.copy()
    existing_pythonpath = env.get("PYTHONPATH", "")
    extra = os.pathsep.join((str(HERE), str(ROOT)))
    env["PYTHONPATH"] = f"{extra}{os.pathsep}{existing_pythonpath}" if existing_pythonpath else extra
    env.setdefault("PYTHONUTF8", "1")
    proc = subprocess.run(
        cmd,
        cwd=str(ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    return path.name, proc.returncode == 0, proc.returncode, time.perf_counter() - started, proc.stdout


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser(description="按域运行远端守护进程单测")
    parser.add_argument("-k", "--pattern", default="test_*.py", help="模块名过滤（默认 test_*.py）")
    parser.add_argument("-v", "--verbose", action="store_true", help="逐条打印用例名")
    parser.add_argument(
        "-j",
        "--jobs",
        type=int,
        default=_default_jobs(),
        help="并发子进程数（默认 1，共享大型扩展导入；>1 时按模块独立子进程并行）",
    )
    options = parser.parse_args(argv)
    pattern = options.pattern if options.pattern.startswith("test_") else f"test_*{options.pattern}*"

    modules = _discover_module_paths(pattern)
    jobs = max(1, min(options.jobs, len(modules) or 1))

    if jobs == 1 or len(modules) <= 1:
        suite = build_suite(pattern)
        result = unittest.TextTestRunner(verbosity=2 if options.verbose else 1).run(suite)
        return 0 if result.wasSuccessful() else 1

    started = time.perf_counter()
    failures: list[tuple[str, int]] = []
    timings: list[tuple[float, str]] = []

    print(f"运行 {len(modules)} 个 worker 测试模块（并发：{jobs}）", flush=True)
    with ThreadPoolExecutor(max_workers=jobs) as pool:
        future_map = {
            pool.submit(_run_module_subprocess, path, options.verbose): path
            for path in modules
        }
        completed = 0
        width = len(str(len(modules)))
        for future in as_completed(future_map):
            completed += 1
            name, ok, returncode, duration, output = future.result()
            timings.append((duration, name))
            tag = "✓" if ok else "✗"
            suffix = "" if ok else f" — exit {returncode}"
            print(
                f"{tag} [{completed:>{width}}/{len(modules)}] {name} ({duration:.2f}s){suffix}",
                flush=True,
            )
            if not ok:
                failures.append((name, returncode))
                if output.strip():
                    print(output.rstrip(), flush=True)
            elif options.verbose and output.strip():
                print(output.rstrip(), flush=True)

    elapsed = time.perf_counter() - started
    if len(timings) >= 5:
        slowest = sorted(timings, reverse=True)[:5]
        slow_str = " · ".join(f"{name} {sec:.2f}s" for sec, name in slowest)
        print(f"\n最慢 5 项：{slow_str}")

    if failures:
        failed_names = ", ".join(name for name, _ in failures)
        print(f"\n失败 {len(failures)}/{len(modules)} 模块（{elapsed:.2f}s，jobs={jobs}）：{failed_names}")
        return 1

    print(f"\n全部通过：{len(modules)}/{len(modules)} 模块（{elapsed:.2f}s，jobs={jobs}）")
    return 0


if __name__ == "__main__":
    sys.exit(main())

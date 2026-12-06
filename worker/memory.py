"""Worker VRAM 与宿主内存管理辅助函数（冷启动安全：仅在调用时惰性导入 torch）。"""

from __future__ import annotations

import gc
import math
import sys
from typing import Any, Callable

from worker.text import short

LogFn = Callable[[str], Any]


def free_cuda_cache(*, log_fn: LogFn = lambda _msg: None) -> None:
    """OOM 或卸载后先清缓存再继续，让后续重试有救。"""
    gc.collect()
    try:
        import torch

        if torch.cuda.is_available():
            torch.cuda.empty_cache()
            log_fn("[cuda] 已执行 empty_cache()")
    except Exception as exc:  # torch 没装好也不该盖掉原始错误
        log_fn(f"[cuda] empty_cache 失败：{short(exc)}")


def trim_process_heap() -> None:
    """Best-effort return freed glibc arenas to the OS after a model unload."""
    if not sys.platform.startswith("linux"):
        return
    try:
        import ctypes

        trim = getattr(ctypes.CDLL(None), "malloc_trim", None)
        if callable(trim):
            trim(0)
    except Exception:
        # Non-glibc Linux runtimes and hardened allocators may not expose it.
        pass


def required_host_ram_mb(spec: dict[str, Any] | Any) -> int | None:
    """Conservative load-time RAM budget from immutable artifact size."""
    if not isinstance(spec, dict):
        return None
    explicit = spec.get("ramMb")
    if isinstance(explicit, int) and not isinstance(explicit, bool) and explicit > 0:
        return explicit
    maintained = spec.get("maintainedPlan")
    manifest_ram = maintained.get("ramMb") if isinstance(maintained, dict) else None
    if isinstance(manifest_ram, int) and not isinstance(manifest_ram, bool) and manifest_ram > 0:
        return manifest_ram
    for key in ("downloadGb", "download_gb"):
        value = spec.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0:
            # from_pretrained constructs the complete pipeline before offload hooks
            # are installed. Add 10% construction overhead and a 4 GiB process reserve.
            return int(math.ceil(float(value) * 1024 * 1.10)) + 4096
    return None


def check_host_ram_for_load(
    spec: dict[str, Any],
    *,
    available_mb: int | None = None,
    log_fn: LogFn = lambda _msg: None,
) -> bool:
    """Warn before a large CPU pipeline load when free host RAM looks tight.

    Kept as a soft warning instead of a hard LoadError: container ``/proc/meminfo``
    often differs from cgroup limits, ``downloadGb`` can overstate actual loaded
    weights (e.g. quantized / GPU-resident loads), and hard-blocking would lock
    out healthy 16–32 GiB hosts or Kaggle/Colab runtimes. Returns ``True`` when
    a low-RAM warning was emitted.
    """
    required = required_host_ram_mb(spec)
    if required is None:
        return False
    available = available_mb
    if available is None:
        from worker.observability.capabilities import resources_payload

        available = resources_payload().get("ram_free_mb")
    if not isinstance(available, int) or isinstance(available, bool):
        return False
    if available < required:
        label = spec.get("base") or spec.get("loader") or "pipeline"
        log_fn(
            f"[load] WARN 宿主可用内存偏紧，继续尝试加载 {label}："
            f"可用 {available} MiB，保守估算 {required} MiB（若触发内核 OOM，请优先使用量化档或更大内存主机）"
        )
        return True
    return False


def reset_peak_memory_stats(*, log_fn: LogFn = lambda _msg: None) -> None:
    """把 CUDA 显存峰值统计重置到当前时刻（best-effort，失败只记日志）。

    只读 ``sys.modules`` 里已加载的 torch：加载路径一定先 import torch；ensure_pipeline 被
    mock 的测试替身环境也不为这次重置额外拉起一个重库。CUDA 不可用时静默跳过。
    """
    try:
        torch = sys.modules.get("torch")
        cuda = getattr(torch, "cuda", None) if torch is not None else None
        if cuda is None or not cuda.is_available():
            return
        cuda.reset_peak_memory_stats()
        log_fn("[cuda] 显存峰值统计已重置（/health 反映当前管线峰值）")
    except Exception as exc:  # noqa: BLE001 - 观测口径修正不能影响加载结果
        log_fn(f"[cuda] 重置显存峰值失败（已忽略）：{short(exc)}")

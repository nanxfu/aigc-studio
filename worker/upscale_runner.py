"""Worker 高清放大（tool=upscale）模型生命周期与任务执行器。"""

from __future__ import annotations

import base64
import gc
import time
from typing import Any, Callable

LogFn = Callable[[str], Any]


def ensure_upscale_model(
    *,
    state: Any,
    state_lock: Any,
    weight_path_fn: Callable[[], str],
    load_model_fn: Callable[[str], Any],
    release_model_fn: Callable[[], None],
    free_cuda_fn: Callable[[], None],
    log_fn: LogFn,
) -> tuple[Any, float]:
    """惰性加载 Real-ESRGAN 权重：同一份权重只加载一次，句柄原地写进 ``state``。"""
    weight_path = weight_path_fn()
    with state_lock:
        model = state.upscale_model
        if model is not None and state.upscale_key == weight_path:
            return model, 0.0
        has_stale = model is not None
    if has_stale:
        release_model_fn()
    started = time.time()
    log_fn("[upscale] 加载权重…")
    try:
        model = load_model_fn(weight_path)
    except Exception:
        free_cuda_fn()
        raise
    elapsed = round(time.time() - started, 2)
    with state_lock:
        state.upscale_model = model
        state.upscale_key = weight_path
    log_fn(f"[upscale] 权重就绪，用时 {elapsed}s")
    return model, elapsed


def release_upscale_model(
    *,
    state: Any,
    state_lock: Any,
    free_cuda_fn: Callable[[], None],
) -> None:
    """卸载超分模型并清 CUDA 缓存（含异常路径）：不能占着显存影响后续扩散任务。"""
    with state_lock:
        model = state.upscale_model
        state.upscale_model = None
        state.upscale_key = None
    if model is not None:
        try:
            del model
        except Exception:  # pragma: no cover - 仅作防御
            pass
    gc.collect()
    free_cuda_fn()


def run_upscale_task(
    model: Any,
    task: dict[str, Any],
    source_image: Any,
    *,
    state: Any,
    state_lock: Any,
    upscale_image_fn: Callable[[Any, Any], Any],
    sync_cuda_fn: Callable[[], None],
    encode_png_fn: Callable[[Any], bytes],
    upscale_scale: int,
    log_fn: LogFn,
) -> dict[str, Any]:
    """执行单张高清放大，返回与扩散出图同形的 results 项（追加 upscale 扩展字段）。"""
    with state_lock:
        state.last_active = time.time()
    source_width, source_height = source_image.size
    started = time.time()
    image = upscale_image_fn(model, source_image)
    try:
        sync_cuda_fn()
        seconds = round(time.time() - started, 2)
        png = encode_png_fn(image)
        width, height = image.size
    finally:
        close_fn = getattr(image, "close", None)
        if callable(close_fn):
            try:
                close_fn()
            except Exception:
                pass
    log_fn(f"[upscale] {task['name']} 完成，{seconds}s，{len(png)} 字节")
    return {
        "name": task["name"],
        "seed": task["seed"],
        "seconds": seconds,
        "width": int(width),
        "height": int(height),
        "steps": task["steps"],
        "cfg": task["cfg"],
        "png_bytes": len(png),
        "image_b64": base64.b64encode(png).decode("ascii"),
        "upscale": True,
        "scale": upscale_scale,
        "sourceWidth": int(source_width),
        "sourceHeight": int(source_height),
    }


def run_upscale_job(
    job: Any,
    *,
    limit_spec_fn: Callable[[str], dict[str, Any]],
    decode_reference_image_fn: Callable[..., Any],
    job_store: Any,
    ensure_model_fn: Callable[[], tuple[Any, float]],
    run_task_fn: Callable[[Any, dict[str, Any], Any], dict[str, Any]],
    release_model_fn: Callable[[], None],
) -> tuple[list[dict[str, Any]], float]:
    """``tool=upscale`` 的执行体：解码源图 → 超分 → 返回 1 条 results 项与加载秒数。"""
    upscale_max_edge = int(limit_spec_fn("upscale").get("maxInputEdge") or 0)
    source_image = decode_reference_image_fn(job.reference, max_edge=upscale_max_edge)
    load_seconds = 0.0
    try:
        job_store.clear_reference(job)
        model = None
        try:
            model, load_seconds = ensure_model_fn()
            result = run_task_fn(model, job.tasks[0], source_image)
        finally:
            model = None  # noqa: F841 - 显式断引用
            release_model_fn()
    finally:
        close_fn = getattr(source_image, "close", None)
        if callable(close_fn):
            try:
                close_fn()
            except Exception:
                pass
    return [result], load_seconds

"""Worker Pipeline 生命周期管理：状态切换、安全释放、CPU RAM 底座缓存与 Adapter 热切换。"""

from __future__ import annotations

import gc
import json
import time
from typing import Any, Callable

from worker.errors import RequestError
from worker.text import short
from worker.inference.cache_policy import combined_pipeline_key
from worker.pipeline_loader import pipe_signature_params

LogFn = Callable[[str], Any]


def clear_active_pipeline_locked(state: Any) -> tuple[Any, Any, Any, Any]:
    """Detach the active pipeline fields while holding ``state_lock``."""
    pipe = state.pipe
    spec = state.pipeline_spec
    base_key = state.base_key
    adapter_key = state.adapter_key
    state.pipe = None
    state.pipeline_key = None
    state.base_key = None
    state.adapter_key = None
    # 惰性派生 img2img / inpaint 时要按同一份 spec 重新应用 accel，释放时必须一起清。
    state.pipeline_spec = None
    state.model_id = None
    state.loaded = []
    state.sig_params = set()
    # 图生图 / 局部重绘管线与 txt2img 共用组件，这里只清引用；下面释放 pipe 后由 GC
    # 一次性回收，不会重复卸载权重，也不会留下指向旧模型的悬空句柄。
    state.img2img_pipe = None
    state.img2img_sig_params = set()
    state.inpaint_pipe = None
    state.inpaint_sig_params = set()
    state.control_pipe = None
    state.control_sig_params = set()
    state.control_img2img_pipe = None
    state.control_img2img_sig_params = set()
    state.control_pipe_base_key = None
    state.controlnet = None
    state.controlnet_key = None
    state.native_inpaint = False
    state.execution_plan = None
    # 管线已释放：/health 的 effective 回到 null（"当前没有已加载管线"），
    # 而不是继续报上一个模型的 offload 值。
    state.cpu_offload_effective = None
    return pipe, spec, base_key, adapter_key


def clear_ram_cache_locked(state: Any) -> tuple[Any, Any, Any, Any]:
    pipe = state.ram_cached_pipe
    spec = state.ram_cached_pipeline_spec
    base_key = state.ram_cached_base_key
    adapter_key = state.ram_cached_adapter_key
    state.ram_cached_pipe = None
    state.ram_cached_pipeline_spec = None
    state.ram_cached_base_key = None
    state.ram_cached_adapter_key = None
    return pipe, spec, base_key, adapter_key


def dispose_pipeline(pipe: Any, *, log_fn: LogFn = lambda _msg: None) -> None:
    if pipe is None:
        return
    # anima 运行时持有文本 embedding 缓存，卸载前先显式清掉。
    release = getattr(pipe, "release", None)
    if callable(release):
        try:
            release()
        except Exception as exc:
            log_fn(f"[load] 清理 pipeline 缓存失败：{short(exc)}")
    candidates = [pipe]
    components = getattr(pipe, "components", None)
    if isinstance(components, dict):
        candidates.extend(components.values())
    seen: set[int] = set()
    for candidate in candidates:
        if candidate is None or id(candidate) in seen:
            continue
        seen.add(id(candidate))
        remove_all_hooks = getattr(candidate, "remove_all_hooks", None)
        if not callable(remove_all_hooks):
            continue
        try:
            remove_all_hooks()
        except Exception as exc:
            log_fn(f"[load] 清理 offload hooks 失败：{short(exc)}")


def activate_pipeline_state(
    state: Any,
    state_lock: Any,
    pipe: Any,
    pipeline_spec: dict[str, Any],
    base_key: str,
    adapter_key: str,
    *,
    execution_plan_of: Callable[[dict[str, Any]], Any],
    identity: str | None = None,
) -> None:
    """Publish a loaded/restored pipeline under both cache identities."""
    sig_params = pipe_signature_params(pipe)
    with state_lock:
        state.pipe = pipe
        state.pipeline_key = combined_pipeline_key(base_key, adapter_key)
        state.base_key = base_key
        state.adapter_key = adapter_key
        state.pipeline_spec = json.loads(json.dumps(pipeline_spec, default=str))
        state.img2img_pipe = None
        state.img2img_sig_params = set()
        state.inpaint_pipe = None
        state.inpaint_sig_params = set()
        state.control_pipe = None
        state.control_sig_params = set()
        state.control_img2img_pipe = None
        state.control_img2img_sig_params = set()
        state.control_pipe_base_key = None
        state.controlnet = None
        state.controlnet_key = None
        state.model_id = str(pipeline_spec.get("base"))
        if identity is not None:
            state.loaded = [identity]
        state.sig_params = sig_params
        state.native_inpaint = pipeline_spec.get("nativeInpaint") is True
        state.cpu_offload_effective = pipeline_spec.get("cpuOffload") is True
        state.execution_plan = execution_plan_of(pipeline_spec)


def cache_active_pipeline_in_ram(
    *,
    state: Any,
    state_lock: Any,
    loaders: Any,
    cache_ram_limit_gb_fn: Callable[[], float],
    host_ram_gb_fn: Callable[[], float | None],
    estimate_spec_gb_fn: Callable[[dict[str, Any]], float | None],
    should_cache_fn: Callable[[float, float | None, float | None], bool],
    dispose_fn: Callable[[Any], None],
    trim_heap_fn: Callable[[], None],
    free_cuda_fn: Callable[[], None],
    log_fn: LogFn,
) -> bool:
    """Move the active full-CUDA base to the one-entry CPU-RAM cache."""
    with state_lock:
        pipe, spec, base_key = state.pipe, state.pipeline_spec, state.base_key
    if pipe is None or not isinstance(spec, dict) or not base_key:
        return False
    try:
        loader = loaders.get(spec.get("loader"))
    except RequestError:
        return False
    if not getattr(loader, "supports_base_ram_cache", False):
        return False
    # Do not move an offloaded/device-mapped pipeline: its hooks own component
    # placement, and a whole-pipeline .to("cpu") would corrupt that contract.
    actual_strategy = getattr(pipe, "_imagen_offload_strategy", None)
    if (
        spec.get("cpuOffload") is True
        or spec.get("deviceMap")
        or actual_strategy not in (None, "cuda")
    ):
        return False
    limit = cache_ram_limit_gb_fn()
    if not should_cache_fn(limit, host_ram_gb_fn(), estimate_spec_gb_fn(spec)):
        return False
    with state_lock:
        old_cached, _old_spec, _old_base, _old_adapter = clear_ram_cache_locked(state)
        detached, detached_spec, detached_base, detached_adapter = clear_active_pipeline_locked(state)
    dispose_fn(old_cached)
    old_cached = None
    gc.collect()
    trim_heap_fn()
    free_cuda_fn()
    if detached is None:
        return False
    try:
        moved = detached.to("cpu")
        if moved is not None:
            detached = moved
    except Exception as exc:  # noqa: BLE001 - failed move must release, not keep a half-cache
        log_fn(f"[cache] WARN 底座移入 CPU RAM 失败，改为释放：{short(exc)}")
        dispose_fn(detached)
        detached = None
        gc.collect()
        trim_heap_fn()
        free_cuda_fn()
        return False
    with state_lock:
        state.ram_cached_pipe = detached
        state.ram_cached_pipeline_spec = detached_spec
        state.ram_cached_base_key = detached_base
        state.ram_cached_adapter_key = detached_adapter
    gc.collect()
    free_cuda_fn()
    log_fn(f"[cache] 底座已移入 CPU RAM（仅 1 个非活跃底座，上限 {limit:g} GB）：{detached_base}")
    return True


def take_ram_cached_pipeline(
    state: Any, state_lock: Any, base_key: str
) -> tuple[Any, Any, Any, Any] | None:
    """Pop the cached base matching ``base_key`` (caller owns disposal)."""
    with state_lock:
        if state.ram_cached_pipe is None or state.ram_cached_base_key != base_key:
            return None
        return clear_ram_cache_locked(state)


def try_switch_adapters(
    pipeline_spec: dict[str, Any],
    base_key: str,
    adapter_key: str,
    previous_phase: str,
    *,
    state: Any,
    state_lock: Any,
    loaders: Any,
    load_context_fn: Callable[[], Any],
    execution_plan_of: Callable[[dict[str, Any]], Any],
    set_phase_fn: Callable[[str], None],
    log_fn: LogFn,
) -> float | None:
    """Try an adapter-only switch on the active base; ``None`` means reload."""
    with state_lock:
        pipe = state.pipe
        active_base = state.base_key
        active_adapter = state.adapter_key
    if pipe is None or active_base != base_key or active_adapter == adapter_key:
        return None
    loader = loaders.get(pipeline_spec.get("loader"), error_cls=RequestError)
    started = time.time()
    try:
        handled = loader.switch_adapters(pipe, pipeline_spec, load_context_fn())
    except RequestError:
        set_phase_fn(previous_phase)
        raise
    except Exception as exc:  # noqa: BLE001 - fall back to a full reload below
        log_fn(f"[load] WARN Adapter 热切换失败，回退底座重载：{short(exc)}")
        return None
    if not handled:
        return None
    elapsed = round(time.time() - started, 1)
    with state_lock:
        state.pipeline_spec = json.loads(json.dumps(pipeline_spec, default=str))
        state.adapter_key = adapter_key
        state.pipeline_key = combined_pipeline_key(base_key, adapter_key)
        state.execution_plan = execution_plan_of(pipeline_spec)
        # Derived pipelines share components but may have cached adapter wiring;
        # drop them so the next img2img/inpaint call rebuilds from the switched base.
        state.img2img_pipe = None
        state.img2img_sig_params = set()
        state.inpaint_pipe = None
        state.inpaint_sig_params = set()
        state.control_pipe = None
        state.control_sig_params = set()
        state.control_img2img_pipe = None
        state.control_img2img_sig_params = set()
        state.control_pipe_base_key = None
        state.controlnet = None
        state.controlnet_key = None
        state.cpu_offload_effective = pipeline_spec.get("cpuOffload") is True
    set_phase_fn("ready")
    log_fn(f"[load] 底座命中，仅切换 Adapter，用时 {elapsed}s")
    return elapsed


def restore_ram_cached_pipeline(
    pipeline_spec: dict[str, Any],
    base_key: str,
    adapter_key: str,
    previous_phase: str,
    *,
    take_cached_fn: Callable[[str], tuple[Any, Any, Any, Any] | None],
    loaders: Any,
    load_context_fn: Callable[[], Any],
    activate_fn: Callable[..., None],
    dispose_fn: Callable[[Any], None],
    trim_heap_fn: Callable[[], None],
    free_cuda_fn: Callable[[], None],
    reset_peak_fn: Callable[[], None],
    set_phase_fn: Callable[[str], None],
    log_fn: LogFn,
) -> tuple[object, float] | None:
    """Restore the one inactive full-CUDA base from CPU RAM, if it matches."""
    cached = take_cached_fn(base_key)
    if cached is None:
        return None
    pipe, _cached_spec, cached_base, cached_adapter = cached
    started = time.time()
    try:
        moved = pipe.to("cuda")
        if moved is not None:
            pipe = moved
        if cached_adapter != adapter_key:
            loader = loaders.get(pipeline_spec.get("loader"), error_cls=RequestError)
            if not loader.switch_adapters(pipe, pipeline_spec, load_context_fn()):
                raise RuntimeError("该 loader 不支持 Adapter 切换")
    except RequestError:
        set_phase_fn(previous_phase)
        dispose_fn(pipe)
        pipe = None
        gc.collect()
        trim_heap_fn()
        free_cuda_fn()
        raise
    except Exception as exc:  # noqa: BLE001
        log_fn(f"[cache] WARN CPU RAM 底座恢复失败，改为重新加载：{short(exc)}")
        dispose_fn(pipe)
        pipe = None
        gc.collect()
        trim_heap_fn()
        free_cuda_fn()
        return None
    elapsed = round(time.time() - started, 1)
    identity = f"{pipeline_spec.get('loader')}:{pipeline_spec.get('base')}"
    activate_fn(
        pipe,
        pipeline_spec,
        base_key,
        adapter_key,
        identity=identity,
    )
    reset_peak_fn()
    set_phase_fn("ready")
    log_fn(f"[load] 已从 CPU RAM 恢复底座 {cached_base}，用时 {elapsed}s")
    return pipe, elapsed

"""显式 Worker 运行时上下文（Wave 3.2）。

用结构化的 `WorkerContext` dataclass 替代 `DaemonApp` 原本的 30+ 散落关键字参数与
lambda 依赖注入，使引导、推理、隧道与清理职责边界清晰、类型可检且便于单测构造。
"""

from __future__ import annotations

import os
import time
from dataclasses import dataclass
from typing import Any, Callable


@dataclass(slots=True)
class WorkerContext:
    """DaemonApp 装配所需的完整显式依赖容器。"""

    config: Any
    state: Any
    boot: Any
    state_lock: Any
    boot_lock: Any
    gen_lock: Any
    load_config: Callable[[], Any]
    apply_hf_token: Callable[[], bool]
    auth_missing: Callable[[], bool]
    protocol_version: Callable[[], str]
    install_stream_tee: Callable[[], None]
    install_dependencies: Callable[[], None]
    ensure_pipeline: Callable[[dict[str, Any]], tuple[Any, ...]]
    classify_failure: Callable[..., tuple[str, str]]
    free_cuda_cache: Callable[[], None]
    set_phase: Callable[[str, str | None], None]
    fail_boot: Callable[[str, str], None]
    publish_ready: Callable[[], None]
    active_job_count: Callable[[], int]
    queue_depth: Callable[[], int]
    start_http_server: Callable[[int], Any]
    start_job_worker: Callable[[], Any]
    tunnel_monitor: Callable[[int], None]
    cleanup_before_exit: Callable[[], None]
    announce_interval_sec: float
    poll_interval_sec: float = 2.0
    report_interval_sec: float = 30.0
    exit_fn: Callable[[int], Any] = os._exit
    clock: Callable[[], float] = time.time
    thread_factory: Callable[[Callable[..., Any], str], Any] | None = None

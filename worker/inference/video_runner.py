"""统一开源视频推理调度器与后端插件注册表（WP2，零 ComfyUI 依赖）。

所有视频后端（首批 ``wan22``，二期预留 ``ltx25``）实现 :class:`VideoBackend` 协议并登记在
:data:`VIDEO_BACKENDS` 注册表中。本模块严格遵守 Worker 懒加载铁律：顶层绝不导入
``torch`` / ``diffusers`` / ``gguf`` / ``imageio_ffmpeg``。
"""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path
from typing import Any, Protocol, runtime_checkable

from worker.errors import RequestError

ProgressCallback = Callable[[int, int, str], None]
CancelCheck = Callable[[], bool]


@runtime_checkable
class VideoBackend(Protocol):
    """开源视频模型推理后端插件接口（Wan 2.2 / LTX-2.5 等统一实现）。"""

    @property
    def name(self) -> str: ...

    @property
    def model_ids(self) -> tuple[str, ...]: ...

    def preencode_batch(
        self,
        prompts: list[dict[str, str]],
        *,
        negative_prompt: str = "",
        privacy_mode: bool = False,
        has_nsfw_lora: bool = False,
        model_id: str = "",
        assets: dict[str, Any] | None = None,
        log: Callable[[str], None] = print,
    ) -> list[Path]: ...

    def generate(
        self,
        job: Any,
        *,
        progress_cb: ProgressCallback | None = None,
        cancel_check: CancelCheck | None = None,
        log: Callable[[str], None] = print,
    ) -> list[dict[str, Any]]: ...

    def unload(self) -> None: ...


class VideoBackendRegistry:
    """按 ``backend`` 名称懒实例化并管理视频推理后端。"""

    def __init__(self) -> None:
        self._factories: dict[str, tuple[tuple[str, ...], Callable[[], VideoBackend]]] = {}
        self._instances: dict[str, VideoBackend] = {}

    def register(
        self,
        name: str,
        factory: Callable[[], VideoBackend],
        *,
        model_ids: tuple[str, ...] = (),
    ) -> None:
        key = str(name or "").strip().lower()
        if not key:
            raise ValueError("VideoBackend name 不能为空")
        self._factories[key] = (tuple(model_ids), factory)

    def get(self, name: str) -> VideoBackend:
        key = str(name or "").strip().lower()
        if key not in self._factories:
            available = ", ".join(sorted(self._factories)) or "(none)"
            raise RequestError(f"未注册的视频推理后端：{key!r}（已注册：{available}）")
        if key not in self._instances:
            _, factory = self._factories[key]
            self._instances[key] = factory()
        return self._instances[key]

    def list_backends(self) -> list[str]:
        return sorted(self._factories)

    def list_models(self) -> list[str]:
        seen: list[str] = []
        for key in sorted(self._factories):
            model_ids, _ = self._factories[key]
            for mid in model_ids:
                if mid not in seen:
                    seen.append(mid)
        return seen

    def unload_all(self) -> None:
        for instance in list(self._instances.values()):
            try:
                instance.unload()
            except Exception:
                pass
        self._instances.clear()
        try:
            from worker.inference.video_audio_v2a import unload_default_v2a_backend

            unload_default_v2a_backend()
        except Exception:
            pass


def _create_wan22_backend() -> VideoBackend:
    from worker.inference.video_wan22 import Wan22VideoBackend

    return Wan22VideoBackend()


def _create_ltx25_backend() -> VideoBackend:
    from worker.inference.video_ltx25 import Ltx25VideoBackend

    return Ltx25VideoBackend()


def _create_minimax_h3_backend() -> VideoBackend:
    from worker.inference.video_minimax_h3 import MiniMaxH3VideoBackend

    return MiniMaxH3VideoBackend()


VIDEO_BACKENDS = VideoBackendRegistry()
VIDEO_BACKENDS.register(
    "wan22",
    _create_wan22_backend,
    model_ids=("wan22-i2v-a14b", "wan22-rapid-aio-nsfw"),
)
VIDEO_BACKENDS.register(
    "ltx25",
    _create_ltx25_backend,
    model_ids=("ltx-2.5", "ltx-2.5-nsfw"),
)
VIDEO_BACKENDS.register(
    "minimax_h3",
    _create_minimax_h3_backend,
    model_ids=("minimax-h3-turbo", "minimax-h3-10eros-nsfw"),
)


def run_video_job(
    job: Any,
    *,
    job_store: Any,
    release_pipeline_fn: Callable[[], None],
    update_job_step_fn: Callable[[Any, int, int], None],
    release_memory_fn: Callable[[], None],
    update_job_download_fn: Callable[[Any, dict[str, Any] | None], None] | None = None,
    log_fn: Callable[[str], None] = print,
    registry: VideoBackendRegistry | None = None,
    v2a_backend: Any | None = None,
    v2a_mux_fn: Callable[[bytes, bytes], bytes] | None = None,
) -> list[dict[str, Any]]:
    """执行单个 ``tool == 'video'`` 任务：先卸生图底座，再调度对应 VideoBackend，按需追加离线 V2A 音轨。"""
    pipeline = job.pipeline if isinstance(job.pipeline, dict) else {}
    raw_video_cfg = pipeline.get("video")
    video_cfg: dict[str, Any] = raw_video_cfg if isinstance(raw_video_cfg, dict) else {}
    backend_name = str(video_cfg.get("backend") or "wan22").strip().lower()
    active_registry = registry or VIDEO_BACKENDS
    backend = active_registry.get(backend_name)

    # 先卸载常驻生图扩散管线，避免与 24GB 视频主干争抢显存。
    release_pipeline_fn()

    def _progress_cb(step: int, total_steps: int, stage: str) -> None:
        if stage and hasattr(job_store, "set_phase"):
            job_store.set_phase(job, f"video:{stage}")
        if total_steps > 0:
            update_job_step_fn(job, int(step), int(total_steps))

    def _download_cb(info: dict[str, Any]) -> None:
        if hasattr(job_store, "set_phase"):
            job_store.set_phase(job, "video:download")
        if callable(update_job_download_fn):
            update_job_download_fn(job, info)
        elif hasattr(job_store, "update_download"):
            job_store.update_download(job, info)

    def _cancel_check() -> bool:
        checker = getattr(job_store, "is_cancelled", None)
        if callable(checker):
            return bool(checker(job.job_id))
        return False

    download_token = None
    reset_download_cb = None
    try:
        from worker.inference.video_wan22 import (
            reset_download_progress_callback,
            set_download_progress_callback,
        )

        download_token = set_download_progress_callback(_download_cb)
        reset_download_cb = reset_download_progress_callback
    except Exception:
        download_token = None

    try:
        try:
            results = backend.generate(
                job,
                progress_cb=_progress_cb,
                cancel_check=_cancel_check,
                log=log_fn,
            )
        finally:
            try:
                # 连续视频任务保留常驻 CPU RAM 的专家缓存，只释放显存与活动 LoRA hook；
                # 切回生图 / 3D / 工坊任务时再由 daemon 调用 unload_all() 腾出系统内存。
                release_vram = getattr(backend, "release_vram", None)
                if callable(release_vram):
                    release_vram()
                else:
                    backend.unload()
            finally:
                release_memory_fn()

        audio_cfg = video_cfg.get("audio")
        if isinstance(audio_cfg, dict) and audio_cfg.get("enabled"):
            from worker.inference.video_audio_v2a import apply_v2a_foley_to_results

            try:
                results = apply_v2a_foley_to_results(
                    results,
                    job,
                    progress_cb=_progress_cb,
                    cancel_check=_cancel_check,
                    log=log_fn,
                    v2a_backend=v2a_backend,
                    mux_fn=v2a_mux_fn,
                )
            finally:
                release_memory_fn()
    finally:
        if reset_download_cb is not None and download_token is not None:
            reset_download_cb(download_token)
        if callable(update_job_download_fn):
            update_job_download_fn(job, None)
        elif hasattr(job_store, "update_download"):
            job_store.update_download(job, None)

    return results

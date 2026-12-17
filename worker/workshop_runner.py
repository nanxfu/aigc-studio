"""Worker 资产工坊（remove-bg / pbr / depth / relight）与 3D 网格任务执行器。"""

from __future__ import annotations

import base64
import io
import time
from typing import Any, Callable

from worker.errors import LoadError, RequestError
from worker.inference.game_ops import MissingDependencyError
from worker.jobs.models import classify_failure
from worker.pipeline_loader import is_gated_repo_error
from worker.text import short

LogFn = Callable[[str], Any]

# pbr 四通道的兜底顺序：正常情况下取契约 limits.workshop.pbr.channels（Host 与 daemon 同源）。
WORKSHOP_PBR_CHANNELS_DEFAULT = ("albedo", "normal", "roughness", "metallic")


class WorkshopUnavailableError(RuntimeError):
    """工坊算子已登记但远端未接入实现（当前：Ubisoft CHORD）。

    单独成类是为了在执行收尾处给出明确失败（``load_failed`` + ``pbr_model_unavailable``
    前缀文案），而不是把「模型没接」混进普通推理异常或静默返回空结果。
    """


def workshop_pbr_channels(limit_spec_fn: Callable[[str], dict[str, Any]]) -> tuple[str, ...]:
    """pbr 结果通道顺序：契约 ``limits.workshop.pbr.channels`` 优先，缺失时用同值兜底。"""
    try:
        channels = (limit_spec_fn("workshop").get("pbr") or {}).get("channels")
    except Exception:  # pragma: no cover - 契约缺失时不应影响执行
        channels = None
    if isinstance(channels, list):
        names = tuple(str(item).strip() for item in channels if isinstance(item, str) and item.strip())
        if names:
            return names
    return WORKSHOP_PBR_CHANNELS_DEFAULT


def workshop_pil(value: Any, channel: str) -> Any:
    """把模型输出归一成可编码的 PIL Image：兼容 diffusers 某些版本返回的 numpy 数组。"""
    if hasattr(value, "save"):
        return value
    from PIL import Image

    return Image.fromarray(value, mode="RGBA" if channel == "cutout" else "RGB")


def encode_workshop_channel(
    image: Any,
    channel: str,
    task: dict[str, Any],
    *,
    state: Any,
    state_lock: Any,
    encode_png_fn: Callable[[Any], bytes],
    sync_cuda_fn: Callable[[], None],
) -> dict[str, Any]:
    """把一个通道的 PIL 图编码成与扩散出图同形的 results 项（追加 channel 字段）。"""
    with state_lock:
        state.last_active = time.time()
    started = time.time()
    png = encode_png_fn(image)
    width, height = image.size
    sync_cuda_fn()
    seconds = round(time.time() - started, 2)
    return {
        "name": channel,
        "seed": task["seed"],
        "seconds": seconds,
        "width": int(width),
        "height": int(height),
        "steps": task["steps"],
        "cfg": task["cfg"],
        "png_bytes": len(png),
        "image_b64": base64.b64encode(png).decode("ascii"),
        # 落盘侧（server/output.js）按 channel 命名 `<role>.png` 并登记 meta.channels[]；
        # remove-bg 只有 'cutout'，pbr 按承诺顺序 albedo/normal/roughness/metallic。
        "channel": channel,
    }


def _safe_close(image: Any) -> None:
    close_fn = getattr(image, "close", None)
    if callable(close_fn):
        try:
            close_fn()
        except Exception:  # pragma: no cover
            pass


def run_workshop_job(
    job: Any,
    *,
    state: Any,
    state_lock: Any,
    job_store: Any,
    decode_reference_image_fn: Callable[[Any], Any],
    run_cutout_fn: Callable[..., Any],
    run_pbr_fn: Callable[..., Any],
    run_depth_fn: Callable[..., Any],
    run_relight_fn: Callable[..., Any],
    pbr_channels_fn: Callable[[], tuple[str, ...]],
    encode_channel_fn: Callable[[Any, str, dict[str, Any]], dict[str, Any]],
    release_memory_fn: Callable[[], None],
    log_fn: LogFn,
) -> list[dict[str, Any]]:
    """``tool=remove-bg / pbr / depth / relight`` 的执行体：解码源图 → 调工坊模型 → 逐通道编码。"""
    spec = job.pipeline.get("workshop") if isinstance(job.pipeline, dict) else None
    spec = spec if isinstance(spec, dict) else {}
    model_id = str(spec.get("model") or "")
    repo_id = str(spec.get("repo") or "")
    steps = int(spec.get("steps") or 0)
    tool = job.tool
    if not repo_id:
        raise LoadError(f"工坊任务缺少模型仓库标识（model={model_id or '未指定'}）")
    task = job.tasks[0] if job.tasks else {"name": "01", "seed": 0, "steps": steps, "cfg": 0.0}
    source_image = decode_reference_image_fn(job.reference)
    produced: dict[str, Any] = {}
    try:
        # 已登记但未接入实现的模型：明确失败，不静默返回空结果（源图已解码，finally 统一收尾）。
        if spec.get("implemented") is False:
            raise WorkshopUnavailableError(
                f"pbr_model_unavailable：模型 {model_id}（{repo_id}）已登记但远端尚未接入实现；"
                "当前只支持 Marigold 基线，请改用默认模型后重试"
            )
        # 解码完成后立刻释放队列里保留的 base64 原始字节（job 公开视图不含源图）。
        job_store.clear_reference(job)
        with state_lock:
            state.last_active = time.time()
        if tool == "remove-bg":
            started = time.time()
            image = workshop_pil(run_cutout_fn(source_image, repo_id=repo_id), "cutout")
            produced["cutout"] = image
            log_fn(
                f"[workshop] remove-bg 完成：model={model_id} repo={repo_id} "
                f"size={image.size[0]}x{image.size[1]} 耗时 {round(time.time() - started, 2)}s"
            )
            channels: tuple[str, ...] = ("cutout",)
        elif tool == "pbr":
            started = time.time()
            decomposed = run_pbr_fn(source_image, steps=steps, model_id=model_id, repo_id=repo_id)
            log_fn(
                f"[workshop] pbr 推理完成：model={model_id} steps={steps} "
                f"耗时 {round(time.time() - started, 2)}s"
            )
            pbr_order = pbr_channels_fn()
            for channel in pbr_order:
                value = decomposed.get(channel) if isinstance(decomposed, dict) else None
                if value is None:
                    raise LoadError(f"pbr 模型没有返回 {channel} 通道（{repo_id}）")
                produced[channel] = workshop_pil(value, channel)
            channels = tuple(channel for channel in pbr_order if channel in produced)
        elif tool == "depth":
            started = time.time()
            raw_options = spec.get("options")
            options: dict[str, Any] = raw_options if isinstance(raw_options, dict) else {}
            ldi = options.get("ldi") is True
            estimated = (
                run_depth_fn(source_image, model_id=model_id, repo_id=repo_id, ldi=True)
                if ldi
                else run_depth_fn(source_image, model_id=model_id, repo_id=repo_id)
            )
            log_fn(
                f"[workshop] depth 推理完成：model={model_id} ldi={ldi} "
                f"耗时 {round(time.time() - started, 2)}s"
            )
            depth_channels: tuple[str, ...] = (
                ("depth", "normal", "bg_inpaint", "bg_depth", "fg_alpha")
                if ldi
                else ("depth", "normal")
            )
            for channel in depth_channels:
                value = estimated.get(channel) if isinstance(estimated, dict) else None
                if value is None:
                    raise LoadError(f"深度模型没有返回 {channel} 通道（{repo_id}）")
                produced[channel] = workshop_pil(value, channel)
            channels = depth_channels
        elif tool == "relight":
            started = time.time()
            raw_options = spec.get("options")
            options: dict[str, Any] = raw_options if isinstance(raw_options, dict) else {}
            relit = run_relight_fn(
                source_image,
                prompt=str(options.get("prompt") or ""),
                steps=steps or 16,
                guidance=float(options.get("cfg") or task.get("cfg") or 2.0),
                seed=int(task.get("seed") or 12345),
                light_x=float(options.get("lightX", 0.42)),
                light_y=float(options.get("lightY", 0.3)),
                light_z=float(options.get("lightZ", 0.42)),
                light_color=str(options.get("lightColor", "#FFF4E0")),
            )
            log_fn(
                f"[workshop] relight 推理完成：model={model_id} steps={steps} "
                f"耗时 {round(time.time() - started, 2)}s"
            )
            produced["relit"] = workshop_pil(relit, "relight")
            channels = ("relit",)
        else:  # pragma: no cover - 提交期白名单已拦截
            raise RequestError(f"未知的工坊算子 tool={tool!r}")

        results: list[dict[str, Any]] = []
        for channel in channels:
            image = produced.pop(channel)
            try:
                results.append(encode_channel_fn(image, channel, task))
            finally:
                _safe_close(image)
        log_fn(f"[workshop] {job.job_id} 结果：{len(results)} 个通道（{','.join(channels)}）")
        return results
    finally:
        for image in produced.values():
            _safe_close(image)
        _safe_close(source_image)
        release_memory_fn()


def run_mesh3d_job(
    job: Any,
    *,
    job_store: Any,
    release_pipeline_fn: Callable[[], None],
    update_job_step_fn: Callable[[Any, int, int], None],
    release_memory_fn: Callable[[], None],
) -> list[dict[str, Any]]:
    """``tool=mesh3d`` 的执行体：源图 → 几何网格 → 二进制 ``.glb`` 结果。"""
    spec = job.pipeline.get("mesh3d") if isinstance(job.pipeline, dict) else None
    spec = spec if isinstance(spec, dict) else {}
    model_id = str(spec.get("model") or "")
    from worker.inference.mesh3d import run_mesh3d

    release_pipeline_fn()
    from PIL import Image

    with Image.open(io.BytesIO(job.reference["image_bytes"])) as decoded:
        source = decoded.convert("RGBA")
    try:
        job_store.clear_reference(job)
        result = run_mesh3d(
            source,
            model_id=model_id,
            target_faces=int(spec.get("targetFaces") or 40000),
            texture=bool(spec.get("texture")),
            # 种子由 Host 掷好、经校验后写进 task；缺省 0 保持旧 Host 行为。
            seed=int((job.tasks[0] if job.tasks else {}).get("seed") or spec.get("seed") or 0),
            resolution=int(spec.get("resolution") or 512),
            flash_vdm=bool(spec.get("flashVdm", True)),
            report_step=lambda step, steps: update_job_step_fn(job, step, steps),
        )
        data = result.pop("data")
        job_store.record_loaded(job, result.pop("load_seconds", 0.0))
        return [{
            **result,
            "name": "01",
            "seed": int((job.tasks[0] if job.tasks else {}).get("seed") or spec.get("seed") or 0),
            "mediaType": "mesh3d",
            "glb_bytes": data,
        }]
    finally:
        source.close()
        release_memory_fn()


def run_mesh3d_paint_job(
    job: Any,
    *,
    job_store: Any,
    release_pipeline_fn: Callable[[], None],
    update_job_step_fn: Callable[[Any, int, int], None],
    release_memory_fn: Callable[[], None],
) -> list[dict[str, Any]]:
    """``tool=mesh3d-paint`` 的执行体：已有网格 + 源图 → 带 PBR 的 ``.glb``。"""
    spec = job.pipeline.get("mesh3d") if isinstance(job.pipeline, dict) else None
    spec = spec if isinstance(spec, dict) else {}
    mesh_bytes = spec.get("mesh_bytes")
    if not isinstance(mesh_bytes, (bytes, bytearray)) or not mesh_bytes:
        raise RequestError("mesh3d-paint 缺少上传的网格字节")
    from worker.inference.mesh3d import run_mesh3d_paint

    release_pipeline_fn()
    from PIL import Image

    with Image.open(io.BytesIO(job.reference["image_bytes"])) as decoded:
        source = decoded.convert("RGBA")
    try:
        job_store.clear_reference(job)
        seed = int((job.tasks[0] if job.tasks else {}).get("seed") or 0)
        result = run_mesh3d_paint(
            bytes(mesh_bytes),
            source,
            model_id=str(spec.get("model") or "hunyuan3d-2.1"),
            target_faces=int(spec.get("targetFaces") or 40000),
            report_step=lambda step, steps: update_job_step_fn(job, step, steps),
        )
        data = result.pop("data")
        job_store.record_loaded(job, result.pop("load_seconds", 0.0))
        return [{**result, "name": "01", "seed": seed, "mediaType": "mesh3d", "glb_bytes": data}]
    finally:
        source.close()
        release_memory_fn()


def classify_workshop_failure(exc: BaseException) -> tuple[str, str]:
    """工坊算子的失败归因：依赖缺失 / 模型加载失败 → load_failed，其余沿用统一分类。"""
    code, message = classify_failure(exc)
    if code != "generation_failed":
        return code, message
    if isinstance(exc, WorkshopUnavailableError):
        return "load_failed", short(exc, 800)
    if isinstance(exc, MissingDependencyError):
        return "load_failed", short(exc, 800)
    if isinstance(exc, ImportError):
        missing = str(getattr(exc, "name", "") or "").strip() or "可选依赖"
        return (
            "load_failed",
            f"缺少依赖 {missing}（{type(exc).__name__}: {short(exc, 300)}）："
            "请先在 Worker 环境执行 `pip install -r worker/requirements-gpu.txt`"
            "（或 `pip install torch torchvision transformers diffusers`）后重试",
        )
    if is_gated_repo_error(exc):
        return (
            "model_gated",
            "该模型是 Hugging Face 受限模型：请先在模型页同意协议，"
            "并在「设置 → 云端算力」填写有访问权限的 HF Token，或改用免登录开源模型后重试。",
        )
    if isinstance(exc, OSError):
        return "load_failed", f"模型 / 权重加载失败：{short(exc, 800)}"
    return code, message

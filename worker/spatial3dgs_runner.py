"""``tool=spatial3dgs`` 执行包装（复用 ``mesh3d_runner`` 内存释放与进度协议）。"""

from __future__ import annotations

import io
from typing import Any, Callable


def run_spatial3dgs_job(
    job: Any,
    *,
    job_store: Any,
    release_pipeline_fn: Callable[[], None],
    update_job_step_fn: Callable[[Any, int, int], None],
    release_memory_fn: Callable[[], None],
) -> list[dict[str, Any]]:
    spec = job.pipeline.get("spatial3dgs") if isinstance(job.pipeline, dict) else None
    spec = spec if isinstance(spec, dict) else {}
    model_id = str(spec.get("model") or "ml-sharp")
    output_format = str(spec.get("format") or "spz")
    precision = str(spec.get("precision") or "auto")

    from PIL import Image
    from worker.inference.spatial3dgs import run_spatial3dgs

    release_pipeline_fn()
    with Image.open(io.BytesIO(job.reference["image_bytes"])) as decoded:
        source = decoded.convert("RGB")
    try:
        job_store.clear_reference(job)
        result = run_spatial3dgs(
            source,
            model_id=model_id,
            output_format=output_format,
            precision=precision,
            report_step=lambda step, steps: update_job_step_fn(job, step, steps),
        )
        data = result.pop("data")
        ext = str(result.pop("ext", output_format))
        load_seconds = float(result.pop("load_seconds", 0.0))
        job_store.record_loaded(job, load_seconds)
        bytes_key = "ply_bytes" if ext == "ply" else "spz_bytes"
        return [
            {
                **result,
                "name": "01",
                "seed": 0,
                "ext": ext,
                "mediaType": "spatial3dgs",
                bytes_key: data,
            }
        ]
    finally:
        source.close()
        release_memory_fn()

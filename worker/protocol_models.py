"""AUTO-GENERATED FROM protocol/schema.json — DO NOT EDIT BY HAND.

Run: npm run protocol:gen

遵循冷启动铁律：模块顶层仅依赖 Python 标准库；Pydantic v2 校验在依赖安装就绪后按需懒加载。
"""

from __future__ import annotations

from typing import Any

PROTOCOL_V3_VERSION: str = "3.0.0"
PROTOCOL_COMPAT_VERSION: str = "2.0.0"
PROTOCOL_V3_MAJOR: int = 3

WORKER_PHASES: tuple[str, ...] = ("booting", "installing", "loading", "ready", "error",)
JOB_STATUSES: tuple[str, ...] = ("queued", "running", "done", "failed", "cancelled",)
PROTOCOL_REQUEST_TOOLS: tuple[str, ...] = ("generate", "inpaint", "img2img", "outpaint", "upscale", "hires-fix", "remove-bg", "pbr", "depth", "relight", "mesh3d", "mesh3d-paint", "spatial3dgs", "video",)
PROTOCOL_ERROR_CODES: tuple[str, ...] = ("invalid_request", "invalid_body", "unauthorized", "unknown_job", "queue_full", "worker_busy", "worker_unreachable", "protocol_mismatch", "model_gated", "oom", "cancelled", "internal_error",)

PROTOCOL_LIMITS: dict[str, int] = {
    "max_batch_count": 4,
    "min_dimension": 256,
    "max_dimension": 2048,
    "max_steps": 100,
    "max_prompt_chars": 4000,
    "max_queue_depth": 8,
}


def validate_generate_envelope(payload: dict[str, Any]) -> tuple[bool, str]:
    """校验生成请求基础信封：优先使用已就绪的 Pydantic v2，否则走零依赖标准库校验。"""
    if not isinstance(payload, dict):
        return False, "payload must be a JSON object"

    tool = payload.get("tool", "generate")
    if not isinstance(tool, str) or tool not in PROTOCOL_REQUEST_TOOLS:
        return False, f"unsupported tool: {tool!r}"

    count = payload.get("count", 1)
    if not isinstance(count, int) or count < 1 or count > PROTOCOL_LIMITS["max_batch_count"]:
        return False, f"count out of range: {count!r}"

    for dim_key in ("width", "height"):
        if dim_key in payload and payload[dim_key] is not None:
            val = payload[dim_key]
            if not isinstance(val, int) or val < PROTOCOL_LIMITS["min_dimension"] or val > PROTOCOL_LIMITS["max_dimension"]:
                return False, f"{dim_key} out of range: {val!r}"

    steps = payload.get("steps")
    if steps is not None and (not isinstance(steps, int) or steps < 1 or steps > PROTOCOL_LIMITS["max_steps"]):
        return False, f"steps out of range: {steps!r}"

    prompt = payload.get("prompt")
    if prompt is not None and (not isinstance(prompt, str) or len(prompt) > PROTOCOL_LIMITS["max_prompt_chars"]):
        return False, "prompt exceeds max length"

    # 若环境已安装 Pydantic v2，执行更严格的 schema 类型校验（不阻塞标准库冷启）
    try:
        from pydantic import BaseModel, ConfigDict, Field, ValidationError  # type: ignore[import-not-found]
    except Exception:
        return True, ""

    class _GenerateEnvelopeModel(BaseModel):
        model_config = ConfigDict(extra="allow")
        tool: str = Field(default="generate")
        count: int = Field(default=1, ge=1, le=PROTOCOL_LIMITS["max_batch_count"])
        width: int | None = Field(default=None, ge=PROTOCOL_LIMITS["min_dimension"], le=PROTOCOL_LIMITS["max_dimension"])
        height: int | None = Field(default=None, ge=PROTOCOL_LIMITS["min_dimension"], le=PROTOCOL_LIMITS["max_dimension"])
        steps: int | None = Field(default=None, ge=1, le=PROTOCOL_LIMITS["max_steps"])
        prompt: str | None = Field(default=None, max_length=PROTOCOL_LIMITS["max_prompt_chars"])

    try:
        _GenerateEnvelopeModel.model_validate(payload)
    except ValidationError as exc:
        return False, str(exc.errors()[0].get("msg", "invalid_request"))
    return True, ""

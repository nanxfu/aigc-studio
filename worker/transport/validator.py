"""请求校验：把 ``POST /generate`` 的 spec 归一成「工具 + 可执行的任务列表」。

为什么从 daemon.py 拆出来：这段逻辑只依赖「参数边界表」与常量，不碰 HTTP、状态对象与
模型，是纯函数，拆成模块后可以单独导入与测试（daemon 只保留同名薄包装） 。

依赖注入：参数边界 ``limits_for(name) -> dict``、单批任务上限 ``max_tasks``、loader 白名单
``supported_loaders`` 与 upscale 的内部 pipeline 描述全部由调用方传入，本模块不读 daemon 的
全局 ``CONFIG``，也不认识 ``worker.inference.registry``——白名单的唯一真源在注册表，校验器
只是消费一份名字元组；upscale 的 ``{"loader": "upscale", "base": ...}`` 由 daemon 从
``worker/inference/upscale.py`` 取常量注入，避免协议层与推理层反向依赖。

``tool`` 口径（INTERFACES §2.1）：缺省 ``generate``；远端实现 ``generate`` / ``upscale`` 与
资产工坊的两类 GPU 后处理算子 ``remove-bg`` / ``pbr``（``outpaint`` 在远端就是"带蒙版的普通
inpaint"，Host 不会把它下发成 tool），未知值 400。
``tool=upscale`` 时不读 ``pipeline``、不查 loader 白名单，只校验可选的 ``upscale.factor``；
任务由 daemon 在源图头校验完成后按源图宽高合成（见 :func:`build_upscale_task`）。
``tool=remove-bg / pbr`` 同样不读 ``pipeline``：源图按 ``limits.workshop.<tool>`` 的字节 /
长边边界校验（见 :func:`parse_workshop_reference`），任务由 :func:`build_workshop_task`
按源图宽高合成；pbr 的采样步数按 ``limits.workshop.pbr.steps`` 钳制。
``tool=mesh3d``（图生 3D，M4.4a）与它们同构，但源图**只收带透明通道的 PNG**、边界取
``limits.mesh3d``，并额外校验 ``targetFaces`` 与 ``texture``（见 :func:`validate_mesh3d_spec`）。
"""

from __future__ import annotations

import math
import os
import random
import re
import urllib.parse

from worker.errors import RequestError
from worker.inference.hires_fix import normalize_hires_fix
from worker.inference.reference_codec import (
    REFERENCE_IMAGE_FORMATS,
    _close_quietly,
    _decode_base64_field,
    _open_image_header,
)

# 远端实现的 tool 集合（与 shared/contract.js 的 PROTOCOL.daemon.requestTools 同口径）。
# 不要照抄 REQUEST_TOOLS：outpaint 只在 Host 侧存在，远端收到它说明调用方越过了契约。
REMOTE_TOOLS = ("generate", "upscale", "remove-bg", "pbr", "depth", "relight", "mesh3d", "mesh3d-paint", "spatial3dgs", "video")

# 资产工坊 GPU 后处理算子：与 upscale 同构（1 张源图、不读扩散 pipeline、固定 1 个任务）。
WORKSHOP_TOOLS = ("remove-bg", "pbr", "depth", "relight")

# 图生 3D（M4.4a）：独立 tool，不进 WORKSHOP_TOOLS——3D 是任务不是通道，
# 没有 ``channel`` 语义，也不写 ``meta.channels[]``。
MESH3D_TOOL = "mesh3d"
SPATIAL3DGS_TOOL = "spatial3dgs"
SPATIAL3DGS_PIPELINE_LOADER = "spatial3dgs"

# 开源自托管视频生成（WP2）：独立 tool，走 VideoBackendRegistry，不污染生图 LoaderRegistry。
VIDEO_TOOL = "video"
VIDEO_PIPELINE_LOADER = "video"
VIDEO_BACKENDS = ("wan22", "ltx25", "minimax_h3")
VIDEO_MODES = ("fast", "balanced", "quality")
# LTX-2.5 NSFW 双路线：B1 主干 + LoRA，B2 预融合 4–8 步一体化底模。
VIDEO_NSFW_ROUTES = ("lora_on_base", "fp8_scaled_turbo")
# 离线配音预设：generic=官方 large_44k_v2；nsfw_mm=社区 large_44k 微调；custom=用户自备权重。
VIDEO_AUDIO_PRESETS = ("generic", "nsfw_mm", "custom")
# 与 worker/inference/video_wan22.py 的 OFFLOAD_MODES 保持一致（由 test/worker 交叉校验）。
VIDEO_OFFLOAD_MODES = ("auto", "model", "group", "none", "sequential")
VIDEO_ALLOWED_LORA_HOSTS = (
    "civitai.com",
    "civitai.red",
    "huggingface.co",
    "hf-mirror.com",
    "modelscope.cn",
)

# 工坊算子在 daemon 内部的伪 loader 名：它不加载任何模型（推理实现在 worker/inference/
# game_ops.py），只是让 job.pipeline 里能安全存放模型 / 步数，且不会与真实 loader 冲突。
WORKSHOP_PIPELINE_LOADER = "workshop"

# 工坊算子的模型目录（远端侧兜底白名单）：模型 id 由 Host 契约 WORKSHOP.*.models 下发，
# Python 无法 import JS，这里登记同值映射（id → (HF 仓库, 是否已接入实现)）。
# 与 shared/contract.js 的 WORKSHOP.cutout.models / WORKSHOP.pbr.models 保持一致。
WORKSHOP_MODELS: dict[str, dict[str, tuple[str, bool]]] = {
    "remove-bg": {
        "rmbg-2.0": ("briaai/RMBG-2.0", True),
        "birefnet": ("ZhengPeng7/BiRefNet", True),
    },
    "pbr": {
        "marigold": ("prs-eth/marigold-iid-appearance-v1-1", True),
        "chord": ("ubisoft/ubisoft-laforge-chord", True),
    },
    "depth": {
        "da3-small": ("ByteDance-Seed/DA3-SMALL", True),
        "da3mono-large": ("depth-anything/DA3MONO-LARGE", True),
        "da3-large": ("depth-anything/DA3-LARGE", True),
        "moge-2-vitl": ("Ruicheng/moge-2-vitl-normal", True),
    },
    "relight": {
        "ic-light": ("lllyasviel/ic-light", True),
    },
}

# 缺省模型 id（与契约 WORKSHOP.cutout.defaultModel / WORKSHOP.pbr.defaultModel 同值）。
WORKSHOP_DEFAULT_MODEL = {
    "remove-bg": "birefnet",
    "pbr": "marigold",
    "depth": "da3mono-large",
    "relight": "ic-light",
}

# 工具名 → 契约 ``limits.workshop`` 下的边界块键名：remove-bg 对应 cutout，
# pbr 对应 pbr（Host 请求里的 tool 与契约常量名不同名，这里做唯一一次映射）。
WORKSHOP_LIMIT_KEYS = {
    "remove-bg": "cutout",
    "pbr": "pbr",
    "depth": "depth",
    "relight": "relight",
}


def normalize_tool(spec: dict) -> str:
    """归一请求里的可选 ``tool``：缺省 / 空串按 ``generate``，非法值 400。"""
    raw = spec.get("tool")
    if raw is None:
        return "generate"
    if not isinstance(raw, str):
        raise RequestError("tool 必须是字符串")
    text = raw.strip() or "generate"
    if text not in REMOTE_TOOLS:
        raise RequestError(
            f"未知 tool：{text!r}（支持 {', '.join(REMOTE_TOOLS)}）"
        )
    return text


def _int_param(value, field: str, low: int, high: int) -> int:  # noqa: ANN001
    if isinstance(value, bool):
        raise RequestError(f"{field} 必须是整数")
    try:
        number = int(value)
    except (TypeError, ValueError):
        raise RequestError(f"{field} 必须是整数") from None
    if number < low or number > high:
        raise RequestError(f"{field} 必须在 {low}..{high} 之间，收到 {number}")
    return number


_VALID_HF_REPO_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}/[A-Za-z0-9][A-Za-z0-9._-]{0,199}$")


def _valid_pipeline_base(base: str) -> bool:
    text = base.strip()
    if not text or len(text) > 512 or any(ord(ch) < 32 for ch in text) or "\\" in text:
        return False
    if text.startswith("/"):
        parts = text.split("/")
        return any(parts[1:]) and not any(part in (".", "..") for part in parts[1:])
    if ".." in text:
        return False
    return bool(_VALID_HF_REPO_RE.match(text))


def _validate_upscale_factor(spec: dict, *, limits_for) -> None:  # noqa: ANN001
    """校验可选的 ``upscale.factor``：给了就必须等于契约里的 ``limits.upscale.factor``。

    为什么只认一个值：远端只实现 Real-ESRGAN x2（架构与权重都是固定的 x2），放行 4x
    只能靠"再放大一次"凑出来，质量与显存都不受控；x2/x4 的差异留给以后真正换模型。
    """
    raw = spec.get("upscale")
    if raw is None:
        return
    if not isinstance(raw, dict):
        raise RequestError("upscale 必须是对象")
    if raw.get("factor") is None:
        return
    value = raw.get("factor")
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise RequestError("upscale.factor 必须是数字")
    expected = limits_for("upscale").get("factor")
    if expected is None:
        raise RequestError("服务端契约缺少 limits.upscale.factor，无法校验放大倍数")
    if float(value) != float(expected):
        raise RequestError(f"upscale.factor 只支持 {expected}（收到 {value}）")


def build_upscale_task(width: int, height: int, *, limits_for) -> dict:  # noqa: ANN001
    """``tool=upscale`` 的执行任务：prompt 空、seed 随机、steps/cfg 0，宽高取源图实际尺寸。

    为什么由服务端合成而不是 Host 下发：超分没有采样参数，任务只用来把「源图宽高」带进
    job（结果里的 ``sourceWidth`` / ``sourceHeight`` 也从这里来）；让 Host 再拼一遍没有
    语义，还多一处与源图实际尺寸不同步的地方。
    """
    seed_limit = limits_for("seed")
    seed_max = int(seed_limit.get("max") or 2**31 - 1)
    return {
        "name": "01",
        "prompt": "",
        "negative_prompt": "",
        "seed": random.randint(0, seed_max),
        "width": max(1, int(width)),
        "height": max(1, int(height)),
        "steps": 0,
        "cfg": 0.0,
    }


# ---- 资产工坊 GPU 后处理（tool=remove-bg / pbr）------------------------------
#
# 与 upscale 同构的「提交期只读图片头」链路：
#  - 模型 id 白名单与缺省值见 WORKSHOP_MODELS / WORKSHOP_DEFAULT_MODEL；
#  - 源图字节 / 长边边界取 ``limits.workshop.<tool>``（cutout 与 pbr 是两条独立边界）；
#  - pbr 的采样步数取 ``limits.workshop.pbr.steps``（越界按契约的钳制语义自动校正）；
#  - 真正的模型加载 / 推理在 worker/daemon.py 的工坊执行分支，本模块不碰模型。


def _workshop_limits(tool: str, *, limits_for) -> dict:  # noqa: ANN001
    """取某个工坊算子的边界块（``limits.workshop.<cutout|pbr>``）；缺项按空表处理。"""
    workshop = limits_for("workshop")
    if not isinstance(workshop, dict):
        return {}
    key = WORKSHOP_LIMIT_KEYS.get(tool, tool)
    item = workshop.get(key)
    if not isinstance(item, dict):
        return {}
    # pbr 的边界块里 steps 是嵌套 dict，与 cutout 的扁平数值块并存，直接返回即可。
    return item


def _workshop_model(tool: str, requested) -> tuple[str, str, bool]:  # noqa: ANN001
    """归一工坊模型 id，返回 ``(model_id, hf_repo, implemented)``；未知 id 抛 RequestError。"""
    catalog = WORKSHOP_MODELS.get(tool) or {}
    if not catalog:
        raise RequestError(f"工坊算子 {tool!r} 没有登记模型目录")
    raw = requested
    if raw is None or raw == "":
        model_id = WORKSHOP_DEFAULT_MODEL.get(tool) or next(iter(catalog))
    elif not isinstance(raw, str):
        raise RequestError("workshop.model 必须是字符串")
    else:
        model_id = raw.strip()
    entry = catalog.get(model_id)
    if entry is None:
        raise RequestError(
            f"{tool} 的模型只支持 {', '.join(catalog)}（收到 {model_id!r}）"
        )
    repo, implemented = entry
    return model_id, repo, implemented


def _workshop_steps(tool: str, raw, *, limits_for) -> int:  # noqa: ANN001
    """工坊采样步数：pbr / relight 按各自契约钳制；其余工具没有步数语义返回 0。"""
    if tool not in ("pbr", "relight"):
        return 0
    spec = _workshop_limits(tool, limits_for=limits_for).get("steps")
    if not isinstance(spec, dict):
        spec = {}
    low = int(spec.get("min") or 1)
    high = int(spec.get("max") or 8)
    default = int(spec.get("default") or low)
    if raw is None:
        return default
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise RequestError("workshop.steps 必须是整数")
    if not float(raw).is_integer():
        raise RequestError("workshop.steps 必须是整数")
    return max(low, min(high, int(raw)))


def parse_workshop_reference(raw, *, tool: str, limits_for) -> dict:  # noqa: ANN001
    """``tool=remove-bg / pbr`` 的源图提交期校验：只读图片头，归一成 ``{image_bytes,width,height}``。

    与 ``parse_upscale_reference`` 的差别：
    - 边界取 ``limits.workshop.<tool>``（maxBytes / maxInputEdge / minInputEdge），
      不是参考图那套 ``limits.reference``；cutout 与 pbr 的输入上限不同（1536 vs 1024）；
    - 不接受蒙版与 strength：工坊算子没有「重绘区域」语义。

    返回的 ``image_bytes`` 供执行期 ``decode_reference_image`` 再完整解码一次。
    """
    if raw is None:
        raise RequestError(f"tool={tool} 需要 reference.image_b64")
    if not isinstance(raw, dict):
        raise RequestError("reference 必须是对象")
    if raw.get("mask_b64") is not None:
        raise RequestError(f"tool={tool} 不支持蒙版（reference.mask_b64 必须省略）")
    limits = _workshop_limits(tool, limits_for=limits_for)
    max_bytes = int(limits.get("maxBytes") or 0)
    max_input_edge = int(limits.get("maxInputEdge") or 0)
    min_input_edge = int(limits.get("minInputEdge") or 0)
    data = _decode_base64_field(
        raw.get("image_b64"),
        "reference.image_b64",
        max_bytes,
        label="源图",
    )
    image = _open_image_header(
        bytes(data),
        formats=REFERENCE_IMAGE_FORMATS,
        label="源图",
        min_edge=min_input_edge,
    )
    try:
        width, height = image.size
    finally:
        _close_quietly(image)
    width, height = int(width), int(height)
    long_edge = max(width, height)
    if max_input_edge > 0 and long_edge > max_input_edge:
        raise RequestError(
            f"源图长边 {long_edge}px 超过 {tool} 的输入上限 {max_input_edge}px"
            f"（contract.limits.workshop.{tool}.maxInputEdge），请先缩小源图再重试"
        )
    return {"image_bytes": data, "width": width, "height": height}


def build_workshop_task(
    width: int,
    height: int,
    *,
    steps: int = 0,
    limits_for,
    prompt: str = "",
    cfg: float = 0.0,
    seed: int | None = None,
) -> dict:  # noqa: ANN001
    """``tool=remove-bg / pbr`` 的执行任务：prompt 空、宽高取源图实际尺寸、cfg=0。

    工坊算子没有采样参数语义（steps 只对 pbr 的记录意义，透传用于日志 / 结果回显）；
    seed 与扩散出图同口径随机，便于结果结构保持同形。
    """
    seed_limit = limits_for("seed")
    seed_max = int(seed_limit.get("max") or 2**31 - 1)
    resolved_seed = random.randint(0, seed_max) if seed is None else max(0, min(seed_max, int(seed)))
    return {
        "name": "01",
        "prompt": str(prompt or ""),
        "negative_prompt": "",
        "seed": resolved_seed,
        "width": max(1, int(width)),
        "height": max(1, int(height)),
        "steps": max(0, int(steps)),
        "cfg": float(cfg or 0.0),
    }


def _parse_workshop_spec(
    spec: dict,
    tool: str,
    *,
    limits_for,
) -> tuple[str, str, int, bool, dict]:
    """解析工坊请求里的模型与步数：兼容 ``workshop`` 块与顶层 ``model/steps`` 两种写法。

    返回 ``(model_id, hf_repo, steps, implemented, options)``；未知模型 / 非法步数直接 400。
    ``options`` 目前只有 relight 使用：提示词、CFG、种子与预设；depth 为空字典。
    """
    workshop = spec.get("workshop")
    if workshop is not None and not isinstance(workshop, dict):
        raise RequestError("workshop 必须是对象")
    workshop = workshop or {}
    # Host 会同时下发顶层 model 与 workshop.model（同一值）；两份都在却不一致说明调用方
    # 拼错了载荷，400 比「取其中一个静默执行」更容易定位问题。
    top_model = spec.get("model")
    nested_model = workshop.get("model")
    if top_model is not None and nested_model is not None:
        if str(top_model).strip() != str(nested_model).strip():
            raise RequestError(
                f"model（{top_model}）与 workshop.model（{nested_model}）不一致"
            )
    model_id, repo, implemented = _workshop_model(
        tool,
        nested_model if nested_model is not None else top_model if top_model is not None else spec.get("modelId"),
    )
    steps = _workshop_steps(
        tool,
        workshop.get("steps", spec.get("steps")),
        limits_for=limits_for,
    )
    options: dict = {}
    if tool == "relight":
        options_spec = workshop.get("options")
        if options_spec is None:
            options_spec = spec.get("options")
        if options_spec is not None and not isinstance(options_spec, dict):
            raise RequestError("workshop.options 必须是对象")
        options_spec = options_spec or {}
        prompt = options_spec.get("prompt", workshop.get("prompt", spec.get("prompt", "")))
        if not isinstance(prompt, str):
            raise RequestError("relight.prompt 必须是字符串")
        max_chars = int(
            (_workshop_limits(tool, limits_for=limits_for).get("maxPromptChars") or 400)
        )
        prompt = prompt.strip()
        if len(prompt) > max_chars:
            raise RequestError(f"relight.prompt 最多 {max_chars} 个字符")
        cfg_spec = _workshop_limits(tool, limits_for=limits_for).get("cfg")
        if not isinstance(cfg_spec, dict):
            cfg_spec = {}
        cfg_low = float(cfg_spec.get("min") or 1)
        cfg_high = float(cfg_spec.get("max") or 7)
        cfg_default = float(cfg_spec.get("default") or 2)
        raw_cfg = options_spec.get("cfg", cfg_default)
        if isinstance(raw_cfg, bool) or not isinstance(raw_cfg, (int, float)):
            raise RequestError("relight.cfg 必须是数字")
        options["cfg"] = max(cfg_low, min(cfg_high, float(raw_cfg)))
        raw_seed = options_spec.get("seed")
        if raw_seed is not None:
            if isinstance(raw_seed, bool) or not isinstance(raw_seed, int):
                raise RequestError("relight.seed 必须是整数")
            seed_max = int(limits_for("seed").get("max") or 2**31 - 1)
            options["seed"] = max(0, min(seed_max, raw_seed))
        preset = options_spec.get("preset", "")
        if preset is not None and not isinstance(preset, str):
            raise RequestError("relight.preset 必须是字符串")
        options["preset"] = str(preset or "").strip()[:80]
        options["prompt"] = prompt
        for key, default, low, high in (
            ("lightX", 0.42, 0.0, 1.0),
            ("lightY", 0.3, 0.0, 1.0),
            ("lightZ", 0.42, 0.08, 1.2),
        ):
            value = options_spec.get(key, default)
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                raise RequestError(f"relight.{key} 必须是数字")
            options[key] = max(low, min(high, float(value)))
        light_color = options_spec.get("lightColor", "#FFF4E0")
        if not isinstance(light_color, str):
            raise RequestError("relight.lightColor 必须是字符串")
        options["lightColor"] = light_color if re.fullmatch(r"#[0-9a-fA-F]{6}", light_color) else "#FFF4E0"
    elif tool == "depth":
        options_spec = workshop.get("options")
        if options_spec is None:
            options_spec = spec.get("options")
        if options_spec is not None and not isinstance(options_spec, dict):
            raise RequestError("workshop.options 必须是对象")
        options_spec = options_spec or {}
        if "ldi" in options_spec and options_spec["ldi"] is not None:
            if not isinstance(options_spec["ldi"], bool):
                raise RequestError("workshop.options.ldi 必须是布尔值")
            if options_spec["ldi"]:
                options["ldi"] = True
    return model_id, repo, steps, implemented, options


def validate_workshop_spec(spec: dict, tool: str, *, limits_for) -> tuple[dict, str, list[dict]]:  # noqa: ANN001
    """``tool=remove-bg / pbr`` 的请求校验：不读 pipeline，合成 1 个工坊任务。

    返回 ``(pipeline_spec, model_id, tasks)``，与 ``validate_generate_spec`` 的生成分支同形。
    pipeline_spec 是 daemon 内部的伪 loader 描述：``workshop`` 块里存模型 id / HF 仓库 /
    是否已接入实现 / pbr 步数，执行分支（``run_workshop_job``）只读它，不加载扩散模型。
    """
    model_id, repo, steps, implemented, options = _parse_workshop_spec(
        spec,
        tool,
        limits_for=limits_for,
    )
    reference = parse_workshop_reference(spec.get("reference"), tool=tool, limits_for=limits_for)
    task = build_workshop_task(
        reference["width"],
        reference["height"],
        steps=steps,
        limits_for=limits_for,
        prompt=options.get("prompt", ""),
        cfg=options.get("cfg", 0.0),
        seed=options.get("seed"),
    )
    pipeline = {
        "loader": WORKSHOP_PIPELINE_LOADER,
        "base": tool,
        "workshop": {
            "model": model_id,
            "repo": repo,
            "steps": steps,
            "implemented": implemented,
            "options": options,
        },
    }
    return pipeline, repo, [task]


# ---- 图生 3D（tool=mesh3d，M4.4a）--------------------------------------------
#
# 与 upscale / 工坊算子同构的「提交期只读图片头」链路，三处差别：
#  - 源图只收**带透明通道的 PNG**：图生 3D 对背景极敏感，脏背景会被直接烧进网格，
#    所以宁可提交期 400 让用户先过一遍去背，也不放行 RGB / JPEG 硬跑；
#  - 边界取 ``limits.mesh3d``（源图长边 / 字节 / 目标面数 / texture 能力），不是工坊那套；
#  - 产物是一个二进制 ``.glb``（不是图片），执行期不走 channel 编码。

# daemon 内部的伪 loader 名：让提交期能按 loader 分流到 3D 源图校验，
# 且不会与真实扩散 loader 冲突（与 WORKSHOP_PIPELINE_LOADER 同一手法）。
MESH3D_PIPELINE_LOADER = "mesh3d"
MESH3D_PAINT_LOADER = "mesh3d-paint"

# 远端模型目录（与契约 ``MESH3D.models`` 同值）：id → (HF 仓库, 是否支持贴图, 是否已接入实现)。
# 2mini 输出几何白模；2.1 在 3d-devel 容器下支持 Shape → Paint 分段 PBR 贴图。
MESH3D_MODELS: dict[str, tuple[str, bool, bool]] = {
    "hunyuan3d-2mini": ("tencent/Hunyuan3D-2mini", False, True),
    "hunyuan3d-2.1": ("tencent/Hunyuan3D-2.1", True, True),
    "trellis2-4b": ("microsoft/TRELLIS.2-4B", True, True),
}

# 缺省模型 id（与契约 MESH3D.defaultModel 同值）。
MESH3D_DEFAULT_MODEL = "hunyuan3d-2mini"

# PNG 里带透明语义的像素模式：真彩 / 灰度 + Alpha，以及调色板 / 真彩 + tRNS。
_ALPHA_MODES = frozenset({"RGBA", "LA", "PA"})
_TRANSPARENCY_MODES = frozenset({"P", "RGB"})


def _mesh3d_limits(*, limits_for) -> dict:  # noqa: ANN001
    """``limits.mesh3d`` 边界块；缺项按空表处理（旧契约未下发时也能量出清楚的错误）。"""
    spec = limits_for("mesh3d")
    return spec if isinstance(spec, dict) else {}


def _mesh3d_model(requested, *, limits_for) -> tuple[str, str, bool]:  # noqa: ANN001
    """归一 3D 模型 id，返回 ``(model_id, hf_repo, texture_supported)``；未知 id 抛 RequestError。"""
    catalog = dict(MESH3D_MODELS)
    # 契约下发的模型目录优先：远端登记表是兜底，两边不一致时以 Host 下发的为准。
    for item in _mesh3d_limits(limits_for=limits_for).get("models") or []:
        if not isinstance(item, dict):
            continue
        model_id = str(item.get("id") or "").strip()
        repo = str(item.get("repo") or "").strip()
        if model_id and repo:
            fallback = catalog.get(model_id)
            catalog[model_id] = (repo, bool(item.get("texture")), fallback[2] if fallback else False)
    if not catalog:
        raise RequestError("图生 3D 没有登记模型目录（contract.limits.mesh3d.models）")
    if requested is None or requested == "":
        model_id = MESH3D_DEFAULT_MODEL if MESH3D_DEFAULT_MODEL in catalog else next(iter(catalog))
    elif not isinstance(requested, str):
        raise RequestError("mesh3d.model 必须是字符串")
    else:
        model_id = requested.strip()
    entry = catalog.get(model_id)
    if entry is None:
        raise RequestError(
            f"mesh3d 的模型只支持 {', '.join(catalog)}（收到 {model_id!r}）"
        )
    repo, texture_supported, _implemented = entry
    return model_id, repo, texture_supported


def _mesh3d_target_faces(raw, *, limits_for) -> int:  # noqa: ANN001
    """目标面数：按契约 ``limits.mesh3d.targetFaces`` 钳制（越界自动校正，与其它参数一致）。"""
    spec = _mesh3d_limits(limits_for=limits_for).get("targetFaces")
    if not isinstance(spec, dict):
        spec = {}
    low = int(spec.get("min") or 1000)
    high = int(spec.get("max") or 200000)
    default = int(spec.get("default") or low)
    if raw is None:
        return default
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise RequestError("mesh3d.targetFaces 必须是整数")
    if not float(raw).is_integer():
        raise RequestError("mesh3d.targetFaces 必须是整数")
    return max(low, min(high, int(raw)))


def _mesh3d_seed(raw, *, limits_for) -> int:  # noqa: ANN001
    """随机种子：按契约 ``limits.seed.max`` 钳制；缺省 0（Host 总是显式下发它自己的种子）。"""
    spec = limits_for("seed")
    seed_max = int(spec.get("max") or 2**31 - 1)
    if raw is None:
        return 0
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise RequestError("mesh3d.seed 必须是整数")
    if not float(raw).is_integer():
        raise RequestError("mesh3d.seed 必须是整数")
    return max(0, min(seed_max, int(raw)))


def _mesh3d_resolution(raw, *, model_id: str, limits_for) -> int:  # noqa: ANN001
    """分辨率档位：只接受该模型契约里登记过的档位（缺省取 ``limits.mesh3d.resolution``）。"""
    limits = _mesh3d_limits(limits_for=limits_for)
    allowed: set[int] = set()
    for item in limits.get("models") or []:
        if not isinstance(item, dict) or str(item.get("id") or "") != model_id:
            continue
        for entry in item.get("resolutions") or []:
            if isinstance(entry, dict):
                try:
                    allowed.add(int(entry.get("value")))
                except (TypeError, ValueError):
                    continue
    if not allowed:
        try:
            allowed = {int(limits.get("resolution") or 512)}
        except (TypeError, ValueError):
            allowed = {512}
    default = int(limits.get("resolution") or 512)
    if default not in allowed:
        default = min(allowed)
    if raw is None:
        return default
    if isinstance(raw, bool) or not isinstance(raw, (int, float)) or not float(raw).is_integer():
        raise RequestError("mesh3d.resolution 必须是整数")
    value = int(raw)
    if value not in allowed:
        supported = " / ".join(str(item) for item in sorted(allowed))
        raise RequestError(f"模型 {model_id} 的分辨率只支持 {supported}（收到 {value}）")
    return value


def _image_has_alpha(image) -> bool:  # noqa: ANN001
    """只读头部判断图片是否带透明通道：RGBA / LA / PA，或 P / RGB + tRNS。"""
    mode = str(getattr(image, "mode", "") or "").upper()
    if mode in _ALPHA_MODES:
        return True
    if mode not in _TRANSPARENCY_MODES:
        return False
    info = getattr(image, "info", None)
    return isinstance(info, dict) and info.get("transparency") is not None


def parse_spatial3dgs_reference(raw, *, limits_for) -> dict:  # noqa: ANN001
    """``tool=spatial3dgs`` 的源图提交期校验：接受 PNG / JPEG，按 ``limits.spatial3dgs`` 校验字节与边长。"""
    if raw is None:
        raise RequestError("tool=spatial3dgs 需要 reference.image_b64")
    if not isinstance(raw, dict):
        raise RequestError("reference 必须是对象")
    if raw.get("mask_b64") is not None:
        raise RequestError("tool=spatial3dgs 不支持蒙版（reference.mask_b64 必须省略）")
    limits = limits_for("spatial3dgs") if callable(limits_for) else {}
    limits = limits if isinstance(limits, dict) else {}
    max_bytes = int(limits.get("maxBytes") or 0)
    max_input_edge = int(limits.get("maxInputEdge") or 0)
    min_input_edge = int(limits.get("minInputEdge") or 0)
    data = _decode_base64_field(
        raw.get("image_b64"),
        "reference.image_b64",
        max_bytes,
        label="源图",
    )
    image = _open_image_header(
        bytes(data),
        formats=("PNG", "JPEG"),
        label="源图",
        min_edge=min_input_edge,
    )
    try:
        width, height = image.size
    finally:
        _close_quietly(image)
    width, height = int(width), int(height)
    long_edge = max(width, height)
    if max_input_edge > 0 and long_edge > max_input_edge:
        raise RequestError(
            f"源图长边 {long_edge}px 超过 spatial3dgs 的输入上限 {max_input_edge}px"
        )
    return {"image_bytes": data, "width": width, "height": height}


def validate_spatial3dgs_spec(spec: dict, *, limits_for) -> tuple[dict, str, list[dict]]:  # noqa: ANN001
    """``tool=spatial3dgs`` 的请求校验：校验模型与输出格式（spz / ply），合成 1 个任务。"""
    limits = limits_for("spatial3dgs") if callable(limits_for) else {}
    limits = limits if isinstance(limits, dict) else {}
    block = spec.get("spatial3dgs")
    if block is not None and not isinstance(block, dict):
        raise RequestError("spatial3dgs 必须是对象")
    block = block or {}
    top_model = spec.get("model")
    nested_model = block.get("model")
    if top_model is not None and nested_model is not None:
        if str(top_model).strip() != str(nested_model).strip():
            raise RequestError(f"model（{top_model}）与 spatial3dgs.model（{nested_model}）不一致")
    requested_model = str(nested_model if nested_model is not None else (top_model or spec.get("modelId") or "ml-sharp")).strip()
    allowed_models = {
        str(m.get("id")): str(m.get("repo") or "apple/Sharp")
        for m in (limits.get("models") or [{"id": "ml-sharp", "repo": "apple/Sharp"}])
        if isinstance(m, dict) and m.get("id")
    }
    if requested_model not in allowed_models:
        raise RequestError(f"spatial3dgs 不支持模型 {requested_model!r}")
    raw_fmt = block.get("format", spec.get("format"))
    allowed_formats = tuple(limits.get("formats") or ("spz", "ply"))
    fmt = str(raw_fmt or limits.get("defaultFormat") or "spz").strip().lower()
    if fmt not in allowed_formats:
        raise RequestError(f"spatial3dgs 不支持格式 {fmt!r}（支持 {', '.join(allowed_formats)}）")
    raw_precision = block.get("precision", spec.get("precision"))
    allowed_precisions = tuple(limits.get("precisions") or ("auto", "bf16", "fp16", "fp32"))
    precision = str(raw_precision or limits.get("defaultPrecision") or "auto").strip().lower()
    if precision not in allowed_precisions:
        raise RequestError(
            f"spatial3dgs 不支持精度 {precision!r}（支持 {', '.join(allowed_precisions)}）"
        )
    pipeline = {
        "loader": SPATIAL3DGS_PIPELINE_LOADER,
        "base": requested_model,
        "spatial3dgs": {
            "model": requested_model,
            "repo": allowed_models[requested_model],
            "format": fmt,
            "precision": precision,
        },
    }
    task = {
        "name": "01",
        "prompt": "",
        "negative_prompt": "",
        "seed": 0,
        "width": 512,
        "height": 512,
        "steps": 0,
        "cfg": 0.0,
    }
    return pipeline, allowed_models[requested_model], [task]


def parse_mesh3d_reference(raw, *, limits_for) -> dict:  # noqa: ANN001
    """``tool=mesh3d`` 的源图提交期校验：只收带 Alpha 的 PNG，归一回 ``{image_bytes,width,height}``。

    为什么不接受 JPEG / RGB PNG：图生 3D 的输入被视为「孤立物体」，背景会被 VAE 当成
    几何的一部分；没有 alpha 就无从裁剪，硬跑只会得到一坨带背景的网格。这里提前 400 并
    在文案里指出「先去背」，比执行期失败可解释得多。

    ``image_bytes`` 供执行期 ``decode_reference_image`` 再完整解码一次。
    """
    if raw is None:
        raise RequestError("tool=mesh3d 需要 reference.image_b64")
    if not isinstance(raw, dict):
        raise RequestError("reference 必须是对象")
    if raw.get("mask_b64") is not None:
        raise RequestError("tool=mesh3d 不支持蒙版（reference.mask_b64 必须省略）")
    limits = _mesh3d_limits(limits_for=limits_for)
    max_bytes = int(limits.get("maxBytes") or 0)
    max_input_edge = int(limits.get("maxInputEdge") or 0)
    min_input_edge = int(limits.get("minInputEdge") or 0)
    data = _decode_base64_field(
        raw.get("image_b64"),
        "reference.image_b64",
        max_bytes,
        label="源图",
    )
    image = _open_image_header(
        bytes(data),
        formats=("PNG",),
        label="源图",
        min_edge=min_input_edge,
    )
    try:
        if not _image_has_alpha(image):
            raise RequestError(
                "图生 3D 的源图必须是带透明通道的 PNG（RGBA）：请先在工坊「抹除背景」"
                "或本机去背后再提交"
            )
        width, height = image.size
    finally:
        _close_quietly(image)
    width, height = int(width), int(height)
    long_edge = max(width, height)
    if max_input_edge > 0 and long_edge > max_input_edge:
        raise RequestError(
            f"源图长边 {long_edge}px 超过 mesh3d 的输入上限 {max_input_edge}px"
            f"（contract.limits.mesh3d.maxInputEdge），请先缩小源图再重试"
        )
    return {"image_bytes": data, "width": width, "height": height}


def build_mesh3d_task(width: int, height: int, *, limits_for) -> dict:  # noqa: ANN001
    """``tool=mesh3d`` 的执行任务：prompt 空、cfg=0、宽高取源图实际尺寸。

    与 ``build_workshop_task`` 同形（Job 只用于携带源图尺寸与随机种子），网格参数
    （目标面数 / 是否贴图）放在 pipeline 的 ``mesh3d`` 块里，不进任务。
    """
    seed_limit = limits_for("seed")
    seed_max = int(seed_limit.get("max") or 2**31 - 1)
    return {
        "name": "01",
        "prompt": "",
        "negative_prompt": "",
        "seed": random.randint(0, seed_max),
        "width": max(1, int(width)),
        "height": max(1, int(height)),
        "steps": 0,
        "cfg": 0.0,
    }


def validate_mesh3d_spec(spec: dict, *, limits_for) -> tuple[dict, str, list[dict]]:  # noqa: ANN001
    """``tool=mesh3d`` 的请求校验：不读 pipeline，合成 1 个 3D 任务。

    返回 ``(pipeline_spec, model_id, tasks)``，与 ``validate_generate_spec`` 的生成分支同形。
    pipeline_spec 是 daemon 内部的伪 loader 描述：``mesh3d`` 块里存模型 / HF 仓库 /
    目标面数 / 是否贴图 / 是否已接入实现，执行分支只读它。
    """
    block = spec.get("mesh3d")
    if block is not None and not isinstance(block, dict):
        raise RequestError("mesh3d 必须是对象")
    block = block or {}
    # 与工坊算子同一口径：顶层 model 与 mesh3d.model 同时给出却不一致，说明调用方拼错了载荷。
    top_model = spec.get("model")
    nested_model = block.get("model")
    if top_model is not None and nested_model is not None:
        if str(top_model).strip() != str(nested_model).strip():
            raise RequestError(f"model（{top_model}）与 mesh3d.model（{nested_model}）不一致")
    requested_model = nested_model if nested_model is not None else top_model
    if requested_model is None:
        requested_model = spec.get("modelId")
    model_id, repo, texture_supported = _mesh3d_model(requested_model, limits_for=limits_for)

    raw_texture = block.get("texture", spec.get("texture"))
    if raw_texture is None:
        texture = False
    elif isinstance(raw_texture, bool):
        texture = raw_texture
    else:
        raise RequestError("mesh3d.texture 必须是布尔值")
    if texture and not texture_supported:
        raise RequestError(
            f"模型 {model_id} 只输出几何白模（texture=false）："
            "带贴图的 PBR 需要在 24GB 容器里用 Hunyuan3D-2.1 / TRELLIS.2（见 M4.4b）"
        )

    target_faces = _mesh3d_target_faces(
        block.get("targetFaces", spec.get("targetFaces")),
        limits_for=limits_for,
    )
    # 多视图槽：模型没登记 supportsViews 时直接拒绝。绕过 Host 直连 daemon 的调用方
    # 同样要被拦，否则补视图会被静默丢弃，用户以为用了三视图。
    raw_views = block.get("views", spec.get("views"))
    if raw_views not in (None, []):
        if not isinstance(raw_views, list):
            raise RequestError("mesh3d.views 必须是数组")
        supported = any(
            item.get("supportsViews") is True
            for item in (_mesh3d_limits(limits_for=limits_for).get("models") or [])
            if isinstance(item, dict) and str(item.get("id") or "") == model_id
        )
        if not supported:
            raise RequestError(f"模型 {model_id} 暂不支持补充视角；当前只消费主视图")
    seed = _mesh3d_seed(block.get("seed", spec.get("seed")), limits_for=limits_for)
    resolution = _mesh3d_resolution(
        block.get("resolution", spec.get("resolution")),
        model_id=model_id,
        limits_for=limits_for,
    )
    reference = parse_mesh3d_reference(spec.get("reference"), limits_for=limits_for)
    task = build_mesh3d_task(reference["width"], reference["height"], limits_for=limits_for)
    # 覆盖 build 阶段的随机值：Host 掷的种子必须原样到达采样器，否则「带回参数」不可复现。
    task["seed"] = seed
    implemented = MESH3D_MODELS.get(model_id, ("", False, False))[2]
    pipeline = {
        "loader": MESH3D_PIPELINE_LOADER,
        "base": MESH3D_TOOL,
        "mesh3d": {
            "model": model_id,
            "repo": repo,
            "targetFaces": target_faces,
            "texture": texture,
            "seed": seed,
            "resolution": resolution,
            # 快抽白模默认开启：Host 不传时远端按默认启用，FlashVDM 装配失败会自行降级。
            "flashVdm": block.get("flashVdm") is not False,
            "implemented": implemented,
        },
    }
    return pipeline, repo, [task]


def validate_mesh3d_paint_spec(spec: dict, *, limits_for) -> tuple[dict, str, list[dict]]:  # noqa: ANN001
    """``tool=mesh3d-paint``：已有网格 + 源图 → 只跑 Paint 段。

    网格由请求体直接上传（base64 GLB），源图仍走同一套 Alpha PNG 校验，
    因为 Paint 的多视角参考色需要它。
    """
    limits = _mesh3d_limits(limits_for=limits_for)
    block = spec.get("mesh3d")
    if block is not None and not isinstance(block, dict):
        raise RequestError("mesh3d 必须是对象")
    block = block or {}
    mesh_b64 = block.get("mesh_b64", spec.get("mesh_b64"))
    if not isinstance(mesh_b64, str) or not mesh_b64.strip():
        raise RequestError("mesh3d-paint 需要 mesh3d.mesh_b64（已有 .glb 网格）")
    max_mesh_bytes = int(block.get("maxMeshBytes") or limits.get("maxOutputBytes") or 0)
    mesh_bytes = _decode_base64_field(mesh_b64, "mesh3d.mesh_b64", max_mesh_bytes, label="网格")
    if len(mesh_bytes) < 12 or bytes(mesh_bytes[:4]) != b"glTF":
        raise RequestError("mesh3d.mesh_b64 不是合法的 GLB 容器")
    model_id, repo, texture_supported = _mesh3d_model(
        block.get("model", spec.get("model")),
        limits_for=limits_for,
    )
    if not texture_supported:
        raise RequestError(f"模型 {model_id} 不支持贴图；请使用 Hunyuan3D-2.1 的 Paint 段")
    target_faces = _mesh3d_target_faces(
        block.get("targetFaces", spec.get("targetFaces")),
        limits_for=limits_for,
    )
    reference = parse_mesh3d_reference(spec.get("reference"), limits_for=limits_for)
    task = build_mesh3d_task(reference["width"], reference["height"], limits_for=limits_for)
    task["seed"] = _mesh3d_seed(block.get("seed", spec.get("seed")), limits_for=limits_for)
    pipeline = {
        "loader": MESH3D_PAINT_LOADER,
        "base": MESH3D_TOOL,
        "mesh3d": {
            "model": model_id,
            "repo": repo,
            "targetFaces": target_faces,
            "texture": True,
            "mesh_bytes": mesh_bytes,
            "implemented": MESH3D_MODELS.get(model_id, ("", False, False))[2],
        },
    }
    return pipeline, repo, [task]


def _is_allowed_video_lora_url(url: str) -> bool:
    """只放行白名单托管站点的 HTTPS 直链，避免任意 URL SSRF。"""
    try:
        parsed = urllib.parse.urlparse(str(url or "").strip())
        if parsed.scheme != "https" or not parsed.hostname:
            return False
        host = parsed.hostname.lower()
        return any(host == allowed or host.endswith(f".{allowed}") for allowed in VIDEO_ALLOWED_LORA_HOSTS)
    except Exception:
        return False


_UNSAFE_MODEL_SUFFIXES = (".ckpt", ".pt", ".pth", ".bin", ".pkl")


def validate_custom_model_url(raw_url: object, field_name: str) -> str:
    """校验自定义底模远程 URL：仅允许白名单域名 HTTPS 直链，且拒绝 .ckpt/.pt 等不安全格式。"""
    if raw_url is None or raw_url == "":
        return ""
    if not isinstance(raw_url, str):
        raise RequestError(f"{field_name} 必须是字符串")
    url = raw_url.strip()
    if not url:
        return ""
    if not _is_allowed_video_lora_url(url):
        raise RequestError(
            f"{field_name} 仅支持 Civitai / HuggingFace / ModelScope HTTPS 直链"
        )
    path_only = urllib.parse.urlparse(url).path.lower()
    if any(path_only.endswith(ext) for ext in _UNSAFE_MODEL_SUFFIXES):
        raise RequestError(
            f"{field_name} 不支持 .ckpt / .pt 等 Pickle 权重格式，请使用 .safetensors 或 .gguf"
        )
    filename = path_only.rsplit("/", 1)[-1]
    if "." in filename and not (filename.endswith(".safetensors") or filename.endswith(".gguf")):
        raise RequestError(
            f"{field_name} 文件扩展名受限，仅支持 .safetensors 或 .gguf"
        )
    return url


def _validate_video_lora_entry(entry: object, *, index: int, stage: str) -> dict:
    """校验单条视频 LoRA 规格（本地路径 / HF repo+weight / 白名单 HTTPS 直链）。"""
    if not isinstance(entry, dict):
        raise RequestError(f"video.loras.{stage}[{index}] 必须是对象")
    raw_scale = entry.get("scale", entry.get("weight", 1.0))
    if isinstance(raw_scale, bool) or not isinstance(raw_scale, (int, float)) or not math.isfinite(float(raw_scale)):
        raise RequestError(f"video.loras.{stage}[{index}].scale 必须是有限数字")
    scale = float(raw_scale)
    if scale < -4.0 or scale > 4.0:
        raise RequestError(f"video.loras.{stage}[{index}].scale 必须在 -4.0..4.0 之间")

    url = str(entry.get("url") or "").strip()
    path = str(entry.get("path") or "").strip()
    repo = str(entry.get("repo") or "").strip()
    weight_file = str(entry.get("weightFile") or entry.get("weight_file") or entry.get("file") or "").strip()
    if repo.startswith("url:"):
        url = repo[4:].strip()
        repo = ""

    if url:
        if not _is_allowed_video_lora_url(url):
            raise RequestError(
                f"video.loras.{stage}[{index}] 的远端 URL 仅支持 Civitai / HuggingFace / ModelScope HTTPS 直链"
            )
    elif path:
        if ".." in path.replace("\\", "/").split("/") or not path.lower().endswith(".safetensors"):
            raise RequestError(
                f"video.loras.{stage}[{index}].path 必须是合法的 .safetensors 路径且不能含 '..'"
            )
        if not os.path.isabs(path) and not path.startswith("loras/"):
            raise RequestError(
                f"video.loras.{stage}[{index}].path 必须是绝对路径或 loras/ 相对路径"
            )
    elif repo:
        if not _valid_pipeline_base(repo):
            raise RequestError(f"video.loras.{stage}[{index}].repo 格式非法")
    else:
        raise RequestError(f"video.loras.{stage}[{index}] 缺少 url / path / repo 来源")

    name = str(entry.get("name") or entry.get("id") or weight_file or os.path.basename(path) or f"{stage}_{index}").strip()
    return {
        "name": name,
        "scale": scale,
        **({"url": url} if url else {}),
        **({"path": path} if path else {}),
        **({"repo": repo} if repo else {}),
        **({"file": weight_file} if weight_file else {}),
        "nsfw": bool(entry.get("nsfw", False)),
    }


def _normalize_video_loras(raw: object, *, max_per_stage: int) -> dict[str, list[dict]]:
    """支持扁平列表（同时挂到 high/low 或按 stage 字段分流）与 {high_noise, low_noise} 双槽对象。"""
    if raw is None:
        return {"high_noise": [], "low_noise": []}
    high_raw: list[object] = []
    low_raw: list[object] = []
    if isinstance(raw, list):
        for item in raw:
            if isinstance(item, dict) and str(item.get("stage") or "").strip().lower() in ("low", "low_noise", "lowNoise"):
                low_raw.append(item)
            else:
                high_raw.append(item)
    elif isinstance(raw, dict):
        hi = raw.get("high_noise") if "high_noise" in raw else raw.get("highNoise")
        lo = raw.get("low_noise") if "low_noise" in raw else raw.get("lowNoise")
        if hi is not None and not isinstance(hi, list):
            raise RequestError("video.loras.high_noise 必须是数组")
        if lo is not None and not isinstance(lo, list):
            raise RequestError("video.loras.low_noise 必须是数组")
        high_raw = list(hi or [])
        low_raw = list(lo or [])
    else:
        raise RequestError("video.loras 必须是数组或 {high_noise, low_noise} 对象")

    if len(high_raw) > max_per_stage:
        raise RequestError(f"video.loras.high_noise 最多允许 {max_per_stage} 个 LoRA")
    if len(low_raw) > max_per_stage:
        raise RequestError(f"video.loras.low_noise 最多允许 {max_per_stage} 个 LoRA")
    return {
        "high_noise": [_validate_video_lora_entry(item, index=i, stage="high_noise") for i, item in enumerate(high_raw)],
        "low_noise": [_validate_video_lora_entry(item, index=i, stage="low_noise") for i, item in enumerate(low_raw)],
    }


def _validate_video_checkpoint_entry(entry: object, *, stage: str) -> dict:
    """校验单槽自定义同架构视频底模覆盖（支持 .gguf 与 .safetensors）。"""
    if not isinstance(entry, dict):
        raise RequestError(f"video.checkpoints.{stage} 必须是对象")

    url = str(entry.get("url") or "").strip()
    path = str(entry.get("path") or "").strip()
    repo = str(entry.get("repo") or "").strip()
    weight_file = str(entry.get("weightFile") or entry.get("weight_file") or entry.get("file") or "").strip()
    if repo.startswith("url:"):
        url = repo[4:].strip()
        repo = ""

    valid_exts = (".gguf", ".safetensors")
    if url:
        if not _is_allowed_video_lora_url(url):
            raise RequestError(
                f"video.checkpoints.{stage} 的远端 URL 仅支持 Civitai / HuggingFace / ModelScope HTTPS 直链"
            )
    elif path:
        lower_path = path.lower()
        if ".." in path.replace("\\", "/").split("/") or not lower_path.endswith(valid_exts):
            raise RequestError(
                f"video.checkpoints.{stage}.path 必须是合法的 .gguf 或 .safetensors 路径且不能含 '..'"
            )
        if not os.path.isabs(path) and not path.startswith(("models/", "checkpoints/")):
            raise RequestError(
                f"video.checkpoints.{stage}.path 必须是绝对路径或 models/ 相对路径"
            )
    elif repo:
        if not _valid_pipeline_base(repo):
            raise RequestError(f"video.checkpoints.{stage}.repo 格式非法")
        if not weight_file or not weight_file.lower().endswith(valid_exts):
            raise RequestError(f"video.checkpoints.{stage}.file 必须是 .gguf 或 .safetensors 文件")
    else:
        raise RequestError(f"video.checkpoints.{stage} 缺少 url / path / repo 来源")

    sha256 = str(entry.get("sha256") or "").strip().lower()
    if sha256 and (len(sha256) != 64 or any(ch not in "0123456789abcdef" for ch in sha256)):
        raise RequestError(f"video.checkpoints.{stage}.sha256 必须是 64 位十六进制哈希")

    name = str(entry.get("name") or entry.get("id") or weight_file or os.path.basename(path) or f"{stage}_ckpt").strip()
    return {
        "name": name,
        **({"url": url} if url else {}),
        **({"path": path} if path else {}),
        **({"repo": repo} if repo else {}),
        **({"file": weight_file} if weight_file else {}),
        **({"sha256": sha256} if sha256 else {}),
        "nsfw": bool(entry.get("nsfw", False)),
    }


def _normalize_video_checkpoints(raw: object) -> dict[str, dict] | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise RequestError("video.checkpoints 必须是对象（支持 high_noise / low_noise）")
    result: dict[str, dict] = {}
    hi_raw = raw.get("high_noise", raw.get("highNoise"))
    lo_raw = raw.get("low_noise", raw.get("lowNoise"))
    if hi_raw is not None:
        result["high_noise"] = _validate_video_checkpoint_entry(hi_raw, stage="high_noise")
    if lo_raw is not None:
        result["low_noise"] = _validate_video_checkpoint_entry(lo_raw, stage="low_noise")
    return result or None


def _validate_video_audio_checkpoint(entry: object) -> dict:
    if not isinstance(entry, dict):
        raise RequestError("video.audio.checkpoint 必须是对象")
    path = str(entry.get("path") or "").strip()
    url = str(entry.get("url") or "").strip()
    repo = str(entry.get("repo") or "").strip()
    filename = str(entry.get("file") or "").strip()
    sha256 = str(entry.get("sha256") or "").strip()
    if not path and not url and not repo:
        raise RequestError("video.audio.checkpoint 必须提供 path、url 或 repo")
    if repo and not filename:
        raise RequestError("video.audio.checkpoint 使用 repo 时必须提供 file")
    allowed_exts = (".safetensors", ".pth", ".pt")
    for candidate in (path, filename, url.split("?", 1)[0] if url else ""):
        if candidate and "." in candidate.rsplit("/", 1)[-1]:
            if not candidate.lower().endswith(allowed_exts):
                raise RequestError(
                    f"video.audio.checkpoint 文件格式不受支持：{candidate}（仅支持 {', '.join(allowed_exts)}）"
                )
    if url and not (url.startswith("https://") or url.startswith("http://")):
        raise RequestError("video.audio.checkpoint.url 必须以 http:// 或 https:// 开头")
    return {
        **({"name": str(entry.get("name") or filename or "v2a-checkpoint").strip()} if entry.get("name") or filename else {}),
        **({"path": path} if path else {}),
        **({"url": url} if url else {}),
        **({"repo": repo} if repo else {}),
        **({"file": filename} if filename else {}),
        **({"sha256": sha256} if sha256 else {}),
        "nsfw": bool(entry.get("nsfw", False)),
    }


def _normalize_video_audio(raw: object) -> dict | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise RequestError("video.audio 必须是对象")
    enabled = raw.get("enabled", False)
    if not isinstance(enabled, bool):
        raise RequestError("video.audio.enabled 必须是布尔值")
    if not enabled:
        return None
    backend = str(raw.get("backend") or "mmaudio").strip().lower()
    if backend != "mmaudio":
        raise RequestError(f"不支持的视频配音后端：{backend!r}（目前支持 mmaudio）")
    variant = str(raw.get("variant") or "large_44k_v2").strip()
    allowed_variants = ("small_16k", "small_44k", "medium_44k", "large_44k", "large_44k_v2")
    if variant not in allowed_variants:
        raise RequestError(f"video.audio.variant 不受支持：{variant!r}（支持 {', '.join(allowed_variants)}）")
    preset = str(raw.get("preset") or "").strip().lower()
    if preset and preset not in VIDEO_AUDIO_PRESETS:
        raise RequestError(
            f"video.audio.preset 不受支持：{preset!r}（支持 {', '.join(VIDEO_AUDIO_PRESETS)}）"
        )
    # NSFW_MM 预设必须落在 large_44k 架构上：权重来自 large_44k 微调，
    # 与 large_44k_v2 的模块形状不兼容，混用会在 load_weights 时报键不匹配。
    # 预设是权威：UI 只发 preset，缺省 variant 会被默认值填成 large_44k_v2，
    # 这里必须纠正回预设架构；只有用户显式指定了另一种架构才报错。
    if preset == "nsfw_mm":
        raw_variant = str(raw.get("variant") or "").strip()
        if raw_variant and raw_variant != "large_44k":
            raise RequestError(
                f"video.audio.preset=nsfw_mm 只能搭配 variant=large_44k（收到 {raw_variant}）"
            )
        variant = "large_44k"
    prompt = str(raw.get("prompt") or "").strip()[:500]
    negative_prompt = str(raw.get("negative_prompt") or raw.get("negativePrompt") or "").strip()[:300]
    raw_steps = raw.get("steps", 25)
    if isinstance(raw_steps, bool) or not isinstance(raw_steps, int) or raw_steps < 4 or raw_steps > 50:
        raise RequestError("video.audio.steps 必须是 4..50 的整数")
    raw_cfg = raw.get("cfg_strength", raw.get("cfgStrength", 4.5))
    if isinstance(raw_cfg, bool) or not isinstance(raw_cfg, (int, float)) or float(raw_cfg) < 1.0 or float(raw_cfg) > 10.0:
        raise RequestError("video.audio.cfg_strength 必须是 1.0..10.0 的数字")
    raw_audio_seed = raw.get("seed")
    audio_seed = None
    if raw_audio_seed is not None:
        if isinstance(raw_audio_seed, bool) or not isinstance(raw_audio_seed, int) or raw_audio_seed < 0:
            raise RequestError("video.audio.seed 必须是非负整数")
        audio_seed = raw_audio_seed
    ckpt_raw = raw.get("checkpoint")
    checkpoint = _validate_video_audio_checkpoint(ckpt_raw) if ckpt_raw is not None else None
    return {
        "enabled": True,
        "backend": backend,
        **({"preset": preset} if preset else {}),
        "variant": variant,
        "prompt": prompt,
        "negative_prompt": negative_prompt,
        "steps": raw_steps,
        "cfg_strength": round(float(raw_cfg), 2),
        **({"seed": audio_seed} if audio_seed is not None else {}),
        **({"checkpoint": checkpoint} if checkpoint else {}),
    }


def parse_video_reference(raw: object, *, limits_for) -> dict | None:  # noqa: ANN001
    """校验 ``tool=video`` 的可选首帧与尾帧图片：只读图片头，限制 <= firstFrameMaxBytes（默认 16 MiB）。"""
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise RequestError("reference 必须是对象（包含 image_b64）")
    video_limits = limits_for("video") or {}
    max_bytes = int(video_limits.get("firstFrameMaxBytes") or 16 * 1024 * 1024)
    image_bytes = _decode_base64_field(
        raw.get("image_b64"),
        "reference.image_b64",
        max_bytes,
        label="首帧参考图",
    )
    image = _open_image_header(
        image_bytes,
        formats=(*REFERENCE_IMAGE_FORMATS, "WEBP"),
        label="首帧参考图",
    )
    try:
        width, height = int(image.width), int(image.height)
    finally:
        _close_quietly(image)
    if width < 64 or height < 64:
        raise RequestError(f"首帧参考图分辨率过小（{width}×{height}），至少 64×64")
    parsed: dict = {
        "image_bytes": image_bytes,
        "width": width,
        "height": height,
    }

    last_raw = raw.get("last_image_b64")
    if last_raw is not None and last_raw != "":
        last_bytes = _decode_base64_field(
            last_raw,
            "reference.last_image_b64",
            max_bytes,
            label="尾帧参考图",
        )
        last_image = _open_image_header(
            last_bytes,
            formats=(*REFERENCE_IMAGE_FORMATS, "WEBP"),
            label="尾帧参考图",
        )
        try:
            last_w, last_h = int(last_image.width), int(last_image.height)
        finally:
            _close_quietly(last_image)
        if last_w < 64 or last_h < 64:
            raise RequestError(f"尾帧参考图分辨率过小（{last_w}×{last_h}），至少 64×64")
        parsed["last_image_bytes"] = last_bytes
        parsed["last_width"] = last_w
        parsed["last_height"] = last_h

    return parsed


def validate_video_spec(spec: dict, *, limits_for) -> tuple[dict, str, list[dict]]:  # noqa: ANN001
    """``tool=video`` 的请求校验：支持 Wan 2.2（预留 LTX-2.5），合成 1 个视频任务。"""
    block = spec.get("video")
    if block is not None and not isinstance(block, dict):
        raise RequestError("video 必须是对象")
    block = block or {}
    video_limits = limits_for("video") or {}

    allowed_backends = tuple(video_limits.get("backends") or VIDEO_BACKENDS)
    backend = str(block.get("backend") or "wan22").strip().lower()
    if backend not in allowed_backends:
        raise RequestError(f"不支持的视频后端：{backend!r}（支持 {', '.join(allowed_backends)}）")

    allowed_modes = tuple(video_limits.get("modes") or VIDEO_MODES)
    default_mode = str(video_limits.get("defaultMode") or "balanced")
    mode = str(block.get("mode") or default_mode).strip().lower()
    if mode not in allowed_modes:
        raise RequestError(f"不支持的视频档位：{mode!r}（支持 {', '.join(allowed_modes)}）")

    size_step = int(video_limits.get("sizeStep") or 16)
    max_w = int(video_limits.get("maxWidth") or 1280)
    max_h = int(video_limits.get("maxHeight") or 1280)
    raw_w = block.get("width", spec.get("width", 832))
    raw_h = block.get("height", spec.get("height", 480))
    if isinstance(raw_w, bool) or not isinstance(raw_w, int) or isinstance(raw_h, bool) or not isinstance(raw_h, int):
        raise RequestError("video.width 与 video.height 必须是整数")
    if raw_w < 256 or raw_h < 256 or raw_w > max_w or raw_h > max_h:
        raise RequestError(f"视频分辨率 {raw_w}×{raw_h} 超出范围（256..{max_w}×{max_h}）")
    if raw_w % size_step != 0 or raw_h % size_step != 0:
        raise RequestError(f"视频分辨率 {raw_w}×{raw_h} 必须是 {size_step} 的整数倍")

    fps_limits = video_limits.get("fps") or {}
    fps_min = int(fps_limits.get("min") or 8)
    fps_max = int(fps_limits.get("max") or 30)
    fps_default = int(fps_limits.get("default") or 16)
    raw_fps = block.get("fps", fps_default)
    if isinstance(raw_fps, bool) or not isinstance(raw_fps, int) or raw_fps < fps_min or raw_fps > fps_max:
        raise RequestError(f"video.fps 必须是 {fps_min}..{fps_max} 的整数")

    frames_limits = video_limits.get("numFrames") or {}
    frames_min = int(frames_limits.get("min") or 17)
    frames_max = int(frames_limits.get("max") or 161)
    frames_step = int(frames_limits.get("step") or 4)
    frames_default = int(frames_limits.get("default") or 81)
    raw_frames = block.get("num_frames", block.get("numFrames", frames_default))
    if isinstance(raw_frames, bool) or not isinstance(raw_frames, int):
        raise RequestError("video.num_frames 必须是整数")
    if raw_frames < frames_min or raw_frames > frames_max or (raw_frames - 1) % frames_step != 0:
        raise RequestError(
            f"video.num_frames={raw_frames} 非法（须在 {frames_min}..{frames_max} 且满足 {frames_step}k+1）"
        )

    prompt = str(block.get("prompt") or spec.get("prompt") or "").strip()
    if not prompt:
        raise RequestError("video 推理需要非空 prompt")
    negative_prompt = str(
        block.get("negative_prompt")
        or block.get("negativePrompt")
        or spec.get("negative_prompt")
        or spec.get("negativePrompt")
        or ""
    ).strip()

    max_loras = int(video_limits.get("maxLorasPerStage") or 4)
    loras = _normalize_video_loras(block.get("loras"), max_per_stage=max_loras)
    checkpoints = _normalize_video_checkpoints(block.get("checkpoints"))
    audio = _normalize_video_audio(block.get("audio"))

    raw_privacy = block.get("privacy_mode", block.get("privacyMode", False))
    if not isinstance(raw_privacy, bool):
        raise RequestError("video.privacy_mode 必须是布尔值")

    # LTX-2.5 NSFW 双路线：只有声明了 nsfwRoutes 的卡片才接受该字段，其余一律拒绝，
    # 避免把未知路线静默忽略后跑成另一条路线的结果。
    raw_nsfw_route = block.get("nsfw_route", block.get("nsfwRoute"))
    nsfw_route = None
    if raw_nsfw_route is not None and raw_nsfw_route != "":
        if not isinstance(raw_nsfw_route, str):
            raise RequestError("video.nsfw_route 必须是字符串")
        nsfw_route = raw_nsfw_route.strip().lower()
        allowed_routes = tuple(video_limits.get("nsfwRoutes") or VIDEO_NSFW_ROUTES)
        if nsfw_route not in allowed_routes:
            raise RequestError(
                f"不支持的视频 NSFW 路线：{nsfw_route!r}（支持 {', '.join(allowed_routes)}）"
            )

    # offload 策略必须原样传给后端：漏传会让 24GB 卡永远走最慢的逐块 offload，
    # 而且请求里写了什么在 execution_report 里也查不到。
    raw_offload = block.get("offload")
    offload = None
    if raw_offload is not None:
        if not isinstance(raw_offload, str) or raw_offload.strip().lower() not in VIDEO_OFFLOAD_MODES:
            raise RequestError(
                f"video.offload 必须是 {', '.join(VIDEO_OFFLOAD_MODES)} 之一"
            )
        offload = raw_offload.strip().lower()

    raw_preencode = block.get("preencode_prompts", block.get("preencodePrompts"))
    preencode_prompts: list[dict[str, str]] = []
    if raw_preencode is not None:
        if not isinstance(raw_preencode, list) or len(raw_preencode) > 32:
            raise RequestError("video.preencode_prompts 必须是长度不超过 32 的数组")
        for idx, item in enumerate(raw_preencode):
            if isinstance(item, str) and item.strip():
                preencode_prompts.append({"prompt": item.strip(), "negative_prompt": negative_prompt})
            elif isinstance(item, dict) and str(item.get("prompt") or "").strip():
                preencode_prompts.append(
                    {
                        "prompt": str(item["prompt"]).strip(),
                        "negative_prompt": str(
                            item.get("negative_prompt") or item.get("negativePrompt") or negative_prompt
                        ).strip(),
                    }
                )
            else:
                raise RequestError(f"video.preencode_prompts[{idx}] 必须是非空字符串或含 prompt 的对象")

    # Rapid AIO 的 GGUF 显存分档：显式档位原样下传，后端按 quantTiers 校验并允许降档对照。
    raw_quant_tier = block.get("quant_tier", block.get("quantTier"))
    quant_tier = None
    if raw_quant_tier is not None and raw_quant_tier != "":
        if not isinstance(raw_quant_tier, str):
            raise RequestError("video.quant_tier 必须是字符串")
        quant_tier = raw_quant_tier.strip().lower()

    seed_max = int((limits_for("seed") or {}).get("max") or 2147483647)
    raw_seed = block.get("seed", spec.get("seed"))
    if raw_seed is None:
        seed = random.randint(0, seed_max)
    elif isinstance(raw_seed, bool) or not isinstance(raw_seed, int) or raw_seed < 0 or raw_seed > seed_max:
        raise RequestError(f"video.seed 必须是 0..{seed_max} 的整数")
    else:
        seed = raw_seed

    model_id = str(spec.get("modelId") or spec.get("presetId") or block.get("model") or "wan22-i2v-a14b").strip()
    video_assets = None
    if isinstance(spec.get("pipeline"), dict) and isinstance(spec["pipeline"].get("videoAssets"), dict):
        video_assets = dict(spec["pipeline"]["videoAssets"])
    elif isinstance(block.get("assets"), dict):
        video_assets = dict(block["assets"])

    custom_backbone_url = validate_custom_model_url(
        block.get("custom_backbone_url"),
        "video.custom_backbone_url",
    )

    pipeline = {
        "loader": VIDEO_PIPELINE_LOADER,
        "base": VIDEO_TOOL,
        "video": {
            "model": model_id,
            "backend": backend,
            "mode": mode,
            "width": raw_w,
            "height": raw_h,
            "fps": raw_fps,
            "num_frames": raw_frames,
            "loras": loras,
            **({"checkpoints": checkpoints} if checkpoints else {}),
            **({"custom_backbone_url": custom_backbone_url} if custom_backbone_url else {}),
            **({"quant_tier": quant_tier} if quant_tier else {}),
            **({"audio": audio} if audio else {}),
            "privacy_mode": raw_privacy,
            "preencode_prompts": preencode_prompts,
            **({"nsfw_route": nsfw_route} if nsfw_route else {}),
            **({"offload": offload} if offload else {}),
            **({"assets": video_assets} if video_assets else {}),
        },
    }
    task = {
        "prompt": prompt,
        "negative_prompt": negative_prompt,
        "seed": seed,
        "width": raw_w,
        "height": raw_h,
        "steps": 0,
        "cfg": 0.0,
    }
    return pipeline, model_id, [task]


def _validate_reference_shapes(spec: dict, tool: str) -> None:
    """拦截参考图相关字段的互斥关系（阶段十五 Phase C1）。

    同一个请求只能走一条参考路径：

    - ``reference``：单图垫图重绘 / 局部重绘（img2img，尺寸跟随参考图，吃 strength）；
    - ``referenceImages``：模型原生参考生图（基础管线 ``image=[PIL...]``，宽高取请求值）。

    两者同时出现说明调用方把两种语义混在了一起，必须 400 而不是挑一个静默忽略；
    ``referenceImages`` 只对 ``tool=generate`` 生效（upscale 的源图走 ``reference``）。
    """
    has_reference = spec.get("reference") is not None
    has_reference_images = spec.get("referenceImages") is not None
    has_control = spec.get("control") is not None
    if has_reference_images and tool != "generate":
        raise RequestError("referenceImages 只对 tool=generate 生效")
    if has_control and tool != "generate":
        raise RequestError("control 只对 tool=generate 生效")
    if has_reference and has_reference_images:
        raise RequestError(
            "reference 与 referenceImages 不能同时使用："
            "单图垫图重绘与原生参考生图是两条互斥路径"
        )
    reference = spec.get("reference")
    if has_control and (has_reference_images or (isinstance(reference, dict) and reference.get("mask_b64") is not None)):
        raise RequestError(
            "control 与蒙版 / referenceImages 不能同时使用"
        )
    pipeline = spec.get("pipeline")
    if has_control and has_reference and (not isinstance(pipeline, dict) or pipeline.get("loader") not in ("sdxl", "sdxl-lora")):
        raise RequestError("ControlNet 整图重绘组合仅支持 SDXL")


def _model_contract(spec: dict, pipeline_spec: dict, *, limits_for) -> dict | None:  # noqa: ANN001
    """Resolve the model-level contract entry without naming any loader.

    Host sends both ``presetId`` (catalog id) and ``modelId`` (repo); direct callers may send
    either.  A preset id is only trusted when its loader matches the actual pipeline, so a
    forged label cannot relax a stricter loader's limits.  Older contracts without ``models``
    simply return ``None`` and keep the global limits.
    """
    try:
        models = limits_for("models")
    except (KeyError, TypeError):
        return None
    if not isinstance(models, dict):
        return None
    loader = str(pipeline_spec.get("loader") or "").strip()
    base = str(pipeline_spec.get("base") or "").strip()
    preset_id = spec.get("presetId")
    if isinstance(preset_id, str) and preset_id.strip():
        entry = models.get(preset_id.strip())
        # presetId may select an edition whose pipeline.base differs from the catalog base.
        if isinstance(entry, dict) and str(entry.get("loader") or "").strip() == loader:
            return entry
    for key in (spec.get("modelId"), spec.get("model_id")):
        if not isinstance(key, str) or not key.strip():
            continue
        entry = models.get(key.strip())
        if not isinstance(entry, dict) or str(entry.get("loader") or "").strip() != loader:
            continue
        if base and base in (entry.get("base"), entry.get("repo")):
            return entry
    for entry in models.values():
        if not isinstance(entry, dict) or str(entry.get("loader") or "").strip() != loader:
            continue
        if base and base in (entry.get("base"), entry.get("repo")):
            return entry
    return None


def _model_operations(model: dict | None) -> dict:
    operations = model.get("supportedOperations") if isinstance(model, dict) else None
    return operations if isinstance(operations, dict) else {}


def _validate_model_operations(spec: dict, model: dict | None) -> None:
    """Reject unsupported img2img / inpaint / native-reference requests from model data."""
    if model is None:
        return
    operations = _model_operations(model)
    if spec.get("referenceImages") is not None and operations.get("reference") is not True:
        raise RequestError("该模型不支持原生参考生图")
    if spec.get("control") is not None and operations.get("control") is not True:
        raise RequestError("该模型不支持 ControlNet 结构控制")
    reference = spec.get("reference")
    if reference is None:
        return
    operation = "inpaint" if isinstance(reference, dict) and reference.get("mask_b64") is not None else "img2img"
    if operations.get(operation) is not True:
        label = "局部重绘" if operation == "inpaint" else "垫图重绘"
        raise RequestError(f"该模型不支持{label}")


def _model_range(model: dict | None, key: str, fallback: dict) -> dict:
    value = model.get(key) if isinstance(model, dict) else None
    if not isinstance(value, dict):
        return fallback
    low, high = value.get("min"), value.get("max")
    if not isinstance(low, (int, float)) or isinstance(low, bool):
        return fallback
    if not isinstance(high, (int, float)) or isinstance(high, bool):
        return fallback
    return {"min": low, "max": high}


def validate_generate_spec(  # noqa: ANN001
    spec,
    *,
    limits_for,
    max_tasks,
    supported_loaders,
    supported_img2img_loaders=(),
    upscale_pipeline: dict,
    upscale_model_id: str,
):
    """把请求体归一成 ``(pipeline_spec, model_id, tasks, tool)``。

    ``tool=generate`` 时逐字保持改造前行为（pipeline / loader 白名单 / tasks 校验全部照旧）；
    ``tool=upscale`` 时返回 daemon 内部合成的 pipeline 描述、模型 id 与**空任务列表**——
    任务要等源图头校验拿到宽高后才能合成（见 ``build_upscale_task``），由 HTTP 层补上。
    """
    if not isinstance(spec, dict):
        raise RequestError("请求体必须是 JSON 对象")

    # 结构控制总闸：Host 通过契约下发 ``limits.control.enabled``；关闭时任何
    # control 载荷都在入队阶段拒绝，与 Host 的 ``normalizeControl`` 保持同一口径。
    if spec.get("control") is not None:
        control_limits = limits_for("control")
        if isinstance(control_limits, dict) and control_limits.get("enabled") is False:
            raise RequestError("结构控制（ControlNet）当前版本已暂时关闭")

    tool = normalize_tool(spec)
    _validate_reference_shapes(spec, tool)
    hires_fix_raw = spec.get("hiresFix")
    hires_fix_requested = (
        hires_fix_raw not in (None, False, "")
        and not (isinstance(hires_fix_raw, dict) and hires_fix_raw.get("enabled") is False)
    )
    if hires_fix_requested and tool != "generate":
        raise RequestError("hiresFix 只对 tool=generate 生效")
    raw_return_attribution = spec.get("returnAttribution")
    if raw_return_attribution is not None and not isinstance(raw_return_attribution, bool):
        raise RequestError("returnAttribution 必须是布尔值")
    return_attribution = bool(raw_return_attribution) if raw_return_attribution is not None else False
    # 潜变量快照（M5.2）：开启后生图期落盘 x_t，供后续 `attribution_delta` 单步因果差分
    # 使用。与 returnAttribution 同构——job 级开关，task 级可以单独打开。
    raw_probe_latents = spec.get("probeLatents")
    if raw_probe_latents is not None and not isinstance(raw_probe_latents, bool):
        raise RequestError("probeLatents 必须是布尔值")
    probe_latents = bool(raw_probe_latents) if raw_probe_latents is not None else False
    if tool in WORKSHOP_TOOLS:
        # 工坊 GPU 后处理（remove-bg / pbr）：与 upscale 同样不读 pipeline / tasks，
        # 源图头校验 + 任务合成都在本分支完成（步数与模型白名单见 validate_workshop_spec）。
        pipeline, model_id, tasks = validate_workshop_spec(spec, tool, limits_for=limits_for)
        return pipeline, model_id, tasks, tool
    if tool == MESH3D_TOOL:
        # 图生 3D（M4.4a）：同样不读扩散 pipeline，源图必须是带 Alpha 的 PNG。
        pipeline, model_id, tasks = validate_mesh3d_spec(spec, limits_for=limits_for)
        return pipeline, model_id, tasks, tool
    if tool == SPATIAL3DGS_TOOL:
        pipeline, model_id, tasks = validate_spatial3dgs_spec(spec, limits_for=limits_for)
        return pipeline, model_id, tasks, tool
    if tool == MESH3D_PAINT_LOADER:
        # 已有网格的 PBR 烘焙（Phase 2）：只跑 Paint 段，网格随请求体上传。
        pipeline, model_id, tasks = validate_mesh3d_paint_spec(spec, limits_for=limits_for)
        return pipeline, model_id, tasks, tool
    if tool == VIDEO_TOOL:
        # 开源自托管视频（WP2）：走统一 VideoBackendRegistry，不读生图扩散 pipeline。
        pipeline, model_id, tasks = validate_video_spec(spec, limits_for=limits_for)
        return pipeline, model_id, tasks, tool
    if tool == "upscale":
        _validate_upscale_factor(spec, limits_for=limits_for)
        # 不读请求里的 pipeline：Host 不会下发，客户端硬塞也只会被忽略（超分没有底座概念）。
        pipeline = dict(upscale_pipeline)
        return pipeline, str(upscale_model_id), [], tool

    pipeline_spec = spec.get("pipeline")
    if not isinstance(pipeline_spec, dict):
        raise RequestError("缺少 pipeline 对象")
    loader = str(pipeline_spec.get("loader") or "").strip()
    allowed = tuple(supported_loaders)
    if loader not in allowed:
        raise RequestError(f"未知 loader：{loader!r}（支持 {', '.join(allowed)}）")
    base = pipeline_spec.get("base")
    if not isinstance(base, str) or not base.strip():
        raise RequestError("pipeline.base 必须是非空字符串")
    if not _valid_pipeline_base(base):
        raise RequestError("pipeline.base 必须是 owner/name 仓库标识或绝对路径")
    if pipeline_spec.get("singleFileUrl") is not None:
        validate_custom_model_url(pipeline_spec.get("singleFileUrl"), "pipeline.singleFileUrl")
    model = _model_contract(spec, pipeline_spec, limits_for=limits_for)
    _validate_model_operations(spec, model)
    if hires_fix_requested:
        reference = spec.get("reference")
        if isinstance(reference, dict) and reference.get("mask_b64") is not None:
            raise RequestError("hiresFix 暂不支持蒙版重绘，请只提供整图参考图")
        if spec.get("referenceImages") is not None:
            raise RequestError("hiresFix 暂不支持原生多图参考，请使用单张整图 reference")
        if spec.get("control") is not None:
            raise RequestError("hiresFix 首版不能同时使用 ControlNet 结构控制")
        operations = _model_operations(model)
        if model is not None and operations.get("hiresFix") is not True:
            raise RequestError("该模型不支持 Hires Fix 所需的低强度图生图精修")
        if model is None and loader not in tuple(supported_img2img_loaders):
            raise RequestError(f"loader {loader!r} 未声明 Hires Fix 精修能力")

    tasks_raw = spec.get("tasks")
    if not isinstance(tasks_raw, list) or not tasks_raw:
        raise RequestError("tasks 必须是非空数组")
    if len(tasks_raw) > max_tasks:
        raise RequestError(f"单次请求最多 {max_tasks} 个任务")

    width_limit = limits_for("width")
    height_limit = limits_for("height")
    size_limit = limits_for("size")
    steps_limit = limits_for("steps")
    cfg_limit = limits_for("cfg")
    seed_limit = limits_for("seed")
    prompt_limit = limits_for("prompt")
    prompt_max = int((model or {}).get("promptMaxChars") or prompt_limit.get("maxChars") or 0)
    neg_max = int(limits_for("negativePrompt").get("maxChars") or 0)
    model_size_range = (model or {}).get("sizeRange")
    if not isinstance(model_size_range, dict):
        model_size_range = {}
    model_width_min = max(int(width_limit["min"]), int(model_size_range.get("min") or 0))
    model_width_max = min(int(width_limit["max"]), int(model_size_range.get("max") or width_limit["max"]))
    model_height_min = max(int(height_limit["min"]), int(model_size_range.get("min") or 0))
    model_height_max = min(int(height_limit["max"]), int(model_size_range.get("max") or height_limit["max"]))
    width_min = int(width_limit["min"]) if hires_fix_requested else model_width_min
    width_max = int(width_limit["max"]) if hires_fix_requested else model_width_max
    height_min = int(height_limit["min"]) if hires_fix_requested else model_height_min
    height_max = int(height_limit["max"]) if hires_fix_requested else model_height_max
    size_step = int((model or {}).get("sizeStep") or width_limit.get("step") or 8)
    size_max_pixels = int(model_size_range.get("maxPixels") or (model_size_range.get("max") or width_max) ** 2)
    global_max_pixels = int(size_limit.get("maxPixels") or width_limit["max"] * height_limit["max"])
    if size_step not in (8, 16, 32):
        size_step = int(width_limit.get("step") or 8)
    steps_range = _model_range(model, "stepsRange", steps_limit)
    cfg_range = _model_range(model, "cfgRange", cfg_limit)
    steps_min, steps_max = int(steps_range["min"]), int(steps_range["max"])
    cfg_min, cfg_max = cfg_range["min"], cfg_range["max"]
    seed_max = int(seed_limit.get("max") or 2**31 - 1)

    model_id = spec.get("modelId") or spec.get("model_id") or base
    tasks: list[dict] = []
    for index, raw in enumerate(tasks_raw):
        if not isinstance(raw, dict):
            raise RequestError(f"tasks[{index}] 必须是对象")
        prompt = raw.get("prompt")
        if not isinstance(prompt, str) or not prompt.strip():
            raise RequestError(f"tasks[{index}].prompt 必填")
        prompt = prompt.strip()
        if prompt_max > 0 and len(prompt) > prompt_max:
            raise RequestError(f"tasks[{index}].prompt 最长 {prompt_max} 个字符")
        neg_raw = raw.get("negative_prompt")
        if neg_raw is None:
            neg_prompt = ""
        elif not isinstance(neg_raw, str):
            raise RequestError(f"tasks[{index}].negative_prompt 必须是字符串")
        else:
            neg_prompt = neg_raw.strip()
        if neg_max > 0 and len(neg_prompt) > neg_max:
            raise RequestError(f"tasks[{index}].negative_prompt 最长 {neg_max} 个字符")
        width = _int_param(raw.get("width", 1024), f"tasks[{index}].width", width_min, width_max)
        height = _int_param(raw.get("height", 1024), f"tasks[{index}].height", height_min, height_max)
        if width % size_step or height % size_step:
            raise RequestError(f"tasks[{index}] 的宽高必须是 {size_step} 的倍数")
        if width * height > global_max_pixels:
            raise RequestError(f"tasks[{index}] 的画幅超过全局 {global_max_pixels} 像素上限")
        if model is not None and not hires_fix_requested and width * height > size_max_pixels:
            raise RequestError(f"tasks[{index}] 的画幅超过模型 {size_max_pixels} 像素上限")
        steps = _int_param(raw.get("steps", 4), f"tasks[{index}].steps", steps_min, steps_max)
        raw_cfg = raw.get("cfg", 0.0)
        if isinstance(raw_cfg, bool):
            raise RequestError(f"tasks[{index}].cfg 必须是数字")
        try:
            cfg = float(raw_cfg)
        except (TypeError, ValueError):
            raise RequestError(f"tasks[{index}].cfg 必须是数字") from None
        if not math.isfinite(cfg):
            raise RequestError(f"tasks[{index}].cfg 必须是有限数字")
        if cfg < cfg_min or cfg > cfg_max:
            raise RequestError(f"tasks[{index}].cfg 必须在 {cfg_min}..{cfg_max} 之间")
        raw_seed = raw.get("seed", -1)
        if isinstance(raw_seed, bool):
            raise RequestError(f"tasks[{index}].seed 必须是整数")
        try:
            seed = int(raw_seed)
        except (TypeError, ValueError):
            raise RequestError(f"tasks[{index}].seed 必须是整数") from None
        if seed < 0:
            seed = random.randint(0, seed_max)
        elif seed > seed_max:
            raise RequestError(f"tasks[{index}].seed 必须不超过 {seed_max}")
        task_entry = {
            "name": str(raw.get("name") or f"{index + 1:02d}"),
            "prompt": prompt,
            "negative_prompt": neg_prompt,
            "seed": seed,
            "width": width - width % size_step,
            "height": height - height % size_step,
            "steps": steps,
            "cfg": cfg,
        }
        raw_task_attr = raw.get("returnAttribution")
        if raw_task_attr is not None and not isinstance(raw_task_attr, bool):
            raise RequestError(f"tasks[{index}].returnAttribution 必须是布尔值")
        if return_attribution or raw_task_attr is True:
            task_entry["return_attribution"] = True
        raw_task_probe = raw.get("probeLatents")
        if raw_task_probe is not None and not isinstance(raw_task_probe, bool):
            raise RequestError(f"tasks[{index}].probeLatents 必须是布尔值")
        if probe_latents or raw_task_probe is True:
            task_entry["probe_latents"] = True
        tasks.append(task_entry)
    if hires_fix_requested:
        targets = {(task["width"], task["height"]) for task in tasks}
        if len(targets) != 1:
            raise RequestError("hiresFix 的整批任务必须使用同一最终画幅")
        target_width, target_height = next(iter(targets))
        try:
            hires_fix = normalize_hires_fix(
                hires_fix_raw,
                target_width=target_width,
                target_height=target_height,
                size_step=size_step,
                model_min=max(model_width_min, model_height_min),
                model_max=min(model_width_max, model_height_max),
                model_max_pixels=size_max_pixels,
                limits=limits_for("hiresFix"),
            )
        except ValueError as exc:
            raise RequestError(str(exc)) from None
        if hires_fix is not None:
            for task in tasks:
                task["hires_fix"] = dict(hires_fix)
    return pipeline_spec, str(model_id), tasks, tool

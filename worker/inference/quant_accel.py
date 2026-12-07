"""视频与 DiT 模型量化及推理加速策略（M4.0 基础设施底座）。

设计约束（延续 ``policy.py`` 与 ``docs/GPU_RUNTIME_BASELINE_PLAN.md``）：

1. **顶层零重库导入**：不把 ``torch`` / ``torchao`` / ``diffusers`` / ``sageattention``
   放进模块顶层，保证无卡环境单测与 ``/health`` 探测秒级返回。
2. **硬件架构门控**：遵循 ``docs/INFERENCE_ACCELERATION_RESEARCH.md`` 的真机纪律——
   Turing（``sm_75`` 如 Tesla T4）无原生 BF16 / FP8 Tensor Core 与 FlashAttention-2，
   ``auto`` 模式下自动禁开 FP8 计算量化与 SageAttention；Ampere（``sm_80/86``）与
   Ada/Hopper（``sm_89/90``）按可用包能力渐进开启。
3. **优雅降级**：任一可选加速包（``torchao`` / ``gguf`` / ``sageattention``）未安装时，
   自动回落到安全基线（PyTorch SDPA / BF16 / CPU Offload）并记录明确原因，
   绝不因缺少可选加速库阻塞容器启动。
"""

from __future__ import annotations

import importlib.util
import os
import sys
from dataclasses import asdict, dataclass, field

QUANT_MODES = ("auto", "none", "torchao_fp8", "torchao_int8", "gguf")
ATTN_MODES = ("auto", "sage", "flash2", "sdpa")
STEP_CACHE_MODES = ("auto", "none", "magcache", "teacache", "first_block")

# 超过此步数阈值才考虑步间缓存（4~8 步蒸馏模型强制禁用，避免糊图/崩帧；balanced high-noise 为 10 步原生 CFG）。
MIN_STEPS_FOR_CACHE = 10
# 24GB 及以下单卡阈值（MB），触发视频显存自动保护（VAE 分块 + T5 CPU 卸载）。
LOW_VRAM_VIDEO_THRESHOLD_MB = 25000
# High-resolution image generation crosses this area before full-frame VAE decode
# can dominate peak memory. Tiling is request-driven and idempotent per pipeline.
HIGH_RESOLUTION_VAE_TILING_PIXELS = 1_200_000
# Layerwise casting is lossy and expensive to toggle. Keep it request-gated on
# cards where weights plus a high-resolution activation working set compete for
# the same memory. Group offload already covers lower cards; this band covers
# the 12-16GB class called out by the high-resolution plan.
LAYERWISE_CASTING_MAX_VRAM_MB = 20_000
LAYERWISE_CASTING_ENV = "AIGC_WORKER_LAYERWISE_CASTING"
LAYERWISE_CASTING_MODES = ("auto", "on", "off")


def is_high_resolution_generation(width, height) -> bool:  # noqa: ANN001
    """Return whether a request crosses the image VAE memory-protection threshold."""
    try:
        return int(width) * int(height) > HIGH_RESOLUTION_VAE_TILING_PIXELS
    except (TypeError, ValueError):
        return False


def _has_module(name: str) -> bool:
    if name in sys.modules:
        return sys.modules[name] is not None
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, ValueError):
        return False


def parse_compute_capability(raw) -> tuple[int, int] | None:  # noqa: ANN001
    """解析 GPU compute capability，支持 ``(8, 9)``、``'8.9'``、``89`` 等写法。"""
    if raw is None:
        return None
    if isinstance(raw, (tuple, list)) and len(raw) >= 2:
        try:
            return (int(raw[0]), int(raw[1]))
        except (TypeError, ValueError):
            return None
    if isinstance(raw, (int, float)) and not isinstance(raw, bool):
        text = str(raw)
        if "." in text:
            major, minor = text.split(".", 1)
            return (int(major), int(minor[0] if minor else 0))
        num = int(raw)
        if num >= 10:
            return (num // 10, num % 10)
        return None
    text = str(raw).strip().lower()
    if text.startswith("sm_"):
        text = text[3:]
    if "." in text:
        parts = text.split(".", 1)
        try:
            return (int(parts[0]), int(parts[1]))
        except ValueError:
            return None
    if text.isdigit() and len(text) >= 2:
        return (int(text[:-1]), int(text[-1]))
    return None


def probe_accel_capabilities(
    *,
    gpu_cc: tuple[int, int] | str | None = None,
    vram_mb: int | None = None,
    module_probe=None,  # noqa: ANN001 - 单测注入用
) -> dict:
    """探测当前运行环境的量化、注意力与多媒体后处理能力。"""
    has_pkg = module_probe or _has_module
    cc = parse_compute_capability(gpu_cc)

    # 若未显式传入且本进程已加载 torch + cuda，读取首卡算力与显存（不主动 import torch，保持 /health 零重库开销）。
    if (cc is None or vram_mb is None) and module_probe is None:
        torch = sys.modules.get("torch")
        if torch is not None:
            try:
                if torch.cuda.is_available():
                    if cc is None:
                        cc = torch.cuda.get_device_capability(0)
                    if vram_mb is None:
                        props = torch.cuda.get_device_properties(0)
                        vram_mb = int(props.total_memory // (1024 * 1024))
            except Exception:  # noqa: BLE001 - 探测失败按未知卡处理
                pass

    supports_bf16 = cc is not None and cc >= (8, 0)
    supports_fp8 = cc is not None and cc >= (8, 9)
    supports_fa2 = cc is not None and cc >= (8, 0)
    supports_sage = cc is not None and cc >= (8, 0)
    supports_nvfp4 = cc is not None and cc >= (10, 0)

    return {
        "gpu_cc": list(cc) if cc is not None else None,
        "vram_mb": int(vram_mb) if vram_mb is not None else None,
        "hardware": {
            "bf16": supports_bf16,
            "fp8_tensor_core": supports_fp8,
            "flash_attn_2": supports_fa2,
            "sage_attn": supports_sage,
            "nvfp4": supports_nvfp4,
        },
        "packages": {
            "torchao": bool(has_pkg("torchao")),
            "gguf": bool(has_pkg("gguf")),
            "sageattention": bool(has_pkg("sageattention")),
            "flash_attn": bool(has_pkg("flash_attn")),
            "imageio_ffmpeg": bool(has_pkg("imageio_ffmpeg")),
            "av": bool(has_pkg("av")),
            "vtracer": bool(has_pkg("vtracer")),
            "transformers": bool(has_pkg("transformers")),
            "diffusers": bool(has_pkg("diffusers")),
        },
    }


@dataclass(frozen=True)
class VideoAccelPlan:
    """经过硬件门控与降级后的视频/DiT 推理执行计划。"""

    quantization: str
    attention: str
    step_cache: str
    vae_tiling: bool
    vae_slicing: bool
    t5_cpu_offload: bool
    model_cpu_offload: bool
    reasons: tuple[str, ...]
    magcache_retention_ratio: float = 0.0
    magcache_threshold: float = 0.0
    nag_enabled: bool = False
    ffn_chunks: int = 0
    nvfp4_ready: bool = False
    # MagCache 的 checkpoint 相关系数：未校准时为空，由后端先跑一轮 calibrate 再写回资产。
    magcache_ratios: tuple[float, ...] = field(default_factory=tuple)

    def to_dict(self) -> dict:
        data = asdict(self)
        data["reasons"] = list(self.reasons)
        return data


def _norm_choice(raw, allowed: tuple[str, ...], default: str) -> str:  # noqa: ANN001
    if raw is None:
        return default
    text = str(raw).strip().lower()
    return text if text in allowed else default


def resolve_video_plan(
    spec: dict | None,
    *,
    capabilities: dict | None = None,
    gpu_cc: tuple[int, int] | str | None = None,
    vram_mb: int | None = None,
) -> VideoAccelPlan:
    """根据模型资产 ``pipeline`` 描述与硬件能力，生成安全的加速执行计划。

    ``spec`` 可包含：
    - ``quantization``: ``auto | none | torchao_fp8 | torchao_int8 | gguf``
    - ``attention``: ``auto | sage | flash2 | sdpa``
    - ``stepCache``: ``auto | none | teacache | first_block``
    - ``distilled``: bool（少步蒸馏模型强制关闭步间缓存）
    - ``steps``: int（<= 12 时禁止步间缓存）
    - ``ggufFile``: str（存在时 ``auto`` 优先选 gguf）
    - ``vaeTiling`` / ``vaeSlicing`` / ``t5CpuOffload`` / ``cpuOffload``: bool
    """
    cfg = spec if isinstance(spec, dict) else {}
    caps = capabilities or probe_accel_capabilities(gpu_cc=gpu_cc, vram_mb=vram_mb)
    hw = caps.get("hardware", {})
    pkgs = caps.get("packages", {})
    eff_vram = vram_mb if vram_mb is not None else caps.get("vram_mb")

    reasons: list[str] = []

    # 1. 权重量化决策
    req_quant = _norm_choice(cfg.get("quantization"), QUANT_MODES, "auto")
    has_gguf_file = bool(str(cfg.get("ggufFile") or "").strip())
    if req_quant == "auto":
        if has_gguf_file and pkgs.get("gguf"):
            quant = "gguf"
            reasons.append("quant:auto->gguf")
        elif pkgs.get("torchao") and hw.get("fp8_tensor_core"):
            quant = "torchao_fp8"
            reasons.append("quant:auto->torchao_fp8(sm89+)")
        elif pkgs.get("torchao") and eff_vram is not None and eff_vram <= LOW_VRAM_VIDEO_THRESHOLD_MB:
            quant = "torchao_int8"
            reasons.append("quant:auto->torchao_int8(low_vram)")
        else:
            quant = "none"
    elif req_quant == "gguf":
        if pkgs.get("gguf"):
            quant = "gguf"
        else:
            quant = "none"
            reasons.append("quant:gguf_unavailable->none")
    elif req_quant in ("torchao_fp8", "torchao_int8"):
        if not pkgs.get("torchao"):
            quant = "none"
            reasons.append(f"quant:{req_quant}_no_torchao->none")
        elif req_quant == "torchao_fp8" and not hw.get("bf16"):
            # Turing (sm_75) 等老卡缺乏原生 FP8/BF16 支持，强开容易数值异常或更慢
            quant = "none"
            reasons.append("quant:fp8_unsupported_arch->none")
        else:
            quant = req_quant
    else:
        quant = "none"

    # 2. 注意力内核决策（带自动回退 sdpa）
    req_attn = _norm_choice(cfg.get("attention"), ATTN_MODES, "auto")
    if req_attn == "auto":
        if pkgs.get("sageattention") and hw.get("sage_attn"):
            attn = "sage"
            reasons.append("attn:auto->sage")
        elif pkgs.get("flash_attn") and hw.get("flash_attn_2"):
            attn = "flash2"
            reasons.append("attn:auto->flash2")
        else:
            attn = "sdpa"
    elif req_attn == "sage":
        if pkgs.get("sageattention") and hw.get("sage_attn"):
            attn = "sage"
        else:
            attn = "sdpa"
            reasons.append("attn:sage_unavailable->sdpa")
    elif req_attn == "flash2":
        if pkgs.get("flash_attn") and hw.get("flash_attn_2"):
            attn = "flash2"
        else:
            attn = "sdpa"
            reasons.append("attn:flash2_unavailable->sdpa")
    else:
        attn = "sdpa"

    # 3. 步间缓存加速决策（蒸馏 / 少步模型强门控关闭）
    req_cache = _norm_choice(cfg.get("stepCache"), STEP_CACHE_MODES, "auto")
    distilled = bool(cfg.get("distilled"))
    raw_steps = cfg.get("steps")
    steps = int(raw_steps) if isinstance(raw_steps, (int, float)) and not isinstance(raw_steps, bool) else None
    low_steps = distilled or (steps is not None and steps < MIN_STEPS_FOR_CACHE)

    if low_steps:
        step_cache = "none"
        if req_cache != "none":
            reasons.append("cache:disabled_for_distilled_or_low_steps")
    elif req_cache == "auto":
        step_cache = "teacache"
        reasons.append("cache:auto->teacache")
    else:
        step_cache = req_cache

    # 4. 显存分层保护（24GB 默认开启 VAE 分块与 T5 卸载）
    low_vram = eff_vram is not None and eff_vram <= LOW_VRAM_VIDEO_THRESHOLD_MB
    vae_tiling = bool(cfg.get("vaeTiling")) if cfg.get("vaeTiling") is not None else low_vram
    vae_slicing = bool(cfg.get("vaeSlicing")) if cfg.get("vaeSlicing") is not None else low_vram
    t5_cpu_offload = bool(cfg.get("t5CpuOffload")) if cfg.get("t5CpuOffload") is not None else low_vram
    model_cpu_offload = bool(cfg.get("cpuOffload")) if cfg.get("cpuOffload") is not None else low_vram

    # 5. Phase 3 视频专项保护：MagCache 动作幅度保护 / NAG / LTX FFN Chunking / 5090 NVFP4 位
    has_action_lora = bool(cfg.get("hasActionLora") or cfg.get("hasNsfwLora"))
    if step_cache == "magcache":
        magcache_retention_ratio = 0.2 if has_action_lora else 0.1
        magcache_threshold = 0.12 if has_action_lora else 0.24
        if has_action_lora:
            reasons.append("magcache:action_lora_lock_first_20pct")
    else:
        magcache_retention_ratio = 0.0
        magcache_threshold = 0.0

    raw_ratios = cfg.get("magRatios")
    magcache_ratios: tuple[float, ...] = ()
    if isinstance(raw_ratios, (list, tuple)) and raw_ratios:
        try:
            magcache_ratios = tuple(float(item) for item in raw_ratios)
        except (TypeError, ValueError):
            magcache_ratios = ()

    raw_cfg_scale = cfg.get("cfg")
    cfg_scale = (
        float(raw_cfg_scale)
        if isinstance(raw_cfg_scale, (int, float)) and not isinstance(raw_cfg_scale, bool)
        else None
    )
    has_negative = bool(str(cfg.get("negativePrompt") or "").strip())
    req_nag = cfg.get("nag")
    nag_enabled = (
        bool(req_nag)
        if req_nag is not None
        else bool(distilled and has_negative and (cfg_scale is None or cfg_scale <= 1.05))
    )
    if nag_enabled:
        reasons.append("nag:enabled_for_cfg1_distilled")

    family = str(cfg.get("family") or "").strip().lower()
    raw_ffn_chunks = cfg.get("ffnChunks")
    if isinstance(raw_ffn_chunks, int) and not isinstance(raw_ffn_chunks, bool) and raw_ffn_chunks >= 0:
        ffn_chunks = raw_ffn_chunks
    elif family.startswith("ltx") and low_vram:
        ffn_chunks = 8
        reasons.append("ltx:ffn_chunks=8(low_vram)")
    else:
        ffn_chunks = 0

    nvfp4_ready = bool(hw.get("nvfp4"))
    if nvfp4_ready:
        reasons.append("hw:blackwell_nvfp4_ready")

    return VideoAccelPlan(
        quantization=quant,
        attention=attn,
        step_cache=step_cache,
        vae_tiling=vae_tiling,
        vae_slicing=vae_slicing,
        t5_cpu_offload=t5_cpu_offload,
        model_cpu_offload=model_cpu_offload,
        reasons=tuple(reasons),
        magcache_retention_ratio=magcache_retention_ratio,
        magcache_threshold=magcache_threshold,
        nag_enabled=nag_enabled,
        ffn_chunks=ffn_chunks,
        nvfp4_ready=nvfp4_ready,
        magcache_ratios=magcache_ratios,
    )


def build_diffusers_quant_config(plan: VideoAccelPlan, *, compute_dtype=None):  # noqa: ANN001, ANN201
    """根据 ``VideoAccelPlan`` 构建 diffusers 所需的量化配置对象（无量化返回 None）。"""
    if plan.quantization in ("torchao_fp8", "torchao_int8"):
        from diffusers import PipelineQuantizationConfig, TorchAoConfig
        from torchao.quantization import Float8WeightOnlyConfig, Int8WeightOnlyConfig

        ao_cfg = (
            Float8WeightOnlyConfig()
            if plan.quantization == "torchao_fp8"
            else Int8WeightOnlyConfig()
        )
        from typing import Any, cast

        return PipelineQuantizationConfig(quant_mapping=cast(Any, {"transformer": TorchAoConfig(ao_cfg)}))

    if plan.quantization == "gguf":
        import torch
        from diffusers import GGUFQuantizationConfig

        dtype = compute_dtype if compute_dtype is not None else torch.bfloat16
        return GGUFQuantizationConfig(compute_dtype=dtype)

    return None


_SAGE1_SMOKE_RESULT: bool | None = None


def _probe_sage1_cuda(log=print) -> bool:  # noqa: ANN001
    """首次在 CUDA 上用极小张量探测 sageattention 1.x Triton 内核是否可用。"""
    global _SAGE1_SMOKE_RESULT
    if _SAGE1_SMOKE_RESULT is not None:
        return _SAGE1_SMOKE_RESULT
    try:
        import torch
        from sageattention import sageattn

        if not torch.cuda.is_available():
            _SAGE1_SMOKE_RESULT = False
            return False
        q = torch.randn((1, 4, 4, 128), device="cuda", dtype=torch.bfloat16)
        k = torch.randn((1, 4, 4, 128), device="cuda", dtype=torch.bfloat16)
        v = torch.randn((1, 4, 4, 128), device="cuda", dtype=torch.bfloat16)
        out = sageattn(q, k, v, tensor_layout="NHD", is_causal=False)
        _SAGE1_SMOKE_RESULT = bool(out.shape == q.shape)
    except Exception as exc:  # noqa: BLE001 - 探测失败回退默认 SDPA
        log(f"[quant_accel] WARN sageattention 1.x CUDA 冒烟失败，保持默认 SDPA：{exc}")
        _SAGE1_SMOKE_RESULT = False
    return _SAGE1_SMOKE_RESULT


def _install_sage1_wan_dispatch(log=print) -> bool:  # noqa: ANN001
    """当 diffusers 因版本限制（要求 >=2.1.1）拒绝 sageattention 1.0.6 时，安全桥接 Wan 注意力。"""
    if not _probe_sage1_cuda(log=log):
        return False
    try:
        import torch
        from diffusers.models.transformers import transformer_wan
        from sageattention import sageattn
    except Exception:  # noqa: BLE001
        return False

    current = getattr(transformer_wan, "dispatch_attention_fn", None)
    if current is None:
        return False
    if getattr(transformer_wan, "_aigc_sage1_wrapped", False):
        return True

    orig_dispatch = current

    def _sage1_dispatch_attention_fn(  # noqa: ANN001, ANN202
        query,
        key,
        value,
        attn_mask=None,
        dropout_p=0.0,
        is_causal=False,
        scale=None,
        enable_gqa=False,
        attention_kwargs=None,
        *,
        backend=None,
        parallel_config=None,
    ):
        if (
            backend is None
            and attn_mask is None
            and dropout_p == 0.0
            and not enable_gqa
            and parallel_config is None
            and query.is_cuda
            and query.dtype in (torch.float16, torch.bfloat16)
            and query.size(-1) in (64, 96, 128)
        ):
            return sageattn(
                query.contiguous(),
                key.contiguous(),
                value.contiguous(),
                tensor_layout="NHD",
                is_causal=is_causal,
                sm_scale=scale,
            )
        return orig_dispatch(
            query,
            key,
            value,
            attn_mask=attn_mask,
            dropout_p=dropout_p,
            is_causal=is_causal,
            scale=scale,
            enable_gqa=enable_gqa,
            attention_kwargs=attention_kwargs,
            backend=backend,
            parallel_config=parallel_config,
        )

    setattr(transformer_wan, "_aigc_sage1_wrapped", True)
    setattr(transformer_wan, "_aigc_orig_dispatch_fn", orig_dispatch)
    setattr(transformer_wan, "dispatch_attention_fn", _sage1_dispatch_attention_fn)
    log("[quant_accel] 已通过 sageattention 1.x 桥接启用 Wan SageAttention")
    return True


def _uninstall_sage1_wan_dispatch(log=print) -> bool:  # noqa: ANN001
    """撤销 sageattention 1.x 桥接，恢复 Diffusers 原生 PyTorch SDPA 分发。"""
    try:
        from diffusers.models.transformers import transformer_wan
    except Exception:  # noqa: BLE001
        return False
    if not getattr(transformer_wan, "_aigc_sage1_wrapped", False):
        return False
    orig_dispatch = getattr(transformer_wan, "_aigc_orig_dispatch_fn", None)
    if orig_dispatch is not None:
        setattr(transformer_wan, "dispatch_attention_fn", orig_dispatch)
    setattr(transformer_wan, "_aigc_sage1_wrapped", False)
    log("[quant_accel] 已撤销 sageattention 1.x 桥接，恢复原生 PyTorch SDPA")
    return True


def apply_video_runtime_opts(  # noqa: ANN001, ANN201
    pipe,
    plan: VideoAccelPlan,
    *,
    offload: bool = True,
    log=print,
):
    """将注意力后端与 VAE/CPU 卸载策略安全应用到已加载的管线实例。

    ``offload=False`` 用于调用方已接管 offload（如 GGUF block-level group offload）的场景；
    单专家常驻轮换（``model`` offload）则传入 ``offload=True`` 以启用 ``enable_model_cpu_offload()``。
    """
    if plan.attention == "sdpa":
        _uninstall_sage1_wan_dispatch(log=log)
        for attr in ("transformer", "transformer_2"):
            transformer = getattr(pipe, attr, None)
            if transformer is not None and hasattr(transformer, "set_attention_backend"):
                try:
                    transformer.set_attention_backend("native")
                except Exception:  # noqa: BLE001
                    pass
    elif plan.attention in ("sage", "flash2"):
        backend_name = "sage" if plan.attention == "sage" else "flash"
        sage1_bridged = False
        for attr in ("transformer", "transformer_2"):
            transformer = getattr(pipe, attr, None)
            if transformer is None or not hasattr(transformer, "set_attention_backend"):
                continue
            try:
                transformer.set_attention_backend(backend_name)
                log(f"[quant_accel] {attr} 注意力后端已启用：{backend_name}")
            except Exception as exc:  # noqa: BLE001 - 运行时异常或版本门控回退
                if backend_name == "sage" and not sage1_bridged and _install_sage1_wan_dispatch(log=log):
                    sage1_bridged = True
                    continue
                if backend_name == "sage" and sage1_bridged:
                    continue
                log(f"[quant_accel] WARN {attr} 注意力后端 {backend_name} 启用失败，保持默认 SDPA：{exc}")

    if plan.vae_tiling and hasattr(pipe, "enable_vae_tiling"):
        pipe.enable_vae_tiling()
    if plan.vae_slicing and hasattr(pipe, "enable_vae_slicing"):
        pipe.enable_vae_slicing()
    if offload and plan.model_cpu_offload and hasattr(pipe, "enable_model_cpu_offload"):
        pipe.enable_model_cpu_offload()
    return pipe


def enable_high_resolution_vae_guard(pipe, width, height, *, log=print) -> bool:  # noqa: ANN001, ANN201
    """Enable request-level VAE protections once for a high-resolution image.

    Modern Diffusers exposes this on ``pipe.vae``; older pipelines may expose a
    wrapper method on the pipeline itself. The helper is intentionally tolerant
    because image loaders use different component layouts. Slicing is included
    as a future batch safeguard even though current generation paths submit one
    image per pipeline call.
    """
    if not is_high_resolution_generation(width, height):
        return False
    vae = getattr(pipe, "vae", None)
    changed = False
    for attr, vae_method_name, pipe_method_name, label in (
        ("_imagen_high_res_vae_tiling_guarded", "enable_tiling", "enable_vae_tiling", "tiling"),
        ("_imagen_high_res_vae_slicing_guarded", "enable_slicing", "enable_vae_slicing", "slicing"),
    ):
        if getattr(pipe, attr, False):
            continue
        method = getattr(vae, vae_method_name, None)
        target = f"vae.{vae_method_name}"
        if not callable(method):
            method = getattr(pipe, pipe_method_name, None)
            target = pipe_method_name
        if not callable(method):
            log(f"[vae] WARN 高分请求但管线未暴露 VAE {label} 接口，保持默认解码")
            continue
        try:
            method()
        except Exception as exc:  # noqa: BLE001 - optional optimization must not block generation
            log(f"[vae] WARN 高分 VAE {label} 启用失败：{exc}")
            continue
        try:
            setattr(pipe, attr, True)
        except Exception:  # pragma: no cover - unusual immutable wrapper
            pass
        changed = True
        log(f"[vae] 高分请求 {int(width)}x{int(height)} 已启用 {target}")
    return changed


def enable_high_resolution_weight_guard(
    pipe,
    width,
    height,
    *,
    vram_mb=None,
    compute_dtype=None,
    pipeline_spec=None,
    log=print,
) -> bool:  # noqa: ANN001, ANN201
    """Enable FP8 storage / high-precision compute for high-resolution requests.

    Diffusers documents layerwise casting as composable with group offload. It
    stores eligible transformer leaves as ``float8_e4m3fn`` and upcasts them only
    around each forward. Precision-sensitive modules are skipped by Diffusers'
    default patterns.

    The helper is deliberately conservative:

    * only high-resolution requests qualify;
    * only 20GB-and-smaller devices qualify;
    * the model must expose ``enable_layerwise_casting`` and CUDA must expose a
      float8 storage dtype;
    * an explicit ``compute_dtype`` or the model's current dtype is preserved;
      fp32 models are skipped because storing fp32 as fp8 is the riskiest
      compression path and was not part of the 12-16GB plan.

    Failures are logged and returned as ``False`` because this is an optional
    memory optimization, not part of generation correctness. The decision is
    cached on the pipeline/transformer so derived img2img pipelines that share
    the same transformer do not reapply hooks.
    """
    mode = str(os.environ.get(LAYERWISE_CASTING_ENV, "auto")).strip().lower()
    if mode not in LAYERWISE_CASTING_MODES:
        log(f"[quant_accel] WARN {LAYERWISE_CASTING_ENV}={mode!r} 非法，回落 auto")
        mode = "auto"
    if mode == "off" or not is_high_resolution_generation(width, height):
        return False
    spec = pipeline_spec if isinstance(pipeline_spec, dict) else {}
    if spec.get("quantization") or spec.get("quantizedFile"):
        return False
    try:
        import torch

        cuda = getattr(torch, "cuda", None)
        if cuda is None or not cuda.is_available():
            return False
        capability = cuda.get_device_capability(0)
        if tuple(int(part) for part in capability[:2]) < (8, 0):
            if mode == "auto":
                return False
            log("[quant_accel] WARN pre-Ampere GPU 不启用 layerwise casting")
            return False
        if not isinstance(vram_mb, (int, float)) or isinstance(vram_mb, bool):
            if vram_mb is None:
                vram_mb = float(cuda.get_device_properties(0).total_memory) / (1024**2)
    except Exception:
        return False
    if mode == "auto" and float(vram_mb) > LAYERWISE_CASTING_MAX_VRAM_MB:
        return False

    transformer = getattr(pipe, "transformer", None)
    enable = getattr(transformer, "enable_layerwise_casting", None)
    if not callable(enable):
        return False
    marker = "_imagen_high_res_layerwise_casting"
    if getattr(transformer, marker, False):
        return False

    try:
        storage_dtype = getattr(torch, "float8_e4m3fn", None)
        if storage_dtype is None:
            log("[quant_accel] WARN 当前 torch 不支持 float8_e4m3fn，跳过 layerwise casting")
            return False
        dtype = compute_dtype
        if dtype is None:
            dtype = getattr(transformer, "dtype", None)
        if dtype is None:
            dtype = getattr(torch, "bfloat16", None)
        if dtype == getattr(torch, "float32", object()):
            log("[quant_accel] fp32 管线不自动启用 layerwise casting")
            return False
        enable(storage_dtype=storage_dtype, compute_dtype=dtype, non_blocking=False)
    except Exception as exc:  # noqa: BLE001 - optional optimization must fail open
        log(f"[quant_accel] WARN 高分 layerwise casting 启用失败：{exc}")
        return False
    try:
        setattr(transformer, marker, True)
        setattr(transformer, "_imagen_layerwise_casting", "fp8_e4m3fn")
        setattr(pipe, "_imagen_layerwise_casting", "fp8_e4m3fn")
    except Exception:  # pragma: no cover - immutable wrappers
        pass
    log(
        "[quant_accel] 高分 layerwise casting 已启用"
        f"（vram={round(float(vram_mb))}MB, compute={getattr(dtype, '__str__', lambda: dtype)()}）"
    )
    return True

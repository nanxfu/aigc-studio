"""Wan 2.2 I2V A14B 原生推理后端（WP3，零 ComfyUI 依赖）。

核心链路：
1. 8 路 HTTP Range 分片并发下载 + 可选 SHA-256 校验（64 MiB 分块，20 GB 资产压进 5 分钟内）；
2. 阶段 1：UMT5-XXL 批量预编码 + ``ConditioningCache`` ~2 MB 磁盘复用，编码完毕立即彻底卸载 UMT5；
3. 阶段 2：调用 ``resolve_wan22_split_phase`` 与 ``resolve_video_plan``，按 ``fast`` / ``balanced`` /
   ``quality`` 执行 High-Noise / Low-Noise 双专家分阶段推理，动态挂载 ``RuntimeLoraHook``（绝不静态融合），
   动作/NSFW LoRA 锁定 MagCache 前 20% 步、CFG=1 自动启用 NAG、``sm_80+`` 优先 SageAttention；
4. 阶段 3：VAE Tiling 时空分块解码 + ``libx264 / yuv420p / crf 18 / +faststart`` 封装输出 ``video_bytes``。

严格遵守顶层零重库导入原则：不把 ``torch`` / ``diffusers`` / ``gguf`` / ``imageio_ffmpeg`` 放进模块顶层。
"""

from __future__ import annotations

import concurrent.futures
import contextvars
import gc
import hashlib
import html
import io
import json
import os
import re
import shutil
import struct
import subprocess
import contextlib
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import wave
from collections import deque
from collections.abc import Callable
from pathlib import Path
from typing import Any, cast

from worker.errors import LoadError, RequestError
from worker.text import opaque
from worker.inference.quant_accel import (
    VideoAccelPlan,
    apply_video_runtime_opts,
    probe_accel_capabilities,
    resolve_video_plan,
)
from worker.inference.video_native import (
    ConditioningCache,
    LoraAdapterSpec,
    Wan22ExpertPhase,
    Wan22SplitPhasePlan,
    attach_runtime_lora_hooks,
    detach_runtime_lora_hooks,
    resolve_wan22_split_phase,
)
from worker.inference.video_runner import CancelCheck, ProgressCallback

DEFAULT_WAN22_ASSETS: dict[str, Any] = {
    "backend": "wan22",
    "diffusersRepo": "Wan-AI/Wan2.2-I2V-A14B-Diffusers",
    "quantFormat": "auto",
    "highNoiseTransformer": {
        "repo": "QuantStack/Wan2.2-I2V-A14B-GGUF",
        "file": "HighNoise/Wan2.2-I2V-A14B-HighNoise-Q4_K_M.gguf",
        "fp8FallbackRepo": "Comfy-Org/Wan_2.2_ComfyUI_Repackaged",
        "fp8FallbackFile": "split_files/diffusion_models/wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors",
        "sha256": None,
        "fp8Sha256": None,
    },
    "lowNoiseTransformer": {
        "repo": "QuantStack/Wan2.2-I2V-A14B-GGUF",
        "file": "LowNoise/Wan2.2-I2V-A14B-LowNoise-Q4_K_M.gguf",
        "fp8FallbackRepo": "Comfy-Org/Wan_2.2_ComfyUI_Repackaged",
        "fp8FallbackFile": "split_files/diffusion_models/wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors",
        "sha256": None,
        "fp8Sha256": None,
    },
    "magcacheRatios": {
        "highNoise": None,
        "lowNoise": None,
    },
    "textEncoder": {
        "repo": "city96/umt5-xxl-encoder-gguf",
        "file": "umt5-xxl-encoder-Q4_K_M.gguf",
        "tokenizerRepo": "Wan-AI/Wan2.2-I2V-A14B-Diffusers",
        "safetensorsRepo": "Wan-AI/Wan2.2-I2V-A14B-Diffusers",
        "safetensorsSubfolder": "text_encoder",
        "sha256": None,
    },
    "vae": {
        "repo": "Wan-AI/Wan2.2-I2V-A14B-Diffusers",
        "subfolder": "vae",
        "sha256": None,
    },
    "distillLoras": {
        "highNoise": {
            "repo": "lightx2v/Wan2.2-Lightning",
            "file": "Wan2.2-I2V-A14B-4steps-lora-rank64-Seko-V1/high_noise_model.safetensors",
            "scale": 1.0,
            "sha256": None,
        },
        "lowNoise": {
            "repo": "lightx2v/Wan2.2-Lightning",
            "file": "Wan2.2-I2V-A14B-4steps-lora-rank64-Seko-V1/low_noise_model.safetensors",
            "scale": 1.0,
            "sha256": None,
        },
    },
}

DEFAULT_CHUNK_BYTES = 64 * 1024 * 1024  # 64 MiB
DEFAULT_DOWNLOAD_WORKERS = 8

# Wan 2.2 I2V 官方训练双专家边界固定为 0.9（t >= 900 走 High-Noise，t < 900 走 Low-Noise），
# 480p 官方 flow_shift = 5.0。禁止按步数反解覆盖 boundary_ratio（否则 High 专家越界去噪出纯噪点）。
DEFAULT_BOUNDARY_RATIO = 0.9
DEFAULT_FLOW_SHIFT_480P = 5.0
# Wan 2.2 的两个专家各 14B；24GB 卡上同时常驻 Q4_K_M 已经需要逐块 offload。
# 每次向后加载的块数越少峰值越低，但 PCIe 往返越多；2 是 4090 上实测可接受的折中。
DEFAULT_GROUP_BLOCKS = 2
# offload 策略：
#   auto（默认）  — sm_89+ 24GB+ FP8 路径选 model（单专家常驻轮换）；GGUF 路径选 group；
#   model        — 整专家 CPU/GPU 轮换（enable_model_cpu_offload）：High 跑完换出，Low 换入，
#                  配合 FP8 layerwise casting 在 4090 上峰值 ~19-20GB，彻底消灭逐块 PCIe 搬运；
#   group        — GGUF 专家 block-level group offload，逐块反量化；4090 实测峰值 ~11.5GB；
#   none         — 仅作诊断：GGUF 懒反量化层不逐块搬会报 device 不一致；
#   sequential   — diffusers 管线级 sequential CPU offload，用于低显存卡排障。
OFFLOAD_MODES = ("auto", "model", "group", "none", "sequential")


def _parse_bool_flag(raw: Any, default: bool) -> bool:
    if raw is None:
        return default
    if isinstance(raw, bool):
        return raw
    text = str(raw).strip().lower()
    if text in ("1", "true", "yes", "on"):
        return True
    if text in ("0", "false", "no", "off"):
        return False
    return default


def _resolve_wan22_runtime_flags(
    video_cfg: dict[str, Any] | None = None,
    assets: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """解析 Wan 2.2 运行时加速/对照开关（支持一键 clean_baseline 零黑魔法基线）。"""
    cfg = video_cfg if isinstance(video_cfg, dict) else {}
    ast = assets if isinstance(assets, dict) else {}

    clean_baseline = _parse_bool_flag(
        cfg.get("clean_baseline")
        if cfg.get("clean_baseline") is not None
        else ast.get("cleanBaseline")
        if ast.get("cleanBaseline") is not None
        else os.environ.get("AIGC_WAN22_CLEAN_BASELINE"),
        False,
    )

    raw_attn = (
        cfg.get("attention")
        or ast.get("attention")
        or os.environ.get("AIGC_WAN22_ATTENTION")
        or ("sdpa" if clean_baseline else "auto")
    )
    attention = str(raw_attn).strip().lower()
    if attention not in ("auto", "sage", "flash2", "sdpa"):
        attention = "sdpa" if clean_baseline else "auto"

    def _flag(cfg_key: str, asset_key: str, env_key: str, *, default_normal: bool, default_clean: bool) -> bool:
        if cfg.get(cfg_key) is not None:
            return _parse_bool_flag(cfg.get(cfg_key), default_normal)
        if ast.get(asset_key) is not None:
            return _parse_bool_flag(ast.get(asset_key), default_normal)
        env_val = os.environ.get(env_key)
        if env_val is not None and env_val.strip() != "":
            return _parse_bool_flag(env_val, default_normal)
        return default_clean if clean_baseline else default_normal

    use_scaled_mm = _flag("use_scaled_mm", "useScaledMm", "AIGC_WAN22_SCALED_MM", default_normal=True, default_clean=False)
    use_fp8_layerwise = _flag(
        "fp8_layerwise", "fp8Layerwise", "AIGC_WAN22_FP8_LAYERWISE", default_normal=True, default_clean=True
    )
    use_magcache = _flag("use_magcache", "useMagcache", "AIGC_WAN22_MAGCACHE", default_normal=True, default_clean=False)
    low_cfg_skip_uncond = _flag(
        "low_cfg_skip_uncond",
        "lowCfgSkipUncond",
        "AIGC_WAN22_LOW_CFG_HACK",
        default_normal=True,
        default_clean=False,
    )
    piecewise_sigmas = _flag(
        "piecewise_sigmas",
        "piecewiseSigmas",
        "AIGC_WAN22_PIECEWISE_SIGMAS",
        default_normal=True,
        default_clean=False,
    )

    def _int_flag(cfg_key: str, asset_key: str, env_key: str, default_val: int) -> int:
        raw = (
            cfg.get(cfg_key)
            if cfg.get(cfg_key) is not None
            else ast.get(asset_key)
            if ast.get(asset_key) is not None
            else os.environ.get(env_key)
        )
        if raw is None or isinstance(raw, bool):
            return default_val
        try:
            val = int(raw)
        except (TypeError, ValueError):
            return default_val
        return max(1, val)

    piecewise_high_steps = _int_flag("piecewise_high_steps", "piecewiseHighSteps", "AIGC_WAN22_PIECEWISE_HIGH_STEPS", 8)
    piecewise_low_steps = _int_flag("piecewise_low_steps", "piecewiseLowSteps", "AIGC_WAN22_PIECEWISE_LOW_STEPS", 4)
    raw_pw_sched = (
        cfg.get("piecewise_scheduler")
        or ast.get("piecewiseScheduler")
        or os.environ.get("AIGC_WAN22_PIECEWISE_SCHEDULER")
        or "euler"
    )
    piecewise_scheduler = str(raw_pw_sched).strip().lower()
    if piecewise_scheduler not in ("euler", "unipc_reset"):
        piecewise_scheduler = "euler"

    return {
        "clean_baseline": clean_baseline,
        "attention": attention,
        "use_scaled_mm": use_scaled_mm,
        "use_fp8_layerwise": use_fp8_layerwise,
        "use_magcache": use_magcache,
        "low_cfg_skip_uncond": low_cfg_skip_uncond,
        "piecewise_sigmas": piecewise_sigmas,
        "piecewise_high_steps": piecewise_high_steps,
        "piecewise_low_steps": piecewise_low_steps,
        "piecewise_scheduler": piecewise_scheduler,
    }


def _clean_wan_prompt(text: str) -> str:
    """严格对齐 Diffusers ``WanImageToVideoPipeline._get_t5_prompt_embeds`` 的 prompt_clean。"""
    cleaned = str(text or "")
    try:
        import ftfy  # type: ignore[import-not-found]

        cleaned = ftfy.fix_text(cleaned)
    except Exception:
        pass
    cleaned = html.unescape(html.unescape(cleaned))
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned


def _encode_single_t5_embed(
    tokenizer: Any,
    encoder: Any,
    text: str,
    *,
    device: str,
    dtype: Any,
    max_length: int = 512,
) -> Any:
    """按 Diffusers 官方 Wan 配方编码单条文本：按 attention_mask 截断有效长度，剩余补齐到 512 全部置零。"""
    import torch

    cleaned = _clean_wan_prompt(text)
    text_inputs = tokenizer(
        [cleaned],
        padding="max_length",
        max_length=max_length,
        truncation=True,
        add_special_tokens=True,
        return_attention_mask=True,
        return_tensors="pt",
    )
    input_ids = text_inputs.input_ids
    mask = text_inputs.attention_mask
    seq_lens = mask.gt(0).sum(dim=1).long()
    hidden = encoder(input_ids.to(device), mask.to(device)).last_hidden_state
    hidden = hidden.detach().to(device="cpu", dtype=dtype)
    trimmed = [u[: int(v.item())] for u, v in zip(hidden, seq_lens, strict=True)]
    padded = torch.stack(
        [torch.cat([u, u.new_zeros(max_length - u.size(0), u.size(1))], dim=0) for u in trimmed],
        dim=0,
    )
    return padded


def _select_wan22_weight_format(
    assets: dict[str, Any],
    capabilities: dict[str, Any],
    video_cfg: dict[str, Any] | None = None,
) -> str:
    """按硬件能力（sm_89+ FP8 Tensor Core 与 20GB+ 显存）选择 Wan 2.2 权重格式（fp8 / gguf / diffusers）。"""
    cfg = video_cfg if isinstance(video_cfg, dict) else {}
    req = str(cfg.get("quantization") or assets.get("quantFormat") or "auto").strip().lower()
    if req in ("bf16", "diffusers", "official"):
        return "diffusers"
    if req in ("fp8", "fp8_layerwise", "fp8_scaled"):
        return "fp8"
    if req == "gguf":
        return "gguf"

    hi = assets.get("highNoiseTransformer") or {}
    lo = assets.get("lowNoiseTransformer") or {}
    has_fp8_assets = bool(
        hi.get("fp8FallbackRepo") and hi.get("fp8FallbackFile") and lo.get("fp8FallbackRepo") and lo.get("fp8FallbackFile")
    )
    hw = capabilities.get("hardware") if isinstance(capabilities, dict) else {}
    vram_mb = capabilities.get("vram_mb") if isinstance(capabilities, dict) else None
    vram_ok = vram_mb is None or int(vram_mb) >= 20_000
    if has_fp8_assets and bool((hw or {}).get("fp8_tensor_core")) and vram_ok:
        return "fp8"
    return "gguf"


def _coerce_vram_mb(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        vram = int(float(value))
    except (TypeError, ValueError):
        return None
    return vram if vram > 0 else None


def resolve_wan22_quant_tier(
    assets: dict[str, Any],
    capabilities: dict[str, Any],
    video_cfg: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """解析 Rapid AIO 单主干 GGUF 显存分档；显式 ``quant_tier`` 永远优先于自动推断。

    返回带 ``id / repo / file / sha256`` 的档位描述。以下情况返回 ``None``：
    - 资产没有声明 ``quantTiers``（双专家 Wan 2.2 走 fp8Fallback 自有路径）；
    - 显式档位为 ``auto`` / 空且当前显存为 0 或探测失败（保留声明的默认单文件）。

    显式档位不受当前显存限制：用户可以在 24GB 卡上手动降回 Q4 做对照，
    但档位必须存在于 ``quantTiers`` 中，拼写错误直接报错而不是静默回落到默认档。
    """
    raw_tiers = assets.get("quantTiers")
    if not isinstance(raw_tiers, list):
        return None
    tiers: list[dict[str, Any]] = []
    for item in raw_tiers:
        if not isinstance(item, dict):
            continue
        tier_id = str(item.get("id") or "").strip().lower()
        filename = str(item.get("file") or "").strip()
        if not tier_id or not filename:
            continue
        min_vram = _coerce_vram_mb(item.get("minVramMb")) or 0
        tiers.append(
            {
                "id": tier_id,
                "label": str(item.get("label") or tier_id).strip(),
                "minVramMb": min_vram,
                "repo": str(item.get("repo") or "").strip(),
                "file": filename,
                "sha256": str(item.get("sha256") or "").strip() or None,
            }
        )
    if not tiers:
        return None
    tiers.sort(key=lambda entry: entry["minVramMb"])

    cfg = video_cfg if isinstance(video_cfg, dict) else {}
    requested = str(
        cfg.get("quant_tier")
        or cfg.get("quantTier")
        or cfg.get("quantization")
        or "auto"
    ).strip().lower()
    # 这些是 Wan 2.2 的权重格式开关，不是 Rapid 的 GGUF 分档；
    # 单主干 Rapid 只有 GGUF，遇到它们按 auto 处理，保持改造前的行为。
    if requested in ("", "auto", "gguf", "bf16", "diffusers", "official", "fp8", "fp8_layerwise", "fp8_scaled"):
        requested = "auto"
    if requested != "auto":
        for tier in tiers:
            if tier["id"] == requested:
                return tier
        raise RequestError(
            f"不支持的 Wan Rapid 量化档位：{requested!r}（支持 {', '.join(t['id'] for t in tiers)}）"
        )

    vram_mb = _coerce_vram_mb(capabilities.get("vram_mb") if isinstance(capabilities, dict) else None)
    if vram_mb is None:
        return None
    eligible = [tier for tier in tiers if vram_mb >= tier["minVramMb"]]
    return eligible[-1] if eligible else tiers[0]


_COMPILED_FP8_QUANT_FN: Any = None
_COMPILED_FP8_QUANT_INIT = False


def _quantize_fp8_tensorwise_eager(x_2d: Any) -> tuple[Any, Any]:
    import torch

    amax = x_2d.abs().amax().clamp(min=1e-12)
    scale_a = (amax.float() / 448.0).reshape(1)
    inv_scale = (448.0 / amax).to(x_2d.dtype)
    x_fp8 = (x_2d * inv_scale).clamp(-448.0, 448.0).to(torch.float8_e4m3fn)
    return x_fp8, scale_a


def _quantize_fp8_tensorwise(x_2d: Any) -> tuple[Any, Any]:
    """对 2D 激活张量做逐张量 FP8 量化；CUDA 下优先用 torch.compile 融合减少 HBM 读写。"""
    global _COMPILED_FP8_QUANT_FN, _COMPILED_FP8_QUANT_INIT
    if not _COMPILED_FP8_QUANT_INIT:
        _COMPILED_FP8_QUANT_INIT = True
        try:
            import torch

            if x_2d.is_cuda and hasattr(torch, "compile"):
                _COMPILED_FP8_QUANT_FN = torch.compile(_quantize_fp8_tensorwise_eager, dynamic=True)
        except Exception:
            _COMPILED_FP8_QUANT_FN = None
    if _COMPILED_FP8_QUANT_FN is not None:
        try:
            return _COMPILED_FP8_QUANT_FN(x_2d)
        except Exception:
            _COMPILED_FP8_QUANT_FN = None
    return _quantize_fp8_tensorwise_eager(x_2d)


def _supports_fp8_scaled_mm(device: Any) -> bool:
    """判断给定设备是否支持原生 `torch._scaled_mm` FP8 GEMM（CUDA 需 SM >= 8.9）。"""
    import torch

    if not hasattr(torch, "_scaled_mm"):
        return False
    if getattr(device, "type", None) != "cuda":
        return False
    if getattr(torch.version, "hip", None):
        return True
    try:
        major, minor = torch.cuda.get_device_capability(device)
    except Exception:
        return False
    return (int(major), int(minor)) >= (8, 9)


def _format_fp8_mount_log(tag: str, replaced: int, *, suffix: str = "") -> str:
    """生成 FP8 线性层挂载日志，若当前 CUDA 算力低于 8.9 则提示将回落反量化。"""
    import torch

    tail = f"（{suffix}）" if suffix else ""
    if torch.cuda.is_available() and not _supports_fp8_scaled_mm(torch.device("cuda", torch.cuda.current_device())):
        try:
            major, minor = torch.cuda.get_device_capability()
            cap_text = f"{major}.{minor}"
        except Exception:
            cap_text = "unknown"
        return (
            f"[{tag}:fp8] 已挂载 {replaced} 个 FP8 线性层{tail}；"
            f"当前 CUDA 算力 {cap_text} < 8.9，推理将自动回落至反量化 F.linear"
        )
    return f"[{tag}:fp8] 原生 torch._scaled_mm FP8 GEMM 已挂载 {replaced} 个线性层{tail}"


def _build_fp8_scaled_linear(weight_fp8: Any, scale_weight: Any, bias: Any, *, compute_dtype: Any) -> Any:
    """构造基于 Ada/Hopper `torch._scaled_mm` 的原生 FP8 线性层（CPU/旧架构 GPU/无算子时平滑回落 F.linear）。"""
    import torch
    import torch.nn as nn
    import torch.nn.functional as F

    class _Fp8ScaledLinear(nn.Module):
        def __init__(self) -> None:
            super().__init__()
            self.in_features = int(weight_fp8.shape[1])
            self.out_features = int(weight_fp8.shape[0])
            self._compute_dtype = compute_dtype
            self._scaled_mm_checked_device: Any = None
            self._scaled_mm_device_ok = False
            self.weight = nn.Parameter(weight_fp8.contiguous(), requires_grad=False)
            self.register_buffer("scale_weight", scale_weight.to(torch.float32).reshape(1), persistent=True)
            if bias is not None:
                self.bias = nn.Parameter(bias.to(compute_dtype), requires_grad=False)
            else:
                self.register_parameter("bias", None)

        def _can_use_scaled_mm(self, x: Any) -> bool:
            if not x.is_cuda or (self.in_features & 15) or (self.out_features & 15):
                return False
            dev = x.device
            if self._scaled_mm_checked_device != dev:
                self._scaled_mm_checked_device = dev
                self._scaled_mm_device_ok = _supports_fp8_scaled_mm(dev)
            return self._scaled_mm_device_ok

        def forward(self, x: Any) -> Any:
            if x.dtype == torch.float8_e4m3fn:
                x = x.to(self._compute_dtype)
            if not self._can_use_scaled_mm(x):
                w_deq = self.weight.to(x.dtype) * self.scale_weight.to(x.dtype)
                b = self.bias.to(x.dtype) if self.bias is not None and self.bias.dtype != x.dtype else self.bias
                return F.linear(x, w_deq, b)

            orig_shape = x.shape
            x_2d = x.reshape(-1, self.in_features).contiguous()
            m = int(x_2d.shape[0])
            pad_m = (-m) & 15
            if pad_m:
                x_2d = F.pad(x_2d, (0, 0, 0, pad_m))
            x_fp8, scale_a = _quantize_fp8_tensorwise(x_2d)
            if not x_fp8.is_contiguous():
                x_fp8 = x_fp8.contiguous()
            b = self.bias.to(x.dtype) if self.bias is not None and self.bias.dtype != x.dtype else self.bias
            out = torch._scaled_mm(
                x_fp8,
                self.weight.t(),
                scale_a=scale_a,
                scale_b=self.scale_weight,
                out_dtype=x.dtype,
                bias=b,
                use_fast_accum=True,
            )
            if pad_m:
                out = out[:m]
            return out.reshape(*orig_shape[:-1], self.out_features)

    return _Fp8ScaledLinear()


def _try_load_fp8_scaled_mm_model(
    path: str | Path,
    *,
    diffusers_repo: str,
    compute_dtype: Any,
    log: Callable[[str], None],
) -> Any | None:
    """直接以 `float8_e4m3fn` 加载 `fp8_scaled.safetensors` 并挂载 `_scaled_mm` FP8 GEMM。

    避免先在 CPU 反量化成 28.6 GB BF16 再用 LayerwiseCastingHook 转回 FP8 的双倍加载与计算开销。
    """
    try:
        import torch
        import torch.nn as nn
        from accelerate import init_empty_weights
        from accelerate.utils import set_module_tensor_to_device
        from diffusers import WanTransformer3DModel
        from diffusers.loaders.single_file_utils import convert_wan_transformer_to_diffusers
        from diffusers.models.transformers.transformer_wan import WanRotaryPosEmbed
        from safetensors import safe_open
    except ImportError:
        return None

    fp8_dtype = getattr(torch, "float8_e4m3fn", None)
    if fp8_dtype is None or not hasattr(torch, "_scaled_mm"):
        return None

    raw_weights: dict[str, Any] = {}
    scale_dummies: dict[str, Any] = {}
    with safe_open(str(path), framework="pt", device="cpu") as handle:
        keys = set(handle.keys())
        for key in keys:
            if key == "scaled_fp8" or key.endswith(".scaled_fp8") or key.endswith(".scale_weight") or key.endswith(".scale_input"):
                continue
            tensor = handle.get_tensor(key)
            if key.endswith(".weight"):
                scale_key = f"{key[:-7]}.scale_weight"
                if scale_key in keys:
                    scale = handle.get_tensor(scale_key)
                    if tensor.dtype == fp8_dtype and scale.numel() == 1:
                        raw_weights[key] = tensor
                        scale_dummies[key] = scale.to(torch.float32).reshape(1)
                        continue
                    tensor = (tensor.to(torch.float32) * scale.to(torch.float32)).to(compute_dtype)
                elif tensor.dtype != compute_dtype and tensor.is_floating_point():
                    tensor = tensor.to(compute_dtype)
            elif tensor.dtype != compute_dtype and tensor.is_floating_point():
                tensor = tensor.to(compute_dtype)
            raw_weights[key] = tensor

    if not scale_dummies:
        return None

    converted_weights = convert_wan_transformer_to_diffusers(raw_weights)
    converted_scales = convert_wan_transformer_to_diffusers(scale_dummies)
    scale_by_module = {
        k[:-7]: v for k, v in converted_scales.items() if k.endswith(".weight")
    }

    config = WanTransformer3DModel.load_config(diffusers_repo, subfolder="transformer")
    with init_empty_weights():
        model = WanTransformer3DModel.from_config(config)

    valid_keys = {k for k, _ in model.named_parameters()} | {k for k, _ in model.named_buffers()}
    for param_name, tensor in converted_weights.items():
        if param_name in valid_keys:
            set_module_tensor_to_device(model, param_name, "cpu", value=tensor, dtype=tensor.dtype)

    rope = getattr(model, "rope", None)
    if rope is not None and any(buf.device.type == "meta" for buf in rope.buffers()):
        model.rope = WanRotaryPosEmbed(rope.attention_head_dim, rope.patch_size, rope.max_seq_len)

    if any(p.device.type == "meta" for p in model.parameters()) or any(b.device.type == "meta" for b in model.buffers()):
        log("[wan22:fp8] _scaled_mm 装配后仍有 meta 张量，回退标准 single_file 加载")
        return None

    replaced = 0
    for mod_name, module in list(model.named_modules()):
        if not isinstance(module, nn.Linear):
            continue
        scale_w = scale_by_module.get(mod_name)
        can_scaled_mm = (
            mod_name.startswith("blocks.")
            and scale_w is not None
            and module.weight.dtype == fp8_dtype
            and (module.in_features % 16 == 0)
            and (module.out_features % 16 == 0)
        )
        if can_scaled_mm:
            parent_path, _, child_attr = mod_name.rpartition(".")
            parent = model.get_submodule(parent_path) if parent_path else model
            setattr(
                parent,
                child_attr,
                _build_fp8_scaled_linear(
                    module.weight.data,
                    scale_w,
                    module.bias.data if module.bias is not None else None,
                    compute_dtype=compute_dtype,
                ),
            )
            replaced += 1
        elif module.weight.dtype == fp8_dtype:
            # 非 blocks.*（如 condition_embedder / time_embedder / proj_out）或未对齐层反量化回 BF16，
            # 既保精度，又避免 TimestepEmbedding 按 linear_1.weight.dtype 把激活强转 Float8_e4m3fn。
            if scale_w is not None:
                deq = (module.weight.data.to(torch.float32) * scale_w.to(torch.float32)).to(compute_dtype)
                module.weight = nn.Parameter(deq, requires_grad=False)
                if module.bias is not None and module.bias.dtype != compute_dtype:
                    module.bias = nn.Parameter(module.bias.data.to(compute_dtype), requires_grad=False)
            else:
                module.to(compute_dtype)

    if replaced == 0:
        return None
    model.eval()
    log(_format_fp8_mount_log("wan22", replaced))
    return model


def _load_fp8_scaled_state_dict(path: str | Path, *, compute_dtype: Any) -> dict[str, Any]:
    """读取 ComfyUI ``fp8_scaled.safetensors`` 并按 ``scale_weight`` 反缩放为 ``compute_dtype``。"""
    try:
        import torch
        from safetensors import safe_open
    except ImportError as exc:
        raise LoadError(f"加载 FP8 权重缺少 torch/safetensors 依赖：{exc}") from exc

    state_dict: dict[str, Any] = {}
    with safe_open(str(path), framework="pt", device="cpu") as handle:
        keys = set(handle.keys())
        for key in keys:
            if key == "scaled_fp8" or key.endswith(".scaled_fp8") or key.endswith(".scale_weight") or key.endswith(".scale_input"):
                continue
            tensor = handle.get_tensor(key)
            if key.endswith(".weight"):
                scale_key = f"{key[:-7]}.scale_weight"
                if scale_key in keys:
                    scale = handle.get_tensor(scale_key)
                    tensor = (tensor.to(torch.float32) * scale.to(torch.float32)).to(compute_dtype)
                elif tensor.dtype != compute_dtype and tensor.is_floating_point():
                    tensor = tensor.to(compute_dtype)
            elif tensor.dtype != compute_dtype and tensor.is_floating_point():
                tensor = tensor.to(compute_dtype)
            state_dict[key] = tensor
    return state_dict


def _video_cache_root() -> Path:
    base = (
        os.environ.get("AIGC_VIDEO_CACHE_DIR")
        or os.environ.get("HF_HOME")
        or os.path.join(tempfile.gettempdir(), "aigc-video-cache")
    )
    root = Path(base) / "video"
    root.mkdir(parents=True, exist_ok=True)
    return root


def _hf_resolve_url(repo: str, filename: str, *, revision: str = "main") -> str:
    endpoint = (os.environ.get("HF_ENDPOINT") or "https://huggingface.co").rstrip("/")
    clean_file = filename.lstrip("/")
    return f"{endpoint}/{repo}/resolve/{revision}/{clean_file}"


_CIVITAI_HOSTS = frozenset({"civitai.com", "www.civitai.com", "civitai.red", "www.civitai.red"})
_HF_HOSTS = frozenset({"huggingface.co", "hf-mirror.com"})
_REJECTED_WEIGHT_CONTENT_TYPES = ("text/html", "application/json", "text/plain")
_MAX_SAFETENSORS_HEADER_BYTES = 64 * 1024 * 1024


class _NonRetryableContentError(LoadError):
    """远端返回 HTML / JSON / 纯文本等非权重响应，无需退避重试。"""


def _same_auth_family(origin_host: str, target_host: str) -> bool:
    if not origin_host or not target_host:
        return False
    if origin_host in _CIVITAI_HOSTS:
        return target_host in _CIVITAI_HOSTS
    if origin_host in _HF_HOSTS:
        return target_host in _HF_HOSTS
    return origin_host == target_host


class _StripAuthOnCrossHostRedirect(urllib.request.HTTPRedirectHandler):
    """跨站重定向至 R2 / S3 / CDN 时剥离 Authorization / Cookie，防止预签名失败与凭据泄漏。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new_req = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new_req is None:
            return None
        origin_host = (urllib.parse.urlsplit(req.full_url).hostname or "").lower()
        target_parts = urllib.parse.urlsplit(newurl)
        target_host = (target_parts.hostname or "").lower()
        if target_parts.scheme != "https" or not _same_auth_family(origin_host, target_host):
            for store in (new_req.headers, new_req.unredirected_hdrs):
                for key in list(store.keys()):
                    if key.lower() in ("authorization", "cookie"):
                        del store[key]
        return new_req


def _build_safe_opener() -> urllib.request.OpenerDirector:
    return urllib.request.build_opener(_StripAuthOnCrossHostRedirect())


def _is_civitai_url(url: str) -> bool:
    try:
        host = (urllib.parse.urlsplit(str(url or "")).hostname or "").lower()
        return host in _CIVITAI_HOSTS
    except Exception:
        return False


def _validate_weight_header_if_applicable(path: Path, filename_hint: str | None = None) -> None:
    suffix = Path(filename_hint).suffix.lower() if filename_hint else path.suffix.lower()
    if suffix not in (".safetensors", ".gguf"):
        return
    size = path.stat().st_size
    if size < 16:
        raise LoadError(f"权重文件过小（{size} 字节）：{path.name}")
    with path.open("rb") as handle:
        head = handle.read(16)
    if suffix == ".gguf":
        if len(head) < 8 or head[:4] != b"GGUF":
            raise LoadError(f"下载内容不是有效的 GGUF 权重：{path.name}")
        version = struct.unpack("<I", head[4:8])[0]
        if version < 1 or version > 10:
            raise LoadError(f"GGUF 文件版本号异常（{version}）：{path.name}")
        return
    if len(head) < 9:
        raise LoadError(f"SafeTensors 文件头不完整：{path.name}")
    header_len = struct.unpack("<Q", head[:8])[0]
    if header_len < 2 or header_len > _MAX_SAFETENSORS_HEADER_BYTES or 8 + header_len > size:
        raise LoadError(f"SafeTensors 文件头长度异常（疑似 HTML 或损坏文件）：{path.name}")
    if head[8:9] != b"{":
        raise LoadError(f"SafeTensors 元数据不是 JSON 对象：{path.name}")


def _auth_headers_for_url(url: str) -> dict[str, str]:
    headers = {"User-Agent": "aigc-studio-worker/2.0"}
    parts = urllib.parse.urlsplit(str(url or ""))
    host = (parts.hostname or "").lower()
    if parts.scheme != "https":
        return headers
    hf_token = (os.environ.get("HF_TOKEN") or os.environ.get("HUGGING_FACE_HUB_TOKEN") or "").strip()
    if hf_token and host in _HF_HOSTS:
        headers["Authorization"] = f"Bearer {hf_token}"
    civitai_key = (os.environ.get("CIVITAI_API_KEY") or "").strip()
    if civitai_key and host in _CIVITAI_HOSTS:
        headers["Authorization"] = f"Bearer {civitai_key}"
    return headers


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while True:
            block = handle.read(4 * 1024 * 1024)
            if not block:
                break
            digest.update(block)
    return digest.hexdigest()


_ACTIVE_DOWNLOAD_PROGRESS_CB: contextvars.ContextVar[
    Callable[[dict[str, Any]], None] | None
] = contextvars.ContextVar("aigc_video_download_progress_cb", default=None)

_DOWNLOAD_STREAM_BLOCK_BYTES = 256 * 1024
_DOWNLOAD_SPEED_WINDOW_SEC = 3.0
_DOWNLOAD_SPEED_MIN_SPAN_SEC = 0.25
_DOWNLOAD_EMIT_INTERVAL_SEC = 0.5


def set_download_progress_callback(
    cb: Callable[[dict[str, Any]], None] | None,
) -> contextvars.Token:
    """绑定当前视频任务的权重下载进度回调（供 ``run_video_job`` 使用）。"""
    return _ACTIVE_DOWNLOAD_PROGRESS_CB.set(cb)


def reset_download_progress_callback(token: contextvars.Token) -> None:
    """恢复进入任务前的下载进度回调上下文。"""
    _ACTIVE_DOWNLOAD_PROGRESS_CB.reset(token)


class _DownloadProgressTracker:
    """线程安全的权重下载字节计数、3 秒滑动窗口网速与节流上报器。"""

    def __init__(
        self,
        *,
        filename: str,
        total_bytes: int,
        initial_bytes: int = 0,
        resumed: bool = False,
        cb: Callable[[dict[str, Any]], None] | None = None,
    ) -> None:
        self._filename = filename
        self._total = max(0, int(total_bytes))
        self._done = max(0, int(initial_bytes))
        self._resumed = bool(resumed)
        self._cb = cb
        self._lock = threading.Lock()
        self._samples: deque[tuple[float, int]] = deque()
        self._last_emit = 0.0

    def _build_payload(self, now: float) -> dict[str, Any]:
        cutoff = now - _DOWNLOAD_SPEED_WINDOW_SEC
        while self._samples and self._samples[0][0] < cutoff:
            self._samples.popleft()
        window_bytes = sum(delta for _, delta in self._samples)
        if len(self._samples) >= 2:
            span = max(0.25, now - self._samples[0][0])
            speed_bps = window_bytes / span
        elif self._samples:
            # 只有一个样本时用真实跨度，而不是固定 0.5s；样本过新（< 0.25s）
            # 时先报 0，等下一次 add 再给出速率，避免 256KB/极短跨度放大成假峰值。
            span = now - self._samples[0][0]
            speed_bps = float(window_bytes) / span if span >= _DOWNLOAD_SPEED_MIN_SPAN_SEC else 0.0
        else:
            speed_bps = 0.0
        done = min(self._done, self._total) if self._total > 0 else self._done
        percent = int((done * 100) // self._total) if self._total > 0 else None
        eta_sec = (
            round(max(0.0, (self._total - done) / speed_bps), 1)
            if self._total > 0 and speed_bps > 1.0 and done < self._total
            else None
        )
        return {
            "file": self._filename,
            "bytes_done": done,
            "bytes_total": self._total,
            "speed_bps": round(speed_bps, 1),
            "eta_sec": eta_sec,
            "percent": min(100, max(0, percent)) if percent is not None else None,
            "resumed": self._resumed,
        }

    def add(self, delta: int, *, force: bool = False) -> None:
        if self._cb is None:
            return
        payload: dict[str, Any] | None = None
        now = time.monotonic()
        with self._lock:
            if delta > 0:
                self._done += int(delta)
                self._samples.append((now, int(delta)))
            elif delta < 0:
                self._done = max(0, self._done + int(delta))
            if force or (now - self._last_emit) >= _DOWNLOAD_EMIT_INTERVAL_SEC:
                self._last_emit = now
                payload = self._build_payload(now)
        if payload is not None:
            try:
                self._cb(payload)
            except Exception:
                pass


def download_file_chunked(
    url: str,
    dest: str | Path,
    *,
    sha256: str | None = None,
    chunk_bytes: int = DEFAULT_CHUNK_BYTES,
    max_workers: int = DEFAULT_DOWNLOAD_WORKERS,
    headers: dict[str, str] | None = None,
    timeout: int = 120,
    log: Callable[[str], None] = print,
    progress_cb: Callable[[dict[str, Any]], None] | None = None,
) -> Path:
    """8 路 HTTP Range 分片并发下载 + 断点续传 + 可选 SHA-256 校验。

    - 若目标文件已存在且（无预期哈希或哈希一致），直接复用；
    - 探测 ``Content-Length`` 与 ``Accept-Ranges: bytes``：支持 Range 且大于单块时拆分为
      ``chunk_bytes``（默认 64 MiB）并发拉取并落盘到 ``.part``，校验通过后原子 rename；
    - 不支持 Range 或体积较小时优雅回退到单流下载；
    - 下载期间通过 ``progress_cb``（或当前任务绑定的上下文回调）每 0.5 秒上报文件名、
      已下字节、总字节、实时网速与 ETA。
    """
    target = Path(dest)
    target.parent.mkdir(parents=True, exist_ok=True)
    expected = str(sha256).strip().lower() if sha256 else None
    if target.is_file() and target.stat().st_size > 0:
        header_ok = True
        try:
            _validate_weight_header_if_applicable(target)
        except LoadError:
            header_ok = False
        if header_ok and (expected is None or _sha256_file(target) == expected):
            return target
        log(f"[video:download] 缓存校验未通过，重新下载：{target.name}")
        target.unlink(missing_ok=True)

    active_cb = progress_cb if progress_cb is not None else _ACTIVE_DOWNLOAD_PROGRESS_CB.get()
    req_headers = {**_auth_headers_for_url(url), **(headers or {})}
    effective_workers = 1 if _is_civitai_url(url) else int(max_workers)
    opener = _build_safe_opener()
    total_size = 0
    accepts_ranges = False
    try:
        head_req = urllib.request.Request(url, headers=req_headers, method="HEAD")
        with opener.open(head_req, timeout=timeout) as resp:
            ctype = str(resp.headers.get("Content-Type") or "").lower()
            if any(bad in ctype for bad in _REJECTED_WEIGHT_CONTENT_TYPES):
                raise LoadError(f"远端返回非权重内容（Content-Type: {ctype}）：{target.name}")
            raw_len = resp.headers.get("Content-Length")
            if raw_len and raw_len.isdigit():
                total_size = int(raw_len)
            accepts_ranges = "bytes" in str(resp.headers.get("Accept-Ranges") or "").lower()
    except LoadError:
        raise
    except Exception:
        total_size = 0
        accepts_ranges = False

    part_path = target.with_suffix(target.suffix + ".part")
    state_path = target.with_suffix(target.suffix + ".chunks.json")
    if accepts_ranges and total_size > chunk_bytes and effective_workers > 1:
        ranges: list[tuple[int, int]] = []
        offset = 0
        while offset < total_size:
            end = min(total_size - 1, offset + chunk_bytes - 1)
            ranges.append((offset, end))
            offset = end + 1

        # 断点续传状态：若同 URL、同总大小、同分块数的 .part 存在，则跳过已完成分片。
        done_indices: set[int] = set()
        if part_path.is_file() and part_path.stat().st_size == total_size and state_path.is_file():
            try:
                saved = json.loads(state_path.read_text(encoding="utf-8"))
                if (
                    saved.get("url") == url
                    and saved.get("total_size") == total_size
                    and saved.get("chunk_bytes") == chunk_bytes
                ):
                    done_indices = {int(i) for i in saved.get("done", []) if isinstance(i, int)}
            except Exception:
                done_indices = set()

        if not done_indices:
            with part_path.open("wb") as handle:
                handle.truncate(total_size)

        resumed_bytes = sum(
            (end - start + 1) for idx, (start, end) in enumerate(ranges) if idx in done_indices
        )
        tracker = _DownloadProgressTracker(
            filename=target.name,
            total_bytes=total_size,
            initial_bytes=resumed_bytes,
            resumed=bool(done_indices),
            cb=active_cb,
        )

        pending = [(idx, span) for idx, span in enumerate(ranges) if idx not in done_indices]
        write_lock = threading.Lock()

        def _persist_state() -> None:
            state_path.write_text(
                json.dumps(
                    {
                        "url": url,
                        "total_size": total_size,
                        "chunk_bytes": chunk_bytes,
                        "done": sorted(done_indices),
                    }
                ),
                encoding="utf-8",
            )

        def _fetch_range(item: tuple[int, tuple[int, int]]) -> None:
            idx, (start, end) = item
            expected_len = end - start + 1
            range_headers = {**req_headers, "Range": f"bytes={start}-{end}"}
            last_exc: Exception | None = None
            data = b""
            for attempt in range(5):
                buf = bytearray()
                attempt_bytes = 0
                try:
                    req = urllib.request.Request(url, headers=range_headers)
                    with opener.open(req, timeout=timeout) as resp:
                        ctype = str(resp.headers.get("Content-Type") or "").lower()
                        if any(bad in ctype for bad in _REJECTED_WEIGHT_CONTENT_TYPES):
                            raise _NonRetryableContentError(
                                f"远端返回非权重内容（Content-Type: {ctype}）：{target.name}"
                            )
                        while True:
                            piece = resp.read(_DOWNLOAD_STREAM_BLOCK_BYTES)
                            if not piece:
                                break
                            buf.extend(piece)
                            attempt_bytes += len(piece)
                            tracker.add(len(piece))
                    data = bytes(buf)
                    if len(data) != expected_len:
                        raise LoadError(
                            f"分片下载长度不符：{url} bytes={start}-{end}（实际 {len(data)}）"
                        )
                    last_exc = None
                    break
                except _NonRetryableContentError:
                    if attempt_bytes > 0:
                        tracker.add(-attempt_bytes)
                    raise
                except (urllib.error.URLError, OSError, TimeoutError, LoadError) as exc:
                    if attempt_bytes > 0:
                        tracker.add(-attempt_bytes)
                    last_exc = exc
                    if attempt < 4:
                        time.sleep(min(8.0, 1.0 * (2**attempt)))
            if last_exc is not None:
                raise last_exc
            with write_lock:
                with part_path.open("r+b") as writer:
                    writer.seek(start)
                    writer.write(data)
                done_indices.add(idx)
                _persist_state()

        if pending:
            workers = min(effective_workers, len(pending))
            log(
                f"[video:download] {workers} 路分片下载 {target.name}（{total_size / (1024**2):.1f} MiB，"
                f"剩余 {len(pending)}/{len(ranges)} 块 × {workers} 并发）"
            )
            tracker.add(0, force=True)
            with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
                futures = [pool.submit(_fetch_range, item) for item in pending]
                for fut in concurrent.futures.as_completed(futures):
                    fut.result()
            tracker.add(0, force=True)
        state_path.unlink(missing_ok=True)
    else:
        req = urllib.request.Request(url, headers=req_headers)
        try:
            with opener.open(req, timeout=timeout) as resp, part_path.open("wb") as out:
                ctype = str(resp.headers.get("Content-Type") or "").lower()
                if any(bad in ctype for bad in _REJECTED_WEIGHT_CONTENT_TYPES):
                    raise LoadError(f"远端返回非权重内容（Content-Type: {ctype}）：{target.name}")
                if total_size <= 0:
                    raw_len = resp.headers.get("Content-Length")
                    if raw_len and raw_len.isdigit():
                        total_size = int(raw_len)
                tracker = _DownloadProgressTracker(
                    filename=target.name,
                    total_bytes=total_size,
                    cb=active_cb,
                )
                tracker.add(0, force=True)
                while True:
                    block = resp.read(_DOWNLOAD_STREAM_BLOCK_BYTES)
                    if not block:
                        break
                    out.write(block)
                    tracker.add(len(block))
                tracker.add(0, force=True)
        except Exception:
            part_path.unlink(missing_ok=True)
            raise

    try:
        _validate_weight_header_if_applicable(part_path, target.name)
    except LoadError:
        part_path.unlink(missing_ok=True)
        state_path.unlink(missing_ok=True)
        raise
    if expected is not None:
        actual = _sha256_file(part_path)
        if actual != expected:
            part_path.unlink(missing_ok=True)
            state_path.unlink(missing_ok=True)
            raise LoadError(
                f"文件 SHA-256 校验失败：{target.name}（期望 {expected[:12]}…，实际 {actual[:12]}…）"
            )
    part_path.replace(target)
    return target


def resolve_lora_path(
    entry: dict[str, Any],
    *,
    cache_dir: Path | None = None,
    log: Callable[[str], None] = print,
) -> Path:
    """将单条视频 LoRA 规格解析为本地可读 ``.safetensors`` 路径（支持 SHA-256 缓存目录）。"""
    lora_root = (cache_dir or _video_cache_root()) / "loras"
    lora_root.mkdir(parents=True, exist_ok=True)

    raw_path = str(entry.get("path") or "").strip()
    if raw_path:
        candidate = Path(raw_path)
        if not candidate.is_absolute():
            candidate = lora_root / raw_path.removeprefix("loras/")
        if not candidate.is_file():
            raise LoadError(f"本地视频 LoRA 不存在：{candidate}")
        return candidate

    raw_url = str(entry.get("url") or "").strip()
    if raw_url:
        digest = hashlib.sha256(raw_url.encode("utf-8")).hexdigest()[:24]
        hint = Path(urllib.parse.urlparse(raw_url).path).name or "lora.safetensors"
        if not hint.lower().endswith(".safetensors"):
            hint = f"{hint}.safetensors"
        return download_file_chunked(
            raw_url,
            lora_root / f"{digest}_{hint}",
            sha256=entry.get("sha256"),
            max_workers=4,
            log=log,
        )

    repo = str(entry.get("repo") or "").strip()
    weight_file = str(entry.get("file") or entry.get("weightFile") or "").strip()
    if repo and weight_file:
        digest = hashlib.sha256(f"{repo}/{weight_file}".encode("utf-8")).hexdigest()[:24]
        safe_name = Path(weight_file).name
        url = _hf_resolve_url(repo, weight_file)
        return download_file_chunked(
            url,
            lora_root / f"{digest}_{safe_name}",
            sha256=entry.get("sha256"),
            max_workers=4,
            log=log,
        )

    raise RequestError("视频 LoRA 缺少有效的 path / url / repo+file")


def resolve_custom_checkpoint_path(
    entry: dict[str, Any],
    *,
    cache_dir: Path | None = None,
    log: Callable[[str], None] = print,
) -> Path:
    """将自定义同架构视频底模覆盖解析为本地可读 ``.gguf`` 或 ``.safetensors`` 路径。"""
    ckpt_root = (cache_dir or _video_cache_root()) / "custom_checkpoints"
    ckpt_root.mkdir(parents=True, exist_ok=True)

    raw_path = str(entry.get("path") or "").strip()
    if raw_path:
        candidate = Path(raw_path)
        if not candidate.is_absolute():
            stripped = raw_path.removeprefix("models/").removeprefix("checkpoints/")
            candidate = ckpt_root / stripped
        if not candidate.is_file():
            raise LoadError(f"本地自定义视频底模不存在：{candidate}")
        return candidate

    raw_url = str(entry.get("url") or "").strip()
    if raw_url:
        digest = hashlib.sha256(raw_url.encode("utf-8")).hexdigest()[:24]
        hint = Path(urllib.parse.urlparse(raw_url).path).name or "checkpoint.safetensors"
        if not hint.lower().endswith((".gguf", ".safetensors")):
            hint = f"{hint}.safetensors"
        return download_file_chunked(
            raw_url,
            ckpt_root / f"{digest}_{hint}",
            sha256=entry.get("sha256"),
            log=log,
        )

    repo = str(entry.get("repo") or "").strip()
    weight_file = str(entry.get("file") or entry.get("weightFile") or "").strip()
    if repo and weight_file:
        digest = hashlib.sha256(f"{repo}/{weight_file}".encode("utf-8")).hexdigest()[:24]
        safe_name = Path(weight_file).name
        return download_file_chunked(
            _hf_resolve_url(repo, weight_file),
            ckpt_root / f"{digest}_{safe_name}",
            sha256=entry.get("sha256"),
            log=log,
        )

    raise RequestError("自定义视频底模缺少有效的 path / url / repo+file")


def _checkpoint_cache_id(entry: dict[str, Any] | None) -> str | None:
    if not isinstance(entry, dict):
        return None
    raw_path = str(entry.get("path") or "").strip()
    if raw_path:
        return f"custom:path:{raw_path}"
    raw_url = str(entry.get("url") or "").strip()
    if raw_url:
        return f"custom:url:{raw_url}"
    repo = str(entry.get("repo") or "").strip()
    weight_file = str(entry.get("file") or entry.get("weightFile") or "").strip()
    if repo and weight_file:
        return f"custom:hf:{repo}/{weight_file}"
    return None


_KOHYA_WAN_BLOCK_RE = re.compile(r"^lora_unet_blocks_(\d+)_(.+)$")


def _to_diffusers_wan_module_path(module_path: str) -> str:
    """将 ComfyUI / LightX2V / Kohya 的 Wan 模块名归一为 Diffusers ``WanTransformer3DModel`` 路径。"""
    path = module_path
    kohya = _KOHYA_WAN_BLOCK_RE.match(path)
    if kohya:
        idx, rest = kohya.group(1), kohya.group(2)
        for src, dst in (
            ("self_attn_", "attn1."),
            ("cross_attn_", "attn2."),
            ("ffn_0", "ffn.net.0.proj"),
            ("ffn_2", "ffn.net.2"),
            ("k_img", "add_k_proj"),
            ("v_img", "add_v_proj"),
        ):
            rest = rest.replace(src, dst)
        for src, dst in (
            (".q", ".to_q"),
            (".k", ".to_k"),
            (".v", ".to_v"),
            (".o", ".to_out.0"),
        ):
            if rest.endswith(src):
                rest = f"{rest[:-len(src)]}{dst}"
                break
        path = f"blocks.{idx}.{rest}"

    path = path.replace(".self_attn.", ".attn1.").replace(".cross_attn.", ".attn2.")
    for suffix, target in (
        (".k_img", ".add_k_proj"),
        (".v_img", ".add_v_proj"),
        (".q", ".to_q"),
        (".k", ".to_k"),
        (".v", ".to_v"),
        (".o", ".to_out.0"),
        (".ffn.0", ".ffn.net.0.proj"),
        (".ffn.2", ".ffn.net.2"),
    ):
        if path.endswith(suffix):
            path = f"{path[:-len(suffix)]}{target}"
            break
    return path


def _normalize_lora_module_key(raw_key: str) -> tuple[str, str] | None:
    """将常见 Kohya / Diffusers / Wan LoRA 键名解析为 ``(module_path, kind)``。"""
    key = str(raw_key or "").strip()
    for prefix in ("model.diffusion_model.", "diffusion_model.", "transformer.", "base_model.model."):
        if key.startswith(prefix):
            key = key[len(prefix) :]
            break
    for suffix, kind in (
        (".lora_down.weight", "down"),
        (".lora_A.weight", "down"),
        (".lora_A.default.weight", "down"),
        (".lora_up.weight", "up"),
        (".lora_B.weight", "up"),
        (".lora_B.default.weight", "up"),
        (".alpha", "alpha"),
    ):
        if key.endswith(suffix):
            module_path = _to_diffusers_wan_module_path(key[: -len(suffix)])
            return module_path, kind
    return None


def parse_lora_state_dict(
    state_dict: dict[str, Any],
    *,
    name: str,
    scale: float,
) -> dict[str, list[LoraAdapterSpec]]:
    """把 ``state_dict`` 解析为 ``module_name -> [LoraAdapterSpec]``，供 ``attach_runtime_lora_hooks`` 挂载。"""
    grouped: dict[str, dict[str, Any]] = {}
    for raw_key, tensor in state_dict.items():
        parsed = _normalize_lora_module_key(raw_key)
        if parsed is None:
            continue
        module_name, kind = parsed
        grouped.setdefault(module_name, {})[kind] = tensor

    layer_adapters: dict[str, list[LoraAdapterSpec]] = {}
    for module_name, parts in grouped.items():
        if "down" not in parts or "up" not in parts:
            continue
        raw_alpha = parts.get("alpha")
        alpha_val: float | None = None
        if raw_alpha is not None:
            if hasattr(raw_alpha, "item"):
                alpha_val = float(raw_alpha.item())
            else:
                alpha_val = float(raw_alpha)
        layer_adapters.setdefault(module_name, []).append(
            LoraAdapterSpec(
                name=name,
                scale=float(scale),
                lora_down=parts["down"],
                lora_up=parts["up"],
                alpha=alpha_val,
            )
        )
    return layer_adapters


def load_lora_adapters_from_safetensors(
    path: str | Path,
    *,
    name: str,
    scale: float,
) -> dict[str, list[LoraAdapterSpec]]:
    """读取 ``.safetensors`` 权重并构造运行时 LoRA Hook 映射（不修改底座量化权重）。"""
    try:
        from safetensors.torch import load_file
    except ImportError as exc:
        raise LoadError(f"加载视频 LoRA 需要 safetensors：{exc}") from exc
    state_dict = load_file(str(path), device="cpu")
    return parse_lora_state_dict(state_dict, name=name, scale=scale)


def _merge_layer_adapters(
    *maps: dict[str, list[LoraAdapterSpec]],
) -> dict[str, list[LoraAdapterSpec]]:
    merged: dict[str, list[LoraAdapterSpec]] = {}
    for mapping in maps:
        for layer, specs in mapping.items():
            merged.setdefault(layer, []).extend(specs)
    return merged


def _resolve_ffmpeg_exe() -> str:
    try:
        import imageio_ffmpeg

        exe = imageio_ffmpeg.get_ffmpeg_exe()
        if exe:
            return str(exe)
    except Exception:
        pass
    system_ffmpeg = shutil.which("ffmpeg")
    if system_ffmpeg:
        return system_ffmpeg
    raise LoadError("未找到可用的 ffmpeg（请安装 imageio-ffmpeg 或系统 ffmpeg）")


@contextlib.contextmanager
def _sink_path(suffix: str):  # noqa: ANN202
    """ffmpeg 的输出路径：零落盘时是 memfd，否则是系统临时文件。

    两种形态都是**可 seek 的普通文件**，所以 ``-movflags +faststart`` 的 moov 回写照旧成立，
    产物字节与落盘模式逐字节相同。读回前必须 ``seek(0)``：ffmpeg 写完时偏移停在末尾。
    """
    from worker.infra.ephemeral import ephemeral_file, memfd_available, warn_platform_fallback, zero_disk_enabled

    if zero_disk_enabled():
        if memfd_available():
            with ephemeral_file(suffix) as handle:
                yield Path(handle.path), handle
            return
        warn_platform_fallback()
    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
        path = Path(tmp.name)
    try:
        yield path, None
    finally:
        path.unlink(missing_ok=True)


def encode_frames_to_mp4_bytes(
    frames: list[Any],
    *,
    fps: int = 16,
    crf: int = 18,
    ffmpeg_exe: str | None = None,
) -> bytes:
    """将 RGB 帧序列封装为兼容浏览器 ``<video>`` 的标准 MP4（libx264 / yuv420p / +faststart）。"""
    if not frames:
        raise RequestError("视频解码帧序列为空，无法封装 MP4")
    exe = ffmpeg_exe or _resolve_ffmpeg_exe()

    # 统一取首帧宽高与 RGB 字节流（兼容 PIL.Image 与 numpy ndarray）
    first = frames[0]
    if hasattr(first, "convert") and hasattr(first, "size"):
        width, height = int(first.size[0]), int(first.size[1])
        raw_iter = (frame.convert("RGB").tobytes() for frame in frames)
    elif hasattr(first, "shape") and hasattr(first, "tobytes"):
        height, width = int(first.shape[0]), int(first.shape[1])
        raw_iter = (bytes(frame.astype("uint8").tobytes()) for frame in frames)
    else:
        raise RequestError("不支持的帧对象类型，需要 PIL.Image 或 uint8 RGB ndarray")

    with _sink_path(".mp4") as (out_path, sink):
        cmd = [
            exe,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "-s",
            f"{width}x{height}",
            "-r",
            str(int(fps)),
            "-i",
            "-",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-crf",
            str(int(crf)),
            "-movflags",
            "+faststart",
            # fd 路径已存在：显式声明输出容器并强制覆盖，否则 ffmpeg 会停下来问「覆盖吗」。
            "-f",
            "mp4",
            str(out_path),
        ]
        write_error: BrokenPipeError | None = None
        # 不能用 communicate() 喂 stdin：ffmpeg 若在中途退出（尺寸不是偶数、编码器报错），
        # 它自己会关闭 stdin，communicate() 随后的 flush 直接抛 "flush of closed file"，
        # 把 ffmpeg 真正的报错吞掉（真机 465s 后失败就是这么来的）。
        with tempfile.TemporaryFile() as stderr_file:
            # fd 必须原号带进子进程：/proc/self/fd/N 里的 N 在子进程里才是同一个数。
            proc = subprocess.Popen(
                cmd,
                stdin=subprocess.PIPE,
                stdout=subprocess.DEVNULL,
                stderr=stderr_file,
                pass_fds=(sink.fd,) if sink is not None else (),
            )
            assert proc.stdin is not None
            try:
                for chunk in raw_iter:
                    proc.stdin.write(chunk)
            except BrokenPipeError as exc:
                write_error = exc
            finally:
                try:
                    proc.stdin.close()
                except BrokenPipeError:
                    pass
            try:
                proc.wait(timeout=300)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
                raise LoadError("MP4 封装超时（ffmpeg 300s 未结束）") from None
            stderr_file.seek(0)
            stderr_text = stderr_file.read().decode("utf-8", errors="replace")
        if proc.returncode != 0:
            raise LoadError(
                f"MP4 封装失败（ffmpeg exit {proc.returncode}）：{stderr_text[-800:] or '(stderr 为空)'}"
            )
        if write_error is not None:
            raise LoadError(f"MP4 封装写入中断：{write_error}") from write_error
        size = sink.size if sink is not None else out_path.stat().st_size
        if size == 0:
            raise LoadError(f"MP4 封装未产出文件：{out_path}")
        return sink.read_bytes() if sink is not None else out_path.read_bytes()


def encode_frames_and_audio_to_mp4_bytes(
    frames: list[Any],
    audio: Any,
    *,
    fps: int = 24,
    sample_rate: int = 32000,
    crf: int = 18,
    ffmpeg_exe: str | None = None,
) -> bytes:
    """封装 H3 的帧序列与 32 kHz 音频为单个浏览器兼容 MP4。

    MiniMax-H3 的模块化管线把视频与音频作为两个输出返回。视频 Worker 的契约只有
    一个 ``video_bytes`` 载荷，因此先写一个短生命周期 WAV，再由 ffmpeg 将两路输入
    复用进 H.264/AAC 容器。音频可以是 torch/NumPy 的 ``(1, 2, samples)``、
    ``(2, samples)`` 或等价的 Python 序列。
    """
    if not frames:
        raise RequestError("视频解码帧序列为空，无法封装 MP4")
    exe = ffmpeg_exe or _resolve_ffmpeg_exe()
    first = frames[0]
    if hasattr(first, "convert") and hasattr(first, "size"):
        width, height = int(first.size[0]), int(first.size[1])
        raw_iter = (frame.convert("RGB").tobytes() for frame in frames)
    elif hasattr(first, "shape") and hasattr(first, "tobytes"):
        height, width = int(first.shape[0]), int(first.shape[1])
        raw_iter = (bytes(frame.astype("uint8").tobytes()) for frame in frames)
    else:
        raise RequestError("不支持的帧对象类型，需要 PIL.Image 或 uint8 RGB ndarray")

    try:
        import numpy as np

        samples = audio.detach().float().cpu().numpy() if hasattr(audio, "detach") else np.asarray(audio)
        samples = np.asarray(samples, dtype=np.float32)
        if samples.ndim == 3 and samples.shape[0] == 1:
            samples = samples[0]
        if samples.ndim == 1:
            samples = samples[None, :]
        if samples.ndim != 2:
            raise ValueError(f"H3 音频形状无效：{tuple(samples.shape)}")
        if samples.shape[0] > 2:
            samples = samples[:2]
        if samples.shape[0] == 1:
            samples = np.repeat(samples, 2, axis=0)
        pcm = (np.clip(samples.T, -1.0, 1.0) * 32767.0).astype(np.int16).tobytes()
    except ImportError as exc:
        raise LoadError("H3 音频封装需要 numpy") from exc

    with _sink_path(".wav") as (audio_path, audio_sink):
        with wave.open(str(audio_path), "wb") as wav:
            wav.setnchannels(2)
            wav.setsampwidth(2)
            wav.setframerate(int(sample_rate))
            wav.writeframes(pcm)
        with _sink_path(".mp4") as (out_path, sink):
            cmd = [
                exe,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "rawvideo",
                "-pix_fmt",
                "rgb24",
                "-s",
                f"{width}x{height}",
                "-r",
                str(int(fps)),
                "-i",
                "-",
                # WAV 输入按内容探测会退到 44 字节的兜底解析；显式声明格式最稳，
                # 而且 memfd 路径没有 .wav 后缀可供 ffmpeg 猜。
                "-f",
                "wav",
                "-i",
                str(audio_path),
                "-map",
                "0:v:0",
                "-map",
                "1:a:0",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-crf",
                str(int(crf)),
                "-c:a",
                "aac",
                "-b:a",
                "192k",
                "-shortest",
                "-movflags",
                "+faststart",
                # fd 路径已存在：显式声明输出容器并强制覆盖，否则 ffmpeg 会停下来问「覆盖吗」。
                "-f",
                "mp4",
                str(out_path),
            ]
            with tempfile.TemporaryFile() as stderr_file:
                # 输入 WAV 走文件路径（ffmpeg 按后缀探测），输出 MP4 走 fd：两者都要继承。
                inherited = tuple(
                    fd
                    for fd in (
                        audio_sink.fd if audio_sink else None,
                        sink.fd if sink else None,
                    )
                    if fd is not None
                )
                proc = subprocess.Popen(
                    cmd,
                    stdin=subprocess.PIPE,
                    stdout=subprocess.DEVNULL,
                    stderr=stderr_file,
                    pass_fds=inherited,
                )
                assert proc.stdin is not None
                write_error: BrokenPipeError | None = None
                try:
                    for chunk in raw_iter:
                        proc.stdin.write(chunk)
                except BrokenPipeError as exc:
                    write_error = exc
                finally:
                    try:
                        proc.stdin.close()
                    except BrokenPipeError:
                        pass
                try:
                    proc.wait(timeout=300)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
                    raise LoadError("MP4 音视频封装超时（ffmpeg 300s 未结束）") from None
                stderr_file.seek(0)
                stderr_text = stderr_file.read().decode("utf-8", errors="replace")
            if proc.returncode != 0:
                raise LoadError(f"MP4 音视频封装失败（ffmpeg exit {proc.returncode}）：{stderr_text[-800:] or '(stderr 为空)'}")
            if write_error is not None:
                raise LoadError(f"MP4 音视频封装写入中断：{write_error}") from write_error
            size = sink.size if sink is not None else out_path.stat().st_size
            if size == 0:
                raise LoadError(f"MP4 音视频封装未产出文件：{out_path}")
            return sink.read_bytes() if sink is not None else out_path.read_bytes()


def _free_torch_cuda() -> None:
    gc.collect()
    try:
        import torch

        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


def _read_cond_bytes(cond_bytes: bytes) -> dict[str, Any]:
    """读取 ``.cond.bin``：历史上可能是 torch.save 的字节流，也可能是裸 safetensors。"""
    try:
        import torch

        payload = torch.load(io.BytesIO(cond_bytes), map_location="cpu", weights_only=True)
    except Exception as exc:
        raise LoadError(f"Conditioning 缓存无法解析：{exc}") from exc
    if not isinstance(payload, dict) or "prompt_embeds" not in payload:
        raise LoadError("Conditioning 缓存缺少 prompt_embeds")
    return payload


def _enable_magcache(
    model: Any,
    stage_accel: VideoAccelPlan,
    *,
    steps: int,
    mag_ratios: tuple[float, ...] | list[float] | None,
    log: Callable[[str], None],
) -> tuple[dict[str, Any], Any]:
    """在单个专家上真正启用 diffusers MagCache。

    关键点：``retention_ratio`` 是"前 N% 步不允许跳"的保护期，动作/NSFW LoRA
    必须锁在 0.2；``mag_ratios`` 是 checkpoint 相关量，未校准时先用 calibrate
    跑一轮并把结果写回资产，避免拿 Flux 的系数硬套 Wan。
    """
    if stage_accel.step_cache != "magcache":
        return {"enabled": False, "mode": stage_accel.step_cache}, None
    enable = getattr(model, "enable_cache", None)
    if not callable(enable):
        log("[wan22:magcache] WARN 当前 diffusers 不支持 Transformer.enable_cache，跳过步缓存")
        return {"enabled": False, "mode": "unsupported"}, None
    try:
        from diffusers.hooks import MagCacheConfig
    except ImportError as exc:
        log(f"[wan22:magcache] WARN diffusers.hooks 缺少 MagCacheConfig：{exc}")
        return {"enabled": False, "mode": "missing_hooks"}, None

    ratios = list(mag_ratios) if mag_ratios is not None else []
    calibrate = not ratios
    config = MagCacheConfig(
        threshold=float(stage_accel.magcache_threshold or 0.06),
        retention_ratio=float(stage_accel.magcache_retention_ratio or 0.2),
        num_inference_steps=int(steps),
        mag_ratios=None if calibrate else ratios,
        calibrate=calibrate,
    )
    enable(config)
    log(
        f"[wan22:magcache] 已启用（{'校准' if calibrate else '复用比例'} / "
        f"retention={config.retention_ratio:.2f} threshold={config.threshold:.3f} steps={steps}）"
    )
    return (
        {
            "enabled": True,
            "mode": "calibrate" if calibrate else "ratios",
            "retentionRatio": config.retention_ratio,
            "threshold": config.threshold,
            "numInferenceSteps": steps,
        },
        config,
    )


def _collect_magcache_calibration(model: Any, config: Any) -> list[float] | None:
    """把校准模式跑出来的 ``calibration_ratios`` 取回，供资产回填。

    diffusers 只把结果 ``print``/``logger.info`` 出来，不会写进 config；这里读
    ``HookRegistry`` 里的 ``MagCacheState``，避免用正则去抓日志。
    """
    if config is None or not getattr(config, "calibrate", False):
        return None
    try:
        from diffusers.hooks import HookRegistry

        # Diffusers MagCache 挂载在 blocks[0] / blocks[-1] 而非根 transformer，必须遍历 submodules。
        seen_managers: set[int] = set()
        for submod in model.modules():
            registry = getattr(submod, "_diffusers_hook", None)
            if registry is None:
                registry = HookRegistry.check_if_exists_or_initialize(submod)
            for hook in registry.hooks.values():
                manager = getattr(hook, "state_manager", None)
                if manager is None or id(manager) in seen_managers:
                    continue
                seen_managers.add(id(manager))
                cache = getattr(manager, "_state_cache", None)
                if not isinstance(cache, dict):
                    continue
                for state in cache.values():
                    ratios = getattr(state, "calibration_ratios", None)
                    if ratios:
                        return [round(float(item), 6) for item in ratios]
    except Exception:
        return None
    return None


def _disable_magcache(model: Any) -> None:
    disable = getattr(model, "disable_cache", None)
    if callable(disable):
        try:
            disable()
        except Exception:
            pass


def _build_piecewise_wan22_sigmas(
    high_steps: int,
    low_steps: int,
    *,
    boundary: float = DEFAULT_BOUNDARY_RATIO,
    flow_shift: float = DEFAULT_FLOW_SHIFT_480P,
    boundary_eps: float = 5e-4,
) -> list[float]:
    """构造严格遵守 ``boundary``（默认 0.9）的分段非均匀 flow-matching ``sigmas``。

    - 在反移位后的均匀时间轴 ``u ∈ (0, 1]`` 上按 ``flow_shift`` 分段采样：
      - 高噪段（``high_steps`` 点）：从 ``u = 1.0`` 均匀走到 ``u(boundary)``，全部严格满足
        ``sigma >= boundary``（起点 ``1.0``，末点贴近 ``boundary`` 上方），最后一步平滑落到低噪起点；
      - 低噪段（``low_steps`` 点）：从 ``u(boundary - boundary_eps)`` 均匀走到 ``0``（不含终端 ``0.0``，
        由 Diffusers 调度器自动追加终端 ``0.0``），全部严格满足 ``0.0 < sigma < boundary``。
    - 配合 ``shift=1.0 / flow_shift=1.0`` 注入调度器，避免调度器再次套用移位导致双重畸变。
    """
    hi = int(high_steps)
    lo = int(low_steps)
    if hi < 1 or lo < 1:
        raise RequestError(f"分段 sigmas 步数必须 >= 1（收到 high={hi}, low={lo}）")
    b = float(boundary)
    if not (0.0 < b < 1.0):
        raise RequestError(f"boundary 必须在 (0, 1) 内（收到 {b}）")
    shift = max(1.0, float(flow_shift))
    eps = max(1e-5, min(float(boundary_eps), b * 0.5))

    def _sigma_from_u(u: float) -> float:
        return (shift * u) / (1.0 + (shift - 1.0) * u)

    def _u_from_sigma(sig: float) -> float:
        return sig / (shift - (shift - 1.0) * sig)

    u_boundary = _u_from_sigma(b)
    low_start = max(1e-4, b - eps)
    u_low_start = _u_from_sigma(low_start)

    high_sigmas: list[float] = []
    for k in range(hi):
        u_k = 1.0 - (float(k) / float(hi)) * (1.0 - u_boundary)
        s_k = 1.0 if k == 0 else _sigma_from_u(u_k)
        # 保证 float32 舍入后依然严格 >= boundary
        if s_k < b:
            s_k = b
        high_sigmas.append(round(s_k, 6))

    low_sigmas: list[float] = []
    for j in range(lo):
        u_j = u_low_start * float(lo - j) / float(lo)
        s_j = low_start if j == 0 else _sigma_from_u(u_j)
        if s_j >= b:
            s_j = low_start
        low_sigmas.append(round(s_j, 6))

    combined = [*high_sigmas, *low_sigmas]
    # 确保严格单调递减
    for idx in range(1, len(combined)):
        if combined[idx] >= combined[idx - 1]:
            combined[idx] = round(max(1e-5, combined[idx - 1] - 1e-4), 6)
    return combined


def _reset_multistep_scheduler_state(scheduler: Any) -> bool:
    """跨越 High→Low 边界时清空 UniPC 等多步调度器历史，防止 CFG/步长跳变引发振铃重影。"""
    touched = False
    if hasattr(scheduler, "lower_order_nums"):
        scheduler.lower_order_nums = 0
        touched = True
    if hasattr(scheduler, "model_outputs") and isinstance(scheduler.model_outputs, list):
        scheduler.model_outputs = [None] * len(scheduler.model_outputs)
        touched = True
    if hasattr(scheduler, "timestep_list") and isinstance(scheduler.timestep_list, list):
        scheduler.timestep_list = [None] * len(scheduler.timestep_list)
        touched = True
    if hasattr(scheduler, "last_sample"):
        scheduler.last_sample = None
        touched = True
    return touched


def _configure_piecewise_wan22_scheduler(
    pipe: Any,
    *,
    sigmas: list[float],
    scheduler_mode: str,
    diffusers_mod: Any,
    log: Callable[[str], None],
) -> tuple[Any, str]:
    """为 WanImageToVideoPipeline 挂载分段非均匀 sigmas 调度器，并返回 (原调度器, 实际模式)。"""
    orig_scheduler = getattr(pipe, "scheduler", None)
    orig_cfg = getattr(orig_scheduler, "config", None)
    num_train_timesteps = int(
        (orig_cfg.get("num_train_timesteps") if isinstance(orig_cfg, dict) else getattr(orig_cfg, "num_train_timesteps", 1000))
        or 1000
    )

    mode = str(scheduler_mode or "euler").strip().lower()
    target_scheduler: Any = None
    actual_mode = mode

    if mode == "euler":
        euler_cls = getattr(diffusers_mod, "FlowMatchEulerDiscreteScheduler", None)
        if euler_cls is not None:
            target_scheduler = euler_cls(
                num_train_timesteps=num_train_timesteps,
                shift=1.0,
                use_dynamic_shifting=False,
            )
            actual_mode = "euler"
        elif orig_scheduler is not None:
            target_scheduler = orig_scheduler
            actual_mode = "unipc_reset"
    else:
        if orig_scheduler is not None and orig_cfg is not None and hasattr(type(orig_scheduler), "from_config"):
            target_scheduler = type(orig_scheduler).from_config(orig_cfg, flow_shift=1.0)
        else:
            target_scheduler = orig_scheduler
        actual_mode = "unipc_reset"

    if target_scheduler is None:
        return orig_scheduler, actual_mode

    raw_set_timesteps = getattr(target_scheduler, "set_timesteps", None)
    if callable(raw_set_timesteps):
        try:
            import numpy as np

            sigma_payload: Any = np.asarray(sigmas, dtype=np.float32)
        except ImportError:
            sigma_payload = list(sigmas)

        def _piecewise_set_timesteps(
            num_inference_steps: int | None = None,
            device: Any = None,
            **kwargs: Any,
        ) -> Any:
            _ = num_inference_steps
            kwargs.pop("sigmas", None)
            kwargs.pop("timesteps", None)
            try:
                return raw_set_timesteps(sigmas=sigma_payload, device=device, **kwargs)
            except TypeError:
                return raw_set_timesteps(len(sigmas), device=device, **kwargs)

        setattr(target_scheduler, "set_timesteps", _piecewise_set_timesteps)

    pipe.scheduler = target_scheduler
    log(
        f"[wan22:piecewise] 已启用分段 sigmas 调度器（mode={actual_mode}, steps={len(sigmas)}, "
        f"sigmas={sigmas[0]:.4f}..{sigmas[-1]:.4f}）"
    )
    return orig_scheduler, actual_mode


def _boundary_ratio_for_steps(scheduler: Any, total_steps: int, high_steps: int) -> float | None:
    """按调度器真实 timesteps 反解 ``boundary_ratio``，让 high 专家恰好跑 high_steps 步。

    pipeline 的判定是 ``t >= boundary_ratio * num_train_timesteps``：第 high_steps 个
    timestep 之后切到低噪。若直接用 0.9 这类配方常数，不同 ``shift`` / 步数下 high
    阶段会多跑或少跑步骤，MagCache 的前 20% 保护也就对不上真实步序。
    """
    try:
        set_timesteps = getattr(scheduler, "set_timesteps", None)
        if not callable(set_timesteps):
            return None
        set_timesteps(int(total_steps), device="cpu")
        timesteps = getattr(scheduler, "timesteps", None)
        num_train = float(getattr(scheduler.config, "num_train_timesteps", 1000) or 1000)
        if timesteps is None or len(timesteps) < 2:
            return None
        boundary_index = max(0, min(int(high_steps), len(timesteps) - 1))
        boundary_t = float(timesteps[boundary_index].item()) if hasattr(timesteps[boundary_index], "item") else float(timesteps[boundary_index])
        if num_train <= 0 or boundary_t <= 0:
            return None
        # 取边界略上方，确保该 timestep 本身仍由 high 专家处理。
        return min(0.999999, boundary_t / num_train)
    except Exception:
        return None


class Wan22VideoBackend:
    """Wan 2.2 I2V A14B 双专家与 Rapid-AllInOne 单主干原生推理后端。"""

    name = "wan22"
    model_ids = ("wan22-i2v-a14b", "wan22-rapid-aio-nsfw")

    def __init__(
        self,
        *,
        cache_root: str | Path | None = None,
        text_encoder_fn: Callable[[list[dict[str, str]], dict[str, Any]], list[bytes]] | None = None,
        expert_runner_fn: Callable[..., dict[str, Any]] | None = None,
        mp4_encoder_fn: Callable[..., bytes] | None = None,
    ) -> None:
        self.cache_root = Path(cache_root) if cache_root is not None else _video_cache_root()
        self.cond_cache = ConditioningCache(self.cache_root / "conditioning")
        self._text_encoder_fn = text_encoder_fn
        self._expert_runner_fn = expert_runner_fn
        self._mp4_encoder_fn = mp4_encoder_fn or encode_frames_to_mp4_bytes
        self._active_handles: list[Any] = []
        self._expert_cache: dict[tuple[str, ...], dict[str, Any]] = {}

    def _merge_assets(self, override: dict[str, Any] | None) -> dict[str, Any]:
        if not isinstance(override, dict):
            return dict(DEFAULT_WAN22_ASSETS)
        merged = dict(DEFAULT_WAN22_ASSETS)
        merged.update(override)
        return merged

    def _encode_prompts_umt5(
        self,
        missing: list[dict[str, str]],
        assets: dict[str, Any],
        *,
        prefer_safetensors: bool = False,
        log: Callable[[str], None] = print,
    ) -> list[bytes]:
        """按需加载 UMT5-XXL 一次性编码全部未命中 Prompt，随后立即彻底卸载释放显存。"""
        if self._text_encoder_fn is not None:
            return self._text_encoder_fn(missing, assets)

        try:
            import torch
            from transformers import AutoTokenizer, UMT5Config, UMT5EncoderModel
        except ImportError as exc:
            raise LoadError(f"UMT5 预编码缺少 torch/transformers 依赖：{exc}") from exc

        te_cfg = assets.get("textEncoder") or {}
        tok_repo = str(te_cfg.get("tokenizerRepo") or assets.get("diffusersRepo") or "Wan-AI/Wan2.2-I2V-A14B-Diffusers")
        st_repo = str(te_cfg.get("safetensorsRepo") or "")
        st_subfolder = str(te_cfg.get("safetensorsSubfolder") or te_cfg.get("configSubfolder") or "text_encoder")
        gguf_repo = str(te_cfg.get("repo") or "")
        gguf_file = str(te_cfg.get("file") or "")
        config_subfolder = str(te_cfg.get("configSubfolder") or "text_encoder")
        use_safetensors = bool(prefer_safetensors and st_repo)
        log(
            f"[wan22:preencode] 加载 UMT5-XXL（{'BF16 safetensors' if use_safetensors else 'GGUF'}）"
            f"批量预编码 {len(missing)} 条 Prompt…"
        )

        tokenizer = AutoTokenizer.from_pretrained(tok_repo, subfolder="tokenizer")
        encoder = None
        try:
            if use_safetensors:
                encoder = UMT5EncoderModel.from_pretrained(
                    st_repo,
                    subfolder=st_subfolder,
                    torch_dtype=torch.bfloat16,
                    low_cpu_mem_usage=True,
                )
            elif gguf_repo and gguf_file:
                gguf_path = download_file_chunked(
                    _hf_resolve_url(gguf_repo, gguf_file),
                    self.cache_root / "models" / Path(gguf_file).name,
                    sha256=te_cfg.get("sha256"),
                    log=log,
                )
                try:
                    # transformers 5.x 的 ``gguf_file=`` 会同时套用 ``subfolder`` 去找该文件，
                    # 所以本地 GGUF 必须配"已解析好的 config 对象"，不能再用 subfolder 指向它。
                    config = UMT5Config.from_pretrained(tok_repo, subfolder=config_subfolder)
                    encoder = UMT5EncoderModel.from_pretrained(
                        tok_repo,
                        gguf_file=str(gguf_path),
                        config=config,
                        torch_dtype=torch.bfloat16,
                        low_cpu_mem_usage=True,
                    )
                except (OSError, TypeError, ValueError) as exc:
                    raise LoadError(
                        f"UMT5 GGUF 加载失败（{gguf_repo}/{gguf_file}）：{exc}"
                    ) from exc
            else:
                encoder = UMT5EncoderModel.from_pretrained(
                    tok_repo,
                    subfolder=config_subfolder,
                    torch_dtype=torch.bfloat16,
                )
            device = "cuda" if torch.cuda.is_available() else "cpu"
            encoder.to(device)
            encoder.eval()

            encoded_blobs: list[bytes] = []
            with torch.no_grad():
                for item in missing:
                    pos_emb = _encode_single_t5_embed(
                        tokenizer,
                        encoder,
                        item["prompt"],
                        device=device,
                        dtype=torch.bfloat16,
                    )
                    neg_text = item.get("negative_prompt") or ""
                    neg_emb = _encode_single_t5_embed(
                        tokenizer,
                        encoder,
                        neg_text,
                        device=device,
                        dtype=torch.bfloat16,
                    )
                    buf = io.BytesIO()
                    torch.save({"prompt_embeds": pos_emb, "negative_prompt_embeds": neg_emb}, buf)
                    encoded_blobs.append(buf.getvalue())
            return encoded_blobs
        finally:
            if encoder is not None:
                del encoder
            del tokenizer
            _free_torch_cuda()
            log("[wan22:preencode] UMT5-XXL 已彻底卸载，显存已释放")

    def preencode_batch(
        self,
        prompts: list[dict[str, str]],
        *,
        negative_prompt: str = "",
        privacy_mode: bool = False,
        has_nsfw_lora: bool = False,
        model_id: str = "wan22-i2v-a14b",
        assets: dict[str, Any] | None = None,
        prefer_safetensors: bool = False,
        log: Callable[[str], None] = print,
    ) -> list[Path]:
        """查 ``ConditioningCache``；全命中则 0 显存 0 耗时，未命中则单次加载 UMT5 批量落盘。"""
        _ = (privacy_mode, has_nsfw_lora)  # Wan 2.2 始终本地离线 UMT5 编码
        merged_assets = self._merge_assets(assets)
        normalized: list[tuple[str, dict[str, str]]] = []
        missing_keys: list[str] = []
        missing_items: list[dict[str, str]] = []
        seen_missing: set[str] = set()

        for entry in prompts:
            p_text = str(entry.get("prompt") or "").strip()
            n_text = str(entry.get("negative_prompt") or negative_prompt or "").strip()
            key = ConditioningCache.key_for(
                model_id=model_id,
                prompt=p_text,
                negative_prompt=n_text,
                offline=True,
            )
            item = {"prompt": p_text, "negative_prompt": n_text}
            normalized.append((key, item))
            if not self.cond_cache.has(key) and key not in seen_missing:
                seen_missing.add(key)
                missing_keys.append(key)
                missing_items.append(item)

        if missing_items:
            blobs = self._encode_prompts_umt5(
                missing_items,
                merged_assets,
                prefer_safetensors=prefer_safetensors,
                log=log,
            )
            if len(blobs) != len(missing_keys):
                raise LoadError("UMT5 批量预编码返回数量与待编码 Prompt 不一致")
            for key, raw in zip(missing_keys, blobs, strict=True):
                self.cond_cache.put_bytes(key, raw)

        return [self.cond_cache.path_for(key) for key, _ in normalized]

    def _build_stage_accel_plan(
        self,
        phase: Wan22ExpertPhase,
        *,
        negative_prompt: str,
        has_action_or_nsfw_lora: bool,
        capabilities: dict[str, Any],
        weight_format: str = "gguf",
        offload_mode: str = "group",
        assets: dict[str, Any] | None = None,
        width: int = 832,
        height: int = 480,
        attention: str = "auto",
        use_magcache: bool = True,
    ) -> VideoAccelPlan:
        ratios_map = (assets or {}).get("magcacheRatios")
        stage_ratio_key = "highNoise" if phase.stage == "high_noise" else "lowNoise"
        mag_ratios = ratios_map.get(stage_ratio_key) if isinstance(ratios_map, dict) else None
        vram_mb = capabilities.get("vram_mb") if isinstance(capabilities, dict) else None
        # AutoencoderKLWan 自带时间维 4 帧缓存；24GB 卡在 ≤480p 且单专家已 offload 时无需空间 tiling，
        # 避免重叠块把 3D 卷积耗时放大 4-5 倍（~25s -> ~4-5s）。
        need_vae_tiling = (int(width) * int(height) > 480 * 864) or (
            vram_mb is not None and int(vram_mb) < 20_000
        )
        enable_magcache = bool(phase.magcache_enabled and use_magcache)
        spec: dict[str, Any] = {
            "quantization": "none" if weight_format in ("fp8", "diffusers") else "auto",
            "attention": attention,
            "stepCache": "magcache" if enable_magcache else "none",
            "distilled": phase.use_distill_lora,
            "steps": phase.steps,
            "cfg": phase.cfg,
            "negativePrompt": negative_prompt,
            "hasActionLora": has_action_or_nsfw_lora,
            "family": "wan",
            "vaeTiling": need_vae_tiling,
            "vaeSlicing": True,
            "t5CpuOffload": True,
            "cpuOffload": offload_mode in ("model", "auto"),
        }
        if weight_format == "gguf":
            spec["ggufFile"] = "wan22.gguf"
        if isinstance(mag_ratios, (list, tuple)) and mag_ratios:
            spec["magRatios"] = list(mag_ratios)
        return resolve_video_plan(spec, capabilities=capabilities)

    def _run_native_diffusers_wan22(
        self,
        *,
        job: Any,
        task: dict[str, Any],
        video_cfg: dict[str, Any],
        assets: dict[str, Any],
        split_plan: Wan22SplitPhasePlan,
        high_accel: VideoAccelPlan,
        low_accel: VideoAccelPlan,
        cond_bytes: bytes,
        progress_cb: ProgressCallback | None,
        cancel_check: CancelCheck | None,
        log: Callable[[str], None],
    ) -> dict[str, Any]:
        """真实 GPU 推理路径（零 ComfyUI）：diffusers WanImageToVideoPipeline + GGUF + RuntimeLoraHook。"""
        try:
            import diffusers as diffusers_mod
            import torch
            from diffusers import GGUFQuantizationConfig, WanImageToVideoPipeline, WanTransformer3DModel
            from PIL import Image
        except ImportError as exc:
            raise LoadError(f"Wan 2.2 原生推理缺少 diffusers/torch/PIL 依赖：{exc}") from exc

        flags = _resolve_wan22_runtime_flags(video_cfg, assets)
        cond_payload = _read_cond_bytes(cond_bytes)
        prompt_embeds = cond_payload["prompt_embeds"]
        negative_embeds = cond_payload.get("negative_prompt_embeds")

        width = int(video_cfg["width"])
        height = int(video_cfg["height"])
        num_frames = int(video_cfg["num_frames"])
        seed = int(task["seed"])
        diffusers_repo = str(assets.get("diffusersRepo") or "Wan-AI/Wan2.2-I2V-A14B-Diffusers")

        first_frame = None
        last_frame = None
        if isinstance(job.reference, dict) and job.reference.get("image_bytes"):
            with Image.open(io.BytesIO(job.reference["image_bytes"])) as img:
                first_frame = img.convert("RGB").resize((width, height), Image.Resampling.LANCZOS)
        if isinstance(job.reference, dict) and job.reference.get("last_image_bytes"):
            with Image.open(io.BytesIO(job.reference["last_image_bytes"])) as img:
                last_frame = img.convert("RGB").resize((width, height), Image.Resampling.LANCZOS)

        raw_checkpoints = video_cfg.get("checkpoints")
        custom_checkpoints: dict[str, dict[str, Any]] = (
            raw_checkpoints if isinstance(raw_checkpoints, dict) else {}
        )
        custom_backbone_url = str(video_cfg.get("custom_backbone_url") or "").strip()
        if (
            custom_backbone_url
            and not _checkpoint_cache_id(custom_checkpoints.get("high_noise"))
            and not _checkpoint_cache_id(custom_checkpoints.get("low_noise"))
        ):
            raise RequestError(
                "Wan 2.2 双专家模式需要分别提供 high_noise 与 low_noise 底模；单文件自定义底模请使用 Rapid-AllInOne 路线"
            )

        def _load_safetensors_transformer(
            local_path: Path,
            *,
            expert_key: str,
            subfolder: str,
        ) -> Any:
            log(
                f"[wan22:{expert_key}] 加载 Safetensors 权重：{opaque(local_path.name)}"
                f"（scaled_mm={flags['use_scaled_mm']} layerwise={flags['use_fp8_layerwise']}）"
            )
            if flags["use_scaled_mm"] and local_path.is_file():
                try:
                    fast_model = _try_load_fp8_scaled_mm_model(
                        local_path,
                        diffusers_repo=diffusers_repo,
                        compute_dtype=torch.bfloat16,
                        log=log,
                    )
                except Exception as exc:
                    log(f"[wan22:{expert_key}] WARN 原生 _scaled_mm FP8 加载回退至标准单文件加载：{exc}")
                    fast_model = None
                if fast_model is not None:
                    return fast_model
            state_dict = _load_fp8_scaled_state_dict(local_path, compute_dtype=torch.bfloat16)
            model = WanTransformer3DModel.from_single_file(
                cast(Any, state_dict),
                torch_dtype=torch.bfloat16,
                config=diffusers_repo,
                subfolder=subfolder,
                low_cpu_mem_usage=True,
            )
            del state_dict
            gc.collect()
            if flags["use_fp8_layerwise"]:
                enable_lw = getattr(model, "enable_layerwise_casting", None)
                fp8_dtype = getattr(torch, "float8_e4m3fn", None)
                if callable(enable_lw) and fp8_dtype is not None:
                    enable_lw(
                        storage_dtype=fp8_dtype,
                        compute_dtype=torch.bfloat16,
                        skip_modules_pattern=(
                            "pos_embed",
                            "patch_embed",
                            "norm",
                            "^proj_in$",
                            "^proj_out$",
                            "time_embedder",
                            "scale_shift_table",
                        ),
                        non_blocking=True,
                    )
                    log(f"[wan22:{expert_key}] FP8 layerwise casting 已启用（float8_e4m3fn -> bfloat16）")
            return model

        def _load_expert_transformer(expert_key: str, *, weight_format: str) -> Any:
            cfg = assets.get(expert_key) or {}
            subfolder = "transformer_2" if expert_key == "lowNoiseTransformer" else "transformer"
            stage_key = "low_noise" if expert_key == "lowNoiseTransformer" else "high_noise"
            custom_entry = custom_checkpoints.get(stage_key)
            if isinstance(custom_entry, dict) and _checkpoint_cache_id(custom_entry):
                local_path = resolve_custom_checkpoint_path(custom_entry, cache_dir=self.cache_root, log=log)
                log(f"[wan22:{expert_key}] 命中自定义同架构底模覆盖：{opaque(local_path.name)}")
                if local_path.name.lower().endswith(".gguf"):
                    return WanTransformer3DModel.from_single_file(
                        str(local_path),
                        quantization_config=GGUFQuantizationConfig(compute_dtype=torch.bfloat16),
                        torch_dtype=torch.bfloat16,
                        config=diffusers_repo,
                        subfolder=subfolder,
                    )
                return _load_safetensors_transformer(local_path, expert_key=expert_key, subfolder=subfolder)

            if weight_format == "diffusers":
                log(f"[wan22:{expert_key}] 加载官方 Diffusers BF16 权重：{diffusers_repo}/{subfolder}")
                return WanTransformer3DModel.from_pretrained(
                    diffusers_repo,
                    subfolder=subfolder,
                    torch_dtype=torch.bfloat16,
                    low_cpu_mem_usage=True,
                )
            use_fp8 = (
                weight_format == "fp8"
                and bool(cfg.get("fp8FallbackRepo"))
                and bool(cfg.get("fp8FallbackFile"))
            )
            if use_fp8:
                repo = str(cfg["fp8FallbackRepo"])
                filename = str(cfg["fp8FallbackFile"])
                local_path = download_file_chunked(
                    _hf_resolve_url(repo, filename),
                    self.cache_root / "models" / Path(filename).name,
                    sha256=cfg.get("fp8Sha256"),
                    log=log,
                )
                return _load_safetensors_transformer(local_path, expert_key=expert_key, subfolder=subfolder)

            repo = str(cfg.get("repo") or "")
            filename = str(cfg.get("file") or "")
            local_path = download_file_chunked(
                _hf_resolve_url(repo, filename),
                self.cache_root / "models" / Path(filename).name,
                sha256=cfg.get("sha256"),
                log=log,
            )
            return WanTransformer3DModel.from_single_file(
                str(local_path),
                quantization_config=GGUFQuantizationConfig(compute_dtype=torch.bfloat16),
                torch_dtype=torch.bfloat16,
                config=diffusers_repo,
                subfolder=subfolder,
            )

        def _attach_phase_loras(model: Any, phase: Wan22ExpertPhase, distill_key: str) -> list[Any]:
            maps: list[dict[str, list[LoraAdapterSpec]]] = []
            if phase.use_distill_lora:
                distill_cfg = (assets.get("distillLoras") or {}).get(distill_key)
                if isinstance(distill_cfg, dict) and distill_cfg.get("repo") and distill_cfg.get("file"):
                    d_path = resolve_lora_path(distill_cfg, cache_dir=self.cache_root, log=log)
                    maps.append(
                        load_lora_adapters_from_safetensors(
                            d_path,
                            name=f"distill_{distill_key}",
                            scale=float(distill_cfg.get("scale", 1.0)),
                        )
                    )
            for lora_entry in phase.user_loras:
                l_path = resolve_lora_path(lora_entry, cache_dir=self.cache_root, log=log)
                maps.append(
                    load_lora_adapters_from_safetensors(
                        l_path,
                        name=str(lora_entry.get("name") or l_path.stem),
                        scale=float(lora_entry.get("scale", 1.0)),
                    )
                )
            if not maps:
                return []
            merged = _merge_layer_adapters(*maps)
            handles = attach_runtime_lora_hooks(model, merged)
            if merged and not handles:
                log(f"[wan22:{distill_key}] WARN LoRA 解析出 {len(merged)} 层但未匹配到模型模块（0 hooks）")
            else:
                log(f"[wan22:{distill_key}] 已动态挂载 {len(handles)} 个 RuntimeLoraHook（覆盖 {len(merged)} 层）")
            return handles

        total_steps = split_plan.high_noise.steps + split_plan.low_noise.steps
        req_quant = str(video_cfg.get("quantization") or assets.get("quantFormat") or "auto").strip().lower()
        if req_quant in ("bf16", "diffusers", "official"):
            weight_format = "diffusers"
        else:
            weight_format = "gguf" if high_accel.quantization == "gguf" else "fp8"
        raw_offload = str(video_cfg.get("offload") or assets.get("offload") or "auto").strip().lower()
        if raw_offload not in OFFLOAD_MODES:
            raise RequestError(f"不支持的 video.offload：{raw_offload!r}（支持 {', '.join(OFFLOAD_MODES)}）")
        offload_mode = ("model" if weight_format in ("fp8", "diffusers") else "group") if raw_offload == "auto" else raw_offload
        group_blocks = int(
            video_cfg.get("group_blocks")
            or assets.get("groupBlocks")
            or DEFAULT_GROUP_BLOCKS
        )

        hi_cfg = assets.get("highNoiseTransformer") or {}
        lo_cfg = assets.get("lowNoiseTransformer") or {}
        custom_hi_id = _checkpoint_cache_id(custom_checkpoints.get("high_noise"))
        custom_lo_id = _checkpoint_cache_id(custom_checkpoints.get("low_noise"))
        if weight_format == "diffusers":
            hi_id = custom_hi_id or f"{diffusers_repo}/transformer"
            lo_id = custom_lo_id or f"{diffusers_repo}/transformer_2"
        elif weight_format == "fp8":
            hi_id = custom_hi_id or f"{hi_cfg.get('fp8FallbackRepo')}/{hi_cfg.get('fp8FallbackFile')}"
            lo_id = custom_lo_id or f"{lo_cfg.get('fp8FallbackRepo')}/{lo_cfg.get('fp8FallbackFile')}"
        else:
            hi_id = custom_hi_id or f"{hi_cfg.get('repo')}/{hi_cfg.get('file')}"
            lo_id = custom_lo_id or f"{lo_cfg.get('repo')}/{lo_cfg.get('file')}"
        cache_key = (
            diffusers_repo,
            weight_format,
            offload_mode,
            hi_id,
            lo_id,
            f"scaled_mm={flags['use_scaled_mm']}",
            f"layerwise={flags['use_fp8_layerwise']}",
        )
        cacheable = offload_mode in ("model", "group")
        experts_cache_hit = cacheable and cache_key in self._expert_cache

        pipe = None
        high_transformer = None
        low_transformer = None
        vae_dtype_str = "float32"
        boundary_ratio = float(
            video_cfg.get("boundary_ratio") or assets.get("boundaryRatio") or DEFAULT_BOUNDARY_RATIO
        )
        t_load = time.time()
        load_seconds = 0.0
        run_ok = False
        try:
            if cancel_check and cancel_check():
                raise RequestError("视频生成已取消")
            if progress_cb:
                progress_cb(0, total_steps, "high_noise")

            # 两个专家必须同时在管线里：WanImageToVideoPipeline 用 boundary_ratio 在同一条
            # 时间轴上切换 transformer / transformer_2，采样状态（latents 与 sigma）只推进一次。
            if experts_cache_hit:
                cached_entry = self._expert_cache[cache_key]
                pipe = cached_entry["pipe"]
                high_transformer = cached_entry["high_transformer"]
                low_transformer = cached_entry["low_transformer"]
                vae_dtype_str = str(cached_entry.get("vae_dtype") or "float32")
                log(f"[wan22] 命中常驻内存专家缓存（{weight_format} / {offload_mode}），跳过磁盘重载")
            else:
                if self._expert_cache:
                    self._evict_expert_cache()
                high_transformer = _load_expert_transformer("highNoiseTransformer", weight_format=weight_format)
                low_transformer = _load_expert_transformer("lowNoiseTransformer", weight_format=weight_format)
                if offload_mode == "group":
                    for name, expert in (("high_noise", high_transformer), ("low_noise", low_transformer)):
                        enable_group_offload = getattr(expert, "enable_group_offload", None)
                        if callable(enable_group_offload):
                            enable_group_offload(
                                onload_device=torch.device("cuda"),
                                offload_device=torch.device("cpu"),
                                offload_type="block_level",
                                num_blocks_per_group=max(1, group_blocks),
                                non_blocking=True,
                                use_stream=True,
                            )
                            log(f"[wan22:{name}] 分组 offload 已启用（{group_blocks} blocks/group）")

                vae_cls = getattr(diffusers_mod, "AutoencoderKLWan", None)
                vae_cfg = assets.get("vae") or {}
                vae_repo = str(vae_cfg.get("repo") or diffusers_repo)
                vae_subfolder = str(vae_cfg.get("subfolder") or "vae")
                vae_kwargs: dict[str, Any] = {}
                if vae_cls is not None and hasattr(vae_cls, "from_pretrained"):
                    vae_kwargs["vae"] = vae_cls.from_pretrained(
                        vae_repo,
                        subfolder=vae_subfolder,
                        torch_dtype=torch.float32,
                    )
                    vae_dtype_str = "float32"
                    log(f"[wan22] 已按官方配方独立以 torch.float32 加载 AutoencoderKLWan（{vae_repo}/{vae_subfolder}）")
                else:
                    vae_dtype_str = "bfloat16"

                pipe = WanImageToVideoPipeline.from_pretrained(
                    diffusers_repo,
                    transformer=high_transformer,
                    transformer_2=low_transformer,
                    text_encoder=None,
                    torch_dtype=torch.bfloat16,
                    **vae_kwargs,
                )
                if cacheable:
                    self._expert_cache[cache_key] = {
                        "pipe": pipe,
                        "high_transformer": high_transformer,
                        "low_transformer": low_transformer,
                        "vae_dtype": vae_dtype_str,
                    }
            load_seconds = round(time.time() - t_load, 3)

            # 确认 480p 下 scheduler 的 flow_shift = 5.0（对齐 Wan 2.2 I2V 官方配置）
            flow_shift: float | None = None
            scheduler = getattr(pipe, "scheduler", None)
            sched_cfg = getattr(scheduler, "config", None)
            if scheduler is not None and sched_cfg is not None:
                has_flow_shift = hasattr(sched_cfg, "flow_shift") or (
                    isinstance(sched_cfg, dict) and "flow_shift" in sched_cfg
                )
                if has_flow_shift:
                    cur_shift = (
                        sched_cfg.get("flow_shift")
                        if isinstance(sched_cfg, dict)
                        else getattr(sched_cfg, "flow_shift", None)
                    )
                    target_shift = DEFAULT_FLOW_SHIFT_480P if (width * height <= 480 * 864) else cur_shift
                    if target_shift is not None and cur_shift != target_shift and hasattr(type(scheduler), "from_config"):
                        pipe.scheduler = type(scheduler).from_config(sched_cfg, flow_shift=float(target_shift))
                        flow_shift = float(target_shift)
                        log(f"[wan22] 480p 调度器 flow_shift 已从 {cur_shift} 校准为 {flow_shift}")
                    elif cur_shift is not None:
                        flow_shift = float(cur_shift)
                        log(f"[wan22] 确认调度器 flow_shift={flow_shift}")

            high_magcache, high_magcache_config = _enable_magcache(
                high_transformer,
                high_accel,
                steps=split_plan.high_noise.steps,
                mag_ratios=high_accel.magcache_ratios,
                log=log,
            )
            high_handles = _attach_phase_loras(high_transformer, split_plan.high_noise, "highNoise")
            self._active_handles = high_handles
            orig_scheduler: Any = None
            piecewise_report: dict[str, Any] = {"enabled": False}
            try:
                low_magcache, low_magcache_config = _enable_magcache(
                    low_transformer,
                    low_accel,
                    steps=split_plan.low_noise.steps,
                    mag_ratios=low_accel.magcache_ratios,
                    log=log,
                )
                low_handles = _attach_phase_loras(low_transformer, split_plan.low_noise, "lowNoise")
                self._active_handles = [*high_handles, *low_handles]

                if offload_mode == "model":
                    apply_video_runtime_opts(pipe, high_accel, offload=True, log=log)
                    log("[wan22] 单专家整模型 CPU/GPU 轮换已启用（enable_model_cpu_offload）")
                elif offload_mode == "sequential":
                    apply_video_runtime_opts(pipe, high_accel, offload=False, log=log)
                    pipe.to("cuda")
                    pipe.enable_sequential_cpu_offload()
                    log("[wan22] 已切换到 sequential CPU offload（低显存排障模式）")
                else:
                    # group / none 模式由专家各自接管或诊断直通，整管需显式上卡。
                    apply_video_runtime_opts(pipe, high_accel, offload=False, log=log)
                    pipe.to("cuda")

                high_step_count = max(1, int(split_plan.high_noise.steps))
                low_step_count = max(1, int(split_plan.low_noise.steps))
                # 严格保持 Wan 2.2 I2V 官方 boundary_ratio = 0.9（不按步数反解覆盖）
                setattr(pipe.config, "boundary_ratio", boundary_ratio)
                reset_multistep_on_boundary = False
                if flags["piecewise_sigmas"] and split_plan.mode == "balanced":
                    eff_shift = float(flow_shift if flow_shift is not None else DEFAULT_FLOW_SHIFT_480P)
                    piecewise_sigmas = _build_piecewise_wan22_sigmas(
                        high_step_count,
                        low_step_count,
                        boundary=boundary_ratio,
                        flow_shift=eff_shift,
                    )
                    orig_scheduler, actual_pw_sched = _configure_piecewise_wan22_scheduler(
                        pipe,
                        sigmas=piecewise_sigmas,
                        scheduler_mode=str(flags["piecewise_scheduler"]),
                        diffusers_mod=diffusers_mod,
                        log=log,
                    )
                    reset_multistep_on_boundary = actual_pw_sched == "unipc_reset"
                    piecewise_report = {
                        "enabled": True,
                        "scheduler": actual_pw_sched,
                        "highSteps": high_step_count,
                        "lowSteps": low_step_count,
                        "boundary": boundary_ratio,
                        "flowShift": eff_shift,
                        "sigmas": piecewise_sigmas,
                    }
                generator = torch.Generator(device="cpu").manual_seed(seed)

                # CpuOffload 仅在组件首次搬上卡时自动 send_to_device(args/kwargs)；同专家第 2 步起
                # 参数已在 GPU 上会跳过搬运，而 WanTimeTextImageEmbedding 内部会执行
                # `temb = self.time_embedder(timestep).type_as(encoder_hidden_states)`，
                # 若 prompt_embeds 仍留在 CPU 就会在第 2 步把 temb 拉回 CPU 导致 device 不一致。
                exec_device = getattr(pipe, "_execution_device", None)
                if exec_device is None:
                    cuda_mod = getattr(torch, "cuda", None)
                    has_cuda = bool(cuda_mod is not None and callable(getattr(cuda_mod, "is_available", None)) and cuda_mod.is_available())
                    exec_device = torch.device("cuda" if has_cuda else "cpu")
                if hasattr(prompt_embeds, "to"):
                    prompt_embeds = prompt_embeds.to(exec_device)
                if negative_embeds is not None and hasattr(negative_embeds, "to"):
                    negative_embeds = negative_embeds.to(exec_device)

                def _on_high_step(_pipe: Any, step_idx: int, _ts: Any, cb_kwargs: dict[str, Any]) -> dict[str, Any]:
                    if cancel_check and cancel_check():
                        raise RequestError("视频生成已取消")
                    if progress_cb:
                        progress_cb(step_idx + 1, total_steps, "high_noise")
                    return cb_kwargs

                def _on_low_step(_pipe: Any, step_idx: int, _ts: Any, cb_kwargs: dict[str, Any]) -> dict[str, Any]:
                    if cancel_check and cancel_check():
                        raise RequestError("视频生成已取消")
                    if progress_cb:
                        progress_cb(high_step_count + step_idx + 1, total_steps, "low_noise")
                    return cb_kwargs

                low_cfg_only = bool(flags["low_cfg_skip_uncond"] and split_plan.low_noise.cfg <= 1.05)
                sched_cfg = getattr(getattr(pipe, "scheduler", None), "config", None)
                boundary_ts = float(boundary_ratio) * float(
                    getattr(sched_cfg, "num_train_timesteps", 1000) if sched_cfg is not None else 1000
                )

                def _dispatch_step(_pipe: Any, step_idx: int, _ts: Any, cb_kwargs: dict[str, Any]) -> dict[str, Any]:
                    # pipeline 自己按 boundary 切模型；进入 low_noise 后若 cfg<=1.05 且允许跳 uncond，
                    # 同步关闭 do_classifier_free_guidance，避免 Diffusers 仍空跑一次将被 1.0 抵消的 uncond 前向。
                    is_high = float(_ts) >= boundary_ts if _ts is not None else (step_idx < high_step_count)
                    sched_obj = getattr(_pipe, "scheduler", None)
                    ts_seq = getattr(sched_obj, "timesteps", None)
                    if ts_seq is not None and step_idx + 1 < len(ts_seq):
                        next_ts = float(ts_seq[step_idx + 1])
                        if next_ts < boundary_ts:
                            if low_cfg_only:
                                setattr(_pipe, "_guidance_scale", float(split_plan.low_noise.cfg))
                            if reset_multistep_on_boundary and is_high and sched_obj is not None:
                                _reset_multistep_scheduler_state(sched_obj)
                    if is_high:
                        return _on_high_step(_pipe, step_idx, _ts, cb_kwargs)
                    return _on_low_step(_pipe, max(0, step_idx - high_step_count), _ts, cb_kwargs)

                pipe_kwargs: dict[str, Any] = {
                    "image": first_frame,
                    "prompt_embeds": prompt_embeds,
                    "negative_prompt_embeds": (
                        negative_embeds
                        if split_plan.high_noise.cfg > 1.05 or split_plan.low_noise.nag_enabled
                        else None
                    ),
                    "width": width,
                    "height": height,
                    "num_frames": num_frames,
                    "num_inference_steps": total_steps,
                    "guidance_scale": split_plan.high_noise.cfg,
                    "guidance_scale_2": split_plan.low_noise.cfg,
                    "generator": generator,
                    "output_type": "pil",
                    "callback_on_step_end": _dispatch_step,
                }
                if last_frame is not None:
                    pipe_kwargs["last_image"] = last_frame
                    log(f"[wan22] 已启用首尾帧插值（First-Last Frame：{width}×{height}）")

                out = pipe(**pipe_kwargs)
                frames = list(out.frames[0]) if getattr(out, "frames", None) else []
                magcache_report = {"high_noise": high_magcache, "low_noise": low_magcache}
                calibrated = {
                    "high_noise": _collect_magcache_calibration(high_transformer, high_magcache_config),
                    "low_noise": _collect_magcache_calibration(low_transformer, low_magcache_config),
                }
                run_ok = True
            finally:
                if orig_scheduler is not None and pipe is not None:
                    pipe.scheduler = orig_scheduler
                detach_runtime_lora_hooks(self._active_handles)
                self._active_handles = []
                _disable_magcache(high_transformer)
                _disable_magcache(low_transformer)

            if progress_cb:
                progress_cb(total_steps, total_steps, "vae_decode")
            return {
                "frames": frames,
                "weightFormat": weight_format,
                "expertsCacheHit": experts_cache_hit,
                "hasLastFrame": last_frame is not None,
                "customCheckpoints": {
                    "high_noise": bool(custom_hi_id),
                    "low_noise": bool(custom_lo_id),
                },
                "loadSeconds": load_seconds,
                "magcache": magcache_report,
                "magcacheCalibration": calibrated,
                "boundaryRatio": boundary_ratio,
                "flowShift": flow_shift,
                "vaeDtype": vae_dtype_str,
                "runtimeFlags": flags,
                "piecewiseSigmas": piecewise_report,
                "phaseSteps": {
                    "high_noise": high_step_count,
                    "low_noise": max(0, total_steps - high_step_count),
                },
                "loraHooks": {
                    "high_noise": len(high_handles),
                    "low_noise": len(low_handles),
                },
                "offload": {
                    "mode": offload_mode,
                    **({"blocksPerGroup": group_blocks} if offload_mode == "group" else {}),
                },
            }
        finally:
            if cacheable and run_ok and cache_key in self._expert_cache:
                if offload_mode == "model" and pipe is not None:
                    remove_hooks = getattr(pipe, "remove_all_hooks", None)
                    if callable(remove_hooks):
                        try:
                            remove_hooks()
                        except Exception:
                            pass
                    move_to = getattr(pipe, "to", None)
                    if callable(move_to):
                        try:
                            move_to("cpu")
                        except Exception:
                            pass
                _free_torch_cuda()
            else:
                if cache_key in self._expert_cache:
                    self._expert_cache.pop(cache_key, None)
                if pipe is not None:
                    del pipe
                if high_transformer is not None:
                    del high_transformer
                if low_transformer is not None:
                    del low_transformer
                _free_torch_cuda()

    @staticmethod
    def _detect_gguf_has_img_emb(path: Path) -> bool:
        """快速读取 GGUF 张量头判断是否包含 Wan 2.1 CLIP-Vision ``img_emb`` 投影层。"""
        if not path.is_file() or not path.name.lower().endswith(".gguf"):
            return False
        try:
            import gguf

            reader = gguf.GGUFReader(str(path))
            return any(
                "img_emb" in t.name or "image_proj" in t.name or "condition_embedder.image" in t.name
                for t in reader.tensors
            )
        except Exception:
            return False

    def _run_native_single_transformer_rapid(
        self,
        *,
        job: Any,
        task: dict[str, Any],
        video_cfg: dict[str, Any],
        assets: dict[str, Any],
        cond_bytes: bytes,
        progress_cb: ProgressCallback | None,
        cancel_check: CancelCheck | None,
        log: Callable[[str], None],
    ) -> dict[str, Any]:
        """单主干 4 步 Rapid-AllInOne 推理路径（如 WAN2.2-14B-Rapid-AllInOne-GGUF-NSFW-v10）。"""
        try:
            import torch
            from diffusers import GGUFQuantizationConfig, WanImageToVideoPipeline, WanTransformer3DModel
            from PIL import Image
        except ImportError as exc:
            raise LoadError(f"Wan Rapid 原生推理缺少 diffusers/torch/PIL 依赖：{exc}") from exc

        cond_payload = _read_cond_bytes(cond_bytes)
        prompt_embeds = cond_payload["prompt_embeds"]
        negative_embeds = cond_payload.get("negative_prompt_embeds")

        width = int(video_cfg["width"])
        height = int(video_cfg["height"])
        num_frames = int(video_cfg["num_frames"])
        seed = int(task["seed"])
        mode = str(video_cfg.get("mode") or "fast").strip().lower()
        raw_steps_map = assets.get("rapidStepsByMode")
        steps_map: dict[str, Any] = raw_steps_map if isinstance(raw_steps_map, dict) else {}
        total_steps = int(steps_map.get(mode) or {"fast": 4, "balanced": 6, "quality": 8}.get(mode, 4))
        cfg = float(assets.get("rapidCfg", 1.0))

        first_frame = None
        last_frame = None
        if isinstance(job.reference, dict) and job.reference.get("image_bytes"):
            with Image.open(io.BytesIO(job.reference["image_bytes"])) as img:
                first_frame = img.convert("RGB").resize((width, height), Image.Resampling.LANCZOS)
        if isinstance(job.reference, dict) and job.reference.get("last_image_bytes"):
            with Image.open(io.BytesIO(job.reference["last_image_bytes"])) as img:
                last_frame = img.convert("RGB").resize((width, height), Image.Resampling.LANCZOS)

        raw_ckpts = video_cfg.get("checkpoints")
        custom_entry = None
        if isinstance(raw_ckpts, dict):
            custom_entry = raw_ckpts.get("high_noise") or raw_ckpts.get("low_noise")
        custom_backbone_url = str(video_cfg.get("custom_backbone_url") or "").strip()
        if not custom_entry and custom_backbone_url:
            custom_entry = {"url": custom_backbone_url}
        custom_id = _checkpoint_cache_id(custom_entry)
        hi_cfg = assets.get("highNoiseTransformer") or {}
        caps = probe_accel_capabilities()
        quant_tier = resolve_wan22_quant_tier(assets, caps, video_cfg)
        tier_cfg: dict[str, Any] = quant_tier or {}
        repo = str(tier_cfg.get("repo") or hi_cfg.get("repo") or "desirel/WAN2.2-14B-Rapid-AllInOne-GGUF-NSFW-v10")
        filename = str(tier_cfg.get("file") or hi_cfg.get("file") or "wan2.2-i2v-rapid-aio-v10-nsfw-Q4_K_S.gguf")
        sha256 = tier_cfg.get("sha256") or hi_cfg.get("sha256")
        ckpt_id = custom_id or f"{repo}/{filename}"

        if custom_entry and custom_id:
            local_path = resolve_custom_checkpoint_path(custom_entry, cache_dir=self.cache_root, log=log)
        else:
            if quant_tier:
                vram_mb = caps.get("vram_mb") if isinstance(caps, dict) else None
                log(
                    f"[wan22:rapid] 显存分档={quant_tier['id']}（vram={vram_mb}MB），"
                    f"加载 {filename}"
                )
            local_path = download_file_chunked(
                _hf_resolve_url(repo, filename),
                self.cache_root / "models" / Path(filename).name,
                sha256=sha256,
                log=log,
            )

        has_img_emb = self._detect_gguf_has_img_emb(local_path)
        base_repo = (
            str(assets.get("wan21DiffusersRepo") or "Wan-AI/Wan2.1-I2V-14B-480P-Diffusers")
            if has_img_emb
            else str(assets.get("diffusersRepo") or "Wan-AI/Wan2.2-I2V-A14B-Diffusers")
        )
        cache_key = ("rapid", base_repo, ckpt_id)
        experts_cache_hit = cache_key in self._expert_cache
        t_load = time.time()

        if experts_cache_hit:
            cached = self._expert_cache[cache_key]
            pipe = cached["pipe"]
            transformer = cached["high_transformer"]
            log(f"[wan22:rapid] 命中常驻单主干缓存（{base_repo}），跳过磁盘重载")
        else:
            if self._expert_cache:
                self._evict_expert_cache()
            log(f"[wan22:rapid] 加载单主干 Rapid 权重：{opaque(local_path.name)}（base={base_repo}, img_emb={has_img_emb}）")
            if local_path.name.lower().endswith(".gguf"):
                transformer = WanTransformer3DModel.from_single_file(
                    str(local_path),
                    quantization_config=GGUFQuantizationConfig(compute_dtype=torch.bfloat16),
                    torch_dtype=torch.bfloat16,
                    config=base_repo,
                    subfolder="transformer",
                )
            else:
                state_dict = _load_fp8_scaled_state_dict(local_path, compute_dtype=torch.bfloat16)
                transformer = WanTransformer3DModel.from_single_file(
                    cast(Any, state_dict),
                    torch_dtype=torch.bfloat16,
                    config=base_repo,
                    subfolder="transformer",
                    low_cpu_mem_usage=True,
                )
                del state_dict
                gc.collect()

            from_pretrained_kwargs: dict[str, Any] = {
                "transformer": transformer,
                "text_encoder": None,
                "torch_dtype": torch.bfloat16,
                "low_cpu_mem_usage": True,
            }
            if not has_img_emb:
                from_pretrained_kwargs["transformer_2"] = None
                from_pretrained_kwargs["boundary_ratio"] = None
            pipe = WanImageToVideoPipeline.from_pretrained(base_repo, **from_pretrained_kwargs)
            # diffusers 0.43 + GGUF + text_encoder=None 下 enable_model_cpu_offload() 会漏挂
            # condition_embedder.time_proj 导致 cuda:0/cpu 设备错位；单主干 Rapid 此时已释放
            # UMT5（Q6_K+CLIP+VAE 约 15.4 GB / Q4_K_S 约 11.7 GB），直接整管上卡 + VAE 分块，
            # 推理结束后在 finally 卸回 CPU 内存，既避开 offload hook 缺陷又为后续 V2A 腾空显存。
            vae = getattr(pipe, "vae", None)
            if vae is not None and hasattr(vae, "enable_tiling"):
                vae.enable_tiling()
            elif hasattr(pipe, "enable_vae_tiling"):
                pipe.enable_vae_tiling()
            self._expert_cache[cache_key] = {
                "pipe": pipe,
                "high_transformer": transformer,
                "low_transformer": None,
                "vae_dtype": "float32",
                "direct_cuda": True,
            }
        load_seconds = round(time.time() - t_load, 3)

        # Rapid-AllInOne 兼容 Wan 2.1 LoRA 与 Wan 2.2 Low-Noise LoRA（跳过高噪蒸馏冲突）
        loras_block = video_cfg.get("loras") or {}
        user_loras = [
            item
            for bucket in (loras_block.get("low_noise") or [], loras_block.get("high_noise") or [])
            for item in bucket
            if isinstance(item, dict)
        ]
        lora_maps: list[dict[str, list[LoraAdapterSpec]]] = []
        for entry in user_loras:
            l_path = resolve_lora_path(entry, cache_dir=self.cache_root, log=log)
            lora_maps.append(
                load_lora_adapters_from_safetensors(
                    l_path,
                    name=str(entry.get("name") or l_path.stem),
                    scale=float(entry.get("scale", 1.0)),
                )
            )
        handles = attach_runtime_lora_hooks(transformer, _merge_layer_adapters(*lora_maps)) if lora_maps else []
        self._active_handles = list(handles)

        def _on_step(_pipe: Any, step_idx: int, _ts: Any, cb_kwargs: dict[str, Any]) -> dict[str, Any]:
            if cancel_check and cancel_check():
                raise RequestError("视频生成已取消")
            if progress_cb:
                progress_cb(step_idx + 1, total_steps, "denoise")
            return cb_kwargs

        exec_device = "cuda" if torch.cuda.is_available() else "cpu"
        try:
            if hasattr(pipe, "to"):
                pipe.to(exec_device)
            run_prompt_embeds = prompt_embeds.to(exec_device) if hasattr(prompt_embeds, "to") else prompt_embeds
            run_negative_embeds = (
                negative_embeds.to(exec_device)
                if cfg > 1.05 and negative_embeds is not None and hasattr(negative_embeds, "to")
                else (negative_embeds if cfg > 1.05 else None)
            )
            generator = torch.Generator(device="cpu").manual_seed(seed)
            pipe_kwargs: dict[str, Any] = {
                "image": first_frame,
                "prompt_embeds": run_prompt_embeds,
                "negative_prompt_embeds": run_negative_embeds,
                "width": width,
                "height": height,
                "num_frames": num_frames,
                "num_inference_steps": total_steps,
                "guidance_scale": cfg,
                "generator": generator,
                "output_type": "pil",
                "callback_on_step_end": _on_step,
            }
            if last_frame is not None:
                pipe_kwargs["last_image"] = last_frame
            out = pipe(**pipe_kwargs)
            frames = list(out.frames[0]) if getattr(out, "frames", None) else []
        finally:
            detach_runtime_lora_hooks(self._active_handles)
            self._active_handles = []
            if exec_device == "cuda" and hasattr(pipe, "to"):
                try:
                    pipe.to("cpu")
                except Exception:
                    pass
            _free_torch_cuda()

        if progress_cb:
            progress_cb(total_steps, total_steps, "vae_decode")
        return {
            "frames": frames,
            "weightFormat": "rapid-gguf",
            "quantTier": quant_tier["id"] if quant_tier else None,
            "singleTransformer": True,
            "hasImgEmb": has_img_emb,
            "baseRepo": base_repo,
            "expertsCacheHit": experts_cache_hit,
            "hasLastFrame": last_frame is not None,
            "customCheckpoints": {"high_noise": bool(custom_id), "low_noise": False},
            "loadSeconds": load_seconds,
            "phaseSteps": {"high_noise": total_steps, "low_noise": 0},
            "loraHooks": {"high_noise": len(handles), "low_noise": 0},
        }

    def generate(
        self,
        job: Any,
        *,
        progress_cb: ProgressCallback | None = None,
        cancel_check: CancelCheck | None = None,
        log: Callable[[str], None] = print,
    ) -> list[dict[str, Any]]:
        started = time.time()
        pipeline = job.pipeline if isinstance(job.pipeline, dict) else {}
        raw_video_cfg = pipeline.get("video")
        video_cfg: dict[str, Any] = raw_video_cfg if isinstance(raw_video_cfg, dict) else {}
        task = job.tasks[0] if getattr(job, "tasks", None) else {}

        model_id = str(video_cfg.get("model") or getattr(job, "model_id", "wan22-i2v-a14b"))
        mode = str(video_cfg.get("mode") or "balanced")
        width = int(video_cfg.get("width") or task.get("width") or 832)
        height = int(video_cfg.get("height") or task.get("height") or 480)
        fps = int(video_cfg.get("fps") or 16)
        num_frames = int(video_cfg.get("num_frames") or 81)
        prompt = str(task.get("prompt") or "").strip()
        negative_prompt = str(task.get("negative_prompt") or "").strip()
        seed = int(task.get("seed") or 0)
        loras = video_cfg.get("loras") or {"high_noise": [], "low_noise": []}
        high_loras = list(loras.get("high_noise") or [])
        low_loras = list(loras.get("low_noise") or [])
        has_action_or_nsfw = any(bool(item.get("nsfw")) for item in (*high_loras, *low_loras))
        privacy_mode = bool(video_cfg.get("privacy_mode", False))
        assets = self._merge_assets(video_cfg.get("assets"))

        stage_timings: dict[str, float] = {}

        # 阶段 1：文本编码与 2 MB Conditioning 磁盘缓存
        # 若宿主机是 sm_89+ 24GB+（即将走 FP8 路径），优先用原生 BF16 safetensors UMT5（~3-5s 加载），
        # 避开 transformers 5.x 在 CPU 上逐张反量化 GGUF 的数分钟瓶颈。
        if self._expert_runner_fn is None:
            try:
                import torch  # noqa: F401
            except ImportError:
                pass
        caps = probe_accel_capabilities()
        weight_format = _select_wan22_weight_format(assets, caps, video_cfg)
        prefer_te_safetensors = weight_format in ("fp8", "diffusers")
        runtime_flags = _resolve_wan22_runtime_flags(video_cfg, assets)

        t_pre = time.time()
        if progress_cb:
            progress_cb(0, 1, "preencode")
        batch_prompts = [{"prompt": prompt, "negative_prompt": negative_prompt}]
        for extra in video_cfg.get("preencode_prompts") or []:
            if isinstance(extra, dict) and str(extra.get("prompt") or "").strip():
                batch_prompts.append(
                    {
                        "prompt": str(extra["prompt"]).strip(),
                        "negative_prompt": str(extra.get("negative_prompt") or negative_prompt).strip(),
                    }
                )
        primary_key = ConditioningCache.key_for(
            model_id=model_id,
            prompt=prompt,
            negative_prompt=negative_prompt,
            offline=True,
        )
        cache_hit_before = self.cond_cache.has(primary_key)
        cond_paths = self.preencode_batch(
            batch_prompts,
            negative_prompt=negative_prompt,
            privacy_mode=privacy_mode,
            has_nsfw_lora=has_action_or_nsfw,
            model_id=model_id,
            assets=assets,
            prefer_safetensors=prefer_te_safetensors,
            log=log,
        )
        cond_bytes = cond_paths[0].read_bytes()
        stage_timings["preencode"] = round(time.time() - t_pre, 3)

        # 阶段 2：双专家 Split-Phase 路由 + 量化/加速规划
        split_plan = resolve_wan22_split_phase(
            mode,
            high_noise_loras=high_loras,
            low_noise_loras=low_loras,
            has_action_or_nsfw_lora=has_action_or_nsfw,
            negative_prompt=negative_prompt,
            piecewise_sigmas=bool(runtime_flags["piecewise_sigmas"]),
            piecewise_high_steps=int(runtime_flags["piecewise_high_steps"]),
            piecewise_low_steps=int(runtime_flags["piecewise_low_steps"]),
        )
        raw_offload = str(video_cfg.get("offload") or assets.get("offload") or "auto").strip().lower()
        effective_offload = (
            ("model" if weight_format in ("fp8", "diffusers") else "group")
            if raw_offload == "auto"
            else raw_offload
        )
        high_accel = self._build_stage_accel_plan(
            split_plan.high_noise,
            negative_prompt=negative_prompt,
            has_action_or_nsfw_lora=has_action_or_nsfw,
            capabilities=caps,
            weight_format=weight_format,
            offload_mode=effective_offload,
            assets=assets,
            width=width,
            height=height,
            attention=runtime_flags["attention"],
            use_magcache=runtime_flags["use_magcache"],
        )
        low_accel = self._build_stage_accel_plan(
            split_plan.low_noise,
            negative_prompt=negative_prompt,
            has_action_or_nsfw_lora=has_action_or_nsfw,
            capabilities=caps,
            weight_format=weight_format,
            offload_mode=effective_offload,
            assets=assets,
            width=width,
            height=height,
            attention=runtime_flags["attention"],
            use_magcache=runtime_flags["use_magcache"],
        )

        t_denoise = time.time()
        if self._expert_runner_fn is not None:
            run_out = self._expert_runner_fn(
                job=job,
                task=task,
                video_cfg=video_cfg,
                assets=assets,
                split_plan=split_plan,
                high_accel=high_accel,
                low_accel=low_accel,
                cond_bytes=cond_bytes,
                progress_cb=progress_cb,
                cancel_check=cancel_check,
            )
        elif bool(assets.get("singleTransformer")):
            run_out = self._run_native_single_transformer_rapid(
                job=job,
                task=task,
                video_cfg=video_cfg,
                assets=assets,
                cond_bytes=cond_bytes,
                progress_cb=progress_cb,
                cancel_check=cancel_check,
                log=log,
            )
        else:
            run_out = self._run_native_diffusers_wan22(
                job=job,
                task=task,
                video_cfg=video_cfg,
                assets=assets,
                split_plan=split_plan,
                high_accel=high_accel,
                low_accel=low_accel,
                cond_bytes=cond_bytes,
                progress_cb=progress_cb,
                cancel_check=cancel_check,
                log=log,
            )
        stage_timings["denoise"] = round(time.time() - t_denoise, 3)
        if isinstance(run_out, dict) and isinstance(run_out.get("loadSeconds"), (int, float)):
            stage_timings["load_models"] = round(float(run_out["loadSeconds"]), 3)

        # 阶段 3：MP4 封装
        t_enc = time.time()
        total_steps = split_plan.high_noise.steps + split_plan.low_noise.steps
        if progress_cb:
            progress_cb(total_steps, total_steps, "encode_mp4")
        if isinstance(run_out.get("video_bytes"), (bytes, bytearray)):
            video_bytes = bytes(run_out["video_bytes"])
        else:
            video_bytes = self._mp4_encoder_fn(run_out.get("frames") or [], fps=fps, crf=18)
        stage_timings["encode_mp4"] = round(time.time() - t_enc, 3)

        total_seconds = round(time.time() - started, 2)
        duration = round(num_frames / float(fps), 2)
        report_extra = {
            key: run_out[key]
            for key in (
                "execution_report",
                "weightFormat",
                "quantTier",
                "expertsCacheHit",
                "loadSeconds",
                "magcache",
                "magcacheCalibration",
                "boundaryRatio",
                "flowShift",
                "vaeDtype",
                "runtimeFlags",
                "piecewiseSigmas",
                "phaseSteps",
                "loraHooks",
                "offload",
            )
            if isinstance(run_out, dict) and key in run_out
        }
        return [
            {
                "video_bytes": video_bytes,
                "width": width,
                "height": height,
                "fps": fps,
                "num_frames": num_frames,
                "duration": duration,
                "seed": seed,
                "seconds": total_seconds,
                "execution_report": {
                    **report_extra,
                    "backend": self.name,
                    "model": model_id,
                    "mode": split_plan.mode,
                    "conditioning_cache_hit": cache_hit_before,
                    "split_phase_plan": split_plan.to_dict(),
                    "high_noise_accel": high_accel.to_dict(),
                    "low_noise_accel": low_accel.to_dict(),
                    "stage_timings": stage_timings,
                },
            }
        ]

    def _evict_expert_cache(self) -> None:
        for entry in list(self._expert_cache.values()):
            pipe = entry.get("pipe")
            if pipe is not None:
                remove_hooks = getattr(pipe, "remove_all_hooks", None)
                if callable(remove_hooks):
                    try:
                        remove_hooks()
                    except Exception:
                        pass
        self._expert_cache.clear()

    def release_vram(self) -> None:
        """只卸载活动 LoRA hook 并释放 CUDA 显存，保留 64 GB CPU 内存中的专家缓存供下条任务秒级复用。"""
        if self._active_handles:
            detach_runtime_lora_hooks(self._active_handles)
            self._active_handles = []
        for entry in list(self._expert_cache.values()):
            if entry.get("direct_cuda"):
                pipe = entry.get("pipe")
                if pipe is not None and hasattr(pipe, "to"):
                    try:
                        pipe.to("cpu")
                    except Exception:
                        pass
        _free_torch_cuda()

    def unload(self) -> None:
        if self._active_handles:
            detach_runtime_lora_hooks(self._active_handles)
            self._active_handles = []
        self._evict_expert_cache()
        _free_torch_cuda()

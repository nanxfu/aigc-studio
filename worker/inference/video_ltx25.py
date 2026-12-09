"""LTX-2.5 开源音画一体视频原生推理后端（零 ComfyUI 依赖）。

核心设计：
1. 实现 ``VideoBackend`` 协议并登记在 ``VIDEO_BACKENDS["ltx25"]``，复用统一 ``tool="video"`` 协议。
2. **隐私与 NSFW 文本编码安全路由**：严格通过 ``resolve_ltx_text_encoder_route`` 决策——
   开启隐私模式、挂载 NSFW LoRA 或使用标记为 NSFW 的自定义底模时，强制走离线量化文本编码
   （``offline_gguf``），绝不外发 Prompt 到云端免费编码 API。
3. **自定义同架构底模覆盖**：复用 ``resolve_custom_checkpoint_path`` 与 ``_checkpoint_cache_id``，
   支持加载社区 LTX-2.5 合并微调版 ``.gguf`` / ``.safetensors`` 并严格隔离常驻内存缓存键。
4. **单卡 16G–24G 显存优化**：接线 ``quant_accel``（LTX FFN Chunking、SageAttention 探针、
   VAE Tiling 保护）与 ``RuntimeLoraHook`` 动态挂载 LTX-2.3/2.5 社区 LoRA。

顶层严守懒加载铁律：绝不导入 ``torch`` / ``diffusers`` / ``gguf`` / ``imageio_ffmpeg``。
"""

from __future__ import annotations

import gc
import inspect
import io
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

from worker.errors import LoadError, RequestError
from worker.inference.quant_accel import (
    apply_video_runtime_opts,
    enable_high_resolution_vae_guard,
    probe_accel_capabilities,
    resolve_video_plan,
)
from worker.inference.video_native import (
    ConditioningCache,
    LoraAdapterSpec,
    attach_runtime_lora_hooks,
    detach_runtime_lora_hooks,
    resolve_ltx_text_encoder_route,
)
from worker.inference.video_runner import CancelCheck, ProgressCallback
from worker.inference.video_wan22 import (
    _build_fp8_scaled_linear,
    _checkpoint_cache_id,
    _format_fp8_mount_log,
    _free_torch_cuda,
    _hf_resolve_url,
    _merge_layer_adapters,
    _video_cache_root,
    download_file_chunked,
    encode_frames_and_audio_to_mp4_bytes,
    encode_frames_to_mp4_bytes,
    load_lora_adapters_from_safetensors,
    resolve_custom_checkpoint_path,
    resolve_lora_path,
)

DEFAULT_LTX25_ASSETS: dict[str, Any] = {
    "backend": "ltx25",
    # 文本编码器 / VAE / vocoder / connectors 的容器仓。官方仓 `Lightricks/LTX-2.5-Diffusers`
    # 是 gated:auto（下载需 HF 授权），因此默认改指向 ungated 的 `unsloth/LTX-2.5-FP8`：
    # 它的 model_index.json 与官方仓同构，text_encoder 是同一份 Gemma4-12B（22.28 GiB，
    # 5 分片），transformer 会被下面的单文件权重替换，其余组件直接复用。
    "diffusersRepo": "unsloth/LTX-2.5-FP8",
    # 官方仓只作为显式授权的可选来源保留，不参与默认下载。
    "gatedRepo": "Lightricks/LTX-2.5-Diffusers",
    "quantFormat": "auto",
    "transformer": {
        "repo": "unsloth/LTX-2.5-GGUF",
        "file": "distilled/ltx-2.5-22b-distilled-UD-Q4_K_XL.gguf",
        "q8Repo": "unsloth/LTX-2.5-GGUF",
        "q8File": "distilled/ltx-2.5-22b-distilled-Q8_0.gguf",
        "fp8Repo": "unsloth/LTX-2.5-FP8",
        "fp8File": "LTX-2.5-FP8.safetensors",
        # NVFP4 需要 sm_120+（Blackwell FP4 Tensor Core）。这两个文件是 ComfyUI 单文件布局，
        # key 前缀 model.diffusion_model.* 由 diffusers 的 convert_ltx2_transformer_to_diffusers 处理。
        "nvfp4Repo": "BennyDaBall/LTX-2.5-22b-distilled-nvfp4-comfy",
        "nvfp4File": "ltx-2.5-22b-distilled-transformer-nvfp4-comfy.safetensors",
        "sha256": None,
    },
    "textEncoder": {
        # diffusers 的 LTX2Pipeline 把 text_encoder 当普通 transformers 模型 from_pretrained 加载，
        # 不接受 GGUF（GGUF 只在 Model 类的 from_single_file 路径下生效）。所以离线编码走
        # 容器仓里的 Gemma4 safetensors 分片，而不是 .gguf。
        "mode": "repo",
        "subfolder": "text_encoder",
        "tokenizerSubfolder": "tokenizer",
        "sha256": None,
    },
    "vae": {
        "subfolder": "vae",
        "sha256": None,
    },
    "ffnChunks": 8,
    "nativeAudio": True,
}

# LTX-2.5 三档推理配方：fast（蒸馏 8 步）/ balanced（16 步）/ quality（28 步）
LTX25_MODE_DEFAULTS: dict[str, dict[str, Any]] = {
    "fast": {"steps": 8, "cfg": 1.0, "label": "极速蒸馏（8 步）"},
    "balanced": {"steps": 16, "cfg": 3.0, "label": "均衡创作（16 步）"},
    "quality": {"steps": 28, "cfg": 3.5, "label": "高质精出（28 步）"},
}

# 预融合蒸馏的社区底模：命中时锁定 4–8 步、CFG=1.0，并跳过外部蒸馏 LoRA 防冲突。
LTX25_BAKED_TURBO_STEPS: dict[str, int] = {"fast": 4, "balanced": 8, "quality": 8}

# NSFW Route B2 的一体化底模（预融合 10Eros + DMD 4-step + IC-LoRA + Detailer）。
# 仓库为 ComfyUI split 布局，只有单文件权重；容器组件（TE/VAE/vocoder）仍取自 diffusersRepo。
LTX25_UNCENSORED_REPO = "ChrisColeTech/LTX-2.5-uncensored-v1.1-FP8"
LTX25_UNCENSORED_FILE = "split/diffusion_models/ltx25_uncensored_v1.1-fp8_scaled.safetensors"

# Route B1 的默认 NSFW LoRA。
#
# 计划原定 `SexGod1979/PinkCherry_NSFW_LTX25` 作为 LoRA 挂载，但该仓库实际只含一个
# 42 GB 的 bf16 全量微调权重，不是适配器（无 adapter_config、无 lora_* key），挂不上
# RuntimeLoraHook。截至 2026-12-08 也不存在任何 LTX-2.5 的 NSFW LoRA 适配器，
# 因此 B1 的"默认 NSFW 风格"由下面这个可选适配器槽表达；为空时 B1 退化为
# "Q4/Q8 主干 + 用户自备 LoRA"，NSFW 能力由底模选择或 Route B2 提供。
LTX25_DEFAULT_NSFW_LORA: dict[str, Any] | None = None




def resolve_ltx25_weight_plan(
    assets: dict[str, Any],
    *,
    caps: dict[str, Any],
    mode: str,
    quant_tier: str | None = None,
    custom_ckpt: dict[str, Any] | None = None,
    nsfw_route: str | None = None,
) -> dict[str, Any]:
    """根据 GPU 架构、档位与 NSFW 路线解析 LTX-2.5 权重方案。

    优先级：自定义底模覆盖 > NSFW Route B2（预融合 FP8，锁定 Turbo 步数）> 显式档位 > auto。

    `auto` 的取舍：Blackwell（`sm_120+`，可用 FP4 Tensor Core）选 NVFP4；≥30GB 选 Q8_0
    保画质；其余选 UD-Q4_K_XL 甜点档。显式 `quant_tier` 永远覆盖 auto 推断。
    """
    raw_tr_cfg = assets.get("transformer")
    tr_cfg: dict[str, Any] = raw_tr_cfg if isinstance(raw_tr_cfg, dict) else {}
    pref = str(quant_tier or assets.get("quantFormat") or "auto").strip().lower()
    nvfp4_ready = bool(caps.get("nvfp4_ready", False))
    if "torchao_ready" in caps:
        torchao_ready = bool(caps.get("torchao_ready"))
    else:
        import importlib.util

        torchao_ready = importlib.util.find_spec("torchao") is not None
    vram_gb = float(caps.get("vram_gb") or caps.get("vramGb") or 0.0)
    mode_cfg = LTX25_MODE_DEFAULTS.get(mode, LTX25_MODE_DEFAULTS["balanced"])
    route = str(nsfw_route or "").strip().lower()

    steps = int(mode_cfg["steps"])
    cfg = float(mode_cfg["cfg"])
    baked_turbo = False
    # 命中预融合蒸馏底模时，外部蒸馏 LoRA 必须跳过：两者叠加会把采样拉回到过平滑的残影。
    skip_distill_lora = False

    if custom_ckpt and _checkpoint_cache_id(custom_ckpt):
        weight_format = "custom"
        source = {"custom": custom_ckpt}
        # 自定义底模若声明了内嵌步数，按档位锁定；CFG 固定 1.0（蒸馏底模不吃负向引导）。
        raw_baked = custom_ckpt.get("bakedTurboSteps")
        if isinstance(raw_baked, int) and raw_baked > 0:
            baked_turbo = True
            steps = raw_baked
            cfg = 1.0
            skip_distill_lora = True
    elif route == "fp8_scaled_turbo":
        weight_format = "fp8_scaled"
        source = {
            "repo": str(assets.get("uncensoredRepo") or LTX25_UNCENSORED_REPO),
            "file": str(assets.get("uncensoredFile") or LTX25_UNCENSORED_FILE),
        }
        baked_turbo = True
        steps = int(LTX25_BAKED_TURBO_STEPS.get(mode, 8))
        cfg = 1.0
        skip_distill_lora = True
    elif pref in ("nvfp4",) and tr_cfg.get("nvfp4Repo") and tr_cfg.get("nvfp4File"):
        weight_format = "nvfp4"
        source = {"repo": str(tr_cfg["nvfp4Repo"]), "file": str(tr_cfg["nvfp4File"])}
    elif (
        pref == "auto"
        and nvfp4_ready
        and torchao_ready
        and tr_cfg.get("nvfp4Repo")
        and tr_cfg.get("nvfp4File")
    ):
        weight_format = "nvfp4"
        source = {"repo": str(tr_cfg["nvfp4Repo"]), "file": str(tr_cfg["nvfp4File"])}
    elif pref in ("q8", "q8_0") and tr_cfg.get("q8Repo") and tr_cfg.get("q8File"):
        weight_format = "q8_0"
        source = {"repo": str(tr_cfg["q8Repo"]), "file": str(tr_cfg["q8File"])}
    elif pref == "auto" and vram_gb >= 30.0 and tr_cfg.get("q8Repo") and tr_cfg.get("q8File"):
        weight_format = "q8_0"
        source = {"repo": str(tr_cfg["q8Repo"]), "file": str(tr_cfg["q8File"])}
    elif pref == "fp8" and tr_cfg.get("fp8Repo") and tr_cfg.get("fp8File"):
        weight_format = "fp8"
        source = {"repo": str(tr_cfg["fp8Repo"]), "file": str(tr_cfg["fp8File"])}
    else:
        weight_format = "ud_q4_k_xl"
        source = {
            "repo": str(tr_cfg.get("repo") or "unsloth/LTX-2.5-GGUF"),
            "file": str(tr_cfg.get("file") or "distilled/ltx-2.5-22b-distilled-UD-Q4_K_XL.gguf"),
        }

    return {
        "weightFormat": weight_format,
        "source": source,
        "steps": steps,
        "cfg": cfg,
        "bakedTurbo": baked_turbo,
        "skipDistillLora": skip_distill_lora,
        "nsfwRoute": route or None,
        "nvfp4Ready": nvfp4_ready,
        "vramGb": vram_gb,
    }


def _collect_ltx_loras(raw_loras: Any) -> list[dict[str, Any]]:
    """合并单主干 LTX 的 LoRA 列表（兼容数组与 {high_noise, low_noise} 双槽结构）。"""
    if isinstance(raw_loras, list):
        return [item for item in raw_loras if isinstance(item, dict)]
    if isinstance(raw_loras, dict):
        merged: list[dict[str, Any]] = []
        for key in ("high_noise", "highNoise", "low_noise", "lowNoise"):
            bucket = raw_loras.get(key)
            if isinstance(bucket, list):
                merged.extend(item for item in bucket if isinstance(item, dict))
        return merged
    return []


def _pick_ltx_custom_checkpoint(raw_checkpoints: Any) -> dict[str, Any] | None:
    """单主干 LTX 取首个有效的自定义底模覆盖（优先 high_noise，其次 low_noise）。"""
    if not isinstance(raw_checkpoints, dict):
        return None
    for key in ("high_noise", "highNoise", "low_noise", "lowNoise"):
        entry = raw_checkpoints.get(key)
        if isinstance(entry, dict) and _checkpoint_cache_id(entry):
            return entry
    return None


_LTX25_PROMPT_ADALN_RENAMES: tuple[tuple[str, str], ...] = (
    ("audio_prompt_adaln_single.", "audio_prompt_adaln."),
    ("prompt_adaln_single.", "prompt_adaln."),
)


def _normalize_ltx25_prompt_adaln_keys(state_dict: dict[str, Any]) -> dict[str, Any]:
    """补齐 diffusers 0.43.0 `convert_ltx2_transformer_to_diffusers` 遗漏的 LTX-2.3/2.5 键名映射。

    上游 issue huggingface/diffusers#14145：单文件转换器未重命名 `prompt_adaln_single.*` 与
    `audio_prompt_adaln_single.*`，导致 12 个参数留在 meta 设备上触发 `Cannot copy out of meta tensor`。
    """
    renamed: dict[str, Any] = {}
    for key, value in state_dict.items():
        new_key = key
        for src_prefix, dst_prefix in _LTX25_PROMPT_ADALN_RENAMES:
            if new_key.startswith(src_prefix):
                new_key = dst_prefix + new_key[len(src_prefix) :]
                break
        if new_key in renamed and new_key != key:
            continue
        renamed[new_key] = value
    return renamed


def _patch_ltx2_single_file_converter(*, log: Callable[[str], None] | None = None) -> bool:
    """幂等包装 diffusers 的 LTX2 单文件转换器，兼容 LTX-2.5 的 prompt_adaln 键名。"""
    import importlib

    patched = False
    for mod_name in (
        "diffusers.loaders.single_file_utils",
        "diffusers.loaders.single_file_model",
    ):
        try:
            mod = importlib.import_module(mod_name)
        except ImportError:
            continue
        orig = getattr(mod, "convert_ltx2_transformer_to_diffusers", None)
        if callable(orig) and not getattr(orig, "_aigc_ltx25_adaln_patched", False):

            def _make_wrapper(fn: Callable[..., Any]) -> Callable[..., Any]:
                def _wrapped(*args: Any, **kwargs: Any) -> Any:
                    out = fn(*args, **kwargs)
                    if isinstance(out, dict):
                        return _normalize_ltx25_prompt_adaln_keys(out)
                    return out

                setattr(_wrapped, "_aigc_ltx25_adaln_patched", True)
                return _wrapped

            wrapped = _make_wrapper(orig)
            setattr(mod, "convert_ltx2_transformer_to_diffusers", wrapped)
            patched = True

        # SINGLE_FILE_LOADABLE_CLASSES 里如果直接缓存了转换函数引用，同步替换
        loadable = getattr(mod, "SINGLE_FILE_LOADABLE_CLASSES", None)
        if isinstance(loadable, dict):
            entry = loadable.get("LTX2VideoTransformer3DModel")
            if isinstance(entry, dict):
                fn = entry.get("checkpoint_mapping_fn")
                if callable(fn) and not getattr(fn, "_aigc_ltx25_adaln_patched", False):
                    entry["checkpoint_mapping_fn"] = getattr(
                        mod, "convert_ltx2_transformer_to_diffusers", fn
                    )
                    patched = True

    if patched and log is not None:
        log("[ltx25] 已启用 LTX-2.5 单文件 prompt_adaln 键名兼容补丁（diffusers#14145）")
    return patched


def _try_load_ltx25_fp8_scaled_mm_model(
    path: Path,
    *,
    tr_cls: Any,
    diffusers_repo: str,
    compute_dtype: Any,
    log: Callable[[str], None],
) -> Any | None:
    """以 `float8_e4m3fn` 原位加载 LTX-2.5 `fp8_scaled.safetensors` 并挂载 `torch._scaled_mm`。

    兼容 ComfyUI `*.weight_scale` 与 `*.scale_weight` 两种缩放键命名，避免 `from_single_file`
    丢弃 scale 并把 20 GiB FP8 权重膨胀为 42 GiB BF16 导致 OOM。
    """
    try:
        import torch
        import torch.nn as nn
        from accelerate import init_empty_weights
        from accelerate.utils import set_module_tensor_to_device
        from diffusers.loaders.single_file_utils import convert_ltx2_transformer_to_diffusers
        from safetensors import safe_open
    except ImportError:
        return None

    fp8_dtype = getattr(torch, "float8_e4m3fn", None)
    if fp8_dtype is None or not hasattr(torch, "_scaled_mm"):
        return None

    raw_weights: dict[str, Any] = {}
    scale_dummies: dict[str, Any] = {}
    ignored_suffixes = (
        ".weight_scale",
        ".scale_weight",
        ".input_scale",
        ".scale_input",
        ".comfy_quant",
        ".scaled_fp8",
    )
    with safe_open(str(path), framework="pt", device="cpu") as handle:
        keys = set(handle.keys())
        has_scales = any(k.endswith((".weight_scale", ".scale_weight")) for k in keys)
        if not has_scales:
            return None
        for key in keys:
            if key == "scaled_fp8" or key.endswith(ignored_suffixes):
                continue
            tensor = handle.get_tensor(key)
            if key.endswith(".weight"):
                stem = key[:-7]
                scale_key = (
                    f"{stem}.weight_scale"
                    if f"{stem}.weight_scale" in keys
                    else f"{stem}.scale_weight"
                    if f"{stem}.scale_weight" in keys
                    else None
                )
                if scale_key is not None:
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

    converted_weights = _normalize_ltx25_prompt_adaln_keys(convert_ltx2_transformer_to_diffusers(raw_weights))
    raw_weights.clear()
    del raw_weights
    converted_scales = _normalize_ltx25_prompt_adaln_keys(convert_ltx2_transformer_to_diffusers(scale_dummies))
    scale_dummies.clear()
    del scale_dummies
    scale_by_module = {k[:-7]: v for k, v in converted_scales.items() if k.endswith(".weight")}
    converted_scales.clear()
    del converted_scales

    config = tr_cls.load_config(diffusers_repo, subfolder="transformer")
    with init_empty_weights():
        model = tr_cls.from_config(config)

    valid_keys = {k for k, _ in model.named_parameters()} | {k for k, _ in model.named_buffers()}
    for param_name in list(converted_weights.keys()):
        tensor = converted_weights.pop(param_name)
        if param_name in valid_keys:
            set_module_tensor_to_device(model, param_name, "cpu", value=tensor, dtype=tensor.dtype)
    del converted_weights
    gc.collect()

    meta_params = [n for n, p in model.named_parameters() if p.device.type == "meta"]
    meta_buffers = [n for n, b in model.named_buffers() if b.device.type == "meta"]
    if meta_params or meta_buffers:
        log(
            f"[ltx25:fp8] _scaled_mm 装配后仍有 meta 张量 (params={meta_params[:4]}, buffers={meta_buffers[:4]})，回退 single_file"
        )
        return None

    replaced = 0
    for mod_name, module in list(model.named_modules()):
        if not isinstance(module, nn.Linear):
            continue
        scale_w = scale_by_module.pop(mod_name, None)
        can_scaled_mm = (
            mod_name.startswith("transformer_blocks.")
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
            if scale_w is not None:
                deq = (module.weight.data.to(torch.float32) * scale_w.to(torch.float32)).to(compute_dtype)
                module.weight = nn.Parameter(deq, requires_grad=False)
                if module.bias is not None and module.bias.dtype != compute_dtype:
                    module.bias = nn.Parameter(module.bias.data.to(compute_dtype), requires_grad=False)
            else:
                module.to(compute_dtype)

    scale_by_module.clear()
    gc.collect()
    if replaced == 0:
        return None
    model.eval()
    log(_format_fp8_mount_log("ltx25", replaced, suffix=path.name))
    return model


def _offload_pipeline_to_cpu(pipe: Any) -> None:
    """将管线中所有可迁移组件归位到 CPU，避免 OOM 中断或缓存复用时残余权重滞留显存。"""
    if pipe is None:
        return
    free_hooks = getattr(pipe, "maybe_free_model_hooks", None)
    if callable(free_hooks):
        try:
            free_hooks()
        except Exception:
            pass
    seen: set[int] = set()
    candidates: list[Any] = []
    components = getattr(pipe, "components", None)
    if isinstance(components, dict):
        candidates.extend(components.values())
    for attr in ("transformer", "vae", "audio_vae", "vocoder", "connectors", "text_encoder"):
        comp = getattr(pipe, attr, None)
        if comp is not None:
            candidates.append(comp)
    for comp in candidates:
        if comp is None or id(comp) in seen:
            continue
        seen.add(id(comp))
        if getattr(comp, "is_loaded_in_4bit", False) or getattr(comp, "is_loaded_in_8bit", False):
            continue
        to_fn = getattr(comp, "to", None)
        if callable(to_fn):
            try:
                to_fn("cpu")
            except Exception:
                pass


class Ltx25VideoBackend:
    """LTX-2.5 开源音画一体视频推理后端（支持离线单测注入编码器与管线执行器）。"""

    name = "ltx25"
    model_ids = ("ltx-2.5", "ltx-2.5-nsfw")

    def __init__(
        self,
        *,
        cache_root: str | Path | None = None,
        text_encoder_fn: Callable[[list[dict[str, str]], dict[str, Any]], list[bytes]] | None = None,
        pipeline_runner_fn: Callable[..., dict[str, Any]] | None = None,
        mp4_encoder_fn: Callable[..., bytes] | None = None,
    ) -> None:
        self.cache_root = Path(cache_root) if cache_root is not None else _video_cache_root()
        self.cond_cache = ConditioningCache(self.cache_root / "conditioning")
        self._text_encoder_fn = text_encoder_fn
        self._pipeline_runner_fn = pipeline_runner_fn
        self._mp4_encoder_fn = mp4_encoder_fn or encode_frames_to_mp4_bytes
        self._active_handles: list[Any] = []
        self._pipe_cache: dict[tuple[str, ...], Any] = {}

    def _merge_assets(self, override: dict[str, Any] | None) -> dict[str, Any]:
        merged = dict(DEFAULT_LTX25_ASSETS)
        if isinstance(override, dict):
            merged.update(override)
        return merged

    def _load_gguf_text_encoder(
        self,
        assets: dict[str, Any],
        *,
        torch: Any,
        log: Callable[[str], None],
    ) -> tuple[Any | None, str | None]:
        """尝试用 GGUF 分片装载 Gemma4 文本编码器。

        diffusers 的 pipeline 只走 transformers 的 `from_pretrained`，不收 GGUF；但
        transformers 自身支持 `gguf_file=`，所以这里先自己构造 encoder 实例再作为组件注入。

        当前 transformers 稳定版不识别 `gemma4_unified` 架构（LTX-2.5 的 Gemma4 需要
        transformers 5.x + 对应远程代码），因此默认资产不启用该路径：失败时静默回落到
        容器仓里的 safetensors 分片，返回 `(None, 说明)`，由 `from_pretrained` 正常加载。
        把 `.gguf` 写进 `textEncoder` 字段即可启用；失败会打印具体原因而不是静默降级。
        """
        raw_te = assets.get("textEncoder")
        te_cfg: dict[str, Any] = raw_te if isinstance(raw_te, dict) else {}

        # 优先尝试预量化的 HF safetensors 文本编码器（如 bitsandbytes NF4，~7.5 GiB 免授权，
        # 直接常驻 GPU，无需 22.3 GiB BF16 下载与 sequential CPU offload）。
        quant_repo = str(te_cfg.get("quantRepo") or "").strip()
        if quant_repo:
            try:
                from transformers import Gemma4UnifiedForConditionalGeneration

                device_map = {"": 0} if torch.cuda.is_available() else "cpu"
                encoder = Gemma4UnifiedForConditionalGeneration.from_pretrained(
                    quant_repo,
                    device_map=device_map,
                    low_cpu_mem_usage=True,
                )
                return encoder, f"[ltx25:te] 已装载预量化 Gemma4 文本编码器：{quant_repo}"
            except Exception as exc:
                log(f"[ltx25:te] 预量化文本编码器不可用（{quant_repo}）：{exc}；回落容器仓 BF16 分片")

        gguf_repo = str(te_cfg.get("ggufRepo") or "")
        gguf_file = str(te_cfg.get("ggufFile") or "")
        if not (gguf_repo and gguf_file):
            return None, None

        try:
            from transformers import AutoConfig, AutoModel
        except ImportError as exc:
            return None, f"[ltx25:te] 无法用 GGUF 装载文本编码器（缺 transformers）：{exc}"

        gguf_path = download_file_chunked(
            _hf_resolve_url(gguf_repo, gguf_file),
            self.cache_root / "models" / Path(gguf_file).name,
            sha256=te_cfg.get("sha256"),
            log=log,
        )
        try:
            config = AutoConfig.from_pretrained(
                str(assets.get("diffusersRepo") or "unsloth/LTX-2.5-FP8"),
                subfolder=str(te_cfg.get("subfolder") or "text_encoder"),
            )
            encoder = AutoModel.from_pretrained(
                gguf_repo,
                gguf_file=str(gguf_path),
                config=config,
                torch_dtype=torch.bfloat16,
                low_cpu_mem_usage=True,
            )
        except (OSError, TypeError, ValueError, KeyError) as exc:
            # 架构不被当前 transformers 识别是预期失败：回落 safetensors 分片，但要说清楚为什么。
            return None, (
                f"[ltx25:te] GGUF 文本编码器不可用（{gguf_repo}/{gguf_file}）：{exc}；"
                "回落到容器仓的 Gemma4 safetensors 分片"
            )
        return encoder, f"[ltx25:te] 已用 GGUF 装载 Gemma4 文本编码器：{gguf_file}"

    def _encode_prompts_offline(
        self,
        entries: list[dict[str, str]],
        assets: dict[str, Any],
        *,
        route_info: dict[str, Any],
        log: Callable[[str], None],
    ) -> list[bytes]:
        """离线编码 Prompt 为 LTX2 条件张量。

        走 `LTX2Pipeline.encode_prompt`：它要求容器仓里同时具备
        text_encoder（Gemma4 `Gemma4UnifiedForConditionalGeneration`）、tokenizer 与
        connectors（`LTX2TextConnectors`，负责把 Gemma4 隐状态投影到 LTX 的 caption 空间）。
        transformer / vae 置 None 只为省显存——编码不需要它们。

        注意：diffusers 的 pipeline 只把 text_encoder 当普通 transformers 模型
        `from_pretrained` 加载，**不支持 GGUF**；因此这里不再读取 `textEncoder` 的
        `.gguf` 字段（GGUF 只对 Model 类的 `from_single_file` 生效）。
        """
        if self._text_encoder_fn is not None:
            return self._text_encoder_fn(entries, {**assets, "routeInfo": route_info})

        try:
            import diffusers
            import torch
        except ImportError as exc:
            raise LoadError(f"LTX-2.5 离线文本编码缺少 torch/diffusers 依赖：{exc}") from exc

        pipe_cls = getattr(diffusers, "LTX2Pipeline", None) or getattr(diffusers, "LTXPipeline", None)
        if pipe_cls is None:
            raise LoadError("当前 diffusers 缺少 LTX2Pipeline / LTXPipeline")

        diffusers_repo = str(assets.get("diffusersRepo") or "unsloth/LTX-2.5-FP8")
        raw_te_cfg = assets.get("textEncoder")
        te_cfg: dict[str, Any] = raw_te_cfg if isinstance(raw_te_cfg, dict) else {}
        te_subfolder = str(te_cfg.get("subfolder") or "text_encoder")
        log(
            f"[ltx25:te] 文本编码路由={route_info['route']}，"
            f"加载容器仓组件：{diffusers_repo}（text_encoder={te_subfolder}）"
        )

        # duration_head / processor / prompt_enhancer 是 optional_components，
        # unsloth/LTX-2.5-FP8 等精简容器仓不含它们的权重文件，必须显式置 None，否则
        # from_pretrained 会报错；缺它们不影响 encode_prompt 与 T2V/I2V。
        pipe_params = set(inspect.signature(pipe_cls.__init__).parameters)
        optional_blanks: dict[str, Any] = {
            k: None
            for k in (
                "transformer",
                "vae",
                "audio_vae",
                "vocoder",
                "duration_head",
                "processor",
                "prompt_enhancer",
            )
            if k in pipe_params
        }
        # 编码前先确保常驻缓存的推理管线已全部回落 CPU，避免与 Gemma4 4-bit + connectors 争抢显存。
        if self._pipe_cache:
            for cached_pipe in list(self._pipe_cache.values()):
                _offload_pipeline_to_cpu(cached_pipe)
            _free_torch_cuda()

        te_override, te_note = self._load_gguf_text_encoder(assets, torch=torch, log=log)
        if te_note:
            log(te_note)
        pipe: Any = None
        encoded: list[bytes] = []
        try:
            try:
                pipe = pipe_cls.from_pretrained(
                    diffusers_repo,
                    **optional_blanks,
                    **({"text_encoder": te_override} if te_override is not None else {}),
                    torch_dtype=torch.bfloat16,
                    low_cpu_mem_usage=True,
                )
            except (OSError, ValueError) as exc:
                raise LoadError(
                    f"LTX-2.5 离线文本编码器加载失败（{diffusers_repo}）：{exc}。"
                    "该仓需可公开读取；若指向官方 gated 仓请先在 Worker 环境配置 HF_TOKEN 并接受协议。"
                ) from exc

            device = "cuda" if torch.cuda.is_available() else "cpu"
            te_is_bnb = bool(
                te_override is not None
                and (
                    getattr(te_override, "is_loaded_in_4bit", False)
                    or getattr(te_override, "is_loaded_in_8bit", False)
                )
            )
            # bitsandbytes 4/8-bit 编码器已直接驻留 CUDA（~8 GiB），不支持 .to()/sequential_cpu_offload；
            # 仅将 connectors 上卡即可（合计 ~15.5 GiB，24GB 4090 无需 offload）。
            if device == "cuda" and te_is_bnb:
                if getattr(pipe, "connectors", None) is not None:
                    pipe.connectors.to("cuda")
            # Gemma4-12B BF16 (22.28 GiB) + connectors (~7.5 GiB) 合计 ~30 GiB，直接 pipe.to("cuda")
            # 连 32GB RTX 5090 都会在 encode_prompt 算 logits 时 OOM；必须启用 offload 逐层/逐组件上卡。
            elif device == "cuda" and hasattr(pipe, "enable_sequential_cpu_offload"):
                pipe.enable_sequential_cpu_offload()
            elif device == "cuda" and hasattr(pipe, "enable_model_cpu_offload"):
                pipe.enable_model_cpu_offload()
            else:
                pipe.to(device)
            with torch.inference_mode():
                for entry in entries:
                    p_embeds, p_mask, n_embeds, n_mask = pipe.encode_prompt(
                        prompt=entry["prompt"],
                        negative_prompt=entry.get("negative_prompt") or None,
                        do_classifier_free_guidance=True,
                        device=device,
                    )
                    buf = io.BytesIO()
                    torch.save(
                        {
                            "prompt_embeds": p_embeds.detach().cpu(),
                            "prompt_attention_mask": p_mask.detach().cpu() if p_mask is not None else None,
                            "negative_prompt_embeds": n_embeds.detach().cpu() if n_embeds is not None else None,
                            "negative_prompt_attention_mask": n_mask.detach().cpu() if n_mask is not None else None,
                        },
                        buf,
                    )
                    encoded.append(buf.getvalue())
                    del p_embeds, p_mask, n_embeds, n_mask
        finally:
            if pipe is not None:
                remove_hooks = getattr(pipe, "remove_all_hooks", None)
                if callable(remove_hooks):
                    try:
                        remove_hooks()
                    except Exception:
                        pass
                remove_hooks = None
                _offload_pipeline_to_cpu(pipe)
            if te_override is not None:
                # device_map={"": 0} 挂载的 accelerate hook 可能形成循环引用；拆 hook 并释放局部引用后再清显存。
                try:
                    from accelerate.hooks import remove_hook_from_module

                    remove_hook_from_module(te_override, recurse=True)
                except Exception:
                    pass
            pipe = None
            te_override = None
            gc.collect()
            _free_torch_cuda()
        return encoded

    def preencode_batch(
        self,
        prompts: list[dict[str, str]],
        *,
        negative_prompt: str = "",
        privacy_mode: bool = False,
        has_nsfw_lora: bool = False,
        has_nsfw_model: bool = False,
        model_id: str = "ltx-2.5",
        assets: dict[str, Any] | None = None,
        log: Callable[[str], None] = print,
    ) -> list[Path]:
        merged_assets = self._merge_assets(assets)
        route_info = resolve_ltx_text_encoder_route(
            privacy_mode=privacy_mode,
            has_nsfw_lora=has_nsfw_lora,
            has_nsfw_model=has_nsfw_model,
            allow_cloud_api=not bool(merged_assets.get("forceOfflineTextEncoder", False)),
        )
        normalized: list[dict[str, str]] = []
        keys: list[str] = []
        missing_idx: list[int] = []
        for entry in prompts:
            p = str(entry.get("prompt") or "").strip()
            if not p:
                continue
            neg = str(entry.get("negative_prompt") or negative_prompt or "").strip()
            key = self.cond_cache.key_for(
                prompt=p,
                negative_prompt=neg,
                model_id=model_id or "ltx-2.5",
                offline=not bool(route_info["cloud_api_allowed"]),
            )
            normalized.append({"prompt": p, "negative_prompt": neg})
            keys.append(key)
            if not self.cond_cache.has(key):
                missing_idx.append(len(keys) - 1)

        if missing_idx:
            to_encode = [normalized[i] for i in missing_idx]
            encoded_bytes = self._encode_prompts_offline(
                to_encode,
                merged_assets,
                route_info=route_info,
                log=log,
            )
            for idx, raw in zip(missing_idx, encoded_bytes, strict=True):
                self.cond_cache.put_bytes(keys[idx], raw)
        return [self.cond_cache.path_for(k) for k in keys]

    def _load_transformer(
        self,
        tr_cls: Any,
        local_path: Path,
        *,
        weight_plan: dict[str, Any],
        diffusers_repo: str,
        torch: Any,
        gguf_cfg_cls: Any,
        log: Callable[[str], None],
    ) -> Any:
        """按权重格式装载 LTX-2.5 DiT。

        三条路径都可走 `LTX2VideoTransformer3DModel.from_single_file`（它注册在
        `SINGLE_FILE_LOADABLE_CLASSES`，内部用 `convert_ltx2_transformer_to_diffusers`
        处理 ComfyUI 的 `model.diffusion_model.*` 前缀）：

        - ``.gguf``：diffusers 的 GGUF 反量化，compute_dtype 固定 bf16；
        - ``nvfp4``：NVFP4 单文件要求 Blackwell FP4 Tensor Core，缺算子时在加载前拦下并给出明确提示，
          而不是让 diffusers 在反量化阶段抛出难以理解的 dtype 错误；
        - 其余 ``.safetensors``（FP8 / FP8-scaled / 自定义覆盖）：直接按 bf16 装载。
        """
        weight_format = str(weight_plan.get("weightFormat") or "")
        suffix = local_path.name.lower()

        _patch_ltx2_single_file_converter(log=log)

        if suffix.endswith(".gguf"):
            return tr_cls.from_single_file(
                str(local_path),
                quantization_config=gguf_cfg_cls(compute_dtype=torch.bfloat16),
                torch_dtype=torch.bfloat16,
                config=diffusers_repo,
                subfolder="transformer",
            )

        if weight_format == "nvfp4":
            caps = probe_accel_capabilities()
            if not caps.get("nvfp4_ready"):
                cc = caps.get("gpu_cc")
                raise LoadError(
                    "NVFP4 权重需要 Blackwell（sm_120+，RTX 5090 / RTX PRO 6000）的 FP4 Tensor Core，"
                    f"当前 GPU 算力={cc}。请改用 quantTier=q8_0 或 ud_q4_k_xl，或换租 5090 主机。"
                )
            try:
                import torchao  # noqa: F401
            except ImportError as exc:
                raise LoadError(
                    f"NVFP4 权重需要 torchao 提供 FP4 反量化算子：{exc}。"
                    "请在 Worker 镜像中安装 torchao，或改用 quantTier=q8_0 / ud_q4_k_xl。"
                ) from exc
            log(f"[ltx25] 装载 NVFP4 主干：{local_path.name}（Blackwell FP4 Tensor Core）")

        if weight_format != "nvfp4" and suffix.endswith(".safetensors"):
            try:
                fast_model = _try_load_ltx25_fp8_scaled_mm_model(
                    local_path,
                    tr_cls=tr_cls,
                    diffusers_repo=diffusers_repo,
                    compute_dtype=torch.bfloat16,
                    log=log,
                )
            except Exception as exc:
                log(f"[ltx25:fp8] WARN 原生 _scaled_mm 加载异常，回退 single_file：{exc}")
                fast_model = None
            if fast_model is not None:
                return fast_model

        return tr_cls.from_single_file(
            str(local_path),
            torch_dtype=torch.bfloat16,
            config=diffusers_repo,
            subfolder="transformer",
        )

    def _run_native_pipeline(
        self,
        *,
        job: Any,
        task: dict[str, Any],
        video_cfg: dict[str, Any],
        assets: dict[str, Any],
        cond_bytes: bytes,
        mode_cfg: dict[str, Any],
        weight_plan: dict[str, Any],
        loras: list[dict[str, Any]],
        custom_ckpt: dict[str, Any] | None,
        progress_cb: ProgressCallback | None,
        cancel_check: CancelCheck | None,
        log: Callable[[str], None],
    ) -> dict[str, Any]:
        try:
            import diffusers
            import torch
            from diffusers import GGUFQuantizationConfig
            from PIL import Image
        except ImportError as exc:
            raise LoadError(f"LTX-2.5 原生推理缺少 diffusers/torch/PIL 依赖：{exc}") from exc

        t2v_cls = getattr(diffusers, "LTX2Pipeline", None) or getattr(diffusers, "LTXPipeline", None)
        i2v_cls = getattr(diffusers, "LTX2ImageToVideoPipeline", None) or getattr(
            diffusers, "LTXImageToVideoPipeline", None
        )
        tr_cls = getattr(diffusers, "LTX2VideoTransformer3DModel", None) or getattr(
            diffusers, "LTXVideoTransformer3DModel", None
        )
        if t2v_cls is None or i2v_cls is None or tr_cls is None:
            raise LoadError("当前 diffusers 缺少 LTX2Pipeline / LTX2VideoTransformer3DModel")

        raw_width = int(video_cfg["width"])
        raw_height = int(video_cfg["height"])
        # LTX-2.5 VAE 空间压缩比为 32：兜底对齐到 32 的整数倍，避免 16 倍数（如 848x480）在 diffusers 抛 ValueError。
        width = max(256, int(round(raw_width / 32) * 32))
        height = max(256, int(round(raw_height / 32) * 32))
        if (width, height) != (raw_width, raw_height):
            log(f"[ltx25] 分辨率已对齐到 32 的倍数：{raw_width}x{raw_height} -> {width}x{height}")
        raw_frames = int(video_cfg["num_frames"])
        # LTX-2.5 时序 VAE 压缩比为 8：兜底对齐到 8k+1，避免手传 4k+1 在 diffusers 抛 ValueError。
        num_frames = max(17, int(round((raw_frames - 1) / 8) * 8 + 1))
        if num_frames != raw_frames:
            log(f"[ltx25] 帧数已对齐到 8k+1：{raw_frames} -> {num_frames}")
        fps = int(video_cfg.get("fps") or 24)
        steps = int(weight_plan.get("steps") or mode_cfg["steps"])
        cfg = float(weight_plan.get("cfg") or mode_cfg["cfg"])
        seed = int(task["seed"])
        diffusers_repo = str(assets.get("diffusersRepo") or "unsloth/LTX-2.5-FP8")

        cond_payload = torch.load(io.BytesIO(cond_bytes), map_location="cpu", weights_only=True)

        first_frame = None
        last_frame = None
        if isinstance(job.reference, dict) and job.reference.get("image_bytes"):
            from PIL import ImageOps

            with Image.open(io.BytesIO(job.reference["image_bytes"])) as img:
                first_frame = ImageOps.fit(
                    img.convert("RGB"), (width, height), method=Image.Resampling.LANCZOS
                )
        if isinstance(job.reference, dict) and job.reference.get("last_image_bytes"):
            from PIL import ImageOps

            with Image.open(io.BytesIO(job.reference["last_image_bytes"])) as img:
                last_frame = ImageOps.fit(
                    img.convert("RGB"), (width, height), method=Image.Resampling.LANCZOS
                )

        # LTX2Pipeline / LTX2ImageToVideoPipeline 都没有 last_image 参数；尾帧只能走
        # LTX2ConditionPipeline + LTX2VideoCondition(frames=..., index=-1)。这里明确拒绝，
        # 而不是把 last_image 塞进 kwargs 让 pipeline 抛 TypeError。
        if last_frame is not None:
            raise RequestError(
                "LTX-2.5 原生管线尚不支持尾帧条件（diffusers 的 LTX2Pipeline 无 last_image 接口）；"
                "请只传首帧，或改用支持首尾帧的 Wan 2.2 / MiniMax H3 卡片"
            )

        custom_id = _checkpoint_cache_id(custom_ckpt)
        tr_cfg = assets.get("transformer") or {}
        src = weight_plan.get("source") or {}
        ckpt_id = custom_id or f"{src.get('repo', '')}/{src.get('file', '')}"
        pipe_kind = "i2v" if first_frame is not None else "t2v"
        cache_key = (diffusers_repo, pipe_kind, str(weight_plan.get("weightFormat") or ""), ckpt_id)

        t_load = time.time()
        cache_hit = cache_key in self._pipe_cache
        if cache_hit:
            pipe = self._pipe_cache[cache_key]
            log(f"[ltx25] 命中常驻管线缓存（{pipe_kind}/{weight_plan.get('weightFormat')}），跳过重载")
        else:
            if self._pipe_cache:
                self.unload()
            if custom_ckpt is not None and custom_id:
                local_path = resolve_custom_checkpoint_path(custom_ckpt, cache_dir=self.cache_root, log=log)
                log(f"[ltx25] 命中自定义同架构底模覆盖：{local_path.name}")
            else:
                repo = str(src.get("repo") or tr_cfg.get("repo") or "unsloth/LTX-2.5-GGUF")
                filename = str(
                    src.get("file") or tr_cfg.get("file") or "distilled/ltx-2.5-22b-distilled-UD-Q4_K_XL.gguf"
                )
                local_path = download_file_chunked(
                    _hf_resolve_url(repo, filename),
                    self.cache_root / "models" / Path(filename).name,
                    sha256=tr_cfg.get("sha256"),
                    log=log,
                )

            transformer = self._load_transformer(
                tr_cls,
                local_path,
                weight_plan=weight_plan,
                diffusers_repo=diffusers_repo,
                torch=torch,
                gguf_cfg_cls=GGUFQuantizationConfig,
                log=log,
            )

            pipe_cls = i2v_cls if first_frame is not None else t2v_cls
            pipe_params = set(inspect.signature(pipe_cls.__init__).parameters)
            optional_blanks: dict[str, Any] = {
                k: None
                for k in ("text_encoder", "duration_head", "processor", "prompt_enhancer")
                if k in pipe_params
            }
            pipe = pipe_cls.from_pretrained(
                diffusers_repo,
                transformer=transformer,
                **optional_blanks,
                torch_dtype=torch.bfloat16,
                low_cpu_mem_usage=True,
            )
            if hasattr(pipe, "enable_model_cpu_offload"):
                pipe.enable_model_cpu_offload()
            self._pipe_cache[cache_key] = pipe

        load_seconds = round(time.time() - t_load, 3)

        caps = probe_accel_capabilities()
        accel_plan = resolve_video_plan(
            {"model": "ltx-2.5", "width": width, "height": height, "ffn_chunks": int(assets.get("ffnChunks") or 8)},
            capabilities=caps,
        )
        apply_video_runtime_opts(pipe, accel_plan, offload=False, log=log)
        enable_high_resolution_vae_guard(pipe, width, height, log=log)

        lora_maps: list[dict[str, list[LoraAdapterSpec]]] = []
        for entry in loras:
            l_path = resolve_lora_path(entry, cache_dir=self.cache_root, log=log)
            lora_maps.append(
                load_lora_adapters_from_safetensors(
                    l_path,
                    name=str(entry.get("name") or l_path.stem),
                    scale=float(entry.get("scale", 1.0)),
                )
            )
        handles = attach_runtime_lora_hooks(pipe.transformer, _merge_layer_adapters(*lora_maps)) if lora_maps else []
        self._active_handles = list(handles)

        # diffusers 的 callback_on_step_end 是 3 参签名 (pipe, step, timestep, callback_kwargs)——
        # 与 Wan 的 4 参形态不同，签名写错会在第一个去噪步就抛 TypeError。
        def _on_step(_pipe: Any, step_idx: int, _ts: Any, cb_kwargs: dict[str, Any]) -> dict[str, Any]:
            if cancel_check and cancel_check():
                raise RequestError("视频生成已取消")
            if progress_cb:
                progress_cb(step_idx + 1, steps, "denoise")
            return cb_kwargs

        try:
            generator = torch.Generator(device="cpu").manual_seed(seed)
            pipe_kwargs: dict[str, Any] = {
                "prompt_embeds": cond_payload["prompt_embeds"],
                "prompt_attention_mask": cond_payload.get("prompt_attention_mask"),
                # 始终透传已离线预编码的 negative_prompt_embeds：LTX2Pipeline 即使在
                # guidance_scale=1.0 时也可能因默认 audio_guidance_scale>1 触发 CFG，若此处
                # 传 None 会回落调 self.text_encoder（已卸载为 None）而报 AttributeError。
                "negative_prompt_embeds": cond_payload.get("negative_prompt_embeds"),
                "negative_prompt_attention_mask": cond_payload.get("negative_prompt_attention_mask"),
                "width": width,
                "height": height,
                "num_frames": num_frames,
                "frame_rate": float(fps),
                "num_inference_steps": steps,
                "guidance_scale": cfg,
                "generator": generator,
                "output_type": "pil",
                "callback_on_step_end": _on_step,
            }
            # 蒸馏底模（fast / bakedTurbo，CFG<=1.05）统一关闭音频 CFG / STG / modality guidance，
            # 避免重复引导发糊或触发双倍前向计算；8 步蒸馏按官方非均匀 DISTILLED_SIGMA_VALUES 采样。
            call_params = set(inspect.signature(pipe.__call__).parameters)
            is_distilled_recipe = cfg <= 1.05 or bool(weight_plan.get("bakedTurbo"))
            if is_distilled_recipe:
                for k, v in (
                    ("audio_guidance_scale", 1.0),
                    ("stg_scale", 0.0),
                    ("audio_stg_scale", 0.0),
                    ("modality_scale", 1.0),
                    ("audio_modality_scale", 1.0),
                ):
                    if k in call_params:
                        pipe_kwargs[k] = v

            # 官方蒸馏非均匀 sigma 序列（Lightricks LTX-2.5 8+3 两阶段配方；diffusers 约定不含末尾 0.0）
            s1_sigmas = [1.0, 0.99375, 0.9875, 0.98125, 0.975, 0.909375, 0.725, 0.421875]
            s2_sigmas = [0.909375, 0.725, 0.421875]
            image_crf = 18
            try:
                from diffusers.pipelines.ltx2.utils import (
                    DISTILLED_SIGMA_VALUES,
                    LTX2_5_IMAGE_CRF,
                    STAGE_2_DISTILLED_SIGMA_VALUES,
                )

                s1_sigmas = list(DISTILLED_SIGMA_VALUES)
                s2_sigmas = list(STAGE_2_DISTILLED_SIGMA_VALUES)
                image_crf = int(LTX2_5_IMAGE_CRF)
            except ImportError:
                pass

            if first_frame is not None and "image_crf" in call_params:
                pipe_kwargs["image_crf"] = image_crf

            if is_distilled_recipe and steps == len(s1_sigmas) and "sigmas" in call_params:
                pipe_kwargs["sigmas"] = s1_sigmas

            # 两阶段潜空间 2x 精修：由 video_cfg.two_stage 显式触发，或在蒸馏 8 步高分辨率（≥1024）下自动启用。
            use_two_stage = bool(video_cfg.get("two_stage")) or (
                is_distilled_recipe
                and steps >= 8
                and max(width, height) >= 1024
                and "sigmas" in call_params
                and "latents" in call_params
            )

            upsample_pipe_cls = getattr(diffusers, "LTX2LatentUpsamplePipeline", None)
            if use_two_stage and upsample_pipe_cls is not None and width >= 512 and height >= 512:
                from PIL import ImageOps
                from diffusers.pipelines.ltx2.latent_upsampler import LTX2LatentUpsamplerModel

                s1_w = max(256, ((width // 2) // 32) * 32)
                s1_h = max(256, ((height // 2) // 32) * 32)
                s2_w = s1_w * 2
                s2_h = s1_h * 2
                log(
                    f"[ltx25:2stage] Stage 1 ({s1_w}x{s1_h}, {len(s1_sigmas)} 步) -> "
                    f"2x Upsample -> Stage 2 ({s2_w}x{s2_h}, {len(s2_sigmas)} 步, noise_scale={s2_sigmas[0]})"
                )

                s1_kwargs = dict(pipe_kwargs)
                s1_kwargs["width"] = s1_w
                s1_kwargs["height"] = s1_h
                s1_kwargs["num_inference_steps"] = len(s1_sigmas)
                s1_kwargs["sigmas"] = s1_sigmas
                s1_kwargs["output_type"] = "latent"
                if first_frame is not None:
                    s1_kwargs["image"] = ImageOps.fit(
                        first_frame, (s1_w, s1_h), method=Image.Resampling.LANCZOS
                    )

                s1_out = pipe(**s1_kwargs)
                s1_video_latents = s1_out.frames
                s1_audio_latents = getattr(s1_out, "audio", None)

                upsampler = LTX2LatentUpsamplerModel.from_pretrained(
                    diffusers_repo,
                    subfolder="latent_upsampler",
                    torch_dtype=torch.bfloat16,
                )
                up_pipe = upsample_pipe_cls(vae=pipe.vae, latent_upsampler=upsampler)
                if hasattr(up_pipe, "vae") and hasattr(up_pipe.vae, "enable_tiling"):
                    up_pipe.vae.enable_tiling()
                if hasattr(up_pipe, "enable_model_cpu_offload") and torch.cuda.is_available():
                    up_pipe.enable_model_cpu_offload()
                else:
                    up_pipe.to("cuda" if torch.cuda.is_available() else "cpu")
                upsampled_latents = up_pipe(
                    latents=s1_video_latents,
                    output_type="latent",
                    return_dict=False,
                )[0]
                if getattr(pipe, "vae", None) is not None and torch.cuda.is_available():
                    pipe.vae.to("cpu")
                del up_pipe, upsampler, s1_video_latents, s1_out
                _free_torch_cuda()

                if hasattr(pipe, "vae") and hasattr(pipe.vae, "enable_tiling"):
                    pipe.vae.enable_tiling()
                s2_kwargs = dict(pipe_kwargs)
                # Stage 2 必须传 noise_scale=s2_sigmas[0] 对上采样后的干净潜码重新加噪，
                # 否则管线会把干净潜码当成 91% 噪声去噪，导致严重过曝发红与网格伪影。
                s2_kwargs.pop("width", None)
                s2_kwargs.pop("height", None)
                s2_kwargs["num_inference_steps"] = len(s2_sigmas)
                s2_kwargs["sigmas"] = s2_sigmas
                s2_kwargs["latents"] = upsampled_latents
                if "noise_scale" in call_params:
                    s2_kwargs["noise_scale"] = float(s2_sigmas[0])
                if s1_audio_latents is not None and "audio_latents" in call_params:
                    s2_kwargs["audio_latents"] = s1_audio_latents
                s2_kwargs["output_type"] = "pil"
                if first_frame is not None:
                    s2_kwargs["image"] = ImageOps.fit(
                        first_frame, (s2_w, s2_h), method=Image.Resampling.LANCZOS
                    )
                out = pipe(**s2_kwargs)
            else:
                if first_frame is not None:
                    pipe_kwargs["image"] = first_frame
                out = pipe(**pipe_kwargs)
            frames = list(out.frames[0]) if getattr(out, "frames", None) else []
            raw_audio = getattr(out, "audio", None)
            audio = raw_audio[0] if isinstance(raw_audio, (list, tuple)) and raw_audio else raw_audio
            if audio is not None and hasattr(audio, "detach") and hasattr(audio, "cpu"):
                audio = audio.detach().cpu()
            # 采样率来自 vocoder 配置，不是输出对象：LTX2PipelineOutput 只有 frames / audio 两个字段，
            # 且 pipeline 内部的 audio_sampling_rate 是 audio_vae 的 16 kHz mel 几何值，不是成品采样率。
            vocoder_cfg = getattr(getattr(pipe, "vocoder", None), "config", None)
            sampling_rate = int(getattr(vocoder_cfg, "output_sampling_rate", None) or 24000)
        finally:
            detach_runtime_lora_hooks(self._active_handles)
            self._active_handles = []
            # 无论成功、取消还是半途 OOM（例如 transformer.to("cuda") 搬到一半炸显存），
            # 必须把常驻管线的所有组件搬回 CPU 再清显存，避免 17+ GiB 权重钉死在 GPU 上污染下条任务。
            _offload_pipeline_to_cpu(pipe)
            _free_torch_cuda()

        if progress_cb:
            progress_cb(steps, steps, "vae_decode")
        return {
            "frames": frames,
            "audio": audio,
            "sampling_rate": sampling_rate,
            "cacheHit": cache_hit,
            "hasLastFrame": False,
            "customCheckpoint": bool(custom_id),
            "loadSeconds": load_seconds,
            "loraHooks": len(handles),
            "accelPlan": accel_plan.to_dict(),
            "weightPlan": weight_plan,
        }

    def generate(
        self,
        job: Any,
        *,
        progress_cb: ProgressCallback | None = None,
        cancel_check: CancelCheck | None = None,
        log: Callable[[str], None] = print,
    ) -> list[dict[str, Any]]:
        pipeline = job.pipeline if isinstance(job.pipeline, dict) else {}
        raw_video_cfg = pipeline.get("video")
        video_cfg: dict[str, Any] = raw_video_cfg if isinstance(raw_video_cfg, dict) else {}
        assets = self._merge_assets(video_cfg.get("assets"))
        tasks = list(job.tasks or [])
        if not tasks:
            raise RequestError("视频任务缺少有效的 task 条目")
        task = tasks[0]
        prompt = str(task.get("prompt") or "").strip()
        negative_prompt = str(task.get("negative_prompt") or "").strip()
        mode = str(video_cfg.get("mode") or "balanced").strip().lower()
        mode_cfg = LTX25_MODE_DEFAULTS.get(mode, LTX25_MODE_DEFAULTS["balanced"])
        fps = int(video_cfg.get("fps") or 24)
        model_id = str(video_cfg.get("model") or "ltx-2.5")

        loras = _collect_ltx_loras(video_cfg.get("loras"))
        custom_ckpt = _pick_ltx_custom_checkpoint(video_cfg.get("checkpoints"))
        caps = probe_accel_capabilities()
        quant_tier = video_cfg.get("quant_tier") or video_cfg.get("quantTier")

        # NSFW 双路线：`lora_on_base`（B1，主干 + 可选 LoRA）与 `fp8_scaled_turbo`（B2，
        # 预融合 DMD 4 步一体化底模）。只有 `ltx-2.5-nsfw` 卡片消费该字段；普通卡片忽略。
        nsfw_route = None
        if model_id == "ltx-2.5-nsfw":
            raw_route = video_cfg.get("nsfw_route") or video_cfg.get("nsfwRoute")
            nsfw_route = str(raw_route or "lora_on_base").strip().lower()
            if nsfw_route not in ("lora_on_base", "fp8_scaled_turbo"):
                raise RequestError(
                    f"不支持的 LTX-2.5 NSFW 路线：{nsfw_route!r}"
                    "（支持 lora_on_base / fp8_scaled_turbo）"
                )

        weight_plan = resolve_ltx25_weight_plan(
            assets,
            caps=caps,
            mode=mode,
            quant_tier=str(quant_tier) if quant_tier else None,
            custom_ckpt=custom_ckpt,
            nsfw_route=nsfw_route,
        )

        # B1 的默认 NSFW 适配器：资产里声明了才注入。当前没有任何 LTX-2.5 NSFW LoRA 适配器
        # 存在（PinkCherry 是全量微调权重，不是 LoRA），所以这里默认为空并如实记录。
        if nsfw_route == "lora_on_base":
            raw_default = assets.get("defaultNsfwLora") or LTX25_DEFAULT_NSFW_LORA
            if isinstance(raw_default, dict) and (raw_default.get("repo") or raw_default.get("url") or raw_default.get("path")):
                loras = [{**raw_default, "nsfw": True}, *loras]
            else:
                log("[ltx25:nsfw] lora_on_base 未配置默认 NSFW 适配器（社区暂无 LTX-2.5 NSFW LoRA）")

        # 预融合蒸馏底模命中时跳过外部蒸馏 LoRA，避免与内嵌 DMD 配方冲突。
        if weight_plan.get("skipDistillLora"):
            kept = [item for item in loras if not item.get("distill")]
            if len(kept) != len(loras):
                log("[ltx25] 命中预融合蒸馏底模，已跳过外部蒸馏 LoRA")
            loras = kept

        privacy_mode = bool(video_cfg.get("privacy_mode", False))
        has_nsfw_lora = any(bool(item.get("nsfw")) for item in loras)
        # NSFW 卡片与 Route B2 一律按 NSFW 模型处理：编码必须走本地离线路径，绝不上云。
        has_nsfw_model = bool(custom_ckpt and custom_ckpt.get("nsfw")) or nsfw_route is not None
        route_info = resolve_ltx_text_encoder_route(
            privacy_mode=privacy_mode,
            has_nsfw_lora=has_nsfw_lora,
            has_nsfw_model=has_nsfw_model,
            allow_cloud_api=not bool(assets.get("forceOfflineTextEncoder", False)),
        )

        if cancel_check and cancel_check():
            raise RequestError("视频生成已取消")

        if progress_cb:
            progress_cb(0, int(mode_cfg["steps"]), "text_encode")

        preencode_list = [{"prompt": prompt, "negative_prompt": negative_prompt}]
        extra_prompts = video_cfg.get("preencode_prompts") or []
        if isinstance(extra_prompts, list):
            for entry in extra_prompts:
                if isinstance(entry, dict) and str(entry.get("prompt") or "").strip():
                    preencode_list.append(
                        {
                            "prompt": str(entry["prompt"]).strip(),
                            "negative_prompt": str(entry.get("negative_prompt") or negative_prompt).strip(),
                        }
                    )

        cond_paths = self.preencode_batch(
            preencode_list,
            negative_prompt=negative_prompt,
            privacy_mode=privacy_mode,
            has_nsfw_lora=has_nsfw_lora,
            has_nsfw_model=has_nsfw_model,
            model_id=model_id,
            assets=assets,
            log=log,
        )
        cond_bytes = cond_paths[0].read_bytes()

        t_start = time.time()
        if self._pipeline_runner_fn is not None:
            run_report = self._pipeline_runner_fn(
                job=job,
                task=task,
                video_cfg=video_cfg,
                assets=assets,
                cond_bytes=cond_bytes,
                mode_cfg=mode_cfg,
                weight_plan=weight_plan,
                route_info=route_info,
                loras=loras,
                custom_ckpt=custom_ckpt,
                progress_cb=progress_cb,
                cancel_check=cancel_check,
                log=log,
            )
        else:
            run_report = self._run_native_pipeline(
                job=job,
                task=task,
                video_cfg=video_cfg,
                assets=assets,
                cond_bytes=cond_bytes,
                mode_cfg=mode_cfg,
                weight_plan=weight_plan,
                loras=loras,
                custom_ckpt=custom_ckpt,
                progress_cb=progress_cb,
                cancel_check=cancel_check,
                log=log,
            )

        frames = run_report.get("frames") or []
        audio = run_report.get("audio")
        if audio is not None:
            mp4_bytes = encode_frames_and_audio_to_mp4_bytes(
                frames,
                audio,
                fps=fps,
                sample_rate=int(run_report.get("sampling_rate") or 24000),
            )
        else:
            mp4_bytes = self._mp4_encoder_fn(frames, fps=fps)
        elapsed = round(time.time() - t_start, 3)
        raw_load = run_report.get("loadSeconds")
        load_sec = round(float(raw_load), 3) if isinstance(raw_load, (int, float)) and raw_load >= 0 else 0.0
        infer_sec = round(max(0.0, elapsed - load_sec), 3)

        return [
            {
                "video_bytes": mp4_bytes,
                "mime": "video/mp4",
                "seed": int(task["seed"]),
                "width": int(video_cfg["width"]),
                "height": int(video_cfg["height"]),
                "fps": fps,
                "num_frames": int(video_cfg["num_frames"]),
                "model": model_id,
                "backend": self.name,
                "mode": mode,
                "seconds": infer_sec,
                "load_seconds": load_sec,
                "elapsed_seconds": elapsed,
                "text_encoder_route": route_info,
                "weight_plan": weight_plan,
                "report": {k: v for k, v in run_report.items() if k not in ("frames", "audio")},
            }
        ]

    def release_vram(self) -> None:
        detach_runtime_lora_hooks(self._active_handles)
        self._active_handles = []
        for pipe in list(self._pipe_cache.values()):
            _offload_pipeline_to_cpu(pipe)
        _free_torch_cuda()

    def unload(self) -> None:
        detach_runtime_lora_hooks(self._active_handles)
        self._active_handles = []
        for pipe in list(self._pipe_cache.values()):
            remove_hooks = getattr(pipe, "remove_all_hooks", None)
            if callable(remove_hooks):
                try:
                    remove_hooks()
                except Exception:
                    pass
            remove_hooks = None
            _offload_pipeline_to_cpu(pipe)
        pipe = None
        self._pipe_cache.clear()
        gc.collect()
        _free_torch_cuda()

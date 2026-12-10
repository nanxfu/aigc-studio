"""Trusted MOSS adapter. Snapshot code and AutoModel remote code are disabled.

Upstream provenance and local modifications: vendor/MOSS_IMAGE_NOTICE.md.
Imports remain lazy so Worker startup and offline contract checks need no GPU.
"""

from pathlib import Path

from worker.text import opaque


def apply_moss_lora(transformer, lora_path, *, scale=1.0, log=print):
    """Fuse a Kohya/ComfyUI-format MOSS-Image LoRA safetensors file into transformer Linear weights."""
    import torch
    from safetensors.torch import load_file

    path = Path(lora_path)
    if not path.is_file():
        raise FileNotFoundError(f"MOSS-Image LoRA 权重不存在：{path}")
    state = load_file(str(path), device="cpu")
    pairs = {}
    alphas = {}
    for key, tensor in state.items():
        clean = key
        for prefix in ("diffusion_model.", "transformer."):
            if clean.startswith(prefix):
                clean = clean[len(prefix):]
                break
        if clean.endswith(".lora_down.weight"):
            pairs.setdefault(clean[: -len(".lora_down.weight")], {})["down"] = tensor
        elif clean.endswith(".lora_up.weight"):
            pairs.setdefault(clean[: -len(".lora_up.weight")], {})["up"] = tensor
        elif clean.endswith(".lora_A.weight"):
            pairs.setdefault(clean[: -len(".lora_A.weight")], {})["down"] = tensor
        elif clean.endswith(".lora_B.weight"):
            pairs.setdefault(clean[: -len(".lora_B.weight")], {})["up"] = tensor
        elif clean.endswith(".alpha"):
            alphas[clean[: -len(".alpha")]] = float(tensor.item())

    if not pairs:
        raise ValueError(f"MOSS-Image LoRA 文件未包含可识别的 LoRA 权重：{opaque(path.name)}")

    applied = 0
    missing = []
    with torch.no_grad():
        for module_name, pair in pairs.items():
            down = pair.get("down")
            up = pair.get("up")
            if down is None or up is None:
                raise ValueError(f"MOSS-Image LoRA 缺少成对权重：{module_name}")
            try:
                module = transformer.get_submodule(module_name)
            except AttributeError:
                missing.append(module_name)
                continue
            weight = getattr(module, "weight", None)
            if weight is None:
                missing.append(module_name)
                continue
            rank = int(down.shape[0])
            alpha = alphas.get(module_name, float(rank))
            factor = (alpha / rank) * float(scale)
            delta = (up.to(dtype=torch.float32) @ down.to(dtype=torch.float32)) * factor
            if delta.shape != weight.shape:
                raise ValueError(
                    f"MOSS-Image LoRA 形状不匹配：{module_name} 期望 {tuple(weight.shape)}，得到 {tuple(delta.shape)}"
                )
            weight.data.add_(delta.to(device=weight.device, dtype=weight.dtype))
            applied += 1

    if applied == 0:
        raise ValueError(f"MOSS-Image LoRA 未命中任何 transformer 层（示例缺失：{missing[:3]}）")
    log(f"[load] MOSS-Image LoRA 已融合 {applied} 层（scale={scale}，缺失={len(missing)}）：{opaque(path.name)}")
    return applied


def load_moss_pipeline(source, *, dtype, slg, scheduler_spec=None):
    import torch
    from diffusers import AutoencoderKLFlux2
    from transformers import AutoModel, AutoTokenizer
    from worker.inference.vendor.moss_image import MOSSImagePipeline, MOSSImageScheduler, MOSSImageTransformer

    root = Path(source)
    if not root.is_dir():
        raise ValueError("MOSS-Image 必须从已校验的本地快照加载")
    common = {"local_files_only": True}
    transformer = MOSSImageTransformer.from_pretrained(
        str(root / "transformer"), torch_dtype=dtype, use_safetensors=True, **common,
    ).eval()
    tokenizer = AutoTokenizer.from_pretrained(str(root / "tokenizer"), trust_remote_code=False, **common)
    text_encoder = AutoModel.from_pretrained(
        str(root / "text_encoder"), dtype=dtype, use_safetensors=True, trust_remote_code=False, **common,
    ).eval()
    vae = AutoencoderKLFlux2.from_pretrained(
        str(root / "vae"), torch_dtype=torch.float32, use_safetensors=True, **common,
    ).eval()
    config = MOSSImageScheduler.load_config(str(root / "scheduler"), **common)
    shift = (scheduler_spec or {}).get("shift", config.get("shift", 5.0))
    scheduler = MOSSImageScheduler.from_config(config, shift=shift)
    pipe = MOSSImagePipeline(transformer, scheduler, text_encoder, tokenizer, vae)
    pipe.uncond_skip_layers = (slg["layer"],) if slg["enabled"] else ()
    return pipe

"""Trusted MOSS adapter. Snapshot code and AutoModel remote code are disabled.

Upstream provenance and local modifications: vendor/MOSS_IMAGE_NOTICE.md.
Imports remain lazy so Worker startup and offline contract checks need no GPU.
"""

from pathlib import Path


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

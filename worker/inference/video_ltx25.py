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
    _checkpoint_cache_id,
    _free_torch_cuda,
    _hf_resolve_url,
    _merge_layer_adapters,
    _video_cache_root,
    download_file_chunked,
    encode_frames_to_mp4_bytes,
    load_lora_adapters_from_safetensors,
    resolve_custom_checkpoint_path,
    resolve_lora_path,
)

DEFAULT_LTX25_ASSETS: dict[str, Any] = {
    "backend": "ltx25",
    "diffusersRepo": "Lightricks/LTX-2.5-Diffusers",
    "quantFormat": "gguf",
    "transformer": {
        "repo": "unsloth/LTX-2.5-GGUF",
        "file": "distilled/ltx-2.5-22b-distilled-UD-Q4_K_XL.gguf",
        "sha256": None,
    },
    "textEncoder": {
        "repo": "unsloth/gemma-4-12b-it-GGUF",
        "file": "gemma-4-12b-it-IQ4_XS.gguf",
        "tokenizerRepo": "Lightricks/LTX-2.5-Diffusers",
        "sha256": None,
    },
    "vae": {
        "repo": "Lightricks/LTX-2.5-Diffusers",
        "subfolder": "vae",
        "sha256": None,
    },
    "ffnChunks": 8,
}

# LTX-2.5 三档推理配方：fast（蒸馏 8 步）/ balanced（16 步）/ quality（28 步）
LTX25_MODE_DEFAULTS: dict[str, dict[str, Any]] = {
    "fast": {"steps": 8, "cfg": 1.0, "label": "极速蒸馏（8 步）"},
    "balanced": {"steps": 16, "cfg": 3.0, "label": "均衡创作（16 步）"},
    "quality": {"steps": 28, "cfg": 3.5, "label": "高质精出（28 步）"},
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


class Ltx25VideoBackend:
    """LTX-2.5 开源音画一体视频推理后端（支持离线单测注入编码器与管线执行器）。"""

    name = "ltx25"
    model_ids = ("ltx-2.5",)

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

    def _encode_prompts_offline(
        self,
        entries: list[dict[str, str]],
        assets: dict[str, Any],
        *,
        route_info: dict[str, Any],
        log: Callable[[str], None],
    ) -> list[bytes]:
        if self._text_encoder_fn is not None:
            return self._text_encoder_fn(entries, {**assets, "routeInfo": route_info})

        try:
            import torch
            from diffusers import LTXPipeline
        except ImportError as exc:
            raise LoadError(f"LTX-2.5 离线文本编码缺少 torch/diffusers 依赖：{exc}") from exc

        diffusers_repo = str(assets.get("diffusersRepo") or "Lightricks/LTX-2.5-Diffusers")
        log(f"[ltx25:te] 文本编码路由={route_info['route']}，加载文本编码器：{diffusers_repo}")
        pipe = LTXPipeline.from_pretrained(
            diffusers_repo,
            transformer=None,
            vae=None,
            torch_dtype=torch.bfloat16,
            low_cpu_mem_usage=True,
        )
        device = "cuda" if torch.cuda.is_available() else "cpu"
        pipe.to(device)
        encoded: list[bytes] = []
        try:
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
        finally:
            del pipe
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

    def _run_native_pipeline(
        self,
        *,
        job: Any,
        task: dict[str, Any],
        video_cfg: dict[str, Any],
        assets: dict[str, Any],
        cond_bytes: bytes,
        mode_cfg: dict[str, Any],
        loras: list[dict[str, Any]],
        custom_ckpt: dict[str, Any] | None,
        progress_cb: ProgressCallback | None,
        cancel_check: CancelCheck | None,
        log: Callable[[str], None],
    ) -> dict[str, Any]:
        try:
            import torch
            from diffusers import GGUFQuantizationConfig, LTXImageToVideoPipeline, LTXPipeline, LTXVideoTransformer3DModel
            from PIL import Image
        except ImportError as exc:
            raise LoadError(f"LTX-2.5 原生推理缺少 diffusers/torch/PIL 依赖：{exc}") from exc

        width = int(video_cfg["width"])
        height = int(video_cfg["height"])
        num_frames = int(video_cfg["num_frames"])
        steps = int(mode_cfg["steps"])
        cfg = float(mode_cfg["cfg"])
        seed = int(task["seed"])
        diffusers_repo = str(assets.get("diffusersRepo") or "Lightricks/LTX-2.5-Diffusers")

        cond_payload = torch.load(io.BytesIO(cond_bytes), map_location="cpu", weights_only=True)

        first_frame = None
        last_frame = None
        if isinstance(job.reference, dict) and job.reference.get("image_bytes"):
            with Image.open(io.BytesIO(job.reference["image_bytes"])) as img:
                first_frame = img.convert("RGB").resize((width, height), Image.Resampling.LANCZOS)
        if isinstance(job.reference, dict) and job.reference.get("last_image_bytes"):
            with Image.open(io.BytesIO(job.reference["last_image_bytes"])) as img:
                last_frame = img.convert("RGB").resize((width, height), Image.Resampling.LANCZOS)

        custom_id = _checkpoint_cache_id(custom_ckpt)
        tr_cfg = assets.get("transformer") or {}
        ckpt_id = custom_id or f"{tr_cfg.get('repo')}/{tr_cfg.get('file')}"
        pipe_kind = "i2v" if first_frame is not None else "t2v"
        cache_key = (diffusers_repo, pipe_kind, ckpt_id)

        t_load = time.time()
        cache_hit = cache_key in self._pipe_cache
        if cache_hit:
            pipe = self._pipe_cache[cache_key]
            log(f"[ltx25] 命中常驻管线缓存（{pipe_kind}），跳过重载")
        else:
            if self._pipe_cache:
                self.unload()
            if custom_ckpt is not None and custom_id:
                local_path = resolve_custom_checkpoint_path(custom_ckpt, cache_dir=self.cache_root, log=log)
                log(f"[ltx25] 命中自定义同架构底模覆盖：{local_path.name}")
            else:
                repo = str(tr_cfg.get("repo") or "unsloth/LTX-2.5-GGUF")
                filename = str(tr_cfg.get("file") or "distilled/ltx-2.5-22b-distilled-UD-Q4_K_XL.gguf")
                local_path = download_file_chunked(
                    _hf_resolve_url(repo, filename),
                    self.cache_root / "models" / Path(filename).name,
                    sha256=tr_cfg.get("sha256"),
                    log=log,
                )

            if local_path.name.lower().endswith(".gguf"):
                transformer = LTXVideoTransformer3DModel.from_single_file(
                    str(local_path),
                    quantization_config=GGUFQuantizationConfig(compute_dtype=torch.bfloat16),
                    torch_dtype=torch.bfloat16,
                    config=diffusers_repo,
                    subfolder="transformer",
                )
            else:
                transformer = LTXVideoTransformer3DModel.from_single_file(
                    str(local_path),
                    torch_dtype=torch.bfloat16,
                    config=diffusers_repo,
                    subfolder="transformer",
                )

            pipe_cls = LTXImageToVideoPipeline if first_frame is not None else LTXPipeline
            pipe = pipe_cls.from_pretrained(
                diffusers_repo,
                transformer=transformer,
                text_encoder=None,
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
        apply_video_runtime_opts(pipe, accel_plan, log=log)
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
                "negative_prompt_embeds": cond_payload.get("negative_prompt_embeds") if cfg > 1.05 else None,
                "negative_prompt_attention_mask": cond_payload.get("negative_prompt_attention_mask") if cfg > 1.05 else None,
                "width": width,
                "height": height,
                "num_frames": num_frames,
                "num_inference_steps": steps,
                "guidance_scale": cfg,
                "generator": generator,
                "output_type": "pil",
                "callback_on_step_end": _on_step,
            }
            if first_frame is not None:
                pipe_kwargs["image"] = first_frame
            if last_frame is not None:
                pipe_kwargs["last_image"] = last_frame

            out = pipe(**pipe_kwargs)
            frames = list(out.frames[0]) if getattr(out, "frames", None) else []
        finally:
            detach_runtime_lora_hooks(self._active_handles)
            self._active_handles = []

        if progress_cb:
            progress_cb(steps, steps, "vae_decode")
        return {
            "frames": frames,
            "cacheHit": cache_hit,
            "hasLastFrame": last_frame is not None,
            "customCheckpoint": bool(custom_id),
            "loadSeconds": load_seconds,
            "loraHooks": len(handles),
            "accelPlan": accel_plan.to_dict(),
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
        privacy_mode = bool(video_cfg.get("privacy_mode", False))
        has_nsfw_lora = any(bool(item.get("nsfw")) for item in loras)
        has_nsfw_model = bool(custom_ckpt and custom_ckpt.get("nsfw"))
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
                loras=loras,
                custom_ckpt=custom_ckpt,
                progress_cb=progress_cb,
                cancel_check=cancel_check,
                log=log,
            )

        frames = run_report.get("frames") or []
        mp4_bytes = self._mp4_encoder_fn(frames, fps=fps)
        elapsed = round(time.time() - t_start, 3)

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
                "elapsed_seconds": elapsed,
                "text_encoder_route": route_info,
                "report": {k: v for k, v in run_report.items() if k != "frames"},
            }
        ]

    def release_vram(self) -> None:
        detach_runtime_lora_hooks(self._active_handles)
        self._active_handles = []
        _free_torch_cuda()

    def unload(self) -> None:
        detach_runtime_lora_hooks(self._active_handles)
        self._active_handles = []
        self._pipe_cache.clear()
        gc.collect()
        _free_torch_cuda()

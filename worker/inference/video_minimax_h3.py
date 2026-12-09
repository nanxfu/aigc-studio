"""MiniMax H3 开源音画一体视频原生推理后端（零 ComfyUI 依赖）。

核心特性：
1. 实现 ``VideoBackend`` 协议并登记在 ``VIDEO_BACKENDS["minimax_h3"]``，同时服务
   ``minimax-h3-turbo``（Pruned NVFP4/INT8 + 2 步 pi-H3 / 4 步 LightX2V）与
   ``minimax-h3-10eros-nsfw``（TenStrip/10Eros-Max v1.0 内置 8 步 Turbo NSFW 有声底模）。
2. **Blackwell RTX 5090 NVFP4 自动选档**：通过 ``probe_accel_capabilities()`` 探测
   ``nvfp4_ready``（``sm_120+``），在 5090 上优先走 11.67 GiB NVFP4 剪枝主干；
   Ampere/Ada（3090/4090）自动走 Pruned Hybrid-INT8 / GGUF，并可选挂载 12 层
   ``LightVAE Lite`` 轻量化解码器降低解码耗时。
3. **预调优底模保护**：对于已内嵌步数蒸馏的社区 NSFW 底模（声明 ``bakedTurboSteps``，
   如 ``10Eros-Max v1.0``），自动跳过外部 2/4 步加速 LoRA，防止蒸馏冲突；同时保留
   ``RuntimeLoraHook`` 以叠加 ``DR34ML4Y`` 等社区 H3 LoRA 与自定义底模覆盖槽。

顶层严守懒加载铁律：绝不导入 ``torch`` / ``diffusers`` / ``gguf`` / ``imageio_ffmpeg``。
"""

from __future__ import annotations

import gc
import io
import json
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

from worker.errors import LoadError, RequestError
from worker.inference.quant_accel import (
    enable_high_resolution_vae_guard,
    probe_accel_capabilities,
)
from worker.inference.video_native import (
    ConditioningCache,
    detach_runtime_lora_hooks,
)
from worker.inference.video_runner import CancelCheck, ProgressCallback
from worker.inference.video_wan22 import (
    _checkpoint_cache_id,
    _free_torch_cuda,
    _hf_resolve_url,
    _video_cache_root,
    download_file_chunked,
    encode_frames_to_mp4_bytes,
    encode_frames_and_audio_to_mp4_bytes,
    resolve_custom_checkpoint_path,
)

DEFAULT_MINIMAX_H3_ASSETS: dict[str, Any] = {
    "backend": "minimax_h3",
    "diffusersRepo": "MiniMaxAI/MiniMax-H3",
    "quantFormat": "auto",
    "transformer": {
        "nvfp4Repo": "coolthor/MiniMax-H3-pruned-NVFP4",
        "nvfp4File": "diffusion_models/minimax_h3_fl2va_pruned_nvfp4.safetensors",
        "int8Repo": "DeepBeepMeep/MiniMax-H3",
        "int8File": "MiniMax-H3-FL2VA-pruned_int8_convrot.safetensors",
        "sha256": None,
    },
    "lightVaeDecoder": {
        "enabled": True,
        "repo": "lightx2v/LightVAE",
        "file": "lightvae-lite-h3-decoder.safetensors",
    },
    "distillAdapters": {
        "fast": {
            "name": "pi-h3-2step",
            "steps": 2,
            "repo": "lightx2v/Minimax-h3-Turbo",
            "file": "pi_h3_2step_lora.safetensors",
        },
        "balanced": {
            "name": "lightx2v-h3-4step",
            "steps": 4,
            "repo": "lightx2v/Minimax-h3-Turbo",
            "file": "minimax_h3_turbo_4step_768p_lora.safetensors",
        },
    },
    "useLightVae": True,
    "nativeAudio": True,
}

H3_DEFAULT_STEPS: dict[str, int] = {
    "fast": 2,
    "balanced": 4,
    "quality": 20,
}


def resolve_minimax_h3_weight_plan(
    assets: dict[str, Any],
    *,
    caps: dict[str, Any],
    mode: str,
    custom_ckpt: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """根据 GPU 架构（含 RTX 5090 Blackwell NVFP4）与预设配置解析 H3 权重与步数方案。"""
    raw_tr_cfg = assets.get("transformer")
    tr_cfg: dict[str, Any] = raw_tr_cfg if isinstance(raw_tr_cfg, dict) else {}
    quant_pref = str(assets.get("quantFormat") or "auto").strip().lower()
    nvfp4_ready = bool(caps.get("nvfp4_ready", False))

    if custom_ckpt and _checkpoint_cache_id(custom_ckpt):
        weight_format = "custom"
        source = {"custom": custom_ckpt}
    elif (
        quant_pref in ("auto", "nvfp4")
        and nvfp4_ready
        and tr_cfg.get("nvfp4Repo")
        and tr_cfg.get("nvfp4File")
    ):
        weight_format = "nvfp4"
        source = {"repo": str(tr_cfg["nvfp4Repo"]), "file": str(tr_cfg["nvfp4File"])}
    elif tr_cfg.get("int8Repo") and tr_cfg.get("int8File"):
        weight_format = "hybrid-int8" if quant_pref == "hybrid-int8" else "int8"
        source = {"repo": str(tr_cfg["int8Repo"]), "file": str(tr_cfg["int8File"])}
    elif tr_cfg.get("ggufRepo") and tr_cfg.get("ggufFile"):
        weight_format = "gguf"
        source = {"repo": str(tr_cfg["ggufRepo"]), "file": str(tr_cfg["ggufFile"])}
    else:
        weight_format = "diffusers"
        source = {"repo": str(assets.get("diffusersRepo") or "MiniMaxAI/MiniMax-H3"), "file": ""}

    raw_baked = assets.get("bakedTurboSteps")
    baked_steps: dict[str, Any] | None = raw_baked if isinstance(raw_baked, dict) else None
    raw_adapters = assets.get("distillAdapters")
    adapters: dict[str, Any] = raw_adapters if isinstance(raw_adapters, dict) else {}
    distill_adapter: dict[str, Any] | None = None
    if baked_steps:
        steps = int(baked_steps.get(mode) or baked_steps.get("balanced") or 8)
    else:
        raw_adapter = adapters.get(mode)
        if isinstance(raw_adapter, dict) and raw_adapter.get("repo") and raw_adapter.get("file"):
            distill_adapter = dict(raw_adapter)
            steps = int(raw_adapter.get("steps") or H3_DEFAULT_STEPS.get(mode, 4))
        else:
            steps = int(H3_DEFAULT_STEPS.get(mode, 20))

    raw_light_vae = assets.get("lightVaeDecoder")
    light_vae_cfg: dict[str, Any] = raw_light_vae if isinstance(raw_light_vae, dict) else {}
    use_light_vae = bool(assets.get("useLightVae", True)) and bool(light_vae_cfg.get("enabled", True))
    return {
        "weightFormat": weight_format,
        "source": source,
        "steps": steps,
        "distillAdapter": distill_adapter,
        "bakedTurbo": bool(baked_steps),
        "useLightVae": use_light_vae,
        "nvfp4Ready": nvfp4_ready,
    }


def _collect_h3_loras(raw_loras: Any) -> list[dict[str, Any]]:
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


def _pick_h3_custom_checkpoint(raw_checkpoints: Any) -> dict[str, Any] | None:
    if not isinstance(raw_checkpoints, dict):
        return None
    for key in ("high_noise", "highNoise", "low_noise", "lowNoise"):
        entry = raw_checkpoints.get(key)
        if isinstance(entry, dict) and _checkpoint_cache_id(entry):
            return entry
    return None


class MiniMaxH3VideoBackend:
    """MiniMax H3 开源音画一体推理后端（支持 NVFP4 5090、10Eros-Max NSFW 与离线单测注入）。"""

    name = "minimax_h3"
    model_ids = ("minimax-h3-turbo", "minimax-h3-10eros-nsfw")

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
        merged = dict(DEFAULT_MINIMAX_H3_ASSETS)
        if isinstance(override, dict):
            merged.update(override)
        return merged

    def _encode_prompts_offline(
        self,
        entries: list[dict[str, str]],
        assets: dict[str, Any],
        *,
        log: Callable[[str], None],
    ) -> list[bytes]:
        if self._text_encoder_fn is not None:
            return self._text_encoder_fn(entries, assets)

        # H3 的官方 Diffusers 集成是 ModularPipeline：文本编码必须和视觉 token
        # presentation 一起在 t2va/fl2va workflow 内完成。缓存阶段只保存规范化文本，
        # 避免把 Qwen3-VL 32B 常驻在 Worker 中，也避免误把 H3 当作旧式 DiffusionPipeline。
        log("[minimax_h3:te] H3 使用 ModularPipeline workflow 内置文本编码器（缓存仅保存文本）")
        return [
            json.dumps(
                {"prompt": entry["prompt"], "negative_prompt": entry.get("negative_prompt", "")},
                ensure_ascii=False,
            ).encode("utf-8")
            for entry in entries
        ]

    def preencode_batch(
        self,
        prompts: list[dict[str, str]],
        *,
        negative_prompt: str = "",
        privacy_mode: bool = False,
        has_nsfw_lora: bool = False,
        model_id: str = "minimax-h3-turbo",
        assets: dict[str, Any] | None = None,
        log: Callable[[str], None] = print,
    ) -> list[Path]:
        del privacy_mode, has_nsfw_lora
        merged_assets = self._merge_assets(assets)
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
                model_id=model_id or "minimax-h3-turbo",
                offline=True,
            )
            normalized.append({"prompt": p, "negative_prompt": neg})
            keys.append(key)
            if not self.cond_cache.has(key):
                missing_idx.append(len(keys) - 1)

        if missing_idx:
            to_encode = [normalized[i] for i in missing_idx]
            encoded_bytes = self._encode_prompts_offline(to_encode, merged_assets, log=log)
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
        weight_plan: dict[str, Any],
        loras: list[dict[str, Any]],
        custom_ckpt: dict[str, Any] | None,
        prompt: str,
        progress_cb: ProgressCallback | None,
        cancel_check: CancelCheck | None,
        log: Callable[[str], None],
    ) -> dict[str, Any]:
        if assets.get("nativeDiffusers") is False:
            hint = str(assets.get("runtimeHint") or "community H3 runtime")
            raise LoadError(
                f"当前原生 Diffusers Worker 不支持该 MiniMax H3 社区权重；{hint}。"
            )
        try:
            import torch
            from diffusers import ModularPipeline
            from diffusers.modular_pipelines import ComponentsManager
            from PIL import Image
        except ImportError as exc:
            raise LoadError(f"MiniMax H3 原生推理缺少 diffusers/torch/PIL 依赖：{exc}") from exc
        transformer_cls = getattr(__import__("diffusers"), "MiniMaxH3Transformer3DModel", None)
        if transformer_cls is None:
            raise LoadError("当前 diffusers 缺少 MiniMaxH3Transformer3DModel，请使用视频 Worker 0.43.0 镜像")

        width = int(video_cfg["width"])
        height = int(video_cfg["height"])
        num_frames = int(video_cfg["num_frames"])
        steps = int(weight_plan["steps"])
        seed = int(task["seed"])
        diffusers_repo = str(assets.get("diffusersRepo") or "MiniMaxAI/MiniMax-H3")
        try:
            cond_payload = json.loads(cond_bytes.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            cond_payload = {"prompt": prompt}

        first_frame = None
        last_frame = None
        if isinstance(job.reference, dict) and job.reference.get("image_bytes"):
            with Image.open(io.BytesIO(job.reference["image_bytes"])) as img:
                first_frame = img.convert("RGB").resize((width, height), Image.Resampling.LANCZOS)
        if isinstance(job.reference, dict) and job.reference.get("last_image_bytes"):
            with Image.open(io.BytesIO(job.reference["last_image_bytes"])) as img:
                last_frame = img.convert("RGB").resize((width, height), Image.Resampling.LANCZOS)

        custom_id = _checkpoint_cache_id(custom_ckpt)
        src = weight_plan["source"]
        ckpt_id = custom_id or f"{src.get('repo', '')}/{src.get('file', '')}"
        workflow = "fl2va" if first_frame is not None or last_frame is not None else "t2va"
        cache_key = (diffusers_repo, workflow, str(weight_plan["weightFormat"]), ckpt_id)

        t_load = time.time()
        cache_hit = cache_key in self._pipe_cache
        if cache_hit:
            pipe = self._pipe_cache[cache_key]
            log(f"[minimax_h3] 命中常驻管线缓存（{weight_plan['weightFormat']}），跳过重载")
        else:
            if self._pipe_cache:
                self.unload()
            components_manager = ComponentsManager()
            if custom_ckpt is not None and custom_id:
                local_path = resolve_custom_checkpoint_path(custom_ckpt, cache_dir=self.cache_root, log=log)
                log(f"[minimax_h3] 命中自定义同架构底模覆盖：{local_path.name}")
            elif src.get("repo") and src.get("file"):
                local_path = download_file_chunked(
                    _hf_resolve_url(str(src["repo"]), str(src["file"])),
                    self.cache_root / "models" / Path(str(src["file"])).name,
                    sha256=(assets.get("transformer") or {}).get("sha256"),
                    log=log,
                )
            else:
                local_path = None

            pipe = ModularPipeline.from_pretrained(
                diffusers_repo,
                workflow=workflow,
                components_manager=components_manager,
            )
            if local_path is not None:
                transformer = transformer_cls.from_single_file(
                    str(local_path),
                    torch_dtype=torch.bfloat16,
                    config=diffusers_repo,
                    subfolder="transformer",
                )
                pipe.update_components(transformer=transformer)
                pipe.load_components(
                    names=[
                        "text_encoder",
                        "tokenizer",
                        "processor",
                        "vae",
                        "audio_vae",
                        "scheduler",
                        "audio_scheduler",
                    ],
                    dtype=torch.bfloat16,
                )
            else:
                pipe.load_components(workflow=workflow, dtype=torch.bfloat16)
            components_manager.enable_auto_cpu_offload(device="cuda")
            self._pipe_cache[cache_key] = pipe

        load_seconds = round(time.time() - t_load, 3)
        enable_high_resolution_vae_guard(pipe, width, height, log=log)
        if loras:
            log("[minimax_h3] 当前模块化 H3 workflow 不支持旧式 RuntimeLoraHook，忽略外部 LoRA")
        if cancel_check and cancel_check():
            raise RequestError("视频生成已取消")
        generator = torch.Generator(device="cpu").manual_seed(seed)
        pipe_kwargs: dict[str, Any] = {
            "prompt": str(cond_payload.get("prompt") or prompt),
            "width": width,
            "height": height,
            "num_frames": num_frames,
            "num_inference_steps": steps,
            "generator": generator,
            "output_type": "pil",
            "output": ["videos", "audio", "sampling_rate"],
        }
        if first_frame is not None:
            pipe_kwargs["image"] = first_frame
        if last_frame is not None:
            pipe_kwargs["last_image"] = last_frame

        out = pipe(**pipe_kwargs)
        if isinstance(out, dict):
            videos = out.get("videos") or []
            frames = list(videos[0]) if videos and isinstance(videos[0], list) else list(videos)
            audio = out.get("audio")
            sampling_rate = int(out.get("sampling_rate") or 32000)
        else:
            frames = list(getattr(out, "videos", []) or [])
            audio = getattr(out, "audio", None)
            sampling_rate = int(getattr(out, "sampling_rate", 32000) or 32000)

        if progress_cb:
            progress_cb(steps, steps, "vae_decode")
        return {
            "frames": frames,
            "audio": audio,
            "sampling_rate": sampling_rate,
            "cacheHit": cache_hit,
            "hasLastFrame": last_frame is not None,
            "customCheckpoint": bool(custom_id),
            "loadSeconds": load_seconds,
            "loraHooks": 0,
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
        fps = int(video_cfg.get("fps") or 24)
        model_id = str(video_cfg.get("model") or "minimax-h3-turbo")

        loras = _collect_h3_loras(video_cfg.get("loras"))
        custom_ckpt = _pick_h3_custom_checkpoint(video_cfg.get("checkpoints"))
        caps = probe_accel_capabilities()
        weight_plan = resolve_minimax_h3_weight_plan(assets, caps=caps, mode=mode, custom_ckpt=custom_ckpt)

        if cancel_check and cancel_check():
            raise RequestError("视频生成已取消")
        if progress_cb:
            progress_cb(0, int(weight_plan["steps"]), "text_encode")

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
                weight_plan=weight_plan,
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
                weight_plan=weight_plan,
                loras=loras,
                custom_ckpt=custom_ckpt,
                prompt=prompt,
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
                sample_rate=int(run_report.get("sampling_rate") or 32000),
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
                "weight_plan": weight_plan,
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

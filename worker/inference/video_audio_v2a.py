"""离线开源 Video-to-Audio (V2A) 拟音与配音后处理模块（MMAudio，零 ComfyUI 依赖）。

用于为无声开源视频后端（如 Wan 2.2 Rapid AIO / Wan 2.2 I2V A14B）在视频生成结束并释放
主干显存后，在同一张 GPU 上离线合成音画同步的 44.1kHz 音轨，并通过 ``ffmpeg -c:v copy``
无损混流回 MP4。

支持挂载自定义社区无审查 V2A 权重覆盖（``.safetensors`` / ``.pth`` / ``.pt``），支持本地路径、
直链 URL 或 Hugging Face ``repo + file``，严格遵守 Worker 懒加载铁律：顶层绝不导入
``torch`` / ``torchaudio`` / ``mmaudio`` / ``imageio_ffmpeg``。
"""

from __future__ import annotations

import hashlib
import os
import shutil
import subprocess
import time
import urllib.request
from collections.abc import Callable
from pathlib import Path
from typing import Any

from worker.errors import RequestError
from worker.text import opaque

DEFAULT_V2A_BACKEND = "mmaudio"
DEFAULT_V2A_VARIANT = "large_44k_v2"
SUPPORTED_V2A_VARIANTS: tuple[str, ...] = (
    "small_16k",
    "small_44k",
    "medium_44k",
    "large_44k",
    "large_44k_v2",
)
SUPPORTED_V2A_CHECKPOINT_EXTS: tuple[str, ...] = (".safetensors", ".pth", ".pt")
DEFAULT_V2A_STEPS = 25
DEFAULT_V2A_CFG_STRENGTH = 4.5
DEFAULT_V2A_SAMPLE_RATE = 44100

# 与 shared/video-audio.js 的 V2A_AUDIO_PRESETS 同口径：preset → variant / checkpoint / 默认负面词。
# Worker 独立于 Host 部署，不能 import JS，这里保留一份最小副本。
V2A_AUDIO_PRESETS: dict[str, dict[str, Any]] = {
    "generic": {"variant": "large_44k_v2", "checkpoint": None, "negative_prompt": ""},
    "nsfw_mm": {
        "variant": "large_44k",
        "checkpoint": {
            "name": "NSFW_MM · large_44k",
            "repo": "GiorgioV/NSFW_MM",
            "file": "mmaudio_large_44k_nsfw_gold_8.5k_final_fp16.safetensors",
            "sha256": "f30ab5d3aa0add25fa6c5894a00fa72bad28673125a1618e1c082b70ed7b573a",
            "nsfw": True,
        },
        "negative_prompt": "singing, music, talking",
    },
    "custom": {"variant": "large_44k_v2", "checkpoint": None, "negative_prompt": ""},
}


def _v2a_cache_dir() -> Path:
    root = Path(os.environ.get("AIGC_V2A_CACHE_DIR") or (Path.home() / ".cache" / "aigc-studio" / "v2a"))
    root.mkdir(parents=True, exist_ok=True)
    return root


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _verify_sha256_if_present(path: Path, expected: str | None) -> None:
    wanted = str(expected or "").strip().lower()
    if not wanted:
        return
    actual = _sha256_file(path).lower()
    if actual != wanted:
        raise RequestError(f"V2A 权重校验失败（sha256 不匹配）：期望 {wanted[:12]}…，实际 {actual[:12]}…")


def resolve_v2a_checkpoint_path(
    checkpoint: dict[str, Any] | None,
    *,
    log: Callable[[str], None] = print,
) -> Path | None:
    """将自定义 V2A 权重条目解析为本地文件路径（支持 path / url / repo+file）。"""
    if not isinstance(checkpoint, dict):
        return None
    local_path = str(checkpoint.get("path") or "").strip()
    url = str(checkpoint.get("url") or "").strip()
    repo = str(checkpoint.get("repo") or "").strip()
    filename = str(checkpoint.get("file") or "").strip()
    expected_sha = str(checkpoint.get("sha256") or "").strip() or None

    if local_path:
        target = Path(local_path).expanduser()
        if not target.is_file():
            raise RequestError(f"自定义 V2A 权重文件不存在：{target}")
        if target.suffix.lower() not in SUPPORTED_V2A_CHECKPOINT_EXTS:
            raise RequestError(
                f"自定义 V2A 权重扩展名不受支持：{target.suffix}（支持 {', '.join(SUPPORTED_V2A_CHECKPOINT_EXTS)}）"
            )
        _verify_sha256_if_present(target, expected_sha)
        return target

    if repo and filename:
        from huggingface_hub import hf_hub_download

        log(f"[v2a] 正在从 Hugging Face 拉取自定义配音权重：{opaque(repo + '/' + filename)}")
        downloaded = Path(hf_hub_download(repo_id=repo, filename=filename))
        _verify_sha256_if_present(downloaded, expected_sha)
        return downloaded

    if url:
        cache_dir = _v2a_cache_dir()
        url_hash = hashlib.sha256(url.encode("utf-8")).hexdigest()[:16]
        raw_name = Path(url.split("?", 1)[0]).name or "custom_v2a.pth"
        ext = Path(raw_name).suffix.lower()
        if ext not in SUPPORTED_V2A_CHECKPOINT_EXTS:
            ext = ".pth"
            raw_name = f"{raw_name}{ext}"
        dest = cache_dir / f"{url_hash}-{raw_name}"
        if not dest.is_file():
            log(f"[v2a] 正在下载自定义配音权重：{opaque(url)}")
            tmp_dest = dest.with_suffix(dest.suffix + ".part")
            req = urllib.request.Request(url, headers={"User-Agent": "aigc-studio-worker/1.0"})
            with urllib.request.urlopen(req, timeout=180) as resp, tmp_dest.open("wb") as out:
                shutil.copyfileobj(resp, out)
            tmp_dest.replace(dest)
        _verify_sha256_if_present(dest, expected_sha)
        return dest

    return None


def resolve_v2a_audio_config(audio_cfg: dict[str, Any]) -> dict[str, Any]:
    """把请求里的配音配置收敛成「预设 → variant / checkpoint / 负面词」。

    `nsfw_mm` 固定绑定 `large_44k`：社区权重是 large_44k 架构的微调，
    与 `large_44k_v2` 的模块形状不兼容，混用会在 `load_weights` 时键不匹配。
    用户手填的负面词优先于预设默认值；`custom` 沿用请求自带的权重与 variant。
    """
    preset_id = str(audio_cfg.get("preset") or "").strip().lower()
    preset = V2A_AUDIO_PRESETS.get(preset_id)
    requested_variant = str(audio_cfg.get("variant") or "").strip()
    raw_checkpoint = audio_cfg.get("checkpoint")
    checkpoint = raw_checkpoint if isinstance(raw_checkpoint, dict) else None
    if preset is None:
        preset_id = "custom" if checkpoint else "generic"
        preset = V2A_AUDIO_PRESETS[preset_id]
    if preset_id == "nsfw_mm":
        variant = "large_44k"
        checkpoint = dict(preset["checkpoint"] or {})
    else:
        variant = requested_variant or str(preset["variant"])
    if variant not in SUPPORTED_V2A_VARIANTS:
        raise RequestError(f"MMAudio 不支持变体 {variant!r}（支持 {', '.join(SUPPORTED_V2A_VARIANTS)}）")
    user_negative = str(audio_cfg.get("negative_prompt") or audio_cfg.get("negativePrompt") or "").strip()
    negative_prompt = user_negative or str(preset["negative_prompt"] or "")
    return {
        "preset": preset_id,
        "variant": variant,
        "checkpoint": checkpoint,
        "negative_prompt": negative_prompt,
    }


def _resolve_ffmpeg_exe() -> str:
    env_exe = os.environ.get("FFMPEG_BINARY")
    if env_exe and Path(env_exe).is_file():
        return env_exe
    found = shutil.which("ffmpeg")
    if found:
        return found
    try:
        import imageio_ffmpeg

        exe = imageio_ffmpeg.get_ffmpeg_exe()
        if exe:
            return str(exe)
    except Exception:
        pass
    raise RuntimeError("未找到可用的 ffmpeg 可执行文件（请安装 ffmpeg 或 imageio-ffmpeg）")


def _write_pcm16_wav(path: Path, pcm_mono_or_stereo: Any, sample_rate: int) -> None:
    """将 float32 [-1, 1] 或 numpy/list 音频写入 16-bit PCM WAV（不强依赖 torchaudio）。"""
    import struct
    import wave

    if hasattr(pcm_mono_or_stereo, "detach"):
        pcm_mono_or_stereo = pcm_mono_or_stereo.detach().cpu().float().numpy()

    try:
        import numpy as np

        arr = np.asarray(pcm_mono_or_stereo, dtype=np.float32)
        if arr.ndim == 1:
            channels = 1
            interleaved = arr
        elif arr.ndim == 2:
            # 支持 (C, T) 或 (T, C)：通道数通常 <= 2
            if arr.shape[0] <= 2 and arr.shape[1] > 2:
                arr = arr.T
            channels = int(arr.shape[1])
            interleaved = arr.reshape(-1)
        else:
            arr = arr.reshape(-1)
            channels = 1
            interleaved = arr
        clipped = np.clip(interleaved, -1.0, 1.0)
        pcm16 = (clipped * 32767.0).astype("<i2").tobytes()
    except ImportError:
        channels = 1
        samples = [max(-1.0, min(1.0, float(x))) for x in pcm_mono_or_stereo]
        pcm16 = struct.pack(f"<{len(samples)}h", *[int(s * 32767.0) for s in samples])

    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(2)
        wf.setframerate(int(sample_rate))
        wf.writeframes(pcm16)


def mux_audio_into_mp4_bytes(
    mp4_bytes: bytes,
    wav_bytes: bytes,
    *,
    ffmpeg_exe: str | None = None,
) -> bytes:
    """使用 ``ffmpeg -c:v copy`` 将 WAV 音轨无损混流进已有 MP4 字节流。"""
    exe = ffmpeg_exe or _resolve_ffmpeg_exe()
    from worker.infra.ephemeral import ephemeral_dir

    with ephemeral_dir("aigc-v2a-") as work:
        in_mp4 = work.path("input.mp4")
        in_wav = work.path("audio.wav")
        out_mp4 = work.path("output.mp4")
        Path(in_mp4).write_bytes(mp4_bytes)
        Path(in_wav).write_bytes(wav_bytes)
        cmd = [
            exe,
            "-y",
            # 输入输出都可能是指向 memfd 的链接（没有后缀可供探测）：全部显式声明格式。
            "-f",
            "mp4",
            "-i",
            str(in_mp4),
            "-f",
            "wav",
            "-i",
            str(in_wav),
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-c:v",
            "copy",
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-shortest",
            "-movflags",
            "+faststart",
            "-f",
            "mp4",
            str(out_mp4),
        ]
        proc = subprocess.run(
            cmd, capture_output=True, text=True, check=False, pass_fds=work.fds()
        )
        if proc.returncode != 0 or out_mp4.stat().st_size == 0:
            stderr_tail = (proc.stderr or "").strip()[-400:]
            raise RuntimeError(f"ffmpeg 音画混流失败（exit={proc.returncode}）：{stderr_tail}")
        return work.read_bytes("output.mp4")


def _free_torch_cuda() -> None:
    try:
        import gc

        gc.collect()
        import torch

        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


class MmaudioFoleyBackend:
    """基于 MMAudio 的离线 Video-to-Audio 拟音/配音推理器。

    - 默认加载开源 MIT 协议的 ``large_44k_v2``（44.1kHz，无云端 API、无审查拦截）；
    - 若传入 ``checkpoint``（本地路径 / URL / HF repo+file），会将该权重 state dict
      覆盖加载到 MMAudio 主干网络（支持社区微调的无审查拟音/人声 checkpoint）；
    - 推理完毕后由调用方或 ``unload()`` 释放显存。
    """

    def __init__(self) -> None:
        self._loaded_key: tuple[str, str] | None = None
        self._net: Any = None
        self._feature_utils: Any = None
        self._seq_cfg: Any = None

    def _ensure_loaded(
        self,
        *,
        variant: str,
        checkpoint_path: Path | None,
        device: str,
        log: Callable[[str], None],
    ) -> tuple[Any, Any, Any]:
        ckpt_key = str(checkpoint_path.resolve()) if checkpoint_path else ""
        cache_key = (variant, ckpt_key)
        if self._loaded_key == cache_key and self._net is not None:
            return self._net, self._feature_utils, self._seq_cfg

        self.unload()

        try:
            import torch
            from mmaudio.eval_utils import all_model_cfg
            from mmaudio.model.networks import get_my_mmaudio
            from mmaudio.model.utils.features_utils import FeaturesUtils
        except ImportError as exc:
            raise RuntimeError(
                "未安装 MMAudio 运行时（请执行 pip install mmaudio 或 git+https://github.com/hkchengrex/MMAudio.git）"
            ) from exc

        if variant not in all_model_cfg:
            raise RequestError(f"MMAudio 不支持变体 {variant!r}（支持 {', '.join(sorted(all_model_cfg))}）")

        model_cfg = all_model_cfg[variant]
        model_cfg.download_if_needed()
        seq_cfg = model_cfg.seq_cfg

        dtype = torch.bfloat16 if device.startswith("cuda") and torch.cuda.is_bf16_supported() else torch.float32
        net = get_my_mmaudio(model_cfg.model_name).to(device, dtype).eval()

        weights_to_load = checkpoint_path or Path(model_cfg.model_path)
        log(f"[v2a] 加载 MMAudio ({variant}) 权重：{weights_to_load}")
        if weights_to_load.suffix.lower() == ".safetensors":
            from safetensors.torch import load_file as load_safetensors

            state_dict = load_safetensors(str(weights_to_load), device=device)
        else:
            state_dict = torch.load(str(weights_to_load), map_location=device, weights_only=True)
            if isinstance(state_dict, dict) and "state_dict" in state_dict and isinstance(state_dict["state_dict"], dict):
                state_dict = state_dict["state_dict"]
        net.load_weights(state_dict)

        feature_utils = FeaturesUtils(
            tod_vae_ckpt=model_cfg.vae_path,
            synchformer_ckpt=model_cfg.synchformer_ckpt,
            enable_conditions=True,
            mode=model_cfg.mode,
            bigvgan_vocoder_ckpt=model_cfg.bigvgan_16k_path,
            need_vae_encoder=False,
        )
        feature_utils = feature_utils.to(device, dtype).eval()

        self._loaded_key = cache_key
        self._net = net
        self._feature_utils = feature_utils
        self._seq_cfg = seq_cfg
        return net, feature_utils, seq_cfg

    def synthesize_wav_bytes(
        self,
        mp4_bytes: bytes,
        *,
        prompt: str = "",
        negative_prompt: str = "",
        duration: float = 5.0,
        variant: str = DEFAULT_V2A_VARIANT,
        steps: int = DEFAULT_V2A_STEPS,
        cfg_strength: float = DEFAULT_V2A_CFG_STRENGTH,
        seed: int = 42,
        checkpoint: dict[str, Any] | None = None,
        log: Callable[[str], None] = print,
    ) -> tuple[bytes, int]:
        """对单个 MP4 字节流离线推理音画同步音轨，返回 ``(wav_bytes, sample_rate)``。"""
        import torch
        from mmaudio.eval_utils import generate as mmaudio_generate
        from mmaudio.eval_utils import load_video
        from mmaudio.model.flow_matching import FlowMatching

        device = "cuda" if torch.cuda.is_available() else "cpu"
        ckpt_path = resolve_v2a_checkpoint_path(checkpoint, log=log)
        net, feature_utils, seq_cfg = self._ensure_loaded(
            variant=variant,
            checkpoint_path=ckpt_path,
            device=device,
            log=log,
        )

        from worker.infra.ephemeral import ephemeral_dir

        # 这里全部是同进程内的库调用（MMAudio 的 load_video + wave 写入），不需要 pass_fds：
        # 库按后缀判断格式，所以走 /dev/shm 里指向 memfd 的符号链接。
        with ephemeral_dir("aigc-v2a-infer-") as work:
            in_mp4 = work.path("clip.mp4")
            out_wav = work.path("foley.wav")
            Path(in_mp4).write_bytes(mp4_bytes)

            video_info = load_video(in_mp4, max(0.5, float(duration)))
            clip_frames = video_info.clip_frames.unsqueeze(0)
            sync_frames = video_info.sync_frames.unsqueeze(0)
            actual_duration = float(video_info.duration_sec)
            seq_cfg.duration = actual_duration
            net.update_seq_lengths(seq_cfg.latent_seq_len, seq_cfg.clip_seq_len, seq_cfg.sync_seq_len)

            rng = torch.Generator(device=device)
            rng.manual_seed(int(seed))
            fm = FlowMatching(min_sigma=0, inference_mode="euler", num_steps=max(4, int(steps)))

            with torch.inference_mode():
                audios = mmaudio_generate(
                    clip_frames,
                    sync_frames,
                    [str(prompt or "").strip()],
                    negative_text=[str(negative_prompt or "").strip()],
                    feature_utils=feature_utils,
                    net=net,
                    fm=fm,
                    rng=rng,
                    cfg_strength=float(cfg_strength),
                )
            audio_tensor = audios.float().cpu()[0]
            sample_rate = int(getattr(seq_cfg, "sampling_rate", DEFAULT_V2A_SAMPLE_RATE))
            _write_pcm16_wav(out_wav, audio_tensor, sample_rate)
            return out_wav.read_bytes(), sample_rate

    def unload(self) -> None:
        self._loaded_key = None
        self._net = None
        self._feature_utils = None
        self._seq_cfg = None
        _free_torch_cuda()


_DEFAULT_V2A_BACKEND: MmaudioFoleyBackend | None = None


def get_default_v2a_backend() -> MmaudioFoleyBackend:
    global _DEFAULT_V2A_BACKEND
    if _DEFAULT_V2A_BACKEND is None:
        _DEFAULT_V2A_BACKEND = MmaudioFoleyBackend()
    return _DEFAULT_V2A_BACKEND


def unload_default_v2a_backend() -> None:
    global _DEFAULT_V2A_BACKEND
    if _DEFAULT_V2A_BACKEND is not None:
        _DEFAULT_V2A_BACKEND.unload()
        _DEFAULT_V2A_BACKEND = None


def apply_v2a_foley_to_results(
    results: list[dict[str, Any]],
    job: Any,
    *,
    progress_cb: Callable[[int, int, str], None] | None = None,
    cancel_check: Callable[[], bool] | None = None,
    log: Callable[[str], None] = print,
    v2a_backend: Any | None = None,
    mux_fn: Callable[[bytes, bytes], bytes] | None = None,
) -> list[dict[str, Any]]:
    """根据 ``job.pipeline["video"]["audio"]`` 为无声视频结果追加离线 V2A 配音轨。

    未开启 ``audio.enabled`` 时原样返回 ``results``，零开销。
    """
    pipeline = job.pipeline if isinstance(getattr(job, "pipeline", None), dict) else {}
    raw_video_cfg = pipeline.get("video")
    video_cfg: dict[str, Any] = raw_video_cfg if isinstance(raw_video_cfg, dict) else {}
    raw_audio_cfg = video_cfg.get("audio")
    audio_cfg: dict[str, Any] | None = raw_audio_cfg if isinstance(raw_audio_cfg, dict) else None
    if not audio_cfg or not audio_cfg.get("enabled"):
        return results

    if callable(cancel_check) and cancel_check():
        return results

    tasks = getattr(job, "tasks", None) or []
    first_task = tasks[0] if tasks and isinstance(tasks[0], dict) else {}
    fallback_prompt = str(first_task.get("prompt") or "").strip()
    audio_prompt = str(audio_cfg.get("prompt") or fallback_prompt).strip()
    resolved = resolve_v2a_audio_config(audio_cfg)
    audio_negative = resolved["negative_prompt"]
    variant = resolved["variant"]
    steps = int(audio_cfg.get("steps") or DEFAULT_V2A_STEPS)
    cfg_strength = float(audio_cfg.get("cfg_strength") or DEFAULT_V2A_CFG_STRENGTH)
    checkpoint = resolved["checkpoint"]
    raw_audio_seed = audio_cfg.get("seed")
    audio_seed = int(raw_audio_seed) if isinstance(raw_audio_seed, int) and not isinstance(raw_audio_seed, bool) else None

    backend = v2a_backend or get_default_v2a_backend()
    mux = mux_fn or mux_audio_into_mp4_bytes

    if progress_cb is not None:
        progress_cb(0, len(results), "audio_foley")

    updated: list[dict[str, Any]] = []
    try:
        for idx, item in enumerate(results):
            if callable(cancel_check) and cancel_check():
                updated.append(item)
                continue
            raw_mp4 = item.get("video_bytes")
            if not isinstance(raw_mp4, (bytes, bytearray)) or not raw_mp4:
                updated.append(item)
                continue

            fps = max(1, int(item.get("fps") or video_cfg.get("fps") or 16))
            num_frames = max(1, int(item.get("num_frames") or video_cfg.get("num_frames") or 81))
            duration = round(num_frames / float(fps), 3)
            seed = audio_seed if audio_seed is not None else int(item.get("seed") or first_task.get("seed") or 42)

            t0 = time.time()
            log(f"[v2a] 正在为第 {idx + 1}/{len(results)} 条视频合成 MMAudio ({variant}) 音轨（约 {duration:.2f}s）")
            try:
                wav_bytes, sample_rate = backend.synthesize_wav_bytes(
                    bytes(raw_mp4),
                    prompt=audio_prompt,
                    negative_prompt=audio_negative,
                    duration=duration,
                    variant=variant,
                    steps=steps,
                    cfg_strength=cfg_strength,
                    seed=seed,
                    checkpoint=checkpoint,
                    log=log,
                )
            except RuntimeError as exc:
                # 兜底保护：若远端容器尚未包含 MMAudio 运行时，保留已生成的无声 MP4 而非丢弃整条视频。
                if "未安装 MMAudio 运行时" not in str(exc):
                    raise
                log(f"[v2a] 跳过离线配音并保留无声成片：{exc}")
                degraded = dict(item)
                degraded["audio_warning"] = str(exc)
                updated.append(degraded)
                continue
            muxed_mp4 = mux(bytes(raw_mp4), wav_bytes)
            v2a_elapsed = round(time.time() - t0, 3)

            next_item = dict(item)
            next_item["video_bytes"] = muxed_mp4
            next_item["has_audio"] = True
            next_item["audio_backend"] = DEFAULT_V2A_BACKEND
            next_item["audio_variant"] = variant
            next_item["audio_sample_rate"] = sample_rate
            report = dict(next_item.get("report") or {}) if isinstance(next_item.get("report"), dict) else {}
            report["v2a"] = {
                "backend": DEFAULT_V2A_BACKEND,
                "preset": resolved["preset"],
                "variant": variant,
                "sample_rate": sample_rate,
                "elapsed_seconds": v2a_elapsed,
                "seed": seed,
                "custom_checkpoint": bool(checkpoint),
            }
            next_item["report"] = report
            updated.append(next_item)

            if progress_cb is not None:
                progress_cb(idx + 1, len(results), "audio_foley")
    finally:
        unload_fn = getattr(backend, "unload", None)
        if callable(unload_fn):
            unload_fn()

    return updated

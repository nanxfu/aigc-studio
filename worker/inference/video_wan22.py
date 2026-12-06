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
import gc
import hashlib
import io
import json
import os
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.parse
import urllib.request
from collections.abc import Callable
from pathlib import Path
from typing import Any

from worker.errors import LoadError, RequestError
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
    "quantFormat": "gguf",
    "highNoiseTransformer": {
        "repo": "QuantStack/Wan2.2-I2V-A14B-GGUF",
        "file": "HighNoise/Wan2.2-I2V-A14B-HighNoise-Q4_K_M.gguf",
        "fp8FallbackRepo": "Comfy-Org/Wan_2.2_ComfyUI_Repackaged",
        "fp8FallbackFile": "split_files/diffusion_models/wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors",
        "sha256": None,
    },
    "lowNoiseTransformer": {
        "repo": "QuantStack/Wan2.2-I2V-A14B-GGUF",
        "file": "LowNoise/Wan2.2-I2V-A14B-LowNoise-Q4_K_M.gguf",
        "fp8FallbackRepo": "Comfy-Org/Wan_2.2_ComfyUI_Repackaged",
        "fp8FallbackFile": "split_files/diffusion_models/wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors",
        "sha256": None,
    },
    "textEncoder": {
        "repo": "city96/umt5-xxl-encoder-gguf",
        "file": "umt5-xxl-encoder-Q4_K_M.gguf",
        "tokenizerRepo": "Wan-AI/Wan2.2-I2V-A14B-Diffusers",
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


def _auth_headers_for_url(url: str) -> dict[str, str]:
    headers = {"User-Agent": "aigc-studio-worker/2.0"}
    hf_token = (os.environ.get("HF_TOKEN") or os.environ.get("HUGGING_FACE_HUB_TOKEN") or "").strip()
    if hf_token and ("huggingface.co" in url or "hf-mirror.com" in url):
        headers["Authorization"] = f"Bearer {hf_token}"
    civitai_key = (os.environ.get("CIVITAI_API_KEY") or "").strip()
    if civitai_key and "civitai.com" in url:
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
) -> Path:
    """8 路 HTTP Range 分片并发下载 + 断点续传 + 可选 SHA-256 校验。

    - 若目标文件已存在且（无预期哈希或哈希一致），直接复用；
    - 探测 ``Content-Length`` 与 ``Accept-Ranges: bytes``：支持 Range 且大于单块时拆分为
      ``chunk_bytes``（默认 64 MiB）并发拉取并落盘到 ``.part``，校验通过后原子 rename；
    - 不支持 Range 或体积较小时优雅回退到单流下载。
    """
    target = Path(dest)
    target.parent.mkdir(parents=True, exist_ok=True)
    expected = str(sha256).strip().lower() if sha256 else None
    if target.is_file() and target.stat().st_size > 0:
        if expected is None or _sha256_file(target) == expected:
            return target
        log(f"[video:download] 缓存哈希不匹配，重新下载：{target.name}")
        target.unlink(missing_ok=True)

    req_headers = {**_auth_headers_for_url(url), **(headers or {})}
    total_size = 0
    accepts_ranges = False
    try:
        head_req = urllib.request.Request(url, headers=req_headers, method="HEAD")
        with urllib.request.urlopen(head_req, timeout=timeout) as resp:
            raw_len = resp.headers.get("Content-Length")
            if raw_len and raw_len.isdigit():
                total_size = int(raw_len)
            accepts_ranges = "bytes" in str(resp.headers.get("Accept-Ranges") or "").lower()
    except Exception:
        total_size = 0
        accepts_ranges = False

    part_path = target.with_suffix(target.suffix + ".part")
    state_path = target.with_suffix(target.suffix + ".chunks.json")
    if accepts_ranges and total_size > chunk_bytes and max_workers > 1:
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
            range_headers = {**req_headers, "Range": f"bytes={start}-{end}"}
            req = urllib.request.Request(url, headers=range_headers)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = resp.read()
            if len(data) != (end - start + 1):
                raise LoadError(
                    f"分片下载长度不符：{url} bytes={start}-{end}（实际 {len(data)}）"
                )
            with write_lock:
                with part_path.open("r+b") as writer:
                    writer.seek(start)
                    writer.write(data)
                done_indices.add(idx)
                _persist_state()

        if pending:
            workers = min(int(max_workers), len(pending))
            log(
                f"[video:download] 8 路分片下载 {target.name}（{total_size / (1024**2):.1f} MiB，"
                f"剩余 {len(pending)}/{len(ranges)} 块 × {workers} 并发）"
            )
            with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
                futures = [pool.submit(_fetch_range, item) for item in pending]
                for fut in concurrent.futures.as_completed(futures):
                    fut.result()
        state_path.unlink(missing_ok=True)
    else:
        req = urllib.request.Request(url, headers=req_headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp, part_path.open("wb") as out:
                while True:
                    block = resp.read(1024 * 1024)
                    if not block:
                        break
                    out.write(block)
        except Exception:
            part_path.unlink(missing_ok=True)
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


def _normalize_lora_module_key(raw_key: str) -> tuple[str, str] | None:
    """将常见 Kohya / Diffusers / Wan LoRA 键名解析为 ``(module_path, kind)``。"""
    key = str(raw_key or "").strip()
    for prefix in ("diffusion_model.", "transformer.", "base_model.model."):
        if key.startswith(prefix):
            key = key[len(prefix) :]
            break
    if key.endswith(".lora_down.weight") or key.endswith(".lora_A.weight"):
        suffix = ".lora_down.weight" if key.endswith(".lora_down.weight") else ".lora_A.weight"
        return key[: -len(suffix)], "down"
    if key.endswith(".lora_up.weight") or key.endswith(".lora_B.weight"):
        suffix = ".lora_up.weight" if key.endswith(".lora_up.weight") else ".lora_B.weight"
        return key[: -len(suffix)], "up"
    if key.endswith(".alpha"):
        return key[: -len(".alpha")], "alpha"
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

    with tempfile.NamedTemporaryFile(suffix=".mp4", delete=False) as tmp:
        out_path = Path(tmp.name)
    try:
        cmd = [
            exe,
            "-y",
            "-f",
            "rawvideo",
            "-vcodec",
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
            str(out_path),
        ]
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        assert proc.stdin is not None
        for chunk in raw_iter:
            proc.stdin.write(chunk)
        proc.stdin.close()
        _, stderr = proc.communicate(timeout=300)
        if proc.returncode != 0:
            err_text = stderr.decode("utf-8", errors="replace")[-600:]
            raise LoadError(f"MP4 封装失败（ffmpeg exit {proc.returncode}）：{err_text}")
        return out_path.read_bytes()
    finally:
        out_path.unlink(missing_ok=True)


def _free_torch_cuda() -> None:
    gc.collect()
    try:
        import torch

        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


class Wan22VideoBackend:
    """Wan 2.2 I2V A14B 双专家原生推理后端（支持离线单测注入编码器与去噪器）。"""

    name = "wan22"
    model_ids = ("wan22-i2v-a14b",)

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
        log: Callable[[str], None] = print,
    ) -> list[bytes]:
        """按需加载 UMT5-XXL 一次性编码全部未命中 Prompt，随后立即彻底卸载释放显存。"""
        if self._text_encoder_fn is not None:
            return self._text_encoder_fn(missing, assets)

        try:
            import torch
            from transformers import AutoTokenizer, UMT5EncoderModel
        except ImportError as exc:
            raise LoadError(f"UMT5 预编码缺少 torch/transformers 依赖：{exc}") from exc

        te_cfg = assets.get("textEncoder") or {}
        tok_repo = str(te_cfg.get("tokenizerRepo") or assets.get("diffusersRepo") or "Wan-AI/Wan2.2-I2V-A14B-Diffusers")
        gguf_repo = str(te_cfg.get("repo") or "")
        gguf_file = str(te_cfg.get("file") or "")
        log(f"[wan22:preencode] 加载 UMT5-XXL 批量预编码 {len(missing)} 条 Prompt…")

        tokenizer = AutoTokenizer.from_pretrained(tok_repo, subfolder="tokenizer")
        encoder = None
        try:
            if gguf_repo and gguf_file:
                gguf_path = download_file_chunked(
                    _hf_resolve_url(gguf_repo, gguf_file),
                    self.cache_root / "models" / Path(gguf_file).name,
                    sha256=te_cfg.get("sha256"),
                    log=log,
                )
                encoder = UMT5EncoderModel.from_pretrained(
                    tok_repo,
                    subfolder="text_encoder",
                    gguf_file=str(gguf_path),
                    torch_dtype=torch.bfloat16,
                )
            else:
                encoder = UMT5EncoderModel.from_pretrained(
                    tok_repo,
                    subfolder="text_encoder",
                    torch_dtype=torch.bfloat16,
                )
            device = "cuda" if torch.cuda.is_available() else "cpu"
            encoder.to(device)
            encoder.eval()

            encoded_blobs: list[bytes] = []
            with torch.no_grad():
                for item in missing:
                    pos_tok = tokenizer(
                        item["prompt"],
                        max_length=512,
                        padding="max_length",
                        truncation=True,
                        return_tensors="pt",
                    ).to(device)
                    pos_emb = encoder(**pos_tok).last_hidden_state.detach().to("cpu", dtype=torch.bfloat16)
                    neg_text = item.get("negative_prompt") or ""
                    neg_emb = None
                    if neg_text:
                        neg_tok = tokenizer(
                            neg_text,
                            max_length=512,
                            padding="max_length",
                            truncation=True,
                            return_tensors="pt",
                        ).to(device)
                        neg_emb = encoder(**neg_tok).last_hidden_state.detach().to("cpu", dtype=torch.bfloat16)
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
            blobs = self._encode_prompts_umt5(missing_items, merged_assets, log=log)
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
    ) -> VideoAccelPlan:
        return resolve_video_plan(
            {
                "quantization": "auto",
                "ggufFile": "wan22.gguf",
                "attention": "auto",
                "stepCache": "magcache" if phase.magcache_enabled else "none",
                "distilled": phase.use_distill_lora,
                "steps": phase.steps,
                "cfg": phase.cfg,
                "negativePrompt": negative_prompt,
                "hasActionLora": has_action_or_nsfw_lora,
                "family": "wan",
                "vaeTiling": True,
                "vaeSlicing": True,
                "t5CpuOffload": True,
                "cpuOffload": True,
            },
            capabilities=capabilities,
        )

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
            import torch
            from diffusers import GGUFQuantizationConfig, WanImageToVideoPipeline, WanTransformer3DModel
            from PIL import Image
        except ImportError as exc:
            raise LoadError(f"Wan 2.2 原生推理缺少 diffusers/torch/PIL 依赖：{exc}") from exc

        cond_payload = torch.load(io.BytesIO(cond_bytes), map_location="cpu", weights_only=True)
        prompt_embeds = cond_payload["prompt_embeds"]
        negative_embeds = cond_payload.get("negative_prompt_embeds")

        width = int(video_cfg["width"])
        height = int(video_cfg["height"])
        num_frames = int(video_cfg["num_frames"])
        seed = int(task["seed"])
        diffusers_repo = str(assets.get("diffusersRepo") or "Wan-AI/Wan2.2-I2V-A14B-Diffusers")

        first_frame = None
        if isinstance(job.reference, dict) and job.reference.get("image_bytes"):
            with Image.open(io.BytesIO(job.reference["image_bytes"])) as img:
                first_frame = img.convert("RGB").resize((width, height), Image.Resampling.LANCZOS)

        def _load_expert_transformer(expert_key: str, stage_accel: VideoAccelPlan) -> Any:
            cfg = assets.get(expert_key) or {}
            use_fp8_fallback = (
                stage_accel.quantization != "gguf"
                and bool(cfg.get("fp8FallbackRepo"))
                and bool(cfg.get("fp8FallbackFile"))
            )
            if use_fp8_fallback:
                repo = str(cfg["fp8FallbackRepo"])
                filename = str(cfg["fp8FallbackFile"])
                local_path = download_file_chunked(
                    _hf_resolve_url(repo, filename),
                    self.cache_root / "models" / Path(filename).name,
                    sha256=cfg.get("fp8Sha256"),
                    log=log,
                )
                log(f"[wan22:{expert_key}] GGUF 不可用，自动回退 FP8 权重：{Path(filename).name}")
                return WanTransformer3DModel.from_single_file(
                    str(local_path),
                    torch_dtype=torch.bfloat16,
                )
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
            )

        def _configure_stage_magcache(model: Any, stage_accel: VideoAccelPlan, stage_name: str) -> None:
            if stage_accel.step_cache != "magcache":
                return
            try:
                setattr(model, "_aigc_magcache_retention_ratio", stage_accel.magcache_retention_ratio)
                setattr(model, "_aigc_magcache_threshold", stage_accel.magcache_threshold)
            except Exception:
                pass
            log(
                f"[wan22:{stage_name}] MagCache 已配置（retention={stage_accel.magcache_retention_ratio:.2f}, "
                f"threshold={stage_accel.magcache_threshold:.2f}）"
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
            return attach_runtime_lora_hooks(model, _merge_layer_adapters(*maps))

        total_steps = split_plan.high_noise.steps + split_plan.low_noise.steps
        step_offset = 0
        pipe = None
        latents = None
        try:
            # High-Noise 阶段：先跑大动作/构图，绝不在 balanced/quality 挂载蒸馏 LoRA。
            if cancel_check and cancel_check():
                raise RequestError("视频生成已取消")
            if progress_cb:
                progress_cb(0, total_steps, "high_noise")
            high_transformer = _load_expert_transformer("highNoiseTransformer", high_accel)
            _configure_stage_magcache(high_transformer, high_accel, "high_noise")
            high_handles = _attach_phase_loras(high_transformer, split_plan.high_noise, "highNoise")
            self._active_handles = high_handles
            try:
                pipe = WanImageToVideoPipeline.from_pretrained(
                    diffusers_repo,
                    transformer=high_transformer,
                    text_encoder=None,
                    torch_dtype=torch.bfloat16,
                )
                apply_video_runtime_opts(pipe, high_accel, log=log)
                generator = torch.Generator(device="cpu").manual_seed(seed)

                def _on_high_step(_pipe: Any, step_idx: int, _ts: Any, cb_kwargs: dict[str, Any]) -> dict[str, Any]:
                    if cancel_check and cancel_check():
                        raise RequestError("视频生成已取消")
                    if progress_cb:
                        progress_cb(step_idx + 1, total_steps, "high_noise")
                    return cb_kwargs

                high_out = pipe(
                    image=first_frame,
                    prompt_embeds=prompt_embeds,
                    negative_prompt_embeds=negative_embeds if split_plan.high_noise.cfg > 1.05 else None,
                    width=width,
                    height=height,
                    num_frames=num_frames,
                    num_inference_steps=split_plan.high_noise.steps,
                    guidance_scale=split_plan.high_noise.cfg,
                    generator=generator,
                    output_type="latent",
                    callback_on_step_end=_on_high_step,
                )
                latents = high_out.frames
            finally:
                detach_runtime_lora_hooks(high_handles)
                self._active_handles = []
                del high_transformer
                if pipe is not None:
                    pipe.transformer = None
                _free_torch_cuda()

            step_offset = split_plan.high_noise.steps

            # Low-Noise 阶段：换入 Low-Noise 专家，按需挂载 Low-Noise 蒸馏 LoRA + 用户 Low-Noise LoRA。
            if cancel_check and cancel_check():
                raise RequestError("视频生成已取消")
            if progress_cb:
                progress_cb(step_offset, total_steps, "low_noise")
            low_transformer = _load_expert_transformer("lowNoiseTransformer", low_accel)
            _configure_stage_magcache(low_transformer, low_accel, "low_noise")
            low_handles = _attach_phase_loras(low_transformer, split_plan.low_noise, "lowNoise")
            self._active_handles = low_handles
            try:
                assert pipe is not None
                pipe.transformer = low_transformer
                apply_video_runtime_opts(pipe, low_accel, log=log)
                generator = torch.Generator(device="cpu").manual_seed(seed)

                def _on_low_step(_pipe: Any, step_idx: int, _ts: Any, cb_kwargs: dict[str, Any]) -> dict[str, Any]:
                    if cancel_check and cancel_check():
                        raise RequestError("视频生成已取消")
                    if progress_cb:
                        progress_cb(step_offset + step_idx + 1, total_steps, "low_noise")
                    return cb_kwargs

                low_out = pipe(
                    image=first_frame,
                    latents=latents,
                    prompt_embeds=prompt_embeds,
                    negative_prompt_embeds=negative_embeds if (split_plan.low_noise.cfg > 1.05 or split_plan.low_noise.nag_enabled) else None,
                    width=width,
                    height=height,
                    num_frames=num_frames,
                    num_inference_steps=split_plan.low_noise.steps,
                    guidance_scale=split_plan.low_noise.cfg,
                    generator=generator,
                    output_type="pil",
                    callback_on_step_end=_on_low_step,
                )
                frames = list(low_out.frames[0]) if low_out.frames else []
            finally:
                detach_runtime_lora_hooks(low_handles)
                self._active_handles = []
                del low_transformer
                _free_torch_cuda()

            if progress_cb:
                progress_cb(total_steps, total_steps, "vae_decode")
            return {"frames": frames}
        finally:
            if pipe is not None:
                del pipe
            _free_torch_cuda()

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
        )
        caps = probe_accel_capabilities()
        high_accel = self._build_stage_accel_plan(
            split_plan.high_noise,
            negative_prompt=negative_prompt,
            has_action_or_nsfw_lora=has_action_or_nsfw,
            capabilities=caps,
        )
        low_accel = self._build_stage_accel_plan(
            split_plan.low_noise,
            negative_prompt=negative_prompt,
            has_action_or_nsfw_lora=has_action_or_nsfw,
            capabilities=caps,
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

    def unload(self) -> None:
        if self._active_handles:
            detach_runtime_lora_hooks(self._active_handles)
            self._active_handles = []
        _free_torch_cuda()

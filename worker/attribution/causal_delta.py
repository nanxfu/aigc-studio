"""CFG 归一化单步因果差分 `Δε`：判断「删掉这一句，模型这一步到底改了多少」。

固定去噪到某个中间步的潜变量 `x_t`，对目标从句 `c_i` 构造删词提示词 `P \\ c_i`，
各做一次条件前向：

    S_causal(c_i, t) = || eps(x_t, P) - eps(x_t, P \\ c_i) ||_2
                     / || eps(x_t, P) - eps(x_t, ∅) ||_2

分母是整条提示词的 CFG 引导总向量，所以比值自带物理标尺（0 = 该词完全没生效，
1 = 该词单独贡献了全部引导量），不需要人工标定 sigmoid 中心值。空间图 `Δ_i(h, w)`
是同一份差值在通道维上的 L2 范数，再按与 sidecar 一致的 64×64 uint8 编码。

两条约束：

1. **导入本模块不得拉起 numpy 或 torch**。Worker 的 HTTP 层导入 `worker.attribution.*`
   只是为了拿纯函数；重型依赖一律在函数体内惰性导入，缺失时抛 `RuntimeError` 而不是
   `ImportError`（后者冒到路由层会被归成未知 500，排障时看不出是缺依赖）。
2. **潜变量快照是可选诊断产物**：写盘失败绝不能影响出图；落盘用同目录临时文件 +
   `os.replace`，读回时校验魔数与形状，坏文件按「没有快照」处理。
"""

from __future__ import annotations

import base64
import inspect
import math
import os
import re
import tempfile
import threading
import time
from collections import OrderedDict
from pathlib import Path
from typing import Any

from . import GRID_SIZE, downsample_to_64x64_uint8

# npz 内的格式标识。文件名里的 v1 只是给人看的，真正的版本校验读这个键。
LATENTS_MAGIC = "aigc-packed-latents"
LATENTS_VERSION = 1
LATENTS_MAX_RECORDS = 16
LATENTS_MAX_ELEMENTS = 64 * 1024 * 1024

# job id 会拼进文件名，是边界而不是提示：只保留白名单字符，其余替换成 `_`。
_JOB_ID_ILLEGAL_RE = re.compile(r"[^A-Za-z0-9_-]")
_JOB_ID_MAX_CHARS = 64

# 目标步（占总步数的比例）：构图步 25%、细节步 55%（见计划 §4.1）。
DEFAULT_PROBE_FRACTIONS = (0.25, 0.55)
# 单次 `attribution_delta` 的从句上限：每多一条就多一次完整前向。
MAX_ABLATED_PROMPTS = 8
# 分母下限：低于它说明 CFG 没有产生有效引导（cfg=0 或潜变量已收敛），比值无意义。
DEGENERATE_EPSILON = 1e-6
MAP_BYTES = GRID_SIZE * GRID_SIZE
PROBE_LATENT_SUFFIX = ".latents.npz"
DEFAULT_LATENTS_TTL_SEC = 86400.0
DEFAULT_LATENTS_MAX_FILES = 64
# 内存模式（`AIGC_WORKER_ZERO_DISK=1`）的有界 LRU：与 `JOB_MAX_FINISHED` 对齐，
# 一个完整批次（8 张）的快照都能被同一轮复盘读到；隔天重跑归因在内存模式下不可用。
LATENTS_MEMORY_MAX_ENTRIES = 8
LATENTS_MEMORY_MAX_BYTES = 256 * 1024 * 1024
DELTA_METHOD = "diffusers_delta_v1"


class LatentsUnavailable(LookupError):
    """潜变量快照缺失或过期 → 路由层回 404 ``latents_not_found``。

    白盒因果差分依赖生图期落盘的 `x_t`。快照没开、被淘汰或超过 TTL 既不是「请求写错了」
    也不是服务端故障，所以单独一类：宿主据此降级成「只有 VLM 验真」，而不是让整次复盘失败。
    """


def _require_numpy():  # noqa: ANN202
    """惰性取 numpy：Worker 镜像裁过依赖时也要给出可读原因。"""
    try:
        import numpy as np  # type: ignore[import-not-found]
    except ImportError as exc:  # pragma: no cover - 轻量环境才会走到
        raise RuntimeError("潜变量快照需要 NumPy（pip install numpy）") from exc
    return np


def _require_torch():  # noqa: ANN202
    try:
        import torch  # type: ignore[import-not-found]
    except ImportError as exc:  # pragma: no cover - 轻量环境才会走到
        raise RuntimeError("因果差分需要 PyTorch（Worker GPU 镜像自带）") from exc
    return torch


def sanitize_job_id(job_id: Any) -> str:
    """把 job id 归一成可安全拼进文件名的字符串（非法字符替换，不做静默丢弃）。"""
    text = str(job_id or "").strip()
    cleaned = _JOB_ID_ILLEGAL_RE.sub("_", text)[:_JOB_ID_MAX_CHARS]
    return cleaned or "unknown"


def probe_latent_path(cache_dir: str | Path, job_id: Any, index: int) -> Path:
    """`<cache_dir>/<safe-job-id>-<index>.latents.npz`，结果保证落在 `cache_dir` 内。"""
    base = Path(cache_dir)
    safe_index = max(0, int(index))
    candidate = base / f"{sanitize_job_id(job_id)}-{safe_index}{PROBE_LATENT_SUFFIX}"
    if candidate.parent != base:
        # 只有 base 自己带 `..` 才会到这里（调用方配置错误）：宁可报错，不写出去。
        raise ValueError(f"潜变量快照路径越界：{candidate}")
    return candidate


def probe_steps(
    total_steps: int, fractions: tuple[float, ...] = DEFAULT_PROBE_FRACTIONS
) -> list[int]:
    """把比例换算成去重、升序、落在 `[0, total_steps-1]` 内的步索引。"""
    total = int(total_steps)
    if total <= 0:
        return []
    picked: list[int] = []
    for fraction in fractions:
        step = max(0, min(total - 1, int(round(float(fraction) * (total - 1)))))
        if step not in picked:
            picked.append(step)
    return sorted(picked)


# ─────────────────────────────────────────────────────────────────────────────
# 内存模式：快照不出进程
#
# 磁盘模式下 `latentsPath` 是对外契约的一部分（本机 sd-server 要读它）。远端 Worker 的
# Host 从来不用这个路径（`scoreViaWorker` 只发 jobId + taskIndex），所以零落盘时改成
# 进程内 LRU，并在结果里发 `latentsKey`——一个不含分隔符的不透明串，`POST /attribution_delta`
# 优先按它查。
# ─────────────────────────────────────────────────────────────────────────────


class _MemoEntry:
    __slots__ = ("records", "bytes", "expires_at")

    def __init__(self, records: list[dict[str, Any]], size: int, expires_at: float) -> None:
        self.records = records
        self.bytes = size
        self.expires_at = expires_at


_MEMO: OrderedDict[str, _MemoEntry] = OrderedDict()
_MEMO_LOCK = threading.Lock()
_MEMO_BYTES = 0


def probe_latent_key(job_id: Any, index: int) -> str:
    """内存表键：与磁盘文件名同一套归一（非法字符替换），但不带扩展名。"""
    return f"{sanitize_job_id(job_id)}-{max(0, int(index))}"


def _records_bytes(records: list[dict[str, Any]]) -> int:
    total = 0
    for record in records:
        tensor = record.get("tensor")
        nbytes = getattr(tensor, "nbytes", None)
        total += int(nbytes) if nbytes is not None else 0
    return total


def _evict_locked() -> None:
    global _MEMO_BYTES
    while _MEMO and (len(_MEMO) > LATENTS_MEMORY_MAX_ENTRIES or _MEMO_BYTES > LATENTS_MEMORY_MAX_BYTES):
        _, entry = _MEMO.popitem(last=False)
        _MEMO_BYTES -= entry.bytes


def memoize_probe_latents(
    key: str,
    records: list[dict[str, Any]],
    *,
    ttl_seconds: float = DEFAULT_LATENTS_TTL_SEC,
) -> str:
    """把快照放进进程内 LRU；返回同一个 key（调用方直接写进结果元数据）。"""
    global _MEMO_BYTES
    size = _records_bytes(records)
    with _MEMO_LOCK:
        previous = _MEMO.pop(key, None)
        if previous is not None:
            _MEMO_BYTES -= previous.bytes
        _MEMO[key] = _MemoEntry(records, size, time.time() + float(ttl_seconds))
        _MEMO_BYTES += size
        _MEMO.move_to_end(key)
        _evict_locked()
    return key


def load_memoized_probe_latents(key: str) -> list[dict[str, Any]] | None:
    """按 key 取快照；不存在或已过期返回 None（路由层据此回 404 latents_not_found）。"""
    global _MEMO_BYTES
    with _MEMO_LOCK:
        entry = _MEMO.get(key)
        if entry is None:
            return None
        if entry.expires_at < time.time():
            _MEMO.pop(key, None)
            _MEMO_BYTES -= entry.bytes
            return None
        _MEMO.move_to_end(key)
        return entry.records


def drop_job_memo(job_id: Any, index: int | None = None) -> int:
    """任务淘汰/结束时清掉它的快照；``index=None`` 清整个 job。返回删除份数。"""
    global _MEMO_BYTES
    prefix = f"{sanitize_job_id(job_id)}-"
    removed = 0
    with _MEMO_LOCK:
        if index is None:
            keys = [key for key in _MEMO if key.startswith(prefix)]
        else:
            keys = [prefix + str(max(0, int(index)))]
        for key in keys:
            entry = _MEMO.pop(key, None)
            if entry is not None:
                _MEMO_BYTES -= entry.bytes
                removed += 1
    return removed


def clear_probe_memory() -> None:
    """进程退出时清空内存表（与产物池同一条收尾路径）。"""
    global _MEMO_BYTES
    with _MEMO_LOCK:
        _MEMO.clear()
        _MEMO_BYTES = 0


def _as_float16(tensor: Any):  # noqa: ANN202
    """任意 torch / numpy 张量 → 连续 float16 numpy 数组。"""
    np = _require_numpy()
    array = tensor.detach() if hasattr(tensor, "detach") else tensor
    if hasattr(array, "cpu"):
        array = array.cpu()
    if hasattr(array, "float"):
        array = array.float()
    return np.ascontiguousarray(np.asarray(array, dtype=np.float32), dtype=np.float16)


def save_probe_latents(path: str | Path, records: list[dict[str, Any]]) -> Path:
    """把 `{step, sigma, tensor}` 列表写成 npz（float16 + 形状元数据）。

    用 npz 而不是 pickle：`np.load(..., allow_pickle=False)` 就能读，宿主与排障脚本
    不必为一份诊断快照打开反序列化执行面。
    """
    np = _require_numpy()
    if len(records) > LATENTS_MAX_RECORDS:
        raise ValueError(f"单次最多 {LATENTS_MAX_RECORDS} 条潜变量快照")
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    payload: dict[str, Any] = {
        "magic": np.array(LATENTS_MAGIC),
        "version": np.array(LATENTS_VERSION, dtype=np.int32),
        "count": np.array(len(records), dtype=np.int32),
    }
    for index, record in enumerate(records):
        tensor = _as_float16(record["tensor"])
        if tensor.size > LATENTS_MAX_ELEMENTS:
            raise ValueError(f"潜变量快照过大：{tensor.size} 个元素")
        payload[f"latent_{index}"] = tensor
        payload[f"step_{index}"] = np.array(int(record.get("step", index)), dtype=np.int32)
        payload[f"sigma_{index}"] = np.array(float(record.get("sigma", 0.0)), dtype=np.float32)
    fd, temp_path = tempfile.mkstemp(prefix=".latents-", dir=str(target.parent))
    try:
        with os.fdopen(fd, "wb") as handle:
            np.savez(handle, **payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp_path, target)
    except Exception:
        try:
            os.unlink(temp_path)
        except OSError:
            pass
        raise
    return target


def load_probe_latents(path: str | Path) -> list[dict[str, Any]]:
    """读回 `save_probe_latents` 的快照；格式或形状不对抛 `ValueError`。

    `tensor` 保持 float16 numpy 数组，调用方按需转 torch——本模块不假设推理框架。
    """
    np = _require_numpy()
    source = Path(path)
    with np.load(source, allow_pickle=False) as archive:
        if "magic" not in archive or str(archive["magic"].item()) != LATENTS_MAGIC:
            raise ValueError(f"不是潜变量快照文件：{source.name}")
        version = int(archive["version"]) if "version" in archive else 0
        if version != LATENTS_VERSION:
            raise ValueError(f"潜变量快照版本不支持：{version}")
        count = int(archive["count"]) if "count" in archive else 0
        if count < 0 or count > LATENTS_MAX_RECORDS:
            raise ValueError(f"潜变量快照条数异常：{count}")
        records: list[dict[str, Any]] = []
        for index in range(count):
            key = f"latent_{index}"
            if key not in archive:
                raise ValueError(f"潜变量快照缺少第 {index} 条张量")
            tensor = archive[key]
            if tensor.ndim not in (2, 3, 4) or tensor.size > LATENTS_MAX_ELEMENTS:
                raise ValueError(f"潜变量快照第 {index} 条形状异常：{tensor.shape}")
            records.append(
                {
                    "step": int(archive[f"step_{index}"]) if f"step_{index}" in archive else index,
                    "sigma": (
                        float(archive[f"sigma_{index}"]) if f"sigma_{index}" in archive else 0.0
                    ),
                    # np.load 返回的是内存映射的自托管数组，关闭文件后失效：实拷贝一次。
                    "tensor": np.array(tensor, copy=True),
                }
            )
    return records


def prune_probe_latents(
    cache_dir: str | Path,
    max_age_seconds: float = DEFAULT_LATENTS_TTL_SEC,
    max_files: int = DEFAULT_LATENTS_MAX_FILES,
) -> int:
    """有界清理：先删超过 TTL 的，再按 mtime 从旧到新删到数量上限以内。

    只处理 `*.latents.npz`：缓存目录可能由宿主复用，其它文件一律不碰。返回删除数量。
    """
    base = Path(cache_dir)
    if not base.is_dir():
        return 0
    now = time.time()
    try:
        entries = [
            entry
            for entry in base.iterdir()
            if entry.is_file() and entry.name.endswith(PROBE_LATENT_SUFFIX)
        ]
    except OSError:
        return 0
    removed = 0
    survivors: list[tuple[float, Path]] = []
    for entry in entries:
        try:
            mtime = entry.stat().st_mtime
        except OSError:
            continue
        if now - mtime > max_age_seconds:
            try:
                entry.unlink()
                removed += 1
            except OSError:
                continue
            continue
        survivors.append((mtime, entry))
    limit = max(0, int(max_files))
    if len(survivors) > limit:
        survivors.sort(key=lambda item: item[0])
        for _mtime, entry in survivors[: len(survivors) - limit]:
            try:
                entry.unlink()
                removed += 1
            except OSError:
                continue
    return removed


def _prompt_condition(pipe: Any, text: str, guidance_kwargs: dict[str, Any]) -> dict[str, Any]:
    """用管线自己的 `encode_prompt` 编码一段文本，取 `(embedding, pooled)`。

    `encode_prompt` 的返回形状在 Diffusers 各版本间不一致（SDXL 返回
    `(prompt_embeds, negative_prompt_embeds)`，FLUX 返回 `(prompt_embeds, pooled, text_ids)`，
    带 negative_prompt 时还会翻倍）。所以这里不按位置硬解：**条件与无条件各调一次**，
    每次只从返回元组里挑第一个 3D 张量当文本 embedding、第一个 2D 浮点张量当 pooled。
    这样无论元组长度怎么变，取到的都是「这段文本自己的条件」。
    """
    encode = getattr(pipe, "encode_prompt", None)
    if not callable(encode):
        raise RuntimeError("该管线没有 encode_prompt，无法做因果差分")
    accepted = set(inspect.signature(encode).parameters)
    kwargs = {key: value for key, value in guidance_kwargs.items() if key in accepted}
    result = encode(text, **kwargs)
    if not isinstance(result, (tuple, list)):
        result = (result,)
    embeds = None
    pooled = None
    txt_ids = None
    for item in result:
        if not hasattr(item, "dim"):
            continue
        if item.dim() == 3 and embeds is None:
            embeds = item
        elif item.dim() == 2 and str(item.dtype).startswith("torch.float"):
            if embeds is not None and item.shape[0] == embeds.shape[1] and item.shape[-1] == 3 and txt_ids is None:
                txt_ids = item
            elif pooled is None:
                pooled = item
    if embeds is None:
        raise RuntimeError("encode_prompt 没有返回 3D 文本 embedding")
    return {"embeds": embeds, "pooled": pooled, "txt_ids": txt_ids}


def _pack_latents(pipe: Any, latent: Any) -> Any:
    """把 4D 潜变量交给架构自己的 patch 化辅助（MMDiT 用 `[B, seq, C]`）。"""
    for name in ("_pack_latents", "_patchify_latents"):
        helper = getattr(pipe, name, None)
        if callable(helper):
            try:
                sig = inspect.signature(helper)
                if len(sig.parameters) == 1:
                    return helper(latent)
                if hasattr(latent, "ndim") and latent.ndim == 4 and len(sig.parameters) >= 5:
                    b, c, h, w = latent.shape
                    return helper(latent, b, c, h, w)
            except (TypeError, ValueError):
                return helper(latent)
    return latent


def _forward_epsilon(
    pipe: Any,
    latent: Any,
    timestep: Any,
    condition: dict[str, Any],
    *,
    cfg_scale: float = 1.0,
) -> Any:
    """按架构做一次单步前向，返回预测噪声张量。

    - `pipe.unet`（SD / SDXL）：`unet(latent, t, encoder_hidden_states=cond).sample`；
    - `pipe.transformer`（FLUX / SD3 等 MMDiT）：先 patch 化潜变量，再按签名补充
      `pooled_projections` / `img_ids` / `txt_ids` / `guidance`。
    """
    unet = getattr(pipe, "unet", None)
    if unet is not None:
        output = unet(latent, timestep, encoder_hidden_states=condition["embeds"])
        return output.sample if hasattr(output, "sample") else output
    transformer = getattr(pipe, "transformer", None)
    if transformer is None:
        raise RuntimeError("该管线既没有 unet 也没有 transformer，无法做因果差分")
    torch = _require_torch()
    packed = _pack_latents(pipe, latent)
    params = set(inspect.signature(transformer.forward).parameters) if hasattr(transformer, "forward") else set()
    kwargs: dict[str, Any] = {
        "encoder_hidden_states": condition["embeds"],
        "timestep": timestep,
    }
    if condition.get("pooled") is not None and (not params or "pooled_projections" in params):
        kwargs["pooled_projections"] = condition["pooled"]
    if "txt_ids" in params:
        if condition.get("txt_ids") is not None:
            kwargs["txt_ids"] = condition["txt_ids"]
        else:
            seq_len = int(condition["embeds"].shape[1])
            kwargs["txt_ids"] = torch.zeros((seq_len, 3), device=latent.device, dtype=latent.dtype)
    if "img_ids" in params and hasattr(latent, "ndim") and latent.ndim == 4:
        b, _c, h, w = latent.shape
        prep = getattr(pipe, "_prepare_latent_image_ids", None)
        if callable(prep):
            kwargs["img_ids"] = prep(b, h // 2, w // 2, latent.device, latent.dtype)
    if "guidance" in params:
        config = getattr(transformer, "config", None)
        if getattr(config, "guidance_embeds", False):
            b = int(latent.shape[0]) if hasattr(latent, "shape") else 1
            kwargs["guidance"] = torch.full((b,), float(cfg_scale), device=latent.device, dtype=torch.float32)
    output = transformer(packed, **kwargs)
    return output.sample if hasattr(output, "sample") else output


def _spatial_profile(diff: Any):  # noqa: ANN202
    """差值张量 → `(全局 L2, 每位置通道 L2 的 2D 图)`。

    unet 输出 `[B, C, H, W]`（通道在 dim=1），MMDiT 输出 `[B, seq, C]`（通道在最后一维）；
    两种布局都收敛成 `[H, W]`，后面的下采样与编码只写一份。
    """
    tensor = diff.detach().float()
    if tensor.dim() == 4:
        tensor = tensor[0]
        per_position = tensor.pow(2).sum(dim=0).sqrt()
        return float(per_position.pow(2).sum().sqrt().item()), per_position
    if tensor.dim() == 3:
        tensor = tensor[0]
    per_position = tensor.pow(2).sum(dim=-1).sqrt().reshape(-1)
    total = float(per_position.pow(2).sum().sqrt().item())
    side = int(math.isqrt(int(per_position.numel())))
    if side <= 0 or side * side != int(per_position.numel()):
        # 非方形序列（如补过 pad 的 MMDiT 序列）：退化成单行图，
        # 宁可空间信息变粗，也不在这里编造一个不存在的 H×W。
        side = 1
    return total, per_position.reshape(side, -1)


def _score_snapshot(
    pipe: Any,
    snapshot: dict[str, Any],
    *,
    prompt: str,
    negative_prompt: str,
    ablated_prompts: list[str],
    guidance_kwargs: dict[str, Any],
    cfg_scale: float = 1.0,
) -> dict[str, Any]:
    """对一个 `x_t` 跑全套前向，返回 `{degenerate, scores[], maps[]}`。"""
    torch = _require_torch()
    latent = _np_tensor(snapshot["tensor"], getattr(pipe, "_imagen_latent_like", None))
    timestep = torch.tensor([float(snapshot.get("sigma") or 0.0)], device=latent.device)

    cond = _prompt_condition(pipe, prompt, guidance_kwargs)
    null = _prompt_condition(pipe, negative_prompt or "", guidance_kwargs)
    eps_p = _forward_epsilon(pipe, latent, timestep, cond, cfg_scale=cfg_scale)
    eps_null = _forward_epsilon(pipe, latent, timestep, null, cfg_scale=cfg_scale)

    difference = (eps_p - eps_null).detach()
    denominator = float(difference.float().pow(2).sum().sqrt().item())
    if not math.isfinite(denominator) or denominator <= DEGENERATE_EPSILON:
        return {"degenerate": True, "scores": [], "maps": []}

    scores: list[float] = []
    maps: list[str] = []
    for ablated in ablated_prompts:
        ablated_cond = _prompt_condition(pipe, ablated, guidance_kwargs)
        eps_ablated = _forward_epsilon(pipe, latent, timestep, ablated_cond, cfg_scale=cfg_scale)
        numerator, profile = _spatial_profile((eps_p - eps_ablated).detach())
        scores.append(numerator / denominator)
        maps.append(
            base64.b64encode(downsample_to_64x64_uint8(profile, GRID_SIZE)).decode("ascii")
        )
        del eps_ablated, numerator, profile
    del eps_p, eps_null, difference
    return {"degenerate": False, "scores": scores, "maps": maps}

def _np_tensor(array: Any, like: Any):  # noqa: ANN202
    """numpy 数组 → torch 张量，尽量对齐管线自己的设备与精度。"""
    torch = _require_torch()
    tensor = torch.from_numpy(array)
    if like is not None and hasattr(like, "device"):
        tensor = tensor.to(device=like.device, dtype=like.dtype)
    return tensor


def _finite_score(value: Any) -> float:
    """单条从句算出 NaN/Inf 时钳到 0，不让一个坏数字污染整份响应。"""
    try:
        number = float(value)
    except (TypeError, ValueError):
        return 0.0
    if not math.isfinite(number):
        return 0.0
    return round(number, 6)


def _release_cuda() -> None:
    """把诊断前向留下的显存还给分配器（不该挤占下一次出图）。"""
    try:
        import torch  # type: ignore[import-not-found]

        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


def compute_causal_delta(
    *,
    pipe: Any,
    snapshots: list[dict[str, Any]],
    prompt: str,
    negative_prompt: str = "",
    ablated_prompts: list[str],
    cfg_scale: float = 1.0,
    guidance_kwargs: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """对每条可疑从句算 CFG 归一化因果贡献 + 64×64 差分图。

    只做单步前向：`x_t` 来自生图期落盘的快照，这里不再跑完整采样。
    `snapshots` 按时间顺序给出，第一条是 early、最后一条是 mid_late（只有一条时两者相同）。

    - `causal_score`：所有有效快照比值的均值（单快照时即该快照的比值），
      对应「这一步删掉它，模型整体改了多少」；
    - `early_score` / `mid_score`：早段 / 晚段快照各自的比值；
    - `map_b64`：晚段快照的通道 L2 差值图（细节绑定阶段的空间证据最清楚）。

    分母 `||eps_P - eps_null||` 低于 `DEGENERATE_EPSILON` 时（CFG=0 或潜变量已收敛）比值
    无物理意义：所有分数记 0，顶层 `degenerate=true`，绝不产出 NaN / Infinity。
    """
    torch = _require_torch()
    if not snapshots:
        raise RuntimeError("没有可用的潜变量快照")
    if len(ablated_prompts) > MAX_ABLATED_PROMPTS:
        raise ValueError(f"ablatedPrompts 最多 {MAX_ABLATED_PROMPTS} 条")

    merged: dict[str, Any] = dict(guidance_kwargs or {})
    merged.setdefault("do_classifier_free_guidance", float(cfg_scale) > 0.0)

    per_snapshot: list[dict[str, Any]] = []
    with torch.inference_mode():
        for snapshot in snapshots:
            with torch.no_grad():
                per_snapshot.append(
                    _score_snapshot(
                        pipe,
                        snapshot,
                        prompt=prompt,
                        negative_prompt=negative_prompt,
                        ablated_prompts=ablated_prompts,
                        guidance_kwargs=merged,
                        cfg_scale=cfg_scale,
                    )
                )

    valid = [item for item in per_snapshot if not item["degenerate"]]
    degenerate = not valid
    empty_map = base64.b64encode(bytes(MAP_BYTES)).decode("ascii")
    results: list[dict[str, Any]] = []
    for index in range(len(ablated_prompts)):
        early_scores = per_snapshot[0]["scores"] if per_snapshot[0]["scores"] else None
        mid_scores = per_snapshot[-1]["scores"] if per_snapshot[-1]["scores"] else None
        early_score = early_scores[index] if early_scores and index < len(early_scores) else 0.0
        mid_score = mid_scores[index] if mid_scores and index < len(mid_scores) else 0.0
        contributing = [
            item["scores"][index] for item in valid if index < len(item["scores"])
        ]
        causal_score = sum(contributing) / len(contributing) if contributing else 0.0
        map_b64 = empty_map
        if mid_scores is not None and index < len(per_snapshot[-1]["maps"]):
            map_b64 = per_snapshot[-1]["maps"][index]
        elif valid and index < len(valid[0]["maps"]):
            map_b64 = valid[0]["maps"][index]
        results.append(
            {
                "index": index,
                "causal_score": _finite_score(causal_score),
                "early_score": _finite_score(early_score),
                "mid_score": _finite_score(mid_score),
                "map_b64": map_b64,
            }
        )
    _release_cuda()
    return {
        "method": DELTA_METHOD,
        "grid": GRID_SIZE,
        "degenerate": degenerate,
        "results": results,
    }

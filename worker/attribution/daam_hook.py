"""SDXL Diffusers 白盒归因钩子（DAAM：UNet Cross-Attention 空间聚合）。

用法：
    with DaamAttributionCollector(pipe, prompt, total_steps=steps, width=w, height=h) as attr:
        image = pipe(..., callback_on_step_end=attr.on_step_end).images[0]
    sidecar_bytes = attr.export_sidecar()

M5.2 起聚合口径从「原始 softmax 概率」升级为 **Value-Norm 加权**（`||A_j · V_j||_2`）：
softmax 概率在真实 SDXL 上会被 attention sink 与虚词 token 长期占据，按概率取峰值等于
在测「模型爱看哪里」而不是「这个词画出了什么」。乘上 value 投影后取通道 L2 范数，量纲
变成该词真正写进图像特征的幅度，function word 的贡献自然被压下去。

同时按去噪阶段分两个桶：`early`（构图期）与 `mid`（语义绑定期）。同一个词在两段的能量
分布不同——低 early + 高 mid 通常意味着「构图时没参与、后期才补上图」。
"""

from __future__ import annotations

import math
from typing import Any

from . import (
    GRID_SIZE,
    quantize_normalized,
    downsample_to_grid_float,
    extract_prompt_spans,
    serialize_attribution_sidecar,
    should_record_step,
)

# 时间桶边界：与计划 §4.2 一致。第一个 30% 是构图期，其后到 75% 是语义绑定期。
_BUCKET_EARLY_END = 0.30
_BUCKET_MID_END = 0.75
BUCKET_EARLY = "early"
BUCKET_MID = "mid"
# 聚合窗口（与 `should_record_step` 同一口径）。桶的边界是**窗口内**的相对位置而不是
# 整条轨迹的位置：常规步数下窗口是 30%–70%，若按整条轨迹算，第一个桶（< 30%）永远
# 收不到样本——早期峰值会恒为 0，等于这一路统计白做。窗口内相对位置既保住"前段 / 后段"
# 的语义，又保证两个桶在常规步数下都有观测。蒸馏模型（≤ 6 步）窗口是全程，两者等价。
_RECORD_WINDOW_REGULAR = (0.30, 0.70)
_RECORD_WINDOW_DISTILLED = (0.0, 1.0)
_DISTILLED_MAX_STEPS = 6
# 用于 SNR 的尾部比例：取数值最大的 5% 像素求均值，代表"这个词实际画出的区域"。
SNR_TAIL_FRACTION = 0.05
# 空间信噪比分母（中位数）的下限。低于它说明整张图几乎是同一个值（该词完全没响应），
# 此时任何峰值比都是纯噪声放大，直接记 0。
SNR_MEDIAN_FLOOR = 1e-9


def record_window(total_steps: int) -> tuple[float, float]:
    """聚合窗口在整条采样轨迹上的 `(起点, 终点)`，与 `should_record_step` 保持一致。"""
    if int(total_steps) <= _DISTILLED_MAX_STEPS:
        return _RECORD_WINDOW_DISTILLED
    return _RECORD_WINDOW_REGULAR


def bucket_of_fraction(frac: float) -> str:
    """按**聚合窗口内的相对位置**把一步归到时间桶；窗口外返回空串（不进任何桶）。"""
    if frac < _BUCKET_EARLY_END:
        return BUCKET_EARLY
    if frac <= _BUCKET_MID_END:
        return BUCKET_MID
    return ""


def _clamp_span(start_tok: int, end_tok: int, seq_len: int) -> tuple[int, int]:
    lo = max(0, min(seq_len, start_tok))
    hi = max(lo + 1, min(seq_len, end_tok))
    return lo, hi


def aggregate_cross_attention_maps(
    attn_probs: Any,
    token_groups: list[tuple[int, int]],
    spatial_h: int,
    spatial_w: int,
) -> list[list[list[float]]]:
    """把 `[heads, H*W, seq_len]` 原始注意力按词组聚合为 `[group, H, W]`（旧口径）。

    Value-Norm 口径见 :func:`aggregate_value_norm_maps`；保留本函数是为了向后兼容
    纯 Python 列表输入（离线单测不依赖 torch），以及 value 投影缺失时的降级路径。
    """
    if hasattr(attn_probs, "detach"):
        # [B*H, HW, seq] → mean over heads → [HW, seq]
        mean_map = attn_probs.detach().float().mean(dim=0)
        seq_len = int(mean_map.shape[-1])
        results: list[list[list[float]]] = []
        for start_tok, end_tok in token_groups:
            lo, hi = _clamp_span(start_tok, end_tok, seq_len)
            if lo >= seq_len:
                results.append([[0.0] * spatial_w for _ in range(spatial_h)])
                continue
            token_slice = mean_map[:, lo:hi].mean(dim=-1)
            grid = token_slice.reshape(spatial_h, spatial_w).cpu().tolist()
            results.append(grid)
        return results

    # 纯 Python 列表路径（离线单元测试用）
    num_heads = len(attn_probs)
    if num_heads == 0:
        return []
    hw = spatial_h * spatial_w
    results = []
    for start_tok, end_tok in token_groups:
        grid = [[0.0] * spatial_w for _ in range(spatial_h)]
        count = max(1, end_tok - start_tok)
        for pos in range(hw):
            acc = 0.0
            for head in attn_probs:
                row = head[pos]
                for tok in range(start_tok, min(end_tok, len(row))):
                    acc += float(row[tok])
            val = acc / (num_heads * count)
            grid[pos // spatial_w][pos % spatial_w] = val
        results.append(grid)
    return results


def aggregate_value_norm_maps(
    attn_probs: Any,
    value: Any,
    token_groups: list[tuple[int, int]],
    spatial_h: int,
    spatial_w: int,
) -> list[list[list[float]]]:
    """`||A_j · V_j||_2` 词组聚合：`[group, H, W]`。

    对每个词组，把注意力矩阵**只在词组自己的 token 行上**与 value 收缩
    （`A[:, :, lo:hi] @ V[:, lo:hi, :]`），再对通道取 L2 范数、对 head 求均值。
    这样单张图的值就是「这个词组在各空间位置上实际写进特征的幅度」：
    attention sink（大量 token 的均匀小概率）与虚词在收缩后贡献极小。

    `attn_probs` 为 `[heads, H*W, seq]`、`value` 为 `[heads, seq, dim]`；两者都在
    `head_to_batch_dim` 之后（head 已展进 batch 维，CFG 的条件分支已由调用方切出）。
    """
    import torch  # type: ignore[import-not-found]

    probs = attn_probs.detach().float()
    values = value.detach().float()
    seq_len = int(probs.shape[-1])
    dim = int(values.shape[-1])
    results: list[list[list[float]]] = []
    for start_tok, end_tok in token_groups:
        lo, hi = _clamp_span(start_tok, end_tok, seq_len)
        if lo >= seq_len or dim <= 0:
            results.append([[0.0] * spatial_w for _ in range(spatial_h)])
            continue
        span_probs = probs[:, :, lo:hi]
        span_values = values[:, lo:hi, :]
        mixed = torch.matmul(span_probs, span_values)
        norms = mixed.pow(2).sum(dim=-1).sqrt().mean(dim=0)
        results.append(norms.reshape(spatial_h, spatial_w).cpu().tolist())
    return results


def _infer_spatial_dims(hw: int, width: int, height: int) -> tuple[int, int]:
    """按画幅比例把展平的空间长度还原成 `(H, W)`；非整除时退回最接近的正方形。"""
    ratio = max(0.25, min(4.0, width / max(1, height)))
    spatial_h = max(1, int(round(math.sqrt(hw / ratio))))
    spatial_w = max(1, hw // spatial_h)
    if spatial_h * spatial_w != hw:
        side = int(math.isqrt(hw))
        spatial_h, spatial_w = side, max(1, hw // max(1, side))
    return spatial_h, spatial_w


def spatial_snr(flat_map: list[float]) -> float:
    """`top5%_mean / median`：衡量响应是否集中在少数像素上。

    单点极值会被一个坏像素顶起来，中位数则能把"整张图均匀铺开"和"只在人物身上响应"
    区分开：真正画出某个词的图，5% 的高值区会显著高于中位数。

    全平图（`max - min <= 1e-8`，包括全零）返回 0.0：此时比值恒为 1，既没有信息量也会
    让 Host 侧"有响应"的阈值判断永远为真。中位数低于 `SNR_MEDIAN_FLOOR` 同样返回 0.0。
    """
    if not flat_map:
        return 0.0
    lo = min(flat_map)
    hi = max(flat_map)
    if hi - lo <= 1e-8:
        return 0.0
    ordered = sorted(flat_map)
    total = len(ordered)
    median = ordered[total // 2]
    if median <= SNR_MEDIAN_FLOOR:
        return 0.0
    tail = max(1, int(round(total * SNR_TAIL_FRACTION)))
    top_mean = sum(ordered[-tail:]) / tail
    return round(top_mean / median, 4)


class DaamAttributionCollector:
    """SDXL UNet `attn2` Cross-Attention 轻量聚合器（零训练、自动恢复原 processor）。"""

    def __init__(
        self,
        pipe: Any,
        prompt: str,
        *,
        total_steps: int,
        width: int,
        height: int,
        grid: int = GRID_SIZE,
    ) -> None:
        self.pipe = pipe
        self.prompt = str(prompt or "")
        self.total_steps = max(1, int(total_steps))
        self.width = int(width)
        self.height = int(height)
        self.grid = int(grid)
        self.current_step = 0
        self.steps_used = 0
        self.spans = extract_prompt_spans(self.prompt)
        self._accum: list[list[float]] = [
            [0.0] * (self.grid * self.grid) for _ in self.spans
        ]
        self._peaks: list[float] = [0.0] * len(self.spans)
        # 双时间桶：每个桶各存一份累加图与峰值。`_bucket_hits` 记录该桶实际收到多少层
        # 的观测——0 表示这段去噪窗口内没有任何采样（导出时峰值记 0，而不是编一个值）。
        self._bucket_accum: dict[str, list[list[float]]] = {
            BUCKET_EARLY: [[0.0] * (self.grid * self.grid) for _ in self.spans],
            BUCKET_MID: [[0.0] * (self.grid * self.grid) for _ in self.spans],
        }
        self._bucket_peaks: dict[str, list[float]] = {
            BUCKET_EARLY: [0.0] * len(self.spans),
            BUCKET_MID: [0.0] * len(self.spans),
        }
        self._bucket_hits: dict[str, int] = {BUCKET_EARLY: 0, BUCKET_MID: 0}
        self._orig_processors: dict[str, Any] | None = None
        self._token_groups: list[tuple[int, int]] = self._estimate_token_groups()

    def _estimate_token_groups(self) -> list[tuple[int, int]]:
        """把提示词片段映射到 CLIP token 索引区间（索引 0 为 BOS）。"""
        groups: list[tuple[int, int]] = []
        cursor = 1
        for span in self.spans:
            words = max(1, len(span["text"].split()))
            groups.append((cursor, cursor + words))
            cursor += words + 1
        return groups

    def _current_fraction(self) -> float:
        """当前步在**聚合窗口内**的相对位置（0 = 窗口起点，1 = 窗口终点）。

        `current_step` 是"已完成的步数"，采样第 `i` 步时它正好等于 `i`，所以轨迹进度
        就是 `i / (total_steps - 1)`，与 `should_record_step` 判定用的 `frac` 同源。
        再按 `record_window` 线性映射进窗口：常规步数下窗口是 30%–70%，映射后前 30%
        仍是构图段、其余是绑定段，两个桶都能收到观测。
        """
        if self.total_steps <= 1:
            return 0.0
        trajectory = self.current_step / (self.total_steps - 1)
        start, end = record_window(self.total_steps)
        span = end - start
        if span <= 1e-9:
            return 0.0
        return max(0.0, min(1.0, (trajectory - start) / span))

    def record_attention(
        self,
        attn_probs: Any,
        value: Any = None,
        spatial_h: int | None = None,
        spatial_w: int | None = None,
    ) -> None:
        """由钩子或单元测试喂入单层 Cross-Attention 概率张量 `[heads, HW, seq]`。

        `value` 是该层 `to_v(encoder_hidden_states)` 经 `head_to_batch_dim` 后的
        `[heads, seq, dim]`，用于 Value-Norm 加权。**它缺失时退回旧的 raw 概率口径**：
        离线单测只给得出嵌套列表，旧模型的 processor 也可能拿不到 value。
        """
        if not should_record_step(self.current_step, self.total_steps):
            return
        if not self.spans:
            return
        use_value_norm = value is not None and hasattr(attn_probs, "shape") and hasattr(value, "shape")
        if spatial_h is None or spatial_w is None:
            hw = int(attn_probs.shape[1]) if hasattr(attn_probs, "shape") else len(attn_probs[0])
            spatial_h, spatial_w = _infer_spatial_dims(hw, self.width, self.height)
        if use_value_norm:
            grids = aggregate_value_norm_maps(
                attn_probs, value, self._token_groups, spatial_h, spatial_w
            )
        else:
            grids = aggregate_cross_attention_maps(
                attn_probs, self._token_groups, spatial_h, spatial_w
            )
        bucket = bucket_of_fraction(self._current_fraction())
        for idx, grid in enumerate(grids):
            # 累加**未归一化的浮点图**：一旦先量化到 uint8，跨层的幅度差异就被每层各自的
            # 极值归一化抹平，SNR 与能量占比都会退化成"每层都一样"。
            flat = downsample_to_grid_float(grid, self.grid)
            peak = max(flat, default=0.0)
            if peak > self._peaks[idx]:
                self._peaks[idx] = peak
            acc = self._accum[idx]
            for pos, value_at in enumerate(flat):
                acc[pos] += value_at
            if not bucket:
                continue
            if peak > self._bucket_peaks[bucket][idx]:
                self._bucket_peaks[bucket][idx] = peak
            bucket_acc = self._bucket_accum[bucket][idx]
            for pos, value_at in enumerate(flat):
                bucket_acc[pos] += value_at
        if bucket:
            self._bucket_hits[bucket] += 1

    def on_step_end(
        self,
        _pipe: Any = None,
        step_index: int = 0,
        _timestep: Any = None,
        callback_kwargs: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        if should_record_step(step_index, self.total_steps):
            self.steps_used += 1
        self.current_step = step_index + 1
        return callback_kwargs or {}

    def __enter__(self) -> DaamAttributionCollector:
        unet = getattr(self.pipe, "unet", None)
        if unet is None or not hasattr(unet, "attn_processors"):
            return self
        self._orig_processors = dict(unet.attn_processors)
        if not hasattr(unet, "set_attn_processor"):
            return self
        wrapped: dict[str, Any] = {}
        for name, proc in self._orig_processors.items():
            if name.endswith("attn2.processor"):
                wrapped[name] = _DaamAttnProcessorWrapper(proc, self)
            else:
                wrapped[name] = proc
        unet.set_attn_processor(wrapped)
        return self

    def __exit__(self, _exc_type: Any, _exc: Any, _tb: Any) -> None:
        unet = getattr(self.pipe, "unet", None)
        if unet is not None and self._orig_processors is not None and hasattr(unet, "set_attn_processor"):
            unet.set_attn_processor(self._orig_processors)
        self._orig_processors = None

    def _bucket_peak(self, bucket: str, idx: int) -> float:
        """该桶的峰值；桶内没有任何观测时返回 0.0（表示"这段窗口没采到样"）。"""
        if self._bucket_hits.get(bucket, 0) <= 0:
            return 0.0
        return min(1.0, self._bucket_peaks[bucket][idx])

    def export_sidecar(self) -> bytes:
        total_energy = sum(sum(acc) for acc in self._accum)
        tokens: list[dict[str, Any]] = []
        for idx, span in enumerate(self.spans):
            acc = self._accum[idx]
            map_bytes = quantize_normalized(acc, self.grid)
            energy = sum(acc)
            tokens.append(
                {
                    "text": span["text"],
                    "from": span["from"],
                    "to": span["to"],
                    "peak": min(1.0, self._peaks[idx]),
                    "map_bytes": map_bytes,
                    # SNR 与能量占比都在未量化的浮点累加图上算：uint8 归一化会抹掉
                    # 跨词的幅度差，中位数统计也就失去意义。
                    "snr": spatial_snr(acc),
                    "energyShare": round(energy / total_energy, 4) if total_energy > 0 else 0.0,
                    "earlyPeak": self._bucket_peak(BUCKET_EARLY, idx),
                    "midPeak": self._bucket_peak(BUCKET_MID, idx),
                }
            )
        return serialize_attribution_sidecar(
            tokens,
            method="daam",
            width=self.width,
            height=self.height,
            steps_used=self.steps_used,
            prompt=self.prompt,
            grid=self.grid,
        )


class _DaamAttnProcessorWrapper:
    """轻量代理原 Diffusers `attn2` processor：原结果 100% 透传，仅在采样窗口内额外聚合注意力图。"""

    def __init__(self, orig_processor: Any, collector: DaamAttributionCollector) -> None:
        self._orig = orig_processor
        self._collector = collector

    def __call__(
        self,
        attn: Any,
        hidden_states: Any,
        encoder_hidden_states: Any = None,
        attention_mask: Any = None,
        temb: Any = None,
        *args: Any,
        **kwargs: Any,
    ) -> Any:
        out = self._orig(
            attn,
            hidden_states,
            encoder_hidden_states=encoder_hidden_states,
            attention_mask=attention_mask,
            temb=temb,
            *args,
            **kwargs,
        )
        if (
            encoder_hidden_states is None
            or not should_record_step(self._collector.current_step, self._collector.total_steps)
            or not self._collector.spans
        ):
            return out
        try:
            import torch  # type: ignore[import-not-found]

            if (
                hasattr(attn, "to_q")
                and hasattr(attn, "to_k")
                and hasattr(attn, "to_v")
                and hasattr(attn, "head_to_batch_dim")
                and hasattr(attn, "get_attention_scores")
                and hasattr(hidden_states, "shape")
                and hidden_states.ndim == 3
                and int(hidden_states.shape[1]) <= 4096
            ):
                with torch.no_grad():
                    query = attn.head_to_batch_dim(attn.to_q(hidden_states))
                    key = attn.head_to_batch_dim(attn.to_k(encoder_hidden_states))
                    value = attn.head_to_batch_dim(attn.to_v(encoder_hidden_states))
                    attn_probs = attn.get_attention_scores(query, key, attention_mask)
                    # CFG 批大小为 2 时仅取条件分支（后半 batch），避免无条件分支稀释显著图；
                    # value 必须一起切，否则 A·V 的行对不上列。
                    batch_size = int(hidden_states.shape[0])
                    if batch_size >= 2 and attn_probs.shape[0] % batch_size == 0:
                        heads = attn_probs.shape[0] // batch_size
                        attn_probs = attn_probs[-heads:]
                        value = value[-heads:]
                    self._collector.record_attention(attn_probs, value)
                    del query, key, value, attn_probs
        except Exception:
            pass
        return out
